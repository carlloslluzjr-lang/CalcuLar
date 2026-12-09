// CalcuLar CRM — Fase 2: Edge Function de Conexão OAuth Meta (Facebook, Instagram, Lead Ads e WhatsApp Cloud API)
// Todos os tokens e segredos permanecem exclusivamente no servidor (criptografados em AES-256-GCM).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const GRAPH_VERSION = Deno.env.get('META_GRAPH_API_VERSION') || 'v22.0';
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

async function hmacSignHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function getAesKey(rawSecret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawSecret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptToken(plain: string, secret: string): Promise<{ cipherB64: string; ivB64: string }> {
  const key = await getAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return {
    cipherB64: btoa(String.fromCharCode(...new Uint8Array(encrypted))),
    ivB64: btoa(String.fromCharCode(...iv))
  };
}

async function decryptToken(cipherB64: string, ivB64: string, secret: string): Promise<string> {
  const key = await getAesKey(secret);
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const cipher = Uint8Array.from(atob(cipherB64), (c) => c.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(decrypted);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const metaAppId = Deno.env.get('META_APP_ID') || '';
  const metaAppSecret = Deno.env.get('META_APP_SECRET') || '';
  const encKey = Deno.env.get('CRM_SECRETS_ENCRYPTION_KEY') || metaAppSecret;

  if (!supabaseUrl || !serviceRoleKey) return json({ error: 'Configuração do servidor Supabase ausente.' }, 500);

  const authHeader = req.headers.get('Authorization') || '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return json({ error: 'Autenticação necessária.' }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data: userRes, error: userErr } = await admin.auth.getUser(jwt);
  if (userErr || !userRes?.user) return json({ error: 'Sessão inválida ou expirada.' }, 401);
  const actorId = userRes.user.id;

  const body = await req.json().catch(() => ({}));
  const action = String(body.action || '');
  const orgId = String(body.organization_id || '');
  if (!orgId) return json({ error: 'organization_id obrigatório.' }, 400);

  // Verificar papel owner ou admin na empresa
  const { data: membership } = await admin
    .from('organization_members')
    .select('role')
    .eq('organization_id', orgId)
    .eq('user_id', actorId)
    .maybeSingle();

  if (!membership || !['owner', 'admin'].includes(membership.role)) {
    return json({ error: 'Somente proprietários e administradores podem gerenciar integrações.' }, 403);
  }

  try {
    if (action === 'get_oauth_url') {
      if (!metaAppId || !metaAppSecret) {
        return json({ error: 'META_APP_ID e META_APP_SECRET ainda não configurados nos Secrets do servidor.' }, 503);
      }
      const provider = String(body.provider || 'facebook_instagram');
      const redirectUri = String(body.redirect_uri || '');
      const ts = String(Date.now());
      const stateRaw = `${orgId}|${provider}|${ts}`;
      const sig = await hmacSignHex(metaAppSecret, stateRaw);
      const state = btoa(`${stateRaw}|${sig}`);

      const scopeList = provider === 'whatsapp_cloud'
        ? ['whatsapp_business_management', 'whatsapp_business_messaging', 'business_management']
        : ['leads_retrieval', 'pages_manage_metadata', 'pages_show_list', 'pages_read_engagement', 'ads_management', 'instagram_basic', 'instagram_manage_messages'];

      const params = new URLSearchParams({
        client_id: metaAppId,
        redirect_uri: redirectUri,
        state,
        response_type: 'code',
        scope: scopeList.join(',')
      });
      const configId = Deno.env.get('META_EMBEDDED_SIGNUP_CONFIG_ID') || '';
      if (provider === 'whatsapp_cloud' && configId) {
        params.set('config_id', configId);
      }

      return json({
        oauth_url: `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${params.toString()}`,
        graph_version: GRAPH_VERSION,
        embedded_signup_config_id: provider === 'whatsapp_cloud' ? configId : null,
        coexistence_supported: Boolean(configId)
      });
    }

    if (action === 'exchange_code') {
      if (!metaAppId || !metaAppSecret || !encKey) {
        return json({ error: 'Segredos Meta/criptografia não configurados no servidor.' }, 503);
      }
      const code = String(body.code || '');
      const stateB64 = String(body.state || '');
      const redirectUri = String(body.redirect_uri || '');
      if (!code || !stateB64) return json({ error: 'Código OAuth ou state ausente.' }, 400);

      const decoded = atob(stateB64).split('|');
      if (decoded.length !== 4) return json({ error: 'State OAuth inválido.' }, 400);
      const [sOrg, sProvider, sTs, sSig] = decoded;
      const expectedSig = await hmacSignHex(metaAppSecret, `${sOrg}|${sProvider}|${sTs}`);
      if (sOrg !== orgId || sSig !== expectedSig || (Date.now() - Number(sTs)) > 15 * 60 * 1000) {
        return json({ error: 'State OAuth expirado ou inválido (proteção CSRF).' }, 400);
      }

      const tokenUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
      tokenUrl.searchParams.set('client_id', metaAppId);
      tokenUrl.searchParams.set('client_secret', metaAppSecret);
      tokenUrl.searchParams.set('redirect_uri', redirectUri);
      tokenUrl.searchParams.set('code', code);

      const tokResp = await fetch(tokenUrl.toString());
      const tokJson = await tokResp.json();
      if (!tokResp.ok || !tokJson.access_token) {
        return json({ error: 'Falha ao trocar código OAuth na Meta.' }, 502);
      }

      // Trocar por token de longa duração (60 dias)
      const llUrl = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/oauth/access_token`);
      llUrl.searchParams.set('grant_type', 'fb_exchange_token');
      llUrl.searchParams.set('client_id', metaAppId);
      llUrl.searchParams.set('client_secret', metaAppSecret);
      llUrl.searchParams.set('fb_exchange_token', tokJson.access_token);
      const llResp = await fetch(llUrl.toString());
      const llJson = await llResp.json().catch(() => ({}));
      const finalToken = llJson.access_token || tokJson.access_token;
      const expiresSec = Number(llJson.expires_in || tokJson.expires_in || 5184000);
      const expiresAt = new Date(Date.now() + expiresSec * 1000).toISOString();

      // Buscar conta/páginas conectadas sem retornar tokens ao cliente
      const meResp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/me?fields=id,name&access_token=${encodeURIComponent(finalToken)}`);
      const meJson = await meResp.json().catch(() => ({}));
      const accountExtId = String(meJson.id || 'meta-account');
      const accountName = String(meJson.name || 'Conta Meta Conectada');

      const { data: savedInt, error: saveErr } = await admin
        .from('crm_integrations')
        .upsert({
          organization_id: orgId,
          provider: sProvider,
          display_name: accountName,
          status: 'connected',
          account_external_id: accountExtId,
          account_name: accountName,
          graph_api_version: GRAPH_VERSION,
          token_expires_at: expiresAt,
          last_synced_at: new Date().toISOString(),
          last_error: null,
          connected_by: actorId
        }, { onConflict: 'organization_id,provider,account_external_id' })
        .select('id,provider,status,account_name,token_expires_at,last_synced_at')
        .single();

      if (saveErr || !savedInt) throw saveErr || new Error('Falha ao gravar integração.');

      const enc = await encryptToken(finalToken, encKey);
      await admin.from('crm_integration_secrets').upsert({
        organization_id: orgId,
        integration_id: savedInt.id,
        encrypted_access_token: enc.cipherB64,
        encryption_iv: enc.ivB64,
        token_expires_at: expiresAt,
        rotated_at: new Date().toISOString()
      }, { onConflict: 'integration_id' });

      return json({ ok: true, integration: savedInt });
    }

    if (action === 'test_connection') {
      const integrationId = String(body.integration_id || '');
      const { data: sec } = await admin
        .from('crm_integration_secrets')
        .select('encrypted_access_token, encryption_iv, token_expires_at')
        .eq('organization_id', orgId)
        .eq('integration_id', integrationId)
        .maybeSingle();

      if (!sec) return json({ ok: false, status: 'disconnected', message: 'Nenhum token armazenado para esta conexão.' });

      const plainToken = await decryptToken(sec.encrypted_access_token, sec.encryption_iv, encKey);
      const checkResp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/me?fields=id,name&access_token=${encodeURIComponent(plainToken)}`);
      if (!checkResp.ok) {
        await admin.from('crm_integrations').update({ status: 'expired', last_error: 'Token inválido ou revogado na Meta.' }).eq('id', integrationId).eq('organization_id', orgId);
        await admin.from('crm_integration_alerts').insert({
          organization_id: orgId,
          integration_id: integrationId,
          severity: 'critical',
          alert_code: 'meta_token_expired',
          message: 'Conexão Meta precisa de reautorização (token inválido ou expirado).'
        });
        return json({ ok: false, status: 'expired', message: 'Token expirado ou revogado. Clique em Reconectar.' });
      }

      const daysLeft = sec.token_expires_at ? Math.floor((new Date(sec.token_expires_at).getTime() - Date.now()) / 86400000) : 60;
      const nextStatus = daysLeft <= 7 ? 'attention' : 'connected';
      await admin.from('crm_integrations').update({ status: nextStatus, last_synced_at: new Date().toISOString(), last_error: null }).eq('id', integrationId).eq('organization_id', orgId);
      return json({ ok: true, status: nextStatus, days_until_expiry: daysLeft });
    }

    if (action === 'disconnect') {
      const integrationId = String(body.integration_id || '');
      await admin.from('crm_integration_secrets').delete().eq('organization_id', orgId).eq('integration_id', integrationId);
      await admin.from('crm_integrations').update({ status: 'disconnected', last_error: null }).eq('organization_id', orgId).eq('id', integrationId);
      return json({ ok: true, status: 'disconnected' });
    }

    return json({ error: 'Ação desconhecida.' }, 400);
  } catch (err) {
    console.error('[meta-crm-oauth] erro sanitizado:', (err as Error)?.message || 'erro');
    return json({ error: 'Falha ao processar operação de integração Meta.' }, 500);
  }
});
