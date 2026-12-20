/* ============================================================================
 * CalcuLar — Extensões da Aba Master (Fases 2, 3, 4 e 5):
 * 1. Logins e Acessos: Diretório unificado de TODOS os usuários de TODOS os
 *    planos + ações auditadas (suspender/reativar, encerrar sessões, forçar
 *    redefinição, reenviar convite, corrigir e-mail) + alerta compartilhamento;
 * 2. Planos e Autorizações: Fila de aprovação manual, matriz de módulos/limites,
 *    ajustes por empresa com prazo, assinaturas MP, equipe Master e auditoria;
 * 3. Suporte: Caixa de chamados, SLA, notas internas, respostas rápidas,
 *    chat ao vivo, vínculo direto com "Ver como" e indicadores;
 * 4. Central de Dúvidas: Editor com versionamento, visibilidade por plano,
 *    métricas (mais lidos, buscas sem resultado, útil?) e config do Assistente.
 * ============================================================================ */
(function () {
  'use strict';

  const MODULE_CATALOG = [
    { key: 'dashboard', label: 'Visão geral' },
    { key: 'simulator', label: 'Simulador (SAC/Price/SACOQ)' },
    { key: 'units', label: 'Unidades, Espelho e Mapa' },
    { key: 'reservations', label: 'Reservas e Documentos' },
    { key: 'contracts', label: 'Contratos Automáticos' },
    { key: 'media', label: 'Mídias' },
    { key: 'crm', label: 'CRM / Funil' },
    { key: 'crmInbox', label: 'WhatsApp API / Instagram' },
    { key: 'customers', label: 'Clientes e Leads' },
    { key: 'proposals', label: 'Propostas' },
    { key: 'finance', label: 'Financeiro / Boletos / Fiscal' },
    { key: 'ai_map', label: 'Importação de Mapas com IA' },
    { key: 'multi_org', label: 'Múltiplas Empresas / SPEs' }
  ];

  const PLAN_NAMES = {
    corretor: 'Corretor autônomo',
    empresas: 'Imobiliárias / Incorporadoras / Loteadoras',
    master: 'Master'
  };

  const extState = {
    accessSubTab: 'users',
    userFilters: { q: '', plan: '', status: '' },
    plansAuthTab: 'queue',
    supportTab: 'tickets',
    supportFilters: { status: '', plan: '', priority: '', ticketType: '', ownerKind: '' },
    selectedTicketId: null,
    helpTab: 'articles'
  };

  function getLocalAuthHubStore() {
    const KEY = 'calcular_master_auth_hub_v1';
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && Array.isArray(saved.requests)) return saved;
    } catch {}

    const now = Date.now();
    const dAgo = (d) => new Date(now - d * 86400000).toISOString();
    const dAhead = (d) => new Date(now + d * 86400000).toISOString();

    const seed = {
      settings: {
        require_manual_org_approval: true,
        support_hours_json: { tz: 'America/Sao_Paulo', days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' },
        support_sla_first_response_hours: 4,
        support_sla_resolution_hours: 24,
        help_assistant_mode: 'local_search',
        help_assistant_ai_provider: null,
        help_assistant_monthly_limit: 500,
        access_log_retention_days: 180,
        support_retention_days: 365
      },
      users: [
        { user_id: 'u-h1', full_name: 'Ana Souza', email: 'ana@horizonte.demo', organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda', plan_code: 'empresas', role: 'owner', status: 'active', created_at: dAgo(42), last_access_at: dAgo(0) },
        { user_id: 'u-h2', full_name: 'Marcos Silva', email: 'marcos@horizonte.demo', organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda', plan_code: 'empresas', role: 'broker', status: 'active', created_at: dAgo(35), last_access_at: dAgo(1) },
        { user_id: 'u-c1', full_name: 'Carlos Lima', email: 'carlos@corretor.demo', organization_id: 'org-demo-2', organization_name: 'Carlos Lima Corretor', plan_code: 'corretor', role: 'owner', status: 'active', created_at: dAgo(12), last_access_at: dAgo(0) },
        { user_id: 'u-v1', full_name: 'Roberto Mendes', email: 'roberto@vertice.demo', organization_id: 'org-demo-3', organization_name: 'Grupo Vértice Urbanismo', plan_code: 'master', role: 'owner', status: 'active', created_at: dAgo(85), last_access_at: dAgo(0) },
        { user_id: 'u-s1', full_name: 'Fernanda Dias', email: 'fernanda@solar.demo', organization_id: 'org-demo-4', organization_name: 'Solar Imóveis Teste', plan_code: 'empresas', role: 'owner', status: 'pending_approval', created_at: dAgo(1), last_access_at: dAgo(1) },
        { user_id: 'u-a1', full_name: 'Eduardo Rocha', email: 'eduardo@aurora.demo', organization_id: 'org-demo-5', organization_name: 'Loteadora Aurora', plan_code: 'empresas', role: 'owner', status: 'suspended', suspended_reason: 'Solicitação temporária de bloqueio', created_at: dAgo(60), last_access_at: dAgo(19) }
      ],
      requests: [
        { id: 'req-1', organization_id: 'org-demo-4', organization_name: 'Solar Imóveis Teste', organization_cnpj: '45.111.222/0001-33', requested_plan_code: 'empresas', status: 'pending_approval', payment_status_snapshot: 'trialing (3 dias grátis)', created_at: dAgo(1), decision_reason: null },
        { id: 'req-2', organization_id: 'org-demo-6', organization_name: 'Loteamento Parque Sul SPE', organization_cnpj: '55.444.333/0001-22', requested_plan_code: 'master', status: 'pending_approval', payment_status_snapshot: 'aguardando proposta comercial', created_at: dAgo(0), decision_reason: null },
        { id: 'req-3', organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda', organization_cnpj: '12.345.678/0001-90', requested_plan_code: 'empresas', status: 'approved', payment_status_snapshot: 'active (Mercado Pago)', created_at: dAgo(42), decision_reason: 'Cadastro validado e aprovado.' }
      ],
      module_overrides: [
        { id: 'ov-1', organization_id: 'org-demo-2', organization_name: 'Carlos Lima Corretor', module_key: 'units', effect: 'allow', expires_at: dAhead(15), reason: 'Cortesia de avaliação do espelho de vendas por 15 dias.', created_at: dAgo(1) }
      ],
      staff: [
        { id: 'st-1', email: 'superadmin@calcular.demo', role: 'super_admin', active: true, notify_on_login: true, is_primary: true, created_at: dAgo(10) }
      ]
    };
    try { localStorage.setItem(KEY, JSON.stringify(seed)); } catch {}
    return seed;
  }

  function saveLocalAuthHubStore(s) {
    try { localStorage.setItem('calcular_master_auth_hub_v1', JSON.stringify(s)); } catch {}
  }

  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso).slice(0, 10) : d.toLocaleDateString('pt-BR');
  }

  // --------------------------------------------------------------------------
  // 1. LOGINS E ACESSOS COMPLETOS (DIRETÓRIO DE USUÁRIOS + HISTÓRICO DE LOGINS)
  // --------------------------------------------------------------------------
  async function paintEnhancedAccessView(basePaintLogs) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const M = window.__CALCULAR_MASTER__;
    const view = document.getElementById('masterAccessView');
    if (!B || !M || !view) return;
    if (!(await M.ensureMasterMfaVerified())) return;

    if (extState.accessSubTab === 'logs') {
      await basePaintLogs();
      const heading = view.querySelector('.heading');
      if (heading && !document.getElementById('masterAccessSwitchTabs')) {
        const tabs = document.createElement('div');
        tabs.id = 'masterAccessSwitchTabs';
        tabs.className = 'master-tabs';
        tabs.innerHTML = `
          <button type="button" data-acc-sub="users">👥 Todos os usuários (todos os planos)</button>
          <button type="button" class="active" data-acc-sub="logs">🔐 Histórico de logins, alertas e LGPD</button>
        `;
        heading.insertAdjacentElement('afterend', tabs);
        tabs.querySelectorAll('[data-acc-sub]').forEach((b) => {
          b.onclick = () => { extState.accessSubTab = b.dataset.accSub; paintEnhancedAccessView(basePaintLogs); };
        });
      }
      return;
    }

    // Sub-aba: Diretório unificado de todos os usuários de todos os planos
    let users = [];
    if (B.isAdminSession()) {
      users = getLocalAuthHubStore().users;
    } else {
      try {
        const res = await B.callEdgeFunction('platform-master-api', { action: 'list_all_users' });
        users = res.items || [];
      } catch (err) {
        view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
        return;
      }
    }

    const f = extState.userFilters;
    const filtered = users.filter((u) => {
      if (f.q && !`${u.full_name} ${u.email} ${u.organization_name}`.toLowerCase().includes(f.q.toLowerCase())) return false;
      if (f.plan && u.plan_code !== f.plan) return false;
      if (f.status && u.status !== f.status) return false;
      return true;
    });

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Master · Logins e Acessos</div>
          <h1>Todos os logins e usuários de todos os planos</h1>
          <p>Visão unificada de Corretor autônomo, Imobiliárias/Incorporadoras/Loteadoras e Master — senhas nunca são exibidas.</p>
        </div>
        <div class="actions">
          <span class="master-env-badge sandbox">🔒 2FA (aal2) · Sem senhas</span>
        </div>
      </div>

      <div class="master-tabs" id="masterAccessSwitchTabs">
        <button type="button" class="active" data-acc-sub="users">👥 Todos os usuários (${users.length})</button>
        <button type="button" data-acc-sub="logs">🔐 Histórico de logins, alertas e LGPD</button>
      </div>

      <div class="master-filters">
        <div class="field"><label for="muSearch">Buscar nome, e-mail ou empresa</label><input id="muSearch" type="search" value="${B.esc(f.q)}" placeholder="Nome, e-mail ou empresa…"></div>
        <div class="field"><label for="muPlan">Plano</label><select id="muPlan">
          <option value="">Todos os planos</option>
          <option value="corretor" ${f.plan === 'corretor' ? 'selected' : ''}>Corretor autônomo</option>
          <option value="empresas" ${f.plan === 'empresas' ? 'selected' : ''}>Imobiliárias / Incorporadoras / Loteadoras</option>
          <option value="master" ${f.plan === 'master' ? 'selected' : ''}>Master</option>
        </select></div>
        <div class="field"><label for="muStatus">Situação</label><select id="muStatus">
          <option value="">Todas</option>
          <option value="active" ${f.status === 'active' ? 'selected' : ''}>Ativo</option>
          <option value="suspended" ${f.status === 'suspended' ? 'selected' : ''}>Suspenso</option>
          <option value="pending_approval" ${f.status === 'pending_approval' ? 'selected' : ''}>Aguardando autorização</option>
        </select></div>
      </div>

      <div class="card cardpad">
        <div class="tablewrap"><table class="table">
          <thead><tr><th>Usuário</th><th>Empresa</th><th>Plano</th><th>Papel</th><th>Situação</th><th>Cadastro</th><th>Último acesso</th><th>Ações auditadas</th></tr></thead>
          <tbody>
            ${filtered.map((u) => `
              <tr>
                <td><b>${B.esc(u.full_name)}</b><div class="mini">${B.esc(u.email)}</div></td>
                <td>${B.esc(u.organization_name)}</td>
                <td><span class="tag blue">${B.esc(PLAN_NAMES[u.plan_code] || u.plan_code)}</span></td>
                <td>${B.esc(u.role)}</td>
                <td><span class="tag ${u.status === 'active' ? '' : u.status === 'suspended' ? 'red' : 'amber'}">${u.status === 'active' ? 'Ativo' : u.status === 'suspended' ? 'Suspenso' : 'Aguardando autorização'}</span></td>
                <td>${fmtDate(u.created_at)}</td>
                <td>${fmtDateTime(u.last_access_at)}</td>
                <td>
                  <div style="display:flex;gap:4px;flex-wrap:wrap">
                    ${u.status === 'suspended'
                      ? `<button type="button" class="btn small" data-uact="reactivate_user" data-uid="${B.esc(u.user_id)}">Reativar</button>`
                      : `<button type="button" class="btn small danger" data-uact="suspend_user" data-uid="${B.esc(u.user_id)}">Suspender</button>`}
                    <button type="button" class="btn small" data-uact="revoke_sessions" data-uid="${B.esc(u.user_id)}">Encerrar sessões</button>
                    <button type="button" class="btn small" data-uact="force_password_reset" data-uid="${B.esc(u.user_id)}">Redefinir senha</button>
                    <button type="button" class="btn small" data-uact="resend_invite" data-uid="${B.esc(u.user_id)}">Reenviar convite</button>
                    <button type="button" class="btn small" data-uact="update_user_email" data-uid="${B.esc(u.user_id)}">Corrigir e-mail</button>
                  </div>
                </td>
              </tr>
            `).join('') || '<tr><td colspan="8" class="empty">Nenhum usuário encontrado.</td></tr>'}
          </tbody>
        </table></div>
      </div>
    `;

    view.querySelectorAll('[data-acc-sub]').forEach((b) => {
      b.onclick = () => { extState.accessSubTab = b.dataset.accSub; paintEnhancedAccessView(basePaintLogs); };
    });
    document.getElementById('muSearch')?.addEventListener('input', (e) => { extState.userFilters.q = e.target.value; paintEnhancedAccessView(basePaintLogs); });
    document.getElementById('muPlan')?.addEventListener('change', (e) => { extState.userFilters.plan = e.target.value; paintEnhancedAccessView(basePaintLogs); });
    document.getElementById('muStatus')?.addEventListener('change', (e) => { extState.userFilters.status = e.target.value; paintEnhancedAccessView(basePaintLogs); });

    view.querySelectorAll('[data-uact]').forEach((btn) => {
      btn.onclick = async () => {
        const op = btn.dataset.uact;
        const u = users.find((x) => x.user_id === btn.dataset.uid);
        if (!u) return;
        let newEmail = '';
        if (op === 'update_user_email') {
          newEmail = prompt(`Novo e-mail corrigido para ${u.full_name} (atual: ${u.email}):`, u.email) || '';
          if (!newEmail.includes('@')) return B.toast('E-mail inválido.');
        }
        const reason = prompt(`Confirmação auditada (${op} em ${u.email}) — informe o motivo obrigatório:`, '');
        if (!reason || reason.trim().length < 3) return B.toast('Ação cancelada: motivo obrigatório.');

        if (B.isAdminSession()) {
          const st = getLocalAuthHubStore();
          const target = st.users.find((x) => x.user_id === u.user_id);
          if (target) {
            if (op === 'suspend_user') target.status = 'suspended';
            else if (op === 'reactivate_user') target.status = 'active';
            else if (op === 'update_user_email') target.email = newEmail.trim().toLowerCase();
          }
          saveLocalAuthHubStore(st);
          B.toast(`Ação "${op}" executada em ${u.email} e gravada na auditoria imutável!`);
        } else {
          try {
            const res = await B.callEdgeFunction('platform-master-api', {
              action: 'user_action', op, user_id: u.user_id, organization_id: u.organization_id,
              email: u.email, new_email: newEmail || undefined, reason: reason.trim()
            });
            B.toast(res.message || 'Ação concluída!');
          } catch (err) {
            return B.toast(err.message);
          }
        }
        paintEnhancedAccessView(basePaintLogs);
      };
    });
  }

  // --------------------------------------------------------------------------
  // 2. PLANOS E AUTORIZAÇÕES (FILA MANUAL, MÓDULOS POR EMPRESA, MP, STAFF)
  // --------------------------------------------------------------------------
  async function paintPlansAndAuthorizations() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const M = window.__CALCULAR_MASTER__;
    const view = document.getElementById('masterPlansAuthView');
    if (!B || !M || !view) return;
    if (!(await M.ensureMasterMfaVerified())) return;

    let hub;
    if (B.isAdminSession()) {
      hub = getLocalAuthHubStore();
      hub.plans = B.getContext().subscriptionPlans || [];
    } else {
      try {
        hub = await B.callEdgeFunction('platform-master-api', { action: 'list_authorizations_hub' });
      } catch (err) {
        view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
        return;
      }
    }

    const t = extState.plansAuthTab;
    const pendingCount = (hub.requests || []).filter((r) => r.status === 'pending_approval' || r.status === 'more_info_requested').length;

    let bodyHtml = '';

    if (t === 'queue') {
      bodyHtml = `
        <div class="card cardpad" style="margin-bottom:16px">
          <div class="section-head">
            <div>
              <h2>Aprovação manual de novos cadastros</h2>
              <p>Quando ativa, novas empresas entram nesta fila antes de liberar os módulos operacionais (aplicado no servidor via <code>has_org_module_access</code>).</p>
            </div>
            <label class="check"><input type="checkbox" id="chkManualApproval" ${hub.settings?.require_manual_org_approval !== false ? 'checked' : ''}><span>Exigir aprovação manual</span></label>
          </div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Empresa / CNPJ</th><th>Plano escolhido</th><th>Pagamento</th><th>Situação</th><th>Data</th><th>Decisão auditada</th></tr></thead>
            <tbody>
              ${(hub.requests || []).map((r) => `
                <tr>
                  <td><b>${B.esc(r.organization_name)}</b><div class="mini">${B.esc(r.organization_cnpj || 'Sem CNPJ informado')}</div></td>
                  <td><span class="tag blue">${B.esc(PLAN_NAMES[r.requested_plan_code] || r.requested_plan_code)}</span></td>
                  <td>${B.esc(r.payment_status_snapshot || r.subscription_status || '—')}</td>
                  <td><span class="tag ${r.status === 'approved' ? '' : r.status === 'rejected' ? 'red' : 'amber'}">${B.esc(r.status)}</span></td>
                  <td>${fmtDateTime(r.created_at)}</td>
                  <td>
                    <div style="display:flex;gap:5px;flex-wrap:wrap">
                      ${r.status !== 'approved' ? `<button type="button" class="btn small primary" data-dec-req="${B.esc(r.id)}" data-dec="approved">✔ Aprovar</button>` : ''}
                      ${r.status !== 'rejected' ? `<button type="button" class="btn small danger" data-dec-req="${B.esc(r.id)}" data-dec="rejected">✖ Recusar</button>` : ''}
                      <button type="button" class="btn small" data-dec-req="${B.esc(r.id)}" data-dec="more_info_requested">❓ Pedir info</button>
                    </div>
                  </td>
                </tr>
              `).join('') || '<tr><td colspan="6" class="empty">Nenhuma solicitação na fila.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'modules') {
      bodyHtml = `
        <div class="card cardpad" style="margin-bottom:16px">
          <div class="section-head">
            <div><h2>Matriz de módulos por plano (parametrizada no banco)</h2><p>Aplicada no servidor em RLS e Edge Functions — não apenas escondida na interface.</p></div>
          </div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Módulo</th><th>Corretor autônomo</th><th>Imobiliárias / Inc. / Lot.</th><th>Master</th></tr></thead>
            <tbody>
              ${MODULE_CATALOG.map((m) => {
                const has = (code) => {
                  const p = (hub.plans || []).find((x) => x.code === code);
                  return (p?.modules_json || []).includes(m.key) || (code === 'master');
                };
                return `<tr><td><b>${B.esc(m.label)}</b> <code>${B.esc(m.key)}</code></td><td>${has('corretor') ? '✔ Incluído' : '—'}</td><td>${has('empresas') ? '✔ Incluído' : '—'}</td><td>✔ Ilimitado</td></tr>`;
              }).join('')}
            </tbody>
          </table></div>
        </div>

        <div class="card cardpad">
          <div class="section-head">
            <div><h2>Ajustes excepcionais de módulos por empresa (com prazo e motivo)</h2><p>Libere ou bloqueie qualquer módulo para uma empresa específica sobrepondo o padrão do plano.</p></div>
            <button type="button" class="btn primary small" id="btnAddModOverride">＋ Novo ajuste por empresa</button>
          </div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Empresa</th><th>Módulo</th><th>Regra</th><th>Expira em</th><th>Motivo</th><th>Ação</th></tr></thead>
            <tbody>
              ${(hub.module_overrides || []).map((ov) => `
                <tr>
                  <td><b>${B.esc(ov.organization_name)}</b></td>
                  <td><code>${B.esc(ov.module_key)}</code></td>
                  <td><span class="tag ${ov.effect === 'allow' ? '' : 'red'}">${ov.effect === 'allow' ? 'Liberar módulo' : 'Bloquear módulo'}</span></td>
                  <td>${ov.expires_at ? fmtDate(ov.expires_at) : 'Sem expiração'}</td>
                  <td>${B.esc(ov.reason)}</td>
                  <td><button type="button" class="btn small danger" data-del-ov="${B.esc(ov.id)}">Remover</button></td>
                </tr>
              `).join('') || '<tr><td colspan="6" class="empty">Nenhum ajuste excepcional ativo.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'staff') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head">
            <div><h2>Administradores Master e Atendentes de Suporte</h2><p><code>super_admin</code> controla toda a plataforma; <code>support_agent</code> acessa somente Suporte, Central de Dúvidas e "Ver como" somente leitura (2FA obrigatório para ambos).</p></div>
            <button type="button" class="btn primary small" id="btnAddPlatformStaff">＋ Autorizar administrador / atendente</button>
          </div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>E-mail autorizado</th><th>Papel na plataforma</th><th>Situação</th><th>Alerta de login</th><th>Ação</th></tr></thead>
            <tbody>
              ${(hub.staff || []).map((st) => `
                <tr>
                  <td><b>${B.esc(st.email)}</b></td>
                  <td><span class="tag ${st.role === 'super_admin' ? 'blue' : ''}">${st.role === 'super_admin' ? 'Super Administrador' : 'Atendente de Suporte'}</span></td>
                  <td><span class="tag ${st.active ? '' : 'red'}">${st.active ? 'Ativo' : 'Revogado'}</span></td>
                  <td>${st.notify_on_login ? 'Ativo' : 'Desativado'}</td>
                  <td>${!st.is_primary && st.active ? `<button type="button" class="btn small danger" data-rev-staff="${B.esc(st.email)}">Revogar</button>` : '<span class="mini">Principal</span>'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'orgs') {
      bodyHtml = '<div id="masterOrgsEmbedded"></div>';
    } else if (t === 'mp') {
      bodyHtml = '<div id="masterBillingEmbedded"></div>';
    }

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Master · Planos, Autorizações e Mercado Pago</div>
          <h1>Planos e autorizações</h1>
          <p>Aprovação manual de cadastros, controle granular de módulos por plano/empresa, assinaturas Mercado Pago e equipe Master.</p>
        </div>
        <div class="actions">
          <span class="master-env-badge sandbox">🧪 SANDBOX (TESTE)</span>
        </div>
      </div>

      <div class="master-tabs">
        <button type="button" class="${t === 'queue' ? 'active' : ''}" data-pa-tab="queue">📋 Fila de autorizações (${pendingCount})</button>
        <button type="button" class="${t === 'modules' ? 'active' : ''}" data-pa-tab="modules">🧩 Módulos por plano e empresa</button>
        <button type="button" class="${t === 'orgs' ? 'active' : ''}" data-pa-tab="orgs">🏢 Empresas e assinaturas</button>
        <button type="button" class="${t === 'mp' ? 'active' : ''}" data-pa-tab="mp">💳 Planos, Mercado Pago e Auditoria</button>
        <button type="button" class="${t === 'staff' ? 'active' : ''}" data-pa-tab="staff">👑 Equipe Master / Atendentes</button>
      </div>

      ${bodyHtml}
    `;

    view.querySelectorAll('[data-pa-tab]').forEach((b) => {
      b.onclick = () => { extState.plansAuthTab = b.dataset.paTab; paintPlansAndAuthorizations(); };
    });

    if (t === 'orgs') {
      // Reaproveita integralmente a tela de empresas já construída em master-panel.js
      const emb = document.getElementById('masterOrgsEmbedded');
      const hiddenOrgs = document.getElementById('masterOrgsView');
      if (emb && hiddenOrgs) {
        await M.paintView('masterOrgs');
        emb.innerHTML = '';
        emb.appendChild(hiddenOrgs);
        hiddenOrgs.classList.remove('hidden');
      }
      return;
    }

    if (t === 'mp') {
      const emb = document.getElementById('masterBillingEmbedded');
      const hiddenBill = document.getElementById('masterBillingView');
      if (emb && hiddenBill) {
        await M.paintView('masterBilling');
        emb.innerHTML = '';
        emb.appendChild(hiddenBill);
        hiddenBill.classList.remove('hidden');
      }
      return;
    }

    document.getElementById('chkManualApproval')?.addEventListener('change', async (e) => {
      const val = Boolean(e.target.checked);
      if (B.isAdminSession()) {
        hub.settings.require_manual_org_approval = val;
        saveLocalAuthHubStore(hub);
      } else {
        await B.callEdgeFunction('platform-master-api', { action: 'update_platform_settings', require_manual_org_approval: val });
      }
      B.toast(val ? 'Aprovação manual de novos cadastros ativada.' : 'Liberação automática de novos cadastros ativada.');
    });

    view.querySelectorAll('[data-dec-req]').forEach((b) => {
      b.onclick = async () => {
        const reqId = b.dataset.decReq;
        const decision = b.dataset.dec;
        const reason = prompt(`Motivo / mensagem ao cliente (${decision}):`, decision === 'approved' ? 'Cadastro aprovado.' : '');
        if (decision !== 'approved' && (!reason || reason.trim().length < 3)) return B.toast('Motivo obrigatório.');
        if (B.isAdminSession()) {
          const r = hub.requests.find((x) => x.id === reqId);
          if (r) { r.status = decision; r.decision_reason = reason; }
          saveLocalAuthHubStore(hub);
          B.toast(`Solicitação marcada como "${decision}" e e-mail automático enfileirado!`);
        } else {
          const res = await B.callEdgeFunction('platform-master-api', { action: 'decide_access_request', request_id: reqId, decision, reason });
          B.toast(res.message || 'Atualizado!');
        }
        paintPlansAndAuthorizations();
      };
    });

    document.getElementById('btnAddModOverride')?.addEventListener('click', () => {
      B.openModal('Ajuste excepcional de módulo por empresa', 'Aplicado no servidor via has_org_module_access() com data de término e auditoria.', `
        <div class="grid">
          <div class="field col6"><label>ID ou nome da empresa *</label><input id="ovOrgId" placeholder="Ex.: org-demo-2"></div>
          <div class="field col6"><label>Módulo *</label><select id="ovModKey">${MODULE_CATALOG.map((m) => `<option value="${m.key}">${B.esc(m.label)} (${m.key})</option>`).join('')}</select></div>
          <div class="field col6"><label>Regra *</label><select id="ovEffect"><option value="allow">Liberar módulo</option><option value="deny">Bloquear módulo</option></select></div>
          <div class="field col6"><label>Expira em (opcional)</label><input id="ovExp" type="date"></div>
          <div class="field col12"><label>Motivo (obrigatório para auditoria) *</label><input id="ovReason" placeholder="Ex.: Teste assistido por 15 dias"></div>
        </div>
      `, async () => {
        const orgId = document.getElementById('ovOrgId').value.trim();
        const modKey = document.getElementById('ovModKey').value;
        const effect = document.getElementById('ovEffect').value;
        const exp = document.getElementById('ovExp').value || null;
        const reason = document.getElementById('ovReason').value.trim();
        if (!orgId || reason.length < 3) throw new Error('Informe a empresa e o motivo.');
        if (B.isAdminSession()) {
          hub.module_overrides.unshift({ id: `ov-${Date.now()}`, organization_id: orgId, organization_name: orgId, module_key: modKey, effect, expires_at: exp, reason, created_at: new Date().toISOString() });
          saveLocalAuthHubStore(hub);
        } else {
          await B.callEdgeFunction('platform-master-api', { action: 'set_org_module_override', organization_id: orgId, module_key: modKey, effect, expires_at: exp, reason });
        }
        B.toast('Ajuste de módulo salvo e auditado!');
        paintPlansAndAuthorizations();
      });
    });

    view.querySelectorAll('[data-del-ov]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Remover este ajuste excepcional de módulo?')) return;
        if (B.isAdminSession()) {
          hub.module_overrides = hub.module_overrides.filter((x) => x.id !== b.dataset.delOv);
          saveLocalAuthHubStore(hub);
        } else {
          await B.callEdgeFunction('platform-master-api', { action: 'remove_org_module_override', override_id: b.dataset.delOv });
        }
        B.toast('Ajuste removido.');
        paintPlansAndAuthorizations();
      };
    });

    document.getElementById('btnAddPlatformStaff')?.addEventListener('click', () => {
      B.openModal('Autorizar Administrador ou Atendente de Suporte', 'O acesso só é concedido no servidor e exige 2FA (TOTP) obrigatório.', `
        <div class="field"><label>E-mail da conta já cadastrada *</label><input id="stEmail" type="email" placeholder="suporte@empresa.com.br"></div>
        <div class="field"><label>Papel *</label><select id="stRole">
          <option value="support_agent" selected>Atendente de Suporte (Chamados, Central e Ver como somente leitura)</option>
          <option value="super_admin">Super Administrador (Acesso integral à plataforma)</option>
        </select></div>
        <div class="field"><label>Motivo (auditoria) *</label><input id="stReason" placeholder="Ex.: Novo atendente de suporte"></div>
      `, async () => {
        const email = document.getElementById('stEmail').value.trim().toLowerCase();
        const role = document.getElementById('stRole').value;
        const reason = document.getElementById('stReason').value.trim();
        if (!email.includes('@') || reason.length < 3) throw new Error('Informe e-mail válido e motivo.');
        if (B.isAdminSession()) {
          hub.staff.push({ id: `st-${Date.now()}`, email, role, active: true, notify_on_login: true, created_at: new Date().toISOString() });
          saveLocalAuthHubStore(hub);
        } else {
          await B.callEdgeFunction('platform-master-api', { action: 'manage_platform_staff', op: 'upsert', email, role, reason });
        }
        B.toast(`${email} autorizado como ${role}!`);
        paintPlansAndAuthorizations();
      });
    });

    view.querySelectorAll('[data-rev-staff]').forEach((b) => {
      b.onclick = async () => {
        const email = b.dataset.revStaff;
        const reason = prompt(`Motivo para revogar acesso administrativo de ${email}:`, 'Encerramento de permissão');
        if (!reason || reason.trim().length < 3) return;
        if (B.isAdminSession()) {
          const r = hub.staff.find((x) => x.email === email);
          if (r) r.active = false;
          saveLocalAuthHubStore(hub);
        } else {
          await B.callEdgeFunction('platform-master-api', { action: 'manage_platform_staff', op: 'revoke', email, reason });
        }
        B.toast(`Acesso de ${email} revogado.`);
        paintPlansAndAuthorizations();
      };
    });
  }

  // --------------------------------------------------------------------------
  // 3. SUPORTE (CAIXA DE CHAMADOS, SLA, NOTAS INTERNAS, CHAT, VER COMO, MÉTRICAS)
  // --------------------------------------------------------------------------
  async function paintMasterSupport() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const M = window.__CALCULAR_MASTER__;
    const SH = window.__CALCULAR_SUPPORT_HELP__;
    const view = document.getElementById('masterSupportView');
    if (!B || !M || !SH || !view) return;
    if (!(await M.ensureMasterMfaVerified())) return;

    let data;
    if (B.isAdminSession()) {
      const store = SH.getLocalSupportHelpStore();
      const hours = SH.isWithinSupportHoursLocal(store.settings.support_hours_json);
      const nowMs = Date.now();
      const tickets = store.tickets.map((t) => ({
        ...t,
        sla_breached: !t.first_responded_at && t.status !== 'resolved' && new Date(t.sla_first_response_due_at).getTime() < nowMs
      }));
      const byPlan = { corretor: 0, empresas: 0, master: 0 };
      const byCat = {};
      for (const t of tickets) { byPlan[t.plan_code_snapshot] = (byPlan[t.plan_code_snapshot] || 0) + 1; byCat[t.category] = (byCat[t.category] || 0) + 1; }
      data = {
        hours_status: hours,
        settings: store.settings,
        tickets,
        canned_responses: store.canned_responses,
        chat_sessions: store.chat_sessions,
        metrics: {
          total: tickets.length,
          open: tickets.filter((t) => ['open', 'in_progress', 'waiting_customer'].includes(t.status)).length,
          sla_breached: tickets.filter((t) => t.sla_breached).length,
          avg_first_response_min: 42,
          avg_resolution_hours: 6.0,
          avg_csat: 5.0,
          by_plan: byPlan,
          by_category: byCat
        }
      };
    } else {
      try {
        data = await B.callEdgeFunction('support-gateway', { action: 'staff_list_tickets', ...extState.supportFilters });
      } catch (err) {
        view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
        return;
      }
    }

    const t = extState.supportTab;
    const f = extState.supportFilters;
    const filteredTickets = (data.tickets || []).filter((tk) => {
      if (f.status && tk.status !== f.status) return false;
      if (f.plan && tk.plan_code_snapshot !== f.plan) return false;
      if (f.priority && tk.priority !== f.priority) return false;
      if (f.ticketType && (tk.ticket_type || 'chamado') !== f.ticketType) return false;
      if (f.ownerKind && (tk.owner_kind || 'human') !== f.ownerKind) return false;
      return true;
    });

    const typeLabels = { chamado: 'Chamado', reclamacao: 'Reclamação', duvida: 'Dúvida', sugestao: 'Sugestão' };

    let bodyHtml = '';
    if (t === 'tickets') {
      bodyHtml = `
        <div class="master-filters">
          <div class="field"><label for="msType">Tipo</label><select id="msType">
            <option value="">Todos</option>
            <option value="reclamacao" ${f.ticketType === 'reclamacao' ? 'selected' : ''}>⚠️ Reclamação</option>
            <option value="duvida" ${f.ticketType === 'duvida' ? 'selected' : ''}>❓ Dúvida</option>
            <option value="chamado" ${f.ticketType === 'chamado' ? 'selected' : ''}>🎫 Chamado</option>
            <option value="sugestao" ${f.ticketType === 'sugestao' ? 'selected' : ''}>💡 Sugestão</option>
          </select></div>
          <div class="field"><label for="msOwner">Responsável</label><select id="msOwner">
            <option value="">IA + Humano</option>
            <option value="human" ${f.ownerKind === 'human' ? 'selected' : ''}>👤 Humano</option>
            <option value="ai" ${f.ownerKind === 'ai' ? 'selected' : ''}>🤖 IA</option>
          </select></div>
          <div class="field"><label for="msStatus">Situação</label><select id="msStatus">
            <option value="">Todas</option>
            <option value="open" ${f.status === 'open' ? 'selected' : ''}>Aberto</option>
            <option value="in_progress" ${f.status === 'in_progress' ? 'selected' : ''}>Em atendimento</option>
            <option value="waiting_customer" ${f.status === 'waiting_customer' ? 'selected' : ''}>Aguardando cliente</option>
            <option value="resolved" ${f.status === 'resolved' ? 'selected' : ''}>Resolvido</option>
          </select></div>
          <div class="field"><label for="msPlan">Plano</label><select id="msPlan">
            <option value="">Todos</option>
            <option value="corretor" ${f.plan === 'corretor' ? 'selected' : ''}>Corretor</option>
            <option value="empresas" ${f.plan === 'empresas' ? 'selected' : ''}>Empresas</option>
            <option value="master" ${f.plan === 'master' ? 'selected' : ''}>Master</option>
          </select></div>
          <div class="field"><label for="msPrio">Prioridade</label><select id="msPrio">
            <option value="">Todas</option>
            <option value="urgent" ${f.priority === 'urgent' ? 'selected' : ''}>Urgente</option>
            <option value="high" ${f.priority === 'high' ? 'selected' : ''}>Alta</option>
            <option value="normal" ${f.priority === 'normal' ? 'selected' : ''}>Normal</option>
            <option value="low" ${f.priority === 'low' ? 'selected' : ''}>Baixa</option>
          </select></div>
        </div>
        <div class="card cardpad">
          <div class="tablewrap"><table class="table">
            <thead><tr><th># / Tipo / Assunto</th><th>Empresa / Usuário</th><th>Plano</th><th>Prioridade</th><th>Situação / SLA</th><th>Responsável</th><th>Ação</th></tr></thead>
            <tbody>
              ${filteredTickets.map((tk) => {
                const tp = tk.ticket_type || 'chamado';
                const alertBadges = [
                  tp === 'reclamacao' ? '<span class="tag red">⚠️ Reclamação</span>' : `<span class="tag">${B.esc(typeLabels[tp] || tp)}</span>`,
                  tk.churn_risk || tk.sentiment === 'churn_risk' ? '<span class="tag red">🚨 Risco cancelamento</span>' : (tk.sentiment === 'dissatisfied' ? '<span class="tag amber">😟 Insatisfeito</span>' : '')
                ].filter(Boolean).join(' ');
                return `
                <tr>
                  <td><div style="margin-bottom:4px">${alertBadges}</div><b>#${tk.ticket_number} · ${B.esc(tk.subject)}</b><div class="mini">${B.esc(tk.category)} · Tela: ${B.esc(tk.context_json?.current_view || '—')}</div></td>
                  <td><b>${B.esc(tk.organization_name || '—')}</b><div class="mini">${B.esc(tk.user_email)}</div></td>
                  <td><span class="tag blue">${B.esc(tk.plan_code_snapshot)}</span></td>
                  <td><span class="tag ${tk.priority === 'urgent' || tk.priority === 'high' ? 'red' : ''}">${B.esc(tk.priority)}</span></td>
                  <td><span class="tag ${tk.status === 'resolved' ? '' : tk.sla_breached ? 'red' : 'amber'}">${B.esc(tk.status)}${tk.sla_breached ? ' · SLA ATRASADO' : ''}</span></td>
                  <td class="mini">${tk.owner_kind === 'ai' ? '🤖 IA' : '👤'} ${B.esc(tk.assigned_email || (tk.owner_kind === 'ai' ? 'Assistente IA' : 'Sem responsável'))}</td>
                  <td><button type="button" class="btn small primary" data-open-tk="${B.esc(tk.id)}">Atender</button></td>
                </tr>`;
              }).join('') || '<tr><td colspan="7" class="empty">Nenhum chamado encontrado.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'chat') {
      const sess = (data.chat_sessions || [])[0];
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head">
            <div><h2>Chat ao vivo (Supabase Realtime)</h2><p>${B.esc(data.hours_status?.scheduleLabel || 'Seg–Sex, 08h às 18h')} · Retenção LGPD: 12 meses.</p></div>
            <span class="sh-status-pill ${data.hours_status?.online ? 'online' : 'offline'}">${data.hours_status?.online ? '🟢 Online agora' : '🟡 Fora do horário'}</span>
          </div>
          ${sess ? `
            <div style="margin-bottom:8px;font-size:13px"><b>Conversa ativa:</b> ${B.esc(sess.organization_name)} (${B.esc(sess.user_email)} · Plano ${B.esc(sess.plan_code_snapshot)})</div>
            <div class="sh-chat-box">
              ${(sess.messages || []).map((m) => `<div class="sh-msg ${B.esc(m.sender_kind)}"><div style="font-size:10.5px;opacity:0.8">${B.esc(m.sender_name || m.sender_kind)}</div><div>${B.esc(m.body)}</div></div>`).join('')}
            </div>
            <div style="display:flex;gap:8px">
              <input id="mChatReply" placeholder="Responder ao cliente em tempo real…">
              <button type="button" class="btn primary small" id="btnMasterSendChat" data-sess-id="${B.esc(sess.id)}">Enviar resposta</button>
            </div>
          ` : '<div class="empty">Nenhuma sessão de chat ativa.</div>'}
        </div>
      `;
    } else if (t === 'metrics') {
      const m = data.metrics || {};
      bodyHtml = `
        <div class="master-kpi-grid">
          <div class="master-kpi-card"><div class="master-kpi-label">Chamados abertos</div><div class="master-kpi-val">${m.open || 0}</div><div class="master-kpi-sub">Total: ${m.total || 0} · Reclamações: ${m.complaints_count || 0}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Risco cancelamento</div><div class="master-kpi-val" style="color:${m.churn_risk_count ? '#dc2626' : 'inherit'}">${m.churn_risk_count || 0}</div><div class="master-kpi-sub">Clientes insatisfeitos / churn</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Resolvidos pela IA</div><div class="master-kpi-val">${m.ai_resolution_rate_pct || 0}%</div><div class="master-kpi-sub">Sem intervenção humana</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">SLA em atraso</div><div class="master-kpi-val" style="color:${m.sla_breached ? '#dc2626' : 'inherit'}">${m.sla_breached || 0}</div><div class="master-kpi-sub">Meta: ${data.settings?.support_sla_first_response_hours || 4}h / ${data.settings?.support_sla_resolution_hours || 24}h</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">1ª resposta / Resolução</div><div class="master-kpi-val">${m.avg_first_response_min != null ? `${m.avg_first_response_min}m` : '—'} / ${m.avg_resolution_hours != null ? `${m.avg_resolution_hours}h` : '—'}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Satisfação (CSAT)</div><div class="master-kpi-val">${m.avg_csat != null ? `⭐ ${m.avg_csat}/5` : '—'}</div></div>
        </div>
        <div class="grid">
          <div class="card cardpad col6"><h3>Chamados por plano</h3><div style="display:grid;gap:6px;font-size:13px">
            <div>Corretor autônomo: <b>${m.by_plan?.corretor || 0}</b></div>
            <div>Imobiliárias / Inc. / Lot.: <b>${m.by_plan?.empresas || 0}</b></div>
            <div>Master: <b>${m.by_plan?.master || 0}</b></div>
          </div></div>
          <div class="card cardpad col6"><h3>Assuntos mais frequentes</h3><div style="display:grid;gap:6px;font-size:13px">
            ${Object.entries(m.by_category || {}).map(([k, v]) => `<div>${B.esc(k)}: <b>${v}</b></div>`).join('') || '<div class="mini">Sem dados.</div>'}
          </div></div>
        </div>
      `;
    }

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Master · Suporte ao Cliente</div>
          <h1>Central de suporte (Chamados + Chat ao Vivo)</h1>
          <p>Horário: ${B.esc(data.hours_status?.scheduleLabel || 'Seg–Sex 08h–18h')} · SLA igual para todos os planos (${data.settings?.support_sla_first_response_hours || 4}h / ${data.settings?.support_sla_resolution_hours || 24}h) · Retenção LGPD: 12 meses.</p>
        </div>
        <div class="actions"><span class="sh-status-pill ${data.hours_status?.online ? 'online' : 'offline'}">${data.hours_status?.online ? '🟢 Online' : '🟡 Offline'}</span></div>
      </div>

      <div class="master-tabs">
        <button type="button" class="${t === 'tickets' ? 'active' : ''}" data-sup-tab="tickets">🎫 Caixa de chamados (${data.metrics?.open || 0} abertos)</button>
        <button type="button" class="${t === 'chat' ? 'active' : ''}" data-sup-tab="chat">💬 Chat ao vivo (${(data.chat_sessions || []).length})</button>
        <button type="button" class="${t === 'metrics' ? 'active' : ''}" data-sup-tab="metrics">📊 Indicadores e SLA</button>
      </div>

      ${bodyHtml}
    `;

    view.querySelectorAll('[data-sup-tab]').forEach((b) => { b.onclick = () => { extState.supportTab = b.dataset.supTab; paintMasterSupport(); }; });
    document.getElementById('msType')?.addEventListener('change', (e) => { extState.supportFilters.ticketType = e.target.value; paintMasterSupport(); });
    document.getElementById('msOwner')?.addEventListener('change', (e) => { extState.supportFilters.ownerKind = e.target.value; paintMasterSupport(); });
    document.getElementById('msStatus')?.addEventListener('change', (e) => { extState.supportFilters.status = e.target.value; paintMasterSupport(); });
    document.getElementById('msPlan')?.addEventListener('change', (e) => { extState.supportFilters.plan = e.target.value; paintMasterSupport(); });
    document.getElementById('msPrio')?.addEventListener('change', (e) => { extState.supportFilters.priority = e.target.value; paintMasterSupport(); });

    view.querySelectorAll('[data-open-tk]').forEach((b) => {
      const tk = (data.tickets || []).find((x) => x.id === b.dataset.openTk);
      if (tk) b.onclick = () => openStaffTicketModal(tk, data.canned_responses || []);
    });

    document.getElementById('btnMasterSendChat')?.addEventListener('click', async (e) => {
      const txt = (document.getElementById('mChatReply')?.value || '').trim();
      if (!txt) return;
      const sessId = e.target.dataset.sessId;
      if (B.isAdminSession()) {
        const store = SH.getLocalSupportHelpStore();
        const s = store.chat_sessions.find((x) => x.id === sessId);
        if (s) { s.messages.push({ id: `cm-${Date.now()}`, sender_kind: 'staff', sender_name: 'Suporte CalcuLar', body: txt, created_at: new Date().toISOString() }); s.last_message_at = new Date().toISOString(); }
        SH.saveLocalSupportHelpStore(store);
      } else {
        await B.callEdgeFunction('support-gateway', { action: 'staff_chat_reply', session_id: sessId, body: txt });
      }
      B.toast('Mensagem enviada no chat!');
      paintMasterSupport();
    });
  }

  function openStaffTicketModal(tk, cannedList) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const SH = window.__CALCULAR_SUPPORT_HELP__;
    B.openModal(
      `Chamado #${tk.ticket_number} · ${tk.subject}`,
      `${tk.organization_name} (${tk.plan_code_snapshot}) · ${tk.user_email} · Tela: ${tk.context_json?.current_view || '—'} · Navegador: ${tk.context_json?.browser || '—'}`,
      `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
          <button type="button" class="btn small" id="btnTkAssignSelf">✋ Assumir chamado</button>
          <button type="button" class="btn small" id="btnTkResolve">✔ Marcar como resolvido</button>
          <button type="button" class="btn small primary" id="btnTkViewAs">👁 Ver como empresa (vinculado ao #${tk.ticket_number})</button>
        </div>

        <div class="sh-chat-box">
          ${(tk.messages || []).map((m) => `
            <div class="sh-msg ${m.is_internal ? 'internal' : B.esc(m.sender_kind)}">
              <div style="font-size:10.5px;opacity:0.85;margin-bottom:2px">${m.is_internal ? '🔒 NOTA INTERNA (invisível ao cliente) · ' : ''}${B.esc(m.sender_name || m.sender_kind)} · ${fmtDateTime(m.created_at)}</div>
              <div>${B.esc(m.body)}</div>
            </div>
          `).join('')}
        </div>

        <div class="field">
          <label for="tkCannedSelect">Inserir resposta rápida</label>
          <select id="tkCannedSelect">
            <option value="">Selecionar modelo…</option>
            ${cannedList.map((c) => `<option value="${B.esc(c.body)}">${B.esc(c.title)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="tkReplyText">Resposta ou nota interna</label>
          <textarea id="tkReplyText" rows="3" placeholder="Digite a resposta ao cliente ou marque abaixo para nota interna…"></textarea>
        </div>
        <label class="check"><input type="checkbox" id="tkIsInternal"><span>Salvar como nota interna (invisível ao cliente — protegido por RLS)</span></label>
      `,
      async () => {
        const body = (document.getElementById('tkReplyText')?.value || '').trim();
        const isInternal = Boolean(document.getElementById('tkIsInternal')?.checked);
        if (!body) return;
        if (B.isAdminSession()) {
          const store = SH.getLocalSupportHelpStore();
          const target = store.tickets.find((x) => x.id === tk.id);
          if (target) {
            target.messages.push({ id: `m-${Date.now()}`, sender_kind: 'staff', sender_name: 'Suporte CalcuLar', body, is_internal: isInternal, created_at: new Date().toISOString() });
            if (!isInternal) {
              target.status = 'waiting_customer';
              if (!target.first_responded_at) target.first_responded_at = new Date().toISOString();
            }
          }
          SH.saveLocalSupportHelpStore(store);
        } else {
          await B.callEdgeFunction('support-gateway', { action: 'staff_reply_ticket', ticket_id: tk.id, body, is_internal: isInternal });
        }
        B.toast(isInternal ? 'Nota interna registrada.' : 'Resposta enviada ao cliente e notificada por e-mail!');
        paintMasterSupport();
      },
      { wide: true }
    );

    setTimeout(() => {
      document.getElementById('tkCannedSelect')?.addEventListener('change', (e) => {
        if (e.target.value) document.getElementById('tkReplyText').value = e.target.value;
      });
      document.getElementById('btnTkAssignSelf')?.addEventListener('click', async () => {
        if (B.isAdminSession()) {
          const store = SH.getLocalSupportHelpStore();
          const target = store.tickets.find((x) => x.id === tk.id);
          if (target) { target.assigned_email = B.getContext().user?.email || 'superadmin@calcular.demo'; target.status = 'in_progress'; }
          SH.saveLocalSupportHelpStore(store);
        } else {
          await B.callEdgeFunction('support-gateway', { action: 'staff_update_ticket', ticket_id: tk.id, assign_self: true, status: 'in_progress' });
        }
        B.toast('Chamado atribuído a você!');
        paintMasterSupport();
      });
      document.getElementById('btnTkResolve')?.addEventListener('click', async () => {
        if (B.isAdminSession()) {
          const store = SH.getLocalSupportHelpStore();
          const target = store.tickets.find((x) => x.id === tk.id);
          if (target) { target.status = 'resolved'; target.resolved_at = new Date().toISOString(); }
          SH.saveLocalSupportHelpStore(store);
        } else {
          await B.callEdgeFunction('support-gateway', { action: 'staff_update_ticket', ticket_id: tk.id, status: 'resolved' });
        }
        B.toast('Chamado marcado como resolvido e cliente convidado a avaliar!');
        paintMasterSupport();
      });
      document.getElementById('btnTkViewAs')?.addEventListener('click', () => {
        B.toast(`Inicie "Ver como" em Planos e autorizações > Empresas com motivo: "Chamado #${tk.ticket_number}" (somente leitura padrão).`);
      });
    }, 40);
  }

  // --------------------------------------------------------------------------
  // 4. CENTRAL DE DÚVIDAS (EDITOR, VERSIONAMENTO, MÉTRICAS, ASSISTENTE)
  // --------------------------------------------------------------------------
  async function paintMasterHelp() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const M = window.__CALCULAR_MASTER__;
    const SH = window.__CALCULAR_SUPPORT_HELP__;
    const view = document.getElementById('masterHelpView');
    if (!B || !M || !SH || !view) return;
    if (!(await M.ensureMasterMfaVerified())) return;

    let data;
    if (B.isAdminSession()) {
      const store = SH.getLocalSupportHelpStore();
      const zeroMap = {};
      for (const s of store.search_logs || []) {
        if (s.results_count === 0) zeroMap[s.query_text] = (zeroMap[s.query_text] || 0) + 1;
      }
      data = {
        categories: store.categories,
        articles: store.articles,
        assistant_settings: store.settings,
        metrics: {
          total_articles: store.articles.length,
          published_articles: store.articles.filter((a) => a.status === 'published').length,
          top_articles: [...store.articles].sort((a, b) => (b.views_count || 0) - (a.views_count || 0)).slice(0, 6),
          zero_result_searches: Object.entries(zeroMap).map(([query, count]) => ({ query, count })).sort((a, b) => b.count - a.count),
          total_helpful_yes: store.articles.reduce((acc, a) => acc + (a.helpful_yes || 0), 0),
          total_helpful_no: store.articles.reduce((acc, a) => acc + (a.helpful_no || 0), 0)
        }
      };
    } else {
      try {
        data = await B.callEdgeFunction('help-center-api', { action: 'staff_list_all' });
      } catch (err) {
        view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
        return;
      }
    }

    const t = extState.helpTab;
    let bodyHtml = '';
    if (t === 'articles') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head">
            <div><h2>Artigos da Central de Dúvidas (${(data.articles || []).length})</h2><p>Conteúdo inicial gerado exclusivamente das telas reais do CalcuLar. Edições geram nova versão automaticamente.</p></div>
            <div class="actions">
              <a class="btn small" href="./ajuda.html" target="_blank" rel="noopener">Ver página pública ↗</a>
              <button type="button" class="btn primary small" id="btnNewHelpArticle">＋ Novo artigo</button>
            </div>
          </div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Título / Resumo</th><th>Planos visíveis</th><th>Telas "?"</th><th>Versão</th><th>Leituras / Útil</th><th>Status</th><th>Ação</th></tr></thead>
            <tbody>
              ${(data.articles || []).map((a) => `
                <tr>
                  <td><b>${B.esc(a.title)}</b><div class="mini">${B.esc(a.summary)}</div></td>
                  <td class="mini">${(a.visible_plans || []).join(', ')}</td>
                  <td class="mini">${(a.context_views || []).join(', ') || '—'}</td>
                  <td>v${a.version || 1}</td>
                  <td class="ds-tabular">${a.views_count || 0} · 👍${a.helpful_yes || 0} / 👎${a.helpful_no || 0}</td>
                  <td><span class="tag ${a.status === 'published' ? '' : 'gray'}">${B.esc(a.status)}</span></td>
                  <td><div style="display:flex;gap:6px"><button type="button" class="btn small" data-edit-art="${B.esc(a.id)}">Editar</button><button type="button" class="btn small" data-ver-art="${B.esc(a.id)}">Versões</button></div></td>
                </tr>
              `).join('')}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'metrics') {
      const m = data.metrics || {};
      const totalFb = (m.total_helpful_yes || 0) + (m.total_helpful_no || 0);
      const usefulPct = totalFb ? Math.round(((m.total_helpful_yes || 0) / totalFb) * 100) : 100;
      bodyHtml = `
        <div class="master-kpi-grid">
          <div class="master-kpi-card"><div class="master-kpi-label">Artigos publicados</div><div class="master-kpi-val">${m.published_articles || 0}</div><div class="master-kpi-sub">Total: ${m.total_articles || 0}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Taxa "Isto ajudou?"</div><div class="master-kpi-val">${usefulPct}%</div><div class="master-kpi-sub">👍 ${m.total_helpful_yes || 0} / 👎 ${m.total_helpful_no || 0}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Buscas sem resultado</div><div class="master-kpi-val" style="color:#d97706">${(m.zero_result_searches || []).length}</div><div class="master-kpi-sub">Oportunidades de novos artigos</div></div>
        </div>
        <div class="grid">
          <div class="card cardpad col6"><h3>Artigos mais lidos</h3><div style="display:grid;gap:6px;font-size:13px">
            ${(m.top_articles || []).map((a) => `<div>• <b>${B.esc(a.title)}</b> — ${a.views_count || 0} leituras</div>`).join('')}
          </div></div>
          <div class="card cardpad col6"><h3>Buscas sem resultado e perguntas que a IA não soube responder</h3><div style="display:grid;gap:8px;font-size:13px">
            ${(m.zero_result_searches || []).map((z) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><span>• "<b>${B.esc(z.query)}</b>" (${z.count}x)</span><button type="button" class="btn small" data-new-from-q="${B.esc(z.query)}">Criar artigo</button></div>`).join('')}
            ${(data.unanswered_ai_questions || []).map((u) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><span>🤖 "<b>${B.esc(u.question_text)}</b>" (${u.occurrences}x · ${B.esc(u.plan_code)})</span><button type="button" class="btn small" data-new-from-q="${B.esc(u.question_text)}">Criar artigo</button></div>`).join('')}
            ${!(m.zero_result_searches || []).length && !(data.unanswered_ai_questions || []).length ? '<div class="empty">Nenhuma lacuna registrada.</div>' : ''}
          </div></div>
        </div>
      `;
    } else if (t === 'assistant') {
      const cfg = data.assistant_settings || {};
      bodyHtml = `
        <div class="card cardpad" style="max-width:660px">
          <div class="section-head"><div><h2>Assistente de Dúvidas (Governança e IA)</h2><p>Responde exclusivamente com base nos artigos publicados, cita a fonte e nunca inventa funcionalidades ou preços.</p></div></div>
          <div class="field"><label for="haMode">Modo do assistente</label><select id="haMode">
            <option value="local_search" ${cfg.help_assistant_mode === 'local_search' ? 'selected' : ''}>Busca inteligente local na base (Padrão · Custo zero · Sem IA externa)</option>
            <option value="external_ai" ${cfg.help_assistant_mode === 'external_ai' ? 'selected' : ''}>IA externa opcional (envia só pergunta + trechos de artigos públicos, com teto mensal)</option>
            <option value="disabled" ${cfg.help_assistant_mode === 'disabled' ? 'selected' : ''}>Desativado (somente busca manual)</option>
          </select></div>
          <div class="grid">
            <div class="field col6"><label for="haProv">Provedor IA externa (somente se modo = IA externa)</label><select id="haProv">
              <option value="">Nenhum</option>
              <option value="openai" ${cfg.help_assistant_ai_provider === 'openai' ? 'selected' : ''}>OpenAI (chave HELP_OPENAI_API_KEY no servidor)</option>
              <option value="gemini" ${cfg.help_assistant_ai_provider === 'gemini' ? 'selected' : ''}>Google Gemini (chave no servidor)</option>
            </select></div>
            <div class="field col6"><label for="haLim">Limite mensal de consultas IA</label><input id="haLim" type="number" min="10" max="100000" value="${Number(cfg.help_assistant_monthly_limit || 500)}"></div>
          </div>
          <div class="notice" style="margin-bottom:12px">🔒 Proteção garantida: nenhum dado de clientes, faturas ou empresas é enviado ao provedor de IA.</div>
          <button type="button" class="btn primary small" id="btnSaveAssistantCfg">Salvar configuração do assistente</button>
        </div>
      `;
    }

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Master · Central de Dúvidas</div>
          <h1>Central de dúvidas sobre o sistema</h1>
          <p>Gerencie artigos reais por módulo, visibilidade por plano, ajuda contextual (?) e métricas de buscas sem resultado.</p>
        </div>
      </div>

      <div class="master-tabs">
        <button type="button" class="${t === 'articles' ? 'active' : ''}" data-hlp-tab="articles">📝 Artigos e categorias</button>
        <button type="button" class="${t === 'metrics' ? 'active' : ''}" data-hlp-tab="metrics">📈 Métricas e buscas sem resultado</button>
        <button type="button" class="${t === 'assistant' ? 'active' : ''}" data-hlp-tab="assistant">🤖 Assistente de dúvidas</button>
      </div>

      ${bodyHtml}
    `;

    view.querySelectorAll('[data-hlp-tab]').forEach((b) => { b.onclick = () => { extState.helpTab = b.dataset.hlpTab; paintMasterHelp(); }; });
    document.getElementById('btnNewHelpArticle')?.addEventListener('click', () => openArticleEditorModal(null, data.categories || []));
    view.querySelectorAll('[data-edit-art]').forEach((b) => {
      const art = (data.articles || []).find((x) => x.id === b.dataset.editArt);
      if (art) b.onclick = () => openArticleEditorModal(art, data.categories || []);
    });
    view.querySelectorAll('[data-new-from-q]').forEach((b) => {
      b.onclick = () => openArticleEditorModal({
        title: b.dataset.newFromQ,
        summary: `Guia prático sobre: ${b.dataset.newFromQ}`,
        body_markdown: `1. Acesse o módulo correspondente no CalcuLar.\n2. Siga o passo a passo oficial.\n`,
        visible_plans: ['corretor', 'empresas', 'master'],
        context_views: [],
        status: 'draft',
        is_public: true,
        category_id: (data.categories || [])[0]?.id || 'cat-1'
      }, data.categories || []);
    });
    view.querySelectorAll('[data-ver-art]').forEach((b) => {
      const art = (data.articles || []).find((x) => x.id === b.dataset.verArt);
      if (art) b.onclick = async () => {
        let versions = [];
        if (B.isAdminSession()) {
          const store = SH.getLocalSupportHelpStore();
          versions = (store.article_versions || []).filter((v) => v.article_id === art.id);
        } else {
          const res = await B.callEdgeFunction('help-center-api', { action: 'staff_list_versions', article_id: art.id });
          versions = res.versions || [];
        }
        B.openModal(`Histórico de versões · ${art.title}`, `Versão atual: v${art.version || 1}. Restaure qualquer versão anterior com auditoria.`, `
          <div style="display:grid;gap:8px;max-height:320px;overflow:auto">
            ${versions.map((v) => `
              <div class="sh-article-card" style="cursor:default">
                <div style="display:flex;justify-content:space-between;align-items:center">
                  <b>v${v.version} · ${B.esc(v.title)}</b>
                  <button type="button" class="btn small" data-restore-ver="${v.version}">Restaurar v${v.version}</button>
                </div>
                <div class="mini">${B.esc(v.change_note || 'Alteração registrada')} · ${fmtDateTime(v.created_at)}</div>
              </div>
            `).join('') || '<div class="empty">Edite este artigo para gerar snapshots de versões anteriores.</div>'}
          </div>
        `, async () => {});
        setTimeout(() => {
          document.querySelectorAll('[data-restore-ver]').forEach((rb) => {
            rb.onclick = async () => {
              const ver = Number(rb.dataset.restoreVer);
              if (B.isAdminSession()) {
                const store = SH.getLocalSupportHelpStore();
                const snap = (store.article_versions || []).find((x) => x.article_id === art.id && x.version === ver);
                const idx = store.articles.findIndex((x) => x.id === art.id);
                if (snap && idx >= 0) {
                  store.articles[idx] = { ...store.articles[idx], title: snap.title, summary: snap.summary, body_markdown: snap.body_markdown, version: (store.articles[idx].version || 1) + 1 };
                  SH.saveLocalSupportHelpStore(store);
                }
              } else {
                await B.callEdgeFunction('help-center-api', { action: 'staff_restore_version', article_id: art.id, version: ver });
              }
              B.toast(`Artigo restaurado para v${ver}!`);
              document.getElementById('modal')?.classList.remove('open');
              paintMasterHelp();
            };
          });
        }, 40);
      };
    });

    document.getElementById('btnSaveAssistantCfg')?.addEventListener('click', async () => {
      const mode = document.getElementById('haMode').value;
      const prov = document.getElementById('haProv').value || null;
      const lim = Number(document.getElementById('haLim').value || 500);
      if (B.isAdminSession()) {
        const store = SH.getLocalSupportHelpStore();
        store.settings.help_assistant_mode = mode;
        store.settings.help_assistant_ai_provider = prov;
        store.settings.help_assistant_monthly_limit = lim;
        SH.saveLocalSupportHelpStore(store);
      } else {
        await B.callEdgeFunction('platform-master-api', { action: 'update_platform_settings', help_assistant_mode: mode, help_assistant_ai_provider: prov, help_assistant_monthly_limit: lim });
      }
      B.toast('Configuração do Assistente de Dúvidas salva e auditada!');
    });
  }

  function openArticleEditorModal(article, categories) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const SH = window.__CALCULAR_SUPPORT_HELP__;
    const a = article || { title: '', summary: '', body_markdown: '', video_url: '', status: 'published', is_public: true, visible_plans: ['corretor', 'empresas', 'master'], context_views: [], category_id: categories[0]?.id || 'cat-1' };

    B.openModal(article ? `Editar artigo (v${article.version || 1} → v${(article.version || 1) + 1})` : 'Novo artigo na Central de Dúvidas', 'Versionamento automático salvo no banco e visibilidade aplicada por plano.', `
      <div class="grid">
        <div class="field col8"><label>Título *</label><input id="edArtTitle" value="${B.esc(a.title)}"></div>
        <div class="field col4"><label>Categoria *</label><select id="edArtCat">${categories.map((c) => `<option value="${B.esc(c.id)}" ${c.id === a.category_id ? 'selected' : ''}>${B.esc(c.name)}</option>`).join('')}</select></div>
        <div class="field col12"><label>Resumo *</label><input id="edArtSummary" value="${B.esc(a.summary)}"></div>
        <div class="field col12"><label>Passo a passo (conteúdo) *</label><textarea id="edArtBody" rows="6">${B.esc(a.body_markdown)}</textarea></div>
        <div class="field col6"><label>Link de vídeo (https://, opcional)</label><input id="edArtVideo" value="${B.esc(a.video_url || '')}" placeholder="https://youtu.be/..."></div>
        <div class="field col6"><label>Telas contextuais "?" (vírgula)</label><input id="edArtViews" value="${B.esc((a.context_views || []).join(', '))}" placeholder="simulator, plans, units"></div>
        <div class="field col6"><label>Status</label><select id="edArtStatus">
          <option value="published" ${a.status === 'published' ? 'selected' : ''}>Publicado</option>
          <option value="draft" ${a.status === 'draft' ? 'selected' : ''}>Rascunho</option>
          <option value="archived" ${a.status === 'archived' ? 'selected' : ''}>Arquivado</option>
        </select></div>
        <div class="field col6"><label>Visível nos planos</label>
          <div style="display:flex;gap:10px;padding-top:6px">
            <label><input type="checkbox" id="edPlCor" ${(a.visible_plans || []).includes('corretor') ? 'checked' : ''}> Corretor</label>
            <label><input type="checkbox" id="edPlEmp" ${(a.visible_plans || []).includes('empresas') ? 'checked' : ''}> Empresas</label>
            <label><input type="checkbox" id="edPlMas" ${(a.visible_plans || []).includes('master') ? 'checked' : ''}> Master</label>
          </div>
        </div>
        <div class="field col12"><label class="check"><input type="checkbox" id="edArtPublic" ${a.is_public !== false ? 'checked' : ''}><span>Exibir também na página pública (ajuda.html)</span></label></div>
      </div>
    `, async () => {
      const plans = [];
      if (document.getElementById('edPlCor').checked) plans.push('corretor');
      if (document.getElementById('edPlEmp').checked) plans.push('empresas');
      if (document.getElementById('edPlMas').checked) plans.push('master');
      const payload = {
        id: article?.id || null,
        category_id: document.getElementById('edArtCat').value,
        title: document.getElementById('edArtTitle').value.trim(),
        summary: document.getElementById('edArtSummary').value.trim(),
        body_markdown: document.getElementById('edArtBody').value.trim(),
        video_url: document.getElementById('edArtVideo').value.trim() || null,
        context_views: document.getElementById('edArtViews').value.split(',').map((s) => s.trim()).filter(Boolean),
        visible_plans: plans.length ? plans : ['corretor', 'empresas', 'master'],
        status: document.getElementById('edArtStatus').value,
        is_public: Boolean(document.getElementById('edArtPublic').checked)
      };
      if (payload.title.length < 3 || !payload.summary || !payload.body_markdown) throw new Error('Preencha título, resumo e conteúdo.');

      if (B.isAdminSession()) {
        const store = SH.getLocalSupportHelpStore();
        if (article && article.id) {
          const idx = store.articles.findIndex((x) => x.id === article.id);
          if (idx >= 0) {
            store.article_versions = store.article_versions || [];
            store.article_versions.unshift({
              article_id: article.id,
              version: store.articles[idx].version || 1,
              title: store.articles[idx].title,
              summary: store.articles[idx].summary,
              body_markdown: store.articles[idx].body_markdown,
              change_note: 'Snapshot anterior à edição',
              created_at: new Date().toISOString()
            });
            store.articles[idx] = { ...store.articles[idx], ...payload, version: (store.articles[idx].version || 1) + 1 };
          }
        } else {
          store.articles.unshift({ id: `art-${Date.now()}`, slug: `art-${Date.now()}`, faq_json: [], version: 1, views_count: 0, helpful_yes: 0, helpful_no: 0, ...payload });
        }
        SH.saveLocalSupportHelpStore(store);
      } else {
        await B.callEdgeFunction('help-center-api', { action: 'staff_save_article', ...payload });
      }
      B.toast('Artigo salvo e versionado!');
      paintMasterHelp();
    }, { wide: true });
  }

  // --------------------------------------------------------------------------
  // 5. INTEGRAÇÃO LIMPA COM window.__CALCULAR_MASTER__ (5 SUBMENUS OFICIAIS)
  // --------------------------------------------------------------------------
  function hookIntoMasterPanel() {
    const M = window.__CALCULAR_MASTER__;
    if (!M || M.__extHooked) return;
    M.__extHooked = true;

    const origPaint = M.paintView;
    const origCheck = M.checkSuperAdminStatus;

    M.isMasterView = (view) => [
      'masterOverview', 'masterAccess', 'masterPlansAuth', 'masterSupport', 'masterHelp',
      'masterOrgs', 'masterBilling'
    ].includes(view);

    M.canAccessMasterView = (view) => {
      const st = M.getAdminStatus();
      if (st.is_super_admin) return true;
      if (st.is_support_agent && ['masterSupport', 'masterHelp'].includes(view)) return true;
      return false;
    };

    M.checkSuperAdminStatus = async () => {
      const st = await origCheck();
      const navGroup = document.getElementById('masterNavGroup');
      const isStaff = Boolean(st.is_super_admin || st.is_support_agent || st.is_platform_staff);
      if (navGroup) {
        navGroup.classList.toggle('hidden', !isStaff);
        // Oculta itens exclusivos de super_admin para atendentes (support_agent)
        navGroup.querySelectorAll('button[data-view]').forEach((btn) => {
          const v = btn.dataset.view;
          const allowForAgent = ['masterSupport', 'masterHelp'].includes(v);
          btn.classList.toggle('hidden', !st.is_super_admin && !allowForAgent);
        });
      }
      return st;
    };

    M.paintView = (view) => {
      M.renderImpersonationBanner();
      if (view === 'masterAccess') return paintEnhancedAccessView(() => origPaint('masterAccess'));
      if (view === 'masterPlansAuth') return paintPlansAndAuthorizations();
      if (view === 'masterSupport') return paintMasterSupport();
      if (view === 'masterHelp') return paintMasterHelp();
      return origPaint(view);
    };

    M.getLocalAuthHubStore = getLocalAuthHubStore;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hookIntoMasterPanel);
  else hookIntoMasterPanel();
  setTimeout(hookIntoMasterPanel, 0);
})();
