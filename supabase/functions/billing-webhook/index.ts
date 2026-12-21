// Edge Function: billing-webhook
// Endpoint público para notificações do Mercado Pago (Sandbox e Produção):
// 1. Validação obrigatória da assinatura oficial x-signature (HMAC-SHA256 + manifest);
// 2. Resposta rápida e processamento idempotente via billing_webhook_events(provider, event_id);
// 3. Consulta obrigatória na API do Mercado Pago (GET /v1/payments/{id}, /preapproval/{id},
//    /authorized_payments/{id}) antes de alterar qualquer estado no banco;
// 4. Mapeamento oficial de status + régua gradual de inadimplência (3d leitura / 7d bloqueio);
// 5. E-mails automáticos ao cliente e alerta ao super administrador em caso de falha.
// Nenhum dado de cartão é armazenado em banco ou logs.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  getMpConfig,
  constantTimeEqual,
  validateMpWebhookSignature,
  getMpPayment,
  getMpPreapproval,
  getMpAuthorizedPayment,
  mapMpStatusToCalcular
} from '../_shared/billing-adapters/mercadopago.ts';
import { sanitizeForLog, enqueuePlatformEmail } from '../_shared/platform-auth.ts';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function parseExternalRef(ref: string | null | undefined): {
  orgId: string | null;
  planCode: string | null;
  cycle: 'monthly' | 'annual' | null;
  paymentMethod: 'credit_card' | 'credit_card_installments' | 'pix' | 'boleto' | null;
} {
  if (!ref) return { orgId: null, planCode: null, cycle: null, paymentMethod: null };
  const parts = String(ref).split('|');
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return {
    orgId: uuidRegex.test(parts[0] || '') ? parts[0] : null,
    planCode: ['corretor', 'empresas', 'master'].includes(parts[1] || '') ? parts[1] : null,
    cycle: parts[2] === 'annual' ? 'annual' : parts[2] === 'monthly' ? 'monthly' : null,
    paymentMethod: ['credit_card', 'credit_card_installments', 'pix', 'boleto'].includes(parts[3] || '')
      ? (parts[3] as 'credit_card' | 'credit_card_installments' | 'pix' | 'boleto')
      : null
  };
}

function inferMethodFromMp(paymentTypeId: string | null | undefined, paymentMethodId: string | null | undefined): 'credit_card' | 'pix' | 'boleto' {
  const pm = String(paymentMethodId || '').toLowerCase();
  const pt = String(paymentTypeId || '').toLowerCase();
  if (pm === 'pix' || pt === 'bank_transfer') return 'pix';
  if (pt === 'ticket' || pm.includes('bolbradesco') || pm.includes('pec') || pm.includes('boleto')) return 'boleto';
  return 'credit_card';
}

function computeNextStatusFromDays(pastDueSinceIso: string, policy?: Record<string, number> | null): 'past_due' | 'read_only' | 'restricted' {
  const days = Math.max(1, Math.floor((Date.now() - new Date(pastDueSinceIso).getTime()) / 86400000));
  const readonlyDays = Number(policy?.readonly_days ?? 3);
  const restrictDays = Number(policy?.restrict_days ?? 7);
  if (days >= restrictDays) return 'restricted';
  if (days >= readonlyDays) return 'read_only';
  return 'past_due';
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(supabaseUrl, serviceRoleKey);

  const url = new URL(req.url);
  const provider = (url.searchParams.get('provider') || 'mercadopago').toLowerCase();
  const mpCfg = getMpConfig();

  let payload: Record<string, unknown> = {};
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'Payload JSON inválido.' }, 400);
  }

  const dataObj = (payload.data as Record<string, unknown>) || {};
  const dataId = String(url.searchParams.get('data.id') || url.searchParams.get('id') || dataObj.id || payload.id || '').trim();
  const xSignature = req.headers.get('x-signature');
  const xRequestId = req.headers.get('x-request-id');

  // 1. Validação obrigatória da assinatura por provedor
  let signatureValid = false;
  let sigReason = 'Assinatura inválida.';

  if (provider === 'mercadopago') {
    const check = await validateMpWebhookSignature({
      xSignature,
      xRequestId,
      dataId,
      secret: mpCfg.webhookSecret
    });
    signatureValid = check.valid;
    sigReason = check.reason || sigReason;
  } else if (provider === 'asaas') {
    const expected = Deno.env.get('ASAAS_WEBHOOK_TOKEN') || '';
    const received = req.headers.get('asaas-access-token') || '';
    signatureValid = Boolean(expected) && constantTimeEqual(expected, received);
  } else {
    const expected = Deno.env.get('BILLING_WEBHOOK_SECRET') || '';
    const received = req.headers.get('x-billing-webhook-secret') || '';
    signatureValid = Boolean(expected) && constantTimeEqual(expected, received);
  }

  if (!signatureValid) {
    // Registra tentativa rejeitada para auditoria no Painel Master
    await admin.from('billing_webhook_events').insert({
      provider,
      mp_environment: mpCfg.environment,
      event_id: `invalid_${xRequestId || Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      event_type: String(payload.type || payload.topic || payload.action || 'SIGNATURE_REJECTED'),
      resource_id: dataId || null,
      x_request_id: xRequestId || null,
      signature_valid: false,
      status: 'failed',
      http_status: 401,
      error_message: sigReason,
      payload_sanitized: sanitizeForLog(payload)
    }).catch(() => {});

    return json({ error: 'Assinatura de webhook inválida ou ausente.' }, 401);
  }

  const rawTopic = String(payload.type || url.searchParams.get('type') || payload.topic || url.searchParams.get('topic') || 'payment').toLowerCase();
  const rawAction = String(payload.action || rawTopic).toLowerCase();
  const eventId = String(payload.id || `${rawTopic}:${dataId}:${rawAction}` || `${provider}_${Date.now()}`);

  // 2. Idempotência: se (provider, event_id) já foi recebido, retorna 200 sem reprocessar
  const { error: insertErr } = await admin.from('billing_webhook_events').insert({
    provider,
    mp_environment: mpCfg.environment,
    event_id: eventId,
    event_type: `${rawTopic}${payload.action ? `:${payload.action}` : ''}`,
    resource_id: dataId || null,
    x_request_id: xRequestId || null,
    signature_valid: true,
    status: 'received',
    http_status: 200,
    payload_sanitized: sanitizeForLog({
      id: payload.id,
      type: payload.type,
      action: payload.action,
      live_mode: payload.live_mode,
      data_id: dataId
    })
  });

  if (insertErr && insertErr.code === '23505') {
    return json({ ok: true, idempotent_skip: true });
  }
  if (insertErr) {
    return json({ error: 'Falha ao registrar evento de idempotência.' }, 500);
  }

  try {
    if (provider === 'mercadopago') {
      if (!mpCfg.configured) {
        await admin.from('billing_webhook_events').update({
          status: 'ignored',
          error_message: 'MP Access Token ausente para consultar recurso na API.',
          processed_at: new Date().toISOString()
        }).eq('provider', provider).eq('event_id', eventId);
        return json({ ok: true, ignored: true, reason: 'mp_token_not_configured' });
      }

      const nowIso = new Date().toISOString();
      let orgId: string | null = null;
      let mpStatus = '';
      let mpStatusDetail = '';
      let amountCents = 0;
      let paymentMethod: 'credit_card' | 'credit_card_installments' | 'pix' | 'boleto' = 'credit_card';
      let planCode: string | null = null;
      let cycle: 'monthly' | 'annual' | null = null;
      let mpPreapprovalId: string | null = null;
      let mpPaymentId: string | null = null;
      let mpAuthorizedPaymentId: string | null = null;
      let mpSemaphore: string | null = null;
      let payerEmail: string | null = null;
      let topicKind: 'payment' | 'subscription_preapproval' | 'subscription_authorized_payment' = 'payment';

      // 3. Consulta obrigatória à API do Mercado Pago (fonte da verdade)
      if (rawTopic.includes('preapproval')) {
        topicKind = 'subscription_preapproval';
        const pre = await getMpPreapproval(mpCfg, dataId);
        mpPreapprovalId = String(pre.id || dataId);
        mpStatus = String(pre.status || '');
        mpSemaphore = pre.summarized?.semaphore ? String(pre.summarized.semaphore) : null;
        payerEmail = pre.payer_email ? String(pre.payer_email) : null;
        const parsed = parseExternalRef(pre.external_reference);
        orgId = parsed.orgId;
        planCode = parsed.planCode;
        cycle = parsed.cycle;
        paymentMethod = 'credit_card';
        if (pre.auto_recurring?.transaction_amount) {
          amountCents = Math.round(Number(pre.auto_recurring.transaction_amount) * 100);
        }
      } else if (rawTopic.includes('authorized_payment')) {
        topicKind = 'subscription_authorized_payment';
        const authPay = await getMpAuthorizedPayment(mpCfg, dataId);
        mpAuthorizedPaymentId = String(authPay.id || dataId);
        mpPreapprovalId = authPay.preapproval_id ? String(authPay.preapproval_id) : null;
        mpPaymentId = authPay.payment?.id ? String(authPay.payment.id) : null;
        mpStatus = String(authPay.payment?.status || authPay.status || '');
        mpStatusDetail = String(authPay.payment?.status_detail || '');
        amountCents = Math.round(Number(authPay.transaction_amount || 0) * 100);
        const parsed = parseExternalRef(authPay.external_reference);
        orgId = parsed.orgId;
        planCode = parsed.planCode;
        cycle = parsed.cycle;
      } else {
        topicKind = 'payment';
        const pay = await getMpPayment(mpCfg, dataId);
        mpPaymentId = String(pay.id || dataId);
        mpStatus = String(pay.status || '');
        mpStatusDetail = String(pay.status_detail || '');
        amountCents = Math.round(Number(pay.transaction_amount || 0) * 100);
        paymentMethod = inferMethodFromMp(pay.payment_type_id, pay.payment_method_id);
        payerEmail = pay.payer?.email ? String(pay.payer.email) : null;
        const parsed = parseExternalRef(pay.external_reference);
        orgId = parsed.orgId;
        planCode = parsed.planCode;
        cycle = parsed.cycle;
        if (parsed.paymentMethod) paymentMethod = parsed.paymentMethod;
      }

      // Fallback para localizar orgId pelo mp_preapproval_id
      if (!orgId && mpPreapprovalId) {
        const { data: subByMp } = await admin
          .from('organization_subscriptions')
          .select('organization_id')
          .eq('mp_preapproval_id', mpPreapprovalId)
          .maybeSingle();
        orgId = subByMp?.organization_id || null;
      }

      if (orgId) {
        const { data: curSub } = await admin
          .from('organization_subscriptions')
          .select('*')
          .eq('organization_id', orgId)
          .maybeSingle();

        const mapped = mapMpStatusToCalcular({
          topic: topicKind,
          mpStatus,
          semaphore: mpSemaphore
        });

        const effCycle = cycle || curSub?.billing_cycle || 'monthly';
        const effPlan = planCode || curSub?.plan_code || 'empresas';
        const periodDays = effCycle === 'annual' ? 365 : 30;

        // Atualiza assinatura conforme mapeamento
        const subPatch: Record<string, unknown> = {
          provider: 'mercadopago',
          mp_environment: mpCfg.environment,
          updated_at: nowIso
        };
        if (mpPreapprovalId) subPatch.mp_preapproval_id = mpPreapprovalId;
        if (mpSemaphore) subPatch.mp_semaphore = mpSemaphore;
        if (payerEmail) subPatch.mp_payer_email = payerEmail;

        if (mapped.subscriptionStatus === 'active') {
          subPatch.status = 'active';
          subPatch.past_due_since = null;
          subPatch.cancel_at_period_end = false;
          subPatch.payment_method = paymentMethod;
          subPatch.plan_code = effPlan;
          subPatch.billing_cycle = effCycle;
          subPatch.current_period_start = nowIso;
          subPatch.current_period_end = new Date(Date.now() + periodDays * 86400000).toISOString();
          subPatch.next_billing_at = subPatch.current_period_end;
        } else if (mapped.subscriptionStatus === 'past_due') {
          const since = curSub?.past_due_since || nowIso;
          subPatch.past_due_since = since;
          subPatch.status = computeNextStatusFromDays(since, curSub?.delinquency_policy_json);
        } else if (mapped.subscriptionStatus === 'read_only') {
          subPatch.status = 'read_only';
          subPatch.past_due_since = curSub?.past_due_since || nowIso;
        } else if (mapped.subscriptionStatus === 'canceled') {
          subPatch.cancel_at_period_end = true;
          subPatch.canceled_at = curSub?.canceled_at || nowIso;
        }

        if (curSub) {
          await admin.from('organization_subscriptions').update(subPatch).eq('organization_id', orgId);
        }

        // Registra/atualiza fatura (sem dados de cartão)
        if (mapped.invoiceStatus !== 'none' && (mpPaymentId || mpAuthorizedPaymentId)) {
          const invKey = mpPaymentId || mpAuthorizedPaymentId!;
          const { data: existingInv } = await admin
            .from('subscription_invoices')
            .select('id')
            .eq('provider', 'mercadopago')
            .eq('provider_invoice_id', invKey)
            .maybeSingle();

          const invPayload: Record<string, unknown> = {
            organization_id: orgId,
            subscription_id: curSub?.id || null,
            plan_code: effPlan,
            billing_cycle: effCycle,
            amount_cents: amountCents,
            payment_method: paymentMethod,
            status: mapped.invoiceStatus,
            due_date: nowIso.slice(0, 10),
            paid_at: mapped.invoiceStatus === 'paid' ? nowIso : null,
            refunded_at: mapped.invoiceStatus === 'refunded' ? nowIso : null,
            provider: 'mercadopago',
            mp_environment: mpCfg.environment,
            provider_invoice_id: invKey,
            mp_payment_id: mpPaymentId,
            mp_authorized_payment_id: mpAuthorizedPaymentId,
            mp_status: mpStatus,
            mp_status_detail: mpStatusDetail || null,
            nf_status: mapped.invoiceStatus === 'paid' ? 'pending' : mapped.invoiceStatus === 'refunded' ? 'canceled' : 'not_required'
          };

          if (existingInv?.id) {
            await admin.from('subscription_invoices').update(invPayload).eq('id', existingInv.id);
          } else {
            await admin.from('subscription_invoices').insert(invPayload);
          }
        }

        // E-mails automáticos ao cliente
        const recipient = payerEmail || curSub?.mp_payer_email || '';
        if (recipient) {
          if (mapped.invoiceStatus === 'paid') {
            await enqueuePlatformEmail(admin, {
              organizationId: orgId,
              recipientEmail: recipient,
              templateKey: 'payment_approved',
              subject: 'CalcuLar — Pagamento aprovado e plano ativo',
              bodyPreview: `Seu pagamento (${paymentMethod.toUpperCase()}) foi aprovado no Mercado Pago e o plano ${effPlan} está ativo.`
            });
          } else if (mapped.invoiceStatus === 'overdue' || mapped.subscriptionStatus === 'past_due') {
            await enqueuePlatformEmail(admin, {
              organizationId: orgId,
              recipientEmail: recipient,
              templateKey: 'payment_failed',
              subject: 'CalcuLar — Falha no pagamento da assinatura',
              bodyPreview: 'Não conseguimos confirmar sua cobrança no Mercado Pago. Regularize em Planos CalcuLar para evitar entrada em modo somente leitura após 3 dias.'
            });
          } else if (mapped.invoiceStatus === 'refunded') {
            await enqueuePlatformEmail(admin, {
              organizationId: orgId,
              recipientEmail: recipient,
              templateKey: 'subscription_refunded',
              subject: 'CalcuLar — Estorno registrado',
              bodyPreview: 'Um estorno foi confirmado pelo Mercado Pago em sua assinatura CalcuLar.'
            });
          }
        }

        await admin.from('billing_webhook_events').update({
          organization_id: orgId,
          status: 'processed',
          processed_at: new Date().toISOString()
        }).eq('provider', provider).eq('event_id', eventId);
      } else {
        await admin.from('billing_webhook_events').update({
          status: 'ignored',
          error_message: 'external_reference sem organization_id reconhecido.',
          processed_at: new Date().toISOString()
        }).eq('provider', provider).eq('event_id', eventId);
      }
    } else {
      await admin.from('billing_webhook_events').update({
        status: 'processed',
        processed_at: new Date().toISOString()
      }).eq('provider', provider).eq('event_id', eventId);
    }

    return json({ ok: true, processed: true, environment: mpCfg.environment });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Erro interno ao processar webhook.';
    await admin.from('billing_webhook_events').update({
      status: 'failed',
      http_status: 500,
      error_message: errMsg
    }).eq('provider', provider).eq('event_id', eventId);

    // Alerta ao super administrador sobre falha de webhook
    const { data: superAdmins } = await admin
      .from('platform_admins')
      .select('email')
      .eq('active', true);

    for (const sa of superAdmins || []) {
      if (sa.email) {
        await enqueuePlatformEmail(admin, {
          recipientEmail: sa.email,
          templateKey: 'webhook_failure_alert',
          subject: `[CalcuLar Master] Falha no webhook ${provider} (${mpCfg.environment})`,
          bodyPreview: `Evento ${eventId} falhou ao processar: ${errMsg}`
        });
      }
    }

    return json({ error: 'Falha ao processar webhook.' }, 500);
  }
});
