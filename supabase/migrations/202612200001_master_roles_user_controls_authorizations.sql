-- ============================================================================
-- CalcuLar — Aba Master (Fases 2 e 3):
-- 1. Papéis da plataforma (super_admin + support_agent com permissões menores);
-- 2. Controle individual de usuários (suspensão, revogação de sessões);
-- 3. Fila de autorização manual de novos cadastros (aprovar/recusar/pedir info);
-- 4. Matriz e ajustes de módulos por empresa com data de término (server-side);
-- 5. Configurações globais da plataforma (aprovação, horário/SLA suporte, central).
-- ============================================================================
-- Regras de segurança:
-- - Nenhuma senha fixa ou senha mestra;
-- - Atribuição de papéis somente pelo servidor; auto-promoção bloqueada por RLS;
-- - Todas as permissões verificadas em RLS e funções SQL (exigindo aal2);
-- - Não apaga nem substitui dados ou tabelas existentes.
-- ============================================================================

-- 1. EVOLUÇÃO DE platform_admins PARA SUPORTAR ATENDENTES (support_agent)
alter table public.platform_admins
  drop constraint if exists platform_admins_role_check;

alter table public.platform_admins
  add constraint platform_admins_role_check
  check (role in ('super_admin', 'support_agent'));

create or replace function public.is_platform_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.platform_admins pa
    where pa.user_id = (select auth.uid())
      and pa.active = true
      and pa.role in ('super_admin', 'support_agent')
  );
$$;

create or replace function public.is_platform_staff_aal2()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select public.is_platform_staff())
     and coalesce((select auth.jwt()->>'aal'), 'aal1') = 'aal2';
$$;

create or replace function public.is_platform_support_agent_aal2()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.platform_admins pa
    where pa.user_id = (select auth.uid())
      and pa.active = true
      and pa.role = 'support_agent'
  ) and coalesce((select auth.jwt()->>'aal'), 'aal1') = 'aal2';
$$;

-- Atualiza status retornado ao cliente (expondo papel real sem listar outros admins)
create or replace function public.get_my_platform_admin_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_aal text := coalesce((select auth.jwt()->>'aal'), 'aal1');
  v_row public.platform_admins%rowtype;
  v_totp_count integer := 0;
begin
  if v_uid is null then
    return jsonb_build_object(
      'is_super_admin', false,
      'is_support_agent', false,
      'is_platform_staff', false,
      'role', null,
      'aal', 'none',
      'mfa_verified', false,
      'has_totp_factor', false
    );
  end if;

  select * into v_row
  from public.platform_admins
  where user_id = v_uid and active = true and role in ('super_admin', 'support_agent')
  limit 1;

  if not found then
    return jsonb_build_object(
      'is_super_admin', false,
      'is_support_agent', false,
      'is_platform_staff', false,
      'role', null,
      'aal', v_aal,
      'mfa_verified', false,
      'has_totp_factor', false
    );
  end if;

  select count(*) into v_totp_count
  from auth.mfa_factors
  where user_id = v_uid and factor_type = 'totp' and status = 'verified';

  return jsonb_build_object(
    'is_super_admin', (v_row.role = 'super_admin'),
    'is_support_agent', (v_row.role = 'support_agent'),
    'is_platform_staff', true,
    'role', v_row.role,
    'aal', v_aal,
    'mfa_verified', (v_aal = 'aal2'),
    'has_totp_factor', (v_totp_count > 0),
    'notify_on_login', v_row.notify_on_login,
    'ip_restricted', (cardinality(v_row.allowed_ips) > 0),
    'allowed_ips', case when v_aal = 'aal2' and v_row.role = 'super_admin' then to_jsonb(v_row.allowed_ips) else '[]'::jsonb end
  );
end;
$$;

revoke all on function public.is_platform_staff() from public, anon;
revoke all on function public.is_platform_staff_aal2() from public, anon;
revoke all on function public.is_platform_support_agent_aal2() from public, anon;
grant execute on function public.is_platform_staff() to authenticated;
grant execute on function public.is_platform_staff_aal2() to authenticated;
grant execute on function public.is_platform_support_agent_aal2() to authenticated;

-- 2. CONFIGURAÇÕES GLOBAIS DA PLATAFORMA (SINGLETON EDITÁVEL SÓ POR SUPER ADMIN)
create table if not exists public.platform_settings (
  id integer primary key default 1 check (id = 1),
  require_manual_org_approval boolean not null default true,
  support_hours_json jsonb not null default '{"tz":"America/Sao_Paulo","days":[1,2,3,4,5],"start":"08:00","end":"18:00"}'::jsonb,
  support_sla_first_response_hours integer not null default 4 check (support_sla_first_response_hours between 1 and 168),
  support_sla_resolution_hours integer not null default 24 check (support_sla_resolution_hours between 1 and 720),
  help_assistant_mode text not null default 'local_search' check (help_assistant_mode in ('disabled', 'local_search', 'external_ai')),
  help_assistant_ai_provider text check (help_assistant_ai_provider is null or help_assistant_ai_provider in ('openai', 'gemini')),
  help_assistant_monthly_limit integer not null default 500 check (help_assistant_monthly_limit between 10 and 100000),
  help_assistant_consent_text text not null default 'O assistente consulta exclusivamente os artigos da Central de Dúvidas do CalcuLar. Nenhum dado de clientes ou da empresa é enviado a terceiros.',
  access_log_retention_days integer not null default 180 check (access_log_retention_days between 30 and 1825),
  support_retention_days integer not null default 365 check (support_retention_days between 90 and 1825),
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.platform_settings (id) values (1) on conflict (id) do nothing;

drop trigger if exists platform_settings_touch_updated_at on public.platform_settings;
create trigger platform_settings_touch_updated_at
  before update on public.platform_settings
  for each row execute function public.touch_updated_at();

-- 3. CONTROLE INDIVIDUAL DE USUÁRIOS (SUSPENSÃO, REATIVAÇÃO E REVOGAÇÃO DE SESSÕES)
create table if not exists public.user_access_controls (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'suspended', 'pending_approval')),
  suspended_at timestamptz,
  suspended_reason text,
  suspended_by uuid references auth.users(id) on delete set null,
  sessions_revoked_at timestamptz,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_user_access_controls_status on public.user_access_controls(status);

drop trigger if exists user_access_controls_touch_updated_at on public.user_access_controls;
create trigger user_access_controls_touch_updated_at
  before update on public.user_access_controls
  for each row execute function public.touch_updated_at();

-- 4. FILA DE AUTORIZAÇÃO MANUAL DE NOVOS CADASTROS (EMPRESAS)
create table if not exists public.organization_access_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null unique references public.organizations(id) on delete cascade,
  requested_by uuid references auth.users(id) on delete set null,
  requested_plan_code text not null default 'empresas' references public.subscription_plans(code),
  status text not null default 'pending_approval' check (status in ('pending_approval', 'approved', 'rejected', 'more_info_requested')),
  payment_status_snapshot text,
  decision_reason text,
  more_info_prompt text,
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_org_access_requests_status on public.organization_access_requests(status, created_at desc);

drop trigger if exists org_access_requests_touch_updated_at on public.organization_access_requests;
create trigger org_access_requests_touch_updated_at
  before update on public.organization_access_requests
  for each row execute function public.touch_updated_at();

-- Organizações já existentes antes desta migração ficam automaticamente aprovadas
insert into public.organization_access_requests (organization_id, requested_plan_code, status, decision_reason, decided_at)
select o.id, coalesce(s.plan_code, 'empresas'), 'approved', 'Organização pré-existente aprovada na migração inicial.', now()
from public.organizations o
left join public.organization_subscriptions s on s.organization_id = o.id
on conflict (organization_id) do nothing;

-- 5. LIBERAÇÃO OU BLOQUEIO GRANULAR DE MÓDULOS POR EMPRESA (COM PRAZO E MOTIVO)
create table if not exists public.organization_module_overrides (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  module_key text not null check (length(trim(module_key)) between 2 and 60),
  effect text not null check (effect in ('allow', 'deny')),
  expires_at timestamptz,
  reason text not null check (length(trim(reason)) >= 3 and length(reason) <= 400),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, module_key)
);

create index if not exists idx_org_mod_overrides_org on public.organization_module_overrides(organization_id);
create index if not exists idx_org_mod_overrides_exp on public.organization_module_overrides(expires_at) where expires_at is not null;

drop trigger if exists org_mod_overrides_touch_updated_at on public.organization_module_overrides;
create trigger org_mod_overrides_touch_updated_at
  before update on public.organization_module_overrides
  for each row execute function public.touch_updated_at();

-- 6. FUNÇÃO SERVIDOR DE AUTORIZAÇÃO POR PLANO, APROVAÇÃO E MÓDULO (ENFORCEMENT REAL)
create or replace function public.has_org_module_access(p_organization_id uuid, p_module_key text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_suspended boolean := false;
  v_require_approval boolean := true;
  v_req_status text;
  v_sub public.organization_subscriptions%rowtype;
  v_plan public.subscription_plans%rowtype;
  v_override public.organization_module_overrides%rowtype;
  v_stage text := 'ok';
begin
  if p_organization_id is null or p_module_key is null then
    return false;
  end if;

  -- Super admin autenticado em aal2 pode diagnosticar
  if (select public.is_platform_super_admin_aal2()) then
    return true;
  end if;

  -- Usuário suspenso individualmente é bloqueado no servidor (exceto suporte/ajuda)
  select exists (
    select 1 from public.user_access_controls uac
    where uac.user_id = (select auth.uid()) and uac.status = 'suspended'
  ) into v_user_suspended;
  if v_user_suspended and p_module_key not in ('support', 'help', 'profile') then
    return false;
  end if;

  -- Módulos essenciais sempre acessíveis para regularização e atendimento
  if p_module_key in ('plans', 'profile', 'support', 'help') then
    return true;
  end if;

  -- Verifica fila de aprovação manual
  select coalesce(require_manual_org_approval, true) into v_require_approval
  from public.platform_settings where id = 1;

  if v_require_approval then
    select status into v_req_status
    from public.organization_access_requests
    where organization_id = p_organization_id;
    if v_req_status is not null and v_req_status <> 'approved' then
      return false;
    end if;
  end if;

  -- Verifica assinatura, suspensão e inadimplência gradual
  select * into v_sub from public.organization_subscriptions where organization_id = p_organization_id;
  if found then
    if v_sub.suspended_at is not null then
      return false;
    end if;
    if v_sub.courtesy_until is null or v_sub.courtesy_until < now() then
      v_stage := public.compute_delinquency_stage(v_sub.status, v_sub.past_due_since, v_sub.delinquency_policy_json);
      if v_stage = 'restricted' then
        return false;
      end if;
    end if;
  end if;

  -- Verifica override explícito por empresa (allow / deny) ainda vigente
  select * into v_override
  from public.organization_module_overrides
  where organization_id = p_organization_id
    and module_key = p_module_key
    and (expires_at is null or expires_at > now())
  limit 1;

  if found then
    return (v_override.effect = 'allow');
  end if;

  -- Regra padrão do plano parametrizado no banco
  select * into v_plan
  from public.subscription_plans
  where code = coalesce(v_sub.plan_code, 'empresas');

  if not found then
    return true;
  end if;

  return coalesce(v_plan.modules_json ? p_module_key, false);
end;
$$;

revoke all on function public.has_org_module_access(uuid, text) from public, anon;
grant execute on function public.has_org_module_access(uuid, text) to authenticated;

-- 7. AMPLIAÇÃO DOS TEMPLATES DE E-MAIL AUTOMÁTICO EM platform_email_outbox
alter table public.platform_email_outbox
  drop constraint if exists platform_email_outbox_template_key_check;

alter table public.platform_email_outbox
  add constraint platform_email_outbox_template_key_check
  check (template_key in (
    'master_login_alert',
    'payment_approved',
    'payment_failed',
    'payment_due_soon',
    'subscription_canceled',
    'subscription_refunded',
    'webhook_failure_alert',
    'impersonation_notice',
    'org_approved',
    'org_rejected',
    'org_more_info',
    'user_suspended',
    'user_reactivated',
    'support_ticket_created',
    'support_ticket_reply',
    'support_ticket_resolved'
  ));

-- 8. RLS PARA AS NOVAS TABELAS
alter table public.platform_settings enable row level security;
alter table public.user_access_controls enable row level security;
alter table public.organization_access_requests enable row level security;
alter table public.organization_module_overrides enable row level security;

revoke all on public.platform_settings, public.user_access_controls, public.organization_access_requests, public.organization_module_overrides from anon;
revoke all on public.platform_settings, public.user_access_controls, public.organization_access_requests, public.organization_module_overrides from authenticated;

grant select on public.platform_settings to authenticated;
grant select on public.user_access_controls to authenticated;
grant select on public.organization_access_requests to authenticated;
grant select on public.organization_module_overrides to authenticated;

-- platform_settings: staff/clientes podem ler horário de suporte e consentimento; somente super_admin altera via Edge Function
drop policy if exists platform_settings_read_auth on public.platform_settings;
create policy platform_settings_read_auth on public.platform_settings
  for select to authenticated
  using (true);

-- user_access_controls: usuário lê o próprio status; super_admin + aal2 lê todos
drop policy if exists user_access_controls_read on public.user_access_controls;
create policy user_access_controls_read on public.user_access_controls
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or (select public.is_platform_super_admin_aal2())
  );

-- organization_access_requests: membros leem a própria empresa; super_admin + aal2 lê tudo
drop policy if exists org_access_requests_read on public.organization_access_requests;
create policy org_access_requests_read on public.organization_access_requests
  for select to authenticated
  using (
    (select public.is_platform_super_admin_aal2())
    or public.is_org_member(organization_id)
  );

-- organization_module_overrides: membros leem os da própria empresa; super_admin + aal2 lê tudo
drop policy if exists org_mod_overrides_read on public.organization_module_overrides;
create policy org_mod_overrides_read on public.organization_module_overrides
  for select to authenticated
  using (
    (select public.is_platform_super_admin_aal2())
    or public.is_org_member(organization_id)
  );

-- Atendente de suporte (support_agent + aal2) pode ler organizações/membros/assinaturas básicas para atendimento
drop policy if exists organizations_read_staff_aal2 on public.organizations;
create policy organizations_read_staff_aal2 on public.organizations
  for select to authenticated
  using ((select public.is_platform_staff_aal2()));

drop policy if exists organization_members_read_staff_aal2 on public.organization_members;
create policy organization_members_read_staff_aal2 on public.organization_members
  for select to authenticated
  using ((select public.is_platform_staff_aal2()));

comment on table public.platform_settings is 'Configurações globais do CalcuLar (aprovação manual, horário/SLA de suporte, assistente de dúvidas e retenção LGPD).';
comment on table public.user_access_controls is 'Controle individual de status e revogação de sessões por usuário.';
comment on table public.organization_access_requests is 'Fila de autorização manual de novos cadastros de empresas.';
comment on table public.organization_module_overrides is 'Liberação ou bloqueio granular de módulos por empresa com prazo e auditoria.';
