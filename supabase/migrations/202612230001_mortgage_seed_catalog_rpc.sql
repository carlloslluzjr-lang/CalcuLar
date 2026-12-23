-- ============================================================================
-- CalcuLar Simulador Imobiliário — RPC idempotente de carga inicial de bancos
-- e regras da Fase 1 (levantamento oficial de 10/12/2026) por organização.
--
-- SEGURANÇA & TRANSPARÊNCIA:
-- - Somente owner/admin da organização pode executar (has_org_role).
-- - Idempotente: não sobrescreve nem duplica bancos/modalidades/regras existentes.
-- - Não inventa taxas: preserva explicitamente NULL e pending_fields nos campos
--   que dependem de tabela vigente/seguradora (MIP, DFI, Caixa IPCA, avaliação BB).
-- - Somente aditiva (compatível com código em produção; aplicar somente com autorização).
-- ============================================================================

create or replace function public.seed_default_mortgage_catalog(p_organization_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_verified date := date '2026-12-10';
  v_banks_inserted integer := 0;
  v_mods_inserted integer := 0;
  v_rules_inserted integer := 0;
  v_bank_caixa uuid;
  v_bank_santander uuid;
  v_bank_bb uuid;
  v_bank_bradesco uuid;
  v_bank_itau uuid;
  v_mod_id uuid;
begin
  if p_organization_id is null then
    raise exception 'Organização inválida.';
  end if;

  if v_uid is not null and not public.has_org_role(p_organization_id, array['owner', 'admin']) then
    raise exception 'Somente proprietários e administradores podem carregar o catálogo inicial de bancos.';
  end if;

  -- 1. Bancos (idempotente por organization_id + code)
  insert into public.mortgage_banks (organization_id, code, name, short_name, brand_color, official_url, active, display_order, created_by)
  values
    (p_organization_id, 'caixa', 'Caixa Econômica Federal', 'Caixa', '#005ca9', 'https://www.caixa.gov.br/voce/habitacao', true, 1, v_uid),
    (p_organization_id, 'santander', 'Santander Brasil', 'Santander', '#ec0000', 'https://www.santander.com.br/creditos-e-financiamentos/para-sua-casa/credito-imobiliario', true, 2, v_uid),
    (p_organization_id, 'bb', 'Banco do Brasil', 'Banco do Brasil', '#d99a00', 'https://www.bb.com.br/site/pra-voce/financiamentos/financiamento-imobiliario/', true, 3, v_uid),
    (p_organization_id, 'bradesco', 'Bradesco', 'Bradesco', '#cc092f', 'https://banco.bradesco/html/classic/produtos-servicos/emprestimo-e-financiamento/imoveis.shtm', true, 4, v_uid),
    (p_organization_id, 'itau', 'Itaú Unibanco', 'Itaú', '#ec7000', 'https://www.itau.com.br/emprestimos-financiamentos/credito-imobiliario', true, 5, v_uid)
  on conflict (organization_id, code) do nothing;
  get diagnostics v_banks_inserted = row_count;

  select id into v_bank_caixa from public.mortgage_banks where organization_id = p_organization_id and code = 'caixa';
  select id into v_bank_santander from public.mortgage_banks where organization_id = p_organization_id and code = 'santander';
  select id into v_bank_bb from public.mortgage_banks where organization_id = p_organization_id and code = 'bb';
  select id into v_bank_bradesco from public.mortgage_banks where organization_id = p_organization_id and code = 'bradesco';
  select id into v_bank_itau from public.mortgage_banks where organization_id = p_organization_id and code = 'itau';

  -- 2. Modalidades (idempotente por organization_id + bank_id + modality_code)
  insert into public.mortgage_bank_modalities (organization_id, bank_id, modality_code, name, funding_source, index_name, amortization_systems, allows_fgts, active, created_by)
  values
    (p_organization_id, v_bank_caixa, 'SBPE_TR', 'SBPE — TR (SFH/SFI)', 'SBPE', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_caixa, 'SBPE_IPCA', 'SBPE — IPCA', 'SBPE', 'IPCA', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_caixa, 'PRO_COTISTA', 'Pró-Cotista (FGTS)', 'FGTS', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_caixa, 'MCMV_F3', 'MCMV Faixa 3 (R$ 5.000–9.600)', 'FGTS', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_caixa, 'MCMV_F4', 'MCMV Faixa 4 Classe Média (até R$ 13.000)', 'FGTS', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_santander, 'SBPE_TR', 'Crédito Imobiliário SBPE — TR', 'SBPE', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_bb, 'SBPE_TR', 'Financiamento Imobiliário SBPE — TR', 'SBPE', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_bradesco, 'SBPE_TR', 'Crédito Imobiliário SBPE — TR', 'SBPE', 'TR', array['SAC','PRICE'], true, true, v_uid),
    (p_organization_id, v_bank_itau, 'SBPE_TR', 'Crédito Imobiliário SBPE — TR', 'SBPE', 'TR', array['SAC','PRICE'], true, true, v_uid)
  on conflict (organization_id, bank_id, modality_code) do nothing;
  get diagnostics v_mods_inserted = row_count;

  -- 3. Regras v1 (somente para modalidades que ainda não possuem versão)
  -- Caixa SBPE TR
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_caixa and modality_code = 'SBPE_TR';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, rate_basis,
      rate_new_balcao_pct, rate_used_balcao_pct, monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_caixa, v_mod_id, 1, true, v_verified,
      80, 70, 80, 70, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      50000, 2250000, 'effective', 10.99, 10.99, 25.00, 954.13, 0,
      'https://www.caixa.gov.br/voce/habitacao',
      'SBPE SAC 80% / Price 70%; SFH até R$ 2,25M (Res. CMN 5.255/2025); Tarifa Adm R$ 25 (Res. CMN 4.676/2018).',
      v_verified, 30, array['rate_new_relationship_pct','mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial baseada na análise oficial da Fase 1', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Caixa SBPE IPCA (taxa marcada como pendência editável — não inventar)
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_caixa and modality_code = 'SBPE_IPCA';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, rate_basis,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_caixa, v_mod_id, 1, true, v_verified,
      80, 70, 80, 70, 80, 12, 360, 966, 'oldest_proponent', 30, 30,
      50000, 2250000, 'effective', 25.00, 954.13, 0,
      'https://www.caixa.gov.br/voce/habitacao',
      'Taxa fixa + IPCA varia por campanha/relacionamento — preencher conforme tabela vigente da agência.',
      v_verified, 30, array['rate_new_balcao_pct','mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial com taxa IPCA marcada como pendência editável', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Caixa Pró-Cotista
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_caixa and modality_code = 'PRO_COTISTA';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, max_financed_amount, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
      rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct, rate_offplan_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_caixa, v_mod_id, 1, true, v_verified,
      80, 70, 80, 70, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      50000, 1000000, 800000, 'nominal', 8.66, 8.66, 8.66, 8.66, 8.66, 8.66, 8.66, 25.00, 954.13, 0,
      'https://www.caixa.gov.br/voce/habitacao/pro-cotista',
      'Pró-Cotista FGTS: 8,66% a.a. + TR; imóvel até R$ 1M; crédito até R$ 800 mil; exige 3 anos de FGTS.',
      v_verified, 30, array['mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial Pró-Cotista Fase 1', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Caixa MCMV Faixa 3
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_caixa and modality_code = 'MCMV_F3';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_family_income, max_family_income, min_property_value, max_property_value_sfh, max_financed_amount, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
      rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct, rate_offplan_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_caixa, v_mod_id, 1, true, v_verified,
      80, 80, 80, 80, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      5000.01, 9600.00, 50000, 400000, 320000, 'nominal',
      8.16, 7.66, 7.66, 8.16, 7.66, 7.66, 8.16, 25.00, 841.44, 0,
      'https://www.caixa.gov.br/voce/habitacao/minha-casa-minha-vida',
      'MCMV Faixa 3: renda R$ 5.000,01 a R$ 9.600, imóvel até R$ 400 mil (redução 0,5% para cotista FGTS).',
      v_verified, 30, array['mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial MCMV Faixa 3', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Caixa MCMV Faixa 4
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_caixa and modality_code = 'MCMV_F4';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_family_income, max_family_income, min_property_value, max_property_value_sfh, max_financed_amount, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
      rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct, rate_offplan_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_caixa, v_mod_id, 1, true, v_verified,
      80, 80, 80, 80, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      9600.01, 13000.00, 50000, 600000, 480000, 'nominal',
      10.00, 10.00, 10.00, 10.00, 10.00, 10.00, 10.00, 25.00, 954.13, 0,
      'https://www.gov.br/cidades/pt-br/assuntos/habitacao/minha-casa-minha-vida',
      'MCMV Faixa 4 (Classe Média): renda R$ 9.600,01 a R$ 13.000, imóvel até R$ 600 mil, taxa nominal teto 10% a.a.',
      v_verified, 30, array['mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial MCMV Faixa 4', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Santander SBPE TR
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_santander and modality_code = 'SBPE_TR';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
      rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_santander, v_mod_id, 1, true, v_verified,
      80, 80, 80, 80, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      90000, 2250000, 'nominal', 13.29, 12.49, 12.49, 13.29, 12.49, 12.49, 25.00, 1850.00, 0,
      'https://www.santander.com.br/creditos-e-financiamentos/para-sua-casa/credito-imobiliario',
      'Santander SBPE: a partir de 12,49%–13,29% a.a. + TR; até 80%; até 420m; avaliação ref. até R$ 1.850.',
      v_verified, 30, array['rate_offplan_pct','mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial Santander Fase 1', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Banco do Brasil SBPE TR
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_bb and modality_code = 'SBPE_TR';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct,
      rate_used_balcao_pct, rate_used_relationship_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_bb, v_mod_id, 1, true, v_verified,
      80, 80, 80, 80, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      50000, 2250000, 'nominal', 11.60, 11.60, 11.60, 11.60, 25.00, null, 0,
      'https://www.bb.com.br/site/pra-voce/financiamentos/financiamento-imobiliario/',
      'BB SBPE: a partir de 11,60% a.a. + TR; até 80% novo (usado pode variar por região); tarifa avaliação editável.',
      v_verified, 30, array['appraisal_fee','rate_new_preferential_pct','mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial Banco do Brasil Fase 1', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Bradesco SBPE TR
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_bradesco and modality_code = 'SBPE_TR';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
      rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_bradesco, v_mod_id, 1, true, v_verified,
      80, 80, 80, 80, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      80000, 2250000, 'nominal', 15.00, 15.00, 13.60, 15.00, 15.00, 13.60, 25.00, 2115.00, 0,
      'https://banco.bradesco/html/classic/produtos-servicos/emprestimo-e-financiamento/imoveis.shtm',
      'Bradesco SBPE: Padrão/Prime a partir de 15,00% + TR; Private a partir de 13,60% + TR; avaliação ref. R$ 2.115.',
      v_verified, 30, array['rate_offplan_pct','mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial Bradesco Fase 1', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  -- Itaú SBPE TR
  select id into v_mod_id from public.mortgage_bank_modalities where organization_id = p_organization_id and bank_id = v_bank_itau and modality_code = 'SBPE_TR';
  if v_mod_id is not null and not exists (select 1 from public.mortgage_rule_versions where organization_id = p_organization_id and modality_id = v_mod_id) then
    insert into public.mortgage_rule_versions (
      organization_id, bank_id, modality_id, version, is_current, valid_from,
      max_ltv_sac_new_pct, max_ltv_price_new_pct, max_ltv_sac_used_pct, max_ltv_price_used_pct, max_ltv_offplan_pct,
      min_term_months, max_term_months, max_age_plus_term_months, age_rule,
      max_income_commitment_sac_pct, max_income_commitment_price_pct,
      min_property_value, max_property_value_sfh, rate_basis,
      rate_new_balcao_pct, rate_new_relationship_pct, rate_new_preferential_pct,
      rate_used_balcao_pct, rate_used_relationship_pct, rate_used_preferential_pct,
      monthly_admin_fee, appraisal_fee, initial_other_fees,
      source_url, source_notes, last_verified_at, review_alert_days, pending_fields, change_reason, created_by
    ) values (
      p_organization_id, v_bank_itau, v_mod_id, 1, true, v_verified,
      80, 80, 80, 80, 80, 12, 420, 966, 'oldest_proponent', 30, 30,
      100000, 2250000, 'nominal', 14.85, 12.95, 11.95, 14.85, 12.95, 11.95, 25.00, 1950.00, 0,
      'https://www.itau.com.br/emprestimos-financiamentos/credito-imobiliario',
      'Itaú SBPE: Relacionamento a partir de 12,95% + TR; Balcão até 14,85% + TR; Private a partir de 11,95% + TR; avaliação ref. R$ 1.950.',
      v_verified, 30, array['rate_offplan_pct','mip_age_brackets_json','dfi_monthly_pct'],
      'Carga inicial Itaú Fase 1', v_uid
    );
    v_rules_inserted := v_rules_inserted + 1;
  end if;

  return jsonb_build_object(
    'banks_inserted', v_banks_inserted,
    'modalities_inserted', v_mods_inserted,
    'rules_inserted', v_rules_inserted
  );
end $$;

revoke all on function public.seed_default_mortgage_catalog(uuid) from public, anon;
grant execute on function public.seed_default_mortgage_catalog(uuid) to authenticated;
