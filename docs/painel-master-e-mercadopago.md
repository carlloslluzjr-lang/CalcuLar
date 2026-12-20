# Painel Master, Segurança 2FA, Acessos (LGPD) e Integração Mercado Pago — CalcuLar

Este documento consolida a arquitetura, operação, configuração (Sandbox e Produção) e governança do **Painel Master** e da integração de planos com o **Mercado Pago** no CalcuLar.

---

## 1. Papel de Super Administrador e Autenticação 2FA (TOTP)

- **Separação das empresas clientes**: o papel `super_admin` vive em `public.platform_admins`, totalmente separado de `organization_members`. Ele não pertence a nenhuma empresa cliente.
- **Zero senhas fixas / "senha mestra"**: o acesso é controlado exclusivamente por conta Supabase Auth + vínculo explícito no servidor em `platform_admins` + segundo fator TOTP (`aal2`).
- **Impossibilidade de auto-promoção**: `platform_admins` tem RLS sem políticas de `INSERT`/`UPDATE`/`DELETE` para usuários autenticados comuns. Nenhum cliente ou `owner` de empresa consegue se promover pela interface ou API REST.
- **2FA obrigatório no servidor (`aal2`)**: todas as políticas RLS e a Edge Function `platform-master-api` verificam `public.is_platform_super_admin_aal2()`, exigindo:
  1. Usuário ativo em `public.platform_admins`;
  2. `auth.jwt()->>'aal' = 'aal2'` (TOTP verificado via aplicativo autenticador).
- **Segurança adicional**:
  - Alerta automático por e-mail a cada novo login master (`notify_on_login`);
  - Restrição opcional por IP (`allowed_ips inet[]`) configurável no Painel Master;
  - Sessão sem limite artificial de expiração (renovação padrão Supabase Auth), podendo ser revogada imediatamente em caso de perda de dispositivo.

### Como adicionar ou revogar outro Super Administrador (somente via servidor)

Execute no SQL Editor do Supabase (como `postgres` / `service_role`) após o usuário criar conta no CalcuLar:

```sql
-- Adicionar novo super administrador (somente por e-mail autorizado)
insert into public.platform_admins (user_id, email, role, active, notify_on_login, notes)
select u.id, lower(u.email), 'super_admin', true, true, 'Autorizado pelo proprietário'
from auth.users u
where lower(u.email) = 'novo-admin@seudominio.com.br'
on conflict (user_id) do update set active = true, updated_at = now();

-- Revogar acesso de super administrador
update public.platform_admins
set active = false, updated_at = now()
where lower(email) = 'antigo-admin@seudominio.com.br';
```

---

## 2. Trilha de Auditoria Imutável e Modo "Ver como" (Suporte)

- **Auditoria imutável (`public.platform_audit_logs`)**:
  - Protegida pelo trigger `trg_platform_audit_immutable` (`BEFORE UPDATE OR DELETE`), que lança exceção mesmo para administradores.
  - Registra quem executou, ação, empresa alvo, usuário alvo, motivo, metadados sanitizados (nunca senhas/segredos), IP e data/hora.
- **Modo "Ver como" (`public.support_impersonation_sessions`)**:
  - Exige motivo obrigatório (mín. 5 caracteres) e prazo limite (15, 30 ou 60 min);
  - Padrão **somente leitura** (modo edição exige confirmação explícita extra);
  - Faixa fixa e persistente no topo do sistema durante toda a sessão;
  - Checkbox opcional para notificar o proprietário da empresa por e-mail;
  - Nunca revela senhas, tokens Meta/WhatsApp, chaves bancárias ou segredos de provedores de IA.

---

## 3. Registro de Acessos (Logins) por Plano e LGPD

- **Tabela**: `public.auth_access_logs`, alimentada pela Edge Function `auth-access-logger` a partir de eventos do Supabase Auth **sem nunca receber ou gravar senhas**.
- **Campos registrados**: data/hora, usuário, e-mail, empresa, plano vigente no momento do login, resultado (`success`/`failure`), dispositivo/navegador/SO, localização aproximada e endereço IP.
- **Alertas automáticos de comportamento suspeito**:
  - `brute_force_failures`: 5+ falhas seguidas no mesmo e-mail em 15 minutos;
  - `impossible_travel`: logins bem-sucedidos de países distintos em menos de 2 horas;
  - `users_over_plan_limit`: empresa com usuários acima do limite contratado do plano.
- **Base legal e retenção LGPD**:
  - Base legal: cumprimento de obrigação legal (Marco Civil da Internet, Art. 15) e legítimo interesse de segurança (LGPD, Art. 7º, II e IX).
  - Prazo de retenção: **6 meses (180 dias)**. Após esse prazo, a rotina `anonymize_expired_access_logs()` (acionada na conciliação diária) anonimiza e-mail, IP, localização e user-agent.
  - Atendimento a titulares (LGPD Art. 18): botão **"LGPD: Anonimizar titular"** na tela Acessos do Painel Master, com registro na trilha de auditoria imutável.

---

## 4. Integração com o Mercado Pago (Sandbox e Produção)

### Modelo Híbrido Hospedado (conforme documentação oficial Mercado Pago Brasil)
- **Cartão de crédito recorrente**: API de Assinaturas (`POST /preapproval`, `PUT /preapproval/{id}`, `GET /preapproval/{id}`) redirecionando para a página hospedada (`init_point`).
- **Pix e Boleto**: Checkout Pro hospedado (`POST /checkout/preferences`) por período de cobrança, com lembretes automáticos antes do vencimento (3 dias e 1 dia antes).
  - *Nota oficial*: a API `/preapproval` do Mercado Pago no Brasil aceita apenas cartão de crédito e saldo em conta; Pix e boleto não são suportados como recorrência nessa API. O suporte a **Pix Automático via API** fica registrado como pendência para evolução assim que o Mercado Pago disponibilizar endpoint REST público estável.
- **Segurança**: nenhum dado de cartão transita ou é armazenado no CalcuLar.

### Secrets do Supabase (nunca versionar no GitHub)
Configure via Supabase Dashboard → *Edge Functions → Secrets*:

| Secret | Ambiente | Uso |
|---|---|---|
| `MP_ENV` | `sandbox` ou `production` | Define o ambiente ativo (exibido no selo do Painel Master) |
| `MP_SANDBOX_ACCESS_TOKEN` | Sandbox | Access Token de teste (Checkout Pro) ou Access Token de produção da **Conta de Teste Vendedora** (para testar `/preapproval`) |
| `MP_SANDBOX_WEBHOOK_SECRET` | Sandbox | Chave secreta configurada em *Suas integrações > Webhooks* no MP Developers |
| `MP_PROD_ACCESS_TOKEN` | Produção | Access Token real da conta Mercado Pago da empresa (somente na Fase 5) |
| `MP_PROD_WEBHOOK_SECRET` | Produção | Chave secreta de webhook de produção (somente na Fase 5) |
| `APP_PUBLIC_URL` | Ambos | URL pública do CalcuLar (ex.: `https://calcular-nine-sigma.vercel.app`) |
| `BILLING_RECONCILIATION_CRON_SECRET` | Ambos | Token interno para disparo agendado da conciliação diária |
| `RESEND_API_KEY` *(opcional)* | Ambos | Chave do provedor de e-mail transacional (sem ela, e-mails ficam registrados em `platform_email_outbox`) |
| `PLATFORM_EMAIL_FROM` *(opcional)* | Ambos | Remetente padrão (ex.: `CalcuLar <noreply@seudominio.com.br>`) |

### Passo a passo no Mercado Pago Developers (Sandbox)
1. Crie sua conta Mercado Pago e acesse [Mercado Pago Developers](https://www.mercadopago.com.br/developers) → **Suas integrações → Criar aplicação** (Pagamentos online / Checkout Pro + Assinaturas).
2. Em **Contas de teste**, crie 2 contas no Brasil: 1 **Vendedor** e 1 **Comprador**.
3. Em **Webhooks**, configure a URL:
   `https://dfckbmhbrorfkejufori.supabase.co/functions/v1/billing-webhook?provider=mercadopago`
   Marcando os eventos: **Pagamentos (`payment`)**, **Planos e assinaturas (`subscription_preapproval`, `subscription_authorized_payment`)**.
4. Copie a **Assinatura Secreta** gerada pelo Mercado Pago para `MP_SANDBOX_WEBHOOK_SECRET`.
5. Teste com os cartões oficiais do Mercado Pago (`APRO` aprovado, `OTHE`/`FUND`/`SECU`/`EXPI`/`LOCK` recusados, `CONT` pendente).

### Validação de Webhook (`x-signature`) e Idempotência
- A Edge Function `billing-webhook` extrai `ts` e `v1` do header `x-signature`, `x-request-id` e `data.id` (em minúsculas), monta o manifest oficial `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, calcula **HMAC-SHA256** e compara em tempo constante. Assinatura inválida retorna `401` e é registrada como falha.
- Idempotência garantida por índice único `(provider, event_id)` em `billing_webhook_events`.
- Antes de atualizar qualquer assinatura/fatura, a função sempre consulta a API oficial do Mercado Pago (`GET /v1/payments/{id}`, `GET /preapproval/{id}` ou `GET /authorized_payments/{id}`).

### Mapeamento de Status e Régua de Inadimplência
| Status Mercado Pago | Situação CalcuLar | Efeito |
|---|---|---|
| `payment.approved` / `preapproval.authorized` (`green`) | `active` | Liberação integral e renovação do ciclo |
| `payment.pending` / `in_process` / `preapproval.pending` | Mantém atual (`trialing`/pendente) | Aguardando compensação Pix/Boleto |
| `payment.rejected` / `semaphore = red` | `past_due` → `read_only` → `restricted` | Aciona régua gradual |
| `preapproval.paused` | `read_only` | Somente leitura |
| `preapproval.cancelled` | `cancel_at_period_end = true` | Mantém acesso até o fim do período já pago |
| `payment.refunded` / `charged_back` | `past_due` + fatura `refunded` | Alerta no Master e revisão |

**Régua de inadimplência (sem nunca apagar dados)**:
- **Dias 1–2**: `past_due` — banner de aviso interno e e-mail ao cliente; operação normal.
- **Dias 3–6**: `read_only` — visualização e exportação liberadas; criações/edições bloqueadas no servidor.
- **Dia 7+**: `restricted` — módulos bloqueados, mantendo apenas **Planos CalcuLar** aberto para regularização.

### Conciliação Diária e Nota Fiscal (NFS-e)
- A Edge Function `billing-reconciliation` pode ser agendada diariamente (via Supabase Scheduled Triggers/Cron com header `x-cron-secret`) ou acionada sob demanda no Painel Master. Ela sincroniza status no Mercado Pago (corrigindo webhooks perdidos), aplica a régua 3d/7d, envia lembretes de vencimento e roda a anonimização LGPD de 180 dias.
- Dados fiscais por empresa ficam em `organization_billing_profiles` e cada pagamento possui `nf_status`, `nf_number`, `nf_issued_at` e `nf_url` em `subscription_invoices`, prontos para emissão manual ou integração futura com emissor de NFS-e (ex.: eNotas, Focus NFe, NFE.io).

---

## 5. Como Migrar para Outro Provedor de Pagamento no Futuro

Toda a lógica específica do Mercado Pago está isolada em `supabase/functions/_shared/billing-adapters/mercadopago.ts`, seguindo os contratos de `supabase/functions/_shared/billing-adapters/types.ts`. As tabelas do banco (`subscription_plans`, `organization_subscriptions`, `subscription_invoices`, `billing_webhook_events`) já possuem coluna `provider` (`mercadopago`, `asaas`, `stripe`, `pagarme`, `manual`) e chaves neutras (`provider_customer_id`, `provider_subscription_id`, `provider_invoice_id`). Para trocar de gateway no futuro, basta adicionar um novo adaptador em `_shared/billing-adapters/` e selecioná-lo nas Edge Functions sem alterar o modelo de negócio, RLS ou telas do CalcuLar.

---

## 6. Checklist para Fase 5 (Ativação em Produção — Somente com Autorização)

1. Aplicar as migrações `202612180001` e `202612180002` no projeto Supabase de produção (`dfckbmhbrorfkejufori`);
2. Publicar as Edge Functions (`auth-access-logger`, `platform-master-api`, `billing-checkout-gateway`, `billing-webhook`, `billing-reconciliation`);
3. Fazer login com `carlloslluzjr@gmail.com` e ativar o 2FA (TOTP) no aplicativo autenticador (recomendado cadastrar um 2º fator backup);
4. Definir os preços e limites finais dos planos diretamente no Painel Master;
5. Configurar os secrets de produção do Mercado Pago (`MP_ENV=production`, `MP_PROD_ACCESS_TOKEN`, `MP_PROD_WEBHOOK_SECRET`) e a URL do webhook no MP Developers;
6. Executar uma cobrança real de baixo valor de ponta a ponta (checkout → aprovação → webhook → ativação → conciliação → estorno).
