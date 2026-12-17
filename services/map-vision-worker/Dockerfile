# CalcuLar — Microserviço Isolado de Visão Computacional Clássica + OCR Local (100% Sem IA)
# Base: Python 3.11-slim · Licença das dependências: Apache-2.0 / MIT / BSD-3-Clause (ZERO AGPL)
# Segurança: usuário não-root, sem chamadas externas, compatível com --network=none e Google Cloud Run

FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    OMP_NUM_THREADS=2 \
    MALLOC_ARENA_MAX=2

# Dependências mínimas de sistema para OpenCV headless + Tesseract 5 (pt-BR)
RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libgl1 \
    tesseract-ocr \
    tesseract-ocr-por \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py .

# Usuário sem privilégios
RUN useradd --create-home --shell /usr/sbin/nologin worker && chown -R worker:worker /app
USER worker

EXPOSE 8080

# Timeout controlado e concorrência conservadora para respeitar limite de 2 GiB RAM
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080", "--workers", "1", "--timeout-keep-alive", "30"]
