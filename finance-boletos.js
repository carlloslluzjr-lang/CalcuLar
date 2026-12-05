// ============================================================================
// CalcuLar — Módulo Financeiro Fase 3:
// Contas a Receber de Contratos, Boletos (API Adaptador + Pix Híbrido + CNAB),
// Webhooks Idempotentes, Reajuste por Índice (INCC/IPCA/IGP-M) e Conciliação OFX
// ============================================================================
(function () {
  'use strict';

  const PROVIDER_LABELS = {
    sandbox_sim: 'Sandbox Simulado (Testes sem boleto real)',
    bb: 'Banco do Brasil · API Cobranças v2 (Pix Híbrido)',
    inter: 'Banco Inter · API Cobrança v3 (mTLS + Pix)',
    itau: 'Itaú · Bolecode / Cobrança v2 (mTLS)',
    asaas: 'Asaas · API Cobranças v3 (Boleto + Pix)',
    cnab240: 'CNAB 240 FEBRABAN (Remessa / Retorno)',
    cnab400: 'CNAB 400 (Remessa / Retorno)'
  };

  const BOLETO_STATUS_META = {
    emitido: { label: 'Emitido', cls: 'blue' },
    registrado: { label: 'Registrado', cls: 'blue' },
    pago: { label: 'Pago', cls: '' },
    vencido: { label: 'Vencido', cls: 'red' },
    baixado: { label: 'Baixado', cls: 'gray' },
    cancelado: { label: 'Cancelado', cls: 'gray' },
    rejeitado: { label: 'Rejeitado', cls: 'red' }
  };

  function roundM(n) {
    const v = Number(n) || 0;
    const sign = v < 0 ? -1 : 1;
    return (sign * Math.floor(Math.abs(v) * 100 + 0.5 + 1e-9)) / 100;
  }

  function addMonthsIso(baseIso, months) {
    const base = new Date(String(baseIso) + 'T12:00:00Z');
    const y = base.getUTCFullYear();
    const m = base.getUTCMonth() + months;
    const day = base.getUTCDate();
    const ty = y + Math.floor(m / 12);
    const tm = ((m % 12) + 12) % 12;
    const maxDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    return new Date(Date.UTC(ty, tm, Math.min(day, maxDay))).toISOString().slice(0, 10);
  }

  // --------------------------------------------------------------------------
  // 1. FUNÇÕES PURAS AUDITÁVEIS (CONTRATO -> PARCELAS, REAJUSTE, CNAB, OFX)
  // --------------------------------------------------------------------------
  function applyIndexFormula(amount, ratePct) {
    return roundM((Number(amount) || 0) * (1 + (Number(ratePct) || 0) / 100));
  }

  function buildContractSchedule(contract, sim, firstDueDate, maxInstallments = 24) {
    const items = [];
    const cap = Math.max(1, Math.min(240, parseInt(maxInstallments, 10) || 24));
    const baseDate = firstDueDate || new Date().toISOString().slice(0, 10);
    const entryAmt = roundM(sim?.entry_amount || contract?.variables_snapshot?.entrada || 0);
    const termMonths = Math.max(1, parseInt(sim?.term_months || 12, 10));
    const idxName = sim?.index_name && sim.index_name !== 'none' ? sim.index_name : 'IPCA';
    const unitLabel = contract?.title || 'Contrato';

    if (entryAmt > 0) {
      items.push({
        origin: 'contrato_entrada',
        description: `Entrada — ${unitLabel}`,
        due_date: baseDate,
        competence_date: baseDate.slice(0, 7) + '-01',
        amount_original: entryAmt,
        installment_number: 1,
        installment_total: 1,
        index_name: 'none'
      });
    }

    const rows = Array.isArray(sim?.calculation?.rows) ? sim.calculation.rows : [];
    const generateCount = Math.min(termMonths, cap);
    const fallbackParcel = roundM(sim?.first_payment || ((Number(sim?.financed_amount || 0)) / termMonths) || 1000);

    for (let i = 1; i <= generateCount; i++) {
      const row = rows[i - 1];
      const valParcel = roundM(row?.payment ?? row?.parcela ?? fallbackParcel);
      const due = addMonthsIso(baseDate, entryAmt > 0 ? i : (i - 1));
      items.push({
        origin: 'contrato_parcela',
        description: `Parcela ${String(i).padStart(2, '0')}/${termMonths} — ${unitLabel}`,
        due_date: due,
        competence_date: due.slice(0, 7) + '-01',
        amount_original: valParcel > 0 ? valParcel : fallbackParcel,
        installment_number: i,
        installment_total: termMonths,
        index_name: idxName
      });
    }

    // Intermediárias / balões se presentes no snapshot da simulação
    const balloons = Array.isArray(sim?.calculation?.balloons) ? sim.calculation.balloons : [];
    balloons.forEach((b, idx) => {
      const bAmt = roundM(b.amount || b.value || 0);
      const bMonth = parseInt(b.month || (idx + 1) * 12, 10);
      if (bAmt > 0 && bMonth <= cap) {
        const due = addMonthsIso(baseDate, bMonth);
        items.push({
          origin: 'contrato_intermediaria',
          description: `Intermediária ${idx + 1}/${balloons.length} — ${unitLabel}`,
          due_date: due,
          competence_date: due.slice(0, 7) + '-01',
          amount_original: bAmt,
          installment_number: idx + 1,
          installment_total: balloons.length,
          index_name: idxName
        });
      }
    });

    return items;
  }

  // Gerador CNAB 240 FEBRABAN (linhas exatas de 240 caracteres)
  function padL(v, len, ch = '0') { return String(v ?? '').replace(/\D/g, '').padStart(len, ch).slice(-len); }
  function padR(v, len, ch = ' ') {
    return String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 .\-/]/g, ' ').padEnd(len, ch).slice(0, len);
  }
  function isoToDDMMAAAA(iso) {
    const [y, m, d] = String(iso || '2026-01-01').slice(0, 10).split('-');
    return `${d}${m}${y}`;
  }

  function generateCnab240Remessa({ org, bankAccount, integration, boletos, seq = 1 }) {
    const bankCode = padL(bankAccount?.bank_code || '001', 3);
    const cnpj = padL(bankAccount?.owner_document || org?.cnpj || '00000000000000', 14);
    const companyName = padR(bankAccount?.owner_legal_name || org?.legal_name || org?.name || 'EMPRESA', 30);
    const bankName = padR(bankAccount?.bank_name || 'BANCO', 30);
    const agency = padL(bankAccount?.branch_number || '0001', 5);
    const account = padL(bankAccount?.account_number || '000001', 12);
    const accDig = padR(bankAccount?.account_digit || '0', 1);
    const conv = padR(integration?.convenio || '000000', 20);
    const today = isoToDDMMAAAA(new Date().toISOString().slice(0, 10));
    const lines = [];

    // 0 - Header de Arquivo (240 chars)
    lines.push((
      bankCode + '0000' + '0' + ' '.repeat(9) + '2' + cnpj + conv + agency + ' ' + account + accDig + ' ' +
      companyName + bankName + ' '.repeat(10) + '1' + today + '120000' + padL(seq, 6) + '103' + '01600' + ' '.repeat(69)
    ).slice(0, 240).padEnd(240, ' '));

    // 1 - Header de Lote (240 chars)
    lines.push((
      bankCode + '0001' + '1' + 'R' + '01' + '  ' + '060' + ' ' + '2' + padL(cnpj, 15) + conv + agency + ' ' + account + accDig + ' ' +
      companyName + ' '.repeat(80) + padL(seq, 8) + today + '00000000' + ' '.repeat(33)
    ).slice(0, 240).padEnd(240, ' '));

    let segSeq = 0;
    let totalAmount = 0;
    for (const b of boletos) {
      totalAmount = roundM(totalAmount + Number(b.amount || 0));
      const amtCents = padL(Math.round(Number(b.amount || 0) * 100), 15);
      const nn = padL(b.nosso_numero || '1', 20);
      const docNum = padR(b.seu_numero || b.nosso_numero, 15);
      const due = isoToDDMMAAAA(b.due_date);

      // 3P - Segmento P (240 chars)
      segSeq++;
      lines.push((
        bankCode + '0001' + '3' + padL(segSeq, 5) + 'P' + ' ' + '01' + agency + ' ' + account + accDig + ' ' +
        nn + '1' + '1' + '1' + '2' + '2' + docNum + due + amtCents + '00000' + ' ' + '02' + 'N' + today +
        '2' + due + padL(Math.round(Number(b.interest_month_pct || 0) * 100), 15) + '0' + '00000000' + '0'.repeat(15) +
        '0'.repeat(15) + '0'.repeat(15) + padR(b.id, 25) + '3' + '00' + '1' + '030' + '09' + '0000000000' + ' '
      ).slice(0, 240).padEnd(240, ' '));

      // 3Q - Segmento Q (Pagador, 240 chars)
      segSeq++;
      const payerDoc = padL(b.payer_document || '00000000000', 15);
      const payerTipo = String(b.payer_document || '').replace(/\D/g, '').length > 11 ? '2' : '1';
      lines.push((
        bankCode + '0001' + '3' + padL(segSeq, 5) + 'Q' + ' ' + '01' + payerTipo + payerDoc +
        padR(b.payer_name || 'PAGADOR', 40) + padR('ENDERECO NAO INFORMADO', 40) + padR('CENTRO', 15) +
        '01001000' + padR('SAO PAULO', 15) + 'SP' + '0' + '0'.repeat(15) + ' '.repeat(40) + '000' + ' '.repeat(28)
      ).slice(0, 240).padEnd(240, ' '));
    }

    // 5 - Trailer de Lote (240 chars)
    lines.push((
      bankCode + '0001' + '5' + ' '.repeat(9) + padL(segSeq + 2, 6) + padL(boletos.length, 6) +
      padL(Math.round(totalAmount * 100), 17) + '0'.repeat(69) + ' '.repeat(125)
    ).slice(0, 240).padEnd(240, ' '));

    // 9 - Trailer de Arquivo (240 chars)
    lines.push((
      bankCode + '9999' + '9' + ' '.repeat(9) + '000001' + padL(lines.length + 1, 6) + '000000' + ' '.repeat(205)
    ).slice(0, 240).padEnd(240, ' '));

    return {
      layout: 'CNAB240',
      content: lines.join('\r\n'),
      recordsCount: boletos.length,
      totalAmount,
      filename: `REM_CNAB240_${bankCode}_${String(seq).padStart(4, '0')}.rem`
    };
  }

  // Parser de Retorno CNAB 240 (Segmentos T + U) e CNAB 400 (Registro 1)
  function parseCnabRetorno(rawText) {
    const lines = String(rawText || '').split(/\r?\n/).filter(l => l.trim().length > 0);
    if (!lines.length) return { layout: 'UNKNOWN', events: [] };
    const firstLen = lines[0].length;
    const events = [];

    const parseBr8 = (s) => {
      const d = String(s || '').replace(/\D/g, '');
      if (d.length !== 8 || d === '00000000') return null;
      return `${d.slice(4, 8)}-${d.slice(2, 4)}-${d.slice(0, 2)}`;
    };
    const parseBr6 = (s) => {
      const d = String(s || '').replace(/\D/g, '');
      if (d.length !== 6 || d === '000000') return null;
      return `20${d.slice(4, 6)}-${d.slice(2, 4)}-${d.slice(0, 2)}`;
    };

    if (firstLen >= 230 && firstLen <= 250) {
      let lastT = null;
      for (const l of lines) {
        if (l[7] === '3' && l[13] === 'T') {
          lastT = {
            occ: l.slice(15, 17).trim(),
            nossoNumero: l.slice(37, 57).trim().replace(/^0+/, '') || l.slice(37, 57).trim(),
            nossoNumeroRaw: l.slice(37, 57).trim(),
            feeAmount: roundM(Number(l.slice(198, 213) || 0) / 100)
          };
        } else if (l[7] === '3' && l[13] === 'U' && lastT) {
          const paidAmount = roundM(Number(l.slice(77, 92) || 0) / 100);
          const paidDate = parseBr8(l.slice(137, 145)) || new Date().toISOString().slice(0, 10);
          const evMap = { '06': 'paid', '17': 'paid', '02': 'register', '03': 'rejected', '09': 'writeoff' };
          events.push({
            nossoNumero: lastT.nossoNumero,
            nossoNumeroRaw: lastT.nossoNumeroRaw,
            occurrenceCode: lastT.occ,
            eventType: evMap[lastT.occ] || 'webhook',
            paidAmount,
            feeAmount: lastT.feeAmount,
            paidDate
          });
          lastT = null;
        }
      }
      return { layout: 'CNAB240', events };
    }

    // CNAB 400
    for (const l of lines) {
      if (l[0] === '1' && l.length >= 260) {
        const occ = l.slice(108, 110).trim();
        const nnRaw = l.slice(62, 74).trim();
        const paidDate = parseBr6(l.slice(110, 116)) || new Date().toISOString().slice(0, 10);
        const paidAmount = roundM(Number(l.slice(253, 266) || 0) / 100);
        const feeAmount = roundM(Number(l.slice(175, 188) || 0) / 100);
        const evMap = { '06': 'paid', '17': 'paid', '02': 'register', '03': 'rejected', '09': 'writeoff' };
        events.push({
          nossoNumero: nnRaw.replace(/^0+/, '') || nnRaw,
          nossoNumeroRaw: nnRaw,
          occurrenceCode: occ,
          eventType: evMap[occ] || 'webhook',
          paidAmount,
          feeAmount,
          paidDate
        });
      }
    }
    return { layout: 'CNAB400', events };
  }

  // Parser OFX real (suporta OFX SGML 1.x e XML 2.x de bancos brasileiros)
  function parseOfxStatement(rawText) {
    const text = String(rawText || '');
    const tagVal = (block, tag) => {
      const rx = new RegExp(`<${tag}>([^<\\r\\n]+)`, 'i');
      const m = block.match(rx);
      return m ? m[1].trim() : '';
    };
    const parseOfxDate = (s) => {
      const d = String(s || '').replace(/\D/g, '');
      return d.length >= 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : new Date().toISOString().slice(0, 10);
    };

    const periodStart = parseOfxDate(tagVal(text, 'DTSTART'));
    const periodEnd = parseOfxDate(tagVal(text, 'DTEND'));
    const balRaw = tagVal(text, 'BALAMT');
    const ledgerBalance = balRaw ? roundM(Number(balRaw.replace(',', '.'))) : null;

    const blocks = text.split(/<STMTTRN>/i).slice(1);
    const lines = blocks.map((b, idx) => {
      const endIdx = b.search(/<\/STMTTRN>/i);
      const chunk = endIdx >= 0 ? b.slice(0, endIdx) : b;
      const amtRaw = Number(tagVal(chunk, 'TRNAMT').replace(',', '.')) || 0;
      const rawType = tagVal(chunk, 'TRNTYPE').toUpperCase();
      const trnType = amtRaw < 0 || rawType === 'DEBIT' || rawType === 'PAYMENT' ? 'DEBIT' : 'CREDIT';
      return {
        fitid: tagVal(chunk, 'FITID') || `OFX-${idx + 1}`,
        posted_date: parseOfxDate(tagVal(chunk, 'DTPOSTED')),
        trn_type: trnType,
        amount: roundM(Math.abs(amtRaw)),
        memo: (tagVal(chunk, 'MEMO') || tagVal(chunk, 'NAME') || 'Movimento bancário').slice(0, 200)
      };
    }).filter(x => x.amount > 0);

    return { periodStart, periodEnd, ledgerBalance, lines };
  }

  // Conciliação inteligente: compara extrato OFX com pagamentos (débitos) e recebimentos/boletos (créditos)
  function reconcileStatementLines(lines, payablePayments, receivables, boletos) {
    const usedIds = new Set();
    const daysBetween = (a, b) => Math.abs(Math.round((new Date(a + 'T12:00:00Z') - new Date(b + 'T12:00:00Z')) / 86400000));

    return (lines || []).map(line => {
      if (line.trn_type === 'DEBIT') {
        const candidates = (payablePayments || []).filter(p => !p.reversed_at && !usedIds.has('pay:' + p.id));
        const exact = candidates.find(p => Math.abs(Number(p.total_paid) - line.amount) <= 0.01 && daysBetween(p.payment_date, line.posted_date) <= 3);
        if (exact) {
          usedIds.add('pay:' + exact.id);
          return { ...line, match_status: 'conciliado', matched_entity_type: 'payable_payments', matched_entity_id: exact.id, divergence_reason: null };
        }
        const nearDate = candidates.find(p => daysBetween(p.payment_date, line.posted_date) <= 2 && Math.abs(Number(p.total_paid) - line.amount) <= Math.max(20, line.amount * 0.05));
        if (nearDate) {
          return {
            ...line,
            match_status: 'divergente',
            matched_entity_type: 'payable_payments',
            matched_entity_id: nearDate.id,
            divergence_reason: `Diferença de valor: extrato R$ ${line.amount.toFixed(2)} vs sistema R$ ${Number(nearDate.total_paid).toFixed(2)}`
          };
        }
        return { ...line, match_status: 'pendente', matched_entity_type: null, matched_entity_id: null, divergence_reason: 'Débito sem pagamento correspondente no sistema' };
      }

      // CREDIT -> compara com boletos pagos ou contas a receber
      const bolCands = (boletos || []).filter(b => b.status === 'pago' && !usedIds.has('bol:' + b.id));
      const exactBol = bolCands.find(b => Math.abs(Number(b.paid_amount || b.amount) - line.amount) <= 0.01 && daysBetween(b.paid_at || b.due_date, line.posted_date) <= 3);
      if (exactBol) {
        usedIds.add('bol:' + exactBol.id);
        return { ...line, match_status: 'conciliado', matched_entity_type: 'boletos', matched_entity_id: exactBol.id, divergence_reason: null };
      }

      const arCands = (receivables || []).filter(r => Number(r.amount_received || 0) > 0 && !usedIds.has('ar:' + r.id));
      const exactAr = arCands.find(r => Math.abs(Number(r.amount_received) - line.amount) <= 0.01 && daysBetween(r.received_at || r.due_date, line.posted_date) <= 3);
      if (exactAr) {
        usedIds.add('ar:' + exactAr.id);
        return { ...line, match_status: 'conciliado', matched_entity_type: 'accounts_receivable', matched_entity_id: exactAr.id, divergence_reason: null };
      }

      const nearAr = arCands.find(r => daysBetween(r.received_at || r.due_date, line.posted_date) <= 2 && Math.abs(Number(r.amount_received) - line.amount) <= Math.max(20, line.amount * 0.05));
      if (nearAr) {
        return {
          ...line,
          match_status: 'divergente',
          matched_entity_type: 'accounts_receivable',
          matched_entity_id: nearAr.id,
          divergence_reason: `Diferença de valor: extrato R$ ${line.amount.toFixed(2)} vs recebimento R$ ${Number(nearAr.amount_received).toFixed(2)}`
        };
      }
      return { ...line, match_status: 'pendente', matched_entity_type: null, matched_entity_id: null, divergence_reason: 'Crédito sem recebimento correspondente no sistema' };
    });
  }

  // --------------------------------------------------------------------------
  // 2. SEEDS E ROTAS LOCAIS (MODO SANDBOX/DESENVOLVIMENTO)
  // --------------------------------------------------------------------------
  function getDefaultPhase3Store(todayIso) {
    return {
      bank_integrations: [
        {
          id: 'bint-1',
          organization_id: 'admin-org',
          bank_account_id: 'bank-1',
          provider: 'sandbox_sim',
          environment: 'sandbox',
          secret_ref: 'MATRIZ_BB_SBX',
          webhook_secret_ref: 'MATRIZ_WH_SBX',
          convenio: '3128557',
          carteira: '17',
          variacao: '35',
          nosso_numero_seq: 1005,
          pix_hybrid_enabled: true,
          default_fine_pct: 2.0,
          default_interest_month_pct: 1.0,
          default_instructions: 'Não receber após 30 dias de vencimento. Pagável também via Pix QR Code.',
          active: true,
          last_synced_at: new Date().toISOString(),
          last_error: null,
          created_at: '2026-01-01T00:00:00Z'
        },
        {
          id: 'bint-2',
          organization_id: 'admin-org',
          bank_account_id: 'bank-2',
          provider: 'inter',
          environment: 'sandbox',
          secret_ref: 'SPE_INTER_SBX',
          webhook_secret_ref: 'SPE_INTER_WH',
          convenio: 'INTER-V3',
          carteira: '112',
          nosso_numero_seq: 2001,
          pix_hybrid_enabled: true,
          default_fine_pct: 2.0,
          default_interest_month_pct: 1.0,
          default_instructions: 'SPE Villa Natura · Boleto híbrido com Pix.',
          active: true,
          last_synced_at: null,
          last_error: null,
          created_at: '2026-01-01T00:00:00Z'
        }
      ],
      boletos: [
        {
          id: 'bol-1',
          organization_id: 'admin-org',
          receivable_id: 'ar-1',
          bank_account_id: 'bank-1',
          bank_integration_id: 'bint-1',
          customer_id: 'cust-1',
          development_id: 'dev-1',
          unit_id: 'unit-1',
          cost_center_id: 'cc-02',
          provider: 'sandbox_sim',
          environment: 'sandbox',
          external_id: 'sbx_seed_1001',
          nosso_numero: '00000001001',
          seu_numero: 'BOL-1001',
          digitable_line: '00190.00009 00000.001001 00000.000175 9 0000245000',
          barcode: '00199999900002450000000000000000100117',
          pix_emv: '00020126580014br.gov.bcb.pix0136sandbox-calcular-0000000100152040000530398654072450.005802BR5915CALCULAR SANDBX6009SAO PAULO62070503***6304ABCD',
          payer_name: 'Carlos Eduardo Silva (Teste)',
          payer_document: '123.456.789-00',
          payer_email: 'carlos.teste@exemplo.com',
          payer_phone: '(11) 98888-1111',
          due_date: todayIso,
          amount: 2450.00,
          fine_pct: 2.0,
          interest_month_pct: 1.0,
          discount_amount: 0,
          instructions: 'Parcela 04/120 — Lote 01 Quadra A · Pagável também via Pix.',
          status: 'registrado',
          paid_at: null,
          paid_amount: null,
          fee_amount: 0,
          retry_count: 0,
          error_message: null,
          last_synced_at: new Date().toISOString(),
          created_at: '2026-11-25T10:00:00Z'
        }
      ],
      boleto_events: [
        {
          id: 'bev-1',
          organization_id: 'admin-org',
          boleto_id: 'bol-1',
          provider: 'sandbox_sim',
          event_type: 'issue',
          idempotency_key: 'issue:bol-1',
          http_status: 201,
          summary: 'Boleto registrado em Sandbox Simulado (Pix Híbrido ativo)',
          payload_sanitized: { sandbox: true },
          created_at: '2026-11-25T10:00:00Z'
        }
      ],
      cnab_files: [],
      receivable_index_adjustments: [],
      bank_statements: [],
      bank_statement_lines: []
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore, getBrasiliaDateIso } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const appendAudit = (entity_type, entity_id, action, before_data, after_data, reason) => {
      ensureArr('financial_audit_logs').unshift({
        id: 'faud-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        organization_id: store.org.id,
        entity_type, entity_id, action,
        actor_id: store.user?.id || 'admin-user-01',
        actor_label: store.user?.email || 'admin@calcular.com.br',
        before_data: before_data || null,
        after_data: after_data || null,
        reason: reason || null,
        created_at: new Date().toISOString()
      });
    };

    const crudTables = ['bank_integrations', 'boletos', 'boleto_events', 'cnab_files', 'receivable_index_adjustments', 'bank_statements', 'bank_statement_lines'];
    if (crudTables.includes(urlPath)) {
      const arr = ensureArr(urlPath);
      if (method === 'GET') return [...arr];
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          const row = {
            id: urlPath.slice(0, 4) + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
            organization_id: store.org.id,
            created_by: store.user?.id || 'admin-user-01',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...it
          };
          arr.unshift(row);
          created.push(row);
        }
        saveAdminStore(store);
        return Array.isArray(body) ? created : [created[0]];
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
        if (urlPath === 'boletos') {
          const b = arr.find(x => String(x.id) === String(id));
          if (b && ['registrado', 'pago'].includes(b.status)) {
            throw Error('Boletos registrados ou pagos não podem ser excluídos. Utilize Baixar ou Cancelar.');
          }
        }
        store[urlPath] = arr.filter(x => String(x.id) !== String(id));
        saveAdminStore(store);
        return [];
      }
    }

    if (urlPath === 'rpc/process_boleto_webhook_event') {
      const events = ensureArr('boleto_events');
      const key = String(body?.p_idempotency_key || '');
      if (events.some(e => e.idempotency_key === key)) {
        return { ok: true, already_processed: true, idempotency_key: key };
      }
      const evRow = {
        id: 'bev-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: store.org.id,
        boleto_id: body?.p_boleto_id,
        provider: body?.p_provider || 'sandbox_sim',
        event_type: body?.p_event_type || 'paid',
        idempotency_key: key,
        http_status: 200,
        summary: body?.p_summary || 'Evento bancário processado',
        payload_sanitized: body?.p_payload_sanitized || {},
        created_at: new Date().toISOString()
      };
      events.unshift(evRow);

      const bol = ensureArr('boletos').find(b => String(b.id) === String(body?.p_boleto_id));
      if (!bol) { saveAdminStore(store); return { ok: false, error: 'Boleto não encontrado' }; }

      if (body?.p_event_type === 'paid') {
        if (bol.status === 'pago') { saveAdminStore(store); return { ok: true, already_paid: true }; }
        const paidAmt = roundM(body?.p_paid_amount ?? bol.amount);
        const paidDate = body?.p_paid_date || getBrasiliaDateIso();
        bol.status = 'pago';
        bol.paid_at = paidDate;
        bol.paid_amount = paidAmt;
        bol.fee_amount = roundM(body?.p_fee_amount || 0);
        bol.last_synced_at = new Date().toISOString();

        const ar = ensureArr('accounts_receivable').find(r => String(r.id) === String(bol.receivable_id));
        if (ar) {
          const newRec = roundM(Number(ar.amount_received || 0) + paidAmt);
          ar.amount_received = newRec;
          ar.received_at = paidDate;
          ar.status = newRec >= Number(ar.amount_original) ? 'recebida' : 'parcialmente_recebida';
          ar.reconciled = true;
          if (!ar.cost_center_id && bol.cost_center_id) ar.cost_center_id = bol.cost_center_id;
        }
        appendAudit('boletos', bol.id, 'pay', null, { paid_amount: paidAmt, paid_at: paidDate, idempotency_key: key }, body?.p_summary);
      } else if (['register', 'writeoff', 'cancel', 'rejected', 'overdue'].includes(body?.p_event_type)) {
        const stMap = { register: 'registrado', writeoff: 'baixado', cancel: 'cancelado', rejected: 'rejeitado', overdue: 'vencido' };
        bol.status = stMap[body.p_event_type] || bol.status;
        bol.last_synced_at = new Date().toISOString();
      }
      saveAdminStore(store);
      return { ok: true, already_processed: false, event_id: evRow.id, boleto_id: bol.id };
    }

    if (urlPath === 'rpc/apply_receivable_index_adjustment') {
      const ar = ensureArr('accounts_receivable').find(r => String(r.id) === String(body?.p_receivable_id));
      if (!ar) throw Error('Parcela não encontrada.');
      if (['recebida', 'cancelada', 'renegociada'].includes(ar.status)) throw Error('Somente parcelas em aberto ou vencidas podem ser reajustadas.');
      const prev = roundM(ar.amount_original);
      const next = applyIndexFormula(prev, body?.p_rate_pct);
      ar.amount_original = next;
      ar.index_name = body?.p_index_name || 'IPCA';
      ar.base_index_date = getBrasiliaDateIso();
      const adjRow = {
        id: 'adj-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: store.org.id,
        receivable_id: ar.id,
        contract_id: ar.contract_id || null,
        index_name: body?.p_index_name || 'IPCA',
        reference_period: body?.p_reference_period || getBrasiliaDateIso().slice(0, 7),
        rate_pct: Number(body?.p_rate_pct || 0),
        previous_amount: prev,
        new_amount: next,
        rule_notes: body?.p_rule_notes || null,
        applied_at: new Date().toISOString()
      };
      ensureArr('receivable_index_adjustments').unshift(adjRow);
      appendAudit('accounts_receivable', ar.id, 'update', { amount_original: prev }, { amount_original: next, index_name: adjRow.index_name, rate_pct: adjRow.rate_pct }, `Reajuste ${adjRow.index_name} (${adjRow.reference_period}): ${adjRow.rate_pct}%`);
      saveAdminStore(store);
      return { adjustment_id: adjRow.id, previous_amount: prev, new_amount: next };
    }

    if (urlPath === 'rpc/refresh_overdue_boletos') {
      const today = getBrasiliaDateIso();
      let cnt = 0;
      ensureArr('boletos').forEach(b => {
        if (['emitido', 'registrado'].includes(b.status) && b.due_date && b.due_date < today) { b.status = 'vencido'; cnt++; }
      });
      saveAdminStore(store);
      return cnt;
    }

    return undefined; // indica ao router que não era rota da Fase 3
  }

  // --------------------------------------------------------------------------
  // 3. INTERFACE COMPLETA DA FASE 3 (5 SUB-ABAS EM financeReceivablesView)
  // --------------------------------------------------------------------------
  let activeSubtab = 'receivables';
  let uiMounted = false;
  let lastOfxParsed = null;

  function ensureViewMounted() {
    const root = document.getElementById('financeReceivablesView');
    if (!root || uiMounted) return;
    uiMounted = true;
    root.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Financeiro · Carteira de Recebíveis e Cobrança</div>
          <h1>Contas a receber e Boletos</h1>
          <p>Gere parcelas a partir de contratos, emita boletos (API com Pix híbrido ou CNAB 240/400), reajuste por índice e concilie extratos OFX.</p>
        </div>
        <div class="actions">
          <button type="button" class="btn" id="btnP3GenFromContract">⚡ Gerar parcelas de contrato</button>
          <button type="button" class="btn" id="btnP3BatchIssue">🧾 Emitir boletos selecionados</button>
          <button type="button" class="btn" id="btnP3IndexAdjust">📈 Reajustar por índice</button>
          <button type="button" class="btn primary" id="btnP3NewReceivable">＋ Novo recebível</button>
        </div>
      </div>

      <div class="fin-kpi-grid" id="finP3Kpis"></div>

      <div class="fin-subtabs" id="finP3Tabs">
        <button type="button" class="active" data-p3-tab="receivables">📋 Parcelas e Recebíveis</button>
        <button type="button" data-p3-tab="boletos">🧾 Boletos emitidos</button>
        <button type="button" data-p3-tab="integrations">🏦 Conexões bancárias & Logs</button>
        <button type="button" data-p3-tab="cnab">📄 Remessa / Retorno CNAB</button>
        <button type="button" data-p3-tab="ofx">⚖️ Conciliação Bancária (OFX)</button>
      </div>

      <div id="finP3TabReceivables" class="card cardpad">
        <div class="grid" style="margin-bottom:10px">
          <div class="field col3"><label for="p3RecDevFilter">Empreendimento</label><select id="p3RecDevFilter"><option value="">Todos</option></select></div>
          <div class="field col2"><label for="p3RecStatusFilter">Situação</label>
            <select id="p3RecStatusFilter">
              <option value="">Todas</option>
              <option value="aberta">Aberta</option>
              <option value="vencida">Vencida</option>
              <option value="parcialmente_recebida">Parcialmente recebida</option>
              <option value="recebida">Recebida</option>
              <option value="renegociada">Renegociada</option>
            </select>
          </div>
          <div class="field col2"><label for="p3RecOriginFilter">Origem</label>
            <select id="p3RecOriginFilter">
              <option value="">Todas</option>
              <option value="contrato_entrada">Entrada contrato</option>
              <option value="contrato_parcela">Parcela contrato</option>
              <option value="contrato_intermediaria">Intermediária</option>
              <option value="manual">Manual</option>
            </select>
          </div>
          <div class="field col5"><label for="p3RecSearch">Buscar</label><input id="p3RecSearch" placeholder="Descrição, cliente, lote, contrato..."></div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead>
              <tr>
                <th style="width:32px"><input type="checkbox" id="p3SelectAllRec" title="Selecionar abertos"></th>
                <th>Vencimento</th>
                <th>Descrição / Cliente</th>
                <th>Empreendimento / Centro</th>
                <th>Valor / Índice</th>
                <th>Recebido / Saldo</th>
                <th>Situação / Boleto</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody id="finP3ReceivableRows"></tbody>
          </table>
        </div>
      </div>

      <div id="finP3TabBoletos" class="card cardpad hidden">
        <div class="grid" style="margin-bottom:10px">
          <div class="field col3"><label for="p3BolStatusFilter">Situação do boleto</label>
            <select id="p3BolStatusFilter">
              <option value="">Todas</option>
              <option value="emitido">Emitido</option>
              <option value="registrado">Registrado</option>
              <option value="pago">Pago</option>
              <option value="vencido">Vencido</option>
              <option value="baixado">Baixado</option>
              <option value="cancelado">Cancelado</option>
              <option value="rejeitado">Rejeitado</option>
            </select>
          </div>
          <div class="field col3"><label for="p3BolProviderFilter">Banco / Provedor</label>
            <select id="p3BolProviderFilter">
              <option value="">Todos</option>
              <option value="sandbox_sim">Sandbox Simulado</option>
              <option value="bb">Banco do Brasil v2</option>
              <option value="inter">Banco Inter v3</option>
              <option value="itau">Itaú Bolecode</option>
              <option value="asaas">Asaas v3</option>
              <option value="cnab240">CNAB 240</option>
              <option value="cnab400">CNAB 400</option>
            </select>
          </div>
          <div class="field col6"><label for="p3BolSearch">Buscar</label><input id="p3BolSearch" placeholder="Pagador, Nosso Número, linha digitável..."></div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead>
              <tr><th>Vencimento</th><th>Nosso Nº / Banco</th><th>Pagador / Empreendimento</th><th>Valor</th><th>Situação</th><th>Pix / Linha Digitável</th><th>Ações</th></tr>
            </thead>
            <tbody id="finP3BoletoRows"></tbody>
          </table>
        </div>
      </div>

      <div id="finP3TabIntegrations" class="hidden">
        <div class="card cardpad" style="margin-bottom:14px">
          <div class="section-head">
            <div>
              <h2>Conexões bancárias (Padrão Adaptador)</h2>
              <p>Conecte contas a BB v2, Inter v3, Itaú Bolecode, Asaas v3 ou CNAB. Credenciais/certificados mTLS ficam <b>apenas nos Secrets do servidor</b>.</p>
            </div>
            <button type="button" class="btn small primary" id="btnP3NewIntegration">＋ Nova conexão bancária</button>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Conta bancária</th><th>Adaptador / Provedor</th><th>Ambiente</th><th>Secret Ref (Servidor)</th><th>Convênio / Carteira</th><th>Último status</th><th>Ações</th></tr></thead>
              <tbody id="finP3IntegrationRows"></tbody>
            </table>
          </div>
        </div>

        <div class="card cardpad">
          <div class="section-head"><div><h2>Logs de chamadas bancárias e webhooks (sanitizados)</h2><p>Sem chaves ou dados sensíveis. Webhooks usam chave de idempotência para nunca baixar em duplicidade.</p></div></div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Data / Hora</th><th>Provedor</th><th>Evento</th><th>Chave Idempotência</th><th>HTTP</th><th>Resumo</th></tr></thead>
              <tbody id="finP3EventRows"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div id="finP3TabCnab" class="hidden">
        <div class="grid">
          <div class="card cardpad col6">
            <div class="section-head"><div><h2>Gerar Remessa CNAB 240</h2><p>Exporta boletos emitidos/registrados para envio ao banco (padrão FEBRABAN).</p></div></div>
            <div class="field"><label for="p3CnabBank">Conta bancária</label><select id="p3CnabBank"></select></div>
            <button type="button" class="btn primary" id="btnP3GenerateRemessa">⬇ Gerar e baixar arquivo .REM (CNAB 240)</button>
          </div>
          <div class="card cardpad col6">
            <div class="section-head"><div><h2>Importar Retorno CNAB 240 / 400</h2><p>Processa liquidações e rejeições com baixa automática idempotente.</p></div></div>
            <div class="field"><label for="p3CnabReturnFile">Arquivo de retorno (.ret / .txt)</label><input type="file" id="p3CnabReturnFile" accept=".ret,.txt,.cnab"></div>
            <div class="actions">
              <button type="button" class="btn small" id="btnP3SampleCnabRet">⬇ Baixar .RET exemplo (Sandbox)</button>
            </div>
            <div id="p3CnabImportResult" style="margin-top:10px"></div>
          </div>
          <div class="card cardpad col12">
            <div class="section-head"><div><h2>Histórico de arquivos CNAB</h2><p>Remessas geradas e retornos processados.</p></div></div>
            <div class="tablewrap"><table class="table"><thead><tr><th>Data</th><th>Direção</th><th>Leiaute</th><th>Arquivo</th><th>Registros</th><th>Liquidados</th><th>Total</th></tr></thead><tbody id="finP3CnabHistoryRows"></tbody></table></div>
          </div>
        </div>
      </div>

      <div id="finP3TabOfx" class="hidden">
        <div class="card cardpad" style="margin-bottom:14px">
          <div class="section-head">
            <div><h2>Conciliação bancária por extrato OFX</h2><p>Importe o arquivo <code>.ofx</code> do banco para comparar automaticamente com pagamentos e recebimentos e apontar divergências.</p></div>
            <button type="button" class="btn small" id="btnP3SampleOfx">⬇ Baixar extrato .OFX exemplo</button>
          </div>
          <div class="grid">
            <div class="field col4"><label for="p3OfxBank">Conta bancária do extrato</label><select id="p3OfxBank"></select></div>
            <div class="field col5"><label for="p3OfxFile">Arquivo OFX (.ofx)</label><input type="file" id="p3OfxFile" accept=".ofx,.xml,.txt"></div>
            <div class="field col3" style="display:flex;align-items:flex-end"><button type="button" class="btn primary full" id="btnP3CommitOfx" disabled>✓ Salvar conciliação</button></div>
          </div>
          <div id="p3OfxSummary" class="hidden" style="margin-top:10px"></div>
        </div>
        <div class="card cardpad">
          <div class="section-head"><div><h2>Movimentos do extrato e divergências</h2><p>Compare cada débito e crédito do banco com os lançamentos internos do CalcuLar.</p></div></div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Data</th><th>Tipo</th><th>Descrição no extrato (MEMO)</th><th>Valor</th><th>Status</th><th>Diagnóstico / Vínculo</th></tr></thead>
              <tbody id="finP3OfxRows"></tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    // Bindings das sub-abas
    root.querySelector('#finP3Tabs').onclick = (e) => {
      const b = e.target.closest('[data-p3-tab]');
      if (!b) return;
      activeSubtab = b.dataset.p3Tab;
      root.querySelectorAll('#finP3Tabs button').forEach(x => x.classList.toggle('active', x === b));
      document.getElementById('finP3TabReceivables').classList.toggle('hidden', activeSubtab !== 'receivables');
      document.getElementById('finP3TabBoletos').classList.toggle('hidden', activeSubtab !== 'boletos');
      document.getElementById('finP3TabIntegrations').classList.toggle('hidden', activeSubtab !== 'integrations');
      document.getElementById('finP3TabCnab').classList.toggle('hidden', activeSubtab !== 'cnab');
      document.getElementById('finP3TabOfx').classList.toggle('hidden', activeSubtab !== 'ofx');
    };

    ['p3RecDevFilter', 'p3RecStatusFilter', 'p3RecOriginFilter', 'p3BolStatusFilter', 'p3BolProviderFilter'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.onchange = () => paint();
    });
    ['p3RecSearch', 'p3BolSearch'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.oninput = () => paint();
    });
    document.getElementById('p3SelectAllRec').onchange = (e) => {
      document.querySelectorAll('.p3-rec-chk').forEach(c => { c.checked = e.target.checked; });
    };
    document.getElementById('btnP3NewReceivable').onclick = () => window.__CALCULAR_APP_BRIDGE__?.openNewReceivableModal?.();
    document.getElementById('btnP3GenFromContract').onclick = () => openGenerateFromContractModal();
    document.getElementById('btnP3BatchIssue').onclick = () => openBatchIssueBoletosModal();
    document.getElementById('btnP3IndexAdjust').onclick = () => openIndexAdjustmentModal();
    document.getElementById('btnP3NewIntegration').onclick = () => openBankIntegrationModal(null);
    document.getElementById('btnP3GenerateRemessa').onclick = () => handleGenerateCnabRemessa();
    document.getElementById('btnP3SampleCnabRet').onclick = () => downloadSampleCnabRetorno();
    document.getElementById('p3CnabReturnFile').onchange = (e) => handleImportCnabRetorno(e.target.files?.[0]);
    document.getElementById('btnP3SampleOfx').onclick = () => downloadSampleOfx();
    document.getElementById('p3OfxFile').onchange = (e) => handleParseOfxFile(e.target.files?.[0]);
    document.getElementById('btnP3CommitOfx').onclick = () => handleCommitOfx();
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !B.hasFinancialAccess()) return;
    ensureViewMounted();
    const ctx = B.getContext();
    const { receivables, boletos, bankIntegrations, boletoEvents, cnabFiles, bankAccounts, customers, deals, costCenters } = ctx;
    const { currency, esc, fmtDateBr } = B;

    // Popula selects de filtro preservando seleção
    const keep = (id, html) => {
      const el = document.getElementById(id);
      if (!el) return;
      const v = el.value;
      el.innerHTML = html;
      if (v && [...el.options].some(o => o.value === v)) el.value = v;
    };
    keep('p3RecDevFilter', '<option value="">Todos</option>' + deals.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join(''));
    const bankOpts = bankAccounts.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    keep('p3CnabBank', bankOpts || '<option value="">Cadastre uma conta bancária</option>');
    keep('p3OfxBank', bankOpts || '<option value="">Cadastre uma conta bancária</option>');

    // KPIs da Fase 3
    const openRec = roundM(receivables.filter(r => ['aberta', 'parcialmente_recebida'].includes(r.status)).reduce((s, r) => s + Math.max(0, Number(r.amount_original) - Number(r.amount_received || 0)), 0));
    const overdueRec = roundM(receivables.filter(r => r.status === 'vencida').reduce((s, r) => s + Math.max(0, Number(r.amount_original) - Number(r.amount_received || 0)), 0));
    const receivedTot = roundM(receivables.reduce((s, r) => s + Number(r.amount_received || 0), 0));
    const activeBols = boletos.filter(b => ['emitido', 'registrado'].includes(b.status)).length;
    const paidBols = boletos.filter(b => b.status === 'pago').length;
    const failedBols = boletos.filter(b => b.status === 'rejeitado').length;

    document.getElementById('finP3Kpis').innerHTML = `
      <div class="fin-kpi info"><span>A receber (em aberto)</span><strong>${currency(openRec)}</strong><small>${receivables.filter(r => ['aberta', 'parcialmente_recebida'].includes(r.status)).length} parcela(s)</small></div>
      <div class="fin-kpi danger"><span>Inadimplência (vencidas)</span><strong>${currency(overdueRec)}</strong><small>${receivables.filter(r => r.status === 'vencida').length} parcela(s) em atraso</small></div>
      <div class="fin-kpi success"><span>Total recebido</span><strong>${currency(receivedTot)}</strong><small>${paidBols} boleto(s) liquidado(s)</small></div>
      <div class="fin-kpi"><span>Boletos registrados</span><strong>${activeBols}</strong><small>${boletos.length} emitido(s) no total</small></div>
      <div class="fin-kpi ${failedBols > 0 ? 'danger' : ''}"><span>Rejeitados / Alertas</span><strong>${failedBols}</strong><small>${bankIntegrations.filter(i => i.active).length} conexão(ões) ativa(s)</small></div>
    `;

    // Maps auxiliares
    const custMap = Object.fromEntries(customers.map(c => [String(c.id), c]));
    const devMap = Object.fromEntries(deals.map(d => [String(d.id), d.name]));
    const ccMap = Object.fromEntries(costCenters.map(c => [String(c.id), `${c.code} · ${c.name}`]));
    const bankMap = Object.fromEntries(bankAccounts.map(b => [String(b.id), b.name]));
    const bolByRec = new Map();
    boletos.forEach(b => {
      if (!bolByRec.has(String(b.receivable_id))) bolByRec.set(String(b.receivable_id), b);
    });

    // Sub-aba 1: Parcelas e Recebíveis
    const fDev = document.getElementById('p3RecDevFilter')?.value || '';
    const fSt = document.getElementById('p3RecStatusFilter')?.value || '';
    const fOrg = document.getElementById('p3RecOriginFilter')?.value || '';
    const fQ = (document.getElementById('p3RecSearch')?.value || '').trim().toLowerCase();
    const recList = receivables.filter(r => {
      if (fDev && String(r.development_id || '') !== fDev) return false;
      if (fSt && r.status !== fSt) return false;
      if (fOrg && r.origin !== fOrg) return false;
      if (fQ) {
        const cn = custMap[String(r.customer_id)]?.name || '';
        if (!`${r.description} ${cn} ${r.document_number || ''}`.toLowerCase().includes(fQ)) return false;
      }
      return true;
    });

    document.getElementById('finP3ReceivableRows').innerHTML = recList.length ? recList.map(r => {
      const rem = roundM(Math.max(0, Number(r.amount_original) - Number(r.amount_received || 0)));
      const cust = custMap[String(r.customer_id)];
      const bol = bolByRec.get(String(r.id));
      const canIssue = ['aberta', 'vencida', 'parcialmente_recebida'].includes(r.status) && (!bol || ['cancelado', 'baixado', 'rejeitado'].includes(bol.status));
      return `<tr>
        <td>${canIssue ? `<input type="checkbox" class="p3-rec-chk" value="${r.id}">` : ''}</td>
        <td><strong>${fmtDateBr(r.due_date)}</strong><br><span class="mini">${r.installment_total > 1 ? `Parc. ${r.installment_number}/${r.installment_total}` : 'Única'}</span></td>
        <td><strong>${esc(r.description)}</strong><br><span class="mini">${esc(cust?.name || 'Cliente não vinculado')}</span></td>
        <td>${esc(devMap[String(r.development_id)] || 'Geral')}<br><span class="mini">${esc(ccMap[String(r.cost_center_id)] || '—')}</span></td>
        <td><strong>${currency(r.amount_original)}</strong><br><span class="mini">${r.index_name && r.index_name !== 'none' ? 'Índice: ' + esc(r.index_name) : 'Fixo'}</span></td>
        <td><span style="color:#15803d;font-weight:700">${currency(r.amount_received || 0)}</span><br><span class="mini">Saldo: <b>${currency(rem)}</b></span></td>
        <td>
          <span class="tag ${r.status === 'recebida' ? '' : r.status === 'vencida' ? 'red' : 'blue'}">${esc(r.status)}</span>
          ${bol ? `<br><span class="mini">Boleto ${esc(bol.status)} · NN ${esc(bol.nosso_numero)}</span>` : ''}
        </td>
        <td>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            ${canIssue ? `<button type="button" class="btn small primary" data-p3-issue="${r.id}">🧾 Emitir boleto</button>` : ''}
            ${!['recebida', 'cancelada'].includes(r.status) ? `<button type="button" class="btn small" data-p3-reneg="${r.id}">🔄 Renegociar</button>` : ''}
            ${!['recebida', 'cancelada'].includes(r.status) ? `<button type="button" class="btn small" data-p3-rcv="${r.id}">✓ Baixar</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('') : '<tr><td colspan="8" class="empty">Nenhuma parcela encontrada. Clique em <b>⚡ Gerar parcelas de contrato</b> ou <b>＋ Novo recebível</b>.</td></tr>';

    document.querySelectorAll('[data-p3-issue]').forEach(b => b.onclick = () => issueSingleOrBatchBoletos([b.dataset.p3Issue]));
    document.querySelectorAll('[data-p3-reneg]').forEach(b => b.onclick = () => openRenegotiateModal(b.dataset.p3Reneg));
    document.querySelectorAll('[data-p3-rcv]').forEach(b => b.onclick = () => B.openReceiveQuickModal?.(b.dataset.p3Rcv));

    // Sub-aba 2: Boletos emitidos
    const bfSt = document.getElementById('p3BolStatusFilter')?.value || '';
    const bfProv = document.getElementById('p3BolProviderFilter')?.value || '';
    const bfQ = (document.getElementById('p3BolSearch')?.value || '').trim().toLowerCase();
    const bolList = boletos.filter(b => {
      if (bfSt && b.status !== bfSt) return false;
      if (bfProv && b.provider !== bfProv) return false;
      if (bfQ && !`${b.payer_name} ${b.nosso_numero} ${b.digitable_line || ''}`.toLowerCase().includes(bfQ)) return false;
      return true;
    });

    document.getElementById('finP3BoletoRows').innerHTML = bolList.length ? bolList.map(b => {
      const sm = BOLETO_STATUS_META[b.status] || { label: b.status, cls: 'gray' };
      const waMsg = encodeURIComponent(`Olá ${b.payer_name}! Segue seu boleto (${fmtDateBr(b.due_date)} · ${currency(b.amount)}):\nLinha digitável: ${b.digitable_line || 'Em registro'}${b.pix_emv ? `\nPix Copia e Cola: ${b.pix_emv}` : ''}`);
      return `<tr>
        <td><strong>${fmtDateBr(b.due_date)}</strong><br><span class="mini">${b.environment === 'sandbox' ? '🧪 SANDBOX' : '🟢 PROD'}</span></td>
        <td><code>${esc(b.nosso_numero)}</code><br><span class="mini">${esc(b.provider.toUpperCase())} · ${esc(bankMap[String(b.bank_account_id)] || '')}</span></td>
        <td><strong>${esc(b.payer_name)}</strong><br><span class="mini">${esc(devMap[String(b.development_id)] || 'Geral')}</span></td>
        <td><strong>${currency(b.amount)}</strong>${b.paid_amount ? `<br><span class="mini" style="color:#15803d">Pago: ${currency(b.paid_amount)}</span>` : ''}</td>
        <td><span class="tag ${sm.cls}">${sm.label}</span>${b.error_message ? `<br><span class="mini" style="color:#b91c1c">${esc(b.error_message)}</span>` : ''}</td>
        <td style="max-width:220px">
          ${b.digitable_line ? `<button type="button" class="btn small" data-bol-copy="${esc(b.digitable_line)}">📋 Linha digitável</button>` : '<span class="mini">Aguardando registro</span>'}
          ${b.pix_emv ? ` <button type="button" class="btn small" style="background:#ecfdf5;border-color:#16a34a;color:#166534" data-bol-copy="${esc(b.pix_emv)}">⚡ Pix</button>` : ''}
        </td>
        <td>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="btn small" data-bol-pdf="${b.id}">🖨️ 2ª via</button>
            <a class="btn small" href="https://api.whatsapp.com/send?text=${waMsg}" target="_blank" rel="noopener" title="Reenviar por WhatsApp">💬</a>
            ${['emitido', 'registrado', 'vencido'].includes(b.status) && b.environment === 'sandbox' ? `<button type="button" class="btn small" style="background:#eff6ff;border-color:#2563eb;color:#1d4ed8" data-bol-simwh="${b.id}" title="Simular webhook bancário de liquidação (idempotente)">🧪 Simular Pago</button>` : ''}
            ${['emitido', 'registrado', 'vencido'].includes(b.status) ? `<button type="button" class="btn small danger" data-bol-cancel="${b.id}">Baixar</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('') : '<tr><td colspan="7" class="empty">Nenhum boleto emitido ainda.</td></tr>';

    document.querySelectorAll('[data-bol-copy]').forEach(b => b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.bolCopy); B.toast('Copiado para a área de transferência!'); }
      catch { prompt('Copie o código abaixo:', b.dataset.bolCopy); }
    });
    document.querySelectorAll('[data-bol-pdf]').forEach(b => b.onclick = () => printBoletoSecondCopy(b.dataset.bolPdf));
    document.querySelectorAll('[data-bol-simwh]').forEach(b => b.onclick = () => simulateSandboxWebhookPaid(b.dataset.bolSimwh));
    document.querySelectorAll('[data-bol-cancel]').forEach(b => b.onclick = () => cancelBoletoAction(b.dataset.bolCancel));

    // Sub-aba 3: Conexões bancárias e logs
    const isAdmin = B.hasFinancialAdmin();
    document.getElementById('btnP3NewIntegration').classList.toggle('hidden', !isAdmin);
    document.getElementById('finP3IntegrationRows').innerHTML = bankIntegrations.length ? bankIntegrations.map(i => `<tr>
      <td><strong>${esc(bankMap[String(i.bank_account_id)] || i.bank_account_id)}</strong></td>
      <td>${esc(PROVIDER_LABELS[i.provider] || i.provider)}</td>
      <td><span class="tag ${i.environment === 'production' ? '' : 'amber'}">${i.environment === 'production' ? 'Produção' : 'Sandbox (Testes)'}</span></td>
      <td><code>${esc(i.secret_ref)}</code></td>
      <td>${esc(i.convenio || '—')} / ${esc(i.carteira || '—')}</td>
      <td>${i.last_error ? `<span class="tag red">Erro</span><br><span class="mini">${esc(i.last_error.slice(0, 60))}</span>` : '<span class="tag">Pronto</span>'}</td>
      <td>${isAdmin ? `<button type="button" class="btn small" data-int-edit="${i.id}">Editar</button>` : '<span class="mini">Leitura</span>'}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">Nenhuma conexão bancária configurada.</td></tr>';
    document.querySelectorAll('[data-int-edit]').forEach(b => b.onclick = () => openBankIntegrationModal(b.dataset.intEdit));

    document.getElementById('finP3EventRows').innerHTML = boletoEvents.length ? boletoEvents.slice(0, 60).map(ev => `<tr>
      <td>${new Date(ev.created_at).toLocaleString('pt-BR')}</td>
      <td><b>${esc(ev.provider.toUpperCase())}</b></td>
      <td><span class="tag ${ev.event_type === 'error' || ev.event_type === 'rejected' ? 'red' : ev.event_type === 'paid' ? '' : 'blue'}">${esc(ev.event_type)}</span></td>
      <td><code class="mini">${esc(ev.idempotency_key)}</code></td>
      <td>${ev.http_status || '—'}</td>
      <td>${esc(ev.summary)}</td>
    </tr>`).join('') : '<tr><td colspan="6" class="empty">Nenhum evento bancário registrado.</td></tr>';

    // Sub-aba 4: Histórico CNAB
    document.getElementById('finP3CnabHistoryRows').innerHTML = cnabFiles.length ? cnabFiles.map(c => `<tr>
      <td>${new Date(c.created_at).toLocaleString('pt-BR')}</td>
      <td><span class="tag ${c.direction === 'retorno' ? '' : 'blue'}">${esc(c.direction)}</span></td>
      <td><b>${esc(c.layout)}</b></td>
      <td><code>${esc(c.filename)}</code></td>
      <td>${c.records_count}</td>
      <td>${c.paid_count || 0}</td>
      <td>${currency(c.total_amount || 0)}</td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">Nenhum arquivo CNAB gerado ou importado ainda.</td></tr>';
  }

  // --------------------------------------------------------------------------
  // 4. AÇÕES INTERATIVAS DA FASE 3
  // --------------------------------------------------------------------------
  function openGenerateFromContractModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const { contracts, simulations, deals, customers, costCenters, bankAccounts, chartOfAccounts } = B.getContext();
    const { esc, currency, getBrasiliaDateIso } = B;
    if (!contracts.length) {
      B.toast('Cadastre/gere um contrato em Operação → Contratos primeiro.');
      return;
    }
    const cOpts = contracts.map(c => `<option value="${c.id}">${esc(c.title)} (${esc(c.status)})</option>`).join('');
    const ccOpts = '<option value="">Vincular automaticamente</option>' + costCenters.filter(c => !c.archived).map(c => `<option value="${c.id}">${esc(c.code)} · ${esc(c.name)}</option>`).join('');
    const bkOpts = '<option value="">Conta padrão</option>' + bankAccounts.filter(b => b.active !== false && b.purpose !== 'pagamento').map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    const coaRec = chartOfAccounts.find(c => c.account_type === 'receita');

    B.openModal('Gerar parcelas a partir de Contrato / Simulação', 'Prévia editável de entrada, parcelas mensais e intermediárias (SAC, Price, SACOQ).', `
      <div class="grid">
        <div class="field col6"><label>Contrato *</label><select id="genCId">${cOpts}</select></div>
        <div class="field col3"><label>1º Vencimento *</label><input id="genCFirstDue" type="date" value="${getBrasiliaDateIso()}"></div>
        <div class="field col3"><label>Qtd. parcelas a gerar</label><input id="genCMax" type="number" min="1" max="120" value="12"></div>
        <div class="field col6"><label>Centro de custo (receita)</label><select id="genCCc">${ccOpts}</select></div>
        <div class="field col6"><label>Conta de recebimento</label><select id="genCBank">${bkOpts}</select></div>
      </div>
      <div id="genCPreview" style="margin-top:10px"></div>`, async () => {
      const contract = contracts.find(x => String(x.id) === String(document.getElementById('genCId').value));
      const sim = simulations.find(s => String(s.id) === String(contract?.simulation_id)) || null;
      const sched = buildContractSchedule(contract, sim, document.getElementById('genCFirstDue').value, document.getElementById('genCMax').value);
      const ccMatch = document.getElementById('genCCc').value || costCenters.find(c => String(c.development_id || '') === String(contract.development_id))?.id || null;
      const bkMatch = document.getElementById('genCBank').value || bankAccounts.find(b => String(b.development_id || '') === String(contract.development_id))?.id || bankAccounts[0]?.id || null;
      const payloads = sched.map(it => ({
        organization_id: B.getContext().org.id,
        customer_id: contract.customer_id || null,
        development_id: contract.development_id || null,
        unit_id: contract.unit_id || null,
        contract_id: contract.id,
        simulation_id: contract.simulation_id || null,
        chart_account_id: coaRec?.id || null,
        cost_center_id: ccMatch,
        bank_account_id: bkMatch,
        ...it,
        created_by: B.getContext().user.id
      }));
      await B.rest('accounts_receivable?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payloads) });
      await B.refreshView();
      B.toast(`${payloads.length} parcela(s) gerada(s) a partir do contrato!`);
    }, { wide: true });

    const renderPrev = () => {
      const contract = contracts.find(x => String(x.id) === String(document.getElementById('genCId').value));
      const sim = simulations.find(s => String(s.id) === String(contract?.simulation_id)) || null;
      const sched = buildContractSchedule(contract, sim, document.getElementById('genCFirstDue').value, document.getElementById('genCMax').value);
      const tot = roundM(sched.reduce((s, x) => s + x.amount_original, 0));
      document.getElementById('genCPreview').innerHTML = `<div class="message success">Prévia: <b>${sched.length}</b> parcela(s) somando <b>${currency(tot)}</b> (${sim ? 'baseado na simulação ' + esc(sim.method_code) : 'valor de referência do contrato'}).</div>`;
    };
    ['genCId', 'genCFirstDue', 'genCMax'].forEach(id => { document.getElementById(id).onchange = renderPrev; });
    renderPrev();
  }

  function openBatchIssueBoletosModal() {
    const ids = [...document.querySelectorAll('.p3-rec-chk:checked')].map(c => c.value);
    if (!ids.length) {
      window.__CALCULAR_APP_BRIDGE__?.toast('Selecione pelo menos uma parcela em aberto na tabela para emitir boletos em lote.');
      return;
    }
    issueSingleOrBatchBoletos(ids);
  }

  function issueSingleOrBatchBoletos(receivableIds) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const { bankIntegrations, bankAccounts, receivables, customers } = B.getContext();
    const { esc, currency } = B;
    const activeInts = bankIntegrations.filter(i => i.active);
    if (!activeInts.length) {
      B.toast('Configure uma conexão bancária na aba Conexões bancárias primeiro.');
      return;
    }
    const bankMap = Object.fromEntries(bankAccounts.map(b => [String(b.id), b.name]));
    const intOpts = activeInts.map(i => `<option value="${i.id}">${esc(bankMap[String(i.bank_account_id)] || 'Conta')} · ${esc(PROVIDER_LABELS[i.provider] || i.provider)} [${i.environment.toUpperCase()}]</option>`).join('');
    const list = receivables.filter(r => receivableIds.includes(String(r.id)));
    const tot = roundM(list.reduce((s, r) => s + Math.max(0, Number(r.amount_original) - Number(r.amount_received || 0)), 0));

    B.openModal(`Emitir ${list.length} boleto(s)`, `Total a emitir: ${currency(tot)}. Em modo Sandbox nenhum boleto real é gerado.`, `
      <div class="grid">
        <div class="field col12"><label>Conexão bancária / Adaptador *</label><select id="issIntId">${intOpts}</select></div>
        <div class="field col4"><label>Multa após vencimento (%)</label><input id="issFine" type="number" step="0.01" value="2.00"></div>
        <div class="field col4"><label>Juros ao mês (%)</label><input id="issInt" type="number" step="0.01" value="1.00"></div>
        <div class="field col4"><label>Desconto pontualidade (R$)</label><input id="issDisc" value="0,00"></div>
        <div class="field col12"><label>Instruções no boleto</label><input id="issInstr" value="Pagável em qualquer banco ou via Pix QR Code até o vencimento."></div>
      </div>`, async () => {
      const integ = activeInts.find(i => String(i.id) === String(document.getElementById('issIntId').value));
      const fine = Number(document.getElementById('issFine').value || 0);
      const interest = Number(document.getElementById('issInt').value || 0);
      const disc = roundM(B.val(document.getElementById('issDisc').value));
      const instr = document.getElementById('issInstr').value.trim();

      let issued = 0;
      for (const ar of list) {
        const cust = customers.find(c => String(c.id) === String(ar.customer_id));
        const bal = roundM(Math.max(0, Number(ar.amount_original) - Number(ar.amount_received || 0)));
        if (B.isAdminSession() || ['cnab240', 'cnab400', 'sandbox_sim'].includes(integ.provider)) {
          // Fluxo local/Sandbox ou CNAB gera boleto registrado/emitido com linha digitável e Pix sandbox
          const seq = Number(integ.nosso_numero_seq || 1) + issued;
          const nn = String(seq).padStart(11, '0');
          const amtStr = String(Math.round(bal * 100)).padStart(10, '0');
          const isCnab = ['cnab240', 'cnab400'].includes(integ.provider);
          const created = await B.rest('boletos?select=*', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              organization_id: B.getContext().org.id,
              receivable_id: ar.id,
              bank_account_id: integ.bank_account_id,
              bank_integration_id: integ.id,
              customer_id: ar.customer_id,
              development_id: ar.development_id,
              unit_id: ar.unit_id,
              cost_center_id: ar.cost_center_id,
              provider: integ.provider,
              environment: integ.environment,
              external_id: `${integ.provider}_${Date.now()}_${nn}`,
              nosso_numero: nn,
              seu_numero: ar.document_number || ar.id.slice(0, 12),
              digitable_line: `00190.00009 0${nn.slice(0, 4)}.${nn.slice(4, 10)} 00000.000175 9 ${amtStr}`,
              barcode: `001999999${amtStr}000000${nn}17`.slice(0, 44),
              pix_emv: (!isCnab && integ.pix_hybrid_enabled) ? `00020126580014br.gov.bcb.pix0136sandbox-calcular-${nn}52040000530398654${String(bal.toFixed(2)).length.toString().padStart(2, '0')}${bal.toFixed(2)}5802BR5915CALCULAR SANDBX6009SAO PAULO62070503***6304ABCD` : null,
              payer_name: cust?.name || 'Pagador',
              payer_document: cust?.cpf || null,
              payer_email: cust?.email || null,
              payer_phone: cust?.phone || null,
              due_date: ar.due_date,
              amount: bal,
              fine_pct: fine,
              interest_month_pct: interest,
              discount_amount: disc,
              instructions: instr,
              status: isCnab ? 'emitido' : 'registrado',
              last_synced_at: new Date().toISOString()
            })
          });
          const bolRow = Array.isArray(created) ? created[0] : created;
          await B.rest('boleto_events?select=*', {
            method: 'POST',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              organization_id: B.getContext().org.id,
              boleto_id: bolRow.id,
              provider: integ.provider,
              event_type: 'issue',
              idempotency_key: `issue:${bolRow.id}`,
              http_status: 201,
              summary: isCnab ? `Boleto preparado para remessa ${integ.provider.toUpperCase()}` : `Boleto registrado via ${integ.provider.toUpperCase()} (${integ.environment})`
            })
          });
          await B.rest(`bank_integrations?id=eq.${encodeURIComponent(integ.id)}&organization_id=eq.${encodeURIComponent(B.getContext().org.id)}`, {
            method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ nosso_numero_seq: seq + 1 })
          });
        } else {
          // Produção: chama Edge Function bank-boleto-gateway (credenciais somente no servidor)
          await B.callEdgeFunction('bank-boleto-gateway', {
            action: 'issue',
            organization_id: B.getContext().org.id,
            receivable_id: ar.id,
            bank_integration_id: integ.id,
            fine_pct: fine,
            interest_month_pct: interest,
            discount_amount: disc,
            instructions: instr
          });
        }
        issued++;
      }
      await B.refreshView();
      B.toast(`${issued} boleto(s) emitido(s) com sucesso!`);
    });
  }

  async function simulateSandboxWebhookPaid(boletoId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const bol = B.getContext().boletos.find(b => String(b.id) === String(boletoId));
    if (!bol) return;
    // Chave de idempotência fixa por boleto/liquidação: chamar 2x prova idempotência sem duplicar baixa!
    const idemKey = `sbx_wh_paid:${bol.id}`;
    try {
      const res = await B.rest('rpc/process_boleto_webhook_event', {
        method: 'POST',
        body: JSON.stringify({
          p_organization_id: B.getContext().org.id,
          p_boleto_id: bol.id,
          p_provider: bol.provider,
          p_event_type: 'paid',
          p_idempotency_key: idemKey,
          p_paid_date: B.getBrasiliaDateIso(),
          p_paid_amount: bol.amount,
          p_fee_amount: 2.50,
          p_summary: 'Liquidação confirmada via Webhook Sandbox (idempotente)',
          p_payload_sanitized: { sandbox: true, boleto_id: bol.id }
        })
      });
      await B.refreshView();
      if (res?.already_processed) B.toast('Webhook já processado anteriormente (idempotência confirmada — sem duplicação).');
      else B.toast('Webhook processado: boleto pago, parcela baixada e receita conciliada no centro de custo!');
    } catch (e) { B.toast(e.message); }
  }

  async function cancelBoletoAction(boletoId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!confirm('Solicitar baixa/cancelamento deste boleto?')) return;
    const bol = B.getContext().boletos.find(b => String(b.id) === String(boletoId));
    if (!bol) return;
    try {
      await B.rest('rpc/process_boleto_webhook_event', {
        method: 'POST',
        body: JSON.stringify({
          p_organization_id: B.getContext().org.id,
          p_boleto_id: bol.id,
          p_provider: bol.provider,
          p_event_type: 'writeoff',
          p_idempotency_key: `writeoff:${bol.id}:${Date.now()}`,
          p_summary: 'Baixa/cancelamento solicitado pelo gestor'
        })
      });
      await B.refreshView();
      B.toast('Boleto baixado.');
    } catch (e) { B.toast(e.message); }
  }

  function printBoletoSecondCopy(boletoId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const bol = B.getContext().boletos.find(b => String(b.id) === String(boletoId));
    if (!bol) return;
    const org = B.getContext().org;
    const win = window.open('', '_blank', 'width=880,height=720');
    if (!win) { B.toast('Permita pop-ups para abrir a 2ª via.'); return; }
    win.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>2ª Via Boleto — ${B.esc(bol.nosso_numero)}</title><style>body{font:13px/1.5 Inter,Arial,sans-serif;padding:24px;color:#0f172a}.box{border:2px solid #0f172a;border-radius:10px;padding:18px;margin-bottom:14px}.row{display:flex;justify-content:space-between;gap:12px;border-bottom:1px solid #cbd5e1;padding:8px 0}.line{font:700 16px/1.4 monospace;background:#f1f5f9;padding:10px;border-radius:8px;letter-spacing:.5px;word-break:break-all}.pix{background:#ecfdf5;border:1px solid #16a34a;border-radius:8px;padding:10px;margin-top:10px;font-family:monospace;font-size:11px;word-break:break-all}</style></head><body><h2>2ª Via de Boleto Bancário ${bol.environment === 'sandbox' ? '(AMBIENTE SANDBOX — SEM VALOR FISCAL/COBRANÇA REAL)' : ''}</h2><div class="box"><div class="row"><div><b>Beneficiário:</b> ${B.esc(org.legal_name || org.name)}</div><div><b>Nosso Número:</b> ${B.esc(bol.nosso_numero)}</div></div><div class="row"><div><b>Pagador:</b> ${B.esc(bol.payer_name)} (${B.esc(bol.payer_document || '—')})</div><div><b>Vencimento:</b> ${B.fmtDateBr(bol.due_date)}</div></div><div class="row"><div><b>Valor do Documento:</b> <b>${B.currency(bol.amount)}</b></div><div><b>Situação:</b> ${B.esc(bol.status.toUpperCase())}</div></div><div style="margin-top:12px"><b>Linha Digitável:</b><div class="line">${B.esc(bol.digitable_line || 'Em registro')}</div></div>${bol.pix_emv ? `<div class="pix"><b>Pix Copia e Cola (Boleto Híbrido):</b><br>${B.esc(bol.pix_emv)}</div>` : ''}<p style="margin-top:12px"><b>Instruções:</b> ${B.esc(bol.instructions || '—')}</p></div><script>window.print();<\/script></body></html>`);
    win.document.close();
  }

  function openIndexAdjustmentModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const { receivables, deals } = B.getContext();
    const openRecs = receivables.filter(r => ['aberta', 'vencida'].includes(r.status));
    if (!openRecs.length) { B.toast('Não há parcelas em aberto para reajustar.'); return; }
    const devOpts = '<option value="">Todos os empreendimentos</option>' + deals.map(d => `<option value="${d.id}">${B.esc(d.name)}</option>`).join('');
    const ipcaDef = B.getStoredIndexRate ? B.getStoredIndexRate('IPCA') : 4.63;

    B.openModal('Reajuste de parcelas por índice (INCC / IPCA / IGP-M)', 'Aplica reajuste auditável nas parcelas em aberto selecionadas, preservando histórico antes/depois.', `
      <div class="grid">
        <div class="field col4"><label>Índice *</label><select id="adjIdx"><option value="INCC">INCC</option><option value="IPCA" selected>IPCA</option><option value="IGPM">IGP-M</option><option value="TR">TR</option><option value="CUSTOM">Personalizado</option></select></div>
        <div class="field col4"><label>Percentual a aplicar (%) *</label><input id="adjPct" type="number" step="0.01" value="${Number(ipcaDef).toFixed(2)}"></div>
        <div class="field col4"><label>Competência referência *</label><input id="adjPeriod" value="${B.getBrasiliaDateIso().slice(0, 7)}"></div>
        <div class="field col6"><label>Filtrar por empreendimento</label><select id="adjDev">${devOpts}</select></div>
        <div class="field col6"><label>Regra / justificativa (contrato)</label><input id="adjNotes" placeholder="Ex.: Reajuste anual cláusula 5ª"></div>
      </div>
      <div id="adjPreview" style="margin-top:10px"></div>`, async () => {
      const idxName = document.getElementById('adjIdx').value;
      const pct = Number(document.getElementById('adjPct').value);
      const period = document.getElementById('adjPeriod').value.trim();
      const devId = document.getElementById('adjDev').value;
      const notes = document.getElementById('adjNotes').value.trim();
      if (!(pct > -50 && pct < 200) || pct === 0) throw Error('Informe um percentual de reajuste diferente de zero.');
      const targets = openRecs.filter(r => !devId || String(r.development_id || '') === devId);
      if (!targets.length) throw Error('Nenhuma parcela elegível neste filtro.');
      for (const ar of targets) {
        await B.rest('rpc/apply_receivable_index_adjustment', {
          method: 'POST',
          body: JSON.stringify({ p_receivable_id: ar.id, p_index_name: idxName, p_reference_period: period, p_rate_pct: pct, p_rule_notes: notes || null })
        });
      }
      await B.refreshView();
      B.toast(`Reajuste ${idxName} (${pct}%) aplicado em ${targets.length} parcela(s) com histórico auditável!`);
    }, { wide: true });

    const upd = () => {
      const idx = document.getElementById('adjIdx').value;
      const pct = Number(document.getElementById('adjPct').value || 0);
      const devId = document.getElementById('adjDev').value;
      const targets = openRecs.filter(r => !devId || String(r.development_id || '') === devId);
      const prevSum = roundM(targets.reduce((s, r) => s + Number(r.amount_original), 0));
      const newSum = roundM(targets.reduce((s, r) => s + applyIndexFormula(r.amount_original, pct), 0));
      document.getElementById('adjPreview').innerHTML = `<div class="message"><b>${targets.length}</b> parcela(s) elegível(is) · Total atual: <b>${B.currency(prevSum)}</b> → Após ${B.esc(idx)} (${pct.toFixed(2)}%): <b>${B.currency(newSum)}</b></div>`;
    };
    document.getElementById('adjIdx').onchange = () => {
      const idx = document.getElementById('adjIdx').value;
      if (B.getStoredIndexRate && idx !== 'CUSTOM') document.getElementById('adjPct').value = Number(B.getStoredIndexRate(idx)).toFixed(2);
      upd();
    };
    document.getElementById('adjPct').oninput = upd;
    document.getElementById('adjDev').onchange = upd;
    upd();
  }

  function openRenegotiateModal(arId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ar = B.getContext().receivables.find(x => String(x.id) === String(arId));
    if (!ar) return;
    B.openModal('Renegociar parcela', `${B.esc(ar.description)} · Vencimento atual: ${B.fmtDateBr(ar.due_date)} · Valor: ${B.currency(ar.amount_original)}`, `
      <div class="grid">
        <div class="field col6"><label>Novo vencimento *</label><input id="rngDue" type="date" value="${ar.due_date}"></div>
        <div class="field col6"><label>Novo valor (R$) *</label><input id="rngAmt" value="${Number(ar.amount_original).toFixed(2).replace('.', ',')}"></div>
        <div class="field col12"><label>Motivo / histórico da renegociação *</label><input id="rngNotes" placeholder="Ex.: Prorrogação acordada com cliente com acréscimo de mora"></div>
      </div>`, async () => {
      const newDue = document.getElementById('rngDue').value;
      const newAmt = roundM(B.val(document.getElementById('rngAmt').value));
      const notes = document.getElementById('rngNotes').value.trim();
      if (!newDue || !(newAmt > 0) || notes.length < 4) throw Error('Informe novo vencimento, valor > 0 e motivo da renegociação.');
      const histNote = `${ar.notes ? ar.notes + ' | ' : ''}[Renegociado em ${B.fmtDateBr(B.getBrasiliaDateIso())}: venc. ${B.fmtDateBr(ar.due_date)}->${B.fmtDateBr(newDue)}, ${B.currency(ar.amount_original)}->${B.currency(newAmt)} · ${notes}]`;
      await B.rest(`accounts_receivable?id=eq.${encodeURIComponent(ar.id)}&organization_id=eq.${encodeURIComponent(B.getContext().org.id)}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ due_date: newDue, amount_original: newAmt, status: newDue < B.getBrasiliaDateIso() ? 'vencida' : 'aberta', notes: histNote })
      });
      await B.refreshView();
      B.toast('Parcela renegociada com histórico salvo.');
    });
  }

  function openBankIntegrationModal(intId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B.hasFinancialAdmin()) { B.toast('Somente proprietários e administradores configuram integrações bancárias.'); return; }
    const { bankAccounts, bankIntegrations } = B.getContext();
    const cur = intId ? bankIntegrations.find(i => String(i.id) === String(intId)) : null;
    const bkOpts = bankAccounts.map(b => `<option value="${b.id}" ${String(cur?.bank_account_id || '') === String(b.id) ? 'selected' : ''}>${B.esc(b.name)}</option>`).join('');
    const provOpts = Object.entries(PROVIDER_LABELS).map(([k, v]) => `<option value="${k}" ${(cur?.provider || 'sandbox_sim') === k ? 'selected' : ''}>${B.esc(v)}</option>`).join('');

    B.openModal(cur ? 'Editar conexão bancária' : 'Nova conexão bancária', 'Nunca informe chaves/senhas aqui — informe apenas o identificador lógico (Secret Ref) configurado nos Secrets do Supabase.', `
      <div class="grid">
        <div class="field col6"><label>Conta bancária *</label><select id="biBank">${bkOpts}</select></div>
        <div class="field col6"><label>Adaptador / Provedor *</label><select id="biProv">${provOpts}</select></div>
        <div class="field col4"><label>Ambiente *</label><select id="biEnv"><option value="sandbox" ${(cur?.environment || 'sandbox') === 'sandbox' ? 'selected' : ''}>Sandbox (Testes)</option><option value="production" ${cur?.environment === 'production' ? 'selected' : ''}>Produção</option></select></div>
        <div class="field col4"><label>Secret Ref (no servidor) *</label><input id="biRef" value="${B.esc(cur?.secret_ref || 'DEFAULT')}" placeholder="Ex.: MATRIZ_BB_SBX"></div>
        <div class="field col4"><label>Convênio / Código Cedente</label><input id="biConv" value="${B.esc(cur?.convenio || '')}"></div>
        <div class="field col4"><label>Carteira</label><input id="biCart" value="${B.esc(cur?.carteira || '')}"></div>
        <div class="field col4"><label>Variação</label><input id="biVar" value="${B.esc(cur?.variacao || '')}"></div>
        <div class="field col4"><label>Próx. Nosso Número</label><input id="biSeq" type="number" min="1" value="${cur?.nosso_numero_seq || 1}"></div>
        <div class="field col12"><label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="biPix" style="width:auto;height:auto" ${cur?.pix_hybrid_enabled !== false ? 'checked' : ''}> Habilitar Boleto Híbrido com QR Code Pix (quando suportado pelo banco)</label></div>
      </div>`, async () => {
      const payload = {
        organization_id: B.getContext().org.id,
        bank_account_id: document.getElementById('biBank').value,
        provider: document.getElementById('biProv').value,
        environment: document.getElementById('biEnv').value,
        secret_ref: document.getElementById('biRef').value.trim() || 'DEFAULT',
        convenio: document.getElementById('biConv').value.trim() || null,
        carteira: document.getElementById('biCart').value.trim() || null,
        variacao: document.getElementById('biVar').value.trim() || null,
        nosso_numero_seq: Math.max(1, parseInt(document.getElementById('biSeq').value, 10) || 1),
        pix_hybrid_enabled: Boolean(document.getElementById('biPix').checked),
        active: true
      };
      if (cur) await B.rest(`bank_integrations?id=eq.${encodeURIComponent(cur.id)}&organization_id=eq.${encodeURIComponent(B.getContext().org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      else await B.rest('bank_integrations?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      await B.refreshView();
      B.toast('Conexão bancária salva (credenciais permanecem isoladas no servidor).');
    }, { wide: true });
  }

  async function handleGenerateCnabRemessa() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const { org, bankAccounts, bankIntegrations, boletos, cnabFiles } = B.getContext();
    const bankId = document.getElementById('p3CnabBank').value;
    const bank = bankAccounts.find(b => String(b.id) === String(bankId));
    const integ = bankIntegrations.find(i => String(i.bank_account_id) === String(bankId)) || null;
    const eligible = boletos.filter(b => String(b.bank_account_id) === String(bankId) && ['emitido', 'registrado'].includes(b.status));
    if (!eligible.length) { B.toast('Não há boletos em aberto para esta conta bancária.'); return; }
    const seq = cnabFiles.filter(c => c.direction === 'remessa').length + 1;
    const rem = generateCnab240Remessa({ org, bankAccount: bank, integration: integ, boletos: eligible, seq });
    await B.rest('cnab_files?select=*', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ organization_id: org.id, bank_account_id: bankId, direction: 'remessa', layout: 'CNAB240', sequence_number: seq, filename: rem.filename, records_count: rem.recordsCount, total_amount: rem.totalAmount, status: 'gerado' })
    });
    const blob = new Blob([rem.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = rem.filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    await B.refreshView();
    B.toast(`Remessa CNAB 240 gerada com ${rem.recordsCount} título(s)!`);
  }

  function downloadSampleCnabRetorno() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const bol = B.getContext().boletos.find(b => ['emitido', 'registrado', 'vencido'].includes(b.status)) || B.getContext().boletos[0];
    const nn = padL(bol?.nosso_numero || '1001', 20);
    const amt = padL(Math.round(Number(bol?.amount || 2450) * 100), 15);
    const dt = isoToDDMMAAAA(B.getBrasiliaDateIso());
    const h0 = ('00100000' + ' '.repeat(232)).slice(0, 240);
    const segT = ('0010001300001T 06' + ' '.repeat(20) + nn + ' '.repeat(141) + padL(250, 15) + ' '.repeat(27)).slice(0, 240);
    const segU = ('0010001300002U 06' + ' '.repeat(60) + amt + ' '.repeat(45) + dt + ' '.repeat(95)).slice(0, 240);
    const t9 = ('00199999' + ' '.repeat(232)).slice(0, 240);
    const blob = new Blob([[h0, segT, segU, t9].join('\r\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'retorno-sandbox-cnab240.ret'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleImportCnabRetorno(file) {
    if (!file) return;
    const B = window.__CALCULAR_APP_BRIDGE__;
    const parsed = parseCnabRetorno(await file.text());
    if (!parsed.events.length) {
      document.getElementById('p3CnabImportResult').innerHTML = '<div class="message warn">Nenhum registro de retorno reconhecido neste arquivo.</div>';
      return;
    }
    const { boletos, org } = B.getContext();
    let paidCnt = 0, rejCnt = 0, dupCnt = 0;
    for (const ev of parsed.events) {
      const bol = boletos.find(b => String(b.nosso_numero).replace(/^0+/, '') === ev.nossoNumero);
      if (!bol) continue;
      const res = await B.rest('rpc/process_boleto_webhook_event', {
        method: 'POST',
        body: JSON.stringify({
          p_organization_id: org.id,
          p_boleto_id: bol.id,
          p_provider: parsed.layout.toLowerCase(),
          p_event_type: ev.eventType,
          p_idempotency_key: `cnab:${file.name}:${ev.nossoNumero}:${ev.occurrenceCode}`,
          p_paid_date: ev.paidDate,
          p_paid_amount: ev.paidAmount,
          p_fee_amount: ev.feeAmount,
          p_summary: `Retorno ${parsed.layout} (ocorrência ${ev.occurrenceCode})`
        })
      });
      if (res?.already_processed) dupCnt++;
      else if (ev.eventType === 'paid') paidCnt++;
      else if (ev.eventType === 'rejected') rejCnt++;
    }
    await B.rest('cnab_files?select=*', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ organization_id: org.id, bank_account_id: document.getElementById('p3CnabBank').value, direction: 'retorno', layout: parsed.layout, sequence_number: 1, filename: file.name, records_count: parsed.events.length, paid_count: paidCnt, rejected_count: rejCnt, total_amount: roundM(parsed.events.reduce((s, e) => s + e.paidAmount, 0)), status: 'processado' })
    });
    await B.refreshView();
    document.getElementById('p3CnabImportResult').innerHTML = `<div class="message success">Retorno <b>${parsed.layout}</b> processado: ${parsed.events.length} registro(s) · <b>${paidCnt}</b> liquidado(s) · <b>${rejCnt}</b> rejeitado(s) · ${dupCnt} já processado(s).</div>`;
  }

  function downloadSampleOfx() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const d = B.getBrasiliaDateIso().replace(/-/g, '');
    const ofx = `OFXHEADER:100\r\nDATA:OFXSGML\r\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST><DTSTART>${d}</DTSTART><DTEND>${d}</DTEND><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>${d}</DTPOSTED><TRNAMT>-28000.00</TRNAMT><FITID>OFX-DEB-001</FITID><MEMO>PIX PAGO TUBULACAO VILLA NATURA NF-3990</MEMO></STMTTRN><STMTTRN><TRNTYPE>CREDIT</TRNTYPE><DTPOSTED>${d}</DTPOSTED><TRNAMT>2450.00</TRNAMT><FITID>OFX-CRD-002</FITID><MEMO>LIQUIDACAO BOLETO LOTE 01 QUADRA A</MEMO></STMTTRN><STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>${d}</DTPOSTED><TRNAMT>-185.40</TRNAMT><FITID>OFX-DEB-003</FITID><MEMO>TARIFA BANCARIA NAO LANCADA</MEMO></STMTTRN></BANKTRANLIST><LEDGERBAL><BALAMT>401764.60</BALAMT></LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    const blob = new Blob([ofx], { type: 'application/x-ofx;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = 'extrato-exemplo-calcular.ofx'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function handleParseOfxFile(file) {
    if (!file) return;
    const B = window.__CALCULAR_APP_BRIDGE__;
    const { payablePayments, receivables, boletos } = B.getContext();
    const parsed = parseOfxStatement(await file.text());
    const matched = reconcileStatementLines(parsed.lines, payablePayments, receivables, boletos);
    lastOfxParsed = { filename: file.name, ...parsed, lines: matched };

    const okCnt = matched.filter(l => l.match_status === 'conciliado').length;
    const divCnt = matched.filter(l => l.match_status === 'divergente').length;
    const pendCnt = matched.filter(l => l.match_status === 'pendente').length;

    const sumEl = document.getElementById('p3OfxSummary');
    sumEl.classList.remove('hidden');
    sumEl.className = 'message ' + (divCnt || pendCnt ? 'warn' : 'success');
    sumEl.innerHTML = `Extrato <b>${B.esc(file.name)}</b>: <b>${matched.length}</b> movimento(s) · <b style="color:#15803d">${okCnt} conciliado(s)</b> · <b style="color:#b45309">${divCnt} divergência(s)</b> · <b>${pendCnt} sem lançamento</b>.`;
    document.getElementById('btnP3CommitOfx').disabled = matched.length === 0;

    document.getElementById('finP3OfxRows').innerHTML = matched.map(l => `<tr>
      <td>${B.fmtDateBr(l.posted_date)}</td>
      <td>${l.trn_type === 'CREDIT' ? '<span class="tag">↗ Crédito</span>' : '<span class="tag red">↘ Débito</span>'}</td>
      <td>${B.esc(l.memo)}<br><span class="mini">FITID: ${B.esc(l.fitid)}</span></td>
      <td style="font-weight:700;color:${l.trn_type === 'CREDIT' ? '#15803d' : '#b91c1c'}">${l.trn_type === 'CREDIT' ? '+' : '-'}${B.currency(l.amount)}</td>
      <td><span class="tag ${l.match_status === 'conciliado' ? '' : l.match_status === 'divergente' ? 'amber' : 'red'}">${B.esc(l.match_status)}</span></td>
      <td>${B.esc(l.divergence_reason || (l.matched_entity_type ? `Conciliado com ${l.matched_entity_type}` : '—'))}</td>
    </tr>`).join('');
  }

  async function handleCommitOfx() {
    if (!lastOfxParsed) return;
    const B = window.__CALCULAR_APP_BRIDGE__;
    const orgId = B.getContext().org.id;
    const bankId = document.getElementById('p3OfxBank').value;
    const okCnt = lastOfxParsed.lines.filter(l => l.match_status === 'conciliado').length;
    const divCnt = lastOfxParsed.lines.filter(l => l.match_status === 'divergente').length;

    const stRows = await B.rest('bank_statements?select=*', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        organization_id: orgId, bank_account_id: bankId, source_format: 'OFX', filename: lastOfxParsed.filename,
        period_start: lastOfxParsed.periodStart, period_end: lastOfxParsed.periodEnd, ledger_balance: lastOfxParsed.ledgerBalance,
        lines_count: lastOfxParsed.lines.length, matched_count: okCnt, divergent_count: divCnt
      })
    });
    const stmt = Array.isArray(stRows) ? stRows[0] : stRows;
    const linePayloads = lastOfxParsed.lines.map(l => ({
      organization_id: orgId, statement_id: stmt.id, bank_account_id: bankId,
      fitid: l.fitid, posted_date: l.posted_date, trn_type: l.trn_type, amount: l.amount, memo: l.memo,
      match_status: l.match_status, matched_entity_type: l.matched_entity_type, matched_entity_id: l.matched_entity_id,
      divergence_reason: l.divergence_reason
    }));
    await B.rest('bank_statement_lines?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(linePayloads) });
    document.getElementById('btnP3CommitOfx').disabled = true;
    await B.refreshView();
    B.toast(`Conciliação OFX salva: ${okCnt} conciliado(s), ${divCnt} divergência(s).`);
  }

  window.__CALCULAR_BOLETOS__ = {
    PROVIDER_LABELS,
    applyIndexFormula,
    buildContractSchedule,
    generateCnab240Remessa,
    parseCnabRetorno,
    parseOfxStatement,
    reconcileStatementLines,
    getDefaultPhase3Store,
    handleLocalRest,
    paint
  };
})();
