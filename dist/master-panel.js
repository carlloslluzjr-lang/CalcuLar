/* ============================================================================
 * CalcuLar — Painel Master (Super Administrador), 2FA (TOTP), Registro de
 * Acessos (Logins por Plano), Modo "Ver como" e Operações Mercado Pago.
 * ============================================================================
 * Segurança:
 * - Acesso validado no servidor (platform_admins + aal2 TOTP via RLS e Edge
 *   Function platform-master-api); esconder menu é apenas conveniência visual;
 * - Nenhuma senha ou credencial de integração é exibida ou armazenada;
 * - Todas as ações críticas exigem confirmação e motivo para auditoria imutável.
 * ============================================================================ */
(function () {
  'use strict';

  const PLAN_LABELS = {
    corretor: 'Corretor',
    empresas: 'Imobiliárias / Incorporadoras / Loteadoras',
    master: 'Master'
  };

  const STATUS_META = {
    active: { label: 'Ativa', cls: '' },
    trialing: { label: 'Em teste', cls: 'blue' },
    awaiting_payment: { label: 'Aguardando pagamento', cls: 'amber' },
    past_due: { label: 'Atrasada (aviso)', cls: 'amber' },
    read_only: { label: 'Somente leitura (3d+)', cls: 'red' },
    restricted: { label: 'Bloqueada (7d+)', cls: 'red' },
    canceled: { label: 'Cancelada', cls: 'gray' }
  };

  const FLAG_LABELS = {
    brute_force_failures: 'Múltiplas falhas seguidas',
    impossible_travel: 'Logins em locais distantes',
    users_over_plan_limit: 'Acima do limite de usuários',
    account_sharing_detected: 'Compartilhamento suspeito de conta'
  };

  const state = {
    adminStatus: { is_super_admin: false, aal: 'aal1', mfa_verified: false, has_totp_factor: false, ip_restricted: false, allowed_ips: [], notify_on_login: true },
    mpEnvironment: 'sandbox',
    mpConfigured: false,
    overviewDays: 30,
    overviewPlan: '',
    overviewData: null,
    orgsData: [],
    orgsFilters: { q: '', plan: '', status: '', days: '' },
    accessData: null,
    accessFilters: { plan: '', orgId: '', email: '', days: 30, result: '', device: '', inactiveDays: 15 },
    billingOpsTab: 'plans',
    billingOpsData: null,
    impersonation: null,
    impersonationTimer: null,
    localMfaVerified: false
  };

  function isLocalHost() {
    return ['localhost', '127.0.0.1'].includes(location.hostname);
  }

  function fmtCents(cents) {
    if (cents === null || cents === undefined || cents === '') return 'Sob consulta';
    const n = Number(cents) / 100;
    if (!Number.isFinite(n)) return '—';
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(n);
  }

  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    return d.toLocaleDateString('pt-BR');
  }

  // --------------------------------------------------------------------------
  // 1. DADOS FICTÍCIOS DE TESTE LOCAL (EXCLUSIVO LOCALHOST — NUNCA EM PRODUÇÃO)
  // --------------------------------------------------------------------------
  function getLocalMasterStore() {
    const KEY = 'calcular_master_local_v1';
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && Array.isArray(saved.organizations)) return saved;
    } catch {}

    const now = Date.now();
    const dAgo = (d, h = 0) => new Date(now - d * 86400000 - h * 3600000).toISOString();
    const dAhead = (d) => new Date(now + d * 86400000).toISOString();

    const seed = {
      mp_environment: 'sandbox',
      mp_configured: false,
      security: { notify_on_login: true, allowed_ips: [] },
      organizations: [
        {
          id: 'org-demo-1', name: 'Horizonte Incorporadora Ltda', slug: 'horizonte-inc', cnpj: '12.345.678/0001-90',
          legal_name: 'Horizonte Incorporadora e Loteadora Ltda', created_at: dAgo(42),
          plan_code: 'empresas', plan_name: PLAN_LABELS.empresas, status: 'active', billing_cycle: 'monthly',
          payment_method: 'credit_card', provider: 'mercadopago', mp_environment: 'sandbox',
          mp_preapproval_id: 'mp_pre_demo_001', current_period_end: dAhead(18), price_cents: 49700,
          usage: { users: 8, developments: 4, units: 120, leads: 340 },
          limits: { max_users: 10, max_developments: 10, max_units: 500, max_leads: 2000 },
          users: [
            { user_id: 'u-h1', full_name: 'Ana Souza', email: 'ana@horizonte.demo', role: 'owner', last_access_at: dAgo(0, 2) },
            { user_id: 'u-h2', full_name: 'Marcos Silva', email: 'marcos@horizonte.demo', role: 'broker', last_access_at: dAgo(1, 5) },
            { user_id: 'u-h3', full_name: 'Julia Costa', email: 'julia@horizonte.demo', role: 'financial', last_access_at: dAgo(22) }
          ]
        },
        {
          id: 'org-demo-2', name: 'Carlos Lima Corretor', slug: 'carlos-lima', cnpj: null,
          legal_name: 'Carlos Eduardo Lima', created_at: dAgo(12),
          plan_code: 'corretor', plan_name: PLAN_LABELS.corretor, status: 'past_due', billing_cycle: 'monthly',
          payment_method: 'pix', provider: 'mercadopago', mp_environment: 'sandbox',
          mp_preapproval_id: null, current_period_end: dAgo(2), past_due_since: dAgo(2), price_cents: 9700,
          usage: { users: 1, developments: 1, units: 12, leads: 45 },
          limits: { max_users: 1, max_developments: 3, max_units: 50, max_leads: 300 },
          users: [
            { user_id: 'u-c1', full_name: 'Carlos Lima', email: 'carlos@corretor.demo', role: 'owner', last_access_at: dAgo(0, 4) }
          ]
        },
        {
          id: 'org-demo-3', name: 'Grupo Vértice Urbanismo', slug: 'grupo-vertice', cnpj: '98.765.432/0001-11',
          legal_name: 'Grupo Vértice SPE Participações S/A', created_at: dAgo(85),
          plan_code: 'master', plan_name: PLAN_LABELS.master, status: 'active', billing_cycle: 'annual',
          payment_method: 'custom', provider: 'mercadopago', mp_environment: 'sandbox',
          mp_preapproval_id: 'mp_pre_demo_003', current_period_end: dAhead(280), price_cents: 1490000,
          usage: { users: 24, developments: 12, units: 840, leads: 1920 },
          limits: { unlimited: true },
          users: [
            { user_id: 'u-v1', full_name: 'Roberto Mendes', email: 'roberto@vertice.demo', role: 'owner', last_access_at: dAgo(0, 1) },
            { user_id: 'u-v2', full_name: 'Patrícia Alves', email: 'patricia@vertice.demo', role: 'admin', last_access_at: dAgo(2) }
          ]
        },
        {
          id: 'org-demo-4', name: 'Solar Imóveis Teste', slug: 'solar-imoveis', cnpj: '45.111.222/0001-33',
          legal_name: 'Solar Imóveis Ltda', created_at: dAgo(1),
          plan_code: 'empresas', plan_name: PLAN_LABELS.empresas, status: 'trialing', billing_cycle: 'monthly',
          payment_method: 'boleto', provider: 'mercadopago', mp_environment: 'sandbox',
          mp_preapproval_id: null, current_period_end: dAhead(2), price_cents: 49700,
          usage: { users: 2, developments: 1, units: 18, leads: 12 },
          limits: { max_users: 10, max_developments: 10, max_units: 500, max_leads: 2000 },
          users: [
            { user_id: 'u-s1', full_name: 'Fernanda Dias', email: 'fernanda@solar.demo', role: 'owner', last_access_at: dAgo(0, 6) }
          ]
        },
        {
          id: 'org-demo-5', name: 'Loteadora Aurora', slug: 'loteadora-aurora', cnpj: '33.222.111/0001-05',
          legal_name: 'Loteadora Aurora SPE', created_at: dAgo(60),
          plan_code: 'empresas', plan_name: PLAN_LABELS.empresas, status: 'read_only', billing_cycle: 'monthly',
          payment_method: 'boleto', provider: 'mercadopago', mp_environment: 'sandbox',
          mp_preapproval_id: null, current_period_end: dAgo(4), past_due_since: dAgo(4), price_cents: 49700,
          usage: { users: 5, developments: 2, units: 90, leads: 180 },
          limits: { max_users: 10, max_developments: 10, max_units: 500, max_leads: 2000 },
          users: [
            { user_id: 'u-a1', full_name: 'Eduardo Rocha', email: 'eduardo@aurora.demo', role: 'owner', last_access_at: dAgo(19) }
          ]
        }
      ],
      access_logs: [
        { id: 'log-1', occurred_at: dAgo(0, 1), user_id: 'u-v1', email: 'roberto@vertice.demo', organization_id: 'org-demo-3', organization_name: 'Grupo Vértice Urbanismo', plan_code_snapshot: 'master', result: 'success', auth_method: 'password', device_type: 'desktop', browser: 'Chrome', os: 'Windows', ip_address: '177.20.14.88', approx_location: 'São Paulo, SP, BR', suspicious_flags: [] },
        { id: 'log-2', occurred_at: dAgo(0, 2), user_id: 'u-h1', email: 'ana@horizonte.demo', organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda', plan_code_snapshot: 'empresas', result: 'success', auth_method: 'password', device_type: 'mobile', browser: 'Safari', os: 'iOS', ip_address: '189.40.22.11', approx_location: 'Curitiba, PR, BR', suspicious_flags: [] },
        { id: 'log-3', occurred_at: dAgo(0, 3), user_id: 'u-c1', email: 'carlos@corretor.demo', organization_id: 'org-demo-2', organization_name: 'Carlos Lima Corretor', plan_code_snapshot: 'corretor', result: 'failure', failure_reason: 'credenciais_invalidas', auth_method: 'password', device_type: 'mobile', browser: 'Chrome', os: 'Android', ip_address: '201.18.90.4', approx_location: 'Belo Horizonte, MG, BR', suspicious_flags: ['brute_force_failures'] },
        { id: 'log-4', occurred_at: dAgo(0, 4), user_id: 'u-c1', email: 'carlos@corretor.demo', organization_id: 'org-demo-2', organization_name: 'Carlos Lima Corretor', plan_code_snapshot: 'corretor', result: 'success', auth_method: 'password', device_type: 'desktop', browser: 'Edge', os: 'Windows', ip_address: '201.18.90.4', approx_location: 'Belo Horizonte, MG, BR', suspicious_flags: [] },
        { id: 'log-5', occurred_at: dAgo(1, 2), user_id: 'u-s1', email: 'fernanda@solar.demo', organization_id: 'org-demo-4', organization_name: 'Solar Imóveis Teste', plan_code_snapshot: 'empresas', result: 'success', auth_method: 'password', device_type: 'desktop', browser: 'Firefox', os: 'macOS', ip_address: '179.99.12.70', approx_location: 'Florianópolis, SC, BR', suspicious_flags: [] },
        { id: 'log-6', occurred_at: dAgo(1, 5), user_id: 'u-h2', email: 'marcos@horizonte.demo', organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda', plan_code_snapshot: 'empresas', result: 'success', auth_method: 'password', device_type: 'tablet', browser: 'Safari', os: 'iOS', ip_address: '198.51.100.22', approx_location: 'Lisboa, PT', suspicious_flags: ['impossible_travel'] }
      ],
      invoices: [
        { id: 'inv-d1', organization_id: 'org-demo-1', plan_code: 'empresas', billing_cycle: 'monthly', amount_cents: 49700, payment_method: 'credit_card', status: 'paid', due_date: dAgo(12).slice(0, 10), paid_at: dAgo(12), provider: 'mercadopago', mp_environment: 'sandbox', mp_payment_id: '1309876543', nf_status: 'issued', nf_number: 'NF-2026-0041' },
        { id: 'inv-d2', organization_id: 'org-demo-3', plan_code: 'master', billing_cycle: 'annual', amount_cents: 1490000, payment_method: 'custom', status: 'paid', due_date: dAgo(20).slice(0, 10), paid_at: dAgo(20), provider: 'mercadopago', mp_environment: 'sandbox', mp_payment_id: '1309876111', nf_status: 'issued', nf_number: 'NF-2026-0038' },
        { id: 'inv-d3', organization_id: 'org-demo-2', plan_code: 'corretor', billing_cycle: 'monthly', amount_cents: 9700, payment_method: 'pix', status: 'overdue', due_date: dAgo(2).slice(0, 10), paid_at: null, provider: 'mercadopago', mp_environment: 'sandbox', mp_payment_id: '1309876999', nf_status: 'not_required' }
      ],
      plan_changes: [
        { id: 'chg-1', organization_id: 'org-demo-1', from_plan_code: 'corretor', to_plan_code: 'empresas', change_type: 'upgrade', reason: 'Crescimento de equipe de vendas.', created_at: dAgo(25) }
      ],
      webhook_events: [
        { id: 'wh-1', provider: 'mercadopago', mp_environment: 'sandbox', event_id: 'mp_evt_1001', event_type: 'payment:payment.updated', resource_id: '1309876543', signature_valid: true, status: 'processed', received_at: dAgo(12), processed_at: dAgo(12) },
        { id: 'wh-2', provider: 'mercadopago', mp_environment: 'sandbox', event_id: 'mp_evt_1002', event_type: 'subscription_preapproval:updated', resource_id: 'mp_pre_demo_001', signature_valid: true, status: 'processed', received_at: dAgo(5), processed_at: dAgo(5) },
        { id: 'wh-3', provider: 'mercadopago', mp_environment: 'sandbox', event_id: 'invalid_sig_99', event_type: 'payment', resource_id: '999999', signature_valid: false, status: 'failed', error_message: 'Assinatura HMAC-SHA256 divergente (rejeitado 401).', received_at: dAgo(1) }
      ],
      reconciliation_runs: [
        { id: 'rec-1', mp_environment: 'sandbox', started_at: dAgo(0, 8), finished_at: dAgo(0, 8), status: 'completed', checked_subscriptions: 5, checked_payments: 3, divergences_found: 0, auto_fixed_count: 0, divergences_json: [] }
      ],
      email_outbox: [
        { id: 'em-1', recipient_email: 'superadmin@calcular.demo', template_key: 'master_login_alert', subject: '[CalcuLar Master] Novo login de super administrador detectado', body_preview: 'Login TOTP (aal2) verificado em ambiente sandbox.', status: 'skipped_no_provider', created_at: dAgo(0, 1) },
        { id: 'em-2', recipient_email: 'ana@horizonte.demo', template_key: 'payment_approved', subject: 'CalcuLar — Pagamento aprovado e plano ativo', body_preview: 'Pagamento de R$ 497,00 aprovado no Mercado Pago (Sandbox).', status: 'skipped_no_provider', created_at: dAgo(12) }
      ],
      audit_logs: [
        { id: 'aud-1', admin_email: 'superadmin@calcular.demo', action: 'master_overview_opened', entity_type: 'platform', reason: 'Acesso administrativo com 2FA verificado.', created_at: dAgo(0, 1) }
      ],
      impersonation_sessions: []
    };

    try { localStorage.setItem(KEY, JSON.stringify(seed)); } catch {}
    return seed;
  }

  function saveLocalMasterStore(store) {
    try { localStorage.setItem('calcular_master_local_v1', JSON.stringify(store)); } catch {}
  }

  // --------------------------------------------------------------------------
  // 2. CHAMADAS SERVER-SIDE OU LOCAL (ISOLAMENTO ESTRITO DE PAPEL)
  // --------------------------------------------------------------------------
  function isLocalSuperAdminAllowed() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !B.isAdminSession() || !isLocalHost()) return false;
    const ctx = B.getContext();
    const email = String(ctx.user?.email || '').toLowerCase();
    // Em localhost (somente demo local), papel owner com conta demo admin testa o Painel Master;
    // em ambiente hospedado/produção o acesso é decidido 100% no servidor via platform_admins.
    return ctx.org?.role === 'owner' && email.includes('admin');
  }

  async function callMasterApi(payload) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) throw new Error('App bridge indisponível.');

    if (B.isAdminSession()) {
      if (!isLocalSuperAdminAllowed()) {
        throw new Error('Acesso negado: restrito ao super administrador da plataforma.');
      }
      return handleLocalMasterApi(payload);
    }

    if (!state.adminStatus.is_super_admin || !state.adminStatus.mfa_verified) {
      throw new Error('Autenticação em dois fatores (2FA) de super administrador obrigatória.');
    }

    return await B.callEdgeFunction('platform-master-api', payload);
  }

  function handleLocalMasterApi(payload) {
    const store = getLocalMasterStore();
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const nowIso = new Date().toISOString();
    const action = payload.action;

    const addAudit = (act, entityType, entityId, orgId, reason, metadata = {}) => {
      store.audit_logs.unshift({
        id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        admin_email: ctx.user?.email || 'superadmin@calcular.demo',
        action: act,
        entity_type: entityType,
        entity_id: entityId || null,
        target_organization_id: orgId || null,
        reason: reason || null,
        metadata_json: metadata,
        created_at: nowIso
      });
    };

    if (action === 'overview') {
      const planFilter = payload.plan_code || '';
      const orgs = planFilter ? store.organizations.filter((o) => o.plan_code === planFilter) : store.organizations;
      const byPlan = { corretor: 0, empresas: 0, master: 0 };
      let active = 0, trialing = 0, overdue = 0, canceled = 0, mrrCents = 0;
      const alerts = [];

      for (const o of orgs) {
        byPlan[o.plan_code] = (byPlan[o.plan_code] || 0) + 1;
        if (o.status === 'active') {
          active++;
          mrrCents += o.billing_cycle === 'annual' ? Math.round((o.price_cents || 0) / 12) : (o.price_cents || 0);
        } else if (o.status === 'trialing') trialing++;
        else if (['past_due', 'read_only', 'restricted'].includes(o.status)) {
          overdue++;
          alerts.push({ severity: o.status === 'restricted' ? 'danger' : 'warn', category: 'inadimplencia', title: `Assinatura atrasada: ${o.name}`, detail: `Status ${o.status} · Plano ${o.plan_code}`, organization_id: o.id });
        } else if (o.status === 'canceled') canceled++;

        if (!o.limits?.unlimited && o.limits?.max_users && (o.usage?.users || 0) / o.limits.max_users >= 0.8) {
          alerts.push({ severity: 'warn', category: 'limite', title: `Próximo do limite de usuários (${o.usage.users}/${o.limits.max_users}): ${o.name}`, detail: `Plano ${o.plan_code}`, organization_id: o.id });
        }
      }
      for (const wh of store.webhook_events.filter((w) => w.status === 'failed')) {
        alerts.push({ severity: 'danger', category: 'webhook', title: `Webhook falhou (${wh.provider}): ${wh.event_type}`, detail: wh.error_message || 'Erro de assinatura' });
      }

      const days = Math.min(30, Math.max(7, Number(payload.days || 30)));
      const daily = [];
      for (let i = days - 1; i >= 0; i--) {
        const dt = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
        daily.push({
          date: dt,
          new_orgs: i === 1 ? 1 : i === 12 ? 1 : 0,
          revenue_cents: i === 12 ? 49700 : i === 20 ? 1490000 : 0,
          logins_ok: Math.max(1, ((i * 7 + 3) % 9) + 2),
          logins_fail: (i % 5 === 0) ? 2 : 0
        });
      }

      return {
        ok: true,
        mp_environment: store.mp_environment,
        mp_configured: store.mp_configured,
        admin: { email: ctx.user?.email || 'superadmin@calcular.demo', ip_restricted: store.security.allowed_ips.length > 0, notify_on_login: store.security.notify_on_login },
        kpis: {
          total_orgs: orgs.length,
          active_orgs: active,
          active_users_period: 6,
          total_members: orgs.reduce((a, o) => a + (o.usage?.users || 0), 0),
          by_plan: byPlan,
          trialing_orgs: trialing,
          overdue_orgs: overdue,
          canceled_orgs: canceled,
          mrr_cents: mrrCents,
          new_signups_period: 2,
          cancelations_period: 0
        },
        daily_series: daily,
        alerts,
        last_reconciliation: store.reconciliation_runs[0] || null
      };
    }

    if (action === 'list_organizations') {
      return { ok: true, mp_environment: store.mp_environment, items: store.organizations };
    }

    if (action === 'get_organization_detail') {
      const o = store.organizations.find((x) => x.id === payload.organization_id);
      if (!o) throw new Error('Empresa não encontrada.');
      return {
        ok: true,
        organization: o,
        subscription: o,
        billing_profile: { legal_name: o.legal_name, tax_id: o.cnpj || '—', billing_email: o.users?.[0]?.email || '—', auto_issue_nf: true },
        users: o.users || [],
        plan_changes: store.plan_changes.filter((c) => c.organization_id === o.id),
        invoices: store.invoices.filter((i) => i.organization_id === o.id),
        webhook_events: store.webhook_events.slice(0, 10),
        recent_access: store.access_logs.filter((l) => l.organization_id === o.id),
        audit_timeline: store.audit_logs.filter((a) => a.target_organization_id === o.id)
      };
    }

    if (action === 'org_action') {
      const o = store.organizations.find((x) => x.id === payload.organization_id);
      if (!o) throw new Error('Empresa não encontrada.');
      const op = payload.op;
      const reason = String(payload.reason || '').trim();
      if (reason.length < 3) throw new Error('Informe o motivo para a auditoria.');

      if (op === 'change_plan') {
        const from = o.plan_code;
        o.plan_code = payload.plan_code;
        o.plan_name = PLAN_LABELS[payload.plan_code] || payload.plan_code;
        o.billing_cycle = payload.billing_cycle || o.billing_cycle;
        store.plan_changes.unshift({ id: `chg-${Date.now()}`, organization_id: o.id, from_plan_code: from, to_plan_code: o.plan_code, change_type: 'manual_override', reason, created_at: nowIso });
      } else if (op === 'grant_courtesy' || op === 'grant_trial') {
        const d = Number(payload.days || 15);
        o.status = op === 'grant_courtesy' ? 'active' : 'trialing';
        o.current_period_end = new Date(Date.now() + d * 86400000).toISOString();
        o.courtesy_until = op === 'grant_courtesy' ? o.current_period_end : null;
        o.past_due_since = null;
        o.suspended_at = null;
      } else if (op === 'suspend') {
        o.status = 'restricted';
        o.suspended_at = nowIso;
      } else if (op === 'reactivate') {
        o.status = 'active';
        o.suspended_at = null;
        o.past_due_since = null;
      } else if (op === 'set_custom_limits') {
        o.limits = { ...o.limits, ...(payload.custom_limits_override || {}) };
      } else if (op === 'cancel_subscription') {
        o.cancel_at_period_end = true;
        o.canceled_at = nowIso;
      } else if (op === 'resend_charge') {
        store.email_outbox.unshift({
          id: `em-${Date.now()}`, recipient_email: o.users?.[0]?.email || 'cliente@demo',
          template_key: 'payment_due_soon', subject: `CalcuLar — Reenvio de cobrança (${o.name})`,
          body_preview: 'Link de pagamento Mercado Pago Sandbox gerado e enviado.', status: 'skipped_no_provider', created_at: nowIso
        });
      } else if (op === 'send_password_reset') {
        store.email_outbox.unshift({
          id: `em-${Date.now()}`, recipient_email: payload.target_email,
          template_key: 'master_login_alert', subject: 'CalcuLar — Link de redefinição de senha',
          body_preview: `Link oficial Supabase Auth disparado para ${payload.target_email} (sem exposição de senha).`, status: 'sent', created_at: nowIso
        });
      } else if (op === 'check_mp_status') {
        addAudit('master_check_mp_status', 'organization_subscriptions', o.id, o.id, reason);
        saveLocalMasterStore(store);
        return { ok: true, mp_environment: 'sandbox', mercadopago: { id: o.mp_preapproval_id || 'sem_preapproval', status: o.status === 'active' ? 'authorized' : 'pending', semaphore: o.status === 'active' ? 'green' : 'yellow' } };
      }

      addAudit(`master_${op}`, 'organization_subscriptions', o.id, o.id, reason, payload);
      saveLocalMasterStore(store);
      return { ok: true, message: `Ação "${op}" executada e gravada na auditoria imutável.` };
    }

    if (action === 'list_access_logs') {
      let logs = [...store.access_logs];
      if (payload.plan_code) logs = logs.filter((l) => l.plan_code_snapshot === payload.plan_code);
      if (payload.organization_id) logs = logs.filter((l) => l.organization_id === payload.organization_id);
      if (payload.result) logs = logs.filter((l) => l.result === payload.result);
      if (payload.device_type) logs = logs.filter((l) => l.device_type === payload.device_type);
      if (payload.email_search) {
        const q = String(payload.email_search).toLowerCase();
        logs = logs.filter((l) => String(l.email || '').toLowerCase().includes(q));
      }

      const byPlan = {};
      for (const l of logs) {
        const p = l.plan_code_snapshot || 'sem_plano';
        if (!byPlan[p]) byPlan[p] = { plan_code: p, logins_total: 0, failures: 0, unique: new Set() };
        if (l.result === 'success') { byPlan[p].logins_total++; if (l.user_id) byPlan[p].unique.add(l.user_id); }
        else byPlan[p].failures++;
      }
      const days = Math.max(1, Number(payload.days || 30));
      const summary = Object.values(byPlan).map((s) => ({
        plan_code: s.plan_code,
        logins_total: s.logins_total,
        logins_per_day: Number((s.logins_total / days).toFixed(2)),
        failures: s.failures,
        unique_users: s.unique.size,
        peak_hour_utc: '14h'
      }));

      const cutoff = Date.now() - Number(payload.inactive_days || 15) * 86400000;
      const inactive = [];
      for (const o of store.organizations) {
        for (const u of o.users || []) {
          if (!u.last_access_at || new Date(u.last_access_at).getTime() < cutoff) {
            inactive.push({ ...u, organization_id: o.id, organization_name: o.name });
          }
        }
      }

      return {
        ok: true,
        retention_days: 180,
        logs,
        summary_by_plan: summary,
        inactive_users: inactive,
        suspicious_alerts: logs.filter((l) => (l.suspicious_flags || []).length > 0)
      };
    }

    if (action === 'anonymize_user_logs') {
      const email = String(payload.email || '').toLowerCase();
      let cnt = 0;
      for (const l of store.access_logs) {
        if (!l.anonymized_at && String(l.email || '').toLowerCase() === email) {
          l.email = 'anonimizado@lgpd.local';
          l.ip_address = null;
          l.approx_location = 'Anonimizado a pedido do titular (LGPD)';
          l.anonymized_at = nowIso;
          cnt++;
        }
      }
      addAudit('lgpd_anonymize_access_logs', 'auth_access_logs', email, null, payload.reason || 'Pedido LGPD', { anonymized_count: cnt });
      saveLocalMasterStore(store);
      return { ok: true, anonymized_count: cnt };
    }

    if (action === 'update_plan') {
      const plans = ctx.subscriptionPlans || [];
      const target = plans.find((p) => p.id === payload.id);
      if (target) {
        Object.assign(target, {
          name: payload.name || target.name,
          monthly_price_cents: payload.monthly_price_cents,
          annual_price_cents: payload.annual_price_cents,
          trial_days: payload.trial_days,
          contact_only: Boolean(payload.contact_only),
          limits_json: payload.limits_json || target.limits_json
        });
      }
      addAudit('master_update_plan', 'subscription_plans', payload.id, null, payload.reason || 'Atualização de plano');
      saveLocalMasterStore(store);
      return { ok: true, plan: target };
    }

    if (action === 'start_impersonation') {
      const o = store.organizations.find((x) => x.id === payload.organization_id);
      if (!o) throw new Error('Empresa não encontrada.');
      if (String(payload.reason || '').trim().length < 5) throw new Error('Motivo obrigatório (mín. 5 caracteres).');
      const imp = {
        id: `imp-${Date.now()}`,
        target_organization_id: o.id,
        mode: payload.mode === 'write_confirmed' ? 'write_confirmed' : 'read_only',
        reason: payload.reason,
        notify_owner: Boolean(payload.notify_owner),
        started_at: nowIso,
        expires_at: new Date(Date.now() + Number(payload.duration_minutes || 30) * 60000).toISOString()
      };
      store.impersonation_sessions.unshift(imp);
      if (imp.notify_owner) {
        store.email_outbox.unshift({
          id: `em-${Date.now()}`, recipient_email: o.users?.[0]?.email || 'owner@demo',
          template_key: 'impersonation_notice', subject: `[CalcuLar Suporte] Visualização temporária em ${o.name}`,
          body_preview: `Sessão ${imp.mode} iniciada. Motivo: ${imp.reason}`, status: 'skipped_no_provider', created_at: nowIso
        });
      }
      addAudit('impersonation_started', 'support_impersonation_sessions', imp.id, o.id, imp.reason, { mode: imp.mode, notify_owner: imp.notify_owner });
      saveLocalMasterStore(store);
      return {
        ok: true,
        impersonation: imp,
        target_organization: o,
        snapshot: {
          subscription: o,
          developments: [{ name: 'Residencial Demo I', product_type: 'loteamento', city: 'Campinas', state: 'SP', active: true }],
          units: [{ block_name: 'Q01', unit_number: 'L01', status: 'disponivel', list_price: 185000 }],
          customers: [{ name: 'Cliente Exemplo (Dados mascarados de integração)', email: 'cli@demo', source: 'site' }],
          members: o.users || [],
          credentials_masked: true
        }
      };
    }

    if (action === 'end_impersonation') {
      const s = store.impersonation_sessions.find((x) => x.id === payload.impersonation_id);
      if (s) s.ended_at = nowIso;
      addAudit('impersonation_ended', 'support_impersonation_sessions', payload.impersonation_id, s?.target_organization_id || null, 'Sessão encerrada pelo super admin.');
      saveLocalMasterStore(store);
      return { ok: true };
    }

    if (action === 'list_billing_ops') {
      return {
        ok: true,
        mp_environment: store.mp_environment,
        mp_configured: store.mp_configured,
        plans: ctx.subscriptionPlans || [],
        webhook_events: store.webhook_events,
        reconciliation_runs: store.reconciliation_runs,
        email_outbox: store.email_outbox,
        audit_logs: store.audit_logs,
        impersonation_sessions: store.impersonation_sessions
      };
    }

    if (action === 'update_master_security') {
      store.security.allowed_ips = payload.allowed_ips || [];
      store.security.notify_on_login = payload.notify_on_login !== false;
      addAudit('master_update_security_settings', 'platform_admins', 'local-super', null, 'Configuração de segurança Master atualizada.', store.security);
      saveLocalMasterStore(store);
      return { ok: true, ...store.security };
    }

    if (action === 'run_reconciliation') {
      const run = {
        id: `rec-${Date.now()}`,
        mp_environment: store.mp_environment,
        started_at: nowIso,
        finished_at: nowIso,
        status: 'completed',
        checked_subscriptions: store.organizations.length,
        checked_payments: store.invoices.length,
        divergences_found: 0,
        auto_fixed_count: 0,
        divergences_json: []
      };
      store.reconciliation_runs.unshift(run);
      addAudit('run_billing_reconciliation', 'billing_reconciliation_runs', run.id, null, 'Conciliação diária executada no sandbox.');
      saveLocalMasterStore(store);
      return { ok: true, ...run, lgpd_anonymized: 0 };
    }

    throw new Error(`Ação local "${action}" não suportada.`);
  }

  // --------------------------------------------------------------------------
  // 3. DETECÇÃO DE SUPER ADMIN + FLUXO REAL DE 2FA (TOTP) VIA SUPABASE AUTH
  // --------------------------------------------------------------------------
  async function checkSuperAdminStatus() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const navGroup = document.getElementById('masterNavGroup');
    if (!B) return state.adminStatus;

    if (B.isAdminSession()) {
      const allowed = isLocalSuperAdminAllowed();
      state.adminStatus = {
        is_super_admin: allowed,
        aal: allowed && state.localMfaVerified ? 'aal2' : 'aal1',
        mfa_verified: allowed && state.localMfaVerified,
        has_totp_factor: true,
        notify_on_login: true,
        ip_restricted: false,
        allowed_ips: []
      };
      if (navGroup) navGroup.classList.toggle('hidden', !allowed);
      return state.adminStatus;
    }

    try {
      const res = await B.rest('rpc/get_my_platform_admin_status', { method: 'POST', body: '{}' });
      state.adminStatus = res && typeof res === 'object'
        ? res
        : { is_super_admin: false, aal: 'aal1', mfa_verified: false, has_totp_factor: false };
    } catch {
      state.adminStatus = { is_super_admin: false, aal: 'aal1', mfa_verified: false, has_totp_factor: false };
    }

    if (navGroup) navGroup.classList.toggle('hidden', !state.adminStatus.is_super_admin);
    return state.adminStatus;
  }

  async function ensureMasterMfaVerified() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return false;
    await checkSuperAdminStatus();
    if (!state.adminStatus.is_super_admin) {
      B.toast('Acesso negado: área restrita ao super administrador da plataforma.');
      return false;
    }
    if (state.adminStatus.mfa_verified && !state.adminStatus.session_expired) return true;

    // Ambiente local (localhost): simulação do desafio 2FA para testes sem credenciais reais
    if (B.isAdminSession() && isLocalHost()) {
      return await new Promise((resolve) => {
        B.openModal(
          'Verificação 2FA · Super Administrador (Sandbox Local)',
          'Em produção, este passo valida um código TOTP real de 6 dígitos via Supabase Auth (aal2).',
          `
            <div class="master-mfa-box">
              <div style="font-weight:700;margin-bottom:6px">Aplicativo Autenticador (TOTP)</div>
              <p style="font-size:12.5px;color:var(--ds-muted);margin:0 0 10px">Digite qualquer código de 6 dígitos para testar o desbloqueio 2FA no ambiente local.</p>
              <input id="localTotpCode" inputmode="numeric" maxlength="6" placeholder="000000" style="max-width:180px;text-align:center;font-size:20px;letter-spacing:6px;margin:0 auto">
            </div>
          `,
          async () => {
            const code = (document.getElementById('localTotpCode')?.value || '').replace(/\D/g, '');
            if (code.length !== 6) throw new Error('Informe um código TOTP de 6 dígitos.');
            state.localMfaVerified = true;
            state.adminStatus.mfa_verified = true;
            state.adminStatus.aal = 'aal2';
            B.toast('2FA verificado (aal2) em ambiente local!');
            resolve(true);
          }
        );
      });
    }

    // Produção / Supabase Auth real: fluxo oficial TOTP (/auth/v1/factors)
    const ctx = B.getContext();
    const baseUrl = ctx.supabaseConfig.url.replace(/\/$/, '');
    const apiKey = ctx.supabaseConfig.key;
    const token = ctx.accessToken;
    const authHeaders = { apikey: apiKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const factorsRes = await fetch(`${baseUrl}/auth/v1/factors`, { headers: authHeaders });
    const factorsData = await factorsRes.json().catch(() => ({}));
    const verifiedFactors = (Array.isArray(factorsData) ? factorsData : (factorsData.totp || factorsData.all || []))
      .filter((f) => f.factor_type === 'totp' && f.status === 'verified');

    if (verifiedFactors.length > 0) {
      const factor = verifiedFactors[0];
      const chRes = await fetch(`${baseUrl}/auth/v1/factors/${encodeURIComponent(factor.id)}/challenge`, { method: 'POST', headers: authHeaders, body: '{}' });
      const chData = await chRes.json();
      if (!chRes.ok || !chData?.id) throw new Error(chData?.msg || 'Não foi possível iniciar o desafio 2FA.');

      return await new Promise((resolve) => {
        B.openModal(
          'Autenticação em Dois Fatores (2FA)',
          'Informe o código de 6 dígitos exibido no seu aplicativo autenticador para liberar o Painel Master.',
          `
            <div class="master-mfa-box">
              <div style="font-weight:700;margin-bottom:8px">Fator: ${B.esc(factor.friendly_name || 'App Autenticador')}</div>
              <input id="totpVerifyCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" style="max-width:180px;text-align:center;font-size:22px;letter-spacing:6px;margin:0 auto">
            </div>
          `,
          async () => {
            const code = (document.getElementById('totpVerifyCode')?.value || '').replace(/\D/g, '');
            if (code.length !== 6) throw new Error('Digite os 6 dígitos do aplicativo autenticador.');
            const verRes = await fetch(`${baseUrl}/auth/v1/factors/${encodeURIComponent(factor.id)}/verify`, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ challenge_id: chData.id, code })
            });
            const verData = await verRes.json();
            if (!verRes.ok || !verData?.access_token) throw new Error(verData?.msg || verData?.message || 'Código TOTP inválido.');
            if (typeof B.updateSession === 'function') B.updateSession(verData);
            await checkSuperAdminStatus();
            await logAuthAccessEvent({ result: 'success', auth_method: 'totp' });
            B.toast('2FA verificado! Painel Master liberado.');
            resolve(true);
          }
        );
      });
    } else {
      // Primeiro cadastro de TOTP (QR Code + segredo)
      const enrRes = await fetch(`${baseUrl}/auth/v1/factors`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ factor_type: 'totp', friendly_name: 'CalcuLar Master TOTP' })
      });
      const enrData = await enrRes.json();
      if (!enrRes.ok || !enrData?.id) throw new Error(enrData?.msg || 'Não foi possível gerar o QR Code 2FA.');

      const qrUri = enrData.totp?.qr_code || '';
      const secret = enrData.totp?.secret || '';

      return await new Promise((resolve) => {
        B.openModal(
          'Configurar 2FA Obrigatório (Super Administrador)',
          'Escaneie o QR Code no Google Authenticator / Authy / 1Password e digite o código de 6 dígitos.',
          `
            <div class="master-mfa-box">
              ${qrUri ? `<img src="${qrUri}" alt="QR Code 2FA TOTP">` : ''}
              <div style="font-size:12px;color:var(--ds-muted);margin-bottom:6px">Ou digite a chave manualmente:</div>
              <div class="master-mfa-secret">${B.esc(secret)}</div>
              <div class="field" style="margin-top:12px;text-align:left">
                <label for="totpEnrollCode">Código de 6 dígitos *</label>
                <input id="totpEnrollCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" style="text-align:center;font-size:20px;letter-spacing:6px">
              </div>
            </div>
          `,
          async () => {
            const code = (document.getElementById('totpEnrollCode')?.value || '').replace(/\D/g, '');
            if (code.length !== 6) throw new Error('Digite os 6 dígitos gerados pelo autenticador.');
            const chRes = await fetch(`${baseUrl}/auth/v1/factors/${encodeURIComponent(enrData.id)}/challenge`, { method: 'POST', headers: authHeaders, body: '{}' });
            const chData = await chRes.json();
            const verRes = await fetch(`${baseUrl}/auth/v1/factors/${encodeURIComponent(enrData.id)}/verify`, {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ challenge_id: chData.id, code })
            });
            const verData = await verRes.json();
            if (!verRes.ok || !verData?.access_token) throw new Error(verData?.msg || 'Código inválido. Tente novamente.');
            if (typeof B.updateSession === 'function') B.updateSession(verData);
            await checkSuperAdminStatus();
            await logAuthAccessEvent({ result: 'success', auth_method: 'totp' });
            B.toast('2FA ativado com sucesso! Recomenda-se cadastrar um segundo dispositivo backup.');
            resolve(true);
          }
        );
      });
    }
  }

  // Captura de evento de login (sem nunca enviar ou tocar senhas)
  async function logAuthAccessEvent(evt) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || B.isAdminSession()) return;
    try {
      const ctx = B.getContext();
      const cfg = ctx.supabaseConfig || {};
      if (!cfg.url || !cfg.key) return;
      const hdrs = { apikey: cfg.key, 'Content-Type': 'application/json' };
      if (evt.result === 'success' && ctx.accessToken) {
        hdrs.Authorization = `Bearer ${ctx.accessToken}`;
      }
      await fetch(`${cfg.url.replace(/\/$/, '')}/functions/v1/auth-access-logger`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          result: evt.result === 'failure' ? 'failure' : 'success',
          email: evt.email || null,
          auth_method: evt.auth_method || 'password',
          failure_reason: evt.failure_reason || null
        })
      }).catch(() => {});
    } catch {}
  }

  // --------------------------------------------------------------------------
  // 4. MODO "VER COMO" (FAIXA PERSISTENTE + INSPEÇÃO SEGURA SEM SEGREDOS)
  // --------------------------------------------------------------------------
  function renderImpersonationBanner() {
    const content = document.querySelector('#appShell .content');
    if (!content) return;
    let bar = document.getElementById('dsImpersonationBanner');

    if (!state.impersonation) {
      bar?.remove();
      if (state.impersonationTimer) { clearInterval(state.impersonationTimer); state.impersonationTimer = null; }
      return;
    }

    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'dsImpersonationBanner';
      bar.className = 'ds-impersonation-banner';
      content.insertBefore(bar, content.firstChild);
    }

    const imp = state.impersonation;
    const remMs = Math.max(0, new Date(imp.expires_at).getTime() - Date.now());
    const mins = Math.floor(remMs / 60000);
    const secs = Math.floor((remMs % 60000) / 1000);
    const modeLabel = imp.mode === 'write_confirmed' ? 'Edição com confirmação extra' : 'Somente leitura';

    bar.innerHTML = `
      <div>
        👁️ <strong>Você está visualizando como ${window.__CALCULAR_APP_BRIDGE__.esc(imp.org_name)}${imp.user_email ? ` (${window.__CALCULAR_APP_BRIDGE__.esc(imp.user_email)})` : ''}</strong>
        · Modo: <b>${modeLabel}</b> · Expira em <span class="ds-tabular">${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}</span>
        · Senhas e credenciais de integração ocultas
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <button type="button" class="btn small" id="btnShowImpSnapshot">Ver resumo da empresa</button>
        <button type="button" class="btn small" id="btnEndImpersonation">Sair do modo "Ver como"</button>
      </div>
    `;

    document.getElementById('btnShowImpSnapshot')?.addEventListener('click', () => openImpersonationSnapshotModal());
    document.getElementById('btnEndImpersonation')?.addEventListener('click', () => endImpersonationSession());

    if (remMs <= 0) {
      endImpersonationSession(true);
    }
  }

  function openImpersonationSnapshotModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const imp = state.impersonation;
    if (!B || !imp) return;
    const snap = imp.snapshot || {};
    B.openModal(
      `Visualizando como · ${imp.org_name}`,
      `Modo: ${imp.mode === 'write_confirmed' ? 'Edição autorizada' : 'Somente leitura'} · Motivo registrado: ${imp.reason}`,
      `
        <div class="notice" style="margin-bottom:12px">
          🔒 <b>Segurança garantida:</b> senhas, chaves bancárias, tokens Meta/WhatsApp e chaves de provedores de IA permanecem ocultos neste modo.
        </div>
        <div class="master-kpi-grid">
          <div class="master-kpi-card"><div class="master-kpi-label">Plano</div><div class="master-kpi-val" style="font-size:17px">${B.esc(snap.subscription?.plan_code || '—')}</div><div class="master-kpi-sub">${B.esc(snap.subscription?.status || '—')}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Empreendimentos</div><div class="master-kpi-val">${(snap.developments || []).length}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Unidades</div><div class="master-kpi-val">${(snap.units || []).length}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Clientes / Leads</div><div class="master-kpi-val">${(snap.customers || []).length}</div></div>
        </div>
        <div class="master-detail-section">
          <h3>Membros da empresa (${(snap.members || []).length})</h3>
          <div class="tablewrap"><table class="table"><thead><tr><th>E-mail</th><th>Papel</th></tr></thead><tbody>
            ${(snap.members || []).map((m) => `<tr><td>${B.esc(m.email || '—')}</td><td><span class="tag">${B.esc(m.role)}</span></td></tr>`).join('') || '<tr><td colspan="2" class="empty">Sem membros.</td></tr>'}
          </tbody></table></div>
        </div>
      `,
      async () => {},
      { wide: true }
    );
  }

  async function endImpersonationSession(expired = false) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const imp = state.impersonation;
    if (!imp) return;
    try {
      await callMasterApi({ action: 'end_impersonation', impersonation_id: imp.id });
    } catch {}
    state.impersonation = null;
    renderImpersonationBanner();
    B?.toast(expired ? 'Sessão "Ver como" expirada automaticamente.' : 'Modo "Ver como" encerrado e auditado.');
  }

  function openStartImpersonationModal(orgItem, targetUser = null) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    B.openModal(
      `Modo "Ver como" · ${orgItem.name}`,
      'Sessão temporária de suporte com motivo obrigatório e trilha de auditoria imutável.',
      `
        <div class="field">
          <label for="impReason">Motivo do acesso de suporte (obrigatório) *</label>
          <textarea id="impReason" rows="3" placeholder="Ex.: Chamado #142 — cliente relatou dúvida no espelho de vendas..."></textarea>
        </div>
        <div class="grid">
          <div class="field col6">
            <label for="impMode">Modo de acesso</label>
            <select id="impMode">
              <option value="read_only" selected>Somente leitura (padrão seguro)</option>
              <option value="write_confirmed">Edição assistida (exige confirmação extra)</option>
            </select>
          </div>
          <div class="field col6">
            <label for="impDuration">Duração limite</label>
            <select id="impDuration">
              <option value="15">15 minutos</option>
              <option value="30" selected>30 minutos</option>
              <option value="60">60 minutos</option>
            </select>
          </div>
        </div>
        <label class="check" style="margin-top:8px"><input type="checkbox" id="impNotifyOwner"><span>Enviar aviso por e-mail ao proprietário da empresa sobre este acesso de suporte</span></label>
        <label class="check hidden" id="impConfirmWriteWrap" style="margin-top:8px;color:#b91c1c"><input type="checkbox" id="impConfirmWrite"><span>Confirmo que preciso de permissão de edição e assumo auditoria reforçada.</span></label>
      `,
      async () => {
        const reason = (document.getElementById('impReason')?.value || '').trim();
        const mode = document.getElementById('impMode')?.value || 'read_only';
        const duration = Number(document.getElementById('impDuration')?.value || 30);
        const notifyOwner = Boolean(document.getElementById('impNotifyOwner')?.checked);
        const confirmWrite = Boolean(document.getElementById('impConfirmWrite')?.checked);
        if (reason.length < 5) throw new Error('Informe um motivo com pelo menos 5 caracteres.');
        if (mode === 'write_confirmed' && !confirmWrite) throw new Error('Marque a confirmação extra para habilitar edição.');

        const res = await callMasterApi({
          action: 'start_impersonation',
          organization_id: orgItem.id,
          target_user_id: targetUser?.user_id || null,
          mode,
          reason,
          duration_minutes: duration,
          notify_owner: notifyOwner,
          confirm_write_risk: confirmWrite
        });

        state.impersonation = {
          id: res.impersonation.id,
          org_id: orgItem.id,
          org_name: orgItem.name,
          user_email: targetUser?.email || null,
          mode: res.impersonation.mode,
          reason: res.impersonation.reason,
          expires_at: res.impersonation.expires_at,
          snapshot: res.snapshot
        };
        renderImpersonationBanner();
        if (state.impersonationTimer) clearInterval(state.impersonationTimer);
        state.impersonationTimer = setInterval(renderImpersonationBanner, 1000);
        B.toast(`Modo "Ver como" ativo para ${orgItem.name}.`);
        setTimeout(openImpersonationSnapshotModal, 120);
      }
    );

    setTimeout(() => {
      document.getElementById('impMode')?.addEventListener('change', (e) => {
        document.getElementById('impConfirmWriteWrap')?.classList.toggle('hidden', e.target.value !== 'write_confirmed');
      });
    }, 40);
  }

  // --------------------------------------------------------------------------
  // 5. GRÁFICOS SVG LEVES (ZERO DEPENDÊNCIAS EXTERNAS)
  // --------------------------------------------------------------------------
  function renderBarSvg(series, valueKey, color, labelFn) {
    if (!series || !series.length) return '<div class="empty">Sem dados no período.</div>';
    const maxVal = Math.max(1, ...series.map((s) => Number(s[valueKey] || 0)));
    const w = 560, h = 160, pad = 22;
    const barW = Math.max(6, Math.floor((w - pad * 2) / series.length) - 4);
    const bars = series.map((s, idx) => {
      const val = Number(s[valueKey] || 0);
      const bh = Math.round(((h - pad * 2) * val) / maxVal);
      const x = pad + idx * ((w - pad * 2) / series.length);
      const y = h - pad - bh;
      const tip = `${s.date}: ${labelFn ? labelFn(val) : val}`;
      return `<rect x="${x.toFixed(1)}" y="${y}" width="${barW}" height="${Math.max(2, bh)}" rx="3" fill="${color}" opacity="${val > 0 ? '0.88' : '0.2'}"><title>${tip}</title></rect>`;
    }).join('');
    const first = series[0]?.date?.slice(5) || '';
    const last = series[series.length - 1]?.date?.slice(5) || '';
    return `
      <div class="master-chart-wrap">
        <svg class="master-chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Gráfico diário">
          <line x1="${pad}" y1="${h - pad}" x2="${w - pad}" y2="${h - pad}" stroke="currentColor" stroke-opacity="0.18"/>
          ${bars}
          <text x="${pad}" y="${h - 5}" font-size="10" fill="currentColor" opacity="0.6">${first}</text>
          <text x="${w - pad}" y="${h - 5}" text-anchor="end" font-size="10" fill="currentColor" opacity="0.6">${last}</text>
        </svg>
      </div>
    `;
  }

  function envBadgeHtml() {
    const isProd = state.mpEnvironment === 'production';
    return `<span class="master-env-badge ${isProd ? 'production' : 'sandbox'}">${isProd ? '🟢 PRODUÇÃO' : '🧪 SANDBOX (TESTE)'}</span>`;
  }

  // --------------------------------------------------------------------------
  // 6. TELA 1: VISÃO GERAL MASTER
  // --------------------------------------------------------------------------
  async function paintOverview() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('masterOverviewView');
    if (!B || !view) return;
    if (!(await ensureMasterMfaVerified())) return;

    view.innerHTML = '<div class="card cardpad"><p>Carregando visão geral da plataforma…</p></div>';
    try {
      const data = await callMasterApi({
        action: 'overview',
        days: state.overviewDays,
        plan_code: state.overviewPlan || null
      });
      state.overviewData = data;
      state.mpEnvironment = data.mp_environment || 'sandbox';
      state.mpConfigured = Boolean(data.mp_configured);

      const k = data.kpis;
      view.innerHTML = `
        <div class="heading">
          <div>
            <div class="eyebrow">Master · Plataforma CalcuLar</div>
            <h1>Visão geral da plataforma</h1>
            <p>Empresas, assinaturas, receita recorrente, acessos e alertas em tempo real.</p>
          </div>
          <div class="actions">
            ${envBadgeHtml()}
            <button type="button" class="btn small" id="btnMasterRefreshOverview">↻ Atualizar</button>
          </div>
        </div>

        <div class="master-filters">
          <div class="field">
            <label for="mOvDays">Período</label>
            <select id="mOvDays">
              <option value="7" ${state.overviewDays === 7 ? 'selected' : ''}>Últimos 7 dias</option>
              <option value="30" ${state.overviewDays === 30 ? 'selected' : ''}>Últimos 30 dias</option>
              <option value="90" ${state.overviewDays === 90 ? 'selected' : ''}>Últimos 90 dias</option>
              <option value="180" ${state.overviewDays === 180 ? 'selected' : ''}>Últimos 180 dias</option>
            </select>
          </div>
          <div class="field">
            <label for="mOvPlan">Filtrar por plano</label>
            <select id="mOvPlan">
              <option value="" ${state.overviewPlan === '' ? 'selected' : ''}>Todos os planos</option>
              <option value="corretor" ${state.overviewPlan === 'corretor' ? 'selected' : ''}>Corretor</option>
              <option value="empresas" ${state.overviewPlan === 'empresas' ? 'selected' : ''}>Imobiliárias / Incorporadoras / Loteadoras</option>
              <option value="master" ${state.overviewPlan === 'master' ? 'selected' : ''}>Master</option>
            </select>
          </div>
        </div>

        <div class="master-kpi-grid">
          <div class="master-kpi-card"><div class="master-kpi-label">Empresas ativas</div><div class="master-kpi-val">${k.active_orgs}</div><div class="master-kpi-sub">Total cadastradas: ${k.total_orgs}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Usuários ativos (${state.overviewDays}d)</div><div class="master-kpi-val">${k.active_users_period}</div><div class="master-kpi-sub">Membros totais: ${k.total_members}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">MRR estimado</div><div class="master-kpi-val">${fmtCents(k.mrr_cents)}</div><div class="master-kpi-sub">Base mensal + anual/12</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Por plano</div><div class="master-kpi-val" style="font-size:15px">Corretor: ${k.by_plan.corretor || 0}<br>Empresas: ${k.by_plan.empresas || 0}<br>Master: ${k.by_plan.master || 0}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Em teste / Atrasadas</div><div class="master-kpi-val">${k.trialing_orgs} / <span style="color:#d97706">${k.overdue_orgs}</span></div><div class="master-kpi-sub">Canceladas: ${k.canceled_orgs}</div></div>
          <div class="master-kpi-card"><div class="master-kpi-label">Novos / Cancelamentos</div><div class="master-kpi-val">+${k.new_signups_period} / -${k.cancelations_period}</div><div class="master-kpi-sub">Nos últimos ${state.overviewDays} dias</div></div>
        </div>

        <div class="grid" style="margin-bottom:18px">
          <div class="card cardpad col6">
            <div class="section-head"><div><h2>Receita paga por dia</h2><p>Faturas confirmadas no período selecionado.</p></div></div>
            ${renderBarSvg(data.daily_series, 'revenue_cents', '#16a34a', (v) => fmtCents(v))}
          </div>
          <div class="card cardpad col6">
            <div class="section-head"><div><h2>Acessos (logins) por dia</h2><p>Entradas bem-sucedidas registradas na plataforma.</p></div></div>
            ${renderBarSvg(data.daily_series, 'logins_ok', '#1468d4', (v) => `${v} login(s)`)}
          </div>
        </div>

        <div class="card cardpad">
          <div class="section-head">
            <div>
              <h2>Central de alertas (${(data.alerts || []).length})</h2>
              <p>Pagamentos falhos, empresas perto do limite, assinaturas a vencer, falhas de webhook e integrações.</p>
            </div>
          </div>
          <div style="display:grid;gap:8px">
            ${(data.alerts || []).length ? data.alerts.map((a) => `
              <div class="master-alert-item ${B.esc(a.severity)}">
                <div>
                  <strong>${B.esc(a.title)}</strong>
                  <div style="color:var(--ds-muted);margin-top:2px">${B.esc(a.detail)}</div>
                </div>
                <span class="tag ${a.severity === 'danger' ? 'red' : a.severity === 'warn' ? 'amber' : 'blue'}">${B.esc(a.category)}</span>
              </div>
            `).join('') : '<div class="empty">Nenhum alerta pendente no momento.</div>'}
          </div>
        </div>
      `;

      document.getElementById('btnMasterRefreshOverview')?.addEventListener('click', paintOverview);
      document.getElementById('mOvDays')?.addEventListener('change', (e) => { state.overviewDays = Number(e.target.value); paintOverview(); });
      document.getElementById('mOvPlan')?.addEventListener('change', (e) => { state.overviewPlan = e.target.value; paintOverview(); });
    } catch (err) {
      view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
    }
  }

  // --------------------------------------------------------------------------
  // 7. TELA 2: EMPRESAS E ASSINATURAS
  // --------------------------------------------------------------------------
  async function paintOrganizations() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('masterOrgsView');
    if (!B || !view) return;
    if (!(await ensureMasterMfaVerified())) return;

    view.innerHTML = '<div class="card cardpad"><p>Carregando empresas e assinaturas…</p></div>';
    try {
      const data = await callMasterApi({ action: 'list_organizations' });
      state.mpEnvironment = data.mp_environment || state.mpEnvironment;
      state.orgsData = data.items || [];
      renderOrganizationsTable();
    } catch (err) {
      view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
    }
  }

  function renderOrganizationsTable() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('masterOrgsView');
    if (!B || !view) return;
    const f = state.orgsFilters;
    const filtered = state.orgsData.filter((o) => {
      if (f.q && !`${o.name} ${o.slug} ${o.cnpj || ''}`.toLowerCase().includes(f.q.toLowerCase())) return false;
      if (f.plan && o.plan_code !== f.plan) return false;
      if (f.status && o.status !== f.status) return false;
      if (f.days) {
        const cut = Date.now() - Number(f.days) * 86400000;
        if (!o.created_at || new Date(o.created_at).getTime() < cut) return false;
      }
      return true;
    });

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Master · Clientes e Assinaturas</div>
          <h1>Empresas e assinaturas</h1>
          <p>Gerencie planos, limites excepcionais, cortesias, suspensões, cobranças Mercado Pago e suporte "Ver como".</p>
        </div>
        <div class="actions">
          ${envBadgeHtml()}
          <button type="button" class="btn small" id="btnReloadMasterOrgs">↻ Atualizar</button>
        </div>
      </div>

      <div class="master-filters">
        <div class="field"><label for="mOrgSearch">Buscar empresa / CNPJ</label><input id="mOrgSearch" type="search" value="${B.esc(f.q)}" placeholder="Nome, slug ou CNPJ…"></div>
        <div class="field"><label for="mOrgPlan">Plano</label><select id="mOrgPlan">
          <option value="">Todos</option>
          <option value="corretor" ${f.plan === 'corretor' ? 'selected' : ''}>Corretor</option>
          <option value="empresas" ${f.plan === 'empresas' ? 'selected' : ''}>Empresas</option>
          <option value="master" ${f.plan === 'master' ? 'selected' : ''}>Master</option>
        </select></div>
        <div class="field"><label for="mOrgStatus">Situação</label><select id="mOrgStatus">
          <option value="">Todas</option>
          <option value="active" ${f.status === 'active' ? 'selected' : ''}>Ativa</option>
          <option value="trialing" ${f.status === 'trialing' ? 'selected' : ''}>Em teste</option>
          <option value="past_due" ${f.status === 'past_due' ? 'selected' : ''}>Atrasada</option>
          <option value="read_only" ${f.status === 'read_only' ? 'selected' : ''}>Somente leitura</option>
          <option value="restricted" ${f.status === 'restricted' ? 'selected' : ''}>Bloqueada</option>
          <option value="canceled" ${f.status === 'canceled' ? 'selected' : ''}>Cancelada</option>
        </select></div>
        <div class="field"><label for="mOrgDays">Cadastro</label><select id="mOrgDays">
          <option value="">Qualquer data</option>
          <option value="7" ${f.days === '7' ? 'selected' : ''}>Últimos 7 dias</option>
          <option value="30" ${f.days === '30' ? 'selected' : ''}>Últimos 30 dias</option>
          <option value="90" ${f.days === '90' ? 'selected' : ''}>Últimos 90 dias</option>
        </select></div>
      </div>

      <div class="card cardpad">
        <div class="tablewrap">
          <table class="table">
            <thead>
              <tr><th>Empresa</th><th>Plano / Ciclo</th><th>Situação</th><th>Pagamento</th><th>Renovação</th><th>Valor</th><th>Uso (Usuários / Unid.)</th><th>Ações</th></tr>
            </thead>
            <tbody>
              ${filtered.length ? filtered.map((o) => {
                const sm = STATUS_META[o.status] || { label: o.status, cls: 'gray' };
                const maxU = o.limits?.unlimited ? '∞' : (o.limits?.max_users ?? '—');
                return `
                  <tr>
                    <td><b>${B.esc(o.name)}</b><div class="mini">${B.esc(o.cnpj || o.slug || '')}</div></td>
                    <td><b>${B.esc(o.plan_code)}</b> · ${o.billing_cycle === 'annual' ? 'Anual' : 'Mensal'}</td>
                    <td><span class="tag ${sm.cls}">${B.esc(sm.label)}</span></td>
                    <td>${B.esc(o.payment_method || '—')} <span class="mini">(${B.esc(o.provider || 'mp')})</span></td>
                    <td>${fmtDate(o.current_period_end)}</td>
                    <td class="ds-tabular">${fmtCents(o.price_cents)}</td>
                    <td class="ds-tabular">${o.usage?.users || 0} / ${maxU} usr · ${o.usage?.units || 0} unid.</td>
                    <td>
                      <div style="display:flex;gap:6px;flex-wrap:wrap">
                        <button type="button" class="btn small primary" data-open-org="${B.esc(o.id)}">Detalhes</button>
                        <button type="button" class="btn small" data-imp-org="${B.esc(o.id)}">👁 Ver como</button>
                      </div>
                    </td>
                  </tr>
                `;
              }).join('') : '<tr><td colspan="8" class="empty">Nenhuma empresa encontrada com os filtros aplicados.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;

    document.getElementById('btnReloadMasterOrgs')?.addEventListener('click', paintOrganizations);
    document.getElementById('mOrgSearch')?.addEventListener('input', (e) => { state.orgsFilters.q = e.target.value; renderOrganizationsTable(); });
    document.getElementById('mOrgPlan')?.addEventListener('change', (e) => { state.orgsFilters.plan = e.target.value; renderOrganizationsTable(); });
    document.getElementById('mOrgStatus')?.addEventListener('change', (e) => { state.orgsFilters.status = e.target.value; renderOrganizationsTable(); });
    document.getElementById('mOrgDays')?.addEventListener('change', (e) => { state.orgsFilters.days = e.target.value; renderOrganizationsTable(); });

    view.querySelectorAll('[data-open-org]').forEach((b) => {
      b.onclick = () => openOrganizationDetailModal(b.dataset.openOrg);
    });
    view.querySelectorAll('[data-imp-org]').forEach((b) => {
      const item = state.orgsData.find((x) => x.id === b.dataset.impOrg);
      if (item) b.onclick = () => openStartImpersonationModal(item);
    });
  }

  async function openOrganizationDetailModal(orgId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    try {
      const det = await callMasterApi({ action: 'get_organization_detail', organization_id: orgId });
      const o = det.organization;
      const sub = det.subscription || {};
      const item = state.orgsData.find((x) => x.id === orgId) || o;

      B.openModal(
        `Empresa · ${o.name}`,
        `Plano ${sub.plan_code || '—'} · Status ${sub.status || '—'} · Ambiente ${(sub.mp_environment || state.mpEnvironment).toUpperCase()}`,
        `
          <div class="master-action-grid">
            <button type="button" class="btn small primary" data-org-op="change_plan">Mudar plano</button>
            <button type="button" class="btn small" data-org-op="grant_courtesy">Conceder cortesia</button>
            <button type="button" class="btn small" data-org-op="grant_trial">Estender teste</button>
            <button type="button" class="btn small" data-org-op="set_custom_limits">Limites excepcionais</button>
            <button type="button" class="btn small" data-org-op="resend_charge">Reenviar cobrança</button>
            <button type="button" class="btn small" data-org-op="check_mp_status">Ver status MP</button>
            ${sub.suspended_at
              ? '<button type="button" class="btn small" data-org-op="reactivate">Reativar empresa</button>'
              : '<button type="button" class="btn small danger" data-org-op="suspend">Suspender empresa</button>'}
            <button type="button" class="btn small danger" data-org-op="cancel_subscription">Cancelar assinatura</button>
            <button type="button" class="btn small danger" id="btnDetDeleteOrg">🗑 Excluir empresa</button>
            <button type="button" class="btn small" id="btnDetImp">👁 Ver como empresa</button>
          </div>

          <div class="master-detail-section">
            <h3>Dados cadastrais e fiscais (NFS-e)</h3>
            <div style="font-size:12.5px;display:grid;gap:4px">
              <div><b>Razão social:</b> ${B.esc(det.billing_profile?.legal_name || o.legal_name || o.name)} · <b>CPF/CNPJ:</b> ${B.esc(det.billing_profile?.tax_id || o.cnpj || 'Não informado')}</div>
              <div><b>E-mail financeiro:</b> ${B.esc(det.billing_profile?.billing_email || sub.mp_payer_email || '—')} · <b>ID MP Preapproval:</b> <code>${B.esc(sub.mp_preapproval_id || '—')}</code></div>
            </div>
          </div>

          <div class="master-detail-section">
            <h3>Usuários (${(det.users || []).length}) — senhas nunca são exibidas</h3>
            <div class="tablewrap"><table class="table">
              <thead><tr><th>Nome</th><th>E-mail</th><th>Papel</th><th>Último acesso</th><th>Suporte</th></tr></thead>
              <tbody>
                ${(det.users || []).map((u) => `
                  <tr>
                    <td>${B.esc(u.full_name)}</td>
                    <td>${B.esc(u.email)}</td>
                    <td><span class="tag">${B.esc(u.role)}</span></td>
                    <td>${fmtDateTime(u.last_access_at)}</td>
                    <td><button type="button" class="btn small" data-reset-user="${B.esc(u.email)}" data-reset-uid="${B.esc(u.user_id)}">Enviar redefinição de senha</button></td>
                  </tr>
                `).join('') || '<tr><td colspan="5" class="empty">Nenhum usuário vinculado.</td></tr>'}
              </tbody>
            </table></div>
          </div>

          <div class="master-detail-section">
            <h3>Histórico de pagamentos e NFs (${(det.invoices || []).length})</h3>
            <div class="tablewrap"><table class="table">
              <thead><tr><th>Vencimento</th><th>Forma</th><th>Valor</th><th>Situação</th><th>NF</th></tr></thead>
              <tbody>
                ${(det.invoices || []).map((inv) => `
                  <tr>
                    <td>${fmtDate(inv.due_date)}</td>
                    <td>${B.esc(inv.payment_method)}</td>
                    <td class="ds-tabular">${fmtCents(inv.amount_cents)}</td>
                    <td><span class="tag ${inv.status === 'paid' ? '' : 'amber'}">${B.esc(inv.status)}</span></td>
                    <td>${B.esc(inv.nf_number || inv.nf_status || 'pending')}</td>
                  </tr>
                `).join('') || '<tr><td colspan="5" class="empty">Nenhuma fatura registrada.</td></tr>'}
              </tbody>
            </table></div>
          </div>

          <div class="master-detail-section">
            <h3>Histórico de mudanças de plano e linha do tempo</h3>
            <div style="display:grid;gap:6px;font-size:12px">
              ${(det.plan_changes || []).map((c) => `<div>• <b>${fmtDateTime(c.created_at)}</b> — ${B.esc(c.change_type)} (${B.esc(c.from_plan_code || '—')} → ${B.esc(c.to_plan_code || '—')}): ${B.esc(c.reason || '')}</div>`).join('') || '<div class="mini">Sem alterações de plano ainda.</div>'}
              ${(det.audit_timeline || []).slice(0, 8).map((a) => `<div>• <b>${fmtDateTime(a.created_at)}</b> — [Auditoria] ${B.esc(a.action)} por ${B.esc(a.admin_email || '')}: ${B.esc(a.reason || '')}</div>`).join('')}
            </div>
          </div>
        `,
        async () => {},
        { wide: true }
      );

      setTimeout(() => {
        document.getElementById('btnDetImp')?.addEventListener('click', () => openStartImpersonationModal(item));
        document.getElementById('btnDetDeleteOrg')?.addEventListener('click', () => openDeleteOrganizationModal(o, sub));

        document.querySelectorAll('[data-reset-user]').forEach((btn) => {
          btn.onclick = async () => {
            const targetEmail = btn.dataset.resetUser;
            const reason = prompt(`Motivo para enviar link de redefinição de senha para ${targetEmail}:`, 'Suporte ao usuário (esquecimento de senha)');
            if (!reason || reason.trim().length < 3) return;
            const r = await callMasterApi({
              action: 'org_action', organization_id: orgId, op: 'send_password_reset',
              target_email: targetEmail, target_user_id: btn.dataset.resetUid, reason
            });
            B.toast(r.message || 'Link de redefinição enviado!');
          };
        });

        document.querySelectorAll('[data-org-op]').forEach((btn) => {
          btn.onclick = () => runMasterOrgActionPrompt(orgId, o.name, btn.dataset.orgOp, sub);
        });
      }, 40);
    } catch (err) {
      B.toast(err.message);
    }
  }

  async function runMasterOrgActionPrompt(orgId, orgName, op, sub) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    let extra = {};
    if (op === 'change_plan') {
      const p = prompt(`Novo plano para ${orgName} (corretor, empresas ou master):`, sub.plan_code || 'empresas');
      if (!p || !['corretor', 'empresas', 'master'].includes(p.trim())) return B.toast('Plano inválido.');
      const cyc = prompt('Ciclo (monthly ou annual):', sub.billing_cycle || 'monthly');
      extra = { plan_code: p.trim(), billing_cycle: cyc === 'annual' ? 'annual' : 'monthly' };
    } else if (op === 'grant_courtesy' || op === 'grant_trial') {
      const days = Number(prompt(`Quantos dias conceder para ${orgName}?`, '15'));
      if (!Number.isFinite(days) || days < 1) return;
      extra = { days };
    } else if (op === 'set_custom_limits') {
      const maxUsers = prompt('Novo limite excepcional de usuários (vazio = manter padrão do plano):', '');
      const maxUnits = prompt('Novo limite excepcional de unidades (vazio = manter padrão):', '');
      const override = {};
      if (maxUsers && maxUsers.trim() !== '') override.max_users = Number(maxUsers);
      if (maxUnits && maxUnits.trim() !== '') override.max_units = Number(maxUnits);
      extra = { custom_limits_override: override };
    }

    const reason = prompt(`Confirmação auditada (${op} em ${orgName}) — informe o motivo obrigatório:`, '');
    if (!reason || reason.trim().length < 3) return B.toast('Ação cancelada: motivo obrigatório.');

    try {
      const res = await callMasterApi({ action: 'org_action', organization_id: orgId, op, reason: reason.trim(), ...extra });
      if (op === 'check_mp_status') {
        alert(`Status no Mercado Pago (${(res.mp_environment || 'sandbox').toUpperCase()}):\n${JSON.stringify(res.mercadopago || res.message, null, 2)}`);
      } else {
        B.toast(res.message || 'Ação concluída e auditada!');
        await paintOrganizations();
      }
    } catch (err) {
      B.toast(err.message);
    }
  }

  // --------------------------------------------------------------------------
  // 8. TELA 3: REGISTRO DE ACESSOS (LOGINS) POR PLANO + EXPORTAÇÃO CSV / PDF
  // --------------------------------------------------------------------------
  async function paintAccessLogs() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('masterAccessView');
    if (!B || !view) return;
    if (!(await ensureMasterMfaVerified())) return;

    view.innerHTML = '<div class="card cardpad"><p>Carregando registros de acesso…</p></div>';
    try {
      const f = state.accessFilters;
      const data = await callMasterApi({
        action: 'list_access_logs',
        days: f.days,
        plan_code: f.plan || null,
        organization_id: f.orgId || null,
        email_search: f.email || null,
        result: f.result || null,
        device_type: f.device || null,
        inactive_days: f.inactiveDays
      });
      state.accessData = data;

      view.innerHTML = `
        <div class="heading">
          <div>
            <div class="eyebrow">Master · Segurança e LGPD</div>
            <h1>Registro de acessos (logins) por plano</h1>
            <p>Captura via Supabase Auth sem nunca tocar em senhas · Retenção LGPD automática: <b>${data.retention_days || 180} dias (6 meses)</b>.</p>
          </div>
          <div class="actions">
            ${envBadgeHtml()}
            <button type="button" class="btn small" id="btnExportAccessCsv">⬇ Exportar CSV</button>
            <button type="button" class="btn small" id="btnExportAccessPdf">🖨 Exportar PDF</button>
            <button type="button" class="btn small danger" id="btnLgpdAnon">LGPD: Anonimizar titular</button>
          </div>
        </div>

        <div class="master-filters">
          <div class="field"><label for="mAccPlan">Plano</label><select id="mAccPlan">
            <option value="">Todos</option>
            <option value="corretor" ${f.plan === 'corretor' ? 'selected' : ''}>Corretor</option>
            <option value="empresas" ${f.plan === 'empresas' ? 'selected' : ''}>Empresas</option>
            <option value="master" ${f.plan === 'master' ? 'selected' : ''}>Master</option>
          </select></div>
          <div class="field"><label for="mAccEmail">Usuário / E-mail</label><input id="mAccEmail" value="${B.esc(f.email)}" placeholder="Filtrar e-mail…"></div>
          <div class="field"><label for="mAccDays">Período</label><select id="mAccDays">
            <option value="7" ${f.days === 7 ? 'selected' : ''}>7 dias</option>
            <option value="30" ${f.days === 30 ? 'selected' : ''}>30 dias</option>
            <option value="90" ${f.days === 90 ? 'selected' : ''}>90 dias</option>
            <option value="180" ${f.days === 180 ? 'selected' : ''}>180 dias</option>
          </select></div>
          <div class="field"><label for="mAccRes">Resultado</label><select id="mAccRes">
            <option value="">Todos</option>
            <option value="success" ${f.result === 'success' ? 'selected' : ''}>Sucesso</option>
            <option value="failure" ${f.result === 'failure' ? 'selected' : ''}>Falha</option>
          </select></div>
          <div class="field"><label for="mAccDev">Dispositivo</label><select id="mAccDev">
            <option value="">Todos</option>
            <option value="desktop" ${f.device === 'desktop' ? 'selected' : ''}>Desktop</option>
            <option value="mobile" ${f.device === 'mobile' ? 'selected' : ''}>Celular</option>
            <option value="tablet" ${f.device === 'tablet' ? 'selected' : ''}>Tablet</option>
          </select></div>
          <div class="field"><label for="mAccInact">Inativos há (dias)</label><input id="mAccInact" type="number" min="1" max="365" value="${f.inactiveDays}"></div>
          <button type="button" class="btn primary small" id="btnApplyAccessFilters">Aplicar</button>
        </div>

        <!-- Resumo por plano + Alertas suspeitos -->
        <div class="grid" style="margin-bottom:18px">
          <div class="card cardpad col6">
            <div class="section-head"><div><h2>Resumo por plano</h2><p>Acessos/dia, usuários únicos e horário de pico (UTC).</p></div></div>
            <div class="tablewrap"><table class="table">
              <thead><tr><th>Plano</th><th>Acessos</th><th>Média/dia</th><th>Únicos</th><th>Falhas</th><th>Pico</th></tr></thead>
              <tbody>
                ${(data.summary_by_plan || []).map((s) => `
                  <tr>
                    <td><b>${B.esc(s.plan_code)}</b></td>
                    <td class="ds-tabular">${s.logins_total}</td>
                    <td class="ds-tabular">${s.logins_per_day}</td>
                    <td class="ds-tabular">${s.unique_users}</td>
                    <td class="ds-tabular">${s.failures}</td>
                    <td>${B.esc(s.peak_hour_utc)}</td>
                  </tr>
                `).join('') || '<tr><td colspan="6" class="empty">Sem registros no período.</td></tr>'}
              </tbody>
            </table></div>
          </div>

          <div class="card cardpad col6">
            <div class="section-head"><div><h2>Alertas de comportamento suspeito (${(data.suspicious_alerts || []).length})</h2><p>Falhas repetidas, locais distantes em pouco tempo e excesso de usuários.</p></div></div>
            <div style="display:grid;gap:8px;max-height:220px;overflow:auto">
              ${(data.suspicious_alerts || []).map((al) => `
                <div class="master-alert-item danger">
                  <div>
                    <b>${B.esc(al.email || 'Desconhecido')}</b> (${B.esc(al.organization_name || '—')})
                    <div class="mini">${fmtDateTime(al.occurred_at)} · ${B.esc(al.approx_location || '—')} · IP ${B.esc(al.ip_address || '—')}</div>
                  </div>
                  <span class="tag red">${(al.suspicious_flags || []).map((fl) => B.esc(FLAG_LABELS[fl] || fl)).join(', ')}</span>
                </div>
              `).join('') || '<div class="empty">Nenhum comportamento suspeito detectado no período.</div>'}
            </div>
          </div>
        </div>

        <!-- Tabela completa de logins -->
        <div class="card cardpad" style="margin-bottom:18px">
          <div class="section-head"><div><h2>Histórico de logins (${(data.logs || []).length})</h2><p>Ordenado do mais recente para o mais antigo.</p></div></div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Data / Hora</th><th>E-mail</th><th>Empresa</th><th>Plano</th><th>Resultado</th><th>Dispositivo / Navegador</th><th>Local aproximado</th><th>IP</th></tr></thead>
            <tbody>
              ${(data.logs || []).map((l) => `
                <tr>
                  <td class="ds-tabular">${fmtDateTime(l.occurred_at)}</td>
                  <td>${B.esc(l.email || '—')}</td>
                  <td>${B.esc(l.organization_name || '—')}</td>
                  <td><span class="tag blue">${B.esc(l.plan_code_snapshot || '—')}</span></td>
                  <td><span class="tag ${l.result === 'success' ? '' : 'red'}">${l.result === 'success' ? 'Sucesso' : 'Falha'}</span></td>
                  <td>${B.esc(l.device_type || '—')} · ${B.esc(l.browser || '—')} / ${B.esc(l.os || '—')}</td>
                  <td>${B.esc(l.approx_location || '—')}</td>
                  <td class="ds-tabular">${B.esc(l.ip_address || '—')}</td>
                </tr>
              `).join('') || '<tr><td colspan="8" class="empty">Nenhum login encontrado.</td></tr>'}
            </tbody>
          </table></div>
        </div>

        <!-- Usuários inativos -->
        <div class="card cardpad">
          <div class="section-head"><div><h2>Usuários inativos há ${f.inactiveDays}+ dias (${(data.inactive_users || []).length})</h2><p>Contas sem login bem-sucedido recente.</p></div></div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>E-mail</th><th>Empresa</th><th>Papel</th><th>Último acesso</th></tr></thead>
            <tbody>
              ${(data.inactive_users || []).map((u) => `
                <tr><td>${B.esc(u.email || '—')}</td><td>${B.esc(u.organization_name || '—')}</td><td>${B.esc(u.role)}</td><td>${fmtDateTime(u.last_access_at)}</td></tr>
              `).join('') || '<tr><td colspan="4" class="empty">Todos os usuários estiveram ativos no período.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;

      document.getElementById('btnApplyAccessFilters')?.addEventListener('click', () => {
        state.accessFilters = {
          plan: document.getElementById('mAccPlan').value,
          orgId: '',
          email: document.getElementById('mAccEmail').value.trim(),
          days: Number(document.getElementById('mAccDays').value || 30),
          result: document.getElementById('mAccRes').value,
          device: document.getElementById('mAccDev').value,
          inactiveDays: Math.max(1, Number(document.getElementById('mAccInact').value || 15))
        };
        paintAccessLogs();
      });

      document.getElementById('btnExportAccessCsv')?.addEventListener('click', () => exportAccessCsv(data.logs || []));
      document.getElementById('btnExportAccessPdf')?.addEventListener('click', () => exportAccessPdf(data.logs || []));
      document.getElementById('btnLgpdAnon')?.addEventListener('click', async () => {
        const email = prompt('LGPD — Informe o e-mail do titular para anonimizar os registros de acesso:');
        if (!email || !email.includes('@')) return;
        const reason = prompt('Motivo / protocolo da solicitação do titular:', 'Solicitação do titular (LGPD Art. 18)');
        if (!reason) return;
        const res = await callMasterApi({ action: 'anonymize_user_logs', email: email.trim(), reason });
        B.toast(`Anonimizados ${res.anonymized_count || 0} registro(s) com sucesso (auditado).`);
        paintAccessLogs();
      });
    } catch (err) {
      view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
    }
  }

  function buildAccessCsvString(logs) {
    const header = ['data_hora', 'email', 'empresa', 'plano', 'resultado', 'dispositivo', 'navegador', 'so', 'local_aproximado', 'ip', 'alertas'];
    const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = logs.map((l) => [
      l.occurred_at, l.email, l.organization_name, l.plan_code_snapshot, l.result,
      l.device_type, l.browser, l.os, l.approx_location, l.ip_address, (l.suspicious_flags || []).join('|')
    ].map(escCsv).join(','));
    return [header.join(','), ...rows].join('\n');
  }

  function exportAccessCsv(logs) {
    const csv = '\uFEFF' + buildAccessCsvString(logs);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `calcular-acessos-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  function exportAccessPdf(logs) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const w = window.open('', '_blank', 'width=980,height=720');
    if (!w) { B?.toast('Permita pop-ups para gerar o PDF.'); return; }
    w.document.write(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Relatório de Acessos — CalcuLar Master</title>
      <style>body{font:12px/1.45 system-ui,sans-serif;color:#0f172a;padding:24px}h1{font-size:18px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:14px}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left}th{background:#f1f5f9}</style>
      </head><body><h1>CalcuLar Master — Relatório de Acessos (Logins)</h1>
      <div>Gerado em ${new Date().toLocaleString('pt-BR')} · Total: ${logs.length} registros · Retenção LGPD: 180 dias · Sem senhas</div>
      <table><thead><tr><th>Data/Hora</th><th>E-mail</th><th>Empresa</th><th>Plano</th><th>Resultado</th><th>Dispositivo</th><th>Local</th><th>IP</th></tr></thead><tbody>
      ${logs.map((l) => `<tr><td>${fmtDateTime(l.occurred_at)}</td><td>${B.esc(l.email || '')}</td><td>${B.esc(l.organization_name || '')}</td><td>${B.esc(l.plan_code_snapshot || '')}</td><td>${B.esc(l.result)}</td><td>${B.esc(l.device_type || '')} ${B.esc(l.browser || '')}</td><td>${B.esc(l.approx_location || '')}</td><td>${B.esc(l.ip_address || '')}</td></tr>`).join('')}
      </tbody></table><script>window.onload=function(){window.print();}</script></body></html>`);
    w.document.close();
  }

  // --------------------------------------------------------------------------
  // 9. TELA 4: PLANOS, MERCADO PAGO, CONCILIAÇÃO, E-MAILS, AUDITORIA E SEGURANÇA
  // --------------------------------------------------------------------------
  async function paintBillingOps() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('masterBillingView');
    if (!B || !view) return;
    if (!(await ensureMasterMfaVerified())) return;

    view.innerHTML = '<div class="card cardpad"><p>Carregando operações de cobrança e auditoria…</p></div>';
    try {
      const data = await callMasterApi({ action: 'list_billing_ops' });
      state.billingOpsData = data;
      state.mpEnvironment = data.mp_environment || state.mpEnvironment;
      state.mpConfigured = Boolean(data.mp_configured);
      renderBillingOpsTabs();
    } catch (err) {
      view.innerHTML = `<div class="card cardpad"><div class="error">${B.esc(err.message)}</div></div>`;
    }
  }

  function renderBillingOpsTabs() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('masterBillingView');
    const data = state.billingOpsData;
    if (!B || !view || !data) return;
    const t = state.billingOpsTab;

    let bodyHtml = '';
    if (t === 'plans') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head"><div><h2>Planos parametrizados no banco (somente Super Admin edita)</h2><p>Nenhum preço ou limite fica fixo em código. Limites são aplicados no servidor (RLS + triggers).</p></div></div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Código</th><th>Nome</th><th>Mensal</th><th>Anual</th><th>Teste</th><th>Contratação</th><th>Limites</th><th>Ação</th></tr></thead>
            <tbody>
              ${(data.plans || []).map((p) => {
                const l = p.limits_json || {};
                const limTxt = l.unlimited ? 'Ilimitado' : `Usr: ${l.max_users ?? '∞'} · Emp: ${l.max_developments ?? '∞'} · Unid: ${l.max_units ?? '∞'} · WA: ${l.max_whatsapp_numbers ?? '∞'}`;
                return `
                  <tr>
                    <td><code>${B.esc(p.code)}</code></td>
                    <td><b>${B.esc(p.name)}</b></td>
                    <td class="ds-tabular">${fmtCents(p.monthly_price_cents)}</td>
                    <td class="ds-tabular">${fmtCents(p.annual_price_cents)}</td>
                    <td>${p.trial_days}d</td>
                    <td>${p.contact_only ? 'Sob consulta' : 'Online (MP)'}</td>
                    <td class="mini">${B.esc(limTxt)}</td>
                    <td><button type="button" class="btn small primary" data-master-edit-plan="${B.esc(p.id)}">Editar plano</button></td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'webhooks') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head"><div><h2>Eventos e Webhooks do Mercado Pago</h2><p>Assinatura HMAC-SHA256 validada, processamento idempotente e sem dados de cartão.</p></div></div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Recebido em</th><th>Ambiente</th><th>Evento</th><th>Recurso</th><th>Assinatura</th><th>Status</th><th>Erro</th></tr></thead>
            <tbody>
              ${(data.webhook_events || []).map((w) => `
                <tr>
                  <td>${fmtDateTime(w.received_at)}</td>
                  <td><span class="tag ${w.mp_environment === 'production' ? '' : 'amber'}">${B.esc(w.mp_environment || 'sandbox')}</span></td>
                  <td><b>${B.esc(w.event_type)}</b><div class="mini">${B.esc(w.event_id)}</div></td>
                  <td><code>${B.esc(w.resource_id || '—')}</code></td>
                  <td><span class="tag ${w.signature_valid ? '' : 'red'}">${w.signature_valid ? 'Válida' : 'Inválida'}</span></td>
                  <td><span class="tag ${w.status === 'processed' ? '' : w.status === 'failed' ? 'red' : 'amber'}">${B.esc(w.status)}</span></td>
                  <td class="mini">${B.esc(w.error_message || '—')}</td>
                </tr>
              `).join('') || '<tr><td colspan="7" class="empty">Nenhum evento de webhook registrado.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'reconciliation') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head">
            <div><h2>Conciliação diária (Mercado Pago vs. CalcuLar)</h2><p>Detecta webhooks perdidos, sincroniza assinaturas, aplica inadimplência (3d leitura / 7d bloqueio) e executa retenção LGPD (180d).</p></div>
            <button type="button" class="btn primary small" id="btnRunReconNow">▶ Executar conciliação agora</button>
          </div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Execução</th><th>Ambiente</th><th>Status</th><th>Assinaturas</th><th>Pagamentos</th><th>Divergências</th><th>Corrigidas</th></tr></thead>
            <tbody>
              ${(data.reconciliation_runs || []).map((r) => `
                <tr>
                  <td>${fmtDateTime(r.started_at)}</td>
                  <td>${B.esc(r.mp_environment)}</td>
                  <td><span class="tag ${r.status === 'completed' ? '' : 'amber'}">${B.esc(r.status)}</span></td>
                  <td>${r.checked_subscriptions}</td>
                  <td>${r.checked_payments}</td>
                  <td>${r.divergences_found}</td>
                  <td>${r.auto_fixed_count}</td>
                </tr>
              `).join('') || '<tr><td colspan="7" class="empty">Nenhuma execução registrada.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'emails') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head"><div><h2>Fila e histórico de e-mails automáticos</h2><p>Alertas de login master, pagamento aprovado/falho, vencimento, cancelamento e notificações "Ver como".</p></div></div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Data</th><th>Destinatário</th><th>Template</th><th>Assunto</th><th>Status</th></tr></thead>
            <tbody>
              ${(data.email_outbox || []).map((e) => `
                <tr>
                  <td>${fmtDateTime(e.created_at)}</td>
                  <td>${B.esc(e.recipient_email)}</td>
                  <td><code>${B.esc(e.template_key)}</code></td>
                  <td><b>${B.esc(e.subject)}</b><div class="mini">${B.esc(e.body_preview || '')}</div></td>
                  <td><span class="tag ${e.status === 'sent' ? '' : e.status === 'failed' ? 'red' : 'amber'}">${B.esc(e.status)}</span></td>
                </tr>
              `).join('') || '<tr><td colspan="5" class="empty">Nenhum e-mail registrado ainda.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'audit') {
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head"><div><h2>Trilha de auditoria imutável</h2><p>Bloqueada contra edição e exclusão no PostgreSQL (trigger imutável). Registra toda ação do super administrador.</p></div></div>
          <div class="tablewrap"><table class="table">
            <thead><tr><th>Quando</th><th>Administrador</th><th>Ação</th><th>Entidade</th><th>Motivo</th></tr></thead>
            <tbody>
              ${(data.audit_logs || []).map((a) => `
                <tr>
                  <td>${fmtDateTime(a.created_at)}</td>
                  <td>${B.esc(a.admin_email || '—')}</td>
                  <td><code>${B.esc(a.action)}</code></td>
                  <td>${B.esc(a.entity_type)}</td>
                  <td>${B.esc(a.reason || '—')}</td>
                </tr>
              `).join('') || '<tr><td colspan="5" class="empty">Sem registros de auditoria.</td></tr>'}
            </tbody>
          </table></div>
        </div>
      `;
    } else if (t === 'security') {
      const ipsStr = (state.adminStatus.allowed_ips || []).join(', ');
      bodyHtml = `
        <div class="card cardpad">
          <div class="section-head"><div><h2>Segurança do Super Administrador & LGPD</h2><p>2FA obrigatório (aal2), alerta de login por e-mail, restrição opcional por IP e retenção de 180 dias.</p></div></div>
          <div style="display:grid;gap:12px;max-width:620px">
            <div><b>Status 2FA (TOTP):</b> <span class="tag">Verificado (aal2)</span></div>
            <div><b>Credenciais Mercado Pago (${state.mpEnvironment.toUpperCase()}):</b> <span class="tag ${state.mpConfigured ? '' : 'amber'}">${state.mpConfigured ? 'Configuradas no servidor' : 'Aguardando secrets no Supabase'}</span></div>
            <label class="check"><input type="checkbox" id="secNotifyLogin" ${state.adminStatus.notify_on_login !== false ? 'checked' : ''}><span>Enviar alerta por e-mail a cada novo login de super administrador</span></label>
            <div class="field">
              <label for="secAllowedIps">Restrição opcional por IP (separados por vírgula; deixe vazio para liberar qualquer IP)</label>
              <input id="secAllowedIps" value="${B.esc(ipsStr)}" placeholder="Ex.: 177.20.14.88, 189.40.22.0/24">
            </div>
            <div><button type="button" class="btn primary small" id="btnSaveMasterSec">Salvar segurança Master</button></div>
          </div>
        </div>
      `;
    }

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Master · Operação e Governança</div>
          <h1>Planos, Mercado Pago e Auditoria</h1>
          <p>Parametrização exclusiva de planos, monitoramento do Mercado Pago, conciliação diária e trilha imutável.</p>
        </div>
        <div class="actions">
          ${envBadgeHtml()}
          <button type="button" class="btn small" id="btnReloadBillingOps">↻ Atualizar</button>
        </div>
      </div>

      <div class="master-tabs">
        <button type="button" class="${t === 'plans' ? 'active' : ''}" data-bops-tab="plans">Planos e Limites</button>
        <button type="button" class="${t === 'webhooks' ? 'active' : ''}" data-bops-tab="webhooks">Eventos MP / Webhooks</button>
        <button type="button" class="${t === 'reconciliation' ? 'active' : ''}" data-bops-tab="reconciliation">Conciliação Diária</button>
        <button type="button" class="${t === 'emails' ? 'active' : ''}" data-bops-tab="emails">E-mails Automáticos</button>
        <button type="button" class="${t === 'audit' ? 'active' : ''}" data-bops-tab="audit">Auditoria Imutável</button>
        <button type="button" class="${t === 'security' ? 'active' : ''}" data-bops-tab="security">Segurança & 2FA</button>
      </div>

      ${bodyHtml}
    `;

    document.getElementById('btnReloadBillingOps')?.addEventListener('click', paintBillingOps);
    view.querySelectorAll('[data-bops-tab]').forEach((b) => {
      b.onclick = () => { state.billingOpsTab = b.dataset.bopsTab; renderBillingOpsTabs(); };
    });

    view.querySelectorAll('[data-master-edit-plan]').forEach((b) => {
      const plan = (data.plans || []).find((x) => x.id === b.dataset.masterEditPlan);
      if (plan) b.onclick = () => openMasterEditPlanModal(plan);
    });

    document.getElementById('btnRunReconNow')?.addEventListener('click', async () => {
      try {
        const res = B.isAdminSession()
          ? await callMasterApi({ action: 'run_reconciliation' })
          : await B.callEdgeFunction('billing-reconciliation', {});
        B.toast(`Conciliação concluída: ${res.checked_subscriptions} assinatura(s), ${res.divergences_found} divergência(s).`);
        await paintBillingOps();
      } catch (err) {
        B.toast(err.message);
      }
    });

    document.getElementById('btnSaveMasterSec')?.addEventListener('click', async () => {
      const rawIps = (document.getElementById('secAllowedIps')?.value || '').split(',').map((s) => s.trim()).filter(Boolean);
      const notify = Boolean(document.getElementById('secNotifyLogin')?.checked);
      try {
        const res = await callMasterApi({ action: 'update_master_security', allowed_ips: rawIps, notify_on_login: notify });
        state.adminStatus.allowed_ips = res.allowed_ips || [];
        state.adminStatus.notify_on_login = res.notify_on_login !== false;
        B.toast('Configurações de segurança Master salvas e auditadas!');
      } catch (err) {
        B.toast(err.message);
      }
    });
  }

  function openDeleteOrganizationModal(orgObj, sub) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !orgObj) return;
    const hasActiveMp = Boolean(sub?.mp_preapproval_id && ['active', 'trialing', 'past_due'].includes(sub?.status || '') && !sub?.cancel_at_period_end);
    B.openModal(
      `Excluir empresa · ${orgObj.name}`,
      'Ação sensível e auditada. Preferir Lixeira (30 dias) para permitir recuperação.',
      `
        <div class="notice" style="margin-bottom:12px;border-color:#fca5a5;background:#fef2f2;color:#991b1b">
          ⚠️ Esta operação afeta a empresa <b>${B.esc(orgObj.name)}</b>, seus vínculos e assinatura.
          ${hasActiveMp ? '<br><b>Atenção:</b> há assinatura ativa no Mercado Pago vinculada — recomendamos marcar o cancelamento abaixo para evitar novas cobranças.' : ''}
        </div>
        <div class="field">
          <label for="delOrgMode">Modo de exclusão *</label>
          <select id="delOrgMode">
            <option value="soft_trash_30d" selected>Mover para lixeira (recuperável por 30 dias — Recomendado)</option>
            <option value="hard_delete_now">Excluir definitivamente agora (irreversível)</option>
          </select>
        </div>
        ${hasActiveMp ? '<label class="check" style="margin-bottom:10px"><input type="checkbox" id="delOrgCancelMp" checked><span>Cancelar assinatura ativa no Mercado Pago antes de excluir</span></label>' : ''}
        <div class="field">
          <label for="delOrgConfirm">Digite exatamente o nome da empresa (<b>${B.esc(orgObj.name)}</b>) *</label>
          <input id="delOrgConfirm" placeholder="${B.esc(orgObj.name)}">
        </div>
        <div class="field">
          <label for="delOrgReason">Motivo (obrigatório para auditoria imutável) *</label>
          <input id="delOrgReason" placeholder="Ex.: Encerramento de conta solicitado pelo proprietário">
        </div>
      `,
      async () => {
        const mode = document.getElementById('delOrgMode').value;
        const confirmName = document.getElementById('delOrgConfirm').value.trim();
        const reason = document.getElementById('delOrgReason').value.trim();
        const cancelMp = Boolean(document.getElementById('delOrgCancelMp')?.checked);
        if (confirmName.toLowerCase() !== String(orgObj.name || '').trim().toLowerCase()) {
          throw new Error(`Digite exatamente "${orgObj.name}" para confirmar.`);
        }
        if (reason.length < 3) throw new Error('Informe o motivo da exclusão.');
        const res = await callMasterApi({
          action: 'delete_organization',
          organization_id: orgObj.id,
          mode,
          confirm_name: confirmName,
          cancel_mp_first: cancelMp,
          reason
        });
        B.toast(res.message || 'Empresa processada!');
        await paintOrganizations();
      }
    );
  }

  function openMasterEditPlanModal(plan, onAfterSave) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const lim = plan.limits_json || {};
    const pm = (plan.payment_methods_json && typeof plan.payment_methods_json === 'object')
      ? plan.payment_methods_json
      : { credit_card_recurring: true, pix: true, boleto: true, credit_card_installments: true };
    const delPol = (plan.delinquency_policy_json && typeof plan.delinquency_policy_json === 'object')
      ? plan.delinquency_policy_json
      : { warning_days: 1, readonly_days: 3, restrict_days: 7 };
    const mods = Array.isArray(plan.modules_json) ? plan.modules_json : [];
    const optNum = (v) => (v !== null && v !== undefined && v !== '') ? String(v) : '';
    const optReais = (c) => (c !== null && c !== undefined) ? (Number(c) / 100).toFixed(2) : '';
    const allModules = [
      ['dashboard', 'Visão geral'], ['simulator', 'Simulador'], ['units', 'Unidades / Mapa'],
      ['reservations', 'Reservas'], ['contracts', 'Contratos'], ['media', 'Mídias'],
      ['crm', 'CRM / Funil'], ['crmInbox', 'WhatsApp / Direct'], ['customers', 'Clientes e Leads'],
      ['proposals', 'Propostas'], ['finance', 'Financeiro / Boletos'], ['ai_map', 'Mapa IA'],
      ['multi_org', 'Múltiplas Empresas'], ['priority_support', 'Suporte Prioritário']
    ];

    B.openModal(`Editar plano (Super Admin) · ${plan.name}`, 'Preços, limites, módulos, formas de pagamento Mercado Pago e inadimplência salvos no banco.', `
      <div class="grid">
        <div class="field col6"><label>Nome *</label><input id="mpEdName" value="${B.esc(plan.name)}"></div>
        <div class="field col6"><label>Público / Subtítulo</label><input id="mpEdAudience" value="${B.esc(plan.audience || '')}"></div>
        <div class="field col12"><label>Descrição</label><input id="mpEdDesc" value="${B.esc(plan.description || '')}"></div>
        <div class="field col4"><label>Preço mensal (R$)</label><input id="mpEdMonth" type="number" step="0.01" value="${optReais(plan.monthly_price_cents)}" placeholder="Ex.: 97.00"></div>
        <div class="field col4"><label>Preço anual (R$)</label><input id="mpEdYear" type="number" step="0.01" value="${optReais(plan.annual_price_cents)}" placeholder="Ex.: 970.00"></div>
        <div class="field col4"><label>Dias de teste grátis</label><input id="mpEdTrial" type="number" min="0" max="90" value="${Number(plan.trial_days ?? 3)}"></div>

        <div class="col12" style="padding:10px 12px;border:1px solid var(--ds-border);border-radius:10px;background:var(--ds-surface-2)">
          <div style="font-weight:700;font-size:12.5px;margin-bottom:8px">💳 Formas de pagamento no Mercado Pago (Checkout hospedado)</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:6px">
            <label class="check"><input type="checkbox" id="mpPmCardRec" ${pm.credit_card_recurring !== false ? 'checked' : ''}><span>Cartão de crédito recorrente</span></label>
            <label class="check"><input type="checkbox" id="mpPmPix" ${pm.pix !== false ? 'checked' : ''}><span>Pix à vista (por período)</span></label>
            <label class="check"><input type="checkbox" id="mpPmBoleto" ${pm.boleto !== false ? 'checked' : ''}><span>Boleto bancário à vista</span></label>
            <label class="check"><input type="checkbox" id="mpPmCardInst" ${pm.credit_card_installments !== false ? 'checked' : ''}><span>Cartão parcelado (Checkout Pro)</span></label>
          </div>
          <div class="grid" style="margin-top:8px">
            <div class="field col4"><label>Máx. parcelas (cartão parcelado)</label><input id="mpEdMaxInst" type="number" min="1" max="24" value="${Number(plan.max_installments ?? 12)}"></div>
            <div class="field col4"><label>Venda online ativa</label><select id="mpEdSaleEnabled"><option value="true" ${plan.sale_enabled !== false ? 'selected' : ''}>Ativa (disponível p/ assinar)</option><option value="false" ${plan.sale_enabled === false ? 'selected' : ''}>Desativada (pausada)</option></select></div>
            <div class="field col4"><label>Tipo de contratação</label><select id="mpEdContactOnly"><option value="false" ${!plan.contact_only ? 'selected' : ''}>Direto pelo Mercado Pago</option><option value="true" ${plan.contact_only ? 'selected' : ''}>Somente sob consulta comercial</option></select></div>
          </div>
        </div>

        <div class="field col4"><label>Máx. usuários</label><input id="mpEdUsers" type="number" min="1" value="${optNum(lim.max_users)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Máx. empreendimentos</label><input id="mpEdDevs" type="number" min="0" value="${optNum(lim.max_developments)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Máx. unidades</label><input id="mpEdUnits" type="number" min="0" value="${optNum(lim.max_units)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Máx. leads</label><input id="mpEdLeads" type="number" min="0" value="${optNum(lim.max_leads)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Máx. WhatsApp</label><input id="mpEdWa" type="number" min="0" value="${optNum(lim.max_whatsapp_numbers)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Máx. Storage (GB)</label><input id="mpEdGb" type="number" min="0" value="${optNum(lim.max_storage_gb)}" placeholder="Ilimitado"></div>

        <div class="field col4"><label>Inadimplência: Aviso (dias)</label><input id="mpEdDelWarn" type="number" min="0" max="30" value="${Number(delPol.warning_days ?? 1)}"></div>
        <div class="field col4"><label>Somente leitura (dias)</label><input id="mpEdDelRo" type="number" min="1" max="60" value="${Number(delPol.readonly_days ?? 3)}"></div>
        <div class="field col4"><label>Bloqueio total (dias)</label><input id="mpEdDelRes" type="number" min="1" max="90" value="${Number(delPol.restrict_days ?? 7)}"></div>

        <div class="col12">
          <div style="font-weight:700;font-size:12.5px;margin-bottom:6px">🧩 Módulos incluídos neste plano (aplicado no servidor)</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:4px">
            ${allModules.map(([k, lbl]) => `<label class="check"><input type="checkbox" class="mpModChk" value="${k}" ${mods.includes(k) ? 'checked' : ''}><span>${B.esc(lbl)}</span></label>`).join('')}
          </div>
        </div>

        <div class="field col12"><label>Motivo da alteração (auditoria) *</label><input id="mpEdReason" placeholder="Ex.: Definição de preços e meios de pagamento Mercado Pago"></div>
      </div>
    `, async () => {
      const parseCents = (id) => { const v = document.getElementById(id).value.trim(); return v === '' ? null : Math.round(Number(v) * 100); };
      const parseOptInt = (id) => { const v = document.getElementById(id).value.trim(); return v === '' ? null : Math.max(0, parseInt(v, 10)); };
      const reason = document.getElementById('mpEdReason').value.trim();
      if (reason.length < 3) throw new Error('Informe o motivo da alteração para a trilha de auditoria.');

      const checkedMods = [...document.querySelectorAll('.mpModChk:checked')].map((el) => el.value);
      const isContactOnly = document.getElementById('mpEdContactOnly').value === 'true';

      await callMasterApi({
        action: 'update_plan',
        id: plan.id,
        name: document.getElementById('mpEdName').value.trim() || plan.name,
        audience: document.getElementById('mpEdAudience').value.trim(),
        description: document.getElementById('mpEdDesc').value.trim(),
        trial_days: Math.max(0, parseInt(document.getElementById('mpEdTrial').value, 10) || 0),
        monthly_price_cents: parseCents('mpEdMonth'),
        annual_price_cents: parseCents('mpEdYear'),
        contact_only: isContactOnly,
        sale_enabled: document.getElementById('mpEdSaleEnabled').value === 'true',
        max_installments: Math.max(1, Math.min(24, parseInt(document.getElementById('mpEdMaxInst').value, 10) || 12)),
        payment_methods_json: {
          credit_card_recurring: Boolean(document.getElementById('mpPmCardRec').checked),
          pix: Boolean(document.getElementById('mpPmPix').checked),
          boleto: Boolean(document.getElementById('mpPmBoleto').checked),
          credit_card_installments: Boolean(document.getElementById('mpPmCardInst').checked)
        },
        delinquency_policy_json: {
          warning_days: Math.max(0, parseInt(document.getElementById('mpEdDelWarn').value, 10) || 1),
          readonly_days: Math.max(1, parseInt(document.getElementById('mpEdDelRo').value, 10) || 3),
          restrict_days: Math.max(1, parseInt(document.getElementById('mpEdDelRes').value, 10) || 7)
        },
        modules_json: checkedMods,
        limits_json: {
          ...lim,
          max_users: parseOptInt('mpEdUsers'),
          max_developments: parseOptInt('mpEdDevs'),
          max_units: parseOptInt('mpEdUnits'),
          max_leads: parseOptInt('mpEdLeads'),
          max_whatsapp_numbers: parseOptInt('mpEdWa'),
          max_storage_gb: parseOptInt('mpEdGb')
        },
        reason
      });
      await B.refreshView();
      if (typeof onAfterSave === 'function') await onAfterSave();
      else await paintBillingOps();
      B.toast(`Plano "${plan.name}" atualizado e auditado!`);
    }, { wide: true });
  }

  function paintView(view) {
    renderImpersonationBanner();
    if (view === 'masterOverview') return paintOverview();
    if (view === 'masterOrgs') return paintOrganizations();
    if (view === 'masterAccess') return paintAccessLogs();
    if (view === 'masterBilling') return paintBillingOps();
  }

  function isMasterView(view) {
    return ['masterOverview', 'masterOrgs', 'masterAccess', 'masterBilling'].includes(view);
  }

  function canAccessMasterView() {
    return Boolean(state.adminStatus.is_super_admin);
  }

  window.__CALCULAR_MASTER__ = {
    checkSuperAdminStatus,
    ensureMasterMfaVerified,
    logAuthAccessEvent,
    paintView,
    isMasterView,
    canAccessMasterView,
    renderImpersonationBanner,
    buildAccessCsvString,
    openMasterEditPlanModal,
    openStartImpersonationModal,
    openOrganizationDetailModal,
    openDeleteOrganizationModal,
    getAdminStatus: () => ({ ...state.adminStatus }),
    getImpersonation: () => state.impersonation
  };
})();
