// Edge Function: finance-alerts-dispatcher
// Gera alertas de vencimentos financeiros (via RPC idempotente) e, quando provedores
// opcionais estiverem configurados via Secrets do Supabase (RESEND_API_KEY / WHATSAPP_WEBHOOK_URL),
// despacha notificações por e-mail e/ou WhatsApp sem expor credenciais no navegador.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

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
  const cronSecret = Deno.env.get("FINANCE_CRON_SECRET") ?? "";
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse({ error: "Servidor de alertas não configurado." }, 500);
  }

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const authHeader = req.headers.get("Authorization") ?? "";
  const incomingCronSecret = req.headers.get("x-cron-secret") ?? "";

  let organizationId: string | null = null;
  const payload = await req.json().catch(() => ({}));

  // Autorização: ou via segredo de cron (execução global agendada) ou usuário autenticado com acesso financeiro na empresa
  const isCron = Boolean(cronSecret && incomingCronSecret && incomingCronSecret === cronSecret);
  if (!isCron) {
    if (!authHeader.startsWith("Bearer ")) {
      return jsonResponse({ error: "Autenticação obrigatória." }, 401);
    }
    const userClient = createClient(supabaseUrl, anonKey || serviceKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false },
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) {
      return jsonResponse({ error: "Sessão inválida." }, 401);
    }
    organizationId = String(payload?.organization_id || "");
    if (!organizationId) {
      return jsonResponse({ error: "organization_id é obrigatório." }, 400);
    }
    const { data: member } = await admin
      .from("organization_members")
      .select("role, financial_access_override")
      .eq("organization_id", organizationId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (!member || (!["owner", "admin", "financial"].includes(member.role) && !member.financial_access_override)) {
      return jsonResponse({ error: "Sem permissão financeira nesta empresa." }, 403);
    }
  } else if (payload?.organization_id) {
    organizationId = String(payload.organization_id);
  }

  try {
    // 1. Executa geração idempotente no banco
    const { data: generatedCount, error: rpcErr } = await admin.rpc("generate_financial_due_alerts", {
      p_organization_id: organizationId,
    });
    if (rpcErr) {
      return jsonResponse({ error: rpcErr.message }, 500);
    }

    // 2. Despacho opcional via provedores externos (somente se configurados nos Secrets)
    const resendKey = Deno.env.get("RESEND_API_KEY") ?? "";
    const resendFrom = Deno.env.get("RESEND_FROM_EMAIL") ?? "CalcuLar <alertas@calcular.app>";
    const waWebhook = Deno.env.get("WHATSAPP_WEBHOOK_URL") ?? "";
    const waToken = Deno.env.get("WHATSAPP_WEBHOOK_TOKEN") ?? "";

    let emailSent = 0;
    let whatsappSent = 0;

    let settingsQuery = admin.from("financial_alert_settings").select("*").eq("enabled", true);
    if (organizationId) settingsQuery = settingsQuery.eq("organization_id", organizationId);
    const { data: settingsRows } = await settingsQuery;

    for (const cfg of settingsRows || []) {
      const { data: pendingAlerts } = await admin
        .from("financial_alerts")
        .select("*")
        .eq("organization_id", cfg.organization_id)
        .eq("status", "nao_lido")
        .order("due_date", { ascending: true })
        .limit(50);

      if (!pendingAlerts?.length) continue;

      if (cfg.channel_email && resendKey && Array.isArray(cfg.recipient_emails) && cfg.recipient_emails.length) {
        const unsent = pendingAlerts.filter((a) => !a.dispatched_email_at);
        if (unsent.length) {
          const lines = unsent.map((a) => `<li><b>${a.title}</b>: ${a.message}</li>`).join("");
          const res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              from: resendFrom,
              to: cfg.recipient_emails,
              subject: `[CalcuLar] ${unsent.length} alerta(s) financeiro(s) de vencimento`,
              html: `<h3>Alertas de vencimento — CalcuLar</h3><ul>${lines}</ul>`,
            }),
          });
          if (res.ok) {
            const ids = unsent.map((a) => a.id);
            await admin
              .from("financial_alerts")
              .update({ dispatched_email_at: new Date().toISOString() })
              .in("id", ids);
            emailSent += unsent.length;
          }
        }
      }

      if (cfg.channel_whatsapp && waWebhook && cfg.recipient_whatsapp) {
        const unsent = pendingAlerts.filter((a) => !a.dispatched_whatsapp_at);
        if (unsent.length) {
          const text = `CalcuLar — ${unsent.length} alerta(s) financeiro(s):\n` +
            unsent.slice(0, 10).map((a) => `• ${a.title}: ${a.message}`).join("\n");
          const res = await fetch(waWebhook, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(waToken ? { Authorization: `Bearer ${waToken}` } : {}),
            },
            body: JSON.stringify({
              phone: cfg.recipient_whatsapp,
              message: text,
              organization_id: cfg.organization_id,
            }),
          });
          if (res.ok) {
            const ids = unsent.map((a) => a.id);
            await admin
              .from("financial_alerts")
              .update({ dispatched_whatsapp_at: new Date().toISOString() })
              .in("id", ids);
            whatsappSent += unsent.length;
          }
        }
      }
    }

    return jsonResponse({
      ok: true,
      generated: Number(generatedCount || 0),
      email_dispatched: emailSent,
      whatsapp_dispatched: whatsappSent,
      external_providers_configured: {
        email: Boolean(resendKey),
        whatsapp: Boolean(waWebhook),
      },
    });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : "Erro ao processar alertas." }, 500);
  }
});
