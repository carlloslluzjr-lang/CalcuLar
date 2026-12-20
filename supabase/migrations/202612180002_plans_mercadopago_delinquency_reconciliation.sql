-- ============================================================================
-- CalcuLar — Fases 3 e 4: Planos Parametrizáveis (Super Admin), Mercado Pago
-- (Sandbox/Produção), Régua de Inadimplência (3d leitura / 7d bloqueio),
-- Histórico de Mudanças de Plano, Estrutura Fiscal (NFS-e), Conciliação Diária
-- e Fila de E-mails Automáticos.
-- ============================================================================
-- Padrão monetário:
-- - Valores armazenados em centavos inteiros (bigint) e expostos com precisão
--   exata numeric(14,2) com arredondamento padrão half-up (round(..., 2)).
-- - Zero chaves secretas ou dados de cartão armazenados no banco.
-- ============================================================================

-- 1. EVOLUÇÃO DE subscription_plans (REAPROVEITANDO TABELA EXISTENTE)
alter table public.subscription_plans
  add column if not exists currency text not null default 'BRL' check (currency in ('BRL')),
  add column if not exists mp_monthly_plan_id text,
  add column if not exists mp_annual_plan_id text,
  add column if not exists mp_environment text not null default 'sandbox' check (mp_environment in ('sandbox', 'production')),
  add column if not exists updated_by uuid references auth.users(id) on delete set null;

drop trigger if exists subscription_plans_touch_updated_at on public.subscription_plans;
create trigger subscription_plans_touch_updated_at
  before update on public.subscription_plans
  for each row execute function public.touch_updated_at();

-- 2. EVOLUÇÃO DE organization_subscriptions (DEFAULT MERCADO PAGO + RÉGUA 3d / 7d)
alter table public.organization_subscriptions
  alter column provider set default 'mercadopago',
  alter column delinquency_policy_json set default '{"warning_days":1,"readonly_days":3,"restrict_days":7}'::jsonb;

alter table public.organization_subscriptions
  add column if not exists mp_environment text not null default 'sandbox' check (mp_environment in ('sandbox', 'production')),
  add column if not exists mp_preapproval_id text,
  add column if not exists mp_preference_id text,
  add column if not exists mp_payer_email text,
  add column if not exists mp_semaphore text check (mp_semaphore is null or mp_semaphore in ('green', 'yellow', 'red')),
  add column if not exists custom_limits_override jsonb not null default '{}'::jsonb check (jsonb_typeof(custom_limits_override) = 'object'),
  add column if not exists courtesy_until timestamptz,
  add column if not exists courtesy_reason text,
  add column if not exists suspended_at timestamptz,
  add column if not exists suspended_reason text,
  add column if not exists next_billing_at timestamptz,
  add column if not exists last_reconciled_at timestamptz,
  add column if not exists updated_by uuid references auth.users(id) on delete set null;

create index if not exists idx_org_subs_plan_status on public.organization_subscriptions(plan_code, status);
create index if not exists idx_org_subs_mp_preapproval on public.organization_subscriptions(mp_preapproval_id) where mp_preapproval_id is not null;
create index if not exists idx_org_subs_period_end on public.organization_subscriptions(current_period_end);

drop trigger if exists organization_subscriptions_touch_updated_at on public.organization_subscriptions;
create trigger organization_subscriptions_touch_updated_at
  before update on public.organization_subscriptions
  for each row execute function public.touch_updated_at();

-- 3. EVOLUÇÃO DE subscription_invoices (MERCADO PAGO + PREPARAÇÃO NFS-e)
alter table public.subscription_invoices
  alter column provider set default 'mercadopago';

alter table public.subscription_invoices
  add column if not exists mp_environment text not null default 'sandbox' check (mp_environment in ('sandbox', 'production')),
  add column if not exists mp_payment_id text,
  add column if not exists mp_authorized_payment_id text,
  add column if not exists mp_status text,
  add column if not exists mp_status_detail text,
  add column if not exists amount_brl numeric(14,2) generated always as (round(amount_cents::numeric / 100.0, 2)) stored,
  add column if not exists refunded_at timestamptz,
  add column if not exists refund_reason text,
  add column if not exists nf_status text not null default 'pending' check (nf_status in ('not_required', 'pending', 'issued', 'canceled', 'error')),
  add column if not exists nf_number text,
  add column if not exists nf_issued_at timestamptz,
  add column if not exists nf_url text;

create index if not exists idx_sub_invoices_status_due on public.subscription_invoices(status, due_date desc);
create index if not exists idx_sub_invoices_mp_payment on public.subscription_invoices(mp_payment_id) where mp_payment_id is not null;

drop trigger if exists subscription_invoices_touch_updated_at on public.subscription_invoices;
create trigger subscription_invoices_touch_updated_at
  before update on public.subscription_invoices
  for each row execute function public.touch_updated_at();

-- 4. EVOLUÇÃO DE billing_webhook_events (AUDITORIA DE EVENTOS MP SEM DADOS DE CARTÃO)
alter table public.billing_webhook_events
  add column if not exists mp_environment text not null default 'sandbox' check (mp_environment in ('sandbox', 'production')),
  add column if not exists resource_id text,
  add column if not exists x_request_id text,
  add column if not exists http_status integer,
  add column if not exists payload_sanitized jsonb not null default '{}'::jsonb check (jsonb_typeof(payload_sanitized) = 'object'),
  add column if not exists reprocessed_at timestamptz;

create index if not exists idx_billing_webhooks_received on public.billing_webhook_events(received_at desc);
create index if not exists idx_billing_webhooks_status on public.billing_webhook_events(status, received_at desc);

-- 5. HISTÓRICO DE MUDANÇAS DE PLANO / CORTESIAS / SUSPENSÕES
create table if not exists public.subscription_plan_changes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  subscription_id uuid references public.organization_subscriptions(id) on delete set null,
  from_plan_code text references public.subscription_plans(code),
  to_plan_code text references public.subscription_plans(code),
  from_cycle text check (from_cycle is null or from_cycle in ('monthly', 'annual')),
  to_cycle text check (to_cycle is null or to_cycle in ('monthly', 'annual')),
  change_type text not null check (change_type in ('initial', 'upgrade', 'downgrade', 'cycle_change', 'trial_grant', 'courtesy', 'suspend', 'reactivate', 'cancel', 'limit_override', 'manual_override')),
  effective_at timestamptz not null default now(),
  changed_by uuid references auth.users(id) on delete set null,
  reason text,
  metadata_json jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata_json) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists idx_plan_changes_org_date on public.subscription_plan_changes(organization_id, created_at desc);
create index if not exists idx_plan_changes_type on public.subscription_plan_changes(change_type, created_at desc);

-- 6. DADOS FISCAIS POR EMPRESA (PREPARAÇÃO PARA EMISSÃO DE NFS-e)
create table if not exists public.organization_billing_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null unique references public.organizations(id) on delete cascade,
  legal_name text not null check (length(trim(legal_name)) between 2 and 160),
  tax_id text not null check (length(regexp_replace(tax_id, '\D', '', 'g')) in (11, 14)),
  municipal_registration text,
  state_registration text,
  billing_email text not null check (position('@' in billing_email) > 1),
  fiscal_address text,
  fiscal_city text,
  fiscal_uf char(2),
  fiscal_zip_code text,
  auto_issue_nf boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists org_billing_profiles_touch_updated_at on public.organization_billing_profiles;
create trigger org_billing_profiles_touch_updated_at
  before update on public.organization_billing_profiles
  for each row execute function public.touch_updated_at();

-- 7. CONCILIAÇÃO DIÁRIA (MERCADO PAGO vs. CALCULAR)
create table if not exists public.billing_reconciliation_runs (
  id uuid primary key default gen_random_uuid(),
  mp_environment text not null default 'sandbox' check (mp_environment in ('sandbox', 'production')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'completed', 'completed_with_divergences', 'failed')),
  checked_subscriptions integer not null default 0 check (checked_subscriptions >= 0),
  checked_payments integer not null default 0 check (checked_payments >= 0),
  divergences_found integer not null default 0 check (divergences_found >= 0),
  auto_fixed_count integer not null default 0 check (auto_fixed_count >= 0),
  divergences_json jsonb not null default '[]'::jsonb check (jsonb_typeof(divergences_json) = 'array'),
  triggered_by uuid references auth.users(id) on delete set null,
  error_message text,
  created_at timestamptz not null default now()
);

create index if not exists idx_reconciliation_started on public.billing_reconciliation_runs(started_at desc);

-- 8. FILA E HISTÓRICO DE E-MAILS AUTOMÁTICOS (LOGIN MASTER, COBRANÇA, VER COMO)
create table if not exists public.platform_email_outbox (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations(id) on delete set null,
  recipient_email text not null,
  template_key text not null check (template_key in (
    'master_login_alert',
    'payment_approved',
    'payment_failed',
    'payment_due_soon',
    'subscription_canceled',
    'subscription_refunded',
    'webhook_failure_alert',
    'impersonation_notice'
  )),
  subject text not null,
  body_preview text,
  payload_json jsonb not null default '{}'::jsonb check (jsonb_typeof(payload_json) = 'object'),
  status text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'skipped_no_provider')),
  provider text,
  provider_message_id text,
  error_message text,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_email_outbox_created on public.platform_email_outbox(created_at desc);
create index if not exists idx_email_outbox_org on public.platform_email_outbox(organization_id, created_at desc);
create index if not exists idx_email_outbox_status on public.platform_email_outbox(status, created_at desc);

-- 9. ATUALIZAÇÃO DA RÉGUA GRADUAL DE INADIMPLÊNCIA (1–2d AVISO · 3–6d LEITURA · 7+d BLOQUEIO)
create or replace function public.compute_delinquency_stage(
  p_status text,
  p_past_due_since timestamptz,
  p_policy jsonb default '{"warning_days":1,"readonly_days":3,"restrict_days":7}'::jsonb
)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_days integer := 0;
  v_warn integer := coalesce((p_policy->>'warning_days')::integer, 1);
  v_ro integer := coalesce((p_policy->>'readonly_days')::integer, 3);
  v_res integer := coalesce((p_policy->>'restrict_days')::integer, 7);
begin
  if p_status = 'restricted' then return 'restricted'; end if;
  if p_status = 'read_only' then return 'read_only'; end if;
  if p_status = 'canceled' then return 'restricted'; end if;
  if p_status <> 'past_due' or p_past_due_since is null then return 'ok'; end if;

  v_days := greatest(0, extract(day from (now() - p_past_due_since))::integer);
  if v_days >= v_res then return 'restricted'; end if;
  if v_days >= v_ro then return 'read_only'; end if;
  if v_days >= v_warn then return 'grace_warning'; end if;
  return 'ok';
end;
$$;

-- 10. ATUALIZAÇÃO DO ENFORCEMENT DE LIMITES NO SERVIDOR (COM OVERRIDE + USUÁRIOS + CORTESIA + SUSPENSÃO)
create or replace function public.check_org_plan_limit(p_organization_id uuid, p_resource_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_stage text := 'ok';
  v_effective_limits jsonb;
  v_limit integer;
  v_current integer := 0;
begin
  select * into v_sub from public.organization_subscriptions where organization_id = p_organization_id;
  if not found then
    return;
  end if;

  if v_sub.suspended_at is not null then
    raise exception 'Acesso suspenso pela administração da plataforma. Seus dados continuam preservados; entre em contato com o suporte.';
  end if;

  -- Cortesia vigente libera operação mesmo sem cobrança ativa
  if v_sub.courtesy_until is null or v_sub.courtesy_until < now() then
    v_stage := public.compute_delinquency_stage(v_sub.status, v_sub.past_due_since, v_sub.delinquency_policy_json);
    if v_stage in ('read_only', 'restricted') then
      raise exception 'Assinatura em atraso (modo %): regularize o pagamento em Planos CalcuLar para criar novos registros. Seus dados continuam preservados.', v_stage;
    end if;
  end if;

  select * into v_plan from public.subscription_plans where code = v_sub.plan_code;
  if not found then
    return;
  end if;

  -- Mescla limites do plano com eventuais limites excepcionais definidos pelo super admin
  v_effective_limits := coalesce(v_plan.limits_json, '{}'::jsonb) || coalesce(v_sub.custom_limits_override, '{}'::jsonb);

  if coalesce((v_effective_limits->>'unlimited')::boolean, false) then
    return;
  end if;

  v_limit := nullif(v_effective_limits->>('max_' || p_resource_key), '')::integer;
  if v_limit is null then
    return;
  end if;

  if p_resource_key = 'users' then
    select count(*) into v_current from public.organization_members where organization_id = p_organization_id;
  elsif p_resource_key = 'developments' then
    select count(*) into v_current from public.developments where organization_id = p_organization_id;
  elsif p_resource_key = 'units' then
    select count(*) into v_current from public.units where organization_id = p_organization_id;
  elsif p_resource_key = 'leads' then
    select count(*) into v_current from public.customers where organization_id = p_organization_id;
  elsif p_resource_key = 'whatsapp_numbers' and to_regclass('public.crm_whatsapp_numbers') is not null then
    execute 'select count(*) from public.crm_whatsapp_numbers where organization_id = $1' into v_current using p_organization_id;
  end if;

  if v_current >= v_limit then
    raise exception 'Limite do plano % atingido para % (% de %). Faça upgrade em Planos CalcuLar para continuar.', v_plan.name, p_resource_key, v_current, v_limit;
  end if;
end;
$$;

-- Adiciona trigger de limite de usuários em organization_members (além dos triggers já existentes)
do $$
begin
  if to_regclass('public.organization_members') is not null then
    drop trigger if exists trg_plan_limit_members on public.organization_members;
    create trigger trg_plan_limit_members
      before insert on public.organization_members
      for each row execute function public.enforce_org_plan_limit_trg('users');
  end if;
end $$;

-- 10b. ATUALIZAÇÃO DE get_org_plan_usage (INCLUI OVERRIDES, CORTESIA, SUSPENSÃO E ACESSO SUPER ADMIN)
create or replace function public.get_org_plan_usage(p_organization_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_effective_limits jsonb;
  v_users integer := 0;
  v_devs integer := 0;
  v_units integer := 0;
  v_leads integer := 0;
  v_wa integer := 0;
  v_stage text := 'ok';
  v_days_overdue integer := 0;
begin
  if not (select public.is_platform_super_admin_aal2()) and not exists (
    select 1 from public.organization_members
    where organization_id = p_organization_id and user_id = (select auth.uid())
  ) then
    raise exception 'Acesso negado à empresa informada.';
  end if;

  select * into v_sub from public.organization_subscriptions where organization_id = p_organization_id;
  if not found then
    select * into v_plan from public.subscription_plans where code = 'empresas';
  else
    select * into v_plan from public.subscription_plans where code = v_sub.plan_code;
    if v_sub.suspended_at is not null then
      v_stage := 'restricted';
    elsif v_sub.courtesy_until is not null and v_sub.courtesy_until >= now() then
      v_stage := 'ok';
    else
      v_stage := public.compute_delinquency_stage(v_sub.status, v_sub.past_due_since, v_sub.delinquency_policy_json);
    end if;
    if v_sub.past_due_since is not null then
      v_days_overdue := greatest(0, extract(day from (now() - v_sub.past_due_since))::integer);
    end if;
  end if;

  v_effective_limits := coalesce(v_plan.limits_json, '{}'::jsonb) || coalesce(v_sub.custom_limits_override, '{}'::jsonb);

  select count(*) into v_users from public.organization_members where organization_id = p_organization_id;
  select count(*) into v_devs from public.developments where organization_id = p_organization_id;
  select count(*) into v_units from public.units where organization_id = p_organization_id;
  select count(*) into v_leads from public.customers where organization_id = p_organization_id;

  if to_regclass('public.crm_whatsapp_numbers') is not null then
    execute 'select count(*) from public.crm_whatsapp_numbers where organization_id = $1' into v_wa using p_organization_id;
  end if;

  return jsonb_build_object(
    'plan_code', coalesce(v_plan.code, 'empresas'),
    'plan_name', coalesce(v_plan.name, 'Imobiliárias, Incorporadoras e Loteadoras'),
    'status', coalesce(v_sub.status, 'trialing'),
    'delinquency_stage', v_stage,
    'days_overdue', v_days_overdue,
    'billing_cycle', coalesce(v_sub.billing_cycle, 'monthly'),
    'provider', coalesce(v_sub.provider, 'mercadopago'),
    'mp_environment', coalesce(v_sub.mp_environment, 'sandbox'),
    'trial_ends_at', v_sub.trial_ends_at,
    'courtesy_until', v_sub.courtesy_until,
    'suspended_at', v_sub.suspended_at,
    'current_period_end', v_sub.current_period_end,
    'cancel_at_period_end', coalesce(v_sub.cancel_at_period_end, false),
    'modules', coalesce(v_plan.modules_json, '[]'::jsonb),
    'limits', v_effective_limits,
    'usage', jsonb_build_object(
      'users', v_users,
      'developments', v_devs,
      'units', v_units,
      'leads', v_leads,
      'whatsapp_numbers', v_wa
    )
  );
end;
$$;

-- 11. ATUALIZAÇÃO DE RLS (SEM auth.role() DEPRECADO; SEPARAÇÃO SUPER ADMIN vs. EMPRESA)
alter table public.subscription_plan_changes enable row level security;
alter table public.organization_billing_profiles enable row level security;
alter table public.billing_reconciliation_runs enable row level security;
alter table public.platform_email_outbox enable row level security;

revoke all on public.subscription_plan_changes, public.organization_billing_profiles, public.billing_reconciliation_runs, public.platform_email_outbox from anon;
revoke all on public.subscription_plan_changes, public.billing_reconciliation_runs, public.platform_email_outbox from authenticated;
grant select on public.subscription_plan_changes, public.billing_reconciliation_runs, public.platform_email_outbox to authenticated;
grant select, insert, update on public.organization_billing_profiles to authenticated;
grant select, insert, update, delete on public.subscription_plans to authenticated;

-- subscription_plans: todos leem planos ativos; somente super_admin + aal2 edita
drop policy if exists "subscription_plans_read_all" on public.subscription_plans;
drop policy if exists "subscription_plans_admin_write" on public.subscription_plans;
create policy subscription_plans_read_public on public.subscription_plans
  for select to anon, authenticated
  using (active = true or (select public.is_platform_super_admin_aal2()));

create policy subscription_plans_super_insert on public.subscription_plans
  for insert to authenticated
  with check ((select public.is_platform_super_admin_aal2()));

create policy subscription_plans_super_update on public.subscription_plans
  for update to authenticated
  using ((select public.is_platform_super_admin_aal2()))
  with check ((select public.is_platform_super_admin_aal2()));

create policy subscription_plans_super_delete on public.subscription_plans
  for delete to authenticated
  using ((select public.is_platform_super_admin_aal2()));

-- organization_subscriptions: empresa lê apenas a própria; super_admin + aal2 lê tudo
drop policy if exists "org_subs_member_read" on public.organization_subscriptions;
drop policy if exists "org_subs_service_write" on public.organization_subscriptions;
create policy org_subs_member_or_super_read on public.organization_subscriptions
  for select to authenticated
  using (
    (select public.is_platform_super_admin_aal2())
    or exists (
      select 1 from public.organization_members m
      where m.organization_id = organization_subscriptions.organization_id
        and m.user_id = (select auth.uid())
    )
  );

-- subscription_invoices: owner/admin/financial lê própria empresa; super_admin + aal2 lê tudo
drop policy if exists "sub_invoices_admin_read" on public.subscription_invoices;
drop policy if exists "sub_invoices_service_write" on public.subscription_invoices;
create policy sub_invoices_org_or_super_read on public.subscription_invoices
  for select to authenticated
  using (
    (select public.is_platform_super_admin_aal2())
    or exists (
      select 1 from public.organization_members m
      where m.organization_id = subscription_invoices.organization_id
        and m.user_id = (select auth.uid())
        and m.role in ('owner', 'admin', 'financial')
    )
  );

-- billing_webhook_events: somente super_admin + aal2 lê
drop policy if exists "billing_webhooks_service_only" on public.billing_webhook_events;
create policy billing_webhooks_super_read on public.billing_webhook_events
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

-- subscription_plan_changes: empresa (owner/admin) lê próprio histórico; super_admin + aal2 lê tudo
drop policy if exists plan_changes_read on public.subscription_plan_changes;
create policy plan_changes_read on public.subscription_plan_changes
  for select to authenticated
  using (
    (select public.is_platform_super_admin_aal2())
    or exists (
      select 1 from public.organization_members m
      where m.organization_id = subscription_plan_changes.organization_id
        and m.user_id = (select auth.uid())
        and m.role in ('owner', 'admin')
    )
  );

-- organization_billing_profiles: owner/admin gerencia dados fiscais da própria empresa; super_admin + aal2 lê tudo
drop policy if exists org_billing_profiles_read on public.organization_billing_profiles;
create policy org_billing_profiles_read on public.organization_billing_profiles
  for select to authenticated
  using (
    (select public.is_platform_super_admin_aal2())
    or public.has_org_role(organization_id, array['owner', 'admin', 'financial'])
  );

drop policy if exists org_billing_profiles_insert on public.organization_billing_profiles;
create policy org_billing_profiles_insert on public.organization_billing_profiles
  for insert to authenticated
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

drop policy if exists org_billing_profiles_update on public.organization_billing_profiles;
create policy org_billing_profiles_update on public.organization_billing_profiles
  for update to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']))
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

-- billing_reconciliation_runs e platform_email_outbox: somente super_admin + aal2 lê
drop policy if exists reconciliation_super_read on public.billing_reconciliation_runs;
create policy reconciliation_super_read on public.billing_reconciliation_runs
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

drop policy if exists email_outbox_super_read on public.platform_email_outbox;
create policy email_outbox_super_read on public.platform_email_outbox
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

comment on table public.subscription_plan_changes is 'Histórico de upgrades, downgrades, cortesias, suspensões e alterações de assinatura.';
comment on table public.organization_billing_profiles is 'Dados fiscais da empresa preparados para emissão de NFS-e.';
comment on table public.billing_reconciliation_runs is 'Execuções diárias de conciliação entre Mercado Pago e banco CalcuLar.';
comment on table public.platform_email_outbox is 'Fila e histórico de e-mails automáticos (login master, cobrança, alertas e ver como).';
