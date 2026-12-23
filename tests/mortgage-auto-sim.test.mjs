import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadSimulatorEnv() {
  const appHtml = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');
  const fnStart = appHtml.indexOf('function computeAmortizationSchedule(opts)');
  const fnEnd = appHtml.indexOf('\n    function calc()', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'computeAmortizationSchedule deve existir em app.html');
  const computeCode = appHtml.slice(fnStart, fnEnd);

  const restCalls = [];
  const sandbox = {
    window: {},
    document: {},
    console,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    Date,
    Intl,
    Error,
    Boolean,
    Object,
    JSON,
    RegExp,
    parseFloat,
    parseInt,
    isNaN,
    isFinite
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(computeCode, sandbox);

  sandbox.window.__CALCULAR_APP_BRIDGE__ = {
    computeAmortizationSchedule: sandbox.computeAmortizationSchedule,
    getContext: () => ({
      org: { id: 'org-test-1', name: 'Imobiliária Teste' },
      user: { id: 'user-test-1', email: 'admin@teste.local' },
      members: [{ user_id: 'user-test-1', role: 'owner' }],
      customers: [],
      deals: [],
      units: [],
      mortgageBanks: [],
      mortgageModalities: [],
      mortgageRuleVersions: [],
      mortgageAgreements: [],
      economicIndicesCache: [],
      mortgageScenarios: []
    }),
    rest: async (url, opts) => {
      restCalls.push({ url, opts });
      return [];
    },
    refreshView: async () => {},
    toast: () => {},
    esc: (v) => String(v ?? ''),
    currency: (v) => `R$ ${Number(v || 0).toFixed(2)}`
  };

  vm.runInContext(fs.readFileSync(path.join(ROOT, 'mortgage-admin.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'mortgage-auto-sim.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'mortgage-projection-export.js'), 'utf8'), sandbox);

  return {
    M: sandbox.window.__CALCULAR_MORTGAGE_AUTO__,
    A: sandbox.window.__CALCULAR_MORTGAGE_ADMIN__,
    P: sandbox.window.__CALCULAR_MORTGAGE_PROJECTION__,
    restCalls,
    appHtml
  };
}

function getDefaultContext(A) {
  const store = A.getDefaultPhase2MortgageStore('2026-12-10');
  return {
    mortgageBanks: store.mortgage_banks,
    mortgageModalities: store.mortgage_bank_modalities,
    mortgageRuleVersions: store.mortgage_rule_versions,
    mortgageAgreements: store.mortgage_development_agreements,
    economicIndicesCache: store.economic_indices_cache
  };
}

test('Simulação automática completa retorna todos os 5 bancos ativos na comparação', () => {
  const { M, A } = loadSimulatorEnv();
  const ctx = getDefaultContext(A);

  const res = M.evaluateAllBankScenarios({
    propertyValue: 350000,
    desiredDownPayment: 70000,
    fgtsAmount: 0,
    propertyProfile: 'novo',
    relationshipTier: 'balcao',
    refDate: '2026-12-23T12:00:00Z',
    proponents: [{ birthDate: '1990-05-15', income: 16000 }]
  }, ctx);

  assert.equal(res.noBanksConfigured, undefined);
  assert.ok(res.scenarios.length >= 10, 'Deve gerar cenários SAC e Price para os bancos ativos');

  const bankCodes = new Set(res.scenarios.map(s => s.bank_code));
  for (const code of ['caixa', 'santander', 'bb', 'bradesco', 'itau']) {
    assert.ok(bankCodes.has(code), `Banco "${code}" deve aparecer na comparação`);
  }

  // Com renda de R$ 16.000, todos os 5 bancos possuem cenários elegíveis
  const eligibleBankCodes = new Set(res.scenarios.filter(s => s.eligible).map(s => s.bank_code));
  for (const code of ['caixa', 'santander', 'bb', 'bradesco', 'itau']) {
    assert.ok(eligibleBankCodes.has(code), `Banco "${code}" deve ter ao menos um cenário elegível`);
  }
});

test('Conferência matemática exata — SAC (Caixa SBPE TR 10,99% efetiva a.a., 420m)', () => {
  const { M, A } = loadSimulatorEnv();
  const ctx = getDefaultContext(A);

  const res = M.evaluateAllBankScenarios({
    propertyValue: 350000,
    desiredDownPayment: 70000,
    fgtsAmount: 0,
    preferredTermMonths: 420,
    propertyProfile: 'novo',
    relationshipTier: 'balcao',
    refDate: '2026-12-23T12:00:00Z',
    proponents: [{ birthDate: '1990-05-15', income: 16000 }]
  }, ctx);

  const caixaSac = res.scenarios.find(s => s.bank_code === 'caixa' && s.modality_code === 'SBPE_TR' && s.system === 'SAC');
  assert.ok(caixaSac, 'Cenário Caixa SBPE_TR SAC deve existir');
  assert.equal(caixaSac.eligible, true);
  assert.equal(caixaSac.financed_amount, 280000);
  assert.equal(caixaSac.term_months, 420);

  // Fórmula SAC independente (taxa efetiva 10,99% a.a.)
  const iMonthly = Math.pow(1 + 0.1099, 1 / 12) - 1;
  const expectedAmort1 = Math.round((280000 / 420 + Number.EPSILON) * 100) / 100; // 666.67
  const expectedInterest1 = Math.round((280000 * iMonthly + Number.EPSILON) * 100) / 100; // 2443.57
  const expectedFirstTotal = Math.round((expectedAmort1 + expectedInterest1 + 25 + Number.EPSILON) * 100) / 100; // 3135.24

  assert.equal(caixaSac.first_amort, expectedAmort1);
  assert.equal(caixaSac.first_interest, expectedInterest1);
  assert.equal(caixaSac.first_payment, expectedFirstTotal);
  assert.ok(caixaSac.last_payment < caixaSac.first_payment, 'Na tabela SAC a última parcela deve ser menor que a primeira');
  assert.equal(caixaSac.schedule.at(-1).balance, 0, 'Saldo devedor final deve zerar');

  // Total de prestações = principal + juros + tarifas adm (25 * 420 = 10.500)
  const expectedTotalPayments = Math.round((280000 + caixaSac.total_interest + 25 * 420 + Number.EPSILON) * 100) / 100;
  assert.equal(caixaSac.total_payments, expectedTotalPayments);
  const expectedTotalCost = Math.round((70000 + caixaSac.total_payments + caixaSac.appraisal_fee + Number.EPSILON) * 100) / 100;
  assert.equal(caixaSac.total_cost, expectedTotalCost);
});

test('Conferência matemática exata — Price (Banco do Brasil SBPE TR 11,60% nominal a.a., 420m)', () => {
  const { M, A } = loadSimulatorEnv();
  const ctx = getDefaultContext(A);

  const res = M.evaluateAllBankScenarios({
    propertyValue: 350000,
    desiredDownPayment: 70000,
    fgtsAmount: 0,
    preferredTermMonths: 420,
    propertyProfile: 'novo',
    relationshipTier: 'balcao',
    refDate: '2026-12-23T12:00:00Z',
    proponents: [{ birthDate: '1990-05-15', income: 16000 }]
  }, ctx);

  const bbPrice = res.scenarios.find(s => s.bank_code === 'bb' && s.modality_code === 'SBPE_TR' && s.system === 'PRICE');
  assert.ok(bbPrice, 'Cenário Banco do Brasil SBPE_TR PRICE deve existir');
  assert.equal(bbPrice.eligible, true);
  assert.equal(bbPrice.financed_amount, 280000);
  assert.equal(bbPrice.term_months, 420);

  // Fórmula Price independente (taxa nominal 11,60% a.a. => i_m = 0.116 / 12)
  const iMonthly = 0.116 / 12;
  const pmtBase = Math.round((280000 * iMonthly / (1 - Math.pow(1 + iMonthly, -420)) + Number.EPSILON) * 100) / 100; // 2755.13
  const expectedFirstTotal = Math.round((pmtBase + 25 + Number.EPSILON) * 100) / 100; // 2780.13

  assert.equal(bbPrice.first_payment, expectedFirstTotal);
  assert.ok(Math.abs(bbPrice.last_payment - bbPrice.first_payment) <= 0.10, 'Na tabela Price as parcelas devem permanecer constantes (até centavos finais)');
  assert.equal(bbPrice.schedule.at(-1).balance, 0, 'Saldo devedor final deve zerar');

  const expectedTotalPayments = Math.round((280000 + bbPrice.total_interest + 25 * 420 + Number.EPSILON) * 100) / 100;
  assert.equal(bbPrice.total_payments, expectedTotalPayments);
});

test('Validação de entradas inválidas (vazios, entrada >= imóvel, prazo fora do limite, renda/idade inválidas)', () => {
  const { M, A } = loadSimulatorEnv();
  const ctx = getDefaultContext(A);

  // 1. Valor do imóvel vazio / zero / negativo
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: '', proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /valor do imóvel maior que zero/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: -100000, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /valor do imóvel maior que zero/i
  );

  // 2. Entrada maior ou igual ao valor do imóvel (e entrada + FGTS >= imóvel)
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: 350000, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /entrada desejada deve ser menor que o valor do imóvel/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: 400000, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /entrada desejada deve ser menor que o valor do imóvel/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: 200000, fgtsAmount: 150000, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /soma da entrada desejada com o FGTS/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: -5000, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /entrada desejada/i
  );

  // 3. Prazo fora do limite (< 12, <= 0, > 420, decimal)
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: 70000, preferredTermMonths: 5, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /fora do limite permitido/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: 70000, preferredTermMonths: 600, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /fora do limite permitido/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, desiredDownPayment: 70000, preferredTermMonths: -12, proponents: [{ birthDate: '1990-05-15', income: 12000 }] }, ctx),
    /prazo desejado válido/i
  );

  // 4. Data de nascimento ausente / menor de 18 anos / renda zero ou negativa
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, proponents: [{ birthDate: '', income: 12000 }] }, ctx),
    /data de nascimento/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, refDate: '2026-12-23', proponents: [{ birthDate: '2012-01-01', income: 12000 }] }, ctx),
    /18 anos/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, proponents: [{ birthDate: '1990-05-15', income: 0 }] }, ctx),
    /renda bruta familiar/i
  );
  assert.throws(
    () => M.evaluateAllBankScenarios({ propertyValue: 350000, proponents: [{ birthDate: '1990-05-15', income: -1000 }] }, ctx),
    /não pode ser negativa/i
  );
});

test('parseMoney interpreta corretamente formatos brasileiros com e sem vírgula', () => {
  const { M } = loadSimulatorEnv();
  assert.equal(M.parseMoney('350.000,00'), 350000);
  assert.equal(M.parseMoney('350.000'), 350000);
  assert.equal(M.parseMoney('1.250.000'), 1250000);
  assert.equal(M.parseMoney('350000.50'), 350000.5);
  assert.equal(M.parseMoney('R$ 70.000,00'), 70000);
  assert.equal(M.parseMoney(''), 0);
  assert.ok(Number.isNaN(M.parseMoney('abc')));
});

test('Banco de dados sem bancos retorna noBanksConfigured=true sem inventar taxas', () => {
  const { M } = loadSimulatorEnv();
  const emptyCtx = {
    mortgageBanks: [],
    mortgageModalities: [],
    mortgageRuleVersions: [],
    mortgageAgreements: [],
    economicIndicesCache: []
  };
  const res = M.evaluateAllBankScenarios({
    propertyValue: 350000,
    desiredDownPayment: 70000,
    proponents: [{ birthDate: '1990-05-15', income: 12000 }]
  }, emptyCtx);

  assert.equal(res.noBanksConfigured, true);
  assert.equal(res.scenarios.length, 0);
  assert.equal(res.eligibleCount, 0);
});

test('saveScenarioToDatabase envia somente colunas existentes na tabela SQL mortgage_simulation_scenarios', async () => {
  const { M, A, P, restCalls } = loadSimulatorEnv();
  const ctx = getDefaultContext(A);
  const res = M.evaluateAllBankScenarios({
    propertyValue: 350000,
    desiredDownPayment: 70000,
    proponents: [{ birthDate: '1990-05-15', income: 16000 }]
  }, ctx);
  const sc = res.scenarios.find(s => s.eligible);
  assert.ok(sc);

  await P.saveScenarioToDatabase(sc, {
    first: { total: sc.first_payment },
    last: { total: sc.last_payment },
    totalInterest: sc.total_interest,
    totalCorrection: 0,
    totalPayments: sc.total_payments,
    cetAnnualPct: sc.cet_estimated_annual_pct
  }, 0);

  const call = restCalls.find(c => String(c.url).startsWith('mortgage_simulation_scenarios'));
  assert.ok(call, 'Deve chamar POST em mortgage_simulation_scenarios');
  const payload = JSON.parse(call.opts.body);

  const allowedColumns = new Set([
    'organization_id', 'simulation_id', 'customer_id', 'development_id', 'unit_id',
    'bank_id', 'modality_id', 'rule_version_id', 'amortization_system', 'property_profile',
    'relationship_tier', 'property_value', 'entry_amount', 'fgts_amount', 'financed_amount',
    'term_months', 'nominal_rate_pct', 'effective_rate_pct', 'cet_estimated_pct',
    'index_name', 'index_annual_rate_pct', 'first_installment', 'last_installment',
    'total_interest', 'total_paid', 'eligible', 'ineligibility_reason',
    'gross_family_income', 'proponents_birth_dates', 'rule_snapshot_json',
    'indices_snapshot_json', 'created_by'
  ]);

  for (const key of Object.keys(payload)) {
    assert.ok(allowedColumns.has(key), `Coluna inesperada enviada ao Supabase: ${key}`);
  }
  assert.equal(payload.entry_amount, sc.entry_amount);
  assert.equal(payload.first_installment, sc.first_payment);
  assert.equal(payload.total_paid, sc.total_payments);
  assert.equal(payload.gross_family_income, sc.family_income);
});

test('app.html carrega módulo mortgage isolado do bloco try/catch do CRM', () => {
  const { appHtml } = loadSimulatorEnv();
  assert.match(appHtml, /Carga isolada do Simulador Automático Multi-Banco/);
  assert.match(appHtml, /catch \(e\) \{ console\.warn\('Mortgage load fallback:', e\); \}/);
});
