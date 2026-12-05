// Edge Function: development-media-gateway
// Gateway controlado no servidor para mídias de marketing dos empreendimentos (bucket privado 'development-media').
// Nunca expõe chaves administrativas no navegador.
//
// Ações suportadas:
//   - verify_media_upload:      (owner/admin) Valida magic bytes reais do arquivo enviado no Storage contra spoofing/executáveis.
//   - create_signed_url:        (membro autenticado da empresa) Gera Signed URL temporária (visualização, download ou compartilhamento com TTL configurável).
//   - delete_media_with_storage:(owner/admin) Remove mídia do banco + apaga arquivo principal e miniatura no Storage sem deixar órfãos.
//   - get_public_showcase_media:(público controlado) Emite URLs temporárias SOMENTE se developments.expose_public_media = true e media.is_public = true.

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

function validateMediaMagicBytes(bytes: Uint8Array, mime: string): boolean {
  if (bytes.length < 4) return false;
  // Bloquear executáveis e scripts (PE/MZ, ELF, Shebang, HTML/SVG/script/PHP)
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return false;
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return false;
  if (bytes[0] === 0x23 && bytes[1] === 0x21) return false;
  const headAscii = new TextDecoder().decode(bytes.slice(0, 32)).trim().toLowerCase();
  if (headAscii.startsWith("<!doctype") || headAscii.startsWith("<html") || headAscii.startsWith("<svg") || headAscii.startsWith("<script") || headAscii.startsWith("<?php")) return false;

  if (mime === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/png") {
    return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
           bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === "image/webp") {
    return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
           bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  if (mime === "application/pdf") {
    return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  }
  if (mime === "application/vnd.ms-powerpoint") {
    // OLE Compound File (D0 CF 11 E0)
    return bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
  }
  if (mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation") {
    // OOXML ZIP (PK 03 04)
    return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  }
  if (mime === "video/mp4" || mime === "video/quicktime") {
    // ISO Base Media container ('ftyp', 'moov', 'mdat', 'wide' nos bytes 4..7)
    if (bytes.length < 8) return false;
    const box = new TextDecoder().decode(bytes.slice(4, 8));
    return ["ftyp", "moov", "mdat", "wide", "free"].includes(box);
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
    return jsonResponse({ error: "Gateway de mídias não configurado no servidor." }, 500);
  }

  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

  try {
    const payload = await req.json();
    const action = String(payload?.action || "");

    // -------------------------------------------------------------------------
    // 1. GET_PUBLIC_SHOWCASE_MEDIA (público controlado: só se expose_public_media=true e is_public=true)
    // -------------------------------------------------------------------------
    if (action === "get_public_showcase_media") {
      const devId = String(payload?.dev_id || "");
      const { data: dev } = await admin
        .from("developments")
        .select("id, organization_id, archived, expose_public_media")
        .eq("id", devId)
        .single();
      if (!dev || dev.archived || !dev.expose_public_media) {
        return jsonResponse({ items: [] });
      }
      const { data: rows } = await admin
        .from("development_media")
        .select("id, category, title, description, storage_path, thumbnail_path, mime_type, external_url, is_cover, display_order")
        .eq("development_id", dev.id)
        .eq("organization_id", dev.organization_id)
        .eq("status", "ativa")
        .eq("is_public", true)
        .order("is_cover", { ascending: false })
        .order("display_order", { ascending: true });

      const items = [];
      for (const m of rows || []) {
        let signedUrl = m.external_url || null;
        let thumbUrl = null;
        if (m.storage_path) {
          const { data: s } = await admin.storage.from("development-media").createSignedUrl(m.storage_path, 900);
          signedUrl = s?.signedUrl || null;
        }
        if (m.thumbnail_path) {
          const { data: t } = await admin.storage.from("development-media").createSignedUrl(m.thumbnail_path, 900);
          thumbUrl = t?.signedUrl || null;
        }
        items.push({
          id: m.id,
          category: m.category,
          title: m.title,
          description: m.description,
          mime_type: m.mime_type,
          is_cover: m.is_cover,
          url: signedUrl,
          thumbnail_url: thumbUrl || signedUrl,
        });
      }
      return jsonResponse({ items });
    }

    // Demais ações exigem usuário autenticado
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

    // -------------------------------------------------------------------------
    // 2. VERIFY_MEDIA_UPLOAD (valida magic bytes reais no servidor; rejeita e limpa se inválido)
    // -------------------------------------------------------------------------
    if (action === "verify_media_upload") {
      const mediaId = String(payload?.media_id || "");
      const { data: media, error: mErr } = await userClient
        .from("development_media")
        .select("id, organization_id, storage_path, thumbnail_path, mime_type")
        .eq("id", mediaId)
        .single();
      if (mErr || !media || !media.storage_path) {
        return jsonResponse({ error: "Mídia não encontrada ou sem permissão." }, 404);
      }

      const { data: blob, error: dlErr } = await admin.storage
        .from("development-media")
        .download(media.storage_path);
      if (dlErr || !blob) {
        return jsonResponse({ error: "Arquivo não encontrado no Storage para verificação." }, 400);
      }

      const buf = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
      if (!validateMediaMagicBytes(buf, String(media.mime_type || ""))) {
        const toRemove = [media.storage_path, media.thumbnail_path].filter(Boolean) as string[];
        await admin.storage.from("development-media").remove(toRemove);
        await admin.from("development_media").delete().eq("id", media.id);
        return jsonResponse({ error: "Arquivo rejeitado: conteúdo real incompatível com o tipo permitido." }, 400);
      }

      await admin
        .from("development_media")
        .update({ magic_bytes_verified: true, file_size_bytes: blob.size })
        .eq("id", media.id);

      return jsonResponse({ verified: true, media_id: media.id });
    }

    // -------------------------------------------------------------------------
    // 3. CREATE_SIGNED_URL (visualizar, baixar ou compartilhar com TTL configurável)
    // -------------------------------------------------------------------------
    if (action === "create_signed_url") {
      const mediaId = String(payload?.media_id || "");
      const mode = String(payload?.mode || "view"); // 'view' | 'thumb' | 'download' | 'share'

      // RLS garante isolamento multiempresa (qualquer membro da empresa pode consultar/baixar/compartilhar)
      const { data: media, error: mErr } = await userClient
        .from("development_media")
        .select("id, organization_id, development_id, storage_path, thumbnail_path, original_filename, mime_type, external_url")
        .eq("id", mediaId)
        .single();
      if (mErr || !media) {
        return jsonResponse({ error: "Mídia não encontrada ou sem permissão." }, 403);
      }
      if (!media.storage_path && media.external_url) {
        return jsonResponse({ signed_url: media.external_url, is_external: true });
      }
      if (!media.storage_path) {
        return jsonResponse({ error: "Arquivo indisponível." }, 404);
      }

      const targetPath = mode === "thumb" && media.thumbnail_path ? media.thumbnail_path : media.storage_path;
      let ttlSeconds = 300;
      if (mode === "share") {
        const { data: dev } = await admin
          .from("developments")
          .select("media_share_ttl_hours")
          .eq("id", media.development_id)
          .single();
        const hrs = Math.min(720, Math.max(1, Number(dev?.media_share_ttl_hours) || 72));
        ttlSeconds = hrs * 3600;
      }

      const { data: signed, error: signErr } = await admin.storage
        .from("development-media")
        .createSignedUrl(targetPath, ttlSeconds, {
          download: mode === "download" ? (media.original_filename || "material") : false,
        });
      if (signErr || !signed?.signedUrl) {
        return jsonResponse({ error: "Não foi possível gerar link temporário." }, 500);
      }

      return jsonResponse({
        signed_url: signed.signedUrl,
        expires_in_seconds: ttlSeconds,
        mime_type: media.mime_type,
        original_filename: media.original_filename,
      });
    }

    // -------------------------------------------------------------------------
    // 4. DELETE_MEDIA_WITH_STORAGE (apenas owner/admin: apaga DB + arquivo + miniatura sem órfãos)
    // -------------------------------------------------------------------------
    if (action === "delete_media_with_storage") {
      const mediaId = String(payload?.media_id || "");
      const { data: media, error: mErr } = await userClient
        .from("development_media")
        .select("id, organization_id, storage_path, thumbnail_path")
        .eq("id", mediaId)
        .single();
      if (mErr || !media) {
        return jsonResponse({ error: "Mídia não encontrada." }, 404);
      }

      // RLS de DELETE exige owner/admin da mesma empresa
      const { error: delErr } = await userClient
        .from("development_media")
        .delete()
        .eq("id", media.id);
      if (delErr) {
        return jsonResponse({ error: "Apenas proprietários e administradores podem remover mídias." }, 403);
      }

      const toRemove = [media.storage_path, media.thumbnail_path].filter(Boolean) as string[];
      if (toRemove.length) {
        await admin.storage.from("development-media").remove(toRemove);
      }
      return jsonResponse({ deleted: true, removed_objects: toRemove.length });
    }

    return jsonResponse({ error: "Ação não reconhecida." }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : "Erro ao processar mídia." }, 500);
  }
});
