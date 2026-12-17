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


---

## Documentos Obrigatórios do Cliente na Solicitação de Reserva (Storage Privado & LGPD)

A partir da migração `supabase/migrations/202612040001_reservation_client_documents.sql` e da Edge Function `supabase/functions/client-documents-gateway/index.ts`, o modal **"Tenho Interesse"** do Espelho de Vendas exige o envio dos documentos pessoais do cliente antes de liberar a solicitação de reserva.

### 1. Documentos Obrigatórios Padrão e Configuração por Empreendimento
- Configurados em `public.developments.required_documents_config` (`jsonb`), editável **somente por `owner` e `admin`** (protegido por trigger SQL `developments_guard_docs_config`):
  1. **Documento de identificação (`identidade`):** RG, CPF ou CNH — frente e verso em 1 ou 2 arquivos.
  2. **Comprovante de residência (`comprovante_residencia`):** conta recente emitida há no máximo **90 dias**.
  3. **Comprovante de renda (`comprovante_renda`):** holerite, extrato bancário, IRPF, pró-labore ou equivalente — múltiplos arquivos permitidos (padrão: até 5).
- **Opções configuráveis por empreendimento:** documentos extras (`estado_civil`, `fgts_extrato` ou personalizado `outro`), suporte a **Cônjuge / 2º Comprador / Renda composta** (`allow_co_buyer_docs`, desligado por padrão), limite por arquivo (padrão `10 MB`), limite total por solicitação (padrão `35 MB`) e prazo de retenção LGPD (`retention_days_closed`, padrão `30 dias`).

### 2. Tabelas no Banco de Dados e RLS
- **`public.reservation_documents`:** vincula cada documento à `organization_id`, `development_id`, `unit_id`, `reservation_id` e `customer_id`, com suporte a múltiplos compradores (`buyer_slot` 1..4), tipo/lado, `storage_path`, MIME real, tamanho, verificação de assinatura binária (`magic_bytes_verified`), status de conferência (`pendente`, `conferido`, `ilegivel`, `incorreto`, `substituido`, `excluido`), observação, responsável pela conferência e prazo de retenção (`retention_expires_at`).
- **`public.reservation_document_audit_logs`:** trilha de auditoria LGPD (quem enviou, visualizou, baixou, conferiu, devolveu, reenviou ou excluiu cada documento, com data/hora e responsável — **sem gravar conteúdo ou dados pessoais sensíveis nos logs**).
- **Isolamento multiempresa (RLS):** `anon` tem todos os privilégios revogados nas duas tabelas. Usuários autenticados acessam apenas registros da própria empresa conforme papel (`owner`/`admin`/`manager`/`viewer`; `broker` visualiza apenas documentos das próprias reservas).

### 3. Bucket Privado `client-documents` e Gateway Seguro (`client-documents-gateway`)
- **Bucket privado exclusivo:** `client-documents` (`public = false`, limite `10 MB`, MIME restrito a `application/pdf`, `image/jpeg`, `image/png`), separado do bucket `unit-images` e do bucket `contracts`.
- **Estrutura de caminho sem PII:** `<organization_id>/<development_id>/<session_ou_reservation_id>/<uuid>.<ext>` (nunca usa nome ou CPF do cliente no caminho).
- **Zero acesso público/anônimo no Storage:** visitantes não autenticados não têm permissão de `SELECT`, `INSERT`, `UPDATE` ou `DELETE` no bucket.
- **Upload controlado via Edge Function (`client-documents-gateway`):**
  1. `create_upload_url`: valida link público (`showcase_token`), situação da unidade (`disponivel`) ou protocolo (`devolvida_correcao`), rate limit por IP/dispositivo, honeypot, tipo/tamanho e gera **Signed Upload URL** de curta duração no servidor.
  2. `verify_uploaded_file`: valida os **magic bytes reais** do arquivo no servidor (`%PDF-`, JPEG `FF D8 FF`, PNG `89 50 4E 47`) e rejeita/remove imediatamente executáveis (`MZ`, `ELF`, scripts/HTML disfarçados).
  3. `delete_staged_file`: permite remover/substituir apenas arquivos ainda não enviados (`is_committed = false`) mediante segredo de sessão (`session_secret`). Após envio definitivo, anônimos não podem listar, ler, baixar, substituir nem apagar nenhum documento.
  4. `create_signed_view_url`: exige JWT autenticado autorizado da mesma empresa, grava o acesso (`viewed`/`downloaded`) em `reservation_document_audit_logs` e emite **Signed URL temporária de 120 segundos**.

### 4. Fluxo de Conferência, Devolução Seletiva, Confirmação e Contratos
- No painel do gestor (**Solicitações e Reservas → 📎 Docs**), `owner`/`admin` visualizam imagens e PDFs dentro do sistema, baixam com auditoria e marcam cada arquivo como **Conferido**, **Ilegível** ou **Incorreto** com observação.
- Ao **devolver para correção**, o gestor seleciona quais documentos devem ser reenviados; pelo acompanhamento de protocolo (`solicitar-reserva.html`), o solicitante reenvia **apenas os documentos sinalizados**, sem refazer o formulário inteiro.
- A **confirmação da reserva** exige todos os documentos obrigatórios marcados como **Conferido** (salvo decisão explícita do gestor com justificativa registrada no histórico).
- Os documentos permanecem vinculados ao cliente e à reserva na aba **Contratos** (sem OCR automático).

### 5. Política de Retenção LGPD e Pendências Externas
- **Arquivos órfãos:** uploads não concluídos (`is_committed = false`) são removidos automaticamente após `orphan_cleanup_hours` (padrão `24h`) pela rotina `public.cleanup_orphan_and_expired_documents()` agendada via `pg_cron`.
- **Solicitações encerradas:** documentos de solicitações `recusada`, `expirada` ou `cancelada` recebem `retention_expires_at` conforme `retention_days_closed` (padrão `30 dias`) e são expurgados automaticamente. O gestor também pode excluir documentos manualmente com registro do motivo.
- **Verificação de malware dedicada (pendência registrada):** o sistema já valida extensão, MIME e **magic bytes reais** no navegador e no servidor, rejeitando executáveis/scripts. Caso a operação exija escaneamento antivírus/antimalware por assinatura (ex.: ClamAV / serviço externo de AV), recomenda-se integrar um webhook de varredura assíncrona na Edge Function `client-documents-gateway`.

### 6. Como Aplicar no Supabase Remoto
1. Aplique a migração `supabase/migrations/202612020001_qa_security_hardening_and_locks.sql` (caso ainda não aplicada) e em seguida `supabase/migrations/202612040001_reservation_client_documents.sql` no SQL Editor do projeto Supabase (ou via `npx supabase db push`).
2. Faça deploy da Edge Function controlada:
   ```bash
   npx supabase functions deploy client-documents-gateway --no-verify-jwt
   ```
   *(A função valida internamente o JWT do usuário nas rotas autenticadas `create_signed_view_url` / `delete_document_object` e o `showcase_token` + rate limit nas rotas públicas controladas.)*
3. Configure o segredo opcional `CRON_SECRET` (`npx supabase secrets set CRON_SECRET=<valor-aleatorio>`) caso deseje acionar `run_retention_purge` via cron HTTP externo além do `pg_cron`.


---

## Módulo de Marketing e Mídias dos Empreendimentos

A partir da migração `supabase/migrations/202612040002_development_media_marketing.sql` e da Edge Function `supabase/functions/development-media-gateway/index.ts`, o CalcuLar oferece uma central completa de marketing e materiais de divulgação por empreendimento.

### 1. Estrutura de Navegação e Permissões
- **Configuração → Empreendimentos (`owner` e `admin`):** tanto na criação quanto na edição do empreendimento há a seção **"📣 Marketing e Mídias"** para preencher descrição comercial, lista editável de diferenciais/infraestrutura, localização e pontos de referência, observações para corretores, link de vídeo externo (YouTube/Vimeo/Google Drive), link do tour virtual, e realizar upload/edição/substituição/reordenação (drag-and-drop e setas)/definição de capa/exclusão de arquivos.
- **Operação → Mídias (`owner`, `admin`, `manager`, `broker`, `viewer`):** tela focada em consulta, visualização (galeria com lightbox e navegação, player de vídeo / embed externo, visualizador de PDF no sistema), download individual ou em **arquivo ZIP** (todas as fotos ou todos os materiais) e compartilhamento via link assinado ou WhatsApp/Web Share no celular. Corretores e demais papéis não veem nem possuem permissão de edição/upload/exclusão.

### 2. Tabelas, Colunas e Restrições
- **`public.developments` (reaproveitando `description` e `address`):** adiciona `marketing_highlights` (`jsonb`), `location_references`, `broker_notes`, `external_video_url`, `virtual_tour_url`, `expose_public_media` (`boolean`, padrão `false` — desligada por padrão) e `media_share_ttl_hours` (`integer`, 1..720h, padrão `72h`).
- **`public.development_media`:** vinculada a `organization_id` e `development_id`, com `category` (`fotos`, `videos`, `apresentacoes`, `folders_books`, `tabelas_plantas`, `outros_documentos`), `title`, `description`, `storage_bucket` (`development-media`), `storage_path`, `thumbnail_path`, `original_filename`, `mime_type`, `file_size_bytes`, `external_url`, `display_order`, `is_cover` (índice único parcial garantindo no máximo 1 capa ativa por empreendimento), `is_public` (padrão `false`), `status` (`ativa`/`arquivada`), autoria e timestamps.
- **RLS multiempresa:** `anon` sem privilégios. `SELECT` liberado para membros autenticados da mesma empresa (`is_org_member`); `INSERT`, `UPDATE` e `DELETE` restritos a `owner` e `admin` da mesma empresa.

### 3. Bucket Privado Exclusivo `development-media`, Limites e Sem Órfãos
- **Bucket separado:** `development-media` (`public = false`), completamente isolado de `unit-images`, `contracts` e `client-documents` (documentos pessoais de clientes nunca entram neste bucket).
- **Caminho padronizado:** `<organization_id>/<development_id>/<uuid>.<ext>` (e miniaturas em `<organization_id>/<development_id>/thumbs/<uuid>.jpg`).
- **Limites e formatos aceitos (validados por MIME e magic bytes no navegador e na Edge Function):**
  - **Imagens (`JPG`, `JPEG`, `PNG`, `WEBP`):** até **10 MB**, com redimensionamento/compactação automática acima de 1920px e geração de miniatura leve (480px) no navegador antes do envio.
  - **Apresentações e documentos (`PDF`, `PPT`, `PPTX`):** até **50 MB**.
  - **Vídeos (`MP4`, `MOV`):** até **50 MB** (conforme limite padrão do bucket Supabase; vídeos maiores exibem orientação para uso do campo de **link de vídeo externo** YouTube/Vimeo/Drive).
- **Compartilhamento seguro:** links compartilhados por corretores são gerados como **Signed URLs** pela Edge Function `development-media-gateway` com validade configurável (`media_share_ttl_hours`), sem expor o bucket publicamente.
- **Exposição opcional no Espelho Público:** desligada por padrão (`expose_public_media = false`). Quando ativada por `owner`/`admin` em um empreendimento, apenas itens marcados explicitamente como **Pública (`is_public = true`)** são exibidos no link público do espelho via URLs temporárias controladas.
- **Zero arquivos órfãos e preservação no arquivamento:** ao excluir uma mídia, o trigger SQL `development_media_cleanup_storage` e a ação `delete_media_with_storage` apagam o arquivo principal e sua miniatura no Storage. Ao arquivar um empreendimento (`archived = true`), todas as mídias são preservadas.

### 4. Como Aplicar no Supabase Remoto
1. Aplique a migração `supabase/migrations/202612040002_development_media_marketing.sql` no SQL Editor do projeto Supabase (ou via `npx supabase db push`).
2. Publique a Edge Function de mídias:
   ```bash
   npx supabase functions deploy development-media-gateway --no-verify-jwt
   ```


---

## Módulo Financeiro e Contábil — Fase 1 (Fundação Financeira, Centros de Custo e Contas a Pagar)

### 1. Estrutura de Banco de Dados (`supabase/migrations/202612040003_financial_phase1_foundation_and_payables.sql`)
- **Precisão monetária e arredondamento:** todos os campos financeiros utilizam `numeric(14,2)` (nunca ponto flutuante) com arredondamento **HALF_UP** em 2 casas decimais (`ROUND(x, 2)` no Postgres e `roundMoneyHalfUp` no front-end). Em parcelamentos e rateios, eventuais centavos residuais são absorvidos na última parcela/linha garantindo soma exata ao centavo.
- **Tabelas criadas (todas multiempresa com `organization_id`, FKs compostas `(organization_id, id)` e RLS):**
  - `financial_chart_of_accounts` — Plano de contas hierárquico editável (com seed padrão para construtoras/incorporadoras/loteadoras, grupo DRE e código de exportação contábil).
  - `cost_centers` — Centros de custo hierárquicos (`empresa`, `empreendimento`, `obra`, `etapa`, `administrativo`, `comercial_marketing`, `financeiro`), com vínculo opcional a `developments` sem duplicar dados. Trigger `BEFORE DELETE` bloqueia exclusão se houver lançamentos ou subcentros (exigindo arquivamento).
  - `suppliers` — Fornecedores PF/PJ com CPF/CNPJ, contatos, dados bancários e chave Pix.
  - `bank_accounts` — Contas bancárias multiempresa com titularidade configurável (`matriz`, `spe`, `empreendimento`) e finalidade (`recebimento`, `pagamento`, `ambos`). **Nenhuma credencial, token ou certificado bancário é armazenado nestas tabelas.**
  - `accounts_payable` — Contas a pagar com fornecedor, categoria, centro de custo, empreendimento opcional, vencimento, competência, parcelamento, recorrência, aprovação opcional (`nao_requerida`, `pendente`, `aprovada`, `rejeitada`) e situações (`aberta`, `vencida`, `parcialmente_paga`, `paga`, `cancelada`). Trigger bloqueia exclusão física de lançamentos pagos, parcialmente pagos ou conciliados.
  - `payable_allocations` — Rateios de despesa entre múltiplos centros de custo/empreendimentos com validação transacional (`save_payable_allocations`) exigindo soma exata de `100%`.
  - `payable_payments` — Baixas integrais ou parciais com juros, multa, desconto, total líquido e conta bancária. Trigger impede `DELETE` físico (somente estorno com justificativa via `reverse_payable_payment`) e sincroniza `amount_paid` e `status` automaticamente.
  - `payable_attachments` — Metadados de anexos privados (nota fiscal, boleto, comprovante).
  - `financial_audit_logs` — **Trilha de auditoria imutável** (`BEFORE UPDATE OR DELETE` bloqueado por trigger).

### 2. Permissões e Segurança (RLS + LGPD)
- Adicionado o papel **`financial` (Financeiro)** em `organization_members.role`, além da flag opcional `financial_access_override` (controlada apenas por `owner`/`admin`).
- **Matriz de acesso:**
  - `owner` / `admin`: configuram plano de contas, centros de custo, contas bancárias, regras de aprovação/fiscais, aprovam despesas e operam o financeiro.
  - `financial`: opera contas a pagar, fornecedores, pagamentos, anexos e relatórios; não altera cadastros estruturais administrativos.
  - `broker` / `viewer` / `manager`: sem acesso aos dados financeiros por padrão (RLS bloqueia leitura e escrita), salvo concessão explícita de `financial_access_override`.

### 3. Anexos Privados (`finance-attachments` + `finance-attachments-gateway`)
- Bucket privado `finance-attachments`, organizado por `<organization_id>/payables/<payable_id>/...`, com limite de **15 MB** e MIME restrito a PDF, JPG, PNG, WEBP e XML.
- A Edge Function `supabase/functions/finance-attachments-gateway/index.ts` valida JWT, permissão financeira na organização, assinatura binária (**magic bytes** contra spoofing/executáveis/HTML/SVG) e gera **URLs assinadas de 120 segundos** para visualização/download.

### 4. Rotinas Agendadas (`pg_cron`)
- `refresh_overdue_accounts_payable()` — executada diariamente às 06:00 UTC (03:00 Brasília) para marcar títulos vencidos em aberto como `vencida`.
- `generate_due_recurring_payables()` — executada diariamente às 06:15 UTC para gerar próximas ocorrências recorrentes dentro da janela de 30 dias (clonando rateios automaticamente).

### 5. Como Aplicar a Fase 1 no Supabase Remoto
1. Aplique a migração `supabase/migrations/202612040003_financial_phase1_foundation_and_payables.sql` no SQL Editor do projeto Supabase (ou via `npx supabase db push`).
2. Publique a Edge Function de anexos financeiros:
   ```bash
   npx supabase functions deploy finance-attachments-gateway
   ```
3. (Opcional) No primeiro acesso da empresa em **Financeiro → Cadastros financeiros**, clique em **Carregar plano padrão** e **Criar estrutura padrão** para inicializar o plano de contas e centros de custo de incorporadora/loteadora.


---

## Módulo Financeiro e Contábil — Fase 2 (Contas a Vencer, Fluxo de Caixa e Alertas)

### 1. Estrutura de Banco de Dados (`supabase/migrations/202612040004_financial_phase2_cashflow_and_alerts.sql`)
- `accounts_receivable` — Base consolidada de contas a receber (reaproveitada diretamente pelos Contratos e Boletos na Fase 3, sem duplicação), com `numeric(14,2)`, vínculo opcional a `customers`, `developments`, `units`, `unit_contracts`, `cost_centers`, `financial_chart_of_accounts` e `bank_accounts`, além de trigger impedindo exclusão física de recebimentos baixados ou conciliados.
- `financial_alert_settings` — Configuração por empresa de antecedência de alertas em dias (`days_before_due`, ex.: `[15, 7, 3, 1, 0]`), alertas de atraso, alertas de saldo projetado negativo, canais (`in_app`, `email`, `whatsapp`) e destinatários.
- `financial_alerts` — Alertas financeiros **idempotentes** (restrição `unique (organization_id, alert_key)` evita duplicação), com severidade (`info`, `warning`, `critical`), situação (`nao_lido`, `lido`, `resolvido`) e carimbos de despacho externo.
- **Rotinas agendadas (`pg_cron`):** `refresh_overdue_accounts_receivable()` e `generate_financial_due_alerts(null)` agendadas diariamente às 07:00 UTC (04:00 Brasília).

### 2. Edge Function de Despacho de Alertas (`supabase/functions/finance-alerts-dispatcher/index.ts`)
- Gera os alertas pendentes via RPC e, **quando os Secrets opcionais estiverem configurados no Supabase** (`RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `WHATSAPP_WEBHOOK_URL`, `WHATSAPP_WEBHOOK_TOKEN`, `FINANCE_CRON_SECRET`), despacha notificações externas por e-mail/WhatsApp sem expor credenciais no cliente.

### 3. Funcionalidades Entregues na Interface (`Financeiro → Contas a vencer e Fluxo`)
- **Painel de Vencimentos:** 5 cartões clicáveis (**Vencidas**, **Vence Hoje**, **Próximos 7 dias**, **Próximos 15 dias**, **Próximos 30 dias**) com saldo líquido, saídas e entradas + gráfico horizontal SVG responsivo + lista consolidada de Contas a Pagar e a Receber com baixa rápida e lembrete via WhatsApp.
- **Fluxo de Caixa Projetado:** agrupamento por **Dia, Semana ou Mês**, horizonte configurável (`30` a `365` dias), filtros por conta bancária, empreendimento e centro de custo, **gráfico SVG responsivo** (Entradas vs Saídas + linha de Saldo Acumulado), alerta automático de descoberto (saldo negativo projetado) e exportação CSV, Excel e PDF.
- **Central de Alertas:** listagem filtrável (`Não lidos`, `Todos`, `Resolvidos`), ações de marcar como lido/resolver/enviar WhatsApp ou e-mail e painel de configuração de antecedência por empresa.
- **Integração com Centros de Custo (Fase 1):** o relatório por centro de custo agora consolida também as **receitas** de `accounts_receivable` no cálculo do Resultado (Receitas − Despesas).

### 4. Como Aplicar a Fase 2 no Supabase Remoto
1. Aplique `supabase/migrations/202612040004_financial_phase2_cashflow_and_alerts.sql` após a migração da Fase 1.
2. Publique a Edge Function de alertas:
   ```bash
   npx supabase functions deploy finance-alerts-dispatcher
   ```
3. (Opcional, para disparo automático por e-mail/WhatsApp) Configure os Secrets no projeto Supabase: `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `WHATSAPP_WEBHOOK_URL`, `WHATSAPP_WEBHOOK_TOKEN` e `FINANCE_CRON_SECRET`.


---

## Módulo Financeiro e Contábil — Fase 3 (Contas a Receber, Boletos Integrados, CNAB 240/400 e Conciliação OFX)

### 1. Arquitetura de Adaptadores Bancários (`BankBoletoAdapter`)
- Interface única definida em `supabase/functions/_shared/bank-adapters/types.ts` e registrada em `supabase/functions/_shared/bank-adapters/registry.ts`.
- **Conectores implementados (endpoints confirmados nas documentações oficiais):**
  - **Banco do Brasil (`bb` — API Cobranças v2):** OAuth2 `client_credentials` (`oauth.sandbox.bb.com.br` / `oauth.bb.com.br`) + `?gw-dev-app-key=...` + Pix híbrido (`indicadorPix: "S"`).
  - **Banco Inter (`inter` — API Cobrança v3):** mTLS obrigatório (`Deno.createHttpClient({ cert, key })`) + OAuth2 (`/oauth/v2/token`) + `POST /cobranca/v3/cobrancas` (assíncrono com Pix híbrido).
  - **Asaas (`asaas` — API v3):** Header `access_token` (`api-sandbox.asaas.com/v3` / `api.asaas.com/v3`), criação de pagador/cobrança, linha digitável, Pix QR Code e verificação de webhook via `asaas-access-token`.
  - **Itaú (`itau` — Bolecode / Cobrança v2):** Estrutura mTLS preparada; **pendência registrada:** as URLs de gateway e o contrato final do JSON são provisionados individualmente após aprovação do app no Portal Itaú for Developers (informados nos Secrets `BANK_ITAU_<REF>_TOKEN_URL`, `_API_BASE_URL`, `_MTLS_CERT_PEM`, `_MTLS_KEY_PEM`).
  - **CNAB 240 / 400 (`cnab240`, `cnab400`):** Gerador FEBRABAN de remessa `.rem` (linhas fixas de 240 colunas) e leitor de retorno `.ret` para bancos tradicionais sem API ativa.
  - **Sandbox Simulado (`sandbox_sim`):** Emissão 100% segura para testes locais/homologação sem gerar boletos reais.

### 2. Como Adicionar um Novo Banco (ex.: Sicoob, Sicredi, Bradesco, Santander)
1. Adicione o código do provedor ao `BankProviderCode` em `supabase/functions/_shared/bank-adapters/types.ts` e na constraint `check (provider in (...))` de `bank_integrations` / `boletos`.
2. Crie um objeto implementando `BankBoletoAdapter` (`issueBoleto`, `queryBoleto`, `cancelBoleto` e opcionalmente `parseAndVerifyWebhook`) lendo segredos exclusivamente via `Deno.env.get(normalizeSecretPrefix(provider, cfg.secret_ref) + '_...')`.
3. Registre o conector no mapa de `getBankAdapter(...)` em `supabase/functions/_shared/bank-adapters/registry.ts` e adicione o rótulo em `PROVIDER_LABELS` de `finance-boletos.js`.

### 3. Segurança Bancária e Idempotência
- **Zero credenciais no navegador ou no banco público:** `bank_integrations` armazena apenas `secret_ref` (ex.: `MATRIZ_BB_SBX`). Os segredos reais ficam exclusivamente nos **Secrets do Supabase** (padrão `BANK_<PROVEDOR>_<SECRET_REF>_CLIENT_ID`, `_CLIENT_SECRET`, `_APP_KEY`, `_API_KEY`, `_MTLS_CERT_PEM`, `_MTLS_KEY_PEM`, `_WEBHOOK_TOKEN` / `_WEBHOOK_SECRET`).
- **Webhooks idempotentes:** `bank-boleto-webhook` valida assinatura HMAC-SHA256 ou token do provedor e chama `rpc/process_boleto_webhook_event`, que usa `unique (organization_id, idempotency_key)` em `boleto_events` — receber duas vezes a mesma notificação nunca baixa duas vezes a parcela.
- **Falhas e alertas:** erros de comunicação bancária são registrados (sanitizados) em `boleto_events` e disparam alerta crítico ao gestor em `financial_alerts`.

### 4. Como Aplicar a Fase 3 no Supabase Remoto
1. Aplique `supabase/migrations/202612040005_financial_phase3_receivables_boletos_conciliation.sql`.
2. Publique as duas Edge Functions:
   ```bash
   npx supabase functions deploy bank-boleto-gateway
   npx supabase functions deploy bank-boleto-webhook --no-verify-jwt
   ```
3. Configure os Secrets correspondentes aos bancos homologados em Sandbox antes de ativar produção.


---

## Módulo Financeiro e Contábil — Fase 4 (DIMOB)

### 1. Legislação e Leiaute Utilizados
- **Base legal:** Instrução Normativa RFB nº 1.115/2010 e especificações do PGD DIMOB (`IN RFB nº 1.115/2010 · PGD DIMOB Posicional v2.x`).
- **Registros gerados e validados:**
  - `DIMOB` (Header — 374 bytes), `R01` (Dados Iniciais da Matriz — 270 bytes), `R02` (Locação com valores mensais Jan–Dez — 799 bytes), `R03` (Construção, Incorporação e Loteamento / Venda Própria — 247 bytes), `R04` (Intermediação de Venda de Terceiros — 321 bytes) e `T9` (Encerramento — 102 bytes).
- **Aviso obrigatório:** O CalcuLar auxilia na organização, conferência, validação de pendências e geração do arquivo, **mas não substitui o contador**. O arquivo deve ser importado, validado no PGD DIMOB oficial da Receita Federal e transmitido pelo contador ou responsável legal.

### 2. Banco de Dados (`supabase/migrations/202612040006_financial_phase4_dimob.sql`)
- Complementos em `organizations` (`responsible_cpf`, `fiscal_address`, `fiscal_city_code`, `fiscal_uf`, `fiscal_zip_code`) e `units` (`property_registration`, `property_address`, `property_zip_code`, `property_type_dimob`).
- `dimob_operations` — operações revisadas por ano-calendário (`R02`, `R03`, `R04`), com justificativa obrigatória para ajustes manuais.
- `dimob_declarations` — **histórico imutável** de declarações geradas (trigger `BEFORE UPDATE OR DELETE` impede sobrescrever ou excluir versões anteriores), gravando ano, versão, leiaute, totais, usuário, data/hora e hash SHA-256.



---

## Módulo Financeiro e Contábil — Fase 5 (EFD-Contribuições / SPED PIS/COFINS)

### 1. Legislação e Leiaute Utilizados
- **Base oficial:** Guia Prático da EFD-Contribuições (Receita Federal) — **Leiaute `COD_VER 006`** (v1.35+, válido a partir de 01/01/2020 e vigente).
- **Blocos e registros gerados e conferidos:**
  - **Bloco `0` (Abertura e Cadastros):** `0000` (abertura com `COD_VER 006`, tipo original/retificadora, CNPJ, UF e código IBGE 7 dígitos), `0001`, `0100` (contador — opcional), `0110` (regimes de apuração `COD_INC_TRIB` e `IND_REG_CUM`), `0140` (estabelecimento), `0500` (plano de contas referenciado), `0990`.
  - **Bloco `F` (Demais Documentos e Operações — Atividade Imobiliária):** `F001`, `F010`, **`F200`** (Operações da Atividade Imobiliária — unidade vendida, empreendimento, CPF/CNPJ comprador, contrato, receita acumulada, receita recebida no período, CST, BC, alíquotas e valores de PIS/COFINS), **`F100`** (Demais Documentos e Operações Geradoras de Contribuição e Créditos — inclusive via **importação de XML de NF-e e NFS-e**), `F990`.
  - **Bloco `M` (Apuração de PIS/PASEP e COFINS):** `M001`, `M100`/`M105` (créditos de PIS — Lucro Real), `M200`/`M205`/`M210` (consolidação, DARF e detalhamento PIS), `M500`/`M505` (créditos de COFINS — Lucro Real), `M600`/`M605`/`M610` (consolidação, DARF e detalhamento COFINS), `M990`.
  - **Blocos `A`, `C`, `D`, `I`, `P`, `1`:** abertos e encerrados sem movimento (`|X001|1|` e `|X990|2|`).
  - **Bloco `9` (Controle e Encerramento):** `9001`, `9900` (contagem exata por tipo de registro), `9990` e `9999` (contagem total de linhas conferida automaticamente antes da exportação).

### 2. Escopo Coberto e Limites Declarados
- **Coberto:**
  - **Lucro Presumido (Regime Cumulativo — `COD_INC_TRIB = 2`):** alíquotas padrão PIS `0,65%` (DARF `8109`) e COFINS `3,00%` (DARF `2172`), regimes de caixa (`IND_REG_CUM = 1`) ou competência (`IND_REG_CUM = 2`), parametrizáveis por empresa e operação.
  - **Lucro Real (Regime Não Cumulativo básico — `COD_INC_TRIB = 1`):** alíquotas padrão PIS `1,65%` (DARF `6912`) e COFINS `7,60%` (DARF `5856`), com escrituração de receitas (`F200`/`F100`) e créditos básicos de insumos/NF-e/NFS-e (`F100` → `M100`/`M105` e `M500`/`M505`).
- **Fora de escopo nesta versão (exigem revisão/complemento no sistema contábil do contador):**
  - Registros `F205` (Custo Incorrido de Unidade Imobiliária) e `F210` (Custo Orçado de Unidade Imobiliária) no Lucro Real;
  - Rateio proporcional de créditos em incidência mista (`0111`);
  - Escrituração detalhada item a item de NF-e/CT-e/NFS-e nos blocos `A`, `C` e `D`;
  - Apuração unificada específica do **RET — Patrimônio de Afetação** (DARF `4095` / `1068` sobre 4% ou 1%) e **Simples Nacional** (dispensado de entrega da EFD-Contribuições pela IN RFB nº 1.252/2012 — o sistema exibe alerta informativo).
- **Aviso obrigatório:** O arquivo `.txt` gerado pelo CalcuLar é um **auxiliar de escrituração e conferência**. **Não substitui o contador** e deve obrigatoriamente ser importado, validado e assinado no **PVA oficial da EFD-Contribuições (SPED / Receita Federal)** antes da transmissão.

### 3. Banco de Dados (`supabase/migrations/202612040007_financial_phase5_efd_contribuicoes.sql`)
- `efd_fiscal_configs` — parâmetros fiscais SPED por empresa (`cod_inc_trib`, `ind_reg_cum`, código IBGE 7 dígitos, CST/alíquotas padrão, códigos DARF e dados opcionais do contador para registro `0100`).
- `efd_operations` — operações mensais (`F200` / `F100`), com importação direta dos recebimentos/contratos do CalcuLar, importação de XML NF-e/NFS-e e edição manual auditável.
- `efd_declarations` — **histórico imutável por competência (`YYYY-MM`)** com versão sequencial, hash SHA-256, totais de PIS/COFINS, usuário e data/hora (`BEFORE UPDATE OR DELETE` bloqueado por trigger).

### 4. Como Aplicar a Fase 5 no Supabase Remoto
1. Aplique `supabase/migrations/202612040007_financial_phase5_efd_contribuicoes.sql` após as migrações das Fases 1 a 4 (ou via `npx supabase db push`).
2. Na tela **Financeiro → Fiscal e contábil → aba EFD-Contribuições**, configure o código IBGE (7 dígitos), o regime (`COD_INC_TRIB`) e os parâmetros padrão antes da primeira geração.



---

## Módulo CRM Imobiliário — Fase 1 (Funil Editável, Kanban/Lista, Importação, Tarefas, Tags e LGPD)

### 1. Reaproveitamento do Esquema Existente (`supabase/migrations/202612080001_crm_phase1_funnels_leads_tasks.sql`)
- **Entidade única sem duplicação:** o CRM **estende `public.customers`** (já conectada a `simulations`, `unit_reservations`, `unit_contracts` e `accounts_receivable`), adicionando telefone normalizado (`phone_normalized` com DDI/DDD), vínculo de funil/etapa (`funnel_id`, `stage_id`, `stage_entered_at`), responsável (`assigned_to`), empreendimento/unidade de interesse, valor estimado, origem/campanha/UTMs, tags, campos personalizados (`custom_fields`) e controle LGPD (`lgpd_legal_basis`, `lgpd_consent_at`, `opt_in_whatsapp`, `opt_out_at`).
- **Novas tabelas CRM (todas multiempresa com `organization_id`, índices para alto volume e RLS):**
  - `crm_funnels` — múltiplos funis por empresa (funil padrão geral e funis por empreendimento);
  - `crm_funnel_stages` — etapas editáveis (padrão imobiliário de **10 etapas**: Novo lead → Primeiro contato → Qualificado → Visita agendada → Visita realizada → Simulação / Proposta enviada → Reserva solicitada → Negociação e documentação → Contrato assinado (Ganho) → Perdido);
  - `crm_lead_stage_history` — **histórico imutável** de movimentação de etapas (trigger bloqueia `UPDATE`/`DELETE`);
  - `crm_lead_activities` — tarefas, ligações, agendamentos de visita, anotações e linha do tempo unificada por lead;
  - `crm_tags` e `crm_custom_field_defs` — tags e campos personalizados por empresa;
  - `crm_audit_logs` — **trilha de auditoria imutável** de ações CRM e LGPD (sem gravar conteúdo de mensagens).

### 2. Funcionalidades Entregues na Fase 1 (`crm-core.js` + `Operação → 🎯 CRM / Funil`)
- **Kanban + Lista Paginada + Agenda de Tarefas/Visitas:** arrastar e soltar no computador, botão `⇄ Mover` no celular, paginação de 50/página na lista e limite incremental por coluna no Kanban para manter fluidez com milhares de leads.
- **Regras do Funil:** confirmação obrigatória ao encerrar como **Ganho** ou **Perdido** (com motivo obrigatório de perda), sem alterar automaticamente o status de unidades no Espelho de Vendas.
- **Deduplicação automática (`upsert_crm_lead`):** detecta duplicados por telefone normalizado (DDI/DDD) ou e-mail na mesma empresa, unificando o cadastro e registrando a nova interação na linha do tempo.
- **Importação e Exportação:** importação em lote `.xlsx`/`.xls`/`.csv` com mapeamento de colunas, prévia e deduplicação automática; exportação CSV e Excel.
- **Integração com `Clientes e leads`:** mesma base `customers`, botão `🎯 CRM` em cada cliente e conversão de leads do formulário público (`inbound_leads`) passando pelo motor de deduplicação.
- **Permissões e LGPD:** `owner`/`admin` configuram funis, etapas e anonimização LGPD; `manager` acompanha toda a equipe e exporta dossiê LGPD (JSON); `broker` vê e opera apenas os próprios leads/tarefas (`RLS` + filtro); `viewer` somente leitura.

### 3. Como Testar Localmente e Aplicar em Produção
- **Teste local (sandbox seguro, sem tocar em produção):** rode `node server.js` e acesse `http://127.0.0.1:8787/app.html?dev=1` (menu **Operação → 🎯 CRM / Funil**). Os dados fictícios de teste estão marcados com `(Teste)`.
- **Produção (somente após sua aprovação explícita):** aplique `supabase/migrations/202612080001_crm_phase1_funnels_leads_tasks.sql` no projeto Supabase após as migrações anteriores.



---

## Módulo CRM Imobiliário — Fase 2 (Integrações Meta OAuth, Webhook Lead Ads e Distribuição de Leads)

### 1. Arquitetura de Segurança e Banco (`supabase/migrations/202612090001_crm_phase2_integrations_meta_distribution.sql`)
- **`crm_integrations`:** metadados das conexões por empresa (`whatsapp_cloud`, `facebook_instagram`, `meta_lead_ads`), status (`disconnected`, `connected`, `attention`, `expired`), versão da Graph API (`v22.0`), validade do token e última sincronização. **Nunca armazena tokens em texto puro.**
- **`crm_integration_secrets`:** cofre servidor-only com `REVOKE ALL FROM public, anon, authenticated` (acesso exclusivo via `service_role` nas Edge Functions), guardando tokens criptografados em **AES-256-GCM** (`CRM_SECRETS_ENCRYPTION_KEY`).
- **`crm_channel_routes`:** mapeia formulários Lead Ads (`form_id`), páginas do Facebook (`page_id`), contas Instagram e números de WhatsApp para funil, etapa inicial, empreendimento e tags padrão.
- **`crm_distribution_rules` e `crm_broker_availability`:** regras de distribuição automática (**Rodízio**, **Por empreendimento**, **Por disponibilidade e limite diário**) e **SLA de primeira resposta** com seleção atômica (`pick_next_crm_assignee` com `FOR UPDATE`).
- **`crm_webhook_events` e `crm_integration_alerts`:** controle estrito de **idempotência** (`unique (provider, external_event_id)`), validação de assinatura e logs técnicos **sem dados pessoais (PII)** nem conteúdo de mensagens, além de alertas ao administrador quando um token expira ou uma chamada falha.

### 2. Edge Functions Oficiais da Meta
- **`supabase/functions/meta-crm-oauth/index.ts`:** fluxo OAuth (Login do Facebook para Empresas + Embedded Signup v4/v5) com `state` assinado por HMAC-SHA256 contra CSRF, troca por token de longa duração no servidor, assinatura de página, teste de conexão e desconexão segura.
- **`supabase/functions/meta-crm-webhook/index.ts`:**
  - `GET`: responde ao desafio oficial da Meta (`hub.mode`, `hub.verify_token`, `hub.challenge`);
  - `POST`: valida obrigatoriamente `X-Hub-Signature-256` em tempo constante com `META_APP_SECRET`, aplica rate limit, responde rápido (`200 OK`) e processa `leadgen` em segundo plano (`EdgeRuntime.waitUntil`), consultando os dados completos na Graph API (`GET /v22.0/{leadgen_id}`) e executando `ingest_meta_leadgen_event` (idempotente + deduplicação + rodízio de corretores).

### 3. Secrets Necessários no Supabase (Somente Servidor — Nunca no Navegador)
- `META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `CRM_SECRETS_ENCRYPTION_KEY` e (opcional para Embedded Signup/Coexistence) `META_EMBEDDED_SIGNUP_CONFIG_ID`.
- **Deploy (somente quando autorizado para produção):**
  ```bash
  npx supabase functions deploy meta-crm-oauth
  npx supabase functions deploy meta-crm-webhook --no-verify-jwt
  ```



---

## Módulo CRM Imobiliário — Fase 3 (WhatsApp Cloud API Oficial e Caixa de Entrada em Tempo Real)

### 1. Regras Oficiais da Meta Aplicadas (`supabase/migrations/202612090002_crm_phase3_whatsapp_inbox_media.sql`)
- **API Oficial Exclusiva:** utiliza exclusivamente a **WhatsApp Business Platform (Cloud API `v22.0`)** da Meta (suportando número dedicado ou Coexistence via Embedded Signup v4/v5 com `smb_message_echoes`). **Não usa Baileys, `whatsapp-web.js` ou espelhamento não oficial por QR Code.**
- **Janela de Atendimento de 24 horas:** calculada a partir de `last_inbound_at + 24h` (`window_24h_expires_at`). Quando expirada, **a interface e o servidor (`whatsapp-cloud-gateway` HTTP 422) bloqueiam texto livre/mídias** e permitem apenas **Modelos (Templates) aprovados pela Meta**.
- **Opt-out Automático e Manual (LGPD):** palavras como `PARAR`, `SAIR`, `STOP` e `DESCADASTRAR` registram automaticamente `crm_opt_outs` e bloqueiam qualquer novo envio ativo (`HTTP 403`).
- **Bucket Privado Exclusivo `crm-chat-media`:** separado de `unit-images`, `client-documents` e `development-media`, com limite de **25 MB**, validação de MIME e **URLs assinadas de 120 segundos** geradas pela Edge Function `whatsapp-cloud-gateway`.
- **Tempo Real Multiatendente:** tabelas `crm_conversations` e `crm_messages` adicionadas à publicação `supabase_realtime`, com RLS restringindo corretores às próprias conversas ou fila sem responsável.

### 2. Edge Function da Fase 3
- **`supabase/functions/whatsapp-cloud-gateway/index.ts`:** envia texto, modelos aprovados, mídias e localização via `POST https://graph.facebook.com/v22.0/{phone_number_id}/messages`, gera URLs assinadas de mídia e grava auditoria sem expor conteúdo de mensagem.
- **`supabase/functions/meta-crm-webhook/index.ts` (atualizado):** ingere mensagens recebidas (`messages`), ecos do app celular (`smb_message_echoes`), metadados de anúncios Click-to-WhatsApp (`referral`) e callbacks de entrega/leitura (`statuses`: `sent`, `delivered`, `read`, `failed`) de forma idempotente por `external_message_id` (`wamid`).
- **Deploy (quando autorizado para produção):**
  ```bash
  npx supabase functions deploy whatsapp-cloud-gateway
  npx supabase functions deploy meta-crm-webhook --no-verify-jwt
  ```



---

## Módulo CRM Imobiliário — Fase 4 (Instagram Direct, Automações, Motor de SLA e Relatórios Gerenciais)

### 1. Instagram Direct Oficial (`supabase/migrations/202612090003_crm_phase4_instagram_automations_sla.sql` + `instagram-direct-gateway`)
- Reaproveita `crm_conversations` e `crm_messages` (`channel = 'instagram'`), adicionando `crm_instagram_accounts` e a função idempotente `ingest_instagram_direct_message` (auto-lead + captura de anúncio Click-to-Direct + janela de 24h).
- `supabase/functions/instagram-direct-gateway/index.ts` valida JWT, permissão, opt-out (`403`) e janela de 24h (`422`) antes de enviar via `POST https://graph.facebook.com/v22.0/{ig_account_id}/messages`.
- Na tela **Operação → 💬 Conversas**, filtros por canal (**WhatsApp** / **Instagram**) permitem operar os dois canais juntos na mesma caixa de entrada.

### 2. Automações, Motor de SLA/Redistribuição e Relatórios (`crm-analytics-automations.js`)
- Sub-aba **🤖 Automações & SLA** dentro de **Operação → 🎯 CRM / Funil**: gerencia boas-vindas automática (via template aprovado + opt-in), criação de tarefa de primeiro contato, redistribuição automática ao estourar SLA (`crm_sla_events`) e alerta de lead parado na etapa há X dias (`crm_automation_runs` idempotente), com agendamento `pg_cron` (`*/10 * * * *`) no servidor.
- Sub-aba **📊 Relatórios & Painel**: gráficos SVG responsivos e tabelas com leads por origem e campanha, conversão por etapa, tempo médio de primeira resposta, desempenho por corretor, motivos de perda e vendas por empreendimento, com exportação em **CSV** e **Excel (4 abas)**.
- **Deploy da Edge Function (quando autorizado para produção):**
  ```bash
  npx supabase functions deploy instagram-direct-gateway
  npx supabase functions deploy meta-crm-webhook --no-verify-jwt
  ```



---

## Módulo CRM Imobiliário — Fase 5 (Integrações Finais com Simulador, Propostas, Reservas e Mídias)

### 1. Triggers e RPC de Integração (`supabase/migrations/202612090004_crm_phase5_product_integrations.sql`)
- **`link_crm_lead_simulation`:** vincula simulações existentes ao lead em `customers`, registra evento na linha do tempo e avança o lead para **"Simulação / Proposta enviada"** (badge `▦ X sim.` visível direto no cartão Kanban).
- **`sync_proposal_to_crm_trg` (`public.proposals`):** propostas geradas automaticamente atualizam a linha do tempo unificada do lead e a etapa comercial.
- **`sync_reservation_to_crm_trg` (`public.unit_reservations`):** o fluxo **"Tenho Interesse"** no Espelho de Vendas (`disponibilidade.html` / `solicitar-reserva.html`) e novas solicitações de reserva criam ou unificam o lead no CRM com origem própria (`espelho_vendas`), vinculando unidade e etapa **"Reserva solicitada"** — **sem nunca alterar automaticamente `public.units.status` para reservada ou vendida** (a confirmação continua 100% sob controle do gestor).

### 2. Fluxos Integrados na Interface (`crm-phase5-integrations.js`, `crm-core.js`, `crm-inbox.js`)
- **Na Ficha 360° do Lead:** botões **▦ Simular para este Lead** (abre o Simulador já preenchido), **📎 Anexar Simulação**, **⏳ Solicitar Reserva** (envia para conferência do gestor sem reservar a unidade automaticamente) e **💬 Conversa** (abre o chat vinculado no WhatsApp/Instagram), além da **Linha do Tempo Unificada** reunindo mensagens, tarefas, visitas, movimentações de etapa, simulações, propostas e reservas.
- **Na Caixa de Entrada (`💬 Conversas`):** botão **▦ Enviar Simulação** envia resumo formatado de simulação/proposta do lead direto no chat (respeitando janela de 24h e opt-out), ao lado do compartilhamento de **🖼️ Mídias dos Empreendimentos**.



---

## Simulador Automático de Financiamento por Banco — Fases 1 e 2 (Regras Versionadas & Índices Online em Cache)

### 1. Normas e Fontes Oficiais (Levantamento Fase 1 — 10/12/2026)
- **Resolução CMN nº 5.255/2025 e Resolução CMN nº 4.676/2018 (`bcb.gov.br`):** teto de avaliação SFH em **R\$ 2.250.000,00**, teto de juros efetivos SFH em **12% a.a.**, tarifa de administração mensal SFH até **R\$ 25,00** e seguros obrigatórios MIP/DFI.
- **Bancos parametrizados (nenhuma regra fixa no código — tudo versionado no banco):** Caixa Econômica Federal (SBPE TR, SBPE IPCA, Pró-Cotista FGTS, MCMV Faixas 3 e 4), Santander, Banco do Brasil, Bradesco e Itaú, com suporte a ativar/desativar bancos por empresa e cadastrar bancos regionais/digitais.
- **Pendências explícitas (`pending_fields`):** campos sem tabela pública única (como alíquotas MIP por faixa etária de seguradora, DFI específico, taxa Caixa IPCA e tarifa de avaliação do BB) ficam sinalizados como pendência e 100% editáveis sem suposição.

### 2. Banco de Dados Versionado (`supabase/migrations/202612100001_mortgage_phase2_banks_rules_indices.sql`)
- `mortgage_banks`, `mortgage_bank_modalities`, `mortgage_rule_versions` (vigência `valid_from`/`valid_to`, histórico preservado via `publish_mortgage_rule_version` e trigger bloqueando exclusão se vinculada a simulação), `mortgage_development_agreements` (convênios por empreendimento × banco), `economic_indices_cache` e `mortgage_simulation_scenarios` (snapshot imutável das regras + RLS LGPD para renda e data de nascimento).

### 3. Índices Online no Servidor (`supabase/functions/sync-economic-indices/index.ts`)
- Consome a API oficial SGS do Banco Central no servidor (`226` TR mensal composta 12m, `13522`/`433` IPCA, `432` Selic Meta e referências `20773` SFH / `20772` SFI — exibidas apenas como referência de mercado, nunca como taxa de um banco).
- O navegador lê apenas `economic_indices_cache`, exibindo a data de atualização e mantendo o último valor em cache com aviso claro em caso de indisponibilidade do BCB.
- **Deploy (somente quando autorizado para produção):**
  ```bash
  npx supabase functions deploy sync-economic-indices
  ```


### Fase 3 e Fase 4 — Motor Automático Multi-Banco, Projeção Completa, Comparação, Proposta e PDF

- **Escopo estrito:** exclusivo na aba **Imóvel** do Simulador (preservando os 7 subtipos existentes: Apartamento, Casa, Casa em Condomínio, Sobrado, Studio/Kitnet, Cobertura/Duplex e Outro). As abas **Terreno**, **Loteamento** e **Imóvel comercial** e o modo manual da aba **Imóvel** permanecem 100% preservados.
- **Arquivos adicionados:**
  - `mortgage-auto-sim.js` (e `dist/mortgage-auto-sim.js`): barra de alternância **Simulação manual ↔ Simulação automática (comparar bancos)** com preservação dos dados digitados, formulário com até 3 proponentes (renda composta e idade do mais velho), perfil do imóvel, vínculo com empreendimento/unidade/cliente, detecção de convênios bancários, motor multi-banco sem regras fixadas no código e lista de cenários reduzidos com filtros, ordenação e destaques (`Menor parcela`, `Menor entrada`, `Menor custo total`).
  - `mortgage-projection-export.js` (e `dist/mortgage-projection-export.js`): modal de projeção completa com resumo financeiro, premissas editáveis de correção (TR/IPCA em cenários **Otimista**, **Base** e **Conservador** + taxa manual), gráficos SVG responsivos (evolução da parcela e do saldo devedor), tabela mês a mês paginada com exportação CSV, comparação lado a lado de até 3 cenários, histórico de cenários salvos com snapshot imutável das regras da data, integração com **Folha de Proposta Comercial** e impressão/PDF.
- **Matemática e Arredondamento:**
  - Reaproveita integralmente o núcleo único `computeAmortizationSchedule` extraído de `calc()` no `app.html` (`SAC`, `PRICE`, `SAC_INDEXED`, `PRICE_INDEXED`, `SACOQ2`, `SACOQ12`), com arredondamento half-up para 2 casas decimais (`Math.round((v + Number.EPSILON) * 100) / 100`).
  - **Conversão de taxas:** `nominal` (`i_m = i_a / 12`, efetiva `(1 + i_m)^12 - 1`) e `effective` (`i_m = (1 + i_a)^(1/12) - 1`, nominal `i_m * 12`).
  - **CET Estimado (% a.a.):** calculado por bisseção numérica da TIR mensal sobre o fluxo de caixa líquido (`CF_0 = -(valor_financiado - tarifas_iniciais)`, `CF_t = prestacao_total_t`), anualizado como `(1 + r_m)^12 - 1`. Quando MIP, DFI ou tarifa de avaliação estiverem marcados como pendentes, o CET é exibido como estimativa parcial com indicação das pendências.
  - **Enquadramento e diagnóstico:** verifica teto SFH/SFI/MCMV, faixa de renda, cotista FGTS, prazo máximo por idade (`idade_mais_velho + prazo <= max_age_plus_term_months`) e comprometimento máximo da renda. Quando fora dos critérios, o cenário continua visível com o motivo e o quanto falta (renda mínima necessária, entrada adicional via busca binária ou ampliação de prazo).
- **LGPD e Aviso Legal Obrigatório:**
  - Data de nascimento e renda bruta são dados pessoais protegidos por RLS, não são gravados em logs técnicos e não são enviados a serviços externos.
  - Todas as telas de simulação automática, projeção completa, comparação, Folha de Proposta Comercial e PDFs exibem em destaque: *"Simulação estimada, sem valor de proposta ou aprovação de crédito. Taxas, cotas e condições dependem de análise do banco e podem mudar."*
- **Limitações Conhecidas:**
  - Não realiza raspagem (scraping) de simuladores bancários nem consulta score/CPF/aprovação de crédito real.
  - MIP por faixa etária e DFI por seguradora dependem de preenchimento pelo administrador em **Configuração → Taxas e métodos → Bancos**, pois variam conforme apólice escolhida pelo cliente na contratação.
  - Parcelas futuras com TR ou IPCA são projeções baseadas na premissa escolhida (Otimista/Base/Conservador/Manual) e não garantem o valor futuro da prestação.


---

## Evolução Visual, Login, Design System e Planos de Pagamento (Fases 1 a 5)

### 1. Sistema de Design Único e Guia de Estilo
- **Arquivos:** `design-system.css` (tokens reutilizáveis), `ui-theme-auth.js` (controle de tema Claro / Escuro / Sistema + login), `ui-shell.js` (sidebar recolhível, conjunto único de ícones SVG linha fina e busca rápida `Ctrl+K`), `public-theme.css` (espelho público e solicitação de reserva) e `styleguide.html` (guia visual interativo).
- **Como criar novas telas no padrão:** utilize as variáveis semânticas `--ds-bg`, `--ds-surface`, `--ds-surface-2`, `--ds-border`, `--ds-ink`, `--ds-muted`, `--ds-accent`, `--ds-success`, `--ds-warn`, `--ds-danger`, classes `.card`, `.cardpad`, `.tablewrap`, `.metric`, `.ds-skeleton` e ícones `<svg class="ds-ico" viewBox="0 0 24 24">` (traço `1.75px`, `currentColor`).
- **Impressão e PDFs:** `@media print` força papel branco e alto contraste mesmo quando o usuário estiver utilizando o tema escuro.

### 2. Novo Login, Cadastro, Recuperação e Redefinição de Senha
- Mantém integralmente o **Supabase Auth** (E-mail/Senha, Telefone/SMS OTP e Cadastro com `?plano=...&ciclo=...&acao=cadastro`).
- Inclui botão mostrar/ocultar senha, fluxo **Recuperar senha** (`/auth/v1/recover`) com mensagem genérica que nunca revela se o e-mail existe, fluxo **Redefinir senha** (`?type=recovery`), sanitização de mensagens de erro e proteção de tentativas consecutivas no cliente (complementando o rate-limit nativo do Supabase).

### 3. Planos Parametrizáveis, Limites no Servidor e Cobrança Recorrente
- **Migração SQL:** `supabase/migrations/202612110001_plans_subscriptions_billing.sql` — cria `subscription_plans`, `organization_subscriptions`, `subscription_invoices` e `billing_webhook_events` com RLS multiempresa.
- **Três planos parametrizáveis (sem valores ou limites fixos no código):**
  - **Corretor** (Simulador + CRM individual, 3 dias grátis, mensal/anual);
  - **Imobiliárias, Incorporadoras e Loteadoras** *(destaque "Mais indicado" — plataforma completa, 3 dias grátis, mensal/anual)*;
  - **Master** *(ilimitado, múltiplas empresas/filiais, personalização e suporte prioritário — contratação via "Falar com a equipe")*.
- **Limites aplicados no servidor:** função `check_org_plan_limit` + triggers `BEFORE INSERT` em `developments`, `units`, `customers` e `crm_whatsapp_numbers` validam limites configurados e o estágio de inadimplência antes de gravar.
- **Régua gradual de inadimplência (sem apagar dados):** `1–3 dias` = aviso interno; `4–7 dias` = modo somente leitura (leitura e exportação liberadas); `10+ dias` = acesso restrito à tela **Planos CalcuLar** até regularização. Cancelamento mantém acesso até o fim do ciclo já pago.
- **Edge Functions de pagamento (todas as chaves somente no servidor):**
  - `supabase/functions/billing-checkout-gateway/index.ts` — cria assinaturas recorrentes (Cartão, Pix e Boleto) via adaptador (Asaas padrão, preparado para Stripe, Mercado Pago e Pagar.me);
  - `supabase/functions/billing-webhook/index.ts` — valida assinatura/token do provedor (`ASAAS_WEBHOOK_TOKEN`, `STRIPE_WEBHOOK_SECRET` ou `BILLING_WEBHOOK_SECRET`), garante idempotência em `billing_webhook_events(provider, event_id)` e atualiza assinatura/faturas automaticamente.
- **Secrets necessários no Supabase (produção):** `ASAAS_API_KEY`, `ASAAS_BASE_URL` (sandbox ou produção), `ASAAS_WEBHOOK_TOKEN` (ou equivalentes do provedor escolhido).

---

## Espelho de Vendas Interativo com Mapa e Condições de Pagamento (Fases 1 a 4)

### 1. Arquitetura Híbrida e Arquivos do Módulo
O Espelho de Vendas & Disponibilidade (`disponibilidade.html`) agora abre na visão **Mapa** por padrão, preservando integralmente as visões **Grade** e **Tabela** (`Mapa | Grade | Tabela`) e o fluxo oficial de solicitação de reserva (**Tenho Interesse**). Caso o empreendimento não tenha mapa publicado, o sistema alterna automaticamente para **Grade** com aviso claro.

- **`lot-map-viewer.js` e `lot-map.css`:** motor vetorial SVG de alto desempenho com pan/zoom (mouse + pinça touch no celular), delegação única de eventos (5 listeners totais mesmo com 2.000+ lotes), câmera acelerada por GPU (`translate3d`/`scale`), LOD automático por CSS (`lod-far`, `lod-mid`, `lod-close`), legenda por cor + símbolo (`●` Disponível, `◐` Em análise, `◆` Reservada, `✕` Vendida hachurada, `⊘` Bloqueada), hover preview, painel lateral no desktop / *bottom sheet* no celular, navegação entre lotes vizinhos, link direto (`?lote=<unit_id>`), suporte a `prefers-reduced-motion`, região `aria-live="polite"` e lista textual acessível paginada (`☰ Lista`).
- **Modo Georreferenciado (opcional por empreendimento):** carrega **Leaflet `1.9.4`** (licença comercial permissiva BSD-2-Clause, sem chave paga de API, camada OpenStreetMap) sob demanda quando o mapa está no modo `georeferenced`, mantendo projeção SVG automática como fallback caso esteja offline.
- **`lot-map-editor.js` e `lot-map-editor.css`:** editor administrativo acessível em **Configuração → Empreendimentos → `🗺️ Mapa`** (e no cartão *Mapa do Empreendimento* ao editar o cadastro).
- **`lot-pricing-engine.js`:** motor compartilhado de precificação e amortização que reaproveita exatamente as fórmulas **SAC, Price, SACOQ2, SACOQ12, SAC_INDEXED e PRICE_INDEXED** do Simulador CalcuLar e as regras vigentes de `price_tables`, `commercial_rules` e `rate_profiles`.

### 2. Cadastro e Manutenção do Mapa (Proprietários e Administradores)
1. **Modo e Planta-base:** escolha entre *Planta Vetorial* (PNG, JPG, WEBP, SVG ou PDF até 50 MB, com calibração de **escala m/unid.**, **orientação °** e **opacidade**) ou *Georreferenciado* (WGS84 / SRID 4326).
2. **Importação em lote com relatório de erros:** importe polígonos de **GeoJSON**, **KML**, **KMZ**, **SVG** (por `id`, `data-lote` ou `data-quadra`) ou **DXF** (`LWPOLYLINE` + rótulos `TEXT`/`MTEXT`). Para arquivos binários `.dwg`, o editor orienta a exportação prévia para `.dxf`, `.svg` ou `.geojson` no AutoCAD/LibreCAD/QGIS. Também há gerador automático a partir das unidades cadastradas.
3. **Editor de polígonos:** selecione e mova polígonos, arraste vértices, clique nos pontos médios para inserir vértices, dê duplo clique no vértice para remover, desenhe novos polígonos, duplique ou exclua.
4. **Vínculo e conferência bilateral:** realiza vínculo automático por quadra/lote e exibe abas de conferência para *Polígonos sem unidade*, *Unidades sem polígono* (com botão para desenhar já vinculado) e *Divergência de área (>10%)* — alerta estritamente informativo que nunca altera `units.area_total`.
5. **Versões, rollback, prévia e publicação:** cada salvamento gera nova versão (`v1`, `v2`, `v3`…) preservando o histórico, permite restaurar versões antigas, abrir **Pré-visualização pública** (sem PII) e alternar **Publicar mapa** / **Ocultar mapa**.

### 3. Condições de Pagamento no Painel do Lote
- Exibe tabela e regra comercial aplicadas, validade, composição do preço (valor base, descontos, bônus e total final) e opções de pagamento (*À vista* e *Entrada + Parcelas* em SACOQ2, Price, SAC) com entrada, prazo, taxa, índice e 1ª parcela exata.
- Quando não houver tabela ou regra comercial configurada, exibe **"Consulte as condições com a equipe"** (nunca inventa taxas ou parcelas).
- Exibe sempre o aviso: *"Condições estimadas, sujeitas à confirmação e análise da incorporadora."*

### 4. Banco de Dados, Storage, RLS e Privacidade Pública
- **Migrações versionadas:**
  - `supabase/migrations/202612140001_development_interactive_maps.sql` — cria `public.development_maps`, `public.unit_map_polygons` (com índices B-tree/bounding box e índice espacial PostGIS GiST opcional), bucket privado `development-maps` (`{organization_id}/{development_id}/{uuid}.{ext}`, limite 50 MB, limpeza automática de órfãos) e RPCs `publish_development_map_version`, `rollback_development_map_version` e `get_public_development_map`.
  - `supabase/migrations/202612140002_public_map_payment_conditions.sql` — amplia `public.price_tables` com campos estruturados opcionais (`down_payment_pct`, `down_payment_installments`, `default_term_months`, `cash_discount_pct`, `rate_profile_id`, `payment_options`) e cria a RPC pública `get_public_development_commercial_terms`.
- **Permissões e isolamento multiempresa (RLS):** apenas `owner` e `admin` editam, importam, publicam ou restauram versões; demais papéis autenticados da mesma empresa consultam; `anon` não tem acesso direto às tabelas nem ao bucket, consultando apenas as RPCs controladas sem nenhum dado pessoal (nunca expõe clientes, corretores, reservas ou `notes`).
- **Desempenho validado:** benchmark em viewport mobile `390×844` com throttling de CPU 4× e **2.000 lotes (40 quadras)** manteve zoom em **25,7 ms/frame**, abertura do painel com cálculo de condições em **35,9 ms** e **0 px** de overflow horizontal.

---

## Importação Automática Inteligente de Mapas (Fases 1 a 4)

Em **Configuração → Empreendimentos → `🗺️ Mapa`**, proprietários e administradores contam com o pipeline de detecção automática de quadras, lotes, áreas e valores, seguido de **revisão humana obrigatória** antes da publicação (preservando acesso direto ao editor manual de polígonos).

### 1. Formatos Aceitos e Estratégia de Leitura por Formato
- **Arquivos:** `lot-map-auto-import.js`, `lot-map-raster.js`, `lot-map-review.js`, `lot-map-review.css`, `supabase/functions/map-import-raster-api/index.ts` e rota local `POST /api/map-import/analyze-raster` em `server.js`.
- **Segurança de entrada:** validação de *magic bytes* reais, limite de **50 MB**, proteção contra ZIP bomb, bloqueio de executáveis, bloqueio de `<script>` em SVG, limite de **10 páginas** em PDF e rejeição de PDFs com conteúdo ativo (`/JavaScript`, `/OpenAction`, `/AA`, `/Launch`, `/EmbeddedFile`).

| Formato | Estratégia de leitura | Bibliotecas / APIs (versão e licença) |
|---|---|---|
| **KML / KMZ** | Lê `<Polygon>` **e costura `<MultiGeometry><LineString>` do AutoCAD Civil 3D**, descarta áreas comuns e agrupa quadras espacialmente quando não houver texto | Parser nativo CalcuLar + `DecompressionStream` (nativo) |
| **SVG / GeoJSON** | Polígonos + atributos e textos posicionados associados por ponto-no-polígono (ignora cotas `20.00`/`50.00` e palavras-chave de área comum) | Parser nativo CalcuLar |
| **Shapefile (`.zip`)** | Conversão de `.shp` + `.dbf` + `.prj` para GeoJSON | `shpjs@6.2.0` (**MIT**) + fallback binário ESRI nativo |
| **DXF (CAD)** | `LWPOLYLINE`/`POLYLINE` fechadas + `TEXT`/`MTEXT` filtrando camadas `COTA`/`DIM` | `dxf-parser@1.1.2` (**MIT**) + parser nativo |
| **PDF Vetorial** | Caminhos vetoriais + texto posicionado + quadros de áreas/preços (inclusive em páginas separadas) | `pdfjs-dist@4.10.38` (**Apache-2.0**) + leitor nativo de streams |
| **Imagem (JPG, PNG, WEBP) e PDF Escaneado** | Segmentação adaptativa de contornos (*flood-fill* + *Moore-Neighbor* + *Ramer–Douglas–Peucker*), detecção de inclinação e marcadores de quadra, calibração por área de referência + **OCR via API no servidor** (**sem Gemini API**) | Edge Function `map-import-raster-api` com **Google Cloud Vision API** (`GOOGLE_VISION_API_KEY`, 1.000 págs/mês grátis) ou **servidor OCR próprio** (`CUSTOM_OCR_ENDPOINT`) |
| **Planilha de valores** | `.xlsx`, `.xls` ou `.csv` opcional enviada junto com o mapa | `xlsx.full.min.js` (Apache-2.0) |
| **DWG (CAD binário)** | Não improvisado (`LibreDWG` é GPL-3.0). Orienta exportar **DXF** ou **PDF vetorial**; conversão paga via Autodesk APS Model Derivative registrada como pendência opcional. | — |

### 2. Ordem de Prioridade das Fontes de Valor
1. **Preço já cadastrado na unidade** (`unidade_cadastrada`);
2. **Tabela de preços e regras comerciais vigentes** (`tabela_regras`, via `lot-pricing-engine.js` sem reescrever fórmulas);
3. **Planilha Excel/CSV enviada junto com o mapa** (`planilha`);
4. **Quadro de preços lido da planta** (`quadro_planta_sugestao`) — **nunca aplicado automaticamente**; exibido como sugestão destacada com a diferença em relação ao valor cadastrado, exigindo confirmação explícita;
5. **Sem valor definido** (`sem_valor`) — o sistema nunca inventa preços.

### 3. Tela de Revisão, Diff de Reimportação, Versões e Qualidade
- **Confiança e vínculo:** cada lote recebe pontuação (`alta`, `media`, `baixa`, `sem_vinculo`) combinando identificador normalizado `(Quadra, Lote)` + área como segunda evidência. Lotes sem unidade podem ser criados em **rascunho** (`status: 'rascunho', active: false`, ocultos no espelho público até ativação) somente após confirmação.
- **Revisão in loco:** filtros por confiança, aprovação em massa de alta confiança, edição de quadra/lote/vínculo, **Dividir**, **Unir**, **Não é lote** e resumo pré-publicação com **VGV total** e pendências.
- **Reimportação com Diff:** ao reimportar sobre uma versão publicada, destaca automaticamente `+ Novos`, `~ Alterados`, `− Ausentes` e permite filtrar somente as diferenças sem duplicar unidades.
- **Histórico, rollback e qualidade:** o painel **📊 Histórico & Qualidade** exibe todas as versões salvas (com restauração em 1 clique sem sobrescrever histórico) e indicadores por importação (`% vínculo`, `% confirmados sem ajuste`, tempo de revisão, autoria e descartes sem afetar o mapa publicado).
- **Migração SQL:** `supabase/migrations/202612150001_map_auto_imports_and_review.sql` (`development_map_imports`, `development_map_import_items`, `development_map_import_audit_logs`, status `rascunho` em `units`, RLS multiempresa e retenção para descartes).

### 4. Benchmark Real Medido e Como Preparar uma Boa Planta
- **Resultados medidos no conjunto real (*Villa Natura Reserve* — 54 lotes, 6 quadras, 12 áreas comuns):**
  - **KML AutoCAD (`PROJETO_URBANISTICO_R01.kml`):** **54/54 lotes (100%)**, **12/12 áreas comuns descartadas (100%)**, **6/6 quadras agrupadas (100%)**, área geodésica 55.288 m² em **368 ms**;
  - **Masterplan JPEG (`Masterplan FINAL.jpeg`, 1600×891):** **51/54 lotes segmentados (94,4%)**, **0 falsos positivos** em mata/ruas/lago/vizinhança, inclinação 18,4° e área calibrada 54.990 m² (**99,46%** vs KML) em **1,27 s**;
  - **Revisão em escala (1.500 lotes GeoJSON):** parse + vínculo + diff + render em **1,70 s** com paginação lazy (80 cartões/vez) e delegação única de eventos.
- **Como preparar a melhor planta para importação:**
  1. **Prefira formatos vetoriais** (KML/KMZ, GeoJSON, Shapefile `.zip`, DXF com `LWPOLYLINE` fechadas ou SVG/PDF vetorial) sempre que a loteadora fornecer o projeto urbanístico — entrega precisão próxima de 100%;
  2. **Em DXF/SVG**, mantenha os lotes em uma camada dedicada (`LOTES`) com polígonos fechados e cotas em camada separada (`COTA`/`DIM`);
  3. **Em imagens (JPG/PNG/WEBP)**, use resolução nítida (mínimo 1.400 px de largura), contraste claro nas divisas entre lotes, informe a **área típica de referência (m²)** e configure `GOOGLE_VISION_API_KEY` (ou `CUSTOM_OCR_ENDPOINT`) nos Secrets do servidor para leitura automática dos números de quadra e lote;
  4. **Envie a planilha Excel/CSV de preços** junto com a planta quando os valores ainda não estiverem cadastrados nas unidades ou tabelas do CalcuLar.

---

## Integração Multi-Provedor de IA para Mapas (Fases 1 a 4)

O módulo de IA entra como uma **camada opcional de apoio** à importação automática de mapas, permitindo que cada empresa conecte o provedor de sua preferência (**BYOK — traga sua chave**) ou utilize cota gerenciada da plataforma, preservando 100% do modo sem IA (vetorial/OCR), do mapa interativo, do painel do lote, do fluxo *Tenho Interesse*, da Grade e da Tabela.

### 1. Como obter e conectar a chave de cada provedor (`Configuração → 🔗 Integrações → ✨ Inteligência Artificial`)

> **Verdade importante sobre assinaturas de chat:** Planos de chat consumidor (**ChatGPT Plus/Pro**, **Claude Pro/Max**, **Gemini Advanced** e **Meta AI pessoal**) **não** incluem acesso por API. O CalcuLar conecta-se exclusivamente por **chave de API oficial** (nunca faz login em conta de chat nem automação de navegador).

| Provedor | Onde obter a chave | Plano Gratuito vs. Pago | Uso de dados para treinamento | Custo est. / planta (54–100 lotes) |
| :--- | :--- | :--- | :--- | :---: |
| **Google Gemini (Developer API)** | `aistudio.google.com` → *Get API key* | **Free Tier** (limite RPM/RPD) ou **Pago (Tier 1+, US\$ 5+)** | **Free Tier: SIM** (no Brasil)<br>**Pago: NÃO** | US\$ 0,00 (Free) ou US\$ 0,004–0,04 |
| **OpenAI (ChatGPT API)** | `platform.openai.com` → *Billing* + *API Keys* | Sem free tier permanente (pré-pago por token) | **API padrão: NÃO** (30d abuso; ZDR enterprise) | US\$ 0,003–0,04 |
| **Anthropic (Claude API)** | `platform.claude.com` → *Billing* (mín. US\$ 5) + *API Keys* | Sem free tier / sem trial autoatendimento | **API padrão: NÃO** | US\$ 0,002–0,05 |
| **Meta Model API (Muse)** | `dev.meta.ai` → *MODEL_API_KEY* *(confirmar liberação BR)* | Pago + modo **`-contributor`** (~90% desconto) | **Padrão: NÃO**<br>**`-contributor`: SIM** (alerta automático) | US\$ 0,001–0,03 |
| **Servidor Próprio (Ollama / vLLM)** | `ollama.com` em servidor da empresa (`/v1` HTTPS) | **100% gratuito por chamada** (exige GPU 8–16 GB p/ 3B–11B; 24–48 GB p/ 32B+) | **100% privado** (dados não saem da infra) | US\$ 0,00 / chamada |
| **Outro Compatível OpenAI** | OpenRouter, Together, Groq (`/v1` HTTPS + Bearer) | Conforme o provedor escolhido | Conforme política do provedor | US\$ 0,002–0,02 |

- **Descoberta dinâmica de modelos:** nenhum nome de modelo é fixo em código; ao conectar ou clicar em *"Testar & listar modelos"*, o servidor consulta `GET /models` no provedor, filtra modelos com suporte a visão e permite seleção automática ou manual.
- **Ordem de fallback configurável:** **`1º IA Principal → 2º IA Alternativa → 3º Modo sem IA (vetorial + OCR)`**. Se o principal retornar `429`, `5xx`, timeout ou falha de esquema após 1 retry automático, o servidor aciona o alternativo e, se todos falharem, conclui pelo modo sem IA sem travar a importação.

### 2. Segurança, Cofre, LGPD e Limites no Servidor

- **Cofre AES-256-GCM:** chaves BYOK ficam criptografadas exclusivamente em `public.ai_provider_secrets` (`REVOKE ALL FROM public, anon, authenticated` — acessível apenas via `service_role` na Edge Function `supabase/functions/ai-map-gateway/index.ts`, com `AI_SECRETS_ENCRYPTION_KEY`). O navegador recebe somente `api_key_last4` (`••••1234`), e nenhuma chave ou conteúdo de planta é gravado em logs.
- **Zero PII e Consentimento LGPD:** o sistema envia apenas a planta e o resumo técnico cadastral (`quadra`, `lote`, `tipologia`, `área`, `situação`, `preço`, `tabela`). Nenhum dado pessoal de clientes, compradores, corretores ou reservas é enviado (garantido no cliente e re-sanitizado no servidor). O consentimento é obrigatório antes do 1º envio, registrado com autoria/data, revogável a qualquer momento e desligável por empreendimento (`development_ai_settings`). A responsabilidade pelo plano e pelos termos de cada provedor é da empresa contratante.
- **Limites por plano impostos no servidor (`check_org_ai_quota`):**
  - `corretor`: bloqueado no servidor (`ai_map_enabled: false`);
  - `empresas` (Plano 2): habilitado (`30 análises/mês` na cota gerenciada; teto padrão configurável `US\$ 25/mês` com alerta em 80% e bloqueio em 100%);
  - `master` (Plano 3): habilitado e ilimitado no plano (com teto de segurança opcional editável pelo admin).
- **Anti-SSRF:** URLs personalizadas (Ollama / compatível OpenAI) exigem HTTPS em produção e bloqueiam `169.254.169.254`, metadados cloud, loopback e redes privadas.
- **Migração SQL versionada:** `supabase/migrations/202612150002_ai_providers_vault_usage_and_consent.sql` (não aplicada em produção sem autorização).

### 3. Regras de Ouro, Validação Anti-Alucinação e Assistente de Revisão

- **Motor determinístico (`lot-map-ai-matcher.js`):** toda resposta JSON estruturada da IA passa por validação estrita antes de aparecer na revisão:
  - Descarta qualquer `suggested_unit_id` inexistente no cadastro (*alucinação*);
  - Descarta regiões fora da planta ou sobrepostas (>25% IoU com polígonos reais);
  - Resolve conflitos de unidade duplicada e sinaliza divergências de área >15%;
  - **Preços e condições comerciais nunca são calculados pela IA:** são sempre determinados por `lot-pricing-engine.js` e exibidos com badges explícitas de origem (**`cadastro`**, **`planta (OCR)`**, **`IA (sugestão)`**).
- **Assistente em linguagem natural na revisão:** permite comandos como *"marque como áreas comuns os polígonos sem número"*, *"o lote 12 da quadra 3 está trocado com o 13"* ou *"mostre os lotes sem valor"*. Toda proposta exige **prévia visual + aprovação explícita**, registra auditoria (`assistant_action_approved` / `assistant_action_undone`) e oferece botão **↩ Desfazer**.

### 4. Onde a IA Ajuda vs. Onde o Modo sem IA é Melhor (Transparência)

| Cenário / Formato | Modo sem IA | Com IA (Validada) | Recomendação honesta |
| :--- | :--- | :--- | :--- |
| **Vetorial com rótulos (SVG, GeoJSON, DXF, PDF vetorial)** | ~100% precisão, US\$ 0,00, <400 ms | Ganho marginal | Use **Modo sem IA** (rápido e gratuito). |
| **KML AutoCAD sem camada de texto** (*Villa Natura* real: 54 lotes) | 54/54 polígonos e 6/6 quadras em 408 ms; 0/54 vínculos sem rótulos | Ajuda na associação e revisão assistida | Vetorial p/ geometria + IA/planilha p/ vínculos. |
| **Masterplan Imagem (JPG/PNG)** (*Villa Natura* real: 51/54 lotes) | 51 lotes segmentados em 609 ms; 0/51 vínculos sem OCR externo | 51/51 vínculos sugeridos + preços/condições do cadastro em 716 ms (~US\$ 0,02), com revisão obrigatória | **Maior ganho da IA** (cruzar rótulos/imagens difíceis com o cadastro). |

> **O que ainda depende de validação em conta paga/produção:** testes com chaves reais pagas nos provedores externos (Gemini, OpenAI, Claude) e confirmação prática de abertura de conta/faturamento no Brasil no portal `dev.meta.ai` (Meta Muse).

### 5. Como Adicionar um Novo Provedor de IA

1. **Banco de dados:** adicione o identificador do novo provedor na constraint `check (provider in (...))` em `public.ai_provider_connections` e `public.ai_usage_logs` via nova migração SQL versionada.
2. **Adaptador no servidor:** em `supabase/functions/ai-map-gateway/index.ts` (e no espelho `ai-local-gateway.js`), registre uma nova entrada em `ADAPTERS` implementando a interface `AIProviderAdapter` (`listModels(cfg)` e `invokeStructured(cfg, input)`) — se o provedor seguir o padrão OpenAI (`/v1/models` e `/v1/chat/completions`), basta chamar `createOpenAiCompatibleAdapter('novo_id', 'https://api.provedor.com/v1')`.
3. **Tabela de custo e interface:** adicione as faixas de estimativa em `estimateCostUsd()` e o cartão descritivo (aviso de chat vs. API, privacidade e passo a passo) no array `PROVIDERS` de `ai-integrations.js`.

---

## Reconhecimento Automático de Mapas 100% Sem IA (Visão Computacional Clássica, Vetorial e OCR Local)

O fluxo padrão de importação de mapas do CalcuLar funciona **100% sem depender de inteligência artificial** e **sem enviar nenhuma planta a serviços externos**. A camada opcional de IA permanece isolada e **desligada por padrão**.

### 1. Como Preparar uma Boa Planta ou Foto
- **Caminho preferencial:** envie o **PDF vetorial original** (ou KML/KMZ, GeoJSON, Shapefile `.zip`, DXF, SVG) exportado diretamente do CAD/projeto — oferece a maior precisão geométrica e de texto sem rasterizar.
- **Para fotos de planta impressa ou imagens (JPG/PNG/WEBP):**
  1. Fotografe **de frente e de cima** (paralelo à planta), sem inclinação excessiva;
  2. Garanta **iluminação uniforme**, sem sombras de braço/celular e sem reflexos de lâmpada ou plástico;
  3. Enquadre a **planta plana e inteira**, sem cortar quadras, bordas ou legenda;
  4. Use resolução alta (**mínimo 1.400 px** de largura) e evite fotografar telas/monitores (causam padrão moiré).

### 2. Verificação Automática de Qualidade no Envio (`lot-map-quality.js`)
Antes de gastar processamento, o sistema avalia o arquivo imediatamente e atribui uma nota (**`Ótima`**, **`Boa`**, **`Fraca`** ou **`Insuficiente`**) com orientações práticas:
- **Imagens:** resolução, nitidez (**variância do Laplaciano**), contraste P5–P95, uniformidade de iluminação em grade 4×4 (sombras/reflexos), inclinação (Sobel), estimativa de perspectiva, bordas cortadas e padrão **moiré**;
- **PDFs:** bloqueio obrigatório de conteúdo ativo (`/JavaScript`, `/JS`, `/OpenAction`, `/AA`, `/Launch`, `/EmbeddedFile` tanto no início quanto no trailer do arquivo), contagem de páginas (limite recomendado: 20), classificação automática (**`vetorial`**, **`escaneado`** ou **`misto`**) e DPI efetivo estimado;
- **Proteção contra entrada ruim:** quando a nota for **`Insuficiente`**, o envio fica travado por padrão recomendando reenviar um arquivo melhor, com opção explícita *"Seguir mesmo assim por minha conta"* para administradores.

### 3. Como Funciona o Reconhecimento Sem IA, Perfis de Calibração e Confiança
1. **Pré-processamento clássico e segmentação (`lot-map-raster.js` + `services/map-vision-worker/main.py`):**
   - Equalização de iluminação/sombras (imagem integral adaptativa no cliente / CLAHE + divisão morfológica em OpenCV no worker Python);
   - Fechamento morfológico configurável (`morph_close_px`) para selar divisas com falhas de 2–5 px;
   - Contornos hierárquicos, simplificação poligonal (Ramer–Douglas–Peucker / `shapely`), agrupamento espacial de quadras e descarte de ruas/APP/carimbo/legenda;
   - OCR 100% local multi-ângulo (`RapidOCR` ONNX CPU + `Tesseract 5` pt-BR no worker isolado) sem nenhum serviço externo;
   - **Regra de ouro:** identificadores nunca são inventados; valores e condições vêm do cadastro (`lot-pricing-engine.js`) e nada é publicado sem confirmação na tela de revisão.
2. **Perfis de Calibração por Loteadora (`map_calibration_profiles`):**
   - Presets prontos (*Masterplan Renderizado*, *Planta CAD Fundo Branco*, *Foto de Planta Impressa*) selecionados automaticamente pelo tipo de layout detectado;
   - Parâmetros avançados editáveis por administradores (`line_threshold`, `morph_close_px`, `min_lot_area_px`, `rdp_epsilon`, `shadow_equalize`) com botões **`🔄 Reprocessar`** (sem reenviar o arquivo) e **`💾 Salvar perfil`** para reutilizar nas próximas importações da mesma loteadora.
3. **Como interpretar a confiança por lote:**
   - **Alta (verde):** identificador e vínculo validados contra o cadastro com área coerente;
   - **Média (âmbar):** vínculo sugerido com pequena divergência ou rótulo parcial — confira antes de aprovar;
   - **Baixa (vermelho) / Sem vínculo (cinza):** divergência de área >15%, número ilegível ou lote ausente no cadastro (pode ser criado apenas em **`rascunho`** após confirmação).

### 4. Infraestrutura Isolada de Processamento e Custos
- **Por que fora de Supabase Edge Functions:** limites oficiais de **256 MB RAM**, **2s de CPU ativa** e ausência de binários nativos C/C++ (OpenCV, PDFium, ONNX, Tesseract).
- **Microserviço isolado:** [services/map-vision-worker/](file:///C:/Users/carlo/OneDrive/Documentos/GitHub/CalcuLar/services/map-vision-worker/README.md) (`Dockerfile` Python 3.11-slim não-root, licenças 100% permissivas Apache-2.0/MIT/BSD, **sem PyMuPDF/AGPL**), chamado assincronamente via [supabase/functions/map-recognition-dispatcher/index.ts](file:///C:/Users/carlo/OneDrive/Documentos/GitHub/CalcuLar/supabase/functions/map-recognition-dispatcher/index.ts) (produção) ou [map-classical-worker.js](file:///C:/Users/carlo/OneDrive/Documentos/GitHub/CalcuLar/map-classical-worker.js) em `server.js` (teste local).
- **Migração SQL versionada:** `supabase/migrations/202612160001_map_classical_cv_quality_jobs_profiles.sql` (`map_file_quality_reports`, `map_calibration_profiles`, `map_recognition_jobs` com RLS multiempresa).
- **Hospedagem recomendada:** **Google Cloud Run** (2 vCPU, 2 GiB RAM, escala a zero `min-instances=0`, ~**US\$ 0 a US\$ 15/mês**) ou **VPS Docker** com `--network=none` (**US\$ 6 a US\$ 20/mês**).

### 5. Medição Honesta de Qualidade (100% Sem IA)
| Cenário / Arquivo | Nota de Qualidade | Resultado Medido (Sem IA) | Tempo | Chamadas Externas |
| :--- | :---: | :--- | :---: | :---: |
| **Villa Natura KML real** (AutoCAD Civil 3D, 54 lotes) | Ótima (98) | **54/54 lotes (100%)**, 6/6 quadras, 12/12 comuns descartados | 373 ms | **0** |
| **Villa Natura Masterplan JPEG real** (`1600×891`, 18,4°) | Ótima (90) | **51/54 lotes (94,4%)**, 0 falsos positivos em mata/lago | 736 ms | **0** |
| **TABELA VILLA NATURA RESERVE.pdf real** (2 págs) | Ótima (95) | Classificado corretamente como **PDF vetorial** | <20 ms | **0** |
| **Foto sintética com sombra forte + falhas de 3px nas divisas** | — | **8/8 lotes (100%)** recuperados (equalização + fechamento morfológico) | <150 ms | **0** |
| **SVG quadras com numeração repetida + texto rotacionado 45°** | Ótima (98) | **12/12 lotes**, **12/12 vínculos**, **12/12 valores** | <60 ms | **0** |
| **Foto desfocada 640×360 com sombra** | **Insuficiente (0)** | **Bloqueada** com avisos (`low_resolution`, `blurry`, `uneven_lighting`) | <40 ms | **0** |
| **PDF com `/JavaScript` + Executável `MZ`** | Bloqueado | **Rejeitados** antes do processamento (cliente e servidor) | <10 ms | **0** |
