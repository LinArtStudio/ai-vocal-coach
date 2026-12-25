#!/usr/bin/env python3
"""
Vocal Coach AI 离线质量评测工具（Eval Harness）。

用于量化对比不同 Prompt 或 Gemini 模型版本的核心质量指标：
1. 非歌唱/有效歌唱门控准确率（valid_gate_accuracy）
2. 结构化 Schema 一次通过率（schema_pass_rate）
3. 时间戳零越界率（timestamp_in_bounds_rate）
4. 同音频重复跑分最大极差（score_repeat_max_spread，目标 <= 0.4）
5. 核心听感关键词召回率（keyword_recall_rate）与平均端到端延迟（avg_latency_sec）

用法：
  # 1) 零费用干跑：检查样本路径、WAV 时长与指标聚合逻辑
  backend/.venv/bin/python3 backend/evals/run_eval.py --dry-run

  # 2) 真实在线评测（按 backend/.env 配置调用当前模型）
  backend/.venv/bin/python3 backend/evals/run_eval.py --runs 2
"""

import argparse
import datetime
import json
import sys
import time
import wave
from pathlib import Path
from typing import Dict, List, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
BACKEND_DIR = REPO_ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(BACKEND_DIR / ".env")

import model  # noqa: E402


def probe_wav_duration(path: Path) -> Optional[float]:
    """Read exact duration for WAV files without external dependencies."""
    if path.suffix.lower() != ".wav":
        return None
    try:
        with wave.open(str(path), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            return round(frames / float(rate), 2) if rate > 0 else None
    except Exception:
        return None


def _collect_searchable_text(result: dict) -> str:
    parts = [
        str(result.get("summary") or ""),
        str(result.get("rejection_reason") or ""),
    ]
    aspects = result.get("aspects")
    if isinstance(aspects, dict):
        parts.extend(str(v) for v in aspects.values())
    for ts in result.get("timestamps") or []:
        if isinstance(ts, dict):
            parts.append(str(ts.get("label") or ""))
            parts.append(str(ts.get("detail") or ""))
    plan = result.get("practice_plan")
    if isinstance(plan, dict):
        parts.extend(str(p) for p in plan.get("top_priorities") or [])
        for ex in plan.get("exercises") or []:
            if isinstance(ex, dict):
                parts.append(str(ex.get("name") or ""))
                parts.append(str(ex.get("target") or ""))
                parts.append(str(ex.get("steps") or ""))
    return "\n".join(parts)


def evaluate_run_result(case: dict, result: dict, duration_sec: Optional[float]) -> dict:
    """Score a single model run against objective quality checks."""
    expected_valid = bool(case.get("expected_valid_singing", True))
    actual_valid = bool(result.get("is_valid_singing", True))
    gate_ok = actual_valid == expected_valid

    timestamps = result.get("timestamps") or []
    ts_in_bounds = True
    if duration_sec is not None:
        for ts in timestamps:
            s = ts.get("start_sec", -1)
            e = ts.get("end_sec", -1)
            if not (0 <= s < e <= duration_sec + 0.05):
                ts_in_bounds = False
                break

    keywords = case.get("expected_keywords_any") or []
    keyword_hit: Optional[bool] = None
    if keywords and expected_valid and actual_valid:
        corpus = _collect_searchable_text(result)
        keyword_hit = any(kw in corpus for kw in keywords)

    return {
        "gate_ok": gate_ok,
        "actual_valid_singing": actual_valid,
        "actual_category": result.get("audio_category"),
        "overall_score": result.get("overall_score"),
        "scores": result.get("scores"),
        "timestamp_count": len(timestamps),
        "timestamps_in_bounds": ts_in_bounds,
        "keyword_hit": keyword_hit,
    }


def aggregate_metrics(case_reports: List[dict]) -> dict:
    """Aggregate per-case run reports into top-level AI PM scorecard metrics."""
    total_runs = 0
    schema_ok_runs = 0
    gate_ok_runs = 0
    ts_checked_runs = 0
    ts_ok_runs = 0
    kw_checked_runs = 0
    kw_hit_runs = 0
    latencies: List[float] = []
    spreads: List[float] = []

    for rep in case_reports:
        scores_for_case: List[float] = []
        for run in rep.get("runs") or []:
            total_runs += 1
            if run.get("error"):
                continue
            schema_ok_runs += 1
            if isinstance(run.get("latency_sec"), (int, float)):
                latencies.append(float(run["latency_sec"]))
            ev = run.get("evaluation") or {}
            if ev.get("gate_ok"):
                gate_ok_runs += 1
            if ev.get("actual_valid_singing"):
                ts_checked_runs += 1
                if ev.get("timestamps_in_bounds"):
                    ts_ok_runs += 1
            if ev.get("keyword_hit") is not None:
                kw_checked_runs += 1
                if ev["keyword_hit"]:
                    kw_hit_runs += 1
            if isinstance(ev.get("overall_score"), (int, float)):
                scores_for_case.append(float(ev["overall_score"]))

        if len(scores_for_case) >= 2:
            spreads.append(round(max(scores_for_case) - min(scores_for_case), 2))

    return {
        "total_cases": len(case_reports),
        "total_runs": total_runs,
        "schema_pass_rate": round(schema_ok_runs / total_runs, 3) if total_runs else 0.0,
        "valid_gate_accuracy": round(gate_ok_runs / schema_ok_runs, 3) if schema_ok_runs else 0.0,
        "timestamp_in_bounds_rate": round(ts_ok_runs / ts_checked_runs, 3) if ts_checked_runs else None,
        "keyword_recall_rate": round(kw_hit_runs / kw_checked_runs, 3) if kw_checked_runs else None,
        "score_repeat_max_spread": max(spreads) if spreads else None,
        "score_repeat_avg_spread": round(sum(spreads) / len(spreads), 2) if spreads else None,
        "avg_latency_sec": round(sum(latencies) / len(latencies), 2) if latencies else None,
    }


def run_eval_suite(
    dataset_path: Path,
    override_runs: Optional[int] = None,
    dry_run: bool = False,
) -> dict:
    """Execute the eval dataset (live or dry-run) and return full structured report."""
    dataset = json.loads(dataset_path.read_text(encoding="utf-8"))
    cases = dataset.get("cases") or []
    status = model.check_model_status()

    case_reports = []
    for case in cases:
        rel_audio = case["audio_path"]
        audio_path = (REPO_ROOT / rel_audio).resolve()
        if not audio_path.exists():
            case_reports.append(
                {
                    "id": case["id"],
                    "audio_path": rel_audio,
                    "error": f"音频文件不存在：{audio_path}",
                    "runs": [{"error": f"missing file: {rel_audio}"}],
                }
            )
            continue

        duration_sec = case.get("duration_sec") or probe_wav_duration(audio_path)
        repeat_runs = max(1, int(override_runs or case.get("repeat_runs") or 1))
        acoustic_summary = {"duration_sec": duration_sec} if duration_sec else None
        singing_context = case.get("singing_context")

        runs = []
        for idx in range(repeat_runs):
            if dry_run:
                fake_valid = bool(case.get("expected_valid_singing", True))
                mock_result = {
                    "is_valid_singing": fake_valid,
                    "audio_category": case.get("expected_category", "singing" if fake_valid else "noise_or_too_short"),
                    "overall_score": 7.4 if fake_valid else None,
                    "summary": " ".join(case.get("expected_keywords_any") or ["dry-run"]),
                    "timestamps": (
                        [{"start_sec": 0.5, "end_sec": min(2.5, duration_sec or 2.5), "label": "mock", "detail": "ok"}]
                        if fake_valid
                        else []
                    ),
                }
                runs.append(
                    {
                        "run_index": idx + 1,
                        "latency_sec": 0.0,
                        "evaluation": evaluate_run_result(case, mock_result, duration_sec),
                    }
                )
                continue

            t0 = time.perf_counter()
            try:
                result = model.run_unified_critique(
                    str(audio_path),
                    acoustic_summary=acoustic_summary,
                    singing_context=singing_context,
                )
                latency = round(time.perf_counter() - t0, 2)
                runs.append(
                    {
                        "run_index": idx + 1,
                        "latency_sec": latency,
                        "evaluation": evaluate_run_result(case, result, duration_sec),
                    }
                )
            except Exception as exc:
                runs.append(
                    {
                        "run_index": idx + 1,
                        "latency_sec": round(time.perf_counter() - t0, 2),
                        "error": str(exc),
                    }
                )

        case_reports.append(
            {
                "id": case["id"],
                "audio_path": rel_audio,
                "duration_sec": duration_sec,
                "expected_valid_singing": bool(case.get("expected_valid_singing", True)),
                "runs": runs,
            }
        )

    return {
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "dataset": dataset.get("name") or dataset_path.name,
        "dry_run": dry_run,
        "provider": status.get("mode"),
        "model": status.get("model"),
        "metrics": aggregate_metrics(case_reports),
        "cases": case_reports,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Vocal Coach AI 离线评测脚本")
    parser.add_argument(
        "--dataset",
        type=Path,
        default=Path(__file__).resolve().parent / "dataset.example.json",
        help="评测集 JSON 路径",
    )
    parser.add_argument(
        "--runs",
        type=int,
        default=None,
        help="覆盖每条样本的重复运行次数（用于测量同音频评分方差）",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="仅校验样本路径、时长与指标聚合逻辑，不调用真实大模型 API",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=None,
        help="自定义报告输出路径（默认写入 backend/evals/reports/）",
    )
    args = parser.parse_args()

    report = run_eval_suite(args.dataset, override_runs=args.runs, dry_run=args.dry_run)
    metrics = report["metrics"]

    print("=" * 60)
    print(f"Vocal Coach AI Eval ({'DRY-RUN' if args.dry_run else report['model']})")
    print("=" * 60)
    print(f"Dataset                 : {report['dataset']} ({metrics['total_cases']} cases / {metrics['total_runs']} runs)")
    print(f"Schema Pass Rate        : {metrics['schema_pass_rate'] * 100:.1f}%")
    print(f"Valid Gate Accuracy     : {metrics['valid_gate_accuracy'] * 100:.1f}%")
    if metrics["timestamp_in_bounds_rate"] is not None:
        print(f"Timestamp Bounds Rate   : {metrics['timestamp_in_bounds_rate'] * 100:.1f}%")
    if metrics["keyword_recall_rate"] is not None:
        print(f"Keyword Recall Rate     : {metrics['keyword_recall_rate'] * 100:.1f}%")
    if metrics["score_repeat_max_spread"] is not None:
        print(f"Score Repeat Max Spread : {metrics['score_repeat_max_spread']:.2f} (目标 <= 0.40)")
    if metrics["avg_latency_sec"] is not None and not args.dry_run:
        print(f"Avg Latency             : {metrics['avg_latency_sec']:.2f}s")

    if not args.dry_run or args.output:
        out_path = args.output
        if out_path is None:
            stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
            out_dir = Path(__file__).resolve().parent / "reports"
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path = out_dir / f"eval-{stamp}.json"
        else:
            out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"Saved detailed report   : {out_path}")

    return 0 if metrics["schema_pass_rate"] == 1.0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
