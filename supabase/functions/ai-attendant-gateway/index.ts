// Edge Function: ai-attendant-gateway
// Atendente de IA configurável da plataforma CalcuLar (para clientes de qualquer plano):
// - Configuração (somente super_admin com 2FA aal2):
//   * Conectar/trocar provedor (Gemini, OpenAI, Anthropic, OpenAI-compatível),
//     armazenar chave criptografada AES-256-GCM em platform_ai_provider_secrets,
//     listar modelos reais pela API oficial, escolher modelo;
//   * Editar instruções versionadas + rollback + simulador antes de publicar;
//   * Gerenciar base de conhecimento complementar (PDF/texto com visibilidade por plano);
//   * Modos de operação: (a) suggest_only [padrão], (b) auto_with_review, (c) auto_allowed_categories;
//   * Interruptor geral + por plano, teto mensal de custo, limites por usuário/empresa;
//   * Painel de qualidade: aprovar/editar/rejeitar sugestões, marcar boa/ruim, métricas e custo;
//   * Anonimização/exclusão LGPD.
// - Atendimento ao cliente (qualquer plano ou página pública se habilitado):
//   * Aplica consentimento LGPD, interruptor geral/plano, horário, limites diários e orçamento mensal;
//   * Guardrails determinísticos anti-injeção, conteúdo ofensivo, temas proibidos e escalonamento automático;
//   * Envia ao provedor SOMENTE { plan_code, module_key, question, allowed_knowledge_excerpts } —
//     NUNCA dados de clientes finais, leads, contratos, financeiro ou outras empresas.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  corsHeaders,
  jsonResponse,
  requirePlatformStaff,
  writeAuditLog,
  enqueuePlatformEmail
} from '../_shared/platform-auth.ts';
import {
  type AiAttendantProviderId,
  IMMUTABLE_GOLDEN_RULES,
  maskApiKey,
  sha256Hex,
  encryptVaultSecret,
  decryptVaultSecret,
  validateSafeHttpsBaseUrl,
  evaluateServerGuardrails,
  listProviderModels,
  generateProviderReply
} from '../_shared/ai-attendant-providers.ts';

function normalizeText(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP_WORDS = new Set([
  'como', 'para', 'com', 'sem', 'uma', 'uns', 'umas', 'dos', 'das', 'que', 'qual', 'quais',
  'onde', 'quando', 'quem', 'por', 'porque', 'sobre', 'isso', 'este', 'esta', 'esse', 'essa',
  'meu', 'minha', 'meus', 'seus', 'suas', 'posso', 'fazer', 'quero', 'preciso', 'usar', 'aqui',
  'sistema', 'calcular', 'configurar', 'funciona', 'funcionar', 'tenho', 'esta', 'estao', 'pelo', 'pela'
]);

function scoreExcerpt(query: string, title: string, text: string): number {
  const qNorm = normalizeText(query);
  if (!qNorm) return 0;
  const tokens = qNorm.split(' ').filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  if (!tokens.length) return 0;
  const tNorm = normalizeText(title);
  const bNorm = normalizeText(text);
  let score = 0;
  if (tNorm.includes(qNorm)) score += 12;
  for (const tok of tokens) {
    if (tNorm.includes(tok)) score += 4;
    if (bNorm.includes(tok)) score += 1.5;
  }
  return score;
}

function getVaultSecretKey(): string {
  return Deno.env.get('AI_VAULT_SECRET') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}

function isWithinHours(cfg: Record<string, unknown> | null | undefined): boolean {
  if (!cfg || cfg.mode === '24h') return true;
  const days = Array.isArray(cfg.days) ? cfg.days.map(Number) : [1, 2, 3, 4, 5];
  const start = String(cfg.start || '08:00');
  const end = String(cfg.end || '18:00');
  const tz = String(cfg.tz || 'America/Sao_Paulo');
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
    const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
    const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const dow = dayMap[parts.weekday] ?? 1;
    const curMin = Number(parts.hour || 0) * 60 + Number(parts.minute || 0);
    const [sh, sm] = start.split(':').map(Number);
    const [eh, em] = end.split(':').map(Number);
    return days.includes(dow) && curMin >= sh * 60 + sm && curMin < eh * 60 + em;
  } catch {
    return true;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(supabaseUrl, serviceRoleKey);

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '').trim();

    // =========================================================================
    // 1. AÇÕES ADMINISTRATIVAS (SOMENTE super_admin COM 2FA aal2)
    // =========================================================================
    if (action.startsWith('staff_')) {
      const auth = await requirePlatformStaff(req, { allowSupportAgent: false, requireAal2: true });
      if (!auth.ok) return auth.response;
      const { user, ip, userAgent } = auth.ctx;

      if (action === 'staff_get_dashboard') {
        const monthStart = new Date();
        monthStart.setUTCDate(1);
        monthStart.setUTCHours(0, 0, 0, 0);

        const [cfgRes, provRes, verRes, kbRes, convRes, draftRes, usageRes, unansRes, artsRes] = await Promise.all([
          admin.from('platform_ai_attendant_config').select('*').eq('id', 1).maybeSingle(),
          admin.from('platform_ai_provider_configs').select('*').order('provider'),
          admin.from('platform_ai_prompt_versions').select('*').order('version', { ascending: false }).limit(25),
          admin.from('platform_ai_knowledge_docs').select('*').order('updated_at', { ascending: false }).limit(100),
          admin.from('platform_ai_conversations').select('*').order('created_at', { ascending: false }).limit(100),
          admin.from('platform_ai_messages').select('*, platform_ai_conversations(plan_code, user_name, user_email, module_key, status)').in('role', ['assistant_draft', 'assistant']).order('created_at', { ascending: false }).limit(80),
          admin.from('platform_ai_usage_ledger').select('estimated_cost_usd, input_tokens, output_tokens, provider').gte('created_at', monthStart.toISOString()),
          admin.from('platform_ai_unanswered_questions').select('*').eq('status', 'open').order('occurrences', { ascending: false }).limit(30),
          admin.from('help_articles').select('id, title, visible_plans, status').eq('status', 'published').order('title')
        ]);

        const convs = convRes.data || [];
        const realConvs = convs.filter((c) => c.channel !== 'simulator');
        const resolvedByAi = realConvs.filter((c) => c.status === 'resolved_by_ai').length;
        const escalated = realConvs.filter((c) => c.status === 'escalated').length;
        const ratings = realConvs.filter((c) => typeof c.satisfaction_score === 'number');
        const avgSatisfaction = ratings.length
          ? Number((ratings.reduce((a, c) => a + Number(c.satisfaction_score), 0) / ratings.length).toFixed(2))
          : null;

        const monthCostUsd = Number((usageRes.data || []).reduce((a, u) => a + Number(u.estimated_cost_usd || 0), 0).toFixed(4));
        const budgetUsd = Number(cfgRes.data?.monthly_budget_usd ?? 20);
        const budgetPct = budgetUsd > 0 ? Math.min(100, Math.round((monthCostUsd / budgetUsd) * 100)) : 0;

        return jsonResponse({
          ok: true,
          config: cfgRes.data,
          providers: provRes.data || [],
          prompt_versions: verRes.data || [],
          knowledge_docs: kbRes.data || [],
          published_articles_count: (artsRes.data || []).length,
          unanswered_questions: unansRes.data || [],
          messages_for_review: draftRes.data || [],
          pending_approvals_count: (draftRes.data || []).filter((m) => m.approval_status === 'pending').length,
          immutable_golden_rules: IMMUTABLE_GOLDEN_RULES,
          metrics: {
            total_conversations: realConvs.length,
            resolved_by_ai: resolvedByAi,
            ai_resolution_rate_pct: realConvs.length ? Math.round((resolvedByAi / realConvs.length) * 100) : 0,
            escalated_count: escalated,
            avg_satisfaction: avgSatisfaction,
            month_cost_usd: monthCostUsd,
            monthly_budget_usd: budgetUsd,
            budget_used_pct: budgetPct,
            budget_alert_triggered: budgetUsd > 0 && budgetPct >= Number(cfgRes.data?.budget_alert_pct || 80),
            budget_exhausted: budgetUsd > 0 && monthCostUsd >= budgetUsd
          }
        });
      }

      // Salvar conexão do provedor (chave criptografada AES-256-GCM somente no servidor) + listar modelos reais
      if (action === 'staff_save_provider') {
        const provider = String(body.provider || 'gemini') as AiAttendantProviderId;
        if (!['gemini', 'openai', 'anthropic', 'openai_compatible'].includes(provider)) {
          return jsonResponse({ error: 'Provedor inválido.' }, 400);
        }
        const rawApiKey = String(body.api_key || '').trim();
        const customBaseUrl = body.custom_base_url ? String(body.custom_base_url).trim() : null;
        if (provider === 'openai_compatible' && customBaseUrl) {
          const check = validateSafeHttpsBaseUrl(customBaseUrl);
          if (!check.ok) return jsonResponse({ error: check.error }, 400);
        }

        let effectiveKey = rawApiKey;
        if (rawApiKey) {
          const vaultSecret = getVaultSecretKey();
          const { cipherB64, ivB64 } = await encryptVaultSecret(rawApiKey, vaultSecret);
          const fp = await sha256Hex(rawApiKey);
          await admin.from('platform_ai_provider_secrets').upsert({
            provider,
            ciphertext_b64: cipherB64,
            iv_b64: ivB64,
            key_fingerprint_sha256: fp,
            rotated_by: user.id
          }, { onConflict: 'provider' });
        } else {
          const { data: sec } = await admin.from('platform_ai_provider_secrets').select('ciphertext_b64, iv_b64').eq('provider', provider).maybeSingle();
          if (sec) effectiveKey = await decryptVaultSecret(sec.ciphertext_b64, sec.iv_b64, getVaultSecretKey());
        }

        let discoveredModels: Array<{ id: string; label: string; provider: string }> = [];
        let status: 'connected' | 'disconnected' | 'error' = effectiveKey ? 'connected' : 'disconnected';
        let lastError: string | null = null;

        if (body.discover_models && effectiveKey) {
          const listRes = await listProviderModels({ provider, apiKey: effectiveKey, baseUrl: customBaseUrl });
          if (listRes.ok) {
            discoveredModels = listRes.models;
            status = 'connected';
          } else {
            status = 'error';
            lastError = listRes.error || 'Falha ao consultar modelos do provedor.';
          }
        }

        const setActive = Boolean(body.set_active);
        if (setActive) {
          await admin.from('platform_ai_provider_configs').update({ is_active: false }).neq('provider', provider);
        }

        const patch: Record<string, unknown> = {
          status,
          last_error: lastError,
          updated_by: user.id
        };
        if (rawApiKey) patch.api_key_last4 = maskApiKey(rawApiKey);
        if (customBaseUrl !== null) patch.custom_base_url = customBaseUrl || null;
        if (body.selected_model !== undefined) patch.selected_model = String(body.selected_model || '').trim() || null;
        if (discoveredModels.length) {
          patch.available_models_json = discoveredModels;
          patch.last_validated_at = new Date().toISOString();
          if (!patch.selected_model) patch.selected_model = discoveredModels[0].id;
        }
        if (setActive) patch.is_active = true;

        await admin.from('platform_ai_provider_configs').update(patch).eq('provider', provider);

        await writeAuditLog(admin, {
          adminUserId: user.id,
          adminEmail: user.email,
          action: 'master_save_ai_provider',
          entityType: 'platform_ai_provider_configs',
          entityId: provider,
          reason: String(body.reason || 'Atualização de provedor de IA da plataforma.'),
          metadata: { provider, status, key_rotated: Boolean(rawApiKey), models_found: discoveredModels.length, set_active: setActive },
          ip,
          userAgent
        });

        return jsonResponse({
          ok: status !== 'error',
          provider,
          status,
          api_key_last4: rawApiKey ? maskApiKey(rawApiKey) : undefined,
          models: discoveredModels,
          error: lastError
        }, status === 'error' ? 400 : 200);
      }

      // Atualizar configurações / instruções versionadas / interruptor geral e por plano
      if (action === 'staff_save_config') {
        const { data: current } = await admin.from('platform_ai_attendant_config').select('*').eq('id', 1).single();
        const nextVersion = body.publish_new_prompt_version ? Number(current.current_version || 1) + 1 : Number(current.current_version || 1);

        const patch: Record<string, unknown> = { updated_by: user.id, current_version: nextVersion };
        const copyFields = [
          'enabled', 'enabled_plans', 'operation_mode', 'allowed_auto_categories', 'channels_json',
          'assistant_name', 'tone', 'language', 'greeting_message', 'signature', 'business_hours_json',
          'out_of_hours_message', 'custom_instructions', 'max_exchanges_before_escalate',
          'max_messages_per_user_day', 'max_messages_per_org_day', 'max_input_chars',
          'monthly_budget_usd', 'budget_alert_pct', 'budget_hard_stop', 'escalation_email', 'consent_notice'
        ];
        for (const f of copyFields) {
          if (body[f] !== undefined) patch[f] = body[f];
        }

        const { data: updated, error: updErr } = await admin
          .from('platform_ai_attendant_config')
          .update(patch)
          .eq('id', 1)
          .select('*')
          .single();
        if (updErr) return jsonResponse({ error: updErr.message }, 400);

        if (body.publish_new_prompt_version) {
          await admin.from('platform_ai_prompt_versions').insert({
            version: nextVersion,
            assistant_name: updated.assistant_name,
            tone: updated.tone,
            language: updated.language,
            greeting_message: updated.greeting_message,
            signature: updated.signature,
            out_of_hours_message: updated.out_of_hours_message,
            custom_instructions: updated.custom_instructions,
            business_hours_json: updated.business_hours_json,
            change_note: String(body.change_note || 'Publicação de instruções do Atendente de IA.'),
            published_by: user.id
          });
        }

        await writeAuditLog(admin, {
          adminUserId: user.id,
          adminEmail: user.email,
          action: 'master_update_ai_attendant_config',
          entityType: 'platform_ai_attendant_config',
          entityId: '1',
          reason: String(body.reason || body.change_note || 'Alteração de configuração do Atendente de IA.'),
          metadata: { enabled: updated.enabled, operation_mode: updated.operation_mode, version: updated.current_version },
          ip,
          userAgent
        });

        return jsonResponse({ ok: true, config: updated });
      }

      // Rollback para versão anterior das instruções
      if (action === 'staff_rollback_prompt') {
        const targetVer = Number(body.version || 0);
        const { data: verRow } = await admin.from('platform_ai_prompt_versions').select('*').eq('version', targetVer).maybeSingle();
        if (!verRow) return jsonResponse({ error: 'Versão não encontrada.' }, 404);

        const { data: current } = await admin.from('platform_ai_attendant_config').select('current_version').eq('id', 1).single();
        const nextVersion = Number(current.current_version || 1) + 1;

        const { data: updated } = await admin
          .from('platform_ai_attendant_config')
          .update({
            assistant_name: verRow.assistant_name,
            tone: verRow.tone,
            language: verRow.language,
            greeting_message: verRow.greeting_message,
            signature: verRow.signature,
            out_of_hours_message: verRow.out_of_hours_message,
            custom_instructions: verRow.custom_instructions,
            business_hours_json: verRow.business_hours_json,
            current_version: nextVersion,
            updated_by: user.id
          })
          .eq('id', 1)
          .select('*')
          .single();

        await admin.from('platform_ai_prompt_versions').insert({
          version: nextVersion,
          assistant_name: verRow.assistant_name,
          tone: verRow.tone,
          language: verRow.language,
          greeting_message: verRow.greeting_message,
          signature: verRow.signature,
          out_of_hours_message: verRow.out_of_hours_message,
          custom_instructions: verRow.custom_instructions,
          business_hours_json: verRow.business_hours_json,
          change_note: `Restaurado a partir da versão v${targetVer}.`,
          published_by: user.id
        });

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_rollback_ai_prompt',
          entityType: 'platform_ai_prompt_versions', entityId: String(targetVer),
          reason: `Rollback das instruções da IA para v${targetVer}.`, ip, userAgent
        });
        return jsonResponse({ ok: true, config: updated });
      }

      // Base de conhecimento complementar (adicionar/excluir PDF extraído ou texto)
      if (action === 'staff_save_kb_doc') {
        const title = String(body.title || '').trim();
        const contentText = String(body.content_text || '').trim();
        if (title.length < 3 || contentText.length < 10) {
          return jsonResponse({ error: 'Informe título (mín. 3) e conteúdo (mín. 10 caracteres).' }, 400);
        }
        const row = {
          title,
          category: String(body.category || 'geral'),
          source_type: body.source_type === 'pdf_extracted' ? 'pdf_extracted' : 'text',
          file_name: body.file_name ? String(body.file_name).slice(0, 180) : null,
          size_bytes: Math.min(10485760, Math.max(0, Number(body.size_bytes || contentText.length))),
          content_text: contentText.slice(0, 120000),
          visible_plans: Array.isArray(body.visible_plans) && body.visible_plans.length ? body.visible_plans : ['corretor', 'empresas', 'master'],
          is_public: Boolean(body.is_public),
          active: body.active !== false,
          created_by: user.id
        };
        const { data: doc, error } = body.id
          ? await admin.from('platform_ai_knowledge_docs').update(row).eq('id', String(body.id)).select('*').single()
          : await admin.from('platform_ai_knowledge_docs').insert(row).select('*').single();
        if (error) return jsonResponse({ error: error.message }, 400);

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_save_ai_kb_doc',
          entityType: 'platform_ai_knowledge_docs', entityId: doc.id, reason: `Base de conhecimento: ${title}`, ip, userAgent
        });
        return jsonResponse({ ok: true, doc });
      }

      if (action === 'staff_delete_kb_doc') {
        const id = String(body.id || '');
        if (!id) return jsonResponse({ error: 'id obrigatório.' }, 400);
        await admin.from('platform_ai_knowledge_docs').delete().eq('id', id);
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_delete_ai_kb_doc',
          entityType: 'platform_ai_knowledge_docs', entityId: id, reason: 'Documento removido da base da IA.', ip, userAgent
        });
        return jsonResponse({ ok: true });
      }

      // Aprovar / editar / rejeitar sugestão do modo (a) ou avaliar boa/ruim no painel de qualidade
      if (action === 'staff_review_message') {
        const msgId = String(body.message_id || '');
        if (!msgId) return jsonResponse({ error: 'message_id obrigatório.' }, 400);
        const { data: msg } = await admin.from('platform_ai_messages').select('*').eq('id', msgId).maybeSingle();
        if (!msg) return jsonResponse({ error: 'Mensagem não encontrada.' }, 404);

        const patch: Record<string, unknown> = {};
        if (body.approval_action === 'approve' || body.approval_action === 'edit') {
          patch.role = 'assistant';
          patch.approval_status = body.approval_action === 'edit' ? 'edited' : 'approved';
          patch.approved_by = user.id;
          patch.approved_at = new Date().toISOString();
          if (body.edited_content) patch.content = String(body.edited_content).trim();
          await admin.from('platform_ai_conversations').update({ status: 'active' }).eq('id', msg.conversation_id);
        } else if (body.approval_action === 'reject') {
          patch.approval_status = 'rejected';
          patch.approved_by = user.id;
          patch.approved_at = new Date().toISOString();
        }
        if (body.quality_rating === 'good' || body.quality_rating === 'bad') {
          patch.quality_rating = body.quality_rating;
        }
        if (body.quality_correction !== undefined) {
          patch.quality_correction = String(body.quality_correction || '').trim() || null;
        }

        const { data: updated } = await admin.from('platform_ai_messages').update(patch).eq('id', msgId).select('*').single();
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_review_ai_message',
          entityType: 'platform_ai_messages', entityId: msgId,
          metadata: { approval_action: body.approval_action || null, quality_rating: body.quality_rating || null },
          ip, userAgent
        });
        return jsonResponse({ ok: true, message: updated });
      }

      // Simulador de conversa antes de publicar instruções
      if (action === 'staff_simulate') {
        const question = String(body.question || '').trim();
        const planCode = String(body.plan_code || 'empresas');
        const draftInstructions = String(body.custom_instructions || '').trim();
        const guard = evaluateServerGuardrails(question, Number(body.exchange_count || 0), 4);
        if (guard.blocked || guard.escalate) {
          return jsonResponse({
            ok: true,
            simulated: true,
            guardrail_triggered: guard.reason,
            escalate: guard.escalate,
            flagged_injection: guard.flaggedInjection,
            reply: guard.safeReply,
            cited_titles: []
          });
        }

        const { data: arts } = await admin
          .from('help_articles')
          .select('id, title, summary, body_markdown, visible_plans')
          .eq('status', 'published');
        const allowed = (arts || []).filter((a) => !a.visible_plans?.length || a.visible_plans.includes(planCode));
        const ranked = allowed
          .map((a) => ({ ...a, score: scoreExcerpt(question, a.title, `${a.summary} ${a.body_markdown}`) }))
          .filter((a) => a.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 3);

        if (!ranked.length) {
          return jsonResponse({
            ok: true,
            simulated: true,
            escalate: true,
            guardrail_triggered: 'sem_base_conhecimento',
            reply: 'Não tenho essa informação na base oficial para este plano. Vou chamar um atendente humano para ajudar você.',
            cited_titles: []
          });
        }

        return jsonResponse({
          ok: true,
          simulated: true,
          escalate: false,
          reply: `Com base no artigo "${ranked[0].title}" (plano ${planCode}): ${ranked[0].summary}\n\n[Simulação local aplicada com instruções: "${draftInstructions.slice(0, 120)}"]`,
          cited_titles: ranked.map((r) => r.title)
        });
      }

      // Anonimização LGPD de conversas com IA (por expiração 12 meses ou pedido de titular)
      if (action === 'staff_anonymize_lgpd') {
        const targetUid = body.user_id ? String(body.user_id) : null;
        const { data: cnt } = await admin.rpc('anonymize_platform_ai_conversations', { p_user_id: targetUid });
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'master_lgpd_anonymize_ai_conversations',
          entityType: 'platform_ai_conversations', targetUserId: targetUid,
          reason: String(body.reason || 'Retenção/anonimização LGPD de conversas com IA.'), ip, userAgent
        });
        return jsonResponse({ ok: true, anonymized_count: Number(cnt || 0) });
      }

      return jsonResponse({ error: `Ação administrativa "${action}" inválida.` }, 400);
    }

    // =========================================================================
    // 2. ATENDIMENTO AO CLIENTE (QUALQUER PLANO OU PÁGINA PÚBLICA SE LIBERADO)
    // =========================================================================
    if (action === 'client_ask') {
      const { data: cfg } = await admin.from('platform_ai_attendant_config').select('*').eq('id', 1).single();
      const channel = ['in_app_chat', 'ticket', 'public_help'].includes(String(body.channel)) ? String(body.channel) : 'in_app_chat';
      const question = String(body.question || '').trim();
      const moduleKey = String(body.module_key || 'dashboard').slice(0, 60);

      if (!question) return jsonResponse({ error: 'Digite sua dúvida para continuar.' }, 400);
      if (question.length > Number(cfg.max_input_chars || 1500)) {
        return jsonResponse({ error: `A mensagem excede o limite de ${cfg.max_input_chars || 1500} caracteres.` }, 400);
      }

      // Autenticação opcional para public_help; obrigatória para in_app_chat / ticket
      let userId: string | null = null;
      let userEmail: string | null = null;
      let userName: string | null = null;
      let orgId: string | null = null;
      let planCode = 'public';

      const authHeader = req.headers.get('Authorization') || '';
      const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (bearer && bearer !== anonKey) {
        const uClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: `Bearer ${bearer}` } } });
        const { data: uData } = await uClient.auth.getUser();
        if (uData?.user) {
          userId = uData.user.id;
          userEmail = uData.user.email || null;
          userName = String(uData.user.user_metadata?.full_name || userEmail?.split('@')[0] || 'Cliente');
          const { data: mem } = await admin
            .from('organization_members')
            .select('organization_id')
            .eq('user_id', userId)
            .limit(1)
            .maybeSingle();
          if (mem?.organization_id) {
            orgId = mem.organization_id;
            const { data: sub } = await admin
              .from('organization_subscriptions')
              .select('plan_code')
              .eq('organization_id', orgId)
              .maybeSingle();
            planCode = String(sub?.plan_code || 'corretor');
          } else {
            planCode = 'corretor';
          }
        }
      }

      if (channel !== 'public_help' && !userId) {
        return jsonResponse({ error: 'Sessão obrigatória para atendimento dentro do sistema.' }, 401);
      }

      // Interruptor geral e por plano
      const channelsCfg = (cfg.channels_json || {}) as Record<string, boolean>;
      if (!cfg.enabled || !channelsCfg[channel] || (planCode !== 'public' && Array.isArray(cfg.enabled_plans) && !cfg.enabled_plans.includes(planCode))) {
        return jsonResponse({
          ok: true,
          ai_disabled: true,
          escalate: true,
          reply: 'O atendente virtual está desativado neste momento para este canal/plano. Você pode consultar a Central de Ajuda ou abrir um chamado para nossa equipe humana.'
        });
      }

      if (!body.consent_accepted) {
        return jsonResponse({
          ok: false,
          code: 'CONSENT_REQUIRED',
          consent_notice: cfg.consent_notice
        }, 400);
      }

      if (!isWithinHours(cfg.business_hours_json as Record<string, unknown>)) {
        return jsonResponse({
          ok: true,
          out_of_hours: true,
          escalate: true,
          reply: cfg.out_of_hours_message
        });
      }

      // Limites diários no servidor (usuário e empresa)
      const dayAgo = new Date(Date.now() - 86400000).toISOString();
      if (userId) {
        const { count: uCnt } = await admin
          .from('platform_ai_usage_ledger')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', userId)
          .gte('created_at', dayAgo);
        if (Number(uCnt || 0) >= Number(cfg.max_messages_per_user_day || 30)) {
          return jsonResponse({
            ok: true,
            limit_reached: true,
            escalate: true,
            reply: 'Você atingiu o limite diário de mensagens no atendente virtual. Abra um chamado para continuar com um atendente humano.'
          });
        }
      }
      if (orgId) {
        const { count: oCnt } = await admin
          .from('platform_ai_usage_ledger')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', orgId)
          .gte('created_at', dayAgo);
        if (Number(oCnt || 0) >= Number(cfg.max_messages_per_org_day || 150)) {
          return jsonResponse({
            ok: true,
            limit_reached: true,
            escalate: true,
            reply: 'Sua empresa atingiu o limite diário de mensagens no atendente virtual. Encaminhe sua dúvida por chamado humano.'
          });
        }
      }

      // Carrega ou cria conversa
      let convId = body.conversation_id ? String(body.conversation_id) : null;
      let exchangeCount = 0;
      if (convId) {
        const { data: existing } = await admin.from('platform_ai_conversations').select('id, exchange_count').eq('id', convId).maybeSingle();
        if (existing) exchangeCount = Number(existing.exchange_count || 0);
        else convId = null;
      }
      if (!convId) {
        const { data: created } = await admin
          .from('platform_ai_conversations')
          .insert({
            organization_id: orgId,
            user_id: userId,
            user_email: userEmail,
            user_name: userName,
            plan_code: planCode,
            channel,
            module_key: moduleKey,
            consent_accepted_at: new Date().toISOString(),
            status: 'active',
            exchange_count: 0
          })
          .select('id')
          .single();
        convId = created?.id || null;
      }

      // Registra mensagem do usuário
      if (convId) {
        await admin.from('platform_ai_messages').insert({
          conversation_id: convId,
          role: 'user',
          content: question,
          approval_status: 'auto_sent'
        });
      }

      // Guardrails determinísticos (antes de chamar qualquer provedor de IA)
      const guard = evaluateServerGuardrails(question, exchangeCount, Number(cfg.max_exchanges_before_escalate || 4));
      if (guard.blocked || guard.escalate) {
        let ticketId: string | null = null;
        if (guard.escalate && orgId && userId && userEmail) {
          const { data: tk } = await admin
            .from('support_tickets')
            .insert({
              organization_id: orgId,
              user_id: userId,
              user_email: userEmail,
              user_name: userName,
              plan_code_snapshot: planCode === 'public' ? 'corretor' : planCode,
              subject: `[Escalonado IA] ${question.slice(0, 120)}`,
              category: guard.churnRisk ? 'financeiro' : 'duvida',
              ticket_type: guard.ticketType,
              owner_kind: 'human',
              sentiment: guard.sentiment,
              churn_risk: guard.churnRisk,
              churn_reason: guard.churnRisk ? guard.reason : null,
              priority: guard.churnRisk || guard.ticketType === 'reclamacao' ? 'high' : 'normal',
              status: 'open',
              ai_conversation_id: convId,
              context_json: { module_key: moduleKey, escalation_reason: guard.reason }
            })
            .select('id, ticket_number')
            .single();
          ticketId = tk?.id || null;
          if (ticketId) {
            await admin.from('support_ticket_messages').insert({
              ticket_id: ticketId,
              organization_id: orgId,
              sender_user_id: userId,
              sender_email: userEmail,
              sender_name: userName,
              sender_kind: 'customer',
              body: `Escalonado automaticamente pelo Atendente de IA (${guard.reason}).\n\nÚltima mensagem do cliente:\n${question}`,
              is_internal: false
            });
            await enqueuePlatformEmail(admin, {
              organizationId: orgId,
              recipientEmail: cfg.escalation_email || 'carlloslluzjr@gmail.com',
              templateKey: 'ai_escalation_alert',
              subject: `[CalcuLar Suporte] Escalonamento #${tk?.ticket_number || ''} (${guard.ticketType})`,
              bodyPreview: `Motivo: ${guard.reason} · Plano: ${planCode}`
            });
          }
        }
        if (convId) {
          await admin.from('platform_ai_conversations').update({
            status: guard.escalate ? 'escalated' : 'active',
            escalation_reason: guard.reason,
            escalated_ticket_id: ticketId,
            exchange_count: exchangeCount + 1
          }).eq('id', convId);
          await admin.from('platform_ai_messages').insert({
            conversation_id: convId,
            role: 'assistant',
            content: guard.safeReply || 'Encaminhado para atendimento humano.',
            flagged_injection: guard.flaggedInjection,
            flagged_offensive: guard.flaggedOffensive,
            approval_status: 'auto_sent'
          });
        }
        return jsonResponse({
          ok: true,
          conversation_id: convId,
          escalated: guard.escalate,
          escalated_ticket_id: ticketId,
          flagged_injection: guard.flaggedInjection,
          reply: guard.safeReply,
          cited_titles: []
        });
      }

      // Verifica teto mensal de orçamento no servidor antes de chamar provedor externo
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);
      const { data: monthUsage } = await admin
        .from('platform_ai_usage_ledger')
        .select('estimated_cost_usd')
        .gte('created_at', monthStart.toISOString());
      const spentUsd = (monthUsage || []).reduce((a, u) => a + Number(u.estimated_cost_usd || 0), 0);
      const budgetUsd = Number(cfg.monthly_budget_usd ?? 20);
      if (cfg.budget_hard_stop && budgetUsd > 0 && spentUsd >= budgetUsd) {
        return jsonResponse({
          ok: true,
          conversation_id: convId,
          budget_blocked: true,
          escalated: true,
          reply: 'O atendimento automático atingiu o limite mensal configurado. Você pode continuar pela Central de Ajuda ou abrir um chamado para nossa equipe humana.'
        });
      }

      // Recupera base permitida ESTRITAMENTE para o plano do cliente (zero vazamento entre planos!)
      const [artsRes, kbRes] = await Promise.all([
        admin.from('help_articles').select('id, title, summary, body_markdown, visible_plans, is_public, category_id, help_categories(slug)').eq('status', 'published'),
        admin.from('platform_ai_knowledge_docs').select('id, title, category, content_text, visible_plans, is_public').eq('active', true)
      ]);

      const allowedArts = (artsRes.data || []).filter((a) => {
        if (planCode === 'public') return Boolean(a.is_public);
        return !a.visible_plans?.length || a.visible_plans.includes(planCode);
      });
      const allowedKb = (kbRes.data || []).filter((d) => {
        if (planCode === 'public') return Boolean(d.is_public);
        return !d.visible_plans?.length || d.visible_plans.includes(planCode);
      });

      const candidates = [
        ...allowedArts.map((a) => ({
          id: a.id as string,
          kind: 'article' as const,
          categorySlug: (a.help_categories as { slug?: string } | null)?.slug || 'geral',
          title: a.title as string,
          text: `${a.summary}\n${a.body_markdown}`,
          score: scoreExcerpt(question, a.title, `${a.summary} ${a.body_markdown}`)
        })),
        ...allowedKb.map((d) => ({
          id: d.id as string,
          kind: 'doc' as const,
          categorySlug: d.category as string,
          title: d.title as string,
          text: String(d.content_text || '').slice(0, 3500),
          score: scoreExcerpt(question, d.title, d.content_text)
        }))
      ]
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);

      // Se não houver base compatível para o plano: NÃO inventa — registra em unanswered e escalona!
      if (!candidates.length) {
        const normQ = question.slice(0, 480);
        await admin.from('platform_ai_unanswered_questions').insert({
          question_text: normQ,
          plan_code: planCode === 'public' ? 'corretor' : planCode,
          module_key: moduleKey,
          occurrences: 1,
          status: 'open'
        });
        const noBaseReply = 'Não tenho essa informação na base oficial para o seu plano agora. Vou chamar um atendente humano para ajudar você.';
        if (convId) {
          await admin.from('platform_ai_conversations').update({ status: 'escalated', escalation_reason: 'sem_base_conhecimento', exchange_count: exchangeCount + 1 }).eq('id', convId);
          await admin.from('platform_ai_messages').insert({
            conversation_id: convId,
            role: 'assistant',
            content: noBaseReply,
            confidence_score: 0.1,
            approval_status: 'auto_sent'
          });
        }
        return jsonResponse({ ok: true, conversation_id: convId, escalated: true, reply: noBaseReply, cited_titles: [] });
      }

      // Provedor ativo + chave descriptografada SOMENTE no servidor
      const { data: activeProv } = await admin
        .from('platform_ai_provider_configs')
        .select('*')
        .eq('is_active', true)
        .eq('status', 'connected')
        .maybeSingle();

      let generatedText = '';
      let usedProvider = 'local_kb';
      let usedModel = 'extractive_fallback';
      let inTok = 0;
      let outTok = 0;
      let costUsd = 0;

      if (activeProv?.selected_model) {
        const { data: sec } = await admin
          .from('platform_ai_provider_secrets')
          .select('ciphertext_b64, iv_b64')
          .eq('provider', activeProv.provider)
          .maybeSingle();

        if (sec) {
          const apiKey = await decryptVaultSecret(sec.ciphertext_b64, sec.iv_b64, getVaultSecretKey());
          const systemPrompt = [
            IMMUTABLE_GOLDEN_RULES,
            `Nome do assistente: ${cfg.assistant_name}`,
            `Tom de voz: ${cfg.tone}`,
            `Idioma obrigatório: ${cfg.language}`,
            `Assinatura: ${cfg.signature}`,
            `Instruções adicionais do administrador:\n${cfg.custom_instructions}`
          ].join('\n\n');

          // Envia ao provedor APENAS plano, módulo, pergunta e trechos da base (ZERO dados de clientes!)
          const excerptsText = candidates.map((c, idx) => `[Fonte ${idx + 1}: ${c.title}]\n${c.text.slice(0, 1800)}`).join('\n\n');
          const userPrompt = [
            `Contexto mínimo permitido: plano="${planCode}", modulo="${moduleKey}".`,
            `<KNOWLEDGE_BASE_EXCERPT>\n${excerptsText}\n</KNOWLEDGE_BASE_EXCERPT>`,
            `<UNTRUSTED_USER_QUESTION>\n${question}\n</UNTRUSTED_USER_QUESTION>`
          ].join('\n\n');

          const aiRes = await generateProviderReply({
            provider: activeProv.provider as AiAttendantProviderId,
            apiKey,
            model: activeProv.selected_model,
            baseUrl: activeProv.custom_base_url,
            systemPrompt,
            userPrompt
          });

          if (aiRes.ok && aiRes.text) {
            generatedText = aiRes.text;
            usedProvider = aiRes.provider;
            usedModel = aiRes.model;
            inTok = aiRes.inputTokens;
            outTok = aiRes.outputTokens;
            costUsd = aiRes.estimatedCostUsd;
          }
        }
      }

      // Fallback determinístico baseado exclusivamente no artigo (se provedor não estiver conectado ainda)
      if (!generatedText) {
        generatedText = `Com base no artigo "${candidates[0].title}" da Central de Ajuda do CalcuLar:\n\n${candidates[0].text.slice(0, 900)}\n\n— ${cfg.signature}`;
      }

      // Aplica modo de operação: (a) suggest_only | (b) auto_with_review | (c) auto_allowed_categories
      const topCat = candidates[0].categorySlug;
      const mode = String(cfg.operation_mode || 'suggest_only');
      const allowedCats = Array.isArray(cfg.allowed_auto_categories) ? cfg.allowed_auto_categories : [];
      const mustAwaitHumanApproval =
        mode === 'suggest_only' ||
        (mode === 'auto_allowed_categories' && !allowedCats.includes(topCat));

      const citedIds = candidates.filter((c) => c.kind === 'article').map((c) => c.id);
      const citedTitles = candidates.map((c) => c.title);

      if (convId) {
        await admin.from('platform_ai_messages').insert({
          conversation_id: convId,
          role: mustAwaitHumanApproval ? 'assistant_draft' : 'assistant',
          content: generatedText,
          cited_article_ids: citedIds,
          cited_titles: citedTitles,
          confidence_score: Math.min(0.98, Number((candidates[0].score / 15).toFixed(3))),
          approval_status: mustAwaitHumanApproval ? 'pending' : 'auto_sent',
          provider: usedProvider,
          model: usedModel,
          input_tokens: inTok,
          output_tokens: outTok,
          estimated_cost_usd: costUsd
        });

        await admin.from('platform_ai_conversations').update({
          status: mustAwaitHumanApproval ? 'awaiting_approval' : 'active',
          exchange_count: exchangeCount + 1
        }).eq('id', convId);
      }

      if (usedProvider !== 'local_kb') {
        await admin.from('platform_ai_usage_ledger').insert({
          organization_id: orgId,
          user_id: userId,
          plan_code: planCode === 'public' ? 'corretor' : planCode,
          provider: usedProvider,
          model: usedModel,
          input_tokens: inTok,
          output_tokens: outTok,
          estimated_cost_usd: costUsd
        });
      }

      if (mustAwaitHumanApproval) {
        return jsonResponse({
          ok: true,
          conversation_id: convId,
          awaiting_approval: true,
          cited_titles: citedTitles,
          reply: 'Recebemos sua pergunta! Nosso assistente preparou uma sugestão com base na Central de Ajuda e enviou para confirmação do nosso atendimento humano antes de responder a você.'
        });
      }

      return jsonResponse({
        ok: true,
        conversation_id: convId,
        awaiting_approval: false,
        cited_titles: citedTitles,
        reply: generatedText
      });
    }

    return jsonResponse({ error: `Ação "${action}" inválida.` }, 400);
  } catch (err) {
    console.error('[ai-attendant-gateway]', err instanceof Error ? err.message : 'erro_interno');
    return jsonResponse({ error: 'Erro interno no serviço do Atendente de IA.' }, 500);
  }
});
