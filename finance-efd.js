// ============================================================================
// CalcuLar — Módulo Financeiro e Contábil — Fase 5: EFD-Contribuições
// SPED PIS/PASEP e COFINS — Leiaute COD_VER 006 (Guia Prático v1.35+)
// ============================================================================
(function () {
  'use strict';

  const LAYOUT_VERSION = 'COD_VER 006 · Guia Prático EFD-Contribuições v1.35+';

  const REGIME_PRESETS = {
    lucro_presumido: {
      label: 'Lucro Presumido (Cumulativo)',
      cod_inc_trib: '2',
      ind_apro_cred: '',
      cod_tipo_cont: '1',
      ind_reg_cum: '1', // 1 = Caixa (padrão imobiliário)
      default_cst_pis: '01',
      default_cst_cofins: '01',
      default_aliq_pis: 0.65,
      default_aliq_cofins: 3.00,
      darf_pis_code: '8109',
      darf_cofins_code: '2172'
    },
    lucro_real: {
      label: 'Lucro Real (Não Cumulativo)',
      cod_inc_trib: '1',
      ind_apro_cred: '1',
      cod_tipo_cont: '1',
      ind_reg_cum: '',
      default_cst_pis: '01',
      default_cst_cofins: '01',
      default_aliq_pis: 1.65,
      default_aliq_cofins: 7.60,
      darf_pis_code: '6912',
      darf_cofins_code: '5856'
    },
    ret_patrimonio_afetacao: {
      label: 'SPE / Patrimônio de Afetação (RET)',
      cod_inc_trib: '2',
      ind_apro_cred: '',
      cod_tipo_cont: '1',
      ind_reg_cum: '1',
      default_cst_pis: '06',
      default_cst_cofins: '06',
      default_aliq_pis: 0.00,
      default_aliq_cofins: 0.00,
      darf_pis_code: '8109',
      darf_cofins_code: '2172'
    },
    simples_nacional: {
      label: 'Simples Nacional (Dispensado de entrega — conferência apenas)',
      cod_inc_trib: '2',
      ind_apro_cred: '',
      cod_tipo_cont: '1',
      ind_reg_cum: '1',
      default_cst_pis: '49',
      default_cst_cofins: '49',
      default_aliq_pis: 0.00,
      default_aliq_cofins: 0.00,
      darf_pis_code: '8109',
      darf_cofins_code: '2172'
    }
  };

  const UNID_IMOB_LABELS = {
    '01': '01 · Terreno loteado / Lote',
    '02': '02 · Prédio residencial / Apartamento',
    '03': '03 · Sala / Prédio comercial',
    '04': '04 · Casa',
    '05': '05 · Outras unidades'
  };

  function onlyDigits(v) { return String(v || '').replace(/\D/g, ''); }

  function roundM(n) {
    const v = Number(n) || 0;
    const sign = v < 0 ? -1 : 1;
    return (sign * Math.floor(Math.abs(v) * 100 + 0.5 + 1e-9)) / 100;
  }

  function spedNum(v, decimals = 2) {
    const n = Number(v) || 0;
    return n.toFixed(decimals).replace('.', ',');
  }

  function spedDate(iso) {
    const s = String(iso || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
    return s.slice(8, 10) + s.slice(5, 7) + s.slice(0, 4);
  }

  function spedText(v, maxLen = 100) {
    return String(v ?? '').replace(/\|/g, ' ').replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
  }

  function spedLine(fields) {
    return '|' + fields.map(f => (f === null || f === undefined ? '' : String(f))).join('|') + '|';
  }

  function calcOperationTaxes(bc, aliqPis, aliqCofins) {
    const base = roundM(Math.max(0, Number(bc) || 0));
    const aPis = Math.max(0, Number(aliqPis) || 0);
    const aCof = Math.max(0, Number(aliqCofins) || 0);
    return {
      bc: base,
      vlPis: roundM(base * (aPis / 100)),
      vlCofins: roundM(base * (aCof / 100))
    };
  }

  // Parser de XML NF-e / NFS-e para importação no Registro F100
  function parseFiscalXml(xmlText) {
    const text = String(xmlText || '');
    const tag = (name) => {
      const m = text.match(new RegExp(`<${name}[^>]*>([^<]+)</${name}>`, 'i'));
      return m ? m[1].trim() : '';
    };
    const isNfe = /<nfeProc|<NFe/i.test(text);
    const isNfse = /<CompNfse|<Nfse|<InfNfse/i.test(text);
    if (!isNfe && !isNfse) throw new Error('Arquivo XML não reconhecido como NF-e ou NFS-e.');

    const infIdMatch = text.match(/Id=["']NFe(\d{44})["']/i);
    const key = tag('chNFe') || (infIdMatch ? infIdMatch[1] : '') || tag('Numero') || '';
    const dateRaw = tag('dhEmi') || tag('dEmi') || tag('DataEmissao') || '';
    const dateIso = /^\d{4}-\d{2}-\d{2}/.test(dateRaw) ? dateRaw.slice(0, 10) : new Date().toISOString().slice(0, 10);
    const amount = roundM(Number((tag('vNF') || tag('ValorServicos') || tag('ValorLiquidoNfse') || '0').replace(',', '.')));
    const doc = onlyDigits(tag('CNPJ') || tag('CPF'));
    const name = tag('xNome') || tag('RazaoSocial') || 'Participante XML';
    const desc = tag('xProd') || tag('Discriminacao') || (isNfe ? 'Nota Fiscal NF-e importada' : 'Nota Fiscal de Serviço NFS-e importada');

    if (!(amount > 0)) throw new Error('Valor total da nota (vNF / ValorServicos) não encontrado ou zerado no XML.');
    return {
      xmlType: isNfe ? 'NFe' : 'NFSe',
      xmlKey: key.slice(0, 44),
      operationDate: dateIso,
      amount,
      participantDoc: doc,
      participantName: name.slice(0, 100),
      description: desc.slice(0, 160)
    };
  }

  // --------------------------------------------------------------------------
  // 1. VALIDADOR PRÉ-EXPORTAÇÃO EFD-CONTRIBUIÇÕES
  // --------------------------------------------------------------------------
  function validateEfdDataset({ org, config, competenceYm, isRectifying = false, previousReceipt = '', operations = [] }) {
    const errors = [];
    const warnings = [];
    const D = window.__CALCULAR_DIMOB__;
    const isValidCnpj = D?.isValidCnpj || ((v) => onlyDigits(v).length === 14);
    const isValidCpf = D?.isValidCpf || ((v) => onlyDigits(v).length === 11);
    const isValidDoc = D?.isValidCpfOrCnpj || ((v) => [11, 14].includes(onlyDigits(v).length));

    if (!/^\d{4}-\d{2}$/.test(String(competenceYm || ''))) {
      errors.push({ scope: 'empresa', message: 'Competência inválida (use AAAA-MM).' });
    }
    if (!isValidCnpj(org?.cnpj)) {
      errors.push({ scope: 'empresa', message: 'CNPJ da empresa inválido ou ausente (Registro 0000 / 0140).' });
    }
    if (!String(org?.legal_name || org?.name || '').trim()) {
      errors.push({ scope: 'empresa', message: 'Razão social da empresa obrigatória (Registro 0000).' });
    }
    if (!/^[A-Z]{2}$/.test(String(org?.fiscal_uf || '').trim().toUpperCase())) {
      errors.push({ scope: 'empresa', message: 'UF da empresa obrigatória (2 letras, Registro 0000).' });
    }
    if (onlyDigits(config?.ibge_city_code_7).length !== 7) {
      errors.push({ scope: 'empresa', message: 'Código IBGE do município com 7 dígitos obrigatório no Registro 0000 (ex.: 3550308 para São Paulo).' });
    }
    if (config?.accountant_cpf && !isValidCpf(config.accountant_cpf)) {
      errors.push({ scope: 'empresa', message: 'CPF do contabilista (Registro 0100) possui dígito verificador inválido.' });
    }
    if (isRectifying && String(previousReceipt || '').trim().length < 20) {
      errors.push({ scope: 'empresa', message: 'Escrituração retificadora exige o recibo/hash da declaração anterior (41 caracteres no PVA).' });
    }

    if (org?.tax_regime === 'simples_nacional') {
      warnings.push({ scope: 'regime', message: 'Empresa no Simples Nacional é dispensada da entrega da EFD-Contribuições (IN RFB nº 1.252/2012, art. 5º). Arquivo gerado apenas para conferência.' });
    }
    if (org?.tax_regime === 'ret_patrimonio_afetacao') {
      warnings.push({ scope: 'regime', message: 'Regime RET / Patrimônio de Afetação: receitas sujeitas ao pagamento unificado (DARF 4095/1068) exigem conferência específica do contador no PVA (registros F205/F210 não são gerados automaticamente nesta versão).' });
    }

    const activeOps = (operations || []).filter(o => !o.excluded);
    if (!activeOps.length) {
      warnings.push({ scope: 'geral', message: `Nenhuma operação ativa na competência ${competenceYm}. O arquivo será gerado sem movimento no Bloco F.` });
    }

    const isCumulativeOnly = String(config?.cod_inc_trib || '2') === '2';

    activeOps.forEach((op, idx) => {
      const ref = `${op.record_type} #${idx + 1} (${op.development_name || op.contract_number || 'Operação'})`;
      const pushErr = (msg) => errors.push({ scope: 'operacao', opId: op.id, message: `${ref}: ${msg}` });

      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(op.operation_date || '').slice(0, 10))) pushErr('Data da operação inválida.');
      if (!/^\d{2}$/.test(String(op.cst_pis || ''))) pushErr('CST PIS inválido (deve ter 2 dígitos, ex.: 01, 06, 50).');
      if (!/^\d{2}$/.test(String(op.cst_cofins || ''))) pushErr('CST COFINS inválido (deve ter 2 dígitos).');
      if (op.participant_doc && !isValidDoc(op.participant_doc)) pushErr('CPF/CNPJ do participante/adquirente com dígito verificador inválido.');

      if (op.operation_nature === 'credito_insumo' && isCumulativeOnly) {
        pushErr('Crédito de PIS/COFINS não é permitido no regime exclusivamente cumulativo (COD_INC_TRIB = 2).');
      }
      if (op.record_type === 'F200') {
        if (!String(op.development_name || '').trim()) pushErr('Identificação do empreendimento obrigatória no F200.');
        if (!(Number(op.total_sale_amount) > 0)) pushErr('Valor total da venda (VL_TOT_VEND) deve ser maior que zero no F200.');
        if (!isValidDoc(op.participant_doc)) pushErr('CPF/CNPJ do adquirente obrigatório e válido no F200.');
      }

      // Conferência matemática PIS / COFINS
      const expPis = roundM(Number(op.bc_pis || 0) * (Number(op.aliq_pis || 0) / 100));
      const expCof = roundM(Number(op.bc_cofins || 0) * (Number(op.aliq_cofins || 0) / 100));
      if (Math.abs(expPis - Number(op.vl_pis || 0)) > 0.02) {
        pushErr(`Valor de PIS divergente da base × alíquota (esperado R$ ${expPis.toFixed(2)}, informado R$ ${Number(op.vl_pis || 0).toFixed(2)}).`);
      }
      if (Math.abs(expCof - Number(op.vl_cofins || 0)) > 0.02) {
        pushErr(`Valor de COFINS divergente da base × alíquota (esperado R$ ${expCof.toFixed(2)}, informado R$ ${Number(op.vl_cofins || 0).toFixed(2)}).`);
      }
    });

    return { ok: errors.length === 0, errors, warnings, activeCount: activeOps.length };
  }

  // --------------------------------------------------------------------------
  // 2. GERADOR OFICIAL EFD-CONTRIBUIÇÕES (SPED COD_VER 006 — BLOCOS 0, F, M, 9)
  // --------------------------------------------------------------------------
  function buildEfdFile({ org, config, competenceYm, isRectifying = false, previousReceipt = '', operations = [] }) {
    const [yStr, mStr] = String(competenceYm).split('-');
    const year = Number(yStr), month = Number(mStr);
    const dtIni = `${yStr}-${mStr}-01`;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const dtFin = `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`;
    const cnpj = onlyDigits(org?.cnpj).padStart(14, '0').slice(-14);
    const uf = String(org?.fiscal_uf || 'SP').toUpperCase().slice(0, 2);
    const codMun7 = onlyDigits(config?.ibge_city_code_7).padStart(7, '0').slice(-7);
    const codIncTrib = String(config?.cod_inc_trib || '2');
    const isNonCum = codIncTrib === '1';

    const activeOps = (operations || []).filter(o => !o.excluded);
    const f200Ops = activeOps.filter(o => o.record_type === 'F200');
    const f100Ops = activeOps.filter(o => o.record_type === 'F100');

    // Apuração consolidada Bloco M (Receitas vs Créditos básicos)
    let totalRevBc = 0, totalPisDeb = 0, totalCofDeb = 0;
    let totalCredBc = 0, totalPisCred = 0, totalCofCred = 0;
    const accountsUsed = new Set();

    activeOps.forEach(op => {
      if (op.accounting_code) accountsUsed.add(String(op.accounting_code));
      if (op.operation_nature === 'credito_insumo') {
        totalCredBc = roundM(totalCredBc + Number(op.bc_pis || 0));
        totalPisCred = roundM(totalPisCred + Number(op.vl_pis || 0));
        totalCofCred = roundM(totalCofCred + Number(op.vl_cofins || 0));
      } else {
        totalRevBc = roundM(totalRevBc + Number(op.bc_pis || 0));
        totalPisDeb = roundM(totalPisDeb + Number(op.vl_pis || 0));
        totalCofDeb = roundM(totalCofDeb + Number(op.vl_cofins || 0));
      }
    });

    const pisPayable = roundM(Math.max(0, totalPisDeb - totalPisCred));
    const cofPayable = roundM(Math.max(0, totalCofDeb - totalCofCred));
    const aliqPisRef = Number(config?.default_aliq_pis ?? (isNonCum ? 1.65 : 0.65));
    const aliqCofRef = Number(config?.default_aliq_cofins ?? (isNonCum ? 7.60 : 3.00));
    const codCont = isNonCum ? '01' : '51'; // Tabela 4.3.5: 01 = Não Cumulativo básico, 51 = Cumulativo básico

    const lines = [];

    // --- BLOCO 0 ---
    const b0Start = lines.length;
    // 0000: 14 campos oficiais COD_VER 006
    lines.push(spedLine([
      '0000', '006', isRectifying ? '1' : '0', '', isRectifying ? spedText(previousReceipt, 41) : '',
      spedDate(dtIni), spedDate(dtFin), spedText(org?.legal_name || org?.name, 100),
      cnpj, uf, codMun7, '', '00', '9'
    ]));
    lines.push(spedLine(['0001', '0']));
    if (config?.accountant_name && config?.accountant_cpf) {
      lines.push(spedLine([
        '0100', spedText(config.accountant_name, 100), onlyDigits(config.accountant_cpf),
        spedText(config.accountant_crc || '', 15), '', '', '', '', '', '', '', '',
        spedText(config.accountant_email || '', 60), codMun7
      ]));
    }
    // 0110: Regimes de apuração
    lines.push(spedLine([
      '0110', codIncTrib,
      codIncTrib === '2' ? '' : (config?.ind_apro_cred || '1'),
      config?.cod_tipo_cont || '1',
      codIncTrib === '1' ? '' : (config?.ind_reg_cum || '1')
    ]));
    // 0140: Estabelecimento Matriz
    lines.push(spedLine([
      '0140', 'MATRIZ', spedText(org?.legal_name || org?.name, 100), cnpj, uf, '', codMun7, spedText(org?.municipal_registration || '', 20), ''
    ]));
    // 0500: Plano de contas contábeis referenciadas
    [...accountsUsed].forEach(cta => {
      lines.push(spedLine(['0500', spedDate(dtIni), '04', 'A', '4', cta, `CONTA ${cta}`, '', '']));
    });
    lines.push(spedLine(['0990', lines.length - b0Start + 1]));

    // --- BLOCOS A, C, D (Sem movimento nesta geração — atividade imobiliária via Bloco F) ---
    lines.push(spedLine(['A001', '1']), spedLine(['A990', '2']));
    lines.push(spedLine(['C001', '1']), spedLine(['C990', '2']));
    lines.push(spedLine(['D001', '1']), spedLine(['D990', '2']));

    // --- BLOCO F (Atividade Imobiliária F200 + Demais Operações/Créditos F100) ---
    const bfStart = lines.length;
    if (activeOps.length) {
      lines.push(spedLine(['F001', '0']));
      lines.push(spedLine(['F010', cnpj]));

      // F100: Demais documentos e operações (receitas adicionais ou créditos básicos)
      f100Ops.forEach(op => {
        const indOperF100 = op.operation_nature === 'credito_insumo' ? '0' : '1';
        lines.push(spedLine([
          'F100', indOperF100, '', '', spedDate(op.operation_date),
          spedNum(op.period_received_amount || op.bc_pis),
          op.cst_pis, spedNum(op.bc_pis), spedNum(op.aliq_pis, 4), spedNum(op.vl_pis),
          op.cst_cofins, spedNum(op.bc_cofins), spedNum(op.aliq_cofins, 4), spedNum(op.vl_cofins),
          op.operation_nature === 'credito_insumo' ? '02' : '', // NAT_BC_CRED (02 = Bens utilizados como insumo)
          '0', spedText(op.accounting_code || '3.1.03.001', 60), '',
          spedText(op.unit_desc || op.notes || op.development_name || 'Operação F100', 120)
        ]));
      });

      // F200: Operações da Atividade Imobiliária — Unidade Imobiliária Vendida (22 campos oficiais)
      f200Ops.forEach(op => {
        const percRec = Number(op.total_sale_amount) > 0
          ? Math.min(100, roundM(((Number(op.accumulated_received_amount || 0) + Number(op.period_received_amount || 0)) / Number(op.total_sale_amount)) * 100))
          : 0;
        lines.push(spedLine([
          'F200',
          op.ind_oper || '0',
          op.unid_imob || '01',
          spedText(op.development_name, 90),
          spedText(op.unit_desc || 'UNIDADE', 90),
          spedText(op.contract_number || '', 90),
          onlyDigits(op.participant_doc),
          spedDate(op.operation_date),
          spedNum(op.total_sale_amount),
          spedNum(op.accumulated_received_amount || 0),
          spedNum(op.period_received_amount || op.bc_pis),
          op.cst_pis,
          spedNum(op.bc_pis),
          spedNum(op.aliq_pis, 4),
          spedNum(op.vl_pis),
          op.cst_cofins,
          spedNum(op.bc_cofins),
          spedNum(op.aliq_cofins, 4),
          spedNum(op.vl_cofins),
          spedNum(percRec, 2),
          '1', // IND_NAT_EMP: 1 = Consórcio/Incorporação/Loteamento próprio
          spedText(op.notes || '', 90)
        ]));
      });
    } else {
      lines.push(spedLine(['F001', '1']));
    }
    lines.push(spedLine(['F990', lines.length - bfStart + 1]));

    // --- BLOCO I (Sem movimento) ---
    lines.push(spedLine(['I001', '1']), spedLine(['I990', '2']));

    // --- BLOCO M (Apuração PIS/PASEP e COFINS) ---
    const bmStart = lines.length;
    lines.push(spedLine(['M001', '0']));

    // Créditos PIS (M100/M105) se regime não cumulativo com créditos
    if (isNonCum && totalPisCred > 0) {
      lines.push(spedLine([
        'M100', '101', '0', spedNum(totalCredBc), spedNum(aliqPisRef, 4), '', '',
        spedNum(totalPisCred), '0,00', '0,00', spedNum(totalPisCred), '0', spedNum(totalPisCred), '0,00'
      ]));
      lines.push(spedLine([
        'M105', '02', '50', spedNum(totalCredBc), '0,00', spedNum(totalCredBc), spedNum(totalCredBc), '', '', 'Créditos básicos insumos/despesas'
      ]));
    }

    // M200: Consolidação PIS (12 campos)
    lines.push(spedLine([
      'M200',
      isNonCum ? spedNum(totalPisDeb) : '0,00',
      isNonCum ? spedNum(totalPisCred) : '0,00',
      '0,00',
      isNonCum ? spedNum(pisPayable) : '0,00',
      '0,00', '0,00',
      isNonCum ? spedNum(pisPayable) : '0,00',
      isNonCum ? '0,00' : spedNum(totalPisDeb),
      '0,00', '0,00',
      isNonCum ? '0,00' : spedNum(pisPayable),
      spedNum(pisPayable)
    ]));
    if (pisPayable > 0) {
      lines.push(spedLine(['M205', isNonCum ? '08' : '12', config?.darf_pis_code || (isNonCum ? '6912' : '8109'), spedNum(pisPayable)]));
    }
    if (totalRevBc > 0) {
      lines.push(spedLine([
        'M210', codCont, spedNum(totalRevBc), spedNum(totalRevBc), '0,00', '0,00', spedNum(totalRevBc),
        spedNum(aliqPisRef, 4), '', '', spedNum(totalPisDeb), '0,00', '0,00', '0,00', '0,00', spedNum(totalPisDeb)
      ]));
    }

    // Créditos COFINS (M500/M505) se regime não cumulativo com créditos
    if (isNonCum && totalCofCred > 0) {
      lines.push(spedLine([
        'M500', '101', '0', spedNum(totalCredBc), spedNum(aliqCofRef, 4), '', '',
        spedNum(totalCofCred), '0,00', '0,00', spedNum(totalCofCred), '0', spedNum(totalCofCred), '0,00'
      ]));
      lines.push(spedLine([
        'M505', '02', '50', spedNum(totalCredBc), '0,00', spedNum(totalCredBc), spedNum(totalCredBc), '', '', 'Créditos básicos insumos/despesas'
      ]));
    }

    // M600: Consolidação COFINS (12 campos)
    lines.push(spedLine([
      'M600',
      isNonCum ? spedNum(totalCofDeb) : '0,00',
      isNonCum ? spedNum(totalCofCred) : '0,00',
      '0,00',
      isNonCum ? spedNum(cofPayable) : '0,00',
      '0,00', '0,00',
      isNonCum ? spedNum(cofPayable) : '0,00',
      isNonCum ? '0,00' : spedNum(totalCofDeb),
      '0,00', '0,00',
      isNonCum ? '0,00' : spedNum(cofPayable),
      spedNum(cofPayable)
    ]));
    if (cofPayable > 0) {
      lines.push(spedLine(['M605', isNonCum ? '08' : '12', config?.darf_cofins_code || (isNonCum ? '5856' : '2172'), spedNum(cofPayable)]));
    }
    if (totalRevBc > 0) {
      lines.push(spedLine([
        'M610', codCont, spedNum(totalRevBc), spedNum(totalRevBc), '0,00', '0,00', spedNum(totalRevBc),
        spedNum(aliqCofRef, 4), '', '', spedNum(totalCofDeb), '0,00', '0,00', '0,00', '0,00', spedNum(totalCofDeb)
      ]));
    }
    lines.push(spedLine(['M990', lines.length - bmStart + 1]));

    // --- BLOCOS P e 1 (Sem movimento) ---
    lines.push(spedLine(['P001', '1']), spedLine(['P990', '2']));
    lines.push(spedLine(['1001', '1']), spedLine(['1990', '2']));

    // --- BLOCO 9 (Controle e Totalização Exata) ---
    const b9Start = lines.length;
    lines.push(spedLine(['9001', '0']));
    const counts = new Map();
    for (const l of lines) {
      const reg = l.split('|')[1];
      counts.set(reg, (counts.get(reg) || 0) + 1);
    }
    // Inclui os próprios registros do bloco 9 (9900, 9990, 9999)
    const distinctRegs = counts.size + 3; // + 9900, 9990, 9999
    counts.set('9900', distinctRegs);
    counts.set('9990', 1);
    counts.set('9999', 1);

    for (const [reg, qty] of counts.entries()) {
      lines.push(spedLine(['9900', reg, String(qty)]));
    }
    lines.push(spedLine(['9990', lines.length - b9Start + 2])); // +1 para 9990 e +1 para 9999
    lines.push(spedLine(['9999', lines.length + 1]));

    // Auto-verificação estrutural SPED
    const allPipes = lines.every(l => l.startsWith('|') && l.endsWith('|'));
    const last9999Count = Number(lines[lines.length - 1].split('|')[2]);
    const sum9900 = lines.filter(l => l.startsWith('|9900|')).reduce((s, l) => s + Number(l.split('|')[3]), 0);
    const structureOk = allPipes && last9999Count === lines.length && sum9900 === lines.length;

    return {
      layoutVersion: LAYOUT_VERSION,
      filename: `EFD_CONTRIB_${cnpj}_${yStr}${mStr}${isRectifying ? '_RETIF' : ''}.txt`,
      content: lines.join('\r\n') + '\r\n',
      linesCount: lines.length,
      structureOk,
      totals: {
        f200Count: f200Ops.length,
        f100Count: f100Ops.length,
        totalRevBc,
        totalCredBc,
        totalPisDeb,
        totalPisCred,
        pisPayable,
        totalCofDeb,
        totalCofCred,
        cofPayable
      }
    };
  }

  // Importação automática da competência (parcelas recebidas / faturadas -> F200)
  function collectF200FromSystem({ org, config, competenceYm, receivables = [], deals = [], units = [], customers = [], existingOps = [] }) {
    const existingRecIds = new Set((existingOps || []).filter(o => o.competence_ym === competenceYm && o.source_receivable_id).map(o => String(o.source_receivable_id)));
    const devMap = Object.fromEntries(deals.map(d => [String(d.id), d]));
    const unitMap = Object.fromEntries(units.map(u => [String(u.id), u]));
    const custMap = Object.fromEntries(customers.map(c => [String(c.id), c]));
    const isCaixa = String(config?.ind_reg_cum || '1') === '1';

    const gathered = [];
    for (const ar of receivables) {
      if (['cancelada', 'renegociada'].includes(ar.status)) continue;
      if (existingRecIds.has(String(ar.id))) continue;

      const dtRef = isCaixa ? (ar.received_at || '') : (ar.competence_date || ar.due_date || '');
      if (!dtRef.startsWith(competenceYm)) continue;
      const baseAmt = roundM(isCaixa ? Number(ar.amount_received || 0) : Number(ar.amount_original || 0));
      if (!(baseAmt > 0)) continue;

      const dev = devMap[String(ar.development_id)] || {};
      const unit = unitMap[String(ar.unit_id)] || {};
      const cust = custMap[String(ar.customer_id)] || {};
      const taxes = calcOperationTaxes(baseAmt, config?.default_aliq_pis ?? 0.65, config?.default_aliq_cofins ?? 3.00);

      gathered.push({
        organization_id: org.id,
        competence_ym: competenceYm,
        record_type: 'F200',
        operation_nature: 'receita_venda_imovel',
        source_receivable_id: ar.id,
        development_id: ar.development_id || null,
        unit_id: ar.unit_id || null,
        ind_oper: dev.stage === 'pronto' || dev.stage === 'entregue' ? '0' : '1',
        unid_imob: unit.category === 'lote' ? '01' : unit.category === 'apartamento' ? '02' : unit.category === 'casa' ? '04' : '01',
        development_name: dev.name || 'Empreendimento',
        unit_desc: unit.unit_number ? `${unit.block ? 'Q.' + unit.block + ' ' : ''}Unid. ${unit.unit_number}` : ar.description.slice(0, 60),
        contract_number: ar.document_number || String(ar.contract_id || ar.id).slice(0, 12),
        participant_doc: cust.cpf || '',
        participant_name: cust.name || 'Adquirente',
        operation_date: dtRef.slice(0, 10),
        total_sale_amount: roundM(unit.base_price || baseAmt),
        accumulated_received_amount: 0,
        period_received_amount: baseAmt,
        cst_pis: config?.default_cst_pis || '01',
        bc_pis: taxes.bc,
        aliq_pis: Number(config?.default_aliq_pis ?? 0.65),
        vl_pis: taxes.vlPis,
        cst_cofins: config?.default_cst_cofins || '01',
        bc_cofins: taxes.bc,
        aliq_cofins: Number(config?.default_aliq_cofins ?? 3.00),
        vl_cofins: taxes.vlCofins,
        accounting_code: '3.1.01.001',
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
  function getDefaultPhase5Store(todayIso) {
    const ym = String(todayIso || '2026-12-04').slice(0, 7);
    return {
      efd_fiscal_configs: {
        organization_id: 'admin-org',
        cod_inc_trib: '2',
        ind_apro_cred: '',
        cod_tipo_cont: '1',
        ind_reg_cum: '1',
        default_cst_pis: '01',
        default_cst_cofins: '01',
        default_aliq_pis: 0.65,
        default_aliq_cofins: 3.00,
        darf_pis_code: '8109',
        darf_cofins_code: '2172',
        ibge_city_code_7: '3550308', // São Paulo IBGE 7 dígitos
        accountant_name: 'Dr. Marcos Contador (Teste)',
        accountant_cpf: '529.982.247-25',
        accountant_crc: '1SP999999/O-0',
        accountant_email: 'contador@exemplocontabil.exemplo'
      },
      efd_operations: [
        {
          id: 'efdop-1',
          organization_id: 'admin-org',
          competence_ym: ym,
          record_type: 'F200',
          operation_nature: 'receita_venda_imovel',
          development_id: 'dev-1',
          ind_oper: '1',
          unid_imob: '01',
          development_name: 'Residencial Jardins do Sol',
          unit_desc: 'Quadra A · Lote 01',
          contract_number: 'CT0101',
          participant_doc: '529.982.247-25',
          participant_name: 'Carlos Eduardo Silva (Teste)',
          operation_date: `${ym}-04`,
          total_sale_amount: 185000.00,
          accumulated_received_amount: 40050.00,
          period_received_amount: 2450.00,
          cst_pis: '01',
          bc_pis: 2450.00,
          aliq_pis: 0.65,
          vl_pis: 15.93,
          cst_cofins: '01',
          bc_cofins: 2450.00,
          aliq_cofins: 3.00,
          vl_cofins: 73.50,
          accounting_code: '3.1.01.001',
          excluded: false,
          created_at: '2026-12-01T10:00:00Z'
        },
        {
          id: 'efdop-2',
          organization_id: 'admin-org',
          competence_ym: ym,
          record_type: 'F200',
          operation_nature: 'receita_venda_imovel',
          development_id: 'dev-2',
          ind_oper: '1',
          unid_imob: '01',
          development_name: 'Condomínio Villa Natura Reserve',
          unit_desc: 'Lote 12',
          contract_number: 'CT0212',
          participant_doc: '529.982.247-25',
          participant_name: 'Fernanda Costa Oliveira (Teste)',
          operation_date: `${ym}-02`,
          total_sale_amount: 320000.00,
          accumulated_received_amount: 35000.00,
          period_received_amount: 35000.00,
          cst_pis: '01',
          bc_pis: 35000.00,
          aliq_pis: 0.65,
          vl_pis: 227.50,
          cst_cofins: '01',
          bc_cofins: 35000.00,
          aliq_cofins: 3.00,
          vl_cofins: 1050.00,
          accounting_code: '3.1.01.001',
          excluded: false,
          created_at: '2026-12-02T10:00:00Z'
        }
      ],
      efd_declarations: []
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };

    if (urlPath === 'efd_fiscal_configs') {
      if (method === 'GET') return store.efd_fiscal_configs ? [store.efd_fiscal_configs] : [];
      if (method === 'POST' || method === 'PATCH') {
        store.efd_fiscal_configs = { ...(store.efd_fiscal_configs || {}), ...body, organization_id: store.org.id, updated_at: new Date().toISOString() };
        saveAdminStore(store);
        return [store.efd_fiscal_configs];
      }
    }

    if (urlPath === 'efd_operations') {
      const arr = ensureArr('efd_operations');
      if (method === 'GET') return [...arr];
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          const row = { id: 'efdop-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), organization_id: store.org.id, created_at: new Date().toISOString(), ...it };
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
        store.efd_operations = arr.filter(x => String(x.id) !== String(id));
        saveAdminStore(store);
        return [];
      }
    }

    if (urlPath === 'efd_declarations') {
      const arr = ensureArr('efd_declarations');
      if (method === 'GET') return [...arr];
      if (method === 'POST') {
        const row = { id: 'efddec-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), organization_id: store.org.id, generated_at: new Date().toISOString(), ...body };
        arr.unshift(row);
        saveAdminStore(store);
        return [row];
      }
      throw Error('Arquivos EFD-Contribuições gerados pertencem ao histórico fiscal imutável e não podem ser alterados ou excluídos.');
    }
    return undefined;
  }

  // --------------------------------------------------------------------------
  // 4. INTERFACE DA SUB-ABA EFD-CONTRIBUIÇÕES (DENTRO DE financeFiscalView)
  // --------------------------------------------------------------------------
  let uiMounted = false;
  let cfgHydratedOrgId = null;

  function ensureMounted() {
    const container = document.getElementById('finEfdContainer');
    if (!container || uiMounted) return;
    uiMounted = true;
    container.className = '';
    container.innerHTML = `
      <div class="message warn" style="margin-bottom:14px;border-color:#f59e0b;background:#fffbeb;color:#78350f">
        <b>⚠️ Aviso de responsabilidade fiscal e escopo coberto (${LAYOUT_VERSION}):</b>
        O CalcuLar auxilia na geração e conferência dos <b>Blocos 0, F (F200 vendas de lotes/imóveis e F100 demais receitas/créditos básicos), M (apuração PIS/COFINS) e 9</b> para <b>Lucro Presumido (Cumulativo)</b> e <b>Lucro Real (Não Cumulativo básico)</b>.
        <b>Fora do escopo automático desta versão:</b> custos incorridos/orçados <code>F205/F210</code>, rateio proporcional <code>0111</code>, blocos detalhados de mercadorias/serviços <code>A/C/D</code>, guia unificada RET <code>DARF 4095/1068</code> e Simples Nacional (dispensado de entrega).
        <b>Este sistema não substitui o contador</b> — valide obrigatoriamente no <b>PVA EFD-Contribuições (SPED)</b> antes da transmissão.
      </div>

      <div class="card cardpad" style="margin-bottom:14px">
        <div class="section-head">
          <div><h2>1. Parâmetros Fiscais PIS/COFINS e Competência (Registros 0000 / 0100 / 0110)</h2><p>Os padrões são sugeridos conforme o regime tributário da empresa, com ajuste fino por operação.</p></div>
          <div class="actions">
            <button type="button" class="btn small" id="btnEfdApplyPreset">⚡ Aplicar padrão do regime</button>
            <button type="button" class="btn small primary" id="btnEfdSaveCfg">Salvar parâmetros</button>
          </div>
        </div>
        <div class="grid">
          <div class="field col2"><label for="efdComp">Competência (AAAA-MM) *</label><input id="efdComp" type="month"></div>
          <div class="field col3"><label for="efdIncTrib">Incidência Tributária (0110)</label>
            <select id="efdIncTrib">
              <option value="2">2 · Cumulativo (Lucro Presumido)</option>
              <option value="1">1 · Não Cumulativo (Lucro Real)</option>
              <option value="3">3 · Cumulativo e Não Cumulativo</option>
            </select>
          </div>
          <div class="field col2"><label for="efdRegCum">Critério Cumulativo</label>
            <select id="efdRegCum"><option value="1">1 · Regime de Caixa</option><option value="2">2 · Competência</option><option value="9">9 · Outro</option></select>
          </div>
          <div class="field col2"><label for="efdIbge7">Cód. IBGE (7 dígitos) *</label><input id="efdIbge7" maxlength="7" placeholder="3550308"></div>
          <div class="field col3"><label for="efdRect">Tipo de Escrituração</label>
            <select id="efdRect"><option value="0">0 · Original</option><option value="1">1 · Retificadora</option></select>
          </div>
          <div class="field col2"><label for="efdCstPis">CST PIS padrão</label><input id="efdCstPis" maxlength="2" value="01"></div>
          <div class="field col2"><label for="efdAliqPis">Alíq. PIS (%)</label><input id="efdAliqPis" type="number" step="0.01" value="0.65"></div>
          <div class="field col2"><label for="efdCstCof">CST COFINS padrão</label><input id="efdCstCof" maxlength="2" value="01"></div>
          <div class="field col2"><label for="efdAliqCof">Alíq. COFINS (%)</label><input id="efdAliqCof" type="number" step="0.01" value="3.00"></div>
          <div class="field col2"><label for="efdDarfPis">DARF PIS</label><input id="efdDarfPis" value="8109"></div>
          <div class="field col2"><label for="efdDarfCof">DARF COFINS</label><input id="efdDarfCof" value="2172"></div>
          <div class="field col4"><label for="efdAccName">Contador (Registro 0100 — opc.)</label><input id="efdAccName" placeholder="Nome do contabilista"></div>
          <div class="field col3"><label for="efdAccCpf">CPF Contador</label><input id="efdAccCpf" placeholder="000.000.000-00"></div>
          <div class="field col2"><label for="efdAccCrc">CRC</label><input id="efdAccCrc" placeholder="1SP000000/O-0"></div>
          <div class="field col3"><label for="efdPrevHash">Recibo Anterior (se Retificadora)</label><input id="efdPrevHash" maxlength="41"></div>
        </div>
      </div>

      <div class="fin-kpi-grid" id="efdKpis"></div>
      <div id="efdValidationBox" style="margin-bottom:14px"></div>

      <div class="card cardpad" style="margin-bottom:14px">
        <div class="section-head">
          <div><h2>2. Operações da Competência (F200 Atividade Imobiliária & F100 Outras Receitas / Créditos)</h2><p>Importe recebimentos de lotes, importe XML de NF-e/NFS-e ou ajuste CST e alíquota por operação.</p></div>
          <div class="actions">
            <button type="button" class="btn small" id="btnEfdCollect">🔄 Importar do CalcuLar</button>
            <label class="btn small" style="margin:0;cursor:pointer">📥 Importar XML NF-e/NFS-e<input type="file" id="efdXmlFile" accept=".xml" style="display:none"></label>
            <button type="button" class="btn small" id="btnEfdAddOp">＋ Adicionar operação</button>
            <button type="button" class="btn small" id="btnEfdPdf">🖨️ Conferência PDF</button>
            <button type="button" class="btn small primary" id="btnEfdGenerate">📄 Gerar EFD-Contribuições (.txt)</button>
          </div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead>
              <tr><th>Reg. / Natureza</th><th>Data / Empreendimento</th><th>Participante</th><th>Base de Cálculo</th><th>PIS (CST / Alíq / Valor)</th><th>COFINS (CST / Alíq / Valor)</th><th>Ações</th></tr>
            </thead>
            <tbody id="efdOpsRows"></tbody>
          </table>
        </div>
      </div>

      <div class="card cardpad">
        <div class="section-head"><div><h2>3. Histórico Imutável por Competência</h2><p>Todas as gerações ficam preservadas sem sobrescrever arquivos anteriores.</p></div></div>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Competência / Versão</th><th>Gerado em / Usuário</th><th>Leiaute / SHA-256</th><th>Base Receitas</th><th>PIS a Recolher</th><th>COFINS a Recolher</th><th>Ações</th></tr></thead>
            <tbody id="efdHistoryRows"></tbody>
          </table>
        </div>
      </div>
    `;

    ['efdComp', 'efdIncTrib', 'efdRegCum', 'efdIbge7', 'efdRect', 'efdCstPis', 'efdAliqPis', 'efdCstCof', 'efdAliqCof', 'efdDarfPis', 'efdDarfCof', 'efdAccName', 'efdAccCpf', 'efdAccCrc', 'efdPrevHash'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.onchange = () => paint();
    });
    document.getElementById('btnEfdApplyPreset').onclick = () => applyRegimePreset();
    document.getElementById('btnEfdSaveCfg').onclick = () => saveEfdConfig();
    document.getElementById('btnEfdCollect').onclick = () => handleCollectF200();
    document.getElementById('efdXmlFile').onchange = (e) => handleImportXml(e.target.files?.[0]);
    document.getElementById('btnEfdAddOp').onclick = () => openEfdOpModal(null);
    document.getElementById('btnEfdPdf').onclick = () => printEfdConferencePdf();
    document.getElementById('btnEfdGenerate').onclick = () => handleGenerateEfdFile();
  }

  function readFormConfig(baseCfg) {
    return {
      ...(baseCfg || {}),
      cod_inc_trib: document.getElementById('efdIncTrib')?.value || baseCfg?.cod_inc_trib || '2',
      ind_reg_cum: document.getElementById('efdRegCum')?.value || baseCfg?.ind_reg_cum || '1',
      ibge_city_code_7: onlyDigits(document.getElementById('efdIbge7')?.value || baseCfg?.ibge_city_code_7 || '').slice(0, 7),
      default_cst_pis: (document.getElementById('efdCstPis')?.value || '01').padStart(2, '0').slice(0, 2),
      default_aliq_pis: Number(document.getElementById('efdAliqPis')?.value || 0),
      default_cst_cofins: (document.getElementById('efdCstCof')?.value || '01').padStart(2, '0').slice(0, 2),
      default_aliq_cofins: Number(document.getElementById('efdAliqCof')?.value || 0),
      darf_pis_code: document.getElementById('efdDarfPis')?.value.trim() || '8109',
      darf_cofins_code: document.getElementById('efdDarfCof')?.value.trim() || '2172',
      accountant_name: document.getElementById('efdAccName')?.value.trim() || null,
      accountant_cpf: document.getElementById('efdAccCpf')?.value.trim() || null,
      accountant_crc: document.getElementById('efdAccCrc')?.value.trim() || null
    };
  }

  function applyRegimePreset() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const regime = B.getContext().org?.tax_regime || 'lucro_presumido';
    const p = REGIME_PRESETS[regime] || REGIME_PRESETS.lucro_presumido;
    document.getElementById('efdIncTrib').value = p.cod_inc_trib;
    if (p.ind_reg_cum) document.getElementById('efdRegCum').value = p.ind_reg_cum;
    document.getElementById('efdCstPis').value = p.default_cst_pis;
    document.getElementById('efdAliqPis').value = String(p.default_aliq_pis);
    document.getElementById('efdCstCof').value = p.default_cst_cofins;
    document.getElementById('efdAliqCof').value = String(p.default_aliq_cofins);
    document.getElementById('efdDarfPis').value = p.darf_pis_code;
    document.getElementById('efdDarfCof').value = p.darf_cofins_code;
    paint();
    B.toast(`Parâmetros preenchidos para ${p.label}.`);
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !B.hasFinancialAccess()) return;
    ensureMounted();
    const ctx = B.getContext();
    const { org, efdConfig, efdOperations = [], efdDeclarations = [] } = ctx;
    const { esc, currency, fmtDateBr } = B;
    const isAdmin = B.hasFinancialAdmin();

    if (!document.getElementById('efdComp').value) {
      document.getElementById('efdComp').value = B.getBrasiliaDateIso().slice(0, 7);
    }
    if (cfgHydratedOrgId !== org.id && efdConfig) {
      cfgHydratedOrgId = org.id;
      document.getElementById('efdIncTrib').value = efdConfig.cod_inc_trib || '2';
      document.getElementById('efdRegCum').value = efdConfig.ind_reg_cum || '1';
      document.getElementById('efdIbge7').value = efdConfig.ibge_city_code_7 || '';
      document.getElementById('efdCstPis').value = efdConfig.default_cst_pis || '01';
      document.getElementById('efdAliqPis').value = String(efdConfig.default_aliq_pis ?? 0.65);
      document.getElementById('efdCstCof').value = efdConfig.default_cst_cofins || '01';
      document.getElementById('efdAliqCof').value = String(efdConfig.default_aliq_cofins ?? 3.00);
      document.getElementById('efdDarfPis').value = efdConfig.darf_pis_code || '8109';
      document.getElementById('efdDarfCof').value = efdConfig.darf_cofins_code || '2172';
      document.getElementById('efdAccName').value = efdConfig.accountant_name || '';
      document.getElementById('efdAccCpf').value = efdConfig.accountant_cpf || '';
      document.getElementById('efdAccCrc').value = efdConfig.accountant_crc || '';
    }

    ['btnEfdApplyPreset', 'btnEfdSaveCfg', 'btnEfdCollect', 'btnEfdAddOp', 'btnEfdGenerate'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', !isAdmin);
    });

    const compYm = document.getElementById('efdComp').value || B.getBrasiliaDateIso().slice(0, 7);
    const isRect = document.getElementById('efdRect').value === '1';
    const prevHash = document.getElementById('efdPrevHash').value || '';
    const cfgNow = readFormConfig(efdConfig);
    const opsComp = efdOperations.filter(o => o.competence_ym === compYm);
    const valRes = validateEfdDataset({ org, config: cfgNow, competenceYm: compYm, isRectifying: isRect, previousReceipt: prevHash, operations: opsComp });
    const previewBuild = buildEfdFile({ org, config: cfgNow, competenceYm: compYm, isRectifying: isRect, previousReceipt: prevHash, operations: opsComp });
    const t = previewBuild.totals;

    document.getElementById('efdKpis').innerHTML = `
      <div class="fin-kpi"><span>Base Receitas (${esc(compYm)})</span><strong>${currency(t.totalRevBc)}</strong><small>F200: ${t.f200Count} · F100: ${t.f100Count}</small></div>
      <div class="fin-kpi info"><span>PIS a Recolher (DARF ${esc(cfgNow.darf_pis_code)})</span><strong>${currency(t.pisPayable)}</strong><small>Déb. ${currency(t.totalPisDeb)} − Créd. ${currency(t.totalPisCred)}</small></div>
      <div class="fin-kpi info"><span>COFINS a Recolher (DARF ${esc(cfgNow.darf_cofins_code)})</span><strong>${currency(t.cofPayable)}</strong><small>Déb. ${currency(t.totalCofDeb)} − Créd. ${currency(t.totalCofCred)}</small></div>
      <div class="fin-kpi ${valRes.errors.length ? 'danger' : 'success'}"><span>Pendências SPED</span><strong>${valRes.errors.length}</strong><small>Total linhas SPED: ${previewBuild.linesCount}</small></div>
    `;

    const vBox = document.getElementById('efdValidationBox');
    if (valRes.errors.length) {
      vBox.innerHTML = `<div class="message warn" style="border-color:#fca5a5;background:#fef2f2;color:#991b1b">
        <b>🚫 ${valRes.errors.length} erro(s) impedindo a exportação da EFD-Contribuições:</b>
        <ul style="margin:6px 0 0;padding-left:18px">${valRes.errors.map(e => `<li>${esc(e.message)}</li>`).join('')}</ul>
      </div>`;
    } else {
      vBox.innerHTML = `<div class="message success">✓ Estrutura SPED <b>COD_VER 006</b> validada (${previewBuild.linesCount} linhas, totalizadores <code>9900</code> e <code>9999</code> conferidos). Submeta o arquivo ao contador para validação no PVA SPED.${valRes.warnings.length ? '<br>' + valRes.warnings.map(w => `<span class="mini">⚠️ ${esc(w.message)}</span>`).join('<br>') : ''}</div>`;
    }

    document.getElementById('efdOpsRows').innerHTML = opsComp.length ? opsComp.map(op => `
      <tr style="${op.excluded ? 'opacity:.55;background:#f8fafc' : ''}">
        <td><span class="tag ${op.operation_nature === 'credito_insumo' ? '' : 'blue'}">${esc(op.record_type)}</span><br><span class="mini">${op.operation_nature === 'credito_insumo' ? 'Crédito' : op.operation_nature === 'outra_receita' ? 'Outra Rec.' : 'Venda Imóvel'}</span></td>
        <td><strong>${fmtDateBr(op.operation_date)}</strong><br><span class="mini">${esc(op.development_name || '—')} · ${esc(op.unit_desc || '')}</span></td>
        <td>${esc(op.participant_name || '—')}<br><span class="mini">${esc(op.participant_doc || '—')}</span></td>
        <td><strong>${currency(op.bc_pis)}</strong></td>
        <td>CST <code>${esc(op.cst_pis)}</code> · ${Number(op.aliq_pis).toFixed(2)}%<br><b>${currency(op.vl_pis)}</b></td>
        <td>CST <code>${esc(op.cst_cofins)}</code> · ${Number(op.aliq_cofins).toFixed(2)}%<br><b>${currency(op.vl_cofins)}</b></td>
        <td>
          ${isAdmin ? `<div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="btn small" data-efd-edit="${op.id}">Editar</button>
            <button type="button" class="btn small ${op.excluded ? '' : 'danger'}" data-efd-toggle="${op.id}">${op.excluded ? 'Incluir' : 'Ignorar'}</button>
          </div>` : '<span class="mini">Leitura</span>'}
        </td>
      </tr>`).join('') : `<tr><td colspan="7" class="empty">Nenhuma operação na competência ${esc(compYm)}. Clique em <b>🔄 Importar do CalcuLar</b>, <b>📥 Importar XML</b> ou <b>＋ Adicionar operação</b>.</td></tr>`;

    document.querySelectorAll('[data-efd-edit]').forEach(b => b.onclick = () => openEfdOpModal(b.dataset.efdEdit));
    document.querySelectorAll('[data-efd-toggle]').forEach(b => b.onclick = async () => {
      const op = efdOperations.find(x => String(x.id) === String(b.dataset.efdToggle));
      if (!op) return;
      await B.rest(`efd_operations?id=eq.${encodeURIComponent(op.id)}&organization_id=eq.${encodeURIComponent(org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ excluded: !op.excluded })
      });
      await B.refreshView();
    });

    document.getElementById('efdHistoryRows').innerHTML = efdDeclarations.length ? efdDeclarations.map(d => `<tr>
      <td><strong>${esc(d.competence_ym)}</strong> · <span class="tag blue">v${d.version}</span> ${d.is_rectifying ? '<span class="tag amber">Retif.</span>' : ''}</td>
      <td>${new Date(d.generated_at).toLocaleString('pt-BR')}<br><span class="mini">${esc(d.generated_by_label || '—')}</span></td>
      <td class="mini">${esc(d.layout_version)}<br><code>${esc((d.file_sha256 || '').slice(0, 12))}</code></td>
      <td>${currency(d.total_revenue_bc)}</td>
      <td><b>${currency(d.total_pis_payable)}</b></td>
      <td><b>${currency(d.total_cofins_payable)}</b></td>
      <td><button type="button" class="btn small primary" data-efd-dl="${d.id}">⬇ .TXT SPED</button></td>
    </tr>`).join('') : '<tr><td colspan="7" class="empty">Nenhum arquivo EFD-Contribuições gerado ainda.</td></tr>';

    document.querySelectorAll('[data-efd-dl]').forEach(b => b.onclick = () => {
      const decl = efdDeclarations.find(x => String(x.id) === String(b.dataset.efdDl));
      if (!decl) return;
      const blob = new Blob([decl.file_content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = decl.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    });
  }

  async function saveEfdConfig() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B.hasFinancialAdmin()) return;
    const org = B.getContext().org;
    const payload = { ...readFormConfig(B.getContext().efdConfig), organization_id: org.id, updated_by: B.getContext().user.id };
    await B.rest('efd_fiscal_configs?on_conflict=organization_id', {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(payload)
    });
    await B.refreshView();
    B.toast('Parâmetros fiscais EFD-Contribuições salvos.');
  }

  async function handleCollectF200() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const compYm = document.getElementById('efdComp').value || B.getBrasiliaDateIso().slice(0, 7);
    const items = collectF200FromSystem({
      org: ctx.org,
      config: readFormConfig(ctx.efdConfig),
      competenceYm: compYm,
      receivables: ctx.receivables,
      deals: ctx.deals,
      units: ctx.units,
      customers: ctx.customers,
      existingOps: ctx.efdOperations
    });
    if (!items.length) { B.toast(`Nenhuma receita imobiliária nova encontrada para ${compYm}.`); return; }
    await B.rest('efd_operations?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(items) });
    await B.refreshView();
    B.toast(`${items.length} operação(ões) F200 importada(s) para ${compYm}.`);
  }

  async function handleImportXml(file) {
    if (!file) return;
    const B = window.__CALCULAR_APP_BRIDGE__;
    try {
      const parsed = parseFiscalXml(await file.text());
      const ctx = B.getContext();
      const cfg = readFormConfig(ctx.efdConfig);
      const compYm = document.getElementById('efdComp').value || parsed.operationDate.slice(0, 7);
      const isCredit = cfg.cod_inc_trib === '1' && confirm('Deseja importar este XML como CRÉDITO de insumo (Lucro Real)? Clique Cancelar para importar como RECEITA (F100).');
      const taxes = calcOperationTaxes(parsed.amount, cfg.default_aliq_pis, cfg.default_aliq_cofins);
      await B.rest('efd_operations?select=*', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          organization_id: ctx.org.id,
          competence_ym: compYm,
          record_type: 'F100',
          operation_nature: isCredit ? 'credito_insumo' : 'outra_receita',
          ind_oper: isCredit ? '0' : '1',
          development_name: `${parsed.xmlType} XML`,
          unit_desc: parsed.description,
          contract_number: parsed.xmlKey.slice(-12) || 'XML',
          participant_doc: parsed.participantDoc,
          participant_name: parsed.participantName,
          operation_date: parsed.operationDate,
          total_sale_amount: parsed.amount,
          period_received_amount: parsed.amount,
          cst_pis: isCredit ? '50' : cfg.default_cst_pis,
          bc_pis: taxes.bc,
          aliq_pis: cfg.default_aliq_pis,
          vl_pis: taxes.vlPis,
          cst_cofins: isCredit ? '50' : cfg.default_cst_cofins,
          bc_cofins: taxes.bc,
          aliq_cofins: cfg.default_aliq_cofins,
          vl_cofins: taxes.vlCofins,
          xml_access_key: parsed.xmlKey,
          accounting_code: isCredit ? '4.1.03.001' : '3.1.03.001'
        })
      });
      await B.refreshView();
      B.toast(`XML ${parsed.xmlType} (${B.currency(parsed.amount)}) importado no Registro F100!`);
    } catch (e) { B.toast(e.message); }
  }

  function openEfdOpModal(opId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const cfg = readFormConfig(ctx.efdConfig);
    const op = opId ? (ctx.efdOperations || []).find(x => String(x.id) === String(opId)) : null;
    const compYm = document.getElementById('efdComp').value || B.getBrasiliaDateIso().slice(0, 7);
    const { esc } = B;

    B.openModal(op ? 'Editar Operação EFD-Contribuições' : 'Nova Operação EFD-Contribuições', 'Informe CST, natureza, base de cálculo e alíquotas de PIS/COFINS.', `
      <div class="grid">
        <div class="field col4"><label>Registro *</label><select id="eopReg"><option value="F200" ${(op?.record_type || 'F200') === 'F200' ? 'selected' : ''}>F200 · Venda Imóvel/Lote</option><option value="F100" ${op?.record_type === 'F100' ? 'selected' : ''}>F100 · Outra Receita / Crédito</option></select></div>
        <div class="field col4"><label>Natureza *</label><select id="eopNat"><option value="receita_venda_imovel" ${(op?.operation_nature || 'receita_venda_imovel') === 'receita_venda_imovel' ? 'selected' : ''}>Receita venda imóvel</option><option value="outra_receita" ${op?.operation_nature === 'outra_receita' ? 'selected' : ''}>Outra receita</option><option value="credito_insumo" ${op?.operation_nature === 'credito_insumo' ? 'selected' : ''}>Crédito insumo (Lucro Real)</option></select></div>
        <div class="field col4"><label>Data operação *</label><input id="eopDate" type="date" value="${op?.operation_date || `${compYm}-05`}"></div>
        <div class="field col6"><label>Empreendimento / Referência *</label><input id="eopDev" value="${esc(op?.development_name || '')}"></div>
        <div class="field col6"><label>Unidade / Descrição</label><input id="eopUnit" value="${esc(op?.unit_desc || '')}"></div>
        <div class="field col4"><label>Nº Contrato / Doc.</label><input id="eopCont" value="${esc(op?.contract_number || '')}"></div>
        <div class="field col4"><label>CPF/CNPJ Participante</label><input id="eopDoc" value="${esc(op?.participant_doc || '')}"></div>
        <div class="field col4"><label>Nome Participante</label><input id="eopName" value="${esc(op?.participant_name || '')}"></div>
        <div class="field col4"><label>Valor Total Venda (F200)</label><input id="eopTotSale" value="${op ? Number(op.total_sale_amount || 0).toFixed(2).replace('.', ',') : '0,00'}"></div>
        <div class="field col4"><label>Base de Cálculo (R$) *</label><input id="eopBc" value="${op ? Number(op.bc_pis || 0).toFixed(2).replace('.', ',') : '0,00'}"></div>
        <div class="field col4"><label>Conta Contábil</label><input id="eopCta" value="${esc(op?.accounting_code || '3.1.01.001')}"></div>
        <div class="field col3"><label>CST PIS *</label><input id="eopCstP" maxlength="2" value="${esc(op?.cst_pis || cfg.default_cst_pis || '01')}"></div>
        <div class="field col3"><label>Alíq. PIS (%)</label><input id="eopAliqP" type="number" step="0.01" value="${op ? Number(op.aliq_pis) : cfg.default_aliq_pis}"></div>
        <div class="field col3"><label>CST COFINS *</label><input id="eopCstC" maxlength="2" value="${esc(op?.cst_cofins || cfg.default_cst_cofins || '01')}"></div>
        <div class="field col3"><label>Alíq. COFINS (%)</label><input id="eopAliqC" type="number" step="0.01" value="${op ? Number(op.aliq_cofins) : cfg.default_aliq_cofins}"></div>
      </div>`, async () => {
      const bc = roundM(B.val(document.getElementById('eopBc').value));
      const aP = Number(document.getElementById('eopAliqP').value || 0);
      const aC = Number(document.getElementById('eopAliqC').value || 0);
      const taxes = calcOperationTaxes(bc, aP, aC);
      const nat = document.getElementById('eopNat').value;
      const payload = {
        organization_id: ctx.org.id,
        competence_ym: compYm,
        record_type: document.getElementById('eopReg').value,
        operation_nature: nat,
        ind_oper: nat === 'credito_insumo' ? '0' : '1',
        operation_date: document.getElementById('eopDate').value,
        development_name: document.getElementById('eopDev').value.trim(),
        unit_desc: document.getElementById('eopUnit').value.trim() || null,
        contract_number: document.getElementById('eopCont').value.trim() || null,
        participant_doc: document.getElementById('eopDoc').value.trim() || null,
        participant_name: document.getElementById('eopName').value.trim() || null,
        total_sale_amount: roundM(B.val(document.getElementById('eopTotSale').value)) || bc,
        period_received_amount: bc,
        cst_pis: document.getElementById('eopCstP').value.trim().padStart(2, '0'),
        bc_pis: taxes.bc,
        aliq_pis: aP,
        vl_pis: taxes.vlPis,
        cst_cofins: document.getElementById('eopCstC').value.trim().padStart(2, '0'),
        bc_cofins: taxes.bc,
        aliq_cofins: aC,
        vl_cofins: taxes.vlCofins,
        accounting_code: document.getElementById('eopCta').value.trim() || '3.1.01.001'
      };
      if (op) await B.rest(`efd_operations?id=eq.${encodeURIComponent(op.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      else await B.rest('efd_operations?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      await B.refreshView();
      B.toast('Operação EFD salva.');
    }, { wide: true });
  }

  async function handleGenerateEfdFile() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B.hasFinancialAdmin()) { B.toast('Somente proprietários e administradores podem gerar a EFD-Contribuições.'); return; }
    const ctx = B.getContext();
    const compYm = document.getElementById('efdComp').value || B.getBrasiliaDateIso().slice(0, 7);
    const isRect = document.getElementById('efdRect').value === '1';
    const prevHash = document.getElementById('efdPrevHash').value.trim();
    const cfgNow = readFormConfig(ctx.efdConfig);
    const opsComp = (ctx.efdOperations || []).filter(o => o.competence_ym === compYm);

    const valRes = validateEfdDataset({ org: ctx.org, config: cfgNow, competenceYm: compYm, isRectifying: isRect, previousReceipt: prevHash, operations: opsComp });
    if (!valRes.ok) { B.toast(`Corrija os ${valRes.errors.length} erro(s) antes de exportar a EFD.`); return; }

    const built = buildEfdFile({ org: ctx.org, config: cfgNow, competenceYm: compYm, isRectifying: isRect, previousReceipt: prevHash, operations: opsComp });
    if (!built.structureOk) { B.toast('Falha na verificação estrutural SPED (totalizadores 9900/9999).'); return; }

    const prevVersions = (ctx.efdDeclarations || []).filter(d => d.competence_ym === compYm);
    const nextVersion = prevVersions.length ? Math.max(...prevVersions.map(d => Number(d.version || 1))) + 1 : 1;
    const hash = await sha256Hex(built.content);
    const t = built.totals;

    await B.rest('efd_declarations?select=*', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        organization_id: ctx.org.id,
        competence_ym: compYm,
        version: nextVersion,
        layout_version: built.layoutVersion,
        is_rectifying: isRect,
        previous_receipt_hash: isRect ? prevHash : null,
        tax_regime: ctx.org.tax_regime || 'lucro_presumido',
        cod_inc_trib: cfgNow.cod_inc_trib,
        f200_count: t.f200Count,
        f100_count: t.f100Count,
        total_revenue_bc: t.totalRevBc,
        total_pis_debit: t.totalPisDeb,
        total_pis_credit: t.totalPisCred,
        total_pis_payable: t.pisPayable,
        total_cofins_debit: t.totalCofDeb,
        total_cofins_credit: t.totalCofCred,
        total_cofins_payable: t.cofPayable,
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
    B.toast(`EFD-Contribuições ${compYm} v${nextVersion} gerada! Valide no PVA SPED com o contador.`);
  }

  function printEfdConferencePdf() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const compYm = document.getElementById('efdComp').value || B.getBrasiliaDateIso().slice(0, 7);
    const cfgNow = readFormConfig(ctx.efdConfig);
    const opsComp = (ctx.efdOperations || []).filter(o => o.competence_ym === compYm && !o.excluded);
    const built = buildEfdFile({ org: ctx.org, config: cfgNow, competenceYm: compYm, operations: opsComp });
    const t = built.totals;

    const win = window.open('', '_blank', 'width=1024,height=760');
    if (!win) { B.toast('Permita pop-ups para imprimir o relatório.'); return; }
    win.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Conferência EFD-Contribuições ${compYm}</title><style>body{font:12px/1.45 Inter,Arial,sans-serif;padding:24px;color:#0f172a}.warn{background:#fffbeb;border:1px solid #f59e0b;padding:10px 14px;border-radius:8px;margin:10px 0;color:#78350f}table{width:100%;border-collapse:collapse;margin-top:12px}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#f1f5f9;font-size:10px;text-transform:uppercase}.num{text-align:right}</style></head><body><h2>Relatório de Conferência — EFD-Contribuições (${compYm})</h2><div><b>Empresa:</b> ${B.esc(ctx.org.legal_name || ctx.org.name)} · <b>CNPJ:</b> ${B.esc(ctx.org.cnpj)} · <b>Leiaute:</b> ${LAYOUT_VERSION}</div><div class="warn"><b>AVISO OBRIGATÓRIO:</b> Este demonstrativo não substitui o contador. Valide o arquivo digital no PVA oficial da EFD-Contribuições (Receita Federal) antes da transmissão.</div><table><thead><tr><th>Tributo</th><th>DARF</th><th class="num">Base Receitas</th><th class="num">Débito Apurado</th><th class="num">Créditos</th><th class="num">Valor a Recolher</th></tr></thead><tbody><tr><td><b>PIS/PASEP</b></td><td>${B.esc(cfgNow.darf_pis_code)}</td><td class="num">${B.currency(t.totalRevBc)}</td><td class="num">${B.currency(t.totalPisDeb)}</td><td class="num">${B.currency(t.totalPisCred)}</td><td class="num"><b>${B.currency(t.pisPayable)}</b></td></tr><tr><td><b>COFINS</b></td><td>${B.esc(cfgNow.darf_cofins_code)}</td><td class="num">${B.currency(t.totalRevBc)}</td><td class="num">${B.currency(t.totalCofDeb)}</td><td class="num">${B.currency(t.totalCofCred)}</td><td class="num"><b>${B.currency(t.cofPayable)}</b></td></tr></tbody></table><h3>Operações Escrituradas (${opsComp.length})</h3><table><thead><tr><th>Reg</th><th>Data</th><th>Empreendimento / Unidade</th><th>CST</th><th class="num">Base</th><th class="num">PIS</th><th class="num">COFINS</th></tr></thead><tbody>${opsComp.map(o => `<tr><td>${B.esc(o.record_type)}</td><td>${B.fmtDateBr(o.operation_date)}</td><td>${B.esc(o.development_name)} · ${B.esc(o.unit_desc || '')}</td><td>${B.esc(o.cst_pis)}/${B.esc(o.cst_cofins)}</td><td class="num">${B.currency(o.bc_pis)}</td><td class="num">${B.currency(o.vl_pis)}</td><td class="num">${B.currency(o.vl_cofins)}</td></tr>`).join('')}</tbody></table><script>window.print();<\/script></body></html>`);
    win.document.close();
  }

  window.__CALCULAR_EFD__ = {
    LAYOUT_VERSION,
    REGIME_PRESETS,
    calcOperationTaxes,
    parseFiscalXml,
    validateEfdDataset,
    buildEfdFile,
    collectF200FromSystem,
    getDefaultPhase5Store,
    handleLocalRest,
    paint
  };
})();
