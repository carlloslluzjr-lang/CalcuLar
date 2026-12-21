// Utilitários oficiais da integração Google Agenda (Google Calendar API v3 + OAuth 2.0 + PKCE).
// Documentação verificada: Google Identity OAuth 2.0 e Google Calendar API v3.
// Regras obrigatórias de segurança:
// - Escopos mínimos restritos ao Calendar + email (nunca Gmail, Drive ou Contatos);
// - Tokens OAuth (access_token e refresh_token) cifrados em AES-256-GCM somente no servidor;
// - Nunca registra tokens, client_secret ou dados sensíveis de clientes (CPF, renda, docs) em logs ou eventos Google.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS'
};

export const GOOGLE_CALENDAR_MIN_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.app.created'
] as const;

export const GOOGLE_OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_OAUTH_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
export const GOOGLE_CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

export function getGoogleConfig() {
  const clientId = (Deno.env.get('GOOGLE_CLIENT_ID') || '').trim();
  const clientSecret = (Deno.env.get('GOOGLE_CLIENT_SECRET') || '').trim();
  const encryptionSecret = (
    Deno.env.get('GOOGLE_SECRETS_ENCRYPTION_KEY') ||
    Deno.env.get('CRM_SECRETS_ENCRYPTION_KEY') ||
    clientSecret
  ).trim();
  const appBaseUrl = (Deno.env.get('APP_PUBLIC_URL') || 'https://calcular-nine-sigma.vercel.app').replace(/\/+$/, '');
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || '').replace(/\/+$/, '');
  const webhookUrl = `${supabaseUrl}/functions/v1/google-calendar-webhook`;
  const webhookTokenSecret = (Deno.env.get('GOOGLE_WEBHOOK_TOKEN_SECRET') || encryptionSecret || 'calcular-gcal-wh').trim();

  return {
    clientId,
    clientSecret,
    encryptionSecret,
    appBaseUrl,
    supabaseUrl,
    webhookUrl,
    webhookTokenSecret,
    configured: Boolean(clientId && clientSecret && encryptionSecret)
  };
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function generatePkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = base64UrlEncode(randomBytes);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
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

export function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getAesKey(rawSecret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawSecret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(plain: string, secret: string): Promise<{ cipherB64: string; ivB64: string }> {
  const key = await getAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return {
    cipherB64: btoa(String.fromCharCode(...new Uint8Array(encrypted))),
    ivB64: btoa(String.fromCharCode(...iv))
  };
}

export async function decryptSecret(cipherB64: string, ivB64: string, secret: string): Promise<string> {
  const key = await getAesKey(secret);
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const cipher = Uint8Array.from(atob(cipherB64), (c) => c.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(decrypted);
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Erro na integração Google Agenda.');
  // Remove qualquer eventual token/bearer acidental
  return raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/ya29\.[A-Za-z0-9\-._]+/g, '[REDACTED_TOKEN]')
    .replace(/1\/\/[A-Za-z0-9\-._]+/g, '[REDACTED_REFRESH]')
    .slice(0, 280);
}

export function computeNextRetryIso(retryCount: number): string {
  const delaysMin = [2, 10, 30, 120, 360];
  const mins = delaysMin[Math.min(delaysMin.length - 1, Math.max(0, retryCount))];
  return new Date(Date.now() + mins * 60 * 1000).toISOString();
}

export async function computeVisitSyncHash(params: {
  title: string;
  startsAt: string;
  endsAt: string;
  location?: string | null;
  status?: string | null;
}): Promise<string> {
  const norm = [
    String(params.title || '').trim(),
    new Date(params.startsAt).toISOString(),
    new Date(params.endsAt).toISOString(),
    String(params.location || '').trim(),
    String(params.status || 'scheduled').trim()
  ].join('|');
  return await sha256Hex(norm);
}

// Monta payload do evento Google Agenda respeitando estritamente a LGPD (dados mínimos)
export function buildGoogleVisitEventPayload(params: {
  visitId: string;
  organizationId: string;
  leadId: string;
  leadName: string;
  developmentName?: string | null;
  unitLabel?: string | null;
  brokerName?: string | null;
  brokerPhone?: string | null;
  title?: string | null;
  startsAt: string;
  endsAt: string;
  timezone?: string | null;
  location?: string | null;
  inviteClient?: boolean;
  clientEmail?: string | null;
  reminders?: Array<{ method?: string; minutes?: number }> | null;
  appBaseUrl: string;
  syncHash: string;
}) {
  const tz = params.timezone || 'America/Sao_Paulo';
  const summary =
    (params.title || '').trim() ||
    `Visita: ${params.leadName}${params.developmentName ? ` · ${params.developmentName}` : ''}`;

  // LGPD: NUNCA inclui CPF, renda, documentos, observações sensíveis ou dados bancários
  const descLines = [
    `Visita agendada pelo CalcuLar`,
    `Cliente: ${params.leadName}`,
    params.developmentName ? `Empreendimento: ${params.developmentName}` : null,
    params.unitLabel ? `Unidade / Lote: ${params.unitLabel}` : null,
    params.brokerName ? `Corretor responsável: ${params.brokerName}` : null,
    params.brokerPhone ? `Contato do corretor: ${params.brokerPhone}` : null,
    '',
    `Abrir lead no CalcuLar: ${params.appBaseUrl}/app.html?view=crm&lead=${encodeURIComponent(params.leadId)}`
  ].filter((x) => x !== null);

  const overrides = Array.isArray(params.reminders) && params.reminders.length
    ? params.reminders
        .map((r) => ({
          method: r?.method === 'email' ? 'email' : 'popup',
          minutes: Math.max(0, Math.min(40320, Number(r?.minutes ?? 60)))
        }))
        .slice(0, 5)
    : [
        { method: 'popup', minutes: 1440 },
        { method: 'popup', minutes: 60 }
      ];

  const eventBody: Record<string, unknown> = {
    summary: summary.slice(0, 180),
    location: params.location ? String(params.location).trim().slice(0, 300) : undefined,
    description: descLines.join('\n'),
    start: { dateTime: new Date(params.startsAt).toISOString(), timeZone: tz },
    end: { dateTime: new Date(params.endsAt).toISOString(), timeZone: tz },
    reminders: {
      useDefault: false,
      overrides
    },
    extendedProperties: {
      private: {
        calcular_visit_id: params.visitId,
        calcular_org_id: params.organizationId,
        calcular_lead_id: params.leadId,
        calcular_sync_hash: params.syncHash
      }
    }
  };

  if (params.inviteClient && params.clientEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.clientEmail.trim())) {
    eventBody.attendees = [{ email: params.clientEmail.trim().toLowerCase(), displayName: params.leadName }];
  }

  return eventBody;
}

export async function getValidGoogleAccessToken(
  admin: ReturnType<typeof createClient>,
  connectionId: string
): Promise<{ ok: true; accessToken: string; connection: any } | { ok: false; code: string; error: string }> {
  const cfg = getGoogleConfig();
  if (!cfg.configured) {
    return { ok: false, code: 'google_not_configured', error: 'Credenciais GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET ainda não configuradas no servidor.' };
  }

  const [{ data: conn }, { data: secretRow }] = await Promise.all([
    admin.from('crm_google_calendar_connections').select('*').eq('id', connectionId).maybeSingle(),
    admin.from('crm_google_calendar_secrets').select('*').eq('connection_id', connectionId).maybeSingle()
  ]);

  if (!conn || !secretRow || conn.status === 'disconnected') {
    return { ok: false, code: 'not_connected', error: 'Google Agenda não conectado para este corretor.' };
  }

  const expMs = secretRow.token_expires_at ? new Date(secretRow.token_expires_at).getTime() : 0;
  // Se ainda tem pelo menos 2 minutos de validade, reutiliza access_token atual
  if (expMs > Date.now() + 120000) {
    try {
      const accessToken = await decryptSecret(secretRow.encrypted_access_token, secretRow.encryption_iv, cfg.encryptionSecret);
      return { ok: true, accessToken, connection: conn };
    } catch {
      return { ok: false, code: 'decrypt_failed', error: 'Falha ao ler token criptografado no servidor. Reconecte sua conta Google.' };
    }
  }

  // Renova automaticamente usando refresh_token
  if (!secretRow.encrypted_refresh_token || !secretRow.refresh_encryption_iv) {
    await markConnectionRevoked(admin, conn, 'Refresh token ausente. Clique em Reconectar com o Google.');
    return { ok: false, code: 'refresh_token_missing', error: 'Sessão do Google expirou. Clique em Reconectar com o Google.' };
  }

  let refreshToken = '';
  try {
    refreshToken = await decryptSecret(secretRow.encrypted_refresh_token, secretRow.refresh_encryption_iv, cfg.encryptionSecret);
  } catch {
    await markConnectionRevoked(admin, conn, 'Não foi possível renovar o acesso Google. Reconecte a conta.');
    return { ok: false, code: 'refresh_decrypt_failed', error: 'Falha ao ler token de atualização. Reconecte sua conta Google.' };
  }

  const tokenRes = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });
  const tokenJson = await tokenRes.json().catch(() => ({}));

  if (!tokenRes.ok || !tokenJson?.access_token) {
    const gErr = String(tokenJson?.error || 'refresh_failed');
    if (gErr === 'invalid_grant' || tokenRes.status === 400 || tokenRes.status === 401) {
      await markConnectionRevoked(
        admin,
        conn,
        'Acesso revogado ou expirado no Google (em modo Teste do Google Cloud o token expira em 7 dias). Clique em Reconectar.'
      );
      return { ok: false, code: 'token_revoked', error: 'Conexão com o Google expirada ou revogada. Reconecte sua conta Google.' };
    }
    return { ok: false, code: gErr, error: sanitizeErrorMessage(tokenJson?.error_description || `Google OAuth HTTP ${tokenRes.status}`) };
  }

  const newAccessToken = String(tokenJson.access_token);
  const expiresIn = Math.max(300, Number(tokenJson.expires_in || 3599));
  const newExpIso = new Date(Date.now() + expiresIn * 1000).toISOString();
  const encAccess = await encryptSecret(newAccessToken, cfg.encryptionSecret);

  const secretPatch: Record<string, unknown> = {
    encrypted_access_token: encAccess.cipherB64,
    encryption_iv: encAccess.ivB64,
    token_expires_at: newExpIso,
    rotated_at: new Date().toISOString()
  };
  if (tokenJson.refresh_token) {
    const encRefresh = await encryptSecret(String(tokenJson.refresh_token), cfg.encryptionSecret);
    secretPatch.encrypted_refresh_token = encRefresh.cipherB64;
    secretPatch.refresh_encryption_iv = encRefresh.ivB64;
  }

  await Promise.all([
    admin.from('crm_google_calendar_secrets').update(secretPatch).eq('connection_id', connectionId),
    admin.from('crm_google_calendar_connections').update({
      status: 'connected',
      token_expires_at: newExpIso,
      last_error: null
    }).eq('id', connectionId)
  ]);

  return { ok: true, accessToken: newAccessToken, connection: { ...conn, status: 'connected', token_expires_at: newExpIso } };
}

export async function markConnectionRevoked(
  admin: ReturnType<typeof createClient>,
  conn: { id: string; organization_id: string; user_id: string; google_account_email?: string | null },
  reason: string
) {
  const safeReason = sanitizeErrorMessage(reason);
  await admin.from('crm_google_calendar_connections').update({
    status: 'revoked',
    last_error: safeReason
  }).eq('id', conn.id);

  await admin.from('crm_integration_alerts').insert({
    organization_id: conn.organization_id,
    integration_id: null,
    severity: 'warning',
    alert_code: 'google_calendar_disconnected',
    message: `Conexão Google Agenda (${conn.google_account_email || 'corretor'}) desconectada ou expirada: ${safeReason}`,
    status: 'open'
  });
}

export async function googleApiFetch(accessToken: string, path: string, init: RequestInit = {}) {
  const url = path.startsWith('http') ? path : `${GOOGLE_CALENDAR_API_BASE}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {})
    }
  });
  if (res.status === 204) return { ok: true, status: 204, data: null };
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

export async function writeGoogleSyncLog(
  admin: ReturnType<typeof createClient>,
  params: {
    organizationId: string;
    connectionId?: string | null;
    visitId?: string | null;
    userId?: string | null;
    direction: 'outbound' | 'inbound' | 'oauth' | 'watch' | 'reminder';
    action: string;
    status: 'success' | 'pending' | 'skipped_loop' | 'error' | 'retrying';
    httpStatus?: number | null;
    errorCode?: string | null;
    errorSummary?: string | null;
    metadata?: Record<string, unknown>;
  }
) {
  await admin.from('crm_google_calendar_sync_logs').insert({
    organization_id: params.organizationId,
    connection_id: params.connectionId || null,
    visit_id: params.visitId || null,
    user_id: params.userId || null,
    direction: params.direction,
    action: params.action,
    status: params.status,
    http_status: params.httpStatus ?? null,
    error_code: params.errorCode || null,
    error_summary: params.errorSummary ? sanitizeErrorMessage(params.errorSummary) : null,
    metadata_json: params.metadata || {}
  });
}

export async function setupOrRenewWatchChannel(
  admin: ReturnType<typeof createClient>,
  accessToken: string,
  conn: { id: string; organization_id: string; user_id: string; calendar_id: string }
) {
  const cfg = getGoogleConfig();
  if (!cfg.webhookUrl.startsWith('https://')) {
    return { ok: false, error: 'Webhook HTTPS indisponível para canal push.' };
  }

  // Primeiro obtém um syncToken inicial (listagem enxuta a partir de agora - 7 dias)
  const timeMin = new Date(Date.now() - 7 * 86400000).toISOString();
  let nextSyncToken: string | null = null;
  let pageToken: string | null = null;
  for (let i = 0; i < 10; i++) {
    const qs = new URLSearchParams({
      singleEvents: 'false',
      showDeleted: 'true',
      maxResults: '250',
      timeMin
    });
    if (pageToken) qs.set('pageToken', pageToken);
    const listRes = await googleApiFetch(accessToken, `/calendars/${encodeURIComponent(conn.calendar_id)}/events?${qs.toString()}`);
    if (!listRes.ok) break;
    if (listRes.data?.nextSyncToken) {
      nextSyncToken = String(listRes.data.nextSyncToken);
      break;
    }
    pageToken = listRes.data?.nextPageToken || null;
    if (!pageToken) break;
  }

  const channelId = crypto.randomUUID();
  const rawToken = await hmacSha256Hex(cfg.webhookTokenSecret, `${channelId}|${conn.id}|${conn.calendar_id}`);
  const tokenHash = await sha256Hex(rawToken);
  // Google Calendar watch TTL máximo ~7 dias (604800s)
  const expirationMs = Date.now() + 6 * 86400000;

  const watchRes = await googleApiFetch(
    accessToken,
    `/calendars/${encodeURIComponent(conn.calendar_id)}/events/watch`,
    {
      method: 'POST',
      body: JSON.stringify({
        id: channelId,
        type: 'web_hook',
        address: cfg.webhookUrl,
        token: rawToken,
        expiration: String(expirationMs)
      })
    }
  );

  if (!watchRes.ok || !watchRes.data?.resourceId) {
    await writeGoogleSyncLog(admin, {
      organizationId: conn.organization_id,
      connectionId: conn.id,
      userId: conn.user_id,
      direction: 'watch',
      action: 'watch_setup',
      status: 'error',
      httpStatus: watchRes.status,
      errorCode: String(watchRes.data?.error?.status || 'watch_failed'),
      errorSummary: watchRes.data?.error?.message || `HTTP ${watchRes.status}`
    });
    return { ok: false, error: sanitizeErrorMessage(watchRes.data?.error?.message || 'Não foi possível criar canal push Google Calendar.') };
  }

  const realExpIso = watchRes.data.expiration
    ? new Date(Number(watchRes.data.expiration)).toISOString()
    : new Date(expirationMs).toISOString();

  await admin.from('crm_google_calendar_watch_channels').insert({
    organization_id: conn.organization_id,
    connection_id: conn.id,
    user_id: conn.user_id,
    calendar_id: conn.calendar_id,
    channel_id: channelId,
    resource_id: String(watchRes.data.resourceId),
    channel_token_hash: tokenHash,
    sync_token: nextSyncToken,
    expires_at: realExpIso,
    status: 'active'
  });

  await writeGoogleSyncLog(admin, {
    organizationId: conn.organization_id,
    connectionId: conn.id,
    userId: conn.user_id,
    direction: 'watch',
    action: 'watch_setup',
    status: 'success',
    httpStatus: 200,
    metadata: { calendar_id: conn.calendar_id, expires_at: realExpIso }
  });

  return { ok: true, channelId, expiresAt: realExpIso };
}
