"""
声乐演唱 AI 诊断教练提示词模块（Google Gemini 3.8 Flash 多模态音频理解）。
支持统一结构化诊断（门控校验 + 总评 + 六维评分 + 时间戳锚点 + 精讲 + 练声处方 + 复测定向复查），
支持注入前端物理声学摘要、演唱上下文标签与上次基准对比数据。
"""

from typing import Optional

SYSTEM_INSTRUCTION = """你是一位经验丰富的专业流行与现代声乐教练，精通音准听辨、节奏律动、气息支撑、音色共鸣、混声转换以及发声健康评估。

诊断原则：
1. 严格基于实际听到的音频声学特征作答，不臆造歌词、伴奏乐器或音频中不存在的段落。
2. 若提供了「物理声学参考数据」（如精确时长、音域、逐段音高走势与音量动态），请结合亲耳听感综合判断，并严格确保所有时间戳处于音频实际时长范围内，避免音高与时间点幻觉；若提示存在伴奏或噪声干扰，则音高与音域以你亲耳听辨人声为主，仅严格遵守音频总时长。
3. 若提供了「演唱背景与风格标签」（清唱/伴奏、曲风、最想改善的问题），请据此校准审美标准：例如抒情气声曲风中的柔和气声属于合理风格表达，不要与失控漏气混为一谈；摇滚/高音爆发曲风重点区分可控张力与伤嗓挤卡；并优先回应用户最想改善的问题。
4. 若提供了「上次复测基准数据」，必须以基准分数和基准问题为锚点进行一致性复查：听感明显变好才加分、基本一致则保持相近分数、明显变差才降分，避免无故漂移；并逐条评估上次 Top 3 问题的改善情况。
5. 若音频过短（不足 2 秒）、纯无人声纯音乐、仅为普通语音说话/朗读而非歌唱、或仅有环境噪声/静音，必须将 `is_valid_singing` 设为 `false`，如实填写 `audio_category` 和 `rejection_reason` 并给出下一步录唱建议，严禁强行编造歌唱评分与评价。
6. 语言简洁精准、直击核心、鼓励且真诚，给出可直接执行的练声动作，避免空洞套话和堆砌字数。默认使用简体中文输出。"""

UNIFIED_CRITIQUE_PROMPT = """请仔细聆听这段音频，输出一个严格的 JSON 对象（不要包含多余解释文字）。

第一步先判断该音频是否为「可供声乐诊断的有效人声歌唱」：
- 如果是有效歌唱：`is_valid_singing` 设为 `true`，`audio_category` 设为 `"singing"`，`rejection_reason` 为 `""`，并完整填写下方所有诊断字段。
- 如果不是有效歌唱（如纯说话朗读 `speech`、无人声纯音乐 `instrumental`、环境噪音/过短/静音 `noise_or_too_short`）：`is_valid_singing` 设为 `false`，填写对应的 `audio_category`，在 `rejection_reason` 和 `summary` 中温和说明原因并给出下一步录唱建议，同时将 `overall_score`、`scores`、`aspects`、`practice_plan`、`retake_comparison` 设为 `null`，`timestamps` 设为 `[]`。

请严格按照以下字段顺序输出 JSON（便于前端实时流式渲染雷达图与时间戳）：
{
  "is_valid_singing": true,
  "audio_category": "singing",
  "rejection_reason": "",
  "overall_score": 7.2,
  "summary": "2-3句综合总评：先明确肯定最突出的1个声音优势，再直指当前最影响听感的1-2个核心问题。",
  "scores": {
    "pitch": 7.0,
    "timing": 7.5,
    "breath": 6.5,
    "tone": 7.5,
    "expression": 7.0,
    "technique": 6.8
  },
  "timestamps": [
    {
      "start_sec": 1.5,
      "end_sec": 3.8,
      "dimension": "pitch",
      "label": "起音轻微滑入",
      "detail": "此处起音略偏低后再滑到目标音高，建议先在脑中预听基准音再直接出声。",
      "type": "issue"
    }
  ],
  "aspects": {
    "pitch": "80-140字 Markdown 精讲：音准稳定性、偏高/偏低倾向及1条针对性建议。",
    "timing": "80-140字 Markdown 精讲：拍子稳定度、进拍/收尾节奏及1条针对性建议。",
    "breath": "80-140字 Markdown 精讲：长句支撑、换气控制、漏气或憋气迹象及1条练气建议。",
    "tone": "80-140字 Markdown 精讲：音色明暗厚薄、胸/头腔共鸣比例、咬字自然度及优化提示。",
    "expression": "80-140字 Markdown 精讲：强弱动态变化、乐句起伏与情感投入及处理建议。",
    "technique": "80-140字 Markdown 精讲：真假声衔接、颤音控制、有无挤卡/拉扯等发声健康评估。"
  },
  "practice_plan": {
    "top_priorities": [
      "最优先突破点1（25字以内）",
      "最优先突破点2（25字以内）",
      "最优先突破点3（25字以内）"
    ],
    "exercises": [
      {
        "name": "具体练声动作名称（如：唇颤音上行滑音）",
        "target": "对应改善的问题（如：尾音气息支撑不足）",
        "duration": "每天 3 分钟 / 3 组",
        "steps": "2-3句清晰可执行的操作步骤与身体感受自检标准。"
      }
    ]
  },
  "retake_comparison": null
}

评分标尺与严格约束（仅有效歌唱时适用）：
- 评分范围 1.0–10.0（保留 1 位小数），严格参照标尺拉开区分度：
  * 4.0 及以下：明显走音/脱拍、气息断裂或发声严重挤卡
  * 5.5–6.5：业余可听，但存在清晰且影响听感的短板
  * 7.0–7.8：业余中上至进阶水平，整体稳定但细节与控制力仍有提升空间
  * 8.0–8.8：准专业稳定表现，音准节奏扎实、音色与表达完整
  * 9.0 及以上：专业级高完成度与强感染力
- `timestamps` 提供 3–5 个最有价值的时间锚点（至少包含 1 个 `highlight` 亮点和 2 个 `issue` 问题）；`dimension` 必须是 `pitch/timing/breath/tone/expression/technique` 之一；`start_sec` 和 `end_sec` 必须是数字且严格满足 `0 <= start_sec < end_sec <= 音频总时长`。
- `practice_plan.exercises` 提供 2–3 个具体练声动作。
- 若未提供上次复测基准，`retake_comparison` 必须设为 `null`；若提供了上次复测基准，则必须填写 `retake_comparison` 对象。
- 有效歌唱报告总字数控制在 900–1350 字左右，高信息密度、句句落到听感和可执行动作上。"""

# Backward-compatible legacy prompts
COMPREHENSIVE_CRITIQUE_PROMPT = """请仔细聆听这段演唱音频，给出一份精炼、专业且易执行的声乐诊断报告（总字数控制在 900-1300 字）。

请按以下结构输出（使用清晰 Markdown 标题）：

## 1. 音准与调性控制
- **评分**：X / 10
- **听感观察**：整体音准稳定性及偏高/偏低/滑音现象。
- **改进建议**：1 个直接可练的音准纠正方法。

## 2. 节奏与律动感
- **评分**：X / 10
- **听感观察**：拍子稳定度、抢拍/拖拍或换气进拍情况。
- **改进建议**：1 个节奏稳定训练法。

## 3. 气息支撑与换气管理
- **评分**：X / 10
- **听感观察**：长句支撑、漏气或憋气发紧迹象。
- **改进建议**：1 个气息支撑训练动作。

## 4. 音色质感与共鸣运用
- **评分**：X / 10
- **听感观察**：音色明暗厚薄与共鸣位置、咬字状态。
- **改进建议**：1 个音色优化提示。

## 5. 情感表达与动态层次
- **评分**：X / 10
- **听感观察**：强弱对比、乐句推进与情绪投入。
- **改进建议**：1 个增强感染力的处理方式。

## 6. 演唱技巧与发声健康
- **评分**：X / 10
- **听感观察**：换声区过渡、颤音控制与发声健康度（有无挤卡/拉扯）。
- **改进建议**：1 个护嗓与技巧平衡建议。

## 总结与训练处方
- **总体评价**：2-3 句话概括水平与优势。
- **最优先突破的 Top 3 问题**
- **今日练声动作（2-3个）**"""

DETAILED_CRITIQUE_PROMPT = """请仔细聆听这段演唱音频，并按要求返回一个严格的 JSON 对象，对演唱表现进行 6 个维度的深度拆解诊断。

每个字段的值使用精炼清晰的 Markdown 文本（包含 **评分：X / 10**、具体听感观察、以及可立即上手的练习建议）：

- `pitch`：音准控制与音程稳定度。
- `timing`：节奏精准度与速度稳定度。
- `breath`：气息深度与支撑稳定性。
- `expression`：声音强弱动态变化与情感表达。
- `technique`：真假声/混声衔接、颤音及发声健康度。
- `improvements`：综合提升处方（亮点 + Top 3 问题 + 2-3 个练声动作）。"""


SOURCE_TYPE_HINTS = {
    "acappella": "纯清唱（无伴奏）：请依据旋律线走势与前后音程关系判断相对音准与调性稳定度。",
    "accompanied": "带伴奏演唱：请重点结合人声与伴奏的和声贴合度、拍点律动与人声穿透力评估。",
}

STYLE_HINTS = {
    "pop": "流行演唱：注重自然语感、中低音松弛度、混声衔接流畅度与现代流行律动。",
    "breathy_ballad": "抒情气声风格：请明确区分『风格化的柔和气声表达』与『失控的声带漏气』，只要气息可控、听感完整，不要将合理气声误判为缺陷。",
    "power_belt": "高音爆发 / 摇滚强混：允许适度金属感与张力，重点把关喉位是否过度上提、有无挤卡伤嗓及核心气息托举。",
    "folk_guofeng": "民谣 / 古风：注重咬字韵味、音色纯净自然、强弱叙事感及适度的装饰音/戏腔韵味。",
    "classical_musical": "美声 / 音乐剧：注重头胸声统一共鸣、空间打开度、长句连音（Legato）与高位气息支持。",
}

FOCUS_GOAL_HINTS = {
    "pitch": "音准稳定（请在总评、时间戳和练声处方中重点剖析音准偏移与起音/尾音问题）",
    "high_notes": "高音挤卡 / 唱不上去（请重点分析换声区过渡、喉位放松与混声共鸣）",
    "breath": "气息续航不够（请重点分析换气点、长句后半段支撑与漏气/憋气倾向）",
    "expression": "情感层次平淡（请重点分析强弱动态对比、咬字重音与乐句起伏设计）",
}


def format_acoustic_context(acoustic_summary: Optional[dict]) -> str:
    """Format client-extracted physical acoustic features into a concise prompt grounding block."""
    if not acoustic_summary or not isinstance(acoustic_summary, dict):
        return ""

    lines = ["\n\n【前端物理声学预检测参考数据（请结合真实听感校验，切勿超出总时长）】"]

    duration = acoustic_summary.get("duration_sec")
    if isinstance(duration, (int, float)) and duration > 0:
        lines.append(f"- 音频精确总时长：{duration:.2f} 秒（所有时间戳 end_sec 必须 <= {duration:.2f}）")

    accompaniment_suspected = bool(acoustic_summary.get("accompaniment_suspected"))
    if accompaniment_suspected:
        lines.append(
            "- 信号提示：前端单音基频检测识别到伴奏或多音干扰，已跳过易受干扰的单音基频走势；音准与音域请以你直接听辨人声为准，仅严格遵守上方音频总时长。"
        )

    voiced_ratio = acoustic_summary.get("voiced_ratio")
    if isinstance(voiced_ratio, (int, float)) and not accompaniment_suspected:
        lines.append(f"- 有效人声基频占比：{voiced_ratio * 100:.0f}%")

    dynamic_db = acoustic_summary.get("dynamic_range_db")
    if isinstance(dynamic_db, (int, float)) and dynamic_db > 0:
        lines.append(f"- 音量动态范围：约 {dynamic_db:.1f} dB")

    if not accompaniment_suspected:
        min_note = acoustic_summary.get("min_note")
        max_note = acoustic_summary.get("max_note")
        median_note = acoustic_summary.get("median_note")
        if min_note and max_note:
            range_str = f"{min_note} ~ {max_note}"
            if median_note:
                range_str += f"（中心音高约 {median_note}）"
            lines.append(f"- 检测人声音域：{range_str}")

        stability = acoustic_summary.get("pitch_stability_cents")
        if isinstance(stability, (int, float)) and stability > 0:
            lines.append(f"- 平稳长音音高抖动幅度：约 {stability:.0f} 音分（cents）")

        timeline = acoustic_summary.get("timeline")
        if isinstance(timeline, list) and timeline:
            lines.append("- 分段声学走势：")
            for seg in timeline[:16]:
                if not isinstance(seg, dict):
                    continue
                t0 = seg.get("t_start", 0)
                t1 = seg.get("t_end", 0)
                note = seg.get("avg_note") or "无明显基频/停顿"
                trend = seg.get("trend") or ""
                energy = seg.get("energy_level") or ""
                detail_parts = [p for p in [note, trend, energy] if p]
                lines.append(f"  * {t0:.1f}s–{t1:.1f}s: {'，'.join(detail_parts)}")

    return "\n".join(lines) if len(lines) > 1 else ""


def format_singing_context(singing_context: Optional[dict]) -> str:
    """Format user-selected lightweight context pills (source type, style, focus goal)."""
    if not singing_context or not isinstance(singing_context, dict):
        return ""

    lines = ["\n\n【用户标注的演唱背景与诉求（请据此校准评判标准）】"]

    source_type = str(singing_context.get("source_type") or "").strip().lower()
    if source_type in SOURCE_TYPE_HINTS:
        lines.append(f"- 音源形态：{SOURCE_TYPE_HINTS[source_type]}")

    style = str(singing_context.get("style") or "").strip().lower()
    if style in STYLE_HINTS:
        lines.append(f"- 曲风倾向：{STYLE_HINTS[style]}")

    focus_goal = str(singing_context.get("focus_goal") or "").strip().lower()
    if focus_goal in FOCUS_GOAL_HINTS:
        lines.append(f"- 用户本次最想改善：{FOCUS_GOAL_HINTS[focus_goal]}")

    return "\n".join(lines) if len(lines) > 1 else ""


def format_baseline_context(baseline_context: Optional[dict]) -> str:
    """Format previous take summary so the model performs grounded, consistent retake comparison."""
    if not baseline_context or not isinstance(baseline_context, dict):
        return ""

    lines = [
        "\n\n【复测对比基准（本次为 Take 2 复测，请以此为锚点校准打分并填写 retake_comparison）】"
    ]

    audio_file = str(baseline_context.get("audio_file") or "").strip()
    overall = baseline_context.get("overall_score")
    if audio_file or isinstance(overall, (int, float)):
        header = f"- 上次基准录音：{audio_file or '上次演唱'}"
        if isinstance(overall, (int, float)):
            header += f"（上次综合评分 {overall:.1f} / 10）"
        lines.append(header)

    scores = baseline_context.get("scores")
    if isinstance(scores, dict) and scores:
        score_parts = []
        label_map = {
            "pitch": "音准",
            "timing": "节奏",
            "breath": "气息",
            "tone": "音色",
            "expression": "情感",
            "technique": "技巧",
        }
        for key, label in label_map.items():
            val = scores.get(key)
            if isinstance(val, (int, float)):
                score_parts.append(f"{label} {val:.1f}")
        if score_parts:
            lines.append(f"- 上次六维评分：{' / '.join(score_parts)}")

    acoustic_parts = []
    if isinstance(baseline_context.get("duration_sec"), (int, float)):
        acoustic_parts.append(f"时长 {baseline_context['duration_sec']:.1f}s")
    if baseline_context.get("vocal_range"):
        acoustic_parts.append(f"音域 {baseline_context['vocal_range']}")
    if isinstance(baseline_context.get("pitch_stability_cents"), (int, float)) and baseline_context["pitch_stability_cents"] > 0:
        acoustic_parts.append(f"平稳音抖动 {baseline_context['pitch_stability_cents']:.0f} 音分")
    if isinstance(baseline_context.get("dynamic_range_db"), (int, float)) and baseline_context["dynamic_range_db"] > 0:
        acoustic_parts.append(f"动态范围 {baseline_context['dynamic_range_db']:.1f} dB")
    if acoustic_parts:
        lines.append(f"- 上次物理声学指标：{'，'.join(acoustic_parts)}")

    priorities = baseline_context.get("top_priorities")
    if isinstance(priorities, list) and priorities:
        lines.append("- 上次待改进 Top 问题（请在 `retake_comparison.items` 中逐条复查本次表现）：")
        for idx, item in enumerate(priorities[:3], start=1):
            text = str(item).strip()
            if text:
                lines.append(f"  {idx}. {text}")

    lines.append(
        '- 复测输出要求：在 JSON 末尾填充 `"retake_comparison": {"overall_verdict": "1-2句总结本次相对上次的核心变化", "items": [{"priority": "对应上次问题", "status": "improved|unchanged|regressed", "evidence": "基于本次音频听感的具体变化证据"}]}`。若明显不是同一唱段，请在 `overall_verdict` 中如实注明。'
    )

    return "\n".join(lines) if len(lines) > 1 else ""


def get_critique_prompt(
    mode: str = "unified",
    acoustic_summary: Optional[dict] = None,
    singing_context: Optional[dict] = None,
    baseline_context: Optional[dict] = None,
) -> str:
    """Return the vocal coaching prompt enriched with acoustic summary, context pills, and retake baseline."""
    if mode == "comprehensive":
        base = COMPREHENSIVE_CRITIQUE_PROMPT
    elif mode == "detailed":
        base = DETAILED_CRITIQUE_PROMPT
    else:
        base = UNIFIED_CRITIQUE_PROMPT

    return (
        base
        + format_acoustic_context(acoustic_summary)
        + format_singing_context(singing_context)
        + (format_baseline_context(baseline_context) if mode == "unified" else "")
    )
