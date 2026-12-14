-- Migration: 202612140001_development_interactive_maps.sql
-- Fase 2 — Mapa Interativo do Espelho de Vendas & Disponibilidade (CalcuLar):
--   1. Tabela versionada public.development_maps (planta vetorial ou mapa georreferenciado,
--      escala, orientação, histórico de versões sem sobrescrever anteriores e publicação).
--   2. Tabela public.unit_map_polygons (polígonos de cada lote vinculados a public.units,
--      com bounding box indexado, suporte opcional a PostGIS e divergência de área somente informativa).
--   3. Bucket privado exclusivo 'development-maps' no Supabase Storage com isolamento multiempresa.
--   4. Políticas RLS coerentes com os papéis existentes (owner/admin editam; membros consultam;
--      anon sem acesso direto a tabelas nem ao bucket).
--   5. RPC controlada public.get_public_development_map(p_dev_id) para o link público do espelho,
--      expondo somente geometrias e metadados públicos de exibição (zero dados pessoais).

-- ============================================================================
-- 1. TABELA PUBLIC.DEVELOPMENT_MAPS (VERSIONADA POR EMPREENDIMENTO)
-- ============================================================================

create table if not exists public.development_maps (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,

  version_number integer not null default 1 check (version_number >= 1),
  version_label text check (version_label is null or length(trim(version_label)) <= 120),

  -- Modo de exibição: planta vetorial (imagem/PDF/SVG/DXF) ou mapa georreferenciado (GeoJSON/KML/KMZ + Leaflet)
  map_mode text not null default 'vector_plan'
    check (map_mode in ('vector_plan', 'georeferenced')),

  is_current boolean not null default true,
  is_published boolean not null default false,
  published_at timestamptz,

  -- Arquivo-base opcional no bucket privado 'development-maps' ({org_id}/{dev_id}/{uuid}.{ext})
  base_storage_bucket text not null default 'development-maps'
    check (base_storage_bucket = 'development-maps'),
  base_storage_path text,
  base_original_filename text check (base_original_filename is null or length(base_original_filename) <= 255),
  base_mime_type text check (base_mime_type is null or base_mime_type in (
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/svg+xml',
    'application/pdf',
    'application/geo+json',
    'application/json',
    'application/vnd.google-earth.kml+xml',
    'application/vnd.google-earth.kmz',
    'image/vnd.dxf',
    'application/dxf',
    'text/plain'
  )),
  base_size_bytes bigint check (base_size_bytes is null or (base_size_bytes > 0 and base_size_bytes <= 52428800)),

  -- Calibração da planta (modo vector_plan) e centro/projeção (modo georeferenced)
  canvas_width numeric(12, 2) not null default 1200 check (canvas_width > 0 and canvas_width <= 100000),
  canvas_height numeric(12, 2) not null default 800 check (canvas_height > 0 and canvas_height <= 100000),
  scale_meters_per_unit numeric(14, 6) check (scale_meters_per_unit is null or scale_meters_per_unit > 0),
  rotation_deg numeric(6, 2) not null default 0 check (rotation_deg between -360 and 360),
  base_opacity numeric(3, 2) not null default 0.85 check (base_opacity between 0 and 1),

  geo_center_lat numeric(10, 7) check (geo_center_lat is null or geo_center_lat between -90 and 90),
  geo_center_lng numeric(10, 7) check (geo_center_lng is null or geo_center_lng between -180 and 180),
  geo_zoom numeric(4, 1) check (geo_zoom is null or geo_zoom between 1 and 22),
  projection_srid integer not null default 4326,

  -- Relatório estruturado da última importação em lote (avisos/erros)
  import_summary jsonb not null default '{}'::jsonb,

  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  unique (organization_id, development_id, version_number),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade
);

-- Índices para listagem de histórico, versão ativa e publicação única por empreendimento
create index if not exists dev_maps_org_dev_ver_idx
  on public.development_maps (organization_id, development_id, version_number desc);

create unique index if not exists dev_maps_one_current_per_dev_idx
  on public.development_maps (development_id)
  where is_current = true;

create unique index if not exists dev_maps_one_published_per_dev_idx
  on public.development_maps (development_id)
  where is_published = true;

drop trigger if exists development_maps_touch_updated_at on public.development_maps;
create trigger development_maps_touch_updated_at
  before update on public.development_maps
  for each row
  execute function public.touch_updated_at();

-- Limpeza segura de arquivo-base no Storage ao excluir versão, somente se nenhuma outra versão referenciar o mesmo caminho
create or replace function public.cleanup_development_map_storage_on_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_still_used boolean;
begin
  if old.base_storage_path is not null then
    select exists (
      select 1
      from public.development_maps dm
      where dm.base_storage_path = old.base_storage_path
        and dm.id <> old.id
    ) into v_still_used;

    if not v_still_used then
      begin
        delete from storage.objects
        where bucket_id = old.base_storage_bucket
          and name = old.base_storage_path;
      exception when others then null;
      end;
    end if;
  end if;
  return old;
end;
$$;

drop trigger if exists development_maps_cleanup_storage_trg on public.development_maps;
create trigger development_maps_cleanup_storage_trg
  after delete on public.development_maps
  for each row
  execute function public.cleanup_development_map_storage_on_delete();

-- ============================================================================
-- 2. TABELA PUBLIC.UNIT_MAP_POLYGONS (GEOMETRIA DE CADA LOTE POR VERSÃO)
-- ============================================================================

create table if not exists public.unit_map_polygons (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  map_id uuid not null,

  -- Vínculo com public.units (pode iniciar nulo durante conferência/edição até ser vinculado)
  unit_id uuid,

  source_identifier text check (source_identifier is null or length(source_identifier) <= 120),
  label_override text check (label_override is null or length(label_override) <= 60),

  geometry_type text not null default 'polygon'
    check (geometry_type in ('polygon', 'multipolygon')),

  -- Array de vértices [[x, y], ...] (vector_plan) ou [[lng, lat], ...] (georeferenced)
  coordinates jsonb not null
    check (jsonb_typeof(coordinates) = 'array' and jsonb_array_length(coordinates) >= 3),

  centroid_x numeric(14, 6),
  centroid_y numeric(14, 6),
  bbox_min_x numeric(14, 6),
  bbox_min_y numeric(14, 6),
  bbox_max_x numeric(14, 6),
  bbox_max_y numeric(14, 6),

  -- Área calculada apenas para alerta informativo ao administrador (nunca sobrescreve units.area_total)
  calculated_area_m2 numeric(12, 2) check (calculated_area_m2 is null or calculated_area_m2 >= 0),
  area_divergence_pct numeric(8, 2),

  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade,
  foreign key (organization_id, map_id)
    references public.development_maps(organization_id, id)
    on delete cascade,
  foreign key (organization_id, unit_id)
    references public.units(organization_id, id)
    on delete set null
);

-- Índices para renderização rápida, vínculo e recorte espacial (bounding box)
create index if not exists unit_map_polygons_org_map_idx
  on public.unit_map_polygons (organization_id, map_id);

create index if not exists unit_map_polygons_org_unit_idx
  on public.unit_map_polygons (organization_id, unit_id)
  where unit_id is not null;

create index if not exists unit_map_polygons_bbox_idx
  on public.unit_map_polygons (map_id, bbox_min_x, bbox_max_x, bbox_min_y, bbox_max_y);

-- Garante que uma mesma unidade não seja vinculada duas vezes na mesma versão do mapa
create unique index if not exists unit_map_polygons_unique_unit_per_map_idx
  on public.unit_map_polygons (map_id, unit_id)
  where unit_id is not null;

drop trigger if exists unit_map_polygons_touch_updated_at on public.unit_map_polygons;
create trigger unit_map_polygons_touch_updated_at
  before update on public.unit_map_polygons
  for each row
  execute function public.touch_updated_at();

-- Índice espacial PostGIS opcional (habilitado automaticamente apenas se a extensão postgis já estiver ativa no projeto)
do $$
begin
  if exists (select 1 from pg_extension where extname = 'postgis') then
    execute 'alter table public.unit_map_polygons add column if not exists geom geometry(Geometry, 4326)';
    execute 'create index if not exists unit_map_polygons_geom_gist_idx on public.unit_map_polygons using gist (geom)';
  end if;
exception when others then
  -- Projeto sem PostGIS: mantém índices B-tree de bounding box sem bloquear a migração
  null;
end $$;

-- ============================================================================
-- 3. RLS MULTIEMPRESA (TABELAS DE MAPAS E POLÍGONOS)
-- ============================================================================

alter table public.development_maps enable row level security;
alter table public.unit_map_polygons enable row level security;

-- development_maps: leitura apenas por membros da mesma empresa; escrita apenas owner/admin
drop policy if exists dev_maps_select_org on public.development_maps;
create policy dev_maps_select_org
  on public.development_maps
  for select
  to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists dev_maps_insert_admin on public.development_maps;
create policy dev_maps_insert_admin
  on public.development_maps
  for insert
  to authenticated
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

drop policy if exists dev_maps_update_admin on public.development_maps;
create policy dev_maps_update_admin
  on public.development_maps
  for update
  to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']))
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

drop policy if exists dev_maps_delete_admin on public.development_maps;
create policy dev_maps_delete_admin
  on public.development_maps
  for delete
  to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']));

-- unit_map_polygons: leitura apenas por membros da mesma empresa; escrita apenas owner/admin
drop policy if exists unit_map_polygons_select_org on public.unit_map_polygons;
create policy unit_map_polygons_select_org
  on public.unit_map_polygons
  for select
  to authenticated
  using (public.is_org_member(organization_id));

drop policy if exists unit_map_polygons_insert_admin on public.unit_map_polygons;
create policy unit_map_polygons_insert_admin
  on public.unit_map_polygons
  for insert
  to authenticated
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

drop policy if exists unit_map_polygons_update_admin on public.unit_map_polygons;
create policy unit_map_polygons_update_admin
  on public.unit_map_polygons
  for update
  to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']))
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

drop policy if exists unit_map_polygons_delete_admin on public.unit_map_polygons;
create policy unit_map_polygons_delete_admin
  on public.unit_map_polygons
  for delete
  to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']));

-- Revoga acesso direto de anon nas tabelas (o espelho público usa apenas RPC controlada)
revoke all on public.development_maps from anon;
revoke all on public.unit_map_polygons from anon;

-- ============================================================================
-- 4. STORAGE BUCKET EXCLUSIVO 'development-maps' (PRIVADO + MULTIEMPRESA)
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'development-maps',
  'development-maps',
  false,
  52428800,
  array[
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/svg+xml',
    'application/pdf',
    'application/geo+json',
    'application/json',
    'application/vnd.google-earth.kml+xml',
    'application/vnd.google-earth.kmz',
    'image/vnd.dxf',
    'application/dxf',
    'text/plain'
  ]
)
on conflict (id) do update
set public = false,
    file_size_limit = 52428800,
    allowed_mime_types = excluded.allowed_mime_types;

-- Caminho obrigatório: {organization_id}/{development_id}/{uuid}.{ext}
drop policy if exists dev_maps_storage_select_org on storage.objects;
create policy dev_maps_storage_select_org
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'development-maps'
    and array_length(storage.foldername(name), 1) >= 2
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.is_org_member(((storage.foldername(name))[1])::uuid)
  );

drop policy if exists dev_maps_storage_insert_admin on storage.objects;
create policy dev_maps_storage_insert_admin
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'development-maps'
    and array_length(storage.foldername(name), 1) >= 2
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.has_org_role(((storage.foldername(name))[1])::uuid, array['owner', 'admin'])
  );

drop policy if exists dev_maps_storage_update_admin on storage.objects;
create policy dev_maps_storage_update_admin
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = 'development-maps'
    and array_length(storage.foldername(name), 1) >= 2
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.has_org_role(((storage.foldername(name))[1])::uuid, array['owner', 'admin'])
  )
  with check (
    bucket_id = 'development-maps'
    and array_length(storage.foldername(name), 1) >= 2
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.has_org_role(((storage.foldername(name))[1])::uuid, array['owner', 'admin'])
  );

drop policy if exists dev_maps_storage_delete_admin on storage.objects;
create policy dev_maps_storage_delete_admin
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'development-maps'
    and array_length(storage.foldername(name), 1) >= 2
    and (storage.foldername(name))[1] ~* '^[0-9a-f-]{36}$'
    and public.has_org_role(((storage.foldername(name))[1])::uuid, array['owner', 'admin'])
  );

-- ============================================================================
-- 5. RPCS DE PUBLICAÇÃO, ROLLBACK DE VERSÃO E CONSULTA PÚBLICA CONTROLADA
-- ============================================================================

create or replace function public.publish_development_map_version(
  p_map_id uuid,
  p_publish boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_map record;
begin
  select id, organization_id, development_id, version_number
  into v_map
  from public.development_maps
  where id = p_map_id;

  if not found then
    raise exception 'Versão do mapa não encontrada.';
  end if;

  if not public.has_org_role(v_map.organization_id, array['owner', 'admin']) then
    raise exception 'Apenas proprietários e administradores podem publicar ou ocultar o mapa do empreendimento.';
  end if;

  if p_publish then
    update public.development_maps
    set is_published = false, updated_by = auth.uid()
    where development_id = v_map.development_id
      and is_published = true
      and id <> v_map.id;

    update public.development_maps
    set is_published = true,
        published_at = now(),
        updated_by = auth.uid()
    where id = v_map.id;
  else
    update public.development_maps
    set is_published = false,
        updated_by = auth.uid()
    where id = v_map.id;
  end if;

  return jsonb_build_object(
    'map_id', v_map.id,
    'version_number', v_map.version_number,
    'is_published', p_publish
  );
end;
$$;

grant execute on function public.publish_development_map_version(uuid, boolean) to authenticated;

create or replace function public.rollback_development_map_version(p_map_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_src record;
  v_next_ver integer;
  v_new_id uuid;
begin
  select *
  into v_src
  from public.development_maps
  where id = p_map_id;

  if not found then
    raise exception 'Versão de origem não encontrada.';
  end if;

  if not public.has_org_role(v_src.organization_id, array['owner', 'admin']) then
    raise exception 'Apenas proprietários e administradores podem restaurar versões do mapa.';
  end if;

  select coalesce(max(version_number), 0) + 1
  into v_next_ver
  from public.development_maps
  where development_id = v_src.development_id;

  update public.development_maps
  set is_current = false, updated_by = auth.uid()
  where development_id = v_src.development_id
    and is_current = true;

  insert into public.development_maps (
    organization_id, development_id, version_number, version_label,
    map_mode, is_current, is_published,
    base_storage_bucket, base_storage_path, base_original_filename, base_mime_type, base_size_bytes,
    canvas_width, canvas_height, scale_meters_per_unit, rotation_deg, base_opacity,
    geo_center_lat, geo_center_lng, geo_zoom, projection_srid, import_summary,
    created_by, updated_by
  )
  values (
    v_src.organization_id, v_src.development_id, v_next_ver,
    coalesce('Restaurado da v' || v_src.version_number, 'Restaurado'),
    v_src.map_mode, true, false,
    v_src.base_storage_bucket, v_src.base_storage_path, v_src.base_original_filename, v_src.base_mime_type, v_src.base_size_bytes,
    v_src.canvas_width, v_src.canvas_height, v_src.scale_meters_per_unit, v_src.rotation_deg, v_src.base_opacity,
    v_src.geo_center_lat, v_src.geo_center_lng, v_src.geo_zoom, v_src.projection_srid, v_src.import_summary,
    auth.uid(), auth.uid()
  )
  returning id into v_new_id;

  insert into public.unit_map_polygons (
    organization_id, development_id, map_id, unit_id,
    source_identifier, label_override, geometry_type, coordinates,
    centroid_x, centroid_y, bbox_min_x, bbox_min_y, bbox_max_x, bbox_max_y,
    calculated_area_m2, area_divergence_pct, created_by
  )
  select
    organization_id, development_id, v_new_id, unit_id,
    source_identifier, label_override, geometry_type, coordinates,
    centroid_x, centroid_y, bbox_min_x, bbox_min_y, bbox_max_x, bbox_max_y,
    calculated_area_m2, area_divergence_pct, auth.uid()
  from public.unit_map_polygons
  where map_id = v_src.id;

  return jsonb_build_object(
    'new_map_id', v_new_id,
    'version_number', v_next_ver,
    'restored_from_version', v_src.version_number
  );
end;
$$;

grant execute on function public.rollback_development_map_version(uuid) to authenticated;

-- RPC pública controlada: devolve APENAS o mapa publicado e polígonos vinculados, sem nenhum dado pessoal
create or replace function public.get_public_development_map(p_dev_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_map record;
  v_polygons jsonb;
begin
  select
    dm.id, dm.development_id, dm.version_number, dm.map_mode,
    dm.canvas_width, dm.canvas_height, dm.scale_meters_per_unit,
    dm.rotation_deg, dm.base_opacity,
    dm.geo_center_lat, dm.geo_center_lng, dm.geo_zoom, dm.projection_srid,
    dm.published_at
  into v_map
  from public.development_maps dm
  join public.developments d on d.id = dm.development_id
  where dm.development_id = p_dev_id
    and dm.is_published = true
    and (d.archived = false or d.archived is null)
  order by dm.version_number desc
  limit 1;

  if not found then
    return jsonb_build_object('has_published_map', false);
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'unit_id', p.unit_id,
        'label_override', p.label_override,
        'geometry_type', p.geometry_type,
        'coordinates', p.coordinates,
        'centroid_x', p.centroid_x,
        'centroid_y', p.centroid_y
      )
    ),
    '[]'::jsonb
  )
  into v_polygons
  from public.unit_map_polygons p
  where p.map_id = v_map.id
    and p.unit_id is not null;

  return jsonb_build_object(
    'has_published_map', true,
    'map', jsonb_build_object(
      'id', v_map.id,
      'development_id', v_map.development_id,
      'version_number', v_map.version_number,
      'map_mode', v_map.map_mode,
      'canvas_width', v_map.canvas_width,
      'canvas_height', v_map.canvas_height,
      'scale_meters_per_unit', v_map.scale_meters_per_unit,
      'rotation_deg', v_map.rotation_deg,
      'base_opacity', v_map.base_opacity,
      'geo_center_lat', v_map.geo_center_lat,
      'geo_center_lng', v_map.geo_center_lng,
      'geo_zoom', v_map.geo_zoom,
      'projection_srid', v_map.projection_srid,
      'published_at', v_map.published_at
    ),
    'polygons', v_polygons
  );
end;
$$;

grant execute on function public.get_public_development_map(uuid) to anon, authenticated;
