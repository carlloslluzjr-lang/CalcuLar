// Supabase Edge Function: ai-map-gateway (Fase 2 — Integração Multi-Provedor de IA para Mapas)
// Segurança obrigatória:
//   - Chaves de API das empresas criptografadas em AES-256-GCM em public.ai_provider_secrets (REVOKE ALL para anon/authenticated)
//   - Chaves nunca retornam ao navegador (apenas api_key_last4) e nunca são escritas em logs
//   - Nenhum conteúdo de planta ou resposta bruta de IA é gravado em logs técnicos
//   - Validação de papel (owner/admin), plano (Plano 2+), consentimento LGPD e limites mensais no servidor
//   - Proteção anti-SSRF para URLs de servidor próprio (Ollama / OpenAI-compatível)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

type ProviderId = 'gemini' | 'openai' | 'anthropic' | 'meta_muse' | 'ollama_self_hosted' | 'openai_compatible';

interface DiscoveredModel {
  id: string;
  label: string;
  supports_vision: boolean;
  supports_structured_output: boolean;
  trains_on_data_risk: boolean;
  tier_hint: 'economic' | 'balanced' | 'flagship' | 'self_hosted';
}

interface AdapterConfig {
  provider: ProviderId;
  apiKey: string;
  baseUrl?: string | null;
  model?: string | null;
  planTier?: 'free' | 'paid' | 'self_hosted';
}

interface VisionCallInput {
  systemPrompt: string;
  userPrompt: string;
  imageBase64?: string | null;
  imageMimeType?: string | null;
  jsonSchema: Record<string, unknown>;
  schemaName: string;
  timeoutMs?: number;
}

interface VisionCallResult {
  ok: boolean;
  parsed?: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  retriedSchema?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function maskKeyLast4(raw: string): string {
  const clean = String(raw || '').trim();
  if (clean.length <= 4) return '••••';
  return '••••' + clean.slice(-4);
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function getAesKey(rawSecret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawSecret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptSecret(plain: string, secret: string): Promise<{ cipherB64: string; ivB64: string }> {
  const key = await getAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return {
    cipherB64: btoa(String.fromCharCode(...new Uint8Array(encrypted))),
    ivB64: btoa(String.fromCharCode(...iv))
  };
}

async function decryptSecret(cipherB64: string, ivB64: string, secret: string): Promise<string> {
  const key = await getAesKey(secret);
  const iv = Uint8Array.from(atob(ivB64), (c) => c.charCodeAt(0));
  const cipher = Uint8Array.from(atob(cipherB64), (c) => c.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  return new TextDecoder().decode(decrypted);
}

// Anti-SSRF para servidores próprios / OpenAI-compatíveis
function validateCustomBaseUrl(rawUrl: string): { ok: boolean; normalized?: string; error?: string } {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') {
      return { ok: false, error: 'A URL do servidor próprio deve usar HTTPS em produção.' };
    }
    const host = u.hostname.toLowerCase();
    const blockedHosts = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '169.254.169.254', 'metadata.google.internal'];
    if (blockedHosts.includes(host) || host.endsWith('.local') || host.endsWith('.internal')) {
      return { ok: false, error: 'Endereço interno/loopback bloqueado por segurança (anti-SSRF).' };
    }
    if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.)/.test(host)) {
      return { ok: false, error: 'Faixa de IP privado bloqueada por segurança (anti-SSRF).' };
    }
    return { ok: true, normalized: u.origin + u.pathname.replace(/\/+$/, '') };
  } catch {
    return { ok: false, error: 'URL base inválida.' };
  }
}

// Estimativa dinâmica por família de modelo (USD por 1M tokens — referência 15/12/2026)
function estimateCostUsd(provider: ProviderId, modelId: string, inputTokens: number, outputTokens: number, planTier?: string): number {
  if (provider === 'ollama_self_hosted' || planTier === 'self_hosted') return 0;
  if (provider === 'gemini' && planTier === 'free') return 0;
  const m = String(modelId || '').toLowerCase();
  let inRate = 1.25;
  let outRate = 5.0;

  if (provider === 'gemini') {
    if (m.includes('flash-lite')) { inRate = 0.25; outRate = 1.5; }
    else if (m.includes('flash') || m.includes('hydrogen')) { inRate = 1.0; outRate = 5.0; }
    else if (m.includes('carbon') || m.includes('pro') || m.includes('neon')) { inRate = 3.5; outRate = 17.5; }
  } else if (provider === 'openai' || provider === 'openai_compatible') {
    if (m.includes('4o-mini') || m.includes('nano')) { inRate = 0.15; outRate = 0.6; }
    else if (m.includes('mini')) { inRate = 0.25; outRate = 2.0; }
    else { inRate = 1.25; outRate = 10.0; }
  } else if (provider === 'anthropic') {
    if (m.includes('haiku')) { inRate = 0.10; outRate = 0.50; }
    else if (m.includes('opus') || m.includes('fable')) { inRate = 4.0; outRate = 20.0; }
    else { inRate = 2.0; outRate = 10.0; }
  } else if (provider === 'meta_muse') {
    if (m.includes('contributor')) { inRate = 0.10; outRate = 0.20; }
    else if (m.includes('ember')) { inRate = 0.07; outRate = 0.35; }
    else if (m.includes('wonder')) { inRate = 4.0; outRate = 20.0; }
    else { inRate = 1.25; outRate = 4.25; }
  }
  const usd = ((Math.max(0, inputTokens) / 1_000_000) * inRate) + ((Math.max(0, outputTokens) / 1_000_000) * outRate);
  return Number(usd.toFixed(6));
}

function classifyHttpError(status: number, bodyText: string): { code: string; message: string } {
  const lower = String(bodyText || '').toLowerCase();
  if (status === 401 || status === 403 || lower.includes('invalid api key') || lower.includes('api_key_invalid')) {
    return { code: 'invalid_key', message: 'Chave de API inválida ou sem permissão no provedor.' };
  }
  if (status === 429 || lower.includes('rate limit') || lower.includes('quota')) {
    return { code: lower.includes('quota') ? 'quota_exceeded' : 'rate_limited', message: 'Limite de taxa ou cota do provedor atingido.' };
  }
  if (status === 408 || status === 504) {
    return { code: 'timeout', message: 'Tempo esgotado ao aguardar o provedor de IA.' };
  }
  if (status >= 500) {
    return { code: 'provider_down', message: `Provedor temporariamente indisponível (HTTP ${status}).` };
  }
  return { code: `http_${status}`, message: `Erro do provedor de IA (HTTP ${status}).` };
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 25000): Promise<Response> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

function classifyTierHint(id: string): 'economic' | 'balanced' | 'flagship' {
  const m = id.toLowerCase();
  if (m.includes('lite') || m.includes('mini') || m.includes('haiku') || m.includes('ember') || m.includes('nano')) return 'economic';
  if (m.includes('opus') || m.includes('carbon') || m.includes('wonder') || m.includes('fable') || m.includes('pro')) return 'flagship';
  return 'balanced';
}

function pickRecommendedVisionModel(models: DiscoveredModel[]): string | null {
  const vision = models.filter((m) => m.supports_vision && !m.trains_on_data_risk);
  const pool = vision.length ? vision : models.filter((m) => m.supports_vision);
  if (!pool.length) return models[0]?.id || null;
  const balanced = pool.find((m) => m.tier_hint === 'balanced');
  const econ = pool.find((m) => m.tier_hint === 'economic');
  return (balanced || econ || pool[0]).id;
}

// ============================================================================
// CAMADA DE ADAPTADORES DE PROVEDORES (INTERFACE ÚNICA)
// ============================================================================

interface AIProviderAdapter {
  id: ProviderId;
  listModels(cfg: AdapterConfig): Promise<{ ok: boolean; models: DiscoveredModel[]; errorCode?: string; errorMessage?: string }>;
  invokeStructured(cfg: AdapterConfig, input: VisionCallInput): Promise<VisionCallResult>;
}

const geminiAdapter: AIProviderAdapter = {
  id: 'gemini',
  async listModels(cfg) {
    try {
      const r = await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(cfg.apiKey)}`, { method: 'GET' }, 15000);
      if (!r.ok) {
        const err = classifyHttpError(r.status, await r.text());
        return { ok: false, models: [], errorCode: err.code, errorMessage: err.message };
      }
      const data = await r.json();
      const raw = Array.isArray(data?.models) ? data.models : [];
      const models: DiscoveredModel[] = raw
        .filter((m: any) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m: any) => {
          const id = String(m.name || '').replace(/^models\//, '');
          return {
            id,
            label: String(m.displayName || id),
            supports_vision: /gemini/i.test(id) && !/embedding|aqa|imagen|veo/i.test(id),
            supports_structured_output: true,
            trains_on_data_risk: cfg.planTier === 'free',
            tier_hint: classifyTierHint(id)
          };
        })
        .filter((m: DiscoveredModel) => m.supports_vision)
        .slice(0, 40);
      return { ok: true, models };
    } catch (e: any) {
      return { ok: false, models: [], errorCode: e?.name === 'AbortError' ? 'timeout' : 'network_error', errorMessage: 'Falha de conexão com a Gemini API.' };
    }
  },
  async invokeStructured(cfg, input) {
    const model = cfg.model || 'gemini-flash-latest';
    const parts: any[] = [{ text: input.userPrompt }];
    if (input.imageBase64 && input.imageMimeType) {
      parts.push({ inline_data: { mime_type: input.imageMimeType, data: input.imageBase64 } });
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`;
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: input.systemPrompt }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseJsonSchema: input.jsonSchema
        }
      })
    }, input.timeoutMs || 45000);
    if (!r.ok) {
      const err = classifyHttpError(r.status, await r.text());
      return { ok: false, model, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, errorCode: err.code, errorMessage: err.message };
    }
    const data = await r.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const inTok = Number(data?.usageMetadata?.promptTokenCount || 0);
    const outTok = Number(data?.usageMetadata?.candidatesTokenCount || 0);
    const cost = estimateCostUsd('gemini', model, inTok, outTok, cfg.planTier);
    try {
      return { ok: true, parsed: JSON.parse(rawText), model, inputTokens: inTok, outputTokens: outTok, estimatedCostUsd: cost };
    } catch {
      return { ok: false, model, inputTokens: inTok, outputTokens: outTok, estimatedCostUsd: cost, errorCode: 'schema_invalid', errorMessage: 'Resposta fora do esquema JSON.' };
    }
  }
};

function createOpenAiCompatibleAdapter(providerId: ProviderId, defaultBaseUrl: string): AIProviderAdapter {
  return {
    id: providerId,
    async listModels(cfg) {
      const base = (cfg.baseUrl || defaultBaseUrl).replace(/\/+$/, '');
      const v1 = base.endsWith('/v1') ? base : `${base}/v1`;
      try {
        const headers: Record<string, string> = {};
        if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
        const r = await fetchWithTimeout(`${v1}/models`, { method: 'GET', headers }, 15000);
        if (!r.ok) {
          const err = classifyHttpError(r.status, await r.text());
          return { ok: false, models: [], errorCode: err.code, errorMessage: err.message };
        }
        const data = await r.json();
        const raw = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
        const models: DiscoveredModel[] = raw
          .map((m: any) => {
            const id = String(m.id || m.name || '');
            const low = id.toLowerCase();
            const isExcluded = /embed|whisper|tts|dall-e|moderation|audio|transcribe|realtime|sora/i.test(low);
            const supportsVision = !isExcluded && (
              providerId === 'meta_muse'
                ? /muse|llama.*vision|llama-4/i.test(low)
                : providerId === 'ollama_self_hosted'
                  ? /vision|vl|llava|minicpm|gemma3|mistral-small|pixtral|qwen2\.5vl|llama3\.2-vision|llama4/i.test(low) || raw.length <= 10
                  : /gpt-4o|gpt-4\.1|gpt-5|o3|o4|vision|vl|claude|gemini|muse/i.test(low)
            );
            return {
              id,
              label: id,
              supports_vision: supportsVision,
              supports_structured_output: true,
              trains_on_data_risk: providerId === 'meta_muse' && low.includes('contributor'),
              tier_hint: providerId === 'ollama_self_hosted' ? 'self_hosted' : classifyTierHint(id)
            };
          })
          .filter((m: DiscoveredModel) => m.id && m.supports_vision)
          .slice(0, 50);
        return { ok: true, models };
      } catch (e: any) {
        return { ok: false, models: [], errorCode: e?.name === 'AbortError' ? 'timeout' : 'network_error', errorMessage: 'Falha de conexão com o endpoint do provedor.' };
      }
    },
    async invokeStructured(cfg, input) {
      const base = (cfg.baseUrl || defaultBaseUrl).replace(/\/+$/, '');
      const v1 = base.endsWith('/v1') ? base : `${base}/v1`;
      const model = cfg.model || '';
      const userContent: any[] = [{ type: 'text', text: input.userPrompt }];
      if (input.imageBase64 && input.imageMimeType) {
        userContent.push({ type: 'image_url', image_url: { url: `data:${input.imageMimeType};base64,${input.imageBase64}` } });
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const r = await fetchWithTimeout(`${v1}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          temperature: 0.1,
          messages: [
            { role: 'system', content: input.systemPrompt },
            { role: 'user', content: userContent }
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name: input.schemaName, strict: true, schema: input.jsonSchema }
          }
        })
      }, input.timeoutMs || 45000);
      if (!r.ok) {
        const err = classifyHttpError(r.status, await r.text());
        return { ok: false, model, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, errorCode: err.code, errorMessage: err.message };
      }
      const data = await r.json();
      const rawText = data?.choices?.[0]?.message?.content || '';
      const inTok = Number(data?.usage?.prompt_tokens || 0);
      const outTok = Number(data?.usage?.completion_tokens || 0);
      const cost = estimateCostUsd(providerId, model, inTok, outTok, cfg.planTier);
      try {
        return { ok: true, parsed: JSON.parse(rawText), model, inputTokens: inTok, outputTokens: outTok, estimatedCostUsd: cost };
      } catch {
        return { ok: false, model, inputTokens: inTok, outputTokens: outTok, estimatedCostUsd: cost, errorCode: 'schema_invalid', errorMessage: 'Resposta fora do esquema JSON.' };
      }
    }
  };
}

const anthropicAdapter: AIProviderAdapter = {
  id: 'anthropic',
  async listModels(cfg) {
    try {
      const r = await fetchWithTimeout('https://api.anthropic.com/v1/models?limit=50', {
        method: 'GET',
        headers: { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }
      }, 15000);
      if (!r.ok) {
        const err = classifyHttpError(r.status, await r.text());
        return { ok: false, models: [], errorCode: err.code, errorMessage: err.message };
      }
      const data = await r.json();
      const raw = Array.isArray(data?.data) ? data.data : [];
      const models: DiscoveredModel[] = raw
        .map((m: any) => ({
          id: String(m.id || ''),
          label: String(m.display_name || m.id || ''),
          supports_vision: /claude/i.test(String(m.id || '')),
          supports_structured_output: true,
          trains_on_data_risk: false,
          tier_hint: classifyTierHint(String(m.id || ''))
        }))
        .filter((m: DiscoveredModel) => m.id)
        .slice(0, 40);
      return { ok: true, models };
    } catch (e: any) {
      return { ok: false, models: [], errorCode: e?.name === 'AbortError' ? 'timeout' : 'network_error', errorMessage: 'Falha de conexão com a Anthropic API.' };
    }
  },
  async invokeStructured(cfg, input) {
    const model = cfg.model || '';
    const content: any[] = [];
    if (input.imageBase64 && input.imageMimeType) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: input.imageMimeType, data: input.imageBase64 }
      });
    }
    content.push({ type: 'text', text: input.userPrompt });
    const r = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        temperature: 0.1,
        system: input.systemPrompt,
        messages: [{ role: 'user', content }],
        tools: [{
          name: input.schemaName,
          description: 'Devolve a análise estruturada validada do mapa.',
          input_schema: input.jsonSchema
        }],
        tool_choice: { type: 'tool', name: input.schemaName }
      })
    }, input.timeoutMs || 45000);
    if (!r.ok) {
      const err = classifyHttpError(r.status, await r.text());
      return { ok: false, model, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, errorCode: err.code, errorMessage: err.message };
    }
    const data = await r.json();
    const toolBlock = (data?.content || []).find((b: any) => b.type === 'tool_use');
    const inTok = Number(data?.usage?.input_tokens || 0);
    const outTok = Number(data?.usage?.output_tokens || 0);
    const cost = estimateCostUsd('anthropic', model, inTok, outTok, cfg.planTier);
    if (!toolBlock?.input || typeof toolBlock.input !== 'object') {
      return { ok: false, model, inputTokens: inTok, outputTokens: outTok, estimatedCostUsd: cost, errorCode: 'schema_invalid', errorMessage: 'Resposta fora do esquema JSON.' };
    }
    return { ok: true, parsed: toolBlock.input, model, inputTokens: inTok, outputTokens: outTok, estimatedCostUsd: cost };
  }
};

const ADAPTERS: Record<ProviderId, AIProviderAdapter> = {
  gemini: geminiAdapter,
  openai: createOpenAiCompatibleAdapter('openai', 'https://api.openai.com/v1'),
  anthropic: anthropicAdapter,
  meta_muse: createOpenAiCompatibleAdapter('meta_muse', 'https://api.meta.ai/v1'),
  ollama_self_hosted: createOpenAiCompatibleAdapter('ollama_self_hosted', ''),
  openai_compatible: createOpenAiCompatibleAdapter('openai_compatible', '')
};

function getPlatformKey(provider: ProviderId): string {
  const map: Record<ProviderId, string> = {
    gemini: 'PLATFORM_AI_GEMINI_KEY',
    openai: 'PLATFORM_AI_OPENAI_KEY',
    anthropic: 'PLATFORM_AI_ANTHROPIC_KEY',
    meta_muse: 'PLATFORM_AI_META_MUSE_KEY',
    ollama_self_hosted: 'PLATFORM_AI_OLLAMA_KEY',
    openai_compatible: 'PLATFORM_AI_COMPAT_KEY'
  };
  return Deno.env.get(map[provider]) || '';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return jsonResp({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const encSecret = Deno.env.get('AI_SECRETS_ENCRYPTION_KEY') || Deno.env.get('CRM_SECRETS_ENCRYPTION_KEY') || '';
  if (!supabaseUrl || !serviceRoleKey) return jsonResp({ error: 'Servidor Supabase não configurado.' }, 500);

  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return jsonResp({ error: 'Autenticação obrigatória.' }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data: userRes, error: userErr } = await admin.auth.getUser(jwt);
  if (userErr || !userRes?.user) return jsonResp({ error: 'Sessão inválida ou expirada.' }, 401);
  const actorId = userRes.user.id;

  const body = await req.json().catch(() => ({}));
  const action = String(body.action || '');
  const orgId = String(body.organization_id || '');
  if (!orgId) return jsonResp({ error: 'organization_id obrigatório.' }, 400);

  const { data: membership } = await admin
    .from('organization_members')
    .select('role')
    .eq('organization_id', orgId)
    .eq('user_id', actorId)
    .maybeSingle();

  if (!membership) return jsonResp({ error: 'Acesso negado à empresa informada.' }, 403);
  const isAdmin = ['owner', 'admin'].includes(membership.role);

  const adminActions = ['connect_provider', 'disconnect_provider', 'validate_provider', 'update_settings', 'save_consent', 'revoke_consent', 'toggle_development_ai'];
  if (adminActions.includes(action) && !isAdmin) {
    return jsonResp({ error: 'Somente proprietários e administradores podem configurar integrações de IA.' }, 403);
  }

  // 1. GET STATE (nunca retorna chaves — apenas api_key_last4)
  if (action === 'get_state') {
    const [conns, consent, quota, logs, devSettings, audits] = await Promise.all([
      admin.from('ai_provider_connections').select('*').eq('organization_id', orgId).order('created_at', { ascending: true }),
      admin.from('ai_organization_consents').select('*').eq('organization_id', orgId).maybeSingle(),
      admin.rpc('check_org_ai_quota', { p_organization_id: orgId }),
      admin.from('ai_usage_logs').select('id,provider,billing_mode,model_id,action,status,error_code,input_tokens,output_tokens,estimated_cost_usd,latency_ms,created_at').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(50),
      admin.from('development_ai_settings').select('*').eq('organization_id', orgId),
      isAdmin
        ? admin.from('ai_audit_logs').select('id,event_type,provider,metadata_json,created_at').eq('organization_id', orgId).order('created_at', { ascending: false }).limit(30)
        : Promise.resolve({ data: [] })
    ]);
    return jsonResp({
      ok: true,
      role: membership.role,
      connections: conns.data || [],
      consent: consent.data || null,
      quota: quota.data || null,
      usage_logs: logs.data || [],
      development_settings: devSettings.data || [],
      audit_logs: audits.data || []
    });
  }

  // 2. SAVE / REVOKE CONSENT
  if (action === 'save_consent') {
    const consentText = String(body.consent_text || '').trim();
    if (consentText.length < 30) return jsonResp({ error: 'Texto de consentimento inválido.' }, 400);
    const hash = await sha256Hex(consentText);
    const { data, error } = await admin.from('ai_organization_consents').upsert({
      organization_id: orgId,
      consent_version: String(body.consent_version || '2026-12-v1'),
      consent_text_hash: hash,
      allows_external_providers: body.allows_external_providers !== false,
      allows_free_tier_training: Boolean(body.allows_free_tier_training),
      ai_enabled_for_org: body.ai_enabled_for_org !== false,
      accepted_by: actorId,
      accepted_at: new Date().toISOString(),
      revoked_by: null,
      revoked_at: null
    }, { onConflict: 'organization_id' }).select('*').single();
    if (error) return jsonResp({ error: error.message }, 400);
    await admin.from('ai_audit_logs').insert({
      organization_id: orgId, actor_id: actorId, event_type: 'consent_accepted',
      metadata_json: { version: data.consent_version, allows_free_tier_training: data.allows_free_tier_training }
    });
    return jsonResp({ ok: true, consent: data });
  }

  if (action === 'revoke_consent') {
    const { data, error } = await admin.from('ai_organization_consents')
      .update({ ai_enabled_for_org: false, revoked_by: actorId, revoked_at: new Date().toISOString() })
      .eq('organization_id', orgId).select('*').maybeSingle();
    if (error) return jsonResp({ error: error.message }, 400);
    await admin.from('ai_audit_logs').insert({ organization_id: orgId, actor_id: actorId, event_type: 'consent_revoked', metadata_json: {} });
    return jsonResp({ ok: true, consent: data });
  }

  // 3. CONNECT PROVIDER (valida na hora + criptografa AES-256-GCM no cofre)
  if (action === 'connect_provider') {
    const provider = String(body.provider || '') as ProviderId;
    if (!ADAPTERS[provider]) return jsonResp({ error: 'Provedor não suportado.' }, 400);
    const billingMode = body.billing_mode === 'platform' ? 'platform' : 'byok';
    const planTier = (['free', 'paid', 'self_hosted'].includes(body.provider_plan_tier) ? body.provider_plan_tier : (provider === 'ollama_self_hosted' ? 'self_hosted' : 'paid')) as 'free' | 'paid' | 'self_hosted';

    // Verifica elegibilidade do plano (Plano 2+)
    const { data: quotaCheck } = await admin.rpc('check_org_ai_quota', { p_organization_id: orgId });
    if (quotaCheck?.reason === 'plan_not_eligible') {
      return jsonResp({ error: quotaCheck.message, code: 'plan_not_eligible' }, 403);
    }

    // Se tier gratuito/treinamento, exige aceite explícito
    if (planTier === 'free' && !body.allows_training_tier_ack) {
      return jsonResp({ error: 'Para conectar camada gratuita de API, confirme a ciência sobre eventual uso de dados para treinamento.' }, 400);
    }

    let customBaseUrl: string | null = null;
    if (provider === 'ollama_self_hosted' || provider === 'openai_compatible') {
      const checkUrl = validateCustomBaseUrl(String(body.custom_base_url || ''));
      if (!checkUrl.ok) return jsonResp({ error: checkUrl.error }, 400);
      customBaseUrl = checkUrl.normalized!;
    }

    const rawApiKey = billingMode === 'platform' ? getPlatformKey(provider) : String(body.api_key || '').trim();
    if (billingMode === 'byok' && provider !== 'ollama_self_hosted' && rawApiKey.length < 8) {
      return jsonResp({ error: 'Informe uma chave de API válida.' }, 400);
    }
    if (billingMode === 'platform' && !rawApiKey) {
      return jsonResp({ error: 'Chave gerenciada da plataforma ainda não configurada para este provedor.' }, 400);
    }

    const startedAt = Date.now();
    const listRes = await ADAPTERS[provider].listModels({ provider, apiKey: rawApiKey, baseUrl: customBaseUrl, planTier });
    await admin.from('ai_usage_logs').insert({
      organization_id: orgId,
      provider,
      billing_mode: billingMode,
      action: 'validate_key',
      status: listRes.ok ? 'ok' : 'failed',
      error_code: listRes.errorCode || null,
      latency_ms: Date.now() - startedAt,
      triggered_by: actorId
    });
    if (!listRes.ok) {
      await admin.from('ai_audit_logs').insert({
        organization_id: orgId, actor_id: actorId, event_type: 'key_validation_failed', provider,
        metadata_json: { error_code: listRes.errorCode || 'unknown' }
      });
      return jsonResp({ error: listRes.errorMessage || 'Não foi possível validar a chave no provedor.', code: listRes.errorCode }, 400);
    }

    if (billingMode === 'byok' && rawApiKey && !encSecret) {
      return jsonResp({ error: 'Secret AI_SECRETS_ENCRYPTION_KEY não configurado no servidor.' }, 500);
    }

    const recommendedModel = pickRecommendedVisionModel(listRes.models);
    const { data: existingPrimary } = await admin.from('ai_provider_connections')
      .select('id').eq('organization_id', orgId).eq('priority_role', 'primary').maybeSingle();

    const priorityRole = body.priority_role && ['primary', 'fallback', 'inactive'].includes(body.priority_role)
      ? body.priority_role
      : (!existingPrimary ? 'primary' : 'inactive');

    if (priorityRole === 'primary' || priorityRole === 'fallback') {
      await admin.from('ai_provider_connections')
        .update({ priority_role: 'inactive' })
        .eq('organization_id', orgId).eq('priority_role', priorityRole).neq('provider', provider);
    }

    const { data: conn, error: connErr } = await admin.from('ai_provider_connections').upsert({
      organization_id: orgId,
      provider,
      display_name: String(body.display_name || provider).slice(0, 120),
      billing_mode: billingMode,
      provider_plan_tier: planTier,
      status: 'connected',
      api_key_last4: billingMode === 'byok' && rawApiKey ? maskKeyLast4(rawApiKey) : (billingMode === 'platform' ? 'PLAT' : null),
      custom_base_url: customBaseUrl,
      selected_model: body.selected_model || recommendedModel,
      available_models_json: listRes.models,
      priority_role: priorityRole,
      monthly_call_limit: body.monthly_call_limit != null && body.monthly_call_limit !== '' ? Number(body.monthly_call_limit) : null,
      monthly_budget_usd: body.monthly_budget_usd != null && body.monthly_budget_usd !== '' ? Number(body.monthly_budget_usd) : 25,
      alert_threshold_pct: Number(body.alert_threshold_pct || 80),
      allows_training_tier_ack: Boolean(body.allows_training_tier_ack),
      last_validated_at: new Date().toISOString(),
      last_error: null,
      connected_by: actorId
    }, { onConflict: 'organization_id,provider' }).select('*').single();

    if (connErr) return jsonResp({ error: connErr.message }, 400);

    if (billingMode === 'byok' && rawApiKey) {
      const enc = await encryptSecret(rawApiKey, encSecret);
      await admin.from('ai_provider_secrets').upsert({
        organization_id: orgId,
        connection_id: conn.id,
        encrypted_api_key: enc.cipherB64,
        encryption_iv: enc.ivB64,
        rotated_at: new Date().toISOString(),
        created_by: actorId
      }, { onConflict: 'connection_id' });
    }

    await admin.from('ai_audit_logs').insert({
      organization_id: orgId, actor_id: actorId, event_type: 'key_connected', provider,
      metadata_json: { billing_mode: billingMode, plan_tier: planTier, key_last4: conn.api_key_last4, models_found: listRes.models.length }
    });

    return jsonResp({ ok: true, connection: conn, models_count: listRes.models.length });
  }

  // 4. DISCONNECT PROVIDER (apaga segredo do cofre)
  if (action === 'disconnect_provider') {
    const connId = String(body.connection_id || '');
    const { data: conn } = await admin.from('ai_provider_connections').select('id,provider').eq('id', connId).eq('organization_id', orgId).maybeSingle();
    if (!conn) return jsonResp({ error: 'Conexão não encontrada.' }, 404);
    await admin.from('ai_provider_secrets').delete().eq('connection_id', conn.id).eq('organization_id', orgId);
    await admin.from('ai_provider_connections').update({
      status: 'disconnected', api_key_last4: null, priority_role: 'inactive', last_error: null
    }).eq('id', conn.id).eq('organization_id', orgId);
    await admin.from('ai_audit_logs').insert({ organization_id: orgId, actor_id: actorId, event_type: 'key_removed', provider: conn.provider, metadata_json: {} });
    return jsonResp({ ok: true });
  }

  // 5. UPDATE SETTINGS (modelo, prioridade primary/fallback, limites)
  if (action === 'update_settings') {
    const connId = String(body.connection_id || '');
    const { data: conn } = await admin.from('ai_provider_connections').select('*').eq('id', connId).eq('organization_id', orgId).maybeSingle();
    if (!conn) return jsonResp({ error: 'Conexão não encontrada.' }, 404);
    const nextRole = body.priority_role && ['primary', 'fallback', 'inactive'].includes(body.priority_role) ? body.priority_role : conn.priority_role;
    if (nextRole === 'primary' || nextRole === 'fallback') {
      await admin.from('ai_provider_connections').update({ priority_role: 'inactive' })
        .eq('organization_id', orgId).eq('priority_role', nextRole).neq('id', conn.id);
    }
    const patch: Record<string, unknown> = {
      priority_role: nextRole,
      selected_model: body.selected_model !== undefined ? (body.selected_model || null) : conn.selected_model,
      monthly_call_limit: body.monthly_call_limit !== undefined ? (body.monthly_call_limit === '' || body.monthly_call_limit === null ? null : Number(body.monthly_call_limit)) : conn.monthly_call_limit,
      monthly_budget_usd: body.monthly_budget_usd !== undefined ? (body.monthly_budget_usd === '' || body.monthly_budget_usd === null ? null : Number(body.monthly_budget_usd)) : conn.monthly_budget_usd,
      alert_threshold_pct: body.alert_threshold_pct !== undefined ? Number(body.alert_threshold_pct) : conn.alert_threshold_pct
    };
    const { data: updated, error } = await admin.from('ai_provider_connections').update(patch).eq('id', conn.id).eq('organization_id', orgId).select('*').single();
    if (error) return jsonResp({ error: error.message }, 400);
    await admin.from('ai_audit_logs').insert({
      organization_id: orgId, actor_id: actorId, event_type: 'settings_updated', provider: conn.provider,
      metadata_json: { priority_role: updated.priority_role, selected_model: updated.selected_model, monthly_budget_usd: updated.monthly_budget_usd }
    });
    return jsonResp({ ok: true, connection: updated });
  }

  // 6. TOGGLE DEVELOPMENT AI
  if (action === 'toggle_development_ai') {
    const devId = String(body.development_id || '');
    if (!devId) return jsonResp({ error: 'development_id obrigatório.' }, 400);
    const enabled = Boolean(body.ai_enabled);
    const { data, error } = await admin.from('development_ai_settings').upsert({
      organization_id: orgId, development_id: devId, ai_enabled: enabled, updated_by: actorId
    }, { onConflict: 'organization_id,development_id' }).select('*').single();
    if (error) return jsonResp({ error: error.message }, 400);
    await admin.from('ai_audit_logs').insert({
      organization_id: orgId, actor_id: actorId, event_type: 'development_ai_toggled',
      metadata_json: { development_id: devId, ai_enabled: enabled }
    });
    return jsonResp({ ok: true, setting: data });
  }

  // 7. CHECK QUOTA (servidor)
  if (action === 'check_quota') {
    const { data } = await admin.rpc('check_org_ai_quota', {
      p_organization_id: orgId,
      p_development_id: body.development_id || null
    });
    return jsonResp({ ok: true, quota: data });
  }

  // 8. ANALYZE MAP (orquestração com fallback: Principal -> Alternativo -> sinalizar modo sem IA)
  if (action === 'analyze_map') {
    const devId = body.development_id || null;
    const { data: quota } = await admin.rpc('check_org_ai_quota', { p_organization_id: orgId, p_development_id: devId });
    if (!quota?.allowed) {
      await admin.from('ai_usage_logs').insert({
        organization_id: orgId, development_id: devId, provider: 'none', billing_mode: 'byok',
        action: 'map_vision_analysis',
        status: quota?.reason === 'plan_not_eligible' ? 'blocked_plan' : (quota?.reason === 'consent_required' ? 'blocked_consent' : 'blocked_limit'),
        error_code: quota?.reason || 'blocked',
        triggered_by: actorId
      });
      return jsonResp({ ok: false, fallback_to_no_ai: true, code: quota?.reason, error: quota?.message || 'Limite de IA atingido.' }, 403);
    }

    const { data: conns } = await admin.from('ai_provider_connections')
      .select('*').eq('organization_id', orgId).eq('status', 'connected').in('priority_role', ['primary', 'fallback']);
    const ordered = [
      ...(conns || []).filter((c: any) => c.priority_role === 'primary'),
      ...(conns || []).filter((c: any) => c.priority_role === 'fallback')
    ];
    if (!ordered.length) {
      return jsonResp({ ok: false, fallback_to_no_ai: true, code: 'no_provider_connected', error: 'Nenhum provedor de IA conectado. Continuando no modo sem IA.' }, 200);
    }

    const attempts: any[] = [];
    for (let i = 0; i < ordered.length; i++) {
      const conn = ordered[i];
      const adapter = ADAPTERS[conn.provider as ProviderId];
      if (!adapter) continue;
      let apiKey = '';
      if (conn.billing_mode === 'platform') {
        apiKey = getPlatformKey(conn.provider as ProviderId);
      } else if (conn.provider !== 'ollama_self_hosted') {
        const { data: sec } = await admin.from('ai_provider_secrets').select('encrypted_api_key,encryption_iv').eq('connection_id', conn.id).maybeSingle();
        if (!sec || !encSecret) { attempts.push({ provider: conn.provider, error_code: 'missing_secret' }); continue; }
        apiKey = await decryptSecret(sec.encrypted_api_key, sec.encryption_iv, encSecret);
      }

      const callCfg: AdapterConfig = {
        provider: conn.provider, apiKey, baseUrl: conn.custom_base_url,
        model: conn.selected_model || pickRecommendedVisionModel(conn.available_models_json || []) || '',
        planTier: conn.provider_plan_tier
      };
      const callInput: VisionCallInput = {
        systemPrompt: String(body.system_prompt || 'Retorne exclusivamente JSON válido conforme o esquema.'),
        userPrompt: String(body.user_prompt || ''),
        imageBase64: body.image_base64 || null,
        imageMimeType: body.image_mime_type || null,
        jsonSchema: body.json_schema || { type: 'object', properties: {} },
        schemaName: String(body.schema_name || 'map_analysis')
      };

      const startedAt = Date.now();
      let res = await adapter.invokeStructured(callCfg, callInput);
      // 1 tentativa automática em caso de resposta fora do esquema JSON
      if (!res.ok && res.errorCode === 'schema_invalid') {
        const retry = await adapter.invokeStructured(callCfg, {
          ...callInput,
          userPrompt: `${callInput.userPrompt}\nATENÇÃO: A resposta anterior veio fora do esquema JSON. Responda APENAS um objeto JSON válido aderente ao schema.`
        });
        if (retry.ok) { retry.retriedSchema = true; res = retry; }
      }

      await admin.from('ai_usage_logs').insert({
        organization_id: orgId, connection_id: conn.id, development_id: devId, import_id: body.import_id || null,
        provider: conn.provider, billing_mode: conn.billing_mode, model_id: res.model,
        action: 'map_vision_analysis',
        status: res.ok ? (i > 0 ? 'fallback_used' : (res.retriedSchema ? 'schema_retry_ok' : 'ok')) : 'failed',
        error_code: res.errorCode || null,
        input_tokens: res.inputTokens, output_tokens: res.outputTokens, estimated_cost_usd: res.estimatedCostUsd,
        latency_ms: Date.now() - startedAt, triggered_by: actorId
      });

      if (res.ok) {
        return jsonResp({
          ok: true, provider: conn.provider, model: res.model, fallback_used: i > 0,
          retried_schema: Boolean(res.retriedSchema),
          usage: { input_tokens: res.inputTokens, output_tokens: res.outputTokens, estimated_cost_usd: res.estimatedCostUsd },
          attempts,
          parsed: res.parsed
        });
      }
      attempts.push({ provider: conn.provider, error_code: res.errorCode, error_message: res.errorMessage });
    }

    return jsonResp({ ok: false, fallback_to_no_ai: true, attempts, error: 'Todos os provedores de IA falharam. O sistema continuará pelo modo sem IA.' }, 200);
  }

  // 9. ASSIST REVIEW (comandos em linguagem natural na revisão — devolve APENAS proposta para aprovação humana)
  if (action === 'assist_review') {
    if (!isAdmin) return jsonResp({ error: 'Somente proprietários e administradores podem usar o assistente de revisão.' }, 403);
    const command = String(body.command || '').trim();
    if (command.length < 3 || command.length > 500) return jsonResp({ error: 'Comando inválido.' }, 400);
    const devId = body.development_id || null;
    const { data: quota } = await admin.rpc('check_org_ai_quota', { p_organization_id: orgId, p_development_id: devId });
    if (!quota?.allowed) {
      return jsonResp({ ok: false, fallback_to_no_ai: true, code: quota?.reason, error: quota?.message || 'Limite atingido.' }, 200);
    }

    const { data: conns } = await admin.from('ai_provider_connections')
      .select('*').eq('organization_id', orgId).eq('status', 'connected').in('priority_role', ['primary', 'fallback']);
    const ordered = [
      ...(conns || []).filter((c: any) => c.priority_role === 'primary'),
      ...(conns || []).filter((c: any) => c.priority_role === 'fallback')
    ];
    if (!ordered.length) return jsonResp({ ok: false, fallback_to_no_ai: true, code: 'no_provider_connected' }, 200);

    const assistSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['understood', 'explanation', 'actions'],
      properties: {
        understood: { type: 'boolean' },
        explanation: { type: 'string' },
        actions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'summary'],
            properties: {
              type: { type: 'string', enum: ['mark_non_lot', 'swap_lots', 'filter_view', 'approve_items'] },
              summary: { type: 'string' },
              item_ids: { type: 'array', items: { type: 'string' } },
              item_a_id: { type: 'string' },
              item_b_id: { type: 'string' },
              filter: { type: 'string' },
              category: { type: 'string' }
            }
          }
        }
      }
    };

    const itemsSummary = (Array.isArray(body.items_summary) ? body.items_summary : []).slice(0, 600).map((it: any) => ({
      id: String(it.id || ''), quadra: String(it.quadra || ''), lote: String(it.lote || ''),
      item_kind: String(it.item_kind || 'lot'), has_price: Boolean(it.has_price), confidence_level: String(it.confidence_level || '')
    }));

    const attempts: any[] = [];
    for (let i = 0; i < ordered.length; i++) {
      const conn = ordered[i];
      const adapter = ADAPTERS[conn.provider as ProviderId];
      if (!adapter) continue;
      let apiKey = '';
      if (conn.billing_mode === 'platform') {
        apiKey = getPlatformKey(conn.provider as ProviderId);
      } else if (conn.provider !== 'ollama_self_hosted') {
        const { data: sec } = await admin.from('ai_provider_secrets').select('encrypted_api_key,encryption_iv').eq('connection_id', conn.id).maybeSingle();
        if (!sec || !encSecret) continue;
        apiKey = await decryptSecret(sec.encrypted_api_key, sec.encryption_iv, encSecret);
      }
      const startedAt = Date.now();
      const res = await adapter.invokeStructured(
        { provider: conn.provider, apiKey, baseUrl: conn.custom_base_url, model: conn.selected_model || pickRecommendedVisionModel(conn.available_models_json || []) || '', planTier: conn.provider_plan_tier },
        {
          systemPrompt: 'Você é o assistente de revisão de mapas do CalcuLar. Traduza o comando do administrador em ações estruturadas usando APENAS IDs presentes em items_summary. Nunca invente IDs.',
          userPrompt: JSON.stringify({ command, items_summary: itemsSummary }),
          jsonSchema: assistSchema,
          schemaName: 'assist_review_actions'
        }
      );
      await admin.from('ai_usage_logs').insert({
        organization_id: orgId, connection_id: conn.id, development_id: devId, provider: conn.provider,
        billing_mode: conn.billing_mode, model_id: res.model, action: 'map_review_assistant',
        status: res.ok ? (i > 0 ? 'fallback_used' : 'ok') : 'failed', error_code: res.errorCode || null,
        input_tokens: res.inputTokens, output_tokens: res.outputTokens, estimated_cost_usd: res.estimatedCostUsd,
        latency_ms: Date.now() - startedAt, triggered_by: actorId
      });
      if (res.ok) {
        return jsonResp({ ok: true, provider: conn.provider, provider_name: conn.display_name, model: res.model, fallback_used: i > 0, proposal: res.parsed });
      }
      attempts.push({ provider: conn.provider, error_code: res.errorCode });
    }
    return jsonResp({ ok: false, fallback_to_no_ai: true, attempts }, 200);
  }

  // 10. LOG ASSISTANT AUDIT (aprovação ou desfazer de ação do assistente)
  if (action === 'log_assistant_audit') {
    if (!isAdmin) return jsonResp({ error: 'Acesso restrito.' }, 403);
    const evType = body.event_type === 'assistant_action_undone' ? 'assistant_action_undone' : 'assistant_action_approved';
    await admin.from('ai_audit_logs').insert({
      organization_id: orgId,
      actor_id: actorId,
      event_type: evType,
      provider: body.provider || null,
      metadata_json: {
        action_type: String(body.action_type || '').slice(0, 60),
        affected_count: Number(body.affected_count || 0)
      }
    });
    return jsonResp({ ok: true });
  }

  return jsonResp({ error: `Ação desconhecida: ${action}` }, 400);
});
