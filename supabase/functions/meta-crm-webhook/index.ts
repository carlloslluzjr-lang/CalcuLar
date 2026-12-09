// CalcuLar CRM — Fase 2: Webhook Público da Meta (Lead Ads, Instagram Direct e WhatsApp Cloud API)
// - GET: verificação oficial do webhook (hub.mode, hub.verify_token, hub.challenge)
// - POST: validação obrigatória HMAC-SHA256 (X-Hub-Signature-256), rate limit,
//   resposta rápida (200 OK), processamento em segundo plano e ingestão idempotente.
// - NUNCA grava dados pessoais (PII) ou conteúdo de mensagens em logs técnicos.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const GRAPH_VERSION = Deno.env.get('META_GRAPH_API_VERSION') || 'v22.0';
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 240;
const ipHits = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const cur = ipHits.get(ip);
  if (!cur || now > cur.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  cur.count++;
  return cur.count <= RATE_MAX_REQ;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyMetaSignature(rawBody: Uint8Array, signatureHeader: string, appSecret: string): Promise<boolean> {
  if (!signatureHeader.startsWith('sha256=') || !appSecret) return false;
  const provided = signatureHeader.slice(7).trim().toLowerCase();
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, rawBody);
  const expected = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqualStr(provided, expected);
}

async function decryptToken(cipherB64: string, ivB64: string, secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  const key = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['decrypt']);
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const cipher = Uint8Array.from(atob(cipherB64), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(plain);
}

function extractLeadFields(fieldData: Array<{ name?: string; values?: string[] }> = []) {
  const pick = (re: RegExp) => {
    const f = fieldData.find((x) => re.test(String(x.name || '')));
    return f?.values?.[0] ? String(f.values[0]).trim() : '';
  };
  const firstName = pick(/^first_name|primeiro_nome/i);
  const lastName = pick(/^last_name|sobrenome/i);
  const fullName = pick(/full_name|nome_completo|^nome$|^name$/i) || `${firstName} ${lastName}`.trim() || 'Lead Meta';
  const phone = pick(/phone|telefone|whatsapp|celular/i);
  const email = pick(/email|e-mail/i);
  return { name: fullName, phone, email };
}

async function processPayloadBackground(payload: any, admin: any, encKey: string) {
  const objectType = String(payload?.object || '');
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];

  for (const entry of entries) {
    const pageOrAccountId = String(entry?.id || '');
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];

    for (const ch of changes) {
      const field = String(ch?.field || '');
      const val = ch?.value || {};

      // 1. Meta Lead Ads (leadgen)
      if (objectType === 'page' && field === 'leadgen' && val.leadgen_id) {
        const leadgenId = String(val.leadgen_id);
        const formId = String(val.form_id || '');
        const pageId = String(val.page_id || pageOrAccountId);
        const adId = String(val.ad_id || '');
        const eventId = `leadgen:${leadgenId}`;

        // Resolver organização pela rota do formulário ou da página
        const { data: route } = await admin
          .from('crm_channel_routes')
          .select('organization_id, integration_id, external_asset_name')
          .eq('active', true)
          .or(`and(channel_type.eq.meta_lead_form,external_asset_id.eq.${formId}),and(channel_type.eq.facebook_page,external_asset_id.eq.${pageId})`)
          .limit(1)
          .maybeSingle();

        let orgId = route?.organization_id || null;
        let integrationId = route?.integration_id || null;

        if (!orgId) {
          const { data: integ } = await admin
            .from('crm_integrations')
            .select('id, organization_id')
            .in('provider', ['meta_lead_ads', 'facebook_instagram'])
            .eq('status', 'connected')
            .eq('account_external_id', pageId)
            .limit(1)
            .maybeSingle();
          orgId = integ?.organization_id || null;
          integrationId = integ?.id || null;
        }
        if (!orgId) continue;

        // Obter token criptografado da integração para buscar dados completos via Graph API
        let leadName = 'Lead Meta';
        let leadPhone = '';
        let leadEmail = '';
        let campaignName = '';
        let adsetName = '';
        let adName = '';
        let platform = 'fb';

        try {
          if (integrationId) {
            const { data: sec } = await admin
              .from('crm_integration_secrets')
              .select('encrypted_access_token, encryption_iv')
              .eq('organization_id', orgId)
              .eq('integration_id', integrationId)
              .maybeSingle();

            if (sec?.encrypted_access_token) {
              const token = await decryptToken(sec.encrypted_access_token, sec.encryption_iv, encKey);
              const fields = 'created_time,field_data,ad_id,ad_name,adset_name,campaign_name,form_id,platform';
              const gResp = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(leadgenId)}?fields=${fields}&access_token=${encodeURIComponent(token)}`);
              if (!gResp.ok) {
                throw new Error(`Graph API leadgen retornou HTTP ${gResp.status}`);
              }
              const gData = await gResp.json();
              const parsed = extractLeadFields(gData.field_data || []);
              leadName = parsed.name;
              leadPhone = parsed.phone;
              leadEmail = parsed.email;
              campaignName = String(gData.campaign_name || '');
              adsetName = String(gData.adset_name || '');
              adName = String(gData.ad_name || '');
              platform = String(gData.platform || 'fb');
            }
          }

          await admin.rpc('ingest_meta_leadgen_event', {
            p_organization_id: orgId,
            p_external_event_id: eventId,
            p_leadgen_id: leadgenId,
            p_form_id: formId,
            p_form_name: route?.external_asset_name || formId,
            p_page_id: pageId,
            p_ad_id: adId,
            p_ad_name: adName || null,
            p_adset_name: adsetName || null,
            p_campaign_name: campaignName || null,
            p_platform: platform,
            p_name: leadName,
            p_phone: leadPhone || null,
            p_email: leadEmail || null,
            p_notes: null
          });
        } catch (err) {
          const msg = (err as Error)?.message || 'Falha ao buscar lead na Graph API';
          await admin.from('crm_webhook_events').upsert({
            organization_id: orgId,
            provider: 'meta_lead_ads',
            event_type: 'leadgen',
            external_event_id: eventId,
            signature_valid: true,
            status: 'failed',
            http_status: 502,
            error_summary: msg.slice(0, 200),
            meta_summary: { leadgen_id: leadgenId, form_id: formId }
          }, { onConflict: 'provider,external_event_id' });

          await admin.from('crm_integration_alerts').insert({
            organization_id: orgId,
            integration_id: integrationId,
            severity: 'critical',
            alert_code: 'leadgen_fetch_failed',
            message: 'Falha ao consultar lead da Meta via API. Verifique se o token expirou ou reconecte a página.'
          });
        }
      }

      // 2. WhatsApp Cloud API (messages, statuses e coexistence smb_message_echoes)
      if (objectType === 'whatsapp_business_account') {
        const phoneNumberId = String(val?.metadata?.phone_number_id || '');
        const { data: waNum } = phoneNumberId
          ? await admin.from('crm_whatsapp_numbers').select('id, organization_id').eq('phone_number_id', phoneNumberId).maybeSingle()
          : { data: null };

        if (waNum?.organization_id) {
          // 2a. Mensagens recebidas de clientes (ou ecos do app mobile no modo Coexistence)
          const msgs = Array.isArray(val?.messages) ? val.messages : (Array.isArray(val?.message_echoes) ? val.message_echoes : []);
          const isEcho = field === 'smb_message_echoes';
          const contactName = val?.contacts?.[0]?.profile?.name || null;

          for (const m of msgs) {
            const wamid = String(m.id || '');
            const fromPhone = String(isEcho ? (m.to || m.from || '') : (m.from || ''));
            const mType = String(m.type || 'text');
            const textBody = m.text?.body || m.image?.caption || m.document?.caption || m.video?.caption || (m.location ? `Localização: ${m.location.name || `${m.location.latitude}, ${m.location.longitude}`}` : `[${mType}]`);
            const ref = m.referral || null;

            await admin.rpc('ingest_whatsapp_inbound_message', {
              p_organization_id: waNum.organization_id,
              p_whatsapp_number_id: waNum.id,
              p_external_message_id: wamid || null,
              p_from_phone: fromPhone,
              p_contact_name: contactName,
              p_message_type: mType,
              p_body_text: textBody,
              p_direction: isEcho ? 'outbound' : 'inbound',
              p_sender_type: isEcho ? 'agent' : 'contact',
              p_referral_ad_id: ref?.source_id || null,
              p_referral_headline: ref?.headline || null,
              p_referral_source_url: ref?.source_url || null
            });
          }

          // 2b. Atualizações de status (sent, delivered, read, failed)
          const statuses = Array.isArray(val?.statuses) ? val.statuses : [];
          for (const st of statuses) {
            const wamid = String(st.id || '');
            const statusVal = String(st.status || '');
            if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(statusVal)) continue;
            const nowIso = new Date().toISOString();
            const patch: Record<string, unknown> = { delivery_status: statusVal };
            if (statusVal === 'delivered') patch.delivered_at = nowIso;
            if (statusVal === 'read') patch.read_at = nowIso;
            if (statusVal === 'failed') {
              patch.error_code = String(st.errors?.[0]?.code || '');
              patch.error_message = String(st.errors?.[0]?.title || 'Falha de entrega');
            }
            await admin.from('crm_messages')
              .update(patch)
              .eq('organization_id', waNum.organization_id)
              .eq('external_message_id', wamid);
          }
        }
      }

      // 3. Instagram Direct (Messaging API — messages + Click-to-Direct referral)
      if (objectType === 'instagram') {
        const igAccountId = pageOrAccountId;
        const { data: igAcc } = igAccountId
          ? await admin.from('crm_instagram_accounts').select('organization_id').eq('ig_account_id', igAccountId).maybeSingle()
          : { data: null };

        const messagingList = Array.isArray(entry?.messaging) ? entry.messaging : (val?.message ? [val] : []);
        for (const ev of messagingList) {
          const mid = String(ev?.message?.mid || '');
          const senderId = String(ev?.sender?.id || '');
          if (!senderId || ev?.message?.is_echo) continue;
          const textBody = ev?.message?.text || (ev?.message?.attachments?.[0]?.type ? `[${ev.message.attachments[0].type}]` : '[Direct]');
          const ref = ev?.referral || ev?.message?.referral || null;

          if (igAcc?.organization_id) {
            await admin.rpc('ingest_instagram_direct_message', {
              p_organization_id: igAcc.organization_id,
              p_ig_sender_id: senderId,
              p_sender_username: `@ig_${senderId.slice(-6)}`,
              p_external_message_id: mid || null,
              p_message_type: ev?.message?.attachments?.[0]?.type || 'text',
              p_body_text: textBody,
              p_referral_ad_id: ref?.ad_id || null,
              p_referral_headline: ref?.ads_context_data?.ad_title || null
            });
          }
        }
      }
    }
  }
}

Deno.serve(async (req) => {
  const verifyToken = Deno.env.get('META_WEBHOOK_VERIFY_TOKEN') || '';
  const appSecret = Deno.env.get('META_APP_SECRET') || '';
  const encKey = Deno.env.get('CRM_SECRETS_ENCRYPTION_KEY') || appSecret;
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

  // 1. Desafio de verificação oficial da Meta (GET)
  if (req.method === 'GET') {
    const url = new URL(req.url);
    const mode = url.searchParams.get('hub.mode') || '';
    const token = url.searchParams.get('hub.verify_token') || '';
    const challenge = url.searchParams.get('hub.challenge') || '';
    if (mode === 'subscribe' && verifyToken && timingSafeEqualStr(token, verifyToken)) {
      return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    return new Response('Forbidden', { status: 403 });
  }

  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  if (!checkRateLimit(ip)) {
    return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), { status: 429, headers: { 'Content-Type': 'application/json' } });
  }

  const rawBytes = new Uint8Array(await req.arrayBuffer());
  const sigHeader = req.headers.get('x-hub-signature-256') || '';
  const sigOk = await verifyMetaSignature(rawBytes, sigHeader, appSecret);

  const admin = supabaseUrl && serviceRoleKey
    ? createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } })
    : null;

  if (!sigOk) {
    if (admin) {
      await admin.from('crm_webhook_events').insert({
        organization_id: null,
        provider: 'meta_lead_ads',
        event_type: 'signature_rejected',
        external_event_id: `invalid:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`,
        signature_valid: false,
        status: 'rejected_signature',
        http_status: 401,
        error_summary: 'Assinatura X-Hub-Signature-256 inválida ou ausente.'
      }).catch(() => {});
    }
    return new Response(JSON.stringify({ error: 'Invalid signature' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  }

  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  // Resposta imediata (200 OK) conforme requisito da Meta + processamento em segundo plano
  if (admin) {
    const task = processPayloadBackground(payload, admin, encKey);
    const rt = (globalThis as any).EdgeRuntime;
    if (rt && typeof rt.waitUntil === 'function') {
      rt.waitUntil(task);
    } else {
      await task;
    }
  }

  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
});
