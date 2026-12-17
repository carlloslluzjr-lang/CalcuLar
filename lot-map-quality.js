/* ============================================================================
 * CalcuLar — Fase 2: Verificação Automática de Qualidade de Planta (Sem IA)
 * Avalia imagens (JPG, PNG, WEBP) e PDFs ANTES de gastar processamento:
 *   - Imagens: resolução, nitidez (variância do Laplaciano), contraste,
 *     uniformidade de iluminação (sombras/reflexos), inclinação/perspectiva,
 *     bordas cortadas e presença de moiré.
 *   - PDFs: bloqueio de conteúdo ativo (/JavaScript, /OpenAction, /Launch),
 *     classificação (vetorial / escaneado / misto), contagem de páginas e
 *     resolução efetiva das imagens embutidas.
 *   - Nota clara: Ótima | Boa | Fraca | Insuficiente + orientações práticas.
 * ============================================================================ */
(function () {
  'use strict';

  const MAX_FILE_BYTES = 50 * 1024 * 1024;
  const MAX_PDF_PAGES = 20;
  const MIN_RECOMMENDED_WIDTH = 1400;
  const MIN_ACCEPTABLE_WIDTH = 900;

  const CAPTURE_TIPS = [
    'Tire a foto de frente e de cima (paralela à planta), sem inclinar o celular.',
    'Use iluminação uniforme, sem sombras de braço/celular e sem reflexo de lâmpada ou plástico.',
    'Mantenha a planta plana e inteira no enquadramento, sem cortar quadras ou a legenda.',
    'Prefira resolução alta (mínimo 1.400 px de largura) ou, melhor ainda, o PDF vetorial original do projeto.'
  ];

  function detectMagicType(bytes, fileName) {
    const ext = String(fileName || '').toLowerCase().split('.').pop();
    if (bytes.length < 4) return { ok: false, error: 'Arquivo vazio ou corrompido.' };
    // Bloqueia executáveis Windows/ELF/Mach-O disfarçados
    if ((bytes[0] === 0x4d && bytes[1] === 0x5a) || (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46)) {
      return { ok: false, error: 'Arquivo executável bloqueado por segurança.' };
    }
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return { ok: true, kind: 'pdf' };
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { ok: true, kind: 'image', mime: 'image/png' };
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ok: true, kind: 'image', mime: 'image/jpeg' };
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes.length > 12 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      return { ok: true, kind: 'image', mime: 'image/webp' };
    }
    if (['svg', 'geojson', 'json', 'kml', 'kmz', 'zip', 'dxf'].includes(ext)) {
      return { ok: true, kind: 'vector', ext };
    }
    if (ext === 'dwg') {
      return { ok: false, error: 'DWG binário não é suportado diretamente (licença GPL). Exporte para DXF ou PDF vetorial no CAD.' };
    }
    return { ok: false, error: `Formato não suportado ou assinatura de arquivo inválida (${ext || 'desconhecido'}).` };
  }

  function decodeImageToCanvas(file, maxAnalysisDim = 1200) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const origW = img.naturalWidth || img.width;
          const origH = img.naturalHeight || img.height;
          const scale = Math.min(1, maxAnalysisDim / Math.max(origW, origH, 1));
          const w = Math.max(16, Math.round(origW * scale));
          const h = Math.max(16, Math.round(origH * scale));
          const cv = document.createElement('canvas');
          cv.width = w;
          cv.height = h;
          const ctx = cv.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);
          const data = ctx.getImageData(0, 0, w, h).data;
          URL.revokeObjectURL(url);
          resolve({ origW, origH, w, h, data });
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Imagem corrompida, truncada ou ilegível.'));
      };
      img.src = url;
    });
  }

  function analyzeImageMetrics({ origW, origH, w, h, data }) {
    const n = w * h;
    const gray = new Float32Array(n);
    const hist = new Uint32Array(256);

    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const g = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
      gray[i] = g;
      hist[Math.min(255, Math.max(0, Math.round(g)))]++;
    }

    // 1. Contraste (percentil 95 - percentil 5)
    let acc = 0, p5 = 0, p95 = 255;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= n * 0.05 && p5 === 0) p5 = b;
      if (acc >= n * 0.95) { p95 = b; break; }
    }
    const contrastScore = Math.round(((p95 - p5) / 255) * 100);

    // 2. Nitidez (Variância do Laplaciano) + Inclinação (Gradientes de Sobel) + Moiré (alternância 2px)
    let lapSum = 0, lapSqSum = 0, lapCount = 0;
    let angleSin = 0, angleCos = 0, angleWeight = 0;
    let moireHits = 0, moireSamples = 0;
    let edgeHitsTop = 0, edgeHitsBottom = 0, edgeHitsLeft = 0, edgeHitsRight = 0;

    for (let y = 2; y < h - 2; y += 2) {
      const row = y * w;
      for (let x = 2; x < w - 2; x += 2) {
        const idx = row + x;
        const c = gray[idx];
        const lap = -4 * c + gray[idx - 1] + gray[idx + 1] + gray[idx - w] + gray[idx + w];
        lapSum += lap;
        lapSqSum += lap * lap;
        lapCount++;

        const gx = gray[idx + 1] - gray[idx - 1];
        const gy = gray[idx + w] - gray[idx - w];
        const mag = Math.hypot(gx, gy);
        if (mag > 22) {
          // Orientação de borda módulo 90° (4x ângulo) para medir inclinação dominante da planta
          const theta = Math.atan2(gy, gx);
          angleSin += Math.sin(4 * theta) * mag;
          angleCos += Math.cos(4 * theta) * mag;
          angleWeight += mag;
        }

        // Alternância rápida (+ - + -) característica de padrão moiré (foto de tela)
        const d1 = gray[idx] - gray[idx - 1];
        const d2 = gray[idx + 1] - gray[idx];
        const d3 = gray[idx + 2] - gray[idx + 1];
        if (Math.abs(d1) > 12 && Math.abs(d2) > 12 && Math.abs(d3) > 12 && (d1 * d2 < 0) && (d2 * d3 < 0)) {
          moireHits++;
        }
        moireSamples++;
      }
    }

    const lapMean = lapCount ? lapSum / lapCount : 0;
    const sharpnessLaplacian = lapCount ? Math.max(0, (lapSqSum / lapCount) - (lapMean * lapMean)) : 0;
    const domAngleRad = angleWeight > 0 ? Math.atan2(angleSin, angleCos) / 4 : 0;
    const skewDeg = Number(Math.abs((domAngleRad * 180) / Math.PI).toFixed(1));
    const moireRatio = moireSamples ? moireHits / moireSamples : 0;
    const moireDetected = moireRatio > 0.045;

    // 3. Uniformidade de iluminação (grade 4x4 para detectar sombras e reflexos estourados)
    const blockMeans = [];
    let blownWhite = 0, deepDark = 0;
    const bw = Math.max(1, Math.floor(w / 4));
    const bh = Math.max(1, Math.floor(h / 4));
    for (let by = 0; by < 4; by++) {
      for (let bx = 0; bx < 4; bx++) {
        let sum = 0, cnt = 0;
        for (let y = by * bh; y < Math.min(h, (by + 1) * bh); y += 2) {
          for (let x = bx * bw; x < Math.min(w, (bx + 1) * bw); x += 2) {
            const g = gray[y * w + x];
            sum += g;
            cnt++;
            if (g > 250) blownWhite++;
            if (g < 18) deepDark++;
          }
        }
        if (cnt) blockMeans.push(sum / cnt);
      }
    }
    const minBlk = Math.min(...blockMeans);
    const maxBlk = Math.max(...blockMeans);
    const illumSpread = maxBlk - minBlk;
    const illuminationUniformity = Math.max(0, Math.min(100, Math.round(100 - (illumSpread / 2.1))));
    const glareRatio = blownWhite / Math.max(1, n / 4);

    // 4. Bordas cortadas (alto gradiente de desenho colado na margem externa de 4px)
    const margin = 4;
    for (let x = margin; x < w - margin; x += 2) {
      if (Math.abs(gray[margin * w + x] - gray[(margin + 2) * w + x]) > 26) edgeHitsTop++;
      if (Math.abs(gray[(h - 1 - margin) * w + x] - gray[(h - 3 - margin) * w + x]) > 26) edgeHitsBottom++;
    }
    for (let y = margin; y < h - margin; y += 2) {
      if (Math.abs(gray[y * w + margin] - gray[y * w + margin + 2]) > 26) edgeHitsLeft++;
      if (Math.abs(gray[y * w + (w - 1 - margin)] - gray[y * w + (w - 3 - margin)]) > 26) edgeHitsRight++;
    }
    const clippedSides = [
      edgeHitsTop > (w * 0.16),
      edgeHitsBottom > (w * 0.16),
      edgeHitsLeft > (h * 0.16),
      edgeHitsRight > (h * 0.16)
    ].filter(Boolean).length;
    const clippedBorders = clippedSides >= 2;

    // 5. Estimativa simples de distorção de perspectiva (assimetria de densidade de bordas topo vs base)
    const topEnergy = blockMeans.slice(0, 4).reduce((s, v) => s + v, 0) / 4;
    const botEnergy = blockMeans.slice(12, 16).reduce((s, v) => s + v, 0) / 4;
    const perspectiveDistortion = Number(Math.min(100, Math.abs(skewDeg) * 1.4 + Math.abs(topEnergy - botEnergy) * 0.25).toFixed(1));

    // 6. Pontuação e orientações práticas
    const warnings = [];
    const recommendations = [];
    let score = 100;

    if (origW < MIN_ACCEPTABLE_WIDTH || origH < 500) {
      score -= 48;
      warnings.push({ code: 'low_resolution', severity: 'critical', message: `Resolução muito baixa (${origW}×${origH} px) para ler os números dos lotes.` });
      recommendations.push(`Envie a planta com pelo menos ${MIN_RECOMMENDED_WIDTH} px de largura ou prefira o PDF vetorial original do projeto.`);
    } else if (origW < MIN_RECOMMENDED_WIDTH) {
      score -= 18;
      warnings.push({ code: 'medium_resolution', severity: 'warn', message: `Resolução moderada (${origW}×${origH} px); números pequenos podem perder nitidez.` });
      recommendations.push(`Para melhor leitura dos números, prefira imagens com ${MIN_RECOMMENDED_WIDTH}+ px de largura.`);
    }

    if (sharpnessLaplacian < 35) {
      score -= 36;
      warnings.push({ code: 'blurry', severity: 'critical', message: `Imagem desfocada ou borrada (nitidez Laplaciana ${sharpnessLaplacian.toFixed(0)}).` });
      recommendations.push('Apoie o celular, foque nos números dos lotes antes de fotografar ou envie o arquivo original (sem compressão de WhatsApp).');
    } else if (sharpnessLaplacian < 85) {
      score -= 14;
      warnings.push({ code: 'soft_focus', severity: 'warn', message: `Nitidez moderada (Laplaciano ${sharpnessLaplacian.toFixed(0)}); divisas finas podem exigir ajuste.` });
    }

    if (contrastScore < 28) {
      score -= 22;
      warnings.push({ code: 'low_contrast', severity: 'warn', message: `Contraste baixo (${contrastScore}%) entre linhas e fundo.` });
      recommendations.push('Fotografe em local bem iluminado para destacar as divisas e a numeração dos lotes.');
    }

    if (illuminationUniformity < 48 || glareRatio > 0.28) {
      score -= 16;
      warnings.push({ code: 'uneven_lighting', severity: 'warn', message: `Iluminação irregular, sombra forte ou reflexo detectado (uniformidade ${illuminationUniformity}%).` });
      recommendations.push('Evite sombras sobre a planta e reflexos de luz direta (principalmente em papel plastificado ou tela).');
    }

    if (skewDeg > 10) {
      score -= 10;
      warnings.push({ code: 'tilted_image', severity: 'info', message: `Planta inclinada em ~${skewDeg}° (correção automática de inclinação será aplicada).` });
      if (skewDeg > 20) {
        recommendations.push('A foto está bastante torta; se o resultado ficar impreciso, fotografe de frente e de cima.');
      }
    }

    if (clippedBorders) {
      score -= 12;
      warnings.push({ code: 'clipped_borders', severity: 'warn', message: 'Possível corte de desenho nas margens externas da imagem.' });
      recommendations.push('Enquadre a planta inteira com uma pequena margem livre ao redor.');
    }

    if (moireDetected) {
      score -= 15;
      warnings.push({ code: 'moire_pattern', severity: 'warn', message: 'Padrão moiré detectado (típico de foto tirada de monitor/tela).' });
      recommendations.push('Evite fotografar a tela do computador; envie o PDF ou a imagem original do projeto.');
    }

    score = Math.max(0, Math.min(100, Math.round(score)));
    const grade = score >= 82 ? 'otima' : (score >= 62 ? 'boa' : (score >= 42 ? 'fraca' : 'insuficiente'));

    return {
      ok: true,
      file_kind: 'image',
      quality_grade: grade,
      quality_score: score,
      width_px: origW,
      height_px: origH,
      sharpness_laplacian: Number(sharpnessLaplacian.toFixed(1)),
      contrast_score: contrastScore,
      illumination_uniformity: illuminationUniformity,
      skew_deg: skewDeg,
      perspective_distortion: perspectiveDistortion,
      clipped_borders: clippedBorders,
      moire_detected: moireDetected,
      warnings,
      recommendations: recommendations.length ? recommendations : ['Boa qualidade para segmentação clássica e leitura local.'],
      suggested_layout: (contrastScore > 55 && illuminationUniformity > 70 && p95 > 235) ? 'cad_fundo_branco' : 'masterplan_colorido'
    };
  }

  function analyzePdfBuffer(bytes, fileName) {
    // Decodificação latin1 rápida do início (4 MB) + fim (4 MB) para capturar /Catalog e /JavaScript no trailer de PDFs grandes
    const dec = new TextDecoder('latin1');
    const headLen = Math.min(bytes.length, 4 * 1024 * 1024);
    let latin = dec.decode(bytes.subarray(0, headLen));
    if (bytes.length > headLen) {
      const tailStart = Math.max(headLen, bytes.length - 4 * 1024 * 1024);
      latin += '\n' + dec.decode(bytes.subarray(tailStart));
    }

    // Regra de segurança obrigatória: rejeita PDF com conteúdo ativo em qualquer ponto (início ou trailer)
    if (/\/JavaScript\b|\/JS[\s(<[]|\/OpenAction\b|\/AA[\s<]|\/Launch\b|\/EmbeddedFile\b/.test(latin)) {
      return {
        ok: false,
        blocked_security: true,
        error: 'PDF bloqueado por segurança: contém conteúdo ativo (/JavaScript, /OpenAction, /Launch ou arquivo embutido). Exporte um PDF limpo de impressão/CAD.'
      };
    }

    const pageCount = Math.max(1, (latin.match(/\/Type\s*\/Page\b/g) || []).length);
    const imageCount = (latin.match(/\/Subtype\s*\/Image\b/g) || []).length;
    const fontCount = (latin.match(/\/Type\s*\/Font\b/g) || []).length;
    const hasTextOps = /\bTj\b|\bTJ\b/.test(latin);
    const hasFlate = /\/FlateDecode/.test(latin);

    // Estimativa de resolução das imagens embutidas via /Width N /Height M
    const widths = [...latin.matchAll(/\/Width\s+(\d+)/g)].map((m) => Number(m[1])).filter((n) => n >= 200 && n <= 20000);
    const heights = [...latin.matchAll(/\/Height\s+(\d+)/g)].map((m) => Number(m[1])).filter((n) => n >= 200 && n <= 20000);
    const maxImgW = widths.length ? Math.max(...widths) : null;
    const maxImgH = heights.length ? Math.max(...heights) : null;
    // Estimativa conservadora de DPI assumindo folha A3/A2 (~16.5 pol de largura)
    const effectiveDpi = maxImgW ? Math.round(maxImgW / 16.5) : (imageCount === 0 ? 300 : 150);

    let pdfClass = 'vetorial';
    if (imageCount > 0 && fontCount === 0 && !hasTextOps) pdfClass = 'escaneado';
    else if (imageCount > 0 && (fontCount > 0 || hasFlate)) pdfClass = 'misto';

    const warnings = [];
    const recommendations = [];
    let score = 95;

    if (pageCount > MAX_PDF_PAGES) {
      score -= 35;
      warnings.push({ code: 'too_many_pages', severity: 'warn', message: `PDF com ${pageCount} páginas (limite recomendado: até ${MAX_PDF_PAGES} páginas).` });
      recommendations.push('Extraia apenas a página da planta e a página do quadro de áreas para processamento mais rápido e preciso.');
    }

    if (pdfClass === 'escaneado') {
      score -= 18;
      warnings.push({ code: 'pdf_scanned', severity: 'info', message: 'PDF escaneado (sem camada de texto vetorial). Será rasterizado em alta resolução (300 DPI) para visão computacional + OCR local.' });
      if (maxImgW && maxImgW < MIN_RECOMMENDED_WIDTH) {
        score -= 32;
        warnings.push({ code: 'low_pdf_dpi', severity: 'critical', message: `Imagem interna do PDF com baixa resolução (${maxImgW}×${maxImgH || '?'} px, ~${effectiveDpi} DPI).` });
        recommendations.push('Prefira o PDF vetorial original exportado do AutoCAD/Civil 3D ou reescaneie em 300 DPI ou mais.');
      } else {
        recommendations.push('Quando possível, peça o PDF vetorial original à loteadora para precisão próxima de 100%.');
      }
    } else if (pdfClass === 'misto') {
      score -= 8;
      warnings.push({ code: 'pdf_mixed', severity: 'info', message: `PDF misto (${fontCount} fontes e ${imageCount} imagem(ns) embutida(s)). O sistema tentará extrair vetores/texto e usará rasterização quando necessário.` });
    } else {
      recommendations.push('PDF vetorial detectado — caminho preferencial de precisão máxima sem necessidade de rasterização.');
    }

    score = Math.max(0, Math.min(100, Math.round(score)));
    const grade = score >= 82 ? 'otima' : (score >= 62 ? 'boa' : (score >= 42 ? 'fraca' : 'insuficiente'));

    return {
      ok: true,
      file_kind: 'pdf',
      quality_grade: grade,
      quality_score: score,
      pdf_classification: pdfClass,
      page_count: pageCount,
      width_px: maxImgW,
      height_px: maxImgH,
      effective_dpi: effectiveDpi,
      warnings,
      recommendations,
      suggested_layout: pdfClass === 'vetorial' ? 'pdf_vetorial' : 'cad_fundo_branco'
    };
  }

  async function evaluateMapFileQuality(file) {
    if (!file) return { ok: false, error: 'Nenhum arquivo selecionado.' };
    if (file.size <= 0) return { ok: false, error: 'Arquivo vazio.' };
    if (file.size > MAX_FILE_BYTES) {
      return { ok: false, error: `Arquivo excede o limite de 50 MB (${(file.size / (1024 * 1024)).toFixed(1)} MB).` };
    }

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const magic = detectMagicType(bytes, file.name);
    if (!magic.ok) return { ok: false, blocked_security: true, error: magic.error };

    if (magic.kind === 'vector') {
      return {
        ok: true,
        file_kind: 'vector',
        quality_grade: 'otima',
        quality_score: 98,
        source_filename: file.name,
        source_size_bytes: file.size,
        warnings: [],
        recommendations: [`Arquivo vetorial (${String(magic.ext || '').toUpperCase()}) pronto para leitura geométrica direta de alta precisão, sem IA.`],
        suggested_layout: 'pdf_vetorial'
      };
    }

    if (magic.kind === 'pdf') {
      const rep = analyzePdfBuffer(bytes, file.name);
      return { ...rep, source_filename: file.name, source_size_bytes: file.size };
    }

    if (magic.kind === 'image') {
      try {
        const decoded = await decodeImageToCanvas(file);
        const rep = analyzeImageMetrics(decoded);
        return { ...rep, source_filename: file.name, source_size_bytes: file.size };
      } catch (err) {
        return { ok: false, error: err?.message || 'Não foi possível decodificar a imagem.' };
      }
    }

    return { ok: false, error: 'Formato não reconhecido.' };
  }

  window.__CALCULAR_MAP_QUALITY__ = {
    CAPTURE_TIPS,
    evaluateMapFileQuality,
    analyzeImageMetrics,
    analyzePdfBuffer
  };
})();
