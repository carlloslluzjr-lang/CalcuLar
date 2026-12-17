-- ============================================================================
-- CalcuLar: Módulo Financeiro e Contábil — Fase 1
-- Fundação Financeira (Plano de Contas, Centros de Custo, Fornecedores,
-- Contas Bancárias), Contas a Pagar, Rateios, Aprovação, Pagamentos/Estornos,
-- Anexos Privados, Auditoria Imutável, RLS Multiempresa e Rotinas Agendadas.
-- ============================================================================
-- Padrão monetário: numeric(14,2) (arredondamento HALF_UP via ROUND(x, 2)).
-- Nenhuma credencial ou certificado bancário é armazenado nestas tabelas.
-- ============================================================================

-- 1. PAPEL 'financial' E PERMISSÃO FINANCEIRA EXPLÍCITA EM ORGANIZATION_MEMBERS
alter table public.organization_members
  drop constraint if exists organization_members_role_check;

alter table public.organization_members
  add constraint organization_members_role_check
  check (role in ('owner','admin','manager','financial','broker','viewer'));

alter table public.organization_members
  add column if not exists financial_access_override boolean not null default false;

alter table public.organization_invitations
  drop constraint if exists organization_invitations_role_check;

alter table public.organization_invitations
  add constraint organization_invitations_role_check
  check (role in ('manager','financial','broker','viewer'));

-- Atualiza função de convite para suportar o papel 'financial' (somente owner/admin)
create or replace function public.create_org_invitation(
  p_organization_id uuid,
  p_email text,
  p_role text default 'broker'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token uuid;
  v_role text := lower(trim(coalesce(p_role, 'broker')));
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if not public.has_org_role(p_organization_id, array['owner','admin','manager']) then
    raise exception 'Sem permissão para convidar membros';
  end if;
  if v_role not in ('manager','financial','broker','viewer') then
    raise exception 'Papel inválido';
  end if;
  if v_role = 'financial' and not public.has_org_role(p_organization_id, array['owner','admin']) then
    raise exception 'Somente proprietários e administradores podem convidar usuários com papel financeiro';
  end if;

  insert into public.organization_invitations(organization_id, email, role, created_by)
  values (p_organization_id, lower(trim(p_email)), v_role, auth.uid())
  returning token into v_token;

  return v_token;
end;
$$;

-- Atualiza função de alteração de papel para suportar 'financial'
create or replace function public.update_org_member_role(
  p_organization_id uuid,
  p_user_id uuid,
  p_role text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current_role text;
  v_role text := lower(trim(coalesce(p_role, '')));
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if not public.has_org_role(p_organization_id, array['owner','admin']) then
    raise exception 'Sem permissão para alterar papéis';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'Você não pode alterar seu próprio papel';
  end if;
  if v_role not in ('admin','manager','financial','broker','viewer') then
    raise exception 'Papel inválido';
  end if;
  if v_role = 'admin' and not public.has_org_role(p_organization_id, array['owner']) then
    raise exception 'Somente o proprietário pode nomear administradores';
  end if;

  select m.role into v_current_role
  from public.organization_members m
  where m.organization_id = p_organization_id and m.user_id = p_user_id
  for update;

  if not found then raise exception 'Usuário não encontrado nesta empresa'; end if;
  if v_current_role = 'owner' then raise exception 'O papel do proprietário não pode ser alterado'; end if;

  update public.organization_members
  set role = v_role
  where organization_id = p_organization_id and user_id = p_user_id;
end;
$$;

-- Concede ou revoga acesso financeiro explícito para outros papéis (somente owner/admin)
create or replace function public.set_member_financial_access(
  p_organization_id uuid,
  p_user_id uuid,
  p_enabled boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if not public.has_org_role(p_organization_id, array['owner','admin']) then
    raise exception 'Somente proprietários e administradores podem alterar acesso financeiro';
  end if;

  update public.organization_members
  set financial_access_override = coalesce(p_enabled, false)
  where organization_id = p_organization_id and user_id = p_user_id;

  if not found then raise exception 'Usuário não encontrado nesta empresa'; end if;
end;
$$;

-- Helpers de acesso financeiro para RLS
create or replace function public.has_financial_access(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists(
    select 1
    from public.organization_members m
    where m.organization_id = p_org
      and m.user_id = (select auth.uid())
      and (
        m.role in ('owner','admin','financial')
        or m.financial_access_override = true
      )
  );
$$;

create or replace function public.has_financial_admin(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists(
    select 1
    from public.organization_members m
    where m.organization_id = p_org
      and m.user_id = (select auth.uid())
      and m.role in ('owner','admin')
  );
$$;

revoke all on function public.set_member_financial_access(uuid, uuid, boolean) from public, anon;
revoke all on function public.has_financial_access(uuid) from public, anon;
revoke all on function public.has_financial_admin(uuid) from public, anon;
grant execute on function public.set_member_financial_access(uuid, uuid, boolean) to authenticated;
grant execute on function public.has_financial_access(uuid) to authenticated;
grant execute on function public.has_financial_admin(uuid) to authenticated;

-- 2. CONFIGURAÇÕES FINANCEIRAS E FISCAIS BASE EM ORGANIZATIONS E DEVELOPMENTS
alter table public.organizations
  add column if not exists cnpj text,
  add column if not exists legal_name text,
  add column if not exists municipal_registration text,
  add column if not exists tax_regime text not null default 'lucro_presumido'
    check (tax_regime in ('lucro_presumido','lucro_real','simples_nacional','ret_patrimonio_afetacao')),
  add column if not exists payable_approval_required boolean not null default false,
  add column if not exists payable_approval_threshold numeric(14,2) not null default 0
    check (payable_approval_threshold >= 0);

grant update(cnpj, legal_name, municipal_registration, tax_regime, payable_approval_required, payable_approval_threshold)
  on public.organizations to authenticated;

alter table public.developments
  add column if not exists spe_cnpj text,
  add column if not exists spe_legal_name text,
  add column if not exists tax_regime_override text
    check (tax_regime_override is null or tax_regime_override in ('lucro_presumido','lucro_real','simples_nacional','ret_patrimonio_afetacao')),
  add column if not exists real_estate_registration text;

-- 3. PLANO DE CONTAS FINANCEIRO E CONTÁBIL
create table if not exists public.financial_chart_of_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  code text not null check (length(trim(code)) between 1 and 32),
  name text not null check (length(trim(name)) between 2 and 140),
  account_type text not null check (account_type in ('receita','despesa','custo_obra','ativo','passivo','transferencia')),
  parent_id uuid,
  accounting_export_code text,
  dre_group text,
  description text,
  is_system boolean not null default false,
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, code),
  foreign key (organization_id, parent_id) references public.financial_chart_of_accounts(organization_id, id) on delete set null
);

create index if not exists fin_coa_org_type_idx
  on public.financial_chart_of_accounts(organization_id, account_type, code);

drop trigger if exists fin_coa_touch_updated_at on public.financial_chart_of_accounts;
create trigger fin_coa_touch_updated_at
  before update on public.financial_chart_of_accounts
  for each row execute function public.touch_updated_at();

-- 4. CENTROS DE CUSTO HIERÁRQUICOS (COM VÍNCULO OPCIONAL A EMPREENDIMENTOS)
create table if not exists public.cost_centers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  code text not null check (length(trim(code)) between 1 and 32),
  name text not null check (length(trim(name)) between 2 and 140),
  center_type text not null default 'obra'
    check (center_type in ('empresa','empreendimento','obra','etapa','administrativo','comercial_marketing','financeiro','outro')),
  parent_id uuid,
  development_id uuid,
  budget_amount numeric(14,2) not null default 0 check (budget_amount >= 0),
  notes text,
  archived boolean not null default false,
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, code),
  foreign key (organization_id, parent_id) references public.cost_centers(organization_id, id) on delete restrict,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists cost_centers_org_parent_idx
  on public.cost_centers(organization_id, parent_id, code);
create index if not exists cost_centers_org_dev_idx
  on public.cost_centers(organization_id, development_id)
  where development_id is not null;

drop trigger if exists cost_centers_touch_updated_at on public.cost_centers;
create trigger cost_centers_touch_updated_at
  before update on public.cost_centers
  for each row execute function public.touch_updated_at();

-- 5. FORNECEDORES (PF/PJ, CONTATOS, DADOS BANCÁRIOS E PIX)
create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  person_type text not null default 'PJ' check (person_type in ('PJ','PF')),
  name text not null check (length(trim(name)) between 2 and 160),
  trade_name text,
  document text,
  email text,
  phone text,
  contact_name text,
  address text,
  city text,
  state char(2),
  bank_code text,
  bank_name text,
  bank_branch text,
  bank_account text,
  bank_account_type text check (bank_account_type is null or bank_account_type in ('corrente','poupanca','pagamento')),
  pix_key_type text check (pix_key_type is null or pix_key_type in ('cpf_cnpj','email','telefone','aleatoria')),
  pix_key text,
  default_chart_account_id uuid,
  default_cost_center_id uuid,
  notes text,
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, default_chart_account_id) references public.financial_chart_of_accounts(organization_id, id) on delete set null,
  foreign key (organization_id, default_cost_center_id) references public.cost_centers(organization_id, id) on delete set null
);

create index if not exists suppliers_org_name_idx
  on public.suppliers(organization_id, name);
create index if not exists suppliers_org_doc_idx
  on public.suppliers(organization_id, document)
  where document is not null;

drop trigger if exists suppliers_touch_updated_at on public.suppliers;
create trigger suppliers_touch_updated_at
  before update on public.suppliers
  for each row execute function public.touch_updated_at();

-- 6. CONTAS BANCÁRIAS (MATRIZ, SPE OU EMPREENDIMENTO — SEM CREDENCIAIS DE API)
create table if not exists public.bank_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null check (length(trim(name)) between 2 and 140),
  ownership_type text not null default 'matriz' check (ownership_type in ('matriz','spe','empreendimento')),
  owner_document text,
  owner_legal_name text,
  development_id uuid,
  purpose text not null default 'ambos' check (purpose in ('recebimento','pagamento','ambos')),
  bank_code text not null check (length(trim(bank_code)) between 1 and 10),
  bank_name text not null check (length(trim(bank_name)) between 2 and 100),
  branch_number text,
  branch_digit text,
  account_number text,
  account_digit text,
  account_type text not null default 'corrente'
    check (account_type in ('corrente','poupanca','pagamento','escrow_afetacao')),
  pix_key text,
  initial_balance numeric(14,2) not null default 0,
  initial_balance_date date not null default current_date,
  is_default boolean not null default false,
  active boolean not null default true,
  notes text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists bank_accounts_org_active_idx
  on public.bank_accounts(organization_id, active, ownership_type);
create index if not exists bank_accounts_org_dev_idx
  on public.bank_accounts(organization_id, development_id)
  where development_id is not null;

drop trigger if exists bank_accounts_touch_updated_at on public.bank_accounts;
create trigger bank_accounts_touch_updated_at
  before update on public.bank_accounts
  for each row execute function public.touch_updated_at();

-- 7. CONTAS A PAGAR
create table if not exists public.accounts_payable (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  supplier_id uuid,
  chart_account_id uuid,
  cost_center_id uuid,
  development_id uuid,
  bank_account_id uuid,
  description text not null check (length(trim(description)) between 2 and 240),
  document_number text,
  competence_date date not null default current_date,
  due_date date not null,
  amount_original numeric(14,2) not null check (amount_original > 0),
  amount_paid numeric(14,2) not null default 0 check (amount_paid >= 0),
  payment_method text not null default 'boleto'
    check (payment_method in ('boleto','pix','ted_doc','debito_automatico','cartao_corporativo','cheque','dinheiro','outro')),
  status text not null default 'aberta'
    check (status in ('aberta','vencida','parcialmente_paga','paga','cancelada')),
  approval_status text not null default 'nao_requerida'
    check (approval_status in ('nao_requerida','pendente','aprovada','rejeitada')),
  approved_by uuid references auth.users(id) on delete set null,
  approved_at timestamptz,
  approval_notes text,
  is_recurring boolean not null default false,
  recurrence_rule text check (recurrence_rule is null or recurrence_rule in ('mensal','bimestral','trimestral','semestral','anual')),
  recurrence_day integer check (recurrence_day is null or recurrence_day between 1 and 31),
  recurrence_end_date date,
  recurrence_group_id uuid,
  installment_number integer not null default 1 check (installment_number >= 1),
  installment_total integer not null default 1 check (installment_total >= 1 and installment_number <= installment_total),
  installment_group_id uuid,
  has_allocations boolean not null default false,
  reconciled boolean not null default false,
  notes text,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users(id) on delete set null,
  cancellation_reason text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, supplier_id) references public.suppliers(organization_id, id) on delete set null,
  foreign key (organization_id, chart_account_id) references public.financial_chart_of_accounts(organization_id, id) on delete set null,
  foreign key (organization_id, cost_center_id) references public.cost_centers(organization_id, id) on delete restrict,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null,
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete set null
);

create index if not exists ap_org_due_status_idx
  on public.accounts_payable(organization_id, due_date asc, status);
create index if not exists ap_org_status_idx
  on public.accounts_payable(organization_id, status, approval_status);
create index if not exists ap_org_cost_center_idx
  on public.accounts_payable(organization_id, cost_center_id, competence_date);
create index if not exists ap_org_dev_idx
  on public.accounts_payable(organization_id, development_id, competence_date);
create index if not exists ap_org_supplier_idx
  on public.accounts_payable(organization_id, supplier_id);
create index if not exists ap_org_recurrence_idx
  on public.accounts_payable(organization_id, recurrence_group_id)
  where recurrence_group_id is not null;

drop trigger if exists ap_touch_updated_at on public.accounts_payable;
create trigger ap_touch_updated_at
  before update on public.accounts_payable
  for each row execute function public.touch_updated_at();

-- 8. RATEIOS POR CENTRO DE CUSTO / EMPREENDIMENTO (SOMA = 100%)
create table if not exists public.payable_allocations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  payable_id uuid not null,
  cost_center_id uuid not null,
  development_id uuid,
  percentage numeric(7,4) not null check (percentage > 0 and percentage <= 100),
  amount numeric(14,2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, payable_id) references public.accounts_payable(organization_id, id) on delete cascade,
  foreign key (organization_id, cost_center_id) references public.cost_centers(organization_id, id) on delete restrict,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null
);

create index if not exists ap_alloc_org_payable_idx
  on public.payable_allocations(organization_id, payable_id);
create index if not exists ap_alloc_org_cc_idx
  on public.payable_allocations(organization_id, cost_center_id);

-- 9. PAGAMENTOS / BAIXAS DE CONTAS A PAGAR (SEM EXCLUSÃO FÍSICA — SOMENTE ESTORNO)
create table if not exists public.payable_payments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  payable_id uuid not null,
  bank_account_id uuid,
  payment_date date not null default current_date,
  principal_amount numeric(14,2) not null check (principal_amount > 0),
  interest_amount numeric(14,2) not null default 0 check (interest_amount >= 0),
  fine_amount numeric(14,2) not null default 0 check (fine_amount >= 0),
  discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
  total_paid numeric(14,2) not null check (total_paid >= 0),
  payment_method text not null default 'pix'
    check (payment_method in ('boleto','pix','ted_doc','debito_automatico','cartao_corporativo','cheque','dinheiro','outro')),
  notes text,
  reconciled boolean not null default false,
  reversed_at timestamptz,
  reversed_by uuid references auth.users(id) on delete set null,
  reversal_reason text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, payable_id) references public.accounts_payable(organization_id, id) on delete restrict,
  foreign key (organization_id, bank_account_id) references public.bank_accounts(organization_id, id) on delete set null,
  constraint payable_payments_total_check
    check (total_paid = round(greatest(principal_amount + interest_amount + fine_amount - discount_amount, 0), 2))
);

create index if not exists ap_payments_org_payable_idx
  on public.payable_payments(organization_id, payable_id, payment_date desc);
create index if not exists ap_payments_org_date_idx
  on public.payable_payments(organization_id, payment_date desc);

-- 10. ANEXOS PRIVADOS DE CONTAS A PAGAR (NF, BOLETO, COMPROVANTE)
create table if not exists public.payable_attachments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  payable_id uuid not null,
  payment_id uuid,
  attachment_type text not null default 'nota_fiscal'
    check (attachment_type in ('nota_fiscal','boleto','comprovante','contrato','outro')),
  original_filename text not null check (length(trim(original_filename)) between 1 and 255),
  mime_type text not null,
  file_size_bytes bigint not null check (file_size_bytes > 0 and file_size_bytes <= 15728640),
  storage_bucket text not null default 'finance-attachments',
  storage_path text not null unique,
  sha256_hash text,
  uploaded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, payable_id) references public.accounts_payable(organization_id, id) on delete cascade,
  foreign key (organization_id, payment_id) references public.payable_payments(organization_id, id) on delete set null
);

create index if not exists ap_attach_org_payable_idx
  on public.payable_attachments(organization_id, payable_id, created_at desc);

-- 11. TRILHA DE AUDITORIA FINANCEIRA IMUTÁVEL
create table if not exists public.financial_audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  entity_type text not null check (length(trim(entity_type)) between 2 and 60),
  entity_id uuid not null,
  action text not null check (action in ('create','update','approve','reject','pay','reverse','cancel','delete','archive','import','export','config')),
  actor_id uuid references auth.users(id) on delete set null,
  actor_label text,
  before_data jsonb,
  after_data jsonb,
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists fin_audit_org_created_idx
  on public.financial_audit_logs(organization_id, created_at desc);
create index if not exists fin_audit_org_entity_idx
  on public.financial_audit_logs(organization_id, entity_type, entity_id, created_at desc);

-- Impede qualquer alteração ou exclusão na trilha de auditoria
create or replace function public.guard_financial_audit_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Trilha de auditoria financeira é imutável e não pode ser alterada ou excluída.';
end;
$$;

drop trigger if exists fin_audit_no_update on public.financial_audit_logs;
create trigger fin_audit_no_update
  before update or delete on public.financial_audit_logs
  for each row execute function public.guard_financial_audit_immutable();

-- 12. REGRAS DE INTEGRIDADE: BLOQUEIO DE EXCLUSÃO E SINCRONIZAÇÃO DE STATUS

-- 12.1 Centro de custo com lançamentos ou filhos não pode ser excluído (apenas arquivado)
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
     or exists (select 1 from public.payable_allocations pa where pa.cost_center_id = old.id) then
    raise exception 'Este centro de custo possui lançamentos financeiros vinculados e não pode ser excluído. Utilize a opção Arquivar.';
  end if;
  return old;
end;
$$;

drop trigger if exists cost_centers_guard_delete on public.cost_centers;
create trigger cost_centers_guard_delete
  before delete on public.cost_centers
  for each row execute function public.guard_cost_center_delete();

-- 12.2 Contas a pagar pagas, parcialmente pagas ou conciliadas não podem ser apagadas fisicamente
create or replace function public.guard_accounts_payable_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status in ('paga','parcialmente_paga') or old.reconciled = true or old.amount_paid > 0 then
    raise exception 'Lançamentos pagos, parcialmente pagos ou conciliados não podem ser excluídos. Faça o estorno ou cancelamento com justificativa.';
  end if;
  if exists (select 1 from public.payable_payments p where p.payable_id = old.id) then
    raise exception 'Este lançamento possui histórico de pagamentos e não pode ser excluído. Utilize Cancelar com justificativa.';
  end if;
  return old;
end;
$$;

drop trigger if exists ap_guard_delete on public.accounts_payable;
create trigger ap_guard_delete
  before delete on public.accounts_payable
  for each row execute function public.guard_accounts_payable_delete();

-- 12.3 Pagamentos nunca são apagados fisicamente (somente estorno)
create or replace function public.guard_payable_payments_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Registros de pagamento não podem ser excluídos fisicamente. Utilize o estorno com justificativa.';
end;
$$;

drop trigger if exists ap_payments_guard_delete on public.payable_payments;
create trigger ap_payments_guard_delete
  before delete on public.payable_payments
  for each row execute function public.guard_payable_payments_delete();

-- 12.4 Recalcula amount_paid e status de accounts_payable a cada pagamento/estorno
create or replace function public.sync_payable_status_from_payments()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ap public.accounts_payable%rowtype;
  v_principal_sum numeric(14,2);
  v_new_status text;
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
begin
  select * into v_ap
  from public.accounts_payable
  where id = new.payable_id
  for update;

  if not found then return new; end if;

  select coalesce(round(sum(principal_amount), 2), 0)
  into v_principal_sum
  from public.payable_payments
  where payable_id = v_ap.id
    and reversed_at is null;

  if v_ap.status = 'cancelada' then
    v_new_status := 'cancelada';
  elsif v_principal_sum >= v_ap.amount_original then
    v_new_status := 'paga';
  elsif v_principal_sum > 0 then
    v_new_status := 'parcialmente_paga';
  elsif v_ap.due_date < v_today then
    v_new_status := 'vencida';
  else
    v_new_status := 'aberta';
  end if;

  update public.accounts_payable
  set
    amount_paid = v_principal_sum,
    status = v_new_status,
    updated_at = now()
  where id = v_ap.id;

  return new;
end;
$$;

drop trigger if exists ap_payments_sync_status on public.payable_payments;
create trigger ap_payments_sync_status
  after insert or update of reversed_at, principal_amount on public.payable_payments
  for each row execute function public.sync_payable_status_from_payments();

-- 12.5 Auditoria automática de criação/alteração/exclusão em contas a pagar
create or replace function public.audit_accounts_payable_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_action text;
  v_org uuid;
  v_entity uuid;
  v_before jsonb := null;
  v_after jsonb := null;
  v_reason text := null;
begin
  if tg_op = 'INSERT' then
    v_action := 'create';
    v_org := new.organization_id;
    v_entity := new.id;
    v_after := to_jsonb(new);
  elsif tg_op = 'UPDATE' then
    v_org := new.organization_id;
    v_entity := new.id;
    v_before := to_jsonb(old);
    v_after := to_jsonb(new);
    if old.status <> 'cancelada' and new.status = 'cancelada' then
      v_action := 'cancel';
      v_reason := new.cancellation_reason;
    elsif old.approval_status <> new.approval_status and new.approval_status = 'aprovada' then
      v_action := 'approve';
      v_reason := new.approval_notes;
    elsif old.approval_status <> new.approval_status and new.approval_status = 'rejeitada' then
      v_action := 'reject';
      v_reason := new.approval_notes;
    else
      v_action := 'update';
    end if;
  elsif tg_op = 'DELETE' then
    v_action := 'delete';
    v_org := old.organization_id;
    v_entity := old.id;
    v_before := to_jsonb(old);
  end if;

  insert into public.financial_audit_logs (
    organization_id, entity_type, entity_id, action, actor_id, actor_label, before_data, after_data, reason
  ) values (
    v_org, 'accounts_payable', v_entity, v_action, auth.uid(),
    coalesce(auth.jwt()->>'email', 'sistema'),
    v_before, v_after, v_reason
  );

  return coalesce(new, old);
end;
$$;

drop trigger if exists ap_audit_changes on public.accounts_payable;
create trigger ap_audit_changes
  after insert or update or delete on public.accounts_payable
  for each row execute function public.audit_accounts_payable_trigger();

-- 13. RPCs TRANSACIONAIS DA FASE 1

-- 13.1 Seed inicial padrão para construtoras, incorporadoras e loteadoras
create or replace function public.seed_default_financial_foundation(p_organization_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_coa_count integer;
  v_cc_count integer;
  v_root_cc uuid;
  v_dev record;
  v_idx integer := 1;
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if not public.has_financial_admin(p_organization_id) then
    raise exception 'Somente proprietários e administradores podem inicializar a estrutura financeira';
  end if;

  select count(*) into v_coa_count
  from public.financial_chart_of_accounts
  where organization_id = p_organization_id;

  if v_coa_count = 0 then
    insert into public.financial_chart_of_accounts
      (organization_id, code, name, account_type, accounting_export_code, dre_group, is_system, created_by)
    values
      (p_organization_id, '1.01', 'Receita de Vendas de Lotes e Unidades', 'receita', '3.1.01.001', 'Receita Operacional Bruta', true, auth.uid()),
      (p_organization_id, '1.02', 'Juros e Correção Monetária sobre Carteira', 'receita', '3.1.02.001', 'Receita Financeira', true, auth.uid()),
      (p_organization_id, '1.03', 'Outras Receitas Imobiliárias e Taxas', 'receita', '3.1.03.001', 'Outras Receitas', true, auth.uid()),
      (p_organization_id, '2.01', 'Aquisição de Terrenos e Áreas', 'custo_obra', '4.1.01.001', 'Custos de Imóveis Vendidos', true, auth.uid()),
      (p_organization_id, '2.02', 'Terraplenagem, Drenagem e Pavimentação', 'custo_obra', '4.1.02.001', 'Custos de Obra e Infraestrutura', true, auth.uid()),
      (p_organization_id, '2.03', 'Redes de Água, Esgoto e Energia Elétrica', 'custo_obra', '4.1.02.002', 'Custos de Obra e Infraestrutura', true, auth.uid()),
      (p_organization_id, '2.04', 'Materiais de Construção e Insumos', 'custo_obra', '4.1.03.001', 'Custos de Obra e Infraestrutura', true, auth.uid()),
      (p_organization_id, '2.05', 'Empreiteiras, Mão de Obra e Engenharia', 'custo_obra', '4.1.04.001', 'Custos de Obra e Infraestrutura', true, auth.uid()),
      (p_organization_id, '2.06', 'Projetos, Topografia, Licenças e Cartório', 'custo_obra', '4.1.05.001', 'Custos de Incorporação', true, auth.uid()),
      (p_organization_id, '3.01', 'Comissões de Corretagem e Imobiliárias', 'despesa', '4.2.01.001', 'Despesas Comerciais', true, auth.uid()),
      (p_organization_id, '3.02', 'Marketing, Tráfego Pago e Stands de Vendas', 'despesa', '4.2.01.002', 'Despesas Comerciais', true, auth.uid()),
      (p_organization_id, '3.03', 'Folha de Pagamento, Pró-Labore e Encargos', 'despesa', '4.2.02.001', 'Despesas Administrativas', true, auth.uid()),
      (p_organization_id, '3.04', 'Aluguel, Condomínio, Energia e Internet', 'despesa', '4.2.02.002', 'Despesas Administrativas', true, auth.uid()),
      (p_organization_id, '3.05', 'Honorários Contábeis, Jurídicos e Consultorias', 'despesa', '4.2.02.003', 'Despesas Administrativas', true, auth.uid()),
      (p_organization_id, '3.06', 'Sistemas, Softwares e Assinaturas', 'despesa', '4.2.02.004', 'Despesas Administrativas', true, auth.uid()),
      (p_organization_id, '4.01', 'Impostos e Contribuições (PIS/COFINS/IRPJ/CSLL/RET/ISS)', 'despesa', '4.3.01.001', 'Tributos', true, auth.uid()),
      (p_organization_id, '4.02', 'Tarifas Bancárias, Boletos e Juros Passivos', 'despesa', '4.3.02.001', 'Despesas Financeiras', true, auth.uid())
    on conflict (organization_id, code) do nothing;
  end if;

  select count(*) into v_cc_count
  from public.cost_centers
  where organization_id = p_organization_id;

  if v_cc_count = 0 then
    insert into public.cost_centers (organization_id, code, name, center_type, created_by)
    values (p_organization_id, 'CC-01', 'Matriz / Corporativo', 'empresa', auth.uid())
    returning id into v_root_cc;

    insert into public.cost_centers (organization_id, code, name, center_type, parent_id, created_by)
    values
      (p_organization_id, 'CC-01.01', 'Administrativo e Financeiro', 'administrativo', v_root_cc, auth.uid()),
      (p_organization_id, 'CC-01.02', 'Comercial e Marketing', 'comercial_marketing', v_root_cc, auth.uid());

    for v_dev in
      select id, name
      from public.developments
      where organization_id = p_organization_id and active = true
      order by created_at asc
    loop
      v_idx := v_idx + 1;
      insert into public.cost_centers (organization_id, code, name, center_type, parent_id, development_id, created_by)
      values (
        p_organization_id,
        format('CC-%s', lpad(v_idx::text, 2, '0')),
        v_dev.name,
        'empreendimento',
        v_root_cc,
        v_dev.id,
        auth.uid()
      )
      on conflict (organization_id, code) do nothing;
    end loop;
  end if;

  return jsonb_build_object(
    'seeded_coa', v_coa_count = 0,
    'seeded_cost_centers', v_cc_count = 0
  );
end;
$$;

-- 13.2 Valida e salva rateio de despesa garantindo soma = 100%
create or replace function public.save_payable_allocations(
  p_organization_id uuid,
  p_payable_id uuid,
  p_allocations jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ap public.accounts_payable%rowtype;
  v_item jsonb;
  v_sum_pct numeric(10,4) := 0;
  v_sum_amt numeric(14,2) := 0;
  v_count integer := 0;
  v_idx integer := 0;
  v_pct numeric(7,4);
  v_amt numeric(14,2);
  v_cc_id uuid;
  v_dev_id uuid;
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if not public.has_financial_access(p_organization_id) then
    raise exception 'Sem permissão financeira';
  end if;

  select * into v_ap
  from public.accounts_payable
  where id = p_payable_id and organization_id = p_organization_id
  for update;

  if not found then raise exception 'Conta a pagar não encontrada'; end if;

  delete from public.payable_allocations
  where payable_id = p_payable_id and organization_id = p_organization_id;

  if p_allocations is null or jsonb_typeof(p_allocations) <> 'array' or jsonb_array_length(p_allocations) = 0 then
    update public.accounts_payable set has_allocations = false where id = p_payable_id;
    return jsonb_build_object('count', 0, 'total_pct', 0);
  end if;

  v_count := jsonb_array_length(p_allocations);
  for v_item in select * from jsonb_array_elements(p_allocations)
  loop
    v_pct := round(coalesce((v_item->>'percentage')::numeric, 0), 4);
    if v_pct <= 0 or v_pct > 100 then
      raise exception 'Cada percentual de rateio deve ser maior que 0%% e menor ou igual a 100%%.';
    end if;
    v_sum_pct := v_sum_pct + v_pct;
  end loop;

  if abs(v_sum_pct - 100) > 0.01 then
    raise exception 'A soma dos percentuais do rateio deve ser exatamente 100%% (atual: %%%)', round(v_sum_pct, 2);
  end if;

  for v_item in select * from jsonb_array_elements(p_allocations)
  loop
    v_idx := v_idx + 1;
    v_cc_id := (v_item->>'cost_center_id')::uuid;
    v_dev_id := nullif(trim(coalesce(v_item->>'development_id', '')), '')::uuid;
    v_pct := round((v_item->>'percentage')::numeric, 4);

    if v_idx < v_count then
      v_amt := round(v_ap.amount_original * (v_pct / 100.0), 2);
      v_sum_amt := v_sum_amt + v_amt;
    else
      -- Ajuste de centavos na última linha para garantir soma exata = amount_original
      v_amt := round(v_ap.amount_original - v_sum_amt, 2);
    end if;

    insert into public.payable_allocations (
      organization_id, payable_id, cost_center_id, development_id, percentage, amount
    ) values (
      p_organization_id, p_payable_id, v_cc_id, v_dev_id, v_pct, greatest(v_amt, 0)
    );
  end loop;

  update public.accounts_payable
  set has_allocations = true
  where id = p_payable_id;

  return jsonb_build_object('count', v_count, 'total_pct', round(v_sum_pct, 2));
end;
$$;

-- 13.3 Aprovar ou rejeitar conta a pagar (somente owner/admin)
create or replace function public.review_account_payable(
  p_payable_id uuid,
  p_decision text,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ap public.accounts_payable%rowtype;
  v_dec text := lower(trim(coalesce(p_decision, '')));
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  select * into v_ap from public.accounts_payable where id = p_payable_id for update;
  if not found then raise exception 'Conta a pagar não encontrada'; end if;
  if not public.has_financial_admin(v_ap.organization_id) then
    raise exception 'Somente proprietários e administradores podem aprovar ou rejeitar despesas';
  end if;
  if v_dec not in ('aprovada','rejeitada') then
    raise exception 'Decisão inválida (use aprovada ou rejeitada)';
  end if;
  if v_ap.status in ('paga','cancelada') then
    raise exception 'Não é possível alterar aprovação de lançamento pago ou cancelado';
  end if;

  update public.accounts_payable
  set
    approval_status = v_dec,
    approved_by = auth.uid(),
    approved_at = now(),
    approval_notes = nullif(trim(coalesce(p_notes, '')), '')
  where id = v_ap.id;

  return jsonb_build_object('id', v_ap.id, 'approval_status', v_dec);
end;
$$;

-- 13.4 Registrar pagamento (integral ou parcial) com juros, multa e desconto
create or replace function public.register_payable_payment(
  p_payable_id uuid,
  p_payment_date date,
  p_principal_amount numeric,
  p_interest_amount numeric default 0,
  p_fine_amount numeric default 0,
  p_discount_amount numeric default 0,
  p_bank_account_id uuid default null,
  p_payment_method text default 'pix',
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ap public.accounts_payable%rowtype;
  v_remaining numeric(14,2);
  v_principal numeric(14,2) := round(coalesce(p_principal_amount, 0), 2);
  v_interest numeric(14,2) := round(coalesce(p_interest_amount, 0), 2);
  v_fine numeric(14,2) := round(coalesce(p_fine_amount, 0), 2);
  v_discount numeric(14,2) := round(coalesce(p_discount_amount, 0), 2);
  v_total numeric(14,2);
  v_pay_id uuid;
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  select * into v_ap from public.accounts_payable where id = p_payable_id for update;
  if not found then raise exception 'Conta a pagar não encontrada'; end if;
  if not public.has_financial_access(v_ap.organization_id) then
    raise exception 'Sem permissão financeira';
  end if;
  if v_ap.status = 'cancelada' then
    raise exception 'Lançamento cancelado não pode receber pagamento';
  end if;
  if v_ap.status = 'paga' then
    raise exception 'Este lançamento já está totalmente pago';
  end if;
  if v_ap.approval_status in ('pendente','rejeitada') then
    raise exception 'Este lançamento exige aprovação antes do pagamento (situação atual: %)', v_ap.approval_status;
  end if;

  v_remaining := round(v_ap.amount_original - v_ap.amount_paid, 2);
  if v_principal <= 0 then raise exception 'O valor principal pago deve ser maior que zero'; end if;
  if v_principal > v_remaining + 0.01 then
    raise exception 'O valor principal (%) excede o saldo em aberto (%)', v_principal, v_remaining;
  end if;
  if v_interest < 0 or v_fine < 0 or v_discount < 0 then
    raise exception 'Juros, multa e desconto não podem ser negativos';
  end if;

  v_total := round(greatest(v_principal + v_interest + v_fine - v_discount, 0), 2);

  insert into public.payable_payments (
    organization_id, payable_id, bank_account_id, payment_date,
    principal_amount, interest_amount, fine_amount, discount_amount, total_paid,
    payment_method, notes, created_by
  ) values (
    v_ap.organization_id, v_ap.id, p_bank_account_id, coalesce(p_payment_date, current_date),
    v_principal, v_interest, v_fine, v_discount, v_total,
    coalesce(p_payment_method, v_ap.payment_method, 'pix'),
    nullif(trim(coalesce(p_notes, '')), ''),
    auth.uid()
  ) returning id into v_pay_id;

  insert into public.financial_audit_logs (
    organization_id, entity_type, entity_id, action, actor_id, actor_label, after_data, reason
  ) values (
    v_ap.organization_id, 'payable_payments', v_pay_id, 'pay', auth.uid(),
    coalesce(auth.jwt()->>'email', 'sistema'),
    jsonb_build_object(
      'payable_id', v_ap.id,
      'payment_date', coalesce(p_payment_date, current_date),
      'principal_amount', v_principal,
      'interest_amount', v_interest,
      'fine_amount', v_fine,
      'discount_amount', v_discount,
      'total_paid', v_total,
      'bank_account_id', p_bank_account_id
    ),
    nullif(trim(coalesce(p_notes, '')), '')
  );

  return jsonb_build_object('payment_id', v_pay_id, 'total_paid', v_total);
end;
$$;

-- 13.5 Estornar pagamento com justificativa obrigatória
create or replace function public.reverse_payable_payment(
  p_payment_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pay public.payable_payments%rowtype;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if length(v_reason) < 5 then raise exception 'Informe uma justificativa com pelo menos 5 caracteres para estornar'; end if;

  select * into v_pay from public.payable_payments where id = p_payment_id for update;
  if not found then raise exception 'Pagamento não encontrado'; end if;
  if not public.has_financial_access(v_pay.organization_id) then
    raise exception 'Sem permissão financeira';
  end if;
  if v_pay.reversed_at is not null then
    raise exception 'Este pagamento já foi estornado';
  end if;

  update public.payable_payments
  set
    reversed_at = now(),
    reversed_by = auth.uid(),
    reversal_reason = v_reason
  where id = v_pay.id;

  insert into public.financial_audit_logs (
    organization_id, entity_type, entity_id, action, actor_id, actor_label, before_data, after_data, reason
  ) values (
    v_pay.organization_id, 'payable_payments', v_pay.id, 'reverse', auth.uid(),
    coalesce(auth.jwt()->>'email', 'sistema'),
    to_jsonb(v_pay),
    jsonb_build_object('reversed_at', now(), 'reversal_reason', v_reason),
    v_reason
  );

  return jsonb_build_object('payment_id', v_pay.id, 'reversed', true);
end;
$$;

-- 13.6 Cancelar conta a pagar com justificativa
create or replace function public.cancel_account_payable(
  p_payable_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ap public.accounts_payable%rowtype;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  if auth.uid() is null then raise exception 'Autenticação necessária'; end if;
  if length(v_reason) < 5 then raise exception 'Informe uma justificativa com pelo menos 5 caracteres para cancelar'; end if;

  select * into v_ap from public.accounts_payable where id = p_payable_id for update;
  if not found then raise exception 'Conta a pagar não encontrada'; end if;
  if not public.has_financial_access(v_ap.organization_id) then
    raise exception 'Sem permissão financeira';
  end if;
  if v_ap.amount_paid > 0 or v_ap.status in ('paga','parcialmente_paga') then
    raise exception 'Estorne os pagamentos ativos antes de cancelar este lançamento';
  end if;

  update public.accounts_payable
  set
    status = 'cancelada',
    cancelled_at = now(),
    cancelled_by = auth.uid(),
    cancellation_reason = v_reason
  where id = v_ap.id;

  return jsonb_build_object('id', v_ap.id, 'status', 'cancelada');
end;
$$;

-- 14. ROTINAS AGENDADAS (VENCIDOS E RECORRÊNCIAS)
create or replace function public.refresh_overdue_accounts_payable()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := (now() at time zone 'America/Sao_Paulo')::date;
  v_cnt integer := 0;
begin
  update public.accounts_payable
  set status = 'vencida', updated_at = now()
  where status = 'aberta'
    and due_date < v_today;

  get diagnostics v_cnt = row_count;
  return v_cnt;
end;
$$;

create or replace function public.generate_due_recurring_payables()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rec record;
  v_next_due date;
  v_next_comp date;
  v_new_id uuid;
  v_org public.organizations%rowtype;
  v_approval text;
  v_created integer := 0;
  v_horizon date := ((now() at time zone 'America/Sao_Paulo')::date + interval '30 days')::date;
begin
  for v_rec in
    select distinct on (organization_id, recurrence_group_id) *
    from public.accounts_payable
    where is_recurring = true
      and recurrence_group_id is not null
      and recurrence_rule is not null
      and status <> 'cancelada'
    order by organization_id, recurrence_group_id, due_date desc
  loop
    v_next_due := case v_rec.recurrence_rule
      when 'mensal' then (v_rec.due_date + interval '1 month')::date
      when 'bimestral' then (v_rec.due_date + interval '2 months')::date
      when 'trimestral' then (v_rec.due_date + interval '3 months')::date
      when 'semestral' then (v_rec.due_date + interval '6 months')::date
      when 'anual' then (v_rec.due_date + interval '1 year')::date
      else null
    end;

    if v_next_due is null or v_next_due > v_horizon then
      continue;
    end if;
    if v_rec.recurrence_end_date is not null and v_next_due > v_rec.recurrence_end_date then
      continue;
    end if;

    -- Evita duplicidade para a mesma competência/vencimento no grupo
    if exists (
      select 1 from public.accounts_payable x
      where x.organization_id = v_rec.organization_id
        and x.recurrence_group_id = v_rec.recurrence_group_id
        and x.due_date = v_next_due
    ) then
      continue;
    end if;

    select * into v_org from public.organizations where id = v_rec.organization_id;
    v_approval := case
      when coalesce(v_org.payable_approval_required, false) and v_rec.amount_original >= coalesce(v_org.payable_approval_threshold, 0)
        then 'pendente'
      else 'nao_requerida'
    end;

    v_next_comp := date_trunc('month', v_next_due)::date;

    insert into public.accounts_payable (
      organization_id, supplier_id, chart_account_id, cost_center_id, development_id,
      bank_account_id, description, document_number, competence_date, due_date,
      amount_original, payment_method, status, approval_status,
      is_recurring, recurrence_rule, recurrence_day, recurrence_end_date, recurrence_group_id,
      has_allocations, notes, created_by
    ) values (
      v_rec.organization_id, v_rec.supplier_id, v_rec.chart_account_id, v_rec.cost_center_id, v_rec.development_id,
      v_rec.bank_account_id, v_rec.description, null, v_next_comp, v_next_due,
      v_rec.amount_original, v_rec.payment_method, 'aberta', v_approval,
      true, v_rec.recurrence_rule, v_rec.recurrence_day, v_rec.recurrence_end_date, v_rec.recurrence_group_id,
      v_rec.has_allocations, v_rec.notes, v_rec.created_by
    ) returning id into v_new_id;

    -- Clona rateios se houver
    if v_rec.has_allocations then
      insert into public.payable_allocations (
        organization_id, payable_id, cost_center_id, development_id, percentage, amount
      )
      select organization_id, v_new_id, cost_center_id, development_id, percentage, amount
      from public.payable_allocations
      where payable_id = v_rec.id;
    end if;

    v_created := v_created + 1;
  end loop;

  return v_created;
end;
$$;

revoke all on function public.seed_default_financial_foundation(uuid) from public, anon;
revoke all on function public.save_payable_allocations(uuid, uuid, jsonb) from public, anon;
revoke all on function public.review_account_payable(uuid, text, text) from public, anon;
revoke all on function public.register_payable_payment(uuid, date, numeric, numeric, numeric, numeric, uuid, text, text) from public, anon;
revoke all on function public.reverse_payable_payment(uuid, text) from public, anon;
revoke all on function public.cancel_account_payable(uuid, text) from public, anon;
revoke all on function public.refresh_overdue_accounts_payable() from public, anon;
revoke all on function public.generate_due_recurring_payables() from public, anon;

grant execute on function public.seed_default_financial_foundation(uuid) to authenticated;
grant execute on function public.save_payable_allocations(uuid, uuid, jsonb) to authenticated;
grant execute on function public.review_account_payable(uuid, text, text) to authenticated;
grant execute on function public.register_payable_payment(uuid, date, numeric, numeric, numeric, numeric, uuid, text, text) to authenticated;
grant execute on function public.reverse_payable_payment(uuid, text) to authenticated;
grant execute on function public.cancel_account_payable(uuid, text) to authenticated;
grant execute on function public.refresh_overdue_accounts_payable() to authenticated;
grant execute on function public.generate_due_recurring_payables() to authenticated;

-- Agendamento pg_cron diário às 06:00 UTC (03:00 Brasília) com fallback gracioso
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;

  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid)
    from cron.job
    where jobname in ('calcular_refresh_overdue_payables', 'calcular_generate_recurring_payables');

    perform cron.schedule(
      'calcular_refresh_overdue_payables',
      '0 6 * * *',
      'select public.refresh_overdue_accounts_payable();'
    );

    perform cron.schedule(
      'calcular_generate_recurring_payables',
      '15 6 * * *',
      'select public.generate_due_recurring_payables();'
    );
  end if;
exception when others then
  raise notice 'pg_cron indisponível neste ambiente (%). As rotinas também podem ser disparadas por Edge Function agendada.', sqlerrm;
end $$;

-- 15. ROW LEVEL SECURITY (ISOLAMENTO MULTIEMPRESA + PERMISSÕES POR PAPEL)
alter table public.financial_chart_of_accounts enable row level security;
alter table public.cost_centers enable row level security;
alter table public.suppliers enable row level security;
alter table public.bank_accounts enable row level security;
alter table public.accounts_payable enable row level security;
alter table public.payable_allocations enable row level security;
alter table public.payable_payments enable row level security;
alter table public.payable_attachments enable row level security;
alter table public.financial_audit_logs enable row level security;

revoke all on
  public.financial_chart_of_accounts,
  public.cost_centers,
  public.suppliers,
  public.bank_accounts,
  public.accounts_payable,
  public.payable_allocations,
  public.payable_payments,
  public.payable_attachments,
  public.financial_audit_logs
from anon;

grant select, insert, update, delete on
  public.financial_chart_of_accounts,
  public.cost_centers,
  public.suppliers,
  public.bank_accounts,
  public.accounts_payable,
  public.payable_allocations,
  public.payable_attachments
to authenticated;

-- payable_payments: sem DELETE; financial_audit_logs: somente SELECT e INSERT
grant select, insert, update on public.payable_payments to authenticated;
grant select, insert on public.financial_audit_logs to authenticated;

-- Plano de Contas: leitura para acesso financeiro; escrita somente owner/admin
drop policy if exists fin_coa_select on public.financial_chart_of_accounts;
create policy fin_coa_select on public.financial_chart_of_accounts
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists fin_coa_admin_write on public.financial_chart_of_accounts;
create policy fin_coa_admin_write on public.financial_chart_of_accounts
  for all to authenticated
  using (public.has_financial_admin(organization_id))
  with check (public.has_financial_admin(organization_id));

-- Centros de Custo: leitura para acesso financeiro; escrita somente owner/admin
drop policy if exists cost_centers_select on public.cost_centers;
create policy cost_centers_select on public.cost_centers
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists cost_centers_admin_write on public.cost_centers;
create policy cost_centers_admin_write on public.cost_centers
  for all to authenticated
  using (public.has_financial_admin(organization_id))
  with check (public.has_financial_admin(organization_id));

-- Contas Bancárias: leitura para acesso financeiro; escrita somente owner/admin
drop policy if exists bank_accounts_select on public.bank_accounts;
create policy bank_accounts_select on public.bank_accounts
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists bank_accounts_admin_write on public.bank_accounts;
create policy bank_accounts_admin_write on public.bank_accounts
  for all to authenticated
  using (public.has_financial_admin(organization_id))
  with check (public.has_financial_admin(organization_id));

-- Fornecedores: acesso financeiro (owner, admin, financial ou override)
drop policy if exists suppliers_fin_access on public.suppliers;
create policy suppliers_fin_access on public.suppliers
  for all to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));

-- Contas a Pagar, Rateios, Pagamentos e Anexos: acesso financeiro
drop policy if exists ap_fin_access on public.accounts_payable;
create policy ap_fin_access on public.accounts_payable
  for all to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));

drop policy if exists ap_alloc_fin_access on public.payable_allocations;
create policy ap_alloc_fin_access on public.payable_allocations
  for all to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));

drop policy if exists ap_payments_fin_select on public.payable_payments;
create policy ap_payments_fin_select on public.payable_payments
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists ap_payments_fin_insert on public.payable_payments;
create policy ap_payments_fin_insert on public.payable_payments
  for insert to authenticated with check (public.has_financial_access(organization_id));

drop policy if exists ap_payments_fin_update on public.payable_payments;
create policy ap_payments_fin_update on public.payable_payments
  for update to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));

drop policy if exists ap_attach_fin_access on public.payable_attachments;
create policy ap_attach_fin_access on public.payable_attachments
  for all to authenticated
  using (public.has_financial_access(organization_id))
  with check (public.has_financial_access(organization_id));

-- Trilha de auditoria: leitura e inserção apenas para acesso financeiro da mesma empresa
drop policy if exists fin_audit_select on public.financial_audit_logs;
create policy fin_audit_select on public.financial_audit_logs
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists fin_audit_insert on public.financial_audit_logs;
create policy fin_audit_insert on public.financial_audit_logs
  for insert to authenticated with check (public.has_financial_access(organization_id));

-- 16. STORAGE PRIVADO: BUCKET 'finance-attachments' (ORGANIZADO POR EMPRESA)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'finance-attachments',
  'finance-attachments',
  false,
  15728640,
  array['application/pdf','image/jpeg','image/png','image/webp','application/xml','text/xml']
)
on conflict (id) do update
set
  public = false,
  file_size_limit = 15728640,
  allowed_mime_types = array['application/pdf','image/jpeg','image/png','image/webp','application/xml','text/xml'];

drop policy if exists finance_attachments_read on storage.objects;
create policy finance_attachments_read on storage.objects
  for select to authenticated
  using (
    bucket_id = 'finance-attachments'
    and split_part(name, '/', 1) ~* '^[0-9a-f-]{36}$'
    and public.has_financial_access(split_part(name, '/', 1)::uuid)
  );

drop policy if exists finance_attachments_insert on storage.objects;
create policy finance_attachments_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'finance-attachments'
    and split_part(name, '/', 1) ~* '^[0-9a-f-]{36}$'
    and public.has_financial_access(split_part(name, '/', 1)::uuid)
  );

drop policy if exists finance_attachments_delete on storage.objects;
create policy finance_attachments_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'finance-attachments'
    and split_part(name, '/', 1) ~* '^[0-9a-f-]{36}$'
    and public.has_financial_access(split_part(name, '/', 1)::uuid)
  );
