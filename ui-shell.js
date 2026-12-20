/* ============================================================================
 * CalcuLar — Fase 2: Shell Moderno (Sidebar Recolhível, Ícones SVG Linha Fina,
 * Busca Rápida Ctrl+K / Command Palette e Atalhos)
 * ============================================================================ */
(function () {
  'use strict';

  const SIDEBAR_KEY = 'calcular_sidebar_collapsed';

  // Conjunto único de ícones SVG de linha fina (stroke 1.75px) para TODOS os 24 itens do menu
  const NAV_ICONS = {
    dashboard: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    simulator: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8M8 12h2M14 12h2M8 16h2M14 16h2"/>',
    units: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    reservations: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    contracts: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
    media: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5-6 6-2-2-5 5"/>',
    crm: '<path d="M3 5h18l-7 8v5l-4 2v-7z"/>',
    crmInbox: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8z"/>',
    customers: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    proposals: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    financeCashflow: '<path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/>',
    financeReceivables: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
    financePayables: '<path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    financeCostCenters: '<circle cx="12" cy="5" r="3"/><circle cx="5" cy="19" r="3"/><circle cx="19" cy="19" r="3"/><path d="M12 8v4m0 0-5 4m5-4 5 4"/>',
    financeFiscal: '<path d="M3 21h18M4 10h16M6 10v8M10 10v8M14 10v8M18 10v8M2 10l10-6 10 6"/>',
    financeSetup: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6"/>',
    rates: '<line x1="19" y1="5" x2="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>',
    developments: '<path d="M3 21h18M5 21V7l8-4v18M19 21V11l-6-4M9 9h.01M9 13h.01M9 17h.01"/>',
    pricing: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5"/>',
    branches: '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>',
    team: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
    profile: '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
    crmIntegrations: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33 1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82 1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    plans: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
    masterOverview: '<path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/>',
    masterOrgs: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18M3 9h18M3 15h18"/>',
    masterAccess: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/>',
    masterBilling: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M12 15h6"/>',
    masterPlansAuth: '<path d="M9 12l2 2 4-4"/><rect x="3" y="4" width="18" height="16" rx="2"/>',
    masterSupport: '<path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/>',
    masterHelp: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>'
  };

  function upgradeSidebarIcons() {
    document.querySelectorAll('#sidebar .nav button[data-view]').forEach((btn) => {
      const view = btn.dataset.view;
      const ico = btn.querySelector('.ico');
      const path = NAV_ICONS[view];
      if (ico && path) {
        ico.innerHTML = `<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
      }
      // Envolve texto em span.nav-label para recolher suavemente
      if (!btn.querySelector('.nav-label')) {
        const nodes = [...btn.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
        if (nodes.length) {
          const lbl = document.createElement('span');
          lbl.className = 'nav-label';
          lbl.textContent = nodes.map((n) => n.textContent.trim()).join(' ');
          nodes.forEach((n) => n.remove());
          const firstBadge = btn.querySelector('span[id$="Badge"]');
          if (firstBadge) btn.insertBefore(lbl, firstBadge);
          else btn.appendChild(lbl);
          btn.title = lbl.textContent;
        }
      }
    });
  }

  function initCollapsibleSidebar() {
    const shell = document.getElementById('appShell');
    const sidebar = document.getElementById('sidebar');
    if (!shell || !sidebar || document.getElementById('dsSidebarCollapseBtn')) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'dsSidebarCollapseBtn';
    btn.className = 'ds-collapse-btn';
    btn.setAttribute('aria-label', 'Recolher ou expandir menu lateral');
    btn.innerHTML = '<svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';

    const setCollapsed = (collapsed) => {
      shell.classList.toggle('sidebar-collapsed', collapsed);
      btn.setAttribute('aria-expanded', String(!collapsed));
      btn.title = collapsed ? 'Expandir menu lateral' : 'Recolher menu lateral';
      try { localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0'); } catch {}
    };

    btn.onclick = () => setCollapsed(!shell.classList.contains('sidebar-collapsed'));

    const logoBtn = sidebar.querySelector('.logo');
    if (logoBtn) {
      const head = document.createElement('div');
      head.className = 'ds-sidebar-head';
      logoBtn.parentNode.insertBefore(head, logoBtn);
      head.appendChild(logoBtn);
      head.appendChild(btn);
    }

    if (localStorage.getItem(SIDEBAR_KEY) === '1' && window.innerWidth > 960) {
      setCollapsed(true);
    }
  }

  // --------------------------------------------------------------------------
  // BUSCA RÁPIDA / COMMAND PALETTE (Ctrl+K / Cmd+K)
  // --------------------------------------------------------------------------
  function buildCommandItems() {
    const navItems = [...document.querySelectorAll('#sidebar .nav button[data-view]')]
      .filter((b) => !b.closest('.navgroup')?.classList.contains('hidden'))
      .map((b) => ({
        group: b.closest('.navgroup')?.querySelector('label')?.textContent || 'Navegação',
        title: (b.querySelector('.nav-label')?.textContent || b.textContent || '').replace(/\d+$/, '').trim(),
        view: b.dataset.view,
        action: () => b.click()
      }));

    const quickActions = [
      { group: 'Ações rápidas', title: 'Alternar tema (Claro / Escuro / Sistema)', keywords: 'tema dark light escuro claro', action: () => document.getElementById('dsThemeToggleBtn')?.click() },
      { group: 'Ações rápidas', title: 'Recolher / expandir barra lateral', keywords: 'menu sidebar recolher', action: () => document.getElementById('dsSidebarCollapseBtn')?.click() },
      { group: 'Ações rápidas', title: 'Abrir Guia de Estilo (Design System)', keywords: 'design styleguide tema', action: () => window.open('./styleguide.html', '_blank', 'noopener') },
      { group: 'Ações rápidas', title: 'Ir para página inicial pública', keywords: 'site landing inicio', action: () => { location.href = './index.html'; } }
    ];

    return [...navItems, ...quickActions];
  }

  function initCommandPalette() {
    const topbar = document.querySelector('.topbar');
    const profile = topbar?.querySelector('.profile');
    if (!topbar || !profile || document.getElementById('dsQuickSearchBtn')) return;

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.id = 'dsQuickSearchBtn';
    trigger.className = 'ds-cmd-trigger';
    trigger.setAttribute('aria-label', 'Busca rápida e atalhos (Ctrl+K)');
    trigger.innerHTML = `
      <svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <span>Buscar tela ou ação…</span>
      <kbd>Ctrl K</kbd>
    `;
    profile.insertBefore(trigger, profile.firstChild);

    const overlay = document.createElement('div');
    overlay.id = 'dsCommandPalette';
    overlay.className = 'ds-cmd-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Busca rápida do CalcuLar');
    overlay.innerHTML = `
      <div class="ds-cmd-box">
        <div class="ds-cmd-input-row">
          <svg class="ds-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
          <input id="dsCmdInput" type="search" placeholder="Digite o nome de uma tela ou ação (ex.: Simulador, Boletos, CRM, Planos)…" autocomplete="off">
          <kbd>ESC</kbd>
        </div>
        <div id="dsCmdResults" class="ds-cmd-list" role="listbox"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    const input = document.getElementById('dsCmdInput');
    const listEl = document.getElementById('dsCmdResults');
    let activeIdx = 0;
    let filtered = [];

    const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    function renderList() {
      const q = norm(input.value.trim());
      const all = buildCommandItems();
      filtered = q
        ? all.filter((item) => norm(`${item.title} ${item.group} ${item.keywords || ''}`).includes(q))
        : all.slice(0, 12);
      if (activeIdx >= filtered.length) activeIdx = 0;

      if (!filtered.length) {
        listEl.innerHTML = '<div class="ds-cmd-empty">Nenhum módulo ou ação encontrada.</div>';
        return;
      }
      listEl.innerHTML = filtered.map((item, idx) => `
        <button type="button" class="ds-cmd-item ${idx === activeIdx ? 'active' : ''}" data-cmd-idx="${idx}" role="option" aria-selected="${idx === activeIdx}">
          <span>${item.title}</span>
          <small>${item.group}</small>
        </button>
      `).join('');

      listEl.querySelectorAll('[data-cmd-idx]').forEach((btn) => {
        btn.onclick = () => runItem(Number(btn.dataset.cmdIdx));
      });
    }

    function runItem(idx) {
      const item = filtered[idx];
      closePalette();
      if (item && typeof item.action === 'function') item.action();
    }

    function openPalette() {
      if (document.getElementById('appShell')?.classList.contains('hidden')) return;
      overlay.classList.add('open');
      input.value = '';
      activeIdx = 0;
      renderList();
      setTimeout(() => input.focus(), 10);
    }

    function closePalette() {
      overlay.classList.remove('open');
    }

    trigger.onclick = openPalette;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closePalette(); });
    input.addEventListener('input', () => { activeIdx = 0; renderList(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); activeIdx = Math.min(filtered.length - 1, activeIdx + 1); renderList(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); renderList(); }
      else if (e.key === 'Enter' && filtered.length) { e.preventDefault(); runItem(activeIdx); }
      else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (overlay.classList.contains('open')) closePalette();
        else openPalette();
      } else if (e.key === 'Escape' && overlay.classList.contains('open')) {
        closePalette();
      }
    });

    window.__CALCULAR_SHELL__ = { openPalette, closePalette, upgradeSidebarIcons };
  }

  function init() {
    upgradeSidebarIcons();
    initCollapsibleSidebar();
    initCommandPalette();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
