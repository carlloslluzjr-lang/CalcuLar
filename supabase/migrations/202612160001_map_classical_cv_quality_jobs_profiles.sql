-- ============================================================================
-- Migration: 202612160001_map_classical_cv_quality_jobs_profiles.sql
-- CalcuLar — Reconhecimento Automático de Mapas 100% Sem IA (Fases 2, 3 e 4)
-- ============================================================================
-- O que esta migração cria (reaproveitando development_map_imports,
-- development_maps, units e bucket privado development-maps sem duplicar):
--   1. public.map_file_quality_reports: avaliação imediata de qualidade do
--      arquivo (resolução, nitidez Laplaciana, contraste, iluminação/sombras,
--      inclinação, perspectiva, bordas cortadas, moiré, tipo de PDF e DPI).
--   2. public.map_calibration_profiles: perfis de calibração por empresa /
--      loteadora / empreendimento (sem IA), reutilizados automaticamente nas
--      próximas importações.
--   3. public.map_recognition_jobs: fila assíncrona no banco para o contêiner
--      isolado de visão computacional + OCR (sem gravar conteúdo da planta).
--   4. Colunas complementares em public.development_map_imports (ligação com
--      quality_report_id e calibration_profile_id).
--   5. Políticas RLS multiempresa estritas (anon bloqueado; owner/admin
--      importam, calibram, revisam e publicam; demais papéis apenas leem).
-- ============================================================================

-- ============================================================================
-- 1. AVALIAÇÃO DE QUALIDADE DO ARQUIVO (IMAGEM E PDF)
-- ============================================================================

create table if not exists public.map_file_quality_reports (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  import_id uuid,

  file_kind text not null
    check (file_kind in ('image', 'pdf', 'vector')),
  source_filename text not null check (length(trim(source_filename)) between 1 and 255),
  source_mime_type text,
  source_size_bytes bigint not null check (source_size_bytes > 0 and source_size_bytes <= 52428800),

  quality_grade text not null
    check (quality_grade in ('otima', 'boa', 'fraca', 'insuficiente')),
  quality_score numeric(5, 2) not null check (quality_score between 0 and 100),

  -- Métricas de imagem
  width_px integer check (width_px is null or width_px >= 0),
  height_px integer check (height_px is null or height_px >= 0),
  sharpness_laplacian numeric(12, 2),
  contrast_score numeric(6, 2),
  illumination_uniformity numeric(6, 2),
  skew_deg numeric(6, 2),
  perspective_distortion numeric(6, 2),
  clipped_borders boolean not null default false,
  moire_detected boolean not null default false,

  -- Métricas de PDF
  pdf_classification text
    check (pdf_classification is null or pdf_classification in ('vetorial', 'escaneado', 'misto')),
  page_count integer check (page_count is null or page_count >= 1),
  effective_dpi integer check (effective_dpi is null or effective_dpi >= 0),
  plan_pages_json jsonb not null default '[]'::jsonb,
  table_pages_json jsonb not null default '[]'::jsonb,

  -- Avisos práticos e decisão do administrador
  warnings_json jsonb not null default '[]'::jsonb
    check (jsonb_typeof(warnings_json) = 'array'),
  recommendations_json jsonb not null default '[]'::jsonb
    check (jsonb_typeof(recommendations_json) = 'array'),
  proceeded_despite_low_quality boolean not null default false,

  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),

  unique (organization_id, id),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, import_id)
    references public.development_map_imports(organization_id, id)
    on delete set null
);

create index if not exists map_quality_reports_org_dev_idx
  on public.map_file_quality_reports (organization_id, development_id, created_at desc);

-- ============================================================================
-- 2. PERFIS DE CALIBRAÇÃO POR EMPRESA / LOTEADORA (100% SEM IA)
-- ============================================================================

create table if not exists public.map_calibration_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid,

  name text not null check (length(trim(name)) between 2 and 120),
  developer_label text check (developer_label is null or length(trim(developer_label)) <= 120),
  layout_type text not null default 'auto'
    check (layout_type in ('auto', 'masterplan_colorido', 'cad_fundo_branco', 'foto_planta_impressa', 'pdf_vetorial')),

  -- Parâmetros geométricos e de visão computacional clássica
  params_json jsonb not null default '{
    "line_threshold": 9,
    "morph_close_px": 2,
    "min_lot_area_px": 140,
    "max_lot_area_pct": 8.0,
    "rdp_epsilon": 2.2,
    "shadow_equalize": true,
    "auto_deskew": true,
    "perspective_rectify": false,
    "ocr_whitelist": "0123456789QDLqdlm2.,-/",
    "numbering_style": "quadra_lote",
    "has_area_table": false
  }'::jsonb check (jsonb_typeof(params_json) = 'object'),

  stamp_zone_json jsonb not null default '{}'::jsonb,
  reference_lot_area_m2 numeric(12, 2) check (reference_lot_area_m2 is null or reference_lot_area_m2 > 0),
  reference_scale_m_per_px numeric(12, 6) check (reference_scale_m_per_px is null or reference_scale_m_per_px > 0),

  is_default boolean not null default false,
  usage_count integer not null default 0 check (usage_count >= 0),
  last_used_at timestamptz,

  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete set null
);

create index if not exists map_calibration_profiles_org_idx
  on public.map_calibration_profiles (organization_id, development_id, layout_type);

drop trigger if exists map_calibration_profiles_touch_updated_at on public.map_calibration_profiles;
create trigger map_calibration_profiles_touch_updated_at
  before update on public.map_calibration_profiles
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 3. FILA ASSÍNCRONA DE PROCESSAMENTO NO CONTÊINER ISOLADO (SEM CONTEÚDO)
-- ============================================================================

create table if not exists public.map_recognition_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  import_id uuid,
  quality_report_id uuid,
  calibration_profile_id uuid,

  status text not null default 'queued'
    check (status in ('queued', 'processing', 'completed', 'failed', 'canceled')),
  stage text not null default 'verificando_qualidade'
    check (stage in (
      'verificando_qualidade', 'corrigindo_imagem', 'detectando_lotes',
      'lendo_numeros', 'cruzando_cadastro', 'calculando_valores', 'concluido', 'falhou'
    )),
  progress_pct integer not null default 0 check (progress_pct between 0 and 100),

  storage_bucket text not null default 'development-maps'
    check (storage_bucket = 'development-maps'),
  storage_path text,
  derived_storage_paths_json jsonb not null default '[]'::jsonb,

  -- Parâmetros de execução isolada
  engine_mode text not null default 'classical_cv_no_ai'
    check (engine_mode in ('classical_cv_no_ai', 'vector_native', 'roi_reprocess')),
  worker_id text,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 5),
  timeout_sec integer not null default 60 check (timeout_sec between 10 and 180),
  memory_limit_mb integer not null default 2048 check (memory_limit_mb between 256 and 8192),

  processing_ms integer check (processing_ms is null or processing_ms >= 0),
  result_summary_json jsonb not null default '{}'::jsonb,
  error_code text check (error_code is null or length(error_code) <= 80),
  error_message text check (error_message is null or length(error_message) <= 400),

  retention_expires_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, import_id)
    references public.development_map_imports(organization_id, id)
    on delete set null,
  foreign key (organization_id, quality_report_id)
    references public.map_file_quality_reports(organization_id, id)
    on delete set null,
  foreign key (organization_id, calibration_profile_id)
    references public.map_calibration_profiles(organization_id, id)
    on delete set null
);

create index if not exists map_recognition_jobs_queue_idx
  on public.map_recognition_jobs (status, created_at asc)
  where status in ('queued', 'processing');

create index if not exists map_recognition_jobs_org_dev_idx
  on public.map_recognition_jobs (organization_id, development_id, created_at desc);

drop trigger if exists map_recognition_jobs_touch_updated_at on public.map_recognition_jobs;
create trigger map_recognition_jobs_touch_updated_at
  before update on public.map_recognition_jobs
  for each row execute function public.touch_updated_at();

-- ============================================================================
-- 4. COLUNAS COMPLEMENTARES EM PUBLIC.DEVELOPMENT_MAP_IMPORTS (SEM DESTRUIR DADOS)
-- ============================================================================

alter table public.development_map_imports
  add column if not exists quality_report_id uuid,
  add column if not exists calibration_profile_id uuid,
  add column if not exists recognition_engine text not null default 'classical_cv_no_ai';

-- ============================================================================
-- 5. ROW LEVEL SECURITY MULTIEMPRESA (ANON BLOQUEADO; OWNER/ADMIN ESCREVEM)
-- ============================================================================

alter table public.map_file_quality_reports enable row level security;
alter table public.map_calibration_profiles enable row level security;
alter table public.map_recognition_jobs enable row level security;

revoke all on public.map_file_quality_reports from anon;
revoke all on public.map_calibration_profiles from anon;
revoke all on public.map_recognition_jobs from anon;

-- map_file_quality_reports
drop policy if exists map_quality_reports_select on public.map_file_quality_reports;
create policy map_quality_reports_select on public.map_file_quality_reports
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_file_quality_reports.organization_id
      and m.user_id = (select auth.uid())
  ));

drop policy if exists map_quality_reports_write on public.map_file_quality_reports;
create policy map_quality_reports_write on public.map_file_quality_reports
  for all to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_file_quality_reports.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_file_quality_reports.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));

-- map_calibration_profiles
drop policy if exists map_calibration_profiles_select on public.map_calibration_profiles;
create policy map_calibration_profiles_select on public.map_calibration_profiles
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_calibration_profiles.organization_id
      and m.user_id = (select auth.uid())
  ));

drop policy if exists map_calibration_profiles_write on public.map_calibration_profiles;
create policy map_calibration_profiles_write on public.map_calibration_profiles
  for all to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_calibration_profiles.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_calibration_profiles.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));

-- map_recognition_jobs
drop policy if exists map_recognition_jobs_select on public.map_recognition_jobs;
create policy map_recognition_jobs_select on public.map_recognition_jobs
  for select to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_recognition_jobs.organization_id
      and m.user_id = (select auth.uid())
  ));

drop policy if exists map_recognition_jobs_write on public.map_recognition_jobs;
create policy map_recognition_jobs_write on public.map_recognition_jobs
  for all to authenticated
  using (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_recognition_jobs.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ))
  with check (exists (
    select 1 from public.organization_members m
    where m.organization_id = map_recognition_jobs.organization_id
      and m.user_id = (select auth.uid())
      and m.role in ('owner', 'admin')
  ));
