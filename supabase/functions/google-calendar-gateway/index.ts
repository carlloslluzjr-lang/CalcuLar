// Edge Function: google-calendar-gateway
// Gerencia OAuth 2.0 + PKCE (state anti-CSRF), escolha/criação de agenda,
// consulta de conflitos (FreeBusy), criação/remarcação/cancelamento/troca de corretor
// com idempotência e retentativa exponencial, e sincronização incremental (2 vias).
// Nenhum token OAuth ou Client Secret jamais retorna ao navegador.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import {
  CORS_HEADERS,
  GOOGLE_CALENDAR_MIN_SCOPES,
  GOOGLE_OAUTH_AUTH_URL,
  GOOGLE_OAUTH_TOKEN_URL,
  GOOGLE_OAUTH_REVOKE_URL,
  GOOGLE_USERINFO_URL,
  jsonResponse,
  getGoogleConfig,
  generatePkcePair,
  hmacSha256Hex,
  sha256Hex,
  encryptSecret,
  decryptSecret,
  sanitizeErrorMessage,
  computeNextRetryIso,
  computeVisitSyncHash,
  buildGoogleVisitEventPayload,
  getValidGoogleAccessToken,
  googleApiFetch,
  writeGoogleSyncLog,
  setupOrRenewWatchChannel
} from '../_shared/google-calendar.ts';

async function syncSingleVisitOutbound(
  admin: ReturnType<typeof createClient>,
  params: {
    visitId: string;
    organizationId: string;
    actorId: string;
    actorEmail: string;
    operation: 'upsert' | 'cancel' | 'move_broker';
    previousBrokerUserId?: string | null;
    previousGoogleCalendarId?: string | null;
    previousGoogleEventId?: string | null;
    cancelReason?: string | null;
  }
) {
  const cfg = getGoogleConfig();
  const { data: visit } = await admin
    .from('crm_visits')
    .select('*')
    .eq('id', params.visitId)
    .eq('organization_id', params.organizationId)
    .maybeSingle();

  if (!visit) return { ok: false, status: 'not_found', error: 'Visita não encontrada.' };

  // Se trocou de corretor, tenta cancelar o evento anterior na agenda do corretor antigo
  if (params.operation === 'move_broker' && params.previousBrokerUserId && params.previousGoogleEventId) {
    const { data: oldConn } = await admin
      .from('crm_google_calendar_connections')
      .select('id, calendar_id, status')
      .eq('organization_id', params.organizationId)
      .eq('user_id', params.previousBrokerUserId)
      .maybeSingle();
    if (oldConn && oldConn.status === 'connected') {
      const oldTok = await getValidGoogleAccessToken(admin, oldConn.id);
      if (oldTok.ok) {
        const calId = params.previousGoogleCalendarId || oldConn.calendar_id || 'primary';
        await googleApiFetch(
          oldTok.accessToken,
          `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(params.previousGoogleEventId)}?sendUpdates=${visit.invite_client ? 'all' : 'none'}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
    }
  }

  const { data: conn } = await admin
    .from('crm_google_calendar_connections')
    .select('*')
    .eq('organization_id', params.organizationId)
    .eq('user_id', visit.broker_user_id)
    .maybeSingle();

  if (!conn || conn.status !== 'connected') {
    await admin.from('crm_visits').update({
      sync_status: 'not_connected',
      last_sync_error: null,
      updated_by: params.actorId
    }).eq('id', visit.id);
    return {
      ok: true,
      synced: false,
      sync_status: 'not_connected',
      message: 'Visita salva no CalcuLar. Google Agenda do corretor não está conectado (use o arquivo .ics ou conecte depois).'
    };
  }

  const tok = await getValidGoogleAccessToken(admin, conn.id);
  if (!tok.ok) {
    const nextRetry = computeNextRetryIso(visit.sync_retry_count || 0);
    await admin.from('crm_visits').update({
      sync_status: 'error',
      sync_retry_count: Number(visit.sync_retry_count || 0) + 1,
      next_retry_at: tok.code === 'token_revoked' ? null : nextRetry,
      last_sync_error: tok.error,
      updated_by: params.actorId
    }).eq('id', visit.id);

    await writeGoogleSyncLog(admin, {
      organizationId: params.organizationId,
      connectionId: conn.id,
      visitId: visit.id,
      userId: visit.broker_user_id,
      direction: 'outbound',
      action: params.operation,
      status: 'error',
      errorCode: tok.code,
      errorSummary: tok.error
    });
    return { ok: false, synced: false, sync_status: 'error', error: tok.error };
  }

  const calId = visit.google_calendar_id && params.operation !== 'move_broker'
    ? visit.google_calendar_id
    : (conn.calendar_id || 'primary');
  const sendUpdates = visit.invite_client && visit.client_email_invited ? 'all' : 'none';

  // Operação CANCELAR no Google Agenda
  if (params.operation === 'cancel') {
    if (!visit.google_event_id) {
      await admin.from('crm_visits').update({
        sync_status: 'synced',
        last_sync_error: null,
        last_synced_at: new Date().toISOString(),
        updated_by: params.actorId
      }).eq('id', visit.id);
      return { ok: true, synced: true, sync_status: 'synced', message: 'Visita cancelada.' };
    }

    const delRes = await googleApiFetch(
      tok.accessToken,
      `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(visit.google_event_id)}?sendUpdates=${sendUpdates}`,
      { method: 'DELETE' }
    );
    // 204 ou 404/410 (já apagado lá) significam cancelamento coerente
    if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
      const nowIso = new Date().toISOString();
      const syncHash = await computeVisitSyncHash({
        title: visit.title, startsAt: visit.starts_at, endsAt: visit.ends_at, location: visit.location, status: 'canceled'
      });
      await admin.from('crm_visits').update({
        sync_status: 'synced',
        last_sync_error: null,
        last_synced_at: nowIso,
        last_pushed_hash: syncHash,
        last_pushed_at: nowIso,
        updated_by: params.actorId
      }).eq('id', visit.id);
      await writeGoogleSyncLog(admin, {
        organizationId: params.organizationId, connectionId: conn.id, visitId: visit.id,
        userId: visit.broker_user_id, direction: 'outbound', action: 'cancel_event',
        status: 'success', httpStatus: delRes.status
      });
      return { ok: true, synced: true, sync_status: 'synced', message: 'Evento cancelado no Google Agenda.' };
    }

    const errMsg = sanitizeErrorMessage(delRes.data?.error?.message || `Google Calendar HTTP ${delRes.status}`);
    await admin.from('crm_visits').update({
      sync_status: 'error',
      sync_retry_count: Number(visit.sync_retry_count || 0) + 1,
      next_retry_at: computeNextRetryIso(visit.sync_retry_count || 0),
      last_sync_error: errMsg,
      updated_by: params.actorId
    }).eq('id', visit.id);
    await writeGoogleSyncLog(admin, {
      organizationId: params.organizationId, connectionId: conn.id, visitId: visit.id,
      userId: visit.broker_user_id, direction: 'outbound', action: 'cancel_event',
      status: 'error', httpStatus: delRes.status, errorSummary: errMsg
    });
    return { ok: false, synced: false, sync_status: 'error', error: errMsg };
  }

  // Operação CRIAR ou ATUALIZAR (idempotente pelo google_event_id existente)
  const [{ data: lead }, { data: dev }, { data: unit }, { data: brokerProf }] = await Promise.all([
    admin.from('customers').select('id, name, email, lgpd_consent_at').eq('id', visit.customer_id).maybeSingle(),
    visit.development_id ? admin.from('developments').select('id, name, city, state').eq('id', visit.development_id).maybeSingle() : Promise.resolve({ data: null }),
    visit.unit_id ? admin.from('units').select('id, block_name, unit_number').eq('id', visit.unit_id).maybeSingle() : Promise.resolve({ data: null }),
    admin.from('profiles').select('full_name, phone').eq('user_id', visit.broker_user_id).maybeSingle()
  ]);

  const syncHash = await computeVisitSyncHash({
    title: visit.title,
    startsAt: visit.starts_at,
    endsAt: visit.ends_at,
    location: visit.location,
    status: visit.status
  });

  const unitLabel = unit ? `${unit.block_name ? `Qd/Bl ${unit.block_name} · ` : ''}Unidade ${unit.unit_number}` : null;
  const allowInvite = Boolean(visit.invite_client && (visit.client_email_invited || lead?.email));
  const payload = buildGoogleVisitEventPayload({
    visitId: visit.id,
    organizationId: params.organizationId,
    leadId: visit.customer_id,
    leadName: lead?.name || 'Cliente',
    developmentName: dev?.name || null,
    unitLabel,
    brokerName: brokerProf?.full_name || visit.broker_label || null,
    brokerPhone: brokerProf?.phone || null,
    title: visit.title,
    startsAt: visit.starts_at,
    endsAt: visit.ends_at,
    timezone: visit.timezone || conn.timezone || 'America/Sao_Paulo',
    location: visit.location,
    inviteClient: allowInvite,
    clientEmail: allowInvite ? (visit.client_email_invited || lead?.email) : null,
    reminders: visit.reminders_json,
    appBaseUrl: cfg.appBaseUrl,
    syncHash
  });

  const existingEventId = params.operation === 'move_broker' ? null : visit.google_event_id;
  const apiPath = existingEventId
    ? `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(existingEventId)}?sendUpdates=${sendUpdates}`
    : `/calendars/${encodeURIComponent(calId)}/events?sendUpdates=${sendUpdates}`;
  const apiMethod = existingEventId ? 'PATCH' : 'POST';

  const gRes = await googleApiFetch(tok.accessToken, apiPath, {
    method: apiMethod,
    body: JSON.stringify(payload)
  });

  if (gRes.ok && gRes.data?.id) {
    const nowIso = new Date().toISOString();
    const attendeeStatus = Array.isArray(gRes.data.attendees) && gRes.data.attendees.length
      ? gRes.data.attendees[0]?.responseStatus || null
      : null;

    await admin.from('crm_visits').update({
      google_connection_id: conn.id,
      google_calendar_id: calId,
      google_event_id: String(gRes.data.id),
      google_event_link: gRes.data.htmlLink ? String(gRes.data.htmlLink) : null,
      google_etag: gRes.data.etag ? String(gRes.data.etag) : null,
      client_rsvp_status: attendeeStatus,
      sync_status: 'synced',
      sync_retry_count: 0,
      next_retry_at: null,
      last_sync_error: null,
      last_synced_at: nowIso,
      last_pushed_hash: syncHash,
      last_pushed_at: nowIso,
      updated_by: params.actorId
    }).eq('id', visit.id);

    await admin.from('crm_google_calendar_connections').update({
      last_synced_at: nowIso,
      last_error: null
    }).eq('id', conn.id);

    await writeGoogleSyncLog(admin, {
      organizationId: params.organizationId,
      connectionId: conn.id,
      visitId: visit.id,
      userId: visit.broker_user_id,
      direction: 'outbound',
      action: existingEventId ? 'update_event' : 'create_event',
      status: 'success',
      httpStatus: gRes.status,
      metadata: { google_event_id: gRes.data.id, calendar_id: calId, invited: allowInvite }
    });

    return {
      ok: true,
      synced: true,
      sync_status: 'synced',
      google_event_id: String(gRes.data.id),
      google_event_link: gRes.data.htmlLink ? String(gRes.data.htmlLink) : null
    };
  }

  const errMsg = sanitizeErrorMessage(gRes.data?.error?.message || `Google Calendar HTTP ${gRes.status}`);
  const nextRetry = computeNextRetryIso(visit.sync_retry_count || 0);
  await admin.from('crm_visits').update({
    sync_status: 'error',
    sync_retry_count: Number(visit.sync_retry_count || 0) + 1,
    next_retry_at: nextRetry,
    last_sync_error: errMsg,
    updated_by: params.actorId
  }).eq('id', visit.id);

  await writeGoogleSyncLog(admin, {
    organizationId: params.organizationId,
    connectionId: conn.id,
    visitId: visit.id,
    userId: visit.broker_user_id,
    direction: 'outbound',
    action: existingEventId ? 'update_event' : 'create_event',
    status: 'error',
    httpStatus: gRes.status,
    errorCode: String(gRes.data?.error?.status || `http_${gRes.status}`),
    errorSummary: errMsg
  });

  return { ok: false, synced: false, sync_status: 'error', error: errMsg, next_retry_at: nextRetry };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Configuração do servidor Supabase ausente.' }, 500);

  const authHeader = req.headers.get('Authorization') || '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return jsonResponse({ error: 'Autenticação necessária.' }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data: userRes, error: userErr } = await admin.auth.getUser(jwt);
  if (userErr || !userRes?.user) return jsonResponse({ error: 'Sessão inválida ou expirada.' }, 401);

  const actor = userRes.user;
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || 'get_status').trim();
  const orgId = String(body.organization_id || '').trim();
  if (!orgId) return jsonResponse({ error: 'organization_id obrigatório.' }, 400);

  const { data: membership } = await admin
    .from('organization_members')
    .select('role')
    .eq('organization_id', orgId)
    .eq('user_id', actor.id)
    .maybeSingle();

  if (!membership) return jsonResponse({ error: 'Usuário não pertence à empresa informada.' }, 403);
  const role = String(membership.role || 'viewer');
  const isManagerOrAbove = ['owner', 'admin', 'manager'].includes(role);
  const canWrite = ['owner', 'admin', 'manager', 'broker'].includes(role);
  const cfg = getGoogleConfig();

  try {
    // -------------------------------------------------------------------------
    // 1. STATUS DA CONEXÃO (SEM TOKENS!)
    // -------------------------------------------------------------------------
    if (action === 'get_status') {
      const [{ data: myConn }, { data: teamConns }] = await Promise.all([
        admin.from('crm_google_calendar_connections').select('*').eq('organization_id', orgId).eq('user_id', actor.id).maybeSingle(),
        isManagerOrAbove
          ? admin.from('crm_google_calendar_connections').select('id, user_id, google_account_email, calendar_summary, calendar_mode, status, two_way_enabled, last_synced_at, last_error, connected_at').eq('organization_id', orgId)
          : Promise.resolve({ data: [] })
      ]);

      const health = {
        GOOGLE_CLIENT_ID: Deno.env.get('GOOGLE_CLIENT_ID') ? 'present' : 'missing',
        GOOGLE_CLIENT_SECRET: Deno.env.get('GOOGLE_CLIENT_SECRET') ? 'present' : 'missing',
        GOOGLE_SECRETS_ENCRYPTION_KEY: (Deno.env.get('GOOGLE_SECRETS_ENCRYPTION_KEY') || Deno.env.get('CRM_SECRETS_ENCRYPTION_KEY')) ? 'present' : 'missing',
        GOOGLE_WEBHOOK_TOKEN_SECRET: Deno.env.get('GOOGLE_WEBHOOK_TOKEN_SECRET') ? 'present' : 'missing',
        APP_PUBLIC_URL: Deno.env.get('APP_PUBLIC_URL') ? 'present' : 'missing',
        edge_gateway: 'present',
        edge_webhook: 'present'
      };

      return jsonResponse({
        ok: true,
        google_configured: cfg.configured,
        health,
        webhook_url: cfg.webhookUrl,
        recommended_redirect_uri: `${cfg.appBaseUrl}/app.html`,
        scopes: GOOGLE_CALENDAR_MIN_SCOPES,
        connection: myConn || null,
        team_connections: teamConns || []
      });
    }

    // -------------------------------------------------------------------------
    // 2. GERAR URL OAUTH 2.0 + PKCE (S256) + STATE ASSINADO
    // -------------------------------------------------------------------------
    if (action === 'get_oauth_url') {
      if (!canWrite) return jsonResponse({ error: 'Perfil somente leitura não pode conectar contas Google.' }, 403);
      if (!cfg.configured) {
        return jsonResponse({
          error: 'GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET ainda não configurados nos Secrets do Supabase.',
          code: 'GOOGLE_NOT_CONFIGURED'
        }, 503);
      }

      const redirectUri = String(body.redirect_uri || `${cfg.appBaseUrl}/app.html`).trim();
      const { codeVerifier, codeChallenge } = await generatePkcePair();
      const nonce = crypto.randomUUID();
      const ts = String(Date.now());
      const statePayload = `${orgId}|${actor.id}|${nonce}|${ts}`;
      const sig = await hmacSha256Hex(cfg.clientSecret, statePayload);
      const state = btoa(`${statePayload}|${sig}`);
      const stateHash = await sha256Hex(state);

      const encVerifier = await encryptSecret(codeVerifier, cfg.encryptionSecret);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      await admin.from('crm_google_oauth_states').insert({
        state_hash: stateHash,
        organization_id: orgId,
        user_id: actor.id,
        code_verifier_enc: encVerifier.cipherB64,
        encryption_iv: encVerifier.ivB64,
        redirect_uri: redirectUri,
        expires_at: expiresAt
      });

      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GOOGLE_CALENDAR_MIN_SCOPES.join(' '),
        access_type: 'offline',
        include_granted_scopes: 'true',
        prompt: 'consent',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      });

      return jsonResponse({
        ok: true,
        oauth_url: `${GOOGLE_OAUTH_AUTH_URL}?${params.toString()}`,
        scopes: GOOGLE_CALENDAR_MIN_SCOPES
      });
    }

    // -------------------------------------------------------------------------
    // 3. TROCAR CODE POR TOKENS (SERVIDOR-ONLY + CRIPTOGRAFIA AES-256-GCM)
    // -------------------------------------------------------------------------
    if (action === 'exchange_code') {
      if (!canWrite) return jsonResponse({ error: 'Sem permissão para conectar Google Agenda.' }, 403);
      if (!cfg.configured) return jsonResponse({ error: 'Credenciais Google OAuth não configuradas no servidor.' }, 503);

      const code = String(body.code || '').trim();
      const state = String(body.state || '').trim();
      if (!code || !state) return jsonResponse({ error: 'Parâmetros code e state são obrigatórios.' }, 400);

      const stateHash = await sha256Hex(state);
      const { data: stateRow } = await admin
        .from('crm_google_oauth_states')
        .select('*')
        .eq('state_hash', stateHash)
        .eq('organization_id', orgId)
        .eq('user_id', actor.id)
        .is('consumed_at', null)
        .maybeSingle();

      if (!stateRow || new Date(stateRow.expires_at).getTime() < Date.now()) {
        return jsonResponse({ error: 'Autorização OAuth expirada ou inválida (state). Tente conectar novamente.' }, 400);
      }

      // Consome o state imediatamente (uso único, anti-replay)
      await admin.from('crm_google_oauth_states').update({ consumed_at: new Date().toISOString() }).eq('state_hash', stateHash);

      const codeVerifier = await decryptSecret(stateRow.code_verifier_enc, stateRow.encryption_iv, cfg.encryptionSecret);

      const tokenRes = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          code_verifier: codeVerifier,
          grant_type: 'authorization_code',
          redirect_uri: stateRow.redirect_uri
        })
      });
      const tokenJson = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenJson?.access_token) {
        return jsonResponse({ error: sanitizeErrorMessage(tokenJson?.error_description || 'Falha ao trocar código OAuth com o Google.') }, 400);
      }

      const accessToken = String(tokenJson.access_token);
      const refreshToken = tokenJson.refresh_token ? String(tokenJson.refresh_token) : null;
      const expiresIn = Math.max(300, Number(tokenJson.expires_in || 3599));
      const tokenExpIso = new Date(Date.now() + expiresIn * 1000).toISOString();
      const grantedScopes = String(tokenJson.scope || '').split(/\s+/).filter(Boolean);

      // Identifica a conta Google conectada (e-mail + sub)
      const uiRes = await fetch(GOOGLE_USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
      const uiJson = await uiRes.json().catch(() => ({}));
      const googleEmail = uiJson?.email ? String(uiJson.email).toLowerCase() : null;
      const googleSub = uiJson?.sub ? String(uiJson.sub) : null;

      const nowIso = new Date().toISOString();
      const { data: connRow, error: connErr } = await admin
        .from('crm_google_calendar_connections')
        .upsert({
          organization_id: orgId,
          user_id: actor.id,
          google_account_email: googleEmail,
          google_account_sub: googleSub,
          granted_scopes: grantedScopes,
          status: 'connected',
          token_expires_at: tokenExpIso,
          last_error: null,
          connected_at: nowIso,
          disconnected_at: null
        }, { onConflict: 'organization_id,user_id' })
        .select('*')
        .single();

      if (connErr || !connRow) return jsonResponse({ error: connErr?.message || 'Erro ao salvar conexão.' }, 400);

      const encAccess = await encryptSecret(accessToken, cfg.encryptionSecret);
      const encRefresh = refreshToken ? await encryptSecret(refreshToken, cfg.encryptionSecret) : null;

      const { data: prevSec } = await admin
        .from('crm_google_calendar_secrets')
        .select('encrypted_refresh_token, refresh_encryption_iv')
        .eq('connection_id', connRow.id)
        .maybeSingle();

      await admin.from('crm_google_calendar_secrets').upsert({
        connection_id: connRow.id,
        organization_id: orgId,
        user_id: actor.id,
        encrypted_access_token: encAccess.cipherB64,
        encryption_iv: encAccess.ivB64,
        encrypted_refresh_token: encRefresh?.cipherB64 || prevSec?.encrypted_refresh_token || null,
        refresh_encryption_iv: encRefresh?.ivB64 || prevSec?.refresh_encryption_iv || null,
        token_expires_at: tokenExpIso,
        rotated_at: nowIso
      }, { onConflict: 'connection_id' });

      await admin.from('crm_audit_logs').insert({
        organization_id: orgId,
        actor_id: actor.id,
        actor_label: actor.email || 'Usuário',
        action: 'google_calendar_connected',
        entity_type: 'crm_google_calendar_connections',
        entity_id: connRow.id,
        details: { google_account_email: googleEmail, scopes_count: grantedScopes.length }
      });

      await writeGoogleSyncLog(admin, {
        organizationId: orgId, connectionId: connRow.id, userId: actor.id,
        direction: 'oauth', action: 'connect', status: 'success', httpStatus: 200,
        metadata: { calendar_id: connRow.calendar_id }
      });

      // Inicia canal de notificações push (2 vias) sem bloquear a conexão caso falhe
      if (connRow.two_way_enabled !== false) {
        await setupOrRenewWatchChannel(admin, accessToken, connRow).catch(() => {});
      }

      return jsonResponse({ ok: true, connection: connRow, message: `Google Agenda conectado (${googleEmail || 'conta Google'}).` });
    }

    // -------------------------------------------------------------------------
    // 4. LISTAR AGENDAS / SELECIONAR / CRIAR AGENDA "Visitas CalcuLar"
    // -------------------------------------------------------------------------
    if (action === 'list_calendars') {
      const { data: conn } = await admin
        .from('crm_google_calendar_connections')
        .select('*')
        .eq('organization_id', orgId)
        .eq('user_id', actor.id)
        .maybeSingle();
      if (!conn) return jsonResponse({ error: 'Google Agenda não conectado.' }, 400);

      const tok = await getValidGoogleAccessToken(admin, conn.id);
      if (!tok.ok) return jsonResponse({ error: tok.error, code: tok.code }, 400);

      const listRes = await googleApiFetch(tok.accessToken, '/users/me/calendarList?minAccessRole=writer');
      if (!listRes.ok) return jsonResponse({ error: sanitizeErrorMessage(listRes.data?.error?.message || 'Erro ao listar agendas.') }, 400);

      const calendars = (listRes.data?.items || []).map((c: any) => ({
        id: String(c.id),
        summary: String(c.summary || c.id),
        primary: Boolean(c.primary),
        timeZone: c.timeZone || 'America/Sao_Paulo'
      }));
      return jsonResponse({ ok: true, calendars, selected_calendar_id: conn.calendar_id });
    }

    if (action === 'select_calendar' || action === 'create_app_calendar') {
      const { data: conn } = await admin
        .from('crm_google_calendar_connections')
        .select('*')
        .eq('organization_id', orgId)
        .eq('user_id', actor.id)
        .maybeSingle();
      if (!conn) return jsonResponse({ error: 'Google Agenda não conectado.' }, 400);

      const tok = await getValidGoogleAccessToken(admin, conn.id);
      if (!tok.ok) return jsonResponse({ error: tok.error, code: tok.code }, 400);

      let calendarId = String(body.calendar_id || 'primary').trim();
      let calendarSummary = String(body.calendar_summary || 'Agenda principal').trim();
      let calendarMode: 'primary' | 'app_calendar' | 'custom' = calendarId === 'primary' ? 'primary' : 'custom';

      if (action === 'create_app_calendar') {
        const tz = String(body.timezone || conn.timezone || 'America/Sao_Paulo');
        const created = await googleApiFetch(tok.accessToken, '/calendars', {
          method: 'POST',
          body: JSON.stringify({
            summary: 'Visitas CalcuLar',
            description: 'Agenda dedicada às visitas de clientes agendadas pelo CalcuLar CRM.',
            timeZone: tz
          })
        });
        if (!created.ok || !created.data?.id) {
          return jsonResponse({ error: sanitizeErrorMessage(created.data?.error?.message || 'Falha ao criar agenda Visitas CalcuLar.') }, 400);
        }
        calendarId = String(created.data.id);
        calendarSummary = 'Visitas CalcuLar';
        calendarMode = 'app_calendar';
      }

      const twoWay = body.two_way_enabled !== undefined ? Boolean(body.two_way_enabled) : conn.two_way_enabled;
      const tz = String(body.timezone || conn.timezone || 'America/Sao_Paulo');

      const { data: updated } = await admin
        .from('crm_google_calendar_connections')
        .update({ calendar_id: calendarId, calendar_summary: calendarSummary, calendar_mode: calendarMode, timezone: tz, two_way_enabled: twoWay })
        .eq('id', conn.id)
        .select('*')
        .single();

      if (updated && twoWay) {
        await setupOrRenewWatchChannel(admin, tok.accessToken, updated).catch(() => {});
      }

      return jsonResponse({ ok: true, connection: updated, message: `Agenda definida para "${calendarSummary}".` });
    }

    // -------------------------------------------------------------------------
    // 5. DESCONECTAR (REVOGA NO GOOGLE + APAGA TOKENS + PARA WATCH CHANNELS)
    // -------------------------------------------------------------------------
    if (action === 'disconnect') {
      const { data: conn } = await admin
        .from('crm_google_calendar_connections')
        .select('*')
        .eq('organization_id', orgId)
        .eq('user_id', actor.id)
        .maybeSingle();
      if (!conn) return jsonResponse({ ok: true, message: 'Nenhuma conexão ativa.' });

      const { data: sec } = await admin.from('crm_google_calendar_secrets').select('*').eq('connection_id', conn.id).maybeSingle();
      const { data: channels } = await admin.from('crm_google_calendar_watch_channels').select('*').eq('connection_id', conn.id).eq('status', 'active');

      // Para canais push ativos e revoga token no Google
      if (sec && cfg.encryptionSecret) {
        try {
          const accessTok = await decryptSecret(sec.encrypted_access_token, sec.encryption_iv, cfg.encryptionSecret);
          for (const ch of channels || []) {
            if (ch.resource_id) {
              await googleApiFetch(accessTok, '/channels/stop', {
                method: 'POST',
                body: JSON.stringify({ id: ch.channel_id, resourceId: ch.resource_id })
              }).catch(() => {});
            }
          }
          const toRevoke = sec.encrypted_refresh_token && sec.refresh_encryption_iv
            ? await decryptSecret(sec.encrypted_refresh_token, sec.refresh_encryption_iv, cfg.encryptionSecret).catch(() => accessTok)
            : accessTok;
          await fetch(`${GOOGLE_OAUTH_REVOKE_URL}?token=${encodeURIComponent(toRevoke)}`, { method: 'POST' }).catch(() => {});
        } catch {
          // Segue garantindo remoção local dos tokens
        }
      }

      await Promise.all([
        admin.from('crm_google_calendar_secrets').delete().eq('connection_id', conn.id),
        admin.from('crm_google_calendar_watch_channels').update({ status: 'stopped' }).eq('connection_id', conn.id),
        admin.from('crm_google_calendar_connections').update({
          status: 'disconnected',
          disconnected_at: new Date().toISOString(),
          token_expires_at: null,
          last_error: null
        }).eq('id', conn.id),
        admin.from('crm_audit_logs').insert({
          organization_id: orgId,
          actor_id: actor.id,
          actor_label: actor.email || 'Usuário',
          action: 'google_calendar_disconnected',
          entity_type: 'crm_google_calendar_connections',
          entity_id: conn.id,
          details: { google_account_email: conn.google_account_email }
        })
      ]);

      await writeGoogleSyncLog(admin, {
        organizationId: orgId, connectionId: conn.id, userId: actor.id,
        direction: 'oauth', action: 'disconnect', status: 'success', httpStatus: 200
      });

      return jsonResponse({ ok: true, message: 'Google Agenda desconectado e tokens removidos do servidor.' });
    }

    // -------------------------------------------------------------------------
    // 6. VERIFICAÇÃO DE CONFLITOS (FREEBUSY GOOGLE + VISITAS LOCAIS)
    // -------------------------------------------------------------------------
    if (action === 'check_conflicts') {
      const brokerUserId = String(body.broker_user_id || actor.id);
      const startsAt = String(body.starts_at || '');
      const endsAt = String(body.ends_at || '');
      const excludeVisitId = body.exclude_visit_id ? String(body.exclude_visit_id) : null;
      if (!startsAt || !endsAt) return jsonResponse({ error: 'starts_at e ends_at são obrigatórios.' }, 400);

      // Conflitos locais no CalcuLar
      let qLocal = admin
        .from('crm_visits')
        .select('id, title, starts_at, ends_at, location, status')
        .eq('organization_id', orgId)
        .eq('broker_user_id', brokerUserId)
        .in('status', ['scheduled', 'rescheduled'])
        .lt('starts_at', endsAt)
        .gt('ends_at', startsAt);
      if (excludeVisitId) qLocal = qLocal.neq('id', excludeVisitId);
      const { data: localOverlaps } = await qLocal;

      const googleBusy: Array<{ start: string; end: string }> = [];
      let googleChecked = false;
      let googleConnected = false;

      const { data: conn } = await admin
        .from('crm_google_calendar_connections')
        .select('*')
        .eq('organization_id', orgId)
        .eq('user_id', brokerUserId)
        .maybeSingle();

      if (conn && conn.status === 'connected') {
        googleConnected = true;
        const tok = await getValidGoogleAccessToken(admin, conn.id);
        if (tok.ok) {
          const calId = conn.calendar_id || 'primary';
          const fbRes = await googleApiFetch(tok.accessToken, '/freeBusy', {
            method: 'POST',
            body: JSON.stringify({
              timeMin: new Date(startsAt).toISOString(),
              timeMax: new Date(endsAt).toISOString(),
              timeZone: conn.timezone || 'America/Sao_Paulo',
              items: [{ id: calId }]
            })
          });
          if (fbRes.ok) {
            googleChecked = true;
            const busyList = fbRes.data?.calendars?.[calId]?.busy || [];
            for (const b of busyList) {
              if (b.start && b.end) googleBusy.push({ start: String(b.start), end: String(b.end) });
            }
          }
        }
      }

      return jsonResponse({
        ok: true,
        google_connected: googleConnected,
        google_checked: googleChecked,
        local_conflicts: localOverlaps || [],
        google_busy: googleBusy,
        has_conflict: (localOverlaps || []).length > 0 || googleBusy.length > 0
      });
    }

    // -------------------------------------------------------------------------
    // 7. SINCRONIZAR VISITA (CRIAR / REMARCAR / CANCELAR / TROCAR CORRETOR)
    // -------------------------------------------------------------------------
    if (action === 'sync_visit') {
      if (!canWrite) return jsonResponse({ error: 'Sem permissão para sincronizar visitas.' }, 403);
      const visitId = String(body.visit_id || '').trim();
      const operation = ['upsert', 'cancel', 'move_broker'].includes(body.operation) ? body.operation : 'upsert';
      if (!visitId) return jsonResponse({ error: 'visit_id obrigatório.' }, 400);

      const res = await syncSingleVisitOutbound(admin, {
        visitId,
        organizationId: orgId,
        actorId: actor.id,
        actorEmail: actor.email || 'Usuário',
        operation,
        previousBrokerUserId: body.previous_broker_user_id || null,
        previousGoogleCalendarId: body.previous_google_calendar_id || null,
        previousGoogleEventId: body.previous_google_event_id || null,
        cancelReason: body.cancel_reason || null
      });
      return jsonResponse(res, res.ok ? 200 : 200);
    }

    // -------------------------------------------------------------------------
    // 8. REENVIAR VISITAS PENDENTES / COM ERRO
    // -------------------------------------------------------------------------
    if (action === 'sync_pending_visits') {
      if (!canWrite) return jsonResponse({ error: 'Sem permissão.' }, 403);
      let q = admin
        .from('crm_visits')
        .select('id, status')
        .eq('organization_id', orgId)
        .in('sync_status', ['pending', 'error', 'not_connected'])
        .in('status', ['scheduled', 'rescheduled'])
        .limit(30);
      if (!isManagerOrAbove) q = q.eq('broker_user_id', actor.id);
      const { data: pending } = await q;

      let syncedCount = 0;
      let failedCount = 0;
      for (const v of pending || []) {
        const r = await syncSingleVisitOutbound(admin, {
          visitId: v.id,
          organizationId: orgId,
          actorId: actor.id,
          actorEmail: actor.email || 'Usuário',
          operation: 'upsert'
        });
        if (r.synced) syncedCount++;
        else failedCount++;
      }
      return jsonResponse({ ok: true, total: (pending || []).length, synced: syncedCount, failed: failedCount });
    }

    // -------------------------------------------------------------------------
    // 9. ATIVAR / RENOVAR CANAL PUSH (2 VIAS)
    // -------------------------------------------------------------------------
    if (action === 'setup_watch') {
      const { data: conn } = await admin
        .from('crm_google_calendar_connections')
        .select('*')
        .eq('organization_id', orgId)
        .eq('user_id', actor.id)
        .maybeSingle();
      if (!conn || conn.status !== 'connected') return jsonResponse({ error: 'Conecte o Google Agenda primeiro.' }, 400);

      const tok = await getValidGoogleAccessToken(admin, conn.id);
      if (!tok.ok) return jsonResponse({ error: tok.error }, 400);

      const res = await setupOrRenewWatchChannel(admin, tok.accessToken, conn);
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    return jsonResponse({ error: `Ação "${action}" não suportada.` }, 400);
  } catch (err) {
    return jsonResponse({ error: sanitizeErrorMessage(err) }, 500);
  }
});
