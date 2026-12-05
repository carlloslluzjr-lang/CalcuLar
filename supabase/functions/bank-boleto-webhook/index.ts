// Edge Function: bank-boleto-webhook
// Receptor de notificações bancárias (webhooks) com validação de origem/assinatura
// e processamento 100% IDEMPOTENTE via RPC process_boleto_webhook_event.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { getBankAdapter } from "../_shared/bank-adapters/registry.ts";
import { BankProviderCode, normalizeSecretPrefix } from "../_shared/bank-adapters/types.ts";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function verifyHmacSha256(secret: string, rawBody: string, signatureHex: string): Promise<boolean> {
  if (!secret || !signatureHex) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  const expected = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const cleanIncoming = signatureHex.replace(/^sha256=/i, "").trim().toLowerCase();
  if (expected.length !== cleanIncoming.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ cleanIncoming.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return jsonResponse({ error: "Método não permitido." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return jsonResponse({ error: "Servidor indisponível." }, 500);

  const url = new URL(req.url);
  const provider = (url.searchParams.get("provider") || "").toLowerCase() as BankProviderCode;
  const orgId = url.searchParams.get("org") || "";
  const secretRef = url.searchParams.get("ref") || "DEFAULT";

  if (!provider || !orgId) {
    return jsonResponse({ error: "Parâmetros provider e org são obrigatórios." }, 400);
  }

  const rawBody = await req.text();
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  try {
    const adapter = getBankAdapter(provider);
    let eventData: {
      valid: boolean;
      externalId?: string;
      nossoNumero?: string;
      eventType: string;
      idempotencyKey: string;
      paidDate?: string | null;
      paidAmount?: number | null;
      feeAmount?: number | null;
      summary: string;
      sanitizedPayload: Record<string, unknown>;
    };

    if (adapter?.parseAndVerifyWebhook) {
      eventData = await adapter.parseAndVerifyWebhook(req, rawBody, secretRef);
    } else {
      // Validação HMAC-SHA256 padrão para provedores que assinam via x-webhook-signature
      const prefix = normalizeSecretPrefix(provider, secretRef);
      const whSecret = Deno.env.get(`${prefix}_WEBHOOK_SECRET`) ?? "";
      const sig = req.headers.get("x-webhook-signature") ?? "";
      const okSig = await verifyHmacSha256(whSecret, rawBody, sig);
      if (!okSig) {
        return jsonResponse({ error: "Assinatura de webhook inválida." }, 401);
      }
      const parsed = JSON.parse(rawBody || "{}");
      eventData = {
        valid: true,
        externalId: String(parsed.external_id || parsed.codigoSolicitacao || parsed.numero || ""),
        nossoNumero: String(parsed.nosso_numero || parsed.nossoNumero || ""),
        eventType: String(parsed.event_type || "paid"),
        idempotencyKey: `${provider}:${parsed.event_id || parsed.idempotency_key || `${parsed.external_id}:${parsed.event_type}`}`,
        paidDate: parsed.paid_at || parsed.dataPagamento || null,
        paidAmount: parsed.paid_amount ? Number(parsed.paid_amount) : null,
        feeAmount: parsed.fee_amount ? Number(parsed.fee_amount) : 0,
        summary: `Webhook ${provider.toUpperCase()} recebido`,
        sanitizedPayload: { event_type: parsed.event_type || "paid" },
      };
    }

    if (!eventData.valid) {
      return jsonResponse({ error: "Origem/assinatura do webhook não autorizada." }, 401);
    }

    // Localiza boleto isolado pela empresa (organization_id)
    let query = admin.from("boletos").select("id").eq("organization_id", orgId);
    if (eventData.externalId) query = query.eq("external_id", eventData.externalId);
    else if (eventData.nossoNumero) query = query.eq("nosso_numero", eventData.nossoNumero);
    else return jsonResponse({ error: "Identificador do boleto ausente no webhook." }, 400);

    const { data: bol } = await query.maybeSingle();
    if (!bol) return jsonResponse({ error: "Boleto não encontrado para esta empresa." }, 404);

    // Baixa 100% idempotente no banco (receber 2x o mesmo evento não duplica baixa)
    const { data: rpcRes, error: rpcErr } = await admin.rpc("process_boleto_webhook_event", {
      p_organization_id: orgId,
      p_boleto_id: bol.id,
      p_provider: provider,
      p_event_type: eventData.eventType,
      p_idempotency_key: eventData.idempotencyKey,
      p_paid_date: eventData.paidDate || null,
      p_paid_amount: eventData.paidAmount ?? null,
      p_fee_amount: eventData.feeAmount ?? 0,
      p_summary: eventData.summary,
      p_payload_sanitized: eventData.sanitizedPayload,
    });

    if (rpcErr) return jsonResponse({ error: rpcErr.message }, 500);
    return jsonResponse({ ok: true, result: rpcRes });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : "Erro ao processar webhook." }, 500);
  }
});
