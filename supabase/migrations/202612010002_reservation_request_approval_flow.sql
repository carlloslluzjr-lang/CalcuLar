-- Migration: 202612010002_reservation_request_approval_flow.sql
-- CalcuLar: Fluxo de Solicitação de Reserva com Conferência do Gestor
-- Amplia o esquema existente (202612010001) sem apagar dados nem duplicar tabelas:
--   1) Status 'em_analise' em units e ciclo completo em unit_reservations
--      (aguardando_confirmacao -> devolvida_correcao -> confirmada / recusada / expirada / cancelada / convertida_venda)
--   2) Prazo de análise do gestor configurável (2, 4 ou 12 horas) + prazo da reserva confirmada (24, 36 ou 48 horas)
--   3) Proteções de acesso público: token/validação, rate limit por IP/dispositivo, honeypot, sanitização e LGPD
--   4) Protocolo público seguro (sem exposição de PII de terceiros) e correção pelo solicitante
--   5) Expiração automática no servidor (pg_cron) para solicitações pendentes e reservas confirmadas

-- ============================================================================
-- 1. CONFIGURAÇÃO DE PRAZO DE ANÁLISE DO GESTOR (2, 4 OU 12 HORAS) E TOKEN PÚBLICO
-- ============================================================================

alter table public.organizations
  add column if not exists default_review_hours integer not null default 4
    check (default_review_hours in (2, 4, 12));

grant update(default_review_hours) on public.organizations to authenticated;

comment on column public.organizations.default_review_hours is
  'Prazo máximo padrão (2, 4 ou 12 horas) para o gestor analisar uma solicitação pendente antes de expirar automaticamente.';

alter table public.developments
  add column if not exists review_deadline_hours integer not null default 4
    check (review_deadline_hours in (2, 4, 12)),
  add column if not exists require_broker_creci boolean not null default false,
  add column if not exists public_showcase_token uuid not null default gen_random_uuid();

create unique index if not exists developments_public_token_idx
  on public.developments(public_showcase_token);

-- Atualizar trigger para proteger tanto reservation_duration_hours quanto review_deadline_hours (apenas owner/admin)
create or replace function public.enforce_development_reservation_admin_only()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.reservation_duration_hours is distinct from old.reservation_duration_hours)
     or (new.review_deadline_hours is distinct from old.review_deadline_hours) then
    if auth.uid() is not null and not public.has_org_role(new.organization_id, array['owner', 'admin']) then
      raise exception 'Apenas proprietários e administradores podem alterar os prazos de reserva ou de análise.';
    end if;
  end if;
  return new;
end;
$$;

-- ============================================================================
-- 2. PERMITIR SITUAÇÃO 'em_analise' EM UNITS E UNIT_STATUS_HISTORY
-- ============================================================================

do $$
declare
  v_conname text;
begin
  select c.conname into v_conname
  from pg_constraint c
  where c.conrelid = 'public.units'::regclass
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) ilike '%status%disponivel%reservada%';
  if v_conname is not null then
    execute format('alter table public.units drop constraint %I', v_conname);
  end if;
end $$;

alter table public.units
  add constraint units_status_check
  check (status in ('disponivel','em_analise','reservada','vendida','bloqueada'));

create index if not exists units_em_analise_until_idx
  on public.units(status, reserved_until)
  where status in ('em_analise', 'reservada');

-- Ampliar CHECKs de unit_status_history para suportar todos os eventos solicitados
do $$
declare
  v_con record;
begin
  for v_con in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.unit_status_history'::regclass
      and c.contype = 'c'
      and (
        pg_get_constraintdef(c.oid) ilike '%new_status%'
        or pg_get_constraintdef(c.oid) ilike '%event_type%'
      )
  loop
    execute format('alter table public.unit_status_history drop constraint %I', v_con.conname);
  end loop;
end $$;

alter table public.unit_status_history
  add constraint unit_status_history_new_status_check
  check (new_status in ('disponivel','em_analise','reservada','vendida','bloqueada'));

alter table public.unit_status_history
  add constraint unit_status_history_event_type_check
  check (event_type is null or event_type in (
    'disponivel','solicitada','em_analise','reservada','confirmada',
    'devolvida','reenviada','recusada','prorrogada','expirada','cancelada','vendida','bloqueada','dados_editados'
  ));

-- ============================================================================
-- 3. AMPLIAÇÃO DE UNIT_RESERVATIONS (FLUXO SOLICITAÇÃO -> ANÁLISE -> RESERVA)
-- ============================================================================

alter table public.unit_reservations
  add column if not exists protocol_code text,
  add column if not exists agency_phone text,
  add column if not exists is_autonomous_broker boolean not null default false,
  add column if not exists declaration_accepted boolean not null default true,
  add column if not exists lgpd_consent boolean not null default true,
  add column if not exists review_deadline_hours integer not null default 4
    check (review_deadline_hours in (2, 4, 12)),
  add column if not exists review_expires_at timestamptz,
  add column if not exists review_message text,
  add column if not exists reviewed_at timestamptz,
  add column if not exists reviewed_by uuid references auth.users(id) on delete set null,
  add column if not exists rejected_at timestamptz,
  add column if not exists rejected_by uuid references auth.users(id) on delete set null,
  add column if not exists rejection_reason text,
  add column if not exists requester_fingerprint text;

-- Permitir expires_at nulo enquanto ainda está apenas "aguardando_confirmacao" (o prazo 24/36/48h só inicia na confirmação!)
alter table public.unit_reservations
  alter column expires_at drop not null;

-- Gerar protocolo para registros anteriores que ainda não possuam
update public.unit_reservations
set protocol_code = 'RES-' || to_char(coalesce(created_at, now()), 'YYYY') || '-' || upper(substr(replace(id::text, '-', ''), 1, 6))
where protocol_code is null;

alter table public.unit_reservations
  alter column protocol_code set not null;

create unique index if not exists unit_reservations_protocol_code_idx
  on public.unit_reservations(protocol_code);

-- Atualizar CHECK de status de unit_reservations
do $$
declare
  v_conname text;
begin
  select c.conname into v_conname
  from pg_constraint c
  where c.conrelid = 'public.unit_reservations'::regclass
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) ilike '%status%ativa%confirmada%';
  if v_conname is not null then
    execute format('alter table public.unit_reservations drop constraint %I', v_conname);
  end if;
end $$;

alter table public.unit_reservations
  add constraint unit_reservations_status_check
  check (status in (
    'aguardando_confirmacao',
    'devolvida_correcao',
    'ativa',
    'confirmada',
    'recusada',
    'expirada',
    'cancelada',
    'convertida_venda'
  ));

-- RESTRIÇÃO ÚNICA PARCIAL DE CONCORRÊNCIA: impede duas solicitações ou reservas bloqueantes simultâneas na mesma unidade
drop index if exists public.unit_reservations_one_active_per_unit_idx;
create unique index unit_reservations_one_active_per_unit_idx
  on public.unit_reservations(unit_id)
  where status in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada');

create index if not exists unit_reservations_review_exp_idx
  on public.unit_reservations(status, review_expires_at asc)
  where status in ('aguardando_confirmacao', 'devolvida_correcao');

-- ============================================================================
-- 4. CONTROLE ANTI-ABUSO (RATE LIMIT POR IP / DISPOSITIVO) E SANITIZAÇÃO
-- ============================================================================

create table if not exists public.reservation_rate_limits (
  id uuid primary key default gen_random_uuid(),
  requester_key text not null,
  development_id uuid,
  unit_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists reservation_rate_limits_key_time_idx
  on public.reservation_rate_limits(requester_key, created_at desc);

alter table public.reservation_rate_limits enable row level security;
revoke all on public.reservation_rate_limits from public, anon, authenticated;

create or replace function public.sanitize_plain_text(p_input text, p_max_len integer default 300)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_clean text;
begin
  if p_input is null then return null; end if;
  -- Remove tags HTML e caracteres de controle
  v_clean := regexp_replace(p_input, '<[^>]*>', '', 'g');
  v_clean := regexp_replace(v_clean, '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]', '', 'g');
  v_clean := trim(v_clean);
  if v_clean = '' then return null; end if;
  return left(v_clean, p_max_len);
end;
$$;

-- ============================================================================
-- 5. EXPIRAÇÃO AUTOMÁTICA NO SERVIDOR (SOLICITAÇÕES PENDENTES + RESERVAS CONFIRMADAS)
-- ============================================================================

create or replace function public.expire_overdue_unit_reservations()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rec record;
  v_count integer := 0;
begin
  -- 5.1 Expirar SOLICITAÇÕES PENDENTES cujo prazo de análise do gestor venceu
  for v_rec in
    select r.id, r.organization_id, r.unit_id, r.customer_id, r.client_name, r.broker_name, r.protocol_code, r.review_expires_at
    from public.unit_reservations r
    where r.status in ('aguardando_confirmacao', 'devolvida_correcao')
      and r.review_expires_at is not null
      and r.review_expires_at <= now()
    for update skip locked
  loop
    update public.unit_reservations
    set status = 'expirada', expired_at = now(), updated_at = now()
    where id = v_rec.id;

    update public.units
    set status = 'disponivel', reserved_until = null, updated_at = now()
    where id = v_rec.unit_id
      and status in ('em_analise', 'reservada');

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_rec.organization_id, v_rec.unit_id, 'em_analise', 'disponivel', 'expirada',
      v_rec.customer_id, v_rec.id,
      format('Solicitação %s expirada automaticamente sem análise no prazo (%s). Cliente: %s | Corretor: %s.',
        v_rec.protocol_code,
        to_char(v_rec.review_expires_at at time zone 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI'),
        coalesce(v_rec.client_name, '—'),
        coalesce(v_rec.broker_name, '—')
      ),
      null, 'sistema', now()
    );

    v_count := v_count + 1;
  end loop;

  -- 5.2 Expirar RESERVAS CONFIRMADAS / ATIVAS cujo prazo (24/36/48h) venceu
  for v_rec in
    select r.id, r.organization_id, r.unit_id, r.customer_id, r.client_name, r.broker_name, r.protocol_code, r.expires_at
    from public.unit_reservations r
    where r.status in ('ativa', 'confirmada')
      and r.expires_at is not null
      and r.expires_at <= now()
    for update skip locked
  loop
    update public.unit_reservations
    set status = 'expirada', expired_at = now(), updated_at = now()
    where id = v_rec.id;

    update public.units
    set status = 'disponivel', reserved_until = null, updated_at = now()
    where id = v_rec.unit_id
      and status = 'reservada';

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_rec.organization_id, v_rec.unit_id, 'reservada', 'disponivel', 'expirada',
      v_rec.customer_id, v_rec.id,
      format('Reserva %s expirada automaticamente após o prazo configurado (%s). Cliente: %s | Corretor: %s.',
        v_rec.protocol_code,
        to_char(v_rec.expires_at at time zone 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI'),
        coalesce(v_rec.client_name, '—'),
        coalesce(v_rec.broker_name, '—')
      ),
      null, 'sistema', now()
    );

    v_count := v_count + 1;
  end loop;

  -- Limpeza de rate limits antigos (> 24h)
  delete from public.reservation_rate_limits where created_at < now() - interval '24 hours';

  return v_count;
end;
$$;

revoke all on function public.expire_overdue_unit_reservations() from public, anon;
grant execute on function public.expire_overdue_unit_reservations() to authenticated;

-- Reagendar pg_cron a cada 5 minutos quando disponível
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'calcular_expire_unit_reservations';
    perform cron.schedule(
      'calcular_expire_unit_reservations',
      '*/5 * * * *',
      'select public.expire_overdue_unit_reservations();'
    );
  end if;
exception when others then
  raise notice 'pg_cron indisponível neste ambiente (%).', sqlerrm;
end $$;

-- ============================================================================
-- 6. RPCs CONTROLADAS DO FLUXO DE SOLICITAÇÃO, PROTOCOLO E CONFERÊNCIA DO GESTOR
-- ============================================================================

-- 6.1 Espelho público: inclui review_deadline_hours, require_broker_creci, public_showcase_token e status 'em_analise' (ZERO PII!)
create or replace function public.get_public_development_units(p_dev_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev record;
  v_units jsonb;
  v_org record;
begin
  perform public.expire_overdue_unit_reservations();

  select
    id, organization_id, name, product_type, stage, address, city, state,
    description, units_count, reference_value, reservation_duration_hours,
    review_deadline_hours, require_broker_creci, public_showcase_token,
    block_label, unit_label, whatsapp_number
  into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    return jsonb_build_object('error', 'Empreendimento não encontrado ou arquivado.');
  end if;

  select name, brand_color, brand_logo_data_url, default_reservation_hours, default_review_hours
  into v_org
  from public.organizations
  where id = v_dev.organization_id;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', u.id,
        'unit_number', u.unit_number,
        'block', u.block,
        'quadra', u.quadra,
        'lote', u.lote,
        'category', u.category,
        'area_built', u.area_built,
        'area_total', u.area_total,
        'base_price', u.base_price,
        'price_per_meter', u.price_per_meter,
        'status', u.status,
        'reserved_until', u.reserved_until,
        'allow_fractional', u.allow_fractional,
        'min_fractional_area', u.min_fractional_area,
        'features', u.features,
        'images', u.images
      ) order by u.quadra asc nulls last, u.lote asc nulls last, u.block asc nulls last, u.unit_number asc
    ),
    '[]'::jsonb
  )
  into v_units
  from public.units u
  where u.development_id = p_dev_id
    and (u.active = true or u.active is null);

  return jsonb_build_object(
    'development', jsonb_build_object(
      'id', v_dev.id,
      'public_showcase_token', v_dev.public_showcase_token,
      'name', v_dev.name,
      'product_type', v_dev.product_type,
      'stage', v_dev.stage,
      'address', v_dev.address,
      'city', v_dev.city,
      'state', v_dev.state,
      'description', v_dev.description,
      'units_count', v_dev.units_count,
      'reference_value', v_dev.reference_value,
      'reservation_duration_hours', coalesce(v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24),
      'review_deadline_hours', coalesce(v_dev.review_deadline_hours, v_org.default_review_hours, 4),
      'require_broker_creci', coalesce(v_dev.require_broker_creci, false),
      'block_label', coalesce(v_dev.block_label, 'Quadra'),
      'unit_label', coalesce(v_dev.unit_label, 'Lote'),
      'whatsapp_number', v_dev.whatsapp_number,
      'company_name', coalesce(v_org.name, 'CalcuLar'),
      'brand_color', coalesce(v_org.brand_color, '#1468d4'),
      'logo_url', v_org.brand_logo_data_url
    ),
    'units', v_units,
    'timestamp', now()
  );
end;
$$;

grant execute on function public.get_public_development_units(uuid) to anon, authenticated;

-- 6.2 RPC controlada de envio de SOLICITAÇÃO DE RESERVA (não reserva ainda -> status 'aguardando_confirmacao' e unidade 'em_analise')
create or replace function public.submit_reservation_request(
  p_dev_id uuid,
  p_unit_id uuid,
  p_showcase_token uuid,
  p_client_name text,
  p_client_phone text,
  p_client_email text,
  p_broker_name text,
  p_broker_phone text,
  p_agency_name text,
  p_agency_phone text default null,
  p_is_autonomous boolean default false,
  p_broker_creci text default null,
  p_client_cpf text default null,
  p_client_rg text default null,
  p_client_marital_status text default null,
  p_client_profession text default null,
  p_client_nationality text default 'Brasileiro(a)',
  p_client_address text default null,
  p_client_city text default null,
  p_client_state text default null,
  p_client_zip_code text default null,
  p_spouse_name text default null,
  p_spouse_cpf text default null,
  p_notes text default null,
  p_declaration_accepted boolean default false,
  p_website text default '',
  p_fingerprint text default null,
  p_simulation_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_unit public.units%rowtype;
  v_dev public.developments%rowtype;
  v_org public.organizations%rowtype;
  v_review_hours integer;
  v_res_hours integer;
  v_review_expires_at timestamptz;
  v_res_id uuid;
  v_customer_id uuid;
  v_protocol text;
  v_caller_uid uuid := auth.uid();
  v_headers jsonb;
  v_ip text;
  v_req_key text;
  v_recent_cnt integer;

  v_c_name text := public.sanitize_plain_text(p_client_name, 140);
  v_c_phone text := public.sanitize_plain_text(p_client_phone, 30);
  v_c_email text := lower(coalesce(public.sanitize_plain_text(p_client_email, 160), ''));
  v_b_name text := public.sanitize_plain_text(p_broker_name, 140);
  v_b_phone text := public.sanitize_plain_text(p_broker_phone, 30);
  v_a_name text := case when coalesce(p_is_autonomous, false) then 'Corretor autônomo' else public.sanitize_plain_text(p_agency_name, 140) end;
  v_a_phone text := public.sanitize_plain_text(p_agency_phone, 30);
  v_b_creci text := public.sanitize_plain_text(p_broker_creci, 60);
  v_c_cpf text := public.sanitize_plain_text(p_client_cpf, 20);
  v_c_marital text := nullif(lower(coalesce(public.sanitize_plain_text(p_client_marital_status, 30), '')), '');
  v_notes text := public.sanitize_plain_text(p_notes, 1000);
begin
  -- Proteção honeypot anti-robô
  if coalesce(trim(p_website), '') <> '' then
    raise exception 'Envio bloqueado pela verificação de segurança.';
  end if;

  if p_declaration_accepted is distinct from true then
    raise exception 'Confirme a declaração de veracidade e ciência de que a reserva depende da confirmação do gestor.';
  end if;

  -- Rate limit por IP/dispositivo (máx. 5 solicitações a cada 10 minutos)
  begin
    v_headers := coalesce(current_setting('request.headers', true)::jsonb, '{}'::jsonb);
  exception when others then
    v_headers := '{}'::jsonb;
  end;
  v_ip := coalesce(
    nullif(split_part(coalesce(v_headers->>'x-forwarded-for', ''), ',', 1), ''),
    nullif(v_headers->>'x-real-ip', ''),
    'anon'
  );
  v_req_key := v_ip || '|' || coalesce(left(public.sanitize_plain_text(p_fingerprint, 64), 64), 'nofp');

  select count(*) into v_recent_cnt
  from public.reservation_rate_limits
  where requester_key = v_req_key
    and created_at > now() - interval '10 minutes';

  if v_recent_cnt >= 5 then
    raise exception 'Muitas solicitações enviadas em sequência. Aguarde alguns minutos e tente novamente.';
  end if;

  -- Validações de campos obrigatórios e formato
  if length(coalesce(v_c_name, '')) < 2 then
    raise exception 'Informe o nome completo do cliente.';
  end if;
  if length(regexp_replace(coalesce(v_c_phone, ''), '\D', '', 'g')) not between 10 and 15 then
    raise exception 'Informe um telefone/WhatsApp válido para o cliente (com DDD).';
  end if;
  if position('@' in v_c_email) <= 1 or position('.' in split_part(v_c_email, '@', 2)) <= 1 then
    raise exception 'Informe um e-mail válido para o cliente.';
  end if;
  if length(coalesce(v_b_name, '')) < 2 then
    raise exception 'Informe o nome do corretor responsável.';
  end if;
  if length(regexp_replace(coalesce(v_b_phone, ''), '\D', '', 'g')) not between 10 and 15 then
    raise exception 'Informe um telefone válido para o corretor (com DDD).';
  end if;
  if length(coalesce(v_a_name, '')) < 2 then
    raise exception 'Informe a imobiliária ou marque Corretor autônomo.';
  end if;
  if v_a_phone is not null and length(regexp_replace(v_a_phone, '\D', '', 'g')) not between 10 and 15 then
    raise exception 'O telefone da imobiliária informado é inválido.';
  end if;

  -- Expirar pendências vencidas antes de travar a unidade
  perform public.expire_overdue_unit_reservations();

  -- Validar empreendimento e token público (quando enviado por visitante anônimo)
  select * into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    raise exception 'Empreendimento indisponível ou arquivado.';
  end if;

  if v_caller_uid is null and p_showcase_token is not null and v_dev.public_showcase_token is distinct from p_showcase_token then
    raise exception 'Link público inválido ou desatualizado. Atualize a página do espelho de vendas.';
  end if;

  if coalesce(v_dev.require_broker_creci, false) and length(coalesce(v_b_creci, '')) < 3 then
    raise exception 'Este empreendimento exige a informação do CRECI do corretor.';
  end if;

  -- Lock transacional na linha da unidade (evita condição de corrida em dois envios simultâneos)
  select * into v_unit
  from public.units
  where id = p_unit_id
    and development_id = v_dev.id
  for update;

  if not found then
    raise exception 'Unidade não encontrada neste empreendimento.';
  end if;

  if v_unit.status <> 'disponivel' then
    if v_unit.status = 'em_analise' then
      raise exception 'Esta unidade já recebeu uma solicitação e está em análise pelo gestor no momento.';
    elsif v_unit.status = 'reservada' then
      raise exception 'Esta unidade já está reservada no momento.';
    else
      raise exception 'Esta unidade não está disponível (situação atual: %).', v_unit.status;
    end if;
  end if;

  if exists (
    select 1 from public.unit_reservations r
    where r.unit_id = v_unit.id
      and r.status in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada')
  ) then
    raise exception 'Já existe uma solicitação em análise ou reserva ativa para esta unidade.';
  end if;

  select * into v_org from public.organizations where id = v_unit.organization_id;

  v_review_hours := coalesce(v_dev.review_deadline_hours, v_org.default_review_hours, 4);
  if v_review_hours not in (2, 4, 12) then v_review_hours := 4; end if;

  v_res_hours := coalesce(v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24);
  if v_res_hours not in (24, 36, 48) then v_res_hours := 24; end if;

  v_review_expires_at := now() + make_interval(hours => v_review_hours);
  v_res_id := gen_random_uuid();
  v_protocol := 'RES-' || to_char(now(), 'YYYY') || '-' || upper(substr(replace(v_res_id::text, '-', ''), 1, 6));

  -- Registrar evento de rate limit
  insert into public.reservation_rate_limits(requester_key, development_id, unit_id)
  values (v_req_key, v_dev.id, v_unit.id);

  -- Vincular/criar cliente para reaproveitamento no contrato
  select c.id into v_customer_id
  from public.customers c
  where c.organization_id = v_unit.organization_id
    and ((v_c_cpf is not null and c.cpf = v_c_cpf) or lower(coalesce(c.email, '')) = v_c_email)
  limit 1;

  if v_customer_id is null then
    insert into public.customers (
      organization_id, name, email, phone, source, owner_label,
      cpf, rg, marital_status, profession, nationality,
      address, city, state, zip_code, spouse_name, spouse_cpf, created_by
    ) values (
      v_unit.organization_id, v_c_name, v_c_email, v_c_phone,
      'Solicitação Espelho de Vendas', format('%s (%s)', v_b_name, v_a_name),
      v_c_cpf, public.sanitize_plain_text(p_client_rg, 30), v_c_marital,
      public.sanitize_plain_text(p_client_profession, 100),
      coalesce(public.sanitize_plain_text(p_client_nationality, 60), 'Brasileiro(a)'),
      public.sanitize_plain_text(p_client_address, 220),
      public.sanitize_plain_text(p_client_city, 100),
      upper(public.sanitize_plain_text(p_client_state, 2)),
      public.sanitize_plain_text(p_client_zip_code, 15),
      public.sanitize_plain_text(p_spouse_name, 140),
      public.sanitize_plain_text(p_spouse_cpf, 20),
      coalesce(v_caller_uid, v_dev.created_by)
    ) returning id into v_customer_id;
  else
    update public.customers
    set
      phone = coalesce(v_c_phone, phone),
      cpf = coalesce(v_c_cpf, cpf),
      rg = coalesce(public.sanitize_plain_text(p_client_rg, 30), rg),
      marital_status = coalesce(v_c_marital, marital_status),
      profession = coalesce(public.sanitize_plain_text(p_client_profession, 100), profession),
      address = coalesce(public.sanitize_plain_text(p_client_address, 220), address),
      city = coalesce(public.sanitize_plain_text(p_client_city, 100), city),
      state = coalesce(upper(public.sanitize_plain_text(p_client_state, 2)), state),
      zip_code = coalesce(public.sanitize_plain_text(p_client_zip_code, 15), zip_code),
      spouse_name = coalesce(public.sanitize_plain_text(p_spouse_name, 140), spouse_name),
      spouse_cpf = coalesce(public.sanitize_plain_text(p_spouse_cpf, 20), spouse_cpf),
      updated_at = now()
    where id = v_customer_id;
  end if;

  -- Inserir SOLICITAÇÃO aguardando confirmação do gestor (ainda não é reserva efetiva!)
  insert into public.unit_reservations (
    id, protocol_code, organization_id, development_id, unit_id, customer_id, simulation_id,
    client_name, client_phone, client_email,
    client_cpf, client_rg, client_marital_status, client_profession, client_nationality,
    client_address, client_city, client_state, client_zip_code, spouse_name, spouse_cpf,
    agency_name, agency_phone, is_autonomous_broker, broker_name, broker_phone, broker_creci, broker_user_id,
    status, duration_hours, review_deadline_hours, reserved_at, review_expires_at, expires_at,
    declaration_accepted, lgpd_consent, notes, source, requester_fingerprint, created_by
  ) values (
    v_res_id, v_protocol, v_unit.organization_id, v_dev.id, v_unit.id, v_customer_id, p_simulation_id,
    v_c_name, v_c_phone, v_c_email,
    v_c_cpf, public.sanitize_plain_text(p_client_rg, 30), v_c_marital,
    public.sanitize_plain_text(p_client_profession, 100),
    coalesce(public.sanitize_plain_text(p_client_nationality, 60), 'Brasileiro(a)'),
    public.sanitize_plain_text(p_client_address, 220),
    public.sanitize_plain_text(p_client_city, 100),
    upper(public.sanitize_plain_text(p_client_state, 2)),
    public.sanitize_plain_text(p_client_zip_code, 15),
    public.sanitize_plain_text(p_spouse_name, 140),
    public.sanitize_plain_text(p_spouse_cpf, 20),
    v_a_name, v_a_phone, coalesce(p_is_autonomous, false), v_b_name, v_b_phone, v_b_creci, v_caller_uid,
    'aguardando_confirmacao', v_res_hours, v_review_hours, now(), v_review_expires_at, null,
    true, true, v_notes,
    case when v_caller_uid is null then 'espelho_publico' else 'sistema_interno' end,
    left(v_req_key, 120), v_caller_uid
  );

  -- Bloquear unidade como 'em_analise' até a decisão do gestor ou expiração da análise
  update public.units
  set status = 'em_analise', reserved_until = v_review_expires_at, updated_at = now()
  where id = v_unit.id;

  -- Registrar no histórico
  insert into public.unit_status_history (
    organization_id, unit_id, previous_status, new_status, event_type,
    customer_id, simulation_id, reservation_id, notes, changed_by, actor_label, changed_at
  ) values (
    v_unit.organization_id, v_unit.id, 'disponivel', 'em_analise', 'solicitada',
    v_customer_id, p_simulation_id, v_res_id,
    format('Solicitação %s enviada (%sh p/ análise). Cliente: %s | Corretor: %s (%s).',
      v_protocol, v_review_hours, v_c_name, v_b_name, v_a_name
    ),
    v_caller_uid,
    format('%s (%s)', v_b_name, v_a_name),
    now()
  );

  return jsonb_build_object(
    'reservation_id', v_res_id,
    'protocol_code', v_protocol,
    'unit_id', v_unit.id,
    'status', 'aguardando_confirmacao',
    'unit_status', 'em_analise',
    'review_deadline_hours', v_review_hours,
    'review_expires_at', v_review_expires_at,
    'reservation_duration_hours', v_res_hours,
    'submitted_at', now()
  );
end;
$$;

revoke all on function public.submit_reservation_request(
  uuid, uuid, uuid, text, text, text, text, text, text, text, boolean, text,
  text, text, text, text, text, text, text, text, text, text, text, text, boolean, text, text, uuid
) from public;
grant execute on function public.submit_reservation_request(
  uuid, uuid, uuid, text, text, text, text, text, text, text, boolean, text,
  text, text, text, text, text, text, text, text, text, text, text, text, boolean, text, text, uuid
) to anon, authenticated;

-- 6.3 Consulta segura de acompanhamento por protocolo (SEM expor CPF, telefone, e-mail ou nome completo!)
create or replace function public.get_reservation_request_status(p_protocol_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_r record;
  v_u record;
  v_d record;
  v_code text := upper(trim(coalesce(p_protocol_code, '')));
  v_masked_client text;
begin
  if length(v_code) < 6 then
    return jsonb_build_object('error', 'Informe um código de protocolo válido (ex.: RES-2026-XXXXXX).');
  end if;

  perform public.expire_overdue_unit_reservations();

  select * into v_r from public.unit_reservations where protocol_code = v_code limit 1;
  if not found then
    return jsonb_build_object('error', 'Protocolo não encontrado. Verifique o código informado.');
  end if;

  select id, quadra, lote, block, unit_number, status, reserved_until into v_u from public.units where id = v_r.unit_id;
  select id, name, block_label, unit_label, product_type into v_d from public.developments where id = v_r.development_id;

  -- Mascarar nome do cliente (ex.: "Maria A***") para proteger LGPD
  v_masked_client := split_part(v_r.client_name, ' ', 1) || ' ***';

  return jsonb_build_object(
    'protocol_code', v_r.protocol_code,
    'status', v_r.status,
    'unit_status', v_u.status,
    'development_name', v_d.name,
    'block_label', coalesce(v_d.block_label, 'Quadra'),
    'unit_label', coalesce(v_d.unit_label, 'Lote'),
    'quadra', coalesce(v_u.quadra, v_u.block),
    'lote', coalesce(v_u.lote, v_u.unit_number),
    'client_masked', v_masked_client,
    'agency_name', v_r.agency_name,
    'submitted_at', v_r.reserved_at,
    'review_expires_at', v_r.review_expires_at,
    'confirmed_at', v_r.confirmed_at,
    'expires_at', v_r.expires_at,
    'duration_hours', v_r.duration_hours,
    'review_message', case when v_r.status = 'devolvida_correcao' then v_r.review_message else null end,
    'rejection_reason', case when v_r.status = 'recusada' then v_r.rejection_reason else null end
  );
end;
$$;

revoke all on function public.get_reservation_request_status(text) from public;
grant execute on function public.get_reservation_request_status(text) to anon, authenticated;

-- 6.4 Reenvio de correção pelo solicitante quando o gestor devolveu com mensagem
create or replace function public.resubmit_returned_reservation_request(
  p_protocol_code text,
  p_client_email text,
  p_client_name text default null,
  p_client_phone text default null,
  p_client_cpf text default null,
  p_broker_name text default null,
  p_broker_phone text default null,
  p_agency_name text default null,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_r public.unit_reservations%rowtype;
  v_code text := upper(trim(coalesce(p_protocol_code, '')));
  v_email text := lower(trim(coalesce(p_client_email, '')));
  v_new_review_exp timestamptz;
begin
  perform public.expire_overdue_unit_reservations();

  select * into v_r from public.unit_reservations where protocol_code = v_code for update;
  if not found then
    raise exception 'Solicitação não encontrada.';
  end if;
  if v_r.status <> 'devolvida_correcao' then
    raise exception 'Esta solicitação não está aguardando correção.';
  end if;
  -- Valida e-mail do solicitante para evitar alteração por terceiros
  if lower(trim(v_r.client_email)) <> v_email then
    raise exception 'O e-mail informado não corresponde ao cadastrado nesta solicitação.';
  end if;

  v_new_review_exp := now() + make_interval(hours => coalesce(v_r.review_deadline_hours, 4));

  update public.unit_reservations
  set
    client_name = coalesce(public.sanitize_plain_text(p_client_name, 140), client_name),
    client_phone = coalesce(public.sanitize_plain_text(p_client_phone, 30), client_phone),
    client_cpf = coalesce(public.sanitize_plain_text(p_client_cpf, 20), client_cpf),
    broker_name = coalesce(public.sanitize_plain_text(p_broker_name, 140), broker_name),
    broker_phone = coalesce(public.sanitize_plain_text(p_broker_phone, 30), broker_phone),
    agency_name = coalesce(public.sanitize_plain_text(p_agency_name, 140), agency_name),
    notes = coalesce(public.sanitize_plain_text(p_notes, 1000), notes),
    status = 'aguardando_confirmacao',
    review_expires_at = v_new_review_exp,
    updated_at = now()
  where id = v_r.id;

  update public.units
  set status = 'em_analise', reserved_until = v_new_review_exp, updated_at = now()
  where id = v_r.unit_id;

  insert into public.unit_status_history (
    organization_id, unit_id, previous_status, new_status, event_type,
    customer_id, reservation_id, notes, changed_by, actor_label, changed_at
  ) values (
    v_r.organization_id, v_r.unit_id, 'em_analise', 'em_analise', 'solicitada',
    v_r.customer_id, v_r.id,
    format('Solicitação %s corrigida e reenviada para nova análise do gestor.', v_r.protocol_code),
    auth.uid(), format('%s (Reenvio)', v_r.broker_name), now()
  );

  return jsonb_build_object('protocol_code', v_r.protocol_code, 'status', 'aguardando_confirmacao', 'review_expires_at', v_new_review_exp);
end;
$$;

revoke all on function public.resubmit_returned_reservation_request(text, text, text, text, text, text, text, text, text) from public;
grant execute on function public.resubmit_returned_reservation_request(text, text, text, text, text, text, text, text, text) to anon, authenticated;

-- 6.5 Atualizar manage_unit_reservation para suportar: confirm (inicia contagem 24/36/48h), return_correction, reject, extend, cancel, convert_sale
create or replace function public.manage_unit_reservation(
  p_reservation_id uuid,
  p_action text,
  p_extra_hours integer default null,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_res public.unit_reservations%rowtype;
  v_unit public.units%rowtype;
  v_dev public.developments%rowtype;
  v_org public.organizations%rowtype;
  v_uid uuid := auth.uid();
  v_actor text;
  v_new_expires timestamptz;
  v_hours integer;
  v_clean_reason text := public.sanitize_plain_text(p_reason, 600);
begin
  if v_uid is null then
    raise exception 'Autenticação necessária.';
  end if;

  select * into v_res from public.unit_reservations where id = p_reservation_id for update;
  if not found then
    raise exception 'Solicitação/reserva não encontrada.';
  end if;

  if not public.has_org_role(v_res.organization_id, array['owner', 'admin']) then
    raise exception 'Apenas proprietários e administradores podem executar esta ação.';
  end if;

  select * into v_unit from public.units where id = v_res.unit_id for update;
  select * into v_dev from public.developments where id = v_res.development_id;
  select * into v_org from public.organizations where id = v_res.organization_id;
  v_actor := coalesce(auth.jwt()->>'email', v_uid::text);

  if p_action = 'confirm' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa') then
      raise exception 'Apenas solicitações pendentes ou ativas podem ser confirmadas.';
    end if;
    -- PRAZO DA RESERVA CONFIRMADA (24, 36 ou 48h) COMEÇA A CONTAR EXATAMENTE NA CONFIRMAÇÃO DO GESTOR!
    v_hours := coalesce(p_extra_hours, v_dev.reservation_duration_hours, v_org.default_reservation_hours, v_res.duration_hours, 24);
    if v_hours not in (24, 36, 48) then v_hours := 24; end if;
    v_new_expires := now() + make_interval(hours => v_hours);

    update public.unit_reservations
    set
      status = 'confirmada',
      duration_hours = v_hours,
      confirmed_at = now(),
      confirmed_by = v_uid,
      reviewed_at = now(),
      reviewed_by = v_uid,
      expires_at = v_new_expires,
      updated_at = now()
    where id = v_res.id;

    update public.units
    set status = 'reservada', reserved_until = v_new_expires, updated_at = now()
    where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'reservada', 'confirmada',
      v_res.customer_id, v_res.id,
      format('Solicitação %s confirmada pelo gestor. Unidade RESERVADA por %sh (expira em %s). %s',
        v_res.protocol_code, v_hours,
        to_char(v_new_expires at time zone 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI'),
        coalesce(v_clean_reason, '')
      ),
      v_uid, v_actor, now()
    );

  elsif p_action = 'return_correction' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao') then
      raise exception 'Apenas solicitações em análise podem ser devolvidas para correção.';
    end if;
    if length(coalesce(v_clean_reason, '')) < 3 then
      raise exception 'Informe uma mensagem explicando quais dados precisam ser corrigidos.';
    end if;

    update public.unit_reservations
    set
      status = 'devolvida_correcao',
      review_message = v_clean_reason,
      reviewed_at = now(),
      reviewed_by = v_uid,
      updated_at = now()
    where id = v_res.id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'em_analise', 'devolvida',
      v_res.customer_id, v_res.id,
      format('Solicitação %s devolvida para correção: %s', v_res.protocol_code, v_clean_reason),
      v_uid, v_actor, now()
    );

  elsif p_action = 'reject' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao') then
      raise exception 'Apenas solicitações pendentes podem ser recusadas.';
    end if;
    if length(coalesce(v_clean_reason, '')) < 3 then
      raise exception 'Informe o motivo da recusa.';
    end if;

    update public.unit_reservations
    set
      status = 'recusada',
      rejection_reason = v_clean_reason,
      reviewed_at = now(),
      reviewed_by = v_uid,
      updated_at = now()
    where id = v_res.id;

    update public.units
    set status = 'disponivel', reserved_until = null, updated_at = now()
    where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'disponivel', 'recusada',
      v_res.customer_id, v_res.id,
      format('Solicitação %s recusada pelo gestor. Motivo: %s', v_res.protocol_code, v_clean_reason),
      v_uid, v_actor, now()
    );

  elsif p_action = 'extend' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Apenas reservas confirmadas/ativas podem ser prorrogadas.';
    end if;
    v_hours := coalesce(p_extra_hours, 24);
    if v_hours not in (24, 36, 48) then
      raise exception 'Prorrogação permitida apenas por 24, 36 ou 48 horas.';
    end if;
    v_new_expires := greatest(coalesce(v_res.expires_at, now()), now()) + make_interval(hours => v_hours);

    update public.unit_reservations set expires_at = v_new_expires, updated_at = now() where id = v_res.id;
    update public.units set reserved_until = v_new_expires, updated_at = now() where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'reservada', 'prorrogada',
      v_res.customer_id, v_res.id,
      format('Reserva %s prorrogada em +%sh (nova expiração: %s). %s',
        v_res.protocol_code, v_hours,
        to_char(v_new_expires at time zone 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI'),
        coalesce(v_clean_reason, '')
      ),
      v_uid, v_actor, now()
    );

  elsif p_action = 'cancel' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada') then
      raise exception 'Esta solicitação/reserva não está ativa.';
    end if;

    update public.unit_reservations
    set status = 'cancelada', cancelled_at = now(), cancelled_by = v_uid, cancellation_reason = v_clean_reason, updated_at = now()
    where id = v_res.id;

    update public.units set status = 'disponivel', reserved_until = null, updated_at = now() where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'disponivel', 'cancelada',
      v_res.customer_id, v_res.id,
      coalesce(v_clean_reason, format('Reserva %s cancelada pelo gestor.', v_res.protocol_code)),
      v_uid, v_actor, now()
    );

  elsif p_action = 'convert_sale' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Confirme a reserva antes de convertê-la em venda.';
    end if;

    update public.unit_reservations
    set status = 'convertida_venda', converted_at = now(), converted_by = v_uid, updated_at = now()
    where id = v_res.id;

    update public.units set status = 'vendida', reserved_until = null, updated_at = now() where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'vendida', 'vendida',
      v_res.customer_id, v_res.id,
      coalesce(v_clean_reason, format('Reserva %s convertida em venda com registro explícito.', v_res.protocol_code)),
      v_uid, v_actor, now()
    );

  else
    raise exception 'Ação inválida: %.', p_action;
  end if;

  return jsonb_build_object(
    'reservation_id', v_res.id,
    'protocol_code', v_res.protocol_code,
    'action', p_action,
    'expires_at', coalesce(v_new_expires, v_res.expires_at)
  );
end;
$$;

revoke all on function public.manage_unit_reservation(uuid, text, integer, text) from public, anon;
grant execute on function public.manage_unit_reservation(uuid, text, integer, text) to authenticated;

comment on table public.reservation_rate_limits is 'Controle anti-abuso (rate limit) para envios públicos de solicitação de reserva.';
