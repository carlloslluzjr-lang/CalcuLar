# CalcuLar — Integração CRM / Funil com Google Agenda

Este guia documenta a arquitetura, as permissões mínimas (OAuth 2.0 + PKCE), o passo a passo de configuração no **Google Cloud Console**, a sincronização de **duas vias** e os cuidados de privacidade (**LGPD**) da integração Google Agenda do CalcuLar.

---

## 1. Arquitetura e Segurança (Privilégio Mínimo + LGPD)

- **Conexão por usuário/corretor:** cada corretor conecta a própria conta Google em **Meu perfil** ou em **Configuração → Integrações → Google Agenda**. Gestores (`owner`, `admin`, `manager`) enxergam o status de conexão da equipe e a agenda completa de visitas no CalcuLar, mas **nunca** têm acesso aos tokens Google dos corretores.
- **Tokens 100% no servidor:** `access_token`, `refresh_token` e `code_verifier` (PKCE) ficam cifrados com **AES-256-GCM** nas tabelas `public.crm_google_calendar_secrets` e `public.crm_google_oauth_states`, ambas com RLS ativa e `REVOKE ALL FROM public, anon, authenticated`. Nenhum token aparece no navegador, em logs ou nas respostas HTTP.
- **Escopos mínimos solicitados ao Google (verificados na documentação oficial do Google Calendar API v3):**
  - `openid` e `email` — apenas para identificar o e-mail da conta Google conectada;
  - `https://www.googleapis.com/auth/calendar.events` — criar, remarcar, cancelar e acompanhar eventos de visita na agenda escolhida;
  - `https://www.googleapis.com/auth/calendar.calendarlist.readonly` — listar agendas graváveis do corretor para permitir escolher entre a agenda principal ou secundária;
  - `https://www.googleapis.com/auth/calendar.freebusy` — consultar disponibilidade (livre/ocupado) para alertar conflitos de horário;
  - `https://www.googleapis.com/auth/calendar.app.created` — permitir criar a agenda dedicada **"Visitas CalcuLar"** com 1 clique.
  - **Nunca** são solicitados escopos de Gmail, Google Drive ou Contatos.
- **Privacidade LGPD nos eventos do Google Agenda:** somente dados mínimos são enviados ao evento Google (**nome do cliente, empreendimento, unidade/lote, ponto de encontro, nome e telefone do corretor e link para o lead no CalcuLar**). **CPF, renda, documentos e observações internas nunca vão ao Google Agenda.**
- **Convite ao cliente:** opcional (desmarcado por padrão) e habilitado somente quando o lead possui e-mail válido e consentimento LGPD registrado.

---

## 2. Passo a Passo no Google Cloud Console (Fora do Código)

Para ativar a integração real em ambiente de teste ou produção:

1. **Crie o projeto:** acesse [Google Cloud Console](https://console.cloud.google.com/) e crie um projeto (ex.: `CalcuLar CRM`).
2. **Ative a API:** em **APIs e Serviços → Biblioteca**, pesquise **Google Calendar API** e clique em **Ativar**.
3. **Configure a Tela de Consentimento OAuth (Google Auth Platform / OAuth consent screen):**
   - Tipo de público: **Externo**;
   - Preencha nome do app (`CalcuLar`), e-mail de suporte, logotipo e links de Política de Privacidade (`/privacidade.html`) e Termos (`/termos.html`);
   - Em **Escopos**, adicione exatamente os 6 escopos listados na Seção 1 acima;
   - Em **Usuários de teste** (enquanto o app estiver em modo *Testing*), adicione as contas Google de teste (até 100 contas).
4. **Crie as credenciais OAuth 2.0:**
   - Em **APIs e Serviços → Credenciais → Criar credenciais → ID do cliente OAuth**;
   - Tipo de aplicativo: **Aplicativo da Web**;
   - **Origens JavaScript autorizadas:**
     - `http://127.0.0.1:8787` (teste local)
     - `https://calcular-nine-sigma.vercel.app` (ou seu domínio oficial)
   - **URIs de redirecionamento autorizados (Redirect URI exatos):**
     - `http://127.0.0.1:8787/app.html`
     - `https://calcular-nine-sigma.vercel.app/app.html`
   - Copie o **Client ID** e o **Client Secret** (nunca coloque o Client Secret no GitHub ou no front-end!).
5. **Configure os Secrets no painel do Supabase (`Project Settings → Edge Functions → Secrets`):**
   - `GOOGLE_CLIENT_ID` = seu Client ID do Google Cloud
   - `GOOGLE_CLIENT_SECRET` = seu Client Secret do Google Cloud
   - `GOOGLE_SECRETS_ENCRYPTION_KEY` = chave aleatória forte de 32+ caracteres (para cifrar os tokens em AES-256-GCM)
   - `GOOGLE_WEBHOOK_TOKEN_SECRET` = chave aleatória forte para validar o cabeçalho `X-Goog-Channel-Token`
   - `APP_PUBLIC_URL` = URL pública do CalcuLar (ex.: `https://calcular-nine-sigma.vercel.app`)
6. **Publicação e Verificação do Google (Produção):**
   - **Limitação oficial do modo Testing:** enquanto o app estiver em **Testing**, o Google expira automaticamente os *refresh tokens* após **7 dias** (exigindo clicar em **Reconectar**) e bloqueia usuários fora da lista de teste.
   - Para uso contínuo por clientes externos sem expiração de 7 dias e sem a tela de *"app não verificado"*, mude o status para **Em produção** e conclua o processo de **Verificação de Escopos Sensíveis** no Google Cloud Console (enviando domínio verificado, política de privacidade e vídeo demonstrando o uso dos escopos de Calendar).

---

## 3. Fluxos Implementados no CalcuLar

1. **Conectar / Escolher Agenda / Desconectar:**
   - **Meu perfil** e **Configuração → Integrações → Google Agenda**;
   - Botão **Conectar com o Google** inicia OAuth 2.0 + PKCE (`S256`) + `state` assinado (anti-CSRF);
   - Botão **Escolher / Criar "Visitas CalcuLar"** permite usar a agenda principal ou criar uma agenda dedicada;
   - Botão **Desconectar** encerra canais push, revoga o token no Google (`oauth2.googleapis.com/revoke`) e apaga os tokens do servidor sem apagar as visitas salvas no CalcuLar.
2. **Agendar ao mover para "Visita agendada":**
   - Arrastar ou mover um lead para **Visita agendada** abre a janela de agendamento; **se cancelar, o lead permanece na etapa anterior**;
   - Também acessível pelo botão **📅 Visita** no cartão do Kanban, na **Ficha 360°**, no painel da **Conversa (WhatsApp/Direct)** e na sub-aba **📅 Agenda de Visitas**;
   - Verifica conflitos em tempo real (visitas locais + Google `freeBusy`), alerta datas passadas e travessia de meia-noite, e salva sempre com fuso explícito (padrão `America/Sao_Paulo`).
3. **Sem Google conectado & falhas:**
   - O agendamento funciona normalmente mesmo sem Google conectado, exibindo aviso claro e botão **⬇ .ics** (convite padrão RFC 5545);
   - Em caso de falha da API, rate-limit ou revogação de token, a visita não é perdida: fica marcada como `pendente`/`erro`, entra em fila de retentativa exponencial (`2m → 10m → 30m → 2h → 6h`), gera alerta para o administrador em `crm_integration_alerts` e oferece botão **🔄 Sincronizar** ou **Reconectar**.
4. **Remarcar, Cancelar, Visita Realizada e Troca de Corretor:**
   - **Remarcar:** atualiza o mesmo `google_event_id` (sem duplicar) e registra no histórico;
   - **Cancelar ou mover para "Perdido":** pergunta confirmação, remove o evento no Google Agenda e registra o motivo;
   - **Visita realizada:** mantém o evento passado no Google, registra na linha do tempo e cria automaticamente a tarefa seguinte (*"Enviar simulação ou proposta pós-visita"*);
   - **Mudança de corretor:** pede confirmação para cancelar na agenda antiga e recriar na agenda do novo corretor.
5. **Sincronização de 2 vias (Google Agenda → CalcuLar):**
   - Usa `events.watch` apontando para `/functions/v1/google-calendar-webhook` com validação de `X-Goog-Channel-ID` + `X-Goog-Channel-Token` (SHA-256 em tempo constante);
   - Faz pull incremental via `syncToken` e trata `410 Gone` automaticamente com *full resync*;
   - **Proteção anti-laço:** compara `etag` e `last_pushed_hash` para que mudanças feitas pelo próprio CalcuLar nunca voltem como novas alterações;
   - **Renovação de canais push e lembretes WhatsApp:** agende uma chamada periódica (ex.: a cada 6h ou 1h via cron) para `POST /functions/v1/google-calendar-webhook` com cabeçalho `x-cron-secret: <GOOGLE_CALENDAR_CRON_SECRET>` para renovar canais próximos de 7 dias e processar lembretes WhatsApp opt-in (template oficial Meta).

---

## 4. Variáveis da Vercel × Secrets do Supabase (Separação Estrita)

| Onde configurar | Variável / Secret | Tipo | Observação |
|---|---|---|---|
| **Vercel** (`Project Settings → Environment Variables`) | `CALCULAR_SUPABASE_URL` | Pública | URL do projeto Supabase (`https://dfckbmhbrorfkejufori.supabase.co`) — já configurada |
| **Vercel** (`Project Settings → Environment Variables`) | `CALCULAR_SUPABASE_KEY` | Pública (`publishable`) | Chave publicável do Supabase — já configurada |
| **Supabase** (`Edge Functions → Secrets`) | `GOOGLE_CLIENT_ID` | Servidor | Client ID do OAuth Web Client no Google Cloud |
| **Supabase** (`Edge Functions → Secrets`) | `GOOGLE_CLIENT_SECRET` | **Secreto** | **NUNCA** colocar na Vercel, no GitHub ou no navegador |
| **Supabase** (`Edge Functions → Secrets`) | `GOOGLE_SECRETS_ENCRYPTION_KEY` | **Secreto** | Chave aleatória forte (32+ caracteres) para AES-256-GCM |
| **Supabase** (`Edge Functions → Secrets`) | `GOOGLE_WEBHOOK_TOKEN_SECRET` | **Secreto** | Chave aleatória forte para validar `X-Goog-Channel-Token` |
| **Supabase** (`Edge Functions → Secrets`) | `APP_PUBLIC_URL` | Servidor | `https://calcular-nine-sigma.vercel.app` (ou domínio próprio) |

### Endereços de retorno por ambiente (Google Cloud Console)
- **Local:** Origem `http://127.0.0.1:8787` · Redirect URI `http://127.0.0.1:8787/app.html`
- **Preview Vercel:** Origem `https://<url-da-preview>.vercel.app` · Redirect URI `https://<url-da-preview>.vercel.app/app.html`
- **Produção Vercel:** Origem `https://calcular-nine-sigma.vercel.app` · Redirect URI `https://calcular-nine-sigma.vercel.app/app.html`
- **Webhook Push 2 vias (Google → Supabase):** `https://dfckbmhbrorfkejufori.supabase.co/functions/v1/google-calendar-webhook`

---

## 5. Publicação Segura na Vercel e Plano de Reversão (Rollback)

- **Compatibilidade retroativa do banco:** a migração `202612210003_crm_google_calendar_visits.sql` é 100% aditiva (apenas cria tabelas novas e adiciona a coluna opcional `visit_id` em `crm_lead_activities`), nunca derrubando o código anterior em produção.
- **Como reverter rapidamente em caso de problema:**
  1. **Na Vercel (rollback imediato em segundos):** acesse **Deployments** do projeto `calcular`, localize o deploy anterior estável (ex.: `dpl_AnvfHjRWmufh2SxuEZ7D616oVJnD` ou o último `READY` anterior) e clique em **Instant Rollback / Promote to Production**.
  2. **No Git (sem reescrever histórico e sem force push):** execute `git revert <hash-do-commit>` na branch `main` e faça `git push origin main`.
  3. **No banco:** não é necessário apagar tabelas (a coluna e tabelas aditivas são ignoradas pelo código anterior, preservando todas as visitas já salvas).
