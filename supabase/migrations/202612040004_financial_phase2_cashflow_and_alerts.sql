-- ============================================================================
-- CalcuLar: Módulo Financeiro e Contábil — Fase 2
-- Contas a Vencer, Consolidado Pagar/Receber, Fluxo de Caixa Projetado e
-- Central de Alertas Configuráveis (pg_cron + RLS multiempresa).
-- ============================================================================
-- Nota: cria a estrutura base de public.accounts_receivable (que será
-- diretamente reaproveitada na Fase 3 por Contratos, Boletos e Conciliação,
-- evitando qualquer duplicação de tabelas).
-- ============================================================================

-- 1. CONTAS A RECEBER (BASE CONSOLIDADA — REAPROVEITADA NA FASE 3)
create table if not exists public.accounts_receivable (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  customer_id uuid,
  development_id uuid,
  unit_id uuid,
  contract_id uuid,
  simulation_id uuid,
  chart_account_id uuid,
  cost_center_id uuid,
  bank_account_id uuid,
  origin text not null default 'manual'
    check (origin in ('manual','contrato_entrada','contrato_parcela','contrato_intermediaria','renegociacao','outro')),
  description text not null check (length(trim(description)) between 2 and 240),
  document_number text,
  competence_date date not null default current_date,
  due_date date not null,
  amount_original numeric(14,2) not null check (amount_original > 0),
  amount_received numeric(14,2) not null default 0 check (amount_received >= 0),
  received_at date,
  payment_method text not null default 'boleto'
    check (payment_method in ('boleto','pix','ted_doc','cartao','dinheiro','cheque','outro')),
  status text not null default 'aberta'
    check (status in ('aberta','vencida','parcialmente_recebida','recebida','cancelada','renegociada')),
  installment_number integer not null default 1 check (installment_number >= 1),
  installment_total integer not null default 1 check (installment_total >= 1 and installment_number <= installment_total),
  index_name text default 'none',
  base_index_date date,
  reconciled boolean not null default false,
  notes text,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users(id) on delete set null,
  cancellation_reason text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete set null,
  foreign key (organization_id, contract_id) references public.unit_contracts(organization_id, id) on delete set null,
  foreign key (organization_id, simulation_id) references public.simulations(organization_id, id) on delete set null,
  foreign key (organization_id, chart_account_id) references public.financial_chart_of_accounts(organization_id, id) on delete set null,
  foreign key (organization_id, cost_center_id) references public.cost_centers(organization_id, id) on delete restrict,
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete set null
);

create index if not exists ar_org_due_status_idx
  on public.accounts_receivable(organization_id, due_date asc, status);
create index if not exists ar_org_dev_idx
  on public.accounts_receivable(organization_id, development_id, competence_date);
create index if not exists ar_org_cc_idx
  on public.accounts_receivable(organization_id, cost_center_id, competence_date);
create index if not exists ar_org_contract_idx
  on public.accounts_receivable(organization_id, contract_id)
  where contract_id is not null;

drop trigger if exists ar_touch_updated_at on public.accounts_receivable;
create trigger ar_touch_updated_at
  before update on public.accounts_receivable
  for each row execute function public.touch_updated_at();

-- Protege recebíveis recebidos ou conciliados contra exclusão física
create or replace function public.guard_accounts_receivable_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status in ('recebida','parcialmente_recebida') or old.reconciled = true or old.amount_received > 0 then
    raise exception 'Recebimentos baixados ou conciliados não podem ser excluídos fisicamente. Utilize estorno ou cancelamento com justificativa.';
  end if;
  return old;
end;
$$;

drop trigger if exists ar_guard_delete on public.accounts_receivable;
create trigger ar_guard_delete
  before delete on public.accounts_receivable
  for each row execute function public.guard_accounts_receivable_delete();

-- Atualiza trigger de bloqueio de exclusão de centro de custo para considerar também accounts_receivable
create or replace function public.guard_cost_center_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if exists (select 1 from public.cost_centers c where c.parent_id = old.id) then
    raise exception 'Este centro de custo possui subcentros vinculados. Arquive-o em vez de excluir.';
  end if;
  if exists (select 1 from public.accounts_payable ap where ap.cost_center_id = old.id)
     or exists (select 1 from public.payable_allocations pa where pa.cost_center_id = old.id)
     or exists (select 1 from public.accounts_receivable ar where ar.cost_center_id = old.id) then
    raise exception 'Este centro de custo possui lançamentos financeiros vinculados e não pode ser excluído. Utilize a opção Arquivar.';
  end if;
  return old;
end;
$$;

-- 2. CONFIGURAÇÕES DE ALERTAS FINANCEIROS POR EMPRESA
create table if not exists public.financial_alert_settings (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  enabled boolean not null default true,
  days_before_due integer[] not null default array[7, 3, 1, 0]::integer[],
  notify_overdue boolean not null default true,
  notify_negative_cashflow boolean not null default true,
  negative_cashflow_horizon_days integer not null default 30 check (negative_cashflow_horizon_days between 7 and 180),
  channel_in_app boolean not null default true,
  channel_email boolean not null default false,
  channel_whatsapp boolean not null default false,
  recipient_emails text[] not null default '{}'::text[],
  recipient_whatsapp text,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

drop trigger if exists fin_alert_settings_touch on public.financial_alert_settings;
create trigger fin_alert_settings_touch
  before update on public.financial_alert_settings
  for each row execute function public.touch_updated_at();

-- 3. ALERTAS FINANCEIROS GERADOS (IDEMPOTENTES POR ALERT_KEY)
create table if not exists public.financial_alerts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  alert_key text not null,
  alert_type text not null
    check (alert_type in ('payable_due','payable_overdue','receivable_due','receivable_overdue','negative_cashflow','approval_pending')),
  severity text not null default 'warning' check (severity in ('info','warning','critical')),
  title text not null check (length(trim(title)) between 2 and 200),
  message text not null,
  entity_type text,
  entity_id uuid,
  due_date date,
  amount numeric(14,2),
  status text not null default 'nao_lido' check (status in ('nao_lido','lido','resolvido')),
  read_at timestamptz,
  resolved_at timestamptz,
  resolved_by uuid references auth.users(id) on delete set null,
  dispatched_email_at timestamptz,
  dispatched_whatsapp_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, alert_key)
);

create index if not exists fin_alerts_org_status_idx
  on public.financial_alerts(organization_id, status, severity, created_at desc);

drop trigger if exists fin_alerts_touch on public.financial_alerts;
create trigger fin_alerts_touch
  before update on public.financial_alerts
  for each row execute function public.touch_updated_at();

-- 4. ROTINAS DE ATUALIZAÇÃO DE VENCIDOS (RECEBER) E GERAÇÃO IDEMPOTENTE DE ALERTAS
create or replace function public.refresh_overdue_accounts_receivable()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
  v_cnt integer := 0;
begin
  update public.accounts_receivable
  set status = 'vencida', updated_at = now()
  where status = 'aberta'
    and due_date < v_today;

  get diagnostics v_cnt = row_count;
  return v_cnt;
end;
$$;

create or replace function public.generate_financial_due_alerts(p_organization_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
  v_org record;
  v_ap record;
  v_ar record;
  v_days_list integer[];
  v_max_days integer;
  v_diff integer;
  v_created integer := 0;
  v_key text;
begin
  -- Se chamado autenticado com org específica, exige acesso financeiro
  if p_organization_id is not null and auth.uid() is not null then
    if not public.has_financial_access(p_organization_id) then
      raise exception 'Sem permissão financeira para gerar alertas desta empresa';
    end if;
  end if;

  perform public.refresh_overdue_accounts_payable();
  perform public.refresh_overdue_accounts_receivable();

  for v_org in
    select
      o.id as org_id,
      coalesce(s.enabled, true) as enabled,
      coalesce(s.days_before_due, array[7,3,1,0]::integer[]) as days_before_due,
      coalesce(s.notify_overdue, true) as notify_overdue
    from public.organizations o
    left join public.financial_alert_settings s on s.organization_id = o.id
    where (p_organization_id is null or o.id = p_organization_id)
      and coalesce(s.enabled, true) = true
  loop
    v_days_list := v_org.days_before_due;
    select coalesce(max(x), 7) into v_max_days from unnest(v_days_list) as x;

    -- Contas a pagar vencidas ou próximas do vencimento
    for v_ap in
      select id, description, due_date, round(amount_original - amount_paid, 2) as balance, status
      from public.accounts_payable
      where organization_id = v_org.org_id
        and status in ('aberta','vencida','parcialmente_paga')
        and due_date <= (v_today + v_max_days)
    loop
      v_diff := v_ap.due_date - v_today;
      if v_diff < 0 and v_org.notify_overdue then
        v_key := format('ap_overdue:%s:%s', v_ap.id, v_today);
        insert into public.financial_alerts (
          organization_id, alert_key, alert_type, severity, title, message,
          entity_type, entity_id, due_date, amount
        ) values (
          v_org.org_id, v_key, 'payable_overdue', 'critical',
          format('Conta a pagar vencida (%s dia(s))', abs(v_diff)),
          format('%s — vencida em %s · Saldo: R$ %s', v_ap.description, to_char(v_ap.due_date, 'DD/MM/YYYY'), v_ap.balance),
          'accounts_payable', v_ap.id, v_ap.due_date, v_ap.balance
        )
        on conflict (organization_id, alert_key) do nothing;
        if found then v_created := v_created + 1; end if;
      elsif v_diff >= 0 and (v_diff = any(v_days_list) or v_diff = 0) then
        v_key := format('ap_due:%s:%s', v_ap.id, v_ap.due_date);
        insert into public.financial_alerts (
          organization_id, alert_key, alert_type, severity, title, message,
          entity_type, entity_id, due_date, amount
        ) values (
          v_org.org_id, v_key, 'payable_due',
          case when v_diff = 0 then 'critical' else 'warning' end,
          case when v_diff = 0 then 'Conta a pagar vence HOJE' else format('Conta a pagar vence em %s dia(s)', v_diff) end,
          format('%s — vencimento %s · Saldo: R$ %s', v_ap.description, to_char(v_ap.due_date, 'DD/MM/YYYY'), v_ap.balance),
          'accounts_payable', v_ap.id, v_ap.due_date, v_ap.balance
        )
        on conflict (organization_id, alert_key) do nothing;
        if found then v_created := v_created + 1; end if;
      end if;
    end loop;

    -- Contas a receber vencidas ou próximas do vencimento
    for v_ar in
      select id, description, due_date, round(amount_original - amount_received, 2) as balance, status
      from public.accounts_receivable
      where organization_id = v_org.org_id
        and status in ('aberta','vencida','parcialmente_recebida')
        and due_date <= (v_today + v_max_days)
    loop
      v_diff := v_ar.due_date - v_today;
      if v_diff < 0 and v_org.notify_overdue then
        v_key := format('ar_overdue:%s:%s', v_ar.id, v_today);
        insert into public.financial_alerts (
          organization_id, alert_key, alert_type, severity, title, message,
          entity_type, entity_id, due_date, amount
        ) values (
          v_org.org_id, v_key, 'receivable_overdue', 'warning',
          format('Recebimento em atraso (%s dia(s))', abs(v_diff)),
          format('%s — venceu em %s · Saldo: R$ %s', v_ar.description, to_char(v_ar.due_date, 'DD/MM/YYYY'), v_ar.balance),
          'accounts_receivable', v_ar.id, v_ar.due_date, v_ar.balance
        )
        on conflict (organization_id, alert_key) do nothing;
        if found then v_created := v_created + 1; end if;
      elsif v_diff >= 0 and (v_diff = any(v_days_list) or v_diff = 0) then
        v_key := format('ar_due:%s:%s', v_ar.id, v_ar.due_date);
        insert into public.financial_alerts (
          organization_id, alert_key, alert_type, severity, title, message,
          entity_type, entity_id, due_date, amount
        ) values (
          v_org.org_id, v_key, 'receivable_due', 'info',
          case when v_diff = 0 then 'Recebimento previsto para HOJE' else format('Recebimento previsto em %s dia(s)', v_diff) end,
          format('%s — vencimento %s · Saldo: R$ %s', v_ar.description, to_char(v_ar.due_date, 'DD/MM/YYYY'), v_ar.balance),
          'accounts_receivable', v_ar.id, v_ar.due_date, v_ar.balance
        )
        on conflict (organization_id, alert_key) do nothing;
        if found then v_created := v_created + 1; end if;
      end if;
    end loop;
  end loop;

  return v_created;
end;
$$;

revoke all on function public.refresh_overdue_accounts_receivable() from public, anon;
revoke all on function public.generate_financial_due_alerts(uuid) from public, anon;
grant execute on function public.refresh_overdue_accounts_receivable() to authenticated;
grant execute on function public.generate_financial_due_alerts(uuid) to authenticated;

-- Agendamento pg_cron diário às 07:00 UTC (04:00 Brasília)
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid)
    from cron.job
    where jobname = 'calcular_generate_financial_due_alerts';

    perform cron.schedule(
      'calcular_generate_financial_due_alerts',
      '0 7 * * *',
      'select public.generate_financial_due_alerts(null);'
    );
  end if;
exception when others then
  raise notice 'pg_cron indisponível para alertas financeiros (%).', sqlerrm;
end $$;

-- 5. ROW LEVEL SECURITY (MULTIEMPRESA)
alter table public.accounts_receivable enable row level security;
alter table public.financial_alert_settings enable row level security;
alter table public.financial_alerts enable row level security;

revoke all on public.accounts_receivable, public.financial_alert_settings, public.financial_alerts from anon;
grant select, insert, update, delete on public.accounts_receivable, public.financial_alert_settings, public.financial_alerts to authenticated;

drop policy if exists ar_fin_access on public.accounts_receivable;
create policy ar_fin_access on public.accounts_receivable
  for all to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));

drop policy if exists fin_alert_settings_select on public.financial_alert_settings;
create policy fin_alert_settings_select on public.financial_alert_settings
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists fin_alert_settings_admin_write on public.financial_alert_settings;
create policy fin_alert_settings_admin_write on public.financial_alert_settings
  for all to authenticated
  using (public.has_financial_admin(organization_id))
  with check (public.has_financial_admin(organization_id));

drop policy if exists fin_alerts_fin_access on public.financial_alerts;
create policy fin_alerts_fin_access on public.financial_alerts
  for all to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));
