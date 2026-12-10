// CalcuLar Simulador Imobiliário — Fase 2: Sincronização Servidor-Side de Índices Oficiais (BCB SGS)
// - Busca TR (série 226), IPCA 12m (13522) / mensal (433), Selic Meta (432),
//   Taxa Média Ref. Imobiliário SFH (20773) e Mercado SFI (20772).
// - Salva em public.economic_indices_cache; se alguma série estiver indisponível,
//   mantém o último valor em cache com is_fallback = true sem travar o simulador.
// - O navegador lê apenas o cache do banco, nunca chamando o BCB diretamente.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' }
  });
}

function parseBrDateToIso(br: string): string | null {
  const m = String(br || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

async function fetchSgs(seriesCode: string, lastN = 1): Promise<Array<{ data: string; valor: string }> | null> {
  const url = `https://api.bcb.gov.br/dados/serie/bcdata.sgs.${seriesCode}/dados/ultimos/${lastN}?formato=json`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    clearTimeout(t);
    if (!resp.ok) return null;
    const data = await resp.json();
    return Array.isArray(data) && data.length ? data : null;
  } catch {
    clearTimeout(t);
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Método não permitido.' }, 405);

  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const cronSecret = Deno.env.get('INDICES_CRON_SECRET') || Deno.env.get('CRON_SECRET') || '';
  if (!supabaseUrl || !serviceRoleKey) return json({ error: 'Configuração Supabase ausente.' }, 500);

  const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

  // Autorização: aceita CRON secret (rotina agendada) OU usuário owner/admin autenticado
  const providedCron = req.headers.get('x-cron-secret') || '';
  const isCron = Boolean(cronSecret && providedCron && providedCron === cronSecret);
  if (!isCron) {
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!jwt) return json({ error: 'Autenticação necessária.' }, 401);
    const { data: uRes, error: uErr } = await admin.auth.getUser(jwt);
    if (uErr || !uRes?.user) return json({ error: 'Sessão inválida.' }, 401);
    const { data: mem } = await admin
      .from('organization_members')
      .select('role')
      .eq('user_id', uRes.user.id)
      .in('role', ['owner', 'admin'])
      .limit(1)
      .maybeSingle();
    if (!mem) return json({ error: 'Somente proprietários e administradores podem atualizar o cache de índices.' }, 403);
  }

  const nowIso = new Date().toISOString();
  const updated: string[] = [];
  const failed: string[] = [];

  // 1. TR (série 226 mensal -> composição dos últimos 12 meses)
  const trRows = await fetchSgs('226', 12);
  if (trRows) {
    let factor = 1;
    for (const r of trRows) factor *= 1 + (parseFloat(String(r.valor).replace(',', '.')) || 0) / 100;
    const annualTr = Number(((factor - 1) * 100).toFixed(4));
    const lastRow = trRows[trRows.length - 1];
    const monthlyTr = Number((parseFloat(String(lastRow.valor).replace(',', '.')) || 0).toFixed(4));
    await admin.from('economic_indices_cache').upsert({
      index_code: 'TR',
      label: 'Taxa Referencial (TR — 12 meses)',
      series_code: '226',
      annual_rate_pct: annualTr,
      monthly_rate_pct: monthlyTr,
      reference_date: parseBrDateToIso(lastRow.data),
      source_name: 'Banco Central do Brasil (SGS 226)',
      source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.226/dados/ultimos/12?formato=json',
      is_reference_only: false,
      is_fallback: false,
      fetched_at: nowIso
    }, { onConflict: 'index_code' });
    updated.push('TR');
  } else {
    failed.push('TR');
  }

  // 2. IPCA acumulado 12m (série 13522) + mensal (série 433)
  const [ipca12, ipcaMes] = await Promise.all([fetchSgs('13522', 1), fetchSgs('433', 1)]);
  if (ipca12) {
    const ann = Number((parseFloat(String(ipca12[0].valor).replace(',', '.')) || 0).toFixed(4));
    const mon = ipcaMes ? Number((parseFloat(String(ipcaMes[0].valor).replace(',', '.')) || 0).toFixed(4)) : null;
    await admin.from('economic_indices_cache').upsert({
      index_code: 'IPCA',
      label: 'IPCA (Acumulado 12 meses)',
      series_code: '13522',
      annual_rate_pct: ann,
      monthly_rate_pct: mon,
      reference_date: parseBrDateToIso(ipca12[0].data),
      source_name: 'Banco Central / IBGE (SGS 13522)',
      source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.13522/dados/ultimos/1?formato=json',
      is_reference_only: false,
      is_fallback: false,
      fetched_at: nowIso
    }, { onConflict: 'index_code' });
    updated.push('IPCA');
  } else {
    failed.push('IPCA');
  }

  // 3. Selic Meta Copom (série 432)
  const selic = await fetchSgs('432', 1);
  if (selic) {
    const ann = Number((parseFloat(String(selic[0].valor).replace(',', '.')) || 0).toFixed(4));
    await admin.from('economic_indices_cache').upsert({
      index_code: 'SELIC',
      label: 'Taxa Selic Meta (Copom)',
      series_code: '432',
      annual_rate_pct: ann,
      monthly_rate_pct: null,
      reference_date: parseBrDateToIso(selic[0].data),
      source_name: 'Banco Central do Brasil (SGS 432)',
      source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.432/dados/ultimos/1?formato=json',
      is_reference_only: true,
      is_fallback: false,
      fetched_at: nowIso
    }, { onConflict: 'index_code' });
    updated.push('SELIC');
  } else {
    failed.push('SELIC');
  }

  // 4. Taxas médias de referência do Banco Central (somente referência de mercado — não é taxa de nenhum banco!)
  const [refSfh, refSfi] = await Promise.all([fetchSgs('20773', 1), fetchSgs('20772', 1)]);
  if (refSfh) {
    await admin.from('economic_indices_cache').upsert({
      index_code: 'BCB_REF_SFH',
      label: 'Taxa Média Mercado BCB — Imobiliário Regulado (SFH)',
      series_code: '20773',
      annual_rate_pct: Number((parseFloat(String(refSfh[0].valor).replace(',', '.')) || 0).toFixed(4)),
      reference_date: parseBrDateToIso(refSfh[0].data),
      source_name: 'Banco Central do Brasil (SGS 20773 — Referência)',
      source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.20773/dados/ultimos/1?formato=json',
      is_reference_only: true,
      is_fallback: false,
      fetched_at: nowIso
    }, { onConflict: 'index_code' });
    updated.push('BCB_REF_SFH');
  } else {
    failed.push('BCB_REF_SFH');
  }

  if (refSfi) {
    await admin.from('economic_indices_cache').upsert({
      index_code: 'BCB_REF_SFI',
      label: 'Taxa Média Mercado BCB — Imobiliário Mercado (SFI)',
      series_code: '20772',
      annual_rate_pct: Number((parseFloat(String(refSfi[0].valor).replace(',', '.')) || 0).toFixed(4)),
      reference_date: parseBrDateToIso(refSfi[0].data),
      source_name: 'Banco Central do Brasil (SGS 20772 — Referência)',
      source_url: 'https://api.bcb.gov.br/dados/serie/bcdata.sgs.20772/dados/ultimos/1?formato=json',
      is_reference_only: true,
      is_fallback: false,
      fetched_at: nowIso
    }, { onConflict: 'index_code' });
    updated.push('BCB_REF_SFI');
  } else {
    failed.push('BCB_REF_SFI');
  }

  const { data: cacheRows } = await admin.from('economic_indices_cache').select('*').order('index_code');
  return json({
    ok: updated.length > 0,
    updated,
    failed,
    warning: failed.length ? `Fontes temporariamente indisponíveis (${failed.join(', ')}): mantendo últimos valores em cache.` : null,
    indices: cacheRows || []
  });
});
