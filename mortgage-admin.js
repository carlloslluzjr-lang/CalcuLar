/* ============================================================================
 * CalcuLar Simulador Imobiliário — Fase 2: Cadastro Versionado de Bancos,
 * Modalidades, Regras com Vigência e Histórico, Convênios por Empreendimento
 * e Cache de Índices Oficiais (BCB SGS).
 * Integrado dentro de Configuração -> Taxas e métodos (ratesView).
 * ============================================================================ */
(function () {
  'use strict';

  const FUNDING_LABELS = { SBPE: 'SBPE (Poupança)', FGTS: 'FGTS / MCMV / Pró-Cotista', SFI: 'SFI (Acima do teto SFH)', CUSTOM: 'Personalizado' };
  const INDEX_LABELS = { TR: 'TR', IPCA: 'IPCA', FIXED: 'Taxa Fixa', POUPANCA: 'Poupança+', NONE: 'Sem índice' };

  function daysSince(dateIso) {
    if (!dateIso) return 999;
    const t = new Date(String(dateIso).slice(0, 10) + 'T12:00:00Z').getTime();
    if (!Number.isFinite(t)) return 999;
    return Math.max(0, Math.floor((Date.now() - t) / 86400000));
  }

  function fmtBrDate(iso) {
    if (!iso) return '—';
    const m = String(iso).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
  }

  function isAdmin(ctx) {
    const uid = ctx?.user?.id;
    const m = (ctx?.members || []).find(x => String(x.user_id) === String(uid));
    return ['owner', 'admin'].includes(m?.role || ctx?.org?.role || 'owner');
  }

  // --------------------------------------------------------------------------
  // 1. DADOS INICIAIS BASEADOS NA FASE 1 (FONTES OFICIAIS 10/12/2026 + PENDÊNCIAS)
  // --------------------------------------------------------------------------
  function getDefaultPhase2MortgageStore(todayIso) {
    const verifiedDate = String(todayIso || '2026-12-10').slice(0, 10);
    const nowIso = new Date().toISOString();

    return {
      mortgage_banks: [
        { id: 'mbank-caixa', organization_id: 'admin-org', code: 'caixa', name: 'Caixa Econômica Federal', short_name: 'Caixa', brand_color: '#005ca9', official_url: 'https://www.caixa.gov.br/voce/habitacao', active: true, display_order: 1 },
        { id: 'mbank-santander', organization_id: 'admin-org', code: 'santander', name: 'Santander Brasil', short_name: 'Santander', brand_color: '#ec0000', official_url: 'https://www.santander.com.br/creditos-e-financiamentos/para-sua-casa/credito-imobiliario', active: true, display_order: 2 },
        { id: 'mbank-bb', organization_id: 'admin-org', code: 'bb', name: 'Banco do Brasil', short_name: 'Banco do Brasil', brand_color: '#d99a00', official_url: 'https://www.bb.com.br/site/pra-voce/financiamentos/financiamento-imobiliario/', active: true, display_order: 3 },
        { id: 'mbank-bradesco', organization_id: 'admin-org', code: 'bradesco', name: 'Bradesco', short_name: 'Bradesco', brand_color: '#cc092f', official_url: 'https://banco.bradesco/html/classic/produtos-servicos/emprestimo-e-financiamento/imoveis.shtm', active: true, display_order: 4 },
        { id: 'mbank-itau', organization_id: 'admin-org', code: 'itau', name: 'Itaú Unibanco', short_name: 'Itaú', brand_color: '#ec7000', official_url: 'https://www.itau.com.br/emprestimos-financiamentos/credito-imobiliario', active: true, display_order: 5 }
      ],
      mortgage_bank_modalities: [
        { id: 'mmod-caixa-sbpe-tr', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_code: 'SBPE_TR', name: 'SBPE — TR (SFH/SFI)', funding_source: 'SBPE', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-caixa-sbpe-ipca', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_code: 'SBPE_IPCA', name: 'SBPE — IPCA', funding_source: 'SBPE', index_name: 'IPCA', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-caixa-procotista', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_code: 'PRO_COTISTA', name: 'Pró-Cotista (FGTS)', funding_source: 'FGTS', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-caixa-mcmv-f3', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_code: 'MCMV_F3', name: 'MCMV Faixa 3 (R$ 5.000–9.600)', funding_source: 'FGTS', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-caixa-mcmv-f4', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_code: 'MCMV_F4', name: 'MCMV Faixa 4 Classe Média (até R$ 13.000)', funding_source: 'FGTS', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-santander-sbpe', organization_id: 'admin-org', bank_id: 'mbank-santander', modality_code: 'SBPE_TR', name: 'Crédito Imobiliário SBPE — TR', funding_source: 'SBPE', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-bb-sbpe', organization_id: 'admin-org', bank_id: 'mbank-bb', modality_code: 'SBPE_TR', name: 'Financiamento Imobiliário SBPE — TR', funding_source: 'SBPE', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-bradesco-sbpe', organization_id: 'admin-org', bank_id: 'mbank-bradesco', modality_code: 'SBPE_TR', name: 'Crédito Imobiliário SBPE — TR', funding_source: 'SBPE', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true },
        { id: 'mmod-itau-sbpe', organization_id: 'admin-org', bank_id: 'mbank-itau', modality_code: 'SBPE_TR', name: 'Crédito Imobiliário SBPE — TR', funding_source: 'SBPE', index_name: 'TR', amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true }
      ],
      mortgage_rule_versions: [
        {
          id: 'mrule-caixa-sbpe-tr-v1', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_id: 'mmod-caixa-sbpe-tr',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 70, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 70, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 50000, max_property_value_sfh: 2250000, max_property_value_sfi: null, max_financed_amount: null,
          rate_basis: 'effective', rate_new_balcao_pct: 10.99, rate_new_relationship_pct: null, rate_new_preferential_pct: null,
          rate_used_balcao_pct: 10.99, rate_used_relationship_pct: null, rate_used_preferential_pct: null, rate_offplan_pct: null,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 954.13, initial_other_fees: 0,
          source_url: 'https://www.caixa.gov.br/voce/habitacao',
          source_notes: 'SBPE SAC 80% / Price 70%; SFH até R$ 2,25M (Res. CMN 5.255/2025); Tarifa Adm R$ 25 (Res. CMN 4.676/2018).',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['rate_new_relationship_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial baseada na análise oficial da Fase 1', created_at: nowIso
        },
        {
          id: 'mrule-caixa-sbpe-ipca-v1', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_id: 'mmod-caixa-sbpe-ipca',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 70, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 70, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 360, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 50000, max_property_value_sfh: 2250000, max_property_value_sfi: null, max_financed_amount: null,
          rate_basis: 'effective', rate_new_balcao_pct: null, rate_new_relationship_pct: null, rate_new_preferential_pct: null,
          rate_used_balcao_pct: null, rate_used_relationship_pct: null, rate_used_preferential_pct: null, rate_offplan_pct: null,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 954.13, initial_other_fees: 0,
          source_url: 'https://www.caixa.gov.br/voce/habitacao',
          source_notes: 'Taxa fixa + IPCA varia por campanha/relacionamento — preencher conforme tabela vigente da agência.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['rate_new_balcao_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial com taxa IPCA marcada como pendência editável', created_at: nowIso
        },
        {
          id: 'mrule-caixa-procotista-v1', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_id: 'mmod-caixa-procotista',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 70, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 70, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 50000, max_property_value_sfh: 1000000, max_property_value_sfi: null, max_financed_amount: 800000,
          rate_basis: 'nominal', rate_new_balcao_pct: 8.66, rate_new_relationship_pct: 8.66, rate_new_preferential_pct: 8.66,
          rate_used_balcao_pct: 8.66, rate_used_relationship_pct: 8.66, rate_used_preferential_pct: 8.66, rate_offplan_pct: 8.66,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 954.13, initial_other_fees: 0,
          source_url: 'https://www.caixa.gov.br/voce/habitacao/pro-cotista',
          source_notes: 'Pró-Cotista FGTS: 8,66% a.a. + TR; imóvel até R$ 1M; crédito até R$ 800 mil; exige 3 anos de FGTS.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial Pró-Cotista Fase 1', created_at: nowIso
        },
        {
          id: 'mrule-caixa-mcmv-f3-v1', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_id: 'mmod-caixa-mcmv-f3',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 80, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 80, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: 5000.01, max_family_income: 9600.00, min_property_value: 50000, max_property_value_sfh: 400000, max_property_value_sfi: null, max_financed_amount: 320000,
          rate_basis: 'nominal', rate_new_balcao_pct: 8.16, rate_new_relationship_pct: 7.66, rate_new_preferential_pct: 7.66,
          rate_used_balcao_pct: 8.16, rate_used_relationship_pct: 7.66, rate_used_preferential_pct: 7.66, rate_offplan_pct: 8.16,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 841.44, initial_other_fees: 0,
          source_url: 'https://www.caixa.gov.br/voce/habitacao/minha-casa-minha-vida',
          source_notes: 'MCMV Faixa 3: renda R$ 5.000,01 a R$ 9.600, imóvel até R$ 400 mil (redução 0,5% para cotista FGTS).',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial MCMV Faixa 3', created_at: nowIso
        },
        {
          id: 'mrule-caixa-mcmv-f4-v1', organization_id: 'admin-org', bank_id: 'mbank-caixa', modality_id: 'mmod-caixa-mcmv-f4',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 80, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 80, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: 9600.01, max_family_income: 13000.00, min_property_value: 50000, max_property_value_sfh: 600000, max_property_value_sfi: null, max_financed_amount: 480000,
          rate_basis: 'nominal', rate_new_balcao_pct: 10.00, rate_new_relationship_pct: 10.00, rate_new_preferential_pct: 10.00,
          rate_used_balcao_pct: 10.00, rate_used_relationship_pct: 10.00, rate_used_preferential_pct: 10.00, rate_offplan_pct: 10.00,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 954.13, initial_other_fees: 0,
          source_url: 'https://www.gov.br/cidades/pt-br/assuntos/habitacao/minha-casa-minha-vida',
          source_notes: 'MCMV Faixa 4 (Classe Média): renda R$ 9.600,01 a R$ 13.000, imóvel até R$ 600 mil, taxa nominal teto 10% a.a.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial MCMV Faixa 4', created_at: nowIso
        },
        {
          id: 'mrule-santander-sbpe-v1', organization_id: 'admin-org', bank_id: 'mbank-santander', modality_id: 'mmod-santander-sbpe',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 80, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 80, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 90000, max_property_value_sfh: 2250000, max_property_value_sfi: null, max_financed_amount: null,
          rate_basis: 'nominal', rate_new_balcao_pct: 13.29, rate_new_relationship_pct: 12.49, rate_new_preferential_pct: 12.49,
          rate_used_balcao_pct: 13.29, rate_used_relationship_pct: 12.49, rate_used_preferential_pct: 12.49, rate_offplan_pct: null,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 1850.00, initial_other_fees: 0,
          source_url: 'https://www.santander.com.br/creditos-e-financiamentos/para-sua-casa/credito-imobiliario',
          source_notes: 'Santander SBPE: a partir de 12,49%–13,29% a.a. + TR; até 80%; até 420m; avaliação ref. até R$ 1.850.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['rate_offplan_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial Santander Fase 1', created_at: nowIso
        },
        {
          id: 'mrule-bb-sbpe-v1', organization_id: 'admin-org', bank_id: 'mbank-bb', modality_id: 'mmod-bb-sbpe',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 80, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 80, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 50000, max_property_value_sfh: 2250000, max_property_value_sfi: null, max_financed_amount: null,
          rate_basis: 'nominal', rate_new_balcao_pct: 11.60, rate_new_relationship_pct: 11.60, rate_new_preferential_pct: null,
          rate_used_balcao_pct: 11.60, rate_used_relationship_pct: 11.60, rate_used_preferential_pct: null, rate_offplan_pct: null,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: null, initial_other_fees: 0,
          source_url: 'https://www.bb.com.br/site/pra-voce/financiamentos/financiamento-imobiliario/',
          source_notes: 'BB SBPE: a partir de 11,60% a.a. + TR; até 80% novo (usado pode variar por região); tarifa avaliação editável.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['appraisal_fee', 'rate_new_preferential_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial Banco do Brasil Fase 1', created_at: nowIso
        },
        {
          id: 'mrule-bradesco-sbpe-v1', organization_id: 'admin-org', bank_id: 'mbank-bradesco', modality_id: 'mmod-bradesco-sbpe',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 80, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 80, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 80000, max_property_value_sfh: 2250000, max_property_value_sfi: null, max_financed_amount: null,
          rate_basis: 'nominal', rate_new_balcao_pct: 15.00, rate_new_relationship_pct: 15.00, rate_new_preferential_pct: 13.60,
          rate_used_balcao_pct: 15.00, rate_used_relationship_pct: 15.00, rate_used_preferential_pct: 13.60, rate_offplan_pct: null,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 2115.00, initial_other_fees: 0,
          source_url: 'https://banco.bradesco/html/classic/produtos-servicos/emprestimo-e-financiamento/imoveis.shtm',
          source_notes: 'Bradesco SBPE: Padrão/Prime a partir de 15,00% + TR; Private a partir de 13,60% + TR; avaliação ref. R$ 2.115.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['rate_offplan_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial Bradesco Fase 1', created_at: nowIso
        },
        {
          id: 'mrule-itau-sbpe-v1', organization_id: 'admin-org', bank_id: 'mbank-itau', modality_id: 'mmod-itau-sbpe',
          version: 1, is_current: true, valid_from: verifiedDate, valid_to: null,
          max_ltv_sac_new_pct: 80, max_ltv_price_new_pct: 80, max_ltv_sac_used_pct: 80, max_ltv_price_used_pct: 80, max_ltv_offplan_pct: 80,
          min_term_months: 12, max_term_months: 420, max_age_plus_term_months: 966, age_rule: 'oldest_proponent',
          max_income_commitment_sac_pct: 30, max_income_commitment_price_pct: 30,
          min_family_income: null, max_family_income: null, min_property_value: 100000, max_property_value_sfh: 2250000, max_property_value_sfi: null, max_financed_amount: null,
          rate_basis: 'nominal', rate_new_balcao_pct: 14.85, rate_new_relationship_pct: 12.95, rate_new_preferential_pct: 11.95,
          rate_used_balcao_pct: 14.85, rate_used_relationship_pct: 12.95, rate_used_preferential_pct: 11.95, rate_offplan_pct: null,
          mip_age_brackets_json: [], dfi_monthly_pct: null, monthly_admin_fee: 25.00, appraisal_fee: 1950.00, initial_other_fees: 0,
          source_url: 'https://www.itau.com.br/emprestimos-financiamentos/credito-imobiliario',
          source_notes: 'Itaú SBPE: Relacionamento a partir de 12,95% + TR; Balcão até 14,85% + TR; Private a partir de 11,95% + TR; avaliação ref. R$ 1.950.',
          last_verified_at: verifiedDate, review_alert_days: 30,
          pending_fields: ['rate_offplan_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'],
          change_reason: 'Carga inicial Itaú Fase 1', created_at: nowIso
        }
      ],
      mortgage_development_agreements: [
        {
          id: 'magr-seed-1',
          organization_id: 'admin-org',
          development_id: 'deal-1',
          bank_id: 'mbank-caixa',
          modality_id: 'mmod-caixa-sbpe-tr',
          agreement_name: 'Convênio Obra Financiada Caixa — Jardim das Flores (Teste)',
          special_rate_pct: 10.49,
          special_ltv_sac_pct: 80,
          special_ltv_price_pct: 70,
          appraisal_fee_waived: true,
          valid_from: verifiedDate,
          valid_to: null,
          notes: 'Condição especial fictícia de teste para imóvel na planta/conveniado com a Caixa.',
          active: true,
          created_at: nowIso
        }
      ],
      economic_indices_cache: [
        { index_code: 'TR', label: 'Taxa Referencial (TR — 12 meses)', series_code: '226', annual_rate_pct: 1.92, monthly_rate_pct: 0.16, reference_date: verifiedDate, source_name: 'Banco Central do Brasil (SGS 226)', source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.226/dados/ultimos/12?formato=json', is_reference_only: false, is_fallback: false, stale_after_days: 7, fetched_at: nowIso },
        { index_code: 'IPCA', label: 'IPCA (Acumulado 12 meses)', series_code: '13522', annual_rate_pct: 4.63, monthly_rate_pct: 0.38, reference_date: verifiedDate, source_name: 'Banco Central / IBGE (SGS 13522)', source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.13522/dados/ultimos/1?formato=json', is_reference_only: false, is_fallback: false, stale_after_days: 7, fetched_at: nowIso },
        { index_code: 'SELIC', label: 'Taxa Selic Meta (Copom)', series_code: '432', annual_rate_pct: 14.25, monthly_rate_pct: null, reference_date: verifiedDate, source_name: 'Banco Central do Brasil (SGS 432)', source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.432/dados/ultimos/1?formato=json', is_reference_only: true, is_fallback: false, stale_after_days: 7, fetched_at: nowIso },
        { index_code: 'BCB_REF_SFH', label: 'Taxa Média Mercado BCB — Imobiliário Regulado (SFH)', series_code: '20773', annual_rate_pct: 10.65, monthly_rate_pct: null, reference_date: verifiedDate, source_name: 'Banco Central do Brasil (SGS 20773 — Referência)', source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.20773/dados/ultimos/1?formato=json', is_reference_only: true, is_fallback: false, stale_after_days: 15, fetched_at: nowIso },
        { index_code: 'BCB_REF_SFI', label: 'Taxa Média Mercado BCB — Imobiliário Mercado (SFI)', series_code: '20772', annual_rate_pct: 12.85, monthly_rate_pct: null, reference_date: verifiedDate, source_name: 'Banco Central do Brasil (SGS 20772 — Referência)', source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.20772/dados/ultimos/1?formato=json', is_reference_only: true, is_fallback: false, stale_after_days: 15, fetched_at: nowIso }
      ],
      mortgage_simulation_scenarios: []
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const role = (store.members || []).find(m => String(m.user_id) === String(uid))?.role || 'owner';

    const crud = (key, prefix, opts = {}) => {
      const arr = ensureArr(key);
      if (method === 'GET') return opts.global ? [...arr] : arr.filter(x => !x.organization_id || String(x.organization_id) === String(orgId));
      if (opts.adminOnly && !['owner', 'admin'].includes(role)) {
        throw Error('Somente proprietários e administradores podem alterar regras e taxas dos bancos.');
      }
      if (method === 'POST') {
        const row = { id: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, ...(opts.global ? {} : { organization_id: orgId }), created_at: new Date().toISOString(), ...body };
        arr.push(row);
        saveAdminStore(store);
        return [row];
      }
      if (method === 'PATCH') {
        const id = getParam('id');
        const idx = arr.findIndex(x => String(x.id) === String(id));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
        return [];
      }
      if (method === 'DELETE') {
        const id = getParam('id');
        store[key] = arr.filter(x => String(x.id) !== String(id));
        saveAdminStore(store);
        return [];
      }
      return [];
    };

    if (urlPath === 'mortgage_banks') return crud('mortgage_banks', 'mbank', { adminOnly: true });
    if (urlPath === 'mortgage_bank_modalities') return crud('mortgage_bank_modalities', 'mmod', { adminOnly: true });
    if (urlPath === 'mortgage_rule_versions') return crud('mortgage_rule_versions', 'mrule', { adminOnly: true });
    if (urlPath === 'mortgage_development_agreements') return crud('mortgage_development_agreements', 'magr', { adminOnly: true });
    if (urlPath === 'economic_indices_cache') return crud('economic_indices_cache', 'eidx', { global: true, adminOnly: true });
    if (urlPath === 'mortgage_simulation_scenarios') return crud('mortgage_simulation_scenarios', 'mscen');

    // Publicação versionada sem sobrescrever histórico
    if (urlPath === 'rpc/publish_mortgage_rule_version' && method === 'POST') {
      if (!['owner', 'admin'].includes(role)) throw Error('Somente proprietários e administradores podem publicar nova versão de regra.');
      const rules = ensureArr('mortgage_rule_versions');
      const modId = body.p_modality_id;
      const prevs = rules.filter(r => String(r.modality_id) === String(modId) && String(r.organization_id) === String(orgId));
      const nextVer = prevs.length ? Math.max(...prevs.map(r => Number(r.version || 1))) + 1 : 1;
      const newFrom = body.p_rule?.valid_from || new Date().toISOString().slice(0, 10);

      for (const p of prevs) {
        if (p.is_current) {
          p.is_current = false;
          if (!p.valid_to) p.valid_to = newFrom;
        }
      }

      const newRule = {
        ...body.p_rule,
        id: `mrule-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        organization_id: orgId,
        bank_id: body.p_bank_id,
        modality_id: modId,
        version: nextVer,
        is_current: true,
        valid_from: newFrom,
        created_by: uid,
        created_at: new Date().toISOString()
      };
      rules.push(newRule);
      saveAdminStore(store);
      return newRule.id;
    }

    // Simulação de refresh do cache de índices no servidor (ou fallback quando simulado offline)
    if (urlPath === 'rpc/refresh_indices_sandbox' && method === 'POST') {
      if (!['owner', 'admin'].includes(role)) throw Error('Somente proprietários e administradores podem atualizar índices.');
      const cache = ensureArr('economic_indices_cache');
      const nowIso = new Date().toISOString();
      const simulateOffline = Boolean(body.simulate_offline);
      for (const item of cache) {
        if (simulateOffline) {
          item.is_fallback = true;
        } else {
          item.is_fallback = false;
          item.fetched_at = nowIso;
          item.reference_date = nowIso.slice(0, 10);
        }
      }
      saveAdminStore(store);
      return { ok: !simulateOffline, warning: simulateOffline ? 'Fonte BCB temporariamente indisponível: mantendo último valor guardado em cache.' : null };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 2. INTERFACE DENTRO DE "CONFIGURAÇÃO → TAXAS E MÉTODOS" (ratesView)
  // --------------------------------------------------------------------------
  let injected = false;
  let activeSubTab = 'profiles'; // profiles | banks

  function ensureInjectedIntoRatesView() {
    const view = document.getElementById('ratesView');
    if (!view || injected) return;
    injected = true;

    const existingGrid = view.querySelector(':scope > .grid');
    if (!existingGrid) return;
    existingGrid.id = 'ratesLegacyProfilesPane';

    const tabBar = document.createElement('div');
    tabBar.className = 'crm-tabs';
    tabBar.id = 'ratesSubTabs';
    tabBar.innerHTML = `
      <button type="button" class="crm-tab-btn active" data-rates-tab="profiles">📊 Perfis de Taxas da Empresa</button>
      <button type="button" class="crm-tab-btn" data-rates-tab="banks">🏦 Bancos, Regras de Financiamento & Índices Online</button>
    `;
    view.insertBefore(tabBar, existingGrid);

    const banksPane = document.createElement('div');
    banksPane.id = 'ratesBanksAdminPane';
    banksPane.className = 'hidden';
    view.appendChild(banksPane);

    tabBar.querySelectorAll('[data-rates-tab]').forEach(btn => {
      btn.onclick = () => {
        activeSubTab = btn.dataset.ratesTab;
        syncTabs();
        paint();
      };
    });
  }

  function syncTabs() {
    document.querySelectorAll('[data-rates-tab]').forEach(b => b.classList.toggle('active', b.dataset.ratesTab === activeSubTab));
    document.getElementById('ratesLegacyProfilesPane')?.classList.toggle('hidden', activeSubTab !== 'profiles');
    document.getElementById('ratesBanksAdminPane')?.classList.toggle('hidden', activeSubTab !== 'banks');
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    ensureInjectedIntoRatesView();
    syncTabs();
    const pane = document.getElementById('ratesBanksAdminPane');
    if (!pane || activeSubTab !== 'banks') return;

    const ctx = B.getContext();
    const { esc, currency } = B;
    const admin = isAdmin(ctx);

    const banks = [...(ctx.mortgageBanks || [])].sort((a, b) => Number(a.display_order || 1) - Number(b.display_order || 1));
    const mods = ctx.mortgageModalities || [];
    const rules = ctx.mortgageRuleVersions || [];
    const agrs = ctx.mortgageAgreements || [];
    const indices = ctx.economicIndicesCache || [];

    const currentRules = rules.filter(r => r.is_current);
    const staleRules = currentRules.filter(r => daysSince(r.last_verified_at) > Number(r.review_alert_days || 30));
    const pendingRules = currentRules.filter(r => Array.isArray(r.pending_fields) && r.pending_fields.length > 0);
    const anyFallback = indices.some(i => i.is_fallback);
    const latestFetch = indices.map(i => i.fetched_at).filter(Boolean).sort().pop();

    const bankById = new Map(banks.map(b => [String(b.id), b]));
    const modById = new Map(mods.map(m => [String(m.id), m]));
    const devById = new Map((ctx.deals || []).map(d => [String(d.id), d.name]));

    pane.innerHTML = `
      <!-- 1. Cache de Índices Oficiais (Servidor BCB SGS) -->
      <div class="card cardpad" style="margin-bottom:14px">
        <div class="section-head">
          <div>
            <h2>📈 Índices Econômicos Oficiais em Cache (Servidor BCB SGS)</h2>
            <p>${latestFetch ? `Índices atualizados em <b>${new Date(latestFetch).toLocaleDateString('pt-BR')}</b>` : 'Cache inicial'} · O navegador lê apenas o cache do banco (Edge Function <code>sync-economic-indices</code>).</p>
          </div>
          <div class="actions">
            ${admin ? `<button type="button" class="btn small primary" id="btnRefreshBcbCache">🔄 Atualizar Índices no Servidor</button>` : ''}
          </div>
        </div>
        ${anyFallback ? `<div class="message warn" style="margin-bottom:10px">⚠️ <b>Fonte BCB temporariamente indisponível:</b> exibindo os últimos valores guardados em cache (desatualizados) sem travar a simulação.</div>` : ''}
        <div class="crm-kpis">
          ${indices.map(idx => `
            <div class="crm-kpi" style="${idx.is_reference_only ? 'background:#f8fafc' : ''}">
              <span>${esc(idx.index_code)} · SGS ${esc(idx.series_code)}</span>
              <strong>${Number(idx.annual_rate_pct).toFixed(2).replace('.', ',')}% a.a.</strong>
              <small>${esc(idx.label)}${idx.is_reference_only ? ' · <b>Referência BCB (não é taxa de banco)</b>' : ''}</small>
            </div>
          `).join('')}
        </div>
      </div>

      <!-- 2. Alertas de Revisão e Pendências -->
      ${(staleRules.length || pendingRules.length) ? `
        <div class="message warn" style="margin-bottom:14px">
          ${staleRules.length ? `<div>⏰ <b>${staleRules.length} regra(s) passaram do prazo de revisão</b> sem conferência recente.</div>` : ''}
          ${pendingRules.length ? `<div>⚠️ <b>${pendingRules.length} regra(s) possuem campos pendentes</b> (ex.: tabela MIP/DFI da seguradora ou taxas específicas não fixadas em tabela pública). Clique em <b>Nova versão</b> para preencher.</div>` : ''}
        </div>
      ` : ''}

      <!-- 3. Bancos e Ativação por Empresa -->
      <div class="card cardpad" style="margin-bottom:14px">
        <div class="section-head">
          <div>
            <h2>🏦 Bancos Habilitados na Empresa</h2>
            <p>Ative ou desative bancos para esta empresa ou cadastre bancos regionais/digitais (Inter, Banrisul, BRB, Sicoob, Sicredi).</p>
          </div>
          <div class="actions">
            ${admin && !banks.length ? `<button type="button" class="btn small cyan" id="btnSeedDefaultMortgageCatalog">⚡ Carregar catálogo inicial (5 bancos — Fase 1)</button>` : ''}
            ${admin ? `<button type="button" class="btn small primary" id="btnAddMortgageBank">＋ Novo Banco</button>` : ''}
            ${admin ? `<button type="button" class="btn small" id="btnAddMortgageModality">＋ Nova Modalidade</button>` : ''}
          </div>
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${banks.map(b => `
            <div style="border:1px solid #e2e8ef;border-top:4px solid ${esc(b.brand_color || '#1468d4')};border-radius:12px;padding:10px 14px;min-width:190px;background:${b.active ? '#fff' : '#f8fafc'};opacity:${b.active ? '1' : '.65'}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                <strong>${esc(b.short_name)}</strong>
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;cursor:pointer">
                  <input type="checkbox" data-bank-active="${esc(b.id)}" ${b.active ? 'checked' : ''} ${admin ? '' : 'disabled'}> ${b.active ? 'Ativo' : 'Inativo'}
                </label>
              </div>
              <div class="mini" style="margin-top:4px">${esc(b.name)} · ${mods.filter(m => String(m.bank_id) === String(b.id)).length} modalidade(s)</div>
            </div>
          `).join('')}
        </div>
      </div>

      <!-- 4. Tabela Versionada de Regras e Taxas por Banco e Modalidade -->
      <div class="card cardpad" style="margin-bottom:14px">
        <div class="section-head">
          <div>
            <h2>📋 Regras e Taxas Vigentes por Banco e Modalidade (Versionadas)</h2>
            <p>Editar uma regra publica uma <b>nova versão com vigência</b>, preservando o histórico para simulações anteriores.</p>
          </div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead>
              <tr>
                <th>Banco / Modalidade</th>
                <th>Índice / Sistemas</th>
                <th>Cota Máx. (SAC / Price)</th>
                <th>Prazo / Idade / Renda</th>
                <th>Taxas a.a. (Balcão / Relac. / Pref.)</th>
                <th>Tarifas (Adm / Aval.)</th>
                <th>Vigência / Revisão</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              ${currentRules.map(r => {
                const bank = bankById.get(String(r.bank_id));
                const mod = modById.get(String(r.modality_id));
                const stale = daysSince(r.last_verified_at) > Number(r.review_alert_days || 30);
                const hasPend = Array.isArray(r.pending_fields) && r.pending_fields.length > 0;
                const fmtRate = (v) => (v !== null && v !== undefined && v !== '') ? `${Number(v).toFixed(2)}%` : '<span style="color:#b45309">Pendente</span>';
                return `<tr>
                  <td><strong>${esc(bank?.short_name || 'Banco')}</strong><br><span class="mini">${esc(mod?.name || '')} · <code>v${r.version}</code></span></td>
                  <td><span class="tag blue">${esc(INDEX_LABELS[mod?.index_name] || mod?.index_name || 'TR')}</span><br><span class="mini">${esc((mod?.amortization_systems || ['SAC', 'PRICE']).join(' / '))}</span></td>
                  <td>Novo: <b>${r.max_ltv_sac_new_pct}%</b> / <b>${r.max_ltv_price_new_pct}%</b><br><span class="mini">Usado: ${r.max_ltv_sac_used_pct}% / ${r.max_ltv_price_used_pct}%</span></td>
                  <td>${r.max_term_months}m · ${Math.floor((r.max_age_plus_term_months || 966) / 12)}a${(r.max_age_plus_term_months || 966) % 12}m<br><span class="mini">Comprom.: ${r.max_income_commitment_sac_pct}%</span></td>
                  <td>${fmtRate(r.rate_new_balcao_pct)} / ${fmtRate(r.rate_new_relationship_pct)} / ${fmtRate(r.rate_new_preferential_pct)}<br><span class="mini">Base: ${r.rate_basis === 'effective' ? 'Efetiva' : 'Nominal'}</span></td>
                  <td>${currency(r.monthly_admin_fee || 0)}/mês<br><span class="mini">Aval.: ${r.appraisal_fee !== null && r.appraisal_fee !== undefined ? currency(r.appraisal_fee) : 'Pendente'}</span></td>
                  <td>
                    Desde ${fmtBrDate(r.valid_from)}<br>
                    <span class="mini" style="color:${stale ? '#dc2626;font-weight:700' : '#475569'}">Conf.: ${fmtBrDate(r.last_verified_at)} ${stale ? '(Revisar!)' : ''}</span>
                    ${hasPend ? `<br><span class="crm-pill warn" style="font-size:10px">${r.pending_fields.length} pendência(s)</span>` : ''}
                  </td>
                  <td>
                    <div style="display:flex;gap:5px;flex-wrap:wrap">
                      ${admin ? `<button type="button" class="btn small primary" data-rule-newver="${esc(r.id)}">Nova versão</button>` : ''}
                      <button type="button" class="btn small" data-rule-hist="${esc(r.modality_id)}">📜 Histórico</button>
                    </div>
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <!-- 5. Convênios e Taxas Especiais por Empreendimento -->
      <div class="card cardpad">
        <div class="section-head">
          <div>
            <h2>🏢 Convênios e Taxas Especiais por Empreendimento</h2>
            <p>Configure taxas ou cotas diferenciadas para empreendimentos com parceria/obra financiada em bancos específicos.</p>
          </div>
          <div class="actions">
            ${admin ? `<button type="button" class="btn small primary" id="btnAddMortgageAgreement">＋ Novo Convênio</button>` : ''}
          </div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Convênio / Empreendimento</th><th>Banco / Modalidade</th><th>Taxa Especial</th><th>Cotas (SAC / Price)</th><th>Avaliação</th><th>Ações</th></tr></thead>
            <tbody>
              ${agrs.length ? agrs.map(a => `<tr>
                <td><strong>${esc(a.agreement_name)}</strong><br><span class="mini">${esc(devById.get(String(a.development_id)) || 'Empreendimento')}</span></td>
                <td>${esc(bankById.get(String(a.bank_id))?.short_name || 'Banco')}<br><span class="mini">${esc(modById.get(String(a.modality_id))?.name || 'Todas')}</span></td>
                <td><b>${a.special_rate_pct !== null && a.special_rate_pct !== undefined ? Number(a.special_rate_pct).toFixed(2) + '% a.a.' : 'Padrão'}</b></td>
                <td>${a.special_ltv_sac_pct || '—'}% / ${a.special_ltv_price_pct || '—'}%</td>
                <td>${a.appraisal_fee_waived ? '<span class="crm-pill ok">Isenta</span>' : 'Padrão'}</td>
                <td>${admin ? `<button type="button" class="btn small danger" data-agr-del="${esc(a.id)}">Excluir</button>` : '<span class="mini">Leitura</span>'}</td>
              </tr>`).join('') : '<tr><td colspan="6" class="empty">Nenhum convênio cadastrado por empreendimento.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;

    // Bindings
    const btnRef = document.getElementById('btnRefreshBcbCache');
    if (btnRef) btnRef.onclick = async () => {
      try {
        if (!B.isAdminSession()) {
          const r = await B.callEdgeFunction('sync-economic-indices', {});
          await B.refreshView();
          B.toast(r.warning || `Índices atualizados no servidor (${(r.updated || []).join(', ')}).`);
        } else {
          await B.rest('rpc/refresh_indices_sandbox', { method: 'POST', body: JSON.stringify({ simulate_offline: false }) });
          await B.refreshView();
          B.toast('Cache de índices oficiais (TR, IPCA, Selic, Ref. BCB) atualizado!');
        }
      } catch (e) { B.toast(e.message); }
    };

    pane.querySelectorAll('[data-bank-active]').forEach(chk => chk.onchange = async () => {
      await B.rest(`mortgage_banks?id=eq.${encodeURIComponent(chk.dataset.bankActive)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ active: chk.checked })
      });
      await B.refreshView();
      B.toast(chk.checked ? 'Banco ativado para a empresa.' : 'Banco desativado para a empresa.');
    });

    const btnSeed = document.getElementById('btnSeedDefaultMortgageCatalog');
    if (btnSeed) btnSeed.onclick = async () => {
      btnSeed.disabled = true;
      try {
        await seedDefaultCatalogForCurrentOrg();
      } catch (e) {
        B.toast(e.message || 'Erro ao carregar catálogo inicial de bancos.');
      } finally {
        btnSeed.disabled = false;
      }
    };

    const btnBank = document.getElementById('btnAddMortgageBank');
    if (btnBank) btnBank.onclick = () => openNewBankModal();
    const btnMod = document.getElementById('btnAddMortgageModality');
    if (btnMod) btnMod.onclick = () => openNewModalityModal();
    const btnAgr = document.getElementById('btnAddMortgageAgreement');
    if (btnAgr) btnAgr.onclick = () => openNewAgreementModal();

    pane.querySelectorAll('[data-rule-newver]').forEach(b => b.onclick = () => openPublishRuleVersionModal(b.dataset.ruleNewver));
    pane.querySelectorAll('[data-rule-hist]').forEach(b => b.onclick = () => openRuleHistoryModal(b.dataset.ruleHist));
    pane.querySelectorAll('[data-agr-del]').forEach(b => b.onclick = async () => {
      if (!confirm('Remover este convênio bancário?')) return;
      await B.rest(`mortgage_development_agreements?id=eq.${encodeURIComponent(b.dataset.agrDel)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'DELETE' });
      await B.refreshView();
      B.toast('Convênio removido.');
    });
  }

  function openNewBankModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    B.openModal('＋ Cadastrar Novo Banco', 'Adicione bancos regionais ou digitais (Inter, Banrisul, BRB, Sicoob, Sicredi) para esta empresa.', `
      <div class="grid">
        <div class="field col4"><label>Código (slug) *</label><input id="nbCode" placeholder="ex: inter"></div>
        <div class="field col5"><label>Nome oficial *</label><input id="nbName" placeholder="ex: Banco Inter S.A."></div>
        <div class="field col3"><label>Nome curto *</label><input id="nbShort" placeholder="ex: Inter"></div>
        <div class="field col4"><label>Cor da marca</label><input id="nbColor" type="color" value="#ff7a00"></div>
        <div class="field col8"><label>URL oficial de crédito imobiliário</label><input id="nbUrl" placeholder="https://..."></div>
      </div>
    `, async () => {
      const code = document.getElementById('nbCode').value.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
      const name = document.getElementById('nbName').value.trim();
      const shortName = document.getElementById('nbShort').value.trim() || name;
      if (code.length < 2 || name.length < 2) throw Error('Informe código e nome oficial do banco.');
      await B.rest('mortgage_banks?select=*', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          organization_id: ctx.org.id, code, name, short_name: shortName,
          brand_color: document.getElementById('nbColor').value,
          official_url: document.getElementById('nbUrl').value.trim() || null,
          active: true, display_order: (ctx.mortgageBanks || []).length + 1
        })
      });
      await B.refreshView();
      B.toast(`Banco "${shortName}" cadastrado!`);
    });
  }

  function openNewModalityModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const bankOpts = (ctx.mortgageBanks || []).map(b => `<option value="${B.esc(b.id)}">${B.esc(b.name)}</option>`).join('');
    B.openModal('＋ Nova Modalidade de Crédito', 'Cadastre uma nova linha de financiamento (ex.: SBPE IPCA, Poupança+, MCMV) com regra inicial v1.', `
      <div class="grid">
        <div class="field col6"><label>Banco *</label><select id="nmBank">${bankOpts}</select></div>
        <div class="field col6"><label>Código da modalidade *</label><input id="nmCode" placeholder="ex: SBPE_IPCA"></div>
        <div class="field col6"><label>Nome exibido *</label><input id="nmName" placeholder="ex: Crédito Imobiliário IPCA"></div>
        <div class="field col3"><label>Funding</label><select id="nmFund">${Object.entries(FUNDING_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
        <div class="field col3"><label>Índice</label><select id="nmIdx">${Object.entries(INDEX_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
      </div>
    `, async () => {
      const bankId = document.getElementById('nmBank').value;
      const code = document.getElementById('nmCode').value.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      const name = document.getElementById('nmName').value.trim();
      if (!bankId || code.length < 2 || name.length < 2) throw Error('Preencha banco, código e nome.');
      const res = await B.rest('mortgage_bank_modalities?select=*', {
        method: 'POST', headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ organization_id: ctx.org.id, bank_id: bankId, modality_code: code, name, funding_source: document.getElementById('nmFund').value, index_name: document.getElementById('nmIdx').value, amortization_systems: ['SAC', 'PRICE'], allows_fgts: true, active: true })
      });
      const created = Array.isArray(res) ? res[0] : res;
      if (created?.id) {
        await B.rest('rpc/publish_mortgage_rule_version', {
          method: 'POST',
          body: JSON.stringify({
            p_organization_id: ctx.org.id, p_bank_id: bankId, p_modality_id: created.id,
            p_rule: { valid_from: B.getBrasiliaDateIso(), last_verified_at: B.getBrasiliaDateIso(), pending_fields: ['rate_new_balcao_pct', 'mip_age_brackets_json', 'dfi_monthly_pct'], change_reason: 'Criação de nova modalidade' }
          })
        });
      }
      await B.refreshView();
      B.toast(`Modalidade "${name}" criada com versão v1!`);
    });
  }

  function openPublishRuleVersionModal(ruleId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const r = (ctx.mortgageRuleVersions || []).find(x => String(x.id) === String(ruleId));
    if (!r) return;
    const numVal = (v) => (v !== null && v !== undefined && v !== '') ? String(v) : '';

    B.openModal(`Nova Versão de Regra (atual v${r.version} → v${Number(r.version) + 1})`, 'A versão antiga permanece salva no histórico para preservar simulações já emitidas.', `
      <div class="grid">
        <div class="field col3"><label>Vigência a partir de *</label><input id="rvFrom" type="date" value="${B.getBrasiliaDateIso()}"></div>
        <div class="field col3"><label>Data da conferência *</label><input id="rvVerif" type="date" value="${B.getBrasiliaDateIso()}"></div>
        <div class="field col3"><label>Base da taxa</label><select id="rvBasis"><option value="nominal" ${r.rate_basis === 'nominal' ? 'selected' : ''}>Nominal a.a.</option><option value="effective" ${r.rate_basis === 'effective' ? 'selected' : ''}>Efetiva a.a.</option></select></div>
        <div class="field col3"><label>Alerta revisão (dias)</label><input id="rvAlertDays" type="number" value="${Number(r.review_alert_days || 30)}"></div>

        <div class="field col3"><label>Taxa Novo Balcão (%)</label><input id="rvNewBal" type="number" step="0.01" value="${numVal(r.rate_new_balcao_pct)}" placeholder="Pendente"></div>
        <div class="field col3"><label>Taxa Novo Relac. (%)</label><input id="rvNewRel" type="number" step="0.01" value="${numVal(r.rate_new_relationship_pct)}" placeholder="Pendente"></div>
        <div class="field col3"><label>Taxa Novo Pref. (%)</label><input id="rvNewPref" type="number" step="0.01" value="${numVal(r.rate_new_preferential_pct)}" placeholder="Pendente"></div>
        <div class="field col3"><label>Taxa Na Planta (%)</label><input id="rvOffplan" type="number" step="0.01" value="${numVal(r.rate_offplan_pct)}" placeholder="Pendente"></div>

        <div class="field col3"><label>Cota SAC Novo (%)</label><input id="rvLtvSacN" type="number" step="0.5" value="${Number(r.max_ltv_sac_new_pct)}"></div>
        <div class="field col3"><label>Cota Price Novo (%)</label><input id="rvLtvPriN" type="number" step="0.5" value="${Number(r.max_ltv_price_new_pct)}"></div>
        <div class="field col3"><label>Prazo Máx. (meses)</label><input id="rvMaxTerm" type="number" value="${Number(r.max_term_months)}"></div>
        <div class="field col3"><label>Idade+Prazo (meses)</label><input id="rvMaxAge" type="number" value="${Number(r.max_age_plus_term_months || 966)}"></div>

        <div class="field col3"><label>Comprom. SAC (%)</label><input id="rvIncSac" type="number" value="${Number(r.max_income_commitment_sac_pct || 30)}"></div>
        <div class="field col3"><label>Teto Imóvel SFH (R$)</label><input id="rvMaxSfh" type="number" value="${numVal(r.max_property_value_sfh)}"></div>
        <div class="field col3"><label>Tarifa Adm./mês (R$)</label><input id="rvAdmFee" type="number" step="0.01" value="${Number(r.monthly_admin_fee ?? 25)}"></div>
        <div class="field col3"><label>Tarifa Avaliação (R$)</label><input id="rvApprFee" type="number" step="0.01" value="${numVal(r.appraisal_fee)}" placeholder="Pendente"></div>

        <div class="field col4"><label>DFI Mensal (% s/ imóvel)</label><input id="rvDfi" type="number" step="0.0001" value="${numVal(r.dfi_monthly_pct)}" placeholder="ex: 0.0079"></div>
        <div class="field col8"><label>URL Fonte Oficial</label><input id="rvSrcUrl" value="${esc(r.source_url || '')}"></div>
        <div class="field col12"><label>Motivo da alteração / observações</label><input id="rvReason" value="Atualização de tabela vigente"></div>
      </div>
    `, async () => {
      const parseOpt = (id) => { const v = document.getElementById(id).value.trim(); return v === '' ? null : Number(v); };
      const nextRule = {
        ...r,
        valid_from: document.getElementById('rvFrom').value || B.getBrasiliaDateIso(),
        valid_to: null,
        last_verified_at: document.getElementById('rvVerif').value || B.getBrasiliaDateIso(),
        rate_basis: document.getElementById('rvBasis').value,
        review_alert_days: Math.max(7, Number(document.getElementById('rvAlertDays').value || 30)),
        rate_new_balcao_pct: parseOpt('rvNewBal'),
        rate_new_relationship_pct: parseOpt('rvNewRel'),
        rate_new_preferential_pct: parseOpt('rvNewPref'),
        rate_used_balcao_pct: parseOpt('rvNewBal'),
        rate_used_relationship_pct: parseOpt('rvNewRel'),
        rate_used_preferential_pct: parseOpt('rvNewPref'),
        rate_offplan_pct: parseOpt('rvOffplan'),
        max_ltv_sac_new_pct: Number(document.getElementById('rvLtvSacN').value || 80),
        max_ltv_price_new_pct: Number(document.getElementById('rvLtvPriN').value || 80),
        max_term_months: Number(document.getElementById('rvMaxTerm').value || 420),
        max_age_plus_term_months: Number(document.getElementById('rvMaxAge').value || 966),
        max_income_commitment_sac_pct: Number(document.getElementById('rvIncSac').value || 30),
        max_property_value_sfh: parseOpt('rvMaxSfh'),
        monthly_admin_fee: Number(document.getElementById('rvAdmFee').value || 0),
        appraisal_fee: parseOpt('rvApprFee'),
        dfi_monthly_pct: parseOpt('rvDfi'),
        source_url: document.getElementById('rvSrcUrl').value.trim() || null,
        change_reason: document.getElementById('rvReason').value.trim() || 'Atualização de regra'
      };
      // Recalcular pendências automaticamente
      const pend = [];
      if (nextRule.rate_new_balcao_pct === null) pend.push('rate_new_balcao_pct');
      if (nextRule.dfi_monthly_pct === null) pend.push('dfi_monthly_pct');
      if (!Array.isArray(nextRule.mip_age_brackets_json) || !nextRule.mip_age_brackets_json.length) pend.push('mip_age_brackets_json');
      nextRule.pending_fields = pend;

      await B.rest('rpc/publish_mortgage_rule_version', {
        method: 'POST',
        body: JSON.stringify({ p_organization_id: ctx.org.id, p_bank_id: r.bank_id, p_modality_id: r.modality_id, p_rule: nextRule })
      });
      await B.refreshView();
      B.toast(`Nova versão v${Number(r.version) + 1} publicada! Versão anterior preservada no histórico.`);
    }, { wide: true });
  }

  function openRuleHistoryModal(modalityId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const hist = (ctx.mortgageRuleVersions || []).filter(r => String(r.modality_id) === String(modalityId)).sort((a, b) => Number(b.version) - Number(a.version));
    B.openModal('📜 Histórico de Versões da Regra', `${hist.length} versão(ões) preservada(s) sem sobrescrever histórico.`, `
      <div class="tablewrap">
        <table class="table">
          <thead><tr><th>Versão</th><th>Vigência</th><th>Taxa Balcão / Relac.</th><th>Cota SAC/Price</th><th>Conferida em</th><th>Motivo</th></tr></thead>
          <tbody>
            ${hist.map(h => `<tr>
              <td><b>v${h.version}</b> ${h.is_current ? '<span class="crm-pill ok">Vigente</span>' : '<span class="mini">Encerrada</span>'}</td>
              <td>${fmtBrDate(h.valid_from)} → ${h.valid_to ? fmtBrDate(h.valid_to) : 'Atual'}</td>
              <td>${h.rate_new_balcao_pct ?? '—'}% / ${h.rate_new_relationship_pct ?? '—'}%</td>
              <td>${h.max_ltv_sac_new_pct}% / ${h.max_ltv_price_new_pct}%</td>
              <td>${fmtBrDate(h.last_verified_at)}</td>
              <td class="mini">${B.esc(h.change_reason || '—')}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    `, async () => {}, { wide: true });
    document.getElementById('modalConfirm').textContent = 'Fechar';
  }

  function openNewAgreementModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const devOpts = (ctx.deals || []).map(d => `<option value="${B.esc(d.id)}">${B.esc(d.name)}</option>`).join('');
    const bankOpts = (ctx.mortgageBanks || []).map(b => `<option value="${B.esc(b.id)}">${B.esc(b.name)}</option>`).join('');
    B.openModal('＋ Novo Convênio Bancário por Empreendimento', 'Defina taxas ou cotas especiais para um empreendimento conveniado.', `
      <div class="grid">
        <div class="field col6"><label>Empreendimento *</label><select id="naDev">${devOpts}</select></div>
        <div class="field col6"><label>Banco parceiro *</label><select id="naBank">${bankOpts}</select></div>
        <div class="field col12"><label>Nome do convênio *</label><input id="naName" placeholder="Ex.: Convênio Obra Financiada Caixa — Taxa Especial"></div>
        <div class="field col4"><label>Taxa especial (% a.a.)</label><input id="naRate" type="number" step="0.01" placeholder="ex: 10.25"></div>
        <div class="field col4"><label>Cota SAC especial (%)</label><input id="naLtvSac" type="number" value="80"></div>
        <div class="field col4"><label>Cota Price especial (%)</label><input id="naLtvPri" type="number" value="70"></div>
        <div class="field col12"><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="naWaive" style="width:auto;height:auto"> Isenção de tarifa de avaliação no convênio</label></div>
      </div>
    `, async () => {
      const name = document.getElementById('naName').value.trim();
      if (name.length < 2) throw Error('Informe o nome do convênio.');
      await B.rest('mortgage_development_agreements?select=*', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          organization_id: ctx.org.id,
          development_id: document.getElementById('naDev').value,
          bank_id: document.getElementById('naBank').value,
          agreement_name: name,
          special_rate_pct: document.getElementById('naRate').value ? Number(document.getElementById('naRate').value) : null,
          special_ltv_sac_pct: Number(document.getElementById('naLtvSac').value || 80),
          special_ltv_price_pct: Number(document.getElementById('naLtvPri').value || 70),
          appraisal_fee_waived: document.getElementById('naWaive').checked,
          valid_from: B.getBrasiliaDateIso(),
          active: true
        })
      });
      await B.refreshView();
      B.toast('Convênio bancário cadastrado!');
    });
  }

  // Carga idempotente do catálogo inicial da Fase 1 (10/12/2026) no Supabase da empresa atual
  // Não inventa taxas: persiste exatamente as regras pesquisadas na Fase 1 (com pendências explícitas em NULL)
  // e dispara sync-economic-indices no servidor para buscar TR/IPCA/Selic/SFH/SFI oficiais do BCB.
  async function seedDefaultCatalogForCurrentOrg() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) throw new Error('Bridge do CalcuLar indisponível.');
    const ctx = B.getContext();
    if (!ctx?.org?.id) throw new Error('Nenhuma empresa ativa encontrada.');
    if (!isAdmin(ctx)) throw new Error('Somente proprietários e administradores podem carregar o catálogo inicial de bancos.');

    // 1. Tenta primeiro a RPC versionada no servidor (quando a migração 202612230001 estiver aplicada)
    let seededViaRpc = false;
    if (!B.isAdminSession()) {
      try {
        await B.rest('rpc/seed_default_mortgage_catalog', {
          method: 'POST',
          body: JSON.stringify({ p_organization_id: ctx.org.id })
        });
        seededViaRpc = true;
      } catch (rpcErr) {
        const msg = String(rpcErr?.message || '');
        if (!/404|not found|could not find the function|does not exist/i.test(msg)) {
          throw rpcErr;
        }
      }
    }

    // 2. Fallback seguro autenticado via PostgREST + publish_mortgage_rule_version (mesmo RLS de owner/admin)
    if (!seededViaRpc) {
      const defaults = getDefaultPhase2MortgageStore('2026-12-10');
      const existingBanks = await B.rest(`mortgage_banks?select=id,code&organization_id=eq.${encodeURIComponent(ctx.org.id)}`);
      const bankIdByCode = new Map((existingBanks || []).map(b => [String(b.code), b.id]));
      const legacyBankCodeById = new Map(defaults.mortgage_banks.map(b => [b.id, b.code]));

      for (const b of defaults.mortgage_banks) {
        if (!bankIdByCode.has(b.code)) {
          const inserted = await B.rest('mortgage_banks?select=id,code', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              organization_id: ctx.org.id,
              code: b.code,
              name: b.name,
              short_name: b.short_name,
              brand_color: b.brand_color,
              official_url: b.official_url,
              active: b.active,
              display_order: b.display_order
            })
          });
          const row = Array.isArray(inserted) ? inserted[0] : inserted;
          if (row?.id) bankIdByCode.set(b.code, row.id);
        }
      }

      const existingMods = await B.rest(`mortgage_bank_modalities?select=id,bank_id,modality_code&organization_id=eq.${encodeURIComponent(ctx.org.id)}`);
      const modIdByKey = new Map((existingMods || []).map(m => [`${m.bank_id}::${m.modality_code}`, m.id]));
      const realModByLegacyId = new Map();

      for (const m of defaults.mortgage_bank_modalities) {
        const bankCode = legacyBankCodeById.get(m.bank_id);
        const realBankId = bankIdByCode.get(bankCode);
        if (!realBankId) continue;
        const key = `${realBankId}::${m.modality_code}`;
        let realModId = modIdByKey.get(key);
        if (!realModId) {
          const inserted = await B.rest('mortgage_bank_modalities?select=id,bank_id,modality_code', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              organization_id: ctx.org.id,
              bank_id: realBankId,
              modality_code: m.modality_code,
              name: m.name,
              funding_source: m.funding_source,
              index_name: m.index_name,
              amortization_systems: m.amortization_systems,
              allows_fgts: m.allows_fgts,
              active: m.active
            })
          });
          const row = Array.isArray(inserted) ? inserted[0] : inserted;
          realModId = row?.id;
          if (realModId) modIdByKey.set(key, realModId);
        }
        if (realModId) realModByLegacyId.set(m.id, { bankId: realBankId, modalityId: realModId });
      }

      const existingRules = await B.rest(`mortgage_rule_versions?select=modality_id&organization_id=eq.${encodeURIComponent(ctx.org.id)}&is_current=eq.true`);
      const modIdsWithRule = new Set((existingRules || []).map(r => String(r.modality_id)));

      for (const r of defaults.mortgage_rule_versions) {
        const mapped = realModByLegacyId.get(r.modality_id);
        if (!mapped || modIdsWithRule.has(String(mapped.modalityId))) continue;
        const rulePayload = { ...r };
        delete rulePayload.id;
        delete rulePayload.organization_id;
        delete rulePayload.bank_id;
        delete rulePayload.modality_id;
        delete rulePayload.version;
        delete rulePayload.is_current;
        delete rulePayload.created_at;
        await B.rest('rpc/publish_mortgage_rule_version', {
          method: 'POST',
          body: JSON.stringify({
            p_organization_id: ctx.org.id,
            p_bank_id: mapped.bankId,
            p_modality_id: mapped.modalityId,
            p_rule: rulePayload
          })
        });
      }
    }

    // 3. Atualiza cache de índices oficiais no servidor (BCB SGS) se disponível
    let indicesWarning = '';
    if (!B.isAdminSession()) {
      try {
        await B.callEdgeFunction('sync-economic-indices', {});
      } catch (e) {
        indicesWarning = ' (índices BCB pendentes: clique em Atualizar Índices em Taxas e métodos)';
      }
    }

    await B.refreshView();
    B.toast(`Catálogo inicial dos 5 bancos carregado (base 10/12/2026 — revise as taxas vigentes)${indicesWarning}.`);
    return true;
  }

  function openBanksTab() {
    activeSubTab = 'banks';
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (B?.navigate) B.navigate('rates');
    ensureInjectedIntoRatesView();
    syncTabs();
    paint();
  }

  window.__CALCULAR_MORTGAGE_ADMIN__ = {
    getDefaultPhase2MortgageStore,
    handleLocalRest,
    paint,
    daysSince,
    seedDefaultCatalogForCurrentOrg,
    openBanksTab
  };
})();
