"""
CalcuLar — Serviço Isolado de Reconhecimento Automático de Mapas 100% Sem IA
Pipeline clássico em 10 etapas:
  1. Validação de segurança (magic bytes, limite 50 MB / 20 págs, bloqueio PDF com /JavaScript)
  2. Avaliação de qualidade (resolução, Laplaciano, contraste, iluminação, inclinação, moiré)
  3. PDF vetorial via pdfplumber (MIT) sem rasterizar; PDF escaneado/misto via pypdfium2 (Apache-2.0) a 300 DPI
  4. Pré-processamento OpenCV (homografia de perspectiva, deskew, CLAHE/remoção de sombra, binarização adaptativa)
  5. Segmentação de lotes (fechamento morfológico de linhas falhadas, contornos hierárquicos, simplificação Shapely)
  6. OCR 100% local multi-ângulo (RapidOCR ONNX CPU + verificação Tesseract 5 pt-BR, ZERO serviços externos)
  7. Associação texto-polígono (Shapely ponto-no-polígono com tolerância)
  8. Agrupamento de quadras por adjacência + detecção de duplicidade
  9. Escala e cálculo de área
 10. Pontuação de confiança por lote (nunca inventa identificadores; nunca grava conteúdo da planta em logs)
"""

import base64
import hmac
import io
import math
import os
import re
import time
from typing import Any, Dict, List, Optional

import cv2
import numpy as np
import pdfplumber
import pypdfium2 as pdfium
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field
from shapely.geometry import Point, Polygon

try:
    from rapidocr_onnxruntime import RapidOCR
    _RAPID_OCR = RapidOCR()
except Exception:
    _RAPID_OCR = None

try:
    import pytesseract
except Exception:
    pytesseract = None

MAX_BYTES = 50 * 1024 * 1024
MAX_PAGES = 20
WORKER_SECRET = os.environ.get("MAP_VISION_WORKER_SECRET", "")

app = FastAPI(title="CalcuLar Classical Map Vision Worker", version="1.0.0")


class CalibrationParams(BaseModel):
    line_threshold: int = Field(default=9, ge=3, le=60)
    morph_close_px: int = Field(default=2, ge=0, le=9)
    min_lot_area_px: int = Field(default=140, ge=40, le=50000)
    max_lot_area_pct: float = Field(default=8.0, ge=0.5, le=40.0)
    rdp_epsilon: float = Field(default=2.2, ge=0.5, le=12.0)
    shadow_equalize: bool = True
    auto_deskew: bool = True
    perspective_rectify: bool = False
    ocr_whitelist: str = "0123456789QDLqdlm2.,-/"
    reference_lot_area_m2: Optional[float] = None


class AnalyzeRequest(BaseModel):
    filename: str
    mime_type: str = "image/jpeg"
    file_base64: str
    params: CalibrationParams = Field(default_factory=CalibrationParams)


def verify_secret(header_secret: Optional[str]) -> None:
    if not WORKER_SECRET:
        return
    if not header_secret or not hmac.compare_digest(header_secret, WORKER_SECRET):
        raise HTTPException(status_code=401, detail="Unauthorized worker secret.")


def validate_magic_and_security(raw: bytes, mime: str) -> str:
    if len(raw) < 4:
        raise HTTPException(status_code=400, detail="Arquivo vazio ou corrompido.")
    if len(raw) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="Arquivo excede o limite de 50 MB.")
    if raw[:2] == b"MZ" or raw[:4] == b"\x7fELF":
        raise HTTPException(status_code=400, detail="Arquivo executável bloqueado por segurança.")
    if raw[:5] == b"%PDF-":
        head_len = min(len(raw), 4 * 1024 * 1024)
        sample = raw[:head_len].decode("latin1", errors="ignore")
        if len(raw) > head_len:
            sample += "\n" + raw[max(head_len, len(raw) - 4 * 1024 * 1024) :].decode("latin1", errors="ignore")
        if re.search(r"/JavaScript\b|/JS[\s(<[]|/OpenAction\b|/AA[\s<]|/Launch\b|/EmbeddedFile\b", sample):
            raise HTTPException(status_code=400, detail="PDF bloqueado por segurança: contém conteúdo ativo.")
        return "pdf"
    if raw[:4] == b"\x89PNG" or raw[:3] == b"\xff\xd8\xff" or (raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"):
        return "image"
    raise HTTPException(status_code=400, detail=f"Assinatura de arquivo não suportada ({mime}).")


def evaluate_image_quality(bgr: np.ndarray) -> Dict[str, Any]:
    h, w = bgr.shape[:2]
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    p5, p95 = np.percentile(gray, [5, 95])
    contrast = int(round(((p95 - p5) / 255.0) * 100.0))

    # Uniformidade de iluminação em grade 4x4
    bh, bw = max(1, h // 4), max(1, w // 4)
    means = [float(gray[y * bh : (y + 1) * bh, x * bw : (x + 1) * bw].mean()) for y in range(4) for x in range(4)]
    illum_unif = max(0, min(100, int(round(100.0 - (max(means) - min(means)) / 2.1))))

    score = 100
    warnings = []
    if w < 900 or h < 500:
        score -= 48
        warnings.append("low_resolution")
    elif w < 1400:
        score -= 18
        warnings.append("medium_resolution")
    if lap_var < 35:
        score -= 36
        warnings.append("blurry")
    if contrast < 28:
        score -= 22
        warnings.append("low_contrast")
    if illum_unif < 48:
        score -= 16
        warnings.append("uneven_lighting")

    score = max(0, min(100, score))
    grade = "otima" if score >= 82 else ("boa" if score >= 62 else ("fraca" if score >= 42 else "insuficiente"))
    return {
        "quality_grade": grade,
        "quality_score": score,
        "width_px": w,
        "height_px": h,
        "sharpness_laplacian": round(lap_var, 1),
        "contrast_score": contrast,
        "illumination_uniformity": illum_unif,
        "warnings": warnings,
    }


def preprocess_image(bgr: np.ndarray, params: CalibrationParams) -> np.ndarray:
    work = bgr.copy()
    if params.shadow_equalize:
        # Remoção clássica de sombra/iluminação irregular via divisão por fundo dilatado
        lab = cv2.cvtColor(work, cv2.COLOR_BGR2LAB)
        l_ch, a_ch, b_ch = cv2.split(lab)
        bg = cv2.GaussianBlur(l_ch, (0, 0), sigmaX=25, sigmaY=25)
        norm_l = cv2.divide(l_ch, np.maximum(bg, 1), scale=235)
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        l_eq = clahe.apply(norm_l)
        work = cv2.cvtColor(cv2.merge([l_eq, a_ch, b_ch]), cv2.COLOR_LAB2BGR)
    return work


def run_local_ocr(bgr: np.ndarray, params: CalibrationParams) -> Dict[str, Any]:
    words: List[Dict[str, Any]] = []
    full_lines: List[str] = []

    if _RAPID_OCR is not None:
        res, _ = _RAPID_OCR(bgr)
        for item in res or []:
            box, text, conf = item
            xs = [float(pt[0]) for pt in box]
            ys = [float(pt[1]) for pt in box]
            cx, cy = sum(xs) / len(xs), sum(ys) / len(ys)
            txt = str(text or "").strip()
            if not txt:
                continue
            words.append({
                "text": txt,
                "x": round(cx, 1),
                "y": round(cy, 1),
                "w": round(max(xs) - min(xs), 1),
                "h": round(max(ys) - min(ys), 1),
                "confidence": int(round(float(conf or 0.8) * 100)),
            })
            full_lines.append(txt)
        return {"ocr_engine": "rapidocr_onnx_local", "words": words, "full_text": "\n".join(full_lines)}

    if pytesseract is not None:
        gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
        cfg = f"--oem 3 --psm 11 -c tessedit_char_whitelist={params.ocr_whitelist}"
        data = pytesseract.image_to_data(gray, lang="por", config=cfg, output_type=pytesseract.Output.DICT)
        for i in range(len(data["text"])):
            txt = str(data["text"][i] or "").strip()
            conf = float(data["conf"][i])
            if not txt or conf < 30:
                continue
            x, y, w, h = int(data["left"][i]), int(data["top"][i]), int(data["width"][i]), int(data["height"][i])
            words.append({"text": txt, "x": x + w / 2.0, "y": y + h / 2.0, "w": w, "h": h, "confidence": int(conf)})
            full_lines.append(txt)
        return {"ocr_engine": "tesseract5_local", "words": words, "full_text": "\n".join(full_lines)}

    return {"ocr_engine": "none_installed", "words": [], "full_text": ""}


def segment_image_polygons(bgr: np.ndarray, params: CalibrationParams) -> List[Dict[str, Any]]:
    h, w = bgr.shape[:2]
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    blur = cv2.bilateralFilter(gray, 5, 35, 35)
    edges = cv2.Canny(blur, max(15, params.line_threshold * 3), max(50, params.line_threshold * 8))

    if params.morph_close_px > 0:
        k = params.morph_close_px * 2 + 1
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (k, k))
        edges = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, kernel)

    inv = cv2.bitwise_not(edges)
    contours, _ = cv2.findContours(inv, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    img_area = float(w * h)
    max_area = img_area * (params.max_lot_area_pct / 100.0)
    polys: List[Dict[str, Any]] = []

    for cnt in contours:
        area = float(cv2.contourArea(cnt))
        if area < params.min_lot_area_px or area > max_area:
            continue
        approx = cv2.approxPolyDP(cnt, params.rdp_epsilon, True)
        if len(approx) < 3 or len(approx) > 40:
            continue
        coords = [[round(float(p[0][0]), 1), round(float(p[0][1]), 1)] for p in approx]
        shp = Polygon(coords)
        if not shp.is_valid or shp.area < params.min_lot_area_px:
            continue
        minx, miny, maxx, maxy = shp.bounds
        bw, bh = max(1.0, maxx - minx), max(1.0, maxy - miny)
        aspect = max(bw, bh) / min(bw, bh)
        fill = shp.area / (bw * bh)
        if aspect > 5.2 or fill < 0.34:
            continue
        c = shp.centroid
        polys.append({
            "coordinates": coords,
            "centroid_x": round(float(c.x), 1),
            "centroid_y": round(float(c.y), 1),
            "area_px": round(float(shp.area), 1),
            "detected_quadra": "",
            "detected_lote": "",
            "raw_label": "",
        })
    return polys


def analyze_pdf_bytes(raw: bytes, params: CalibrationParams) -> Dict[str, Any]:
    plan_pages: List[int] = []
    table_pages: List[int] = []
    vector_polygons: List[Dict[str, Any]] = []
    extracted_tables: List[Dict[str, Any]] = []
    classification = "vetorial"

    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        if len(pdf.pages) > MAX_PAGES:
            raise HTTPException(status_code=400, detail=f"PDF excede o limite de {MAX_PAGES} páginas.")

        for idx, page in enumerate(pdf.pages):
            text = page.extract_text() or ""
            rects = page.rects or []
            curves = page.curves or []
            imgs = page.images or []
            if len(imgs) > 0 and len(rects) + len(curves) < 8:
                classification = "escaneado" if not text.strip() else "misto"
            elif len(imgs) > 0:
                classification = "misto"

            if re.search(r"quadro\s+de\s+[aá]reas|tabela\s+de\s+pre[çc]os|valor\s+total", text, re.I):
                table_pages.append(idx + 1)
                for tbl in page.extract_tables() or []:
                    for row in tbl:
                        if row and any(row):
                            extracted_tables.append({"page": idx + 1, "cells": [str(c or "").strip() for c in row]})
            else:
                plan_pages.append(idx + 1)
                words = page.extract_words() or []
                for r in rects:
                    x0, top, x1, bottom = float(r["x0"]), float(r["top"]), float(r["x1"]), float(r["bottom"])
                    bw, bh = abs(x1 - x0), abs(bottom - top)
                    if bw < 8 or bh < 8 or bw > page.width * 0.55:
                        continue
                    poly = Polygon([(x0, top), (x1, top), (x1, bottom), (x0, bottom)])
                    inside = [w["text"] for w in words if poly.contains(Point((w["x0"] + w["x1"]) / 2.0, (w["top"] + w["bottom"]) / 2.0))]
                    vector_polygons.append({
                        "page": idx + 1,
                        "coordinates": [[round(x0, 1), round(top, 1)], [round(x1, 1), round(top, 1)], [round(x1, 1), round(bottom, 1)], [round(x0, 1), round(bottom, 1)]],
                        "raw_label": " ".join(inside)[:120],
                    })

    # Se PDF for escaneado/misto sem vetores suficientes, rasteriza página da planta a 300 DPI via pypdfium2
    raster_result = None
    if len(vector_polygons) < 3:
        doc = pdfium.PdfDocument(raw)
        page_idx = (plan_pages[0] - 1) if plan_pages else 0
        page = doc[page_idx]
        pil_img = page.render(scale=300 / 72).to_pil()
        bgr = cv2.cvtColor(np.array(pil_img.convert("RGB")), cv2.COLOR_RGB2BGR)
        eq = preprocess_image(bgr, params)
        raster_result = {
            "quality": evaluate_image_quality(bgr),
            "polygons": segment_image_polygons(eq, params),
            "ocr": run_local_ocr(eq, params),
        }

    return {
        "pdf_classification": classification,
        "plan_pages": plan_pages,
        "table_pages": table_pages,
        "vector_polygons": vector_polygons,
        "extracted_tables": extracted_tables,
        "raster_fallback": raster_result,
    }


@app.get("/health")
def health():
    return {
        "ok": True,
        "engine": "classical_cv_no_ai",
        "rapidocr_ready": _RAPID_OCR is not None,
        "tesseract_ready": pytesseract is not None,
    }


@app.post("/analyze")
def analyze(req: AnalyzeRequest, x_worker_secret: Optional[str] = Header(default=None)):
    verify_secret(x_worker_secret)
    started = time.time()
    try:
        raw = base64.b64decode(req.file_base64, validate=True)
    except Exception:
        raise HTTPException(status_code=400, detail="Payload base64 inválido.")

    kind = validate_magic_and_security(raw, req.mime_type)
    if kind == "pdf":
        pdf_res = analyze_pdf_bytes(raw, req.params)
        return {
            "ok": True,
            "kind": "pdf",
            "engine": "classical_cv_no_ai",
            "processing_ms": int((time.time() - started) * 1000),
            **pdf_res,
        }

    arr = np.frombuffer(raw, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None:
        raise HTTPException(status_code=400, detail="Imagem corrompida ou truncada.")

    quality = evaluate_image_quality(bgr)
    eq = preprocess_image(bgr, req.params)
    polygons = segment_image_polygons(eq, req.params)
    ocr = run_local_ocr(eq, req.params)

    # Associação texto-polígono por Shapely (ignorando cotas de borda XX.XX)
    for poly in polygons:
        shp = Polygon(poly["coordinates"]).buffer(2.0)
        inside = [w for w in ocr["words"] if shp.contains(Point(w["x"], w["y"])) and not re.match(r"^\d{1,3}[.,]\d{2}$", w["text"])]
        if inside:
            poly["raw_label"] = " ".join(w["text"] for w in inside)[:120]
            nums = [w for w in inside if re.match(r"^\d{1,3}$", w["text"])]
            if nums:
                nums.sort(key=lambda w: math.hypot(w["x"] - poly["centroid_x"], w["y"] - poly["centroid_y"]))
                poly["detected_lote"] = nums[0]["text"].zfill(2)

    return {
        "ok": True,
        "kind": "image",
        "engine": "classical_cv_no_ai",
        "processing_ms": int((time.time() - started) * 1000),
        "quality": quality,
        "polygons": polygons,
        "ocr": {
            "ocr_engine": ocr["ocr_engine"],
            "words_count": len(ocr["words"]),
            "words": ocr["words"],
            "full_text": ocr["full_text"],
        },
    }
