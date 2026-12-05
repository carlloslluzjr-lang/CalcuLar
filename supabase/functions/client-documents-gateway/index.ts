// Edge Function: client-documents-gateway
// Gateway controlado no servidor para documentos pessoais do cliente (bucket privado 'client-documents').
// Nunca expõe chaves administrativas no navegador; usa SUPABASE_SERVICE_ROLE_KEY apenas no ambiente Deno do Supabase.
//
// Ações suportadas:
//   - create_upload_url:      Valida link público/unidade/protocolo/rate-limit/tipo/tamanho e gera Signed Upload URL curta.
//   - verify_uploaded_file:   Lê os magic bytes reais do arquivo enviado no Storage e rejeita executáveis/spoofing.
//   - delete_staged_file:     Permite remover/substituir apenas arquivos ainda não enviados (is_committed=false) da mesma sessão.
//   - create_signed_view_url: Apenas usuários autenticados autorizados da mesma empresa; registra log LGPD e retorna Signed URL (120s).
//   - delete_document_object: Apenas owner/admin; registra exclusão LGPD e remove arquivo físico no Storage.
//   - run_retention_purge:    Rotina protegida por CRON_SECRET para limpeza física de órfãos/expirados.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ALLOWED_MIMES: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

const ALLOWED_DOC_TYPES = new Set([
  "identidade",
  "comprovante_residencia",
  "comprovante_renda",
  "estado_civil",
  "fgts_extrato",
  "outro",
]);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeFilename(name: string): string {
  return String(name || "documento")
    .replace(/[^a-zA-Z0-9._\-\s]/g, "_")
    .trim()
    .slice(0, 180) || "documento";
}

function validateMagicBytes(bytes: Uint8Array, expectedMime: string): boolean {
  if (bytes.length < 4) return false;
  // Rejeição explícita de executáveis e scripts (PE/MZ, ELF, Shebang, HTML/SVG/XML)
  const isExeMz = bytes[0] === 0x4d && bytes[1] === 0x5a;
  const isElf = bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
  const isShebang = bytes[0] === 0x23 && bytes[1] === 0x21;
  const headAscii = new TextDecoder().decode(bytes.slice(0, 32)).trim().toLowerCase();
  const isHtmlOrScript = headAscii.startsWith("<!doctype") || headAscii.startsWith("<html") || headAscii.startsWith("<svg") || headAscii.startsWith("<script") || headAscii.startsWith("<?php");
  if (isExeMz || isElf || isShebang || isHtmlOrScript) return false;

  if (expectedMime === "application/pdf") {
    return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d; // %PDF-
  }
  if (expectedMime === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (expectedMime === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    );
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
    return jsonResponse({ error: "Gateway documental não configurado no servidor." }, 500);
  }

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  try {
    const payload = await req.json();
    const action = String(payload?.action || "");

    // -------------------------------------------------------------------------
    // 1. CREATE_UPLOAD_URL (público controlado: valida token, unidade/protocolo, limites)
    // -------------------------------------------------------------------------
    if (action === "create_upload_url") {
      if (String(payload?.website || "").trim() !== "") {
        return jsonResponse({ error: "Envio bloqueado pela verificação de segurança." }, 400);
      }

      const devId = String(payload?.dev_id || "");
      const unitId = String(payload?.unit_id || "");
      const showcaseToken = payload?.showcase_token ? String(payload.showcase_token) : null;
      const protocolCode = payload?.protocol_code ? String(payload.protocol_code).trim().toUpperCase() : null;
      const uploadSessionId = String(payload?.upload_session_id || "");
      const sessionSecret = String(payload?.session_secret || "");
      const docType = String(payload?.document_type || "");
      const docLabel = payload?.document_label ? String(payload.document_label).slice(0, 120) : null;
      const docSide = payload?.document_side ? String(payload.document_side) : null;
      const buyerSlot = Number(payload?.buyer_slot) || 1;
      const buyerLabel = String(payload?.buyer_label || (buyerSlot === 1 ? "Titular" : `Comprador ${buyerSlot}`)).slice(0, 80);
      const mimeType = String(payload?.mime_type || "").toLowerCase();
      const fileSize = Number(payload?.file_size_bytes) || 0;
      const originalName = sanitizeFilename(String(payload?.original_filename || "documento"));
      const fingerprint = String(payload?.fingerprint || "nofp").slice(0, 64);

      if (!ALLOWED_MIMES[mimeType]) {
        return jsonResponse({ error: "Formato inválido. Envie apenas PDF, JPG, JPEG ou PNG." }, 400);
      }
      if (!ALLOWED_DOC_TYPES.has(docType)) {
        return jsonResponse({ error: "Tipo de documento inválido." }, 400);
      }
      if (!uploadSessionId || sessionSecret.length < 16) {
        return jsonResponse({ error: "Sessão de upload inválida. Recarregue o formulário." }, 400);
      }

      // Rate limit por IP/dispositivo (máx 30 uploads a cada 10 min)
      const ip = (req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "anon").split(",")[0].trim();
      const reqKey = `doc:${ip}|${fingerprint}`;
      const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const { count: recentUploads } = await admin
        .from("reservation_rate_limits")
        .select("id", { count: "exact", head: true })
        .eq("requester_key", reqKey)
        .gt("created_at", tenMinAgo);
      if ((recentUploads || 0) >= 30) {
        return jsonResponse({ error: "Limite temporário de envio de arquivos atingido. Aguarde alguns minutos." }, 429);
      }

      // Buscar empreendimento e validar token público
      const { data: dev, error: devErr } = await admin
        .from("developments")
        .select("id, organization_id, archived, public_showcase_token, required_documents_config")
        .eq("id", devId)
        .single();
      if (devErr || !dev || dev.archived) {
        return jsonResponse({ error: "Empreendimento indisponível ou arquivado." }, 404);
      }
      if (dev.public_showcase_token && dev.public_showcase_token !== showcaseToken) {
        return jsonResponse({ error: "Link público inválido ou expirado. Atualize a página." }, 403);
      }

      const docsCfg = dev.required_documents_config || {};
      const maxFileMb = Math.min(10, Math.max(1, Number(docsCfg.max_file_size_mb) || 10));
      const maxTotalMb = Math.min(50, Math.max(10, Number(docsCfg.max_total_size_mb) || 35));
      if (fileSize <= 0 || fileSize > maxFileMb * 1024 * 1024) {
        return jsonResponse({ error: `Tamanho inválido. O limite por arquivo é de ${maxFileMb} MB.` }, 400);
      }
      if (buyerSlot > 1 && !docsCfg.allow_co_buyer_docs) {
        return jsonResponse({ error: "Este empreendimento não habilitou envio de documentos de comprador adicional." }, 400);
      }

      // Validar situação da unidade (nova solicitação) OU protocolo em 'devolvida_correcao'
      let targetUnitId = unitId;
      let folderScope = uploadSessionId;
      if (protocolCode) {
        const { data: resRow } = await admin
          .from("unit_reservations")
          .select("id, unit_id, status, development_id")
          .eq("protocol_code", protocolCode)
          .eq("development_id", dev.id)
          .single();
        if (!resRow || resRow.status !== "devolvida_correcao") {
          return jsonResponse({ error: "Protocolo inválido ou não liberado para reenvio de documentos." }, 403);
        }
        targetUnitId = resRow.unit_id;
        folderScope = resRow.id;
      } else {
        const { data: unitRow } = await admin
          .from("units")
          .select("id, status, development_id")
          .eq("id", unitId)
          .eq("development_id", dev.id)
          .single();
        if (!unitRow || unitRow.status !== "disponivel") {
          return jsonResponse({ error: "Esta unidade não está disponível para receber nova solicitação." }, 409);
        }
      }

      // Validar limite de arquivos por tipo e limite total (MB) na sessão
      const { data: stagedRows } = await admin
        .from("reservation_documents")
        .select("id, document_type, buyer_slot, file_size_bytes")
        .eq("upload_session_id", uploadSessionId)
        .eq("is_committed", false)
        .is("deleted_at", null);

      const currentTotalBytes = (stagedRows || []).reduce((acc, r) => acc + (Number(r.file_size_bytes) || 0), 0);
      if (currentTotalBytes + fileSize > maxTotalMb * 1024 * 1024) {
        return jsonResponse({ error: `Limite total de ${maxTotalMb} MB por solicitação excedido.` }, 400);
      }

      const itemCfg = Array.isArray(docsCfg.items) ? docsCfg.items.find((x: { type: string }) => x.type === docType) : null;
      const maxFilesForItem = Math.max(1, Number(itemCfg?.max_files) || (docType === "comprovante_renda" ? 5 : 2));
      const sameTypeCount = (stagedRows || []).filter((r) => r.document_type === docType && r.buyer_slot === buyerSlot).length;
      if (sameTypeCount >= maxFilesForItem) {
        return jsonResponse({ error: `Limite de ${maxFilesForItem} arquivo(s) para este item atingido.` }, 400);
      }

      const ext = ALLOWED_MIMES[mimeType];
      const docUuid = crypto.randomUUID();
      // Caminho estruturado sem nome ou CPF do cliente: <org_id>/<dev_id>/<session_or_res_id>/<uuid>.<ext>
      const storagePath = `${dev.organization_id}/${dev.id}/${folderScope}/${docUuid}.${ext}`;
      const secretHash = await sha256Hex(sessionSecret);

      const { data: signed, error: signErr } = await admin.storage
        .from("client-documents")
        .createSignedUploadUrl(storagePath);
      if (signErr || !signed) {
        return jsonResponse({ error: "Falha ao gerar autorização de upload segura." }, 500);
      }

      const { data: docRow, error: insErr } = await admin
        .from("reservation_documents")
        .insert({
          id: docUuid,
          organization_id: dev.organization_id,
          development_id: dev.id,
          unit_id: targetUnitId,
          upload_session_id: uploadSessionId,
          session_secret_hash: secretHash,
          buyer_slot: buyerSlot,
          buyer_label: buyerLabel,
          document_type: docType,
          document_label: docLabel,
          document_side: docSide,
          storage_bucket: "client-documents",
          storage_path: storagePath,
          original_filename: originalName,
          mime_type: mimeType,
          file_size_bytes: fileSize,
          magic_bytes_verified: false,
          is_committed: false,
        })
        .select("id, storage_path")
        .single();

      if (insErr || !docRow) {
        return jsonResponse({ error: "Não foi possível registrar o documento." }, 500);
      }

      await admin.from("reservation_rate_limits").insert({
        requester_key: reqKey,
        development_id: dev.id,
        unit_id: targetUnitId,
      });

      return jsonResponse({
        document_id: docRow.id,
        signed_url: signed.signedUrl,
        token: signed.token,
        path: signed.path,
      });
    }

    // -------------------------------------------------------------------------
    // 2. VERIFY_UPLOADED_FILE (verifica magic bytes reais no servidor contra spoofing/executáveis)
    // -------------------------------------------------------------------------
    if (action === "verify_uploaded_file") {
      const docId = String(payload?.document_id || "");
      const uploadSessionId = String(payload?.upload_session_id || "");
      const sessionSecret = String(payload?.session_secret || "");
      const secretHash = await sha256Hex(sessionSecret);

      const { data: doc } = await admin
        .from("reservation_documents")
        .select("id, storage_path, mime_type, file_size_bytes, is_committed, session_secret_hash")
        .eq("id", docId)
        .eq("upload_session_id", uploadSessionId)
        .is("deleted_at", null)
        .single();

      if (!doc || doc.is_committed || doc.session_secret_hash !== secretHash) {
        return jsonResponse({ error: "Documento temporário não encontrado ou sessão inválida." }, 404);
      }

      const { data: blob, error: dlErr } = await admin.storage
        .from("client-documents")
        .download(doc.storage_path);
      if (dlErr || !blob) {
        return jsonResponse({ error: "Arquivo ainda não localizado no armazenamento. Tente novamente." }, 400);
      }

      const buf = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
      const valid = validateMagicBytes(buf, doc.mime_type);
      if (!valid) {
        await admin.storage.from("client-documents").remove([doc.storage_path]);
        await admin.from("reservation_documents").delete().eq("id", doc.id);
        return jsonResponse({
          error: "Conteúdo do arquivo inválido ou incompatível com PDF/JPG/PNG. Arquivos executáveis ou corrompidos são rejeitados.",
        }, 400);
      }

      await admin
        .from("reservation_documents")
        .update({ magic_bytes_verified: true, file_size_bytes: blob.size || doc.file_size_bytes })
        .eq("id", doc.id);

      return jsonResponse({ verified: true, document_id: doc.id });
    }

    // -------------------------------------------------------------------------
    // 3. DELETE_STAGED_FILE (apenas antes do envio definitivo: is_committed=false)
    // -------------------------------------------------------------------------
    if (action === "delete_staged_file") {
      const docId = String(payload?.document_id || "");
      const uploadSessionId = String(payload?.upload_session_id || "");
      const sessionSecret = String(payload?.session_secret || "");
      const secretHash = await sha256Hex(sessionSecret);

      const { data: doc } = await admin
        .from("reservation_documents")
        .select("id, storage_path, is_committed, session_secret_hash")
        .eq("id", docId)
        .eq("upload_session_id", uploadSessionId)
        .is("deleted_at", null)
        .single();

      if (!doc || doc.is_committed || doc.session_secret_hash !== secretHash) {
        return jsonResponse({ error: "Não é possível remover este arquivo." }, 403);
      }

      await admin.storage.from("client-documents").remove([doc.storage_path]);
      await admin.from("reservation_documents").delete().eq("id", doc.id);
      return jsonResponse({ deleted: true });
    }

    // -------------------------------------------------------------------------
    // 4. CREATE_SIGNED_VIEW_URL (somente usuários autenticados autorizados da mesma empresa + log LGPD)
    // -------------------------------------------------------------------------
    if (action === "create_signed_view_url") {
      const authHeader = req.headers.get("Authorization") || "";
      if (!authHeader.startsWith("Bearer ")) {
        return jsonResponse({ error: "Autenticação obrigatória." }, 401);
      }
      const userClient = createClient(supabaseUrl, anonKey || serviceKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      });
      const { data: userData, error: userErr } = await userClient.auth.getUser();
      if (userErr || !userData?.user) {
        return jsonResponse({ error: "Sessão expirada ou inválida." }, 401);
      }

      const docId = String(payload?.document_id || "");
      const accessMode = payload?.mode === "download" ? "downloaded" : "viewed";

      // Respeita RLS usando o cliente do usuário para confirmar autorização multi-empresa
      const { data: doc, error: docErr } = await userClient
        .from("reservation_documents")
        .select("id, organization_id, reservation_id, storage_path, original_filename, mime_type")
        .eq("id", docId)
        .single();

      if (docErr || !doc) {
        return jsonResponse({ error: "Documento não encontrado ou sem permissão de acesso." }, 403);
      }

      // Registra acesso LGPD antes de liberar URL temporária (120 segundos)
      await userClient.rpc("log_reservation_document_access", {
        p_document_id: doc.id,
        p_action: accessMode,
        p_details: accessMode === "downloaded" ? "Download autorizado via painel do gestor." : "Visualização interna via painel do gestor.",
      });

      const { data: signedView, error: signErr } = await admin.storage
        .from("client-documents")
        .createSignedUrl(doc.storage_path, 120, {
          download: accessMode === "downloaded" ? doc.original_filename : false,
        });

      if (signErr || !signedView?.signedUrl) {
        return jsonResponse({ error: "Falha ao gerar link temporário de acesso ao documento." }, 500);
      }

      return jsonResponse({
        signed_url: signedView.signedUrl,
        expires_in_seconds: 120,
        mime_type: doc.mime_type,
        original_filename: doc.original_filename,
      });
    }

    // -------------------------------------------------------------------------
    // 5. DELETE_DOCUMENT_OBJECT (exclusão LGPD pelo gestor owner/admin)
    // -------------------------------------------------------------------------
    if (action === "delete_document_object") {
      const authHeader = req.headers.get("Authorization") || "";
      if (!authHeader.startsWith("Bearer ")) return jsonResponse({ error: "Autenticação obrigatória." }, 401);
      const userClient = createClient(supabaseUrl, anonKey || serviceKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      });
      const { data: out, error: rpcErr } = await userClient.rpc("delete_reservation_document", {
        p_document_id: payload?.document_id,
        p_reason: payload?.reason || null,
      });
      if (rpcErr || !out?.storage_path) {
        return jsonResponse({ error: rpcErr?.message || "Sem permissão para excluir documento." }, 403);
      }
      await admin.storage.from("client-documents").remove([out.storage_path]);
      return jsonResponse({ deleted: true, document_id: out.document_id });
    }

    // -------------------------------------------------------------------------
    // 6. RUN_RETENTION_PURGE (execução agendada protegida por CRON_SECRET)
    // -------------------------------------------------------------------------
    if (action === "run_retention_purge") {
      const cronSecret = Deno.env.get("CRON_SECRET") || "";
      if (!cronSecret || req.headers.get("x-cron-secret") !== cronSecret) {
        return jsonResponse({ error: "Não autorizado." }, 401);
      }
      const { data: purged, error: pErr } = await admin.rpc("cleanup_orphan_and_expired_documents");
      if (pErr) return jsonResponse({ error: pErr.message }, 500);
      const paths = (purged || []).map((x: { storage_path: string }) => x.storage_path).filter(Boolean);
      if (paths.length) {
        await admin.storage.from("client-documents").remove(paths);
      }
      return jsonResponse({ purged_count: paths.length });
    }

    return jsonResponse({ error: "Ação não reconhecida." }, 400);
  } catch (err) {
    // LGPD: nunca registra conteúdo de documentos nem dados pessoais em mensagens de erro
    return jsonResponse({ error: err instanceof Error ? err.message : "Erro ao processar solicitação documental." }, 500);
  }
});
