-- ============================================================================
-- CalcuLar — Fase 4: Suporte ao Cliente
-- Chamados com histórico, mensagens (notas internas invisíveis ao cliente por
-- RLS), anexos em bucket privado do Storage com URLs assinadas curtas,
-- respostas rápidas, avaliação pós-fechamento, chat ao vivo (Supabase Realtime),
-- SLA e retenção LGPD de 12 meses (365 dias).
-- ============================================================================

-- 1. CHAMADOS DE SUPORTE
create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  ticket_number bigserial unique,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  user_email text not null,
  user_name text,
  user_role_snapshot text,
  plan_code_snapshot text not null default 'empresas',
  subject text not null check (length(trim(subject)) between 3 and 200),
  category text not null default 'duvida' check (category in ('duvida', 'bug', 'financeiro', 'acesso', 'integracao', 'sugestao', 'outro')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'waiting_customer', 'resolved', 'closed')),
  assigned_to uuid references auth.users(id) on delete set null,
  assigned_email text,
  context_json jsonb not null default '{}'::jsonb check (jsonb_typeof(context_json) = 'object'),
  sla_first_response_due_at timestamptz not null default (now() + interval '4 hours'),
  first_responded_at timestamptz,
  sla_resolution_due_at timestamptz not null default (now() + interval '24 hours'),
  resolved_at timestamptz,
  closed_at timestamptz,
  retention_expires_at timestamptz,
  anonymized_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_support_tickets_org_created on public.support_tickets(organization_id, created_at desc);
create index if not exists idx_support_tickets_status_created on public.support_tickets(status, created_at desc);
create index if not exists idx_support_tickets_plan_status on public.support_tickets(plan_code_snapshot, status);
create index if not exists idx_support_tickets_assigned on public.support_tickets(assigned_to, status) where assigned_to is not null;
create index if not exists idx_support_tickets_retention on public.support_tickets(retention_expires_at) where anonymized_at is null and retention_expires_at is not null;

drop trigger if exists support_tickets_touch_updated_at on public.support_tickets;
create trigger support_tickets_touch_updated_at
  before update on public.support_tickets
  for each row execute function public.touch_updated_at();

-- Vínculo opcional da sessão "Ver como" com um chamado de suporte
alter table public.support_impersonation_sessions
  add column if not exists support_ticket_id uuid references public.support_tickets(id) on delete set null;

create index if not exists idx_impersonation_ticket on public.support_impersonation_sessions(support_ticket_id) where support_ticket_id is not null;

-- 2. MENSAGENS DE CHAMADO (COM NOTAS INTERNAS INVISÍVEIS AO CLIENTE)
create table if not exists public.support_ticket_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  sender_user_id uuid references auth.users(id) on delete set null,
  sender_email text,
  sender_name text,
  sender_kind text not null check (sender_kind in ('customer', 'staff', 'system')),
  body text not null check (length(trim(body)) >= 1 and length(body) <= 8000),
  is_internal boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_support_msgs_ticket on public.support_ticket_messages(ticket_id, created_at asc);

-- 3. ANEXOS DE CHAMADO (BUCKET PRIVADO POR EMPRESA, IMAGEM/PDF ATÉ 10 MB)
create table if not exists public.support_ticket_attachments (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets(id) on delete cascade,
  message_id uuid references public.support_ticket_messages(id) on delete set null,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  uploaded_by uuid not null references auth.users(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null check (length(trim(file_name)) between 1 and 200),
  mime_type text not null check (mime_type in ('image/png', 'image/jpeg', 'image/webp', 'application/pdf')),
  size_bytes bigint not null check (size_bytes > 0 and size_bytes <= 10485760),
  created_at timestamptz not null default now()
);

create index if not exists idx_support_att_ticket on public.support_ticket_attachments(ticket_id, created_at asc);

-- Bucket privado no Supabase Storage (idempotente)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'support-attachments',
  'support-attachments',
  false,
  10485760,
  array['image/png', 'image/jpeg', 'image/webp', 'application/pdf']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 10485760,
      allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

-- 4. RESPOSTAS RÁPIDAS (PARA SUPER ADMIN E ATENDENTES)
create table if not exists public.support_canned_responses (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(trim(title)) between 2 and 120),
  category text not null default 'geral',
  body text not null check (length(trim(body)) between 3 and 4000),
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.support_canned_responses (title, category, body)
values
  ('Boas-vindas e análise inicial', 'geral', 'Olá! Recebemos seu chamado e já estamos analisando o cenário informado. Retornaremos assim que concluirmos a verificação.'),
  ('Redefinição de senha (segurança)', 'acesso', 'Por segurança, nossa equipe nunca visualiza senhas. Enviamos um link oficial de redefinição para o seu e-mail cadastrado — verifique também a caixa de spam.'),
  ('Regularização de assinatura Mercado Pago', 'financeiro', 'Você pode regularizar sua assinatura diretamente em Configuração > Planos CalcuLar. Assim que o Mercado Pago confirmar o pagamento, a liberação ocorre automaticamente sem perda de dados.')
on conflict do nothing;

-- 5. AVALIAÇÃO DE SATISFAÇÃO DO CLIENTE
create table if not exists public.support_ticket_ratings (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null unique references public.support_tickets(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  score integer not null check (score between 1 and 5),
  comment text check (comment is null or length(comment) <= 1000),
  created_at timestamptz not null default now()
);

-- 6. CHAT AO VIVO (SUPABASE REALTIME, RESPEITANDO HORÁRIO DE ATENDIMENTO)
create table if not exists public.support_chat_sessions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  user_email text not null,
  user_name text,
  plan_code_snapshot text not null default 'empresas',
  status text not null default 'open' check (status in ('open', 'offline_message', 'closed')),
  assigned_to uuid references auth.users(id) on delete set null,
  linked_ticket_id uuid references public.support_tickets(id) on delete set null,
  last_message_at timestamptz not null default now(),
  retention_expires_at timestamptz,
  anonymized_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_support_chat_sessions_org on public.support_chat_sessions(organization_id, last_message_at desc);
create index if not exists idx_support_chat_sessions_status on public.support_chat_sessions(status, last_message_at desc);

create table if not exists public.support_chat_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.support_chat_sessions(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  sender_user_id uuid references auth.users(id) on delete set null,
  sender_name text,
  sender_kind text not null check (sender_kind in ('customer', 'staff', 'system')),
  body text not null check (length(trim(body)) >= 1 and length(body) <= 4000),
  created_at timestamptz not null default now()
);

create index if not exists idx_support_chat_msgs_session on public.support_chat_messages(session_id, created_at asc);

-- Habilita Realtime para chat ao vivo (idempotente)
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'support_chat_messages'
    ) then
      execute 'alter publication supabase_realtime add table public.support_chat_messages';
    end if;
  end if;
end $$;

-- 7. RETENÇÃO LGPD DE SUPORTE (12 MESES / 365 DIAS APÓS ENCERRAMENTO)
create or replace function public.anonymize_expired_support_records()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer := 0;
begin
  update public.support_tickets
     set user_email = 'anonimizado@lgpd.local',
         user_name = 'Titular Anonimizado (LGPD)',
         context_json = '{}'::jsonb,
         anonymized_at = now()
   where anonymized_at is null
     and retention_expires_at is not null
     and retention_expires_at <= now();

  get diagnostics v_count = row_count;

  update public.support_chat_sessions
     set user_email = 'anonimizado@lgpd.local',
         user_name = 'Titular Anonimizado (LGPD)',
         anonymized_at = now()
   where anonymized_at is null
     and retention_expires_at is not null
     and retention_expires_at <= now();

  return v_count;
end;
$$;

revoke all on function public.anonymize_expired_support_records() from public, anon, authenticated;

-- 8. RLS ESTRITO (EMPRESA VÊ SÓ SEUS CHAMADOS; NOTAS INTERNAS SÓ STAFF AAL2)
alter table public.support_tickets enable row level security;
alter table public.support_ticket_messages enable row level security;
alter table public.support_ticket_attachments enable row level security;
alter table public.support_canned_responses enable row level security;
alter table public.support_ticket_ratings enable row level security;
alter table public.support_chat_sessions enable row level security;
alter table public.support_chat_messages enable row level security;

revoke all on public.support_tickets, public.support_ticket_messages, public.support_ticket_attachments,
  public.support_canned_responses, public.support_ticket_ratings, public.support_chat_sessions, public.support_chat_messages from anon;

grant select, insert, update on public.support_tickets, public.support_ticket_messages, public.support_ticket_attachments,
  public.support_ticket_ratings, public.support_chat_sessions, public.support_chat_messages to authenticated;
grant select on public.support_canned_responses to authenticated;

drop policy if exists support_tickets_read on public.support_tickets;
create policy support_tickets_read on public.support_tickets
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or public.is_org_member(organization_id)
  );

drop policy if exists support_tickets_insert_customer on public.support_tickets;
create policy support_tickets_insert_customer on public.support_tickets
  for insert to authenticated
  with check (
    public.is_org_member(organization_id)
    and user_id = (select auth.uid())
  );

drop policy if exists support_msgs_read on public.support_ticket_messages;
create policy support_msgs_read on public.support_ticket_messages
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or (public.is_org_member(organization_id) and is_internal = false)
  );

drop policy if exists support_msgs_insert_customer on public.support_ticket_messages;
create policy support_msgs_insert_customer on public.support_ticket_messages
  for insert to authenticated
  with check (
    public.is_org_member(organization_id)
    and sender_user_id = (select auth.uid())
    and sender_kind = 'customer'
    and is_internal = false
  );

drop policy if exists support_att_read on public.support_ticket_attachments;
create policy support_att_read on public.support_ticket_attachments
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or public.is_org_member(organization_id)
  );

drop policy if exists support_canned_read_staff on public.support_canned_responses;
create policy support_canned_read_staff on public.support_canned_responses
  for select to authenticated
  using ((select public.is_platform_staff_aal2()));

drop policy if exists support_ratings_read on public.support_ticket_ratings;
create policy support_ratings_read on public.support_ticket_ratings
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or public.is_org_member(organization_id)
  );

drop policy if exists support_ratings_insert_customer on public.support_ticket_ratings;
create policy support_ratings_insert_customer on public.support_ticket_ratings
  for insert to authenticated
  with check (
    public.is_org_member(organization_id)
    and user_id = (select auth.uid())
  );

drop policy if exists support_chat_sessions_read on public.support_chat_sessions;
create policy support_chat_sessions_read on public.support_chat_sessions
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or public.is_org_member(organization_id)
  );

drop policy if exists support_chat_msgs_read on public.support_chat_messages;
create policy support_chat_msgs_read on public.support_chat_messages
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or public.is_org_member(organization_id)
  );

-- Policies do bucket privado support-attachments (pasta raiz = organization_id)
drop policy if exists "Support Attachments Read" on storage.objects;
create policy "Support Attachments Read" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'support-attachments'
    and (
      (select public.is_platform_staff_aal2())
      or (
        public.try_parse_uuid((storage.foldername(name))[1]) is not null
        and public.is_org_member(public.try_parse_uuid((storage.foldername(name))[1]))
      )
    )
  );

drop policy if exists "Support Attachments Insert" on storage.objects;
create policy "Support Attachments Insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'support-attachments'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.is_org_member(public.try_parse_uuid((storage.foldername(name))[1]))
  );

comment on table public.support_tickets is 'Chamados de suporte ao cliente com contexto técnico sanitizado, SLA e retenção LGPD de 12 meses.';
comment on table public.support_ticket_messages is 'Mensagens dos chamados; notas internas (is_internal=true) ocultas para clientes via RLS.';
comment on table public.support_chat_messages is 'Mensagens do chat ao vivo de suporte via Supabase Realtime.';
