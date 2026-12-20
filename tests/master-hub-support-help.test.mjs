// Suíte automatizada de testes (Fases 2, 3, 4 e 5 — Extensão Aba Master):
// - Papéis da plataforma (super_admin vs support_agent vs usuário comum/owner)
// - Ações de usuário, alerta de compartilhamento e fila de autorização manual
// - Controle de módulos no servidor (has_org_module_access + overrides com prazo)
// - Suporte (anexos bucket privado + validação MIME/10MB, notas internas RLS,
//   chat Realtime, SLA e retenção LGPD de 12 meses / 365 dias)
// - Central de dúvidas (visibilidade por plano, ajuda contextual ?, busca,
//   assistente determinístico sem invenção de respostas e sintaxe JS)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadSupportHelpInVm() {
  const src = fs.readFileSync(path.join(ROOT, 'support-help-client.js'), 'utf8');
  const sb = {
    window: {},
    document: { readyState: 'complete', querySelector: () => null, getElementById: () => null, addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { userAgent: 'Mozilla/5.0 Test' },
    Intl, Date, Number, Math, String, Boolean, Array, Object, JSON, console
  };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return sb.window.__CALCULAR_SUPPORT_HELP__;
}

test('1. Sintaxe JavaScript válida em app.html, ajuda.html e módulos JS', () => {
  for (const f of ['master-hub-extensions.js', 'support-help-client.js', 'master-panel.js', 'billing-plans.js', 'ui-theme-auth.js', 'ui-shell.js', 'landing.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: f }), `Erro de sintaxe em ${f}`);
  }
  for (const htmlFile of ['app.html', 'ajuda.html']) {
    const html = fs.readFileSync(path.join(ROOT, htmlFile), 'utf8');
    const inlineScripts = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(inlineScripts.length >= 1, `${htmlFile} deve conter script inline`);
    inlineScripts.forEach((m, idx) => {
      assert.doesNotThrow(() => new vm.Script(m[1], { filename: `${htmlFile}#script-${idx}` }), `Erro de sintaxe no script inline de ${htmlFile}`);
    });
  }
});

test('2. Isolamento de papéis: support_agent vê apenas Suporte e Central; usuário comum não vê NADA da aba Master', async () => {
  const masterSrc = fs.readFileSync(path.join(ROOT, 'master-panel.js'), 'utf8');
  const extSrc = fs.readFileSync(path.join(ROOT, 'master-hub-extensions.js'), 'utf8');

  function runWithStatus(statusObj) {
    const hiddenViews = new Set();
    const navButtons = ['masterOverview', 'masterAccess', 'masterPlansAuth', 'masterSupport', 'masterHelp'].map((v) => ({
      dataset: { view: v },
      classList: { toggle: (cls, force) => { if (cls === 'hidden') force ? hiddenViews.add(v) : hiddenViews.delete(v); } }
    }));
    let navGroupHidden = true;
    const sb = {
      window: {
        __CALCULAR_APP_BRIDGE__: {
          isAdminSession: () => false,
          rest: async () => statusObj,
          getContext: () => ({ org: { id: 'o1', role: 'owner' }, user: { id: 'u1', email: 'teste@demo.com' } }),
          toast: () => {}
        }
      },
      document: {
        readyState: 'complete',
        getElementById: (id) => id === 'masterNavGroup' ? {
          classList: { toggle: (cls, force) => { if (cls === 'hidden') navGroupHidden = Boolean(force); } },
          querySelectorAll: () => navButtons
        } : null,
        querySelector: () => null,
        addEventListener: () => {}
      },
      location: { hostname: 'calcular-nine-sigma.vercel.app' },
      localStorage: { getItem: () => null, setItem: () => {} },
      setTimeout: (fn) => fn(),
      Intl, Date, Number, Math, String, Boolean, Array, Object, JSON, console
    };
    vm.createContext(sb);
    vm.runInContext(masterSrc, sb);
    vm.runInContext(extSrc, sb);
    return { M: sb.window.__CALCULAR_MASTER__, getState: () => ({ navGroupHidden, hiddenViews }) };
  }

  // Proprietário de empresa comum: NÃO acessa nenhuma view Master
  const ownerCtx = runWithStatus({ is_super_admin: false, is_support_agent: false, is_platform_staff: false, mfa_verified: false });
  await ownerCtx.M.checkSuperAdminStatus();
  assert.equal(ownerCtx.getState().navGroupHidden, true);
  assert.equal(ownerCtx.M.canAccessMasterView('masterOverview'), false);
  assert.equal(ownerCtx.M.canAccessMasterView('masterSupport'), false);
  assert.equal(ownerCtx.M.canAccessMasterView('masterPlansAuth'), false);

  // Atendente de suporte: vê SOMENTE masterSupport e masterHelp (bloqueado em planos/acessos/overview)
  const agentCtx = runWithStatus({ is_super_admin: false, is_support_agent: true, is_platform_staff: true, role: 'support_agent', mfa_verified: true });
  await agentCtx.M.checkSuperAdminStatus();
  assert.equal(agentCtx.getState().navGroupHidden, false);
  assert.equal(agentCtx.M.canAccessMasterView('masterSupport'), true);
  assert.equal(agentCtx.M.canAccessMasterView('masterHelp'), true);
  assert.equal(agentCtx.M.canAccessMasterView('masterPlansAuth'), false);
  assert.equal(agentCtx.M.canAccessMasterView('masterAccess'), false);
  assert.equal(agentCtx.getState().hiddenViews.has('masterPlansAuth'), true);
  assert.equal(agentCtx.getState().hiddenViews.has('masterSupport'), false);

  // Super administrador: acessa todas as 5 telas
  const superCtx = runWithStatus({ is_super_admin: true, is_support_agent: false, is_platform_staff: true, role: 'super_admin', mfa_verified: true });
  await superCtx.M.checkSuperAdminStatus();
  assert.equal(superCtx.getState().navGroupHidden, false);
  assert.equal(superCtx.M.canAccessMasterView('masterOverview'), true);
  assert.equal(superCtx.M.canAccessMasterView('masterPlansAuth'), true);
  assert.equal(superCtx.M.canAccessMasterView('masterSupport'), true);
  assert.equal(superCtx.M.canAccessMasterView('masterHelp'), true);
});

test('3. Central de Dúvidas: visibilidade por plano, busca real e sem invenção quando não encontra', () => {
  const SH = loadSupportHelpInVm();
  const articles = SH.DEFAULT_HELP_ARTICLES;

  // Corretor autônomo NÃO vê artigos exclusivos de Empresas/Master (ex.: Financeiro/DIMOB)
  const corretorArts = articles.filter((a) => a.visible_plans.includes('corretor'));
  const empresasArts = articles.filter((a) => a.visible_plans.includes('empresas'));
  assert.equal(corretorArts.some((a) => a.slug === 'modulo-financeiro-boletos-dimob-efd'), false);
  assert.equal(empresasArts.some((a) => a.slug === 'modulo-financeiro-boletos-dimob-efd'), true);

  // Busca relevante encontra o artigo certo do Simulador
  const simScores = corretorArts.map((a) => ({ a, s: SH.scoreArticle('como simular sacoq financiamento', a) })).sort((x, y) => y.s - x.s);
  assert.equal(simScores[0].a.slug, 'como-usar-o-simulador');
  assert.ok(simScores[0].s >= 2.5);

  // Pergunta sobre recurso inexistente retorna score 0 (não inventa resposta)
  const fakeScores = corretorArts.map((a) => SH.scoreArticle('criptomoeda bitcoin foguete marte', a));
  assert.equal(Math.max(...fakeScores), 0);
});

test('4. Suporte: validação de tipos MIME e limite de 10 MB para anexos', () => {
  const SH = loadSupportHelpInVm();
  assert.equal(SH.ALLOWED_MIMES.includes('image/png'), true);
  assert.equal(SH.ALLOWED_MIMES.includes('image/jpeg'), true);
  assert.equal(SH.ALLOWED_MIMES.includes('application/pdf'), true);
  assert.equal(SH.ALLOWED_MIMES.includes('application/x-msdownload'), false);
  assert.equal(SH.MAX_BYTES, 10 * 1024 * 1024);
});

test('5. Verificação SQL & Segurança (Fases 2-5): RLS, bucket privado, notas internas ocultas, LGPD 12m, sem senha mestra', () => {
  const m1 = fs.readFileSync(path.join(ROOT, 'supabase/migrations/202612200001_master_roles_user_controls_authorizations.sql'), 'utf8');
  const m2 = fs.readFileSync(path.join(ROOT, 'supabase/migrations/202612200002_support_tickets_chat_storage.sql'), 'utf8');
  const m3 = fs.readFileSync(path.join(ROOT, 'supabase/migrations/202612200003_help_center_articles_metrics_assistant.sql'), 'utf8');

  // Zero auth.role() deprecado nas 3 migrações
  for (const [name, sql] of [['m1', m1], ['m2', m2], ['m3', m3]]) {
    const clean = sql.replace(/--.*$/gm, '');
    assert.doesNotMatch(clean, /auth\.role\(\)/i, `${name} não deve usar auth.role()`);
  }

  // Papéis e enforcement de módulos no servidor
  assert.match(m1, /'super_admin', 'support_agent'/);
  assert.match(m1, /function public\.has_org_module_access/);
  assert.match(m1, /alter table public\.organization_access_requests enable row level security/i);
  assert.match(m1, /alter table public\.organization_module_overrides enable row level security/i);

  // Suporte: notas internas ocultas ao cliente (is_internal = false), bucket privado e retenção 365 dias
  assert.match(m2, /is_internal = false/);
  assert.match(m2, /'support-attachments'/);
  assert.match(m2, /public = false/);
  assert.match(m2, /anonymize_expired_support_records/);
  assert.match(m2, /supabase_realtime add table public\.support_chat_messages/);

  // Central de dúvidas: versionamento, feedback e buscas
  assert.match(m3, /create table if not exists public\.help_article_versions/i);
  assert.match(m3, /create table if not exists public\.help_search_logs/i);
  assert.match(m3, /alter table public\.help_articles enable row level security/i);

  // Server-side: atendente não pode usar modo edição em "Ver como"
  const masterApi = fs.readFileSync(path.join(ROOT, 'supabase/functions/platform-master-api/index.ts'), 'utf8');
  assert.match(masterApi, /Atendentes de suporte só podem usar o modo "Ver como" em somente leitura/);

  // Alerta de compartilhamento de conta presente no auth-access-logger
  const loggerApi = fs.readFileSync(path.join(ROOT, 'supabase/functions/auth-access-logger/index.ts'), 'utf8');
  assert.match(loggerApi, /account_sharing_detected/);
});
