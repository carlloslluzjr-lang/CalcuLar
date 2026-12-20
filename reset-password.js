/* ============================================================================
 * CalcuLar — Fluxo Seguro de Redefinição de Senha (redefinir-senha.html)
 * Suporta:
 *  - Fluxo implícito (#access_token=...&type=recovery)
 *  - Fluxo token_hash (?token_hash=...&type=recovery -> POST /auth/v1/verify)
 *  - Tratamento seguro de erros (link expirado, já usado, adulterado, PKCE)
 *  - Proteção contra excesso de tentativas (rate-limit local + servidor)
 *  - Nunca loga tokens, códigos ou senhas no console, mensagens ou storage.
 * ============================================================================ */
(function () {
  'use strict';

  const THEME_KEY = 'calcular_theme';
  const ATTEMPTS_KEY = 'calcular_recovery_attempts_v1';
  const COOLDOWN_KEY = 'calcular_recovery_cooldown_until_v1';
  const MAX_ATTEMPTS = 5;
  const LOCK_MS = 5 * 60 * 1000;
  const DEFAULT_COOLDOWN_SEC = 60;

  const EYE_OPEN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.77 21.77 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-3.16 4.19M1 1l22 22"/></svg>';

  // Aplica tema salvo do CalcuLar (Claro / Escuro / Sistema)
  function applySavedTheme() {
    try {
      const pref = localStorage.getItem(THEME_KEY) || 'light';
      const dark = pref === 'dark' || (pref === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    } catch {}
  }

  function isLocalHost() {
    return ['localhost', '127.0.0.1'].includes(location.hostname);
  }

  function getSupaCfg() {
    try {
      const local = JSON.parse(localStorage.getItem('calcular_supabase_config_v1') || 'null');
      if (local?.url && local?.key) return local;
    } catch {}
    return window.CALCULAR_SUPABASE || {};
  }

  function getResetRedirectUrl(originOverride) {
    const base = (originOverride || location.origin || '').replace(/\/+$/, '');
    return `${base}/redefinir-senha.html`;
  }

  // Rate-limit local complementar ao servidor
  function readAttempts() {
    try {
      const arr = JSON.parse(sessionStorage.getItem(ATTEMPTS_KEY) || '[]');
      const now = Date.now();
      return Array.isArray(arr) ? arr.filter((t) => now - t < LOCK_MS) : [];
    } catch { return []; }
  }
  function recordAttempt() {
    const arr = readAttempts();
    arr.push(Date.now());
    try { sessionStorage.setItem(ATTEMPTS_KEY, JSON.stringify(arr)); } catch {}
    return arr.length;
  }
  function getLockRemainingSec() {
    const arr = readAttempts();
    if (arr.length < MAX_ATTEMPTS) return 0;
    return Math.max(0, Math.ceil((LOCK_MS - (Date.now() - arr[0])) / 1000));
  }

  // Interpreta os parâmetros de recuperação da URL (hash e query) sem logar tokens
  function parseRecoveryParams(searchStr, hashStr) {
    const search = new URLSearchParams(searchStr || '');
    const hash = new URLSearchParams(String(hashStr || '').replace(/^#/, ''));

    const error = hash.get('error') || search.get('error') || null;
    const errorCode = hash.get('error_code') || search.get('error_code') || null;
    const errorDesc = hash.get('error_description') || search.get('error_description') || null;
    const type = (hash.get('type') || search.get('type') || '').toLowerCase();
    const accessToken = hash.get('access_token') || null;
    const refreshToken = hash.get('refresh_token') || null;
    const tokenHash = search.get('token_hash') || hash.get('token_hash') || null;
    const code = search.get('code') || null;
    const demoMode = search.get('demo_recovery') || null;

    return { error, errorCode, errorDesc, type, accessToken, refreshToken, tokenHash, code, demoMode };
  }

  function mapRecoveryErrorMessage(params) {
    const code = String(params.errorCode || '').toLowerCase();
    const desc = String(params.errorDesc || '').toLowerCase();
    if (code === 'otp_expired' || desc.includes('expired')) {
      return 'Este link de redefinição de senha expirou. Solicite um novo link abaixo.';
    }
    if (code === 'otp_disabled' || desc.includes('already') || desc.includes('used')) {
      return 'Este link já foi utilizado anteriormente. Solicite um novo link abaixo.';
    }
    if (params.error || code) {
      return 'O link de redefinição não é mais válido. Solicite um novo link abaixo.';
    }
    return 'Não encontramos um link de recuperação válido nesta página. Solicite um novo link abaixo.';
  }

  function validateNewPassword(p1, p2) {
    if (!p1 || p1.length < 8) return { ok: false, message: 'A nova senha deve ter pelo menos 8 caracteres.' };
    if (p1 !== p2) return { ok: false, message: 'As senhas informadas não conferem.' };
    return { ok: true };
  }

  function getCooldownRemainingSec() {
    try {
      const until = Number(sessionStorage.getItem(COOLDOWN_KEY) || 0);
      if (!until || Number.isNaN(until)) return 0;
      return Math.max(0, Math.ceil((until - Date.now()) / 1000));
    } catch { return 0; }
  }
  function setCooldownSec(seconds) {
    const sec = Math.max(1, Math.min(900, Number(seconds) || DEFAULT_COOLDOWN_SEC));
    try { sessionStorage.setItem(COOLDOWN_KEY, String(Date.now() + sec * 1000)); } catch {}
    return sec;
  }

  function recordSafeAuthEmailDiag(flow, status, errorCode) {
    if (typeof window === 'undefined') return;
    window.__CALCULAR_AUTH_EMAIL_DIAG__ = {
      at: new Date().toISOString(),
      flow: String(flow || 'recover'),
      status: Number(status || 0),
      errorCode: String(errorCode || '')
    };
  }

  function parseRetryAfterSec(retryAfterHeader, rawText) {
    const hdr = Number(retryAfterHeader);
    if (Number.isFinite(hdr) && hdr > 0) return Math.min(900, Math.ceil(hdr));
    const m = String(rawText || '').match(/after\s+(\d+)\s*seconds?/i);
    if (m) return Math.min(900, Math.max(1, Number(m[1])));
    return DEFAULT_COOLDOWN_SEC;
  }

  // Classifica a resposta real do Supabase Auth sem revelar se o e-mail existe
  // e sem mentir dizendo que enviou quando houve erro de envio ou limite de taxa.
  function classifyAuthEmailResponse(status, payload, retryAfterHeader) {
    const code = String(payload?.error_code || payload?.code || '').toLowerCase();
    const rawMsg = String(payload?.msg || payload?.message || payload?.error_description || payload?.error || '');
    const lower = rawMsg.toLowerCase();

    if (status >= 200 && status < 300) {
      return {
        ok: true,
        kind: 'sent',
        status,
        errorCode: '',
        cooldownSec: DEFAULT_COOLDOWN_SEC,
        message: 'Se o e-mail estiver cadastrado, enviaremos um novo link para redefinir sua senha. Confira também a caixa de spam.'
      };
    }

    if (
      status === 429 ||
      code === 'over_email_send_rate_limit' ||
      code === 'over_request_rate_limit' ||
      lower.includes('rate limit') ||
      lower.includes('for security purposes') ||
      lower.includes('too many requests')
    ) {
      const retryAfterSec = parseRetryAfterSec(retryAfterHeader, rawMsg);
      return {
        ok: false,
        kind: 'rate_limit',
        status,
        errorCode: code || 'over_email_send_rate_limit',
        retryAfterSec,
        message: `Limite temporário de envio de e-mails atingido. Aguarde ${retryAfterSec}s antes de solicitar um novo link.`
      };
    }

    if (
      code === 'email_address_not_authorized' ||
      status >= 500 ||
      code === 'unexpected_failure' ||
      lower.includes('smtp') ||
      lower.includes('error sending') ||
      lower.includes('mailer') ||
      lower.includes('email provider')
    ) {
      return {
        ok: false,
        kind: 'delivery_error',
        status,
        errorCode: code || (status >= 500 ? 'smtp_server_error' : 'email_delivery_failed'),
        message: 'Não foi possível enviar o e-mail de recuperação agora. Tente novamente em alguns minutos.'
      };
    }

    return {
      ok: false,
      kind: 'request_error',
      status,
      errorCode: code || `http_${status || 0}`,
      message: 'Não foi possível concluir o envio agora. Tente novamente em alguns minutos.'
    };
  }

  // Envia solicitação de recuperação com redirect_to na query string E no body JSON
  // (garante compatibilidade com todas as versões do Supabase GoTrue REST API)
  async function requestPasswordRecoveryEmail(email, fetchImpl) {
    const cfg = getSupaCfg();
    const redirectUrl = getResetRedirectUrl();
    if (!cfg.url || !cfg.key) {
      return {
        ok: true,
        kind: 'local_only',
        localOnly: true,
        status: 200,
        errorCode: '',
        cooldownSec: DEFAULT_COOLDOWN_SEC,
        redirectUrl,
        message: 'Se o e-mail estiver cadastrado, enviaremos um novo link para redefinir sua senha. Confira também a caixa de spam.'
      };
    }
    if (isLocalHost() && cfg.databaseReady === false) {
      return {
        ok: true,
        kind: 'local_only',
        localOnly: true,
        status: 200,
        errorCode: '',
        cooldownSec: DEFAULT_COOLDOWN_SEC,
        redirectUrl,
        message: 'Se o e-mail estiver cadastrado, enviaremos um novo link para redefinir sua senha. Confira também a caixa de spam.'
      };
    }

    const endpoint = `${cfg.url.replace(/\/+$/, '')}/auth/v1/recover?redirect_to=${encodeURIComponent(redirectUrl)}`;
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, redirect_to: redirectUrl })
      });
      const payload = await res.json().catch(() => ({}));
      const retryAfter = res.headers?.get?.('retry-after') || null;
      const classified = classifyAuthEmailResponse(res.status, payload, retryAfter);
      if (!classified.ok) {
        recordSafeAuthEmailDiag('recover', classified.status, classified.errorCode);
      }
      return { ...classified, redirectUrl };
    } catch {
      recordSafeAuthEmailDiag('recover', 0, 'network_error');
      return {
        ok: false,
        kind: 'network',
        status: 0,
        errorCode: 'network_error',
        redirectUrl,
        message: 'Não foi possível conectar ao serviço de e-mail agora. Confira sua conexão e tente novamente.'
      };
    }
  }

  // Estado em memória apenas (nunca grava token de recuperação em localStorage/logs)
  let recoveryAccessToken = null;
  let isLocalDemoRecovery = false;

  function showPane(id) {
    ['rpLoadingPane', 'rpResetPane', 'rpSuccessPane', 'rpRequestPane'].forEach((pid) => {
      document.getElementById(pid)?.classList.toggle('hidden', pid !== id);
    });
  }

  function setMsg(elId, type, text) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!text) {
      el.className = 'rp-msg';
      el.textContent = '';
      return;
    }
    el.className = `rp-msg show ${type}`;
    el.textContent = text;
  }

  function cleanUrlSafely() {
    try {
      history.replaceState(null, '', location.pathname);
    } catch {}
  }

  function setupPasswordToggles() {
    document.querySelectorAll('[data-toggle-pass]').forEach((btn) => {
      btn.innerHTML = EYE_OPEN;
      btn.onclick = () => {
        const input = document.getElementById(btn.dataset.togglePass);
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.setAttribute('aria-pressed', String(show));
        btn.setAttribute('aria-label', show ? 'Ocultar senha' : 'Mostrar senha');
        btn.innerHTML = show ? EYE_OFF : EYE_OPEN;
      };
    });

    const p1El = document.getElementById('rpNewPass');
    const p2El = document.getElementById('rpConfirmPass');
    const syncRules = () => {
      const v1 = p1El?.value || '';
      const v2 = p2El?.value || '';
      document.getElementById('ruleLen')?.classList.toggle('ok', v1.length >= 8);
      document.getElementById('ruleLetterNum')?.classList.toggle('ok', /[a-zA-Z]/.test(v1) && /\d/.test(v1));
      document.getElementById('ruleMatch')?.classList.toggle('ok', v1.length > 0 && v1 === v2);
    };
    p1El?.addEventListener('input', syncRules);
    p2El?.addEventListener('input', syncRules);
  }

  function showInvalidLinkState(friendlyMsg) {
    cleanUrlSafely();
    showPane('rpRequestPane');
    setMsg('rpErrorBanner', 'err', friendlyMsg);
  }

  async function initRecoveryPage() {
    applySavedTheme();
    setupPasswordToggles();

    const params = parseRecoveryParams(location.search, location.hash);
    const cfg = getSupaCfg();

    // 1. Modo de teste local explícito (?demo_recovery=valid somente em localhost)
    if (isLocalHost() && params.demoMode === 'valid') {
      isLocalDemoRecovery = true;
      cleanUrlSafely();
      showPane('rpResetPane');
      document.getElementById('rpNewPass')?.focus();
      return;
    }

    // 2. Erro explícito retornado pelo Supabase Auth (expirado, já usado, negado)
    if (params.error || params.errorCode) {
      showInvalidLinkState(mapRecoveryErrorMessage(params));
      return;
    }

    // 3. Fluxo com token_hash (?token_hash=...&type=recovery -> POST /auth/v1/verify)
    if (params.tokenHash && (!params.type || params.type === 'recovery')) {
      if (!cfg.url || !cfg.key) {
        showInvalidLinkState('Configuração de autenticação indisponível neste ambiente.');
        return;
      }
      try {
        const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/auth/v1/verify`, {
          method: 'POST',
          headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ token_hash: params.tokenHash, type: 'recovery' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.access_token) {
          showInvalidLinkState('Este link de redefinição expirou, já foi usado ou é inválido. Solicite um novo link abaixo.');
          return;
        }
        recoveryAccessToken = data.access_token;
        cleanUrlSafely();
        showPane('rpResetPane');
        document.getElementById('rpNewPass')?.focus();
        return;
      } catch {
        showInvalidLinkState('Não foi possível validar o link agora. Solicite um novo link abaixo.');
        return;
      }
    }

    // 4. Fluxo implícito (#access_token=...&type=recovery)
    if (params.accessToken && (!params.type || params.type === 'recovery')) {
      if (!cfg.url || !cfg.key) {
        showInvalidLinkState('Configuração de autenticação indisponível neste ambiente.');
        return;
      }
      try {
        // Confirma no servidor se o token de recuperação ainda é válido antes de exibir o formulário
        const userRes = await fetch(`${cfg.url.replace(/\/+$/, '')}/auth/v1/user`, {
          method: 'GET',
          headers: { apikey: cfg.key, Authorization: `Bearer ${params.accessToken}` }
        });
        if (!userRes.ok) {
          showInvalidLinkState('Este link de redefinição expirou ou já foi utilizado. Solicite um novo link abaixo.');
          return;
        }
        recoveryAccessToken = params.accessToken;
        cleanUrlSafely();
        showPane('rpResetPane');
        document.getElementById('rpNewPass')?.focus();
        return;
      } catch {
        showInvalidLinkState('Não foi possível validar o link agora. Solicite um novo link abaixo.');
        return;
      }
    }

    // 5. Fluxo PKCE (?code=...): orienta de forma segura se aberto em outro navegador/contexto
    if (params.code) {
      showInvalidLinkState('Este link foi aberto em um navegador diferente do que solicitou a recuperação ou já expirou. Solicite um novo link abaixo.');
      return;
    }

    // 6. Acesso direto sem token -> mostra formulário para solicitar link
    showPane('rpRequestPane');
    const titleEl = document.getElementById('rpReqTitle');
    const descEl = document.getElementById('rpReqDesc');
    if (titleEl) titleEl.textContent = 'Redefinir senha';
    if (descEl) descEl.textContent = 'Informe seu e-mail cadastrado para receber um novo link de redefinição de senha.';
  }

  if (typeof document !== 'undefined') {
    // Submit da nova senha
    document.getElementById('rpResetForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const p1 = document.getElementById('rpNewPass')?.value || '';
    const p2 = document.getElementById('rpConfirmPass')?.value || '';
    const btn = document.getElementById('rpSubmitBtn');
    setMsg('rpResetMsg', '', '');

    const check = validateNewPassword(p1, p2);
    if (!check.ok) {
      setMsg('rpResetMsg', 'err', check.message);
      return;
    }

    const lockSec = getLockRemainingSec();
    if (lockSec > 0) {
      setMsg('rpResetMsg', 'err', `Muitas tentativas seguidas. Aguarde ${lockSec}s e tente novamente.`);
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Salvando nova senha…'; }

    try {
      if (isLocalDemoRecovery) {
        recoveryAccessToken = null;
        showPane('rpSuccessPane');
        return;
      }

      const cfg = getSupaCfg();
      if (!cfg.url || !cfg.key || !recoveryAccessToken) {
        showInvalidLinkState('Sua sessão de redefinição expirou. Solicite um novo link abaixo.');
        return;
      }

      const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/auth/v1/user`, {
        method: 'PUT',
        headers: {
          apikey: cfg.key,
          Authorization: `Bearer ${recoveryAccessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ password: p1 })
      });

      if (!res.ok) {
        recordAttempt();
        const errData = await res.json().catch(() => ({}));
        const raw = String(errData?.msg || errData?.message || '').toLowerCase();
        if (raw.includes('same') || raw.includes('different')) {
          setMsg('rpResetMsg', 'err', 'A nova senha precisa ser diferente da senha atual.');
          return;
        }
        if (res.status === 401 || res.status === 403) {
          showInvalidLinkState('Este link de redefinição expirou ou já foi usado. Solicite um novo link abaixo.');
          return;
        }
        setMsg('rpResetMsg', 'err', 'Não foi possível atualizar a senha. Confira os requisitos e tente novamente.');
        return;
      }

      // Encerra a sessão temporária de recuperação para obrigar login limpo com a nova senha
      const tok = recoveryAccessToken;
      recoveryAccessToken = null;
      await fetch(`${cfg.url.replace(/\/+$/, '')}/auth/v1/logout`, {
        method: 'POST',
        headers: { apikey: cfg.key, Authorization: `Bearer ${tok}` }
      }).catch(() => {});

      // Limpa qualquer sessão anterior armazenada neste navegador para garantir teste real da nova senha
      try { localStorage.removeItem('calcular_supabase_session_v1'); } catch {}

      showPane('rpSuccessPane');
    } catch {
      recordAttempt();
      setMsg('rpResetMsg', 'err', 'Erro de conexão ao salvar a nova senha. Tente novamente.');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Salvar nova senha'; }
    }
  });

  let reqCooldownTimer = null;
  function startRequestCooldown(btn, seconds, prefixLabel) {
    if (!btn) return;
    if (reqCooldownTimer) { clearInterval(reqCooldownTimer); reqCooldownTimer = null; }
    setCooldownSec(seconds);
    const tick = () => {
      const rem = getCooldownRemainingSec();
      if (rem <= 0) {
        if (reqCooldownTimer) { clearInterval(reqCooldownTimer); reqCooldownTimer = null; }
        btn.disabled = false;
        btn.textContent = 'Solicitar novo link';
        return;
      }
      btn.disabled = true;
      btn.textContent = `${prefixLabel} (${rem}s)`;
    };
    tick();
    reqCooldownTimer = setInterval(tick, 1000);
  }

  // Submit de solicitação de novo link
  document.getElementById('rpRequestForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = (document.getElementById('rpReqEmail')?.value || '').trim().toLowerCase();
    const btn = document.getElementById('rpReqBtn');
    setMsg('rpReqMsg', '', '');

    const coolSec = getCooldownRemainingSec();
    if (coolSec > 0) {
      setMsg('rpReqMsg', 'err', `Aguarde ${coolSec}s antes de solicitar um novo link.`);
      startRequestCooldown(btn, coolSec, 'Aguarde');
      return;
    }

    const lockSec = getLockRemainingSec();
    if (lockSec > 0) {
      setMsg('rpReqMsg', 'err', `Muitas solicitações seguidas. Aguarde ${lockSec}s e tente novamente.`);
      return;
    }
    if (!email || !email.includes('@')) {
      setMsg('rpReqMsg', 'err', 'Informe um endereço de e-mail válido.');
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Enviando…'; }
    let keepDisabledForCooldown = false;
    try {
      recordAttempt();
      const result = await requestPasswordRecoveryEmail(email);
      if (result.ok) {
        // Mensagem sempre genérica em caso de 2xx: nunca revela se o e-mail existe na base
        setMsg('rpReqMsg', 'ok', result.message);
        keepDisabledForCooldown = true;
        startRequestCooldown(btn, result.cooldownSec || DEFAULT_COOLDOWN_SEC, 'Reenviar em');
      } else {
        setMsg('rpReqMsg', 'err', result.message);
        if (result.kind === 'rate_limit') {
          keepDisabledForCooldown = true;
          startRequestCooldown(btn, result.retryAfterSec || DEFAULT_COOLDOWN_SEC, 'Aguarde');
        }
      }
    } finally {
      if (btn && !keepDisabledForCooldown) {
        btn.disabled = false;
        btn.textContent = 'Solicitar novo link';
      }
    }
  });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initRecoveryPage);
    else initRecoveryPage();
  }

  if (typeof window !== 'undefined') {
    window.__CALCULAR_RESET_PASSWORD__ = {
      parseRecoveryParams,
      mapRecoveryErrorMessage,
      validateNewPassword,
      getResetRedirectUrl,
      classifyAuthEmailResponse,
      requestPasswordRecoveryEmail
    };
  }
})();
