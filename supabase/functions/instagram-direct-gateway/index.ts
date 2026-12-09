// CalcuLar CRM — Fase 4: Gateway Oficial Instagram Messaging API (Direct)
// - Valida JWT, permissão na empresa, opt-out (403) e janela de 24 horas (422) no servidor!
// - Envia texto/mídia via Graph API v22.0 sem nunca expor tokens no navegador.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const GRAPH_VERSION = Deno.env.get('META_GRAPH_API_VERSION') || 'v22.0';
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
  const orgId = String(body.organization_id || '');
  const conversationId = String(body.conversation_id || '');
  const bodyText = String(body.body_text || '').trim();
  if (!orgId || !conversationId || !bodyText) return json({ error: 'Parâmetros obrigatórios ausentes.' }, 400);

  const { data: mem } = await admin
    .from('organization_members')
    .select('role')
    .eq('organization_id', orgId)
    .eq('user_id', actorId)
    .maybeSingle();

  if (!mem || !['owner', 'admin', 'manager', 'broker'].includes(mem.role)) {
    return json({ error: 'Sem permissão para enviar Direct do Instagram.' }, 403);
  }

  try {
    const { data: conv } = await admin
      .from('crm_conversations')
      .select('*')
      .eq('organization_id', orgId)
      .eq('id', conversationId)
      .eq('channel', 'instagram')
      .single();

    if (!conv) return json({ error: 'Conversa Instagram não encontrada.' }, 404);
    if (conv.opt_out_blocked) return json({ error: 'Contato solicitou opt-out. Envio bloqueado.' }, 403);

    // Janela obrigatória de 24h da Instagram Messaging API
    const winOpen = conv.window_24h_expires_at && new Date(conv.window_24h_expires_at).getTime() > Date.now();
    if (!winOpen) {
      return json({
        error: 'Janela de 24 horas do Instagram Direct expirada. Aguarde uma nova interação do contato.',
        code: 'IG_WINDOW_24H_EXPIRED'
      }, 422);
    }

    const { data: igAcc } = await admin
      .from('crm_instagram_accounts')
      .select('ig_account_id, integration_id')
      .eq('organization_id', orgId)
      .eq('active', true)
      .limit(1)
      .maybeSingle();

    if (!igAcc?.ig_account_id || !igAcc.integration_id) {
      return json({ error: 'Nenhuma conta profissional do Instagram conectada.' }, 409);
    }

    const { data: sec } = await admin
      .from('crm_integration_secrets')
      .select('encrypted_access_token, encryption_iv')
      .eq('organization_id', orgId)
      .eq('integration_id', igAcc.integration_id)
      .maybeSingle();

    if (!sec?.encrypted_access_token) return json({ error: 'Token Instagram ausente ou expirado.' }, 409);
    const token = await decryptToken(sec.encrypted_access_token, sec.encryption_iv, encKey);

    const gResp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(igAcc.ig_account_id)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: conv.external_contact_id },
        message: { text: bodyText }
      })
    });
    const gJson = await gResp.json().catch(() => ({}));
    if (!gResp.ok) return json({ error: 'Falha ao enviar mensagem via Instagram Messaging API.', detail: gJson?.error?.message }, 502);

    const nowIso = new Date().toISOString();
    const { data: savedMsg } = await admin.from('crm_messages').insert({
      organization_id: orgId,
      conversation_id: conv.id,
      customer_id: conv.customer_id,
      external_message_id: gJson?.message_id || null,
      direction: 'outbound',
      sender_type: 'agent',
      sender_user_id: actorId,
      sender_label: actorEmail,
      message_type: 'text',
      body_text: bodyText,
      delivery_status: 'sent',
      sent_at: nowIso
    }).select('*').single();

    await admin.from('crm_conversations').update({
      last_message_at: nowIso,
      last_message_preview: bodyText.slice(0, 140),
      unread_count: 0
    }).eq('id', conv.id).eq('organization_id', orgId);

    await admin.from('customers')
      .update({ first_response_at: nowIso, last_interaction_at: nowIso })
      .eq('id', conv.customer_id)
      .eq('organization_id', orgId)
      .is('first_response_at', null);

    return json({ ok: true, message: savedMsg });
  } catch (err) {
    console.error('[instagram-direct-gateway] erro sanitizado:', (err as Error)?.message || 'erro');
    return json({ error: 'Erro interno ao enviar mensagem no Instagram Direct.' }, 500);
  }
});
