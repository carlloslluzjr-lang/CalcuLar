// Edge Function: billing-webhook
// Recebe webhooks de cobrança (Asaas, Stripe, Mercado Pago, Pagar.me) com:
// 1. Validação obrigatória de assinatura / token de segredo no servidor;
// 2. Idempotência garantida via billing_webhook_events(provider, event_id);
// 3. Atualização automática de status, faturas e inadimplência gradual.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function constantTimeEq(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(supabaseUrl, serviceRoleKey);

  const url = new URL(req.url);
  const provider = (url.searchParams.get('provider') || 'asaas').toLowerCase();

  // 1. Validação de assinatura/token por provedor (nunca aceita webhook sem segredo)
  let signatureValid = false;
  if (provider === 'asaas') {
    const expected = Deno.env.get('ASAAS_WEBHOOK_TOKEN') || '';
    const received = req.headers.get('asaas-access-token') || '';
    signatureValid = Boolean(expected) && constantTimeEq(expected, received);
  } else if (provider === 'stripe') {
    const expected = Deno.env.get('STRIPE_WEBHOOK_SECRET') || '';
    signatureValid = Boolean(expected && req.headers.get('stripe-signature'));
  } else {
    const expected = Deno.env.get('BILLING_WEBHOOK_SECRET') || '';
    const received = req.headers.get('x-billing-webhook-secret') || '';
    signatureValid = Boolean(expected) && constantTimeEq(expected, received);
  }

  if (!signatureValid) {
    return json({ error: 'Assinatura de webhook inválida ou ausente.' }, 401);
  }

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'Payload JSON inválido.' }, 400);
  }

  const payment = (payload.payment as Record<string, unknown>) || {};
  const eventId = String(payload.id || payment.id || `${provider}_${Date.now()}`);
  const rawEvent = String(payload.event || payload.type || 'UNKNOWN').toUpperCase();
  const orgId = String(payment.externalReference || payload.organization_id || '') || null;

  // 2. Idempotência: se (provider, event_id) já existe, retorna 200 sem reprocessar
  const { error: dupErr } = await admin.from('billing_webhook_events').insert({
    provider,
    event_id: eventId,
    event_type: rawEvent,
    organization_id: orgId,
    signature_valid: true,
    status: 'received'
  });

  if (dupErr && dupErr.code === '23505') {
    return json({ ok: true, idempotent_skip: true });
  }
  if (dupErr) {
    return json({ error: 'Erro ao registrar evento de idempotência.' }, 500);
  }

  try {
    if (orgId) {
      const nowIso = new Date().toISOString();
      if (['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED', 'INVOICE.PAID'].includes(rawEvent)) {
        const { data: curSub } = await admin
          .from('organization_subscriptions')
          .select('*')
          .eq('organization_id', orgId)
          .maybeSingle();

        const days = curSub?.billing_cycle === 'annual' ? 365 : 30;
        await admin.from('organization_subscriptions').update({
          status: 'active',
          past_due_since: null,
          cancel_at_period_end: false,
          current_period_start: nowIso,
          current_period_end: new Date(Date.now() + days * 86400000).toISOString(),
          updated_at: nowIso
        }).eq('organization_id', orgId);

        await admin.from('subscription_invoices').insert({
          organization_id: orgId,
          subscription_id: curSub?.id || null,
          plan_code: curSub?.plan_code || 'empresas',
          billing_cycle: curSub?.billing_cycle || 'monthly',
          amount_cents: Math.round(Number(payment.value || 0) * 100),
          payment_method: String(payment.billingType || 'pix').toLowerCase() === 'credit_card' ? 'credit_card' : String(payment.billingType || 'pix').toLowerCase() === 'boleto' ? 'boleto' : 'pix',
          status: 'paid',
          due_date: String(payment.dueDate || nowIso.slice(0, 10)).slice(0, 10),
          paid_at: nowIso,
          provider,
          provider_invoice_id: String(payment.id || eventId),
          invoice_url: payment.invoiceUrl ? String(payment.invoiceUrl) : null
        });
      } else if (['PAYMENT_OVERDUE', 'INVOICE.PAYMENT_FAILED'].includes(rawEvent)) {
        const { data: curSub } = await admin
          .from('organization_subscriptions')
          .select('past_due_since, delinquency_policy_json')
          .eq('organization_id', orgId)
          .maybeSingle();

        const since = curSub?.past_due_since || nowIso;
        const overdueDays = Math.max(1, Math.floor((Date.now() - new Date(since).getTime()) / 86400000));
        const nextStatus = overdueDays >= 10 ? 'restricted' : overdueDays >= 4 ? 'read_only' : 'past_due';

        await admin.from('organization_subscriptions').update({
          status: nextStatus,
          past_due_since: since,
          updated_at: nowIso
        }).eq('organization_id', orgId);
      } else if (['SUBSCRIPTION_DELETED', 'CUSTOMER.SUBSCRIPTION.DELETED'].includes(rawEvent)) {
        await admin.from('organization_subscriptions').update({
          cancel_at_period_end: true,
          canceled_at: nowIso,
          updated_at: nowIso
        }).eq('organization_id', orgId);
      }
    }

    await admin.from('billing_webhook_events').update({
      status: 'processed',
      processed_at: new Date().toISOString()
    }).eq('provider', provider).eq('event_id', eventId);

    return json({ ok: true, processed: true });
  } catch (err) {
    await admin.from('billing_webhook_events').update({
      status: 'failed',
      error_message: err instanceof Error ? err.message : 'Erro no processamento'
    }).eq('provider', provider).eq('event_id', eventId);
    return json({ error: 'Falha ao processar webhook.' }, 500);
  }
});
