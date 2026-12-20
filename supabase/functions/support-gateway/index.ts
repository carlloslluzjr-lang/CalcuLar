// Edge Function: support-gateway
// Atende tanto clientes (abrir chamado, anexos com validação MIME/tamanho e
// URLs assinadas curtas, histórico, avaliação e chat ao vivo dentro do horário)
// quanto equipe Master (super_admin + support_agent com 2FA aal2: caixa de
// chamados, SLA, notas internas, respostas rápidas, atribuição, chat e métricas).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  corsHeaders,
  jsonResponse,
  requirePlatformStaff,
  sanitizeForLog,
  writeAuditLog,
  enqueuePlatformEmail
} from '../_shared/platform-auth.ts';

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

function isWithinSupportHours(hoursCfg: Record<string, unknown> | null | undefined): { online: boolean; scheduleLabel: string } {
  const days = Array.isArray(hoursCfg?.days) ? hoursCfg!.days.map(Number) : [1, 2, 3, 4, 5];
  const start = String(hoursCfg?.start || '08:00');
  const end = String(hoursCfg?.end || '18:00');
  const tz = String(hoursCfg?.tz || 'America/Sao_Paulo');

  try {
    const now = new Date();
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const dow = dayMap[parts.weekday] ?? 1;
    const curMin = Number(parts.hour || 0) * 60 + Number(parts.minute || 0);
    const [sh, sm] = start.split(':').map(Number);
    const [eh, em] = end.split(':').map(Number);
    const online = days.includes(dow) && curMin >= (sh * 60 + sm) && curMin < (eh * 60 + em);
    return { online, scheduleLabel: `Seg–Sex, ${start} às ${end} (Horário de Brasília)` };
  } catch {
    return { online: true, scheduleLabel: `Seg–Sex, ${start} às ${end} (Horário de Brasília)` };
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
    // AÇÕES DA EQUIPE DE SUPORTE (super_admin + support_agent com 2FA aal2)
    // =========================================================================
    if (action.startsWith('staff_')) {
      const staffAuth = await requirePlatformStaff(req, { allowSupportAgent: true, requireAal2: true });
      if (!staffAuth.ok) return staffAuth.response;
      const { user, ip, userAgent } = staffAuth.ctx;

      if (action === 'staff_list_tickets') {
        let q = admin
          .from('support_tickets')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(200);
        if (body.status) q = q.eq('status', String(body.status));
        if (body.plan_code) q = q.eq('plan_code_snapshot', String(body.plan_code));
        if (body.priority) q = q.eq('priority', String(body.priority));
        if (body.ticket_type) q = q.eq('ticket_type', String(body.ticket_type));
        if (body.owner_kind) q = q.eq('owner_kind', String(body.owner_kind));
        if (body.organization_id) q = q.eq('organization_id', String(body.organization_id));

        const [ticketsRes, orgsRes, cannedRes, ratingsRes, settingsRes, chatsRes] = await Promise.all([
          q,
          admin.from('organizations').select('id, name'),
          admin.from('support_canned_responses').select('*').eq('active', true).order('title'),
          admin.from('support_ticket_ratings').select('ticket_id, score, comment'),
          admin.from('platform_settings').select('support_hours_json, support_sla_first_response_hours, support_sla_resolution_hours, support_retention_days').eq('id', 1).maybeSingle(),
          admin.from('support_chat_sessions').select('*').order('last_message_at', { ascending: false }).limit(50)
        ]);

        const orgMap = new Map((orgsRes.data || []).map((o) => [o.id, o.name]));
        const ratingMap = new Map((ratingsRes.data || []).map((r) => [r.ticket_id, r]));
        const nowMs = Date.now();

        const tickets = (ticketsRes.data || []).map((t) => {
          const slaFirstBreached = !t.first_responded_at && t.status !== 'resolved' && t.status !== 'closed' && new Date(t.sla_first_response_due_at).getTime() < nowMs;
          const slaResBreached = !t.resolved_at && t.status !== 'resolved' && t.status !== 'closed' && new Date(t.sla_resolution_due_at).getTime() < nowMs;
          return {
            ...t,
            organization_name: orgMap.get(t.organization_id) || '—',
            rating: ratingMap.get(t.id) || null,
            sla_breached: slaFirstBreached || slaResBreached
          };
        });

        // Indicadores de suporte, reclamações, IA e risco de cancelamento
        const byPlan: Record<string, number> = { corretor: 0, empresas: 0, master: 0 };
        const byType: Record<string, number> = { chamado: 0, reclamacao: 0, duvida: 0, sugestao: 0 };
        const byCategory: Record<string, number> = {};
        const churnReasons: Record<string, number> = {};
        let firstRespSumMin = 0, firstRespCnt = 0, resSumHrs = 0, resCnt = 0;
        let resolvedByAiCnt = 0, resolvedTotalCnt = 0, churnRiskCnt = 0;
        for (const t of tickets) {
          byPlan[t.plan_code_snapshot] = (byPlan[t.plan_code_snapshot] || 0) + 1;
          const tp = String(t.ticket_type || 'chamado');
          byType[tp] = (byType[tp] || 0) + 1;
          byCategory[t.category] = (byCategory[t.category] || 0) + 1;
          if (t.churn_risk || t.sentiment === 'churn_risk' || t.sentiment === 'dissatisfied') churnRiskCnt++;
          if (t.churn_reason) churnReasons[t.churn_reason] = (churnReasons[t.churn_reason] || 0) + 1;
          if (t.status === 'resolved' || t.status === 'closed') {
            resolvedTotalCnt++;
            if (t.resolved_by_ai) resolvedByAiCnt++;
          }
          if (t.first_responded_at) {
            firstRespSumMin += Math.max(0, (new Date(t.first_responded_at).getTime() - new Date(t.created_at).getTime()) / 60000);
            firstRespCnt++;
          }
          if (t.resolved_at) {
            resSumHrs += Math.max(0, (new Date(t.resolved_at).getTime() - new Date(t.created_at).getTime()) / 3600000);
            resCnt++;
          }
        }

        const scores = (ratingsRes.data || []).map((r) => Number(r.score || 0)).filter(Boolean);
        const avgCsat = scores.length ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)) : null;

        return jsonResponse({
          ok: true,
          hours_status: isWithinSupportHours(settingsRes.data?.support_hours_json),
          settings: settingsRes.data || {},
          tickets,
          canned_responses: cannedRes.data || [],
          chat_sessions: (chatsRes.data || []).map((c) => ({ ...c, organization_name: orgMap.get(c.organization_id) || '—' })),
          metrics: {
            total: tickets.length,
            open: tickets.filter((t) => ['open', 'in_progress', 'waiting_customer'].includes(t.status)).length,
            complaints_count: byType.reclamacao || 0,
            churn_risk_count: churnRiskCnt,
            ai_resolution_rate_pct: resolvedTotalCnt ? Math.round((resolvedByAiCnt / resolvedTotalCnt) * 100) : 0,
            sla_breached: tickets.filter((t) => t.sla_breached).length,
            avg_first_response_min: firstRespCnt ? Math.round(firstRespSumMin / firstRespCnt) : null,
            avg_resolution_hours: resCnt ? Number((resSumHrs / resCnt).toFixed(1)) : null,
            avg_csat: avgCsat,
            by_plan: byPlan,
            by_type: byType,
            by_category: byCategory,
            churn_reasons: churnReasons
          }
        });
      }

      if (action === 'staff_get_ticket') {
        const ticketId = String(body.ticket_id || '').trim();
        const [tRes, mRes, aRes] = await Promise.all([
          admin.from('support_tickets').select('*').eq('id', ticketId).single(),
          admin.from('support_ticket_messages').select('*').eq('ticket_id', ticketId).order('created_at', { ascending: true }),
          admin.from('support_ticket_attachments').select('*').eq('ticket_id', ticketId).order('created_at', { ascending: true })
        ]);
        if (tRes.error) return jsonResponse({ error: 'Chamado não encontrado.' }, 404);
        return jsonResponse({ ok: true, ticket: tRes.data, messages: mRes.data || [], attachments: aRes.data || [] });
      }

      if (action === 'staff_reply_ticket') {
        const ticketId = String(body.ticket_id || '').trim();
        const msgBody = String(body.body || '').trim();
        const isInternal = Boolean(body.is_internal);
        if (!ticketId || !msgBody) return jsonResponse({ error: 'ticket_id e mensagem obrigatórios.' }, 400);

        const { data: ticket } = await admin.from('support_tickets').select('*').eq('id', ticketId).single();
        if (!ticket) return jsonResponse({ error: 'Chamado não encontrado.' }, 404);

        const { data: msg } = await admin.from('support_ticket_messages').insert({
          ticket_id: ticketId,
          organization_id: ticket.organization_id,
          sender_user_id: user.id,
          sender_email: user.email,
          sender_name: 'Suporte CalcuLar',
          sender_kind: 'staff',
          body: msgBody.slice(0, 8000),
          is_internal: isInternal
        }).select().single();

        const nowIso = new Date().toISOString();
        if (!isInternal) {
          const tPatch: Record<string, unknown> = {
            status: body.next_status || 'waiting_customer',
            assigned_to: ticket.assigned_to || user.id,
            assigned_email: ticket.assigned_email || user.email
          };
          if (!ticket.first_responded_at) tPatch.first_responded_at = nowIso;
          await admin.from('support_tickets').update(tPatch).eq('id', ticketId);

          await enqueuePlatformEmail(admin, {
            organizationId: ticket.organization_id,
            recipientEmail: ticket.user_email,
            templateKey: 'support_ticket_reply',
            subject: `[Chamado #${ticket.ticket_number}] Nova resposta do Suporte CalcuLar`,
            bodyPreview: msgBody.slice(0, 300)
          });
        }

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email,
          action: isInternal ? 'support_internal_note' : 'support_reply_ticket',
          entityType: 'support_tickets', entityId: ticketId,
          targetOrganizationId: ticket.organization_id, ip, userAgent
        });
        return jsonResponse({ ok: true, message: msg });
      }

      if (action === 'staff_update_ticket') {
        const ticketId = String(body.ticket_id || '').trim();
        const { data: ticket } = await admin.from('support_tickets').select('*').eq('id', ticketId).single();
        if (!ticket) return jsonResponse({ error: 'Chamado não encontrado.' }, 404);

        const nowIso = new Date().toISOString();
        const patch: Record<string, unknown> = {};
        if (['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'].includes(body.status)) {
          patch.status = body.status;
          if (body.status === 'resolved' && !ticket.resolved_at) patch.resolved_at = nowIso;
          if (body.status === 'resolved' || body.status === 'closed') {
            patch.closed_at = nowIso;
            patch.retention_expires_at = new Date(Date.now() + 365 * 86400000).toISOString();
          }
        }
        if (['low', 'normal', 'high', 'urgent'].includes(body.priority)) patch.priority = body.priority;
        if (body.assign_self) {
          patch.assigned_to = user.id;
          patch.assigned_email = user.email;
        }

        const { data: updated } = await admin.from('support_tickets').update(patch).eq('id', ticketId).select().single();

        if (patch.status === 'resolved') {
          await enqueuePlatformEmail(admin, {
            organizationId: ticket.organization_id,
            recipientEmail: ticket.user_email,
            templateKey: 'support_ticket_resolved',
            subject: `[Chamado #${ticket.ticket_number}] Resolvido — avalie o atendimento`,
            bodyPreview: `Seu chamado "${ticket.subject}" foi marcado como resolvido. Acesse Suporte no CalcuLar para avaliar o atendimento.`
          });
        }

        await writeAuditLog(admin, {
          adminUserId: user.id, adminEmail: user.email, action: 'support_update_ticket',
          entityType: 'support_tickets', entityId: ticketId, targetOrganizationId: ticket.organization_id,
          metadata: patch, ip, userAgent
        });
        return jsonResponse({ ok: true, ticket: updated });
      }

      if (action === 'staff_chat_reply') {
        const sessionId = String(body.session_id || '').trim();
        const msgBody = String(body.body || '').trim();
        const { data: sess } = await admin.from('support_chat_sessions').select('*').eq('id', sessionId).single();
        if (!sess || !msgBody) return jsonResponse({ error: 'Sessão de chat e mensagem obrigatórias.' }, 400);

        const { data: msg } = await admin.from('support_chat_messages').insert({
          session_id: sessionId,
          organization_id: sess.organization_id,
          sender_user_id: user.id,
          sender_name: 'Suporte CalcuLar',
          sender_kind: 'staff',
          body: msgBody.slice(0, 4000)
        }).select().single();

        await admin.from('support_chat_sessions').update({
          assigned_to: user.id,
          last_message_at: new Date().toISOString()
        }).eq('id', sessionId);
        return jsonResponse({ ok: true, message: msg });
      }

      return jsonResponse({ error: `Ação de suporte "${action}" desconhecida.` }, 400);
    }

    // =========================================================================
    // AÇÕES DO CLIENTE (AUTENTICADO E ISOLADO À PRÓPRIA EMPRESA)
    // =========================================================================
    const authHeader = req.headers.get('Authorization') || '';
    const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData?.user) return jsonResponse({ error: 'Não autenticado.' }, 401);

    const orgId = String(body.organization_id || '').trim();
    if (!orgId) return jsonResponse({ error: 'organization_id obrigatório.' }, 400);

    const { data: member } = await admin
      .from('organization_members')
      .select('role')
      .eq('organization_id', orgId)
      .eq('user_id', userData.user.id)
      .maybeSingle();
    if (!member) return jsonResponse({ error: 'Acesso negado à empresa informada.' }, 403);

    const { data: settings } = await admin.from('platform_settings').select('*').eq('id', 1).maybeSingle();
    const hoursStatus = isWithinSupportHours(settings?.support_hours_json);

    if (action === 'get_chat_status') {
      return jsonResponse({
        ok: true,
        ...hoursStatus,
        sla_first_response_hours: settings?.support_sla_first_response_hours ?? 4,
        sla_resolution_hours: settings?.support_sla_resolution_hours ?? 24
      });
    }

    if (action === 'create_ticket') {
      const subject = String(body.subject || '').trim();
      const description = String(body.description || '').trim();
      const ticketType = ['chamado', 'reclamacao', 'duvida', 'sugestao'].includes(body.ticket_type) ? body.ticket_type : 'chamado';
      const category = ['duvida', 'bug', 'financeiro', 'acesso', 'integracao', 'sugestao', 'outro'].includes(body.category) ? body.category : 'duvida';
      const priority = ['low', 'normal', 'high', 'urgent'].includes(body.priority)
        ? body.priority
        : (ticketType === 'reclamacao' ? 'high' : 'normal');
      const lowerFull = `${subject} ${description}`.toLowerCase();
      const churnRisk = Boolean(body.churn_risk) || /(cancelar|cancelamento|desistir|insatisfeito|reembolso)/.test(lowerFull);
      const sentiment = churnRisk ? 'churn_risk' : (ticketType === 'reclamacao' ? 'dissatisfied' : 'neutral');
      if (subject.length < 3 || description.length < 5) {
        return jsonResponse({ error: 'Informe assunto (mín. 3 chars) e descrição (mín. 5 chars).' }, 400);
      }

      const [subRes, profRes] = await Promise.all([
        admin.from('organization_subscriptions').select('plan_code').eq('organization_id', orgId).maybeSingle(),
        admin.from('profiles').select('full_name').eq('user_id', userData.user.id).maybeSingle()
      ]);

      const firstHrs = Number(settings?.support_sla_first_response_hours ?? 4);
      const resHrs = Number(settings?.support_sla_resolution_hours ?? 24);
      const safeContext = sanitizeForLog({
        current_view: body.current_view || 'dashboard',
        browser: req.headers.get('user-agent')?.slice(0, 180) || 'desconhecido',
        app_version: body.app_version || 'web'
      });

      const { data: ticket, error: tErr } = await admin.from('support_tickets').insert({
        organization_id: orgId,
        user_id: userData.user.id,
        user_email: userData.user.email || '',
        user_name: profRes.data?.full_name || userData.user.email?.split('@')[0] || 'Usuário',
        user_role_snapshot: member.role,
        plan_code_snapshot: subRes.data?.plan_code || 'empresas',
        subject: subject.slice(0, 200),
        ticket_type: ticketType,
        owner_kind: 'human',
        sentiment,
        churn_risk: churnRisk,
        churn_reason: churnRisk ? (body.churn_reason ? String(body.churn_reason).slice(0, 280) : 'sinal_insatisfacao_ou_cancelamento') : null,
        category,
        priority,
        context_json: safeContext,
        sla_first_response_due_at: new Date(Date.now() + firstHrs * 3600000).toISOString(),
        sla_resolution_due_at: new Date(Date.now() + resHrs * 3600000).toISOString()
      }).select().single();

      if (tErr) return jsonResponse({ error: tErr.message }, 400);

      await admin.from('support_ticket_messages').insert({
        ticket_id: ticket.id,
        organization_id: orgId,
        sender_user_id: userData.user.id,
        sender_email: userData.user.email || '',
        sender_name: ticket.user_name,
        sender_kind: 'customer',
        body: description.slice(0, 8000),
        is_internal: false
      });

      if (userData.user.email) {
        await enqueuePlatformEmail(admin, {
          organizationId: orgId,
          recipientEmail: userData.user.email,
          templateKey: 'support_ticket_created',
          subject: `[Chamado #${ticket.ticket_number}] Recebemos sua solicitação`,
          bodyPreview: `Chamado "${ticket.subject}" aberto. Prazo estimado de 1ª resposta: ${firstHrs}h úteis.`
        });
      }

      return jsonResponse({ ok: true, ticket });
    }

    if (action === 'create_attachment_upload_url') {
      const ticketId = String(body.ticket_id || '').trim();
      const fileName = String(body.file_name || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      const mimeType = String(body.mime_type || '').toLowerCase();
      const sizeBytes = Number(body.size_bytes || 0);

      if (!ALLOWED_MIMES.has(mimeType)) {
        return jsonResponse({ error: 'Tipo de anexo não permitido. Envie apenas PNG, JPEG, WEBP ou PDF.' }, 400);
      }
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_ATTACHMENT_BYTES) {
        return jsonResponse({ error: 'Tamanho máximo do anexo é 10 MB.' }, 400);
      }

      const { data: tCheck } = await admin.from('support_tickets').select('id').eq('id', ticketId).eq('organization_id', orgId).maybeSingle();
      if (!tCheck) return jsonResponse({ error: 'Chamado não pertence à sua empresa.' }, 403);

      const storagePath = `${orgId}/${ticketId}/${Date.now()}_${fileName}`;
      const { data: signed, error: signErr } = await admin.storage.from('support-attachments').createSignedUploadUrl(storagePath);
      if (signErr) return jsonResponse({ error: signErr.message }, 400);

      const { data: att } = await admin.from('support_ticket_attachments').insert({
        ticket_id: ticketId,
        organization_id: orgId,
        uploaded_by: userData.user.id,
        storage_path: storagePath,
        file_name: fileName,
        mime_type: mimeType,
        size_bytes: sizeBytes
      }).select().single();

      return jsonResponse({ ok: true, attachment: att, upload_url: signed.signedUrl, token: signed.token });
    }

    if (action === 'get_attachment_signed_url') {
      const attId = String(body.attachment_id || '').trim();
      const { data: att } = await admin.from('support_ticket_attachments').select('*').eq('id', attId).eq('organization_id', orgId).maybeSingle();
      if (!att) return jsonResponse({ error: 'Anexo não encontrado.' }, 404);
      const { data: signed, error: sErr } = await admin.storage.from('support-attachments').createSignedUrl(att.storage_path, 300);
      if (sErr) return jsonResponse({ error: sErr.message }, 400);
      return jsonResponse({ ok: true, signed_url: signed.signedUrl, expires_in_seconds: 300 });
    }

    if (action === 'send_chat_message') {
      const msgBody = String(body.body || '').trim();
      if (!msgBody) return jsonResponse({ error: 'Mensagem vazia.' }, 400);

      const { data: sub } = await admin.from('organization_subscriptions').select('plan_code').eq('organization_id', orgId).maybeSingle();
      let sessionId = body.session_id ? String(body.session_id) : null;

      if (!sessionId) {
        const { data: created } = await admin.from('support_chat_sessions').insert({
          organization_id: orgId,
          user_id: userData.user.id,
          user_email: userData.user.email || '',
          user_name: userData.user.user_metadata?.full_name || userData.user.email?.split('@')[0] || 'Usuário',
          plan_code_snapshot: sub?.plan_code || 'empresas',
          status: hoursStatus.online ? 'open' : 'offline_message'
        }).select().single();
        sessionId = created.id;
      }

      const { data: msg } = await admin.from('support_chat_messages').insert({
        session_id: sessionId,
        organization_id: orgId,
        sender_user_id: userData.user.id,
        sender_name: userData.user.email?.split('@')[0] || 'Cliente',
        sender_kind: 'customer',
        body: msgBody.slice(0, 4000)
      }).select().single();

      await admin.from('support_chat_sessions').update({ last_message_at: new Date().toISOString() }).eq('id', sessionId);

      // Se fora do horário, grava recado automático informativo
      if (!hoursStatus.online) {
        await admin.from('support_chat_messages').insert({
          session_id: sessionId,
          organization_id: orgId,
          sender_name: 'Atendimento CalcuLar',
          sender_kind: 'system',
          body: `Estamos fora do horário de atendimento ao vivo (${hoursStatus.scheduleLabel}). Seu recado foi registrado e nossa equipe responderá no próximo horário útil.`
        });
      }

      return jsonResponse({ ok: true, session_id: sessionId, message: msg, online: hoursStatus.online });
    }

    return jsonResponse({ error: `Ação "${action}" desconhecida.` }, 400);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Erro no módulo de suporte.' }, 500);
  }
});
