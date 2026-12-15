-- Migration: 202612150001_map_auto_imports_and_review.sql
-- Importação Automática de Mapas — Fase 2 (CalcuLar):
--   1. Permite status 'rascunho' em public.units (unidades criadas via importação sob confirmação
--      nunca ficam disponíveis automaticamente no espelho público).
--   2. Tabela public.development_map_imports (sessão de importação, arquivo, estratégia,
--      indicadores de qualidade, autoria de importação/revisão/publicação e retenção).
--   3. Tabela public.development_map_import_items (proposta de cada lote/área comum detectado,
--      geometria, área estimada/lida, vínculo sugerido, valor, fonte e grau de confiança).
--   4. Tabela imutável public.development_map_import_audit_logs (auditoria sem dados brutos da planta).
--   5. RLS multiempresa (owner/admin importam, revisam e publicam; demais papéis apenas consultam;
--      anon totalmente bloqueado).

-- ============================================================================
-- 1. PERMITE STATUS 'rascunho' EM PUBLIC.UNITS (NÃO EXPOSTO COMO DISPONÍVEL)
-- ============================================================================

do $$
declare
  v_con text;
begin
  select c.conname into v_con
  from pg_constraint c
  where c.conrelid = 'public.units'::regclass
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) ilike '%status%disponivel%';

  if v_con is not null then
    execute format('alter table public.units drop constraint %I', v_con);
  end if;

  alter table public.units
    add constraint units_status_valid_chk
    check (status in ('disponivel', 'em_analise', 'reservada', 'vendida', 'bloqueada', 'rascunho'));
exception when others then
  null;
end $$;

-- ============================================================================
-- 2. TABELA PUBLIC.DEVELOPMENT_MAP_IMPORTS
-- ============================================================================

create table if not exists public.development_map_imports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,

  -- Versão de mapa gerada quando a importação for publicada (sem sobrescrever versões anteriores)
  published_map_id uuid,

  status text not null default 'enfileirada'
    check (status in ('enfileirada', 'analisando', 'aguardando_revisao', 'publicada', 'descartada', 'falhou')),

  source_format text not null
    check (source_format in ('svg', 'geojson', 'kml', 'kmz', 'shapefile', 'dxf', 'pdf_vector', 'pdf_scanned', 'image', 'mixed')),

  source_filename text not null check (length(trim(source_filename)) between 1 and 255),
  source_mime_type text,
  source_size_bytes bigint not null check (source_size_bytes > 0 and source_size_bytes <= 52428800),

  storage_bucket text not null default 'development-maps'
    check (storage_bucket = 'development-maps'),
  storage_path text,
  derived_assets jsonb not null default '[]'::jsonb,

  spreadsheet_filename text check (spreadsheet_filename is null or length(spreadsheet_filename) <= 255),

  strategy_used text,
  processing_ms integer check (processing_ms is null or processing_ms >= 0),
  error_message text,

  -- Indicadores de qualidade e resumo (taxa de detecção, vínculo, confirmados sem ajuste, VGV, tempo de revisão)
  quality_metrics jsonb not null default '{}'::jsonb,
  diff_vs_published jsonb not null default '{}'::jsonb,

  -- Retenção de arquivos de importações descartadas ou com falha
  retention_expires_at timestamptz,

  imported_by uuid references auth.users(id) on delete set null,
  reviewed_by uuid references auth.users(id) on delete set null,
  published_by uuid references auth.users(id) on delete set null,
  imported_at timestamptz not null default now(),
  reviewed_at timestamptz,
  published_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, published_map_id)
    references public.development_maps(organization_id, id)
    on delete set null
);

create index if not exists dev_map_imports_org_dev_idx
  on public.development_map_imports (organization_id, development_id, created_at desc);

create index if not exists dev_map_imports_status_idx
  on public.development_map_imports (organization_id, status)
  where status in ('enfileirada', 'analisando', 'aguardando_revisao');

create index if not exists dev_map_imports_retention_idx
  on public.development_map_imports (retention_expires_at)
  where retention_expires_at is not null and status in ('descartada', 'falhou');

drop trigger if exists dev_map_imports_touch_updated_at on public.development_map_imports;
create trigger dev_map_imports_touch_updated_at
  before update on public.development_map_imports
  for each row
  execute function public.touch_updated_at();

-- ============================================================================
-- 3. TABELA PUBLIC.DEVELOPMENT_MAP_IMPORT_ITEMS (PROPOSTA DE LOTES / ÁREAS)
-- ============================================================================

create table if not exists public.development_map_import_items (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  import_id uuid not null,

  item_kind text not null default 'lot'
    check (item_kind in ('lot', 'non_lot_common', 'excluded')),
  non_lot_category text
    check (non_lot_category is null or non_lot_category in ('rua', 'app', 'lago', 'praca_lazer', 'institucional', 'gleba', 'vizinhanca', 'outro')),

  detected_quadra text check (detected_quadra is null or length(detected_quadra) <= 40),
  detected_lote text check (detected_lote is null or length(detected_lote) <= 40),
  raw_label text check (raw_label is null or length(raw_label) <= 160),

  geometry_type text not null default 'polygon'
    check (geometry_type in ('polygon', 'multipolygon')),
  coordinates jsonb not null
    check (jsonb_typeof(coordinates) = 'array' and jsonb_array_length(coordinates) >= 3),
  centroid_x numeric(14, 6),
  centroid_y numeric(14, 6),

  estimated_area_m2 numeric(12, 2) check (estimated_area_m2 is null or estimated_area_m2 >= 0),
  printed_area_m2 numeric(12, 2) check (printed_area_m2 is null or printed_area_m2 >= 0),
  area_divergence_pct numeric(8, 2),

  suggested_unit_id uuid,
  create_draft_unit boolean not null default false,

  -- Valor resolvido pela ordem de prioridade + sugestão destacada da planta (nunca aplicada sem confirmação)
  resolved_price numeric(14, 2) check (resolved_price is null or resolved_price >= 0),
  price_source text not null default 'sem_valor'
    check (price_source in ('unidade_cadastrada', 'tabela_regras', 'planilha', 'quadro_planta_sugestao', 'sem_valor')),
  suggested_plan_price numeric(14, 2) check (suggested_plan_price is null or suggested_plan_price >= 0),
  price_confirmed boolean not null default false,

  confidence_score numeric(5, 2) not null default 0 check (confidence_score between 0 and 100),
  confidence_level text not null default 'baixa'
    check (confidence_level in ('alta', 'media', 'baixa', 'sem_vinculo')),
  confidence_reasons jsonb not null default '[]'::jsonb,

  review_status text not null default 'pendente'
    check (review_status in ('pendente', 'aprovado', 'editado', 'excluido')),
  edited_by_reviewer boolean not null default false,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, import_id)
    references public.development_map_imports(organization_id, id)
    on delete cascade,
  foreign key (organization_id, suggested_unit_id)
    references public.units(organization_id, id)
    on delete set null
);

create index if not exists dev_map_import_items_import_idx
  on public.development_map_import_items (organization_id, import_id, confidence_level, review_status);

create index if not exists dev_map_import_items_unit_idx
  on public.development_map_import_items (organization_id, suggested_unit_id)
  where suggested_unit_id is not null;

drop trigger if exists dev_map_import_items_touch_updated_at on public.development_map_import_items;
create trigger dev_map_import_items_touch_updated_at
  before update on public.development_map_import_items
  for each row
  execute function public.touch_updated_at();

-- Índice espacial PostGIS opcional, somente se a extensão já existir no projeto
do $$
begin
  if exists (select 1 from pg_extension where extname = 'postgis') then
    execute 'alter table public.development_map_import_items add column if not exists geom geometry(Geometry, 4326)';
    execute 'create index if not exists dev_map_import_items_geom_gist_idx on public.development_map_import_items using gist (geom)';
  end if;
exception when others then
  null;
end $$;

-- ============================================================================
-- 4. AUDITORIA IMUTÁVEL DE IMPORTAÇÕES (SEM CONTEÚDO BRUTO DE PLANTAS)
-- ============================================================================

create table if not exists public.development_map_import_audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  import_id uuid not null,
  action text not null check (action in (
    'imported', 'analyzed', 'approved_batch', 'item_edited',
    'draft_units_created', 'published', 'discarded', 'failed'
  )),
  actor_id uuid references auth.users(id) on delete set null,
  summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),

  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, import_id)
    references public.development_map_imports(organization_id, id)
    on delete cascade
);

create index if not exists dev_map_import_audit_org_idx
  on public.development_map_import_audit_logs (organization_id, import_id, created_at desc);

-- ============================================================================
-- 5. RLS MULTIEMPRESA (APENAS OWNER/ADMIN IMPORTAM, REVISAM E PUBLICAM)
-- ============================================================================

alter table public.development_map_imports enable row level security;
alter table public.development_map_import_items enable row level security;
alter table public.development_map_import_audit_logs enable row level security;

revoke all on public.development_map_imports, public.development_map_import_items, public.development_map_import_audit_logs from anon;

-- development_map_imports
drop policy if exists dev_map_imports_select_org on public.development_map_imports;
create policy dev_map_imports_select_org
  on public.development_map_imports for select to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists dev_map_imports_write_admin on public.development_map_imports;
create policy dev_map_imports_write_admin
  on public.development_map_imports for all to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']))
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

-- development_map_import_items
drop policy if exists dev_map_import_items_select_org on public.development_map_import_items;
create policy dev_map_import_items_select_org
  on public.development_map_import_items for select to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists dev_map_import_items_write_admin on public.development_map_import_items;
create policy dev_map_import_items_write_admin
  on public.development_map_import_items for all to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']))
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

-- development_map_import_audit_logs (somente leitura por membros e inserção por owner/admin; imutável)
drop policy if exists dev_map_import_audit_select_org on public.development_map_import_audit_logs;
create policy dev_map_import_audit_select_org
  on public.development_map_import_audit_logs for select to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists dev_map_import_audit_insert_admin on public.development_map_import_audit_logs;
create policy dev_map_import_audit_insert_admin
  on public.development_map_import_audit_logs for insert to authenticated
  with check (public.has_org_role(organization_id, array['owner', 'admin']));
