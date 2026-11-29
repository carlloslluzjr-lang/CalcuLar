-- Migration: 202611290001_public_development_showcase.sql
-- Adiciona suporte a consulta pública (somente leitura / contemplação) de empreendimentos e unidades

-- 1. Política de leitura pública (anon e authenticated) para empreendimentos não arquivados
create policy if not exists developments_read_public
  on public.developments
  for select
  to anon, authenticated
  using (archived = false or archived is null);

-- 2. Política de leitura pública (anon e authenticated) para unidades
create policy if not exists units_read_public
  on public.units
  for select
  to anon, authenticated
  using (
    exists (
      select 1 from public.developments d
      where d.id = units.development_id
        and (d.archived = false or d.archived is null)
    )
  );

-- 3. Função RPC para retornar os dados públicos do empreendimento e seu espelho de unidades
create or replace function public.get_public_development_units(p_dev_id uuid)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_dev record;
  v_units jsonb;
  v_org record;
  v_result jsonb;
begin
  -- Buscar o empreendimento
  select id, organization_id, name, product_type, stage, address, city, state, description, units_count, reference_value
  into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    return jsonb_build_object('error', 'Empreendimento não encontrado ou arquivado.');
  end if;

  -- Buscar dados da organização/incorporadora (nome e marca)
  select name, brand_color, brand_logo_data_url
  into v_org
  from public.organizations
  where id = v_dev.organization_id;

  -- Buscar todas as unidades do empreendimento em formato JSON
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', u.id,
        'unit_number', u.unit_number,
        'block', u.block,
        'category', u.category,
        'area_built', u.area_built,
        'area_total', u.area_total,
        'base_price', u.base_price,
        'price_per_meter', u.price_per_meter,
        'status', u.status,
        'allow_fractional', u.allow_fractional,
        'min_fractional_area', u.min_fractional_area,
        'features', u.features,
        'notes', u.notes,
        'images', u.images
      ) order by u.block asc nulls last, u.unit_number asc
    ),
    '[]'::jsonb
  )
  into v_units
  from public.units u
  where u.development_id = p_dev_id;

  -- Montar objeto de resposta completo
  v_result := jsonb_build_object(
    'development', jsonb_build_object(
      'id', v_dev.id,
      'name', v_dev.name,
      'product_type', v_dev.product_type,
      'stage', v_dev.stage,
      'address', v_dev.address,
      'city', v_dev.city,
      'state', v_dev.state,
      'description', v_dev.description,
      'units_count', v_dev.units_count,
      'reference_value', v_dev.reference_value,
      'company_name', coalesce(v_org.name, 'CalcuLar'),
      'brand_color', coalesce(v_org.brand_color, '#1468d4'),
      'logo_url', v_org.brand_logo_data_url
    ),
    'units', v_units,
    'timestamp', now()
  );

  return v_result;
end;
$$;

-- Conceder permissão de execução aos papéis anon e authenticated
grant execute on function public.get_public_development_units(uuid) to anon, authenticated;
