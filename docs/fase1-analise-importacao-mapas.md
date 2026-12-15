# Fase 1 — Análise das Plantas Reais, Recomendação Técnica por Formato e Gabarito

Data da consulta técnica e análise: **15/12/2026**  
Escopo: Análise das plantas reais do **Villa Natura Reserve**, definição de arquitetura e bibliotecas verificadas (licença comercial, versão fixada, custos e limitações) e gabarito de testes antes de qualquer implementação.

---

## 1. Análise das Plantas Reais Fornecidas (Villa Natura Reserve)

### 1.1 `PROJETO_URBANISTICO_R01 (2).kml` (1,27 MB)
- **Origem detectada:** exportação direta do **AutoCAD / AutoCAD Civil 3D (`EXPORTKML`)**.
- **Descoberta crítica:**
  - Possui apenas **4 tags `<Polygon>`** (blocos/cotas de CAD), enquanto os contornos dos lotes foram exportados como **81 `Placemark` do tipo `Polyline`**, cada um contendo um `<MultiGeometry>` com **5.578 `<LineString>` de 2 pontos** (arestas soltas).
  - As pastas `Text [xxxx]` foram exportadas **vazias** pelo AutoCAD (sem texto de quadra/lote no KML).
- **Validação prática no protótipo de análise:**
  - Costurando os `<LineString>` de cada `Polyline` em anéis fechados, recuperamos **66 polígonos georreferenciados fechados**:
    - **Exatamente 54 polígonos de lotes (54/54 = 100%)**, com áreas geodésicas entre **1.005,7 m² e 1.209,8 m²** (total de **55.288 m²** — diferença de apenas ~0,57% em relação à área plana UTM impressa de 1.000 m²);
    - **12 polígonos de áreas não vendáveis** (rotatórias/canteiros <= 410 m² e áreas comuns/lazer/lago/APP/gleba >= 1.703 m²), perfeitamente separáveis por área/compacidade.
- **Implicação arquitetural:** o parser KML/KMZ da Fase 2 precisa suportar tanto `<Polygon>` (QGIS/Google Earth) quanto **costura de `<MultiGeometry><LineString>`** (AutoCAD Civil 3D) + agrupamento espacial automático em quadras + cruzamento de áreas com a planilha Excel/CSV!

### 1.2 `Masterplan FINAL (1).jpeg` (1600×891 px, 528 KB)
- **Estrutura visual real identificada:**
  - **6 quadras** marcadas por **círculos laranja numerados (`01` a `06`)**;
  - **54 lotes reais**: Q01 (15), Q02 (12), Q03 (8), Q04 (8), Q05 (6), Q06 (5);
  - Cada lote traz **número em negrito** + **área total (`m²`)** e, nas quadras Q03 e Q06, também **área útil (`Á. Útil`)**; **não traz valores impressos** (confirmando que os valores vêm da planilha Excel/CSV + tabelas/regras do CalcuLar).
- **Desafios reais presentes nesta imagem:**
  1. Planta inclinada em **~20°** sobre imagem aérea/vegetação;
  2. Cotas lineares nas bordas (`20.00`, `50.00`, `49.91`) que confundem OCR simples;
  3. Textos rotacionados ~70°–90° em lotes estreitos (Q03 e Q06);
  4. Lotes de esquina/curvos irregulares (Q01 L01/L02/L14/L15, Q04 L06/L07);
  5. Áreas comuns (`ÁREA INSTITUCIONAL`, `ÁREA DE PRESERVAÇÃO`, `LAGO`, `ÁREA LAZER`, `TRILHA`, ruas) e **vizinhança ilustrativa à direita** que precisam ser classificadas como não vendáveis e descartadas.

---

## 2. Recomendação Técnica por Formato (Bibliotecas, Licenças, Versões e Custos)

| Formato | Estratégia de Leitura | Biblioteca / API Oficial (Versão Fixada) | Licença | Custo | Precisão Esperada | Limitações Reais |
|---|---|---|---|---|---|---|
| **SVG** | Leitura direta de `<polygon>`, `<rect>`, `<path>` + `<text>` posicionado (associação ponto-no-polígono) | Parser DOM nativo + motor vetorial CalcuLar | Nativo (zero dep.) | **\$0** | **95%–100%** | Depende de lotes serem formas fechadas (não apenas linhas soltas sem fechamento) |
| **GeoJSON** | Leitura direta de `Polygon`/`MultiPolygon` + `properties` (`quadra`, `lote`, `area`) | Parser nativo + validação WGS84/SRID | Nativo | **\$0** | **98%–100%** | Se vier sem atributo `quadra`/`lote`, depende de agrupamento espacial + revisão |
| **KML / KMZ** | Leitura de `<Polygon>` **+ costura de `<MultiGeometry><LineString>` (AutoCAD)** + filtro de áreas comuns + descompactação ZIP (`DecompressionStream`) | Parser nativo CalcuLar (estendido na Fase 2) | Nativo | **\$0** | **95%–100% (geometria)**; rótulos dependem de atributos ou planilha/imagem | Exportação AutoCAD costuma omitir texto (`Text` vazio), exigindo vinculação espacial ou apoio da imagem/planilha |
| **Shapefile (`.shp`/`.zip`)** | Conversão direta de `.zip` (`.shp`+`.dbf`+`.shx`+`.prj`) para GeoJSON WGS84 | **`shpjs@6.2.0`** (confirmado no npm/cdnjs em 15/12/2026) | **MIT** (comercial OK) | **\$0** | **95%–100%** | Exige `.zip` com `.shp` + `.dbf` + `.prj` para projeção correta |
| **DXF (CAD)** | Leitura de `LWPOLYLINE`/`POLYLINE` fechadas + camadas + `TEXT`/`MTEXT` por ponto-no-polígono | **`dxf-parser@1.1.2`** (confirmado no npm em 15/12/2026) + fallback nativo | **MIT** (comercial OK) | **\$0** | **90%–98%** | Lotes desenhados com `LINE` soltas exigem fechamento de grafo planar; filtros de camada reduzem ruído de cotas |
| **DWG (CAD binário)** | **Não improvisar:** biblioteca open-source `LibreDWG` é **GPL-3.0** (incompatível com SaaS proprietário). Orientar exportação para **DXF** ou **PDF vetorial** no AutoCAD/LibreCAD/QGIS. | Pendência opcional: **Autodesk Platform Services (APS) Model Derivative API** | Comercial proprietária | **0,2 Flex Tokens / conversão** (Free tier limitado) | Alta após conversão | Requer conta/contrato APS e chave de servidor — mantido como pendência documentada |
| **PDF Vetorial** | Extração de caminhos vetoriais (`getOperatorList` / `OPS.constructPath`) + texto posicionado (`getTextContent` com matriz `transform`) + tabelas de áreas/preços; rejeita PDFs com `/JavaScript`, `/OpenAction`, `/AA` | **`pdfjs-dist@4.10.38`** (Mozilla PDF.js, confirmado em 15/12/2026) | **Apache-2.0** (comercial OK) | **\$0** | **85%–95%** | Se o PDF for apenas uma imagem embutida (escaneado), cai automaticamente no fluxo de Imagem/API |
| **Imagem (JPG, PNG, WEBP) e PDF Escaneado** | **Pipeline híbrido via servidor (Edge Function `map-import-analyzer`):** (1) sanitização/validação magic-bytes e limites; (2) envio seguro server-side para **API de Visão/IA multimodal** para detectar quadras (círculos/rótulos), lotes (número, polígono aproximado/centróide, área) e filtrar áreas comuns/vizinhança; (3) **opcional/complementar:** OCR posicional preciso (**Google Cloud Vision API**) para textos pequenos/rotacionados e segmentação de contorno para refinar polígonos; (4) cruzamento com planilha Excel/CSV + cadastro | **Primário:** **Gemini API (Visão Multimodal)** via Edge Function (ex.: `gemini-3.8-flash` ou `gemini-3.5-flash-lite`)<br>**Complementar OCR:** **Google Cloud Vision API** (`DOCUMENT_TEXT_DETECTION`) | Termos comerciais Google AI / Cloud (Pago = dados NÃO usados para treino) | **Gemini API (tier pago):** \$0,30 a \$1,50 por 1M tokens de entrada (~**\$0,002 a \$0,02 por planta**)<br>**Cloud Vision OCR:** **1.000 págs/mês grátis**, depois **\$1,50 / 1.000 págs** | **70%–90%** em masterplans limpos como Villa Natura; **40%–70%** em fotos/escaneados de baixa resolução | **Nunca 100% automático em imagem raster:** lotes curvos, cotas nas bordas e textos rotacionados exigem revisão humana obrigatória na tela de revisão. Quando houver KML/DXF disponível, combinar KML (geometria exata) + Imagem/Planilha entrega resultado muito superior. |
| **Planilha de Valores (`.xlsx`, `.xls`, `.csv`)** | Leitura das colunas Quadra, Lote, Área, Valor Total, Valor/m², Situação | **`xlsx.full.min.js`** (já existente no projeto) | Apache-2.0 (SheetJS CE) | **\$0** | **99%–100%** | Exige mapeamento de colunas (automático + ajustável na importação) |

---

## 3. Segurança do Pipeline via API (Obrigatória)

- **Chaves exclusivamente no servidor:** `GEMINI_API_KEY` (e opcionalmente `GOOGLE_VISION_API_KEY`) ficam apenas nos **Secrets das Supabase Edge Functions**, nunca no navegador, código, repositório ou logs.
- **Privacidade dos dados:** usar obrigatoriamente **tier pago da API** (onde o provedor não usa dados de clientes para treinamento) e enviar apenas a imagem da planta (sem nomes/CPFs de clientes ou dados financeiros sensíveis).
- **Validação de arquivos não confiáveis:**
  - Verificação de *magic bytes* reais (não apenas extensão);
  - Limite de tamanho (**50 MB**), limite de páginas em PDF (**máx. 10 páginas**) e resolução máxima (**8.000 × 8.000 px**);
  - Bloqueio de PDFs com conteúdo ativo (`/JavaScript`, `/JS`, `/OpenAction`, `/AA`, `/Launch`, `/EmbeddedFile`);
  - Rate limit por empresa/usuário, timeout, fila assíncrona com status (`enfileirada` → `analisando` → `aguardando_revisao` → `publicada` / `descartada` / `falhou`) e política de retenção/limpeza para importações descartadas.

---

## 4. Premissas Registradas para Confirmação antes da Fase 2

Como suas respostas da Etapa 0 deixaram 2 pontos em aberto sobre a API de visão, registro estas premissas para sua validação antes de iniciar a Fase 2:

1. **Provedor da API de Visão/IA para imagens e PDFs escaneados:** usar **Gemini API (tier pago)** via Supabase Edge Function (`map-import-analyzer`), com suporte opcional a **Google Cloud Vision API** como OCR complementar — custo estimado inferior a **R\$ 0,15 por planta importada** (com teto configurável por empresa, sugestão inicial de **\$20/mês (~R\$ 110/mês)** com bloqueio/alerta antes de estourar).
2. **Modo de funcionamento em ambiente local (sem chave de API configurada ainda):** no ambiente de teste local (`localhost`), a Edge Function terá suporte a chave real configurada em variável de ambiente **e** um modo de simulação/fallback estruturado com aviso explícito (*"API de visão não configurada neste ambiente local"*) para testar todo o fluxo sem quebrar nem expor chaves.
3. **Combinação KML/DXF + Planilha Excel/CSV (caso real do Villa Natura Reserve):** na Fase 2, além de importar cada formato isolado, permitir importar **KML/DXF + Planilha Excel/CSV (e imagem opcional de referência)** juntos, usando as áreas geodésicas exatas do KML para cruzar com a planilha e acelerar a vinculação dos 54 lotes!
4. **Criação de unidades faltantes:** conforme você confirmou, lotes detectados sem unidade correspondente poderão ser criados **somente em estado de rascunho** após sua confirmação explícita na tela de revisão (nunca ficam disponíveis automaticamente no espelho público, e unidades já cadastradas nunca têm área, preço ou status alterados sem confirmação).

---

## 5. Conjunto de Testes e Gabarito Criados na Fase 1

- [villa_natura_gabarito.json](file:///C:/Users/carlo/Downloads/CalcuLar-main%20(1)/CalcuLar-main/tests/map-import-benchmark/villa_natura_gabarito.json): gabarito manual conferido dos **54 lotes em 6 quadras** e **12 áreas comuns/não vendáveis** do *Villa Natura Reserve* (KML + JPEG).
- [synthetic_fixtures_spec.json](file:///C:/Users/carlo/Downloads/CalcuLar-main%20(1)/CalcuLar-main/tests/map-import-benchmark/synthetic_fixtures_spec.json): matriz de 9 casos de teste cobrindo todos os formatos (KML AutoCAD, JPEG satelital, SVG, GeoJSON, DXF, PDF vetorial, Shapefile, segurança contra PDF malicioso/corrompido e prioridade de fontes de valor).
