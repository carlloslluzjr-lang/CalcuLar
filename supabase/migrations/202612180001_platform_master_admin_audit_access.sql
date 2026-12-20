-- ============================================================================
-- CalcuLar — Painel Master (Fase 2):
-- Super Administrador da Plataforma (separado de empresas), 2FA obrigatório
-- (aal2), Trilha de Auditoria Imutável, Registro de Acessos (Logins) com
-- retenção LGPD (180 dias) e Sessões de Suporte "Ver como".
-- ============================================================================
-- Regras de segurança:
-- - Zero senhas fixas ou "senha mestra";
-- - Auto-promoção impossível pela interface comum (RLS bloqueia escrita);
-- - Todas as políticas do Painel Master exigem platform_admins.active = true
--   E auth.jwt()->>'aal' = 'aal2' (2FA TOTP verificado);
-- - Trilha de auditoria imutável via trigger (sem UPDATE/DELETE);
-- - Nenhuma senha ou credencial de integração é armazenada nestas tabelas.
-- ============================================================================

-- 1. SUPER ADMINISTRADORES DA PLATAFORMA (SEM VÍNCULO COM EMPRESAS CLIENTES)
create table if not exists public.platform_admins (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  email text not null unique check (position('@' in email) > 1),
  role text not null default 'super_admin' check (role in ('super_admin')),
  active boolean not null default true,
  allowed_ips inet[] not null default '{}'::inet[],
  notify_on_login boolean not null default true,
  notes text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_platform_admins_user_active
  on public.platform_admins(user_id) where active = true;

drop trigger if exists platform_admins_touch_updated_at on public.platform_admins;
create trigger platform_admins_touch_updated_at
  before update on public.platform_admins
  for each row execute function public.touch_updated_at();

-- Seed seguro e idempotente do super administrador autorizado pelo servidor
-- (atribui o papel somente se a conta já existir em auth.users; sem senha)
insert into public.platform_admins (user_id, email, role, active, notify_on_login, notes)
select u.id, lower(u.email), 'super_admin', true, true, 'Super administrador inicial autorizado pelo proprietário da plataforma.'
from auth.users u
where lower(u.email) = 'carlloslluzjr@gmail.com'
on conflict (user_id) do update
  set active = true,
      email = excluded.email,
      updated_at = now();

-- 2. FUNÇÕES DE VERIFICAÇÃO NO SERVIDOR (USADAS POR RLS E EDGE FUNCTIONS)
create or replace function public.is_platform_super_admin()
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
      and pa.role = 'super_admin'
  );
$$;

create or replace function public.is_platform_super_admin_aal2()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (select public.is_platform_super_admin())
     and coalesce((select auth.jwt()->>'aal'), 'aal1') = 'aal2';
$$;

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
    return jsonb_build_object('is_super_admin', false, 'aal', 'none', 'mfa_verified', false, 'has_totp_factor', false);
  end if;

  select * into v_row
  from public.platform_admins
  where user_id = v_uid and active = true and role = 'super_admin'
  limit 1;

  if not found then
    return jsonb_build_object('is_super_admin', false, 'aal', v_aal, 'mfa_verified', false, 'has_totp_factor', false);
  end if;

  select count(*) into v_totp_count
  from auth.mfa_factors
  where user_id = v_uid and factor_type = 'totp' and status = 'verified';

  return jsonb_build_object(
    'is_super_admin', true,
    'role', v_row.role,
    'aal', v_aal,
    'mfa_verified', (v_aal = 'aal2'),
    'has_totp_factor', (v_totp_count > 0),
    'notify_on_login', v_row.notify_on_login,
    'ip_restricted', (cardinality(v_row.allowed_ips) > 0),
    'allowed_ips', case when v_aal = 'aal2' then to_jsonb(v_row.allowed_ips) else '[]'::jsonb end
  );
end;
$$;

revoke all on function public.is_platform_super_admin() from public, anon;
revoke all on function public.is_platform_super_admin_aal2() from public, anon;
revoke all on function public.get_my_platform_admin_status() from public, anon;
grant execute on function public.is_platform_super_admin() to authenticated;
grant execute on function public.is_platform_super_admin_aal2() to authenticated;
grant execute on function public.get_my_platform_admin_status() to authenticated;

-- 3. TRILHA DE AUDITORIA IMUTÁVEL DA PLATAFORMA
create table if not exists public.platform_audit_logs (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid references auth.users(id) on delete set null,
  admin_email text,
  action text not null check (length(trim(action)) between 2 and 120),
  target_organization_id uuid references public.organizations(id) on delete set null,
  target_user_id uuid references auth.users(id) on delete set null,
  entity_type text not null default 'platform',
  entity_id text,
  reason text,
  metadata_json jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata_json) = 'object'),
  ip_address inet,
  user_agent text,
  created_at timestamptz not null default now()
);

create index if not exists idx_platform_audit_created on public.platform_audit_logs(created_at desc);
create index if not exists idx_platform_audit_org on public.platform_audit_logs(target_organization_id, created_at desc);
create index if not exists idx_platform_audit_admin on public.platform_audit_logs(admin_user_id, created_at desc);
create index if not exists idx_platform_audit_action on public.platform_audit_logs(action, created_at desc);

create or replace function public.prevent_platform_audit_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'A trilha de auditoria (platform_audit_logs) é imutável e não pode ser alterada ou excluída.';
end;
$$;

revoke all on function public.prevent_platform_audit_mutation() from public, anon, authenticated;

drop trigger if exists trg_platform_audit_immutable on public.platform_audit_logs;
create trigger trg_platform_audit_immutable
  before update or delete on public.platform_audit_logs
  for each row execute function public.prevent_platform_audit_mutation();

create or replace function public.write_platform_audit_log(
  p_action text,
  p_entity_type text default 'platform',
  p_entity_id text default null,
  p_target_organization_id uuid default null,
  p_target_user_id uuid default null,
  p_reason text default null,
  p_metadata jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not (select public.is_platform_super_admin_aal2()) then
    raise exception 'Acesso negado: exige super administrador com 2FA (aal2).';
  end if;

  insert into public.platform_audit_logs (
    admin_user_id, admin_email, action, target_organization_id,
    target_user_id, entity_type, entity_id, reason, metadata_json
  ) values (
    (select auth.uid()),
    (select auth.jwt()->>'email'),
    p_action,
    p_target_organization_id,
    p_target_user_id,
    coalesce(nullif(trim(p_entity_type), ''), 'platform'),
    p_entity_id,
    p_reason,
    coalesce(p_metadata, '{}'::jsonb)
  )
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.write_platform_audit_log(text, text, text, uuid, uuid, text, jsonb) from public, anon;
grant execute on function public.write_platform_audit_log(text, text, text, uuid, uuid, text, jsonb) to authenticated;

-- 4. REGISTRO DE ACESSOS (LOGINS) POR PLANO COM RETENÇÃO LGPD (180 DIAS)
create table if not exists public.auth_access_logs (
  id uuid primary key default gen_random_uuid(),
  occurred_at timestamptz not null default now(),
  user_id uuid references auth.users(id) on delete set null,
  email text,
  organization_id uuid references public.organizations(id) on delete set null,
  plan_code_snapshot text,
  result text not null check (result in ('success', 'failure')),
  failure_reason text,
  auth_method text not null default 'password' check (auth_method in ('password', 'totp', 'sms', 'recovery', 'refresh')),
  device_type text check (device_type is null or device_type in ('desktop', 'mobile', 'tablet', 'unknown')),
  browser text,
  os text,
  user_agent text,
  ip_address inet,
  approx_location text,
  country_code text,
  region_name text,
  city_name text,
  session_id uuid,
  suspicious_flags jsonb not null default '[]'::jsonb check (jsonb_typeof(suspicious_flags) = 'array'),
  retention_expires_at timestamptz not null default (now() + interval '180 days'),
  anonymized_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_auth_access_occurred on public.auth_access_logs(occurred_at desc);
create index if not exists idx_auth_access_org_occurred on public.auth_access_logs(organization_id, occurred_at desc);
create index if not exists idx_auth_access_plan_occurred on public.auth_access_logs(plan_code_snapshot, occurred_at desc);
create index if not exists idx_auth_access_user_occurred on public.auth_access_logs(user_id, occurred_at desc);
create index if not exists idx_auth_access_email_result on public.auth_access_logs(lower(email), result, occurred_at desc);
create index if not exists idx_auth_access_retention on public.auth_access_logs(retention_expires_at) where anonymized_at is null;

-- Rotina LGPD: anonimiza registros vencidos (> 180 dias)
create or replace function public.anonymize_expired_access_logs()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer := 0;
begin
  update public.auth_access_logs
     set email = 'anonimizado@lgpd.local',
         ip_address = null,
         approx_location = 'Anonimizado (LGPD)',
         city_name = null,
         region_name = null,
         user_agent = null,
         anonymized_at = now()
   where anonymized_at is null
     and retention_expires_at <= now();

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Rotina LGPD sob demanda do titular (auditada, exige super_admin + aal2)
create or replace function public.anonymize_user_access_logs(p_user_id uuid, p_email text default null, p_reason text default 'Solicitação do titular (LGPD)')
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer := 0;
begin
  if not (select public.is_platform_super_admin_aal2()) then
    raise exception 'Acesso negado: exige super administrador com 2FA (aal2).';
  end if;

  update public.auth_access_logs
     set email = 'anonimizado@lgpd.local',
         ip_address = null,
         approx_location = 'Anonimizado a pedido do titular (LGPD)',
         city_name = null,
         region_name = null,
         user_agent = null,
         anonymized_at = now()
   where anonymized_at is null
     and (
       (p_user_id is not null and user_id = p_user_id)
       or (p_email is not null and lower(email) = lower(trim(p_email)))
     );

  get diagnostics v_count = row_count;

  perform public.write_platform_audit_log(
    'lgpd_anonymize_access_logs',
    'auth_access_logs',
    coalesce(p_user_id::text, lower(trim(coalesce(p_email, '')))),
    null,
    p_user_id,
    coalesce(nullif(trim(p_reason), ''), 'Solicitação do titular (LGPD)'),
    jsonb_build_object('anonymized_rows', v_count)
  );

  return v_count;
end;
$$;

revoke all on function public.anonymize_expired_access_logs() from public, anon, authenticated;
revoke all on function public.anonymize_user_access_logs(uuid, text, text) from public, anon;
grant execute on function public.anonymize_user_access_logs(uuid, text, text) to authenticated;

-- 5. SESSÕES DE SUPORTE "VER COMO" (IMPERSONATION)
create table if not exists public.support_impersonation_sessions (
  id uuid primary key default gen_random_uuid(),
  admin_user_id uuid not null references auth.users(id) on delete cascade,
  target_organization_id uuid not null references public.organizations(id) on delete cascade,
  target_user_id uuid references auth.users(id) on delete set null,
  mode text not null default 'read_only' check (mode in ('read_only', 'write_confirmed')),
  reason text not null check (length(trim(reason)) >= 5 and length(reason) <= 500),
  notify_owner boolean not null default false,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 minutes'),
  ended_at timestamptz,
  actions_count integer not null default 0 check (actions_count >= 0),
  ip_address inet,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_impersonation_admin_active on public.support_impersonation_sessions(admin_user_id, started_at desc);
create index if not exists idx_impersonation_org on public.support_impersonation_sessions(target_organization_id, started_at desc);

drop trigger if exists support_impersonation_touch_updated_at on public.support_impersonation_sessions;
create trigger support_impersonation_touch_updated_at
  before update on public.support_impersonation_sessions
  for each row execute function public.touch_updated_at();

-- 6. RLS & PRIVILÉGIOS (ISOLAMENTO ESTRITO: USUÁRIO COMUM NUNCA ACESSA PAINEL MASTER)
alter table public.platform_admins enable row level security;
alter table public.platform_audit_logs enable row level security;
alter table public.auth_access_logs enable row level security;
alter table public.support_impersonation_sessions enable row level security;

revoke all on public.platform_admins, public.platform_audit_logs, public.auth_access_logs, public.support_impersonation_sessions from anon;
revoke all on public.platform_admins, public.platform_audit_logs, public.auth_access_logs, public.support_impersonation_sessions from authenticated;

grant select on public.platform_admins to authenticated;
grant select on public.platform_audit_logs to authenticated;
grant select on public.auth_access_logs to authenticated;
grant select on public.support_impersonation_sessions to authenticated;

drop policy if exists platform_admins_read_super_aal2 on public.platform_admins;
create policy platform_admins_read_super_aal2 on public.platform_admins
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

drop policy if exists platform_audit_read_super_aal2 on public.platform_audit_logs;
create policy platform_audit_read_super_aal2 on public.platform_audit_logs
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

drop policy if exists auth_access_logs_read_super_aal2 on public.auth_access_logs;
create policy auth_access_logs_read_super_aal2 on public.auth_access_logs
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

drop policy if exists impersonation_read_super_aal2 on public.support_impersonation_sessions;
create policy impersonation_read_super_aal2 on public.support_impersonation_sessions
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

-- Leitura administrativa de organizações, membros e perfis exclusivamente para super_admin + aal2
drop policy if exists organizations_read_super_aal2 on public.organizations;
create policy organizations_read_super_aal2 on public.organizations
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

drop policy if exists organization_members_read_super_aal2 on public.organization_members;
create policy organization_members_read_super_aal2 on public.organization_members
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

drop policy if exists profiles_read_super_aal2 on public.profiles;
create policy profiles_read_super_aal2 on public.profiles
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

comment on table public.platform_admins is 'Super administradores da plataforma CalcuLar (separados de empresas clientes, 2FA obrigatório).';
comment on table public.platform_audit_logs is 'Trilha de auditoria imutável de todas as ações do super administrador.';
comment on table public.auth_access_logs is 'Registro de acessos (logins) por empresa e plano com retenção LGPD de 180 dias, sem senhas.';
comment on table public.support_impersonation_sessions is 'Sessões temporárias auditadas de visualização como empresa/usuário (suporte).';
