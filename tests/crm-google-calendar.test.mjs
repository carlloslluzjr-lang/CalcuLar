import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function loadGoogleCalendarModule() {
  const code = readText('crm-google-calendar.js');
  const sandbox = {
    window: {},
    document: { createElement: () => ({}), body: { appendChild() {} }, getElementById: () => null },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { origin: 'http://127.0.0.1:8787', pathname: '/app.html', search: '', hash: '' },
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Error,
    RegExp,
    JSON,
    encodeURIComponent,
    setTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.window.__CALCULAR_GOOGLE_CALENDAR__;
}

test('1. Migração SQL garante cofre servidor-only, RLS multiempresa/corretor e restrições de visitas', () => {
  const sql = readText('supabase/migrations/202612210003_crm_google_calendar_visits.sql');

  // Cofres de tokens, PKCE e watch channels totalmente revogados do navegador
  assert.match(sql, /revoke all on public\.crm_google_calendar_secrets from public, anon, authenticated/i);
  assert.match(sql, /revoke all on public\.crm_google_oauth_states from public, anon, authenticated/i);
  assert.match(sql, /revoke all on public\.crm_google_calendar_watch_channels from public, anon, authenticated/i);

  // Restrições de validade temporal (fim > início, duração entre 10 min e 8h) e idempotência
  assert.match(sql, /check \(ends_at > starts_at\)/i);
  assert.match(sql, /between 600 and 28800/i);
  assert.match(sql, /create unique index if not exists crm_visits_org_idempotency_uidx/i);

  // Estende crm_lead_activities sem substituir/duplicar tabela existente
  assert.match(sql, /alter table public\.crm_lead_activities\s+add column if not exists visit_id uuid/i);

  // RLS coerente: corretor vê apenas próprias conexões e visitas; gestores veem equipe
  assert.match(sql, /create policy "gcal_conn_write_own"[\s\S]+user_id = auth\.uid\(\)/i);
  assert.match(sql, /create policy "crm_visits_select"[\s\S]+broker_user_id = auth\.uid\(\)/i);
});

test('2. Escopos mínimos Google OAuth 2.0 + PKCE (S256) e ZERO escopos de Gmail/Drive/Contatos', () => {
  const helper = readText('supabase/functions/_shared/google-calendar.ts');
  const gateway = readText('supabase/functions/google-calendar-gateway/index.ts');

  // Escopos estritos de Calendar + openid/email
  assert.match(helper, /https:\/\/www\.googleapis\.com\/auth\/calendar\.events/);
  assert.match(helper, /https:\/\/www\.googleapis\.com\/auth\/calendar\.freebusy/);
  assert.match(helper, /https:\/\/www\.googleapis\.com\/auth\/calendar\.app\.created/);
  assert.doesNotMatch(helper, /mail\.google\.com|gmail\.|drive\.|contacts\./i);

  // OAuth 2.0 com PKCE S256, state assinado e access_type=offline
  assert.match(gateway, /code_challenge_method:\s*'S256'/);
  assert.match(gateway, /access_type:\s*'offline'/);
  assert.match(gateway, /consumed_at/);

  // Criptografia AES-256-GCM e sanitização de tokens em erros
  assert.match(helper, /AES-GCM/);
  assert.match(helper, /\[REDACTED_TOKEN\]/);
  assert.match(helper, /\[REDACTED_REFRESH\]/);
});

test('3. Webhook 2 vias valida X-Goog-Channel-Token, evita laço infinito e trata 410 Gone', () => {
  const wh = readText('supabase/functions/google-calendar-webhook/index.ts');

  assert.match(wh, /x-goog-channel-id/);
  assert.match(wh, /x-goog-channel-token/);
  assert.match(wh, /constantTimeEqual/);
  assert.match(wh, /res\.status === 410/);
  assert.match(wh, /sync_token:\s*null/);
  assert.match(wh, /skipped_loop/);
  assert.match(wh, /last_pushed_hash/);
  assert.match(wh, /renewed_watch_channels/);
  assert.match(wh, /opt_in_whatsapp/);
});

test('4. Fuso horário America/Sao_Paulo, travessia de meia-noite e geração .ics (LGPD)', () => {
  const gcal = loadGoogleCalendarModule();

  // Visita que começa 23:30 (-03:00) com duração de 60 min -> termina 00:30 do dia seguinte
  const slot = gcal.buildStartEndIso('2026-12-22', '23:30', 60, 'America/Sao_Paulo');
  assert.equal(slot.startsAt, '2026-12-23T02:30:00.000Z');
  assert.equal(slot.endsAt, '2026-12-23T03:30:00.000Z');
  assert.equal(slot.durationMinutes, 60);

  // Arquivo .ics válido (RFC 5545) com lembretes 1 dia (-P1D) e 1 hora (-PT1H) e sem CPF/renda
  const ics = gcal.generateVisitIcsContent(
    {
      id: 'vis-12345',
      title: 'Visita: João Silva · Residencial Sol',
      starts_at: slot.startsAt,
      ends_at: slot.endsAt,
      location: 'Plantão Residencial Sol · Campinas/SP',
      broker_label: 'Maria Corretora'
    },
    { name: 'João Silva', cpf: '123.456.789-00', notes: 'Renda R$ 30.000 sigilosa' },
    { name: 'Residencial Sol' }
  );

  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /BEGIN:VEVENT/);
  assert.match(ics, /DTSTART:20261223T023000Z/);
  assert.match(ics, /DTEND:20261223T033000Z/);
  assert.match(ics, /TRIGGER:-P1D/);
  assert.match(ics, /TRIGGER:-PT1H/);
  assert.doesNotMatch(ics, /123\.456\.789-00/);
  assert.doesNotMatch(ics, /30\.000/);
});

test('5. Idempotência e isolamento por corretor no motor local de visitas', () => {
  const gcal = loadGoogleCalendarModule();
  const seed = gcal.getDefaultGoogleCalendarStore('2026-12-21');
  const store = {
    org: { id: 'admin-org' },
    user: { id: 'broker-a' },
    members: [
      { user_id: 'broker-a', role: 'broker' },
      { user_id: 'broker-b', role: 'broker' },
      { user_id: 'mgr-1', role: 'manager' }
    ],
    ...seed
  };
  const helpers = { getParam: () => null, saveAdminStore: () => {} };

  // Cria visita com chave de idempotência para broker-a duas vezes -> não duplica!
  const payload = {
    customer_id: 'lead-1',
    broker_user_id: 'broker-a',
    title: 'Visita: Cliente Teste',
    starts_at: '2026-12-24T13:00:00.000Z',
    ends_at: '2026-12-24T14:00:00.000Z',
    idempotency_key: 'visit:lead-1:2026-12-24T13:00:broker-a',
    status: 'scheduled'
  };
  const first = gcal.handleLocalRest('crm_visits', 'POST', '', payload, store, helpers);
  const second = gcal.handleLocalRest('crm_visits', 'POST', '', payload, store, helpers);
  assert.equal(first[0].id, second[0].id);

  // Corretor B não enxerga a visita do Corretor A
  store.user = { id: 'broker-b' };
  const visibleToB = gcal.handleLocalRest('crm_visits', 'GET', '', null, store, helpers);
  assert.equal(visibleToB.some((v) => v.id === first[0].id), false);

  // Gestor enxerga a visita da equipe
  store.user = { id: 'mgr-1' };
  const visibleToMgr = gcal.handleLocalRest('crm_visits', 'GET', '', null, store, helpers);
  assert.equal(visibleToMgr.some((v) => v.id === first[0].id), true);
});

test('6. Integração com CRM Funil, Conversas, Perfil e ZERO segredos no front-end', () => {
  const crmCore = readText('crm-core.js');
  const crmInbox = readText('crm-inbox.js');
  const crmInt = readText('crm-integrations.js');
  const gcalJs = readText('crm-google-calendar.js');
  const appHtml = readText('app.html');

  // Interceptação ao mover para Visita agendada / realizada e alerta ao perder lead
  assert.match(crmCore, /interceptStageMove/);
  assert.match(crmCore, /handleLeadMarkedLost/);
  assert.match(crmCore, /data-crm-subtab="visits"/);
  assert.match(crmInbox, /btnInbScheduleVisit/);
  assert.match(crmInt, /mountInIntegrationsView/);
  assert.match(appHtml, /crm-google-calendar\.js/);
  assert.match(appHtml, /mountInProfileView/);

  // Nenhum client_secret ou token OAuth hardcoded no front-end
  for (const src of [gcalJs, crmCore, crmInbox, crmInt]) {
    assert.doesNotMatch(src, /GOCSPX-[A-Za-z0-9_-]{10,}/);
    assert.doesNotMatch(src, /GOOGLE_CLIENT_SECRET\s*[:=]\s*['"][^'"]+['"]/);
    assert.doesNotMatch(src, /ya29\.[A-Za-z0-9\-._]{15,}/);
  }
});

test('7. Mudança de corretor na Ficha 360°, anonimização de lead e documentação Vercel/Rollback', () => {
  const crmCore = readText('crm-core.js');
  const gcalJs = readText('crm-google-calendar.js');
  const doc = readText('docs/integracao-google-agenda.md');

  assert.match(gcalJs, /async function handleLeadBrokerChanged/);
  assert.match(gcalJs, /async function handleLeadDeletedOrAnonymized/);
  assert.match(crmCore, /handleLeadBrokerChanged/);
  assert.match(crmCore, /handleLeadDeletedOrAnonymized/);
  assert.match(doc, /Variáveis da Vercel × Secrets do Supabase/);
  assert.match(doc, /Plano de Reversão \(Rollback\)/);
  assert.match(doc, /git revert/);
});

test('8. Cartão Google Agenda aparece em todos os estados (pendente, desconectado, conectado, atenção, erro, viewer) e cache-busting ativo', () => {
  const gcal = loadGoogleCalendarModule();
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const bridge = { esc };
  const baseCtx = {
    org: { id: 'org-1', role: 'owner' },
    user: { id: 'u-1', email: 'carlloslluzjr@gmail.com' },
    members: [{ user_id: 'u-1', role: 'owner', email: 'carlloslluzjr@gmail.com', full_name: 'Carlos' }],
    crmVisits: [],
    crmGoogleConnections: []
  };

  // Estado 1: Configuração pendente (secrets ausentes no servidor) + verificação de saúde Presente/Ausente sem valores
  gcal.setRuntimeStatusForTest({
    ok: true,
    google_configured: false,
    health: {
      GOOGLE_CLIENT_ID: 'missing',
      GOOGLE_CLIENT_SECRET: 'missing',
      GOOGLE_SECRETS_ENCRYPTION_KEY: 'missing',
      GOOGLE_WEBHOOK_TOKEN_SECRET: 'missing',
      APP_PUBLIC_URL: 'present'
    },
    webhook_url: 'https://dfckbmhbrorfkejufori.supabase.co/functions/v1/google-calendar-webhook'
  }, null);
  const htmlPending = gcal.renderConnectionCardHtml(baseCtx, bridge, { scopePrefix: 'gcalInt', showTeam: true });
  assert.match(htmlPending, /data-gcal-state="config_pending"/);
  assert.match(htmlPending, /Configuração pendente/);
  assert.match(htmlPending, /Verificação de saúde/);
  assert.match(htmlPending, /GOOGLE_CLIENT_ID/);
  assert.match(htmlPending, /Ausente/);

  // Estado 2: Não conectado (credenciais presentes no servidor)
  gcal.setRuntimeStatusForTest({ ok: true, google_configured: true }, null);
  const htmlDisc = gcal.renderConnectionCardHtml(baseCtx, bridge, { scopePrefix: 'gcalInt', showTeam: true });
  assert.match(htmlDisc, /data-gcal-state="disconnected"/);
  assert.match(htmlDisc, /Conectar com o Google Agenda/);

  // Estado 3: Conectado
  const ctxConn = {
    ...baseCtx,
    crmGoogleConnections: [{ user_id: 'u-1', status: 'connected', google_account_email: 'teste@gmail.com', calendar_summary: 'Visitas CalcuLar', timezone: 'America/Sao_Paulo' }]
  };
  const htmlConn = gcal.renderConnectionCardHtml(ctxConn, bridge, { scopePrefix: 'gcalInt', showTeam: true });
  assert.match(htmlConn, /data-gcal-state="connected"/);
  assert.match(htmlConn, /teste@gmail\.com/);
  assert.match(htmlConn, /Desconectar/);

  // Estado 4: Atenção (token revogado/expirado)
  const ctxAtt = {
    ...baseCtx,
    crmGoogleConnections: [{ user_id: 'u-1', status: 'revoked', google_account_email: 'teste@gmail.com', last_error: 'Token revogado no Google.' }]
  };
  const htmlAtt = gcal.renderConnectionCardHtml(ctxAtt, bridge, { scopePrefix: 'gcalInt', showTeam: true });
  assert.match(htmlAtt, /data-gcal-state="attention"/);
  assert.match(htmlAtt, /Reconectar com o Google/);

  // Estado 5: Erro de comunicação na função (cartão continua visível com botão Tentar novamente)
  gcal.setRuntimeStatusForTest(null, 'Serviço temporariamente indisponível.');
  const htmlErr = gcal.renderConnectionCardHtml(baseCtx, bridge, { scopePrefix: 'gcalInt', showTeam: true });
  assert.match(htmlErr, /Tentar novamente/);

  // Estado 6: Papel sem permissão (viewer) vê explicação clara sem botão conectar
  gcal.setRuntimeStatusForTest({ ok: true, google_configured: true }, null);
  const ctxViewer = { ...baseCtx, org: { id: 'org-1', role: 'viewer' }, members: [{ user_id: 'u-1', role: 'viewer' }] };
  const htmlViewer = gcal.renderConnectionCardHtml(ctxViewer, bridge, { scopePrefix: 'gcalInt', showTeam: false });
  assert.match(htmlViewer, /somente leitura/);
  assert.doesNotMatch(htmlViewer, /id="gcalIntConnectBtn"/);

  // Proteção contra cache antigo na Vercel e montagem direta no app.html
  const appHtml = readText('app.html');
  const vercelJson = readText('vercel.json');
  assert.match(appHtml, /crm-integrations\.js\?v=20261222/);
  assert.match(appHtml, /crm-google-calendar\.js\?v=20261222/);
  assert.match(appHtml, /mountInIntegrationsView/);
  assert.match(vercelJson, /"public, max-age=0, must-revalidate"/);
  assert.doesNotMatch(vercelJson, /stale-while-revalidate=86400/);
});
