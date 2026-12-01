# CalcuLar

Plataforma web responsiva para simulações imobiliárias multiempresa. O navegador acessa o Supabase diretamente usando a chave publicável; autenticação, dados e isolamento entre empresas ficam no Supabase Auth + Postgres/RLS.

## Estado desta entrega

- Landing page pública (`index.html`) e aplicativo separado (`app.html`), com CTAs dos três planos ligados ao cadastro correspondente.
- Interface do aplicativo com identidade CalcuLar, CRM com formulário público de leads, histórico de simulações por cliente, indicadores por corretor, avisos internos e estimativas de ITBI/cartório configuráveis por empresa.
- Simulação de Casa, Imóvel, Terreno, Loteamento e Imóvel comercial.
- SAC, Price, SACOQ Anual 2 crescente mensalmente, SAC/Price corrigidos e método personalizado baseado em SAC.
- Importação de CSV e Excel com prévia, validação e gravação dos perfis por empresa.
- Migrações Supabase com organizações, membros, convites, perfis pessoais editáveis, taxas, empreendimentos, clientes, simulações, propostas, leads e filiais, com RLS e gestão de equipe por papel. As cinco migrações deste projeto foram aplicadas no Supabase hospedado informado pelo proprietário; a estrutura foi conferida no SQL Editor.
- Autenticação Supabase por e-mail e telefone; SMS exige provedor. Login por provedores externos depende de ativar cada provedor nas configurações do Supabase.
- O pacote tem um Supabase local em Docker, com a migração CalcuLar aplicada e contas de demonstração locais. Nenhuma chave administrativa está no navegador.

## Rodar localmente

1. Com Docker Desktop aberto, execute `npm run local:start`. Na primeira vez, ele baixa e inicia o Supabase local e aplica as migrações em `supabase/migrations/`, depois abre o servidor web. Para aplicar uma migração nova a uma instância já iniciada, use `npx supabase migration up --local`.
2. Abra `http://127.0.0.1:8787/` e depois escolha um plano ou clique em **Acessar minha conta**.
3. Para parar o servidor web, use `Ctrl+C` no Terminal. Para parar o banco, execute `npm run db:stop`. Os dados locais ficam nos volumes Docker e persistem entre reinícios.
4. Use as credenciais do arquivo `LOCAL-ACCESS.txt` para entrar como proprietário ou corretor.

A instância local é independente do projeto Supabase hospedado. `supabase-config.js` aponta para localhost; não publique esse arquivo no Site remoto. A referência do projeto hospedado fica em `supabase-config.hosted.example.js`.

## Configurar o Supabase

1. O projeto hospedado já recebeu as migrações base `202611200001_calcular_core.sql` e `202611200002_profile_team_sacoq.sql`, além de `202611210001_internal_features.sql`, `202611210002_branches_reporting.sql` e `202611220001_commercial_plans.sql`. Em um projeto novo, aplique nessa ordem.
2. Em Authentication, habilite e-mail e os provedores externos que desejar. Login por telefone com código SMS exige provedor e pode gerar cobrança; revise URLs de retorno e confirmação para o domínio final.
3. Copie `supabase-config.hosted.example.js` para `supabase-config.js` apenas depois da migração remota. Use só a chave publicável no navegador; nunca use `service_role`/secret key.
4. O aplicativo precisa usar `supabase-config.js` com a URL e a chave publicável do mesmo projeto. O pacote `dist/` aponta para o projeto hospedado; a configuração local da raiz continua independente.

O formulário de conexão manual do aplicativo é só para prévia local por navegador. A configuração padrão desta pasta usa o banco Supabase em Docker. O diretório `dist/` aponta para o projeto Supabase hospedado. Proprietários e administradores podem editar os planos comerciais da empresa na opção **Planos CalcuLar**; o conteúdo fica salvo em `organizations.commercial_plans`. As migrações de leads, filiais e edição de planos foram aplicadas no Supabase local e remoto.

## Importação de taxas

Use **Baixar modelo CSV** ou uma planilha Excel com colunas compatíveis:

`nome, produto, metodo, juros_aa, indice, indice_aa, vigencia`

Produtos: `casa`, `imovel`, `terreno`, `loteamento`, `comercial`. Métodos: `SAC`, `PRICE`, `SACOQ2`, `SACOQ12`, `SAC_INDEXED`, `PRICE_INDEXED`, `CUSTOM`.

## SACOQ Anual 2

SACOQ Anual 2: parcelas crescem mensalmente pela taxa mensal efetiva informada; o índice escolhido corrige o saldo no início do 13º mês e nos aniversários seguintes, com recálculo das parcelas restantes. `SACOQ12`: os juros mensais ficam acumulados no saldo, sem compor as prestações mensais; no 13º mês e nos ciclos anuais seguintes, são capitalizados junto com o índice escolhido e o saldo é reamortizado pelo prazo restante. No vencimento, a simulação liquida o saldo acumulado. Confira os detalhes de arredondamento e de índice do contrato antes de usar em oferta comercial.

## Limites que ainda dependem de configuração/escopo externo

- Ativação de SMTP/SMS para convites automáticos e revisão das URLs de autenticação no domínio final.
- Termos e política de privacidade finais, revisados pelo responsável da empresa.
- Cobrança recorrente, limites efetivos dos planos e ativação automática após configurar um gateway.
- APIs de consulta de CPF, integração Meta Ads, CRMs/ERPs e envio real de propostas a instituições. As estimativas de ITBI e cartório são informadas pela empresa e precisam de atualização conforme cidade, UF e tabela vigente.
- Auditoria comercial e conferência independente das fórmulas antes de produção.

---

## Espelho de Vendas, Reservas Automáticas, Quadra/Lote e Contratos

A migração `supabase/migrations/202612010001_reservations_quadra_lote_contracts.sql` amplia o CalcuLar preservando integralmente as tabelas e dados existentes.

### 1. Tabelas Criadas e Ampliadas

| Tabela | Tipo | Finalidade |
|---|---|---|
| `public.organizations` | Ampliada | Adiciona `default_reservation_hours` (`24`, `36` ou `48`), editável apenas por `owner`/`admin`. |
| `public.developments` | Ampliada | Adiciona `reservation_duration_hours` (`24`, `36` ou `48`, protegido por trigger `owner`/`admin`), `block_label` (ex.: `Quadra`, `Torre`, `Bloco`), `unit_label` (ex.: `Lote`, `Apartamento`, `Casa`) e `whatsapp_number` (contato secundário). |
| `public.units` | Ampliada | Adiciona `quadra`, `lote` (migrados sem perda a partir de `block`/`unit_number` e sincronizados por trigger) e `reserved_until` (`timestamptz`). |
| `public.customers` | Ampliada | Adiciona dados contratuais complementáveis: `cpf`, `rg`, `marital_status`, `profession`, `nationality`, `address`, `city`, `state`, `zip_code`, `spouse_name`, `spouse_cpf`. |
| `public.unit_reservations` | Nova | Registra interesses e reservas enviados pelo Espelho de Vendas ou internamente: dados do cliente, corretor, imobiliária, prazo (`24`/`36`/`48h`), `reserved_at`, `expires_at`, status (`ativa`, `confirmada`, `expirada`, `cancelada`, `convertida_venda`) e responsáveis pelas ações. |
| `public.unit_status_history` | Ampliada | Torna `changed_by` opcional (para eventos automáticos do sistema) e adiciona `actor_label` (`sistema` ou nome/e-mail), `event_type` e `reservation_id`. |
| `public.contract_templates` | Nova | Modelos de contrato por empresa ou por empreendimento com `body_template`, `required_fields` e versionamento. |
| `public.unit_contracts` | Nova | Contratos preenchidos automaticamente, versionados (`version`), vinculados à unidade, reserva, cliente e simulação, com `storage_path` no bucket `contracts`. |

### 2. Fluxo de Solicitação, Conferência do Gestor, Concorrência e Expiração Automática

A migração complementar `supabase/migrations/202612010002_reservation_request_approval_flow.sql` implementa o fluxo em duas etapas com aprovação do gestor:

1. **Solicitação pelo botão "Tenho Interesse" (modal integrado em `disponibilidade.html`):**
   - Ao clicar em **"Tenho Interesse"** em uma unidade disponível no espelho público, abre-se o modal responsivo (com cabeçalho/resumo fixo, rolagem interna e botão **"Solicitar reserva"** fixo no rodapé no celular), exibindo empreendimento, quadra, lote, área e valor de tabela, sem o botão de WhatsApp.
   - O formulário coleta dados do cliente (nome, telefone/WhatsApp, e-mail, CPF e dados contratuais opcionais), corretor/imobiliária (com opção *Corretor autônomo*, telefone da imobiliária e CRECI opcional ou obrigatório por empreendimento), observações, aviso LGPD e aceite obrigatório de veracidade.
   - Ao enviar via RPC controlada `public.submit_reservation_request`, a solicitação é criada com status **`aguardando_confirmacao`**, protocolo único (`RES-AAAA-XXXXXX`), confirmação exibida no próprio modal, e a unidade muda no espelho para **`em_analise`** (bloqueada para novas solicitações, **sem** se tornar reservada ainda).
2. **Acompanhamento seguro por protocolo (`get_reservation_request_status`):**
   - Qualquer solicitante pode consultar a situação em `solicitar-reserva.html?protocolo=RES-...` sem login e **sem exposição de PII de terceiros** (o nome aparece mascarado e CPF/telefone/e-mail são omitidos).
   - Se o gestor devolver para correção, o solicitante vê a mensagem do gestor e pode reenviar os ajustes validando o e-mail cadastrado (`resubmit_returned_reservation_request`).
3. **Conferência e decisão do gestor (`app.html` → `Solicitações e Reservas`):**
   - Badge visível na barra lateral e banner no painel inicial indicam quantas solicitações aguardam análise.
   - Proprietários (`owner`) e administradores (`admin`) podem: **Confirmar** (somente neste momento a unidade passa para **`reservada`** e inicia a contagem de **24, 36 ou 48 horas**), **Devolver para correção** (com mensagem), **Recusar** (com motivo, devolvendo a unidade para `disponivel`), ou **Editar dados evidentes de erro** antes de confirmar.
   - Reservas confirmadas podem ser prorrogadas (+24h/+36h/+48h), canceladas ou convertidas em venda com registro explícito de responsável, data e hora em `unit_status_history`.
4. **Prevenção de duplicidade e expiração automática no servidor:**
   - Índice parcial único `unit_reservations_one_active_per_unit_idx` em `unit_reservations(unit_id) WHERE status IN ('aguardando_confirmacao', 'devolvida_correcao', 'ativa', 'confirmada')` + lock `FOR UPDATE` garantem que dois envios simultâneos resultem em apenas um aceito.
   - A função `public.expire_overdue_unit_reservations()` (agendada via `pg_cron` a cada 5 minutos) expira automaticamente tanto **solicitações pendentes** não analisadas no prazo configurado (**2, 4 ou 12 horas**) quanto **reservas confirmadas** vencidas (**24, 36 ou 48 horas**), devolvendo a unidade para `disponivel` com autor `sistema`.
5. **Proteções do acesso público e LGPD:**
   - Visitantes anônimos (`anon`) não possuem `INSERT` nem `SELECT` direto nas tabelas; todas as operações públicas passam pelas RPCs `SECURITY DEFINER` (`get_public_development_units`, `submit_reservation_request`, `get_reservation_request_status`, `resubmit_returned_reservation_request`).
   - Proteções implementadas: validação do token público do empreendimento (`public_showcase_token`), campo oculto anti-robô (honeypot `p_website`), rate limit por IP/dispositivo na tabela `public.reservation_rate_limits` (máx. 5 envios em 10 minutos), sanitização server-side (`sanitize_plain_text`) e aviso explícito de finalidade/retenção LGPD (dados mantidos apenas enquanto houver relacionamento comercial ou obrigação legal da loteadora, com acesso restrito aos gestores/responsáveis da empresa).

### 3. Campos Variáveis dos Modelos de Contrato

Use variáveis no formato `{{campo}}` nos modelos cadastrados em **Contratos → Modelos de Contrato**:

- **Cliente:** `{{nome_cliente}}`, `{{cpf}}`, `{{rg}}`, `{{estado_civil}}`, `{{profissao}}`, `{{nacionalidade}}`, `{{endereco_cliente}}`, `{{cidade_cliente}}`, `{{uf_cliente}}`, `{{cep_cliente}}`, `{{telefone_cliente}}`, `{{email_cliente}}`, `{{nome_conjuge}}`, `{{cpf_conjuge}}`
- **Empresa e Empreendimento:** `{{empresa}}`, `{{empreendimento}}`, `{{endereco_empreendimento}}`, `{{cidade_empreendimento}}`, `{{uf_empreendimento}}`
- **Unidade:** `{{quadra}}`, `{{lote}}`, `{{unidade_completa}}`, `{{area_m2}}`, `{{area_privativa_m2}}`
- **Valores e Simulação Vinculada:** `{{valor_total}}`, `{{entrada}}`, `{{valor_financiado}}`, `{{parcelas}}`, `{{prazo_meses}}`, `{{taxa_juros}}`, `{{metodo_amortizacao}}`, `{{indice_correcao}}`
- **Intermediação e Datas:** `{{corretor}}`, `{{telefone_corretor}}`, `{{creci_corretor}}`, `{{imobiliaria}}`, `{{data_reserva}}`, `{{data_atual}}`

> **Aviso Jurídico:** Antes da geração, o sistema bloqueia a emissão se algum campo obrigatório estiver ausente e aponta exatamente o que falta. Todo modelo deve ser revisado pelo jurídico da empresa; o CalcuLar apenas preenche automaticamente os dados cadastrados.

### 4. Permissões (RLS Multiempresa) e Supabase Storage

- **Proprietários (`owner`) e Administradores (`admin`):** configuram prazo de reserva (`24h`/`36h`/`48h`), criam/editam modelos de contrato e confirmam, prorrogam, cancelam ou convertem reservas em venda.
- **Corretores (`broker`):** registram interesse/reserva, complementam dados de suas próprias reservas e visualizam apenas as reservas e contratos vinculados ao seu usuário/empresa.
- **Corretores externos / Espelho público (`anon`):** consultam via `get_public_development_units` apenas dados públicos do empreendimento, quadra/lote, valores, status e data de expiração — sem acesso a CPF, telefone, e-mail de compradores ou observações internas.
- **Storage (`contracts`):** bucket privado (`public = false`, limite 20 MB, MIME `application/pdf` e `text/html`), organizado em `<organization_id>/<development_id>/<arquivo>.pdf`, com políticas em `storage.objects` validando `is_org_member` para leitura e `has_org_role` para escrita/exclusão.

### 5. Como Aplicar as Novas Migrações no Supabase

- **Supabase Local (Docker):** `npx supabase migration up --local`
- **Supabase Remoto (Projeto hospedado):**
  1. Via CLI autenticado: `npx supabase db push`
  2. Ou abra o **SQL Editor** do painel Supabase e execute em ordem:
     - `supabase/migrations/202612010001_reservations_quadra_lote_contracts.sql`
     - `supabase/migrations/202612010002_reservation_request_approval_flow.sql`
  3. Confirme que a extensão **`pg_cron`** está habilitada em *Database → Extensions* para que a expiração automática de solicitações pendentes e reservas confirmadas rode no servidor a cada 5 minutos mesmo sem navegadores abertos.
