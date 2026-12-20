// Testes automatizados do fluxo de recuperação e redefinição de senha:
// - Rota dedicada /redefinir-senha.html e montagem de redirect_to (query + body)
// - Interceptação na raiz index.html sem afetar visitas normais
// - Fluxo implícito (#access_token), token_hash (?token_hash), erros (expirado/usado/inválido)
// - Validação de senha e ausência de logs de tokens/senhas no código

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadResetPasswordModule(supaCfg) {
  const src = fs.readFileSync(path.join(ROOT, 'reset-password.js'), 'utf8');
  const win = supaCfg ? { CALCULAR_SUPABASE: supaCfg } : {};
  const sb = {
    window: win,
    location: { origin: 'https://calcular-nine-sigma.vercel.app', hostname: 'calcular-nine-sigma.vercel.app', pathname: '/redefinir-senha.html', search: '', hash: '' },
    URLSearchParams, String, Boolean, Array, Object, Number, Math, Date, JSON, encodeURIComponent
  };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return { RP: sb.window.__CALCULAR_RESET_PASSWORD__, win: sb.window };
}

function loadDesignSystemModule() {
  const src = fs.readFileSync(path.join(ROOT, 'ui-theme-auth.js'), 'utf8');
  const win = {
    matchMedia: () => ({ matches: false, addEventListener: () => {} })
  };
  const sb = {
    window: win,
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      documentElement: { dataset: {} },
      readyState: 'loading',
      addEventListener: () => {},
      getElementById: () => null,
      querySelector: () => null
    },
    location: { origin: 'https://calcular-nine-sigma.vercel.app', hostname: 'calcular-nine-sigma.vercel.app', pathname: '/app.html', search: '', hash: '' },
    URLSearchParams, String, Boolean, Array, Object, Number, Math, Date, JSON, encodeURIComponent
  };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return sb.window.__CALCULAR_DESIGN_SYSTEM__;
}

function runIndexRedirectGuard(search, hash) {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?Encaminha links de autenticação[\s\S]*?)<\/script>/);
  assert.ok(match, 'index.html deve conter o encaminhador de links de autenticação');
  let redirectedTo = null;
  const sb = {
    location: { search, hash, replace: (u) => { redirectedTo = u; } },
    URLSearchParams, Boolean, String, Array
  };
  vm.createContext(sb);
  vm.runInContext(match[1], sb);
  return redirectedTo;
}

test('1. index.html encaminha links de recuperação para /redefinir-senha.html e preserva visitas normais', () => {
  // Visita normal à página de apresentação -> NÃO redireciona
  assert.equal(runIndexRedirectGuard('', ''), null);
  assert.equal(runIndexRedirectGuard('?utm_source=google', '#planos'), null);

  // Fluxo implícito (#access_token=...&type=recovery) -> vai para redefinir-senha.html preservando hash
  const r1 = runIndexRedirectGuard('', '#access_token=tok_fake&refresh_token=ref_fake&type=recovery');
  assert.equal(r1, './redefinir-senha.html#access_token=tok_fake&refresh_token=ref_fake&type=recovery');

  // Fluxo token_hash (?token_hash=...&type=recovery) -> vai para redefinir-senha.html preservando query
  const r2 = runIndexRedirectGuard('?token_hash=hash_fake&type=recovery', '');
  assert.equal(r2, './redefinir-senha.html?token_hash=hash_fake&type=recovery');

  // Link expirado (#error=access_denied&error_code=otp_expired) -> vai para redefinir-senha.html
  const r3 = runIndexRedirectGuard('', '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
  assert.equal(r3, './redefinir-senha.html#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');

  // Convite / confirmação de cadastro -> vai para app.html preservando hash
  const r4 = runIndexRedirectGuard('', '#access_token=tok_inv&type=invite');
  assert.equal(r4, './app.html#access_token=tok_inv&type=invite');
});

test('2. reset-password.js interpreta corretamente fluxo implícito, token_hash, PKCE e erros', () => {
  const { RP } = loadResetPasswordModule();

  assert.equal(RP.getResetRedirectUrl('https://calcular-nine-sigma.vercel.app'), 'https://calcular-nine-sigma.vercel.app/redefinir-senha.html');
  assert.equal(RP.getResetRedirectUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787/redefinir-senha.html');

  const pImpl = RP.parseRecoveryParams('', '#access_token=abc&type=recovery');
  assert.equal(pImpl.accessToken, 'abc');
  assert.equal(pImpl.type, 'recovery');

  const pHash = RP.parseRecoveryParams('?token_hash=th123&type=recovery', '');
  assert.equal(pHash.tokenHash, 'th123');
  assert.equal(pHash.type, 'recovery');

  const pExp = RP.parseRecoveryParams('', '#error=access_denied&error_code=otp_expired');
  assert.match(RP.mapRecoveryErrorMessage(pExp), /expirou/i);

  const pUsed = RP.parseRecoveryParams('', '#error_code=otp_disabled');
  assert.match(RP.mapRecoveryErrorMessage(pUsed), /utilizado/i);

  // Validação de regras mínimas da nova senha
  assert.equal(RP.validateNewPassword('1234567', '1234567').ok, false);
  assert.equal(RP.validateNewPassword('SenhaForte1', 'OutraSenha1').ok, false);
  assert.equal(RP.validateNewPassword('SenhaForte1', 'SenhaForte1').ok, true);
});

test('3. ui-theme-auth.js envia redirect_to na query string e no body para /redefinir-senha.html', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ui-theme-auth.js'), 'utf8');
  assert.match(src, /\/redefinir-senha\.html/);
  assert.match(src, /\/auth\/v1\/recover\?redirect_to=/);
  assert.match(src, /redirect_to:\s*resetUrl/);
});

test('4. Segurança: zero logs de console com tokens/senhas e sintaxe válida em reset-password.js, ui-theme-auth.js e redefinir-senha.html', () => {
  const rpJs = fs.readFileSync(path.join(ROOT, 'reset-password.js'), 'utf8');
  const uiJs = fs.readFileSync(path.join(ROOT, 'ui-theme-auth.js'), 'utf8');
  const rpHtml = fs.readFileSync(path.join(ROOT, 'redefinir-senha.html'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(rpJs, { filename: 'reset-password.js' }));
  assert.doesNotThrow(() => new vm.Script(uiJs, { filename: 'ui-theme-auth.js' }));
  assert.doesNotMatch(rpJs, /console\.(log|debug|info|warn|error)\s*\(/, 'reset-password.js não deve gravar logs no console');
  assert.doesNotMatch(uiJs, /console\.(log|debug|info|warn|error)\s*\(/, 'ui-theme-auth.js não deve gravar logs no console');
  assert.match(rpHtml, /src="\.\/reset-password\.js"/);
  assert.match(rpHtml, /src="\.\/supabase-config\.js"/);
});

test('5. Envio de e-mail trata 200 (genérico), 429 rate-limit, SMTP/email_address_not_authorized e erro de rede sem falso sucesso', async () => {
  const { RP, win } = loadResetPasswordModule({ url: 'https://exemplo.supabase.co', key: 'sb_publishable_test', databaseReady: true });
  const DS = loadDesignSystemModule();

  // 200 OK (inclui e-mail inexistente no Supabase Auth): mensagem genérica, sem revelar existência
  const r200 = await RP.requestPasswordRecoveryEmail('inexistente@teste.com', async () => ({
    ok: true, status: 200, headers: { get: () => null }, json: async () => ({})
  }));
  assert.equal(r200.ok, true);
  assert.equal(r200.kind, 'sent');
  assert.match(r200.message, /se o e-mail estiver cadastrado/i);

  // 429 over_email_send_rate_limit: NÃO mostra sucesso; informa limite e tempo de espera
  const r429 = await RP.requestPasswordRecoveryEmail('teste@teste.com', async () => ({
    ok: false, status: 429, headers: { get: (k) => (k === 'retry-after' ? '75' : null) },
    json: async () => ({ error_code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' })
  }));
  assert.equal(r429.ok, false);
  assert.equal(r429.kind, 'rate_limit');
  assert.equal(r429.retryAfterSec, 75);
  assert.match(r429.message, /limite temporário/i);
  assert.equal(win.__CALCULAR_AUTH_EMAIL_DIAG__.errorCode, 'over_email_send_rate_limit');
  assert.equal(win.__CALCULAR_AUTH_EMAIL_DIAG__.status, 429);
  assert.equal('email' in win.__CALCULAR_AUTH_EMAIL_DIAG__, false, 'diagnóstico não pode armazenar e-mail ou PII');

  // email_address_not_authorized (SMTP padrão do Supabase): NÃO mente dizendo que enviou
  const rUnauth = RP.classifyAuthEmailResponse(400, { error_code: 'email_address_not_authorized', msg: 'Email address not authorized' });
  assert.equal(rUnauth.ok, false);
  assert.equal(rUnauth.kind, 'delivery_error');
  assert.match(rUnauth.message, /não foi possível enviar/i);
  assert.doesNotMatch(rUnauth.message, /smtp|supabase/i);

  // 500 falha SMTP: mensagem útil e segura, sem detalhes técnicos internos
  const r500 = RP.classifyAuthEmailResponse(500, { error_code: 'unexpected_failure', msg: 'Error sending recovery email' });
  assert.equal(r500.ok, false);
  assert.equal(r500.kind, 'delivery_error');
  assert.match(r500.message, /não foi possível enviar/i);

  // Falha de rede: retorna erro de conexão sem falso positivo
  const rNet = await RP.requestPasswordRecoveryEmail('teste@teste.com', async () => { throw new Error('network down'); });
  assert.equal(rNet.ok, false);
  assert.equal(rNet.kind, 'network');
  assert.match(rNet.message, /conectar/i);

  // ui-theme-auth.js: classificador de recuperação e sanitização de erros de cadastro/login
  const ui429 = DS.classifyRecoverResponse(429, { error_code: 'over_email_send_rate_limit', msg: 'For security purposes, you can only request this after 48 seconds.' });
  assert.equal(ui429.ok, false);
  assert.equal(ui429.retryAfterSec, 48);
  assert.match(DS.sanitizeAuthError('email rate limit exceeded', 'signup', { status: 429, code: 'over_email_send_rate_limit' }), /limite temporário/i);
  assert.match(DS.sanitizeAuthError('Email address not authorized', 'signup', { status: 400, code: 'email_address_not_authorized' }), /não foi possível enviar/i);
  assert.match(DS.sanitizeAuthError('User already registered', 'signup', { status: 422 }), /não foi possível concluir o cadastro/i);
});

test('6. platform-master-api não engole erros de convite/recuperação e app.html envia redirect_to no cadastro', () => {
  const edgeSrc = fs.readFileSync(path.join(ROOT, 'supabase', 'functions', 'platform-master-api', 'index.ts'), 'utf8');
  const appHtml = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');
  assert.match(edgeSrc, /function formatAuthEmailServerError/);
  assert.doesNotMatch(edgeSrc, /inviteUserByEmail\([\s\S]{0,120}\)\.catch\(\(\) => \{\}\)/, 'resend_invite não deve engolir erros');
  assert.match(appHtml, /signup\?redirect_to=/, 'signup deve informar redirect_to para /app.html');
});
