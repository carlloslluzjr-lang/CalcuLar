// Supabase Edge Function: map-recognition-dispatcher (Fase 3 — Sem IA, 100% Servidor Próprio)
// Responsabilidade:
//   - Autentica JWT + valida papel owner/admin na organização (isolamento multiempresa)
//   - Valida tipo real, tamanho (<=50 MB) e bloqueia PDFs com conteúdo ativo (/JavaScript)
//   - Registra tarefa assíncrona em public.map_recognition_jobs
//   - Encaminha autenticado (X-Worker-Secret) ao microserviço isolado MAP_VISION_WORKER_URL
//     (Docker / Google Cloud Run — OpenCV + pdfplumber + pypdfium2 + RapidOCR/Tesseract)
//   - NUNCA executa visão computacional pesada nos limites da Edge Function (256 MB / 2s CPU)
//   - NUNCA envia plantas a serviços externos de IA, OCR ou visão

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const MAX_BYTES = 50 * 1024 * 1024;

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function validatePayloadSecurity(b64: string, mime: string): { ok: boolean; error?: string } {
  if (!b64 || b64.length < 16) return { ok: false, error: 'Payload do arquivo ausente.' };
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > MAX_BYTES) return { ok: false, error: 'Arquivo excede o limite de 50 MB.' };
  const head = atob(b64.slice(0, 64));
  const b0 = head.charCodeAt(0), b1 = head.charCodeAt(1), b2 = head.charCodeAt(2), b3 = head.charCodeAt(3);
  if ((b0 === 0x4d && b1 === 0x5a) || (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46)) {
    return { ok: false, error: 'Executável bloqueado por segurança.' };
  }
  if (mime === 'application/pdf' || head.startsWith('%PDF-')) {
    const sample = atob(b64.slice(0, Math.min(b64.length, 300000)));
    if (/\/JavaScript\b|\/JS[\s(]|\/OpenAction\b|\/AA[\s<]|\/Launch\b|\/EmbeddedFile\b/.test(sample)) {
      return { ok: false, error: 'PDF bloqueado por segurança: contém conteúdo ativo.' };
    }
  }
  return { ok: true };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return jsonResp({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const workerUrl = Deno.env.get('MAP_VISION_WORKER_URL') || '';
  const workerSecret = Deno.env.get('MAP_VISION_WORKER_SECRET') || '';

  if (!supabaseUrl || !serviceRoleKey) return jsonResp({ error: 'Configuração Supabase ausente.' }, 500);

  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return jsonResp({ error: 'Autenticação obrigatória.' }, 401);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data: userRes, error: userErr } = await admin.auth.getUser(jwt);
  if (userErr || !userRes?.user) return jsonResp({ error: 'Sessão inválida.' }, 401);
  const actorId = userRes.user.id;

  const body = await req.json().catch(() => ({}));
  const action = String(body.action || 'enqueue');
  const orgId = String(body.organization_id || '');
  const devId = String(body.development_id || '');
  if (!orgId) return jsonResp({ error: 'organization_id obrigatório.' }, 400);

  const { data: member } = await admin
    .from('organization_members')
    .select('role')
    .eq('organization_id', orgId)
    .eq('user_id', actorId)
    .maybeSingle();

  if (!member || !['owner', 'admin'].includes(member.role)) {
    return jsonResp({ error: 'Somente proprietários e administradores podem processar mapas.' }, 403);
  }

  if (action === 'status') {
    const jobId = String(body.job_id || '');
    const { data: job } = await admin
      .from('map_recognition_jobs')
      .select('id,status,stage,progress_pct,processing_ms,result_summary_json,error_code,error_message,started_at,finished_at')
      .eq('id', jobId)
      .eq('organization_id', orgId)
      .maybeSingle();
    if (!job) return jsonResp({ error: 'Tarefa não encontrada.' }, 404);
    return jsonResp({ ok: true, job });
  }

  if (action === 'enqueue') {
    if (!devId) return jsonResp({ error: 'development_id obrigatório.' }, 400);
    const sec = validatePayloadSecurity(String(body.file_base64 || ''), String(body.mime_type || ''));
    if (!sec.ok) return jsonResp({ ok: false, error: sec.error }, 400);

    const { data: job, error: insErr } = await admin.from('map_recognition_jobs').insert({
      organization_id: orgId,
      development_id: devId,
      quality_report_id: body.quality_report_id || null,
      calibration_profile_id: body.calibration_profile_id || null,
      status: 'queued',
      stage: 'verificando_qualidade',
      progress_pct: 10,
      engine_mode: 'classical_cv_no_ai',
      created_by: actorId
    }).select('*').single();

    if (insErr || !job) return jsonResp({ error: insErr?.message || 'Erro ao criar tarefa.' }, 400);

    if (!workerUrl) {
      await admin.from('map_recognition_jobs').update({
        status: 'completed',
        stage: 'concluido',
        progress_pct: 100,
        result_summary_json: { mode: 'client_classical_fallback', notice: 'MAP_VISION_WORKER_URL não configurado — usando segmentação clássica local.' },
        finished_at: new Date().toISOString()
      }).eq('id', job.id);
      return jsonResp({ ok: true, job_id: job.id, mode: 'local_fallback', words: [], full_text: '' });
    }

    const startedAt = Date.now();
    await admin.from('map_recognition_jobs').update({
      status: 'processing', stage: 'detectando_lotes', progress_pct: 40, started_at: new Date().toISOString(), attempts: 1
    }).eq('id', job.id);

    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 55000);
      const wRes = await fetch(`${workerUrl.replace(/\/+$/, '')}/analyze`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(workerSecret ? { 'X-Worker-Secret': workerSecret } : {})
        },
        body: JSON.stringify({
          filename: String(body.filename || 'planta'),
          mime_type: String(body.mime_type || 'image/jpeg'),
          file_base64: String(body.file_base64 || ''),
          params: body.params || {}
        }),
        signal: controller.signal
      });
      clearTimeout(t);

      if (!wRes.ok) {
        const errCode = `worker_http_${wRes.status}`;
        await admin.from('map_recognition_jobs').update({
          status: 'failed', stage: 'falhou', error_code: errCode,
          error_message: `Microserviço de visão retornou HTTP ${wRes.status}.`,
          processing_ms: Date.now() - startedAt, finished_at: new Date().toISOString()
        }).eq('id', job.id);
        return jsonResp({ ok: false, job_id: job.id, error: `Falha no serviço de visão (HTTP ${wRes.status}).` }, 502);
      }

      const wData = await wRes.json();
      await admin.from('map_recognition_jobs').update({
        status: 'completed', stage: 'concluido', progress_pct: 100,
        processing_ms: Date.now() - startedAt,
        result_summary_json: {
          engine: wData.engine || 'classical_cv_no_ai',
          polygons_count: (wData.polygons || wData.vector_polygons || []).length,
          ocr_words_count: wData.ocr?.words_count || 0
        },
        finished_at: new Date().toISOString()
      }).eq('id', job.id);

      return jsonResp({ ok: true, job_id: job.id, ...wData });
    } catch (e: any) {
      const code = e?.name === 'AbortError' ? 'timeout' : 'worker_unreachable';
      await admin.from('map_recognition_jobs').update({
        status: 'failed', stage: 'falhou', error_code: code,
        error_message: code === 'timeout' ? 'Tempo máximo de processamento excedido (55s).' : 'Serviço isolado de visão indisponível.',
        processing_ms: Date.now() - startedAt, finished_at: new Date().toISOString()
      }).eq('id', job.id);
      return jsonResp({ ok: false, job_id: job.id, error: code === 'timeout' ? 'Tempo esgotado.' : 'Serviço de visão inacessível.' }, 504);
    }
  }

  return jsonResp({ error: `Ação inválida: ${action}` }, 400);
});
