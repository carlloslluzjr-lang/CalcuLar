# CalcuLar — Aba Master, Suporte, Central de Ajuda e Atendente de IA

Este documento consolidado explica a arquitetura de segurança, operação e governança da aba exclusiva **Master** do CalcuLar.

---

## 1. Papel de Super Administrador (Master) — Somente no Servidor

- **Sem senha mestra e sem atalhos:** não existe nenhuma senha fixa, conta secreta ou código especial no repositório, no banco ou no navegador.
- **Zero e-mails de administradores no front-end:** o e-mail do super administrador (`carlloslluzjr@gmail.com`) existe apenas no seed da migração SQL (`public.platform_admins`) no servidor; nenhum arquivo `.js`/`.html` servido ao navegador contém a lista de administradores.
- **Verificações obrigatórias no servidor (RLS + Edge Functions):**
  1. `platform_admins.user_id = auth.uid()` e `active = true`;
  2. Conta existente em `auth.users` com **`email_confirmed_at IS NOT NULL`** e correspondência exata `lower(u.email) = lower(pa.email)` (impede que outro cadastro com e-mail parecido ou não confirmado ganhe acesso);
  3. **2FA TOTP obrigatório (`auth.jwt()->>'aal' = 'aal2'`)** em todas as políticas RLS e Edge Functions administrativas;
  4. **Sessão Master com expiração curta** (`master_session_max_minutes`, padrão **120 min**, configurável em *Master → Configurações da plataforma*): ao expirar, exige nova confirmação do código 2FA (`MASTER_SESSION_EXPIRED`);
  5. **Alerta por e-mail a cada novo login Master** e opção de **restrição por lista de IPs**;
  6. **Trilha de auditoria imutável (`platform_audit_logs`)** protegida por trigger que bloqueia `UPDATE` e `DELETE`.

### Como recuperar o acesso Master com segurança (sem porta dos fundos)
1. **Esquecimento de senha:** utilize **"Esqueci minha senha"** na tela de login para receber o link oficial de redefinição em `/redefinir-senha.html`.
2. **Perda do dispositivo 2FA (aplicativo autenticador):**
   - Acesse o **Supabase Dashboard** (protegido pelo 2FA da sua conta Supabase) → **Authentication → Users** → selecione `carlloslluzjr@gmail.com` → remova o fator TOTP antigo;
   - No próximo login no CalcuLar, o fluxo exigirá o cadastro de um novo aplicativo autenticador (QR Code TOTP) antes de liberar a aba Master.
3. **Prevenção recomendada:** guarde o segredo TOTP inicial em um cofre de senhas confiável (ex.: 1Password/Bitwarden) ou cadastre um segundo dispositivo autenticador.

### Como adicionar outros administradores ou atendentes humanos
- No painel **Master → Planos e empresas → Equipe Master** (ou SQL no servidor), somente um `super_admin` com 2FA ativo pode autorizar:
  - `super_admin`: controle total da plataforma;
  - `support_agent`: acesso restrito a **Reclamações e suporte**, **Central de ajuda** e **"Ver como" somente leitura** (sem acesso a planos, cobranças, Atendente de IA, configurações ou outros administradores).

---

## 2. Logins e Acessos de Todos os Planos + LGPD

- Captura eventos de autenticação do Supabase Auth via `auth-access-logger` **sem nunca tocar, exibir ou gravar senhas**.
- Exibe diretório unificado de usuários de todos os planos (`Corretor autônomo`, `Imobiliárias/Incorporadoras/Loteadoras` e `Master`), histórico de logins (data/hora, usuário, empresa, plano, resultado, dispositivo/navegador, local aproximado e IP), alertas de comportamento suspeito e ações auditadas (suspender/reativar, encerrar sessões, forçar redefinição por e-mail, reenviar convite) + exportação CSV/PDF.
- **LGPD:**
  - **Base legal:** legítimo interesse de segurança da informação e prevenção a fraudes (art. 7º, IX) e execução contratual (art. 7º, V).
  - **Prazo de retenção:** **12 meses (365 dias)** para registros de acesso, chamados de suporte e conversas com o Atendente de IA.
  - **Direitos do titular:** exclusão e anonimização disponíveis via funções `anonymize_expired_access_logs()` e `anonymize_platform_ai_conversations(p_user_id)` no servidor.

---

## 3. Reclamações, Dúvidas, Suporte e Modo "Ver como"

- **Cliente:** botão **Ajuda e suporte** oferece **Central de Ajuda**, **Atendente (IA com opção permanente de humano)**, **Chamados/Reclamações/Sugestões** (com anexo PNG/JPEG/WEBP/PDF até 10 MB em bucket privado `support-attachments` com URLs assinadas curtas) e **Chat Humano**.
- **Master → Reclamações e suporte:** caixa única com filtros por **tipo** (`reclamacao`, `duvida`, `chamado`, `sugestao`), **responsável** (`IA` / `Humano`), plano, situação e prioridade; destaque automático para **reclamações** e **risco de cancelamento (`churn_risk`)**; notas internas invisíveis ao cliente por RLS; SLA e indicadores (incluindo taxa de resolução pela IA sem humano).
- **Modo "Ver como":** sessão temporária vinculada ao chamado, faixa visível persistente, **somente leitura por padrão** (edição exige confirmação extra), motivo obrigatório, auditoria completa, aviso opcional ao proprietário e ocultação permanente de senhas, tokens e credenciais de integração.

---

## 4. Central de Ajuda Editável

- Conteúdo inicial gerado exclusivamente com base nas telas reais do CalcuLar (Simulador, Unidades/Mapa, Reservas/Contratos, Mídias, CRM/WhatsApp/Instagram, Financeiro/DIMOB/EFD, Planos/Mercado Pago e Primeiros passos).
- Suporta ajuda contextual (`?` por tela), visibilidade por plano, versão pública (`/ajuda.html`), **histórico e restauração de versões anteriores** e fila de **buscas sem resultado + perguntas que a IA não soube responder** com criação de artigo em 1 clique.

---

## 5. Atendente de IA (Configuração, Provedores e Segurança)

- **Camada plugável de provedores (`_shared/ai-attendant-providers.ts` + `ai-attendant-gateway`):**
  - **Google Gemini:** `GET /v1beta/models` + `POST /v1beta/models/{model}:generateContent` (`x-goog-api-key`);
  - **OpenAI:** `GET /v1/models` + `POST /v1/chat/completions` (`Authorization: Bearer`);
  - **Anthropic (Claude):** `GET /v1/models` + `POST /v1/messages` (`x-api-key` + `anthropic-version: 2023-06-01`);
  - **OpenAI-compatível / Modelo próprio:** HTTPS obrigatório com proteção anti-SSRF.
  - **Atenção:** assinatura de chat (ChatGPT Plus, Gemini Advanced, Claude Pro) **não funciona como chave de API** — é necessário gerar uma API Key no console de desenvolvedor do provedor.
- **Cofre de chaves:** `public.platform_ai_provider_secrets` criptografada com **AES-256-GCM** e `REVOKE ALL FROM public, anon, authenticated`. A chave nunca é retornada inteira ao navegador nem gravada em logs.
- **Modos de operação:**
  - `(a) suggest_only` *(padrão inicial)*: IA gera sugestão e envia para aprovação/edição do Master antes de responder ao cliente;
  - `(b) auto_with_review`: IA responde com revisão posterior no Painel de Qualidade;
  - `(c) auto_allowed_categories`: IA responde apenas nas categorias liberadas.
- **Regras de ouro imutáveis (aplicadas no servidor):** nunca inventa funções/preços/prazos; nunca decide reembolso, cancelamento, desconto, jurídico, segurança ou LGPD; proteção determinística contra *prompt injection* e abuso; envia ao provedor **apenas** plano, módulo, pergunta e trechos permitidos ao plano do cliente (**nunca** leads, contratos, financeiro ou dados de outras empresas).
- **Controles de custo e emergência:** limites diários por usuário/empresa, teto mensal de custo (padrão **US\$ 20,00**, alerta em 80%, parada automática em 100% voltando para chamado humano), interruptor geral (Kill Switch) e por plano.

---

## 6. Controle Total de Usuários, Reconciliação de Órfãos e Planos Mercado Pago

### Prevenção e reconciliação de cadastros incompletos ("órfãos")
- **Causa raiz corrigida:** anteriormente, `handle_new_auth_user()` criava apenas a linha em `public.profiles`, deixando usuários que saíam antes da etapa manual "Crie sua empresa" (como `gutomachadooficial@gmail.com`) sem linha em `organizations`, `organization_members` e `organization_subscriptions`, e portanto invisíveis na antiga listagem baseada apenas em `organization_members`.
- **Correção estrutural:**
  1. `handle_new_auth_user()` agora provisiona de forma atômica e tolerante a falhas **perfil + empresa inicial + vínculo `owner` + assinatura inicial** já no `INSERT` de `auth.users` (exceto para usuários convidados por link pendente);
  2. `platform-master-api` (`list_all_users`) lista **100% de `auth.users`** (paginado via `service_role` no servidor), cruzando perfil, empresa, assinatura, contagem de acessos e status real (`ativo`, `e-mail não confirmado`, `cadastro incompleto`, `sem plano`, `aguardando pagamento`, `em teste`, `suspenso`, `bloqueado`, `lixeira 30d`);
  3. Ações **Completar cadastro / Reconciliar** (individual e em massa via `reconcile_orphan_user_server`, restrita a `service_role`) criam os registros faltantes sem perda de dados e com auditoria imutável.

### Bloqueio, lixeira (30 dias) e exclusão definitiva LGPD
- **Bloquear / Desbloquear:** aplica banimento no Supabase Auth (`ban_duration`) + encerramento global de sessões (`signOut(..., 'global')`) mantendo todos os dados intactos.
- **Excluir usuário ou empresa:**
  - Exige **confirmação digitada** (e-mail exato do usuário ou nome da empresa; `"EXCLUIR LOTE"` em ações em lote);
  - Para **único proprietário de empresa**, exige escolher o destino dos dados (`manter`, `transferir propriedade`, `arquivar` ou `excluir empresa`);
  - Se houver assinatura ativa no Mercado Pago, oferece cancelar antes para impedir novas cobranças;
  - **Lixeira 30 dias (padrão):** bloqueia acesso e agenda purga em 30 dias, permitindo restauração em 1 clique;
  - **Exclusão definitiva agora:** remove o usuário de `auth.users`, remove vínculos/perfil e anonimiza PII em `auth_access_logs` e registros arquivados (`platform_deleted_entities_archive`) mantendo trilha legal e fiscal conforme LGPD.
- **Proteções no servidor (`checkProtectedSuperAdmin`):** impede bloquear, suspender, revogar ou excluir a própria conta Master ou o **último `super_admin` ativo** da plataforma.

### Planos parametrizados e pagamento direto Mercado Pago
- Todos os planos (`corretor`, `empresas`, `master`) são parametrizados em `public.subscription_plans`: nome, descrição, preços mensal/anual, `sale_enabled`, limites, módulos, política de inadimplência gradual (`warning_days`, `readonly_days`, `restrict_days`, padrão 1d / 3d / 7d sem apagar dados), formas de pagamento habilitadas (`credit_card_recurring`, `pix`, `boleto`, `credit_card_installments`) e `max_installments` (até 24x).
- **Fluxos oficiais Mercado Pago Brasil (checkout 100% hospedado — zero dados de cartão no CalcuLar):**
  - **Cartão de crédito recorrente:** `POST /preapproval` (cobrança automática por ciclo, sem parcelamento no ciclo);
  - **Pix à vista, Boleto à vista e Cartão parcelado:** Checkout Pro (`POST /checkout/preferences`, com `excluded_payment_types` e `installments`).
  - **Limitação oficial MP:** Pix e Boleto não possuem renovação automática nativa na API de assinaturas recorrentes do Mercado Pago; a renovação é feita por novo link hospedado + lembrete automático gerado por `billing-reconciliation` e pela ação **Reenviar link MP** na aba Master.
- **Webhooks e conciliação:** `billing-webhook` valida `x-signature` (HMAC-SHA256 oficial), aplica idempotência por `event_id` e consulta a API do Mercado Pago como fonte da verdade antes de alterar qualquer assinatura.
- **Credenciais (pendentes para ativação em produção/sandbox real):** configure exclusivamente nos Secrets do Supabase (`MP_ENV=sandbox|production`, `MP_SANDBOX_ACCESS_TOKEN`, `MP_SANDBOX_WEBHOOK_SECRET`, e ao ativar produção com autorização: `MP_PROD_ACCESS_TOKEN`, `MP_PROD_WEBHOOK_SECRET`). Nunca grave tokens no repositório ou no navegador.
