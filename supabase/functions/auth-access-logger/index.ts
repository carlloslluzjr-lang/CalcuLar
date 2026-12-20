// Edge Function: auth-access-logger
// Captura eventos de login (sucesso e falha) a partir do Supabase Auth sem nunca
// receber, tocar ou registrar senhas. Calcula alertas de comportamento suspeito
// e envia alerta por e-mail a cada novo login do super administrador.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  corsHeaders,
  jsonResponse,
  getClientIp,
  getApproxLocation,
  parseUserAgent,
  decodeJwtPayload,
  enqueuePlatformEmail
} from '../_shared/platform-auth.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const admin = createClient(supabaseUrl, serviceRoleKey);

    const body = await req.json().catch(() => ({}));
    const result: 'success' | 'failure' = body.result === 'failure' ? 'failure' : 'success';
    const authMethod = ['password', 'totp', 'sms', 'recovery', 'refresh'].includes(body.auth_method)
      ? body.auth_method
      : 'password';

    const ip = getClientIp(req);
    const loc = getApproxLocation(req);
    const ua = req.headers.get('user-agent') || null;
    const parsedUa = parseUserAgent(ua);

    let userId: string | null = null;
    let email: string | null = body.email ? String(body.email).trim().toLowerCase().slice(0, 160) : null;
    let sessionId: string | null = null;
    let organizationId: string | null = null;
    let planCodeSnapshot: string | null = null;

    if (result === 'success') {
      const authHeader = req.headers.get('Authorization') || '';
      const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!bearer) return jsonResponse({ error: 'Token obrigatório para registrar sucesso.' }, 401);

      const userClient = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: `Bearer ${bearer}` } }
      });
      const { data: userData, error: userErr } = await userClient.auth.getUser();
      if (userErr || !userData?.user) return jsonResponse({ error: 'Sessão inválida.' }, 401);

      userId = userData.user.id;
      email = (userData.user.email || email || '').toLowerCase() || null;
      const jwt = decodeJwtPayload(bearer);
      sessionId = typeof jwt.session_id === 'string' ? jwt.session_id : null;
    }

    // Descobre empresa e plano no momento do acesso
    if (userId) {
      const { data: member } = await admin
        .from('organization_members')
        .select('organization_id')
        .eq('user_id', userId)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();

      if (member?.organization_id) {
        organizationId = member.organization_id;
        const { data: sub } = await admin
          .from('organization_subscriptions')
          .select('plan_code')
          .eq('organization_id', organizationId)
          .maybeSingle();
        planCodeSnapshot = sub?.plan_code || 'empresas';
      }
    } else if (email) {
      const { data: member } = await admin
        .from('organization_members')
        .select('organization_id, user_id')
        .ilike('email', email)
        .limit(1)
        .maybeSingle();
      if (member?.organization_id) {
        organizationId = member.organization_id;
        userId = member.user_id || null;
        const { data: sub } = await admin
          .from('organization_subscriptions')
          .select('plan_code')
          .eq('organization_id', organizationId)
          .maybeSingle();
        planCodeSnapshot = sub?.plan_code || null;
      }
    }

    // Detecção de comportamento suspeito
    const suspiciousFlags: string[] = [];

    if (result === 'failure' && email) {
      const since15m = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const { count } = await admin
        .from('auth_access_logs')
        .select('id', { count: 'exact', head: true })
        .ilike('email', email)
        .eq('result', 'failure')
        .gte('occurred_at', since15m);
      if ((count || 0) >= 4) {
        suspiciousFlags.push('brute_force_failures');
      }
    }

    if (result === 'success' && userId && loc.countryCode) {
      const since2h = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      const { data: prevLogin } = await admin
        .from('auth_access_logs')
        .select('country_code, region_name, occurred_at')
        .eq('user_id', userId)
        .eq('result', 'success')
        .gte('occurred_at', since2h)
        .order('occurred_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (prevLogin?.country_code && prevLogin.country_code !== loc.countryCode) {
        suspiciousFlags.push('impossible_travel');
      }
    }

    if (result === 'success' && userId) {
      // Detecta compartilhamento suspeito de conta (múltiplos IPs / dispositivos em 24h)
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { data: recentLogins } = await admin
        .from('auth_access_logs')
        .select('ip_address, device_type, browser, os')
        .eq('user_id', userId)
        .eq('result', 'success')
        .gte('occurred_at', since24h)
        .limit(50);

      const distinctIps = new Set((recentLogins || []).map((r) => r.ip_address).filter(Boolean));
      const distinctDevices = new Set((recentLogins || []).map((r) => `${r.device_type || ''}:${r.browser || ''}:${r.os || ''}`));
      if (ip) distinctIps.add(ip);
      distinctDevices.add(`${parsedUa.deviceType}:${parsedUa.browser}:${parsedUa.os}`);
      if (distinctIps.size >= 3 || distinctDevices.size >= 3) {
        suspiciousFlags.push('account_sharing_detected');
      }
    }

    if (result === 'success' && organizationId) {
      const { data: sub } = await admin
        .from('organization_subscriptions')
        .select('plan_code, custom_limits_override')
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (sub?.plan_code) {
        const { data: plan } = await admin
          .from('subscription_plans')
          .select('limits_json')
          .eq('code', sub.plan_code)
          .maybeSingle();
        const limits = { ...(plan?.limits_json || {}), ...(sub.custom_limits_override || {}) };
        if (!limits.unlimited && limits.max_users !== null && limits.max_users !== undefined) {
          const { count: usersCount } = await admin
            .from('organization_members')
            .select('user_id', { count: 'exact', head: true })
            .eq('organization_id', organizationId);
          if ((usersCount || 0) > Number(limits.max_users)) {
            suspiciousFlags.push('users_over_plan_limit');
          }
        }
      }
    }

    const sanitizedFailure = result === 'failure'
      ? String(body.failure_reason || 'credenciais_invalidas').slice(0, 120)
      : null;

    await admin.from('auth_access_logs').insert({
      user_id: userId,
      email,
      organization_id: organizationId,
      plan_code_snapshot: planCodeSnapshot,
      result,
      failure_reason: sanitizedFailure,
      auth_method: authMethod,
      device_type: parsedUa.deviceType,
      browser: parsedUa.browser,
      os: parsedUa.os,
      user_agent: ua ? ua.slice(0, 300) : null,
      ip_address: ip,
      approx_location: loc.approxLocation,
      country_code: loc.countryCode,
      region_name: loc.regionName,
      city_name: loc.cityName,
      session_id: sessionId,
      suspicious_flags: suspiciousFlags
    });

    // Alerta automático por e-mail a cada novo login do super administrador
    if (result === 'success' && userId) {
      const { data: superRow } = await admin
        .from('platform_admins')
        .select('email, notify_on_login')
        .eq('user_id', userId)
        .eq('active', true)
        .maybeSingle();

      if (superRow?.notify_on_login && superRow.email) {
        await enqueuePlatformEmail(admin, {
          recipientEmail: superRow.email,
          templateKey: 'master_login_alert',
          subject: '[CalcuLar Master] Novo login de super administrador detectado',
          bodyPreview: `Login (${authMethod}) realizado em ${new Date().toISOString()} via ${parsedUa.browser}/${parsedUa.os} (${parsedUa.deviceType}) · Local: ${loc.approxLocation} · IP: ${ip || 'não identificado'}.`,
          payload: {
            auth_method: authMethod,
            device_type: parsedUa.deviceType,
            browser: parsedUa.browser,
            os: parsedUa.os,
            approx_location: loc.approxLocation,
            ip_address: ip
          }
        });
      }
    }

    return jsonResponse({ ok: true, suspicious_flags: suspiciousFlags });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : 'Erro ao registrar acesso.' }, 500);
  }
});
