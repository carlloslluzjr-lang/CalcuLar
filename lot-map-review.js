/* ============================================================================
 * CalcuLar — Fase 2: Tela de Importação Automática e Revisão por Confiança
 *   - Upload drag-and-drop de mapa + planilha opcional de valores (desktop e mobile)
 *   - Barra de progresso por etapa (validação -> extração -> vínculo -> valores)
 *   - Mapa de revisão colorido por confiança (alta/média/baixa/sem vínculo/comum)
 *   - Edição rápida in loco, aprovação em massa, split/merge, exclusão de áreas comuns
 *   - Criação opcional de unidades faltantes em RASCUNHO sob confirmação explícita
 *   - Publicação versionada sem sobrescrever versões anteriores e Descartar seguro
 * ============================================================================ */
(function () {
  'use strict';

  const IMPORTS_KEY = 'calcular_dev_map_imports_v1';
  const MAPS_KEY = 'calcular_dev_maps_v1';

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtCurrency(v) {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(v) || 0);
  }

  function uuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'rev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function readImports() {
    try { const r = JSON.parse(localStorage.getItem(IMPORTS_KEY) || '[]'); return Array.isArray(r) ? r : []; } catch { return []; }
  }

  function writeImports(list) {
    localStorage.setItem(IMPORTS_KEY, JSON.stringify(list));
  }

  const CONF_COLORS = {
    alta: { fill: '#dcfce7', stroke: '#16a34a', text: '#14532d', label: 'Alta' },
    media: { fill: '#fef3c7', stroke: '#d97706', text: '#78350f', label: 'Média' },
    baixa: { fill: '#fee2e2', stroke: '#dc2626', text: '#7f1d1d', label: 'Baixa' },
    sem_vinculo: { fill: '#f1f5f9', stroke: '#64748b', text: '#334155', label: 'Sem vínculo' },
    non_lot_common: { fill: '#e0f2fe', stroke: '#0284c7', text: '#075985', label: 'Área comum' }
  };

  class MapAutoImportReviewModal {
    constructor(opts) {
      this.dev = opts.dev;
      this.org = opts.org;
      this.user = opts.user || null;
      this.units = opts.units || [];
      this.commercialTerms = opts.commercialTerms || {};
      this.canEdit = Boolean(opts.canEdit);
      this.onPublished = opts.onPublished || (() => {});
      this.onCreateDraftUnits = opts.onCreateDraftUnits || null;
      this.onOpenManualEditor = opts.onOpenManualEditor || null;
      this.toast = opts.toast || ((m) => alert(m));

      this.proposal = null;
      this.selectedItemId = null;
      this.mergeSourceId = null;
      this.activeFilter = 'all'; // 'all' | 'attention' | 'alta' | 'divergences' | 'diff' | 'common'
      this.listLimit = 80;
      this.historyOpen = false;
      this.reviewStartedAt = null;
      this.selectedMapFile = null;
      this.selectedSheetFile = null;
      this.overlayEl = null;
    }

    open() {
      this.mount();
    }

    close() {
      if (this.overlayEl) this.overlayEl.remove();
      this.overlayEl = null;
    }

    mount() {
      document.getElementById('lmrReviewOverlay')?.remove();
      const ov = document.createElement('div');
      ov.className = 'lmr-overlay';
      ov.id = 'lmrReviewOverlay';
      ov.innerHTML = `
        <div class="lmr-modal" role="dialog" aria-modal="true" aria-label="Importação Automática e Revisão do Mapa">
          <div class="lmr-header">
            <div>
              <h2>⚡ Importação Automática de Mapa — ${esc(this.dev.name)}</h2>
              <p id="lmrHeaderSub">Envie o arquivo vetorial da planta (e planilha opcional) para detectar quadras, lotes, áreas e valores automaticamente.</p>
            </div>
            <div class="lmr-head-actions">
              <button type="button" class="lmr-btn" id="lmrBtnHistory">📊 Histórico &amp; Qualidade</button>
              ${this.onOpenManualEditor ? '<button type="button" class="lmr-btn" id="lmrBtnOpenManual">✎ Editor manual de polígonos</button>' : ''}
              <button type="button" class="lmr-btn" id="lmrBtnClose">✕ Fechar</button>
            </div>
          </div>

          <!-- PAINEL DE HISTÓRICO, VERSÕES E INDICADORES DE QUALIDADE -->
          <div class="lmr-upload-stage" id="lmrHistoryStage" style="display:none;max-width:1120px">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
              <div>
                <h3 style="margin:0;font-size:16px">📊 Histórico de Importações, Versões e Indicadores de Qualidade</h3>
                <p style="margin:3px 0 0;font-size:12px;color:#64748b">Acompanhe precisão por formato, percentual confirmado sem correção, tempo de revisão e restaure qualquer versão anterior do mapa.</p>
              </div>
              <button type="button" class="lmr-btn" id="lmrBtnBackFromHistory">← Voltar para importação</button>
            </div>
            <div id="lmrHistoryContent" style="display:flex;flex-direction:column;gap:14px"></div>
          </div>

          <!-- ETAPA 1: UPLOAD E ANDAMENTO -->
          <div class="lmr-upload-stage" id="lmrUploadStage">
            <div class="lmr-mobile-tip">
              📱 No celular, a importação e a revisão rápida funcionam normalmente. Para ajustes finos de vértices de polígonos, prefira o computador.
            </div>

            ${!this.canEdit ? `
              <div style="padding:14px;border-radius:10px;background:#fef3c7;border:1px solid #fcd34d;color:#78350f;font-size:13px">
                🔒 Apenas proprietários e administradores podem importar, revisar e publicar mapas do empreendimento.
              </div>
            ` : `
              <div class="lmr-capture-tips" id="lmrCaptureTipsBox">
                <strong>📸 Dicas para melhor reconhecimento sem IA (100% no servidor próprio):</strong>
                <span>Prefira o <b>PDF vetorial original</b> do projeto. Para fotos, tire <b>de frente e de cima</b>, luz uniforme sem sombra/reflexo, planta plana e inteira, com pelo menos <b>1.400 px</b> de largura.</span>
              </div>

              <div class="lmr-dropzone" id="lmrDropzone" tabindex="0" role="button" aria-label="Selecionar ou arrastar arquivo do mapa">
                <div style="font-size:32px;margin-bottom:6px">🗺️</div>
                <strong style="font-size:15px">Arraste o arquivo do mapa aqui ou clique para escolher</strong>
                <div style="font-size:12.5px;color:#64748b;margin-top:6px">
                  Formatos suportados: <b>PDF (vetorial ou escaneado), Imagem (JPG, PNG, WEBP), SVG, GeoJSON, KML, KMZ (AutoCAD), Shapefile (.zip) e DXF</b> · até 50 MB
                </div>
                <input type="file" id="lmrMapFileInput" style="display:none" accept=".svg,.geojson,.json,.kml,.kmz,.zip,.dxf,.dwg,.pdf,.png,.jpg,.jpeg,.webp">
                <div id="lmrChosenMapLabel" style="margin-top:10px;font-size:12.5px;font-weight:700;color:#1468d4"></div>
              </div>

              <div id="lmrQualityBox" class="lmr-quality-box" style="display:none"></div>

              <div style="display:grid;grid-template-columns:1fr 220px;gap:12px;align-items:center;padding:12px 14px;border:1px solid var(--border,#e2e8f0);border-radius:12px;background:var(--surface-2,#f8fafc)">
                <div>
                  <strong style="font-size:13px">🎛️ Perfil de calibração da loteadora (sem IA)</strong>
                  <div style="font-size:11.5px;color:#64748b;margin-top:2px">Selecionado automaticamente pelo tipo de planta ou escolha um perfil salvo da sua empresa.</div>
                </div>
                <select id="lmrProfileSel" style="height:36px;padding:0 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:12.5px;background:#fff">
                  <option value="auto">Automático (detectar layout)</option>
                </select>
              </div>

              <details id="lmrAdvParamsBox" style="padding:10px 14px;border:1px solid var(--border,#e2e8f0);border-radius:12px;background:var(--surface-2,#f8fafc);font-size:12px">
                <summary style="cursor:pointer;font-weight:700;color:#334155">⚙ Parâmetros avançados de visão computacional (administradores)</summary>
                <div style="display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;margin-top:10px">
                  <label style="display:flex;flex-direction:column;gap:3px"><span>Limiar linha</span><input type="number" id="lmrParamLineThr" min="4" max="50" value="9" style="height:32px;padding:0 7px;border:1px solid #cbd5e1;border-radius:6px"></label>
                  <label style="display:flex;flex-direction:column;gap:3px"><span>Fechar falhas (px)</span><input type="number" id="lmrParamMorph" min="0" max="6" value="2" style="height:32px;padding:0 7px;border:1px solid #cbd5e1;border-radius:6px"></label>
                  <label style="display:flex;flex-direction:column;gap:3px"><span>Área mín. (px)</span><input type="number" id="lmrParamMinArea" min="60" max="5000" value="260" style="height:32px;padding:0 7px;border:1px solid #cbd5e1;border-radius:6px"></label>
                  <label style="display:flex;flex-direction:column;gap:3px"><span>Simplificação RDP</span><input type="number" id="lmrParamRdp" min="0.8" max="8" step="0.2" value="2.6" style="height:32px;padding:0 7px;border:1px solid #cbd5e1;border-radius:6px"></label>
                  <label style="display:flex;align-items:center;gap:6px;margin-top:14px;cursor:pointer"><input type="checkbox" id="lmrParamShadow" checked><span>Equalizar sombras</span></label>
                </div>
              </details>

              <div style="display:grid;grid-template-columns:1fr 220px;gap:12px;align-items:center;padding:12px 14px;border:1px solid var(--border,#e2e8f0);border-radius:12px;background:var(--surface-2,#f8fafc)">
                <div>
                  <strong style="font-size:13px">📐 Medida de referência para imagens sem escala (opcional)</strong>
                  <div style="font-size:11.5px;color:#64748b;margin-top:2px">Para plantas em JPG/PNG/WEBP, informe a área típica de 1 lote (m²) — ex.: <b>1000</b> ou <b>250</b> — para estimar a área de todos os polígonos segmentados.</div>
                </div>
                <input type="number" id="lmrRefAreaInput" min="20" max="50000" step="1" placeholder="Ex.: 1000 m²" style="height:36px;padding:0 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px">
              </div>

              <div style="display:grid;grid-template-columns:1fr auto;gap:12px;align-items:center;padding:12px 14px;border:1px solid var(--border,#e2e8f0);border-radius:12px;background:var(--surface-2,#f8fafc)">
                <div>
                  <strong style="font-size:13px">📊 Planilha complementar de valores / áreas (opcional)</strong>
                  <div style="font-size:11.5px;color:#64748b;margin-top:2px">Excel (.xlsx, .xls) ou CSV com colunas Quadra, Lote, Área e Valor. Aplicada somente quando o lote ainda não tiver valor no cadastro ou na tabela comercial.</div>
                  <div id="lmrChosenSheetLabel" style="font-size:11.5px;font-weight:700;color:#15803d;margin-top:4px"></div>
                </div>
                <div>
                  <input type="file" id="lmrSheetFileInput" style="display:none" accept=".xlsx,.xls,.csv,.txt">
                  <button type="button" class="lmr-btn" id="lmrBtnPickSheet">📎 Anexar planilha</button>
                </div>
              </div>

              <div id="lmrAiOptionBox" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 14px;border:1px dashed var(--border,#cbd5e1);border-radius:12px;background:var(--surface-2,#f8fafc)">
                <div style="flex:1;min-width:240px">
                  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;font-weight:700;color:#334155">
                    <input type="checkbox" id="lmrUseAiChk" disabled>
                    <span>✨ Apoio opcional de IA externa (desligado por padrão)</span>
                  </label>
                  <div id="lmrAiOptionStatus" style="font-size:11.5px;color:#64748b;margin-top:3px">Fluxo padrão 100% sem IA no servidor próprio. Marque apenas se quiser complementar com um provedor conectado.</div>
                </div>
                <button type="button" class="lmr-btn" id="lmrBtnOpenAiConfig">⚙ Configurar IA</button>
              </div>

              <div class="lmr-progress-box" id="lmrProgressBox" role="status" aria-live="polite">
                <div style="display:flex;justify-content:space-between;font-size:12.5px;font-weight:700;color:#1e40af">
                  <span id="lmrProgressText">Iniciando...</span>
                  <span id="lmrProgressPct">0%</span>
                </div>
                <div class="lmr-progress-track"><div class="lmr-progress-fill" id="lmrProgressFill"></div></div>
              </div>

              <div id="lmrUploadError" style="display:none;padding:12px 14px;border-radius:10px;background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;font-size:12.5px;line-height:1.45"></div>

              <div style="display:flex;justify-content:flex-end;gap:10px">
                <button type="button" class="lmr-btn primary" id="lmrBtnStartAnalyze" disabled>⚡ Analisar mapa e gerar proposta</button>
              </div>
            `}
          </div>

          <!-- ETAPA 2: TELA DE REVISÃO OBRIGATÓRIA ANTES DE PUBLICAR -->
          <div class="lmr-review-stage" id="lmrReviewStage">
            <div class="lmr-kpi-bar" id="lmrKpiBar"></div>

            <div class="lmr-review-grid">
              <div class="lmr-map-pane">
                <div class="lmr-map-bar">
                  <div class="lmr-conf-legend">
                    <span><i class="lmr-dot alta"></i>Alta</span>
                    <span><i class="lmr-dot media"></i>Média</span>
                    <span><i class="lmr-dot baixa"></i>Baixa</span>
                    <span><i class="lmr-dot sem"></i>Sem vínculo</span>
                    <span><i class="lmr-dot comum"></i>Área comum</span>
                  </div>
                  <div style="font-size:11.5px;color:#475569;font-weight:700" id="lmrStrategyBadge"></div>
                </div>
                <div class="lmr-svg-wrap">
                  <svg class="lmr-svg" id="lmrReviewSvg" xmlns="http://www.w3.org/2000/svg"></svg>
                </div>
              </div>

              <div class="lmr-list-pane">
                <div class="lmr-list-head">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:13px">Itens detectados na planta</strong>
                    <button type="button" class="lmr-btn success" style="height:28px;font-size:11.5px;padding:0 9px" id="lmrBtnBatchApprove">✓ Aprovar alta confiança</button>
                  </div>
                  <div class="lmr-filter-pills" id="lmrFilterPills">
                    <button type="button" class="lmr-pill-btn active" data-lmr-filter="all">Todos</button>
                    <button type="button" class="lmr-pill-btn" data-lmr-filter="attention">Pedem atenção</button>
                    <button type="button" class="lmr-pill-btn" data-lmr-filter="alta">Alta</button>
                    <button type="button" class="lmr-pill-btn" data-lmr-filter="divergences">Divergências</button>
                    <button type="button" class="lmr-pill-btn" data-lmr-filter="no_price">Sem valor</button>
                    <button type="button" class="lmr-pill-btn" data-lmr-filter="diff" id="lmrBtnFilterDiff" style="display:none">🔀 Diferenças</button>
                    <button type="button" class="lmr-pill-btn" data-lmr-filter="common">Áreas comuns</button>
                  </div>
                  <div id="lmrAiReportBanner" style="display:none;padding:8px 10px;border-radius:8px;background:#f5f3ff;border:1px solid #c4b5fd;color:#4c1d95;font-size:11.5px;line-height:1.45"></div>
                  ${this.canEdit ? `
                    <div class="lmr-assist-box" id="lmrAiAssistBox">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
                        <strong style="font-size:11.5px;color:#312e81">💬 Assistente de revisão (aprovação obrigatória)</strong>
                        <button type="button" class="lmr-mini-btn" id="lmrBtnAiAssistUndo" disabled title="Desfazer última ação do assistente">↩ Desfazer (0)</button>
                      </div>
                      <div style="display:flex;gap:5px">
                        <input id="lmrAiAssistInput" class="lmr-assist-input" placeholder='Ex.: "marque como áreas comuns os polígonos sem número"' aria-label="Comando em linguagem natural para revisar o mapa">
                        <button type="button" class="lmr-btn primary" id="lmrBtnAiAssistRun" style="height:31px;padding:0 10px;font-size:11.5px">✨ Propor</button>
                      </div>
                      <div class="lmr-assist-chips">
                        <button type="button" class="lmr-assist-chip" data-assist-cmd="marque como áreas comuns os polígonos sem número">Sem número → área comum</button>
                        <button type="button" class="lmr-assist-chip" data-assist-cmd="mostre os lotes sem valor">Mostrar sem valor</button>
                      </div>
                      <div id="lmrAiAssistPreview" class="lmr-assist-preview" style="display:none"></div>
                    </div>
                  ` : ''}
                  <div id="lmrDiffBanner" style="display:none;padding:7px 9px;border-radius:8px;background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af;font-size:11px;line-height:1.4"></div>
                  <div id="lmrPendenciesBanner" style="display:none;padding:7px 9px;border-radius:8px;background:#fffbeb;border:1px solid #fcd34d;color:#92400e;font-size:11px;line-height:1.4"></div>
                </div>
                <div class="lmr-items-scroll" id="lmrItemsList"></div>
              </div>
            </div>

            <div class="lmr-footer">
              <div id="lmrAuditStamp" style="color:#475569"></div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                ${this.canEdit ? '<button type="button" class="lmr-btn" id="lmrBtnReprocess" title="Reprocessar o arquivo com os parâmetros atuais sem reenviar">🔄 Reprocessar</button><button type="button" class="lmr-btn" id="lmrBtnSaveProfile" title="Salvar estes parâmetros como perfil da loteadora">💾 Salvar perfil</button>' : ''}
                <button type="button" class="lmr-btn danger" id="lmrBtnDiscard">🗑 Descartar importação</button>
                <button type="button" class="lmr-btn" id="lmrBtnBackUpload">← Trocar arquivo</button>
                <button type="button" class="lmr-btn success" id="lmrBtnConfirmPublish">🚀 Confirmar e Publicar Mapa</button>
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
      document.getElementById('lmrBtnClose').onclick = () => this.close();
      document.getElementById('lmrBtnHistory')?.addEventListener('click', () => this.toggleHistoryPanel(true));
      document.getElementById('lmrBtnBackFromHistory')?.addEventListener('click', () => this.toggleHistoryPanel(false));
      document.getElementById('lmrBtnOpenManual')?.addEventListener('click', () => {
        this.close();
        if (this.onOpenManualEditor) this.onOpenManualEditor();
      });

      if (!this.canEdit) return;

      const dz = document.getElementById('lmrDropzone');
      const mapInp = document.getElementById('lmrMapFileInput');
      const sheetInp = document.getElementById('lmrSheetFileInput');

      dz.onclick = () => mapInp.click();
      dz.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); mapInp.click(); } };
      dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
      dz.ondragleave = () => dz.classList.remove('dragover');
      dz.ondrop = (e) => {
        e.preventDefault();
        dz.classList.remove('dragover');
        if (e.dataTransfer?.files?.[0]) this.setSelectedMapFile(e.dataTransfer.files[0]);
      };

      mapInp.onchange = (e) => { if (e.target.files?.[0]) this.setSelectedMapFile(e.target.files[0]); };
      document.getElementById('lmrBtnPickSheet').onclick = () => sheetInp.click();
      sheetInp.onchange = (e) => {
        if (e.target.files?.[0]) {
          this.selectedSheetFile = e.target.files[0];
          document.getElementById('lmrChosenSheetLabel').textContent = `✓ Planilha: ${this.selectedSheetFile.name}`;
        }
      };

      document.getElementById('lmrBtnStartAnalyze').onclick = () => this.runAnalysis();
      document.getElementById('lmrBtnBatchApprove').onclick = () => this.batchApproveHighConfidence();
      document.getElementById('lmrBtnAiAssistRun')?.addEventListener('click', () => this.runAiAssistantCommand());
      document.getElementById('lmrAiAssistInput')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); this.runAiAssistantCommand(); }
      });
      document.getElementById('lmrBtnAiAssistUndo')?.addEventListener('click', () => this.undoLastAssistantAction());
      document.querySelectorAll('[data-assist-cmd]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const inp = document.getElementById('lmrAiAssistInput');
          if (inp) inp.value = btn.dataset.assistCmd;
          this.runAiAssistantCommand();
        });
      });
      document.getElementById('lmrBtnOpenAiConfig')?.addEventListener('click', () => {
        this.close();
        window.__CALCULAR_AI_INTEGRATIONS__?.openAiTab?.();
      });
      document.getElementById('lmrProfileSel')?.addEventListener('change', (e) => this.applySelectedProfileParams(e.target.value));
      document.getElementById('lmrBtnReprocess')?.addEventListener('click', () => this.reprocessWithCurrentParams());
      document.getElementById('lmrBtnSaveProfile')?.addEventListener('click', () => this.saveCalibrationProfilePrompt());
      this.loadCalibrationProfiles();
      this.refreshAiAvailability();
      document.getElementById('lmrBtnDiscard').onclick = () => this.discardImport();
      document.getElementById('lmrBtnBackUpload').onclick = () => this.showUploadView();
      document.getElementById('lmrBtnConfirmPublish').onclick = () => this.confirmAndPublish();

      this.overlayEl.querySelectorAll('[data-lmr-filter]').forEach((btn) => {
        btn.onclick = () => {
          this.activeFilter = btn.dataset.lmrFilter;
          this.listLimit = 80;
          this.overlayEl.querySelectorAll('[data-lmr-filter]').forEach((b) => b.classList.toggle('active', b === btn));
          this.renderReview();
        };
      });
    }

    getPublishedMapForDev() {
      try {
        const all = JSON.parse(localStorage.getItem(MAPS_KEY) || '[]');
        return all.filter((m) => String(m.development_id) === String(this.dev.id)).find((m) => m.is_published) || null;
      } catch { return null; }
    }

    toggleHistoryPanel(open) {
      this.historyOpen = Boolean(open);
      const hist = document.getElementById('lmrHistoryStage');
      const up = document.getElementById('lmrUploadStage');
      const rev = document.getElementById('lmrReviewStage');
      if (this.historyOpen) {
        if (up) up.style.display = 'none';
        if (rev) rev.classList.remove('show');
        if (hist) hist.style.display = 'flex';
        this.renderHistoryAndQuality();
      } else {
        if (hist) hist.style.display = 'none';
        if (this.proposal) rev?.classList.add('show');
        else if (up) up.style.display = 'flex';
      }
    }

    renderHistoryAndQuality() {
      const box = document.getElementById('lmrHistoryContent');
      if (!box) return;
      const imports = readImports().filter((i) => String(i.development_id) === String(this.dev.id));
      let versions = [];
      try {
        versions = JSON.parse(localStorage.getItem(MAPS_KEY) || '[]')
          .filter((m) => String(m.development_id) === String(this.dev.id))
          .sort((a, b) => (b.version_number || 0) - (a.version_number || 0));
      } catch {}

      const pubImports = imports.filter((i) => i.status === 'publicada' && i.quality_metrics);
      const avgNoEdit = pubImports.length
        ? Math.round((pubImports.reduce((s, i) => s + Number(i.quality_metrics.confirmed_without_edit_pct || 0), 0) / pubImports.length) * 10) / 10
        : null;
      const avgRevSec = pubImports.length
        ? Math.round(pubImports.reduce((s, i) => s + Number(i.quality_metrics.review_duration_sec || 0), 0) / pubImports.length)
        : null;
      const avgLinkedPct = pubImports.length
        ? Math.round((pubImports.reduce((s, i) => s + ((Number(i.quality_metrics.linked_count) || 0) / Math.max(1, Number(i.quality_metrics.total_lots) || 1)) * 100, 0) / pubImports.length) * 10) / 10
        : null;

      box.innerHTML = `
        <div class="lmr-kpi-bar" style="border:1px solid #e2e8f0;border-radius:12px">
          <div class="lmr-kpi"><span>Importações registradas</span><strong>${imports.length}</strong></div>
          <div class="lmr-kpi"><span>Versões do mapa</span><strong>${versions.length}</strong></div>
          <div class="lmr-kpi"><span>Vínculo médio</span><strong>${avgLinkedPct !== null ? `${avgLinkedPct}%` : '—'}</strong></div>
          <div class="lmr-kpi"><span>Confirmados s/ ajuste</span><strong>${avgNoEdit !== null ? `${avgNoEdit}%` : '—'}</strong></div>
          <div class="lmr-kpi"><span>Tempo médio revisão</span><strong>${avgRevSec !== null ? `${avgRevSec}s` : '—'}</strong></div>
          <div class="lmr-kpi"><span>Versão publicada</span><strong>${versions.find((v) => v.is_published) ? `v${versions.find((v) => v.is_published).version_number}` : 'Nenhuma'}</strong></div>
        </div>

        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:12px">
          <strong style="font-size:13px;display:block;margin-bottom:8px">🗂 Versões salvas do mapa (rollback sem perda de histórico)</strong>
          ${versions.length ? versions.map((v) => `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 10px;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:6px;background:${v.is_published ? '#f0fdf4' : '#f8fafc'}">
              <div style="font-size:12px">
                <strong>v${v.version_number}</strong> ${v.is_published ? '<span class="lmr-badge alta">● Publicada</span>' : ''}
                — ${esc(v.version_label || 'Versão do mapa')} · ${(v.polygons || []).length} lotes · ${v.created_at ? new Date(v.created_at).toLocaleString('pt-BR') : ''}
              </div>
              ${this.canEdit && !v.is_published ? `<button type="button" class="lmr-mini-btn ok" data-lmr-rollback="${esc(v.id)}">↩ Restaurar e publicar v${v.version_number}</button>` : ''}
            </div>
          `).join('') : '<div style="font-size:12px;color:#64748b">Nenhuma versão salva ainda.</div>'}
        </div>

        <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:12px">
          <strong style="font-size:13px;display:block;margin-bottom:8px">📈 Indicadores de qualidade por importação</strong>
          ${imports.length ? `
            <div style="overflow-x:auto">
              <table style="width:100%;border-collapse:collapse;font-size:12px">
                <thead>
                  <tr style="background:#f8fafc;text-align:left;border-bottom:1px solid #e2e8f0">
                    <th style="padding:7px">Data</th><th style="padding:7px">Arquivo / Formato</th><th style="padding:7px">Situação</th><th style="padding:7px">Lotes / Vínculo</th><th style="padding:7px">Confirm. s/ ajuste</th><th style="padding:7px">Tempo rev.</th><th style="padding:7px">Autor</th>
                  </tr>
                </thead>
                <tbody>
                  ${imports.map((im) => {
                    const qm = im.quality_metrics || {};
                    return `
                      <tr style="border-bottom:1px solid #f1f5f9">
                        <td style="padding:7px">${esc(new Date(im.published_at || im.discarded_at || Date.now()).toLocaleString('pt-BR'))}</td>
                        <td style="padding:7px"><strong>${esc(im.source_filename)}</strong> <span class="lmr-badge src">${esc(im.source_format)}</span></td>
                        <td style="padding:7px"><span class="lmr-badge ${im.status === 'publicada' ? 'alta' : 'sem_vinculo'}">${esc(im.status)}</span></td>
                        <td style="padding:7px">${qm.total_lots != null ? `${qm.linked_count || 0}/${qm.total_lots}` : '—'}</td>
                        <td style="padding:7px">${qm.confirmed_without_edit_pct != null ? `${qm.confirmed_without_edit_pct}%` : '—'}</td>
                        <td style="padding:7px">${qm.review_duration_sec != null ? `${qm.review_duration_sec}s` : '—'}</td>
                        <td style="padding:7px">${esc(im.published_by || im.imported_by || '—')}</td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          ` : '<div style="font-size:12px;color:#64748b">Nenhuma importação registrada para este empreendimento ainda.</div>'}
        </div>
      `;

      box.querySelectorAll('[data-lmr-rollback]').forEach((btn) => {
        btn.onclick = () => this.rollbackToMapVersion(btn.dataset.lmrRollback);
      });
    }

    rollbackToMapVersion(verId) {
      if (!this.canEdit) return;
      let allMaps = [];
      try { allMaps = JSON.parse(localStorage.getItem(MAPS_KEY) || '[]'); } catch { return; }
      const src = allMaps.find((m) => String(m.id) === String(verId));
      if (!src) return;
      if (!confirm(`Restaurar v${src.version_number} como nova versão publicada? O histórico anterior será preservado.`)) return;
      const devVers = allMaps.filter((m) => String(m.development_id) === String(this.dev.id));
      const nextVer = devVers.reduce((mx, v) => Math.max(mx, v.version_number || 0), 0) + 1;
      for (const m of allMaps) {
        if (String(m.development_id) === String(this.dev.id)) { m.is_current = false; m.is_published = false; }
      }
      const restored = {
        ...JSON.parse(JSON.stringify(src)),
        id: uuid(),
        version_number: nextVer,
        version_label: `Restaurado da v${src.version_number}`,
        is_current: true,
        is_published: true,
        published_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      allMaps.push(restored);
      localStorage.setItem(MAPS_KEY, JSON.stringify(allMaps));
      this.toast(`Versão v${src.version_number} restaurada e publicada como v${nextVer}.`);
      this.onPublished(restored);
      this.renderHistoryAndQuality();
    }

    getBuiltinCalibrationPresets() {
      return [
        {
          id: 'preset-masterplan-colorido', name: 'Masterplan Renderizado (Colorido)', layout_type: 'masterplan_colorido', is_preset: true,
          params: { line_threshold: 9, morph_close_px: 2, min_lot_area_px: 260, rdp_epsilon: 2.6, shadow_equalize: false }
        },
        {
          id: 'preset-cad-fundo-branco', name: 'Planta CAD / PDF Fundo Branco', layout_type: 'cad_fundo_branco', is_preset: true,
          params: { line_threshold: 22, morph_close_px: 2, min_lot_area_px: 200, rdp_epsilon: 2.0, shadow_equalize: true }
        },
        {
          id: 'preset-foto-planta-impressa', name: 'Foto de Planta Impressa (Celular / Sombras)', layout_type: 'foto_planta_impressa', is_preset: true,
          params: { line_threshold: 16, morph_close_px: 4, min_lot_area_px: 180, rdp_epsilon: 2.4, shadow_equalize: true }
        }
      ];
    }

    async loadCalibrationProfiles() {
      const builtins = this.getBuiltinCalibrationPresets();
      this.calibrationProfiles = [...builtins];
      const sel = document.getElementById('lmrProfileSel');
      if (!sel) return;
      const orgId = this.org?.id || 'admin-org';
      const isLocalHost = ['localhost', '127.0.0.1'].includes(String(location.hostname || '').toLowerCase());
      const B = window.__CALCULAR_APP_BRIDGE__;
      const ctx = B?.getContext?.() || {};
      const useRemoteRest = Boolean(B?.rest && (!isLocalHost || !ctx.isAdminLocal));

      try {
        if (useRemoteRest) {
          const rows = await B.rest(`map_calibration_profiles?select=*&organization_id=eq.${encodeURIComponent(orgId)}&order=updated_at.desc`);
          if (Array.isArray(rows) && rows.length) {
            const mapped = rows.map((r) => ({
              id: r.id, name: r.name, layout_type: r.layout_type || 'auto', is_preset: false,
              params: r.params_json || {}, reference_lot_area_m2: r.reference_lot_area_m2
            }));
            this.calibrationProfiles = [...builtins, ...mapped];
          }
        } else {
          const r = await fetch(`/api/map-vision/profiles?organization_id=${encodeURIComponent(orgId)}`);
          if (r.ok) {
            const d = await r.json();
            if (Array.isArray(d.profiles) && d.profiles.length) this.calibrationProfiles = d.profiles;
          }
        }
      } catch {}
      sel.innerHTML = `<option value="auto">Automático (detectar layout)</option>` +
        this.calibrationProfiles.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.is_preset ? '' : ' ★'}</option>`).join('');
    }

    applySelectedProfileParams(profileId) {
      const p = (this.calibrationProfiles || []).find((x) => x.id === profileId);
      if (!p?.params) return;
      const setVal = (id, v) => { const el = document.getElementById(id); if (el && v != null) el.value = v; };
      setVal('lmrParamLineThr', p.params.line_threshold);
      setVal('lmrParamMorph', p.params.morph_close_px);
      setVal('lmrParamMinArea', p.params.min_lot_area_px);
      setVal('lmrParamRdp', p.params.rdp_epsilon);
      const sh = document.getElementById('lmrParamShadow');
      if (sh && p.params.shadow_equalize !== undefined) sh.checked = Boolean(p.params.shadow_equalize);
      if (p.reference_lot_area_m2 && !document.getElementById('lmrRefAreaInput')?.value) {
        setVal('lmrRefAreaInput', p.reference_lot_area_m2);
      }
    }

    readCurrentCalibrationParams() {
      const selId = document.getElementById('lmrProfileSel')?.value || 'auto';
      const prof = (this.calibrationProfiles || []).find((x) => x.id === selId);
      return {
        profile_id: prof?.id || null,
        layout_type: prof?.layout_type || this.lastQualityReport?.suggested_layout || 'auto',
        line_threshold: Number(document.getElementById('lmrParamLineThr')?.value || 9),
        morph_close_px: Number(document.getElementById('lmrParamMorph')?.value ?? 2),
        min_lot_area_px: Number(document.getElementById('lmrParamMinArea')?.value || 260),
        rdp_epsilon: Number(document.getElementById('lmrParamRdp')?.value || 2.6),
        shadow_equalize: Boolean(document.getElementById('lmrParamShadow')?.checked)
      };
    }

    async saveCalibrationProfilePrompt() {
      const name = prompt('Nome do perfil de calibração (ex.: Loteadora Alpha — Masterplan):', `${this.dev?.name || 'Perfil'} — Calibrado`);
      if (!name || name.trim().length < 2) return;
      const params = this.readCurrentCalibrationParams();
      const refAreaVal = parseFloat(document.getElementById('lmrRefAreaInput')?.value || '0');
      const orgId = this.org?.id || 'admin-org';
      const isLocalHost = ['localhost', '127.0.0.1'].includes(String(location.hostname || '').toLowerCase());
      const B = window.__CALCULAR_APP_BRIDGE__;
      const ctx = B?.getContext?.() || {};
      const useRemoteRest = Boolean(B?.rest && (!isLocalHost || !ctx.isAdminLocal));

      try {
        let savedId = null;
        if (useRemoteRest) {
          const resRows = await B.rest('map_calibration_profiles?select=*', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              organization_id: orgId,
              development_id: this.dev?.id || null,
              name: name.trim().slice(0, 120),
              layout_type: params.layout_type || 'auto',
              params_json: params,
              reference_lot_area_m2: isFinite(refAreaVal) && refAreaVal >= 20 ? refAreaVal : null
            })
          });
          savedId = Array.isArray(resRows) ? resRows[0]?.id : resRows?.id;
        } else {
          const r = await fetch('/api/map-vision/profiles', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              organization_id: orgId,
              development_id: this.dev?.id || null,
              actor_role: this.org?.role || 'owner',
              name: name.trim(),
              layout_type: params.layout_type,
              params,
              reference_lot_area_m2: isFinite(refAreaVal) && refAreaVal >= 20 ? refAreaVal : null
            })
          });
          const d = await r.json();
          if (!r.ok || !d.ok) throw new Error(d.error || 'Erro ao salvar perfil.');
          savedId = d.profile?.id;
        }
        await this.loadCalibrationProfiles();
        const sel = document.getElementById('lmrProfileSel');
        if (sel && savedId) sel.value = savedId;
        this.toast(`Perfil de calibração "${name.trim()}" salvo para próximas importações sem IA!`);
      } catch (err) {
        this.toast(err?.message || 'Erro ao salvar perfil.');
      }
    }

    async reprocessWithCurrentParams() {
      if (!this.selectedMapFile) {
        this.toast('Selecione um arquivo primeiro para reprocessar.');
        return;
      }
      this.showUploadView();
      await this.runAnalysis();
    }

    async setSelectedMapFile(file) {
      this.selectedMapFile = file;
      this.lastQualityReport = null;
      document.getElementById('lmrChosenMapLabel').textContent = `📄 Arquivo selecionado: ${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
      const startBtn = document.getElementById('lmrBtnStartAnalyze');
      const errBox = document.getElementById('lmrUploadError');
      const qBox = document.getElementById('lmrQualityBox');
      errBox.style.display = 'none';

      if (window.__CALCULAR_MAP_QUALITY__?.evaluateMapFileQuality) {
        if (qBox) {
          qBox.style.display = 'block';
          qBox.className = 'lmr-quality-box';
          qBox.innerHTML = '<div style="font-size:12px;color:#475569">🔎 Avaliando qualidade do arquivo (resolução, nitidez, iluminação, segurança)...</div>';
        }
        const rep = await window.__CALCULAR_MAP_QUALITY__.evaluateMapFileQuality(file);
        this.lastQualityReport = rep;

        if (!rep.ok) {
          if (qBox) qBox.style.display = 'none';
          errBox.textContent = rep.error || 'Arquivo inválido ou bloqueado por segurança.';
          errBox.style.display = 'block';
          startBtn.disabled = true;
          return;
        }

        // Seleciona perfil compatível automaticamente se estiver em "auto"
        const profSel = document.getElementById('lmrProfileSel');
        if (profSel && profSel.value === 'auto' && rep.suggested_layout) {
          const match = (this.calibrationProfiles || []).find((p) => p.layout_type === rep.suggested_layout);
          if (match) {
            profSel.value = match.id;
            this.applySelectedProfileParams(match.id);
          }
        }

        const gradeMeta = {
          otima: { cls: 'ok', label: 'Ótima' },
          boa: { cls: 'ok', label: 'Boa' },
          fraca: { cls: 'warn', label: 'Fraca' },
          insuficiente: { cls: 'danger', label: 'Insuficiente' }
        }[rep.quality_grade] || { cls: 'warn', label: rep.quality_grade };

        const metricsLine = rep.file_kind === 'image'
          ? `Resolução: <b>${rep.width_px}×${rep.height_px} px</b> · Nitidez: <b>${rep.sharpness_laplacian}</b> · Contraste: <b>${rep.contrast_score}%</b> · Iluminação: <b>${rep.illumination_uniformity}%</b> · Inclinação: <b>${rep.skew_deg}°</b>`
          : (rep.file_kind === 'pdf'
              ? `Tipo de PDF: <b>${esc(rep.pdf_classification)}</b> · Páginas: <b>${rep.page_count}</b>${rep.effective_dpi ? ` · DPI est.: <b>~${rep.effective_dpi}</b>` : ''}`
              : `Formato vetorial nativo · Precisão geométrica máxima`);

        const warnHtml = (rep.warnings || []).length
          ? `<ul style="margin:5px 0 0;padding-left:16px;font-size:11.5px">${rep.warnings.map((w) => `<li>${esc(w.message)}</li>`).join('')}</ul>`
          : '';
        const recHtml = (rep.recommendations || []).length
          ? `<div style="margin-top:5px;font-size:11.5px"><b>Orientação:</b> ${esc(rep.recommendations.join(' '))}</div>`
          : '';
        const overrideHtml = rep.quality_grade === 'insuficiente'
          ? `<label style="display:flex;align-items:center;gap:7px;margin-top:8px;font-size:12px;font-weight:700;cursor:pointer;color:#991b1b"><input type="checkbox" id="lmrForceLowQualityChk"> Seguir mesmo assim por minha conta (qualidade insuficiente — recomendo reenviar melhor)</label>`
          : '';

        if (qBox) {
          qBox.className = `lmr-quality-box grade-${gradeMeta.cls}`;
          qBox.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>Qualidade do arquivo: <span class="lmr-q-badge ${gradeMeta.cls}">${gradeMeta.label} (${rep.quality_score}/100)</span></strong>
              <span style="font-size:11px;color:#475569">Processamento 100% no servidor próprio (sem envio externo)</span>
            </div>
            <div style="font-size:11.5px;margin-top:4px;color:#334155">${metricsLine}</div>
            ${warnHtml}${recHtml}${overrideHtml}
          `;
          qBox.style.display = 'block';
        }

        if (rep.quality_grade === 'insuficiente') {
          startBtn.disabled = true;
          document.getElementById('lmrForceLowQualityChk')?.addEventListener('change', (ev) => {
            startBtn.disabled = !ev.target.checked;
          });
        } else {
          startBtn.disabled = false;
        }
        return;
      }

      startBtn.disabled = false;
    }

    showUploadView() {
      document.getElementById('lmrUploadStage').style.display = 'flex';
      document.getElementById('lmrReviewStage').classList.remove('show');
    }

    async refreshAiAvailability() {
      const chk = document.getElementById('lmrUseAiChk');
      const statusEl = document.getElementById('lmrAiOptionStatus');
      if (!chk || !statusEl) return;
      if (!window.__CALCULAR_AI_INTEGRATIONS__?.callAiGateway) {
        chk.disabled = true;
        chk.checked = false;
        statusEl.textContent = 'Módulo de IA indisponível neste modo. A importação seguirá pelo modo sem IA.';
        return;
      }
      try {
        const st = await window.__CALCULAR_AI_INTEGRATIONS__.callAiGateway('get_state', { development_id: this.dev?.id });
        if (!st?.ok) {
          chk.disabled = true;
          chk.checked = false;
          statusEl.textContent = 'Servidor de IA indisponível — a importação seguirá normalmente no modo sem IA.';
          return;
        }
        const conns = Array.isArray(st.connections) ? st.connections : [];
        const primary = conns.find((c) => c.status === 'connected' && c.priority_role === 'primary');
        const fallback = conns.find((c) => c.status === 'connected' && c.priority_role === 'fallback');
        const quota = st.quota || {};

        if (quota.reason === 'plan_not_eligible') {
          chk.disabled = true;
          chk.checked = false;
          statusEl.textContent = 'Disponível a partir do plano Imobiliárias, Incorporadoras e Loteadoras. O modo sem IA continua ativo.';
          return;
        }
        if (quota.reason === 'development_disabled') {
          chk.disabled = true;
          chk.checked = false;
          statusEl.textContent = 'IA desativada para este empreendimento nas configurações. Usando modo sem IA.';
          return;
        }
        if (quota.reason === 'consent_required') {
          chk.disabled = true;
          chk.checked = false;
          statusEl.textContent = 'Consentimento LGPD pendente — clique em "Configurar IA" para aceitar antes de usar. O modo sem IA funciona normalmente.';
          return;
        }
        if (!primary) {
          chk.disabled = true;
          chk.checked = false;
          statusEl.textContent = 'Nenhum provedor de IA conectado ainda. Conecte em "Configurar IA" ou importe no modo sem IA.';
          return;
        }
        if (!quota.allowed) {
          chk.disabled = true;
          chk.checked = false;
          statusEl.textContent = `${quota.message || 'Limite mensal de IA atingido.'} A importação continuará pelo modo sem IA.`;
          return;
        }
        // REGRA OBRIGATÓRIA: camada de IA opcional SEMPRE desligada por padrão!
        chk.disabled = false;
        chk.checked = false;
        statusEl.innerHTML = `Opcional (desligado por padrão — o reconhecimento acima já roda 100% sem IA). Se marcado, usará <b>1º ${esc(primary.display_name || primary.provider)}</b>${fallback ? ` → 2º ${esc(fallback.display_name || fallback.provider)}` : ''}.`;
      } catch {
        chk.disabled = true;
        chk.checked = false;
        statusEl.textContent = 'Não foi possível verificar a IA agora. Modo sem IA permanece disponível.';
      }
    }

    async readImageBase64ForAi(file, baseProposal) {
      try {
        if (baseProposal?.base_image_data_url && String(baseProposal.base_image_data_url).startsWith('data:image/')) {
          const [meta, b64] = String(baseProposal.base_image_data_url).split(',');
          const mime = (meta.match(/data:(image\/[a-z+]+);base64/i) || [])[1] || 'image/jpeg';
          return { base64: b64, mime };
        }
        if (file && /^image\/(png|jpeg|jpg|webp)$/i.test(file.type || '')) {
          const buf = await file.arrayBuffer();
          if (buf.byteLength <= 10 * 1024 * 1024) {
            let bin = '';
            const bytes = new Uint8Array(buf);
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            return { base64: btoa(bin), mime: file.type === 'image/jpg' ? 'image/jpeg' : file.type };
          }
        }
      } catch {}
      return { base64: null, mime: null };
    }

    async runAnalysis() {
      if (!this.selectedMapFile || !window.__CALCULAR_MAP_AUTO_IMPORT__) return;
      const errBox = document.getElementById('lmrUploadError');
      const progBox = document.getElementById('lmrProgressBox');
      errBox.style.display = 'none';
      progBox.classList.add('show');

      const setProg = (pct, text) => {
        document.getElementById('lmrProgressPct').textContent = `${pct}%`;
        document.getElementById('lmrProgressFill').style.width = `${pct}%`;
        document.getElementById('lmrProgressText').textContent = text;
      };

      try {
        const refAreaVal = parseFloat(document.getElementById('lmrRefAreaInput')?.value || '0');
        const useAi = Boolean(document.getElementById('lmrUseAiChk')?.checked && !document.getElementById('lmrUseAiChk')?.disabled);
        const calibrationParams = this.readCurrentCalibrationParams();

        const res = await window.__CALCULAR_MAP_AUTO_IMPORT__.analyzeMapImport({
          file: this.selectedMapFile,
          spreadsheetFile: this.selectedSheetFile,
          dev: this.dev,
          org: this.org,
          units: this.units,
          commercialTerms: this.commercialTerms,
          referenceLotAreaM2: isFinite(refAreaVal) && refAreaVal >= 20 ? refAreaVal : null,
          calibrationParams,
          onProgress: (pct, text) => setProg(useAi ? Math.min(75, Math.round(pct * 0.75)) : pct, text)
        });
        res.quality_report = this.lastQualityReport || null;
        res.calibration_params = calibrationParams;

        if (!res.ok) {
          errBox.textContent = res.error || 'Falha ao analisar o arquivo.';
          errBox.style.display = 'block';
          return;
        }

        // Enriquecimento de condições comerciais e origens mesmo no modo sem IA
        const matcher = window.__CALCULAR_MAP_AI_MATCHER__;
        if (matcher) {
          const unitById = new Map((this.units || []).map((u) => [String(u.id), u]));
          for (const it of (res.items || [])) {
            if (!it.data_origins) {
              it.data_origins = {
                label: it.raw_label ? 'planta (OCR)' : (it.suggested_unit_id ? 'cadastro' : 'planta (OCR)'),
                area: it.printed_area_m2 ? 'planta (OCR)' : (it.suggested_unit_id ? 'cadastro' : 'planta (OCR)'),
                price: (it.price_source === 'unidade_cadastrada' || it.price_source === 'tabela_regras')
                  ? 'cadastro'
                  : (it.price_source === 'quadro_planta_sugestao' ? 'planta (OCR)' : (it.price_source === 'planilha' ? 'planilha' : 'sem_valor'))
              };
            }
            const linked = it.suggested_unit_id ? unitById.get(String(it.suggested_unit_id)) : null;
            if (linked && !it.payment_conditions_snippet) {
              it.payment_conditions_snippet = matcher.computePaymentConditionsSnippet(linked, this.dev, this.commercialTerms, this.org);
            }
          }
        }

        // Camada opcional de IA no servidor + validação determinística anti-alucinação
        if (useAi && matcher && window.__CALCULAR_AI_INTEGRATIONS__?.callAiGateway) {
          setProg(82, 'Enviando planta e contexto técnico (sem PII) ao provedor de IA...');
          const safeCatalog = matcher.buildZeroPiiCatalogPayload(this.dev, this.units, this.commercialTerms);
          const imgPayload = await this.readImageBase64ForAi(this.selectedMapFile, res);
          const detectedPolys = (res.items || []).map((it, idx) => ({
            polygon_index: idx,
            item_kind: it.item_kind,
            non_lot_category: it.non_lot_category || null,
            detected_quadra: it.detected_quadra || null,
            detected_lote: it.detected_lote || null,
            estimated_area_m2: it.estimated_area_m2 || null,
            printed_area_m2: it.printed_area_m2 || null,
            centroid: [it.centroid_x || 0, it.centroid_y || 0]
          }));

          const aiResp = await window.__CALCULAR_AI_INTEGRATIONS__.callAiGateway('analyze_map', {
            development_id: this.dev?.id,
            catalog_context: safeCatalog,
            detected_polygons: detectedPolys,
            ocr_text: res.ocr_full_text || '',
            image_base64: imgPayload.base64,
            image_mime_type: imgPayload.mime,
            json_schema: matcher.getMapVisionJsonSchema()
          });

          if (aiResp?.ok && aiResp.parsed) {
            setProg(95, 'Validando sugestões da IA contra o cadastro (anti-alucinação)...');
            matcher.validateAndMergeAiSuggestions({
              baseProposal: res,
              aiParsed: aiResp.parsed,
              units: this.units,
              dev: this.dev,
              org: this.org,
              commercialTerms: this.commercialTerms,
              aiMeta: aiResp
            });
          } else {
            // Fallback seguro: NUNCA trava a importação quando a IA falha ou estoura limite
            res.ai_report = {
              used: false,
              fallback_to_no_ai: true,
              fallback_reason: aiResp?.error || 'Provedor de IA indisponível no momento.',
              attempts: aiResp?.attempts || []
            };
          }
          setProg(100, 'Proposta pronta para revisão obrigatória.');
        }

        this.loadProposalIntoReview(res);
      } catch (err) {
        errBox.textContent = err?.message || 'Erro inesperado na validação/leitura do arquivo.';
        errBox.style.display = 'block';
      }
    }

    // Permite injetar proposta diretamente (ex.: testes ou reabertura de revisão)
    loadProposalIntoReview(proposal) {
      this.proposal = proposal;
      this.selectedItemId = null;
      this.mergeSourceId = null;
      this.assistUndoStack = [];
      this.pendingAssistProposal = null;
      this.reviewStartedAt = Date.now();
      document.getElementById('lmrUploadStage').style.display = 'none';
      document.getElementById('lmrReviewStage').classList.add('show');
      document.getElementById('lmrHeaderSub').textContent = `Revisão obrigatória — ${proposal.source_filename} (${proposal.processing_ms || 0} ms). Nada é publicado sem sua confirmação.`;
      document.getElementById('lmrStrategyBadge').textContent = proposal.strategy_used || '';
      const prevEl = document.getElementById('lmrAiAssistPreview');
      if (prevEl) { prevEl.style.display = 'none'; prevEl.innerHTML = ''; }
      this.updateAssistUndoButton();
      this.renderReview();
    }

    updateAssistUndoButton() {
      const btn = document.getElementById('lmrBtnAiAssistUndo');
      if (!btn) return;
      const n = (this.assistUndoStack || []).length;
      btn.disabled = n === 0;
      btn.textContent = `↩ Desfazer (${n})`;
    }

    async runAiAssistantCommand() {
      if (!this.canEdit || !this.proposal) return;
      const inp = document.getElementById('lmrAiAssistInput');
      const prevEl = document.getElementById('lmrAiAssistPreview');
      const runBtn = document.getElementById('lmrBtnAiAssistRun');
      const cmd = String(inp?.value || '').trim();
      if (cmd.length < 3) {
        this.toast('Digite um comando para o assistente (ex.: "mostre os lotes sem valor").');
        return;
      }

      if (runBtn) runBtn.disabled = true;
      if (prevEl) {
        prevEl.style.display = 'block';
        prevEl.innerHTML = '<div style="color:#475569">Analisando comando e preparando prévia segura...</div>';
      }

      const itemsSummary = (this.proposal.items || []).map((it) => ({
        id: it.id,
        quadra: it.detected_quadra || '',
        lote: it.detected_lote || '',
        item_kind: it.item_kind,
        has_price: Number(it.resolved_price) > 0,
        confidence_level: it.confidence_level,
        review_status: it.review_status
      }));

      try {
        let resp = null;
        if (window.__CALCULAR_AI_INTEGRATIONS__?.callAiGateway) {
          resp = await window.__CALCULAR_AI_INTEGRATIONS__.callAiGateway('assist_review', {
            development_id: this.dev?.id,
            command: cmd,
            items_summary: itemsSummary
          });
        }
        const prop = resp?.proposal || { understood: false, explanation: resp?.error || 'Assistente indisponível.', actions: [] };
        const validIds = new Set((this.proposal.items || []).map((x) => String(x.id)));

        // Valida todos os IDs retornados contra a proposta real (descarta qualquer ID alucinado)
        const sanitizedActions = [];
        for (const act of (prop.actions || [])) {
          if (act.type === 'mark_non_lot' || act.type === 'approve_items') {
            const ids = (act.item_ids || []).filter((id) => validIds.has(String(id)));
            if (ids.length) sanitizedActions.push({ ...act, item_ids: ids });
          } else if (act.type === 'swap_lots') {
            if (validIds.has(String(act.item_a_id)) && validIds.has(String(act.item_b_id)) && act.item_a_id !== act.item_b_id) {
              sanitizedActions.push(act);
            }
          } else if (act.type === 'filter_view') {
            sanitizedActions.push(act);
          }
        }

        this.pendingAssistProposal = {
          command: cmd,
          provider: resp?.provider || 'local_deterministic',
          provider_name: resp?.provider_name || 'Modo assistido',
          fallback_used: Boolean(resp?.fallback_used),
          explanation: prop.explanation || '',
          actions: sanitizedActions
        };

        if (!sanitizedActions.length) {
          prevEl.innerHTML = `
            <div style="color:#92400e"><strong>Nenhuma alteração aplicável:</strong> ${esc(prop.explanation || 'Tente reformular o comando.')}</div>
            <div style="margin-top:6px"><button type="button" class="lmr-mini-btn" id="lmrAssistCancelBtn">Fechar</button></div>
          `;
          document.getElementById('lmrAssistCancelBtn')?.addEventListener('click', () => { prevEl.style.display = 'none'; this.pendingAssistProposal = null; });
          return;
        }

        prevEl.innerHTML = `
          <div style="font-weight:700;color:#1e1b4b;margin-bottom:4px">
            Prévia da proposta (${esc(this.pendingAssistProposal.provider_name)}${this.pendingAssistProposal.fallback_used ? ' · fallback' : ''}) — nada foi alterado ainda:
          </div>
          <div style="margin-bottom:5px;color:#334155">${esc(this.pendingAssistProposal.explanation)}</div>
          <ul style="margin:0 0 8px;padding-left:16px;color:#0f172a">
            ${sanitizedActions.map((a) => `<li>${esc(a.summary || a.type)}</li>`).join('')}
          </ul>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="lmr-mini-btn ok" id="lmrAssistApproveBtn">✓ Aprovar e aplicar</button>
            <button type="button" class="lmr-mini-btn del" id="lmrAssistCancelBtn">✕ Cancelar</button>
          </div>
        `;
        document.getElementById('lmrAssistApproveBtn')?.addEventListener('click', () => this.applyPendingAssistantProposal());
        document.getElementById('lmrAssistCancelBtn')?.addEventListener('click', () => { prevEl.style.display = 'none'; this.pendingAssistProposal = null; });
      } finally {
        if (runBtn) runBtn.disabled = false;
      }
    }

    async applyPendingAssistantProposal() {
      const p = this.pendingAssistProposal;
      if (!p || !p.actions?.length || !this.proposal) return;
      const snapshot = {
        command: p.command,
        provider: p.provider,
        action_types: p.actions.map((a) => a.type).join(','),
        prevFilter: this.activeFilter,
        prevItems: JSON.parse(JSON.stringify(this.proposal.items || []))
      };

      let affected = 0;
      const byId = new Map((this.proposal.items || []).map((x) => [String(x.id), x]));

      for (const act of p.actions) {
        if (act.type === 'mark_non_lot') {
          for (const id of act.item_ids || []) {
            const it = byId.get(String(id));
            if (it && it.item_kind === 'lot') {
              it.item_kind = 'non_lot_common';
              it.non_lot_category = act.category || 'outro';
              it.suggested_unit_id = null;
              it.review_status = 'editado';
              affected++;
            }
          }
        } else if (act.type === 'swap_lots') {
          const a = byId.get(String(act.item_a_id));
          const b = byId.get(String(act.item_b_id));
          if (a && b) {
            const swapKeys = ['detected_quadra', 'detected_lote', 'suggested_unit_id', 'resolved_price', 'price_source', 'price_source_detail', 'payment_conditions_snippet'];
            for (const k of swapKeys) {
              const tmp = a[k];
              a[k] = b[k];
              b[k] = tmp;
            }
            a.review_status = 'editado';
            b.review_status = 'editado';
            affected += 2;
          }
        } else if (act.type === 'approve_items') {
          for (const id of act.item_ids || []) {
            const it = byId.get(String(id));
            if (it) { it.review_status = 'aprovado'; affected++; }
          }
        } else if (act.type === 'filter_view') {
          this.activeFilter = act.filter || 'all';
          document.querySelectorAll('[data-lmr-filter]').forEach((b) => b.classList.toggle('active', b.dataset.lmrFilter === this.activeFilter));
          affected++;
        }
      }

      this.assistUndoStack = this.assistUndoStack || [];
      this.assistUndoStack.push(snapshot);
      this.proposal.assistant_audit = this.proposal.assistant_audit || [];
      this.proposal.assistant_audit.push({
        event: 'assistant_action_approved',
        command: p.command,
        provider: p.provider,
        affected,
        at: new Date().toISOString()
      });

      this.pendingAssistProposal = null;
      const prevEl = document.getElementById('lmrAiAssistPreview');
      if (prevEl) { prevEl.style.display = 'none'; prevEl.innerHTML = ''; }
      this.updateAssistUndoButton();
      this.renderReview();
      this.toast(`Ação do assistente aplicada (${affected} item(ns)). Você pode desfazer a qualquer momento.`);

      if (window.__CALCULAR_AI_INTEGRATIONS__?.callAiGateway) {
        window.__CALCULAR_AI_INTEGRATIONS__.callAiGateway('log_assistant_audit', {
          event_type: 'assistant_action_approved',
          provider: p.provider,
          action_type: snapshot.action_types,
          command_summary: p.command,
          affected_count: affected
        }).catch(() => {});
      }
    }

    async undoLastAssistantAction() {
      if (!this.assistUndoStack?.length || !this.proposal) return;
      const snap = this.assistUndoStack.pop();
      this.proposal.items = snap.prevItems;
      this.activeFilter = snap.prevFilter || 'all';
      document.querySelectorAll('[data-lmr-filter]').forEach((b) => b.classList.toggle('active', b.dataset.lmrFilter === this.activeFilter));
      this.proposal.assistant_audit = this.proposal.assistant_audit || [];
      this.proposal.assistant_audit.push({
        event: 'assistant_action_undone',
        command: snap.command,
        provider: snap.provider,
        at: new Date().toISOString()
      });
      this.updateAssistUndoButton();
      this.renderReview();
      this.toast('Última ação do assistente desfeita com sucesso.');

      if (window.__CALCULAR_AI_INTEGRATIONS__?.callAiGateway) {
        window.__CALCULAR_AI_INTEGRATIONS__.callAiGateway('log_assistant_audit', {
          event_type: 'assistant_action_undone',
          provider: snap.provider,
          action_type: snap.action_types,
          command_summary: snap.command,
          affected_count: 0
        }).catch(() => {});
      }
    }

    getFilteredItems() {
      const items = this.proposal?.items || [];
      if (this.activeFilter === 'common') return items.filter((x) => x.item_kind === 'non_lot_common' || x.review_status === 'excluido');
      const lots = items.filter((x) => x.item_kind === 'lot' && x.review_status !== 'excluido');
      if (this.activeFilter === 'alta') return lots.filter((x) => x.confidence_level === 'alta');
      if (this.activeFilter === 'attention') return lots.filter((x) => x.confidence_level !== 'alta');
      if (this.activeFilter === 'no_price') return lots.filter((x) => !(Number(x.resolved_price) > 0));
      if (this.activeFilter === 'divergences') {
        return lots.filter((x) => !x.suggested_unit_id || (x.area_divergence_pct != null && Math.abs(x.area_divergence_pct) > 10) || (x.suggested_plan_price && !x.price_confirmed));
      }
      if (this.activeFilter === 'diff') {
        return lots.filter((x) => x._diff_status === 'added' || x._diff_status === 'geometry_changed');
      }
      return lots;
    }

    renderReview() {
      if (!this.proposal) return;
      const summary = window.__CALCULAR_MAP_AUTO_IMPORT__.computeImportSummary(this.proposal.items, this.units);
      this.proposal.summary = summary;
      const pubMap = this.getPublishedMapForDev();
      const diff = window.__CALCULAR_MAP_AUTO_IMPORT__.computeDiffAgainstPublished(this.proposal.items, pubMap);
      this.proposal.diff_vs_published = diff;

      const aiBanner = document.getElementById('lmrAiReportBanner');
      if (aiBanner) {
        const rep = this.proposal.ai_report;
        if (rep?.used) {
          const costStr = 'US$ ' + Number(rep.usage?.estimated_cost_usd || 0).toFixed(4).replace('.', ',');
          const discList = (rep.discarded_items || []).map((d) => `<li>🚫 ${esc(d.message)}</li>`).join('');
          const incList = (rep.inconsistencies || []).map((inc) => `<li>⚠️ ${esc(inc.description)}</li>`).join('');
          aiBanner.style.background = '#f5f3ff';
          aiBanner.style.borderColor = '#c4b5fd';
          aiBanner.style.color = '#4c1d95';
          aiBanner.innerHTML = `
            <div>
              ✨ <strong>IA (${esc(rep.provider_name)} · ${esc(rep.model)})</strong>:
              <b>${rep.validated_count}</b> sugestão(ões) validada(s) ·
              <b>${rep.rejected_hallucinations}</b> alucinação(ões) descartada(s) ·
              <b>${rep.rejected_overlaps}</b> sobreposição(ões) descartada(s) ·
              Custo est.: <b>${costStr}</b>
              ${rep.fallback_used ? ' · <span class="lmr-badge warn">Fallback p/ IA alternativa</span>' : ''}
              ${rep.retried_schema ? ' · <span class="lmr-badge src">Retry JSON OK</span>' : ''}
            </div>
            ${(discList || incList) ? `
              <details style="margin-top:5px">
                <summary style="cursor:pointer;font-weight:700">Ver validações, descartes e inconsistências (${(rep.discarded_items?.length || 0) + (rep.inconsistencies?.length || 0)})</summary>
                <ul style="margin:4px 0 0;padding-left:16px">${discList}${incList}</ul>
              </details>
            ` : ''}
          `;
          aiBanner.style.display = 'block';
        } else if (rep?.fallback_to_no_ai) {
          aiBanner.style.background = '#fffbeb';
          aiBanner.style.borderColor = '#fcd34d';
          aiBanner.style.color = '#92400e';
          aiBanner.innerHTML = `⚠️ <strong>Fallback automático para Modo sem IA:</strong> ${esc(rep.fallback_reason || 'IA indisponível')}. A leitura determinística (vetorial/OCR) concluiu normalmente sem travar a importação.`;
          aiBanner.style.display = 'block';
        } else {
          aiBanner.style.display = 'none';
        }
      }

      const diffPill = document.getElementById('lmrBtnFilterDiff');
      const diffBanner = document.getElementById('lmrDiffBanner');
      if (diff.has_published) {
        const totalDiffs = diff.added.length + diff.geometry_changed.length;
        if (diffPill) {
          diffPill.style.display = 'inline-flex';
          diffPill.textContent = `🔀 Diferenças vs v${diff.published_version} (${totalDiffs})`;
        }
        if (diffBanner) {
          diffBanner.innerHTML = `🔀 <strong>Comparação com versão publicada v${diff.published_version}:</strong> +${diff.added.length} novo(s) · ~${diff.geometry_changed.length} alterado(s) · −${diff.removed.length} ausente(s) · ${diff.unchanged.length} inalterado(s).`;
          diffBanner.style.display = 'block';
        }
      } else {
        if (diffPill) diffPill.style.display = 'none';
        if (diffBanner) diffBanner.style.display = 'none';
      }

      // KPIs
      document.getElementById('lmrKpiBar').innerHTML = `
        <div class="lmr-kpi"><span>Lotes detectados</span><strong>${summary.total_lots}</strong></div>
        <div class="lmr-kpi"><span>Vinculados</span><strong style="color:#15803d">${summary.linked_count}/${summary.total_lots}</strong></div>
        <div class="lmr-kpi"><span>Com valor</span><strong>${summary.with_price_count} (${summary.without_price_count} s/ valor)</strong></div>
        <div class="lmr-kpi"><span>Soma das áreas</span><strong>${summary.area_sum_m2.toLocaleString('pt-BR')} m²</strong></div>
        <div class="lmr-kpi"><span>VGV de tabela</span><strong style="color:#1468d4">${fmtCurrency(summary.vgv_total)}</strong></div>
        <div class="lmr-kpi"><span>Pendências</span><strong style="color:${summary.attention_count ? '#d97706' : '#15803d'}">${summary.attention_count} aten. · ${summary.units_without_polygon_count} s/ pol.</strong></div>
      `;

      const batchBtn = document.getElementById('lmrBtnBatchApprove');
      if (batchBtn) batchBtn.textContent = `✓ Aprovar alta confiança (${summary.high_confidence_count})`;

      // Pendências / Divergências
      const pendLines = [];
      if (summary.units_without_polygon_count > 0) pendLines.push(`${summary.units_without_polygon_count} unidade(s) cadastrada(s) sem polígono`);
      if (summary.unlinked_count > 0) pendLines.push(`${summary.unlinked_count} polígono(s) sem unidade vinculada (${summary.draft_units_to_create} p/ criar em rascunho)`);
      if (summary.area_divergent_count > 0) pendLines.push(`${summary.area_divergent_count} divergência(s) de área (>10%)`);
      if (summary.pending_plan_price_suggestions > 0) pendLines.push(`${summary.pending_plan_price_suggestions} sugestão(ões) de preço da planta aguardando confirmação`);
      if (this.proposal.duplicates?.length) pendLines.push(`${this.proposal.duplicates.length} número(s) duplicado(s)`);
      if (this.proposal.notices?.length) {
        for (const n of this.proposal.notices) pendLines.push(n);
      }

      const pendEl = document.getElementById('lmrPendenciesBanner');
      if (pendLines.length) {
        pendEl.innerHTML = `⚠️ <strong>Pendências para revisão:</strong> ${esc(pendLines.join(' · '))}`;
        pendEl.style.display = 'block';
      } else {
        pendEl.style.display = 'none';
      }

      const actor = this.user?.email || this.user?.name || 'Administrador';
      document.getElementById('lmrAuditStamp').textContent = `Importado por ${actor} · ${new Date().toLocaleString('pt-BR')} · ${summary.approved_count}/${summary.total_lots} revisados (${summary.total_non_lots} áreas comuns descartadas)`;

      this.renderReviewSvg();
      this.renderReviewList();
    }

    renderReviewSvg() {
      const svg = document.getElementById('lmrReviewSvg');
      if (!svg || !this.proposal) return;
      const items = this.proposal.items || [];
      if (!items.length) { svg.innerHTML = ''; return; }

      const visibleIds = new Set(this.getFilteredItems().map((x) => x.id));
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const it of items) {
        for (const [x, y] of it.coordinates || []) {
          if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
        }
      }
      const isGeo = this.proposal.map_mode === 'georeferenced';
      const hasRasterBg = Boolean(this.proposal.base_image_url);
      let w = 900, h = 580, proj;
      let bgMarkup = '';
      if (hasRasterBg) {
        w = this.proposal.canvas_width || 1600;
        h = this.proposal.canvas_height || 900;
        proj = ([x, y]) => [x, y];
        bgMarkup = `<image href="${esc(this.proposal.base_image_url)}" x="0" y="0" width="${w}" height="${h}" opacity="0.72" preserveAspectRatio="xMidYMid meet"/>`;
      } else {
        const pad = 34;
        const spanX = Math.max(1e-7, maxX - minX), spanY = Math.max(1e-7, maxY - minY);
        const sc = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY);
        const ox = (w - spanX * sc) / 2, oy = (h - spanY * sc) / 2;
        proj = ([x, y]) => [ox + (x - minX) * sc, isGeo ? oy + (maxY - y) * sc : oy + (y - minY) * sc];
      }

      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      svg.innerHTML = bgMarkup + items.map((it) => {
        if (it.review_status === 'excluido') return '';
        const isCommon = it.item_kind === 'non_lot_common';
        const sty = isCommon ? CONF_COLORS.non_lot_common : (CONF_COLORS[it.confidence_level] || CONF_COLORS.sem_vinculo);
        const pts = it.coordinates.map(proj);
        const ptsStr = pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
        const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
        const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
        const isSel = it.id === this.selectedItemId;
        const isVis = visibleIds.has(it.id);
        const lbl = isCommon ? (it.non_lot_category || 'comum') : `Q${it.detected_quadra || '?'}·L${it.detected_lote || '?'}`;
        return `
          <g class="lmr-poly ${isSel ? 'selected' : ''} ${isVis ? '' : 'dimmed'}" data-lmr-poly="${esc(it.id)}">
            <polygon points="${ptsStr}" fill="${sty.fill}" stroke="${sty.stroke}" stroke-width="${isSel ? 3 : 1.4}" ${it.confidence_level === 'sem_vinculo' || isCommon ? 'stroke-dasharray="4 3"' : ''}/>
            ${items.length <= 160 ? `<text x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="${sty.text}" font-size="9.5" font-weight="800" pointer-events="none">${esc(lbl)}</text>` : ''}
          </g>
        `;
      }).join('');

      // Delegação única de clique no SVG (suporta 2.000+ lotes sem criar 2.000 listeners)
      svg.onclick = (e) => {
        const g = e.target?.closest?.('[data-lmr-poly]');
        if (!g) return;
        this.selectedItemId = g.dataset.lmrPoly;
        this.renderReview();
        const card = document.querySelector(`[data-lmr-card="${CSS.escape(this.selectedItemId)}"]`);
        card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
    }

    renderReviewList() {
      const box = document.getElementById('lmrItemsList');
      if (!box) return;
      const list = this.getFilteredItems();
      if (!list.length) {
        box.innerHTML = '<div style="padding:18px;text-align:center;color:#64748b;font-size:12.5px">Nenhum item neste filtro.</div>';
        return;
      }

      const usedUnitIds = new Set(
        (this.proposal.items || [])
          .filter((x) => x.item_kind === 'lot' && x.review_status !== 'excluido' && x.suggested_unit_id)
          .map((x) => String(x.suggested_unit_id))
      );
      const unitById = new Map(this.units.map((u) => [String(u.id), u]));

      const visibleSlice = list.slice(0, this.listLimit || 80);
      const moreHtml = list.length > visibleSlice.length
        ? `<button type="button" class="lmr-btn" id="lmrBtnLoadMoreList" style="width:100%;justify-content:center;margin-top:6px">Carregar mais (${list.length - visibleSlice.length} restantes)</button>`
        : '';

      box.innerHTML = visibleSlice.map((it) => {
        const isCommon = it.item_kind === 'non_lot_common';
        const linkedUnit = it.suggested_unit_id ? unitById.get(String(it.suggested_unit_id)) : null;
        const confMeta = isCommon ? CONF_COLORS.non_lot_common : (CONF_COLORS[it.confidence_level] || CONF_COLORS.sem_vinculo);
        const areaDisp = it.printed_area_m2 || it.estimated_area_m2;
        const unitArea = linkedUnit ? Number(linkedUnit.area_total || linkedUnit.area_built || 0) : null;

        const planDiffHtml = (it.suggested_plan_price > 0 && !it.price_confirmed)
          ? (() => {
              const delta = it.resolved_price > 0 ? (it.suggested_plan_price - it.resolved_price) : null;
              const deltaTxt = delta !== null && Math.abs(delta) >= 1
                ? ` (${delta > 0 ? '+' : '−'}${fmtCurrency(Math.abs(delta))} vs ${it.price_source_detail})`
                : '';
              return `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:3px"><span class="lmr-badge warn">Sugestão da planta: ${fmtCurrency(it.suggested_plan_price)}${esc(deltaTxt)}</span> <button type="button" class="lmr-mini-btn ok" data-confirm-price="${esc(it.id)}">✓ Confirmar valor</button></div>`;
            })()
          : '';

        const priceBlock = (it.resolved_price > 0
          ? `<strong>${fmtCurrency(it.resolved_price)}</strong> <span class="lmr-badge src">${esc(it.price_source_detail)}</span>`
          : (!planDiffHtml ? `<span style="color:#64748b">Sem valor definido</span>` : '')) + planDiffHtml;

        const orig = it.data_origins || {};
        const originBadgesHtml = !isCommon ? `
          <div style="display:flex;gap:4px;flex-wrap:wrap;font-size:10px">
            ${orig.label ? `<span class="lmr-badge origin-${esc(orig.label.includes('IA') ? 'ai' : (orig.label.includes('OCR') ? 'ocr' : 'cad'))}">Rótulo: ${esc(orig.label)}</span>` : ''}
            ${orig.price && orig.price !== 'sem_valor' ? `<span class="lmr-badge origin-${esc(orig.price.includes('IA') ? 'ai' : (orig.price.includes('OCR') ? 'ocr' : 'cad'))}">Valor: ${esc(orig.price)}</span>` : ''}
          </div>
        ` : '';

        const condHtml = it.payment_conditions_snippet?.summary_text
          ? `<div style="font-size:11px;color:#0f766e">💳 <b>Condições (cadastro):</b> ${esc(it.payment_conditions_snippet.summary_text)}</div>`
          : '';

        const aiRationaleHtml = it.ai_rationale
          ? `<div style="font-size:11px;color:#5b21b6;background:#f5f3ff;border-radius:6px;padding:4px 7px">✨ <b>IA (sugestão):</b> ${esc(it.ai_rationale)}</div>`
          : '';

        const unitOptions = this.units.map((u) => {
          const taken = usedUnitIds.has(String(u.id)) && String(it.suggested_unit_id) !== String(u.id);
          const q = u.quadra || u.block || '';
          const l = u.lote || u.unit_number || '';
          return `<option value="${esc(u.id)}" ${String(it.suggested_unit_id) === String(u.id) ? 'selected' : ''} ${taken ? 'disabled' : ''}>${esc(`Q${q}·L${l} (${u.area_total || '—'}m²)`)}${taken ? ' [em uso]' : ''}</option>`;
        }).join('');

        return `
          <div class="lmr-item-card conf-${esc(it.confidence_level)} ${it.id === this.selectedItemId ? 'selected' : ''}" data-lmr-card="${esc(it.id)}">
            <div class="lmr-item-top">
              <div>
                <strong>${isCommon ? `Área comum (${esc(it.non_lot_category || 'comum')})` : `Quadra ${esc(it.detected_quadra || '?')} · Lote ${esc(it.detected_lote || '?')}`}</strong>
                <span class="lmr-badge ${esc(it.confidence_level)}">${esc(confMeta.label)} (${Math.round(it.confidence_score)}%)</span>
                ${it._diff_status === 'added' ? '<span class="lmr-badge src">+ Novo</span>' : (it._diff_status === 'geometry_changed' ? '<span class="lmr-badge warn">~ Alterado</span>' : '')}
              </div>
              <span style="font-size:11px;font-weight:700;color:${it.review_status === 'aprovado' || it.review_status === 'editado' ? '#15803d' : '#64748b'}">
                ${it.review_status === 'aprovado' ? '✓ Aprovado' : (it.review_status === 'editado' ? '✎ Editado' : 'Pendente')}
              </span>
            </div>

            ${!isCommon ? `
              <div class="lmr-inline-row">
                <input data-edit-q="${esc(it.id)}" value="${esc(it.detected_quadra || '')}" placeholder="Quadra" aria-label="Quadra">
                <input data-edit-l="${esc(it.id)}" value="${esc(it.detected_lote || '')}" placeholder="Lote" aria-label="Lote">
                <select data-edit-unit="${esc(it.id)}" aria-label="Vincular unidade">
                  <option value="">— Sem vínculo —</option>
                  ${unitOptions}
                </select>
              </div>
              <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;font-size:11.5px;color:#475569">
                <span>Área: <b>${areaDisp ? `${areaDisp.toFixed(1)} m²` : '—'}</b>${unitArea ? ` · Cadastro: <b>${unitArea.toFixed(1)} m²</b>` : ''}${it.area_divergence_pct != null && Math.abs(it.area_divergence_pct) > 10 ? ` <b style="color:#b45309">(${it.area_divergence_pct > 0 ? '+' : ''}${it.area_divergence_pct}%)</b>` : ''}</span>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px">${priceBlock}</div>
              ${condHtml}
              ${originBadgesHtml}
              ${aiRationaleHtml}
              ${!it.suggested_unit_id ? `
                <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:#0f172a;cursor:pointer">
                  <input type="checkbox" data-toggle-draft="${esc(it.id)}" ${it.create_draft_unit ? 'checked' : ''}> Criar unidade em <b>rascunho</b> ao publicar
                </label>
              ` : ''}
            ` : ''}

            ${it.confidence_reasons?.length ? `<div style="font-size:10.5px;color:#64748b">${esc(it.confidence_reasons.join(' · '))}</div>` : ''}

            <div class="lmr-item-actions">
              ${!isCommon ? `
                <button type="button" class="lmr-mini-btn ok" data-approve-item="${esc(it.id)}">✓ Aprovar</button>
                <button type="button" class="lmr-mini-btn" data-split-item="${esc(it.id)}" title="Dividir este polígono em dois">✂ Dividir</button>
                <button type="button" class="lmr-mini-btn" data-merge-item="${esc(it.id)}" title="Unir este polígono com outro">${this.mergeSourceId === it.id ? '🔗 Selecione o 2º...' : '⊕ Unir'}</button>
                <button type="button" class="lmr-mini-btn del" data-mark-common="${esc(it.id)}">✕ Não é lote</button>
              ` : `
                <button type="button" class="lmr-mini-btn" data-restore-lot="${esc(it.id)}">↩ Promover a lote</button>
              `}
            </div>
          </div>
        `;
      }).join('') + moreHtml;

      document.getElementById('lmrBtnLoadMoreList')?.addEventListener('click', () => {
        this.listLimit = (this.listLimit || 80) + 100;
        this.renderReviewList();
      });

      this.bindListItemEvents(box);
    }

    bindListItemEvents(box) {
      const findItem = (id) => (this.proposal.items || []).find((x) => x.id === id);

      box.querySelectorAll('[data-lmr-card]').forEach((card) => {
        card.onclick = (e) => {
          if (['INPUT', 'SELECT', 'BUTTON', 'LABEL'].includes(e.target.tagName)) return;
          this.selectedItemId = card.dataset.lmrCard;
          this.renderReviewSvg();
          box.querySelectorAll('.lmr-item-card.selected').forEach((c) => c.classList.remove('selected'));
          card.classList.add('selected');
        };
      });

      box.querySelectorAll('[data-edit-q]').forEach((inp) => {
        inp.onchange = () => {
          const it = findItem(inp.dataset.editQ);
          if (!it) return;
          it.detected_quadra = inp.value.trim();
          it.edited_by_reviewer = true;
          it.review_status = 'editado';
          this.renderReview();
        };
      });
      box.querySelectorAll('[data-edit-l]').forEach((inp) => {
        inp.onchange = () => {
          const it = findItem(inp.dataset.editL);
          if (!it) return;
          it.detected_lote = inp.value.trim();
          it.edited_by_reviewer = true;
          it.review_status = 'editado';
          this.renderReview();
        };
      });
      box.querySelectorAll('[data-edit-unit]').forEach((sel) => {
        sel.onchange = () => {
          const it = findItem(sel.dataset.editUnit);
          if (!it) return;
          it.suggested_unit_id = sel.value || null;
          it.edited_by_reviewer = true;
          it.review_status = 'editado';
          if (it.suggested_unit_id) {
            it.create_draft_unit = false;
            it.confidence_level = 'alta';
            it.confidence_score = 95;
            const u = this.units.find((x) => String(x.id) === String(it.suggested_unit_id));
            if (u && Number(u.base_price) > 0) {
              it.resolved_price = Number(u.base_price);
              it.price_source = 'unidade_cadastrada';
              it.price_source_detail = 'Cadastro da unidade';
            }
          } else {
            it.confidence_level = 'sem_vinculo';
          }
          this.renderReview();
        };
      });
      box.querySelectorAll('[data-toggle-draft]').forEach((chk) => {
        chk.onchange = () => {
          const it = findItem(chk.dataset.toggleDraft);
          if (it) { it.create_draft_unit = chk.checked; this.renderReview(); }
        };
      });
      box.querySelectorAll('[data-confirm-price]').forEach((btn) => {
        btn.onclick = () => {
          const it = findItem(btn.dataset.confirmPrice);
          if (!it) return;
          it.resolved_price = Number(it.suggested_plan_price);
          it.price_confirmed = true;
          it.price_source_detail = 'Sugestão da planta (confirmada)';
          it.edited_by_reviewer = true;
          it.review_status = 'editado';
          this.renderReview();
        };
      });
      box.querySelectorAll('[data-approve-item]').forEach((btn) => {
        btn.onclick = () => {
          const it = findItem(btn.dataset.approveItem);
          if (it) { it.review_status = 'aprovado'; this.renderReview(); }
        };
      });
      box.querySelectorAll('[data-mark-common]').forEach((btn) => {
        btn.onclick = () => {
          const it = findItem(btn.dataset.markCommon);
          if (!it) return;
          it.item_kind = 'non_lot_common';
          it.non_lot_category = 'outro';
          it.suggested_unit_id = null;
          it.create_draft_unit = false;
          it.edited_by_reviewer = true;
          this.renderReview();
        };
      });
      box.querySelectorAll('[data-restore-lot]').forEach((btn) => {
        btn.onclick = () => {
          const it = findItem(btn.dataset.restoreLot);
          if (!it) return;
          it.item_kind = 'lot';
          it.non_lot_category = null;
          it.confidence_level = 'sem_vinculo';
          it.review_status = 'pendente';
          it.edited_by_reviewer = true;
          this.renderReview();
        };
      });
      box.querySelectorAll('[data-split-item]').forEach((btn) => {
        btn.onclick = () => this.splitPolygonItem(btn.dataset.splitItem);
      });
      box.querySelectorAll('[data-merge-item]').forEach((btn) => {
        btn.onclick = () => this.mergePolygonItem(btn.dataset.mergeItem);
      });
    }

    splitPolygonItem(itemId) {
      const idx = this.proposal.items.findIndex((x) => x.id === itemId);
      if (idx < 0) return;
      const it = this.proposal.items[idx];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of it.coordinates) {
        if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      }
      const midX = (minX + maxX) / 2;
      const leftCoords = [[minX, minY], [midX, minY], [midX, maxY], [minX, maxY]];
      const rightCoords = [[midX, minY], [maxX, minY], [maxX, maxY], [midX, maxY]];
      it.coordinates = leftCoords;
      it.edited_by_reviewer = true;
      it.review_status = 'editado';
      const clone = {
        ...JSON.parse(JSON.stringify(it)),
        id: uuid(),
        detected_lote: `${it.detected_lote || ''}B`,
        suggested_unit_id: null,
        confidence_level: 'sem_vinculo',
        coordinates: rightCoords,
        review_status: 'pendente'
      };
      this.proposal.items.splice(idx + 1, 0, clone);
      this.toast('Polígono dividido em 2 lotes editáveis.');
      this.renderReview();
    }

    mergePolygonItem(itemId) {
      if (!this.mergeSourceId) {
        this.mergeSourceId = itemId;
        this.toast('Agora clique em "⊕ Unir" no segundo polígono que deseja juntar.');
        this.renderReviewList();
        return;
      }
      if (this.mergeSourceId === itemId) {
        this.mergeSourceId = null;
        this.renderReviewList();
        return;
      }
      const a = this.proposal.items.find((x) => x.id === this.mergeSourceId);
      const b = this.proposal.items.find((x) => x.id === itemId);
      this.mergeSourceId = null;
      if (!a || !b) return;
      const allPts = [...a.coordinates, ...b.coordinates];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of allPts) {
        if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      }
      a.coordinates = [[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY]];
      a.edited_by_reviewer = true;
      a.review_status = 'editado';
      b.review_status = 'excluido';
      this.toast('Polígonos unidos com sucesso.');
      this.renderReview();
    }

    batchApproveHighConfidence() {
      let count = 0;
      for (const it of this.proposal.items || []) {
        if (it.item_kind === 'lot' && it.confidence_level === 'alta' && it.review_status === 'pendente') {
          it.review_status = 'aprovado';
          count++;
        }
      }
      this.toast(count > 0 ? `${count} item(ns) de alta confiança aprovados em massa.` : 'Todos os itens de alta confiança já estão aprovados.');
      this.renderReview();
    }

    discardImport() {
      if (!confirm('Descartar esta importação? O mapa atualmente publicado no Espelho de Vendas não será afetado.')) return;
      const imports = readImports();
      imports.unshift({
        id: this.proposal.import_id,
        organization_id: this.org?.id || null,
        development_id: this.dev.id,
        status: 'descartada',
        source_format: this.proposal.source_format,
        source_filename: this.proposal.source_filename,
        retention_expires_at: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
        discarded_at: new Date().toISOString()
      });
      writeImports(imports);
      this.toast('Importação descartada. O mapa publicado permanece intacto.');
      this.close();
    }

    async confirmAndPublish() {
      if (!this.proposal || !this.canEdit) return;
      const summary = window.__CALCULAR_MAP_AUTO_IMPORT__.computeImportSummary(this.proposal.items, this.units);
      const lots = this.proposal.items.filter((x) => x.item_kind === 'lot' && x.review_status !== 'excluido');
      const toCreateDrafts = lots.filter((x) => !x.suggested_unit_id && x.create_draft_unit);
      const linkedLots = lots.filter((x) => Boolean(x.suggested_unit_id));

      if (!linkedLots.length && !toCreateDrafts.length) {
        this.toast('Vincule pelo menos 1 lote ou marque unidades para criação em rascunho antes de publicar.');
        return;
      }

      const msg = [
        `Confirmar publicação do mapa para "${this.dev.name}"?`,
        `• ${linkedLots.length} lote(s) vinculado(s) a unidades existentes (nenhuma unidade existente será alterada sem sua edição explícita)`,
        toCreateDrafts.length ? `• ${toCreateDrafts.length} nova(s) unidade(s) criada(s) em RASCUNHO (não disponíveis ao público até ativação)` : null,
        `• VGV total de tabela estimado: ${fmtCurrency(summary.vgv_total)}`,
        `• Será criada uma nova versão do mapa sem sobrescrever versões anteriores.`
      ].filter(Boolean).join('\n');

      if (!confirm(msg)) return;

      // 1. Cria unidades faltantes em RASCUNHO (somente as marcadas explicitamente pelo revisor)
      if (toCreateDrafts.length && typeof this.onCreateDraftUnits === 'function') {
        const createdMap = await this.onCreateDraftUnits(toCreateDrafts);
        for (const it of toCreateDrafts) {
          if (createdMap && createdMap[it.id]) {
            it.suggested_unit_id = createdMap[it.id];
          }
        }
      }

      // 2. Salva como NOVA VERSÃO publicada em calcular_dev_maps_v1 (sem sobrescrever versões anteriores)
      let allMaps = [];
      try { allMaps = JSON.parse(localStorage.getItem(MAPS_KEY) || '[]'); } catch { allMaps = []; }
      const devVers = allMaps.filter((m) => String(m.development_id) === String(this.dev.id));
      const nextVer = devVers.reduce((mx, v) => Math.max(mx, v.version_number || 0), 0) + 1;
      for (const m of allMaps) {
        if (String(m.development_id) === String(this.dev.id)) {
          m.is_current = false;
          m.is_published = false;
        }
      }

      const mapPolys = lots
        .filter((x) => x.suggested_unit_id)
        .map((x) => ({
          id: uuid(),
          unit_id: x.suggested_unit_id,
          source_identifier: `Q${x.detected_quadra}-L${x.detected_lote}`,
          coordinates: x.coordinates,
          centroid_x: x.centroid_x,
          centroid_y: x.centroid_y,
          calculated_area_m2: x.estimated_area_m2,
          area_divergence_pct: x.area_divergence_pct
        }));

      let baseAssetKey = null;
      if (this.proposal.source_file_blob && typeof indexedDB !== 'undefined') {
        try {
          const ext = (this.proposal.source_filename.split('.').pop() || 'jpg').toLowerCase();
          baseAssetKey = `${this.org?.id || 'local'}/${this.dev.id}/${uuid()}.${ext}`;
          const db = await new Promise((res, rej) => {
            const rq = indexedDB.open('calcular_dev_maps_assets_v1', 1);
            rq.onupgradeneeded = () => { if (!rq.result.objectStoreNames.contains('assets')) rq.result.createObjectStore('assets'); };
            rq.onsuccess = () => res(rq.result);
            rq.onerror = () => rej(rq.error);
          });
          await new Promise((res, rej) => {
            const tx = db.transaction('assets', 'readwrite');
            tx.objectStore('assets').put(this.proposal.source_file_blob, baseAssetKey);
            tx.oncomplete = () => res(true);
            tx.onerror = () => rej(tx.error);
          });
        } catch {}
      }

      const newMapVer = {
        id: uuid(),
        organization_id: this.org?.id || null,
        development_id: this.dev.id,
        version_number: nextVer,
        version_label: `Auto-importação (${this.proposal.source_filename})`,
        map_mode: this.proposal.map_mode || 'vector_plan',
        is_current: true,
        is_published: true,
        published_at: new Date().toISOString(),
        canvas_width: this.proposal.canvas_width || 1200,
        canvas_height: this.proposal.canvas_height || 800,
        scale_meters_per_unit: this.proposal.scale_meters_per_unit || null,
        rotation_deg: 0,
        base_opacity: 0.85,
        base_asset_key: baseAssetKey,
        base_original_filename: baseAssetKey ? this.proposal.source_filename : null,
        polygons: mapPolys,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      allMaps.push(newMapVer);
      localStorage.setItem(MAPS_KEY, JSON.stringify(allMaps));

      // 3. Registra indicadores de qualidade e auditoria da importação
      const reviewDurationSec = this.reviewStartedAt ? Math.round((Date.now() - this.reviewStartedAt) / 1000) : 0;
      const imports = readImports();
      imports.unshift({
        id: this.proposal.import_id,
        organization_id: this.org?.id || null,
        development_id: this.dev.id,
        published_map_id: newMapVer.id,
        status: 'publicada',
        source_format: this.proposal.source_format,
        source_filename: this.proposal.source_filename,
        spreadsheet_filename: this.proposal.spreadsheet_filename,
        strategy_used: this.proposal.strategy_used,
        processing_ms: this.proposal.processing_ms,
        quality_metrics: {
          ...summary,
          review_duration_sec: reviewDurationSec,
          draft_units_created: toCreateDrafts.length
        },
        imported_by: this.user?.email || 'admin',
        reviewed_by: this.user?.email || 'admin',
        published_by: this.user?.email || 'admin',
        published_at: new Date().toISOString()
      });
      writeImports(imports);

      this.toast(`Mapa v${nextVer} publicado com ${mapPolys.length} lotes${toCreateDrafts.length ? ` (+${toCreateDrafts.length} em rascunho)` : ''}!`);
      this.onPublished(newMapVer);
      this.close();
    }
  }

  window.__CALCULAR_MAP_REVIEW__ = {
    open(opts) {
      const m = new MapAutoImportReviewModal(opts);
      m.open();
      return m;
    },
    getImportsHistory(devId) {
      return readImports().filter((i) => !devId || String(i.development_id) === String(devId));
    }
  };
})();
