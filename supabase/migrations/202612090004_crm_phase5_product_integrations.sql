-- ============================================================================
-- CalcuLar CRM — Fase 5: Integrações Finais com Simulador, Propostas,
-- Solicitações e Reservas ("Tenho Interesse" no Espelho de Vendas) e Mídias.
-- ============================================================================
-- REGRAS CRÍTICAS PRESERVADAS:
-- 1) NUNCA altera public.units.status automaticamente para reservada ou vendida.
-- 2) Reaproveita public.customers, simulations, proposals, unit_reservations e
--    development_media sem duplicar nenhuma tabela.
-- 3) Aplicar em ambiente de teste antes de produção.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. RPC para anexar uma simulação existente a um lead do CRM
-- ----------------------------------------------------------------------------
create or replace function public.link_crm_lead_simulation(
  p_organization_id uuid,
  p_customer_id uuid,
  p_simulation_id uuid,
  p_advance_stage boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sim public.simulations%rowtype;
  v_lead public.customers%rowtype;
  v_prop_stage public.crm_funnel_stages%rowtype;
  v_from_stage_name text;
begin
  if not public.has_org_role(p_organization_id, array['owner','admin','manager','broker']) then
    raise exception 'Sem permissão para vincular simulação ao lead.';
  end if;

  select * into v_sim from public.simulations where organization_id = p_organization_id and id = p_simulation_id;
  if not found then raise exception 'Simulação não encontrada.'; end if;

  select * into v_lead from public.customers where organization_id = p_organization_id and id = p_customer_id;
  if not found then raise exception 'Lead não encontrado.'; end if;

  update public.simulations
  set customer_id = p_customer_id
  where organization_id = p_organization_id and id = p_simulation_id;

  update public.customers
  set
    estimated_value = case when coalesce(estimated_value, 0) = 0 then coalesce(v_sim.property_value, 0) else estimated_value end,
    development_id = coalesce(development_id, v_sim.development_id),
    last_interaction_at = now(),
    updated_at = now()
  where id = p_customer_id;

  insert into public.crm_lead_activities (
    organization_id, customer_id, activity_type, title, description, status, completed_at, created_by, metadata
  ) values (
    p_organization_id, p_customer_id, 'proposal',
    'Simulação vinculada (' || v_sim.method_code || ')',
    'Imóvel: R$ ' || to_char(v_sim.property_value, 'FM999G999G990D00') || ' · 1ª parcela: R$ ' || to_char(v_sim.first_payment, 'FM999G999G990D00'),
    'done', now(), auth.uid(),
    jsonb_build_object('simulation_id', p_simulation_id, 'method_code', v_sim.method_code, 'property_value', v_sim.property_value)
  );

  if p_advance_stage and v_lead.funnel_id is not null then
    select * into v_prop_stage
    from public.crm_funnel_stages
    where organization_id = p_organization_id and funnel_id = v_lead.funnel_id and slug = 'simulacao_proposta' and archived_at is null
    limit 1;

    if v_prop_stage.id is not null and v_lead.stage_id is distinct from v_prop_stage.id and v_lead.lead_status = 'open' then
      select name into v_from_stage_name from public.crm_funnel_stages where id = v_lead.stage_id;
      update public.customers set stage_id = v_prop_stage.id, stage_entered_at = now() where id = p_customer_id;
      insert into public.crm_lead_stage_history (
        organization_id, customer_id, funnel_id, from_stage_id, from_stage_name, to_stage_id, to_stage_name, moved_by, reason
      ) values (
        p_organization_id, p_customer_id, v_lead.funnel_id, v_lead.stage_id, coalesce(v_from_stage_name, 'Anterior'),
        v_prop_stage.id, v_prop_stage.name, auth.uid(), 'Simulação vinculada ao lead'
      );
    end if;
  end if;

  return jsonb_build_object('ok', true, 'customer_id', p_customer_id, 'simulation_id', p_simulation_id);
end $$;

revoke all on function public.link_crm_lead_simulation(uuid, uuid, uuid, boolean) from public, anon;
grant execute on function public.link_crm_lead_simulation(uuid, uuid, uuid, boolean) to authenticated;

-- ----------------------------------------------------------------------------
-- 2. Trigger: Propostas criadas atualizam a timeline e etapa do lead no CRM
-- ----------------------------------------------------------------------------
create or replace function public.sync_proposal_to_crm_fn()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sim public.simulations%rowtype;
  v_lead public.customers%rowtype;
  v_stage public.crm_funnel_stages%rowtype;
  v_from_name text;
begin
  select * into v_sim from public.simulations where id = new.simulation_id and organization_id = new.organization_id;
  if v_sim.customer_id is null then return new; end if;

  select * into v_lead from public.customers where id = v_sim.customer_id and organization_id = new.organization_id;
  if not found then return new; end if;

  insert into public.crm_lead_activities (
    organization_id, customer_id, activity_type, title, description, status, completed_at, created_by, metadata
  ) values (
    new.organization_id, v_lead.id, 'proposal',
    'Proposta registrada: ' || coalesce(new.title, v_sim.method_code),
    'Status inicial: ' || new.status || ' · Financiado: R$ ' || to_char(v_sim.financed_amount, 'FM999G999G990D00'),
    'done', now(), new.created_by,
    jsonb_build_object('proposal_id', new.id, 'simulation_id', new.simulation_id)
  );

  if v_lead.funnel_id is not null and v_lead.lead_status = 'open' then
    select * into v_stage from public.crm_funnel_stages
    where organization_id = new.organization_id and funnel_id = v_lead.funnel_id and slug = 'simulacao_proposta' and archived_at is null limit 1;
    if v_stage.id is not null and v_lead.stage_id is distinct from v_stage.id then
      select name into v_from_name from public.crm_funnel_stages where id = v_lead.stage_id;
      update public.customers set stage_id = v_stage.id, stage_entered_at = now(), last_interaction_at = now() where id = v_lead.id;
      insert into public.crm_lead_stage_history (
        organization_id, customer_id, funnel_id, from_stage_id, from_stage_name, to_stage_id, to_stage_name, moved_by, reason
      ) values (
        new.organization_id, v_lead.id, v_lead.funnel_id, v_lead.stage_id, coalesce(v_from_name, 'Anterior'),
        v_stage.id, v_stage.name, new.created_by, 'Proposta gerada no CalcuLar'
      );
    end if;
  end if;

  return new;
end $$;

drop trigger if exists sync_proposal_to_crm_trg on public.proposals;
create trigger sync_proposal_to_crm_trg
  after insert on public.proposals
  for each row execute function public.sync_proposal_to_crm_fn();

-- ----------------------------------------------------------------------------
-- 3. Trigger: "Tenho Interesse" / Solicitação de Reserva alimenta o CRM
--    (origem espelho_vendas, deduplicação, etapa 'Reserva solicitada',
--    SEM alterar public.units.status automaticamente!)
-- ----------------------------------------------------------------------------
create or replace function public.sync_reservation_to_crm_fn()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_phone_norm text;
  v_email_norm text;
  v_lead public.customers%rowtype;
  v_funnel_id uuid;
  v_res_stage public.crm_funnel_stages%rowtype;
  v_from_name text;
  v_creator uuid;
begin
  v_phone_norm := public.normalize_crm_phone(new.client_phone);
  v_email_norm := nullif(lower(trim(coalesce(new.client_email, ''))), '');

  if new.customer_id is not null then
    select * into v_lead from public.customers where organization_id = new.organization_id and id = new.customer_id;
  elsif v_phone_norm is not null or v_email_norm is not null then
    select * into v_lead from public.customers c
    where c.organization_id = new.organization_id
      and ((v_phone_norm is not null and c.phone_normalized = v_phone_norm)
        or (v_email_norm is not null and lower(c.email) = v_email_norm))
    order by c.created_at asc limit 1;
  end if;

  select id into v_funnel_id from public.crm_funnels
  where organization_id = new.organization_id and is_default = true and archived_at is null limit 1;

  if v_funnel_id is not null then
    select * into v_res_stage from public.crm_funnel_stages
    where organization_id = new.organization_id and funnel_id = v_funnel_id and slug = 'reserva_solicitada' and archived_at is null limit 1;
  end if;

  if v_lead.id is null then
    v_creator := coalesce(new.created_by, new.broker_user_id);
    if v_creator is null then
      select user_id into v_creator from public.organization_members
      where organization_id = new.organization_id
      order by (case role when 'owner' then 0 when 'admin' then 1 else 2 end), created_at asc limit 1;
    end if;

    insert into public.customers (
      organization_id, name, phone, email, source, source_channel,
      funnel_id, stage_id, assigned_to, development_id, unit_id,
      tags, lgpd_legal_basis, lgpd_consent_at, created_by
    ) values (
      new.organization_id, coalesce(nullif(trim(new.client_name), ''), 'Interessado Espelho'),
      new.client_phone, v_email_norm, 'Espelho (Tenho Interesse)', 'espelho_vendas',
      v_funnel_id, v_res_stage.id, v_creator, new.development_id, new.unit_id,
      array['Espelho', 'Reserva'], 'execucao_contrato', now(), v_creator
    )
    returning * into v_lead;
  else
    if v_res_stage.id is not null and v_lead.stage_id is distinct from v_res_stage.id and v_lead.lead_status = 'open' then
      select name into v_from_name from public.crm_funnel_stages where id = v_lead.stage_id;
      update public.customers
      set stage_id = v_res_stage.id, stage_entered_at = now(),
          development_id = coalesce(development_id, new.development_id),
          unit_id = coalesce(new.unit_id, unit_id),
          last_interaction_at = now()
      where id = v_lead.id;

      insert into public.crm_lead_stage_history (
        organization_id, customer_id, funnel_id, from_stage_id, from_stage_name, to_stage_id, to_stage_name, moved_by, reason
      ) values (
        new.organization_id, v_lead.id, coalesce(v_lead.funnel_id, v_funnel_id),
        v_lead.stage_id, coalesce(v_from_name, 'Anterior'),
        v_res_stage.id, v_res_stage.name, new.created_by, 'Solicitação de reserva registrada (aguardando conferência do gestor)'
      );
    end if;
  end if;

  insert into public.crm_lead_activities (
    organization_id, customer_id, activity_type, title, description, status, completed_at, created_by, metadata
  ) values (
    new.organization_id, v_lead.id, 'reservation',
    'Solicitação de reserva recebida (' || coalesce(new.protocol_code, new.status) || ')',
    'Unidade vinculada para conferência do gestor (status da unidade preservado sem alteração automática).',
    'done', now(), new.created_by,
    jsonb_build_object('reservation_id', new.id, 'unit_id', new.unit_id, 'development_id', new.development_id, 'source', coalesce(new.source, 'espelho_vendas'))
  );

  return new;
end $$;

drop trigger if exists sync_reservation_to_crm_trg on public.unit_reservations;
create trigger sync_reservation_to_crm_trg
  after insert on public.unit_reservations
  for each row execute function public.sync_reservation_to_crm_fn();
