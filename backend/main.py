"""
FastAPI backend for Vocal Coach AI (声乐演唱 AI 诊断教练).
Handles chunked upload size validation, temp file cleanup, IP/daily rate limiting,
unified structured inference, and Server-Sent Events (SSE) streaming.
"""

import asyncio
from collections import defaultdict, deque
import datetime
import json
import os
import ssl
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Iterator, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from google.genai.errors import APIError
from pydantic import BaseModel

# Load environment variables from backend/.env if present
BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

try:
    from .model import (
        ConfigurationError,
        ModelServiceError,
        check_model_status,
        get_provider_max_upload_bytes,
        run_comprehensive_critique,
        run_detailed_critique,
        run_unified_critique,
        stream_unified_critique,
    )
except ImportError:
    from model import (
        ConfigurationError,
        ModelServiceError,
        check_model_status,
        get_provider_max_upload_bytes,
        run_comprehensive_critique,
        run_detailed_critique,
        run_unified_critique,
        stream_unified_critique,
    )

# Create upload & feedback log directories inside backend/
UPLOAD_DIR = BASE_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)
FEEDBACK_LOG_PATH = BASE_DIR / "logs" / "feedback.jsonl"
_feedback_lock = threading.Lock()

VALID_FEEDBACK_TARGETS = {"report", "timestamp"}
VALID_FEEDBACK_RATINGS = {"helpful", "inaccurate"}
VALID_FEEDBACK_REASONS = {
    "",
    "timestamp_off",
    "pitch_wrong",
    "too_generic",
    "score_unfair",
    "other",
}

# Allowed audio formats & default file limits
ALLOWED_EXTENSIONS = {".wav", ".mp3", ".flac", ".m4a", ".ogg"}
MAX_FILE_SIZE = 100 * 1024 * 1024  # 100MB hard ceiling
UPLOAD_CHUNK_BYTES = 1024 * 1024  # 1MB streaming write chunks

app = FastAPI(
    title="Vocal Coach AI API",
    description="基于 Google Gemini 3.8 Flash（主引擎）+ 阿里云百炼 Qwen-Omni（自动降级保护）的声乐演唱 AI 诊断教练后端服务",
    version="2.4.0",
)


def _get_allowed_origins() -> list:
    raw = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000,http://localhost:5173")
    origins = [origin.strip() for origin in raw.split(",") if origin.strip()]
    return origins or ["http://localhost:3000", "http://localhost:5173"]


app.add_middleware(
    CORSMiddleware,
    allow_origins=_get_allowed_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class HealthResponse(BaseModel):
    status: str
    model_status: dict


class FeedbackRequest(BaseModel):
    diagnosis_id: Optional[str] = None
    target_type: str = "report"  # report | timestamp
    target_label: Optional[str] = None
    rating: str  # helpful | inaccurate
    reason: Optional[str] = ""
    note: Optional[str] = ""
    model: Optional[str] = None
    audio_category: Optional[str] = "singing"
    overall_score: Optional[float] = None


class SlidingWindowRateLimiter:
    """In-memory per-IP 1-minute window limiter + optional global daily quota guard."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ip_hits: dict = defaultdict(deque)
        self._day_key: str = ""
        self._day_count: int = 0

    def reset(self) -> None:
        with self._lock:
            self._ip_hits.clear()
            self._day_key = ""
            self._day_count = 0

    def check_and_record(self, client_ip: str) -> None:
        per_min = int(os.getenv("RATE_LIMIT_PER_MINUTE", "10") or 0)
        daily_global = int(os.getenv("RATE_LIMIT_DAILY_GLOBAL", "300") or 0)
        now = time.monotonic()
        today = datetime.date.today().isoformat()

        with self._lock:
            if daily_global > 0:
                if self._day_key != today:
                    self._day_key = today
                    self._day_count = 0
                if self._day_count >= daily_global:
                    raise HTTPException(
                        status_code=429,
                        detail="今日全站 AI 声乐诊断额度已用完，请明天再试。",
                    )

            if per_min > 0:
                window = self._ip_hits[client_ip]
                cutoff = now - 60.0
                while window and window[0] < cutoff:
                    window.popleft()
                if len(window) >= per_min:
                    raise HTTPException(
                        status_code=429,
                        detail=f"请求过于频繁（每分钟最多 {per_min} 次诊断），请稍等片刻后重试。",
                    )
                window.append(now)

            if daily_global > 0:
                self._day_count += 1


rate_limiter = SlidingWindowRateLimiter()


def _extract_client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "").strip()
    if forwarded:
        return forwarded.split(",")[0].strip()
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def cleanup_file(file_path: str) -> None:
    """Remove temporary uploaded audio file after processing."""
    try:
        if file_path and os.path.exists(file_path):
            os.remove(file_path)
    except Exception as exc:
        print(f"Error cleaning up file {file_path}: {exc}")


def _parse_optional_json_dict(raw: Optional[str]) -> Optional[dict]:
    """Safely parse optional client-supplied JSON object string."""
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None
    except ValueError:
        return None


def _format_limit_mb(limit_bytes: int) -> str:
    if limit_bytes < 1024 * 1024:
        return f"{limit_bytes} 字节"
    return f"{limit_bytes // (1024 * 1024)}MB"


async def _save_validated_upload(file: UploadFile) -> tuple:
    """Validate audio extension, stream-check max file size before disk exhaustion, and save temporarily."""
    original_name = file.filename or "audio.wav"
    file_ext = Path(original_name).suffix.lower()
    if file_ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的音频格式，请上传：{', '.join(sorted(ALLOWED_EXTENSIONS))}",
        )

    effective_limit = min(MAX_FILE_SIZE, get_provider_max_upload_bytes())
    file_id = str(uuid.uuid4())
    file_path = UPLOAD_DIR / f"{file_id}{file_ext}"
    total_bytes = 0

    try:
        with open(file_path, "wb") as buffer:
            while True:
                chunk = await file.read(UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > effective_limit:
                    buffer.close()
                    cleanup_file(str(file_path))
                    raise HTTPException(
                        status_code=400,
                        detail=f"音频文件过大，当前模式最大支持 {_format_limit_mb(effective_limit)}，请裁剪片段或压缩后重试。",
                    )
                buffer.write(chunk)
    except HTTPException:
        raise
    except Exception as exc:
        cleanup_file(str(file_path))
        raise HTTPException(status_code=500, detail=f"保存上传文件失败: {exc}")

    if total_bytes == 0:
        cleanup_file(str(file_path))
        raise HTTPException(status_code=400, detail="上传的音频文件为空，请重新选择有效音频。")

    return file_id, file_path, original_name


def _run_critique(
    file_path: str,
    analysis_type: str,
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
    baseline_context: Optional[dict] = None,
) -> dict:
    if analysis_type == "detailed":
        return run_detailed_critique(
            file_path,
            acoustic_summary=acoustic_summary,
            singing_context=singing_context,
        )
    if analysis_type == "comprehensive":
        return run_comprehensive_critique(
            file_path,
            acoustic_summary=acoustic_summary,
            singing_context=singing_context,
        )
    return run_unified_critique(
        file_path,
        acoustic_summary=acoustic_summary,
        singing_context=singing_context,
        baseline_context=baseline_context,
    )


RETRYABLE_ERROR_CODES = {429, 503}
NETWORK_ERRORS = (httpx.TransportError, ConnectionError, ssl.SSLError)


def _is_retryable_error(exc: Exception) -> bool:
    if isinstance(exc, APIError):
        return getattr(exc, "code", None) in RETRYABLE_ERROR_CODES
    return isinstance(exc, NETWORK_ERRORS)


def _run_critique_with_retry(
    file_path: str,
    analysis_type: str,
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
    baseline_context: Optional[dict] = None,
    max_retries: int = 2,
) -> dict:
    """Retry on transient capacity errors (429/503) or dropped connections."""
    attempt = 0
    while True:
        try:
            return _run_critique(
                file_path,
                analysis_type,
                acoustic_summary=acoustic_summary,
                singing_context=singing_context,
                baseline_context=baseline_context,
            )
        except Exception as exc:
            if not _is_retryable_error(exc) or attempt >= max_retries:
                raise
            attempt += 1
            print(f"Transient upstream error ({type(exc).__name__}), retry {attempt}/{max_retries} ...")
            time.sleep(2.0 * attempt)


def _format_sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


@app.get("/health", response_model=HealthResponse)
async def health_check():
    """Check API, model configuration status, and active upload limits."""
    model_status = check_model_status()
    return {
        "status": "healthy" if model_status.get("configured") else "degraded",
        "model_status": model_status,
    }


@app.post("/analyze-sync")
async def analyze_sync(
    request: Request,
    file: UploadFile = File(...),
    analysis_type: str = "unified",
    acoustic_summary: Optional[str] = Form(default=None),
    singing_context: Optional[str] = Form(default=None),
    baseline_context: Optional[str] = Form(default=None),
):
    """
    Synchronous endpoint returning unified (default), comprehensive, or detailed critique.
    """
    rate_limiter.check_and_record(_extract_client_ip(request))
    file_id, file_path, original_name = await _save_validated_upload(file)
    parsed_acoustic = _parse_optional_json_dict(acoustic_summary)
    parsed_singing_ctx = _parse_optional_json_dict(singing_context)
    parsed_baseline = _parse_optional_json_dict(baseline_context)

    try:
        result = await asyncio.to_thread(
            _run_critique_with_retry,
            str(file_path),
            analysis_type,
            parsed_acoustic,
            parsed_singing_ctx,
            parsed_baseline,
        )
        result["audio_file"] = original_name
        return {
            "id": file_id,
            "status": "completed",
            **result,
        }
    except ConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except ModelServiceError as exc:
        raise HTTPException(
            status_code=503,
            detail=str(exc) or "AI 模型服务暂时不可用，请稍后重试。",
        )
    except APIError as exc:
        if getattr(exc, "code", None) == 429:
            raise HTTPException(
                status_code=429,
                detail="AI 服务当前请求过于频繁，请稍等片刻后重试。",
            )
        raise HTTPException(
            status_code=503,
            detail="AI 模型服务当前繁忙，请稍后重试（通常 1 分钟内可恢复）。",
        )
    except httpx.HTTPError:
        raise HTTPException(
            status_code=503,
            detail="与 AI 服务的连接意外中断，请重新点击诊断重试。",
        )
    except Exception:
        print("=" * 50)
        print("ERROR in analyze_sync:")
        traceback.print_exc()
        print("=" * 50)
        raise HTTPException(status_code=500, detail="声乐分析失败，请稍后重试。")
    finally:
        cleanup_file(str(file_path))


@app.post("/analyze-stream")
async def analyze_stream(
    request: Request,
    file: UploadFile = File(...),
    acoustic_summary: Optional[str] = Form(default=None),
    singing_context: Optional[str] = Form(default=None),
    baseline_context: Optional[str] = Form(default=None),
):
    """
    Streaming SSE endpoint for unified vocal critique.
    Emits stage/progress/partial events while the model generates, then emits the validated JSON result.
    """
    rate_limiter.check_and_record(_extract_client_ip(request))
    file_id, file_path, original_name = await _save_validated_upload(file)
    parsed_acoustic = _parse_optional_json_dict(acoustic_summary)
    parsed_singing_ctx = _parse_optional_json_dict(singing_context)
    parsed_baseline = _parse_optional_json_dict(baseline_context)

    def event_generator() -> Iterator[str]:
        try:
            yield _format_sse(
                "stage",
                {
                    "stage": "uploaded",
                    "progress": 12,
                    "message": "音频已接收，正在结合声学特征连接 AI 声乐教练...",
                },
            )
            for event_name, payload in stream_unified_critique(
                str(file_path),
                acoustic_summary=parsed_acoustic,
                singing_context=parsed_singing_ctx,
                baseline_context=parsed_baseline,
            ):
                if event_name == "result":
                    payload["id"] = file_id
                    payload["status"] = "completed"
                    payload["audio_file"] = original_name
                yield _format_sse(event_name, payload)
        except ConfigurationError as exc:
            yield _format_sse("error", {"detail": str(exc), "code": 503})
        except ValueError as exc:
            yield _format_sse("error", {"detail": str(exc), "code": 400})
        except ModelServiceError as exc:
            yield _format_sse(
                "error",
                {"detail": str(exc) or "AI 模型服务暂时不可用，请稍后重试。", "code": 503},
            )
        except APIError as exc:
            code = getattr(exc, "code", None)
            msg = (
                "AI 服务当前请求过于频繁，请稍等片刻后重试。"
                if code == 429
                else "AI 模型服务当前繁忙，请稍后重试。"
            )
            yield _format_sse("error", {"detail": msg, "code": code or 503})
        except httpx.HTTPError:
            yield _format_sse(
                "error",
                {"detail": "与 AI 服务的连接意外中断，请重新点击诊断重试。", "code": 503},
            )
        except Exception:
            traceback.print_exc()
            yield _format_sse("error", {"detail": "声乐分析失败，请稍后重试。", "code": 500})
        finally:
            cleanup_file(str(file_path))

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/feedback")
async def submit_feedback(payload: FeedbackRequest):
    """
    Record lightweight anonymized user feedback on report/timestamp accuracy
    to local JSONL for AI eval & prompt iteration (stores no audio or PII).
    """
    target_type = (payload.target_type or "report").strip().lower()
    if target_type not in VALID_FEEDBACK_TARGETS:
        raise HTTPException(status_code=400, detail="无效的反馈对象类型。")

    rating = (payload.rating or "").strip().lower()
    if rating not in VALID_FEEDBACK_RATINGS:
        raise HTTPException(status_code=400, detail="无效的反馈评分类型。")

    reason = (payload.reason or "").strip().lower()
    if reason not in VALID_FEEDBACK_REASONS:
        reason = "other"

    entry = {
        "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "diagnosis_id": (payload.diagnosis_id or "")[:64],
        "target_type": target_type,
        "target_label": (payload.target_label or "")[:60],
        "rating": rating,
        "reason": reason,
        "note": (payload.note or "").strip()[:200],
        "model": (payload.model or "")[:64],
        "audio_category": (payload.audio_category or "singing")[:32],
        "overall_score": payload.overall_score,
    }

    with _feedback_lock:
        FEEDBACK_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        with open(FEEDBACK_LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

    return {"status": "recorded"}


@app.get("/feedback/stats")
async def get_feedback_stats():
    """Return aggregated anonymized feedback counts for quick quality tracking."""
    total = 0
    helpful = 0
    inaccurate = 0
    reason_counts: dict = defaultdict(int)

    if FEEDBACK_LOG_PATH.exists():
        with _feedback_lock:
            with open(FEEDBACK_LOG_PATH, "r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    total += 1
                    if rec.get("rating") == "helpful":
                        helpful += 1
                    elif rec.get("rating") == "inaccurate":
                        inaccurate += 1
                        r = rec.get("reason") or "other"
                        reason_counts[r] += 1

    return {
        "total": total,
        "helpful": helpful,
        "inaccurate": inaccurate,
        "helpful_rate": round(helpful / total, 3) if total else None,
        "reason_counts": dict(reason_counts),
    }


# Serve the built frontend from the same port when frontend/dist exists (single-port deployment)
FRONTEND_DIST = BASE_DIR.parent / "frontend" / "dist"
if FRONTEND_DIST.is_dir():
    from fastapi.staticfiles import StaticFiles

    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
