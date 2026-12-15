# Fase 1 — Integração Multi-Provedor de IA para Importação de Mapas (CalcuLar)

- **Data da verificação documental:** 15/12/2026
- **Escopo da Fase 1:** Verificação nas documentações oficiais dos provedores, verdades sobre planos de chat vs. API, regras de privacidade e treinamento, status oficial de Meta/Muse e Ollama, arquitetura da camada de adaptadores, estimativa de custos, premissas escritas e proposta de texto de consentimento LGPD (**sem alteração de código de aplicação nesta fase**).
- **Decisões confirmadas na Etapa 0:**
  - Modelo de cobrança **híbrido** (cada empresa pode conectar sua própria chave BYOK, e a plataforma suporta chave gerenciada com cota por plano);
  - Provedores da 1ª versão: **Google Gemini**, **OpenAI (API)**, **Anthropic (Claude)**, **Meta Model API (Muse)** e **Modelo aberto em servidor próprio (Ollama / compatível OpenAI)**;
  - Disponível a partir do **Plano 2** (`empresas` e `master`; bloqueado no servidor para `corretor`);
  - Camadas gratuitas de API permitidas **mediante aviso explícito e aceite reforçado** sobre eventual uso de dados para treinamento;
  - Envio de planta + contexto técnico cadastral (sem PII) autorizado mediante consentimento registrado;
  - Migrações SQL mantidas versionadas localmente e testadas apenas em ambiente local/teste (nunca aplicadas em produção sem autorização expressa).

---

## 1. Verdades obrigatórias sobre Assinaturas de Chat vs. API

Confirmado nas documentações oficiais de todos os provedores avaliados em 15/12/2026:

1. **Assinaturas de chat NÃO dão acesso à API:**
   - **ChatGPT Plus / Pro** (`chatgpt.com`) é totalmente separado da **OpenAI API Platform** (`platform.openai.com`), que tem cobrança própria por token/créditos pré-pagos.
   - **Claude Pro / Max** (`claude.ai`) é separado da **Claude Console / API** (`platform.claude.com`), que exige créditos pré-pagos independentes.
   - **Gemini Advanced / Google AI Pro** (chat consumidor) é separado da **Gemini Developer API** (`aistudio.google.com` / Google Cloud Billing).
   - **Meta AI / Muse Code** (contas pessoais) é separado da **Meta Model API** (`dev.meta.ai`).
2. **Proibição absoluta de práticas não oficiais:** O CalcuLar conecta-se **exclusivamente por chave de API oficial** (ou endpoint compatível autorizado pelo administrador). Jamais será implementado login em conta de chat, extração de cookies/sessão ou automação de navegador contra interfaces de chat.

---

## 2. Levantamento Oficial por Provedor (15/12/2026)

> Os preços abaixo foram confirmados nas páginas oficiais em 15/12/2026 e podem mudar nos provedores. O CalcuLar **não fixa nomes de modelos no código**: lista modelos dinamicamente da API do provedor e usa tabelas de referência editáveis apenas para estimativa de custo.

| Provedor | Base URL / Descoberta de Modelos | Camada Gratuita de API? | Uso de Dados para Treinamento | Visão + JSON Estruturado | Faixa de Preço Oficial (por 1M tokens) | Fontes Oficiais |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Google Gemini Developer API** | `https://generativelanguage.googleapis.com/v1beta` (`GET /models`) | **Sim** (Google AI Studio, sem cartão, modelos Flash/Hydrogen com limite dinâmico de RPM/RPD) | **Free Tier:** **SIM** — Google pode usar prompts/imagens para treinar modelos e revisão humana (aplica-se ao Brasil).<br>**Paid Tier (Tier 1+, US\$ 5+):** **NÃO treina** | Nativo multimodal + `responseJsonSchema` | Flash-Lite: **US\$ 0,25** in / **US\$ 1,50** out<br>Flash / Hydrogen: **US\$ 0,75–1,50** in / **US\$ 3,75–7,50** out<br>Neon / Carbon: **US\$ 3,00–4,00** in / **US\$ 15,00–20,00** out | `ai.google.dev/gemini-api/docs/pricing`<br>`ai.google.dev/gemini-api/terms` |
| **OpenAI API Platform** | `https://api.openai.com/v1` (`GET /models`) | **Não permanente** (apenas eventuais créditos promocionais ou programa voluntário *opt-in* de compartilhamento de dados) | **API Padrão:** **NÃO treina** (retenção até 30 dias p/ abuso; ZDR enterprise).<br>**Se empresa ativar Data Sharing opt-in:** **SIM** | Nativo em `/v1/chat/completions` e `/v1/responses` com `json_schema` (`strict: true`) | Econômico (`gpt-4o-mini` / `gpt-5-mini`): **US\$ 0,15–0,25** in / **US\$ 0,60–2,00** out<br>Principal (`gpt-5` / `gpt-4o`): **US\$ 1,25–2,50** in / **US\$ 10,00** out | `openai.com/api/pricing`<br>`openai.com/enterprise-privacy` |
| **Anthropic Claude API** | `https://api.anthropic.com/v1` (`GET /models`) | **Não** (sem free tier nem trial autoatendimento; compra mínima de créditos ~US\$ 5) | **API Padrão:** **NÃO treina** (elegível a ZDR; schemas JSON podem ficar em cache técnico por até 24h) | Nativo em `/v1/messages` + `output_config.format` (`json_schema`) / `strict` tool use | Haiku (<100k): **US\$ 0,10** in / **US\$ 0,50** out<br>Sonnet: **US\$ 2,00** in / **US\$ 10,00** out<br>Opus: **US\$ 4,00** in / **US\$ 20,00** out | `platform.claude.com`<br>`docs.anthropic.com` |
| **Meta Model API (Muse)** | `https://api.meta.ai/v1` (`GET /models`, compatível OpenAI/Anthropic) | Créditos/preview promocionais sujeitos à disponibilidade regional (**confirmar Brasil em `dev.meta.ai`**); existe modo `-contributor` (~90% mais barato) | **Modelos padrão (`muse-spark`, `muse-wonder`, `muse-ember`):** **NÃO treina**.<br>**Modelos `-contributor`:** **SIM — usa dados para treinamento** | Nativo multimodal (contexto 1M) + `/v1/chat/completions` e `/v1/responses` | `muse-ember-1.1`: **US\$ 0,07** in / **US\$ 0,35** out<br>`muse-spark-1.3`: **US\$ 1,25** in / **US\$ 4,25** out<br>`muse-spark-1.3-contributor`: **US\$ 0,10** in / **US\$ 0,20** out<br>`muse-wonder-1.0`: **US\$ 4,00** in / **US\$ 20,00** out | `dev.meta.ai`<br>`api.meta.ai/v1` |
| **Servidor Próprio (Ollama / vLLM / Compatível OpenAI)** | `<URL_HTTPS_EMPRESA>/v1` (`GET /models`, `POST /chat/completions`) | **100% gratuito por chamada** (custo apenas de hardware/hospedagem da empresa) | **100% privado** (dados não saem da infraestrutura escolhida pela empresa) | Suportado via `/v1/chat/completions` (`image_url` base64 + `response_format` JSON Schema) | **US\$ 0,00 / token** (ver requisitos de hardware na seção 2.2) | `ollama.com/docs` |

### 2.1 Status de Meta / Muse e Meta Llama
- **Meta Model API (Muse):** Possui API pública documentada em `https://api.meta.ai/v1` com autenticação `Bearer MODEL_API_KEY` gerada em `dev.meta.ai` e compatibilidade *drop-in* com OpenAI/Anthropic.
  - **Pendência registrada:** Como o portal `dev.meta.ai` aplicou liberações regionais escalonadas na abertura pública, a disponibilidade prática de criação de conta/faturamento no Brasil e o teste com chave real ficam registrados como **pendência de validação em conta real**, mantendo o conector `meta_muse` totalmente estruturado e pronto para ativação imediata.
  - **Regra de privacidade automática:** O conector `meta_muse` detectará automaticamente qualquer ID de modelo terminado em `-contributor` e exibirá o alerta crítico de uso de dados para treinamento antes de permitir o uso.
- **Meta Llama (pesos abertos — Llama 3.2 Vision / Llama 4):** Não há cobrança proprietária central da Meta; podem ser usados pela opção **Servidor Próprio (Ollama)** ou via **Provedor Compatível OpenAI** (ex.: OpenRouter, Together, Groq — US\$ 0,16 a US\$ 0,90/1M tokens para visão).

### 2.2 Requisitos de Hardware — Servidor Próprio (Ollama / Modelos Abertos)
- **Modelos de visão compactos (3B–11B, ex.: `llama3.2-vision`, `qwen2.5vl:7b`):** mínimo de **8 GB a 16 GB de VRAM/RAM** (GPU NVIDIA RTX 3060/4060 12 GB ou Apple Silicon 16 GB com ~20% de folga para KV-cache).
- **Modelos de visão maiores (32B+):** **24 GB a 48 GB+ de VRAM** (RTX 4090 / L4 / A10G / A100).
- **Segurança de rede (anti-SSRF):** Para URLs personalizadas de servidor próprio, o servidor do CalcuLar validará HTTPS obrigatório em produção e bloqueará IPs de metadados de nuvem (`169.254.169.254`), loopback e redes privadas (exceto em modo de teste local explicitamente habilitado).

---

## 3. Estimativa de Custos por Análise de Mapa

Consumo típico por importação (imagem otimizada da planta em 1.600–2.400 px + lista enxuta do cadastro do empreendimento + resposta JSON estruturada):

- **Planta pequena/média (50 a 100 lotes, ex.: Villa Natura Reserve com 54 lotes):** ~6.000 tokens de entrada + ~3.000 tokens de saída.
- **Planta grande (500 lotes, processada em quadrantes/lotes):** ~25.000 tokens de entrada + ~18.000 tokens de saída.

| Faixa de Modelo | Exemplos de Família | Custo Est. — Planta 54–100 lotes | Custo Est. — Planta 500 lotes | Uso de Dados |
| :--- | :--- | :---: | :---: | :--- |
| **Gratuito / Contributor** | Gemini Free Tier, Meta `-contributor` | **US\$ 0,00** a **US\$ 0,001** | **US\$ 0,00** a **US\$ 0,006** | **Pode treinar** (alerta + aceite obrigatório) |
| **Econômico Pago** | Gemini Flash-Lite, GPT-4o/5 mini, Claude Haiku, Muse Ember | **US\$ 0,002 – US\$ 0,008** | **US\$ 0,01 – US\$ 0,04** | Não treina (API padrão) |
| **Recomendado (Equilíbrio)** | Gemini Flash/Hydrogen, Muse Spark, GPT-5, Claude Sonnet | **US\$ 0,02 – US\$ 0,05** | **US\$ 0,10 – US\$ 0,25** | Não treina (API padrão) |
| **Alta Complexidade** | Gemini Carbon, Claude Opus, Muse Wonder | **US\$ 0,08 – US\$ 0,12** | **US\$ 0,40 – US\$ 0,60** | Não treina (API padrão) |
| **Servidor Próprio** | Ollama / vLLM local ou VPS com GPU | **US\$ 0,00 / chamada** | **US\$ 0,00 / chamada** | 100% privado na infra da empresa |

> **Recomendação prática de custo-benefício:** Para a maioria das plantas em imagem/PDF escaneado, começar com modelos **Econômico Pago** ou **Recomendado (Equilíbrio)** (~US\$ 0,01 a US\$ 0,05 por planta) combinados à segmentação geométrica determinística já implementada nas Fases 2–3 entrega o melhor retorno, mantendo o custo mensal muito baixo (30 análises/mês ≈ US\$ 0,60 a US\$ 1,50). Para arquivos vetoriais limpos (KML, GeoJSON, SVG, DXF), o modo sem IA já atinge ~100% de precisão a custo zero — a IA só precisa atuar quando o administrador solicitar apoio ou em casos com rótulos ambíguos/imagem.

---

## 4. Arquitetura Técnica Recomendada (Fases 2 a 4)

### 4.1 Padrão Adaptador Único no Servidor (`supabase/functions/ai-map-gateway/index.ts`)
Todos os provedores implementam a mesma interface no servidor:
- `validateKey(config)` — valida credencial em tempo real sem gravar a chave em log;
- `listModels(config)` — consulta `GET /models` do provedor, filtra modelos ativos com suporte a visão e retorna opções para seleção automática ou manual;
- `analyzeMapVision(config, imagePayload, catalogContext, schema)` — envia imagem + resumo cadastral (zero PII) exigindo resposta JSON Schema estrita; em caso de violação de esquema, executa **1 tentativa adicional** e depois marca falha/aciona fallback;
- `assistMapRevision(config, prompt, reviewStateSummary, schema)` — (Fase 4) propõe ações estruturadas de revisão (`mark_non_lot`, `swap_units`, `filter_items`, `update_label`) sempre exibidas para aprovação humana antes de aplicar;
- `estimateCost(usage, modelPricing)` e `classifyError(httpStatus, body)` — classifica `invalid_key`, `rate_limited`, `quota_exceeded`, `timeout`, `schema_invalid`, `provider_down`.

### 4.2 Ordem de Fallback e Regras de Ouro
1. **IA Principal** (configurada pela empresa: BYOK ou Plataforma);
2. **IA Alternativa** (se configurada e ativa, acionada automaticamente em caso de `429`, `5xx`, timeout ou falha de esquema);
3. **Modo sem IA (sempre disponível):** motor determinístico já existente (`lot-map-auto-import.js` + `lot-map-raster.js` + `map-import-raster-api`).

**Validação determinística pós-IA (anti-alucinação):**
- Nenhum identificador de quadra/lote inventado pela IA é aceito como vínculo existente (cruzamento estrito contra `units` da empresa/empreendimento);
- Polígonos sobrepostos (>25% IoU) ou fora dos limites da imagem são sinalizados/descartados com motivo explícito;
- Divergência de área >15% reduz confiança e destaca para revisão manual;
- **Preços e condições de pagamento NUNCA são calculados pela IA:** a IA apenas sugere o vínculo com a unidade cadastrada (ou lê eventual quadro impresso como *sugestão destacada*), enquanto valores, descontos, bônus, entrada e parcelas são sempre calculados pelo motor existente [lot-pricing-engine.js](file:///C:/Users/carlo/OneDrive/Documentos/GitHub/CalcuLar/lot-pricing-engine.js);
- Origem visível por campo/item: **`cadastro`**, **`planta (OCR)`** ou **`IA (sugestão)`**.

### 4.3 Banco de Dados e Segurança (Migração planejada para Fase 2)
Arquivo planejado: `supabase/migrations/202612150002_ai_providers_vault_usage_and_consent.sql` (apenas em ambiente de teste até sua autorização):
- `public.ai_provider_connections`: metadados seguros da conexão (`provider`, `billing_mode` `byok|platform`, `provider_plan_tier` `free|paid|self_hosted`, `api_key_last4`, `selected_model`, `priority_role` `primary|fallback|inactive`, `status`, `monthly_call_limit`, `monthly_budget_usd`, `alert_threshold_pct`, `custom_base_url`, `allows_data_training_ack`);
- `public.ai_provider_secrets`: cofre exclusivo do servidor (`encrypted_api_key`, `encryption_iv`, AES-256-GCM seguindo exatamente o padrão de `crm_integration_secrets`, com `REVOKE ALL FROM public, anon, authenticated`);
- `public.ai_organization_consents`: registro auditável de aceite LGPD/confidencialidade (`consent_version`, `consent_text_hash`, `free_tier_training_ack`, `accepted_by`, `accepted_at`, `revoked_at`);
- `public.ai_usage_logs`: telemetria por chamada (`provider`, `model`, `action`, `input_tokens`, `output_tokens`, `estimated_cost_usd`, `latency_ms`, `status`, `error_code`, `import_id`, **sem planta e sem resposta da IA**);
- `public.development_ai_settings`: interruptor por empreendimento (`ai_enabled`, permitindo desligar IA em empreendimentos confidenciais);
- `public.development_map_import_ai_runs`: vínculo estruturado com `development_map_imports` (contagem de sugestões aceitas, rejeitadas por alucinação/sobreposição, histórico de comandos do assistente e desfazer);
- Atualização de `subscription_plans.limits_json` com chaves `ai_map_enabled` e `max_ai_map_analyses_month` (aplicadas no servidor via RPC/Edge Function).

### 4.4 Interface (Reaproveitando `Configuração → 🔗 Integrações`)
- Evolução da view existente `Configuração → Integrações` (`crmIntegrationsView`) com subabas: **`Meta & WhatsApp`** | **`Inteligência Artificial`** (restrita a `owner` e `admin`);
- Cartões para **Google Gemini**, **OpenAI**, **Anthropic Claude**, **Meta (Muse)**, **Modelo Próprio (Ollama)** e **Outro Compatível OpenAI**, mostrando status, tipo de plano, aviso de treinamento/privacidade, últimos 4 dígitos da chave, botão testar/trocar/remover e passo a passo de obtenção da chave;
- Painel de uso mensal com barra de progresso de chamadas e custo estimado, alerta visual e bloqueio no servidor ao atingir 100% do limite.

---

## 5. Premissas Registradas por Escrito (para sua aprovação antes da Fase 2)

1. **Limites padrão por plano (parametrizáveis no banco em `subscription_plans.limits_json`):**
   - **Plano 1 — Corretor (`corretor`):** IA de mapas **bloqueada no servidor** (`ai_map_enabled: false`, `max_ai_map_analyses_month: 0`).
   - **Plano 2 — Imobiliárias, Incorporadoras e Loteadoras (`empresas`):** IA habilitada (`ai_map_enabled: true`); cota padrão de **30 análises/mês** no modo gerenciado pela plataforma; no modo BYOK (chave própria), sem cobrança da CalcuLar e teto padrão editável pelo admin de **US\$ 25,00/mês** (alerta em 80%, bloqueio em 100%).
   - **Plano 3 — Master (`master`):** IA habilitada (`ai_map_enabled: true`), cota **ilimitada** no plano (com teto opcional configurável pelo admin da empresa para controle financeiro).
2. **Camada gratuita / treinamento (Resposta 4 = "Sim"):** Permitiremos conectar planos gratuitos (como Gemini Free Tier) e modelos `-contributor` (Meta Muse) exibindo aviso destacado sobre possível uso de dados para treinamento e exigindo aceite reforçado registrado em `ai_organization_consents`, deixando claro que a responsabilidade pelo plano e pelos termos do provedor é da empresa.
3. **Proposta de Texto de Consentimento LGPD e Confidencialidade (Resposta 5 = "Sim"):**
   > *"Ao ativar a integração de Inteligência Artificial no CalcuLar, confirmo que estou autorizado pela empresa a enviar, exclusivamente para fins de leitura e associação de mapas de empreendimentos, a imagem/PDF da planta e o resumo técnico cadastral das unidades (quadra, lote, área, tipologia, situação, tabela de preços e condições comerciais) ao provedor de IA selecionado. O CalcuLar não envia dados pessoais de clientes, compradores, corretores ou reservas ao provedor externo. Reconheço que o contrato, a cobrança, a política de privacidade e eventual uso de dados em planos gratuitos ou modos 'contributor' são regidos pelos termos do provedor escolhido, sob responsabilidade da empresa contratante, podendo esta integração ser desativada a qualquer momento por empresa ou por empreendimento."*
4. **Base de avaliação de precisão (Resposta 6 = "Claro"):**
   - **Planta real já localizada localmente (fora do Git):** **Villa Natura Reserve** (`Masterplan FINAL (1).jpeg` + `PROJETO_URBANISTICO_R01 (2).kml` + `Tabela_Villa_Natura_Reserve.xlsx`, 54 lotes em 6 quadras);
   - **Fixtures complementares controladas:** PDF vetorial, planta escaneada com quadro de preços impresso e cenários simulados de falha (chave inválida, 429, JSON malformado, alucinação de lote inexistente, timeout, provedor offline);
   - Se desejar adicionar mais 1–3 plantas reais de outros empreendimentos (ex.: algum PDF já presente em `Downloads`), informe os nomes dos arquivos que deseja incluir nos testes locais.

---

## 6. Plano das Próximas Fases

- **Fase 2:** Migração SQL versionada (`202612150002_ai_providers_vault_usage_and_consent.sql`), camada de provedores + Edge Function `ai-map-gateway` (e espelho local em `server.js`), tela `Configuração → Integrações → Inteligência Artificial` com cofre de chaves (últimos 4 dígitos), consentimento obrigatório, limites no servidor e painel de uso + testes de segurança/RLS.
- **Fase 3:** Checkbox `"Usar IA na identificação"` no upload do mapa, envio seguro (planta + catálogo sem PII), validação determinística anti-alucinação, origem visível (`cadastro` / `planta (OCR)` / `IA (sugestão)`), integração com a tela de revisão existente e fallback automático.
- **Fase 4:** Assistente em linguagem natural na revisão (com prévia, aprovação obrigatória, auditoria e desfazer), fallback automático para IA alternativa + modo sem IA, benchmark real por provedor/formato e documentação completa no `README.md`.
