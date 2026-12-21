// Adaptador oficial do Mercado Pago Brasil (Sandbox e Produção separados por secrets).
// Documentação verificada: Mercado Pago Developers Brasil
// - Assinaturas recorrentes (Cartão de Crédito): POST /preapproval, PUT /preapproval/{id}, GET /preapproval/{id}
// - Checkout Pro hospedado (Pix, Boleto e pagamento por ciclo): POST /checkout/preferences
// - Pagamentos e Estornos: GET /v1/payments/{id}, GET /authorized_payments/{id}, POST /v1/payments/{id}/refunds
// - Validação de Webhook oficial: x-signature (ts, v1) + manifest "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" HMAC-SHA256
//
// Nenhuma chave secreta ou dado de cartão transita pelo navegador ou é salvo no banco.

import type { BillingCycle, BillingPaymentMethod } from './types.ts';

export type MpEnvironment = 'sandbox' | 'production';

export interface MpRuntimeConfig {
  environment: MpEnvironment;
  accessToken: string;
  webhookSecret: string;
  appBaseUrl: string;
  configured: boolean;
}

const MP_API_BASE = 'https://api.mercadopago.com';

export function getMpConfig(): MpRuntimeConfig {
  const rawEnv = (Deno.env.get('MP_ENV') || 'sandbox').toLowerCase().trim();
  const environment: MpEnvironment = rawEnv === 'production' ? 'production' : 'sandbox';

  const accessToken =
    environment === 'production'
      ? (Deno.env.get('MP_PROD_ACCESS_TOKEN') || '').trim()
      : (Deno.env.get('MP_SANDBOX_ACCESS_TOKEN') || Deno.env.get('MERCADOPAGO_ACCESS_TOKEN') || '').trim();

  const webhookSecret =
    environment === 'production'
      ? (Deno.env.get('MP_PROD_WEBHOOK_SECRET') || '').trim()
      : (Deno.env.get('MP_SANDBOX_WEBHOOK_SECRET') || Deno.env.get('MERCADOPAGO_WEBHOOK_SECRET') || '').trim();

  const appBaseUrl = (Deno.env.get('APP_PUBLIC_URL') || 'https://calcular-nine-sigma.vercel.app').replace(/\/+$/, '');

  return {
    environment,
    accessToken,
    webhookSecret,
    appBaseUrl,
    configured: Boolean(accessToken)
  };
}

export function roundBrlFromCents(amountCents: number): number {
  return Math.round(Number(amountCents || 0)) / 100;
}

export function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function buildMpWebhookManifest(params: {
  dataId?: string | null;
  xRequestId?: string | null;
  ts?: string | null;
}): string {
  const parts: string[] = [];
  if (params.dataId) {
    // Regra oficial MP: data.id alfanumérico deve estar em minúsculas
    parts.push(`id:${String(params.dataId).toLowerCase()};`);
  }
  if (params.xRequestId) {
    parts.push(`request-id:${String(params.xRequestId)};`);
  }
  if (params.ts) {
    parts.push(`ts:${String(params.ts)};`);
  }
  return parts.join('');
}

export function parseMpXSignature(xSignature: string | null): { ts: string | null; v1: string | null } {
  if (!xSignature) return { ts: null, v1: null };
  let ts: string | null = null;
  let v1: string | null = null;
  for (const part of xSignature.split(',')) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if (k === 'ts' && v) ts = v;
    if (k === 'v1' && v) v1 = v.toLowerCase();
  }
  return { ts, v1 };
}

export async function computeHmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function validateMpWebhookSignature(params: {
  xSignature: string | null;
  xRequestId: string | null;
  dataId: string | null;
  secret: string;
}): Promise<{ valid: boolean; reason?: string; ts?: string | null }> {
  if (!params.secret) return { valid: false, reason: 'MP webhook secret não configurado no servidor.' };
  const { ts, v1 } = parseMpXSignature(params.xSignature);
  if (!ts || !v1) return { valid: false, reason: 'Cabeçalho x-signature ausente ou malformado.' };

  const manifest = buildMpWebhookManifest({
    dataId: params.dataId,
    xRequestId: params.xRequestId,
    ts
  });
  if (!manifest) return { valid: false, reason: 'Manifest vazio.' };

  const expected = await computeHmacSha256Hex(params.secret, manifest);
  const ok = constantTimeEqual(expected, v1);
  return { valid: ok, reason: ok ? undefined : 'Assinatura HMAC-SHA256 divergente.', ts };
}

async function mpFetch(cfg: MpRuntimeConfig, path: string, init: RequestInit = {}) {
  const res = await fetch(`${MP_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${cfg.accessToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data?.message || data?.error || `Mercado Pago HTTP ${res.status}`;
    throw new Error(`Mercado Pago (${cfg.environment}): ${detail}`);
  }
  return data;
}

// 1. Assinatura recorrente automática hospedada (Cartão de Crédito — POST /preapproval)
export async function createMpPreapprovalSubscription(
  cfg: MpRuntimeConfig,
  params: {
    organizationId: string;
    organizationName: string;
    payerEmail: string;
    planCode: string;
    planName: string;
    cycle: BillingCycle;
    amountCents: number;
    trialDays?: number;
  }
) {
  const frequency = params.cycle === 'annual' ? 12 : 1;
  const amount = roundBrlFromCents(params.amountCents);

  const autoRecurring: Record<string, unknown> = {
    frequency,
    frequency_type: 'months',
    transaction_amount: amount,
    currency_id: 'BRL'
  };

  if (params.trialDays && params.trialDays > 0) {
    autoRecurring.free_trial = {
      frequency: params.trialDays,
      frequency_type: 'days'
    };
  }

  const body = {
    reason: `CalcuLar · Plano ${params.planName} (${params.cycle === 'annual' ? 'Anual' : 'Mensal'})`,
    external_reference: `${params.organizationId}|${params.planCode}|${params.cycle}`,
    payer_email: params.payerEmail,
    auto_recurring: autoRecurring,
    back_url: `${cfg.appBaseUrl}/app.html?mp_status=returned&view=plans`,
    status: 'pending'
  };

  const data = await mpFetch(cfg, '/preapproval', {
    method: 'POST',
    body: JSON.stringify(body)
  });

  return {
    preapprovalId: String(data.id),
    checkoutUrl: String(data.init_point || data.sandbox_init_point || ''),
    status: String(data.status || 'pending'),
    raw: { id: data.id, status: data.status, date_created: data.date_created }
  };
}

// 2. Checkout Pro hospedado (Pix à vista, Boleto à vista ou Cartão parcelado — POST /checkout/preferences)
export async function createMpCheckoutPreference(
  cfg: MpRuntimeConfig,
  params: {
    organizationId: string;
    organizationName: string;
    payerEmail: string;
    planCode: string;
    planName: string;
    cycle: BillingCycle;
    paymentMethod: BillingPaymentMethod;
    amountCents: number;
    maxInstallments?: number;
    notificationUrl?: string;
  }
) {
  const amount = roundBrlFromCents(params.amountCents);
  const excludedTypes: Array<{ id: string }> = [];
  let installments = 1;

  if (params.paymentMethod === 'pix') {
    excludedTypes.push({ id: 'credit_card' }, { id: 'debit_card' }, { id: 'ticket' });
    installments = 1;
  } else if (params.paymentMethod === 'boleto') {
    excludedTypes.push({ id: 'credit_card' }, { id: 'debit_card' }, { id: 'bank_transfer' });
    installments = 1;
  } else if (params.paymentMethod === 'credit_card_installments') {
    excludedTypes.push({ id: 'ticket' }, { id: 'bank_transfer' }, { id: 'debit_card' });
    installments = Math.max(1, Math.min(24, Number(params.maxInstallments || 12)));
  }

  const body: Record<string, unknown> = {
    items: [
      {
        id: `${params.planCode}_${params.cycle}`,
        title: `CalcuLar · Plano ${params.planName} (${params.cycle === 'annual' ? 'Anual' : 'Mensal'})`,
        description: `Assinatura CalcuLar para ${params.organizationName}`,
        quantity: 1,
        currency_id: 'BRL',
        unit_price: amount
      }
    ],
    payer: {
      email: params.payerEmail
    },
    external_reference: `${params.organizationId}|${params.planCode}|${params.cycle}|${params.paymentMethod}`,
    payment_methods: {
      excluded_payment_types: excludedTypes,
      installments
    },
    back_urls: {
      success: `${cfg.appBaseUrl}/app.html?mp_status=approved&view=plans`,
      pending: `${cfg.appBaseUrl}/app.html?mp_status=pending&view=plans`,
      failure: `${cfg.appBaseUrl}/app.html?mp_status=failure&view=plans`
    },
    auto_return: 'approved',
    statement_descriptor: 'CALCULAR'
  };

  if (params.notificationUrl) {
    body.notification_url = params.notificationUrl;
  }

  const data = await mpFetch(cfg, '/checkout/preferences', {
    method: 'POST',
    body: JSON.stringify(body)
  });

  const checkoutUrl =
    cfg.environment === 'sandbox'
      ? String(data.sandbox_init_point || data.init_point || '')
      : String(data.init_point || '');

  return {
    preferenceId: String(data.id),
    checkoutUrl,
    installments,
    raw: { id: data.id, date_created: data.date_created }
  };
}

// 3. Consultas (Fonte da Verdade — nunca confiar só no payload do webhook)
export async function getMpPayment(cfg: MpRuntimeConfig, paymentId: string) {
  return await mpFetch(cfg, `/v1/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
}

export async function getMpPreapproval(cfg: MpRuntimeConfig, preapprovalId: string) {
  return await mpFetch(cfg, `/preapproval/${encodeURIComponent(preapprovalId)}`, { method: 'GET' });
}

export async function getMpAuthorizedPayment(cfg: MpRuntimeConfig, authorizedPaymentId: string) {
  return await mpFetch(cfg, `/authorized_payments/${encodeURIComponent(authorizedPaymentId)}`, { method: 'GET' });
}

export async function updateMpPreapproval(
  cfg: MpRuntimeConfig,
  preapprovalId: string,
  payload: {
    status?: 'authorized' | 'paused' | 'cancelled';
    reason?: string;
    auto_recurring?: { transaction_amount: number; currency_id: 'BRL' };
  }
) {
  return await mpFetch(cfg, `/preapproval/${encodeURIComponent(preapprovalId)}`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
}

export async function refundMpPayment(cfg: MpRuntimeConfig, paymentId: string, amountCents?: number) {
  const body = amountCents ? { amount: roundBrlFromCents(amountCents) } : {};
  return await mpFetch(cfg, `/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

// 4. Mapeamento oficial de status MP -> CalcuLar
export function mapMpStatusToCalcular(params: {
  topic: 'payment' | 'subscription_preapproval' | 'subscription_authorized_payment';
  mpStatus: string;
  semaphore?: string | null;
}): {
  subscriptionStatus: 'active' | 'trialing' | 'past_due' | 'read_only' | 'restricted' | 'canceled' | 'unchanged';
  invoiceStatus: 'paid' | 'pending' | 'overdue' | 'canceled' | 'refunded' | 'none';
  clearPastDue: boolean;
} {
  const st = String(params.mpStatus || '').toLowerCase();

  if (params.topic === 'subscription_preapproval') {
    if (st === 'authorized') {
      if (params.semaphore === 'red') return { subscriptionStatus: 'past_due', invoiceStatus: 'overdue', clearPastDue: false };
      return { subscriptionStatus: 'active', invoiceStatus: 'none', clearPastDue: true };
    }
    if (st === 'paused') return { subscriptionStatus: 'read_only', invoiceStatus: 'overdue', clearPastDue: false };
    if (st === 'cancelled') return { subscriptionStatus: 'canceled', invoiceStatus: 'canceled', clearPastDue: false };
    if (st === 'pending') return { subscriptionStatus: 'unchanged', invoiceStatus: 'pending', clearPastDue: false };
  }

  // payment / subscription_authorized_payment
  if (st === 'approved' || st === 'accredited') {
    return { subscriptionStatus: 'active', invoiceStatus: 'paid', clearPastDue: true };
  }
  if (st === 'pending' || st === 'in_process' || st === 'authorized') {
    return { subscriptionStatus: 'unchanged', invoiceStatus: 'pending', clearPastDue: false };
  }
  if (st === 'rejected' || st === 'in_mediation') {
    return { subscriptionStatus: 'past_due', invoiceStatus: 'overdue', clearPastDue: false };
  }
  if (st === 'refunded' || st === 'charged_back') {
    return { subscriptionStatus: 'past_due', invoiceStatus: 'refunded', clearPastDue: false };
  }
  if (st === 'cancelled') {
    return { subscriptionStatus: 'unchanged', invoiceStatus: 'canceled', clearPastDue: false };
  }

  return { subscriptionStatus: 'unchanged', invoiceStatus: 'none', clearPastDue: false };
}
