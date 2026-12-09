/* ============================================================================
 * CalcuLar CRM — Fase 4: Automações Configuráveis, Motor de SLA / Redistribuição
 * e Relatórios & Painel Gerencial do CRM (com gráficos SVG responsivos + Export).
 * Monta sub-abas adicionais dentro da tela "CRM / Funil" sem poluir o menu.
 * ============================================================================ */
(function () {
  'use strict';

  // --------------------------------------------------------------------------
  // 1. CÁLCULO DE MÉTRICAS E RELATÓRIOS GERENCIAIS DO CRM
  // --------------------------------------------------------------------------
  function computeCrmAnalytics(ctx) {
    const CRM = window.__CALCULAR_CRM__;
    const leads = CRM ? CRM.filterLeadsByRole(ctx.customers || [], ctx) : (ctx.customers || []);
    const stages = (ctx.crmStages || []).filter(s => !s.archived_at).sort((a, b) => Number(a.position) - Number(b.position));
    const deals = ctx.deals || [];
    const members = ctx.members || [];
    const activities = ctx.crmActivities || [];
    const slaEvents = ctx.crmSlaEvents || [];

    const total = leads.length;
    const won = leads.filter(l => l.lead_status === 'won');
    const lost = leads.filter(l => l.lead_status === 'lost');
    const open = leads.filter(l => (l.lead_status || 'open') === 'open');

    const conversionRatePct = total ? Number(((won.length / total) * 100).toFixed(1)) : 0;
    const wonValue = won.reduce((a, l) => a + (Number(l.estimated_value) || 0), 0);
    const openValue = open.reduce((a, l) => a + (Number(l.estimated_value) || 0), 0);

    // Tempo médio de primeira resposta (minutos)
    const responseMins = leads
      .filter(l => l.first_response_at && l.created_at)
      .map(l => Math.max(0, (new Date(l.first_response_at).getTime() - new Date(l.created_at).getTime()) / 60000))
      .filter(m => Number.isFinite(m) && m <= 10080);
    const avgFirstResponseMin = responseMins.length
      ? Number((responseMins.reduce((a, b) => a + b, 0) / responseMins.length).toFixed(1))
      : 0;

    // Por origem e campanha
    const bySourceMap = new Map();
    const byCampaignMap = new Map();
    for (const l of leads) {
      const sk = l.source_channel || 'manual';
      const cur = bySourceMap.get(sk) || { key: sk, label: CRM?.SOURCE_LABELS?.[sk] || l.source || 'Manual', count: 0, won: 0, value: 0 };
      cur.count++;
      if (l.lead_status === 'won') cur.won++;
      cur.value += Number(l.estimated_value) || 0;
      bySourceMap.set(sk, cur);

      if (l.campaign_name) {
        const c = byCampaignMap.get(l.campaign_name) || { campaign: l.campaign_name, count: 0, won: 0, value: 0 };
        c.count++;
        if (l.lead_status === 'won') c.won++;
        c.value += Number(l.estimated_value) || 0;
        byCampaignMap.set(l.campaign_name, c);
      }
    }

    // Por etapa do funil padrão
    const defFunnel = (ctx.crmFunnels || []).find(f => f.is_default && !f.archived_at) || (ctx.crmFunnels || [])[0];
    const funnelStages = defFunnel ? stages.filter(s => String(s.funnel_id) === String(defFunnel.id)) : stages;
    const byStage = funnelStages.map(st => {
      const cnt = leads.filter(l => String(l.stage_id) === String(st.id)).length;
      const val = leads.filter(l => String(l.stage_id) === String(st.id)).reduce((a, l) => a + (Number(l.estimated_value) || 0), 0);
      return { id: st.id, name: st.name, color: st.color || '#2563eb', count: cnt, value: val, pct: total ? Number(((cnt / total) * 100).toFixed(1)) : 0 };
    });

    // Desempenho por corretor
    const byBrokerMap = new Map();
    for (const m of members.filter(x => ['owner', 'admin', 'manager', 'broker'].includes(x.role))) {
      byBrokerMap.set(String(m.user_id), { user_id: m.user_id, label: m.email || m.user_id, total: 0, open: 0, won: 0, lost: 0, wonValue: 0, tasksDone: 0, respMins: [] });
    }
    for (const l of leads) {
      const uid = String(l.assigned_to || 'unassigned');
      if (!byBrokerMap.has(uid)) byBrokerMap.set(uid, { user_id: uid, label: l.owner_label || 'Sem responsável', total: 0, open: 0, won: 0, lost: 0, wonValue: 0, tasksDone: 0, respMins: [] });
      const b = byBrokerMap.get(uid);
      b.total++;
      if (l.lead_status === 'won') { b.won++; b.wonValue += Number(l.estimated_value) || 0; }
      else if (l.lead_status === 'lost') b.lost++;
      else b.open++;
      if (l.first_response_at && l.created_at) {
        const diff = (new Date(l.first_response_at).getTime() - new Date(l.created_at).getTime()) / 60000;
        if (diff >= 0 && diff <= 10080) b.respMins.push(diff);
      }
    }
    for (const a of activities) {
      if (a.status === 'done' && a.assigned_to && byBrokerMap.has(String(a.assigned_to))) {
        byBrokerMap.get(String(a.assigned_to)).tasksDone++;
      }
    }
    const byBroker = [...byBrokerMap.values()].map(b => ({
      ...b,
      convPct: b.total ? Number(((b.won / b.total) * 100).toFixed(1)) : 0,
      avgRespMin: b.respMins.length ? Number((b.respMins.reduce((x, y) => x + y, 0) / b.respMins.length).toFixed(1)) : null
    })).sort((a, b) => b.wonValue - a.wonValue || b.total - a.total);

    // Motivos de perda
    const byLostMap = new Map();
    for (const l of lost) {
      const rk = l.lost_reason || 'outro';
      const cur = byLostMap.get(rk) || { key: rk, label: CRM?.LOST_REASONS?.[rk] || rk, count: 0 };
      cur.count++;
      byLostMap.set(rk, cur);
    }

    // Por empreendimento
    const devMap = new Map(deals.map(d => [String(d.id), d.name]));
    const byDevMap = new Map();
    for (const l of leads) {
      const dk = String(l.development_id || 'none');
      const cur = byDevMap.get(dk) || { id: dk, name: devMap.get(dk) || 'Sem empreendimento definido', total: 0, won: 0, wonValue: 0, openValue: 0 };
      cur.total++;
      if (l.lead_status === 'won') { cur.won++; cur.wonValue += Number(l.estimated_value) || 0; }
      else if ((l.lead_status || 'open') === 'open') cur.openValue += Number(l.estimated_value) || 0;
      byDevMap.set(dk, cur);
    }

    return {
      total, openCount: open.length, wonCount: won.length, lostCount: lost.length,
      conversionRatePct, wonValue, openValue, avgFirstResponseMin,
      slaBreachesCount: slaEvents.length,
      bySource: [...bySourceMap.values()].sort((a, b) => b.count - a.count),
      byCampaign: [...byCampaignMap.values()].sort((a, b) => b.count - a.count),
      byStage,
      byBroker,
      byLostReason: [...byLostMap.values()].sort((a, b) => b.count - a.count),
      byDevelopment: [...byDevMap.values()].sort((a, b) => b.total - a.total)
    };
  }

  function renderHorizontalBarSvg(items, valueKey, labelKey, colorFn) {
    if (!items.length) return '<div class="empty">Sem dados suficientes para exibir o gráfico.</div>';
    const maxVal = Math.max(1, ...items.map(i => Number(i[valueKey]) || 0));
    const rowH = 28;
    const h = items.length * rowH + 12;
    return `<svg viewBox="0 0 560 ${h}" style="width:100%;max-width:100%;height:auto;display:block">
      ${items.map((it, idx) => {
        const v = Number(it[valueKey]) || 0;
        const barW = Math.max(4, Math.round((v / maxVal) * 310));
        const y = idx * rowH + 6;
        const fill = colorFn ? colorFn(it, idx) : '#1468d4';
        const lbl = String(it[labelKey] || '').slice(0, 26).replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return `<g>
          <text x="4" y="${y + 15}" font-size="11.5" fill="#334155" font-weight="600">${lbl}</text>
          <rect x="195" y="${y + 3}" width="310" height="16" rx="5" fill="#f1f5f9"/>
          <rect x="195" y="${y + 3}" width="${barW}" height="16" rx="5" fill="${fill}"/>
          <text x="514" y="${y + 15}" font-size="11.5" fill="#0f172a" font-weight="800">${v}</text>
        </g>`;
      }).join('')}
    </svg>`;
  }

  // --------------------------------------------------------------------------
  // 2. SEEDS E ROTAS LOCAIS DA FASE 4 (AUTOMAÇÕES & MOTOR DE SLA)
  // --------------------------------------------------------------------------
  function getDefaultPhase4CrmStore() {
    const mAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
    return {
      crm_instagram_accounts: [
        {
          id: 'igacc-teste-1',
          organization_id: 'admin-org',
          integration_id: 'int-fb-ig',
          ig_account_id: 'ig_teste_7001',
          username: '@incorporadoramodelo.teste',
          page_id: 'page_teste_9001',
          default_funnel_id: 'crm-funnel-default',
          default_development_id: 'deal-1',
          active: true
        }
      ],
      crm_automations: [
        {
          id: 'auto-1',
          organization_id: 'admin-org',
          trigger_type: 'new_lead_welcome',
          name: 'Boas-vindas automática ao novo lead (WhatsApp Template)',
          description: 'Dispara modelo aprovado "boas_vindas_empreendimento" para novos leads com opt-in WhatsApp.',
          active: true,
          config_json: { template_name: 'boas_vindas_empreendimento', require_opt_in: true },
          executions_count: 14,
          last_run_at: mAgo(45)
        },
        {
          id: 'auto-2',
          organization_id: 'admin-org',
          trigger_type: 'new_lead_first_task',
          name: 'Criar tarefa de primeiro contato + alerta ao corretor',
          description: 'Gera tarefa automática com prazo igual ao SLA da regra de distribuição (padrão 15 min).',
          active: true,
          config_json: { sla_minutes: 15, alert_broker: true },
          executions_count: 18,
          last_run_at: mAgo(30)
        },
        {
          id: 'auto-3',
          organization_id: 'admin-org',
          trigger_type: 'sla_breach_redistribute',
          name: 'Redistribuição automática por estouro de SLA',
          description: 'Transfere o lead para o próximo corretor disponível quando não houver primeira resposta dentro do prazo.',
          active: true,
          config_json: { sla_minutes: 15, notify_manager: true },
          executions_count: 2,
          last_run_at: mAgo(90)
        },
        {
          id: 'auto-4',
          organization_id: 'admin-org',
          trigger_type: 'stagnant_stage_alert',
          name: 'Alerta de lead parado na etapa há X dias',
          description: 'Cria alerta e tarefa de follow-up quando um lead permanece estagnado além do limite da etapa.',
          active: true,
          config_json: { default_stagnant_days: 5 },
          executions_count: 3,
          last_run_at: mAgo(180)
        }
      ],
      crm_automation_runs: [
        {
          id: 'autorun-seed-1',
          organization_id: 'admin-org',
          automation_id: 'auto-2',
          customer_id: 'crm-lead-1',
          run_key: 'seed:first_task:crm-lead-1',
          status: 'executed',
          summary: 'Tarefa de primeiro contato (SLA 15 min) criada para Ana Beatriz Moura (Teste).',
          created_at: mAgo(35)
        }
      ],
      crm_sla_events: []
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const role = (store.members || []).find(m => String(m.user_id) === String(uid))?.role || 'owner';

    const crud = (key, prefix, adminOnly = false) => {
      const arr = ensureArr(key);
      if (method === 'GET') return arr.filter(x => !x.organization_id || String(x.organization_id) === String(orgId));
      if (adminOnly && !['owner', 'admin'].includes(role)) throw Error('Somente proprietários e administradores alteram automações.');
      if (method === 'POST') {
        const row = { id: `${prefix}-${Date.now()}`, organization_id: orgId, created_at: new Date().toISOString(), ...body };
        arr.unshift(row);
        saveAdminStore(store);
        return [row];
      }
      if (method === 'PATCH') {
        const id = getParam('id');
        const idx = arr.findIndex(x => String(x.id) === String(id));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
        return [];
      }
      return [];
    };

    if (urlPath === 'crm_instagram_accounts') return crud('crm_instagram_accounts', 'igacc', true);
    if (urlPath === 'crm_automations') return crud('crm_automations', 'auto', true);
    if (urlPath === 'crm_automation_runs') return crud('crm_automation_runs', 'autorun', false);
    if (urlPath === 'crm_sla_events') return crud('crm_sla_events', 'slaev', false);

    // Motor local de SLA (redistribuição) + Alertas de lead estagnado (idempotente)
    if (urlPath === 'rpc/run_crm_sla_and_automations' && method === 'POST') {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const todayStr = nowIso.slice(0, 10);
      const autos = ensureArr('crm_automations');
      const slaAuto = autos.find(a => a.trigger_type === 'sla_breach_redistribute' && a.active !== false);
      const stagAuto = autos.find(a => a.trigger_type === 'stagnant_stage_alert' && a.active !== false);
      const rules = (store.crm_distribution_rules || []).filter(r => r.organization_id === orgId && r.active !== false);
      const rule = rules[0];
      const members = (store.members || []).filter(m => ['owner', 'admin', 'manager', 'broker'].includes(m.role));
      const stagesMap = new Map((store.crm_funnel_stages || []).map(s => [String(s.id), s]));

      let redistributed = 0;
      let stagnantAlerts = 0;

      if (slaAuto && rule && rule.redistribute_on_sla_breach !== false) {
        const breached = (store.customers || []).filter(c =>
          c.organization_id === orgId &&
          (c.lead_status || 'open') === 'open' &&
          !c.first_response_at &&
          c.sla_due_at && new Date(c.sla_due_at).getTime() < nowMs
        );
        const pool = (rule.eligible_user_ids?.length ? rule.eligible_user_ids : members.map(m => m.user_id));
        for (const lead of breached) {
          const nextUid = pool.find(id => String(id) !== String(lead.assigned_to)) || pool[0];
          if (!nextUid || String(nextUid) === String(lead.assigned_to)) continue;
          const prevUid = lead.assigned_to;
          const prevLbl = lead.owner_label || prevUid;
          const newLbl = members.find(m => String(m.user_id) === String(nextUid))?.email || nextUid;
          const slaMin = Number(rule.sla_first_response_minutes || 15);

          lead.assigned_to = nextUid;
          lead.owner_label = newLbl;
          lead.sla_due_at = new Date(nowMs + slaMin * 60000).toISOString();

          ensureArr('crm_sla_events').unshift({
            id: 'slaev-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
            organization_id: orgId,
            customer_id: lead.id,
            previous_assignee: prevUid,
            previous_assignee_label: prevLbl,
            new_assignee: nextUid,
            new_assignee_label: newLbl,
            sla_minutes: slaMin,
            breached_at: nowIso,
            redistributed: true,
            created_at: nowIso
          });

          ensureArr('crm_lead_activities').unshift({
            id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
            organization_id: orgId,
            customer_id: lead.id,
            activity_type: 'system',
            title: `SLA estourado — redistribuído automaticamente para ${newLbl}`,
            description: `Anterior: ${prevLbl} · Novo prazo SLA: ${slaMin} min.`,
            due_at: lead.sla_due_at,
            status: 'pending',
            assigned_to: nextUid,
            assigned_label: newLbl,
            created_at: nowIso
          });
          redistributed++;
        }
        if (redistributed > 0) {
          slaAuto.executions_count = Number(slaAuto.executions_count || 0) + redistributed;
          slaAuto.last_run_at = nowIso;
        }
      }

      if (stagAuto) {
        const runs = ensureArr('crm_automation_runs');
        const openLeads = (store.customers || []).filter(c => c.organization_id === orgId && (c.lead_status || 'open') === 'open');
        for (const lead of openLeads) {
          const st = stagesMap.get(String(lead.stage_id));
          if (!st || st.stage_type !== 'normal') continue;
          const limDays = Number(st.stagnant_days || stagAuto.config_json?.default_stagnant_days || 5);
          const enteredMs = new Date(lead.stage_entered_at || lead.created_at || nowIso).getTime();
          const daysIn = Math.floor((nowMs - enteredMs) / 86400000);
          if (daysIn < limDays) continue;

          const runKey = `stagnant:${lead.id}:${todayStr}`;
          if (runs.some(r => r.run_key === runKey)) continue; // idempotente no dia!

          runs.unshift({
            id: 'autorun-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
            organization_id: orgId,
            automation_id: stagAuto.id,
            customer_id: lead.id,
            run_key: runKey,
            status: 'executed',
            summary: `Lead "${lead.name}" parado há ${daysIn} dias na etapa "${st.name}" (limite ${limDays}d).`,
            created_at: nowIso
          });
          ensureArr('crm_lead_activities').unshift({
            id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
            organization_id: orgId,
            customer_id: lead.id,
            activity_type: 'task',
            title: `Alerta: lead parado há ${daysIn}d em "${st.name}"`,
            description: 'Tarefa gerada automaticamente pelo motor de automações CRM.',
            due_at: new Date(nowMs + 4 * 3600000).toISOString(),
            status: 'pending',
            assigned_to: lead.assigned_to,
            assigned_label: lead.owner_label,
            created_at: nowIso
          });
          stagnantAlerts++;
        }
        if (stagnantAlerts > 0) {
          stagAuto.executions_count = Number(stagAuto.executions_count || 0) + stagnantAlerts;
          stagAuto.last_run_at = nowIso;
        }
      }

      saveAdminStore(store);
      return { redistributed, stagnant_alerts: stagnantAlerts };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 3. INTERFACE DAS SUB-ABAS "🤖 AUTOMAÇÕES & SLA" E "📊 RELATÓRIOS & PAINEL"
  // --------------------------------------------------------------------------
  let injected = false;
  let activeExtraTab = null; // null | 'automations' | 'reports'

  function ensureInjectedIntoCrmView() {
    const tabsBar = document.getElementById('crmSubTabs');
    const crmView = document.getElementById('crmView');
    if (!tabsBar || !crmView || injected) return;
    injected = true;

    const btnAuto = document.createElement('button');
    btnAuto.type = 'button';
    btnAuto.className = 'crm-tab-btn';
    btnAuto.dataset.crmExtraTab = 'automations';
    btnAuto.textContent = '🤖 Automações & SLA';

    const btnRep = document.createElement('button');
    btnRep.type = 'button';
    btnRep.className = 'crm-tab-btn';
    btnRep.dataset.crmExtraTab = 'reports';
    btnRep.textContent = '📊 Relatórios & Painel';

    tabsBar.appendChild(btnAuto);
    tabsBar.appendChild(btnRep);

    const autoPane = document.createElement('div');
    autoPane.id = 'crmAutomationsPane';
    autoPane.className = 'hidden';

    const repPane = document.createElement('div');
    repPane.id = 'crmReportsPane';
    repPane.className = 'hidden';

    crmView.appendChild(autoPane);
    crmView.appendChild(repPane);

    // Quando o usuário clica nas abas originais (Kanban/Lista/Tarefas), esconde os painéis extras
    tabsBar.querySelectorAll('[data-crm-subtab]').forEach(origBtn => {
      origBtn.addEventListener('click', () => {
        activeExtraTab = null;
        syncPaneVisibility();
      });
    });

    [btnAuto, btnRep].forEach(b => {
      b.onclick = () => {
        activeExtraTab = b.dataset.crmExtraTab;
        syncPaneVisibility();
        paint();
      };
    });
  }

  function syncPaneVisibility() {
    const tabsBar = document.getElementById('crmSubTabs');
    if (!tabsBar) return;
    const isExtra = Boolean(activeExtraTab);
    if (isExtra) {
      tabsBar.querySelectorAll('[data-crm-subtab]').forEach(b => b.classList.remove('active'));
      ['crmKanbanPane', 'crmListPane', 'crmTasksPane'].forEach(id => document.getElementById(id)?.classList.add('hidden'));
    }
    tabsBar.querySelectorAll('[data-crm-extra-tab]').forEach(b => b.classList.toggle('active', b.dataset.crmExtraTab === activeExtraTab));
    document.getElementById('crmAutomationsPane')?.classList.toggle('hidden', activeExtraTab !== 'automations');
    document.getElementById('crmReportsPane')?.classList.toggle('hidden', activeExtraTab !== 'reports');
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    ensureInjectedIntoCrmView();
    syncPaneVisibility();
    if (!activeExtraTab) return;

    const ctx = B.getContext();
    const { esc, currency } = B;
    const isAdmin = ['owner', 'admin'].includes((ctx.members || []).find(m => String(m.user_id) === String(ctx.user?.id))?.role || ctx.org?.role || 'owner');

    if (activeExtraTab === 'automations') {
      const autos = ctx.crmAutomations || [];
      const runs = ctx.crmAutomationRuns || [];
      const slaEvents = ctx.crmSlaEvents || [];

      document.getElementById('crmAutomationsPane').innerHTML = `
        <div class="card cardpad" style="margin-bottom:14px">
          <div class="section-head">
            <div>
              <h2>Automações Comerciais & Motor de SLA</h2>
              <p>Ative regras de boas-vindas (respeitando templates/opt-in WhatsApp), tarefa de primeiro contato, redistribuição automática por SLA e alertas de leads parados.</p>
            </div>
            <div class="actions">
              <button type="button" class="btn small primary" id="btnRunSlaEngine">⚡ Executar Motor de SLA & Automações Agora</button>
            </div>
          </div>
          <div class="grid">
            ${autos.map(a => `
              <div class="card cardpad col6" style="background:#f8fafc">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
                  <div>
                    <strong style="font-size:13.5px">${esc(a.name)}</strong>
                    <div class="mini" style="margin-top:3px">${esc(a.description || '')}</div>
                  </div>
                  <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;cursor:pointer">
                    <input type="checkbox" data-auto-toggle="${esc(a.id)}" ${a.active ? 'checked' : ''} ${isAdmin ? '' : 'disabled'}>
                    ${a.active ? 'Ativa' : 'Pausada'}
                  </label>
                </div>
                <div class="mini" style="margin-top:8px">Execuções: <b>${Number(a.executions_count || 0)}</b> · Última execução: ${a.last_run_at ? new Date(a.last_run_at).toLocaleString('pt-BR') : 'Nunca'}</div>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="grid">
          <div class="card cardpad col6">
            <h3 style="margin:0 0 8px;font-size:14px">⏱ Histórico de Redistribuições por SLA (${slaEvents.length})</h3>
            <div class="tablewrap">
              <table class="table">
                <thead><tr><th>Data</th><th>Anterior → Novo Corretor</th><th>SLA</th></tr></thead>
                <tbody>
                  ${slaEvents.length ? slaEvents.slice(0, 15).map(e => `<tr>
                    <td>${new Date(e.created_at).toLocaleString('pt-BR')}</td>
                    <td>${esc(e.previous_assignee_label || '—')} → <b>${esc(e.new_assignee_label || '—')}</b></td>
                    <td>${Number(e.sla_minutes || 15)} min</td>
                  </tr>`).join('') : '<tr><td colspan="3" class="empty">Nenhuma redistribuição por SLA registrada ainda.</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
          <div class="card cardpad col6">
            <h3 style="margin:0 0 8px;font-size:14px">🤖 Log de Execuções de Automações (${runs.length})</h3>
            <div class="tablewrap">
              <table class="table">
                <thead><tr><th>Data</th><th>Resumo</th><th>Status</th></tr></thead>
                <tbody>
                  ${runs.length ? runs.slice(0, 15).map(r => `<tr>
                    <td>${new Date(r.created_at).toLocaleString('pt-BR')}</td>
                    <td>${esc(r.summary || r.run_key)}</td>
                    <td><span class="crm-pill ok">${esc(r.status)}</span></td>
                  </tr>`).join('') : '<tr><td colspan="3" class="empty">Nenhuma execução registrada.</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;

      document.querySelectorAll('[data-auto-toggle]').forEach(chk => chk.onchange = async () => {
        await B.rest(`crm_automations?id=eq.${encodeURIComponent(chk.dataset.autoToggle)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ active: chk.checked })
        });
        await B.refreshView();
        B.toast(chk.checked ? 'Automação ativada.' : 'Automação pausada.');
      });

      document.getElementById('btnRunSlaEngine').onclick = async () => {
        const res = await B.rest('rpc/run_crm_sla_and_automations', { method: 'POST', body: JSON.stringify({ p_organization_id: ctx.org.id }) });
        await B.refreshView();
        B.toast(`Motor executado: ${res?.redistributed || 0} redistribuição(ões) por SLA e ${res?.stagnant_alerts || 0} alerta(s) de lead parado.`);
      };
      return;
    }

    // Relatórios & Painel Gerencial do CRM
    const m = computeCrmAnalytics(ctx);
    document.getElementById('crmReportsPane').innerHTML = `
      <div class="card cardpad" style="margin-bottom:14px">
        <div class="section-head">
          <div>
            <h2>Painel e Relatórios Comerciais do CRM</h2>
            <p>Acompanhe origens, campanhas, conversão por etapa, tempo de primeira resposta, desempenho por corretor, motivos de perda e vendas por empreendimento.</p>
          </div>
          <div class="actions">
            <button type="button" class="btn small" id="btnCrmRepCsv">⬇ Exportar Relatório CSV</button>
            <button type="button" class="btn small primary" id="btnCrmRepXlsx">📊 Exportar Excel</button>
          </div>
        </div>
        <div class="crm-kpis">
          <div class="crm-kpi"><span>Total de Leads</span><strong>${m.total}</strong><small>${m.openCount} abertos · ${m.wonCount} ganhos · ${m.lostCount} perdidos</small></div>
          <div class="crm-kpi"><span>Taxa de Conversão</span><strong>${m.conversionRatePct}%</strong><small>Leads ganhos / total</small></div>
          <div class="crm-kpi"><span>Tempo Médio 1ª Resposta</span><strong>${m.avgFirstResponseMin ? m.avgFirstResponseMin + ' min' : '—'}</strong><small>${m.slaBreachesCount} redistribuição(ões) SLA</small></div>
          <div class="crm-kpi"><span>Vendas Ganhas</span><strong>${currency(m.wonValue)}</strong><small>Em aberto: ${currency(m.openValue)}</small></div>
        </div>
      </div>

      <div class="grid" style="margin-bottom:14px">
        <div class="card cardpad col6">
          <h3 style="margin:0 0 10px;font-size:14px">📣 Leads por Origem</h3>
          ${renderHorizontalBarSvg(m.bySource, 'count', 'label', () => '#1468d4')}
        </div>
        <div class="card cardpad col6">
          <h3 style="margin:0 0 10px;font-size:14px">🎯 Funil — Leads por Etapa</h3>
          ${renderHorizontalBarSvg(m.byStage, 'count', 'name', (it) => it.color || '#2563eb')}
        </div>
      </div>

      <div class="grid" style="margin-bottom:14px">
        <div class="card cardpad col7">
          <h3 style="margin:0 0 10px;font-size:14px">👤 Desempenho por Corretor</h3>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Corretor</th><th>Total</th><th>Ganhos</th><th>Conv.</th><th>1ª Resp.</th><th>Tarefas OK</th><th>Volume Ganho</th></tr></thead>
              <tbody>
                ${m.byBroker.map(b => `<tr>
                  <td><strong>${esc(b.label)}</strong></td>
                  <td>${b.total}</td>
                  <td>${b.won}</td>
                  <td><b>${b.convPct}%</b></td>
                  <td>${b.avgRespMin !== null ? b.avgRespMin + ' min' : '—'}</td>
                  <td>${b.tasksDone}</td>
                  <td>${currency(b.wonValue)}</td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
        <div class="card cardpad col5">
          <h3 style="margin:0 0 10px;font-size:14px">✖ Motivos de Perda</h3>
          ${renderHorizontalBarSvg(m.byLostReason, 'count', 'label', () => '#dc2626')}
        </div>
      </div>

      <div class="grid">
        <div class="card cardpad col6">
          <h3 style="margin:0 0 10px;font-size:14px">🏢 Leads e Vendas por Empreendimento</h3>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Empreendimento</th><th>Leads</th><th>Ganhos</th><th>Pipeline Aberto</th><th>Vendas Ganhas</th></tr></thead>
              <tbody>
                ${m.byDevelopment.map(d => `<tr><td><strong>${esc(d.name)}</strong></td><td>${d.total}</td><td>${d.won}</td><td>${currency(d.openValue)}</td><td><b>${currency(d.wonValue)}</b></td></tr>`).join('')}
              </tbody>
            </table>
          </div>
        </div>
        <div class="card cardpad col6">
          <h3 style="margin:0 0 10px;font-size:14px">🚀 Desempenho por Campanha Meta / UTM</h3>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Campanha</th><th>Leads</th><th>Ganhos</th><th>Volume Estimado</th></tr></thead>
              <tbody>
                ${m.byCampaign.length ? m.byCampaign.map(c => `<tr><td><strong>${esc(c.campaign)}</strong></td><td>${c.count}</td><td>${c.won}</td><td>${currency(c.value)}</td></tr>`).join('') : '<tr><td colspan="4" class="empty">Nenhuma campanha registrada ainda.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    document.getElementById('btnCrmRepCsv').onclick = () => exportReport(m, 'csv');
    document.getElementById('btnCrmRepXlsx').onclick = () => exportReport(m, 'xlsx');
  }

  function exportReport(m, format) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const rows = m.byBroker.map(b => ({
      Corretor: b.label,
      Total_Leads: b.total,
      Abertos: b.open,
      Ganhos: b.won,
      Perdidos: b.lost,
      Conversao_Pct: b.convPct,
      Tempo_Medio_1a_Resp_Min: b.avgRespMin ?? '',
      Tarefas_Concluidas: b.tasksDone,
      Volume_Ganho: b.wonValue
    }));

    if (format === 'xlsx' && typeof window.XLSX !== 'undefined') {
      const wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(rows), 'Corretores');
      window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(m.bySource), 'Origens');
      window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(m.byStage), 'Funil');
      window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(m.byDevelopment), 'Empreendimentos');
      window.XLSX.writeFile(wb, `relatorio_crm_calcular_${B.getBrasiliaDateIso()}.xlsx`);
      B.toast('Relatório gerencial do CRM exportado em Excel (4 abas).');
      return;
    }

    const cols = Object.keys(rows[0] || { Corretor: '' });
    const csv = '\uFEFF' + [cols.join(';'), ...rows.map(r => cols.map(c => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(';'))].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = u; a.download = `relatorio_crm_calcular_${B.getBrasiliaDateIso()}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(u), 3000);
    B.toast('Relatório gerencial do CRM exportado em CSV.');
  }

  window.__CALCULAR_CRM_PHASE4__ = {
    computeCrmAnalytics,
    getDefaultPhase4CrmStore,
    handleLocalRest,
    paint
  };
})();
