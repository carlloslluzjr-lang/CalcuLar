-- Migration: 202611290002_fix_public_showcase_privacy.sql
-- Segurança e LGPD: Remove o campo interno e confidencial 'notes' da RPC pública de contemplação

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
  -- Buscar o empreendimento público
  select id, organization_id, name, product_type, stage, address, city, state, description, units_count, reference_value
  into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    return jsonb_build_object('error', 'Empreendimento não encontrado ou arquivado.');
  end if;

  -- Buscar dados institucionais da organização/incorporadora
  select name, brand_color, brand_logo_data_url
  into v_org
  from public.organizations
  where id = v_dev.organization_id;

  -- Buscar unidades do empreendimento sem expor 'notes' internas confidenciais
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
        'images', u.images
      ) order by u.block asc nulls last, u.unit_number asc
    ),
    '[]'::jsonb
  )
  into v_units
  from public.units u
  where u.development_id = p_dev_id;

  -- Montar objeto de resposta protegido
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

grant execute on function public.get_public_development_units(uuid) to anon, authenticated;
