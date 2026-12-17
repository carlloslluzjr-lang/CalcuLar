# CalcuLar — Serviço Isolado de Visão Computacional Clássica e OCR Local (Sem IA)

Serviço HTTP em Python/FastAPI para reconhecimento de plantas de empreendimentos **100% sem IA generativa e 100% sem envio de arquivos a serviços externos**.

## Bibliotecas e Licenças (Todas Comerciais Permissivas)
- `opencv-python-headless==5.1.0.95` (**Apache-2.0**)
- `shapely==2.1.0` (**BSD-3-Clause**)
- `pdfplumber==0.11.10` (**MIT**) — extração vetorial de caminhos, texto posicionado e quadros de áreas
- `pypdfium2==5.15.2` (**Apache-2.0 / BSD-3-Clause**) — rasterização 300+ DPI de PDFs escaneados/mistos
- `rapidocr-onnxruntime==1.4.4` (**Apache-2.0**) — OCR local multi-ângulo em CPU (ONNX Runtime)
- `tesseract-ocr` + `pytesseract==0.3.13` (**Apache-2.0**) — OCR secundário leve com suporte a português (`por`)
- `PyMuPDF` foi **excluído** deliberadamente por ser GNU AGPL-3.0.

## Como rodar localmente (Docker isolado sem acesso à rede externa)

```bash
docker build -t calcular-map-vision-worker .
docker run --rm -p 127.0.0.1:8080:8080 \
  --network=none \
  --memory=2g --cpus=2 \
  -e MAP_VISION_WORKER_SECRET="troque-por-segredo-forte" \
  calcular-map-vision-worker
```

Ou via Python (venv local):

```bash
python -m venv .venv
.venv/Scripts/activate
pip install -r requirements.txt
set MAP_VISION_WORKER_SECRET=troque-por-segredo-forte
uvicorn main:app --host 127.0.0.1 --port 8080
```

## Deploy recomendado em produção: Google Cloud Run (escala a zero)

```bash
gcloud run deploy calcular-map-vision-worker \
  --source . \
  --region southamerica-east1 \
  --cpu 2 --memory 2Gi \
  --timeout 60 --concurrency 2 \
  --min-instances 0 --max-instances 5 \
  --no-allow-unauthenticated \
  --set-secrets MAP_VISION_WORKER_SECRET=MAP_VISION_WORKER_SECRET:latest
```

- **Custo estimado:** com escala a zero (`--min-instances 0`), a camada gratuita do Google Cloud Run (180.000 vCPU-s e 360.000 GiB-s/mês) cobre ~3.000 a 6.000 plantas/mês a **US$ 0,00**; uso excedente custa ~**US$ 0,0015 por planta** (~US$ 0 a US$ 15/mês na maioria das operações).
- Configure no Supabase (Secrets das Edge Functions): `MAP_VISION_WORKER_URL` e `MAP_VISION_WORKER_SECRET`.
