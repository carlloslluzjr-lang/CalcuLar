-- Migration: 202612010001_reservations_quadra_lote_contracts.sql
-- CalcuLar: Ampliação do Espelho de Vendas & Disponibilidade
-- 1) Fluxo "Tenho Interesse" com reserva transacional e expiração automática (24h / 36h / 48h)
-- 2) Identificação estruturada de Quadra e Lote (com rótulos configuráveis por tipo de empreendimento)
-- 3) Modelos de contrato e contratos gerados com versionamento, RLS multiempresa e Supabase Storage

-- ============================================================================
-- 1. CONFIGURAÇÃO DE PRAZO DE RESERVA E RÓTULOS POR EMPRESA / EMPREENDIMENTO
-- ============================================================================

alter table public.organizations
  add column if not exists default_reservation_hours integer not null default 24
    check (default_reservation_hours in (24, 36, 48));

grant update(default_reservation_hours) on public.organizations to authenticated;

comment on column public.organizations.default_reservation_hours is
  'Prazo padrão de duração de reservas (24, 36 ou 48 horas). Editável apenas por owner/admin.';

alter table public.developments
  add column if not exists reservation_duration_hours integer not null default 24
    check (reservation_duration_hours in (24, 36, 48)),
  add column if not exists block_label text not null default 'Quadra'
    check (length(trim(block_label)) between 1 and 40),
  add column if not exists unit_label text not null default 'Lote'
    check (length(trim(unit_label)) between 1 and 40),
  add column if not exists whatsapp_number text;

-- Ajustar rótulos padrão para empreendimentos existentes conforme o tipo, sem perder dados
update public.developments
set
  block_label = case
    when product_type in ('loteamento', 'terreno') then 'Quadra'
    when product_type = 'imovel' then 'Torre'
    when product_type = 'casa' then 'Quadra'
    when product_type = 'comercial' then 'Bloco'
    else 'Bloco'
  end,
  unit_label = case
    when product_type in ('loteamento', 'terreno') then 'Lote'
    when product_type = 'imovel' then 'Apartamento'
    when product_type = 'casa' then 'Casa'
    when product_type = 'comercial' then 'Sala'
    else 'Unidade'
  end
where block_label = 'Quadra' and unit_label = 'Lote' and product_type not in ('loteamento', 'terreno');

-- Garantir que apenas owner ou admin alterem reservation_duration_hours no empreendimento
create or replace function public.enforce_development_reservation_admin_only()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.reservation_duration_hours is distinct from old.reservation_duration_hours then
    if auth.uid() is not null and not public.has_org_role(new.organization_id, array['owner', 'admin']) then
      raise exception 'Apenas proprietários e administradores podem alterar o prazo de duração da reserva.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_developments_reservation_admin_only on public.developments;
create trigger trg_developments_reservation_admin_only
  before update on public.developments
  for each row
  execute function public.enforce_development_reservation_admin_only();

-- ============================================================================
-- 2. QUADRA E LOTE ESTRUTURADOS NA TABELA UNITS (MIGRAÇÃO SEM PERDA DE DADOS)
-- ============================================================================

alter table public.units
  add column if not exists quadra text,
  add column if not exists lote text,
  add column if not exists reserved_until timestamptz;

-- Migrar dados existentes de block -> quadra e unit_number -> lote sem sobrescrever nada já preenchido
update public.units
set
  quadra = coalesce(
    nullif(trim(quadra), ''),
    nullif(trim(regexp_replace(coalesce(block, ''), '^(quadra|qd\.?|bloco|bl\.?|torre)\s*', '', 'i')), ''),
    nullif(trim(block), '')
  ),
  lote = coalesce(
    nullif(trim(lote), ''),
    nullif(trim(regexp_replace(coalesce(unit_number, ''), '^(lote|lt\.?|apto\.?|apartamento|casa|unidade|unid\.?|sala)\s*', '', 'i')), ''),
    nullif(trim(unit_number), '')
  )
where quadra is null or lote is null;

-- Manter sincronismo bidirecional seguro entre (quadra, lote) e (block, unit_number)
create or replace function public.sync_unit_quadra_lote()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if nullif(trim(coalesce(new.quadra, '')), '') is null and nullif(trim(coalesce(new.block, '')), '') is not null then
    new.quadra := nullif(trim(regexp_replace(new.block, '^(quadra|qd\.?)\s*', '', 'i')), '');
    if new.quadra is null then
      new.quadra := trim(new.block);
    end if;
  elsif nullif(trim(coalesce(new.block, '')), '') is null and nullif(trim(coalesce(new.quadra, '')), '') is not null then
    new.block := trim(new.quadra);
  end if;

  if nullif(trim(coalesce(new.lote, '')), '') is null and nullif(trim(coalesce(new.unit_number, '')), '') is not null then
    new.lote := nullif(trim(regexp_replace(new.unit_number, '^(lote|lt\.?)\s*', '', 'i')), '');
    if new.lote is null then
      new.lote := trim(new.unit_number);
    end if;
  elsif nullif(trim(coalesce(new.unit_number, '')), '') is null and nullif(trim(coalesce(new.lote, '')), '') is not null then
    new.unit_number := trim(new.lote);
  end if;

  return new;
end;
$$;

drop trigger if exists trg_units_sync_quadra_lote on public.units;
create trigger trg_units_sync_quadra_lote
  before insert or update on public.units
  for each row
  execute function public.sync_unit_quadra_lote();

create index if not exists units_org_dev_quadra_lote_idx
  on public.units(organization_id, development_id, quadra, lote);

create index if not exists units_reserved_until_idx
  on public.units(status, reserved_until)
  where status = 'reservada';

-- ============================================================================
-- 3. AMPLIAÇÃO DE CUSTOMERS PARA DADOS CONTRATUAIS (COMPLEMENTÁVEIS)
-- ============================================================================

alter table public.customers
  add column if not exists cpf text,
  add column if not exists rg text,
  add column if not exists marital_status text
    check (marital_status is null or marital_status in ('solteiro','casado','divorciado','viuvo','uniao_estavel','outro')),
  add column if not exists profession text,
  add column if not exists nationality text default 'Brasileiro(a)',
  add column if not exists address text,
  add column if not exists city text,
  add column if not exists state char(2),
  add column if not exists zip_code text,
  add column if not exists spouse_name text,
  add column if not exists spouse_cpf text,
  add column if not exists updated_at timestamptz not null default now();

drop trigger if exists customers_touch_updated_at on public.customers;
create trigger customers_touch_updated_at
  before update on public.customers
  for each row
  execute function public.touch_updated_at();

create index if not exists customers_org_cpf_idx
  on public.customers(organization_id, cpf)
  where cpf is not null;

-- ============================================================================
-- 4. TABELA DE RESERVAS E INTERESSES DE UNIDADES (UNIT_RESERVATIONS)
-- ============================================================================

create table if not exists public.unit_reservations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  unit_id uuid not null,
  customer_id uuid,
  simulation_id uuid,

  -- Dados do cliente / lead
  client_name text not null check (length(trim(client_name)) between 2 and 140),
  client_phone text not null check (length(regexp_replace(client_phone, '\D', '', 'g')) between 10 and 15),
  client_email text not null check (position('@' in trim(client_email)) > 1),
  client_cpf text,
  client_rg text,
  client_marital_status text
    check (client_marital_status is null or client_marital_status in ('solteiro','casado','divorciado','viuvo','uniao_estavel','outro')),
  client_profession text,
  client_nationality text default 'Brasileiro(a)',
  client_address text,
  client_city text,
  client_state char(2),
  client_zip_code text,
  spouse_name text,
  spouse_cpf text,

  -- Dados da imobiliária e corretor responsável
  agency_name text not null check (length(trim(agency_name)) between 2 and 140),
  broker_name text not null check (length(trim(broker_name)) between 2 and 140),
  broker_phone text not null check (length(regexp_replace(broker_phone, '\D', '', 'g')) between 10 and 15),
  broker_email text,
  broker_creci text,
  broker_user_id uuid references auth.users(id) on delete set null,

  -- Ciclo de vida e prazo da reserva
  status text not null default 'ativa'
    check (status in ('ativa','confirmada','expirada','cancelada','convertida_venda')),
  duration_hours integer not null default 24 check (duration_hours in (24, 36, 48)),
  reserved_at timestamptz not null default now(),
  expires_at timestamptz not null,
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users(id) on delete set null,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users(id) on delete set null,
  cancellation_reason text,
  converted_at timestamptz,
  converted_by uuid references auth.users(id) on delete set null,
  expired_at timestamptz,
  notes text,
  source text not null default 'espelho_vendas',

  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete cascade,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete cascade,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null,
  foreign key (organization_id, simulation_id) references public.simulations(organization_id, id) on delete set null
);

-- RESTRIÇÃO CRÍTICA DE CONCORRÊNCIA: impede duas reservas ativas/confirmadas simultâneas para a mesma unidade
create unique index if not exists unit_reservations_one_active_per_unit_idx
  on public.unit_reservations(unit_id)
  where status in ('ativa', 'confirmada');

create index if not exists unit_reservations_org_status_idx
  on public.unit_reservations(organization_id, status, expires_at asc);

create index if not exists unit_reservations_org_dev_idx
  on public.unit_reservations(organization_id, development_id, reserved_at desc);

create index if not exists unit_reservations_broker_idx
  on public.unit_reservations(organization_id, broker_user_id)
  where broker_user_id is not null;

drop trigger if exists unit_reservations_touch_updated_at on public.unit_reservations;
create trigger unit_reservations_touch_updated_at
  before update on public.unit_reservations
  for each row
  execute function public.touch_updated_at();

-- ============================================================================
-- 5. AMPLIAÇÃO DE UNIT_STATUS_HISTORY (AUDITORIA DE SISTEMA E RESPONSÁVEIS)
-- ============================================================================

alter table public.unit_status_history
  alter column changed_by drop not null;

alter table public.unit_status_history
  add column if not exists actor_label text,
  add column if not exists event_type text
    check (event_type is null or event_type in ('disponivel','reservada','confirmada','prorrogada','expirada','cancelada','vendida','bloqueada')),
  add column if not exists reservation_id uuid;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'unit_status_history_reservation_fk') then
    alter table public.unit_status_history
      add constraint unit_status_history_reservation_fk
      foreign key (organization_id, reservation_id)
      references public.unit_reservations(organization_id, id)
      on delete set null;
  end if;
end $$;

create index if not exists unit_history_reservation_idx
  on public.unit_status_history(organization_id, reservation_id)
  where reservation_id is not null;

-- ============================================================================
-- 6. EXPIRAÇÃO AUTOMÁTICA NO SERVIDOR + AGENDAMENTO PG_CRON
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
    select r.id, r.organization_id, r.unit_id, r.customer_id, r.client_name, r.broker_name, r.expires_at
    from public.unit_reservations r
    where r.status = 'ativa'
      and r.expires_at <= now()
    for update skip locked
  loop
    update public.unit_reservations
    set
      status = 'expirada',
      expired_at = now(),
      updated_at = now()
    where id = v_rec.id;

    update public.units
    set
      status = 'disponivel',
      reserved_until = null,
      updated_at = now()
    where id = v_rec.unit_id
      and status = 'reservada';

    insert into public.unit_status_history (
      organization_id,
      unit_id,
      previous_status,
      new_status,
      event_type,
      customer_id,
      reservation_id,
      notes,
      changed_by,
      actor_label,
      changed_at
    ) values (
      v_rec.organization_id,
      v_rec.unit_id,
      'reservada',
      'disponivel',
      'expirada',
      v_rec.customer_id,
      v_rec.id,
      format('Reserva expirada automaticamente após o prazo (%s). Cliente: %s | Corretor: %s.',
        to_char(v_rec.expires_at at time zone 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI'),
        coalesce(v_rec.client_name, '—'),
        coalesce(v_rec.broker_name, '—')
      ),
      null,
      'sistema',
      now()
    );

    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;

revoke all on function public.expire_overdue_unit_reservations() from public, anon;
grant execute on function public.expire_overdue_unit_reservations() to authenticated;

-- Agendamento automático no servidor via pg_cron (a cada 5 minutos) quando disponível
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;

  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid)
    from cron.job
    where jobname = 'calcular_expire_unit_reservations';

    perform cron.schedule(
      'calcular_expire_unit_reservations',
      '*/5 * * * *',
      'select public.expire_overdue_unit_reservations();'
    );
  end if;
exception when others then
  -- Em ambientes sem permissão para pg_cron (ex.: Docker local mínimo), a expiração ainda
  -- ocorre automaticamente em toda leitura/reserva via RPC e pode ser disparada por Edge Function agendada.
  raise notice 'pg_cron indisponível neste ambiente (%). Use Scheduled Function ou habilite pg_cron no Supabase.', sqlerrm;
end $$;

-- ============================================================================
-- 7. RPCs TRANSACIONAIS: ESPELHO PÚBLICO, RESERVA SEM DUPLICIDADE E GESTÃO
-- ============================================================================

-- 7.1 Atualizar RPC do espelho de vendas público (sem expor PII de clientes nem notes internas)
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
  v_result jsonb;
begin
  -- Garante liberação imediata de unidades com reserva expirada
  perform public.expire_overdue_unit_reservations();

  select
    id, organization_id, name, product_type, stage, address, city, state,
    description, units_count, reference_value, reservation_duration_hours,
    block_label, unit_label, whatsapp_number
  into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    return jsonb_build_object('error', 'Empreendimento não encontrado ou arquivado.');
  end if;

  select name, brand_color, brand_logo_data_url, default_reservation_hours
  into v_org
  from public.organizations
  where id = v_dev.organization_id;

  -- Retorna unidades com quadra/lote e expiração da reserva (SEM expor dados pessoais do comprador nem notes)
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

  v_result := jsonb_build_object(
    'development', jsonb_build_object(
      'id', v_dev.id,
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

  return v_result;
end;
$$;

grant execute on function public.get_public_development_units(uuid) to anon, authenticated;

-- 7.2 RPC transacional "Tenho Interesse" -> Cria reserva com lock de linha e anti-duplicidade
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
  v_customer_id uuid;
  v_actor_label text;
  v_caller_uid uuid := auth.uid();
  v_clean_email text := lower(trim(coalesce(p_client_email, '')));
  v_clean_phone text := trim(coalesce(p_client_phone, ''));
  v_clean_broker_phone text := trim(coalesce(p_broker_phone, ''));
  v_clean_cpf text := nullif(trim(coalesce(p_client_cpf, '')), '');
  v_clean_marital text := nullif(lower(trim(coalesce(p_client_marital_status, ''))), '');
begin
  -- Validações obrigatórias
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

  -- Expira eventuais reservas vencidas antes de validar disponibilidade
  perform public.expire_overdue_unit_reservations();

  -- Bloqueia a linha da unidade em transação (evita condição de corrida / reserva duplicada)
  select * into v_unit
  from public.units
  where id = p_unit_id
  for update;

  if not found then
    raise exception 'Unidade não encontrada.';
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
      and r.status in ('ativa', 'confirmada')
  ) then
    raise exception 'Esta unidade já possui uma reserva ativa no momento.';
  end if;

  select * into v_org from public.organizations where id = v_unit.organization_id;

  v_duration := coalesce(v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24);
  if v_duration not in (24, 36, 48) then
    v_duration := 24;
  end if;
  v_expires_at := now() + make_interval(hours => v_duration);

  -- Vincular ou criar cliente na tabela customers (se existir criador válido na organização)
  select c.id into v_customer_id
  from public.customers c
  where c.organization_id = v_unit.organization_id
    and (
      (v_clean_cpf is not null and c.cpf = v_clean_cpf)
      or lower(coalesce(c.email, '')) = v_clean_email
    )
  limit 1;

  if v_customer_id is null then
    insert into public.customers (
      organization_id, name, email, phone, source, owner_label,
      cpf, rg, marital_status, profession, nationality,
      address, city, state, zip_code, spouse_name, spouse_cpf,
      created_by
    ) values (
      v_unit.organization_id,
      trim(p_client_name),
      v_clean_email,
      v_clean_phone,
      'Espelho de Vendas',
      format('%s (%s)', trim(p_broker_name), trim(p_agency_name)),
      v_clean_cpf,
      nullif(trim(coalesce(p_client_rg, '')), ''),
      v_clean_marital,
      nullif(trim(coalesce(p_client_profession, '')), ''),
      coalesce(nullif(trim(coalesce(p_client_nationality, '')), ''), 'Brasileiro(a)'),
      nullif(trim(coalesce(p_client_address, '')), ''),
      nullif(trim(coalesce(p_client_city, '')), ''),
      nullif(upper(trim(coalesce(p_client_state, ''))), ''),
      nullif(trim(coalesce(p_client_zip_code, '')), ''),
      nullif(trim(coalesce(p_spouse_name, '')), ''),
      nullif(trim(coalesce(p_spouse_cpf, '')), ''),
      coalesce(v_caller_uid, v_dev.created_by)
    )
    returning id into v_customer_id;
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

  -- Inserir reserva
  insert into public.unit_reservations (
    organization_id, development_id, unit_id, customer_id, simulation_id,
    client_name, client_phone, client_email,
    client_cpf, client_rg, client_marital_status, client_profession, client_nationality,
    client_address, client_city, client_state, client_zip_code, spouse_name, spouse_cpf,
    agency_name, broker_name, broker_phone, broker_email, broker_creci, broker_user_id,
    status, duration_hours, reserved_at, expires_at, notes, source, created_by
  ) values (
    v_unit.organization_id, v_unit.development_id, v_unit.id, v_customer_id, p_simulation_id,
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
    'ativa', v_duration, now(), v_expires_at,
    nullif(trim(coalesce(p_notes, '')), ''),
    case when v_caller_uid is null then 'espelho_publico' else 'sistema_interno' end,
    v_caller_uid
  )
  returning id into v_res_id;

  -- Atualizar situação da unidade para reservada
  update public.units
  set
    status = 'reservada',
    reserved_until = v_expires_at,
    updated_at = now()
  where id = v_unit.id;

  v_actor_label := format('%s (%s)', trim(p_broker_name), trim(p_agency_name));

  -- Registrar histórico
  insert into public.unit_status_history (
    organization_id, unit_id, previous_status, new_status, event_type,
    customer_id, simulation_id, reservation_id, notes, changed_by, actor_label, changed_at
  ) values (
    v_unit.organization_id, v_unit.id, 'disponivel', 'reservada', 'reservada',
    v_customer_id, p_simulation_id, v_res_id,
    format('Reserva registrada por %s horas. Cliente: %s | Imobiliária: %s | Corretor: %s.',
      v_duration, trim(p_client_name), trim(p_agency_name), trim(p_broker_name)
    ),
    v_caller_uid,
    v_actor_label,
    now()
  );

  return jsonb_build_object(
    'reservation_id', v_res_id,
    'unit_id', v_unit.id,
    'customer_id', v_customer_id,
    'status', 'ativa',
    'duration_hours', v_duration,
    'reserved_at', now(),
    'expires_at', v_expires_at
  );
end;
$$;

revoke all on function public.create_public_unit_reservation(
  uuid, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, uuid
) from public;
grant execute on function public.create_public_unit_reservation(
  uuid, text, text, text, text, text, text,
  text, text, text, text, text, text, text, text, text, text, text, text, text, text, uuid
) to anon, authenticated;

-- 7.3 RPC para loteadora/incorporadora confirmar, prorrogar, cancelar ou converter reserva em venda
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
  v_uid uuid := auth.uid();
  v_actor text;
  v_new_expires timestamptz;
  v_hours integer;
begin
  if v_uid is null then
    raise exception 'Autenticação necessária.';
  end if;

  select * into v_res
  from public.unit_reservations
  where id = p_reservation_id
  for update;

  if not found then
    raise exception 'Reserva não encontrada.';
  end if;

  if not public.has_org_role(v_res.organization_id, array['owner', 'admin']) then
    raise exception 'Apenas proprietários e administradores podem confirmar, prorrogar, cancelar ou converter reservas.';
  end if;

  select * into v_unit from public.units where id = v_res.unit_id for update;
  v_actor := coalesce(auth.jwt()->>'email', v_uid::text);

  if p_action = 'confirm' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Apenas reservas ativas podem ser confirmadas.';
    end if;
    update public.unit_reservations
    set status = 'confirmada', confirmed_at = now(), confirmed_by = v_uid, updated_at = now()
    where id = v_res.id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'reservada', 'confirmada',
      v_res.customer_id, v_res.id,
      coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'Reserva confirmada pela loteadora/incorporadora.'),
      v_uid, v_actor, now()
    );

  elsif p_action = 'extend' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Apenas reservas ativas ou confirmadas podem ser prorrogadas.';
    end if;
    v_hours := coalesce(p_extra_hours, 24);
    if v_hours not in (24, 36, 48) then
      raise exception 'Prorrogação permitida apenas por 24, 36 ou 48 horas.';
    end if;
    v_new_expires := greatest(v_res.expires_at, now()) + make_interval(hours => v_hours);

    update public.unit_reservations
    set expires_at = v_new_expires, updated_at = now()
    where id = v_res.id;

    update public.units
    set reserved_until = v_new_expires, updated_at = now()
    where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'reservada', 'prorrogada',
      v_res.customer_id, v_res.id,
      format('Reserva prorrogada em +%sh (nova expiração: %s). %s',
        v_hours,
        to_char(v_new_expires at time zone 'America/Sao_Paulo', 'DD/MM/YYYY HH24:MI'),
        coalesce(nullif(trim(coalesce(p_reason, '')), ''), '')
      ),
      v_uid, v_actor, now()
    );

  elsif p_action = 'cancel' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Esta reserva não está ativa.';
    end if;
    update public.unit_reservations
    set
      status = 'cancelada',
      cancelled_at = now(),
      cancelled_by = v_uid,
      cancellation_reason = nullif(trim(coalesce(p_reason, '')), ''),
      updated_at = now()
    where id = v_res.id;

    update public.units
    set status = 'disponivel', reserved_until = null, updated_at = now()
    where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'disponivel', 'cancelada',
      v_res.customer_id, v_res.id,
      coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'Reserva cancelada pela loteadora/incorporadora.'),
      v_uid, v_actor, now()
    );

  elsif p_action = 'convert_sale' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Apenas reservas ativas ou confirmadas podem ser convertidas em venda.';
    end if;
    update public.unit_reservations
    set status = 'convertida_venda', converted_at = now(), converted_by = v_uid, updated_at = now()
    where id = v_res.id;

    update public.units
    set status = 'vendida', reserved_until = null, updated_at = now()
    where id = v_res.unit_id;

    insert into public.unit_status_history(
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_res.unit_id, v_unit.status, 'vendida', 'vendida',
      v_res.customer_id, v_res.id,
      coalesce(nullif(trim(coalesce(p_reason, '')), ''), 'Reserva convertida em venda com registro explícito.'),
      v_uid, v_actor, now()
    );

  else
    raise exception 'Ação inválida: %. Use confirm, extend, cancel ou convert_sale.', p_action;
  end if;

  return jsonb_build_object(
    'reservation_id', v_res.id,
    'action', p_action,
    'expires_at', coalesce(v_new_expires, v_res.expires_at)
  );
end;
$$;

revoke all on function public.manage_unit_reservation(uuid, text, integer, text) from public, anon;
grant execute on function public.manage_unit_reservation(uuid, text, integer, text) to authenticated;

-- ============================================================================
-- 8. MODELOS DE CONTRATO E CONTRATOS GERADOS (VERSIONADOS)
-- ============================================================================

create table if not exists public.contract_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid,
  name text not null check (length(trim(name)) between 2 and 140),
  description text,
  body_template text not null check (length(trim(body_template)) >= 20),
  required_fields text[] not null default array['nome_cliente','cpf','quadra','lote','area_m2','valor_total']::text[],
  version integer not null default 1 check (version > 0),
  active boolean not null default true,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete cascade
);

create index if not exists contract_templates_org_dev_idx
  on public.contract_templates(organization_id, development_id, active);

drop trigger if exists contract_templates_touch_updated_at on public.contract_templates;
create trigger contract_templates_touch_updated_at
  before update on public.contract_templates
  for each row
  execute function public.touch_updated_at();

create table if not exists public.unit_contracts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  unit_id uuid not null,
  reservation_id uuid,
  customer_id uuid,
  simulation_id uuid,
  template_id uuid,
  version integer not null default 1 check (version > 0),
  title text not null check (length(trim(title)) between 2 and 180),
  status text not null default 'gerado' check (status in ('gerado','assinado','cancelado')),
  rendered_html text not null,
  variables_snapshot jsonb not null default '{}'::jsonb,
  storage_path text,
  generated_by uuid not null references auth.users(id),
  generated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete cascade,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete cascade,
  foreign key (organization_id, reservation_id) references public.unit_reservations(organization_id, id) on delete set null,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null,
  foreign key (organization_id, simulation_id) references public.simulations(organization_id, id) on delete set null,
  foreign key (organization_id, template_id) references public.contract_templates(organization_id, id) on delete set null
);

create index if not exists unit_contracts_org_unit_idx
  on public.unit_contracts(organization_id, unit_id, version desc);

create index if not exists unit_contracts_org_res_idx
  on public.unit_contracts(organization_id, reservation_id, version desc);

drop trigger if exists unit_contracts_touch_updated_at on public.unit_contracts;
create trigger unit_contracts_touch_updated_at
  before update on public.unit_contracts
  for each row
  execute function public.touch_updated_at();

-- ============================================================================
-- 9. ROW LEVEL SECURITY (ISOLAMENTO MULTIEMPRESA E PERMISSÕES POR PAPEL)
-- ============================================================================

alter table public.unit_reservations enable row level security;
alter table public.contract_templates enable row level security;
alter table public.unit_contracts enable row level security;

revoke all on public.unit_reservations, public.contract_templates, public.unit_contracts from anon;
grant select, insert, update, delete on public.unit_reservations, public.contract_templates, public.unit_contracts to authenticated;

-- Políticas para unit_reservations
-- Owner/Admin/Manager veem todas as reservas da empresa; Broker vê apenas as que registrou
drop policy if exists unit_reservations_read_role on public.unit_reservations;
create policy unit_reservations_read_role on public.unit_reservations
  for select to authenticated
  using (
    public.has_org_role(organization_id, array['owner','admin','manager','viewer'])
    or (
      public.has_org_role(organization_id, array['broker'])
      and (broker_user_id = (select auth.uid()) or created_by = (select auth.uid()))
    )
  );

drop policy if exists unit_reservations_insert_team on public.unit_reservations;
create policy unit_reservations_insert_team on public.unit_reservations
  for insert to authenticated
  with check (
    public.has_org_role(organization_id, array['owner','admin','manager','broker'])
  );

drop policy if exists unit_reservations_update_admin_or_own_data on public.unit_reservations;
create policy unit_reservations_update_admin_or_own_data on public.unit_reservations
  for update to authenticated
  using (
    public.has_org_role(organization_id, array['owner','admin'])
    or (
      public.has_org_role(organization_id, array['broker'])
      and (broker_user_id = (select auth.uid()) or created_by = (select auth.uid()))
      and status in ('ativa','confirmada')
    )
  )
  with check (
    public.has_org_role(organization_id, array['owner','admin'])
    or (
      public.has_org_role(organization_id, array['broker'])
      and (broker_user_id = (select auth.uid()) or created_by = (select auth.uid()))
    )
  );

drop policy if exists unit_reservations_delete_admin on public.unit_reservations;
create policy unit_reservations_delete_admin on public.unit_reservations
  for delete to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']));

-- Políticas para contract_templates (apenas owner/admin criam, editam ou excluem)
drop policy if exists contract_templates_read_member on public.contract_templates;
create policy contract_templates_read_member on public.contract_templates
  for select to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists contract_templates_insert_admin on public.contract_templates;
create policy contract_templates_insert_admin on public.contract_templates
  for insert to authenticated
  with check (
    public.has_org_role(organization_id, array['owner','admin'])
    and created_by = (select auth.uid())
  );

drop policy if exists contract_templates_update_admin on public.contract_templates;
create policy contract_templates_update_admin on public.contract_templates
  for update to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists contract_templates_delete_admin on public.contract_templates;
create policy contract_templates_delete_admin on public.contract_templates
  for delete to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']));

-- Políticas para unit_contracts
drop policy if exists unit_contracts_read_role on public.unit_contracts;
create policy unit_contracts_read_role on public.unit_contracts
  for select to authenticated
  using (
    public.has_org_role(organization_id, array['owner','admin','manager','viewer'])
    or (
      public.has_org_role(organization_id, array['broker'])
      and generated_by = (select auth.uid())
    )
  );

drop policy if exists unit_contracts_insert_team on public.unit_contracts;
create policy unit_contracts_insert_team on public.unit_contracts
  for insert to authenticated
  with check (
    public.has_org_role(organization_id, array['owner','admin','manager','broker'])
    and generated_by = (select auth.uid())
  );

drop policy if exists unit_contracts_update_admin on public.unit_contracts;
create policy unit_contracts_update_admin on public.unit_contracts
  for update to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists unit_contracts_delete_admin on public.unit_contracts;
create policy unit_contracts_delete_admin on public.unit_contracts
  for delete to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']));

-- ============================================================================
-- 10. SUPABASE STORAGE: BUCKET PRIVADO DE CONTRATOS (ISOLAMENTO POR EMPRESA)
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'contracts',
  'contracts',
  false,
  20971520,
  array['application/pdf', 'text/html']
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Caminho obrigatório: <organization_id>/<development_id>/<arquivo.pdf>
drop policy if exists "Contracts Read Member" on storage.objects;
create policy "Contracts Read Member" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'contracts'
    and public.is_org_member((storage.foldername(name))[1]::uuid)
  );

drop policy if exists "Contracts Insert Team" on storage.objects;
create policy "Contracts Insert Team" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'contracts'
    and public.has_org_role((storage.foldername(name))[1]::uuid, array['owner','admin','manager','broker'])
  );

drop policy if exists "Contracts Update Admin" on storage.objects;
create policy "Contracts Update Admin" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'contracts'
    and public.has_org_role((storage.foldername(name))[1]::uuid, array['owner','admin'])
  );

drop policy if exists "Contracts Delete Admin" on storage.objects;
create policy "Contracts Delete Admin" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'contracts'
    and public.has_org_role((storage.foldername(name))[1]::uuid, array['owner','admin'])
  );

comment on table public.unit_reservations is 'Registros de interesse e reservas de unidades com prazo automático (24h, 36h ou 48h) e controle anti-duplicidade.';
comment on table public.contract_templates is 'Modelos de contrato com campos variáveis configuráveis por empresa ou empreendimento (owner/admin).';
comment on table public.unit_contracts is 'Contratos preenchidos automaticamente e versionados, vinculados à unidade, reserva e cliente.';
