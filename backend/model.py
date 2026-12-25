"""
声乐分析推理适配层：Google Gemini 3.8 Flash（主引擎）+ 阿里云百炼 Qwen-Omni（自动降级保护）。

核心机制：
1. 默认优先调用 Google Gemini 3.8 Flash（结构化输出 + 流式 partial 提前渲染雷达图/时间戳）。
2. 当 Gemini 遇到 503/429 高负载、超时或连接中断且重试仍失败时，若已配置 DASHSCOPE_API_KEY，
   自动无缝降级至阿里云百炼 Qwen-Omni（qwen3.8-omni-flash，关闭冗余思考链），并在事件流与报告中透明标注。
"""

import base64
import json
import os
import re
import ssl
import time
from pathlib import Path
from typing import Callable, Dict, Iterator, List, Optional, Tuple

import httpx
from google import genai
from google.genai import types
from google.genai.errors import APIError
from pydantic import BaseModel, Field

try:
    from .prompts import SYSTEM_INSTRUCTION, get_critique_prompt
except ImportError:
    from prompts import SYSTEM_INSTRUCTION, get_critique_prompt

PROVIDER_GEMINI = "gemini"
PROVIDER_QWEN = "qwen"

DEFAULT_GEMINI_MODEL = "gemini-3.8-flash"
DEFAULT_QWEN_MODEL = "qwen3.8-omni-flash"
DEFAULT_QWEN_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1"

INLINE_AUDIO_LIMIT_BYTES = 18 * 1024 * 1024  # Gemini inline bytes limit (<20MB)
QWEN_INLINE_AUDIO_LIMIT_BYTES = 7 * 1024 * 1024  # Qwen base64 payload limit (<10MB)
GEMINI_MAX_UPLOAD_BYTES = 100 * 1024 * 1024

AUDIO_MIME_TYPES = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
}

VALID_DIMENSIONS = ("pitch", "timing", "breath", "tone", "expression", "technique")
VALID_AUDIO_CATEGORIES = ("singing", "speech", "instrumental", "noise_or_too_short")
VALID_RETAKE_STATUSES = ("improved", "unchanged", "regressed")

TRANSIENT_HTTP_CODES = (429, 502, 503, 504)
NETWORK_ERRORS = (httpx.TransportError, ConnectionError, TimeoutError, ssl.SSLError)


class ScoresSchema(BaseModel):
    pitch: float = Field(ge=1.0, le=10.0)
    timing: float = Field(ge=1.0, le=10.0)
    breath: float = Field(ge=1.0, le=10.0)
    tone: float = Field(ge=1.0, le=10.0)
    expression: float = Field(ge=1.0, le=10.0)
    technique: float = Field(ge=1.0, le=10.0)


class TimestampAnchorSchema(BaseModel):
    start_sec: float = Field(ge=0.0)
    end_sec: float = Field(ge=0.0)
    dimension: str = Field(default="pitch")
    label: str
    detail: str
    type: str = Field(default="issue")


class AspectsSchema(BaseModel):
    pitch: str
    timing: str
    breath: str
    tone: str
    expression: str
    technique: str


class ExerciseSchema(BaseModel):
    name: str
    target: str
    duration: str
    steps: str


class PracticePlanSchema(BaseModel):
    top_priorities: List[str] = Field(default_factory=list)
    exercises: List[ExerciseSchema] = Field(default_factory=list)


class RetakeItemSchema(BaseModel):
    priority: str
    status: str = Field(default="unchanged")
    evidence: str


class RetakeComparisonSchema(BaseModel):
    overall_verdict: str
    items: List[RetakeItemSchema] = Field(default_factory=list)


class UnifiedCritiqueSchema(BaseModel):
    """Unified structured vocal critique with non-singing gate, radar scores, timestamps, tabs, practice cards, and retake check."""

    is_valid_singing: bool = True
    audio_category: str = Field(default="singing")
    rejection_reason: Optional[str] = None
    overall_score: Optional[float] = Field(default=None, ge=1.0, le=10.0)
    summary: str = ""
    scores: Optional[ScoresSchema] = None
    timestamps: List[TimestampAnchorSchema] = Field(default_factory=list)
    aspects: Optional[AspectsSchema] = None
    practice_plan: Optional[PracticePlanSchema] = None
    retake_comparison: Optional[RetakeComparisonSchema] = None


class DetailedCritiqueSchema(BaseModel):
    """Legacy structured multi-aspect vocal critique kept for backward compatibility."""

    pitch: str = Field(description="音准控制分析")
    timing: str = Field(description="节奏与律动分析")
    breath: str = Field(description="气息支撑分析")
    expression: str = Field(description="情感表达与动态分析")
    technique: str = Field(description="演唱技巧与发声健康分析")
    improvements: str = Field(description="综合改进方案")


class ConfigurationError(RuntimeError):
    """Raised when neither primary Gemini nor fallback Qwen credentials are configured."""


class ModelServiceError(RuntimeError):
    """Raised when the upstream model service fails or returns an unusable response."""


def get_provider() -> str:
    """Return the primary model provider (Gemini 3.8 Flash)."""
    return PROVIDER_GEMINI


def get_provider_max_upload_bytes() -> int:
    """Return maximum supported upload file size in bytes."""
    return GEMINI_MAX_UPLOAD_BYTES


def _get_gemini_api_key(raise_on_missing: bool = True) -> Optional[str]:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key or api_key.startswith("your_"):
        if raise_on_missing:
            raise ConfigurationError(
                "未配置 GEMINI_API_KEY，请在 backend/.env 中填入有效的 Google Gemini API Key。"
            )
        return None
    return api_key


def _get_qwen_api_key(raise_on_missing: bool = False) -> Optional[str]:
    api_key = os.getenv("DASHSCOPE_API_KEY", "").strip()
    if not api_key or api_key.startswith("your_"):
        if raise_on_missing:
            raise ConfigurationError(
                "未配置 DASHSCOPE_API_KEY，请在 backend/.env 中填入阿里云百炼 API Key 以启用千问降级保护。"
            )
        return None
    return api_key


def _is_qwen_fallback_enabled() -> bool:
    """Fallback to Qwen-Omni is enabled automatically whenever DASHSCOPE_API_KEY is present unless explicitly disabled."""
    flag = os.getenv("ENABLE_QWEN_FALLBACK", "true").strip().lower()
    if flag in ("false", "0", "no", "off"):
        return False
    return bool(_get_qwen_api_key(raise_on_missing=False))


def _get_gemini_model() -> str:
    return os.getenv("MODEL_NAME", DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL


def _get_qwen_model() -> str:
    return os.getenv("QWEN_MODEL", DEFAULT_QWEN_MODEL).strip() or DEFAULT_QWEN_MODEL


def _get_qwen_base_url() -> str:
    return (
        os.getenv("QWEN_BASE_URL", DEFAULT_QWEN_BASE_URL).strip() or DEFAULT_QWEN_BASE_URL
    ).rstrip("/")


def _get_qwen_enable_thinking() -> bool:
    """Default False so Qwen-Omni fallback streams first token in ~1-2s."""
    return os.getenv("QWEN_ENABLE_THINKING", "false").strip().lower() == "true"


def _get_gemini_thinking_budget() -> int:
    """Bounded thinking budget for Gemini 3.8 Flash so thinking stays concise and fast."""
    raw = os.getenv("GEMINI_THINKING_BUDGET", "512").strip()
    try:
        return max(0, int(raw))
    except ValueError:
        return 512


def _get_gemini_timeout_ms() -> int:
    """Use tighter primary timeout when Qwen fallback is ready so 503/stalls fall back quickly."""
    default_sec = "30" if _is_qwen_fallback_enabled() else "120"
    raw = os.getenv("GEMINI_PRIMARY_TIMEOUT_SEC", default_sec).strip()
    try:
        sec = max(10, int(raw))
    except ValueError:
        sec = 30 if _is_qwen_fallback_enabled() else 120
    return sec * 1000


def _get_client() -> genai.Client:
    """Create a Gemini API client using the configured API key and timeout."""
    return genai.Client(
        api_key=_get_gemini_api_key(raise_on_missing=True),
        http_options=types.HttpOptions(timeout=_get_gemini_timeout_ms()),
    )


def _strip_json_fences(raw_text: str) -> str:
    """Strip optional markdown code fences surrounding JSON output."""
    cleaned = raw_text.strip()
    if cleaned.startswith("```"):
        lines = cleaned.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        cleaned = "\n".join(lines).strip()
    return cleaned


def _parse_detailed_json(raw_text: str) -> dict:
    """Parse legacy detailed critique JSON, tolerating optional markdown fences."""
    cleaned = _strip_json_fences(raw_text)
    return DetailedCritiqueSchema.model_validate(json.loads(cleaned)).model_dump()


def _clamp_score(value: float) -> float:
    return round(max(1.0, min(10.0, float(value))), 1)


def _sanitize_scores(raw_scores: dict) -> Optional[dict]:
    if not isinstance(raw_scores, dict):
        return None
    out = {}
    for key in VALID_DIMENSIONS:
        val = raw_scores.get(key)
        if not isinstance(val, (int, float)):
            return None
        out[key] = _clamp_score(val)
    return out


def _sanitize_timestamps(raw_timestamps: list, duration_sec: Optional[float] = None) -> list:
    if not isinstance(raw_timestamps, list):
        return []
    max_dur = float(duration_sec) if isinstance(duration_sec, (int, float)) and duration_sec > 0 else None
    clean_timestamps = []
    for item in raw_timestamps:
        if not isinstance(item, dict):
            continue
        raw_start = item.get("start_sec")
        raw_end = item.get("end_sec")
        if not isinstance(raw_start, (int, float)) or not isinstance(raw_end, (int, float)):
            continue
        start = max(0.0, float(raw_start))
        end = max(0.0, float(raw_end))
        if max_dur is not None:
            start = min(start, max(0.0, max_dur - 0.3))
            end = min(end, max_dur)
        if end <= start:
            end = start + 1.5
            if max_dur is not None:
                end = min(end, max_dur)
        if max_dur is not None and end <= start:
            continue

        dim = str(item.get("dimension", "pitch")).strip().lower()
        if dim not in VALID_DIMENSIONS:
            dim = "pitch"
        anchor_type = str(item.get("type", "issue")).strip().lower()
        if anchor_type not in ("issue", "highlight"):
            anchor_type = "issue"

        clean_timestamps.append(
            {
                "start_sec": round(start, 2),
                "end_sec": round(end, 2),
                "dimension": dim,
                "label": str(item.get("label", "")).strip()[:28] or "听感锚点",
                "detail": str(item.get("detail", "")).strip(),
                "type": anchor_type,
            }
        )

    clean_timestamps.sort(key=lambda x: x["start_sec"])
    return clean_timestamps[:6]


def _sanitize_retake_comparison(raw_retake) -> Optional[dict]:
    if not isinstance(raw_retake, dict):
        return None
    verdict = str(raw_retake.get("overall_verdict") or "").strip()
    raw_items = raw_retake.get("items") or []
    clean_items = []
    if isinstance(raw_items, list):
        for item in raw_items[:5]:
            if not isinstance(item, dict):
                continue
            priority = str(item.get("priority") or "").strip()
            evidence = str(item.get("evidence") or "").strip()
            if not priority and not evidence:
                continue
            status = str(item.get("status") or "unchanged").strip().lower()
            if status not in VALID_RETAKE_STATUSES:
                status = "unchanged"
            clean_items.append(
                {
                    "priority": priority or "目标改进项",
                    "status": status,
                    "evidence": evidence or "本次听感与上次相近。",
                }
            )
    if not verdict and not clean_items:
        return None
    return {
        "overall_verdict": verdict or "已完成本次复测对比复查。",
        "items": clean_items,
    }


def _default_rejection_message(category: str) -> str:
    mapping = {
        "speech": "这段音频听起来更接近普通语音说话或朗读，暂未检测到明显的歌唱旋律。建议录制一段 15–30 秒的副歌清唱再发起声乐诊断。",
        "instrumental": "这段音频中未检测到明显人声演唱（疑似纯伴奏或乐器片段）。请上传包含人声的演唱录音或直接使用麦克风清唱。",
        "noise_or_too_short": "这段音频有效人声过短或环境干扰较重，无法做出可靠的声乐评估。建议在安静环境下靠近麦克风清唱 15–30 秒核心乐句。",
    }
    return mapping.get(
        category,
        "当前音频未能识别为有效的人声演唱片段，请更换包含清晰人声的唱段或重新清唱录制。",
    )


def _sanitize_unified_payload(
    raw_obj: dict,
    duration_sec: Optional[float] = None,
) -> dict:
    """Validate and sanitize unified critique data, supporting non-singing gate, retake comparison, and bounds."""
    if not isinstance(raw_obj, dict):
        raise ValueError("诊断结果不是有效的 JSON 对象。")

    normalized = dict(raw_obj)
    is_valid = bool(normalized.get("is_valid_singing", True))
    raw_cat = str(
        normalized.get("audio_category") or ("singing" if is_valid else "noise_or_too_short")
    ).strip().lower()
    if raw_cat not in VALID_AUDIO_CATEGORIES:
        raw_cat = "singing" if is_valid else "noise_or_too_short"

    if not is_valid:
        reason = str(normalized.get("rejection_reason") or normalized.get("summary") or "").strip()
        if not reason:
            reason = _default_rejection_message(raw_cat)
        summary = str(normalized.get("summary") or "").strip() or reason
        return {
            "is_valid_singing": False,
            "audio_category": raw_cat if raw_cat != "singing" else "noise_or_too_short",
            "rejection_reason": reason,
            "overall_score": None,
            "summary": summary,
            "scores": None,
            "timestamps": [],
            "aspects": None,
            "practice_plan": None,
            "retake_comparison": None,
        }

    normalized["is_valid_singing"] = True
    normalized["audio_category"] = "singing"
    normalized["rejection_reason"] = ""

    if normalized.get("overall_score") is None or not isinstance(normalized.get("scores"), dict):
        raise ValueError("有效歌唱诊断缺少必需的综合评分或六维评分字段。")
    if not isinstance(normalized.get("aspects"), dict) or not isinstance(
        normalized.get("practice_plan"), dict
    ):
        raise ValueError("有效歌唱诊断缺少必需的分维度精讲或练声处方字段。")

    if isinstance(normalized["overall_score"], (int, float)):
        normalized["overall_score"] = _clamp_score(normalized["overall_score"])

    clean_scores = _sanitize_scores(normalized["scores"])
    if not clean_scores:
        raise ValueError("六维评分字段不完整或类型错误。")
    normalized["scores"] = clean_scores

    normalized["timestamps"] = _sanitize_timestamps(
        normalized.get("timestamps") or [], duration_sec=duration_sec
    )
    normalized["retake_comparison"] = _sanitize_retake_comparison(
        normalized.get("retake_comparison")
    )

    validated = UnifiedCritiqueSchema.model_validate(normalized).model_dump()
    validated["overall_score"] = _clamp_score(validated["overall_score"])
    validated["scores"] = clean_scores
    validated["timestamps"] = normalized["timestamps"]
    validated["retake_comparison"] = normalized["retake_comparison"]
    return validated


def _parse_unified_json(raw_text: str, duration_sec: Optional[float] = None) -> dict:
    """Parse and sanitize unified structured critique JSON."""
    cleaned = _strip_json_fences(raw_text)
    data = json.loads(cleaned)
    return _sanitize_unified_payload(data, duration_sec=duration_sec)


def _extract_balanced_json_value(text: str, key: str, open_ch: str, close_ch: str) -> Optional[object]:
    """
    Scan an incomplete JSON stream for a completed object/array assigned to `key`,
    respecting string quotes and escapes. Returns parsed Python object or None if incomplete.
    """
    match = re.search(rf'"{re.escape(key)}"\s*:\s*\{open_ch}', text)
    if not match:
        return None
    start = match.end() - 1
    depth = 0
    in_string = False
    escaped = False

    for idx in range(start, len(text)):
        ch = text[idx]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                snippet = text[start : idx + 1]
                try:
                    return json.loads(snippet)
                except ValueError:
                    return None
    return None


def _extract_partial_unified_fields(
    accumulated: str,
    duration_sec: Optional[float] = None,
) -> Optional[dict]:
    """
    Extract already-completed top-level fields (overall_score, summary, scores, timestamps)
    from a streaming JSON payload so the frontend can render the radar chart & anchors early.
    """
    if re.search(r'"is_valid_singing"\s*:\s*false', accumulated):
        return None

    partial: Dict = {}

    score_match = re.search(r'"overall_score"\s*:\s*(-?\d+(?:\.\d+)?)\s*[,}\n]', accumulated)
    if score_match:
        try:
            partial["overall_score"] = _clamp_score(float(score_match.group(1)))
        except ValueError:
            pass

    summary_match = re.search(r'"summary"\s*:\s*"((?:[^"\\]|\\.)*)"', accumulated)
    if summary_match:
        try:
            partial["summary"] = json.loads(f'"{summary_match.group(1)}"')
        except ValueError:
            pass

    raw_scores = _extract_balanced_json_value(accumulated, "scores", "{", "}")
    if isinstance(raw_scores, dict):
        clean_scores = _sanitize_scores(raw_scores)
        if clean_scores:
            partial["scores"] = clean_scores

    raw_timestamps = _extract_balanced_json_value(accumulated, "timestamps", "[", "]")
    if isinstance(raw_timestamps, list):
        partial["timestamps"] = _sanitize_timestamps(raw_timestamps, duration_sec=duration_sec)

    if "scores" not in partial:
        return None
    return partial


def _resolve_mime_type(audio_path: str) -> str:
    ext = Path(audio_path).suffix.lower()
    if ext not in AUDIO_MIME_TYPES:
        raise ValueError(f"不支持的音频格式: {ext}")
    return AUDIO_MIME_TYPES[ext]


def _prepare_audio_part(
    client: genai.Client, audio_path: str
) -> Tuple[object, Callable[[], None]]:
    """Build Gemini audio input: inline bytes for clips <18MB, Files API for larger files."""
    path = Path(audio_path)
    mime_type = _resolve_mime_type(audio_path)
    file_size = path.stat().st_size

    if file_size < INLINE_AUDIO_LIMIT_BYTES:
        with open(path, "rb") as f:
            audio_bytes = f.read()
        part = types.Part.from_bytes(data=audio_bytes, mime_type=mime_type)
        return part, lambda: None

    uploaded_file = client.files.upload(file=str(path), config={"mime_type": mime_type})

    def cleanup_remote() -> None:
        try:
            client.files.delete(name=uploaded_file.name)
        except Exception as exc:
            print(f"Warning: failed to delete remote Gemini file {uploaded_file.name}: {exc}")

    return uploaded_file, cleanup_remote


def _build_unified_config(max_tokens: int = 8192) -> types.GenerateContentConfig:
    """Build Gemini GenerateContentConfig with sufficient token headroom for thinking + JSON."""
    return types.GenerateContentConfig(
        system_instruction=SYSTEM_INSTRUCTION,
        temperature=0.4,
        max_output_tokens=max_tokens,
        response_mime_type="application/json",
        response_schema=UnifiedCritiqueSchema,
        thinking_config=types.ThinkingConfig(
            thinking_budget=_get_gemini_thinking_budget()
        ),
    )


def _stream_gemini_text(
    audio_path: str,
    prompt: str,
    max_tokens: int = 8192,
) -> Iterator[str]:
    """Stream structured JSON text deltas from Google Gemini."""
    client = _get_client()
    model_name = _get_gemini_model()
    audio_part, cleanup_remote = _prepare_audio_part(client, audio_path)

    try:
        stream = client.models.generate_content_stream(
            model=model_name,
            contents=[audio_part, prompt],
            config=_build_unified_config(max_tokens=max_tokens),
        )
        for chunk in stream:
            text = getattr(chunk, "text", None)
            if text:
                yield text
    finally:
        cleanup_remote()


def _build_qwen_fallback_payload(
    audio_path: str,
    prompt: str,
    response_format: Optional[dict] = None,
    max_tokens: int = 2800,
    stream: bool = False,
) -> dict:
    """Build DashScope OpenAI-compatible payload for Qwen-Omni automatic fallback."""
    path = Path(audio_path)
    file_size = path.stat().st_size
    if file_size > QWEN_INLINE_AUDIO_LIMIT_BYTES:
        raise ModelServiceError(
            "Gemini 当前高负载且音频超过 7MB 无法自动降级至千问，请使用「裁剪副歌片段」后重试。"
        )

    ext = path.suffix.lower().lstrip(".")
    mime_type = _resolve_mime_type(audio_path)
    audio_format = "mp3" if ext == "mp3" else ext
    audio_b64 = base64.b64encode(path.read_bytes()).decode()
    audio_url = f"data:{mime_type};base64,{audio_b64}"

    payload = {
        "model": _get_qwen_model(),
        "messages": [
            {"role": "system", "content": SYSTEM_INSTRUCTION},
            {
                "role": "user",
                "content": [
                    {
                        "type": "input_audio",
                        "input_audio": {"data": audio_url, "format": audio_format},
                    },
                    {"type": "text", "text": prompt},
                ],
            },
        ],
        "modalities": ["text"],
        "temperature": 0.4,
        "max_tokens": max_tokens,
        "stream": stream,
        "enable_thinking": _get_qwen_enable_thinking(),
    }
    if response_format:
        payload["response_format"] = response_format
    return payload


def _call_qwen_fallback(
    audio_path: str,
    prompt: str,
    response_format: Optional[dict] = None,
    max_tokens: int = 2800,
) -> str:
    """Call Qwen-Omni synchronously as fallback when Gemini is unavailable."""
    payload = _build_qwen_fallback_payload(
        audio_path,
        prompt,
        response_format=response_format,
        max_tokens=max_tokens,
        stream=False,
    )
    api_key = _get_qwen_api_key(raise_on_missing=True)

    try:
        response = httpx.post(
            f"{_get_qwen_base_url()}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}"},
            json=payload,
            timeout=httpx.Timeout(180.0, connect=15.0),
        )
    except httpx.HTTPError as exc:
        raise ModelServiceError(f"备用引擎（千问）连接失败：{exc}") from exc

    if response.status_code >= 400:
        raise ModelServiceError(
            f"备用引擎（千问）返回 {response.status_code}：{response.text[:200]}"
        )

    try:
        content = response.json()["choices"][0]["message"]["content"]
    except (KeyError, IndexError, ValueError) as exc:
        raise ModelServiceError("备用引擎（千问）返回了无法解析的响应。") from exc

    return (content or "").strip()


def _stream_qwen_fallback_text(
    audio_path: str,
    prompt: str,
    response_format: Optional[dict] = None,
    max_tokens: int = 2800,
) -> Iterator[str]:
    """Stream text deltas from DashScope Qwen-Omni when automatically falling back."""
    payload = _build_qwen_fallback_payload(
        audio_path,
        prompt,
        response_format=response_format,
        max_tokens=max_tokens,
        stream=True,
    )
    api_key = _get_qwen_api_key(raise_on_missing=True)

    try:
        with httpx.stream(
            "POST",
            f"{_get_qwen_base_url()}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}"},
            json=payload,
            timeout=httpx.Timeout(180.0, connect=15.0),
        ) as response:
            if response.status_code >= 400:
                body = response.read().decode("utf-8", errors="ignore")
                raise ModelServiceError(
                    f"备用引擎（千问）返回 {response.status_code}：{body[:200]}"
                )

            for raw_line in response.iter_lines():
                if not raw_line:
                    continue
                line = raw_line.strip()
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if data_str == "[DONE]":
                    break
                try:
                    chunk = json.loads(data_str)
                except ValueError:
                    continue
                choices = chunk.get("choices") or []
                if not choices:
                    continue
                delta = choices[0].get("delta") or {}
                text = delta.get("content")
                if text:
                    yield text
    except httpx.HTTPError as exc:
        raise ModelServiceError(f"备用引擎（千问）流式连接中断：{exc}") from exc


def _is_retryable_upstream_error(exc: Exception) -> bool:
    """Return True if an upstream failure is transient (429/5xx/timeout/network drop)."""
    if isinstance(exc, APIError):
        return getattr(exc, "code", None) in TRANSIENT_HTTP_CODES
    if isinstance(exc, NETWORK_ERRORS):
        return True
    if isinstance(exc, ModelServiceError):
        msg = str(exc)
        if any(str(code) in msg for code in TRANSIENT_HTTP_CODES):
            return True
        if "连接" in msg or "timeout" in msg.lower() or "超时" in msg:
            return True
    return False


def _should_trigger_fallback(exc: Exception) -> bool:
    """Return True if primary Gemini failure should trigger automatic Qwen fallback."""
    if not _is_qwen_fallback_enabled():
        return False
    if isinstance(exc, ConfigurationError):
        return True
    return _is_retryable_upstream_error(exc)


def _detect_stream_milestone(accumulated: str) -> Tuple[int, str, Optional[str]]:
    """Estimate progress percent, current section label, and optional early summary preview."""
    if re.search(r'"is_valid_singing"\s*:\s*false', accumulated):
        return 80, "检测到音频可能非有效歌唱，正在生成录唱建议...", None

    summary_preview = None
    summary_match = re.search(r'"summary"\s*:\s*"((?:[^"\\]|\\.)*)"', accumulated)
    if summary_match:
        try:
            summary_preview = json.loads(f'"{summary_match.group(1)}"')
        except ValueError:
            summary_preview = None

    if '"retake_comparison"' in accumulated:
        return 92, "正在核对与上次基准的逐项进步变化...", summary_preview
    if '"practice_plan"' in accumulated:
        return 86, "正在定制今日练声处方与动作步骤...", summary_preview
    if '"aspects"' in accumulated:
        return 70, "正在撰写六大声乐维度精讲...", summary_preview
    if '"timestamps"' in accumulated:
        return 54, "正在定位关键问题与亮点时间戳...", summary_preview
    if '"scores"' in accumulated:
        return 42, "正在计算六维声乐能力评分...", summary_preview
    if '"summary"' in accumulated or '"overall_score"' in accumulated:
        return 32, "正在提炼综合评价与声音亮点...", summary_preview
    return 25, "AI 声乐教练已开始输出诊断内容...", summary_preview


def _run_unified_gemini(
    audio_path: str,
    prompt: str,
    duration_sec: Optional[float],
) -> dict:
    client = _get_client()
    model_name = _get_gemini_model()
    audio_part, cleanup_remote = _prepare_audio_part(client, audio_path)
    try:
        response = client.models.generate_content(
            model=model_name,
            contents=[audio_part, prompt],
            config=_build_unified_config(max_tokens=8192),
        )
        parsed = response.parsed
        if isinstance(parsed, UnifiedCritiqueSchema):
            structured = _sanitize_unified_payload(
                parsed.model_dump(), duration_sec=duration_sec
            )
        elif isinstance(parsed, dict):
            structured = _sanitize_unified_payload(parsed, duration_sec=duration_sec)
        else:
            raw_text = (response.text or "").strip()
            if not raw_text:
                raise ModelServiceError("Gemini 返回了空的诊断内容，请稍后重试。")
            structured = _parse_unified_json(raw_text, duration_sec=duration_sec)

        return {
            "type": "unified",
            "audio_file": os.path.basename(audio_path),
            "model": model_name,
            "primary_model": model_name,
            "fallback_used": False,
            **structured,
        }
    finally:
        cleanup_remote()


def _run_unified_qwen_fallback(
    audio_path: str,
    prompt: str,
    duration_sec: Optional[float],
    primary_model: str,
) -> dict:
    qwen_model = _get_qwen_model()
    raw_text = _call_qwen_fallback(
        audio_path,
        prompt,
        response_format={"type": "json_object"},
        max_tokens=2800,
    )
    if not raw_text:
        raise ModelServiceError("备用引擎（千问）返回了空的诊断内容，请稍后重试。")
    try:
        structured = _parse_unified_json(raw_text, duration_sec=duration_sec)
    except Exception as exc:
        raise ModelServiceError(f"备用引擎（千问）诊断结果解析失败：{exc}") from exc

    return {
        "type": "unified",
        "audio_file": os.path.basename(audio_path),
        "model": qwen_model,
        "primary_model": primary_model,
        "fallback_used": True,
        "fallback_reason": f"{primary_model} 当前高负载或超时，已自动降级由 {qwen_model} 完成",
        **structured,
    }


def run_unified_critique(
    audio_path: str,
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
    baseline_context: Optional[dict] = None,
) -> dict:
    """Run unified structured vocal critique on Gemini 3.8 Flash, falling back to Qwen-Omni on 503/timeout."""
    prompt = get_critique_prompt(
        mode="unified",
        acoustic_summary=acoustic_summary,
        singing_context=singing_context,
        baseline_context=baseline_context,
    )
    duration_sec = (
        acoustic_summary.get("duration_sec")
        if isinstance(acoustic_summary, dict)
        else None
    )
    primary_model = _get_gemini_model()

    try:
        return _run_unified_gemini(audio_path, prompt, duration_sec)
    except Exception as exc:
        if not _should_trigger_fallback(exc):
            raise
        return _run_unified_qwen_fallback(audio_path, prompt, duration_sec, primary_model)


def _consume_stream_chunks(
    chunk_iter: Iterator[str],
    active_model: str,
    duration_sec: Optional[float],
) -> Iterator[Tuple[str, Dict]]:
    """Consume text chunks from either Gemini or Qwen stream and emit progress/partial events."""
    chunks: List[str] = []
    last_reported_chars = 0
    last_stage_msg = ""
    sent_summary = False
    last_partial_sig = ""

    for piece in chunk_iter:
        chunks.append(piece)
        accumulated = "".join(chunks)
        total_chars = len(accumulated)
        progress, stage_msg, summary_preview = _detect_stream_milestone(accumulated)

        partial = _extract_partial_unified_fields(accumulated, duration_sec=duration_sec)
        if partial:
            partial_sig = f"{'T' if 'timestamps' in partial else 'S'}:{len(partial.get('timestamps') or [])}"
            if partial_sig != last_partial_sig:
                last_partial_sig = partial_sig
                yield ("partial", {"model": active_model, **partial})

        should_emit = (
            stage_msg != last_stage_msg
            or (summary_preview and not sent_summary)
            or (total_chars - last_reported_chars >= 80)
        )
        if should_emit:
            last_reported_chars = total_chars
            last_stage_msg = stage_msg
            event_payload: Dict = {
                "progress": progress,
                "message": stage_msg,
                "chars": total_chars,
            }
            if summary_preview and not sent_summary:
                event_payload["summary_preview"] = summary_preview
                sent_summary = True
            yield ("progress", event_payload)

    yield ("_raw", {"text": "".join(chunks).strip()})


def stream_unified_critique(
    audio_path: str,
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
    baseline_context: Optional[dict] = None,
    max_retries: Optional[int] = None,
) -> Iterator[Tuple[str, Dict]]:
    """
    Generator yielding (event_name, payload_dict) tuples for SSE streaming:
    - ('stage', {stage, progress, message})
    - ('progress', {progress, message, chars, summary_preview})
    - ('partial', {overall_score, summary, scores, timestamps?})
    - ('result', unified_critique_dict)

    Primary: Gemini 3.8 Flash. On transient 503/429/timeout exhaustion, automatically
    falls back to Qwen-Omni when DASHSCOPE_API_KEY is configured.
    """
    primary_model = _get_gemini_model()
    qwen_fallback_ready = _is_qwen_fallback_enabled()
    effective_retries = (
        max_retries
        if max_retries is not None
        else (1 if qwen_fallback_ready else 2)
    )

    prompt = get_critique_prompt(
        mode="unified",
        acoustic_summary=acoustic_summary,
        singing_context=singing_context,
        baseline_context=baseline_context,
    )
    duration_sec = (
        acoustic_summary.get("duration_sec")
        if isinstance(acoustic_summary, dict)
        else None
    )

    yield (
        "stage",
        {
            "stage": "analyzing",
            "progress": 20,
            "message": f"正在由 {primary_model} 聆听音频并结合声学特征推理...",
        },
    )

    active_model = primary_model
    fallback_used = False
    raw_text = ""
    attempt = 0

    # 1) Try Primary: Gemini 3.8 Flash
    while True:
        try:
            raw_text = ""
            chunk_iter = _stream_gemini_text(audio_path, prompt, max_tokens=8192)
            for ev, data in _consume_stream_chunks(chunk_iter, primary_model, duration_sec):
                if ev == "_raw":
                    raw_text = data["text"]
                else:
                    yield (ev, data)
            break
        except Exception as exc:
            if _is_retryable_upstream_error(exc) and attempt < effective_retries:
                attempt += 1
                yield (
                    "stage",
                    {
                        "stage": "retrying",
                        "progress": 22,
                        "message": f"{primary_model} 短暂高负载，正在自动第 {attempt} 次重连...",
                    },
                )
                time.sleep(2.0 * attempt)
                continue

            if not _should_trigger_fallback(exc):
                raise

            # 2) Automatic Fallback: Qwen-Omni
            fallback_model = _get_qwen_model()
            active_model = fallback_model
            fallback_used = True
            yield (
                "stage",
                {
                    "stage": "fallback",
                    "progress": 24,
                    "message": f"{primary_model} 当前高负载或超时，已自动切换至备用引擎 {fallback_model} 继续诊断...",
                },
            )
            raw_text = ""
            fb_iter = _stream_qwen_fallback_text(
                audio_path,
                prompt,
                response_format={"type": "json_object"},
                max_tokens=2800,
            )
            for ev, data in _consume_stream_chunks(fb_iter, fallback_model, duration_sec):
                if ev == "_raw":
                    raw_text = data["text"]
                else:
                    yield (ev, data)
            break

    if not raw_text:
        raise ModelServiceError(f"{active_model} 返回了空的诊断内容，请稍后重试。")

    yield (
        "stage",
        {
            "stage": "finalizing",
            "progress": 96,
            "message": "正在校验评分、时间锚点并渲染互动报告...",
        },
    )

    try:
        structured = _parse_unified_json(raw_text, duration_sec=duration_sec)
        result_payload = {
            "type": "unified",
            "audio_file": os.path.basename(audio_path),
            "model": active_model,
            "primary_model": primary_model,
            "fallback_used": fallback_used,
            **structured,
        }
        if fallback_used:
            result_payload["fallback_reason"] = (
                f"{primary_model} 当前高负载或超时，已自动降级由 {active_model} 完成"
            )
    except Exception:
        yield (
            "stage",
            {
                "stage": "recovering",
                "progress": 90,
                "message": "报告结构校验异常，正在自动重新整理一次...",
            },
        )
        result_payload = run_unified_critique(
            audio_path,
            acoustic_summary=acoustic_summary,
            singing_context=singing_context,
            baseline_context=baseline_context,
        )

    yield ("result", result_payload)


def run_comprehensive_critique(
    audio_path: str,
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
) -> dict:
    """Legacy single-pass markdown vocal critique with optional Qwen fallback."""
    prompt = get_critique_prompt(
        mode="comprehensive",
        acoustic_summary=acoustic_summary,
        singing_context=singing_context,
    )
    primary_model = _get_gemini_model()

    try:
        client = _get_client()
        audio_part, cleanup_remote = _prepare_audio_part(client, audio_path)
        try:
            response = client.models.generate_content(
                model=primary_model,
                contents=[audio_part, prompt],
                config=types.GenerateContentConfig(
                    system_instruction=SYSTEM_INSTRUCTION,
                    temperature=0.4,
                    max_output_tokens=4096,
                ),
            )
            analysis_text = (response.text or "").strip()
            if not analysis_text:
                raise ModelServiceError("Gemini 返回了空诊断内容，请稍后重试。")
            return {
                "type": "comprehensive",
                "analysis": analysis_text,
                "audio_file": os.path.basename(audio_path),
                "model": primary_model,
                "fallback_used": False,
            }
        finally:
            cleanup_remote()
    except Exception as exc:
        if not _should_trigger_fallback(exc):
            raise
        qwen_model = _get_qwen_model()
        analysis_text = _call_qwen_fallback(audio_path, prompt, max_tokens=2048)
        if not analysis_text:
            raise ModelServiceError("备用引擎（千问）返回了空诊断内容，请稍后重试。")
        return {
            "type": "comprehensive",
            "analysis": analysis_text,
            "audio_file": os.path.basename(audio_path),
            "model": qwen_model,
            "primary_model": primary_model,
            "fallback_used": True,
        }


def run_detailed_critique(
    audio_path: str,
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
) -> dict:
    """Legacy structured 6-tab vocal critique with optional Qwen fallback."""
    prompt = get_critique_prompt(
        mode="detailed",
        acoustic_summary=acoustic_summary,
        singing_context=singing_context,
    )
    primary_model = _get_gemini_model()

    try:
        client = _get_client()
        audio_part, cleanup_remote = _prepare_audio_part(client, audio_path)
        try:
            response = client.models.generate_content(
                model=primary_model,
                contents=[audio_part, prompt],
                config=types.GenerateContentConfig(
                    system_instruction=SYSTEM_INSTRUCTION,
                    temperature=0.4,
                    max_output_tokens=4096,
                    response_mime_type="application/json",
                    response_schema=DetailedCritiqueSchema,
                ),
            )
            parsed = response.parsed
            if isinstance(parsed, DetailedCritiqueSchema):
                aspects = parsed.model_dump()
            elif isinstance(parsed, dict):
                aspects = DetailedCritiqueSchema.model_validate(parsed).model_dump()
            else:
                raw_text = (response.text or "").strip()
                if not raw_text:
                    raise ModelServiceError("Gemini 返回了空的结构化诊断内容，请稍后重试。")
                aspects = _parse_detailed_json(raw_text)

            return {
                "type": "detailed",
                "audio_file": os.path.basename(audio_path),
                "aspects": aspects,
                "model": primary_model,
                "fallback_used": False,
            }
        finally:
            cleanup_remote()
    except Exception as exc:
        if not _should_trigger_fallback(exc):
            raise
        qwen_model = _get_qwen_model()
        raw_text = _call_qwen_fallback(
            audio_path,
            prompt,
            response_format={"type": "json_object"},
            max_tokens=4096,
        )
        if not raw_text:
            raise ModelServiceError("备用引擎（千问）返回了空的结构化诊断内容，请稍后重试。")
        try:
            aspects = _parse_detailed_json(raw_text)
        except Exception as parse_exc:
            raise ModelServiceError(f"备用引擎（千问）结构化诊断解析失败：{parse_exc}") from parse_exc
        return {
            "type": "detailed",
            "audio_file": os.path.basename(audio_path),
            "aspects": aspects,
            "model": qwen_model,
            "primary_model": primary_model,
            "fallback_used": True,
        }


def check_model_status() -> dict:
    """Check primary Gemini & fallback Qwen configuration status and upload limit."""
    gemini_ready = bool(_get_gemini_api_key(raise_on_missing=False))
    fallback_ready = _is_qwen_fallback_enabled()
    configured = gemini_ready or fallback_ready
    return {
        "mode": PROVIDER_GEMINI,
        "provider": "google-genai",
        "model": _get_gemini_model(),
        "primary_configured": gemini_ready,
        "fallback_provider": "dashscope",
        "fallback_model": _get_qwen_model(),
        "fallback_configured": fallback_ready,
        "configured": configured,
        "status": "ready" if configured else "missing_api_key",
        "max_file_size_bytes": GEMINI_MAX_UPLOAD_BYTES,
    }
