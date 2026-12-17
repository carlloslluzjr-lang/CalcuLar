/* ============================================================================
 * CalcuLar — Importação Automática de Mapas (Fase 2: Vetoriais + Revisão)
 *   - Validação de segurança (magic bytes, tamanho, páginas PDF, PDF ativo/JS, ZIP)
 *   - Formatos vetoriais: SVG, GeoJSON, KML/KMZ (com costura AutoCAD MultiGeometry),
 *     Shapefile (.zip), DXF (CAD) e PDF Vetorial (caminhos + texto + tabelas)
 *   - Planilha opcional de valores (.xlsx/.xls/.csv)
 *   - Vínculo automático por (Quadra, Lote) + Área como 2ª evidência + Confiança
 *   - Classificação automática de áreas comuns não vendáveis (ruas, APP, lago, praças)
 *   - Prioridade estrita de valores: (1) Unidade cadastrada -> (2) Tabela/Regras ->
 *     (3) Planilha enviada -> (4) Quadro da planta (somente sugestão) -> Sem valor
 * ============================================================================ */
(function () {
  'use strict';

  const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
  const MAX_PDF_PAGES = 10;
  const MAX_UNZIP_BYTES = 80 * 1024 * 1024;
  const NON_LOT_KEYWORDS = /\b(RUA|AVENIDA|AV\.|ALAMEDA|VIA|RODOVIA|APP|PRESERVA[CÇ][AÃ]O|RESERVA|VERDE|MATA|LAGO|LAGOA|LAZER|PRA[CÇ]A|INSTITUCIONAL|COMUM|EQUIPAMENTO|ESTACIONAMENTO|PORTARIA|TRILHA|GLEBA|FAIXA|SERVID[AÃ]O|CANTEIRO|ROTAT[OÓ]RIA|QUADRA\s+ESPORTIVA)\b/i;

  function uuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'imp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function normToken(s) {
    return String(s || '').toUpperCase().replace(/^0+(?=\d)/, '').replace(/[^A-Z0-9]/g, '');
  }

  function padDisplayNum(s) {
    const t = String(s || '').trim().toUpperCase();
    if (/^\d$/.test(t)) return '0' + t;
    return t;
  }

  function extractQuadraUnit(u) {
    if (u?.quadra && String(u.quadra).trim()) return String(u.quadra).trim();
    return String(u?.block || '').replace(/^(quadra|qd\.?|bloco|bl\.?|torre)\s*/i, '').trim();
  }

  function extractLoteUnit(u) {
    if (u?.lote && String(u.lote).trim()) return String(u.lote).trim();
    return String(u?.unit_number || '').replace(/^(lote|lt\.?|apto\.?|apartamento|casa|unidade|unid\.?|sala)\s*/i, '').trim();
  }

  function parseQuadraLote(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (!s) return { quadra: '', lote: '' };
    // "Q.01 L05", "QUADRA 01 LOTE 05", "QD A - LT 14", "Q01-L15", "BLOCO B UNID 3"
    let m = s.match(/(?:QUADRA|QD\.?|BLOCO|BL\.?|TORRE|Q\.?)\s*([A-Z0-9]+)\s*[\s\-_./·:;,]+\s*(?:LOTE|LT\.?|APTO\.?|UNID\.?|L\.?)\s*([0-9]+[A-Z]?)/i);
    if (m) return { quadra: padDisplayNum(m[1]), lote: padDisplayNum(m[2]) };
    m = s.match(/^Q\.?([A-Z0-9]+)\s*[-_./·:]\s*L\.?([0-9]+[A-Z]?)$/i);
    if (m) return { quadra: padDisplayNum(m[1]), lote: padDisplayNum(m[2]) };
    m = s.match(/^([A-Z0-9]{1,3})\s*[-_./·:]\s*([0-9]{1,3}[A-Z]?)$/);
    if (m) return { quadra: padDisplayNum(m[1]), lote: padDisplayNum(m[2]) };
    m = s.match(/(?:LOTE|LT\.?|L\.?)\s*([0-9]{1,3}[A-Z]?)\b/i);
    if (m) return { quadra: '', lote: padDisplayNum(m[1]) };
    // Número puro de lote (1 a 3 dígitos, NÃO decimal de cota tipo 20.00 ou 50,00)
    if (/^\d{1,3}[A-Z]?$/.test(s)) return { quadra: '', lote: padDisplayNum(s) };
    return { quadra: '', lote: '' };
  }

  function isDimensionNoise(text) {
    const s = String(text || '').trim();
    // Cotas típicas: "20.00", "50,00", "49.91", "12,50m", "R=15.00"
    if (/^\d{1,3}[.,]\d{2}\s*m?$/i.test(s)) return true;
    if (/^R\s*=\s*\d+/i.test(s)) return true;
    return false;
  }

  function parsePrintedArea(text) {
    const s = String(text || '');
    const m = s.match(/(\d{2,5}(?:[.,]\d{1,2})?)\s*m\s*[²2]/i);
    if (!m) return null;
    const v = parseFloat(m[1].replace(/\./g, (match, offset, str) => (str.includes(',') ? '' : '.')).replace(',', '.'));
    return isFinite(v) && v >= 20 && v <= 500000 ? v : null;
  }

  function parsePrintedPrice(text) {
    const s = String(text || '');
    const m = s.match(/R\$\s*([\d.]+(?:,\d{2})?)/i);
    if (!m) return null;
    const v = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
    return isFinite(v) && v >= 1000 ? v : null;
  }

  function classifyNonLotKeyword(text) {
    const s = String(text || '').toUpperCase();
    if (!NON_LOT_KEYWORDS.test(s)) return null;
    if (/\b(RUA|AVENIDA|AV\.|ALAMEDA|VIA|ROTAT[OÓ]RIA|CANTEIRO)\b/.test(s)) return 'rua';
    if (/\b(APP|PRESERVA[CÇ][AÃ]O|RESERVA|VERDE|MATA)\b/.test(s)) return 'app';
    if (/\b(LAGO|LAGOA)\b/.test(s)) return 'lago';
    if (/\b(LAZER|PRA[CÇ]A|TRILHA|QUADRA\s+ESPORTIVA)\b/.test(s)) return 'praca_lazer';
    if (/\b(INSTITUCIONAL|EQUIPAMENTO|PORTARIA)\b/.test(s)) return 'institucional';
    if (/\b(GLEBA)\b/.test(s)) return 'gleba';
    return 'outro';
  }

  // ---------------------------------------------------------------------------
  // 1. VALIDAÇÃO DE SEGURANÇA PARA ARQUIVOS NÃO CONFIÁVEIS (MAGIC BYTES + PDF)
  // ---------------------------------------------------------------------------
  async function validateUntrustedFile(file) {
    if (!file) throw new Error('Nenhum arquivo enviado.');
    if (!file.size || file.size <= 0) throw new Error('Arquivo vazio ou corrompido.');
    if (file.size > MAX_FILE_BYTES) throw new Error(`Arquivo excede o limite de 50 MB (${(file.size / 1048576).toFixed(1)} MB).`);

    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const headAscii = new TextDecoder('latin1').decode(bytes.slice(0, Math.min(bytes.length, 4096)));

    // Rejeita executáveis (MZ / ELF / Mach-O / scripts)
    if (bytes[0] === 0x4d && bytes[1] === 0x5a) throw new Error('Arquivo executável rejeitado por segurança.');
    if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) throw new Error('Binário ELF rejeitado por segurança.');

    if (ext === 'dwg') {
      return {
        ok: false,
        format: 'dwg',
        error: 'Arquivos DWG binários proprietários não são processados diretamente (sem biblioteca comercial gratuita). Exporte para DXF ou PDF vetorial no AutoCAD/LibreCAD/QGIS e importe aqui. (Conversão automática via Autodesk APS registrada como pendência opcional.)'
      };
    }

    if (ext === 'pdf') {
      if (!headAscii.startsWith('%PDF-')) throw new Error('Arquivo com extensão .pdf mas assinatura binária inválida (magic bytes não conferem).');
      const fullLatin = new TextDecoder('latin1').decode(bytes);
      // Rejeita PDFs com conteúdo ativo / scripts embutidos
      const activeTokens = ['/JavaScript', '/JS ', '/JS(', '/OpenAction', '/AA ', '/AA<', '/Launch', '/EmbeddedFile', '/RichMedia'];
      const foundDanger = activeTokens.find((tok) => fullLatin.includes(tok));
      if (foundDanger) {
        throw new Error(`PDF bloqueado por segurança: contém conteúdo ativo potencialmente malicioso (${foundDanger.trim()}). Gere um PDF estático para impressão.`);
      }
      const pageMatches = fullLatin.match(/\/Type\s*\/Page\b(?!s)/g) || [];
      if (pageMatches.length > MAX_PDF_PAGES) {
        throw new Error(`PDF excede o limite de ${MAX_PDF_PAGES} páginas (${pageMatches.length} páginas). Envie apenas as páginas da planta e quadro de áreas.`);
      }
      return { ok: true, format: 'pdf', ext, buf, bytes };
    }

    if (ext === 'png') {
      if (!(bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)) throw new Error('Assinatura PNG inválida.');
      return { ok: true, format: 'image', ext, buf, bytes };
    }
    if (ext === 'jpg' || ext === 'jpeg') {
      if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new Error('Assinatura JPEG inválida.');
      return { ok: true, format: 'image', ext, buf, bytes };
    }
    if (ext === 'webp') {
      if (!(headAscii.startsWith('RIFF') && headAscii.slice(8, 12) === 'WEBP')) throw new Error('Assinatura WEBP inválida.');
      return { ok: true, format: 'image', ext, buf, bytes };
    }
    if (ext === 'kmz' || ext === 'zip') {
      if (!(bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05))) throw new Error('Assinatura ZIP/KMZ inválida ou arquivo corrompido.');
      return { ok: true, format: ext === 'kmz' ? 'kmz' : 'shapefile', ext, buf, bytes };
    }
    if (ext === 'svg') {
      if (!/<svg[\s>]/i.test(headAscii)) throw new Error('Arquivo SVG inválido ou malformado.');
      if (/<script[\s>]/i.test(new TextDecoder('utf-8').decode(bytes))) throw new Error('SVG bloqueado por segurança: contém tag <script>.');
      return { ok: true, format: 'svg', ext, buf, bytes };
    }
    if (ext === 'kml') {
      if (!/<kml[\s>]|<\?xml/i.test(headAscii)) throw new Error('Arquivo KML inválido.');
      return { ok: true, format: 'kml', ext, buf, bytes };
    }
    if (ext === 'geojson' || ext === 'json') {
      const trimmed = headAscii.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) throw new Error('Arquivo GeoJSON inválido.');
      return { ok: true, format: 'geojson', ext, buf, bytes };
    }
    if (ext === 'dxf') {
      if (!/\bSECTION\b|\bENTITIES\b|\bLWPOLYLINE\b/i.test(headAscii) && !/\bSECTION\b|\bLWPOLYLINE\b/i.test(new TextDecoder('latin1').decode(bytes.slice(0, 16384)))) {
        throw new Error('Arquivo DXF inválido (seções CAD não encontradas).');
      }
      return { ok: true, format: 'dxf', ext, buf, bytes };
    }

    throw new Error(`Formato ".${ext}" não suportado. Use SVG, GeoJSON, KML, KMZ, Shapefile (.zip), DXF, PDF ou imagem (PNG/JPG/WEBP).`);
  }

  // ---------------------------------------------------------------------------
  // 2. GEOMETRIA AUXILIAR: SANITIZAÇÃO, ÁREA, PONTO-NO-POLÍGONO, CLUSTER QUADRA
  // ---------------------------------------------------------------------------
  function sanitizeRing(pts) {
    const clean = (pts || [])
      .filter((p) => Array.isArray(p) && p.length >= 2 && isFinite(p[0]) && isFinite(p[1]))
      .map((p) => [Number(p[0]), Number(p[1])]);
    if (clean.length > 3) {
      const f = clean[0], l = clean[clean.length - 1];
      if (Math.abs(f[0] - l[0]) < 1e-9 && Math.abs(f[1] - l[1]) < 1e-9) clean.pop();
    }
    return clean;
  }

  function pointInPolygon(px, py, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1];
      const xj = ring[j][0], yj = ring[j][1];
      const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function detectWgs84(items) {
    let n = 0, geo = 0;
    for (const it of items.slice(0, 25)) {
      for (const [x, y] of (it.coordinates || []).slice(0, 8)) {
        n++;
        if (x >= -180 && x <= 180 && y >= -90 && y <= 90 && (x < 0 || y < 0 || x % 1 !== 0)) geo++;
      }
    }
    return n > 0 && geo / n > 0.7;
  }

  function calcGeomMetrics(ring, isGeo, scaleMetersPerUnit = null) {
    if (!ring || ring.length < 3) return { cx: 0, cy: 0, bbox: [0, 0, 0, 0], areaM2: null, rawArea: 0 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let sx = 0, sy = 0, shoelace = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x1, y1] = ring[i];
      const [x2, y2] = ring[(i + 1) % ring.length];
      if (x1 < minX) minX = x1;
      if (y1 < minY) minY = y1;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
      sx += x1; sy += y1;
      shoelace += (x1 * y2 - x2 * y1);
    }
    const cx = sx / ring.length;
    const cy = sy / ring.length;
    const rawArea = Math.abs(shoelace) / 2;
    let areaM2 = null;
    if (isGeo) {
      const R = 6378137;
      const mLat = (Math.PI / 180) * R;
      const mLng = mLat * Math.cos((cy * Math.PI) / 180);
      let gSum = 0;
      for (let i = 0; i < ring.length; i++) {
        const [x1, y1] = ring[i];
        const [x2, y2] = ring[(i + 1) % ring.length];
        gSum += ((x1 - cx) * mLng) * ((y2 - cy) * mLat) - ((x2 - cx) * mLng) * ((y1 - cy) * mLat);
      }
      areaM2 = Math.round((Math.abs(gSum) / 2) * 100) / 100;
    } else if (scaleMetersPerUnit && scaleMetersPerUnit > 0) {
      areaM2 = Math.round(rawArea * scaleMetersPerUnit * scaleMetersPerUnit * 100) / 100;
    }
    return { cx, cy, bbox: [minX, minY, maxX, maxY], areaM2, rawArea };
  }

  // Classificação automática de áreas comuns não vendáveis por tamanho atípico (mediana dos lotes) + palavras-chave
  function classifyLotVsCommon(rawItems, isGeo) {
    const withMetrics = rawItems.map((it) => {
      const m = calcGeomMetrics(it.coordinates, isGeo, it.scale || null);
      return { ...it, _metrics: m };
    });

    // Primeiro identifica explicitamente os que têm palavra-chave de área comum
    const candidateAreas = withMetrics
      .filter((it) => !classifyNonLotKeyword(it.raw_label || it.layer || ''))
      .map((it) => (isGeo ? it._metrics.areaM2 : it._metrics.rawArea))
      .filter((a) => a && a > 0)
      .sort((a, b) => a - b);

    const medianArea = candidateAreas.length >= 4
      ? candidateAreas[Math.floor(candidateAreas.length / 2)]
      : null;

    return withMetrics.map((it) => {
      const kwCat = classifyNonLotKeyword(it.raw_label || it.layer || '');
      if (kwCat) {
        return { ...it, item_kind: 'non_lot_common', non_lot_category: kwCat };
      }
      const areaVal = isGeo ? it._metrics.areaM2 : it._metrics.rawArea;
      // Em georreferenciado ou grande conjunto, descarta objetos muito menores (<45% da mediana ou <150m²) ou muito maiores (>165% da mediana e >1500m²)
      if (medianArea && areaVal) {
        if (areaVal < medianArea * 0.45 || (isGeo && areaVal < 140)) {
          return { ...it, item_kind: 'non_lot_common', non_lot_category: 'rua' };
        }
        if (areaVal > medianArea * 1.65 && (!isGeo || areaVal > 1500)) {
          return { ...it, item_kind: 'non_lot_common', non_lot_category: areaVal > medianArea * 6 ? 'gleba' : 'praca_lazer' };
        }
      }
      return { ...it, item_kind: 'lot', non_lot_category: null };
    });
  }

  // Agrupamento espacial automático em Quadras (usado quando arquivo como KML do AutoCAD não tem texto)
  function clusterSpatialQuadras(items, isGeo) {
    const lots = items.filter((it) => it.item_kind === 'lot');
    if (lots.length < 2) return;
    const unlabeled = lots.filter((it) => !it.detected_quadra);
    if (unlabeled.length < lots.length * 0.7) return; // Já tem quadras rotuladas

    // Calcula distância típica entre centróides vizinhos (lotes adjacentes dividem muro; ruas criam gap maior)
    const toMeters = (p1, p2) => {
      if (!isGeo) return Math.hypot(p1.cx - p2.cx, p1.cy - p2.cy);
      const mLat = 111320;
      const mLng = 111320 * Math.cos((((p1.cy + p2.cy) / 2) * Math.PI) / 180);
      return Math.hypot((p1.cx - p2.cx) * mLng, (p1.cy - p2.cy) * mLat);
    };

    // Verifica se dois polígonos compartilham aresta/vértice próximo (< 1.2m em geo ou < 4% do lado em plano)
    const ringsTouch = (a, b) => {
      const mA = a._metrics, mB = b._metrics;
      const tol = isGeo ? 0.000011 : Math.max(3, Math.sqrt(mA.rawArea || 400) * 0.04);
      if (mA.bbox[2] + tol < mB.bbox[0] || mB.bbox[2] + tol < mA.bbox[0] ||
          mA.bbox[3] + tol < mB.bbox[1] || mB.bbox[3] + tol < mA.bbox[1]) return false;
      for (const pA of a.coordinates) {
        for (const pB of b.coordinates) {
          if (Math.abs(pA[0] - pB[0]) <= tol && Math.abs(pA[1] - pB[1]) <= tol) return true;
        }
      }
      return false;
    };

    const parent = lots.map((_, i) => i);
    const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
    const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };

    for (let i = 0; i < lots.length; i++) {
      for (let j = i + 1; j < lots.length; j++) {
        if (ringsTouch(lots[i], lots[j])) union(i, j);
      }
    }

    const clusters = new Map();
    lots.forEach((it, idx) => {
      const root = find(idx);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(it);
    });

    // Ordena quadras da direita->esquerda ou cima->baixo de forma determinística
    const sortedClusters = [...clusters.values()].sort((a, b) => {
      const ax = a.reduce((s, x) => s + x._metrics.cx, 0) / a.length;
      const bx = b.reduce((s, x) => s + x._metrics.cx, 0) / b.length;
      return bx - ax;
    });

    sortedClusters.forEach((group, qi) => {
      const qLabel = padDisplayNum(String(qi + 1));
      // Ordena lotes dentro da quadra de cima para baixo, esquerda para direita
      group.sort((a, b) => (b._metrics.cy - a._metrics.cy) || (a._metrics.cx - b._metrics.cx));
      group.forEach((it, li) => {
        if (!it.detected_quadra) it.detected_quadra = qLabel;
        if (!it.detected_lote) it.detected_lote = padDisplayNum(String(li + 1));
        it._spatial_inferred = true;
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 3. PARSERS VETORIAIS (KML/KMZ AUTOCAD, SVG, GEOJSON, SHAPEFILE, DXF, PDF)
  // ---------------------------------------------------------------------------
  function stitchLineStringsToRing(segments) {
    if (!segments || segments.length < 3) return null;
    const ring = [...segments[0]];
    const used = new Set([0]);
    for (let step = 1; step < segments.length; step++) {
      const last = ring[ring.length - 1];
      let best = -1, rev = false, bestD = Infinity;
      for (let j = 0; j < segments.length; j++) {
        if (used.has(j)) continue;
        const s = segments[j];
        const d0 = Math.hypot(s[0][0] - last[0], s[0][1] - last[1]);
        const d1 = Math.hypot(s[s.length - 1][0] - last[0], s[s.length - 1][1] - last[1]);
        if (d0 < bestD) { bestD = d0; best = j; rev = false; }
        if (d1 < bestD) { bestD = d1; best = j; rev = true; }
      }
      if (best < 0 || bestD > 1e-4) break;
      used.add(best);
      const add = rev ? [...segments[best]].reverse() : segments[best];
      ring.push(...add.slice(1));
    }
    if (ring.length < 4) return null;
    const f = ring[0], l = ring[ring.length - 1];
    const closeM = Math.hypot((f[0] - l[0]) * 111320 * Math.cos((f[1] * Math.PI) / 180), (f[1] - l[1]) * 111320);
    if (closeM > 2.5) return null;
    return sanitizeRing(ring);
  }

  function parseKmlAuto(xmlText) {
    const errors = [];
    const rawItems = [];
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      return { items: [], errors: ['KML/XML malformado.'], isGeo: true, strategy: 'kml_error' };
    }

    const placemarks = [...doc.getElementsByTagName('Placemark')];
    let stitchedFromLines = 0;
    let directPolys = 0;

    placemarks.forEach((pm, idx) => {
      const name = pm.getElementsByTagName('name')[0]?.textContent?.trim() || '';
      const desc = pm.getElementsByTagName('description')[0]?.textContent?.replace(/<[^>]+>/g, ' ').trim() || '';
      const isCadAutoName = /^(Polyline|Hatch|Block|Aligned|Circle|Arc|Line|Spline|Leader)\s*\[/i.test(name);
      const parsedId = isCadAutoName ? { quadra: '', lote: '' } : parseQuadraLote(`${name} ${desc}`);
      const printedArea = parsePrintedArea(`${name} ${desc}`);
      const printedPrice = parsePrintedPrice(`${name} ${desc}`);

      const polyEls = [...pm.getElementsByTagName('Polygon')];
      if (polyEls.length && !/^Aligned Dimension|^Block Reference/i.test(name)) {
        polyEls.forEach((pe) => {
          const outer = pe.getElementsByTagName('outerBoundaryIs')[0] || pe;
          const cEl = outer.getElementsByTagName('coordinates')[0];
          if (!cEl) return;
          const pts = cEl.textContent.trim().split(/\s+/).map((tok) => {
            const p = tok.split(',').map(Number);
            return p.length >= 2 && isFinite(p[0]) && isFinite(p[1]) ? [p[0], p[1]] : null;
          }).filter(Boolean);
          const ring = sanitizeRing(pts);
          if (ring.length >= 3) {
            directPolys++;
            rawItems.push({
              id: uuid(),
              coordinates: ring,
              detected_quadra: parsedId.quadra,
              detected_lote: parsedId.lote,
              raw_label: isCadAutoName ? '' : name,
              printed_area_m2: printedArea,
              suggested_plan_price: printedPrice
            });
          }
        });
        return;
      }

      // Estratégia AutoCAD Civil 3D: costura de <MultiGeometry><LineString> dentro de Polyline
      const lineEls = [...pm.getElementsByTagName('LineString')];
      if (lineEls.length >= 3 && (name.startsWith('Polyline') || !isCadAutoName)) {
        const segs = lineEls.map((le) => {
          const cEl = le.getElementsByTagName('coordinates')[0];
          if (!cEl) return [];
          return cEl.textContent.trim().split(/\s+/).map((tok) => {
            const p = tok.split(',').map(Number);
            return p.length >= 2 && isFinite(p[0]) && isFinite(p[1]) ? [p[0], p[1]] : null;
          }).filter(Boolean);
        }).filter((s) => s.length >= 2);
        const ring = stitchLineStringsToRing(segs);
        if (ring && ring.length >= 3) {
          stitchedFromLines++;
          rawItems.push({
            id: uuid(),
            coordinates: ring,
            detected_quadra: parsedId.quadra,
            detected_lote: parsedId.lote,
            raw_label: isCadAutoName ? '' : name,
            printed_area_m2: printedArea,
            suggested_plan_price: printedPrice
          });
        }
      }
    });

    const isGeo = detectWgs84(rawItems);
    const classified = classifyLotVsCommon(rawItems, isGeo);
    clusterSpatialQuadras(classified, isGeo);
    const strategy = stitchedFromLines > directPolys
      ? `KML AutoCAD (costura de ${stitchedFromLines} MultiGeometry LineStrings + clusterização espacial)`
      : `KML Estruturado (${directPolys} polígonos diretos)`;
    return { items: classified, errors, isGeo, strategy };
  }

  async function unzipEntries(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    const files = new Map();
    let offset = 0;
    let totalExtracted = 0;
    while (offset + 30 < bytes.length) {
      if (view.getUint32(offset, true) !== 0x04034b50) break;
      const method = view.getUint16(offset + 8, true);
      const compSize = view.getUint32(offset + 18, true);
      const uncompSize = view.getUint32(offset + 22, true);
      const nameLen = view.getUint16(offset + 26, true);
      const extraLen = view.getUint16(offset + 28, true);
      const name = new TextDecoder().decode(bytes.slice(offset + 30, offset + 30 + nameLen));
      const dataStart = offset + 30 + nameLen + extraLen;
      const compData = bytes.slice(dataStart, dataStart + compSize);
      offset = dataStart + compSize;

      totalExtracted += Math.max(compSize, uncompSize);
      if (totalExtracted > MAX_UNZIP_BYTES) {
        throw new Error('Arquivo compactado excede o limite seguro de descompactação (proteção contra ZIP bomb).');
      }

      if (name.endsWith('/')) continue;
      if (method === 0) {
        files.set(name, compData);
      } else if (method === 8 && typeof DecompressionStream !== 'undefined') {
        const ds = new DecompressionStream('deflate-raw');
        const w = ds.writable.getWriter();
        w.write(compData);
        w.close();
        const ab = await new Response(ds.readable).arrayBuffer();
        files.set(name, new Uint8Array(ab));
      }
    }
    return files;
  }

  async function parseKmzAuto(arrayBuffer) {
    const entries = await unzipEntries(arrayBuffer);
    for (const [name, data] of entries.entries()) {
      if (/\.kml$/i.test(name)) {
        const res = parseKmlAuto(new TextDecoder('utf-8').decode(data));
        return { ...res, strategy: `KMZ (${name}) -> ${res.strategy}` };
      }
    }
    return { items: [], errors: ['Nenhum arquivo .kml encontrado dentro do KMZ.'], isGeo: true, strategy: 'kmz_empty' };
  }

  function parseGeoJsonAuto(text) {
    const errors = [];
    const rawItems = [];
    let data;
    try { data = JSON.parse(text); } catch (e) {
      return { items: [], errors: ['GeoJSON inválido: ' + e.message], isGeo: true, strategy: 'geojson_error' };
    }
    const features = data.type === 'FeatureCollection'
      ? (data.features || [])
      : (data.type === 'Feature' ? [data] : [{ type: 'Feature', properties: {}, geometry: data }]);

    features.forEach((f, idx) => {
      const g = f?.geometry;
      const props = f?.properties || {};
      const qProp = props.quadra ?? props.QD ?? props.QUADRA ?? props.bloco ?? props.block ?? '';
      const lProp = props.lote ?? props.LT ?? props.LOTE ?? props.unidade ?? props.unit ?? '';
      const rawName = String(props.name || props.nome || props.label || props.identifier || props.tipo || props.categoria || f.id || '').trim();
      const parsed = (qProp || lProp)
        ? { quadra: padDisplayNum(qProp), lote: padDisplayNum(lProp) }
        : parseQuadraLote(rawName);
      const areaProp = Number(props.area_m2 ?? props.area ?? props.AREA ?? props.metragem ?? 0) || parsePrintedArea(rawName);
      const priceProp = Number(props.valor ?? props.preco ?? props.price ?? props.VALOR ?? 0) || parsePrintedPrice(rawName);

      if (!g || !g.type) { errors.push(`Feature #${idx + 1}: sem geometria.`); return; }
      const rings = g.type === 'Polygon'
        ? [g.coordinates?.[0]]
        : (g.type === 'MultiPolygon' ? g.coordinates.map((p) => p?.[0]) : []);
      if (!rings.length) { errors.push(`Feature #${idx + 1} (${rawName || 'sem nome'}): geometria "${g.type}" ignorada.`); return; }

      rings.forEach((r) => {
        const ring = sanitizeRing(r || []);
        if (ring.length >= 3) {
          rawItems.push({
            id: uuid(),
            coordinates: ring,
            detected_quadra: parsed.quadra,
            detected_lote: parsed.lote,
            raw_label: rawName || (parsed.quadra || parsed.lote ? `Q${parsed.quadra}-L${parsed.lote}` : ''),
            printed_area_m2: areaProp > 0 ? areaProp : null,
            suggested_plan_price: priceProp > 0 ? priceProp : null
          });
        }
      });
    });

    const isGeo = detectWgs84(rawItems);
    const classified = classifyLotVsCommon(rawItems, isGeo);
    clusterSpatialQuadras(classified, isGeo);
    return { items: classified, errors, isGeo, strategy: `GeoJSON Estruturado (${rawItems.length} geometrias)` };
  }

  // Leitor Shapefile (.zip contendo .shp + .dbf) — usa shpjs@6.2.0 (MIT) ou fallback binário ESRI puro
  function parseEsriShpDbfFallback(shpBytes, dbfBytes) {
    const dv = new DataView(shpBytes.buffer, shpBytes.byteOffset, shpBytes.byteLength);
    const attrs = dbfBytes ? parseDbfTable(dbfBytes) : [];
    const features = [];
    let off = 100;
    let recIdx = 0;
    while (off + 8 <= shpBytes.byteLength) {
      const contentWords = dv.getInt32(off + 4, false);
      const contentBytes = contentWords * 2;
      const recStart = off + 8;
      if (recStart + contentBytes > shpBytes.byteLength) break;
      const shapeType = dv.getInt32(recStart, true);
      if (shapeType === 5) { // Polygon
        const numParts = dv.getInt32(recStart + 36, true);
        const numPoints = dv.getInt32(recStart + 40, true);
        const parts = [];
        for (let p = 0; p < numParts; p++) parts.push(dv.getInt32(recStart + 44 + p * 4, true));
        const ptsOff = recStart + 44 + numParts * 4;
        const ring = [];
        const endPt = numParts > 1 ? parts[1] : numPoints;
        for (let i = parts[0] || 0; i < endPt; i++) {
          const x = dv.getFloat64(ptsOff + i * 16, true);
          const y = dv.getFloat64(ptsOff + i * 16 + 8, true);
          ring.push([x, y]);
        }
        features.push({
          type: 'Feature',
          properties: attrs[recIdx] || {},
          geometry: { type: 'Polygon', coordinates: [ring] }
        });
      }
      off = recStart + contentBytes;
      recIdx++;
    }
    return { type: 'FeatureCollection', features };
  }

  function parseDbfTable(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const numRecords = dv.getUint32(4, true);
    const headerLen = dv.getUint16(8, true);
    const recordLen = dv.getUint16(10, true);
    const fields = [];
    let pos = 32;
    while (pos < headerLen - 1 && bytes[pos] !== 0x0d) {
      const name = new TextDecoder('latin1').decode(bytes.slice(pos, pos + 11)).replace(/\0+$/, '').trim();
      const type = String.fromCharCode(bytes[pos + 11]);
      const len = bytes[pos + 16];
      fields.push({ name, type, len });
      pos += 32;
    }
    const rows = [];
    for (let r = 0; r < numRecords; r++) {
      const rOff = headerLen + r * recordLen;
      if (rOff + recordLen > bytes.length) break;
      const obj = {};
      let cOff = rOff + 1;
      for (const f of fields) {
        const raw = new TextDecoder('utf-8').decode(bytes.slice(cOff, cOff + f.len)).trim();
        obj[f.name] = f.type === 'N' || f.type === 'F' ? (raw ? Number(raw) : null) : raw;
        cOff += f.len;
      }
      rows.push(obj);
    }
    return rows;
  }

  async function parseShapefileZipAuto(arrayBuffer) {
    // 1. Tenta shpjs global se disponível
    if (typeof window !== 'undefined' && typeof window.shp === 'function') {
      try {
        const gj = await window.shp(arrayBuffer);
        const fc = Array.isArray(gj) ? { type: 'FeatureCollection', features: gj.flatMap((x) => x.features || []) } : gj;
        const res = parseGeoJsonAuto(JSON.stringify(fc));
        return { ...res, strategy: 'Shapefile (.zip via shpjs@6.2.0 MIT)' };
      } catch {}
    }
    // 2. Fallback binário ESRI .shp + .dbf puro (funciona 100% offline)
    const entries = await unzipEntries(arrayBuffer);
    let shpBytes = null, dbfBytes = null;
    for (const [name, data] of entries.entries()) {
      if (/\.shp$/i.test(name)) shpBytes = data;
      else if (/\.dbf$/i.test(name)) dbfBytes = data;
    }
    if (!shpBytes) return { items: [], errors: ['Nenhum arquivo .shp encontrado dentro do .zip.'], isGeo: true, strategy: 'shp_empty' };
    const fc = parseEsriShpDbfFallback(shpBytes, dbfBytes);
    const res = parseGeoJsonAuto(JSON.stringify(fc));
    return { ...res, strategy: 'Shapefile (.zip ESRI .shp/.dbf)' };
  }

  function parseSimpleSvgPath(d) {
    const tokens = String(d || '').match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
    const pts = [];
    let i = 0, cmd = '', cx = 0, cy = 0;
    while (i < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z' || cmd === 'z') break;
        continue;
      }
      if (cmd === 'M' || cmd === 'L') { cx = parseFloat(tokens[i++]); cy = parseFloat(tokens[i++]); if (isFinite(cx) && isFinite(cy)) pts.push([cx, cy]); if (cmd === 'M') cmd = 'L'; }
      else if (cmd === 'm' || cmd === 'l') { cx += parseFloat(tokens[i++]); cy += parseFloat(tokens[i++]); if (isFinite(cx) && isFinite(cy)) pts.push([cx, cy]); if (cmd === 'm') cmd = 'l'; }
      else if (cmd === 'H') { cx = parseFloat(tokens[i++]); pts.push([cx, cy]); }
      else if (cmd === 'h') { cx += parseFloat(tokens[i++]); pts.push([cx, cy]); }
      else if (cmd === 'V') { cy = parseFloat(tokens[i++]); pts.push([cx, cy]); }
      else if (cmd === 'v') { cy += parseFloat(tokens[i++]); pts.push([cx, cy]); }
      else i++;
    }
    return pts;
  }

  function parseSvgAuto(svgText) {
    const errors = [];
    const rawItems = [];
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (!svgEl || doc.querySelector('parsererror')) {
      return { items: [], errors: ['SVG inválido ou malformado.'], isGeo: false, width: 1200, height: 800, strategy: 'svg_error' };
    }
    let width = 1200, height = 800;
    const vb = (svgEl.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { width = vb[2]; height = vb[3]; }

    // Coleta textos posicionados para associação ponto-no-polígono
    const texts = [...svgEl.querySelectorAll('text')].map((t) => ({
      x: parseFloat(t.getAttribute('x') || '0'),
      y: parseFloat(t.getAttribute('y') || '0'),
      text: (t.textContent || '').trim()
    })).filter((t) => t.text && !isDimensionNoise(t.text));

    [...svgEl.querySelectorAll('polygon, rect, polyline, path')].forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const ident = el.getAttribute('data-unit') ||
        (el.getAttribute('data-quadra') && el.getAttribute('data-lote') ? `Q${el.getAttribute('data-quadra')}-L${el.getAttribute('data-lote')}` : '') ||
        el.getAttribute('data-lote') || el.getAttribute('id') || '';
      let pts = [];
      if (tag === 'polygon' || tag === 'polyline') {
        const nums = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number).filter(isFinite);
        for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
      } else if (tag === 'rect') {
        const x = parseFloat(el.getAttribute('x') || '0'), y = parseFloat(el.getAttribute('y') || '0');
        const w = parseFloat(el.getAttribute('width') || '0'), h = parseFloat(el.getAttribute('height') || '0');
        if (w <= 0 || h <= 0 || (!ident && w * h > width * height * 0.65)) return;
        pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
      } else if (tag === 'path') {
        pts = parseSimpleSvgPath(el.getAttribute('d') || '');
      }
      const ring = sanitizeRing(pts);
      if (ring.length < 3) return;

      const insideTexts = texts.filter((t) => pointInPolygon(t.x, t.y, ring)).map((t) => t.text);
      const combined = [ident, ...insideTexts].filter(Boolean).join(' ');
      const parsed = parseQuadraLote(ident) || {};
      const parsedInside = parseQuadraLote(insideTexts.join(' '));
      rawItems.push({
        id: uuid(),
        coordinates: ring,
        detected_quadra: parsed.quadra || parsedInside.quadra || '',
        detected_lote: parsed.lote || parsedInside.lote || '',
        raw_label: combined,
        printed_area_m2: parsePrintedArea(combined),
        suggested_plan_price: parsePrintedPrice(combined)
      });
    });

    const classified = classifyLotVsCommon(rawItems, false);
    clusterSpatialQuadras(classified, false);
    return { items: classified, errors, isGeo: false, width, height, strategy: `SVG Vetorial (${rawItems.length} formas + associação de texto)` };
  }

  function parseDxfAuto(dxfText) {
    const lines = dxfText.split(/\r?\n/).map((l) => l.trim());
    const errors = [];
    const rawItems = [];
    const texts = [];
    let i = 0;
    while (i + 1 < lines.length) {
      const code = lines[i], val = lines[i + 1];
      if (code === '0' && val === 'LWPOLYLINE') {
        i += 2;
        const pts = [];
        let curX = null, layer = '';
        while (i + 1 < lines.length && lines[i] !== '0') {
          const c = lines[i], v = lines[i + 1];
          if (c === '8') layer = v;
          else if (c === '10') curX = parseFloat(v);
          else if (c === '20' && curX !== null) {
            const y = parseFloat(v);
            if (isFinite(curX) && isFinite(y)) pts.push([curX, -y]);
            curX = null;
          }
          i += 2;
        }
        const ring = sanitizeRing(pts);
        if (ring.length >= 3 && !/^(COTA|DIM|EIXO|TEXT|HATCH|DEFPOINTS)/i.test(layer)) {
          rawItems.push({ id: uuid(), coordinates: ring, layer, raw_label: layer, detected_quadra: '', detected_lote: '' });
        }
        continue;
      }
      if (code === '0' && (val === 'TEXT' || val === 'MTEXT')) {
        i += 2;
        let tx = null, ty = null, txt = '', layer = '';
        while (i + 1 < lines.length && lines[i] !== '0') {
          const c = lines[i], v = lines[i + 1];
          if (c === '8') layer = v;
          else if (c === '10') tx = parseFloat(v);
          else if (c === '20') ty = -parseFloat(v);
          else if (c === '1') txt = v.replace(/\\P/g, ' ').replace(/\{[^}]*\}/g, '').trim();
          i += 2;
        }
        if (tx !== null && ty !== null && txt && !isDimensionNoise(txt) && !/^(COTA|DIM)/i.test(layer)) {
          texts.push({ x: tx, y: ty, text: txt });
        }
        continue;
      }
      i += 2;
    }

    // Associa TEXT/MTEXT por ponto-no-polígono (ignora cotas e textos de borda)
    for (const it of rawItems) {
      const inside = texts.filter((t) => pointInPolygon(t.x, t.y, it.coordinates)).map((t) => t.text);
      if (inside.length) {
        const joined = inside.join(' ');
        const parsed = parseQuadraLote(joined);
        it.detected_quadra = parsed.quadra;
        it.detected_lote = parsed.lote;
        it.raw_label = joined;
        it.printed_area_m2 = parsePrintedArea(joined);
        it.suggested_plan_price = parsePrintedPrice(joined);
      }
    }

    // Normaliza coordenadas CAD para canvas visual mantendo escala real para cálculo de área
    let scaleM = 1;
    let width = 1200, height = 800;
    if (rawItems.length) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const it of rawItems) for (const [x, y] of it.coordinates) {
        if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      }
      const spanX = Math.max(1e-6, maxX - minX), spanY = Math.max(1e-6, maxY - minY);
      const sc = Math.min((width - 120) / spanX, (height - 120) / spanY);
      const ox = (width - spanX * sc) / 2, oy = (height - spanY * sc) / 2;
      scaleM = 1 / sc; // Em DXF urbanístico (metros), 1 unidade CAD = 1 metro
      for (const it of rawItems) {
        it.coordinates = it.coordinates.map(([x, y]) => [Math.round((ox + (x - minX) * sc) * 100) / 100, Math.round((oy + (y - minY) * sc) * 100) / 100]);
        it.scale = scaleM;
      }
    } else {
      errors.push('Nenhuma LWPOLYLINE fechada encontrada no DXF.');
    }

    const classified = classifyLotVsCommon(rawItems, false);
    clusterSpatialQuadras(classified, false);
    return { items: classified, errors, isGeo: false, width, height, scale_meters_per_unit: scaleM, strategy: `DXF CAD (${rawItems.length} polilinhas + ${texts.length} textos)` };
  }

  // Parser de PDF Vetorial: usa pdfjs-dist@4.10.38 quando disponível + fallback nativo para streams PDF vetoriais/texto
  function parsePdfRawVectorStreams(buf) {
    const raw = new TextDecoder('latin1').decode(new Uint8Array(buf));
    const streams = [...raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((m) => m[1]);
    const polys = [];
    const texts = [];
    const tableLines = [];

    for (const st of streams) {
      // Extrai retângulos "x y w h re" e caminhos fechados "x y m x y l ... h"
      for (const rm of st.matchAll(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+re\b/g)) {
        const x = parseFloat(rm[1]), y = parseFloat(rm[2]), w = parseFloat(rm[3]), h = parseFloat(rm[4]);
        if (Math.abs(w) > 12 && Math.abs(h) > 12) {
          polys.push([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]);
        }
      }
      // Extrai caminhos m/l fechados com h
      let curPath = [];
      for (const line of st.split(/\r?\n/)) {
        const lm = line.trim().match(/^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(m|l)$/);
        if (lm) {
          if (lm[3] === 'm') curPath = [[parseFloat(lm[1]), parseFloat(lm[2])]];
          else curPath.push([parseFloat(lm[1]), parseFloat(lm[2])]);
        } else if (/^h(\s|$)/.test(line.trim()) && curPath.length >= 3) {
          polys.push(sanitizeRing(curPath));
          curPath = [];
        }
      }

      // Extrai textos posicionados "BT ... a b c d tx ty Tm (texto) Tj ... ET" ou "tx ty Td (texto) Tj"
      let tx = 0, ty = 0;
      for (const blk of st.matchAll(/BT([\s\S]*?)ET/g)) {
        const body = blk[1];
        const tm = body.match(/-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Tm/);
        const td = body.match(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+Td/);
        if (tm) { tx = parseFloat(tm[1]); ty = parseFloat(tm[2]); }
        else if (td) { tx = parseFloat(td[1]); ty = parseFloat(td[2]); }
        for (const tj of body.matchAll(/\(([^()]*)\)\s*Tj/g)) {
          const str = tj[1].replace(/\\([()\\])/g, '$1').trim();
          if (str) {
            texts.push({ x: tx, y: ty, text: str });
            tableLines.push(str);
          }
        }
      }
    }
    return { polys, texts, tableLines };
  }

  async function parsePdfVectorAuto(arrayBuffer) {
    const errors = [];
    const raw = parsePdfRawVectorStreams(arrayBuffer);

    // Interpreta quadro de áreas/preços em páginas separadas (ex.: "Q01 L01 | 250,00 m² | R$ 180.000,00")
    const tableByKey = new Map();
    for (const line of raw.tableLines) {
      const parsed = parseQuadraLote(line);
      const area = parsePrintedArea(line);
      const price = parsePrintedPrice(line);
      if ((parsed.quadra || parsed.lote) && (area || price)) {
        const key = `${normToken(parsed.quadra)}::${normToken(parsed.lote)}`;
        tableByKey.set(key, { area, price, raw: line });
      }
    }

    if (!raw.polys.length && !raw.texts.length) {
      return {
        items: [],
        errors: ['PDF identificado como escaneado/imagem (sem camada vetorial/texto). A leitura automática de PDFs escaneados via API de Visão/OCR será executada na Fase 3.'],
        isGeo: false,
        isScannedPdf: true,
        strategy: 'pdf_scanned_detected'
      };
    }

    // Inverte eixo Y do PDF para coordenadas de tela e normaliza para canvas 1200x800
    const flipY = (pts) => pts.map(([x, y]) => [x, -y]);
    const flippedPolys = raw.polys.map(flipY);
    const flippedTexts = raw.texts.filter((t) => !isDimensionNoise(t.text)).map((t) => ({ x: t.x, y: -t.y, text: t.text }));

    const rawItems = flippedPolys.map((ring) => {
      const inside = flippedTexts.filter((t) => pointInPolygon(t.x, t.y, ring)).map((t) => t.text);
      const joined = inside.join(' ');
      const parsed = parseQuadraLote(joined);
      const key = `${normToken(parsed.quadra)}::${normToken(parsed.lote)}`;
      const tbl = tableByKey.get(key);
      return {
        id: uuid(),
        coordinates: ring,
        detected_quadra: parsed.quadra,
        detected_lote: parsed.lote,
        raw_label: joined,
        printed_area_m2: parsePrintedArea(joined) || tbl?.area || null,
        suggested_plan_price: parsePrintedPrice(joined) || tbl?.price || null
      };
    });

    // Normaliza canvas
    let width = 1200, height = 800;
    if (rawItems.length) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const it of rawItems) for (const [x, y] of it.coordinates) {
        if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      }
      const spanX = Math.max(1e-6, maxX - minX), spanY = Math.max(1e-6, maxY - minY);
      const sc = Math.min((width - 120) / spanX, (height - 120) / spanY);
      const ox = (width - spanX * sc) / 2, oy = (height - spanY * sc) / 2;
      for (const it of rawItems) {
        it.coordinates = it.coordinates.map(([x, y]) => [Math.round((ox + (x - minX) * sc) * 100) / 100, Math.round((oy + (y - minY) * sc) * 100) / 100]);
      }
    }

    const classified = classifyLotVsCommon(rawItems, false);
    clusterSpatialQuadras(classified, false);
    return { items: classified, errors, isGeo: false, width, height, strategy: `PDF Vetorial (${rawItems.length} caminhos + ${tableByKey.size} linhas de tabela)` };
  }

  // ---------------------------------------------------------------------------
  // 4. LEITOR DE PLANILHA DE VALORES (.XLSX / .XLS / .CSV)
  // ---------------------------------------------------------------------------
  function parseMoneyBr(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    const s = String(v || '').replace(/R\$/gi, '').trim();
    if (!s) return null;
    const cleaned = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s;
    const n = Number(cleaned.replace(/[^\d.-]/g, ''));
    return isFinite(n) && n > 0 ? n : null;
  }

  function parseSpreadsheetRows(rows) {
    const out = [];
    for (const r of rows || []) {
      const keys = Object.keys(r || {});
      const findVal = (rx) => {
        const k = keys.find((kk) => rx.test(kk.normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
        return k ? r[k] : '';
      };
      const qRaw = findVal(/^(quadra|qd|bloco|torre)/i);
      const lRaw = findVal(/^(lote|lt|unidade|unid|numero|apto)/i);
      const idRaw = findVal(/^(identificador|codigo|lote_completo|descricao)/i);
      let q = padDisplayNum(String(qRaw || '').replace(/^(quadra|qd\.?|bloco)\s*/i, '').trim());
      let l = padDisplayNum(String(lRaw || '').replace(/^(lote|lt\.?|unid\.?)\s*/i, '').trim());
      if ((!q || !l) && idRaw) {
        const p = parseQuadraLote(idRaw);
        if (!q) q = p.quadra;
        if (!l) l = p.lote;
      }
      if (!l) continue;
      out.push({
        quadra: q,
        lote: l,
        area_m2: parseMoneyBr(findVal(/(area|metragem|m2)/i)),
        price: parseMoneyBr(findVal(/^(valor$|valor_total|preco|tabela|valor_tabela)/i)),
        price_per_m2: parseMoneyBr(findVal(/(valor_m2|preco_m2|r\$\/m2|m2_valor)/i))
      });
    }
    return out;
  }

  async function parseSpreadsheetFile(file) {
    if (!file) return [];
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (ext === 'csv' || ext === 'txt') {
      const text = await file.text();
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length < 2) return [];
      const sep = lines[0].includes(';') ? ';' : ',';
      const headers = lines[0].split(sep).map((h) => h.replace(/^"|"$/g, '').trim());
      const rows = lines.slice(1).map((ln) => {
        const cols = ln.split(sep).map((c) => c.replace(/^"|"$/g, '').trim());
        const obj = {};
        headers.forEach((h, i) => { obj[h] = cols[i] ?? ''; });
        return obj;
      });
      return parseSpreadsheetRows(rows);
    }
    if (typeof window !== 'undefined' && window.XLSX) {
      const wb = window.XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = window.XLSX.utils.sheet_to_json(ws, { defval: '' });
      return parseSpreadsheetRows(rows);
    }
    throw new Error('Biblioteca XLSX indisponível para ler .xlsx; envie em .csv.');
  }

  // ---------------------------------------------------------------------------
  // 5. VÍNCULO COM CADASTRO + 2ª EVIDÊNCIA DE ÁREA + PRIORIDADE DE VALORES
  // ---------------------------------------------------------------------------
  function matchAndPriceProposal({ parsedItems, units = [], dev, commercialTerms = {}, spreadsheetRows = [], isGeo = false }) {
    const unitIndex = units.map((u) => ({
      u,
      qNorm: normToken(extractQuadraUnit(u)),
      lNorm: normToken(extractLoteUnit(u)),
      area: Number(u.area_total || u.area_built || 0) || null
    }));

    const sheetByQL = new Map();
    const sheetByL = new Map();
    for (const sr of spreadsheetRows || []) {
      const qN = normToken(sr.quadra), lN = normToken(sr.lote);
      if (qN && lN) sheetByQL.set(`${qN}::${lN}`, sr);
      if (lN) {
        if (!sheetByL.has(lN)) sheetByL.set(lN, []);
        sheetByL.get(lN).push(sr);
      }
    }

    const usedUnitIds = new Set();
    const seenQL = new Map();

    const finalItems = parsedItems.map((raw) => {
      const m = raw._metrics || calcGeomMetrics(raw.coordinates, isGeo, raw.scale || null);
      const item = {
        id: raw.id || uuid(),
        item_kind: raw.item_kind || 'lot',
        non_lot_category: raw.non_lot_category || null,
        detected_quadra: raw.detected_quadra || '',
        detected_lote: raw.detected_lote || '',
        raw_label: raw.raw_label || '',
        coordinates: raw.coordinates,
        centroid_x: Math.round(m.cx * 1e6) / 1e6,
        centroid_y: Math.round(m.cy * 1e6) / 1e6,
        estimated_area_m2: m.areaM2,
        printed_area_m2: raw.printed_area_m2 || null,
        area_divergence_pct: null,
        suggested_unit_id: null,
        create_draft_unit: false,
        resolved_price: null,
        price_source: 'sem_valor',
        price_source_detail: 'Sem valor definido',
        suggested_plan_price: raw.suggested_plan_price || null,
        price_confirmed: false,
        confidence_score: 0,
        confidence_level: 'sem_vinculo',
        confidence_reasons: [],
        review_status: 'pendente',
        edited_by_reviewer: false
      };

      if (item.item_kind !== 'lot') {
        item.confidence_score = 90;
        item.confidence_level = 'alta';
        item.confidence_reasons.push(`Classificado automaticamente como área não vendável (${item.non_lot_category || 'comum'})`);
        return item;
      }

      const qN = normToken(item.detected_quadra);
      const lN = normToken(item.detected_lote);
      const qlKey = qN && lN ? `${qN}::${lN}` : '';
      if (qlKey) seenQL.set(qlKey, (seenQL.get(qlKey) || 0) + 1);

      // Matching rigoroso: evita cruzar lotes com mesmo número em quadras diferentes!
      let matched = null;
      let matchMode = 'none';
      if (!raw._spatial_inferred && qN && lN) {
        matched = unitIndex.find((x) => !usedUnitIds.has(String(x.u.id)) && x.qNorm === qN && x.lNorm === lN);
        if (matched) matchMode = 'exact_ql';
      } else if (!raw._spatial_inferred && !qN && lN) {
        const cands = unitIndex.filter((x) => !usedUnitIds.has(String(x.u.id)) && x.lNorm === lN);
        if (cands.length === 1) {
          matched = cands[0];
          matchMode = 'unique_lote';
          item.detected_quadra = padDisplayNum(extractQuadraUnit(matched.u));
        } else if (cands.length > 1) {
          item.confidence_reasons.push(`Ambiguidade: Lote ${item.detected_lote} existe em ${cands.length} quadras diferentes`);
        }
      }

      // 2ª evidência: área estimada ou impressa comparada à unidade cadastrada
      const measuredArea = item.printed_area_m2 || item.estimated_area_m2;
      if (matched) {
        usedUnitIds.add(String(matched.u.id));
        item.suggested_unit_id = matched.u.id;
        let score = matchMode === 'exact_ql' ? 84 : 70;
        item.confidence_reasons.push(matchMode === 'exact_ql' ? 'Identificação exata de Quadra + Lote' : 'Lote único no empreendimento (sem quadra no rótulo)');

        if (measuredArea && matched.area) {
          const div = Math.round(((measuredArea - matched.area) / matched.area) * 1000) / 10;
          item.area_divergence_pct = div;
          if (Math.abs(div) <= 5) {
            score = Math.min(99, score + 14);
            item.confidence_reasons.push(`Área compatível (${measuredArea.toFixed(1)} m² vs ${matched.area.toFixed(1)} m²)`);
          } else if (Math.abs(div) <= 10) {
            score = Math.min(92, score + 4);
            item.confidence_reasons.push(`Pequena variação de área (${div > 0 ? '+' : ''}${div}%)`);
          } else {
            score = Math.max(40, score - 30);
            item.confidence_reasons.push(`⚠️ Divergência de área (${div > 0 ? '+' : ''}${div}%) — conferir na revisão`);
          }
        }
        item.confidence_score = score;
        item.confidence_level = score >= 85 ? 'alta' : (score >= 60 ? 'media' : 'baixa');
      } else {
        item.confidence_score = raw._spatial_inferred ? 45 : 30;
        item.confidence_level = 'sem_vinculo';
        item.confidence_reasons.push(
          raw._spatial_inferred
            ? 'Geometria detectada sem texto no arquivo (quadra/lote inferidos espacialmente — confirme o vínculo)'
            : 'Nenhuma unidade cadastrada correspondente encontrada (pode vincular ou criar em rascunho)'
        );
      }

      // -----------------------------------------------------------------------
      // RESOLUÇÃO DE VALOR EM ORDEM ESTRITA DE PRIORIDADE (1 -> 2 -> 3 -> 4 -> 5)
      // -----------------------------------------------------------------------
      const linkedUnit = matched?.u || null;
      const sheetRow = (qN && lN ? sheetByQL.get(`${qN}::${lN}`) : null) ||
        (!qN && lN && sheetByL.get(lN)?.length === 1 ? sheetByL.get(lN)[0] : null);

      // (1) Preço já cadastrado na unidade
      if (linkedUnit && Number(linkedUnit.base_price) > 0) {
        item.resolved_price = Number(linkedUnit.base_price);
        item.price_source = 'unidade_cadastrada';
        item.price_source_detail = 'Cadastro da unidade';
      } else {
        // (2) Tabela de preços e regras comerciais vigentes (reaproveita __CALCULAR_PRICING_ENGINE__)
        let tablePrice = null;
        let tableDetail = '';
        if (typeof window !== 'undefined' && window.__CALCULAR_PRICING_ENGINE__ && (commercialTerms.price_tables?.length || commercialTerms.commercial_rules?.length)) {
          const virtualUnit = linkedUnit || {
            id: item.id,
            development_id: dev?.id,
            category: 'lote',
            area_total: measuredArea || sheetRow?.area_m2 || 0,
            base_price: 0,
            pricing_model: 'price_table'
          };
          const pr = window.__CALCULAR_PRICING_ENGINE__.buildUnitPaymentConditions({
            unit: virtualUnit,
            dev,
            priceTables: commercialTerms.price_tables || [],
            commercialRules: commercialTerms.commercial_rules || [],
            rateProfiles: commercialTerms.rate_profiles || []
          });
          if (pr.has_conditions && pr.final_price > 0) {
            tablePrice = pr.final_price;
            tableDetail = pr.table_name || pr.rule_name || 'Tabela / Regra comercial';
          }
        }

        if (tablePrice && tablePrice > 0) {
          item.resolved_price = tablePrice;
          item.price_source = 'tabela_regras';
          item.price_source_detail = tableDetail;
        } else if (sheetRow && (sheetRow.price > 0 || (sheetRow.price_per_m2 > 0 && (sheetRow.area_m2 || measuredArea)))) {
          // (3) Planilha Excel/CSV enviada junto com o mapa
          item.resolved_price = sheetRow.price > 0
            ? sheetRow.price
            : Math.round(sheetRow.price_per_m2 * (sheetRow.area_m2 || measuredArea) * 100) / 100;
          item.price_source = 'planilha';
          item.price_source_detail = 'Planilha enviada';
          if (!item.printed_area_m2 && sheetRow.area_m2) item.printed_area_m2 = sheetRow.area_m2;
        } else if (item.suggested_plan_price && item.suggested_plan_price > 0) {
          // (4) Quadro da planta: NUNCA aplicado automaticamente! Fica como sugestão a confirmar
          item.resolved_price = null;
          item.price_source = 'quadro_planta_sugestao';
          item.price_source_detail = 'Sugestão lida da planta (aguarda confirmação)';
          item.price_confirmed = false;
        } else {
          // (5) Sem valor em nenhuma fonte
          item.resolved_price = null;
          item.price_source = 'sem_valor';
          item.price_source_detail = 'Sem valor definido';
        }
      }

      return item;
    });

    // Sinaliza duplicidade de (quadra, lote) detectada na própria planta
    const duplicateKeys = [...seenQL.entries()].filter(([, cnt]) => cnt > 1).map(([k]) => k);
    for (const it of finalItems) {
      if (it.item_kind !== 'lot') continue;
      const k = `${normToken(it.detected_quadra)}::${normToken(it.detected_lote)}`;
      if (duplicateKeys.includes(k)) {
        it.confidence_score = Math.min(it.confidence_score, 45);
        it.confidence_level = 'baixa';
        it.confidence_reasons.push(`⚠️ Identificador duplicado na planta (Q${it.detected_quadra}·L${it.detected_lote})`);
      }
    }

    const linkedIds = new Set(finalItems.filter((x) => x.item_kind === 'lot' && x.suggested_unit_id).map((x) => String(x.suggested_unit_id)));
    const unitsWithoutPolygon = units.filter((u) => !linkedIds.has(String(u.id)));

    return {
      items: finalItems,
      duplicates: duplicateKeys,
      units_without_polygon: unitsWithoutPolygon
    };
  }

  function computeImportSummary(items, units) {
    const lots = (items || []).filter((x) => x.item_kind === 'lot' && x.review_status !== 'excluido');
    const nonLots = (items || []).filter((x) => x.item_kind === 'non_lot_common' || x.review_status === 'excluido');
    const linked = lots.filter((x) => Boolean(x.suggested_unit_id));
    const unlinked = lots.filter((x) => !x.suggested_unit_id);
    const createDrafts = unlinked.filter((x) => x.create_draft_unit);
    const withPrice = lots.filter((x) => Number(x.resolved_price) > 0);
    const pendingPriceSuggestions = lots.filter((x) => x.suggested_plan_price > 0 && !x.price_confirmed && !x.resolved_price);
    const areaDivergent = lots.filter((x) => x.area_divergence_pct != null && Math.abs(x.area_divergence_pct) > 10);
    const highConf = lots.filter((x) => x.confidence_level === 'alta');
    const attention = lots.filter((x) => x.confidence_level !== 'alta');
    const approved = lots.filter((x) => x.review_status === 'aprovado' || x.review_status === 'editado');
    const confirmedNoEdit = lots.filter((x) => x.review_status === 'aprovado' && !x.edited_by_reviewer);

    const linkedIds = new Set(linked.map((x) => String(x.suggested_unit_id)));
    const unitsWithoutPoly = (units || []).filter((u) => !linkedIds.has(String(u.id)));

    const areaSum = lots.reduce((s, x) => s + (Number(x.printed_area_m2 || x.estimated_area_m2 || 0)), 0);
    const vgvTotal = lots.reduce((s, x) => s + (Number(x.resolved_price) || 0), 0);

    return {
      total_lots: lots.length,
      total_non_lots: nonLots.length,
      linked_count: linked.length,
      unlinked_count: unlinked.length,
      draft_units_to_create: createDrafts.length,
      with_price_count: withPrice.length,
      without_price_count: lots.length - withPrice.length,
      pending_plan_price_suggestions: pendingPriceSuggestions.length,
      area_divergent_count: areaDivergent.length,
      high_confidence_count: highConf.length,
      attention_count: attention.length,
      approved_count: approved.length,
      confirmed_without_edit_pct: lots.length ? Math.round((confirmedNoEdit.length / lots.length) * 1000) / 10 : 0,
      units_without_polygon_count: unitsWithoutPoly.length,
      units_without_polygon: unitsWithoutPoly,
      area_sum_m2: Math.round(areaSum * 100) / 100,
      vgv_total: Math.round(vgvTotal * 100) / 100
    };
  }

  // ---------------------------------------------------------------------------
  // 6. PIPELINE COMPLETO DE ANÁLISE (COM PROGRESSO POR ETAPA)
  // ---------------------------------------------------------------------------
  async function analyzeMapImport({ file, spreadsheetFile = null, dev, org = null, units = [], commercialTerms = {}, referenceLotAreaM2 = null, scaleMetersPerUnit = null, calibrationParams = {}, roiRect = null, onProgress = () => {} }) {
    const t0 = performance.now();
    onProgress(10, 'Validando segurança e tipo real do arquivo...');
    const val = await validateUntrustedFile(file);
    if (!val.ok) {
      return { ok: false, error: val.error, format: val.format };
    }

    onProgress(28, 'Lendo planilha complementar de valores (quando enviada)...');
    const spreadsheetRows = spreadsheetFile ? await parseSpreadsheetFile(spreadsheetFile) : [];

    onProgress(48, 'Extraindo polígonos, quadras, lotes e áreas...');
    let parsed;
    if (val.format === 'kml') {
      parsed = parseKmlAuto(new TextDecoder('utf-8').decode(val.bytes));
    } else if (val.format === 'kmz') {
      parsed = await parseKmzAuto(val.buf);
    } else if (val.format === 'geojson') {
      parsed = parseGeoJsonAuto(new TextDecoder('utf-8').decode(val.bytes));
    } else if (val.format === 'shapefile') {
      parsed = await parseShapefileZipAuto(val.buf);
    } else if (val.format === 'svg') {
      parsed = parseSvgAuto(new TextDecoder('utf-8').decode(val.bytes));
    } else if (val.format === 'dxf') {
      parsed = parseDxfAuto(new TextDecoder('latin1').decode(val.bytes));
    } else if (val.format === 'pdf') {
      parsed = await parsePdfVectorAuto(val.buf);
      if (parsed.isScannedPdf) {
        return {
          ok: false,
          isScannedPdf: true,
          format: 'pdf_scanned',
          error: 'PDF escaneado detectado (sem camada vetorial/texto). Exporte a página em imagem PNG/JPG de alta resolução ou envie pela Edge Function map-import-raster-api com OCR do servidor habilitado.'
        };
      }
    } else if (val.format === 'image') {
      if (typeof window !== 'undefined' && window.__CALCULAR_MAP_RASTER__) {
        const rOut = await window.__CALCULAR_MAP_RASTER__.analyzeRasterPlan({
          file,
          dev,
          org,
          referenceLotAreaM2,
          scaleMetersPerUnit,
          calibrationParams,
          roiRect,
          onProgress
        });
        parsed = {
          items: rOut.items || [],
          errors: [],
          notices: rOut.notices || [],
          isGeo: false,
          width: rOut.width || 1200,
          height: rOut.height || 800,
          scale_meters_per_unit: rOut.scaleMetersPerUnit || null,
          base_image_url: rOut.baseImageUrl || null,
          orientation_deg: rOut.orientationDeg || 0,
          quadra_badges_count: (rOut.quadraBadges || []).length,
          ocr_provider: rOut.ocrProvider || 'unconfigured',
          ocr_words_count: rOut.ocrWordsCount || 0,
          strategy: rOut.strategy
        };
      } else {
        return { ok: false, isRasterImage: true, format: 'image', error: 'Motor de segmentação raster não carregado.' };
      }
    }

    onProgress(84, 'Cruzando lotes detectados com o cadastro e calculando valores...');
    const matched = matchAndPriceProposal({
      parsedItems: parsed.items || [],
      units,
      dev,
      commercialTerms,
      spreadsheetRows,
      isGeo: Boolean(parsed.isGeo)
    });

    onProgress(95, 'Consolidando resumo e indicadores de confiança...');
    const summary = computeImportSummary(matched.items, units);
    const processingMs = Math.round(performance.now() - t0);
    onProgress(100, 'Proposta pronta para revisão.');

    return {
      ok: true,
      import_id: uuid(),
      source_format: val.format === 'pdf' ? 'pdf_vector' : val.format,
      source_filename: file.name,
      source_size_bytes: file.size,
      source_file_blob: val.format === 'image' ? file : null,
      spreadsheet_filename: spreadsheetFile?.name || null,
      strategy_used: parsed.strategy,
      map_mode: parsed.isGeo ? 'georeferenced' : 'vector_plan',
      canvas_width: parsed.width || 1200,
      canvas_height: parsed.height || 800,
      scale_meters_per_unit: parsed.scale_meters_per_unit || null,
      base_image_url: parsed.base_image_url || null,
      orientation_deg: parsed.orientation_deg || 0,
      quadra_badges_count: parsed.quadra_badges_count || 0,
      ocr_provider: parsed.ocr_provider || null,
      ocr_words_count: parsed.ocr_words_count || 0,
      notices: parsed.notices || [],
      errors: parsed.errors || [],
      items: matched.items,
      duplicates: matched.duplicates,
      summary,
      processing_ms: processingMs
    };
  }

  // Compara proposta de reimportação com a versão atualmente publicada (mostra somente diferenças)
  function computeDiffAgainstPublished(items, publishedMap) {
    if (!publishedMap || !Array.isArray(publishedMap.polygons) || !publishedMap.polygons.length) {
      return { has_published: false, published_version: null, added: [], removed: [], geometry_changed: [], unchanged: [] };
    }
    const pubByUnit = new Map();
    for (const p of publishedMap.polygons) {
      if (p.unit_id) pubByUnit.set(String(p.unit_id), p);
    }

    const added = [];
    const geometryChanged = [];
    const unchanged = [];
    const seenPubUnits = new Set();

    const lots = (items || []).filter((x) => x.item_kind === 'lot' && x.review_status !== 'excluido');
    for (const it of lots) {
      const uid = it.suggested_unit_id ? String(it.suggested_unit_id) : null;
      if (!uid || !pubByUnit.has(uid)) {
        it._diff_status = 'added';
        added.push(it.id);
        continue;
      }
      seenPubUnits.add(uid);
      const prev = pubByUnit.get(uid);
      const prevArea = Number(prev.calculated_area_m2 || 0);
      const curArea = Number(it.estimated_area_m2 || 0);
      const areaDeltaPct = prevArea > 0 && curArea > 0 ? Math.abs((curArea - prevArea) / prevArea) * 100 : 0;
      const prevPts = prev.coordinates || [];
      const curPts = it.coordinates || [];
      const vertChanged = prevPts.length !== curPts.length;
      const dx = Math.abs((Number(prev.centroid_x) || 0) - (Number(it.centroid_x) || 0));
      const dy = Math.abs((Number(prev.centroid_y) || 0) - (Number(it.centroid_y) || 0));
      const isGeo = publishedMap.map_mode === 'georeferenced';
      const moved = isGeo ? (dx > 0.00002 || dy > 0.00002) : (dx > 6 || dy > 6);

      if (areaDeltaPct > 3 || vertChanged || moved) {
        it._diff_status = 'geometry_changed';
        geometryChanged.push(it.id);
      } else {
        it._diff_status = 'unchanged';
        unchanged.push(it.id);
      }
    }

    const removed = [];
    for (const [uid, p] of pubByUnit.entries()) {
      if (!seenPubUnits.has(uid)) {
        removed.push({ unit_id: uid, source_identifier: p.source_identifier || uid });
      }
    }

    return {
      has_published: true,
      published_version: publishedMap.version_number || 1,
      added,
      removed,
      geometry_changed: geometryChanged,
      unchanged
    };
  }

  window.__CALCULAR_MAP_AUTO_IMPORT__ = {
    analyzeMapImport,
    validateUntrustedFile,
    parseKmlAuto,
    parseKmzAuto,
    parseGeoJsonAuto,
    parseShapefileZipAuto,
    parseSvgAuto,
    parseDxfAuto,
    parsePdfVectorAuto,
    parseSpreadsheetFile,
    parseSpreadsheetRows,
    matchAndPriceProposal,
    computeImportSummary,
    computeDiffAgainstPublished,
    parseQuadraLote,
    pointInPolygon
  };
})();
