-- ============================================================================
-- CalcuLar — Consolidação Master (Fases 2, 3 e 4):
-- 1. Hardening do papel Master no servidor (e-mail confirmado obrigatório,
--    correspondência exata user_id + email, janela curta de sessão Master,
--    retenção LGPD de 12 meses);
-- 2. Evolução de Reclamações, Dúvidas, Sugestões e Suporte (sem duplicar
--    support_tickets — apenas adiciona colunas e índices complementares);
-- 3. Atendente de IA da Plataforma (provedores, cofre servidor-only AES-256-GCM,
--    instruções versionadas, base de conhecimento por plano, conversas/mensagens,
--    aprovação modo (a), perguntas sem resposta, controle de custo e LGPD).
-- ============================================================================
-- Regras de segurança:
-- - Zero senhas fixas ou "senha mestra";
-- - Lista de administradores NUNCA exposta no front-end;
-- - Chaves de provedores de IA em tabela cofre com REVOKE ALL para anon/authenticated;
-- - Não apaga nem substitui dados ou tabelas existentes.
-- ============================================================================

-- ============================================================================
-- 1. HARDENING DO PAPEL MASTER NO SERVIDOR
-- ============================================================================

-- Garante que apenas conta com e-mail CONFIRMADO em auth.users receba o seed Master
insert into public.platform_admins (user_id, email, role, active, notify_on_login, notes)
select u.id, lower(u.email), 'super_admin', true, true, 'Super administrador da plataforma (servidor-only, e-mail confirmado).'
from auth.users u
where lower(u.email) = 'carlloslluzjr@gmail.com'
  and u.email_confirmed_at is not null
on conflict (user_id) do update
  set active = true,
      email = excluded.email,
      updated_at = now();

-- Endurece funções de verificação: exige user_id = auth.uid(), e-mail confirmado
-- em auth.users e correspondência exata com platform_admins.email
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
    join auth.users u on u.id = pa.user_id
    where pa.user_id = (select auth.uid())
      and pa.active = true
      and pa.role = 'super_admin'
      and u.email_confirmed_at is not null
      and lower(u.email) = lower(pa.email)
      and (u.banned_until is null or u.banned_until <= now())
  );
$$;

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
    join auth.users u on u.id = pa.user_id
    where pa.user_id = (select auth.uid())
      and pa.active = true
      and pa.role in ('super_admin', 'support_agent')
      and u.email_confirmed_at is not null
      and lower(u.email) = lower(pa.email)
      and (u.banned_until is null or u.banned_until <= now())
  );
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
    join auth.users u on u.id = pa.user_id
    where pa.user_id = (select auth.uid())
      and pa.active = true
      and pa.role = 'support_agent'
      and u.email_confirmed_at is not null
      and lower(u.email) = lower(pa.email)
      and (u.banned_until is null or u.banned_until <= now())
  ) and coalesce((select auth.jwt()->>'aal'), 'aal1') = 'aal2';
$$;

-- Parâmetros de expiração curta Master e retenção LGPD (12 meses) em platform_settings
alter table public.platform_settings
  add column if not exists master_session_max_minutes integer not null default 120
    check (master_session_max_minutes between 15 and 480),
  add column if not exists ai_conversation_retention_days integer not null default 365
    check (ai_conversation_retention_days between 30 and 1825);

update public.platform_settings
set access_log_retention_days = greatest(access_log_retention_days, 365),
    support_retention_days = greatest(support_retention_days, 365),
    updated_at = now()
where id = 1;

-- Atualiza RPC get_my_platform_admin_status() para verificar e-mail confirmado
-- e janela de expiração curta da sessão Master
create or replace function public.get_my_platform_admin_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_jwt jsonb := coalesce((select auth.jwt()), '{}'::jsonb);
  v_aal text := coalesce(v_jwt->>'aal', 'aal1');
  v_iat bigint := coalesce(nullif(v_jwt->>'iat', '')::bigint, 0);
  v_row public.platform_admins%rowtype;
  v_email_confirmed boolean := false;
  v_totp_count integer := 0;
  v_max_min integer := 120;
  v_session_age_sec bigint := 0;
  v_session_expired boolean := false;
begin
  if v_uid is null then
    return jsonb_build_object(
      'is_super_admin', false,
      'is_support_agent', false,
      'is_platform_staff', false,
      'role', null,
      'aal', 'none',
      'mfa_verified', false,
      'has_totp_factor', false,
      'email_confirmed', false,
      'session_expired', false
    );
  end if;

  select pa.*
  into v_row
  from public.platform_admins pa
  join auth.users u on u.id = pa.user_id
  where pa.user_id = v_uid
    and pa.active = true
    and pa.role in ('super_admin', 'support_agent')
    and u.email_confirmed_at is not null
    and lower(u.email) = lower(pa.email)
    and (u.banned_until is null or u.banned_until <= now())
  limit 1;

  if not found then
    return jsonb_build_object(
      'is_super_admin', false,
      'is_support_agent', false,
      'is_platform_staff', false,
      'role', null,
      'aal', v_aal,
      'mfa_verified', false,
      'has_totp_factor', false,
      'email_confirmed', false,
      'session_expired', false
    );
  end if;

  v_email_confirmed := true;

  select coalesce(master_session_max_minutes, 120)
  into v_max_min
  from public.platform_settings
  where id = 1;

  if v_iat > 0 then
    v_session_age_sec := greatest(0, extract(epoch from now())::bigint - v_iat);
    v_session_expired := (v_session_age_sec > (v_max_min * 60));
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
    'mfa_verified', (v_aal = 'aal2' and not v_session_expired),
    'session_expired', v_session_expired,
    'session_max_minutes', v_max_min,
    'email_confirmed', v_email_confirmed,
    'has_totp_factor', (v_totp_count > 0),
    'notify_on_login', v_row.notify_on_login,
    'ip_restricted', (cardinality(v_row.allowed_ips) > 0),
    'allowed_ips', case when v_aal = 'aal2' and v_row.role = 'super_admin' then to_jsonb(v_row.allowed_ips) else '[]'::jsonb end
  );
end;
$$;

revoke all on function public.is_platform_super_admin() from public, anon;
revoke all on function public.is_platform_staff() from public, anon;
revoke all on function public.is_platform_support_agent_aal2() from public, anon;
revoke all on function public.get_my_platform_admin_status() from public, anon;
grant execute on function public.is_platform_super_admin() to authenticated;
grant execute on function public.is_platform_staff() to authenticated;
grant execute on function public.is_platform_support_agent_aal2() to authenticated;
grant execute on function public.get_my_platform_admin_status() to authenticated;

-- ============================================================================
-- 2. EVOLUÇÃO DE RECLAMAÇÕES, DÚVIDAS E SUPORTE (REAPROVEITA support_tickets)
-- ============================================================================

alter table public.support_tickets
  add column if not exists ticket_type text not null default 'chamado'
    check (ticket_type in ('chamado', 'reclamacao', 'duvida', 'sugestao')),
  add column if not exists owner_kind text not null default 'human'
    check (owner_kind in ('ai', 'human')),
  add column if not exists sentiment text not null default 'neutral'
    check (sentiment in ('positive', 'neutral', 'dissatisfied', 'churn_risk')),
  add column if not exists churn_risk boolean not null default false,
  add column if not exists churn_reason text check (churn_reason is null or length(churn_reason) <= 300),
  add column if not exists resolved_by_ai boolean not null default false,
  add column if not exists ai_conversation_id uuid;

create index if not exists idx_support_tickets_type_status
  on public.support_tickets(ticket_type, status, created_at desc);
create index if not exists idx_support_tickets_churn_risk
  on public.support_tickets(churn_risk, created_at desc) where churn_risk = true;

alter table public.support_ticket_messages
  drop constraint if exists support_ticket_messages_sender_kind_check;

alter table public.support_ticket_messages
  add constraint support_ticket_messages_sender_kind_check
  check (sender_kind in ('customer', 'staff', 'ai', 'system'));

-- ============================================================================
-- 3. ATENDENTE DE IA DA PLATAFORMA (PROVEDORES, COFRE, INSTRUÇÕES, CONVERSAS)
-- ============================================================================

-- 3.1 Metadados seguros dos provedores de IA da plataforma (SEM chaves de API)
create table if not exists public.platform_ai_provider_configs (
  id uuid primary key default gen_random_uuid(),
  provider text not null unique
    check (provider in ('gemini', 'openai', 'anthropic', 'openai_compatible')),
  display_name text not null check (length(trim(display_name)) between 2 and 120),
  status text not null default 'disconnected'
    check (status in ('disconnected', 'connected', 'error')),
  is_active boolean not null default false,
  api_key_last4 text check (api_key_last4 is null or length(api_key_last4) <= 10),
  custom_base_url text check (custom_base_url is null or (length(trim(custom_base_url)) between 8 and 300 and custom_base_url ~* '^https://')),
  selected_model text check (selected_model is null or length(trim(selected_model)) between 1 and 140),
  available_models_json jsonb not null default '[]'::jsonb check (jsonb_typeof(available_models_json) = 'array'),
  last_validated_at timestamptz,
  last_error text check (last_error is null or length(last_error) <= 400),
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_platform_ai_one_active_provider
  on public.platform_ai_provider_configs (is_active)
  where is_active = true;

drop trigger if exists platform_ai_provider_configs_touch_updated_at on public.platform_ai_provider_configs;
create trigger platform_ai_provider_configs_touch_updated_at
  before update on public.platform_ai_provider_configs
  for each row execute function public.touch_updated_at();

insert into public.platform_ai_provider_configs (provider, display_name, status, is_active) values
  ('gemini', 'Google Gemini (API oficial)', 'disconnected', true),
  ('openai', 'OpenAI (API oficial)', 'disconnected', false),
  ('anthropic', 'Anthropic Claude (API oficial)', 'disconnected', false),
  ('openai_compatible', 'Provedor OpenAI-compatível / Modelo próprio', 'disconnected', false)
on conflict (provider) do nothing;

-- 3.2 Cofre AES-256-GCM exclusivo do servidor (ZERO leitura pelo navegador/authenticated/anon)
create table if not exists public.platform_ai_provider_secrets (
  provider text primary key references public.platform_ai_provider_configs(provider) on delete cascade,
  ciphertext_b64 text not null,
  iv_b64 text not null,
  key_fingerprint_sha256 text not null,
  rotated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists platform_ai_provider_secrets_touch_updated_at on public.platform_ai_provider_secrets;
create trigger platform_ai_provider_secrets_touch_updated_at
  before update on public.platform_ai_provider_secrets
  for each row execute function public.touch_updated_at();

alter table public.platform_ai_provider_secrets enable row level security;
revoke all on public.platform_ai_provider_secrets from public, anon, authenticated;

-- 3.3 Configuração geral do Atendente de IA (singleton editável só por super_admin)
create table if not exists public.platform_ai_attendant_config (
  id integer primary key default 1 check (id = 1),
  enabled boolean not null default false,
  enabled_plans text[] not null default array['corretor', 'empresas', 'master']::text[],
  operation_mode text not null default 'suggest_only'
    check (operation_mode in ('suggest_only', 'auto_with_review', 'auto_allowed_categories')),
  allowed_auto_categories text[] not null default array['primeiros-passos', 'simulador', 'unidades-mapa']::text[],
  channels_json jsonb not null default '{"in_app_chat":true,"tickets":true,"public_help":true}'::jsonb
    check (jsonb_typeof(channels_json) = 'object'),
  assistant_name text not null default 'Assistente CalcuLar' check (length(trim(assistant_name)) between 2 and 80),
  tone text not null default 'profissional, cordial e objetivo' check (length(trim(tone)) between 2 and 160),
  language text not null default 'pt-BR' check (language in ('pt-BR', 'en', 'es')),
  greeting_message text not null default 'Olá! Sou o assistente virtual com inteligência artificial do CalcuLar. Posso ajudar com dúvidas sobre o uso do sistema ou chamar um atendente humano a qualquer momento.',
  signature text not null default 'Atendente Virtual CalcuLar',
  business_hours_json jsonb not null default '{"mode":"24h","tz":"America/Sao_Paulo","days":[0,1,2,3,4,5,6],"start":"00:00","end":"23:59"}'::jsonb
    check (jsonb_typeof(business_hours_json) = 'object'),
  out_of_hours_message text not null default 'Nosso atendimento humano funciona de segunda a sexta, das 08h às 18h (Brasília). Registre sua dúvida ou chamado que responderemos assim que retornarmos.',
  custom_instructions text not null default 'Explique o passo a passo de forma clara, cite o nome do módulo e do artigo da Central de Ajuda utilizado e seja conciso.',
  max_exchanges_before_escalate integer not null default 4 check (max_exchanges_before_escalate between 1 and 20),
  max_messages_per_user_day integer not null default 30 check (max_messages_per_user_day between 1 and 500),
  max_messages_per_org_day integer not null default 150 check (max_messages_per_org_day between 1 and 5000),
  max_input_chars integer not null default 1500 check (max_input_chars between 100 and 4000),
  monthly_budget_usd numeric(10, 2) not null default 20.00 check (monthly_budget_usd >= 0),
  budget_alert_pct integer not null default 80 check (budget_alert_pct between 10 and 100),
  budget_hard_stop boolean not null default true,
  escalation_email text not null default 'carlloslluzjr@gmail.com',
  consent_notice text not null default 'Atendente virtual com inteligência artificial: enviamos apenas sua pergunta e trechos da Central de Ajuda ao provedor de IA, nunca dados de clientes finais, financeiro, leads ou contratos. Você pode falar com um humano a qualquer momento.',
  current_version integer not null default 1 check (current_version >= 1),
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists platform_ai_attendant_config_touch_updated_at on public.platform_ai_attendant_config;
create trigger platform_ai_attendant_config_touch_updated_at
  before update on public.platform_ai_attendant_config
  for each row execute function public.touch_updated_at();

insert into public.platform_ai_attendant_config (id) values (1) on conflict (id) do nothing;

-- 3.4 Versões das instruções do Atendente de IA (rollback seguro)
create table if not exists public.platform_ai_prompt_versions (
  id uuid primary key default gen_random_uuid(),
  version integer not null unique,
  assistant_name text not null,
  tone text not null,
  language text not null default 'pt-BR',
  greeting_message text not null,
  signature text not null,
  out_of_hours_message text not null,
  custom_instructions text not null,
  business_hours_json jsonb not null default '{}'::jsonb,
  change_note text,
  published_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

insert into public.platform_ai_prompt_versions (
  version, assistant_name, tone, language, greeting_message, signature, out_of_hours_message, custom_instructions, business_hours_json, change_note
)
select
  1, assistant_name, tone, language, greeting_message, signature, out_of_hours_message, custom_instructions, business_hours_json, 'Versão inicial publicada pelo sistema.'
from public.platform_ai_attendant_config where id = 1
on conflict (version) do nothing;

-- 3.5 Base de conhecimento complementar da IA (PDF / texto com visibilidade por plano)
create table if not exists public.platform_ai_knowledge_docs (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(trim(title)) between 3 and 180),
  category text not null default 'geral',
  source_type text not null default 'text' check (source_type in ('text', 'pdf_extracted')),
  file_name text,
  size_bytes bigint not null default 0 check (size_bytes >= 0 and size_bytes <= 10485760),
  content_text text not null check (length(trim(content_text)) between 10 and 120000),
  visible_plans text[] not null default array['corretor', 'empresas', 'master']::text[],
  is_public boolean not null default false,
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_platform_ai_kb_active_plans
  on public.platform_ai_knowledge_docs using gin(visible_plans) where active = true;

drop trigger if exists platform_ai_knowledge_docs_touch_updated_at on public.platform_ai_knowledge_docs;
create trigger platform_ai_knowledge_docs_touch_updated_at
  before update on public.platform_ai_knowledge_docs
  for each row execute function public.touch_updated_at();

-- 3.6 Conversas e mensagens do Atendente de IA (retenção LGPD 12 meses)
create table if not exists public.platform_ai_conversations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  user_email text,
  user_name text,
  plan_code text not null default 'corretor' check (plan_code in ('corretor', 'empresas', 'master', 'public')),
  channel text not null default 'in_app_chat' check (channel in ('in_app_chat', 'ticket', 'public_help', 'simulator')),
  module_key text,
  consent_accepted_at timestamptz,
  status text not null default 'active'
    check (status in ('active', 'awaiting_approval', 'escalated', 'resolved_by_ai', 'resolved_by_human', 'closed')),
  escalation_reason text,
  escalated_ticket_id uuid references public.support_tickets(id) on delete set null,
  exchange_count integer not null default 0 check (exchange_count >= 0),
  satisfaction_score integer check (satisfaction_score is null or satisfaction_score between 1 and 5),
  satisfaction_comment text check (satisfaction_comment is null or length(satisfaction_comment) <= 500),
  retention_expires_at timestamptz not null default (now() + interval '365 days'),
  anonymized_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_ai_conv_org_created on public.platform_ai_conversations(organization_id, created_at desc);
create index if not exists idx_ai_conv_user_created on public.platform_ai_conversations(user_id, created_at desc);
create index if not exists idx_ai_conv_status_created on public.platform_ai_conversations(status, created_at desc);
create index if not exists idx_ai_conv_plan_created on public.platform_ai_conversations(plan_code, created_at desc);
create index if not exists idx_ai_conv_retention on public.platform_ai_conversations(retention_expires_at) where anonymized_at is null;

drop trigger if exists platform_ai_conversations_touch_updated_at on public.platform_ai_conversations;
create trigger platform_ai_conversations_touch_updated_at
  before update on public.platform_ai_conversations
  for each row execute function public.touch_updated_at();

create table if not exists public.platform_ai_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.platform_ai_conversations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant_draft', 'assistant', 'human_agent', 'system')),
  content text not null check (length(trim(content)) >= 1 and length(content) <= 10000),
  cited_article_ids uuid[] not null default '{}'::uuid[],
  cited_titles text[] not null default '{}'::text[],
  confidence_score numeric(4, 3) check (confidence_score is null or (confidence_score >= 0 and confidence_score <= 1)),
  flagged_injection boolean not null default false,
  flagged_offensive boolean not null default false,
  approval_status text not null default 'auto_sent'
    check (approval_status in ('pending', 'approved', 'edited', 'rejected', 'auto_sent')),
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  quality_rating text check (quality_rating is null or quality_rating in ('good', 'bad')),
  quality_correction text check (quality_correction is null or length(quality_correction) <= 4000),
  provider text,
  model text,
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  estimated_cost_usd numeric(12, 6) not null default 0 check (estimated_cost_usd >= 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_msgs_conv_created on public.platform_ai_messages(conversation_id, created_at asc);
create index if not exists idx_ai_msgs_approval on public.platform_ai_messages(approval_status, created_at desc) where approval_status = 'pending';

-- 3.7 Perguntas que a IA não soube responder (alimentam a Central de Ajuda)
create table if not exists public.platform_ai_unanswered_questions (
  id uuid primary key default gen_random_uuid(),
  question_text text not null check (length(trim(question_text)) between 3 and 500),
  plan_code text not null default 'corretor',
  module_key text,
  occurrences integer not null default 1 check (occurrences >= 1),
  status text not null default 'open' check (status in ('open', 'converted_to_article', 'dismissed')),
  linked_article_id uuid references public.help_articles(id) on delete set null,
  last_asked_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_unanswered_status on public.platform_ai_unanswered_questions(status, occurrences desc, last_asked_at desc);

-- 3.8 Telemetria de uso e custo mensal da IA (sem conteúdo sensível)
create table if not exists public.platform_ai_usage_ledger (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references public.organizations(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  plan_code text not null default 'corretor',
  provider text not null,
  model text not null,
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  estimated_cost_usd numeric(12, 6) not null default 0 check (estimated_cost_usd >= 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_ai_usage_created on public.platform_ai_usage_ledger(created_at desc);
create index if not exists idx_ai_usage_org_day on public.platform_ai_usage_ledger(organization_id, created_at desc);
create index if not exists idx_ai_usage_user_day on public.platform_ai_usage_ledger(user_id, created_at desc);

-- ============================================================================
-- 4. RLS COMPLETO (ISOLAMENTO ESTRITO: CLIENTE NÃO ACESSA ÁREA MASTER)
-- ============================================================================

alter table public.platform_ai_provider_configs enable row level security;
alter table public.platform_ai_attendant_config enable row level security;
alter table public.platform_ai_prompt_versions enable row level security;
alter table public.platform_ai_knowledge_docs enable row level security;
alter table public.platform_ai_conversations enable row level security;
alter table public.platform_ai_messages enable row level security;
alter table public.platform_ai_unanswered_questions enable row level security;
alter table public.platform_ai_usage_ledger enable row level security;

-- Somente super_admin (aal2) lê/administra provedores, configurações, versões, base e uso
drop policy if exists "platform_ai_provider_configs_super_admin" on public.platform_ai_provider_configs;
create policy "platform_ai_provider_configs_super_admin" on public.platform_ai_provider_configs
  for all to authenticated
  using ((select public.is_platform_super_admin_aal2()))
  with check ((select public.is_platform_super_admin_aal2()));

drop policy if exists "platform_ai_attendant_config_super_admin" on public.platform_ai_attendant_config;
create policy "platform_ai_attendant_config_super_admin" on public.platform_ai_attendant_config
  for all to authenticated
  using ((select public.is_platform_super_admin_aal2()))
  with check ((select public.is_platform_super_admin_aal2()));

drop policy if exists "platform_ai_prompt_versions_super_admin" on public.platform_ai_prompt_versions;
create policy "platform_ai_prompt_versions_super_admin" on public.platform_ai_prompt_versions
  for all to authenticated
  using ((select public.is_platform_super_admin_aal2()))
  with check ((select public.is_platform_super_admin_aal2()));

drop policy if exists "platform_ai_knowledge_docs_super_admin" on public.platform_ai_knowledge_docs;
create policy "platform_ai_knowledge_docs_super_admin" on public.platform_ai_knowledge_docs
  for all to authenticated
  using ((select public.is_platform_super_admin_aal2()))
  with check ((select public.is_platform_super_admin_aal2()));

drop policy if exists "platform_ai_unanswered_staff_all" on public.platform_ai_unanswered_questions;
create policy "platform_ai_unanswered_staff_all" on public.platform_ai_unanswered_questions
  for all to authenticated
  using ((select public.is_platform_staff_aal2()))
  with check ((select public.is_platform_staff_aal2()));

drop policy if exists "platform_ai_usage_super_admin" on public.platform_ai_usage_ledger;
create policy "platform_ai_usage_super_admin" on public.platform_ai_usage_ledger
  for select to authenticated
  using ((select public.is_platform_super_admin_aal2()));

-- Conversas e mensagens da IA: cada usuário vê somente a própria conversa; staff aal2 vê todas
drop policy if exists "platform_ai_conversations_self_read" on public.platform_ai_conversations;
create policy "platform_ai_conversations_self_read" on public.platform_ai_conversations
  for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_platform_staff_aal2()));

drop policy if exists "platform_ai_messages_self_read" on public.platform_ai_messages;
create policy "platform_ai_messages_self_read" on public.platform_ai_messages
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or exists (
      select 1 from public.platform_ai_conversations c
      where c.id = platform_ai_messages.conversation_id
        and c.user_id = (select auth.uid())
        and platform_ai_messages.role <> 'assistant_draft'
    )
  );

-- ============================================================================
-- 5. FUNÇÃO LGPD DE ANONIMIZAÇÃO/EXCLUSÃO DAS CONVERSAS COM IA (12 MESES OU TITULAR)
-- ============================================================================
create or replace function public.anonymize_platform_ai_conversations(p_user_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer := 0;
begin
  if p_user_id is not null then
    update public.platform_ai_conversations
    set user_email = null,
        user_name = 'Titular anonimizado (LGPD)',
        anonymized_at = now(),
        updated_at = now()
    where user_id = p_user_id
      and anonymized_at is null;
    get diagnostics v_count = row_count;

    update public.platform_ai_messages m
    set content = '[Mensagem removida a pedido do titular — LGPD]'
    where m.conversation_id in (select id from public.platform_ai_conversations where user_id = p_user_id)
      and m.role = 'user';
  else
    update public.platform_ai_conversations
    set user_email = null,
        user_name = 'Expirado (LGPD 12m)',
        anonymized_at = now(),
        updated_at = now()
    where anonymized_at is null
      and retention_expires_at <= now();
    get diagnostics v_count = row_count;
  end if;
  return v_count;
end;
$$;

revoke all on function public.anonymize_platform_ai_conversations(uuid) from public, anon, authenticated;
