-- ============================================================================
-- CalcuLar: Módulo Financeiro e Contábil — Fase 5 (EFD-Contribuições / SPED PIS-COFINS)
-- Leiaute oficial vigente: COD_VER 006 (Guia Prático EFD-Contribuições v1.35+)
-- Escopo: Blocos 0, F (F200 atividade imobiliária + F100 demais receitas/créditos),
-- M (apuração cumulativa e não cumulativa básica) e 9 (encerramento/totalização).
-- ============================================================================

-- 1. CONFIGURAÇÕES FISCAIS EFD-CONTRIBUIÇÕES POR EMPRESA
create table if not exists public.efd_fiscal_configs (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  cod_inc_trib text not null default '2' check (cod_inc_trib in ('1','2','3')), -- 1=Não Cumulativo, 2=Cumulativo, 3=Ambos
  ind_apro_cred text default '1' check (ind_apro_cred is null or ind_apro_cred in ('1','2')), -- 1=Direta, 2=Rateio
  cod_tipo_cont text not null default '1' check (cod_tipo_cont in ('1','2')), -- 1=Alíquota básica
  ind_reg_cum text default '1' check (ind_reg_cum is null or ind_reg_cum in ('1','2','9')), -- 1=Caixa, 2=Competência
  default_cst_pis char(2) not null default '01',
  default_cst_cofins char(2) not null default '01',
  default_aliq_pis numeric(7,4) not null default 0.6500 check (default_aliq_pis >= 0 and default_aliq_pis <= 100),
  default_aliq_cofins numeric(7,4) not null default 3.0000 check (default_aliq_cofins >= 0 and default_aliq_cofins <= 100),
  darf_pis_code text not null default '8109',
  darf_cofins_code text not null default '2172',
  ibge_city_code_7 text, -- Código IBGE 7 dígitos exigido no Registro 0000 / 0140
  accountant_name text,
  accountant_cpf text,
  accountant_crc text,
  accountant_email text,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

drop trigger if exists efd_fiscal_configs_touch on public.efd_fiscal_configs;
create trigger efd_fiscal_configs_touch
  before update on public.efd_fiscal_configs
  for each row execute function public.touch_updated_at();

-- 2. OPERAÇÕES FISCAIS DA COMPETÊNCIA (F200 IMOBILIÁRIO + F100 DEMAIS RECEITAS / CRÉDITOS)
create table if not exists public.efd_operations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  competence_ym text not null check (competence_ym ~ '^\d{4}-\d{2}$'),
  record_type text not null default 'F200' check (record_type in ('F200','F100')),
  operation_nature text not null default 'receita_venda_imovel'
    check (operation_nature in ('receita_venda_imovel','outra_receita','credito_insumo')),
  source_receivable_id uuid,
  source_payable_id uuid,
  development_id uuid,
  unit_id uuid,
  ind_oper text not null default '0', -- F200: 0=Venda concluída, 1=Em construção | F100: 0=Crédito, 1=Receita
  unid_imob text default '01', -- 01=Terreno loteado, 02=Prédio/Apto, 03=Sala comercial, 04=Casa, 05=Outros
  development_name text,
  unit_desc text,
  contract_number text,
  participant_doc text,
  participant_name text,
  operation_date date not null,
  total_sale_amount numeric(14,2) not null default 0 check (total_sale_amount >= 0),
  accumulated_received_amount numeric(14,2) not null default 0 check (accumulated_received_amount >= 0),
  period_received_amount numeric(14,2) not null default 0 check (period_received_amount >= 0),
  cst_pis char(2) not null default '01',
  bc_pis numeric(14,2) not null default 0 check (bc_pis >= 0),
  aliq_pis numeric(7,4) not null default 0.6500 check (aliq_pis >= 0),
  vl_pis numeric(14,2) not null default 0 check (vl_pis >= 0),
  cst_cofins char(2) not null default '01',
  bc_cofins numeric(14,2) not null default 0 check (bc_cofins >= 0),
  aliq_cofins numeric(7,4) not null default 3.0000 check (aliq_cofins >= 0),
  vl_cofins numeric(14,2) not null default 0 check (vl_cofins >= 0),
  accounting_code text default '3.1.01.001',
  xml_access_key text,
  notes text,
  excluded boolean not null default false,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, source_receivable_id) references public.accounts_receivable(organization_id, id) on delete set null,
  foreign key (organization_id, source_payable_id) references public.accounts_payable(organization_id, id) on delete set null,
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete set null,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete set null
);

create index if not exists efd_ops_org_comp_idx
  on public.efd_operations(organization_id, competence_ym, record_type);

drop trigger if exists efd_ops_touch on public.efd_operations;
create trigger efd_ops_touch
  before update on public.efd_operations
  for each row execute function public.touch_updated_at();

-- 3. HISTÓRICO IMUTÁVEL DE ARQUIVOS EFD-CONTRIBUIÇÕES GERADOS (POR COMPETÊNCIA)
create table if not exists public.efd_declarations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  competence_ym text not null check (competence_ym ~ '^\d{4}-\d{2}$'),
  version integer not null default 1 check (version >= 1),
  layout_version text not null default 'COD_VER 006 · Guia Prático EFD-Contribuições v1.35+',
  is_rectifying boolean not null default false,
  previous_receipt_hash text,
  tax_regime text not null,
  cod_inc_trib text not null,
  f200_count integer not null default 0,
  f100_count integer not null default 0,
  total_revenue_bc numeric(14,2) not null default 0,
  total_pis_debit numeric(14,2) not null default 0,
  total_pis_credit numeric(14,2) not null default 0,
  total_pis_payable numeric(14,2) not null default 0,
  total_cofins_debit numeric(14,2) not null default 0,
  total_cofins_credit numeric(14,2) not null default 0,
  total_cofins_payable numeric(14,2) not null default 0,
  validation_summary jsonb not null default '{}'::jsonb,
  filename text not null,
  file_content text not null,
  file_sha256 text,
  generated_by uuid references auth.users(id) on delete set null,
  generated_by_label text,
  generated_at timestamptz not null default now(),
  unique (organization_id, competence_ym, version)
);

create index if not exists efd_decl_org_comp_idx
  on public.efd_declarations(organization_id, competence_ym desc, version desc);

create or replace function public.guard_efd_declarations_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'Arquivos EFD-Contribuições gerados pertencem ao histórico fiscal imutável e não podem ser alterados ou excluídos. Gere uma nova versão/retificadora.';
end;
$$;

drop trigger if exists efd_decl_immutable on public.efd_declarations;
create trigger efd_decl_immutable
  before update or delete on public.efd_declarations
  for each row execute function public.guard_efd_declarations_immutable();

-- 4. ROW LEVEL SECURITY (MULTIEMPRESA)
alter table public.efd_fiscal_configs enable row level security;
alter table public.efd_operations enable row level security;
alter table public.efd_declarations enable row level security;

revoke all on public.efd_fiscal_configs, public.efd_operations, public.efd_declarations from anon;
grant select, insert, update, delete on public.efd_fiscal_configs, public.efd_operations to authenticated;
grant select, insert on public.efd_declarations to authenticated;

drop policy if exists efd_cfg_select on public.efd_fiscal_configs;
create policy efd_cfg_select on public.efd_fiscal_configs for select to authenticated using (public.has_financial_access(organization_id));
drop policy if exists efd_cfg_admin_write on public.efd_fiscal_configs;
create policy efd_cfg_admin_write on public.efd_fiscal_configs for all to authenticated using (public.has_financial_admin(organization_id)) with check (public.has_financial_admin(organization_id));

drop policy if exists efd_ops_select on public.efd_operations;
create policy efd_ops_select on public.efd_operations for select to authenticated using (public.has_financial_access(organization_id));
drop policy if exists efd_ops_admin_write on public.efd_operations;
create policy efd_ops_admin_write on public.efd_operations for all to authenticated using (public.has_financial_admin(organization_id)) with check (public.has_financial_admin(organization_id));

drop policy if exists efd_decl_select on public.efd_declarations;
create policy efd_decl_select on public.efd_declarations for select to authenticated using (public.has_financial_access(organization_id));
drop policy if exists efd_decl_admin_insert on public.efd_declarations;
create policy efd_decl_admin_insert on public.efd_declarations for insert to authenticated with check (public.has_financial_admin(organization_id));
