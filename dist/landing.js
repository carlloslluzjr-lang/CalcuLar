/* ============================================================================
 * CalcuLar — Engine de Scrollytelling Nativa & Canvas Blueprint 2D (Fase 1)
 * 100% leve (zero dependências externas), GPU-first, respeita
 * prefers-reduced-motion e economiza bateria em dispositivos móveis.
 * ============================================================================ */
(function () {
  'use strict';

  const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  let reducedMotion = reducedMotionQuery.matches;
  reducedMotionQuery.addEventListener?.('change', (e) => {
    reducedMotion = e.matches;
    updateScrollState();
  });

  // 1. Banner local somente em localhost/127.0.0.1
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

  // 3. Progresso de rolagem (Cena 01 + barra lateral global)
  const header = document.getElementById('siteHeader');
  const heroScene = document.getElementById('inicio');
  const phaseReadout = document.getElementById('heroPhaseText');
  const railLabel = document.getElementById('scrollRailLabel');

  const HERO_PHASES = [
    { at: 0.0, text: '01/11 · A arquitetura do imóvel nasce dos números' },
    { at: 0.34, text: '01/11 · Camadas flutuantes: Simulação · Espelho · Contrato' },
    { at: 0.7, text: '01/11 · Do primeiro número à assinatura em um fluxo vivo' }
  ];

  let ticking = false;
  let heroProgress = 0;

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  function updateScrollState() {
    ticking = false;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    if (header) header.classList.toggle('scrolled', scrollY > 18);

    const docHeight = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const globalP = clamp01(scrollY / docHeight);
    document.documentElement.style.setProperty('--global-progress', String(Math.max(0.05, globalP)));
    if (railLabel) {
      railLabel.textContent = `${String(Math.round(globalP * 100)).padStart(2, '0')}%`;
    }

    if (heroScene) {
      if (reducedMotion) {
        heroProgress = 0;
        heroScene.style.setProperty('--p', '0');
      } else {
        const rect = heroScene.getBoundingClientRect();
        const runway = Math.max(1, heroScene.offsetHeight - window.innerHeight);
        heroProgress = clamp01(-rect.top / runway);
        heroScene.style.setProperty('--p', heroProgress.toFixed(4));
      }
      if (phaseReadout) {
        let label = HERO_PHASES[0].text;
        for (const ph of HERO_PHASES) {
          if (heroProgress >= ph.at) label = ph.text;
        }
        phaseReadout.textContent = label;
      }
    }
  }

  function onScroll() {
    if (!ticking) {
      ticking = true;
      requestAnimationFrame(updateScrollState);
    }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });
  updateScrollState();

  // 4. Canvas 2D Blueprint Ultraleve (perspectiva de grade + partículas de luz)
  const canvas = document.getElementById('blueprintCanvas');
  if (canvas && canvas.getContext) {
    const ctx = canvas.getContext('2d');
    const isLowPower = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || window.innerWidth < 720;
    const particleCount = isLowPower ? 18 : 34;
    let w = 0, h = 0, dpr = 1;
    let visible = true;
    let rafId = null;

    const particles = Array.from({ length: particleCount }, (_, i) => ({
      x: ((i * 73) % 100) / 100,
      y: ((i * 41) % 100) / 100,
      r: 1.2 + (i % 3) * 0.7,
      speed: 0.00018 + (i % 5) * 0.00007,
      hue: i % 3 === 0 ? '52,211,153' : '40,201,223'
    }));

    function resizeCanvas() {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, isLowPower ? 1.25 : 1.75);
      w = Math.max(320, rect.width);
      h = Math.max(320, rect.height);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawFrame(performance.now());
    }

    function drawFrame(now) {
      ctx.clearRect(0, 0, w, h);

      // Grade arquitetônica em perspectiva no terço inferior
      const horizonY = h * (0.64 - heroProgress * 0.06);
      const centerX = w * 0.54;
      ctx.strokeStyle = 'rgba(40, 201, 223, 0.10)';
      ctx.lineWidth = 1;

      const cols = isLowPower ? 10 : 16;
      for (let i = -cols; i <= cols; i++) {
        const spread = i / cols;
        ctx.beginPath();
        ctx.moveTo(centerX + spread * w * 0.16, horizonY);
        ctx.lineTo(centerX + spread * w * 1.15, h + 10);
        ctx.stroke();
      }

      const rows = isLowPower ? 6 : 9;
      const drift = reducedMotion ? 0 : ((now * 0.00008 + heroProgress * 0.6) % 1);
      for (let r = 0; r < rows; r++) {
        const t = ((r + drift) / rows);
        const y = horizonY + Math.pow(t, 1.85) * (h - horizonY + 12);
        ctx.strokeStyle = `rgba(40, 201, 223, ${(0.04 + t * 0.11).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      // Partículas luminosas ascendentes
      for (const p of particles) {
        if (!reducedMotion) {
          p.y -= p.speed * 16;
          if (p.y < -0.04) p.y = 1.04;
        }
        const px = p.x * w;
        const py = p.y * h - heroProgress * 28;
        ctx.fillStyle = `rgba(${p.hue}, 0.55)`;
        ctx.beginPath();
        ctx.arc(px, py, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function loop(now) {
      if (!visible || reducedMotion) {
        rafId = null;
        return;
      }
      drawFrame(now);
      rafId = requestAnimationFrame(loop);
    }

    const io = new IntersectionObserver((entries) => {
      visible = Boolean(entries[0]?.isIntersecting);
      if (visible && !reducedMotion && !rafId) {
        rafId = requestAnimationFrame(loop);
      }
    }, { threshold: 0.01 });
    io.observe(canvas);

    window.addEventListener('resize', resizeCanvas, { passive: true });
    resizeCanvas();
    if (!reducedMotion) rafId = requestAnimationFrame(loop);
  }

  // 5. Modal "Solicitar demonstração" (validação, anti-robô honeypot/tempo, LGPD e envio ao CRM origem "site")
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

  document.querySelectorAll('[data-open-demo]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      openDemoModal();
    });
  });

  document.getElementById('demoCloseBtn')?.addEventListener('click', closeDemoModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeDemoModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal?.classList.contains('open')) closeDemoModal();
  });

  function showDemoStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.className = `demo-status show ${isError ? 'err' : 'ok'}`;
  }

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const hp = (document.getElementById('demoWebsite')?.value || '').trim();
    if (hp) {
      // Honeypot preenchido por robô: encerra silenciosamente
      showDemoStatus('Solicitação recebida com sucesso.', false);
      form.reset();
      return;
    }
    if (Date.now() - modalOpenedAt < 1200) {
      showDemoStatus('Aguarde um instante e tente enviar novamente.', true);
      return;
    }

    const name = (document.getElementById('demoName')?.value || '').trim();
    const company = (document.getElementById('demoCompany')?.value || '').trim();
    const segment = document.getElementById('demoSegment')?.value || 'incorporadora';
    const phone = (document.getElementById('demoPhone')?.value || '').trim();
    const email = (document.getElementById('demoEmail')?.value || '').trim();
    const consent = Boolean(document.getElementById('demoConsent')?.checked);

    if (name.length < 2) return showDemoStatus('Informe seu nome completo.', true);
    if (!phone && !email) return showDemoStatus('Informe seu WhatsApp/telefone ou e-mail para retorno.', true);
    if (!consent) return showDemoStatus('É necessário concordar com o aviso de privacidade (LGPD).', true);

    submitBtn.disabled = true;
    submitBtn.textContent = 'Enviando…';

    try {
      const leadRecord = {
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

      // Integração local de teste (CRM sandbox com origem "site")
      if (['localhost', '127.0.0.1'].includes(location.hostname)) {
        try {
          const raw = localStorage.getItem('calcular_admin_store_v1');
          const store = raw ? JSON.parse(raw) : {};
          if (!Array.isArray(store.site_demo_leads)) store.site_demo_leads = [];
          store.site_demo_leads.push(leadRecord);
          if (Array.isArray(store.customers)) {
            store.customers.unshift({
              id: leadRecord.id,
              organization_id: store.org?.id || 'admin-org',
              name: company ? `${name} (${company})` : name,
              phone,
              email,
              source: 'site',
              notes: `Solicitação de demonstração via site · Perfil: ${segment}`,
              created_at: leadRecord.created_at
            });
          }
          localStorage.setItem('calcular_admin_store_v1', JSON.stringify(store));
        } catch {}
      }

      // Se houver token público de formulário configurado na página (window.CALCULAR_DEMO_TOKEN) e Supabase configurado, envia via RPC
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
            p_name: company ? `${name} · ${company} (${segment})` : name,
            p_email: email,
            p_phone: phone,
            p_consent: true,
            p_website: ''
          })
        });
      }

      form.reset();
      showDemoStatus('Solicitação registrada! Nossa equipe retornará em breve para apresentar o CalcuLar.', false);
    } catch {
      showDemoStatus('Não foi possível concluir o envio agora. Tente novamente em instantes.', true);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Enviar solicitação';
    }
  });
})();
