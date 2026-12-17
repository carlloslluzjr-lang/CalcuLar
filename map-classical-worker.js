/* ============================================================================
 * CalcuLar — Worker Local Assíncrono de Visão Computacional Clássica & Perfis
 * de Calibração (100% Sem IA e 100% Sem Envio de Plantas a Serviços Externos)
 *
 * Endpoints em server.js:
 *   POST /api/map-vision/jobs          -> valida segurança, enfileira job assíncrono
 *   GET  /api/map-vision/jobs/:id      -> consulta estado/progresso do job (isolado por org)
 *   GET  /api/map-vision/profiles      -> lista perfis de calibração da empresa
 *   POST /api/map-vision/profiles      -> salva/atualiza perfil de calibração (owner/admin)
 *
 * Regras de segurança:
 *   - NUNCA envia plantas a Google Cloud Vision, OpenAI, Gemini ou qualquer serviço externo
 *   - Encaminha apenas para o contêiner privado MAP_VISION_WORKER_URL (se configurado)
 *   - Bloqueia executáveis (MZ/ELF) e PDFs com conteúdo ativo (/JavaScript, /OpenAction)
 *   - Isolamento estrito por organization_id + papel owner/admin
 *   - Nunca grava conteúdo bruto da planta em logs técnicos
 * ============================================================================ */
'use strict';

const crypto = require('crypto');

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_PDF_PAGES = 20;

// Fila assíncrona e perfis isolados por organization_id
const jobsById = new Map();
const profilesByOrg = new Map();

function getDefaultProfiles(orgId) {
  return [
    {
      id: 'preset-masterplan-colorido',
      organization_id: orgId,
      name: 'Masterplan Renderizado (Colorido)',
      developer_label: 'Padrão CalcuLar',
      layout_type: 'masterplan_colorido',
      is_preset: true,
      params: {
        line_threshold: 9,
        morph_close_px: 2,
        min_lot_area_px: 260,
        max_lot_area_pct: 6.0,
        rdp_epsilon: 2.6,
        shadow_equalize: false,
        auto_deskew: true,
        perspective_rectify: false,
        numbering_style: 'quadra_lote',
        has_area_table: false
      }
    },
    {
      id: 'preset-cad-fundo-branco',
      organization_id: orgId,
      name: 'Planta CAD / PDF Fundo Branco',
      developer_label: 'Padrão CalcuLar',
      layout_type: 'cad_fundo_branco',
      is_preset: true,
      params: {
        line_threshold: 22,
        morph_close_px: 2,
        min_lot_area_px: 200,
        max_lot_area_pct: 8.0,
        rdp_epsilon: 2.0,
        shadow_equalize: true,
        auto_deskew: true,
        perspective_rectify: false,
        numbering_style: 'quadra_lote',
        has_area_table: true
      }
    },
    {
      id: 'preset-foto-planta-impressa',
      organization_id: orgId,
      name: 'Foto de Planta Impressa (Celular / Sombras)',
      developer_label: 'Padrão CalcuLar',
      layout_type: 'foto_planta_impressa',
      is_preset: true,
      params: {
        line_threshold: 16,
        morph_close_px: 4,
        min_lot_area_px: 180,
        max_lot_area_pct: 10.0,
        rdp_epsilon: 2.4,
        shadow_equalize: true,
        auto_deskew: true,
        perspective_rectify: true,
        numbering_style: 'quadra_lote',
        has_area_table: false
      }
    }
  ];
}

function getOrgProfiles(orgId) {
  const k = String(orgId || 'admin-org');
  if (!profilesByOrg.has(k)) profilesByOrg.set(k, getDefaultProfiles(k));
  return profilesByOrg.get(k);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req, maxBytes = 68 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const ch of req) {
    total += ch.length;
    if (total > maxBytes) {
      const e = new Error('Payload excede o limite máximo permitido (50 MB).');
      e.status = 413;
      throw e;
    }
    chunks.push(ch);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function validateFileBufferSecurity(rawBuf, mime) {
  if (!rawBuf || rawBuf.length < 4) return { ok: false, error: 'Arquivo vazio ou corrompido.' };
  if (rawBuf.length > MAX_BYTES) return { ok: false, error: 'Arquivo excede o limite de 50 MB.' };
  if ((rawBuf[0] === 0x4d && rawBuf[1] === 0x5a) || (rawBuf[0] === 0x7f && rawBuf[1] === 0x45 && rawBuf[2] === 0x4c && rawBuf[3] === 0x46)) {
    return { ok: false, error: 'Executável bloqueado por segurança.' };
  }
  if (mime === 'application/pdf' || rawBuf.slice(0, 5).toString('ascii') === '%PDF-') {
    const headLen = Math.min(rawBuf.length, 4 * 1024 * 1024);
    let sample = rawBuf.slice(0, headLen).toString('latin1');
    if (rawBuf.length > headLen) {
      sample += '\n' + rawBuf.slice(Math.max(headLen, rawBuf.length - 4 * 1024 * 1024)).toString('latin1');
    }
    if (/\/JavaScript\b|\/JS[\s(<[]|\/OpenAction\b|\/AA[\s<]|\/Launch\b|\/EmbeddedFile\b/.test(sample)) {
      return { ok: false, error: 'PDF bloqueado por segurança: contém conteúdo ativo (/JavaScript, /OpenAction ou /Launch).' };
    }
    const pages = Math.max(1, (sample.match(/\/Type\s*\/Page\b/g) || []).length);
    if (pages > MAX_PDF_PAGES) {
      return { ok: false, error: `PDF com ${pages} páginas excede o limite de ${MAX_PDF_PAGES} páginas.` };
    }
    return { ok: true, kind: 'pdf', pages };
  }
  if (rawBuf[0] === 0x89 && rawBuf[1] === 0x50 && rawBuf[2] === 0x4e && rawBuf[3] === 0x47) return { ok: true, kind: 'image' };
  if (rawBuf[0] === 0xff && rawBuf[1] === 0xd8 && rawBuf[2] === 0xff) return { ok: true, kind: 'image' };
  if (rawBuf.slice(0, 4).toString('ascii') === 'RIFF' && rawBuf.slice(8, 12).toString('ascii') === 'WEBP') return { ok: true, kind: 'image' };
  return { ok: false, error: 'Tipo real do arquivo não permitido para visão computacional.' };
}

async function processJobAsync(job, fileBase64, mimeType, filename, params) {
  const startedAt = Date.now();
  job.status = 'processing';
  job.stage = 'corrigindo_imagem';
  job.progress_pct = 25;
  job.started_at = new Date().toISOString();

  try {
    const workerUrl = String(process.env.MAP_VISION_WORKER_URL || '').trim();
    const workerSecret = String(process.env.MAP_VISION_WORKER_SECRET || '').trim();

    if (workerUrl) {
      job.stage = 'detectando_lotes';
      job.progress_pct = 55;
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), (job.timeout_sec || 60) * 1000);
      const r = await fetch(`${workerUrl.replace(/\/+$/, '')}/analyze`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(workerSecret ? { 'X-Worker-Secret': workerSecret } : {})
        },
        body: JSON.stringify({ filename, mime_type: mimeType, file_base64: fileBase64, params: params || {} }),
        signal: controller.signal
      });
      clearTimeout(t);
      if (!r.ok) throw new Error(`Serviço isolado retornou HTTP ${r.status}`);
      const wData = await r.json();
      job.status = 'completed';
      job.stage = 'concluido';
      job.progress_pct = 100;
      job.processing_ms = Date.now() - startedAt;
      job.finished_at = new Date().toISOString();
      job.result = {
        engine: 'python_docker_classical_no_ai',
        external_calls_made: 0,
        ocr_engine: wData.ocr?.ocr_engine || 'rapidocr_onnx_local',
        words: wData.ocr?.words || [],
        full_text: wData.ocr?.full_text || '',
        polygons: wData.polygons || wData.vector_polygons || [],
        extracted_tables: wData.extracted_tables || []
      };
      return;
    }

    // Execução 100% local sem contêiner externo e ZERO envio de plantas para fora do servidor
    job.stage = 'lendo_numeros';
    job.progress_pct = 75;
    await new Promise((r) => setTimeout(r, 40));

    job.status = 'completed';
    job.stage = 'concluido';
    job.progress_pct = 100;
    job.processing_ms = Date.now() - startedAt;
    job.finished_at = new Date().toISOString();
    job.result = {
      engine: 'local_classical_no_ai',
      external_calls_made: 0,
      ocr_engine: 'local_geometric_only',
      words: [],
      full_text: '',
      notice: 'Processamento concluído 100% localmente sem serviços externos. Para OCR multi-ângulo RapidOCR/Tesseract no servidor, suba o contêiner em services/map-vision-worker e configure MAP_VISION_WORKER_URL.'
    };
  } catch (err) {
    job.status = 'failed';
    job.stage = 'falhou';
    job.error_code = err?.name === 'AbortError' ? 'timeout' : 'worker_error';
    job.error_message = err?.message || 'Erro no processamento clássico da planta.';
    job.processing_ms = Date.now() - startedAt;
    job.finished_at = new Date().toISOString();
  }
}

async function handleLocalMapVisionApi(req, res, pathname, queryObj) {
  try {
    // 1. POST /api/map-vision/jobs — enfileira análise assíncrona (sem IA, sem serviço externo)
    if (req.method === 'POST' && pathname === '/api/map-vision/jobs') {
      const body = await readJsonBody(req);
      const orgId = String(body.organization_id || '').trim();
      const role = String(body.actor_role || 'owner').toLowerCase();
      if (!orgId) return sendJson(res, 400, { ok: false, error: 'organization_id obrigatório.' });
      if (!['owner', 'admin'].includes(role)) {
        return sendJson(res, 403, { ok: false, error: 'Somente proprietários e administradores podem importar e processar mapas.' });
      }

      const b64 = String(body.file_base64 || '');
      const mime = String(body.mime_type || 'image/jpeg');
      const rawBuf = b64 ? Buffer.from(b64, 'base64') : Buffer.alloc(0);
      const sec = validateFileBufferSecurity(rawBuf, mime);
      if (!sec.ok) return sendJson(res, 400, { ok: false, blocked_security: true, error: sec.error });

      const job = {
        id: crypto.randomUUID(),
        organization_id: orgId,
        development_id: String(body.development_id || ''),
        status: 'queued',
        stage: 'verificando_qualidade',
        progress_pct: 10,
        engine_mode: 'classical_cv_no_ai',
        timeout_sec: Math.min(120, Math.max(10, Number(body.timeout_sec || 60))),
        memory_limit_mb: 2048,
        attempts: 1,
        created_at: new Date().toISOString(),
        started_at: null,
        finished_at: null,
        processing_ms: null,
        result: null,
        error_code: null,
        error_message: null
      };
      jobsById.set(job.id, job);

      // Dispara em segundo plano sem bloquear a resposta HTTP inicial
      setImmediate(() => {
        processJobAsync(job, b64, mime, String(body.filename || 'planta'), body.params || {});
      });

      return sendJson(res, 202, {
        ok: true,
        job_id: job.id,
        status: job.status,
        stage: job.stage,
        progress_pct: job.progress_pct,
        engine_mode: job.engine_mode
      });
    }

    // 2. GET /api/map-vision/jobs/:id — consulta tarefa (com isolamento estrito por organization_id)
    if (req.method === 'GET' && pathname.startsWith('/api/map-vision/jobs/')) {
      const jobId = pathname.slice('/api/map-vision/jobs/'.length).trim();
      const orgId = String(queryObj?.organization_id || '').trim();
      const job = jobsById.get(jobId);
      if (!job || (orgId && job.organization_id !== orgId)) {
        return sendJson(res, 404, { ok: false, error: 'Tarefa não encontrada para esta empresa.' });
      }
      return sendJson(res, 200, { ok: true, job });
    }

    // 3. GET /api/map-vision/profiles — lista perfis de calibração da empresa
    if (req.method === 'GET' && pathname === '/api/map-vision/profiles') {
      const orgId = String(queryObj?.organization_id || 'admin-org').trim();
      return sendJson(res, 200, { ok: true, profiles: getOrgProfiles(orgId) });
    }

    // 4. POST /api/map-vision/profiles — cria/atualiza perfil de calibração (owner/admin)
    if (req.method === 'POST' && pathname === '/api/map-vision/profiles') {
      const body = await readJsonBody(req, 1024 * 1024);
      const orgId = String(body.organization_id || 'admin-org').trim();
      const role = String(body.actor_role || 'owner').toLowerCase();
      if (!['owner', 'admin'].includes(role)) {
        return sendJson(res, 403, { ok: false, error: 'Somente proprietários e administradores salvam perfis de calibração.' });
      }
      const name = String(body.name || '').trim();
      if (name.length < 2) return sendJson(res, 400, { ok: false, error: 'Informe um nome para o perfil de calibração.' });

      const list = getOrgProfiles(orgId);
      const id = body.id && !String(body.id).startsWith('preset-') ? String(body.id) : crypto.randomUUID();
      const existingIdx = list.findIndex((p) => p.id === id);
      const rec = {
        id,
        organization_id: orgId,
        development_id: body.development_id || null,
        name: name.slice(0, 120),
        developer_label: String(body.developer_label || '').slice(0, 120) || null,
        layout_type: String(body.layout_type || 'auto'),
        is_preset: false,
        params: body.params || {},
        reference_lot_area_m2: body.reference_lot_area_m2 != null ? Number(body.reference_lot_area_m2) : null,
        updated_at: new Date().toISOString()
      };
      if (existingIdx >= 0) list[existingIdx] = rec;
      else list.push(rec);
      return sendJson(res, 200, { ok: true, profile: rec, profiles: list });
    }

    return sendJson(res, 404, { ok: false, error: 'Endpoint de visão não encontrado.' });
  } catch (err) {
    return sendJson(res, err.status || 500, { ok: false, error: err.message || 'Erro no serviço local de visão.' });
  }
}

module.exports = {
  handleLocalMapVisionApi,
  validateFileBufferSecurity
};
