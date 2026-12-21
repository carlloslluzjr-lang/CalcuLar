/* ============================================================================
 * CalcuLar CRM — Fase 3: Caixa de Entrada WhatsApp (API Oficial Cloud API)
 * - Espelhamento em tempo real em 3 colunas (lista | chat | dados/funil do lead)
 * - Janela de atendimento de 24h com contagem regressiva e bloqueio de texto livre
 * - Modelos aprovados (templates), respostas rápidas, mídias (25 MB), localização
 * - Vinculação automática com leads (cria Novo lead se número novo), opt-out LGPD
 * ============================================================================ */
(function () {
  'use strict';

  const MAX_MEDIA_BYTES = 26214400; // 25 MB
  const ALLOWED_MIMES = new Set([
    'image/jpeg', 'image/png', 'image/webp',
    'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr',
    'video/mp4', 'video/3gpp',
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]);

  const STATUS_LABELS = { open: 'Aberta', waiting: 'Aguardando', resolved: 'Resolvida' };
  const SENDER_LABELS = { contact: 'Cliente', agent: 'Corretor', automation: 'Automação', system: 'Sistema' };
  const OPT_OUT_WORDS = new Set(['PARAR', 'PARE', 'SAIR', 'STOP', 'DESCADASTRAR', 'NAO QUERO MAIS', 'CANCELAR MENSAGENS']);

  // --------------------------------------------------------------------------
  // 1. UTILITÁRIOS PUROS (JANELA 24H, STATUS DE ENTREGA, VALIDAÇÃO MÍDIA)
  // --------------------------------------------------------------------------
  function getWindow24hState(conv, nowMs = Date.now()) {
    if (!conv?.window_24h_expires_at) return { open: false, remainingMs: 0, label: 'Sem janela 24h ativa' };
    const exp = new Date(conv.window_24h_expires_at).getTime();
    const rem = exp - nowMs;
    if (!Number.isFinite(exp) || rem <= 0) return { open: false, remainingMs: 0, label: 'Janela de 24h expirada' };
    const hrs = Math.floor(rem / 3600000);
    const mins = Math.floor((rem % 3600000) / 60000);
    return { open: true, remainingMs: rem, label: `Janela 24h aberta · restam ${hrs}h ${String(mins).padStart(2, '0')}m` };
  }

  function renderDeliveryTick(status) {
    if (status === 'read') return '<span style="color:#0284c7;font-weight:800" title="Lida">✓✓</span>';
    if (status === 'delivered') return '<span style="color:#64748b;font-weight:700" title="Entregue">✓✓</span>';
    if (status === 'sent') return '<span style="color:#94a3b8" title="Enviada">✓</span>';
    if (status === 'failed') return '<span style="color:#dc2626;font-weight:800" title="Falha no envio">✖</span>';
    return '<span style="color:#94a3b8">◷</span>';
  }

  function validateMediaFile(file) {
    if (!file) return { ok: false, error: 'Nenhum arquivo selecionado.' };
    const mime = String(file.type || '').toLowerCase();
    if (!ALLOWED_MIMES.has(mime)) {
      return { ok: false, error: `Tipo de arquivo não permitido (${mime || 'desconhecido'}). Use imagem, áudio, vídeo MP4 ou PDF/DOCX/XLSX.` };
    }
    if (file.size > MAX_MEDIA_BYTES) {
      return { ok: false, error: 'Arquivo excede o limite de 25 MB.' };
    }
    const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : 'document';
    return { ok: true, mime, kind };
  }

  function fillTemplateBody(bodyText, params = []) {
    let out = String(bodyText || '');
    params.forEach((p, idx) => {
      out = out.replaceAll(`{{${idx + 1}}}`, String(p || ''));
    });
    return out;
  }

  // --------------------------------------------------------------------------
  // 2. SEEDS E ROTAS LOCAIS (MODO TESTE / SANDBOX SEGURO)
  // --------------------------------------------------------------------------
  function getDefaultPhase3CrmStore() {
    const hAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
    const hAhead = (h) => new Date(Date.now() + h * 3600000).toISOString();

    return {
      crm_whatsapp_numbers: [
        {
          id: 'wanum-teste-1',
          organization_id: 'admin-org',
          integration_id: 'int-wa-cloud',
          waba_id: 'waba_teste_1001',
          phone_number_id: 'pn_teste_1001',
          display_phone: '+55 (11) 90000-0001 (Teste)',
          verified_name: 'CalcuLar Incorporadora (Teste)',
          mode: 'dedicated',
          quality_rating: 'GREEN',
          messaging_limit_tier: 'TIER_1K',
          default_funnel_id: 'crm-funnel-default',
          default_development_id: 'deal-1',
          active: true
        }
      ],
      crm_message_templates: [
        {
          id: 'tpl-wa-1',
          organization_id: 'admin-org',
          waba_id: 'waba_teste_1001',
          name: 'boas_vindas_empreendimento',
          language: 'pt_BR',
          category: 'UTILITY',
          status: 'APPROVED',
          body_text: 'Olá {{1}}! Recebemos seu interesse no empreendimento {{2}}. Posso enviar a tabela atualizada e simular as parcelas para você?',
          variables_count: 2
        },
        {
          id: 'tpl-wa-2',
          organization_id: 'admin-org',
          waba_id: 'waba_teste_1001',
          name: 'lembrete_visita_plantao',
          language: 'pt_BR',
          category: 'UTILITY',
          status: 'APPROVED',
          body_text: 'Olá {{1}}, confirmando sua visita ao plantão {{2}} em {{3}}. Qualquer dúvida responda esta mensagem!',
          variables_count: 3
        },
        {
          id: 'tpl-wa-3',
          organization_id: 'admin-org',
          waba_id: 'waba_teste_1001',
          name: 'reengajamento_tabela_lotes',
          language: 'pt_BR',
          category: 'MARKETING',
          status: 'APPROVED',
          body_text: 'Oi {{1}}, liberamos novas condições especiais no {{2}}. Deseja receber a simulação atualizada? (Responda PARAR para não receber mais avisos.)',
          variables_count: 2
        }
      ],
      crm_quick_replies: [
        { id: 'qr-1', organization_id: 'admin-org', shortcut: '/boasvindas', title: 'Saudação inicial', body_text: 'Olá! Tudo bem? Sou consultor da nossa equipe comercial. Como posso ajudar na busca pelo seu imóvel ou lote?' },
        { id: 'qr-2', organization_id: 'admin-org', shortcut: '/tabela', title: 'Enviar tabela e simulação', body_text: 'Vou preparar agora uma simulação personalizada (entrada + parcelas) e enviar junto com a disponibilidade atualizada!' },
        { id: 'qr-3', organization_id: 'admin-org', shortcut: '/visita', title: 'Agendar visita ao plantão', body_text: 'Que tal agendarmos uma visita presencial ao plantão para conhecer a localização e os lotes disponíveis? Qual dia e horário ficam melhores para você?' },
        { id: 'qr-4', organization_id: 'admin-org', shortcut: '/documentos', title: 'Documentos para reserva', body_text: 'Para solicitar a reserva da unidade, precisamos apenas de: RG/CNH, comprovante de residência (até 90 dias) e comprovante de renda.' }
      ],
      crm_opt_outs: [],
      crm_conversations: [
        {
          id: 'conv-wa-1',
          organization_id: 'admin-org',
          channel: 'whatsapp',
          whatsapp_number_id: 'wanum-teste-1',
          customer_id: 'crm-lead-1',
          external_contact_id: '5511988776655',
          contact_name: 'Ana Beatriz Moura (Teste)',
          assigned_to: 'admin-user-01',
          assigned_label: 'admin@calcular.com.br',
          status: 'open',
          unread_count: 2,
          last_message_at: hAgo(0.5),
          last_message_preview: 'Olá! Vi o anúncio dos lotes de esquina, pode me enviar os valores?',
          last_inbound_at: hAgo(0.5),
          window_24h_expires_at: hAhead(23.5),
          referral_ad_id: 'ad_ctwa_drone_01',
          referral_headline: 'Lotes de esquina em 120x — Bosque Real',
          opt_out_blocked: false
        },
        {
          id: 'conv-wa-2',
          organization_id: 'admin-org',
          channel: 'whatsapp',
          whatsapp_number_id: 'wanum-teste-1',
          customer_id: 'crm-lead-2',
          external_contact_id: '5511976543210',
          contact_name: 'Roberto Campos Ferreira (Teste)',
          assigned_to: 'admin-user-01',
          assigned_label: 'admin@calcular.com.br',
          status: 'waiting',
          unread_count: 0,
          last_message_at: hAgo(29),
          last_message_preview: 'Obrigado! Vou conversar com minha esposa e te retorno.',
          last_inbound_at: hAgo(29),
          window_24h_expires_at: hAgo(5), // EXPIRADA há 5h para validar bloqueio de texto livre!
          referral_ad_id: null,
          referral_headline: null,
          opt_out_blocked: false
        },
        {
          id: 'conv-wa-3',
          organization_id: 'admin-org',
          channel: 'whatsapp',
          whatsapp_number_id: 'wanum-teste-1',
          customer_id: 'crm-lead-3',
          external_contact_id: '5519991234567',
          contact_name: 'Mariana Souza Lima (Teste)',
          assigned_to: 'user-03',
          assigned_label: 'corretor1@calcular.com.br',
          status: 'open',
          unread_count: 1,
          last_message_at: hAgo(2),
          last_message_preview: 'Confirmada nossa visita amanhã às 10h30 no plantão!',
          last_inbound_at: hAgo(2),
          window_24h_expires_at: hAhead(22),
          opt_out_blocked: false
        },
        {
          id: 'conv-ig-1',
          organization_id: 'admin-org',
          channel: 'instagram',
          whatsapp_number_id: null,
          customer_id: 'crm-lead-3',
          external_contact_id: 'igsid_teste_900123',
          contact_name: '@mariana.lima.teste (Instagram Direct)',
          assigned_to: 'user-03',
          assigned_label: 'corretor1@calcular.com.br',
          status: 'open',
          unread_count: 1,
          last_message_at: hAgo(1.2),
          last_message_preview: 'Vi o Reels do plantão! Vocês aceitam FGTS na entrada?',
          last_inbound_at: hAgo(1.2),
          window_24h_expires_at: hAhead(22.8),
          referral_ad_id: 'ad_ig_reels_09',
          referral_headline: 'Reels Plantão Sábado — Jardim das Flores',
          opt_out_blocked: false
        }
      ],
      crm_messages: [
        {
          id: 'msg-seed-1',
          organization_id: 'admin-org',
          conversation_id: 'conv-wa-1',
          customer_id: 'crm-lead-1',
          external_message_id: 'wamid.seed.001',
          direction: 'inbound',
          sender_type: 'contact',
          sender_label: 'Ana Beatriz Moura (Teste)',
          message_type: 'text',
          body_text: 'Boa tarde! Cliquei no anúncio do Loteamento Bosque Real.',
          delivery_status: 'read',
          sent_at: hAgo(0.6),
          created_at: hAgo(0.6)
        },
        {
          id: 'msg-seed-2',
          organization_id: 'admin-org',
          conversation_id: 'conv-wa-1',
          customer_id: 'crm-lead-1',
          external_message_id: 'wamid.seed.002',
          direction: 'inbound',
          sender_type: 'contact',
          sender_label: 'Ana Beatriz Moura (Teste)',
          message_type: 'text',
          body_text: 'Olá! Vi o anúncio dos lotes de esquina, pode me enviar os valores?',
          delivery_status: 'delivered',
          sent_at: hAgo(0.5),
          created_at: hAgo(0.5)
        },
        {
          id: 'msg-seed-3',
          organization_id: 'admin-org',
          conversation_id: 'conv-wa-2',
          customer_id: 'crm-lead-2',
          external_message_id: 'wamid.seed.003',
          direction: 'outbound',
          sender_type: 'agent',
          sender_user_id: 'admin-user-01',
          sender_label: 'admin@calcular.com.br',
          message_type: 'text',
          body_text: 'Olá Roberto! Segue a simulação SAC com 20% de entrada conforme conversamos.',
          delivery_status: 'read',
          sent_at: hAgo(30),
          created_at: hAgo(30)
        },
        {
          id: 'msg-seed-4',
          organization_id: 'admin-org',
          conversation_id: 'conv-wa-2',
          customer_id: 'crm-lead-2',
          external_message_id: 'wamid.seed.004',
          direction: 'inbound',
          sender_type: 'contact',
          sender_label: 'Roberto Campos Ferreira (Teste)',
          message_type: 'text',
          body_text: 'Obrigado! Vou conversar com minha esposa e te retorno.',
          delivery_status: 'read',
          sent_at: hAgo(29),
          created_at: hAgo(29)
        },
        {
          id: 'msg-seed-5',
          organization_id: 'admin-org',
          conversation_id: 'conv-wa-3',
          customer_id: 'crm-lead-3',
          external_message_id: 'wamid.seed.005',
          direction: 'inbound',
          sender_type: 'contact',
          sender_label: 'Mariana Souza Lima (Teste)',
          message_type: 'text',
          body_text: 'Confirmada nossa visita amanhã às 10h30 no plantão!',
          delivery_status: 'delivered',
          sent_at: hAgo(2),
          created_at: hAgo(2)
        },
        {
          id: 'msg-seed-ig-1',
          organization_id: 'admin-org',
          conversation_id: 'conv-ig-1',
          customer_id: 'crm-lead-3',
          external_message_id: 'mid.ig.seed.001',
          direction: 'inbound',
          sender_type: 'contact',
          sender_label: '@mariana.lima.teste',
          message_type: 'text',
          body_text: 'Vi o Reels do plantão! Vocês aceitam FGTS na entrada?',
          delivery_status: 'delivered',
          sent_at: hAgo(1.2),
          created_at: hAgo(1.2)
        }
      ],
      crm_message_attachments: []
    };
  }

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { getParam, saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const userEmail = store.user?.email || 'admin@calcular.com.br';
    const role = (store.members || []).find(m => String(m.user_id) === String(uid))?.role || 'owner';

    const crud = (key, prefix, opts = {}) => {
      const arr = ensureArr(key);
      if (method === 'GET') {
        let rows = arr.filter(x => !x.organization_id || String(x.organization_id) === String(orgId));
        if (opts.filterConvBroker && role === 'broker') {
          rows = rows.filter(x => !x.assigned_to || String(x.assigned_to) === String(uid));
        }
        return rows;
      }
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          const row = { id: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, organization_id: orgId, created_at: new Date().toISOString(), ...it };
          arr.push(row);
          created.push(row);
        }
        saveAdminStore(store);
        return Array.isArray(body) ? created : [created[0]];
      }
      if (method === 'PATCH') {
        const id = getParam('id');
        const idx = arr.findIndex(x => String(x.id) === String(id));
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

    if (urlPath === 'crm_whatsapp_numbers') return crud('crm_whatsapp_numbers', 'wanum');
    if (urlPath === 'crm_conversations') return crud('crm_conversations', 'conv', { filterConvBroker: true });
    if (urlPath === 'crm_messages') return crud('crm_messages', 'msg');
    if (urlPath === 'crm_message_attachments') return crud('crm_message_attachments', 'att');
    if (urlPath === 'crm_message_templates') return crud('crm_message_templates', 'tpl');
    if (urlPath === 'crm_quick_replies') return crud('crm_quick_replies', 'qr');
    if (urlPath === 'crm_opt_outs') return crud('crm_opt_outs', 'optout');

    // Envio controlado (validação estrita de Opt-out + Janela de 24h no modo teste!)
    if (urlPath === 'rpc/send_whatsapp_sandbox' && method === 'POST') {
      const convs = ensureArr('crm_conversations');
      const conv = convs.find(c => String(c.id) === String(body.conversation_id));
      if (!conv) throw Error('Conversa não encontrada.');

      const optOuts = ensureArr('crm_opt_outs');
      const hasOptOut = conv.opt_out_blocked || optOuts.some(o => o.phone_normalized === conv.external_contact_id && !o.revoked_at);
      if (hasOptOut) {
        const err = new Error('Contato solicitou opt-out. Novos envios estão bloqueados conforme LGPD e política da Meta.');
        err.code = 'OPT_OUT_BLOCKED';
        throw err;
      }

      const mType = body.message_type || 'text';
      const win = getWindow24hState(conv);
      if (!win.open && mType !== 'template') {
        const err = new Error('Janela de atendimento de 24 horas expirada. Utilize um modelo (template) aprovado pela Meta.');
        err.code = 'WINDOW_24H_EXPIRED';
        throw err;
      }

      const nowIso = new Date().toISOString();
      const msg = {
        id: 'msg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        conversation_id: conv.id,
        customer_id: conv.customer_id,
        external_message_id: 'wamid.sandbox.' + Date.now() + '.' + Math.random().toString(36).slice(2, 5),
        direction: 'outbound',
        sender_type: body.sender_type || 'agent',
        sender_user_id: uid,
        sender_label: userEmail,
        message_type: mType,
        body_text: body.body_text || `[${mType}]`,
        template_name: body.template_name || null,
        template_language: body.template_language || 'pt_BR',
        media_attachment_id: body.media_attachment_id || null,
        location_lat: body.location_lat ?? null,
        location_lng: body.location_lng ?? null,
        location_name: body.location_name || null,
        delivery_status: 'delivered',
        sent_at: nowIso,
        delivered_at: nowIso,
        created_at: nowIso
      };
      ensureArr('crm_messages').push(msg);

      conv.last_message_at = nowIso;
      conv.last_message_preview = String(msg.body_text).slice(0, 140);
      conv.unread_count = 0;
      if (!conv.assigned_to) { conv.assigned_to = uid; conv.assigned_label = userEmail; }

      const cust = (store.customers || []).find(c => String(c.id) === String(conv.customer_id));
      if (cust) {
        if (!cust.first_response_at) cust.first_response_at = nowIso;
        cust.last_interaction_at = nowIso;
      }

      // Auditoria sem gravar conteúdo da mensagem
      ensureArr('crm_audit_logs').unshift({
        id: 'crmaud-' + Date.now(),
        organization_id: orgId,
        actor_id: uid,
        actor_label: userEmail,
        action: 'whatsapp_message_sent',
        entity_type: 'crm_conversation',
        entity_id: conv.id,
        details: { message_type: mType, template_name: body.template_name || null },
        created_at: nowIso
      });
      saveAdminStore(store);
      return { ok: true, message: msg };
    }

    // Ingestão simulada de mensagem recebida via webhook WhatsApp Cloud API (idempotência + auto-lead + opt-out + 24h)
    if (urlPath === 'rpc/ingest_whatsapp_sandbox' && method === 'POST') {
      const msgs = ensureArr('crm_messages');
      if (body.external_message_id && msgs.some(m => m.external_message_id === body.external_message_id)) {
        return { status: 'duplicate', idempotent: true };
      }

      const CRM = window.__CALCULAR_CRM__;
      const phoneNorm = CRM ? CRM.normalizePhone(body.from_phone) : String(body.from_phone || '').replace(/\D/g, '');
      if (!phoneNorm) throw Error('Telefone inválido.');

      const nowIso = new Date().toISOString();
      const bodyText = String(body.body_text || '').trim();
      const isOptOut = OPT_OUT_WORDS.has(bodyText.toUpperCase());

      // Localizar ou criar lead em customers (sem duplicar)
      const custs = ensureArr('customers');
      let cust = custs.find(c => c.organization_id === orgId && (c.phone_normalized === phoneNorm || (CRM && CRM.normalizePhone(c.phone) === phoneNorm)));
      let leadCreated = false;
      if (!cust) {
        leadCreated = true;
        const defFunnel = (store.crm_funnels || []).find(f => f.is_default && !f.archived_at) || (store.crm_funnels || [])[0];
        const firstStage = (store.crm_funnel_stages || []).filter(s => s.funnel_id === defFunnel?.id && !s.archived_at).sort((a, b) => a.position - b.position)[0];
        cust = {
          id: 'cust-wa-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          name: body.contact_name || `Contato WhatsApp ${phoneNorm.slice(-4)}`,
          phone: body.from_phone,
          phone_normalized: phoneNorm,
          email: null,
          source: 'WhatsApp',
          source_channel: 'whatsapp',
          funnel_id: defFunnel?.id || null,
          stage_id: firstStage?.id || null,
          stage_entered_at: nowIso,
          assigned_to: uid,
          owner_label: userEmail,
          campaign_name: body.referral_headline || null,
          meta_ad_id: body.referral_ad_id || null,
          estimated_value: 0,
          lead_status: 'open',
          tags: body.referral_ad_id ? ['CTWA', 'WhatsApp'] : ['WhatsApp'],
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: nowIso,
          opt_in_whatsapp: !isOptOut,
          opt_out_at: isOptOut ? nowIso : null,
          last_interaction_at: nowIso,
          created_by: uid,
          created_at: nowIso
        };
        custs.unshift(cust);
      } else if (isOptOut) {
        cust.opt_in_whatsapp = false;
        cust.opt_out_at = nowIso;
      }

      const convs = ensureArr('crm_conversations');
      let conv = convs.find(c => c.organization_id === orgId && c.channel === 'whatsapp' && c.external_contact_id === phoneNorm);
      const winExp = new Date(Date.now() + 24 * 3600000).toISOString();
      if (!conv) {
        conv = {
          id: 'conv-wa-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          channel: 'whatsapp',
          whatsapp_number_id: 'wanum-teste-1',
          customer_id: cust.id,
          external_contact_id: phoneNorm,
          contact_name: body.contact_name || cust.name,
          assigned_to: cust.assigned_to || uid,
          assigned_label: cust.owner_label || userEmail,
          status: 'open',
          unread_count: 1,
          last_message_at: nowIso,
          last_message_preview: bodyText.slice(0, 140),
          last_inbound_at: nowIso,
          window_24h_expires_at: winExp,
          referral_ad_id: body.referral_ad_id || null,
          referral_headline: body.referral_headline || null,
          opt_out_blocked: isOptOut,
          created_at: nowIso
        };
        convs.unshift(conv);
      } else {
        conv.status = conv.status === 'resolved' ? 'open' : conv.status;
        conv.unread_count = Number(conv.unread_count || 0) + 1;
        conv.last_message_at = nowIso;
        conv.last_message_preview = bodyText.slice(0, 140);
        conv.last_inbound_at = nowIso;
        conv.window_24h_expires_at = winExp;
        if (isOptOut) conv.opt_out_blocked = true;
      }

      const msg = {
        id: 'msg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        conversation_id: conv.id,
        customer_id: cust.id,
        external_message_id: body.external_message_id || ('wamid.in.' + Date.now()),
        direction: 'inbound',
        sender_type: 'contact',
        sender_label: conv.contact_name,
        message_type: body.message_type || 'text',
        body_text: bodyText,
        delivery_status: 'delivered',
        sent_at: nowIso,
        created_at: nowIso
      };
      msgs.push(msg);

      if (isOptOut) {
        const opts = ensureArr('crm_opt_outs');
        if (!opts.some(o => o.phone_normalized === phoneNorm && !o.revoked_at)) {
          opts.unshift({
            id: 'optout-' + Date.now(),
            organization_id: orgId,
            phone_normalized: phoneNorm,
            customer_id: cust.id,
            channel: 'whatsapp',
            reason: 'Solicitação automática do contato',
            keyword_detected: bodyText.toUpperCase(),
            opted_out_at: nowIso,
            revoked_at: null
          });
        }
      }

      saveAdminStore(store);
      return { status: 'processed', conversation_id: conv.id, customer_id: cust.id, lead_created: leadCreated, opt_out: isOptOut };
    }

    // Ingestão simulada de Instagram Direct (idempotência + auto-lead + janela 24h)
    if (urlPath === 'rpc/ingest_instagram_sandbox' && method === 'POST') {
      const msgs = ensureArr('crm_messages');
      if (body.external_message_id && msgs.some(m => m.external_message_id === body.external_message_id)) {
        return { status: 'duplicate', idempotent: true };
      }
      const igsid = String(body.ig_sender_id || '').trim();
      if (!igsid) throw Error('IGSID obrigatório.');
      const nowIso = new Date().toISOString();
      const bodyText = String(body.body_text || '').trim();
      const convs = ensureArr('crm_conversations');
      let conv = convs.find(c => c.organization_id === orgId && c.channel === 'instagram' && c.external_contact_id === igsid);
      let custId = conv?.customer_id || null;
      let leadCreated = false;

      if (!custId) {
        leadCreated = true;
        const defFunnel = (store.crm_funnels || []).find(f => f.is_default && !f.archived_at) || (store.crm_funnels || [])[0];
        const firstStage = (store.crm_funnel_stages || []).filter(s => s.funnel_id === defFunnel?.id && !s.archived_at).sort((a, b) => a.position - b.position)[0];
        const cust = {
          id: 'cust-ig-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          name: body.sender_username || `Instagram ${igsid.slice(-6)}`,
          phone: null,
          email: null,
          source: 'Instagram',
          source_channel: 'instagram',
          funnel_id: defFunnel?.id || null,
          stage_id: firstStage?.id || null,
          stage_entered_at: nowIso,
          assigned_to: uid,
          owner_label: userEmail,
          campaign_name: body.referral_headline || null,
          meta_ad_id: body.referral_ad_id || null,
          estimated_value: 0,
          lead_status: 'open',
          tags: ['Instagram'],
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: nowIso,
          sla_due_at: new Date(Date.now() + 15 * 60000).toISOString(),
          last_interaction_at: nowIso,
          created_by: uid,
          created_at: nowIso
        };
        ensureArr('customers').unshift(cust);
        custId = cust.id;
      }

      const winExp = new Date(Date.now() + 24 * 3600000).toISOString();
      if (!conv) {
        conv = {
          id: 'conv-ig-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          channel: 'instagram',
          customer_id: custId,
          external_contact_id: igsid,
          contact_name: body.sender_username || `Instagram ${igsid.slice(-6)}`,
          assigned_to: uid,
          assigned_label: userEmail,
          status: 'open',
          unread_count: 1,
          last_message_at: nowIso,
          last_message_preview: bodyText.slice(0, 140),
          last_inbound_at: nowIso,
          window_24h_expires_at: winExp,
          referral_ad_id: body.referral_ad_id || null,
          referral_headline: body.referral_headline || null,
          opt_out_blocked: false,
          created_at: nowIso
        };
        convs.unshift(conv);
      } else {
        conv.unread_count = Number(conv.unread_count || 0) + 1;
        conv.last_message_at = nowIso;
        conv.last_message_preview = bodyText.slice(0, 140);
        conv.last_inbound_at = nowIso;
        conv.window_24h_expires_at = winExp;
      }

      msgs.push({
        id: 'msg-ig-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        conversation_id: conv.id,
        customer_id: custId,
        external_message_id: body.external_message_id || ('mid.ig.' + Date.now()),
        direction: 'inbound',
        sender_type: 'contact',
        sender_label: conv.contact_name,
        message_type: 'text',
        body_text: bodyText,
        delivery_status: 'delivered',
        sent_at: nowIso,
        created_at: nowIso
      });
      saveAdminStore(store);
      return { status: 'processed', conversation_id: conv.id, customer_id: custId, lead_created: leadCreated };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 3. ESTADO E INTERFACE DA CAIXA DE ENTRADA (3 COLUNAS + MOBILE EMPILHADO)
  // --------------------------------------------------------------------------
  const ui = {
    mounted: false,
    selectedConvId: null,
    filter: 'all', // all | mine | open | waiting | resolved | unread
    search: '',
    mobilePane: 'list' // list | chat | lead
  };

  function injectInboxStyles() {
    if (document.getElementById('crmInboxStyles')) return;
    const st = document.createElement('style');
    st.id = 'crmInboxStyles';
    st.textContent = `
      .inb-shell{display:grid;grid-template-columns:300px 1fr 290px;gap:12px;height:calc(100vh - 190px);min-height:540px}
      .inb-col{background:#fff;border:1px solid #e2e8ef;border-radius:14px;display:flex;flex-direction:column;overflow:hidden;min-width:0}
      .inb-head{padding:11px 12px;border-bottom:1px solid #e2e8ef;background:#f8fafc}
      .inb-list{flex:1;overflow-y:auto}
      .inb-item{padding:11px 12px;border-bottom:1px solid #f1f5f9;cursor:pointer;transition:background .12s}
      .inb-item:hover{background:#f8fafc}
      .inb-item.active{background:#eff6ff;border-left:4px solid #1468d4}
      .inb-msgs{flex:1;overflow-y:auto;padding:14px;background:#f1f5f9;display:flex;flex-direction:column;gap:8px}
      .inb-bubble{max-width:78%;padding:9px 12px;border-radius:12px;font-size:13px;line-height:1.45;word-break:break-word;box-shadow:0 1px 2px rgba(15,23,42,.06)}
      .inb-bubble.in{align-self:flex-start;background:#fff;border:1px solid #e2e8ef;border-bottom-left-radius:3px}
      .inb-bubble.out{align-self:flex-end;background:#dcfce7;border:1px solid #bbf7d0;border-bottom-right-radius:3px}
      .inb-bubble.tpl{background:#eff6ff;border-color:#bfdbfe}
      .inb-bmeta{font-size:10.5px;color:#64748b;margin-top:4px;display:flex;justify-content:space-between;gap:8px}
      .inb-winbar{padding:8px 12px;font-size:12px;font-weight:700;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
      .inb-winbar.ok{background:#ecfdf5;color:#065f46;border-bottom:1px solid #a7f3d0}
      .inb-winbar.expired{background:#fef2f2;color:#991b1b;border-bottom:1px solid #fecaca}
      .inb-comp{padding:10px;border-top:1px solid #e2e8ef;background:#fff}
      .inb-tools{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
      .inb-inputrow{display:flex;gap:8px;align-items:center}
      .inb-inputrow input{flex:1;height:40px;border:1px solid #d8e0e8;border-radius:10px;padding:0 12px;font:inherit;font-size:13px}
      .inb-mob-nav{display:none;gap:6px;margin-bottom:8px}
      @media (max-width: 1024px){
        .inb-shell{grid-template-columns:1fr;height:auto;min-height:520px}
        .inb-mob-nav{display:flex}
        .inb-col.mob-hide{display:none}
        .inb-msgs{min-height:320px;max-height:54vh}
      }
    `;
    document.head.appendChild(st);
  }

  function ensureMounted() {
    const view = document.getElementById('crmInboxView');
    if (!view || ui.mounted) return;
    ui.mounted = true;
    injectInboxStyles();

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Atendimento Oficial · WhatsApp Cloud API & Instagram Direct</div>
          <h1>Conversas (Caixa de Entrada Unificada)</h1>
          <p>Espelhamento oficial das conversas de WhatsApp e Instagram Direct vinculadas aos leads do CRM, com controle de janela de 24h, modelos aprovados e opt-out LGPD.</p>
        </div>
        <div class="actions">
          <button type="button" class="btn small" id="btnInbSimInbound">🧪 Simular Msg WhatsApp</button>
          <button type="button" class="btn small" id="btnInbSimIg">📸 Simular Direct Instagram</button>
          <button type="button" class="btn small" id="btnInbManageTpl">📋 Modelos Aprovados</button>
        </div>
      </div>

      <div class="inb-mob-nav">
        <button type="button" class="btn small" data-inb-mob="list">💬 Conversas</button>
        <button type="button" class="btn small" data-inb-mob="chat">✉ Chat</button>
        <button type="button" class="btn small" data-inb-mob="lead">👤 Lead & Funil</button>
      </div>

      <div class="inb-shell">
        <div class="inb-col" id="inbColList">
          <div class="inb-head">
            <input id="inbSearch" placeholder="Buscar conversa ou telefone..." style="width:100%;height:36px;border:1px solid #d8e0e8;border-radius:8px;padding:0 10px;margin-bottom:8px;font:inherit;font-size:12.5px">
            <div style="display:flex;gap:4px;flex-wrap:wrap" id="inbFilterBtns">
              <button type="button" class="btn small" data-inb-flt="all">Todas</button>
              <button type="button" class="btn small" data-inb-flt="mine">Minhas</button>
              <button type="button" class="btn small" data-inb-flt="unread">Não lidas</button>
              <button type="button" class="btn small" data-inb-flt="open">Abertas</button>
              <button type="button" class="btn small" data-inb-flt="whatsapp">WhatsApp</button>
              <button type="button" class="btn small" data-inb-flt="instagram">Instagram</button>
              <button type="button" class="btn small" data-inb-flt="resolved">Resolvidas</button>
            </div>
          </div>
          <div class="inb-list" id="inbConvList"></div>
        </div>

        <div class="inb-col" id="inbColChat">
          <div class="inb-head" id="inbChatHeader"><span class="mini">Selecione uma conversa</span></div>
          <div id="inbWindowBanner"></div>
          <div class="inb-msgs" id="inbMessagesBox"></div>
          <div class="inb-comp" id="inbComposer">
            <div class="inb-tools">
              <button type="button" class="btn small" id="btnInbQuickReply">⚡ Respostas rápidas</button>
              <button type="button" class="btn small" id="btnInbSendTemplate">📋 Modelo aprovado</button>
              <label class="btn small" style="margin:0;cursor:pointer">📎 Mídia (25MB)<input type="file" id="inbMediaFile" style="display:none" accept="image/jpeg,image/png,image/webp,audio/*,video/mp4,.pdf,.docx,.xlsx"></label>
              <button type="button" class="btn small" id="btnInbSendDevMedia">🖼️ Mídia do Empreend.</button>
              <button type="button" class="btn small" id="btnInbSendSim">▦ Enviar Simulação</button>
              <button type="button" class="btn small" id="btnInbSendLoc">📍 Localização</button>
            </div>
            <div class="inb-inputrow">
              <input id="inbMsgInput" placeholder="Digite sua mensagem ou / para resposta rápida...">
              <button type="button" class="btn primary" id="btnInbSend">Enviar</button>
            </div>
          </div>
        </div>

        <div class="inb-col" id="inbColLead">
          <div class="inb-head"><strong>👤 Lead & Funil Vinculado</strong></div>
          <div style="padding:12px;overflow-y:auto;flex:1" id="inbLeadPanel"><div class="empty">Selecione uma conversa para ver o lead.</div></div>
        </div>
      </div>
    `;

    view.querySelectorAll('[data-inb-mob]').forEach(b => b.onclick = () => { ui.mobilePane = b.dataset.inbMob; paint(); });
    view.querySelectorAll('[data-inb-flt]').forEach(b => b.onclick = () => { ui.filter = b.dataset.inbFlt; paint(); });
    document.getElementById('inbSearch').oninput = (e) => { ui.search = e.target.value; paint(); };
    document.getElementById('btnInbSend').onclick = () => handleSendText();
    document.getElementById('inbMsgInput').onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSendText(); }
    };
    document.getElementById('btnInbQuickReply').onclick = () => openQuickReplyPicker();
    document.getElementById('btnInbSendTemplate').onclick = () => openSendTemplateModal();
    document.getElementById('btnInbManageTpl').onclick = () => openSendTemplateModal();
    document.getElementById('inbMediaFile').onchange = (e) => { handleSendMediaFile(e.target.files?.[0]); e.target.value = ''; };
    document.getElementById('btnInbSendDevMedia').onclick = () => openDevMediaPicker();
    document.getElementById('btnInbSendSim').onclick = () => window.__CALCULAR_CRM_PHASE5__?.openSendSimulationInChatModal(ui.selectedConvId, dispatchMessage);
    document.getElementById('btnInbSendLoc').onclick = () => openLocationModal();
    document.getElementById('btnInbSimInbound').onclick = () => openSimulateInboundModal();
    document.getElementById('btnInbSimIg').onclick = () => openSimulateIgModal();

    // Sincronização em tempo real entre múltiplas abas/atendentes no modo teste local
    window.addEventListener('storage', (ev) => {
      if (ev.key === 'calcular_admin_store_v1') window.__CALCULAR_APP_BRIDGE__?.refreshView();
    });
  }

  function updateUnreadBadge(convs) {
    const badge = document.getElementById('crmUnreadBadge');
    if (!badge) return;
    const total = (convs || []).reduce((acc, c) => acc + Number(c.unread_count || 0), 0);
    badge.textContent = String(total);
    badge.classList.toggle('hidden', total <= 0);
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    ensureMounted();
    const ctx = B.getContext();
    const { esc, currency } = B;
    const convs = [...(ctx.crmConversations || [])].sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
    updateUnreadBadge(convs);

    // Filtros
    const q = ui.search.trim().toLowerCase();
    const filtered = convs.filter(c => {
      if (ui.filter === 'mine' && String(c.assigned_to || '') !== String(ctx.user?.id)) return false;
      if (ui.filter === 'unread' && !(Number(c.unread_count) > 0)) return false;
      if (['open', 'waiting', 'resolved'].includes(ui.filter) && c.status !== ui.filter) return false;
      if (['whatsapp', 'instagram'].includes(ui.filter) && c.channel !== ui.filter) return false;
      if (q && !`${c.contact_name || ''} ${c.external_contact_id || ''} ${c.last_message_preview || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!ui.selectedConvId && filtered.length) ui.selectedConvId = filtered[0].id;
    const activeConv = convs.find(c => String(c.id) === String(ui.selectedConvId)) || filtered[0] || null;
    if (activeConv) ui.selectedConvId = activeConv.id;

    // Mobile pane toggle
    document.getElementById('inbColList').classList.toggle('mob-hide', ui.mobilePane !== 'list');
    document.getElementById('inbColChat').classList.toggle('mob-hide', ui.mobilePane !== 'chat');
    document.getElementById('inbColLead').classList.toggle('mob-hide', ui.mobilePane !== 'lead');

    document.querySelectorAll('[data-inb-flt]').forEach(b => {
      b.classList.toggle('primary', b.dataset.inbFlt === ui.filter);
    });

    // 1. Lista de Conversas
    document.getElementById('inbConvList').innerHTML = filtered.length ? filtered.map(c => {
      const win = getWindow24hState(c);
      const active = activeConv && String(c.id) === String(activeConv.id);
      return `
        <div class="inb-item ${active ? 'active' : ''}" data-inb-select="${esc(c.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <strong style="font-size:13px">${esc(c.contact_name || c.external_contact_id)}</strong>
            ${Number(c.unread_count) > 0 ? `<span class="crm-pill danger">${c.unread_count}</span>` : `<span class="mini">${c.last_message_at ? new Date(c.last_message_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : ''}</span>`}
          </div>
          <div class="mini" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:3px 0">${esc(c.last_message_preview || 'Sem mensagens')}</div>
          <div style="display:flex;gap:4px;flex-wrap:wrap">
            <span class="crm-pill ${c.channel === 'instagram' ? '' : 'ok'}" style="font-size:10px">${c.channel === 'instagram' ? 'Instagram' : 'WhatsApp'}</span>
            <span class="crm-pill ${win.open ? 'ok' : 'danger'}" style="font-size:10px">${win.open ? '24h aberta' : '24h expirada'}</span>
            ${c.opt_out_blocked ? '<span class="crm-pill danger" style="font-size:10px">Opt-out</span>' : ''}
          </div>
        </div>
      `;
    }).join('') : '<div class="empty" style="padding:20px">Nenhuma conversa encontrada.</div>';

    document.querySelectorAll('[data-inb-select]').forEach(el => el.onclick = async () => {
      ui.selectedConvId = el.dataset.inbSelect;
      ui.mobilePane = 'chat';
      const sel = convs.find(x => String(x.id) === String(ui.selectedConvId));
      if (sel && Number(sel.unread_count) > 0) {
        await B.rest(`crm_conversations?id=eq.${encodeURIComponent(sel.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ unread_count: 0 })
        });
        await B.refreshView();
      } else {
        paint();
      }
    });

    if (!activeConv) {
      document.getElementById('inbChatHeader').innerHTML = '<span class="mini">Nenhuma conversa selecionada</span>';
      document.getElementById('inbWindowBanner').innerHTML = '';
      document.getElementById('inbMessagesBox').innerHTML = '<div class="empty">Selecione uma conversa à esquerda ou simule uma mensagem recebida.</div>';
      document.getElementById('inbLeadPanel').innerHTML = '<div class="empty">Sem lead selecionado.</div>';
      return;
    }

    // 2. Cabeçalho do Chat + Janela de 24h + Mensagens
    const members = ctx.members || [];
    document.getElementById('inbChatHeader').innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div>
          <strong style="font-size:14px">${esc(activeConv.contact_name || activeConv.external_contact_id)}</strong>
          <div class="mini">📞 +${esc(activeConv.external_contact_id)} · Responsável: <b>${esc(activeConv.assigned_label || 'Fila')}</b></div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <select id="inbStatusSel" style="height:32px;border:1px solid #d8e0e8;border-radius:8px;padding:0 8px;font-size:12px">
            ${Object.entries(STATUS_LABELS).map(([k, v]) => `<option value="${k}" ${activeConv.status === k ? 'selected' : ''}>${v}</option>`).join('')}
          </select>
          <select id="inbAssignSel" style="height:32px;border:1px solid #d8e0e8;border-radius:8px;padding:0 8px;font-size:12px">
            <option value="">Transferir para...</option>
            ${members.map(m => `<option value="${esc(m.user_id)}" ${String(m.user_id) === String(activeConv.assigned_to) ? 'selected' : ''}>${esc(m.email || m.user_id)}</option>`).join('')}
          </select>
        </div>
      </div>
    `;

    document.getElementById('inbStatusSel').onchange = async (e) => {
      await B.rest(`crm_conversations?id=eq.${encodeURIComponent(activeConv.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: e.target.value })
      });
      await B.refreshView();
      B.toast(`Conversa marcada como "${STATUS_LABELS[e.target.value]}".`);
    };
    document.getElementById('inbAssignSel').onchange = async (e) => {
      const uid = e.target.value;
      if (!uid) return;
      const m = members.find(x => String(x.user_id) === String(uid));
      await B.rest(`crm_conversations?id=eq.${encodeURIComponent(activeConv.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ assigned_to: uid, assigned_label: m?.email || uid })
      });
      await B.refreshView();
      B.toast(`Conversa transferida para ${m?.email || uid}.`);
    };

    const win = getWindow24hState(activeConv);
    const optOut = Boolean(activeConv.opt_out_blocked) || (ctx.crmOptOuts || []).some(o => o.phone_normalized === activeConv.external_contact_id && !o.revoked_at);

    const bannerEl = document.getElementById('inbWindowBanner');
    const inp = document.getElementById('inbMsgInput');
    const btnSend = document.getElementById('btnInbSend');
    const btnTpl = document.getElementById('btnInbSendTemplate');

    if (optOut) {
      bannerEl.innerHTML = `<div class="inb-winbar expired"><span>🚫 Contato solicitou Opt-out (LGPD). Todos os envios ativos estão bloqueados.</span></div>`;
      inp.disabled = true;
      inp.placeholder = 'Envios bloqueados: contato solicitou opt-out.';
      btnSend.disabled = true;
      btnTpl.disabled = true;
    } else if (!win.open) {
      bannerEl.innerHTML = `<div class="inb-winbar expired"><span>🔴 ${esc(win.label)} — Texto livre bloqueado pela Meta. Envie um modelo aprovado.</span><button type="button" class="btn small primary" id="btnBannerTpl">📋 Enviar Modelo Aprovado</button></div>`;
      inp.disabled = true;
      inp.placeholder = 'Janela de 24h expirada — use um Modelo Aprovado acima.';
      btnSend.disabled = true;
      btnTpl.disabled = false;
      const bBanner = document.getElementById('btnBannerTpl');
      if (bBanner) bBanner.onclick = () => openSendTemplateModal();
    } else {
      bannerEl.innerHTML = `<div class="inb-winbar ok"><span>🟢 ${esc(win.label)} · Texto livre, mídias e localização liberados</span>${activeConv.referral_headline ? `<span class="mini">📣 Anúncio: ${esc(activeConv.referral_headline)}</span>` : ''}</div>`;
      inp.disabled = false;
      inp.placeholder = 'Digite sua mensagem ou / para resposta rápida...';
      btnSend.disabled = false;
      btnTpl.disabled = false;
    }

    const msgs = (ctx.crmMessages || []).filter(m => String(m.conversation_id) === String(activeConv.id)).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const msgBox = document.getElementById('inbMessagesBox');
    msgBox.innerHTML = msgs.length ? msgs.map(m => {
      const isOut = m.direction === 'outbound';
      const isTpl = m.message_type === 'template';
      return `
        <div class="inb-bubble ${isOut ? 'out' : 'in'} ${isTpl ? 'tpl' : ''}">
          ${isTpl ? `<div class="mini" style="font-weight:700;color:#1d4ed8;margin-bottom:3px">📋 Modelo aprovado: ${esc(m.template_name || '')}</div>` : ''}
          ${m.message_type === 'location' ? `<div>📍 <b>${esc(m.location_name || 'Localização')}</b><br><span class="mini">${m.location_lat}, ${m.location_lng}</span></div>` : `<div>${esc(m.body_text || `[${m.message_type}]`).replace(/\n/g, '<br>')}</div>`}
          <div class="inb-bmeta">
            <span>${esc(SENDER_LABELS[m.sender_type] || m.sender_type)} · ${esc(m.sender_label || '')}</span>
            <span>${new Date(m.sent_at || m.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} ${isOut ? renderDeliveryTick(m.delivery_status) : ''}</span>
          </div>
        </div>
      `;
    }).join('') : '<div class="empty">Nenhuma mensagem nesta conversa ainda.</div>';
    msgBox.scrollTop = msgBox.scrollHeight;

    // 3. Painel Direito: Dados & Funil do Lead Vinculado
    const lead = (ctx.customers || []).find(c => String(c.id) === String(activeConv.customer_id));
    const stages = (ctx.crmStages || []).filter(s => !s.archived_at && (!lead?.funnel_id || String(s.funnel_id) === String(lead.funnel_id))).sort((a, b) => a.position - b.position);
    const dev = (ctx.deals || []).find(d => String(d.id) === String(lead?.development_id));
    const leadTasks = (ctx.crmActivities || []).filter(a => String(a.customer_id) === String(lead?.id) && a.status === 'pending').slice(0, 4);

    document.getElementById('inbLeadPanel').innerHTML = lead ? `
      <div style="margin-bottom:10px">
        <strong style="font-size:15px">${esc(lead.name)}</strong>
        <div class="mini">${esc(lead.phone || '—')} · ${esc(lead.email || '—')}</div>
      </div>
      <div class="field" style="margin-bottom:10px">
        <label>Etapa no Funil</label>
        <select id="inbLeadStageSel" style="width:100%;height:36px;border:1px solid #d8e0e8;border-radius:8px;padding:0 8px">
          ${stages.map(s => `<option value="${esc(s.id)}" ${String(s.id) === String(lead.stage_id) ? 'selected' : ''}>${s.position}. ${esc(s.name)}</option>`).join('')}
        </select>
      </div>
      <div class="mini" style="background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:9px;line-height:1.6;margin-bottom:10px">
        <b>Origem:</b> ${esc(lead.source || lead.source_channel || 'WhatsApp')}<br>
        ${lead.campaign_name ? `<b>Campanha:</b> ${esc(lead.campaign_name)}<br>` : ''}
        <b>Empreendimento:</b> ${esc(dev?.name || 'Não definido')}<br>
        <b>Valor estimado:</b> ${currency(lead.estimated_value || 0)}<br>
        <b>Opt-in WhatsApp:</b> ${optOut ? '<span style="color:#dc2626">Bloqueado (Opt-out)</span>' : 'Autorizado'}
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
        <button type="button" class="btn small primary" id="btnInbOpenLead360">🎯 Ficha 360°</button>
        <button type="button" class="btn small" id="btnInbScheduleVisit">📅 Agendar visita</button>
        ${!optOut ? `<button type="button" class="btn small danger" id="btnInbMarkOptOut">🚫 Opt-out</button>` : ''}
      </div>
      <h4 style="margin:8px 0 6px;font-size:12px;text-transform:uppercase;color:#64748b">Próximas Tarefas (${leadTasks.length})</h4>
      ${leadTasks.length ? leadTasks.map(t => `<div class="crm-tl-item" style="margin-bottom:6px;font-size:11.5px"><b>${esc(t.title)}</b><small>${t.due_at ? new Date(t.due_at).toLocaleString('pt-BR') : 'Sem prazo'}</small></div>`).join('') : '<div class="mini">Sem tarefas pendentes.</div>'}
    ` : '<div class="empty">Lead não encontrado.</div>';

    const stSel = document.getElementById('inbLeadStageSel');
    if (stSel && lead) stSel.onchange = () => window.__CALCULAR_CRM__?.requestMoveLeadToStage(lead.id, stSel.value);
    const btn360 = document.getElementById('btnInbOpenLead360');
    if (btn360 && lead) btn360.onclick = () => window.__CALCULAR_CRM__?.openLeadDetailModal(lead.id);
    const btnInbVisit = document.getElementById('btnInbScheduleVisit');
    if (btnInbVisit && lead) btnInbVisit.onclick = () => window.__CALCULAR_GOOGLE_CALENDAR__?.openScheduleVisitModal?.(lead.id);
    const btnOpt = document.getElementById('btnInbMarkOptOut');
    if (btnOpt && lead) btnOpt.onclick = async () => {
      if (!confirm('Registrar opt-out para este contato? Ele deixará de receber mensagens ativas do sistema.')) return;
      await B.rest(`crm_conversations?id=eq.${encodeURIComponent(activeConv.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ opt_out_blocked: true })
      });
      await B.rest('crm_opt_outs?select=*', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ organization_id: ctx.org.id, phone_normalized: activeConv.external_contact_id, customer_id: lead.id, channel: 'whatsapp', reason: 'Registrado pelo atendente' })
      });
      await B.refreshView();
      B.toast('Opt-out registrado. Novos envios bloqueados.');
    };
  }

  // --------------------------------------------------------------------------
  // 4. ENVIO DE MENSAGENS, TEMPLATES, RESPOSTAS RÁPIDAS, MÍDIAS E SIMULADOR
  // --------------------------------------------------------------------------
  async function dispatchMessage(payload) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!ui.selectedConvId) return;
    try {
    if (!B.isAdminSession()) {
      const conv = (ctx.crmConversations || []).find(c => String(c.id) === String(ui.selectedConvId));
      const fn = conv?.channel === 'instagram' ? 'instagram-direct-gateway' : 'whatsapp-cloud-gateway';
      await B.callEdgeFunction(fn, {
        action: 'send_message',
        organization_id: ctx.org.id,
        conversation_id: ui.selectedConvId,
        ...payload
      });
    } else {
        await B.rest('rpc/send_whatsapp_sandbox', {
          method: 'POST',
          body: JSON.stringify({ conversation_id: ui.selectedConvId, ...payload })
        });
      }
      await B.refreshView();
    } catch (e) {
      B.toast(e.message);
      throw e;
    }
  }

  async function handleSendText() {
    const inp = document.getElementById('inbMsgInput');
    const txt = inp?.value.trim() || '';
    if (!txt) return;
    // Se digitou atalho de resposta rápida (ex.: /tabela), expandir automaticamente
    if (txt.startsWith('/')) {
      const ctx = window.__CALCULAR_APP_BRIDGE__.getContext();
      const qr = (ctx.crmQuickReplies || []).find(x => x.shortcut.toLowerCase() === txt.toLowerCase());
      if (qr) { inp.value = qr.body_text; return; }
    }
    inp.value = '';
    await dispatchMessage({ message_type: 'text', body_text: txt });
  }

  function openQuickReplyPicker() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const qrs = B.getContext().crmQuickReplies || [];
    B.openModal('⚡ Respostas Rápidas', 'Clique em um atalho para preencher a mensagem.', `
      <div style="display:flex;flex-direction:column;gap:8px">
        ${qrs.map(q => `<button type="button" class="btn" style="text-align:left;justify-content:flex-start" data-pick-qr="${B.esc(q.id)}"><b>${B.esc(q.shortcut)}</b> — ${B.esc(q.title)}<br><span class="mini">${B.esc(q.body_text)}</span></button>`).join('')}
      </div>
    `, async () => {});
    document.getElementById('modalConfirm').textContent = 'Fechar';
    setTimeout(() => {
      document.querySelectorAll('[data-pick-qr]').forEach(b => b.onclick = () => {
        const q = qrs.find(x => String(x.id) === String(b.dataset.pickQr));
        if (q && document.getElementById('inbMsgInput') && !document.getElementById('inbMsgInput').disabled) {
          document.getElementById('inbMsgInput').value = q.body_text;
        }
        document.getElementById('modalClose')?.click();
      });
    }, 30);
  }

  function openSendTemplateModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const tpls = (ctx.crmTemplates || []).filter(t => t.status === 'APPROVED');
    const conv = (ctx.crmConversations || []).find(c => String(c.id) === String(ui.selectedConvId));
    const lead = (ctx.customers || []).find(c => String(c.id) === String(conv?.customer_id));
    const dev = (ctx.deals || []).find(d => String(d.id) === String(lead?.development_id));

    B.openModal('📋 Enviar Modelo Aprovado pela Meta (Template)', 'Permitido mesmo fora da janela de 24 horas (respeitando opt-out).', `
      <div class="field"><label>Modelo aprovado *</label>
        <select id="tplSel">${tpls.map(t => `<option value="${B.esc(t.id)}">[${B.esc(t.category)}] ${B.esc(t.name)} (${B.esc(t.language)})</option>`).join('')}</select>
      </div>
      <div class="grid">
        <div class="field col4"><label>Variável {{1}} (Nome)</label><input id="tplV1" value="${B.esc((lead?.name || '').split(' ')[0] || 'Cliente')}"></div>
        <div class="field col4"><label>Variável {{2}} (Empreend.)</label><input id="tplV2" value="${B.esc(dev?.name || 'Residencial Jardim das Flores')}"></div>
        <div class="field col4"><label>Variável {{3}} (Data/Obs)</label><input id="tplV3" value="amanhã às 10h"></div>
      </div>
      <div class="message" id="tplPreview" style="margin-top:8px;font-size:12.5px"></div>
    `, async () => {
      const t = tpls.find(x => String(x.id) === String(document.getElementById('tplSel').value));
      if (!t) throw Error('Selecione um modelo aprovado.');
      const params = [document.getElementById('tplV1').value, document.getElementById('tplV2').value, document.getElementById('tplV3').value].slice(0, t.variables_count || 3);
      const rendered = fillTemplateBody(t.body_text, params);
      await dispatchMessage({
        message_type: 'template',
        template_name: t.name,
        template_language: t.language,
        template_params: params,
        body_text: rendered
      });
      B.toast(`Modelo "${t.name}" enviado!`);
    });

    const syncPrev = () => {
      const t = tpls.find(x => String(x.id) === String(document.getElementById('tplSel')?.value));
      const box = document.getElementById('tplPreview');
      if (t && box) {
        const params = [document.getElementById('tplV1')?.value, document.getElementById('tplV2')?.value, document.getElementById('tplV3')?.value];
        box.textContent = 'Prévia: ' + fillTemplateBody(t.body_text, params);
      }
    };
    setTimeout(() => {
      ['tplSel', 'tplV1', 'tplV2', 'tplV3'].forEach(id => { const el = document.getElementById(id); if (el) el.oninput = el.onchange = syncPrev; });
      syncPrev();
    }, 30);
  }

  async function handleSendMediaFile(file) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!file) return;
    const v = validateMediaFile(file);
    if (!v.ok) { B.toast(v.error); return; }
    await dispatchMessage({
      message_type: v.kind,
      body_text: `📎 [${v.kind.toUpperCase()}] ${file.name} (${(file.size / 1024).toFixed(1)} KB)`,
      filename: file.name
    });
    B.toast(`Mídia "${file.name}" enviada (bucket privado crm-chat-media).`);
  }

  function openDevMediaPicker() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const deals = ctx.deals || [];
    const media = ctx.devMedia || [];
    B.openModal('🖼️ Compartilhar Mídia do Empreendimento', 'Reaproveite fotos, folders e tabelas já cadastrados no módulo de Mídias.', `
      ${media.length ? media.map(m => `<button type="button" class="btn" style="width:100%;margin-bottom:6px;text-align:left;justify-content:flex-start" data-send-dm="${B.esc(m.id)}">🖼️ <b>${B.esc(m.title)}</b> (${B.esc(m.category)})</button>`).join('')
        : deals.map(d => `<button type="button" class="btn" style="width:100%;margin-bottom:6px;text-align:left;justify-content:flex-start" data-send-deal-card="${B.esc(d.id)}">🏢 Apresentação: <b>${B.esc(d.name)}</b> — ${B.esc(d.city || '')}/${B.esc(d.state || '')}</button>`).join('')}
    `, async () => {});
    document.getElementById('modalConfirm').textContent = 'Fechar';
    setTimeout(() => {
      document.querySelectorAll('[data-send-dm]').forEach(b => b.onclick = async () => {
        const m = media.find(x => String(x.id) === String(b.dataset.sendDm));
        document.getElementById('modalClose')?.click();
        if (m) await dispatchMessage({ message_type: 'document', body_text: `🖼️ Material enviado: ${m.title} (${m.category})` });
      });
      document.querySelectorAll('[data-send-deal-card]').forEach(b => b.onclick = async () => {
        const d = deals.find(x => String(x.id) === String(b.dataset.sendDealCard));
        document.getElementById('modalClose')?.click();
        if (d) await dispatchMessage({ message_type: 'text', body_text: `🏢 *${d.name}* (${d.city || ''}/${d.state || ''})\n${d.description || ''}\nValor de referência: ${B.currency(d.reference_value || 0)}` });
      });
    }, 30);
  }

  function openLocationModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    B.openModal('📍 Enviar Localização do Plantão', 'Envia pin oficial de localização via WhatsApp Cloud API.', `
      <div class="grid">
        <div class="field col12"><label>Nome do local *</label><input id="locName" value="Plantão de Vendas — Loteamento Bosque Real"></div>
        <div class="field col6"><label>Latitude</label><input id="locLat" value="-22.90556"></div>
        <div class="field col6"><label>Longitude</label><input id="locLng" value="-47.06083"></div>
      </div>
    `, async () => {
      await dispatchMessage({
        message_type: 'location',
        location_name: document.getElementById('locName').value.trim(),
        location_lat: Number(document.getElementById('locLat').value),
        location_lng: Number(document.getElementById('locLng').value),
        body_text: `📍 Localização: ${document.getElementById('locName').value.trim()}`
      });
      B.toast('Localização enviada!');
    });
  }

  function openSimulateInboundModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    B.openModal('🧪 Simular Mensagem Recebida (WhatsApp Cloud API)', 'Simule um cliente enviando mensagem (número novo cria lead automaticamente; enviar "PARAR" testa opt-out).', `
      <div class="grid">
        <div class="field col6"><label>Nome do Contato (Teste)</label><input id="simWaName" value="Juliana Novo Contato (Teste)"></div>
        <div class="field col6"><label>Telefone (DDI+DDD+Nº)</label><input id="simWaPhone" value="(11) 96666-7777"></div>
        <div class="field col12"><label>Mensagem recebida *</label><input id="simWaBody" value="Olá! Vi o anúncio no Instagram e quero saber o valor da entrada."></div>
        <div class="field col12"><label>Anúncio CTWA (opcional)</label><input id="simWaRef" value="Anúncio Clique WhatsApp — Lotes 300m²"></div>
      </div>
    `, async () => {
      const res = await B.rest('rpc/ingest_whatsapp_sandbox', {
        method: 'POST',
        body: JSON.stringify({
          external_message_id: 'wamid.sim.' + Date.now(),
          from_phone: document.getElementById('simWaPhone').value.trim(),
          contact_name: document.getElementById('simWaName').value.trim(),
          message_type: 'text',
          body_text: document.getElementById('simWaBody').value.trim(),
          referral_ad_id: document.getElementById('simWaRef').value.trim() ? 'ad_ctwa_sim' : null,
          referral_headline: document.getElementById('simWaRef').value.trim() || null
        })
      });
      if (res?.conversation_id) ui.selectedConvId = res.conversation_id;
      await B.refreshView();
      B.toast(res?.opt_out
        ? 'Opt-out automático detectado! Novos envios para este contato foram bloqueados.'
        : res?.lead_created
          ? 'Novo número recebido! Lead criado automaticamente na etapa "Novo lead" e janela de 24h aberta.'
          : 'Mensagem recebida e janela de 24h atualizada!');
    });
  }

  function openSimulateIgModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    B.openModal('📸 Simular Mensagem Recebida (Instagram Direct)', 'Simule um lead enviando Direct pelo Instagram ou clicando em um anúncio Click-to-Direct.', `
      <div class="grid">
        <div class="field col6"><label>Usuário Instagram (Teste)</label><input id="simIgUser" value="@ricardo.lotes.teste"></div>
        <div class="field col6"><label>IGSID (ID externo)</label><input id="simIgId" value="igsid_teste_551234"></div>
        <div class="field col12"><label>Mensagem Direct *</label><input id="simIgBody" value="Olá! Cliquei no Reels do loteamento e quero saber a entrada."></div>
        <div class="field col12"><label>Anúncio Click-to-Direct (opc.)</label><input id="simIgRef" value="Anúncio Reels Direct — Bosque Real"></div>
      </div>
    `, async () => {
      const res = await B.rest('rpc/ingest_instagram_sandbox', {
        method: 'POST',
        body: JSON.stringify({
          external_message_id: 'mid.ig.sim.' + Date.now(),
          ig_sender_id: document.getElementById('simIgId').value.trim(),
          sender_username: document.getElementById('simIgUser').value.trim(),
          body_text: document.getElementById('simIgBody').value.trim(),
          referral_ad_id: document.getElementById('simIgRef').value.trim() ? 'ad_ig_sim' : null,
          referral_headline: document.getElementById('simIgRef').value.trim() || null
        })
      });
      if (res?.conversation_id) ui.selectedConvId = res.conversation_id;
      await B.refreshView();
      B.toast(res?.lead_created ? 'Direct recebido! Lead criado automaticamente no funil com origem Instagram.' : 'Direct recebido e janela de 24h renovada!');
    });
  }

  function openConversationByLead(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const conv = (B.getContext().crmConversations || []).find(c => String(c.customer_id) === String(leadId));
    document.getElementById('modalClose')?.click();
    if (conv) {
      ui.selectedConvId = conv.id;
      ui.mobilePane = 'chat';
      document.querySelector('[data-view="crmInbox"]')?.click();
    } else {
      document.querySelector('[data-view="crmInbox"]')?.click();
      B.toast('Este lead ainda não possui conversa aberta no WhatsApp ou Instagram.');
    }
  }

  window.__CALCULAR_CRM_INBOX__ = {
    getWindow24hState,
    validateMediaFile,
    fillTemplateBody,
    getDefaultPhase3CrmStore,
    handleLocalRest,
    paint,
    openConversationByLead
  };
})();
