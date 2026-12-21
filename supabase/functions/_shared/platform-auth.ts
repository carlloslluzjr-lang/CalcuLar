// Utilitários compartilhados do servidor para o Painel Master, Auditoria,
// Sanitização de dados sensíveis e Fila de E-mails Automáticos.
// Nunca expõe senhas, chaves secretas ou dados de cartão em respostas ou logs.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS'
};

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

export function getClientIp(req: Request): string | null {
  const candidates = [
    req.headers.get('cf-connecting-ip'),
    req.headers.get('x-real-ip'),
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  ];
  for (const raw of candidates) {
    if (raw && /^[0-9a-fA-F:.]{3,45}$/.test(raw)) return raw;
  }
  return null;
}

export function getApproxLocation(req: Request): {
  approxLocation: string;
  countryCode: string | null;
  regionName: string | null;
  cityName: string | null;
} {
  const country = (req.headers.get('cf-ipcountry') || req.headers.get('x-vercel-ip-country') || '').trim() || null;
  const region = (req.headers.get('x-vercel-ip-country-region') || req.headers.get('cf-region') || '').trim() || null;
  const cityRaw = (req.headers.get('x-vercel-ip-city') || req.headers.get('cf-ipcity') || '').trim();
  let city: string | null = null;
  if (cityRaw) {
    try { city = decodeURIComponent(cityRaw); } catch { city = cityRaw; }
  }
  const parts = [city, region, country].filter(Boolean);
  return {
    approxLocation: parts.length ? parts.join(', ') : 'Não identificado',
    countryCode: country,
    regionName: region,
    cityName: city
  };
}

export function parseUserAgent(uaRaw: string | null): {
  deviceType: 'desktop' | 'mobile' | 'tablet' | 'unknown';
  browser: string;
  os: string;
} {
  const ua = String(uaRaw || '');
  if (!ua) return { deviceType: 'unknown', browser: 'Desconhecido', os: 'Desconhecido' };
  const lower = ua.toLowerCase();

  let deviceType: 'desktop' | 'mobile' | 'tablet' | 'unknown' = 'desktop';
  if (/ipad|tablet|playbook|silk/.test(lower)) deviceType = 'tablet';
  else if (/mobile|iphone|ipod|android.*mobile|windows phone/.test(lower)) deviceType = 'mobile';

  let browser = 'Outro';
  if (lower.includes('edg/')) browser = 'Edge';
  else if (lower.includes('opr/') || lower.includes('opera')) browser = 'Opera';
  else if (lower.includes('chrome/') && !lower.includes('chromium')) browser = 'Chrome';
  else if (lower.includes('firefox/')) browser = 'Firefox';
  else if (lower.includes('safari/') && !lower.includes('chrome/')) browser = 'Safari';

  let os = 'Outro';
  if (lower.includes('windows')) os = 'Windows';
  else if (lower.includes('mac os') || lower.includes('macintosh')) os = 'macOS';
  else if (lower.includes('iphone') || lower.includes('ipad')) os = 'iOS';
  else if (lower.includes('android')) os = 'Android';
  else if (lower.includes('linux')) os = 'Linux';

  return { deviceType, browser, os };
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return {};
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    return JSON.parse(atob(b64 + pad));
  } catch {
    return {};
  }
}

export function sanitizeForLog(input: unknown): Record<string, unknown> {
  const blocked = /password|senha|secret|token|apikey|api_key|card|cvv|pan|security_code|private_key|service_role/i;
  if (!input || typeof input !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (blocked.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeForLog(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export interface SuperAdminContext {
  admin: ReturnType<typeof createClient>;
  user: { id: string; email: string };
  aal: string;
  ip: string | null;
  userAgent: string | null;
  adminRow: {
    id: string;
    email: string;
    role: string;
    allowed_ips: string[];
    notify_on_login: boolean;
  };
}

export async function requirePlatformStaff(
  req: Request,
  opts: { allowSupportAgent?: boolean; requireAal2?: boolean } = { allowSupportAgent: false, requireAal2: true }
): Promise<{ ok: true; ctx: SuperAdminContext } | { ok: false; response: Response }> {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const authHeader = req.headers.get('Authorization') || '';
  const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (!bearer) {
    return { ok: false, response: jsonResponse({ error: 'Token de autenticação ausente.' }, 401) };
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${bearer}` } }
  });
  const { data: userData, error: userErr } = await userClient.auth.getUser();
  if (userErr || !userData?.user) {
    return { ok: false, response: jsonResponse({ error: 'Sessão inválida ou expirada.' }, 401) };
  }

  // Exige e-mail confirmado no servidor para qualquer acesso administrativo da plataforma
  if (!userData.user.email_confirmed_at) {
    return {
      ok: false,
      response: jsonResponse({ error: 'E-mail da conta ainda não confirmado. Confirme o e-mail para prosseguir.' }, 403)
    };
  }

  const jwtPayload = decodeJwtPayload(bearer);
  const aal = String(jwtPayload.aal || 'aal1');
  const admin = createClient(supabaseUrl, serviceRoleKey);

  const allowedRoles = opts.allowSupportAgent ? ['super_admin', 'support_agent'] : ['super_admin'];
  const { data: adminRow } = await admin
    .from('platform_admins')
    .select('id, email, role, active, allowed_ips, notify_on_login')
    .eq('user_id', userData.user.id)
    .eq('active', true)
    .in('role', allowedRoles)
    .maybeSingle();

  if (!adminRow || String(userData.user.email || '').toLowerCase() !== String(adminRow.email || '').toLowerCase()) {
    return {
      ok: false,
      response: jsonResponse({
        error: opts.allowSupportAgent
          ? 'Acesso negado: restrito à equipe autorizada da plataforma.'
          : 'Acesso negado: restrito ao super administrador da plataforma.'
      }, 403)
    };
  }

  if (opts.requireAal2 !== false && aal !== 'aal2') {
    return {
      ok: false,
      response: jsonResponse({
        error: 'Autenticação em dois fatores (2FA) obrigatória para acessar a área Master.',
        code: 'MFA_REQUIRED',
        aal
      }, 403)
    };
  }

  // Sessão Master com expiração mais curta (padrão 120 min, configurável em platform_settings)
  if (opts.requireAal2 !== false) {
    const iat = Number(jwtPayload.iat || 0);
    if (iat > 0) {
      const { data: cfgRow } = await admin
        .from('platform_settings')
        .select('master_session_max_minutes')
        .eq('id', 1)
        .maybeSingle();
      const maxMin = Math.max(15, Math.min(480, Number(cfgRow?.master_session_max_minutes || 120)));
      const ageSec = Math.floor(Date.now() / 1000) - iat;
      if (ageSec > maxMin * 60) {
        return {
          ok: false,
          response: jsonResponse({
            error: `Sessão Master expirada (limite de ${maxMin} min). Confirme novamente o código 2FA.`,
            code: 'MASTER_SESSION_EXPIRED',
            max_minutes: maxMin
          }, 401)
        };
      }
    }
  }

  const ip = getClientIp(req);
  const allowedIps = Array.isArray(adminRow.allowed_ips) ? adminRow.allowed_ips.map(String) : [];
  if (allowedIps.length > 0 && (!ip || !allowedIps.includes(ip))) {
    return {
      ok: false,
      response: jsonResponse({ error: 'Acesso bloqueado pela restrição de IP configurada para esta conta.' }, 403)
    };
  }

  return {
    ok: true,
    ctx: {
      admin,
      user: { id: userData.user.id, email: userData.user.email || adminRow.email },
      aal,
      ip,
      userAgent: req.headers.get('user-agent') || null,
      adminRow: {
        id: adminRow.id,
        email: adminRow.email,
        role: adminRow.role,
        allowed_ips: allowedIps,
        notify_on_login: Boolean(adminRow.notify_on_login)
      }
    }
  };
}

export async function requireSuperAdmin(req: Request, opts: { requireAal2?: boolean } = { requireAal2: true }): Promise<
  { ok: true; ctx: SuperAdminContext } | { ok: false; response: Response }
> {
  return await requirePlatformStaff(req, { allowSupportAgent: false, requireAal2: opts.requireAal2 });
}

export async function writeAuditLog(
  admin: ReturnType<typeof createClient>,
  params: {
    adminUserId: string | null;
    adminEmail: string | null;
    action: string;
    entityType: string;
    entityId?: string | null;
    targetOrganizationId?: string | null;
    targetUserId?: string | null;
    reason?: string | null;
    metadata?: Record<string, unknown>;
    ip?: string | null;
    userAgent?: string | null;
  }
) {
  await admin.from('platform_audit_logs').insert({
    admin_user_id: params.adminUserId,
    admin_email: params.adminEmail,
    action: params.action,
    entity_type: params.entityType,
    entity_id: params.entityId || null,
    target_organization_id: params.targetOrganizationId || null,
    target_user_id: params.targetUserId || null,
    reason: params.reason || null,
    metadata_json: sanitizeForLog(params.metadata || {}),
    ip_address: params.ip || null,
    user_agent: params.userAgent || null
  });
}

export async function enqueuePlatformEmail(
  admin: ReturnType<typeof createClient>,
  params: {
    organizationId?: string | null;
    recipientEmail: string;
    templateKey:
      | 'master_login_alert'
      | 'payment_approved'
      | 'payment_failed'
      | 'payment_due_soon'
      | 'payment_link_resend'
      | 'subscription_canceled'
      | 'subscription_refunded'
      | 'webhook_failure_alert'
      | 'impersonation_notice'
      | 'org_approved'
      | 'org_rejected'
      | 'org_more_info'
      | 'user_suspended'
      | 'user_reactivated'
      | 'user_deleted'
      | 'email_confirmation_resent'
      | 'support_ticket_created'
      | 'support_ticket_reply'
      | 'support_ticket_resolved'
      | 'ai_escalation_alert';
    subject: string;
    bodyPreview: string;
    htmlBody?: string;
    payload?: Record<string, unknown>;
  }
) {
  const resendKey = Deno.env.get('RESEND_API_KEY') || '';
  const fromEmail = Deno.env.get('PLATFORM_EMAIL_FROM') || 'CalcuLar <noreply@calcular.com.br>';

  let status: 'sent' | 'failed' | 'skipped_no_provider' = 'skipped_no_provider';
  let provider: string | null = null;
  let providerMessageId: string | null = null;
  let errorMessage: string | null = null;
  let sentAt: string | null = null;

  if (resendKey && params.recipientEmail) {
    provider = 'resend';
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [params.recipientEmail],
          subject: params.subject,
          html: params.htmlBody || `<p>${params.bodyPreview}</p>`
        })
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        status = 'sent';
        providerMessageId = d?.id ? String(d.id) : null;
        sentAt = new Date().toISOString();
      } else {
        status = 'failed';
        errorMessage = d?.message || `Resend HTTP ${r.status}`;
      }
    } catch (err) {
      status = 'failed';
      errorMessage = err instanceof Error ? err.message : 'Erro ao disparar e-mail.';
    }
  }

  await admin.from('platform_email_outbox').insert({
    organization_id: params.organizationId || null,
    recipient_email: params.recipientEmail,
    template_key: params.templateKey,
    subject: params.subject,
    body_preview: params.bodyPreview,
    payload_json: sanitizeForLog(params.payload || {}),
    status,
    provider,
    provider_message_id: providerMessageId,
    error_message: errorMessage,
    sent_at: sentAt
  });

  return { status, providerMessageId, errorMessage };
}
