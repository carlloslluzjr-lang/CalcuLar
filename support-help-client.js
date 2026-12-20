/* ============================================================================
 * CalcuLar — Fases 4 e 5 (Lado do Cliente):
 * - Botão "?" contextual em todas as telas (artigo da tela + guia rápido);
 * - Central de Dúvidas (filtrada pelo plano, busca, FAQ, avaliação e Assistente
 *   determinístico baseado exclusivamente nos artigos reais da base);
 * - Suporte ao Cliente (Chamados com contexto automático, validação de anexos
 *   PNG/JPEG/WEBP/PDF <= 10 MB, avaliação pós-fechamento e Chat ao Vivo).
 * ============================================================================ */
(function () {
  'use strict';

  const ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];
  const MAX_BYTES = 10 * 1024 * 1024;

  // Base inicial real espelhando exclusivamente telas existentes no CalcuLar
  const DEFAULT_HELP_CATEGORIES = [
    { id: 'cat-1', slug: 'primeiros-passos', name: 'Primeiros passos e Conta', module_key: 'dashboard', display_order: 1 },
    { id: 'cat-2', slug: 'simulador', name: 'Simulador de Financiamento', module_key: 'simulator', display_order: 2 },
    { id: 'cat-3', slug: 'unidades-mapa', name: 'Unidades, Vendas e Mapa Interativo', module_key: 'units', display_order: 3 },
    { id: 'cat-4', slug: 'reservas-contratos', name: 'Reservas, Documentos e Contratos', module_key: 'reservations', display_order: 4 },
    { id: 'cat-5', slug: 'midias', name: 'Mídias dos Empreendimentos', module_key: 'media', display_order: 5 },
    { id: 'cat-6', slug: 'crm-conversas', name: 'CRM, Funil e WhatsApp / Instagram', module_key: 'crm', display_order: 6 },
    { id: 'cat-7', slug: 'financeiro', name: 'Financeiro, Boletos, DIMOB e EFD', module_key: 'finance', display_order: 7 },
    { id: 'cat-8', slug: 'planos-cobranca', name: 'Planos CalcuLar e Mercado Pago', module_key: 'plans', display_order: 8 }
  ];

  const DEFAULT_HELP_ARTICLES = [
    {
      id: 'art-1', category_id: 'cat-1', slug: 'primeiros-passos-visao-geral',
      title: 'Primeiros passos no CalcuLar: empresa, equipe e atalhos',
      summary: 'Como navegar pela barra lateral, usar Ctrl+K, personalizar sua empresa e convidar sua equipe.',
      body_markdown: '1. Na tela Visão geral acompanhe o resumo da operação.\n2. Use Ctrl+K (ou o botão Buscar) para pular direto para qualquer módulo.\n3. Em Configuração > Configurações personalize nome, cor e logotipo.\n4. Em Usuários e equipe convide gerentes, corretores e visualizadores com papéis separados.',
      faq_json: [
        { q: 'Posso usar tema claro ou escuro?', a: 'Sim. Alterne no topo da tela entre Claro, Escuro ou Sistema.' },
        { q: 'Esqueci minha senha, como recuperar?', a: 'Na tela de login clique em "Esqueci minha senha" para receber um link seguro de redefinição.' }
      ],
      context_views: ['dashboard', 'profile', 'team', 'settings', 'branches'],
      visible_plans: ['corretor', 'empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 142, helpful_yes: 38, helpful_no: 2
    },
    {
      id: 'art-2', category_id: 'cat-2', slug: 'como-usar-o-simulador',
      title: 'Como simular financiamentos (SAC, Price, SACOQ e Multi-banco)',
      summary: 'Simule imóveis, casas, terrenos e loteamentos com correção monetária e gere propostas.',
      body_markdown: '1. Abra Operação > Simulador e escolha o produto (Casa, Imóvel, Terreno, Loteamento ou Comercial).\n2. Selecione um banco cadastrado ou uma tabela própria configurada em Taxas e métodos.\n3. Informe valor, entrada, prazo, taxa e índice de correção (IPCA, IGPM, INCC, TR ou sem índice).\n4. Gere a memória de cálculo e salve como Proposta para o cliente.',
      faq_json: [
        { q: 'O simulador suporta SACOQ?', a: 'Sim, além de SAC, Price e modalidades indexadas.' }
      ],
      context_views: ['simulator', 'rates', 'proposals'],
      visible_plans: ['corretor', 'empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 215, helpful_yes: 54, helpful_no: 1
    },
    {
      id: 'art-3', category_id: 'cat-3', slug: 'espelho-de-vendas-e-mapa-interativo',
      title: 'Espelho de vendas ao vivo, preços e Mapa Interativo de lotes',
      summary: 'Gerencie disponibilidade em tempo real, importação de mapas e vitrine pública.',
      body_markdown: '1. Cadastre projetos em Empreendimentos e tabelas em Preços e Regras.\n2. Em Unidades e Vendas acompanhe disponibilidade por quadra/lote com trava de atendimento de 15 min.\n3. No Mapa Interativo importe plantas e vincule polígonos de lotes à disponibilidade ao vivo.',
      faq_json: [
        { q: 'A página pública de disponibilidade expõe dados de compradores?', a: 'Não. Exibe apenas disponibilidade e condições comerciais autorizadas.' }
      ],
      context_views: ['units', 'developments', 'pricing'],
      visible_plans: ['empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 118, helpful_yes: 29, helpful_no: 2
    },
    {
      id: 'art-4', category_id: 'cat-4', slug: 'reservas-documentos-e-contratos',
      title: 'Fluxo de solicitações, reservas com documentos e contratos',
      summary: 'Aprove reservas, confira documentos enviados pelo cliente e preencha contratos automaticamente.',
      body_markdown: '1. Em Solicitações e Reservas revise pedidos recebidos e aprove ou recuse.\n2. Documentos do cliente ficam armazenados em área privada auditada.\n3. Em Contratos use modelos da empresa para preencher automaticamente dados do cliente e da unidade.',
      faq_json: [],
      context_views: ['reservations', 'contracts'],
      visible_plans: ['empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 89, helpful_yes: 21, helpful_no: 1
    },
    {
      id: 'art-5', category_id: 'cat-5', slug: 'gestao-de-midias-empreendimentos',
      title: 'Gestão de mídias dos empreendimentos',
      summary: 'Organize fotos, plantas e materiais comerciais de cada empreendimento.',
      body_markdown: '1. Acesse Operação > Mídias.\n2. Escolha o empreendimento e adicione imagens ou materiais.\n3. Defina a ordem de apresentação para sua equipe.',
      faq_json: [],
      context_views: ['media'],
      visible_plans: ['empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 44, helpful_yes: 12, helpful_no: 0
    },
    {
      id: 'art-6', category_id: 'cat-6', slug: 'crm-funil-whatsapp-e-instagram',
      title: 'CRM, Funil de vendas, WhatsApp API Oficial e Instagram Direct',
      summary: 'Acompanhe leads, mova etapas do funil e centralize atendimentos oficiais.',
      body_markdown: '1. Em Clientes e leads centralize cadastros do site, captação e Meta Lead Ads.\n2. Em CRM / Funil acompanhe etapas, atividades e distribuição entre corretores.\n3. Em Integrações conecte WhatsApp Cloud API oficial e Instagram (planos Empresas e Master) para responder em Conversas.',
      faq_json: [
        { q: 'O plano Corretor tem WhatsApp API oficial?', a: 'Não. WhatsApp API oficial e Instagram fazem parte dos planos Empresas e Master.' }
      ],
      context_views: ['crm', 'crmInbox', 'customers', 'crmIntegrations'],
      visible_plans: ['corretor', 'empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 164, helpful_yes: 41, helpful_no: 3
    },
    {
      id: 'art-7', category_id: 'cat-7', slug: 'modulo-financeiro-boletos-dimob-efd',
      title: 'Financeiro: fluxo de caixa, boletos bancários, DIMOB e EFD',
      summary: 'Contas a pagar/receber, emissão e conciliação de boletos e obrigações fiscais.',
      body_markdown: '1. O menu Financeiro é visível apenas para Proprietário, Administrador ou perfil Financeiro.\n2. Controle fluxo de caixa, contas a pagar com aprovação e centros de custo.\n3. Em Contas a receber e Boletos gerencie parcelas, reajustes e remessa/retorno bancário.\n4. Em Fiscal e contábil gere declarações DIMOB e EFD-Contribuições.',
      faq_json: [],
      context_views: ['financeCashflow', 'financeReceivables', 'financePayables', 'financeCostCenters', 'financeFiscal', 'financeSetup'],
      visible_plans: ['empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 95, helpful_yes: 24, helpful_no: 1
    },
    {
      id: 'art-8', category_id: 'cat-8', slug: 'planos-mercado-pago-e-inadimplencia',
      title: 'Planos CalcuLar, Mercado Pago, Nota Fiscal e inadimplência',
      summary: '3 dias grátis, pagamento via Mercado Pago (Cartão, Pix e Boleto), NFS-e e régua de atraso.',
      body_markdown: '1. Em Configuração > Planos CalcuLar acompanhe seu plano, consumo de limites e faturas.\n2. Teste gratuito de 3 dias sem precisar cadastrar cartão.\n3. Pagamento em checkout hospedado do Mercado Pago (nenhum dado de cartão fica no CalcuLar).\n4. Inadimplência gradual sem apagar dados: dias 1–2 aviso; dias 3–6 somente leitura; 7º dia+ acesso restrito a Planos até regularizar.\n5. Cancelamento mantém acesso até o fim do período já pago; reembolso integral em até 7 dias (CDC).',
      faq_json: [
        { q: 'Se eu atrasar o pagamento, perco meus dados?', a: 'Não. Nenhum dado é apagado; o acesso retorna integralmente após a regularização.' }
      ],
      context_views: ['plans'],
      visible_plans: ['corretor', 'empresas', 'master'],
      is_public: true, status: 'published', version: 1, views_count: 130, helpful_yes: 33, helpful_no: 0
    }
  ];

  function getLocalSupportHelpStore() {
    const KEY = 'calcular_support_help_local_v1';
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (saved && Array.isArray(saved.articles)) return saved;
    } catch {}
    const now = Date.now();
    const hAgo = (h) => new Date(now - h * 3600000).toISOString();
    const hAhead = (h) => new Date(now + h * 3600000).toISOString();

    const seed = {
      settings: {
        support_hours_json: { tz: 'America/Sao_Paulo', days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' },
        support_sla_first_response_hours: 4,
        support_sla_resolution_hours: 24,
        help_assistant_mode: 'local_search',
        help_assistant_ai_provider: null,
        help_assistant_monthly_limit: 500,
        support_retention_days: 365
      },
      tickets: [
        {
          id: 'tk-demo-1', ticket_number: 1001, organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda',
          user_id: 'u-h1', user_email: 'ana@horizonte.demo', user_name: 'Ana Souza', user_role_snapshot: 'owner',
          plan_code_snapshot: 'empresas', subject: 'Dúvida na importação do mapa do Loteamento Vista Bela',
          category: 'duvida', priority: 'normal', status: 'open', assigned_email: null,
          context_json: { current_view: 'units', browser: 'Chrome / Windows' },
          sla_first_response_due_at: hAhead(2), sla_resolution_due_at: hAhead(20), first_responded_at: null,
          created_at: hAgo(2), rating: null,
          messages: [
            { id: 'm1', sender_kind: 'customer', sender_name: 'Ana Souza', body: 'Olá! Subimos o PDF do mapa e queremos confirmar como vincular os lotes à tabela de preços.', is_internal: false, created_at: hAgo(2) }
          ],
          attachments: []
        },
        {
          id: 'tk-demo-2', ticket_number: 1002, organization_id: 'org-demo-2', organization_name: 'Carlos Lima Corretor',
          user_id: 'u-c1', user_email: 'carlos@corretor.demo', user_name: 'Carlos Lima', user_role_snapshot: 'owner',
          plan_code_snapshot: 'corretor', subject: 'Fatura Pix vencida há 2 dias — gerar novo link',
          category: 'financeiro', ticket_type: 'reclamacao', owner_kind: 'human', sentiment: 'churn_risk', churn_risk: true, churn_reason: 'fatura_pix_vencida', priority: 'high', status: 'in_progress', assigned_email: 'superadmin@calcular.demo',
          context_json: { current_view: 'plans', browser: 'Safari / iOS' },
          sla_first_response_due_at: hAgo(1), sla_resolution_due_at: hAhead(14), first_responded_at: hAgo(3),
          created_at: hAgo(5), rating: null,
          messages: [
            { id: 'm2', sender_kind: 'customer', sender_name: 'Carlos Lima', body: 'Meu Pix venceu, posso gerar outro sem perder o acesso?', is_internal: false, created_at: hAgo(5) },
            { id: 'm3', sender_kind: 'staff', sender_name: 'Suporte CalcuLar', body: 'Nota interna: cliente ainda no dia 2 (aviso), antes do modo somente leitura (dia 3).', is_internal: true, created_at: hAgo(4) },
            { id: 'm4', sender_kind: 'staff', sender_name: 'Suporte CalcuLar', body: 'Olá Carlos! Sim, basta clicar em "Regularizar no Mercado Pago" em Planos CalcuLar. Seus dados continuam intactos.', is_internal: false, created_at: hAgo(3) }
          ],
          attachments: []
        },
        {
          id: 'tk-demo-3', ticket_number: 1003, organization_id: 'org-demo-3', organization_name: 'Grupo Vértice Urbanismo',
          user_id: 'u-v1', user_email: 'roberto@vertice.demo', user_name: 'Roberto Mendes', user_role_snapshot: 'owner',
          plan_code_snapshot: 'master', subject: 'Habilitar nova filial SPE no painel',
          category: 'acesso', ticket_type: 'chamado', owner_kind: 'human', sentiment: 'positive', churn_risk: false, priority: 'normal', status: 'resolved', assigned_email: 'superadmin@calcular.demo',
          context_json: { current_view: 'branches', browser: 'Edge / Windows' },
          sla_first_response_due_at: hAgo(20), sla_resolution_due_at: hAgo(2), first_responded_at: hAgo(22), resolved_at: hAgo(18),
          created_at: hAgo(24), rating: { score: 5, comment: 'Atendimento muito rápido!' },
          messages: [
            { id: 'm5', sender_kind: 'customer', sender_name: 'Roberto Mendes', body: 'Precisamos incluir a nova SPE na lista de filiais.', is_internal: false, created_at: hAgo(24) },
            { id: 'm6', sender_kind: 'staff', sender_name: 'Suporte CalcuLar', body: 'Filial orientada e validada em Configuração > Filiais.', is_internal: false, created_at: hAgo(22) }
          ],
          attachments: []
        }
      ],
      canned_responses: [
        { id: 'cr-1', title: 'Boas-vindas e análise inicial', category: 'geral', body: 'Olá! Recebemos seu chamado e já estamos analisando o cenário informado. Retornaremos assim que concluirmos a verificação.' },
        { id: 'cr-2', title: 'Redefinição de senha (segurança)', category: 'acesso', body: 'Por segurança, nunca visualizamos senhas. Enviamos um link oficial de redefinição para o seu e-mail cadastrado.' },
        { id: 'cr-3', title: 'Regularização Mercado Pago', category: 'financeiro', body: 'Você pode regularizar em Configuração > Planos CalcuLar. Assim que confirmado no Mercado Pago, o acesso libera automaticamente.' }
      ],
      chat_sessions: [
        {
          id: 'chat-demo-1', organization_id: 'org-demo-1', organization_name: 'Horizonte Incorporadora Ltda',
          user_email: 'ana@horizonte.demo', user_name: 'Ana Souza', plan_code_snapshot: 'empresas',
          status: 'open', last_message_at: hAgo(1),
          messages: [
            { id: 'cm-1', sender_kind: 'customer', sender_name: 'Ana Souza', body: 'Oi, consigo gerar boleto direto pelo financeiro?', created_at: hAgo(1) },
            { id: 'cm-2', sender_kind: 'staff', sender_name: 'Suporte CalcuLar', body: 'Olá Ana! Sim, em Financeiro > Contas a receber e Boletos. Quer que eu abra o passo a passo?', created_at: hAgo(0.9) }
          ]
        }
      ],
      categories: DEFAULT_HELP_CATEGORIES,
      articles: DEFAULT_HELP_ARTICLES,
      article_versions: [],
      search_logs: [
        { id: 'sl-1', query_text: 'como emitir nfse automatica', results_count: 0, plan_code: 'empresas', created_at: hAgo(6) },
        { id: 'sl-2', query_text: 'como emitir nfse automatica', results_count: 0, plan_code: 'corretor', created_at: hAgo(3) },
        { id: 'sl-3', query_text: 'integracao rd station', results_count: 0, plan_code: 'empresas', created_at: hAgo(12) }
      ]
    };
    try { localStorage.setItem(KEY, JSON.stringify(seed)); } catch {}
    return seed;
  }

  function saveLocalSupportHelpStore(store) {
    try { localStorage.setItem('calcular_support_help_local_v1', JSON.stringify(store)); } catch {}
  }

  function normalizeText(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function scoreArticle(query, art) {
    const q = normalizeText(query);
    if (!q) return 0;
    const tokens = q.split(' ').filter((w) => w.length >= 3);
    if (!tokens.length) return 0;
    const title = normalizeText(art.title);
    const summary = normalizeText(art.summary);
    const body = normalizeText(art.body_markdown);
    const faq = normalizeText((art.faq_json || []).map((x) => `${x.q || ''} ${x.a || ''}`).join(' '));
    let score = 0;
    if (title.includes(q)) score += 12;
    if (summary.includes(q)) score += 6;
    for (const t of tokens) {
      if (title.includes(t)) score += 4;
      if (summary.includes(t)) score += 2.5;
      if (faq.includes(t)) score += 2;
      if (body.includes(t)) score += 1;
    }
    return score;
  }

  function getCurrentViewKey() {
    const activeBtn = document.querySelector('#sidebar .nav button.active[data-view]');
    return activeBtn?.dataset?.view || 'dashboard';
  }

  function getCurrentPlanCode() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B?.getContext?.() || {};
    return (ctx.orgSubscriptions || [])[0]?.plan_code || 'empresas';
  }

  function isWithinSupportHoursLocal(cfg) {
    const start = cfg?.start || '08:00';
    const end = cfg?.end || '18:00';
    const days = Array.isArray(cfg?.days) ? cfg.days : [1, 2, 3, 4, 5];
    try {
      const now = new Date();
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: cfg?.tz || 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
      const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
      const dm = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const curMin = Number(parts.hour || 0) * 60 + Number(parts.minute || 0);
      const [sh, sm] = start.split(':').map(Number);
      const [eh, em] = end.split(':').map(Number);
      return { online: days.includes(dm[parts.weekday] ?? 1) && curMin >= sh * 60 + sm && curMin < eh * 60 + em, scheduleLabel: `Seg–Sex, ${start} às ${end} (Horário de Brasília)` };
    } catch {
      return { online: true, scheduleLabel: `Seg–Sex, ${start} às ${end} (Horário de Brasília)` };
    }
  }

  // --------------------------------------------------------------------------
  // 1. BOTÕES "?" CONTEXTUAL E "SUPORTE" NA TOPBAR
  // --------------------------------------------------------------------------
  function injectTopbarHelpButtons() {
    const profile = document.querySelector('.topbar .profile');
    if (!profile || document.getElementById('dsContextHelpBtn')) return;

    const helpBtn = document.createElement('button');
    helpBtn.type = 'button';
    helpBtn.id = 'dsContextHelpBtn';
    helpBtn.className = 'ds-help-btn icon-only';
    helpBtn.title = 'Ajuda contextual desta tela (?)';
    helpBtn.setAttribute('aria-label', 'Abrir ajuda contextual desta tela');
    helpBtn.textContent = '?';
    helpBtn.onclick = () => openContextualHelpModal();

    const supBtn = document.createElement('button');
    supBtn.type = 'button';
    supBtn.id = 'dsClientSupportBtn';
    supBtn.className = 'ds-help-btn';
    supBtn.title = 'Central de Dúvidas e Suporte ao Cliente';
    supBtn.innerHTML = '🎧 <span class="hide-xs">Suporte e Ajuda</span>';
    supBtn.onclick = () => openSupportHelpHubModal('help');

    profile.insertBefore(supBtn, profile.firstChild);
    profile.insertBefore(helpBtn, profile.firstChild);
  }

  // --------------------------------------------------------------------------
  // 2. AJUDA CONTEXTUAL (?) DA TELA ATUAL + GUIA DE PRIMEIRO USO
  // --------------------------------------------------------------------------
  function openContextualHelpModal() {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    const viewKey = getCurrentViewKey();
    const planCode = getCurrentPlanCode();
    const store = getLocalSupportHelpStore();
    const allowed = store.articles.filter((a) => a.status === 'published' && (!a.visible_plans?.length || a.visible_plans.includes(planCode)));
    const match = allowed.find((a) => (a.context_views || []).includes(viewKey)) || allowed[0];

    B.openModal(
      `Ajuda desta tela · ${match ? match.title : 'Central de Dúvidas'}`,
      `Guia contextual automático para o módulo "${viewKey}" (Plano: ${planCode}).`,
      `
        ${match ? `
          <div class="sh-article-body">${B.esc(match.body_markdown)}</div>
          ${(match.faq_json || []).length ? `
            <div style="margin-top:12px">
              <strong style="font-size:13px">Perguntas frequentes:</strong>
              ${match.faq_json.map((f) => `<div style="margin-top:6px;font-size:12.5px"><b>${B.esc(f.q)}</b><div class="mini">${B.esc(f.a)}</div></div>`).join('')}
            </div>
          ` : ''}
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:14px">
            <div style="display:flex;gap:6px;align-items:center;font-size:12.5px">
              <span>Isto ajudou?</span>
              <button type="button" class="btn small" id="btnCtxHelpYes">👍 Sim</button>
              <button type="button" class="btn small" id="btnCtxHelpNo">👎 Não</button>
            </div>
            <div style="display:flex;gap:6px">
              <button type="button" class="btn small" id="btnCtxOpenHub">📚 Ver toda a Central</button>
              <button type="button" class="btn small primary" id="btnCtxOpenTicket">🎧 Abrir chamado</button>
            </div>
          </div>
        ` : '<div class="empty">Nenhum artigo contextual encontrado para esta tela.</div>'}
      `,
      async () => {},
      { wide: true }
    );

    setTimeout(() => {
      document.getElementById('btnCtxHelpYes')?.addEventListener('click', () => {
        if (match) { match.helpful_yes = (match.helpful_yes || 0) + 1; saveLocalSupportHelpStore(store); }
        B.toast('Obrigado pelo retorno!');
      });
      document.getElementById('btnCtxHelpNo')?.addEventListener('click', () => {
        if (match) { match.helpful_no = (match.helpful_no || 0) + 1; saveLocalSupportHelpStore(store); }
        openSupportHelpHubModal('tickets', `Dúvida na tela ${viewKey}: `);
      });
      document.getElementById('btnCtxOpenHub')?.addEventListener('click', () => openSupportHelpHubModal('help'));
      document.getElementById('btnCtxOpenTicket')?.addEventListener('click', () => openSupportHelpHubModal('tickets', `Ajuda na tela ${viewKey}`));
    }, 30);
  }

  // --------------------------------------------------------------------------
  // 3. CENTRAL UNIFICADA DO CLIENTE: DÚVIDAS + CHAMADOS + CHAT AO VIVO
  // --------------------------------------------------------------------------
  function openSupportHelpHubModal(initialTab = 'help', prefillQuestion = '') {
    const B = window.__CALCULAR_APP_BRIDGE__;
    if (!B) return;
    let activeTab = initialTab;
    let selectedArticleId = null;

    function renderHub() {
      const store = getLocalSupportHelpStore();
      const ctx = B.getContext();
      const planCode = getCurrentPlanCode();
      const hours = isWithinSupportHoursLocal(store.settings.support_hours_json);
      const allowedArticles = store.articles.filter((a) => a.status === 'published' && (!a.visible_plans?.length || a.visible_plans.includes(planCode)));

      let contentHtml = '';

      if (activeTab === 'help') {
        const selArt = selectedArticleId ? allowedArticles.find((a) => a.id === selectedArticleId) : null;
        contentHtml = `
          <div class="sh-assistant-box">
            <div style="font-weight:700;font-size:13.5px;margin-bottom:4px">🤖 Assistente de Dúvidas CalcuLar</div>
            <div class="mini" style="margin-bottom:8px">Responde exclusivamente com base nos artigos reais do seu plano (<b>${B.esc(planCode)}</b>) — sem envio de dados da empresa a terceiros.</div>
            <div style="display:flex;gap:8px">
              <input id="shAskInput" value="${B.esc(prefillQuestion)}" placeholder="Ex.: Como simular SACOQ? Como funciona o atraso de pagamento?">
              <button type="button" class="btn primary small" id="btnShAsk">Perguntar</button>
            </div>
            <div id="shAssistantReply" style="margin-top:10px"></div>
          </div>

          <div class="field"><label for="shHelpSearch">Buscar artigos na Central de Dúvidas</label><input id="shHelpSearch" type="search" placeholder="Digite palavras-chave (Simulador, Boleto, Mapa, WhatsApp, Mercado Pago)…"></div>

          ${selArt ? `
            <div style="margin-bottom:10px"><button type="button" class="btn small" id="btnShBackList">← Voltar aos artigos</button></div>
            <h3 style="margin:0 0 6px">${B.esc(selArt.title)}</h3>
            <p class="mini" style="margin:0 0 10px">${B.esc(selArt.summary)} · Versão ${selArt.version || 1}</p>
            <div class="sh-article-body">${B.esc(selArt.body_markdown)}</div>
            ${selArt.video_url ? `<div style="margin-top:10px"><a class="btn small" href="${B.esc(selArt.video_url)}" target="_blank" rel="noopener">▶ Assistir vídeo explicativo</a></div>` : ''}
            ${(selArt.faq_json || []).length ? `<div style="margin-top:12px"><b>Perguntas frequentes:</b>${selArt.faq_json.map((f) => `<div style="margin-top:6px;font-size:12.5px"><b>${B.esc(f.q)}</b><div class="mini">${B.esc(f.a)}</div></div>`).join('')}</div>` : ''}
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;flex-wrap:wrap;gap:8px">
              <div><span class="mini">Isto ajudou?</span> <button type="button" class="btn small" data-art-fb="yes">👍 Sim (${selArt.helpful_yes || 0})</button> <button type="button" class="btn small" data-art-fb="no">👎 Não (${selArt.helpful_no || 0})</button></div>
              <button type="button" class="btn small primary" id="btnShArtTicket">Ainda com dúvida? Abrir chamado</button>
            </div>
          ` : `
            <div id="shArticlesGrid" style="display:grid;gap:8px">
              ${allowedArticles.map((a) => `
                <div class="sh-article-card" data-open-art="${B.esc(a.id)}">
                  <div style="display:flex;justify-content:space-between;gap:8px">
                    <strong style="font-size:13.5px">${B.esc(a.title)}</strong>
                    <span class="tag blue">${B.esc(store.categories.find((c) => c.id === a.category_id)?.name || 'Geral')}</span>
                  </div>
                  <div class="mini" style="margin-top:4px">${B.esc(a.summary)}</div>
                </div>
              `).join('')}
            </div>
          `}
        `;
      } else if (activeTab === 'tickets') {
        const myTickets = store.tickets.filter((t) => !B.isAdminSession() || t.organization_id === ctx.org?.id || t.organization_id === 'admin-org' || t.organization_id === 'org-demo-1');
        contentHtml = `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
            <span class="sh-status-pill ${hours.online ? 'online' : 'offline'}">${hours.online ? '🟢 Atendimento online' : '🟡 Fora do horário ao vivo'} · ${B.esc(hours.scheduleLabel)}</span>
            <span class="mini">SLA: 1ª resposta ${store.settings.support_sla_first_response_hours}h · Resolução ${store.settings.support_sla_resolution_hours}h</span>
          </div>

          <div class="card cardpad" style="margin-bottom:14px">
            <h3 style="margin:0 0 10px;font-size:14px">Abrir chamado, reclamação ou sugestão</h3>
            <div class="grid">
              <div class="field col5"><label for="tkSubj">Assunto *</label><input id="tkSubj" value="${B.esc(prefillQuestion)}" placeholder="Resuma sua dúvida, reclamação ou solicitação"></div>
              <div class="field col2"><label for="tkType">Tipo</label><select id="tkType">
                <option value="chamado">Chamado</option><option value="reclamacao">Reclamação</option><option value="duvida">Dúvida</option><option value="sugestao">Sugestão</option>
              </select></div>
              <div class="field col3"><label for="tkCat">Categoria</label><select id="tkCat">
                <option value="duvida">Dúvida</option><option value="bug">Problema técnico</option><option value="financeiro">Planos / Pagamento</option>
                <option value="acesso">Acesso / Equipe</option><option value="integracao">Integrações</option><option value="sugestao">Sugestão</option>
              </select></div>
              <div class="field col2"><label for="tkPrio">Prioridade</label><select id="tkPrio">
                <option value="normal">Normal</option><option value="low">Baixa</option><option value="high">Alta</option><option value="urgent">Urgente</option>
              </select></div>
              <div class="field col12"><label for="tkDesc">Descrição *</label><textarea id="tkDesc" rows="3" placeholder="Explique o que aconteceu. Contexto automático (tela, plano e navegador) será anexado sem dados sensíveis."></textarea></div>
              <div class="field col8"><label for="tkFile">Anexo opcional (PNG, JPG, WEBP ou PDF — máx. 10 MB)</label><input id="tkFile" type="file" accept=".png,.jpg,.jpeg,.webp,.pdf"></div>
              <div class="field col4" style="display:flex;align-items:flex-end"><button type="button" class="btn primary full" id="btnCreateClientTicket">Enviar chamado</button></div>
            </div>
          </div>

          <h3 style="margin:0 0 8px;font-size:14px">Meus chamados (${myTickets.length})</h3>
          <div style="display:grid;gap:8px">
            ${myTickets.map((t) => `
              <div class="sh-article-card" style="cursor:default">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                  <b>#${t.ticket_number} · ${B.esc(t.subject)}</b>
                  <span class="tag ${t.status === 'resolved' ? '' : t.status === 'open' ? 'blue' : 'amber'}">${B.esc(t.status)}</span>
                </div>
                <div class="mini" style="margin-top:4px">Categoria: ${B.esc(t.category)} · Tela: ${B.esc(t.context_json?.current_view || '—')} · ${new Date(t.created_at).toLocaleString('pt-BR')}</div>
                <div style="margin-top:8px;display:grid;gap:4px">
                  ${(t.messages || []).filter((m) => !m.is_internal).map((m) => `
                    <div style="font-size:12.5px;padding:6px 9px;border-radius:8px;background:var(--ds-surface-2)"><b>${B.esc(m.sender_name || m.sender_kind)}:</b> ${B.esc(m.body)}</div>
                  `).join('')}
                </div>
                ${t.status === 'resolved' && !t.rating ? `
                  <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="mini">Avalie este atendimento:</span>
                    <div class="sh-stars">${[1, 2, 3, 4, 5].map((s) => `<button type="button" data-rate-tk="${B.esc(t.id)}" data-rate-val="${s}">⭐ ${s}</button>`).join('')}</div>
                  </div>
                ` : t.rating ? `<div class="mini" style="margin-top:6px">Avaliação enviada: ⭐ ${t.rating.score}/5</div>` : ''}
              </div>
            `).join('') || '<div class="empty">Nenhum chamado aberto ainda.</div>'}
          </div>
        `;
      } else if (activeTab === 'ai_attendant') {
        const aiApi = window.__CALCULAR_AI_ATTENDANT__;
        const aiCfg = aiApi?.getLocalAiConfig?.() || { enabled: false, enabled_plans: ['corretor', 'empresas', 'master'], assistant_name: 'Assistente CalcuLar', greeting_message: 'Olá! Sou o assistente virtual com inteligência artificial do CalcuLar.', consent_notice: 'Atendente virtual com inteligência artificial: enviamos apenas sua pergunta e trechos da Central de Ajuda, nunca dados de clientes finais, financeiro ou contratos.' };
        const consentKey = 'calcular_ai_client_consent_v1';
        const consentAccepted = (() => { try { return localStorage.getItem(consentKey) === '1'; } catch { return false; } })();
        const isAllowedForPlan = aiCfg.enabled && (!Array.isArray(aiCfg.enabled_plans) || aiCfg.enabled_plans.includes(planCode));
        const convMsgs = (store.ai_client_messages || []);
        contentHtml = `
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
            <div>
              <strong>🤖 ${B.esc(aiCfg.assistant_name || 'Assistente CalcuLar')}</strong>
              <span class="tag blue" style="margin-left:6px">Assistente Virtual (IA)</span>
            </div>
            <button type="button" class="btn small" id="btnAiSwitchHuman">👤 Falar com atendente humano</button>
          </div>
          ${!isAllowedForPlan ? `
            <div class="notice">O atendente virtual por IA está desativado no momento para este plano. Você pode usar a <b>Central de Ajuda</b> ou abrir um <b>chamado humano</b> normalmente.</div>
          ` : !consentAccepted ? `
            <div class="card cardpad">
              <h3 style="margin:0 0 8px;font-size:14px">Aviso de privacidade (LGPD) — Atendente Virtual com IA</h3>
              <p class="mini" style="margin:0 0 10px">${B.esc(aiCfg.consent_notice)}</p>
              <label style="display:flex;align-items:flex-start;gap:8px;font-size:12.5px;margin-bottom:12px">
                <input type="checkbox" id="chkAiClientConsent">
                <span>Li e concordo em conversar com o atendente virtual com inteligência artificial (posso pedir atendimento humano a qualquer momento).</span>
              </label>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button type="button" class="btn primary small" id="btnAcceptAiConsent">Iniciar conversa com o assistente</button>
                <button type="button" class="btn small" id="btnDeclineAiHuman">Prefiro falar com humano</button>
              </div>
            </div>
          ` : `
            <div class="sh-chat-box" id="shAiChatBox">
              <div class="sh-msg staff"><div style="font-size:10.5px;opacity:0.8">🤖 ${B.esc(aiCfg.assistant_name)}</div><div>${B.esc(aiCfg.greeting_message)}</div></div>
              ${convMsgs.map((m) => `
                <div class="sh-msg ${m.role === 'user' ? 'customer' : 'staff'}">
                  <div style="font-size:10.5px;opacity:0.8;margin-bottom:2px">${m.role === 'user' ? 'Você' : `🤖 ${B.esc(aiCfg.assistant_name)}`}</div>
                  <div style="white-space:pre-wrap">${B.esc(m.content)}</div>
                  ${(m.cited_titles || []).length ? `<div class="mini" style="margin-top:4px;opacity:0.85">Fontes: ${m.cited_titles.map((t) => B.esc(t)).join(', ')}</div>` : ''}
                </div>
              `).join('')}
            </div>
            <div style="display:flex;gap:8px">
              <input id="shAiInput" maxlength="1500" placeholder="Pergunte sobre o uso do CalcuLar (nunca informe senhas ou cartão)…">
              <button type="button" class="btn primary small" id="btnShAiSend">Enviar</button>
            </div>
            <div class="mini" style="margin-top:6px">Assistente virtual com IA · Nunca informe senhas ou dados de cartão · <button type="button" class="auth-link-btn" id="btnAiEscalateNow" style="font-size:11.5px">Encaminhar conversa para humano</button></div>
          `}
        `;
      } else if (activeTab === 'chat') {
        const chatSess = store.chat_sessions[0] || { id: 'chat-local', messages: [] };
        contentHtml = `
          <div style="margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <span class="sh-status-pill ${hours.online ? 'online' : 'offline'}">${hours.online ? '🟢 Chat ao vivo online' : '🟡 Fora do horário — deixe seu recado'}</span>
            <span class="mini">${B.esc(hours.scheduleLabel)}</span>
          </div>
          <div class="sh-chat-box" id="shClientChatBox">
            ${(chatSess.messages || []).map((m) => `
              <div class="sh-msg ${B.esc(m.sender_kind)}">
                <div style="font-size:10.5px;opacity:0.8;margin-bottom:2px">${B.esc(m.sender_name || m.sender_kind)}</div>
                <div>${B.esc(m.body)}</div>
              </div>
            `).join('') || '<div class="empty">Envie uma mensagem para iniciar o atendimento.</div>'}
          </div>
          <div style="display:flex;gap:8px">
            <input id="shChatInput" placeholder="${hours.online ? 'Digite sua mensagem no chat ao vivo…' : 'Estamos fora do horário — deixe seu recado e responderemos no próximo dia útil…'}">
            <button type="button" class="btn primary small" id="btnShSendChat">Enviar</button>
          </div>
        `;
      }

      const bodyEl = document.getElementById('modalBody');
      if (!bodyEl) return;
      bodyEl.innerHTML = `
        <div class="master-tabs">
          <button type="button" class="${activeTab === 'help' ? 'active' : ''}" data-sh-tab="help">📚 Central de Ajuda</button>
          <button type="button" class="${activeTab === 'ai_attendant' ? 'active' : ''}" data-sh-tab="ai_attendant">🤖 Atendente (IA)</button>
          <button type="button" class="${activeTab === 'tickets' ? 'active' : ''}" data-sh-tab="tickets">🎫 Chamados e Reclamações</button>
          <button type="button" class="${activeTab === 'chat' ? 'active' : ''}" data-sh-tab="chat">💬 Chat Humano</button>
          <a class="btn small" href="./ajuda.html" target="_blank" rel="noopener" style="margin-left:auto">Abrir versão pública ↗</a>
        </div>
        ${contentHtml}
      `;

      bodyEl.querySelectorAll('[data-sh-tab]').forEach((b) => {
        b.onclick = () => { activeTab = b.dataset.shTab; selectedArticleId = null; renderHub(); };
      });

      // Bindings Central de Dúvidas
      bodyEl.querySelectorAll('[data-open-art]').forEach((card) => {
        card.onclick = () => {
          selectedArticleId = card.dataset.openArt;
          const art = store.articles.find((a) => a.id === selectedArticleId);
          if (art) { art.views_count = (art.views_count || 0) + 1; saveLocalSupportHelpStore(store); }
          renderHub();
        };
      });
      document.getElementById('btnShBackList')?.addEventListener('click', () => { selectedArticleId = null; renderHub(); });
      document.getElementById('btnShArtTicket')?.addEventListener('click', () => { activeTab = 'tickets'; renderHub(); });

      bodyEl.querySelectorAll('[data-art-fb]').forEach((btn) => {
        btn.onclick = () => {
          const art = store.articles.find((a) => a.id === selectedArticleId);
          if (art) {
            if (btn.dataset.artFb === 'yes') art.helpful_yes = (art.helpful_yes || 0) + 1;
            else art.helpful_no = (art.helpful_no || 0) + 1;
            saveLocalSupportHelpStore(store);
          }
          B.toast('Avaliação registrada!');
          renderHub();
        };
      });

      document.getElementById('shHelpSearch')?.addEventListener('input', (e) => {
        const q = e.target.value.trim();
        const grid = document.getElementById('shArticlesGrid');
        if (!grid) return;
        const matches = q
          ? allowedArticles.map((a) => ({ a, s: scoreArticle(q, a) })).filter((x) => x.s > 0).sort((x, y) => y.s - x.s).map((x) => x.a)
          : allowedArticles;
        if (!matches.length) {
          grid.innerHTML = `<div class="empty">Nenhum artigo encontrado para "${B.esc(q)}". <button type="button" class="btn small primary" id="btnZeroOpenTk" style="margin-left:8px">Abrir chamado com esta dúvida</button></div>`;
          document.getElementById('btnZeroOpenTk')?.addEventListener('click', () => {
            store.search_logs.unshift({ id: `sl-${Date.now()}`, query_text: q, results_count: 0, plan_code: planCode, created_at: new Date().toISOString() });
            saveLocalSupportHelpStore(store);
            prefillQuestion = q;
            activeTab = 'tickets';
            renderHub();
          });
          return;
        }
        grid.innerHTML = matches.map((a) => `
          <div class="sh-article-card" data-open-art="${B.esc(a.id)}">
            <strong style="font-size:13.5px">${B.esc(a.title)}</strong>
            <div class="mini" style="margin-top:4px">${B.esc(a.summary)}</div>
          </div>
        `).join('');
        grid.querySelectorAll('[data-open-art]').forEach((card) => {
          card.onclick = () => { selectedArticleId = card.dataset.openArt; renderHub(); };
        });
      });

      document.getElementById('btnShAsk')?.addEventListener('click', () => {
        const q = (document.getElementById('shAskInput')?.value || '').trim();
        const replyEl = document.getElementById('shAssistantReply');
        if (!q || q.length < 3 || !replyEl) return;

        const ranked = allowedArticles
          .map((a) => ({ a, s: scoreArticle(q, a) }))
          .filter((x) => x.s >= 2.5)
          .sort((x, y) => y.s - x.s);

        store.search_logs.unshift({ id: `sl-${Date.now()}`, query_text: q, results_count: ranked.length, plan_code: planCode, created_at: new Date().toISOString() });
        saveLocalSupportHelpStore(store);

        if (!ranked.length) {
          replyEl.innerHTML = `
            <div class="notice">Não encontrei essa resposta na Central de Dúvidas do seu plano. Posso abrir um chamado com a pergunta já preenchida!
            <div style="margin-top:8px"><button type="button" class="btn small primary" id="btnAsstOpenTk">Abrir chamado preenchido</button></div></div>
          `;
          document.getElementById('btnAsstOpenTk')?.addEventListener('click', () => {
            prefillQuestion = q;
            activeTab = 'tickets';
            renderHub();
          });
          return;
        }

        const top = ranked[0].a;
        replyEl.innerHTML = `
          <div class="sh-article-body">
            <b>Fonte: ${B.esc(top.title)}</b>\n\n${B.esc(top.summary)}\n\n${B.esc(top.body_markdown)}
          </div>
          <div style="margin-top:6px"><button type="button" class="btn small" id="btnAsstReadFull">Abrir artigo completo</button></div>
        `;
        document.getElementById('btnAsstReadFull')?.addEventListener('click', () => {
          selectedArticleId = top.id;
          renderHub();
        });
      });

      // Bindings Atendente de IA (cliente)
      document.getElementById('btnAiSwitchHuman')?.addEventListener('click', () => { activeTab = 'tickets'; renderHub(); });
      document.getElementById('btnDeclineAiHuman')?.addEventListener('click', () => { activeTab = 'tickets'; renderHub(); });
      document.getElementById('btnAiEscalateNow')?.addEventListener('click', () => {
        prefillQuestion = 'Solicitação de atendimento humano (escalonado do assistente virtual)';
        activeTab = 'tickets';
        renderHub();
      });
      document.getElementById('btnAcceptAiConsent')?.addEventListener('click', () => {
        if (!document.getElementById('chkAiClientConsent')?.checked) return B.toast('Marque a caixa de ciência LGPD para continuar.');
        try { localStorage.setItem('calcular_ai_client_consent_v1', '1'); } catch {}
        renderHub();
      });
      document.getElementById('btnShAiSend')?.addEventListener('click', async () => {
        const inp = document.getElementById('shAiInput');
        const q = (inp?.value || '').trim();
        if (!q) return;
        const btn = document.getElementById('btnShAiSend');
        if (btn) { btn.disabled = true; btn.textContent = '…'; }
        store.ai_client_messages = store.ai_client_messages || [];
        store.ai_client_messages.push({ role: 'user', content: q, created_at: new Date().toISOString() });
        try {
          let resp;
          if (!B.isAdminSession()) {
            resp = await B.callEdgeFunction('ai-attendant-gateway', {
              action: 'client_ask',
              channel: 'in_app_chat',
              module_key: getCurrentViewKey(),
              question: q,
              consent_accepted: true
            });
          } else if (window.__CALCULAR_AI_ATTENDANT__?.handleLocalClientAsk) {
            resp = window.__CALCULAR_AI_ATTENDANT__.handleLocalClientAsk(q, planCode, getCurrentViewKey(), allowedArticles);
          } else {
            resp = { reply: 'Atendente virtual indisponível no momento. Abra um chamado humano.', cited_titles: [] };
          }
          store.ai_client_messages.push({ role: 'assistant', content: resp.reply || 'Sem resposta.', cited_titles: resp.cited_titles || [], created_at: new Date().toISOString() });
          saveLocalSupportHelpStore(store);
        } catch (err) {
          store.ai_client_messages.push({ role: 'assistant', content: err.message || 'Não foi possível consultar o assistente agora. Clique em "Falar com atendente humano".', cited_titles: [] });
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = 'Enviar'; }
          renderHub();
        }
      });

      // Bindings Chamados
      document.getElementById('btnCreateClientTicket')?.addEventListener('click', async () => {
        const subj = (document.getElementById('tkSubj')?.value || '').trim();
        const desc = (document.getElementById('tkDesc')?.value || '').trim();
        const tkType = document.getElementById('tkType')?.value || 'chamado';
        const cat = document.getElementById('tkCat')?.value || 'duvida';
        const prio = document.getElementById('tkPrio')?.value || 'normal';
        const file = document.getElementById('tkFile')?.files?.[0] || null;

        if (subj.length < 3 || desc.length < 5) return B.toast('Informe assunto (mín. 3 chars) e descrição (mín. 5 chars).');
        if (file) {
          if (!ALLOWED_MIMES.includes(file.type)) return B.toast('Tipo de arquivo inválido. Use PNG, JPEG, WEBP ou PDF.');
          if (file.size > MAX_BYTES) return B.toast('Anexo excede o limite de 10 MB.');
        }

        if (!B.isAdminSession()) {
          try {
            const res = await B.callEdgeFunction('support-gateway', {
              action: 'create_ticket',
              organization_id: ctx.org.id,
              subject: subj,
              description: desc,
              ticket_type: tkType,
              category: cat,
              priority: prio,
              current_view: getCurrentViewKey()
            });
            B.toast(`Solicitação #${res.ticket?.ticket_number || ''} registrada com sucesso!`);
          } catch (err) {
            return B.toast(err.message);
          }
        } else {
          const nextNum = Math.max(1000, ...store.tickets.map((t) => Number(t.ticket_number || 1000))) + 1;
          const nowIso = new Date().toISOString();
          const lowerFull = `${subj} ${desc}`.toLowerCase();
          const churnRisk = /(cancelar|cancelamento|desistir|insatisfeito|reembolso)/.test(lowerFull);
          store.tickets.unshift({
            id: `tk-${Date.now()}`,
            ticket_number: nextNum,
            organization_id: ctx.org?.id || 'admin-org',
            organization_name: ctx.org?.name || 'Empresa Local',
            user_id: ctx.user?.id || 'u-local',
            user_email: ctx.user?.email || 'cliente@local',
            user_name: ctx.user?.email?.split('@')[0] || 'Cliente',
            user_role_snapshot: ctx.org?.role || 'owner',
            plan_code_snapshot: planCode,
            subject: subj,
            ticket_type: tkType,
            owner_kind: 'human',
            sentiment: churnRisk ? 'churn_risk' : (tkType === 'reclamacao' ? 'dissatisfied' : 'neutral'),
            churn_risk: churnRisk,
            category: cat,
            priority: tkType === 'reclamacao' && prio === 'normal' ? 'high' : prio,
            status: 'open',
            assigned_email: null,
            context_json: { current_view: getCurrentViewKey(), browser: navigator.userAgent.slice(0, 80) },
            sla_first_response_due_at: new Date(Date.now() + store.settings.support_sla_first_response_hours * 3600000).toISOString(),
            sla_resolution_due_at: new Date(Date.now() + store.settings.support_sla_resolution_hours * 3600000).toISOString(),
            created_at: nowIso,
            rating: null,
            messages: [{ id: `m-${Date.now()}`, sender_kind: 'customer', sender_name: ctx.user?.email || 'Você', body: desc, is_internal: false, created_at: nowIso }],
            attachments: file ? [{ file_name: file.name, mime_type: file.type, size_bytes: file.size }] : []
          });
          saveLocalSupportHelpStore(store);
          B.toast(`Solicitação #${nextNum} registrada com contexto automático!`);
        }
        prefillQuestion = '';
        renderHub();
      });

      bodyEl.querySelectorAll('[data-rate-tk]').forEach((btn) => {
        btn.onclick = () => {
          const tk = store.tickets.find((t) => t.id === btn.dataset.rateTk);
          if (tk) {
            tk.rating = { score: Number(btn.dataset.rateVal), comment: '' };
            saveLocalSupportHelpStore(store);
            B.toast('Avaliação registrada. Obrigado!');
            renderHub();
          }
        };
      });

      // Bindings Chat ao Vivo
      document.getElementById('btnShSendChat')?.addEventListener('click', () => {
        const inp = document.getElementById('shChatInput');
        const txt = (inp?.value || '').trim();
        if (!txt) return;
        if (!store.chat_sessions.length) {
          store.chat_sessions.push({ id: `chat-${Date.now()}`, organization_id: ctx.org?.id || 'admin-org', organization_name: ctx.org?.name || 'Empresa', user_email: ctx.user?.email || '', status: 'open', messages: [] });
        }
        const s = store.chat_sessions[0];
        s.messages.push({ id: `cm-${Date.now()}`, sender_kind: 'customer', sender_name: 'Você', body: txt, created_at: new Date().toISOString() });
        if (!hours.online) {
          s.messages.push({ id: `cm-sys-${Date.now()}`, sender_kind: 'system', sender_name: 'Atendimento CalcuLar', body: `Fora do horário ao vivo (${hours.scheduleLabel}). Seu recado foi salvo para resposta no próximo horário útil.`, created_at: new Date().toISOString() });
        }
        s.last_message_at = new Date().toISOString();
        saveLocalSupportHelpStore(store);
        renderHub();
      });
    }

    B.openModal('Central de Dúvidas e Suporte — CalcuLar', 'Encontre respostas rápidas sobre o sistema, fale no chat ao vivo ou abra um chamado.', '<div>Carregando…</div>', async () => {}, { wide: true });
    setTimeout(renderHub, 20);
  }

  function init() {
    injectTopbarHelpButtons();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.__CALCULAR_SUPPORT_HELP__ = {
    getLocalSupportHelpStore,
    saveLocalSupportHelpStore,
    openContextualHelpModal,
    openSupportHelpHubModal,
    scoreArticle,
    isWithinSupportHoursLocal,
    DEFAULT_HELP_CATEGORIES,
    DEFAULT_HELP_ARTICLES,
    ALLOWED_MIMES,
    MAX_BYTES
  };
})();
