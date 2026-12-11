// Edge Function: billing-checkout-gateway
// Cria/altera assinaturas recorrentes (Cartão, Pix e Boleto) no provedor configurado
// (Asaas padrão, extensível para Stripe, Mercado Pago e Pagar.me).
// Chaves secretas ficam exclusivamente nos Secrets do Supabase (nunca no navegador).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import type { BillingProvider, BillingCycle, BillingPaymentMethod } from '../_shared/billing-adapters/types.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

async function createAsaasSubscription(params: {
  orgName: string;
  email: string;
  amountCents: number;
  cycle: BillingCycle;
  paymentMethod: BillingPaymentMethod;
  planName: string;
  orgId: string;
  trialDays: number;
}) {
  const apiKey = Deno.env.get('ASAAS_API_KEY');
  const baseUrl = Deno.env.get('ASAAS_BASE_URL') || 'https://sandbox.asaas.com/api/v3';
  if (!apiKey) {
    return {
      configured: false,
      message: 'Provedor Asaas aguardando configuração do secret ASAAS_API_KEY no servidor. Assinatura registrada em teste gratuito.'
    };
  }

  const billingType = params.paymentMethod === 'credit_card' ? 'CREDIT_CARD' : params.paymentMethod === 'boleto' ? 'BOLETO' : 'PIX';
  const nextDue = new Date(Date.now() + Math.max(0, params.trialDays) * 86400000).toISOString().slice(0, 10);

  const custRes = await fetch(`${baseUrl}/customers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', access_token: apiKey },
    body: JSON.stringify({ name: params.orgName, email: params.email, externalReference: params.orgId })
  });
  const cust = await custRes.json();
  if (!custRes.ok || !cust?.id) {
    throw new Error('Falha ao criar cliente no gateway de pagamento.');
  }

  const subRes = await fetch(`${baseUrl}/subscriptions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', access_token: apiKey },
    body: JSON.stringify({
      customer: cust.id,
      billingType,
      value: Number((params.amountCents / 100).toFixed(2)),
      nextDueDate: nextDue,
      cycle: params.cycle === 'annual' ? 'YEARLY' : 'MONTHLY',
      description: `CalcuLar — Plano ${params.planName}`,
      externalReference: params.orgId
    })
  });
  const sub = await subRes.json();
  if (!subRes.ok || !sub?.id) {
    throw new Error('Falha ao criar assinatura recorrente no gateway.');
  }

  return {
    configured: true,
    providerCustomerId: String(cust.id),
    providerSubscriptionId: String(sub.id),
    checkoutUrl: sub.invoiceUrl || null,
    message: 'Assinatura criada com sucesso no provedor.'
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const authHeader = req.headers.get('Authorization') || '';

    const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) return json({ error: 'Não autenticado.' }, 401);

    const body = await req.json();
    const orgId = String(body.organization_id || '');
    const planCode = String(body.plan_code || '');
    const billingCycle: BillingCycle = body.billing_cycle === 'annual' ? 'annual' : 'monthly';
    const paymentMethod: BillingPaymentMethod = ['credit_card', 'pix', 'boleto'].includes(body.payment_method) ? body.payment_method : 'pix';
    const provider: BillingProvider = ['asaas', 'stripe', 'mercadopago', 'pagarme'].includes(body.provider) ? body.provider : 'asaas';

    const admin = createClient(supabaseUrl, serviceRoleKey);

    // Verifica se o usuário é owner/admin da empresa
    const { data: membership } = await admin
      .from('organization_members')
      .select('role')
      .eq('organization_id', orgId)
      .eq('user_id', userData.user.id)
      .maybeSingle();

    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      return json({ error: 'Somente proprietário ou administrador pode gerenciar a assinatura.' }, 403);
    }

    const { data: plan } = await admin.from('subscription_plans').select('*').eq('code', planCode).maybeSingle();
    if (!plan) return json({ error: 'Plano não encontrado.' }, 404);
    if (plan.contact_only) return json({ error: 'O plano Master é contratado diretamente com a equipe comercial.' }, 400);

    const { data: org } = await admin.from('organizations').select('name').eq('id', orgId).maybeSingle();
    const amountCents = Number(billingCycle === 'annual' ? plan.annual_price_cents : plan.monthly_price_cents) || 0;

    let gatewayRes: { configured: boolean; providerCustomerId?: string; providerSubscriptionId?: string; checkoutUrl?: string | null; message: string } = {
      configured: false,
      message: `Adaptador ${provider} pronto no servidor; configure o secret do provedor para ativar cobrança real.`
    };

    if (provider === 'asaas' && amountCents > 0) {
      gatewayRes = await createAsaasSubscription({
        orgName: org?.name || 'Empresa CalcuLar',
        email: userData.user.email || '',
        amountCents,
        cycle: billingCycle,
        paymentMethod,
        planName: plan.name,
        orgId,
        trialDays: Number(plan.trial_days ?? 3)
      });
    }

    const now = Date.now();
    const trialEnds = new Date(now + Math.max(0, Number(plan.trial_days ?? 3)) * 86400000).toISOString();

    await admin.from('organization_subscriptions').upsert({
      organization_id: orgId,
      plan_code: plan.code,
      billing_cycle: billingCycle,
      status: Number(plan.trial_days ?? 3) > 0 ? 'trialing' : 'active',
      payment_method: paymentMethod,
      provider,
      provider_customer_id: gatewayRes.providerCustomerId || null,
      provider_subscription_id: gatewayRes.providerSubscriptionId || null,
      trial_ends_at: trialEnds,
      current_period_start: new Date(now).toISOString(),
      current_period_end: trialEnds,
      cancel_at_period_end: false,
      updated_at: new Date().toISOString()
    }, { onConflict: 'organization_id' });

    return json({
      ok: true,
      configured: gatewayRes.configured,
      checkout_url: gatewayRes.checkoutUrl || null,
      message: gatewayRes.message
    });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : 'Erro interno no checkout.' }, 500);
  }
});
