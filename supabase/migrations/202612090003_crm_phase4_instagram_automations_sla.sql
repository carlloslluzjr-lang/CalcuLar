-- ============================================================================
-- CalcuLar CRM — Fase 4: Instagram Direct (Messaging API), Automações
-- Configuráveis, Motor de SLA / Redistribuição Automática e Métricas CRM.
-- ============================================================================
-- IMPORTANTE:
-- 1) Reaproveita public.crm_conversations e public.crm_messages (channel='instagram').
-- 2) Aplicar em ambiente de teste antes de produção.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Contas Profissionais do Instagram Conectadas por Empresa
-- ----------------------------------------------------------------------------
create table if not exists public.crm_instagram_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  integration_id uuid,
  ig_account_id text not null,
  username text not null,
  page_id text,
  default_funnel_id uuid,
  default_development_id uuid,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (ig_account_id),
  foreign key (organization_id, integration_id) references public.crm_integrations(organization_id, id) on delete set null,
  foreign key (organization_id, default_funnel_id) references public.crm_funnels(organization_id, id) on delete set null,
  foreign key (organization_id, default_development_id) references public.developments(organization_id, id) on delete set null
);

-- ----------------------------------------------------------------------------
-- 2. Automações Configuráveis do CRM e Log Técnico de Execuções
-- ----------------------------------------------------------------------------
create table if not exists public.crm_automations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  trigger_type text not null check (trigger_type in ('new_lead_welcome', 'new_lead_first_task', 'sla_breach_redistribute', 'stagnant_stage_alert')),
  name text not null check (length(trim(name)) between 2 and 120),
  description text,
  active boolean not null default true,
  config_json jsonb not null default '{}'::jsonb,
  executions_count integer not null default 0,
  last_run_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, trigger_type)
);

create table if not exists public.crm_automation_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  automation_id uuid references public.crm_automations(id) on delete cascade,
  customer_id uuid,
  run_key text not null, -- chave idempotente para evitar duplicar disparo no mesmo ciclo
  status text not null default 'executed' check (status in ('executed', 'skipped', 'failed')),
  summary text,
  created_at timestamptz not null default now(),
  unique (organization_id, run_key)
);

create index if not exists crm_automation_runs_org_idx on public.crm_automation_runs(organization_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 3. Eventos de SLA e Redistribuição Automática entre Corretores
-- ----------------------------------------------------------------------------
create table if not exists public.crm_sla_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  customer_id uuid not null,
  previous_assignee uuid references auth.users(id) on delete set null,
  previous_assignee_label text,
  new_assignee uuid references auth.users(id) on delete set null,
  new_assignee_label text,
  sla_minutes integer not null default 15,
  breached_at timestamptz not null default now(),
  redistributed boolean not null default false,
  created_at timestamptz not null default now(),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete cascade
);

create index if not exists crm_sla_events_org_idx on public.crm_sla_events(organization_id, created_at desc);

drop trigger if exists crm_instagram_accounts_touch on public.crm_instagram_accounts;
create trigger crm_instagram_accounts_touch before update on public.crm_instagram_accounts for each row execute function public.touch_updated_at();
drop trigger if exists crm_automations_touch on public.crm_automations;
create trigger crm_automations_touch before update on public.crm_automations for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 4. Ingestão Idempotente de Instagram Direct (Auto-Lead + Janela 24h)
-- ----------------------------------------------------------------------------
create or replace function public.ingest_instagram_direct_message(
  p_organization_id uuid,
  p_ig_sender_id text,
  p_sender_username text,
  p_external_message_id text,
  p_message_type text,
  p_body_text text,
  p_referral_ad_id text default null,
  p_referral_headline text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer_id uuid;
  v_conv public.crm_conversations%rowtype;
  v_msg_id uuid;
  v_funnel_id uuid;
  v_stage_id uuid;
  v_assignee uuid;
  v_owner_label text;
  v_clean_upper text := upper(trim(coalesce(p_body_text, '')));
  v_is_opt_out boolean := v_clean_upper in ('PARAR', 'PARE', 'SAIR', 'STOP', 'DESCADASTRAR');
begin
  if p_external_message_id is not null and exists (
    select 1 from public.crm_messages
    where organization_id = p_organization_id and external_message_id = p_external_message_id
  ) then
    return jsonb_build_object('status', 'duplicate', 'idempotent', true);
  end if;

  -- Tentar achar conversa existente por IGSID
  select customer_id, assigned_to, assigned_label into v_customer_id, v_assignee, v_owner_label
  from public.crm_conversations
  where organization_id = p_organization_id and channel = 'instagram' and external_contact_id = p_ig_sender_id
  limit 1;

  if v_customer_id is null then
    select id into v_funnel_id from public.crm_funnels
    where organization_id = p_organization_id and is_default = true and archived_at is null limit 1;
    if v_funnel_id is not null then
      select id into v_stage_id from public.crm_funnel_stages
      where organization_id = p_organization_id and funnel_id = v_funnel_id and archived_at is null
      order by position asc limit 1;
    end if;

    select p.user_id into v_assignee from public.pick_next_crm_assignee(p_organization_id, null) p;
    if v_assignee is null then
      select m.user_id, coalesce(m.email, 'Equipe') into v_assignee, v_owner_label
      from public.organization_members m
      where m.organization_id = p_organization_id
      order by (case m.role when 'owner' then 0 when 'admin' then 1 else 2 end), m.created_at asc limit 1;
    else
      select coalesce(m.email, 'Corretor') into v_owner_label
      from public.organization_members m where m.organization_id = p_organization_id and m.user_id = v_assignee limit 1;
    end if;

    insert into public.customers (
      organization_id, name, source, source_channel,
      funnel_id, stage_id, assigned_to, owner_label,
      campaign_name, meta_ad_id, tags,
      lgpd_legal_basis, lgpd_consent_at, sla_due_at, created_by
    ) values (
      p_organization_id, coalesce(nullif(trim(p_sender_username), ''), 'Instagram ' || right(p_ig_sender_id, 6)),
      'Instagram', 'instagram',
      v_funnel_id, v_stage_id, v_assignee, coalesce(v_owner_label, 'Equipe'),
      p_referral_headline, p_referral_ad_id, array['Instagram'],
      'consentimento', now(), now() + interval '15 minutes', v_assignee
    )
    returning id into v_customer_id;
  end if;

  insert into public.crm_conversations (
    organization_id, channel, customer_id, external_contact_id, contact_name,
    assigned_to, assigned_label, status, unread_count,
    last_message_at, last_message_preview, last_inbound_at, window_24h_expires_at,
    referral_ad_id, referral_headline, opt_out_blocked
  ) values (
    p_organization_id, 'instagram', v_customer_id, p_ig_sender_id,
    coalesce(nullif(trim(p_sender_username), ''), 'Instagram Direct'),
    v_assignee, v_owner_label, 'open', 1,
    now(), left(coalesce(p_body_text, '[' || p_message_type || ']'), 140),
    now(), now() + interval '24 hours',
    p_referral_ad_id, p_referral_headline, v_is_opt_out
  )
  on conflict (organization_id, channel, external_contact_id)
  do update set
    status = case when public.crm_conversations.status = 'resolved' then 'open' else public.crm_conversations.status end,
    unread_count = public.crm_conversations.unread_count + 1,
    last_message_at = now(),
    last_message_preview = left(coalesce(p_body_text, '[' || p_message_type || ']'), 140),
    last_inbound_at = now(),
    window_24h_expires_at = now() + interval '24 hours',
    opt_out_blocked = case when v_is_opt_out then true else public.crm_conversations.opt_out_blocked end,
    updated_at = now()
  returning * into v_conv;

  insert into public.crm_messages (
    organization_id, conversation_id, customer_id, external_message_id,
    direction, sender_type, sender_label, message_type, body_text, delivery_status
  ) values (
    p_organization_id, v_conv.id, v_customer_id, p_external_message_id,
    'inbound', 'contact', coalesce(p_sender_username, 'Instagram'), coalesce(p_message_type, 'text'), p_body_text, 'delivered'
  )
  returning id into v_msg_id;

  return jsonb_build_object('status', 'processed', 'conversation_id', v_conv.id, 'customer_id', v_customer_id, 'message_id', v_msg_id);
end $$;

-- ----------------------------------------------------------------------------
-- 5. Motor Agendável de SLA (Redistribuição) e Alertas de Lead Estagnado
-- ----------------------------------------------------------------------------
create or replace function public.run_crm_sla_and_automations(p_organization_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lead record;
  v_next record;
  v_new_label text;
  v_redistributed integer := 0;
  v_stagnant_alerts integer := 0;
  v_run_key text;
begin
  -- 1. SLA de primeira resposta estourado -> redistribuição automática
  for v_lead in
    select c.*, r.sla_first_response_minutes
    from public.customers c
    join public.crm_distribution_rules r
      on r.organization_id = c.organization_id and r.active = true and r.redistribute_on_sla_breach = true
    where (p_organization_id is null or c.organization_id = p_organization_id)
      and c.lead_status = 'open'
      and c.first_response_at is null
      and c.sla_due_at is not null
      and c.sla_due_at < now()
    order by c.sla_due_at asc
    limit 100
  loop
    select p.user_id, p.sla_minutes into v_next from public.pick_next_crm_assignee(v_lead.organization_id, v_lead.development_id) p;
    if v_next.user_id is not null and v_next.user_id is distinct from v_lead.assigned_to then
      select coalesce(m.email, 'Corretor') into v_new_label
      from public.organization_members m
      where m.organization_id = v_lead.organization_id and m.user_id = v_next.user_id limit 1;

      update public.customers
      set assigned_to = v_next.user_id,
          owner_label = coalesce(v_new_label, 'Corretor'),
          sla_due_at = now() + make_interval(mins => coalesce(v_next.sla_minutes, 15)),
          updated_at = now()
      where id = v_lead.id;

      insert into public.crm_sla_events (
        organization_id, customer_id, previous_assignee, previous_assignee_label,
        new_assignee, new_assignee_label, sla_minutes, redistributed
      ) values (
        v_lead.organization_id, v_lead.id, v_lead.assigned_to, v_lead.owner_label,
        v_next.user_id, v_new_label, coalesce(v_lead.sla_first_response_minutes, 15), true
      );

      insert into public.crm_lead_activities (
        organization_id, customer_id, activity_type, title, description, due_at, status, assigned_to, assigned_label
      ) values (
        v_lead.organization_id, v_lead.id, 'system',
        'SLA estourado — lead redistribuído automaticamente',
        'Transferido de ' || coalesce(v_lead.owner_label, 'anterior') || ' para ' || coalesce(v_new_label, 'novo corretor'),
        now() + make_interval(mins => coalesce(v_next.sla_minutes, 15)),
        'pending', v_next.user_id, v_new_label
      );

      v_redistributed := v_redistributed + 1;
    end if;
  end loop;

  -- 2. Leads parados na mesma etapa por mais de stagnant_days -> alerta/tarefa idempotente diária
  for v_lead in
    select c.id, c.organization_id, c.name, c.assigned_to, c.owner_label, s.name as stage_name, s.stagnant_days
    from public.customers c
    join public.crm_funnel_stages s on s.id = c.stage_id and s.stage_type = 'normal'
    where (p_organization_id is null or c.organization_id = p_organization_id)
      and c.lead_status = 'open'
      and c.stage_entered_at < now() - make_interval(days => greatest(1, coalesce(s.stagnant_days, 5)))
    limit 100
  loop
    v_run_key := 'stagnant:' || v_lead.id::text || ':' || to_char(current_date, 'YYYY-MM-DD');
    insert into public.crm_automation_runs (organization_id, customer_id, run_key, status, summary)
    values (v_lead.organization_id, v_lead.id, v_run_key, 'executed', 'Lead parado há mais de ' || v_lead.stagnant_days || ' dias na etapa ' || v_lead.stage_name)
    on conflict (organization_id, run_key) do nothing;

    if found then
      insert into public.crm_lead_activities (
        organization_id, customer_id, activity_type, title, description, due_at, status, assigned_to, assigned_label
      ) values (
        v_lead.organization_id, v_lead.id, 'task',
        'Alerta: lead parado na etapa "' || v_lead.stage_name || '"',
        'Retome o contato para evitar esfriamento da negociação.',
        now() + interval '4 hours', 'pending', v_lead.assigned_to, v_lead.owner_label
      );
      v_stagnant_alerts := v_stagnant_alerts + 1;
    end if;
  end loop;

  return jsonb_build_object('redistributed', v_redistributed, 'stagnant_alerts', v_stagnant_alerts);
end $$;

revoke all on function public.ingest_instagram_direct_message(uuid,text,text,text,text,text,text,text) from public, anon, authenticated;
revoke all on function public.run_crm_sla_and_automations(uuid) from public, anon;
grant execute on function public.run_crm_sla_and_automations(uuid) to authenticated;

-- RLS
alter table public.crm_instagram_accounts enable row level security;
alter table public.crm_automations enable row level security;
alter table public.crm_automation_runs enable row level security;
alter table public.crm_sla_events enable row level security;

revoke all on public.crm_instagram_accounts, public.crm_automations, public.crm_automation_runs, public.crm_sla_events from anon;
grant select, insert, update, delete on public.crm_instagram_accounts, public.crm_automations to authenticated;
grant select on public.crm_automation_runs, public.crm_sla_events to authenticated;

drop policy if exists crm_ig_acc_read on public.crm_instagram_accounts;
create policy crm_ig_acc_read on public.crm_instagram_accounts for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_ig_acc_write on public.crm_instagram_accounts;
create policy crm_ig_acc_write on public.crm_instagram_accounts for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_auto_read on public.crm_automations;
create policy crm_auto_read on public.crm_automations for select to authenticated using (public.has_org_role(organization_id, array['owner','admin','manager']));
drop policy if exists crm_auto_write on public.crm_automations;
create policy crm_auto_write on public.crm_automations for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_auto_runs_read on public.crm_automation_runs;
create policy crm_auto_runs_read on public.crm_automation_runs for select to authenticated using (public.has_org_role(organization_id, array['owner','admin','manager']));

drop policy if exists crm_sla_events_read on public.crm_sla_events;
create policy crm_sla_events_read on public.crm_sla_events for select to authenticated using (public.has_org_role(organization_id, array['owner','admin','manager']));

-- Agendamento pg_cron opcional (executa motor de SLA e alertas a cada 10 minutos)
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('calcular-crm-sla-automations', '*/10 * * * *', 'select public.run_crm_sla_and_automations(null);');
  end if;
exception when others then null;
end $$;
