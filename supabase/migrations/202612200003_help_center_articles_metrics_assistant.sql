-- ============================================================================
-- CalcuLar — Fase 5: Central de Dúvidas sobre o Sistema
-- Categorias por módulo real, artigos versionados com visibilidade por plano
-- e ajuda contextual (? por tela), avaliações ("isto ajudou?"), métricas de
-- buscas sem resultado, versão pública e base para o Assistente de Dúvidas.
-- Todo conteúdo inicial descreve EXCLUSIVAMENTE telas reais do CalcuLar.
-- ============================================================================

create table if not exists public.help_categories (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]+$'),
  name text not null check (length(trim(name)) between 2 and 100),
  module_key text not null,
  description text,
  display_order integer not null default 1,
  is_public boolean not null default true,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.help_articles (
  id uuid primary key default gen_random_uuid(),
  category_id uuid not null references public.help_categories(id) on delete cascade,
  slug text not null unique check (slug ~ '^[a-z0-9-]+$'),
  title text not null check (length(trim(title)) between 3 and 180),
  summary text not null,
  body_markdown text not null,
  video_url text check (video_url is null or video_url ~ '^https://'),
  faq_json jsonb not null default '[]'::jsonb check (jsonb_typeof(faq_json) = 'array'),
  context_views text[] not null default '{}'::text[],
  visible_plans text[] not null default array['corretor', 'empresas', 'master']::text[],
  is_public boolean not null default true,
  status text not null default 'published' check (status in ('draft', 'published', 'archived')),
  version integer not null default 1 check (version >= 1),
  views_count integer not null default 0 check (views_count >= 0),
  helpful_yes integer not null default 0 check (helpful_yes >= 0),
  helpful_no integer not null default 0 check (helpful_no >= 0),
  created_by uuid references auth.users(id) on delete set null,
  updated_by uuid references auth.users(id) on delete set null,
  published_at timestamptz default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_help_articles_cat_status on public.help_articles(category_id, status);
create index if not exists idx_help_articles_context on public.help_articles using gin(context_views);
create index if not exists idx_help_articles_plans on public.help_articles using gin(visible_plans);

create table if not exists public.help_article_versions (
  id uuid primary key default gen_random_uuid(),
  article_id uuid not null references public.help_articles(id) on delete cascade,
  version integer not null,
  title text not null,
  summary text not null,
  body_markdown text not null,
  edited_by uuid references auth.users(id) on delete set null,
  change_note text,
  created_at timestamptz not null default now(),
  unique (article_id, version)
);

create table if not exists public.help_article_feedback (
  id uuid primary key default gen_random_uuid(),
  article_id uuid not null references public.help_articles(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  helpful boolean not null,
  comment text check (comment is null or length(comment) <= 500),
  created_at timestamptz not null default now()
);

create index if not exists idx_help_feedback_article on public.help_article_feedback(article_id, created_at desc);

create table if not exists public.help_search_logs (
  id uuid primary key default gen_random_uuid(),
  query_text text not null check (length(trim(query_text)) between 1 and 200),
  results_count integer not null default 0 check (results_count >= 0),
  plan_code text,
  organization_id uuid references public.organizations(id) on delete set null,
  user_id uuid references auth.users(id) on delete set null,
  opened_ticket boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_help_search_created on public.help_search_logs(created_at desc);
create index if not exists idx_help_search_zero on public.help_search_logs(results_count, created_at desc) where results_count = 0;

drop trigger if exists help_categories_touch_updated_at on public.help_categories;
create trigger help_categories_touch_updated_at before update on public.help_categories for each row execute function public.touch_updated_at();

drop trigger if exists help_articles_touch_updated_at on public.help_articles;
create trigger help_articles_touch_updated_at before update on public.help_articles for each row execute function public.touch_updated_at();

-- ============================================================================
-- SEED INICIAL (100% BASEADO NAS TELAS REAIS EXISTENTES NO CALCULAR)
-- ============================================================================
insert into public.help_categories (slug, name, module_key, description, display_order, is_public) values
  ('primeiros-passos', 'Primeiros passos e Conta', 'dashboard', 'Acesso, perfil, filiais, equipe e permissões.', 1, true),
  ('simulador', 'Simulador de Financiamento', 'simulator', 'Cálculos SAC, Price, SACOQ, correção monetária e comparativo multi-banco.', 2, true),
  ('unidades-mapa', 'Unidades, Vendas e Mapa Interativo', 'units', 'Espelho de vendas ao vivo, importação de mapas e preços de lotes.', 3, true),
  ('reservas-contratos', 'Reservas, Documentos e Contratos', 'reservations', 'Solicitações de reserva, conferência de documentos e geração de contratos.', 4, true),
  ('crm-conversas', 'CRM, Funil e WhatsApp / Instagram', 'crm', 'Gestão de leads, funis, WhatsApp API oficial e Instagram Direct.', 5, true),
  ('financeiro', 'Financeiro, Boletos, DIMOB e EFD', 'finance', 'Fluxo de caixa, contas a pagar/receber, boletos bancários e obrigações fiscais.', 6, true),
  ('planos-cobranca', 'Planos CalcuLar e Mercado Pago', 'plans', 'Assinatura recorrente, Pix, boleto, limites, inadimplência e dados fiscais.', 7, true),
  ('midias', 'Mídias dos Empreendimentos', 'media', 'Galeria, plantas, fotos e arquivos comerciais.', 8, true)
on conflict (slug) do nothing;

insert into public.help_articles (category_id, slug, title, summary, body_markdown, faq_json, context_views, visible_plans, is_public)
select c.id, a.slug, a.title, a.summary, a.body_markdown, a.faq_json, a.context_views, a.visible_plans, a.is_public
from (values
  (
    'primeiros-passos',
    'primeiros-passos-visao-geral',
    'Primeiros passos no CalcuLar: empresa, equipe e atalhos',
    'Como navegar pela barra lateral, usar a busca rápida Ctrl+K e configurar sua empresa e equipe.',
    E'1. Ao entrar, a tela **Visão geral** mostra os indicadores recentes da empresa.\n2. Use **Ctrl+K** (ou o botão Buscar na barra superior) para abrir qualquer módulo rapidamente.\n3. Em **Configuração > Configurações**, personalize nome da empresa, cor da marca e logotipo.\n4. Em **Configuração > Usuários e equipe**, proprietários e administradores convidam gerentes, corretores e visualizadores com permissões isoladas por papel.\n5. Em **Meu perfil**, mantenha seus dados atualizados.',
    '[{"q":"Posso alternar entre tema claro e escuro?","a":"Sim. Clique no botão Claro/Escuro/Sistema no topo da tela."},{"q":"Como recuperar minha senha?","a":"Na tela de login clique em Esqueci minha senha para receber um link oficial de redefinição."}]'::jsonb,
    array['dashboard','profile','team','settings','branches'],
    array['corretor','empresas','master'],
    true
  ),
  (
    'simulador',
    'como-usar-o-simulador',
    'Como simular financiamentos (SAC, Price, SACOQ e Multi-banco)',
    'Passo a passo para simular financiamento habitacional ou loteamento e gerar propostas em PDF.',
    E'1. Acesse **Operação > Simulador**.\n2. Escolha o tipo de produto (**Casa**, **Imóvel**, **Terreno**, **Loteamento** ou **Comercial**).\n3. Selecione uma tabela de banco cadastrada ou uma tabela própria configurada em **Taxas e métodos**.\n4. Informe valor do imóvel, entrada, prazo em meses, taxa e índice de correção (IPCA, IGPM, INCC, TR ou sem correção).\n5. Clique em simular para ver primeira parcela, última parcela, juros totais, memória mês a mês e gerar uma **Proposta** vinculada ao cliente.',
    '[{"q":"O simulador calcula SACOQ?","a":"Sim, suporta SAC, Price, SACOQ e modalidades indexadas."},{"q":"Posso salvar a simulação como proposta?","a":"Sim. Após calcular, use o botão de gerar proposta para acompanhar em Operação > Propostas."}]'::jsonb,
    array['simulator','rates','proposals'],
    array['corretor','empresas','master'],
    true
  ),
  (
    'unidades-mapa',
    'espelho-de-vendas-e-mapa-interativo',
    'Espelho de vendas ao vivo, preços e Mapa Interativo de lotes',
    'Controle disponibilidade em tempo real, tabelas de preço e importação de plantas de loteamentos.',
    E'1. Cadastre seus projetos em **Configuração > Empreendimentos** e defina regras em **Preços e Regras**.\n2. Em **Operação > Unidades e Vendas**, acompanhe quadras, lotes/unidades e status ao vivo (Disponível, Reservada, Vendida).\n3. Utilize o **Mapa Interativo** para visualizar e editar polígonos dos lotes e compartilhar a página pública de disponibilidade.\n4. A trava de atendimento de 15 minutos evita reservas simultâneas sobre a mesma unidade.',
    '[{"q":"A disponibilidade pública mostra dados privados dos compradores?","a":"Não. A vitrine pública exibe apenas disponibilidade e condições comerciais configuradas."}]'::jsonb,
    array['units','developments','pricing'],
    array['empresas','master'],
    true
  ),
  (
    'reservas-contratos',
    'reservas-documentos-e-contratos',
    'Fluxo de solicitações, reservas com documentos e contratos',
    'Como aprovar reservas, conferir documentos enviados pelo cliente e gerar contratos automáticos.',
    E'1. Em **Operação > Solicitações e Reservas**, acompanhe solicitações recebidas pelo link público ou criadas pela equipe.\n2. Confira os documentos do cliente (armazenados com segurança e trilha de auditoria) e aprove ou recuse a reserva.\n3. Em **Operação > Contratos**, selecione o modelo da empresa para preencher automaticamente os dados da unidade, cliente e plano de pagamento.',
    '[{"q":"As reservas expiram automaticamente?","a":"Sim, conforme o prazo padrão em horas definido em Configurações da empresa."}]'::jsonb,
    array['reservations','contracts'],
    array['empresas','master'],
    true
  ),
  (
    'midias',
    'gestao-de-midias-empreendimentos',
    'Gestão de mídias dos empreendimentos',
    'Organize fotos, plantas e materiais comerciais por empreendimento.',
    E'1. Acesse **Operação > Mídias**.\n2. Selecione o empreendimento desejado e envie imagens ou materiais de apresentação.\n3. Ordene os itens exibidos para a equipe comercial e vitrine.',
    '[]'::jsonb,
    array['media'],
    array['empresas','master'],
    true
  ),
  (
    'crm-conversas',
    'crm-funil-whatsapp-e-instagram',
    'CRM, Funil de vendas, WhatsApp API Oficial e Instagram Direct',
    'Organize leads por etapa, distribua entre corretores e atenda pelo WhatsApp oficial e Instagram.',
    E'1. Em **Operação > Clientes e leads**, cadastre ou acompanhe leads vindos do site, captação pública ou Meta Lead Ads.\n2. Em **Operação > CRM / Funil**, mova oportunidades entre etapas, registre atividades e acompanhe SLAs.\n3. Em **Configuração > Integrações**, conecte WhatsApp Cloud API oficial e Instagram (planos Empresas e Master).\n4. Em **Operação > Conversas**, responda mensagens centralizadas com templates e respostas rápidas.',
    '[{"q":"O plano Corretor inclui WhatsApp API oficial?","a":"Não. O plano Corretor inclui CRM individual, leads e propostas; WhatsApp API oficial e Instagram fazem parte dos planos Empresas e Master."}]'::jsonb,
    array['crm','crmInbox','customers','crmIntegrations'],
    array['corretor','empresas','master'],
    true
  ),
  (
    'financeiro',
    'modulo-financeiro-boletos-dimob-efd',
    'Financeiro: fluxo de caixa, boletos bancários, DIMOB e EFD-Contribuições',
    'Controle contas a pagar e receber, emita/concilie boletos e gere arquivos fiscais DIMOB e EFD.',
    E'1. O grupo **Financeiro** é visível somente para Proprietário, Administrador ou usuários com perfil/permissão financeira.\n2. **Contas a vencer e Fluxo**: visão consolidada de vencimentos e alertas.\n3. **Contas a receber e Boletos**: parcelas, reajuste por índices, emissão de boletos e conciliação bancária.\n4. **Contas a pagar** e **Centros de custo**: despesas com fluxo de aprovação e anexos.\n5. **Fiscal e contábil**: preparação de operações e declarações **DIMOB** e **EFD-Contribuições**.',
    '[{"q":"Corretores conseguem ver o financeiro da empresa?","a":"Não. O acesso financeiro é bloqueado no servidor (RLS) para papéis sem permissão."}]'::jsonb,
    array['financeCashflow','financeReceivables','financePayables','financeCostCenters','financeFiscal','financeSetup'],
    array['empresas','master'],
    true
  ),
  (
    'planos-cobranca',
    'planos-mercado-pago-e-inadimplencia',
    'Planos CalcuLar, Mercado Pago, Nota Fiscal e política de inadimplência',
    'Entenda os 3 dias de teste gratuito, formas de pagamento no Mercado Pago, troca de plano e regras de atraso.',
    E'1. Acesse **Configuração > Planos CalcuLar** para ver seu plano atual, consumo dos limites e faturas.\n2. **Teste gratuito**: 3 dias grátis sem precisar cadastrar cartão na entrada.\n3. **Pagamentos via Mercado Pago** (checkout seguro hospedado — nenhum dado de cartão fica no CalcuLar): Cartão de crédito recorrente, Pix ou Boleto bancário.\n4. **Troca e cancelamento**: troca de plano vale imediatamente; ao cancelar, você mantém o acesso até o fim do período já pago. Reembolso integral em até 7 dias (CDC).\n5. **Inadimplência gradual (sem apagar dados)**: dias 1–2 aviso; dias 3–6 modo somente leitura; a partir do 7º dia acesso restrito a Planos CalcuLar até regularização.\n6. Preencha **Dados fiscais (NFS-e)** para emissão da nota fiscal dos pagamentos.',
    '[{"q":"Meus dados são apagados se eu atrasar o pagamento?","a":"Nunca. Mesmo no bloqueio a partir do 7º dia, seus dados permanecem preservados e liberam assim que o pagamento for confirmado."},{"q":"Como contratar o plano Master?","a":"O plano Master (múltiplas empresas e recursos ilimitados) é contratado sob consulta com nossa equipe."}]'::jsonb,
    array['plans'],
    array['corretor','empresas','master'],
    true
  )
) as a(cat_slug, slug, title, summary, body_markdown, faq_json, context_views, visible_plans, is_public)
join public.help_categories c on c.slug = a.cat_slug
on conflict (slug) do nothing;

-- ============================================================================
-- RLS: VISIBILIDADE PÚBLICA E POR PLANO + EDIÇÃO SÓ POR STAFF AAL2
-- ============================================================================
alter table public.help_categories enable row level security;
alter table public.help_articles enable row level security;
alter table public.help_article_versions enable row level security;
alter table public.help_article_feedback enable row level security;
alter table public.help_search_logs enable row level security;

grant select on public.help_categories, public.help_articles to anon, authenticated;
grant insert on public.help_article_feedback, public.help_search_logs to authenticated;
grant select on public.help_article_versions, public.help_article_feedback, public.help_search_logs to authenticated;

drop policy if exists help_categories_read on public.help_categories;
create policy help_categories_read on public.help_categories
  for select to anon, authenticated
  using (active = true and (is_public = true or (select auth.uid()) is not null));

drop policy if exists help_articles_read_public on public.help_articles;
create policy help_articles_read_public on public.help_articles
  for select to anon
  using (status = 'published' and is_public = true);

drop policy if exists help_articles_read_auth on public.help_articles;
create policy help_articles_read_auth on public.help_articles
  for select to authenticated
  using (
    (select public.is_platform_staff_aal2())
    or status = 'published'
  );

drop policy if exists help_versions_read_staff on public.help_article_versions;
create policy help_versions_read_staff on public.help_article_versions
  for select to authenticated
  using ((select public.is_platform_staff_aal2()));

drop policy if exists help_feedback_insert_auth on public.help_article_feedback;
create policy help_feedback_insert_auth on public.help_article_feedback
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists help_feedback_read_staff on public.help_article_feedback;
create policy help_feedback_read_staff on public.help_article_feedback
  for select to authenticated
  using ((select public.is_platform_staff_aal2()));

drop policy if exists help_search_insert_auth on public.help_search_logs;
create policy help_search_insert_auth on public.help_search_logs
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists help_search_read_staff on public.help_search_logs;
create policy help_search_read_staff on public.help_search_logs
  for select to authenticated
  using ((select public.is_platform_staff_aal2()));

comment on table public.help_articles is 'Artigos da Central de Dúvidas versionados e filtrados por plano e tela contextual.';
comment on table public.help_search_logs is 'Log de buscas na central para identificar dúvidas sem resposta.';
