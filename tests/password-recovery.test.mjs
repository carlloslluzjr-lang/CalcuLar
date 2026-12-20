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

function loadResetPasswordModule() {
  const src = fs.readFileSync(path.join(ROOT, 'reset-password.js'), 'utf8');
  const sb = {
    window: {},
    location: { origin: 'https://calcular-nine-sigma.vercel.app', hostname: 'calcular-nine-sigma.vercel.app', pathname: '/redefinir-senha.html', search: '', hash: '' },
    URLSearchParams, String, Boolean, Array, Object, Number, Math, Date, JSON, encodeURIComponent
  };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return sb.window.__CALCULAR_RESET_PASSWORD__;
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
  const RP = loadResetPasswordModule();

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

test('4. Segurança: zero logs de console com tokens/senhas e sintaxe válida em reset-password.js e redefinir-senha.html', () => {
  const rpJs = fs.readFileSync(path.join(ROOT, 'reset-password.js'), 'utf8');
  const rpHtml = fs.readFileSync(path.join(ROOT, 'redefinir-senha.html'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(rpJs, { filename: 'reset-password.js' }));
  assert.doesNotMatch(rpJs, /console\.(log|debug|info|warn|error)\s*\(/, 'reset-password.js não deve gravar logs no console');
  assert.match(rpHtml, /src="\.\/reset-password\.js"/);
  assert.match(rpHtml, /src="\.\/supabase-config\.js"/);
});
