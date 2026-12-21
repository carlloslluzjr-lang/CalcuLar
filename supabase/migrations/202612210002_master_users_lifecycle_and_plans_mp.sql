-- ============================================================================
-- CalcuLar — Fases 2 e 3: Cadastro Atômico (Zero Órfãos), Reconciliação,
-- Controle Total de Usuários (Bloqueio, Lixeira 30d, Exclusão Definitiva LGPD)
-- e Parametrização Completa de Planos + Formas de Pagamento Mercado Pago
-- ============================================================================
-- Segurança:
-- - Todo poder Master validado no servidor via platform_admins + aal2 + e-mail confirmado;
-- - Nenhuma senha exposta ou armazenada fora do Supabase Auth;
-- - Preserva 100% dos dados e tabelas existentes (somente extensões idempotentes).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. EXTENSÃO DE subscription_plans (FORMAS DE PAGAMENTO, PARCELAMENTO E VENDA)
-- ----------------------------------------------------------------------------
alter table public.subscription_plans
  add column if not exists sale_enabled boolean not null default true,
  add column if not exists payment_methods_json jsonb not null default '{
    "credit_card_recurring": true,
    "pix": true,
    "boleto": true,
    "credit_card_installments": true
  }'::jsonb,
  add column if not exists max_installments integer not null default 12,
  add column if not exists delinquency_policy_json jsonb not null default '{"warning_days": 1, "readonly_days": 3, "restrict_days": 7}'::jsonb,
  add column if not exists checkout_flow text not null default 'mercadopago_hosted';

alter table public.subscription_plans
  drop constraint if exists subscription_plans_max_installments_check;
alter table public.subscription_plans
  add constraint subscription_plans_max_installments_check
  check (max_installments between 1 and 24);

alter table public.subscription_plans
  drop constraint if exists subscription_plans_checkout_flow_check;
alter table public.subscription_plans
  add constraint subscription_plans_checkout_flow_check
  check (checkout_flow in ('mercadopago_hosted', 'contact_only'));

update public.subscription_plans
set checkout_flow = case when contact_only then 'contact_only' else 'mercadopago_hosted' end
where checkout_flow is null or (contact_only and checkout_flow <> 'contact_only');

-- ----------------------------------------------------------------------------
-- 2. EXTENSÃO DE organization_subscriptions (awaiting_payment, parcelamento, link)
-- ----------------------------------------------------------------------------
alter table public.organization_subscriptions
  add column if not exists last_checkout_url text,
  add column if not exists last_checkout_created_at timestamptz,
  add column if not exists installments integer not null default 1;

alter table public.organization_subscriptions
  drop constraint if exists organization_subscriptions_status_check;
alter table public.organization_subscriptions
  add constraint organization_subscriptions_status_check
  check (status in ('trialing', 'awaiting_payment', 'active', 'past_due', 'read_only', 'restricted', 'canceled'));

alter table public.organization_subscriptions
  drop constraint if exists organization_subscriptions_payment_method_check;
alter table public.organization_subscriptions
  add constraint organization_subscriptions_payment_method_check
  check (payment_method is null or payment_method in ('credit_card', 'credit_card_installments', 'pix', 'boleto', 'custom'));

alter table public.organization_subscriptions
  drop constraint if exists organization_subscriptions_installments_check;
alter table public.organization_subscriptions
  add constraint organization_subscriptions_installments_check
  check (installments between 1 and 24);

alter table public.subscription_invoices
  drop constraint if exists subscription_invoices_payment_method_check;
alter table public.subscription_invoices
  add constraint subscription_invoices_payment_method_check
  check (payment_method is null or payment_method in ('credit_card', 'credit_card_installments', 'pix', 'boleto', 'custom'));

-- ----------------------------------------------------------------------------
-- 3. EXTENSÃO DE platform_settings (POLÍTICA GLOBAL DE INADIMPLÊNCIA)
-- ----------------------------------------------------------------------------
alter table public.platform_settings
  add column if not exists default_delinquency_policy_json jsonb not null default '{"warning_days": 1, "readonly_days": 3, "restrict_days": 7}'::jsonb;

-- ----------------------------------------------------------------------------
-- 4. EXTENSÃO DE user_access_controls E organizations (BLOQUEIO + LIXEIRA 30d)
-- ----------------------------------------------------------------------------
alter table public.user_access_controls
  add column if not exists blocked_at timestamptz,
  add column if not exists blocked_reason text,
  add column if not exists deleted_at timestamptz,
  add column if not exists purge_after timestamptz,
  add column if not exists deleted_by uuid references auth.users(id) on delete set null,
  add column if not exists deletion_reason text,
  add column if not exists archived_email_masked text;

alter table public.user_access_controls
  drop constraint if exists user_access_controls_status_check;
alter table public.user_access_controls
  add constraint user_access_controls_status_check
  check (status in ('active', 'suspended', 'blocked', 'pending_approval', 'trash_pending_purge'));

create index if not exists idx_user_access_controls_deleted
  on public.user_access_controls(deleted_at) where deleted_at is not null;
create index if not exists idx_user_access_controls_purge
  on public.user_access_controls(purge_after) where purge_after is not null;

alter table public.organizations
  add column if not exists archived_at timestamptz,
  add column if not exists deleted_at timestamptz,
  add column if not exists purge_after timestamptz,
  add column if not exists deletion_reason text;

create index if not exists idx_organizations_deleted
  on public.organizations(deleted_at) where deleted_at is not null;

-- Arquivo imutável de entidades definitivamente excluídas (comprovação LGPD)
create table if not exists public.platform_deleted_entities_archive (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in ('user', 'organization')),
  original_entity_id uuid not null,
  masked_label text not null,
  deleted_mode text not null check (deleted_mode in ('soft_trash_30d', 'hard_delete_now', 'scheduled_purge')),
  company_disposition text,
  mp_subscription_canceled boolean not null default false,
  reason text not null,
  deleted_by uuid references auth.users(id) on delete set null,
  deleted_by_email text,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_deleted_entities_created
  on public.platform_deleted_entities_archive(created_at desc);

alter table public.platform_deleted_entities_archive enable row level security;

drop policy if exists "deleted_archive_super_admin_read" on public.platform_deleted_entities_archive;
create policy "deleted_archive_super_admin_read"
on public.platform_deleted_entities_archive for select
to authenticated
using ((select public.is_platform_super_admin_aal2()));

drop policy if exists "deleted_archive_super_admin_insert" on public.platform_deleted_entities_archive;
create policy "deleted_archive_super_admin_insert"
on public.platform_deleted_entities_archive for insert
to authenticated
with check ((select public.is_platform_super_admin_aal2()));

-- Estende templates de e-mail transacional
alter table public.platform_email_outbox
  drop constraint if exists platform_email_outbox_template_key_check;
alter table public.platform_email_outbox
  add constraint platform_email_outbox_template_key_check
  check (template_key in (
    'master_login_alert',
    'payment_approved',
    'payment_failed',
    'payment_due_soon',
    'payment_link_resend',
    'subscription_canceled',
    'subscription_refunded',
    'webhook_failure_alert',
    'impersonation_notice',
    'org_approved',
    'org_rejected',
    'org_more_info',
    'user_suspended',
    'user_reactivated',
    'user_deleted',
    'email_confirmation_resent',
    'support_ticket_created',
    'support_ticket_reply',
    'support_ticket_resolved',
    'ai_escalation_alert'
  ));

-- ----------------------------------------------------------------------------
-- 5. CADASTRO ATÔMICO E TOLERANTE A FALHAS (ZERO USUÁRIOS ÓRFÃOS)
-- ----------------------------------------------------------------------------
-- Garante que create_organization() sempre crie também a assinatura inicial
-- e o registro de controle de acesso da empresa (se ainda não existir).
create or replace function public.create_organization(p_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_slug text;
  v_uid uuid := auth.uid();
  v_email text := coalesce(auth.jwt()->>'email', '');
  v_plan_code text := 'empresas';
  v_trial_days integer := 3;
  v_del_policy jsonb := '{"warning_days": 1, "readonly_days": 3, "restrict_days": 7}'::jsonb;
  v_req_manual boolean := false;
begin
  if v_uid is null then
    raise exception 'Autenticação necessária';
  end if;
  if length(trim(coalesce(p_name, ''))) < 2 then
    raise exception 'Informe o nome da empresa';
  end if;

  v_id := gen_random_uuid();
  v_slug := trim(both '-' from regexp_replace(lower(trim(p_name)), '[^a-z0-9]+', '-', 'g'));
  if length(v_slug) < 2 then v_slug := 'empresa'; end if;
  v_slug := v_slug || '-' || substr(replace(v_id::text, '-', ''), 1, 6);

  insert into public.organizations(id, name, slug)
  values (v_id, trim(p_name), v_slug);

  insert into public.organization_members(organization_id, user_id, email, role)
  values (v_id, v_uid, nullif(v_email, ''), 'owner')
  on conflict do nothing;

  select coalesce(trial_days, 3), coalesce(delinquency_policy_json, v_del_policy)
  into v_trial_days, v_del_policy
  from public.subscription_plans
  where code = v_plan_code
  limit 1;

  insert into public.organization_subscriptions(
    organization_id, plan_code, billing_cycle, status, provider, mp_environment,
    trial_ends_at, current_period_start, current_period_end, delinquency_policy_json, updated_by
  )
  values (
    v_id,
    v_plan_code,
    'monthly',
    case when v_trial_days > 0 then 'trialing' else 'awaiting_payment' end,
    'mercadopago',
    'sandbox',
    case when v_trial_days > 0 then now() + make_interval(days => v_trial_days) else null end,
    now(),
    now() + make_interval(days => greatest(v_trial_days, 3)),
    v_del_policy,
    v_uid
  )
  on conflict (organization_id) do nothing;

  select coalesce(require_manual_org_approval, false)
  into v_req_manual
  from public.platform_settings
  where id = 1;

  if v_req_manual then
    insert into public.organization_access_requests(
      organization_id, requested_plan_code, status, payment_status_snapshot, submitted_by
    )
    values (
      v_id, v_plan_code, 'pending_approval',
      case when v_trial_days > 0 then 'trialing' else 'awaiting_payment' end,
      v_uid
    )
    on conflict do nothing;
  end if;

  return v_id;
end;
$$;

-- Gatilho atômico e tolerante a falhas em auth.users:
-- Cria perfil + (se não for convidado pendente e ainda não tiver empresa) cria
-- automaticamente a empresa inicial, vínculo owner e assinatura inicial.
-- Nunca bloqueia o cadastro/login em auth.users mesmo se alguma etapa auxiliar falhar.
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_full_name text;
  v_phone text;
  v_org_name text;
  v_plan_code text;
  v_cycle text;
  v_has_org boolean := false;
  v_has_invite boolean := false;
  v_org_id uuid;
  v_slug text;
  v_trial_days integer := 3;
  v_del_policy jsonb := '{"warning_days": 1, "readonly_days": 3, "restrict_days": 7}'::jsonb;
  v_sub_status text := 'trialing';
begin
  v_full_name := nullif(trim(coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', '')), '');
  if v_full_name is null then
    v_full_name := split_part(coalesce(new.email, 'usuario'), '@', 1);
  end if;
  v_phone := nullif(trim(coalesce(new.phone, new.raw_user_meta_data->>'phone', '')), '');

  -- 1. Perfil garantido (idempotente)
  insert into public.profiles(user_id, full_name, phone)
  values (new.id, v_full_name, v_phone)
  on conflict (user_id) do update
  set full_name = coalesce(nullif(excluded.full_name, ''), public.profiles.full_name),
      phone = coalesce(excluded.phone, public.profiles.phone);

  -- 2. Auto-provisionamento atômico de empresa + assinatura apenas no INSERT
  --    (nunca interfere em logins/updates subsequentes de usuários já existentes)
  if tg_op = 'INSERT' then
    begin
      select exists (
        select 1 from public.organization_members om where om.user_id = new.id
      ) into v_has_org;

      select exists (
        select 1 from public.organization_invitations oi
        where lower(oi.email) = lower(coalesce(new.email, ''))
          and oi.accepted_at is null
          and oi.expires_at > now()
      ) into v_has_invite;

      if not v_has_org and not v_has_invite then
        v_plan_code := lower(trim(coalesce(new.raw_user_meta_data->>'plan_code', 'empresas')));
        if v_plan_code not in ('corretor', 'empresas', 'master') then
          v_plan_code := 'empresas';
        end if;
        v_cycle := case when lower(coalesce(new.raw_user_meta_data->>'billing_cycle', '')) = 'annual' then 'annual' else 'monthly' end;

        v_org_name := nullif(trim(coalesce(new.raw_user_meta_data->>'company_name', '')), '');
        if v_org_name is null then
          v_org_name := case
            when v_plan_code = 'corretor' then v_full_name || ' (Corretor)'
            else 'Espaço ' || v_full_name
          end;
        end if;

        v_org_id := gen_random_uuid();
        v_slug := trim(both '-' from regexp_replace(lower(v_org_name), '[^a-z0-9]+', '-', 'g'));
        if length(v_slug) < 2 then v_slug := 'espaco'; end if;
        v_slug := v_slug || '-' || substr(replace(v_org_id::text, '-', ''), 1, 6);

        insert into public.organizations(id, name, slug)
        values (v_org_id, v_org_name, v_slug);

        insert into public.organization_members(organization_id, user_id, email, role)
        values (v_org_id, new.id, nullif(lower(coalesce(new.email, '')), ''), 'owner')
        on conflict do nothing;

        select coalesce(trial_days, 3), coalesce(delinquency_policy_json, v_del_policy)
        into v_trial_days, v_del_policy
        from public.subscription_plans
        where code = v_plan_code
        limit 1;

        if coalesce((new.raw_user_meta_data->>'direct_checkout')::boolean, false) or v_trial_days <= 0 then
          v_sub_status := 'awaiting_payment';
        else
          v_sub_status := 'trialing';
        end if;

        insert into public.organization_subscriptions(
          organization_id, plan_code, billing_cycle, status, provider, mp_environment,
          mp_payer_email, trial_ends_at, current_period_start, current_period_end,
          delinquency_policy_json, updated_by
        )
        values (
          v_org_id,
          v_plan_code,
          v_cycle,
          v_sub_status,
          'mercadopago',
          'sandbox',
          nullif(lower(coalesce(new.email, '')), ''),
          case when v_sub_status = 'trialing' then now() + make_interval(days => v_trial_days) else null end,
          now(),
          now() + make_interval(days => greatest(v_trial_days, 3)),
          v_del_policy,
          new.id
        )
        on conflict (organization_id) do nothing;
      end if;
    exception when others then
      -- Tolerante a falhas: nunca impede o cadastro em auth.users; a tela Master
      -- detectará automaticamente e oferecerá Reconciliação em 1 clique.
      null;
    end;
  end if;

  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- 6. RPC SERVER-SIDE DE RECONCILIAÇÃO DE USUÁRIO ÓRFÃO (SUPER ADMIN / SERVICE)
-- ----------------------------------------------------------------------------
create or replace function public.reconcile_orphan_user_server(
  p_user_id uuid,
  p_org_name text default null,
  p_plan_code text default 'empresas',
  p_billing_cycle text default 'monthly',
  p_initial_status text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user record;
  v_full_name text;
  v_phone text;
  v_org_id uuid;
  v_org_name text;
  v_slug text;
  v_plan_code text := case when p_plan_code in ('corretor', 'empresas', 'master') then p_plan_code else 'empresas' end;
  v_cycle text := case when p_billing_cycle = 'annual' then 'annual' else 'monthly' end;
  v_trial_days integer := 3;
  v_del_policy jsonb := '{"warning_days": 1, "readonly_days": 3, "restrict_days": 7}'::jsonb;
  v_status text;
  v_created_profile boolean := false;
  v_created_org boolean := false;
  v_created_sub boolean := false;
begin
  -- Permite execução apenas via service_role (Edge Function autenticada) ou Super Admin com 2FA
  if coalesce(auth.role(), '') <> 'service_role' and not (select public.is_platform_super_admin_aal2()) then
    raise exception 'Acesso negado: restrito ao super administrador com 2FA.';
  end if;

  select id, email, phone, raw_user_meta_data
  into v_user
  from auth.users
  where id = p_user_id;

  if not found then
    raise exception 'Usuário não encontrado em auth.users.';
  end if;

  v_full_name := nullif(trim(coalesce(v_user.raw_user_meta_data->>'full_name', v_user.raw_user_meta_data->>'name', '')), '');
  if v_full_name is null then
    v_full_name := split_part(coalesce(v_user.email, 'usuario'), '@', 1);
  end if;
  v_phone := nullif(trim(coalesce(v_user.phone, v_user.raw_user_meta_data->>'phone', '')), '');

  -- 1. Garante perfil
  if not exists (select 1 from public.profiles where user_id = p_user_id) then
    insert into public.profiles(user_id, full_name, phone)
    values (p_user_id, v_full_name, v_phone)
    on conflict (user_id) do nothing;
    v_created_profile := true;
  end if;

  -- 2. Garante empresa e vínculo owner
  select om.organization_id into v_org_id
  from public.organization_members om
  where om.user_id = p_user_id
  order by om.created_at asc
  limit 1;

  if v_org_id is null then
    v_org_name := nullif(trim(coalesce(p_org_name, v_user.raw_user_meta_data->>'company_name', '')), '');
    if v_org_name is null then
      v_org_name := case
        when v_plan_code = 'corretor' then v_full_name || ' (Corretor)'
        else 'Espaço ' || v_full_name
      end;
    end if;

    v_org_id := gen_random_uuid();
    v_slug := trim(both '-' from regexp_replace(lower(v_org_name), '[^a-z0-9]+', '-', 'g'));
    if length(v_slug) < 2 then v_slug := 'espaco'; end if;
    v_slug := v_slug || '-' || substr(replace(v_org_id::text, '-', ''), 1, 6);

    insert into public.organizations(id, name, slug)
    values (v_org_id, v_org_name, v_slug);

    insert into public.organization_members(organization_id, user_id, email, role)
    values (v_org_id, p_user_id, nullif(lower(coalesce(v_user.email, '')), ''), 'owner')
    on conflict do nothing;
    v_created_org := true;
  end if;

  -- 3. Garante assinatura
  if not exists (select 1 from public.organization_subscriptions where organization_id = v_org_id) then
    select coalesce(trial_days, 3), coalesce(delinquency_policy_json, v_del_policy)
    into v_trial_days, v_del_policy
    from public.subscription_plans
    where code = v_plan_code
    limit 1;

    v_status := case
      when p_initial_status in ('trialing', 'awaiting_payment', 'active') then p_initial_status
      when v_trial_days > 0 then 'trialing'
      else 'awaiting_payment'
    end;

    insert into public.organization_subscriptions(
      organization_id, plan_code, billing_cycle, status, provider, mp_environment,
      mp_payer_email, trial_ends_at, current_period_start, current_period_end,
      delinquency_policy_json
    )
    values (
      v_org_id,
      v_plan_code,
      v_cycle,
      v_status,
      'mercadopago',
      'sandbox',
      nullif(lower(coalesce(v_user.email, '')), ''),
      case when v_status = 'trialing' then now() + make_interval(days => v_trial_days) else null end,
      now(),
      now() + make_interval(days => greatest(v_trial_days, 3)),
      v_del_policy
    )
    on conflict (organization_id) do nothing;
    v_created_sub := true;
  end if;

  return jsonb_build_object(
    'ok', true,
    'user_id', p_user_id,
    'organization_id', v_org_id,
    'created_profile', v_created_profile,
    'created_org', v_created_org,
    'created_subscription', v_created_sub
  );
end;
$$;

revoke all on function public.reconcile_orphan_user_server(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.reconcile_orphan_user_server(uuid, text, text, text, text) to service_role;
