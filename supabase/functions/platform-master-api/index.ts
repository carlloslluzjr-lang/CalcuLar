// Edge Function: platform-master-api
// API oficial do Painel Master do CalcuLar.
// Exige super administrador ativo em platform_admins + 2FA verificado (aal2)
// e respeita restrição opcional de IP. Todas as ações de escrita gravam na
// trilha imutável platform_audit_logs. Nunca retorna senhas ou segredos.

import {
  corsHeaders,
  jsonResponse,
  requirePlatformStaff,
  writeAuditLog,
  enqueuePlatformEmail
} from '../_shared/platform-auth.ts';
import {
  getMpConfig,
  getMpPreapproval,
  updateMpPreapproval,
  createMpCheckoutPreference
} from '../_shared/billing-adapters/mercadopago.ts';

function formatAuthEmailServerError(op: string, err: { message?: string; status?: number; code?: string }) {
  const status = Number(err?.status || 0);
  const code = String(err?.code || '').toLowerCase();
  const lower = String(err?.message || '').toLowerCase();
  // Registra apenas código/status seguros no servidor (sem e-mail, token, link ou senha)
  console.error('[platform-master-api][auth-email]', JSON.stringify({ op, status, code: code || 'unknown' }));
  if (status === 429 || code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit' || lower.includes('rate limit')) {
    return jsonResponse({ error: 'Limite temporário de envio de e-mails do Supabase Auth atingido. Aguarde ou configure um provedor SMTP próprio no painel do Supabase.', error_code: code || 'over_email_send_rate_limit' }, 429);
  }
  if (code === 'email_address_not_authorized' || lower.includes('not authorized')) {
    return jsonResponse({ error: 'O envio padrão do Supabase Auth só entrega para e-mails da equipe do projeto. Configure um SMTP próprio em Authentication > SMTP no painel do Supabase.', error_code: 'email_address_not_authorized' }, 400);
  }
  return jsonResponse({ error: 'Não foi possível enviar o e-mail de autenticação agora. Verifique as configurações de SMTP no painel do Supabase.', error_code: code || 'email_delivery_failed' }, status >= 500 ? 502 : 400);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  const body = await req.json().catch(() => ({}));
  const action = String(body.action || 'overview').trim();

  // Atendentes (support_agent) só podem usar "Ver como" (em modo estrito somente leitura) e encerrá-lo.
  // Todas as demais rotas da API Master exigem exclusivamente super_admin + aal2.
  const staffAllowedActions = ['start_impersonation', 'end_impersonation'];
  const auth = await requirePlatformStaff(req, {
    allowSupportAgent: staffAllowedActions.includes(action),
    requireAal2: true
  });
  if (!auth.ok) return auth.response;

  const { admin, user, ip, userAgent, adminRow } = auth.ctx;
  const mpCfg = getMpConfig();

  try {

    // =========================================================================
    // 1. VISÃO GERAL (KPIs, SÉRIES DIÁRIAS E ALERTAS)
    // =========================================================================
    if (action === 'overview') {
      const daysWindow = Math.min(180, Math.max(7, Number(body.days || 30)));
      const filterPlan = body.plan_code ? String(body.plan_code) : null;
      const sinceIso = new Date(Date.now() - daysWindow * 86400000).toISOString();

      const [orgsRes, subsRes, plansRes, membersRes, invoicesRes, logsRes, whFailRes, recRes, crmAlertsRes] = await Promise.all([
        admin.from('organizations').select('id, name, slug, status, created_at'),
        admin.from('organization_subscriptions').select('*'),
        admin.from('subscription_plans').select('*').order('display_order', { ascending: true }),
        admin.from('organization_members').select('organization_id, user_id, email, role, created_at'),
        admin.from('subscription_invoices').select('*').gte('created_at', sinceIso).order('created_at', { ascending: false }).limit(500),
        admin.from('auth_access_logs').select('occurred_at, user_id, organization_id, plan_code_snapshot, result, device_type, suspicious_flags').gte('occurred_at', sinceIso).order('occurred_at', { ascending: false }).limit(2000),
        admin.from('billing_webhook_events').select('id, provider, event_type, error_message, received_at').eq('status', 'failed').order('received_at', { ascending: false }).limit(20),
        admin.from('billing_reconciliation_runs').select('*').order('started_at', { ascending: false }).limit(5),
        admin.from('crm_integration_alerts').select('id, organization_id, title, severity, created_at').eq('resolved', false).limit(20)
      ]);

      const plansByCode = new Map((plansRes.data || []).map((p) => [p.code, p]));
      const subsByOrg = new Map((subsRes.data || []).map((s) => [s.organization_id, s]));
      const orgs = orgsRes.data || [];

      const filteredOrgs = filterPlan
        ? orgs.filter((o) => (subsByOrg.get(o.id)?.plan_code || 'empresas') === filterPlan)
        : orgs;

      const byPlan: Record<string, number> = { corretor: 0, empresas: 0, master: 0 };
      let activeOrgs = 0;
      let trialingOrgs = 0;
      let overdueOrgs = 0;
      let canceledOrgs = 0;
      let mrrCents = 0;
      let newSignups = 0;
      let periodCancelations = 0;
      const alerts: Array<{ severity: 'danger' | 'warn' | 'info'; category: string; title: string; detail: string; organization_id?: string }> = [];

      const membersCountByOrg = new Map<string, number>();
      const uniqueActiveUsers = new Set<string>();
      for (const m of membersRes.data || []) {
        membersCountByOrg.set(m.organization_id, (membersCountByOrg.get(m.organization_id) || 0) + 1);
      }
      for (const l of logsRes.data || []) {
        if (l.result === 'success' && l.user_id) uniqueActiveUsers.add(l.user_id);
      }

      const nowMs = Date.now();
      for (const o of filteredOrgs) {
        const sub = subsByOrg.get(o.id);
        const pCode = sub?.plan_code || 'empresas';
        byPlan[pCode] = (byPlan[pCode] || 0) + 1;

        if (o.created_at && new Date(o.created_at).getTime() >= new Date(sinceIso).getTime()) {
          newSignups++;
        }

        const st = sub?.status || 'trialing';
        if (st === 'active') activeOrgs++;
        else if (st === 'trialing') trialingOrgs++;
        else if (['past_due', 'read_only', 'restricted'].includes(st)) {
          overdueOrgs++;
          alerts.push({
            severity: st === 'restricted' ? 'danger' : 'warn',
            category: 'inadimplencia',
            title: `Assinatura atrasada: ${o.name}`,
            detail: `Status ${st} · Plano ${pCode}`,
            organization_id: o.id
          });
        } else if (st === 'canceled') {
          canceledOrgs++;
        }

        if (sub?.canceled_at && new Date(sub.canceled_at).getTime() >= new Date(sinceIso).getTime()) {
          periodCancelations++;
        }

        // MRR estimado (mensal + anual/12)
        if (st === 'active' && !sub?.suspended_at) {
          const plan = plansByCode.get(pCode);
          if (plan) {
            if (sub?.billing_cycle === 'annual' && plan.annual_price_cents) {
              mrrCents += Math.round(Number(plan.annual_price_cents) / 12);
            } else if (plan.monthly_price_cents) {
              mrrCents += Number(plan.monthly_price_cents);
            }
          }
        }

        // Alerta de assinatura a vencer em <= 5 dias
        if (sub?.current_period_end && ['active', 'trialing'].includes(st)) {
          const diffDays = Math.ceil((new Date(sub.current_period_end).getTime() - nowMs) / 86400000);
          if (diffDays >= 0 && diffDays <= 5) {
            alerts.push({
              severity: 'info',
              category: 'vencimento',
              title: `Assinatura vence em ${diffDays} dia(s): ${o.name}`,
              detail: `Plano ${pCode} · Fim do ciclo em ${sub.current_period_end.slice(0, 10)}`,
              organization_id: o.id
            });
          }
        }

        // Alerta de empresa próxima do limite de usuários (>= 80%)
        const plan = plansByCode.get(pCode);
        const effLimits = { ...(plan?.limits_json || {}), ...(sub?.custom_limits_override || {}) };
        if (!effLimits.unlimited && effLimits.max_users && Number(effLimits.max_users) > 0) {
          const used = membersCountByOrg.get(o.id) || 0;
          if (used / Number(effLimits.max_users) >= 0.8) {
            alerts.push({
              severity: used >= Number(effLimits.max_users) ? 'danger' : 'warn',
              category: 'limite',
              title: `Limite de usuários (${used}/${effLimits.max_users}): ${o.name}`,
              detail: `Plano ${pCode}`,
              organization_id: o.id
            });
          }
        }
      }

      for (const wf of whFailRes.data || []) {
        alerts.push({
          severity: 'danger',
          category: 'webhook',
          title: `Falha de webhook (${wf.provider}): ${wf.event_type}`,
          detail: wf.error_message || 'Verifique eventos de cobrança.'
        });
      }

      for (const ca of crmAlertsRes.data || []) {
        alerts.push({
          severity: ca.severity === 'critical' ? 'danger' : 'warn',
          category: 'integracao',
          title: `Integração: ${ca.title}`,
          detail: 'Alerta não resolvido de integração.',
          organization_id: ca.organization_id
        });
      }

      const lastRec = (recRes.data || [])[0] || null;
      if (lastRec && lastRec.divergences_found > 0) {
        alerts.push({
          severity: 'warn',
          category: 'conciliacao',
          title: `Conciliação MP encontrou ${lastRec.divergences_found} divergência(s)`,
          detail: `Última execução em ${lastRec.started_at.slice(0, 10)} (${lastRec.auto_fixed_count} corrigidas).`
        });
      }

      // Séries diárias (crescimento, receita paga e acessos)
      const dayBuckets = new Map<string, { date: string; new_orgs: number; revenue_cents: number; logins_ok: number; logins_fail: number }>();
      for (let i = Math.min(daysWindow, 30) - 1; i >= 0; i--) {
        const d = new Date(nowMs - i * 86400000).toISOString().slice(0, 10);
        dayBuckets.set(d, { date: d, new_orgs: 0, revenue_cents: 0, logins_ok: 0, logins_fail: 0 });
      }
      for (const o of filteredOrgs) {
        const d = String(o.created_at || '').slice(0, 10);
        if (dayBuckets.has(d)) dayBuckets.get(d)!.new_orgs++;
      }
      for (const inv of invoicesRes.data || []) {
        if (inv.status === 'paid' && (!filterPlan || inv.plan_code === filterPlan)) {
          const d = String(inv.paid_at || inv.created_at || '').slice(0, 10);
          if (dayBuckets.has(d)) dayBuckets.get(d)!.revenue_cents += Number(inv.amount_cents || 0);
        }
      }
      for (const l of logsRes.data || []) {
        if (filterPlan && l.plan_code_snapshot !== filterPlan) continue;
        const d = String(l.occurred_at || '').slice(0, 10);
        if (dayBuckets.has(d)) {
          if (l.result === 'success') dayBuckets.get(d)!.logins_ok++;
          else dayBuckets.get(d)!.logins_fail++;
        }
      }

      return jsonResponse({
        ok: true,
        mp_environment: mpCfg.environment,
        mp_configured: mpCfg.configured,
        admin: { email: user.email, ip_restricted: adminRow.allowed_ips.length > 0, notify_on_login: adminRow.notify_on_login },
        kpis: {
          total_orgs: filteredOrgs.length,
          active_orgs: activeOrgs,
          active_users_period: uniqueActiveUsers.size,
          total_members: (membersRes.data || []).length,
          by_plan: byPlan,
          trialing_orgs: trialingOrgs,
          overdue_orgs: overdueOrgs,
          canceled_orgs: canceledOrgs,
          mrr_cents: mrrCents,
          new_signups_period: newSignups,
          cancelations_period: periodCancelations
        },
        daily_series: [...dayBuckets.values()],
        alerts: alerts.slice(0, 30),
        last_reconciliation: lastRec
      });
    }

    // =========================================================================
    // 2. LISTAR EMPRESAS E ASSINATURAS
    // =========================================================================
    if (action === 'list_organizations') {
      const [orgsRes, subsRes, plansRes, membersRes, devsRes, unitsRes, custRes] = await Promise.all([
        admin.from('organizations').select('id, name, slug, status, cnpj, legal_name, created_at').order('created_at', { ascending: false }),
        admin.from('organization_subscriptions').select('*'),
        admin.from('subscription_plans').select('*'),
        admin.from('organization_members').select('organization_id, user_id'),
        admin.from('developments').select('organization_id'),
        admin.from('units').select('organization_id'),
        admin.from('customers').select('organization_id')
      ]);

      const subsMap = new Map((subsRes.data || []).map((s) => [s.organization_id, s]));
      const plansMap = new Map((plansRes.data || []).map((p) => [p.code, p]));
      const countBy = (rows: Array<{ organization_id: string }> | null) => {
        const m = new Map<string, number>();
        for (const r of rows || []) m.set(r.organization_id, (m.get(r.organization_id) || 0) + 1);
        return m;
      };
      const uCnt = countBy(membersRes.data);
      const dCnt = countBy(devsRes.data);
      const unCnt = countBy(unitsRes.data);
      const lCnt = countBy(custRes.data);

      const items = (orgsRes.data || []).map((o) => {
        const sub = subsMap.get(o.id) || null;
        const plan = plansMap.get(sub?.plan_code || 'empresas') || null;
        const effLimits = { ...(plan?.limits_json || {}), ...(sub?.custom_limits_override || {}) };
        const priceCents = sub?.billing_cycle === 'annual' ? plan?.annual_price_cents : plan?.monthly_price_cents;
        return {
          id: o.id,
          name: o.name,
          slug: o.slug,
          cnpj: o.cnpj || null,
          legal_name: o.legal_name || null,
          created_at: o.created_at,
          plan_code: sub?.plan_code || 'empresas',
          plan_name: plan?.name || sub?.plan_code || 'Empresas',
          status: sub?.status || 'trialing',
          suspended_at: sub?.suspended_at || null,
          courtesy_until: sub?.courtesy_until || null,
          billing_cycle: sub?.billing_cycle || 'monthly',
          payment_method: sub?.payment_method || null,
          provider: sub?.provider || 'mercadopago',
          mp_environment: sub?.mp_environment || mpCfg.environment,
          mp_preapproval_id: sub?.mp_preapproval_id || null,
          current_period_end: sub?.current_period_end || null,
          price_cents: priceCents ?? null,
          usage: {
            users: uCnt.get(o.id) || 0,
            developments: dCnt.get(o.id) || 0,
            units: unCnt.get(o.id) || 0,
            leads: lCnt.get(o.id) || 0
          },
          limits: effLimits
        };
      });

      return jsonResponse({ ok: true, mp_environment: mpCfg.environment, items });
    }

    // =========================================================================
    // 3. DETALHE COMPLETO DE UMA EMPRESA (SEM SENHAS NEM CREDENCIAIS)
    // =========================================================================
    if (action === 'get_organization_detail') {
      const orgId = String(body.organization_id || '').trim();
      if (!orgId) return jsonResponse({ error: 'organization_id obrigatório.' }, 400);

      const [orgRes, subRes, membersRes, changesRes, invRes, whRes, billingProfRes, accessRes, auditRes] = await Promise.all([
        admin.from('organizations').select('id, name, slug, status, cnpj, legal_name, municipal_registration, fiscal_address, fiscal_uf, created_at').eq('id', orgId).single(),
        admin.from('organization_subscriptions').select('*').eq('organization_id', orgId).maybeSingle(),
        admin.from('organization_members').select('user_id, email, role, created_at').eq('organization_id', orgId).order('created_at', { ascending: true }),
        admin.from('subscription_plan_changes').select('*').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(50),
        admin.from('subscription_invoices').select('*').eq('organization_id', orgId).order('due_date', { ascending: false }).limit(50),
        admin.from('billing_webhook_events').select('id, provider, mp_environment, event_id, event_type, status, signature_valid, error_message, received_at, processed_at').eq('organization_id', orgId).order('received_at', { ascending: false }).limit(30),
        admin.from('organization_billing_profiles').select('*').eq('organization_id', orgId).maybeSingle(),
        admin.from('auth_access_logs').select('user_id, email, occurred_at, result, device_type, browser, approx_location').eq('organization_id', orgId).order('occurred_at', { ascending: false }).limit(100),
        admin.from('platform_audit_logs').select('id, admin_email, action, reason, created_at').eq('target_organization_id', orgId).order('created_at', { ascending: false }).limit(30)
      ]);

      if (orgRes.error || !orgRes.data) return jsonResponse({ error: 'Empresa não encontrada.' }, 404);

      const userIds = (membersRes.data || []).map((m) => m.user_id);
      const { data: profiles } = userIds.length
        ? await admin.from('profiles').select('user_id, full_name, job_title').in('user_id', userIds)
        : { data: [] };
      const profMap = new Map((profiles || []).map((p) => [p.user_id, p]));

      const lastLoginByUser = new Map<string, string>();
      for (const l of accessRes.data || []) {
        if (l.result === 'success' && l.user_id && !lastLoginByUser.has(l.user_id)) {
          lastLoginByUser.set(l.user_id, l.occurred_at);
        }
      }

      const users = (membersRes.data || []).map((m) => ({
        user_id: m.user_id,
        full_name: profMap.get(m.user_id)?.full_name || m.email?.split('@')[0] || 'Usuário',
        email: m.email || '',
        role: m.role,
        job_title: profMap.get(m.user_id)?.job_title || null,
        created_at: m.created_at,
        last_access_at: lastLoginByUser.get(m.user_id) || null
      }));

      return jsonResponse({
        ok: true,
        organization: orgRes.data,
        subscription: subRes.data,
        billing_profile: billingProfRes.data,
        users,
        plan_changes: changesRes.data || [],
        invoices: invRes.data || [],
        webhook_events: whRes.data || [],
        recent_access: (accessRes.data || []).slice(0, 25),
        audit_timeline: auditRes.data || []
      });
    }

    // =========================================================================
    // 4. AÇÕES AUDITADAS SOBRE UMA EMPRESA / ASSINATURA / USUÁRIO
    // =========================================================================
    if (action === 'org_action') {
      const orgId = String(body.organization_id || '').trim();
      const op = String(body.op || '').trim();
      const reason = String(body.reason || '').trim();
      if (!orgId || !op) return jsonResponse({ error: 'organization_id e op são obrigatórios.' }, 400);
      if (reason.length < 3) return jsonResponse({ error: 'Informe o motivo para registro na trilha de auditoria.' }, 400);

      const { data: sub } = await admin.from('organization_subscriptions').select('*').eq('organization_id', orgId).maybeSingle();
      const nowIso = new Date().toISOString();

      if (op === 'change_plan') {
        const toPlan = String(body.plan_code || '');
        const toCycle = body.billing_cycle === 'annual' ? 'annual' : 'monthly';
        if (!['corretor', 'empresas', 'master'].includes(toPlan)) return jsonResponse({ error: 'Plano inválido.' }, 400);

        await admin.from('organization_subscriptions').upsert({
          organization_id: orgId,
          plan_code: toPlan,
          billing_cycle: toCycle,
          status: sub?.status || 'active',
          provider: sub?.provider || 'mercadopago',
          mp_environment: mpCfg.environment,
          updated_by: user.id,
          updated_at: nowIso
        }, { onConflict: 'organization_id' });

        await admin.from('subscription_plan_changes').insert({
          organization_id: orgId,
          subscription_id: sub?.id || null,
          from_plan_code: sub?.plan_code || null,
          to_plan_code: toPlan,
          from_cycle: sub?.billing_cycle || null,
          to_cycle: toCycle,
          change_type: 'manual_override',
          changed_by: user.id,
          reason
        });

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_change_plan',
          entityType: 'organization_subscriptions', entityId: sub?.id || orgId,
          targetOrganizationId: orgId, reason, metadata: { from: sub?.plan_code, to: toPlan, cycle: toCycle }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `Plano alterado para ${toPlan} (${toCycle}).` });
      }

      if (op === 'grant_courtesy' || op === 'grant_trial') {
        const extraDays = Math.min(365, Math.max(1, Number(body.days || 15)));
        const untilIso = new Date(Date.now() + extraDays * 86400000).toISOString();
        const patch: Record<string, unknown> = op === 'grant_courtesy'
          ? { status: 'active', courtesy_until: untilIso, courtesy_reason: reason, past_due_since: null, suspended_at: null, current_period_end: untilIso, updated_by: user.id, updated_at: nowIso }
          : { status: 'trialing', trial_ends_at: untilIso, current_period_end: untilIso, past_due_since: null, suspended_at: null, updated_by: user.id, updated_at: nowIso };

        await admin.from('organization_subscriptions').update(patch).eq('organization_id', orgId);
        await admin.from('subscription_plan_changes').insert({
          organization_id: orgId, subscription_id: sub?.id || null,
          from_plan_code: sub?.plan_code || null, to_plan_code: sub?.plan_code || 'empresas',
          change_type: op === 'grant_courtesy' ? 'courtesy' : 'trial_grant', changed_by: user.id, reason,
          metadata_json: { days: extraDays, until: untilIso }
        });
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: `master_${op}`,
          entityType: 'organization_subscriptions', entityId: sub?.id || orgId,
          targetOrganizationId: orgId, reason, metadata: { days: extraDays, until: untilIso }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `${op === 'grant_courtesy' ? 'Cortesia' : 'Período de teste'} concedido por ${extraDays} dia(s).` });
      }

      if (op === 'suspend' || op === 'reactivate') {
        const isSusp = op === 'suspend';
        await admin.from('organization_subscriptions').update({
          suspended_at: isSusp ? nowIso : null,
          suspended_reason: isSusp ? reason : null,
          status: isSusp ? 'restricted' : 'active',
          past_due_since: isSusp ? sub?.past_due_since : null,
          updated_by: user.id,
          updated_at: nowIso
        }).eq('organization_id', orgId);

        await admin.from('subscription_plan_changes').insert({
          organization_id: orgId, subscription_id: sub?.id || null,
          from_plan_code: sub?.plan_code || null, to_plan_code: sub?.plan_code || 'empresas',
          change_type: isSusp ? 'suspend' : 'reactivate', changed_by: user.id, reason
        });
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: `master_${op}_org`,
          entityType: 'organization_subscriptions', entityId: sub?.id || orgId,
          targetOrganizationId: orgId, reason, ip, userAgent
        });
        return jsonResponse({ ok: true, message: isSusp ? 'Empresa suspensa (dados preservados).' : 'Empresa reativada.' });
      }

      if (op === 'set_custom_limits') {
        const override = body.custom_limits_override && typeof body.custom_limits_override === 'object' ? body.custom_limits_override : {};
        await admin.from('organization_subscriptions').update({
          custom_limits_override: override,
          updated_by: user.id,
          updated_at: nowIso
        }).eq('organization_id', orgId);
        await admin.from('subscription_plan_changes').insert({
          organization_id: orgId, subscription_id: sub?.id || null,
          from_plan_code: sub?.plan_code || null, to_plan_code: sub?.plan_code || 'empresas',
          change_type: 'limit_override', changed_by: user.id, reason, metadata_json: override
        });
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_set_custom_limits',
          entityType: 'organization_subscriptions', entityId: sub?.id || orgId,
          targetOrganizationId: orgId, reason, metadata: override, ip, userAgent
        });
        return jsonResponse({ ok: true, message: 'Limites excepcionais atualizados.' });
      }

      if (op === 'cancel_subscription') {
        if (mpCfg.configured && sub?.mp_preapproval_id) {
          await updateMpPreapproval(mpCfg, sub.mp_preapproval_id, { status: 'cancelled' });
        }
        await admin.from('organization_subscriptions').update({
          cancel_at_period_end: true,
          canceled_at: nowIso,
          updated_by: user.id,
          updated_at: nowIso
        }).eq('organization_id', orgId);
        await admin.from('subscription_plan_changes').insert({
          organization_id: orgId, subscription_id: sub?.id || null,
          from_plan_code: sub?.plan_code || null, to_plan_code: sub?.plan_code || 'empresas',
          change_type: 'cancel', changed_by: user.id, reason
        });
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_cancel_subscription',
          entityType: 'organization_subscriptions', entityId: sub?.id || orgId,
          targetOrganizationId: orgId, reason, ip, userAgent
        });
        return jsonResponse({ ok: true, message: 'Assinatura marcada para cancelamento ao fim do período.' });
      }

      if (op === 'check_mp_status') {
        if (!mpCfg.configured || !sub?.mp_preapproval_id) {
          return jsonResponse({
            ok: true,
            mp_environment: mpCfg.environment,
            mercadopago: null,
            message: 'Assinatura sem mp_preapproval_id vinculado ou credenciais MP ainda não configuradas.'
          });
        }
        const mpData = await getMpPreapproval(mpCfg, sub.mp_preapproval_id);
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_check_mp_status',
          entityType: 'organization_subscriptions', entityId: sub.id, targetOrganizationId: orgId, reason,
          metadata: { mp_status: mpData.status, semaphore: mpData.summarized?.semaphore }, ip, userAgent
        });
        return jsonResponse({
          ok: true,
          mp_environment: mpCfg.environment,
          mercadopago: {
            id: mpData.id,
            status: mpData.status,
            semaphore: mpData.summarized?.semaphore || null,
            next_payment_date: mpData.next_payment_date || null,
            date_created: mpData.date_created
          }
        });
      }

      if (op === 'resend_charge') {
        let checkoutUrl: string | null = null;
        if (mpCfg.configured && sub) {
          const { data: plan } = await admin.from('subscription_plans').select('*').eq('code', sub.plan_code).maybeSingle();
          const { data: org } = await admin.from('organizations').select('name').eq('id', orgId).maybeSingle();
          const cents = Number(sub.billing_cycle === 'annual' ? plan?.annual_price_cents : plan?.monthly_price_cents) || 0;
          if (cents > 0 && sub.mp_payer_email) {
            const pref = await createMpCheckoutPreference(mpCfg, {
              organizationId: orgId,
              organizationName: org?.name || 'Empresa CalcuLar',
              payerEmail: sub.mp_payer_email,
              planCode: sub.plan_code,
              planName: plan?.name || sub.plan_code,
              cycle: sub.billing_cycle,
              paymentMethod: (sub.payment_method === 'boleto' ? 'boleto' : 'pix'),
              amountCents: cents
            });
            checkoutUrl = pref.checkoutUrl;
          }
        }
        if (sub?.mp_payer_email) {
          await enqueuePlatformEmail(admin, {
            organizationId: orgId,
            recipientEmail: sub.mp_payer_email,
            templateKey: 'payment_due_soon',
            subject: 'CalcuLar — Link para regularização de pagamento',
            bodyPreview: checkoutUrl
              ? `Acesse o link seguro do Mercado Pago para concluir o pagamento: ${checkoutUrl}`
              : 'Acesse Planos CalcuLar dentro da plataforma para concluir o pagamento da sua assinatura.'
          });
        }
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_resend_charge',
          entityType: 'organization_subscriptions', entityId: sub?.id || orgId,
          targetOrganizationId: orgId, reason, metadata: { has_checkout_url: Boolean(checkoutUrl) }, ip, userAgent
        });
        return jsonResponse({ ok: true, checkout_url: checkoutUrl, message: 'Cobrança reenviada e registrada na fila de e-mails.' });
      }

      if (op === 'send_password_reset') {
        const targetEmail = String(body.target_email || '').trim().toLowerCase();
        const targetUserId = body.target_user_id ? String(body.target_user_id) : null;
        if (!targetEmail) return jsonResponse({ error: 'target_email obrigatório.' }, 400);

        // Dispara fluxo oficial de redefinição de senha via Supabase Auth (nunca vê nem define senha)
        const { error: recErr } = await admin.auth.resetPasswordForEmail(targetEmail, {
          redirectTo: `${mpCfg.appBaseUrl}/redefinir-senha.html`
        });
        if (recErr) return formatAuthEmailServerError('send_password_reset', recErr);

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_send_password_reset',
          entityType: 'auth_user', entityId: targetUserId || targetEmail,
          targetOrganizationId: orgId, targetUserId, reason, metadata: { target_email: targetEmail }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `Link oficial de redefinição de senha enviado para ${targetEmail}.` });
      }

      return jsonResponse({ error: `Operação "${op}" não suportada.` }, 400);
    }

    // =========================================================================
    // 5. REGISTRO DE ACESSOS (LOGINS) POR PLANO + RESUMO + INATIVOS + LGPD
    // =========================================================================
    if (action === 'list_access_logs') {
      const days = Math.min(180, Math.max(1, Number(body.days || 30)));
      const sinceIso = new Date(Date.now() - days * 86400000).toISOString();
      const inactiveDays = Math.min(365, Math.max(1, Number(body.inactive_days || 15)));

      let query = admin
        .from('auth_access_logs')
        .select('*')
        .gte('occurred_at', sinceIso)
        .order('occurred_at', { ascending: false })
        .limit(500);

      if (body.plan_code) query = query.eq('plan_code_snapshot', String(body.plan_code));
      if (body.organization_id) query = query.eq('organization_id', String(body.organization_id));
      if (body.result && ['success', 'failure'].includes(body.result)) query = query.eq('result', body.result);
      if (body.device_type) query = query.eq('device_type', String(body.device_type));
      if (body.email_search) query = query.ilike('email', `%${String(body.email_search).trim()}%`);

      const [logsRes, orgsRes, membersRes] = await Promise.all([
        query,
        admin.from('organizations').select('id, name'),
        admin.from('organization_members').select('user_id, email, organization_id, role')
      ]);

      const orgNames = new Map((orgsRes.data || []).map((o) => [o.id, o.name]));
      const logs = (logsRes.data || []).map((l) => ({
        ...l,
        organization_name: l.organization_id ? (orgNames.get(l.organization_id) || '—') : 'Plataforma / Sem empresa'
      }));

      // Resumo por plano (acessos, únicos, horário de pico)
      const byPlan: Record<string, { logins: number; failures: number; unique_users: Set<string>; hours: number[] }> = {};
      const lastSuccessByUser = new Map<string, string>();
      for (const l of logs) {
        const p = l.plan_code_snapshot || 'sem_plano';
        if (!byPlan[p]) byPlan[p] = { logins: 0, failures: 0, unique_users: new Set(), hours: new Array(24).fill(0) };
        if (l.result === 'success') {
          byPlan[p].logins++;
          if (l.user_id) {
            byPlan[p].unique_users.add(l.user_id);
            if (!lastSuccessByUser.has(l.user_id)) lastSuccessByUser.set(l.user_id, l.occurred_at);
          }
          const h = new Date(l.occurred_at).getUTCHours();
          byPlan[p].hours[h]++;
        } else {
          byPlan[p].failures++;
        }
      }

      const summaryByPlan = Object.entries(byPlan).map(([planCode, st]) => {
        const peakHour = st.hours.indexOf(Math.max(...st.hours));
        return {
          plan_code: planCode,
          logins_total: st.logins,
          logins_per_day: Number((st.logins / days).toFixed(2)),
          failures: st.failures,
          unique_users: st.unique_users.size,
          peak_hour_utc: `${String(peakHour).padStart(2, '0')}h`
        };
      });

      // Usuários inativos há X dias
      const inactiveCutoff = Date.now() - inactiveDays * 86400000;
      const inactiveUsers = (membersRes.data || [])
        .filter((m) => {
          const last = lastSuccessByUser.get(m.user_id);
          return !last || new Date(last).getTime() < inactiveCutoff;
        })
        .map((m) => ({
          user_id: m.user_id,
          email: m.email,
          organization_id: m.organization_id,
          organization_name: orgNames.get(m.organization_id) || '—',
          role: m.role,
          last_access_at: lastSuccessByUser.get(m.user_id) || null
        }))
        .slice(0, 100);

      const suspiciousAlerts = logs.filter((l) => Array.isArray(l.suspicious_flags) && l.suspicious_flags.length > 0).slice(0, 50);

      return jsonResponse({
        ok: true,
        retention_days: 180,
        logs,
        summary_by_plan: summaryByPlan,
        inactive_users: inactiveUsers,
        suspicious_alerts: suspiciousAlerts
      });
    }

    if (action === 'anonymize_user_logs') {
      const targetUserId = body.user_id || null;
      const targetEmail = body.email ? String(body.email).trim().toLowerCase() : null;
      const reason = String(body.reason || 'Solicitação do titular (LGPD)').trim();
      if (!targetUserId && !targetEmail) return jsonResponse({ error: 'Informe user_id ou email.' }, 400);

      let q = admin
        .from('auth_access_logs')
        .update({
          email: 'anonimizado@lgpd.local',
          ip_address: null,
          approx_location: 'Anonimizado a pedido do titular (LGPD)',
          city_name: null,
          region_name: null,
          user_agent: null,
          anonymized_at: new Date().toISOString()
        })
        .is('anonymized_at', null);

      if (targetUserId) q = q.eq('user_id', targetUserId);
      else if (targetEmail) q = q.ilike('email', targetEmail);

      const { data: updated, error: upErr } = await q.select('id');
      if (upErr) return jsonResponse({ error: upErr.message }, 400);

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'lgpd_anonymize_access_logs',
        entityType: 'auth_access_logs', entityId: targetUserId || targetEmail,
        targetUserId, reason, metadata: { anonymized_count: (updated || []).length }, ip, userAgent
      });
      return jsonResponse({ ok: true, anonymized_count: (updated || []).length });
    }

    // =========================================================================
    // 6. EDIÇÃO EXCLUSIVA DE PLANOS (subscription_plans)
    // =========================================================================
    if (action === 'update_plan') {
      const planId = String(body.id || '').trim();
      const reason = String(body.reason || 'Atualização de parâmetros do plano no Painel Master').trim();
      if (!planId) return jsonResponse({ error: 'id do plano obrigatório.' }, 400);

      const patch: Record<string, unknown> = {
        name: body.name ? String(body.name).trim() : undefined,
        audience: body.audience !== undefined ? String(body.audience).trim() : undefined,
        description: body.description !== undefined ? String(body.description).trim() : undefined,
        monthly_price_cents: body.monthly_price_cents === null || body.monthly_price_cents === '' ? null : Number(body.monthly_price_cents),
        annual_price_cents: body.annual_price_cents === null || body.annual_price_cents === '' ? null : Number(body.annual_price_cents),
        trial_days: Math.max(0, Math.min(90, Number(body.trial_days ?? 3))),
        contact_only: Boolean(body.contact_only),
        active: body.active !== false,
        limits_json: body.limits_json && typeof body.limits_json === 'object' ? body.limits_json : undefined,
        modules_json: Array.isArray(body.modules_json) ? body.modules_json : undefined,
        updated_by: user.id
      };
      for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];

      const { data: updated, error: err } = await admin
        .from('subscription_plans')
        .update(patch)
        .eq('id', planId)
        .select()
        .single();

      if (err) return jsonResponse({ error: err.message }, 400);

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'master_update_plan',
        entityType: 'subscription_plans', entityId: planId, reason, metadata: patch, ip, userAgent
      });
      return jsonResponse({ ok: true, plan: updated });
    }

    // =========================================================================
    // 7. MODO "VER COMO" (SUPORTE COM MOTIVO, DURAÇÃO LIMITADA E AUDITORIA)
    // =========================================================================
    if (action === 'start_impersonation') {
      const orgId = String(body.organization_id || '').trim();
      const targetUserId = body.target_user_id ? String(body.target_user_id) : null;
      const supportTicketId = body.support_ticket_id ? String(body.support_ticket_id) : null;
      const isAgent = adminRow.role === 'support_agent';
      // Atendente de suporte é restrito no servidor ao modo somente leitura
      const mode = !isAgent && body.mode === 'write_confirmed' ? 'write_confirmed' : 'read_only';
      const reason = String(body.reason || '').trim();
      const notifyOwner = Boolean(body.notify_owner);
      const durationMin = Math.min(60, Math.max(5, Number(body.duration_minutes || 30)));

      if (!orgId) return jsonResponse({ error: 'organization_id obrigatório.' }, 400);
      if (isAgent && body.mode === 'write_confirmed') {
        return jsonResponse({ error: 'Atendentes de suporte só podem usar o modo "Ver como" em somente leitura.' }, 403);
      }
      if (reason.length < 5) return jsonResponse({ error: 'Informe um motivo detalhado (mínimo 5 caracteres) para iniciar o modo "ver como".' }, 400);
      if (mode === 'write_confirmed' && !body.confirm_write_risk) {
        return jsonResponse({ error: 'Confirmação extra obrigatória para modo de edição.' }, 400);
      }

      const { data: targetOrg } = await admin.from('organizations').select('id, name').eq('id', orgId).single();
      if (!targetOrg) return jsonResponse({ error: 'Empresa alvo não encontrada.' }, 404);

      const expiresAt = new Date(Date.now() + durationMin * 60 * 1000).toISOString();
      const impInsert: Record<string, unknown> = {
        admin_user_id: user.id,
        target_organization_id: orgId,
        target_user_id: targetUserId,
        mode,
        reason,
        notify_owner: notifyOwner,
        expires_at: expiresAt,
        ip_address: ip,
        user_agent: userAgent
      };
      if (supportTicketId) impInsert.support_ticket_id = supportTicketId;

      const { data: impSession, error: impErr } = await admin
        .from('support_impersonation_sessions')
        .insert(impInsert)
        .select()
        .single();

      if (impErr) return jsonResponse({ error: impErr.message }, 400);

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'impersonation_started',
        entityType: 'support_impersonation_sessions', entityId: impSession.id,
        targetOrganizationId: orgId, targetUserId, reason,
        metadata: { mode, duration_minutes: durationMin, notify_owner: notifyOwner }, ip, userAgent
      });

      // Notifica o proprietário da empresa se o super administrador marcou a opção
      if (notifyOwner) {
        const { data: owners } = await admin
          .from('organization_members')
          .select('email')
          .eq('organization_id', orgId)
          .eq('role', 'owner');
        for (const ow of owners || []) {
          if (ow.email) {
            await enqueuePlatformEmail(admin, {
              organizationId: orgId,
              recipientEmail: ow.email,
              templateKey: 'impersonation_notice',
              subject: `[CalcuLar Suporte] Acesso temporário de suporte na empresa ${targetOrg.name}`,
              bodyPreview: `A equipe de administração CalcuLar iniciou uma sessão temporária de suporte (${mode === 'read_only' ? 'somente leitura' : 'edição autorizada'}) até ${expiresAt}. Motivo: ${reason}.`
            });
          }
        }
      }

      // Snapshot seguro da empresa alvo (NUNCA inclui senhas, tokens Meta, chaves bancárias ou segredos de IA)
      const [subRes, devsRes, unitsRes, custRes, memsRes] = await Promise.all([
        admin.from('organization_subscriptions').select('plan_code, status, billing_cycle, current_period_end, mp_environment').eq('organization_id', orgId).maybeSingle(),
        admin.from('developments').select('id, name, product_type, city, state, units_count, active').eq('organization_id', orgId).limit(50),
        admin.from('units').select('id, development_id, block_name, unit_number, status, list_price').eq('organization_id', orgId).limit(100),
        admin.from('customers').select('id, name, email, phone, source, created_at').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(50),
        admin.from('organization_members').select('user_id, email, role, created_at').eq('organization_id', orgId)
      ]);

      return jsonResponse({
        ok: true,
        impersonation: impSession,
        target_organization: targetOrg,
        snapshot: {
          subscription: subRes.data,
          developments: devsRes.data || [],
          units: unitsRes.data || [],
          customers: custRes.data || [],
          members: memsRes.data || [],
          credentials_masked: true
        }
      });
    }

    if (action === 'end_impersonation') {
      const impId = String(body.impersonation_id || '').trim();
      if (!impId) return jsonResponse({ error: 'impersonation_id obrigatório.' }, 400);

      const { data: imp } = await admin
        .from('support_impersonation_sessions')
        .update({ ended_at: new Date().toISOString() })
        .eq('id', impId)
        .eq('admin_user_id', user.id)
        .select()
        .maybeSingle();

      if (imp) {
        const durationSec = Math.max(0, Math.round((Date.now() - new Date(imp.started_at).getTime()) / 1000));
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'impersonation_ended',
          entityType: 'support_impersonation_sessions', entityId: imp.id,
          targetOrganizationId: imp.target_organization_id, targetUserId: imp.target_user_id,
          reason: imp.reason, metadata: { duration_seconds: durationSec, mode: imp.mode }, ip, userAgent
        });
      }
      return jsonResponse({ ok: true });
    }

    // =========================================================================
    // 8. AUDITORIA, WEBHOOKS, CONCILIAÇÃO, E-MAILS E SEGURANÇA MASTER
    // =========================================================================
    if (action === 'list_billing_ops') {
      const [plansRes, whRes, recRes, emailsRes, auditRes, impRes] = await Promise.all([
        admin.from('subscription_plans').select('*').order('display_order', { ascending: true }),
        admin.from('billing_webhook_events').select('*').order('received_at', { ascending: false }).limit(100),
        admin.from('billing_reconciliation_runs').select('*').order('started_at', { ascending: false }).limit(20),
        admin.from('platform_email_outbox').select('*').order('created_at', { ascending: false }).limit(60),
        admin.from('platform_audit_logs').select('*').order('created_at', { ascending: false }).limit(100),
        admin.from('support_impersonation_sessions').select('*').order('started_at', { ascending: false }).limit(30)
      ]);
      return jsonResponse({
        ok: true,
        mp_environment: mpCfg.environment,
        mp_configured: mpCfg.configured,
        plans: plansRes.data || [],
        webhook_events: whRes.data || [],
        reconciliation_runs: recRes.data || [],
        email_outbox: emailsRes.data || [],
        audit_logs: auditRes.data || [],
        impersonation_sessions: impRes.data || []
      });
    }

    if (action === 'update_master_security') {
      const rawIps = Array.isArray(body.allowed_ips) ? body.allowed_ips : [];
      const cleanIps = rawIps
        .map((x: unknown) => String(x || '').trim())
        .filter((s: string) => /^[0-9a-fA-F:.]{3,45}(\/\d{1,3})?$/.test(s));
      const notifyOnLogin = body.notify_on_login !== false;

      const { error: upErr } = await admin
        .from('platform_admins')
        .update({ allowed_ips: cleanIps, notify_on_login: notifyOnLogin })
        .eq('id', adminRow.id);
      if (upErr) return jsonResponse({ error: upErr.message }, 400);

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'master_update_security_settings',
        entityType: 'platform_admins', entityId: adminRow.id,
        reason: 'Atualização de segurança do super administrador.',
        metadata: { allowed_ips_count: cleanIps.length, notify_on_login: notifyOnLogin }, ip, userAgent
      });
      return jsonResponse({ ok: true, allowed_ips: cleanIps, notify_on_login: notifyOnLogin });
    }

    // =========================================================================
    // 9. DIRETÓRIO UNIFICADO DE TODOS OS USUÁRIOS + AÇÕES AUDITADAS (FASE 2)
    // =========================================================================
    if (action === 'list_all_users') {
      const [memsRes, orgsRes, subsRes, profsRes, ctrlRes, reqsRes, logsRes] = await Promise.all([
        admin.from('organization_members').select('organization_id, user_id, email, role, created_at').order('created_at', { ascending: false }),
        admin.from('organizations').select('id, name'),
        admin.from('organization_subscriptions').select('organization_id, plan_code, status'),
        admin.from('profiles').select('user_id, full_name, phone, job_title'),
        admin.from('user_access_controls').select('*'),
        admin.from('organization_access_requests').select('organization_id, status'),
        admin.from('auth_access_logs').select('user_id, occurred_at, result').eq('result', 'success').order('occurred_at', { ascending: false }).limit(2000)
      ]);

      const orgMap = new Map((orgsRes.data || []).map((o) => [o.id, o.name]));
      const subMap = new Map((subsRes.data || []).map((s) => [s.organization_id, s]));
      const profMap = new Map((profsRes.data || []).map((p) => [p.user_id, p]));
      const ctrlMap = new Map((ctrlRes.data || []).map((c) => [c.user_id, c]));
      const reqMap = new Map((reqsRes.data || []).map((r) => [r.organization_id, r.status]));
      const lastLoginMap = new Map<string, string>();
      for (const l of logsRes.data || []) {
        if (l.user_id && !lastLoginMap.has(l.user_id)) lastLoginMap.set(l.user_id, l.occurred_at);
      }

      const items = (memsRes.data || []).map((m) => {
        const sub = subMap.get(m.organization_id);
        const ctrl = ctrlMap.get(m.user_id);
        const reqSt = reqMap.get(m.organization_id);
        let status = ctrl?.status || 'active';
        if (status === 'active' && reqSt && reqSt !== 'approved') status = 'pending_approval';
        return {
          user_id: m.user_id,
          full_name: profMap.get(m.user_id)?.full_name || m.email?.split('@')[0] || 'Usuário',
          email: m.email || '',
          organization_id: m.organization_id,
          organization_name: orgMap.get(m.organization_id) || '—',
          plan_code: sub?.plan_code || 'empresas',
          role: m.role,
          status,
          suspended_reason: ctrl?.suspended_reason || null,
          created_at: m.created_at,
          last_access_at: lastLoginMap.get(m.user_id) || null
        };
      });

      return jsonResponse({ ok: true, items });
    }

    if (action === 'user_action') {
      const op = String(body.op || '').trim();
      const targetUserId = body.user_id ? String(body.user_id) : null;
      const targetOrgId = body.organization_id ? String(body.organization_id) : null;
      const targetEmail = body.email ? String(body.email).trim().toLowerCase() : '';
      const reason = String(body.reason || '').trim();

      if (!op || reason.length < 3) return jsonResponse({ error: 'Operação e motivo (mín. 3 caracteres) são obrigatórios.' }, 400);
      if (targetUserId && targetUserId === user.id && ['suspend_user', 'revoke_sessions'].includes(op)) {
        return jsonResponse({ error: 'Você não pode suspender nem revogar sua própria conta master por esta ação.' }, 400);
      }

      const nowIso = new Date().toISOString();

      if (op === 'suspend_user' || op === 'reactivate_user') {
        if (!targetUserId) return jsonResponse({ error: 'user_id obrigatório.' }, 400);
        const isSusp = op === 'suspend_user';
        await admin.from('user_access_controls').upsert({
          user_id: targetUserId,
          status: isSusp ? 'suspended' : 'active',
          suspended_at: isSusp ? nowIso : null,
          suspended_reason: isSusp ? reason : null,
          suspended_by: isSusp ? user.id : null,
          updated_by: user.id
        }, { onConflict: 'user_id' });

        if (isSusp) {
          await admin.auth.admin.updateUserById(targetUserId, { ban_duration: '876000h' }).catch(() => {});
        } else {
          await admin.auth.admin.updateUserById(targetUserId, { ban_duration: 'none' }).catch(() => {});
        }

        if (targetEmail) {
          await enqueuePlatformEmail(admin, {
            organizationId: targetOrgId,
            recipientEmail: targetEmail,
            templateKey: isSusp ? 'user_suspended' : 'user_reactivated',
            subject: isSusp ? 'CalcuLar — Acesso temporariamente suspenso' : 'CalcuLar — Seu acesso foi reativado',
            bodyPreview: isSusp ? `Seu acesso foi suspenso pela administração da plataforma. Motivo: ${reason}` : `Seu acesso ao CalcuLar foi reativado. Motivo: ${reason}`
          });
        }

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: `master_${op}`,
          entityType: 'user_access_controls', entityId: targetUserId,
          targetOrganizationId: targetOrgId, targetUserId, reason, ip, userAgent
        });
        return jsonResponse({ ok: true, message: isSusp ? 'Usuário suspenso e sessões bloqueadas.' : 'Usuário reativado com sucesso.' });
      }

      if (op === 'revoke_sessions') {
        if (!targetUserId) return jsonResponse({ error: 'user_id obrigatório.' }, 400);
        await admin.auth.admin.signOut(targetUserId, 'global').catch(() => {});
        await admin.from('user_access_controls').upsert({
          user_id: targetUserId,
          sessions_revoked_at: nowIso,
          updated_by: user.id
        }, { onConflict: 'user_id' });

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_revoke_user_sessions',
          entityType: 'auth_sessions', entityId: targetUserId,
          targetOrganizationId: targetOrgId, targetUserId, reason, ip, userAgent
        });
        return jsonResponse({ ok: true, message: 'Todas as sessões ativas do usuário foram encerradas.' });
      }

      if (op === 'force_password_reset') {
        if (!targetEmail) return jsonResponse({ error: 'email obrigatório.' }, 400);
        const { error: recErr } = await admin.auth.resetPasswordForEmail(targetEmail, {
          redirectTo: `${mpCfg.appBaseUrl}/redefinir-senha.html`
        });
        if (recErr) return formatAuthEmailServerError('force_password_reset', recErr);
        if (targetUserId) await admin.auth.admin.signOut(targetUserId, 'global').catch(() => {});

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_force_password_reset',
          entityType: 'auth_user', entityId: targetUserId || targetEmail,
          targetOrganizationId: targetOrgId, targetUserId, reason, metadata: { email: targetEmail }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `Link de redefinição enviado para ${targetEmail} e sessões encerradas (sem exposição de senha).` });
      }

      if (op === 'resend_invite') {
        if (!targetEmail) return jsonResponse({ error: 'email obrigatório.' }, 400);
        const { error: invErr } = await admin.auth.admin.inviteUserByEmail(targetEmail, {
          redirectTo: `${mpCfg.appBaseUrl}/app.html`
        });
        if (invErr) return formatAuthEmailServerError('resend_invite', invErr);
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_resend_invite',
          entityType: 'auth_user', entityId: targetUserId || targetEmail,
          targetOrganizationId: targetOrgId, targetUserId, reason, metadata: { email: targetEmail }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `Convite reenviado para ${targetEmail}.` });
      }

      if (op === 'update_user_email') {
        const newEmail = String(body.new_email || '').trim().toLowerCase();
        if (!targetUserId || !newEmail.includes('@')) return jsonResponse({ error: 'user_id e new_email válidos são obrigatórios.' }, 400);
        const { error: updErr } = await admin.auth.admin.updateUserById(targetUserId, { email: newEmail, email_confirm: true });
        if (updErr) return jsonResponse({ error: updErr.message }, 400);
        await admin.from('organization_members').update({ email: newEmail }).eq('user_id', targetUserId);

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_update_user_email',
          entityType: 'auth_user', entityId: targetUserId,
          targetOrganizationId: targetOrgId, targetUserId, reason,
          metadata: { old_email: targetEmail, new_email: newEmail }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `E-mail atualizado para ${newEmail}.` });
      }

      return jsonResponse({ error: `Ação de usuário "${op}" inválida.` }, 400);
    }

    // =========================================================================
    // 10. FILA DE AUTORIZAÇÃO, MÓDULOS POR EMPRESA, SETTINGS E EQUIPE (FASE 3)
    // =========================================================================
    if (action === 'list_authorizations_hub') {
      const [reqsRes, orgsRes, subsRes, plansRes, modsRes, settingsRes, staffRes] = await Promise.all([
        admin.from('organization_access_requests').select('*').order('created_at', { ascending: false }).limit(100),
        admin.from('organizations').select('id, name, slug, cnpj, created_at'),
        admin.from('organization_subscriptions').select('*'),
        admin.from('subscription_plans').select('*').order('display_order', { ascending: true }),
        admin.from('organization_module_overrides').select('*').order('created_at', { ascending: false }),
        admin.from('platform_settings').select('*').eq('id', 1).maybeSingle(),
        admin.from('platform_admins').select('id, user_id, email, role, active, notify_on_login, created_at').order('created_at', { ascending: true })
      ]);

      const orgMap = new Map((orgsRes.data || []).map((o) => [o.id, o]));
      const subMap = new Map((subsRes.data || []).map((s) => [s.organization_id, s]));

      const requests = (reqsRes.data || []).map((r) => ({
        ...r,
        organization_name: orgMap.get(r.organization_id)?.name || '—',
        organization_cnpj: orgMap.get(r.organization_id)?.cnpj || null,
        subscription_status: subMap.get(r.organization_id)?.status || 'trialing'
      }));

      const overrides = (modsRes.data || []).map((ov) => ({
        ...ov,
        organization_name: orgMap.get(ov.organization_id)?.name || '—'
      }));

      return jsonResponse({
        ok: true,
        mp_environment: mpCfg.environment,
        settings: settingsRes.data || {},
        requests,
        plans: plansRes.data || [],
        module_overrides: overrides,
        staff: staffRes.data || []
      });
    }

    if (action === 'decide_access_request') {
      const reqId = String(body.request_id || '').trim();
      const decision = String(body.decision || '').trim();
      const reason = String(body.reason || '').trim();
      if (!reqId || !['approved', 'rejected', 'more_info_requested'].includes(decision)) {
        return jsonResponse({ error: 'request_id e decision válidos são obrigatórios.' }, 400);
      }
      if (decision !== 'approved' && reason.length < 3) {
        return jsonResponse({ error: 'Informe o motivo ou as informações solicitadas.' }, 400);
      }

      const { data: reqRow } = await admin.from('organization_access_requests').select('*').eq('id', reqId).single();
      if (!reqRow) return jsonResponse({ error: 'Solicitação não encontrada.' }, 404);

      const nowIso = new Date().toISOString();
      await admin.from('organization_access_requests').update({
        status: decision,
        decision_reason: reason || 'Cadastro aprovado pelo super administrador.',
        more_info_prompt: decision === 'more_info_requested' ? reason : null,
        decided_by: user.id,
        decided_at: nowIso
      }).eq('id', reqId);

      // Notifica proprietário da empresa por e-mail
      const { data: owners } = await admin
        .from('organization_members')
        .select('email')
        .eq('organization_id', reqRow.organization_id)
        .eq('role', 'owner');

      const tplMap: Record<string, { key: 'org_approved' | 'org_rejected' | 'org_more_info'; subj: string; msg: string }> = {
        approved: { key: 'org_approved', subj: 'CalcuLar — Seu cadastro foi aprovado!', msg: `O acesso da sua empresa ao plano ${reqRow.requested_plan_code} foi liberado. Você já pode usar todos os recursos contratados.` },
        rejected: { key: 'org_rejected', subj: 'CalcuLar — Atualização sobre sua solicitação de acesso', msg: `Sua solicitação não foi aprovada no momento. Motivo: ${reason}` },
        more_info_requested: { key: 'org_more_info', subj: 'CalcuLar — Precisamos de informações adicionais', msg: `Para concluir a liberação do seu cadastro, envie as informações solicitadas: ${reason}` }
      };
      const info = tplMap[decision];
      for (const ow of owners || []) {
        if (ow.email) {
          await enqueuePlatformEmail(admin, {
            organizationId: reqRow.organization_id,
            recipientEmail: ow.email,
            templateKey: info.key,
            subject: info.subj,
            bodyPreview: info.msg
          });
        }
      }

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: `master_access_request_${decision}`,
        entityType: 'organization_access_requests', entityId: reqId,
        targetOrganizationId: reqRow.organization_id, reason: reason || 'Aprovado', ip, userAgent
      });
      return jsonResponse({ ok: true, message: `Solicitação atualizada para "${decision}" e cliente notificado.` });
    }

    if (action === 'set_org_module_override') {
      const orgId = String(body.organization_id || '').trim();
      const moduleKey = String(body.module_key || '').trim();
      const effect = body.effect === 'deny' ? 'deny' : 'allow';
      const expiresAt = body.expires_at ? String(body.expires_at) : null;
      const reason = String(body.reason || '').trim();
      if (!orgId || !moduleKey || reason.length < 3) {
        return jsonResponse({ error: 'Empresa, módulo e motivo (mín. 3 caracteres) são obrigatórios.' }, 400);
      }

      const { data: saved, error: ovErr } = await admin
        .from('organization_module_overrides')
        .upsert({
          organization_id: orgId,
          module_key: moduleKey,
          effect,
          expires_at: expiresAt,
          reason,
          created_by: user.id
        }, { onConflict: 'organization_id,module_key' })
        .select()
        .single();

      if (ovErr) return jsonResponse({ error: ovErr.message }, 400);

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'master_set_module_override',
        entityType: 'organization_module_overrides', entityId: saved.id,
        targetOrganizationId: orgId, reason, metadata: { module_key: moduleKey, effect, expires_at: expiresAt }, ip, userAgent
      });
      return jsonResponse({ ok: true, override: saved });
    }

    if (action === 'remove_org_module_override') {
      const ovId = String(body.override_id || '').trim();
      const reason = String(body.reason || 'Remoção de ajuste excepcional de módulo').trim();
      if (!ovId) return jsonResponse({ error: 'override_id obrigatório.' }, 400);
      const { data: old } = await admin.from('organization_module_overrides').delete().eq('id', ovId).select().maybeSingle();
      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'master_remove_module_override',
        entityType: 'organization_module_overrides', entityId: ovId,
        targetOrganizationId: old?.organization_id || null, reason, metadata: old || {}, ip, userAgent
      });
      return jsonResponse({ ok: true });
    }

    if (action === 'update_platform_settings') {
      const patch: Record<string, unknown> = { updated_by: user.id };
      if (typeof body.require_manual_org_approval === 'boolean') patch.require_manual_org_approval = body.require_manual_org_approval;
      if (body.support_hours_json && typeof body.support_hours_json === 'object') patch.support_hours_json = body.support_hours_json;
      if (body.support_sla_first_response_hours) patch.support_sla_first_response_hours = Number(body.support_sla_first_response_hours);
      if (body.support_sla_resolution_hours) patch.support_sla_resolution_hours = Number(body.support_sla_resolution_hours);
      if (['disabled', 'local_search', 'external_ai'].includes(body.help_assistant_mode)) patch.help_assistant_mode = body.help_assistant_mode;
      if (body.help_assistant_ai_provider === null || ['openai', 'gemini'].includes(body.help_assistant_ai_provider)) patch.help_assistant_ai_provider = body.help_assistant_ai_provider;
      if (body.help_assistant_monthly_limit) patch.help_assistant_monthly_limit = Number(body.help_assistant_monthly_limit);
      if (body.access_log_retention_days) patch.access_log_retention_days = Number(body.access_log_retention_days);
      if (body.support_retention_days) patch.support_retention_days = Number(body.support_retention_days);
      if (body.master_session_max_minutes) patch.master_session_max_minutes = Math.max(15, Math.min(480, Number(body.master_session_max_minutes)));
      if (body.ai_conversation_retention_days) patch.ai_conversation_retention_days = Math.max(30, Math.min(1825, Number(body.ai_conversation_retention_days)));

      const { data: saved, error: sErr } = await admin.from('platform_settings').update(patch).eq('id', 1).select().single();
      if (sErr) return jsonResponse({ error: sErr.message }, 400);

      await writeAuditLog(admin, {
        adminUserId: user.id, adminEmail: user.email, action: 'master_update_platform_settings',
        entityType: 'platform_settings', entityId: '1',
        reason: String(body.reason || 'Atualização de configurações globais da plataforma.'),
        metadata: patch, ip, userAgent
      });
      return jsonResponse({ ok: true, settings: saved });
    }

    if (action === 'manage_platform_staff') {
      const op = String(body.op || '').trim();
      const targetEmail = String(body.email || '').trim().toLowerCase();
      const targetRole = body.role === 'super_admin' ? 'super_admin' : 'support_agent';
      const reason = String(body.reason || '').trim();
      if (!targetEmail.includes('@') || reason.length < 3) {
        return jsonResponse({ error: 'E-mail válido e motivo (mín. 3 caracteres) são obrigatórios.' }, 400);
      }

      if (op === 'upsert') {
        const { data: usersList } = await admin.auth.admin.listUsers({ page: 1, perPage: 500 });
        const foundUser = (usersList?.users || []).find((u) => String(u.email || '').toLowerCase() === targetEmail);
        if (!foundUser) {
          return jsonResponse({ error: 'Usuário ainda não possui conta cadastrada no CalcuLar. Peça para criar a conta primeiro.' }, 404);
        }
        await admin.from('platform_admins').upsert({
          user_id: foundUser.id,
          email: targetEmail,
          role: targetRole,
          active: true,
          created_by: user.id,
          notes: reason
        }, { onConflict: 'user_id' });
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_grant_staff_role',
          entityType: 'platform_admins', entityId: foundUser.id, targetUserId: foundUser.id,
          reason, metadata: { email: targetEmail, role: targetRole }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `${targetEmail} autorizado como ${targetRole} (2FA obrigatório no próximo acesso).` });
      }

      if (op === 'revoke') {
        if (targetEmail === user.email.toLowerCase()) {
          return jsonResponse({ error: 'Você não pode revogar seu próprio acesso de super administrador.' }, 400);
        }
        await admin.from('platform_admins').update({ active: false }).ilike('email', targetEmail);
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_revoke_staff_role',
          entityType: 'platform_admins', entityId: targetEmail, reason, metadata: { email: targetEmail }, ip, userAgent
        });
        return jsonResponse({ ok: true, message: `Acesso administrativo de ${targetEmail} revogado.` });
      }

      return jsonResponse({ error: 'Operação de equipe inválida.' }, 400);
    }

    return jsonResponse({ error: `Ação "${action}" desconhecida.` }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Erro interno no Painel Master.' }, 500);
  }
});
