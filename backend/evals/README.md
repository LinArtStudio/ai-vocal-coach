# Vocal Coach AI 离线评测套件（Evals）

每次改动 Prompt 或调整 Gemini 3.8 Flash 模型参数之前，运行此脚本获取客观回归指标，避免仅凭单次听感盲调。

## 核心验收指标

1. **Schema 一次通过率（`schema_pass_rate`）**：目标 `100%`
2. **非歌唱门控准确率（`valid_gate_accuracy`）**：普通说话、纯伴奏、过短噪音必须拒识；有效歌唱必须放行，目标 `>= 95%`
3. **时间戳零越界率（`timestamp_in_bounds_rate`）**：所有锚点满足 `0 <= start_sec < end_sec <= duration_sec`，目标 `100%`
4. **同音频重复打分最大极差（`score_repeat_max_spread`）**：同一条音频连续跑 2–3 次的综合分极差，目标 `<= 0.40`
5. **核心缺陷关键词召回率（`keyword_recall_rate`）**：诊断文本是否覆盖人工标注的核心声乐特征

## 运行方式

```bash
# 1. 零费用干跑（检查样本路径、WAV 时长与聚合逻辑）
backend/.venv/bin/python3 backend/evals/run_eval.py --dry-run

# 2. 真实模型在线评测（使用 backend/.env 中配置的模型）
backend/.venv/bin/python3 backend/evals/run_eval.py --runs 2

# 3. 使用自定义的 20–30 条黄金数据集评测
backend/.venv/bin/python3 backend/evals/run_eval.py --dataset backend/evals/my_golden_set.json --runs 3
```

## 建议扩充样本分布（20–30 条黄金集）

- 清唱正常/跑调/气声/高音挤卡样本：12–16 条
- 带伴奏流行/抒情样本：4–6 条
- 负样本（普通说话朗读、纯伴奏无人声、环境噪声/<2s）：4–6 条
- 同唱段 Take 1 vs Take 2 配对样本：2–3 组
