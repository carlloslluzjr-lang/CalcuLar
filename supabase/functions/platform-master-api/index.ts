// Edge Function: platform-master-api
// API oficial do Painel Master do CalcuLar.
// Exige super administrador ativo em platform_admins + 2FA verificado (aal2)
// e respeita restrição opcional de IP. Todas as ações de escrita gravam na
// trilha imutável platform_audit_logs. Nunca retorna senhas ou segredos.

import {
  corsHeaders,
  jsonResponse,
  requireSuperAdmin,
  writeAuditLog,
  enqueuePlatformEmail
} from '../_shared/platform-auth.ts';
import {
  getMpConfig,
  getMpPreapproval,
  updateMpPreapproval,
  createMpCheckoutPreference
} from '../_shared/billing-adapters/mercadopago.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  const auth = await requireSuperAdmin(req, { requireAal2: true });
  if (!auth.ok) return auth.response;

  const { admin, user, ip, userAgent, adminRow } = auth.ctx;
  const mpCfg = getMpConfig();

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'overview').trim();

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
          redirectTo: `${mpCfg.appBaseUrl}/app.html?type=recovery`
        });
        if (recErr) return jsonResponse({ error: recErr.message }, 400);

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
      const mode = body.mode === 'write_confirmed' ? 'write_confirmed' : 'read_only';
      const reason = String(body.reason || '').trim();
      const notifyOwner = Boolean(body.notify_owner);
      const durationMin = Math.min(60, Math.max(5, Number(body.duration_minutes || 30)));

      if (!orgId) return jsonResponse({ error: 'organization_id obrigatório.' }, 400);
      if (reason.length < 5) return jsonResponse({ error: 'Informe um motivo detalhado (mínimo 5 caracteres) para iniciar o modo "ver como".' }, 400);
      if (mode === 'write_confirmed' && !body.confirm_write_risk) {
        return jsonResponse({ error: 'Confirmação extra obrigatória para modo de edição.' }, 400);
      }

      const { data: targetOrg } = await admin.from('organizations').select('id, name').eq('id', orgId).single();
      if (!targetOrg) return jsonResponse({ error: 'Empresa alvo não encontrada.' }, 404);

      const expiresAt = new Date(Date.now() + durationMin * 60 * 1000).toISOString();
      const { data: impSession, error: impErr } = await admin
        .from('support_impersonation_sessions')
        .insert({
          admin_user_id: user.id,
          target_organization_id: orgId,
          target_user_id: targetUserId,
          mode,
          reason,
          notify_owner: notifyOwner,
          expires_at: expiresAt,
          ip_address: ip,
          user_agent: userAgent
        })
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

    return jsonResponse({ error: `Ação "${action}" desconhecida.` }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Erro interno no Painel Master.' }, 500);
  }
});
