/* ============================================================================
 * CalcuLar CRM — Fase 1 (Funil Editável, Kanban/Lista, Deduplicação,
 * Importação em Lote, Histórico Imutável, Tarefas/Visitas, Tags e LGPD)
 * ============================================================================ */
(function () {
  'use strict';

  const SOURCE_LABELS = {
    meta_lead_ads: 'Meta Lead Ads',
    instagram: 'Instagram',
    whatsapp: 'WhatsApp',
    espelho_vendas: 'Espelho (Tenho Interesse)',
    formulario_publico: 'Formulário público',
    manual: 'Cadastro manual',
    importacao: 'Importação',
    indicacao: 'Indicação',
    outro: 'Outro'
  };

  const SOURCE_COLORS = {
    meta_lead_ads: '#1877f2',
    instagram: '#e1306c',
    whatsapp: '#16a34a',
    espelho_vendas: '#7c3aed',
    formulario_publico: '#0ea5e9',
    manual: '#475569',
    importacao: '#0f766e',
    indicacao: '#d97706',
    outro: '#64748b'
  };

  const LOST_REASONS = {
    preco: 'Preço fora do orçamento',
    financiamento: 'Financiamento / crédito recusado',
    desistencia: 'Desistência do cliente',
    comprou_outro: 'Comprou com concorrente',
    sem_retorno: 'Sem retorno após tentativas',
    outro: 'Outro motivo'
  };

  const ACTIVITY_ICONS = {
    task: '✅',
    call: '📞',
    message: '💬',
    visit: '📍',
    proposal: '📄',
    reservation: '⏳',
    note: '📝',
    stage_change: '⇄',
    system: '⚙️'
  };

  const DEFAULT_STAGES_SPEC = [
    { name: 'Novo lead', slug: 'novo_lead', position: 1, stage_type: 'normal', color: '#2563eb', stagnant_days: 2 },
    { name: 'Primeiro contato', slug: 'primeiro_contato', position: 2, stage_type: 'normal', color: '#0ea5e9', stagnant_days: 3 },
    { name: 'Qualificado', slug: 'qualificado', position: 3, stage_type: 'normal', color: '#06b6d4', stagnant_days: 5 },
    { name: 'Visita agendada', slug: 'visita_agendada', position: 4, stage_type: 'normal', color: '#8b5cf6', stagnant_days: 4 },
    { name: 'Visita realizada', slug: 'visita_realizada', position: 5, stage_type: 'normal', color: '#6366f1', stagnant_days: 5 },
    { name: 'Simulação / Proposta enviada', slug: 'simulacao_proposta', position: 6, stage_type: 'normal', color: '#d97706', stagnant_days: 7 },
    { name: 'Reserva solicitada', slug: 'reserva_solicitada', position: 7, stage_type: 'normal', color: '#ea580c', stagnant_days: 3 },
    { name: 'Negociação e documentação', slug: 'negociacao_documentacao', position: 8, stage_type: 'normal', color: '#0d9488', stagnant_days: 7 },
    { name: 'Contrato assinado (Ganho)', slug: 'ganho', position: 9, stage_type: 'won', color: '#16a34a', stagnant_days: 30 },
    { name: 'Perdido', slug: 'perdido', position: 10, stage_type: 'lost', color: '#dc2626', stagnant_days: 30 }
  ];

  // --------------------------------------------------------------------------
  // 1. UTILITÁRIOS PUROS (NORMALIZAÇÃO, DEDUPLICAÇÃO, PERMISSÕES)
  // --------------------------------------------------------------------------
  function normalizePhone(raw) {
    if (!raw) return null;
    let digits = String(raw).replace(/\D/g, '').replace(/^0+/, '');
    if (!digits) return null;
    if (digits.length === 10 || digits.length === 11) return '55' + digits;
    return digits;
  }

  function normalizeEmail(raw) {
    const s = String(raw || '').trim().toLowerCase();
    return s && s.includes('@') ? s : null;
  }

  function slugify(str) {
    return String(str || 'etapa')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
      .slice(0, 60) || ('etapa_' + Date.now());
  }

  function daysBetween(isoA, isoB) {
    if (!isoA) return 0;
    const tA = new Date(isoA).getTime();
    const tB = isoB ? new Date(isoB).getTime() : Date.now();
    if (!Number.isFinite(tA) || !Number.isFinite(tB)) return 0;
    return Math.max(0, Math.floor((tB - tA) / 86400000));
  }

  function fmtDateTimeBr(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function getMyRole(ctx) {
    const orgId = ctx?.org?.id;
    const uid = ctx?.user?.id;
    const m = (ctx?.members || []).find(x => String(x.user_id) === String(uid) && (!x.organization_id || String(x.organization_id) === String(orgId)));
    return m?.role || (ctx?.org?.role) || 'owner';
  }

  function canAdminCrm(ctx) {
    return ['owner', 'admin'].includes(getMyRole(ctx));
  }

  function canManageTeamCrm(ctx) {
    return ['owner', 'admin', 'manager'].includes(getMyRole(ctx));
  }

  function canWriteCrm(ctx) {
    return ['owner', 'admin', 'manager', 'broker'].includes(getMyRole(ctx));
  }

  function filterLeadsByRole(leads, ctx) {
    const orgId = ctx?.org?.id;
    const uid = ctx?.user?.id;
    const role = getMyRole(ctx);
    return (leads || []).filter(l => {
      if (l.organization_id && orgId && String(l.organization_id) !== String(orgId)) return false;
      if (['owner', 'admin', 'manager', 'viewer'].includes(role)) return true;
      if (role === 'broker') {
        if (l.assigned_to) return String(l.assigned_to) === String(uid);
        return String(l.created_by || '') === String(uid);
      }
      return false;
    });
  }

  function findDuplicateLead(leads, orgId, phone, email) {
    const pNorm = normalizePhone(phone);
    const eNorm = normalizeEmail(email);
    if (!pNorm && !eNorm) return null;
    return (leads || []).find(l => {
      if (orgId && l.organization_id && String(l.organization_id) !== String(orgId)) return false;
      const lp = l.phone_normalized || normalizePhone(l.phone);
      const le = normalizeEmail(l.email);
      return (pNorm && lp && lp === pNorm) || (eNorm && le && le === eNorm);
    }) || null;
  }

  // --------------------------------------------------------------------------
  // 2. SEEDS E ROTAS LOCAIS (MODO SANDBOX / TESTE LOCAL)
  // --------------------------------------------------------------------------
  function getDefaultPhase1CrmStore(todayIso) {
    const baseDate = String(todayIso || '2026-12-08').slice(0, 10);
    const dMinus = (days) => {
      const d = new Date(baseDate + 'T14:00:00Z');
      d.setUTCDate(d.getUTCDate() - days);
      return d.toISOString();
    };
    const dPlus = (days, hour = '15:00') => {
      const d = new Date(baseDate + 'T' + hour + ':00-03:00');
      d.setDate(d.getDate() + days);
      return d.toISOString();
    };

    const funnelMainId = 'crm-funnel-default';
    const funnelDevId = 'crm-funnel-villanatura';
    const stagesMain = DEFAULT_STAGES_SPEC.map((s, idx) => ({
      id: `crm-st-${idx + 1}`,
      organization_id: 'admin-org',
      funnel_id: funnelMainId,
      ...s,
      archived_at: null,
      created_at: dMinus(20)
    }));
    const stagesDev = DEFAULT_STAGES_SPEC.slice(0, 10).map((s, idx) => ({
      id: `crm-st-vn-${idx + 1}`,
      organization_id: 'admin-org',
      funnel_id: funnelDevId,
      ...s,
      archived_at: null,
      created_at: dMinus(15)
    }));

    return {
      crm_funnels: [
        {
          id: funnelMainId,
          organization_id: 'admin-org',
          development_id: null,
          name: 'Funil Padrão Imobiliário (Teste)',
          description: 'Funil completo para loteadoras, incorporadoras e imobiliárias com 10 etapas editáveis.',
          is_default: true,
          active: true,
          archived_at: null,
          created_at: dMinus(20)
        },
        {
          id: funnelDevId,
          organization_id: 'admin-org',
          development_id: 'deal-2',
          name: 'Lançamento Bosque Real (Teste)',
          description: 'Funil dedicado ao Loteamento Bosque Real.',
          is_default: false,
          active: true,
          archived_at: null,
          created_at: dMinus(15)
        }
      ],
      crm_funnel_stages: [...stagesMain, ...stagesDev],
      crm_tags: [
        { id: 'tag-1', organization_id: 'admin-org', name: 'Quente', color: '#dc2626' },
        { id: 'tag-2', organization_id: 'admin-org', name: 'FGTS', color: '#16a34a' },
        { id: 'tag-3', organization_id: 'admin-org', name: 'Investidor', color: '#7c3aed' },
        { id: 'tag-4', organization_id: 'admin-org', name: 'Permuta', color: '#d97706' },
        { id: 'tag-5', organization_id: 'admin-org', name: 'À vista', color: '#0284c7' }
      ],
      crm_custom_field_defs: [
        { id: 'cf-1', organization_id: 'admin-org', field_key: 'profissao', label: 'Profissão', field_type: 'text', options: [], active: true, display_order: 1 },
        { id: 'cf-2', organization_id: 'admin-org', field_key: 'renda_familiar', label: 'Renda Familiar Estimada (R$)', field_type: 'number', options: [], active: true, display_order: 2 },
        { id: 'cf-3', organization_id: 'admin-org', field_key: 'prazo_compra', label: 'Prazo de Compra', field_type: 'select', options: ['Imediato (30 dias)', 'Curto prazo (3 meses)', 'Médio prazo (6 meses)', 'Pesquisando'], active: true, display_order: 3 }
      ],
      crm_seed_customers: [
        {
          id: 'crm-lead-1',
          organization_id: 'admin-org',
          name: 'Ana Beatriz Moura (Teste)',
          phone: '(11) 98877-6655',
          phone_normalized: '5511988776655',
          email: 'ana.moura@exemplo.teste',
          source: 'Meta Lead Ads',
          source_channel: 'meta_lead_ads',
          campaign_name: 'Campanha Lançamento Jardins Q4',
          ad_name: 'Criativo Vídeo Drone Lotes',
          utm_source: 'facebook',
          utm_medium: 'paid_social',
          utm_campaign: 'lancamento_jardins_q4',
          funnel_id: funnelMainId,
          stage_id: 'crm-st-1',
          stage_entered_at: dMinus(0),
          assigned_to: 'admin-user-01',
          owner_label: 'admin@calcular.com.br',
          development_id: 'deal-2',
          unit_type_interest: 'Lote residencial 300m²',
          budget_min: 180000,
          budget_max: 240000,
          estimated_value: 215000,
          payment_preference: 'Financiamento direto loteadora (120x)',
          lead_status: 'open',
          tags: ['Quente'],
          notes: 'Solicitou tabela de lotes de esquina pelo formulário do Instagram.',
          custom_fields: { profissao: 'Arquiteta', prazo_compra: 'Imediato (30 dias)' },
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: dMinus(0),
          opt_in_whatsapp: true,
          last_interaction_at: dMinus(0),
          created_by: 'admin-user-01',
          created_at: dMinus(0)
        },
        {
          id: 'crm-lead-2',
          organization_id: 'admin-org',
          name: 'Roberto Campos Ferreira (Teste)',
          phone: '(11) 97654-3210',
          phone_normalized: '5511976543210',
          email: 'roberto.ferreira@exemplo.teste',
          source: 'WhatsApp',
          source_channel: 'whatsapp',
          campaign_name: 'CTWA Condomínio Fechado',
          ad_name: 'Anúncio Clique WhatsApp #04',
          funnel_id: funnelMainId,
          stage_id: 'crm-st-3',
          stage_entered_at: dMinus(2),
          assigned_to: 'admin-user-01',
          owner_label: 'admin@calcular.com.br',
          development_id: 'deal-1',
          unit_type_interest: 'Lote condomínio 450m²',
          budget_min: 300000,
          budget_max: 380000,
          estimated_value: 345000,
          payment_preference: 'Entrada 20% + SAC',
          lead_status: 'open',
          tags: ['Investidor', 'Quente'],
          notes: 'Qualificado por telefone; busca lote plano próximo à portaria.',
          custom_fields: { profissao: 'Empresário', renda_familiar: 28000, prazo_compra: 'Imediato (30 dias)' },
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: dMinus(3),
          opt_in_whatsapp: true,
          last_interaction_at: dMinus(1),
          created_by: 'admin-user-01',
          created_at: dMinus(3)
        },
        {
          id: 'crm-lead-3',
          organization_id: 'admin-org',
          name: 'Mariana Souza Lima (Teste)',
          phone: '(19) 99123-4567',
          phone_normalized: '5519991234567',
          email: 'mariana.lima@exemplo.teste',
          source: 'Instagram',
          source_channel: 'instagram',
          campaign_name: 'Reels Plantão Sábado',
          funnel_id: funnelMainId,
          stage_id: 'crm-st-4',
          stage_entered_at: dMinus(1),
          assigned_to: 'user-03',
          owner_label: 'corretor1@calcular.com.br',
          development_id: 'deal-1',
          unit_type_interest: 'Casa pronta 3 dorms',
          estimated_value: 420000,
          payment_preference: 'Financiamento bancário + FGTS',
          lead_status: 'open',
          tags: ['FGTS'],
          notes: 'Visita agendada no plantão com o cônjuge.',
          custom_fields: { prazo_compra: 'Curto prazo (3 meses)' },
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: dMinus(4),
          opt_in_whatsapp: true,
          last_interaction_at: dMinus(1),
          created_by: 'admin-user-01',
          created_at: dMinus(4)
        },
        {
          id: 'crm-lead-4',
          organization_id: 'admin-org',
          name: 'Lucas Henrique Andrade (Teste)',
          phone: '(11) 96543-2109',
          phone_normalized: '5511965432109',
          email: 'lucas.andrade@exemplo.teste',
          source: 'Espelho (Tenho Interesse)',
          source_channel: 'espelho_vendas',
          funnel_id: funnelMainId,
          stage_id: 'crm-st-6',
          stage_entered_at: dMinus(3),
          assigned_to: 'admin-user-01',
          owner_label: 'admin@calcular.com.br',
          development_id: 'deal-2',
          unit_type_interest: 'Quadra A · Lote 04',
          estimated_value: 195000,
          payment_preference: 'SACOQ 2 em 144x',
          lead_status: 'open',
          tags: ['Quente'],
          notes: 'Clicou em Tenho Interesse no espelho público; simulação enviada.',
          custom_fields: { profissao: 'Engenheiro' },
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: dMinus(5),
          opt_in_whatsapp: true,
          last_interaction_at: dMinus(2),
          created_by: 'admin-user-01',
          created_at: dMinus(5)
        },
        {
          id: 'crm-lead-5',
          organization_id: 'admin-org',
          name: 'Patrícia Almeida Santos (Teste)',
          phone: '(11) 95432-1098',
          phone_normalized: '5511954321098',
          email: 'patricia.santos@exemplo.teste',
          source: 'Indicação',
          source_channel: 'indicacao',
          funnel_id: funnelMainId,
          stage_id: 'crm-st-7',
          stage_entered_at: dMinus(4),
          assigned_to: 'admin-user-01',
          owner_label: 'admin@calcular.com.br',
          development_id: 'deal-1',
          estimated_value: 310000,
          payment_preference: 'À vista com desconto',
          lead_status: 'open',
          tags: ['À vista'],
          notes: 'Reserva solicitada aguardando conferência de documentos.',
          custom_fields: {},
          lgpd_legal_basis: 'execucao_contrato',
          lgpd_consent_at: dMinus(8),
          opt_in_whatsapp: true,
          last_interaction_at: dMinus(1),
          created_by: 'admin-user-01',
          created_at: dMinus(8)
        },
        {
          id: 'crm-lead-6',
          organization_id: 'admin-org',
          name: 'Eduardo Nogueira (Teste)',
          phone: '(11) 94321-0987',
          phone_normalized: '5511943210987',
          email: 'eduardo.nogueira@exemplo.teste',
          source: 'Meta Lead Ads',
          source_channel: 'meta_lead_ads',
          campaign_name: 'Campanha Terrenos 120x',
          funnel_id: funnelMainId,
          stage_id: 'crm-st-2',
          stage_entered_at: dMinus(6), // estagnado (>3 dias) para testar alerta visual!
          assigned_to: 'user-03',
          owner_label: 'corretor1@calcular.com.br',
          development_id: 'deal-1',
          estimated_value: 178000,
          lead_status: 'open',
          tags: [],
          notes: 'Aguardando retorno no WhatsApp há 6 dias.',
          custom_fields: {},
          lgpd_legal_basis: 'consentimento',
          lgpd_consent_at: dMinus(6),
          opt_in_whatsapp: true,
          last_interaction_at: dMinus(6),
          created_by: 'admin-user-01',
          created_at: dMinus(6)
        }
      ],
      crm_lead_stage_history: [
        {
          id: 'hist-1',
          organization_id: 'admin-org',
          customer_id: 'crm-lead-2',
          funnel_id: funnelMainId,
          from_stage_id: 'crm-st-1',
          from_stage_name: 'Novo lead',
          to_stage_id: 'crm-st-3',
          to_stage_name: 'Qualificado',
          moved_by: 'admin-user-01',
          moved_by_label: 'admin@calcular.com.br',
          reason: 'Cliente confirmou orçamento e interesse no Villa Natura.',
          moved_at: dMinus(2)
        },
        {
          id: 'hist-2',
          organization_id: 'admin-org',
          customer_id: 'crm-lead-4',
          funnel_id: funnelMainId,
          from_stage_id: 'crm-st-4',
          from_stage_name: 'Visita agendada',
          to_stage_id: 'crm-st-6',
          to_stage_name: 'Simulação / Proposta enviada',
          moved_by: 'admin-user-01',
          moved_by_label: 'admin@calcular.com.br',
          reason: 'Proposta SACOQ 2 enviada após visita.',
          moved_at: dMinus(3)
        }
      ],
      crm_lead_activities: [
        {
          id: 'act-1',
          organization_id: 'admin-org',
          customer_id: 'crm-lead-1',
          activity_type: 'call',
          title: 'Primeiro contato telefônico — enviar tabela de lotes',
          description: 'Ligar para confirmar interesse em lote de esquina.',
          due_at: dPlus(0, '18:00'),
          status: 'pending',
          assigned_to: 'admin-user-01',
          assigned_label: 'admin@calcular.com.br',
          created_by: 'admin-user-01',
          created_by_label: 'admin@calcular.com.br',
          created_at: dMinus(0)
        },
        {
          id: 'act-2',
          organization_id: 'admin-org',
          customer_id: 'crm-lead-3',
          activity_type: 'visit',
          title: 'Visita ao plantão — Residencial Jardins do Sol',
          description: 'Apresentar quadra A e perspectiva da área de lazer.',
          due_at: dPlus(1, '10:30'),
          status: 'pending',
          assigned_to: 'user-03',
          assigned_label: 'corretor1@calcular.com.br',
          development_id: 'deal-1',
          created_by: 'admin-user-01',
          created_by_label: 'admin@calcular.com.br',
          created_at: dMinus(1)
        },
        {
          id: 'act-3',
          organization_id: 'admin-org',
          customer_id: 'crm-lead-6',
          activity_type: 'task',
          title: 'Follow-up lead parado (tentativa 2)',
          description: 'Reengajar lead de Meta Lead Ads sem resposta.',
          due_at: dMinus(2), // atrasada de propósito para teste!
          status: 'pending',
          assigned_to: 'user-03',
          assigned_label: 'corretor1@calcular.com.br',
          created_by: 'admin-user-01',
          created_by_label: 'admin@calcular.com.br',
          created_at: dMinus(4)
        }
      ],
      crm_audit_logs: [
        {
          id: 'crmaud-1',
          organization_id: 'admin-org',
          actor_id: 'admin-user-01',
          actor_label: 'admin@calcular.com.br',
          action: 'crm_seed_initialized',
          entity_type: 'crm_funnel',
          entity_id: funnelMainId,
          details: { note: 'Ambiente de teste local CRM Fase 1 inicializado.' },
          created_at: dMinus(20)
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

    const genericCrud = (key, prefix, opts = {}) => {
      const arr = ensureArr(key);
      if (method === 'GET') {
        let res = arr.filter(x => !x.organization_id || String(x.organization_id) === String(orgId));
        if (opts.filterByBroker && role === 'broker') {
          res = res.filter(x => String(x.assigned_to || x.created_by || '') === String(uid));
        }
        return res;
      }
      if (opts.immutable && (method === 'PATCH' || method === 'DELETE')) {
        throw Error('Registro de histórico/auditoria CRM é imutável e não pode ser alterado ou excluído.');
      }
      if (opts.adminOnly && !['owner', 'admin'].includes(role)) {
        throw Error('Somente proprietários e administradores podem alterar esta configuração do CRM.');
      }
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const created = [];
        for (const it of items) {
          const row = {
            id: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            organization_id: orgId,
            created_at: new Date().toISOString(),
            ...it
          };
          arr.unshift(row);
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

    if (urlPath === 'crm_funnels') return genericCrud('crm_funnels', 'crmf', { adminOnly: true });
    if (urlPath === 'crm_funnel_stages') return genericCrud('crm_funnel_stages', 'crms', { adminOnly: true });
    if (urlPath === 'crm_lead_stage_history') return genericCrud('crm_lead_stage_history', 'crmh', { immutable: true });
    if (urlPath === 'crm_lead_activities') return genericCrud('crm_lead_activities', 'crma', { filterByBroker: true });
    if (urlPath === 'crm_tags') return genericCrud('crm_tags', 'crmt');
    if (urlPath === 'crm_custom_field_defs') return genericCrud('crm_custom_field_defs', 'crmcf', { adminOnly: true });
    if (urlPath === 'crm_audit_logs') return genericCrud('crm_audit_logs', 'crmaud', { immutable: true });

    // RPCs simuladas no modo teste local
    if (urlPath === 'rpc/upsert_crm_lead' && method === 'POST') {
      const custs = ensureArr('customers');
      const dup = findDuplicateLead(custs, orgId, body.p_phone, body.p_email);
      const nowIso = new Date().toISOString();
      if (dup) {
        dup.phone = dup.phone || body.p_phone || null;
        dup.phone_normalized = normalizePhone(dup.phone) || dup.phone_normalized;
        dup.email = dup.email || normalizeEmail(body.p_email);
        dup.development_id = dup.development_id || body.p_development_id || null;
        if (!(Number(dup.estimated_value) > 0) && Number(body.p_estimated_value) > 0) dup.estimated_value = Number(body.p_estimated_value);
        dup.campaign_name = dup.campaign_name || body.p_campaign_name || null;
        dup.ad_name = dup.ad_name || body.p_ad_name || null;
        dup.last_interaction_at = nowIso;
        dup.updated_at = nowIso;
        ensureArr('crm_lead_activities').unshift({
          id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          customer_id: dup.id,
          activity_type: 'system',
          title: `Lead duplicado unificado (${SOURCE_LABELS[body.p_source_channel] || body.p_source_channel || 'manual'})`,
          description: body.p_notes || 'Novo contato com mesmo telefone/e-mail vinculado automaticamente a este lead.',
          status: 'done',
          completed_at: nowIso,
          created_by: uid,
          created_by_label: store.user?.email || 'Sistema',
          created_at: nowIso
        });
        saveAdminStore(store);
        return { id: dup.id, deduplicated: true };
      }
      const defFunnel = (store.crm_funnels || []).find(f => f.is_default && !f.archived_at) || (store.crm_funnels || [])[0];
      const fId = body.p_funnel_id || defFunnel?.id || null;
      const firstStage = (store.crm_funnel_stages || []).filter(s => s.funnel_id === fId && !s.archived_at).sort((a, b) => a.position - b.position)[0];
      const newLead = {
        id: 'cust-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        organization_id: orgId,
        name: String(body.p_name || '').trim(),
        phone: body.p_phone || null,
        phone_normalized: normalizePhone(body.p_phone),
        email: normalizeEmail(body.p_email),
        source: SOURCE_LABELS[body.p_source_channel] || body.p_source_channel || 'Manual',
        source_channel: body.p_source_channel || 'manual',
        funnel_id: fId,
        stage_id: body.p_stage_id || firstStage?.id || null,
        stage_entered_at: nowIso,
        assigned_to: body.p_assigned_to || uid,
        owner_label: body.p_owner_label || store.user?.email || 'Equipe',
        development_id: body.p_development_id || null,
        unit_type_interest: body.p_unit_type_interest || null,
        budget_min: body.p_budget_min ?? null,
        budget_max: body.p_budget_max ?? null,
        estimated_value: Number(body.p_estimated_value || 0),
        payment_preference: body.p_payment_preference || null,
        lead_status: 'open',
        campaign_name: body.p_campaign_name || null,
        ad_name: body.p_ad_name || null,
        utm_source: body.p_utm_source || null,
        utm_medium: body.p_utm_medium || null,
        utm_campaign: body.p_utm_campaign || null,
        tags: Array.isArray(body.p_tags) ? body.p_tags : [],
        notes: body.p_notes || null,
        custom_fields: body.p_custom_fields || {},
        lgpd_legal_basis: body.p_lgpd_legal_basis || 'consentimento',
        lgpd_consent_at: body.p_lgpd_consent ? nowIso : null,
        opt_in_whatsapp: Boolean(body.p_opt_in_whatsapp),
        last_interaction_at: nowIso,
        created_by: uid,
        created_at: nowIso,
        updated_at: nowIso
      };
      custs.unshift(newLead);
      ensureArr('crm_lead_activities').unshift({
        id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        customer_id: newLead.id,
        activity_type: 'system',
        title: `Lead criado (${SOURCE_LABELS[newLead.source_channel] || newLead.source_channel})`,
        description: newLead.notes || 'Lead inserido no funil de vendas.',
        status: 'done',
        completed_at: nowIso,
        created_by: uid,
        created_by_label: store.user?.email || 'Sistema',
        created_at: nowIso
      });
      saveAdminStore(store);
      return { id: newLead.id, deduplicated: false };
    }

    if (urlPath === 'rpc/anonymize_crm_lead_lgpd' && method === 'POST') {
      if (!['owner', 'admin'].includes(role)) throw Error('Somente proprietários e administradores podem anonimizar dados LGPD.');
      const custs = ensureArr('customers');
      const target = custs.find(c => String(c.id) === String(body.p_customer_id));
      if (target) {
        const nowIso = new Date().toISOString();
        target.name = 'Titular Anonimizado (LGPD)';
        target.email = null;
        target.phone = null;
        target.phone_normalized = null;
        target.notes = null;
        target.custom_fields = {};
        target.opt_in_whatsapp = false;
        target.opt_out_at = nowIso;
        target.lead_status = 'lost';
        target.lost_reason = 'outro';
        target.lost_reason_detail = 'Anonimizado por solicitação LGPD';
        target.closed_at = target.closed_at || nowIso;
        ensureArr('crm_audit_logs').unshift({
          id: 'crmaud-' + Date.now(),
          organization_id: orgId,
          actor_id: uid,
          actor_label: store.user?.email || 'admin',
          action: 'lgpd_anonymize',
          entity_type: 'customer',
          entity_id: target.id,
          details: { reason: body.p_reason || 'LGPD' },
          created_at: nowIso
        });
        saveAdminStore(store);
      }
      return { ok: true };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 3. ESTADO DA INTERFACE CRM
  // --------------------------------------------------------------------------
  const uiState = {
    mounted: false,
    subTab: 'kanban', // kanban | list | tasks
    funnelId: '',
    search: '',
    assignee: '',
    source: '',
    developmentId: '',
    stageId: '',
    period: 'all',
    tag: '',
    status: 'all',
    listPage: 1,
    listPageSize: 50,
    kanbanLimits: {}, // stageId -> max rendered cards (performance para milhares de leads)
    dragLeadId: null
  };

  function injectCrmStyles() {
    if (document.getElementById('crmPhase1Styles')) return;
    const style = document.createElement('style');
    style.id = 'crmPhase1Styles';
    style.textContent = `
      .crm-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
      .crm-tab-btn{padding:8px 14px;border-radius:10px;border:1px solid #d8e0e8;background:#fff;color:#334155;font-weight:700;font-size:13px;cursor:pointer}
      .crm-tab-btn.active{background:#101e35;color:#fff;border-color:#101e35}
      .crm-filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin-bottom:14px}
      .crm-filters input,.crm-filters select{width:100%;height:38px;border:1px solid #d8e0e8;border-radius:9px;padding:0 10px;font:inherit;font-size:13px;background:#fff}
      .crm-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:14px}
      .crm-kpi{background:#fff;border:1px solid #e2e8ef;border-radius:14px;padding:12px 14px}
      .crm-kpi span{display:block;font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.03em}
      .crm-kpi strong{display:block;font-size:20px;color:#0f172a;margin:3px 0 2px}
      .crm-kpi small{font-size:12px;color:#64748b}
      .crm-board-wrap{overflow-x:auto;padding-bottom:12px;-webkit-overflow-scrolling:touch;max-width:100%}
      .crm-board{display:flex;gap:12px;align-items:flex-start;min-height:420px}
      .crm-col{flex:0 0 278px;background:#f8fafc;border:1px solid #e2e8ef;border-radius:14px;display:flex;flex-direction:column;max-height:74vh}
      .crm-col.drag-over{border-color:#1468d4;background:#eff6ff;box-shadow:0 0 0 2px #1468d433}
      .crm-col-head{padding:11px 12px;border-bottom:1px solid #e2e8ef;border-top:4px solid #2563eb;border-radius:14px 14px 0 0;background:#fff}
      .crm-col-title{display:flex;align-items:center;justify-content:space-between;gap:6px;font-weight:800;font-size:13px;color:#0f172a}
      .crm-col-sub{display:flex;justify-content:space-between;font-size:11px;color:#64748b;margin-top:4px}
      .crm-col-body{padding:8px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;min-height:90px}
      .crm-card{background:#fff;border:1px solid #e2e8ef;border-radius:11px;padding:10px 11px;cursor:grab;box-shadow:0 1px 3px rgba(15,23,42,.05);transition:transform .12s,box-shadow .12s}
      .crm-card:hover{box-shadow:0 6px 16px rgba(15,23,42,.09);border-color:#cbd5e1}
      .crm-card.stagnant{border-left:4px solid #f59e0b}
      .crm-card-name{font-weight:800;font-size:13px;color:#0f172a;margin-bottom:3px;word-break:break-word}
      .crm-card-meta{font-size:11.5px;color:#475569;line-height:1.45}
      .crm-card-badges{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
      .crm-pill{display:inline-flex;align-items:center;gap:3px;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:700;background:#eff6ff;color:#1d4ed8}
      .crm-pill.warn{background:#fef3c7;color:#92400e}
      .crm-pill.danger{background:#fee2e2;color:#b91c1c}
      .crm-pill.ok{background:#dcfce7;color:#166534}
      .crm-card-foot{display:flex;justify-content:space-between;align-items:center;margin-top:8px;padding-top:7px;border-top:1px dashed #e2e8ef;gap:6px}
      .crm-timeline{display:flex;flex-direction:column;gap:8px;max-height:340px;overflow-y:auto;padding-right:4px}
      .crm-tl-item{background:#f8fafc;border:1px solid #e2e8ef;border-radius:10px;padding:9px 11px;font-size:12.5px}
      .crm-tl-item strong{color:#0f172a}
      .crm-tl-item small{color:#64748b;display:block;margin-top:2px}
      @media (max-width: 720px){
        .crm-col{flex:0 0 84vw}
        .crm-filters{grid-template-columns:1fr 1fr}
      }
    `;
    document.head.appendChild(style);
  }

  function ensureMounted() {
    const view = document.getElementById('crmView');
    if (!view || uiState.mounted) return;
    uiState.mounted = true;
    injectCrmStyles();

    view.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Comercial · Funil Imobiliário</div>
          <h1>CRM e Funil de Vendas</h1>
          <p>Acompanhe leads do Meta, Instagram, WhatsApp, Espelho de Vendas e cadastro manual em um funil editável.</p>
        </div>
        <div class="actions" id="crmHeaderActions">
          <button type="button" class="btn small" id="btnCrmManageFunnels">⚙ Funis e Etapas</button>
          <button type="button" class="btn small" id="btnCrmImport">📥 Importar Planilha</button>
          <button type="button" class="btn small" id="btnCrmExportCsv">⬇ Exportar CSV</button>
          <button type="button" class="btn small" id="btnCrmExportXlsx">📊 Excel</button>
          <button type="button" class="btn small primary" id="btnCrmNewLead">＋ Novo Lead</button>
        </div>
      </div>

      <div class="crm-tabs" id="crmSubTabs">
        <button type="button" class="crm-tab-btn active" data-crm-subtab="kanban">📋 Kanban do Funil</button>
        <button type="button" class="crm-tab-btn" data-crm-subtab="list">📑 Lista de Leads</button>
        <button type="button" class="crm-tab-btn" data-crm-subtab="visits">📅 Agenda de Visitas</button>
        <button type="button" class="crm-tab-btn" data-crm-subtab="tasks">📆 Tarefas e Lembretes</button>
      </div>

      <div class="crm-kpis" id="crmKpis"></div>

      <div class="card cardpad" style="margin-bottom:14px">
        <div class="crm-filters">
          <select id="crmFilterFunnel" aria-label="Funil"></select>
          <input id="crmFilterSearch" placeholder="Buscar nome, fone, e-mail, campanha...">
          <select id="crmFilterAssignee" aria-label="Corretor"></select>
          <select id="crmFilterSource" aria-label="Origem">
            <option value="">Todas as origens</option>
            ${Object.entries(SOURCE_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
          </select>
          <select id="crmFilterDev" aria-label="Empreendimento"></select>
          <select id="crmFilterStage" aria-label="Etapa"></select>
          <select id="crmFilterTag" aria-label="Tag"></select>
          <select id="crmFilterPeriod" aria-label="Período">
            <option value="all">Qualquer período</option>
            <option value="today">Hoje</option>
            <option value="7d">Últimos 7 dias</option>
            <option value="30d">Últimos 30 dias</option>
            <option value="90d">Últimos 90 dias</option>
          </select>
          <select id="crmFilterStatus" aria-label="Situação">
            <option value="all">Todas as situações</option>
            <option value="open">Em aberto</option>
            <option value="won">Ganhos</option>
            <option value="lost">Perdidos</option>
          </select>
        </div>
      </div>

      <div id="crmKanbanPane">
        <div class="crm-board-wrap"><div class="crm-board" id="crmKanbanBoard"></div></div>
      </div>

      <div id="crmListPane" class="hidden">
        <div class="card cardpad">
          <div class="tablewrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Lead / Contato</th>
                  <th>Origem / Campanha</th>
                  <th>Empreendimento</th>
                  <th>Etapa</th>
                  <th>Responsável</th>
                  <th>Valor Est.</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody id="crmListRows"></tbody>
            </table>
          </div>
          <div id="crmListPagination" style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;flex-wrap:wrap;gap:8px"></div>
        </div>
      </div>

      <div id="crmVisitsPane" class="hidden"></div>

      <div id="crmTasksPane" class="hidden">
        <div class="card cardpad">
          <div class="section-head">
            <div><h2>Tarefas, Lembretes e Agenda de Visitas</h2><p>Atrasos destacados em vermelho. Clique em Concluir ou abra o lead.</p></div>
            <div class="actions"><button type="button" class="btn small primary" id="btnCrmNewTaskGlobal">＋ Nova Tarefa / Visita</button></div>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead>
                <tr><th>Tipo / Título</th><th>Lead</th><th>Data / Horário</th><th>Responsável</th><th>Situação</th><th>Ações</th></tr>
              </thead>
              <tbody id="crmTaskRows"></tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    view.querySelectorAll('[data-crm-subtab]').forEach(btn => {
      btn.onclick = () => {
        uiState.subTab = btn.dataset.crmSubtab;
        paint();
      };
    });

    document.getElementById('crmFilterFunnel').onchange = (e) => { uiState.funnelId = e.target.value; uiState.stageId = ''; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterSearch').oninput = (e) => { uiState.search = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterAssignee').onchange = (e) => { uiState.assignee = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterSource').onchange = (e) => { uiState.source = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterDev').onchange = (e) => { uiState.developmentId = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterStage').onchange = (e) => { uiState.stageId = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterTag').onchange = (e) => { uiState.tag = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterPeriod').onchange = (e) => { uiState.period = e.target.value; uiState.listPage = 1; paint(); };
    document.getElementById('crmFilterStatus').onchange = (e) => { uiState.status = e.target.value; uiState.listPage = 1; paint(); };

    document.getElementById('btnCrmNewLead').onclick = () => openNewLeadModal();
    document.getElementById('btnCrmManageFunnels').onclick = () => openFunnelManagerModal();
    document.getElementById('btnCrmImport').onclick = () => openImportWizardModal();
    document.getElementById('btnCrmExportCsv').onclick = () => exportFilteredLeads('csv');
    document.getElementById('btnCrmExportXlsx').onclick = () => exportFilteredLeads('xlsx');
    document.getElementById('btnCrmNewTaskGlobal').onclick = () => openActivityModal(null);
  }

  function getActiveFunnelAndStages(ctx) {
    const funnels = (ctx.crmFunnels || []).filter(f => !f.archived_at);
    let funnel = funnels.find(f => String(f.id) === String(uiState.funnelId)) || funnels.find(f => f.is_default) || funnels[0] || null;
    if (funnel && uiState.funnelId !== funnel.id) uiState.funnelId = funnel.id;
    const stages = funnel
      ? (ctx.crmStages || []).filter(s => String(s.funnel_id) === String(funnel.id) && !s.archived_at).sort((a, b) => Number(a.position) - Number(b.position))
      : [];
    return { funnels, funnel, stages };
  }

  function getFilteredLeads(ctx, funnel, stages) {
    const visible = filterLeadsByRole(ctx.customers || [], ctx);
    const defaultStageId = stages[0]?.id || null;
    const q = uiState.search.trim().toLowerCase();
    const now = Date.now();
    const periodMs = { today: 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000, '90d': 90 * 86400000 }[uiState.period] || 0;

    return visible.filter(lead => {
      const lFunnel = lead.funnel_id || funnel?.id;
      if (funnel && String(lFunnel) !== String(funnel.id)) return false;
      const lStage = lead.stage_id || defaultStageId;
      if (uiState.stageId && String(lStage) !== String(uiState.stageId)) return false;
      if (uiState.assignee && String(lead.assigned_to || '') !== String(uiState.assignee)) return false;
      if (uiState.source && String(lead.source_channel || 'manual') !== String(uiState.source)) return false;
      if (uiState.developmentId && String(lead.development_id || '') !== String(uiState.developmentId)) return false;
      if (uiState.tag && !(Array.isArray(lead.tags) && lead.tags.includes(uiState.tag))) return false;
      if (uiState.status !== 'all' && String(lead.lead_status || 'open') !== String(uiState.status)) return false;
      if (periodMs > 0) {
        const dt = new Date(lead.created_at || 0).getTime();
        if (!Number.isFinite(dt) || (now - dt) > periodMs) return false;
      }
      if (q) {
        const hay = `${lead.name || ''} ${lead.phone || ''} ${lead.email || ''} ${lead.campaign_name || ''} ${lead.ad_name || ''} ${lead.notes || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function paint() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    ensureMounted();
    const view = document.getElementById('crmView');
    if (!view) return;

    const ctx = B.getContext();
    const { esc, currency } = B;
    const { funnels, funnel, stages } = getActiveFunnelAndStages(ctx);
    const isAdmin = canAdminCrm(ctx);
    const canWrite = canWriteCrm(ctx);

    document.getElementById('btnCrmManageFunnels').classList.toggle('hidden', !isAdmin);
    document.getElementById('btnCrmNewLead').classList.toggle('hidden', !canWrite);
    document.getElementById('btnCrmImport').classList.toggle('hidden', !canWrite);

    // Preencher selects de filtros preservando seleção
    const selFunnel = document.getElementById('crmFilterFunnel');
    selFunnel.innerHTML = funnels.length
      ? funnels.map(f => `<option value="${esc(f.id)}" ${String(f.id) === String(funnel?.id) ? 'selected' : ''}>Funil: ${esc(f.name)}</option>`).join('')
      : '<option value="">Sem funil ativo</option>';

    const selAssignee = document.getElementById('crmFilterAssignee');
    const members = ctx.members || [];
    selAssignee.innerHTML = `<option value="">Todos os corretores</option>` + members.map(m =>
      `<option value="${esc(m.user_id)}" ${String(m.user_id) === String(uiState.assignee) ? 'selected' : ''}>${esc(m.full_name || m.email || m.user_id)}</option>`
    ).join('');

    const selDev = document.getElementById('crmFilterDev');
    selDev.innerHTML = `<option value="">Todos os empreendimentos</option>` + (ctx.deals || []).map(d =>
      `<option value="${esc(d.id)}" ${String(d.id) === String(uiState.developmentId) ? 'selected' : ''}>${esc(d.name)}</option>`
    ).join('');

    const selStage = document.getElementById('crmFilterStage');
    selStage.innerHTML = `<option value="">Todas as etapas</option>` + stages.map(s =>
      `<option value="${esc(s.id)}" ${String(s.id) === String(uiState.stageId) ? 'selected' : ''}>${s.position}. ${esc(s.name)}</option>`
    ).join('');

    const selTag = document.getElementById('crmFilterTag');
    selTag.innerHTML = `<option value="">Todas as tags</option>` + (ctx.crmTags || []).map(t =>
      `<option value="${esc(t.name)}" ${t.name === uiState.tag ? 'selected' : ''}>#${esc(t.name)}</option>`
    ).join('');

    // Alternar sub-abas
    view.querySelectorAll('[data-crm-subtab]').forEach(b => b.classList.toggle('active', b.dataset.crmSubtab === uiState.subTab));
    document.getElementById('crmKanbanPane').classList.toggle('hidden', uiState.subTab !== 'kanban');
    document.getElementById('crmListPane').classList.toggle('hidden', uiState.subTab !== 'list');
    document.getElementById('crmVisitsPane')?.classList.toggle('hidden', uiState.subTab !== 'visits');
    document.getElementById('crmTasksPane').classList.toggle('hidden', uiState.subTab !== 'tasks');

    const filteredLeads = getFilteredLeads(ctx, funnel, stages);
    const openLeads = filteredLeads.filter(l => (l.lead_status || 'open') === 'open');
    const wonLeads = filteredLeads.filter(l => l.lead_status === 'won');
    const pipelineValue = openLeads.reduce((acc, l) => acc + (Number(l.estimated_value) || 0), 0);
    const nowTs = Date.now();
    const visibleLeadIds = new Set(filterLeadsByRole(ctx.customers || [], ctx).map(l => String(l.id)));
    const allActivities = (ctx.crmActivities || []).filter(a => visibleLeadIds.has(String(a.customer_id)));
    const pendingTasks = allActivities.filter(a => a.status === 'pending' && ['task', 'call', 'visit', 'message', 'proposal'].includes(a.activity_type));
    const overdueTasks = pendingTasks.filter(a => a.due_at && new Date(a.due_at).getTime() < nowTs);

    document.getElementById('crmKpis').innerHTML = `
      <div class="crm-kpi"><span>Leads no Funil</span><strong>${filteredLeads.length}</strong><small>${openLeads.length} em aberto · ${wonLeads.length} ganho(s)</small></div>
      <div class="crm-kpi"><span>Pipeline Estimado</span><strong>${currency(pipelineValue)}</strong><small>Em negociação ativa</small></div>
      <div class="crm-kpi"><span>Tarefas / Visitas Pendentes</span><strong style="${overdueTasks.length ? 'color:#dc2626' : ''}">${pendingTasks.length}</strong><small>${overdueTasks.length} atrasada(s)</small></div>
      <div class="crm-kpi"><span>Origens Ativas</span><strong>${new Set(filteredLeads.map(l => l.source_channel || 'manual')).size}</strong><small>Canais alimentando este funil</small></div>
    `;

    // Mapa rápido de próxima tarefa por lead
    const nextTaskByLead = new Map();
    for (const a of pendingTasks) {
      const k = String(a.customer_id);
      const cur = nextTaskByLead.get(k);
      if (!cur || (a.due_at && (!cur.due_at || new Date(a.due_at) < new Date(cur.due_at)))) {
        nextTaskByLead.set(k, a);
      }
    }

    const devById = new Map((ctx.deals || []).map(d => [String(d.id), d.name]));
    const memberById = new Map(members.map(m => [String(m.user_id), m.full_name || m.email || 'Corretor']));
    const stageById = new Map(stages.map(s => [String(s.id), s]));
    const simsByLead = new Map();
    for (const s of (ctx.simulations || [])) {
      if (!s.customer_id) continue;
      const k = String(s.customer_id);
      simsByLead.set(k, (simsByLead.get(k) || 0) + 1);
    }
    const resvByLead = new Map();
    for (const r of (ctx.reservations || [])) {
      if (!r.customer_id) continue;
      resvByLead.set(String(r.customer_id), r);
    }

    if (uiState.subTab === 'kanban') {
      paintKanban({ B, stages, filteredLeads, devById, memberById, nextTaskByLead, simsByLead, resvByLead, canWrite, nowTs });
    } else if (uiState.subTab === 'list') {
      paintList({ B, filteredLeads, stageById, stages, devById, memberById, canWrite });
    } else if (uiState.subTab === 'visits') {
      window.__CALCULAR_GOOGLE_CALENDAR__?.paintVisitsCalendar?.(document.getElementById('crmVisitsPane'));
    } else {
      paintTasks({ B, pendingTasks, allActivities, leads: filterLeadsByRole(ctx.customers || [], ctx), memberById, nowTs, canWrite });
    }
  }

  function paintKanban({ B, stages, filteredLeads, devById, memberById, nextTaskByLead, simsByLead, resvByLead, canWrite, nowTs }) {
    const { esc, currency } = B;
    const board = document.getElementById('crmKanbanBoard');
    if (!stages.length) {
      board.innerHTML = `<div class="card cardpad" style="width:100%"><div class="empty">Nenhum funil configurado. Clique em <b>⚙ Funis e Etapas</b> para criar o funil padrão.</div></div>`;
      return;
    }

    const defaultStageId = stages[0].id;
    const grouped = new Map(stages.map(s => [String(s.id), []]));
    for (const l of filteredLeads) {
      const sid = String(l.stage_id && grouped.has(String(l.stage_id)) ? l.stage_id : defaultStageId);
      grouped.get(sid).push(l);
    }

    board.innerHTML = stages.map(st => {
      const items = grouped.get(String(st.id)) || [];
      const sumVal = items.reduce((a, x) => a + (Number(x.estimated_value) || 0), 0);
      const limit = uiState.kanbanLimits[st.id] || 40;
      const slice = items.slice(0, limit);
      const remaining = items.length - slice.length;

      return `
        <div class="crm-col" data-stage-drop="${esc(st.id)}">
          <div class="crm-col-head" style="border-top-color:${esc(st.color || '#2563eb')}">
            <div class="crm-col-title">
              <span>${st.position}. ${esc(st.name)}</span>
              <span class="crm-pill" style="background:#f1f5f9;color:#0f172a">${items.length}</span>
            </div>
            <div class="crm-col-sub">
              <span>${currency(sumVal)}</span>
              <span>${st.stage_type === 'won' ? '🏆 Ganho' : st.stage_type === 'lost' ? '✖ Perdido' : `Alerta ${st.stagnant_days || 5}d`}</span>
            </div>
          </div>
          <div class="crm-col-body">
            ${slice.length ? slice.map(l => {
              const daysInStage = daysBetween(l.stage_entered_at || l.created_at);
              const stagnant = st.stage_type === 'normal' && daysInStage >= Number(st.stagnant_days || 5);
              const devName = devById.get(String(l.development_id || '')) || '';
              const ownerName = memberById.get(String(l.assigned_to || '')) || l.owner_label || 'Sem responsável';
              const srcKey = l.source_channel || 'manual';
              const srcColor = SOURCE_COLORS[srcKey] || '#475569';
              const nextTask = nextTaskByLead.get(String(l.id));
              const taskOverdue = nextTask?.due_at && new Date(nextTask.due_at).getTime() < nowTs;

              return `
                <article class="crm-card ${stagnant ? 'stagnant' : ''}" draggable="${canWrite ? 'true' : 'false'}" data-lead-card="${esc(l.id)}">
                  <div class="crm-card-name">${esc(l.name)}</div>
                  <div class="crm-card-meta">
                    ${l.phone ? `📞 ${esc(l.phone)}<br>` : ''}
                    ${devName ? `🏢 ${esc(devName)}<br>` : ''}
                    👤 ${esc(ownerName)} · <b>${currency(l.estimated_value || 0)}</b>
                  </div>
                  <div class="crm-card-badges">
                    <span class="crm-pill" style="background:${srcColor}18;color:${srcColor}">${esc(SOURCE_LABELS[srcKey] || l.source || 'Manual')}</span>
                    <span class="crm-pill ${stagnant ? 'warn' : ''}" title="Tempo nesta etapa">${daysInStage === 0 ? 'Hoje' : `${daysInStage}d na etapa`}</span>
                    ${(l.tags || []).slice(0, 2).map(tg => `<span class="crm-pill">#${esc(tg)}</span>`).join('')}
                    ${simsByLead?.get(String(l.id)) ? `<span class="crm-pill ok" title="Simulações vinculadas">▦ ${simsByLead.get(String(l.id))} sim.</span>` : ''}
                    ${resvByLead?.get(String(l.id)) ? `<span class="crm-pill warn" title="Solicitação de reserva vinculada">⏳ Reserva</span>` : ''}
                  </div>
                  ${window.__CALCULAR_GOOGLE_CALENDAR__?.renderLeadCardVisitBadge ? window.__CALCULAR_GOOGLE_CALENDAR__.renderLeadCardVisitBadge(l.id) : ''}
                  ${nextTask ? `<div style="margin-top:6px;font-size:11px;color:${taskOverdue ? '#b91c1c' : '#334155'};font-weight:${taskOverdue ? '700' : '500'}">${ACTIVITY_ICONS[nextTask.activity_type] || '✅'} ${esc(nextTask.title)}${nextTask.due_at ? ` (${fmtDateTimeBr(nextTask.due_at)})` : ''}</div>` : ''}
                  <div class="crm-card-foot">
                    <button type="button" class="btn small" style="padding:4px 8px;font-size:11px" data-crm-open="${esc(l.id)}">Abrir ficha</button>
                    ${canWrite ? `<button type="button" class="btn small" style="padding:4px 8px;font-size:11px" data-crm-visit="${esc(l.id)}" title="Agendar ou remarcar visita">📅 Visita</button>` : ''}
                    ${canWrite ? `<button type="button" class="btn small" style="padding:4px 8px;font-size:11px" data-crm-move="${esc(l.id)}">⇄ Mover</button>` : ''}
                  </div>
                </article>`;
            }).join('') : '<div class="empty" style="padding:18px 8px;font-size:12px">Sem leads nesta etapa.</div>'}
            ${remaining > 0 ? `<button type="button" class="btn small" data-crm-more="${esc(st.id)}">Mostrar mais (+${Math.min(40, remaining)} de ${remaining})</button>` : ''}
          </div>
        </div>`;
    }).join('');

    // Drag & Drop handlers
    board.querySelectorAll('[data-lead-card]').forEach(card => {
      card.ondragstart = (ev) => {
        uiState.dragLeadId = card.dataset.leadCard;
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData('text/plain', card.dataset.leadCard);
      };
    });
    board.querySelectorAll('[data-stage-drop]').forEach(col => {
      col.ondragover = (ev) => { ev.preventDefault(); col.classList.add('drag-over'); };
      col.ondragleave = () => col.classList.remove('drag-over');
      col.ondrop = (ev) => {
        ev.preventDefault();
        col.classList.remove('drag-over');
        const leadId = ev.dataTransfer.getData('text/plain') || uiState.dragLeadId;
        const targetStageId = col.dataset.stageDrop;
        if (leadId && targetStageId) requestMoveLeadToStage(leadId, targetStageId);
      };
    });

    board.querySelectorAll('[data-crm-open]').forEach(b => b.onclick = () => openLeadDetailModal(b.dataset.crmOpen));
    board.querySelectorAll('[data-crm-visit]').forEach(b => b.onclick = () => window.__CALCULAR_GOOGLE_CALENDAR__?.openScheduleVisitModal?.(b.dataset.crmVisit));
    board.querySelectorAll('[data-crm-move]').forEach(b => b.onclick = () => openQuickMoveModal(b.dataset.crmMove));
    board.querySelectorAll('[data-crm-more]').forEach(b => b.onclick = () => {
      const sid = b.dataset.crmMore;
      uiState.kanbanLimits[sid] = (uiState.kanbanLimits[sid] || 40) + 40;
      paint();
    });
  }

  function paintList({ B, filteredLeads, stageById, stages, devById, memberById, canWrite }) {
    const { esc, currency } = B;
    const total = filteredLeads.length;
    const totalPages = Math.max(1, Math.ceil(total / uiState.listPageSize));
    if (uiState.listPage > totalPages) uiState.listPage = totalPages;
    const start = (uiState.listPage - 1) * uiState.listPageSize;
    const pageRows = filteredLeads.slice(start, start + uiState.listPageSize);
    const defaultStage = stages[0];

    document.getElementById('crmListRows').innerHTML = pageRows.length ? pageRows.map(l => {
      const st = stageById.get(String(l.stage_id)) || defaultStage;
      const devName = devById.get(String(l.development_id || '')) || '—';
      const ownerName = memberById.get(String(l.assigned_to || '')) || l.owner_label || '—';
      const srcKey = l.source_channel || 'manual';
      return `<tr>
        <td><strong>${esc(l.name)}</strong><br><span class="mini">${esc(l.phone || 'Sem fone')} · ${esc(l.email || 'Sem e-mail')}</span></td>
        <td><span class="tag blue">${esc(SOURCE_LABELS[srcKey] || l.source || 'Manual')}</span>${l.campaign_name ? `<br><span class="mini">${esc(l.campaign_name)}</span>` : ''}</td>
        <td>${esc(devName)}</td>
        <td><span class="crm-pill" style="background:${esc(st?.color || '#2563eb')}18;color:${esc(st?.color || '#2563eb')}">${esc(st?.name || 'Sem etapa')}</span></td>
        <td>${esc(ownerName)}</td>
        <td><b>${currency(l.estimated_value || 0)}</b></td>
        <td>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="btn small" data-list-open="${esc(l.id)}">Ficha</button>
            ${canWrite ? `<button type="button" class="btn small" data-list-move="${esc(l.id)}">⇄ Etapa</button>` : ''}
          </div>
        </td>
      </tr>`;
    }).join('') : '<tr><td colspan="7" class="empty">Nenhum lead encontrado com os filtros selecionados.</td></tr>';

    document.getElementById('crmListPagination').innerHTML = `
      <span class="mini">Mostrando ${total ? start + 1 : 0}–${Math.min(start + uiState.listPageSize, total)} de <b>${total}</b> lead(s) (Página ${uiState.listPage} de ${totalPages})</span>
      <div style="display:flex;gap:6px">
        <button type="button" class="btn small" id="crmPrevPage" ${uiState.listPage <= 1 ? 'disabled' : ''}>◀ Anterior</button>
        <button type="button" class="btn small" id="crmNextPage" ${uiState.listPage >= totalPages ? 'disabled' : ''}>Próxima ▶</button>
      </div>`;

    document.querySelectorAll('[data-list-open]').forEach(b => b.onclick = () => openLeadDetailModal(b.dataset.listOpen));
    document.querySelectorAll('[data-list-move]').forEach(b => b.onclick = () => openQuickMoveModal(b.dataset.listMove));
    const prev = document.getElementById('crmPrevPage');
    const next = document.getElementById('crmNextPage');
    if (prev) prev.onclick = () => { if (uiState.listPage > 1) { uiState.listPage--; paint(); } };
    if (next) next.onclick = () => { if (uiState.listPage < totalPages) { uiState.listPage++; paint(); } };
  }

  function paintTasks({ B, allActivities, leads, memberById, nowTs, canWrite }) {
    const { esc } = B;
    const leadMap = new Map(leads.map(l => [String(l.id), l]));
    const rows = allActivities
      .filter(a => ['task', 'call', 'visit', 'message', 'proposal'].includes(a.activity_type))
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
        return new Date(a.due_at || a.created_at) - new Date(b.due_at || b.created_at);
      });

    document.getElementById('crmTaskRows').innerHTML = rows.length ? rows.map(a => {
      const lead = leadMap.get(String(a.customer_id));
      const overdue = a.status === 'pending' && a.due_at && new Date(a.due_at).getTime() < nowTs;
      const badge = a.status === 'done'
        ? '<span class="crm-pill ok">Concluída</span>'
        : overdue ? '<span class="crm-pill danger">Atrasada</span>' : '<span class="crm-pill warn">Pendente</span>';
      return `<tr>
        <td>${ACTIVITY_ICONS[a.activity_type] || '✅'} <strong>${esc(a.title)}</strong>${a.description ? `<br><span class="mini">${esc(a.description)}</span>` : ''}</td>
        <td>${lead ? `<button type="button" class="btn small" data-task-open-lead="${esc(lead.id)}">${esc(lead.name)}</button>` : '—'}</td>
        <td style="${overdue ? 'color:#b91c1c;font-weight:700' : ''}">${fmtDateTimeBr(a.due_at)}</td>
        <td>${esc(memberById.get(String(a.assigned_to || '')) || a.assigned_label || '—')}</td>
        <td>${badge}</td>
        <td>
          ${canWrite && a.status === 'pending' ? `<button type="button" class="btn small primary" data-task-done="${esc(a.id)}">✓ Concluir</button>` : '<span class="mini">—</span>'}
        </td>
      </tr>`;
    }).join('') : '<tr><td colspan="6" class="empty">Nenhuma tarefa ou visita cadastrada ainda.</td></tr>';

    document.querySelectorAll('[data-task-open-lead]').forEach(b => b.onclick = () => openLeadDetailModal(b.dataset.taskOpenLead));
    document.querySelectorAll('[data-task-done]').forEach(b => b.onclick = async () => {
      const ctx = B.getContext();
      await B.rest(`crm_lead_activities?id=eq.${encodeURIComponent(b.dataset.taskDone)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ status: 'done', completed_at: new Date().toISOString() })
      });
      await B.refreshView();
      B.toast('Tarefa concluída!');
    });
  }

  // --------------------------------------------------------------------------
  // 4. MOVIMENTAÇÃO DE ETAPA (COM CONFIRMAÇÃO GANHO/PERDIDO + HISTÓRICO)
  // --------------------------------------------------------------------------
  async function requestMoveLeadToStage(leadId, targetStageId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!canWriteCrm(ctx)) { B.toast('Sem permissão para mover leads.'); return; }
    const lead = (ctx.customers || []).find(c => String(c.id) === String(leadId));
    const targetStage = (ctx.crmStages || []).find(s => String(s.id) === String(targetStageId));
    if (!lead || !targetStage) return;
    if (String(lead.stage_id) === String(targetStage.id)) return;

    const fromStage = (ctx.crmStages || []).find(s => String(s.id) === String(lead.stage_id));

    if (targetStage.stage_type === 'won') {
      B.openModal('Confirmar Lead Ganho 🏆', `Confirme o encerramento de "${lead.name}" como Contrato Assinado (Ganho).`, `
        <div class="message success" style="margin-bottom:12px">O lead será encerrado como <b>Ganho</b>. Isso não altera automaticamente o status de nenhuma unidade no Espelho de Vendas.</div>
        <div class="field"><label>Observação do fechamento (opcional)</label><input id="crmWinNote" placeholder="Ex.: Contrato assinado e sinal confirmado"></div>
      `, async () => {
        await commitStageMove(lead, fromStage, targetStage, {
          lead_status: 'won',
          closed_at: new Date().toISOString(),
          reason: document.getElementById('crmWinNote').value.trim() || 'Lead encerrado como Ganho'
        });
      });
      return;
    }

    if (targetStage.stage_type === 'lost') {
      B.openModal('Confirmar Perda do Lead', `Selecione o motivo obrigatório para encerrar "${lead.name}" como Perdido.`, `
        <div class="field"><label>Motivo da perda *</label>
          <select id="crmLostReason">
            <option value="">Selecione...</option>
            ${Object.entries(LOST_REASONS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Detalhes adicionais</label><input id="crmLostDetail" placeholder="Ex.: Optou por lote em outro bairro"></div>
      `, async () => {
        const reasonKey = document.getElementById('crmLostReason').value;
        if (!reasonKey) throw Error('Informe o motivo obrigatório da perda.');
        const detail = document.getElementById('crmLostDetail').value.trim();
        const lossText = `${LOST_REASONS[reasonKey]}${detail ? ' — ' + detail : ''}`;
        await commitStageMove(lead, fromStage, targetStage, {
          lead_status: 'lost',
          lost_reason: reasonKey,
          lost_reason_detail: detail || null,
          closed_at: new Date().toISOString(),
          reason: lossText
        });
        await window.__CALCULAR_GOOGLE_CALENDAR__?.handleLeadMarkedLost?.(lead, lossText);
      });
      return;
    }

    // Intercepta "Visita agendada" (abre janela obrigatória; cancelar mantém etapa) e "Visita realizada"
    if (window.__CALCULAR_GOOGLE_CALENDAR__?.interceptStageMove?.(lead, fromStage, targetStage, (extra) => commitStageMove(lead, fromStage, targetStage, extra))) {
      return;
    }

    await commitStageMove(lead, fromStage, targetStage, {
      lead_status: 'open',
      closed_at: null,
      lost_reason: null,
      lost_reason_detail: null,
      reason: 'Movido no funil de vendas'
    });
  }

  async function commitStageMove(lead, fromStage, targetStage, extra) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const nowIso = new Date().toISOString();

    await B.rest(`customers?id=eq.${encodeURIComponent(lead.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        funnel_id: targetStage.funnel_id,
        stage_id: targetStage.id,
        stage_entered_at: nowIso,
        last_interaction_at: nowIso,
        lead_status: extra.lead_status,
        lost_reason: extra.lost_reason ?? null,
        lost_reason_detail: extra.lost_reason_detail ?? null,
        closed_at: extra.closed_at ?? null
      })
    });

    await B.rest('crm_lead_stage_history?select=*', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        organization_id: ctx.org.id,
        customer_id: lead.id,
        funnel_id: targetStage.funnel_id,
        from_stage_id: fromStage?.id || null,
        from_stage_name: fromStage?.name || 'Sem etapa',
        to_stage_id: targetStage.id,
        to_stage_name: targetStage.name,
        moved_by: ctx.user.id,
        moved_by_label: ctx.user.email || 'Usuário',
        reason: extra.reason || null,
        moved_at: nowIso
      })
    });

    await B.rest('crm_lead_activities?select=*', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        organization_id: ctx.org.id,
        customer_id: lead.id,
        activity_type: 'stage_change',
        title: `Etapa alterada: ${fromStage?.name || 'Início'} → ${targetStage.name}`,
        description: extra.reason || null,
        status: 'done',
        completed_at: nowIso,
        created_by: ctx.user.id,
        created_by_label: ctx.user.email || 'Usuário'
      })
    });

    await B.refreshView();
    B.toast(`Lead movido para "${targetStage.name}".`);
  }

  function openQuickMoveModal(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const lead = (ctx.customers || []).find(c => String(c.id) === String(leadId));
    if (!lead) return;
    const { stages } = getActiveFunnelAndStages(ctx);
    B.openModal(`Mover "${B.esc(lead.name)}"`, 'Selecione a nova etapa no funil de vendas.', `
      <div class="field"><label>Nova etapa *</label>
        <select id="crmQuickStageSel">
          ${stages.map(s => `<option value="${B.esc(s.id)}" ${String(s.id) === String(lead.stage_id) ? 'selected' : ''}>${s.position}. ${B.esc(s.name)}</option>`).join('')}
        </select>
      </div>
    `, async () => {
      const targetId = document.getElementById('crmQuickStageSel').value;
      if (targetId && targetId !== String(lead.stage_id)) {
        setTimeout(() => requestMoveLeadToStage(leadId, targetId), 60);
      }
    });
  }

  // --------------------------------------------------------------------------
  // 5. CADASTRO MANUAL (COM DETECÇÃO DE DUPLICADO) E FICHA 360° DO LEAD
  // --------------------------------------------------------------------------
  function openNewLeadModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const { funnel, stages } = getActiveFunnelAndStages(ctx);
    const devOpts = `<option value="">Nenhum</option>` + (ctx.deals || []).map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
    const memberOpts = (ctx.members || []).map(m => `<option value="${esc(m.user_id)}" ${String(m.user_id) === String(ctx.user.id) ? 'selected' : ''}>${esc(m.full_name || m.email || m.user_id)}</option>`).join('');

    B.openModal('Novo Lead no CRM', 'Duplicados por telefone (DDI/DDD) ou e-mail são detectados e unificados automaticamente.', `
      <div class="grid">
        <div class="field col6"><label>Nome completo *</label><input id="nlName" required placeholder="Ex.: João da Silva"></div>
        <div class="field col3"><label>Telefone / WhatsApp</label><input id="nlPhone" placeholder="(11) 99999-0000"></div>
        <div class="field col3"><label>E-mail</label><input id="nlEmail" type="email" placeholder="cliente@email.com"></div>
        <div class="field col4"><label>Origem *</label>
          <select id="nlSource">${Object.entries(SOURCE_LABELS).map(([k, v]) => `<option value="${k}" ${k === 'manual' ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div>
        <div class="field col4"><label>Etapa inicial</label>
          <select id="nlStage">${stages.filter(s => s.stage_type === 'normal').map(s => `<option value="${esc(s.id)}">${s.position}. ${esc(s.name)}</option>`).join('')}</select>
        </div>
        <div class="field col4"><label>Responsável</label><select id="nlOwner">${memberOpts}</select></div>
        <div class="field col5"><label>Empreendimento de interesse</label><select id="nlDev">${devOpts}</select></div>
        <div class="field col4"><label>Tipo de unidade</label><input id="nlUnitType" placeholder="Lote 300m², Casa 3 dorms..."></div>
        <div class="field col3"><label>Valor estimado (R$)</label><input id="nlVal" value="0,00"></div>
        <div class="field col4"><label>Forma de pagamento</label><input id="nlPayPref" placeholder="Entrada + 120x, FGTS, À vista"></div>
        <div class="field col4"><label>Campanha (opcional)</label><input id="nlCamp" placeholder="Ex.: Lançamento Q4"></div>
        <div class="field col4"><label>Tags (separadas por vírgula)</label><input id="nlTags" placeholder="Quente, FGTS"></div>
        <div class="field col12"><label>Observações</label><textarea id="nlNotes" rows="2" placeholder="Interesse, horários de contato, perfil..."></textarea></div>
        <div class="field col12"><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="nlConsent" checked style="width:auto;height:auto"> Lead forneceu consentimento LGPD / opt-in para contato</label></div>
      </div>
    `, async () => {
      const name = document.getElementById('nlName').value.trim();
      const phone = document.getElementById('nlPhone').value.trim();
      const email = document.getElementById('nlEmail').value.trim();
      if (name.length < 2) throw Error('Informe o nome do lead.');
      if (!phone && !email) throw Error('Informe pelo menos um telefone ou e-mail.');

      const assignedId = document.getElementById('nlOwner').value || ctx.user.id;
      const member = (ctx.members || []).find(m => String(m.user_id) === String(assignedId));
      const tags = document.getElementById('nlTags').value.split(',').map(x => x.trim()).filter(Boolean);

      const res = await B.rest('rpc/upsert_crm_lead', {
        method: 'POST',
        body: JSON.stringify({
          p_organization_id: ctx.org.id,
          p_name: name,
          p_phone: phone || null,
          p_email: email || null,
          p_source_channel: document.getElementById('nlSource').value,
          p_development_id: document.getElementById('nlDev').value || null,
          p_funnel_id: funnel?.id || null,
          p_stage_id: document.getElementById('nlStage').value || null,
          p_assigned_to: assignedId,
          p_owner_label: member?.full_name || member?.email || 'Equipe',
          p_unit_type_interest: document.getElementById('nlUnitType').value.trim() || null,
          p_estimated_value: B.roundMoneyHalfUp(B.val(document.getElementById('nlVal').value)),
          p_payment_preference: document.getElementById('nlPayPref').value.trim() || null,
          p_campaign_name: document.getElementById('nlCamp').value.trim() || null,
          p_tags: tags,
          p_notes: document.getElementById('nlNotes').value.trim() || null,
          p_lgpd_consent: document.getElementById('nlConsent').checked,
          p_opt_in_whatsapp: document.getElementById('nlConsent').checked
        })
      });
      await B.refreshView();
      B.toast(res?.deduplicated ? 'Duplicado detectado! Nova interação vinculada ao lead existente.' : 'Lead cadastrado no funil com sucesso!');
    }, { wide: true });
  }

  function openLeadDetailModal(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc, currency } = B;
    const lead = (ctx.customers || []).find(c => String(c.id) === String(leadId));
    if (!lead) { B.toast('Lead não encontrado.'); return; }

    const canWrite = canWriteCrm(ctx);
    const isAdmin = canAdminCrm(ctx);
    const canExportLgpd = canManageTeamCrm(ctx);
    const { stages } = getActiveFunnelAndStages(ctx);
    const devOpts = `<option value="">Nenhum</option>` + (ctx.deals || []).map(d => `<option value="${esc(d.id)}" ${String(d.id) === String(lead.development_id) ? 'selected' : ''}>${esc(d.name)}</option>`).join('');
    const memberOpts = (ctx.members || []).map(m => `<option value="${esc(m.user_id)}" ${String(m.user_id) === String(lead.assigned_to) ? 'selected' : ''}>${esc(m.full_name || m.email || m.user_id)}</option>`).join('');
    const customDefs = (ctx.crmCustomFields || []).filter(f => f.active !== false);

    // Linha do tempo única: mensagens + atividades + histórico de etapas + simulações + propostas + reservas
    const acts = (ctx.crmActivities || []).filter(a => String(a.customer_id) === String(lead.id));
    const sims = (ctx.simulations || []).filter(s => String(s.customer_id) === String(lead.id));
    const simIds = new Set(sims.map(s => String(s.id)));
    const props = (ctx.proposals || []).filter(p => simIds.has(String(p.simulation_id)));
    const resvs = (ctx.reservations || []).filter(r => String(r.customer_id) === String(lead.id));
    const msgs = (ctx.crmMessages || []).filter(m => String(m.customer_id) === String(lead.id)).slice(-15);
    const timeline = [
      ...acts.map(a => ({ at: a.created_at, icon: ACTIVITY_ICONS[a.activity_type] || '✅', title: a.title, desc: a.description, meta: `${a.created_by_label || 'Sistema'} · ${a.status === 'done' ? 'Concluído' : a.due_at ? 'Prazo ' + fmtDateTimeBr(a.due_at) : 'Pendente'}` })),
      ...msgs.map(m => ({ at: m.sent_at || m.created_at, icon: '💬', title: `${m.direction === 'inbound' ? 'Mensagem recebida' : 'Mensagem enviada'} (${m.message_type})`, desc: m.body_text, meta: `${m.sender_label || 'Chat'} · ${m.delivery_status || 'sent'}` })),
      ...sims.map(s => ({ at: s.created_at, icon: '▦', title: `Simulação ${s.method_code} (${currency(s.property_value)})`, desc: `Financiado: ${currency(s.financed_amount)} · 1ª parcela: ${currency(s.first_payment)}`, meta: 'Simulador CalcuLar' })),
      ...props.map(p => ({ at: p.created_at, icon: '◇', title: `Proposta (${p.status}): ${p.title || 'Proposta comercial'}`, desc: p.notes || '', meta: 'Propostas CalcuLar' })),
      ...resvs.map(r => ({ at: r.created_at, icon: '⏳', title: `Solicitação de Reserva (${r.status})`, desc: `Protocolo: ${r.protocol_code || r.protocol || r.id}`, meta: 'Solicitações e Reservas' }))
    ].sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));

    const html = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
        ${canWrite ? `<button type="button" class="btn small primary" id="ldScheduleVisitBtn">📅 Agendar / Remarcar Visita</button>` : ''}
        ${canWrite ? `<button type="button" class="btn small" id="ldAddTaskBtn">＋ Tarefa</button>` : ''}
        ${canWrite ? `<button type="button" class="btn small" id="ldAddNoteBtn">📝 Anotação / Ligação</button>` : ''}
        ${canWrite ? `<button type="button" class="btn small" id="ldOpenSimBtn">▦ Simular para este Lead</button>` : ''}
        ${canWrite ? `<button type="button" class="btn small" id="ldAttachSimBtn">📎 Anexar Simulação</button>` : ''}
        ${canWrite ? `<button type="button" class="btn small" id="ldOpenResvBtn">⏳ Solicitar Reserva</button>` : ''}
        <button type="button" class="btn small" id="ldOpenChatBtn">💬 Conversa</button>
        ${canExportLgpd ? `<button type="button" class="btn small" id="ldLgpdExport">🔒 Exportar LGPD</button>` : ''}
        ${isAdmin ? `<button type="button" class="btn small danger" id="ldLgpdAnon">🗑 Anonimizar</button>` : ''}
      </div>

      <div class="grid">
        <div class="field col5"><label>Nome *</label><input id="ldName" value="${esc(lead.name || '')}"></div>
        <div class="field col4"><label>Telefone / WhatsApp</label><input id="ldPhone" value="${esc(lead.phone || '')}"></div>
        <div class="field col3"><label>E-mail</label><input id="ldEmail" value="${esc(lead.email || '')}"></div>
        <div class="field col4"><label>Etapa atual</label>
          <select id="ldStage">${stages.map(s => `<option value="${esc(s.id)}" ${String(s.id) === String(lead.stage_id) ? 'selected' : ''}>${s.position}. ${esc(s.name)}</option>`).join('')}</select>
        </div>
        <div class="field col4"><label>Responsável</label><select id="ldOwner">${memberOpts}</select></div>
        <div class="field col4"><label>Empreendimento</label><select id="ldDev">${devOpts}</select></div>
        <div class="field col4"><label>Tipo de unidade</label><input id="ldUnitType" value="${esc(lead.unit_type_interest || '')}"></div>
        <div class="field col4"><label>Valor estimado (R$)</label><input id="ldVal" value="${Number(lead.estimated_value || 0).toFixed(2).replace('.', ',')}"></div>
        <div class="field col4"><label>Forma de pagamento</label><input id="ldPayPref" value="${esc(lead.payment_preference || '')}"></div>
        <div class="field col4"><label>Origem</label>
          <select id="ldSource">${Object.entries(SOURCE_LABELS).map(([k, v]) => `<option value="${k}" ${(lead.source_channel || 'manual') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div>
        <div class="field col4"><label>Campanha / Anúncio</label><input id="ldCamp" value="${esc(lead.campaign_name || '')}"></div>
        <div class="field col4"><label>Tags (vírgula)</label><input id="ldTags" value="${esc((lead.tags || []).join(', '))}"></div>
        ${customDefs.map(cf => {
          const curVal = (lead.custom_fields || {})[cf.field_key] ?? '';
          if (cf.field_type === 'select') {
            return `<div class="field col4"><label>${esc(cf.label)}</label><select data-cf-key="${esc(cf.field_key)}"><option value="">—</option>${(cf.options || []).map(o => `<option value="${esc(o)}" ${String(o) === String(curVal) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></div>`;
          }
          return `<div class="field col4"><label>${esc(cf.label)}</label><input data-cf-key="${esc(cf.field_key)}" type="${cf.field_type === 'number' ? 'number' : cf.field_type === 'date' ? 'date' : 'text'}" value="${esc(curVal)}"></div>`;
        }).join('')}
        <div class="field col12"><label>Anotações gerais</label><textarea id="ldNotes" rows="2">${esc(lead.notes || '')}</textarea></div>
      </div>

      <div class="message" style="margin:10px 0;font-size:12px">
        <b>LGPD:</b> Base legal <code>${esc(lead.lgpd_legal_basis || 'consentimento')}</code> · Consentimento: ${lead.lgpd_consent_at ? fmtDateTimeBr(lead.lgpd_consent_at) : 'Não registrado'} · Opt-in WhatsApp: <b>${lead.opt_in_whatsapp ? 'Sim' : 'Não'}</b>${lead.opt_out_at ? ` · <span style="color:#dc2626">Opt-out em ${fmtDateTimeBr(lead.opt_out_at)}</span>` : ''}
      </div>

      <h3 style="margin:14px 0 8px;font-size:14px">Linha do Tempo Unificada (${timeline.length})</h3>
      <div class="crm-timeline">
        ${timeline.length ? timeline.map(item => `
          <div class="crm-tl-item">
            <strong>${item.icon} ${esc(item.title)}</strong>
            ${item.desc ? `<div>${esc(item.desc)}</div>` : ''}
            <small>${fmtDateTimeBr(item.at)} · ${esc(item.meta)}</small>
          </div>
        `).join('') : '<div class="empty">Nenhuma interação registrada ainda.</div>'}
      </div>
    `;

    B.openModal(`Ficha do Lead · ${lead.name}`, `Criado em ${fmtDateTimeBr(lead.created_at)} · ${SOURCE_LABELS[lead.source_channel || 'manual'] || lead.source || 'Manual'}`, html, async () => {
      if (!canWrite) return;
      const newStageId = document.getElementById('ldStage').value;
      const assignedId = document.getElementById('ldOwner').value || lead.assigned_to;
      const member = (ctx.members || []).find(m => String(m.user_id) === String(assignedId));
      const cfObj = { ...(lead.custom_fields || {}) };
      document.querySelectorAll('[data-cf-key]').forEach(el => { cfObj[el.dataset.cfKey] = el.value; });

      await B.rest(`customers?id=eq.${encodeURIComponent(lead.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          name: document.getElementById('ldName').value.trim() || lead.name,
          phone: document.getElementById('ldPhone').value.trim() || null,
          phone_normalized: normalizePhone(document.getElementById('ldPhone').value.trim()),
          email: normalizeEmail(document.getElementById('ldEmail').value.trim()),
          assigned_to: assignedId,
          owner_label: member?.full_name || member?.email || lead.owner_label,
          development_id: document.getElementById('ldDev').value || null,
          unit_type_interest: document.getElementById('ldUnitType').value.trim() || null,
          estimated_value: B.roundMoneyHalfUp(B.val(document.getElementById('ldVal').value)),
          payment_preference: document.getElementById('ldPayPref').value.trim() || null,
          source_channel: document.getElementById('ldSource').value,
          source: SOURCE_LABELS[document.getElementById('ldSource').value] || 'Manual',
          campaign_name: document.getElementById('ldCamp').value.trim() || null,
          tags: document.getElementById('ldTags').value.split(',').map(x => x.trim()).filter(Boolean),
          notes: document.getElementById('ldNotes').value.trim() || null,
          custom_fields: cfObj,
          last_interaction_at: new Date().toISOString()
        })
      });

      if (assignedId && String(assignedId) !== String(lead.assigned_to || '')) {
        await window.__CALCULAR_GOOGLE_CALENDAR__?.handleLeadBrokerChanged?.(
          lead,
          lead.assigned_to,
          assignedId,
          member?.full_name || member?.email || 'Corretor'
        );
      }

      if (newStageId && String(newStageId) !== String(lead.stage_id)) {
        setTimeout(() => requestMoveLeadToStage(lead.id, newStageId), 60);
      } else {
        await B.refreshView();
        B.toast('Dados do lead atualizados.');
      }
    }, { wide: true });

    setTimeout(() => {
      const btnVisit = document.getElementById('ldScheduleVisitBtn');
      if (btnVisit) btnVisit.onclick = () => window.__CALCULAR_GOOGLE_CALENDAR__?.openScheduleVisitModal?.(lead.id);
      const btnTask = document.getElementById('ldAddTaskBtn');
      if (btnTask) btnTask.onclick = () => openActivityModal(lead.id, 'task');
      const btnNote = document.getElementById('ldAddNoteBtn');
      if (btnNote) btnNote.onclick = () => openActivityModal(lead.id, 'note');
      const btnSim = document.getElementById('ldOpenSimBtn');
      if (btnSim) btnSim.onclick = () => window.__CALCULAR_CRM_PHASE5__?.openLeadInSimulator(lead.id);
      const btnAttSim = document.getElementById('ldAttachSimBtn');
      if (btnAttSim) btnAttSim.onclick = () => window.__CALCULAR_CRM_PHASE5__?.openAttachSimulationModal(lead.id);
      const btnResv = document.getElementById('ldOpenResvBtn');
      if (btnResv) btnResv.onclick = () => window.__CALCULAR_CRM_PHASE5__?.openCreateReservationForLeadModal(lead.id);
      const btnChat = document.getElementById('ldOpenChatBtn');
      if (btnChat) btnChat.onclick = () => window.__CALCULAR_CRM_INBOX__?.openConversationByLead(lead.id);
      const btnExp = document.getElementById('ldLgpdExport');
      if (btnExp) btnExp.onclick = () => exportLeadLgpdJson(lead);
      const btnAnon = document.getElementById('ldLgpdAnon');
      if (btnAnon) btnAnon.onclick = async () => {
        if (!confirm(`Confirmar anonimização LGPD de "${lead.name}"? Nome, telefone, e-mail e observações serão apagados permanentemente.`)) return;
        await window.__CALCULAR_GOOGLE_CALENDAR__?.handleLeadDeletedOrAnonymized?.(lead, 'Lead anonimizado (LGPD)');
        await B.rest('rpc/anonymize_crm_lead_lgpd', {
          method: 'POST',
          body: JSON.stringify({ p_organization_id: ctx.org.id, p_customer_id: lead.id, p_reason: 'Solicitação do titular via CRM' })
        });
        document.getElementById('modalClose')?.click();
        await B.refreshView();
        B.toast('Dados pessoais anonimizados conforme LGPD e registrados na auditoria.');
      };
    }, 30);
  }

  function exportLeadLgpdJson(lead) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const payload = {
      exported_at: new Date().toISOString(),
      organization: ctx.org?.name,
      lead,
      stage_history: (ctx.crmStageHistory || []).filter(h => String(h.customer_id) === String(lead.id)),
      activities: (ctx.crmActivities || []).filter(a => String(a.customer_id) === String(lead.id))
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lgpd_lead_${lead.id}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    B.toast('Dossiê LGPD exportado em JSON.');
  }

  // --------------------------------------------------------------------------
  // 6. TAREFAS, VISITAS, LIGAÇÕES E ANOTAÇÕES
  // --------------------------------------------------------------------------
  function openActivityModal(leadId, defaultType = 'task') {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const leads = filterLeadsByRole(ctx.customers || [], ctx);
    const leadOpts = leads.map(l => `<option value="${esc(l.id)}" ${String(l.id) === String(leadId) ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
    const memberOpts = (ctx.members || []).map(m => `<option value="${esc(m.user_id)}" ${String(m.user_id) === String(ctx.user.id) ? 'selected' : ''}>${esc(m.full_name || m.email || m.user_id)}</option>`).join('');
    const defaultDue = `${B.getBrasiliaDateIso()}T15:00`;

    B.openModal('Nova Atividade / Agendamento', 'Registre tarefa, visita ao plantão, ligação ou anotação na linha do tempo.', `
      <div class="grid">
        <div class="field col6"><label>Lead *</label><select id="actLead">${leadOpts}</select></div>
        <div class="field col6"><label>Tipo *</label>
          <select id="actType">
            <option value="task" ${defaultType === 'task' ? 'selected' : ''}>✅ Tarefa</option>
            <option value="visit" ${defaultType === 'visit' ? 'selected' : ''}>📍 Agendar Visita</option>
            <option value="call" ${defaultType === 'call' ? 'selected' : ''}>📞 Ligação</option>
            <option value="message">💬 Enviar Mensagem</option>
            <option value="proposal">📄 Enviar Proposta</option>
            <option value="note" ${defaultType === 'note' ? 'selected' : ''}>📝 Anotação (concluída)</option>
          </select>
        </div>
        <div class="field col12"><label>Título *</label><input id="actTitle" placeholder="Ex.: Visita ao loteamento com família / Ligar para apresentar simulação"></div>
        <div class="field col6"><label>Data e horário</label><input id="actDue" type="datetime-local" value="${defaultDue}"></div>
        <div class="field col6"><label>Responsável</label><select id="actOwner">${memberOpts}</select></div>
        <div class="field col12"><label>Descrição / Detalhes</label><textarea id="actDesc" rows="2"></textarea></div>
      </div>
    `, async () => {
      const cid = document.getElementById('actLead').value;
      const type = document.getElementById('actType').value;
      const title = document.getElementById('actTitle').value.trim();
      if (!cid || !title) throw Error('Selecione o lead e informe o título da atividade.');
      const assignedId = document.getElementById('actOwner').value || ctx.user.id;
      const member = (ctx.members || []).find(m => String(m.user_id) === String(assignedId));
      const dueRaw = document.getElementById('actDue').value;
      const isNote = type === 'note';

      await B.rest('crm_lead_activities?select=*', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({
          organization_id: ctx.org.id,
          customer_id: cid,
          activity_type: type,
          title,
          description: document.getElementById('actDesc').value.trim() || null,
          due_at: dueRaw ? new Date(dueRaw).toISOString() : null,
          status: isNote ? 'done' : 'pending',
          completed_at: isNote ? new Date().toISOString() : null,
          assigned_to: assignedId,
          assigned_label: member?.full_name || member?.email || 'Equipe',
          created_by: ctx.user.id,
          created_by_label: ctx.user.email || 'Usuário'
        })
      });
      await B.refreshView();
      B.toast('Atividade registrada na linha do tempo!');
    });
  }

  // --------------------------------------------------------------------------
  // 7. GERENCIADOR DE FUNIS, ETAPAS EDITÁVEIS E CAMPOS PERSONALIZADOS
  // --------------------------------------------------------------------------
  function openFunnelManagerModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    if (!canAdminCrm(ctx)) { B.toast('Somente proprietários e administradores configuram funis e etapas.'); return; }
    const { esc } = B;
    const { funnels, funnel, stages } = getActiveFunnelAndStages(ctx);
    const devOpts = `<option value="">Geral da empresa</option>` + (ctx.deals || []).map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');

    const html = `
      <div class="card cardpad" style="margin-bottom:12px">
        <h3 style="margin:0 0 8px;font-size:14px">Criar novo funil (ex.: por empreendimento)</h3>
        <div class="grid">
          <div class="field col5"><label>Nome do funil</label><input id="nfName" placeholder="Ex.: Lançamento Parque das Flores"></div>
          <div class="field col4"><label>Empreendimento (opcional)</label><select id="nfDev">${devOpts}</select></div>
          <div class="field col3" style="display:flex;align-items:flex-end"><button type="button" class="btn primary" id="btnCreateFunnel" style="width:100%">＋ Criar Funil</button></div>
        </div>
      </div>

      <div class="card cardpad" style="margin-bottom:12px">
        <h3 style="margin:0 0 8px;font-size:14px">Etapas do funil: ${esc(funnel?.name || '—')}</h3>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Ordem</th><th>Nome da Etapa</th><th>Tipo</th><th>Cor</th><th>Alerta (dias)</th><th>Ações</th></tr></thead>
            <tbody>
              ${stages.map((s, idx) => `
                <tr>
                  <td>${s.position}</td>
                  <td><input data-st-name="${esc(s.id)}" value="${esc(s.name)}" style="height:32px;padding:0 8px"></td>
                  <td><span class="mini">${s.stage_type === 'won' ? 'Ganho' : s.stage_type === 'lost' ? 'Perdido' : 'Normal'}</span></td>
                  <td><input type="color" data-st-color="${esc(s.id)}" value="${esc(s.color || '#2563eb')}" style="width:36px;height:30px;padding:2px"></td>
                  <td><input type="number" min="1" max="365" data-st-days="${esc(s.id)}" value="${Number(s.stagnant_days || 5)}" style="width:68px;height:32px;padding:0 6px"></td>
                  <td>
                    <div style="display:flex;gap:4px">
                      <button type="button" class="btn small" data-st-up="${esc(s.id)}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                      <button type="button" class="btn small" data-st-down="${esc(s.id)}" ${idx === stages.length - 1 ? 'disabled' : ''}>↓</button>
                      <button type="button" class="btn small" data-st-save="${esc(s.id)}">Salvar</button>
                      ${s.stage_type === 'normal' ? `<button type="button" class="btn small danger" data-st-arch="${esc(s.id)}">Arquivar</button>` : ''}
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        <div class="grid" style="margin-top:10px">
          <div class="field col5"><label>Nova etapa</label><input id="nsName" placeholder="Ex.: Análise de crédito"></div>
          <div class="field col3"><label>Cor</label><input id="nsColor" type="color" value="#0891b2"></div>
          <div class="field col4" style="display:flex;align-items:flex-end"><button type="button" class="btn" id="btnAddStage" style="width:100%">＋ Adicionar Etapa</button></div>
        </div>
      </div>

      <div class="card cardpad">
        <h3 style="margin:0 0 8px;font-size:14px">Funis existentes (${funnels.length})</h3>
        <div class="mini">${funnels.map(f => `• <b>${esc(f.name)}</b> ${f.is_default ? '(Padrão)' : ''}`).join('<br>')}</div>
      </div>
    `;

    B.openModal('Gerenciar Funis e Etapas do CRM', 'Personalize etapas, cores, ordem e crie funis por empreendimento.', html, async () => {}, { wide: true });
    document.getElementById('modalConfirm').textContent = 'Fechar';

    setTimeout(() => {
      const btnCreate = document.getElementById('btnCreateFunnel');
      if (btnCreate) btnCreate.onclick = async () => {
        const name = document.getElementById('nfName').value.trim();
        if (name.length < 2) { B.toast('Informe o nome do novo funil.'); return; }
        const created = await B.rest('crm_funnels?select=*', {
          method: 'POST', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ organization_id: ctx.org.id, name, development_id: document.getElementById('nfDev').value || null, is_default: false, active: true, created_by: ctx.user.id })
        });
        const newFunnel = Array.isArray(created) ? created[0] : created;
        if (newFunnel?.id) {
          const stagesPayload = DEFAULT_STAGES_SPEC.map(s => ({ organization_id: ctx.org.id, funnel_id: newFunnel.id, ...s, created_by: ctx.user.id }));
          await B.rest('crm_funnel_stages?select=*', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(stagesPayload) });
          uiState.funnelId = newFunnel.id;
        }
        await B.refreshView();
        B.toast(`Funil "${name}" criado com as 10 etapas padrão!`);
        openFunnelManagerModal();
      };

      const btnAddStage = document.getElementById('btnAddStage');
      if (btnAddStage && funnel) btnAddStage.onclick = async () => {
        const name = document.getElementById('nsName').value.trim();
        if (name.length < 2) { B.toast('Informe o nome da nova etapa.'); return; }
        const nextPos = stages.length ? Math.max(...stages.map(s => Number(s.position))) + 1 : 1;
        await B.rest('crm_funnel_stages?select=*', {
          method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            organization_id: ctx.org.id, funnel_id: funnel.id, name,
            slug: slugify(name) + '_' + Date.now().toString().slice(-3),
            position: nextPos, stage_type: 'normal',
            color: document.getElementById('nsColor').value || '#0891b2',
            stagnant_days: 5, created_by: ctx.user.id
          })
        });
        await B.refreshView();
        B.toast(`Etapa "${name}" adicionada!`);
        openFunnelManagerModal();
      };

      document.querySelectorAll('[data-st-save]').forEach(b => b.onclick = async () => {
        const sid = b.dataset.stSave;
        const name = document.querySelector(`[data-st-name="${sid}"]`).value.trim();
        const color = document.querySelector(`[data-st-color="${sid}"]`).value;
        const days = Math.max(1, Number(document.querySelector(`[data-st-days="${sid}"]`).value || 5));
        await B.rest(`crm_funnel_stages?id=eq.${encodeURIComponent(sid)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ name, color, stagnant_days: days })
        });
        await B.refreshView();
        B.toast('Etapa atualizada.');
      });

      const swapPos = async (idxA, idxB) => {
        const a = stages[idxA], b = stages[idxB];
        if (!a || !b) return;
        await B.rest(`crm_funnel_stages?id=eq.${encodeURIComponent(a.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ position: b.position }) });
        await B.rest(`crm_funnel_stages?id=eq.${encodeURIComponent(b.id)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ position: a.position }) });
        await B.refreshView();
        openFunnelManagerModal();
      };
      document.querySelectorAll('[data-st-up]').forEach(b => b.onclick = () => { const i = stages.findIndex(s => s.id === b.dataset.stUp); if (i > 0) swapPos(i, i - 1); });
      document.querySelectorAll('[data-st-down]').forEach(b => b.onclick = () => { const i = stages.findIndex(s => s.id === b.dataset.stDown); if (i >= 0 && i < stages.length - 1) swapPos(i, i + 1); });
      document.querySelectorAll('[data-st-arch]').forEach(b => b.onclick = async () => {
        if (!confirm('Arquivar esta etapa? Os leads já existentes serão preservados.')) return;
        await B.rest(`crm_funnel_stages?id=eq.${encodeURIComponent(b.dataset.stArch)}&organization_id=eq.${encodeURIComponent(ctx.org.id)}`, {
          method: 'PATCH', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ archived_at: new Date().toISOString() })
        });
        await B.refreshView();
        B.toast('Etapa arquivada.');
        openFunnelManagerModal();
      });
    }, 40);
  }

  // --------------------------------------------------------------------------
  // 8. IMPORTAÇÃO EM LOTE (CSV / EXCEL COM MAPEAMENTO E PRÉVIA) + EXPORTAÇÃO
  // --------------------------------------------------------------------------
  function openImportWizardModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc } = B;
    const { funnel } = getActiveFunnelAndStages(ctx);
    let parsedRows = [];
    let headers = [];

    B.openModal('Importar Leads por Planilha (CSV / Excel)', 'Faça upload, mapeie as colunas e confira a prévia antes de importar. Duplicados são unificados automaticamente.', `
      <div class="field"><label>Arquivo (.xlsx, .xls ou .csv)</label><input type="file" id="crmImpFile" accept=".csv,.xlsx,.xls"></div>
      <div id="crmImpMapArea" class="hidden" style="margin-top:12px">
        <h3 style="margin:0 0 8px;font-size:13px">Mapeamento de Colunas</h3>
        <div class="grid">
          <div class="field col4"><label>Nome *</label><select id="mapName"></select></div>
          <div class="field col4"><label>Telefone / WhatsApp</label><select id="mapPhone"></select></div>
          <div class="field col4"><label>E-mail</label><select id="mapEmail"></select></div>
          <div class="field col4"><label>Valor Estimado</label><select id="mapVal"></select></div>
          <div class="field col4"><label>Campanha / Origem</label><select id="mapCamp"></select></div>
          <div class="field col4"><label>Observações</label><select id="mapNotes"></select></div>
        </div>
        <h3 style="margin:10px 0 6px;font-size:13px">Prévia (primeiras 5 linhas)</h3>
        <div class="tablewrap" id="crmImpPreview"></div>
      </div>
    `, async () => {
      if (!parsedRows.length) throw Error('Selecione uma planilha válida antes de importar.');
      const colName = document.getElementById('mapName').value;
      const colPhone = document.getElementById('mapPhone').value;
      const colEmail = document.getElementById('mapEmail').value;
      const colVal = document.getElementById('mapVal').value;
      const colCamp = document.getElementById('mapCamp').value;
      const colNotes = document.getElementById('mapNotes').value;
      if (!colName) throw Error('Mapeie a coluna Nome.');

      let created = 0, merged = 0, skipped = 0;
      for (const r of parsedRows) {
        const name = String(r[colName] || '').trim();
        const phone = colPhone ? String(r[colPhone] || '').trim() : '';
        const email = colEmail ? String(r[colEmail] || '').trim() : '';
        if (name.length < 2 || (!phone && !email)) { skipped++; continue; }
        const res = await B.rest('rpc/upsert_crm_lead', {
          method: 'POST',
          body: JSON.stringify({
            p_organization_id: ctx.org.id,
            p_name: name,
            p_phone: phone || null,
            p_email: email || null,
            p_source_channel: 'importacao',
            p_funnel_id: funnel?.id || null,
            p_estimated_value: colVal ? B.roundMoneyHalfUp(B.val(r[colVal])) : 0,
            p_campaign_name: colCamp ? String(r[colCamp] || '').trim() || null : null,
            p_notes: colNotes ? String(r[colNotes] || '').trim() || null : 'Importado via planilha',
            p_lgpd_consent: true
          })
        });
        if (res?.deduplicated) merged++; else created++;
      }
      await B.refreshView();
      B.toast(`Importação concluída: ${created} novo(s), ${merged} duplicado(s) unificado(s), ${skipped} ignorado(s).`);
    }, { wide: true });

    setTimeout(() => {
      const inp = document.getElementById('crmImpFile');
      if (!inp) return;
      inp.onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const buf = await file.arrayBuffer();
        if (typeof window.XLSX === 'undefined') { B.toast('Biblioteca XLSX não carregada.'); return; }
        const wb = window.XLSX.read(buf, { type: 'array' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        parsedRows = window.XLSX.utils.sheet_to_json(ws, { defval: '' });
        if (!parsedRows.length) { B.toast('Planilha vazia.'); return; }
        headers = Object.keys(parsedRows[0]);

        const opts = '<option value="">— Ignorar —</option>' + headers.map(h => `<option value="${esc(h)}">${esc(h)}</option>`).join('');
        const guess = (re) => headers.find(h => re.test(h)) || '';
        [['mapName', /nome|cliente|lead/i], ['mapPhone', /fone|tel|whats|cel/i], ['mapEmail', /mail/i], ['mapVal', /valor|orcamento|preco/i], ['mapCamp', /campanha|origem|fonte/i], ['mapNotes', /obs|nota|coment/i]].forEach(([id, re]) => {
          const el = document.getElementById(id);
          el.innerHTML = opts;
          el.value = guess(re);
        });

        document.getElementById('crmImpPreview').innerHTML = `<table class="table"><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${parsedRows.slice(0, 5).map(r => `<tr>${headers.map(h => `<td>${esc(r[h])}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
        document.getElementById('crmImpMapArea').classList.remove('hidden');
      };
    }, 30);
  }

  function exportFilteredLeads(format) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { funnel, stages } = getActiveFunnelAndStages(ctx);
    const leads = getFilteredLeads(ctx, funnel, stages);
    const stageMap = new Map(stages.map(s => [String(s.id), s.name]));
    const devMap = new Map((ctx.deals || []).map(d => [String(d.id), d.name]));

    const rows = leads.map(l => ({
      Nome: l.name || '',
      Telefone: l.phone || '',
      Email: l.email || '',
      Origem: SOURCE_LABELS[l.source_channel || 'manual'] || l.source || 'Manual',
      Campanha: l.campaign_name || '',
      Empreendimento: devMap.get(String(l.development_id || '')) || '',
      Etapa: stageMap.get(String(l.stage_id || '')) || '',
      Situacao: l.lead_status || 'open',
      Valor_Estimado: Number(l.estimated_value || 0),
      Responsavel: l.owner_label || '',
      Tags: (l.tags || []).join('; '),
      Criado_Em: l.created_at || ''
    }));

    if (format === 'xlsx' && typeof window.XLSX !== 'undefined') {
      const ws = window.XLSX.utils.json_to_sheet(rows);
      const wb = window.XLSX.utils.book_new();
      window.XLSX.utils.book_append_sheet(wb, ws, 'CRM Leads');
      window.XLSX.writeFile(wb, `calcular_crm_leads_${B.getBrasiliaDateIso()}.xlsx`);
      B.toast(`${rows.length} lead(s) exportados em Excel.`);
      return;
    }

    const cols = Object.keys(rows[0] || { Nome: '', Telefone: '', Email: '' });
    const csv = '\uFEFF' + [cols.join(';'), ...rows.map(r => cols.map(c => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(';'))].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `calcular_crm_leads_${B.getBrasiliaDateIso()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    B.toast(`${rows.length} lead(s) exportados em CSV.`);
  }

  // Conversão direta de inbound_leads (formulário público) para o funil com deduplicação
  async function convertInboundToCrm(inboundLead) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { funnel } = getActiveFunnelAndStages(ctx);
    const res = await B.rest('rpc/upsert_crm_lead', {
      method: 'POST',
      body: JSON.stringify({
        p_organization_id: ctx.org.id,
        p_name: inboundLead.name,
        p_phone: inboundLead.phone || null,
        p_email: inboundLead.email || null,
        p_source_channel: 'formulario_publico',
        p_funnel_id: funnel?.id || null,
        p_notes: 'Convertido a partir do formulário público de captação.',
        p_lgpd_consent: true,
        p_opt_in_whatsapp: Boolean(inboundLead.phone)
      })
    });
    return res;
  }

  async function commitStageMoveDirect(lead, targetStage, reason) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const fromStage = (ctx.crmStages || []).find(s => String(s.id) === String(lead.stage_id));
    await commitStageMove(lead, fromStage, targetStage, {
      lead_status: targetStage.stage_type === 'won' ? 'won' : targetStage.stage_type === 'lost' ? 'lost' : 'open',
      closed_at: null,
      lost_reason: null,
      lost_reason_detail: null,
      reason: reason || 'Atualizado automaticamente'
    });
  }

  window.__CALCULAR_CRM__ = {
    SOURCE_LABELS,
    LOST_REASONS,
    DEFAULT_STAGES_SPEC,
    normalizePhone,
    normalizeEmail,
    findDuplicateLead,
    filterLeadsByRole,
    getDefaultPhase1CrmStore,
    handleLocalRest,
    paint,
    openLeadDetailModal,
    requestMoveLeadToStage,
    commitStageMoveDirect,
    convertInboundToCrm
  };
})();
