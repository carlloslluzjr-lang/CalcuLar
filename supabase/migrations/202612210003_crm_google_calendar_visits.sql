-- ============================================================================
-- CalcuLar CRM — Integração Google Agenda (Fases 2, 3 e 4)
-- Conexão OAuth 2.0 por usuário (tokens cifrados servidor-only), Visitas
-- estruturadas vinculadas ao Funil/Atividades, Sincronização em 2 vias
-- (Push Watch + syncToken + proteção anti-laço) e Lembretes WhatsApp opcionais.
-- ============================================================================
-- SEGURANÇA:
-- 1) Tokens OAuth (access_token e refresh_token) e code_verifier PKCE ficam
--    EXCLUSIVAMENTE em tabelas servidor-only com REVOKE ALL para public/anon/authenticated.
-- 2) Nenhuma tabela existente é substituída ou apagada; estende crm_lead_activities.
-- 3) RLS multiempresa e por papel: cada corretor acessa apenas a própria conta
--    Google e as próprias visitas; gestores/admins visualizam a agenda da equipe.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Conexão Google Agenda por usuário dentro da empresa (metadados seguros)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_google_calendar_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  google_account_email text,
  google_account_sub text,
  calendar_id text not null default 'primary',
  calendar_summary text not null default 'Agenda principal',
  calendar_mode text not null default 'primary' check (calendar_mode in ('primary', 'app_calendar', 'custom')),
  timezone text not null default 'America/Sao_Paulo',
  granted_scopes text[] not null default '{}',
  two_way_enabled boolean not null default true,
  status text not null default 'disconnected' check (status in ('disconnected', 'connected', 'attention', 'expired', 'revoked', 'error')),
  token_expires_at timestamptz,
  last_synced_at timestamptz,
  last_error text,
  connected_at timestamptz,
  disconnected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, user_id)
);

create index if not exists crm_gcal_conn_org_status_idx
  on public.crm_google_calendar_connections(organization_id, status);
create index if not exists crm_gcal_conn_user_idx
  on public.crm_google_calendar_connections(user_id, status);

-- ----------------------------------------------------------------------------
-- 2. Cofre Servidor-Only de Tokens OAuth Google (AES-256-GCM, ZERO acesso browser)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_google_calendar_secrets (
  connection_id uuid primary key references public.crm_google_calendar_connections(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  encrypted_access_token text not null,
  encrypted_refresh_token text,
  encryption_iv text not null,
  refresh_encryption_iv text,
  token_expires_at timestamptz,
  rotated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.crm_google_calendar_secrets enable row level security;
revoke all on public.crm_google_calendar_secrets from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Estados OAuth 2.0 + PKCE temporários (anti-CSRF, servidor-only, TTL 10m)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_google_oauth_states (
  state_hash text primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  code_verifier_enc text not null,
  encryption_iv text not null,
  redirect_uri text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists crm_google_oauth_states_exp_idx
  on public.crm_google_oauth_states(expires_at);

alter table public.crm_google_oauth_states enable row level security;
revoke all on public.crm_google_oauth_states from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Visitas Agendadas (vinculadas ao Lead, Empreendimento, Unidade e Atividade)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_visits (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  customer_id uuid not null,
  activity_id uuid references public.crm_lead_activities(id) on delete set null,
  development_id uuid,
  unit_id uuid references public.units(id) on delete set null,
  broker_user_id uuid not null references auth.users(id) on delete restrict,
  broker_label text,
  title text not null check (length(trim(title)) between 2 and 180),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  duration_minutes integer not null default 60 check (duration_minutes between 10 and 480),
  timezone text not null default 'America/Sao_Paulo',
  location text,
  notes text,
  invite_client boolean not null default false,
  client_email_invited text,
  client_rsvp_status text check (client_rsvp_status is null or client_rsvp_status in ('needsAction', 'accepted', 'tentative', 'declined')),
  reminders_json jsonb not null default '[{"method":"popup","minutes":1440},{"method":"popup","minutes":60}]'::jsonb,
  whatsapp_reminder_enabled boolean not null default false,
  whatsapp_reminder_sent_at timestamptz,
  status text not null default 'scheduled' check (status in ('scheduled', 'rescheduled', 'completed', 'canceled', 'no_show')),
  cancel_reason text,
  completed_at timestamptz,
  canceled_at timestamptz,
  idempotency_key text,
  google_connection_id uuid references public.crm_google_calendar_connections(id) on delete set null,
  google_calendar_id text,
  google_event_id text,
  google_event_link text,
  google_etag text,
  sync_status text not null default 'not_connected' check (sync_status in ('not_connected', 'pending', 'synced', 'error', 'canceled_remote')),
  sync_retry_count integer not null default 0 check (sync_retry_count >= 0),
  next_retry_at timestamptz,
  last_sync_error text,
  last_synced_at timestamptz,
  last_pushed_hash text,
  last_pushed_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (extract(epoch from (ends_at - starts_at)) between 600 and 28800),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete cascade,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists crm_visits_org_start_idx
  on public.crm_visits(organization_id, starts_at desc);
create index if not exists crm_visits_org_broker_start_idx
  on public.crm_visits(organization_id, broker_user_id, starts_at asc);
create index if not exists crm_visits_org_customer_status_idx
  on public.crm_visits(organization_id, customer_id, status);
create index if not exists crm_visits_sync_retry_idx
  on public.crm_visits(organization_id, sync_status, next_retry_at)
  where sync_status in ('pending', 'error');
create unique index if not exists crm_visits_org_idempotency_uidx
  on public.crm_visits(organization_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists crm_visits_google_event_lookup_idx
  on public.crm_visits(google_calendar_id, google_event_id)
  where google_event_id is not null;

-- Estende crm_lead_activities com referência opcional à visita estruturada (sem duplicar tarefas)
alter table public.crm_lead_activities
  add column if not exists visit_id uuid references public.crm_visits(id) on delete set null;

create index if not exists crm_activities_visit_id_idx
  on public.crm_lead_activities(visit_id)
  where visit_id is not null;

-- ----------------------------------------------------------------------------
-- 5. Canais de Notificação Push (events.watch) e syncToken (2 vias, servidor-only)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_google_calendar_watch_channels (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  connection_id uuid not null references public.crm_google_calendar_connections(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  calendar_id text not null,
  channel_id text not null unique,
  resource_id text,
  channel_token_hash text not null,
  sync_token text,
  expires_at timestamptz not null,
  status text not null default 'active' check (status in ('active', 'expired', 'stopped', 'error')),
  last_notification_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists crm_gcal_watch_conn_idx
  on public.crm_google_calendar_watch_channels(connection_id, status, expires_at);

alter table public.crm_google_calendar_watch_channels enable row level security;
revoke all on public.crm_google_calendar_watch_channels from public, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 6. Log Técnico de Sincronização (sem tokens e sem PII sensível)
-- ----------------------------------------------------------------------------
create table if not exists public.crm_google_calendar_sync_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  connection_id uuid references public.crm_google_calendar_connections(id) on delete set null,
  visit_id uuid references public.crm_visits(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  direction text not null check (direction in ('outbound', 'inbound', 'oauth', 'watch', 'reminder')),
  action text not null,
  status text not null check (status in ('success', 'pending', 'skipped_loop', 'error', 'retrying')),
  http_status integer,
  error_code text,
  error_summary text,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists crm_gcal_sync_logs_org_idx
  on public.crm_google_calendar_sync_logs(organization_id, created_at desc);
create index if not exists crm_gcal_sync_logs_visit_idx
  on public.crm_google_calendar_sync_logs(visit_id, created_at desc)
  where visit_id is not null;

-- Triggers touch_updated_at
drop trigger if exists crm_gcal_conn_touch_updated_at on public.crm_google_calendar_connections;
create trigger crm_gcal_conn_touch_updated_at before update on public.crm_google_calendar_connections for each row execute function public.touch_updated_at();
drop trigger if exists crm_gcal_secrets_touch_updated_at on public.crm_google_calendar_secrets;
create trigger crm_gcal_secrets_touch_updated_at before update on public.crm_google_calendar_secrets for each row execute function public.touch_updated_at();
drop trigger if exists crm_visits_touch_updated_at on public.crm_visits;
create trigger crm_visits_touch_updated_at before update on public.crm_visits for each row execute function public.touch_updated_at();
drop trigger if exists crm_gcal_watch_touch_updated_at on public.crm_google_calendar_watch_channels;
create trigger crm_gcal_watch_touch_updated_at before update on public.crm_google_calendar_watch_channels for each row execute function public.touch_updated_at();

-- ----------------------------------------------------------------------------
-- 7. RLS (Isolamento Multiempresa + Corretor vs Gestor)
-- ----------------------------------------------------------------------------
alter table public.crm_google_calendar_connections enable row level security;
alter table public.crm_visits enable row level security;
alter table public.crm_google_calendar_sync_logs enable row level security;

revoke all on public.crm_google_calendar_connections from anon;
revoke all on public.crm_visits from anon;
revoke all on public.crm_google_calendar_sync_logs from anon;

grant select, insert, update, delete on public.crm_google_calendar_connections to authenticated;
grant select, insert, update, delete on public.crm_visits to authenticated;
grant select on public.crm_google_calendar_sync_logs to authenticated;

-- Conexões Google: corretor vê apenas a própria; gestores/admins veem status da equipe (sem tokens!)
drop policy if exists "gcal_conn_select" on public.crm_google_calendar_connections;
create policy "gcal_conn_select"
on public.crm_google_calendar_connections for select
to authenticated
using (
  public.is_org_member(organization_id)
  and (
    user_id = auth.uid()
    or public.has_org_role(organization_id, array['owner', 'admin', 'manager'])
  )
);

drop policy if exists "gcal_conn_write_own" on public.crm_google_calendar_connections;
create policy "gcal_conn_write_own"
on public.crm_google_calendar_connections for all
to authenticated
using (
  public.is_org_member(organization_id)
  and user_id = auth.uid()
)
with check (
  public.is_org_member(organization_id)
  and user_id = auth.uid()
);

-- Visitas: gestores/admins/viewers veem toda a empresa; corretor vê apenas suas próprias visitas
drop policy if exists "crm_visits_select" on public.crm_visits;
create policy "crm_visits_select"
on public.crm_visits for select
to authenticated
using (
  public.is_org_member(organization_id)
  and (
    public.has_org_role(organization_id, array['owner', 'admin', 'manager', 'viewer'])
    or broker_user_id = auth.uid()
    or created_by = auth.uid()
  )
);

drop policy if exists "crm_visits_insert" on public.crm_visits;
create policy "crm_visits_insert"
on public.crm_visits for insert
to authenticated
with check (
  public.is_org_member(organization_id)
  and (
    public.has_org_role(organization_id, array['owner', 'admin', 'manager'])
    or (public.has_org_role(organization_id, array['broker']) and broker_user_id = auth.uid())
  )
);

drop policy if exists "crm_visits_update" on public.crm_visits;
create policy "crm_visits_update"
on public.crm_visits for update
to authenticated
using (
  public.is_org_member(organization_id)
  and (
    public.has_org_role(organization_id, array['owner', 'admin', 'manager'])
    or (public.has_org_role(organization_id, array['broker']) and (broker_user_id = auth.uid() or created_by = auth.uid()))
  )
)
with check (
  public.is_org_member(organization_id)
  and (
    public.has_org_role(organization_id, array['owner', 'admin', 'manager'])
    or (public.has_org_role(organization_id, array['broker']) and (broker_user_id = auth.uid() or created_by = auth.uid()))
  )
);

drop policy if exists "crm_visits_delete_admin" on public.crm_visits;
create policy "crm_visits_delete_admin"
on public.crm_visits for delete
to authenticated
using (public.has_org_role(organization_id, array['owner', 'admin']));

-- Logs de sincronização: leitura pela equipe de gestão ou próprio usuário
drop policy if exists "gcal_sync_logs_select" on public.crm_google_calendar_sync_logs;
create policy "gcal_sync_logs_select"
on public.crm_google_calendar_sync_logs for select
to authenticated
using (
  public.is_org_member(organization_id)
  and (
    user_id = auth.uid()
    or public.has_org_role(organization_id, array['owner', 'admin', 'manager'])
  )
);
