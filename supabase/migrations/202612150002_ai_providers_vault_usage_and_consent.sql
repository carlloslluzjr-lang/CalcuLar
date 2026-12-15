-- ============================================================================
-- Migration: 202612150002_ai_providers_vault_usage_and_consent.sql
-- CalcuLar — Integração Multi-Provedor de IA para Mapas (Fase 2)
-- ============================================================================
-- O que esta migração cria (sem apagar nem substituir tabelas existentes):
--   1. Parametriza limites de IA em public.subscription_plans (plano 2+ liberado;
--      plano corretor bloqueado no servidor).
--   2. public.ai_provider_connections (metadados seguros por empresa/provedor — SEM chaves).
--   3. public.ai_provider_secrets (cofre AES-256-GCM exclusivo do servidor:
--      REVOKE ALL para public, anon e authenticated; acesso apenas via service_role).
--   4. public.ai_organization_consents (registro auditável de consentimento LGPD
--      e aceite reforçado para camadas gratuitas/contributor).
--   5. public.development_ai_settings (habilitar/desabilitar IA por empreendimento).
--   6. public.ai_usage_logs (telemetria de tokens/custo sem conteúdo de plantas/respostas).
--   7. public.development_map_import_ai_runs (resultados validados ligados à importação).
--   8. public.ai_audit_logs (trilha imutável de auditoria sem segredos).
--   9. RPC servidor public.check_org_ai_quota(uuid) para impor plano, consentimento
--      e limites de uso/custo no servidor.
--  10. Políticas RLS multiempresa coerentes com os papéis existentes.
-- ============================================================================

-- ============================================================================
-- 1. ATUALIZA LIMITES DE IA NOS PLANOS PARAMETRIZÁVEIS (PRESERVA CHAVES ATUAIS)
-- ============================================================================

update public.subscription_plans
set limits_json = coalesce(limits_json, '{}'::jsonb) ||
  jsonb_build_object(
    'ai_map_enabled', false,
    'max_ai_map_analyses_month', 0,
    'default_ai_monthly_budget_usd', 0
  ),
  updated_at = now()
where code = 'corretor';

update public.subscription_plans
set limits_json = coalesce(limits_json, '{}'::jsonb) ||
  jsonb_build_object(
    'ai_map_enabled', true,
    'max_ai_map_analyses_month', 30,
    'default_ai_monthly_budget_usd', 25
  ),
  updated_at = now()
where code = 'empresas';

update public.subscription_plans
set limits_json = coalesce(limits_json, '{}'::jsonb) ||
  jsonb_build_object(
    'ai_map_enabled', true,
    'max_ai_map_analyses_month', null,
    'default_ai_monthly_budget_usd', null
  ),
  updated_at = now()
where code = 'master';

-- ============================================================================
-- 2. CONEXÕES DE PROVEDORES DE IA POR EMPRESA (METADADOS SEGUROS — SEM CHAVES)
-- ============================================================================

create table if not exists public.ai_provider_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null
    check (provider in ('gemini', 'openai', 'anthropic', 'meta_muse', 'ollama_self_hosted', 'openai_compatible')),
  display_name text not null check (length(trim(display_name)) between 2 and 120),
  billing_mode text not null default 'byok'
    check (billing_mode in ('byok', 'platform')),
  provider_plan_tier text not null default 'paid'
    check (provider_plan_tier in ('free', 'paid', 'self_hosted')),
  status text not null default 'disconnected'
    check (status in ('disconnected', 'connected', 'attention', 'error')),
  api_key_last4 text
    check (api_key_last4 is null or length(api_key_last4) <= 8),
  custom_base_url text
    check (custom_base_url is null or (length(trim(custom_base_url)) between 8 and 300 and custom_base_url ~* '^https?://')),
  selected_model text
    check (selected_model is null or length(trim(selected_model)) between 1 and 140),
  available_models_json jsonb not null default '[]'::jsonb
    check (jsonb_typeof(available_models_json) = 'array'),
  priority_role text not null default 'inactive'
    check (priority_role in ('primary', 'fallback', 'inactive')),
  monthly_call_limit integer
    check (monthly_call_limit is null or monthly_call_limit >= 0),
  monthly_budget_usd numeric(10, 2)
    check (monthly_budget_usd is null or monthly_budget_usd >= 0),
  alert_threshold_pct integer not null default 80
    check (alert_threshold_pct between 10 and 100),
  allows_training_tier_ack boolean not null default false,
  last_validated_at timestamptz,
  last_error text check (last_error is null or length(last_error) <= 400),
  connected_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  unique (organization_id, provider)
);

create index if not exists ai_provider_connections_org_role_idx
  on public.ai_provider_connections (organization_id, priority_role, status);

-- Garante no máximo 1 provedor principal e 1 alternativo por empresa
create unique index if not exists ai_provider_one_primary_per_org_idx
  on public.ai_provider_connections (organization_id)
  where priority_role = 'primary';

create unique index if not exists ai_provider_one_fallback_per_org_idx
  on public.ai_provider_connections (organization_id)
  where priority_role = 'fallback';

drop trigger if exists ai_provider_connections_touch_updated_at on public.ai_provider_connections;
create trigger ai_provider_connections_touch_updated_at
  before update on public.ai_provider_connections
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 3. COFRE SERVIDOR-ONLY DE CHAVES DE IA (AES-256-GCM — ZERO ACESSO NO BROWSER)
-- ============================================================================

create table if not exists public.ai_provider_secrets (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  connection_id uuid not null unique,
  encrypted_api_key text not null,
  encryption_iv text not null,
  key_version integer not null default 1 check (key_version >= 1),
  rotated_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  foreign key (organization_id, connection_id)
    references public.ai_provider_connections(organization_id, id)
    on delete cascade
);

-- Bloqueio absoluto para public, anon e authenticated (somente service_role em Edge Functions)
alter table public.ai_provider_secrets enable row level security;
revoke all on public.ai_provider_secrets from public, anon, authenticated;

drop trigger if exists ai_provider_secrets_touch_updated_at on public.ai_provider_secrets;
create trigger ai_provider_secrets_touch_updated_at
  before update on public.ai_provider_secrets
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 4. CONSENTIMENTO LGPD E CONFIDENCIALIDADE POR EMPRESA
-- ============================================================================

create table if not exists public.ai_organization_consents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null unique references public.organizations(id) on delete cascade,
  consent_version text not null default '2026-12-v1' check (length(trim(consent_version)) between 2 and 40),
  consent_text_hash text not null check (length(trim(consent_text_hash)) between 8 and 128),
  allows_external_providers boolean not null default true,
  allows_free_tier_training boolean not null default false,
  ai_enabled_for_org boolean not null default true,
  accepted_by uuid references auth.users(id) on delete set null,
  accepted_at timestamptz not null default now(),
  revoked_by uuid references auth.users(id) on delete set null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists ai_org_consents_touch_updated_at on public.ai_organization_consents;
create trigger ai_org_consents_touch_updated_at
  before update on public.ai_organization_consents
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 5. CONFIGURAÇÃO DE IA POR EMPREENDIMENTO (PERMITE DESLIGAR POR PROJETO)
-- ============================================================================

create table if not exists public.development_ai_settings (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  ai_enabled boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),

  primary key (organization_id, development_id),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade
);

drop trigger if exists development_ai_settings_touch_updated_at on public.development_ai_settings;
create trigger development_ai_settings_touch_updated_at
  before update on public.development_ai_settings
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 6. LOGS DE USO E CUSTO POR CHAMADA (SEM CONTEÚDO DE PLANTA OU RESPOSTA)
-- ============================================================================

create table if not exists public.ai_usage_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  connection_id uuid,
  development_id uuid,
  import_id uuid,
  provider text not null
    check (provider in ('gemini', 'openai', 'anthropic', 'meta_muse', 'ollama_self_hosted', 'openai_compatible', 'none')),
  billing_mode text not null default 'byok'
    check (billing_mode in ('byok', 'platform')),
  model_id text check (model_id is null or length(model_id) <= 140),
  action text not null
    check (action in ('validate_key', 'list_models', 'map_vision_analysis', 'map_review_assistant')),
  status text not null
    check (status in ('ok', 'schema_retry_ok', 'fallback_used', 'blocked_limit', 'blocked_plan', 'blocked_consent', 'failed')),
  error_code text check (error_code is null or length(error_code) <= 80),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  estimated_cost_usd numeric(12, 6) not null default 0 check (estimated_cost_usd >= 0),
  latency_ms integer check (latency_ms is null or latency_ms >= 0),
  triggered_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),

  foreign key (organization_id, connection_id)
    references public.ai_provider_connections(organization_id, id)
    on delete set null,
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete set null,
  foreign key (organization_id, import_id)
    references public.development_map_imports(organization_id, id)
    on delete set null
);

create index if not exists ai_usage_logs_org_created_idx
  on public.ai_usage_logs (organization_id, created_at desc);

create index if not exists ai_usage_logs_org_action_status_idx
  on public.ai_usage_logs (organization_id, action, status, created_at desc);

-- ============================================================================
-- 7. EXECUÇÕES ESTRUTURADAS DE IA LIGADAS À IMPORTAÇÃO DO MAPA
-- ============================================================================

create table if not exists public.development_map_import_ai_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  import_id uuid,
  usage_log_id uuid references public.ai_usage_logs(id) on delete set null,
  provider text not null,
  model_id text not null,
  run_kind text not null default 'vision_identify'
    check (run_kind in ('vision_identify', 'review_assistant')),
  fallback_chain_json jsonb not null default '[]'::jsonb,
  validated_suggestions_count integer not null default 0 check (validated_suggestions_count >= 0),
  rejected_hallucinations_count integer not null default 0 check (rejected_hallucinations_count >= 0),
  rejected_overlaps_count integer not null default 0 check (rejected_overlaps_count >= 0),
  accepted_suggestions_count integer not null default 0 check (accepted_suggestions_count >= 0),
  result_summary_json jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),

  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, import_id)
    references public.development_map_imports(organization_id, id)
    on delete cascade
);

create index if not exists dev_map_import_ai_runs_org_import_idx
  on public.development_map_import_ai_runs (organization_id, import_id, created_at desc);

-- ============================================================================
-- 8. TRILHA IMUTÁVEL DE AUDITORIA DE IA (SEM SEGREDOS NEM CONTEÚDO DE PLANTAS)
-- ============================================================================

create table if not exists public.ai_audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  event_type text not null
    check (event_type in (
      'key_connected', 'key_rotated', 'key_removed', 'key_validation_failed',
      'consent_accepted', 'consent_revoked', 'settings_updated',
      'development_ai_toggled', 'limit_blocked',
      'ai_suggestions_applied', 'assistant_action_approved', 'assistant_action_undone'
    )),
  provider text,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists ai_audit_logs_org_created_idx
  on public.ai_audit_logs (organization_id, created_at desc);

-- ============================================================================
-- 9. FUNÇÃO SERVIDOR: VERIFICAÇÃO DE PLANO, CONSENTIMENTO E LIMITES MENSAIS
-- ============================================================================

create or replace function public.check_org_ai_quota(
  p_organization_id uuid,
  p_development_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan_code text := 'empresas';
  v_limits jsonb := '{}'::jsonb;
  v_plan_enabled boolean := false;
  v_plan_call_limit integer := null;
  v_consent public.ai_organization_consents%rowtype;
  v_dev_enabled boolean := true;
  v_primary public.ai_provider_connections%rowtype;
  v_month_start timestamptz := date_trunc('month', now());
  v_calls_used integer := 0;
  v_cost_used numeric(12, 6) := 0;
  v_effective_call_limit integer := null;
  v_effective_budget_usd numeric(10, 2) := null;
  v_alert_pct integer := 80;
  v_pct_used numeric(6, 2) := 0;
begin
  -- Exige membro autenticado da empresa (ou execução via service_role sem auth.uid())
  if auth.uid() is not null and not exists (
    select 1 from public.organization_members
    where organization_id = p_organization_id and user_id = auth.uid()
  ) then
    raise exception 'Acesso negado à empresa informada.';
  end if;

  -- 1. Verifica plano da empresa (Plano 2+ liberado; corretor bloqueado)
  select coalesce(s.plan_code, 'empresas'), coalesce(p.limits_json, '{}'::jsonb)
    into v_plan_code, v_limits
  from public.organization_subscriptions s
  join public.subscription_plans p on p.code = s.plan_code
  where s.organization_id = p_organization_id
  limit 1;

  if not found then
    select code, coalesce(limits_json, '{}'::jsonb)
      into v_plan_code, v_limits
    from public.subscription_plans
    where code = 'empresas'
    limit 1;
  end if;

  v_plan_enabled := coalesce((v_limits->>'ai_map_enabled')::boolean, v_plan_code in ('empresas', 'master'));
  if not v_plan_enabled then
    return jsonb_build_object(
      'allowed', false,
      'reason', 'plan_not_eligible',
      'message', 'Integração de IA para mapas está disponível a partir do plano Imobiliárias, Incorporadoras e Loteadoras.',
      'plan_code', v_plan_code
    );
  end if;

  -- 2. Verifica consentimento LGPD ativo
  select * into v_consent
  from public.ai_organization_consents
  where organization_id = p_organization_id;

  if not found or v_consent.revoked_at is not null or not v_consent.ai_enabled_for_org then
    return jsonb_build_object(
      'allowed', false,
      'reason', 'consent_required',
      'message', 'Consentimento LGPD obrigatório pendente ou IA desativada nas configurações da empresa.',
      'plan_code', v_plan_code
    );
  end if;

  -- 3. Verifica interruptor por empreendimento
  if p_development_id is not null then
    select coalesce(ai_enabled, true) into v_dev_enabled
    from public.development_ai_settings
    where organization_id = p_organization_id and development_id = p_development_id;
    if found and not v_dev_enabled then
      return jsonb_build_object(
        'allowed', false,
        'reason', 'development_disabled',
        'message', 'A IA foi desativada para este empreendimento. Use o modo sem IA.',
        'plan_code', v_plan_code
      );
    end if;
  end if;

  -- 4. Busca conexão principal e calcula consumo do mês atual
  select * into v_primary
  from public.ai_provider_connections
  where organization_id = p_organization_id and priority_role = 'primary' and status = 'connected'
  limit 1;

  select
    count(*) filter (where action in ('map_vision_analysis', 'map_review_assistant') and status in ('ok', 'schema_retry_ok', 'fallback_used')),
    coalesce(sum(estimated_cost_usd), 0)
  into v_calls_used, v_cost_used
  from public.ai_usage_logs
  where organization_id = p_organization_id
    and created_at >= v_month_start;

  if (v_limits->>'max_ai_map_analyses_month') is not null then
    v_plan_call_limit := (v_limits->>'max_ai_map_analyses_month')::integer;
  end if;

  -- Limite efetivo: no modo plataforma vale o menor entre plano e empresa; no BYOK vale o limite configurável da empresa
  if v_primary.id is not null and v_primary.billing_mode = 'byok' then
    v_effective_call_limit := v_primary.monthly_call_limit;
    v_effective_budget_usd := v_primary.monthly_budget_usd;
    v_alert_pct := coalesce(v_primary.alert_threshold_pct, 80);
  else
    v_effective_call_limit := least(
      coalesce(v_plan_call_limit, 999999),
      coalesce(v_primary.monthly_call_limit, 999999)
    );
    if v_effective_call_limit = 999999 then v_effective_call_limit := null; end if;
    v_effective_budget_usd := coalesce(
      v_primary.monthly_budget_usd,
      case when (v_limits->>'default_ai_monthly_budget_usd') is not null
        then (v_limits->>'default_ai_monthly_budget_usd')::numeric(10, 2)
        else null end
    );
    v_alert_pct := coalesce(v_primary.alert_threshold_pct, 80);
  end if;

  if v_effective_call_limit is not null and v_effective_call_limit > 0 then
    v_pct_used := greatest(v_pct_used, round((v_calls_used::numeric / v_effective_call_limit::numeric) * 100, 2));
    if v_calls_used >= v_effective_call_limit then
      return jsonb_build_object(
        'allowed', false,
        'reason', 'monthly_call_limit_reached',
        'message', format('Limite mensal de análises com IA atingido (%s/%s). Continue pelo modo sem IA ou ajuste o limite.', v_calls_used, v_effective_call_limit),
        'plan_code', v_plan_code,
        'calls_used', v_calls_used,
        'call_limit', v_effective_call_limit,
        'cost_used_usd', v_cost_used,
        'budget_usd', v_effective_budget_usd,
        'pct_used', 100
      );
    end if;
  end if;

  if v_effective_budget_usd is not null and v_effective_budget_usd > 0 then
    v_pct_used := greatest(v_pct_used, round((v_cost_used / v_effective_budget_usd) * 100, 2));
    if v_cost_used >= v_effective_budget_usd then
      return jsonb_build_object(
        'allowed', false,
        'reason', 'monthly_budget_reached',
        'message', format('Teto mensal de gasto estimado com IA atingido (US$ %s / US$ %s). Bloqueio preventivo ativado.', round(v_cost_used, 2), v_effective_budget_usd),
        'plan_code', v_plan_code,
        'calls_used', v_calls_used,
        'call_limit', v_effective_call_limit,
        'cost_used_usd', v_cost_used,
        'budget_usd', v_effective_budget_usd,
        'pct_used', 100
      );
    end if;
  end if;

  return jsonb_build_object(
    'allowed', true,
    'reason', 'ok',
    'plan_code', v_plan_code,
    'calls_used', v_calls_used,
    'call_limit', v_effective_call_limit,
    'cost_used_usd', round(v_cost_used, 4),
    'budget_usd', v_effective_budget_usd,
    'alert_threshold_pct', v_alert_pct,
    'alert_triggered', (v_pct_used >= v_alert_pct),
    'pct_used', least(100, v_pct_used)
  );
end;
$$;

revoke all on function public.check_org_ai_quota(uuid, uuid) from public, anon;
grant execute on function public.check_org_ai_quota(uuid, uuid) to authenticated, service_role;

-- ============================================================================
-- 10. ROW LEVEL SECURITY (ISOLAMENTO MULTIEMPRESA + PAPÉIS OWNER/ADMIN)
-- ============================================================================

alter table public.ai_provider_connections enable row level security;
alter table public.ai_organization_consents enable row level security;
alter table public.development_ai_settings enable row level security;
alter table public.ai_usage_logs enable row level security;
alter table public.development_map_import_ai_runs enable row level security;
alter table public.ai_audit_logs enable row level security;

revoke all on public.ai_provider_connections from anon;
revoke all on public.ai_organization_consents from anon;
revoke all on public.development_ai_settings from anon;
revoke all on public.ai_usage_logs from anon;
revoke all on public.development_map_import_ai_runs from anon;
revoke all on public.ai_audit_logs from anon;

-- ai_provider_connections: membros leem metadados seguros; apenas owner/admin alteram
drop policy if exists ai_provider_connections_select on public.ai_provider_connections;
create policy ai_provider_connections_select on public.ai_provider_connections
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_provider_connections.organization_id
      and m.user_id = (select auth.uid())
  ));

drop policy if exists ai_provider_connections_write on public.ai_provider_connections;
create policy ai_provider_connections_write on public.ai_provider_connections
  for all to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_provider_connections.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_provider_connections.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));

-- ai_organization_consents: membros leem status; apenas owner/admin concedem/revogam
drop policy if exists ai_org_consents_select on public.ai_organization_consents;
create policy ai_org_consents_select on public.ai_organization_consents
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_organization_consents.organization_id
      and m.user_id = (select auth.uid())
  ));

drop policy if exists ai_org_consents_write on public.ai_organization_consents;
create policy ai_org_consents_write on public.ai_organization_consents
  for all to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_organization_consents.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_organization_consents.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));

-- development_ai_settings: membros leem; owner/admin alteram
drop policy if exists dev_ai_settings_select on public.development_ai_settings;
create policy dev_ai_settings_select on public.development_ai_settings
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = development_ai_settings.organization_id
      and m.user_id = (select auth.uid())
  ));

drop policy if exists dev_ai_settings_write on public.development_ai_settings;
create policy dev_ai_settings_write on public.development_ai_settings
  for all to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = development_ai_settings.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.organization_members m
    where m.organization_id = development_ai_settings.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));

-- ai_usage_logs: somente leitura para membros da empresa (escrita exclusiva no servidor/service_role)
drop policy if exists ai_usage_logs_select on public.ai_usage_logs;
create policy ai_usage_logs_select on public.ai_usage_logs
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_usage_logs.organization_id
      and m.user_id = (select auth.uid())
  ));

-- development_map_import_ai_runs: somente leitura para membros (escrita no servidor/service_role)
drop policy if exists dev_map_ai_runs_select on public.development_map_import_ai_runs;
create policy dev_map_ai_runs_select on public.development_map_import_ai_runs
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = development_map_import_ai_runs.organization_id
      and m.user_id = (select auth.uid())
  ));

-- ai_audit_logs: imutável; leitura apenas por owner/admin da mesma empresa (escrita exclusiva no servidor)
drop policy if exists ai_audit_logs_select on public.ai_audit_logs;
create policy ai_audit_logs_select on public.ai_audit_logs
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = ai_audit_logs.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));
