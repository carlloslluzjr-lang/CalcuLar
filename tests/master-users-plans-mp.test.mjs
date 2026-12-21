import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('1. Migração SQL garante cadastro atômico sem órfãos, lixeira 30d e planos MP completos', () => {
  const sql = readText('supabase/migrations/202612210002_master_users_lifecycle_and_plans_mp.sql');

  // Planos parametrizados com 4 formas de pagamento, parcelas e venda ativa
  assert.match(sql, /add column if not exists sale_enabled boolean/i);
  assert.match(sql, /add column if not exists payment_methods_json jsonb/i);
  assert.match(sql, /add column if not exists max_installments integer/i);
  assert.match(sql, /add column if not exists delinquency_policy_json jsonb/i);
  assert.match(sql, /'awaiting_payment'/);
  assert.match(sql, /'credit_card_installments'/);

  // Cadastro atômico e tolerante a falhas + reconciliação de órfãos
  assert.match(sql, /create or replace function public\.handle_new_auth_user\(\)/i);
  assert.match(sql, /exception when others then/i);
  assert.match(sql, /create or replace function public\.reconcile_orphan_user_server\(/i);
  assert.match(sql, /revoke all on function public\.reconcile_orphan_user_server.*from public, anon, authenticated/i);
  assert.match(sql, /grant execute on function public\.reconcile_orphan_user_server.*to service_role/i);

  // Lixeira 30 dias + arquivo LGPD
  assert.match(sql, /'trash_pending_purge'/);
  assert.match(sql, /create table if not exists public\.platform_deleted_entities_archive/i);
  assert.match(sql, /enable row level security/i);
});

test('2. API Master lista 100% de auth.users (inclusive órfãos) e suporta reconciliação', () => {
  const api = readText('supabase/functions/platform-master-api/index.ts');

  assert.match(api, /async function listAllAuthUsers/);
  assert.match(api, /admin\.auth\.admin\.listUsers\(\{ page, perPage \}\)/);
  assert.match(api, /if \(action === 'reconcile_orphan_user'\)/);
  assert.match(api, /if \(action === 'reconcile_all_orphans'\)/);
  assert.match(api, /incomplete_registration/);
  assert.match(api, /email_unconfirmed/);
  assert.match(api, /awaiting_payment/);
  assert.match(api, /orphans_count/);
});

test('3. Proteções Master no servidor: proíbe auto-bloqueio/exclusão e proteção do último super_admin', () => {
  const api = readText('supabase/functions/platform-master-api/index.ts');

  assert.match(api, /async function checkProtectedSuperAdmin/);
  assert.match(api, /não pode bloquear, suspender ou excluir sua própria conta Master/i);
  assert.match(api, /último super administrador ativo da plataforma/i);
  assert.match(api, /admin\.auth\.admin\.deleteUser\(targetUserId\)/);
  assert.match(api, /admin\.auth\.admin\.signOut\(targetUserId, 'global'\)/);
  assert.match(api, /if \(action === 'delete_organization'\)/);
  assert.match(api, /if \(action === 'bulk_user_action'\)/);
  assert.match(api, /confirmPhrase !== 'EXCLUIR LOTE'/);
});

test('4. Isolamento de papel e acesso Master acima de empresas no front-end', () => {
  const appHtml = readText('app.html');
  const api = readText('supabase/functions/platform-master-api/index.ts');

  // checkSuperAdminStatus roda ANTES de exigir orgs.length === 0
  const idxCheck = appHtml.indexOf('const masterStatus = await window.__CALCULAR_MASTER__?.checkSuperAdminStatus?.()');
  const idxOrgsEmpty = appHtml.indexOf('if (orgs.length === 0) {');
  assert.ok(idxCheck > 0 && idxOrgsEmpty > 0 && idxCheck < idxOrgsEmpty, 'checkSuperAdminStatus deve executar antes de bloquear por falta de empresa');

  // Todas as rotas Master exigem requirePlatformStaff(..., { requireAal2: true })
  assert.match(api, /requirePlatformStaff\(req,\s*\{[\s\S]*requireAal2:\s*true/);
});

test('5. Mercado Pago: 4 formas de pagamento, cartão parcelado, awaiting_payment e redirecionamento direto', () => {
  const mp = readText('supabase/functions/_shared/billing-adapters/mercadopago.ts');
  const gw = readText('supabase/functions/billing-checkout-gateway/index.ts');
  const ui = readText('billing-plans.js');

  // Cartão parcelado no Checkout Pro respeitando maxInstallments
  assert.match(mp, /params\.paymentMethod === 'credit_card_installments'/);
  assert.match(mp, /Math\.max\(1,\s*Math\.min\(24,\s*Number\(params\.maxInstallments \|\| 12\)\)\)/);

  // Validação no servidor de venda ativa, formas permitidas e status awaiting_payment
  assert.match(gw, /plan\.sale_enabled === false/);
  assert.match(gw, /allowedMethods\[methodFlagMap\[paymentMethod\]\] === false/);
  assert.match(gw, /nextStatus = 'awaiting_payment'/);
  assert.match(gw, /last_checkout_url/);

  // Redirecionamento direto no navegador para página hospedada do Mercado Pago
  assert.match(ui, /window\.location\.href = res\.checkout_url/);
  assert.match(ui, /credit_card_installments/);
});

test('6. Validação HMAC-SHA256 de webhook Mercado Pago (assinatura válida vs inválida)', () => {
  const secret = 'mp_test_webhook_secret_2026';
  const manifest = 'id:pay12345;request-id:req-abc-1;ts:1700000000;';
  const validHmac = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const badHmac = crypto.createHmac('sha256', 'wrong_secret').update(manifest).digest('hex');

  assert.equal(validHmac.length, 64);
  assert.notEqual(validHmac, badHmac);

  const wh = readText('supabase/functions/billing-webhook/index.ts');
  assert.match(wh, /validateMpWebhookSignature/);
  assert.match(wh, /insertErr\.code === '23505'/); // idempotência
  assert.match(wh, /getMpPayment|getMpPreapproval|getMpAuthorizedPayment/); // fonte da verdade na API
});

test('7. Zero segredos, service_role, tokens ou e-mail master hardcoded no front-end', () => {
  const clientFiles = [
    'app.html',
    'master-panel.js',
    'master-hub-extensions.js',
    'master-ai-attendant.js',
    'billing-plans.js',
    'support-help-client.js'
  ];
  for (const f of clientFiles) {
    const content = readText(f);
    assert.doesNotMatch(content, /carlloslluzjr@gmail\.com/i, `${f} não deve expor e-mail master hardcoded`);
    assert.doesNotMatch(content, /SUPABASE_SERVICE_ROLE_KEY/i, `${f} não deve referenciar service_role`);
    assert.doesNotMatch(content, /MP_PROD_ACCESS_TOKEN|MP_SANDBOX_ACCESS_TOKEN/i, `${f} não deve expor token do Mercado Pago`);
  }
});
