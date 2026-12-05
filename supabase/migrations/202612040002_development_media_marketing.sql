-- Migration: 202612040002_development_media_marketing.sql
-- Módulo de Marketing e Mídias dos Empreendimentos (CalcuLar):
--   1. Campos de marketing em public.developments (reaproveitando description e address existentes).
--   2. Tabela public.development_media com categorias, ordem, capa única, links externos, visibilidade pública opcional e RLS multiempresa.
--   3. Bucket privado exclusivo 'development-media' (separado de unit-images, contracts e client-documents).
--   4. Limpeza automática de arquivo + miniatura no Storage ao excluir mídia (sem órfãos), preservando mídias ao arquivar empreendimento.
--   5. Atualização de get_public_development_units para expor capa/mídias públicas SOMENTE quando expose_public_media = true.

-- ============================================================================
-- 1. CAMPOS DE MARKETING EM PUBLIC.DEVELOPMENTS (REAPROVEITA DESCRIPTION/ADDRESS)
-- ============================================================================

alter table public.developments
  add column if not exists marketing_highlights jsonb not null default '[]'::jsonb,
  add column if not exists location_references text,
  add column if not exists broker_notes text,
  add column if not exists external_video_url text,
  add column if not exists virtual_tour_url text,
  add column if not exists expose_public_media boolean not null default false,
  add column if not exists media_share_ttl_hours integer not null default 72
    check (media_share_ttl_hours between 1 and 720);

-- Atualiza trigger de proteção em developments para também restringir visibilidade pública de mídias a owner/admin
create or replace function public.guard_development_docs_config_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    return new;
  end if;

  if (new.required_documents_config is distinct from old.required_documents_config
      or new.expose_public_media is distinct from old.expose_public_media
      or new.media_share_ttl_hours is distinct from old.media_share_ttl_hours)
     and not public.has_org_role(old.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem alterar configurações de documentos ou visibilidade de mídias do empreendimento.';
  end if;

  return new;
end;
$$;

-- ============================================================================
-- 2. TABELA PUBLIC.DEVELOPMENT_MEDIA
-- ============================================================================

create table if not exists public.development_media (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,

  category text not null check (category in (
    'fotos',
    'videos',
    'apresentacoes',
    'folders_books',
    'tabelas_plantas',
    'outros_documentos'
  )),
  title text not null check (length(trim(title)) between 1 and 160),
  description text,

  -- Armazenamento exclusivo no bucket privado 'development-media' (UUID sem dados pessoais)
  storage_bucket text not null default 'development-media' check (storage_bucket = 'development-media'),
  storage_path text unique,
  thumbnail_path text,
  original_filename text,
  mime_type text check (mime_type is null or mime_type in (
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'video/mp4',
    'video/quicktime'
  )),
  file_size_bytes bigint check (file_size_bytes is null or (file_size_bytes > 0 and file_size_bytes <= 104857600)),
  magic_bytes_verified boolean not null default false,

  -- Alternativa para vídeo externo (YouTube, Vimeo ou Google Drive)
  external_url text check (external_url is null or external_url ~* '^https?://'),

  display_order integer not null default 0,
  is_cover boolean not null default false,
  is_public boolean not null default false,
  status text not null default 'ativa' check (status in ('ativa', 'arquivada')),

  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  -- Exige arquivo no Storage OU link externo em vídeos
  constraint development_media_source_chk check (
    (storage_path is not null and mime_type is not null)
    or (external_url is not null and category = 'videos')
  ),

  unique (organization_id, id),
  foreign key (organization_id, development_id)
    references public.developments(organization_id, id)
    on delete cascade
);

-- Índices para listagem, filtros e ordenação
create index if not exists dev_media_org_dev_cat_order_idx
  on public.development_media(organization_id, development_id, category, display_order asc, created_at desc)
  where status = 'ativa';

create index if not exists dev_media_org_dev_cover_idx
  on public.development_media(organization_id, development_id)
  where is_cover = true and status = 'ativa';

-- Garante no máximo 1 imagem de capa ativa por empreendimento
create unique index if not exists dev_media_one_cover_per_dev_idx
  on public.development_media(development_id)
  where is_cover = true and status = 'ativa';

drop trigger if exists development_media_touch_updated_at on public.development_media;
create trigger development_media_touch_updated_at
  before update on public.development_media
  for each row
  execute function public.touch_updated_at();

-- Limpeza automática de arquivo + miniatura no Storage quando a mídia é excluída (evita órfãos)
-- Nota: ao arquivar um empreendimento (archived = true), nenhum DELETE ocorre e todas as mídias são preservadas.
create or replace function public.cleanup_development_media_storage_on_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.storage_path is not null then
    begin
      delete from storage.objects where bucket_id = old.storage_bucket and name = old.storage_path;
    exception when others then null;
    end;
  end if;
  if old.thumbnail_path is not null then
    begin
      delete from storage.objects where bucket_id = old.storage_bucket and name = old.thumbnail_path;
    exception when others then null;
    end;
  end if;
  return old;
end;
$$;

drop trigger if exists development_media_cleanup_storage on public.development_media;
create trigger development_media_cleanup_storage
  after delete on public.development_media
  for each row
  execute function public.cleanup_development_media_storage_on_delete();

-- ============================================================================
-- 3. RLS MULTIEMPRESA PARA PUBLIC.DEVELOPMENT_MEDIA
-- ============================================================================

alter table public.development_media enable row level security;

revoke all on public.development_media from public, anon;
grant select, insert, update, delete on public.development_media to authenticated;

-- Todos os membros da empresa (corretores, gestores, consulta, admins) podem consultar mídias da própria empresa
drop policy if exists development_media_read_member on public.development_media;
create policy development_media_read_member on public.development_media
  for select to authenticated
  using (public.is_org_member(organization_id));

-- Apenas proprietários e administradores enviam, editam, reordenam, definem capa ou excluem mídias
drop policy if exists development_media_insert_admin on public.development_media;
create policy development_media_insert_admin on public.development_media
  for insert to authenticated
  with check (
    public.has_org_role(organization_id, array['owner', 'admin'])
    and (created_by is null or created_by = (select auth.uid()))
  );

drop policy if exists development_media_update_admin on public.development_media;
create policy development_media_update_admin on public.development_media
  for update to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']))
  with check (public.has_org_role(organization_id, array['owner', 'admin']));

drop policy if exists development_media_delete_admin on public.development_media;
create policy development_media_delete_admin on public.development_media
  for delete to authenticated
  using (public.has_org_role(organization_id, array['owner', 'admin']));

-- ============================================================================
-- 4. BUCKET PRIVADO EXCLUSIVO: development-media (ISOLADO DE UNIT-IMAGES E CLIENT-DOCUMENTS)
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'development-media',
  'development-media',
  false,
  52428800, -- 50 MB (ajustável conforme plano Supabase; vídeos maiores devem usar link externo)
  array[
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'video/mp4',
    'video/quicktime'
  ]
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Caminho obrigatório: <organization_id>/<development_id>/<uuid>.<ext> (e thumbs/<uuid>.webp)
-- Somente membros autenticados da mesma empresa leem; somente owner/admin enviam, substituem ou apagam. ZERO acesso anon.
drop policy if exists "Dev Media Read Member" on storage.objects;
create policy "Dev Media Read Member" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'development-media'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.is_org_member(public.try_parse_uuid((storage.foldername(name))[1]))
  );

drop policy if exists "Dev Media Insert Admin" on storage.objects;
create policy "Dev Media Insert Admin" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'development-media'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner', 'admin'])
  );

drop policy if exists "Dev Media Update Admin" on storage.objects;
create policy "Dev Media Update Admin" on storage.objects
  for update to authenticated
  using (
    bucket_id = 'development-media'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner', 'admin'])
  );

drop policy if exists "Dev Media Delete Admin" on storage.objects;
create policy "Dev Media Delete Admin" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'development-media'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner', 'admin'])
  );

-- ============================================================================
-- 5. RPCs CONTROLADAS: DEFINIR CAPA ATÔMICA E REORDENAR MÍDIAS
-- ============================================================================

create or replace function public.set_development_cover_media(p_media_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_m public.development_media%rowtype;
begin
  if v_uid is null then raise exception 'Autenticação obrigatória.'; end if;

  select * into v_m from public.development_media where id = p_media_id for update;
  if not found then raise exception 'Mídia não encontrada.'; end if;
  if not public.has_org_role(v_m.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem definir a imagem de capa.';
  end if;
  if v_m.category <> 'fotos' then
    raise exception 'Apenas imagens da categoria Fotos podem ser definidas como capa.';
  end if;

  update public.development_media
  set is_cover = false, updated_at = now()
  where development_id = v_m.development_id
    and is_cover = true
    and id <> v_m.id;

  update public.development_media
  set is_cover = true, updated_at = now()
  where id = v_m.id;

  return jsonb_build_object('media_id', v_m.id, 'development_id', v_m.development_id, 'is_cover', true);
end;
$$;

revoke all on function public.set_development_cover_media(uuid) from public, anon;
grant execute on function public.set_development_cover_media(uuid) to authenticated;

create or replace function public.reorder_development_media(
  p_development_id uuid,
  p_ordered_ids uuid[]
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_org_id uuid;
  v_idx integer := 1;
  v_mid uuid;
begin
  if v_uid is null then raise exception 'Autenticação obrigatória.'; end if;

  select organization_id into v_org_id from public.developments where id = p_development_id;
  if v_org_id is null then raise exception 'Empreendimento não encontrado.'; end if;
  if not public.has_org_role(v_org_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem reordenar mídias.';
  end if;

  foreach v_mid in array p_ordered_ids loop
    update public.development_media
    set display_order = v_idx, updated_at = now()
    where id = v_mid
      and development_id = p_development_id
      and organization_id = v_org_id;
    v_idx := v_idx + 1;
  end loop;

  return true;
end;
$$;

revoke all on function public.reorder_development_media(uuid, uuid[]) from public, anon;
grant execute on function public.reorder_development_media(uuid, uuid[]) to authenticated;

-- ============================================================================
-- 6. ESPELHO PÚBLICO: EXPÕE MÍDIAS PÚBLICAS SOMENTE SE EXPOSE_PUBLIC_MEDIA = TRUE
-- ============================================================================

create or replace function public.get_public_development_units(p_dev_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dev record;
  v_units jsonb;
  v_org record;
  v_public_media jsonb := '[]'::jsonb;
begin
  perform public.expire_overdue_unit_reservations();

  select
    id, organization_id, name, product_type, stage, address, city, state,
    description, units_count, reference_value, reservation_duration_hours,
    review_deadline_hours, require_broker_creci, public_showcase_token,
    block_label, unit_label, whatsapp_number, required_documents_config,
    marketing_highlights, location_references, external_video_url, virtual_tour_url,
    expose_public_media
  into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    return jsonb_build_object('error', 'Empreendimento não encontrado ou arquivado.');
  end if;

  select name, brand_color, brand_logo_data_url, default_reservation_hours, default_review_hours
  into v_org
  from public.organizations
  where id = v_dev.organization_id;

  -- Mídias públicas: desligado por padrão; retorna apenas itens explicitamente marcados como is_public = true
  if coalesce(v_dev.expose_public_media, false) then
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', m.id,
          'category', m.category,
          'title', m.title,
          'description', m.description,
          'mime_type', m.mime_type,
          'external_url', m.external_url,
          'is_cover', m.is_cover,
          'display_order', m.display_order
        ) order by m.is_cover desc, m.display_order asc, m.created_at desc
      ),
      '[]'::jsonb
    )
    into v_public_media
    from public.development_media m
    where m.development_id = v_dev.id
      and m.organization_id = v_dev.organization_id
      and m.status = 'ativa'
      and m.is_public = true;
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', u.id,
        'unit_number', u.unit_number,
        'block', u.block,
        'quadra', u.quadra,
        'lote', u.lote,
        'category', u.category,
        'area_built', u.area_built,
        'area_total', u.area_total,
        'base_price', u.base_price,
        'price_per_meter', u.price_per_meter,
        'status', u.status,
        'reserved_until', u.reserved_until,
        'allow_fractional', u.allow_fractional,
        'min_fractional_area', u.min_fractional_area,
        'features', u.features,
        'images', u.images
      ) order by u.quadra asc nulls last, u.lote asc nulls last, u.block asc nulls last, u.unit_number asc
    ),
    '[]'::jsonb
  )
  into v_units
  from public.units u
  where u.development_id = p_dev_id
    and (u.active = true or u.active is null);

  return jsonb_build_object(
    'development', jsonb_build_object(
      'id', v_dev.id,
      'name', v_dev.name,
      'product_type', v_dev.product_type,
      'stage', v_dev.stage,
      'address', v_dev.address,
      'city', v_dev.city,
      'state', v_dev.state,
      'description', v_dev.description,
      'marketing_highlights', coalesce(v_dev.marketing_highlights, '[]'::jsonb),
      'location_references', v_dev.location_references,
      'external_video_url', v_dev.external_video_url,
      'virtual_tour_url', v_dev.virtual_tour_url,
      'expose_public_media', coalesce(v_dev.expose_public_media, false),
      'public_media', v_public_media,
      'units_count', v_dev.units_count,
      'reference_value', v_dev.reference_value,
      'reservation_duration_hours', coalesce(v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24),
      'review_deadline_hours', coalesce(v_dev.review_deadline_hours, v_org.default_review_hours, 4),
      'require_broker_creci', coalesce(v_dev.require_broker_creci, false),
      'public_showcase_token', v_dev.public_showcase_token,
      'required_documents_config', v_dev.required_documents_config,
      'block_label', coalesce(v_dev.block_label, 'Quadra'),
      'unit_label', coalesce(v_dev.unit_label, 'Lote'),
      'whatsapp_number', v_dev.whatsapp_number,
      'company_name', coalesce(v_org.name, 'CalcuLar'),
      'brand_color', coalesce(v_org.brand_color, '#1468d4'),
      'logo_url', v_org.brand_logo_data_url
    ),
    'units', v_units,
    'timestamp', now()
  );
end;
$$;

grant execute on function public.get_public_development_units(uuid) to anon, authenticated;

comment on table public.development_media is 'Mídias e materiais de marketing dos empreendimentos (fotos, vídeos, apresentações, folders, tabelas e PDFs), isolados por empresa no bucket privado development-media.';
