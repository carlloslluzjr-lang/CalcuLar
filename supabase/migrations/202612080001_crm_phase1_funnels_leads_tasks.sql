-- ============================================================================
-- CalcuLar CRM — Fase 1: Funil de Vendas Editável, Leads Unificados (estendendo
-- public.customers), Deduplicação, Histórico, Tarefas/Visitas, Tags, Campos
-- Personalizados, Auditoria e LGPD.
-- ============================================================================
-- IMPORTANTE:
-- 1) Não cria tabela duplicada de clientes/leads: estende public.customers.
-- 2) Não apaga nem sobrescreve dados existentes.
-- 3) Aplicar em ambiente de teste antes de produção.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Função utilitária de normalização de telefone brasileiro (DDI + DDD + nº)
-- ----------------------------------------------------------------------------
create or replace function public.normalize_crm_phone(p_raw text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_digits text;
begin
  if p_raw is null then return null; end if;
  v_digits := regexp_replace(trim(p_raw), '[^0-9]', '', 'g');
  if v_digits = '' then return null; end if;
  -- Remove zeros iniciais de discagem (ex.: 011...)
  v_digits := ltrim(v_digits, '0');
  if length(v_digits) in (10, 11) then
    return '55' || v_digits;
  end if;
  if length(v_digits) between 12 and 15 then
    return v_digits;
  end if;
  return v_digits;
end $$;

revoke all on function public.normalize_crm_phone(text) from public, anon;
grant execute on function public.normalize_crm_phone(text) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Funis de Vendas e Etapas Editáveis (1:N por empresa; opcional por empreend.)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_funnels (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid,
  name text not null check (length(trim(name)) between 2 and 120),
  description text,
  is_default boolean not null default false,
  active boolean not null default true,
  archived_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists crm_funnels_org_idx on public.crm_funnels(organization_id, active, is_default desc);
create unique index if not exists crm_funnels_one_default_per_org_idx
  on public.crm_funnels(organization_id)
  where is_default = true and archived_at is null;

create table if not exists public.crm_funnel_stages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  funnel_id uuid not null,
  name text not null check (length(trim(name)) between 2 and 120),
  slug text not null check (length(trim(slug)) between 2 and 80),
  position integer not null default 1 check (position >= 1),
  stage_type text not null default 'normal' check (stage_type in ('normal', 'won', 'lost')),
  color text not null default '#2563eb',
  stagnant_days integer not null default 5 check (stagnant_days between 1 and 365),
  archived_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (funnel_id, slug),
  foreign key (organization_id, funnel_id) references public.crm_funnels(organization_id, id) on delete cascade
);

create index if not exists crm_funnel_stages_order_idx on public.crm_funnel_stages(organization_id, funnel_id, position asc);

-- ----------------------------------------------------------------------------
-- 3. Extensão de public.customers (entidade única de Clientes e Leads do CRM)
-- ----------------------------------------------------------------------------
alter table public.customers
  add column if not exists phone_normalized text,
  add column if not exists funnel_id uuid,
  add column if not exists stage_id uuid,
  add column if not exists stage_entered_at timestamptz not null default now(),
  add column if not exists assigned_to uuid references auth.users(id) on delete set null,
  add column if not exists development_id uuid,
  add column if not exists unit_id uuid,
  add column if not exists unit_type_interest text,
  add column if not exists budget_min numeric(14,2) check (budget_min is null or budget_min >= 0),
  add column if not exists budget_max numeric(14,2) check (budget_max is null or budget_max >= 0),
  add column if not exists estimated_value numeric(14,2) not null default 0 check (estimated_value >= 0),
  add column if not exists payment_preference text,
  add column if not exists lead_status text not null default 'open' check (lead_status in ('open', 'won', 'lost')),
  add column if not exists lost_reason text check (lost_reason is null or lost_reason in ('preco', 'financiamento', 'desistencia', 'comprou_outro', 'sem_retorno', 'outro')),
  add column if not exists lost_reason_detail text,
  add column if not exists closed_at timestamptz,
  add column if not exists source_channel text not null default 'manual' check (source_channel in ('meta_lead_ads', 'instagram', 'whatsapp', 'manual', 'importacao', 'espelho_vendas', 'formulario_publico', 'indicacao', 'outro')),
  add column if not exists campaign_name text,
  add column if not exists adset_name text,
  add column if not exists ad_name text,
  add column if not exists form_name text,
  add column if not exists utm_source text,
  add column if not exists utm_medium text,
  add column if not exists utm_campaign text,
  add column if not exists utm_content text,
  add column if not exists utm_term text,
  add column if not exists tags text[] not null default '{}',
  add column if not exists notes text,
  add column if not exists custom_fields jsonb not null default '{}'::jsonb,
  add column if not exists lgpd_legal_basis text not null default 'consentimento' check (lgpd_legal_basis in ('consentimento', 'execucao_contrato', 'legitimo_interesse', 'obrigacao_legal')),
  add column if not exists lgpd_consent_at timestamptz,
  add column if not exists opt_in_whatsapp boolean not null default false,
  add column if not exists opt_out_at timestamptz,
  add column if not exists last_interaction_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

-- FKs compostas seguras (sem quebrar linhas antigas que tenham NULL)
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'customers_crm_funnel_fk') then
    alter table public.customers
      add constraint customers_crm_funnel_fk
      foreign key (organization_id, funnel_id) references public.crm_funnels(organization_id, id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'customers_crm_stage_fk') then
    alter table public.customers
      add constraint customers_crm_stage_fk
      foreign key (organization_id, stage_id) references public.crm_funnel_stages(organization_id, id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'customers_crm_development_fk') then
    alter table public.customers
      add constraint customers_crm_development_fk
      foreign key (organization_id, development_id) references public.developments(organization_id, id);
  end if;
end $$;

-- Backfill phone_normalized para registros já existentes
update public.customers
set phone_normalized = public.normalize_crm_phone(phone)
where phone is not null and phone_normalized is null;

-- Trigger para manter phone_normalized e updated_at sempre consistentes
create or replace function public.customers_crm_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.phone_normalized := public.normalize_crm_phone(new.phone);
  if new.email is not null then
    new.email := nullif(lower(trim(new.email)), '');
  end if;
  if tg_op = 'UPDATE' and new.stage_id is distinct from old.stage_id then
    new.stage_entered_at := now();
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists customers_crm_before_write_trg on public.customers;
create trigger customers_crm_before_write_trg
  before insert or update on public.customers
  for each row execute function public.customers_crm_before_write();

-- Índices de performance para milhares de leads, filtros e detecção de duplicados
create index if not exists customers_org_phone_norm_idx on public.customers(organization_id, phone_normalized) where phone_normalized is not null;
create index if not exists customers_org_email_lower_idx on public.customers(organization_id, lower(email)) where email is not null;
create index if not exists customers_org_funnel_stage_idx on public.customers(organization_id, funnel_id, stage_id, last_interaction_at desc);
create index if not exists customers_org_assigned_idx on public.customers(organization_id, assigned_to, lead_status);
create index if not exists customers_org_source_idx on public.customers(organization_id, source_channel, created_at desc);
create index if not exists customers_org_dev_idx on public.customers(organization_id, development_id) where development_id is not null;

-- ----------------------------------------------------------------------------
-- 4. Histórico Imutável de Movimentação de Etapas
-- ----------------------------------------------------------------------------
create table if not exists public.crm_lead_stage_history (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  customer_id uuid not null,
  funnel_id uuid,
  from_stage_id uuid,
  from_stage_name text,
  to_stage_id uuid not null,
  to_stage_name text not null,
  moved_by uuid references auth.users(id),
  moved_by_label text,
  reason text,
  moved_at timestamptz not null default now(),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete cascade
);

create index if not exists crm_stage_history_customer_idx on public.crm_lead_stage_history(organization_id, customer_id, moved_at desc);
create index if not exists crm_stage_history_org_date_idx on public.crm_lead_stage_history(organization_id, moved_at desc);

create or replace function public.block_crm_immutable_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Registro de histórico/auditoria CRM é imutável e não pode ser alterado ou excluído.';
end $$;

drop trigger if exists crm_stage_history_immutable_trg on public.crm_lead_stage_history;
create trigger crm_stage_history_immutable_trg
  before update or delete on public.crm_lead_stage_history
  for each row execute function public.block_crm_immutable_mutation();

-- ----------------------------------------------------------------------------
-- 5. Atividades, Tarefas, Agendamento de Visitas e Linha do Tempo
-- ----------------------------------------------------------------------------
create table if not exists public.crm_lead_activities (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  customer_id uuid not null,
  activity_type text not null default 'task' check (activity_type in ('task', 'call', 'message', 'visit', 'proposal', 'reservation', 'note', 'stage_change', 'system')),
  title text not null check (length(trim(title)) between 1 and 180),
  description text,
  due_at timestamptz,
  completed_at timestamptz,
  status text not null default 'pending' check (status in ('pending', 'done', 'canceled')),
  assigned_to uuid references auth.users(id) on delete set null,
  assigned_label text,
  development_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id),
  created_by_label text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete cascade,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists crm_activities_customer_idx on public.crm_lead_activities(organization_id, customer_id, created_at desc);
create index if not exists crm_activities_due_idx on public.crm_lead_activities(organization_id, status, due_at asc) where due_at is not null;
create index if not exists crm_activities_assigned_idx on public.crm_lead_activities(organization_id, assigned_to, status, due_at asc);

-- ----------------------------------------------------------------------------
-- 6. Catálogo de Tags e Campos Personalizados
-- ----------------------------------------------------------------------------
create table if not exists public.crm_tags (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 60),
  color text not null default '#2563eb',
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (organization_id, name)
);

create table if not exists public.crm_custom_field_defs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  field_key text not null check (field_key ~ '^[a-z0-9_]{2,50}$'),
  label text not null check (length(trim(label)) between 2 and 80),
  field_type text not null default 'text' check (field_type in ('text', 'number', 'date', 'select')),
  options jsonb not null default '[]'::jsonb,
  active boolean not null default true,
  display_order integer not null default 1,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (organization_id, field_key)
);

-- ----------------------------------------------------------------------------
-- 7. Trilha de Auditoria CRM / LGPD (Imutável — sem gravar conteúdo de msg)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  actor_id uuid references auth.users(id),
  actor_label text,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists crm_audit_org_date_idx on public.crm_audit_logs(organization_id, created_at desc);

drop trigger if exists crm_audit_logs_immutable_trg on public.crm_audit_logs;
create trigger crm_audit_logs_immutable_trg
  before update or delete on public.crm_audit_logs
  for each row execute function public.block_crm_immutable_mutation();

-- Touch updated_at triggers
drop trigger if exists crm_funnels_touch_updated_at on public.crm_funnels;
create trigger crm_funnels_touch_updated_at before update on public.crm_funnels for each row execute function public.touch_updated_at();
drop trigger if exists crm_funnel_stages_touch_updated_at on public.crm_funnel_stages;
create trigger crm_funnel_stages_touch_updated_at before update on public.crm_funnel_stages for each row execute function public.touch_updated_at();
drop trigger if exists crm_lead_activities_touch_updated_at on public.crm_lead_activities;
create trigger crm_lead_activities_touch_updated_at before update on public.crm_lead_activities for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 8. Seed do Funil Padrão Imobiliário (10 etapas) + RPC de Deduplicação e LGPD
-- ----------------------------------------------------------------------------
create or replace function public.seed_default_crm_funnel(p_org_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_funnel_id uuid;
begin
  if not public.has_org_role(p_org_id, array['owner','admin','manager']) then
    raise exception 'Sem permissão para inicializar funil de vendas.';
  end if;

  select id into v_funnel_id
  from public.crm_funnels
  where organization_id = p_org_id and is_default = true and archived_at is null
  limit 1;

  if v_funnel_id is not null then
    return v_funnel_id;
  end if;

  insert into public.crm_funnels (organization_id, name, description, is_default, created_by)
  values (
    p_org_id,
    'Funil Padrão Imobiliário',
    'Funil completo para loteadoras, incorporadoras e imobiliárias (10 etapas editáveis).',
    true,
    auth.uid()
  )
  returning id into v_funnel_id;

  insert into public.crm_funnel_stages (organization_id, funnel_id, name, slug, position, stage_type, color, stagnant_days, created_by)
  values
    (p_org_id, v_funnel_id, 'Novo lead', 'novo_lead', 1, 'normal', '#2563eb', 2, auth.uid()),
    (p_org_id, v_funnel_id, 'Primeiro contato', 'primeiro_contato', 2, 'normal', '#0ea5e9', 3, auth.uid()),
    (p_org_id, v_funnel_id, 'Qualificado', 'qualificado', 3, 'normal', '#06b6d4', 5, auth.uid()),
    (p_org_id, v_funnel_id, 'Visita agendada', 'visita_agendada', 4, 'normal', '#8b5cf6', 4, auth.uid()),
    (p_org_id, v_funnel_id, 'Visita realizada', 'visita_realizada', 5, 'normal', '#6366f1', 5, auth.uid()),
    (p_org_id, v_funnel_id, 'Simulação / Proposta enviada', 'simulacao_proposta', 6, 'normal', '#d97706', 7, auth.uid()),
    (p_org_id, v_funnel_id, 'Reserva solicitada', 'reserva_solicitada', 7, 'normal', '#ea580c', 3, auth.uid()),
    (p_org_id, v_funnel_id, 'Negociação e documentação', 'negociacao_documentacao', 8, 'normal', '#0d9488', 7, auth.uid()),
    (p_org_id, v_funnel_id, 'Contrato assinado (Ganho)', 'ganho', 9, 'won', '#16a34a', 30, auth.uid()),
    (p_org_id, v_funnel_id, 'Perdido', 'perdido', 10, 'lost', '#dc2626', 30, auth.uid());

  return v_funnel_id;
end $$;

create or replace function public.upsert_crm_lead(
  p_organization_id uuid,
  p_name text,
  p_phone text default null,
  p_email text default null,
  p_source_channel text default 'manual',
  p_development_id uuid default null,
  p_funnel_id uuid default null,
  p_stage_id uuid default null,
  p_assigned_to uuid default null,
  p_estimated_value numeric default 0,
  p_campaign_name text default null,
  p_ad_name text default null,
  p_utm_source text default null,
  p_utm_medium text default null,
  p_utm_campaign text default null,
  p_notes text default null,
  p_lgpd_consent boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_phone_norm text;
  v_email_norm text;
  v_existing public.customers%rowtype;
  v_funnel_id uuid := p_funnel_id;
  v_stage_id uuid := p_stage_id;
  v_new_id uuid;
begin
  if not public.has_org_role(p_organization_id, array['owner','admin','manager','broker']) then
    raise exception 'Sem permissão para cadastrar ou atualizar leads.';
  end if;

  v_phone_norm := public.normalize_crm_phone(p_phone);
  v_email_norm := nullif(lower(trim(coalesce(p_email, ''))), '');

  -- 1. Detecção de duplicado por telefone normalizado ou e-mail na mesma empresa
  if v_phone_norm is not null or v_email_norm is not null then
    select * into v_existing
    from public.customers c
    where c.organization_id = p_organization_id
      and (
        (v_phone_norm is not null and c.phone_normalized = v_phone_norm)
        or (v_email_norm is not null and lower(c.email) = v_email_norm)
      )
    order by c.created_at asc
    limit 1;
  end if;

  if v_existing.id is not null then
    update public.customers
    set
      phone = coalesce(nullif(trim(p_phone), ''), phone),
      email = coalesce(v_email_norm, email),
      development_id = coalesce(development_id, p_development_id),
      estimated_value = case when coalesce(estimated_value, 0) = 0 and coalesce(p_estimated_value, 0) > 0 then p_estimated_value else estimated_value end,
      campaign_name = coalesce(campaign_name, p_campaign_name),
      ad_name = coalesce(ad_name, p_ad_name),
      last_interaction_at = now(),
      lgpd_consent_at = case when p_lgpd_consent and lgpd_consent_at is null then now() else lgpd_consent_at end
    where id = v_existing.id;

    insert into public.crm_lead_activities (
      organization_id, customer_id, activity_type, title, description, status, completed_at, created_by, metadata
    ) values (
      p_organization_id, v_existing.id, 'system',
      'Lead duplicado unificado (' || coalesce(p_source_channel, 'manual') || ')',
      coalesce(p_notes, 'Nova entrada identificada pelo mesmo telefone ou e-mail e vinculada a este lead.'),
      'done', now(), auth.uid(),
      jsonb_build_object('source_channel', p_source_channel, 'campaign_name', p_campaign_name, 'ad_name', p_ad_name)
    );

    return jsonb_build_object('id', v_existing.id, 'deduplicated', true);
  end if;

  -- 2. Resolver funil e primeira etapa se não informados
  if v_funnel_id is null then
    select id into v_funnel_id from public.crm_funnels
    where organization_id = p_organization_id and is_default = true and archived_at is null
    limit 1;
  end if;
  if v_funnel_id is not null and v_stage_id is null then
    select id into v_stage_id from public.crm_funnel_stages
    where organization_id = p_organization_id and funnel_id = v_funnel_id and archived_at is null
    order by position asc
    limit 1;
  end if;

  insert into public.customers (
    organization_id, name, phone, email, source, source_channel,
    funnel_id, stage_id, assigned_to, development_id, estimated_value,
    campaign_name, ad_name, utm_source, utm_medium, utm_campaign,
    notes, lgpd_consent_at, created_by
  ) values (
    p_organization_id, trim(p_name), nullif(trim(coalesce(p_phone, '')), ''), v_email_norm,
    coalesce(p_source_channel, 'manual'), coalesce(p_source_channel, 'manual'),
    v_funnel_id, v_stage_id, coalesce(p_assigned_to, auth.uid()), p_development_id, coalesce(p_estimated_value, 0),
    p_campaign_name, p_ad_name, p_utm_source, p_utm_medium, p_utm_campaign,
    p_notes, case when p_lgpd_consent then now() else null end, auth.uid()
  )
  returning id into v_new_id;

  insert into public.crm_lead_activities (
    organization_id, customer_id, activity_type, title, description, status, completed_at, created_by
  ) values (
    p_organization_id, v_new_id, 'system',
    'Lead criado (' || coalesce(p_source_channel, 'manual') || ')',
    coalesce(p_notes, 'Entrada registrada no CRM.'),
    'done', now(), auth.uid()
  );

  return jsonb_build_object('id', v_new_id, 'deduplicated', false);
end $$;

-- Exportação LGPD de dados do titular
create or replace function public.export_crm_lead_lgpd(p_organization_id uuid, p_customer_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if not public.has_org_role(p_organization_id, array['owner','admin','manager']) then
    raise exception 'Somente proprietários, administradores ou gestores podem exportar dossiê LGPD.';
  end if;

  select jsonb_build_object(
    'exported_at', now(),
    'customer', (select to_jsonb(c) from public.customers c where c.organization_id = p_organization_id and c.id = p_customer_id),
    'stage_history', coalesce((select jsonb_agg(to_jsonb(h) order by h.moved_at desc) from public.crm_lead_stage_history h where h.organization_id = p_organization_id and h.customer_id = p_customer_id), '[]'::jsonb),
    'activities', coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at desc) from public.crm_lead_activities a where a.organization_id = p_organization_id and a.customer_id = p_customer_id), '[]'::jsonb)
  ) into v_result;

  insert into public.crm_audit_logs(organization_id, actor_id, action, entity_type, entity_id, details)
  values (p_organization_id, auth.uid(), 'lgpd_export', 'customer', p_customer_id, jsonb_build_object('exported_at', now()));

  return v_result;
end $$;

-- Anonimização / Exclusão LGPD a pedido do titular
create or replace function public.anonymize_crm_lead_lgpd(p_organization_id uuid, p_customer_id uuid, p_reason text default 'Solicitação do titular (LGPD)')
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.has_org_role(p_organization_id, array['owner','admin']) then
    raise exception 'Somente proprietários e administradores podem anonimizar/excluir dados LGPD.';
  end if;

  update public.customers
  set
    name = 'Titular Anonimizado (LGPD)',
    email = null,
    phone = null,
    phone_normalized = null,
    notes = null,
    custom_fields = '{}'::jsonb,
    opt_in_whatsapp = false,
    opt_out_at = now(),
    lead_status = 'lost',
    lost_reason = 'outro',
    lost_reason_detail = 'Anonimizado por solicitação LGPD',
    closed_at = coalesce(closed_at, now())
  where organization_id = p_organization_id and id = p_customer_id;

  insert into public.crm_audit_logs(organization_id, actor_id, action, entity_type, entity_id, details)
  values (p_organization_id, auth.uid(), 'lgpd_anonymize', 'customer', p_customer_id, jsonb_build_object('reason', coalesce(p_reason, 'LGPD')));
end $$;

revoke all on function public.seed_default_crm_funnel(uuid) from public, anon;
revoke all on function public.upsert_crm_lead(uuid,text,text,text,text,uuid,uuid,uuid,uuid,numeric,text,text,text,text,text,text,boolean) from public, anon;
revoke all on function public.export_crm_lead_lgpd(uuid,uuid) from public, anon;
revoke all on function public.anonymize_crm_lead_lgpd(uuid,uuid,text) from public, anon;
grant execute on function public.seed_default_crm_funnel(uuid) to authenticated;
grant execute on function public.upsert_crm_lead(uuid,text,text,text,text,uuid,uuid,uuid,uuid,numeric,text,text,text,text,text,text,boolean) to authenticated;
grant execute on function public.export_crm_lead_lgpd(uuid,uuid) to authenticated;
grant execute on function public.anonymize_crm_lead_lgpd(uuid,uuid,text) to authenticated;

-- ----------------------------------------------------------------------------
-- 9. RLS e Permissões por Papel (Isolamento Multiempresa + Escopo de Corretor)
-- ----------------------------------------------------------------------------
alter table public.crm_funnels enable row level security;
alter table public.crm_funnel_stages enable row level security;
alter table public.crm_lead_stage_history enable row level security;
alter table public.crm_lead_activities enable row level security;
alter table public.crm_tags enable row level security;
alter table public.crm_custom_field_defs enable row level security;
alter table public.crm_audit_logs enable row level security;

revoke all on public.crm_funnels, public.crm_funnel_stages, public.crm_lead_stage_history, public.crm_lead_activities, public.crm_tags, public.crm_custom_field_defs, public.crm_audit_logs from anon;
grant select, insert, update, delete on public.crm_funnels, public.crm_funnel_stages, public.crm_lead_activities, public.crm_tags, public.crm_custom_field_defs to authenticated;
grant select, insert on public.crm_lead_stage_history, public.crm_audit_logs to authenticated;

-- Funis e etapas: todos da empresa leem; apenas owner/admin gerenciam
drop policy if exists crm_funnels_read on public.crm_funnels;
create policy crm_funnels_read on public.crm_funnels for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_funnels_write_admin on public.crm_funnels;
create policy crm_funnels_write_admin on public.crm_funnels for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_stages_read on public.crm_funnel_stages;
create policy crm_stages_read on public.crm_funnel_stages for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_stages_write_admin on public.crm_funnel_stages;
create policy crm_stages_write_admin on public.crm_funnel_stages for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

-- Tags e campos personalizados: membros leem; owner/admin/manager gerenciam tags; owner/admin gerenciam campos
drop policy if exists crm_tags_read on public.crm_tags;
create policy crm_tags_read on public.crm_tags for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_tags_write on public.crm_tags;
create policy crm_tags_write on public.crm_tags for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']))
  with check (public.has_org_role(organization_id, array['owner','admin','manager']));

drop policy if exists crm_fields_read on public.crm_custom_field_defs;
create policy crm_fields_read on public.crm_custom_field_defs for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_fields_write_admin on public.crm_custom_field_defs;
create policy crm_fields_write_admin on public.crm_custom_field_defs for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

-- Refinamento de RLS em public.customers:
-- owner/admin/manager veem tudo da empresa; broker vê apenas seus próprios leads (assigned_to ou created_by); viewer lê se membro
drop policy if exists customers_read_member on public.customers;
create policy customers_read_member on public.customers for select to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager','viewer'])
  or (
    public.has_org_role(organization_id, array['broker'])
    and (assigned_to = (select auth.uid()) or (assigned_to is null and created_by = (select auth.uid())))
  )
);

drop policy if exists customers_update_member on public.customers;
create policy customers_update_member on public.customers for update to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (
    public.has_org_role(organization_id, array['broker'])
    and (assigned_to = (select auth.uid()) or (assigned_to is null and created_by = (select auth.uid())))
  )
) with check (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (
    public.has_org_role(organization_id, array['broker'])
    and (assigned_to = (select auth.uid()) or (assigned_to is null and created_by = (select auth.uid())))
  )
);

-- Histórico de etapas: leitura coerente com acesso ao customer; inserção para equipe comercial
drop policy if exists crm_stage_history_read on public.crm_lead_stage_history;
create policy crm_stage_history_read on public.crm_lead_stage_history for select to authenticated using (
  exists (select 1 from public.customers c where c.organization_id = crm_lead_stage_history.organization_id and c.id = crm_lead_stage_history.customer_id)
);
drop policy if exists crm_stage_history_insert on public.crm_lead_stage_history;
create policy crm_stage_history_insert on public.crm_lead_stage_history for insert to authenticated with check (
  public.has_org_role(organization_id, array['owner','admin','manager','broker'])
);

-- Atividades e tarefas: leitura/escrita coerente com acesso ao lead
drop policy if exists crm_activities_read on public.crm_lead_activities;
create policy crm_activities_read on public.crm_lead_activities for select to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager','viewer'])
  or (
    public.has_org_role(organization_id, array['broker'])
    and (
      assigned_to = (select auth.uid())
      or created_by = (select auth.uid())
      or exists (select 1 from public.customers c where c.organization_id = crm_lead_activities.organization_id and c.id = crm_lead_activities.customer_id and c.assigned_to = (select auth.uid()))
    )
  )
);
drop policy if exists crm_activities_insert on public.crm_lead_activities;
create policy crm_activities_insert on public.crm_lead_activities for insert to authenticated with check (
  public.has_org_role(organization_id, array['owner','admin','manager','broker'])
);
drop policy if exists crm_activities_update on public.crm_lead_activities;
create policy crm_activities_update on public.crm_lead_activities for update to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (public.has_org_role(organization_id, array['broker']) and (assigned_to = (select auth.uid()) or created_by = (select auth.uid())))
) with check (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (public.has_org_role(organization_id, array['broker']) and (assigned_to = (select auth.uid()) or created_by = (select auth.uid())))
);
drop policy if exists crm_activities_delete on public.crm_lead_activities;
create policy crm_activities_delete on public.crm_lead_activities for delete to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
);

-- Auditoria: somente owner/admin/manager leem; inserção permitida para membros autenticados da empresa
drop policy if exists crm_audit_read on public.crm_audit_logs;
create policy crm_audit_read on public.crm_audit_logs for select to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
);
drop policy if exists crm_audit_insert on public.crm_audit_logs;
create policy crm_audit_insert on public.crm_audit_logs for insert to authenticated with check (
  public.is_org_member(organization_id)
);

comment on table public.crm_funnels is 'Funis de vendas configuráveis por empresa ou empreendimento.';
comment on table public.crm_funnel_stages is 'Etapas editáveis de cada funil de vendas (padrão imobiliário de 10 etapas).';
comment on table public.crm_lead_stage_history is 'Histórico imutável de movimentação de leads entre etapas do funil.';
comment on table public.crm_lead_activities is 'Tarefas, visitas agendadas, ligações e linha do tempo de cada lead.';
comment on table public.crm_audit_logs is 'Trilha de auditoria imutável de ações CRM e LGPD (sem conteúdo de mensagens).';
