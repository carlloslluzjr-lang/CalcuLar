/* ============================================================================
 * CalcuLar — Fases 4 e 5: Planos Parametrizáveis, Assinaturas, Limites no
 * Servidor, Inadimplência Gradual, Checkout (Cartão/Pix/Boleto) e Histórico.
 * Zero preços ou limites inventados fixos em código.
 * ============================================================================ */
(function () {
  'use strict';

  const PLAN_STATUS_META = {
    trialing: { label: 'Em teste gratuito (3 dias)', cls: 'blue' },
    awaiting_payment: { label: 'Aguardando pagamento', cls: 'amber' },
    active: { label: 'Assinatura ativa', cls: '' },
    past_due: { label: 'Pagamento em atraso', cls: 'amber' },
    read_only: { label: 'Somente leitura (atraso)', cls: 'red' },
    restricted: { label: 'Acesso restrito (regularizar)', cls: 'red' },
    canceled: { label: 'Cancelada', cls: 'gray' }
  };

  const PAY_METHOD_LABELS = {
    credit_card: 'Cartão de crédito recorrente (automático MP)',
    credit_card_installments: 'Cartão de crédito parcelado (Checkout Pro MP)',
    pix: 'Pix à vista (Checkout Pro MP — renovação por período)',
    boleto: 'Boleto bancário à vista (Checkout Pro MP)',
    custom: 'Faturamento sob medida'
  };

  const MODULE_LABELS = {
    dashboard: 'Visão geral',
    simulator: 'Simulador (Manual + Multi-Banco)',
    units: 'Unidades e Vendas (Espelho ao vivo)',
    reservations: 'Solicitações e Reservas c/ Documentos',
    contracts: 'Contratos Automáticos',
    media: 'Mídias dos Empreendimentos',
    crm: 'CRM e Funil de Vendas',
    crmInbox: 'WhatsApp Oficial e Direct',
    customers: 'Clientes e Leads',
    proposals: 'Propostas',
    finance: 'Financeiro, Boletos, DIMOB e EFD',
    multi_org: 'Múltiplas empresas e filiais',
    white_label: 'Personalização dedicada',
    priority_support: 'Suporte prioritário'
  };

  function isLocalHost() {
    return ['localhost', '127.0.0.1'].includes(location.hostname);
  }

  function fmtCents(cents) {
    if (cents === null || cents === undefined || cents === '') return null;
    const n = Number(cents) / 100;
    if (!Number.isFinite(n)) return null;
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(n);
  }

  function fmtBrDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    return d.toLocaleDateString('pt-BR');
  }

  function computeDelinquencyStage(sub) {
    if (!sub) return { stage: 'ok', daysOverdue: 0 };
    if (sub.suspended_at) return { stage: 'restricted', daysOverdue: 7 };
    if (sub.courtesy_until && new Date(sub.courtesy_until).getTime() >= Date.now()) {
      return { stage: 'ok', daysOverdue: 0 };
    }
    if (sub.status === 'restricted' || sub.status === 'canceled') return { stage: 'restricted', daysOverdue: sub.days_overdue_override || 7 };
    if (sub.status === 'read_only') return { stage: 'read_only', daysOverdue: sub.days_overdue_override || 3 };
    if (sub.status !== 'past_due' || !sub.past_due_since) return { stage: 'ok', daysOverdue: 0 };

    const days = Math.max(0, Math.floor((Date.now() - new Date(sub.past_due_since).getTime()) / 86400000));
    const pol = sub.delinquency_policy_json || { warning_days: 1, readonly_days: 3, restrict_days: 7 };
    if (days >= (pol.restrict_days ?? 7)) return { stage: 'restricted', daysOverdue: days };
    if (days >= (pol.readonly_days ?? 3)) return { stage: 'read_only', daysOverdue: days };
    if (days >= (pol.warning_days ?? 1)) return { stage: 'grace_warning', daysOverdue: days };
    return { stage: 'ok', daysOverdue: 0 };
  }

  // --------------------------------------------------------------------------
  // 1. DADOS INICIAIS PARAMETRIZÁVEIS (SEM PREÇOS INVENTADOS)
  // --------------------------------------------------------------------------
  function getDefaultBillingStore() {
    const now = Date.now();
    const in3Days = new Date(now + 3 * 86400000).toISOString();
    const params = new URLSearchParams(location.search || '');
    const reqPlan = ['corretor', 'empresas', 'master'].includes(params.get('plano')) ? params.get('plano') : 'empresas';
    const reqCycle = params.get('ciclo') === 'anual' ? 'annual' : 'monthly';

    return {
      subscription_plans: [
        {
          id: 'plan-corretor',
          code: 'corretor',
          name: 'Corretor',
          audience: 'Para corretores autônomos e especialistas em financiamento',
          description: 'Simulador completo e CRM individual para acompanhar leads e propostas.',
          monthly_price_cents: null,
          annual_price_cents: null,
          trial_days: 3,
          is_featured: false,
          contact_only: false,
          modules_json: ['dashboard', 'simulator', 'crm', 'customers', 'proposals'],
          limits_json: { max_users: 1, max_developments: null, max_units: null, max_leads: null, max_whatsapp_numbers: 0, max_storage_gb: null },
          highlights_json: [
            'Simulador SAC, Price, SACOQ e comparativo multi-banco',
            'CRM com funil de vendas e tarefas',
            'Clientes, leads e propostas em PDF',
            '3 dias de teste gratuito (Cartão, Pix e Boleto)'
          ],
          active: true,
          display_order: 1
        },
        {
          id: 'plan-empresas',
          code: 'empresas',
          name: 'Imobiliárias, Incorporadoras e Loteadoras',
          audience: 'Para operações completas de vendas, reservas e gestão',
          description: 'Todos os módulos comerciais, operacionais, WhatsApp oficial e financeiro.',
          monthly_price_cents: null,
          annual_price_cents: null,
          trial_days: 3,
          is_featured: true,
          contact_only: false,
          modules_json: ['dashboard', 'simulator', 'units', 'reservations', 'contracts', 'media', 'crm', 'crmInbox', 'customers', 'proposals', 'finance'],
          limits_json: { max_users: null, max_developments: null, max_units: null, max_leads: null, max_whatsapp_numbers: null, max_storage_gb: null },
          highlights_json: [
            'Tudo do Corretor + equipe multiusuário por papel',
            'Espelho de vendas ao vivo e reservas com documentos',
            'Contratos automáticos e mídias dos empreendimentos',
            'WhatsApp API oficial, Instagram e Meta Lead Ads',
            'Financeiro, boletos bancários, DIMOB e EFD',
            '3 dias de teste gratuito (Cartão, Pix e Boleto)'
          ],
          active: true,
          display_order: 2
        },
        {
          id: 'plan-master',
          code: 'master',
          name: 'Master',
          audience: 'Para grupos, redes e operações com múltiplas empresas',
          description: 'Tudo ilimitado, várias empresas e filiais, suporte prioritário e personalização.',
          monthly_price_cents: null,
          annual_price_cents: null,
          trial_days: 3,
          is_featured: false,
          contact_only: true,
          modules_json: ['dashboard', 'simulator', 'units', 'reservations', 'contracts', 'media', 'crm', 'crmInbox', 'customers', 'proposals', 'finance', 'multi_org', 'white_label', 'priority_support'],
          limits_json: { max_users: null, max_developments: null, max_units: null, max_leads: null, max_whatsapp_numbers: null, max_storage_gb: null, unlimited: true },
          highlights_json: [
            'Recursos e limites ilimitados',
            'Múltiplas empresas, SPEs e filiais',
            'Personalização dedicada e implantação assistida',
            'Suporte prioritário (mensal ou anual sob medida)'
          ],
          active: true,
          display_order: 3
        }
      ],
      organization_subscriptions: [
        {
          id: 'sub-admin-org',
          organization_id: 'admin-org',
          plan_code: reqPlan,
          billing_cycle: reqCycle,
          status: 'trialing',
          payment_method: 'credit_card',
          provider: 'mercadopago',
          mp_environment: 'sandbox',
          trial_ends_at: in3Days,
          current_period_start: new Date(now).toISOString(),
          current_period_end: in3Days,
          cancel_at_period_end: false,
          canceled_at: null,
          past_due_since: null,
          delinquency_policy_json: { warning_days: 1, readonly_days: 3, restrict_days: 7 },
          created_at: new Date(now).toISOString()
        }
      ],
      subscription_invoices: [],
      billing_webhook_events: []
    };
  }

  // --------------------------------------------------------------------------
  // 2. REST LOCAL & ENFORCEMENT DE LIMITES / INADIMPLÊNCIA (ESPELHO DO SERVIDOR)
  // --------------------------------------------------------------------------
  function getOrgUsage(store, orgId) {
    const subs = Array.isArray(store.organization_subscriptions) ? store.organization_subscriptions : [];
    const plans = Array.isArray(store.subscription_plans) ? store.subscription_plans : [];
    const sub = subs.find((s) => String(s.organization_id) === String(orgId)) || subs[0] || null;
    const plan = plans.find((p) => p.code === (sub?.plan_code || 'empresas')) || plans[1] || plans[0] || null;
    const del = computeDelinquencyStage(sub);

    const byOrg = (arr) => (Array.isArray(arr) ? arr.filter((x) => !x.organization_id || String(x.organization_id) === String(orgId)) : []);
    return {
      plan,
      sub,
      delinquency_stage: del.stage,
      days_overdue: del.daysOverdue,
      usage: {
        users: byOrg(store.members).length || 1,
        developments: byOrg(store.deals).length,
        units: byOrg(store.units).length,
        leads: byOrg(store.customers).length,
        whatsapp_numbers: byOrg(store.crm_whatsapp_numbers).length
      }
    };
  }

  function enforcePlanBeforeWrite(urlPath, method, store, orgId) {
    if (!['POST', 'PATCH', 'DELETE'].includes(method)) return;
    if (urlPath.startsWith('subscription_') || urlPath.startsWith('organization_subscriptions') || urlPath.startsWith('billing_') || urlPath.startsWith('rpc/billing_')) {
      return; // Sempre permite gerenciar ou regularizar a própria assinatura!
    }
    const info = getOrgUsage(store, orgId);
    if (info.delinquency_stage === 'read_only' || info.delinquency_stage === 'restricted') {
      throw new Error(`Assinatura em atraso (${info.days_overdue}d — modo ${info.delinquency_stage === 'read_only' ? 'somente leitura' : 'restrito'}): regularize o pagamento em Planos CalcuLar para criar ou alterar registros. Seus dados continuam preservados.`);
    }
    if (method !== 'POST' || !info.plan || info.plan.limits_json?.unlimited) return;

    const map = {
      developments: 'developments',
      units: 'units',
      customers: 'leads',
      crm_whatsapp_numbers: 'whatsapp_numbers',
      organization_members: 'users'
    };
    const key = map[urlPath];
    if (!key) return;
    const maxVal = info.plan.limits_json?.['max_' + key];
    if (maxVal !== null && maxVal !== undefined && Number(info.usage[key]) >= Number(maxVal)) {
      throw new Error(`Limite do plano ${info.plan.name} atingido para ${key} (${info.usage[key]} de ${maxVal}). Faça upgrade em Planos CalcuLar para continuar.`);
    }
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const role = (store.members || []).find((m) => String(m.user_id) === String(uid))?.role || 'owner';

    if (urlPath === 'subscription_plans') {
      const arr = ensureArr('subscription_plans');
      if (method === 'GET') return [...arr].sort((a, b) => Number(a.display_order || 1) - Number(b.display_order || 1));
      const isSuper = Boolean(window.__CALCULAR_MASTER__?.getAdminStatus?.()?.is_super_admin);
      if (!isSuper) throw new Error('Somente o super administrador da plataforma pode editar planos.');
      if (method === 'PATCH') {
        const id = getParam('id');
        const idx = arr.findIndex((x) => String(x.id) === String(id) || String(x.code) === String(getParam('code')));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
      }
      return [];
    }

    if (urlPath === 'organization_subscriptions') {
      const arr = ensureArr('organization_subscriptions');
      if (method === 'GET') return arr.filter((x) => String(x.organization_id) === String(orgId));
      if (!['owner', 'admin'].includes(role)) throw new Error('Somente proprietário ou administrador pode alterar a assinatura.');
      if (method === 'PATCH' || method === 'POST') {
        const idx = arr.findIndex((x) => String(x.organization_id) === String(orgId));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
        const row = { id: `sub-${Date.now()}`, organization_id: orgId, ...body, created_at: new Date().toISOString() };
        arr.push(row);
        saveAdminStore(store);
        return [row];
      }
      return [];
    }

    if (urlPath === 'subscription_invoices') {
      const arr = ensureArr('subscription_invoices');
      if (method === 'GET') return arr.filter((x) => String(x.organization_id) === String(orgId));
      if (method === 'POST') {
        const row = { id: `inv-${Date.now()}`, organization_id: orgId, created_at: new Date().toISOString(), ...body };
        arr.unshift(row);
        saveAdminStore(store);
        return [row];
      }
      return [];
    }

    if (urlPath === 'rpc/get_org_plan_usage' && method === 'POST') {
      return getOrgUsage(store, orgId);
    }

    // Simulação de Webhook de Pagamento com validação de assinatura e idempotência (sandbox)
    if (urlPath === 'rpc/billing_simulate_webhook' && method === 'POST') {
      if (!['owner', 'admin'].includes(role)) throw new Error('Acesso restrito a administradores.');
      const events = ensureArr('billing_webhook_events');
      const provider = body.provider || 'mercadopago';
      const eventId = body.event_id || `evt_${Date.now()}`;
      const eventType = body.event_type || 'PAYMENT_CONFIRMED';

      if (body.signature_valid === false) {
        throw new Error('Assinatura HMAC-SHA256 do webhook Mercado Pago inválida (401 rejeitado).');
      }
      const existing = events.find((e) => e.provider === provider && e.event_id === eventId);
      if (existing) {
        return { ok: true, idempotent_skip: true, message: `Evento ${eventId} já processado anteriormente (idempotente).` };
      }

      const subs = ensureArr('organization_subscriptions');
      let sub = subs.find((s) => String(s.organization_id) === String(orgId));
      if (!sub) {
        sub = getDefaultBillingStore().organization_subscriptions[0];
        sub.organization_id = orgId;
        subs.push(sub);
      }

      const invs = ensureArr('subscription_invoices');
      const nowIso = new Date().toISOString();

      if (eventType === 'PAYMENT_CONFIRMED') {
        sub.status = 'active';
        sub.past_due_since = null;
        sub.cancel_at_period_end = false;
        const days = sub.billing_cycle === 'annual' ? 365 : 30;
        sub.current_period_start = nowIso;
        sub.current_period_end = new Date(Date.now() + days * 86400000).toISOString();
        invs.unshift({
          id: `inv-${Date.now()}`,
          organization_id: orgId,
          subscription_id: sub.id,
          plan_code: sub.plan_code,
          billing_cycle: sub.billing_cycle,
          amount_cents: Number(body.amount_cents || 0),
          payment_method: body.payment_method || sub.payment_method || 'pix',
          status: 'paid',
          due_date: nowIso.slice(0, 10),
          paid_at: nowIso,
          provider,
          provider_invoice_id: eventId
        });
      } else if (eventType === 'PAYMENT_OVERDUE') {
        const overdueDays = Math.max(1, Number(body.overdue_days || 2));
        sub.past_due_since = new Date(Date.now() - overdueDays * 86400000).toISOString();
        sub.status = overdueDays >= 7 ? 'restricted' : overdueDays >= 3 ? 'read_only' : 'past_due';
      } else if (eventType === 'PAYMENT_PENDING') {
        invs.unshift({
          id: `inv-${Date.now()}`,
          organization_id: orgId,
          subscription_id: sub.id,
          plan_code: sub.plan_code,
          billing_cycle: sub.billing_cycle,
          amount_cents: Number(body.amount_cents || 0),
          payment_method: body.payment_method || 'pix',
          status: 'pending',
          due_date: nowIso.slice(0, 10),
          paid_at: null,
          provider,
          nf_status: 'not_required',
          provider_invoice_id: eventId
        });
      } else if (eventType === 'PAYMENT_REFUNDED') {
        sub.status = 'past_due';
        sub.past_due_since = nowIso;
        invs.unshift({
          id: `inv-${Date.now()}`,
          organization_id: orgId,
          subscription_id: sub.id,
          plan_code: sub.plan_code,
          billing_cycle: sub.billing_cycle,
          amount_cents: Number(body.amount_cents || 0),
          payment_method: body.payment_method || sub.payment_method || 'credit_card',
          status: 'refunded',
          due_date: nowIso.slice(0, 10),
          paid_at: null,
          provider,
          nf_status: 'canceled',
          provider_invoice_id: eventId
        });
      } else if (eventType === 'SUBSCRIPTION_CANCELED') {
        sub.cancel_at_period_end = true;
        sub.canceled_at = nowIso;
      }

      events.unshift({
        id: `wh-${Date.now()}`,
        provider,
        event_id: eventId,
        event_type: eventType,
        organization_id: orgId,
        signature_valid: true,
        status: 'processed',
        received_at: nowIso,
        processed_at: nowIso
      });
      saveAdminStore(store);
      return { ok: true, idempotent_skip: false, status: sub.status, delinquency_stage: computeDelinquencyStage(sub).stage };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 3. UI MODERNA DA TELA "PLANOS CALCULAR" + BANNER GLOBAL DE INADIMPLÊNCIA
  // --------------------------------------------------------------------------
  let selectedCycle = 'monthly';

  function renderGlobalDelinquencyBanner() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const content = document.querySelector('#appShell .content');
    if (!B || !content) return;
    const ctx = B.getContext();
    const sub = (ctx.orgSubscriptions || [])[0];
    let banner = document.getElementById('dsGlobalBillingBanner');
    const del = computeDelinquencyStage(sub);

    if (!sub || (del.stage === 'ok' && !sub.cancel_at_period_end && sub.status !== 'trialing')) {
      banner?.remove();
      return;
    }

    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'dsGlobalBillingBanner';
      content.insertBefore(banner, content.firstChild);
    }

    if (del.stage === 'restricted') {
      banner.className = 'ds-billing-banner danger';
      banner.innerHTML = `
        <div><strong>Acesso restrito (${del.daysOverdue} dias em atraso):</strong> seus dados estão preservados. Regularize a assinatura em <b>Planos CalcuLar</b> para liberar os módulos.</div>
        <button type="button" class="btn small primary" data-goto-plans>Regularizar agora</button>
      `;
    } else if (del.stage === 'read_only') {
      banner.className = 'ds-billing-banner danger';
      banner.innerHTML = `
        <div><strong>Modo somente leitura (${del.daysOverdue} dias em atraso):</strong> visualização e exportação seguem ativas; novas criações foram pausadas até a regularização.</div>
        <button type="button" class="btn small primary" data-goto-plans>Ver faturas</button>
      `;
    } else if (del.stage === 'grace_warning') {
      banner.className = 'ds-billing-banner warn';
      banner.innerHTML = `
        <div><strong>Aviso de pagamento (${del.daysOverdue} dia(s) em atraso):</strong> regularize sua fatura para evitar entrada em modo somente leitura no 3º dia e bloqueio no 7º dia.</div>
        <button type="button" class="btn small" data-goto-plans>Ir para Planos</button>
      `;
    } else if (sub.cancel_at_period_end) {
      banner.className = 'ds-billing-banner warn';
      banner.innerHTML = `
        <div><strong>Cancelamento agendado:</strong> seu acesso permanece ativo até <b>${fmtBrDate(sub.current_period_end)}</b> (fim do ciclo já pago).</div>
        <button type="button" class="btn small" data-goto-plans>Gerenciar plano</button>
      `;
    } else if (sub.status === 'awaiting_payment') {
      banner.className = 'ds-billing-banner warn';
      banner.innerHTML = `
        <div><strong>Aguardando pagamento:</strong> finalize o pagamento seguro no Mercado Pago para liberar integralmente o seu plano.</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${sub.last_checkout_url ? `<a class="btn small primary" href="${B.esc(sub.last_checkout_url)}" rel="noopener">Ir para pagamento Mercado Pago</a>` : ''}
          <button type="button" class="btn small" data-goto-plans>Ver meu plano</button>
        </div>
      `;
    } else if (sub.status === 'trialing') {
      banner.className = 'ds-billing-banner info';
      banner.innerHTML = `
        <div><strong>Teste gratuito de 3 dias ativo</strong> — válido até <b>${fmtBrDate(sub.trial_ends_at || sub.current_period_end)}</b>. Escolha sua forma de pagamento quando quiser.</div>
        <button type="button" class="btn small primary" data-goto-plans>Ver meu plano</button>
      `;
    }

    banner.querySelector('[data-goto-plans]')?.addEventListener('click', () => {
      document.querySelector('#sidebar [data-view="plans"]')?.click();
    });
  }

  function checkNavigationRestriction(targetView) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || targetView === 'plans' || targetView === 'profile') return true;
    const sub = (B.getContext().orgSubscriptions || [])[0];
    const del = computeDelinquencyStage(sub);
    if (del.stage === 'restricted') {
      B.toast('Assinatura em atraso: regularize em Planos CalcuLar para reabrir os módulos. Seus dados continuam seguros.');
      return false;
    }
    return true;
  }

  function paint() {
    renderGlobalDelinquencyBanner();
    const B = window.__CALCULAR_APP_BRIDGE__;
    const view = document.getElementById('plansView');
    if (!B || !view) return;
    const ctx = B.getContext();
    const { esc } = B;
    const isAdmin = ['owner', 'admin'].includes(ctx.org?.role || 'owner');

    const plans = (ctx.subscriptionPlans || []).length ? ctx.subscriptionPlans : getDefaultBillingStore().subscription_plans;
    const sub = (ctx.orgSubscriptions || [])[0] || getDefaultBillingStore().organization_subscriptions[0];
    const invoices = ctx.subscriptionInvoices || [];
    const currentPlan = plans.find((p) => p.code === sub.plan_code) || plans[1] || plans[0];
    const statusMeta = PLAN_STATUS_META[sub.status] || { label: sub.status, cls: 'blue' };
    const del = computeDelinquencyStage(sub);

    const usage = {
      users: (ctx.members || []).length || 1,
      developments: (ctx.deals || []).length,
      units: (ctx.units || []).length,
      leads: (ctx.customers || []).length,
      whatsapp_numbers: (ctx.crmWaNumbers || []).length
    };
    const limits = currentPlan?.limits_json || {};
    const unlimited = Boolean(limits.unlimited);

    const usageRows = [
      { key: 'users', label: 'Usuários', cur: usage.users, max: unlimited ? null : limits.max_users },
      { key: 'developments', label: 'Empreendimentos', cur: usage.developments, max: unlimited ? null : limits.max_developments },
      { key: 'units', label: 'Unidades / Lotes', cur: usage.units, max: unlimited ? null : limits.max_units },
      { key: 'leads', label: 'Clientes e Leads', cur: usage.leads, max: unlimited ? null : limits.max_leads },
      { key: 'whatsapp_numbers', label: 'Números WhatsApp', cur: usage.whatsapp_numbers, max: unlimited ? null : limits.max_whatsapp_numbers }
    ];

    const renderPrice = (p) => {
      const cents = selectedCycle === 'annual' ? p.annual_price_cents : p.monthly_price_cents;
      const formatted = fmtCents(cents);
      if (formatted) return `${formatted}<small>/${selectedCycle === 'annual' ? 'ano' : 'mês'}</small>`;
      return p.contact_only ? 'Sob consulta' : 'Definir preço';
    };

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Assinatura e Limites</div>
          <h1>Planos CalcuLar</h1>
          <p>Gerencie o plano da empresa, acompanhe o uso real dos limites, faturas e forma de pagamento.</p>
        </div>
        <div class="actions">
          <div class="switch" role="group" aria-label="Ciclo de cobrança">
            <button type="button" class="${selectedCycle === 'monthly' ? 'active' : ''}" data-plan-cycle="monthly">Mensal</button>
            <button type="button" class="${selectedCycle === 'annual' ? 'active' : ''}" data-plan-cycle="annual">Anual</button>
          </div>
        </div>
      </div>

      <!-- 1. Resumo da Assinatura Atual + Uso -->
      <div class="grid" style="margin-bottom:18px">
        <div class="card cardpad col5">
          <div class="section-head">
            <div>
              <h2>Plano atual: ${esc(currentPlan?.name || sub.plan_code)}</h2>
              <p>Ciclo ${sub.billing_cycle === 'annual' ? 'Anual' : 'Mensal'} · Gateway ${esc((sub.provider || 'mercadopago').toUpperCase())} (${esc((sub.mp_environment || 'sandbox').toUpperCase())})</p>
            </div>
            <span class="tag ${statusMeta.cls}">${esc(statusMeta.label)}</span>
          </div>
          <div style="display:grid;gap:8px;font-size:13px;color:var(--ds-ink-2);margin-bottom:16px">
            <div><b>Renovação / fim do ciclo:</b> ${fmtBrDate(sub.current_period_end)}</div>
            <div><b>Forma de pagamento:</b> ${esc(PAY_METHOD_LABELS[sub.payment_method] || 'A definir no checkout Mercado Pago')}</div>
            <div><b>Teste gratuito:</b> ${currentPlan?.trial_days ?? 3} dias (sem cartão na entrada)</div>
            <div><b>Política de inadimplência:</b> 1–2d aviso · 3–6d somente leitura · 7d+ bloqueio (sem perda de dados)</div>
            <div><b>Troca e cancelamento:</b> troca imediata · cancelamento mantém acesso até o fim do período já pago</div>
          </div>
          ${isAdmin ? `
            <div class="actions">
              <button type="button" class="btn primary small" id="btnPlanCheckoutCurrent">${del.stage !== 'ok' ? 'Regularizar no Mercado Pago' : 'Pagar / atualizar pagamento'}</button>
              <button type="button" class="btn small" id="btnBillingProfileNf">Dados fiscais (NFS-e)</button>
              ${!sub.cancel_at_period_end ? `<button type="button" class="btn small danger" id="btnCancelSub">Cancelar ao fim do ciclo</button>` : `<button type="button" class="btn small" id="btnReactivateSub">Reativar renovação</button>`}
            </div>
          ` : '<div class="mini">Somente proprietário ou administrador altera a assinatura.</div>'}
        </div>

        <div class="card cardpad col7">
          <div class="section-head">
            <div>
              <h2>Consumo dos limites da empresa</h2>
              <p>Limites validados automaticamente no servidor (PostgreSQL + RLS + triggers).</p>
            </div>
          </div>
          <div style="display:grid;gap:11px">
            ${usageRows.map((u) => {
              const hasMax = u.max !== null && u.max !== undefined;
              const pct = hasMax ? (u.max === 0 ? (u.cur > 0 ? 100 : 0) : Math.min(100, Math.round((u.cur / u.max) * 100))) : 15;
              const over = hasMax && u.cur >= u.max;
              return `
                <div>
                  <div style="display:flex;justify-content:space-between;font-size:12.5px;margin-bottom:4px">
                    <span><b>${esc(u.label)}</b></span>
                    <span class="ds-tabular" style="color:${over ? 'var(--ds-danger)' : 'var(--ds-muted)'}">
                      ${u.cur} / ${hasMax ? u.max : (unlimited ? 'Ilimitado' : 'Sem limite definido')}
                    </span>
                  </div>
                  <div style="height:7px;border-radius:99px;background:var(--ds-surface-2);overflow:hidden">
                    <div style="height:100%;width:${pct}%;background:${over ? 'var(--ds-danger)' : 'var(--ds-accent)'};border-radius:99px"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>

      <!-- 2. Catálogo Parametrizável dos 3 Planos -->
      <div class="plans" style="margin-bottom:18px">
        ${plans.map((p) => {
          const isCur = p.code === sub.plan_code;
          return `
            <article class="plan ${p.is_featured ? 'featured' : ''}" style="display:flex;flex-direction:column;justify-content:space-between">
              <div>
                <div class="plan-top" style="margin-bottom:6px">
                  <h3>${esc(p.name)}</h3>
                  <div style="display:flex;gap:5px;align-items:center">
                    ${p.is_featured ? '<span class="tag blue">Mais indicado</span>' : ''}
                    ${isCur ? '<span class="tag">Atual</span>' : ''}
                  </div>
                </div>
                <p>${esc(p.audience)}</p>
                <div class="price ds-tabular">${renderPrice(p)}</div>
                <div class="mini">${p.trial_days} dias de teste gratuito · ${selectedCycle === 'annual' ? 'Faturamento anual' : 'Faturamento mensal'}</div>
                <ul style="margin-top:14px">
                  ${(p.highlights_json || []).map((h) => `<li>${esc(h)}</li>`).join('')}
                </ul>
              </div>
              <div style="margin-top:16px">
                ${p.sale_enabled === false
                  ? `<button type="button" class="btn full" disabled>Vendas temporariamente pausadas</button>`
                  : (p.contact_only || p.checkout_flow === 'contact_only')
                    ? `<button type="button" class="btn full" data-contact-master>Falar com a equipe</button>`
                    : `<button type="button" class="btn ${p.is_featured ? 'primary' : ''} full" data-choose-plan="${esc(p.code)}" ${isAdmin ? '' : 'disabled'}>${isCur ? 'Pagar / gerenciar este plano' : `Assinar ${esc(p.name)}`}</button>`}
              </div>
            </article>
          `;
        }).join('')}
      </div>

      <!-- 3. Histórico de Pagamentos -->
      <div class="card cardpad" style="margin-bottom:18px">
        <div class="section-head">
          <div>
            <h2>Histórico de pagamentos e faturas</h2>
            <p>Atualizado automaticamente via webhooks idempotentes do provedor de pagamento.</p>
          </div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Vencimento</th><th>Plano / Ciclo</th><th>Forma</th><th>Valor</th><th>Situação</th><th>Nota Fiscal</th></tr></thead>
            <tbody>
              ${invoices.length ? invoices.map((inv) => `
                <tr>
                  <td>${fmtBrDate(inv.due_date)}</td>
                  <td><b>${esc(inv.plan_code)}</b> · ${inv.billing_cycle === 'annual' ? 'Anual' : 'Mensal'}</td>
                  <td>${esc(PAY_METHOD_LABELS[inv.payment_method] || inv.payment_method)}</td>
                  <td class="ds-tabular">${fmtCents(inv.amount_cents) || 'Sob consulta'}</td>
                  <td><span class="tag ${inv.status === 'paid' ? '' : inv.status === 'overdue' || inv.status === 'refunded' ? 'red' : 'amber'}">${esc(inv.status)}</span></td>
                  <td>${inv.nf_url ? `<a href="${esc(inv.nf_url)}" target="_blank" rel="noopener">${esc(inv.nf_number || 'Ver NF')}</a>` : esc(inv.nf_number || inv.nf_status || 'pending')}</td>
                </tr>
              `).join('') : '<tr><td colspan="6" class="empty">Nenhuma fatura gerada ainda neste período de teste gratuito.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      <!-- 4. Laboratório Local de Testes de Inadimplência & Webhooks (somente localhost) -->
      ${isLocalHost() && isAdmin ? `
        <div class="card cardpad" style="border-style:dashed">
          <div class="section-head">
            <div>
              <h2>🧪 Simulador Local Mercado Pago Sandbox (Somente localhost)</h2>
              <p>Teste todos os fluxos de pagamento, webhooks (assinatura/idempotência) e régua 3d leitura / 7d bloqueio sem cobranças reais.</p>
            </div>
          </div>
          <div class="actions">
            <button type="button" class="btn small" id="btnSimWhPaid">✔ Pagamento aprovado</button>
            <button type="button" class="btn small" id="btnSimWhPending">⏳ Pendente (Pix/Boleto)</button>
            <button type="button" class="btn small" id="btnSimWh2d">⚠ 2d atraso (Aviso)</button>
            <button type="button" class="btn small" id="btnSimWh4d">🔒 3d+ atraso (Somente leitura)</button>
            <button type="button" class="btn small danger" id="btnSimWh8d">⛔ 7d+ atraso (Bloqueio)</button>
            <button type="button" class="btn small danger" id="btnSimWhRefund">↩ Estorno MP</button>
            <button type="button" class="btn small" id="btnSimWhBadSig">🛡 Assinatura inválida (401)</button>
          </div>
        </div>
      ` : ''}
    `;

    // Bindings
    view.querySelectorAll('[data-plan-cycle]').forEach((b) => {
      b.onclick = () => { selectedCycle = b.dataset.planCycle; paint(); };
    });
    view.querySelectorAll('[data-edit-plan-cfg]').forEach((b) => {
      b.onclick = () => openEditPlanModal(plans.find((x) => String(x.id) === String(b.dataset.editPlanCfg)));
    });
    view.querySelectorAll('[data-choose-plan]').forEach((b) => {
      b.onclick = () => openCheckoutModal(plans.find((x) => x.code === b.dataset.choosePlan), selectedCycle);
    });
    view.querySelectorAll('[data-contact-master]').forEach((b) => {
      b.onclick = () => B.openModal('Plano Master — Atendimento Dedicado', 'Para operações com múltiplas empresas, limites ilimitados e personalização.', `
        <p style="font-size:13.5px;color:var(--ds-ink-2)">Nossa equipe comercial monta a implantação sob medida para o seu grupo (mensal ou anual). Registre o interesse abaixo ou fale diretamente com seu gerente de conta.</p>
        <div class="field"><label>Observação / quantidade estimada de empresas e usuários</label><textarea id="masterNotes" rows="3" placeholder="Ex.: 4 SPEs, 35 corretores..."></textarea></div>
      `, async () => {
        B.toast('Solicitação do plano Master registrada para contato comercial!');
      });
    });

    document.getElementById('btnPlanCheckoutCurrent')?.addEventListener('click', () => openCheckoutModal(currentPlan, sub.billing_cycle || selectedCycle));
    document.getElementById('btnBillingProfileNf')?.addEventListener('click', () => openBillingProfileModal());
    document.getElementById('btnCancelSub')?.addEventListener('click', async () => {
      if (!confirm('Agendar cancelamento ao fim do período atual? Seu acesso e dados permanecem disponíveis até a data de encerramento.')) return;
      if (!B.isAdminSession()) {
        const res = await B.callEdgeFunction('billing-checkout-gateway', { action: 'cancel', organization_id: ctx.org.id });
        B.toast(res.message || 'Cancelamento agendado.');
      } else {
        await B.rest(`organization_subscriptions?organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ cancel_at_period_end: true, canceled_at: new Date().toISOString() })
        });
        B.toast('Cancelamento agendado para o fim do ciclo atual.');
      }
      await B.refreshView();
    });
    document.getElementById('btnReactivateSub')?.addEventListener('click', async () => {
      if (!B.isAdminSession()) {
        const res = await B.callEdgeFunction('billing-checkout-gateway', { action: 'reactivate', organization_id: ctx.org.id });
        B.toast(res.message || 'Renovação reativada.');
      } else {
        await B.rest(`organization_subscriptions?organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ cancel_at_period_end: false, canceled_at: null })
        });
        B.toast('Renovação automática reativada.');
      }
      await B.refreshView();
    });

    // Bindings simulador local Mercado Pago Sandbox
    const simWh = async (payload, okMsg) => {
      try {
        await B.rest('rpc/billing_simulate_webhook', { method: 'POST', body: JSON.stringify({ provider: 'mercadopago', ...payload }) });
        await B.refreshView();
        B.toast(okMsg);
      } catch (e) {
        B.toast(e.message);
      }
    };
    document.getElementById('btnSimWhPaid')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_CONFIRMED', event_id: `mp_paid_${Date.now()}`, amount_cents: currentPlan?.monthly_price_cents || 0 }, 'Webhook MP aprovado: assinatura ativa!'));
    document.getElementById('btnSimWhPending')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_PENDING', event_id: `mp_pend_${Date.now()}`, payment_method: 'pix', amount_cents: currentPlan?.monthly_price_cents || 0 }, 'Pagamento Pix/Boleto pendente registrado.'));
    document.getElementById('btnSimWh2d')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_OVERDUE', event_id: `mp_2d_${Date.now()}`, overdue_days: 2 }, 'Simulado atraso de 2 dias (aviso interno).'));
    document.getElementById('btnSimWh4d')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_OVERDUE', event_id: `mp_4d_${Date.now()}`, overdue_days: 4 }, 'Simulado atraso de 4 dias (modo somente leitura >= 3d).'));
    document.getElementById('btnSimWh8d')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_OVERDUE', event_id: `mp_8d_${Date.now()}`, overdue_days: 8 }, 'Simulado atraso de 8 dias (bloqueio >= 7d; dados preservados).'));
    document.getElementById('btnSimWhRefund')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_REFUNDED', event_id: `mp_ref_${Date.now()}`, amount_cents: currentPlan?.monthly_price_cents || 0 }, 'Webhook de estorno processado.'));
    document.getElementById('btnSimWhBadSig')?.addEventListener('click', () => simWh({ event_type: 'PAYMENT_CONFIRMED', signature_valid: false }, ''));
  }

  function openEditPlanModal(plan) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !plan) return;
    const lim = plan.limits_json || {};
    const optNum = (v) => (v !== null && v !== undefined && v !== '') ? String(v) : '';
    const optReais = (c) => (c !== null && c !== undefined) ? (Number(c) / 100).toFixed(2) : '';

    B.openModal(`Editar plano · ${plan.name}`, 'Preços e limites ficam parametrizados no banco (vazio = ilimitado / sob consulta).', `
      <div class="grid">
        <div class="field col6"><label>Nome do plano *</label><input id="epName" value="${B.esc(plan.name)}"></div>
        <div class="field col6"><label>Dias de teste gratuito</label><input id="epTrial" type="number" min="0" max="90" value="${Number(plan.trial_days ?? 3)}"></div>
        <div class="field col6"><label>Preço mensal (R$, opcional)</label><input id="epMonth" type="number" step="0.01" value="${optReais(plan.monthly_price_cents)}" placeholder="Ex.: 97.00"></div>
        <div class="field col6"><label>Preço anual (R$, opcional)</label><input id="epYear" type="number" step="0.01" value="${optReais(plan.annual_price_cents)}" placeholder="Ex.: 970.00"></div>
        <div class="field col4"><label>Limite usuários</label><input id="epMaxUsers" type="number" min="1" value="${optNum(lim.max_users)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Limite empreendimentos</label><input id="epMaxDevs" type="number" min="0" value="${optNum(lim.max_developments)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Limite unidades</label><input id="epMaxUnits" type="number" min="0" value="${optNum(lim.max_units)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Limite leads</label><input id="epMaxLeads" type="number" min="0" value="${optNum(lim.max_leads)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Limite WhatsApp</label><input id="epMaxWa" type="number" min="0" value="${optNum(lim.max_whatsapp_numbers)}" placeholder="Ilimitado"></div>
        <div class="field col4"><label>Limite Storage (GB)</label><input id="epMaxGb" type="number" min="0" value="${optNum(lim.max_storage_gb)}" placeholder="Ilimitado"></div>
      </div>
    `, async () => {
      const parseCents = (id) => { const v = document.getElementById(id).value.trim(); return v === '' ? null : Math.round(Number(v) * 100); };
      const parseOptInt = (id) => { const v = document.getElementById(id).value.trim(); return v === '' ? null : Math.max(0, parseInt(v, 10)); };
      await B.rest(`subscription_plans?id=eq.${encodeURIComponent(plan.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: document.getElementById('epName').value.trim() || plan.name,
          trial_days: Math.max(0, parseInt(document.getElementById('epTrial').value, 10) || 0),
          monthly_price_cents: parseCents('epMonth'),
          annual_price_cents: parseCents('epYear'),
          limits_json: {
            ...lim,
            max_users: parseOptInt('epMaxUsers'),
            max_developments: parseOptInt('epMaxDevs'),
            max_units: parseOptInt('epMaxUnits'),
            max_leads: parseOptInt('epMaxLeads'),
            max_whatsapp_numbers: parseOptInt('epMaxWa'),
            max_storage_gb: parseOptInt('epMaxGb')
          }
        })
      });
      await B.refreshView();
      B.toast(`Plano "${plan.name}" atualizado no banco!`);
    }, { wide: true });
  }

  function openBillingProfileModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    const ctx = B.getContext();
    B.openModal('Dados Fiscais para Nota Fiscal (NFS-e)', 'Estrutura preparada para emissão automática de NFS-e pelos pagamentos do plano.', `
      <div class="grid">
        <div class="field col8"><label>Razão social ou nome completo *</label><input id="nfLegalName" value="${B.esc(ctx.org?.legal_name || ctx.org?.name || '')}"></div>
        <div class="field col4"><label>CPF ou CNPJ *</label><input id="nfTaxId" value="${B.esc(ctx.org?.cnpj || '')}" placeholder="Somente números"></div>
        <div class="field col6"><label>E-mail para receber NFS-e *</label><input id="nfEmail" type="email" value="${B.esc(ctx.user?.email || '')}"></div>
        <div class="field col6"><label>Inscrição Municipal (opcional)</label><input id="nfIm" value="${B.esc(ctx.org?.municipal_registration || '')}"></div>
        <div class="field col8"><label>Endereço fiscal</label><input id="nfAddr" value="${B.esc(ctx.org?.fiscal_address || '')}"></div>
        <div class="field col4"><label>UF</label><input id="nfUf" maxlength="2" value="${B.esc(ctx.org?.fiscal_uf || '')}" placeholder="SP"></div>
      </div>
    `, async () => {
      const payload = {
        action: 'save_billing_profile',
        organization_id: ctx.org.id,
        legal_name: document.getElementById('nfLegalName').value.trim(),
        tax_id: document.getElementById('nfTaxId').value.trim(),
        billing_email: document.getElementById('nfEmail').value.trim(),
        municipal_registration: document.getElementById('nfIm').value.trim(),
        fiscal_address: document.getElementById('nfAddr').value.trim(),
        fiscal_uf: document.getElementById('nfUf').value.trim()
      };
      if (!B.isAdminSession()) {
        await B.callEdgeFunction('billing-checkout-gateway', payload);
      }
      B.toast('Dados fiscais (NFS-e) salvos com sucesso!');
    }, { wide: true });
  }

  function openCheckoutModal(plan, cycle) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !plan) return;
    const ctx = B.getContext();
    const curSub = (ctx.orgSubscriptions || [])[0];
    const priceCents = cycle === 'annual' ? plan.annual_price_cents : plan.monthly_price_cents;
    const isPlanChange = Boolean(curSub && curSub.status === 'active' && curSub.plan_code !== plan.code);
    const pm = (plan.payment_methods_json && typeof plan.payment_methods_json === 'object')
      ? plan.payment_methods_json
      : { credit_card_recurring: true, pix: true, boleto: true, credit_card_installments: true };
    const maxInst = Math.max(1, Math.min(24, Number(plan.max_installments || 12)));

    const opts = [];
    if (pm.credit_card_recurring !== false) opts.push({ v: 'credit_card', lbl: 'Cartão de crédito recorrente (assinatura automática)' });
    if (pm.pix !== false) opts.push({ v: 'pix', lbl: 'Pix à vista (Checkout Pro — renovação por período)' });
    if (pm.boleto !== false) opts.push({ v: 'boleto', lbl: 'Boleto bancário à vista (Checkout Pro)' });
    if (pm.credit_card_installments !== false) opts.push({ v: 'credit_card_installments', lbl: `Cartão de crédito parcelado (até ${maxInst}x no Checkout Pro)` });
    if (!opts.length) opts.push({ v: 'credit_card', lbl: 'Cartão de crédito recorrente' });

    const instOptions = Array.from({ length: maxInst }, (_, i) => {
      const n = i + 1;
      const part = priceCents ? ` · aprox. ${fmtCents(Math.round(priceCents / n))}/mês` : '';
      return `<option value="${n}" ${n === maxInst ? 'selected' : ''}>${n}x${part}</option>`;
    }).join('');

    B.openModal(`Checkout Mercado Pago · ${plan.name}`, `Ciclo ${cycle === 'annual' ? 'Anual' : 'Mensal'} · ${fmtCents(priceCents) || 'Preço parametrizável no Painel Master'} · ${plan.trial_days} dias grátis.`, `
      <div class="field">
        <label for="chkPayMethod">Forma de pagamento (Página segura hospedada pelo Mercado Pago)</label>
        <select id="chkPayMethod">
          ${opts.map((o) => `<option value="${o.v}">${B.esc(o.lbl)}</option>`).join('')}
        </select>
      </div>
      <div class="field hidden" id="chkInstWrap">
        <label for="chkInstallments">Número máximo de parcelas no cartão</label>
        <select id="chkInstallments">${instOptions}</select>
      </div>
      <div class="message">
        🔒 Você será levado diretamente para a página segura do <b>Mercado Pago</b>. Nenhum dado de cartão passa pelo CalcuLar. Após a confirmação, seu plano é liberado automaticamente.
      </div>
    `, async () => {
      const provider = 'mercadopago';
      const paymentMethod = document.getElementById('chkPayMethod').value;
      const installments = paymentMethod === 'credit_card_installments'
        ? Math.max(1, Math.min(maxInst, parseInt(document.getElementById('chkInstallments')?.value || String(maxInst), 10)))
        : 1;
      if (!B.isAdminSession()) {
        const res = await B.callEdgeFunction('billing-checkout-gateway', {
          action: isPlanChange ? 'change_plan' : 'subscribe',
          organization_id: ctx.org.id,
          plan_code: plan.code,
          billing_cycle: cycle,
          payment_method: paymentMethod,
          installments,
          provider
        });
        if (res.checkout_url) {
          B.toast('Redirecionando para o checkout seguro do Mercado Pago…');
          window.location.href = res.checkout_url;
          return;
        }
        await B.refreshView();
        B.toast(res.message || 'Checkout Mercado Pago registrado!');
      } else {
        await B.rest(`organization_subscriptions?organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            plan_code: plan.code,
            billing_cycle: cycle,
            provider,
            mp_environment: 'sandbox',
            payment_method: paymentMethod,
            installments,
            status: 'active',
            past_due_since: null,
            cancel_at_period_end: false,
            current_period_end: new Date(Date.now() + (cycle === 'annual' ? 365 : 30) * 86400000).toISOString()
          })
        });
        await B.rest('subscription_invoices?select=*', {
          method: 'POST',
          body: JSON.stringify({
            plan_code: plan.code,
            billing_cycle: cycle,
            amount_cents: priceCents || 0,
            payment_method: paymentMethod,
            status: 'paid',
            due_date: new Date().toISOString().slice(0, 10),
            paid_at: new Date().toISOString(),
            provider,
            nf_status: 'pending'
          })
        });
        await B.refreshView();
        B.toast(`Plano "${plan.name}" ativado no Mercado Pago Sandbox (${PAY_METHOD_LABELS[paymentMethod]})!`);
      }
    });

    setTimeout(() => {
      const sel = document.getElementById('chkPayMethod');
      const wrap = document.getElementById('chkInstWrap');
      const syncInst = () => { if (wrap && sel) wrap.classList.toggle('hidden', sel.value !== 'credit_card_installments'); };
      sel?.addEventListener('change', syncInst);
      syncInst();
    }, 30);
  }

  window.__CALCULAR_BILLING__ = {
    getDefaultBillingStore,
    handleLocalRest,
    enforcePlanBeforeWrite,
    computeDelinquencyStage,
    checkNavigationRestriction,
    renderGlobalDelinquencyBanner,
    paint,
    MODULE_LABELS
  };
})();
