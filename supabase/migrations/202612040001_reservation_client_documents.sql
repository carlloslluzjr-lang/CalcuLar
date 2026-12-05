-- Migration: 202612040001_reservation_client_documents.sql
-- Documentos obrigatórios do cliente na solicitação de reserva (Espelho de Vendas & Painel do Gestor):
--   1. Configuração de documentos obrigatórios e política de retenção LGPD por empreendimento (owner/admin).
--   2. Tabela public.reservation_documents (com suporte a múltiplos compradores / renda composta).
--   3. Tabela public.reservation_document_audit_logs (auditoria LGPD de visualização, conferência, download e exclusão).
--   4. Bucket privado exclusivo 'client-documents' (ZERO acesso anon; caminhos com UUID sem nome/CPF).
--   5. Atualização das RPCs (get_public_development_units, submit_reservation_request, manage_unit_reservation,
--      get_reservation_request_status, resubmit_returned_reservation_request) + novas RPCs de conferência e retenção.
--   6. Limpeza automática de arquivos órfãos e retenção LGPD via pg_cron.

-- ============================================================================
-- 1. CONFIGURAÇÃO DE DOCUMENTOS E RETENÇÃO LGPD POR EMPREENDIMENTO
-- ============================================================================

alter table public.developments
  add column if not exists required_documents_config jsonb not null default '{
    "max_file_size_mb": 10,
    "max_total_size_mb": 35,
    "allow_co_buyer_docs": false,
    "retention_days_closed": 30,
    "orphan_cleanup_hours": 24,
    "items": [
      {
        "type": "identidade",
        "label": "Documento de identificação (RG, CPF ou CNH)",
        "hint": "Anexe frente e verso em 1 ou 2 arquivos (PDF, JPG ou PNG).",
        "required": true,
        "min_files": 1,
        "max_files": 2
      },
      {
        "type": "comprovante_residencia",
        "label": "Comprovante de residência",
        "hint": "Conta recente emitida há no máximo 90 dias (água, luz, internet ou telefone).",
        "required": true,
        "min_files": 1,
        "max_files": 2
      },
      {
        "type": "comprovante_renda",
        "label": "Comprovante de renda",
        "hint": "Holerite, extrato bancário, declaração de IRPF, pró-labore ou equivalente (múltiplos arquivos permitidos).",
        "required": true,
        "min_files": 1,
        "max_files": 5
      }
    ]
  }'::jsonb;

-- Garante que apenas owner/admin podem alterar required_documents_config em developments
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

  if (new.required_documents_config is distinct from old.required_documents_config)
     and not public.has_org_role(old.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem alterar a configuração de documentos obrigatórios do empreendimento.';
  end if;

  return new;
end;
$$;

drop trigger if exists developments_guard_docs_config on public.developments;
create trigger developments_guard_docs_config
  before update on public.developments
  for each row
  execute function public.guard_development_docs_config_update();

-- ============================================================================
-- 2. TABELA DE DOCUMENTOS DA SOLICITAÇÃO DE RESERVA (MULTICOMPRADOR + LGPD)
-- ============================================================================

alter table public.unit_reservations
  add column if not exists documents_lgpd_consent boolean not null default false,
  add column if not exists documents_override_used boolean not null default false,
  add column if not exists documents_override_reason text;

create table if not exists public.reservation_documents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  development_id uuid not null,
  unit_id uuid not null,
  reservation_id uuid,
  customer_id uuid,
  upload_session_id uuid not null,
  session_secret_hash text,

  -- Estrutura preparada para titular, cônjuge ou comprador adicional (renda composta)
  buyer_slot smallint not null default 1 check (buyer_slot between 1 and 4),
  buyer_label text not null default 'Titular' check (length(trim(buyer_label)) between 2 and 80),

  -- Tipo e metadados do arquivo (ZERO nome ou CPF no storage_path)
  document_type text not null
    check (document_type in ('identidade','comprovante_residencia','comprovante_renda','estado_civil','fgts_extrato','outro')),
  document_label text,
  document_side text check (document_side is null or document_side in ('frente','verso','unico')),
  storage_bucket text not null default 'client-documents' check (storage_bucket = 'client-documents'),
  storage_path text not null unique,
  original_filename text not null check (length(trim(original_filename)) between 1 and 255),
  mime_type text not null check (mime_type in ('application/pdf','image/jpeg','image/png')),
  file_size_bytes bigint not null check (file_size_bytes > 0 and file_size_bytes <= 10485760),
  sha256_hex text,

  -- Estado de compromisso e validação de conteúdo real (magic bytes)
  magic_bytes_verified boolean not null default false,
  is_committed boolean not null default false,

  -- Conferência pelo gestor
  review_status text not null default 'pendente'
    check (review_status in ('pendente','conferido','ilegivel','incorreto','substituido','excluido')),
  review_notes text,
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  resubmission_requested boolean not null default false,
  replaced_by_document_id uuid references public.reservation_documents(id) on delete set null,

  -- Retenção LGPD e exclusão auditável
  deleted_at timestamptz,
  deleted_by uuid references auth.users(id) on delete set null,
  deletion_reason text,
  retention_expires_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (organization_id, id),
  foreign key (organization_id, development_id) references public.developments(organization_id, id) on delete cascade,
  foreign key (organization_id, unit_id) references public.units(organization_id, id) on delete cascade,
  foreign key (organization_id, reservation_id) references public.unit_reservations(organization_id, id) on delete cascade,
  foreign key (organization_id, customer_id) references public.customers(organization_id, id) on delete set null
);

create index if not exists res_docs_org_reservation_idx
  on public.reservation_documents(organization_id, reservation_id, document_type)
  where deleted_at is null;

create index if not exists res_docs_upload_session_idx
  on public.reservation_documents(upload_session_id, is_committed)
  where deleted_at is null;

create index if not exists res_docs_orphan_cleanup_idx
  on public.reservation_documents(created_at)
  where is_committed = false and deleted_at is null;

create index if not exists res_docs_retention_idx
  on public.reservation_documents(retention_expires_at)
  where retention_expires_at is not null and deleted_at is null;

drop trigger if exists reservation_documents_touch_updated_at on public.reservation_documents;
create trigger reservation_documents_touch_updated_at
  before update on public.reservation_documents
  for each row
  execute function public.touch_updated_at();

-- ============================================================================
-- 3. TABELA DE AUDITORIA LGPD DOS DOCUMENTOS (SEM CONTEÚDO OU PII SENSÍVEL)
-- ============================================================================

create table if not exists public.reservation_document_audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  reservation_id uuid,
  document_id uuid references public.reservation_documents(id) on delete set null,
  action text not null check (action in (
    'uploaded','verified','viewed','downloaded',
    'reviewed_conferido','reviewed_ilegivel','reviewed_incorreto',
    'returned_for_resubmission','resubmitted','deleted','orphan_purged','retention_purged'
  )),
  actor_user_id uuid references auth.users(id) on delete set null,
  actor_label text not null,
  details text,
  created_at timestamptz not null default now()
);

create index if not exists res_doc_audit_org_res_idx
  on public.reservation_document_audit_logs(organization_id, reservation_id, created_at desc);

create index if not exists res_doc_audit_doc_idx
  on public.reservation_document_audit_logs(document_id, created_at desc);

-- ============================================================================
-- 4. RLS MULTI-EMPRESA PARA RESERVATION_DOCUMENTS E AUDIT_LOGS
-- ============================================================================

alter table public.reservation_documents enable row level security;
alter table public.reservation_document_audit_logs enable row level security;

revoke all on public.reservation_documents from public, anon;
revoke all on public.reservation_document_audit_logs from public, anon;
grant select on public.reservation_documents, public.reservation_document_audit_logs to authenticated;

-- Leitura de documentos: owner/admin/manager/viewer da mesma empresa (ou broker apenas nas próprias reservas)
drop policy if exists reservation_documents_read_role on public.reservation_documents;
create policy reservation_documents_read_role on public.reservation_documents
  for select to authenticated
  using (
    deleted_at is null
    and is_committed = true
    and (
      public.has_org_role(organization_id, array['owner','admin','manager','viewer'])
      or (
        public.has_org_role(organization_id, array['broker'])
        and exists (
          select 1 from public.unit_reservations r
          where r.id = reservation_documents.reservation_id
            and r.organization_id = reservation_documents.organization_id
            and (r.broker_user_id = (select auth.uid()) or r.created_by = (select auth.uid()))
        )
      )
    )
  );

-- Leitura do log de auditoria LGPD: apenas owner/admin/manager da mesma empresa
drop policy if exists reservation_doc_audit_read_manager on public.reservation_document_audit_logs;
create policy reservation_doc_audit_read_manager on public.reservation_document_audit_logs
  for select to authenticated
  using (public.has_org_role(organization_id, array['owner','admin','manager']));

-- ============================================================================
-- 5. BUCKET PRIVADO EXCLUSIVO: client-documents (ZERO ACESSO PÚBLICO/ANON)
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'client-documents',
  'client-documents',
  false,
  10485760,
  array['application/pdf', 'image/jpeg', 'image/png']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Caminho obrigatório: <organization_id>/<development_id>/<session_or_reservation_id>/<uuid>.<ext>
-- Visitantes anônimos NUNCA recebem policy neste bucket; todo upload anônimo passa pela Edge Function com Signed Upload URL.
drop policy if exists "Client Docs Read Authorized" on storage.objects;
create policy "Client Docs Read Authorized" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'client-documents'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin','manager'])
  );

drop policy if exists "Client Docs Delete Admin" on storage.objects;
create policy "Client Docs Delete Admin" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'client-documents'
    and public.try_parse_uuid((storage.foldername(name))[1]) is not null
    and public.has_org_role(public.try_parse_uuid((storage.foldername(name))[1]), array['owner','admin'])
  );

-- ============================================================================
-- 6. ATUALIZAÇÃO DO ESPELHO PÚBLICO (EXPÕE APENAS CONFIG DE DOCUMENTOS, ZERO PII)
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
begin
  perform public.expire_overdue_unit_reservations();

  select
    id, organization_id, name, product_type, stage, address, city, state,
    description, units_count, reference_value, reservation_duration_hours,
    review_deadline_hours, require_broker_creci, public_showcase_token,
    block_label, unit_label, whatsapp_number, required_documents_config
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

-- ============================================================================
-- 7. SUBMIT_RESERVATION_REQUEST: EXIGE DOCUMENTOS OBRIGATÓRIOS NO SERVIDOR
-- ============================================================================

create or replace function public.submit_reservation_request(
  p_dev_id uuid,
  p_unit_id uuid,
  p_showcase_token uuid default null,
  p_client_name text default null,
  p_client_phone text default null,
  p_client_email text default null,
  p_broker_name text default null,
  p_broker_phone text default null,
  p_agency_name text default null,
  p_agency_phone text default null,
  p_is_autonomous boolean default false,
  p_broker_creci text default null,
  p_client_cpf text default null,
  p_client_rg text default null,
  p_client_marital_status text default null,
  p_client_profession text default null,
  p_client_nationality text default 'Brasileiro(a)',
  p_client_address text default null,
  p_client_city text default null,
  p_client_state text default null,
  p_client_zip_code text default null,
  p_spouse_name text default null,
  p_spouse_cpf text default null,
  p_notes text default null,
  p_declaration_accepted boolean default false,
  p_website text default '',
  p_fingerprint text default null,
  p_simulation_id uuid default null,
  p_upload_session_id uuid default null,
  p_documents_lgpd_consent boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_unit public.units%rowtype;
  v_dev public.developments%rowtype;
  v_org public.organizations%rowtype;
  v_review_hours integer;
  v_res_hours integer;
  v_review_expires_at timestamptz;
  v_res_id uuid;
  v_customer_id uuid;
  v_protocol text;
  v_caller_uid uuid := auth.uid();
  v_headers jsonb;
  v_ip text;
  v_req_key text;
  v_recent_cnt integer;
  v_doc_item jsonb;
  v_req_type text;
  v_req_label text;
  v_req_min integer;
  v_found_cnt integer;
  v_missing_docs text[] := array[]::text[];
  v_committed_docs integer := 0;

  v_c_name text := public.sanitize_plain_text(p_client_name, 140);
  v_c_phone text := public.sanitize_plain_text(p_client_phone, 30);
  v_c_email text := lower(coalesce(public.sanitize_plain_text(p_client_email, 160), ''));
  v_b_name text := public.sanitize_plain_text(p_broker_name, 140);
  v_b_phone text := public.sanitize_plain_text(p_broker_phone, 30);
  v_a_name text := case when coalesce(p_is_autonomous, false) then 'Corretor autônomo' else public.sanitize_plain_text(p_agency_name, 140) end;
  v_a_phone text := public.sanitize_plain_text(p_agency_phone, 30);
  v_b_creci text := public.sanitize_plain_text(p_broker_creci, 60);
  v_c_cpf text := public.sanitize_plain_text(p_client_cpf, 20);
  v_c_marital text := nullif(lower(coalesce(public.sanitize_plain_text(p_client_marital_status, 30), '')), '');
  v_notes text := public.sanitize_plain_text(p_notes, 1000);
begin
  if coalesce(trim(p_website), '') <> '' then
    raise exception 'Envio bloqueado pela verificação de segurança.';
  end if;

  if p_declaration_accepted is distinct from true then
    raise exception 'Confirme a declaração de veracidade e ciência de que a reserva depende da confirmação do gestor.';
  end if;

  if p_documents_lgpd_consent is distinct from true then
    raise exception 'Confirme a ciência LGPD e a autorização para envio dos documentos do cliente.';
  end if;

  begin
    v_headers := coalesce(current_setting('request.headers', true)::jsonb, '{}'::jsonb);
  exception when others then
    v_headers := '{}'::jsonb;
  end;
  v_ip := coalesce(
    nullif(split_part(coalesce(v_headers->>'x-forwarded-for', ''), ',', 1), ''),
    nullif(v_headers->>'x-real-ip', ''),
    'anon'
  );
  v_req_key := v_ip || '|' || coalesce(left(public.sanitize_plain_text(p_fingerprint, 64), 64), 'nofp');

  select count(*) into v_recent_cnt
  from public.reservation_rate_limits
  where requester_key = v_req_key
    and created_at > now() - interval '10 minutes';

  if v_recent_cnt >= 5 then
    raise exception 'Muitas solicitações enviadas em sequência. Aguarde alguns minutos e tente novamente.';
  end if;

  if length(coalesce(v_c_name, '')) < 2 then raise exception 'Informe o nome completo do cliente.'; end if;
  if length(regexp_replace(coalesce(v_c_phone, ''), '\D', '', 'g')) not between 10 and 15 then raise exception 'Informe um telefone/WhatsApp válido para o cliente (com DDD).'; end if;
  if position('@' in v_c_email) <= 1 or position('.' in split_part(v_c_email, '@', 2)) <= 1 then raise exception 'Informe um e-mail válido para o cliente.'; end if;
  if length(coalesce(v_b_name, '')) < 2 then raise exception 'Informe o nome do corretor responsável.'; end if;
  if length(regexp_replace(coalesce(v_b_phone, ''), '\D', '', 'g')) not between 10 and 15 then raise exception 'Informe um telefone válido para o corretor (com DDD).'; end if;
  if length(coalesce(v_a_name, '')) < 2 then raise exception 'Informe a imobiliária ou marque Corretor autônomo.'; end if;
  if v_a_phone is not null and length(regexp_replace(v_a_phone, '\D', '', 'g')) not between 10 and 15 then raise exception 'O telefone da imobiliária informado é inválido.'; end if;

  perform public.expire_overdue_unit_reservations();

  select * into v_dev
  from public.developments
  where id = p_dev_id
    and (archived = false or archived is null);

  if not found then
    raise exception 'Empreendimento indisponível ou arquivado.';
  end if;

  if v_caller_uid is null
     and v_dev.public_showcase_token is not null
     and (p_showcase_token is null or v_dev.public_showcase_token is distinct from p_showcase_token) then
    raise exception 'Link público inválido ou desatualizado. Atualize a página do espelho de vendas.';
  end if;

  if coalesce(v_dev.require_broker_creci, false) and length(coalesce(v_b_creci, '')) < 3 then
    raise exception 'Este empreendimento exige a informação do CRECI do corretor.';
  end if;

  -- Validação obrigatória dos documentos configurados para o empreendimento
  if jsonb_typeof(v_dev.required_documents_config->'items') = 'array' then
    for v_doc_item in select * from jsonb_array_elements(v_dev.required_documents_config->'items')
    loop
      if coalesce((v_doc_item->>'required')::boolean, false) then
        v_req_type := v_doc_item->>'type';
        v_req_label := coalesce(v_doc_item->>'label', v_req_type);
        v_req_min := greatest(1, coalesce((v_doc_item->>'min_files')::integer, 1));

        if p_upload_session_id is null then
          v_found_cnt := 0;
        else
          select count(*) into v_found_cnt
          from public.reservation_documents d
          where d.upload_session_id = p_upload_session_id
            and d.organization_id = v_dev.organization_id
            and d.development_id = v_dev.id
            and d.unit_id = p_unit_id
            and d.document_type = v_req_type
            and d.buyer_slot = 1
            and d.is_committed = false
            and d.deleted_at is null
            and d.magic_bytes_verified = true;
        end if;

        if v_found_cnt < v_req_min then
          v_missing_docs := array_append(v_missing_docs, v_req_label);
        end if;
      end if;
    end loop;
  end if;

  if array_length(v_missing_docs, 1) > 0 then
    raise exception 'Anexe todos os documentos obrigatórios antes de enviar: %.', array_to_string(v_missing_docs, ', ');
  end if;

  select * into v_unit
  from public.units
  where id = p_unit_id
    and development_id = v_dev.id
  for update;

  if not found then
    raise exception 'Unidade não encontrada neste empreendimento.';
  end if;

  if v_unit.status <> 'disponivel' then
    if v_unit.status = 'em_analise' then
      raise exception 'Esta unidade já recebeu uma solicitação e está em análise pelo gestor no momento.';
    elsif v_unit.status = 'reservada' then
      raise exception 'Esta unidade já está reservada no momento.';
    else
      raise exception 'Esta unidade não está disponível (situação atual: %).', v_unit.status;
    end if;
  end if;

  if exists (
    select 1 from public.unit_reservations r
    where r.unit_id = v_unit.id
      and r.status in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada')
  ) then
    raise exception 'Já existe uma solicitação em análise ou reserva ativa para esta unidade.';
  end if;

  select * into v_org from public.organizations where id = v_unit.organization_id;

  v_review_hours := coalesce(v_dev.review_deadline_hours, v_org.default_review_hours, 4);
  if v_review_hours not in (2, 4, 12) then v_review_hours := 4; end if;

  v_res_hours := coalesce(v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24);
  if v_res_hours not in (24, 36, 48) then v_res_hours := 24; end if;

  v_review_expires_at := now() + make_interval(hours => v_review_hours);
  v_res_id := gen_random_uuid();
  v_protocol := 'RES-' || to_char(now(), 'YYYY') || '-' || upper(substr(replace(v_res_id::text, '-', ''), 1, 6));

  insert into public.reservation_rate_limits(requester_key, development_id, unit_id)
  values (v_req_key, v_dev.id, v_unit.id);

  select c.id into v_customer_id
  from public.customers c
  where c.organization_id = v_unit.organization_id
    and ((v_c_cpf is not null and c.cpf = v_c_cpf) or lower(coalesce(c.email, '')) = v_c_email)
  limit 1;

  if v_customer_id is null then
    insert into public.customers (
      organization_id, name, email, phone, source, owner_label,
      cpf, rg, marital_status, profession, nationality,
      address, city, state, zip_code, spouse_name, spouse_cpf, created_by
    ) values (
      v_unit.organization_id, v_c_name, v_c_email, v_c_phone,
      'Solicitação Espelho de Vendas', format('%s (%s)', v_b_name, v_a_name),
      v_c_cpf, public.sanitize_plain_text(p_client_rg, 30), v_c_marital,
      public.sanitize_plain_text(p_client_profession, 100),
      coalesce(public.sanitize_plain_text(p_client_nationality, 60), 'Brasileiro(a)'),
      public.sanitize_plain_text(p_client_address, 220),
      public.sanitize_plain_text(p_client_city, 100),
      upper(public.sanitize_plain_text(p_client_state, 2)),
      public.sanitize_plain_text(p_client_zip_code, 15),
      public.sanitize_plain_text(p_spouse_name, 140),
      public.sanitize_plain_text(p_spouse_cpf, 20),
      coalesce(v_caller_uid, v_dev.created_by)
    ) returning id into v_customer_id;
  else
    update public.customers
    set
      phone = coalesce(v_c_phone, phone),
      cpf = coalesce(v_c_cpf, cpf),
      rg = coalesce(public.sanitize_plain_text(p_client_rg, 30), rg),
      marital_status = coalesce(v_c_marital, marital_status),
      profession = coalesce(public.sanitize_plain_text(p_client_profession, 100), profession),
      address = coalesce(public.sanitize_plain_text(p_client_address, 220), address),
      city = coalesce(public.sanitize_plain_text(p_client_city, 100), city),
      state = coalesce(upper(public.sanitize_plain_text(p_client_state, 2)), state),
      zip_code = coalesce(public.sanitize_plain_text(p_client_zip_code, 15), zip_code),
      spouse_name = coalesce(public.sanitize_plain_text(p_spouse_name, 140), spouse_name),
      spouse_cpf = coalesce(public.sanitize_plain_text(p_spouse_cpf, 20), spouse_cpf),
      updated_at = now()
    where id = v_customer_id;
  end if;

  insert into public.unit_reservations (
    id, protocol_code, organization_id, development_id, unit_id, customer_id, simulation_id,
    client_name, client_phone, client_email,
    client_cpf, client_rg, client_marital_status, client_profession, client_nationality,
    client_address, client_city, client_state, client_zip_code, spouse_name, spouse_cpf,
    agency_name, agency_phone, is_autonomous_broker, broker_name, broker_phone, broker_creci, broker_user_id,
    status, duration_hours, review_deadline_hours, reserved_at, review_expires_at, expires_at,
    declaration_accepted, lgpd_consent, documents_lgpd_consent, notes, source, requester_fingerprint, created_by
  ) values (
    v_res_id, v_protocol, v_unit.organization_id, v_dev.id, v_unit.id, v_customer_id, p_simulation_id,
    v_c_name, v_c_phone, v_c_email,
    v_c_cpf, public.sanitize_plain_text(p_client_rg, 30), v_c_marital,
    public.sanitize_plain_text(p_client_profession, 100),
    coalesce(public.sanitize_plain_text(p_client_nationality, 60), 'Brasileiro(a)'),
    public.sanitize_plain_text(p_client_address, 220),
    public.sanitize_plain_text(p_client_city, 100),
    upper(public.sanitize_plain_text(p_client_state, 2)),
    public.sanitize_plain_text(p_client_zip_code, 15),
    public.sanitize_plain_text(p_spouse_name, 140),
    public.sanitize_plain_text(p_spouse_cpf, 20),
    v_a_name, v_a_phone, coalesce(p_is_autonomous, false), v_b_name, v_b_phone, v_b_creci, v_caller_uid,
    'aguardando_confirmacao', v_res_hours, v_review_hours, now(), v_review_expires_at, null,
    true, true, true, v_notes,
    case when v_caller_uid is null then 'espelho_publico' else 'sistema_interno' end,
    left(v_req_key, 120), v_caller_uid
  );

  -- Vincular todos os documentos verificados da sessão à solicitação e ao cliente
  if p_upload_session_id is not null then
    update public.reservation_documents
    set
      reservation_id = v_res_id,
      customer_id = v_customer_id,
      is_committed = true,
      updated_at = now()
    where upload_session_id = p_upload_session_id
      and organization_id = v_unit.organization_id
      and development_id = v_dev.id
      and unit_id = v_unit.id
      and is_committed = false
      and deleted_at is null
      and magic_bytes_verified = true;

    get diagnostics v_committed_docs = row_count;

    insert into public.reservation_document_audit_logs (
      organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
    )
    select
      d.organization_id, v_res_id, d.id, 'uploaded', v_caller_uid,
      format('%s (%s)', v_b_name, v_a_name),
      format('Documento tipo %s vinculado à solicitação %s.', d.document_type, v_protocol)
    from public.reservation_documents d
    where d.reservation_id = v_res_id;
  end if;

  update public.units
  set status = 'em_analise', reserved_until = v_review_expires_at, locked_until = null, locked_by = null, locked_by_user_id = null, updated_at = now()
  where id = v_unit.id;

  insert into public.unit_status_history (
    organization_id, unit_id, previous_status, new_status, event_type,
    customer_id, simulation_id, reservation_id, notes, changed_by, actor_label, changed_at
  ) values (
    v_unit.organization_id, v_unit.id, 'disponivel', 'em_analise', 'solicitada',
    v_customer_id, p_simulation_id, v_res_id,
    format('Solicitação %s enviada (%sh p/ análise) com %s documento(s) anexado(s). Cliente: %s | Corretor: %s (%s).',
      v_protocol, v_review_hours, v_committed_docs, v_c_name, v_b_name, v_a_name
    ),
    v_caller_uid,
    format('%s (%s)', v_b_name, v_a_name),
    now()
  );

  return jsonb_build_object(
    'reservation_id', v_res_id,
    'protocol_code', v_protocol,
    'unit_id', v_unit.id,
    'status', 'aguardando_confirmacao',
    'unit_status', 'em_analise',
    'documents_count', v_committed_docs,
    'review_deadline_hours', v_review_hours,
    'review_expires_at', v_review_expires_at,
    'reservation_duration_hours', v_res_hours,
    'submitted_at', now()
  );
end;
$$;

-- Revoga assinatura anterior (28 args) se houver conflito e libera nova assinatura (30 args)
revoke all on function public.submit_reservation_request(
  uuid, uuid, uuid, text, text, text, text, text, text, text, boolean, text,
  text, text, text, text, text, text, text, text, text, text, text, text, boolean, text, text, uuid, uuid, boolean
) from public;
grant execute on function public.submit_reservation_request(
  uuid, uuid, uuid, text, text, text, text, text, text, text, boolean, text,
  text, text, text, text, text, text, text, text, text, text, text, text, boolean, text, text, uuid, uuid, boolean
) to anon, authenticated;

-- ============================================================================
-- 8. RPCs DO GESTOR: CONFERÊNCIA, AUDITORIA E EXCLUSÃO LGPD DE DOCUMENTOS
-- ============================================================================

create or replace function public.review_reservation_document(
  p_document_id uuid,
  p_status text,
  p_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_doc public.reservation_documents%rowtype;
  v_actor text;
  v_clean_notes text := public.sanitize_plain_text(p_notes, 500);
begin
  if v_uid is null then
    raise exception 'Autenticação obrigatória.';
  end if;

  if p_status not in ('conferido', 'ilegivel', 'incorreto', 'pendente') then
    raise exception 'Situação de conferência inválida: %.', p_status;
  end if;

  select * into v_doc
  from public.reservation_documents
  where id = p_document_id
    and deleted_at is null
    and is_committed = true
  for update;

  if not found then
    raise exception 'Documento não encontrado.';
  end if;

  if not public.has_org_role(v_doc.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem conferir documentos.';
  end if;

  select coalesce(nullif(trim(p.full_name), ''), nullif(trim(u.email), ''), 'Gestor')
  into v_actor
  from auth.users u
  left join public.profiles p on p.user_id = u.id
  where u.id = v_uid;

  update public.reservation_documents
  set
    review_status = p_status,
    review_notes = v_clean_notes,
    reviewed_by = v_uid,
    reviewed_at = now(),
    resubmission_requested = (p_status in ('ilegivel', 'incorreto')),
    updated_at = now()
  where id = v_doc.id;

  if p_status in ('conferido', 'ilegivel', 'incorreto') then
    insert into public.reservation_document_audit_logs (
      organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
    ) values (
      v_doc.organization_id, v_doc.reservation_id, v_doc.id,
      'reviewed_' || p_status,
      v_uid, v_actor,
      format('Documento %s marcado como %s.%s',
        v_doc.document_type, upper(p_status),
        case when v_clean_notes is not null then ' Obs.: ' || v_clean_notes else '' end
      )
    );
  end if;

  return jsonb_build_object(
    'document_id', v_doc.id,
    'review_status', p_status,
    'reviewed_by', v_actor,
    'reviewed_at', now()
  );
end;
$$;

revoke all on function public.review_reservation_document(uuid, text, text) from public, anon;
grant execute on function public.review_reservation_document(uuid, text, text) to authenticated;

create or replace function public.log_reservation_document_access(
  p_document_id uuid,
  p_action text,
  p_details text default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_doc public.reservation_documents%rowtype;
  v_actor text;
begin
  if v_uid is null then raise exception 'Autenticação obrigatória.'; end if;
  if p_action not in ('viewed', 'downloaded') then raise exception 'Ação de log inválida.'; end if;

  select * into v_doc
  from public.reservation_documents
  where id = p_document_id
    and deleted_at is null
    and is_committed = true;

  if not found then raise exception 'Documento não encontrado.'; end if;

  if not public.has_org_role(v_doc.organization_id, array['owner','admin','manager','viewer']) then
    raise exception 'Sem permissão para acessar este documento.';
  end if;

  select coalesce(nullif(trim(p.full_name), ''), nullif(trim(u.email), ''), 'Usuário')
  into v_actor
  from auth.users u
  left join public.profiles p on p.user_id = u.id
  where u.id = v_uid;

  insert into public.reservation_document_audit_logs (
    organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
  ) values (
    v_doc.organization_id, v_doc.reservation_id, v_doc.id, p_action, v_uid, v_actor,
    coalesce(public.sanitize_plain_text(p_details, 300), format('Acesso (%s) ao documento tipo %s.', p_action, v_doc.document_type))
  );

  return true;
end;
$$;

revoke all on function public.log_reservation_document_access(uuid, text, text) from public, anon;
grant execute on function public.log_reservation_document_access(uuid, text, text) to authenticated;

create or replace function public.delete_reservation_document(
  p_document_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_doc public.reservation_documents%rowtype;
  v_actor text;
  v_reason text := coalesce(public.sanitize_plain_text(p_reason, 300), 'Exclusão solicitada pelo gestor (LGPD)');
begin
  if v_uid is null then raise exception 'Autenticação obrigatória.'; end if;

  select * into v_doc
  from public.reservation_documents
  where id = p_document_id
    and deleted_at is null
  for update;

  if not found then raise exception 'Documento não encontrado ou já excluído.'; end if;

  if not public.has_org_role(v_doc.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem excluir documentos.';
  end if;

  select coalesce(nullif(trim(p.full_name), ''), nullif(trim(u.email), ''), 'Gestor')
  into v_actor
  from auth.users u
  left join public.profiles p on p.user_id = u.id
  where u.id = v_uid;

  update public.reservation_documents
  set
    review_status = 'excluido',
    deleted_at = now(),
    deleted_by = v_uid,
    deletion_reason = v_reason,
    updated_at = now()
  where id = v_doc.id;

  insert into public.reservation_document_audit_logs (
    organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
  ) values (
    v_doc.organization_id, v_doc.reservation_id, v_doc.id, 'deleted', v_uid, v_actor,
    format('Documento tipo %s excluído pelo gestor. Motivo: %s', v_doc.document_type, v_reason)
  );

  return jsonb_build_object(
    'document_id', v_doc.id,
    'storage_path', v_doc.storage_path,
    'deleted_at', now()
  );
end;
$$;

revoke all on function public.delete_reservation_document(uuid, text) from public, anon;
grant execute on function public.delete_reservation_document(uuid, text) to authenticated;

-- ============================================================================
-- 9. ATUALIZAÇÃO DE MANAGE_UNIT_RESERVATION (TRAVA DE CONFERÊNCIA + REENVIO SELETIVO)
-- ============================================================================

create or replace function public.manage_unit_reservation(
  p_reservation_id uuid,
  p_action text,
  p_extra_hours integer default null,
  p_reason text default null,
  p_override_docs boolean default false,
  p_doc_ids_to_resubmit uuid[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_res public.unit_reservations%rowtype;
  v_unit public.units%rowtype;
  v_dev public.developments%rowtype;
  v_org public.organizations%rowtype;
  v_uid uuid := auth.uid();
  v_actor text;
  v_hours integer;
  v_next_exp timestamptz;
  v_clean_reason text := public.sanitize_plain_text(p_reason, 500);
  v_doc_item jsonb;
  v_req_type text;
  v_req_label text;
  v_ok_cnt integer;
  v_pending_docs text[] := array[]::text[];
  v_retention_days integer := 30;
begin
  if v_uid is null then
    raise exception 'Autenticação obrigatória.';
  end if;

  select * into v_res
  from public.unit_reservations
  where id = p_reservation_id
  for update;

  if not found then
    raise exception 'Solicitação/reserva não encontrada.';
  end if;

  if not public.has_org_role(v_res.organization_id, array['owner','admin']) then
    raise exception 'Apenas proprietários e administradores podem executar esta ação.';
  end if;

  select * into v_unit from public.units where id = v_res.unit_id for update;
  select * into v_dev from public.developments where id = v_res.development_id;
  select * into v_org from public.organizations where id = v_res.organization_id;

  v_retention_days := greatest(1, coalesce((v_dev.required_documents_config->>'retention_days_closed')::integer, 30));

  select coalesce(nullif(trim(p.full_name), ''), nullif(trim(u.email), ''), 'Gestor')
  into v_actor
  from auth.users u
  left join public.profiles p on p.user_id = u.id
  where u.id = v_uid;

  if p_action = 'confirm' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa') then
      raise exception 'Esta solicitação não pode ser confirmada na situação atual (%).', v_res.status;
    end if;

    -- Exigir conferência de todos os documentos obrigatórios (salvo override explícito com justificativa)
    if jsonb_typeof(v_dev.required_documents_config->'items') = 'array' then
      for v_doc_item in select * from jsonb_array_elements(v_dev.required_documents_config->'items')
      loop
        if coalesce((v_doc_item->>'required')::boolean, false) then
          v_req_type := v_doc_item->>'type';
          v_req_label := coalesce(v_doc_item->>'label', v_req_type);

          select count(*) into v_ok_cnt
          from public.reservation_documents d
          where d.reservation_id = v_res.id
            and d.document_type = v_req_type
            and d.buyer_slot = 1
            and d.deleted_at is null
            and d.is_committed = true
            and d.review_status = 'conferido';

          if v_ok_cnt < 1 then
            v_pending_docs := array_append(v_pending_docs, v_req_label);
          end if;
        end if;
      end loop;
    end if;

    if array_length(v_pending_docs, 1) > 0 then
      if coalesce(p_override_docs, false) is not true then
        raise exception 'Conferência documental pendente para: %. Marque os documentos como Conferido ou confirme com justificativa explícita.', array_to_string(v_pending_docs, ', ');
      end if;
      if length(coalesce(v_clean_reason, '')) < 5 then
        raise exception 'Para confirmar com pendência documental, informe uma justificativa explícita (mínimo 5 caracteres).';
      end if;
    end if;

    v_hours := coalesce(p_extra_hours, v_res.duration_hours, v_dev.reservation_duration_hours, v_org.default_reservation_hours, 24);
    if v_hours not in (24, 36, 48) then v_hours := 24; end if;
    v_next_exp := now() + make_interval(hours => v_hours);

    update public.unit_reservations
    set
      status = 'confirmada',
      duration_hours = v_hours,
      confirmed_at = now(),
      confirmed_by = v_uid,
      reviewed_at = now(),
      reviewed_by = v_uid,
      expires_at = v_next_exp,
      documents_override_used = (array_length(v_pending_docs, 1) > 0),
      documents_override_reason = case when array_length(v_pending_docs, 1) > 0 then v_clean_reason else null end,
      updated_at = now()
    where id = v_res.id;

    update public.units
    set status = 'reservada', reserved_until = v_next_exp, updated_at = now()
    where id = v_unit.id;

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_unit.id, v_unit.status, 'reservada', 'confirmada',
      v_res.customer_id, v_res.id,
      format('Solicitação %s confirmada por %s. Reserva válida por %sh.%s%s',
        coalesce(v_res.protocol_code, v_res.id::text), v_actor, v_hours,
        case when array_length(v_pending_docs, 1) > 0 then ' [APROVAÇÃO EXCEPCIONAL COM PENDÊNCIA DOCUMENTAL]' else ' [Documentos conferidos]' end,
        case when v_clean_reason is not null then ' Obs.: ' || v_clean_reason else '' end
      ),
      v_uid, v_actor, now()
    );

  elsif p_action = 'return_correction' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao') then
      raise exception 'Apenas solicitações em análise podem ser devolvidas para correção.';
    end if;
    if length(coalesce(v_clean_reason, '')) < 3 then
      raise exception 'Informe uma mensagem explicando quais dados ou documentos precisam ser corrigidos.';
    end if;

    -- Marca documentos específicos para reenvio seletivo
    if p_doc_ids_to_resubmit is not null and array_length(p_doc_ids_to_resubmit, 1) > 0 then
      update public.reservation_documents
      set resubmission_requested = true, updated_at = now()
      where reservation_id = v_res.id
        and id = any(p_doc_ids_to_resubmit)
        and deleted_at is null;
    else
      update public.reservation_documents
      set resubmission_requested = true, updated_at = now()
      where reservation_id = v_res.id
        and review_status in ('ilegivel', 'incorreto')
        and deleted_at is null;
    end if;

    insert into public.reservation_document_audit_logs (
      organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
    )
    select
      d.organization_id, v_res.id, d.id, 'returned_for_resubmission', v_uid, v_actor,
      format('Reenvio solicitado para %s. Mensagem: %s', d.document_type, v_clean_reason)
    from public.reservation_documents d
    where d.reservation_id = v_res.id
      and d.resubmission_requested = true
      and d.deleted_at is null;

    update public.unit_reservations
    set
      status = 'devolvida_correcao',
      review_message = v_clean_reason,
      reviewed_at = now(),
      reviewed_by = v_uid,
      updated_at = now()
    where id = v_res.id;

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_unit.id, v_unit.status, 'em_analise', 'devolvida',
      v_res.customer_id, v_res.id,
      format('Solicitação %s devolvida para correção por %s: %s', coalesce(v_res.protocol_code, ''), v_actor, v_clean_reason),
      v_uid, v_actor, now()
    );
    v_next_exp := v_res.review_expires_at;

  elsif p_action = 'reject' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao') then
      raise exception 'Apenas solicitações pendentes podem ser recusadas.';
    end if;
    if length(coalesce(v_clean_reason, '')) < 3 then
      raise exception 'Informe o motivo da recusa.';
    end if;

    update public.unit_reservations
    set
      status = 'recusada',
      rejection_reason = v_clean_reason,
      rejected_at = now(),
      rejected_by = v_uid,
      reviewed_at = now(),
      reviewed_by = v_uid,
      updated_at = now()
    where id = v_res.id;

    -- Agendar retenção LGPD nos documentos de solicitação recusada
    update public.reservation_documents
    set retention_expires_at = now() + make_interval(days => v_retention_days), updated_at = now()
    where reservation_id = v_res.id and deleted_at is null;

    update public.units
    set status = 'disponivel', reserved_until = null, updated_at = now()
    where id = v_unit.id;

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_unit.id, v_unit.status, 'disponivel', 'recusada',
      v_res.customer_id, v_res.id,
      format('Solicitação %s recusada por %s: %s', coalesce(v_res.protocol_code, ''), v_actor, v_clean_reason),
      v_uid, v_actor, now()
    );
    v_next_exp := null;

  elsif p_action = 'extend' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Apenas reservas confirmadas/ativas podem ser prorrogadas.';
    end if;
    v_hours := coalesce(p_extra_hours, 24);
    if v_hours not in (24, 36, 48) then v_hours := 24; end if;
    v_next_exp := greatest(coalesce(v_res.expires_at, now()), now()) + make_interval(hours => v_hours);

    update public.unit_reservations
    set expires_at = v_next_exp, updated_at = now()
    where id = v_res.id;

    update public.units
    set reserved_until = v_next_exp, updated_at = now()
    where id = v_unit.id;

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_unit.id, 'reservada', 'reservada', 'prorrogada',
      v_res.customer_id, v_res.id,
      format('Reserva %s prorrogada em +%sh por %s.%s',
        coalesce(v_res.protocol_code, ''), v_hours, v_actor,
        case when v_clean_reason is not null then ' Motivo: ' || v_clean_reason else '' end
      ),
      v_uid, v_actor, now()
    );

  elsif p_action = 'cancel' then
    if v_res.status not in ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada') then
      raise exception 'Esta reserva já foi encerrada.';
    end if;

    update public.unit_reservations
    set
      status = 'cancelada',
      cancelled_at = now(),
      cancelled_by = v_uid,
      cancellation_reason = v_clean_reason,
      updated_at = now()
    where id = v_res.id;

    update public.reservation_documents
    set retention_expires_at = now() + make_interval(days => v_retention_days), updated_at = now()
    where reservation_id = v_res.id and deleted_at is null;

    update public.units
    set status = 'disponivel', reserved_until = null, updated_at = now()
    where id = v_unit.id;

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_unit.id, v_unit.status, 'disponivel', 'cancelada',
      v_res.customer_id, v_res.id,
      format('Reserva %s cancelada por %s.%s',
        coalesce(v_res.protocol_code, ''), v_actor,
        case when v_clean_reason is not null then ' Motivo: ' || v_clean_reason else '' end
      ),
      v_uid, v_actor, now()
    );
    v_next_exp := null;

  elsif p_action = 'convert_sale' then
    if v_res.status not in ('ativa', 'confirmada') then
      raise exception 'Apenas reservas confirmadas podem ser convertidas em venda.';
    end if;

    update public.unit_reservations
    set status = 'convertida_venda', converted_at = now(), converted_by = v_uid, updated_at = now()
    where id = v_res.id;

    update public.units
    set status = 'vendida', reserved_until = null, updated_at = now()
    where id = v_unit.id;

    insert into public.unit_status_history (
      organization_id, unit_id, previous_status, new_status, event_type,
      customer_id, reservation_id, notes, changed_by, actor_label, changed_at
    ) values (
      v_res.organization_id, v_unit.id, 'reservada', 'vendida', 'vendida',
      v_res.customer_id, v_res.id,
      format('Reserva %s convertida em venda por %s.%s',
        coalesce(v_res.protocol_code, ''), v_actor,
        case when v_clean_reason is not null then ' Obs.: ' || v_clean_reason else '' end
      ),
      v_uid, v_actor, now()
    );
    v_next_exp := null;
  else
    raise exception 'Ação de reserva inválida: %.', p_action;
  end if;

  return jsonb_build_object(
    'reservation_id', v_res.id,
    'action', p_action,
    'expires_at', v_next_exp
  );
end;
$$;

revoke all on function public.manage_unit_reservation(uuid, text, integer, text, boolean, uuid[]) from public, anon;
grant execute on function public.manage_unit_reservation(uuid, text, integer, text, boolean, uuid[]) to authenticated;

-- ============================================================================
-- 10. ACOMPANHAMENTO POR PROTOCOLO E REENVIO SELETIVO DE DOCUMENTOS
-- ============================================================================

create or replace function public.get_reservation_request_status(p_protocol_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_r record;
  v_u record;
  v_d record;
  v_docs_to_resubmit jsonb := '[]'::jsonb;
  v_first_name text;
begin
  perform public.expire_overdue_unit_reservations();

  select * into v_r
  from public.unit_reservations
  where upper(protocol_code) = upper(trim(coalesce(p_protocol_code, '')))
  limit 1;

  if not found then
    return jsonb_build_object('error', 'Protocolo não encontrado. Verifique o código informado.');
  end if;

  select id, quadra, lote, block, unit_number, status into v_u from public.units where id = v_r.unit_id;
  select id, name, block_label, unit_label, public_showcase_token, required_documents_config into v_d from public.developments where id = v_r.development_id;

  v_first_name := split_part(coalesce(v_r.client_name, ''), ' ', 1);

  -- Quando devolvida para correção, informa apenas QUAIS tipos de documentos reenviar (ZERO URL/arquivo/PII!)
  if v_r.status = 'devolvida_correcao' then
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'document_id', d.id,
          'document_type', d.document_type,
          'document_label', coalesce(d.document_label, d.document_type),
          'buyer_slot', d.buyer_slot,
          'buyer_label', d.buyer_label,
          'review_status', d.review_status,
          'review_notes', d.review_notes
        ) order by d.buyer_slot asc, d.created_at asc
      ),
      '[]'::jsonb
    ) into v_docs_to_resubmit
    from public.reservation_documents d
    where d.reservation_id = v_r.id
      and d.deleted_at is null
      and d.is_committed = true
      and (d.resubmission_requested = true or d.review_status in ('ilegivel', 'incorreto'));
  end if;

  return jsonb_build_object(
    'protocol_code', v_r.protocol_code,
    'development_id', v_d.id,
    'unit_id', v_u.id,
    'showcase_token', v_d.public_showcase_token,
    'status', v_r.status,
    'unit_status', v_u.status,
    'development_name', v_d.name,
    'block_label', coalesce(v_d.block_label, 'Quadra'),
    'unit_label', coalesce(v_d.unit_label, 'Lote'),
    'quadra', coalesce(v_u.quadra, v_u.block),
    'lote', coalesce(v_u.lote, v_u.unit_number),
    'client_masked', case when length(v_first_name) > 0 then v_first_name || ' ***' else 'Cliente' end,
    'agency_name', v_r.agency_name,
    'submitted_at', v_r.reserved_at,
    'review_expires_at', v_r.review_expires_at,
    'confirmed_at', v_r.confirmed_at,
    'expires_at', v_r.expires_at,
    'duration_hours', v_r.duration_hours,
    'review_message', case when v_r.status = 'devolvida_correcao' then v_r.review_message else null end,
    'rejection_reason', case when v_r.status = 'recusada' then v_r.rejection_reason else null end,
    'documents_to_resubmit', v_docs_to_resubmit,
    'required_documents_config', v_d.required_documents_config
  );
end;
$$;

grant execute on function public.get_reservation_request_status(text) to anon, authenticated;

create or replace function public.resubmit_returned_reservation_request(
  p_protocol_code text,
  p_client_email text,
  p_client_name text default null,
  p_client_phone text default null,
  p_client_cpf text default null,
  p_notes text default null,
  p_upload_session_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_r public.unit_reservations%rowtype;
  v_new_exp timestamptz;
  v_new_docs integer := 0;
  v_req_doc record;
  v_replacement_id uuid;
begin
  select * into v_r
  from public.unit_reservations
  where upper(protocol_code) = upper(trim(coalesce(p_protocol_code, '')))
  for update;

  if not found then raise exception 'Protocolo não encontrado.'; end if;
  if v_r.status <> 'devolvida_correcao' then
    raise exception 'Esta solicitação não está aguardando correção no momento.';
  end if;
  if lower(trim(coalesce(p_client_email, ''))) <> lower(coalesce(v_r.client_email, '')) then
    raise exception 'O e-mail informado não confere com o cadastrado na solicitação.';
  end if;

  -- Se houve reenvio de documentos específicos, vincula e marca os antigos como 'substituido'
  if p_upload_session_id is not null then
    for v_req_doc in
      select id, document_type, buyer_slot
      from public.reservation_documents
      where reservation_id = v_r.id
        and deleted_at is null
        and (resubmission_requested = true or review_status in ('ilegivel', 'incorreto'))
    loop
      select id into v_replacement_id
      from public.reservation_documents
      where upload_session_id = p_upload_session_id
        and organization_id = v_r.organization_id
        and document_type = v_req_doc.document_type
        and buyer_slot = v_req_doc.buyer_slot
        and is_committed = false
        and deleted_at is null
        and magic_bytes_verified = true
      order by created_at desc
      limit 1;

      if v_replacement_id is not null then
        update public.reservation_documents
        set
          review_status = 'substituido',
          resubmission_requested = false,
          replaced_by_document_id = v_replacement_id,
          updated_at = now()
        where id = v_req_doc.id;
      end if;
    end loop;

    update public.reservation_documents
    set
      reservation_id = v_r.id,
      customer_id = v_r.customer_id,
      is_committed = true,
      review_status = 'pendente',
      resubmission_requested = false,
      updated_at = now()
    where upload_session_id = p_upload_session_id
      and organization_id = v_r.organization_id
      and is_committed = false
      and deleted_at is null
      and magic_bytes_verified = true;

    get diagnostics v_new_docs = row_count;

    if v_new_docs > 0 then
      insert into public.reservation_document_audit_logs (
        organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
      )
      select
        d.organization_id, v_r.id, d.id, 'resubmitted', null,
        coalesce(v_r.broker_name, 'Solicitante'),
        format('Documento tipo %s reenviado após devolução (%s).', d.document_type, v_r.protocol_code)
      from public.reservation_documents d
      where d.upload_session_id = p_upload_session_id
        and d.reservation_id = v_r.id
        and d.is_committed = true;
    end if;
  end if;

  v_new_exp := now() + make_interval(hours => coalesce(v_r.review_deadline_hours, 4));

  update public.unit_reservations
  set
    client_name = coalesce(nullif(public.sanitize_plain_text(p_client_name, 140), ''), client_name),
    client_phone = coalesce(nullif(public.sanitize_plain_text(p_client_phone, 30), ''), client_phone),
    client_cpf = coalesce(nullif(public.sanitize_plain_text(p_client_cpf, 20), ''), client_cpf),
    notes = coalesce(nullif(public.sanitize_plain_text(p_notes, 1000), ''), notes),
    status = 'aguardando_confirmacao',
    review_expires_at = v_new_exp,
    updated_at = now()
  where id = v_r.id;

  update public.units
  set status = 'em_analise', reserved_until = v_new_exp, updated_at = now()
  where id = v_r.unit_id;

  insert into public.unit_status_history (
    organization_id, unit_id, previous_status, new_status, event_type,
    customer_id, reservation_id, notes, changed_by, actor_label, changed_at
  ) values (
    v_r.organization_id, v_r.unit_id, 'em_analise', 'em_analise', 'reenviada',
    v_r.customer_id, v_r.id,
    format('Solicitação %s reenviada para nova conferência do gestor (%s novo(s) documento(s)).', v_r.protocol_code, v_new_docs),
    null, coalesce(v_r.broker_name, 'Solicitante'), now()
  );

  return jsonb_build_object(
    'protocol_code', v_r.protocol_code,
    'status', 'aguardando_confirmacao',
    'resubmitted_documents', v_new_docs,
    'review_expires_at', v_new_exp
  );
end;
$$;

grant execute on function public.resubmit_returned_reservation_request(text, text, text, text, text, text, uuid) to anon, authenticated;

-- ============================================================================
-- 11. LIMPEZA AUTOMÁTICA DE ARQUIVOS ÓRFÃOS E RETENÇÃO LGPD (PG_CRON)
-- ============================================================================

create or replace function public.cleanup_orphan_and_expired_documents()
returns table(purged_document_id uuid, storage_bucket text, storage_path text, purge_reason text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_doc record;
  v_orphan_hours integer;
begin
  -- 1. Agendar retenção em documentos de reservas expiradas automaticamente que ainda não tinham prazo
  update public.reservation_documents d
  set
    retention_expires_at = coalesce(r.expired_at, now()) + make_interval(
      days => greatest(1, coalesce((dev.required_documents_config->>'retention_days_closed')::integer, 30))
    ),
    updated_at = now()
  from public.unit_reservations r
  join public.developments dev on dev.id = r.development_id
  where d.reservation_id = r.id
    and r.status in ('expirada', 'recusada', 'cancelada')
    and d.retention_expires_at is null
    and d.deleted_at is null;

  -- 2. Marcar arquivos órfãos (enviados mas solicitação nunca concluída dentro de orphan_cleanup_hours)
  for v_doc in
    select d.id, d.organization_id, d.storage_bucket, d.storage_path, d.document_type,
           greatest(1, coalesce((dev.required_documents_config->>'orphan_cleanup_hours')::integer, 24)) as orphan_hours
    from public.reservation_documents d
    join public.developments dev on dev.id = d.development_id
    where d.is_committed = false
      and d.deleted_at is null
      and d.created_at <= now() - make_interval(hours => greatest(1, coalesce((dev.required_documents_config->>'orphan_cleanup_hours')::integer, 24)))
    for update of d skip locked
  loop
    update public.reservation_documents
    set
      review_status = 'excluido',
      deleted_at = now(),
      deletion_reason = format('Limpeza automática de arquivo órfão após %sh sem envio da solicitação.', v_doc.orphan_hours),
      updated_at = now()
    where id = v_doc.id;

    insert into public.reservation_document_audit_logs (
      organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
    ) values (
      v_doc.organization_id, null, v_doc.id, 'orphan_purged', null, 'sistema',
      format('Arquivo órfão (tipo %s) marcado para remoção automática após %sh.', v_doc.document_type, v_doc.orphan_hours)
    );

    -- Remove objeto no Storage quando executado com privilégios de sistema (service/pg_cron)
    begin
      delete from storage.objects where bucket_id = v_doc.storage_bucket and name = v_doc.storage_path;
    exception when others then
      null;
    end;

    purged_document_id := v_doc.id;
    storage_bucket := v_doc.storage_bucket;
    storage_path := v_doc.storage_path;
    purge_reason := 'orphan_purged';
    return next;
  end loop;

  -- 3. Aplicar retenção LGPD em documentos de solicitações encerradas (recusadas/expiradas/canceladas)
  for v_doc in
    select d.id, d.organization_id, d.reservation_id, d.storage_bucket, d.storage_path, d.document_type
    from public.reservation_documents d
    where d.retention_expires_at is not null
      and d.retention_expires_at <= now()
      and d.deleted_at is null
    for update of d skip locked
  loop
    update public.reservation_documents
    set
      review_status = 'excluido',
      deleted_at = now(),
      deletion_reason = 'Exclusão automática por prazo de retenção LGPD (solicitação encerrada).',
      updated_at = now()
    where id = v_doc.id;

    insert into public.reservation_document_audit_logs (
      organization_id, reservation_id, document_id, action, actor_user_id, actor_label, details
    ) values (
      v_doc.organization_id, v_doc.reservation_id, v_doc.id, 'retention_purged', null, 'sistema',
      format('Documento tipo %s removido automaticamente conforme política de retenção LGPD.', v_doc.document_type)
    );

    begin
      delete from storage.objects where bucket_id = v_doc.storage_bucket and name = v_doc.storage_path;
    exception when others then
      null;
    end;

    purged_document_id := v_doc.id;
    storage_bucket := v_doc.storage_bucket;
    storage_path := v_doc.storage_path;
    purge_reason := 'retention_purged';
    return next;
  end loop;
end;
$$;

revoke all on function public.cleanup_orphan_and_expired_documents() from public, anon, authenticated;

-- Agendar limpeza automática a cada hora via pg_cron (quando disponível)
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'calcular_cleanup_client_documents';
    perform cron.schedule(
      'calcular_cleanup_client_documents',
      '15 * * * *',
      'select * from public.cleanup_orphan_and_expired_documents();'
    );
  end if;
exception when others then
  raise notice 'pg_cron indisponível neste ambiente (%).', sqlerrm;
end $$;

comment on table public.reservation_documents is 'Documentos pessoais obrigatórios do cliente vinculados à solicitação de reserva, com conferência pelo gestor e política de retenção LGPD.';
comment on table public.reservation_document_audit_logs is 'Trilha de auditoria LGPD para uploads, visualizações, downloads, conferências e exclusões de documentos de clientes (sem armazenar conteúdo ou PII).';
