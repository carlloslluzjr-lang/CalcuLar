// Interface única de adaptador de cobrança recorrente (Asaas, Stripe, Mercado Pago, Pagar.me)
// Todas as chaves secretas ficam exclusivamente em Deno.env no servidor (Edge Functions).

export type BillingProvider = 'asaas' | 'stripe' | 'mercadopago' | 'pagarme';
export type BillingCycle = 'monthly' | 'annual';
export type BillingPaymentMethod = 'credit_card' | 'credit_card_installments' | 'pix' | 'boleto';

export interface CreateSubscriptionRequest {
  organizationId: string;
  organizationName: string;
  customerEmail: string;
  planCode: string;
  planName: string;
  billingCycle: BillingCycle;
  paymentMethod: BillingPaymentMethod;
  amountCents: number;
  trialDays: number;
}

export interface CreateSubscriptionResponse {
  provider: BillingProvider;
  providerCustomerId?: string;
  providerSubscriptionId?: string;
  checkoutUrl?: string;
  status: 'trialing' | 'active' | 'pending';
  message: string;
}

export interface NormalizedWebhookEvent {
  provider: BillingProvider;
  eventId: string;
  eventType: 'PAYMENT_CONFIRMED' | 'PAYMENT_OVERDUE' | 'SUBSCRIPTION_CANCELED' | 'IGNORED';
  organizationId?: string;
  providerSubscriptionId?: string;
  providerInvoiceId?: string;
  amountCents?: number;
  paymentMethod?: BillingPaymentMethod;
  dueDate?: string;
}
