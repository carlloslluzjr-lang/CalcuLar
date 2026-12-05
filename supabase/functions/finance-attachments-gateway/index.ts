// Edge Function: finance-attachments-gateway
// Gateway seguro no servidor para anexos financeiros privados (bucket 'finance-attachments'):
// notas fiscais (PDF/XML), boletos e comprovantes de pagamento.
// Nunca expõe credenciais administrativas no navegador.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_BYTES = 15 * 1024 * 1024; // 15 MB
const ALLOWED_MIMES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/xml",
  "text/xml",
]);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function validateFinanceMagicBytes(bytes: Uint8Array, mime: string): boolean {
  if (bytes.length < 4) return false;
  // Bloquear executáveis e scripts (PE/MZ, ELF, Shebang, HTML/SVG/script/PHP)
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return false;
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return false;
  if (bytes[0] === 0x23 && bytes[1] === 0x21) return false;

  const head = new TextDecoder().decode(bytes.slice(0, 64)).trim().toLowerCase();
  if (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.startsWith("<svg") ||
    head.startsWith("<script") ||
    head.startsWith("<?php")
  ) {
    return false;
  }

  if (mime === "application/pdf") {
    return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  }
  if (mime === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === "image/png") {
    return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (mime === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    );
  }
  if (mime === "application/xml" || mime === "text/xml") {
    return head.startsWith("<?xml") || head.startsWith("<nfeproc") || head.startsWith("<nfe") || head.startsWith("<compnfse") || head.startsWith("<nfse");
  }
  return false;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Método não permitido." }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse({ error: "Gateway financeiro não configurado no servidor." }, 500);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return jsonResponse({ error: "Autenticação obrigatória." }, 401);
  }

  const userClient = createClient(supabaseUrl, anonKey || serviceKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) {
    return jsonResponse({ error: "Sessão inválida ou expirada." }, 401);
  }

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  async function checkFinancialAccess(orgId: string): Promise<boolean> {
    const { data } = await admin
      .from("organization_members")
      .select("role, financial_access_override")
      .eq("organization_id", orgId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (!data) return false;
    return ["owner", "admin", "financial"].includes(data.role) || Boolean(data.financial_access_override);
  }

  try {
    const payload = await req.json();
    const action = String(payload?.action || "");
    const attachmentId = String(payload?.attachment_id || "");

    if (!attachmentId) {
      return jsonResponse({ error: "attachment_id é obrigatório." }, 400);
    }

    const { data: att, error: attErr } = await admin
      .from("payable_attachments")
      .select("*")
      .eq("id", attachmentId)
      .maybeSingle();

    if (attErr || !att) {
      return jsonResponse({ error: "Anexo não encontrado." }, 404);
    }

    const allowed = await checkFinancialAccess(att.organization_id);
    if (!allowed) {
      return jsonResponse({ error: "Sem permissão financeira para acessar este anexo." }, 403);
    }

    if (action === "verify_attachment_upload") {
      if (!ALLOWED_MIMES.has(att.mime_type) || Number(att.file_size_bytes) > MAX_BYTES) {
        await admin.storage.from(att.storage_bucket).remove([att.storage_path]);
        await admin.from("payable_attachments").delete().eq("id", att.id);
        return jsonResponse({ error: "Tipo ou tamanho de arquivo não permitido." }, 400);
      }

      const { data: blob, error: dlErr } = await admin.storage.from(att.storage_bucket).download(att.storage_path);
      if (dlErr || !blob) {
        return jsonResponse({ error: "Arquivo não localizado no Storage para validação." }, 404);
      }

      const headBytes = new Uint8Array(await blob.slice(0, 128).arrayBuffer());
      if (!validateFinanceMagicBytes(headBytes, att.mime_type)) {
        await admin.storage.from(att.storage_bucket).remove([att.storage_path]);
        await admin.from("payable_attachments").delete().eq("id", att.id);
        return jsonResponse({ error: "Conteúdo do arquivo não corresponde ao tipo declarado (bloqueado por segurança)." }, 400);
      }

      return jsonResponse({ ok: true, attachment_id: att.id });
    }

    if (action === "create_signed_url") {
      const download = Boolean(payload?.download);
      const { data: signed, error: signErr } = await admin.storage
        .from(att.storage_bucket)
        .createSignedUrl(att.storage_path, 120, download ? { download: att.original_filename } : undefined);

      if (signErr || !signed?.signedUrl) {
        return jsonResponse({ error: "Não foi possível gerar link assinado temporário." }, 500);
      }

      return jsonResponse({ ok: true, signed_url: signed.signedUrl, expires_in: 120 });
    }

    if (action === "delete_attachment") {
      if (att.payment_id) {
        const { data: pay } = await admin
          .from("payable_payments")
          .select("reversed_at, reconciled")
          .eq("id", att.payment_id)
          .maybeSingle();
        if (pay && (!pay.reversed_at || pay.reconciled)) {
          return jsonResponse({ error: "Comprovantes de pagamentos ativos ou conciliados não podem ser excluídos." }, 400);
        }
      }

      await admin.storage.from(att.storage_bucket).remove([att.storage_path]);
      await admin.from("payable_attachments").delete().eq("id", att.id);
      return jsonResponse({ ok: true, deleted: true });
    }

    return jsonResponse({ error: "Ação desconhecida." }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : "Erro interno no gateway financeiro." }, 500);
  }
});
