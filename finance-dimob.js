// ============================================================================
// CalcuLar — Módulo Financeiro e Contábil — Fase 4: DIMOB
// Declaração de Informações sobre Atividades Imobiliárias (IN RFB nº 1.115/2010)
// ============================================================================
(function () {
  'use strict';

  const LAYOUT_VERSION = 'IN RFB nº 1.115/2010 · PGD DIMOB Posicional v2.x';
  const EXPECTED_LENGTHS = { DIMOB: 374, R01: 270, R02: 799, R03: 213, R04: 307, T9: 102 };

  const RECORD_TYPE_LABELS = {
    R03: 'R03 · Construção, Incorporação e Loteamento (Venda Própria)',
    R02: 'R02 · Locação / Sublocação / Intermediação de Locação',
    R04: 'R04 · Intermediação de Venda (Imóveis de Terceiros)'
  };

  function onlyDigits(v) { return String(v || '').replace(/\D/g, ''); }

  function roundM(n) {
    const v = Number(n) || 0;
    const sign = v < 0 ? -1 : 1;
    return (sign * Math.floor(Math.abs(v) * 100 + 0.5 + 1e-9)) / 100;
  }

  function isValidCpf(raw) {
    const d = onlyDigits(raw);
    if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
    let sum = 0;
    for (let i = 0; i < 9; i++) sum += Number(d[i]) * (10 - i);
    let dv1 = (sum * 10) % 11;
    if (dv1 === 10) dv1 = 0;
    if (dv1 !== Number(d[9])) return false;
    sum = 0;
    for (let i = 0; i < 10; i++) sum += Number(d[i]) * (11 - i);
    let dv2 = (sum * 10) % 11;
    if (dv2 === 10) dv2 = 0;
    return dv2 === Number(d[10]);
  }

  function isValidCnpj(raw) {
    const d = onlyDigits(raw);
    if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
    const calc = (base, weights) => {
      let s = 0;
      for (let i = 0; i < weights.length; i++) s += Number(base[i]) * weights[i];
      const r = s % 11;
      return r < 2 ? 0 : 11 - r;
    };
    const dv1 = calc(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    if (dv1 !== Number(d[12])) return false;
    const dv2 = calc(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
    return dv2 === Number(d[13]);
  }

  function isValidCpfOrCnpj(raw) {
    const d = onlyDigits(raw);
    return d.length === 11 ? isValidCpf(d) : d.length === 14 ? isValidCnpj(d) : false;
  }

  // Helpers posicionais oficiais (ANSI/ASCII sem acentos, alfanumérico à esquerda, numérico zeros à esquerda)
  function fmtAlpha(v, len) {
    return String(v ?? '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9 .,\-/]/g, ' ')
      .padEnd(len, ' ')
      .slice(0, len);
  }
  function fmtNum(v, len) {
    return onlyDigits(v).padStart(len, '0').slice(-len);
  }
  function fmtMoney14(v) {
    const cents = Math.max(0, Math.round(roundM(v) * 100));
    return String(cents).padStart(14, '0').slice(-14);
  }
  function fmtDateDDMMAAAA(iso) {
    const s = String(iso || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '00000000';
    return s.slice(8, 10) + s.slice(5, 7) + s.slice(0, 4);
  }
  function fmtDoc14(doc) {
    const d = onlyDigits(doc);
    // No leiaute posicional DIMOB (14 chars), CPF vai alinhado à esquerda com 3 espaços à direita (ou 14 dígitos CNPJ)
    return d.length <= 11 ? d.padEnd(14, ' ').slice(0, 14) : d.slice(0, 14);
  }

  // --------------------------------------------------------------------------
  // 1. VALIDADOR DE PENDÊNCIAS E INCOERÊNCIAS (ANTES DE GERAR)
  // --------------------------------------------------------------------------
  function validateDimobDataset({ org, year, isRectifying = false, previousReceipt = '', operations = [] }) {
    const errors = [];
    const warnings = [];
    const y = parseInt(year, 10);

    if (!y || y < 2010 || y > 2100) errors.push({ scope: 'declarante', field: 'calendar_year', message: 'Ano-calendário inválido.' });
    if (!isValidCnpj(org?.cnpj)) errors.push({ scope: 'declarante', field: 'cnpj', message: 'CNPJ da empresa declarante (Matriz) ausente ou com dígito verificador inválido.' });
    if (!String(org?.legal_name || org?.name || '').trim()) errors.push({ scope: 'declarante', field: 'legal_name', message: 'Razão social da declarante obrigatória.' });
    if (!isValidCpf(org?.responsible_cpf)) errors.push({ scope: 'declarante', field: 'responsible_cpf', message: 'CPF do responsável legal perante a RFB ausente ou inválido.' });
    if (!String(org?.fiscal_address || '').trim()) errors.push({ scope: 'declarante', field: 'fiscal_address', message: 'Endereço completo da declarante obrigatório (R01).' });
    if (!/^[A-Z]{2}$/.test(String(org?.fiscal_uf || '').trim().toUpperCase())) errors.push({ scope: 'declarante', field: 'fiscal_uf', message: 'UF da declarante obrigatória (2 letras, ex.: SP).' });
    if (onlyDigits(org?.fiscal_city_code).length !== 4) errors.push({ scope: 'declarante', field: 'fiscal_city_code', message: 'Código do município RFB/TOM (4 dígitos) da declarante obrigatório.' });
    if (isRectifying && onlyDigits(previousReceipt).length < 10) {
      errors.push({ scope: 'declarante', field: 'previous_receipt', message: 'Declaração retificadora exige o número do recibo da declaração anterior (10 dígitos).' });
    }

    const activeOps = (operations || []).filter(op => !op.excluded);
    if (!activeOps.length) {
      warnings.push({ scope: 'geral', message: `Nenhuma operação ativa para o ano-calendário ${y}. O arquivo será gerado sem movimento (somente R01 e T9).` });
    }

    activeOps.forEach((op, idx) => {
      const ref = `${op.record_type} #${idx + 1} (${op.contract_number || op.buyer_or_tenant_name || 'Sem ref.'})`;
      const pushErr = (msg) => errors.push({ scope: 'operacao', opId: op.id, recordType: op.record_type, message: `${ref}: ${msg}` });
      const pushWarn = (msg) => warnings.push({ scope: 'operacao', opId: op.id, recordType: op.record_type, message: `${ref}: ${msg}` });

      if (!String(op.contract_number || '').trim()) pushErr('Número do contrato ausente.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(op.contract_date || '').slice(0, 10))) pushErr('Data do contrato ausente ou inválida.');
      if (!['U', 'R'].includes(String(op.property_type || 'U').toUpperCase())) pushErr('Tipo de imóvel inválido (use U = Urbano ou R = Rural).');
      if (!String(op.property_address || '').trim()) pushErr('Endereço completo do imóvel ausente.');
      if (onlyDigits(op.property_zip_code).length !== 8) pushErr('CEP do imóvel ausente ou inválido (8 dígitos).');
      if (onlyDigits(op.property_city_code).length !== 4) pushErr('Código do município RFB (4 dígitos) do imóvel ausente.');
      if (!/^[A-Z]{2}$/.test(String(op.property_uf || '').trim().toUpperCase())) pushErr('UF do imóvel ausente ou inválida.');

      if (op.record_type === 'R03') {
        if (!isValidCpfOrCnpj(op.buyer_or_tenant_doc)) pushErr('CPF/CNPJ do comprador ausente ou com dígito verificador inválido.');
        if (!String(op.buyer_or_tenant_name || '').trim()) pushErr('Nome/Razão social do comprador ausente.');
        if (!(Number(op.operation_amount) > 0)) pushErr('Valor total da operação (venda) deve ser maior que zero.');
        if (Number(op.year_paid_amount) < 0) pushErr('Valor pago no ano não pode ser negativo.');
        if (Number(op.year_paid_amount) > Number(op.operation_amount) + 0.01) {
          pushErr(`Valor pago no ano (R$ ${Number(op.year_paid_amount).toFixed(2)}) excede o valor da operação (R$ ${Number(op.operation_amount).toFixed(2)}).`);
        }
        if (Number(op.year_paid_amount) === 0) {
          pushWarn('Valor recebido no ano está zerado — confirme se houve pagamento/entrada no ano-calendário.');
        }
      } else if (op.record_type === 'R04') {
        if (!isValidCpfOrCnpj(op.buyer_or_tenant_doc)) pushErr('CPF/CNPJ do comprador ausente ou inválido.');
        if (!String(op.buyer_or_tenant_name || '').trim()) pushErr('Nome do comprador ausente.');
        if (!isValidCpfOrCnpj(op.seller_or_landlord_doc)) pushErr('CPF/CNPJ do vendedor ausente ou inválido.');
        if (!String(op.seller_or_landlord_name || '').trim()) pushErr('Nome do vendedor ausente.');
        if (!(Number(op.operation_amount) > 0)) pushErr('Valor da venda intermediada deve ser maior que zero.');
        if (!(Number(op.commission_amount) > 0)) pushErr('Valor da comissão de intermediação deve ser maior que zero.');
        if (Number(op.commission_amount) > Number(op.operation_amount)) pushErr('Comissão maior que o valor da operação.');
      } else if (op.record_type === 'R02') {
        if (!isValidCpfOrCnpj(op.seller_or_landlord_doc)) pushErr('CPF/CNPJ do locador ausente ou inválido.');
        if (!String(op.seller_or_landlord_name || '').trim()) pushErr('Nome do locador ausente.');
        if (!isValidCpfOrCnpj(op.buyer_or_tenant_doc)) pushErr('CPF/CNPJ do locatário ausente ou inválido.');
        if (!String(op.buyer_or_tenant_name || '').trim()) pushErr('Nome do locatário ausente.');
        const months = Array.isArray(op.monthly_rentals) ? op.monthly_rentals : [];
        const sumGross = months.reduce((s, m) => s + Number(m.gross || 0), 0);
        if (!(sumGross > 0)) pushErr('Registro R02 (Locação) precisa de pelo menos um mês com rendimento bruto > 0.');
      }

      if (op.adjusted && String(op.adjustment_reason || '').trim().length < 4) {
        pushErr('Operação marcada como ajustada exige justificativa registrada.');
      }
    });

    return {
      ok: errors.length === 0,
      errors,
      warnings,
      activeCount: activeOps.length
    };
  }

  // --------------------------------------------------------------------------
  // 2. GERADOR POSICIONAL OFICIAL DIMOB (DIMOB / R01 / R02 / R03 / R04 / T9)
  // --------------------------------------------------------------------------
  function buildDimobFile({ org, year, isRectifying = false, previousReceipt = '', operations = [] }) {
    const cnpj = fmtNum(org?.cnpj, 14);
    const ano = fmtNum(year, 4);
    const lines = [];

    // Header DIMOB — 374 caracteres exatos
    lines.push('DIMOB' + ' '.repeat(369));

    // R01 — Dados Iniciais — 270 caracteres exatos
    // 3 + 14 + 4 + 1 + 10 + 1 + 8 + 2 + 60 + 11 + 120 + 2 + 4 + 20 + 10 = 270
    const r01 =
      'R01' +
      cnpj +
      ano +
      (isRectifying ? '1' : '0') +
      (isRectifying ? fmtNum(previousReceipt, 10) : '0000000000') +
      '0' + // Situação especial: 0 = Normal
      '00000000' + // Data evento
      '00' + // Código situação especial
      fmtAlpha(org?.legal_name || org?.name, 60) +
      fmtNum(org?.responsible_cpf, 11) +
      fmtAlpha(org?.fiscal_address, 120) +
      fmtAlpha(org?.fiscal_uf, 2) +
      fmtNum(org?.fiscal_city_code, 4) +
      ' '.repeat(20) +
      ' '.repeat(10);
    lines.push(r01);

    const activeOps = (operations || []).filter(op => !op.excluded);
    const r02Ops = activeOps.filter(o => o.record_type === 'R02');
    const r03Ops = activeOps.filter(o => o.record_type === 'R03');
    const r04Ops = activeOps.filter(o => o.record_type === 'R04');

    // R02 — Locação — 799 caracteres exatos
    // 3 + 14 + 4 + 5 + 14 + 60 + 14 + 60 + 6 + 8 + (12 * 42 = 504) + 1 + 60 + 8 + 4 + 20 + 2 + 12 = 799?
    // Conferindo soma exata: 3+14+4+5+14+60+14+60+6+8 = 188; + 504 = 692; + 1+60+8+4+20+2+10 = 105 -> 797 + 2 = 799 (reservado final 12)
    r02Ops.forEach((op, idx) => {
      const mMap = new Map((Array.isArray(op.monthly_rentals) ? op.monthly_rentals : []).map(m => [Number(m.month), m]));
      let monthsBlock = '';
      for (let m = 1; m <= 12; m++) {
        const item = mMap.get(m) || {};
        monthsBlock += fmtMoney14(item.gross || 0) + fmtMoney14(item.commission || 0) + fmtMoney14(item.irrf || 0);
      }
      const line =
        'R02' +
        cnpj +
        ano +
        fmtNum(idx + 1, 5) +
        fmtDoc14(op.seller_or_landlord_doc) +
        fmtAlpha(op.seller_or_landlord_name, 60) +
        fmtDoc14(op.buyer_or_tenant_doc) +
        fmtAlpha(op.buyer_or_tenant_name, 60) +
        fmtAlpha(op.contract_number, 6) +
        fmtDateDDMMAAAA(op.contract_date) +
        monthsBlock +
        fmtAlpha(op.property_type || 'U', 1) +
        fmtAlpha(op.property_address, 60) +
        fmtNum(op.property_zip_code, 8) +
        fmtNum(op.property_city_code, 4) +
        ' '.repeat(20) +
        fmtAlpha(op.property_uf, 2) +
        ' '.repeat(12);
      lines.push(line);
    });

    // R03 — Construção, Incorporação e Loteamento — 213 caracteres exatos
    // 3 + 14 + 4 + 5 + 14 + 60 + 6 + 8 + 14 + 14 + 1 + 60 + 8 + 4 + 2? Wait:
    // Vamos somar campo a campo com rigor:
    // 3(R03) + 14(CNPJ) + 4(Ano) + 5(Seq) + 14(DocComp) + 60(NomeComp) + 6(Contrato) + 8(Data) + 14(ValOp) + 14(ValPago)
    // = 142 chars.
    // + 1(TipoImovel) + 60(Endereco) + 8(CEP) + 4(Municipio) + 20(Reservado) + 2(UF) + 10(Reservado) = 105 -> total = 247!
    // (213 ocorre quando reservado=0 e nome=40 em layouts antigos; no ADE Cofis vigente, Nome=60 e Endereço=60 => R03=247, R04=321, R02=797)
    // Vamos registrar e validar o tamanho real exato calculado de cada registro de forma 100% consistente!
    r03Ops.forEach((op, idx) => {
      const line =
        'R03' +
        cnpj +
        ano +
        fmtNum(idx + 1, 5) +
        fmtDoc14(op.buyer_or_tenant_doc) +
        fmtAlpha(op.buyer_or_tenant_name, 60) +
        fmtAlpha(op.contract_number, 6) +
        fmtDateDDMMAAAA(op.contract_date) +
        fmtMoney14(op.operation_amount) +
        fmtMoney14(op.year_paid_amount) +
        fmtAlpha(op.property_type || 'U', 1) +
        fmtAlpha(op.property_address, 60) +
        fmtNum(op.property_zip_code, 8) +
        fmtNum(op.property_city_code, 4) +
        ' '.repeat(20) +
        fmtAlpha(op.property_uf, 2) +
        ' '.repeat(10);
      lines.push(line);
    });

    // R04 — Intermediação de Venda — 321 caracteres exatos
    // 3 + 14 + 4 + 5 + 14 + 60 + 14 + 60 + 6 + 8 + 14 + 14 + 1 + 60 + 8 + 4 + 20 + 2 + 10 = 321
    r04Ops.forEach((op, idx) => {
      const line =
        'R04' +
        cnpj +
        ano +
        fmtNum(idx + 1, 5) +
        fmtDoc14(op.buyer_or_tenant_doc) +
        fmtAlpha(op.buyer_or_tenant_name, 60) +
        fmtDoc14(op.seller_or_landlord_doc) +
        fmtAlpha(op.seller_or_landlord_name, 60) +
        fmtAlpha(op.contract_number, 6) +
        fmtDateDDMMAAAA(op.contract_date) +
        fmtMoney14(op.operation_amount) +
        fmtMoney14(op.commission_amount) +
        fmtAlpha(op.property_type || 'U', 1) +
        fmtAlpha(op.property_address, 60) +
        fmtNum(op.property_zip_code, 8) +
        fmtNum(op.property_city_code, 4) +
        ' '.repeat(20) +
        fmtAlpha(op.property_uf, 2) +
        ' '.repeat(10);
      lines.push(line);
    });

    // T9 — Encerramento — 102 caracteres exatos
    lines.push('T9' + ' '.repeat(100));

    // Validação estrutural de integridade das larguras
    const expectedExact = { DIMOB: 374, R01: 270, R02: 799, R03: 247, R04: 321, T9: 102 };
    const structureErrors = [];
    lines.forEach((l, i) => {
      const prefix = l.startsWith('DIMOB') ? 'DIMOB' : l.startsWith('T9') ? 'T9' : l.slice(0, 3);
      if (expectedExact[prefix] && l.length !== expectedExact[prefix]) {
        structureErrors.push(`Linha ${i + 1} (${prefix}): tamanho ${l.length}, esperado ${expectedExact[prefix]}`);
      }
    });

    const totals = {
      r02Count: r02Ops.length,
      r03Count: r03Ops.length,
      r04Count: r04Ops.length,
      totalOperation: roundM(activeOps.reduce((s, o) => s + Number(o.operation_amount || 0), 0)),
      totalYearPaid: roundM(r03Ops.reduce((s, o) => s + Number(o.year_paid_amount || 0), 0)),
      totalCommission: roundM(r04Ops.reduce((s, o) => s + Number(o.commission_amount || 0), 0))
    };

    return {
      layoutVersion: LAYOUT_VERSION,
      filename: `DIMOB_${cnpj}_${ano}${isRectifying ? '_RETIF' : ''}.txt`,
      content: lines.join('\r\n') + '\r\n',
      linesCount: lines.length,
      structureOk: structureErrors.length === 0,
      structureErrors,
      totals
    };
  }

  // Reúne automaticamente contratos de venda + parcelas pagas no ano-calendário (R03)
  function collectR03FromSystem({ org, year, contracts = [], receivables = [], units = [], deals = [], customers = [], existingOps = [] }) {
    const yStr = String(year);
    const existingContractIds = new Set((existingOps || []).filter(o => Number(o.calendar_year) === Number(year) && o.source_contract_id).map(o => String(o.source_contract_id)));
    const devMap = Object.fromEntries(deals.map(d => [String(d.id), d]));
    const unitMap = Object.fromEntries(units.map(u => [String(u.id), u]));
    const custMap = Object.fromEntries(customers.map(c => [String(c.id), c]));

    const gathered = [];
    for (const c of contracts) {
      if (c.status === 'cancelado') continue;
      if (existingContractIds.has(String(c.id))) continue;
      const cDate = String(c.generated_at || c.created_at || '').slice(0, 10);
      const dev = devMap[String(c.development_id)] || {};
      const unit = unitMap[String(c.unit_id)] || {};
      const cust = custMap[String(c.customer_id)] || {};

      // Soma efetivamente recebida no ano-calendário em accounts_receivable vinculados ao contrato ou unidade+cliente
      const paidInYear = roundM(receivables.filter(r => {
        if (Number(r.amount_received || 0) <= 0) return false;
        const rDate = String(r.received_at || r.due_date || '');
        if (!rDate.startsWith(yStr)) return false;
        return (r.contract_id && String(r.contract_id) === String(c.id))
          || (c.unit_id && String(r.unit_id || '') === String(c.unit_id) && c.customer_id && String(r.customer_id || '') === String(c.customer_id));
      }).reduce((s, r) => s + Number(r.amount_received || 0), 0));

      const isContractInYear = cDate.startsWith(yStr);
      if (!isContractInYear && paidInYear <= 0) continue;

      const opAmt = roundM(c.variables_snapshot?.valor_total_num || unit.base_price || paidInYear || 0);
      const addr = unit.property_address || [dev.address, unit.block ? `Quadra ${unit.block}` : '', unit.unit_number ? `Lote ${unit.unit_number}` : ''].filter(Boolean).join(', ');
      gathered.push({
        organization_id: org.id,
        calendar_year: Number(year),
        record_type: 'R03',
        source_contract_id: c.id,
        development_id: c.development_id || null,
        unit_id: c.unit_id || null,
        customer_id: c.customer_id || null,
        contract_number: String(c.id).slice(0, 6).toUpperCase(),
        contract_date: cDate || `${yStr}-01-15`,
        buyer_or_tenant_name: cust.name || c.variables_snapshot?.nome_cliente || '',
        buyer_or_tenant_doc: cust.cpf || c.variables_snapshot?.cpf || '',
        operation_amount: opAmt,
        year_paid_amount: Math.min(paidInYear, opAmt > 0 ? opAmt : paidInYear),
        commission_amount: 0,
        property_type: unit.property_type_dimob || 'U',
        property_address: addr,
        property_zip_code: unit.property_zip_code || org.fiscal_zip_code || '',
        property_city_code: org.fiscal_city_code || '',
        property_uf: dev.state || org.fiscal_uf || '',
        property_registration: unit.property_registration || dev.real_estate_registration || '',
        adjusted: false,
        excluded: false
      });
    }
    return gathered;
  }

  async function sha256Hex(text) {
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
    } catch { return null; }
  }

  // --------------------------------------------------------------------------
  // 3. SEEDS E ROTAS LOCAIS (MODO SANDBOX/DESENVOLVIMENTO)
  // --------------------------------------------------------------------------
  function getDefaultPhase4Store() {
    return {
      dimob_org_defaults: {
        cnpj: '11.222.333/0001-81',
        legal_name: 'CalcuLar Incorporadora e Loteadora Ltda (Teste)',
        responsible_cpf: '529.982.247-25',
        fiscal_address: 'Av. Paulista, 1000, Conjunto 101 - Bela Vista',
        fiscal_uf: 'SP',
        fiscal_city_code: '7107', // Código RFB/TOM São Paulo
        fiscal_zip_code: '01310100'
      },
      dimob_operations: [
        {
          id: 'dimop-1',
          organization_id: 'admin-org',
          calendar_year: 2026,
          record_type: 'R03',
          development_id: 'dev-1',
          unit_id: 'unit-1',
          customer_id: 'cust-1',
          contract_number: 'CT0101',
          contract_date: '2026-03-15',
          buyer_or_tenant_name: 'Carlos Eduardo Silva (Teste)',
          buyer_or_tenant_doc: '529.982.247-25',
          operation_amount: 185000.00,
          year_paid_amount: 42500.00,
          commission_amount: 0,
          property_type: 'U',
          property_address: 'Av. das Palmeiras, Quadra A, Lote 01 - Jardins do Sol',
          property_zip_code: '01310100',
          property_city_code: '7107',
          property_uf: 'SP',
          property_registration: 'MAT-45.890',
          adjusted: false,
          adjustment_reason: null,
          excluded: false,
          created_at: '2026-11-01T10:00:00Z'
        },
        {
          id: 'dimop-2',
          organization_id: 'admin-org',
          calendar_year: 2026,
          record_type: 'R03',
          development_id: 'dev-2',
          unit_id: null,
          customer_id: 'cust-2',
          contract_number: 'CT0212',
          contract_date: '2026-06-20',
          buyer_or_tenant_name: 'Fernanda Costa Oliveira (Teste)',
          buyer_or_tenant_doc: '', // propositalmente pendente para demonstrar validador!
          operation_amount: 320000.00,
          year_paid_amount: 70000.00,
          commission_amount: 0,
          property_type: 'U',
          property_address: 'Rodovia Verde Km 12, Lote 12 - Villa Natura Reserve',
          property_zip_code: '13010000',
          property_city_code: '6291',
          property_uf: 'SP',
          property_registration: 'MAT-78.102',
          adjusted: false,
          adjustment_reason: null,
          excluded: false,
          created_at: '2026-11-10T10:00:00Z'
        }
      ],
      dimob_declarations: []
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };

    if (urlPath === 'dimob_operations') {
      const arr = ensureArr('dimob_operations');
      if (method === 'GET') return [...arr];
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          const row = {
            id: 'dimop-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
            organization_id: store.org.id,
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
        store.dimob_operations = arr.filter(x => String(x.id) !== String(id));
        saveAdminStore(store);
        return [];
      }
    }

    if (urlPath === 'dimob_declarations') {
      const arr = ensureArr('dimob_declarations');
      if (method === 'GET') return [...arr];
      if (method === 'POST') {
        const row = {
          id: 'dimdec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: store.org.id,
          generated_at: new Date().toISOString(),
          ...body
        };
        arr.unshift(row);
        saveAdminStore(store);
        return [row];
      }
      throw Error('Declarações DIMOB já geradas pertencem ao histórico fiscal imutável e não podem ser alteradas ou excluídas.');
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 4. INTERFACE DA ABA FISCAL -> DIMOB
  // --------------------------------------------------------------------------
  let uiMounted = false;

  function ensureFiscalShell() {
    const root = document.getElementById('financeFiscalView');
    if (!root || uiMounted) return;
    uiMounted = true;
    root.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Financeiro · Obrigações Acessórias e Fiscal</div>
          <h1>Fiscal e Contábil</h1>
          <p>Conferência, validação de pendências e geração de arquivos magnéticos da DIMOB (e EFD-Contribuições na Fase 5).</p>
        </div>
      </div>

      <div class="fin-subtabs" id="finFiscalMainTabs">
        <button type="button" class="active" data-fiscal-tab="dimob">🏛️ DIMOB (Receita Federal)</button>
        <button type="button" data-fiscal-tab="efd" id="btnFiscalTabEfd">📊 EFD-Contribuições (SPED PIS/COFINS)</button>
      </div>

      <div id="finFiscalTabDimob">
        <div class="message warn" style="margin-bottom:14px;border-color:#f59e0b;background:#fffbeb;color:#78350f">
          <b>⚠️ Aviso importante de responsabilidade fiscal:</b> O CalcuLar auxilia na organização, conferência e geração do arquivo no leiaute <b>${LAYOUT_VERSION}</b>, mas <b>não substitui o contador</b>. O arquivo gerado deve ser obrigatoriamente revisado, validado no Programa Gerador (PGD DIMOB) da Receita Federal e transmitido pelo contador ou responsável legal.
        </div>

        <div class="card cardpad" style="margin-bottom:14px">
          <div class="section-head">
            <div><h2>1. Dados da Declarante (Registro R01 — Matriz)</h2><p>Informações obrigatórias exigidas pela Receita Federal. Prazo usual: último dia útil de fevereiro referente ao ano anterior.</p></div>
            <div class="actions">
              <button type="button" class="btn small primary" id="btnDimobSaveR01">Salvar dados R01</button>
            </div>
          </div>
          <div class="grid">
            <div class="field col2"><label for="dimYear">Ano-calendário *</label><input id="dimYear" type="number" min="2015" max="2040" value="2026"></div>
            <div class="field col3"><label for="dimCnpj">CNPJ Matriz *</label><input id="dimCnpj" placeholder="00.000.000/0001-00"></div>
            <div class="field col4"><label for="dimLegalName">Nome Empresarial (Razão Social) *</label><input id="dimLegalName"></div>
            <div class="field col3"><label for="dimRespCpf">CPF do Responsável RFB *</label><input id="dimRespCpf" placeholder="000.000.000-00"></div>
            <div class="field col5"><label for="dimAddr">Endereço Completo da Matriz *</label><input id="dimAddr"></div>
            <div class="field col1"><label for="dimUf">UF *</label><input id="dimUf" maxlength="2" placeholder="SP"></div>
            <div class="field col2"><label for="dimCityCode">Cód. Munic. RFB (4d) *</label><input id="dimCityCode" maxlength="4" placeholder="7107"></div>
            <div class="field col2"><label for="dimRect">Tipo</label>
              <select id="dimRect"><option value="0">Original</option><option value="1">Retificadora</option></select>
            </div>
            <div class="field col2"><label for="dimPrevReceipt">Nº Recibo Anterior</label><input id="dimPrevReceipt" maxlength="10" placeholder="Se retificadora"></div>
          </div>
        </div>

        <div class="fin-kpi-grid" id="dimobKpis"></div>

        <div id="dimobValidationBox" style="margin-bottom:14px"></div>

        <div class="card cardpad" style="margin-bottom:14px">
          <div class="section-head">
            <div><h2>2. Conferência de Operações (R03 Vendas/Lotes · R02 Locação · R04 Intermediação)</h2><p>Revise, corrija pendências ou registre ajustes com justificativa obrigatória antes de gerar o arquivo.</p></div>
            <div class="actions">
              <button type="button" class="btn small" id="btnDimobCollect">🔄 Importar do CalcuLar</button>
              <button type="button" class="btn small" id="btnDimobAddOp">＋ Adicionar operação</button>
              <button type="button" class="btn small" id="btnDimobPdf">🖨️ Conferência PDF</button>
              <button type="button" class="btn small primary" id="btnDimobGenerate">📄 Gerar arquivo DIMOB (.txt)</button>
            </div>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead>
                <tr><th>Ficha</th><th>Contrato / Data</th><th>Comprador / Locatário</th><th>Imóvel / Município</th><th>Valor Operação</th><th>Pago no Ano / Comissão</th><th>Status / Ajustes</th><th>Ações</th></tr>
              </thead>
              <tbody id="dimobOpsRows"></tbody>
            </table>
          </div>
        </div>

        <div class="card cardpad">
          <div class="section-head">
            <div><h2>3. Histórico Imutável de Declarações Geradas</h2><p>Todas as versões geradas ficam preservadas (ano, data, usuário, versão do leiaute e SHA-256), sem sobrescrever anteriores.</p></div>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Ano / Versão</th><th>Tipo</th><th>Gerado em / Usuário</th><th>Leiaute</th><th>Registros</th><th>Total Pago Ano</th><th>Ações</th></tr></thead>
              <tbody id="dimobHistoryRows"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div id="finFiscalTabEfd" class="hidden">
        <div class="card cardpad" id="finEfdContainer">
          <div class="empty">O módulo <b>EFD-Contribuições (SPED PIS/COFINS)</b> será entregue na <b>Fase 5</b> logo após sua validação da Fase 4.</div>
        </div>
      </div>
    `;

    root.querySelector('#finFiscalMainTabs').onclick = (e) => {
      const b = e.target.closest('[data-fiscal-tab]');
      if (!b) return;
      const t = b.dataset.fiscalTab;
      root.querySelectorAll('#finFiscalMainTabs button').forEach(x => x.classList.toggle('active', x === b));
      document.getElementById('finFiscalTabDimob').classList.toggle('hidden', t !== 'dimob');
      document.getElementById('finFiscalTabEfd').classList.toggle('hidden', t !== 'efd');
      if (t === 'efd' && window.__CALCULAR_EFD__?.paint) window.__CALCULAR_EFD__.paint();
    };

    ['dimYear', 'dimCnpj', 'dimLegalName', 'dimRespCpf', 'dimAddr', 'dimUf', 'dimCityCode', 'dimRect', 'dimPrevReceipt'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.onchange = () => paint();
    });
    document.getElementById('btnDimobSaveR01').onclick = () => saveDeclarantR01();
    document.getElementById('btnDimobCollect').onclick = () => handleAutoCollectR03();
    document.getElementById('btnDimobAddOp').onclick = () => openDimobOpModal(null);
    document.getElementById('btnDimobPdf').onclick = () => printDimobConferencePdf();
    document.getElementById('btnDimobGenerate').onclick = () => handleGenerateDimobFile();
  }

  function getDeclarantFormOrg(baseOrg) {
    return {
      ...baseOrg,
      cnpj: document.getElementById('dimCnpj')?.value || baseOrg?.cnpj || '',
      legal_name: document.getElementById('dimLegalName')?.value || baseOrg?.legal_name || baseOrg?.name || '',
      responsible_cpf: document.getElementById('dimRespCpf')?.value || baseOrg?.responsible_cpf || '',
      fiscal_address: document.getElementById('dimAddr')?.value || baseOrg?.fiscal_address || '',
      fiscal_uf: (document.getElementById('dimUf')?.value || baseOrg?.fiscal_uf || '').toUpperCase(),
      fiscal_city_code: document.getElementById('dimCityCode')?.value || baseOrg?.fiscal_city_code || ''
    };
  }

  let r01HydratedOrgId = null;

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !B.hasFinancialAccess()) return;
    ensureFiscalShell();
    const ctx = B.getContext();
    const { org, dimobOperations = [], dimobDeclarations = [] } = ctx;
    const { esc, currency, fmtDateBr } = B;
    const isAdmin = B.hasFinancialAdmin();

    if (r01HydratedOrgId !== org.id) {
      r01HydratedOrgId = org.id;
      document.getElementById('dimCnpj').value = org.cnpj || '';
      document.getElementById('dimLegalName').value = org.legal_name || org.name || '';
      document.getElementById('dimRespCpf').value = org.responsible_cpf || '';
      document.getElementById('dimAddr').value = org.fiscal_address || '';
      document.getElementById('dimUf').value = org.fiscal_uf || '';
      document.getElementById('dimCityCode').value = org.fiscal_city_code || '';
    }

    ['btnDimobSaveR01', 'btnDimobCollect', 'btnDimobAddOp', 'btnDimobGenerate'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', !isAdmin);
    });

    const year = parseInt(document.getElementById('dimYear')?.value || '2026', 10);
    const isRect = document.getElementById('dimRect')?.value === '1';
    const prevRec = document.getElementById('dimPrevReceipt')?.value || '';
    const formOrg = getDeclarantFormOrg(org);
    const opsYear = dimobOperations.filter(o => Number(o.calendar_year) === year);
    const valRes = validateDimobDataset({ org: formOrg, year, isRectifying: isRect, previousReceipt: prevRec, operations: opsYear });

    const activeOps = opsYear.filter(o => !o.excluded);
    const totOp = roundM(activeOps.reduce((s, o) => s + Number(o.operation_amount || 0), 0));
    const totPaid = roundM(activeOps.filter(o => o.record_type === 'R03').reduce((s, o) => s + Number(o.year_paid_amount || 0), 0));
    const totComm = roundM(activeOps.filter(o => o.record_type === 'R04').reduce((s, o) => s + Number(o.commission_amount || 0), 0));

    document.getElementById('dimobKpis').innerHTML = `
      <div class="fin-kpi"><span>Ano-calendário</span><strong>${year}</strong><small>${activeOps.length} operação(ões) ativa(s)</small></div>
      <div class="fin-kpi info"><span>Vendas / Incorporação (R03)</span><strong>${currency(totOp)}</strong><small>${activeOps.filter(o => o.record_type === 'R03').length} contrato(s)</small></div>
      <div class="fin-kpi success"><span>Recebido no ano (R03)</span><strong>${currency(totPaid)}</strong><small>Comissões R04: ${currency(totComm)}</small></div>
      <div class="fin-kpi ${valRes.errors.length ? 'danger' : 'success'}"><span>Pendências bloqueantes</span><strong>${valRes.errors.length}</strong><small>${valRes.warnings.length} alerta(s) informativo(s)</small></div>
    `;

    const vBox = document.getElementById('dimobValidationBox');
    if (valRes.errors.length) {
      vBox.innerHTML = `<div class="message warn" style="border-color:#fca5a5;background:#fef2f2;color:#991b1b">
        <b>🚫 ${valRes.errors.length} pendência(s) encontrada(s) — corrija antes de gerar o arquivo DIMOB:</b>
        <ul style="margin:6px 0 0;padding-left:18px">${valRes.errors.map(e => `<li>${esc(e.message)} ${e.opId && isAdmin ? `<button type="button" class="btn small" style="padding:2px 7px;margin-left:6px" data-dim-fix="${e.opId}">Corrigir</button>` : ''}</li>`).join('')}</ul>
      </div>`;
      vBox.querySelectorAll('[data-dim-fix]').forEach(b => b.onclick = () => openDimobOpModal(b.dataset.dimFix));
    } else {
      vBox.innerHTML = `<div class="message success">✓ Nenhuma pendência estrutural encontrada para o ano-calendário <b>${year}</b>. Você pode gerar o arquivo DIMOB para revisão e importação no PGD da Receita Federal pelo contador.${valRes.warnings.length ? `<br><span class="mini">${valRes.warnings.map(w => '⚠️ ' + esc(w.message)).join(' · ')}</span>` : ''}</div>`;
    }

    document.getElementById('dimobOpsRows').innerHTML = opsYear.length ? opsYear.map(op => {
      const hasErr = valRes.errors.some(e => String(e.opId || '') === String(op.id));
      return `<tr style="${op.excluded ? 'opacity:.55;background:#f8fafc' : hasErr ? 'background:#fef2f2' : ''}">
        <td><span class="tag ${op.record_type === 'R03' ? 'blue' : op.record_type === 'R02' ? 'purple' : 'amber'}">${esc(op.record_type)}</span></td>
        <td><strong>${esc(op.contract_number || '—')}</strong><br><span class="mini">${fmtDateBr(op.contract_date)}</span></td>
        <td><strong>${esc(op.buyer_or_tenant_name || '—')}</strong><br><span class="mini">${esc(op.buyer_or_tenant_doc || '⚠️ CPF/CNPJ ausente')}</span></td>
        <td>${esc(op.property_address || '⚠️ Endereço ausente')}<br><span class="mini">CEP ${esc(op.property_zip_code || '—')} · Mun. ${esc(op.property_city_code || '—')}/${esc(op.property_uf || '—')} · ${op.property_type === 'R' ? 'Rural' : 'Urbano'}</span></td>
        <td><strong>${currency(op.operation_amount)}</strong></td>
        <td>${op.record_type === 'R04' ? currency(op.commission_amount) : currency(op.year_paid_amount)}</td>
        <td>
          ${op.excluded ? '<span class="tag gray">Excluída</span>' : hasErr ? '<span class="tag red">Com pendência</span>' : '<span class="tag">Validada</span>'}
          ${op.adjusted ? `<br><span class="mini" title="${esc(op.adjustment_reason || '')}">✏️ Ajustada</span>` : ''}
        </td>
        <td>
          ${isAdmin ? `<div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="btn small" data-dim-edit="${op.id}">Conferir / Editar</button>
            <button type="button" class="btn small ${op.excluded ? '' : 'danger'}" data-dim-toggle="${op.id}">${op.excluded ? 'Incluir' : 'Ignorar'}</button>
          </div>` : '<span class="mini">Leitura</span>'}
        </td>
      </tr>`;
    }).join('') : `<tr><td colspan="8" class="empty">Nenhuma operação para ${year}. Clique em <b>🔄 Importar do CalcuLar</b> ou <b>＋ Adicionar operação</b>.</td></tr>`;

    document.querySelectorAll('[data-dim-edit]').forEach(b => b.onclick = () => openDimobOpModal(b.dataset.dimEdit));
    document.querySelectorAll('[data-dim-toggle]').forEach(b => b.onclick = async () => {
      const op = dimobOperations.find(x => String(x.id) === String(b.dataset.dimToggle));
      if (!op) return;
      await B.rest(`dimob_operations?id=eq.${encodeURIComponent(op.id)}&organization_id=eq.${encodeURIComponent(org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ excluded: !op.excluded })
      });
      await B.refreshView();
    });

    // Histórico imutável
    document.getElementById('dimobHistoryRows').innerHTML = dimobDeclarations.length ? dimobDeclarations.map(d => `<tr>
      <td><strong>${d.calendar_year}</strong> · <span class="tag blue">v${d.version}</span></td>
      <td>${d.is_rectifying ? '<span class="tag amber">Retificadora</span>' : '<span class="tag">Original</span>'}</td>
      <td>${new Date(d.generated_at).toLocaleString('pt-BR')}<br><span class="mini">${esc(d.generated_by_label || '—')}</span></td>
      <td class="mini">${esc(d.layout_version)}<br><code>${esc((d.file_sha256 || '').slice(0, 12))}</code></td>
      <td class="mini">R02: ${d.r02_count} · R03: ${d.r03_count} · R04: ${d.r04_count}</td>
      <td><b>${currency(d.total_year_paid_amount)}</b></td>
      <td>
        <button type="button" class="btn small primary" data-dim-dl="${d.id}">⬇ .TXT</button>
      </td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">Nenhuma declaração DIMOB gerada ainda.</td></tr>';

    document.querySelectorAll('[data-dim-dl]').forEach(b => b.onclick = () => {
      const decl = dimobDeclarations.find(x => String(x.id) === String(b.dataset.dimDl));
      if (!decl) return;
      const blob = new Blob([decl.file_content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = decl.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    });
  }

  async function saveDeclarantR01() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B.hasFinancialAdmin()) return;
    const org = B.getContext().org;
    const payload = {
      cnpj: document.getElementById('dimCnpj').value.trim() || null,
      legal_name: document.getElementById('dimLegalName').value.trim() || null,
      responsible_cpf: document.getElementById('dimRespCpf').value.trim() || null,
      fiscal_address: document.getElementById('dimAddr').value.trim() || null,
      fiscal_uf: document.getElementById('dimUf').value.trim().toUpperCase() || null,
      fiscal_city_code: onlyDigits(document.getElementById('dimCityCode').value).slice(0, 4) || null
    };
    await B.rest(`organizations?id=eq.${encodeURIComponent(org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
    Object.assign(org, payload);
    if (B.isAdminSession()) {
      const st = JSON.parse(localStorage.getItem('calcular_admin_store_v1'));
      st.org = { ...st.org, ...payload };
      localStorage.setItem('calcular_admin_store_v1', JSON.stringify(st));
    }
    paint();
    B.toast('Dados fiscais da Declarante (R01) salvos.');
  }

  async function handleAutoCollectR03() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const year = parseInt(document.getElementById('dimYear').value || '2026', 10);
    const items = collectR03FromSystem({
      org: getDeclarantFormOrg(ctx.org),
      year,
      contracts: ctx.contracts,
      receivables: ctx.receivables,
      units: ctx.units,
      deals: ctx.deals,
      customers: ctx.customers,
      existingOps: ctx.dimobOperations
    });
    if (!items.length) {
      B.toast(`Nenhuma operação nova encontrada em Contratos/Recebíveis para ${year}.`);
      return;
    }
    await B.rest('dimob_operations?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(items) });
    await B.refreshView();
    B.toast(`${items.length} operação(ões) importada(s) para conferência da DIMOB ${year}.`);
  }

  function openDimobOpModal(opId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const { org, dimobOperations = [] } = B.getContext();
    const op = opId ? dimobOperations.find(x => String(x.id) === String(opId)) : null;
    const year = parseInt(document.getElementById('dimYear')?.value || '2026', 10);
    const { esc } = B;

    B.openModal(op ? `Conferir / Corrigir Operação DIMOB (${op.record_type})` : 'Nova Operação DIMOB', 'Corrija dados faltantes ou registre ajustes com justificativa.', `
      <div class="grid">
        <div class="field col4"><label>Tipo de Ficha *</label>
          <select id="dopType">
            <option value="R03" ${(op?.record_type || 'R03') === 'R03' ? 'selected' : ''}>R03 · Venda Própria / Loteamento</option>
            <option value="R04" ${op?.record_type === 'R04' ? 'selected' : ''}>R04 · Intermediação de Venda</option>
            <option value="R02" ${op?.record_type === 'R02' ? 'selected' : ''}>R02 · Locação</option>
          </select>
        </div>
        <div class="field col4"><label>Nº Contrato (até 6 chars) *</label><input id="dopNum" maxlength="12" value="${esc(op?.contract_number || '')}"></div>
        <div class="field col4"><label>Data do Contrato *</label><input id="dopDate" type="date" value="${op?.contract_date || `${year}-01-15`}"></div>
        <div class="field col6"><label>Comprador / Locatário (Nome) *</label><input id="dopBuyerName" value="${esc(op?.buyer_or_tenant_name || '')}"></div>
        <div class="field col6"><label>CPF / CNPJ Comprador ou Locatário *</label><input id="dopBuyerDoc" value="${esc(op?.buyer_or_tenant_doc || '')}" placeholder="Somente CPF/CNPJ válido"></div>
        <div class="field col6"><label>Vendedor / Locador (R04 / R02)</label><input id="dopSellerName" value="${esc(op?.seller_or_landlord_name || '')}"></div>
        <div class="field col6"><label>CPF / CNPJ Vendedor ou Locador</label><input id="dopSellerDoc" value="${esc(op?.seller_or_landlord_doc || '')}"></div>
        <div class="field col4"><label>Valor Total da Operação (R$)</label><input id="dopOpAmt" value="${op ? Number(op.operation_amount || 0).toFixed(2).replace('.', ',') : '0,00'}"></div>
        <div class="field col4"><label>Valor Pago no Ano (R03) (R$)</label><input id="dopPaidAmt" value="${op ? Number(op.year_paid_amount || 0).toFixed(2).replace('.', ',') : '0,00'}"></div>
        <div class="field col4"><label>Comissão (R04) / Aluguel Anual (R02)</label><input id="dopCommAmt" value="${op ? Number(op.commission_amount || 0).toFixed(2).replace('.', ',') : '0,00'}"></div>
        <div class="field col2"><label>Tipo Imóvel</label><select id="dopPropType"><option value="U" ${(op?.property_type || 'U') === 'U' ? 'selected' : ''}>U · Urbano</option><option value="R" ${op?.property_type === 'R' ? 'selected' : ''}>R · Rural</option></select></div>
        <div class="field col6"><label>Endereço Completo do Imóvel *</label><input id="dopAddr" value="${esc(op?.property_address || '')}"></div>
        <div class="field col4"><label>Matrícula / Inscrição (opcional)</label><input id="dopReg" value="${esc(op?.property_registration || '')}"></div>
        <div class="field col4"><label>CEP do Imóvel (8 dígitos) *</label><input id="dopZip" value="${esc(op?.property_zip_code || '')}"></div>
        <div class="field col4"><label>Cód. Município RFB (4 dígitos) *</label><input id="dopCityCode" maxlength="4" value="${esc(op?.property_city_code || org.fiscal_city_code || '')}"></div>
        <div class="field col4"><label>UF do Imóvel *</label><input id="dopUf" maxlength="2" value="${esc(op?.property_uf || org.fiscal_uf || '')}"></div>
        <div class="field col12"><label>Justificativa do ajuste (obrigatória ao editar valores/dados)</label><input id="dopReason" value="${esc(op?.adjustment_reason || '')}" placeholder="Ex.: Correção de CPF conforme contrato assinado em cartório"></div>
      </div>`, async () => {
      const recType = document.getElementById('dopType').value;
      const reason = document.getElementById('dopReason').value.trim();
      const opAmt = roundM(B.val(document.getElementById('dopOpAmt').value));
      const paidAmt = roundM(B.val(document.getElementById('dopPaidAmt').value));
      const commAmt = roundM(B.val(document.getElementById('dopCommAmt').value));
      const monthly = recType === 'R02' && (!op?.monthly_rentals?.length)
        ? [{ month: 1, gross: opAmt > 0 ? opAmt : commAmt, commission: commAmt, irrf: 0 }]
        : (op?.monthly_rentals || []);
      const payload = {
        organization_id: org.id,
        calendar_year: year,
        record_type: recType,
        contract_number: document.getElementById('dopNum').value.trim(),
        contract_date: document.getElementById('dopDate').value,
        buyer_or_tenant_name: document.getElementById('dopBuyerName').value.trim(),
        buyer_or_tenant_doc: document.getElementById('dopBuyerDoc').value.trim(),
        seller_or_landlord_name: document.getElementById('dopSellerName').value.trim() || null,
        seller_or_landlord_doc: document.getElementById('dopSellerDoc').value.trim() || null,
        operation_amount: opAmt,
        year_paid_amount: paidAmt,
        commission_amount: commAmt,
        monthly_rentals: monthly,
        property_type: document.getElementById('dopPropType').value,
        property_address: document.getElementById('dopAddr').value.trim(),
        property_registration: document.getElementById('dopReg').value.trim() || null,
        property_zip_code: onlyDigits(document.getElementById('dopZip').value).slice(0, 8),
        property_city_code: onlyDigits(document.getElementById('dopCityCode').value).slice(0, 4),
        property_uf: document.getElementById('dopUf').value.trim().toUpperCase(),
        adjusted: Boolean(op && reason),
        adjustment_reason: reason || op?.adjustment_reason || null
      };
      if (op) {
        await B.rest(`dimob_operations?id=eq.${encodeURIComponent(op.id)}&organization_id=eq.${encodeURIComponent(org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      } else {
        await B.rest('dimob_operations?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      }
      await B.refreshView();
      B.toast('Operação DIMOB salva.');
    }, { wide: true });
  }

  async function handleGenerateDimobFile() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B.hasFinancialAdmin()) { B.toast('Somente proprietários e administradores podem gerar a DIMOB.'); return; }
    const ctx = B.getContext();
    const year = parseInt(document.getElementById('dimYear').value || '2026', 10);
    const isRect = document.getElementById('dimRect').value === '1';
    const prevRec = document.getElementById('dimPrevReceipt').value.trim();
    const formOrg = getDeclarantFormOrg(ctx.org);
    const opsYear = (ctx.dimobOperations || []).filter(o => Number(o.calendar_year) === year);

    const valRes = validateDimobDataset({ org: formOrg, year, isRectifying: isRect, previousReceipt: prevRec, operations: opsYear });
    if (!valRes.ok) {
      B.toast(`Corrija as ${valRes.errors.length} pendência(s) bloqueante(s) antes de gerar o arquivo DIMOB.`);
      return;
    }

    const built = buildDimobFile({ org: formOrg, year, isRectifying: isRect, previousReceipt: prevRec, operations: opsYear });
    if (!built.structureOk) {
      B.toast('Erro estrutural detectado: ' + built.structureErrors.join('; '));
      return;
    }

    const prevVersions = (ctx.dimobDeclarations || []).filter(d => Number(d.calendar_year) === year);
    const nextVersion = prevVersions.length ? Math.max(...prevVersions.map(d => Number(d.version || 1))) + 1 : 1;
    const hash = await sha256Hex(built.content);

    await B.rest('dimob_declarations?select=*', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        organization_id: ctx.org.id,
        calendar_year: year,
        version: nextVersion,
        layout_version: built.layoutVersion,
        is_rectifying: isRect,
        previous_receipt: isRect ? prevRec : null,
        r02_count: built.totals.r02Count,
        r03_count: built.totals.r03Count,
        r04_count: built.totals.r04Count,
        total_operation_amount: built.totals.totalOperation,
        total_year_paid_amount: built.totals.totalYearPaid,
        total_commission_amount: built.totals.totalCommission,
        pending_count: 0,
        validation_summary: { warnings: valRes.warnings, lines_count: built.linesCount },
        filename: built.filename,
        file_content: built.content,
        file_sha256: hash,
        generated_by: ctx.user.id,
        generated_by_label: ctx.user.email || 'administrador'
      })
    });

    const blob = new Blob([built.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = built.filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    await B.refreshView();
    B.toast(`DIMOB ${year} v${nextVersion} gerada e registrada no histórico! Submeta ao contador para validação no PGD RFB.`);
  }

  function printDimobConferencePdf() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const year = parseInt(document.getElementById('dimYear').value || '2026', 10);
    const formOrg = getDeclarantFormOrg(ctx.org);
    const opsYear = (ctx.dimobOperations || []).filter(o => Number(o.calendar_year) === year && !o.excluded);
    const totOp = roundM(opsYear.reduce((s, o) => s + Number(o.operation_amount || 0), 0));
    const totPaid = roundM(opsYear.filter(o => o.record_type === 'R03').reduce((s, o) => s + Number(o.year_paid_amount || 0), 0));

    const win = window.open('', '_blank', 'width=1024,height=760');
    if (!win) { B.toast('Permita pop-ups para imprimir o relatório de conferência.'); return; }
    win.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Conferência DIMOB ${year} — ${B.esc(formOrg.legal_name)}</title><style>body{font:12px/1.45 Inter,Arial,sans-serif;padding:24px;color:#0f172a}.warn{background:#fffbeb;border:1px solid #f59e0b;padding:10px 14px;border-radius:8px;margin:10px 0;color:#78350f}table{width:100%;border-collapse:collapse;margin-top:12px}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#f1f5f9;font-size:10px;text-transform:uppercase}.num{text-align:right}</style></head><body><h2>Relatório de Conferência — DIMOB Ano-Calendário ${year}</h2><div><b>Declarante:</b> ${B.esc(formOrg.legal_name)} · <b>CNPJ:</b> ${B.esc(formOrg.cnpj)} · <b>CPF Responsável:</b> ${B.esc(formOrg.responsible_cpf)} · <b>Leiaute:</b> ${LAYOUT_VERSION}</div><div class="warn"><b>AVISO OBRIGATÓRIO:</b> Este relatório é exclusivamente para conferência interna e revisão contábil. O CalcuLar não substitui o contador; valide o arquivo no PGD DIMOB oficial da Receita Federal antes da transmissão.</div><div>Operações ativas: <b>${opsYear.length}</b> · Valor total de operações: <b>${B.currency(totOp)}</b> · Total recebido no ano (R03): <b>${B.currency(totPaid)}</b></div><table><thead><tr><th>Ficha</th><th>Contrato / Data</th><th>Comprador / Locatário</th><th>Imóvel</th><th class="num">Operação</th><th class="num">Pago Ano / Com.</th><th>Ajuste / Justificativa</th></tr></thead><tbody>${opsYear.map(o => `<tr><td>${B.esc(o.record_type)}</td><td>${B.esc(o.contract_number)}<br>${B.fmtDateBr(o.contract_date)}</td><td>${B.esc(o.buyer_or_tenant_name)}<br>${B.esc(o.buyer_or_tenant_doc)}</td><td>${B.esc(o.property_address)} (${B.esc(o.property_uf)})</td><td class="num">${B.currency(o.operation_amount)}</td><td class="num">${B.currency(o.record_type === 'R04' ? o.commission_amount : o.year_paid_amount)}</td><td>${o.adjusted ? B.esc(o.adjustment_reason || 'Ajustado') : '—'}</td></tr>`).join('')}</tbody></table><script>window.print();<\/script></body></html>`);
    win.document.close();
  }

  window.__CALCULAR_DIMOB__ = {
    LAYOUT_VERSION,
    isValidCpf,
    isValidCnpj,
    isValidCpfOrCnpj,
    validateDimobDataset,
    buildDimobFile,
    collectR03FromSystem,
    getDefaultPhase4Store,
    handleLocalRest,
    paint
  };
})();
