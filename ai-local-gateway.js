/* ============================================================================
 * CalcuLar — Gateway Local de Provedores de IA (espelho seguro da Edge Function
 * supabase/functions/ai-map-gateway/index.ts para desenvolvimento e testes E2E)
 *
 * Regras de segurança:
 *   - Cofre criptografado em AES-256-GCM (Node crypto) exclusivo do servidor
 *   - Chaves NUNCA retornam ao navegador (apenas api_key_last4) e NUNCA vão para log
 *   - Isolamento estrito por organization_id (multiempresa)
 *   - Imposição no servidor de papel (owner/admin), plano (Plano 2+), consentimento
 *     LGPD, toggle por empreendimento e teto mensal de chamadas / custo USD
 *   - Proteção anti-SSRF em URLs personalizadas
 * ============================================================================ */
'use strict';

const crypto = require('crypto');

const VALID_PROVIDERS = ['gemini', 'openai', 'anthropic', 'meta_muse', 'ollama_self_hosted', 'openai_compatible'];

// Chave efêmera de criptografia do servidor local (ou env AI_SECRETS_ENCRYPTION_KEY)
const SERVER_ENC_KEY = crypto
  .createHash('sha256')
  .update(String(process.env.AI_SECRETS_ENCRYPTION_KEY || 'calcular-local-dev-vault-key-' + process.pid))
  .digest();

// Estado em memória do servidor local isolado por organization_id
const orgVaultStore = new Map();

function getOrgState(orgId) {
  const key = String(orgId || 'admin-org');
  if (!orgVaultStore.has(key)) {
    orgVaultStore.set(key, {
      connections: new Map(), // provider -> connection metadata (SEM chave)
      secrets: new Map(),     // connection_id -> { cipherB64, ivB64, tagB64, rotated_at }
      consent: null,
      developmentSettings: new Map(), // devId -> { development_id, ai_enabled, updated_at }
      usageLogs: [],
      auditLogs: []
    });
  }
  return orgVaultStore.get(key);
}

function encryptApiKey(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SERVER_ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    cipherB64: enc.toString('base64'),
    ivB64: iv.toString('base64'),
    tagB64: tag.toString('base64'),
    rotated_at: new Date().toISOString()
  };
}

function decryptApiKey(secretRec) {
  const iv = Buffer.from(secretRec.ivB64, 'base64');
  const tag = Buffer.from(secretRec.tagB64, 'base64');
  const enc = Buffer.from(secretRec.cipherB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', SERVER_ENC_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

function maskKeyLast4(raw) {
  const s = String(raw || '').trim();
  if (s.length <= 4) return '••••';
  return '••••' + s.slice(-4);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function validateCustomBaseUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const host = u.hostname.toLowerCase();
    const isLocalTest = host === '127.0.0.1' || host === 'localhost';
    if (u.protocol !== 'https:' && !(isLocalTest && u.protocol === 'http:')) {
      return { ok: false, error: 'Use HTTPS para servidor próprio (HTTP permitido apenas em localhost para testes locais).' };
    }
    if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === '0.0.0.0') {
      return { ok: false, error: 'Endereço de metadados/loopback bloqueado por segurança (anti-SSRF).' };
    }
    if (!isLocalTest && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(host)) {
      return { ok: false, error: 'Faixa de IP privado bloqueada por segurança (anti-SSRF).' };
    }
    return { ok: true, normalized: u.origin + u.pathname.replace(/\/+$/, '') };
  } catch {
    return { ok: false, error: 'URL base inválida.' };
  }
}

function getSandboxModels(provider, planTier) {
  const catalogs = {
    gemini: [
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Visão + JSON)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: planTier === 'free', tier_hint: 'balanced' },
      { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite (Econômico)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: planTier === 'free', tier_hint: 'economic' },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Multimodal)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: planTier === 'free', tier_hint: 'balanced' },
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Raciocínio Avançado)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'flagship' }
    ],
    openai: [
      { id: 'gpt-5-mini', label: 'GPT-5 mini (Visão + Econômico)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'economic' },
      { id: 'gpt-5', label: 'GPT-5 (Visão + Alta Precisão)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'balanced' },
      { id: 'gpt-4o-mini', label: 'GPT-4o mini (Visão)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'economic' }
    ],
    anthropic: [
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (Visão + Equilíbrio)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'balanced' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (Visão + Econômico)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'economic' },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (Alta Complexidade)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'flagship' }
    ],
    meta_muse: [
      { id: 'muse-spark-1.3', label: 'Muse Spark 1.3 (Padrão — Não treina)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'balanced' },
      { id: 'muse-ember-1.1', label: 'Muse Ember 1.1 (Econômico)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'economic' },
      { id: 'muse-spark-1.3-contributor', label: 'Muse Spark 1.3 Contributor (Usa dados p/ treino)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: true, tier_hint: 'economic' },
      { id: 'muse-wonder-1.0', label: 'Muse Wonder 1.0 (Avançado)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'flagship' }
    ],
    ollama_self_hosted: [
      { id: 'llama3.2-vision:11b', label: 'Llama 3.2 Vision 11B (Local/Privado)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'self_hosted' },
      { id: 'qwen2.5vl:7b', label: 'Qwen 2.5 VL 7B (Local/Privado)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'self_hosted' }
    ],
    openai_compatible: [
      { id: 'meta-llama/llama-4-scout-vision', label: 'Llama 4 Scout Vision (Compatível OpenAI)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'economic' },
      { id: 'qwen/qwen2.5-vl-72b-instruct', label: 'Qwen 2.5 VL 72B (Compatível OpenAI)', supports_vision: true, supports_structured_output: true, trains_on_data_risk: false, tier_hint: 'balanced' }
    ]
  };
  return catalogs[provider] || [];
}

function pickRecommendedModel(models) {
  const safe = models.filter((m) => m.supports_vision && !m.trains_on_data_risk);
  const pool = safe.length ? safe : models;
  return (pool.find((m) => m.tier_hint === 'balanced') || pool.find((m) => m.tier_hint === 'economic') || pool[0] || {}).id || null;
}

function estimateCostUsd(provider, modelId, inputTokens, outputTokens, planTier) {
  if (provider === 'ollama_self_hosted' || planTier === 'self_hosted') return 0;
  if (provider === 'gemini' && planTier === 'free') return 0;
  const m = String(modelId || '').toLowerCase();
  let inRate = 1.25, outRate = 5.0;
  if (provider === 'gemini') {
    if (m.includes('flash-lite')) { inRate = 0.25; outRate = 1.5; }
    else if (m.includes('carbon') || m.includes('pro')) { inRate = 3.5; outRate = 17.5; }
    else { inRate = 1.0; outRate = 5.0; }
  } else if (provider === 'openai' || provider === 'openai_compatible') {
    if (m.includes('4o-mini')) { inRate = 0.15; outRate = 0.6; }
    else if (m.includes('mini')) { inRate = 0.25; outRate = 2.0; }
    else { inRate = 1.25; outRate = 10.0; }
  } else if (provider === 'anthropic') {
    if (m.includes('haiku')) { inRate = 0.10; outRate = 0.50; }
    else if (m.includes('opus')) { inRate = 4.0; outRate = 20.0; }
    else { inRate = 2.0; outRate = 10.0; }
  } else if (provider === 'meta_muse') {
    if (m.includes('contributor')) { inRate = 0.10; outRate = 0.20; }
    else if (m.includes('ember')) { inRate = 0.07; outRate = 0.35; }
    else if (m.includes('wonder')) { inRate = 4.0; outRate = 20.0; }
    else { inRate = 1.25; outRate = 4.25; }
  }
  return Number((((inputTokens / 1e6) * inRate) + ((outputTokens / 1e6) * outRate)).toFixed(6));
}

async function validateAndListModels(provider, apiKey, customBaseUrl, planTier) {
  const keyStr = String(apiKey || '').trim();

  // Chaves de teste determinísticas (sandbox seguro sem gasto real)
  if (keyStr.startsWith('test-invalid') || keyStr === 'invalid') {
    return { ok: false, models: [], errorCode: 'invalid_key', errorMessage: 'Chave de API rejeitada pelo provedor (HTTP 401 — teste).' };
  }
  if (keyStr.startsWith('test-ratelimit')) {
    return { ok: false, models: [], errorCode: 'rate_limited', errorMessage: 'Limite de taxa (HTTP 429) simulado no provedor.' };
  }
  if (keyStr.startsWith('test-down')) {
    return { ok: false, models: [], errorCode: 'provider_down', errorMessage: 'Provedor temporariamente fora do ar (HTTP 503 — teste).' };
  }
  if (keyStr.startsWith('test-valid') || (provider === 'ollama_self_hosted' && String(customBaseUrl || '').includes('test-ollama'))) {
    return { ok: true, models: getSandboxModels(provider, planTier), sandbox: true };
  }

  // Chamada real ao endpoint oficial /models quando o usuário informa uma chave real
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let r;
    if (provider === 'gemini') {
      r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(keyStr)}`, { signal: controller.signal });
    } else if (provider === 'anthropic') {
      r = await fetch('https://api.anthropic.com/v1/models?limit=50', {
        headers: { 'x-api-key': keyStr, 'anthropic-version': '2023-06-01' },
        signal: controller.signal
      });
    } else {
      const base = (customBaseUrl || (provider === 'meta_muse' ? 'https://api.meta.ai/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
      const v1 = base.endsWith('/v1') ? base : `${base}/v1`;
      const headers = keyStr ? { Authorization: `Bearer ${keyStr}` } : {};
      r = await fetch(`${v1}/models`, { headers, signal: controller.signal });
    }
    clearTimeout(timer);

    if (!r.ok) {
      if (r.status === 401 || r.status === 403) {
        return { ok: false, models: [], errorCode: 'invalid_key', errorMessage: 'Chave de API inválida ou sem autorização no provedor.' };
      }
      if (r.status === 429) {
        return { ok: false, models: [], errorCode: 'rate_limited', errorMessage: 'Limite de taxa do provedor atingido (HTTP 429).' };
      }
      return { ok: false, models: [], errorCode: `http_${r.status}`, errorMessage: `Erro ao consultar provedor (HTTP ${r.status}).` };
    }

    const data = await r.json();
    const raw = Array.isArray(data?.models) ? data.models : (Array.isArray(data?.data) ? data.data : []);
    const models = raw.map((m) => {
      const id = String(m.id || m.name || '').replace(/^models\//, '');
      return {
        id,
        label: String(m.displayName || m.display_name || id),
        supports_vision: !/embed|whisper|tts|dall-e|audio|moderation|imagen|veo/i.test(id),
        supports_structured_output: true,
        trains_on_data_risk: (provider === 'gemini' && planTier === 'free') || (provider === 'meta_muse' && id.toLowerCase().includes('contributor')),
        tier_hint: provider === 'ollama_self_hosted' ? 'self_hosted' : (/lite|mini|haiku|ember/i.test(id) ? 'economic' : (/opus|carbon|wonder|pro/i.test(id) ? 'flagship' : 'balanced'))
      };
    }).filter((m) => m.id && m.supports_vision).slice(0, 40);

    return { ok: true, models: models.length ? models : getSandboxModels(provider, planTier) };
  } catch (e) {
    return {
      ok: false,
      models: [],
      errorCode: e?.name === 'AbortError' ? 'timeout' : 'network_error',
      errorMessage: 'Não foi possível alcançar o provedor. Verifique a rede ou use uma chave de teste (prefixo test-valid-...).'
    };
  }
}

function computeQuota(orgId, planCode, developmentId) {
  const st = getOrgState(orgId);
  const pCode = String(planCode || 'empresas').toLowerCase();
  if (pCode === 'corretor') {
    return {
      allowed: false,
      reason: 'plan_not_eligible',
      message: 'A integração de IA para mapas está disponível a partir do plano Imobiliárias, Incorporadoras e Loteadoras.',
      plan_code: pCode,
      calls_used: 0,
      call_limit: 0,
      cost_used_usd: 0,
      budget_usd: 0,
      pct_used: 100
    };
  }

  const now = new Date();
  const monthPrefix = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const monthLogs = st.usageLogs.filter((l) => String(l.created_at || '').startsWith(monthPrefix));
  const callsUsed = monthLogs.filter((l) => ['map_vision_analysis', 'map_review_assistant'].includes(l.action) && ['ok', 'schema_retry_ok', 'fallback_used'].includes(l.status)).length;
  const costUsed = Number(monthLogs.reduce((acc, l) => acc + (Number(l.estimated_cost_usd) || 0), 0).toFixed(6));
  const inputTokens = monthLogs.reduce((acc, l) => acc + (Number(l.input_tokens) || 0), 0);
  const outputTokens = monthLogs.reduce((acc, l) => acc + (Number(l.output_tokens) || 0), 0);

  const primary = [...st.connections.values()].find((c) => c.priority_role === 'primary' && c.status === 'connected') || null;
  const planCallLimit = pCode === 'master' ? null : 30;
  const effectiveCallLimit = primary && primary.billing_mode === 'byok'
    ? (primary.monthly_call_limit != null ? Number(primary.monthly_call_limit) : null)
    : (primary && primary.monthly_call_limit != null && planCallLimit != null
        ? Math.min(planCallLimit, Number(primary.monthly_call_limit))
        : (primary && primary.monthly_call_limit != null ? Number(primary.monthly_call_limit) : planCallLimit));
  const effectiveBudget = primary && primary.monthly_budget_usd != null
    ? Number(primary.monthly_budget_usd)
    : (pCode === 'master' ? null : 25);
  const alertPct = Number(primary?.alert_threshold_pct || 80);

  let pctUsed = 0;
  if (effectiveCallLimit && effectiveCallLimit > 0) pctUsed = Math.max(pctUsed, (callsUsed / effectiveCallLimit) * 100);
  if (effectiveBudget && effectiveBudget > 0) pctUsed = Math.max(pctUsed, (costUsed / effectiveBudget) * 100);
  pctUsed = Number(Math.min(100, pctUsed).toFixed(1));

  if (!st.consent || st.consent.revoked_at || !st.consent.ai_enabled_for_org) {
    return {
      allowed: false,
      reason: 'consent_required',
      message: 'Consentimento LGPD obrigatório pendente ou IA desativada pela empresa.',
      plan_code: pCode,
      calls_used: callsUsed,
      call_limit: effectiveCallLimit,
      cost_used_usd: costUsed,
      budget_usd: effectiveBudget,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      alert_threshold_pct: alertPct,
      alert_triggered: pctUsed >= alertPct,
      pct_used: pctUsed
    };
  }

  if (developmentId) {
    const dSet = st.developmentSettings.get(String(developmentId));
    if (dSet && dSet.ai_enabled === false) {
      return {
        allowed: false,
        reason: 'development_disabled',
        message: 'A IA está desativada para este empreendimento. Continue pelo modo sem IA.',
        plan_code: pCode,
        calls_used: callsUsed,
        call_limit: effectiveCallLimit,
        cost_used_usd: costUsed,
        budget_usd: effectiveBudget,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        alert_threshold_pct: alertPct,
        alert_triggered: pctUsed >= alertPct,
        pct_used: pctUsed
      };
    }
  }

  if (effectiveCallLimit != null && effectiveCallLimit > 0 && callsUsed >= effectiveCallLimit) {
    return {
      allowed: false,
      reason: 'monthly_call_limit_reached',
      message: `Limite mensal de análises com IA atingido (${callsUsed}/${effectiveCallLimit}). Continue pelo modo sem IA ou ajuste o limite.`,
      plan_code: pCode,
      calls_used: callsUsed,
      call_limit: effectiveCallLimit,
      cost_used_usd: costUsed,
      budget_usd: effectiveBudget,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      alert_threshold_pct: alertPct,
      alert_triggered: true,
      pct_used: 100
    };
  }

  if (effectiveBudget != null && effectiveBudget > 0 && costUsed >= effectiveBudget) {
    return {
      allowed: false,
      reason: 'monthly_budget_reached',
      message: `Teto mensal de gasto estimado atingido (US$ ${costUsed.toFixed(2)} / US$ ${effectiveBudget.toFixed(2)}). Bloqueio preventivo ativado no servidor.`,
      plan_code: pCode,
      calls_used: callsUsed,
      call_limit: effectiveCallLimit,
      cost_used_usd: costUsed,
      budget_usd: effectiveBudget,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      alert_threshold_pct: alertPct,
      alert_triggered: true,
      pct_used: 100
    };
  }

  return {
    allowed: true,
    reason: 'ok',
    plan_code: pCode,
    calls_used: callsUsed,
    call_limit: effectiveCallLimit,
    cost_used_usd: costUsed,
    budget_usd: effectiveBudget,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    alert_threshold_pct: alertPct,
    alert_triggered: pctUsed >= alertPct,
    pct_used: pctUsed
  };
}

function pushAudit(st, actorId, eventType, provider, metadata) {
  st.auditLogs.unshift({
    id: crypto.randomUUID(),
    actor_id: actorId || 'admin-user-01',
    event_type: eventType,
    provider: provider || null,
    metadata_json: metadata || {},
    created_at: new Date().toISOString()
  });
  if (st.auditLogs.length > 100) st.auditLogs.length = 100;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function handleLocalAiGateway(req, res) {
  const chunks = [];
  let total = 0;
  for await (const ch of req) {
    total += ch.length;
    if (total > 25 * 1024 * 1024) return sendJson(res, 413, { ok: false, error: 'Payload excede o limite de 25 MB.' });
    chunks.push(ch);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return sendJson(res, 400, { ok: false, error: 'JSON inválido.' });
  }

  const action = String(body.action || '');
  const orgId = String(body.organization_id || '').trim();
  const actorRole = String(body.actor_role || 'owner').toLowerCase();
  const actorId = String(body.actor_id || 'admin-user-01');
  const planCode = String(body.plan_code || 'empresas').toLowerCase();
  if (!orgId) return sendJson(res, 400, { ok: false, error: 'organization_id obrigatório.' });

  const isAdmin = ['owner', 'admin'].includes(actorRole);
  const adminActions = ['connect_provider', 'disconnect_provider', 'validate_provider', 'update_settings', 'save_consent', 'revoke_consent', 'toggle_development_ai', 'simulate_usage_test'];
  if (adminActions.includes(action) && !isAdmin) {
    return sendJson(res, 403, { ok: false, error: 'Somente proprietários e administradores podem configurar integrações de IA.' });
  }

  const st = getOrgState(orgId);

  if (action === 'get_state') {
    const connections = [...st.connections.values()].map((c) => ({ ...c }));
    const quota = computeQuota(orgId, planCode, body.development_id || null);
    return sendJson(res, 200, {
      ok: true,
      role: actorRole,
      connections,
      consent: st.consent ? { ...st.consent } : null,
      quota,
      usage_logs: st.usageLogs.slice(0, 50),
      development_settings: [...st.developmentSettings.values()],
      audit_logs: isAdmin ? st.auditLogs.slice(0, 30) : []
    });
  }

  if (action === 'save_consent') {
    const text = String(body.consent_text || '').trim();
    if (text.length < 30) return sendJson(res, 400, { ok: false, error: 'Texto de consentimento inválido.' });
    st.consent = {
      organization_id: orgId,
      consent_version: String(body.consent_version || '2026-12-v1'),
      consent_text_hash: sha256Hex(text),
      allows_external_providers: body.allows_external_providers !== false,
      allows_free_tier_training: Boolean(body.allows_free_tier_training),
      ai_enabled_for_org: body.ai_enabled_for_org !== false,
      accepted_by: actorId,
      accepted_at: new Date().toISOString(),
      revoked_by: null,
      revoked_at: null
    };
    pushAudit(st, actorId, 'consent_accepted', null, {
      version: st.consent.consent_version,
      allows_free_tier_training: st.consent.allows_free_tier_training
    });
    return sendJson(res, 200, { ok: true, consent: st.consent });
  }

  if (action === 'revoke_consent') {
    if (st.consent) {
      st.consent.ai_enabled_for_org = false;
      st.consent.revoked_by = actorId;
      st.consent.revoked_at = new Date().toISOString();
    }
    pushAudit(st, actorId, 'consent_revoked', null, {});
    return sendJson(res, 200, { ok: true, consent: st.consent });
  }

  if (action === 'connect_provider') {
    const provider = String(body.provider || '');
    if (!VALID_PROVIDERS.includes(provider)) return sendJson(res, 400, { ok: false, error: 'Provedor inválido.' });
    if (planCode === 'corretor') {
      return sendJson(res, 403, { ok: false, code: 'plan_not_eligible', error: 'A integração de IA para mapas está disponível a partir do plano Imobiliárias, Incorporadoras e Loteadoras.' });
    }
    const billingMode = body.billing_mode === 'platform' ? 'platform' : 'byok';
    const planTier = ['free', 'paid', 'self_hosted'].includes(body.provider_plan_tier)
      ? body.provider_plan_tier
      : (provider === 'ollama_self_hosted' ? 'self_hosted' : 'paid');

    if (planTier === 'free' && !body.allows_training_tier_ack) {
      return sendJson(res, 400, { ok: false, error: 'Para camada gratuita, confirme a ciência sobre eventual uso dos dados para treinamento.' });
    }

    let customBaseUrl = null;
    if (provider === 'ollama_self_hosted' || provider === 'openai_compatible') {
      const checkUrl = validateCustomBaseUrl(body.custom_base_url || '');
      if (!checkUrl.ok) return sendJson(res, 400, { ok: false, error: checkUrl.error });
      customBaseUrl = checkUrl.normalized;
    }

    const rawApiKey = billingMode === 'platform'
      ? (process.env[`PLATFORM_AI_${provider.toUpperCase()}_KEY`] || 'test-valid-platform-key-0000')
      : String(body.api_key || '').trim();

    if (billingMode === 'byok' && provider !== 'ollama_self_hosted' && rawApiKey.length < 6) {
      return sendJson(res, 400, { ok: false, error: 'Informe uma chave de API válida.' });
    }

    const startedAt = Date.now();
    const valRes = await validateAndListModels(provider, rawApiKey, customBaseUrl, planTier);
    st.usageLogs.unshift({
      id: crypto.randomUUID(),
      provider,
      billing_mode: billingMode,
      model_id: null,
      action: 'validate_key',
      status: valRes.ok ? 'ok' : 'failed',
      error_code: valRes.errorCode || null,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: 0,
      latency_ms: Date.now() - startedAt,
      created_at: new Date().toISOString()
    });

    if (!valRes.ok) {
      pushAudit(st, actorId, 'key_validation_failed', provider, { error_code: valRes.errorCode });
      return sendJson(res, 400, { ok: false, code: valRes.errorCode, error: valRes.errorMessage });
    }

    const prev = st.connections.get(provider);
    const connId = prev?.id || crypto.randomUUID();
    const hasPrimary = [...st.connections.values()].some((c) => c.priority_role === 'primary' && c.provider !== provider && c.status === 'connected');
    const priorityRole = ['primary', 'fallback', 'inactive'].includes(body.priority_role)
      ? body.priority_role
      : (!hasPrimary ? 'primary' : 'inactive');

    if (priorityRole === 'primary' || priorityRole === 'fallback') {
      for (const c of st.connections.values()) {
        if (c.provider !== provider && c.priority_role === priorityRole) c.priority_role = 'inactive';
      }
    }

    const conn = {
      id: connId,
      organization_id: orgId,
      provider,
      display_name: String(body.display_name || provider).slice(0, 120),
      billing_mode: billingMode,
      provider_plan_tier: planTier,
      status: 'connected',
      api_key_last4: billingMode === 'byok' && rawApiKey ? maskKeyLast4(rawApiKey) : (billingMode === 'platform' ? 'PLAT' : null),
      custom_base_url: customBaseUrl,
      selected_model: body.selected_model || pickRecommendedModel(valRes.models),
      available_models_json: valRes.models,
      priority_role: priorityRole,
      monthly_call_limit: body.monthly_call_limit != null && body.monthly_call_limit !== '' ? Number(body.monthly_call_limit) : null,
      monthly_budget_usd: body.monthly_budget_usd != null && body.monthly_budget_usd !== '' ? Number(body.monthly_budget_usd) : (planCode === 'master' ? null : 25),
      alert_threshold_pct: Number(body.alert_threshold_pct || 80),
      allows_training_tier_ack: Boolean(body.allows_training_tier_ack),
      last_validated_at: new Date().toISOString(),
      last_error: null,
      connected_by: actorId,
      updated_at: new Date().toISOString()
    };

    st.connections.set(provider, conn);
    if (billingMode === 'byok' && rawApiKey) {
      st.secrets.set(connId, encryptApiKey(rawApiKey));
    }

    pushAudit(st, actorId, prev ? 'key_rotated' : 'key_connected', provider, {
      billing_mode: billingMode,
      plan_tier: planTier,
      key_last4: conn.api_key_last4,
      models_found: valRes.models.length
    });

    return sendJson(res, 200, { ok: true, connection: { ...conn }, models_count: valRes.models.length });
  }

  if (action === 'validate_provider') {
    const connId = String(body.connection_id || '');
    const conn = [...st.connections.values()].find((c) => c.id === connId);
    if (!conn) return sendJson(res, 404, { ok: false, error: 'Conexão não encontrada.' });
    let rawKey = '';
    if (conn.billing_mode === 'byok' && conn.provider !== 'ollama_self_hosted') {
      const sec = st.secrets.get(conn.id);
      if (!sec) return sendJson(res, 400, { ok: false, error: 'Chave ausente no cofre.' });
      rawKey = decryptApiKey(sec);
    } else if (conn.billing_mode === 'platform') {
      rawKey = 'test-valid-platform-key-0000';
    }
    const valRes = await validateAndListModels(conn.provider, rawKey, conn.custom_base_url, conn.provider_plan_tier);
    conn.status = valRes.ok ? 'connected' : 'error';
    conn.last_error = valRes.ok ? null : valRes.errorMessage;
    conn.last_validated_at = new Date().toISOString();
    if (valRes.ok) conn.available_models_json = valRes.models;
    return sendJson(res, valRes.ok ? 200 : 400, { ok: valRes.ok, connection: { ...conn }, error: valRes.errorMessage || null });
  }

  if (action === 'disconnect_provider') {
    const connId = String(body.connection_id || '');
    const conn = [...st.connections.values()].find((c) => c.id === connId);
    if (!conn) return sendJson(res, 404, { ok: false, error: 'Conexão não encontrada.' });
    st.secrets.delete(conn.id);
    conn.status = 'disconnected';
    conn.api_key_last4 = null;
    conn.priority_role = 'inactive';
    conn.last_error = null;
    pushAudit(st, actorId, 'key_removed', conn.provider, {});
    return sendJson(res, 200, { ok: true });
  }

  if (action === 'update_settings') {
    const connId = String(body.connection_id || '');
    const conn = [...st.connections.values()].find((c) => c.id === connId);
    if (!conn) return sendJson(res, 404, { ok: false, error: 'Conexão não encontrada.' });
    const nextRole = ['primary', 'fallback', 'inactive'].includes(body.priority_role) ? body.priority_role : conn.priority_role;
    if (nextRole === 'primary' || nextRole === 'fallback') {
      for (const c of st.connections.values()) {
        if (c.id !== conn.id && c.priority_role === nextRole) c.priority_role = 'inactive';
      }
    }
    conn.priority_role = nextRole;
    if (body.selected_model !== undefined) conn.selected_model = body.selected_model || null;
    if (body.monthly_call_limit !== undefined) conn.monthly_call_limit = body.monthly_call_limit === '' || body.monthly_call_limit === null ? null : Number(body.monthly_call_limit);
    if (body.monthly_budget_usd !== undefined) conn.monthly_budget_usd = body.monthly_budget_usd === '' || body.monthly_budget_usd === null ? null : Number(body.monthly_budget_usd);
    if (body.alert_threshold_pct !== undefined) conn.alert_threshold_pct = Math.max(10, Math.min(100, Number(body.alert_threshold_pct) || 80));
    conn.updated_at = new Date().toISOString();
    pushAudit(st, actorId, 'settings_updated', conn.provider, {
      priority_role: conn.priority_role,
      selected_model: conn.selected_model,
      monthly_call_limit: conn.monthly_call_limit,
      monthly_budget_usd: conn.monthly_budget_usd
    });
    return sendJson(res, 200, { ok: true, connection: { ...conn } });
  }

  if (action === 'toggle_development_ai') {
    const devId = String(body.development_id || '').trim();
    if (!devId) return sendJson(res, 400, { ok: false, error: 'development_id obrigatório.' });
    const rec = { development_id: devId, ai_enabled: Boolean(body.ai_enabled), updated_by: actorId, updated_at: new Date().toISOString() };
    st.developmentSettings.set(devId, rec);
    pushAudit(st, actorId, 'development_ai_toggled', null, { development_id: devId, ai_enabled: rec.ai_enabled });
    return sendJson(res, 200, { ok: true, setting: rec });
  }

  if (action === 'check_quota') {
    return sendJson(res, 200, { ok: true, quota: computeQuota(orgId, planCode, body.development_id || null) });
  }

  // Teste controlado de cota / consumo no servidor local (usado em verificação de limite/bloqueio)
  if (action === 'simulate_usage_test') {
    const quota = computeQuota(orgId, planCode, body.development_id || null);
    if (!quota.allowed) {
      st.usageLogs.unshift({
        id: crypto.randomUUID(),
        provider: 'none',
        billing_mode: 'byok',
        model_id: null,
        action: 'map_vision_analysis',
        status: quota.reason === 'plan_not_eligible' ? 'blocked_plan' : (quota.reason === 'consent_required' ? 'blocked_consent' : 'blocked_limit'),
        error_code: quota.reason,
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: 0,
        latency_ms: 4,
        created_at: new Date().toISOString()
      });
      pushAudit(st, actorId, 'limit_blocked', null, { reason: quota.reason });
      return sendJson(res, 403, { ok: false, fallback_to_no_ai: true, code: quota.reason, error: quota.message, quota });
    }
    const primary = [...st.connections.values()].find((c) => c.priority_role === 'primary' && c.status === 'connected');
    if (!primary) return sendJson(res, 200, { ok: false, fallback_to_no_ai: true, code: 'no_provider_connected', error: 'Nenhum provedor conectado.' });
    const inTok = Number(body.input_tokens || 6000);
    const outTok = Number(body.output_tokens || 3000);
    const cost = body.override_cost_usd != null
      ? Number(body.override_cost_usd)
      : estimateCostUsd(primary.provider, primary.selected_model || '', inTok, outTok, primary.provider_plan_tier);
    st.usageLogs.unshift({
      id: crypto.randomUUID(),
      provider: primary.provider,
      billing_mode: primary.billing_mode,
      model_id: primary.selected_model,
      action: 'map_vision_analysis',
      status: 'ok',
      error_code: null,
      input_tokens: inTok,
      output_tokens: outTok,
      estimated_cost_usd: cost,
      latency_ms: 420,
      created_at: new Date().toISOString()
    });
    return sendJson(res, 200, { ok: true, cost_usd: cost, quota: computeQuota(orgId, planCode, body.development_id || null) });
  }

  return sendJson(res, 400, { ok: false, error: `Ação não suportada: ${action}` });
}

module.exports = {
  handleLocalAiGateway,
  estimateCostUsd,
  validateCustomBaseUrl
};
