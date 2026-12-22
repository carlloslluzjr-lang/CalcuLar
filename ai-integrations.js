/* ============================================================================
 * CalcuLar — Fase 2: Tela Configuração > Integrações > Inteligência Artificial
 * Gerencia provedores de IA (Gemini, OpenAI, Claude, Meta/Muse, Ollama,
 * Compatível OpenAI), cofre de chaves no servidor (últimos 4 dígitos),
 * consentimento LGPD obrigatório, limites mensais, fallback e controle por
 * empreendimento.
 * ============================================================================ */
(function () {
  'use strict';

  const CONSENT_VERSION = '2026-12-v1';
  const CONSENT_TEXT = 'Ao ativar a integração de Inteligência Artificial no CalcuLar, confirmo que estou autorizado pela empresa a enviar, exclusivamente para fins de leitura e associação de mapas de empreendimentos, a imagem/PDF da planta e o resumo técnico cadastral das unidades (quadra, lote, área, tipologia, situação, tabela de preços e condições comerciais) ao provedor de IA selecionado. O CalcuLar não envia dados pessoais de clientes, compradores, corretores ou reservas ao provedor externo. Reconheço que o contrato, a cobrança, a política de privacidade e eventual uso de dados em planos gratuitos ou modos "contributor" são regidos pelos termos do provedor escolhido, sob responsabilidade da empresa contratante, podendo esta integração ser desativada a qualquer momento por empresa ou por empreendimento.';

  const PROVIDERS = [
    {
      id: 'gemini',
      name: 'Google Gemini (Developer API)',
      icon: '✦',
      supportsFreeTier: true,
      supportsPlatformMode: true,
      needsCustomUrl: false,
      chatNotice: 'Gemini Advanced (chat) não inclui chave de API. Use o Google AI Studio.',
      pricingHint: 'Free Tier (com limite RPM/RPD) ou Pago a partir de US$ 0,25/1M tokens (Flash-Lite) a US$ 1,50/1M (Flash).',
      privacyPaid: 'Plano Pago (Tier 1+): dados NÃO são usados para treinar modelos.',
      privacyFree: 'ATENÇÃO — Free Tier: no Brasil, prompts e imagens podem ser usados pelo Google para melhorar modelos e revisão humana.',
      steps: [
        'Acesse aistudio.google.com e faça login com a conta Google da empresa.',
        'Clique em "Get API key" → "Create API key" (para não treinar com seus dados, vincule o faturamento no Google Cloud / Tier 1).',
        'Copie a chave gerada e cole no campo abaixo — ela será validada e criptografada no servidor.'
      ]
    },
    {
      id: 'openai',
      name: 'OpenAI (ChatGPT API)',
      icon: '◎',
      supportsFreeTier: false,
      supportsPlatformMode: true,
      needsCustomUrl: false,
      chatNotice: 'ChatGPT Plus/Pro não inclui acesso à API. A cobrança da API é separada em platform.openai.com.',
      pricingHint: 'Sem camada gratuita permanente. Pago por token: GPT-4o mini / GPT-5 mini desde US$ 0,15–0,25/1M entrada.',
      privacyPaid: 'API Padrão: dados NÃO são usados para treinamento (retenção de 30 dias p/ abuso; ZDR enterprise).',
      privacyFree: 'Se sua organização ativou o programa voluntário "Data Sharing" na OpenAI, os dados podem ser usados para treinamento.',
      steps: [
        'Acesse platform.openai.com e adicione créditos em Settings → Billing (mínimo US$ 5).',
        'Vá em API Keys → "Create new secret key" com permissão restrita ao projeto.',
        'Cole a chave aqui. Nunca a compartilhe por e-mail ou WhatsApp.'
      ]
    },
    {
      id: 'anthropic',
      name: 'Anthropic (Claude API)',
      icon: '◈',
      supportsFreeTier: false,
      supportsPlatformMode: true,
      needsCustomUrl: false,
      chatNotice: 'Claude Pro/Max (claude.ai) é separado da Claude API. Exige créditos pré-pagos na Claude Console.',
      pricingHint: 'Sem camada gratuita (pré-pago mín. ~US$ 5). Haiku desde US$ 0,10/1M entrada; Sonnet US$ 2,00/1M.',
      privacyPaid: 'API Padrão: dados NÃO são usados para treinamento pela Anthropic.',
      privacyFree: 'Anthropic não possui camada gratuita de API.',
      steps: [
        'Acesse platform.claude.com e adicione créditos pré-pagos em Billing.',
        'Abra "API Keys" → "Create Key" e dê um nome como "CalcuLar Mapas".',
        'Cole a chave aqui para validar e listar automaticamente os modelos Claude disponíveis.'
      ]
    },
    {
      id: 'meta_muse',
      name: 'Meta Model API (Muse)',
      icon: '∞',
      supportsFreeTier: true,
      supportsPlatformMode: false,
      needsCustomUrl: false,
      chatNotice: 'Contas pessoais Meta AI / Muse Code não incluem API. Use o portal dev.meta.ai (verificar disponibilidade no Brasil).',
      pricingHint: 'Muse Ember US$ 0,07/1M; Muse Spark US$ 1,25/1M (padrão) ou US$ 0,10/1M (-contributor).',
      privacyPaid: 'Modelos padrão (muse-spark, muse-wonder, muse-ember): dados NÃO são usados para treinamento.',
      privacyFree: 'ATENÇÃO — Modelos "-contributor": dados SÃO usados pela Meta para treinamento em troca de ~90% de desconto.',
      steps: [
        'Acesse dev.meta.ai com a conta de desenvolvedor da empresa (verifique disponibilidade regional para o Brasil).',
        'Gere uma MODEL_API_KEY no painel do Meta Model API.',
        'Cole a chave abaixo. O CalcuLar detectará automaticamente modelos padrão e sinalizará modelos "-contributor".'
      ]
    },
    {
      id: 'ollama_self_hosted',
      name: 'Modelo Aberto — Servidor Próprio (Ollama / vLLM)',
      icon: '⛨',
      supportsFreeTier: false,
      supportsPlatformMode: false,
      needsCustomUrl: true,
      chatNotice: 'Sem custo por token/chamada; exige servidor próprio (GPU 8–16 GB VRAM para modelos 3B–11B como llama3.2-vision ou qwen2.5vl:7b; 24–48 GB para 32B+).',
      pricingHint: 'US$ 0,00 por chamada (apenas custo do servidor/GPU da empresa).',
      privacyPaid: '100% privado: plantas e cadastros permanecem exclusivamente na infraestrutura da empresa.',
      privacyFree: '100% privado na infraestrutura própria.',
      steps: [
        'Instale o Ollama (ollama.com) ou vLLM em um servidor com GPU e baixe um modelo de visão (ex.: ollama pull llama3.2-vision).',
        'Exponha o endpoint /v1 protegido por HTTPS + token Bearer (ou localhost em ambiente de teste local).',
        'Informe a URL base abaixo (ex.: https://ia.suaempresa.com.br/v1). O servidor valida contra SSRF automaticamente.'
      ]
    },
    {
      id: 'openai_compatible',
      name: 'Outro Provedor Compatível OpenAI',
      icon: '⚡',
      supportsFreeTier: true,
      supportsPlatformMode: false,
      needsCustomUrl: true,
      chatNotice: 'Compatível com OpenRouter, Together AI, Groq (Llama 3.2/4 Vision) ou gateway corporativo padrão /v1.',
      pricingHint: 'Conforme tabela do provedor escolhido (ex.: Llama Vision US$ 0,16–0,90/1M tokens).',
      privacyPaid: 'Verifique a política de retenção e treinamento no painel do provedor conectado.',
      privacyFree: 'ATENÇÃO: camadas gratuitas de agregadores podem registrar prompts para treinamento.',
      steps: [
        'Crie uma chave de API no provedor compatível OpenAI (ex.: OpenRouter, Together, Groq).',
        'Informe a URL base HTTPS (terminando em /v1) e a chave Bearer.',
        'Clique em conectar para validar e carregar os modelos de visão disponíveis.'
      ]
    }
  ];

  const STATUS_META = {
    connected: { cls: 'ok', label: 'Conectado' },
    attention: { cls: 'warn', label: 'Atenção' },
    error: { cls: 'danger', label: 'Erro' },
    disconnected: { cls: '', label: 'Desconectado' }
  };

  let activeSubTab = 'meta';
  let cachedState = null;
  let isLoading = false;

  function getBridge() {
    return window.__CALCULAR_APP_BRIDGE__;
  }

  function esc(v) {
    const B = getBridge();
    if (B?.esc) return B.esc(v);
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function getPlanCode(ctx) {
    const sub = ctx?.orgSubscription || window.__CALCULAR_BILLING__?.getState?.()?.subscription;
    return String(sub?.plan_code || ctx?.org?.plan_code || 'empresas').toLowerCase();
  }

  async function callAiGateway(action, payload = {}) {
    const B = getBridge();
    const ctx = B?.getContext?.() || {};
    const orgId = ctx?.org?.id || 'admin-org';
    const role = ctx?.org?.role || 'owner';
    const actorId = ctx?.user?.id || 'admin-user-01';
    const planCode = getPlanCode(ctx);

    const reqBody = {
      action,
      organization_id: orgId,
      actor_role: role,
      actor_id: actorId,
      plan_code: planCode,
      ...payload
    };

    // Em produção (Vercel / Supabase hospedado), chama sempre a Edge Function ai-map-gateway; em localhost admin local, usa /api/ai-gateway
    const cfg = ctx.supabaseConfig || window.CALCULAR_SUPABASE || window.CALCULAR_SUPABASE_CONFIG || {};
    const isLocalHost = ['localhost', '127.0.0.1'].includes(String(location.hostname || '').toLowerCase());
    const useRemoteEdge = Boolean(cfg.url && ((!isLocalHost) || (!ctx.isAdminLocal && ctx.accessToken)));
    const endpoint = useRemoteEdge
      ? `${String(cfg.url).replace(/\/+$/, '')}/functions/v1/ai-map-gateway`
      : '/api/ai-gateway';

    const headers = { 'Content-Type': 'application/json' };
    if (useRemoteEdge) {
      const anonKey = cfg.key || cfg.anonKey || '';
      if (ctx.accessToken) headers.Authorization = `Bearer ${ctx.accessToken}`;
      else if (anonKey) headers.Authorization = `Bearer ${anonKey}`;
      if (anonKey) headers.apikey = anonKey;
    }

    let res;
    try {
      res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(reqBody) });
    } catch {
      return { ok: false, status: 0, error: useRemoteEdge ? 'Edge Function ai-map-gateway indisponível no Supabase. Verifique o deploy da função.' : 'Servidor local /api/ai-gateway indisponível.' };
    }
    const data = await res.json().catch(() => ({ ok: false, error: 'Resposta inválida do servidor de IA.' }));
    if (!res.ok && data.ok !== false) {
      return { ok: false, status: res.status, error: data.error || `Erro HTTP ${res.status}`, ...data };
    }
    return { status: res.status, ...data };
  }

  function formatUsd(val) {
    return 'US$ ' + Number(val || 0).toFixed(2).replace('.', ',');
  }

  function formatInt(val) {
    return Number(val || 0).toLocaleString('pt-BR');
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString('pt-BR'); } catch { return String(iso); }
  }

  function ensureSubtabsHost() {
    const view = document.getElementById('crmIntegrationsView');
    if (!view) return null;
    if (!document.getElementById('intSubtabsBar')) {
      const bar = document.createElement('div');
      bar.id = 'intSubtabsBar';
      bar.className = 'int-subtabs';
      bar.setAttribute('role', 'tablist');
      bar.innerHTML = `
        <button type="button" class="int-subtab active" role="tab" id="tabIntMeta" data-int-subtab="meta">📅 Google Agenda &amp; Meta / WhatsApp</button>
        <button type="button" class="int-subtab" role="tab" id="tabIntAi" data-int-subtab="ai">✨ Inteligência Artificial</button>
      `;

      const metaPane = document.createElement('div');
      metaPane.id = 'crmIntMetaPane';
      while (view.firstChild) metaPane.appendChild(view.firstChild);

      const aiPane = document.createElement('div');
      aiPane.id = 'aiIntPane';
      aiPane.className = 'hidden';

      view.appendChild(bar);
      view.appendChild(metaPane);
      view.appendChild(aiPane);

      bar.querySelectorAll('[data-int-subtab]').forEach((btn) => {
        btn.onclick = () => switchSubTab(btn.dataset.intSubtab);
      });
    }
    return document.getElementById('aiIntPane');
  }

  function switchSubTab(tab) {
    activeSubTab = tab === 'ai' ? 'ai' : 'meta';
    ensureSubtabsHost();
    const metaPane = document.getElementById('crmIntMetaPane');
    const aiPane = document.getElementById('aiIntPane');
    const bMeta = document.getElementById('tabIntMeta');
    const bAi = document.getElementById('tabIntAi');
    if (metaPane) metaPane.classList.toggle('hidden', activeSubTab !== 'meta');
    if (aiPane) aiPane.classList.toggle('hidden', activeSubTab !== 'ai');
    if (bMeta) bMeta.classList.toggle('active', activeSubTab === 'meta');
    if (bAi) bAi.classList.toggle('active', activeSubTab === 'ai');
    if (activeSubTab === 'ai') paintAiPane(true);
  }

  async function paintAiPane(forceReload = false) {
    const pane = ensureSubtabsHost();
    if (!pane) return;
    if (activeSubTab !== 'ai') return;

    const B = getBridge();
    const ctx = B?.getContext?.() || {};
    const isAdmin = ['owner', 'admin'].includes(String(ctx?.org?.role || '').toLowerCase());
    const planCode = getPlanCode(ctx);

    if (!cachedState || forceReload) {
      isLoading = true;
      pane.innerHTML = `<div class="card cardpad"><p style="margin:0;color:var(--muted)">Carregando configurações de Inteligência Artificial e limites do servidor...</p></div>`;
      const resp = await callAiGateway('get_state');
      isLoading = false;
      if (!resp.ok) {
        pane.innerHTML = `<div class="ai-banner danger"><strong>Erro ao carregar integração de IA</strong><p style="margin:0">${esc(resp.error || 'Falha de comunicação com o servidor.')}</p><div><button type="button" class="btn small" id="aiRetryLoad">Tentar novamente</button></div></div>`;
        const retryBtn = document.getElementById('aiRetryLoad');
        if (retryBtn) retryBtn.onclick = () => paintAiPane(true);
        return;
      }
      cachedState = resp;
    }

    const state = cachedState;
    const conns = Array.isArray(state.connections) ? state.connections : [];
    const connByProvider = new Map(conns.map((c) => [c.provider, c]));
    const consent = state.consent || null;
    const consentActive = Boolean(consent && !consent.revoked_at && consent.ai_enabled_for_org);
    const quota = state.quota || {};
    const planBlocked = quota.reason === 'plan_not_eligible' || planCode === 'corretor';
    const primaryConn = conns.find((c) => c.priority_role === 'primary' && c.status === 'connected') || null;
    const fallbackConn = conns.find((c) => c.priority_role === 'fallback' && c.status === 'connected') || null;
    const pct = Number(quota.pct_used || 0);
    const pctCls = pct >= 100 ? 'danger' : (pct >= Number(quota.alert_threshold_pct || 80) ? 'warn' : '');
    const devSettingsMap = new Map((state.development_settings || []).map((d) => [String(d.development_id), d.ai_enabled !== false]));
    const deals = Array.isArray(ctx.deals) ? ctx.deals : [];

    pane.innerHTML = `
      <div class="heading">
        <div>
          <div class="eyebrow">Configuração · Integrações · Inteligência Artificial</div>
          <h1>Inteligência Artificial para Mapas</h1>
          <p>Conecte o provedor de IA de sua preferência (BYOK ou cota da plataforma) para apoiar a leitura de plantas com cofre criptografado no servidor, limites mensais e fallback automático para o modo sem IA.</p>
        </div>
        <div class="actions">
          <button type="button" class="btn small" id="aiRefreshBtn">🔄 Atualizar painel</button>
        </div>
      </div>

      ${planBlocked ? `
        <div class="ai-banner danger" id="aiPlanBlockedBanner">
          <strong>Recurso disponível a partir do Plano Imobiliárias, Incorporadoras e Loteadoras</strong>
          <p style="margin:0;font-size:13px">O plano atual (<code>${esc(planCode)}</code>) não inclui identificação assistida por IA no servidor. A importação de mapas no modo sem IA (vetorial + OCR) continua normalmente disponível.</p>
          <div><button type="button" class="btn small primary" id="aiGoToPlans">Ver Planos CalcuLar</button></div>
        </div>
      ` : ''}

      ${!isAdmin ? `
        <div class="ai-banner warn" id="aiReadonlyBanner">
          <strong>Modo somente leitura (${esc(ctx?.org?.role || 'membro')})</strong>
          <p style="margin:0;font-size:13px">Somente proprietários e administradores podem conectar chaves, aceitar consentimento LGPD ou alterar limites de custo. Nenhuma chave de API é exibida no navegador.</p>
        </div>
      ` : ''}

      <!-- Consentimento LGPD e Privacidade -->
      <div class="ai-banner ${consentActive ? 'ok' : 'warn'}" id="aiConsentCard">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div>
            <strong>${consentActive ? '✅ Consentimento LGPD & Confidencialidade Ativo' : '⚠️ Consentimento LGPD Obrigatório antes do 1º envio'}</strong>
            <div style="font-size:12px;color:var(--muted);margin-top:2px">
              ${consentActive
                ? `Registrado por <b>${esc(consent.accepted_by || 'administrador')}</b> em ${esc(formatDateTime(consent.accepted_at))} · Versão ${esc(consent.consent_version)} · Camada gratuita/treinamento: <b>${consent.allows_free_tier_training ? 'Permitida com ciência' : 'Não autorizada'}</b>`
                : 'Nenhuma planta ou dado cadastral é enviado a provedores externos antes do aceite registrado.'}
            </div>
          </div>
          ${isAdmin && !planBlocked ? `
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${consentActive
                ? `<button type="button" class="btn small danger" id="aiRevokeConsentBtn">Desligar IA / Revogar aceite</button>`
                : `<button type="button" class="btn small primary" id="aiOpenConsentBtn">Ler e aceitar termo LGPD</button>`}
            </div>
          ` : ''}
        </div>
        <div class="ai-consent-quote">${esc(CONSENT_TEXT)}</div>
      </div>

      <!-- Painel de Uso e Limites Mensais -->
      <div class="ai-kpi-grid" id="aiUsageKpis">
        <div class="ai-kpi-card">
          <div class="ai-kpi-label">Análises no mês</div>
          <div class="ai-kpi-val" id="aiKpiCalls">${formatInt(quota.calls_used || 0)} <span style="font-size:13px;font-weight:600;color:var(--muted)">/ ${quota.call_limit != null ? formatInt(quota.call_limit) : 'ilimitado'}</span></div>
          <div class="ai-kpi-sub">Plano: <b>${esc(planCode)}</b></div>
        </div>
        <div class="ai-kpi-card">
          <div class="ai-kpi-label">Tokens estimados (mês)</div>
          <div class="ai-kpi-val" id="aiKpiTokens">${formatInt((quota.input_tokens || 0) + (quota.output_tokens || 0))}</div>
          <div class="ai-kpi-sub">Entrada: ${formatInt(quota.input_tokens || 0)} · Saída: ${formatInt(quota.output_tokens || 0)}</div>
        </div>
        <div class="ai-kpi-card">
          <div class="ai-kpi-label">Custo estimado (mês)</div>
          <div class="ai-kpi-val" id="aiKpiCost">${formatUsd(quota.cost_used_usd || 0)}</div>
          <div class="ai-kpi-sub">Teto: <b>${quota.budget_usd != null ? formatUsd(quota.budget_usd) : 'sem teto'}</b> (${pct}%)</div>
          <div class="ai-progress-track"><div class="ai-progress-fill ${pctCls}" style="width:${Math.min(100, pct)}%"></div></div>
        </div>
        <div class="ai-kpi-card">
          <div class="ai-kpi-label">Ordem de Fallback</div>
          <div class="ai-kpi-val" style="font-size:14px;margin-top:6px">
            1º ${esc(primaryConn ? primaryConn.display_name : 'Nenhum')}<br>
            <span style="font-size:12px;font-weight:600;color:var(--muted)">2º ${esc(fallbackConn ? fallbackConn.display_name : 'Sem alternativo')} → 3º Modo sem IA</span>
          </div>
        </div>
      </div>

      ${quota.alert_triggered || !quota.allowed && ['monthly_call_limit_reached', 'monthly_budget_reached'].includes(quota.reason) ? `
        <div class="ai-banner ${pct >= 100 ? 'danger' : 'warn'}" id="aiQuotaAlertBanner">
          <strong>${pct >= 100 ? '🛑 Bloqueio preventivo ativado no servidor (100% do limite)' : '⚠️ Alerta de consumo de IA (' + pct + '% do limite mensal)'}</strong>
          <p style="margin:0;font-size:13px">${esc(quota.message || 'O consumo mensal está próximo ou atingiu o teto configurado. A importação de mapas continua funcionando no modo sem IA.')}</p>
        </div>
      ` : ''}

      <!-- Regra de transparência sobre assinaturas de chat -->
      <div class="card cardpad" style="margin-bottom:16px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
          <div style="font-size:13px;line-height:1.5">
            <strong>Transparência sobre contas e chaves de API:</strong> Assinaturas de chat (ChatGPT Plus, Claude Pro, Gemini Advanced, Meta AI pessoal) <b>não</b> incluem chave de API. Conecte sempre uma <b>chave de API oficial</b> (armazenada criptografada em AES-256-GCM no servidor — o navegador vê apenas os últimos 4 dígitos).
          </div>
          <div class="ai-fallback-chain">
            <span class="ai-fallback-step">1. IA Principal</span>
            <span>→</span>
            <span class="ai-fallback-step">2. IA Alternativa</span>
            <span>→</span>
            <span class="ai-fallback-step">3. Sem IA (OCR + Vetorial)</span>
          </div>
        </div>
      </div>

      <!-- Grade de Provedores -->
      <div class="ai-provider-grid" id="aiProviderCardsGrid">
        ${PROVIDERS.map((p) => renderProviderCard(p, connByProvider.get(p.id), isAdmin, planBlocked)).join('')}
      </div>

      <!-- Controle por Empreendimento -->
      <div class="card cardpad" style="margin-bottom:16px">
        <div class="section-head">
          <div>
            <h2>Controle de IA por Empreendimento</h2>
            <p>Desative a IA em empreendimentos confidenciais ou que devam usar apenas o modo vetorial/OCR local.</p>
          </div>
        </div>
        <div class="tablewrap">
          <table class="table">
            <thead><tr><th>Empreendimento</th><th>IA na Importação de Mapas</th><th>Situação</th></tr></thead>
            <tbody id="aiDevToggleRows">
              ${deals.length ? deals.map((d) => {
                const enabled = devSettingsMap.has(String(d.id)) ? devSettingsMap.get(String(d.id)) : true;
                return `<tr>
                  <td><strong>${esc(d.name || d.id)}</strong></td>
                  <td>
                    <label style="display:inline-flex;align-items:center;gap:8px;cursor:${isAdmin && !planBlocked ? 'pointer' : 'default'}">
                      <input type="checkbox" data-ai-dev-toggle="${esc(d.id)}" ${enabled ? 'checked' : ''} ${isAdmin && !planBlocked ? '' : 'disabled'}>
                      ${enabled ? 'Permitir apoio da IA' : 'Somente modo sem IA'}
                    </label>
                  </td>
                  <td><span class="ai-pill ${enabled ? 'ok' : ''}">${enabled ? 'Ativo' : 'Desligado'}</span></td>
                </tr>`;
              }).join('') : '<tr><td colspan="3" class="empty">Nenhum empreendimento cadastrado ainda.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      <!-- Histórico de Uso e Auditoria (sem segredos nem conteúdo de plantas) -->
      <div class="grid">
        <div class="card cardpad col6">
          <div class="section-head">
            <div><h2>Histórico de Chamadas e Custo (Sem Conteúdo)</h2><p>Tokens e custos estimados por chamada. Nenhuma planta ou resposta da IA é registrada aqui.</p></div>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Data</th><th>Provedor / Modelo</th><th>Ação</th><th>Custo Est.</th><th>Status</th></tr></thead>
              <tbody>
                ${(state.usage_logs || []).length ? state.usage_logs.slice(0, 15).map((l) => `<tr>
                  <td style="font-size:12px">${esc(formatDateTime(l.created_at))}</td>
                  <td><strong>${esc(l.provider)}</strong><br><span class="mini">${esc(l.model_id || '—')}</span></td>
                  <td style="font-size:12px">${esc(l.action)}</td>
                  <td style="font-size:12px">${formatUsd(l.estimated_cost_usd)}</td>
                  <td><span class="ai-pill ${l.status === 'ok' || l.status === 'schema_retry_ok' ? 'ok' : (l.status === 'fallback_used' ? 'warn' : 'danger')}">${esc(l.status)}</span></td>
                </tr>`).join('') : '<tr><td colspan="5" class="empty">Nenhuma chamada de IA registrada neste mês.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>

        <div class="card cardpad col6">
          <div class="section-head">
            <div><h2>Auditoria de Segurança e Chaves</h2><p>Registro imutável de conexões, remoções, consentimentos e alterações de limite (sem segredos).</p></div>
          </div>
          <div class="tablewrap">
            <table class="table">
              <thead><tr><th>Data</th><th>Evento</th><th>Provedor</th><th>Detalhes</th></tr></thead>
              <tbody>
                ${(state.audit_logs || []).length ? state.audit_logs.slice(0, 15).map((a) => `<tr>
                  <td style="font-size:12px">${esc(formatDateTime(a.created_at))}</td>
                  <td><code>${esc(a.event_type)}</code></td>
                  <td style="font-size:12px">${esc(a.provider || '—')}</td>
                  <td style="font-size:11.5px;color:var(--muted)">${esc(JSON.stringify(a.metadata_json || {}).slice(0, 110))}</td>
                </tr>`).join('') : '<tr><td colspan="4" class="empty">Sem eventos de auditoria ainda.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    bindAiPaneEvents(state, isAdmin, planBlocked);
  }

  function renderProviderCard(p, conn, isAdmin, planBlocked) {
    const status = conn?.status || 'disconnected';
    const stMeta = STATUS_META[status] || STATUS_META.disconnected;
    const isConnected = status === 'connected';
    const models = Array.isArray(conn?.available_models_json) ? conn.available_models_json : [];
    const selectedModel = conn?.selected_model || '';
    const isTrainingModel = Boolean(
      (conn?.provider_plan_tier === 'free' && p.supportsFreeTier) ||
      String(selectedModel).toLowerCase().includes('contributor')
    );

    return `
      <article class="ai-provider-card ${isConnected ? 'is-connected' : ''}" data-ai-card="${esc(p.id)}">
        <div class="ai-provider-head">
          <div>
            <div class="ai-provider-title"><span>${p.icon}</span><span>${esc(p.name)}</span></div>
          </div>
          <div class="ai-badge-row">
            <span class="ai-pill ${stMeta.cls}">${esc(stMeta.label)}</span>
            ${conn?.priority_role === 'primary' ? '<span class="ai-pill primary">Principal</span>' : ''}
            ${conn?.priority_role === 'fallback' ? '<span class="ai-pill purple">Alternativo</span>' : ''}
            ${isConnected && conn?.provider_plan_tier === 'free' ? '<span class="ai-pill warn">Gratuito (treina)</span>' : ''}
            ${isConnected && conn?.provider_plan_tier === 'self_hosted' ? '<span class="ai-pill ok">Servidor próprio</span>' : ''}
          </div>
        </div>

        <div class="ai-meta-box">
          <div><b>Assinatura vs API:</b> ${esc(p.chatNotice)}</div>
          <div style="margin-top:4px"><b>Referência de preço:</b> ${esc(p.pricingHint)}</div>
          ${isConnected ? `
            <div style="margin-top:6px;padding-top:6px;border-top:1px dashed var(--border,#cbd5e1)">
              <b>Chave no cofre:</b> <code>${esc(conn.api_key_last4 || (p.id === 'ollama_self_hosted' ? 'sem chave' : '••••'))}</code> ·
              <b>Modo:</b> ${conn.billing_mode === 'platform' ? 'Cota da plataforma' : 'Chave própria (BYOK)'} ·
              <b>Validado em:</b> ${esc(formatDateTime(conn.last_validated_at))}
              ${conn.custom_base_url ? `<br><b>Endpoint:</b> <code>${esc(conn.custom_base_url)}</code>` : ''}
            </div>
          ` : ''}
          ${conn?.last_error ? `<div style="margin-top:6px;color:#dc2626"><b>Último erro:</b> ${esc(conn.last_error)}</div>` : ''}
        </div>

        <div class="ai-privacy-note ${isTrainingModel ? '' : 'safe'}">
          ${isTrainingModel ? esc(p.privacyFree) : esc(p.privacyPaid)}
        </div>

        ${isConnected && isAdmin && !planBlocked ? `
          <div class="ai-controls-row">
            <div class="field" style="margin:0">
              <label style="font-size:11.5px">Modelo de visão (API do provedor)</label>
              <select data-ai-model-sel="${esc(conn.id)}">
                <option value="">Automático (melhor modelo de visão)</option>
                ${models.map((m) => `<option value="${esc(m.id)}" ${m.id === selectedModel ? 'selected' : ''}>${esc(m.label || m.id)}${m.trains_on_data_risk ? ' [treina]' : ''}</option>`).join('')}
              </select>
            </div>
            <div class="field" style="margin:0">
              <label style="font-size:11.5px">Prioridade no fallback</label>
              <select data-ai-role-sel="${esc(conn.id)}">
                <option value="primary" ${conn.priority_role === 'primary' ? 'selected' : ''}>1º — Principal</option>
                <option value="fallback" ${conn.priority_role === 'fallback' ? 'selected' : ''}>2º — Alternativo (Fallback)</option>
                <option value="inactive" ${conn.priority_role === 'inactive' ? 'selected' : ''}>Inativo</option>
              </select>
            </div>
          </div>
        ` : ''}

        <div class="ai-actions-row">
          ${isAdmin && !planBlocked ? `
            <button type="button" class="btn small primary" data-ai-connect="${esc(p.id)}">${isConnected ? '🔑 Trocar chave / Limites' : '🔗 Conectar provedor'}</button>
            ${isConnected ? `<button type="button" class="btn small" data-ai-validate="${esc(conn.id)}">Testar &amp; listar modelos</button>` : ''}
            ${isConnected ? `<button type="button" class="btn small danger" data-ai-disconnect="${esc(conn.id)}">Remover chave</button>` : ''}
          ` : `<span class="mini">${planBlocked ? 'Disponível a partir do plano Empresas.' : 'Somente proprietários e administradores configuram.'}</span>`}
        </div>

        <details class="ai-guide">
          <summary>📘 Como obter a chave e conectar (${esc(p.name)})</summary>
          <ol>${p.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
        </details>
      </article>
    `;
  }

  function bindAiPaneEvents(state, isAdmin, planBlocked) {
    const B = getBridge();
    const conns = Array.isArray(state.connections) ? state.connections : [];
    const connByProvider = new Map(conns.map((c) => [c.provider, c]));

    const refreshBtn = document.getElementById('aiRefreshBtn');
    if (refreshBtn) refreshBtn.onclick = () => paintAiPane(true);

    const plansBtn = document.getElementById('aiGoToPlans');
    if (plansBtn) plansBtn.onclick = () => document.querySelector('.nav button[data-view="plans"]')?.click();

    const openConsentBtn = document.getElementById('aiOpenConsentBtn');
    if (openConsentBtn) openConsentBtn.onclick = () => openConsentModal(state.consent);

    const revokeConsentBtn = document.getElementById('aiRevokeConsentBtn');
    if (revokeConsentBtn) revokeConsentBtn.onclick = async () => {
      if (!confirm('Desligar a IA da empresa e revogar o consentimento? O modo sem IA continuará funcionando normalmente.')) return;
      const r = await callAiGateway('revoke_consent');
      if (!r.ok) { B?.toast?.(r.error || 'Erro ao revogar consentimento.'); return; }
      B?.toast?.('Consentimento revogado e IA desativada para a empresa.');
      await paintAiPane(true);
    };

    document.querySelectorAll('[data-ai-connect]').forEach((btn) => {
      btn.onclick = () => openConnectModal(btn.dataset.aiConnect, connByProvider.get(btn.dataset.aiConnect));
    });

    document.querySelectorAll('[data-ai-validate]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        const r = await callAiGateway('validate_provider', { connection_id: btn.dataset.aiValidate });
        btn.disabled = false;
        B?.toast?.(r.ok ? 'Conexão validada e lista de modelos atualizada!' : (r.error || 'Falha ao validar conexão.'));
        await paintAiPane(true);
      };
    });

    document.querySelectorAll('[data-ai-disconnect]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('Remover a chave criptografada do cofre e desconectar este provedor?')) return;
        const r = await callAiGateway('disconnect_provider', { connection_id: btn.dataset.aiDisconnect });
        if (!r.ok) { B?.toast?.(r.error || 'Erro ao desconectar.'); return; }
        B?.toast?.('Chave removida do cofre com sucesso.');
        await paintAiPane(true);
      };
    });

    document.querySelectorAll('[data-ai-model-sel]').forEach((sel) => {
      sel.onchange = async () => {
        const val = sel.value;
        if (val.toLowerCase().includes('contributor')) {
          if (!confirm('Atenção: modelos "-contributor" permitem que o provedor use os dados enviados para treinamento. Deseja realmente selecionar este modelo?')) {
            await paintAiPane(false);
            return;
          }
        }
        const r = await callAiGateway('update_settings', { connection_id: sel.dataset.aiModelSel, selected_model: val || null });
        B?.toast?.(r.ok ? 'Modelo padrão atualizado.' : (r.error || 'Erro ao salvar modelo.'));
        await paintAiPane(true);
      };
    });

    document.querySelectorAll('[data-ai-role-sel]').forEach((sel) => {
      sel.onchange = async () => {
        const r = await callAiGateway('update_settings', { connection_id: sel.dataset.aiRoleSel, priority_role: sel.value });
        B?.toast?.(r.ok ? 'Prioridade de fallback atualizada.' : (r.error || 'Erro ao atualizar prioridade.'));
        await paintAiPane(true);
      };
    });

    document.querySelectorAll('[data-ai-dev-toggle]').forEach((chk) => {
      chk.onchange = async () => {
        if (!isAdmin || planBlocked) return;
        const r = await callAiGateway('toggle_development_ai', { development_id: chk.dataset.aiDevToggle, ai_enabled: chk.checked });
        B?.toast?.(r.ok ? (chk.checked ? 'IA habilitada para o empreendimento.' : 'IA desativada para o empreendimento.') : (r.error || 'Erro ao atualizar.'));
        await paintAiPane(true);
      };
    });
  }

  function openConsentModal(existing) {
    const B = getBridge();
    B.openModal(
      'Termo de Consentimento LGPD — Inteligência Artificial',
      'Obrigatório antes do primeiro envio de plantas e resumo cadastral a provedores de IA externos.',
      `
        <div class="ai-consent-quote" style="margin-bottom:12px">${esc(CONSENT_TEXT)}</div>
        <label style="display:flex;gap:8px;align-items:flex-start;margin-bottom:10px;font-size:13px;cursor:pointer">
          <input type="checkbox" id="aiConsentMainChk" checked>
          <span><strong>Confirmo autorização da empresa</strong> para envio da planta e resumo técnico cadastral (sem dados pessoais de clientes) ao provedor de IA selecionado.</span>
        </label>
        <label style="display:flex;gap:8px;align-items:flex-start;font-size:12.5px;cursor:pointer;color:var(--muted)">
          <input type="checkbox" id="aiConsentFreeChk" ${existing?.allows_free_tier_training ? 'checked' : ''}>
          <span>Opcional: autorizo também o uso de camadas gratuitas de API ou modelos <code>-contributor</code>, ciente de que o provedor poderá usar os dados enviados para treinamento conforme seus termos.</span>
        </label>
      `,
      async () => {
        if (!document.getElementById('aiConsentMainChk')?.checked) {
          throw new Error('Marque a confirmação de autorização da empresa para prosseguir.');
        }
        const r = await callAiGateway('save_consent', {
          consent_version: CONSENT_VERSION,
          consent_text: CONSENT_TEXT,
          allows_external_providers: true,
          allows_free_tier_training: Boolean(document.getElementById('aiConsentFreeChk')?.checked),
          ai_enabled_for_org: true
        });
        if (!r.ok) throw new Error(r.error || 'Falha ao registrar consentimento.');
        B.toast('Consentimento LGPD registrado com sucesso!');
        await paintAiPane(true);
      }
    );
  }

  function openConnectModal(providerId, existing) {
    const B = getBridge();
    const p = PROVIDERS.find((x) => x.id === providerId);
    if (!p) return;

    const defaultTier = existing?.provider_plan_tier || (p.id === 'ollama_self_hosted' ? 'self_hosted' : 'paid');
    const defaultBilling = existing?.billing_mode || 'byok';

    B.openModal(
      `${existing?.status === 'connected' ? 'Atualizar' : 'Conectar'} — ${p.name}`,
      'A chave é validada imediatamente no servidor, criptografada em AES-256-GCM e nunca volta ao navegador.',
      `
        <div class="ai-privacy-note" style="margin-bottom:12px">${esc(p.chatNotice)}</div>
        <div class="grid">
          <div class="field col6">
            <label>Modo de faturamento</label>
            <select id="aiConnBilling">
              <option value="byok" ${defaultBilling === 'byok' ? 'selected' : ''}>Chave própria da empresa (BYOK)</option>
              ${p.supportsPlatformMode ? `<option value="platform" ${defaultBilling === 'platform' ? 'selected' : ''}>Cota gerenciada da plataforma CalcuLar</option>` : ''}
            </select>
          </div>
          <div class="field col6">
            <label>Plano da conta no provedor</label>
            <select id="aiConnTier">
              ${p.id === 'ollama_self_hosted'
                ? '<option value="self_hosted" selected>Servidor próprio (100% privado)</option>'
                : `
                  <option value="paid" ${defaultTier === 'paid' ? 'selected' : ''}>Plano Pago (API não treina por padrão)</option>
                  ${p.supportsFreeTier ? `<option value="free" ${defaultTier === 'free' ? 'selected' : ''}>Camada Gratuita / Contributor (pode treinar)</option>` : ''}
                `}
            </select>
          </div>
          ${p.needsCustomUrl ? `
            <div class="field col12">
              <label>URL Base do Servidor (/v1) *</label>
              <input id="aiConnBaseUrl" placeholder="${p.id === 'ollama_self_hosted' ? 'https://ia.suaempresa.com.br/v1' : 'https://openrouter.ai/api/v1'}" value="${esc(existing?.custom_base_url || '')}">
            </div>
          ` : ''}
          <div class="field col12" id="aiConnKeyWrap">
            <label>Chave de API ${p.id === 'ollama_self_hosted' ? '(opcional se o servidor exigir Bearer)' : '*'}</label>
            <input id="aiConnApiKey" type="password" autocomplete="new-password" placeholder="${existing?.api_key_last4 ? 'Chave atual: ' + existing.api_key_last4 + ' — digite nova chave para substituir' : 'Cole a chave de API do provedor'}">
            <div class="mini" style="margin-top:4px">Em ambiente de teste local sem gasto, aceita chaves com prefixo <code>test-valid-...</code> (ou <code>test-invalid-...</code> para testar rejeição).</div>
          </div>
          <div class="field col4">
            <label>Limite mensal (análises)</label>
            <input id="aiConnCallLimit" type="number" min="0" placeholder="ex.: 30" value="${existing?.monthly_call_limit != null ? esc(existing.monthly_call_limit) : ''}">
          </div>
          <div class="field col4">
            <label>Teto mensal (US$)</label>
            <input id="aiConnBudget" type="number" min="0" step="0.5" placeholder="ex.: 25" value="${existing?.monthly_budget_usd != null ? esc(existing.monthly_budget_usd) : '25'}">
          </div>
          <div class="field col4">
            <label>Alerta em (%)</label>
            <input id="aiConnAlertPct" type="number" min="10" max="100" value="${esc(existing?.alert_threshold_pct || 80)}">
          </div>
          <div class="field col12">
            <label>Papel na ordem de fallback</label>
            <select id="aiConnPriority">
              <option value="primary" ${existing?.priority_role === 'primary' ? 'selected' : ''}>1º — Provedor Principal</option>
              <option value="fallback" ${existing?.priority_role === 'fallback' ? 'selected' : ''}>2º — Provedor Alternativo (Fallback)</option>
              <option value="inactive" ${existing?.priority_role === 'inactive' ? 'selected' : ''}>Conectado (Inativo)</option>
            </select>
          </div>
        </div>
        <div id="aiFreeTierAckBox" class="ai-privacy-note" style="margin-top:8px;display:${defaultTier === 'free' ? 'block' : 'none'}">
          <strong>Aviso de Privacidade (Camada Gratuita / Contributor):</strong> ${esc(p.privacyFree)}
          <label style="display:flex;gap:8px;align-items:flex-start;margin-top:8px;cursor:pointer">
            <input type="checkbox" id="aiConnFreeAck" ${existing?.allows_training_tier_ack ? 'checked' : ''}>
            <span>Estou ciente de que este plano/modelo pode utilizar os dados enviados para treinamento pelo provedor, sob responsabilidade da minha empresa.</span>
          </label>
        </div>
      `,
      async () => {
        const billingMode = document.getElementById('aiConnBilling').value;
        const planTier = document.getElementById('aiConnTier').value;
        const apiKey = (document.getElementById('aiConnApiKey')?.value || '').trim();
        const customBaseUrl = (document.getElementById('aiConnBaseUrl')?.value || '').trim();
        const freeAck = Boolean(document.getElementById('aiConnFreeAck')?.checked);

        if (planTier === 'free' && !freeAck) {
          throw new Error('Marque a ciência sobre uso de dados em camada gratuita antes de conectar.');
        }
        if (billingMode === 'byok' && p.id !== 'ollama_self_hosted' && !apiKey) {
          throw new Error('Informe a chave de API para validação no servidor.');
        }

        const r = await callAiGateway('connect_provider', {
          provider: p.id,
          display_name: p.name,
          billing_mode: billingMode,
          provider_plan_tier: planTier,
          api_key: apiKey,
          custom_base_url: customBaseUrl || null,
          priority_role: document.getElementById('aiConnPriority').value,
          monthly_call_limit: document.getElementById('aiConnCallLimit').value,
          monthly_budget_usd: document.getElementById('aiConnBudget').value,
          alert_threshold_pct: document.getElementById('aiConnAlertPct').value,
          allows_training_tier_ack: freeAck
        });
        if (!r.ok) throw new Error(r.error || 'Falha ao conectar provedor.');
        B.toast(`${p.name} validado e conectado (${r.models_count || 0} modelos de visão encontrados)!`);
        await paintAiPane(true);
      }
    );

    setTimeout(() => {
      const tierSel = document.getElementById('aiConnTier');
      const ackBox = document.getElementById('aiFreeTierAckBox');
      const billSel = document.getElementById('aiConnBilling');
      const keyWrap = document.getElementById('aiConnKeyWrap');
      if (tierSel && ackBox) {
        tierSel.onchange = () => { ackBox.style.display = tierSel.value === 'free' ? 'block' : 'none'; };
      }
      if (billSel && keyWrap) {
        const syncKeyVis = () => { keyWrap.style.display = billSel.value === 'platform' ? 'none' : 'block'; };
        billSel.onchange = syncKeyVis;
        syncKeyVis();
      }
    }, 30);
  }

  function paint() {
    ensureSubtabsHost();
    if (activeSubTab === 'ai') paintAiPane(false);
  }

  function openAiTab() {
    document.querySelector('.nav button[data-view="crmIntegrations"]')?.click();
    setTimeout(() => switchSubTab('ai'), 40);
  }

  window.__CALCULAR_AI_INTEGRATIONS__ = {
    CONSENT_VERSION,
    CONSENT_TEXT,
    PROVIDERS,
    callAiGateway,
    paint,
    openAiTab,
    switchSubTab
  };
})();
