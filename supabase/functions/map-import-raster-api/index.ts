// Supabase Edge Function: map-import-raster-api (Fase 3 — Imagens e PDFs Escaneados)
// Segurança:
//   - Chaves de OCR ficam SOMENTE nos Secrets do servidor (GOOGLE_VISION_API_KEY ou CUSTOM_OCR_ENDPOINT)
//   - SEM uso da Gemini API (conforme aprovação da Fase 1)
//   - Autenticação obrigatória + verificação de papel owner/admin na organização
//   - Validação de magic bytes, tamanho (<= 50 MB), PDF sem conteúdo ativo, rate limit por empresa
//   - Nunca grava conteúdo bruto da planta em logs técnicos

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const MAX_BYTES = 50 * 1024 * 1024;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_CALLS_PER_ORG_HOUR = 30;
const orgRateLog = new Map<string, number[]>();

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
  });
}

function checkRateLimit(orgId: string): boolean {
  const now = Date.now();
  const list = (orgRateLog.get(orgId) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= MAX_CALLS_PER_ORG_HOUR) return false;
  list.push(now);
  orgRateLog.set(orgId, list);
  return true;
}

function validateBase64Header(b64: string, mime: string): { ok: boolean; error?: string } {
  if (!b64 || b64.length < 32) return { ok: false, error: 'Payload de imagem vazio.' };
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > MAX_BYTES) return { ok: false, error: 'Arquivo excede o limite de 50 MB.' };
  const rawHead = atob(b64.slice(0, 64));
  const b0 = rawHead.charCodeAt(0), b1 = rawHead.charCodeAt(1), b2 = rawHead.charCodeAt(2), b3 = rawHead.charCodeAt(3);

  if (b0 === 0x4d && b1 === 0x5a) return { ok: false, error: 'Executável bloqueado.' };
  if (mime === 'image/png' && !(b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47)) {
    return { ok: false, error: 'Assinatura PNG inválida.' };
  }
  if ((mime === 'image/jpeg' || mime === 'image/jpg') && !(b0 === 0xff && b1 === 0xd8 && b2 === 0xff)) {
    return { ok: false, error: 'Assinatura JPEG inválida.' };
  }
  if (mime === 'image/webp' && !rawHead.startsWith('RIFF')) {
    return { ok: false, error: 'Assinatura WEBP inválida.' };
  }
  if (mime === 'application/pdf') {
    if (!rawHead.startsWith('%PDF-')) return { ok: false, error: 'Assinatura PDF inválida.' };
    // Verifica presença de scripts ativos no PDF
    const sample = atob(b64.slice(0, Math.min(b64.length, 200000)));
    if (/\/JavaScript|\/JS[\s(]|\/OpenAction|\/AA[\s<]|\/Launch|\/EmbeddedFile/.test(sample)) {
      return { ok: false, error: 'PDF bloqueado por segurança: contém conteúdo ativo.' };
    }
  }
  return { ok: true };
}

interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  confidence: number;
}

async function fetchWithRetry(url: string, init: RequestInit, retries = 2): Promise<Response> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25000);
      const res = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timer);
      if (res.status < 500 && res.status !== 429) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
  }
  throw lastErr || new Error('Falha de comunicação com a API de OCR.');
}

async function runGoogleCloudVisionOcr(imageBase64: string, apiKey: string): Promise<{ words: OcrWord[]; fullText: string }> {
  const endpoint = `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(apiKey)}`;
  const payload = {
    requests: [
      {
        image: { content: imageBase64 },
        features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
        imageContext: { languageHints: ['pt'] }
      }
    ]
  };
  const res = await fetchWithRetry(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    throw new Error(`Google Cloud Vision retornou HTTP ${res.status}.`);
  }
  const data = await res.json();
  const resp0 = data?.responses?.[0];
  if (resp0?.error) {
    throw new Error(`Google Cloud Vision erro: ${resp0.error.message || resp0.error.code}`);
  }

  const words: OcrWord[] = [];
  const pages = resp0?.fullTextAnnotation?.pages || [];
  for (const page of pages) {
    for (const block of page.blocks || []) {
      for (const para of block.paragraphs || []) {
        for (const word of para.words || []) {
          const text = (word.symbols || []).map((s: { text?: string }) => s.text || '').join('').trim();
          const verts = word.boundingBox?.vertices || [];
          if (!text || verts.length < 3) continue;
          const xs = verts.map((v: { x?: number }) => Number(v.x) || 0);
          const ys = verts.map((v: { y?: number }) => Number(v.y) || 0);
          const minX = Math.min(...xs), maxX = Math.max(...xs);
          const minY = Math.min(...ys), maxY = Math.max(...ys);
          words.push({
            text,
            x: (minX + maxX) / 2,
            y: (minY + maxY) / 2,
            w: Math.max(1, maxX - minX),
            h: Math.max(1, maxY - minY),
            confidence: Math.round((Number(word.confidence ?? 0.85)) * 100)
          });
        }
      }
    }
  }
  return { words, fullText: resp0?.fullTextAnnotation?.text || '' };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return jsonResp({ error: 'Método não permitido.' }, 405);

  const startedAt = Date.now();
  try {
    const supaUrl = Deno.env.get('SUPABASE_URL') || '';
    const supaAnon = Deno.env.get('SUPABASE_ANON_KEY') || '';
    const supaService = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
    const authHeader = req.headers.get('Authorization') || '';

    if (!authHeader.startsWith('Bearer ')) {
      return jsonResp({ error: 'Autenticação obrigatória.' }, 401);
    }

    const body = await req.json();
    const orgId = String(body.organization_id || '');
    const devId = String(body.development_id || '');
    const mimeType = String(body.mime_type || 'image/jpeg');
    const filename = String(body.filename || 'planta.jpg').slice(0, 180);
    const imageBase64 = String(body.image_base64 || '');

    if (!orgId || !devId) return jsonResp({ error: 'organization_id e development_id são obrigatórios.' }, 400);

    // 1. Verifica usuário autenticado e papel owner/admin na organização (isolamento multiempresa)
    const userClient = createClient(supaUrl, supaAnon, { global: { headers: { Authorization: authHeader } } });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) return jsonResp({ error: 'Sessão inválida.' }, 401);

    const adminClient = createClient(supaUrl, supaService);
    const { data: membership } = await adminClient
      .from('organization_members')
      .select('role')
      .eq('organization_id', orgId)
      .eq('user_id', userData.user.id)
      .maybeSingle();

    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      return jsonResp({ error: 'Apenas proprietários e administradores podem executar importação de plantas.' }, 403);
    }

    if (!checkRateLimit(orgId)) {
      return jsonResp({ error: 'Limite horário de análises atingido para esta empresa. Tente novamente em breve.' }, 429);
    }

    // 2. Validação de segurança do arquivo enviado
    const check = validateBase64Header(imageBase64, mimeType);
    if (!check.ok) return jsonResp({ error: check.error }, 400);

    // 3. Executa OCR server-side (Google Cloud Vision API ou Endpoint OCR próprio — ZERO Gemini API)
    const gcvKey = Deno.env.get('GOOGLE_VISION_API_KEY') || '';
    const customOcrUrl = Deno.env.get('CUSTOM_OCR_ENDPOINT') || '';
    const customOcrToken = Deno.env.get('CUSTOM_OCR_TOKEN') || '';

    let ocrProvider = 'unconfigured';
    let words: OcrWord[] = [];
    let fullText = '';
    let notice = '';

    if (gcvKey) {
      ocrProvider = 'google_cloud_vision';
      const out = await runGoogleCloudVisionOcr(imageBase64, gcvKey);
      words = out.words;
      fullText = out.fullText;
    } else if (customOcrUrl) {
      ocrProvider = 'custom_ocr_server';
      const r = await fetchWithRetry(customOcrUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(customOcrToken ? { Authorization: `Bearer ${customOcrToken}` } : {})
        },
        body: JSON.stringify({ image_base64: imageBase64, mime_type: mimeType, language: 'pt' })
      });
      if (!r.ok) throw new Error(`Servidor OCR retornou HTTP ${r.status}.`);
      const d = await r.json();
      words = Array.isArray(d.words) ? d.words : [];
      fullText = String(d.full_text || '');
    } else {
      ocrProvider = 'unconfigured';
      notice = 'Nenhum provedor de OCR configurado nos Secrets do servidor (configure GOOGLE_VISION_API_KEY ou CUSTOM_OCR_ENDPOINT). Apenas a segmentação geométrica de contornos foi executada.';
    }

    // 4. Registra auditoria técnica enxuta (nunca grava conteúdo bruto da planta em log)
    const processingMs = Date.now() - startedAt;
    if (body.import_id) {
      try {
        await adminClient.from('development_map_import_audit_logs').insert({
          organization_id: orgId,
          development_id: devId,
          import_id: body.import_id,
          action: 'analyzed',
          actor_id: userData.user.id,
          summary: { filename, ocr_provider: ocrProvider, ocr_words_count: words.length, processing_ms: processingMs }
        });
      } catch {
        // Não bloqueia resposta se import_id ainda for rascunho em memória
      }
    }

    return jsonResp({
      ok: true,
      ocr_provider: ocrProvider,
      words,
      full_text: fullText,
      notice,
      processing_ms: processingMs
    });
  } catch (err) {
    return jsonResp({ ok: false, error: (err as Error)?.message || 'Falha interna ao analisar a planta.' }, 500);
  }
});
