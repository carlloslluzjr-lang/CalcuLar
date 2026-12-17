const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { handleLocalAiGateway } = require('./ai-local-gateway');
const { handleLocalMapVisionApi } = require('./map-classical-worker');

const PORT = process.env.PORT || 8787;
const BASE_DIR = __dirname;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8'
};

// Endpoint local de API de OCR server-side (100% local / servidor próprio — sem serviços externos por padrão)
async function handleLocalRasterOcrApi(req, res) {
  const startedAt = Date.now();
  const chunks = [];
  let total = 0;
  for await (const ch of req) {
    total += ch.length;
    if (total > 70 * 1024 * 1024) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Payload excede o limite de 50 MB.' }));
      return;
    }
    chunks.push(ch);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const b64 = String(body.image_base64 || '');
    const mime = String(body.mime_type || 'image/jpeg');
    if (!b64 || b64.length < 32) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Imagem base64 ausente.' }));
      return;
    }
    const head = Buffer.from(b64.slice(0, 64), 'base64');
    if (head[0] === 0x4d && head[1] === 0x5a) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Executável rejeitado por segurança.' }));
      return;
    }

    const workerUrl = process.env.MAP_VISION_WORKER_URL || '';
    const workerSecret = process.env.MAP_VISION_WORKER_SECRET || '';
    if (workerUrl) {
      const r = await fetch(`${workerUrl.replace(/\/+$/, '')}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(workerSecret ? { 'X-Worker-Secret': workerSecret } : {}) },
        body: JSON.stringify({ filename: body.filename || 'planta', mime_type: mime, file_base64: b64, params: body.params || {} })
      });
      if (!r.ok) throw new Error(`Worker isolado HTTP ${r.status}`);
      const d = await r.json();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ocr_provider: d.ocr?.ocr_engine || 'python_worker_local', words: d.ocr?.words || [], full_text: d.ocr?.full_text || '', processing_ms: Date.now() - startedAt }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      ocr_provider: 'local_classical_no_external_api',
      words: [],
      full_text: '',
      notice: 'Processamento 100% local (nenhuma planta enviada a serviços externos). Para OCR multi-ângulo RapidOCR/Tesseract no servidor, conecte o contêiner services/map-vision-worker via MAP_VISION_WORKER_URL.',
      processing_ms: Date.now() - startedAt
    }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: e.message || 'Erro interno no serviço local de visão.' }));
  }
}

const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  let pathname = decodeURIComponent(parsedUrl.pathname);

  if (pathname.startsWith('/api/map-vision/')) {
    handleLocalMapVisionApi(req, res, pathname, parsedUrl.query || {});
    return;
  }

  if (req.method === 'POST' && pathname === '/api/map-import/analyze-raster') {
    handleLocalRasterOcrApi(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/ai-gateway') {
    handleLocalAiGateway(req, res);
    return;
  }

  if (pathname === '/' || pathname === '') {
    pathname = '/index.html';
  }

  const filePath = path.join(BASE_DIR, pathname);

  // Security check: ensure path is within BASE_DIR
  if (!filePath.startsWith(BASE_DIR)) {
    res.statusCode = 403;
    res.end('Access denied');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Arquivo não encontrado: ' + pathname);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CalcuLar rodando em: http://127.0.0.1:${PORT}`);
  console.log(`App direto: http://127.0.0.1:${PORT}/app.html`);
});
