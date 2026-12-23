/* ============================================================================
 * CalcuLar Simulador Imobiliário — Fase 4: Projeção Completa, Gráficos SVG,
 * Premissas de TR/IPCA, Comparação Lado a Lado (até 3 cenários), Vínculo com
 * Cliente/Lead/Empreendimento/Unidade, Folha de Proposta Comercial e PDF/CSV.
 * ============================================================================ */
(function () {
  'use strict';

  const MANDATORY_DISCLAIMER =
    'Simulação estimada, sem valor de proposta ou aprovação de crédito. Taxas, cotas e condições dependem de análise do banco e podem mudar.';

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

  // Gera gráfico SVG limpo e responsivo de linha (sem dependências externas)
  function buildLineSvgChart({ title, series, xMaxLabel, currencyFn, height = 160 }) {
    const W = 520;
    const H = height;
    const padL = 64, padR = 16, padT = 18, padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const allVals = series.flatMap(s => s.values);
    const maxV = Math.max(1, ...allVals);
    const minV = Math.min(0, ...allVals);
    const span = Math.max(1, maxV - minV);

    const samplePoints = (arr, maxPts = 60) => {
      if (arr.length <= maxPts) return arr.map((v, i) => ({ x: i, y: v, total: arr.length }));
      const step = (arr.length - 1) / (maxPts - 1);
      const pts = [];
      for (let k = 0; k < maxPts; k++) {
        const idx = Math.round(k * step);
        pts.push({ x: idx, y: arr[idx], total: arr.length });
      }
      return pts;
    };

    const yTicks = [0, 0.5, 1].map(f => {
      const val = minV + span * f;
      const y = padT + plotH - f * plotH;
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3,3"/>
              <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="9.5" fill="#64748b">${currencyFn(val).replace(/,\d{2}$/, '')}</text>`;
    }).join('');

    const paths = series.map(s => {
      const pts = samplePoints(s.values);
      if (!pts.length) return '';
      const d = pts.map((p, i) => {
        const x = padL + (p.total <= 1 ? 0 : (p.x / (p.total - 1)) * plotW);
        const y = padT + plotH - ((p.y - minV) / span) * plotH;
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2.2}" ${s.dashed ? 'stroke-dasharray="5,4"' : ''}/>`;
    }).join('');

    const legend = series.map(s =>
      `<span style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#334155"><span style="width:12px;height:3px;background:${s.color};display:inline-block"></span>${s.label}</span>`
    ).join('');

    return `
      <div style="border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;background:#fff">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:4px">
          <strong style="font-size:12px;color:#0f172a">${title}</strong>
          <div style="display:flex;gap:10px;flex-wrap:wrap">${legend}</div>
        </div>
        <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">
          ${yTicks}
          ${paths}
          <text x="${padL}" y="${H - 6}" font-size="9.5" fill="#64748b">Mês 1</text>
          <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="9.5" fill="#64748b">${xMaxLabel}</text>
        </svg>
      </div>
    `;
  }

  // Exporta tabela mês a mês em CSV compatível com Excel PT-BR
  function exportScheduleCsv(scenario, rows, indexAssumptionPct) {
    const header = [
      'Mes', 'Amortizacao_R$', 'Juros_R$', 'Correcao_R$', 'Seguro_MIP_R$', 'Seguro_DFI_R$',
      'Tarifa_Adm_R$', 'Prestacao_Total_R$', 'Saldo_Devedor_R$'
    ];
    const lines = [
      `# ${scenario.bank_name} - ${scenario.modality_name} (${scenario.system}) | Indice projetado: ${scenario.index_name} ${Number(indexAssumptionPct || 0).toFixed(2)}% a.a.`,
      `# ${MANDATORY_DISCLAIMER}`,
      header.join(';'),
      ...rows.map(r => [
        r.n,
        r.amort.toFixed(2).replace('.', ','),
        r.interest.toFixed(2).replace('.', ','),
        r.correction.toFixed(2).replace('.', ','),
        r.mip.toFixed(2).replace('.', ','),
        r.dfi.toFixed(2).replace('.', ','),
        r.admin_fee.toFixed(2).replace('.', ','),
        r.total.toFixed(2).replace('.', ','),
        r.balance.toFixed(2).replace('.', ',')
      ].join(';'))
    ];
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `projecao-${scenario.bank_code || 'banco'}-${scenario.system.toLowerCase()}-${scenario.term_months}m.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // Abre janela/PDF de impressão limpa do cenário completo
  function printScenarioPdf(scenario, proj, indexAssumptionPct, presetLabel) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc, currency } = B;
    const rows = proj.rows;

    // Amostra anual + 1º ano completo para PDF enxuto e legível
    const pdfRows = rows.filter(r => r.n <= 12 || r.n % 12 === 0 || r.n === rows.length);

    const chartPayment = buildLineSvgChart({
      title: 'Evolução da Parcela Mensal (R$)',
      series: [{ label: `Projeção (${presetLabel})`, values: rows.map(r => r.total), color: scenario.bank_color || '#1468d4' }],
      xMaxLabel: `Mês ${scenario.term_months}`,
      currencyFn: currency,
      height: 145
    });
    const chartBalance = buildLineSvgChart({
      title: 'Evolução do Saldo Devedor (R$)',
      series: [{ label: 'Saldo Devedor', values: rows.map(r => r.balance), color: '#0f766e' }],
      xMaxLabel: `Mês ${scenario.term_months}`,
      currencyFn: currency,
      height: 145
    });

    const w = window.open('', '_blank', 'width=960,height=780');
    if (!w) {
      window.print();
      return;
    }

    w.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
      <title>Simulação ${esc(scenario.bank_short_name)} — ${esc(scenario.system)} | CalcuLar</title>
      <style>
        body{font-family:Inter,system-ui,sans-serif;color:#0f172a;margin:20px;line-height:1.45;font-size:12px}
        .head{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid ${esc(scenario.bank_color || '#0f172a')};padding-bottom:10px;margin-bottom:12px}
        .warn{background:#fffbeb;border:1px solid #f59e0b;color:#92400e;padding:9px 12px;border-radius:6px;margin-bottom:12px;font-weight:600}
        .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
        .kpi{border:1px solid #e2e8f0;border-radius:6px;padding:8px;background:#f8fafc}
        .kpi span{display:block;font-size:10px;color:#64748b}
        .kpi strong{font-size:14px}
        .charts{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px}
        table{width:100%;border-collapse:collapse;font-size:11px}
        th,td{border-bottom:1px solid #e2e8f0;padding:5px 6px;text-align:right}
        th:first-child,td:first-child{text-align:center}
        th{background:#f1f5f9;font-weight:700}
        .foot{margin-top:14px;font-size:10.5px;color:#475569;border-top:1px solid #cbd5e1;padding-top:8px}
        @media print{body{margin:10px}.no-print{display:none}}
      </style></head><body>
      <div class="head">
        <div>
          <div style="font-size:18px;font-weight:800">${esc(ctx.org?.name || 'CalcuLar')} — Projeção de Financiamento Imobiliário</div>
          <div style="color:#475569">${esc(scenario.bank_name)} · ${esc(scenario.modality_name)} · Sistema <b>${esc(scenario.system)}</b> · Regra <code>v${scenario.rule_version}</code></div>
        </div>
        <div style="text-align:right;font-size:11px;color:#475569">
          Emitido em: ${new Date().toLocaleDateString('pt-BR')}<br>
          Taxas conferidas em: ${fmtBrDate(scenario.rule_last_verified_at)}<br>
          Índices atualizados em: ${scenario.index_fetched_at ? new Date(scenario.index_fetched_at).toLocaleDateString('pt-BR') : '—'}
        </div>
      </div>

      <div class="warn">⚠️ ${esc(MANDATORY_DISCLAIMER)}</div>

      <div class="kpis">
        <div class="kpi"><span>Valor do Imóvel</span><strong>${currency(scenario.property_value)}</strong></div>
        <div class="kpi"><span>Entrada${scenario.fgts_used > 0 ? ' (c/ FGTS)' : ''}</span><strong>${currency(scenario.entry_amount)}</strong></div>
        <div class="kpi"><span>Valor Financiado</span><strong>${currency(scenario.financed_amount)}</strong></div>
        <div class="kpi"><span>Prazo</span><strong>${scenario.term_months} meses</strong></div>
        <div class="kpi"><span>Taxa Efetiva / Nominal</span><strong>${fmtPct(scenario.effective_annual_rate_pct)} / ${fmtPct(scenario.nominal_annual_rate_pct)}</strong></div>
        <div class="kpi"><span>CET Estimado a.a.</span><strong>${proj.cetAnnualPct !== null ? fmtPct(proj.cetAnnualPct) : '—'}</strong></div>
        <div class="kpi"><span>1ª Parcela / Última</span><strong>${currency(proj.first.total)} / ${currency(proj.last.total)}</strong></div>
        <div class="kpi"><span>Total Pago (c/ entrada)</span><strong>${currency(round2(scenario.entry_amount + proj.totalPayments + (scenario.appraisal_fee || 0)))}</strong></div>
      </div>

      <div style="font-size:11px;color:#475569;margin-bottom:10px">
        Índice de correção: <b>${esc(scenario.index_name)}</b> · Premissa aplicada na projeção: <b>${fmtPct(indexAssumptionPct)} a.a. (${esc(presetLabel)})</b> ·
        Tarifa adm.: ${currency(scenario.monthly_admin_fee)}/mês · Tarifa avaliação: ${scenario.appraisal_fee !== null ? currency(scenario.appraisal_fee) : 'Pendente'}.
        ${scenario.index_name !== 'FIXED' && scenario.index_name !== 'NONE' ? ' <i>A parcela futura com correção por TR/IPCA é uma estimativa.</i>' : ''}
      </div>

      <div class="charts">${chartPayment}${chartBalance}</div>

      <h3 style="margin:8px 0 6px;font-size:12.5px">Cronograma Resumido (1º ano completo + evolução anual até a última parcela)</h3>
      <table>
        <thead><tr><th>Mês</th><th>Amortização</th><th>Juros</th><th>Correção</th><th>Seguros (MIP+DFI)</th><th>Tarifa Adm.</th><th>Prestação Total</th><th>Saldo Devedor</th></tr></thead>
        <tbody>
          ${pdfRows.map(r => `<tr>
            <td>${r.n}</td><td>${currency(r.amort)}</td><td>${currency(r.interest)}</td><td>${currency(r.correction)}</td>
            <td>${currency(r.insurance)}</td><td>${currency(r.admin_fee)}</td><td><b>${currency(r.total)}</b></td><td>${currency(r.balance)}</td>
          </tr>`).join('')}
        </tbody>
      </table>

      <div class="foot">
        <b>Aviso obrigatório:</b> ${esc(MANDATORY_DISCLAIMER)}<br>
        Total de juros na projeção: ${currency(proj.totalInterest)} · Total de correção: ${currency(proj.totalCorrection)} · Total seguros: ${currency(proj.totalInsurance)} · Total tarifas adm.: ${currency(proj.totalAdminFee)}.
      </div>
      <div class="no-print" style="margin-top:14px;text-align:right">
        <button onclick="window.print()" style="padding:8px 16px;background:#0f172a;color:#fff;border:0;border-radius:6px;cursor:pointer;font-weight:700">🖨️ Imprimir / Salvar PDF</button>
      </div>
    </body></html>`);
    w.document.close();
  }

  // Converte cenário do banco para estrutura da Folha de Proposta Comercial do CalcuLar
  function openInCommercialProposal(scenario, proj, indexAssumptionPct) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || typeof B.openCommercialProposalWithScenario !== 'function') {
      B?.toast('Folha de Proposta Comercial indisponível.');
      return;
    }
    const simPayload = {
      product: 'imovel',
      property_subtype: scenario.property_subtype || 'Imóvel residencial',
      method: `${scenario.bank_short_name} · ${scenario.modality_name} (${scenario.system})`,
      property: scenario.property_value,
      entry: scenario.entry_amount,
      financed_amount: scenario.financed_amount,
      term: scenario.term_months,
      annual_rate_pct: scenario.effective_annual_rate_pct || 0,
      index_name: scenario.index_name === 'NONE' || scenario.index_name === 'FIXED' ? 'none' : scenario.index_name,
      index_rate_pct: Number(indexAssumptionPct || 0),
      first_payment: proj.first.total,
      last_payment: proj.last.total,
      total_interest: proj.totalInterest,
      total_correction: proj.totalCorrection,
      total_payments: proj.totalPayments,
      total_balloons: 0,
      keys_amount: 0,
      development_id: scenario.development_id || null,
      unit_id: scenario.unit_id || null,
      customer_id: scenario.customer_id || null,
      client_label: scenario.client_label || '',
      bank_scenario_meta: {
        bank_name: scenario.bank_name,
        modality_name: scenario.modality_name,
        system: scenario.system,
        rule_version: scenario.rule_version,
        rule_last_verified_at: scenario.rule_last_verified_at,
        index_fetched_at: scenario.index_fetched_at,
        cet_estimated_annual_pct: proj.cetAnnualPct,
        fgts_used: scenario.fgts_used,
        monthly_admin_fee: scenario.monthly_admin_fee,
        appraisal_fee: scenario.appraisal_fee,
        disclaimer: MANDATORY_DISCLAIMER
      }
    };
    B.openCommercialProposalWithScenario(simPayload);
  }

  // Persiste cenário imutável no banco (mortgage_simulation_scenarios + vínculo em simulations)
  async function saveScenarioToDatabase(scenario, proj, indexAssumptionPct) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const summarySnapshot = {
      ...scenario,
      schedule: undefined,
      saved_index_assumption_pct: Number(indexAssumptionPct || 0),
      saved_first_payment: proj.first.total,
      saved_last_payment: proj.last.total,
      saved_total_interest: proj.totalInterest,
      saved_total_payments: proj.totalPayments,
      saved_cet_annual_pct: proj.cetAnnualPct
    };

    // Colunas exatamente alinhadas à tabela public.mortgage_simulation_scenarios (202612100001)
    const snap = {
      organization_id: ctx.org.id,
      created_by: ctx.user.id,
      customer_id: scenario.customer_id || null,
      development_id: scenario.development_id || null,
      unit_id: scenario.unit_id || null,
      bank_id: scenario.bank_id,
      modality_id: scenario.modality_id,
      rule_version_id: scenario.rule_version_id,
      amortization_system: scenario.system,
      property_profile: scenario.property_profile || 'novo',
      relationship_tier: scenario.relationship_tier || 'balcao',
      property_value: scenario.property_value,
      entry_amount: scenario.entry_amount,
      fgts_amount: scenario.fgts_used || 0,
      financed_amount: scenario.financed_amount,
      term_months: scenario.term_months,
      nominal_rate_pct: scenario.nominal_annual_rate_pct ?? 0,
      effective_rate_pct: scenario.effective_annual_rate_pct ?? 0,
      cet_estimated_pct: proj.cetAnnualPct,
      index_name: scenario.index_name || 'NONE',
      index_annual_rate_pct: Number(indexAssumptionPct || 0),
      first_installment: proj.first.total,
      last_installment: proj.last.total,
      total_interest: proj.totalInterest,
      total_paid: proj.totalPayments,
      eligible: Boolean(scenario.eligible),
      ineligibility_reason: scenario.issues.length ? scenario.issues.join(' | ') : null,
      gross_family_income: scenario.family_income ?? null,
      proponents_birth_dates: (scenario.proponents || []).map(p => p.birthDate).filter(Boolean),
      // Snapshot imutável das regras vigentes na data da simulação (nunca muda se admin publicar v2 depois)
      rule_snapshot_json: {
        client_label: scenario.client_label || `${scenario.bank_short_name} · ${scenario.system}`,
        property_subtype: scenario.property_subtype || null,
        oldest_age_months: scenario.oldest_age_months ?? null,
        bank_name: scenario.bank_name,
        bank_short_name: scenario.bank_short_name,
        bank_color: scenario.bank_color,
        modality_name: scenario.modality_name,
        funding_regime: scenario.funding_regime,
        rule_version: scenario.rule_version,
        rule_valid_from: scenario.rule_valid_from,
        rule_last_verified_at: scenario.rule_last_verified_at,
        agreement_name: scenario.agreement_name,
        monthly_admin_fee: scenario.monthly_admin_fee,
        appraisal_fee: scenario.appraisal_fee,
        mip_monthly_pct: scenario.mip_monthly_pct,
        dfi_monthly_pct: scenario.dfi_monthly_pct,
        max_ltv_pct: scenario.max_ltv_pct,
        scenario_summary: summarySnapshot
      },
      indices_snapshot_json: {
        index_name: scenario.index_name,
        index_assumed_annual_pct: Number(indexAssumptionPct || 0),
        index_reference_date: scenario.index_reference_date || null,
        index_fetched_at: scenario.index_fetched_at || null
      }
    };

    await B.rest('mortgage_simulation_scenarios?select=*', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(snap)
    });

    // Também registra em simulations para aparecer em Propostas e Histórico do Cliente/CRM
    try {
      await B.rest('simulations?select=*', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          organization_id: ctx.org.id,
          created_by: ctx.user.id,
          client_label: `${scenario.client_label || 'Cliente'} · ${scenario.bank_short_name} ${scenario.system}`,
          product_type: 'imovel',
          property_subtype: scenario.property_subtype || null,
          method_code: scenario.system,
          property_value: scenario.property_value,
          entry_amount: scenario.entry_amount,
          financed_amount: scenario.financed_amount,
          term_months: scenario.term_months,
          annual_rate_pct: scenario.effective_annual_rate_pct || 0,
          index_name: scenario.index_name === 'NONE' || scenario.index_name === 'FIXED' ? 'none' : scenario.index_name,
          index_rate_pct: Number(indexAssumptionPct || 0),
          first_payment: proj.first.total,
          last_payment: proj.last.total,
          total_interest: proj.totalInterest,
          total_correction: proj.totalCorrection,
          total_payments: proj.totalPayments,
          development_id: scenario.development_id || null,
          unit_id: scenario.unit_id || null,
          customer_id: scenario.customer_id || null,
          calculation: { source: 'mortgage_auto_sim', bank_name: scenario.bank_name, modality_name: scenario.modality_name, rule_version: scenario.rule_version, cet_estimated_annual_pct: proj.cetAnnualPct }
        })
      });
    } catch {}

    await B.refreshView();
    B.toast(`Cenário ${scenario.bank_short_name} (${scenario.system}) salvo e vinculado com regras v${scenario.rule_version}!`);
  }

  // Modal de Projeção Completa do Cenário
  function openScenarioDetailModal(scenario) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const M = window.__CALCULAR_MORTGAGE_AUTO__;
    if (!B || !M || !scenario) return;
    const { esc, currency } = B;

    const isIndexed = ['TR', 'IPCA', 'POUPANCA'].includes(String(scenario.index_name || '').toUpperCase());
    const baseIdx = Number(scenario.index_annual_pct || 0);
    const presets = isIndexed
      ? {
          otimista: { label: 'Otimista', rate: round2(Math.max(0, baseIdx * 0.6)) },
          base: { label: `Base (Cache ${scenario.index_name})`, rate: round2(baseIdx) },
          conservador: { label: 'Conservador', rate: round2(baseIdx * 1.5 + (scenario.index_name === 'IPCA' ? 1.5 : 0.8)) }
        }
      : { base: { label: 'Taxa Fixa', rate: 0 } };

    let currentPreset = 'base';
    let currentIndexPct = isIndexed ? presets.base.rate : 0;
    let currentPage = 1;
    let showAllRows = false;
    const pageSize = 24;

    const calcProjection = (idxPct) => {
      const res = M.buildScenarioSchedule({
        amount: scenario.financed_amount,
        term: scenario.term_months,
        monthlyRate: scenario.monthly_rate,
        method: scenario.system,
        indexAnnualPct: idxPct,
        correctionMonths: 12,
        propertyValue: scenario.property_value,
        mipMonthlyPct: scenario.mip_monthly_pct,
        dfiMonthlyPct: scenario.dfi_monthly_pct,
        adminFeeMonthly: scenario.monthly_admin_fee
      });
      const upfront = (scenario.appraisal_fee || 0) + (scenario.initial_other_fees || 0);
      const cetAnnualPct = M.computeEstimatedCetAnnualPct(Math.max(1, scenario.financed_amount - upfront), res.rows.map(r => r.total));
      return { ...res, cetAnnualPct: cetAnnualPct !== null ? round2(cetAnnualPct) : null };
    };

    const baseContractual = calcProjection(0);

    B.openModal(
      `📊 Projeção Completa — ${scenario.bank_short_name} (${scenario.system})`,
      `${scenario.modality_name} · ${scenario.funding_regime} · Regra v${scenario.rule_version} (conferida em ${fmtBrDate(scenario.rule_last_verified_at)})`,
      `<div id="mortgageDetailModalHost"></div>`,
      async () => {},
      { wide: true }
    );
    const confirmBtn = document.getElementById('modalConfirm');
    if (confirmBtn) confirmBtn.textContent = 'Fechar';

    const renderBody = () => {
      const host = document.getElementById('mortgageDetailModalHost');
      if (!host) return;
      const proj = calcProjection(currentIndexPct);
      const totalPages = Math.max(1, Math.ceil(proj.rows.length / pageSize));
      if (currentPage > totalPages) currentPage = totalPages;
      const visibleRows = showAllRows
        ? proj.rows
        : proj.rows.slice((currentPage - 1) * pageSize, currentPage * pageSize);

      const presetLabel = presets[currentPreset]?.label || `Personalizado (${fmtPct(currentIndexPct)})`;

      const chartPayment = buildLineSvgChart({
        title: 'Evolução da Parcela Mensal (R$)',
        series: isIndexed && currentIndexPct > 0
          ? [
              { label: 'Sem correção (base)', values: baseContractual.rows.map(r => r.total), color: '#94a3b8', dashed: true, width: 1.6 },
              { label: `Com ${scenario.index_name} (${fmtPct(currentIndexPct)} a.a.)`, values: proj.rows.map(r => r.total), color: scenario.bank_color || '#1468d4' }
            ]
          : [{ label: 'Prestação Mensal', values: proj.rows.map(r => r.total), color: scenario.bank_color || '#1468d4' }],
        xMaxLabel: `Mês ${scenario.term_months}`,
        currencyFn: currency
      });

      const chartBalance = buildLineSvgChart({
        title: 'Evolução do Saldo Devedor (R$)',
        series: [{ label: 'Saldo Devedor', values: proj.rows.map(r => r.balance), color: '#0f766e' }],
        xMaxLabel: `Mês ${scenario.term_months}`,
        currencyFn: currency
      });

      const totalPaidWithEntry = round2(scenario.entry_amount + proj.totalPayments + (scenario.appraisal_fee || 0) + (scenario.initial_other_fees || 0));

      host.innerHTML = `
        <div style="background:#fffbeb;border:1px solid #fcd34d;color:#92400e;border-radius:8px;padding:8px 12px;font-size:11.5px;margin-bottom:12px">
          ⚠️ <b>${esc(MANDATORY_DISCLAIMER)}</b>
          <span class="mini" style="margin-left:6px;color:#78350f">
            (Taxas: ${fmtBrDate(scenario.rule_last_verified_at)} · Índices: ${scenario.index_fetched_at ? new Date(scenario.index_fetched_at).toLocaleDateString('pt-BR') : '—'})
          </span>
        </div>

        <!-- Barra de Ações -->
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
          <button type="button" class="btn small primary" id="btnDetSaveScenario">💾 Salvar no Cliente / Lead</button>
          <button type="button" class="btn small" id="btnDetOpenProposal" style="background:#0f172a;color:#fff;border-color:#0f172a">📄 Incluir na Folha de Proposta Comercial</button>
          <button type="button" class="btn small" id="btnDetPrintPdf">🖨️ Imprimir / Exportar PDF</button>
          <button type="button" class="btn small" id="btnDetExportCsv">⬇️ Exportar Tabela CSV</button>
        </div>

        <!-- Resumo Financeiro -->
        <div class="crm-kpis" style="margin-bottom:12px">
          <div class="crm-kpi"><span>Imóvel / Entrada</span><strong>${currency(scenario.property_value)}</strong><small>Entrada: ${currency(scenario.entry_amount)}${scenario.fgts_used > 0 ? ` (FGTS: ${currency(scenario.fgts_used)})` : ''}</small></div>
          <div class="crm-kpi"><span>Financiado / Prazo</span><strong>${currency(scenario.financed_amount)}</strong><small>${scenario.term_months} meses · Cota ${scenario.max_ltv_pct}%</small></div>
          <div class="crm-kpi"><span>Taxa / CET Estimado</span><strong>${fmtPct(scenario.effective_annual_rate_pct)} a.a.</strong><small>Nom.: ${fmtPct(scenario.nominal_annual_rate_pct)} · CET est.: ${proj.cetAnnualPct !== null ? fmtPct(proj.cetAnnualPct) : '—'}</small></div>
          <div class="crm-kpi"><span>1ª / Última Parcela</span><strong>${currency(proj.first.total)}</strong><small>Última est.: ${currency(proj.last.total)}</small></div>
          <div class="crm-kpi"><span>Total de Juros</span><strong>${currency(proj.totalInterest)}</strong><small>Correção est.: ${currency(proj.totalCorrection)}</small></div>
          <div class="crm-kpi"><span>Seguros + Tarifas</span><strong>${currency(round2(proj.totalInsurance + proj.totalAdminFee + (scenario.appraisal_fee || 0)))}</strong><small>Adm: ${currency(scenario.monthly_admin_fee)}/mês · Aval.: ${scenario.appraisal_fee !== null ? currency(scenario.appraisal_fee) : 'Pendente'}</small></div>
          <div class="crm-kpi"><span>Total Pago (c/ entrada)</span><strong>${currency(totalPaidWithEntry)}</strong><small>Parcelas: ${currency(proj.totalPayments)}</small></div>
        </div>

        <!-- Premissas editáveis de TR / IPCA -->
        ${isIndexed ? `
          <div style="background:#f0f9ff;border:1px solid #bae6fd;border-radius:10px;padding:10px 12px;margin-bottom:12px">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
              <div>
                <strong style="font-size:12.5px;color:#0369a1">📈 Projeção com correção por ${esc(scenario.index_name)} (premissas editáveis)</strong>
                <div class="mini" style="color:#0c4a6e">A parcela futura com correção por ${esc(scenario.index_name)} é uma <b>estimativa</b> sujeita à variação oficial do índice.</div>
              </div>
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                <button type="button" class="btn small ${currentPreset === 'otimista' ? 'primary' : ''}" data-idx-preset="otimista">🟢 Otimista (${fmtPct(presets.otimista.rate)})</button>
                <button type="button" class="btn small ${currentPreset === 'base' ? 'primary' : ''}" data-idx-preset="base">🔵 Base (${fmtPct(presets.base.rate)})</button>
                <button type="button" class="btn small ${currentPreset === 'conservador' ? 'primary' : ''}" data-idx-preset="conservador">🟠 Conservador (${fmtPct(presets.conservador.rate)})</button>
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:700">
                  Manual (% a.a.):
                  <input id="detCustomIdxRate" type="number" step="0.05" min="0" max="30" value="${Number(currentIndexPct).toFixed(2)}" style="width:74px;height:30px;padding:2px 6px">
                </label>
              </div>
            </div>
          </div>
        ` : ''}

        <!-- Gráficos SVG -->
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px;margin-bottom:14px">
          ${chartPayment}
          ${chartBalance}
        </div>

        <!-- Tabela Mês a Mês Paginada -->
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:6px">
          <strong style="font-size:13px">📅 Tabela Mês a Mês (${proj.rows.length} parcelas)</strong>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            ${!showAllRows ? `
              <button type="button" class="btn small" id="btnDetPrevPage" ${currentPage <= 1 ? 'disabled' : ''}>◀ Anterior</button>
              <span class="mini">Página <b>${currentPage}</b> de <b>${totalPages}</b> (meses ${(currentPage - 1) * pageSize + 1}–${Math.min(currentPage * pageSize, proj.rows.length)})</span>
              <button type="button" class="btn small" id="btnDetNextPage" ${currentPage >= totalPages ? 'disabled' : ''}>Próxima ▶</button>
            ` : `<span class="mini">Exibindo todas as ${proj.rows.length} parcelas</span>`}
            <button type="button" class="btn small" id="btnDetToggleAll">${showAllRows ? 'Paginar (24/pág)' : 'Ver todas'}</button>
          </div>
        </div>

        <div class="tablewrap" style="max-height:340px;overflow-y:auto">
          <table class="table">
            <thead>
              <tr>
                <th>Mês</th>
                <th>Amortização</th>
                <th>Juros</th>
                <th>Correção</th>
                <th>Seguros (MIP+DFI)</th>
                <th>Tarifa Adm.</th>
                <th>Prestação Total</th>
                <th>Saldo Devedor</th>
              </tr>
            </thead>
            <tbody>
              ${visibleRows.map(r => `<tr>
                <td><b>${r.n}</b></td>
                <td>${currency(r.amort)}</td>
                <td>${currency(r.interest)}</td>
                <td>${currency(r.correction)}</td>
                <td>${currency(r.insurance)}</td>
                <td>${currency(r.admin_fee)}</td>
                <td><b>${currency(r.total)}</b></td>
                <td>${currency(r.balance)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
      `;

      // Bindings do modal
      host.querySelectorAll('[data-idx-preset]').forEach(btn => {
        btn.onclick = () => {
          currentPreset = btn.dataset.idxPreset;
          currentIndexPct = presets[currentPreset].rate;
          renderBody();
        };
      });
      const customIdx = document.getElementById('detCustomIdxRate');
      if (customIdx) {
        customIdx.onchange = () => {
          currentPreset = 'custom';
          currentIndexPct = Math.max(0, Number(customIdx.value) || 0);
          renderBody();
        };
      }
      const prevBtn = document.getElementById('btnDetPrevPage');
      if (prevBtn) prevBtn.onclick = () => { if (currentPage > 1) { currentPage--; renderBody(); } };
      const nextBtn = document.getElementById('btnDetNextPage');
      if (nextBtn) nextBtn.onclick = () => { if (currentPage < totalPages) { currentPage++; renderBody(); } };
      const toggleBtn = document.getElementById('btnDetToggleAll');
      if (toggleBtn) toggleBtn.onclick = () => { showAllRows = !showAllRows; renderBody(); };

      document.getElementById('btnDetExportCsv').onclick = () => exportScheduleCsv(scenario, proj.rows, currentIndexPct);
      document.getElementById('btnDetPrintPdf').onclick = () => printScenarioPdf(scenario, proj, currentIndexPct, presetLabel);
      document.getElementById('btnDetOpenProposal').onclick = () => openInCommercialProposal(scenario, proj, currentIndexPct);
      document.getElementById('btnDetSaveScenario').onclick = async () => {
        try {
          await saveScenarioToDatabase(scenario, proj, currentIndexPct);
        } catch (e) {
          B.toast('Erro ao salvar cenário: ' + e.message);
        }
      };
    };

    renderBody();
  }

  // Modal de Comparação Lado a Lado (até 3 cenários)
  function openScenarioComparisonModal(scenarios) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !Array.isArray(scenarios) || scenarios.length < 2) return;
    const { esc, currency } = B;
    const list = scenarios.slice(0, 3);

    const minFirst = Math.min(...list.map(s => s.first_payment));
    const minEntry = Math.min(...list.map(s => s.entry_amount));
    const minRate = Math.min(...list.map(s => s.effective_annual_rate_pct ?? 999));
    const minTotal = Math.min(...list.map(s => s.total_cost ?? 9e12));

    const winStyle = (cond) => cond ? 'background:#dcfce7;color:#166534;font-weight:800' : '';

    const html = `
      <div style="background:#fffbeb;border:1px solid #fcd34d;color:#92400e;border-radius:8px;padding:8px 12px;font-size:11.5px;margin-bottom:12px">
        ⚠️ <b>${esc(MANDATORY_DISCLAIMER)}</b>
      </div>
      <div class="tablewrap">
        <table class="table">
          <thead>
            <tr>
              <th>Critério</th>
              ${list.map(s => `<th style="border-top:4px solid ${esc(s.bank_color)}">${esc(s.bank_short_name)} · ${esc(s.system)}<br><span class="mini">${esc(s.modality_name)}</span></th>`).join('')}
            </tr>
          </thead>
          <tbody>
            <tr><td><b>Enquadramento</b></td>${list.map(s => `<td><span class="crm-pill ${s.eligible ? 'ok' : 'warn'}">${s.eligible ? '✔ Elegível' : '✕ Fora'}</span></td>`).join('')}</tr>
            <tr><td><b>Índice / Regime</b></td>${list.map(s => `<td>${esc(s.index_name)} · ${esc(s.funding_regime)} · <code>v${s.rule_version}</code></td>`).join('')}</tr>
            <tr><td><b>Entrada (+FGTS)</b></td>${list.map(s => `<td style="${winStyle(Math.abs(s.entry_amount - minEntry) < 0.02)}">${currency(s.entry_amount)}${s.fgts_used > 0 ? `<br><span class="mini">FGTS: ${currency(s.fgts_used)}</span>` : ''}</td>`).join('')}</tr>
            <tr><td><b>Valor Financiado</b></td>${list.map(s => `<td>${currency(s.financed_amount)} <span class="mini">(${s.max_ltv_pct}%)</span></td>`).join('')}</tr>
            <tr><td><b>Prazo</b></td>${list.map(s => `<td>${s.term_months} meses</td>`).join('')}</tr>
            <tr><td><b>Taxa Efetiva / Nominal a.a.</b></td>${list.map(s => `<td style="${winStyle(Math.abs((s.effective_annual_rate_pct ?? 999) - minRate) < 0.005)}">${fmtPct(s.effective_annual_rate_pct)} / ${fmtPct(s.nominal_annual_rate_pct)}</td>`).join('')}</tr>
            <tr><td><b>CET Estimado a.a.</b></td>${list.map(s => `<td>${s.cet_estimated_annual_pct !== null ? fmtPct(s.cet_estimated_annual_pct) : '—'}</td>`).join('')}</tr>
            <tr><td><b>1ª Parcela Mensal</b></td>${list.map(s => `<td style="${winStyle(Math.abs(s.first_payment - minFirst) < 0.02)}">${currency(s.first_payment)}</td>`).join('')}</tr>
            <tr><td><b>Última Parcela</b></td>${list.map(s => `<td>${currency(s.last_payment)}</td>`).join('')}</tr>
            <tr><td><b>Seguros (1º mês) + Tarifa Adm.</b></td>${list.map(s => `<td>${currency(s.first_insurance)} + ${currency(s.monthly_admin_fee)}</td>`).join('')}</tr>
            <tr><td><b>Tarifa de Avaliação</b></td>${list.map(s => `<td>${s.appraisal_fee !== null ? currency(s.appraisal_fee) : 'Pendente'}</td>`).join('')}</tr>
            <tr><td><b>Total de Juros</b></td>${list.map(s => `<td>${currency(s.total_interest)}</td>`).join('')}</tr>
            <tr><td><b>Custo Total Estimado</b></td>${list.map(s => `<td style="${winStyle(Math.abs((s.total_cost ?? 9e12) - minTotal) < 0.02)}">${s.total_cost !== null ? currency(s.total_cost) : '—'}</td>`).join('')}</tr>
            <tr><td><b>Comprometimento Renda</b></td>${list.map(s => `<td>${s.commitment_pct_used.toFixed(1)}% / ${s.max_income_commitment_pct}%</td>`).join('')}</tr>
            <tr>
              <td><b>Ações</b></td>
              ${list.map((s, idx) => `<td><div style="display:flex;flex-direction:column;gap:5px">
                <button type="button" class="btn small primary" data-cmp-open="${idx}">📊 Projeção</button>
                <button type="button" class="btn small" data-cmp-prop="${idx}">📄 Proposta</button>
              </div></td>`).join('')}
            </tr>
          </tbody>
        </table>
      </div>
    `;

    B.openModal(`⚖️ Comparação Lado a Lado (${list.length} cenários)`, 'Células em verde indicam o melhor valor em cada critério.', html, async () => {}, { wide: true });
    document.getElementById('modalConfirm').textContent = 'Fechar';

    document.querySelectorAll('[data-cmp-open]').forEach(btn => {
      btn.onclick = () => openScenarioDetailModal(list[Number(btn.dataset.cmpOpen)]);
    });
    document.querySelectorAll('[data-cmp-prop]').forEach(btn => {
      btn.onclick = () => {
        const s = list[Number(btn.dataset.cmpProp)];
        openInCommercialProposal(s, {
          first: { total: s.first_payment },
          last: { total: s.last_payment },
          totalInterest: s.total_interest,
          totalCorrection: 0,
          totalPayments: s.total_payments,
          cetAnnualPct: s.cet_estimated_annual_pct
        }, 0);
      };
    });
  }

  // Modal de Cenários Salvos (preservando snapshot da regra da data da simulação)
  function openSavedScenariosModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    const ctx = B.getContext();
    const { esc, currency } = B;
    const list = [...(ctx.mortgageScenarios || [])].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const custMap = new Map((ctx.customers || []).map(c => [String(c.id), c.name]));
    const devMap = new Map((ctx.deals || []).map(d => [String(d.id), d.name]));

    const html = list.length ? `
      <div class="tablewrap">
        <table class="table">
          <thead><tr><th>Data</th><th>Cliente / Empreendimento</th><th>Banco / Modalidade</th><th>Financiado / Prazo</th><th>1ª Parcela / Taxa</th><th>Regra na Data</th><th>Ações</th></tr></thead>
          <tbody>
            ${list.map((row, idx) => {
              const snap = row.rule_snapshot_json || {};
              const entryVal = row.entry_amount ?? row.down_payment ?? 0;
              const firstVal = row.first_installment ?? row.first_payment ?? 0;
              const effRate = row.effective_rate_pct ?? row.effective_annual_rate_pct ?? null;
              const cetRate = row.cet_estimated_pct ?? row.cet_estimated_annual_pct ?? null;
              const clientName = custMap.get(String(row.customer_id)) || row.client_label || snap.client_label || 'Cliente';
              return `<tr>
                <td class="mini">${row.created_at ? new Date(row.created_at).toLocaleDateString('pt-BR') : '—'}</td>
                <td><b>${esc(clientName)}</b><br><span class="mini">${esc(devMap.get(String(row.development_id)) || 'Imóvel avulso')}</span></td>
                <td><b>${esc(snap.bank_short_name || 'Banco')} · ${esc(row.amortization_system)}</b><br><span class="mini">${esc(snap.modality_name || '')}</span></td>
                <td>${currency(row.financed_amount)}<br><span class="mini">${row.term_months}m · Entr. ${currency(entryVal)}</span></td>
                <td><b>${currency(firstVal)}</b><br><span class="mini">${fmtPct(effRate)} · CET ${fmtPct(cetRate)}</span></td>
                <td><code>v${snap.rule_version || 1}</code><br><span class="mini">Conf.: ${fmtBrDate(snap.rule_last_verified_at)}</span></td>
                <td><div style="display:flex;gap:5px;flex-wrap:wrap">
                  <button type="button" class="btn small primary" data-saved-open="${idx}">Abrir</button>
                  <button type="button" class="btn small danger" data-saved-del="${esc(row.id)}">Excluir</button>
                </div></td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    ` : '<div class="empty">Nenhum cenário de financiamento bancário salvo ainda. Simule e clique em "Salvar no Cliente / Lead".</div>';

    B.openModal('📂 Cenários de Financiamento Salvos', 'Cada simulação salva preserva a versão exata da regra e dos índices vigentes na data em que foi criada.', html, async () => {}, { wide: true });
    document.getElementById('modalConfirm').textContent = 'Fechar';

    document.querySelectorAll('[data-saved-open]').forEach(btn => {
      btn.onclick = () => {
        const row = list[Number(btn.dataset.savedOpen)];
        const summary = row?.rule_snapshot_json?.scenario_summary || row?.scenario_summary_json;
        if (summary) openScenarioDetailModal(summary);
      };
    });
    document.querySelectorAll('[data-saved-del]').forEach(btn => {
      btn.onclick = async () => {
        if (!confirm('Excluir este cenário salvo?')) return;
        await B.rest(`mortgage_simulation_scenarios?id=eq.${encodeURIComponent(btn.dataset.savedDel)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'DELETE' });
        await B.refreshView();
        B.toast('Cenário removido.');
        openSavedScenariosModal();
      };
    });
  }

  window.__CALCULAR_MORTGAGE_PROJECTION__ = {
    MANDATORY_DISCLAIMER,
    buildLineSvgChart,
    exportScheduleCsv,
    printScenarioPdf,
    openInCommercialProposal,
    saveScenarioToDatabase,
    openScenarioDetailModal,
    openScenarioComparisonModal,
    openSavedScenariosModal
  };
})();
