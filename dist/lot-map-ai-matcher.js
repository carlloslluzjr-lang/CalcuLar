/* ============================================================================
 * CalcuLar — Fase 3: Motor de Validação Anti-Alucinação, Sanitização Zero-PII,
 * Condições Comerciais do Cadastro e Origem de Dados para IA de Mapas
 * ============================================================================
 * Regras de ouro:
 *   1. ZERO dados pessoais (clientes, compradores, corretores, reservas) enviados à IA.
 *   2. A IA sugere; o sistema valida determinísticamente; o administrador confirma.
 *   3. Identificadores inventados pela IA (unit_id inexistente ou sobreposição >25% IoU)
 *      são descartados com motivo explícito registrado na auditoria.
 *   4. Valores e condições de pagamento NUNCA são calculados pela IA: vêm sempre do
 *      cadastro e do motor existente (lot-pricing-engine.js + resolveItemPrice).
 *   5. Toda informação mostra origem clara: "cadastro", "planta (OCR)" ou "IA (sugestão)".
 * ============================================================================ */
(function () {
  'use strict';

  const PII_FORBIDDEN_KEYS = /customer|client|buyer|comprador|cpf|cnpj|rg|email|phone|telefone|whatsapp|broker|corretor|reservation|reserva|cpf_cnpj|document/i;

  function normToken(v) {
    return String(v || '').trim().toUpperCase().replace(/^0+(?=\d)/, '');
  }

  function fmtCurrency(v) {
    return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  }

  // 1. Constrói contexto estritamente técnico do empreendimento (ZERO PII)
  function buildZeroPiiCatalogPayload(dev, units, commercialTerms) {
    const safeUnits = (Array.isArray(units) ? units : []).map((u) => {
      const clean = {
        id: String(u.id || ''),
        quadra: String(u.quadra || u.block || ''),
        lote: String(u.lote || u.unit_number || ''),
        typology: String(u.typology || ''),
        area_total: u.area_total != null ? Number(u.area_total) : null,
        area_private: u.area_private != null ? Number(u.area_private) : null,
        status: String(u.status || 'disponivel'),
        price: u.base_price != null ? Number(u.base_price) : (u.price != null ? Number(u.price) : null)
      };
      // Garantia extra de que nenhuma chave PII escapou
      for (const k of Object.keys(clean)) {
        if (PII_FORBIDDEN_KEYS.test(k)) delete clean[k];
      }
      return clean;
    });

    const tables = Array.isArray(commercialTerms?.price_tables) ? commercialTerms.price_tables : [];
    const activeTable = tables.find((t) => t.active !== false) || tables[0] || null;

    return {
      development_name: String(dev?.name || ''),
      city: String(dev?.city || ''),
      state: String(dev?.state || ''),
      units: safeUnits,
      commercial_summary: activeTable ? {
        table_name: String(activeTable.name || ''),
        min_down_pct: activeTable.min_down_payment_pct != null ? Number(activeTable.min_down_payment_pct) : null,
        max_months: activeTable.max_term_months != null ? Number(activeTable.max_term_months) : null,
        index_code: String(activeTable.correction_index || '')
      } : null
    };
  }

  // 2. JSON Schema estrito enviado aos provedores de IA
  function getMapVisionJsonSchema() {
    return {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'inconsistencies'],
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['polygon_index', 'item_kind', 'confidence', 'rationale'],
            properties: {
              polygon_index: { type: 'integer' },
              bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
              quadra: { type: ['string', 'null'] },
              lote: { type: ['string', 'null'] },
              item_kind: { type: 'string', enum: ['lot', 'non_lot_common'] },
              non_lot_category: { type: ['string', 'null'] },
              printed_area_m2: { type: ['number', 'null'] },
              suggested_unit_id: { type: ['string', 'null'] },
              confidence: { type: 'number', minimum: 0, maximum: 100 },
              rationale: { type: 'string' },
              plan_table_price: { type: ['number', 'null'] }
            }
          }
        },
        inconsistencies: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'description'],
            properties: {
              type: { type: 'string' },
              description: { type: 'string' },
              quadra: { type: ['string', 'null'] },
              lote: { type: ['string', 'null'] }
            }
          }
        }
      }
    };
  }

  // Calcula IoU (Intersection over Union) entre dois bounding boxes [x, y, w, h]
  function bboxIoU(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length < 4 || b.length < 4) return 0;
    const ax1 = Number(a[0]), ay1 = Number(a[1]), ax2 = ax1 + Number(a[2]), ay2 = ay1 + Number(a[3]);
    const bx1 = Number(b[0]), by1 = Number(b[1]), bx2 = bx1 + Number(b[2]), by2 = by1 + Number(b[3]);
    const ix1 = Math.max(ax1, bx1), iy1 = Math.max(ay1, by1);
    const ix2 = Math.min(ax2, bx2), iy2 = Math.min(ay2, by2);
    const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    if (inter <= 0) return 0;
    const areaA = Math.max(0, ax2 - ax1) * Math.max(0, ay2 - ay1);
    const areaB = Math.max(0, bx2 - bx1) * Math.max(0, by2 - by1);
    const union = areaA + areaB - inter;
    return union > 0 ? inter / union : 0;
  }

  function isValidBbox(b) {
    if (!Array.isArray(b) || b.length !== 4) return false;
    const [x, y, w, h] = b.map(Number);
    if (![x, y, w, h].every((n) => Number.isFinite(n))) return false;
    if (w <= 0.002 || h <= 0.002 || w > 1.05 || h > 1.05) return false;
    if (x < -0.02 || y < -0.02 || x + w > 1.02 || y + h > 1.02) return false;
    return true;
  }

  // Calcula resumo de condições comerciais a partir do motor existente do CalcuLar (NUNCA pela IA)
  function computePaymentConditionsSnippet(unit, dev, commercialTerms, org) {
    if (!unit || !window.__CALCULAR_PRICING_ENGINE__?.buildUnitPaymentConditions) return null;
    try {
      const priceTables = Array.isArray(commercialTerms?.price_tables)
        ? commercialTerms.price_tables
        : (Array.isArray(commercialTerms?.priceTables) ? commercialTerms.priceTables : []);
      const commercialRules = Array.isArray(commercialTerms?.commercial_rules)
        ? commercialTerms.commercial_rules
        : (Array.isArray(commercialTerms?.commercialRules) ? commercialTerms.commercialRules : []);
      const rateProfiles = Array.isArray(commercialTerms?.rate_profiles)
        ? commercialTerms.rate_profiles
        : (Array.isArray(commercialTerms?.rateProfiles) ? commercialTerms.rateProfiles : []);
      const cond = window.__CALCULAR_PRICING_ENGINE__.buildUnitPaymentConditions({
        unit,
        dev,
        priceTables,
        commercialRules,
        rateProfiles
      });
      if (!cond?.has_conditions) return null;
      const opt = Array.isArray(cond.options) ? (cond.options.find((o) => o.type !== 'avista') || cond.options[0]) : null;
      const parts = [];
      if (cond.table_name) parts.push(cond.table_name);
      if (cond.discount_pct > 0) parts.push(`-${cond.discount_pct}%`);
      if (opt) {
        if (opt.down_payment > 0) parts.push(`Ent. ${fmtCurrency(opt.down_payment)}`);
        if (opt.term_months > 1 && opt.first_installment > 0) parts.push(`${opt.term_months}x de ${fmtCurrency(opt.first_installment)}`);
        else if (opt.label) parts.push(opt.label);
      } else if (cond.payment_conditions_text) {
        parts.push(String(cond.payment_conditions_text).slice(0, 60));
      }
      return {
        summary_text: parts.join(' · ') || 'Tabela comercial ativa',
        final_price: cond.final_price || null,
        origin: 'cadastro'
      };
    } catch {
      return null;
    }
  }

  // 3. Validação determinística anti-alucinação + enriquecimento de origens e condições
  function validateAndMergeAiSuggestions({ baseProposal, aiParsed, units, dev, org, commercialTerms, aiMeta }) {
    const autoMod = window.__CALCULAR_MAP_AUTO_IMPORT__;
    const unitById = new Map((units || []).map((u) => [String(u.id), u]));
    const unitByQL = new Map();
    for (const u of (units || [])) {
      const k = `${normToken(u.quadra || u.block)}|${normToken(u.lote || u.unit_number)}`;
      if (k !== '|') unitByQL.set(k, u);
    }

    const baseItems = Array.isArray(baseProposal?.items) ? baseProposal.items : [];
    const baseByIndex = new Map(baseItems.map((it, idx) => [idx, it]));
    const suggestions = Array.isArray(aiParsed?.items) ? aiParsed.items : [];

    const discardedItems = [];
    const inconsistencies = Array.isArray(aiParsed?.inconsistencies) ? [...aiParsed.inconsistencies] : [];
    const acceptedBboxes = [];
    const unitClaims = new Map(); // unitId -> { item, conf }

    // Pré-popula bounding boxes normalizados dos polígonos reais já segmentados para detectar sobreposição
    const allPts = [];
    for (const it of baseItems) {
      for (const pt of (it.coordinates || [])) {
        if (Array.isArray(pt) && pt.length >= 2) allPts.push([Number(pt[0]), Number(pt[1])]);
      }
    }
    if (allPts.length) {
      const minX = Math.min(...allPts.map((p) => p[0]));
      const maxX = Math.max(...allPts.map((p) => p[0]));
      const minY = Math.min(...allPts.map((p) => p[1]));
      const maxY = Math.max(...allPts.map((p) => p[1]));
      const spanX = Math.max(1e-6, maxX - minX);
      const spanY = Math.max(1e-6, maxY - minY);
      for (const it of baseItems) {
        if (it.item_kind !== 'lot' || !Array.isArray(it.coordinates) || it.coordinates.length < 3) continue;
        const xs = it.coordinates.map((p) => (Number(p[0]) - minX) / spanX);
        const ys = it.coordinates.map((p) => (Number(p[1]) - minY) / spanY);
        const bx = Math.min(...xs), by = Math.min(...ys);
        acceptedBboxes.push([bx, by, Math.max(...xs) - bx, Math.max(...ys) - by]);
      }
    }

    let validatedCount = 0;
    let rejectedHallucinations = 0;
    let rejectedOverlaps = 0;
    let aiImprovedLinks = 0;

    // Marca origem padrão dos itens vindos da leitura sem IA antes do merge
    for (const it of baseItems) {
      if (!it.data_origins) {
        it.data_origins = {
          label: it.raw_label ? 'planta (OCR)' : (it.suggested_unit_id ? 'cadastro' : 'planta (OCR)'),
          area: it.printed_area_m2 ? 'planta (OCR)' : (it.suggested_unit_id ? 'cadastro' : 'planta (OCR)'),
          price: it.price_source === 'unidade_cadastrada' || it.price_source === 'tabela_regras'
            ? 'cadastro'
            : (it.price_source === 'quadro_planta_sugestao' ? 'planta (OCR)' : (it.price_source === 'planilha' ? 'planilha' : 'sem_valor'))
        };
      }
    }

    for (const s of suggestions) {
      const polyIdx = Number(s.polygon_index);
      const target = baseByIndex.get(polyIdx) || null;

      // Validação 1: Identificador de unidade inventado (ALUCINAÇÃO)
      const rawUnitId = s.suggested_unit_id ? String(s.suggested_unit_id).trim() : null;
      let validUnit = null;
      if (rawUnitId) {
        if (unitById.has(rawUnitId)) {
          validUnit = unitById.get(rawUnitId);
        } else {
          rejectedHallucinations++;
          discardedItems.push({
            reason_code: 'hallucinated_unit_id',
            quadra: s.quadra || null,
            lote: s.lote || null,
            suggested_unit_id: rawUnitId,
            message: `Alucinação descartada: unidade "${rawUnitId}" (Q${s.quadra || '?'}·L${s.lote || '?'}) não existe no cadastro do empreendimento.`
          });
          // Se era um item sintético inventado fora dos polígonos reais, descarta completamente!
          if (!target) continue;
        }
      }

      // Validação 2: Polígono/bbox proposto fora dos polígonos detectados — checar limites e sobreposição (>25% IoU)
      if (!target) {
        if (!isValidBbox(s.bbox)) {
          rejectedOverlaps++;
          discardedItems.push({
            reason_code: 'invalid_geometry',
            quadra: s.quadra || null,
            lote: s.lote || null,
            message: `Geometria descartada: polígono #${polyIdx} fora dos limites da planta ou sem coordenadas válidas.`
          });
          continue;
        }
        const overlapsExisting = acceptedBboxes.some((b) => bboxIoU(b, s.bbox) > 0.25);
        if (overlapsExisting) {
          rejectedOverlaps++;
          discardedItems.push({
            reason_code: 'overlapping_polygon',
            quadra: s.quadra || null,
            lote: s.lote || null,
            message: `Sobreposição descartada: região proposta para Q${s.quadra || '?'}·L${s.lote || '?'} sobrepõe outro lote (>25% IoU).`
          });
          continue;
        }
        acceptedBboxes.push(s.bbox);
        continue; // Não cria polígonos soltos sem geometria vetorial confirmada; registra para revisão
      }

      // Se a IA sugeriu área comum em um polígono real
      if (s.item_kind === 'non_lot_common') {
        if (target.item_kind !== 'non_lot_common' && Number(s.confidence || 0) >= 80 && !target.suggested_unit_id) {
          target.item_kind = 'non_lot_common';
          target.non_lot_category = s.non_lot_category || 'outro';
          target.ai_rationale = String(s.rationale || 'Classificado como área comum pela IA.');
          target.data_origins.label = 'IA (sugestão)';
          validatedCount++;
        }
        continue;
      }

      // Cruzamento secundário por (quadra, lote) caso suggested_unit_id não tenha vindo preenchido
      if (!validUnit && s.quadra && s.lote) {
        const qlKey = `${normToken(s.quadra)}|${normToken(s.lote)}`;
        if (unitByQL.has(qlKey)) validUnit = unitByQL.get(qlKey);
      }

      const aiConf = Math.max(0, Math.min(100, Number(s.confidence || 60)));
      let appliedAi = false;

      // Atualiza rótulo se a leitura anterior estava ausente ou com baixa confiança
      if (s.quadra && (!target.detected_quadra || target.confidence_level === 'baixa' || target.confidence_level === 'sem_vinculo')) {
        target.detected_quadra = String(s.quadra).slice(0, 30);
        target.data_origins.label = 'IA (sugestão)';
        appliedAi = true;
      }
      if (s.lote && (!target.detected_lote || target.confidence_level === 'baixa' || target.confidence_level === 'sem_vinculo')) {
        target.detected_lote = String(s.lote).slice(0, 30);
        target.data_origins.label = 'IA (sugestão)';
        appliedAi = true;
      }
      if (s.printed_area_m2 > 0 && !target.printed_area_m2) {
        target.printed_area_m2 = Number(s.printed_area_m2);
        target.data_origins.area = 'IA (sugestão)';
        appliedAi = true;
      }

      // Vínculo com unidade cadastrada (validada estritamente contra unitById + anti-duplicidade)
      if (validUnit) {
        const prevClaim = unitClaims.get(String(validUnit.id));
        if (prevClaim && prevClaim.item.id !== target.id) {
          if (aiConf > prevClaim.conf) {
            // Rebaixa o anterior para revisão manual
            prevClaim.item.suggested_unit_id = null;
            prevClaim.item.confidence_level = 'baixa';
            prevClaim.item.confidence_score = Math.min(prevClaim.item.confidence_score, 48);
            prevClaim.item.confidence_reasons = [...(prevClaim.item.confidence_reasons || []), 'Conflito: unidade reivindicada por outro lote (revisão manual)'];
            unitClaims.set(String(validUnit.id), { item: target, conf: aiConf });
            if (!target.suggested_unit_id) aiImprovedLinks++;
            target.suggested_unit_id = validUnit.id;
            appliedAi = true;
          } else {
            target.confidence_level = 'baixa';
            target.confidence_score = Math.min(target.confidence_score || 50, 48);
            target.confidence_reasons = [...(target.confidence_reasons || []), `Conflito: Q${validUnit.quadra}·L${validUnit.lote} já vinculada a outro polígono`];
          }
        } else {
          unitClaims.set(String(validUnit.id), { item: target, conf: aiConf });
          if (!target.suggested_unit_id) aiImprovedLinks++;
          target.suggested_unit_id = validUnit.id;
          target.detected_quadra = target.detected_quadra || validUnit.quadra || validUnit.block || '';
          target.detected_lote = target.detected_lote || validUnit.lote || validUnit.unit_number || '';
          appliedAi = true;
        }
      }

      // Quadro de preços lido pela IA na planta: SEMPRE sugestão separada não confirmada!
      if (s.plan_table_price > 1000 && !target.suggested_plan_price) {
        target.suggested_plan_price = Number(s.plan_table_price);
        target.price_confirmed = false;
        target.ai_plan_price_suggestion = true;
      }

      // Validação de coerência de área contra o cadastro
      const linked = target.suggested_unit_id ? unitById.get(String(target.suggested_unit_id)) : null;
      if (linked) {
        const regArea = Number(linked.area_total || linked.area_private || linked.area_built || 0);
        const measArea = Number(target.printed_area_m2 || target.estimated_area_m2 || 0);
        if (regArea > 0 && measArea > 0) {
          const divPct = Number((((measArea - regArea) / regArea) * 100).toFixed(1));
          target.area_divergence_pct = divPct;
          if (Math.abs(divPct) > 15) {
            target.confidence_score = Math.min(aiConf, 55);
            target.confidence_level = 'baixa';
            target.confidence_reasons = [...new Set([...(target.confidence_reasons || []), `Área diverge ${divPct > 0 ? '+' : ''}${divPct}% do cadastro (revisão obrigatória)`])];
            inconsistencies.push({
              type: 'area_divergence',
              quadra: linked.quadra || linked.block,
              lote: linked.lote || linked.unit_number,
              description: `Q${linked.quadra || '?'}·L${linked.lote || '?'}: área na planta (${measArea.toFixed(1)} m²) diverge ${divPct}% do cadastro (${regArea.toFixed(1)} m²).`
            });
          } else if (appliedAi) {
            target.confidence_score = Math.max(target.confidence_score || 0, Math.min(96, aiConf));
            target.confidence_level = target.confidence_score >= 82 ? 'alta' : (target.confidence_score >= 60 ? 'media' : 'baixa');
          }
        } else if (appliedAi) {
          target.confidence_score = Math.max(target.confidence_score || 0, Math.min(90, aiConf));
          target.confidence_level = target.confidence_score >= 82 ? 'alta' : (target.confidence_score >= 60 ? 'media' : 'baixa');
        }
      }

      if (appliedAi) {
        target.ai_assisted = true;
        target.ai_rationale = String(s.rationale || 'Associado com apoio da IA e validado contra o cadastro.').slice(0, 220);
        target.data_origins.match = 'IA (sugestão)';
        validatedCount++;
      }
    }

    // Recalcular SEMPRE valores e condições de pagamento pelo motor determinístico do CalcuLar (ordem 1 -> 2 -> 3 -> 4 -> 5)
    for (const it of baseItems) {
      if (it.item_kind !== 'lot') continue;
      const linked = it.suggested_unit_id ? unitById.get(String(it.suggested_unit_id)) : null;
      const condSnippet = linked ? computePaymentConditionsSnippet(linked, dev, commercialTerms, org) : null;
      it.payment_conditions_snippet = condSnippet;

      const unitPrice = linked ? (Number(linked.base_price) || Number(linked.price) || 0) : 0;
      if (unitPrice > 0) {
        it.resolved_price = unitPrice;
        it.price_source = 'unidade_cadastrada';
        it.price_source_detail = 'Cadastro da unidade';
        it.data_origins.price = 'cadastro';
      } else if (condSnippet && condSnippet.final_price > 0) {
        it.resolved_price = condSnippet.final_price;
        it.price_source = 'tabela_regras';
        it.price_source_detail = 'Tabela / Regra comercial';
        it.data_origins.price = 'cadastro';
      } else if (it.price_source === 'planilha' && Number(it.resolved_price) > 0) {
        it.data_origins.price = 'planilha';
      } else if (it.suggested_plan_price > 0) {
        it.resolved_price = it.price_confirmed ? Number(it.suggested_plan_price) : null;
        it.price_source = 'quadro_planta_sugestao';
        it.price_source_detail = 'Sugestão lida da planta (aguarda confirmação)';
        it.data_origins.price = it.ai_plan_price_suggestion ? 'IA (sugestão)' : 'planta (OCR)';
      } else {
        it.resolved_price = null;
        it.price_source = 'sem_valor';
        it.price_source_detail = 'Sem valor definido';
        it.data_origins.price = 'sem_valor';
      }
    }

    // Inconsistência: unidades cadastradas sem correspondência na planta
    const linkedIds = new Set(baseItems.filter((x) => x.item_kind === 'lot' && x.suggested_unit_id).map((x) => String(x.suggested_unit_id)));
    const unlinkedReg = (units || []).filter((u) => !linkedIds.has(String(u.id)));
    if (unlinkedReg.length) {
      inconsistencies.push({
        type: 'registered_missing_on_plan',
        description: `${unlinkedReg.length} unidade(s) cadastrada(s) sem correspondência na planta (ex.: ${unlinkedReg.slice(0, 4).map((u) => `Q${u.quadra || u.block || '?'}·L${u.lote || u.unit_number || '?'}`).join(', ')}).`
      });
    }

    const unlinkedPlanLots = baseItems.filter((x) => x.item_kind === 'lot' && !x.suggested_unit_id);
    if (unlinkedPlanLots.length) {
      inconsistencies.push({
        type: 'plan_lot_without_unit',
        description: `${unlinkedPlanLots.length} lote(s) identificado(s) na planta sem cadastro correspondente (podem ser criados como rascunho se confirmados).`
      });
    }

    baseProposal.ai_report = {
      used: true,
      provider: aiMeta?.provider || 'desconhecido',
      provider_name: aiMeta?.provider_name || aiMeta?.provider || 'IA',
      model: aiMeta?.model || '',
      fallback_used: Boolean(aiMeta?.fallback_used),
      retried_schema: Boolean(aiMeta?.retried_schema),
      pii_stripped_count: Number(aiMeta?.pii_stripped_count || 0),
      usage: aiMeta?.usage || { input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, latency_ms: 0 },
      attempts: Array.isArray(aiMeta?.attempts) ? aiMeta.attempts : [],
      validated_count: validatedCount,
      ai_improved_links: aiImprovedLinks,
      rejected_hallucinations: rejectedHallucinations,
      rejected_overlaps: rejectedOverlaps,
      discarded_items: discardedItems,
      inconsistencies: inconsistencies.slice(0, 30)
    };

    if (baseProposal.strategy_used && !baseProposal.strategy_used.includes('+ IA')) {
      baseProposal.strategy_used = `${baseProposal.strategy_used} + IA (${baseProposal.ai_report.provider_name})`;
    }
    return baseProposal;
  }

  window.__CALCULAR_MAP_AI_MATCHER__ = {
    buildZeroPiiCatalogPayload,
    getMapVisionJsonSchema,
    validateAndMergeAiSuggestions,
    computePaymentConditionsSnippet,
    bboxIoU
  };
})();
