-- ============================================================================
-- CalcuLar — Fase 4 & 5: Planos Parametrizáveis, Assinaturas, Faturas,
-- Limites Aplicados no Servidor, Inadimplência Gradual e Webhooks Idempotentes
-- ============================================================================
-- Regras de segurança:
-- - Nenhuma chave de pagamento ou dado de cartão fica armazenado no banco;
-- - Valores monetários em centavos inteiros (bigint);
-- - Preços e limites parametrizáveis (sem valores inventados fixos em código);
-- - Isolamento multiempresa (RLS) em todas as tabelas.
-- ============================================================================

create table if not exists public.subscription_plans (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code in ('corretor', 'empresas', 'master')),
  name text not null,
  audience text not null,
  description text,
  monthly_price_cents bigint check (monthly_price_cents is null or monthly_price_cents >= 0),
  annual_price_cents bigint check (annual_price_cents is null or annual_price_cents >= 0),
  trial_days integer not null default 3 check (trial_days >= 0 and trial_days <= 90),
  is_featured boolean not null default false,
  contact_only boolean not null default false,
  modules_json jsonb not null default '[]'::jsonb check (jsonb_typeof(modules_json) = 'array'),
  limits_json jsonb not null default '{}'::jsonb check (jsonb_typeof(limits_json) = 'object'),
  highlights_json jsonb not null default '[]'::jsonb check (jsonb_typeof(highlights_json) = 'array'),
  active boolean not null default true,
  display_order integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.organization_subscriptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null unique references public.organizations(id) on delete cascade,
  plan_code text not null references public.subscription_plans(code),
  billing_cycle text not null default 'monthly' check (billing_cycle in ('monthly', 'annual')),
  status text not null default 'trialing' check (status in ('trialing', 'active', 'past_due', 'read_only', 'restricted', 'canceled')),
  payment_method text check (payment_method is null or payment_method in ('credit_card', 'pix', 'boleto', 'custom')),
  provider text not null default 'asaas' check (provider in ('asaas', 'stripe', 'mercadopago', 'pagarme', 'manual')),
  provider_customer_id text,
  provider_subscription_id text,
  trial_ends_at timestamptz,
  current_period_start timestamptz not null default now(),
  current_period_end timestamptz not null default (now() + interval '3 days'),
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  past_due_since timestamptz,
  delinquency_policy_json jsonb not null default '{"warning_days":3,"readonly_days":7,"restrict_days":10}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.subscription_invoices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  subscription_id uuid references public.organization_subscriptions(id) on delete set null,
  plan_code text not null references public.subscription_plans(code),
  billing_cycle text not null check (billing_cycle in ('monthly', 'annual')),
  amount_cents bigint not null check (amount_cents >= 0),
  payment_method text not null check (payment_method in ('credit_card', 'pix', 'boleto', 'custom')),
  status text not null default 'pending' check (status in ('pending', 'paid', 'overdue', 'canceled', 'refunded')),
  due_date date not null,
  paid_at timestamptz,
  provider text not null default 'asaas',
  provider_invoice_id text,
  invoice_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.billing_webhook_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  event_id text not null,
  event_type text not null,
  organization_id uuid references public.organizations(id) on delete set null,
  signature_valid boolean not null default false,
  status text not null default 'received' check (status in ('received', 'processed', 'ignored', 'failed')),
  error_message text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique (provider, event_id)
);

create index if not exists idx_org_subs_org on public.organization_subscriptions(organization_id);
create index if not exists idx_org_subs_status on public.organization_subscriptions(status);
create index if not exists idx_sub_invoices_org_due on public.subscription_invoices(organization_id, due_date desc);
create index if not exists idx_billing_webhooks_provider_event on public.billing_webhook_events(provider, event_id);

-- ============================================================================
-- SEED INICIAL DOS 3 PLANOS (SEM PREÇOS NEM LIMITES INVENTADOS: NULL = CONFIGURÁVEL)
-- ============================================================================
insert into public.subscription_plans (
  code, name, audience, description, monthly_price_cents, annual_price_cents,
  trial_days, is_featured, contact_only, modules_json, limits_json, highlights_json, display_order
) values
(
  'corretor',
  'Corretor',
  'Para corretores autônomos e especialistas em financiamento',
  'Simulador completo e CRM individual para acompanhar leads e propostas.',
  null,
  null,
  3,
  false,
  false,
  '["dashboard","simulator","crm","customers","proposals"]'::jsonb,
  '{"max_users":1,"max_developments":null,"max_units":null,"max_leads":null,"max_whatsapp_numbers":0,"max_storage_gb":null}'::jsonb,
  '["Simulador SAC, Price, SACOQ e multi-banco","CRM com funil de vendas e tarefas","Clientes, leads e propostas em PDF","3 dias de teste gratuito","Mensal ou anual (Cartão, Pix e Boleto)"]'::jsonb,
  1
),
(
  'empresas',
  'Imobiliárias, Incorporadoras e Loteadoras',
  'Para operações completas de vendas, reservas e gestão',
  'Todos os módulos operacionais, comerciais, WhatsApp oficial e financeiro.',
  null,
  null,
  3,
  true,
  false,
  '["dashboard","simulator","units","reservations","contracts","media","crm","crmInbox","customers","proposals","finance"]'::jsonb,
  '{"max_users":null,"max_developments":null,"max_units":null,"max_leads":null,"max_whatsapp_numbers":null,"max_storage_gb":null}'::jsonb,
  '["Tudo do plano Corretor + equipe multiusuário","Espelho de vendas ao vivo e reservas com documentos","Contratos automáticos e gestão de mídias","WhatsApp API oficial, Instagram e Meta Lead Ads","Financeiro, boletos, DIMOB e EFD-Contribuições","3 dias de teste gratuito (Cartão, Pix e Boleto)"]'::jsonb,
  2
),
(
  'master',
  'Master',
  'Para grupos, redes e operações com múltiplas empresas',
  'Estrutura ilimitada, várias empresas e filiais, suporte prioritário e personalização.',
  null,
  null,
  3,
  false,
  true,
  '["dashboard","simulator","units","reservations","contracts","media","crm","crmInbox","customers","proposals","finance","multi_org","white_label","priority_support"]'::jsonb,
  '{"max_users":null,"max_developments":null,"max_units":null,"max_leads":null,"max_whatsapp_numbers":null,"max_storage_gb":null,"unlimited":true}'::jsonb,
  '["Recursos e limites ilimitados","Múltiplas empresas, SPEs e filiais","Personalização visual e implantação dedicada","Suporte prioritário e acompanhamento","Condições comerciais sob medida (mensal ou anual)"]'::jsonb,
  3
)
on conflict (code) do nothing;

-- ============================================================================
-- FUNÇÕES SERVIDOR: USO, LIMITES DE PLANO E RÉGUA GRADUAL DE INADIMPLÊNCIA
-- ============================================================================
create or replace function public.compute_delinquency_stage(
  p_status text,
  p_past_due_since timestamptz,
  p_policy jsonb default '{"warning_days":3,"readonly_days":7,"restrict_days":10}'::jsonb
)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_days integer := 0;
  v_warn integer := coalesce((p_policy->>'warning_days')::integer, 3);
  v_ro integer := coalesce((p_policy->>'readonly_days')::integer, 7);
  v_res integer := coalesce((p_policy->>'restrict_days')::integer, 10);
begin
  if p_status = 'restricted' then return 'restricted'; end if;
  if p_status = 'read_only' then return 'read_only'; end if;
  if p_status = 'canceled' then return 'restricted'; end if;
  if p_status <> 'past_due' or p_past_due_since is null then return 'ok'; end if;

  v_days := greatest(0, extract(day from (now() - p_past_due_since))::integer);
  if v_days >= v_res then return 'restricted'; end if;
  if v_days >= v_ro then return 'read_only'; end if;
  if v_days >= 1 then return 'grace_warning'; end if;
  return 'ok';
end;
$$;

create or replace function public.get_org_plan_usage(p_organization_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_users integer := 0;
  v_devs integer := 0;
  v_units integer := 0;
  v_leads integer := 0;
  v_wa integer := 0;
  v_stage text := 'ok';
  v_days_overdue integer := 0;
begin
  if not exists (
    select 1 from public.organization_members
    where organization_id = p_organization_id and user_id = auth.uid()
  ) then
    raise exception 'Acesso negado à empresa informada.';
  end if;

  select * into v_sub from public.organization_subscriptions where organization_id = p_organization_id;
  if not found then
    select * into v_plan from public.subscription_plans where code = 'empresas';
  else
    select * into v_plan from public.subscription_plans where code = v_sub.plan_code;
    v_stage := public.compute_delinquency_stage(v_sub.status, v_sub.past_due_since, v_sub.delinquency_policy_json);
    if v_sub.past_due_since is not null then
      v_days_overdue := greatest(0, extract(day from (now() - v_sub.past_due_since))::integer);
    end if;
  end if;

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
    'trial_ends_at', v_sub.trial_ends_at,
    'current_period_end', v_sub.current_period_end,
    'cancel_at_period_end', coalesce(v_sub.cancel_at_period_end, false),
    'modules', coalesce(v_plan.modules_json, '[]'::jsonb),
    'limits', coalesce(v_plan.limits_json, '{}'::jsonb),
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

create or replace function public.check_org_plan_limit(p_organization_id uuid, p_resource_key text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_stage text := 'ok';
  v_limit integer;
  v_current integer := 0;
begin
  select * into v_sub from public.organization_subscriptions where organization_id = p_organization_id;
  if not found then
    return;
  end if;

  v_stage := public.compute_delinquency_stage(v_sub.status, v_sub.past_due_since, v_sub.delinquency_policy_json);
  if v_stage in ('read_only', 'restricted') then
    raise exception 'Assinatura em atraso (modo %): regularize o pagamento em Planos CalcuLar para criar novos registros. Seus dados continuam preservados.', v_stage;
  end if;

  select * into v_plan from public.subscription_plans where code = v_sub.plan_code;
  if not found or coalesce((v_plan.limits_json->>'unlimited')::boolean, false) then
    return;
  end if;

  v_limit := nullif(v_plan.limits_json->>('max_' || p_resource_key), '')::integer;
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

create or replace function public.enforce_org_plan_limit_trg()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.organization_id is not null and tg_argv[0] is not null then
    perform public.check_org_plan_limit(new.organization_id, tg_argv[0]);
  end if;
  return new;
end;
$$;

-- Aplica triggers de verificação no servidor de forma segura e idempotente
do $$
begin
  if to_regclass('public.developments') is not null then
    drop trigger if exists trg_plan_limit_developments on public.developments;
    create trigger trg_plan_limit_developments before insert on public.developments
      for each row execute function public.enforce_org_plan_limit_trg('developments');
  end if;
  if to_regclass('public.units') is not null then
    drop trigger if exists trg_plan_limit_units on public.units;
    create trigger trg_plan_limit_units before insert on public.units
      for each row execute function public.enforce_org_plan_limit_trg('units');
  end if;
  if to_regclass('public.customers') is not null then
    drop trigger if exists trg_plan_limit_customers on public.customers;
    create trigger trg_plan_limit_customers before insert on public.customers
      for each row execute function public.enforce_org_plan_limit_trg('leads');
  end if;
  if to_regclass('public.crm_whatsapp_numbers') is not null then
    drop trigger if exists trg_plan_limit_whatsapp on public.crm_whatsapp_numbers;
    create trigger trg_plan_limit_whatsapp before insert on public.crm_whatsapp_numbers
      for each row execute function public.enforce_org_plan_limit_trg('whatsapp_numbers');
  end if;
end $$;

-- ============================================================================
-- RLS MULTIEMPRESA
-- ============================================================================
alter table public.subscription_plans enable row level security;
alter table public.organization_subscriptions enable row level security;
alter table public.subscription_invoices enable row level security;
alter table public.billing_webhook_events enable row level security;

drop policy if exists "subscription_plans_read_all" on public.subscription_plans;
create policy "subscription_plans_read_all" on public.subscription_plans
  for select using (active = true);

drop policy if exists "subscription_plans_admin_write" on public.subscription_plans;
create policy "subscription_plans_admin_write" on public.subscription_plans
  for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

drop policy if exists "org_subs_member_read" on public.organization_subscriptions;
create policy "org_subs_member_read" on public.organization_subscriptions
  for select using (
    exists (
      select 1 from public.organization_members m
      where m.organization_id = organization_subscriptions.organization_id
        and m.user_id = auth.uid()
    )
  );

drop policy if exists "org_subs_service_write" on public.organization_subscriptions;
create policy "org_subs_service_write" on public.organization_subscriptions
  for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

drop policy if exists "sub_invoices_admin_read" on public.subscription_invoices;
create policy "sub_invoices_admin_read" on public.subscription_invoices
  for select using (
    exists (
      select 1 from public.organization_members m
      where m.organization_id = subscription_invoices.organization_id
        and m.user_id = auth.uid()
        and m.role in ('owner', 'admin', 'financial')
    )
  );

drop policy if exists "sub_invoices_service_write" on public.subscription_invoices;
create policy "sub_invoices_service_write" on public.subscription_invoices
  for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');

drop policy if exists "billing_webhooks_service_only" on public.billing_webhook_events;
create policy "billing_webhooks_service_only" on public.billing_webhook_events
  for all using (auth.role() = 'service_role') with check (auth.role() = 'service_role');
