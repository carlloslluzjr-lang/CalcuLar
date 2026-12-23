/* ============================================================================
 * CalcuLar Simulador Imobiliário — Fase 3: Simulação Automática Multi-Banco
 * Exclusivo para a aba "Imóvel" (com os 7 subtipos existentes).
 * Reaproveita o núcleo matemático de amortização do CalcuLar (SAC/Price/SACOQ)
 * e consome exclusivamente regras versionadas e cache de índices do banco.
 * ============================================================================ */
(function () {
  'use strict';

  const MANDATORY_DISCLAIMER =
    'Simulação estimada, sem valor de proposta ou aprovação de crédito. Taxas, cotas e condições dependem de análise do banco e podem mudar.';

  const PROFILE_LABELS = {
    novo: 'Imóvel novo',
    usado: 'Imóvel usado',
    na_planta: 'Na planta / obra financiada',
    conveniado: 'Empreendimento conveniado'
  };

  const RELATIONSHIP_LABELS = {
    balcao: 'Balcão (sem relacionamento)',
    relacionamento: 'Com relacionamento bancário',
    preferencial: 'Preferencial / Private'
  };

  const INDEX_LABELS = {
    TR: 'TR',
    IPCA: 'IPCA',
    FIXED: 'Taxa Fixa',
    POUPANCA: 'Poupança+',
    NONE: 'Sem índice'
  };

  function round2(v) {
    return Math.round((Number(v) + Number.EPSILON) * 100) / 100;
  }

  function fmtBrDate(iso) {
    if (!iso) return '—';
    const m = String(iso).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
  }

  function fmtPct(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return `${Number(v).toFixed(digits).replace('.', ',')}%`;
  }

  function fmtMoneyInput(num) {
    const n = Number(num) || 0;
    return new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  }

  function parseMoney(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return 0;
    const s = trimmed.replace(/[R$\s]/g, '');
    if (!/^-?[\d.,]+$/.test(s)) return NaN;
    if (s.includes(',')) return Number(s.replace(/\./g, '').replace(',', '.'));
    if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ''));
    return Number(s);
  }

  // Idade exata em meses completos a partir da data de nascimento
  function calcAgeMonths(birthDateIso, refDate = new Date()) {
    if (!birthDateIso) return null;
    const m = String(birthDateIso).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
    const b = new Date(y, mo, d);
    if (Number.isNaN(b.getTime())) return null;
    let months = (refDate.getFullYear() - y) * 12 + (refDate.getMonth() - mo);
    if (refDate.getDate() < d) months -= 1;
    return Math.max(0, months);
  }

  function fmtAgeMonths(months) {
    if (months === null || months === undefined || !Number.isFinite(months)) return '—';
    const y = Math.floor(months / 12);
    const rem = months % 12;
    return rem ? `${y}a ${rem}m` : `${y} anos`;
  }

  // Taxa mensal/anual nominal vs efetiva
  function resolveRates(ratePct, rateBasis) {
    const r = Math.max(0, Number(ratePct) || 0);
    if (r === 0) return { nominalAnnualPct: 0, effectiveAnnualPct: 0, monthlyRate: 0 };
    if (rateBasis === 'nominal') {
      const monthlyRate = (r / 100) / 12;
      const effectiveAnnualPct = (Math.pow(1 + monthlyRate, 12) - 1) * 100;
      return { nominalAnnualPct: r, effectiveAnnualPct, monthlyRate };
    }
    const monthlyRate = Math.pow(1 + r / 100, 1 / 12) - 1;
    const nominalAnnualPct = monthlyRate * 12 * 100;
    return { nominalAnnualPct, effectiveAnnualPct: r, monthlyRate };
  }

  // MIP por faixa etária (quando cadastrada na regra; sem suposição quando vazia)
  function lookupMipPct(brackets, ageYears) {
    if (!Array.isArray(brackets) || !brackets.length || !Number.isFinite(ageYears)) return null;
    for (const br of brackets) {
      const minA = Number(br.min_age ?? br.minAge ?? 0);
      const maxA = Number(br.max_age ?? br.maxAge ?? 120);
      if (ageYears >= minA && ageYears <= maxA) {
        const pct = Number(br.monthly_pct ?? br.pct ?? br.rate);
        if (Number.isFinite(pct) && pct >= 0) return pct;
      }
    }
    return null;
  }

  // Cálculo do CET estimado (% a.a.) via bisseção sobre fluxo de caixa líquido (TIR mensal -> anual)
  function computeEstimatedCetAnnualPct(netDisbursed, monthlyCashFlows) {
    if (!netDisbursed || netDisbursed <= 0 || !Array.isArray(monthlyCashFlows) || !monthlyCashFlows.length) return null;
    const totalOut = monthlyCashFlows.reduce((acc, x) => acc + (Number(x) || 0), 0);
    if (totalOut <= netDisbursed) return 0;

    const npv = (rm) => {
      let s = -netDisbursed;
      let disc = 1;
      const f = 1 + rm;
      for (let i = 0; i < monthlyCashFlows.length; i++) {
        disc *= f;
        s += (Number(monthlyCashFlows[i]) || 0) / disc;
      }
      return s;
    };

    let lo = 0;
    let hi = 0.08; // até ~151% a.a.
    while (npv(hi) > 0 && hi < 0.5) hi *= 2;
    if (npv(hi) > 0) return null;

    for (let it = 0; it < 55; it++) {
      const mid = (lo + hi) / 2;
      if (npv(mid) > 0) lo = mid;
      else hi = mid;
    }
    const rm = (lo + hi) / 2;
    return (Math.pow(1 + rm, 12) - 1) * 100;
  }

  // Resolve qual taxa da regra usar segundo perfil do imóvel + relacionamento + convênio
  function resolveRuleInterestRate(rule, agreement, propertyProfile, relationshipTier) {
    if (agreement && agreement.special_rate_pct !== null && agreement.special_rate_pct !== undefined && agreement.special_rate_pct !== '') {
      return {
        ratePct: Number(agreement.special_rate_pct),
        sourceLabel: `Convênio (${agreement.agreement_name})`,
        isAgreement: true
      };
    }

    const pick = (arr) => {
      for (const [val, label] of arr) {
        if (val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val))) {
          return { ratePct: Number(val), sourceLabel: label, isAgreement: false };
        }
      }
      return { ratePct: null, sourceLabel: 'Taxa pendente de cadastro', isAgreement: false };
    };

    if (propertyProfile === 'na_planta') {
      return pick([
        [rule.rate_offplan_pct, 'Imóvel na planta'],
        relationshipTier === 'preferencial' ? [rule.rate_new_preferential_pct, 'Novo — Preferencial'] : [null, ''],
        relationshipTier === 'relacionamento' ? [rule.rate_new_relationship_pct, 'Novo — Relacionamento'] : [null, ''],
        [rule.rate_new_balcao_pct, 'Novo — Balcão']
      ]);
    }

    if (propertyProfile === 'usado') {
      if (relationshipTier === 'preferencial') {
        return pick([
          [rule.rate_used_preferential_pct, 'Usado — Preferencial'],
          [rule.rate_used_relationship_pct, 'Usado — Relacionamento'],
          [rule.rate_used_balcao_pct, 'Usado — Balcão'],
          [rule.rate_new_preferential_pct, 'Padrão — Preferencial'],
          [rule.rate_new_balcao_pct, 'Padrão — Balcão']
        ]);
      }
      if (relationshipTier === 'relacionamento') {
        return pick([
          [rule.rate_used_relationship_pct, 'Usado — Relacionamento'],
          [rule.rate_used_balcao_pct, 'Usado — Balcão'],
          [rule.rate_new_relationship_pct, 'Padrão — Relacionamento'],
          [rule.rate_new_balcao_pct, 'Padrão — Balcão']
        ]);
      }
      return pick([
        [rule.rate_used_balcao_pct, 'Usado — Balcão'],
        [rule.rate_new_balcao_pct, 'Padrão — Balcão']
      ]);
    }

    // novo ou conveniado (sem acordo específico para este banco)
    if (relationshipTier === 'preferencial') {
      return pick([
        [rule.rate_new_preferential_pct, 'Novo — Preferencial'],
        [rule.rate_new_relationship_pct, 'Novo — Relacionamento'],
        [rule.rate_new_balcao_pct, 'Novo — Balcão']
      ]);
    }
    if (relationshipTier === 'relacionamento') {
      return pick([
        [rule.rate_new_relationship_pct, 'Novo — Relacionamento'],
        [rule.rate_new_balcao_pct, 'Novo — Balcão']
      ]);
    }
    return pick([[rule.rate_new_balcao_pct, 'Novo — Balcão']]);
  }

  // Resolve cota máxima (LTV) por perfil + sistema + convênio
  function resolveMaxLtv(rule, agreement, propertyProfile, system) {
    const isPrice = system === 'PRICE' || system === 'PRICE_INDEXED';
    if (agreement) {
      if (isPrice && agreement.special_ltv_price_pct !== null && agreement.special_ltv_price_pct !== undefined) {
        return Number(agreement.special_ltv_price_pct);
      }
      if (!isPrice && agreement.special_ltv_sac_pct !== null && agreement.special_ltv_sac_pct !== undefined) {
        return Number(agreement.special_ltv_sac_pct);
      }
    }
    if (propertyProfile === 'na_planta' && rule.max_ltv_offplan_pct !== null && rule.max_ltv_offplan_pct !== undefined) {
      return isPrice ? Math.min(Number(rule.max_ltv_offplan_pct), Number(rule.max_ltv_price_new_pct || 100)) : Number(rule.max_ltv_offplan_pct);
    }
    if (propertyProfile === 'usado') {
      return Number(isPrice ? (rule.max_ltv_price_used_pct ?? rule.max_ltv_price_new_pct ?? 70) : (rule.max_ltv_sac_used_pct ?? rule.max_ltv_sac_new_pct ?? 80));
    }
    return Number(isPrice ? (rule.max_ltv_price_new_pct ?? 70) : (rule.max_ltv_sac_new_pct ?? 80));
  }

  // Gera cronograma completo usando a função oficial exposta pelo CalcuLar (sem duplicar matemática)
  function buildScenarioSchedule({
    amount,
    term,
    monthlyRate,
    method,
    indexAnnualPct = 0,
    correctionMonths = 12,
    propertyValue = 0,
    mipMonthlyPct = null,
    dfiMonthlyPct = null,
    adminFeeMonthly = 0
  }) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const computeBase = B && typeof B.computeAmortizationSchedule === 'function'
      ? B.computeAmortizationSchedule
      : null;

    if (!computeBase) {
      throw new Error('Motor de amortização do CalcuLar indisponível.');
    }

    const effectiveMethod =
      indexAnnualPct > 0 && method === 'SAC' ? 'SAC_INDEXED' :
      indexAnnualPct > 0 && method === 'PRICE' ? 'PRICE_INDEXED' :
      method;

    const base = computeBase({
      amount,
      term,
      monthly: monthlyRate,
      index: Math.max(0, Number(indexAnnualPct) || 0) / 100,
      correctionMonths: Math.max(1, Number(correctionMonths) || 12),
      method: effectiveMethod,
      insurance: 0
    });

    const dfiMonthly = dfiMonthlyPct !== null && dfiMonthlyPct !== undefined ? round2(propertyValue * (Number(dfiMonthlyPct) / 100)) : 0;
    const adm = round2(Number(adminFeeMonthly) || 0);

    let sumMip = 0, sumDfi = 0, sumAdmin = 0, sumTotal = 0;
    const rows = base.rows.map((r, idx) => {
      const openingBal = idx === 0 ? amount : base.rows[idx - 1].balance;
      const mip = mipMonthlyPct !== null && mipMonthlyPct !== undefined ? round2(openingBal * (Number(mipMonthlyPct) / 100)) : 0;
      const insuranceTotal = round2(mip + dfiMonthly);
      const total = round2(r.total + insuranceTotal + adm);
      sumMip = round2(sumMip + mip);
      sumDfi = round2(sumDfi + dfiMonthly);
      sumAdmin = round2(sumAdmin + adm);
      sumTotal = round2(sumTotal + total);
      return {
        n: r.n,
        amort: r.amort,
        interest: r.interest,
        correction: r.correction,
        mip,
        dfi: dfiMonthly,
        insurance: insuranceTotal,
        admin_fee: adm,
        total,
        balance: r.balance
      };
    });

    return {
      rows,
      first: rows[0] || null,
      last: rows.at(-1) || null,
      totalInterest: base.sumInterest,
      totalCorrection: base.sumCorrection,
      totalMip: sumMip,
      totalDfi: sumDfi,
      totalInsurance: round2(sumMip + sumDfi),
      totalAdminFee: sumAdmin,
      totalPayments: sumTotal
    };
  }

  // Resolve índice de referência em cache (TR / IPCA)
  function getCachedIndex(indicesCache, indexName) {
    if (!indexName || indexName === 'FIXED' || indexName === 'NONE') return null;
    const key = String(indexName).toUpperCase();
    return (indicesCache || []).find(i => String(i.index_code).toUpperCase() === key) || null;
  }

  // Motor principal: gera cenários para todos os bancos/modalidades/sistemas ativos
  function evaluateAllBankScenarios(input, ctx) {
    const refDate = input.refDate ? new Date(input.refDate) : new Date();
    const banks = (ctx.mortgageBanks || []).filter(b => b.active !== false).sort((a, b) => Number(a.display_order || 1) - Number(b.display_order || 1));
    const modalities = (ctx.mortgageModalities || []).filter(m => m.active !== false);
    const rules = (ctx.mortgageRuleVersions || []).filter(r => r.is_current);
    const agreements = (ctx.mortgageAgreements || []).filter(a => a.active !== false);
    const indices = ctx.economicIndicesCache || [];

    const rawPropertyValue = Number(input.propertyValue);
    const rawDesiredDown = (input.desiredDownPayment === null || input.desiredDownPayment === undefined || input.desiredDownPayment === '')
      ? 0
      : Number(input.desiredDownPayment);
    const rawFgts = (input.fgtsAmount === null || input.fgtsAmount === undefined || input.fgtsAmount === '')
      ? 0
      : Number(input.fgtsAmount);

    if (!Number.isFinite(rawPropertyValue) || rawPropertyValue <= 0) {
      throw new Error('Informe o valor do imóvel maior que zero.');
    }
    if (!Number.isFinite(rawDesiredDown) || rawDesiredDown < 0) {
      throw new Error('A entrada desejada deve ser um valor numérico maior ou igual a zero.');
    }
    if (!Number.isFinite(rawFgts) || rawFgts < 0) {
      throw new Error('O valor de FGTS deve ser um valor numérico maior ou igual a zero.');
    }
    if (rawDesiredDown >= rawPropertyValue) {
      throw new Error('A entrada desejada deve ser menor que o valor do imóvel para financiar a diferença.');
    }
    if (round2(rawDesiredDown + rawFgts) >= rawPropertyValue) {
      throw new Error('A soma da entrada desejada com o FGTS deve ser menor que o valor do imóvel.');
    }

    const propertyValue = round2(rawPropertyValue);
    const desiredDown = round2(rawDesiredDown);
    const fgtsAmount = round2(rawFgts);
    const proponents = Array.isArray(input.proponents) && input.proponents.length
      ? input.proponents
      : [{ birthDate: input.birthDate, income: input.familyIncome }];

    const parsedProponents = proponents.map((p, idx) => {
      const rawInc = (p.income === null || p.income === undefined || p.income === '') ? 0 : Number(p.income);
      if (!Number.isFinite(rawInc) || rawInc < 0) {
        throw new Error(`A renda mensal do proponente ${idx + 1} não pode ser negativa.`);
      }
      const ageMonths = calcAgeMonths(p.birthDate, refDate);
      return {
        index: idx + 1,
        birthDate: p.birthDate || '',
        ageMonths,
        ageYears: ageMonths !== null ? Math.floor(ageMonths / 12) : null,
        income: round2(rawInc)
      };
    });

    const totalFamilyIncome = round2(parsedProponents.reduce((s, p) => s + p.income, 0));
    const validAges = parsedProponents.filter(p => p.ageMonths !== null);
    const oldestProponent = validAges.length ? validAges.reduce((a, b) => (b.ageMonths > a.ageMonths ? b : a)) : null;
    const youngestProponent = validAges.length ? validAges.reduce((a, b) => (b.ageMonths < a.ageMonths ? b : a)) : null;

    const propertyProfile = input.propertyProfile || 'novo';
    const relationshipTier = input.relationshipTier || 'balcao';
    const developmentId = input.developmentId || null;
    const isFgtsCotista3y = Boolean(input.isFgtsCotista3y);

    if (!oldestProponent) throw new Error('Informe a data de nascimento do proponente.');
    if (oldestProponent.ageYears < 18) throw new Error('O proponente principal precisa ter ao menos 18 anos completos.');
    if (totalFamilyIncome <= 0) throw new Error('Informe a renda bruta familiar mensal maior que zero.');

    let preferredTermMonths = null;
    if (input.preferredTermMonths !== null && input.preferredTermMonths !== undefined && input.preferredTermMonths !== '') {
      const rawTerm = Number(input.preferredTermMonths);
      const minAllowedGlobal = rules.length ? Math.min(...rules.map(r => Number(r.min_term_months || 12))) : 12;
      const maxAllowedGlobal = rules.length ? Math.max(...rules.map(r => Number(r.max_term_months || 420))) : 420;
      if (!Number.isFinite(rawTerm) || !Number.isInteger(rawTerm) || rawTerm <= 0) {
        throw new Error('Informe um prazo desejado válido em meses inteiros positivos.');
      }
      if (rawTerm < minAllowedGlobal || rawTerm > maxAllowedGlobal) {
        throw new Error(`Prazo desejado (${rawTerm} meses) fora do limite permitido (${minAllowedGlobal} a ${maxAllowedGlobal} meses).`);
      }
      preferredTermMonths = rawTerm;
    }

    if (!banks.length || !modalities.length || !rules.length) {
      return {
        input: { ...input, propertyValue, desiredDownPayment: desiredDown, fgtsAmount, preferredTermMonths, totalFamilyIncome, oldestAgeMonths: oldestProponent.ageMonths, proponents: parsedProponents },
        scenarios: [],
        eligibleCount: 0,
        noBanksConfigured: true,
        activeBanksCount: banks.length,
        activeModalitiesCount: modalities.length,
        currentRulesCount: rules.length,
        generatedAt: new Date().toISOString()
      };
    }

    const scenarios = [];
    const ruleByMod = new Map(rules.map(r => [String(r.modality_id), r]));

    for (const bank of banks) {
      const bankMods = modalities.filter(m => String(m.bank_id) === String(bank.id));
      for (const mod of bankMods) {
        const rule = ruleByMod.get(String(mod.id));
        if (!rule) continue;

        // Convênio aplicável a este empreendimento + banco (+ modalidade opcional)
        const agreement = developmentId
          ? agreements.find(a =>
              String(a.development_id) === String(developmentId) &&
              String(a.bank_id) === String(bank.id) &&
              (!a.modality_id || String(a.modality_id) === String(mod.id))
            ) || null
          : null;

        const systems = Array.isArray(mod.amortization_systems) && mod.amortization_systems.length
          ? mod.amortization_systems
          : ['SAC', 'PRICE'];

        const cachedIdx = getCachedIndex(indices, mod.index_name);
        const indexAnnualPct = cachedIdx ? Number(cachedIdx.annual_rate_pct || 0) : 0;

        for (const system of systems) {
          const issues = [];
          const warnings = [];
          const diagnostics = {};

          // 1. Checar idade segundo regra do banco
          let refAgeMonths = oldestProponent.ageMonths;
          if (rule.age_rule === 'youngest_proponent' && youngestProponent) {
            refAgeMonths = youngestProponent.ageMonths;
          } else if (rule.age_rule === 'weighted_income' && totalFamilyIncome > 0 && validAges.length > 1) {
            refAgeMonths = Math.round(validAges.reduce((s, p) => s + p.ageMonths * (p.income / totalFamilyIncome), 0));
          }
          const refAgeYears = Math.floor(refAgeMonths / 12);

          // 2. Prazo máximo considerando limite do banco e limite idade+prazo
          const maxAgePlusTerm = Number(rule.max_age_plus_term_months || 966);
          const maxTermByBank = Number(rule.max_term_months || 420);
          const minTerm = Number(rule.min_term_months || 12);
          const maxTermByAge = Math.max(0, maxAgePlusTerm - refAgeMonths);
          const maxAllowedTerm = Math.min(maxTermByBank, maxTermByAge);
          const termMonths = preferredTermMonths ? Math.min(preferredTermMonths, maxAllowedTerm) : maxAllowedTerm;

          if (maxTermByAge < maxTermByBank) {
            warnings.push(`Prazo limitado pela idade (${fmtAgeMonths(refAgeMonths)} → máx. ${maxTermByAge} meses até ${Math.floor(maxAgePlusTerm / 12)}a${maxAgePlusTerm % 12}m).`);
          }
          if (preferredTermMonths && preferredTermMonths > maxAllowedTerm) {
            warnings.push(`Prazo ajustado de ${preferredTermMonths}m para ${maxAllowedTerm}m (limite desta modalidade/idade).`);
          }
          if (maxTermByAge < minTerm) {
            issues.push(`Prazo máximo permitido pela idade (${maxTermByAge}m) é inferior ao mínimo da modalidade (${minTerm}m).`);
          } else if (termMonths < minTerm) {
            issues.push(`Prazo solicitado (${termMonths}m) é inferior ao mínimo desta modalidade (${minTerm}m).`);
          }

          // 3. Enquadramento de renda familiar (faixas MCMV / mínimos)
          if (rule.min_family_income !== null && rule.min_family_income !== undefined && totalFamilyIncome < Number(rule.min_family_income)) {
            issues.push(`Renda familiar abaixo do mínimo desta faixa (mín. R$ ${fmtMoneyInput(rule.min_family_income)}).`);
          }
          if (rule.max_family_income !== null && rule.max_family_income !== undefined && totalFamilyIncome > Number(rule.max_family_income)) {
            issues.push(`Renda familiar excede o teto desta modalidade (máx. R$ ${fmtMoneyInput(rule.max_family_income)}).`);
          }
          if (mod.modality_code === 'PRO_COTISTA' && !isFgtsCotista3y) {
            issues.push('Exige mínimo de 3 anos de trabalho sob regime do FGTS (marque "Cotista FGTS ≥ 3 anos").');
          }

          // 4. Teto do valor do imóvel (SFH vs SFI vs FGTS)
          let fundingRegime = mod.funding_source || 'SBPE';
          if (rule.min_property_value && propertyValue < Number(rule.min_property_value)) {
            issues.push(`Valor do imóvel abaixo do mínimo financiado (${'R$ ' + fmtMoneyInput(rule.min_property_value)}).`);
          }
          const sfhCap = rule.max_property_value_sfh !== null && rule.max_property_value_sfh !== undefined ? Number(rule.max_property_value_sfh) : null;
          const sfiCap = rule.max_property_value_sfi !== null && rule.max_property_value_sfi !== undefined ? Number(rule.max_property_value_sfi) : null;
          if (mod.funding_source === 'FGTS') {
            if (sfhCap && propertyValue > sfhCap) {
              issues.push(`Imóvel acima do teto do programa (máx. R$ ${fmtMoneyInput(sfhCap)}).`);
            }
          } else {
            if (sfhCap && propertyValue > sfhCap) {
              fundingRegime = 'SFI';
              warnings.push(`Imóvel acima do teto SFH (R$ ${fmtMoneyInput(sfhCap)}): enquadrado em SFI (sem uso de FGTS na entrada).`);
              if (sfiCap && propertyValue > sfiCap) {
                issues.push(`Valor do imóvel excede o teto SFI do banco (R$ ${fmtMoneyInput(sfiCap)}).`);
              }
            } else if (sfhCap) {
              fundingRegime = 'SFH';
            }
          }

          // 5. Cota máxima (LTV), entrada mínima e FGTS
          const maxLtvPct = resolveMaxLtv(rule, agreement, propertyProfile, system);
          const effectiveFgts = (fundingRegime === 'SFI' || !mod.allows_fgts) ? 0 : Math.min(fgtsAmount, propertyValue);
          if (fgtsAmount > 0 && effectiveFgts === 0) {
            warnings.push('Saldo FGTS desconsiderado nesta modalidade/enquadramento SFI.');
          }

          let minDownRequired = round2(propertyValue * (1 - maxLtvPct / 100));
          if (rule.max_financed_amount && (propertyValue - minDownRequired) > Number(rule.max_financed_amount)) {
            minDownRequired = round2(Math.max(minDownRequired, propertyValue - Number(rule.max_financed_amount)));
            warnings.push(`Crédito limitado ao teto da modalidade (R$ ${fmtMoneyInput(rule.max_financed_amount)}).`);
          }

          const totalUserContribution = round2(desiredDown + effectiveFgts);
          let entryAmount = round2(Math.max(minDownRequired, totalUserContribution));
          if (totalUserContribution < minDownRequired && desiredDown > 0) {
            warnings.push(`Entrada ajustada de R$ ${fmtMoneyInput(totalUserContribution)} para o mínimo do banco (R$ ${fmtMoneyInput(minDownRequired)} — cota máx. ${maxLtvPct}%).`);
          } else if (desiredDown === 0 && effectiveFgts === 0) {
            warnings.push(`Entrada mínima automática aplicada (${(100 - maxLtvPct).toFixed(0)}% = R$ ${fmtMoneyInput(minDownRequired)}).`);
          }

          if (entryAmount >= propertyValue) {
            entryAmount = propertyValue;
            issues.push('Entrada + FGTS cobrem 100% do valor do imóvel — não há saldo a financiar.');
          }
          const financedAmount = round2(Math.max(0, propertyValue - entryAmount));

          // 6. Taxa de juros (no MCMV/FGTS, cotista com >= 3 anos de FGTS aplica a taxa reduzida cadastrada na regra)
          const effectiveRelTier =
            mod.funding_source === 'FGTS' && mod.modality_code !== 'PRO_COTISTA' && isFgtsCotista3y && relationshipTier === 'balcao'
              ? 'relacionamento'
              : relationshipTier;
          const rateInfo = resolveRuleInterestRate(rule, agreement, propertyProfile, effectiveRelTier);
          if (rateInfo.ratePct === null) {
            issues.push('Taxa de juros pendente de cadastro nesta modalidade (preencha em Taxas e métodos → Bancos).');
          }

          const resolvedRates = resolveRates(rateInfo.ratePct || 0, rule.rate_basis || 'effective');

          // 7. Seguros (MIP/DFI) e tarifas
          const mipPct = lookupMipPct(rule.mip_age_brackets_json, refAgeYears);
          const dfiPct = rule.dfi_monthly_pct !== null && rule.dfi_monthly_pct !== undefined ? Number(rule.dfi_monthly_pct) : null;
          const adminFeeMonthly = Number(rule.monthly_admin_fee || 0);
          const appraisalFee = agreement?.appraisal_fee_waived
            ? 0
            : (rule.appraisal_fee !== null && rule.appraisal_fee !== undefined ? Number(rule.appraisal_fee) : null);
          const initialOtherFees = Number(rule.initial_other_fees || 0);

          const pendingNotes = [];
          if (mipPct === null) pendingNotes.push('MIP por idade não cadastrado');
          if (dfiPct === null) pendingNotes.push('DFI não cadastrado');
          if (appraisalFee === null) pendingNotes.push('Tarifa de avaliação pendente');

          // 8. Cálculo das parcelas (base contratual sem projeção de índice para enquadramento inicial)
          let scheduleRes = null;
          let firstPayment = 0;
          let lastPayment = 0;
          let totalInterest = 0;
          let totalPayments = 0;
          let cetAnnualPct = null;

          const canCalculate = financedAmount > 0 && termMonths >= minTerm && rateInfo.ratePct !== null;
          if (canCalculate) {
            scheduleRes = buildScenarioSchedule({
              amount: financedAmount,
              term: termMonths,
              monthlyRate: resolvedRates.monthlyRate,
              method: system,
              indexAnnualPct: 0, // Parcela contratual inicial (projeção com TR/IPCA editável na Fase 4)
              correctionMonths: 12,
              propertyValue,
              mipMonthlyPct: mipPct,
              dfiMonthlyPct: dfiPct,
              adminFeeMonthly
            });
            firstPayment = scheduleRes.first.total;
            lastPayment = scheduleRes.last.total;
            totalInterest = scheduleRes.totalInterest;
            totalPayments = scheduleRes.totalPayments;

            const upfrontFees = (appraisalFee || 0) + initialOtherFees;
            const netDisbursed = Math.max(1, financedAmount - upfrontFees);
            cetAnnualPct = computeEstimatedCetAnnualPct(netDisbursed, scheduleRes.rows.map(r => r.total));
          }

          // 9. Verificação de comprometimento de renda + diagnóstico acionável
          const maxCommitPct = Number(
            system === 'PRICE'
              ? (rule.max_income_commitment_price_pct ?? rule.max_income_commitment_sac_pct ?? 30)
              : (rule.max_income_commitment_sac_pct ?? 30)
          );
          const maxAllowedInstallment = round2(totalFamilyIncome * (maxCommitPct / 100));
          const commitmentPctUsed = totalFamilyIncome > 0 && firstPayment > 0 ? (firstPayment / totalFamilyIncome) * 100 : 0;

          if (canCalculate && firstPayment > maxAllowedInstallment + 0.01) {
            const minIncomeNeeded = round2(firstPayment / (maxCommitPct / 100));
            const incomeGap = round2(minIncomeNeeded - totalFamilyIncome);

            // Busca binária para entrada adicional que faz a 1ª parcela caber na renda
            let extraEntryNeeded = null;
            if (maxAllowedInstallment > adminFeeMonthly + (dfiPct ? propertyValue * dfiPct / 100 : 0)) {
              let lo = 0, hi = financedAmount;
              for (let k = 0; k < 30; k++) {
                const mid = (lo + hi) / 2;
                const testFin = Math.max(0, financedAmount - mid);
                if (testFin <= 0) { hi = mid; continue; }
                const sTest = buildScenarioSchedule({
                  amount: testFin,
                  term: termMonths,
                  monthlyRate: resolvedRates.monthlyRate,
                  method: system,
                  indexAnnualPct: 0,
                  propertyValue,
                  mipMonthlyPct: mipPct,
                  dfiMonthlyPct: dfiPct,
                  adminFeeMonthly
                });
                if (sTest.first.total <= maxAllowedInstallment) hi = mid;
                else lo = mid;
              }
              if (hi < financedAmount) extraEntryNeeded = round2(hi);
            }

            diagnostics.minIncomeNeeded = minIncomeNeeded;
            diagnostics.incomeGap = incomeGap;
            diagnostics.extraEntryNeeded = extraEntryNeeded;
            diagnostics.canExtendTerm = preferredTermMonths && preferredTermMonths < maxAllowedTerm ? maxAllowedTerm : null;

            let diagMsg = `1ª parcela (R$ ${fmtMoneyInput(firstPayment)}) compromete ${commitmentPctUsed.toFixed(1)}% da renda (limite ${maxCommitPct}% = R$ ${fmtMoneyInput(maxAllowedInstallment)}).`;
            diagMsg += ` Necessário: renda mínima de R$ ${fmtMoneyInput(minIncomeNeeded)} (+R$ ${fmtMoneyInput(incomeGap)})`;
            if (extraEntryNeeded !== null) diagMsg += ` ou +R$ ${fmtMoneyInput(extraEntryNeeded)} de entrada`;
            if (diagnostics.canExtendTerm) diagMsg += ` ou ampliar prazo até ${diagnostics.canExtendTerm}m`;
            diagMsg += '.';
            issues.push(diagMsg);
          }

          if (cachedIdx?.is_fallback) {
            warnings.push(`Índice ${mod.index_name} exibido a partir do último cache salvo (fonte BCB indisponível).`);
          }

          const eligible = canCalculate && issues.length === 0;
          const totalCost = canCalculate ? round2(entryAmount + totalPayments + (appraisalFee || 0) + initialOtherFees) : null;

          scenarios.push({
            id: `${bank.id}__${mod.id}__${system}`,
            bank_id: bank.id,
            bank_code: bank.code,
            bank_name: bank.name,
            bank_short_name: bank.short_name,
            bank_color: bank.brand_color || '#1468d4',
            modality_id: mod.id,
            modality_code: mod.modality_code,
            modality_name: mod.name,
            funding_source: mod.funding_source,
            funding_regime: fundingRegime,
            index_name: mod.index_name || 'NONE',
            index_annual_pct: indexAnnualPct,
            index_is_fallback: Boolean(cachedIdx?.is_fallback),
            index_reference_date: cachedIdx?.reference_date || null,
            index_fetched_at: cachedIdx?.fetched_at || null,
            rule_version_id: rule.id,
            rule_version: rule.version,
            rule_valid_from: rule.valid_from,
            rule_last_verified_at: rule.last_verified_at,
            rule_source_url: rule.source_url,
            agreement_id: agreement?.id || null,
            agreement_name: agreement?.agreement_name || null,
            system,
            eligible,
            canCalculate,
            issues,
            warnings,
            pendingNotes,
            diagnostics,
            property_value: propertyValue,
            property_profile: propertyProfile,
            property_subtype: input.propertySubtype || null,
            city: input.city || null,
            uf: input.uf || 'SP',
            relationship_tier: relationshipTier,
            development_id: developmentId,
            unit_id: input.unitId || null,
            customer_id: input.customerId || null,
            client_label: input.clientLabel || '',
            proponents: parsedProponents,
            family_income: totalFamilyIncome,
            oldest_age_months: refAgeMonths,
            max_ltv_pct: maxLtvPct,
            min_down_required: minDownRequired,
            entry_amount: entryAmount,
            fgts_used: effectiveFgts,
            own_cash_entry: round2(Math.max(0, entryAmount - effectiveFgts)),
            financed_amount: financedAmount,
            term_months: termMonths,
            max_allowed_term_months: maxAllowedTerm,
            rate_basis: rule.rate_basis || 'effective',
            rate_source_label: rateInfo.sourceLabel,
            is_agreement_rate: rateInfo.isAgreement,
            nominal_annual_rate_pct: rateInfo.ratePct !== null ? round2(resolvedRates.nominalAnnualPct) : null,
            effective_annual_rate_pct: rateInfo.ratePct !== null ? round2(resolvedRates.effectiveAnnualPct) : null,
            monthly_rate: resolvedRates.monthlyRate,
            cet_estimated_annual_pct: cetAnnualPct !== null ? round2(cetAnnualPct) : null,
            mip_monthly_pct: mipPct,
            dfi_monthly_pct: dfiPct,
            monthly_admin_fee: adminFeeMonthly,
            appraisal_fee: appraisalFee,
            appraisal_fee_waived: Boolean(agreement?.appraisal_fee_waived),
            initial_other_fees: initialOtherFees,
            first_payment: firstPayment,
            first_amort: scheduleRes?.first?.amort || 0,
            first_interest: scheduleRes?.first?.interest || 0,
            first_mip: scheduleRes?.first?.mip || 0,
            first_dfi: scheduleRes?.first?.dfi || 0,
            first_insurance: scheduleRes?.first?.insurance || 0,
            last_payment: lastPayment,
            total_interest: totalInterest,
            total_insurance: scheduleRes?.totalInsurance || 0,
            total_admin_fee: scheduleRes?.totalAdminFee || 0,
            total_payments: totalPayments,
            total_cost: totalCost,
            max_income_commitment_pct: maxCommitPct,
            commitment_pct_used: round2(commitmentPctUsed),
            schedule: scheduleRes?.rows || [],
            highlights: []
          });
        }
      }
    }

    // Destaques entre cenários elegíveis
    const eligibles = scenarios.filter(s => s.eligible);
    if (eligibles.length) {
      const minFirst = Math.min(...eligibles.map(s => s.first_payment));
      const minEntry = Math.min(...eligibles.map(s => s.entry_amount));
      const minTotal = Math.min(...eligibles.map(s => s.total_cost));
      for (const s of eligibles) {
        if (Math.abs(s.first_payment - minFirst) < 0.02) s.highlights.push('lowest_installment');
        if (Math.abs(s.entry_amount - minEntry) < 0.02) s.highlights.push('lowest_entry');
        if (Math.abs(s.total_cost - minTotal) < 0.02) s.highlights.push('lowest_total_cost');
      }
    }

    // Ordenação padrão: elegíveis primeiro por menor 1ª parcela, depois inelegíveis
    scenarios.sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      if (a.canCalculate !== b.canCalculate) return a.canCalculate ? -1 : 1;
      return (a.first_payment || 9e12) - (b.first_payment || 9e12);
    });

    return {
      input: { ...input, totalFamilyIncome, oldestAgeMonths: oldestProponent.ageMonths, proponents: parsedProponents },
      scenarios,
      eligibleCount: eligibles.length,
      generatedAt: new Date().toISOString()
    };
  }

  // --------------------------------------------------------------------------
  // INTERFACE NA ABA "IMÓVEL" DO SIMULADOR
  // --------------------------------------------------------------------------
  const uiState = {
    injected: false,
    mode: 'manual', // 'manual' | 'auto'
    proponents: [{ birthDate: '1990-05-15', income: 12000 }],
    lastResult: null,
    lastError: null,
    filterBank: 'all',
    filterSystem: 'all',
    filterEligibility: 'all',
    sortBy: 'first_payment',
    selectedCompareIds: []
  };

  function getCurrentProduct() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (B && typeof B.getCurrentProduct === 'function') return B.getCurrentProduct();
    const activeBtn = document.querySelector('#productTabs button.active');
    return activeBtn?.dataset?.product || 'imovel';
  }

  function ensureInjected() {
    if (uiState.injected) return;
    const subWrap = document.getElementById('imovelTypeTabWrapper');
    const simForm = document.getElementById('simForm');
    const simCard = document.getElementById('simInputCard');
    if (!subWrap || !simForm || !simCard) return;
    uiState.injected = true;

    // 1. Barra de alternância de modo (exclusiva na aba Imóvel: .imovel-only-field)
    const modeBar = document.createElement('div');
    modeBar.id = 'imovelSimModeBar';
    modeBar.className = 'imovel-only-field';
    modeBar.style.cssText = 'margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:10px 14px';
    modeBar.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span style="font-size:12px;font-weight:800;color:#1e3a8a">Modo de simulação (Imóvel):</span>
        <div class="tabbar" id="imovelModeTabs" style="margin:0;display:inline-flex;gap:6px">
          <button type="button" class="btn small active" data-sim-mode="manual">🧮 Simulação manual</button>
          <button type="button" class="btn small" data-sim-mode="auto">🏦 Simulação automática (comparar bancos)</button>
        </div>
      </div>
      <span class="mini" style="color:#1e40af">Alternar modos preserva os dados digitados.</span>
    `;
    subWrap.insertAdjacentElement('afterend', modeBar);

    // 2. Painel da Simulação Automática (dentro de #simInputCard, logo após #simForm)
    const autoPanel = document.createElement('div');
    autoPanel.id = 'mortgageAutoPanel';
    autoPanel.className = 'hidden';
    simForm.insertAdjacentElement('afterend', autoPanel);

    // 3. Container dos Resultados Automáticos (logo após #simInputCard)
    const autoResults = document.createElement('div');
    autoResults.id = 'mortgageAutoResults';
    autoResults.className = 'hidden';
    autoResults.style.marginTop = '15px';
    simCard.insertAdjacentElement('afterend', autoResults);

    modeBar.querySelectorAll('[data-sim-mode]').forEach(btn => {
      btn.onclick = () => {
        const nextMode = btn.dataset.simMode;
        if (nextMode === uiState.mode) return;
        if (nextMode === 'auto') {
          uiState.mode = nextMode;
          syncVisibility();
          renderAutoPanel();
          syncManualToAuto();
          renderProponentsRows();
          if (uiState.lastResult || uiState.lastError) renderAutoResults();
        } else {
          syncAutoToManual();
          uiState.mode = nextMode;
          syncVisibility();
        }
      };
    });

    // Sincronizar quando usuário troca de aba de produto (Imóvel / Terreno / Loteamento / Comercial)
    const productTabs = document.getElementById('productTabs');
    if (productTabs) {
      productTabs.addEventListener('click', () => {
        setTimeout(() => syncVisibility(), 0);
      });
    }
    const subtypeTabs = document.getElementById('propertySubtypeTabs');
    if (subtypeTabs) {
      subtypeTabs.addEventListener('click', () => {
        setTimeout(() => {
          if (uiState.mode === 'auto' && uiState.lastResult) runAutoSimulation();
        }, 0);
      });
    }
  }

  function syncManualToAuto() {
    const valEl = document.getElementById('simValue');
    const downEl = document.getElementById('simDown');
    const incEl = document.getElementById('simIncome');
    const ageEl = document.getElementById('age');
    const devEl = document.getElementById('simDevelopment');
    const unitEl = document.getElementById('simUnit');
    const custEl = document.getElementById('simCustomer');
    const lblEl = document.getElementById('clientLabel');

    const aVal = document.getElementById('maPropertyValue');
    if (aVal && valEl?.value) aVal.value = valEl.value;
    const aDown = document.getElementById('maDesiredDown');
    if (aDown && downEl?.value && !aDown.value) aDown.value = downEl.value;

    const incNum = parseMoney(incEl?.value);
    if (incNum > 0 && uiState.proponents.length === 1) {
      uiState.proponents[0].income = incNum;
    }
    const ageNum = Number(ageEl?.value);
    if (ageNum >= 18 && ageNum <= 85 && uiState.proponents.length === 1 && !uiState.proponents[0]._editedBirth) {
      const now = new Date();
      const y = now.getFullYear() - ageNum;
      const m = String(now.getMonth() + 1).padStart(2, '0');
      const d = String(Math.min(28, now.getDate())).padStart(2, '0');
      uiState.proponents[0].birthDate = `${y}-${m}-${d}`;
    }

    const aDev = document.getElementById('maDevelopment');
    if (aDev && devEl) aDev.value = devEl.value;
    const aUnit = document.getElementById('maUnit');
    if (aUnit && unitEl) aUnit.value = unitEl.value;
    const aCust = document.getElementById('maCustomer');
    if (aCust && custEl) aCust.value = custEl.value;
    const aLbl = document.getElementById('maClientLabel');
    if (aLbl && lblEl) aLbl.value = lblEl.value;
  }

  function syncAutoToManual() {
    const aVal = document.getElementById('maPropertyValue');
    const valEl = document.getElementById('simValue');
    if (aVal?.value && valEl) valEl.value = aVal.value;

    const aDown = document.getElementById('maDesiredDown');
    const downEl = document.getElementById('simDown');
    if (aDown?.value && downEl) downEl.value = aDown.value;

    const totalInc = uiState.proponents.reduce((s, p) => s + (Number(p.income) || 0), 0);
    const incEl = document.getElementById('simIncome');
    if (totalInc > 0 && incEl) incEl.value = fmtMoneyInput(totalInc);

    const ages = uiState.proponents.map(p => calcAgeMonths(p.birthDate)).filter(x => x !== null);
    if (ages.length) {
      const maxAgeY = Math.floor(Math.max(...ages) / 12);
      const ageEl = document.getElementById('age');
      if (ageEl && maxAgeY >= 18 && maxAgeY <= 100) ageEl.value = String(maxAgeY);
    }

    const aCust = document.getElementById('maCustomer');
    const custEl = document.getElementById('simCustomer');
    if (aCust && custEl) custEl.value = aCust.value;
    const aLbl = document.getElementById('maClientLabel');
    const lblEl = document.getElementById('clientLabel');
    if (aLbl && lblEl) lblEl.value = aLbl.value;
  }

  function syncVisibility() {
    const isImovel = getCurrentProduct() === 'imovel';
    const modeBar = document.getElementById('imovelSimModeBar');
    const simForm = document.getElementById('simForm');
    const simResult = document.getElementById('simResult');
    const autoPanel = document.getElementById('mortgageAutoPanel');
    const autoResults = document.getElementById('mortgageAutoResults');

    if (modeBar) modeBar.classList.toggle('hidden', !isImovel);
    const showAuto = isImovel && uiState.mode === 'auto';

    document.querySelectorAll('#imovelModeTabs [data-sim-mode]').forEach(b => {
      b.classList.toggle('active', b.dataset.simMode === (showAuto ? 'auto' : 'manual'));
    });

    if (simForm) simForm.classList.toggle('hidden', showAuto);
    if (simResult && showAuto) simResult.classList.add('hidden');
    if (autoPanel) autoPanel.classList.toggle('hidden', !showAuto);
    if (autoResults) autoResults.classList.toggle('hidden', !showAuto || (!uiState.lastResult && !uiState.lastError));
  }

  function renderProponentsRows() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const box = document.getElementById('maProponentsList');
    if (!box) return;
    const totalInc = uiState.proponents.reduce((s, p) => s + (Number(p.income) || 0), 0);
    const ages = uiState.proponents.map(p => calcAgeMonths(p.birthDate)).filter(x => x !== null);
    const oldest = ages.length ? Math.max(...ages) : null;

    box.innerHTML = uiState.proponents.map((p, idx) => `
      <div class="grid" style="align-items:end;margin-bottom:8px;padding:8px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px">
        <div class="field col5" style="margin:0">
          <label>Data de nascimento · ${idx === 0 ? 'Proponente principal *' : `Coproponente ${idx + 1}`}</label>
          <input type="date" data-prop-birth="${idx}" value="${B.esc(p.birthDate || '')}" required>
        </div>
        <div class="field col5" style="margin:0">
          <label>Renda bruta mensal (R$) ${idx === 0 ? '*' : ''}</label>
          <input inputmode="decimal" data-prop-income="${idx}" value="${fmtMoneyInput(p.income)}" placeholder="Ex.: 12.000,00">
        </div>
        <div class="field col2" style="margin:0;display:flex;align-items:center;justify-content:flex-end">
          ${idx > 0 ? `<button type="button" class="btn small danger" data-prop-remove="${idx}">Remover</button>` : `<span class="mini">Idade: <b>${fmtAgeMonths(calcAgeMonths(p.birthDate))}</b></span>`}
        </div>
      </div>
    `).join('') + `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:4px">
        <div class="mini" style="color:#0f172a">
          Renda familiar composta: <b id="maTotalIncomeLabel">${B.currency(totalInc)}</b> · Proponente mais velho: <b id="maOldestAgeLabel">${fmtAgeMonths(oldest)}</b>
        </div>
        ${uiState.proponents.length < 3 ? `<button type="button" class="btn small" id="btnAddProponent">＋ Adicionar cônjuge / coproponente</button>` : '<span class="mini">Máximo de 3 proponentes</span>'}
      </div>
    `;

    box.querySelectorAll('[data-prop-birth]').forEach(el => {
      el.onchange = () => {
        const i = Number(el.dataset.propBirth);
        uiState.proponents[i].birthDate = el.value;
        uiState.proponents[i]._editedBirth = true;
        renderProponentsRows();
      };
    });
    box.querySelectorAll('[data-prop-income]').forEach(el => {
      el.onblur = () => {
        const i = Number(el.dataset.propIncome);
        uiState.proponents[i].income = parseMoney(el.value);
        el.value = fmtMoneyInput(uiState.proponents[i].income);
        const lbl = document.getElementById('maTotalIncomeLabel');
        if (lbl) lbl.textContent = B.currency(uiState.proponents.reduce((s, p) => s + (Number(p.income) || 0), 0));
      };
      el.oninput = () => {
        const i = Number(el.dataset.propIncome);
        uiState.proponents[i].income = parseMoney(el.value);
        const lbl = document.getElementById('maTotalIncomeLabel');
        if (lbl) lbl.textContent = B.currency(uiState.proponents.reduce((s, p) => s + (Number(p.income) || 0), 0));
      };
    });
    box.querySelectorAll('[data-prop-remove]').forEach(btn => {
      btn.onclick = () => {
        uiState.proponents.splice(Number(btn.dataset.propRemove), 1);
        renderProponentsRows();
      };
    });
    const addBtn = document.getElementById('btnAddProponent');
    if (addBtn) {
      addBtn.onclick = () => {
        if (uiState.proponents.length >= 3) return;
        uiState.proponents.push({ birthDate: '1992-08-20', income: 5000, _editedBirth: true });
        renderProponentsRows();
      };
    }
  }

  function renderAutoPanel() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const panel = document.getElementById('mortgageAutoPanel');
    if (!B || !panel) return;
    const ctx = B.getContext();
    const { esc } = B;

    const indices = ctx.economicIndicesCache || [];
    const rules = (ctx.mortgageRuleVersions || []).filter(r => r.is_current);
    const activeBanks = (ctx.mortgageBanks || []).filter(b => b.active !== false);
    const anyFallback = indices.some(i => i.is_fallback);
    const latestFetch = indices.map(i => i.fetched_at).filter(Boolean).sort().pop();
    const latestRuleVerif = rules.map(r => r.last_verified_at).filter(Boolean).sort().pop();

    const prevDev = document.getElementById('maDevelopment')?.value ?? document.getElementById('simDevelopment')?.value ?? '';
    const prevUnit = document.getElementById('maUnit')?.value ?? document.getElementById('simUnit')?.value ?? '';
    const prevCust = document.getElementById('maCustomer')?.value ?? document.getElementById('simCustomer')?.value ?? '';
    const prevLbl = document.getElementById('maClientLabel')?.value ?? document.getElementById('clientLabel')?.value ?? '';
    const prevVal = document.getElementById('maPropertyValue')?.value ?? document.getElementById('simValue')?.value ?? '350.000,00';
    const prevDown = document.getElementById('maDesiredDown')?.value ?? document.getElementById('simDown')?.value ?? '';
    const prevFgts = document.getElementById('maFgtsAmount')?.value ?? '';
    const prevProfile = document.getElementById('maPropertyProfile')?.value ?? 'novo';
    const prevRel = document.getElementById('maRelationship')?.value ?? 'balcao';
    const prevCity = document.getElementById('maCity')?.value ?? '';
    const prevUf = document.getElementById('maUf')?.value ?? 'SP';
    const prevTerm = document.getElementById('maPreferredTerm')?.value ?? '';
    const prevCotista = document.getElementById('maFgtsCotista')?.checked ?? false;

    const deals = ctx.deals || [];
    const units = ctx.units || [];
    const customers = ctx.customers || [];

    const devUnits = prevDev ? units.filter(u => String(u.development_id) === String(prevDev)) : units;

    panel.innerHTML = `
      <div style="background:#fffbeb;border:1px solid #fcd34d;color:#92400e;border-radius:8px;padding:10px 12px;font-size:12px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <div>⚠️ <b>Aviso:</b> ${esc(MANDATORY_DISCLAIMER)}</div>
        <div class="mini" style="color:#78350f">
          Índices atualizados em <b>${latestFetch ? new Date(latestFetch).toLocaleDateString('pt-BR') : '—'}</b> ·
          Taxas conferidas em <b>${fmtBrDate(latestRuleVerif)}</b> ·
          <b>${activeBanks.length} banco(s) ativo(s)</b>
        </div>
      </div>

      ${anyFallback ? `<div class="message warn" style="margin-bottom:12px">⚠️ <b>Índices BCB desatualizados (modo contingência):</b> usando o último cache salvo no servidor sem travar a simulação.</div>` : ''}

      ${(!activeBanks.length || !rules.length) ? `
        <div class="message warn" style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
          <div>
            <b>🏦 Nenhum banco com regras vigentes cadastrado nesta empresa.</b><br>
            <span class="mini">O simulador automático lê exclusivamente bancos, modalidades e regras salvos no banco de dados (sem taxas fixas no código). Carregue o catálogo inicial (base 10/12/2026) para revisar as taxas e comparar os bancos.</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${window.__CALCULAR_MORTGAGE_ADMIN__?.seedDefaultCatalogForCurrentOrg ? `<button type="button" class="btn small primary" id="btnAutoSeedDefaultBanks">⚡ Carregar catálogo inicial (5 bancos + BCB)</button>` : ''}
            <button type="button" class="btn small" id="btnAutoOpenBanksConfig">⚙️ Configurar bancos e taxas</button>
          </div>
        </div>
      ` : ''}

      <form id="mortgageAutoForm">
        <!-- Bloco 1: Proponentes -->
        <div style="margin-bottom:12px">
          <div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:6px">1. Compradores / Proponentes (dados protegidos LGPD)</div>
          <div id="maProponentsList"></div>
        </div>

        <!-- Bloco 2: Imóvel e Perfil -->
        <div style="font-size:12px;font-weight:800;color:#0f172a;margin-bottom:6px">2. Dados do Imóvel, Entrada e Perfil</div>
        <div class="grid">
          <div class="field col3">
            <label for="maPropertyValue">Valor do imóvel (R$) *</label>
            <input id="maPropertyValue" inputmode="decimal" value="${esc(prevVal)}" required>
          </div>
          <div class="field col3">
            <label for="maDesiredDown">Entrada desejada (R$, opcional)</label>
            <input id="maDesiredDown" inputmode="decimal" value="${esc(prevDown)}" placeholder="Automática pela cota do banco">
          </div>
          <div class="field col3">
            <label for="maFgtsAmount">Uso de FGTS na entrada (R$, opcional)</label>
            <input id="maFgtsAmount" inputmode="decimal" value="${esc(prevFgts)}" placeholder="0,00">
          </div>
          <div class="field col3">
            <label for="maPreferredTerm">Prazo desejado (meses, opcional)</label>
            <input id="maPreferredTerm" type="number" min="12" max="420" value="${esc(prevTerm)}" placeholder="Máximo de cada banco">
          </div>

          <div class="field col3">
            <label for="maPropertyProfile">Perfil do imóvel</label>
            <select id="maPropertyProfile">
              ${Object.entries(PROFILE_LABELS).map(([k, v]) => `<option value="${k}" ${prevProfile === k ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div class="field col3">
            <label for="maRelationship">Relacionamento bancário</label>
            <select id="maRelationship">
              ${Object.entries(RELATIONSHIP_LABELS).map(([k, v]) => `<option value="${k}" ${prevRel === k ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div class="field col3">
            <label for="maDevelopment">Empreendimento (opcional)</label>
            <select id="maDevelopment">
              <option value="">Imóvel avulso / não vinculado</option>
              ${deals.map(d => `<option value="${esc(d.id)}" ${String(prevDev) === String(d.id) ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field col3">
            <label for="maUnit">Unidade (opcional)</label>
            <select id="maUnit">
              <option value="">Selecionar unidade</option>
              ${devUnits.map(u => `<option value="${esc(u.id)}" ${String(prevUnit) === String(u.id) ? 'selected' : ''}>${esc(u.unit_number || u.code || 'Unidade')}${u.block ? ' · ' + esc(u.block) : ''}</option>`).join('')}
            </select>
          </div>

          <div class="field col3">
            <label for="maCustomer">Vincular cliente / lead</label>
            <select id="maCustomer">
              <option value="">Sem vínculo</option>
              ${customers.map(c => `<option value="${esc(c.id)}" ${String(prevCust) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field col3">
            <label for="maClientLabel">Identificação do cliente</label>
            <input id="maClientLabel" value="${esc(prevLbl)}" placeholder="Nome do comprador (opcional)">
          </div>
          <div class="field col4">
            <label for="maCity">Cidade (opcional)</label>
            <input id="maCity" value="${esc(prevCity)}" placeholder="Ex.: São Paulo">
          </div>
          <div class="field col2">
            <label for="maUf">UF</label>
            <select id="maUf">
              ${['SP', 'RJ', 'MG', 'PR', 'RS', 'SC', 'BA', 'GO', 'ES', 'DF', 'PE', 'CE', 'AM', 'BR'].map(u => `<option value="${u}" ${prevUf === u ? 'selected' : ''}>${u}</option>`).join('')}
            </select>
          </div>

          <div class="field col12" style="margin-top:0">
            <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;color:#334155">
              <input type="checkbox" id="maFgtsCotista" style="width:auto;height:auto" ${prevCotista ? 'checked' : ''}>
              Proponente possui <b>3 anos ou mais de trabalho sob regime do FGTS</b> (habilita Pró-Cotista e taxas de cotista MCMV)
            </label>
          </div>

          <div id="maAgreementNotice" class="field col12 hidden" style="margin:0"></div>

          <div class="field col12" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
            <button type="submit" class="btn cyan" id="btnRunAutoBankSim" style="font-weight:800;padding:10px 20px">🏦 COMPARAR TODOS OS BANCOS</button>
            <button type="button" class="btn" id="btnOpenSavedScenarios">📂 Cenários salvos (${(ctx.mortgageScenarios || []).length})</button>
            <span class="mini" style="color:#64748b">Calcula entrada mínima, prazo por idade, juros, seguros, tarifa e enquadramento de renda em cada banco.</span>
          </div>
        </div>
      </form>
    `;

    renderProponentsRows();
    updateAgreementBanner();

    // Formatação monetária
    ['maPropertyValue', 'maDesiredDown', 'maFgtsAmount'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('blur', () => {
        if (el.value.trim()) {
          const parsed = parseMoney(el.value);
          if (Number.isFinite(parsed) && parsed >= 0) el.value = fmtMoneyInput(parsed);
        }
      });
    });

    // Vínculo automático empreendimento -> valor + cidade/UF + unidades + convênio
    const devSel = document.getElementById('maDevelopment');
    if (devSel) {
      devSel.onchange = () => {
        const dId = devSel.value;
        const dev = deals.find(x => String(x.id) === String(dId));
        const unitSel = document.getElementById('maUnit');
        if (unitSel) {
          const list = dId ? units.filter(u => String(u.development_id) === String(dId)) : units;
          unitSel.innerHTML = '<option value="">Selecionar unidade</option>' +
            list.map(u => `<option value="${esc(u.id)}">${esc(u.unit_number || u.code || 'Unidade')}${u.block ? ' · ' + esc(u.block) : ''}</option>`).join('');
        }
        if (dev) {
          if (Number(dev.reference_value) > 0) document.getElementById('maPropertyValue').value = fmtMoneyInput(dev.reference_value);
          if (dev.city) document.getElementById('maCity').value = dev.city;
          if (dev.state && document.getElementById('maUf')) document.getElementById('maUf').value = dev.state.toUpperCase();
        }
        updateAgreementBanner();
      };
    }

    const unitSel = document.getElementById('maUnit');
    if (unitSel) {
      unitSel.onchange = () => {
        const u = units.find(x => String(x.id) === String(unitSel.value));
        if (u && Number(u.sale_price || u.base_price || u.price) > 0) {
          document.getElementById('maPropertyValue').value = fmtMoneyInput(u.sale_price || u.base_price || u.price);
        }
      };
    }

    const custSel = document.getElementById('maCustomer');
    if (custSel) {
      custSel.onchange = () => {
        const c = customers.find(x => String(x.id) === String(custSel.value));
        if (c) document.getElementById('maClientLabel').value = c.name || '';
      };
    }

    const form = document.getElementById('mortgageAutoForm');
    if (form) {
      form.onsubmit = (e) => {
        e.preventDefault();
        runAutoSimulation();
      };
    }

    const savedBtn = document.getElementById('btnOpenSavedScenarios');
    if (savedBtn) {
      savedBtn.onclick = () => {
        if (window.__CALCULAR_MORTGAGE_PROJECTION__?.openSavedScenariosModal) {
          window.__CALCULAR_MORTGAGE_PROJECTION__.openSavedScenariosModal();
        }
      };
    }

    const seedBtn = document.getElementById('btnAutoSeedDefaultBanks');
    if (seedBtn) {
      seedBtn.onclick = async () => {
        seedBtn.disabled = true;
        try {
          await window.__CALCULAR_MORTGAGE_ADMIN__.seedDefaultCatalogForCurrentOrg();
          renderAutoPanel();
          runAutoSimulation();
        } catch (e) {
          B.toast(e.message || 'Erro ao carregar catálogo inicial de bancos.');
        } finally {
          seedBtn.disabled = false;
        }
      };
    }
    const cfgBanksBtn = document.getElementById('btnAutoOpenBanksConfig');
    if (cfgBanksBtn) {
      cfgBanksBtn.onclick = () => {
        if (window.__CALCULAR_MORTGAGE_ADMIN__?.openBanksTab) {
          window.__CALCULAR_MORTGAGE_ADMIN__.openBanksTab();
        }
      };
    }
  }

  function updateAgreementBanner() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const box = document.getElementById('maAgreementNotice');
    const devId = document.getElementById('maDevelopment')?.value;
    if (!box || !B) return;
    const ctx = B.getContext();
    const agrs = devId ? (ctx.mortgageAgreements || []).filter(a => a.active !== false && String(a.development_id) === String(devId)) : [];
    if (!agrs.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const bankMap = new Map((ctx.mortgageBanks || []).map(b => [String(b.id), b.short_name]));
    box.classList.remove('hidden');
    box.innerHTML = `
      <div style="background:#f0fdf4;border:1px solid #86efac;color:#166534;border-radius:8px;padding:8px 12px;font-size:12px">
        🏢 <b>Convênio bancário detectado para este empreendimento:</b>
        ${agrs.map(a => `${B.esc(bankMap.get(String(a.bank_id)) || 'Banco')} (${B.esc(a.agreement_name)}${a.special_rate_pct != null ? ` · taxa especial ${Number(a.special_rate_pct).toFixed(2)}% a.a.` : ''}${a.appraisal_fee_waived ? ' · avaliação isenta' : ''})`).join('; ')}.
      </div>
    `;
  }

  function readAutoInput() {
    return {
      propertyValue: parseMoney(document.getElementById('maPropertyValue')?.value),
      desiredDownPayment: parseMoney(document.getElementById('maDesiredDown')?.value),
      fgtsAmount: parseMoney(document.getElementById('maFgtsAmount')?.value),
      preferredTermMonths: document.getElementById('maPreferredTerm')?.value ? Number(document.getElementById('maPreferredTerm').value) : null,
      propertyProfile: document.getElementById('maPropertyProfile')?.value || 'novo',
      propertySubtype: document.getElementById('propertySubtype')?.value || null,
      relationshipTier: document.getElementById('maRelationship')?.value || 'balcao',
      developmentId: document.getElementById('maDevelopment')?.value || null,
      unitId: document.getElementById('maUnit')?.value || null,
      customerId: document.getElementById('maCustomer')?.value || null,
      clientLabel: (document.getElementById('maClientLabel')?.value || '').trim(),
      city: (document.getElementById('maCity')?.value || '').trim() || null,
      uf: document.getElementById('maUf')?.value || 'SP',
      isFgtsCotista3y: Boolean(document.getElementById('maFgtsCotista')?.checked),
      proponents: uiState.proponents.map(p => ({ birthDate: p.birthDate, income: p.income === '' || p.income === null || p.income === undefined ? 0 : Number(p.income) }))
    };
  }

  function runAutoSimulation() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    try {
      uiState.lastError = null;
      const input = readAutoInput();
      const ctx = B.getContext();
      uiState.lastResult = evaluateAllBankScenarios(input, ctx);
      uiState.selectedCompareIds = uiState.selectedCompareIds.filter(id => uiState.lastResult.scenarios.some(s => s.id === id));
      syncVisibility();
      renderAutoResults();
    } catch (e) {
      uiState.lastResult = null;
      uiState.lastError = e.message || 'Erro ao calcular simulação automática.';
      syncVisibility();
      renderAutoResults();
      B.toast(uiState.lastError);
    }
  }

  function getFilteredSortedScenarios() {
    if (!uiState.lastResult) return [];
    let list = [...uiState.lastResult.scenarios];
    if (uiState.filterBank !== 'all') list = list.filter(s => String(s.bank_id) === String(uiState.filterBank));
    if (uiState.filterSystem !== 'all') list = list.filter(s => s.system === uiState.filterSystem);
    if (uiState.filterEligibility === 'eligible') list = list.filter(s => s.eligible);

    list.sort((a, b) => {
      if (uiState.filterEligibility === 'all' && a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      if (a.canCalculate !== b.canCalculate) return a.canCalculate ? -1 : 1;
      if (uiState.sortBy === 'entry_amount') return (a.entry_amount || 9e12) - (b.entry_amount || 9e12);
      if (uiState.sortBy === 'total_cost') return (a.total_cost || 9e12) - (b.total_cost || 9e12);
      if (uiState.sortBy === 'effective_rate') return (a.effective_annual_rate_pct ?? 999) - (b.effective_annual_rate_pct ?? 999);
      return (a.first_payment || 9e12) - (b.first_payment || 9e12);
    });
    return list;
  }

  function renderAutoResults() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const box = document.getElementById('mortgageAutoResults');
    if (!B || !box) return;
    const { esc, currency } = B;

    if (uiState.lastError) {
      box.innerHTML = `
        <div class="card cardpad">
          <div class="message error" style="margin:0">
            <b>⚠️ Não foi possível calcular a simulação automática:</b> ${esc(uiState.lastError)}
          </div>
        </div>
      `;
      return;
    }

    if (!uiState.lastResult) return;
    const ctx = B.getContext();
    const res = uiState.lastResult;

    if (res.noBanksConfigured) {
      box.innerHTML = `
        <div class="card cardpad">
          <div class="message warn" style="margin:0 0 12px 0">
            <b>🏦 Nenhum banco ativo com regras vigentes encontrado para comparar.</b><br>
            Cadastre os bancos e taxas da empresa em <b>Configuração → Taxas e métodos → Bancos</b> ou carregue o catálogo inicial (Caixa, Santander, Banco do Brasil, Bradesco e Itaú — base 10/12/2026) para revisar e comparar.
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${window.__CALCULAR_MORTGAGE_ADMIN__?.seedDefaultCatalogForCurrentOrg ? `<button type="button" class="btn small primary" id="btnAutoResultSeedBanks">⚡ Carregar catálogo inicial (5 bancos + BCB)</button>` : ''}
            <button type="button" class="btn small" id="btnAutoResultOpenConfig">⚙️ Ir para Bancos e Taxas</button>
          </div>
        </div>
      `;
      const sBtn = document.getElementById('btnAutoResultSeedBanks');
      if (sBtn) sBtn.onclick = async () => {
        sBtn.disabled = true;
        try {
          await window.__CALCULAR_MORTGAGE_ADMIN__.seedDefaultCatalogForCurrentOrg();
          renderAutoPanel();
          runAutoSimulation();
        } catch (e) {
          B.toast(e.message || 'Erro ao carregar catálogo inicial de bancos.');
        } finally {
          sBtn.disabled = false;
        }
      };
      const cBtn = document.getElementById('btnAutoResultOpenConfig');
      if (cBtn) cBtn.onclick = () => window.__CALCULAR_MORTGAGE_ADMIN__?.openBanksTab?.();
      return;
    }
    const list = getFilteredSortedScenarios();
    const uniqueBanks = [];
    const seen = new Set();
    for (const s of res.scenarios) {
      if (!seen.has(s.bank_id)) { seen.add(s.bank_id); uniqueBanks.push({ id: s.bank_id, name: s.bank_short_name }); }
    }

    const refSfh = (ctx.economicIndicesCache || []).find(i => i.index_code === 'BCB_REF_SFH');
    const refSfi = (ctx.economicIndicesCache || []).find(i => i.index_code === 'BCB_REF_SFI');

    const compareBar = uiState.selectedCompareIds.length > 0 ? `
      <div id="maCompareBar" style="position:sticky;top:8px;z-index:10;background:#0f172a;color:#fff;border-radius:10px;padding:10px 14px;margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;box-shadow:0 6px 18px rgba(15,23,42,.22)">
        <div style="font-size:12.5px">⚖️ <b>${uiState.selectedCompareIds.length} de 3</b> cenário(s) selecionado(s) para comparação lado a lado.</div>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn small primary" id="btnCompareSelectedScenarios" ${uiState.selectedCompareIds.length < 2 ? 'disabled' : ''}>Comparar lado a lado (${uiState.selectedCompareIds.length})</button>
          <button type="button" class="btn small" id="btnClearCompareSelection" style="background:#334155;color:#fff;border-color:#475569">Limpar</button>
        </div>
      </div>
    ` : '';

    box.innerHTML = `
      <div class="card cardpad">
        <div class="section-head" style="margin-bottom:10px">
          <div>
            <h2>🏦 Cenários por Banco (${res.eligibleCount} elegível(is) de ${res.scenarios.length})</h2>
            <p>
              Imóvel <b>${currency(res.input.propertyValue)}</b> ·
              Renda familiar <b>${currency(res.input.totalFamilyIncome)}</b> ·
              Proponente mais velho <b>${fmtAgeMonths(res.input.oldestAgeMonths)}</b> ·
              Perfil: <b>${esc(PROFILE_LABELS[res.input.propertyProfile] || res.input.propertyProfile)}</b>
              ${res.input.propertySubtype ? ` · Tipo: <b>${esc(res.input.propertySubtype)}</b>` : ''}
            </p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <select id="maFilterBank" style="height:34px;font-size:12px">
              <option value="all">Todos os bancos</option>
              ${uniqueBanks.map(b => `<option value="${esc(b.id)}" ${uiState.filterBank === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
            </select>
            <select id="maFilterSystem" style="height:34px;font-size:12px">
              <option value="all">Todos os sistemas</option>
              <option value="SAC" ${uiState.filterSystem === 'SAC' ? 'selected' : ''}>SAC</option>
              <option value="PRICE" ${uiState.filterSystem === 'PRICE' ? 'selected' : ''}>Price</option>
              <option value="SACOQ2" ${uiState.filterSystem === 'SACOQ2' ? 'selected' : ''}>SACOQ</option>
            </select>
            <select id="maFilterElig" style="height:34px;font-size:12px">
              <option value="all" ${uiState.filterEligibility === 'all' ? 'selected' : ''}>Elegíveis + Fora</option>
              <option value="eligible" ${uiState.filterEligibility === 'eligible' ? 'selected' : ''}>Somente elegíveis</option>
            </select>
            <select id="maSortBy" style="height:34px;font-size:12px">
              <option value="first_payment" ${uiState.sortBy === 'first_payment' ? 'selected' : ''}>Ordenar: Menor 1ª parcela</option>
              <option value="entry_amount" ${uiState.sortBy === 'entry_amount' ? 'selected' : ''}>Ordenar: Menor entrada</option>
              <option value="total_cost" ${uiState.sortBy === 'total_cost' ? 'selected' : ''}>Ordenar: Menor custo total</option>
              <option value="effective_rate" ${uiState.sortBy === 'effective_rate' ? 'selected' : ''}>Ordenar: Menor taxa efetiva</option>
            </select>
          </div>
        </div>

        ${(refSfh || refSfi) ? `
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:7px 11px;font-size:11.5px;color:#475569;margin-bottom:12px">
            ℹ️ <b>Referência média de mercado Banco Central</b> (não é taxa de nenhum banco específico):
            ${refSfh ? `SFH Regulado <b>${fmtPct(refSfh.annual_rate_pct)} a.a.</b>` : ''}
            ${refSfh && refSfi ? ' · ' : ''}
            ${refSfi ? `SFI Mercado <b>${fmtPct(refSfi.annual_rate_pct)} a.a.</b>` : ''}
          </div>
        ` : ''}

        ${compareBar}

        ${!list.length ? `<div class="empty">Nenhum cenário corresponde aos filtros selecionados.</div>` : `
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:12px" id="maScenarioCardsGrid">
            ${list.map(s => {
              const checked = uiState.selectedCompareIds.includes(s.id);
              const badgeHtml = [
                s.highlights.includes('lowest_installment') ? '<span class="tag blue" style="background:#dcfce7;color:#166534">🏆 Menor parcela</span>' : '',
                s.highlights.includes('lowest_entry') ? '<span class="tag blue" style="background:#dbeafe;color:#1e40af">💰 Menor entrada</span>' : '',
                s.highlights.includes('lowest_total_cost') ? '<span class="tag blue" style="background:#f3e8ff;color:#6b21a8">📉 Menor custo total</span>' : '',
                s.is_agreement_rate ? '<span class="tag blue" style="background:#fef3c7;color:#92400e">🏢 Convênio</span>' : ''
              ].filter(Boolean).join(' ');

              return `
                <div class="card" data-scenario-card="${esc(s.id)}" style="padding:14px;border-top:4px solid ${esc(s.bank_color)};border-radius:12px;display:flex;flex-direction:column;justify-content:space-between;background:${s.eligible ? '#fff' : '#f8fafc'};opacity:${s.eligible ? '1' : '.92'}">
                  <div>
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px">
                      <div>
                        <div style="font-size:15px;font-weight:800;color:#0f172a">${esc(s.bank_short_name)} · <span style="color:${esc(s.bank_color)}">${esc(s.system)}</span></div>
                        <div class="mini">${esc(s.modality_name)} · <b>${esc(INDEX_LABELS[s.index_name] || s.index_name)}</b> · ${esc(s.funding_regime)} · <code>v${s.rule_version}</code></div>
                      </div>
                      <span class="crm-pill ${s.eligible ? 'ok' : 'warn'}" style="white-space:nowrap">${s.eligible ? '✔ Elegível' : '✕ Fora'}</span>
                    </div>

                    ${badgeHtml ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:8px">${badgeHtml}</div>` : ''}

                    ${s.canCalculate ? `
                      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px;margin-bottom:8px">
                        <div style="display:flex;justify-content:space-between;align-items:baseline">
                          <span class="mini">1ª Parcela estimada</span>
                          <strong style="font-size:18px;color:#0f172a">${currency(s.first_payment)}</strong>
                        </div>
                        ${s.system === 'SAC' ? `<div style="display:flex;justify-content:space-between" class="mini"><span>Última parcela (SAC)</span><b>${currency(s.last_payment)}</b></div>` : ''}
                        <div style="display:flex;justify-content:space-between" class="mini">
                          <span>Inclui seguros + tarifa adm.</span>
                          <span>${currency(s.first_insurance)} + ${currency(s.monthly_admin_fee)}</span>
                        </div>
                        <div style="display:flex;justify-content:space-between" class="mini">
                          <span>Comprometimento de renda</span>
                          <b style="color:${s.commitment_pct_used > s.max_income_commitment_pct ? '#dc2626' : '#15803d'}">${s.commitment_pct_used.toFixed(1)}% / ${s.max_income_commitment_pct}%</b>
                        </div>
                      </div>

                      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:12px;margin-bottom:8px">
                        <div><span class="mini">Entrada${s.fgts_used > 0 ? ' (+FGTS)' : ''}</span><br><b>${currency(s.entry_amount)}</b></div>
                        <div><span class="mini">Financiado (cota ${s.max_ltv_pct}%)</span><br><b>${currency(s.financed_amount)}</b></div>
                        <div><span class="mini">Prazo</span><br><b>${s.term_months} meses</b> (${Math.floor(s.term_months / 12)}a${s.term_months % 12 ? ' ' + (s.term_months % 12) + 'm' : ''})</div>
                        <div><span class="mini">Juros (efet. / nom.)</span><br><b>${fmtPct(s.effective_annual_rate_pct)}</b> <span class="mini">/ ${fmtPct(s.nominal_annual_rate_pct)}</span></div>
                        <div><span class="mini">CET estimado a.a.</span><br><b>${s.cet_estimated_annual_pct !== null ? fmtPct(s.cet_estimated_annual_pct) : '—'}</b></div>
                        <div><span class="mini">Custo total est.</span><br><b>${s.total_cost !== null ? currency(s.total_cost) : '—'}</b></div>
                      </div>
                    ` : ''}

                    ${s.issues.length ? `
                      <div style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:6px;padding:7px 9px;font-size:11.5px;margin-bottom:8px">
                        ${s.issues.map(i => `<div>• ${esc(i)}</div>`).join('')}
                      </div>
                    ` : ''}

                    ${s.warnings.length ? `
                      <div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:6px;padding:6px 8px;font-size:11px;margin-bottom:8px">
                        ${s.warnings.map(w => `<div>⚡ ${esc(w)}</div>`).join('')}
                      </div>
                    ` : ''}

                    ${s.pendingNotes.length ? `<div class="mini" style="color:#64748b;margin-bottom:6px">Pendências cadastrais: ${esc(s.pendingNotes.join(' · '))}.</div>` : ''}
                  </div>

                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding-top:8px;border-top:1px solid #e2e8f0">
                    ${s.canCalculate ? `
                      <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;color:#334155">
                        <input type="checkbox" data-compare-id="${esc(s.id)}" ${checked ? 'checked' : ''} style="width:auto;height:auto"> Comparar
                      </label>
                      <button type="button" class="btn small primary" data-open-scenario="${esc(s.id)}">📊 Ver projeção completa</button>
                    ` : `<span class="mini">Ajuste os parâmetros ou cadastre a taxa</span>`}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}

        <div class="disclaimer" style="margin-top:14px">
          ${esc(MANDATORY_DISCLAIMER)}
        </div>
      </div>
    `;

    // Bindings de filtro e ordenação
    const bindSel = (id, key) => {
      const el = document.getElementById(id);
      if (el) el.onchange = () => { uiState[key] = el.value; renderAutoResults(); };
    };
    bindSel('maFilterBank', 'filterBank');
    bindSel('maFilterSystem', 'filterSystem');
    bindSel('maFilterElig', 'filterEligibility');
    bindSel('maSortBy', 'sortBy');

    // Seleção para comparação (até 3)
    box.querySelectorAll('[data-compare-id]').forEach(chk => {
      chk.onchange = () => {
        const id = chk.dataset.compareId;
        if (chk.checked) {
          if (uiState.selectedCompareIds.length >= 3) {
            chk.checked = false;
            B.toast('Selecione no máximo 3 cenários para comparar lado a lado.');
            return;
          }
          if (!uiState.selectedCompareIds.includes(id)) uiState.selectedCompareIds.push(id);
        } else {
          uiState.selectedCompareIds = uiState.selectedCompareIds.filter(x => x !== id);
        }
        renderAutoResults();
      };
    });

    const btnCompare = document.getElementById('btnCompareSelectedScenarios');
    if (btnCompare) {
      btnCompare.onclick = () => {
        const chosen = uiState.selectedCompareIds
          .map(id => uiState.lastResult.scenarios.find(s => s.id === id))
          .filter(Boolean);
        if (chosen.length >= 2 && window.__CALCULAR_MORTGAGE_PROJECTION__?.openScenarioComparisonModal) {
          window.__CALCULAR_MORTGAGE_PROJECTION__.openScenarioComparisonModal(chosen);
        }
      };
    }

    const btnClearCmp = document.getElementById('btnClearCompareSelection');
    if (btnClearCmp) {
      btnClearCmp.onclick = () => { uiState.selectedCompareIds = []; renderAutoResults(); };
    }

    // Abrir projeção completa (Fase 4)
    box.querySelectorAll('[data-open-scenario]').forEach(btn => {
      btn.onclick = () => {
        const sc = uiState.lastResult.scenarios.find(s => s.id === btn.dataset.openScenario);
        if (sc && window.__CALCULAR_MORTGAGE_PROJECTION__?.openScenarioDetailModal) {
          window.__CALCULAR_MORTGAGE_PROJECTION__.openScenarioDetailModal(sc);
        }
      };
    });
  }

  function paint() {
    ensureInjected();
    syncVisibility();
    if (getCurrentProduct() === 'imovel' && uiState.mode === 'auto') {
      renderAutoPanel();
      if (uiState.lastResult || uiState.lastError) renderAutoResults();
    }
  }

  window.__CALCULAR_MORTGAGE_AUTO__ = {
    MANDATORY_DISCLAIMER,
    parseMoney,
    calcAgeMonths,
    fmtAgeMonths,
    resolveRates,
    computeEstimatedCetAnnualPct,
    buildScenarioSchedule,
    evaluateAllBankScenarios,
    paint,
    runAutoSimulation,
    getUiState: () => uiState
  };
})();
