# Fase 1 — Reconhecimento Automático de Mapas 100% Sem IA (Visão Computacional Clássica, Vetorial e OCR Local)

- **Data da análise:** 16/12/2026
- **Escopo da Fase 1:** Análise prática das plantas reais disponíveis, escolha fundamentada de bibliotecas open-source com licenças comerciais compatíveis, recomendação de infraestrutura isolada e custos reais, conjunto de testes com gabarito e premissas escritas (**nenhum código de produto alterado nesta fase**).
- **Regra arquitetural central:** Todo o reconhecimento roda **100% no servidor do CalcuLar** (sem enviar plantas a nenhum serviço externo de IA, OCR ou visão). A camada de IA opcional permanece isolada e **desligada por padrão**, nunca necessária para o fluxo funcionar.

---

## 1. Análise das Plantas Reais Disponíveis Localmente (Fora do Git)

Inspecionamos os arquivos reais existentes em `C:\Users\carlo\Downloads` (mantidos estritamente fora do repositório Git):

| Arquivo Local | Formato / Estrutura | Achados Reais e Lições para o Pipeline |
| :--- | :--- | :--- |
| **`Planta villa natura reserve\PROJETO_URBANISTICO_R01 (2).kml`** (1,27 MB) | KML exportado pelo AutoCAD Civil 3D (`EXPORTKML`) | Possui apenas 4 `<Polygon>`; os **54 lotes reais** estão em 5.578 segmentos `<LineString>` de 2 pontos sem camada de texto, mais **12 anéis de áreas comuns** (ruas/APP/lago/gleba). Costura geométrica + filtro de outliers + agrupamento espacial WGS84 recupera **54/54 lotes (100%)** e **6/6 quadras (100%)** em ~400 ms. |
| **`Planta villa natura reserve\Masterplan FINAL (1).jpeg`** (528 KB, `1600×891 px`, 1,43 MP) | Imagem raster renderizada (material de divulgação) | **54 lotes** em **6 quadras** com selos laranja (`01..06`), planta inclinada em **~18,4°**, divisas brancas finas anti-serrilhadas (`1px`), sem preços impressos. Segmentação adaptativa clássica atinge **51/54 lotes (94,4%)**, 0 falsos positivos em mata/lago/vizinhança e área calibrada de **99,46%** vs. KML; leitura dos números rotacionados exige OCR com classificador de ângulo + rotação prévia. |
| **`Tabela_Villa_Natura_Reserve.xlsx`** (14 KB, abas `Tabela` e `Resumo`) + **`TABELA VILLA NATURA RESERVE.pdf`** (397 KB, 2 págs, 0 imagens, 4 fontes) | Planilha Excel + PDF **100% vetorial** | Contém **23 lotes disponíveis** nas 6 quadras (`Quadra`, `Lote`, `Área Total (m²)`, `Status`, `Preço Final (R$)`, `Preço por m² (R$)` — ex.: `Q1 L1: 1.204,52 m² · R\$ 819.074`). Mostra que tabelas comerciais frequentemente trazem apenas o estoque disponível (23 de 54), comprovando que o motor **nunca** deve inventar valor para os 31 demais lotes. |
| **`Projeto_93149291_Projeto (1).pdf`** (1,06 MB) | **PDF misto** (1 página, 2 imagens `DCTDecode`, 4 fontes, 11 streams, sem JS) | Combina elementos vetoriais e imagem embutida — caso típico onde o classificador de entrada deve detectar se há caminhos suficientes ou rasterizar em 300+ DPI. |
| **`[Terras Verdes] - Book (5).pdf`** (42,48 MB) | **PDF multipágina grande** (56 páginas, 123 imagens, 25 fontes, **flag `/JS` presente**) | Caso real crítico para o validador de segurança e de páginas: testa rejeição/bloqueio de PDF com conteúdo ativo (`/JavaScript`/`/JS`) e limite de páginas/tamanho antes de gastar CPU/RAM. |

> **Observação honesta sobre representatividade:** Até o momento temos **2 plantas reais completas com gabarito** (KML + Masterplan JPEG + Tabela do Villa Natura) e **3 PDFs reais auxiliares**. Sem 5 a 10 plantas adicionais de outras loteadoras (especialmente fotos tiradas no celular de plantas impressas em papel e PDFs CAD puros), **não prometemos taxas fixas de acerto para estilos não vistos** — o pipeline será calibrado e medido honestamente no conjunto real + casos sintéticos difíceis, e ajustado via **Perfis de Calibração por Loteadora**.

---

## 2. Escolha de Bibliotecas Open-Source (Verificadas em 16/12/2026)

Todas as bibliotecas escolhidas têm **licença permissiva compatível com SaaS comercial fechado** e versões fixadas:

| Função no Pipeline | Biblioteca Escolhida (Versão Fixada) | Licença | Por que foi escolhida (e o que foi rejeitado) |
| :--- | :--- | :--- | :--- |
| **Visão Computacional & Pré-processamento** | `opencv-python-headless==5.1.0.95` + `numpy` + `Pillow` | **Apache-2.0** / BSD / MIT-CMU | Padrão ouro clássico para detecção de desfoque (Laplaciano), retificação de perspectiva (homografia), CLAHE/equalização de sombras, binarização adaptativa, morfologia para fechar falhas de linha, detecção de contornos hierárquicos e aproximação poligonal (Douglas-Peucker). |
| **Geometria & Validação Espacial** | `shapely==2.1.0` | **BSD-3-Clause** | Ponto-dentro-do-polígono com tolerância, cálculo exato de área, simplificação topológica sem auto-interseção, detecção de sobreposição (IoU) e agrupamento de quadras por adjacência. |
| **PDF Vetorial (Caminhos + Texto + Tabelas)** | `pdfplumber==0.11.10` (`pdfminer.six`) | **MIT** | Extrai linhas, retângulos, curvas vetoriais, texto posicionado caractere-a-caractere e quadros de áreas/preços sem rasterizar. **`PyMuPDF (fitz)` foi explicitamente REJEITADO por ser GNU AGPL-3.0** (incompatível com SaaS proprietário sem licença comercial Artifex). |
| **Rasterização de PDF 300+ DPI** | `pypdfium2==5.15.2` (Google PDFium) | **Apache-2.0 / BSD-3-Clause** | Motor C++ ultrarrápido para rasterizar páginas escaneadas/mistas em 300–400 DPI com uso controlado de memória e licença comercialmente segura. |
| **OCR Local Principal (Multi-ângulo + PT-BR)** | `rapidocr-onnxruntime==1.4.4` *(ou `rapidocr==3.10.1`)* | **Apache-2.0** | Executa modelos leves PP-OCR (PaddleOCR) em **ONNX Runtime puro na CPU**, com **classificador nativo de orientação/ângulo** (essencial para números rotacionados em plantas inclinadas como Villa Natura), suporte nativo a português/dígitos e consumo moderado (~300–450 MB RAM em CPU, sem precisar do framework pesado PaddlePaddle nem GPU). |
| **OCR Local Secundário / Fallback Leve** | `Tesseract 5` (`pytesseract` / `tesseract.js==7.0.0`) | **Apache-2.0** | Ultraleve (~50 MB RAM) e muito rápido em PDFs escaneados retos e limpos de 300 DPI com *whitelist* estrita (`0123456789QDLm².,-`). Serve como verificador cruzado de dígitos e fallback rápido no Node local quando o contêiner Python não estiver ativo. |
| **API do Serviço Isolado** | `fastapi==0.165.2` + `uvicorn` (Python 3.11-slim Docker) | **MIT** | Contrato HTTP assíncrono simples, validação estrita de payload e fácil execução tanto local quanto em contêiner isolado. |

---

## 3. Infraestrutura de Processamento e Custos Reais

### 3.1 Por que NÃO rodar em Supabase Edge Functions (confirmado em `supabase.com/docs/guides/functions/limits`)
- **Memória máxima:** **256 MB** por worker (erro `546` ao estourar) — insuficientes para rasterizar PDF A1/A0 a 300 DPI + OpenCV + OCR (~500 MB–1,5 GB de pico);
- **CPU ativa máxima:** apenas **2 segundos** por requisição — processamento clássico + OCR leva tipicamente **5 a 30 segundos** de CPU;
- **Runtime Deno/V8 isolado:** **não executa binários nativos C/C++** (OpenCV, PDFium, ONNX Runtime, Tesseract CLI);
- **Papel correto do Supabase:** autenticação, RLS multiempresa, fila assíncrona no Postgres (`map_recognition_jobs`), Storage privado com URLs assinadas de curta duração e disparo autenticado (Bearer/HMAC server-to-server) para o contêiner de processamento.

### 3.2 Recomendação de Hospedagem e Estimativa de Custos (16/12/2026)

| Opção de Hospedagem | Perfil do Contêiner | Isolamento de Segurança | Custo Estimado / Mês | Indicação |
| :--- | :--- | :--- | :---: | :--- |
| **Google Cloud Run (Recomendada)** | 2 vCPU · 2 GiB RAM · timeout 60s · escala a zero (`min-instances=0`) | Contêiner efêmero sem acesso à rede interna + VPC egress bloqueado | **US\$ 0,00 a US\$ 15,00/mês**<br>*(camada sempre grátis: 180.000 vCPU-s e 360.000 GiB-s/mês ≈ 3.000–6.000 plantas/mês grátis; excedente ~US\$ 0,0015/planta)* | **Melhor custo-benefício** para começar pagando zero quando ocioso e escalar sob demanda. |
| **VPS / Servidor Próprio com Docker** | 2 vCPU · 4 GiB RAM · Docker `--network=none` no worker | Isolamento total em contêiner dedicado | **US\$ 6,00 a US\$ 20,00/mês** (fixo) | Melhor se a operação exigir IP/servidor fixo próprio sem nuvem pública. |
| **Railway / Render / Fly.io** | 2 vCPU · 2 GiB RAM (Docker nativo) | Rede privada isolada | **US\$ 5,00 a US\$ 25,00/mês** | Boa alternativa simples de deploy contínuo via GitHub. |

---

## 4. Pipeline Técnico de 10 Etapas (100% Sem IA)

1. **Verificação imediata de qualidade no envio (Fase 2):**
   - **Imagens:** resolução (largura/altura mínimas), nitidez (variância do Laplaciano para detectar desfoque), contraste global/local, uniformidade de iluminação (sombras/reflexos), detecção de inclinação/perspectiva, bordas cortadas e padrão moiré (pico de alta frequência FFT);
   - **PDF:** classificação automática (**vetorial**, **escaneado** ou **misto**), contagem de páginas, resolução efetiva (DPI) das imagens embutidas e rejeição de conteúdo ativo (`/JavaScript`, `/OpenAction`, `/Launch`, `/EmbeddedFile`);
   - **Nota clara (`Ótima`, `Boa`, `Fraca`, `Insuficiente`)** com orientações práticas acionáveis + opção de reenviar ou seguir por conta do administrador.
2. **Entrada e normalização:** caminho preferencial **PDF vetorial** (`pdfplumber` sem rasterizar); PDFs escaneados/mistos rasterizados via `pypdfium2` a 300+ DPI com detecção automática de página de planta vs. quadro de áreas/legenda.
3. **Pré-processamento de imagem (OpenCV):** detecção da folha/área útil e retificação de perspectiva (homografia), correção de inclinação (Hough / projeção), equalização de sombras (CLAHE + divisão por fundo morfológico), redução de ruído preservando bordas (bilateral) e binarização adaptativa.
4. **Segmentação de lotes:** detecção de linhas + fechamento morfológico de pequenas falhas, hierarquia de contornos (`RETR_TREE`/`RETR_CCOMP`), simplificação poligonal (Douglas-Peucker preservando curvas/esquinas) e descarte geométrico/contextual de ruas, APP, lagos, praças, carimbo, legenda e quadras inteiras.
5. **Leitura de texto (OCR local multi-ângulo):** `RapidOCR` (ONNX CPU) com classificador de ângulo + recorte orientado de cada lote com *whitelist* alfanumérica (`0-9`, `Q/D/L`, `m²`) e verificação complementar em `Tesseract 5` para dígitos ambíguos; leitura de cotas, escala gráfica e quadros de áreas/preços.
6. **Associação texto-polígono:** `shapely` ponto-no-polígono com tolerância; para lotes sem número legível ou linhas de chamada, sugere por vizinhança/sequência **explicitamente marcada como sugestão de baixa confiança** (nunca "chuta" identificador como certo).
7. **Identificação de quadras:** agrupamento por adjacência separada por vias + associação de rótulos (`Q1`, `Quadra 01`, `QD 1`, selos de quadra) + validação de sequência e detecção de duplicidade por quadra.
8. **Escala e áreas:** extração por escala gráfica, cotas lidas ou medida de referência confirmada pelo admin → cálculo de área estimada por polígono.
9. **Validação cruzada com o cadastro (coração da confiabilidade):** compara quadra/lote, área medida/lida vs. cadastrada, quantidade de lotes por quadra e coerência numérica; concordâncias elevam confiança, divergências reduzem e sinalizam.
10. **Vínculo, valores e perfis de calibração:** vincula às unidades existentes, aplica valores e condições pela ordem estrita do CalcuLar (`lot-pricing-engine.js`), nunca aplica preços da planta sem confirmação humana, e permite salvar **Perfis de Calibração por Loteadora** (cores/espessura de linha, estilo de numeração, posição de carimbo/quadro, escala e limiares avançados com botão *"Reprocessar"*).

---

## 5. Conjunto de Testes com Gabarito Versionado

Criado em [tests/map-import-benchmark/classical_cv_benchmark_suite.json](file:///C:/Users/carlo/OneDrive/Documentos/GitHub/CalcuLar/tests/map-import-benchmark/classical_cv_benchmark_suite.json) com **12 cenários padronizados**:
- **2 plantas reais com gabarito completo** (Villa Natura Reserve KML 54 lotes + Masterplan JPEG 54 lotes cruzados com a tabela real de 23 lotes disponíveis);
- **2 PDFs reais de controle** (`TABELA VILLA NATURA RESERVE.pdf` vetorial + `[Terras Verdes] - Book (5).pdf` para teste de segurança `/JS` e limite de páginas);
- **8 cenários sintéticos difíceis com gabarito exato:** PDF vetorial multipágina com quadro de áreas em outra página, foto inclinada com sombra/desfoque (qualidade fraca/insuficiente), linhas falhadas, lotes de esquina/irregulares, quadras com numeração repetida, texto rotacionado 45°/90°, imagem gigante/estresse 1.500+ lotes e arquivos maliciosos/corrompidos.

---

## 6. Premissas Registradas por Escrito (para sua aprovação antes da Fase 2)

Como você respondeu `"inicie"` diretamente após as perguntas da Etapa 0, registro abaixo as premissas adotadas — confirme se estão de acordo ou me diga o que ajustar antes de iniciar a **Fase 2**:

1. **Infraestrutura-alvo:** microserviço Python/Docker isolado preparado para **Google Cloud Run (escala a zero, ~US\$ 0–15/mês)** com `Dockerfile` pronto e execução local integrada ao `server.js` (para funcionar imediatamente nos testes locais na sua máquina sem exigir Docker instalado agora).
2. **Metas realistas de acerto e tempo:**
   - **PDF vetorial / KML / DXF / SVG de boa qualidade:** meta **≥ 95%** de lotes detectados sem ajuste em **< 5 segundos**;
   - **Imagem de alta qualidade / PDF escaneado 300+ DPI:** meta **≥ 80–85%** de lotes segmentados e lidos (melhorando com perfil calibrado da loteadora) em **10 a 45 segundos** na fila assíncrona.
3. **Camada de IA opcional já existente:** **mantida isolada e desligada por padrão** (checkbox desmarcado por padrão; nenhuma chamada à IA no fluxo padrão; 100% do fluxo funciona sem IA).
4. **Plantas de teste:** usaremos localmente (fora do Git) o conjunto real do **Villa Natura Reserve** (KML, JPEG, Excel, PDF) + os PDFs locais de controle (`Projeto_93149291_Projeto (1).pdf` e `[Terras Verdes] - Book (5).pdf`) + a suíte sintética de casos difíceis. Se quiser enviar mais plantas reais de outras loteadoras depois, basta colocá-las em `Downloads` que incorporamos ao benchmark.
5. **Unidades ausentes e Supabase:** lotes sem unidade no cadastro só podem ser criados em **`rascunho`** após confirmação na revisão; todas as migrações SQL continuam versionadas e testadas apenas localmente (nunca aplicadas em produção sem sua autorização).

---

## 7. Plano das Próximas Fases

- **Fase 2:** Verificação automática de qualidade no envio (imagem + PDF com nota e dicas), PDF vetorial aprimorado (caminhos, camadas, multipágina, quadro de áreas), migração SQL (`map_quality_reports`, `map_recognition_jobs`, `map_calibration_profiles`), vínculo/valores do cadastro e integração com a tela de revisão (com IA desligada por padrão).
- **Fase 3:** Microserviço isolado de visão computacional clássica + OCR local (`services/map-vision-worker/` com OpenCV + `pypdfium2` + `pdfplumber` + `RapidOCR`/`Tesseract` + `Dockerfile` + fila assíncrona), correção de perspectiva/sombras, OCR multi-ângulo, quadras, escala e confiança por lote.
- **Fase 4:** Perfis de calibração por loteadora, parâmetros avançados com botão *"Reprocessar"*, reprocessamento de trecho selecionado, benchmark completo no conjunto de testes, desempenho em milhares de lotes e documentação completa no `README.md`.
