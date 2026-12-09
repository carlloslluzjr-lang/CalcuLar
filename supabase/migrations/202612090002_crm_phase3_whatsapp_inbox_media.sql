-- ============================================================================
-- CalcuLar CRM — Fase 3: WhatsApp Cloud API Oficial, Caixa de Entrada em Tempo
-- Real, Mídias em Bucket Privado (crm-chat-media), Modelos Aprovados,
-- Respostas Rápidas, Janela de 24h e Opt-out (LGPD).
-- ============================================================================
-- IMPORTANTE:
-- 1) Reaproveita public.customers (sem duplicar tabela de leads).
-- 2) Bucket privado exclusivo 'crm-chat-media' separado de unit-images,
--    client-documents e development-media.
-- 3) Aplicar em ambiente de teste antes de produção.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Números Oficiais de WhatsApp Business (Cloud API / Coexistence)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_whatsapp_numbers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  integration_id uuid,
  waba_id text not null,
  phone_number_id text not null,
  display_phone text not null,
  verified_name text,
  mode text not null default 'dedicated' check (mode in ('dedicated', 'coexistence')),
  quality_rating text default 'GREEN',
  messaging_limit_tier text default 'TIER_1K',
  default_funnel_id uuid,
  default_development_id uuid,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (phone_number_id),
  foreign key (organization_id, integration_id) references public.crm_integrations(organization_id, id) on delete set null,
  foreign key (organization_id, default_funnel_id) references public.crm_funnels(organization_id, id) on delete set null,
  foreign key (organization_id, default_development_id) references public.developments(organization_id, id) on delete set null
);

-- ----------------------------------------------------------------------------
-- 2. Conversas (WhatsApp e preparada para Instagram Direct na Fase 4)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  channel text not null default 'whatsapp' check (channel in ('whatsapp', 'instagram')),
  whatsapp_number_id uuid,
  customer_id uuid not null,
  external_contact_id text not null, -- wa_id (DDI+DDD+num) ou IGSID
  contact_name text,
  assigned_to uuid references auth.users(id) on delete set null,
  assigned_label text,
  status text not null default 'open' check (status in ('open', 'waiting', 'resolved')),
  unread_count integer not null default 0 check (unread_count >= 0),
  last_message_at timestamptz not null default now(),
  last_message_preview text,
  last_inbound_at timestamptz,
  window_24h_expires_at timestamptz,
  referral_source_type text,
  referral_ad_id text,
  referral_headline text,
  referral_source_url text,
  opt_out_blocked boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, channel, external_contact_id),
  foreign key (organization_id, whatsapp_number_id) references public.crm_whatsapp_numbers(organization_id, id) on delete set null,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete cascade
);

create index if not exists crm_conversations_inbox_idx
  on public.crm_conversations(organization_id, status, last_message_at desc);
create index if not exists crm_conversations_assigned_idx
  on public.crm_conversations(organization_id, assigned_to, status, last_message_at desc);
create index if not exists crm_conversations_customer_idx
  on public.crm_conversations(organization_id, customer_id);

-- ----------------------------------------------------------------------------
-- 3. Anexos de Mídia das Conversas (Bucket Privado 'crm-chat-media')
-- ----------------------------------------------------------------------------
create table if not exists public.crm_message_attachments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  conversation_id uuid not null,
  storage_bucket text not null default 'crm-chat-media',
  storage_path text not null,
  original_filename text not null,
  mime_type text not null,
  file_size_bytes bigint not null check (file_size_bytes > 0 and file_size_bytes <= 26214400), -- até 25 MB
  media_kind text not null check (media_kind in ('image', 'audio', 'video', 'document')),
  meta_media_id text,
  uploaded_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, conversation_id) references public.crm_conversations(organization_id, id) on delete cascade
);

-- ----------------------------------------------------------------------------
-- 4. Mensagens (Texto, Mídia, Localização, Modelos Aprovados + Auditoria)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_messages (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  conversation_id uuid not null,
  customer_id uuid not null,
  external_message_id text, -- wamid.* (para idempotência e status delivered/read)
  direction text not null check (direction in ('inbound', 'outbound')),
  sender_type text not null check (sender_type in ('contact', 'agent', 'automation', 'system')),
  sender_user_id uuid references auth.users(id) on delete set null,
  sender_label text,
  message_type text not null default 'text' check (message_type in ('text', 'image', 'audio', 'video', 'document', 'location', 'template', 'interactive')),
  body_text text,
  template_name text,
  template_language text default 'pt_BR',
  media_attachment_id uuid,
  location_lat numeric(10,7),
  location_lng numeric(10,7),
  location_name text,
  delivery_status text not null default 'sent' check (delivery_status in ('queued', 'sent', 'delivered', 'read', 'failed')),
  error_code text,
  error_message text,
  sent_at timestamptz not null default now(),
  delivered_at timestamptz,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (organization_id, conversation_id) references public.crm_conversations(organization_id, id) on delete cascade,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete cascade,
  foreign key (organization_id, media_attachment_id) references public.crm_message_attachments(organization_id, id) on delete set null
);

create unique index if not exists crm_messages_external_uidx
  on public.crm_messages(organization_id, external_message_id)
  where external_message_id is not null;
create index if not exists crm_messages_conv_created_idx
  on public.crm_messages(organization_id, conversation_id, created_at asc);

-- ----------------------------------------------------------------------------
-- 5. Modelos Aprovados pela Meta (Templates), Respostas Rápidas e Opt-out
-- ----------------------------------------------------------------------------
create table if not exists public.crm_message_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  waba_id text,
  name text not null check (name ~ '^[a-z0-9_]{2,120}$'),
  language text not null default 'pt_BR',
  category text not null default 'UTILITY' check (category in ('UTILITY', 'MARKETING', 'AUTHENTICATION')),
  status text not null default 'APPROVED' check (status in ('APPROVED', 'PENDING', 'REJECTED', 'PAUSED')),
  body_text text not null,
  variables_count integer not null default 0 check (variables_count between 0 and 10),
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, name, language)
);

create table if not exists public.crm_quick_replies (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  shortcut text not null check (length(trim(shortcut)) between 2 and 40),
  title text not null check (length(trim(title)) between 2 and 100),
  body_text text not null,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (organization_id, shortcut)
);

create table if not exists public.crm_opt_outs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  phone_normalized text not null,
  customer_id uuid,
  channel text not null default 'whatsapp' check (channel in ('whatsapp', 'instagram', 'all')),
  reason text not null default 'Solicitação do contato',
  keyword_detected text,
  opted_out_at timestamptz not null default now(),
  revoked_at timestamptz,
  created_by uuid references auth.users(id),
  unique (organization_id, phone_normalized, channel),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null
);

-- Touch updated_at
drop trigger if exists crm_whatsapp_numbers_touch on public.crm_whatsapp_numbers;
create trigger crm_whatsapp_numbers_touch before update on public.crm_whatsapp_numbers for each row execute function public.touch_updated_at();
drop trigger if exists crm_conversations_touch on public.crm_conversations;
create trigger crm_conversations_touch before update on public.crm_conversations for each row execute function public.touch_updated_at();
drop trigger if exists crm_message_templates_touch on public.crm_message_templates;
create trigger crm_message_templates_touch before update on public.crm_message_templates for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 6. Bucket Privado Exclusivo 'crm-chat-media' (Storage)
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'crm-chat-media',
  'crm-chat-media',
  false,
  26214400,
  array[
    'image/jpeg','image/png','image/webp',
    'audio/ogg','audio/mpeg','audio/mp4','audio/aac','audio/amr',
    'video/mp4','video/3gpp',
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]
)
on conflict (id) do update
set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- ----------------------------------------------------------------------------
-- 7. Ingestão Idempotente de Mensagem WhatsApp (Auto-Lead + Janela 24h + Opt-out)
-- ----------------------------------------------------------------------------
create or replace function public.ingest_whatsapp_inbound_message(
  p_organization_id uuid,
  p_whatsapp_number_id uuid,
  p_external_message_id text,
  p_from_phone text,
  p_contact_name text,
  p_message_type text,
  p_body_text text,
  p_direction text default 'inbound',
  p_sender_type text default 'contact',
  p_referral_ad_id text default null,
  p_referral_headline text default null,
  p_referral_source_url text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_phone_norm text;
  v_customer_id uuid;
  v_conv public.crm_conversations%rowtype;
  v_msg_id uuid;
  v_funnel_id uuid;
  v_stage_id uuid;
  v_assignee uuid;
  v_owner_label text;
  v_is_opt_out boolean := false;
  v_clean_upper text := upper(trim(coalesce(p_body_text, '')));
begin
  -- Idempotência por wamid
  if p_external_message_id is not null and exists (
    select 1 from public.crm_messages
    where organization_id = p_organization_id and external_message_id = p_external_message_id
  ) then
    return jsonb_build_object('status', 'duplicate', 'idempotent', true);
  end if;

  v_phone_norm := public.normalize_crm_phone(p_from_phone);
  if v_phone_norm is null then
    raise exception 'Telefone de origem inválido.';
  end if;

  -- Detectar opt-out explícito em mensagens recebidas
  if p_direction = 'inbound' and v_clean_upper in ('PARAR', 'PARE', 'SAIR', 'STOP', 'DESCADASTRAR', 'NAO QUERO MAIS', 'CANCELAR MENSAGENS') then
    v_is_opt_out := true;
  end if;

  -- Localizar ou criar lead em public.customers (sem duplicar!)
  select id, assigned_to, owner_label into v_customer_id, v_assignee, v_owner_label
  from public.customers
  where organization_id = p_organization_id and phone_normalized = v_phone_norm
  order by created_at asc limit 1;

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
      organization_id, name, phone, source, source_channel,
      funnel_id, stage_id, assigned_to, owner_label,
      campaign_name, meta_ad_id, lgpd_legal_basis, lgpd_consent_at, opt_in_whatsapp, created_by
    ) values (
      p_organization_id, coalesce(nullif(trim(p_contact_name), ''), 'Contato WhatsApp ' || right(v_phone_norm, 4)),
      p_from_phone, 'WhatsApp', 'whatsapp',
      v_funnel_id, v_stage_id, v_assignee, coalesce(v_owner_label, 'Equipe'),
      p_referral_headline, p_referral_ad_id, 'consentimento', now(), (not v_is_opt_out), v_assignee
    )
    returning id into v_customer_id;
  end if;

  -- Criar ou atualizar conversa (abrindo janela de 24 horas quando inbound)
  insert into public.crm_conversations (
    organization_id, channel, whatsapp_number_id, customer_id, external_contact_id,
    contact_name, assigned_to, assigned_label, status,
    unread_count, last_message_at, last_message_preview,
    last_inbound_at, window_24h_expires_at,
    referral_ad_id, referral_headline, referral_source_url, opt_out_blocked
  ) values (
    p_organization_id, 'whatsapp', p_whatsapp_number_id, v_customer_id, v_phone_norm,
    coalesce(nullif(trim(p_contact_name), ''), 'Contato WhatsApp'), v_assignee, v_owner_label, 'open',
    case when p_direction = 'inbound' then 1 else 0 end,
    now(), left(coalesce(p_body_text, '[' || p_message_type || ']'), 140),
    case when p_direction = 'inbound' then now() else null end,
    case when p_direction = 'inbound' then now() + interval '24 hours' else null end,
    p_referral_ad_id, p_referral_headline, p_referral_source_url, v_is_opt_out
  )
  on conflict (organization_id, channel, external_contact_id)
  do update set
    status = case when public.crm_conversations.status = 'resolved' and p_direction = 'inbound' then 'open' else public.crm_conversations.status end,
    unread_count = case when p_direction = 'inbound' then public.crm_conversations.unread_count + 1 else public.crm_conversations.unread_count end,
    last_message_at = now(),
    last_message_preview = left(coalesce(p_body_text, '[' || p_message_type || ']'), 140),
    last_inbound_at = case when p_direction = 'inbound' then now() else public.crm_conversations.last_inbound_at end,
    window_24h_expires_at = case when p_direction = 'inbound' then now() + interval '24 hours' else public.crm_conversations.window_24h_expires_at end,
    opt_out_blocked = case when v_is_opt_out then true else public.crm_conversations.opt_out_blocked end,
    updated_at = now()
  returning * into v_conv;

  -- Inserir mensagem
  insert into public.crm_messages (
    organization_id, conversation_id, customer_id, external_message_id,
    direction, sender_type, sender_label, message_type, body_text, delivery_status
  ) values (
    p_organization_id, v_conv.id, v_customer_id, p_external_message_id,
    p_direction, p_sender_type,
    case when p_direction = 'inbound' then coalesce(p_contact_name, 'Cliente') else 'WhatsApp App (Eco)' end,
    coalesce(p_message_type, 'text'), p_body_text,
    case when p_direction = 'inbound' then 'delivered' else 'sent' end
  )
  returning id into v_msg_id;

  -- Registrar opt-out formal se detectado
  if v_is_opt_out then
    insert into public.crm_opt_outs (organization_id, phone_normalized, customer_id, channel, reason, keyword_detected)
    values (p_organization_id, v_phone_norm, v_customer_id, 'whatsapp', 'Pedido automático via mensagem', v_clean_upper)
    on conflict (organization_id, phone_normalized, channel)
    do update set opted_out_at = now(), revoked_at = null, keyword_detected = excluded.keyword_detected;

    update public.customers set opt_in_whatsapp = false, opt_out_at = now() where id = v_customer_id;
  end if;

  -- Auditoria sem gravar conteúdo da mensagem
  insert into public.crm_audit_logs (organization_id, action, entity_type, entity_id, details)
  values (
    p_organization_id,
    case when v_is_opt_out then 'whatsapp_opt_out_detected' else 'whatsapp_message_ingested' end,
    'crm_conversation', v_conv.id,
    jsonb_build_object('direction', p_direction, 'message_type', p_message_type, 'has_referral', p_referral_ad_id is not null)
  );

  return jsonb_build_object('status', 'processed', 'conversation_id', v_conv.id, 'customer_id', v_customer_id, 'message_id', v_msg_id, 'opt_out', v_is_opt_out);
end $$;

revoke all on function public.ingest_whatsapp_inbound_message(uuid,uuid,text,text,text,text,text,text,text,text,text,text) from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 8. RLS Multiempresa e Papéis + Supabase Realtime
-- ----------------------------------------------------------------------------
alter table public.crm_whatsapp_numbers enable row level security;
alter table public.crm_conversations enable row level security;
alter table public.crm_messages enable row level security;
alter table public.crm_message_attachments enable row level security;
alter table public.crm_message_templates enable row level security;
alter table public.crm_quick_replies enable row level security;
alter table public.crm_opt_outs enable row level security;

revoke all on public.crm_whatsapp_numbers, public.crm_conversations, public.crm_messages, public.crm_message_attachments, public.crm_message_templates, public.crm_quick_replies, public.crm_opt_outs from anon;
grant select, insert, update, delete on public.crm_whatsapp_numbers, public.crm_conversations, public.crm_messages, public.crm_message_attachments, public.crm_message_templates, public.crm_quick_replies, public.crm_opt_outs to authenticated;

drop policy if exists crm_wa_nums_read on public.crm_whatsapp_numbers;
create policy crm_wa_nums_read on public.crm_whatsapp_numbers for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_wa_nums_write on public.crm_whatsapp_numbers;
create policy crm_wa_nums_write on public.crm_whatsapp_numbers for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_conv_read on public.crm_conversations;
create policy crm_conv_read on public.crm_conversations for select to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (public.has_org_role(organization_id, array['broker']) and (assigned_to = (select auth.uid()) or assigned_to is null))
);
drop policy if exists crm_conv_write on public.crm_conversations;
create policy crm_conv_write on public.crm_conversations for all to authenticated using (
  public.has_org_role(organization_id, array['owner','admin','manager'])
  or (public.has_org_role(organization_id, array['broker']) and (assigned_to = (select auth.uid()) or assigned_to is null))
) with check (
  public.has_org_role(organization_id, array['owner','admin','manager','broker'])
);

drop policy if exists crm_msg_read on public.crm_messages;
create policy crm_msg_read on public.crm_messages for select to authenticated using (
  exists (select 1 from public.crm_conversations c where c.organization_id = crm_messages.organization_id and c.id = crm_messages.conversation_id)
);
drop policy if exists crm_msg_insert on public.crm_messages;
create policy crm_msg_insert on public.crm_messages for insert to authenticated with check (
  public.has_org_role(organization_id, array['owner','admin','manager','broker'])
);

drop policy if exists crm_att_read on public.crm_message_attachments;
create policy crm_att_read on public.crm_message_attachments for select to authenticated using (
  exists (select 1 from public.crm_conversations c where c.organization_id = crm_message_attachments.organization_id and c.id = crm_message_attachments.conversation_id)
);
drop policy if exists crm_att_insert on public.crm_message_attachments;
create policy crm_att_insert on public.crm_message_attachments for insert to authenticated with check (
  public.has_org_role(organization_id, array['owner','admin','manager','broker'])
);

drop policy if exists crm_tpl_read on public.crm_message_templates;
create policy crm_tpl_read on public.crm_message_templates for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_tpl_write on public.crm_message_templates;
create policy crm_tpl_write on public.crm_message_templates for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin']))
  with check (public.has_org_role(organization_id, array['owner','admin']));

drop policy if exists crm_qr_read on public.crm_quick_replies;
create policy crm_qr_read on public.crm_quick_replies for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_qr_write on public.crm_quick_replies;
create policy crm_qr_write on public.crm_quick_replies for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']))
  with check (public.has_org_role(organization_id, array['owner','admin','manager']));

drop policy if exists crm_optout_read on public.crm_opt_outs;
create policy crm_optout_read on public.crm_opt_outs for select to authenticated using (public.is_org_member(organization_id));
drop policy if exists crm_optout_write on public.crm_opt_outs;
create policy crm_optout_write on public.crm_opt_outs for all to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager','broker']))
  with check (public.has_org_role(organization_id, array['owner','admin','manager','broker']));

-- Publicação Supabase Realtime para caixa de entrada multiatendente em tempo real
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin alter publication supabase_realtime add table public.crm_conversations; exception when duplicate_object then null; end;
    begin alter publication supabase_realtime add table public.crm_messages; exception when duplicate_object then null; end;
  end if;
end $$;
