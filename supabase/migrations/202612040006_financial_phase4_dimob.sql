-- ============================================================================
-- CalcuLar: Módulo Financeiro e Contábil — Fase 4 (DIMOB)
-- Declaração de Informações sobre Atividades Imobiliárias (IN RFB nº 1.115/2010)
-- Operações revisadas (R02 Locação, R03 Incorporação/Loteamento, R04 Intermediação)
-- e histórico versionado imutável de declarações geradas (sem sobrescrever).
-- ============================================================================

-- 1. COMPLEMENTO FISCAL EM ORGANIZATIONS E UNITS (SEM DUPLICAR DADOS)
alter table public.organizations
  add column if not exists responsible_cpf text,
  add column if not exists fiscal_address text,
  add column if not exists fiscal_city_code text,
  add column if not exists fiscal_uf char(2),
  add column if not exists fiscal_zip_code text;

grant update(responsible_cpf, fiscal_address, fiscal_city_code, fiscal_uf, fiscal_zip_code)
  on public.organizations to authenticated;

alter table public.units
  add column if not exists property_registration text,
  add column if not exists property_address text,
  add column if not exists property_zip_code text,
  add column if not exists property_type_dimob char(1) not null default 'U'
    check (property_type_dimob in ('U','R'));

-- 2. OPERAÇÕES CONSOLIDADAS / REVISADAS PARA DIMOB (POR ANO-CALENDÁRIO)
create table if not exists public.dimob_operations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  calendar_year integer not null check (calendar_year between 2010 and 2100),
  record_type text not null check (record_type in ('R02','R03','R04')),
  source_contract_id uuid,
  development_id uuid,
  unit_id uuid,
  customer_id uuid,
  contract_number text,
  contract_date date,
  -- Partes (R03: comprador; R04: comprador + vendedor; R02: locador + locatário)
  buyer_or_tenant_name text,
  buyer_or_tenant_doc text,
  seller_or_landlord_name text,
  seller_or_landlord_doc text,
  -- Valores monetários exatos
  operation_amount numeric(14,2) not null default 0 check (operation_amount >= 0),
  year_paid_amount numeric(14,2) not null default 0 check (year_paid_amount >= 0),
  commission_amount numeric(14,2) not null default 0 check (commission_amount >= 0),
  monthly_rentals jsonb not null default '[]'::jsonb, -- R02: array de 12 meses {month, gross, commission, irrf}
  -- Imóvel
  property_type char(1) not null default 'U' check (property_type in ('U','R')),
  property_address text,
  property_zip_code text,
  property_city_code text,
  property_uf char(2),
  property_registration text,
  -- Governança de conferência e ajustes manuais
  adjusted boolean not null default false,
  adjustment_reason text,
  excluded boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, source_contract_id) references public.unit_contracts(organization_id, id) on delete set null,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete set null,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null
);

create index if not exists dimob_ops_org_year_type_idx
  on public.dimob_operations(organization_id, calendar_year, record_type);

drop trigger if exists dimob_ops_touch on public.dimob_operations;
create trigger dimob_ops_touch
  before update on public.dimob_operations
  for each row execute function public.touch_updated_at();

-- 3. HISTÓRICO IMUTÁVEL DE DECLARAÇÕES DIMOB GERADAS (SEM SOBRESCREVER ANTERIORES)
create table if not exists public.dimob_declarations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  calendar_year integer not null check (calendar_year between 2010 and 2100),
  version integer not null default 1 check (version >= 1),
  layout_version text not null default 'IN RFB 1.115/2010 · PGD DIMOB Posicional v2.x',
  is_rectifying boolean not null default false,
  previous_receipt text,
  r02_count integer not null default 0,
  r03_count integer not null default 0,
  r04_count integer not null default 0,
  total_operation_amount numeric(14,2) not null default 0,
  total_year_paid_amount numeric(14,2) not null default 0,
  total_commission_amount numeric(14,2) not null default 0,
  pending_count integer not null default 0,
  validation_summary jsonb not null default '{}'::jsonb,
  filename text not null,
  file_content text not null,
  file_sha256 text,
  notes text,
  generated_by uuid references auth.users(id) on delete set null,
  generated_by_label text,
  generated_at timestamptz not null default now(),
  unique (organization_id, calendar_year, version)
);

create index if not exists dimob_decl_org_year_idx
  on public.dimob_declarations(organization_id, calendar_year desc, version desc);

-- Garante que declarações DIMOB geradas nunca sejam sobrescritas ou apagadas
create or replace function public.guard_dimob_declarations_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Declarações DIMOB já geradas pertencem ao histórico fiscal imutável e não podem ser alteradas ou excluídas. Gere uma nova versão/retificadora.';
end;
$$;

drop trigger if exists dimob_decl_immutable on public.dimob_declarations;
create trigger dimob_decl_immutable
  before update or delete on public.dimob_declarations
  for each row execute function public.guard_dimob_declarations_immutable();

-- 4. ROW LEVEL SECURITY (ISOLAMENTO MULTIEMPRESA)
alter table public.dimob_operations enable row level security;
alter table public.dimob_declarations enable row level security;

revoke all on public.dimob_operations, public.dimob_declarations from anon;
grant select, insert, update, delete on public.dimob_operations to authenticated;
grant select, insert on public.dimob_declarations to authenticated;

drop policy if exists dimob_ops_fin_select on public.dimob_operations;
create policy dimob_ops_fin_select on public.dimob_operations
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists dimob_ops_admin_write on public.dimob_operations;
create policy dimob_ops_admin_write on public.dimob_operations
  for all to authenticated
  using (public.has_financial_admin(organization_id))
  with check (public.has_financial_admin(organization_id));

drop policy if exists dimob_decl_fin_select on public.dimob_declarations;
create policy dimob_decl_fin_select on public.dimob_declarations
  for select to authenticated using (public.has_financial_access(organization_id));

drop policy if exists dimob_decl_admin_insert on public.dimob_declarations;
create policy dimob_decl_admin_insert on public.dimob_declarations
  for insert to authenticated
  with check (public.has_financial_admin(organization_id));
