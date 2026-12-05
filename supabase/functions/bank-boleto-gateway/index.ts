// Edge Function: bank-boleto-gateway
// Executa emissão, consulta e baixa de boletos exclusivamente no servidor usando
// a camada de adaptadores (BB v2, Inter v3 mTLS, Itaú Bolecode, Asaas v3, Sandbox).
// Credenciais nunca trafegam para o navegador nem aparecem nos logs.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { getBankAdapter } from "../_shared/bank-adapters/registry.ts";
import { BankIntegrationConfig, BankProviderCode } from "../_shared/bank-adapters/types.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Método não permitido." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) return jsonResponse({ error: "Gateway bancário não configurado." }, 500);

  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return jsonResponse({ error: "Autenticação obrigatória." }, 401);

  const userClient = createClient(supabaseUrl, anonKey || serviceKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) return jsonResponse({ error: "Sessão inválida." }, 401);

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  try {
    const payload = await req.json();
    const action = String(payload?.action || "");
    const orgId = String(payload?.organization_id || "");
    if (!orgId) return jsonResponse({ error: "organization_id é obrigatório." }, 400);

    const { data: member } = await admin
      .from("organization_members")
      .select("role, financial_access_override")
      .eq("organization_id", orgId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (!member || (!["owner", "admin", "financial"].includes(member.role) && !member.financial_access_override)) {
      return jsonResponse({ error: "Sem permissão financeira nesta empresa." }, 403);
    }

    if (action === "issue") {
      const receivableId = String(payload?.receivable_id || "");
      const integrationId = String(payload?.bank_integration_id || "");
      const { data: ar } = await admin.from("accounts_receivable").select("*").eq("id", receivableId).eq("organization_id", orgId).maybeSingle();
      if (!ar) return jsonResponse({ error: "Parcela não encontrada nesta empresa." }, 404);

      const { data: integ } = await admin.from("bank_integrations").select("*").eq("id", integrationId).eq("organization_id", orgId).maybeSingle();
      if (!integ || !integ.active) return jsonResponse({ error: "Integração bancária inativa ou não encontrada." }, 404);

      const { data: cust } = ar.customer_id
        ? await admin.from("customers").select("*").eq("id", ar.customer_id).eq("organization_id", orgId).maybeSingle()
        : { data: null };

      const adapter = getBankAdapter(integ.provider as BankProviderCode);
      if (!adapter) {
        return jsonResponse({ error: `Provedor ${integ.provider} usa fluxo CNAB (remessa/retorno), não API online.` }, 400);
      }

      const seq = Number(integ.nosso_numero_seq || 1);
      const nossoNumero = String(seq).padStart(11, "0");
      await admin.from("bank_integrations").update({ nosso_numero_seq: seq + 1 }).eq("id", integ.id);

      const balance = Math.round(Math.max(0, Number(ar.amount_original) - Number(ar.amount_received || 0)) * 100) / 100;
      try {
        const res = await adapter.issueBoleto(integ as BankIntegrationConfig, {
          nossoNumero,
          seuNumero: String(ar.document_number || ar.id.slice(0, 12)),
          dueDate: ar.due_date,
          amount: balance,
          finePct: Number(payload?.fine_pct ?? integ.default_fine_pct ?? 2),
          interestMonthPct: Number(payload?.interest_month_pct ?? integ.default_interest_month_pct ?? 1),
          discountAmount: Number(payload?.discount_amount ?? 0),
          discountUntil: payload?.discount_until || null,
          instructions: payload?.instructions || integ.default_instructions || ar.description,
          payer: {
            name: cust?.name || payload?.payer_name || "Pagador",
            document: cust?.cpf || payload?.payer_document || "",
            email: cust?.email || null,
            phone: cust?.phone || null,
            address: cust?.address || null,
            city: cust?.city || null,
            state: cust?.state || null,
            zipCode: cust?.zip_code || null,
          },
        });

        const { data: inserted, error: insErr } = await admin.from("boletos").insert({
          organization_id: orgId,
          receivable_id: ar.id,
          bank_account_id: integ.bank_account_id,
          bank_integration_id: integ.id,
          customer_id: ar.customer_id,
          development_id: ar.development_id,
          unit_id: ar.unit_id,
          cost_center_id: ar.cost_center_id,
          provider: integ.provider,
          environment: integ.environment,
          external_id: res.externalId,
          nosso_numero: res.nossoNumero,
          seu_numero: String(ar.document_number || ar.id.slice(0, 12)),
          digitable_line: res.digitableLine || null,
          barcode: res.barcode || null,
          pix_emv: res.pixEmv || null,
          pdf_url: res.pdfUrl || null,
          payer_name: cust?.name || payload?.payer_name || "Pagador",
          payer_document: cust?.cpf || payload?.payer_document || null,
          payer_email: cust?.email || null,
          payer_phone: cust?.phone || null,
          due_date: ar.due_date,
          amount: balance,
          fine_pct: Number(payload?.fine_pct ?? integ.default_fine_pct ?? 2),
          interest_month_pct: Number(payload?.interest_month_pct ?? integ.default_interest_month_pct ?? 1),
          discount_amount: Number(payload?.discount_amount ?? 0),
          instructions: payload?.instructions || integ.default_instructions || null,
          status: res.status,
          last_synced_at: new Date().toISOString(),
          created_by: userData.user.id,
        }).select("*").single();

        if (insErr) throw new Error(insErr.message);

        await admin.from("boleto_events").insert({
          organization_id: orgId,
          boleto_id: inserted.id,
          provider: integ.provider,
          event_type: "issue",
          idempotency_key: `issue:${inserted.id}`,
          http_status: res.httpStatus,
          summary: res.summary,
          payload_sanitized: res.sanitizedMeta || {},
          created_by: userData.user.id,
        });

        await admin.from("bank_integrations").update({ last_synced_at: new Date().toISOString(), last_error: null }).eq("id", integ.id);
        return jsonResponse({ ok: true, boleto: inserted });
      } catch (apiErr) {
        const msg = apiErr instanceof Error ? apiErr.message : "Erro ao emitir boleto";
        await admin.from("bank_integrations").update({ last_error: msg.slice(0, 300) }).eq("id", integ.id);
        await admin.from("boleto_events").insert({
          organization_id: orgId,
          provider: integ.provider,
          event_type: "error",
          idempotency_key: `err:issue:${ar.id}:${Date.now()}`,
          http_status: 502,
          summary: msg.slice(0, 300),
          payload_sanitized: { receivable_id: ar.id },
          created_by: userData.user.id,
        });
        // Alerta ao gestor financeiro sobre falha na integração
        await admin.from("financial_alerts").upsert({
          organization_id: orgId,
          alert_key: `bank_err:${integ.id}:${new Date().toISOString().slice(0, 10)}`,
          alert_type: "receivable_due",
          severity: "critical",
          title: `Falha na integração bancária (${integ.provider.toUpperCase()})`,
          message: msg.slice(0, 280),
          entity_type: "bank_integrations",
          entity_id: integ.id,
        }, { onConflict: "organization_id,alert_key" });
        return jsonResponse({ error: msg }, 502);
      }
    }

    if (action === "query" || action === "cancel") {
      const boletoId = String(payload?.boleto_id || "");
      const { data: bol } = await admin.from("boletos").select("*").eq("id", boletoId).eq("organization_id", orgId).maybeSingle();
      if (!bol) return jsonResponse({ error: "Boleto não encontrado." }, 404);
      const { data: integ } = await admin.from("bank_integrations").select("*").eq("id", bol.bank_integration_id).eq("organization_id", orgId).maybeSingle();
      if (!integ) return jsonResponse({ error: "Integração do boleto não encontrada." }, 404);
      const adapter = getBankAdapter(integ.provider as BankProviderCode);
      if (!adapter) return jsonResponse({ error: "Provedor CNAB não suporta consulta online." }, 400);

      const res = action === "query"
        ? await adapter.queryBoleto(integ as BankIntegrationConfig, bol.external_id || "", bol.nosso_numero)
        : await adapter.cancelBoleto(integ as BankIntegrationConfig, bol.external_id || "", bol.nosso_numero, payload?.reason);

      if (res.status === "pago") {
        await admin.rpc("process_boleto_webhook_event", {
          p_organization_id: orgId,
          p_boleto_id: bol.id,
          p_provider: integ.provider,
          p_event_type: "paid",
          p_idempotency_key: `query_paid:${bol.id}:${res.paidAt || new Date().toISOString().slice(0, 10)}`,
          p_paid_date: res.paidAt,
          p_paid_amount: res.paidAmount,
          p_fee_amount: res.feeAmount || 0,
          p_summary: res.summary,
          p_payload_sanitized: res.sanitizedMeta || {},
        });
      } else {
        await admin.from("boletos").update({
          status: res.status,
          digitable_line: res.digitableLine || bol.digitable_line,
          barcode: res.barcode || bol.barcode,
          pix_emv: res.pixEmv || bol.pix_emv,
          pdf_url: res.pdfUrl || bol.pdf_url,
          last_synced_at: new Date().toISOString(),
        }).eq("id", bol.id);
        await admin.from("boleto_events").insert({
          organization_id: orgId,
          boleto_id: bol.id,
          provider: integ.provider,
          event_type: action === "query" ? "query" : "cancel",
          idempotency_key: `${action}:${bol.id}:${Date.now()}`,
          http_status: res.httpStatus,
          summary: res.summary,
          created_by: userData.user.id,
        });
      }
      return jsonResponse({ ok: true, result: res });
    }

    return jsonResponse({ error: "Ação desconhecida." }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : "Erro interno no gateway de boletos." }, 500);
  }
});
