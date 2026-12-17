-- Migration: 202612140002_public_map_payment_conditions.sql
-- Fase 3 — Condições Comerciais Estruturadas no Espelho Público (CalcuLar):
--   1. Amplia public.price_tables com campos estruturados opcionais de entrada, prazo,
--      desconto à vista e perfil de taxa padrão (preservando todos os registros existentes).
--   2. Cria a RPC pública controlada public.get_public_development_commercial_terms(p_dev_id)
--      expondo apenas tabelas vigentes, regras comerciais ativas e perfis de taxa do
--      empreendimento (zero dados pessoais de clientes, corretores ou reservas).

-- ============================================================================
-- 1. CAMPOS ESTRUTURADOS OPCIONAIS EM PUBLIC.PRICE_TABLES
-- ============================================================================

alter table public.price_tables
  add column if not exists down_payment_pct numeric(5, 2)
    check (down_payment_pct is null or down_payment_pct between 0 and 100),
  add column if not exists down_payment_installments integer
    check (down_payment_installments is null or down_payment_installments between 1 and 24),
  add column if not exists default_term_months integer
    check (default_term_months is null or default_term_months between 1 and 480),
  add column if not exists cash_discount_pct numeric(5, 2)
    check (cash_discount_pct is null or cash_discount_pct between 0 and 50),
  add column if not exists rate_profile_id uuid,
  add column if not exists payment_options jsonb not null default '[]'::jsonb;

-- FK composta opcional garantindo isolamento multiempresa com rate_profiles
do $$
begin
  if exists (
    select 1
    from information_schema.table_constraints
    where table_schema = 'public'
      and table_name = 'rate_profiles'
      and constraint_type in ('UNIQUE', 'PRIMARY KEY')
  ) and not exists (
    select 1 from pg_constraint where conname = 'price_tables_rate_profile_org_fk'
  ) then
    if not exists (
      select 1 from pg_constraint
      where conrelid = 'public.rate_profiles'::regclass
        and conname = 'rate_profiles_org_id_unique'
    ) then
      alter table public.rate_profiles add constraint rate_profiles_org_id_unique unique (organization_id, id);
    end if;
    alter table public.price_tables
      add constraint price_tables_rate_profile_org_fk
      foreign key (organization_id, rate_profile_id)
      references public.rate_profiles(organization_id, id)
      on delete set null;
  end if;
exception when others then
  null;
end $$;

-- ============================================================================
-- 2. RPC CONTROLADA: CONDIÇÕES COMERCIAIS PÚBLICAS DO EMPREENDIMENTO (ZERO PII)
-- ============================================================================

alter table public.rate_profiles
  add column if not exists min_entry_pct numeric(6,2),
  add column if not exists max_term_months integer,
  add column if not exists monthly_insurance numeric(10,2);

create or replace function public.get_public_development_commercial_terms(p_dev_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev record;
  v_today date;
  v_tables jsonb;
  v_rules jsonb;
  v_rates jsonb;
begin
  -- Data atual no fuso de Brasília
  v_today := (now() at time zone 'America/Sao_Paulo')::date;

  select id, organization_id, product_type
  into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    return jsonb_build_object(
      'price_tables', '[]'::jsonb,
      'commercial_rules', '[]'::jsonb,
      'rate_profiles', '[]'::jsonb
    );
  end if;

  -- Tabelas de preço ativas e vigentes do empreendimento (sem campos internos/autoria)
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', pt.id,
        'development_id', pt.development_id,
        'name', pt.name,
        'valid_from', pt.valid_from,
        'valid_to', pt.valid_to,
        'base_meter_price', pt.base_meter_price,
        'payment_conditions', pt.payment_conditions,
        'down_payment_pct', pt.down_payment_pct,
        'down_payment_installments', pt.down_payment_installments,
        'default_term_months', pt.default_term_months,
        'cash_discount_pct', pt.cash_discount_pct,
        'rate_profile_id', pt.rate_profile_id,
        'payment_options', pt.payment_options,
        'active', pt.active
      )
      order by pt.valid_from desc, pt.created_at desc
    ),
    '[]'::jsonb
  )
  into v_tables
  from public.price_tables pt
  where pt.organization_id = v_dev.organization_id
    and (pt.development_id = v_dev.id or pt.development_id is null)
    and pt.active = true
    and (pt.valid_from is null or pt.valid_from <= v_today)
    and (pt.valid_to is null or pt.valid_to >= v_today);

  -- Regras comerciais ativas e vigentes (descontos/bônus públicos, sem autoria)
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', cr.id,
        'development_id', cr.development_id,
        'unit_id', cr.unit_id,
        'unit_category', cr.unit_category,
        'name', cr.name,
        'description', cr.description,
        'scope', cr.scope,
        'min_area', cr.min_area,
        'max_area', cr.max_area,
        'discount_pct', cr.discount_pct,
        'discount_val', cr.discount_val,
        'bonus_val', cr.bonus_val,
        'bonus_desc', cr.bonus_desc,
        'fixed_meter_price', cr.fixed_meter_price,
        'priority', cr.priority,
        'valid_from', cr.valid_from,
        'valid_to', cr.valid_to,
        'rounding_mode', cr.rounding_mode,
        'active', cr.active
      )
      order by cr.priority desc, cr.valid_from desc
    ),
    '[]'::jsonb
  )
  into v_rules
  from public.commercial_rules cr
  where cr.organization_id = v_dev.organization_id
    and (cr.development_id = v_dev.id or cr.scope = 'company')
    and cr.active = true
    and (cr.valid_from is null or cr.valid_from <= v_today)
    and (cr.valid_to is null or cr.valid_to >= v_today);

  -- Perfis de taxa ativos compatíveis com o tipo de produto do empreendimento
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', rp.id,
        'name', rp.name,
        'product_type', rp.product_type,
        'method_code', rp.method_code,
        'annual_rate_pct', rp.annual_rate_pct,
        'rate_basis', rp.rate_basis,
        'index_name', rp.index_name,
        'index_rate_pct', rp.index_rate_pct,
        'correction_months', rp.correction_months,
        'min_entry_pct', rp.min_entry_pct,
        'max_term_months', rp.max_term_months,
        'monthly_insurance', rp.monthly_insurance,
        'active', rp.active
      )
      order by rp.created_at asc
    ),
    '[]'::jsonb
  )
  into v_rates
  from public.rate_profiles rp
  where rp.organization_id = v_dev.organization_id
    and rp.active = true
    and (rp.product_type = v_dev.product_type or rp.product_type is null);

  return jsonb_build_object(
    'development_id', v_dev.id,
    'price_tables', v_tables,
    'commercial_rules', v_rules,
    'rate_profiles', v_rates,
    'timestamp', now()
  );
end;
$$;

grant execute on function public.get_public_development_commercial_terms(uuid) to anon, authenticated;
