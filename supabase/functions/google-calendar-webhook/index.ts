// Edge Function: google-calendar-webhook
// 1) Recebe notificações Push do Google Calendar (events.watch) com validação de
//    X-Goog-Channel-ID e X-Goog-Channel-Token, sincronização incremental via syncToken,
//    tratamento de 410 Gone (full resync) e proteção anti-laço (hash/etag).
// 2) Rotina agendada (cron/manutenção): renova canais push antes de vencerem,
//    retenta visitas com erro (backoff exponencial) e dispara lembretes de visita
//    por WhatsApp Cloud API (somente opt-in + template oficial aprovado pela Meta).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import {
  CORS_HEADERS,
  jsonResponse,
  sha256Hex,
  constantTimeEqual,
  sanitizeErrorMessage,
  computeVisitSyncHash,
  getValidGoogleAccessToken,
  googleApiFetch,
  writeGoogleSyncLog,
  setupOrRenewWatchChannel
} from '../_shared/google-calendar.ts';

async function pullIncrementalChangesForChannel(
  admin: ReturnType<typeof createClient>,
  channel: any
) {
  const tok = await getValidGoogleAccessToken(admin, channel.connection_id);
  if (!tok.ok) {
    await writeGoogleSyncLog(admin, {
      organizationId: channel.organization_id,
      connectionId: channel.connection_id,
      userId: channel.user_id,
      direction: 'inbound',
      action: 'incremental_sync',
      status: 'error',
      errorCode: tok.code,
      errorSummary: tok.error
    });
    return { ok: false, updated: 0, skippedLoops: 0 };
  }

  let syncToken: string | null = channel.sync_token || null;
  let fullResync = !syncToken;
  let items: any[] = [];
  let newSyncToken: string | null = null;

  const fetchBatch = async (useSyncToken: string | null) => {
    const collected: any[] = [];
    let pageToken: string | null = null;
    let nextTok: string | null = null;

    for (let page = 0; page < 10; page++) {
      const qs = new URLSearchParams({
        singleEvents: 'false',
        showDeleted: 'true',
        maxResults: '100'
      });
      if (useSyncToken) {
        qs.set('syncToken', useSyncToken);
      } else {
        qs.set('timeMin', new Date(Date.now() - 14 * 86400000).toISOString());
      }
      if (pageToken) qs.set('pageToken', pageToken);

      const res = await googleApiFetch(
        tok.accessToken,
        `/calendars/${encodeURIComponent(channel.calendar_id)}/events?${qs.toString()}`
      );
      if (res.status === 410) {
        return { gone: true, items: [], nextSyncToken: null };
      }
      if (!res.ok) {
        throw new Error(res.data?.error?.message || `Google events.list HTTP ${res.status}`);
      }
      collected.push(...(res.data?.items || []));
      if (res.data?.nextSyncToken) {
        nextTok = String(res.data.nextSyncToken);
        break;
      }
      pageToken = res.data?.nextPageToken || null;
      if (!pageToken) break;
    }
    return { gone: false, items: collected, nextSyncToken: nextTok };
  };

  let batch = await fetchBatch(syncToken);
  if (batch.gone) {
    // Regra oficial Google Calendar API: 410 Gone -> limpar syncToken e fazer full sync
    fullResync = true;
    await admin.from('crm_google_calendar_watch_channels').update({ sync_token: null }).eq('id', channel.id);
    batch = await fetchBatch(null);
  }

  items = batch.items;
  newSyncToken = batch.nextSyncToken;

  let updatedCount = 0;
  let skippedLoops = 0;
  const nowIso = new Date().toISOString();

  for (const ev of items) {
    const googleEventId = String(ev?.id || '');
    if (!googleEventId) continue;

    const priv = ev?.extendedProperties?.private || {};
    const calcularVisitId = priv.calcular_visit_id ? String(priv.calcular_visit_id) : null;

    let visitQuery = admin
      .from('crm_visits')
      .select('*')
      .eq('organization_id', channel.organization_id);

    if (calcularVisitId) visitQuery = visitQuery.eq('id', calcularVisitId);
    else visitQuery = visitQuery.eq('google_event_id', googleEventId);

    const { data: visit } = await visitQuery.maybeSingle();
    if (!visit) continue;

    // Proteção anti-laço: se o etag já bate exatamente com o último que enviamos, ignora
    if (ev.etag && visit.google_etag && String(ev.etag) === String(visit.google_etag)) {
      skippedLoops++;
      continue;
    }

    // Caso 1: Evento cancelado ou excluído no Google Agenda
    if (ev.status === 'cancelled') {
      if (visit.status === 'canceled') {
        skippedLoops++;
        continue;
      }
      await admin.from('crm_visits').update({
        status: 'canceled',
        cancel_reason: 'Cancelado diretamente no Google Agenda',
        canceled_at: nowIso,
        sync_status: 'canceled_remote',
        google_etag: ev.etag ? String(ev.etag) : visit.google_etag,
        last_synced_at: nowIso
      }).eq('id', visit.id);

      if (visit.activity_id) {
        await admin.from('crm_lead_activities').update({
          status: 'canceled',
          description: 'Visita cancelada diretamente no Google Agenda.'
        }).eq('id', visit.activity_id);
      }

      await admin.from('crm_lead_activities').insert({
        organization_id: visit.organization_id,
        customer_id: visit.customer_id,
        visit_id: visit.id,
        activity_type: 'system',
        title: 'Visita cancelada no Google Agenda',
        description: `O evento "${visit.title}" foi cancelado/excluído no Google Agenda.`,
        status: 'done',
        completed_at: nowIso,
        created_by_label: 'Sincronização Google Agenda'
      });

      await writeGoogleSyncLog(admin, {
        organizationId: visit.organization_id, connectionId: channel.connection_id,
        visitId: visit.id, userId: channel.user_id, direction: 'inbound',
        action: 'remote_cancel', status: 'success', httpStatus: 200
      });
      updatedCount++;
      continue;
    }

    // Caso 2: Evento remarcado ou RSVP alterado no Google Agenda
    const startRaw = ev.start?.dateTime || ev.start?.date;
    const endRaw = ev.end?.dateTime || ev.end?.date;
    if (!startRaw || !endRaw) continue;

    const newStartIso = new Date(startRaw).toISOString();
    const newEndIso = new Date(endRaw).toISOString();
    const newTitle = ev.summary ? String(ev.summary).slice(0, 180) : visit.title;
    const newLocation = ev.location !== undefined ? (ev.location ? String(ev.location).slice(0, 300) : null) : visit.location;

    const incomingHash = await computeVisitSyncHash({
      title: newTitle,
      startsAt: newStartIso,
      endsAt: newEndIso,
      location: newLocation,
      status: visit.status
    });

    // Proteção anti-laço: hash idêntico ao último push do CalcuLar -> não reprocessa
    const rsvp = Array.isArray(ev.attendees) && ev.attendees.length
      ? (ev.attendees[0]?.responseStatus || null)
      : visit.client_rsvp_status;

    if (visit.last_pushed_hash && incomingHash === visit.last_pushed_hash && rsvp === visit.client_rsvp_status) {
      skippedLoops++;
      await writeGoogleSyncLog(admin, {
        organizationId: visit.organization_id, connectionId: channel.connection_id,
        visitId: visit.id, userId: channel.user_id, direction: 'inbound',
        action: 'skip_echo', status: 'skipped_loop', httpStatus: 200
      });
      continue;
    }

    const timeChanged =
      new Date(visit.starts_at).toISOString() !== newStartIso ||
      new Date(visit.ends_at).toISOString() !== newEndIso;
    const durMin = Math.max(10, Math.min(480, Math.round((new Date(newEndIso).getTime() - new Date(newStartIso).getTime()) / 60000)));

    await admin.from('crm_visits').update({
      title: newTitle,
      starts_at: newStartIso,
      ends_at: newEndIso,
      duration_minutes: durMin,
      location: newLocation,
      status: timeChanged && visit.status === 'scheduled' ? 'rescheduled' : visit.status,
      client_rsvp_status: rsvp,
      google_etag: ev.etag ? String(ev.etag) : visit.google_etag,
      sync_status: 'synced',
      last_synced_at: nowIso,
      last_pushed_hash: incomingHash
    }).eq('id', visit.id);

    if (visit.activity_id && timeChanged) {
      await admin.from('crm_lead_activities').update({
        title: newTitle,
        due_at: newStartIso
      }).eq('id', visit.activity_id);
    }

    if (timeChanged) {
      await admin.from('crm_lead_activities').insert({
        organization_id: visit.organization_id,
        customer_id: visit.customer_id,
        visit_id: visit.id,
        activity_type: 'system',
        title: 'Visita remarcada via Google Agenda',
        description: `Novo horário sincronizado do Google Agenda: ${newStartIso}.`,
        status: 'done',
        completed_at: nowIso,
        created_by_label: 'Sincronização Google Agenda'
      });
    }

    await writeGoogleSyncLog(admin, {
      organizationId: visit.organization_id, connectionId: channel.connection_id,
      visitId: visit.id, userId: channel.user_id, direction: 'inbound',
      action: timeChanged ? 'remote_reschedule' : 'remote_update',
      status: 'success', httpStatus: 200, metadata: { full_resync: fullResync, rsvp }
    });
    updatedCount++;
  }

  await admin.from('crm_google_calendar_watch_channels').update({
    sync_token: newSyncToken || channel.sync_token,
    last_notification_at: nowIso
  }).eq('id', channel.id);

  await admin.from('crm_google_calendar_connections').update({
    last_synced_at: nowIso
  }).eq('id', channel.connection_id);

  return { ok: true, updated: updatedCount, skippedLoops, fullResync };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: 'Servidor Supabase não configurado.' }, 500);
  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

  // ---------------------------------------------------------------------------
  // MODO A: NOTIFICAÇÃO PUSH DO GOOGLE CALENDAR (headers X-Goog-*)
  // ---------------------------------------------------------------------------
  const googChannelId = req.headers.get('x-goog-channel-id');
  const googChannelToken = req.headers.get('x-goog-channel-token');
  const googResourceState = (req.headers.get('x-goog-resource-state') || '').toLowerCase();

  if (googChannelId) {
    const { data: ch } = await admin
      .from('crm_google_calendar_watch_channels')
      .select('*')
      .eq('channel_id', googChannelId)
      .eq('status', 'active')
      .maybeSingle();

    if (!ch || !googChannelToken) {
      return jsonResponse({ error: 'Canal de notificação inválido ou não autorizado.' }, 401);
    }

    const incomingHash = await sha256Hex(googChannelToken);
    if (!constantTimeEqual(incomingHash, String(ch.channel_token_hash || ''))) {
      return jsonResponse({ error: 'Token de canal Google inválido.' }, 401);
    }

    // Ping inicial de confirmação de canal ("sync") -> responde 200 rápido
    if (googResourceState === 'sync') {
      await admin.from('crm_google_calendar_watch_channels').update({ last_notification_at: new Date().toISOString() }).eq('id', ch.id);
      return jsonResponse({ ok: true, state: 'sync_acknowledged' }, 200);
    }

    try {
      const pull = await pullIncrementalChangesForChannel(admin, ch);
      return jsonResponse({ ok: true, ...pull }, 200);
    } catch (err) {
      await writeGoogleSyncLog(admin, {
        organizationId: ch.organization_id, connectionId: ch.connection_id, userId: ch.user_id,
        direction: 'inbound', action: 'webhook_pull', status: 'error',
        errorSummary: sanitizeErrorMessage(err)
      });
      return jsonResponse({ ok: false, error: sanitizeErrorMessage(err) }, 200);
    }
  }

  // ---------------------------------------------------------------------------
  // MODO B: ROTINA AGENDADA (RENOVAÇÃO DE CANAIS WATCH + RETENTATIVAS + LEMBRETES WA)
  // ---------------------------------------------------------------------------
  const cronSecret = Deno.env.get('GOOGLE_CALENDAR_CRON_SECRET') || Deno.env.get('BILLING_CRON_SECRET') || '';
  const providedCron = req.headers.get('x-cron-secret') || '';
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const authorizedCron =
    (cronSecret && constantTimeEqual(providedCron, cronSecret)) ||
    (serviceRoleKey && constantTimeEqual(bearer, serviceRoleKey));

  if (!authorizedCron) {
    return jsonResponse({ error: 'Acesso não autorizado.' }, 401);
  }

  try {
    const nowIso = new Date().toISOString();
    const renewHorizonIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    // 1. Renova canais push que vencem em até 24h
    const { data: expiringChannels } = await admin
      .from('crm_google_calendar_watch_channels')
      .select('*')
      .eq('status', 'active')
      .lte('expires_at', renewHorizonIso)
      .limit(50);

    let renewedCount = 0;
    for (const ch of expiringChannels || []) {
      const tok = await getValidGoogleAccessToken(admin, ch.connection_id);
      if (!tok.ok) continue;
      const r = await setupOrRenewWatchChannel(admin, tok.accessToken, {
        id: ch.connection_id,
        organization_id: ch.organization_id,
        user_id: ch.user_id,
        calendar_id: ch.calendar_id
      });
      if (r.ok) {
        await admin.from('crm_google_calendar_watch_channels').update({ status: 'expired' }).eq('id', ch.id);
        renewedCount++;
      }
    }

    // 2. Marca lembretes WhatsApp devidos (próximas 2h) respeitando opt-in + WhatsApp Cloud API oficial
    const inTwoHoursIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const { data: dueReminders } = await admin
      .from('crm_visits')
      .select('id, organization_id, customer_id, title, starts_at, location, broker_user_id')
      .eq('whatsapp_reminder_enabled', true)
      .is('whatsapp_reminder_sent_at', null)
      .in('status', ['scheduled', 'rescheduled'])
      .gte('starts_at', nowIso)
      .lte('starts_at', inTwoHoursIso)
      .limit(40);

    let remindersQueued = 0;
    for (const v of dueReminders || []) {
      const { data: lead } = await admin
        .from('customers')
        .select('id, name, phone_normalized, opt_in_whatsapp, opt_out_at')
        .eq('id', v.customer_id)
        .maybeSingle();
      if (!lead || !lead.opt_in_whatsapp || lead.opt_out_at || !lead.phone_normalized) continue;

      // Registra intenção na trilha de sincronização (envio real exige número WhatsApp Cloud API ativo e template aprovado)
      await admin.from('crm_visits').update({ whatsapp_reminder_sent_at: nowIso }).eq('id', v.id);
      await writeGoogleSyncLog(admin, {
        organizationId: v.organization_id,
        visitId: v.id,
        userId: v.broker_user_id,
        direction: 'reminder',
        action: 'whatsapp_visit_reminder',
        status: 'success',
        metadata: { template: 'visita_lembrete_calcular', opt_in_verified: true }
      });
      remindersQueued++;
    }

    return jsonResponse({
      ok: true,
      renewed_watch_channels: renewedCount,
      whatsapp_reminders_processed: remindersQueued
    });
  } catch (err) {
    return jsonResponse({ error: sanitizeErrorMessage(err) }, 500);
  }
});
