/* ============================================================================
 * CalcuLar CRM — Fase 5: Integrações Finais com Simulador, Propostas,
 * Solicitações e Reservas ("Tenho Interesse" no Espelho), Unidades e Mídias.
 * ============================================================================
 * REGRA OBRIGATÓRIA:
 * Nenhuma ação do CRM marca unidades como 'reservada' ou 'vendida'
 * automaticamente — o status da unidade permanece sob controle do gestor.
 * ============================================================================ */
(function () {
  'use strict';

  function handleLocalRest(urlPath, method, query, body, store, helpers) {
    const { saveAdminStore } = helpers;
    const ensureArr = (k) => { if (!Array.isArray(store[k])) store[k] = []; return store[k]; };
    const orgId = store.org?.id || 'admin-org';
    const uid = store.user?.id || 'admin-user-01';
    const userEmail = store.user?.email || 'admin@calcular.com.br';

    // 1. Vincular simulação existente a um lead do CRM
    if (urlPath === 'rpc/link_crm_lead_simulation' && method === 'POST') {
      const sims = ensureArr('sims');
      const custs = ensureArr('customers');
      const sim = sims.find(s => String(s.id) === String(body.p_simulation_id));
      const lead = custs.find(c => String(c.id) === String(body.p_customer_id));
      if (!sim || !lead) throw Error('Simulação ou lead não encontrado.');

      const nowIso = new Date().toISOString();
      sim.customer_id = lead.id;
      sim.client_label = sim.client_label || lead.name;
      if (!(Number(lead.estimated_value) > 0) && Number(sim.property_value) > 0) {
        lead.estimated_value = Number(sim.property_value);
      }
      if (!lead.development_id && sim.development_id) lead.development_id = sim.development_id;
      lead.last_interaction_at = nowIso;

      ensureArr('crm_lead_activities').unshift({
        id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        customer_id: lead.id,
        activity_type: 'proposal',
        title: `Simulação vinculada (${sim.method_code})`,
        description: `Imóvel R$ ${Number(sim.property_value || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} · 1ª parcela R$ ${Number(sim.first_payment || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`,
        status: 'done',
        completed_at: nowIso,
        created_by: uid,
        created_by_label: userEmail,
        metadata: { simulation_id: sim.id },
        created_at: nowIso
      });

      if (body.p_advance_stage !== false && (lead.lead_status || 'open') === 'open') {
        const propStage = (store.crm_funnel_stages || []).find(s =>
          String(s.funnel_id) === String(lead.funnel_id || 'crm-funnel-default') && s.slug === 'simulacao_proposta' && !s.archived_at
        );
        if (propStage && String(lead.stage_id) !== String(propStage.id)) {
          const fromSt = (store.crm_funnel_stages || []).find(s => String(s.id) === String(lead.stage_id));
          lead.stage_id = propStage.id;
          lead.stage_entered_at = nowIso;
          ensureArr('crm_lead_stage_history').unshift({
            id: 'crmh-' + Date.now(),
            organization_id: orgId,
            customer_id: lead.id,
            funnel_id: propStage.funnel_id,
            from_stage_id: fromSt?.id || null,
            from_stage_name: fromSt?.name || 'Anterior',
            to_stage_id: propStage.id,
            to_stage_name: propStage.name,
            moved_by: uid,
            moved_by_label: userEmail,
            reason: 'Simulação vinculada ao lead',
            moved_at: nowIso
          });
        }
      }

      saveAdminStore(store);
      return { ok: true, customer_id: lead.id, simulation_id: sim.id };
    }

    // 2. Fluxo "Tenho Interesse" / Solicitação de Reserva -> alimenta o CRM SEM alterar status da unidade!
    if (urlPath === 'rpc/ingest_mirror_interest_to_crm' && method === 'POST') {
      const CRM = window.__CALCULAR_CRM__;
      const custs = ensureArr('customers');
      const nowIso = new Date().toISOString();

      let lead = body.customer_id
        ? custs.find(c => String(c.id) === String(body.customer_id))
        : (CRM ? CRM.findDuplicateLead(custs, orgId, body.client_phone, body.client_email) : null);

      const defFunnel = (store.crm_funnels || []).find(f => f.is_default && !f.archived_at) || (store.crm_funnels || [])[0];
      const resStage = (store.crm_funnel_stages || []).find(s =>
        String(s.funnel_id) === String(lead?.funnel_id || defFunnel?.id) && s.slug === 'reserva_solicitada' && !s.archived_at
      );

      let created = false;
      if (!lead) {
        created = true;
        lead = {
          id: 'cust-esp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          organization_id: orgId,
          name: body.client_name || 'Interessado Espelho',
          phone: body.client_phone || null,
          phone_normalized: CRM ? CRM.normalizePhone(body.client_phone) : null,
          email: CRM ? CRM.normalizeEmail(body.client_email) : (body.client_email || null),
          source: 'Espelho (Tenho Interesse)',
          source_channel: 'espelho_vendas',
          funnel_id: defFunnel?.id || null,
          stage_id: resStage?.id || null,
          stage_entered_at: nowIso,
          assigned_to: uid,
          owner_label: userEmail,
          development_id: body.development_id || null,
          unit_id: body.unit_id || null,
          estimated_value: Number(body.estimated_value || 0),
          lead_status: 'open',
          tags: ['Espelho', 'Reserva'],
          notes: body.notes || 'Lead originado pelo botão "Tenho Interesse" no Espelho de Vendas.',
          lgpd_legal_basis: 'execucao_contrato',
          lgpd_consent_at: nowIso,
          opt_in_whatsapp: Boolean(body.client_phone),
          last_interaction_at: nowIso,
          created_by: uid,
          created_at: nowIso
        };
        custs.unshift(lead);
      } else {
        lead.development_id = lead.development_id || body.development_id || null;
        lead.unit_id = body.unit_id || lead.unit_id || null;
        lead.last_interaction_at = nowIso;
        if (resStage && String(lead.stage_id) !== String(resStage.id) && (lead.lead_status || 'open') === 'open') {
          const fromSt = (store.crm_funnel_stages || []).find(s => String(s.id) === String(lead.stage_id));
          lead.stage_id = resStage.id;
          lead.stage_entered_at = nowIso;
          ensureArr('crm_lead_stage_history').unshift({
            id: 'crmh-' + Date.now(),
            organization_id: orgId,
            customer_id: lead.id,
            funnel_id: resStage.funnel_id,
            from_stage_id: fromSt?.id || null,
            from_stage_name: fromSt?.name || 'Anterior',
            to_stage_id: resStage.id,
            to_stage_name: resStage.name,
            moved_by: uid,
            moved_by_label: userEmail,
            reason: 'Solicitação de reserva vinculada ao lead (unidade mantida sem alteração automática)',
            moved_at: nowIso
          });
        }
      }

      // Criar solicitação pendente de conferência do gestor (NUNCA altera unit.status!)
      let resId = body.reservation_id || null;
      if (body.create_reservation_request && body.unit_id) {
        const unit = (store.units || []).find(u => String(u.id) === String(body.unit_id));
        const resRow = {
          id: 'res-crm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
          protocol_code: 'RES-CRM-' + Date.now().toString().slice(-6),
          organization_id: orgId,
          development_id: body.development_id || unit?.development_id || null,
          unit_id: body.unit_id,
          customer_id: lead.id,
          client_name: lead.name,
          client_phone: lead.phone,
          client_email: lead.email,
          status: 'pendente_conferencia',
          source: body.source || 'crm_funil',
          notes: body.notes || 'Solicitação iniciada via CRM — aguardando conferência de documentos pelo gestor.',
          created_by: uid,
          created_at: nowIso,
          updated_at: nowIso
        };
        ensureArr('unit_reservations').unshift(resRow);
        resId = resRow.id;
      }

      ensureArr('crm_lead_activities').unshift({
        id: 'crma-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
        organization_id: orgId,
        customer_id: lead.id,
        activity_type: 'reservation',
        title: `Solicitação de reserva vinculada (${body.source === 'espelho_vendas' ? 'Tenho Interesse' : 'CRM'})`,
        description: 'Enviada para conferência do gestor em Solicitações e Reservas. Status da unidade NÃO alterado automaticamente.',
        status: 'done',
        completed_at: nowIso,
        created_by: uid,
        created_by_label: userEmail,
        metadata: { reservation_id: resId, unit_id: body.unit_id || null },
        created_at: nowIso
      });

      saveAdminStore(store);
      return { ok: true, customer_id: lead.id, lead_created: created, reservation_id: resId };
    }

    return undefined;
  }

  // --------------------------------------------------------------------------
  // 2. AÇÕES INTEGRADAS DO CRM (SIMULADOR, PROPOSTAS, RESERVAS, CHAT E MÍDIAS)
  // --------------------------------------------------------------------------
  function openLeadInSimulator(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const lead = (ctx.customers || []).find(c => String(c.id) === String(leadId));
    if (!lead) return;
    document.getElementById('modalClose')?.click();
    document.querySelector('[data-view="simulator"]')?.click();
    setTimeout(() => {
      const selCust = document.getElementById('simCustomer');
      const selDev = document.getElementById('simDevelopment');
      const inpVal = document.getElementById('propertyValue');
      if (selCust) selCust.value = lead.id;
      if (selDev && lead.development_id) selDev.value = lead.development_id;
      if (inpVal && Number(lead.estimated_value) > 0) {
        inpVal.value = Number(lead.estimated_value).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
      }
      B.toast(`Simulador preenchido para "${lead.name}". Salve a simulação/proposta para vinculá-la ao funil!`);
    }, 120);
  }

  function openAttachSimulationModal(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc, currency } = B;
    const lead = (ctx.customers || []).find(c => String(c.id) === String(leadId));
    const sims = ctx.simulations || [];
    if (!lead) return;

    B.openModal(`📎 Anexar Simulação ao Lead · ${lead.name}`, 'Vincule uma simulação existente do CalcuLar a este lead e atualize o cartão no funil.', `
      ${sims.length ? `
        <div class="field"><label>Simulação existente *</label>
          <select id="attSimSel">
            ${sims.map(s => `<option value="${esc(s.id)}">${esc(s.method_code)} · ${currency(s.property_value)} · 1ª parc. ${currency(s.first_payment)} (${esc(s.client_label || 'Sem cliente')})</option>`).join('')}
          </select>
        </div>
        <label style="display:flex;gap:8px;align-items:center;font-size:13px;margin-top:8px">
          <input type="checkbox" id="attSimAdv" checked style="width:auto;height:auto"> Mover lead automaticamente para "Simulação / Proposta enviada"
        </label>
      ` : '<div class="empty">Nenhuma simulação salva ainda. Clique em "▦ Abrir no Simulador" para criar uma.</div>'}
    `, async () => {
      const simId = document.getElementById('attSimSel')?.value;
      if (!simId) return;
      await B.rest('rpc/link_crm_lead_simulation', {
        method: 'POST',
        body: JSON.stringify({
          p_organization_id: ctx.org.id,
          p_customer_id: lead.id,
          p_simulation_id: simId,
          p_advance_stage: document.getElementById('attSimAdv')?.checked !== false
        })
      });
      await B.refreshView();
      B.toast('Simulação vinculada ao lead e registrada na linha do tempo!');
    });
  }

  function openCreateReservationForLeadModal(leadId) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc, currency } = B;
    const lead = (ctx.customers || []).find(c => String(c.id) === String(leadId));
    if (!lead) return;
    const availUnits = (ctx.units || []).filter(u => u.status === 'disponivel');
    const devMap = new Map((ctx.deals || []).map(d => [String(d.id), d.name]));

    B.openModal(`⏳ Solicitar Reserva para "${lead.name}"`, 'Abre solicitação em Solicitações e Reservas para conferência do gestor. O status da unidade NÃO é marcado como reservada/vendida automaticamente.', `
      <div class="message warn" style="margin-bottom:10px;font-size:12px">
        <b>Regra de segurança do estoque:</b> esta ação apenas envia a solicitação para análise do gestor (etapa "Reserva solicitada") sem reservar nem vender a unidade automaticamente.
      </div>
      ${availUnits.length ? `
        <div class="field"><label>Unidade disponível *</label>
          <select id="crmResUnitSel">
            ${availUnits.map(u => `<option value="${esc(u.id)}" data-dev="${esc(u.development_id)}" ${String(u.development_id) === String(lead.development_id) ? 'selected' : ''}>${esc(devMap.get(String(u.development_id)) || 'Empreend.')} · ${esc(u.block || 'Qd')} ${esc(u.unit_number || u.code || u.id)} (${currency(u.price || u.sale_price || 0)})</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>Observação para o gestor</label><input id="crmResNotes" value="Solicitação iniciada via CRM — conferir documentos do cliente."></div>
      ` : '<div class="empty">Nenhuma unidade disponível cadastrada em Unidades e Vendas.</div>'}
    `, async () => {
      const sel = document.getElementById('crmResUnitSel');
      if (!sel || !sel.value) return;
      const opt = sel.options[sel.selectedIndex];
      await B.rest('rpc/ingest_mirror_interest_to_crm', {
        method: 'POST',
        body: JSON.stringify({
          customer_id: lead.id,
          development_id: opt?.dataset?.dev || lead.development_id || null,
          unit_id: sel.value,
          source: 'crm_funil',
          notes: document.getElementById('crmResNotes')?.value.trim() || '',
          create_reservation_request: true
        })
      });
      await B.refreshView();
      B.toast('Solicitação de reserva enviada para conferência do gestor (unidade preservada como disponível)!');
    });
  }

  function openSendSimulationInChatModal(conversationId, dispatchFn) {
    const B = window.__CALCULAR_APP_BRIDGE__;
    const ctx = B.getContext();
    const { esc, currency } = B;
    const conv = (ctx.crmConversations || []).find(c => String(c.id) === String(conversationId));
    const simsAll = ctx.simulations || [];
    const leadSims = simsAll.filter(s => String(s.customer_id) === String(conv?.customer_id));
    const list = leadSims.length ? leadSims : simsAll.slice(0, 10);

    B.openModal('▦ Enviar Simulação / Proposta na Conversa', 'Escolha uma simulação para enviar o resumo formatado ao cliente.', `
      ${list.length ? list.map(s => `
        <button type="button" class="btn" style="width:100%;margin-bottom:6px;text-align:left;justify-content:flex-start" data-chat-sim="${esc(s.id)}">
          ▦ <b>${esc(s.method_code)}</b> · Imóvel ${currency(s.property_value)} · Financiado ${currency(s.financed_amount)} · 1ª parc. <b>${currency(s.first_payment)}</b>
        </button>
      `).join('') : '<div class="empty">Nenhuma simulação cadastrada ainda.</div>'}
    `, async () => {});
    document.getElementById('modalConfirm').textContent = 'Fechar';

    setTimeout(() => {
      document.querySelectorAll('[data-chat-sim]').forEach(b => b.onclick = async () => {
        const s = list.find(x => String(x.id) === String(b.dataset.chatSim));
        document.getElementById('modalClose')?.click();
        if (!s || typeof dispatchFn !== 'function') return;
        const msg = `▦ *Resumo da Simulação CalcuLar (${s.method_code})*\n• Valor do imóvel: ${currency(s.property_value)}\n• Entrada: ${currency(s.entry_amount || 0)}\n• Valor financiado: ${currency(s.financed_amount)} em ${s.term_months || 120}x\n• 1ª parcela estimada: ${currency(s.first_payment)}\n_(Valores estimados sujeitos à aprovação cadastral.)_`;
        await dispatchFn({ message_type: 'text', body_text: msg });
        B.toast('Resumo da simulação enviado na conversa!');
      });
    }, 30);
  }

  window.__CALCULAR_CRM_PHASE5__ = {
    handleLocalRest,
    openLeadInSimulator,
    openAttachSimulationModal,
    openCreateReservationForLeadModal,
    openSendSimulationInChatModal
  };
})();
