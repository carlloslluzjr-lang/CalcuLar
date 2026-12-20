// Edge Function: help-center-api
// Central de Dúvidas sobre o sistema:
// - Busca filtrada por plano do usuário + ajuda contextual (? por tela);
// - Assistente de dúvidas:
//   * Padrão (local_search): busca determinística exclusiva nos artigos da base,
//     custo zero, zero envio de texto a terceiros, cita fontes e oferece abrir
//     chamado preenchido quando não encontrar;
//   * Opcional (external_ai, desligado por padrão): somente se habilitado pelo
//     super_admin com consentimento e chave no servidor, enviando APENAS a
//     pergunta e trechos públicos dos artigos (NUNCA dados da empresa/clientes);
// - Editor completo (staff: super_admin + support_agent com 2FA aal2),
//   versionamento automático e métricas (mais lidos, buscas sem resultado, útil?).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  corsHeaders,
  jsonResponse,
  requirePlatformStaff,
  writeAuditLog
} from '../_shared/platform-auth.ts';

function normalizeText(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreArticle(query: string, article: { title: string; summary: string; body_markdown: string; faq_json?: Array<{ q?: string; a?: string }> }): number {
  const qNorm = normalizeText(query);
  if (!qNorm) return 0;
  const tokens = qNorm.split(' ').filter((w) => w.length >= 3);
  if (!tokens.length) return 0;

  const title = normalizeText(article.title);
  const summary = normalizeText(article.summary);
  const body = normalizeText(article.body_markdown);
  const faq = normalizeText((article.faq_json || []).map((x) => `${x.q || ''} ${x.a || ''}`).join(' '));

  let score = 0;
  if (title.includes(qNorm)) score += 12;
  if (summary.includes(qNorm)) score += 6;
  for (const tok of tokens) {
    if (title.includes(tok)) score += 4;
    if (summary.includes(tok)) score += 2.5;
    if (faq.includes(tok)) score += 2;
    if (body.includes(tok)) score += 1;
  }
  return score;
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
    const action = String(body.action || 'search').trim();

    // =========================================================================
    // AÇÕES ADMINISTRATIVAS (super_admin + support_agent com 2FA aal2)
    // =========================================================================
    if (action.startsWith('staff_')) {
      const staffAuth = await requirePlatformStaff(req, { allowSupportAgent: true, requireAal2: true });
      if (!staffAuth.ok) return staffAuth.response;
      const { user, ip, userAgent } = staffAuth.ctx;

      if (action === 'staff_list_all') {
        const [catsRes, artsRes, searchesRes, settingsRes, unansRes] = await Promise.all([
          admin.from('help_categories').select('*').order('display_order', { ascending: true }),
          admin.from('help_articles').select('*').order('updated_at', { ascending: false }),
          admin.from('help_search_logs').select('*').order('created_at', { ascending: false }).limit(200),
          admin.from('platform_settings').select('help_assistant_mode, help_assistant_ai_provider, help_assistant_monthly_limit, help_assistant_consent_text').eq('id', 1).maybeSingle(),
          admin.from('platform_ai_unanswered_questions').select('*').eq('status', 'open').order('occurrences', { ascending: false }).limit(30)
        ]);

        const arts = artsRes.data || [];
        const searches = searchesRes.data || [];
        const zeroResultMap = new Map<string, number>();
        for (const s of searches) {
          if (s.results_count === 0) {
            const k = s.query_text.toLowerCase();
            zeroResultMap.set(k, (zeroResultMap.get(k) || 0) + 1);
          }
        }
        const zeroResultTop = [...zeroResultMap.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 20)
          .map(([query, count]) => ({ query, count }));

        const topArticles = [...arts].sort((a, b) => (b.views_count || 0) - (a.views_count || 0)).slice(0, 10);
        return jsonResponse({
          ok: true,
          categories: catsRes.data || [],
          articles: arts,
          unanswered_ai_questions: unansRes.data || [],
          assistant_settings: settingsRes.data || { help_assistant_mode: 'local_search' },
          metrics: {
            total_articles: arts.length,
            published_articles: arts.filter((a) => a.status === 'published').length,
            top_articles: topArticles,
            zero_result_searches: zeroResultTop,
            total_helpful_yes: arts.reduce((acc, a) => acc + Number(a.helpful_yes || 0), 0),
            total_helpful_no: arts.reduce((acc, a) => acc + Number(a.helpful_no || 0), 0)
          }
        });
      }

      if (action === 'staff_list_versions') {
        const articleId = String(body.article_id || '').trim();
        if (!articleId) return jsonResponse({ error: 'article_id obrigatório.' }, 400);
        const { data: versions } = await admin
          .from('help_article_versions')
          .select('*')
          .eq('article_id', articleId)
          .order('version', { ascending: false })
          .limit(30);
        return jsonResponse({ ok: true, versions: versions || [] });
      }

      if (action === 'staff_restore_version') {
        const articleId = String(body.article_id || '').trim();
        const targetVer = Number(body.version || 0);
        const { data: verRow } = await admin
          .from('help_article_versions')
          .select('*')
          .eq('article_id', articleId)
          .eq('version', targetVer)
          .maybeSingle();
        if (!verRow) return jsonResponse({ error: 'Versão não encontrada.' }, 404);
        const { data: cur } = await admin.from('help_articles').select('*').eq('id', articleId).single();
        const nextVer = Number(cur.version || 1) + 1;
        await admin.from('help_article_versions').insert({
          article_id: articleId,
          version: cur.version,
          title: cur.title,
          summary: cur.summary,
          body_markdown: cur.body_markdown,
          edited_by: user.id,
          change_note: `Snapshot antes de restaurar v${targetVer}`
        }).catch(() => {});
        const { data: restored } = await admin.from('help_articles').update({
          title: verRow.title,
          summary: verRow.summary,
          body_markdown: verRow.body_markdown,
          version: nextVer,
          updated_by: user.id
        }).eq('id', articleId).select().single();
        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'help_article_restored',
          entityType: 'help_articles', entityId: articleId, reason: `Restaurada versão v${targetVer}.`, ip, userAgent
        });
        return jsonResponse({ ok: true, article: restored });
      }

      if (action === 'staff_save_article') {
        const id = body.id ? String(body.id) : null;
        const title = String(body.title || '').trim();
        const summary = String(body.summary || '').trim();
        const bodyMd = String(body.body_markdown || '').trim();
        const categoryId = String(body.category_id || '').trim();
        const slug = String(body.slug || normalizeText(title).replace(/\s+/g, '-')).slice(0, 90);
        const visiblePlans = Array.isArray(body.visible_plans) && body.visible_plans.length
          ? body.visible_plans
          : ['corretor', 'empresas', 'master'];
        const contextViews = Array.isArray(body.context_views) ? body.context_views : [];
        const status = ['draft', 'published', 'archived'].includes(body.status) ? body.status : 'published';
        const videoUrl = body.video_url ? String(body.video_url).trim() : null;

        if (title.length < 3 || !summary || !bodyMd || !categoryId) {
          return jsonResponse({ error: 'Título, resumo, conteúdo e categoria são obrigatórios.' }, 400);
        }

        if (id) {
          const { data: cur } = await admin.from('help_articles').select('*').eq('id', id).single();
          if (!cur) return jsonResponse({ error: 'Artigo não encontrado.' }, 404);
          const nextVer = Number(cur.version || 1) + 1;

          // Salva snapshot da versão anterior
          await admin.from('help_article_versions').insert({
            article_id: cur.id,
            version: cur.version,
            title: cur.title,
            summary: cur.summary,
            body_markdown: cur.body_markdown,
            edited_by: user.id,
            change_note: String(body.change_note || 'Atualização na Central de Dúvidas')
          });

          const { data: updated, error: uErr } = await admin.from('help_articles').update({
            category_id: categoryId,
            title,
            summary,
            body_markdown: bodyMd,
            video_url: videoUrl || null,
            context_views: contextViews,
            visible_plans: visiblePlans,
            is_public: body.is_public !== false,
            status,
            version: nextVer,
            updated_by: user.id,
            published_at: status === 'published' ? (cur.published_at || new Date().toISOString()) : cur.published_at
          }).eq('id', id).select().single();

          if (uErr) return jsonResponse({ error: uErr.message }, 400);

          await writeAuditLog(admin, {
            adminUserId: user.id, adminEmail: user.email, action: 'help_article_updated',
            entityType: 'help_articles', entityId: id, reason: String(body.change_note || 'Edição de artigo'),
            metadata: { title, version: nextVer, status }, ip, userAgent
          });
          return jsonResponse({ ok: true, article: updated });
        } else {
          const { data: created, error: cErr } = await admin.from('help_articles').insert({
            category_id: categoryId,
            slug,
            title,
            summary,
            body_markdown: bodyMd,
            video_url: videoUrl || null,
            context_views: contextViews,
            visible_plans: visiblePlans,
            is_public: body.is_public !== false,
            status,
            created_by: user.id,
            updated_by: user.id
          }).select().single();

          if (cErr) return jsonResponse({ error: cErr.message }, 400);

          await writeAuditLog(admin, {
            adminUserId: user.id, adminEmail: user.email, action: 'help_article_created',
            entityType: 'help_articles', entityId: created.id, reason: 'Novo artigo criado',
            metadata: { title, slug, status }, ip, userAgent
          });
          return jsonResponse({ ok: true, article: created });
        }
      }

      return jsonResponse({ error: `Ação "${action}" desconhecida.` }, 400);
    }

    // =========================================================================
    // AÇÕES DO CLIENTE / PÚBLICO (FILTRADAS POR PLANO QUANDO AUTENTICADO)
    // =========================================================================
    const authHeader = req.headers.get('Authorization') || '';
    let userId: string | null = null;
    let orgId: string | null = body.organization_id ? String(body.organization_id) : null;
    let planCode: string | null = null;

    if (authHeader.startsWith('Bearer ')) {
      const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
      const { data: uData } = await userClient.auth.getUser();
      if (uData?.user) {
        userId = uData.user.id;
        if (orgId) {
          const { data: sub } = await admin
            .from('organization_subscriptions')
            .select('plan_code')
            .eq('organization_id', orgId)
            .maybeSingle();
          planCode = sub?.plan_code || 'empresas';
        }
      }
    }

    const loadAllowedArticles = async () => {
      let q = admin.from('help_articles').select('*, help_categories(name, slug, module_key)').eq('status', 'published');
      if (!userId) q = q.eq('is_public', true);
      const { data } = await q.order('views_count', { ascending: false });
      const all = data || [];
      if (!planCode) return all;
      return all.filter((a) => !Array.isArray(a.visible_plans) || a.visible_plans.includes(planCode));
    };

    if (action === 'search') {
      const queryText = String(body.query || '').trim();
      const viewFilter = body.context_view ? String(body.context_view) : null;
      const articles = await loadAllowedArticles();
      let results = articles;

      if (viewFilter) {
        results = articles.filter((a) => Array.isArray(a.context_views) && a.context_views.includes(viewFilter));
      } else if (queryText) {
        results = articles
          .map((a) => ({ a, score: scoreArticle(queryText, a) }))
          .filter((x) => x.score > 0)
          .sort((x, y) => y.score - x.score)
          .map((x) => x.a);

        if (userId) {
          await admin.from('help_search_logs').insert({
            query_text: queryText.slice(0, 200),
            results_count: results.length,
            plan_code: planCode,
            organization_id: orgId,
            user_id: userId
          });
        }
      }

      return jsonResponse({ ok: true, plan_code: planCode, articles: results });
    }

    if (action === 'feedback') {
      const articleId = String(body.article_id || '').trim();
      const helpful = Boolean(body.helpful);
      if (!articleId) return jsonResponse({ error: 'article_id obrigatório.' }, 400);
      await admin.from('help_article_feedback').insert({
        article_id: articleId,
        organization_id: orgId,
        user_id: userId,
        helpful,
        comment: body.comment ? String(body.comment).slice(0, 500) : null
      });
      const { data: art } = await admin.from('help_articles').select('helpful_yes, helpful_no').eq('id', articleId).maybeSingle();
      if (art) {
        await admin.from('help_articles').update({
          helpful_yes: Number(art.helpful_yes || 0) + (helpful ? 1 : 0),
          helpful_no: Number(art.helpful_no || 0) + (helpful ? 0 : 1)
        }).eq('id', articleId);
      }
      return jsonResponse({ ok: true });
    }

    if (action === 'ask_assistant') {
      const question = String(body.question || '').trim();
      if (question.length < 3) return jsonResponse({ error: 'Escreva sua dúvida (mínimo 3 caracteres).' }, 400);

      const { data: settings } = await admin.from('platform_settings').select('*').eq('id', 1).maybeSingle();
      const mode = settings?.help_assistant_mode || 'local_search';
      if (mode === 'disabled') {
        return jsonResponse({ ok: false, error: 'O assistente automático está desativado. Use a busca na Central de Dúvidas ou abra um chamado.' }, 400);
      }

      const articles = await loadAllowedArticles();
      const ranked = articles
        .map((a) => ({ article: a, score: scoreArticle(question, a) }))
        .filter((x) => x.score >= 2.5)
        .sort((x, y) => y.score - x.score)
        .slice(0, 3);

      if (userId) {
        await admin.from('help_search_logs').insert({
          query_text: question.slice(0, 200),
          results_count: ranked.length,
          plan_code: planCode,
          organization_id: orgId,
          user_id: userId
        });
      }

      if (!ranked.length) {
        return jsonResponse({
          ok: true,
          mode,
          found: false,
          answer: 'Não encontrei uma resposta exata na Central de Dúvidas do CalcuLar para essa pergunta. Posso abrir um chamado de suporte com sua dúvida já preenchida para nossa equipe ajudar!',
          citations: [],
          suggest_ticket: true
        });
      }

      const citations = ranked.map((r) => ({ id: r.article.id, slug: r.article.slug, title: r.article.title }));

      // Modo opcional IA externa (somente se ativado explicitamente pelo super admin + consentimento + chave no servidor)
      if (mode === 'external_ai' && body.consent_accepted === true) {
        const provider = settings?.help_assistant_ai_provider;
        const openaiKey = Deno.env.get('HELP_OPENAI_API_KEY') || '';
        // Envia APENAS a pergunta do usuário e trechos públicos dos artigos — NUNCA dados da empresa ou clientes
        const excerpts = ranked.map((r) => `### ${r.article.title}\n${r.article.summary}\n${r.article.body_markdown}`).join('\n\n---\n\n');
        if (provider === 'openai' && openaiKey) {
          try {
            const aiRes = await fetch('https://api.openai.com/v1/chat/completions', {
              method: 'POST',
              headers: { Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: 'gpt-4o-mini',
                temperature: 0.1,
                max_tokens: 350,
                messages: [
                  { role: 'system', content: 'Você é o assistente da Central de Dúvidas do CalcuLar. Responda em português usando EXCLUSIVAMENTE os trechos dos artigos fornecidos. Cite o título do artigo. Nunca invente funcionalidades, preços ou condições. Se não estiver nos artigos, diga que não encontrou e sugira abrir um chamado.' },
                  { role: 'user', content: `Artigos permitidos:\n${excerpts}\n\nPergunta: ${question}` }
                ]
              })
            });
            const aiData = await aiRes.json();
            const txt = aiData?.choices?.[0]?.message?.content;
            if (aiRes.ok && txt) {
              return jsonResponse({ ok: true, mode: 'external_ai', found: true, answer: txt, citations, suggest_ticket: false });
            }
          } catch {
            // Fallback seguro para busca local
          }
        }
      }

      // Modo padrão: resposta determinística baseada exclusivamente nos artigos reais da base (sem IA externa)
      const best = ranked[0].article;
      const answer = `Com base no artigo **"${best.title}"**:\n\n${best.summary}\n\n${best.body_markdown}`;
      return jsonResponse({
        ok: true,
        mode: 'local_search',
        found: true,
        answer,
        citations,
        suggest_ticket: false
      });
    }

    return jsonResponse({ error: `Ação "${action}" desconhecida.` }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Erro na Central de Dúvidas.' }, 500);
  }
});
