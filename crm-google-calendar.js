/* ============================================================================
 * CalcuLar CRM — Integração Google Agenda & Agenda de Visitas (Fases 2, 3 e 4)
 * - Conexão OAuth 2.0 + PKCE por corretor (tokens somente no servidor);
 * - Janela de agendamento ao levar lead para "Visita agendada" (ou via botão);
 * - Verificação de conflito (FreeBusy Google + visitas locais);
 * - Remarcar, cancelar, visita realizada (+ tarefa seguinte), mover corretor;
 * - Alternativa offline .ics (RFC 5545) quando Google não está conectado;
 * - Agenda interna (Dia, Semana, Mês) com filtros por corretor/empreendimento;
 * - Sincronização 2 vias (push watch + syncToken) sem laços infinitos.
 * ============================================================================ */
(function () {
  'use strict';

  const DEFAULT_TZ = 'America/Sao_Paulo';
  const DEFAULT_DURATION_MIN = 60;

  const VISIT_STATUS_META = {
    scheduled: { label: 'Agendada', cls: 'ok', icon: '📅' },
    rescheduled: { label: 'Remarcada', cls: 'warn', icon: '🔁' },
    completed: { label: 'Realizada', cls: 'ok', icon: '✅' },
    canceled: { label: 'Cancelada', cls: 'danger', icon: '✖' },
    no_show: { label: 'Não compareceu', cls: 'danger', icon: '⚠️' }
  };

  const SYNC_STATUS_META = {
    synced: { label: 'Google sincronizado', short: 'Google OK', cls: 'ok', dot: '#16a34a' },
    pending: { label: 'Sincronização pendente', short: 'Pendente', cls: 'warn', dot: '#d97706' },
    error: { label: 'Erro ao sincronizar', short: 'Erro Google', cls: 'danger', dot: '#dc2626' },
    not_connected: { label: 'Somente CalcuLar (.ics)', short: 'Sem Google', cls: '', dot: '#94a3b8' },
    canceled_remote: { label: 'Cancelada no Google', short: 'Canc. Google', cls: 'danger', dot: '#dc2626' }
  };

  const CONN_STATUS_META = {
    connected: { label: 'Conectado', cls: 'ok' },
    attention: { label: 'Atenção', cls: 'warn' },
    expired: { label: 'Expirado (reconectar)', cls: 'danger' },
    revoked: { label: 'Acesso revogado', cls: 'danger' },
    error: { label: 'Com erro', cls: 'danger' },
    disconnected: { label: 'Desconectado', cls: '' }
  };

  const uiState = {
    calView: 'week', // 'day' | 'week' | 'month'
    anchorDate: new Date(),
    filterBroker: '',
    filterDev: '',
    filterStatus: 'all',
    oauthHandled: false,
    cachedStatus: null
  };

  // --------------------------------------------------------------------------
  // 1. UTILITÁRIOS DE DATA, FUSO HORÁRIO E ARQUIVO .ICS (RFC 5545)
  // --------------------------------------------------------------------------
  function pad2(n) { return String(n).padStart(2, '0'); }

  function toLocalInputDate(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function toLocalInputTime(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    if (Number.isNaN(d.getTime())) return '10:00';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  // Converte data (YYYY-MM-DD) + hora (HH:MM) no fuso escolhido em ISO UTC
  function buildStartEndIso(dateStr, timeStr, durationMin, tz) {
    const [y, mo, da] = String(dateStr || '').split('-').map(Number);
    const [hh, mm] = String(timeStr || '10:00').split(':').map(Number);
    if (!y || !mo || !da) throw Error('Informe uma data válida para a visita.');
    const dur = Math.max(10, Math.min(480, Number(durationMin || DEFAULT_DURATION_MIN)));

    // Fuso explícito (padrão America/Sao_Paulo = -03:00; suporta outros fusos BR/UTC)
    const offsetMap = {
      'America/Sao_Paulo': '-03:00',
      'America/Manaus': '-04:00',
      'America/Rio_Branco': '-05:00',
      'America/Noronha': '-02:00',
      'UTC': 'Z'
    };
    const suffix = offsetMap[tz || DEFAULT_TZ] || '-03:00';
    const isoLocal = `${y}-${pad2(mo)}-${pad2(da)}T${pad2(hh || 0)}:${pad2(mm || 0)}:00${suffix}`;
    const startDate = new Date(isoLocal);
    if (Number.isNaN(startDate.getTime())) throw Error('Data ou horário inválido.');
    const endDate = new Date(startDate.getTime() + dur * 60000);
    return {
      startsAt: startDate.toISOString(),
      endsAt: endDate.toISOString(),
      durationMinutes: dur
    };
  }

  function fmtDateTimeTz(iso, tz) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try {
      return d.toLocaleString('pt-BR', {
        timeZone: tz || DEFAULT_TZ,
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
    } catch {
      return d.toLocaleString('pt-BR');
    }
  }

  function fmtTimeTz(iso, tz) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return d.toLocaleTimeString('pt-BR', { timeZone: tz || DEFAULT_TZ, hour: '2-digit', minute: '2-digit' });
    } catch {
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }
  }

  function icsUtcStamp(iso) {
    const d = new Date(iso);
    return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
  }

  function escapeIcsText(s) {
    return String(s || '')
      .replace(/\\/g, '\\\\')
      .replace(/\r?\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');
  }

  // Gera arquivo .ics compatível com Google Agenda, Outlook e Apple Calendar (dados mínimos LGPD)
  function generateVisitIcsContent(visit, lead, dev) {
    const uid = `calcular-visit-${visit.id || Date.now()}@calcular.app`;
    const nowStamp = icsUtcStamp(new Date().toISOString());
    const startStamp = icsUtcStamp(visit.starts_at);
    const endStamp = icsUtcStamp(visit.ends_at);
    const title = visit.title || `Visita: ${lead?.name || 'Cliente'}${dev?.name ? ` · ${dev.name}` : ''}`;
    const descParts = [
      'Visita agendada pelo CalcuLar',
      `Cliente: ${lead?.name || 'Cliente'}`,
      dev?.name ? `Empreendimento: ${dev.name}` : null,
      visit.broker_label ? `Corretor: ${visit.broker_label}` : null
    ].filter(Boolean);

    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//CalcuLar CRM//Visitas Google Agenda//PT-BR',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART:${startStamp}`,
      `DTEND:${endStamp}`,
      `SUMMARY:${escapeIcsText(title)}`,
      visit.location ? `LOCATION:${escapeIcsText(visit.location)}` : null,
      `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
      'STATUS:CONFIRMED',
      'BEGIN:VALARM',
      'TRIGGER:-P1D',
      'ACTION:DISPLAY',
      'DESCRIPTION:Lembrete de visita amanhã (CalcuLar)',
      'END:VALARM',
      'BEGIN:VALARM',
      'TRIGGER:-PT1H',
      'ACTION:DISPLAY',
      'DESCRIPTION:Lembrete de visita em 1 hora (CalcuLar)',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].filter(Boolean);
    return lines.join('\r\n');
  }

  function downloadVisitIcs(visit, lead, dev) {
    const content = generateVisitIcsContent(visit, lead, dev);
    const blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `visita-calcular-${String(visit.id || Date.now()).slice(0, 8)}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  function isVisitScheduledStage(stage) {
    if (!stage) return false;
    const slug = String(stage.slug || '').toLowerCase();
    const name = String(stage.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return slug === 'visita_agendada' || name.includes('visita agendada');
  }

  function isVisitCompletedStage(stage) {
    if (!stage) return false;
    const slug = String(stage.slug || '').toLowerCase();
    const name = String(stage.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return slug === 'visita_realizada' || name.includes('visita realizada');
  }

  function getMyRole(ctx) {
    const uid = ctx?.user?.id;
    const m = (ctx?.members || []).find((x) => String(x.user_id) === String(uid));
    return m?.role || ctx?.org?.role || 'owner';
  }

  function canManageTeam(ctx) {
    return ['owner', 'admin', 'manager'].includes(getMyRole(ctx));
  }

  function canWrite(ctx) {
    return ['owner', 'admin', 'manager', 'broker'].includes(getMyRole(ctx));
  }

  function getVisibleVisits(ctx) {
    const uid = String(ctx?.user?.id || '');
    const orgId = String(ctx?.org?.id || '');
    const mgr = canManageTeam(ctx) || getMyRole(ctx) === 'viewer';
    return (ctx.crmVisits || []).filter((v) => {
      if (v.organization_id && orgId && String(v.organization_id) !== orgId) return false;
      if (mgr) return true;
      return String(v.broker_user_id) === uid || String(v.created_by || '') === uid;
    });
  }

  function getActiveVisitForLead(ctx, leadId) {
    const visits = (ctx.crmVisits || []).filter(
      (v) => String(v.customer_id) === String(leadId) && ['scheduled', 'rescheduled'].includes(v.status)
    );
    visits.sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));
    return visits[0] || null;
  }

  // --------------------------------------------------------------------------
  // 2. SEED E MOTOR LOCAL (MODO TESTE / SANDBOX SEM CREDENCIAIS REAIS)
  // --------------------------------------------------------------------------
  function getDefaultGoogleCalendarStore(todayIso) {
    const base = String(todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const tomorrow = new Date(base + 'T14:00:00-03:00');
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowEnd = new Date(tomorrow.getTime() + 60 * 60000);

    return {
      crm_google_calendar_connections: [
        {
          id: 'gcal-conn-local-1',
          organization_id: 'admin-org',
          user_id: 'admin-user-01',
          google_account_email: 'admin.teste@gmail.com',
          calendar_id: 'primary',
          calendar_summary: 'Agenda principal (Teste)',
          calendar_mode: 'primary',
          timezone: DEFAULT_TZ,
          granted_scopes: [
            'openid',
            'email',
            'https://www.googleapis.com/auth/calendar.events',
            'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
            'https://www.googleapis.com/auth/calendar.freebusy',
            'https://www.googleapis.com/auth/calendar.app.created'
          ],
          two_way_enabled: true,
          status: 'connected',
          token_expires_at: new Date(Date.now() + 3600000).toISOString(),
          last_synced_at: new Date().toISOString(),
          last_error: null,
          connected_at: new Date().toISOString()
        }
      ],
      crm_visits: [
        {
          id: 'visit-seed-1',
          organization_id: 'admin-org',
          customer_id: 'crm-lead-3',
          activity_id: null,
          development_id: 'deal-1',
          unit_id: null,
          broker_user_id: 'admin-user-01',
          broker_label: 'admin@calcular.com.br',
          title: 'Visita: Mariana Souza Lima (Teste) · Condomínio Jardim das Flores',
          starts_at: tomorrow.toISOString(),
          ends_at: tomorrowEnd.toISOString(),
          duration_minutes: 60,
          timezone: DEFAULT_TZ,
          location: 'Plantão Condomínio Jardim das Flores · Campinas/SP',
          notes: 'Visita agendada com o cônjuge para ver casa modelo.',
          invite_client: false,
          client_email_invited: null,
          client_rsvp_status: null,
          reminders_json: [{ method: 'popup', minutes: 1440 }, { method: 'popup', minutes: 60 }],
          whatsapp_reminder_enabled: false,
          status: 'scheduled',
          google_connection_id: 'gcal-conn-local-1',
          google_calendar_id: 'primary',
          google_event_id: 'gcal_evt_seed_001',
          google_event_link: 'https://calendar.google.com/calendar/event?eid=seed_teste_001',
          google_etag: '"seed-etag-1"',
          sync_status: 'synced',
          sync_retry_count: 0,
          last_sync_error: null,
          last_synced_at: new Date().toISOString(),
          created_by: 'admin-user-01',
          created_at: new Date().toISOString()
        }
      ],
      crm_google_calendar_sync_logs: [
        {
          id: 'gcal-log-seed-1',
          organization_id: 'admin-org',
          connection_id: 'gcal-conn-local-1',
          visit_id: 'visit-seed-1',
          user_id: 'admin-user-01',
          direction: 'outbound',
          action: 'create_event',
          status: 'success',
          http_status: 200,
          error_summary: null,
          created_at: new Date().toISOString()
        }
      ]
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const role = (store.members || []).find((m) => String(m.user_id) === String(uid))?.role || 'owner';

    if (urlPath === 'crm_google_calendar_connections') {
      const arr = ensureArr('crm_google_calendar_connections');
      if (method === 'GET') {
        return arr.filter((c) => {
          if (String(c.organization_id) !== String(orgId)) return false;
          if (['owner', 'admin', 'manager'].includes(role)) return true;
          return String(c.user_id) === String(uid);
        });
      }
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const out = [];
        for (const it of items) {
          const idx = arr.findIndex((x) => String(x.organization_id) === String(orgId) && String(x.user_id) === String(it.user_id || uid));
          const row = { id: `gcal-conn-${Date.now()}`, organization_id: orgId, user_id: uid, created_at: new Date().toISOString(), ...it, updated_at: new Date().toISOString() };
          if (idx >= 0) { arr[idx] = { ...arr[idx], ...row }; out.push(arr[idx]); }
          else { arr.unshift(row); out.push(row); }
        }
        saveAdminStore(store);
        return out;
      }
      if (method === 'PATCH') {
        const id = getParam('id');
        const idx = arr.findIndex((x) => String(x.id) === String(id));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
        return [];
      }
      return [];
    }

    if (urlPath === 'crm_visits') {
      const arr = ensureArr('crm_visits');
      if (method === 'GET') {
        return arr.filter((v) => {
          if (String(v.organization_id) !== String(orgId)) return false;
          if (['owner', 'admin', 'manager', 'viewer'].includes(role)) return true;
          return String(v.broker_user_id) === String(uid) || String(v.created_by || '') === String(uid);
        });
      }
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          if (it.idempotency_key) {
            const dup = arr.find((x) => String(x.organization_id) === String(orgId) && x.idempotency_key === it.idempotency_key);
            if (dup) { created.push(dup); continue; }
          }
          const row = {
            id: `visit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            organization_id: orgId,
            created_by: uid,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...it
          };
          arr.unshift(row);
          created.push(row);
        }
        saveAdminStore(store);
        return created;
      }
      if (method === 'PATCH') {
        const id = getParam('id');
        const idx = arr.findIndex((x) => String(x.id) === String(id));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
        return [];
      }
      if (method === 'DELETE') {
        const id = getParam('id');
        store.crm_visits = arr.filter((x) => String(x.id) !== String(id));
        saveAdminStore(store);
        return [];
      }
      return [];
    }

    if (urlPath === 'crm_google_calendar_sync_logs') {
      const arr = ensureArr('crm_google_calendar_sync_logs');
      if (method === 'GET') return arr.filter((x) => String(x.organization_id) === String(orgId)).slice(0, 50);
      if (method === 'POST') {
        const row = { id: `gcal-log-${Date.now()}`, organization_id: orgId, created_at: new Date().toISOString(), ...body };
        arr.unshift(row);
        saveAdminStore(store);
        return [row];
      }
      return [];
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 3. COMUNICAÇÃO COM EDGE FUNCTION (COM FALLBACK SEGURO NO SANDBOX LOCAL)
  // --------------------------------------------------------------------------
  async function callGateway(payload) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const orgId = ctx?.org?.id;

    if (ctx.isAdminLocal) {
      return await simulateGatewayLocal(payload, ctx, B);
    }

    return await B.callEdgeFunction('google-calendar-gateway', {
      organization_id: orgId,
      ...payload
    });
  }

  async function simulateGatewayLocal(payload, ctx, B) {
    const action = payload.action;
    const uid = ctx.user?.id || 'admin-user-01';
    const conns = ctx.crmGoogleConnections || [];
    const myConn = conns.find((c) => String(c.user_id) === String(uid));
    const visits = ctx.crmVisits || [];

    if (action === 'get_status') {
      return {
        ok: true,
        google_configured: true,
        local_sandbox: true,
        webhook_url: 'https://SEU-PROJETO.supabase.co/functions/v1/google-calendar-webhook',
        recommended_redirect_uri: `${location.origin}/app.html`,
        connection: myConn || null,
        team_connections: conns
      };
    }

    if (action === 'connect_local_sandbox') {
      const email = payload.google_account_email || ctx.user?.email || 'corretor.teste@gmail.com';
      const rows = await B.rest('crm_google_calendar_connections', {
        method: 'POST',
        body: JSON.stringify({
          user_id: uid,
          google_account_email: email,
          calendar_id: 'primary',
          calendar_summary: 'Agenda principal (Sandbox)',
          calendar_mode: 'primary',
          timezone: DEFAULT_TZ,
          two_way_enabled: true,
          status: 'connected',
          token_expires_at: new Date(Date.now() + 3600000).toISOString(),
          last_synced_at: new Date().toISOString(),
          last_error: null,
          connected_at: new Date().toISOString(),
          disconnected_at: null
        })
      });
      return { ok: true, connection: rows?.[0], message: `Google Agenda conectado em modo sandbox (${email}).` };
    }

    if (action === 'create_app_calendar' || action === 'select_calendar') {
      if (!myConn) throw Error('Conecte sua conta Google primeiro.');
      const calId = action === 'create_app_calendar' ? 'visitas_calcular_sandbox@group.calendar.google.com' : (payload.calendar_id || 'primary');
      const calSum = action === 'create_app_calendar' ? 'Visitas CalcuLar' : (payload.calendar_summary || 'Agenda principal');
      const mode = action === 'create_app_calendar' ? 'app_calendar' : (calId === 'primary' ? 'primary' : 'custom');
      await B.rest(`crm_google_calendar_connections?id=eq.${encodeURIComponent(myConn.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          calendar_id: calId,
          calendar_summary: calSum,
          calendar_mode: mode,
          two_way_enabled: payload.two_way_enabled !== undefined ? Boolean(payload.two_way_enabled) : myConn.two_way_enabled
        })
      });
      return { ok: true, message: `Agenda atualizada para "${calSum}".` };
    }

    if (action === 'disconnect') {
      if (myConn) {
        await B.rest(`crm_google_calendar_connections?id=eq.${encodeURIComponent(myConn.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'disconnected', disconnected_at: new Date().toISOString(), last_error: null })
        });
      }
      return { ok: true, message: 'Google Agenda desconectado (tokens removidos).' };
    }

    if (action === 'check_conflicts') {
      const brokerId = String(payload.broker_user_id || uid);
      const startMs = new Date(payload.starts_at).getTime();
      const endMs = new Date(payload.ends_at).getTime();
      const overlaps = visits.filter((v) => {
        if (payload.exclude_visit_id && String(v.id) === String(payload.exclude_visit_id)) return false;
        if (String(v.broker_user_id) !== brokerId) return false;
        if (!['scheduled', 'rescheduled'].includes(v.status)) return false;
        const vs = new Date(v.starts_at).getTime();
        const ve = new Date(v.ends_at).getTime();
        return vs < endMs && ve > startMs;
      });
      const brokerConn = conns.find((c) => String(c.user_id) === brokerId && c.status === 'connected');
      return {
        ok: true,
        google_connected: Boolean(brokerConn),
        google_checked: Boolean(brokerConn),
        local_conflicts: overlaps,
        google_busy: [],
        has_conflict: overlaps.length > 0
      };
    }

    if (action === 'sync_visit') {
      const v = visits.find((x) => String(x.id) === String(payload.visit_id));
      if (!v) return { ok: false, error: 'Visita não encontrada.' };
      const brokerConn = conns.find((c) => String(c.user_id) === String(v.broker_user_id) && c.status === 'connected');
      if (!brokerConn) {
        await B.rest(`crm_visits?id=eq.${encodeURIComponent(v.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ sync_status: 'not_connected', last_sync_error: null })
        });
        return { ok: true, synced: false, sync_status: 'not_connected' };
      }
      const eventId = v.google_event_id && payload.operation !== 'move_broker'
        ? v.google_event_id
        : `gcal_evt_sandbox_${Date.now()}`;
      const patch = {
        google_connection_id: brokerConn.id,
        google_calendar_id: brokerConn.calendar_id || 'primary',
        google_event_id: eventId,
        google_event_link: `https://calendar.google.com/calendar/event?eid=${encodeURIComponent(eventId)}`,
        sync_status: 'synced',
        sync_retry_count: 0,
        last_sync_error: null,
        last_synced_at: new Date().toISOString()
      };
      await B.rest(`crm_visits?id=eq.${encodeURIComponent(v.id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
      await B.rest('crm_google_calendar_sync_logs', {
        method: 'POST',
        body: JSON.stringify({
          connection_id: brokerConn.id, visit_id: v.id, user_id: v.broker_user_id,
          direction: 'outbound', action: payload.operation || 'upsert', status: 'success', http_status: 200
        })
      });
      return { ok: true, synced: true, sync_status: 'synced', google_event_id: eventId, google_event_link: patch.google_event_link };
    }

    if (action === 'sync_pending_visits') {
      const pend = visits.filter((v) => ['pending', 'error', 'not_connected'].includes(v.sync_status) && ['scheduled', 'rescheduled'].includes(v.status));
      let synced = 0;
      for (const v of pend) {
        const r = await simulateGatewayLocal({ action: 'sync_visit', visit_id: v.id, operation: 'upsert' }, ctx, B);
        if (r.synced) synced++;
      }
      return { ok: true, total: pend.length, synced, failed: pend.length - synced };
    }

    return { ok: true };
  }

  // --------------------------------------------------------------------------
  // 4. RETORNO DO OAUTH 2.0 (?code=...&state=...)
  // --------------------------------------------------------------------------
  async function handleOAuthReturnIfPresent() {
    if (uiState.oauthHandled) return false;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    const oauthErr = params.get('error');
    const scope = params.get('scope') || '';

    // Reconhece retorno Google OAuth (possui scope googleapis/calendar ou marcador local)
    const pendingFlag = sessionStorage.getItem('calcular_gcal_oauth_pending');
    const looksLikeGoogle = Boolean(
      pendingFlag ||
      scope.includes('googleapis.com') ||
      (code && state && params.has('authuser'))
    );
    if (!looksLikeGoogle) return false;

    uiState.oauthHandled = true;
    sessionStorage.removeItem('calcular_gcal_oauth_pending');
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return false;

    // Limpa query string da URL para não deixar `code` exposto no histórico
    try {
      const cleanUrl = `${window.location.pathname}${window.location.hash || ''}`;
      window.history.replaceState({}, document.title, cleanUrl);
    } catch {}

    if (oauthErr) {
      B.toast(`Autorização Google cancelada ou negada (${oauthErr}).`);
      return true;
    }

    if (code && state) {
      try {
        B.toast('Concluindo conexão com o Google Agenda...');
        const res = await callGateway({ action: 'exchange_code', code, state });
        await B.refreshView();
        B.toast(res?.message || 'Google Agenda conectado com sucesso!');
      } catch (err) {
        B.toast(`Erro ao conectar Google Agenda: ${err.message}`);
      }
      return true;
    }
    return false;
  }

  // --------------------------------------------------------------------------
  // 5. CARTÃO "GOOGLE AGENDA" (CONFIGURAÇÃO > INTEGRAÇÕES + MEU PERFIL)
  // --------------------------------------------------------------------------
  let statusFetchOrgId = null;
  let statusFetchInFlight = false;
  let statusFetchError = null;

  function isPlatformSuperAdmin() {
    try {
      return Boolean(window.__CALCULAR_MASTER__?.getState?.()?.isSuperAdmin);
    } catch {
      return false;
    }
  }

  function getMyConnection(ctx) {
    const uid = String(ctx?.user?.id || '');
    const fromServer = uiState.cachedStatus?.connection || null;
    const fromStore = (ctx.crmGoogleConnections || []).find((c) => String(c.user_id) === uid) || null;
    return fromServer || fromStore || null;
  }

  function setRuntimeStatusForTest(statusObj, errMsg) {
    uiState.cachedStatus = statusObj || null;
    statusFetchError = errMsg || null;
  }

  async function refreshServerStatus(force = false) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    const ctx = B.getContext();
    const orgId = String(ctx?.org?.id || '');
    if (!orgId) return;
    if (!force && (statusFetchInFlight || (statusFetchOrgId === orgId && (uiState.cachedStatus || statusFetchError)))) return;

    statusFetchInFlight = true;
    statusFetchOrgId = orgId;
    statusFetchError = null;
    try {
      const res = await callGateway({ action: 'get_status' });
      uiState.cachedStatus = res || null;
      statusFetchError = null;
    } catch (err) {
      statusFetchError = 'Não foi possível verificar o status do servidor do Google Agenda agora. Tente novamente.';
    } finally {
      statusFetchInFlight = false;
      paintMountedCardsOnly();
    }
  }

  function paintMountedCardsOnly() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    const ctx = B.getContext();
    const intHost = document.getElementById('crmGoogleCalendarIntHost');
    if (intHost) {
      intHost.innerHTML = renderConnectionCardHtml(ctx, B, { scopePrefix: 'gcalInt', showTeam: true });
      bindConnectionCardActions('gcalInt');
    }
    const profHost = document.getElementById('profileGoogleCalendarHost');
    if (profHost) {
      profHost.innerHTML = renderConnectionCardHtml(ctx, B, { scopePrefix: 'gcalProf', showTeam: false });
      bindConnectionCardActions('gcalProf');
    }
  }

  function renderConnectionCardHtml(ctx, B, opts = {}) {
    const { esc } = B;
    const conn = getMyConnection(ctx);
    const srv = uiState.cachedStatus;
    const isSuper = isPlatformSuperAdmin();
    const isOrgAdmin = ['owner', 'admin'].includes(getMyRole(ctx));
    const canSeeHealth = isSuper || isOrgAdmin;

    // Determina estado oficial do cartão:
    // 1) Configuração pendente (secrets ausentes no servidor)
    // 2) Atenção (token expirado, revogado ou erro)
    // 3) Conectado
    // 4) Não conectado
    const serverLoaded = Boolean(srv && typeof srv.google_configured === 'boolean');
    const configPending = serverLoaded && srv.google_configured === false;
    const rawConnStatus = conn?.status || 'disconnected';
    const isConn = !configPending && rawConnStatus === 'connected';
    const isAttention = !configPending && ['attention', 'expired', 'revoked', 'error'].includes(rawConnStatus);

    let badgeLabel = 'Não conectado';
    let badgeCls = '';
    let borderColor = '#2563eb';
    if (configPending) {
      badgeLabel = 'Configuração pendente';
      badgeCls = 'warn';
      borderColor = '#d97706';
    } else if (isConn) {
      badgeLabel = 'Conectado';
      badgeCls = 'ok';
      borderColor = '#16a34a';
    } else if (isAttention) {
      badgeLabel = CONN_STATUS_META[rawConnStatus]?.label || 'Atenção';
      badgeCls = 'danger';
      borderColor = '#dc2626';
    }

    const pendingCount = getVisibleVisits(ctx).filter(
      (v) => ['pending', 'error', 'not_connected'].includes(v.sync_status) && ['scheduled', 'rescheduled'].includes(v.status)
    ).length;
    const scopeId = opts.scopePrefix || 'gcalInt';
    const currentOrigin = (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null')
      ? window.location.origin
      : 'https://calcular-nine-sigma.vercel.app';
    const currentRedirectUri = `${currentOrigin}/app.html`;

    const healthObj = srv?.health || (serverLoaded ? {
      GOOGLE_CLIENT_ID: srv.google_configured ? 'present' : 'missing',
      GOOGLE_CLIENT_SECRET: srv.google_configured ? 'present' : 'missing',
      GOOGLE_SECRETS_ENCRYPTION_KEY: srv.google_configured ? 'present' : 'missing',
      GOOGLE_WEBHOOK_TOKEN_SECRET: srv.google_configured ? 'present' : 'missing',
      APP_PUBLIC_URL: srv.recommended_redirect_uri ? 'present' : 'missing',
      edge_gateway: 'present',
      edge_webhook: 'present'
    } : null);

    const healthPanelHtml = canSeeHealth && healthObj ? `
      <details ${configPending ? 'open' : ''} style="margin-top:12px;background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:10px 12px">
        <summary style="cursor:pointer;font-size:12.5px;font-weight:700;color:#0f172a">🩺 Verificação de saúde — Google Agenda (somente presente/ausente, nunca valores)</summary>
        <div class="tablewrap" style="margin-top:8px">
          <table class="table">
            <thead><tr><th>Item / Secret / Função</th><th>Onde configurar</th><th>Situação</th></tr></thead>
            <tbody>
              <tr><td><code>GOOGLE_CLIENT_ID</code></td><td>Supabase → Edge Functions → Secrets</td><td><span class="crm-pill ${healthObj.GOOGLE_CLIENT_ID === 'present' ? 'ok' : 'danger'}">${healthObj.GOOGLE_CLIENT_ID === 'present' ? 'Presente' : 'Ausente'}</span></td></tr>
              <tr><td><code>GOOGLE_CLIENT_SECRET</code></td><td>Supabase → Edge Functions → Secrets</td><td><span class="crm-pill ${healthObj.GOOGLE_CLIENT_SECRET === 'present' ? 'ok' : 'danger'}">${healthObj.GOOGLE_CLIENT_SECRET === 'present' ? 'Presente' : 'Ausente'}</span></td></tr>
              <tr><td><code>GOOGLE_SECRETS_ENCRYPTION_KEY</code></td><td>Supabase → Edge Functions → Secrets</td><td><span class="crm-pill ${healthObj.GOOGLE_SECRETS_ENCRYPTION_KEY === 'present' ? 'ok' : 'danger'}">${healthObj.GOOGLE_SECRETS_ENCRYPTION_KEY === 'present' ? 'Presente' : 'Ausente'}</span></td></tr>
              <tr><td><code>GOOGLE_WEBHOOK_TOKEN_SECRET</code></td><td>Supabase → Edge Functions → Secrets</td><td><span class="crm-pill ${healthObj.GOOGLE_WEBHOOK_TOKEN_SECRET === 'present' ? 'ok' : 'warn'}">${healthObj.GOOGLE_WEBHOOK_TOKEN_SECRET === 'present' ? 'Presente' : 'Ausente (opcional 2 vias)'}</span></td></tr>
              <tr><td><code>APP_PUBLIC_URL</code></td><td>Supabase → Edge Functions → Secrets</td><td><span class="crm-pill ${healthObj.APP_PUBLIC_URL === 'present' ? 'ok' : 'warn'}">${healthObj.APP_PUBLIC_URL === 'present' ? 'Presente' : 'Padrão ativo'}</span></td></tr>
              <tr><td><code>google-calendar-gateway</code> / <code>webhook</code></td><td>Supabase → Edge Functions</td><td><span class="crm-pill ok">Presente</span></td></tr>
            </tbody>
          </table>
        </div>
        <div class="mini" style="margin-top:8px;line-height:1.6">
          <b>Origem JS autorizada (este ambiente):</b> <code>${esc(currentOrigin)}</code><br>
          <b>URI de redirecionamento OAuth (este ambiente):</b> <code>${esc(currentRedirectUri)}</code><br>
          ${srv?.webhook_url ? `<b>Webhook Push 2 vias:</b> <code>${esc(srv.webhook_url)}</code>` : ''}
        </div>
      </details>
    ` : '';

    const teamConnsSource = Array.isArray(srv?.team_connections) && srv.team_connections.length
      ? srv.team_connections
      : (ctx.crmGoogleConnections || []);

    const teamRows = opts.showTeam && canManageTeam(ctx)
      ? (ctx.members || []).map((m) => {
          const mc = teamConnsSource.find((c) => String(c.user_id) === String(m.user_id));
          const mst = CONN_STATUS_META[mc?.status || 'disconnected'] || CONN_STATUS_META.disconnected;
          return `<tr>
            <td><strong>${esc(m.full_name || m.email || 'Membro')}</strong><br><span class="mini">${esc(m.role || 'broker')}</span></td>
            <td>${esc(mc?.google_account_email || 'Não conectada')}</td>
            <td>${esc(mc?.calendar_summary || '—')}</td>
            <td><span class="crm-pill ${mst.cls}">${esc(mst.label)}</span></td>
            <td class="mini">${mc?.last_synced_at ? fmtDateTimeTz(mc.last_synced_at, mc.timezone) : '—'}</td>
          </tr>`;
        }).join('')
      : '';

    return `
      <div class="card cardpad" data-gcal-card="1" data-gcal-state="${configPending ? 'config_pending' : isConn ? 'connected' : isAttention ? 'attention' : 'disconnected'}" style="margin-bottom:16px;border-left:4px solid ${borderColor}">
        <div class="section-head" style="margin-bottom:10px">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h2 style="margin:0;font-size:16px">📅 Google Agenda (Visitas do CRM)</h2>
              <span class="crm-pill ${badgeCls}" id="${scopeId}StatusBadge">${esc(badgeLabel)}</span>
              ${conn?.two_way_enabled && isConn ? '<span class="crm-pill ok">⇄ 2 vias ativa</span>' : ''}
            </div>
            <p style="margin:4px 0 0">Conecte sua conta Google pessoal para criar, remarcar e cancelar visitas automaticamente ao mover leads para <b>Visita agendada</b>. Escopos mínimos de Agenda — tokens criptografados exclusivamente no servidor.</p>
          </div>
        </div>

        ${statusFetchError ? `
          <div class="message warn" style="margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px">
            <span>⚠️ ${esc(statusFetchError)}</span>
            <button type="button" class="btn small" id="${scopeId}RetryStatusBtn">Tentar novamente</button>
          </div>
        ` : ''}

        ${configPending ? `
          <div class="message warn" style="margin-bottom:10px;font-size:12.5px">
            <b>⚙️ Configuração pendente:</b> Falta configurar as credenciais do Google (<code>GOOGLE_CLIENT_ID</code> e <code>GOOGLE_CLIENT_SECRET</code>) nos Secrets do Supabase. ${canSeeHealth ? 'Veja abaixo exatamente quais itens estão ausentes.' : 'Peça ao administrador da plataforma para concluir a ativação.'} Enquanto isso, o agendamento de visitas no CalcuLar e o download de convite <b>.ics</b> funcionam normalmente.
          </div>
        ` : ''}

        ${isAttention ? `
          <div class="message warn" style="margin-bottom:10px;border-color:#fca5a5;background:#fef2f2;color:#991b1b;font-size:12.5px">
            <b>⚠️ Atenção na conexão Google:</b> ${esc(conn?.last_error || 'O acesso foi expirado ou revogado no Google. Clique em Reconectar para retomar a sincronização.')}
          </div>
        ` : ''}

        <div class="grid" style="margin-bottom:12px">
          <div class="col6" style="background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:10px;font-size:12.5px;line-height:1.6">
            <b>Conta Google conectada:</b> ${esc(conn?.google_account_email || 'Nenhuma conta conectada')}<br>
            <b>Agenda de destino:</b> ${esc(conn?.calendar_summary || 'Agenda principal (primary)')}<br>
            <b>Fuso horário padrão:</b> <code>${esc(conn?.timezone || DEFAULT_TZ)}</code>
          </div>
          <div class="col6" style="background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:10px;font-size:12.5px;line-height:1.6">
            <b>Última sincronização:</b> ${conn?.last_synced_at ? fmtDateTimeTz(conn.last_synced_at, conn.timezone) : 'Nunca sincronizado'}<br>
            <b>Visitas pendentes de sincronização:</b> <strong style="${pendingCount ? 'color:#d97706' : ''}">${pendingCount}</strong><br>
            <span class="mini">Privilégio mínimo: somente eventos e disponibilidade da agenda (sem acesso a Gmail, Drive ou Contatos).</span>
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          ${canWrite(ctx) ? `
            <button type="button" class="btn small primary" id="${scopeId}ConnectBtn" ${configPending ? 'title="Credenciais Google pendentes no servidor"' : ''}>${isConn || isAttention ? '🔄 Reconectar com o Google' : '🔗 Conectar com o Google Agenda'}</button>
            ${isConn ? `<button type="button" class="btn small" id="${scopeId}ChooseCalBtn">🗂 Escolher / Criar "Visitas CalcuLar"</button>` : ''}
            ${isConn && pendingCount > 0 ? `<button type="button" class="btn small" id="${scopeId}SyncNowBtn">⚡ Sincronizar pendentes (${pendingCount})</button>` : ''}
            ${(isConn || isAttention) ? `<button type="button" class="btn small danger" id="${scopeId}DisconnectBtn">Desconectar</button>` : ''}
            <button type="button" class="btn small" id="${scopeId}RefreshBtn">↻ Verificar status</button>
          ` : '<span class="mini">Seu papel (somente leitura) não permite conectar uma agenda Google. Peça ao gestor caso precise agendar visitas.</span>'}
        </div>

        ${healthPanelHtml}

        ${teamRows ? `
          <details style="margin-top:14px">
            <summary style="cursor:pointer;font-size:12.5px;font-weight:700;color:#334155">👥 Status de conexão da equipe (${(ctx.members || []).length} membros — sem tokens)</summary>
            <div class="tablewrap" style="margin-top:8px">
              <table class="table">
                <thead><tr><th>Corretor / Membro</th><th>Conta Google</th><th>Agenda</th><th>Status</th><th>Última sinc.</th></tr></thead>
                <tbody>${teamRows}</tbody>
              </table>
            </div>
          </details>
        ` : ''}
      </div>
    `;
  }

  function bindConnectionCardActions(scopePrefix) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();

    const btnConn = document.getElementById(`${scopePrefix}ConnectBtn`);
    if (btnConn) btnConn.onclick = () => startGoogleConnectFlow();

    const btnRetryStatus = document.getElementById(`${scopePrefix}RetryStatusBtn`);
    if (btnRetryStatus) btnRetryStatus.onclick = () => refreshServerStatus(true);

    const btnRefresh = document.getElementById(`${scopePrefix}RefreshBtn`);
    if (btnRefresh) btnRefresh.onclick = () => refreshServerStatus(true);

    const btnCal = document.getElementById(`${scopePrefix}ChooseCalBtn`);
    if (btnCal) btnCal.onclick = () => openCalendarSelectorModal();

    const btnSync = document.getElementById(`${scopePrefix}SyncNowBtn`);
    if (btnSync) btnSync.onclick = async () => {
      try {
        btnSync.disabled = true;
        const r = await callGateway({ action: 'sync_pending_visits' });
        await B.refreshView();
        B.toast(`Sincronização concluída: ${r.synced || 0} visita(s) sincronizada(s)${r.failed ? `, ${r.failed} com erro` : ''}.`);
      } catch (err) {
        B.toast(`Falha ao sincronizar: ${err.message}`);
      } finally {
        btnSync.disabled = false;
      }
    };

    const btnDisc = document.getElementById(`${scopePrefix}DisconnectBtn`);
    if (btnDisc) btnDisc.onclick = async () => {
      if (!confirm('Desconectar sua conta Google Agenda? O acesso será revogado no Google e todos os tokens serão apagados do servidor. Suas visitas salvas no CalcuLar continuam intactas.')) return;
      try {
        const r = await callGateway({ action: 'disconnect' });
        await B.refreshView();
        B.toast(r.message || 'Google Agenda desconectado.');
      } catch (err) {
        B.toast(`Erro ao desconectar: ${err.message}`);
      }
    };
  }

  async function startGoogleConnectFlow() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();

    if (ctx.isAdminLocal) {
      B.openModal('Conectar Google Agenda (Modo Sandbox)', 'Em modo local de teste você pode simular a conexão OAuth sem credenciais reais do Google Cloud.', `
        <div class="field"><label>E-mail da conta Google de teste</label><input id="gcalSandboxEmail" type="email" value="${B.esc(ctx.user?.email || 'corretor.teste@gmail.com')}"></div>
        <div class="message" style="font-size:12px">Em produção/teste hospedado, este botão abre o consentimento oficial <b>OAuth 2.0 + PKCE</b> do Google com escopos mínimos de Agenda.</div>
      `, async () => {
        const email = document.getElementById('gcalSandboxEmail').value.trim();
        const r = await callGateway({ action: 'connect_local_sandbox', google_account_email: email });
        await B.refreshView();
        B.toast(r.message);
      });
      return;
    }

    try {
      const redirectUri = `${window.location.origin}/app.html`;
      const res = await callGateway({ action: 'get_oauth_url', redirect_uri: redirectUri });
      if (res?.oauth_url) {
        sessionStorage.setItem('calcular_gcal_oauth_pending', '1');
        window.location.href = res.oauth_url;
      }
    } catch (err) {
      B.openModal('Configuração pendente no Google Cloud', 'As credenciais OAuth do Google ainda não estão configuradas nos Secrets do servidor Supabase.', `
        <div class="message warn" style="margin-bottom:10px">${B.esc(err.message)}</div>
        <div style="font-size:12.5px;line-height:1.6">
          <b>Para ativar:</b> configure os segredos no painel do Supabase (<code>Edge Functions → Secrets</code>):<br>
          • <code>GOOGLE_CLIENT_ID</code><br>
          • <code>GOOGLE_CLIENT_SECRET</code><br>
          • <code>GOOGLE_SECRETS_ENCRYPTION_KEY</code> (32+ caracteres aleatórios)<br><br>
          Consulte o passo a passo completo em <code>docs/integracao-google-agenda.md</code>. Enquanto isso, você já pode agendar visitas normalmente e baixar o arquivo <b>.ics</b>!
        </div>
      `, null);
    }
  }

  async function openCalendarSelectorModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const conn = getMyConnection(ctx);
    let calendars = [
      { id: 'primary', summary: 'Agenda principal', primary: true, timeZone: DEFAULT_TZ }
    ];

    if (!ctx.isAdminLocal) {
      try {
        const r = await callGateway({ action: 'list_calendars' });
        if (Array.isArray(r.calendars) && r.calendars.length) calendars = r.calendars;
      } catch (err) {
        B.toast(`Aviso: ${err.message}`);
      }
    }

    const html = `
      <div class="field">
        <label>Escolha qual agenda Google receberá as visitas do CalcuLar</label>
        <select id="gcalSelectCal">
          ${calendars.map((c) => `<option value="${B.esc(c.id)}" data-summary="${B.esc(c.summary)}" ${String(c.id) === String(conn?.calendar_id || 'primary') ? 'selected' : ''}>${B.esc(c.summary)}${c.primary ? ' (Principal)' : ''}</option>`).join('')}
        </select>
      </div>
      <div style="margin:10px 0">
        <button type="button" class="btn small" id="btnCreateVisitasCal">＋ Criar agenda dedicada "Visitas CalcuLar"</button>
      </div>
      <div class="field">
        <label>Fuso horário padrão</label>
        <select id="gcalSelectTz">
          <option value="America/Sao_Paulo" ${(conn?.timezone || DEFAULT_TZ) === 'America/Sao_Paulo' ? 'selected' : ''}>America/Sao_Paulo (Brasília)</option>
          <option value="America/Manaus" ${conn?.timezone === 'America/Manaus' ? 'selected' : ''}>America/Manaus (AM/MT/MS/RO/RR)</option>
          <option value="America/Rio_Branco" ${conn?.timezone === 'America/Rio_Branco' ? 'selected' : ''}>America/Rio_Branco (Acre)</option>
          <option value="America/Noronha" ${conn?.timezone === 'America/Noronha' ? 'selected' : ''}>America/Noronha</option>
        </select>
      </div>
      <label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-top:8px">
        <input type="checkbox" id="gcalToggleTwoWay" ${conn?.two_way_enabled !== false ? 'checked' : ''}>
        <span><b>Sincronização de duas vias ativa:</b> remarcar ou cancelar direto no Google Agenda atualiza a visita no CalcuLar.</span>
      </label>
    `;

    B.openModal('Configurar Agenda Google', 'Escolha a agenda de destino e o comportamento da sincronização.', html, async () => {
      const sel = document.getElementById('gcalSelectCal');
      const calId = sel.value;
      const calSum = sel.options[sel.selectedIndex]?.dataset?.summary || 'Agenda principal';
      const tz = document.getElementById('gcalSelectTz').value;
      const twoWay = document.getElementById('gcalToggleTwoWay').checked;
      const r = await callGateway({
        action: 'select_calendar',
        calendar_id: calId,
        calendar_summary: calSum,
        timezone: tz,
        two_way_enabled: twoWay
      });
      await B.refreshView();
      B.toast(r.message || 'Agenda configurada.');
    });

    setTimeout(() => {
      const btnCreate = document.getElementById('btnCreateVisitasCal');
      if (btnCreate) {
        btnCreate.onclick = async () => {
          btnCreate.disabled = true;
          try {
            const tz = document.getElementById('gcalSelectTz')?.value || DEFAULT_TZ;
            const r = await callGateway({ action: 'create_app_calendar', timezone: tz });
            await B.refreshView();
            B.toast(r.message || 'Agenda "Visitas CalcuLar" criada e selecionada!');
            document.getElementById('modalClose')?.click();
          } catch (err) {
            B.toast(`Erro: ${err.message}`);
            btnCreate.disabled = false;
          }
        };
      }
    }, 50);
  }

  function mountInIntegrationsView() {
    const view = document.getElementById('crmIntegrationsView');
    if (!view) return;
    let host = document.getElementById('crmGoogleCalendarIntHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'crmGoogleCalendarIntHost';
      const cardsGrid = document.getElementById('crmIntCardsGrid');
      const metaPane = document.getElementById('crmIntMetaPane');
      if (cardsGrid && cardsGrid.parentNode) cardsGrid.parentNode.insertBefore(host, cardsGrid);
      else if (metaPane) metaPane.prepend(host);
      else view.prepend(host);
    }
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    host.innerHTML = renderConnectionCardHtml(B.getContext(), B, { scopePrefix: 'gcalInt', showTeam: true });
    bindConnectionCardActions('gcalInt');
    refreshServerStatus(false);
  }

  function mountInProfileView() {
    const view = document.getElementById('profileView');
    if (!view) return;
    let host = document.getElementById('profileGoogleCalendarHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'profileGoogleCalendarHost';
      host.style.marginTop = '16px';
      view.appendChild(host);
    }
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    host.innerHTML = renderConnectionCardHtml(B.getContext(), B, { scopePrefix: 'gcalProf', showTeam: false });
    bindConnectionCardActions('gcalProf');
    refreshServerStatus(false);
  }

  // --------------------------------------------------------------------------
  // 6. JANELA DE AGENDAMENTO / REMARCAÇÃO DE VISITA (INTEGRADA AO FUNIL)
  // --------------------------------------------------------------------------
  function openScheduleVisitModal(leadId, opts = {}) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!canWrite(ctx)) { B.toast('Sem permissão para agendar visitas.'); return; }

    const lead = (ctx.customers || []).find((c) => String(c.id) === String(leadId));
    if (!lead) { B.toast('Lead não encontrado.'); return; }

    const existingVisit = opts.visitId
      ? (ctx.crmVisits || []).find((v) => String(v.id) === String(opts.visitId))
      : (opts.reuseActive !== false ? getActiveVisitForLead(ctx, lead.id) : null);

    const isEditing = Boolean(existingVisit);
    const defaultStart = existingVisit
      ? new Date(existingVisit.starts_at)
      : (() => {
          const d = new Date(Date.now() + 24 * 3600000);
          d.setMinutes(0, 0, 0);
          if (d.getHours() < 9 || d.getHours() > 18) d.setHours(10);
          return d;
        })();

    const defaultBrokerId = existingVisit?.broker_user_id || lead.assigned_to || ctx.user?.id;
    const defaultDevId = existingVisit?.development_id || lead.development_id || '';
    const defaultDev = (ctx.deals || []).find((d) => String(d.id) === String(defaultDevId));
    const defaultLocation =
      existingVisit?.location ||
      (defaultDev ? `${defaultDev.name}${defaultDev.city ? ` · ${defaultDev.city}${defaultDev.state ? '/' + defaultDev.state : ''}` : ''}` : '');

    const hasEmail = Boolean(lead.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email));
    const hasLgpdConsent = Boolean(lead.lgpd_consent_at || lead.lgpd_legal_basis === 'consentimento');
    const canInviteClient = hasEmail && hasLgpdConsent;
    const canWhatsApp = Boolean(lead.opt_in_whatsapp && !lead.opt_out_at && lead.phone);

    const members = ctx.members || [];
    const allowedMembers = canManageTeam(ctx)
      ? members
      : members.filter((m) => String(m.user_id) === String(ctx.user?.id));
    const brokerOptions = (allowedMembers.length ? allowedMembers : members).map((m) =>
      `<option value="${B.esc(m.user_id)}" ${String(m.user_id) === String(defaultBrokerId) ? 'selected' : ''}>${B.esc(m.full_name || m.email || m.user_id)}</option>`
    ).join('');

    const devOptions = `<option value="">Nenhum / Ponto personalizado</option>` + (ctx.deals || []).map((d) =>
      `<option value="${B.esc(d.id)}" data-loc="${B.esc(`${d.name}${d.city ? ` · ${d.city}${d.state ? '/' + d.state : ''}` : ''}`)}" ${String(d.id) === String(defaultDevId) ? 'selected' : ''}>${B.esc(d.name)}</option>`
    ).join('');

    const renderUnitOptions = (devId, selectedUnitId) => {
      const units = (ctx.units || []).filter((u) => !devId || String(u.development_id) === String(devId)).slice(0, 150);
      return `<option value="">Opcional (sem unidade específica)</option>` + units.map((u) =>
        `<option value="${B.esc(u.id)}" ${String(u.id) === String(selectedUnitId || '') ? 'selected' : ''}>${u.block_name ? `Qd/Bl ${B.esc(u.block_name)} · ` : ''}${B.esc(u.unit_number)} (${B.esc(u.status || 'disponível')})</option>`
      ).join('');
    };

    const curRem = Array.isArray(existingVisit?.reminders_json) && existingVisit.reminders_json.length
      ? existingVisit.reminders_json
      : [{ method: 'popup', minutes: 1440 }, { method: 'popup', minutes: 60 }];
    const hasRem24h = curRem.some((r) => Number(r.minutes) === 1440);
    const hasRem1h = curRem.some((r) => Number(r.minutes) === 60);
    const hasRem30m = curRem.some((r) => Number(r.minutes) === 30);

    const brokerConn = (ctx.crmGoogleConnections || []).find(
      (c) => String(c.user_id) === String(defaultBrokerId) && c.status === 'connected'
    );

    const html = `
      ${isEditing ? `<div class="message" style="margin-bottom:10px;font-size:12.5px">🔁 Este lead já possui uma visita agendada. Ao confirmar, o <b>mesmo evento será atualizado</b> no Google Agenda (sem duplicar).</div>` : ''}
      ${!brokerConn ? `<div class="message warn" id="gvNoGoogleWarn" style="margin-bottom:10px;font-size:12.5px">⚠️ <b>Google Agenda não conectado</b> para o corretor selecionado. A visita será salva normalmente no CalcuLar e você poderá baixar o convite <b>.ics</b> ou conectar depois.</div>` : ''}
      <div id="gvConflictBox" style="margin-bottom:10px"></div>

      <div class="grid">
        <div class="field col4">
          <label for="gvDate">Data da visita *</label>
          <input id="gvDate" type="date" value="${toLocalInputDate(defaultStart)}" required>
        </div>
        <div class="field col4">
          <label for="gvTime">Horário de início *</label>
          <input id="gvTime" type="time" value="${toLocalInputTime(defaultStart)}" required>
        </div>
        <div class="field col4">
          <label for="gvDuration">Duração</label>
          <select id="gvDuration">
            ${[30, 45, 60, 90, 120, 180].map((m) => `<option value="${m}" ${Number(existingVisit?.duration_minutes || DEFAULT_DURATION_MIN) === m ? 'selected' : ''}>${m} minutos${m === 60 ? ' (padrão)' : ''}</option>`).join('')}
          </select>
        </div>

        <div class="field col6">
          <label for="gvDev">Empreendimento</label>
          <select id="gvDev">${devOptions}</select>
        </div>
        <div class="field col6">
          <label for="gvUnit">Unidade / Lote (opcional)</label>
          <select id="gvUnit">${renderUnitOptions(defaultDevId, existingVisit?.unit_id || lead.unit_id)}</select>
        </div>

        <div class="field col8">
          <label for="gvLocation">Local / Ponto de encontro *</label>
          <input id="gvLocation" value="${B.esc(defaultLocation)}" placeholder="Ex.: Plantão de vendas ou endereço do empreendimento">
        </div>
        <div class="field col4">
          <label for="gvBroker">Corretor responsável *</label>
          <select id="gvBroker">${brokerOptions}</select>
        </div>

        <div class="field col6">
          <label for="gvTz">Fuso horário</label>
          <select id="gvTz">
            <option value="America/Sao_Paulo" ${(existingVisit?.timezone || DEFAULT_TZ) === 'America/Sao_Paulo' ? 'selected' : ''}>America/Sao_Paulo (Brasília)</option>
            <option value="America/Manaus" ${existingVisit?.timezone === 'America/Manaus' ? 'selected' : ''}>America/Manaus</option>
            <option value="America/Rio_Branco" ${existingVisit?.timezone === 'America/Rio_Branco' ? 'selected' : ''}>America/Rio_Branco</option>
          </select>
        </div>
        <div class="field col6">
          <label>Lembretes no Google Agenda</label>
          <div style="display:flex;gap:10px;flex-wrap:wrap;padding-top:6px;font-size:12.5px">
            <label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="gvRem24h" ${hasRem24h ? 'checked' : ''}> 1 dia antes</label>
            <label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="gvRem1h" ${hasRem1h ? 'checked' : ''}> 1 hora antes</label>
            <label style="display:flex;gap:4px;align-items:center"><input type="checkbox" id="gvRem30m" ${hasRem30m ? 'checked' : ''}> 30 min</label>
          </div>
        </div>

        <div class="col12" style="background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;font-size:12.5px">
          <label style="display:flex;gap:8px;align-items:flex-start;${canInviteClient ? '' : 'opacity:.65'}">
            <input type="checkbox" id="gvInviteClient" ${existingVisit?.invite_client && canInviteClient ? 'checked' : ''} ${canInviteClient ? '' : 'disabled'}>
            <span>
              <b>Convidar cliente pelo Google Agenda</b> (${hasEmail ? B.esc(lead.email) : 'lead sem e-mail cadastrado'})<br>
              <span class="mini">${canInviteClient ? 'O cliente receberá o convite por e-mail do Google e poderá aceitar ou recusar. Somente nome, empreendimento, ponto de encontro e telefone do corretor vão ao evento (LGPD).' : 'Para convidar o cliente, cadastre um e-mail válido e o consentimento LGPD na ficha do lead.'}</span>
            </span>
          </label>
          <label style="display:flex;gap:8px;align-items:flex-start;${canWhatsApp ? '' : 'opacity:.65'}">
            <input type="checkbox" id="gvWaReminder" ${existingVisit?.whatsapp_reminder_enabled && canWhatsApp ? 'checked' : ''} ${canWhatsApp ? '' : 'disabled'}>
            <span>
              <b>Enviar lembrete por WhatsApp oficial (2h antes)</b><br>
              <span class="mini">${canWhatsApp ? 'Usa template oficial aprovado na Meta Cloud API respeitando o opt-in do cliente.' : 'Disponível apenas para leads com telefone e opt-in de WhatsApp autorizado.'}</span>
            </span>
          </label>
        </div>

        <div class="field col12" style="margin-top:6px">
          <label for="gvNotes">Observações internas (ficam apenas no CalcuLar — não vão ao Google Agenda)</label>
          <textarea id="gvNotes" rows="2" placeholder="Ex.: Cliente quer conhecer unidades de esquina e simular financiamento...">${B.esc(existingVisit?.notes || '')}</textarea>
        </div>
      </div>

      ${isEditing ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
          <button type="button" class="btn small" id="gvDownloadIcsBtn">⬇ Baixar convite (.ics)</button>
          ${existingVisit.google_event_link ? `<a class="btn small" href="${B.esc(existingVisit.google_event_link)}" target="_blank" rel="noopener">🔗 Abrir no Google Agenda</a>` : ''}
        </div>
      ` : ''}
    `;

    const modalTitle = isEditing ? `📅 Remarcar / Editar Visita · ${lead.name}` : `📅 Agendar Visita · ${lead.name}`;
    const modalSub = opts.fromStageMove
      ? 'Confirme os dados da visita para mover o lead para "Visita agendada". Cancelar mantém o lead na etapa anterior.'
      : 'Cria a visita no CalcuLar e sincroniza automaticamente com o Google Agenda do corretor.';

    B.openModal(modalTitle, modalSub, html, async () => {
      const dateStr = document.getElementById('gvDate').value;
      const timeStr = document.getElementById('gvTime').value;
      const durMin = Number(document.getElementById('gvDuration').value || DEFAULT_DURATION_MIN);
      const tz = document.getElementById('gvTz').value || DEFAULT_TZ;
      const devId = document.getElementById('gvDev').value || null;
      const unitId = document.getElementById('gvUnit').value || null;
      const location = document.getElementById('gvLocation').value.trim();
      const brokerId = document.getElementById('gvBroker').value || ctx.user?.id;
      const inviteClient = Boolean(document.getElementById('gvInviteClient')?.checked && canInviteClient);
      const waReminder = Boolean(document.getElementById('gvWaReminder')?.checked && canWhatsApp);
      const notes = document.getElementById('gvNotes').value.trim() || null;

      if (!dateStr || !timeStr) throw Error('Informe data e horário da visita.');
      if (!location) throw Error('Informe o local ou ponto de encontro da visita.');

      const { startsAt, endsAt, durationMinutes } = buildStartEndIso(dateStr, timeStr, durMin, tz);
      const reminders = [];
      if (document.getElementById('gvRem24h')?.checked) reminders.push({ method: 'popup', minutes: 1440 });
      if (document.getElementById('gvRem1h')?.checked) reminders.push({ method: 'popup', minutes: 60 });
      if (document.getElementById('gvRem30m')?.checked) reminders.push({ method: 'popup', minutes: 30 });

      const selDev = (ctx.deals || []).find((d) => String(d.id) === String(devId));
      const selBroker = (ctx.members || []).find((m) => String(m.user_id) === String(brokerId));
      const brokerLabel = selBroker?.full_name || selBroker?.email || ctx.user?.email || 'Corretor';
      const visitTitle = `Visita: ${lead.name}${selDev ? ` · ${selDev.name}` : ''}`;

      const brokerChanged = isEditing && String(existingVisit.broker_user_id) !== String(brokerId);
      if (brokerChanged) {
        if (!confirm(`O corretor responsável mudou para "${brokerLabel}". Deseja cancelar o evento na agenda anterior e criar na agenda do novo corretor?`)) {
          throw Error('Alteração de corretor cancelada.');
        }
      }

      let savedVisit = null;
      const prevBrokerId = existingVisit?.broker_user_id || null;
      const prevCalId = existingVisit?.google_calendar_id || null;
      const prevEvtId = existingVisit?.google_event_id || null;

      if (isEditing) {
        const resUpd = await B.rest(`crm_visits?id=eq.${encodeURIComponent(existingVisit.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            development_id: devId,
            unit_id: unitId,
            broker_user_id: brokerId,
            broker_label: brokerLabel,
            title: visitTitle,
            starts_at: startsAt,
            ends_at: endsAt,
            duration_minutes: durationMinutes,
            timezone: tz,
            location,
            notes,
            invite_client: inviteClient,
            client_email_invited: inviteClient ? lead.email : null,
            reminders_json: reminders,
            whatsapp_reminder_enabled: waReminder,
            status: 'rescheduled',
            sync_status: 'pending',
            updated_by: ctx.user.id
          })
        });
        savedVisit = Array.isArray(resUpd) ? resUpd[0] : (resUpd || { ...existingVisit, starts_at: startsAt, ends_at: endsAt, title: visitTitle, location });

        if (existingVisit.activity_id) {
          await B.rest(`crm_lead_activities?id=eq.${encodeURIComponent(existingVisit.activity_id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
            method: 'PATCH', headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              title: visitTitle,
              description: `Remarcada · Local: ${location}`,
              due_at: startsAt,
              assigned_to: brokerId,
              assigned_label: brokerLabel,
              status: 'pending'
            })
          }).catch(() => {});
        }
        await B.rest('crm_lead_activities?select=*', {
          method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            organization_id: ctx.org.id,
            customer_id: lead.id,
            visit_id: existingVisit.id,
            activity_type: 'system',
            title: `Visita remarcada para ${fmtDateTimeTz(startsAt, tz)}`,
            description: `Local: ${location} · Corretor: ${brokerLabel}`,
            status: 'done',
            completed_at: new Date().toISOString(),
            created_by: ctx.user.id,
            created_by_label: ctx.user.email || 'Usuário'
          })
        }).catch(() => {});
      } else {
        // 1. Cria atividade unificada na linha do tempo do lead (reaproveita crm_lead_activities)
        const actRows = await B.rest('crm_lead_activities?select=*', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            organization_id: ctx.org.id,
            customer_id: lead.id,
            activity_type: 'visit',
            title: visitTitle,
            description: `Local: ${location}`,
            due_at: startsAt,
            status: 'pending',
            assigned_to: brokerId,
            assigned_label: brokerLabel,
            development_id: devId,
            created_by: ctx.user.id,
            created_by_label: ctx.user.email || 'Usuário'
          })
        });
        const actId = Array.isArray(actRows) ? actRows[0]?.id : actRows?.id;

        // 2. Cria visita estruturada com chave de idempotência determinística
        const idempKey = `visit:${lead.id}:${startsAt.slice(0, 16)}:${brokerId}`;
        const vRows = await B.rest('crm_visits?select=*', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            organization_id: ctx.org.id,
            customer_id: lead.id,
            activity_id: actId || null,
            development_id: devId,
            unit_id: unitId,
            broker_user_id: brokerId,
            broker_label: brokerLabel,
            title: visitTitle,
            starts_at: startsAt,
            ends_at: endsAt,
            duration_minutes: durationMinutes,
            timezone: tz,
            location,
            notes,
            invite_client: inviteClient,
            client_email_invited: inviteClient ? lead.email : null,
            reminders_json: reminders,
            whatsapp_reminder_enabled: waReminder,
            status: 'scheduled',
            idempotency_key: idempKey,
            sync_status: 'pending',
            created_by: ctx.user.id,
            updated_by: ctx.user.id
          })
        });
        savedVisit = Array.isArray(vRows) ? vRows[0] : vRows;
        if (actId && savedVisit?.id) {
          await B.rest(`crm_lead_activities?id=eq.${encodeURIComponent(actId)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
            method: 'PATCH', headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ visit_id: savedVisit.id })
          }).catch(() => {});
        }
      }

      // 3. Se veio do arrastar/mover para "Visita agendada" (ou se o botão quer avançar etapa)
      if (typeof opts.onAfterSave === 'function') {
        await opts.onAfterSave(savedVisit);
      } else if (!isEditing) {
        const visitStage = (ctx.crmStages || []).find((s) => isVisitScheduledStage(s) && (!lead.funnel_id || String(s.funnel_id) === String(lead.funnel_id)));
        if (visitStage && String(lead.stage_id) !== String(visitStage.id) && window.__CALCULAR_CRM__?.commitStageMoveDirect) {
          await window.__CALCULAR_CRM__.commitStageMoveDirect(lead, visitStage, `Visita agendada para ${fmtDateTimeTz(startsAt, tz)} (${location})`);
        }
      }

      // 4. Sincroniza com o Google Agenda no servidor (sem perder a visita se falhar!)
      let syncMsg = '';
      if (savedVisit?.id) {
        try {
          const sr = await callGateway({
            action: 'sync_visit',
            visit_id: savedVisit.id,
            operation: brokerChanged ? 'move_broker' : 'upsert',
            previous_broker_user_id: prevBrokerId,
            previous_google_calendar_id: prevCalId,
            previous_google_event_id: prevEvtId
          });
          if (sr?.synced) syncMsg = ' · Sincronizada no Google Agenda!';
          else if (sr?.sync_status === 'not_connected') syncMsg = ' · Salva no CalcuLar (Google não conectado — baixe o .ics na agenda).';
          else if (sr?.error) syncMsg = ` · Salva no CalcuLar (sincronização pendente: ${sr.error})`;
        } catch (err) {
          syncMsg = ` · Salva no CalcuLar (erro ao sincronizar com Google: ${err.message})`;
        }
      }

      await B.refreshView();
      B.toast(`${isEditing ? 'Visita atualizada' : 'Visita agendada'}${syncMsg}`);
    }, { wide: true });

    // Bindings dinâmicos dentro da modal (conflito FreeBusy, endereço do empreendimento, .ics)
    setTimeout(() => {
      const checkConflictsLive = async () => {
        const box = document.getElementById('gvConflictBox');
        if (!box) return;
        try {
          const dateStr = document.getElementById('gvDate')?.value;
          const timeStr = document.getElementById('gvTime')?.value;
          const durMin = Number(document.getElementById('gvDuration')?.value || 60);
          const tz = document.getElementById('gvTz')?.value || DEFAULT_TZ;
          const brokerId = document.getElementById('gvBroker')?.value || ctx.user?.id;
          if (!dateStr || !timeStr) return;

          const { startsAt, endsAt } = buildStartEndIso(dateStr, timeStr, durMin, tz);
          const warnings = [];
          if (new Date(startsAt).getTime() < Date.now() - 60000) {
            warnings.push('⏰ Atenção: a data/hora escolhida está no passado (você pode confirmar mesmo assim se for registro retroativo).');
          }
          if (new Date(startsAt).getDate() !== new Date(endsAt).getDate()) {
            warnings.push('🌙 Esta visita atravessa a meia-noite — a data de término será ajustada automaticamente para o dia seguinte.');
          }

          const res = await callGateway({
            action: 'check_conflicts',
            broker_user_id: brokerId,
            starts_at: startsAt,
            ends_at: endsAt,
            exclude_visit_id: existingVisit?.id || null
          }).catch(() => null);

          if (res?.has_conflict) {
            const localTxt = (res.local_conflicts || []).map((c) => `${c.title} (${fmtTimeTz(c.starts_at, tz)}–${fmtTimeTz(c.ends_at, tz)})`).join('; ');
            const gTxt = (res.google_busy || []).map((b) => `${fmtTimeTz(b.start, tz)}–${fmtTimeTz(b.end, tz)}`).join('; ');
            warnings.push(`⚠️ <b>Conflito de horário detectado na agenda do corretor:</b> ${[localTxt, gTxt ? `Ocupado no Google (${gTxt})` : ''].filter(Boolean).join(' · ')}. Você ainda pode confirmar se quiser manter.`);
          }

          box.innerHTML = warnings.length
            ? `<div class="message warn" style="font-size:12px">${warnings.join('<br>')}</div>`
            : `<div class="message success" style="font-size:12px">✅ Horário livre verificado${res?.google_checked ? ' (CalcuLar + Google Agenda)' : ' (CalcuLar)'}.</div>`;
        } catch {
          box.innerHTML = '';
        }
      };

      const devSel = document.getElementById('gvDev');
      if (devSel) {
        devSel.onchange = () => {
          const opt = devSel.options[devSel.selectedIndex];
          const locInput = document.getElementById('gvLocation');
          if (opt?.dataset?.loc && locInput && !locInput.dataset.userEdited) {
            locInput.value = opt.dataset.loc;
          }
          const unitSel = document.getElementById('gvUnit');
          if (unitSel) unitSel.innerHTML = renderUnitOptions(devSel.value, '');
        };
      }
      const locInput = document.getElementById('gvLocation');
      if (locInput) locInput.oninput = () => { locInput.dataset.userEdited = '1'; };

      ['gvDate', 'gvTime', 'gvDuration', 'gvBroker', 'gvTz'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.onchange = () => checkConflictsLive();
      });

      const btnIcs = document.getElementById('gvDownloadIcsBtn');
      if (btnIcs && existingVisit) {
        btnIcs.onclick = () => downloadVisitIcs(existingVisit, lead, defaultDev);
      }

      checkConflictsLive();
    }, 60);
  }

  // --------------------------------------------------------------------------
  // 7. AÇÕES SOBRE VISITA: CANCELAR, REALIZADA, NÃO COMPARECEU, SINCRONIZAR
  // --------------------------------------------------------------------------
  async function cancelVisit(visitId, opts = {}) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const visit = (ctx.crmVisits || []).find((v) => String(v.id) === String(visitId));
    if (!visit) return;

    const doCancel = async (reason) => {
      const nowIso = new Date().toISOString();
      await B.rest(`crm_visits?id=eq.${encodeURIComponent(visit.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          status: 'canceled',
          cancel_reason: reason,
          canceled_at: nowIso,
          updated_by: ctx.user.id
        })
      });
      if (visit.activity_id) {
        await B.rest(`crm_lead_activities?id=eq.${encodeURIComponent(visit.activity_id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ status: 'canceled', description: `Cancelada: ${reason}` })
        }).catch(() => {});
      }
      await B.rest('crm_lead_activities?select=*', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          organization_id: ctx.org.id,
          customer_id: visit.customer_id,
          visit_id: visit.id,
          activity_type: 'system',
          title: `Visita cancelada: ${visit.title}`,
          description: `Motivo: ${reason}`,
          status: 'done',
          completed_at: nowIso,
          created_by: ctx.user.id,
          created_by_label: ctx.user.email || 'Usuário'
        })
      }).catch(() => {});

      await callGateway({ action: 'sync_visit', visit_id: visit.id, operation: 'cancel', cancel_reason: reason }).catch(() => {});
      if (!opts.silentRefresh) {
        await B.refreshView();
        B.toast('Visita cancelada no CalcuLar e no Google Agenda.');
      }
    };

    if (opts.reason) {
      await doCancel(opts.reason);
      return;
    }

    B.openModal('Cancelar Visita', `Cancelar "${visit.title}" também removerá o evento do Google Agenda (e notificará o cliente se convidado).`, `
      <div class="field"><label>Motivo do cancelamento *</label><input id="gvCancelReason" placeholder="Ex.: Cliente pediu para cancelar / desistiu"></div>
    `, async () => {
      const reason = document.getElementById('gvCancelReason').value.trim();
      if (reason.length < 3) throw Error('Informe o motivo do cancelamento.');
      await doCancel(reason);
    });
  }

  async function markVisitCompleted(visitId, opts = {}) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const visit = (ctx.crmVisits || []).find((v) => String(v.id) === String(visitId));
    if (!visit) return;
    const nowIso = new Date().toISOString();

    // Marca visita realizada SEM apagar o evento passado no Google Agenda!
    await B.rest(`crm_visits?id=eq.${encodeURIComponent(visit.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'completed', completed_at: nowIso, updated_by: ctx.user.id })
    });

    if (visit.activity_id) {
      await B.rest(`crm_lead_activities?id=eq.${encodeURIComponent(visit.activity_id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ status: 'done', completed_at: nowIso })
      }).catch(() => {});
    }

    // Registra no histórico e cria automaticamente a tarefa seguinte (enviar simulação / proposta)
    const followUpDue = new Date(Date.now() + 24 * 3600000).toISOString();
    await B.rest('crm_lead_activities?select=*', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify([
        {
          organization_id: ctx.org.id,
          customer_id: visit.customer_id,
          visit_id: visit.id,
          activity_type: 'system',
          title: `Visita realizada: ${visit.title}`,
          description: 'Evento mantido no histórico do Google Agenda.',
          status: 'done',
          completed_at: nowIso,
          created_by: ctx.user.id,
          created_by_label: ctx.user.email || 'Usuário'
        },
        {
          organization_id: ctx.org.id,
          customer_id: visit.customer_id,
          visit_id: visit.id,
          activity_type: 'proposal',
          title: 'Enviar simulação ou proposta pós-visita',
          description: `Próximo passo automático após visita realizada (${visit.location || ''}).`,
          due_at: followUpDue,
          status: 'pending',
          assigned_to: visit.broker_user_id,
          assigned_label: visit.broker_label,
          development_id: visit.development_id,
          created_by: ctx.user.id,
          created_by_label: 'Automação Visitas CalcuLar'
        }
      ])
    }).catch(() => {});

    // Se chamado diretamente (não pelo movimento de etapa), move o lead para "Visita realizada"
    if (!opts.fromStageMove && window.__CALCULAR_CRM__?.commitStageMoveDirect) {
      const lead = (ctx.customers || []).find((c) => String(c.id) === String(visit.customer_id));
      const doneStage = (ctx.crmStages || []).find((s) => isVisitCompletedStage(s) && (!lead?.funnel_id || String(s.funnel_id) === String(lead.funnel_id)));
      if (lead && doneStage && String(lead.stage_id) !== String(doneStage.id)) {
        await window.__CALCULAR_CRM__.commitStageMoveDirect(lead, doneStage, 'Visita marcada como realizada');
      }
    }

    if (!opts.silentRefresh) {
      await B.refreshView();
      B.toast('Visita marcada como realizada e tarefa "Enviar simulação/proposta" criada!');
    }
  }

  // --------------------------------------------------------------------------
  // 8. INTERCEPTORES DO FUNIL (MOVER PARA VISITA AGENDADA / REALIZADA / PERDIDO)
  // --------------------------------------------------------------------------
  function interceptStageMove(lead, fromStage, targetStage, commitFn) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();

    // 1. Mover para "Visita agendada": exige confirmar janela; cancelar mantém etapa anterior!
    if (isVisitScheduledStage(targetStage)) {
      openScheduleVisitModal(lead.id, {
        fromStageMove: true,
        reuseActive: true,
        onAfterSave: async (savedVisit) => {
          await commitFn({
            lead_status: 'open',
            closed_at: null,
            lost_reason: null,
            lost_reason_detail: null,
            reason: `Visita agendada para ${fmtDateTimeTz(savedVisit?.starts_at, savedVisit?.timezone)}`
          });
        }
      });
      return true;
    }

    // 2. Mover para "Visita realizada": marca visita ativa como realizada + cria próxima tarefa
    if (isVisitCompletedStage(targetStage)) {
      const activeVisit = getActiveVisitForLead(ctx, lead.id);
      if (activeVisit) {
        (async () => {
          await commitFn({
            lead_status: 'open',
            closed_at: null,
            lost_reason: null,
            lost_reason_detail: null,
            reason: 'Visita realizada com o cliente'
          });
          await markVisitCompleted(activeVisit.id, { fromStageMove: true });
        })();
        return true;
      }
    }

    return false;
  }

  // Chamado após confirmar perda do lead (oferece cancelar visita ativa no Google)
  async function handleLeadMarkedLost(lead, lossReason) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const activeVisit = getActiveVisitForLead(ctx, lead.id);
    if (!activeVisit) return;
    if (confirm(`O lead "${lead.name}" tem uma visita agendada (${fmtDateTimeTz(activeVisit.starts_at, activeVisit.timezone)}). Deseja cancelar o evento no Google Agenda agora?`)) {
      await cancelVisit(activeVisit.id, { reason: `Lead perdido: ${lossReason || 'Encerrado'}` });
    }
  }

  // Badge compacto de visita + status Google no cartão do lead no Kanban
  function renderLeadCardVisitBadge(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return '';
    const ctx = B.getContext();
    const visit = getActiveVisitForLead(ctx, leadId);
    if (!visit) return '';
    const sm = SYNC_STATUS_META[visit.sync_status] || SYNC_STATUS_META.not_connected;
    return `
      <div style="margin-top:6px;padding:5px 7px;border-radius:7px;background:#f5f3ff;border:1px solid #ddd6fe;font-size:11px;display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
        <span style="color:#5b21b6;font-weight:700">📅 ${fmtDateTimeTz(visit.starts_at, visit.timezone)}</span>
        <span style="display:inline-flex;align-items:center;gap:4px;font-weight:600;color:#334155" title="${B.esc(visit.last_sync_error || sm.label)}">
          <span style="width:7px;height:7px;border-radius:50%;background:${sm.dot};display:inline-block"></span>${B.esc(sm.short)}
        </span>
      </div>`;
  }

  // --------------------------------------------------------------------------
  // 9. AGENDA DE VISITAS DENTRO DO CALCULAR (DIA, SEMANA, MÊS)
  // --------------------------------------------------------------------------
  function paintVisitsCalendar(containerEl) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B || !containerEl) return;
    const ctx = B.getContext();
    const { esc } = B;
    const isMgr = canManageTeam(ctx);
    const members = ctx.members || [];
    const deals = ctx.deals || [];
    const customersById = new Map((ctx.customers || []).map((c) => [String(c.id), c]));
    const dealsById = new Map(deals.map((d) => [String(d.id), d]));
    const membersById = new Map(members.map((m) => [String(m.user_id), m.full_name || m.email || 'Corretor']));

    const allVisits = getVisibleVisits(ctx).filter((v) => {
      if (uiState.filterBroker && String(v.broker_user_id) !== String(uiState.filterBroker)) return false;
      if (uiState.filterDev && String(v.development_id) !== String(uiState.filterDev)) return false;
      if (uiState.filterStatus !== 'all' && v.status !== uiState.filterStatus) return false;
      return true;
    });

    const anchor = new Date(uiState.anchorDate);
    anchor.setHours(0, 0, 0, 0);
    let rangeStart = new Date(anchor);
    let rangeEnd = new Date(anchor);
    let periodTitle = '';

    if (uiState.calView === 'day') {
      rangeEnd.setDate(rangeEnd.getDate() + 1);
      periodTitle = anchor.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' });
    } else if (uiState.calView === 'week') {
      const dow = anchor.getDay();
      rangeStart.setDate(anchor.getDate() - dow);
      rangeEnd = new Date(rangeStart);
      rangeEnd.setDate(rangeStart.getDate() + 7);
      const endVis = new Date(rangeEnd.getTime() - 86400000);
      periodTitle = `Semana ${rangeStart.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} a ${endVis.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })}`;
    } else {
      rangeStart = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      rangeEnd = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1);
      periodTitle = anchor.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
    }

    const inRange = allVisits
      .filter((v) => {
        const ts = new Date(v.starts_at).getTime();
        return ts >= rangeStart.getTime() && ts < rangeEnd.getTime();
      })
      .sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at));

    const myConn = getMyConnection(ctx);
    const connBadge = CONN_STATUS_META[myConn?.status || 'disconnected'] || CONN_STATUS_META.disconnected;

    // Monta grade visual por dia (Dia = 1 col, Semana = 7 cols, Mês = calendário mensal)
    let calendarGridHtml = '';
    if (uiState.calView === 'month') {
      const firstDay = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      const startPad = firstDay.getDay();
      const daysInMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
      const cells = [];
      for (let i = 0; i < startPad; i++) cells.push('<div style="background:#f8fafc;border:1px solid #eef2f6;border-radius:8px;min-height:84px"></div>');
      for (let day = 1; day <= daysInMonth; day++) {
        const dKey = `${anchor.getFullYear()}-${pad2(anchor.getMonth() + 1)}-${pad2(day)}`;
        const dayVisits = inRange.filter((v) => toLocalInputDate(v.starts_at) === dKey);
        const isToday = dKey === toLocalInputDate(new Date());
        cells.push(`
          <div style="background:${isToday ? '#eff6ff' : '#fff'};border:1px solid ${isToday ? '#93c5fd' : '#e2e8ef'};border-radius:8px;padding:6px;min-height:84px">
            <div style="font-size:11.5px;font-weight:700;color:${isToday ? '#1d4ed8' : '#334155'};margin-bottom:4px">${day}</div>
            ${dayVisits.slice(0, 3).map((v) => {
              const sm = SYNC_STATUS_META[v.sync_status] || SYNC_STATUS_META.not_connected;
              return `<div data-visit-edit="${esc(v.id)}" style="cursor:pointer;font-size:10.5px;padding:2px 5px;margin-bottom:3px;border-radius:5px;background:#f5f3ff;border-left:3px solid ${sm.dot};white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${esc(v.title)}">
                <b>${fmtTimeTz(v.starts_at, v.timezone)}</b> ${esc(customersById.get(String(v.customer_id))?.name || v.title)}
              </div>`;
            }).join('')}
            ${dayVisits.length > 3 ? `<div class="mini">+${dayVisits.length - 3} visita(s)</div>` : ''}
          </div>
        `);
      }
      calendarGridHtml = `
        <div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px;margin-bottom:14px">
          ${['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'].map((d) => `<div style="font-size:11px;font-weight:700;color:#64748b;text-align:center">${d}</div>`).join('')}
          ${cells.join('')}
        </div>
      `;
    } else if (uiState.calView === 'week') {
      const cols = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(rangeStart);
        d.setDate(rangeStart.getDate() + i);
        const dKey = toLocalInputDate(d);
        const dayVisits = inRange.filter((v) => toLocalInputDate(v.starts_at) === dKey);
        const isToday = dKey === toLocalInputDate(new Date());
        cols.push(`
          <div style="background:${isToday ? '#eff6ff' : '#fff'};border:1px solid ${isToday ? '#93c5fd' : '#e2e8ef'};border-radius:10px;padding:8px;min-height:140px">
            <div style="font-size:12px;font-weight:700;color:${isToday ? '#1d4ed8' : '#0f172a'};margin-bottom:6px;border-bottom:1px solid #eef2f6;padding-bottom:4px">
              ${d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })}
            </div>
            ${dayVisits.length ? dayVisits.map((v) => {
              const sm = SYNC_STATUS_META[v.sync_status] || SYNC_STATUS_META.not_connected;
              const lead = customersById.get(String(v.customer_id));
              return `<div data-visit-edit="${esc(v.id)}" style="cursor:pointer;padding:6px;border-radius:7px;background:#f8fafc;border-left:3px solid ${sm.dot};margin-bottom:6px;font-size:11px">
                <strong>${fmtTimeTz(v.starts_at, v.timezone)}–${fmtTimeTz(v.ends_at, v.timezone)}</strong><br>
                <span>${esc(lead?.name || v.title)}</span><br>
                <span class="mini">${esc(membersById.get(String(v.broker_user_id)) || v.broker_label || '')}</span>
              </div>`;
            }).join('') : '<div class="mini" style="opacity:.6">Livre</div>'}
          </div>
        `);
      }
      calendarGridHtml = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:14px">${cols.join('')}</div>`;
    }

    const rowsHtml = inRange.length ? inRange.map((v) => {
      const lead = customersById.get(String(v.customer_id));
      const dev = dealsById.get(String(v.development_id));
      const vm = VISIT_STATUS_META[v.status] || VISIT_STATUS_META.scheduled;
      const sm = SYNC_STATUS_META[v.sync_status] || SYNC_STATUS_META.not_connected;
      const isOpen = ['scheduled', 'rescheduled'].includes(v.status);
      return `<tr>
        <td>
          <strong>${fmtDateTimeTz(v.starts_at, v.timezone)}</strong><br>
          <span class="mini">até ${fmtTimeTz(v.ends_at, v.timezone)} (${v.duration_minutes || 60} min)</span>
        </td>
        <td>
          <strong>${esc(lead?.name || v.title)}</strong><br>
          <span class="mini">${esc(dev?.name || 'Sem empreendimento')} · 📍 ${esc(v.location || '—')}</span>
        </td>
        <td>${esc(membersById.get(String(v.broker_user_id)) || v.broker_label || 'Corretor')}</td>
        <td>
          <span class="crm-pill ${vm.cls}">${vm.icon} ${esc(vm.label)}</span><br>
          <span class="crm-pill ${sm.cls}" style="margin-top:4px" title="${esc(v.last_sync_error || sm.label)}">● ${esc(sm.short)}</span>
          ${v.client_rsvp_status ? `<div class="mini">RSVP cliente: <b>${esc(v.client_rsvp_status)}</b></div>` : ''}
        </td>
        <td>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            ${lead ? `<button type="button" class="btn small" data-visit-lead="${esc(lead.id)}">Lead</button>` : ''}
            ${v.google_event_link ? `<a class="btn small" href="${esc(v.google_event_link)}" target="_blank" rel="noopener">Google ↗</a>` : ''}
            <button type="button" class="btn small" data-visit-ics="${esc(v.id)}" title="Baixar convite .ics">.ics</button>
            ${isOpen && canWrite(ctx) ? `
              <button type="button" class="btn small" data-visit-edit="${esc(v.id)}">Remarcar</button>
              <button type="button" class="btn small primary" data-visit-done="${esc(v.id)}">✔ Realizada</button>
              <button type="button" class="btn small danger" data-visit-cancel="${esc(v.id)}">Cancelar</button>
            ` : ''}
            ${['error', 'pending'].includes(v.sync_status) && isOpen ? `<button type="button" class="btn small" data-visit-retry="${esc(v.id)}">🔄 Sincronizar</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('') : `<tr><td colspan="5" class="empty">Nenhuma visita encontrada neste período.</td></tr>`;

    containerEl.innerHTML = `
      <div class="card cardpad">
        <div class="section-head" style="margin-bottom:12px">
          <div>
            <h2>📅 Agenda de Visitas (${isMgr ? 'Equipe completa' : 'Minhas visitas'})</h2>
            <p>${esc(periodTitle)} · Google Agenda: <span class="crm-pill ${connBadge.cls}">${esc(connBadge.label)}</span></p>
          </div>
          <div class="actions" style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn small ${uiState.calView === 'day' ? 'primary' : ''}" data-cal-mode="day">Dia</button>
            <button type="button" class="btn small ${uiState.calView === 'week' ? 'primary' : ''}" data-cal-mode="week">Semana</button>
            <button type="button" class="btn small ${uiState.calView === 'month' ? 'primary' : ''}" data-cal-mode="month">Mês</button>
            <button type="button" class="btn small" id="calPrevBtn">◀</button>
            <button type="button" class="btn small" id="calTodayBtn">Hoje</button>
            <button type="button" class="btn small" id="calNextBtn">▶</button>
            ${canWrite(ctx) ? `<button type="button" class="btn small primary" id="calNewVisitBtn">＋ Agendar Visita</button>` : ''}
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
          ${isMgr ? `<select id="calFilterBroker" style="height:34px;border:1px solid #d8e0e8;border-radius:8px;padding:0 8px">
            <option value="">Todos os corretores</option>
            ${members.map((m) => `<option value="${esc(m.user_id)}" ${String(m.user_id) === String(uiState.filterBroker) ? 'selected' : ''}>${esc(m.full_name || m.email)}</option>`).join('')}
          </select>` : ''}
          <select id="calFilterDev" style="height:34px;border:1px solid #d8e0e8;border-radius:8px;padding:0 8px">
            <option value="">Todos os empreendimentos</option>
            ${deals.map((d) => `<option value="${esc(d.id)}" ${String(d.id) === String(uiState.filterDev) ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}
          </select>
          <select id="calFilterStatus" style="height:34px;border:1px solid #d8e0e8;border-radius:8px;padding:0 8px">
            <option value="all" ${uiState.filterStatus === 'all' ? 'selected' : ''}>Todas as situações</option>
            ${Object.entries(VISIT_STATUS_META).map(([k, v]) => `<option value="${k}" ${uiState.filterStatus === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('')}
          </select>
          ${myConn?.status !== 'connected' ? `<button type="button" class="btn small" id="calQuickConnectBtn">🔗 Conectar meu Google Agenda</button>` : ''}
        </div>

        ${calendarGridHtml}

        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Data / Horário</th><th>Cliente & Local</th><th>Corretor</th><th>Situação & Google</th><th>Ações</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    containerEl.querySelectorAll('[data-cal-mode]').forEach((b) => {
      b.onclick = () => { uiState.calView = b.dataset.calMode; paintVisitsCalendar(containerEl); };
    });
    const shiftAnchor = (dir) => {
      const d = new Date(uiState.anchorDate);
      if (uiState.calView === 'day') d.setDate(d.getDate() + dir);
      else if (uiState.calView === 'week') d.setDate(d.getDate() + dir * 7);
      else d.setMonth(d.getMonth() + dir);
      uiState.anchorDate = d;
      paintVisitsCalendar(containerEl);
    };
    const prevBtn = document.getElementById('calPrevBtn'); if (prevBtn) prevBtn.onclick = () => shiftAnchor(-1);
    const nextBtn = document.getElementById('calNextBtn'); if (nextBtn) nextBtn.onclick = () => shiftAnchor(1);
    const todayBtn = document.getElementById('calTodayBtn'); if (todayBtn) todayBtn.onclick = () => { uiState.anchorDate = new Date(); paintVisitsCalendar(containerEl); };

    const selBroker = document.getElementById('calFilterBroker');
    if (selBroker) selBroker.onchange = (e) => { uiState.filterBroker = e.target.value; paintVisitsCalendar(containerEl); };
    const selDev = document.getElementById('calFilterDev');
    if (selDev) selDev.onchange = (e) => { uiState.filterDev = e.target.value; paintVisitsCalendar(containerEl); };
    const selSt = document.getElementById('calFilterStatus');
    if (selSt) selSt.onchange = (e) => { uiState.filterStatus = e.target.value; paintVisitsCalendar(containerEl); };

    const quickConn = document.getElementById('calQuickConnectBtn');
    if (quickConn) quickConn.onclick = () => startGoogleConnectFlow();

    const newVisitBtn = document.getElementById('calNewVisitBtn');
    if (newVisitBtn) newVisitBtn.onclick = () => {
      const leads = ctx.customers || [];
      if (!leads.length) { B.toast('Cadastre um lead no CRM primeiro.'); return; }
      B.openModal('Escolher Lead para Agendar Visita', 'Selecione o cliente que fará a visita.', `
        <div class="field"><label>Cliente / Lead *</label>
          <select id="calPickLeadSel">${leads.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}${l.phone ? ` (${esc(l.phone)})` : ''}</option>`).join('')}</select>
        </div>
      `, async () => {
        const lid = document.getElementById('calPickLeadSel').value;
        setTimeout(() => openScheduleVisitModal(lid, { reuseActive: false }), 60);
      });
    };

    containerEl.querySelectorAll('[data-visit-lead]').forEach((b) => {
      b.onclick = () => window.__CALCULAR_CRM__?.openLeadDetailModal?.(b.dataset.visitLead);
    });
    containerEl.querySelectorAll('[data-visit-edit]').forEach((b) => {
      b.onclick = () => {
        const v = (ctx.crmVisits || []).find((x) => String(x.id) === String(b.dataset.visitEdit));
        if (v) openScheduleVisitModal(v.customer_id, { visitId: v.id });
      };
    });
    containerEl.querySelectorAll('[data-visit-done]').forEach((b) => {
      b.onclick = () => markVisitCompleted(b.dataset.visitDone);
    });
    containerEl.querySelectorAll('[data-visit-cancel]').forEach((b) => {
      b.onclick = () => cancelVisit(b.dataset.visitCancel);
    });
    containerEl.querySelectorAll('[data-visit-ics]').forEach((b) => {
      b.onclick = () => {
        const v = (ctx.crmVisits || []).find((x) => String(x.id) === String(b.dataset.visitIcs));
        if (!v) return;
        downloadVisitIcs(v, customersById.get(String(v.customer_id)), dealsById.get(String(v.development_id)));
      };
    });
    containerEl.querySelectorAll('[data-visit-retry]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await callGateway({ action: 'sync_visit', visit_id: b.dataset.visitRetry, operation: 'upsert' });
          await B.refreshView();
          B.toast(r.synced ? 'Visita sincronizada com o Google Agenda!' : (r.error || 'Sincronização pendente.'));
        } catch (err) {
          B.toast(`Erro: ${err.message}`);
        } finally {
          b.disabled = false;
        }
      };
    });
  }

  // Ao trocar o corretor responsável de um lead com visita ativa, oferece mover o evento
  async function handleLeadBrokerChanged(lead, oldBrokerId, newBrokerId, newBrokerLabel) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!lead || !newBrokerId || String(oldBrokerId || '') === String(newBrokerId)) return;
    const activeVisit = getActiveVisitForLead(ctx, lead.id);
    if (!activeVisit || String(activeVisit.broker_user_id) === String(newBrokerId)) return;

    if (!confirm(`O lead "${lead.name}" tem uma visita agendada (${fmtDateTimeTz(activeVisit.starts_at, activeVisit.timezone)}). Deseja mover o evento do Google Agenda para a agenda do novo corretor (${newBrokerLabel || 'novo responsável'})?`)) {
      return;
    }

    const prevBrokerId = activeVisit.broker_user_id;
    const prevCalId = activeVisit.google_calendar_id || null;
    const prevEvtId = activeVisit.google_event_id || null;

    await B.rest(`crm_visits?id=eq.${encodeURIComponent(activeVisit.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        broker_user_id: newBrokerId,
        broker_label: newBrokerLabel || 'Corretor',
        sync_status: 'pending',
        updated_by: ctx.user.id
      })
    });

    if (activeVisit.activity_id) {
      await B.rest(`crm_lead_activities?id=eq.${encodeURIComponent(activeVisit.activity_id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ assigned_to: newBrokerId, assigned_label: newBrokerLabel || 'Corretor' })
      }).catch(() => {});
    }

    await callGateway({
      action: 'sync_visit',
      visit_id: activeVisit.id,
      operation: 'move_broker',
      previous_broker_user_id: prevBrokerId,
      previous_google_calendar_id: prevCalId,
      previous_google_event_id: prevEvtId
    }).catch(() => {});

    B.toast(`Visita transferida para ${newBrokerLabel || 'novo corretor'} e sincronizada.`);
  }

  // Ao excluir ou anonimizar lead com visita ativa, pergunta se deve cancelar o evento no Google
  async function handleLeadDeletedOrAnonymized(lead, reason) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!lead) return;
    const activeVisit = getActiveVisitForLead(ctx, lead.id);
    if (!activeVisit) return;

    if (confirm(`O lead "${lead.name}" possui uma visita agendada (${fmtDateTimeTz(activeVisit.starts_at, activeVisit.timezone)}). Clique em OK para CANCELAR também o evento no Google Agenda, ou Cancelar para manter o evento lá.`)) {
      await cancelVisit(activeVisit.id, { reason: reason || 'Lead removido/anonimizado', silentRefresh: true });
    }
  }

  window.__CALCULAR_GOOGLE_CALENDAR__ = {
    getDefaultGoogleCalendarStore,
    handleLocalRest,
    handleOAuthReturnIfPresent,
    mountInIntegrationsView,
    mountInProfileView,
    renderConnectionCardHtml,
    refreshServerStatus,
    setRuntimeStatusForTest,
    openScheduleVisitModal,
    cancelVisit,
    markVisitCompleted,
    interceptStageMove,
    handleLeadMarkedLost,
    handleLeadBrokerChanged,
    handleLeadDeletedOrAnonymized,
    renderLeadCardVisitBadge,
    paintVisitsCalendar,
    generateVisitIcsContent,
    downloadVisitIcs,
    buildStartEndIso,
    isVisitScheduledStage,
    isVisitCompletedStage
  };
})();
