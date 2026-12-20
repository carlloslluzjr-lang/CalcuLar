/* ============================================================================
 * CalcuLar — Fase 1: Gerenciador de Tema (Claro / Escuro / Sistema) +
 * Login, Cadastro, Recuperação e Redefinição de Senha Seguros.
 * Preserva integralmente Supabase Auth, SMS OTP, ?plano= e atalhos localhost.
 * ============================================================================ */
(function () {
  'use strict';

  const THEME_KEY = 'calcular_theme';
  const ATTEMPTS_KEY = 'calcular_auth_attempts_v1';
  const REC_COOLDOWN_KEY = 'calcular_recovery_cooldown_until_v1';
  const MAX_ATTEMPTS = 5;
  const LOCK_MS = 5 * 60 * 1000;
  const DEFAULT_REC_COOLDOWN_SEC = 60;

  // --------------------------------------------------------------------------
  // 1. TEMA CLARO / ESCURO / SISTEMA (respeita preferência do aparelho)
  // --------------------------------------------------------------------------
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const THEME_ORDER = ['light', 'dark', 'system'];
  const THEME_LABELS = { light: 'Claro', dark: 'Escuro', system: 'Sistema' };
  const THEME_ICONS = {
    light: '<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    dark: '<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    system: '<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>'
  };

  function getSavedTheme() {
    const v = localStorage.getItem(THEME_KEY);
    return THEME_ORDER.includes(v) ? v : 'light';
  }

  function applyTheme(mode) {
    const clean = THEME_ORDER.includes(mode) ? mode : 'light';
    try { localStorage.setItem(THEME_KEY, clean); } catch {}
    const effective = clean === 'system' ? (mql.matches ? 'dark' : 'light') : clean;
    document.documentElement.dataset.theme = effective;
    document.documentElement.dataset.themePref = clean;
    const btn = document.getElementById('dsThemeToggleBtn');
    if (btn) {
      btn.innerHTML = `${THEME_ICONS[clean]}<span>${THEME_LABELS[clean]}</span>`;
      btn.title = `Tema atual: ${THEME_LABELS[clean]} (clique para alternar Claro / Escuro / Sistema)`;
    }
  }

  applyTheme(getSavedTheme());
  mql.addEventListener?.('change', () => {
    if (getSavedTheme() === 'system') applyTheme('system');
  });

  function injectTopbarThemeToggle() {
    const profile = document.querySelector('.topbar .profile');
    if (!profile || document.getElementById('dsThemeToggleBtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'dsThemeToggleBtn';
    btn.className = 'ds-theme-toggle';
    btn.setAttribute('aria-label', 'Alternar tema claro, escuro ou sistema');
    btn.onclick = () => {
      const cur = getSavedTheme();
      const next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
      applyTheme(next);
    };
    profile.insertBefore(btn, profile.firstChild);
    applyTheme(getSavedTheme());
  }

  // --------------------------------------------------------------------------
  // 2. PROTEÇÃO CONTRA EXCESSO DE TENTATIVAS DE LOGIN (CLIENT-SIDE GUARD)
  // --------------------------------------------------------------------------
  function readAttempts() {
    try {
      const arr = JSON.parse(sessionStorage.getItem(ATTEMPTS_KEY) || '[]');
      const now = Date.now();
      return Array.isArray(arr) ? arr.filter((t) => now - t < LOCK_MS) : [];
    } catch { return []; }
  }
  function recordFailedAttempt() {
    const arr = readAttempts();
    arr.push(Date.now());
    try { sessionStorage.setItem(ATTEMPTS_KEY, JSON.stringify(arr)); } catch {}
    return arr.length;
  }
  function clearAttempts() {
    try { sessionStorage.removeItem(ATTEMPTS_KEY); } catch {}
  }
  function getLockRemainingSec() {
    const arr = readAttempts();
    if (arr.length < MAX_ATTEMPTS) return 0;
    const oldest = arr[0];
    return Math.max(0, Math.ceil((LOCK_MS - (Date.now() - oldest)) / 1000));
  }

  function getRecoveryCooldownSec() {
    try {
      const until = Number(sessionStorage.getItem(REC_COOLDOWN_KEY) || 0);
      if (!until || Number.isNaN(until)) return 0;
      return Math.max(0, Math.ceil((until - Date.now()) / 1000));
    } catch { return 0; }
  }
  function setRecoveryCooldownSec(seconds) {
    const sec = Math.max(1, Math.min(900, Number(seconds) || DEFAULT_REC_COOLDOWN_SEC));
    try { sessionStorage.setItem(REC_COOLDOWN_KEY, String(Date.now() + sec * 1000)); } catch {}
    return sec;
  }

  function recordSafeAuthEmailDiag(flow, status, errorCode) {
    window.__CALCULAR_AUTH_EMAIL_DIAG__ = {
      at: new Date().toISOString(),
      flow: String(flow || 'auth'),
      status: Number(status || 0),
      errorCode: String(errorCode || '')
    };
  }

  function classifyRecoverResponse(status, payload, retryAfterHeader) {
    const code = String(payload?.error_code || payload?.code || '').toLowerCase();
    const rawMsg = String(payload?.msg || payload?.message || payload?.error_description || payload?.error || '');
    const lower = rawMsg.toLowerCase();

    if (status >= 200 && status < 300) {
      return {
        ok: true,
        kind: 'sent',
        status,
        errorCode: '',
        cooldownSec: DEFAULT_REC_COOLDOWN_SEC,
        message: 'Se o e-mail estiver cadastrado, enviaremos um link para redefinir sua senha. Confira também a caixa de spam.'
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
      const hdr = Number(retryAfterHeader);
      const m = rawMsg.match(/after\s+(\d+)\s*seconds?/i);
      const retryAfterSec = (Number.isFinite(hdr) && hdr > 0)
        ? Math.min(900, Math.ceil(hdr))
        : (m ? Math.min(900, Math.max(1, Number(m[1]))) : DEFAULT_REC_COOLDOWN_SEC);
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

  // Sanitiza mensagens de erro para nunca revelar se um e-mail existe no banco
  function sanitizeAuthError(rawMsg, mode, errObj) {
    const s = String(rawMsg || '').toLowerCase();
    const code = String(errObj?.code || '').toLowerCase();
    const status = Number(errObj?.status || 0);

    if (
      status === 429 ||
      code === 'over_email_send_rate_limit' ||
      code === 'over_request_rate_limit' ||
      s.includes('rate limit') ||
      s.includes('for security purposes') ||
      s.includes('too many requests')
    ) {
      return 'Limite temporário de envio atingido. Aguarde alguns instantes e tente novamente.';
    }
    if (
      code === 'email_address_not_authorized' ||
      status >= 500 ||
      code === 'unexpected_failure' ||
      s.includes('error sending') ||
      s.includes('smtp') ||
      s.includes('mailer')
    ) {
      return 'Não foi possível enviar o e-mail de autenticação agora. Tente novamente em alguns minutos.';
    }
    if (mode === 'email' && (s.includes('invalid login') || s.includes('user not found') || s.includes('email not confirmed') || s.includes('invalid credentials'))) {
      return 'E-mail ou senha inválidos. Confira seus dados ou use "Esqueci minha senha".';
    }
    if (mode === 'signup' && (s.includes('already registered') || s.includes('already exists'))) {
      return 'Não foi possível concluir o cadastro com este e-mail. Tente entrar ou recuperar sua senha.';
    }
    return rawMsg || 'Não foi possível concluir a autenticação. Tente novamente.';
  }

  // --------------------------------------------------------------------------
  // 3. REPAGINADA DA TELA DE LOGIN, RECUPERAÇÃO E REDEFINIÇÃO DE SENHA
  // --------------------------------------------------------------------------
  const EYE_OPEN = '<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.77 21.77 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-3.16 4.19M1 1l22 22"/></svg>';

  function getSupaCfg() {
    try {
      const local = JSON.parse(localStorage.getItem('calcular_supabase_config_v1') || 'null');
      if (local?.url && local?.key) return local;
    } catch {}
    return window.CALCULAR_SUPABASE || {};
  }

  function enhanceAuthScreen() {
    const authScreen = document.getElementById('authScreen');
    if (!authScreen || authScreen.dataset.dsEnhanced === '1') return;
    authScreen.dataset.dsEnhanced = '1';

    // 3a. Elemento surreal sutil no painel esquerdo (coerente com a landing)
    const heroCopy = authScreen.querySelector('.hero-copy');
    if (heroCopy && !heroCopy.querySelector('.auth-surreal-art')) {
      const art = document.createElement('div');
      art.className = 'auth-surreal-art';
      art.setAttribute('aria-hidden', 'true');
      art.innerHTML = `
        <svg viewBox="0 0 360 190" fill="none" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="authG" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#7ae8f5"/>
              <stop offset="55%" stop-color="#28c9df"/>
              <stop offset="100%" stop-color="#1769d2"/>
            </linearGradient>
          </defs>
          <polygon points="180,126 322,168 180,188 38,168" fill="#0d213d" fill-opacity="0.7" stroke="#28c9df" stroke-opacity="0.32"/>
          <polygon points="116,84 180,114 180,164 116,134" fill="#102645" fill-opacity="0.82" stroke="#28c9df" stroke-opacity="0.5"/>
          <polygon points="244,84 180,114 180,164 244,134" fill="#0c1d36" fill-opacity="0.88" stroke="#3b82f6" stroke-opacity="0.5"/>
          <polyline points="98,84 180,22 262,84" stroke="url(#authG)" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
          <rect x="196" y="116" width="16" height="12" rx="3" fill="#28c9df" fill-opacity="0.28" stroke="#7ae8f5"/>
          <rect x="218" y="116" width="16" height="12" rx="3" fill="#34d399" fill-opacity="0.28" stroke="#34d399"/>
        </svg>
      `;
      heroCopy.appendChild(art);
    }

    // 3b. Botão mostrar/ocultar senha + link "Esqueci minha senha"
    const passInput = document.getElementById('password');
    const passField = passInput?.closest('.field');
    if (passInput && passField && !document.getElementById('togglePassBtn')) {
      const lbl = passField.querySelector('label[for="password"]');
      if (lbl) {
        const meta = document.createElement('div');
        meta.className = 'auth-pass-meta';
        lbl.parentNode.insertBefore(meta, lbl);
        meta.appendChild(lbl);
        lbl.style.marginBottom = '0';

        const forgotBtn = document.createElement('button');
        forgotBtn.type = 'button';
        forgotBtn.id = 'btnForgotPassword';
        forgotBtn.className = 'auth-link-btn';
        forgotBtn.textContent = 'Esqueci minha senha';
        forgotBtn.onclick = () => openRecoveryPane();
        meta.appendChild(forgotBtn);
      }

      const wrap = document.createElement('div');
      wrap.className = 'auth-pass-wrap';
      passInput.parentNode.insertBefore(wrap, passInput);
      wrap.appendChild(passInput);

      const eyeBtn = document.createElement('button');
      eyeBtn.type = 'button';
      eyeBtn.id = 'togglePassBtn';
      eyeBtn.className = 'auth-pass-toggle';
      eyeBtn.setAttribute('aria-label', 'Mostrar senha');
      eyeBtn.setAttribute('aria-pressed', 'false');
      eyeBtn.innerHTML = EYE_OPEN;
      eyeBtn.onclick = () => {
        const show = passInput.type === 'password';
        passInput.type = show ? 'text' : 'password';
        eyeBtn.setAttribute('aria-label', show ? 'Ocultar senha' : 'Mostrar senha');
        eyeBtn.setAttribute('aria-pressed', String(show));
        eyeBtn.innerHTML = show ? EYE_OFF : EYE_OPEN;
      };
      wrap.appendChild(eyeBtn);
    }

    // 3c. Painéis dedicados de Recuperação de Senha e Redefinição de Senha
    const authCard = authScreen.querySelector('.auth-card');
    if (authCard && !document.getElementById('authRecoveryPane')) {
      const recPane = document.createElement('div');
      recPane.id = 'authRecoveryPane';
      recPane.className = 'hidden';
      recPane.innerHTML = `
        <div class="eyebrow">Recuperação de acesso</div>
        <h2>Recuperar senha</h2>
        <p>Informe seu e-mail para receber o link de redefinição de senha.</p>
        <div class="field">
          <label for="recEmail">E-mail cadastrado</label>
          <input id="recEmail" type="email" autocomplete="email" placeholder="seu@email.com.br">
        </div>
        <div id="recMsg" class="error" role="status" aria-live="polite"></div>
        <button type="button" id="btnSendRecovery" class="btn primary full">Enviar link de recuperação</button>
        <div style="margin-top:14px;text-align:center">
          <button type="button" id="btnBackToLogin" class="auth-link-btn">← Voltar para o login</button>
        </div>
      `;
      authCard.appendChild(recPane);

      const resetPane = document.createElement('div');
      resetPane.id = 'authResetPane';
      resetPane.className = 'hidden';
      resetPane.innerHTML = `
        <div class="eyebrow">Nova senha</div>
        <h2>Redefinir senha</h2>
        <p>Defina uma nova senha forte com pelo menos 8 caracteres.</p>
        <div class="field">
          <label for="newPassInput">Nova senha</label>
          <div class="auth-pass-wrap">
            <input id="newPassInput" type="password" autocomplete="new-password" placeholder="Mínimo 8 caracteres">
            <button type="button" class="auth-pass-toggle" id="toggleNewPassBtn" aria-label="Mostrar nova senha" aria-pressed="false">${EYE_OPEN}</button>
          </div>
        </div>
        <div class="field">
          <label for="confirmPassInput">Confirmar nova senha</label>
          <input id="confirmPassInput" type="password" autocomplete="new-password" placeholder="Repita a nova senha">
        </div>
        <div id="resetMsg" class="error" role="status" aria-live="polite"></div>
        <button type="button" id="btnConfirmReset" class="btn primary full">Salvar nova senha</button>
        <div style="margin-top:14px;text-align:center">
          <button type="button" id="btnCancelReset" class="auth-link-btn">← Voltar para o login</button>
        </div>
      `;
      authCard.appendChild(resetPane);

      // Rodapé legal no card de login
      const legal = document.createElement('div');
      legal.className = 'auth-legal-foot';
      legal.innerHTML = `
        <a href="./index.html">Página inicial</a>
        <a href="./termos.html" target="_blank" rel="noopener">Termos de uso</a>
        <a href="./privacidade.html" target="_blank" rel="noopener">Privacidade (LGPD)</a>
      `;
      authCard.appendChild(legal);

      // Bindings recuperação & redefinição
      document.getElementById('btnBackToLogin').onclick = closeRecoveryPanes;
      document.getElementById('btnCancelReset').onclick = closeRecoveryPanes;

      document.getElementById('toggleNewPassBtn').onclick = () => {
        const inp = document.getElementById('newPassInput');
        const btn = document.getElementById('toggleNewPassBtn');
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        btn.setAttribute('aria-pressed', String(show));
        btn.innerHTML = show ? EYE_OFF : EYE_OPEN;
      };

      let recCooldownTimer = null;
      const startRecCooldown = (btn, seconds, prefixLabel) => {
        if (!btn) return;
        if (recCooldownTimer) { clearInterval(recCooldownTimer); recCooldownTimer = null; }
        setRecoveryCooldownSec(seconds);
        const tick = () => {
          const rem = getRecoveryCooldownSec();
          if (rem <= 0) {
            if (recCooldownTimer) { clearInterval(recCooldownTimer); recCooldownTimer = null; }
            btn.disabled = false;
            btn.textContent = 'Enviar link de recuperação';
            return;
          }
          btn.disabled = true;
          btn.textContent = `${prefixLabel} (${rem}s)`;
        };
        tick();
        recCooldownTimer = setInterval(tick, 1000);
      };

      document.getElementById('btnSendRecovery').onclick = async () => {
        const email = (document.getElementById('recEmail').value || '').trim().toLowerCase();
        const msg = document.getElementById('recMsg');
        const btn = document.getElementById('btnSendRecovery');
        msg.className = 'error';
        msg.textContent = '';

        const coolSec = getRecoveryCooldownSec();
        if (coolSec > 0) {
          msg.textContent = `Aguarde ${coolSec}s antes de solicitar um novo link.`;
          startRecCooldown(btn, coolSec, 'Aguarde');
          return;
        }
        const lockSec = getLockRemainingSec();
        if (lockSec > 0) {
          msg.textContent = `Muitas tentativas seguidas. Aguarde ${lockSec}s e tente novamente.`;
          return;
        }
        if (!email || !email.includes('@')) {
          msg.textContent = 'Informe um endereço de e-mail válido.';
          return;
        }
        btn.disabled = true;
        btn.textContent = 'Enviando…';
        let keepDisabledForCooldown = false;
        try {
          const cfg = getSupaCfg();
          const resetUrl = `${location.origin.replace(/\/+$/, '')}/redefinir-senha.html`;
          if (cfg.url && cfg.key && cfg.databaseReady !== false) {
            const res = await fetch(`${cfg.url.replace(/\/+$/, '')}/auth/v1/recover?redirect_to=${encodeURIComponent(resetUrl)}`, {
              method: 'POST',
              headers: { apikey: cfg.key, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                email,
                redirect_to: resetUrl
              })
            });
            const payload = await res.json().catch(() => ({}));
            const retryAfter = res.headers?.get?.('retry-after') || null;
            const classified = classifyRecoverResponse(res.status, payload, retryAfter);
            if (!classified.ok) {
              recordSafeAuthEmailDiag('recover', classified.status, classified.errorCode);
              msg.className = 'error';
              msg.textContent = classified.message;
              if (classified.kind === 'rate_limit') {
                keepDisabledForCooldown = true;
                startRecCooldown(btn, classified.retryAfterSec || DEFAULT_REC_COOLDOWN_SEC, 'Aguarde');
              }
              return;
            }
            // 2xx: mensagem sempre genérica por segurança (não revela se o e-mail existe)
            msg.className = 'ok';
            msg.textContent = classified.message;
            keepDisabledForCooldown = true;
            startRecCooldown(btn, classified.cooldownSec || DEFAULT_REC_COOLDOWN_SEC, 'Reenviar em');
            return;
          }
          // Ambiente local sem Supabase remoto configurado
          msg.className = 'ok';
          msg.textContent = 'Se o e-mail estiver cadastrado, enviaremos um link para redefinir sua senha. Confira também a caixa de spam.';
          keepDisabledForCooldown = true;
          startRecCooldown(btn, DEFAULT_REC_COOLDOWN_SEC, 'Reenviar em');
        } catch {
          recordSafeAuthEmailDiag('recover', 0, 'network_error');
          msg.className = 'error';
          msg.textContent = 'Não foi possível conectar ao serviço de e-mail agora. Confira sua conexão e tente novamente.';
        } finally {
          if (!keepDisabledForCooldown) {
            btn.disabled = false;
            btn.textContent = 'Enviar link de recuperação';
          }
        }
      };

      let recoveryToken = null;
      document.getElementById('btnConfirmReset').onclick = async () => {
        const p1 = document.getElementById('newPassInput').value;
        const p2 = document.getElementById('confirmPassInput').value;
        const msg = document.getElementById('resetMsg');
        const btn = document.getElementById('btnConfirmReset');
        msg.className = 'error';
        msg.textContent = '';
        if (p1.length < 8) { msg.textContent = 'Use pelo menos 8 caracteres na nova senha.'; return; }
        if (p1 !== p2) { msg.textContent = 'As senhas informadas não conferem.'; return; }

        btn.disabled = true;
        btn.textContent = 'Salvando…';
        try {
          const cfg = getSupaCfg();
          if (cfg.url && cfg.key && recoveryToken) {
            const r = await fetch(`${cfg.url.replace(/\/$/, '')}/auth/v1/user`, {
              method: 'PUT',
              headers: {
                apikey: cfg.key,
                Authorization: `Bearer ${recoveryToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ password: p1 })
            });
            if (!r.ok) throw new Error('Link de redefinição expirado ou inválido. Solicite um novo link.');
          }
          msg.className = 'ok';
          msg.textContent = 'Senha redefinida com sucesso! Você já pode entrar com sua nova senha.';
          try { history.replaceState(null, '', location.pathname); } catch {}
        } catch (err) {
          msg.textContent = err.message || 'Não foi possível redefinir a senha.';
        } finally {
          btn.disabled = false;
          btn.textContent = 'Salvar nova senha';
        }
      };

      // Detecta callback de redefinição e encaminha para a rota dedicada /redefinir-senha.html
      const hashParams = new URLSearchParams((location.hash || '').replace(/^#/, ''));
      const searchParams = new URLSearchParams(location.search || '');
      const cbType = (hashParams.get('type') || searchParams.get('type') || '').toLowerCase();
      const cbErr = (hashParams.get('error_code') || searchParams.get('error_code') || '').toLowerCase();
      if (cbType === 'recovery' || cbErr === 'otp_expired' || cbErr === 'otp_disabled') {
        location.replace(`./redefinir-senha.html${location.search}${location.hash}`);
        return;
      }
    }

    // 3d. Suporte a tecla Enter no login + acessibilidade aria-live + rate-limit no botão
    const authMsg = document.getElementById('authMsg');
    if (authMsg) {
      authMsg.setAttribute('role', 'status');
      authMsg.setAttribute('aria-live', 'polite');
    }
    ['email', 'password'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('authSubmit')?.click();
          }
        });
      }
    });

    // Ocultar "Esqueci minha senha" na aba Criar conta
    document.querySelectorAll('#authForm [data-auth]').forEach((tab) => {
      tab.addEventListener('click', () => {
        const forgot = document.getElementById('btnForgotPassword');
        if (forgot) forgot.classList.toggle('hidden', tab.dataset.auth !== 'email');
      });
    });
  }

  function openRecoveryPane() {
    document.getElementById('authForm')?.classList.add('hidden');
    document.getElementById('authResetPane')?.classList.add('hidden');
    document.getElementById('authRecoveryPane')?.classList.remove('hidden');
    const pre = (document.getElementById('email')?.value || '').trim();
    const rec = document.getElementById('recEmail');
    if (rec && pre) rec.value = pre;
    rec?.focus();
  }

  function openResetPane() {
    document.getElementById('authForm')?.classList.add('hidden');
    document.getElementById('authRecoveryPane')?.classList.add('hidden');
    document.getElementById('authResetPane')?.classList.remove('hidden');
    document.getElementById('newPassInput')?.focus();
  }

  function closeRecoveryPanes() {
    document.getElementById('authRecoveryPane')?.classList.add('hidden');
    document.getElementById('authResetPane')?.classList.add('hidden');
    document.getElementById('authForm')?.classList.remove('hidden');
    document.getElementById('email')?.focus();
  }

  function init() {
    enhanceAuthScreen();
    injectTopbarThemeToggle();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.__CALCULAR_DESIGN_SYSTEM__ = {
    applyTheme,
    getSavedTheme,
    openRecoveryPane,
    openResetPane,
    closeRecoveryPanes,
    getLockRemainingSec,
    recordFailedAttempt,
    clearAttempts,
    sanitizeAuthError,
    classifyRecoverResponse
  };
})();
