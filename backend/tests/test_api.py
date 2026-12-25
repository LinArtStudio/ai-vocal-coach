"""
API and Gemini 3.8 Flash inference adapter tests for Vocal Coach AI backend.
"""

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from google.genai import types

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import main  # noqa: E402
import model  # noqa: E402
import prompts  # noqa: E402


@pytest.fixture(autouse=True)
def reset_rate_limiter():
    main.rate_limiter.reset()
    yield
    main.rate_limiter.reset()


@pytest.fixture
def client():
    return TestClient(main.app)


def test_health_missing_api_key(client, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("DASHSCOPE_API_KEY", raising=False)
    response = client.get("/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "degraded"
    assert payload["model_status"]["configured"] is False
    assert payload["model_status"]["fallback_configured"] is False
    assert payload["model_status"]["status"] == "missing_api_key"


def test_health_configured_api_key(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key-123")
    monkeypatch.delenv("MODEL_NAME", raising=False)
    response = client.get("/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "healthy"
    assert payload["model_status"]["configured"] is True
    assert payload["model_status"]["mode"] == "gemini"
    assert payload["model_status"]["model"] == "gemini-3.8-flash"


def test_gemini_unified_schema_compatible_with_genai_sdk():
    cfg = types.GenerateContentConfig(
        system_instruction=prompts.SYSTEM_INSTRUCTION,
        temperature=0.4,
        max_output_tokens=2800,
        response_mime_type="application/json",
        response_schema=model.UnifiedCritiqueSchema,
    )
    assert cfg.response_mime_type == "application/json"
    assert model.DEFAULT_GEMINI_MODEL == "gemini-3.8-flash"


def test_analyze_sync_rejects_invalid_extension(client):
    response = client.post(
        "/analyze-sync",
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    assert response.status_code == 400
    assert "不支持的音频格式" in response.json()["detail"]


def test_analyze_sync_rejects_empty_file(client):
    response = client.post(
        "/analyze-sync",
        files={"file": ("empty.mp3", b"", "audio/mpeg")},
    )
    assert response.status_code == 400
    assert "空" in response.json()["detail"]


def test_analyze_sync_returns_503_when_key_missing(client, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("DASHSCOPE_API_KEY", raising=False)
    response = client.post(
        "/analyze-sync?analysis_type=comprehensive",
        files={"file": ("sample.wav", b"RIFFfakewavdata", "audio/wav")},
    )
    assert response.status_code == 503
    assert "GEMINI_API_KEY" in response.json()["detail"]


def test_analyze_sync_comprehensive_success_and_cleanup(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key-123")
    before_files = set(main.UPLOAD_DIR.iterdir())

    fake_response = MagicMock()
    fake_response.text = "## 1. 音准与调性控制\n- **评分**：8 / 10"

    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = fake_response

    with patch.object(model, "_get_client", return_value=fake_client):
        response = client.post(
            "/analyze-sync?analysis_type=comprehensive",
            files={"file": ("test_take.mp3", b"ID3fakeaudio", "audio/mpeg")},
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "completed"
    assert payload["type"] == "comprehensive"
    assert payload["audio_file"] == "test_take.mp3"
    assert payload["model"] == "gemini-3.8-flash"
    assert "音准与调性控制" in payload["analysis"]
    assert set(main.UPLOAD_DIR.iterdir()) == before_files


def test_analyze_sync_detailed_structured_success(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key-123")

    fake_schema = model.DetailedCritiqueSchema(
        pitch="**评分：8 / 10**\n整体音准稳定。",
        timing="**评分：8 / 10**\n节拍稳健。",
        breath="**评分：7 / 10**\n长句尾音可再加深支撑。",
        expression="**评分：8 / 10**\n情感投入自然。",
        technique="**评分：7 / 10**\n换声区过渡尚可。",
        improvements="**Top 3 改进点**\n1. 加强长句气息。",
    )
    fake_response = MagicMock()
    fake_response.parsed = fake_schema
    fake_response.text = fake_schema.model_dump_json()

    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = fake_response

    with patch.object(model, "_get_client", return_value=fake_client):
        response = client.post(
            "/analyze-sync?analysis_type=detailed",
            files={"file": ("vocal.wav", b"RIFFfakewav", "audio/wav")},
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["type"] == "detailed"
    assert set(payload["aspects"].keys()) == {
        "pitch",
        "timing",
        "breath",
        "expression",
        "technique",
        "improvements",
    }
    assert "8 / 10" in payload["aspects"]["pitch"]


def test_prepare_audio_part_uses_files_api_for_large_files(tmp_path, monkeypatch):
    large_wav = tmp_path / "long_take.wav"
    large_wav.write_bytes(b"0" * 1024)
    monkeypatch.setattr(model, "INLINE_AUDIO_LIMIT_BYTES", 512)

    fake_uploaded = MagicMock()
    fake_uploaded.name = "files/abc123"
    fake_client = MagicMock()
    fake_client.files.upload.return_value = fake_uploaded

    part, cleanup_cb = model._prepare_audio_part(fake_client, str(large_wav))
    assert part is fake_uploaded
    fake_client.files.upload.assert_called_once_with(
        file=str(large_wav), config={"mime_type": "audio/wav"}
    )
    cleanup_cb()
    fake_client.files.delete.assert_called_once_with(name="files/abc123")


def test_analyze_sync_rejects_oversized_file(client, monkeypatch):
    monkeypatch.setattr(main, "MAX_FILE_SIZE", 10)
    response = client.post(
        "/analyze-sync",
        files={"file": ("big.mp3", b"01234567890", "audio/mpeg")},
    )
    assert response.status_code == 400
    assert "过大" in response.json()["detail"]


def test_parse_detailed_json_strips_markdown_fences():
    fenced = """```json
    {
      "pitch": "音准 8/10",
      "timing": "节奏 8/10",
      "breath": "气息 7/10",
      "expression": "情感 8/10",
      "technique": "技巧 7/10",
      "improvements": "建议"
    }
    ```"""
    parsed = model._parse_detailed_json(fenced)
    assert parsed["pitch"] == "音准 8/10"
    assert set(parsed.keys()) == {
        "pitch",
        "timing",
        "breath",
        "expression",
        "technique",
        "improvements",
    }


def test_unified_sanitizes_timestamps_and_scores():
    raw = {
        "overall_score": 11.5,
        "summary": "整体表现稳定。",
        "scores": {
            "pitch": 7.46,
            "timing": 8.0,
            "breath": 6.2,
            "tone": 7.8,
            "expression": 7.1,
            "technique": 6.9,
        },
        "timestamps": [
            {
                "start_sec": 5.0,
                "end_sec": 12.0,
                "dimension": "pitch",
                "label": "句尾略偏低",
                "detail": "尾音气息减弱导致音高微掉。",
                "type": "issue",
            },
            {
                "start_sec": 1.0,
                "end_sec": 2.5,
                "dimension": "tone",
                "label": "起音共鸣饱满",
                "detail": "中音区音色透亮自然。",
                "type": "highlight",
            },
        ],
        "aspects": {
            "pitch": "音准精讲",
            "timing": "节奏精讲",
            "breath": "气息精讲",
            "tone": "音色精讲",
            "expression": "情感精讲",
            "technique": "技巧精讲",
        },
        "practice_plan": {
            "top_priorities": ["稳定长音尾音", "提前换气"],
            "exercises": [
                {
                    "name": "唇颤音音阶",
                    "target": "气息支撑",
                    "duration": "每天 3 分钟",
                    "steps": "放松双唇吹出均匀气泡，沿五度音阶上行。",
                }
            ],
        },
    }
    sanitized = model._sanitize_unified_payload(raw, duration_sec=8.0)
    assert sanitized["overall_score"] == 10.0
    assert sanitized["scores"]["pitch"] == 7.5
    assert sanitized["timestamps"][0]["start_sec"] == 1.0
    assert sanitized["timestamps"][1]["end_sec"] == 8.0


def test_analyze_stream_emits_sse_events_and_cleans_up(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key")
    before_files = set(main.UPLOAD_DIR.iterdir())

    unified_json = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.4,
      "summary": "音色清亮，句尾气息支撑可再加强。",
      "scores": {"pitch": 7.2, "timing": 7.8, "breath": 6.5, "tone": 8.0, "expression": 7.5, "technique": 7.2},
      "timestamps": [
        {"start_sec": 1.0, "end_sec": 3.0, "dimension": "tone", "label": "中音区明亮", "detail": "起音清晰。", "type": "highlight"},
        {"start_sec": 5.5, "end_sec": 7.5, "dimension": "breath", "label": "尾音略松", "detail": "长音后半段气不足。", "type": "issue"}
      ],
      "aspects": {
        "pitch": "音准整体可控。",
        "timing": "节奏稳健。",
        "breath": "句尾支撑偏弱。",
        "tone": "音色自然透亮。",
        "expression": "强弱对比适中。",
        "technique": "无明显喉部挤卡。"
      },
      "practice_plan": {
        "top_priorities": ["加强长音尾音气息", "起音直接到位"],
        "exercises": [
          {"name": "嘶音长气练习", "target": "长句气息续航", "duration": "每天 3 组", "steps": "吸气到肋骨两侧，均匀发 si 声维持 15 秒。"}
        ]
      }
    }"""

    def fake_stream(*args, **kwargs):
        step = 120
        for idx in range(0, len(unified_json), step):
            yield unified_json[idx : idx + step]

    acoustic = '{"duration_sec": 8.0, "min_note": "D4", "max_note": "A4", "voiced_ratio": 0.82}'
    with patch.object(model, "_stream_gemini_text", side_effect=fake_stream):
        response = client.post(
            "/analyze-stream",
            files={"file": ("demo.wav", b"RIFFfakewav", "audio/wav")},
            data={"acoustic_summary": acoustic},
        )

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")

    events = []
    current_event = None
    for line in response.text.splitlines():
        if line.startswith("event: "):
            current_event = line[7:].strip()
        elif line.startswith("data: "):
            events.append((current_event, json.loads(line[6:])))

    event_names = [name for name, _ in events]
    assert "stage" in event_names
    assert "progress" in event_names
    assert event_names[-1] == "result"

    result_payload = events[-1][1]
    assert result_payload["type"] == "unified"
    assert result_payload["model"] == "gemini-3.8-flash"
    assert result_payload["audio_file"] == "demo.wav"
    assert result_payload["overall_score"] == 7.4
    assert len(result_payload["timestamps"]) == 2
    assert set(main.UPLOAD_DIR.iterdir()) == before_files


def test_unified_non_singing_gate_allows_null_scores():
    raw = {
        "is_valid_singing": False,
        "audio_category": "speech",
        "rejection_reason": "这段音频为普通口语朗读，请录一段 15 秒副歌清唱。",
        "overall_score": None,
        "summary": "普通说话音频。",
        "scores": None,
        "timestamps": [],
        "aspects": None,
        "practice_plan": None,
    }
    sanitized = model._sanitize_unified_payload(raw, duration_sec=5.0)
    assert sanitized["is_valid_singing"] is False
    assert sanitized["audio_category"] == "speech"
    assert "朗读" in sanitized["rejection_reason"]
    assert sanitized["overall_score"] is None
    assert sanitized["scores"] is None
    assert sanitized["timestamps"] == []


def test_unified_valid_singing_requires_scores_and_aspects():
    raw = {
        "is_valid_singing": True,
        "audio_category": "singing",
        "summary": "残缺 JSON 测试",
        "overall_score": None,
        "scores": None,
    }
    with pytest.raises(ValueError):
        model._sanitize_unified_payload(raw, duration_sec=6.0)


def test_format_acoustic_context_handles_accompaniment_suspected():
    ctx = prompts.format_acoustic_context(
        {
            "duration_sec": 24.5,
            "accompaniment_suspected": True,
            "dynamic_range_db": 11.2,
            "min_note": "C2",
            "max_note": "C6",
            "timeline": [{"t_start": 0, "t_end": 2, "avg_note": "C2"}],
        }
    )
    assert "24.50 秒" in ctx
    assert "伴奏" in ctx
    assert "C2 ~ C6" not in ctx
    assert "分段声学走势" not in ctx


def test_analyze_stream_retries_on_transient_upstream_error(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key")
    monkeypatch.setattr(model.time, "sleep", lambda _: None)

    valid_json = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.6,
      "summary": "音准较稳。",
      "scores": {"pitch": 7.6, "timing": 7.5, "breath": 7.2, "tone": 7.8, "expression": 7.4, "technique": 7.5},
      "timestamps": [],
      "aspects": {"pitch": "稳", "timing": "稳", "breath": "稳", "tone": "亮", "expression": "好", "technique": "自然"},
      "practice_plan": {"top_priorities": ["继续巩固"], "exercises": []}
    }"""

    calls = {"count": 0}

    def flaky_stream(*args, **kwargs):
        calls["count"] += 1
        if calls["count"] == 1:
            raise model.ModelServiceError("Gemini 服务返回 503：busy")
        yield valid_json

    with patch.object(model, "_stream_gemini_text", side_effect=flaky_stream):
        response = client.post(
            "/analyze-stream",
            files={"file": ("retry.wav", b"RIFFfakewav", "audio/wav")},
        )

    assert response.status_code == 200
    assert calls["count"] == 2
    assert '"stage": "retrying"' in response.text
    assert "event: result" in response.text


def test_analyze_stream_recovers_via_sync_fallback_on_malformed_json(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key")

    def broken_stream(*args, **kwargs):
        yield '{"is_valid_singing": true, "overall_score": '

    recovered = {
        "type": "unified",
        "audio_file": "recover.wav",
        "model": "gemini-3.8-flash",
        "is_valid_singing": True,
        "audio_category": "singing",
        "rejection_reason": "",
        "overall_score": 7.1,
        "summary": "兜底恢复成功。",
        "scores": {"pitch": 7.0, "timing": 7.2, "breath": 7.0, "tone": 7.2, "expression": 7.1, "technique": 7.0},
        "timestamps": [],
        "aspects": {"pitch": "a", "timing": "b", "breath": "c", "tone": "d", "expression": "e", "technique": "f"},
        "practice_plan": {"top_priorities": [], "exercises": []},
    }

    with patch.object(model, "_stream_gemini_text", side_effect=broken_stream), patch.object(
        model, "run_unified_critique", return_value=recovered
    ) as fallback:
        response = client.post(
            "/analyze-stream",
            files={"file": ("recover.wav", b"RIFFfakewav", "audio/wav")},
        )

    assert response.status_code == 200
    fallback.assert_called_once()
    assert '"stage": "recovering"' in response.text
    assert "兜底恢复成功" in response.text


def test_rate_limiter_enforces_per_minute_limit(client, monkeypatch):
    monkeypatch.setenv("RATE_LIMIT_PER_MINUTE", "2")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key-123")

    fake_response = MagicMock()
    fake_response.text = "## 1. 音准\n良好"
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = fake_response

    with patch.object(model, "_get_client", return_value=fake_client):
        r1 = client.post("/analyze-sync?analysis_type=comprehensive", files={"file": ("a.wav", b"123", "audio/wav")})
        r2 = client.post("/analyze-sync?analysis_type=comprehensive", files={"file": ("a.wav", b"123", "audio/wav")})
        r3 = client.post("/analyze-sync?analysis_type=comprehensive", files={"file": ("a.wav", b"123", "audio/wav")})

    assert r1.status_code == 200
    assert r2.status_code == 200
    assert r3.status_code == 429
    assert "频繁" in r3.json()["detail"]


def test_legacy_upload_endpoint_removed(client):
    response = client.post("/upload", files={"file": ("a.wav", b"123", "audio/wav")})
    assert response.status_code in (404, 405)


def test_health_exposes_gemini_upload_limit(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    r_gem = client.get("/health")
    status = r_gem.json()["model_status"]
    assert status["mode"] == "gemini"
    assert status["provider"] == "google-genai"
    assert status["max_file_size_bytes"] == model.GEMINI_MAX_UPLOAD_BYTES


def test_format_singing_context_injects_style_and_focus_calibration():
    ctx = prompts.format_singing_context(
        {
            "source_type": "accompanied",
            "style": "breathy_ballad",
            "focus_goal": "high_notes",
        }
    )
    assert "带伴奏演唱" in ctx
    assert "风格化的柔和气声表达" in ctx
    assert "高音挤卡" in ctx


def test_format_baseline_context_injects_retake_anchor_and_priorities():
    ctx = prompts.format_baseline_context(
        {
            "audio_file": "take1.wav",
            "overall_score": 6.8,
            "scores": {"pitch": 6.5, "breath": 6.2},
            "duration_sec": 22.5,
            "vocal_range": "D4–A4",
            "pitch_stability_cents": 38,
            "top_priorities": ["句尾掉音准", "高音喉位偏紧"],
        }
    )
    assert "take1.wav" in ctx
    assert "6.8 / 10" in ctx
    assert "句尾掉音准" in ctx
    assert "retake_comparison" in ctx


def test_sanitize_unified_payload_normalizes_retake_comparison():
    raw = {
        "is_valid_singing": True,
        "overall_score": 7.6,
        "summary": "较上次更稳。",
        "scores": {"pitch": 7.5, "timing": 7.8, "breath": 7.2, "tone": 7.7, "expression": 7.5, "technique": 7.4},
        "timestamps": [],
        "aspects": {"pitch": "a", "timing": "b", "breath": "c", "tone": "d", "expression": "e", "technique": "f"},
        "practice_plan": {"top_priorities": ["巩固尾音"], "exercises": []},
        "retake_comparison": {
            "overall_verdict": "长音稳定性有明显改善。",
            "items": [
                {"priority": "句尾掉音准", "status": "improved", "evidence": "尾音不再下滑"},
                {"priority": "高音喉位偏紧", "status": "invalid_tag", "evidence": "变化不大"},
            ],
        },
    }
    sanitized = model._sanitize_unified_payload(raw, duration_sec=12.0)
    assert sanitized["retake_comparison"]["overall_verdict"] == "长音稳定性有明显改善。"
    assert sanitized["retake_comparison"]["items"][0]["status"] == "improved"
    assert sanitized["retake_comparison"]["items"][1]["status"] == "unchanged"


def test_extract_partial_unified_fields_progressive_stream():
    prefix_with_scores = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.8,
      "summary": "中音区温暖自然。",
      "scores": {"pitch": 7.6, "timing": 8.0, "breath": 7.2, "tone": 8.2, "expression": 7.7, "technique": 7.5},
      "timestamps": [
        {"start_sec": 1.0, "end_sec": 3.0"""

    partial1 = model._extract_partial_unified_fields(prefix_with_scores, duration_sec=10.0)
    assert partial1 is not None
    assert partial1["overall_score"] == 7.8
    assert partial1["scores"]["tone"] == 8.2
    assert "timestamps" not in partial1

    prefix_with_timestamps = (
        prefix_with_scores
        + """, "dimension": "tone", "label": "中音通透", "detail": "共鸣均衡", "type": "highlight"}
      ],
      "aspects": {"pitch": "正在生成"""
    )
    partial2 = model._extract_partial_unified_fields(prefix_with_timestamps, duration_sec=10.0)
    assert partial2 is not None
    assert len(partial2["timestamps"]) == 1
    assert partial2["timestamps"][0]["label"] == "中音通透"

    rejected_prefix = '{"is_valid_singing": false, "audio_category": "speech", "summary": "纯朗读"}'
    assert model._extract_partial_unified_fields(rejected_prefix, duration_sec=5.0) is None


def test_analyze_stream_emits_partial_radar_and_retake_comparison(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key")

    unified_json = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.8,
      "summary": "复测明显更稳，长音尾音托住了。",
      "scores": {"pitch": 7.7, "timing": 7.9, "breath": 7.5, "tone": 8.1, "expression": 7.6, "technique": 7.7},
      "timestamps": [
        {"start_sec": 1.0, "end_sec": 3.0, "dimension": "breath", "label": "尾音托举稳定", "detail": "气息支撑比上次更匀称。", "type": "highlight"}
      ],
      "aspects": {
        "pitch": "音准稳健。",
        "timing": "节拍准确。",
        "breath": "长音续航改善。",
        "tone": "音色自然。",
        "expression": "动态起伏自然。",
        "technique": "发声放松。"
      },
      "practice_plan": {
        "top_priorities": ["继续拓展高音共鸣"],
        "exercises": [
          {"name": "哼鸣滑音", "target": "头腔共鸣", "duration": "每天 3 分钟", "steps": "轻闭双唇做五度滑音。"}
        ]
      },
      "retake_comparison": {
        "overall_verdict": "上次最突出的尾音气息问题已有清晰改善。",
        "items": [
          {"priority": "加强长音尾音气息", "status": "improved", "evidence": "第 1–3 秒长音收尾平稳不掉高。"}
        ]
      }
    }"""

    captured_prompts = []

    def fake_stream(audio_path, prompt, **kwargs):
        captured_prompts.append(prompt)
        step = 90
        for idx in range(0, len(unified_json), step):
            yield unified_json[idx : idx + step]

    with patch.object(model, "_stream_gemini_text", side_effect=fake_stream):
        response = client.post(
            "/analyze-stream",
            files={"file": ("take2.wav", b"RIFFfakewav", "audio/wav")},
            data={
                "acoustic_summary": '{"duration_sec": 8.0, "min_note": "D4", "max_note": "A4"}',
                "singing_context": '{"source_type": "acappella", "style": "breathy_ballad", "focus_goal": "breath"}',
                "baseline_context": '{"audio_file": "take1.wav", "overall_score": 7.1, "top_priorities": ["加强长音尾音气息"]}',
            },
        )

    assert response.status_code == 200
    assert captured_prompts
    assert "风格化的柔和气声表达" in captured_prompts[0]
    assert "take1.wav" in captured_prompts[0]
    assert "加强长音尾音气息" in captured_prompts[0]

    events = []
    cur_ev = None
    for line in response.text.splitlines():
        if line.startswith("event: "):
            cur_ev = line[7:].strip()
        elif line.startswith("data: "):
            events.append((cur_ev, json.loads(line[6:])))

    event_names = [name for name, _ in events]
    assert "partial" in event_names
    assert event_names.index("partial") < event_names.index("result")

    partial_events = [data for name, data in events if name == "partial"]
    assert any("scores" in p for p in partial_events)
    assert any("timestamps" in p and len(p["timestamps"]) == 1 for p in partial_events)

    final_result = events[-1][1]
    assert final_result["model"] == "gemini-3.8-flash"
    assert final_result["retake_comparison"]["items"][0]["status"] == "improved"


def test_feedback_submission_and_stats_aggregation(client, tmp_path, monkeypatch):
    log_file = tmp_path / "feedback.jsonl"
    monkeypatch.setattr(main, "FEEDBACK_LOG_PATH", log_file)

    r1 = client.post(
        "/feedback",
        json={
            "diagnosis_id": "diag-1",
            "target_type": "report",
            "target_label": "overall",
            "rating": "helpful",
            "model": "gemini-3.8-flash",
            "overall_score": 7.8,
        },
    )
    assert r1.status_code == 200
    assert r1.json()["status"] == "recorded"

    r2 = client.post(
        "/feedback",
        json={
            "diagnosis_id": "diag-2",
            "target_type": "timestamp",
            "target_label": "00:02-00:05 起音偏低",
            "rating": "inaccurate",
            "reason": "timestamp_off",
        },
    )
    assert r2.status_code == 200

    stats = client.get("/feedback/stats")
    assert stats.status_code == 200
    data = stats.json()
    assert data["total"] == 2
    assert data["helpful"] == 1
    assert data["inaccurate"] == 1
    assert data["helpful_rate"] == 0.5
    assert data["reason_counts"]["timestamp_off"] == 1


def test_feedback_rejects_invalid_rating_or_target(client, tmp_path, monkeypatch):
    monkeypatch.setattr(main, "FEEDBACK_LOG_PATH", tmp_path / "fb.jsonl")
    r_bad_target = client.post("/feedback", json={"target_type": "unknown", "rating": "helpful"})
    assert r_bad_target.status_code == 400
    r_bad_rating = client.post("/feedback", json={"target_type": "report", "rating": "meh"})
    assert r_bad_rating.status_code == 400


def test_eval_harness_dry_run_and_metric_aggregation():
    evals_dir = BACKEND_DIR / "evals"
    if str(evals_dir) not in sys.path:
        sys.path.insert(0, str(evals_dir))
    import run_eval  # noqa: E402

    report = run_eval.run_eval_suite(evals_dir / "dataset.example.json", dry_run=True)
    assert report["provider"] == "gemini"
    assert report["model"] == "gemini-3.8-flash"
    assert report["metrics"]["total_cases"] == 3
    assert report["metrics"]["schema_pass_rate"] == 1.0
    assert report["metrics"]["valid_gate_accuracy"] == 1.0
    assert report["metrics"]["timestamp_in_bounds_rate"] == 1.0
    assert report["metrics"]["score_repeat_max_spread"] == 0.0

    custom = run_eval.aggregate_metrics(
        [
            {
                "runs": [
                    {
                        "latency_sec": 12.0,
                        "evaluation": {
                            "gate_ok": True,
                            "actual_valid_singing": True,
                            "timestamps_in_bounds": True,
                            "overall_score": 7.2,
                        },
                    },
                    {
                        "latency_sec": 14.0,
                        "evaluation": {
                            "gate_ok": True,
                            "actual_valid_singing": True,
                            "timestamps_in_bounds": True,
                            "overall_score": 7.5,
                        },
                    },
                ]
            }
        ]
    )
    assert custom["score_repeat_max_spread"] == 0.3
    assert custom["avg_latency_sec"] == 13.0


def test_health_reports_gemini_primary_and_qwen_fallback_status(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-qwen-fallback")
    monkeypatch.setenv("ENABLE_QWEN_FALLBACK", "true")

    r = client.get("/health")
    status = r.json()["model_status"]
    assert status["model"] == "gemini-3.8-flash"
    assert status["primary_configured"] is True
    assert status["fallback_model"] == "qwen3.8-omni-flash"
    assert status["fallback_configured"] is True


def test_analyze_stream_falls_back_to_qwen_on_gemini_503(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-qwen-fallback")
    monkeypatch.setenv("ENABLE_QWEN_FALLBACK", "true")
    monkeypatch.setattr(model.time, "sleep", lambda _: None)

    qwen_json = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.5,
      "summary": "千问备用引擎接管完成，音色自然。",
      "scores": {"pitch": 7.4, "timing": 7.6, "breath": 7.2, "tone": 7.8, "expression": 7.5, "technique": 7.4},
      "timestamps": [
        {"start_sec": 1.0, "end_sec": 3.0, "dimension": "tone", "label": "音色明亮", "detail": "中音通透。", "type": "highlight"}
      ],
      "aspects": {"pitch": "稳", "timing": "稳", "breath": "稳", "tone": "亮", "expression": "自然", "technique": "放松"},
      "practice_plan": {"top_priorities": ["继续保持"], "exercises": []}
    }"""

    def always_503(*args, **kwargs):
        raise model.ModelServiceError("Gemini 服务返回 503：high demand")

    def fake_qwen_stream(*args, **kwargs):
        step = 100
        for idx in range(0, len(qwen_json), step):
            yield qwen_json[idx : idx + step]

    with patch.object(model, "_stream_gemini_text", side_effect=always_503) as g_mock, patch.object(
        model, "_stream_qwen_fallback_text", side_effect=fake_qwen_stream
    ) as q_mock:
        response = client.post(
            "/analyze-stream",
            files={"file": ("fb.wav", b"RIFFfakewav", "audio/wav")},
            data={"acoustic_summary": '{"duration_sec": 8.0}'},
        )

    assert response.status_code == 200
    assert g_mock.call_count == 2  # initial + 1 retry before fallback
    assert q_mock.call_count == 1

    events = []
    cur_ev = None
    for line in response.text.splitlines():
        if line.startswith("event: "):
            cur_ev = line[7:].strip()
        elif line.startswith("data: "):
            events.append((cur_ev, json.loads(line[6:])))

    stages = [d.get("stage") for ev, d in events if ev == "stage"]
    assert "retrying" in stages
    assert "fallback" in stages
    assert any(ev == "partial" for ev, _ in events)

    final_res = events[-1][1]
    assert final_res["model"] == "qwen3.8-omni-flash"
    assert final_res["primary_model"] == "gemini-3.8-flash"
    assert final_res["fallback_used"] is True
    assert "高负载" in final_res["fallback_reason"]


def test_analyze_stream_falls_back_to_qwen_on_gemini_timeout(client, monkeypatch):
    import httpx

    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-qwen-fallback")
    monkeypatch.setattr(model.time, "sleep", lambda _: None)

    qwen_json = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.3,
      "summary": "超时自动切换千问完成。",
      "scores": {"pitch": 7.3, "timing": 7.3, "breath": 7.2, "tone": 7.4, "expression": 7.3, "technique": 7.3},
      "timestamps": [],
      "aspects": {"pitch": "a", "timing": "b", "breath": "c", "tone": "d", "expression": "e", "technique": "f"},
      "practice_plan": {"top_priorities": [], "exercises": []}
    }"""

    def always_timeout(*args, **kwargs):
        raise httpx.ReadTimeout("timed out")

    with patch.object(model, "_stream_gemini_text", side_effect=always_timeout), patch.object(
        model, "_stream_qwen_fallback_text", side_effect=lambda *a, **k: iter([qwen_json])
    ):
        response = client.post(
            "/analyze-stream",
            files={"file": ("timeout.wav", b"RIFFfakewav", "audio/wav")},
        )

    assert response.status_code == 200
    assert '"stage": "fallback"' in response.text
    assert '"fallback_used": true' in response.text


def test_analyze_sync_falls_back_to_qwen_on_gemini_503(client, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "sk-qwen-fallback")

    qwen_json = """{
      "is_valid_singing": true,
      "audio_category": "singing",
      "rejection_reason": "",
      "overall_score": 7.7,
      "summary": "同步接口自动降级成功。",
      "scores": {"pitch": 7.7, "timing": 7.7, "breath": 7.5, "tone": 7.8, "expression": 7.7, "technique": 7.6},
      "timestamps": [],
      "aspects": {"pitch": "a", "timing": "b", "breath": "c", "tone": "d", "expression": "e", "technique": "f"},
      "practice_plan": {"top_priorities": [], "exercises": []}
    }"""

    with patch.object(
        model, "_run_unified_gemini", side_effect=model.ModelServiceError("Gemini 返回 503")
    ), patch.object(model, "_call_qwen_fallback", return_value=qwen_json):
        response = client.post(
            "/analyze-sync",
            files={"file": ("sync_fb.wav", b"RIFFfakewav", "audio/wav")},
        )

    assert response.status_code == 200
    payload = response.json()
    assert payload["fallback_used"] is True
    assert payload["model"] == "qwen3.8-omni-flash"
    assert payload["overall_score"] == 7.7


def test_qwen_fallback_rejects_over_7mb_with_trim_hint(tmp_path, monkeypatch):
    big = tmp_path / "big.wav"
    big.write_bytes(b"0" * 64)
    monkeypatch.setattr(model, "QWEN_INLINE_AUDIO_LIMIT_BYTES", 32)
    with pytest.raises(model.ModelServiceError) as exc_info:
        model._build_qwen_fallback_payload(str(big), "prompt")
    assert "裁剪副歌片段" in str(exc_info.value)
