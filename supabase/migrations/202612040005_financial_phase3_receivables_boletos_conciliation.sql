-- ============================================================================
-- CalcuLar: Módulo Financeiro e Contábil — Fase 3
-- Contas a Receber de Contratos, Boletos Integrados (API + Pix Híbrido + CNAB),
-- Webhooks Idempotentes, Reajuste por Índice (INCC/IPCA/IGP-M) e Conciliação OFX.
-- ============================================================================
-- SEGURANÇA: Nenhuma credencial, chave de API, token OAuth ou certificado mTLS
-- é armazenado nestas tabelas. Apenas referências lógicas (secret_ref) resolvidas
-- exclusivamente no servidor pelas Edge Functions (Secrets / Vault do Supabase).
-- ============================================================================

-- 1. CONFIGURAÇÕES DE INTEGRAÇÃO BANCÁRIA (SEM CREDENCIAIS NO BANCO)
create table if not exists public.bank_integrations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  bank_account_id uuid not null,
  provider text not null
    check (provider in ('bb','inter','itau','asaas','cnab240','cnab400','sandbox_sim')),
  environment text not null default 'sandbox'
    check (environment in ('sandbox','production')),
  secret_ref text not null default 'DEFAULT' check (length(trim(secret_ref)) between 1 and 80),
  webhook_secret_ref text,
  convenio text,
  carteira text,
  variacao text,
  cedente_code text,
  nosso_numero_seq bigint not null default 1 check (nosso_numero_seq >= 1),
  pix_hybrid_enabled boolean not null default true,
  default_fine_pct numeric(6,3) not null default 2.000 check (default_fine_pct between 0 and 20),
  default_interest_month_pct numeric(6,3) not null default 1.000 check (default_interest_month_pct between 0 and 15),
  default_instructions text,
  active boolean not null default true,
  last_synced_at timestamptz,
  last_error text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete cascade
);

create index if not exists bank_integrations_org_account_idx
  on public.bank_integrations(organization_id, bank_account_id, active);

drop trigger if exists bank_integrations_touch on public.bank_integrations;
create trigger bank_integrations_touch
  before update on public.bank_integrations
  for each row execute function public.touch_updated_at();

-- 2. BOLETOS EMITIDOS (TRADICIONAL + PIX HÍBRIDO + CNAB)
create table if not exists public.boletos (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  receivable_id uuid not null,
  bank_account_id uuid not null,
  bank_integration_id uuid,
  customer_id uuid,
  development_id uuid,
  unit_id uuid,
  cost_center_id uuid,
  provider text not null
    check (provider in ('bb','inter','itau','asaas','cnab240','cnab400','sandbox_sim')),
  environment text not null default 'sandbox' check (environment in ('sandbox','production')),
  external_id text,
  nosso_numero text not null,
  seu_numero text,
  digitable_line text,
  barcode text,
  pix_emv text,
  pdf_url text,
  payer_name text not null check (length(trim(payer_name)) between 2 and 160),
  payer_document text,
  payer_email text,
  payer_phone text,
  due_date date not null,
  amount numeric(14,2) not null check (amount > 0),
  fine_pct numeric(6,3) not null default 2.000 check (fine_pct >= 0),
  interest_month_pct numeric(6,3) not null default 1.000 check (interest_month_pct >= 0),
  discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
  discount_until date,
  instructions text,
  status text not null default 'emitido'
    check (status in ('emitido','registrado','pago','vencido','baixado','cancelado','rejeitado')),
  paid_at date,
  paid_amount numeric(14,2) check (paid_amount is null or paid_amount >= 0),
  fee_amount numeric(14,2) not null default 0 check (fee_amount >= 0),
  retry_count integer not null default 0,
  error_message text,
  last_synced_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, receivable_id) references public.accounts_receivable(organization_id, id) on delete restrict,
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete restrict,
  foreign key (organization_id, bank_integration_id) references public.bank_integrations(organization_id, id) on delete set null,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete set null,
  foreign key (organization_id, cost_center_id) references public.cost_centers(organization_id, id) on delete restrict
);

create index if not exists boletos_org_status_due_idx
  on public.boletos(organization_id, status, due_date asc);
create index if not exists boletos_org_receivable_idx
  on public.boletos(organization_id, receivable_id);
create index if not exists boletos_org_external_idx
  on public.boletos(organization_id, provider, external_id)
  where external_id is not null;
create index if not exists boletos_org_nosso_num_idx
  on public.boletos(organization_id, bank_account_id, nosso_numero);

drop trigger if exists boletos_touch on public.boletos;
create trigger boletos_touch
  before update on public.boletos
  for each row execute function public.touch_updated_at();

-- Impede exclusão física de boletos pagos ou registrados
create or replace function public.guard_boletos_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status in ('registrado','pago') then
    raise exception 'Boletos registrados ou pagos não podem ser excluídos. Utilize Baixar ou Cancelar.';
  end if;
  return old;
end;
$$;

drop trigger if exists boletos_guard_delete on public.boletos;
create trigger boletos_guard_delete
  before delete on public.boletos
  for each row execute function public.guard_boletos_delete();

-- 3. LOG DE EVENTOS E WEBHOOKS DE BOLETOS (IDEMPOTENTE, SEM DADOS SENSÍVEIS)
create table if not exists public.boleto_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  boleto_id uuid,
  provider text not null,
  event_type text not null
    check (event_type in ('issue','register','query','paid','overdue','writeoff','cancel','rejected','webhook','cnab_remessa','cnab_retorno','error','retry')),
  idempotency_key text not null,
  http_status integer,
  summary text not null,
  payload_sanitized jsonb not null default '{}'::jsonb,
  processed_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, idempotency_key),
  foreign key (organization_id, boleto_id) references public.boletos(organization_id, id) on delete set null
);

create index if not exists boleto_events_org_created_idx
  on public.boleto_events(organization_id, created_at desc);
create index if not exists boleto_events_org_boleto_idx
  on public.boleto_events(organization_id, boleto_id, created_at desc);

-- 4. ARQUIVOS CNAB 240 / 400 (REMESSAS E RETORNOS)
create table if not exists public.cnab_files (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  bank_account_id uuid not null,
  direction text not null check (direction in ('remessa','retorno')),
  layout text not null check (layout in ('CNAB240','CNAB400')),
  sequence_number integer not null default 1 check (sequence_number >= 1),
  filename text not null,
  records_count integer not null default 0,
  paid_count integer not null default 0,
  rejected_count integer not null default 0,
  total_amount numeric(14,2) not null default 0,
  status text not null default 'processado' check (status in ('gerado','processado','erro')),
  summary jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete cascade
);

create index if not exists cnab_files_org_created_idx
  on public.cnab_files(organization_id, created_at desc);

-- 5. HISTÓRICO AUDITÁVEL DE REAJUSTE DE PARCELAS POR ÍNDICE (INCC, IPCA, IGP-M)
create table if not exists public.receivable_index_adjustments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  receivable_id uuid not null,
  contract_id uuid,
  index_name text not null check (index_name in ('INCC','IPCA','IGPM','TR','CUSTOM')),
  reference_period text not null,
  rate_pct numeric(10,6) not null check (rate_pct > -50 and rate_pct < 200),
  previous_amount numeric(14,2) not null check (previous_amount > 0),
  new_amount numeric(14,2) not null check (new_amount > 0),
  rule_notes text,
  applied_by uuid references auth.users(id) on delete set null,
  applied_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, receivable_id) references public.accounts_receivable(organization_id, id) on delete cascade,
  foreign key (organization_id, contract_id) references public.unit_contracts(organization_id, id) on delete set null
);

create index if not exists recv_idx_adj_org_recv_idx
  on public.receivable_index_adjustments(organization_id, receivable_id, applied_at desc);

-- 6. EXTRATOS E CONCILIAÇÃO BANCÁRIA (OFX / CSV)
create table if not exists public.bank_statements (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  bank_account_id uuid not null,
  source_format text not null default 'OFX' check (source_format in ('OFX','CSV')),
  filename text not null,
  period_start date,
  period_end date,
  ledger_balance numeric(14,2),
  lines_count integer not null default 0,
  matched_count integer not null default 0,
  divergent_count integer not null default 0,
  imported_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete cascade
);

create table if not exists public.bank_statement_lines (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  statement_id uuid not null,
  bank_account_id uuid not null,
  fitid text,
  posted_date date not null,
  trn_type text not null check (trn_type in ('CREDIT','DEBIT')),
  amount numeric(14,2) not null check (amount >= 0),
  memo text,
  match_status text not null default 'pendente'
    check (match_status in ('pendente','conciliado','divergente','ignorado')),
  matched_entity_type text check (matched_entity_type is null or matched_entity_type in ('payable_payments','accounts_receivable','boletos')),
  matched_entity_id uuid,
  divergence_reason text,
  reconciled_at timestamptz,
  reconciled_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, statement_id) references public.bank_statements(organization_id, id) on delete cascade,
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete cascade
);

create index if not exists bank_stmt_lines_org_stmt_idx
  on public.bank_statement_lines(organization_id, statement_id, posted_date desc);

-- 7. RPCs TRANSACIONAIS DA FASE 3

-- 7.1 Processamento IDEMPOTENTE de baixa/atualização de boleto (Webhook ou Retorno CNAB)
create or replace function public.process_boleto_webhook_event(
  p_organization_id uuid,
  p_boleto_id uuid,
  p_provider text,
  p_event_type text,
  p_idempotency_key text,
  p_paid_date date default null,
  p_paid_amount numeric default null,
  p_fee_amount numeric default 0,
  p_summary text default 'Evento bancário recebido',
  p_payload_sanitized jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_bol public.boletos%rowtype;
  v_ar public.accounts_receivable%rowtype;
  v_event_id uuid;
  v_paid_amt numeric(14,2);
  v_new_rec_total numeric(14,2);
  v_new_ar_status text;
begin
  if auth.uid() is not null and not public.has_financial_access(p_organization_id) then
    raise exception 'Sem permissão financeira nesta empresa';
  end if;

  -- Trava de idempotência: se o mesmo idempotency_key já foi processado, retorna sem duplicar baixa!
  insert into public.boleto_events (
    organization_id, boleto_id, provider, event_type, idempotency_key,
    http_status, summary, payload_sanitized, created_by
  ) values (
    p_organization_id, p_boleto_id, p_provider, p_event_type, p_idempotency_key,
    200, coalesce(p_summary, 'Evento bancário'), coalesce(p_payload_sanitized, '{}'::jsonb), auth.uid()
  )
  on conflict (organization_id, idempotency_key) do nothing
  returning id into v_event_id;

  if v_event_id is null then
    return jsonb_build_object('ok', true, 'already_processed', true, 'idempotency_key', p_idempotency_key);
  end if;

  select * into v_bol
  from public.boletos
  where id = p_boleto_id and organization_id = p_organization_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Boleto não encontrado', 'event_id', v_event_id);
  end if;

  if p_event_type = 'paid' then
    -- Proteção dupla: se boleto já está pago, não soma novamente
    if v_bol.status = 'pago' then
      return jsonb_build_object('ok', true, 'already_paid', true, 'event_id', v_event_id);
    end if;

    v_paid_amt := round(coalesce(p_paid_amount, v_bol.amount), 2);
    update public.boletos
    set
      status = 'pago',
      paid_at = coalesce(p_paid_date, (now() at time zone 'America/Sao_Paulo')::date),
      paid_amount = v_paid_amt,
      fee_amount = round(coalesce(p_fee_amount, 0), 2),
      last_synced_at = now()
    where id = v_bol.id;

    select * into v_ar
    from public.accounts_receivable
    where id = v_bol.receivable_id and organization_id = p_organization_id
    for update;

    if found then
      v_new_rec_total := round(coalesce(v_ar.amount_received, 0) + v_paid_amt, 2);
      v_new_ar_status := case when v_new_rec_total >= v_ar.amount_original then 'recebida' else 'parcialmente_recebida' end;
      update public.accounts_receivable
      set
        amount_received = v_new_rec_total,
        received_at = coalesce(p_paid_date, (now() at time zone 'America/Sao_Paulo')::date),
        status = v_new_ar_status,
        reconciled = true,
        cost_center_id = coalesce(v_ar.cost_center_id, v_bol.cost_center_id),
        updated_at = now()
      where id = v_ar.id;
    end if;

    insert into public.financial_audit_logs (
      organization_id, entity_type, entity_id, action, actor_id, actor_label, after_data, reason
    ) values (
      p_organization_id, 'boletos', v_bol.id, 'pay', auth.uid(),
      coalesce(auth.jwt()->>'email', format('webhook:%s', p_provider)),
      jsonb_build_object(
        'boleto_id', v_bol.id,
        'receivable_id', v_bol.receivable_id,
        'cost_center_id', coalesce(v_ar.cost_center_id, v_bol.cost_center_id),
        'paid_amount', v_paid_amt,
        'paid_at', coalesce(p_paid_date, current_date),
        'idempotency_key', p_idempotency_key
      ),
      p_summary
    );
  elsif p_event_type in ('register','writeoff','cancel','rejected','overdue') then
    update public.boletos
    set
      status = case p_event_type
        when 'register' then 'registrado'
        when 'writeoff' then 'baixado'
        when 'cancel' then 'cancelado'
        when 'rejected' then 'rejeitado'
        when 'overdue' then 'vencido'
        else status
      end,
      error_message = case when p_event_type = 'rejected' then p_summary else error_message end,
      last_synced_at = now()
    where id = v_bol.id;
  end if;

  return jsonb_build_object('ok', true, 'already_processed', false, 'event_id', v_event_id, 'boleto_id', v_bol.id);
end;
$$;

-- 7.2 Reajuste auditável de parcela por índice (INCC, IPCA, IGP-M)
create or replace function public.apply_receivable_index_adjustment(
  p_receivable_id uuid,
  p_index_name text,
  p_reference_period text,
  p_rate_pct numeric,
  p_rule_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ar public.accounts_receivable%rowtype;
  v_prev numeric(14,2);
  v_new numeric(14,2);
  v_adj_id uuid;
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  select * into v_ar from public.accounts_receivable where id = p_receivable_id for update;
  if not found then raise exception 'Parcela não encontrada'; end if;
  if not public.has_financial_access(v_ar.organization_id) then raise exception 'Sem permissão financeira'; end if;
  if v_ar.status in ('recebida','cancelada','renegociada') then
    raise exception 'Somente parcelas em aberto ou vencidas podem ser reajustadas';
  end if;

  v_prev := v_ar.amount_original;
  v_new := round(v_prev * (1 + (p_rate_pct / 100.0)), 2);
  if v_new <= 0 then raise exception 'Novo valor reajustado deve ser maior que zero'; end if;

  update public.accounts_receivable
  set
    amount_original = v_new,
    index_name = p_index_name,
    base_index_date = current_date,
    updated_at = now()
  where id = v_ar.id;

  insert into public.receivable_index_adjustments (
    organization_id, receivable_id, contract_id, index_name, reference_period,
    rate_pct, previous_amount, new_amount, rule_notes, applied_by
  ) values (
    v_ar.organization_id, v_ar.id, v_ar.contract_id, p_index_name, p_reference_period,
    p_rate_pct, v_prev, v_new, nullif(trim(coalesce(p_rule_notes, '')), ''), auth.uid()
  ) returning id into v_adj_id;

  insert into public.financial_audit_logs (
    organization_id, entity_type, entity_id, action, actor_id, actor_label, before_data, after_data, reason
  ) values (
    v_ar.organization_id, 'accounts_receivable', v_ar.id, 'update', auth.uid(),
    coalesce(auth.jwt()->>'email', 'sistema'),
    jsonb_build_object('amount_original', v_prev),
    jsonb_build_object('amount_original', v_new, 'index_name', p_index_name, 'rate_pct', p_rate_pct),
    format('Reajuste %s (%s): %s%%', p_index_name, p_reference_period, p_rate_pct)
  );

  return jsonb_build_object('adjustment_id', v_adj_id, 'previous_amount', v_prev, 'new_amount', v_new);
end;
$$;

-- 7.3 Atualização automática de boletos vencidos (pg_cron)
create or replace function public.refresh_overdue_boletos()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
  v_cnt integer := 0;
begin
  update public.boletos
  set status = 'vencido', updated_at = now()
  where status in ('emitido','registrado')
    and due_date < v_today;

  get diagnostics v_cnt = row_count;
  return v_cnt;
end;
$$;

revoke all on function public.process_boleto_webhook_event(uuid,uuid,text,text,text,date,numeric,numeric,text,jsonb) from public, anon;
revoke all on function public.apply_receivable_index_adjustment(uuid,text,text,numeric,text) from public, anon;
revoke all on function public.refresh_overdue_boletos() from public, anon;
grant execute on function public.process_boleto_webhook_event(uuid,uuid,text,text,text,date,numeric,numeric,text,jsonb) to authenticated;
grant execute on function public.apply_receivable_index_adjustment(uuid,text,text,numeric,text) to authenticated;
grant execute on function public.refresh_overdue_boletos() to authenticated;

do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'calcular_refresh_overdue_boletos';
    perform cron.schedule('calcular_refresh_overdue_boletos', '20 6 * * *', 'select public.refresh_overdue_boletos();');
  end if;
exception when others then
  raise notice 'pg_cron indisponível para boletos (%).', sqlerrm;
end $$;

-- 8. ROW LEVEL SECURITY (ISOLAMENTO MULTIEMPRESA)
alter table public.bank_integrations enable row level security;
alter table public.boletos enable row level security;
alter table public.boleto_events enable row level security;
alter table public.cnab_files enable row level security;
alter table public.receivable_index_adjustments enable row level security;
alter table public.bank_statements enable row level security;
alter table public.bank_statement_lines enable row level security;

revoke all on
  public.bank_integrations, public.boletos, public.boleto_events,
  public.cnab_files, public.receivable_index_adjustments,
  public.bank_statements, public.bank_statement_lines
from anon;

grant select, insert, update, delete on
  public.bank_integrations, public.boletos, public.cnab_files,
  public.receivable_index_adjustments, public.bank_statements, public.bank_statement_lines
to authenticated;
grant select, insert on public.boleto_events to authenticated;

drop policy if exists bank_int_select on public.bank_integrations;
create policy bank_int_select on public.bank_integrations for select to authenticated using (public.has_financial_access(organization_id));
drop policy if exists bank_int_admin_write on public.bank_integrations;
create policy bank_int_admin_write on public.bank_integrations for all to authenticated using (public.has_financial_admin(organization_id)) with check (public.has_financial_admin(organization_id));

drop policy if exists boletos_fin_access on public.boletos;
create policy boletos_fin_access on public.boletos for all to authenticated using (public.has_financial_access(organization_id)) with check (public.has_financial_access(organization_id));

drop policy if exists boleto_events_fin_access on public.boleto_events;
create policy boleto_events_fin_access on public.boleto_events for all to authenticated using (public.has_financial_access(organization_id)) with check (public.has_financial_access(organization_id));

drop policy if exists cnab_files_fin_access on public.cnab_files;
create policy cnab_files_fin_access on public.cnab_files for all to authenticated using (public.has_financial_access(organization_id)) with check (public.has_financial_access(organization_id));

drop policy if exists recv_idx_adj_fin_access on public.receivable_index_adjustments;
create policy recv_idx_adj_fin_access on public.receivable_index_adjustments for all to authenticated using (public.has_financial_access(organization_id)) with check (public.has_financial_access(organization_id));

drop policy if exists bank_stmt_fin_access on public.bank_statements;
create policy bank_stmt_fin_access on public.bank_statements for all to authenticated using (public.has_financial_access(organization_id)) with check (public.has_financial_access(organization_id));

drop policy if exists bank_stmt_lines_fin_access on public.bank_statement_lines;
create policy bank_stmt_lines_fin_access on public.bank_statement_lines for all to authenticated using (public.has_financial_access(organization_id)) with check (public.has_financial_access(organization_id));
