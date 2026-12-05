// Interface única do padrão Adaptador para integração bancária de boletos (Fase 3).
// Adicionar um novo banco requer apenas implementar BankBoletoAdapter e registrá-lo em registry.ts.

export type BankProviderCode =
  | "bb"
  | "inter"
  | "itau"
  | "asaas"
  | "cnab240"
  | "cnab400"
  | "sandbox_sim";

export interface BankIntegrationConfig {
  id: string;
  organization_id: string;
  bank_account_id: string;
  provider: BankProviderCode;
  environment: "sandbox" | "production";
  secret_ref: string; // Prefixo lógico para leitura exclusiva de Deno.env (Secrets/Vault)
  webhook_secret_ref?: string | null;
  convenio?: string | null;
  carteira?: string | null;
  variacao?: string | null;
  cedente_code?: string | null;
  pix_hybrid_enabled: boolean;
}

export interface BoletoIssueRequest {
  nossoNumero: string;
  seuNumero: string;
  dueDate: string; // YYYY-MM-DD
  amount: number;
  finePct: number;
  interestMonthPct: number;
  discountAmount: number;
  discountUntil?: string | null;
  instructions?: string | null;
  payer: {
    name: string;
    document: string;
    email?: string | null;
    phone?: string | null;
    address?: string | null;
    city?: string | null;
    state?: string | null;
    zipCode?: string | null;
  };
}

export interface BoletoAdapterResult {
  externalId: string;
  nossoNumero: string;
  status: "emitido" | "registrado" | "pago" | "vencido" | "baixado" | "cancelado" | "rejeitado";
  digitableLine?: string | null;
  barcode?: string | null;
  pixEmv?: string | null;
  pdfUrl?: string | null;
  paidAt?: string | null;
  paidAmount?: number | null;
  feeAmount?: number | null;
  httpStatus: number;
  summary: string;
  sanitizedMeta?: Record<string, unknown>;
}

export interface WebhookNormalizedEvent {
  valid: boolean;
  externalId?: string;
  nossoNumero?: string;
  eventType: "paid" | "register" | "overdue" | "writeoff" | "cancel" | "rejected" | "webhook";
  idempotencyKey: string;
  paidDate?: string | null;
  paidAmount?: number | null;
  feeAmount?: number | null;
  summary: string;
  sanitizedPayload: Record<string, unknown>;
}

export interface BankBoletoAdapter {
  readonly provider: BankProviderCode;
  readonly supportsApi: boolean;
  readonly supportsPixHybrid: boolean;
  issueBoleto(cfg: BankIntegrationConfig, req: BoletoIssueRequest): Promise<BoletoAdapterResult>;
  queryBoleto(cfg: BankIntegrationConfig, externalId: string, nossoNumero: string): Promise<BoletoAdapterResult>;
  cancelBoleto(cfg: BankIntegrationConfig, externalId: string, nossoNumero: string, reason?: string): Promise<BoletoAdapterResult>;
  parseAndVerifyWebhook?(req: Request, rawBody: string, secretRef: string): Promise<WebhookNormalizedEvent>;
}

export function normalizeSecretPrefix(provider: string, ref: string): string {
  const cleanRef = String(ref || "DEFAULT").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return `BANK_${provider.toUpperCase()}_${cleanRef}`;
}

export function onlyDigits(v: string | null | undefined): string {
  return String(v || "").replace(/\D/g, "");
}

export function isoToBrDateDot(iso: string): string {
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}
