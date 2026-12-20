// Suíte automatizada de testes: Painel Master, 2FA/Isolamento, Acessos LGPD,
// Planos/Limites no Servidor, Inadimplência (3d leitura / 7d bloqueio) e
// Integração Mercado Pago (HMAC-SHA256 x-signature, idempotência, status e conciliação).

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Helper equivalente ao adaptador oficial Mercado Pago (HMAC-SHA256 + manifest)
function buildMpManifest({ dataId, xRequestId, ts }) {
  const parts = [];
  if (dataId) parts.push(`id:${String(dataId).toLowerCase()};`);
  if (xRequestId) parts.push(`request-id:${String(xRequestId)};`);
  if (ts) parts.push(`ts:${String(ts)};`);
  return parts.join('');
}

function signMpWebhook(secret, manifest) {
  return crypto.createHmac('sha256', secret).update(manifest).digest('hex');
}

function validateMpSignature({ xSignature, xRequestId, dataId, secret }) {
  if (!secret || !xSignature) return false;
  let ts = null, v1 = null;
  for (const part of xSignature.split(',')) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if (k === 'ts') ts = v;
    if (k === 'v1') v1 = v?.toLowerCase();
  }
  if (!ts || !v1) return false;
  const manifest = buildMpManifest({ dataId, xRequestId, ts });
  const expected = signMpWebhook(secret, manifest);
  if (expected.length !== v1.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
}

function loadBillingInVm({ isSuperAdmin = false, role = 'owner' } = {}) {
  const code = fs.readFileSync(path.join(ROOT, 'billing-plans.js'), 'utf8');
  const sandbox = {
    window: {
      __CALCULAR_MASTER__: {
        getAdminStatus: () => ({ is_super_admin: isSuperAdmin, mfa_verified: isSuperAdmin })
      }
    },
    document: { querySelector: () => null, getElementById: () => null },
    location: { hostname: '127.0.0.1', search: '' },
    Intl, Date, Number, Math, String, Boolean, Array, Object, JSON, URLSearchParams, console
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const billing = sandbox.window.__CALCULAR_BILLING__;
  const store = {
    org: { id: 'org-1', role },
    user: { id: 'u-1', email: isSuperAdmin ? 'carlloslluzjr@gmail.com' : 'owner@cliente.com' },
    members: [{ organization_id: 'org-1', user_id: 'u-1', role }],
    deals: [],
    units: [],
    customers: [],
    crm_whatsapp_numbers: [],
    ...billing.getDefaultBillingStore()
  };
  store.organization_subscriptions[0].organization_id = 'org-1';
  const helpers = {
    getParam: (k) => k === 'id' ? 'plan-corretor' : '',
    saveAdminStore: () => {}
  };
  return { billing, store, helpers };
}

test('1. Mercado Pago Webhook x-signature HMAC-SHA256 válido, inválido e data.id alfanumérico', () => {
  const secret = 'mp_sandbox_test_secret_123';
  const ts = '1704908010';
  const xRequestId = 'req-uuid-987';
  const dataId = 'PREAPP_ABC_123';

  const manifest = buildMpManifest({ dataId, xRequestId, ts });
  assert.equal(manifest, 'id:preapp_abc_123;request-id:req-uuid-987;ts:1704908010;');

  const validHash = signMpWebhook(secret, manifest);
  assert.equal(
    validateMpSignature({ xSignature: `ts=${ts},v1=${validHash}`, xRequestId, dataId, secret }),
    true
  );

  // Assinatura adulterada deve ser rejeitada
  assert.equal(
    validateMpSignature({ xSignature: `ts=${ts},v1=${'0'.repeat(64)}`, xRequestId, dataId, secret }),
    false
  );

  // Secret ausente ou header ausente deve ser rejeitado
  assert.equal(validateMpSignature({ xSignature: null, xRequestId, dataId, secret }), false);
  assert.equal(validateMpSignature({ xSignature: `ts=${ts},v1=${validHash}`, xRequestId, dataId, secret: '' }), false);
});

test('2. Régua de inadimplência (1-2d aviso, 3-6d somente leitura, 7+d bloqueio) sem apagar dados', () => {
  const { billing, store, helpers } = loadBillingInVm({ isSuperAdmin: false, role: 'owner' });

  // 2 dias de atraso -> aviso (permite escrita)
  let r = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_OVERDUE', event_id: 'evt_ov_2d', overdue_days: 2
  }, store, helpers);
  assert.equal(r.delinquency_stage, 'grace_warning');
  assert.doesNotThrow(() => billing.enforcePlanBeforeWrite('customers', 'POST', store, 'org-1'));

  // 3 dias de atraso -> somente leitura (bloqueia escrita, preserva dados)
  store.customers.push({ id: 'c1', organization_id: 'org-1', name: 'Cliente Preservado' });
  r = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_OVERDUE', event_id: 'evt_ov_3d', overdue_days: 3
  }, store, helpers);
  assert.equal(r.delinquency_stage, 'read_only');
  assert.throws(() => billing.enforcePlanBeforeWrite('customers', 'POST', store, 'org-1'), /somente leitura/i);
  // Continua permitindo regularizar assinatura
  assert.doesNotThrow(() => billing.enforcePlanBeforeWrite('organization_subscriptions', 'PATCH', store, 'org-1'));
  assert.equal(store.customers.length, 1);

  // 7 dias de atraso -> bloqueio restrito (dados continuam preservados)
  r = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_OVERDUE', event_id: 'evt_ov_7d', overdue_days: 7
  }, store, helpers);
  assert.equal(r.delinquency_stage, 'restricted');
  assert.equal(store.customers.length, 1);

  // Pagamento confirmado reativa imediatamente
  r = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_CONFIRMED', event_id: 'evt_paid_ok', amount_cents: 9700
  }, store, helpers);
  assert.equal(r.status, 'active');
  assert.equal(r.delinquency_stage, 'ok');
  assert.equal(store.subscription_invoices.length, 1);
});

test('3. Webhooks: idempotência (repetido não duplica), rejeição de assinatura inválida, pendente e estorno', () => {
  const { billing, store, helpers } = loadBillingInVm({ isSuperAdmin: false, role: 'owner' });

  // Assinatura inválida rejeitada
  assert.throws(() => billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_CONFIRMED', event_id: 'evt_bad', signature_valid: false
  }, store, helpers), /401/);

  // Evento processado 1x
  const r1 = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_CONFIRMED', event_id: 'evt_same_1', amount_cents: 19900
  }, store, helpers);
  assert.equal(r1.idempotent_skip, false);
  assert.equal(store.subscription_invoices.length, 1);

  // Mesmo evento repetido -> idempotent_skip = true, não cria segunda fatura
  const r2 = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_CONFIRMED', event_id: 'evt_same_1', amount_cents: 19900
  }, store, helpers);
  assert.equal(r2.idempotent_skip, true);
  assert.equal(store.subscription_invoices.length, 1);

  // Pendente (Pix/Boleto) e Estorno
  billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_PENDING', event_id: 'evt_pix_pend', payment_method: 'pix', amount_cents: 19900
  }, store, helpers);
  assert.equal(store.subscription_invoices[0].status, 'pending');

  const rRef = billing.handleLocalRest('rpc/billing_simulate_webhook', 'POST', '', {
    provider: 'mercadopago', event_type: 'PAYMENT_REFUNDED', event_id: 'evt_ref_1', amount_cents: 19900
  }, store, helpers);
  assert.equal(rRef.status, 'past_due');
  assert.equal(store.subscription_invoices[0].status, 'refunded');
});

test('4. Limites de plano e isolamento: owner de empresa NÃO pode editar subscription_plans', () => {
  const { billing, store, helpers } = loadBillingInVm({ isSuperAdmin: false, role: 'owner' });

  // Owner de empresa NÃO edita tabela de planos
  assert.throws(() => billing.handleLocalRest('subscription_plans', 'PATCH', 'id=eq.plan-corretor', {
    monthly_price_cents: 100
  }, store, helpers), /super administrador/i);

  // Limite de usuários do plano Corretor (max_users = 1) bloqueia 2º usuário
  store.organization_subscriptions[0].plan_code = 'corretor';
  assert.throws(() => billing.enforcePlanBeforeWrite('organization_members', 'POST', store, 'org-1'), /Limite do plano/i);

  // Super administrador pode editar planos
  const superEnv = loadBillingInVm({ isSuperAdmin: true, role: 'owner' });
  const updated = superEnv.billing.handleLocalRest('subscription_plans', 'PATCH', 'id=eq.plan-corretor', {
    monthly_price_cents: 14900
  }, superEnv.store, superEnv.helpers);
  assert.equal(updated[0].monthly_price_cents, 14900);
});

test('5. Verificação estática de segurança (migrações SQL, RLS, imutabilidade, sem segredos/senhas)', () => {
  const mig1 = fs.readFileSync(path.join(ROOT, 'supabase/migrations/202612180001_platform_master_admin_audit_access.sql'), 'utf8');
  const mig2 = fs.readFileSync(path.join(ROOT, 'supabase/migrations/202612180002_plans_mercadopago_delinquency_reconciliation.sql'), 'utf8');

  // RLS habilitado em todas as novas tabelas
  for (const tbl of [
    'public.platform_admins', 'public.platform_audit_logs',
    'public.auth_access_logs', 'public.support_impersonation_sessions'
  ]) {
    assert.match(mig1, new RegExp(`alter table ${tbl.replace('.', '\\.')} enable row level security`, 'i'));
  }
  for (const tbl of [
    'public.subscription_plan_changes', 'public.organization_billing_profiles',
    'public.billing_reconciliation_runs', 'public.platform_email_outbox'
  ]) {
    assert.match(mig2, new RegExp(`alter table ${tbl.replace('.', '\\.')} enable row level security`, 'i'));
  }

  // Exigência de 2FA (aal2) e auditoria imutável
  assert.match(mig1, /auth\.jwt\(\)->>'aal'\), 'aal1'\) = 'aal2'/);
  assert.match(mig1, /before update or delete on public\.platform_audit_logs/i);
  assert.match(mig1, /180 days/);
  assert.match(mig2, /trg_plan_limit_members/);
  const mig2SqlOnly = mig2.replace(/--.*$/gm, '');
  assert.doesNotMatch(mig2SqlOnly, /auth\.role\(\)/i);

  // Garantir que nenhum segredo real do Mercado Pago ou service_role vazou no frontend
  for (const f of ['master-panel.js', 'billing-plans.js', 'app.html', 'landing.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /APP_USR-\d{6,}/, `Possível token MP real em ${f}`);
    assert.doesNotMatch(src, /TEST-\d{6,}/, `Possível token MP sandbox em ${f}`);
    assert.doesNotMatch(src, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, `Possível JWT hardcoded em ${f}`);
  }
});

test('6. Sintaxe JavaScript válida nos módulos do frontend e CSV de acessos sem senhas', () => {
  for (const jsFile of ['master-panel.js', 'billing-plans.js', 'ui-shell.js', 'landing.js']) {
    const src = fs.readFileSync(path.join(ROOT, jsFile), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: jsFile }), `Erro de sintaxe em ${jsFile}`);
  }

  // Verifica exportação CSV no master-panel.js
  const masterSrc = fs.readFileSync(path.join(ROOT, 'master-panel.js'), 'utf8');
  const sb = {
    window: {}, document: {}, location: { hostname: '127.0.0.1' },
    Intl, Date, Number, Math, String, Boolean, Array, Object, JSON, console
  };
  vm.createContext(sb);
  vm.runInContext(masterSrc, sb);
  const csv = sb.window.__CALCULAR_MASTER__.buildAccessCsvString([
    { occurred_at: '2026-12-18T12:00:00Z', email: 'u@demo.com', organization_name: 'Demo', plan_code_snapshot: 'empresas', result: 'success', device_type: 'desktop', browser: 'Chrome', os: 'Windows', approx_location: 'São Paulo, SP', ip_address: '177.1.2.3', suspicious_flags: [] }
  ]);
  assert.match(csv, /data_hora,email,empresa,plano,resultado/);
  assert.match(csv, /"u@demo\.com"/);
  assert.doesNotMatch(csv.toLowerCase(), /password|senha/);
});

test('7. Isolamento Painel Master: usuário comum/corretor não acessa Master nem API local', async () => {
  const masterSrc = fs.readFileSync(path.join(ROOT, 'master-panel.js'), 'utf8');
  const navClasses = new Set(['hidden']);
  const sb = {
    window: {
      __CALCULAR_APP_BRIDGE__: {
        isAdminSession: () => true,
        getContext: () => ({ org: { id: 'o1', role: 'broker' }, user: { id: 'u2', email: 'corretor@calcular.com.br' } }),
        toast: () => {}
      }
    },
    document: {
      getElementById: (id) => id === 'masterNavGroup' ? { classList: { toggle: (c, force) => force ? navClasses.add(c) : navClasses.delete(c) } } : null,
      querySelector: () => null
    },
    location: { hostname: '127.0.0.1' },
    localStorage: { getItem: () => null, setItem: () => {} },
    Intl, Date, Number, Math, String, Boolean, Array, Object, JSON, console
  };
  vm.createContext(sb);
  vm.runInContext(masterSrc, sb);
  const st = await sb.window.__CALCULAR_MASTER__.checkSuperAdminStatus();
  assert.equal(st.is_super_admin, false);
  assert.equal(sb.window.__CALCULAR_MASTER__.canAccessMasterView(), false);
  assert.equal(navClasses.has('hidden'), true);
});

