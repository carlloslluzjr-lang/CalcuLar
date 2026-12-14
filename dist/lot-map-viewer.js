/* ============================================================================
 * CalcuLar — Fase 1: Motor de Mapa Interativo do Empreendimento (Espelho)
 * - Renderização SVG vetorial com pan, zoom (mouse + pinça touch) e LOD;
 * - Gera planta urbanística demonstrativa para o empreendimento de exemplo
 *   (e já preparada para receber geometrias reais cadastradas na Fase 2);
 * - Cores + ícones/padrão por situação, hover preview, painel lateral / bottom
 *   sheet, navegação entre vizinhos, link direto (?lote=), teclado e lista.
 * ============================================================================ */
(function () {
  'use strict';

  const STATUS_STYLE = {
    disponivel: { label: 'Disponível', icon: '●', fill: '#dcfce7', stroke: '#16a34a', text: '#14532d', badgeCls: 'st-disponivel' },
    em_analise: { label: 'Em análise', icon: '◐', fill: '#ede9fe', stroke: '#7c3aed', text: '#4c1d95', badgeCls: 'st-em_analise' },
    reservada:  { label: 'Reservada',  icon: '◆', fill: '#fef3c7', stroke: '#d97706', text: '#78350f', badgeCls: 'st-reservada' },
    vendida:    { label: 'Vendida',    icon: '✕', fill: 'url(#lotSoldHatch)', stroke: '#2563eb', text: '#1e3a8a', badgeCls: 'st-vendida' },
    bloqueada:  { label: 'Bloqueada',  icon: '⊘', fill: '#f1f5f9', stroke: '#64748b', text: '#334155', badgeCls: 'st-bloqueada' }
  };

  function getStatusMeta(st) {
    return STATUS_STYLE[st] || STATUS_STYLE.disponivel;
  }

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtCurrency(v) {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v) || 0);
  }

  function fmtShortPrice(v) {
    const n = Number(v) || 0;
    if (n >= 1000000) return `R$ ${(n / 1000000).toFixed(2).replace('.', ',')}M`;
    if (n >= 1000) return `R$ ${Math.round(n / 1000)}k`;
    return fmtCurrency(n);
  }

  // Gera planta urbanística realista (avenida, áreas verdes, quadras e lotes proporcionais)
  // quando o empreendimento ainda não possui geometria customizada da Fase 2.
  function buildUrbanMasterplanGeometry(units, dev, helpers) {
    const sorted = [...units].sort((a, b) => {
      const qA = helpers.extractQuadra(a), qB = helpers.extractQuadra(b);
      const lA = helpers.extractLote(a), lB = helpers.extractLote(b);
      const cQ = qA.localeCompare(qB, 'pt-BR', { numeric: true });
      return cQ !== 0 ? cQ : lA.localeCompare(lB, 'pt-BR', { numeric: true });
    });

    const groups = new Map();
    for (const u of sorted) {
      const q = helpers.extractQuadra(u) || 'Única';
      if (!groups.has(q)) groups.set(q, []);
      groups.get(q).push(u);
    }

    const quadraList = [...groups.entries()];
    const blockCols = quadraList.length <= 2 ? Math.max(1, quadraList.length) : quadraList.length <= 6 ? 3 : 4;

    const lotW = sorted.length > 120 ? 52 : sorted.length > 40 ? 68 : 88;
    const lotH = sorted.length > 120 ? 38 : sorted.length > 40 ? 50 : 64;
    const lotGap = 4;
    const roadW = 54;
    const marginX = 76;
    const marginY = 92;

    const blocks = [];
    const polygons = [];

    // Calcula dimensões de cada quadra (2 fileiras frente-a-frente como loteamento real)
    const blockSpecs = quadraList.map(([qName, qUnits]) => {
      const cols = Math.max(2, Math.ceil(qUnits.length / 2));
      const rows = qUnits.length <= 2 ? 1 : 2;
      const w = cols * lotW + (cols - 1) * lotGap + 16;
      const h = rows * lotH + (rows - 1) * lotGap + 34;
      return { qName, qUnits, cols, rows, w, h };
    });

    let curX = marginX;
    let curY = marginY;
    let rowMaxH = 0;
    let maxW = 900;
    let maxH = 600;

    blockSpecs.forEach((spec, idx) => {
      if (idx > 0 && idx % blockCols === 0) {
        curX = marginX;
        curY += rowMaxH + roadW;
        rowMaxH = 0;
      }

      const bx = curX;
      const by = curY;
      blocks.push({ name: spec.qName, x: bx, y: by, w: spec.w, h: spec.h });

      spec.qUnits.forEach((u, ui) => {
        const row = Math.floor(ui / spec.cols);
        const col = ui % spec.cols;
        const x = bx + 8 + col * (lotW + lotGap);
        const y = by + 26 + row * (lotH + lotGap);
        const isCorner = col === 0 || col === spec.cols - 1;
        // Chanfro sutil em lotes de esquina (característica real de loteamentos)
        const ch = isCorner ? 7 : 0;
        const pts = isCorner && col === 0 && row === 0
          ? [[x + ch, y], [x + lotW, y], [x + lotW, y + lotH], [x, y + lotH], [x, y + ch]]
          : [[x, y], [x + lotW, y], [x + lotW, y + lotH], [x, y + lotH]];

        polygons.push({
          unitId: String(u.id),
          quadra: spec.qName,
          lote: helpers.extractLote(u) || u.unit_number,
          points: pts,
          cx: x + lotW / 2,
          cy: y + lotH / 2,
          w: lotW,
          h: lotH
        });
      });

      curX += spec.w + roadW;
      rowMaxH = Math.max(rowMaxH, spec.h);
      maxW = Math.max(maxW, curX + 40);
      maxH = Math.max(maxH, curY + rowMaxH + 96);
    });

    return {
      width: Math.max(920, maxW),
      height: Math.max(580, maxH),
      blocks,
      polygons,
      isExamplePlan: true
    };
  }

  class LotMapViewer {
    constructor() {
      this.hostEl = null;
      this.dev = null;
      this.allUnits = [];
      this.filteredIds = new Set();
      this.helpers = null;
      this.plan = null;
      this.selectedUnitId = null;

      // Transformação de câmera (pan/zoom)
      this.scale = 1;
      this.tx = 0;
      this.ty = 0;
      this.minScale = 0.12;
      this.maxScale = 4.5;

      // Gestos (mouse drag + pinch touch)
      this.dragging = false;
      this.dragStart = null;
      this.movedDuringDrag = false;
      this.pointers = new Map();
      this.pinchStartDist = null;
      this.pinchStartScale = 1;

      this.a11yListOpen = false;
      this.boundKeydown = null;
    }

    init(hostEl, helpers) {
      this.hostEl = hostEl;
      this.helpers = helpers;
      this.renderShell();
    }

    renderShell() {
      if (!this.hostEl) return;
      this.hostEl.innerHTML = `
        <div class="lotmap-shell" id="lotMapShell">
          <div class="lotmap-topbar">
            <div class="lotmap-legend" aria-label="Legenda de situação dos lotes">
              <span class="lotmap-leg-item"><span class="lotmap-leg-chip disp" aria-hidden="true">●</span> Disponível</span>
              <span class="lotmap-leg-item"><span class="lotmap-leg-chip ana" aria-hidden="true">◐</span> Em análise</span>
              <span class="lotmap-leg-item"><span class="lotmap-leg-chip res" aria-hidden="true">◆</span> Reservada</span>
              <span class="lotmap-leg-item"><span class="lotmap-leg-chip sold" aria-hidden="true">✕</span> Vendida</span>
              <span class="lotmap-leg-item"><span class="lotmap-leg-chip blk" aria-hidden="true">⊘</span> Bloqueada</span>
            </div>
            <div class="lotmap-tools">
              <button type="button" class="lotmap-btn" id="btnMapZoomOut" aria-label="Diminuir zoom" title="Diminuir zoom">−</button>
              <span class="lotmap-zoom-badge" id="mapZoomBadge">100%</span>
              <button type="button" class="lotmap-btn" id="btnMapZoomIn" aria-label="Aumentar zoom" title="Aumentar zoom">+</button>
              <button type="button" class="lotmap-btn" id="btnMapReset" aria-label="Voltar à visão geral" title="Visão geral">⌖ Visão geral</button>
              <button type="button" class="lotmap-btn" id="btnMapA11yList" aria-expanded="false" aria-controls="lotMapA11yList" title="Alternativa acessível em lista">☰ Lista</button>
            </div>
          </div>

          <div class="lotmap-workspace">
            <div class="lotmap-viewport" id="lotMapViewport" role="region" aria-label="Mapa interativo do empreendimento">
              <svg class="lotmap-svg" id="lotMapSvg" xmlns="http://www.w3.org/2000/svg"></svg>
              <div class="lotmap-tooltip" id="lotMapTooltip" role="tooltip"></div>
              <div class="lotmap-sr-only" id="lotMapSrStatus" role="status" aria-live="polite"></div>
              <div class="lotmap-empty-filter" id="lotMapEmptyFilter" role="status" aria-live="polite" style="display:none;position:absolute;top:14px;left:50%;transform:translateX(-50%);background:rgba(15,23,42,.92);color:#fff;padding:8px 14px;border-radius:999px;font-size:12px;font-weight:700;z-index:18;box-shadow:0 8px 20px rgba(0,0,0,.22)">Nenhum lote corresponde aos filtros atuais</div>
              <div class="lotmap-hint" id="lotMapHint">Arraste para mover · Roda do mouse ou pinça para zoom · Clique em um lote</div>
            </div>

            <aside class="lotmap-drawer" id="lotMapDrawer" aria-label="Detalhes do lote selecionado" aria-hidden="true">
              <div class="lotmap-drawer-head">
                <div>
                  <div class="lotmap-drawer-title" id="drawerLotTitle">Lote</div>
                  <div class="lotmap-drawer-sub" id="drawerLotSub">Quadra</div>
                </div>
                <button type="button" class="lotmap-drawer-close" id="btnDrawerClose" aria-label="Fechar painel">×</button>
              </div>
              <div class="lotmap-drawer-body" id="drawerLotBody"></div>
              <div class="lotmap-drawer-foot" id="drawerLotFoot"></div>
            </aside>
          </div>

          <div class="lotmap-a11y-list" id="lotMapA11yList" aria-label="Lista acessível de lotes"></div>
        </div>
      `;

      document.getElementById('btnMapZoomIn').onclick = () => this.zoomBy(1.25);
      document.getElementById('btnMapZoomOut').onclick = () => this.zoomBy(0.8);
      document.getElementById('btnMapReset').onclick = () => this.fitToView();
      document.getElementById('btnDrawerClose').onclick = () => this.closeDrawer();

      const a11yBtn = document.getElementById('btnMapA11yList');
      a11yBtn.onclick = () => {
        this.a11yListOpen = !this.a11yListOpen;
        a11yBtn.setAttribute('aria-expanded', String(this.a11yListOpen));
        document.getElementById('lotMapA11yList').classList.toggle('open', this.a11yListOpen);
        if (this.a11yListOpen) {
          this.a11yLimit = 150;
          this.renderA11yList();
        }
      };

      this.bindViewportInteractions();
      this.bindDelegatedSvgEvents();
    }

    // Delegação única de eventos no SVG (5 listeners totais mesmo com 2.000+ lotes)
    bindDelegatedSvgEvents() {
      const svg = document.getElementById('lotMapSvg');
      if (!svg || svg.dataset.delegatedBound) return;
      svg.dataset.delegatedBound = '1';

      const findLotGroup = (target) => target?.closest?.('[data-lot-unit-id]') || null;
      const getUnit = (uid) => this.unitById?.get(String(uid)) || this.allUnits.find((x) => String(x.id) === String(uid));

      svg.addEventListener('click', (e) => {
        if (this.movedDuringDrag) return;
        const g = findLotGroup(e.target);
        if (!g) return;
        e.stopPropagation();
        this.selectUnit(g.dataset.lotUnitId);
      });

      svg.addEventListener('keydown', (e) => {
        const g = findLotGroup(e.target);
        if (!g) return;
        const uid = g.dataset.lotUnitId;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.selectUnit(uid);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault();
          this.stepNeighbor(1, uid);
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault();
          this.stepNeighbor(-1, uid);
        }
      });

      let hoveredUid = null;
      svg.addEventListener('pointerover', (e) => {
        if (e.pointerType === 'touch') return;
        const g = findLotGroup(e.target);
        const tooltip = document.getElementById('lotMapTooltip');
        if (!g || !tooltip) return;
        const uid = g.dataset.lotUnitId;
        if (uid === hoveredUid) return;
        hoveredUid = uid;
        const u = getUnit(uid);
        if (!u) return;
        const disp = this.helpers.formatUnitDisplay(u, this.dev);
        const meta = getStatusMeta(u.status);
        const areaNum = Number(u.area_total || u.area_built || 0);
        tooltip.innerHTML = `
          <strong>${escHtml(disp.fullLabel)}</strong>
          <div>${escHtml(meta.icon)} ${escHtml(meta.label)}${areaNum ? ` · ${areaNum.toFixed(0)} m²` : ''}</div>
          <div class="tt-price">${fmtCurrency(u.base_price)}</div>
        `;
        tooltip.classList.add('show');
      });

      svg.addEventListener('pointermove', (e) => {
        if (e.pointerType === 'touch' || !hoveredUid) return;
        const tooltip = document.getElementById('lotMapTooltip');
        const vp = document.getElementById('lotMapViewport');
        if (!tooltip || !vp) return;
        const rect = vp.getBoundingClientRect();
        tooltip.style.left = `${Math.min(rect.width - 210, Math.max(8, e.clientX - rect.left))}px`;
        tooltip.style.top = `${Math.max(36, e.clientY - rect.top)}px`;
      });

      svg.addEventListener('pointerout', (e) => {
        const g = findLotGroup(e.target);
        if (!g) return;
        const related = findLotGroup(e.relatedTarget);
        if (related === g) return;
        hoveredUid = null;
        document.getElementById('lotMapTooltip')?.classList.remove('show');
      });
    }

    bindViewportInteractions() {
      const vp = document.getElementById('lotMapViewport');
      if (!vp) return;

      // Wheel zoom centrado no cursor
      vp.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = vp.getBoundingClientRect();
        const cx = e.clientX - rect.left;
        const cy = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.16 : 0.86;
        this.zoomAt(factor, cx, cy);
      }, { passive: false });

      // Pointer Events: suporta mouse drag + pinça 2 dedos no celular
      // Importante: só captura o ponteiro quando um arrasto real (>4px) ou pinça começa,
      // para não interceptar cliques/toques diretos nos lotes SVG.
      vp.addEventListener('pointerdown', (e) => {
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.pointers.size === 1) {
          this.dragging = true;
          this.movedDuringDrag = false;
          this.dragStart = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty };
        } else if (this.pointers.size === 2) {
          this.dragging = false;
          vp.setPointerCapture?.(e.pointerId);
          const pts = [...this.pointers.values()];
          this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          this.pinchStartScale = this.scale;
        }
      });

      vp.addEventListener('pointermove', (e) => {
        if (!this.pointers.has(e.pointerId)) return;
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.pointers.size === 2 && this.pinchStartDist) {
          const pts = [...this.pointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          const rect = vp.getBoundingClientRect();
          const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
          const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
          const nextScale = Math.min(this.maxScale, Math.max(this.minScale, this.pinchStartScale * (dist / this.pinchStartDist)));
          const ratio = nextScale / this.scale;
          this.tx = midX - (midX - this.tx) * ratio;
          this.ty = midY - (midY - this.ty) * ratio;
          this.scale = nextScale;
          this.applyTransform();
          this.movedDuringDrag = true;
          return;
        }

        if (this.dragging && this.dragStart) {
          const dx = e.clientX - this.dragStart.x;
          const dy = e.clientY - this.dragStart.y;
          if (!this.movedDuringDrag && Math.hypot(dx, dy) > 4) {
            this.movedDuringDrag = true;
            vp.classList.add('dragging');
            try { vp.setPointerCapture?.(e.pointerId); } catch {}
          }
          if (this.movedDuringDrag) {
            this.tx = this.dragStart.tx + dx;
            this.ty = this.dragStart.ty + dy;
            this.applyTransform();
          }
        }
      });

      const endPointer = (e) => {
        this.pointers.delete(e.pointerId);
        if (this.pointers.size < 2) this.pinchStartDist = null;
        if (this.pointers.size === 0) {
          this.dragging = false;
          vp.classList.remove('dragging');
        }
      };
      vp.addEventListener('pointerup', endPointer);
      vp.addEventListener('pointercancel', endPointer);

      // Escape fecha o painel
      if (!this.boundKeydown) {
        this.boundKeydown = (e) => {
          if (e.key === 'Escape' && this.selectedUnitId) this.closeDrawer();
        };
        document.addEventListener('keydown', this.boundKeydown);
      }
    }

    setData(dev, allUnits, filteredUnits, opts = {}) {
      const customMap = opts.customMap || null;
      const customKey = customMap ? `${customMap.id || 'draft'}:${customMap.version_number || 0}:${customMap.map_mode}:${(customMap.polygons || []).length}:${customMap.base_image_url ? 1 : 0}` : 'auto';
      const devChanged = !this.dev || String(this.dev.id) !== String(dev?.id) || this.allUnits.length !== (allUnits || []).length || this.lastCustomKey !== customKey;
      this.dev = dev;
      this.allUnits = allUnits || [];
      this.filteredIds = new Set((filteredUnits || []).map((u) => String(u.id)));
      this.customMap = customMap;
      this.commercialTerms = opts.commercialTerms || this.commercialTerms || null;
      this.lastCustomKey = customKey;

      if (devChanged || !this.plan) {
        if (customMap && Array.isArray(customMap.polygons) && customMap.polygons.length) {
          this.plan = buildCustomPlanGeometry(customMap, this.allUnits, this.helpers);
        } else {
          this.plan = buildUrbanMasterplanGeometry(this.allUnits, this.dev, this.helpers);
        }
      }

      if (customMap && customMap.map_mode === 'georeferenced' && customMap.polygons?.length) {
        this.renderGeoreferencedOrFallback(devChanged);
      } else {
        this.teardownLeaflet();
        this.drawSvg();
      }
      this.renderA11yList();

      const emptyBanner = document.getElementById('lotMapEmptyFilter');
      if (emptyBanner) {
        emptyBanner.style.display = (this.allUnits.length > 0 && this.filteredIds.size === 0) ? 'block' : 'none';
      }

      if (devChanged) {
        this.fitToView();
      } else {
        this.applyTransform();
      }

      // Se houver filtro específico para 1 único lote (ex.: busca exata), centraliza nele
      if (opts.autoFocusSingle && filteredUnits && filteredUnits.length === 1) {
        this.focusUnit(filteredUnits[0].id, false);
      }

      // Atualiza o painel aberto em tempo real caso a situação do lote mude
      if (this.selectedUnitId) {
        const still = this.allUnits.find((u) => String(u.id) === String(this.selectedUnitId));
        if (still) this.renderDrawerContent(still);
        else this.closeDrawer();
      }

      // Deep link (?lote=unitId)
      if (opts.deepLinkUnitId) {
        this.focusUnit(opts.deepLinkUnitId, true);
      }
    }

    teardownLeaflet() {
      const lfEl = document.getElementById('lotMapLeafletHost');
      if (lfEl) lfEl.remove();
      if (this.leafletMap) {
        try { this.leafletMap.remove(); } catch {}
        this.leafletMap = null;
      }
      const svg = document.getElementById('lotMapSvg');
      if (svg) svg.style.display = 'block';
    }

    renderGeoreferencedOrFallback(devChanged) {
      // Sempre renderiza o SVG projetado primeiro (funciona 100% offline/instantâneo e garante acessibilidade/testes)
      this.drawSvg();
      // Se estiver online e fora de ambiente bloqueado, tenta carregar Leaflet 1.9.4 (BSD-2-Clause, sem chave paga)
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      ensureLeafletLoaded().then((L) => {
        if (!L || !this.customMap || this.customMap.map_mode !== 'georeferenced') return;
        const vp = document.getElementById('lotMapViewport');
        if (!vp) return;
        let host = document.getElementById('lotMapLeafletHost');
        if (!host) {
          host = document.createElement('div');
          host.id = 'lotMapLeafletHost';
          host.style.cssText = 'position:absolute;inset:0;z-index:2;';
          vp.appendChild(host);
        }
        const svg = document.getElementById('lotMapSvg');
        if (svg) svg.style.display = 'none';

        if (!this.leafletMap || devChanged) {
          if (this.leafletMap) { try { this.leafletMap.remove(); } catch {} }
          const lat = Number(this.customMap.geo_center_lat) || -22.9056;
          const lng = Number(this.customMap.geo_center_lng) || -47.0608;
          this.leafletMap = L.map(host, { zoomControl: false }).setView([lat, lng], Number(this.customMap.geo_zoom) || 17);
          L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 20,
            attribution: '© OpenStreetMap'
          }).addTo(this.leafletMap);
          this.leafletLayerGroup = L.layerGroup().addTo(this.leafletMap);
        }

        if (this.leafletLayerGroup) this.leafletLayerGroup.clearLayers();
        const unitById = new Map(this.allUnits.map((u) => [String(u.id), u]));
        const bounds = [];

        (this.customMap.polygons || []).forEach((p) => {
          if (!p.unit_id || !Array.isArray(p.coordinates) || p.coordinates.length < 3) return;
          const u = unitById.get(String(p.unit_id));
          if (!u) return;
          const meta = getStatusMeta(u.status);
          const isMatch = this.filteredIds.has(String(u.id));
          const isSel = String(this.selectedUnitId) === String(u.id);
          const latLngs = p.coordinates.map(([lng, lat]) => [lat, lng]);
          latLngs.forEach((ll) => bounds.push(ll));

          const poly = L.polygon(latLngs, {
            color: isSel ? '#0f172a' : meta.stroke,
            weight: isSel ? 3 : 1.8,
            fillColor: meta.stroke,
            fillOpacity: isMatch ? (isSel ? 0.55 : 0.34) : 0.08,
            opacity: isMatch ? 1 : 0.25
          }).addTo(this.leafletLayerGroup);

          const disp = this.helpers.formatUnitDisplay(u, this.dev);
          poly.bindTooltip(`<strong>${escHtml(disp.fullLabel)}</strong> · ${escHtml(meta.label)} · ${fmtCurrency(u.base_price)}`, { sticky: true });
          poly.on('click', () => this.selectUnit(String(u.id)));
        });

        if (devChanged && bounds.length) {
          this.leafletMap.fitBounds(bounds, { padding: [24, 24] });
        }
      }).catch(() => {
        // Offline ou CDN indisponível: mantém fallback SVG vetorial impecável
      });
    }

    drawSvg() {
      const svg = document.getElementById('lotMapSvg');
      if (!svg || !this.plan) return;
      const unitById = new Map(this.allUnits.map((u) => [String(u.id), u]));
      this.unitById = unitById;
      const { width, height, blocks, polygons } = this.plan;
      const showSub = this.scale >= 1.35;
      const isLarge = polygons.length > 200;

      const blocksBg = blocks.map((b) => `
        <g class="map-block-bg">
          <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="10" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>
          <text x="${b.x + 10}" y="${b.y + 18}" fill="#334155" font-family="Inter,sans-serif" font-size="11.5" font-weight="800" letter-spacing="0.04em">${escHtml(this.helpers.prefixLabel(this.helpers.getDevLabels(this.dev).blockLabel, b.name)).toUpperCase()}</text>
        </g>
      `).join('');

      const lotsMarkup = polygons.map((poly) => {
        const u = unitById.get(poly.unitId);
        if (!u) return '';
        const meta = getStatusMeta(u.status);
        const disp = this.helpers.formatUnitDisplay(u, this.dev);
        const isMatch = this.filteredIds.has(poly.unitId);
        const isSel = String(this.selectedUnitId) === poly.unitId;
        const ptsStr = poly.points.map((p) => `${p[0]},${p[1]}`).join(' ');
        const shortTag = `Q${poly.quadra}·L${poly.lote}`;
        const areaNum = Number(u.area_total || u.area_built || 0);
        const aria = `${disp.fullLabel} — ${meta.label}${areaNum ? ` — ${areaNum} m²` : ''} — ${fmtCurrency(u.base_price)}`;

        return `<g class="lot-poly-group ${isMatch ? '' : 'dimmed'} ${isSel ? 'selected' : ''}" data-lot-unit-id="${escHtml(poly.unitId)}" tabindex="0" role="button" aria-label="${escHtml(aria)}"><polygon class="lot-shape" points="${ptsStr}" fill="${meta.fill}" stroke="${meta.stroke}" stroke-width="${isLarge ? 1.1 : 1.5}" stroke-linejoin="round"/><text class="lot-label-main" x="${poly.cx}" y="${poly.cy - (showSub ? 6 : -1)}" text-anchor="middle" dominant-baseline="middle" fill="${meta.text}" font-size="${poly.w < 60 ? 9 : 10.5}">${escHtml(meta.icon)} ${escHtml(shortTag)}</text><text class="lot-label-sub" x="${poly.cx}" y="${poly.cy + 10}" text-anchor="middle" dominant-baseline="middle" fill="${meta.text}" font-size="8.5" opacity="${showSub ? 0.9 : 0}">${areaNum ? `${Math.round(areaNum)}m² · ` : ''}${escHtml(fmtShortPrice(u.base_price))}</text></g>`;
      }).join('');

      const customBg = this.plan.isCustom
        ? (this.plan.baseImageUrl
            ? `<image href="${escHtml(this.plan.baseImageUrl)}" x="0" y="0" width="${width}" height="${height}" opacity="${this.plan.baseOpacity ?? 0.85}" transform="rotate(${this.plan.rotationDeg || 0} ${width / 2} ${height / 2})" preserveAspectRatio="xMidYMid meet"/>`
            : `<rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="18" fill="${this.plan.isGeoFallback ? '#edf4fb' : '#f8fafc'}" stroke="#cbd5e1" stroke-width="1.8"/>
               <text x="${width / 2}" y="42" text-anchor="middle" fill="#475569" font-family="Inter,sans-serif" font-size="11.5" font-weight="800" letter-spacing="0.06em">${this.plan.isGeoFallback ? '🌐 MAPA GEORREFERENCIADO (MODO VETORIAL)' : '🗺️ PLANTA DO EMPREENDIMENTO'} — ${escHtml(this.dev?.name || '').toUpperCase()}</text>`)
        : `
          <rect x="20" y="20" width="${width - 40}" height="${height - 40}" rx="22" fill="#e2ecf5" stroke="#cbd5e1" stroke-width="2"/>
          <rect x="42" y="34" width="${width - 84}" height="38" rx="12" fill="#dcfce7" stroke="#86efac" stroke-width="1.2"/>
          <text x="${width / 2}" y="57" text-anchor="middle" fill="#166534" font-family="Inter,sans-serif" font-size="11.5" font-weight="800" letter-spacing="0.08em">🌳 ${escHtml(this.dev?.name || 'EMPREENDIMENTO').toUpperCase()} — AVENIDA PRINCIPAL &amp; ÁREA VERDE</text>
          <g transform="translate(${width - 62}, 53)">
            <circle r="13" fill="#ffffff" stroke="#94a3b8" stroke-width="1.2"/>
            <path d="M0 -8 L4 5 L0 2 L-4 5 Z" fill="#1468d4"/>
            <text x="0" y="-15" text-anchor="middle" fill="#334155" font-size="9" font-weight="800">N</text>
          </g>
        `;

      svg.innerHTML = `
        <defs>
          <pattern id="lotSoldHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="8" height="8" fill="#dbeafe"/>
            <line x1="0" y1="0" x2="0" y2="8" stroke="#93c5fd" stroke-width="2.2"/>
          </pattern>
        </defs>
        <g id="lotMapCamera">
          ${customBg}
          ${blocksBg}
          ${lotsMarkup}
        </g>
      `;
      this.lastLodTier = null;
      this.bindDelegatedSvgEvents();
    }

    applyTransform() {
      const cam = document.getElementById('lotMapCamera');
      if (cam) {
        cam.style.transform = `translate3d(${this.tx.toFixed(1)}px, ${this.ty.toFixed(1)}px, 0) scale(${this.scale.toFixed(4)})`;
      }
      const badge = document.getElementById('mapZoomBadge');
      if (badge) badge.textContent = `${Math.round(this.scale * 100)}%`;

      // LOD por classe CSS (O(1) em 2.000+ lotes) + sincronização de atributo apenas quando cruza o limiar em mapas compactos
      const svg = document.getElementById('lotMapSvg');
      const count = this.plan?.polygons?.length || 0;
      const tier = this.scale >= 1.35 ? 'close' : (count > 200 && this.scale < 0.55 ? 'far' : 'mid');
      if (svg && tier !== this.lastLodTier) {
        svg.classList.remove('lod-far', 'lod-mid', 'lod-close');
        svg.classList.add(`lod-${tier}`);
        if (count <= 200) {
          const op = tier === 'close' ? '0.9' : '0';
          svg.querySelectorAll('.lot-label-sub').forEach((el) => el.setAttribute('opacity', op));
        }
        this.lastLodTier = tier;
      }
    }

    fitToView() {
      const vp = document.getElementById('lotMapViewport');
      if (!vp || !this.plan) return;
      const vw = Math.max(300, vp.clientWidth);
      const vh = Math.max(300, vp.clientHeight);
      const s = Math.min((vw - 24) / this.plan.width, (vh - 24) / this.plan.height, 1.35);
      this.scale = Math.max(this.minScale, s);
      this.tx = (vw - this.plan.width * this.scale) / 2;
      this.ty = (vh - this.plan.height * this.scale) / 2;
      this.applyTransform();
    }

    zoomAt(factor, cx, cy) {
      const next = Math.min(this.maxScale, Math.max(this.minScale, this.scale * factor));
      const ratio = next / this.scale;
      this.tx = cx - (cx - this.tx) * ratio;
      this.ty = cy - (cy - this.ty) * ratio;
      this.scale = next;
      this.applyTransform();
    }

    zoomBy(factor) {
      const vp = document.getElementById('lotMapViewport');
      if (!vp) return;
      this.zoomAt(factor, vp.clientWidth / 2, vp.clientHeight / 2);
    }

    focusUnit(unitId, openPanel = true) {
      const poly = this.plan?.polygons.find((p) => p.unitId === String(unitId));
      const vp = document.getElementById('lotMapViewport');
      if (poly && vp) {
        this.scale = Math.max(this.scale, 1.65);
        this.tx = vp.clientWidth / 2 - poly.cx * this.scale;
        this.ty = vp.clientHeight / 2 - poly.cy * this.scale;
        this.applyTransform();
      }
      if (openPanel) this.selectUnit(unitId);
    }

    selectUnit(unitId) {
      const u = this.unitById?.get(String(unitId)) || this.allUnits.find((x) => String(x.id) === String(unitId));
      if (!u) return;
      this.selectedUnitId = String(u.id);
      const svg = document.getElementById('lotMapSvg');
      svg?.querySelector('.lot-poly-group.selected')?.classList.remove('selected');
      svg?.querySelector(`[data-lot-unit-id="${CSS.escape(this.selectedUnitId)}"]`)?.classList.add('selected');
      this.renderDrawerContent(u);
      const drawer = document.getElementById('lotMapDrawer');
      drawer?.classList.add('open');
      drawer?.setAttribute('aria-hidden', 'false');
      const sr = document.getElementById('lotMapSrStatus');
      if (sr) {
        const disp = this.helpers.formatUnitDisplay(u, this.dev);
        sr.textContent = `Painel aberto para ${disp.fullLabel}, situação ${getStatusMeta(u.status).label}.`;
      }
    }

    closeDrawer() {
      const prevId = this.selectedUnitId;
      this.selectedUnitId = null;
      document.querySelector('#lotMapSvg .lot-poly-group.selected')?.classList.remove('selected');
      const drawer = document.getElementById('lotMapDrawer');
      drawer?.classList.remove('open');
      drawer?.setAttribute('aria-hidden', 'true');
      if (prevId) {
        const g = document.querySelector(`#lotMapSvg [data-lot-unit-id="${CSS.escape(String(prevId))}"]`);
        g?.focus?.({ preventScroll: true });
      }
    }

    stepNeighbor(delta, fromId = null) {
      const list = this.plan?.polygons || [];
      if (!list.length) return;
      const curId = String(fromId || this.selectedUnitId || list[0].unitId);
      const idx = list.findIndex((p) => p.unitId === curId);
      const next = list[(idx + delta + list.length) % list.length];
      if (next) this.focusUnit(next.unitId, true);
    }

    renderDrawerContent(u) {
      const disp = this.helpers.formatUnitDisplay(u, this.dev);
      const meta = getStatusMeta(u.status);
      const isDisp = u.status === 'disponivel';
      const areaBuilt = u.area_built ? `${Number(u.area_built).toFixed(2)} m²` : '—';
      const areaTotal = u.area_total ? `${Number(u.area_total).toFixed(2)} m²` : '—';
      const areaRef = Number(u.area_total || u.area_built || 0);
      const m2Price = u.price_per_meter || (areaRef > 0 && u.base_price ? u.base_price / areaRef : 0);
      const coverImg = (u.images && u.images[0]?.url) ? u.images[0].url : '';
      const timerInfo = (['reservada', 'em_analise'].includes(u.status) && u.reserved_until)
        ? this.helpers.formatRemainingTime(u.reserved_until)
        : null;

      document.getElementById('drawerLotTitle').textContent = disp.fullLabel;
      document.getElementById('drawerLotSub').textContent = `${disp.quadraFormatted} · ${this.helpers.labelCategory[u.category] || u.category || 'Unidade'}`;

      document.getElementById('drawerLotBody').innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <span class="unit-status-tag ${meta.badgeCls}">${escHtml(meta.icon)} ${escHtml(meta.label)}</span>
          <button type="button" class="lotmap-btn" id="btnShareLotLink" style="height:30px;font-size:12px">🔗 Compartilhar lote</button>
        </div>

        ${coverImg ? `<img src="${escHtml(coverImg)}" alt="${escHtml(disp.fullLabel)}" style="width:100%;height:150px;object-fit:cover;border-radius:10px;cursor:pointer" id="drawerLotImg">` : ''}

        ${timerInfo && u.status === 'em_analise' ? `
          <div class="analysis-timer-box"><span>🔍 Em análise pelo gestor (${escHtml(timerInfo.text)})</span>${timerInfo.expStr ? `<span class="exp-dt">até ${escHtml(timerInfo.expStr)}</span>` : ''}</div>
        ` : ''}
        ${timerInfo && u.status === 'reservada' ? `
          <div class="reservation-timer-box"><span>⏳ Reserva expira em ${escHtml(timerInfo.text)}</span>${timerInfo.expStr ? `<span class="exp-dt">até ${escHtml(timerInfo.expStr)}</span>` : ''}</div>
        ` : ''}

        <div class="lotmap-price-card">
          <div>
            <div class="lp-lbl">Valor de Tabela</div>
            <div class="lp-m2">${m2Price ? `${fmtCurrency(m2Price)} / m²` : 'Consulte valor por m²'}</div>
          </div>
          <div class="lp-val">${fmtCurrency(u.base_price)}</div>
        </div>

        <div class="lotmap-spec-grid">
          <div class="lotmap-spec"><span>${escHtml(disp.blockLabel)}</span><strong>${escHtml(disp.quadraFormatted)}</strong></div>
          <div class="lotmap-spec"><span>${escHtml(disp.unitLabel)}</span><strong>${escHtml(disp.loteFormatted)}</strong></div>
          <div class="lotmap-spec"><span>Área Privativa</span><strong>${areaBuilt}</strong></div>
          <div class="lotmap-spec"><span>Área Total</span><strong>${areaTotal}</strong></div>
        </div>

        ${this.buildPaymentConditionsHtml(u)}
      `;

      document.getElementById('drawerLotFoot').innerHTML = `
        ${isDisp ? `
          <button type="button" class="btn-action btn-interest" id="btnDrawerInterest">📝 Tenho Interesse</button>
        ` : `
          <button type="button" class="btn-action btn-disabled" disabled>
            ${u.status === 'em_analise' ? '🔍 Em análise pelo gestor — indisponível para nova solicitação' : (u.status === 'reservada' ? '⏳ Unidade Reservada' : `${meta.label} — indisponível`)}
          </button>
        `}
        <div class="lotmap-nav-neighbors">
          <button type="button" id="btnDrawerPrev">◀ Lote anterior</button>
          <button type="button" id="btnDrawerNext">Próximo lote ▶</button>
        </div>
      `;

      document.getElementById('btnDrawerInterest')?.addEventListener('click', () => {
        if (typeof this.helpers.openInterestModal === 'function') this.helpers.openInterestModal(u.id);
      });
      document.getElementById('btnDrawerPrev')?.addEventListener('click', () => this.stepNeighbor(-1));
      document.getElementById('btnDrawerNext')?.addEventListener('click', () => this.stepNeighbor(1));
      document.getElementById('drawerLotImg')?.addEventListener('click', () => {
        if (typeof this.helpers.openLightbox === 'function') this.helpers.openLightbox(coverImg, disp.fullLabel);
      });
      document.getElementById('btnShareLotLink')?.addEventListener('click', () => {
        const url = new URL(location.href);
        url.searchParams.set('id', this.dev.id);
        url.searchParams.set('lote', u.id);
        navigator.clipboard?.writeText(url.toString()).catch(() => {});
        const btn = document.getElementById('btnShareLotLink');
        if (btn) {
          btn.textContent = '✓ Link copiado!';
          setTimeout(() => { btn.textContent = '🔗 Compartilhar lote'; }, 2000);
        }
      });
    }

    buildPaymentConditionsHtml(u) {
      const engine = window.__CALCULAR_PRICING_ENGINE__;
      const terms = this.commercialTerms || {};
      const res = engine
        ? engine.buildUnitPaymentConditions({
            unit: u,
            dev: this.dev,
            priceTables: terms.price_tables || [],
            commercialRules: terms.commercial_rules || [],
            rateProfiles: terms.rate_profiles || []
          })
        : { has_conditions: false, message: 'Consulte as condições com a equipe', disclaimer: 'Condições estimadas, sujeitas à confirmação e análise da incorporadora.' };

      if (!res.has_conditions) {
        return `
          <div class="lotmap-consult-box" id="drawerPaymentConditionsBox">
            <strong style="display:block;margin-bottom:4px;color:#0f172a">Condições de pagamento</strong>
            <div>${escHtml(res.message || 'Consulte as condições com a equipe')}</div>
            <div class="lotmap-disclaimer" style="margin-top:8px">${escHtml(res.disclaimer)}</div>
          </div>
        `;
      }

      const optsHtml = (res.options || []).map((opt) => {
        if (opt.kind === 'avista') {
          return `
            <div class="lotmap-opt-item" data-pay-opt="avista">
              <div class="lotmap-opt-top">
                <span class="lotmap-opt-name">${escHtml(opt.title)}</span>
                <span class="lotmap-opt-badge">${escHtml(opt.badge)}</span>
              </div>
              <div class="lotmap-opt-installment">
                <span class="val">${fmtCurrency(opt.first_installment)}</span>
                <span class="sub">Quitação integral</span>
              </div>
            </div>
          `;
        }
        const entrySub = opt.down_payment_installments > 1
          ? `Entrada (${opt.down_payment_pct}%): ${fmtCurrency(opt.down_payment)} em até ${opt.down_payment_installments}x`
          : `Entrada (${opt.down_payment_pct}%): ${fmtCurrency(opt.down_payment)}`;
        const lastInfo = (opt.method_code === 'SAC' || opt.method_code === 'SAC_INDEXED') && opt.last_installment
          ? ` · Última est.: ${fmtCurrency(opt.last_installment)}`
          : '';
        return `
          <div class="lotmap-opt-item" data-pay-opt="${escHtml(opt.method_code || opt.kind)}">
            <div class="lotmap-opt-top">
              <span class="lotmap-opt-name">${escHtml(opt.title)}</span>
              <span class="lotmap-opt-badge">${escHtml(opt.badge)}</span>
            </div>
            <div class="lotmap-opt-installment">
              <span class="val">${fmtCurrency(opt.first_installment)}<span style="font-size:11.5px;font-weight:600;color:#64748b">/mês</span></span>
              <span class="sub">1ª parcela · ${opt.term_months}x${lastInfo}</span>
            </div>
            <div class="lotmap-opt-meta">
              <span>${escHtml(entrySub)}</span>
              <span>Saldo: ${fmtCurrency(opt.financed_amount)}</span>
              <span>Taxa: ${escHtml(opt.rate_label)}</span>
              <span>Índice: ${escHtml(opt.index_label)}</span>
            </div>
          </div>
        `;
      }).join('');

      return `
        <div class="lotmap-terms-card" id="drawerPaymentConditionsBox">
          <div class="lotmap-terms-head">
            <span class="lotmap-terms-title">💳 Condições de Pagamento</span>
            ${res.validity_label ? `<span class="lotmap-terms-validity">${escHtml(res.validity_label)}</span>` : ''}
          </div>

          <div class="lotmap-terms-comp">
            ${res.table_name ? `<div class="lotmap-comp-row"><span>Tabela aplicada</span><strong>${escHtml(res.table_name)}</strong></div>` : ''}
            ${res.rule_name ? `<div class="lotmap-comp-row"><span>Regra comercial</span><strong>${escHtml(res.rule_name)}</strong></div>` : ''}
            <div class="lotmap-comp-row"><span>Valor base da unidade</span><strong>${fmtCurrency(res.base_price)}</strong></div>
            ${res.discount_amount > 0 ? `<div class="lotmap-comp-row discount"><span>Desconto${res.discount_pct ? ` (${res.discount_pct}%)` : ''}</span><strong>− ${fmtCurrency(res.discount_amount)}</strong></div>` : ''}
            <div class="lotmap-comp-row total"><span>Total final</span><strong>${fmtCurrency(res.final_price)}</strong></div>
          </div>

          ${res.bonus_amount > 0 || res.bonus_description ? `
            <div class="lotmap-bonus-pill">
              🎁 <strong>Bônus comercial${res.bonus_amount > 0 ? `: ${fmtCurrency(res.bonus_amount)}` : ''}</strong>
              ${res.bonus_description ? ` — ${escHtml(res.bonus_description)}` : ''}
            </div>
          ` : ''}

          ${res.payment_conditions_text ? `<div style="font-size:11.5px;color:#334155;line-height:1.45">${escHtml(res.payment_conditions_text)}</div>` : ''}

          ${optsHtml ? `<div class="lotmap-options-list">${optsHtml}</div>` : ''}

          <div class="lotmap-disclaimer">${escHtml(res.disclaimer)}</div>
        </div>
      `;
    }

    renderA11yList() {
      const box = document.getElementById('lotMapA11yList');
      if (!box) return;
      if (!this.a11yListOpen) {
        box.innerHTML = '';
        return;
      }
      const units = this.allUnits.filter((u) => this.filteredIds.has(String(u.id)));
      if (!units.length) {
        box.innerHTML = '<div style="padding:12px;color:#64748b;font-size:13px">Nenhum lote correspondente aos filtros atuais.</div>';
        return;
      }
      const limit = this.a11yLimit || 150;
      const slice = units.slice(0, limit);
      const moreBtn = units.length > limit
        ? `<button type="button" class="lotmap-btn" id="btnA11yLoadMore" style="width:100%;margin-top:8px;justify-content:center">Carregar mais (${units.length - limit} restantes)</button>`
        : '';
      box.innerHTML = slice.map((u) => {
        const disp = this.helpers.formatUnitDisplay(u, this.dev);
        const meta = getStatusMeta(u.status);
        return `
          <button type="button" class="lotmap-a11y-item" data-a11y-lot="${escHtml(u.id)}">
            <span><strong>${escHtml(disp.fullLabel)}</strong> · ${escHtml(meta.icon)} ${escHtml(meta.label)}</span>
            <strong>${fmtCurrency(u.base_price)}</strong>
          </button>
        `;
      }).join('') + moreBtn;

      box.querySelectorAll('[data-a11y-lot]').forEach((btn) => {
        btn.onclick = () => this.focusUnit(btn.dataset.a11yLot, true);
      });
      document.getElementById('btnA11yLoadMore')?.addEventListener('click', () => {
        this.a11yLimit = limit + 200;
        this.renderA11yList();
      });
    }
  }

  // Constrói geometria a partir de um mapa cadastrado na Fase 2 (Planta Vetorial ou Georreferenciado)
  function buildCustomPlanGeometry(customMap, units, helpers) {
    const unitById = new Map((units || []).map((u) => [String(u.id), u]));
    const isGeo = customMap.map_mode === 'georeferenced';
    const width = Number(customMap.canvas_width) || 1200;
    const height = Number(customMap.canvas_height) || 800;
    const rawPolys = (customMap.polygons || []).filter((p) => p.unit_id && Array.isArray(p.coordinates) && p.coordinates.length >= 3);

    let toCanvas = (pt) => pt;
    if (isGeo && rawPolys.length) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of rawPolys) {
        for (const [lng, lat] of p.coordinates) {
          if (lng < minX) minX = lng;
          if (lat < minY) minY = lat;
          if (lng > maxX) maxX = lng;
          if (lat > maxY) maxY = lat;
        }
      }
      const spanX = Math.max(1e-7, maxX - minX);
      const spanY = Math.max(1e-7, maxY - minY);
      const sc = Math.min((width - 120) / spanX, (height - 120) / spanY);
      const ox = (width - spanX * sc) / 2;
      const oy = (height - spanY * sc) / 2;
      toCanvas = ([lng, lat]) => [ox + (lng - minX) * sc, oy + (maxY - lat) * sc];
    }

    const polygons = rawPolys.map((p) => {
      const u = unitById.get(String(p.unit_id));
      const pts = p.coordinates.map((pt) => toCanvas(pt));
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, sx = 0, sy = 0;
      for (const [x, y] of pts) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        sx += x; sy += y;
      }
      return {
        unitId: String(p.unit_id),
        quadra: u ? helpers.extractQuadra(u) : '',
        lote: u ? helpers.extractLote(u) : (p.label_override || ''),
        points: pts,
        cx: sx / pts.length,
        cy: sy / pts.length,
        w: Math.max(24, maxX - minX),
        h: Math.max(20, maxY - minY)
      };
    });

    return {
      isCustom: true,
      isGeoFallback: isGeo,
      baseImageUrl: customMap.base_image_url || null,
      baseOpacity: customMap.base_opacity ?? 0.85,
      rotationDeg: customMap.rotation_deg || 0,
      width,
      height,
      blocks: [],
      polygons
    };
  }

  // Loader preguiçoso de Leaflet 1.9.4 (licença BSD-2-Clause, sem chave de API paga)
  let leafletLoadPromise = null;
  function ensureLeafletLoaded() {
    if (window.L) return Promise.resolve(window.L);
    if (leafletLoadPromise) return leafletLoadPromise;
    leafletLoadPromise = new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      link.crossOrigin = '';
      document.head.appendChild(link);
      const s = document.createElement('script');
      s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      s.crossOrigin = '';
      s.onload = () => resolve(window.L || null);
      s.onerror = () => reject(new Error('Leaflet offline'));
      document.head.appendChild(s);
    });
    return leafletLoadPromise;
  }

  window.__CALCULAR_LOT_MAP_CLASS__ = LotMapViewer;
  window.__CALCULAR_LOT_MAP__ = new LotMapViewer();
})();
