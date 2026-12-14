/* ============================================================================
 * CalcuLar — Fase 2: Editor Administrativo de Mapas do Empreendimento
 *   - Upload de planta-base (PNG, JPG, WEBP, SVG, PDF) com escala, rotação e opacidade
 *   - Importação em lote de GeoJSON, KML, KMZ, SVG com IDs e DXF (com prévia e relatório de erros)
 *   - Editor vetorial de polígonos (criar, mover vértices, inserir/remover vértice, duplicar, excluir)
 *   - Vínculo automático e manual com unidades + conferência bilateral (polígono sem lote / lote sem polígono)
 *   - Alerta informativo de divergência de área (nunca altera units.area_total)
 *   - Versionamento (v1, v2...) sem sobrescrever anteriores, rollback, pré-visualização pública e publicar/ocultar
 * ============================================================================ */
(function () {
  'use strict';

  const LOCAL_MAPS_KEY = 'calcular_dev_maps_v1';
  const IDB_NAME = 'calcular_dev_maps_assets_v1';
  const MAX_BASE_BYTES = 50 * 1024 * 1024; // 50 MB
  const AREA_DIVERGENCE_THRESHOLD = 10; // % de divergência para aviso informativo

  function uuid() {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'map-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------------------------------------------------------------------------
  // ARMAZENAMENTO LOCAL (localStorage + IndexedDB para imagens-base)
  // ---------------------------------------------------------------------------
  function readAllLocalMaps() {
    try {
      const raw = localStorage.getItem(LOCAL_MAPS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function writeAllLocalMaps(list) {
    try {
      localStorage.setItem(LOCAL_MAPS_KEY, JSON.stringify(list));
    } catch (e) {
      throw new Error('Espaço local insuficiente para salvar o mapa: ' + e.message);
    }
  }

  function getDevMapVersions(devId, orgId) {
    return readAllLocalMaps()
      .filter((m) => String(m.development_id) === String(devId) && (!orgId || !m.organization_id || String(m.organization_id) === String(orgId)))
      .sort((a, b) => (b.version_number || 0) - (a.version_number || 0));
  }

  function getPublishedDevMap(devId) {
    const versions = getDevMapVersions(devId, null);
    return versions.find((v) => v.is_published) || null;
  }

  function hasAnyDevMapConfig(devId) {
    return getDevMapVersions(devId, null).length > 0;
  }

  function openAssetDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveAssetBlob(key, blob) {
    const db = await openAssetDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('assets', 'readwrite');
      tx.objectStore('assets').put(blob, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function loadAssetBlobUrl(key) {
    if (!key) return null;
    try {
      const db = await openAssetDb();
      const blob = await new Promise((resolve) => {
        const tx = db.transaction('assets', 'readonly');
        const req = tx.objectStore('assets').get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
      return blob ? URL.createObjectURL(blob) : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // GEOMETRIA: CENTRÓIDE, BBOX, ÁREA (SHOELACE + GEODÉSICA WGS84)
  // ---------------------------------------------------------------------------
  function computeMetrics(coords, mapMode, scaleMetersPerUnit) {
    if (!Array.isArray(coords) || coords.length < 3) {
      return { cx: 0, cy: 0, bbox: [0, 0, 0, 0], areaM2: null };
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let sumX = 0, sumY = 0, shoelace = 0;
    const n = coords.length;
    for (let i = 0; i < n; i++) {
      const [x1, y1] = coords[i];
      const [x2, y2] = coords[(i + 1) % n];
      if (x1 < minX) minX = x1;
      if (y1 < minY) minY = y1;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
      sumX += x1;
      sumY += y1;
      shoelace += (x1 * y2 - x2 * y1);
    }
    const cx = sumX / n;
    const cy = sumY / n;

    let areaM2 = null;
    if (mapMode === 'georeferenced') {
      // Área geodésica aproximada (projeção equiretangular local ao redor do centróide — ótima precisão para lotes urbanos)
      const R = 6378137;
      const lat0 = (cy * Math.PI) / 180;
      const mPerDegLat = (Math.PI / 180) * R;
      const mPerDegLng = mPerDegLat * Math.cos(lat0);
      let geoSum = 0;
      for (let i = 0; i < n; i++) {
        const x1 = (coords[i][0] - cx) * mPerDegLng;
        const y1 = (coords[i][1] - cy) * mPerDegLat;
        const x2 = (coords[(i + 1) % n][0] - cx) * mPerDegLng;
        const y2 = (coords[(i + 1) % n][1] - cy) * mPerDegLat;
        geoSum += (x1 * y2 - x2 * y1);
      }
      areaM2 = Math.round((Math.abs(geoSum) / 2) * 100) / 100;
    } else if (scaleMetersPerUnit && Number(scaleMetersPerUnit) > 0) {
      const s = Number(scaleMetersPerUnit);
      areaM2 = Math.round((Math.abs(shoelace) / 2) * s * s * 100) / 100;
    }

    return {
      cx: Math.round(cx * 1e6) / 1e6,
      cy: Math.round(cy * 1e6) / 1e6,
      bbox: [minX, minY, maxX, maxY],
      areaM2
    };
  }

  function calcAreaDivergencePct(calcAreaM2, unit) {
    if (!calcAreaM2 || !unit) return null;
    const ref = Number(unit.area_total || unit.area_built || 0);
    if (!ref || ref <= 0) return null;
    return Math.round(((calcAreaM2 - ref) / ref) * 1000) / 10;
  }

  // ---------------------------------------------------------------------------
  // NORMALIZAÇÃO E VÍNCULO AUTOMÁTICO POLÍGONO <-> UNIDADE
  // ---------------------------------------------------------------------------
  function extractQuadraUnit(u) {
    if (u.quadra && String(u.quadra).trim()) return String(u.quadra).trim();
    return String(u.block || '').replace(/^(quadra|qd\.?|bloco|bl\.?|torre)\s*/i, '').trim();
  }

  function extractLoteUnit(u) {
    if (u.lote && String(u.lote).trim()) return String(u.lote).trim();
    return String(u.unit_number || '').replace(/^(lote|lt\.?|apto\.?|apartamento|casa|unidade|unid\.?|sala)\s*/i, '').trim();
  }

  function normToken(s) {
    return String(s || '').toUpperCase().replace(/^0+(?=\d)/, '').replace(/[^A-Z0-9]/g, '');
  }

  function parseQuadraLoteFromIdentifier(rawId) {
    const s = String(rawId || '').trim().toUpperCase();
    if (!s) return { q: '', l: '' };
    // Ex.: "Q1-L05", "QUADRA B LOTE 14", "QD A · LT 02", "B-14", "B/14", "B_14"
    let m = s.match(/(?:QUADRA|QD\.?|BLOCO|BL\.?|TORRE|Q)\s*([A-Z0-9]+)\s*[\s\-_./·:;]*\s*(?:LOTE|LT\.?|APTO\.?|UNID\.?|L)\s*([A-Z0-9]+)/i);
    if (m) return { q: normToken(m[1]), l: normToken(m[2]) };
    m = s.match(/^([A-Z0-9]+)\s*[-_./·:]\s*([0-9]+[A-Z]?)$/);
    if (m) return { q: normToken(m[1]), l: normToken(m[2]) };
    m = s.match(/(?:LOTE|LT\.?|L)\s*([0-9]+[A-Z]?)/i);
    if (m) return { q: '', l: normToken(m[1]) };
    return { q: '', l: normToken(s) };
  }

  function autoLinkPolygonsToUnits(polygons, units) {
    const usedUnitIds = new Set(polygons.map((p) => p.unit_id).filter(Boolean).map(String));
    const unitIndex = units.map((u) => ({
      u,
      q: normToken(extractQuadraUnit(u)),
      l: normToken(extractLoteUnit(u)),
      full: normToken(`${extractQuadraUnit(u)}-${extractLoteUnit(u)}`)
    }));

    let linkedNow = 0;
    for (const p of polygons) {
      if (p.unit_id) continue;
      const ident = p.source_identifier || p.label_override || '';
      if (!ident) continue;
      const parsed = parseQuadraLoteFromIdentifier(ident);
      const rawNorm = normToken(ident);

      let match = null;
      if (parsed.q && parsed.l) {
        match = unitIndex.find((x) => !usedUnitIds.has(String(x.u.id)) && x.q === parsed.q && x.l === parsed.l);
      }
      if (!match && rawNorm) {
        match = unitIndex.find((x) => !usedUnitIds.has(String(x.u.id)) && x.full === rawNorm);
      }
      if (!match && !parsed.q && parsed.l) {
        const candidates = unitIndex.filter((x) => !usedUnitIds.has(String(x.u.id)) && x.l === parsed.l);
        if (candidates.length === 1) match = candidates[0];
      }

      if (match) {
        p.unit_id = match.u.id;
        usedUnitIds.add(String(match.u.id));
        linkedNow++;
      }
    }
    return linkedNow;
  }

  // ---------------------------------------------------------------------------
  // PARSERS DE IMPORTAÇÃO EM LOTE: GEOJSON, KML, KMZ, SVG, DXF
  // ---------------------------------------------------------------------------
  function parseGeoJsonText(text) {
    const errors = [];
    const polygons = [];
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { polygons: [], errors: ['JSON inválido: ' + e.message], isGeo: true };
    }
    const features = data.type === 'FeatureCollection'
      ? (data.features || [])
      : (data.type === 'Feature' ? [data] : [{ type: 'Feature', properties: {}, geometry: data }]);

    features.forEach((f, idx) => {
      const g = f?.geometry;
      const props = f?.properties || {};
      const ident = props.identifier || props.code || props.name || props.nome ||
        (props.quadra && props.lote ? `Q${props.quadra}-L${props.lote}` : '') ||
        props.lote || props.unit || f.id || `Polígono ${idx + 1}`;
      if (!g || !g.type) {
        errors.push(`Feature #${idx + 1} (${ident}): sem geometria válida.`);
        return;
      }
      if (g.type === 'Polygon' && Array.isArray(g.coordinates?.[0])) {
        const ring = sanitizeRing(g.coordinates[0]);
        if (ring.length < 3) {
          errors.push(`Feature #${idx + 1} (${ident}): menos de 3 vértices.`);
          return;
        }
        polygons.push({ id: uuid(), source_identifier: String(ident), coordinates: ring, unit_id: null });
      } else if (g.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
        g.coordinates.forEach((polyCoords, pi) => {
          const ring = sanitizeRing(polyCoords?.[0] || []);
          if (ring.length >= 3) {
            polygons.push({ id: uuid(), source_identifier: pi === 0 ? String(ident) : `${ident}-${pi + 1}`, coordinates: ring, unit_id: null });
          }
        });
      } else {
        errors.push(`Feature #${idx + 1} (${ident}): tipo "${g.type}" ignorado (apenas Polygon/MultiPolygon).`);
      }
    });

    const isGeo = detectIsWgs84(polygons);
    return { polygons, errors, isGeo };
  }

  function parseKmlText(xmlText) {
    const errors = [];
    const polygons = [];
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      return { polygons: [], errors: ['XML/KML malformado.'], isGeo: true };
    }
    const placemarks = [...doc.getElementsByTagName('Placemark')];
    placemarks.forEach((pm, idx) => {
      const nameEl = pm.getElementsByTagName('name')[0];
      const ident = nameEl?.textContent?.trim() || `Placemark ${idx + 1}`;
      const coordEls = [...pm.getElementsByTagName('coordinates')];
      if (!coordEls.length) {
        errors.push(`${ident}: sem coordenadas de polígono.`);
        return;
      }
      // Pega apenas coordenadas pertencentes a Polygon
      const polyEls = [...pm.getElementsByTagName('Polygon')];
      if (!polyEls.length) {
        errors.push(`${ident}: geometria não é Polygon (ponto/linha ignorado).`);
        return;
      }
      polyEls.forEach((polyEl, pi) => {
        const outer = polyEl.getElementsByTagName('outerBoundaryIs')[0] || polyEl;
        const cEl = outer.getElementsByTagName('coordinates')[0];
        if (!cEl) return;
        const pts = cEl.textContent.trim().split(/\s+/).map((tok) => {
          const parts = tok.split(',').map(Number);
          return (parts.length >= 2 && isFinite(parts[0]) && isFinite(parts[1])) ? [parts[0], parts[1]] : null;
        }).filter(Boolean);
        const ring = sanitizeRing(pts);
        if (ring.length < 3) {
          errors.push(`${ident}: menos de 3 vértices válidos.`);
        } else {
          polygons.push({ id: uuid(), source_identifier: pi === 0 ? ident : `${ident}-${pi + 1}`, coordinates: ring, unit_id: null });
        }
      });
    });
    return { polygons, errors, isGeo: detectIsWgs84(polygons) };
  }

  async function extractKmlFromKmz(arrayBuffer) {
    // Leitor ZIP mínimo (suporta método 0 Stored e método 8 Deflate via DecompressionStream)
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    let offset = 0;
    while (offset + 30 < bytes.length) {
      const sig = view.getUint32(offset, true);
      if (sig !== 0x04034b50) break;
      const method = view.getUint16(offset + 8, true);
      const compSize = view.getUint32(offset + 18, true);
      const nameLen = view.getUint16(offset + 26, true);
      const extraLen = view.getUint16(offset + 28, true);
      const name = new TextDecoder().decode(bytes.slice(offset + 30, offset + 30 + nameLen));
      const dataStart = offset + 30 + nameLen + extraLen;
      const compData = bytes.slice(dataStart, dataStart + compSize);
      offset = dataStart + compSize;

      if (/\.kml$/i.test(name)) {
        if (method === 0) {
          return new TextDecoder('utf-8').decode(compData);
        }
        if (method === 8 && typeof DecompressionStream !== 'undefined') {
          const ds = new DecompressionStream('deflate-raw');
          const writer = ds.writable.getWriter();
          writer.write(compData);
          writer.close();
          const out = await new Response(ds.readable).text();
          return out;
        }
        throw new Error('Método de compressão KMZ não suportado neste navegador; extraia o .kml e importe diretamente.');
      }
    }
    throw new Error('Nenhum arquivo .kml encontrado dentro do .kmz.');
  }

  function parseSvgText(svgText) {
    const errors = [];
    const polygons = [];
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const svgEl = doc.querySelector('svg');
    if (!svgEl || doc.querySelector('parsererror')) {
      return { polygons: [], errors: ['SVG inválido ou malformado.'], isGeo: false, width: 1200, height: 800 };
    }
    let vbW = 1200, vbH = 800;
    const vb = (svgEl.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      vbW = vb[2];
      vbH = vb[3];
    } else {
      const wAttr = parseFloat(svgEl.getAttribute('width') || '0');
      const hAttr = parseFloat(svgEl.getAttribute('height') || '0');
      if (wAttr > 0 && hAttr > 0) { vbW = wAttr; vbH = hAttr; }
    }

    const shapes = [...svgEl.querySelectorAll('polygon, rect, polyline, path')];
    shapes.forEach((el, idx) => {
      const tag = el.tagName.toLowerCase();
      const ident = el.getAttribute('data-unit') ||
        (el.getAttribute('data-quadra') && el.getAttribute('data-lote') ? `Q${el.getAttribute('data-quadra')}-L${el.getAttribute('data-lote')}` : '') ||
        el.getAttribute('data-lote') || el.getAttribute('id') || el.getAttribute('inkscape:label') || '';
      // Ignora retângulos gigantes de fundo (cobrindo >85% do SVG sem identificador de lote)
      let pts = [];
      if (tag === 'polygon' || tag === 'polyline') {
        const nums = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number).filter(isFinite);
        for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
      } else if (tag === 'rect') {
        const x = parseFloat(el.getAttribute('x') || '0');
        const y = parseFloat(el.getAttribute('y') || '0');
        const w = parseFloat(el.getAttribute('width') || '0');
        const h = parseFloat(el.getAttribute('height') || '0');
        if (w <= 0 || h <= 0) return;
        if (!ident && w * h > vbW * vbH * 0.65) return;
        pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
      } else if (tag === 'path') {
        pts = parseSimpleSvgPath(el.getAttribute('d') || '');
      }
      const ring = sanitizeRing(pts);
      if (ring.length >= 3) {
        polygons.push({ id: uuid(), source_identifier: ident || `SVG-${idx + 1}`, coordinates: ring, unit_id: null });
      } else if (ident) {
        errors.push(`Elemento SVG "${ident}": geometria não fechada ou com menos de 3 vértices.`);
      }
    });

    return { polygons, errors, isGeo: false, width: vbW, height: vbH };
  }

  function parseSimpleSvgPath(d) {
    const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
    const pts = [];
    let i = 0, cmd = '', cx = 0, cy = 0;
    while (i < tokens.length) {
      if (/^[a-zA-Z]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z' || cmd === 'z') break;
        continue;
      }
      if (cmd === 'M' || cmd === 'L') {
        cx = parseFloat(tokens[i++]); cy = parseFloat(tokens[i++]);
        if (isFinite(cx) && isFinite(cy)) pts.push([cx, cy]);
        if (cmd === 'M') cmd = 'L';
      } else if (cmd === 'm' || cmd === 'l') {
        cx += parseFloat(tokens[i++]); cy += parseFloat(tokens[i++]);
        if (isFinite(cx) && isFinite(cy)) pts.push([cx, cy]);
        if (cmd === 'm') cmd = 'l';
      } else if (cmd === 'H') {
        cx = parseFloat(tokens[i++]); pts.push([cx, cy]);
      } else if (cmd === 'h') {
        cx += parseFloat(tokens[i++]); pts.push([cx, cy]);
      } else if (cmd === 'V') {
        cy = parseFloat(tokens[i++]); pts.push([cx, cy]);
      } else if (cmd === 'v') {
        cy += parseFloat(tokens[i++]); pts.push([cx, cy]);
      } else {
        i++;
      }
    }
    return pts;
  }

  function parseDxfText(dxfText) {
    const lines = dxfText.split(/\r?\n/).map((l) => l.trim());
    const errors = [];
    const polygons = [];
    const texts = [];
    let i = 0;
    while (i + 1 < lines.length) {
      const code = lines[i];
      const val = lines[i + 1];
      if (code === '0' && val === 'LWPOLYLINE') {
        i += 2;
        const pts = [];
        let curX = null;
        let layer = '';
        while (i + 1 < lines.length && lines[i] !== '0') {
          const c = lines[i];
          const v = lines[i + 1];
          if (c === '8') layer = v;
          else if (c === '10') curX = parseFloat(v);
          else if (c === '20' && curX !== null) {
            const y = parseFloat(v);
            if (isFinite(curX) && isFinite(y)) pts.push([curX, -y]); // inverte Y do CAD para coordenadas de tela
            curX = null;
          }
          i += 2;
        }
        const ring = sanitizeRing(pts);
        if (ring.length >= 3) {
          polygons.push({ id: uuid(), source_identifier: layer ? `${layer}-${polygons.length + 1}` : `DXF-${polygons.length + 1}`, coordinates: ring, unit_id: null });
        }
        continue;
      }
      if (code === '0' && (val === 'TEXT' || val === 'MTEXT')) {
        i += 2;
        let tx = null, ty = null, txt = '';
        while (i + 1 < lines.length && lines[i] !== '0') {
          const c = lines[i], v = lines[i + 1];
          if (c === '10') tx = parseFloat(v);
          else if (c === '20') ty = -parseFloat(v);
          else if (c === '1') txt = v.replace(/\\P/g, ' ').replace(/\{[^}]*\}/g, '').trim();
          i += 2;
        }
        if (tx !== null && ty !== null && txt) texts.push({ x: tx, y: ty, text: txt });
        continue;
      }
      i += 2;
    }

    // Associa textos CAD mais próximos do centróide de cada polígono
    if (texts.length && polygons.length) {
      for (const p of polygons) {
        const m = computeMetrics(p.coordinates, 'vector_plan', null);
        let best = null, bestDist = Infinity;
        for (const t of texts) {
          const d = Math.hypot(t.x - m.cx, t.y - m.cy);
          if (d < bestDist) { bestDist = d; best = t; }
        }
        const span = Math.max(m.bbox[2] - m.bbox[0], m.bbox[3] - m.bbox[1]);
        if (best && bestDist <= span * 0.9) p.source_identifier = best.text;
      }
    }

    if (!polygons.length) {
      errors.push('Nenhuma LWPOLYLINE fechada encontrada no DXF. Converta os lotes em polilinhas fechadas antes de exportar.');
    }
    return { polygons, errors, isGeo: false };
  }

  function sanitizeRing(pts) {
    const clean = (pts || []).filter((p) => Array.isArray(p) && p.length >= 2 && isFinite(p[0]) && isFinite(p[1])).map((p) => [Number(p[0]), Number(p[1])]);
    if (clean.length > 3) {
      const f = clean[0], l = clean[clean.length - 1];
      if (Math.abs(f[0] - l[0]) < 1e-9 && Math.abs(f[1] - l[1]) < 1e-9) clean.pop();
    }
    return clean;
  }

  function detectIsWgs84(polygons) {
    if (!polygons.length) return false;
    let total = 0, wgs = 0;
    for (const p of polygons.slice(0, 20)) {
      for (const [x, y] of p.coordinates) {
        total++;
        if (x >= -180 && x <= 180 && y >= -90 && y <= 90 && (Math.abs(x) < 180 && Math.abs(y) < 90)) {
          // Coordenadas típicas de lat/lng têm decimais ou valores negativos no Brasil (-75..-30, -35..6)
          if (x < 0 || y < 0 || (Math.abs(x) <= 90 && Math.abs(y) <= 90 && (x % 1 !== 0 || y % 1 !== 0))) wgs++;
        }
      }
    }
    return total > 0 && (wgs / total) > 0.7;
  }

  function normalizePolygonsToCanvas(polygons, targetW = 1200, targetH = 800, pad = 60) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of polygons) {
      for (const [x, y] of p.coordinates) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    const spanX = Math.max(1e-6, maxX - minX);
    const spanY = Math.max(1e-6, maxY - minY);
    const scale = Math.min((targetW - pad * 2) / spanX, (targetH - pad * 2) / spanY);
    const offX = (targetW - spanX * scale) / 2;
    const offY = (targetH - spanY * scale) / 2;

    return {
      polygons: polygons.map((p) => ({
        ...p,
        coordinates: p.coordinates.map(([x, y]) => [
          Math.round((offX + (x - minX) * scale) * 100) / 100,
          Math.round((offY + (y - minY) * scale) * 100) / 100
        ])
      })),
      scaleFactor: scale
    };
  }

  function bootstrapPolygonsFromUnits(units) {
    const sorted = [...units].sort((a, b) => {
      const cQ = extractQuadraUnit(a).localeCompare(extractQuadraUnit(b), 'pt-BR', { numeric: true });
      return cQ !== 0 ? cQ : extractLoteUnit(a).localeCompare(extractLoteUnit(b), 'pt-BR', { numeric: true });
    });
    const groups = new Map();
    for (const u of sorted) {
      const q = extractQuadraUnit(u) || 'Única';
      if (!groups.has(q)) groups.set(q, []);
      groups.get(q).push(u);
    }
    const entries = [...groups.entries()];
    const blockCols = entries.length <= 2 ? Math.max(1, entries.length) : 3;
    const lotW = sorted.length > 100 ? 54 : 84;
    const lotH = sorted.length > 100 ? 40 : 62;
    const gap = 5, roadW = 54;
    let curX = 70, curY = 80, rowMaxH = 0, maxX = 1100, maxY = 720;
    const polys = [];

    entries.forEach(([qName, qUnits], idx) => {
      const cols = Math.max(2, Math.ceil(qUnits.length / 2));
      const rows = qUnits.length <= 2 ? 1 : 2;
      const bw = cols * lotW + (cols - 1) * gap + 16;
      const bh = rows * lotH + (rows - 1) * gap + 28;
      if (idx > 0 && idx % blockCols === 0) {
        curX = 70;
        curY += rowMaxH + roadW;
        rowMaxH = 0;
      }
      qUnits.forEach((u, ui) => {
        const r = Math.floor(ui / cols), c = ui % cols;
        const x = curX + 8 + c * (lotW + gap);
        const y = curY + 20 + r * (lotH + gap);
        polys.push({
          id: uuid(),
          unit_id: u.id,
          source_identifier: `Q${qName}-L${extractLoteUnit(u)}`,
          coordinates: [[x, y], [x + lotW, y], [x + lotW, y + lotH], [x, y + lotH]]
        });
      });
      rowMaxH = Math.max(rowMaxH, bh);
      maxX = Math.max(maxX, curX + bw + 70);
      maxY = Math.max(maxY, curY + bh + 70);
      curX += bw + roadW;
    });
    return { polygons: polys, width: Math.max(1000, maxX), height: Math.max(640, maxY) };
  }

  // ---------------------------------------------------------------------------
  // EDITOR INTERATIVO (MODAL FULLSCREEN PARA CONFIGURAÇÃO -> EMPREENDIMENTOS)
  // ---------------------------------------------------------------------------
  class DevelopmentMapEditor {
    constructor(opts) {
      this.dev = opts.dev;
      this.org = opts.org;
      this.units = opts.units || [];
      this.commercialTerms = opts.commercialTerms || null;
      this.canEdit = Boolean(opts.canEdit);
      this.onSaved = opts.onSaved || (() => {});
      this.toast = opts.toast || ((m) => alert(m));

      this.versions = getDevMapVersions(this.dev.id, this.org?.id);
      const current = this.versions.find((v) => v.is_current) || this.versions[0] || null;

      this.state = current ? JSON.parse(JSON.stringify(current)) : {
        id: null,
        organization_id: this.org?.id || null,
        development_id: this.dev.id,
        version_number: 0,
        version_label: 'Rascunho inicial',
        map_mode: 'vector_plan',
        is_current: true,
        is_published: false,
        canvas_width: 1200,
        canvas_height: 800,
        scale_meters_per_unit: 0.25,
        rotation_deg: 0,
        base_opacity: 0.85,
        base_asset_key: null,
        base_original_filename: null,
        base_mime_type: null,
        geo_center_lat: null,
        geo_center_lng: null,
        geo_zoom: 17,
        polygons: [],
        import_summary: null
      };

      this.baseImageUrl = null;
      this.tool = 'select'; // 'select' | 'draw'
      this.selectedPolyId = null;
      this.draftPoints = [];
      this.auditTab = 'unlinked_polys'; // 'unlinked_polys' | 'unlinked_units' | 'area_warns'
      this.zoom = 0.85;
      this.panX = 30;
      this.panY = 20;
      this.dragAction = null;
      this.overlayEl = null;
    }

    async open() {
      if (this.state.base_asset_key) {
        this.baseImageUrl = await loadAssetBlobUrl(this.state.base_asset_key);
      }
      this.mountModal();
      this.renderAll();
      this.fitCanvas();
    }

    close() {
      if (this.boundKeydown) document.removeEventListener('keydown', this.boundKeydown);
      if (this.overlayEl) this.overlayEl.remove();
      this.overlayEl = null;
    }

    mountModal() {
      const existing = document.getElementById('lmeEditorOverlay');
      if (existing) existing.remove();

      const ov = document.createElement('div');
      ov.className = 'lme-overlay';
      ov.id = 'lmeEditorOverlay';
      ov.innerHTML = `
        <div class="lme-modal" role="dialog" aria-modal="true" aria-label="Editor de Mapa do Empreendimento">
          <div class="lme-header">
            <div class="lme-title-group">
              <h2>🗺️ Mapa do Empreendimento — ${esc(this.dev.name)}</h2>
              <p id="lmeHeaderSub">Configure a planta-base, importe ou desenhe os lotes, vincule às unidades e publique no espelho.</p>
            </div>
            <div class="lme-header-actions">
              <span class="lme-pill ${this.state.is_published ? 'pub' : 'draft'}" id="lmePubBadge">
                ${this.state.is_published ? '● Publicado no espelho' : '○ Oculto (usando Grade)'}
              </span>
              ${!this.canEdit ? '<span class="lme-pill ro">🔒 Somente leitura</span>' : ''}
              <button type="button" class="lme-tbtn" id="lmeBtnPreview">👁️ Pré-visualizar público</button>
              ${this.canEdit ? `
                <button type="button" class="lme-tbtn" id="lmeBtnTogglePublish">${this.state.is_published ? '🙈 Ocultar mapa' : '🚀 Publicar mapa'}</button>
                <button type="button" class="lme-tbtn active" id="lmeBtnSaveVersion">💾 Salvar nova versão</button>
              ` : ''}
              <button type="button" class="lme-tbtn" id="lmeBtnClose" aria-label="Fechar editor">✕ Fechar</button>
            </div>
          </div>

          <div class="lme-body">
            <!-- COLUNA ESQUERDA: ARQUIVO-BASE, IMPORTAÇÃO E CALIBRAÇÃO -->
            <div class="lme-col-left">
              <div class="lme-card">
                <h3>1. Modo &amp; Planta-base</h3>
                <div class="lme-field">
                  <label for="lmeMapMode">Modo de visualização</label>
                  <select id="lmeMapMode" ${this.canEdit ? '' : 'disabled'}>
                    <option value="vector_plan" ${this.state.map_mode === 'vector_plan' ? 'selected' : ''}>Planta do loteamento (Imagem / PDF / SVG / DXF)</option>
                    <option value="georeferenced" ${this.state.map_mode === 'georeferenced' ? 'selected' : ''}>Georreferenciado sobre mapa (GeoJSON / KML / KMZ)</option>
                  </select>
                </div>

                ${this.canEdit ? `
                  <div class="lme-field">
                    <label>Enviar arquivo-base (PNG, JPG, WEBP, SVG, PDF · até 50 MB)</label>
                    <input type="file" id="lmeBaseFileInput" accept=".png,.jpg,.jpeg,.webp,.svg,.pdf" style="padding:5px;height:auto">
                  </div>
                ` : ''}
                <div id="lmeBaseInfo" style="font-size:11.5px;color:#475569"></div>

                <div class="lme-row-2">
                  <div class="lme-field">
                    <label for="lmeScaleInput">Escala (m/unid.)</label>
                    <input type="number" id="lmeScaleInput" step="0.01" min="0.001" value="${esc(this.state.scale_meters_per_unit ?? 0.25)}" ${this.canEdit ? '' : 'disabled'}>
                  </div>
                  <div class="lme-field">
                    <label for="lmeRotInput">Orientação (°)</label>
                    <input type="number" id="lmeRotInput" step="1" min="-180" max="180" value="${esc(this.state.rotation_deg ?? 0)}" ${this.canEdit ? '' : 'disabled'}>
                  </div>
                </div>
                <div class="lme-field">
                  <label for="lmeOpacityInput">Opacidade da imagem-base (<span id="lmeOpacityVal">${Math.round((this.state.base_opacity ?? 0.85) * 100)}%</span>)</label>
                  <input type="range" id="lmeOpacityInput" min="0" max="1" step="0.05" value="${esc(this.state.base_opacity ?? 0.85)}" ${this.canEdit ? '' : 'disabled'}>
                </div>
              </div>

              <div class="lme-card">
                <h3>2. Importar lotes em lote</h3>
                ${this.canEdit ? `
                  <div class="lme-field">
                    <label>Arquivo vetorial (GeoJSON, KML, KMZ, SVG, DXF)</label>
                    <input type="file" id="lmeBatchFileInput" accept=".geojson,.json,.kml,.kmz,.svg,.dxf,.dwg" style="padding:5px;height:auto">
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button type="button" class="lme-tbtn" id="lmeBtnAutoGenerate" style="flex:1;justify-content:center">⚡ Gerar planta das ${this.units.length} unidades</button>
                    <button type="button" class="lme-tbtn" id="lmeBtnAutoLink" style="flex:1;justify-content:center">🔗 Auto-vincular</button>
                  </div>
                ` : '<div style="font-size:12px;color:#64748b">Apenas proprietários e administradores podem importar geometrias.</div>'}
                <div id="lmeImportReport"></div>
              </div>

              <div class="lme-card">
                <h3>5. Versões salvas <span id="lmeVerCount" style="font-size:11px;color:#1468d4">0</span></h3>
                <div class="lme-field">
                  <label for="lmeVerLabel">Descrição da próxima versão</label>
                  <input id="lmeVerLabel" placeholder="Ex.: Ajuste quadra B e novos lotes" value="" ${this.canEdit ? '' : 'disabled'}>
                </div>
                <div id="lmeVersionsList" class="lme-audit-list"></div>
              </div>
            </div>

            <!-- COLUNA CENTRAL: CANVAS VETORIAL DE EDIÇÃO DE POLÍGONOS -->
            <div class="lme-canvas-col">
              <div class="lme-toolbar">
                <div class="lme-tool-group">
                  <button type="button" class="lme-tbtn active" id="lmeToolSelect" title="Selecionar polígono e mover vértices">↖ Selecionar / Vértices</button>
                  ${this.canEdit ? `
                    <button type="button" class="lme-tbtn" id="lmeToolDraw" title="Clique no mapa para criar um polígono">⬠ Desenhar polígono</button>
                    <button type="button" class="lme-tbtn" id="lmeBtnFinishDraw" style="display:none;background:#15803d;color:#fff;border-color:#15803d">✓ Fechar polígono</button>
                    <button type="button" class="lme-tbtn" id="lmeBtnDupPoly" disabled title="Duplicar polígono selecionado">⧉ Duplicar</button>
                    <button type="button" class="lme-tbtn danger" id="lmeBtnDelPoly" disabled title="Excluir polígono selecionado">🗑 Excluir</button>
                  ` : ''}
                </div>
                <div class="lme-tool-group">
                  <button type="button" class="lme-tbtn" id="lmeZoomOut">−</button>
                  <span id="lmeZoomLabel" style="font-size:11.5px;font-weight:700;min-width:44px;text-align:center">100%</span>
                  <button type="button" class="lme-tbtn" id="lmeZoomIn">+</button>
                  <button type="button" class="lme-tbtn" id="lmeZoomFit">⌖ Ajustar</button>
                </div>
              </div>

              <div class="lme-stage mode-select" id="lmeStage">
                <svg class="lme-svg" id="lmeSvg" xmlns="http://www.w3.org/2000/svg"></svg>
              </div>

              <div class="lme-status-bar">
                <span id="lmeStatusHint">Selecione um polígono para mover vértices, vincular unidade ou duplicar. Duplo clique num vértice remove o ponto.</span>
                <span id="lmeStatusCounts"></span>
              </div>
            </div>

            <!-- COLUNA DIREITA: INSPETOR DO POLÍGONO + CONFERÊNCIA BILATERAL -->
            <div class="lme-col-right">
              <div class="lme-card" id="lmeInspectorCard">
                <h3>3. Polígono selecionado</h3>
                <div id="lmeInspectorBody" style="font-size:12px;color:#64748b">Clique em um polígono no mapa para vincular a uma unidade e conferir a área.</div>
              </div>

              <div class="lme-card">
                <h3>4. Conferência de vínculos</h3>
                <div class="lme-tabs">
                  <button type="button" class="lme-tab active" data-audit-tab="unlinked_polys" id="tabUnlinkedPolys">Polígonos (0)</button>
                  <button type="button" class="lme-tab" data-audit-tab="unlinked_units" id="tabUnlinkedUnits">Unidades (0)</button>
                  <button type="button" class="lme-tab" data-audit-tab="area_warns" id="tabAreaWarns">Área (0)</button>
                </div>
                <div class="lme-audit-list" id="lmeAuditList"></div>
              </div>
            </div>
          </div>
        </div>
      `;

      document.body.appendChild(ov);
      this.overlayEl = ov;
      this.bindEvents();
    }

    bindEvents() {
      document.getElementById('lmeBtnClose').onclick = () => this.close();
      document.getElementById('lmeBtnPreview').onclick = () => this.openPublicPreview();

      if (this.canEdit) {
        document.getElementById('lmeBtnSaveVersion').onclick = () => this.saveNewVersion(false);
        document.getElementById('lmeBtnTogglePublish').onclick = () => this.togglePublish();
        document.getElementById('lmeMapMode').onchange = (e) => {
          this.state.map_mode = e.target.value;
          this.renderAll();
        };
        document.getElementById('lmeScaleInput').oninput = (e) => {
          const v = parseFloat(e.target.value);
          this.state.scale_meters_per_unit = isFinite(v) && v > 0 ? v : null;
          this.renderInspector();
          this.renderAudit();
        };
        document.getElementById('lmeRotInput').oninput = (e) => {
          this.state.rotation_deg = parseFloat(e.target.value) || 0;
          this.renderSvg();
        };
        document.getElementById('lmeOpacityInput').oninput = (e) => {
          this.state.base_opacity = parseFloat(e.target.value);
          document.getElementById('lmeOpacityVal').textContent = `${Math.round(this.state.base_opacity * 100)}%`;
          this.renderSvg();
        };
        document.getElementById('lmeBaseFileInput').onchange = (e) => this.handleBaseFileUpload(e.target.files?.[0]);
        document.getElementById('lmeBatchFileInput').onchange = (e) => this.handleBatchImport(e.target.files?.[0]);
        document.getElementById('lmeBtnAutoGenerate').onclick = () => this.handleBootstrapUnits();
        document.getElementById('lmeBtnAutoLink').onclick = () => {
          const n = autoLinkPolygonsToUnits(this.state.polygons, this.units);
          this.toast(n > 0 ? `${n} polígono(s) vinculados automaticamente.` : 'Nenhum novo vínculo automático encontrado.');
          this.renderAll();
        };
        document.getElementById('lmeToolDraw').onclick = () => this.setTool('draw');
        document.getElementById('lmeBtnFinishDraw').onclick = () => this.finishDrawingPolygon();
        document.getElementById('lmeBtnDupPoly').onclick = () => this.duplicateSelectedPolygon();
        document.getElementById('lmeBtnDelPoly').onclick = () => this.deleteSelectedPolygon();
      }

      document.getElementById('lmeToolSelect').onclick = () => this.setTool('select');
      document.getElementById('lmeZoomIn').onclick = () => this.zoomBy(1.2);
      document.getElementById('lmeZoomOut').onclick = () => this.zoomBy(0.83);
      document.getElementById('lmeZoomFit').onclick = () => this.fitCanvas();

      this.overlayEl.querySelectorAll('[data-audit-tab]').forEach((btn) => {
        btn.onclick = () => {
          this.auditTab = btn.dataset.auditTab;
          this.overlayEl.querySelectorAll('[data-audit-tab]').forEach((b) => b.classList.toggle('active', b === btn));
          this.renderAudit();
        };
      });

      this.bindStagePointerEvents();

      this.boundKeydown = (e) => {
        if (!this.overlayEl) return;
        if (e.key === 'Escape') {
          if (this.tool === 'draw' && this.draftPoints.length) {
            this.draftPoints = [];
            this.setTool('select');
          } else {
            const prev = document.getElementById('lmePreviewModal');
            if (prev) prev.remove();
            else this.close();
          }
        } else if (e.key === 'Enter' && this.tool === 'draw' && this.draftPoints.length >= 3) {
          this.finishDrawingPolygon();
        }
      };
      document.addEventListener('keydown', this.boundKeydown);
    }

    setTool(nextTool) {
      this.tool = nextTool;
      const stage = document.getElementById('lmeStage');
      stage.classList.toggle('mode-draw', nextTool === 'draw');
      stage.classList.toggle('mode-select', nextTool === 'select');
      document.getElementById('lmeToolSelect')?.classList.toggle('active', nextTool === 'select');
      document.getElementById('lmeToolDraw')?.classList.toggle('active', nextTool === 'draw');
      const finBtn = document.getElementById('lmeBtnFinishDraw');
      if (finBtn) finBtn.style.display = nextTool === 'draw' ? 'inline-flex' : 'none';
      if (nextTool === 'select') this.draftPoints = [];
      this.renderSvg();
    }

    screenToWorld(clientX, clientY) {
      const stage = document.getElementById('lmeStage');
      const rect = stage.getBoundingClientRect();
      return [
        Math.round(((clientX - rect.left - this.panX) / this.zoom) * 100) / 100,
        Math.round(((clientY - rect.top - this.panY) / this.zoom) * 100) / 100
      ];
    }

    // Conversão entre coordenadas armazenadas (geo lng/lat ou vector x/y) e coordenadas visuais do editor
    getEditorViewportTransform() {
      if (this.state.map_mode !== 'georeferenced' || !this.state.polygons.length) {
        return {
          toCanvas: ([x, y]) => [x, y],
          fromCanvas: ([cx, cy]) => [cx, cy]
        };
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of this.state.polygons) {
        for (const [lng, lat] of p.coordinates) {
          if (lng < minX) minX = lng;
          if (lat < minY) minY = lat;
          if (lng > maxX) maxX = lng;
          if (lat > maxY) maxY = lat;
        }
      }
      const w = this.state.canvas_width || 1200;
      const h = this.state.canvas_height || 800;
      const spanX = Math.max(1e-7, maxX - minX);
      const spanY = Math.max(1e-7, maxY - minY);
      const sc = Math.min((w - 120) / spanX, (h - 120) / spanY);
      const ox = (w - spanX * sc) / 2;
      const oy = (h - spanY * sc) / 2;
      return {
        toCanvas: ([lng, lat]) => [ox + (lng - minX) * sc, oy + (maxY - lat) * sc],
        fromCanvas: ([cx, cy]) => [
          Math.round((minX + (cx - ox) / sc) * 1e7) / 1e7,
          Math.round((maxY - (cy - oy) / sc) * 1e7) / 1e7
        ]
      };
    }

    bindStagePointerEvents() {
      const stage = document.getElementById('lmeStage');

      stage.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = stage.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        const nextZoom = Math.min(6, Math.max(0.2, this.zoom * factor));
        const ratio = nextZoom / this.zoom;
        this.panX = cx - (cx - this.panX) * ratio;
        this.panY = cy - (cy - this.panY) * ratio;
        this.zoom = nextZoom;
        this.applyCamera();
      }, { passive: false });

      stage.addEventListener('pointerdown', (e) => {
        if (this.tool === 'draw' && this.canEdit) {
          const [wx, wy] = this.screenToWorld(e.clientX, e.clientY);
          const xform = this.getEditorViewportTransform();
          // Se clicar perto do primeiro ponto e já tiver >=3 vértices, fecha o polígono
          if (this.draftPoints.length >= 3) {
            const firstCanvas = xform.toCanvas(this.draftPoints[0]);
            if (Math.hypot(wx - firstCanvas[0], wy - firstCanvas[1]) < 14 / this.zoom) {
              this.finishDrawingPolygon();
              return;
            }
          }
          this.draftPoints.push(xform.fromCanvas([wx, wy]));
          this.renderSvg();
          return;
        }

        const vEl = e.target.closest?.('[data-vertex-idx]');
        if (vEl && this.canEdit && this.selectedPolyId) {
          e.stopPropagation();
          this.dragAction = {
            type: 'vertex',
            polyId: this.selectedPolyId,
            idx: Number(vEl.dataset.vertexIdx)
          };
          return;
        }

        const midEl = e.target.closest?.('[data-mid-idx]');
        if (midEl && this.canEdit && this.selectedPolyId) {
          e.stopPropagation();
          const poly = this.state.polygons.find((p) => p.id === this.selectedPolyId);
          if (poly) {
            const insertAt = Number(midEl.dataset.midIdx) + 1;
            const a = poly.coordinates[Number(midEl.dataset.midIdx)];
            const b = poly.coordinates[insertAt % poly.coordinates.length];
            poly.coordinates.splice(insertAt, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
            this.renderSvg();
            this.renderInspector();
          }
          return;
        }

        const polyEl = e.target.closest?.('[data-editor-poly]');
        if (polyEl) {
          const pid = polyEl.dataset.editorPoly;
          this.selectedPolyId = pid;
          this.renderInspector();
          this.renderSvg();
          if (this.canEdit) {
            const [wx, wy] = this.screenToWorld(e.clientX, e.clientY);
            const poly = this.state.polygons.find((p) => p.id === pid);
            this.dragAction = {
              type: 'poly',
              polyId: pid,
              startWx: wx,
              startWy: wy,
              origCoords: poly.coordinates.map((pt) => [...pt]),
              moved: false
            };
          }
          return;
        }

        // Pan no fundo
        this.dragAction = { type: 'pan', sx: e.clientX, sy: e.clientY, px: this.panX, py: this.panY };
        stage.classList.add('dragging');
      });

      stage.addEventListener('pointermove', (e) => {
        if (!this.dragAction) return;
        if (this.dragAction.type === 'pan') {
          this.panX = this.dragAction.px + (e.clientX - this.dragAction.sx);
          this.panY = this.dragAction.py + (e.clientY - this.dragAction.sy);
          this.applyCamera();
        } else if (this.dragAction.type === 'vertex') {
          const poly = this.state.polygons.find((p) => p.id === this.dragAction.polyId);
          if (!poly) return;
          const [wx, wy] = this.screenToWorld(e.clientX, e.clientY);
          const xform = this.getEditorViewportTransform();
          poly.coordinates[this.dragAction.idx] = xform.fromCanvas([wx, wy]);
          this.renderSvg();
          this.renderInspector();
        } else if (this.dragAction.type === 'poly') {
          const [wx, wy] = this.screenToWorld(e.clientX, e.clientY);
          const dx = wx - this.dragAction.startWx;
          const dy = wy - this.dragAction.startWy;
          if (!this.dragAction.moved && Math.hypot(dx, dy) < 3) return;
          this.dragAction.moved = true;
          const poly = this.state.polygons.find((p) => p.id === this.dragAction.polyId);
          if (!poly) return;
          const xform = this.getEditorViewportTransform();
          poly.coordinates = this.dragAction.origCoords.map((pt) => {
            const c = xform.toCanvas(pt);
            return xform.fromCanvas([c[0] + dx, c[1] + dy]);
          });
          this.renderSvg();
        }
      });

      const endDrag = () => {
        if (this.dragAction && (this.dragAction.type === 'vertex' || this.dragAction.type === 'poly')) {
          this.renderAudit();
        }
        this.dragAction = null;
        stage.classList.remove('dragging');
      };
      stage.addEventListener('pointerup', endDrag);
      stage.addEventListener('pointercancel', endDrag);

      stage.addEventListener('dblclick', (e) => {
        if (!this.canEdit) return;
        const vEl = e.target.closest?.('[data-vertex-idx]');
        if (vEl && this.selectedPolyId) {
          const poly = this.state.polygons.find((p) => p.id === this.selectedPolyId);
          if (poly && poly.coordinates.length > 3) {
            poly.coordinates.splice(Number(vEl.dataset.vertexIdx), 1);
            this.renderSvg();
            this.renderInspector();
            this.renderAudit();
          }
        }
      });
    }

    finishDrawingPolygon(forcedUnitId = null) {
      if (this.draftPoints.length < 3) {
        this.toast('Adicione pelo menos 3 vértices para fechar o polígono.');
        return;
      }
      const newPoly = {
        id: uuid(),
        unit_id: forcedUnitId || this.pendingDrawUnitId || null,
        source_identifier: `Lote-${this.state.polygons.length + 1}`,
        coordinates: [...this.draftPoints]
      };
      this.pendingDrawUnitId = null;
      this.state.polygons.push(newPoly);
      this.selectedPolyId = newPoly.id;
      this.draftPoints = [];
      this.setTool('select');
      this.renderAll();
    }

    duplicateSelectedPolygon() {
      const src = this.state.polygons.find((p) => p.id === this.selectedPolyId);
      if (!src) return;
      const xform = this.getEditorViewportTransform();
      const copy = {
        id: uuid(),
        unit_id: null,
        source_identifier: `${src.source_identifier || 'Lote'} (cópia)`,
        coordinates: src.coordinates.map((pt) => {
          const c = xform.toCanvas(pt);
          return xform.fromCanvas([c[0] + 24, c[1] + 24]);
        })
      };
      this.state.polygons.push(copy);
      this.selectedPolyId = copy.id;
      this.renderAll();
      this.toast('Polígono duplicado (sem vínculo). Arraste-o e vincule à unidade desejada.');
    }

    deleteSelectedPolygon() {
      const idx = this.state.polygons.findIndex((p) => p.id === this.selectedPolyId);
      if (idx < 0) return;
      if (!confirm('Excluir o polígono selecionado do mapa? A unidade cadastrada não será apagada.')) return;
      this.state.polygons.splice(idx, 1);
      this.selectedPolyId = null;
      this.renderAll();
    }

    async handleBaseFileUpload(file) {
      if (!file) return;
      if (file.size > MAX_BASE_BYTES) {
        this.toast('Arquivo excede o limite de 50 MB.');
        return;
      }
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (!['png', 'jpg', 'jpeg', 'webp', 'svg', 'pdf'].includes(ext)) {
        this.toast('Formato não suportado para planta-base. Use PNG, JPG, WEBP, SVG ou PDF.');
        return;
      }
      const key = `${this.org?.id || 'local'}/${this.dev.id}/${uuid()}.${ext}`;
      if (ext === 'pdf') {
        await saveAssetBlob(key, file);
        this.state.base_asset_key = key;
        this.state.base_original_filename = file.name;
        this.state.base_mime_type = 'application/pdf';
        this.state.base_size_bytes = file.size;
        this.baseImageUrl = null;
        this.toast('PDF salvo como arquivo-base. Para traçar por cima diretamente na tela, recomenda-se exportar a planta como PNG/SVG de alta resolução.');
        this.renderAll();
        return;
      }

      // Se SVG, opcionalmente extrai dimensões
      await saveAssetBlob(key, file);
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        this.state.canvas_width = Math.max(400, img.naturalWidth || 1200);
        this.state.canvas_height = Math.max(300, img.naturalHeight || 800);
        this.state.base_asset_key = key;
        this.state.base_original_filename = file.name;
        this.state.base_mime_type = file.type || (ext === 'svg' ? 'image/svg+xml' : 'image/png');
        this.state.base_size_bytes = file.size;
        this.baseImageUrl = objUrl;
        this.renderAll();
        this.fitCanvas();
        this.toast(`Planta-base "${file.name}" carregada (${this.state.canvas_width}×${this.state.canvas_height}px).`);
      };
      img.onerror = () => this.toast('Não foi possível ler as dimensões da imagem enviada.');
      img.src = objUrl;
    }

    async handleBatchImport(file) {
      if (!file) return;
      if (file.size > MAX_BASE_BYTES) {
        this.toast('Arquivo excede o limite de 50 MB.');
        return;
      }
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (ext === 'dwg') {
        this.state.import_summary = {
          filename: file.name,
          imported: 0,
          linked: 0,
          errors: ['Arquivos DWG binários proprietários não são lidos diretamente no navegador. No AutoCAD, LibreCAD ou QGIS, salve como DXF (polilinhas fechadas), SVG ou GeoJSON e importe aqui.']
        };
        this.renderImportReport();
        return;
      }

      let res;
      try {
        if (ext === 'geojson' || ext === 'json') {
          res = parseGeoJsonText(await file.text());
        } else if (ext === 'kml') {
          res = parseKmlText(await file.text());
        } else if (ext === 'kmz') {
          const kmlText = await extractKmlFromKmz(await file.arrayBuffer());
          res = parseKmlText(kmlText);
        } else if (ext === 'svg') {
          res = parseSvgText(await file.text());
          if (res.width && res.height) {
            this.state.canvas_width = res.width;
            this.state.canvas_height = res.height;
          }
        } else if (ext === 'dxf') {
          res = parseDxfText(await file.text());
        } else {
          this.toast('Formato não suportado para importação vetorial.');
          return;
        }
      } catch (err) {
        this.state.import_summary = { filename: file.name, imported: 0, linked: 0, errors: [err.message || 'Falha ao ler o arquivo.'] };
        this.renderImportReport();
        return;
      }

      let importedPolys = res.polygons || [];
      if (importedPolys.length) {
        if (res.isGeo) {
          this.state.map_mode = 'georeferenced';
          const firstPt = importedPolys[0].coordinates[0];
          this.state.geo_center_lng = firstPt[0];
          this.state.geo_center_lat = firstPt[1];
          this.state.geo_zoom = 17;
          document.getElementById('lmeMapMode').value = 'georeferenced';
        } else if (ext === 'dxf') {
          const norm = normalizePolygonsToCanvas(importedPolys, this.state.canvas_width || 1200, this.state.canvas_height || 800);
          importedPolys = norm.polygons;
          this.state.map_mode = 'vector_plan';
          document.getElementById('lmeMapMode').value = 'vector_plan';
        }

        const linked = autoLinkPolygonsToUnits(importedPolys, this.units);
        this.state.polygons = importedPolys;
        this.selectedPolyId = null;
        this.state.import_summary = {
          filename: file.name,
          format: ext.toUpperCase(),
          imported: importedPolys.length,
          linked,
          unlinked: importedPolys.length - linked,
          errors: res.errors || []
        };
        this.renderAll();
        this.fitCanvas();
        this.toast(`Importados ${importedPolys.length} polígonos (${linked} vinculados automaticamente).`);
      } else {
        this.state.import_summary = { filename: file.name, format: ext.toUpperCase(), imported: 0, linked: 0, errors: res.errors || ['Nenhum polígono válido encontrado.'] };
        this.renderImportReport();
      }
    }

    handleBootstrapUnits() {
      if (!this.units.length) {
        this.toast('Cadastre as unidades deste empreendimento antes de gerar a planta inicial.');
        return;
      }
      if (this.state.polygons.length && !confirm('Substituir os polígonos atuais pela grade inicial baseada nas unidades?')) return;
      const gen = bootstrapPolygonsFromUnits(this.units);
      this.state.map_mode = 'vector_plan';
      this.state.canvas_width = gen.width;
      this.state.canvas_height = gen.height;
      this.state.polygons = gen.polygons;
      this.selectedPolyId = null;
      this.state.import_summary = {
        filename: 'Geração automática (unidades cadastradas)',
        format: 'AUTO',
        imported: gen.polygons.length,
        linked: gen.polygons.length,
        unlinked: 0,
        errors: []
      };
      document.getElementById('lmeMapMode').value = 'vector_plan';
      this.renderAll();
      this.fitCanvas();
      this.toast(`${gen.polygons.length} polígonos gerados e vinculados. Arraste vértices ou ajuste sobre sua planta-base.`);
    }

    fitCanvas() {
      const stage = document.getElementById('lmeStage');
      if (!stage) return;
      const w = stage.clientWidth || 720;
      const h = stage.clientHeight || 520;
      const cw = this.state.canvas_width || 1200;
      const ch = this.state.canvas_height || 800;
      const pad = 28;
      this.zoom = Math.min(2, Math.max(0.2, Math.min((w - pad * 2) / cw, (h - pad * 2) / ch)));
      this.panX = (w - cw * this.zoom) / 2;
      this.panY = (h - ch * this.zoom) / 2;
      this.applyCamera();
    }

    zoomBy(factor) {
      const stage = document.getElementById('lmeStage');
      const cx = (stage?.clientWidth || 700) / 2;
      const cy = (stage?.clientHeight || 500) / 2;
      const next = Math.min(6, Math.max(0.2, this.zoom * factor));
      const r = next / this.zoom;
      this.panX = cx - (cx - this.panX) * r;
      this.panY = cy - (cy - this.panY) * r;
      this.zoom = next;
      this.applyCamera();
    }

    applyCamera() {
      const cam = document.getElementById('lmeCamera');
      if (cam) cam.setAttribute('transform', `translate(${this.panX.toFixed(1)}, ${this.panY.toFixed(1)}) scale(${this.zoom.toFixed(4)})`);
      const lbl = document.getElementById('lmeZoomLabel');
      if (lbl) lbl.textContent = `${Math.round(this.zoom * 100)}%`;
    }

    renderAll() {
      this.renderBaseInfo();
      this.renderImportReport();
      this.renderSvg();
      this.renderInspector();
      this.renderAudit();
      this.renderVersions();
      this.updateToolbarState();
    }

    updateToolbarState() {
      const hasSel = Boolean(this.selectedPolyId);
      const dup = document.getElementById('lmeBtnDupPoly');
      const del = document.getElementById('lmeBtnDelPoly');
      if (dup) dup.disabled = !hasSel;
      if (del) del.disabled = !hasSel;

      const pubBadge = document.getElementById('lmePubBadge');
      if (pubBadge) {
        pubBadge.className = `lme-pill ${this.state.is_published ? 'pub' : 'draft'}`;
        pubBadge.textContent = this.state.is_published
          ? `● Publicado (v${this.state.version_number || 1})`
          : '○ Oculto (espelho usa Grade)';
      }
      const toggleBtn = document.getElementById('lmeBtnTogglePublish');
      if (toggleBtn) toggleBtn.textContent = this.state.is_published ? '🙈 Ocultar mapa' : '🚀 Publicar mapa';

      const linkedCount = this.state.polygons.filter((p) => p.unit_id).length;
      const statusCounts = document.getElementById('lmeStatusCounts');
      if (statusCounts) {
        statusCounts.textContent = `${this.state.polygons.length} polígonos · ${linkedCount}/${this.units.length} unidades vinculadas · Modo: ${this.state.map_mode === 'georeferenced' ? 'Georreferenciado' : 'Planta Vetorial'}`;
      }
    }

    renderBaseInfo() {
      const el = document.getElementById('lmeBaseInfo');
      if (!el) return;
      if (this.state.base_original_filename) {
        const kb = Math.round((this.state.base_size_bytes || 0) / 1024);
        el.innerHTML = `✅ Base: <strong>${esc(this.state.base_original_filename)}</strong> (${kb} KB · ${this.state.canvas_width}×${this.state.canvas_height})`;
      } else {
        el.innerHTML = `<span style="color:#64748b">Nenhuma imagem-base enviada (usando fundo vetorial limpo).</span>`;
      }
    }

    renderImportReport() {
      const el = document.getElementById('lmeImportReport');
      if (!el) return;
      const r = this.state.import_summary;
      if (!r) { el.innerHTML = ''; return; }
      const hasErr = r.errors && r.errors.length > 0;
      el.innerHTML = `
        <div class="lme-report-box ${hasErr ? 'has-err' : ''}">
          <strong>Relatório (${esc(r.format || 'IMPORT')})</strong>: ${r.imported || 0} polígonos · ${r.linked || 0} vinculados · ${r.unlinked || 0} sem vínculo.
          ${hasErr ? `<ul style="margin:6px 0 0 16px;padding:0">${r.errors.slice(0, 5).map((er) => `<li>${esc(er)}</li>`).join('')}${r.errors.length > 5 ? `<li>+ ${r.errors.length - 5} aviso(s)</li>` : ''}</ul>` : ''}
        </div>
      `;
    }

    renderSvg() {
      const svg = document.getElementById('lmeSvg');
      if (!svg) return;
      const cw = this.state.canvas_width || 1200;
      const ch = this.state.canvas_height || 800;
      const rot = Number(this.state.rotation_deg || 0);
      const xform = this.getEditorViewportTransform();
      const unitById = new Map(this.units.map((u) => [String(u.id), u]));

      const baseImgMarkup = this.baseImageUrl
        ? `<image href="${esc(this.baseImageUrl)}" x="0" y="0" width="${cw}" height="${ch}" opacity="${this.state.base_opacity ?? 0.85}" transform="rotate(${rot} ${cw / 2} ${ch / 2})" preserveAspectRatio="xMidYMid meet"/>`
        : `<rect x="0" y="0" width="${cw}" height="${ch}" rx="14" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" transform="rotate(${rot} ${cw / 2} ${ch / 2})"/>`;

      const polysMarkup = this.state.polygons.map((p) => {
        const u = p.unit_id ? unitById.get(String(p.unit_id)) : null;
        const isSel = p.id === this.selectedPolyId;
        const ptsCanvas = p.coordinates.map((pt) => xform.toCanvas(pt));
        const ptsStr = ptsCanvas.map((pt) => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' ');
        const m = computeMetrics(ptsCanvas, 'vector_plan', null);

        let fill = '#f1f5f9', stroke = '#94a3b8', txtColor = '#475569';
        let label = p.source_identifier || 'Sem vínculo';
        if (u) {
          label = `Q${extractQuadraUnit(u)}·L${extractLoteUnit(u)}`;
          if (u.status === 'disponivel') { fill = '#dcfce7'; stroke = '#16a34a'; txtColor = '#14532d'; }
          else if (u.status === 'em_analise') { fill = '#ede9fe'; stroke = '#7c3aed'; txtColor = '#4c1d95'; }
          else if (u.status === 'reservada') { fill = '#fef3c7'; stroke = '#d97706'; txtColor = '#78350f'; }
          else if (u.status === 'vendida') { fill = '#dbeafe'; stroke = '#2563eb'; txtColor = '#1e3a8a'; }
        } else {
          fill = '#fef2f2'; stroke = '#ef4444'; txtColor = '#991b1b';
        }

        let handles = '';
        if (isSel && this.canEdit) {
          const rV = Math.max(4, 6 / this.zoom);
          const rM = Math.max(3, 4 / this.zoom);
          handles = ptsCanvas.map((pt, i) => {
            const nxt = ptsCanvas[(i + 1) % ptsCanvas.length];
            const mx = (pt[0] + nxt[0]) / 2;
            const my = (pt[1] + nxt[1]) / 2;
            return `
              <circle class="lme-midpoint" data-mid-idx="${i}" cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="${rM.toFixed(1)}"><title>Clique para adicionar vértice</title></circle>
              <circle class="lme-vertex" data-vertex-idx="${i}" cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="${rV.toFixed(1)}"><title>Arraste para mover · Duplo clique remove</title></circle>
            `;
          }).join('');
        }

        return `
          <g class="lme-poly ${isSel ? 'selected' : ''}" data-editor-poly="${esc(p.id)}">
            <polygon points="${ptsStr}" fill="${fill}" fill-opacity="0.72" stroke="${stroke}" stroke-width="${isSel ? 2.8 : 1.6}" stroke-linejoin="round"/>
            <text x="${m.cx.toFixed(1)}" y="${m.cy.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="${txtColor}" font-size="11" font-weight="800" pointer-events="none">${esc(label)}</text>
            ${handles}
          </g>
        `;
      }).join('');

      let draftMarkup = '';
      if (this.draftPoints.length) {
        const dPts = this.draftPoints.map((pt) => xform.toCanvas(pt));
        const str = dPts.map((pt) => `${pt[0].toFixed(1)},${pt[1].toFixed(1)}`).join(' ');
        draftMarkup = `
          <polyline points="${str}" fill="rgba(20,104,212,0.18)" stroke="#1468d4" stroke-width="2" stroke-dasharray="5 4"/>
          ${dPts.map((pt, i) => `<circle cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="${i === 0 ? 7 : 5}" fill="${i === 0 ? '#15803d' : '#1468d4'}" stroke="#fff" stroke-width="2"/>`).join('')}
        `;
      }

      svg.innerHTML = `
        <g id="lmeCamera">
          ${baseImgMarkup}
          ${polysMarkup}
          ${draftMarkup}
        </g>
      `;
      this.applyCamera();
    }

    renderInspector() {
      const box = document.getElementById('lmeInspectorBody');
      if (!box) return;
      const poly = this.state.polygons.find((p) => p.id === this.selectedPolyId);
      if (!poly) {
        box.innerHTML = '<div style="color:#64748b">Clique em um polígono no mapa para editar rótulo, vincular à unidade e conferir a área.</div>';
        this.updateToolbarState();
        return;
      }

      const usedByOthers = new Set(
        this.state.polygons.filter((p) => p.id !== poly.id && p.unit_id).map((p) => String(p.unit_id))
      );
      const linkedUnit = poly.unit_id ? this.units.find((u) => String(u.id) === String(poly.unit_id)) : null;
      const metrics = computeMetrics(poly.coordinates, this.state.map_mode, this.state.scale_meters_per_unit);
      const divPct = calcAreaDivergencePct(metrics.areaM2, linkedUnit);

      const unitOptions = this.units.map((u) => {
        const taken = usedByOthers.has(String(u.id));
        const lbl = `Quadra ${extractQuadraUnit(u)} · Lote ${extractLoteUnit(u)} (${u.area_total || u.area_built || '—'} m²)`;
        return `<option value="${esc(u.id)}" ${String(poly.unit_id) === String(u.id) ? 'selected' : ''} ${taken ? 'disabled' : ''}>${esc(lbl)}${taken ? ' [já vinculado]' : ''}</option>`;
      }).join('');

      box.innerHTML = `
        <div class="lme-field">
          <label for="lmePolyUnitSelect">Unidade vinculada</label>
          <select id="lmePolyUnitSelect" ${this.canEdit ? '' : 'disabled'}>
            <option value="">— Sem vínculo —</option>
            ${unitOptions}
          </select>
        </div>
        <div class="lme-field" style="margin-top:8px">
          <label for="lmePolyIdentInput">Identificador de origem</label>
          <input id="lmePolyIdentInput" value="${esc(poly.source_identifier || '')}" ${this.canEdit ? '' : 'disabled'}>
        </div>
        <div style="margin-top:9px;font-size:11.5px;color:#334155;display:flex;flex-direction:column;gap:4px">
          <div><strong>Vértices:</strong> ${poly.coordinates.length} pontos</div>
          <div><strong>Área estimada do desenho:</strong> ${metrics.areaM2 ? `${metrics.areaM2.toFixed(2)} m²` : 'Defina a escala (m/unid.)'}</div>
          ${linkedUnit ? `<div><strong>Área cadastrada na unidade:</strong> ${Number(linkedUnit.area_total || linkedUnit.area_built || 0).toFixed(2)} m²</div>` : ''}
        </div>
        ${divPct !== null && Math.abs(divPct) > AREA_DIVERGENCE_THRESHOLD ? `
          <div class="lme-warn-banner" style="margin-top:8px">
            ⚠️ Divergência de área de <strong>${divPct > 0 ? '+' : ''}${divPct}%</strong> entre o desenho (${metrics.areaM2.toFixed(1)} m²) e o cadastro da unidade (${Number(linkedUnit.area_total || linkedUnit.area_built).toFixed(1)} m²). Aviso informativo — o cadastro da unidade não é alterado.
          </div>
        ` : ''}
      `;

      if (this.canEdit) {
        document.getElementById('lmePolyUnitSelect').onchange = (e) => {
          poly.unit_id = e.target.value || null;
          this.renderAll();
        };
        document.getElementById('lmePolyIdentInput').oninput = (e) => {
          poly.source_identifier = e.target.value;
          this.renderSvg();
        };
      }
      this.updateToolbarState();
    }

    renderAudit() {
      const unitById = new Map(this.units.map((u) => [String(u.id), u]));
      const linkedUnitIds = new Set(this.state.polygons.map((p) => p.unit_id).filter(Boolean).map(String));

      const unlinkedPolys = this.state.polygons.filter((p) => !p.unit_id);
      const unlinkedUnits = this.units.filter((u) => !linkedUnitIds.has(String(u.id)));
      const areaWarns = [];
      for (const p of this.state.polygons) {
        if (!p.unit_id) continue;
        const u = unitById.get(String(p.unit_id));
        const m = computeMetrics(p.coordinates, this.state.map_mode, this.state.scale_meters_per_unit);
        const pct = calcAreaDivergencePct(m.areaM2, u);
        if (pct !== null && Math.abs(pct) > AREA_DIVERGENCE_THRESHOLD) {
          areaWarns.push({ p, u, calc: m.areaM2, pct });
        }
      }

      document.getElementById('tabUnlinkedPolys').textContent = `Polígonos (${unlinkedPolys.length})`;
      document.getElementById('tabUnlinkedUnits').textContent = `Unidades (${unlinkedUnits.length})`;
      document.getElementById('tabAreaWarns').textContent = `Área (${areaWarns.length})`;

      const listEl = document.getElementById('lmeAuditList');
      if (!listEl) return;

      if (this.auditTab === 'unlinked_polys') {
        listEl.innerHTML = unlinkedPolys.length
          ? unlinkedPolys.map((p) => `
              <div class="lme-audit-item">
                <span>🔴 <strong>${esc(p.source_identifier || 'Sem rótulo')}</strong></span>
                <button type="button" class="lme-tbtn" style="height:26px;font-size:11px" data-sel-poly="${esc(p.id)}">Vincular</button>
              </div>
            `).join('')
          : '<div style="font-size:12px;color:#15803d;font-weight:700;padding:6px">✓ Todos os polígonos estão vinculados.</div>';
        listEl.querySelectorAll('[data-sel-poly]').forEach((b) => {
          b.onclick = () => {
            this.selectedPolyId = b.dataset.selPoly;
            this.renderSvg();
            this.renderInspector();
          };
        });
      } else if (this.auditTab === 'unlinked_units') {
        listEl.innerHTML = unlinkedUnits.length
          ? unlinkedUnits.map((u) => `
              <div class="lme-audit-item">
                <span>Quadra ${esc(extractQuadraUnit(u))} · Lote ${esc(extractLoteUnit(u))}</span>
                ${this.canEdit ? `<button type="button" class="lme-tbtn" style="height:26px;font-size:11px" data-draw-unit="${esc(u.id)}">⬠ Desenhar</button>` : ''}
              </div>
            `).join('')
          : '<div style="font-size:12px;color:#15803d;font-weight:700;padding:6px">✓ Todas as unidades possuem polígono no mapa.</div>';
        listEl.querySelectorAll('[data-draw-unit]').forEach((b) => {
          b.onclick = () => {
            this.pendingDrawUnitId = b.dataset.drawUnit;
            this.setTool('draw');
            this.toast('Clique no mapa para desenhar o polígono desta unidade (Enter ou clique no ponto verde para concluir).');
          };
        });
      } else {
        listEl.innerHTML = areaWarns.length
          ? areaWarns.map((w) => `
              <div class="lme-audit-item warn">
                <span>⚠️ Q${esc(extractQuadraUnit(w.u))}·L${esc(extractLoteUnit(w.u))}: ${w.calc.toFixed(0)}m² (${w.pct > 0 ? '+' : ''}${w.pct}%)</span>
                <button type="button" class="lme-tbtn" style="height:26px;font-size:11px" data-sel-poly="${esc(w.p.id)}">Ver</button>
              </div>
            `).join('')
          : '<div style="font-size:12px;color:#15803d;font-weight:700;padding:6px">✓ Sem divergências de área acima de 10%.</div>';
        listEl.querySelectorAll('[data-sel-poly]').forEach((b) => {
          b.onclick = () => {
            this.selectedPolyId = b.dataset.selPoly;
            this.renderSvg();
            this.renderInspector();
          };
        });
      }
    }

    renderVersions() {
      this.versions = getDevMapVersions(this.dev.id, this.org?.id);
      const countEl = document.getElementById('lmeVerCount');
      if (countEl) countEl.textContent = String(this.versions.length);
      const box = document.getElementById('lmeVersionsList');
      if (!box) return;
      if (!this.versions.length) {
        box.innerHTML = '<div style="font-size:12px;color:#64748b">Nenhuma versão salva ainda.</div>';
        return;
      }
      box.innerHTML = this.versions.map((v) => `
        <div class="lme-ver-item ${v.id === this.state.id ? 'active-ver' : ''}">
          <div>
            <strong>v${v.version_number}</strong> ${v.is_published ? '<span style="color:#15803d;font-weight:800">● Publicada</span>' : ''}
            <div style="font-size:11px;color:#64748b">${esc(v.version_label || 'Versão salva')} · ${(v.polygons || []).length} pol.</div>
          </div>
          ${this.canEdit ? `<button type="button" class="lme-tbtn" style="height:26px;font-size:11px" data-restore-ver="${esc(v.id)}">↩ Restaurar</button>` : ''}
        </div>
      `).join('');

      box.querySelectorAll('[data-restore-ver]').forEach((b) => {
        b.onclick = () => this.rollbackToVersion(b.dataset.restoreVer);
      });
    }

    saveNewVersion(publishNow = null) {
      if (!this.canEdit) return null;
      const all = readAllLocalMaps();
      const devVersions = all.filter((m) => String(m.development_id) === String(this.dev.id));
      const nextVer = devVersions.reduce((mx, v) => Math.max(mx, v.version_number || 0), 0) + 1;
      const labelInput = document.getElementById('lmeVerLabel')?.value?.trim();
      const keepPublished = publishNow === null ? Boolean(this.state.is_published) : Boolean(publishNow);

      // Desmarca is_current (e is_published se esta nova versão for publicada) nas versões antigas sem apagá-las
      for (const m of all) {
        if (String(m.development_id) === String(this.dev.id)) {
          m.is_current = false;
          if (keepPublished) m.is_published = false;
        }
      }

      const unitById = new Map(this.units.map((u) => [String(u.id), u]));
      const enrichedPolys = this.state.polygons.map((p) => {
        const m = computeMetrics(p.coordinates, this.state.map_mode, this.state.scale_meters_per_unit);
        const u = p.unit_id ? unitById.get(String(p.unit_id)) : null;
        return {
          ...p,
          centroid_x: m.cx,
          centroid_y: m.cy,
          bbox_min_x: m.bbox[0],
          bbox_min_y: m.bbox[1],
          bbox_max_x: m.bbox[2],
          bbox_max_y: m.bbox[3],
          calculated_area_m2: m.areaM2,
          area_divergence_pct: calcAreaDivergencePct(m.areaM2, u)
        };
      });

      const snapshot = {
        ...JSON.parse(JSON.stringify(this.state)),
        id: uuid(),
        organization_id: this.org?.id || this.state.organization_id || null,
        development_id: this.dev.id,
        version_number: nextVer,
        version_label: labelInput || `Versão ${nextVer}`,
        is_current: true,
        is_published: keepPublished,
        published_at: keepPublished ? new Date().toISOString() : null,
        polygons: enrichedPolys,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      all.push(snapshot);
      writeAllLocalMaps(all);
      this.state = JSON.parse(JSON.stringify(snapshot));
      if (document.getElementById('lmeVerLabel')) document.getElementById('lmeVerLabel').value = '';
      this.renderAll();
      this.onSaved(snapshot);
      this.toast(`Mapa salvo como versão v${nextVer}${keepPublished ? ' (publicado no espelho)' : ''}.`);
      return snapshot;
    }

    togglePublish() {
      if (!this.canEdit) return;
      const nextPub = !this.state.is_published;
      if (nextPub && !this.state.polygons.some((p) => p.unit_id)) {
        this.toast('Vincule pelo menos 1 polígono a uma unidade antes de publicar o mapa.');
        return;
      }
      if (!this.state.id) {
        this.saveNewVersion(nextPub);
        return;
      }
      const all = readAllLocalMaps();
      for (const m of all) {
        if (String(m.development_id) === String(this.dev.id)) {
          m.is_published = nextPub ? (m.id === this.state.id) : false;
          if (m.is_published) m.published_at = new Date().toISOString();
        }
      }
      writeAllLocalMaps(all);
      this.state.is_published = nextPub;
      this.renderAll();
      this.onSaved(this.state);
      this.toast(nextPub ? `Mapa v${this.state.version_number} publicado no Espelho de Vendas!` : 'Mapa ocultado. O Espelho de Vendas exibirá a visão em Grade.');
    }

    async rollbackToVersion(verId) {
      const target = this.versions.find((v) => v.id === verId);
      if (!target) return;
      if (!confirm(`Restaurar a versão v${target.version_number} como uma nova versão editável? O histórico anterior será mantido.`)) return;
      this.state = JSON.parse(JSON.stringify(target));
      this.state.is_published = false;
      this.baseImageUrl = this.state.base_asset_key ? await loadAssetBlobUrl(this.state.base_asset_key) : null;
      if (document.getElementById('lmeVerLabel')) {
        document.getElementById('lmeVerLabel').value = `Restaurado da v${target.version_number}`;
      }
      this.saveNewVersion(false);
    }

    openPublicPreview() {
      const existing = document.getElementById('lmePreviewModal');
      if (existing) existing.remove();

      const pm = document.createElement('div');
      pm.className = 'lme-preview-modal';
      pm.id = 'lmePreviewModal';
      pm.innerHTML = `
        <div class="lme-preview-head">
          <div>
            <strong>👁️ Pré-visualização Pública do Mapa — ${esc(this.dev.name)}</strong>
            <span style="font-size:12px;color:#94a3b8;margin-left:10px">Exibe apenas unidade, área, valor e situação (zero dados pessoais)</span>
          </div>
          <button type="button" class="lme-tbtn" id="lmeBtnClosePreview">✕ Fechar prévia</button>
        </div>
        <div class="lme-preview-body">
          <div id="lmePreviewHost"></div>
        </div>
      `;
      document.body.appendChild(pm);
      document.getElementById('lmeBtnClosePreview').onclick = () => pm.remove();

      if (window.__CALCULAR_LOT_MAP_CLASS__) {
        const previewViewer = new window.__CALCULAR_LOT_MAP_CLASS__();
        previewViewer.init(document.getElementById('lmePreviewHost'), {
          extractQuadra: extractQuadraUnit,
          extractLote: extractLoteUnit,
          prefixLabel: (lbl, v) => (v ? `${lbl} ${v}` : ''),
          getDevLabels: () => ({ blockLabel: this.dev.block_label || 'Quadra', unitLabel: this.dev.unit_label || 'Lote' }),
          formatUnitDisplay: (u) => {
            const q = extractQuadraUnit(u), l = extractLoteUnit(u);
            return {
              blockLabel: this.dev.block_label || 'Quadra',
              unitLabel: this.dev.unit_label || 'Lote',
              quadraFormatted: `Quadra ${q}`,
              loteFormatted: `Lote ${l}`,
              fullLabel: `Quadra ${q} · Lote ${l}`
            };
          },
          formatRemainingTime: () => null,
          labelCategory: { lote: 'Lote / Terreno', apartamento: 'Apartamento', casa: 'Casa' },
          openInterestModal: () => this.toast('Pré-visualização: no espelho público este botão abre o formulário "Tenho Interesse".'),
          openLightbox: () => {}
        });
        previewViewer.setData(this.dev, this.units, this.units, {
          customMap: { ...this.state, base_image_url: this.baseImageUrl },
          commercialTerms: this.commercialTerms
        });
      } else {
        document.getElementById('lmePreviewHost').innerHTML = '<div style="padding:20px;color:#475569">Motor de visualização carregando...</div>';
      }
    }
  }

  window.__CALCULAR_MAP_EDITOR__ = {
    open(opts) {
      const editor = new DevelopmentMapEditor(opts);
      editor.open();
      return editor;
    },
    getDevMapVersions,
    getPublishedDevMap,
    hasAnyDevMapConfig,
    loadAssetBlobUrl,
    // Helpers expostos para testes unitários/E2E
    parsers: { parseGeoJsonText, parseKmlText, parseSvgText, parseDxfText, autoLinkPolygonsToUnits }
  };
})();
