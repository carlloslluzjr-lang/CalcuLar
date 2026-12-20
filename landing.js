/* ============================================================================
 * CalcuLar — Engine Ultraleve das 5 Cenas (sem Canvas, zero dependências)
 * Atualiza --p (0..1) apenas nas cenas visíveis via IntersectionObserver + rAF.
 * ============================================================================ */
(function () {
  'use strict';

  const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = reducedQuery.matches;
  reducedQuery.addEventListener?.('change', (e) => {
    reducedMotion = e.matches;
    updateScenes();
  });

  // 1. Barra de ambiente local somente em localhost/127.0.0.1
  const localBar = document.getElementById('localDevTopBanner');
  if (localBar && ['localhost', '127.0.0.1'].includes(location.hostname)) {
    localBar.hidden = false;
    localBar.classList.add('show');
    document.body.classList.add('has-local-bar');
  }

  // 2. Menu mobile acessível
  const menuBtn = document.getElementById('mobileMenuBtn');
  const navLinks = document.getElementById('mainNav');
  if (menuBtn && navLinks) {
    menuBtn.addEventListener('click', () => {
      const open = navLinks.classList.toggle('open');
      menuBtn.setAttribute('aria-expanded', String(open));
    });
    navLinks.querySelectorAll('a').forEach((a) => {
      a.addEventListener('click', () => {
        navLinks.classList.remove('open');
        menuBtn.setAttribute('aria-expanded', 'false');
      });
    });
  }

  // 3. Atualização suave de --p nas 5 cenas (sempre sincronizada mesmo em saltos de âncora)
  const header = document.getElementById('siteHeader');
  const scenes = [...document.querySelectorAll('.scene')];

  let ticking = false;
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  function updateScenes() {
    ticking = false;
    const scrollY = window.scrollY || 0;
    if (header) header.classList.toggle('scrolled', scrollY > 16);

    const vh = Math.max(1, window.innerHeight);
    for (const scene of scenes) {
      if (reducedMotion) {
        scene.style.setProperty('--p', '0.5');
        continue;
      }
      const rect = scene.getBoundingClientRect();
      if (rect.bottom < -vh * 0.5 || rect.top > vh * 1.5) continue;
      const total = Math.max(1, rect.height + vh * 0.4);
      const p = clamp01((vh * 0.7 - rect.top) / total);
      scene.style.setProperty('--p', p.toFixed(4));
    }
  }

  function onScroll() {
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(updateScenes);
    }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  updateScenes();

  // 4. Modal "Solicitar demonstração" (validação, anti-robô, LGPD e origem "site")
  const modal = document.getElementById('demoModal');
  const form = document.getElementById('demoForm');
  const statusEl = document.getElementById('demoStatus');
  const submitBtn = document.getElementById('demoSubmitBtn');
  let modalOpenedAt = 0;

  function openDemoModal() {
    if (!modal) return;
    modalOpenedAt = Date.now();
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    document.getElementById('demoName')?.focus();
  }

  function closeDemoModal() {
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }

  document.querySelectorAll('[data-open-demo]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      openDemoModal();
    });
  });
  document.getElementById('demoCloseBtn')?.addEventListener('click', closeDemoModal);
  modal?.addEventListener('click', (e) => { if (e.target === modal) closeDemoModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal?.classList.contains('open')) closeDemoModal();
  });

  function showStatus(msg, isErr) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.className = `demo-status show ${isErr ? 'err' : 'ok'}`;
  }

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if ((document.getElementById('demoWebsite')?.value || '').trim()) {
      showStatus('Solicitação recebida.', false);
      form.reset();
      return;
    }
    if (Date.now() - modalOpenedAt < 1000) {
      showStatus('Aguarde um instante e tente novamente.', true);
      return;
    }

    const name = (document.getElementById('demoName')?.value || '').trim();
    const company = (document.getElementById('demoCompany')?.value || '').trim();
    const segment = document.getElementById('demoSegment')?.value || 'incorporadora';
    const phone = (document.getElementById('demoPhone')?.value || '').trim();
    const email = (document.getElementById('demoEmail')?.value || '').trim();
    const consent = Boolean(document.getElementById('demoConsent')?.checked);

    if (name.length < 2) return showStatus('Informe seu nome.', true);
    if (!phone && !email) return showStatus('Informe WhatsApp ou e-mail.', true);
    if (!consent) return showStatus('Confirme o aviso de privacidade (LGPD).', true);

    submitBtn.disabled = true;
    submitBtn.textContent = 'Enviando…';

    try {
      const lead = {
        id: `site-lead-${Date.now()}`,
        name,
        company,
        segment,
        phone,
        email,
        origin: 'site',
        lgpd_consent: true,
        created_at: new Date().toISOString()
      };

      if (['localhost', '127.0.0.1'].includes(location.hostname)) {
        try {
          const raw = localStorage.getItem('calcular_admin_store_v1');
          const store = raw ? JSON.parse(raw) : {};
          if (!Array.isArray(store.site_demo_leads)) store.site_demo_leads = [];
          store.site_demo_leads.push(lead);
          if (Array.isArray(store.customers)) {
            store.customers.unshift({
              id: lead.id,
              organization_id: store.org?.id || 'admin-org',
              name: company ? `${name} (${company})` : name,
              phone,
              email,
              source: 'site',
              notes: `Demonstração via site · ${segment}`,
              created_at: lead.created_at
            });
          }
          localStorage.setItem('calcular_admin_store_v1', JSON.stringify(store));
        } catch {}
      }

      const cfg = window.CALCULAR_SUPABASE || {};
      const demoToken = window.CALCULAR_DEMO_TOKEN || '';
      if (cfg.url && cfg.key && demoToken) {
        await fetch(cfg.url.replace(/\/$/, '') + '/rest/v1/rpc/submit_public_lead', {
          method: 'POST',
          headers: {
            apikey: cfg.key,
            Authorization: 'Bearer ' + cfg.key,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            p_token: demoToken,
            p_name: company ? `${name} · ${company}` : name,
            p_email: email,
            p_phone: phone,
            p_consent: true,
            p_website: ''
          })
        });
      }

      form.reset();
      showStatus('Solicitação registrada. Nossa equipe entrará em contato em breve.', false);
    } catch {
      showStatus('Não foi possível enviar agora. Tente novamente.', true);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Enviar solicitação';
    }
  });
})();


// Alternância Mensal / Anual na seção de Planos da Landing Page + leitura dinâmica de preços do banco
(function () {
  const btns = document.querySelectorAll('[data-landing-cycle]');
  if (!btns.length) return;
  let cycle = 'mensal';
  let loadedPlans = null;

  function fmtCents(c) {
    if (c === null || c === undefined || c === '') return null;
    const n = Number(c) / 100;
    if (!Number.isFinite(n)) return null;
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(n);
  }

  function syncCycle() {
    btns.forEach((b) => b.classList.toggle('active', b.dataset.landingCycle === cycle));
    document.querySelectorAll('[data-plan-price]').forEach((el) => {
      const code = el.dataset.planPrice;
      const plan = Array.isArray(loadedPlans) ? loadedPlans.find((p) => p.code === code) : null;
      const suffix = cycle === 'anual' ? '/ano' : '/mês';
      if (plan) {
        const cents = cycle === 'anual' ? plan.annual_price_cents : plan.monthly_price_cents;
        const formatted = fmtCents(cents);
        if (formatted) {
          el.innerHTML = `${formatted} <small data-cycle-label>${suffix}</small>`;
        } else {
          el.innerHTML = `${plan.contact_only ? 'Sob consulta' : 'Valor a confirmar'} <small data-cycle-label>${suffix}</small>`;
        }
      } else {
        const lbl = el.querySelector('[data-cycle-label]');
        if (lbl) lbl.textContent = suffix;
      }
    });
    document.querySelectorAll('[data-plan-cta]').forEach((a) => {
      const plan = a.dataset.planCta;
      a.href = `./app.html?plano=${encodeURIComponent(plan)}&ciclo=${encodeURIComponent(cycle)}&acao=cadastro`;
    });
  }

  btns.forEach((b) => b.addEventListener('click', () => {
    cycle = b.dataset.landingCycle;
    syncCycle();
  }));

  syncCycle();

  const cfg = window.CALCULAR_SUPABASE || {};
  if (cfg.url && cfg.key) {
    fetch(`${cfg.url.replace(/\/$/, '')}/rest/v1/subscription_plans?select=code,monthly_price_cents,annual_price_cents,contact_only&active=eq.true`, {
      headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` }
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((rows) => {
        if (Array.isArray(rows) && rows.length) {
          loadedPlans = rows;
          syncCycle();
        }
      })
      .catch(() => {});
  }
})();
