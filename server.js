const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { handleLocalAiGateway } = require('./ai-local-gateway');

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

// Endpoint local de API de OCR server-side (espelha a Supabase Edge Function map-import-raster-api)
// Chaves ficam exclusivamente em variáveis de ambiente do servidor (GOOGLE_VISION_API_KEY / CUSTOM_OCR_ENDPOINT). Sem Gemini API.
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

    const gcvKey = process.env.GOOGLE_VISION_API_KEY || '';
    const customUrl = process.env.CUSTOM_OCR_ENDPOINT || '';
    const customTok = process.env.CUSTOM_OCR_TOKEN || '';

    if (gcvKey) {
      const endpoint = `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(gcvKey)}`;
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requests: [{ image: { content: b64 }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }], imageContext: { languageHints: ['pt'] } }]
        })
      });
      if (!r.ok) throw new Error(`Google Cloud Vision HTTP ${r.status}`);
      const data = await r.json();
      const resp0 = data?.responses?.[0];
      if (resp0?.error) throw new Error(resp0.error.message || 'Erro Google Cloud Vision');
      const words = [];
      for (const page of resp0?.fullTextAnnotation?.pages || []) {
        for (const blk of page.blocks || []) {
          for (const para of blk.paragraphs || []) {
            for (const w of para.words || []) {
              const text = (w.symbols || []).map((s) => s.text || '').join('').trim();
              const verts = w.boundingBox?.vertices || [];
              if (!text || verts.length < 3) continue;
              const xs = verts.map((v) => Number(v.x) || 0);
              const ys = verts.map((v) => Number(v.y) || 0);
              const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
              words.push({ text, x: (minX + maxX) / 2, y: (minY + maxY) / 2, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY), confidence: Math.round((w.confidence ?? 0.85) * 100) });
            }
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ocr_provider: 'google_cloud_vision', words, full_text: resp0?.fullTextAnnotation?.text || '', processing_ms: Date.now() - startedAt }));
      return;
    }

    if (customUrl) {
      const r = await fetch(customUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(customTok ? { Authorization: `Bearer ${customTok}` } : {}) },
        body: JSON.stringify({ image_base64: b64, mime_type: mime, language: 'pt' })
      });
      if (!r.ok) throw new Error(`Servidor OCR HTTP ${r.status}`);
      const d = await r.json();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ocr_provider: 'custom_ocr_server', words: Array.isArray(d.words) ? d.words : [], full_text: String(d.full_text || ''), processing_ms: Date.now() - startedAt }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      ocr_provider: 'unconfigured_local',
      words: [],
      full_text: '',
      notice: 'API de OCR externa não configurada neste servidor local (defina GOOGLE_VISION_API_KEY ou CUSTOM_OCR_ENDPOINT no servidor para leitura automática de textos). Contornos geométricos dos lotes foram segmentados normalmente.',
      processing_ms: Date.now() - startedAt
    }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: e.message || 'Erro interno no OCR.' }));
  }
}

const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url);
  let pathname = decodeURIComponent(parsedUrl.pathname);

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
