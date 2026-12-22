/* ============================================================================
 * CalcuLar CRM — Fase 2: Tela de Integrações (Meta OAuth, Lead Ads, Instagram,
 * WhatsApp Cloud API), Roteamento de Canais, Distribuição entre Corretores,
 * Simulador Seguro de Webhook (HMAC-SHA256 + Idempotência) e Link/QR Captação.
 * ============================================================================ */
(function () {
  'use strict';

  const PROVIDER_META = {
    whatsapp_cloud: {
      title: 'WhatsApp Business (Cloud API Oficial)',
      icon: '💬',
      desc: 'Conexão oficial Meta Cloud API (número dedicado ou Coexistence via Embedded Signup v4/v5). Nunca utiliza QR Code não oficial.',
      scopes: 'whatsapp_business_management, whatsapp_business_messaging'
    },
    facebook_instagram: {
      title: 'Facebook & Instagram (Pages + Direct)',
      icon: '📸',
      desc: 'Login OAuth com a Meta para páginas, formulários e conta profissional do Instagram (Direct).',
      scopes: 'pages_show_list, pages_manage_metadata, pages_read_engagement, instagram_basic, instagram_manage_messages'
    },
    meta_lead_ads: {
      title: 'Meta Lead Ads (Formulários Instantâneos)',
      icon: '🎯',
      desc: 'Recebe novos leads de anúncios Facebook/Instagram em tempo real via webhook leadgen com campanha, conjunto e anúncio.',
      scopes: 'leads_retrieval, ads_management, pages_manage_metadata'
    }
  };

  const CHANNEL_TYPE_LABELS = {
    meta_lead_form: 'Formulário Meta Lead Ads',
    facebook_page: 'Página do Facebook',
    instagram_account: 'Conta Instagram',
    whatsapp_number: 'Número WhatsApp Cloud API',
    public_form: 'Formulário Público CalcuLar'
  };

  const STRATEGY_LABELS = {
    round_robin: 'Rodízio igualitário (Round-Robin)',
    by_development: 'Por empreendimento',
    availability: 'Por disponibilidade e limite diário'
  };

  const STATUS_BADGE = {
    connected: { cls: 'ok', label: 'Conectado' },
    attention: { cls: 'warn', label: 'Atenção (token vencendo)' },
    expired: { cls: 'danger', label: 'Token expirado' },
    disconnected: { cls: '', label: 'Desconectado' }
  };

  // --------------------------------------------------------------------------
  // 1. CRIPTOGRAFIA HMAC-SHA256 (PARA VALIDAÇÃO/SIMULAÇÃO DE WEBHOOKS)
  // --------------------------------------------------------------------------
  async function computeHmacSha256Hex(secret, text) {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(String(secret || '')),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(text || '')));
    return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function timingSafeEqual(a, b) {
    const sa = String(a || ''), sb = String(b || '');
    if (sa.length !== sb.length) return false;
    let diff = 0;
    for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
    return diff === 0;
  }

  async function verifyWebhookSignature(rawBody, signatureHeader, appSecret) {
    if (!String(signatureHeader || '').startsWith('sha256=') || !appSecret) return false;
    const provided = String(signatureHeader).slice(7).trim().toLowerCase();
    const expected = await computeHmacSha256Hex(appSecret, rawBody);
    return timingSafeEqual(provided, expected);
  }

  // Gera QR Code matricial determinístico SVG offline (visual para material impresso / teste)
  function buildSimpleQrSvg(urlText) {
    const size = 21;
    let hash = 2166136261;
    const str = String(urlText || 'https://calcular.app');
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const finder = (r, c) => {
      const inBox = (br, bc) => {
        const dr = r - br, dc = c - bc;
        if (dr < 0 || dr > 6 || dc < 0 || dc > 6) return null;
        if (dr === 0 || dr === 6 || dc === 0 || dc === 6) return true;
        if (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4) return true;
        return false;
      };
      return inBox(0, 0) ?? inBox(0, size - 7) ?? inBox(size - 7, 0);
    };
    const rects = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const f = finder(r, c);
        const bit = f !== null ? f : (((hash >>> ((r * 7 + c * 13) % 24)) ^ (str.charCodeAt((r * size + c) % str.length) + r * 3 + c)) & 1) === 1;
        if (bit) rects.push(`<rect x="${c + 2}" y="${r + 2}" width="1" height="1" fill="#0f172a"/>`);
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size + 4} ${size + 4}" width="132" height="132" style="background:#fff;border:1px solid #e2e8ef;border-radius:10px">${rects.join('')}</svg>`;
  }

  // --------------------------------------------------------------------------
  // 2. MOTOR LOCAL DE DISTRIBUIÇÃO E WEBHOOK SANDBOX (TESTE SEGURO)
  // --------------------------------------------------------------------------
  function pickNextAssigneeLocal(store, developmentId) {
    const orgId = store.org?.id || 'admin-org';
    const rules = (store.crm_distribution_rules || []).filter(r => r.organization_id === orgId && r.active !== false);
    const rule = rules.find(r => r.development_id && String(r.development_id) === String(developmentId)) || rules.find(r => !r.development_id) || rules[0];
    if (!rule) return { user_id: store.user?.id || 'admin-user-01', sla_minutes: 15, rule_name: 'Padrão' };

    let candidates = Array.isArray(rule.eligible_user_ids) && rule.eligible_user_ids.length
      ? [...rule.eligible_user_ids]
      : (store.members || []).filter(m => ['broker', 'manager', 'owner', 'admin'].includes(m.role)).map(m => m.user_id);

    const availList = store.crm_broker_availability || [];
    const availFiltered = candidates.filter(uid => {
      const a = availList.find(x => String(x.user_id) === String(uid));
      if (!a) return true;
      return a.is_available !== false && Number(a.assigned_today || 0) < Number(a.max_daily_leads || 50);
    });
    if (availFiltered.length) candidates = availFiltered;
    if (!candidates.length) return { user_id: store.user?.id || 'admin-user-01', sla_minutes: Number(rule.sla_first_response_minutes || 15), rule_name: rule.name };

    const nextIdx = ((Number(rule.last_assigned_index ?? -1) + 1) % candidates.length);
    const chosen = candidates[nextIdx];
    rule.last_assigned_index = nextIdx;

    let av = availList.find(x => String(x.user_id) === String(chosen));
    if (!av) {
      av = { organization_id: orgId, user_id: chosen, is_available: true, max_daily_leads: 50, assigned_today: 0 };
      if (!Array.isArray(store.crm_broker_availability)) store.crm_broker_availability = [];
      store.crm_broker_availability.push(av);
    }
    av.assigned_today = Number(av.assigned_today || 0) + 1;

    return { user_id: chosen, sla_minutes: Number(rule.sla_first_response_minutes || 15), rule_name: rule.name };
  }

  function getDefaultPhase2CrmStore(todayIso) {
    const base = String(todayIso || '2026-12-09').slice(0, 10);
    const dPlus = (days) => {
      const d = new Date(base + 'T12:00:00Z');
      d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString();
    };
    const dMinus = (hours) => new Date(Date.now() - hours * 3600 * 1000).toISOString();

    return {
      crm_integrations: [
        {
          id: 'int-meta-leadads',
          organization_id: 'admin-org',
          provider: 'meta_lead_ads',
          display_name: 'Página Incorporadora Modelo (Teste)',
          status: 'connected',
          account_external_id: 'page_teste_9001',
          account_name: 'Incorporadora Modelo Oficial (Teste)',
          graph_api_version: 'v22.0',
          webhook_verify_token_hint: 'calcular_wh_verify_teste',
          token_expires_at: dPlus(48),
          last_synced_at: dMinus(1),
          last_error: null,
          config_json: { subscribed_fields: ['leadgen'] }
        },
        {
          id: 'int-fb-ig',
          organization_id: 'admin-org',
          provider: 'facebook_instagram',
          display_name: '@incorporadoramodelo.teste',
          status: 'attention',
          account_external_id: 'ig_teste_7001',
          account_name: '@incorporadoramodelo.teste (Token vence em 5 dias)',
          graph_api_version: 'v22.0',
          webhook_verify_token_hint: 'calcular_wh_verify_teste',
          token_expires_at: dPlus(5),
          last_synced_at: dMinus(3),
          last_error: null,
          config_json: { subscribed_fields: ['messages'] }
        },
        {
          id: 'int-wa-cloud',
          organization_id: 'admin-org',
          provider: 'whatsapp_cloud',
          display_name: 'WhatsApp Cloud API (Teste)',
          status: 'disconnected',
          account_external_id: null,
          account_name: null,
          graph_api_version: 'v22.0',
          webhook_verify_token_hint: 'calcular_wh_verify_teste',
          token_expires_at: null,
          last_synced_at: null,
          last_error: null,
          config_json: { mode: 'dedicated', coexistence_ready: true }
        }
      ],
      crm_channel_routes: [
        {
          id: 'route-1',
          organization_id: 'admin-org',
          integration_id: 'int-meta-leadads',
          channel_type: 'meta_lead_form',
          external_asset_id: 'form_jardins_q4_teste',
          external_asset_name: 'Formulário Lançamento Jardim das Flores (Teste)',
          funnel_id: 'crm-funnel-default',
          stage_id: 'crm-st-1',
          development_id: 'deal-1',
          default_tags: ['Meta', 'Quente'],
          active: true
        },
        {
          id: 'route-2',
          organization_id: 'admin-org',
          integration_id: 'int-meta-leadads',
          channel_type: 'meta_lead_form',
          external_asset_id: 'form_bosque_lotes_teste',
          external_asset_name: 'Formulário Loteamento Bosque Real 120x (Teste)',
          funnel_id: 'crm-funnel-villanatura',
          stage_id: 'crm-st-vn-1',
          development_id: 'deal-2',
          default_tags: ['Meta', 'Loteamento'],
          active: true
        }
      ],
      crm_distribution_rules: [
        {
          id: 'dist-default',
          organization_id: 'admin-org',
          name: 'Rodízio Geral da Equipe (Teste)',
          strategy: 'round_robin',
          development_id: null,
          eligible_user_ids: ['user-03', 'user-02', 'admin-user-01'],
          last_assigned_index: -1,
          sla_first_response_minutes: 15,
          redistribute_on_sla_breach: true,
          active: true
        }
      ],
      crm_broker_availability: [
        { organization_id: 'admin-org', user_id: 'user-03', is_available: true, max_daily_leads: 30, assigned_today: 2 },
        { organization_id: 'admin-org', user_id: 'user-02', is_available: true, max_daily_leads: 20, assigned_today: 1 },
        { organization_id: 'admin-org', user_id: 'admin-user-01', is_available: true, max_daily_leads: 50, assigned_today: 1 }
      ],
      crm_webhook_events: [
        {
          id: 'whevt-seed-1',
          organization_id: 'admin-org',
          provider: 'meta_lead_ads',
          event_type: 'leadgen',
          external_event_id: 'leadgen:seed_teste_1001',
          signature_valid: true,
          status: 'processed',
          http_status: 200,
          attempts: 1,
          error_summary: null,
          meta_summary: { form_id: 'form_jardins_q4_teste', ad_id: 'ad_drone_01' },
          processed_at: dMinus(2),
          created_at: dMinus(2)
        }
      ],
      crm_integration_alerts: [
        {
          id: 'intalert-seed-1',
          organization_id: 'admin-org',
          integration_id: 'int-fb-ig',
          severity: 'warning',
          alert_code: 'token_expiring_soon',
          message: 'O token da conexão Facebook/Instagram vence em 5 dias. Clique em Reconectar para renovar sem interromper os webhooks.',
          status: 'open',
          created_at: dMinus(3)
        }
      ]
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const role = (store.members || []).find(m => String(m.user_id) === String(uid))?.role || 'owner';

    const crud = (key, prefix, opts = {}) => {
      const arr = ensureArr(key);
      if (method === 'GET') {
        if (opts.managerOrAbove && !['owner', 'admin', 'manager'].includes(role)) return [];
        return arr.filter(x => !x.organization_id || String(x.organization_id) === String(orgId));
      }
      if (opts.adminOnly && !['owner', 'admin'].includes(role)) {
        throw Error('Somente proprietários e administradores podem alterar integrações e regras de distribuição.');
      }
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          const row = { id: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, organization_id: orgId, created_at: new Date().toISOString(), ...it };
          arr.unshift(row);
          created.push(row);
        }
        saveAdminStore(store);
        return Array.isArray(body) ? created : [created[0]];
      }
      if (method === 'PATCH') {
        const id = getParam('id');
        const userIdParam = getParam('user_id');
        const idx = arr.findIndex(x => (id ? String(x.id) === String(id) : String(x.user_id) === String(userIdParam)));
        if (idx >= 0) {
          arr[idx] = { ...arr[idx], ...body, updated_at: new Date().toISOString() };
          saveAdminStore(store);
          return [arr[idx]];
        }
        return [];
      }
      if (method === 'DELETE') {
        const id = getParam('id');
        store[key] = arr.filter(x => String(x.id) !== String(id));
        saveAdminStore(store);
        return [];
      }
      return [];
    };

    if (urlPath === 'crm_integrations') return crud('crm_integrations', 'int', { adminOnly: true, managerOrAbove: true });
    if (urlPath === 'crm_channel_routes') return crud('crm_channel_routes', 'route', { adminOnly: true, managerOrAbove: true });
    if (urlPath === 'crm_distribution_rules') return crud('crm_distribution_rules', 'dist', { adminOnly: true, managerOrAbove: true });
    if (urlPath === 'crm_broker_availability') return crud('crm_broker_availability', 'avail');
    if (urlPath === 'crm_webhook_events') return crud('crm_webhook_events', 'whevt', { adminOnly: true, managerOrAbove: true });
    if (urlPath === 'crm_integration_alerts') return crud('crm_integration_alerts', 'intalert', { adminOnly: true, managerOrAbove: true });

    // Simulação local segura de ingestão de webhook Meta Lead Ads (idempotência + rota + rodízio + deduplicação)
    if (urlPath === 'rpc/simulate_meta_leadgen_webhook' && method === 'POST') {
      const events = ensureArr('crm_webhook_events');
      const nowIso = new Date().toISOString();

      if (body.signature_valid === false) {
        const rej = {
          id: 'whevt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          provider: 'meta_lead_ads',
          event_type: 'signature_rejected',
          external_event_id: `invalid:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
          signature_valid: false,
          status: 'rejected_signature',
          http_status: 401,
          attempts: 1,
          error_summary: 'Assinatura X-Hub-Signature-256 inválida rejeitada.',
          meta_summary: { simulated: true },
          created_at: nowIso
        };
        events.unshift(rej);
        saveAdminStore(store);
        return { http_status: 401, status: 'rejected_signature', error: rej.error_summary };
      }

      const extId = `leadgen:${body.leadgen_id}`;
      const already = events.find(e => e.provider === 'meta_lead_ads' && e.external_event_id === extId);
      if (already) {
        already.attempts = Number(already.attempts || 1) + 1;
        saveAdminStore(store);
        return { http_status: 200, status: 'duplicate', idempotent: true, attempts: already.attempts };
      }

      const routes = ensureArr('crm_channel_routes').filter(r => r.organization_id === orgId && r.active !== false);
      const route = routes.find(r => r.channel_type === 'meta_lead_form' && r.external_asset_id === body.form_id)
        || routes.find(r => r.channel_type === 'facebook_page' && r.external_asset_id === body.page_id)
        || null;

      const devId = route?.development_id || null;
      const funnelId = route?.funnel_id || (store.crm_funnels || []).find(f => f.is_default)?.id || null;
      const stageId = route?.stage_id || (store.crm_funnel_stages || []).filter(s => s.funnel_id === funnelId && !s.archived_at).sort((a, b) => a.position - b.position)[0]?.id || null;

      const CRM = window.__CALCULAR_CRM__;
      const custs = ensureArr('customers');
      const dup = CRM ? CRM.findDuplicateLead(custs, orgId, body.phone, body.email) : null;
      let customerId = null;
      let deduplicated = false;
      let assignedTo = null;
      let ownerLabel = 'Equipe';

      if (dup) {
        deduplicated = true;
        customerId = dup.id;
        assignedTo = dup.assigned_to;
        ownerLabel = dup.owner_label || 'Equipe';
        dup.campaign_name = dup.campaign_name || body.campaign_name || null;
        dup.ad_name = dup.ad_name || body.ad_name || null;
        dup.form_name = dup.form_name || route?.external_asset_name || body.form_id;
        dup.meta_leadgen_id = dup.meta_leadgen_id || body.leadgen_id;
        dup.last_interaction_at = nowIso;
        ensureArr('crm_lead_activities').unshift({
          id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          customer_id: dup.id,
          activity_type: 'system',
          title: 'Novo preenchimento Meta Lead Ads unificado',
          description: `${body.campaign_name || 'Campanha Meta'} · ${body.ad_name || 'Anúncio'}`,
          status: 'done',
          completed_at: nowIso,
          created_at: nowIso
        });
      } else {
        const picked = pickNextAssigneeLocal(store, devId);
        assignedTo = picked.user_id;
        const member = (store.members || []).find(m => String(m.user_id) === String(assignedTo));
        ownerLabel = member?.email || 'Corretor';
        const slaDue = new Date(Date.now() + picked.sla_minutes * 60000).toISOString();
        const isIg = String(body.platform || '').toLowerCase() === 'ig';

        const newLead = {
          id: 'cust-meta-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          name: body.name || 'Lead Meta (Teste)',
          phone: body.phone || null,
          phone_normalized: CRM ? CRM.normalizePhone(body.phone) : null,
          email: CRM ? CRM.normalizeEmail(body.email) : (body.email || null),
          source: isIg ? 'Instagram' : 'Meta Lead Ads',
          source_channel: isIg ? 'instagram' : 'meta_lead_ads',
          funnel_id: funnelId,
          stage_id: stageId,
          stage_entered_at: nowIso,
          assigned_to: assignedTo,
          owner_label: ownerLabel,
          development_id: devId,
          estimated_value: Number(body.estimated_value || 0),
          lead_status: 'open',
          campaign_name: body.campaign_name || null,
          adset_name: body.adset_name || null,
          ad_name: body.ad_name || null,
          form_name: route?.external_asset_name || body.form_id,
          meta_leadgen_id: body.leadgen_id,
          meta_form_id: body.form_id,
          meta_ad_id: body.ad_id || null,
          tags: Array.isArray(route?.default_tags) ? [...route.default_tags] : ['Meta'],
          notes: `Lead captado automaticamente via webhook Meta Lead Ads (${body.campaign_name || 'Campanha'}).`,
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: nowIso,
          opt_in_whatsapp: Boolean(body.phone),
          sla_due_at: slaDue,
          last_interaction_at: nowIso,
          created_by: assignedTo,
          created_at: nowIso
        };
        custs.unshift(newLead);
        customerId = newLead.id;

        ensureArr('crm_lead_activities').unshift({
          id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          customer_id: customerId,
          activity_type: 'call',
          title: `Primeiro contato (Lead Meta — SLA ${picked.sla_minutes} min)`,
          description: `Campanha: ${body.campaign_name || '—'} · Anúncio: ${body.ad_name || '—'}`,
          due_at: slaDue,
          status: 'pending',
          assigned_to: assignedTo,
          assigned_label: ownerLabel,
          created_at: nowIso
        });
      }

      events.unshift({
        id: 'whevt-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        provider: 'meta_lead_ads',
        event_type: 'leadgen',
        external_event_id: extId,
        signature_valid: true,
        status: 'processed',
        http_status: 200,
        attempts: 1,
        error_summary: null,
        meta_summary: { form_id: body.form_id, ad_id: body.ad_id || null, customer_id: customerId, deduplicated, assigned_to: assignedTo },
        processed_at: nowIso,
        created_at: nowIso
      });
      saveAdminStore(store);

      return { http_status: 200, status: 'processed', customer_id: customerId, deduplicated, assigned_to: assignedTo, owner_label: ownerLabel };
    }

    if (urlPath === 'rpc/test_pick_next_assignee' && method === 'POST') {
      const picked = pickNextAssigneeLocal(store, body.p_development_id || null);
      const member = (store.members || []).find(m => String(m.user_id) === String(picked.user_id));
      saveAdminStore(store);
      return { ...picked, email: member?.email || picked.user_id };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 3. INTERFACE DA TELA "CONFIGURAÇÃO → INTEGRAÇÕES"
  // --------------------------------------------------------------------------
  let uiMounted = false;

  function ensureMounted() {
    const view = document.getElementById('crmIntegrationsView');
    if (!view || uiMounted) return;
    uiMounted = true;

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Configuração · Google Agenda, Canais Oficiais Meta & CRM</div>
          <h1>Integrações (Google Agenda, WhatsApp, Meta & Lead Ads)</h1>
          <p>Conecte seu Google Agenda para visitas do funil, canais oficiais da Meta por OAuth, webhook, roteamento de formulários e rodízio de corretores.</p>
        </div>
        <div class="actions">
          <button type="button" class="btn small" id="btnIntSimLead">🧪 Simular Lead Ads (Teste)</button>
          <button type="button" class="btn small" id="btnIntNewRoute">＋ Mapear Formulário / Canal</button>
        </div>
      </div>

      <div id="crmIntAlertsBox" style="margin-bottom:14px"></div>

      <div class="grid" id="crmIntCardsGrid" style="margin-bottom:16px"></div>

      <div class="card cardpad" style="margin-bottom:16px">
        <div class="section-head">
          <div>
            <h2>Endereço do Webhook Oficial e Passo a Passo (Meta for Developers)</h2>
            <p>Todos os webhooks exigem assinatura <code>X-Hub-Signature-256</code> validada no servidor com <code>META_APP_SECRET</code> e processamento idempotente.</p>
          </div>
        </div>
        <div class="grid">
          <div class="field col7">
            <label>URL do Webhook (Callback URL)</label>
            <div style="display:flex;gap:6px">
              <input id="intWebhookUrl" readonly>
              <button type="button" class="btn small" id="btnCopyWhUrl">Copiar</button>
            </div>
          </div>
          <div class="field col5">
            <label>Token de Verificação (Secret <code>META_WEBHOOK_VERIFY_TOKEN</code>)</label>
            <div style="display:flex;gap:6px">
              <input id="intVerifyToken" readonly>
              <button type="button" class="btn small" id="btnCopyVerifyTok">Copiar</button>
            </div>
          </div>
        </div>
        <details style="margin-top:10px;background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:10px 14px">
          <summary style="cursor:pointer;font-weight:700;font-size:13px;color:#0f172a">📘 Passo a passo para configurar no painel da Meta for Developers</summary>
          <ol style="margin:8px 0 0;padding-left:18px;font-size:12.5px;line-height:1.6;color:#334155">
            <li>No <b>Meta for Developers</b>, crie ou abra o aplicativo do tipo <b>Negócios (Business)</b> e adicione os produtos <b>Webhooks</b>, <b>WhatsApp</b> e <b>Login do Facebook para Empresas</b>.</li>
            <li>Em <b>Webhooks</b>, configure a Callback URL acima e o Token de Verificação definido no Secret <code>META_WEBHOOK_VERIFY_TOKEN</code> do Supabase.</li>
            <li>Assine os campos: <b>Page → <code>leadgen</code></b> (Lead Ads), <b>Instagram → <code>messages</code></b> (Direct) e <b>WhatsApp Business Account → <code>messages</code></b> (para Coexistence, assine também <code>history</code>, <code>smb_app_state_sync</code>, <code>smb_message_echoes</code> e <code>account_update</code>).</li>
            <li>Configure os Secrets no servidor Supabase (nunca no navegador): <code>META_APP_ID</code>, <code>META_APP_SECRET</code>, <code>META_WEBHOOK_VERIFY_TOKEN</code>, <code>CRM_SECRETS_ENCRYPTION_KEY</code> e (opcional para Embedded Signup/Coexistence) <code>META_EMBEDDED_SIGNUP_CONFIG_ID</code>.</li>
            <li><b>Teste local de webhooks:</b> webhooks reais da Meta exigem HTTPS público. Em produção use diretamente a Edge Function do Supabase; para testes locais temporários, só exponha porta com túnel HTTPS (ex.: <code>cloudflared tunnel</code>) mediante aprovação explícita.</li>
          </ol>
        </details>
      </div>

      <div class="card cardpad" style="margin-bottom:16px">
        <div class="section-head">
          <div>
            <h2>Mapeamento de Formulários, Páginas e Números → Funil e Empreendimento</h2>
            <p>Defina para qual funil, etapa inicial e empreendimento cada formulário de anúncio, página ou número de WhatsApp envia os leads.</p>
          </div>
          <div class="actions"><button type="button" class="btn small primary" id="btnIntAddRoute2">＋ Nova Rota</button></div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Canal / Ativo Meta</th><th>ID Externo</th><th>Funil Destino</th><th>Empreendimento</th><th>Tags Padrão</th><th>Ações</th></tr></thead>
            <tbody id="crmIntRouteRows"></tbody>
          </table>
        </div>
      </div>

      <div class="card cardpad" style="margin-bottom:16px">
        <div class="section-head">
          <div>
            <h2>Distribuição Automática entre Corretores & SLA de Primeira Resposta</h2>
            <p>Configure rodízio, distribuição por empreendimento ou por disponibilidade, com redistribuição automática ao estourar o SLA.</p>
          </div>
          <div class="actions">
            <button type="button" class="btn small" id="btnTestRoundRobin">🎲 Testar Próximo do Rodízio</button>
            <button type="button" class="btn small primary" id="btnEditDistRule">⚙ Configurar Regra</button>
          </div>
        </div>
        <div id="crmDistSummary" style="margin-bottom:12px"></div>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Corretor / Membro</th><th>Papel</th><th>Disponível no Rodízio</th><th>Leads Hoje / Limite</th></tr></thead>
            <tbody id="crmBrokerAvailRows"></tbody>
          </table>
        </div>
      </div>

      <div class="grid" style="margin-bottom:16px">
        <div class="card cardpad col6">
          <div class="section-head"><div><h2>Link e QR Code de Captação Externa</h2><p>Gere link pronto com UTMs ou WhatsApp com mensagem pré-preenchida para placas e folders.</p></div></div>
          <div class="grid">
            <div class="field col6"><label>Tipo de link</label>
              <select id="qrLinkType">
                <option value="form">Formulário Público CalcuLar</option>
                <option value="whatsapp">WhatsApp (wa.me) com mensagem</option>
              </select>
            </div>
            <div class="field col6"><label>Empreendimento</label><select id="qrDevSel"></select></div>
            <div class="field col6"><label>UTM Source / Origem</label><input id="qrUtmSrc" value="placa_loteamento"></div>
            <div class="field col6"><label>WhatsApp (se wa.me)</label><input id="qrWaPhone" placeholder="5511999990000"></div>
            <div class="field col12"><label>Link gerado</label>
              <div style="display:flex;gap:6px"><input id="qrResultUrl" readonly><button type="button" class="btn small" id="btnCopyQrUrl">Copiar</button></div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:14px;margin-top:10px;flex-wrap:wrap">
            <div id="qrSvgBox"></div>
            <div class="mini">Escaneie ou baixe o QR Code SVG para imprimir em placas de venda, folders ou estande.<br><button type="button" class="btn small" id="btnDownloadQr" style="margin-top:8px">⬇ Baixar QR SVG</button></div>
          </div>
        </div>

        <div class="card cardpad col6">
          <div class="section-head">
            <div><h2>Diagnóstico e Logs de Webhooks (Sem PII)</h2><p>Últimos eventos recebidos. Nenhum telefone, e-mail ou conteúdo de mensagem é gravado aqui.</p></div>
            <div class="actions">
              <button type="button" class="btn small" id="btnSimBadSig" title="Testar rejeição de assinatura inválida">🔒 Testar Assinatura Inválida</button>
            </div>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Data / Canal</th><th>Evento / ID</th><th>Assinatura</th><th>Status</th></tr></thead>
              <tbody id="crmWebhookLogRows"></tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    document.getElementById('btnCopyWhUrl').onclick = () => copyText(document.getElementById('intWebhookUrl').value, 'URL do webhook copiada!');
    document.getElementById('btnCopyVerifyTok').onclick = () => copyText(document.getElementById('intVerifyToken').value, 'Token de verificação copiado!');
    document.getElementById('btnCopyQrUrl').onclick = () => copyText(document.getElementById('qrResultUrl').value, 'Link de captação copiado!');
    document.getElementById('btnIntNewRoute').onclick = () => openRouteModal(null);
    document.getElementById('btnIntAddRoute2').onclick = () => openRouteModal(null);
    document.getElementById('btnEditDistRule').onclick = () => openDistRuleModal();
    document.getElementById('btnTestRoundRobin').onclick = () => handleTestRoundRobin();
    document.getElementById('btnIntSimLead').onclick = () => openSimulateLeadAdsModal();
    document.getElementById('btnSimBadSig').onclick = () => handleSimulateBadSignature();

    ['qrLinkType', 'qrDevSel', 'qrUtmSrc', 'qrWaPhone'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.oninput = el.onchange = () => updateQrGenerator();
    });
    document.getElementById('btnDownloadQr').onclick = () => {
      const svg = document.getElementById('qrSvgBox').innerHTML;
      const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = u; a.download = 'qrcode_captacao_calcular.svg'; a.click();
      setTimeout(() => URL.revokeObjectURL(u), 3000);
    };
  }

  function copyText(text, msg) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    navigator.clipboard?.writeText(text).then(() => B.toast(msg)).catch(() => B.toast(msg));
  }

  function getWebhookUrl() {
    const cfgUrl = window.CALCULAR_SUPABASE?.url || 'https://SEU-PROJETO.supabase.co';
    return `${cfgUrl.replace(/\/$/, '')}/functions/v1/meta-crm-webhook`;
  }

  function isAdmin(ctx) {
    const m = (ctx.members || []).find(x => String(x.user_id) === String(ctx.user?.id));
    return ['owner', 'admin'].includes(m?.role || ctx.org?.role || 'owner');
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    ensureMounted();
    const ctx = B.getContext();
    const { esc } = B;
    const admin = isAdmin(ctx);

    const integrations = ctx.crmIntegrations || [];
    const routes = ctx.crmChannelRoutes || [];
    const rules = ctx.crmDistributionRules || [];
    const avails = ctx.crmBrokerAvailability || [];
    const logs = ctx.crmWebhookEvents || [];
    const alerts = (ctx.crmIntegrationAlerts || []).filter(a => a.status === 'open');

    // 1. Alertas de expiração / queda de conexão
    const alertBox = document.getElementById('crmIntAlertsBox');
    if (alerts.length) {
      alertBox.innerHTML = alerts.map(a => `
        <div class="message warn" style="margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;${a.severity === 'critical' ? 'border-color:#fca5a5;background:#fef2f2;color:#991b1b' : ''}">
          <div><b>${a.severity === 'critical' ? '🚨 Alerta Crítico' : '⚠️ Atenção na Integração'}:</b> ${esc(a.message)}</div>
          ${admin ? `<button type="button" class="btn small" data-int-alert-resolve="${esc(a.id)}">Marcar resolvido</button>` : ''}
        </div>
      `).join('');
      alertBox.querySelectorAll('[data-int-alert-resolve]').forEach(b => b.onclick = async () => {
        await B.rest(`crm_integration_alerts?id=eq.${encodeURIComponent(b.dataset.intAlertResolve)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'resolved', resolved_at: new Date().toISOString() })
        });
        await B.refreshView();
        B.toast('Alerta marcado como resolvido.');
      });
    } else {
      alertBox.innerHTML = '';
    }

    // 1.5 Cartão Google Agenda (conexão pessoal + status da equipe para gestores)
    window.__CALCULAR_GOOGLE_CALENDAR__?.mountInIntegrationsView?.();

    // 2. Cartões de Integração (WhatsApp, Facebook/Instagram, Meta Lead Ads)
    const providers = ['whatsapp_cloud', 'facebook_instagram', 'meta_lead_ads'];
    document.getElementById('crmIntCardsGrid').innerHTML = providers.map(pKey => {
      const meta = PROVIDER_META[pKey];
      const conn = integrations.find(x => x.provider === pKey) || { id: null, provider: pKey, status: 'disconnected' };
      const st = STATUS_BADGE[conn.status] || STATUS_BADGE.disconnected;
      const expText = conn.token_expires_at ? new Date(conn.token_expires_at).toLocaleDateString('pt-BR') : '—';
      const syncText = conn.last_synced_at ? new Date(conn.last_synced_at).toLocaleString('pt-BR') : 'Nunca sincronizado';

      return `
        <div class="card cardpad col4" style="display:flex;flex-direction:column;justify-content:space-between;gap:10px">
          <div>
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px">
              <strong style="font-size:14px">${meta.icon} ${esc(meta.title)}</strong>
              <span class="crm-pill ${st.cls}">${esc(st.label)}</span>
            </div>
            <p class="mini" style="margin:0 0 8px">${esc(meta.desc)}</p>
            <div class="mini" style="background:#f8fafc;border:1px solid #e2e8ef;border-radius:8px;padding:8px;line-height:1.55">
              <b>Conta:</b> ${esc(conn.account_name || conn.display_name || 'Não conectada')}<br>
              <b>Última sinc.:</b> ${esc(syncText)}<br>
              <b>Validade token:</b> ${esc(expText)} · <b>API:</b> ${esc(conn.graph_api_version || 'v22.0')}
              ${conn.last_error ? `<br><span style="color:#dc2626"><b>Erro:</b> ${esc(conn.last_error)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${admin ? `
              <button type="button" class="btn small primary" data-int-connect="${pKey}">${conn.status === 'connected' ? '🔄 Reconectar' : '🔗 Conectar com a Meta'}</button>
              ${conn.id && conn.status !== 'disconnected' ? `<button type="button" class="btn small" data-int-test="${esc(conn.id)}">Testar</button>` : ''}
              ${conn.id && conn.status !== 'disconnected' ? `<button type="button" class="btn small danger" data-int-disc="${esc(conn.id)}">Desconectar</button>` : ''}
            ` : '<span class="mini">Somente proprietários e administradores configuram conexões.</span>'}
          </div>
        </div>
      `;
    }).join('');

    document.querySelectorAll('[data-int-connect]').forEach(b => b.onclick = () => handleConnectMeta(b.dataset.intConnect));
    document.querySelectorAll('[data-int-test]').forEach(b => b.onclick = () => handleTestConnection(b.dataset.intTest));
    document.querySelectorAll('[data-int-disc]').forEach(b => b.onclick = () => handleDisconnect(b.dataset.intDisc));

    // 3. Webhook URL e Verify Token
    document.getElementById('intWebhookUrl').value = getWebhookUrl();
    const hint = integrations.find(x => x.webhook_verify_token_hint)?.webhook_verify_token_hint || 'Definido no Secret META_WEBHOOK_VERIFY_TOKEN';
    document.getElementById('intVerifyToken').value = hint;

    // 4. Rotas de Canais
    const funnelMap = new Map((ctx.crmFunnels || []).map(f => [String(f.id), f.name]));
    const devMap = new Map((ctx.deals || []).map(d => [String(d.id), d.name]));
    document.getElementById('crmIntRouteRows').innerHTML = routes.length ? routes.map(r => `<tr>
      <td><strong>${esc(r.external_asset_name)}</strong><br><span class="mini">${esc(CHANNEL_TYPE_LABELS[r.channel_type] || r.channel_type)}</span></td>
      <td><code>${esc(r.external_asset_id)}</code></td>
      <td>${esc(funnelMap.get(String(r.funnel_id)) || 'Funil Padrão')}</td>
      <td>${esc(devMap.get(String(r.development_id)) || 'Geral')}</td>
      <td>${(r.default_tags || []).map(t => `<span class="crm-pill">#${esc(t)}</span>`).join(' ') || '—'}</td>
      <td>
        ${admin ? `<div style="display:flex;gap:5px"><button type="button" class="btn small" data-route-edit="${esc(r.id)}">Editar</button><button type="button" class="btn small danger" data-route-del="${esc(r.id)}">Excluir</button></div>` : '<span class="mini">Leitura</span>'}
      </td>
    </tr>`).join('') : '<tr><td colspan="6" class="empty">Nenhuma rota configurada. Mapeie um formulário Lead Ads, página ou WhatsApp.</td></tr>';

    document.querySelectorAll('[data-route-edit]').forEach(b => b.onclick = () => openRouteModal(b.dataset.routeEdit));
    document.querySelectorAll('[data-route-del]').forEach(b => b.onclick = async () => {
      if (!confirm('Remover este mapeamento de canal?')) return;
      await B.rest(`crm_channel_routes?id=eq.${encodeURIComponent(b.dataset.routeDel)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'DELETE' });
      await B.refreshView();
      B.toast('Rota removida.');
    });

    // 5. Distribuição e Disponibilidade
    const activeRule = rules.find(r => r.active !== false) || rules[0];
    document.getElementById('crmDistSummary').innerHTML = activeRule ? `
      <div class="message" style="font-size:12.5px">
        <b>Regra ativa:</b> ${esc(activeRule.name)} · <b>Estratégia:</b> ${esc(STRATEGY_LABELS[activeRule.strategy] || activeRule.strategy)} ·
        <b>SLA 1ª resposta:</b> ${Number(activeRule.sla_first_response_minutes || 15)} min ·
        <b>Redistribuir no atraso:</b> ${activeRule.redistribute_on_sla_breach ? 'Ativado' : 'Desativado'}
      </div>
    ` : '<div class="empty">Nenhuma regra de distribuição ativa.</div>';

    const members = (ctx.members || []).filter(m => ['owner', 'admin', 'manager', 'broker'].includes(m.role));
    document.getElementById('crmBrokerAvailRows').innerHTML = members.length ? members.map(m => {
      const av = avails.find(a => String(a.user_id) === String(m.user_id)) || { is_available: true, max_daily_leads: 30, assigned_today: 0 };
      const canToggle = admin || String(m.user_id) === String(ctx.user?.id);
      return `<tr>
        <td><strong>${esc(m.email || m.user_id)}</strong></td>
        <td><span class="tag blue">${esc(m.role)}</span></td>
        <td>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer">
            <input type="checkbox" data-avail-toggle="${esc(m.user_id)}" ${av.is_available !== false ? 'checked' : ''} ${canToggle ? '' : 'disabled'}>
            ${av.is_available !== false ? 'Disponível' : 'Pausado'}
          </label>
        </td>
        <td><b>${Number(av.assigned_today || 0)}</b> / ${Number(av.max_daily_leads || 30)}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="4" class="empty">Sem membros comerciais cadastrados.</td></tr>';

    document.querySelectorAll('[data-avail-toggle]').forEach(chk => chk.onchange = async () => {
      const uid = chk.dataset.availToggle;
      const exists = avails.some(a => String(a.user_id) === String(uid));
      if (exists) {
        await B.rest(`crm_broker_availability?user_id=eq.${encodeURIComponent(uid)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ is_available: chk.checked })
        });
      } else {
        await B.rest('crm_broker_availability?select=*', {
          method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ organization_id: ctx.org.id, user_id: uid, is_available: chk.checked, max_daily_leads: 30, assigned_today: 0 })
        });
      }
      await B.refreshView();
      B.toast(chk.checked ? 'Corretor marcado como disponível no rodízio.' : 'Corretor pausado no rodízio.');
    });

    // 6. Logs de Webhook (sanitizados, sem PII)
    document.getElementById('crmWebhookLogRows').innerHTML = logs.length ? logs.slice(0, 15).map(ev => {
      const stCls = ev.status === 'processed' ? 'ok' : ev.status === 'duplicate' ? 'warn' : 'danger';
      return `<tr>
        <td>${new Date(ev.created_at).toLocaleString('pt-BR')}<br><span class="mini">${esc(ev.provider)}</span></td>
        <td><code>${esc(ev.event_type)}</code><br><span class="mini">${esc(ev.external_event_id)}</span></td>
        <td>${ev.signature_valid ? '<span class="crm-pill ok">✓ HMAC</span>' : '<span class="crm-pill danger">✖ Inválida</span>'}</td>
        <td><span class="crm-pill ${stCls}">${esc(ev.status)} (${ev.http_status || 200})</span>${ev.attempts > 1 ? `<br><span class="mini">${ev.attempts}x (idempotente)</span>` : ''}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="4" class="empty">Nenhum evento de webhook registrado ainda.</td></tr>';

    // 7. Popular select de empreendimentos no gerador de QR
    const qrDev = document.getElementById('qrDevSel');
    if (qrDev && !qrDev.options.length) {
      qrDev.innerHTML = `<option value="">Geral</option>` + (ctx.deals || []).map(d => `<option value="${esc(d.name)}">${esc(d.name)}</option>`).join('');
    }
    updateQrGenerator();
  }

  function updateQrGenerator() {
    const type = document.getElementById('qrLinkType')?.value || 'form';
    const devName = document.getElementById('qrDevSel')?.value || '';
    const utmSrc = encodeURIComponent(document.getElementById('qrUtmSrc')?.value.trim() || 'qr_offline');
    const waPhone = String(document.getElementById('qrWaPhone')?.value || '').replace(/\D/g, '') || '5511999990000';
    let url = '';
    if (type === 'whatsapp') {
      const msg = encodeURIComponent(`Olá! Tenho interesse${devName ? ' no ' + devName : ''} e gostaria de falar com um corretor.`);
      url = `https://wa.me/${waPhone}?text=${msg}`;
    } else {
      const origin = location.origin && location.origin !== 'null' ? location.origin : 'https://calcular.app';
      url = `${origin}/captacao.html?token=preview&utm_source=${utmSrc}${devName ? '&utm_campaign=' + encodeURIComponent(devName) : ''}`;
    }
    const resEl = document.getElementById('qrResultUrl');
    const box = document.getElementById('qrSvgBox');
    if (resEl) resEl.value = url;
    if (box) box.innerHTML = buildSimpleQrSvg(url);
  }

  // --------------------------------------------------------------------------
  // 4. AÇÕES: CONEXÃO OAUTH META, TESTE, DESCONEXÃO, ROTAS, RODÍZIO E SIMULADOR
  // --------------------------------------------------------------------------
  async function handleConnectMeta(provider) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const meta = PROVIDER_META[provider];

    // No ambiente remoto com Supabase Edge Function real, chama meta-crm-oauth; em modo local (?dev=1), abre fluxo sandbox seguro
    if (!B.isAdminSession()) {
      try {
        const res = await B.callEdgeFunction('meta-crm-oauth', {
          action: 'get_oauth_url',
          organization_id: ctx.org.id,
          provider,
          redirect_uri: `${location.origin}${location.pathname}?meta_oauth_cb=1`
        });
        if (res?.oauth_url) { window.location.href = res.oauth_url; return; }
      } catch (e) {
        B.toast(e.message);
        return;
      }
    }

    B.openModal(`Conectar com a Meta · ${meta.title}`, 'Ambiente de teste local (Sandbox): simula o retorno OAuth da Meta sem expor tokens nem conectar contas reais de produção.', `
      <div class="message" style="margin-bottom:10px;font-size:12px"><b>Escopos oficiais solicitados na Meta:</b> <code>${B.esc(meta.scopes)}</code></div>
      <div class="grid">
        <div class="field col6"><label>Nome da Conta / Página / Número (Teste) *</label><input id="mcAccName" value="${provider === 'whatsapp_cloud' ? '+55 11 90000-0001 (Número Teste Meta)' : 'Página Oficial Teste'}"></div>
        <div class="field col6"><label>ID Externo na Meta *</label><input id="mcAccId" value="${provider === 'whatsapp_cloud' ? 'waba_phone_teste_01' : 'page_teste_9001'}"></div>
        ${provider === 'whatsapp_cloud' ? `<div class="field col12"><label>Modo da Cloud API Oficial</label><select id="mcWaMode"><option value="dedicated">Número dedicado na Cloud API (recomendado)</option><option value="coexistence">WhatsApp Coexistence (Embedded Signup v4/v5 — requer Tech Provider)</option></select></div>` : ''}
      </div>
    `, async () => {
      const name = document.getElementById('mcAccName').value.trim();
      const extId = document.getElementById('mcAccId').value.trim();
      if (!name || !extId) throw Error('Informe o nome e o ID da conta de teste.');
      const existing = (ctx.crmIntegrations || []).find(x => x.provider === provider);
      const payload = {
        organization_id: ctx.org.id,
        provider,
        display_name: name,
        account_name: name,
        account_external_id: extId,
        status: 'connected',
        graph_api_version: 'v22.0',
        token_expires_at: new Date(Date.now() + 60 * 86400000).toISOString(),
        last_synced_at: new Date().toISOString(),
        last_error: null,
        config_json: provider === 'whatsapp_cloud' ? { mode: document.getElementById('mcWaMode').value } : { subscribed_fields: ['leadgen', 'messages'] }
      };
      if (existing?.id) {
        await B.rest(`crm_integrations?id=eq.${encodeURIComponent(existing.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload)
        });
      } else {
        await B.rest('crm_integrations?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      }
      await B.refreshView();
      B.toast(`Conexão "${meta.title}" ativada no modo teste (token de longa duração simulado no servidor).`);
    });
  }

  async function handleTestConnection(integrationId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const conn = (ctx.crmIntegrations || []).find(x => String(x.id) === String(integrationId));
    if (!conn) return;

    if (!B.isAdminSession()) {
      try {
        const res = await B.callEdgeFunction('meta-crm-oauth', { action: 'test_connection', organization_id: ctx.org.id, integration_id: integrationId });
        await B.refreshView();
        B.toast(res.ok ? `Conexão OK! Token válido por ${res.days_until_expiry} dias.` : res.message);
      } catch (e) { B.toast(e.message); }
      return;
    }

    const daysLeft = conn.token_expires_at ? Math.floor((new Date(conn.token_expires_at).getTime() - Date.now()) / 86400000) : 60;
    const nextStatus = daysLeft <= 0 ? 'expired' : daysLeft <= 7 ? 'attention' : 'connected';
    await B.rest(`crm_integrations?id=eq.${encodeURIComponent(integrationId)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: nextStatus, last_synced_at: new Date().toISOString() })
    });
    await B.refreshView();
    B.toast(nextStatus === 'connected' ? `Conexão validada! Token expira em ${daysLeft} dia(s).` : `Atenção: token expira em ${daysLeft} dia(s). Recomenda-se reconectar.`);
  }

  async function handleDisconnect(integrationId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!confirm('Desconectar esta integração? Novos leads/mensagens deste canal deixarão de entrar automaticamente até reconectar.')) return;
    await B.rest(`crm_integrations?id=eq.${encodeURIComponent(integrationId)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'disconnected', last_error: null })
    });
    await B.refreshView();
    B.toast('Integração desconectada com segurança.');
  }

  function openRouteModal(routeId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const r = routeId ? (ctx.crmChannelRoutes || []).find(x => String(x.id) === String(routeId)) : null;
    const funnelOpts = (ctx.crmFunnels || []).map(f => `<option value="${esc(f.id)}" ${String(f.id) === String(r?.funnel_id) ? 'selected' : ''}>${esc(f.name)}</option>`).join('');
    const devOpts = `<option value="">Geral</option>` + (ctx.deals || []).map(d => `<option value="${esc(d.id)}" ${String(d.id) === String(r?.development_id) ? 'selected' : ''}>${esc(d.name)}</option>`).join('');

    B.openModal(r ? 'Editar Mapeamento de Canal' : 'Novo Mapeamento de Canal → Funil', 'Associe um formulário Lead Ads, página do Facebook, conta Instagram ou WhatsApp ao funil e empreendimento.', `
      <div class="grid">
        <div class="field col5"><label>Tipo de canal *</label>
          <select id="rtType">${Object.entries(CHANNEL_TYPE_LABELS).map(([k, v]) => `<option value="${k}" ${(r?.channel_type || 'meta_lead_form') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div>
        <div class="field col7"><label>ID do Formulário / Página / Número na Meta *</label><input id="rtExtId" value="${esc(r?.external_asset_id || '')}" placeholder="Ex.: form_lancamento_2026"></div>
        <div class="field col12"><label>Nome amigável do ativo *</label><input id="rtName" value="${esc(r?.external_asset_name || '')}" placeholder="Ex.: Formulário Lotes 120x - Bosque Real"></div>
        <div class="field col6"><label>Funil destino *</label><select id="rtFunnel">${funnelOpts}</select></div>
        <div class="field col6"><label>Empreendimento</label><select id="rtDev">${devOpts}</select></div>
        <div class="field col12"><label>Tags aplicadas automaticamente (vírgula)</label><input id="rtTags" value="${esc((r?.default_tags || ['Meta']).join(', '))}"></div>
      </div>
    `, async () => {
      const extId = document.getElementById('rtExtId').value.trim();
      const name = document.getElementById('rtName').value.trim();
      if (!extId || !name) throw Error('Informe o ID externo e o nome do ativo.');
      const payload = {
        organization_id: ctx.org.id,
        channel_type: document.getElementById('rtType').value,
        external_asset_id: extId,
        external_asset_name: name,
        funnel_id: document.getElementById('rtFunnel').value || null,
        development_id: document.getElementById('rtDev').value || null,
        default_tags: document.getElementById('rtTags').value.split(',').map(x => x.trim()).filter(Boolean),
        active: true
      };
      if (r) await B.rest(`crm_channel_routes?id=eq.${encodeURIComponent(r.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      else await B.rest('crm_channel_routes?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      await B.refreshView();
      B.toast('Mapeamento salvo!');
    });
  }

  function openDistRuleModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const rule = (ctx.crmDistributionRules || [])[0] || { name: 'Rodízio Geral', strategy: 'round_robin', sla_first_response_minutes: 15, redistribute_on_sla_breach: true, eligible_user_ids: [] };
    const members = (ctx.members || []).filter(m => ['owner', 'admin', 'manager', 'broker'].includes(m.role));

    B.openModal('Configurar Distribuição de Leads & SLA', 'Defina como os novos leads do Meta/WhatsApp serão atribuídos aos corretores.', `
      <div class="grid">
        <div class="field col6"><label>Nome da regra *</label><input id="drName" value="${esc(rule.name)}"></div>
        <div class="field col6"><label>Estratégia *</label>
          <select id="drStrat">${Object.entries(STRATEGY_LABELS).map(([k, v]) => `<option value="${k}" ${rule.strategy === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div>
        <div class="field col6"><label>SLA 1ª resposta (minutos) *</label><input id="drSla" type="number" min="1" max="1440" value="${Number(rule.sla_first_response_minutes || 15)}"></div>
        <div class="field col6" style="display:flex;align-items:flex-end"><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="drRedist" ${rule.redistribute_on_sla_breach ? 'checked' : ''} style="width:auto;height:auto"> Redistribuir automaticamente ao estourar SLA</label></div>
        <div class="field col12"><label>Corretores participantes</label>
          <div style="display:flex;gap:12px;flex-wrap:wrap;padding:8px;background:#f8fafc;border-radius:8px">
            ${members.map(m => `<label style="display:inline-flex;align-items:center;gap:6px"><input type="checkbox" data-dr-member="${esc(m.user_id)}" ${(!rule.eligible_user_ids?.length || rule.eligible_user_ids.includes(m.user_id)) ? 'checked' : ''} style="width:auto;height:auto">${esc(m.email || m.user_id)}</label>`).join('')}
          </div>
        </div>
      </div>
    `, async () => {
      const selected = [...document.querySelectorAll('[data-dr-member]:checked')].map(x => x.dataset.drMember);
      const payload = {
        organization_id: ctx.org.id,
        name: document.getElementById('drName').value.trim() || 'Rodízio Geral',
        strategy: document.getElementById('drStrat').value,
        sla_first_response_minutes: Math.max(1, Number(document.getElementById('drSla').value || 15)),
        redistribute_on_sla_breach: document.getElementById('drRedist').checked,
        eligible_user_ids: selected,
        active: true
      };
      if (rule.id) await B.rest(`crm_distribution_rules?id=eq.${encodeURIComponent(rule.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      else await B.rest('crm_distribution_rules?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(payload) });
      await B.refreshView();
      B.toast('Regra de distribuição e SLA salva!');
    });
  }

  async function handleTestRoundRobin() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const res = await B.rest('rpc/test_pick_next_assignee', { method: 'POST', body: JSON.stringify({ p_development_id: null }) });
    await B.refreshView();
    B.toast(`Próximo corretor sorteado pelo rodízio: ${res?.email || res?.user_id} (SLA ${res?.sla_minutes || 15} min).`);
  }

  function openSimulateLeadAdsModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const routes = (ctx.crmChannelRoutes || []).filter(r => r.channel_type === 'meta_lead_form');
    const randId = 'lg_teste_' + Date.now().toString().slice(-6);

    B.openModal('🧪 Simular Webhook Meta Lead Ads (Ambiente Seguro)', 'Testa assinatura HMAC-SHA256, idempotência, roteamento de formulário, distribuição por rodízio e deduplicação sem tocar na produção.', `
      <div class="grid">
        <div class="field col6"><label>Formulário Lead Ads *</label>
          <select id="simFormId">${routes.map(r => `<option value="${esc(r.external_asset_id)}">${esc(r.external_asset_name)}</option>`).join('') || '<option value="form_jardins_q4_teste">Formulário Teste</option>'}</select>
        </div>
        <div class="field col6"><label>ID do Evento (leadgen_id)</label><input id="simLgId" value="${randId}"></div>
        <div class="field col6"><label>Nome do Lead (Teste) *</label><input id="simName" value="Fernanda Lead Meta (Teste)"></div>
        <div class="field col6"><label>Telefone (Teste)</label><input id="simPhone" value="(11) 93333-4444"></div>
        <div class="field col6"><label>Campanha</label><input id="simCamp" value="Campanha Meta Lançamento Dezembro"></div>
        <div class="field col6"><label>Anúncio / Criativo</label><input id="simAd" value="Vídeo Drone Lotes 300m²"></div>
      </div>
    `, async () => {
      const payload = {
        leadgen_id: document.getElementById('simLgId').value.trim() || randId,
        form_id: document.getElementById('simFormId').value,
        name: document.getElementById('simName').value.trim(),
        phone: document.getElementById('simPhone').value.trim(),
        campaign_name: document.getElementById('simCamp').value.trim(),
        ad_name: document.getElementById('simAd').value.trim(),
        platform: 'fb'
      };
      const testSecret = 'sandbox_meta_app_secret_local_only';
      const raw = JSON.stringify(payload);
      const sig = 'sha256=' + await computeHmacSha256Hex(testSecret, raw);
      const sigValid = await verifyWebhookSignature(raw, sig, testSecret);

      const res = await B.rest('rpc/simulate_meta_leadgen_webhook', {
        method: 'POST',
        body: JSON.stringify({ ...payload, signature_valid: sigValid })
      });
      await B.refreshView();
      if (res?.status === 'duplicate') {
        B.toast(`Idempotência confirmada! Evento ${payload.leadgen_id} já processado (${res.attempts}x) — nenhum lead duplicado criado.`);
      } else {
        B.toast(res?.deduplicated
          ? 'Webhook processado: lead já existia e foi unificado na linha do tempo!'
          : `Lead criado no CRM e atribuído automaticamente para ${res?.owner_label}!`);
      }
    });
  }

  async function handleSimulateBadSignature() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const raw = JSON.stringify({ leadgen_id: 'bad_sig_test' });
    const sigValid = await verifyWebhookSignature(raw, 'sha256=0000000000000000000000000000000000000000000000000000000000000000', 'sandbox_meta_app_secret_local_only');
    await B.rest('rpc/simulate_meta_leadgen_webhook', {
      method: 'POST',
      body: JSON.stringify({ leadgen_id: 'bad_sig_test', signature_valid: sigValid })
    });
    await B.refreshView();
    B.toast('Assinatura inválida rejeitada (HTTP 401) e registrada nos logs de diagnóstico!');
  }

  window.__CALCULAR_CRM_INTEGRATIONS__ = {
    computeHmacSha256Hex,
    verifyWebhookSignature,
    getDefaultPhase2CrmStore,
    handleLocalRest,
    paint
  };
})();
