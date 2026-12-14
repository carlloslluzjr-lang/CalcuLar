/* ============================================================================
 * CalcuLar — Fase 3: Motor Compartilhado de Precificação e Condições Comerciais
 *   - Reaproveita EXATAMENTE as fórmulas de amortização do Simulador CalcuLar
 *     (SAC, PRICE, SACOQ2, SACOQ12, SAC_INDEXED, PRICE_INDEXED, CUSTOM)
 *   - Reaproveita as regras de price_tables, commercial_rules e rate_profiles
 *   - Nunca inventa taxas, descontos ou parcelas: sem tabela/regra configurada,
 *     retorna estado "Consulte as condições com a equipe"
 * ============================================================================ */
(function () {
  'use strict';

  const MANDATORY_DISCLAIMER = 'Condições estimadas, sujeitas à confirmação e análise da incorporadora.';

  const LABEL_METHOD = {
    SAC: 'SAC',
    PRICE: 'Price',
    SACOQ2: 'SACOQ Anual 2 (crescente mensal)',
    SACOQ12: 'SACOQ Anual (12 meses)',
    SAC_INDEXED: 'SAC corrigido',
    PRICE_INDEXED: 'Price corrigido',
    CUSTOM: 'Personalizado'
  };

  function round2(v) {
    return Math.round((Number(v) + Number.EPSILON) * 100) / 100;
  }

  function getBrasiliaDateIso() {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {}
    return new Date().toISOString().slice(0, 10);
  }

  function fmtDateBr(iso) {
    if (!iso) return '';
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
  }

  // ---------------------------------------------------------------------------
  // FÓRMULA OFICIAL DE AMORTIZAÇÃO DO SIMULADOR CALCULAR (REAPROVEITADA 1:1)
  // ---------------------------------------------------------------------------
  function computeAmortizationSchedule(opts) {
    const amount = Number(opts.amount) || 0;
    const term = Math.max(1, Number(opts.term) || 1);
    const monthly = Math.max(0, Number(opts.monthly) || 0);
    const index = Math.max(0, Number(opts.index) || 0);
    const correctionMonths = Math.max(1, Number(opts.correctionMonths) || 12);
    const method = opts.method || 'SAC';
    const insurance = Number(opts.insurance) || 0;
    const balloonsActive = Boolean(opts.balloonsActive);
    const balloonFreq = Math.max(1, Number(opts.balloonFreq) || 12);
    const balloonCount = Number(opts.balloonCount) || 0;
    const balloonAmount = Number(opts.balloonAmount) || 0;
    const keysActive = Boolean(opts.keysActive);
    const keysAmount = Number(opts.keysAmount) || 0;
    const keysMonth = Number(opts.keysMonth) || 0;

    const periodCorrection = index === 0 ? 0 : Math.pow(1 + index, correctionMonths / 12) - 1;
    const indexed = ['SACOQ2', 'SACOQ12', 'SAC_INDEXED', 'PRICE_INDEXED'].includes(method);
    const linear = ['SAC', 'SAC_INDEXED', 'CUSTOM'].includes(method);
    const saco2 = method === 'SACOQ2';
    const growingPayment = (presentValue, rate, growth, months) => {
      let factor = 0;
      for (let k = 1; k <= months; k++) {
        factor += Math.pow(1 + growth, k - 1) / Math.pow(1 + rate, k);
      }
      return factor ? presentValue / factor : presentValue / months;
    };

    let balance = amount;
    const rows = [];
    let sumInterest = 0;
    let sumCorrection = 0;
    let sumPayments = 0;
    let minAmort = Infinity;
    let paymentBase = saco2 ? growingPayment(amount, monthly, monthly, term) : 0;
    let paymentStart = 1;

    if (method === 'SACOQ12') {
      let accruedInterest = 0;
      let principalDue = amount / term;
      let lastCapitalizationMonth = 1;
      for (let n = 1; n <= term; n++) {
        let correction = 0, interest = 0, amort = 0;
        const annualDue = n >= 13 && (n - 1) % 12 === 0;
        const isFinal = n === term;
        if (annualDue) {
          const capitalizedBase = balance + accruedInterest;
          correction = round2(capitalizedBase * index);
          balance = round2(capitalizedBase + correction);
          accruedInterest = 0;
          principalDue = balance / (term - n + 1);
          lastCapitalizationMonth = n;
        }
        if (isFinal) {
          interest = round2((balance + accruedInterest) * monthly);
          const beforeIndex = round2(balance + accruedInterest + interest);
          const finalMonths = annualDue ? 1 : Math.max(1, term - lastCapitalizationMonth + 1);
          const finalIndex = round2(beforeIndex * (Math.pow(1 + index, finalMonths / 12) - 1));
          correction = round2(correction + finalIndex);
          amort = round2(beforeIndex + finalIndex);
          balance = 0;
          accruedInterest = 0;
        } else {
          interest = round2((balance + accruedInterest) * monthly);
          accruedInterest = round2(accruedInterest + interest);
          amort = round2(Math.min(balance, principalDue));
          balance = round2(Math.max(0, balance - amort));
        }
        const bInMonth = (balloonsActive && balloonAmount > 0 && (n % balloonFreq === 0) && (n / balloonFreq <= balloonCount)) ? round2(balloonAmount) : 0;
        const kInMonth = (keysActive && keysAmount > 0 && n === keysMonth) ? round2(keysAmount) : 0;
        const total = round2(amort + insurance + bInMonth + kInMonth);
        minAmort = Math.min(minAmort, amort);
        rows.push({ n, amort, interest, correction, insurance: round2(insurance), balloon: bInMonth, keys: kInMonth, total, balance: round2(balance + accruedInterest) });
        sumInterest = round2(sumInterest + interest);
        sumCorrection = round2(sumCorrection + correction);
        sumPayments = round2(sumPayments + total);
      }
    } else {
      for (let n = 1; n <= term; n++) {
        let correction = 0;
        const saco2IndexDue = saco2 && index > 0 && n > correctionMonths && (n - 1) % correctionMonths === 0;
        if (saco2IndexDue) {
          correction = round2(balance * periodCorrection);
          balance = round2(balance + correction);
          paymentBase = growingPayment(balance, monthly, monthly, term - n + 1);
          paymentStart = n;
        }
        const opening = balance;
        const interest = round2(opening * monthly);
        const remaining = term - n + 1;
        let payment = 0, amort = 0, installment = 0;
        if (saco2) {
          if (remaining === 1) {
            amort = opening;
            installment = round2(opening + interest);
          } else {
            payment = round2(paymentBase * Math.pow(1 + monthly, n - paymentStart));
            amort = round2(payment - interest);
            if (amort > opening) amort = opening;
            installment = round2(amort + interest);
          }
          balance = round2(Math.max(0, opening - amort));
        } else if (linear) {
          amort = remaining === 1 ? opening : round2(Math.min(opening, opening / remaining));
          installment = round2(amort + interest);
          balance = round2(Math.max(0, opening - amort));
        } else {
          if (remaining === 1) {
            amort = opening;
            installment = round2(opening + interest);
          } else {
            payment = round2(monthly === 0 ? opening / remaining : opening * monthly / (1 - Math.pow(1 + monthly, -remaining)));
            amort = round2(Math.min(opening, Math.max(0, payment - interest)));
            installment = round2(amort + interest);
          }
          balance = round2(Math.max(0, opening - amort));
        }
        const shouldCorrect = !saco2 && indexed && index > 0 && n % correctionMonths === 0 && balance > 0;
        if (shouldCorrect) {
          correction = round2(balance * periodCorrection);
          balance = round2(balance + correction);
        }
        const bInMonth = (balloonsActive && balloonAmount > 0 && (n % balloonFreq === 0) && (n / balloonFreq <= balloonCount)) ? round2(balloonAmount) : 0;
        const kInMonth = (keysActive && keysAmount > 0 && n === keysMonth) ? round2(keysAmount) : 0;
        const total = round2(installment + insurance + bInMonth + kInMonth);
        minAmort = Math.min(minAmort, amort);
        rows.push({ n, amort, interest, correction, insurance: round2(insurance), balloon: bInMonth, keys: kInMonth, total, balance });
        sumInterest = round2(sumInterest + interest);
        sumCorrection = round2(sumCorrection + correction);
        sumPayments = round2(sumPayments + total);
      }
    }
    return { rows, sumInterest, sumCorrection, sumPayments, minAmort };
  }

  // Converte taxa do rate_profile para mensal/anual usando a mesma regra do Simulador CalcuLar
  function resolveRateMonthly(rateProfile, productType) {
    const isLandOrLot = ['loteamento', 'terreno'].includes(productType || rateProfile?.product_type || '');
    const rawRate = Math.max(0, Number(rateProfile?.annual_rate_pct) || 0);
    const basis = rateProfile?.rate_basis || 'effective';

    // Em perfis de loteamento cadastrados como 12.68% a.a. (1% a.m. efetivo) ou taxa mensal direta (<= 3%)
    if (isLandOrLot && rawRate > 0 && rawRate <= 3.0) {
      const monthly = rawRate / 100;
      const annual = Math.pow(1 + monthly, 12) - 1;
      return { monthly, annual, display: `${rawRate.toFixed(2).replace('.', ',')}% a.m.` };
    }
    const annual = rawRate / 100;
    const monthly = annual === 0 ? 0 : (basis === 'nominal' ? annual / 12 : Math.pow(1 + annual, 1 / 12) - 1);
    const monthlyPct = monthly * 100;
    const display = isLandOrLot
      ? `${monthlyPct.toFixed(2).replace('.', ',')}% a.m. (${rawRate.toFixed(2).replace('.', ',')}% a.a.)`
      : `${rawRate.toFixed(2).replace('.', ',')}% a.a. (${basis === 'nominal' ? 'nom.' : 'efet.'})`;
    return { monthly, annual, display };
  }

  // Extrai entrada % e prazo de texto livre de payment_conditions apenas quando os campos estruturados não existirem
  function parseHintFromTableText(text) {
    const s = String(text || '');
    if (!s) return { downPct: null, termMonths: null };
    const mDown = s.match(/(?:entrada|sinal)\s*(?:de\s*)?(\d{1,2}(?:[.,]\d+)?)\s*%/i);
    const mTerm = s.match(/(\d{2,3})\s*(?:meses|parcelas|x)\b/i);
    return {
      downPct: mDown ? Number(mDown[1].replace(',', '.')) : null,
      termMonths: mTerm ? Number(mTerm[1]) : null
    };
  }

  // ---------------------------------------------------------------------------
  // COMPOSIÇÃO DE PREÇO + OPÇÕES DE PAGAMENTO PARA UMA UNIDADE NO ESPELHO
  // ---------------------------------------------------------------------------
  function buildUnitPaymentConditions({ unit, dev, priceTables = [], commercialRules = [], rateProfiles = [] }) {
    if (!unit) {
      return { has_conditions: false, message: 'Consulte as condições com a equipe', disclaimer: MANDATORY_DISCLAIMER };
    }

    const today = getBrasiliaDateIso();
    const rawArea = Number(unit.area_built) || Number(unit.area_total) || 0;
    const hasValidArea = rawArea > 0;
    const devId = unit.development_id || dev?.id;
    const productType = dev?.product_type || (unit.category === 'lote' ? 'loteamento' : 'imovel');

    // 1. Localiza tabela de preços ativa e vigente (da unidade ou tabela única do empreendimento)
    const activeTables = (priceTables || []).filter((t) => {
      if (t.active === false) return false;
      if (t.valid_from && t.valid_from > today) return false;
      if (t.valid_to && t.valid_to < today) return false;
      return true;
    });

    const table = (unit.price_table_id
      ? activeTables.find((t) => String(t.id) === String(unit.price_table_id))
      : null) ||
      activeTables.find((t) => String(t.development_id) === String(devId)) ||
      null;

    // 2. Localiza regra comercial de maior prioridade aplicável (mesmo critério de calculateUnitPricing)
    const matchingRules = (commercialRules || []).filter((r) => {
      if (r.active === false) return false;
      if (r.valid_from && r.valid_from > today) return false;
      if (r.valid_to && r.valid_to < today) return false;
      if (r.scope === 'unit' && r.unit_id && String(r.unit_id) !== String(unit.id)) return false;
      if (r.scope === 'development' && r.development_id && String(r.development_id) !== String(devId)) return false;
      if (r.unit_category && r.unit_category !== unit.category) return false;
      if (r.min_area != null && rawArea < Number(r.min_area)) return false;
      if (r.max_area != null && rawArea > Number(r.max_area)) return false;
      return true;
    }).sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));

    const appliedRule = matchingRules[0] || null;

    // Se não houver tabela de preços vigente nem regra comercial nem perfil de taxa configurado -> não inventa!
    const devRates = (rateProfiles || []).filter((rp) => {
      if (rp.active === false) return false;
      if (table?.rate_profile_id && String(rp.id) === String(table.rate_profile_id)) return true;
      return !rp.product_type || rp.product_type === productType;
    });

    if (!table && !appliedRule) {
      return {
        has_conditions: false,
        message: 'Consulte as condições com a equipe',
        disclaimer: MANDATORY_DISCLAIMER
      };
    }

    // 3. Composição do preço (reutilizando exatamente os 4 modelos do CalcuLar)
    const model = unit.pricing_model || (table ? 'price_table' : 'direct');
    let basePrice = Number(unit.base_price) || 0;
    let meterPriceUsed = Number(unit.price_per_meter) || (hasValidArea && basePrice ? basePrice / rawArea : null);
    let sourceLabel = table ? table.name : 'Preço base da unidade';

    if (model === 'price_table' && table?.base_meter_price && hasValidArea && !basePrice) {
      meterPriceUsed = Number(table.base_meter_price);
      basePrice = round2(rawArea * meterPriceUsed);
    } else if (model === 'per_meter' && hasValidArea && meterPriceUsed) {
      basePrice = round2(rawArea * meterPriceUsed);
    }

    let discountAmount = 0;
    let bonusAmount = 0;
    let bonusDescription = '';

    if (appliedRule) {
      if (appliedRule.fixed_meter_price && hasValidArea && (model === 'commercial_rule' || model === 'per_meter')) {
        meterPriceUsed = Number(appliedRule.fixed_meter_price);
        basePrice = round2(rawArea * meterPriceUsed);
      }
      if (Number(appliedRule.discount_pct) > 0) {
        discountAmount += (basePrice * Number(appliedRule.discount_pct)) / 100;
      }
      if (Number(appliedRule.discount_val) > 0) {
        discountAmount += Number(appliedRule.discount_val);
      }
      if (Number(appliedRule.bonus_val) > 0) {
        bonusAmount += Number(appliedRule.bonus_val);
      }
      if (appliedRule.bonus_desc) {
        bonusDescription = appliedRule.bonus_desc;
      }
    }

    discountAmount = round2(discountAmount);
    let finalPrice = Math.max(0, round2(basePrice - discountAmount));
    if (appliedRule?.rounding_mode === 'round_10') finalPrice = Math.round(finalPrice / 10) * 10;
    else if (appliedRule?.rounding_mode === 'round_100') finalPrice = Math.round(finalPrice / 100) * 100;
    else if (appliedRule?.rounding_mode === 'round_1000') finalPrice = Math.round(finalPrice / 1000) * 1000;

    // 4. Vigência consolidada
    const validFrom = table?.valid_from || appliedRule?.valid_from || null;
    const validTo = table?.valid_to || appliedRule?.valid_to || null;
    const validityLabel = validTo
      ? `Válida até ${fmtDateBr(validTo)}${validFrom ? ` (desde ${fmtDateBr(validFrom)})` : ''}`
      : (validFrom ? `Vigente desde ${fmtDateBr(validFrom)}` : null);

    // 5. Opções de pagamento calculadas com computeAmortizationSchedule (fórmulas oficiais do Simulador)
    const options = [];

    // Opção 1: À vista (com desconto à vista se configurado explicitamente na tabela)
    const cashDiscountPct = Number(table?.cash_discount_pct) || 0;
    const cashTotal = cashDiscountPct > 0 ? round2(finalPrice * (1 - cashDiscountPct / 100)) : finalPrice;
    options.push({
      kind: 'avista',
      title: cashDiscountPct > 0 ? `À vista (${cashDiscountPct}% de desconto)` : 'À vista',
      badge: 'Pagamento único',
      down_payment: cashTotal,
      down_payment_pct: 100,
      financed_amount: 0,
      term_months: 1,
      first_installment: cashTotal,
      last_installment: cashTotal,
      rate_label: 'Sem juros',
      index_label: 'Sem correção',
      method_label: 'À vista'
    });

    // Opções parceladas / financiadas a partir da tabela + perfis de taxa existentes (sem inventar)
    const hints = parseHintFromTableText(table?.payment_conditions);
    const downPct = table?.down_payment_pct != null
      ? Number(table.down_payment_pct)
      : (hints.downPct != null ? hints.downPct : null);
    const defaultTerm = table?.default_term_months != null
      ? Number(table.default_term_months)
      : (hints.termMonths != null ? hints.termMonths : null);
    const downInst = Math.max(1, Number(table?.down_payment_installments) || 1);

    // Ordena perfis: o vinculado na tabela vem primeiro, depois os ativos compatíveis (até 3 opções parceladas)
    const orderedProfiles = [...devRates].sort((a, b) => {
      const aPref = table?.rate_profile_id && String(a.id) === String(table.rate_profile_id) ? -1 : 0;
      const bPref = table?.rate_profile_id && String(b.id) === String(table.rate_profile_id) ? -1 : 0;
      return aPref - bPref;
    }).slice(0, 3);

    for (const rp of orderedProfiles) {
      const effDownPct = downPct != null ? downPct : (rp.min_entry_pct != null ? Number(rp.min_entry_pct) : null);
      const effTerm = defaultTerm || (rp.max_term_months ? Number(rp.max_term_months) : null);
      if (effDownPct == null || !effTerm || finalPrice <= 0) continue;

      const downPayment = round2((finalPrice * effDownPct) / 100);
      const financedAmount = round2(Math.max(0, finalPrice - downPayment));
      if (financedAmount <= 0) continue;

      const rateInfo = resolveRateMonthly(rp, productType);
      const indexRate = Math.max(0, Number(rp.index_rate_pct) || 0) / 100;
      const method = rp.method_code || 'SAC';
      const corrMonths = Math.max(1, Number(rp.correction_months) || 12);
      const insurance = Math.max(0, Number(rp.monthly_insurance) || 0);

      const sched = computeAmortizationSchedule({
        amount: financedAmount,
        term: effTerm,
        monthly: rateInfo.monthly,
        index: indexRate,
        correctionMonths: corrMonths,
        method,
        insurance
      });

      const firstRow = sched.rows[0];
      const lastRow = sched.rows[sched.rows.length - 1];
      const indexLabel = rp.index_name
        ? (rp.index_rate_pct ? `${rp.index_name} (${String(rp.index_rate_pct).replace('.', ',')}% a.a. est.)` : rp.index_name)
        : 'Taxa fixa';

      options.push({
        kind: ['loteamento', 'terreno'].includes(productType) ? 'direto' : 'financiamento',
        title: rp.name || `${LABEL_METHOD[method] || method} em ${effTerm}x`,
        badge: LABEL_METHOD[method] || method,
        method_code: method,
        method_label: LABEL_METHOD[method] || method,
        down_payment: downPayment,
        down_payment_pct: effDownPct,
        down_payment_installments: downInst,
        financed_amount: financedAmount,
        term_months: effTerm,
        first_installment: firstRow ? firstRow.total : 0,
        last_installment: lastRow ? lastRow.total : 0,
        rate_label: rateInfo.display,
        index_label: indexLabel,
        has_negative_amort: sched.minAmort < -0.01
      });
    }

    return {
      has_conditions: true,
      table_name: table?.name || null,
      rule_name: appliedRule?.name || null,
      source_label: sourceLabel,
      payment_conditions_text: table?.payment_conditions || null,
      validity_label: validityLabel,
      base_price: basePrice,
      discount_amount: discountAmount,
      discount_pct: appliedRule ? Number(appliedRule.discount_pct) || 0 : 0,
      bonus_amount: bonusAmount,
      bonus_description: bonusDescription,
      final_price: finalPrice,
      meter_price_used: meterPriceUsed,
      options,
      disclaimer: MANDATORY_DISCLAIMER
    };
  }

  window.__CALCULAR_PRICING_ENGINE__ = {
    MANDATORY_DISCLAIMER,
    computeAmortizationSchedule,
    buildUnitPaymentConditions,
    resolveRateMonthly
  };
})();
