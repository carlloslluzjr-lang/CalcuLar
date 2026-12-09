// CalcuLar CRM — Fase 3: Gateway Oficial WhatsApp Cloud API (Meta Graph API v22.0)
// - Valida JWT, permissão na empresa, opt-out (403) e janela de 24 horas (422) no servidor!
// - Envia texto, templates aprovados, mídias e localização via Graph API oficial.
// - Gera URLs assinadas de curta duração (120s) no bucket privado 'crm-chat-media'
//   validando tipo MIME e tamanho (até 25 MB). Nunca expõe tokens no navegador.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const GRAPH_VERSION = Deno.env.get('META_GRAPH_API_VERSION') || 'v22.0';
const BUCKET = 'crm-chat-media';
const MAX_BYTES = 26_214_400; // 25 MB
const ALLOWED_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/webp',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr',
  'video/mp4', 'video/3gpp',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

async function decryptToken(cipherB64: string, ivB64: string, secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['decrypt']);
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const cipher = Uint8Array.from(atob(cipherB64), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(plain);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const encKey = Deno.env.get('CRM_SECRETS_ENCRYPTION_KEY') || Deno.env.get('META_APP_SECRET') || '';
  if (!supabaseUrl || !serviceRoleKey) return json({ error: 'Configuração Supabase ausente.' }, 500);

  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return json({ error: 'Autenticação necessária.' }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data: uRes, error: uErr } = await admin.auth.getUser(jwt);
  if (uErr || !uRes?.user) return json({ error: 'Sessão inválida.' }, 401);
  const actorId = uRes.user.id;
  const actorEmail = uRes.user.email || 'Corretor';

  const body = await req.json().catch(() => ({}));
  const action = String(body.action || '');
  const orgId = String(body.organization_id || '');
  if (!orgId) return json({ error: 'organization_id obrigatório.' }, 400);

  const { data: mem } = await admin
    .from('organization_members')
    .select('role')
    .eq('organization_id', orgId)
    .eq('user_id', actorId)
    .maybeSingle();

  if (!mem || !['owner', 'admin', 'manager', 'broker'].includes(mem.role)) {
    return json({ error: 'Sem permissão para operar conversas do CRM.' }, 403);
  }

  try {
    // 1. Enviar mensagem via WhatsApp Cloud API Oficial (com bloqueios obrigatórios 24h e Opt-out)
    if (action === 'send_message') {
      const conversationId = String(body.conversation_id || '');
      const messageType = String(body.message_type || 'text');
      const bodyText = String(body.body_text || '').trim();
      const templateName = String(body.template_name || '').trim();
      const templateLang = String(body.template_language || 'pt_BR');
      const templateParams = Array.isArray(body.template_params) ? body.template_params.map(String) : [];

      const { data: conv } = await admin
        .from('crm_conversations')
        .select('*')
        .eq('organization_id', orgId)
        .eq('id', conversationId)
        .single();

      if (!conv) return json({ error: 'Conversa não encontrada.' }, 404);
      if (mem.role === 'broker' && conv.assigned_to && conv.assigned_to !== actorId) {
        return json({ error: 'Esta conversa está atribuída a outro corretor.' }, 403);
      }

      // Bloqueio obrigatório de Opt-out (LGPD + Política Meta)
      if (conv.opt_out_blocked) {
        return json({ error: 'Contato solicitou opt-out. Novos envios estão bloqueados.' }, 403);
      }
      const { data: optOut } = await admin
        .from('crm_opt_outs')
        .select('id')
        .eq('organization_id', orgId)
        .eq('phone_normalized', conv.external_contact_id)
        .is('revoked_at', null)
        .maybeSingle();
      if (optOut) {
        return json({ error: 'Contato possui registro ativo de opt-out. Envio bloqueado.' }, 403);
      }

      // Bloqueio obrigatório da Janela de 24 horas para texto livre / mídias
      const winOpen = conv.window_24h_expires_at && new Date(conv.window_24h_expires_at).getTime() > Date.now();
      if (!winOpen && messageType !== 'template') {
        return json({
          error: 'Janela de atendimento de 24 horas expirada. Utilize um modelo (template) aprovado pela Meta.',
          code: 'WINDOW_24H_EXPIRED'
        }, 422);
      }

      // Buscar número WhatsApp e token criptografado da empresa
      const { data: waNum } = await admin
        .from('crm_whatsapp_numbers')
        .select('id, phone_number_id, integration_id')
        .eq('organization_id', orgId)
        .eq('active', true)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (!waNum?.phone_number_id || !waNum.integration_id) {
        return json({ error: 'Nenhum número oficial do WhatsApp Cloud API conectado para esta empresa.' }, 409);
      }

      const { data: sec } = await admin
        .from('crm_integration_secrets')
        .select('encrypted_access_token, encryption_iv')
        .eq('organization_id', orgId)
        .eq('integration_id', waNum.integration_id)
        .maybeSingle();

      if (!sec?.encrypted_access_token) {
        return json({ error: 'Token da integração WhatsApp ausente ou desconectado.' }, 409);
      }
      const accessToken = await decryptToken(sec.encrypted_access_token, sec.encryption_iv, encKey);

      // Montar payload oficial da Cloud API v22.0
      const waPayload: Record<string, unknown> = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: conv.external_contact_id
      };

      if (messageType === 'template') {
        if (!templateName) return json({ error: 'Selecione um modelo aprovado.' }, 400);
        waPayload.type = 'template';
        waPayload.template = {
          name: templateName,
          language: { code: templateLang },
          ...(templateParams.length ? {
            components: [{ type: 'body', parameters: templateParams.map((t) => ({ type: 'text', text: t })) }]
          } : {})
        };
      } else if (messageType === 'location') {
        waPayload.type = 'location';
        waPayload.location = {
          latitude: Number(body.location_lat),
          longitude: Number(body.location_lng),
          name: String(body.location_name || 'Localização do Empreendimento'),
          address: String(body.location_address || '')
        };
      } else if (['image', 'audio', 'video', 'document'].includes(messageType) && body.media_signed_url) {
        waPayload.type = messageType;
        waPayload[messageType] = {
          link: String(body.media_signed_url),
          ...(bodyText && messageType !== 'audio' ? { caption: bodyText } : {}),
          ...(messageType === 'document' && body.filename ? { filename: String(body.filename) } : {})
        };
      } else {
        if (!bodyText) return json({ error: 'Mensagem vazia.' }, 400);
        waPayload.type = 'text';
        waPayload.text = { preview_url: true, body: bodyText };
      }

      const gResp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(waNum.phone_number_id)}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(waPayload)
      });
      const gJson = await gResp.json().catch(() => ({}));
      if (!gResp.ok) {
        const errMsg = gJson?.error?.message || `Graph API retornou HTTP ${gResp.status}`;
        return json({ error: 'Falha ao enviar via WhatsApp Cloud API.', detail: errMsg }, 502);
      }

      const wamid = gJson?.messages?.[0]?.id || null;
      const nowIso = new Date().toISOString();
      const { data: savedMsg } = await admin.from('crm_messages').insert({
        organization_id: orgId,
        conversation_id: conv.id,
        customer_id: conv.customer_id,
        external_message_id: wamid,
        direction: 'outbound',
        sender_type: 'agent',
        sender_user_id: actorId,
        sender_label: actorEmail,
        message_type: messageType,
        body_text: bodyText || (messageType === 'template' ? `[Modelo: ${templateName}]` : `[${messageType}]`),
        template_name: templateName || null,
        template_language: templateName ? templateLang : null,
        media_attachment_id: body.media_attachment_id || null,
        location_lat: body.location_lat ?? null,
        location_lng: body.location_lng ?? null,
        location_name: body.location_name || null,
        delivery_status: 'sent',
        sent_at: nowIso
      }).select('*').single();

      await admin.from('crm_conversations').update({
        last_message_at: nowIso,
        last_message_preview: (bodyText || `[${messageType}]`).slice(0, 140),
        unread_count: 0,
        assigned_to: conv.assigned_to || actorId,
        assigned_label: conv.assigned_label || actorEmail
      }).eq('id', conv.id).eq('organization_id', orgId);

      // Registrar primeira resposta no lead (para métrica de SLA)
      await admin.from('customers')
        .update({ first_response_at: nowIso, last_interaction_at: nowIso })
        .eq('id', conv.customer_id)
        .eq('organization_id', orgId)
        .is('first_response_at', null);

      await admin.from('crm_audit_logs').insert({
        organization_id: orgId,
        actor_id: actorId,
        actor_label: actorEmail,
        action: 'whatsapp_message_sent',
        entity_type: 'crm_conversation',
        entity_id: conv.id,
        details: { message_type: messageType, template_name: templateName || null }
      });

      return json({ ok: true, message: savedMsg, external_message_id: wamid });
    }

    // 2. URL assinada de upload/leitura no bucket privado 'crm-chat-media' (120s)
    if (action === 'create_media_upload_url') {
      const conversationId = String(body.conversation_id || '');
      const mime = String(body.mime_type || '').toLowerCase();
      const size = Number(body.file_size_bytes || 0);
      const ext = String(body.file_ext || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 10) || 'bin';

      if (!ALLOWED_MIMES.has(mime)) return json({ error: 'Tipo de mídia não permitido.' }, 400);
      if (!(size > 0 && size <= MAX_BYTES)) return json({ error: 'Tamanho máximo permitido é 25 MB.' }, 400);

      const path = `${orgId}/${conversationId}/${crypto.randomUUID()}.${ext}`;
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error) throw error;
      return json({ ok: true, storage_path: path, signed_url: data.signedUrl, token: data.token });
    }

    if (action === 'create_media_view_url') {
      const storagePath = String(body.storage_path || '');
      if (!storagePath.startsWith(`${orgId}/`)) return json({ error: 'Acesso negado a mídia de outra empresa.' }, 403);
      const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(storagePath, 120);
      if (error) throw error;
      return json({ ok: true, signed_url: data.signedUrl, expires_in_seconds: 120 });
    }

    return json({ error: 'Ação desconhecida.' }, 400);
  } catch (err) {
    console.error('[whatsapp-cloud-gateway] erro sanitizado:', (err as Error)?.message || 'erro');
    return json({ error: 'Erro ao comunicar com WhatsApp Cloud API.' }, 500);
  }
});
