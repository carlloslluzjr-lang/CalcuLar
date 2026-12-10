-- ============================================================================
-- CalcuLar Simulador Imobiliário — Fase 2: Cadastro Versionado de Bancos,
-- Modalidades, Regras com Vigência e Histórico, Convênios por Empreendimento,
-- Cache de Índices Oficiais (BCB SGS) e Cenários Salvos (LGPD).
-- ============================================================================
-- REGRAS DE SEGURANÇA E MODELAGEM:
-- 1) Nada de regra fixa no código: tudo parametrizado e versionado no banco.
-- 2) Valores monetários em numeric(14,2); taxas em numeric(10,6)/numeric(8,4);
--    arredondamento HALF_UP documentado.
-- 3) Regras antigas nunca são sobrescritas: atualizações geram nova versão
--    preservando vigência e snapshot em simulações salvas.
-- 4) Data de nascimento e renda bruta (LGPD) protegidas por RLS multiempresa.
-- 5) Aplicar em ambiente de teste antes de produção.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Bancos Configuráveis por Empresa (permite ativar/desativar e novos bancos)
-- ----------------------------------------------------------------------------
create table if not exists public.mortgage_banks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  code text not null check (code ~ '^[a-z0-9_]{2,40}$'),
  name text not null check (length(trim(name)) between 2 and 120),
  short_name text not null check (length(trim(short_name)) between 2 and 40),
  brand_color text not null default '#1468d4',
  official_url text,
  active boolean not null default true,
  display_order integer not null default 1,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, code)
);

create index if not exists mortgage_banks_org_idx on public.mortgage_banks(organization_id, active, display_order);

-- ----------------------------------------------------------------------------
-- 2. Modalidades por Banco (SBPE TR, SBPE IPCA, MCMV Faixas 1–4, Pró-Cotista, etc.)
-- ----------------------------------------------------------------------------
create table if not exists public.mortgage_bank_modalities (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  bank_id uuid not null,
  modality_code text not null check (modality_code ~ '^[A-Z0-9_]{2,40}$'),
  name text not null check (length(trim(name)) between 2 and 140),
  funding_source text not null default 'SBPE' check (funding_source in ('SBPE', 'FGTS', 'SFI', 'CUSTOM')),
  index_name text not null default 'TR' check (index_name in ('TR', 'IPCA', 'FIXED', 'POUPANCA', 'NONE')),
  amortization_systems text[] not null default array['SAC','PRICE'],
  allows_fgts boolean not null default true,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, bank_id, modality_code),
  foreign key (organization_id, bank_id) references public.mortgage_banks(organization_id, id) on delete cascade
);

create index if not exists mortgage_modalities_org_bank_idx on public.mortgage_bank_modalities(organization_id, bank_id, active);

-- ----------------------------------------------------------------------------
-- 3. Regras e Taxas Versionadas com Vigência e Histórico (sem sobrescrever)
-- ----------------------------------------------------------------------------
create table if not exists public.mortgage_rule_versions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  bank_id uuid not null,
  modality_id uuid not null,
  version integer not null default 1 check (version >= 1),
  is_current boolean not null default true,
  valid_from date not null default current_date,
  valid_to date,

  -- Cotas máximas de financiamento (% sobre valor do imóvel)
  max_ltv_sac_new_pct numeric(5,2) not null default 80.00 check (max_ltv_sac_new_pct between 0 and 100),
  max_ltv_price_new_pct numeric(5,2) not null default 80.00 check (max_ltv_price_new_pct between 0 and 100),
  max_ltv_sac_used_pct numeric(5,2) not null default 80.00 check (max_ltv_sac_used_pct between 0 and 100),
  max_ltv_price_used_pct numeric(5,2) not null default 80.00 check (max_ltv_price_used_pct between 0 and 100),
  max_ltv_offplan_pct numeric(5,2) not null default 80.00 check (max_ltv_offplan_pct between 0 and 100),

  -- Prazos e idade limite ao final do contrato (80a 6m = 966 meses)
  min_term_months integer not null default 12 check (min_term_months >= 1),
  max_term_months integer not null default 420 check (max_term_months between 12 and 480),
  max_age_plus_term_months integer not null default 966 check (max_age_plus_term_months between 600 and 1200),
  age_rule text not null default 'oldest_proponent' check (age_rule in ('oldest_proponent', 'weighted_income')),

  -- Comprometimento de renda e limites de valor
  max_income_commitment_sac_pct numeric(5,2) not null default 30.00 check (max_income_commitment_sac_pct between 5 and 60),
  max_income_commitment_price_pct numeric(5,2) not null default 30.00 check (max_income_commitment_price_pct between 5 and 60),
  min_family_income numeric(14,2) check (min_family_income is null or min_family_income >= 0),
  max_family_income numeric(14,2) check (max_family_income is null or max_family_income >= 0),
  min_property_value numeric(14,2) not null default 50000.00 check (min_property_value >= 0),
  max_property_value_sfh numeric(14,2) default 2250000.00 check (max_property_value_sfh is null or max_property_value_sfh >= 0),
  max_property_value_sfi numeric(14,2) check (max_property_value_sfi is null or max_property_value_sfi >= 0),
  max_financed_amount numeric(14,2) check (max_financed_amount is null or max_financed_amount >= 0),

  -- Taxas anuais por perfil (NULL quando pendente de confirmação oficial — nunca inventar!)
  rate_basis text not null default 'nominal' check (rate_basis in ('nominal', 'effective')),
  rate_new_balcao_pct numeric(8,4) check (rate_new_balcao_pct is null or (rate_new_balcao_pct >= 0 and rate_new_balcao_pct <= 40)),
  rate_new_relationship_pct numeric(8,4) check (rate_new_relationship_pct is null or (rate_new_relationship_pct >= 0 and rate_new_relationship_pct <= 40)),
  rate_new_preferential_pct numeric(8,4) check (rate_new_preferential_pct is null or (rate_new_preferential_pct >= 0 and rate_new_preferential_pct <= 40)),
  rate_used_balcao_pct numeric(8,4) check (rate_used_balcao_pct is null or (rate_used_balcao_pct >= 0 and rate_used_balcao_pct <= 40)),
  rate_used_relationship_pct numeric(8,4) check (rate_used_relationship_pct is null or (rate_used_relationship_pct >= 0 and rate_used_relationship_pct <= 40)),
  rate_used_preferential_pct numeric(8,4) check (rate_used_preferential_pct is null or (rate_used_preferential_pct >= 0 and rate_used_preferential_pct <= 40)),
  rate_offplan_pct numeric(8,4) check (rate_offplan_pct is null or (rate_offplan_pct >= 0 and rate_offplan_pct <= 40)),

  -- Seguros (MIP por faixa etária editável e DFI mensal sobre valor do imóvel) e tarifas
  mip_age_brackets_json jsonb not null default '[]'::jsonb,
  dfi_monthly_pct numeric(8,6) check (dfi_monthly_pct is null or (dfi_monthly_pct >= 0 and dfi_monthly_pct <= 1)),
  monthly_admin_fee numeric(10,2) not null default 25.00 check (monthly_admin_fee >= 0),
  appraisal_fee numeric(10,2) check (appraisal_fee is null or appraisal_fee >= 0),
  initial_other_fees numeric(10,2) not null default 0.00 check (initial_other_fees >= 0),

  -- Rastreabilidade, fonte oficial e pendências explícitas
  source_url text,
  source_notes text,
  last_verified_at date not null default current_date,
  review_alert_days integer not null default 30 check (review_alert_days between 7 and 365),
  pending_fields text[] not null default '{}',
  change_reason text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),

  unique (organization_id, id),
  unique (organization_id, modality_id, version),
  foreign key (organization_id, bank_id) references public.mortgage_banks(organization_id, id) on delete cascade,
  foreign key (organization_id, modality_id) references public.mortgage_bank_modalities(organization_id, id) on delete cascade,
  check (valid_to is null or valid_to >= valid_from),
  check (max_term_months >= min_term_months)
);

create index if not exists mortgage_rules_current_idx
  on public.mortgage_rule_versions(organization_id, modality_id, is_current, valid_from desc);

-- ----------------------------------------------------------------------------
-- 4. Convênios e Condições Diferenciadas por Empreendimento × Banco
-- ----------------------------------------------------------------------------
create table if not exists public.mortgage_development_agreements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  bank_id uuid not null,
  modality_id uuid,
  agreement_name text not null check (length(trim(agreement_name)) between 2 and 120),
  special_rate_pct numeric(8,4) check (special_rate_pct is null or (special_rate_pct >= 0 and special_rate_pct <= 40)),
  special_ltv_sac_pct numeric(5,2) check (special_ltv_sac_pct is null or (special_ltv_sac_pct between 0 and 100)),
  special_ltv_price_pct numeric(5,2) check (special_ltv_price_pct is null or (special_ltv_price_pct between 0 and 100)),
  appraisal_fee_waived boolean not null default false,
  valid_from date not null default current_date,
  valid_to date,
  notes text,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete cascade,
  foreign key (organization_id, bank_id) references public.mortgage_banks(organization_id, id) on delete cascade,
  foreign key (organization_id, modality_id) references public.mortgage_bank_modalities(organization_id, id) on delete set null
);

create index if not exists mortgage_dev_agreements_idx
  on public.mortgage_development_agreements(organization_id, development_id, active);

-- ----------------------------------------------------------------------------
-- 5. Cache Servidor-Side de Índices Oficiais (BCB SGS / IBGE)
-- ----------------------------------------------------------------------------
create table if not exists public.economic_indices_cache (
  index_code text primary key check (index_code in ('TR', 'IPCA', 'SELIC', 'IGPM', 'INCC', 'BCB_REF_SFH', 'BCB_REF_SFI')),
  label text not null,
  series_code text not null,
  annual_rate_pct numeric(10,6) not null,
  monthly_rate_pct numeric(10,6),
  reference_date date,
  source_name text not null default 'Banco Central do Brasil (SGS)',
  source_url text not null,
  is_reference_only boolean not null default false,
  is_fallback boolean not null default false,
  stale_after_days integer not null default 7,
  fetched_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 6. Cenários Salvos da Simulação Automática (Snapshot de Regras + LGPD)
-- ----------------------------------------------------------------------------
create table if not exists public.mortgage_simulation_scenarios (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  simulation_id uuid,
  customer_id uuid,
  development_id uuid,
  unit_id uuid,
  bank_id uuid,
  modality_id uuid,
  rule_version_id uuid,
  amortization_system text not null check (amortization_system in ('SAC', 'PRICE', 'SACOQ2', 'SACOQ12')),
  property_profile text not null default 'novo' check (property_profile in ('novo', 'usado', 'na_planta', 'conveniado')),
  relationship_tier text not null default 'balcao' check (relationship_tier in ('balcao', 'relacionamento', 'preferencial')),
  property_value numeric(14,2) not null check (property_value > 0),
  entry_amount numeric(14,2) not null check (entry_amount >= 0),
  fgts_amount numeric(14,2) not null default 0 check (fgts_amount >= 0),
  financed_amount numeric(14,2) not null check (financed_amount >= 0),
  term_months integer not null check (term_months between 1 and 480),
  nominal_rate_pct numeric(8,4) not null,
  effective_rate_pct numeric(8,4) not null,
  cet_estimated_pct numeric(8,4),
  index_name text not null,
  index_annual_rate_pct numeric(10,6) not null default 0,
  first_installment numeric(14,2) not null,
  last_installment numeric(14,2),
  total_interest numeric(16,2) not null default 0,
  total_paid numeric(16,2) not null default 0,
  eligible boolean not null default true,
  ineligibility_reason text,
  -- Dados sensíveis LGPD (protegidos por RLS multiempresa; nunca gravados em logs técnicos)
  gross_family_income numeric(14,2),
  proponents_birth_dates jsonb not null default '[]'::jsonb,
  -- Snapshot imutável das regras vigentes e índices usados na data da simulação
  rule_snapshot_json jsonb not null default '{}'::jsonb,
  indices_snapshot_json jsonb not null default '{}'::jsonb,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null,
  foreign key (organization_id, bank_id) references public.mortgage_banks(organization_id, id) on delete set null,
  foreign key (organization_id, modality_id) references public.mortgage_bank_modalities(organization_id, id) on delete set null,
  foreign key (organization_id, rule_version_id) references public.mortgage_rule_versions(organization_id, id) on delete set null
);

create index if not exists mortgage_scenarios_org_idx on public.mortgage_simulation_scenarios(organization_id, created_at desc);
create index if not exists mortgage_scenarios_customer_idx on public.mortgage_simulation_scenarios(organization_id, customer_id) where customer_id is not null;

-- Touch updated_at triggers
drop trigger if exists mortgage_banks_touch on public.mortgage_banks;
create trigger mortgage_banks_touch before update on public.mortgage_banks for each row execute function public.touch_updated_at();
drop trigger if exists mortgage_modalities_touch on public.mortgage_bank_modalities;
create trigger mortgage_modalities_touch before update on public.mortgage_bank_modalities for each row execute function public.touch_updated_at();
drop trigger if exists mortgage_agreements_touch on public.mortgage_development_agreements;
create trigger mortgage_agreements_touch before update on public.mortgage_development_agreements for each row execute function public.touch_updated_at();
drop trigger if exists economic_indices_touch on public.economic_indices_cache;
create trigger economic_indices_touch before update on public.economic_indices_cache for each row execute function public.touch_updated_at();

-- Proteção de histórico: impede DELETE em versões de regra já usadas por simulações salvas
create or replace function public.protect_mortgage_rule_history_fn()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.mortgage_simulation_scenarios s where s.rule_version_id = old.id) then
    raise exception 'Esta versão de regra está vinculada a simulações salvas e não pode ser excluída. Crie uma nova versão.';
  end if;
  return old;
end $$;

drop trigger if exists protect_mortgage_rule_history_trg on public.mortgage_rule_versions;
create trigger protect_mortgage_rule_history_trg
  before delete on public.mortgage_rule_versions
  for each row execute function public.protect_mortgage_rule_history_fn();

-- ----------------------------------------------------------------------------
-- 7. RPC para Publicar Nova Versão de Regra (sem sobrescrever a antiga!)
-- ----------------------------------------------------------------------------
create or replace function public.publish_mortgage_rule_version(
  p_organization_id uuid,
  p_bank_id uuid,
  p_modality_id uuid,
  p_rule jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_next_ver integer;
  v_new_id uuid;
  v_valid_from date := coalesce((p_rule->>'valid_from')::date, current_date);
begin
  if not public.has_org_role(p_organization_id, array['owner','admin']) then
    raise exception 'Somente proprietários e administradores podem alterar regras e taxas dos bancos.';
  end if;

  select coalesce(max(version), 0) + 1 into v_next_ver
  from public.mortgage_rule_versions
  where organization_id = p_organization_id and modality_id = p_modality_id;

  -- Encerra vigência da versão anterior preservando o registro histórico intacto
  update public.mortgage_rule_versions
  set is_current = false,
      valid_to = coalesce(valid_to, greatest(valid_from, v_valid_from - 1))
  where organization_id = p_organization_id and modality_id = p_modality_id and is_current = true;

  insert into public.mortgage_rule_versions (
    organization_id, bank_id, modality_id, version, is_current, valid_from, valid_to,
    max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
    min_term_months, max_term_months, max_age_plus_term_months, age_rule,
    max_income_commitment_sac_pct, max_income_commitment_price_pct,
    min_family_income, max_family_income, min_property_value, max_property_value_sfh, max_property_value_sfi, max_financed_amount,
    rate_basis, rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
    rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct, rate_offplan_pct,
    mip_age_brackets_json, dfi_monthly_pct, monthly_admin_fee, appraisal_fee, initial_other_fees,
    source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
  ) values (
    p_organization_id, p_bank_id, p_modality_id, v_next_ver, true, v_valid_from, nullif(p_rule->>'valid_to','')::date,
    coalesce((p_rule->>'max_ltv_sac_new_pct')::numeric, 80),
    coalesce((p_rule->>'max_ltv_price_new_pct')::numeric, 80),
    coalesce((p_rule->>'max_ltv_sac_used_pct')::numeric, 80),
    coalesce((p_rule->>'max_ltv_price_used_pct')::numeric, 80),
    coalesce((p_rule->>'max_ltv_offplan_pct')::numeric, 80),
    coalesce((p_rule->>'min_term_months')::integer, 12),
    coalesce((p_rule->>'max_term_months')::integer, 420),
    coalesce((p_rule->>'max_age_plus_term_months')::integer, 966),
    coalesce(p_rule->>'age_rule', 'oldest_proponent'),
    coalesce((p_rule->>'max_income_commitment_sac_pct')::numeric, 30),
    coalesce((p_rule->>'max_income_commitment_price_pct')::numeric, 30),
    nullif(p_rule->>'min_family_income','')::numeric,
    nullif(p_rule->>'max_family_income','')::numeric,
    coalesce((p_rule->>'min_property_value')::numeric, 50000),
    nullif(p_rule->>'max_property_value_sfh','')::numeric,
    nullif(p_rule->>'max_property_value_sfi','')::numeric,
    nullif(p_rule->>'max_financed_amount','')::numeric,
    coalesce(p_rule->>'rate_basis', 'nominal'),
    nullif(p_rule->>'rate_new_balcao_pct','')::numeric,
    nullif(p_rule->>'rate_new_relationship_pct','')::numeric,
    nullif(p_rule->>'rate_new_preferential_pct','')::numeric,
    nullif(p_rule->>'rate_used_balcao_pct','')::numeric,
    nullif(p_rule->>'rate_used_relationship_pct','')::numeric,
    nullif(p_rule->>'rate_used_preferential_pct','')::numeric,
    nullif(p_rule->>'rate_offplan_pct','')::numeric,
    coalesce(p_rule->'mip_age_brackets_json', '[]'::jsonb),
    nullif(p_rule->>'dfi_monthly_pct','')::numeric,
    coalesce((p_rule->>'monthly_admin_fee')::numeric, 25),
    nullif(p_rule->>'appraisal_fee','')::numeric,
    coalesce((p_rule->>'initial_other_fees')::numeric, 0),
    nullif(p_rule->>'source_url',''),
    nullif(p_rule->>'source_notes',''),
    coalesce((p_rule->>'last_verified_at')::date, current_date),
    coalesce((p_rule->>'review_alert_days')::integer, 30),
    coalesce(array(select jsonb_array_elements_text(coalesce(p_rule->'pending_fields','[]'::jsonb))), '{}'::text[]),
    nullif(p_rule->>'change_reason',''),
    auth.uid()
  )
  returning id into v_new_id;

  return v_new_id;
end $$;

revoke all on function public.publish_mortgage_rule_version(uuid, uuid, uuid, jsonb) from public, anon;
grant execute on function public.publish_mortgage_rule_version(uuid, uuid, uuid, jsonb) to authenticated;

-- ----------------------------------------------------------------------------
-- 8. RLS Multiempresa e Permissões por Papel
-- ----------------------------------------------------------------------------
alter table public.mortgage_banks enable row level security;
alter table public.mortgage_bank_modalities enable row level security;
alter table public.mortgage_rule_versions enable row level security;
alter table public.mortgage_development_agreements enable row level security;
alter table public.economic_indices_cache enable row level security;
alter table public.mortgage_simulation_scenarios enable row level security;

revoke all on public.mortgage_banks, public.mortgage_bank_modalities, public.mortgage_rule_versions, public.mortgage_development_agreements, public.economic_indices_cache, public.mortgage_simulation_scenarios from anon;
grant select, insert, update, delete on public.mortgage_banks, public.mortgage_bank_modalities, public.mortgage_development_agreements, public.mortgage_simulation_scenarios to authenticated;
grant select, insert on public.mortgage_rule_versions to authenticated;
grant select on public.economic_indices_cache to authenticated;

-- Bancos, modalidades, regras e convênios: todos da empresa leem; somente owner/admin alteram
drop policy if exists mortgage_banks_read on public.mortgage_banks;
create policy mortgage_banks_read on public.mortgage_banks for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists mortgage_banks_write on public.mortgage_banks;
create policy mortgage_banks_write on public.mortgage_banks for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists mortgage_mod_read on public.mortgage_bank_modalities;
create policy mortgage_mod_read on public.mortgage_bank_modalities for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists mortgage_mod_write on public.mortgage_bank_modalities;
create policy mortgage_mod_write on public.mortgage_bank_modalities for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists mortgage_rules_read on public.mortgage_rule_versions;
create policy mortgage_rules_read on public.mortgage_rule_versions for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists mortgage_rules_insert on public.mortgage_rule_versions;
create policy mortgage_rules_insert on public.mortgage_rule_versions for insert to authenticated
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists mortgage_agr_read on public.mortgage_development_agreements;
create policy mortgage_agr_read on public.mortgage_development_agreements for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists mortgage_agr_write on public.mortgage_development_agreements;
create policy mortgage_agr_write on public.mortgage_development_agreements for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

-- Cache de índices: leitura por qualquer usuário autenticado; atualização via service_role na Edge Function
drop policy if exists economic_indices_read on public.economic_indices_cache;
create policy economic_indices_read on public.economic_indices_cache for select to authenticated using (true);

-- Cenários salvos (contém renda/data nascimento LGPD): membros leem os da própria empresa (broker lê os próprios)
drop policy if exists mortgage_scen_read on public.mortgage_simulation_scenarios;
create policy mortgage_scen_read on public.mortgage_simulation_scenarios for select to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (public.has_org_role(organization_id, array['broker','viewer']) and created_by = (select auth.uid()))
);
drop policy if exists mortgage_scen_insert on public.mortgage_simulation_scenarios;
create policy mortgage_scen_insert on public.mortgage_simulation_scenarios for insert to authenticated with check (
  public.has_org_role(organization_id, array['owner','admin','manager','broker']) and created_by = (select auth.uid())
);
drop policy if exists mortgage_scen_delete on public.mortgage_simulation_scenarios;
create policy mortgage_scen_delete on public.mortgage_simulation_scenarios for delete to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (public.has_org_role(organization_id, array['broker']) and created_by = (select auth.uid()))
);
