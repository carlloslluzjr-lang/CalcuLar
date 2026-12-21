// Edge Function: billing-reconciliation
// Rotina diária (agendável por Cron/Supabase Schedule ou executada sob demanda
// pelo super administrador com 2FA):
// 1. Compara assinaturas do Mercado Pago com o banco do CalcuLar e corrige
//    divergências / webhooks perdidos;
// 2. Aplica a escalada da régua de inadimplência (1-2d aviso, 3-6d somente
//    leitura, 7+d bloqueio total) sem nunca apagar dados;
// 3. Enfileira lembretes de vencimento próximo (Pix/Boleto);
// 4. Executa retenção LGPD (anonimiza registros de acesso com > 180 dias).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  getMpConfig,
  getMpPreapproval,
  mapMpStatusToCalcular
} from '../_shared/billing-adapters/mercadopago.ts';
import {
  corsHeaders,
  jsonResponse,
  requireSuperAdmin,
  writeAuditLog,
  enqueuePlatformEmail
} from '../_shared/platform-auth.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const cronSecret = Deno.env.get('BILLING_RECONCILIATION_CRON_SECRET') || '';

  let admin = createClient(supabaseUrl, serviceRoleKey);
  let triggeredBy: string | null = null;
  let adminEmail: string | null = null;

  const receivedCron = req.headers.get('x-cron-secret') || '';
  if (cronSecret && receivedCron && receivedCron === cronSecret) {
    // Execução agendada autorizada
  } else {
    const auth = await requireSuperAdmin(req, { requireAal2: true });
    if (!auth.ok) return auth.response;
    admin = auth.ctx.admin;
    triggeredBy = auth.ctx.user.id;
    adminEmail = auth.ctx.user.email;
  }

  const mpCfg = getMpConfig();
  const { data: runRow } = await admin
    .from('billing_reconciliation_runs')
    .insert({
      mp_environment: mpCfg.environment,
      status: 'running',
      triggered_by: triggeredBy
    })
    .select()
    .single();

  const divergences: Array<Record<string, unknown>> = [];
  let checkedSubs = 0;
  let checkedPayments = 0;
  let autoFixed = 0;

  try {
    const { data: subs } = await admin
      .from('organization_subscriptions')
      .select('*')
      .order('updated_at', { ascending: false });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (const sub of subs || []) {
      checkedSubs++;

      // 1. Verifica expiração de cancelamento agendado ao fim do período pago
      if (sub.cancel_at_period_end && sub.status !== 'canceled' && sub.current_period_end && new Date(sub.current_period_end).getTime() <= nowMs) {
        await admin.from('organization_subscriptions').update({
          status: 'canceled',
          last_reconciled_at: nowIso
        }).eq('id', sub.id);
        autoFixed++;
        continue;
      }

      // 2. Conciliação ativa com a API do Mercado Pago (corrige webhooks perdidos)
      if (mpCfg.configured && sub.provider === 'mercadopago' && sub.mp_preapproval_id) {
        checkedPayments++;
        try {
          const mpSub = await getMpPreapproval(mpCfg, sub.mp_preapproval_id);
          const mapped = mapMpStatusToCalcular({
            topic: 'subscription_preapproval',
            mpStatus: String(mpSub.status || ''),
            semaphore: mpSub.summarized?.semaphore || null
          });

          if (mapped.subscriptionStatus !== 'unchanged' && mapped.subscriptionStatus !== sub.status) {
            divergences.push({
              organization_id: sub.organization_id,
              subscription_id: sub.id,
              mp_preapproval_id: sub.mp_preapproval_id,
              local_status: sub.status,
              mp_status: mpSub.status,
              expected_status: mapped.subscriptionStatus,
              action: 'auto_synced'
            });

            await admin.from('organization_subscriptions').update({
              status: mapped.subscriptionStatus,
              mp_semaphore: mpSub.summarized?.semaphore || null,
              past_due_since: mapped.clearPastDue ? null : (sub.past_due_since || nowIso),
              last_reconciled_at: nowIso
            }).eq('id', sub.id);
            autoFixed++;
          } else {
            await admin.from('organization_subscriptions').update({
              mp_semaphore: mpSub.summarized?.semaphore || null,
              last_reconciled_at: nowIso
            }).eq('id', sub.id);
          }
        } catch (err) {
          divergences.push({
            organization_id: sub.organization_id,
            subscription_id: sub.id,
            mp_preapproval_id: sub.mp_preapproval_id,
            error: err instanceof Error ? err.message : 'Erro ao consultar Mercado Pago.'
          });
        }
      }

      // 3. Escalada gradual da inadimplência (3d leitura, 7d bloqueio total, respeitando cortesia)
      const inCourtesy = sub.courtesy_until && new Date(sub.courtesy_until).getTime() >= nowMs;
      if (!inCourtesy && sub.past_due_since && ['past_due', 'read_only'].includes(sub.status)) {
        const days = Math.max(0, Math.floor((nowMs - new Date(sub.past_due_since).getTime()) / 86400000));
        const roDays = Number(sub.delinquency_policy_json?.readonly_days ?? 3);
        const resDays = Number(sub.delinquency_policy_json?.restrict_days ?? 7);
        const desired = days >= resDays ? 'restricted' : days >= roDays ? 'read_only' : 'past_due';
        if (desired !== sub.status) {
          await admin.from('organization_subscriptions').update({
            status: desired,
            last_reconciled_at: nowIso
          }).eq('id', sub.id);
          autoFixed++;
        }
      }

      // 4. Lembrete de vencimento próximo (Pix/Boleto/Cartão parcelado vencendo em até 3 dias)
      if (
        sub.status === 'active' &&
        ['pix', 'boleto', 'credit_card_installments'].includes(sub.payment_method || '') &&
        sub.current_period_end &&
        sub.mp_payer_email
      ) {
        const diffDays = Math.ceil((new Date(sub.current_period_end).getTime() - nowMs) / 86400000);
        if (diffDays === 3 || diffDays === 1) {
          const payLinkNote = sub.last_checkout_url ? ` Link direto: ${sub.last_checkout_url}` : '';
          await enqueuePlatformEmail(admin, {
            organizationId: sub.organization_id,
            recipientEmail: sub.mp_payer_email,
            templateKey: 'payment_due_soon',
            subject: `CalcuLar — Sua assinatura vence em ${diffDays} dia(s)`,
            bodyPreview: `Renove seu plano ${sub.plan_code} via ${String(sub.payment_method).toUpperCase()} em Planos CalcuLar antes de ${sub.current_period_end.slice(0, 10)}.${payLinkNote}`
          });
        }
      }
    }

    // 5. Retenção LGPD automática (acessos > 180 dias e suporte > 365 dias)
    let lgpdAnonymized = 0;
    let lgpdSupportAnonymized = 0;
    const { data: anonCount } = await admin.rpc('anonymize_expired_access_logs');
    if (typeof anonCount === 'number') lgpdAnonymized = anonCount;
    const { data: supAnonCount } = await admin.rpc('anonymize_expired_support_records');
    if (typeof supAnonCount === 'number') lgpdSupportAnonymized = supAnonCount;

    const finalStatus = divergences.length > 0 ? 'completed_with_divergences' : 'completed';
    if (runRow?.id) {
      await admin.from('billing_reconciliation_runs').update({
        finished_at: new Date().toISOString(),
        status: finalStatus,
        checked_subscriptions: checkedSubs,
        checked_payments: checkedPayments,
        divergences_found: divergences.length,
        auto_fixed_count: autoFixed,
        divergences_json: divergences
      }).eq('id', runRow.id);
    }

    if (triggeredBy) {
      await writeAuditLog(admin, {
        adminUserId: triggeredBy,
        adminEmail,
        action: 'run_billing_reconciliation',
        entityType: 'billing_reconciliation_runs',
        entityId: runRow?.id || null,
        metadata: {
          mp_environment: mpCfg.environment,
          checked_subscriptions: checkedSubs,
          divergences_found: divergences.length,
          auto_fixed_count: autoFixed,
          lgpd_anonymized: lgpdAnonymized
        }
      });
    }

    return jsonResponse({
      ok: true,
      mp_environment: mpCfg.environment,
      mp_configured: mpCfg.configured,
      status: finalStatus,
      checked_subscriptions: checkedSubs,
      checked_payments: checkedPayments,
      divergences_found: divergences.length,
      auto_fixed_count: autoFixed,
      lgpd_anonymized: lgpdAnonymized,
      divergences
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Erro na conciliação diária.';
    if (runRow?.id) {
      await admin.from('billing_reconciliation_runs').update({
        finished_at: new Date().toISOString(),
        status: 'failed',
        error_message: errMsg
      }).eq('id', runRow.id);
    }
    return jsonResponse({ error: errMsg }, 500);
  }
});
