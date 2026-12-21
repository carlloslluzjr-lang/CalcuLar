// Edge Function: billing-checkout-gateway
// Gerencia assinaturas e pagamentos via Mercado Pago (Sandbox e Produção),
// mantendo portabilidade via adaptador de gateway.
// - Cartão de crédito recorrente: Assinatura hospedada (/preapproval -> init_point)
// - Pix e Boleto: Checkout Pro hospedado (/checkout/preferences -> init_point)
// - Ações: subscribe, change_plan, cancel, pause, reactivate, get_status, save_billing_profile
// Nenhuma chave secreta ou dado de cartão transita pelo navegador.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import type { BillingProvider, BillingCycle, BillingPaymentMethod } from '../_shared/billing-adapters/types.ts';
import {
  getMpConfig,
  roundBrlFromCents,
  createMpPreapprovalSubscription,
  createMpCheckoutPreference,
  getMpPreapproval,
  updateMpPreapproval
} from '../_shared/billing-adapters/mercadopago.ts';
import { corsHeaders, jsonResponse, enqueuePlatformEmail } from '../_shared/platform-auth.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const authHeader = req.headers.get('Authorization') || '';

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } }
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) return jsonResponse({ error: 'Não autenticado.' }, 401);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || 'subscribe').trim();
    const orgId = String(body.organization_id || '').trim();
    if (!orgId) return jsonResponse({ error: 'organization_id obrigatório.' }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey);

    // Verifica se o usuário é owner/admin da empresa
    const { data: membership } = await admin
      .from('organization_members')
      .select('role')
      .eq('organization_id', orgId)
      .eq('user_id', userData.user.id)
      .maybeSingle();

    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      return jsonResponse({ error: 'Somente proprietário ou administrador da empresa pode gerenciar a assinatura.' }, 403);
    }

    const mpCfg = getMpConfig();
    const nowIso = new Date().toISOString();

    // Ação: salvar dados fiscais (preparação NFS-e)
    if (action === 'save_billing_profile') {
      const legalName = String(body.legal_name || '').trim();
      const taxId = String(body.tax_id || '').replace(/\D/g, '');
      const billingEmail = String(body.billing_email || userData.user.email || '').trim().toLowerCase();
      if (legalName.length < 2) return jsonResponse({ error: 'Informe a razão social ou nome completo.' }, 400);
      if (![11, 14].includes(taxId.length)) return jsonResponse({ error: 'Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido.' }, 400);

      const { data: profile, error: profErr } = await admin
        .from('organization_billing_profiles')
        .upsert({
          organization_id: orgId,
          legal_name: legalName,
          tax_id: taxId,
          municipal_registration: body.municipal_registration ? String(body.municipal_registration).trim() : null,
          state_registration: body.state_registration ? String(body.state_registration).trim() : null,
          billing_email: billingEmail,
          fiscal_address: body.fiscal_address ? String(body.fiscal_address).trim() : null,
          fiscal_city: body.fiscal_city ? String(body.fiscal_city).trim() : null,
          fiscal_uf: body.fiscal_uf ? String(body.fiscal_uf).trim().toUpperCase().slice(0, 2) : null,
          fiscal_zip_code: body.fiscal_zip_code ? String(body.fiscal_zip_code).trim() : null,
          auto_issue_nf: body.auto_issue_nf !== false,
          updated_by: userData.user.id
        }, { onConflict: 'organization_id' })
        .select()
        .single();

      if (profErr) return jsonResponse({ error: profErr.message }, 400);
      return jsonResponse({ ok: true, profile });
    }

    // Busca assinatura atual
    const { data: curSub } = await admin
      .from('organization_subscriptions')
      .select('*')
      .eq('organization_id', orgId)
      .maybeSingle();

    // Ação: consultar situação real no Mercado Pago
    if (action === 'get_status') {
      let mpStatus = null;
      if (mpCfg.configured && curSub?.mp_preapproval_id) {
        try {
          const mpData = await getMpPreapproval(mpCfg, curSub.mp_preapproval_id);
          mpStatus = {
            id: mpData.id,
            status: mpData.status,
            semaphore: mpData.summarized?.semaphore || null,
            next_payment_date: mpData.next_payment_date || null
          };
        } catch (e) {
          mpStatus = { error: e instanceof Error ? e.message : 'Falha ao consultar Mercado Pago.' };
        }
      }
      return jsonResponse({
        ok: true,
        mp_environment: mpCfg.environment,
        configured: mpCfg.configured,
        subscription: curSub,
        mercadopago: mpStatus
      });
    }

    // Ação: cancelar ao fim do ciclo já pago
    if (action === 'cancel') {
      if (!curSub) return jsonResponse({ error: 'Assinatura não encontrada.' }, 404);
      if (mpCfg.configured && curSub.mp_preapproval_id) {
        await updateMpPreapproval(mpCfg, curSub.mp_preapproval_id, { status: 'cancelled' });
      }
      await admin.from('organization_subscriptions').update({
        cancel_at_period_end: true,
        canceled_at: nowIso,
        updated_by: userData.user.id
      }).eq('organization_id', orgId);

      await admin.from('subscription_plan_changes').insert({
        organization_id: orgId,
        subscription_id: curSub.id,
        from_plan_code: curSub.plan_code,
        to_plan_code: curSub.plan_code,
        from_cycle: curSub.billing_cycle,
        to_cycle: curSub.billing_cycle,
        change_type: 'cancel',
        changed_by: userData.user.id,
        reason: String(body.reason || 'Cancelamento solicitado pelo cliente (mantém acesso até o fim do período pago).')
      });

      if (userData.user.email) {
        await enqueuePlatformEmail(admin, {
          organizationId: orgId,
          recipientEmail: userData.user.email,
          templateKey: 'subscription_canceled',
          subject: 'CalcuLar — Cancelamento de assinatura agendado',
          bodyPreview: `Seu cancelamento foi agendado. Seu acesso e dados permanecem disponíveis até ${curSub.current_period_end}.`
        });
      }

      return jsonResponse({
        ok: true,
        mp_environment: mpCfg.environment,
        message: 'Cancelamento agendado. Seu acesso permanece ativo até o fim do período já pago.'
      });
    }

    // Ação: pausar ou reativar assinatura
    if (action === 'pause' || action === 'reactivate') {
      if (!curSub) return jsonResponse({ error: 'Assinatura não encontrada.' }, 404);
      const targetMpStatus = action === 'pause' ? 'paused' : 'authorized';
      if (mpCfg.configured && curSub.mp_preapproval_id) {
        await updateMpPreapproval(mpCfg, curSub.mp_preapproval_id, { status: targetMpStatus });
      }
      await admin.from('organization_subscriptions').update({
        cancel_at_period_end: false,
        canceled_at: null,
        status: action === 'pause' ? 'read_only' : 'active',
        updated_by: userData.user.id
      }).eq('organization_id', orgId);

      await admin.from('subscription_plan_changes').insert({
        organization_id: orgId,
        subscription_id: curSub.id,
        from_plan_code: curSub.plan_code,
        to_plan_code: curSub.plan_code,
        change_type: action === 'pause' ? 'suspend' : 'reactivate',
        changed_by: userData.user.id,
        reason: action === 'pause' ? 'Pausa solicitada pelo cliente.' : 'Renovação reativada pelo cliente.'
      });

      return jsonResponse({
        ok: true,
        mp_environment: mpCfg.environment,
        message: action === 'pause' ? 'Assinatura pausada.' : 'Assinatura reativada.'
      });
    }

    // Ações: subscribe ou change_plan
    const planCode = String(body.plan_code || curSub?.plan_code || '').trim();
    const billingCycle: BillingCycle = body.billing_cycle === 'annual' ? 'annual' : 'monthly';
    const paymentMethod: BillingPaymentMethod = ['credit_card', 'credit_card_installments', 'pix', 'boleto'].includes(body.payment_method)
      ? body.payment_method
      : 'credit_card';
    const provider: BillingProvider = ['mercadopago', 'asaas', 'stripe', 'pagarme'].includes(body.provider)
      ? body.provider
      : 'mercadopago';

    const { data: plan } = await admin.from('subscription_plans').select('*').eq('code', planCode).maybeSingle();
    if (!plan) return jsonResponse({ error: 'Plano não encontrado.' }, 404);
    if (plan.active === false || plan.sale_enabled === false) {
      return jsonResponse({ error: 'As novas vendas para este plano estão temporariamente desativadas pela plataforma.' }, 400);
    }
    if (plan.contact_only || plan.checkout_flow === 'contact_only') {
      return jsonResponse({ error: 'O plano Master é contratado diretamente com a equipe comercial.' }, 400);
    }

    // Validação no servidor das formas de pagamento autorizadas para este plano
    const allowedMethods = (plan.payment_methods_json && typeof plan.payment_methods_json === 'object')
      ? plan.payment_methods_json
      : { credit_card_recurring: true, pix: true, boleto: true, credit_card_installments: true };
    const methodFlagMap: Record<BillingPaymentMethod, string> = {
      credit_card: 'credit_card_recurring',
      credit_card_installments: 'credit_card_installments',
      pix: 'pix',
      boleto: 'boleto'
    };
    if (allowedMethods[methodFlagMap[paymentMethod]] === false) {
      return jsonResponse({ error: `A forma de pagamento "${paymentMethod}" não está habilitada para o plano ${plan.name}.` }, 400);
    }

    const planMaxInstallments = Math.max(1, Math.min(24, Number(plan.max_installments || 12)));
    const requestedInstallments = paymentMethod === 'credit_card_installments'
      ? Math.max(1, Math.min(planMaxInstallments, Number(body.installments || planMaxInstallments)))
      : 1;

    const { data: org } = await admin.from('organizations').select('name').eq('id', orgId).maybeSingle();
    const amountCents = Number(billingCycle === 'annual' ? plan.annual_price_cents : plan.monthly_price_cents) || 0;
    const payerEmail = String(body.payer_email || userData.user.email || '').trim().toLowerCase();

    let checkoutUrl: string | null = null;
    let mpPreapprovalId: string | null = curSub?.mp_preapproval_id || null;
    let mpPreferenceId: string | null = null;
    let message = '';

    // Troca de plano imediata em assinatura de cartão recorrente existente no Mercado Pago
    if (action === 'change_plan' && mpCfg.configured && mpPreapprovalId && paymentMethod === 'credit_card' && amountCents > 0) {
      await updateMpPreapproval(mpCfg, mpPreapprovalId, {
        reason: `CalcuLar · Plano ${plan.name} (${billingCycle === 'annual' ? 'Anual' : 'Mensal'})`,
        auto_recurring: {
          transaction_amount: roundBrlFromCents(amountCents),
          currency_id: 'BRL'
        }
      });
      message = `Plano alterado imediatamente para ${plan.name} no Mercado Pago (${mpCfg.environment.toUpperCase()}).`;
    } else if (provider === 'mercadopago' && mpCfg.configured && amountCents > 0) {
      const webhookUrl = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/billing-webhook?provider=mercadopago`;

      if (paymentMethod === 'credit_card') {
        // Assinatura recorrente hospedada (Cartão de crédito automático — /preapproval)
        const mpSub = await createMpPreapprovalSubscription(mpCfg, {
          organizationId: orgId,
          organizationName: org?.name || 'Empresa CalcuLar',
          payerEmail,
          planCode: plan.code,
          planName: plan.name,
          cycle: billingCycle,
          amountCents,
          trialDays: curSub ? 0 : Number(plan.trial_days ?? 3)
        });
        mpPreapprovalId = mpSub.preapprovalId;
        checkoutUrl = mpSub.checkoutUrl || null;
        message = `Redirecionando ao checkout recorrente do Mercado Pago (${mpCfg.environment.toUpperCase()}).`;
      } else {
        // Pix à vista, Boleto à vista ou Cartão parcelado -> Checkout Pro hospedado (/checkout/preferences)
        const mpPref = await createMpCheckoutPreference(mpCfg, {
          organizationId: orgId,
          organizationName: org?.name || 'Empresa CalcuLar',
          payerEmail,
          planCode: plan.code,
          planName: plan.name,
          cycle: billingCycle,
          paymentMethod,
          amountCents,
          maxInstallments: requestedInstallments,
          notificationUrl: webhookUrl
        });
        mpPreferenceId = mpPref.preferenceId;
        checkoutUrl = mpPref.checkoutUrl || null;
        message = paymentMethod === 'credit_card_installments'
          ? `Checkout Pro (Cartão parcelado em até ${requestedInstallments}x) criado no Mercado Pago (${mpCfg.environment.toUpperCase()}).`
          : `Checkout Pro (${paymentMethod.toUpperCase()}) criado no Mercado Pago (${mpCfg.environment.toUpperCase()}).`;
      }
    } else if (amountCents <= 0) {
      message = 'Preço do plano ainda não foi definido no Painel Master. Assinatura registrada em teste gratuito.';
    } else {
      message = `Mercado Pago (${mpCfg.environment.toUpperCase()}) aguardando cadastro do secret MP_${mpCfg.environment === 'production' ? 'PROD' : 'SANDBOX'}_ACCESS_TOKEN no Supabase.`;
    }

    const trialDays = curSub ? 0 : Number(plan.trial_days ?? 3);
    const trialEnds = trialDays > 0
      ? new Date(Date.now() + trialDays * 86400000).toISOString()
      : (curSub?.trial_ends_at || null);
    const periodEnd = curSub?.current_period_end || (trialEnds || new Date(Date.now() + (billingCycle === 'annual' ? 365 : 30) * 86400000).toISOString());

    // Quem inicia checkout pago sem assinatura ativa fica em 'awaiting_payment' até o webhook confirmar!
    let nextStatus = curSub?.status || (trialDays > 0 ? 'trialing' : 'awaiting_payment');
    if (action === 'change_plan' && curSub?.status === 'active' && !checkoutUrl) {
      nextStatus = 'active';
    } else if (checkoutUrl && curSub?.status !== 'active') {
      nextStatus = 'awaiting_payment';
    }

    const { data: savedSub } = await admin.from('organization_subscriptions').upsert({
      organization_id: orgId,
      plan_code: plan.code,
      billing_cycle: billingCycle,
      status: nextStatus,
      payment_method: paymentMethod,
      installments: requestedInstallments,
      provider,
      mp_environment: mpCfg.environment,
      mp_preapproval_id: mpPreapprovalId,
      mp_preference_id: mpPreferenceId,
      mp_payer_email: payerEmail,
      provider_subscription_id: mpPreapprovalId || mpPreferenceId || curSub?.provider_subscription_id || null,
      last_checkout_url: checkoutUrl || curSub?.last_checkout_url || null,
      last_checkout_created_at: checkoutUrl ? nowIso : (curSub?.last_checkout_created_at || null),
      delinquency_policy_json: plan.delinquency_policy_json || curSub?.delinquency_policy_json || { warning_days: 1, readonly_days: 3, restrict_days: 7 },
      trial_ends_at: trialEnds,
      current_period_start: curSub?.current_period_start || nowIso,
      current_period_end: periodEnd,
      cancel_at_period_end: false,
      updated_by: userData.user.id,
      updated_at: nowIso
    }, { onConflict: 'organization_id' }).select().single();

    // Registra histórico de mudança de plano
    const orderMap: Record<string, number> = { corretor: 1, empresas: 2, master: 3 };
    let changeType = 'initial';
    if (curSub) {
      if (curSub.plan_code !== plan.code) {
        changeType = (orderMap[plan.code] || 2) > (orderMap[curSub.plan_code] || 1) ? 'upgrade' : 'downgrade';
      } else if (curSub.billing_cycle !== billingCycle) {
        changeType = 'cycle_change';
      }
    }

    await admin.from('subscription_plan_changes').insert({
      organization_id: orgId,
      subscription_id: savedSub?.id || curSub?.id || null,
      from_plan_code: curSub?.plan_code || null,
      to_plan_code: plan.code,
      from_cycle: curSub?.billing_cycle || null,
      to_cycle: billingCycle,
      change_type: changeType,
      changed_by: userData.user.id,
      reason: action === 'change_plan' ? 'Troca de plano imediata pelo cliente.' : 'Início de assinatura / checkout Mercado Pago.',
      metadata_json: {
        provider,
        mp_environment: mpCfg.environment,
        payment_method: paymentMethod,
        mp_preapproval_id: mpPreapprovalId,
        mp_preference_id: mpPreferenceId
      }
    });

    return jsonResponse({
      ok: true,
      mp_environment: mpCfg.environment,
      configured: mpCfg.configured,
      checkout_url: checkoutUrl,
      subscription_id: savedSub?.id || null,
      message
    });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Erro interno no checkout.' }, 500);
  }
});
