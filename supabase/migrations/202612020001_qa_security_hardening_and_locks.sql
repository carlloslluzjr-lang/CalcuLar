-- Migration: 202612020001_qa_security_hardening_and_locks.sql
-- Blindagem de segurança (P0/P1) identificada na auditoria QA & Backtest CalcuLar:
--   1. CRIT-02: Remove policies amplas developments_read_public / units_read_public (isolamento multi-tenant).
--   2. CRIT-03: Revoga create_public_unit_reservation para anon e restringe reserva direta interna a owner/admin.
--   3. ALTO-01: Torna p_showcase_token obrigatório para chamadas anônimas em submit_reservation_request.
--   4. ALTO-02: Restringe UPDATE direto em units (remove broker) e adiciona trigger de proteção em unit_reservations.
--   5. ALTO-03: Adiciona colunas locked_until/locked_by/locked_by_user_id e RPC segura toggle_unit_holding_lock (15m).
--   6. MED-05:  Função try_parse_uuid() segura nas políticas de Storage (unit-images e contracts).
--   7. BAIXO-01: Revoga explicitamente privilégios de anon em organization_branches.

-- ============================================================================
-- 1. ISOLAMENTO MULTI-TENANT E DEFESA EM PROFUNDIDADE (CRIT-02, BAIXO-01)
-- ============================================================================

drop policy if exists developments_read_public on public.developments;
drop policy if exists units_read_public on public.units;

revoke all on public.organization_branches from anon;

-- ============================================================================
-- 2. HELPER SEGURO PARA UUID EM POLICIES DE STORAGE (MED-05)
-- ============================================================================

create or replace function public.try_parse_uuid(p_text text)
returns uuid
language plpgsql
immutable
strict
set search_path = ''
as $$
begin
  return p_text::uuid;
exception when invalid_text_representation then
  return null;
end;
$$;

revoke all on function public.try_parse_uuid(text) from public;
grant execute on function public.try_parse_uuid(text) to authenticated;

-- Políticas seguras de Storage: unit-images
drop policy if exists "Unit Images Read Member" on storage.objects;
create policy "Unit Images Read Member" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'unit-images'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.is_org_member(public.try_parse_uuid((storage.foldername(name))[1]))
  );

drop policy if exists "Unit Images Insert Manager" on storage.objects;
create policy "Unit Images Insert Manager" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'unit-images'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin','manager'])
  );

drop policy if exists "Unit Images Update Manager" on storage.objects;
create policy "Unit Images Update Manager" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'unit-images'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin','manager'])
  );

drop policy if exists "Unit Images Delete Admin" on storage.objects;
create policy "Unit Images Delete Admin" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'unit-images'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin'])
  );

-- Políticas seguras de Storage: contracts
drop policy if exists "Contracts Read Member" on storage.objects;
create policy "Contracts Read Member" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'contracts'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.is_org_member(public.try_parse_uuid((storage.foldername(name))[1]))
  );

drop policy if exists "Contracts Insert Team" on storage.objects;
create policy "Contracts Insert Team" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'contracts'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin','manager','broker'])
  );

drop policy if exists "Contracts Update Admin" on storage.objects;
create policy "Contracts Update Admin" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'contracts'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin'])
  );

drop policy if exists "Contracts Delete Admin" on storage.objects;
create policy "Contracts Delete Admin" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'contracts'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin'])
  );

-- ============================================================================
-- 3. COLUNAS E RPC SEGURA PARA TRAVA DE ATENDIMENTO 15 MIN (ALTO-03)
-- ============================================================================

alter table public.units
  add column if not exists locked_until timestamptz,
  add column if not exists locked_by text,
  add column if not exists locked_by_user_id uuid references auth.users(id) on delete set null;

create index if not exists units_locked_until_idx
  on public.units(organization_id, locked_until)
  where locked_until is not null;

-- Atualiza política de UPDATE em units: apenas owner/admin/manager (ALTO-02)
-- Corretores usam RPCs controladas (submit_reservation_request e toggle_unit_holding_lock).
drop policy if exists units_update_member on public.units;
drop policy if exists units_update_manager_admin on public.units;
create policy units_update_manager_admin on public.units
  for update to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']))
  with check (public.has_org_role(organization_id, array['owner','admin','manager']));

-- RPC segura para Trava de Atendimento de 15 minutos
create or replace function public.toggle_unit_holding_lock(
  p_unit_id uuid,
  p_release boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_unit public.units%rowtype;
  v_actor text;
  v_is_admin boolean;
  v_expires timestamptz;
begin
  if v_uid is null then
    raise exception 'Autenticação obrigatória para travar uma unidade.';
  end if;

  select * into v_unit
  from public.units
  where id = p_unit_id
  for update;

  if not found then
    raise exception 'Unidade não encontrada.';
  end if;

  if not public.has_org_role(v_unit.organization_id, array['owner','admin','manager','broker']) then
    raise exception 'Sem permissão para operar unidades desta organização.';
  end if;

  if v_unit.status in ('vendida', 'bloqueada') then
    raise exception 'Esta unidade não pode receber trava de atendimento (situação: %).', v_unit.status;
  end if;

  v_is_admin := public.has_org_role(v_unit.organization_id, array['owner','admin','manager']);

  select coalesce(
    nullif(trim(p.full_name), ''),
    nullif(trim(u.email), ''),
    'Corretor'
  ) into v_actor
  from auth.users u
  left join public.profiles p on p.user_id = u.id
  where u.id = v_uid;

  if p_release then
    if v_unit.locked_until is not null
       and v_unit.locked_until > now()
       and v_unit.locked_by_user_id is distinct from v_uid
       and not v_is_admin then
      raise exception 'Apenas o corretor responsável ou um administrador pode liberar esta trava.';
    end if;

    update public.units
    set locked_until = null, locked_by = null, locked_by_user_id = null, updated_at = now()
    where id = v_unit.id;

    return jsonb_build_object(
      'unit_id', v_unit.id,
      'locked', false,
      'locked_until', null,
      'locked_by', null
    );
  end if;

  if v_unit.locked_until is not null
     and v_unit.locked_until > now()
     and v_unit.locked_by_user_id is distinct from v_uid then
    raise exception 'Unidade em atendimento temporário por % até %.',
      coalesce(v_unit.locked_by, 'outro corretor'),
      to_char(v_unit.locked_until at time zone 'America/Sao_Paulo', 'HH24:MI');
  end if;

  v_expires := now() + interval '15 minutes';
  update public.units
  set locked_until = v_expires, locked_by = v_actor, locked_by_user_id = v_uid, updated_at = now()
  where id = v_unit.id;

  return jsonb_build_object(
    'unit_id', v_unit.id,
    'locked', true,
    'locked_until', v_expires,
    'locked_by', v_actor
  );
end;
$$;

revoke all on function public.toggle_unit_holding_lock(uuid, boolean) from public, anon;
grant execute on function public.toggle_unit_holding_lock(uuid, boolean) to authenticated;

-- ============================================================================
-- 4. PROTEÇÃO DE COLUNAS EM UNIT_RESERVATIONS PARA CORRETORES (ALTO-02)
-- ============================================================================

create or replace function public.guard_unit_reservation_broker_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Se o caller for owner/admin (ou ação interna de RPC sem uid / service role), permite
  if auth.uid() is null or public.has_org_role(old.organization_id, array['owner','admin']) then
    return new;
  end if;

  -- Corretores só podem complementar dados cadastrais do cliente/contrato;
  -- nunca alterar ciclo de vida, prazos, protocolo ou vínculos estruturais.
  if new.organization_id is distinct from old.organization_id
     or new.development_id is distinct from old.development_id
     or new.unit_id is distinct from old.unit_id
     or new.protocol_code is distinct from old.protocol_code
     or new.status is distinct from old.status
     or new.duration_hours is distinct from old.duration_hours
     or new.review_deadline_hours is distinct from old.review_deadline_hours
     or new.reserved_at is distinct from old.reserved_at
     or new.expires_at is distinct from old.expires_at
     or new.review_expires_at is distinct from old.review_expires_at
     or new.confirmed_at is distinct from old.confirmed_at
     or new.confirmed_by is distinct from old.confirmed_by
     or new.cancelled_at is distinct from old.cancelled_at
     or new.cancelled_by is distinct from old.cancelled_by
     or new.converted_at is distinct from old.converted_at
     or new.converted_by is distinct from old.converted_by
     or new.reviewed_at is distinct from old.reviewed_at
     or new.reviewed_by is distinct from old.reviewed_by
     or new.rejected_at is distinct from old.rejected_at
     or new.rejected_by is distinct from old.rejected_by
     or new.expired_at is distinct from old.expired_at then
    raise exception 'Apenas proprietários e administradores podem alterar status, prazos ou dados de auditoria de reservas.';
  end if;

  return new;
end;
$$;

drop trigger if exists unit_reservations_guard_broker_update on public.unit_reservations;
create trigger unit_reservations_guard_broker_update
  before update on public.unit_reservations
  for each row
  execute function public.guard_unit_reservation_broker_update();

-- ============================================================================
-- 5. REVOGAÇÃO DA RPC LEGADA PARA ANON E RESTRIÇÃO INTERNA (CRIT-03)
-- ============================================================================

create or replace function public.create_public_unit_reservation(
  p_unit_id uuid,
  p_client_name text,
  p_client_phone text,
  p_client_email text,
  p_agency_name text,
  p_broker_name text,
  p_broker_phone text,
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
  p_broker_email text default null,
  p_broker_creci text default null,
  p_notes text default null,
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
  v_duration integer;
  v_expires_at timestamptz;
  v_res_id uuid;
  v_protocol text;
  v_customer_id uuid;
  v_actor_label text;
  v_caller_uid uuid := auth.uid();
  v_clean_email text := lower(trim(coalesce(p_client_email, '')));
  v_clean_phone text := trim(coalesce(p_client_phone, ''));
  v_clean_broker_phone text := trim(coalesce(p_broker_phone, ''));
  v_clean_cpf text := nullif(trim(coalesce(p_client_cpf, '')), '');
  v_clean_marital text := nullif(lower(trim(coalesce(p_client_marital_status, ''))), '');
begin
  -- Segurança CRIT-03: reserva direta sem conferência só é permitida para owner/admin autenticados
  if v_caller_uid is null then
    raise exception 'Solicitações externas devem utilizar o fluxo oficial com conferência do gestor.';
  end if;

  if length(trim(coalesce(p_client_name, ''))) < 2 then
    raise exception 'Informe o nome completo do cliente.';
  end if;
  if length(regexp_replace(v_clean_phone, '\D', '', 'g')) not between 10 and 15 then
    raise exception 'Informe um telefone válido para o cliente (com DDD).';
  end if;
  if position('@' in v_clean_email) <= 1 or position('.' in split_part(v_clean_email, '@', 2)) <= 1 then
    raise exception 'Informe um e-mail válido para o cliente.';
  end if;
  if length(trim(coalesce(p_agency_name, ''))) < 2 then
    raise exception 'Informe o nome da imobiliária.';
  end if;
  if length(trim(coalesce(p_broker_name, ''))) < 2 then
    raise exception 'Informe o nome do corretor responsável.';
  end if;
  if length(regexp_replace(v_clean_broker_phone, '\D', '', 'g')) not between 10 and 15 then
    raise exception 'Informe um telefone válido do corretor ou da imobiliária (com DDD).';
  end if;

  perform public.expire_overdue_unit_reservations();

  select * into v_unit
  from public.units
  where id = p_unit_id
  for update;

  if not found then
    raise exception 'Unidade não encontrada.';
  end if;

  if not public.has_org_role(v_unit.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem criar reserva direta sem fila de análise.';
  end if;

  select * into v_dev
  from public.developments
  where id = v_unit.development_id
    and (archived = false or archived is null);

  if not found then
    raise exception 'Empreendimento indisponível ou arquivado.';
  end if;

  if v_unit.status <> 'disponivel' then
    raise exception 'Esta unidade não está mais disponível (situação atual: %).', v_unit.status;
  end if;

  if exists (
    select 1 from public.unit_reservations r
    where r.unit_id = v_unit.id
      and r.status in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada')
  ) then
    raise exception 'Esta unidade já possui uma solicitação em análise ou reserva ativa no momento.';
  end if;

  select * into v_org from public.organizations where id = v_unit.organization_id;

  v_duration := coalesce(v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24);
  if v_duration not in (24, 36, 48) then
    v_duration := 24;
  end if;
  v_expires_at := now() + make_interval(hours => v_duration);
  v_res_id := gen_random_uuid();
  v_protocol := 'RES-' || to_char(now(), 'YYYY') || '-' || upper(substr(replace(v_res_id::text, '-', ''), 1, 6));

  select c.id into v_customer_id
  from public.customers c
  where c.organization_id = v_unit.organization_id
    and ((v_clean_cpf is not null and c.cpf = v_clean_cpf) or lower(coalesce(c.email, '')) = v_clean_email)
  limit 1;

  if v_customer_id is null then
    insert into public.customers (
      organization_id, name, email, phone, source, owner_label,
      cpf, rg, marital_status, profession, nationality,
      address, city, state, zip_code, spouse_name, spouse_cpf,
      created_by
    ) values (
      v_unit.organization_id, trim(p_client_name), v_clean_email, v_clean_phone,
      'Reserva Interna', format('%s (%s)', trim(p_broker_name), trim(p_agency_name)),
      v_clean_cpf, nullif(trim(coalesce(p_client_rg, '')), ''), v_clean_marital,
      nullif(trim(coalesce(p_client_profession, '')), ''),
      coalesce(nullif(trim(coalesce(p_client_nationality, '')), ''), 'Brasileiro(a)'),
      nullif(trim(coalesce(p_client_address, '')), ''),
      nullif(trim(coalesce(p_client_city, '')), ''),
      nullif(upper(trim(coalesce(p_client_state, ''))), ''),
      nullif(trim(coalesce(p_client_zip_code, '')), ''),
      nullif(trim(coalesce(p_spouse_name, '')), ''),
      nullif(trim(coalesce(p_spouse_cpf, '')), ''),
      v_caller_uid
    ) returning id into v_customer_id;
  else
    update public.customers
    set
      phone = coalesce(nullif(v_clean_phone, ''), phone),
      cpf = coalesce(v_clean_cpf, cpf),
      rg = coalesce(nullif(trim(coalesce(p_client_rg, '')), ''), rg),
      marital_status = coalesce(v_clean_marital, marital_status),
      profession = coalesce(nullif(trim(coalesce(p_client_profession, '')), ''), profession),
      address = coalesce(nullif(trim(coalesce(p_client_address, '')), ''), address),
      city = coalesce(nullif(trim(coalesce(p_client_city, '')), ''), city),
      state = coalesce(nullif(upper(trim(coalesce(p_client_state, ''))), ''), state),
      zip_code = coalesce(nullif(trim(coalesce(p_client_zip_code, '')), ''), zip_code),
      spouse_name = coalesce(nullif(trim(coalesce(p_spouse_name, '')), ''), spouse_name),
      spouse_cpf = coalesce(nullif(trim(coalesce(p_spouse_cpf, '')), ''), spouse_cpf),
      updated_at = now()
    where id = v_customer_id;
  end if;

  insert into public.unit_reservations (
    id, protocol_code, organization_id, development_id, unit_id, customer_id, simulation_id,
    client_name, client_phone, client_email,
    client_cpf, client_rg, client_marital_status, client_profession, client_nationality,
    client_address, client_city, client_state, client_zip_code, spouse_name, spouse_cpf,
    agency_name, broker_name, broker_phone, broker_email, broker_creci, broker_user_id,
    status, duration_hours, reserved_at, expires_at, confirmed_at, confirmed_by, notes, source, created_by
  ) values (
    v_res_id, v_protocol, v_unit.organization_id, v_unit.development_id, v_unit.id, v_customer_id, p_simulation_id,
    trim(p_client_name), v_clean_phone, v_clean_email,
    v_clean_cpf, nullif(trim(coalesce(p_client_rg, '')), ''), v_clean_marital,
    nullif(trim(coalesce(p_client_profession, '')), ''),
    coalesce(nullif(trim(coalesce(p_client_nationality, '')), ''), 'Brasileiro(a)'),
    nullif(trim(coalesce(p_client_address, '')), ''),
    nullif(trim(coalesce(p_client_city, '')), ''),
    nullif(upper(trim(coalesce(p_client_state, ''))), ''),
    nullif(trim(coalesce(p_client_zip_code, '')), ''),
    nullif(trim(coalesce(p_spouse_name, '')), ''),
    nullif(trim(coalesce(p_spouse_cpf, '')), ''),
    trim(p_agency_name), trim(p_broker_name), v_clean_broker_phone,
    nullif(lower(trim(coalesce(p_broker_email, ''))), ''),
    nullif(trim(coalesce(p_broker_creci, '')), ''),
    v_caller_uid,
    'confirmada', v_duration, now(), v_expires_at, now(), v_caller_uid,
    nullif(trim(coalesce(p_notes, '')), ''),
    'sistema_interno',
    v_caller_uid
  );

  update public.units
  set status = 'reservada', reserved_until = v_expires_at, locked_until = null, locked_by = null, locked_by_user_id = null, updated_at = now()
  where id = v_unit.id;

  v_actor_label := format('%s (%s)', trim(p_broker_name), trim(p_agency_name));

  insert into public.unit_status_history (
    organization_id, unit_id, previous_status, new_status, event_type,
    customer_id, simulation_id, reservation_id, notes, changed_by, actor_label, changed_at
  ) values (
    v_unit.organization_id, v_unit.id, 'disponivel', 'reservada', 'reservada',
    v_customer_id, p_simulation_id, v_res_id,
    format('Reserva interna %s criada (%sh). Cliente: %s | Corretor: %s.', v_protocol, v_duration, trim(p_client_name), v_actor_label),
    v_caller_uid, v_actor_label, now()
  );

  return jsonb_build_object(
    'reservation_id', v_res_id,
    'protocol_code', v_protocol,
    'unit_id', v_unit.id,
    'status', 'confirmada',
    'duration_hours', v_duration,
    'expires_at', v_expires_at
  );
end;
$$;

revoke all on function public.create_public_unit_reservation(
  uuid, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, uuid
) from public, anon;
grant execute on function public.create_public_unit_reservation(
  uuid, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, uuid
) to authenticated;

-- ============================================================================
-- 6. OBRIGATORIEDADE DO TOKEN PÚBLICO EM SUBMIT_RESERVATION_REQUEST (ALTO-01)
-- ============================================================================

create or replace function public.submit_reservation_request(
  p_dev_id uuid,
  p_unit_id uuid,
  p_showcase_token uuid default null,
  p_client_name text default null,
  p_client_phone text default null,
  p_client_email text default null,
  p_broker_name text default null,
  p_broker_phone text default null,
  p_agency_name text default null,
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
  if coalesce(trim(p_website), '') <> '' then
    raise exception 'Envio bloqueado pela verificação de segurança.';
  end if;

  if p_declaration_accepted is distinct from true then
    raise exception 'Confirme a declaração de veracidade e ciência de que a reserva depende da confirmação do gestor.';
  end if;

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

  perform public.expire_overdue_unit_reservations();

  select * into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    raise exception 'Empreendimento indisponível ou arquivado.';
  end if;

  -- ALTO-01: Token público OBRIGATÓRIO para chamadores anônimos quando configurado no empreendimento
  if v_caller_uid is null
     and v_dev.public_showcase_token is not null
     and (p_showcase_token is null or v_dev.public_showcase_token is distinct from p_showcase_token) then
    raise exception 'Link público inválido ou desatualizado. Atualize a página do espelho de vendas.';
  end if;

  if coalesce(v_dev.require_broker_creci, false) and length(coalesce(v_b_creci, '')) < 3 then
    raise exception 'Este empreendimento exige a informação do CRECI do corretor.';
  end if;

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

  insert into public.reservation_rate_limits(requester_key, development_id, unit_id)
  values (v_req_key, v_dev.id, v_unit.id);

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

  update public.units
  set status = 'em_analise', reserved_until = v_review_expires_at, locked_until = null, locked_by = null, locked_by_user_id = null, updated_at = now()
  where id = v_unit.id;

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

-- ============================================================================
-- 7. EXPIRAÇÃO TAMBÉM LIMPA TRAVAS DE ATENDIMENTO VENCIDAS (15 MIN)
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

  -- Limpar travas de atendimento (15m) vencidas
  update public.units
  set locked_until = null, locked_by = null, locked_by_user_id = null
  where locked_until is not null
    and locked_until <= now();

  -- Limpeza de rate limits antigos (> 24h)
  delete from public.reservation_rate_limits where created_at < now() - interval '24 hours';

  return v_count;
end;
$$;

revoke all on function public.expire_overdue_unit_reservations() from public, anon;
grant execute on function public.expire_overdue_unit_reservations() to authenticated;
