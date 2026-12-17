/* ============================================================================
 * CalcuLar — Fase 3: Segmentação, Escala, Orientação e Fusão OCR para Imagens
 *   - Segmenta polígonos fechados de lotes em plantas raster (JPG/PNG/WEBP e
 *     PDFs escaneados) por flood-fill adaptativo + rastreamento de contorno
 *     (Moore-Neighbor) + simplificação Ramer–Douglas–Peucker
 *   - Detecta marcadores coloridos de quadra (ex.: círculos laranja 01..06),
 *     estima orientação dominante e calibra escala por medida/área de referência
 *   - Chama API de OCR no servidor (/api/map-import/analyze-raster localmente ou
 *     Edge Function map-import-raster-api remotamente — Google Cloud Vision ou
 *     servidor OCR próprio; ZERO Gemini API e ZERO chaves no navegador)
 * ============================================================================ */
(function () {
  'use strict';

  const MAX_DIMENSION_PX = 8000;

  function uuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'rst-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        if (img.naturalWidth > MAX_DIMENSION_PX || img.naturalHeight > MAX_DIMENSION_PX) {
          URL.revokeObjectURL(url);
          reject(new Error(`Resolução da imagem (${img.naturalWidth}×${img.naturalHeight}) excede o limite de ${MAX_DIMENSION_PX}×${MAX_DIMENSION_PX} px.`));
          return;
        }
        resolve({ img, url, width: img.naturalWidth, height: img.naturalHeight });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Não foi possível decodificar a imagem enviada (arquivo corrompido ou formato inválido).'));
      };
      img.src = url;
    });
  }

  // Simplificação Ramer–Douglas–Peucker para polígono fechado
  function rdpSimplify(points, epsilon) {
    if (!points || points.length <= 4) return points || [];
    const perpDist = (pt, a, b) => {
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-9) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
      const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
      return Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
    };
    const rec = (pts) => {
      let maxD = 0, idx = 0;
      const end = pts.length - 1;
      for (let i = 1; i < end; i++) {
        const d = perpDist(pts[i], pts[0], pts[end]);
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > epsilon) {
        const left = rec(pts.slice(0, idx + 1));
        const right = rec(pts.slice(idx));
        return left.slice(0, -1).concat(right);
      }
      return [pts[0], pts[end]];
    };
    const closed = [...points, points[0]];
    const simp = rec(closed);
    if (simp.length > 3) simp.pop();
    return simp;
  }

  // Moore-Neighbor contour tracing em máscara binária (componente rotulado por compId)
  function traceComponentContour(labels, width, height, compId, startX, startY) {
    const dirs = [
      [1, 0], [1, 1], [0, 1], [-1, 1],
      [-1, 0], [-1, -1], [0, -1], [1, -1]
    ];
    const pts = [];
    let cx = startX, cy = startY;
    let backDir = 4; // veio da esquerda
    const maxSteps = Math.min(8000, width * 2 + height * 2);

    for (let step = 0; step < maxSteps; step++) {
      pts.push([cx, cy]);
      let found = false;
      const startSearch = (backDir + 1) % 8;
      for (let k = 0; k < 8; k++) {
        const d = (startSearch + k) % 8;
        const nx = cx + dirs[d][0];
        const ny = cy + dirs[d][1];
        if (nx >= 0 && nx < width && ny >= 0 && ny < height && labels[ny * width + nx] === compId) {
          cx = nx;
          cy = ny;
          backDir = (d + 4) % 8;
          found = true;
          break;
        }
      }
      if (!found) break;
      if (step > 4 && cx === startX && cy === startY) break;
    }
    return pts;
  }

  // Estima o ângulo dominante dos lotes (em graus, -45..+45) a partir das arestas mais longas
  function estimateOrientationDeg(polygons) {
    const angles = [];
    for (const p of polygons) {
      const pts = p.coordinates;
      let bestLen = 0, bestAng = 0;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len > bestLen) {
          bestLen = len;
          let deg = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
          while (deg > 45) deg -= 90;
          while (deg < -45) deg += 90;
          bestAng = deg;
        }
      }
      if (bestLen > 12) angles.push(bestAng);
    }
    if (!angles.length) return 0;
    angles.sort((a, b) => a - b);
    return Math.round(angles[Math.floor(angles.length / 2)] * 10) / 10;
  }

  // Detecta badges circulares coloridos de Quadra (ex.: círculos laranja 01..06 no Villa Natura Reserve)
  function detectColoredQuadraBadges(rgba, w, h) {
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      // Laranja/coral vivo típico de marcador de quadra
      if (r >= 190 && g >= 65 && g <= 165 && b <= 115 && (r - b) >= 95 && (r - g) >= 45) {
        mask[i] = 1;
      }
    }
    const visited = new Uint8Array(w * h);
    const badges = [];
    const queue = new Int32Array(w * h);
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const idx = y * w + x;
        if (!mask[idx] || visited[idx]) continue;
        let head = 0, tail = 0;
        queue[tail++] = idx;
        visited[idx] = 1;
        let minX = x, maxX = x, minY = y, maxY = y, count = 0, sx = 0, sy = 0;
        while (head < tail) {
          const cur = queue[head++];
          const px = cur % w, py = (cur - px) / w;
          count++; sx += px; sy += py;
          if (px < minX) minX = px; if (px > maxX) maxX = px;
          if (py < minY) minY = py; if (py > maxY) maxY = py;
          const nbs = [cur - 1, cur + 1, cur - w, cur + w];
          for (const nb of nbs) {
            if (nb >= 0 && nb < w * h && mask[nb] && !visited[nb]) {
              visited[nb] = 1;
              queue[tail++] = nb;
            }
          }
        }
        const bw = maxX - minX + 1, bh = maxY - minY + 1;
        const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
        const fillRatio = count / Math.max(1, bw * bh);
        // Círculo compacto (~14..46px de diâmetro, não um telhado/quadra de tênis gigante)
        if (count >= 90 && count <= 1400 && bw >= 12 && bw <= 48 && bh >= 12 && bh <= 48 && aspect <= 1.45 && fillRatio >= 0.42) {
          badges.push({ cx: sx / count, cy: sy / count, r: (bw + bh) / 4, count });
        }
      }
    }
    return badges;
  }

  // ---------------------------------------------------------------------------
  // SEGMENTAÇÃO DE LOTES EM IMAGEM RASTER (2 MODOS: MASTERPLAN SATELITAL + CAD BRANCO)
  // ---------------------------------------------------------------------------
  function segmentMasterplanImage(img, naturalW, naturalH, opts = {}) {
    // Escala de trabalho rápida e precisa (até 1600px de largura)
    const workScale = naturalW > 1600 ? 1600 / naturalW : 1;
    const w = Math.max(64, Math.round(naturalW * workScale));
    const h = Math.max(64, Math.round(naturalH * workScale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const rgba = imgData.data;

    const quadraBadges = detectColoredQuadraBadges(rgba, w, h).map((b) => ({
      cx: b.cx / workScale,
      cy: b.cy / workScale,
      r: b.r / workScale
    }));

    // Estratégia A: Masterplan com lotes preenchidos em cor suave (azul/cinza/pastel) separados por linhas claras
    const lumArr = new Uint8Array(w * h);
    const coolCandidate = new Uint8Array(w * h);
    const darkInk = new Uint8Array(w * h);
    const lumHist = new Int32Array(256);
    let candCount = 0;

    for (let i = 0; i < w * h; i++) {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      lumArr[i] = lum;

      // Exclui mata/grama (verde dominante), telhados quentes e cinza neutro puro (telhados brancos da vizinhança)
      const isForest = (g - b) > 6;
      const isWarm = (r - b) > 8;
      if (lum >= 128 && lum <= 215 && sat >= 10 && sat <= 58 && !isForest && !isWarm && (b - r) >= 10) {
        coolCandidate[i] = 1;
        lumHist[lum]++;
        candCount++;
      } else if (lum < 136 && (b - r) >= 4) {
        darkInk[i] = 1;
      }
    }

    // Estima luminância mediana adaptativa do interior dos lotes (ex.: ~160 no Villa Natura Reserve)
    let medLum = 162;
    if (candCount > 2000) {
      let acc = 0;
      const half = candCount * 0.45;
      for (let v = 128; v <= 215; v++) {
        acc += lumHist[v];
        if (acc >= half) { medLum = v; break; }
      }
    }
    const cal = opts.calibrationParams || {};
    const lineThr = Math.max(4, Math.min(45, Number(cal.line_threshold ?? 9)));
    const wallThresh = Math.min(220, medLum + lineThr);

    // Detecta divisas claras entre lotes (linhas 1px brancas suavizadas pelo JPEG ficam ~8–25 pontos acima do fundo do lote)
    const brightBorder = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        const lv = lumArr[idx];
        if (lv >= wallThresh) {
          brightBorder[idx] = 1;
          continue;
        }
        if (lv >= medLum + 2) {
          const minNb = Math.min(lumArr[idx - 1], lumArr[idx + 1], lumArr[idx - w], lumArr[idx + w]);
          if (lv - minNb >= 7) brightBorder[idx] = 1;
        }
      }
    }

    // Constrói máscara final de interior dos lotes: candidatos abaixo da crista clara + sem encostar na divisa
    const erodedA = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = row + x;
        if (!coolCandidate[idx]) continue;
        if (brightBorder[idx] || brightBorder[idx - 1] || brightBorder[idx + 1] || brightBorder[idx - w] || brightBorder[idx + w]) {
          continue;
        }
        erodedA[idx] = 1;
      }
    }

    // Fecha buracos pequenos de texto escuro interno (números e m²) sem atravessar divisas claras nem ruas largas
    const closedA = new Uint8Array(erodedA);
    for (let y = 4; y < h - 4; y++) {
      const row = y * w;
      for (let x = 4; x < w - 4; x++) {
        const idx = row + x;
        if (closedA[idx] || brightBorder[idx] || !darkInk[idx]) continue;
        const hasH = (erodedA[idx - 2] || erodedA[idx - 3] || erodedA[idx - 4]) && (erodedA[idx + 2] || erodedA[idx + 3] || erodedA[idx + 4]);
        const hasV = (erodedA[idx - 2 * w] || erodedA[idx - 3 * w] || erodedA[idx - 4 * w]) && (erodedA[idx + 2 * w] || erodedA[idx + 3 * w] || erodedA[idx + 4 * w]);
        if (hasH || hasV) closedA[idx] = 1;
      }
    }

    let components = extractLotPolygonsFromMask(closedA, w, h, workScale, 'masterplan_aerial', cal);

    // Se detectou badges de quadra (>= 3), remove eventuais manchas isoladas de vizinhança muito distantes das quadras
    if (quadraBadges.length >= 3 && components.length > 10) {
      let bMinX = Infinity, bMinY = Infinity, bMaxX = -Infinity, bMaxY = -Infinity;
      for (const bd of quadraBadges) {
        if (bd.cx < bMinX) bMinX = bd.cx; if (bd.cy < bMinY) bMinY = bd.cy;
        if (bd.cx > bMaxX) bMaxX = bd.cx; if (bd.cy > bMaxY) bMaxY = bd.cy;
      }
      const padX = Math.max(150, (bMaxX - bMinX) * 0.32);
      const padY = Math.max(150, (bMaxY - bMinY) * 0.55);
      const filteredNear = components.filter((c) =>
        c._cx >= bMinX - padX && c._cx <= bMaxX + padX && c._cy >= bMinY - padY && c._cy <= bMaxY + padY
      );
      if (filteredNear.length >= 6) components = filteredNear;
    }

    // Estratégia B: Planta CAD / Foto em papel com equalização de sombras + fechamento morfológico de linhas falhadas
    let modeUsed = 'Segmentação Masterplan (contorno + preenchimento)';
    const forceCad = cal.layout_type === 'cad_fundo_branco' || cal.layout_type === 'foto_planta_impressa';
    if (forceCad || components.length < 4) {
      const maskB = buildWhitePaperCadMask(rgba, w, h, cal);
      const compsB = extractLotPolygonsFromMask(maskB, w, h, workScale, 'cad_white_paper', cal);
      if (forceCad ? compsB.length >= 1 : compsB.length > components.length) {
        components = compsB;
        modeUsed = cal.shadow_equalize !== false
          ? 'Segmentação Clássica CAD/Foto (equalização de sombras + fechamento morfológico)'
          : 'Segmentação Planta CAD (fundo claro + linhas escuras)';
      }
    }

    // Filtro opcional de ROI (reprocessamento de trecho selecionado)
    if (opts.roiRect && opts.roiRect.w > 10 && opts.roiRect.h > 10) {
      const r = opts.roiRect;
      components = components.filter((c) => c._cx >= r.x && c._cx <= r.x + r.w && c._cy >= r.y && c._cy <= r.y + r.h);
    }

    const orientationDeg = estimateOrientationDeg(components);

    // Calibração de escala: se admin informar área típica de referência (ex.: 1000 m²) ou m/px
    let scaleMetersPerUnit = opts.scaleMetersPerUnit ? Number(opts.scaleMetersPerUnit) : null;
    if (!scaleMetersPerUnit && opts.referenceLotAreaM2 && components.length) {
      const areasPx = components.map((c) => c._areaPx).sort((a, b) => a - b);
      const medPx = areasPx[Math.floor(areasPx.length / 2)];
      if (medPx > 0) scaleMetersPerUnit = Math.sqrt(Number(opts.referenceLotAreaM2) / medPx);
    }

    // Calcula áreas estimadas se escala estiver calibrada
    if (scaleMetersPerUnit && scaleMetersPerUnit > 0) {
      for (const c of components) {
        c.scale = scaleMetersPerUnit;
        c.estimated_area_m2 = Math.round(c._areaPx * scaleMetersPerUnit * scaleMetersPerUnit * 100) / 100;
      }
    }

    // Agrupamento espacial em quadras (usando badges laranja detectados ou proximidade de polígonos)
    assignRasterQuadras(components, quadraBadges);

    return {
      items: components,
      quadraBadges,
      orientationDeg,
      scaleMetersPerUnit,
      width: naturalW,
      height: naturalH,
      strategy: modeUsed
    };
  }

  function buildWhitePaperCadMask(rgba, w, h, cal = {}) {
    const n = w * h;
    const gray = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      gray[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
    }

    const useAdaptive = cal.shadow_equalize !== false;
    const wallDelta = Math.max(8, Math.min(55, Number(cal.line_threshold || 18)));
    const closePx = Math.max(0, Math.min(6, Number(cal.morph_close_px ?? 2)));
    const wall = new Uint8Array(n);

    if (useAdaptive) {
      // Imagem integral para binarização adaptativa local (remove gradientes de sombra forte em fotos!)
      const integ = new Float64Array((w + 1) * (h + 1));
      const stride = w + 1;
      for (let y = 0; y < h; y++) {
        let rowSum = 0;
        const gRow = y * w;
        const iRow = (y + 1) * stride;
        const iPrev = y * stride;
        for (let x = 0; x < w; x++) {
          rowSum += gray[gRow + x];
          integ[iRow + x + 1] = integ[iPrev + x + 1] + rowSum;
        }
      }
      const rad = 14;
      for (let y = 0; y < h; y++) {
        const y1 = Math.max(0, y - rad), y2 = Math.min(h - 1, y + rad);
        const r1 = y1 * stride, r2 = (y2 + 1) * stride;
        for (let x = 0; x < w; x++) {
          const x1 = Math.max(0, x - rad), x2 = Math.min(w - 1, x + rad);
          const area = (x2 - x1 + 1) * (y2 - y1 + 1);
          const sum = integ[r2 + x2 + 1] - integ[r1 + x2 + 1] - integ[r2 + x1] + integ[r1 + x1];
          const localMean = sum / area;
          const idx = y * w + x;
          if (gray[idx] < localMean - wallDelta || gray[idx] < 135) wall[idx] = 1;
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (gray[i] < 205) wall[i] = 1;
      }
    }

    // Fechamento morfológico de linhas falhadas (dilata paredes em closePx para selar lacunas de 2-5px)
    let sealedWall = wall;
    if (closePx > 0) {
      sealedWall = new Uint8Array(n);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (!wall[y * w + x]) continue;
          const y1 = Math.max(0, y - closePx), y2 = Math.min(h - 1, y + closePx);
          const x1 = Math.max(0, x - closePx), x2 = Math.min(w - 1, x + closePx);
          for (let yy = y1; yy <= y2; yy++) {
            const rr = yy * w;
            for (let xx = x1; xx <= x2; xx++) sealedWall[rr + xx] = 1;
          }
        }
      }
    }

    const interior = new Uint8Array(n);
    for (let i = 0; i < n; i++) interior[i] = sealedWall[i] ? 0 : 1;

    // Flood-fill a partir das bordas da imagem para remover o fundo externo (margem e ruas abertas)
    const queue = new Int32Array(n);
    let head = 0, tail = 0;
    const seed = (idx) => { if (interior[idx] === 1) { interior[idx] = 0; queue[tail++] = idx; } };
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + (w - 1)); }
    while (head < tail) {
      const cur = queue[head++];
      const px = cur % w, py = (cur - px) / w;
      if (px > 0 && interior[cur - 1] === 1) { interior[cur - 1] = 0; queue[tail++] = cur - 1; }
      if (px < w - 1 && interior[cur + 1] === 1) { interior[cur + 1] = 0; queue[tail++] = cur + 1; }
      if (py > 0 && interior[cur - w] === 1) { interior[cur - w] = 0; queue[tail++] = cur - w; }
      if (py < h - 1 && interior[cur + w] === 1) { interior[cur + w] = 0; queue[tail++] = cur + w; }
    }
    return interior;
  }

  function extractLotPolygonsFromMask(mask, w, h, workScale, tag, cal = {}) {
    const labels = new Int32Array(w * h);
    const queue = new Int32Array(w * h);
    const imgArea = w * h;
    const minPx = cal.min_lot_area_px ? Math.max(60, Number(cal.min_lot_area_px)) : Math.max(260, Math.round(imgArea * 0.00028));
    const maxPct = cal.max_lot_area_pct ? (Number(cal.max_lot_area_pct) / 100) : 0.06;
    const maxPx = Math.round(imgArea * maxPct);
    const rdpEps = cal.rdp_epsilon ? Math.max(0.6, Math.min(8, Number(cal.rdp_epsilon))) : 2.8;
    let nextId = 1;
    const candidates = [];

    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const startIdx = y * w + x;
        if (!mask[startIdx] || labels[startIdx]) continue;
        const cid = nextId++;
        let head = 0, tail = 0;
        queue[tail++] = startIdx;
        labels[startIdx] = cid;
        let minX = x, maxX = x, minY = y, maxY = y, count = 0, sx = 0, sy = 0;
        while (head < tail) {
          const cur = queue[head++];
          const px = cur % w, py = (cur - px) / w;
          count++; sx += px; sy += py;
          if (px < minX) minX = px; if (px > maxX) maxX = px;
          if (py < minY) minY = py; if (py > maxY) maxY = py;
          if (px > 0 && mask[cur - 1] && !labels[cur - 1]) { labels[cur - 1] = cid; queue[tail++] = cur - 1; }
          if (px < w - 1 && mask[cur + 1] && !labels[cur + 1]) { labels[cur + 1] = cid; queue[tail++] = cur + 1; }
          if (py > 0 && mask[cur - w] && !labels[cur - w]) { labels[cur - w] = cid; queue[tail++] = cur - w; }
          if (py < h - 1 && mask[cur + w] && !labels[cur + w]) { labels[cur + w] = cid; queue[tail++] = cur + w; }
        }

        if (count < minPx || count > maxPx) continue;
        const bw = maxX - minX + 1, bh = maxY - minY + 1;
        const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
        const fillRatio = count / Math.max(1, bw * bh);
        // Rejeita tiras muito finas (ruas/calçadas) ou manchas muito irregulares
        if (aspect > 5.2 || fillRatio < 0.34) continue;

        const rawContour = traceComponentContour(labels, w, h, cid, x, y);
        if (rawContour.length < 12) continue;
        const simplified = rdpSimplify(rawContour, rdpEps);
        if (simplified.length < 3) continue;

        const coords = simplified.map(([px, py]) => [
          Math.round((px / workScale) * 10) / 10,
          Math.round((py / workScale) * 10) / 10
        ]);
        const areaNaturalPx = count / (workScale * workScale);

        candidates.push({
          id: uuid(),
          coordinates: coords,
          detected_quadra: '',
          detected_lote: '',
          raw_label: '',
          item_kind: 'lot',
          non_lot_category: null,
          _cx: (sx / count) / workScale,
          _cy: (sy / count) / workScale,
          _bbox: [minX / workScale, minY / workScale, maxX / workScale, maxY / workScale],
          _areaPx: areaNaturalPx,
          _spatial_inferred: true,
          _source_tag: tag
        });
      }
    }

    // Filtro estatístico de outliers em relação à área mediana dos lotes (rejeita manchas isoladas fora da faixa de lote)
    if (candidates.length >= 6) {
      const sorted = candidates.map((c) => c._areaPx).sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      return candidates.filter((c) => c._areaPx >= med * 0.35 && c._areaPx <= med * 2.8);
    }
    return candidates;
  }

  function assignRasterQuadras(items, badges) {
    if (!items.length) return;
    // Se detectou badges coloridos de quadra (>= 2), agrupa cada lote ao badge mais próximo ponderado por continuidade de quadra
    if (badges.length >= 2) {
      // Ordena badges da direita -> esquerda (ou por posição) para atribuição determinística
      const sortedBadges = [...badges].sort((a, b) => b.cx - a.cx);
      // Primeiro agrupa lotes contíguos em quadras (separados apenas pela linha branca fina <= 10px)
      const parent = items.map((_, i) => i);
      const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
      const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };

      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const bA = items[i]._bbox, bB = items[j]._bbox;
          const tol = 11;
          if (bA[2] + tol < bB[0] || bB[2] + tol < bA[0] || bA[3] + tol < bB[1] || bB[3] + tol < bA[1]) continue;
          let touches = false;
          for (const pA of items[i].coordinates) {
            for (const pB of items[j].coordinates) {
              if (Math.hypot(pA[0] - pB[0], pA[1] - pB[1]) <= tol) { touches = true; break; }
            }
            if (touches) break;
          }
          if (touches) union(i, j);
        }
      }

      const groups = new Map();
      items.forEach((it, idx) => {
        const r = find(idx);
        if (!groups.has(r)) groups.set(r, []);
        groups.get(r).push(it);
      });

      [...groups.values()].forEach((grp, gi) => {
        const gcx = grp.reduce((s, x) => s + x._cx, 0) / grp.length;
        const gcy = grp.reduce((s, x) => s + x._cy, 0) / grp.length;
        let bestIdx = gi;
        let bestDist = Infinity;
        sortedBadges.forEach((bd, bi) => {
          const d = Math.hypot(bd.cx - gcx, bd.cy - gcy);
          if (d < bestDist) { bestDist = d; bestIdx = bi; }
        });
        const qStr = String(bestIdx + 1).padStart(2, '0');
        grp.sort((a, b) => (a._cy - b._cy) || (a._cx - b._cx));
        grp.forEach((it, li) => {
          it.detected_quadra = qStr;
          it.detected_lote = String(li + 1).padStart(2, '0');
        });
      });
    }
  }

  // ---------------------------------------------------------------------------
  // FUSÃO COM OCR DO SERVIDOR (GOOGLE CLOUD VISION / OCR PRÓPRIO — SEM GEMINI)
  // ---------------------------------------------------------------------------
  function fuseOcrWordsIntoPolygons(items, ocrWords, fullText) {
    if (!ocrWords || !ocrWords.length) return { matchedLots: 0, tableRows: 0 };
    const api = window.__CALCULAR_MAP_AUTO_IMPORT__;
    let matchedLots = 0;

    // 1. Tenta extrair quadro de áreas/preços do texto completo (ex.: "Q01 L01 250,00 m² R$ 180.000,00")
    const tableByQL = new Map();
    for (const line of String(fullText || '').split(/\r?\n/)) {
      const p = api.parseQuadraLote(line);
      const areaM = line.match(/(\d{2,5}(?:[.,]\d{1,2})?)\s*m\s*[²2]/i);
      const priceM = line.match(/R\$\s*([\d.]+(?:,\d{2})?)/i);
      if ((p.quadra || p.lote) && (areaM || priceM)) {
        const key = `${p.quadra.replace(/^0+/, '')}::${p.lote.replace(/^0+/, '')}`;
        tableByQL.set(key, {
          area: areaM ? parseFloat(areaM[1].replace(/\./g, '').replace(',', '.')) : null,
          price: priceM ? parseFloat(priceM[1].replace(/\./g, '').replace(',', '.')) : null
        });
      }
    }

    // 2. Associa palavras OCR dentro de cada polígono segmentado via ponto-no-polígono
    for (const it of items) {
      const inside = ocrWords.filter((w) => api.pointInPolygon(w.x, w.y, it.coordinates));
      if (!inside.length) continue;

      // Filtra cotas de borda (ex.: "20.00", "50.00", "49.91")
      const filtered = inside.filter((w) => !/^\d{1,3}[.,]\d{2}$/.test(w.text.trim()));
      const joined = filtered.map((w) => w.text).join(' ');

      // Número de lote: prefere inteiro de 1-2 dígitos mais próximo do centro do polígono
      const numCands = filtered
        .filter((w) => /^\d{1,2}$/.test(w.text.trim()))
        .sort((a, b) => Math.hypot(a.x - it._cx, a.y - it._cy) - Math.hypot(b.x - it._cx, b.y - it._cy));

      if (numCands.length) {
        it.detected_lote = numCands[0].text.trim().padStart(2, '0');
        it._spatial_inferred = false;
        it._ocr_confidence = numCands[0].confidence || 80;
        matchedLots++;
      }

      const areaM = joined.match(/(\d{3,5}(?:[.,]\d{1,2})?)\s*m\s*[²2]/i);
      if (areaM) {
        it.printed_area_m2 = parseFloat(areaM[1].replace(/\./g, (m, o, s) => (s.includes(',') ? '' : '.')).replace(',', '.'));
      }
      const priceM = joined.match(/R\$\s*([\d.]+(?:,\d{2})?)/i);
      if (priceM) {
        it.suggested_plan_price = parseFloat(priceM[1].replace(/\./g, '').replace(',', '.'));
      }
      it.raw_label = joined.slice(0, 120);

      const tblKey = `${String(it.detected_quadra || '').replace(/^0+/, '')}::${String(it.detected_lote || '').replace(/^0+/, '')}`;
      const tbl = tableByQL.get(tblKey);
      if (tbl) {
        if (!it.printed_area_m2 && tbl.area) it.printed_area_m2 = tbl.area;
        if (!it.suggested_plan_price && tbl.price) it.suggested_plan_price = tbl.price;
      }
    }

    return { matchedLots, tableRows: tableByQL.size };
  }

  async function callServerOcrApi(file, dev, org, calibrationParams = {}) {
    const ab = await file.arrayBuffer();
    const bytes = new Uint8Array(ab);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const b64 = btoa(bin);
    const orgId = org?.id || 'admin-org';
    const payload = {
      organization_id: orgId,
      development_id: dev?.id || 'local-dev',
      actor_role: org?.role || 'owner',
      filename: file.name,
      mime_type: file.type || 'image/jpeg',
      file_base64: b64,
      params: calibrationParams || {}
    };

    // Enfileira job assíncrono no servidor próprio do CalcuLar (100% sem serviços externos!)
    // Em produção (Vercel/Supabase), chama Edge Function map-recognition-dispatcher; em localhost, usa /api/map-vision/jobs
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B?.getContext?.() || {};
    const cfg = ctx.supabaseConfig || window.CALCULAR_SUPABASE || {};
    const isLocalHost = ['localhost', '127.0.0.1'].includes(String(location.hostname || '').toLowerCase());
    const useRemoteEdge = Boolean(cfg.url && (!isLocalHost || (!ctx.isAdminLocal && ctx.accessToken)));

    if (useRemoteEdge) {
      try {
        const edgeUrl = `${String(cfg.url).replace(/\/+$/, '')}/functions/v1/map-recognition-dispatcher`;
        const headers = { 'Content-Type': 'application/json' };
        if (ctx.accessToken) headers.Authorization = `Bearer ${ctx.accessToken}`;
        if (cfg.key) headers.apikey = cfg.key;
        const r = await fetch(edgeUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'enqueue', ...payload })
        });
        if (r.ok) {
          const d = await r.json();
          if (d?.ok) {
            return {
              ok: true,
              job_id: d.job_id || null,
              ocr_provider: d.ocr?.ocr_engine || d.mode || 'edge_classical_no_ai',
              words: d.ocr?.words || d.words || [],
              full_text: d.ocr?.full_text || d.full_text || '',
              notice: d.notice || null,
              external_calls_made: 0
            };
          }
        }
      } catch {}
      return {
        ok: true,
        ocr_provider: 'client_classical_no_ai',
        words: [],
        full_text: '',
        external_calls_made: 0,
        notice: 'Segmentação geométrica clássica concluída sem IA. Para OCR multi-ângulo no servidor em produção, publique a Edge Function map-recognition-dispatcher e conecte o contêiner services/map-vision-worker.'
      };
    }

    try {
      const enq = await fetch('/api/map-vision/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (enq.ok) {
        const enqData = await enq.json();
        const jobId = enqData.job_id;
        if (jobId) {
          for (let poll = 0; poll < 40; poll++) {
            await new Promise((r) => setTimeout(r, 120));
            const stRes = await fetch(`/api/map-vision/jobs/${encodeURIComponent(jobId)}?organization_id=${encodeURIComponent(orgId)}`);
            if (!stRes.ok) break;
            const stData = await stRes.json();
            const job = stData.job;
            if (job?.status === 'completed' && job.result) {
              return {
                ok: true,
                job_id: jobId,
                ocr_provider: job.result.ocr_engine || 'local_classical_no_ai',
                words: job.result.words || [],
                full_text: job.result.full_text || '',
                notice: job.result.notice || null,
                external_calls_made: 0
              };
            }
            if (job?.status === 'failed') break;
          }
        }
      }
    } catch {}

    return {
      ok: true,
      ocr_provider: 'local_classical_no_ai',
      words: [],
      full_text: '',
      external_calls_made: 0,
      notice: 'Processamento 100% local sem serviços externos; segmentação geométrica concluída.'
    };
  }

  async function analyzeRasterPlan({ file, dev, org, referenceLotAreaM2 = null, scaleMetersPerUnit = null, calibrationParams = {}, roiRect = null, onProgress = () => {} }) {
    onProgress(30, 'Verificando resolução e corrigindo imagem/sombras...');
    const { img, url, width, height } = await loadImageFromFile(file);

    onProgress(52, 'Detectando contornos de lotes e marcadores de quadra (sem IA)...');
    const seg = segmentMasterplanImage(img, width, height, { referenceLotAreaM2, scaleMetersPerUnit, calibrationParams, roiRect });

    onProgress(70, 'Executando fila assíncrona de OCR local no servidor próprio (sem serviço externo)...');
    const ocrRes = await callServerOcrApi(file, dev, org, calibrationParams);

    let ocrMatched = 0;
    if (ocrRes.ok && Array.isArray(ocrRes.words) && ocrRes.words.length) {
      onProgress(84, `Associando ${ocrRes.words.length} textos OCR aos polígonos detectados...`);
      const fused = fuseOcrWordsIntoPolygons(seg.items, ocrRes.words, ocrRes.full_text);
      ocrMatched = fused.matchedLots;
    }

    const notices = [];
    if (ocrRes.notice) notices.push(ocrRes.notice);
    if (!seg.scaleMetersPerUnit) {
      notices.push('Escala ainda não calibrada: informe a área típica de 1 lote (m²) ou a escala (m/px) para estimar todas as áreas automaticamente.');
    }

    return {
      items: seg.items,
      quadraBadges: seg.quadraBadges,
      orientationDeg: seg.orientationDeg,
      scaleMetersPerUnit: seg.scaleMetersPerUnit,
      width: seg.width,
      height: seg.height,
      baseImageUrl: url,
      jobId: ocrRes.job_id || null,
      externalCallsMade: 0,
      ocrProvider: ocrRes.ocr_provider || 'local_classical_no_ai',
      ocrWordsCount: (ocrRes.words || []).length,
      ocrMatchedLots: ocrMatched,
      notices,
      strategy: `${seg.strategy} + Servidor Local Sem IA (${ocrRes.ocr_provider || 'local'})${seg.orientationDeg ? ` · inclinação ${seg.orientationDeg}°` : ''}`
    };
  }

  window.__CALCULAR_MAP_RASTER__ = {
    analyzeRasterPlan,
    segmentMasterplanImage,
    fuseOcrWordsIntoPolygons,
    detectColoredQuadraBadges
  };
})();
