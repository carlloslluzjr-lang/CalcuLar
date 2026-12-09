-- ============================================================================
-- CalcuLar CRM — Fase 2: Integrações Meta (OAuth/Lead Ads/IG/WhatsApp),
-- Webhooks Idempotentes, Roteamento de Canais e Distribuição de Leads entre
-- Corretores (Rodízio, Empreendimento, Disponibilidade e SLA).
-- ============================================================================
-- SEGURANÇA:
-- 1) Tokens e credenciais ficam EXCLUSIVAMENTE em public.crm_integration_secrets
--    (criptografados em servidor, com REVOKE ALL para anon e authenticated).
-- 2) Logs de webhook (crm_webhook_events) nunca armazenam dados pessoais (PII)
--    nem conteúdo de mensagens.
-- 3) Aplicar primeiro em ambiente de teste; nunca aplicar em produção sem aval.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Conexões de Integração por Empresa (metadados seguros — sem tokens!)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_integrations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null check (provider in ('meta_lead_ads', 'facebook_instagram', 'whatsapp_cloud')),
  display_name text not null default 'Conexão Meta',
  status text not null default 'disconnected' check (status in ('disconnected', 'connected', 'attention', 'expired')),
  account_external_id text,
  account_name text,
  graph_api_version text not null default 'v22.0',
  webhook_verify_token_hint text,
  token_expires_at timestamptz,
  last_synced_at timestamptz,
  last_error text,
  config_json jsonb not null default '{}'::jsonb,
  connected_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, provider, account_external_id)
);

create index if not exists crm_integrations_org_provider_idx
  on public.crm_integrations(organization_id, provider, status);

-- ----------------------------------------------------------------------------
-- 2. Cofre Servidor-Only de Tokens Criptografados (ZERO acesso via browser!)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_integration_secrets (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  integration_id uuid not null,
  encrypted_access_token text not null,
  encrypted_refresh_token text,
  encryption_iv text not null,
  token_scope text,
  token_expires_at timestamptz,
  rotated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (integration_id),
  foreign key (organization_id, integration_id) references public.crm_integrations(organization_id, id) on delete cascade
);

-- Bloqueio absoluto de leitura/escrita para anon e authenticated (somente service_role nas Edge Functions)
alter table public.crm_integration_secrets enable row level security;
revoke all on public.crm_integration_secrets from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Roteamento de Formulários, Páginas, Contas IG e Números -> Funil/Empreend.
-- ----------------------------------------------------------------------------
create table if not exists public.crm_channel_routes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  integration_id uuid,
  channel_type text not null check (channel_type in ('meta_lead_form', 'facebook_page', 'instagram_account', 'whatsapp_number', 'public_form')),
  external_asset_id text not null check (length(trim(external_asset_id)) between 1 and 120),
  external_asset_name text not null check (length(trim(external_asset_name)) between 1 and 160),
  funnel_id uuid,
  stage_id uuid,
  development_id uuid,
  default_tags text[] not null default '{}',
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, channel_type, external_asset_id),
  foreign key (organization_id, integration_id) references public.crm_integrations(organization_id, id) on delete set null,
  foreign key (organization_id, funnel_id) references public.crm_funnels(organization_id, id) on delete set null,
  foreign key (organization_id, stage_id) references public.crm_funnel_stages(organization_id, id) on delete set null,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists crm_channel_routes_lookup_idx
  on public.crm_channel_routes(channel_type, external_asset_id) where active = true;

-- ----------------------------------------------------------------------------
-- 4. Distribuição Automática de Leads entre Corretores e Disponibilidade
-- ----------------------------------------------------------------------------
create table if not exists public.crm_distribution_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (length(trim(name)) between 2 and 120),
  strategy text not null default 'round_robin' check (strategy in ('round_robin', 'by_development', 'availability')),
  development_id uuid,
  eligible_user_ids uuid[] not null default '{}',
  last_assigned_index integer not null default -1,
  sla_first_response_minutes integer not null default 15 check (sla_first_response_minutes between 1 and 1440),
  redistribute_on_sla_breach boolean not null default true,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists crm_distribution_rules_org_idx
  on public.crm_distribution_rules(organization_id, active, development_id);

create table if not exists public.crm_broker_availability (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  is_available boolean not null default true,
  max_daily_leads integer not null default 50 check (max_daily_leads between 1 and 1000),
  assigned_today integer not null default 0 check (assigned_today >= 0),
  last_reset_date date not null default current_date,
  updated_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);

-- ----------------------------------------------------------------------------
-- 5. Log de Eventos de Webhook (Idempotente e Sem Dados Sensíveis / PII)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_webhook_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations(id) on delete cascade,
  provider text not null check (provider in ('meta_lead_ads', 'facebook_instagram', 'whatsapp_cloud')),
  event_type text not null,
  external_event_id text not null,
  signature_valid boolean not null default false,
  status text not null default 'received' check (status in ('received', 'processed', 'duplicate', 'rejected_signature', 'failed')),
  http_status integer not null default 200,
  attempts integer not null default 1,
  error_summary text,
  meta_summary jsonb not null default '{}'::jsonb, -- apenas IDs técnicos (form_id, ad_id, lead_id interno), NUNCA PII!
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (provider, external_event_id)
);

create index if not exists crm_webhook_events_org_date_idx
  on public.crm_webhook_events(organization_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 6. Alertas de Saúde das Integrações (token expirado, webhook falhando)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_integration_alerts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  integration_id uuid,
  severity text not null default 'warning' check (severity in ('info', 'warning', 'critical')),
  alert_code text not null,
  message text not null,
  status text not null default 'open' check (status in ('open', 'resolved')),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (organization_id, integration_id) references public.crm_integrations(organization_id, id) on delete cascade
);

create index if not exists crm_integration_alerts_org_idx
  on public.crm_integration_alerts(organization_id, status, created_at desc);

-- Extensão de public.customers para IDs externos Meta/Anúncio e controle de SLA
alter table public.customers
  add column if not exists meta_leadgen_id text,
  add column if not exists meta_form_id text,
  add column if not exists meta_ad_id text,
  add column if not exists meta_page_id text,
  add column if not exists first_response_at timestamptz,
  add column if not exists sla_due_at timestamptz;

create unique index if not exists customers_org_meta_leadgen_uidx
  on public.customers(organization_id, meta_leadgen_id)
  where meta_leadgen_id is not null;

-- Touch updated_at triggers
drop trigger if exists crm_integrations_touch_updated_at on public.crm_integrations;
create trigger crm_integrations_touch_updated_at before update on public.crm_integrations for each row execute function public.touch_updated_at();
drop trigger if exists crm_integration_secrets_touch_updated_at on public.crm_integration_secrets;
create trigger crm_integration_secrets_touch_updated_at before update on public.crm_integration_secrets for each row execute function public.touch_updated_at();
drop trigger if exists crm_channel_routes_touch_updated_at on public.crm_channel_routes;
create trigger crm_channel_routes_touch_updated_at before update on public.crm_channel_routes for each row execute function public.touch_updated_at();
drop trigger if exists crm_distribution_rules_touch_updated_at on public.crm_distribution_rules;
create trigger crm_distribution_rules_touch_updated_at before update on public.crm_distribution_rules for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 7. Função Atômica de Distribuição entre Corretores (Rodízio / Empreend. / Disp.)
-- ----------------------------------------------------------------------------
create or replace function public.pick_next_crm_assignee(
  p_organization_id uuid,
  p_development_id uuid default null
)
returns table(user_id uuid, sla_minutes integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rule public.crm_distribution_rules%rowtype;
  v_candidates uuid[];
  v_filtered uuid[];
  v_uid uuid;
  v_next_idx integer;
  v_chosen uuid;
begin
  -- Prioriza regra específica do empreendimento; senão regra geral ativa da empresa
  select * into v_rule
  from public.crm_distribution_rules r
  where r.organization_id = p_organization_id
    and r.active = true
    and (r.development_id = p_development_id or r.development_id is null)
  order by (case when r.development_id = p_development_id then 0 else 1 end), r.created_at asc
  limit 1
  for update;

  if not found then
    return;
  end if;

  v_candidates := coalesce(v_rule.eligible_user_ids, '{}'::uuid[]);
  if array_length(v_candidates, 1) is null then
    -- Fallback: corretores ativos na organização
    select array_agg(m.user_id order by m.created_at asc) into v_candidates
    from public.organization_members m
    where m.organization_id = p_organization_id
      and m.role in ('broker', 'manager', 'owner', 'admin');
  end if;

  if array_length(v_candidates, 1) is null then
    return;
  end if;

  -- Reset diário de contadores
  update public.crm_broker_availability
  set assigned_today = 0, last_reset_date = current_date
  where organization_id = p_organization_id and last_reset_date < current_date;

  -- Filtra por disponibilidade quando estratégia for availability (ou respeita indisponibilidade explícita)
  v_filtered := '{}'::uuid[];
  foreach v_uid in array v_candidates loop
    if not exists (
      select 1 from public.crm_broker_availability a
      where a.organization_id = p_organization_id
        and a.user_id = v_uid
        and (a.is_available = false or a.assigned_today >= a.max_daily_leads)
    ) then
      v_filtered := array_append(v_filtered, v_uid);
    end if;
  end loop;

  if array_length(v_filtered, 1) is null then
    v_filtered := v_candidates;
  end if;

  v_next_idx := ((coalesce(v_rule.last_assigned_index, -1) + 1) % array_length(v_filtered, 1));
  v_chosen := v_filtered[v_next_idx + 1];

  update public.crm_distribution_rules
  set last_assigned_index = v_next_idx, updated_at = now()
  where id = v_rule.id;

  insert into public.crm_broker_availability (organization_id, user_id, is_available, assigned_today, last_reset_date)
  values (p_organization_id, v_chosen, true, 1, current_date)
  on conflict (organization_id, user_id)
  do update set assigned_today = public.crm_broker_availability.assigned_today + 1, updated_at = now();

  user_id := v_chosen;
  sla_minutes := coalesce(v_rule.sla_first_response_minutes, 15);
  return next;
end $$;

-- ----------------------------------------------------------------------------
-- 8. Ingestão Idempotente de Lead Ads (chamada pela Edge Function com service_role)
-- ----------------------------------------------------------------------------
create or replace function public.ingest_meta_leadgen_event(
  p_organization_id uuid,
  p_external_event_id text,
  p_leadgen_id text,
  p_form_id text,
  p_form_name text,
  p_page_id text,
  p_ad_id text,
  p_ad_name text,
  p_adset_name text,
  p_campaign_name text,
  p_platform text,
  p_name text,
  p_phone text,
  p_email text,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_route public.crm_channel_routes%rowtype;
  v_funnel_id uuid;
  v_stage_id uuid;
  v_dev_id uuid;
  v_assignee uuid;
  v_sla_min integer := 15;
  v_owner_label text;
  v_phone_norm text;
  v_email_norm text;
  v_existing public.customers%rowtype;
  v_customer_id uuid;
  v_dedup boolean := false;
  v_source_channel text := case when lower(coalesce(p_platform, '')) = 'ig' then 'instagram' else 'meta_lead_ads' end;
begin
  -- 1. Controle estrito de idempotência do evento de webhook
  insert into public.crm_webhook_events (
    organization_id, provider, event_type, external_event_id, signature_valid, status, meta_summary
  ) values (
    p_organization_id, 'meta_lead_ads', 'leadgen', p_external_event_id, true, 'received',
    jsonb_build_object('leadgen_id', p_leadgen_id, 'form_id', p_form_id, 'ad_id', p_ad_id, 'page_id', p_page_id)
  )
  on conflict (provider, external_event_id) do nothing
  returning id into v_event_id;

  if v_event_id is null then
    return jsonb_build_object('status', 'duplicate', 'idempotent', true);
  end if;

  -- 2. Resolver rota configurada para formulário ou página
  select * into v_route
  from public.crm_channel_routes r
  where r.organization_id = p_organization_id
    and r.active = true
    and (
      (r.channel_type = 'meta_lead_form' and r.external_asset_id = p_form_id)
      or (r.channel_type = 'facebook_page' and r.external_asset_id = p_page_id)
    )
  order by (case when r.channel_type = 'meta_lead_form' then 0 else 1 end)
  limit 1;

  v_funnel_id := v_route.funnel_id;
  v_stage_id := v_route.stage_id;
  v_dev_id := v_route.development_id;

  if v_funnel_id is null then
    select id into v_funnel_id from public.crm_funnels
    where organization_id = p_organization_id and is_default = true and archived_at is null
    limit 1;
  end if;
  if v_funnel_id is not null and v_stage_id is null then
    select id into v_stage_id from public.crm_funnel_stages
    where organization_id = p_organization_id and funnel_id = v_funnel_id and archived_at is null
    order by position asc limit 1;
  end if;

  -- 3. Deduplicação por telefone normalizado ou e-mail na empresa
  v_phone_norm := public.normalize_crm_phone(p_phone);
  v_email_norm := nullif(lower(trim(coalesce(p_email, ''))), '');

  if v_phone_norm is not null or v_email_norm is not null then
    select * into v_existing
    from public.customers c
    where c.organization_id = p_organization_id
      and (
        (v_phone_norm is not null and c.phone_normalized = v_phone_norm)
        or (v_email_norm is not null and lower(c.email) = v_email_norm)
      )
    order by c.created_at asc limit 1;
  end if;

  if v_existing.id is not null then
    v_dedup := true;
    v_customer_id := v_existing.id;
    update public.customers
    set
      campaign_name = coalesce(campaign_name, p_campaign_name),
      adset_name = coalesce(adset_name, p_adset_name),
      ad_name = coalesce(ad_name, p_ad_name),
      form_name = coalesce(form_name, p_form_name),
      meta_leadgen_id = coalesce(meta_leadgen_id, p_leadgen_id),
      meta_form_id = coalesce(meta_form_id, p_form_id),
      meta_ad_id = coalesce(meta_ad_id, p_ad_id),
      development_id = coalesce(development_id, v_dev_id),
      last_interaction_at = now(),
      updated_at = now()
    where id = v_customer_id;

    insert into public.crm_lead_activities (
      organization_id, customer_id, activity_type, title, description, status, completed_at, metadata
    ) values (
      p_organization_id, v_customer_id, 'system',
      'Novo preenchimento Meta Lead Ads unificado',
      coalesce(p_campaign_name, 'Campanha Meta') || coalesce(' · ' || p_ad_name, ''),
      'done', now(),
      jsonb_build_object('leadgen_id', p_leadgen_id, 'form_id', p_form_id, 'ad_id', p_ad_id)
    );
  else
    -- 4. Distribuição automática entre corretores
    select p.user_id, p.sla_minutes into v_assignee, v_sla_min
    from public.pick_next_crm_assignee(p_organization_id, v_dev_id) p;

    if v_assignee is not null then
      select coalesce(m.email, 'Corretor') into v_owner_label
      from public.organization_members m
      where m.organization_id = p_organization_id and m.user_id = v_assignee
      limit 1;
    end if;

    -- Escolhe created_by técnico (proprietário da org caso webhook não tenha auth.uid)
    if v_assignee is null then
      select m.user_id, coalesce(m.email, 'Equipe') into v_assignee, v_owner_label
      from public.organization_members m
      where m.organization_id = p_organization_id
      order by (case m.role when 'owner' then 0 when 'admin' then 1 else 2 end), m.created_at asc
      limit 1;
    end if;

    insert into public.customers (
      organization_id, name, phone, email, source, source_channel,
      funnel_id, stage_id, assigned_to, owner_label, development_id,
      campaign_name, adset_name, ad_name, form_name,
      meta_leadgen_id, meta_form_id, meta_ad_id, meta_page_id,
      tags, notes, lgpd_legal_basis, lgpd_consent_at, opt_in_whatsapp,
      sla_due_at, created_by
    ) values (
      p_organization_id, coalesce(nullif(trim(p_name), ''), 'Lead Meta'), nullif(trim(coalesce(p_phone, '')), ''), v_email_norm,
      case when v_source_channel = 'instagram' then 'Instagram' else 'Meta Lead Ads' end, v_source_channel,
      v_funnel_id, v_stage_id, v_assignee, coalesce(v_owner_label, 'Equipe'), v_dev_id,
      p_campaign_name, p_adset_name, p_ad_name, p_form_name,
      p_leadgen_id, p_form_id, p_ad_id, p_page_id,
      coalesce(v_route.default_tags, '{}'::text[]),
      p_notes, 'consentimento', now(), (v_phone_norm is not null),
      now() + make_interval(mins => coalesce(v_sla_min, 15)), v_assignee
    )
    returning id into v_customer_id;

    insert into public.crm_lead_activities (
      organization_id, customer_id, activity_type, title, description, due_at, status, assigned_to, assigned_label, metadata
    ) values (
      p_organization_id, v_customer_id, 'call',
      'Primeiro contato (Lead Meta — SLA ' || coalesce(v_sla_min, 15) || ' min)',
      'Origem: ' || coalesce(p_campaign_name, 'Meta Lead Ads') || coalesce(' · Formulário: ' || p_form_name, ''),
      now() + make_interval(mins => coalesce(v_sla_min, 15)),
      'pending', v_assignee, v_owner_label,
      jsonb_build_object('leadgen_id', p_leadgen_id, 'form_id', p_form_id, 'ad_id', p_ad_id)
    );
  end if;

  update public.crm_webhook_events
  set status = 'processed', processed_at = now(),
      meta_summary = meta_summary || jsonb_build_object('customer_id', v_customer_id, 'deduplicated', v_dedup, 'assigned_to', v_assignee)
  where id = v_event_id;

  return jsonb_build_object(
    'status', 'processed',
    'customer_id', v_customer_id,
    'deduplicated', v_dedup,
    'assigned_to', v_assignee
  );
end $$;

revoke all on function public.pick_next_crm_assignee(uuid, uuid) from public, anon, authenticated;
revoke all on function public.ingest_meta_leadgen_event(uuid,text,text,text,text,text,text,text,text,text,text,text,text,text,text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 9. RLS Multiempresa para Tabelas da Fase 2
-- ----------------------------------------------------------------------------
alter table public.crm_integrations enable row level security;
alter table public.crm_channel_routes enable row level security;
alter table public.crm_distribution_rules enable row level security;
alter table public.crm_broker_availability enable row level security;
alter table public.crm_webhook_events enable row level security;
alter table public.crm_integration_alerts enable row level security;

revoke all on public.crm_integrations, public.crm_channel_routes, public.crm_distribution_rules, public.crm_broker_availability, public.crm_webhook_events, public.crm_integration_alerts from anon;
grant select, insert, update, delete on public.crm_integrations, public.crm_channel_routes, public.crm_distribution_rules, public.crm_broker_availability, public.crm_integration_alerts to authenticated;
grant select on public.crm_webhook_events to authenticated;

drop policy if exists crm_integrations_read on public.crm_integrations;
create policy crm_integrations_read on public.crm_integrations for select to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']));
drop policy if exists crm_integrations_write on public.crm_integrations;
create policy crm_integrations_write on public.crm_integrations for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_routes_read on public.crm_channel_routes;
create policy crm_routes_read on public.crm_channel_routes for select to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']));
drop policy if exists crm_routes_write on public.crm_channel_routes;
create policy crm_routes_write on public.crm_channel_routes for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_dist_read on public.crm_distribution_rules;
create policy crm_dist_read on public.crm_distribution_rules for select to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']));
drop policy if exists crm_dist_write on public.crm_distribution_rules;
create policy crm_dist_write on public.crm_distribution_rules for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_avail_read on public.crm_broker_availability;
create policy crm_avail_read on public.crm_broker_availability for select to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']) or (public.is_org_member(organization_id) and user_id = (select auth.uid())));
drop policy if exists crm_avail_write on public.crm_broker_availability;
create policy crm_avail_write on public.crm_broker_availability for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']) or (public.is_org_member(organization_id) and user_id = (select auth.uid())))
  with check (public.has_org_role(organization_id, array['owner','admin','manager']) or (public.is_org_member(organization_id) and user_id = (select auth.uid())));

drop policy if exists crm_wh_events_read on public.crm_webhook_events;
create policy crm_wh_events_read on public.crm_webhook_events for select to authenticated
  using (organization_id is not null and public.has_org_role(organization_id, array['owner','admin','manager']));

drop policy if exists crm_int_alerts_read on public.crm_integration_alerts;
create policy crm_int_alerts_read on public.crm_integration_alerts for select to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']));
drop policy if exists crm_int_alerts_write on public.crm_integration_alerts;
create policy crm_int_alerts_write on public.crm_integration_alerts for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));
