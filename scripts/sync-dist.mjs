#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

// Somente arquivos estáticos públicos do frontend — NUNCA copia server.js, workers, segredos ou .env
const PUBLIC_HTML = [
  'index.html',
  'app.html',
  'disponibilidade.html',
  'solicitar-reserva.html',
  'captacao.html',
  'privacidade.html',
  'termos.html',
  'styleguide.html',
  'ajuda.html',
  'redefinir-senha.html'
];

const PUBLIC_ASSETS = [
  'design-system.css',
  'public-theme.css',
  'landing.css',
  'landing.js',
  'ui-theme-auth.js',
  'reset-password.js',
  'ui-shell.js',
  'billing-plans.js',
  'master-panel.css',
  'master-panel.js',
  'master-hub-extensions.js',
  'master-ai-attendant.js',
  'support-help-client.css',
  'support-help-client.js',
  'xlsx.full.min.js',
  'finance-boletos.js',
  'finance-dimob.js',
  'finance-efd.js',
  'crm-core.js',
  'crm-integrations.js',
  'crm-google-calendar.js',
  'crm-inbox.js',
  'crm-analytics-automations.js',
  'crm-phase5-integrations.js',
  'mortgage-admin.js',
  'mortgage-auto-sim.js',
  'mortgage-projection-export.js',
  'lot-map.css',
  'lot-map-editor.css',
  'lot-map-review.css',
  'ai-integrations.css',
  'lot-pricing-engine.js',
  'lot-map-viewer.js',
  'lot-map-editor.js',
  'lot-map-auto-import.js',
  'lot-map-quality.js',
  'lot-map-raster.js',
  'lot-map-ai-matcher.js',
  'lot-map-review.js',
  'ai-integrations.js',
  'calcular-mark.svg',
  'og-calcular.svg'
];

if (!fs.existsSync(DIST)) fs.mkdirSync(DIST, { recursive: true });

let copied = 0;
for (const rel of [...PUBLIC_HTML, ...PUBLIC_ASSETS]) {
  const src = path.join(ROOT, rel);
  const dst = path.join(DIST, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Arquivo público esperado não encontrado na raiz: ${rel}`);
  }
  fs.copyFileSync(src, dst);
  copied++;
}

// Preserva dist/supabase-config.js (versionado com a chave publicável) ou copia da raiz quando existir
const rootCfg = path.join(ROOT, 'supabase-config.js');
const distCfg = path.join(DIST, 'supabase-config.js');
if (fs.existsSync(rootCfg)) {
  fs.copyFileSync(rootCfg, distCfg);
} else if (!fs.existsSync(distCfg)) {
  const exampleCfg = path.join(ROOT, 'supabase-config.hosted.example.js');
  if (fs.existsSync(exampleCfg)) fs.copyFileSync(exampleCfg, distCfg);
}

// Verifica que nenhuma página HTML em dist/ aponta para arquivo local ./ inexistente
const missingRefs = [];
for (const htmlFile of PUBLIC_HTML) {
  const content = fs.readFileSync(path.join(DIST, htmlFile), 'utf8');
  const refs = [...content.matchAll(/(?:src|href)="\.\/([^"?#]+)"/g)].map((m) => m[1]);
  for (const ref of refs) {
    if (!fs.existsSync(path.join(DIST, ref))) {
      missingRefs.push(`${htmlFile} -> ./${ref}`);
    }
  }
}

if (missingRefs.length) {
  throw new Error('Referências ausentes em dist/: ' + missingRefs.join(', '));
}

console.log(`DIST_SYNC_OK: ${copied} arquivos estáticos validados em dist/ (0 referências quebradas).`);
