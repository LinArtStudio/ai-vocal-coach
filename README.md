# Vocal Coach AI（声乐演唱 AI 诊断教练）

基于 **FastAPI + React + Web Audio DSP 预分析 + Google Gemini 3.8 Flash（主引擎）+ 阿里云百炼 Qwen-Omni（自动降级保护）** 打造的轻量化声乐演唱诊断与练声闭环应用。无需本地或云端 GPU 显卡，即可在浏览器完成「录唱/上传 → 1 秒出音高曲线 → 流式 AI 诊断 → 时间戳点听 → 钢琴音阶跟练 → 复测对比进步」。

## 核心特性

- **1 秒物理声学预检测（DSP + LLM 混合架构）**：浏览器端通过修正后的 Web Audio YIN 基频算法（A3–B5 仿真误差 < 4 音分）在 1 秒内绘制实时人声音高轮廓与音量包络，自动识别伴奏干扰，并将高可信时长、音域、平稳长音抖动与逐段走势注入大模型提示词；内置非歌唱/纯音乐/过短音频门控，避免强行胡评。
- **渐进式低延迟 SSE 流式诊断**：`/analyze-stream` 实时推送进度并在流式生成 `scores` 与 `timestamps` 完毕时通过 `partial` 事件提前渲染雷达图、总评与可点击时间锚点，同时内置 429/5xx 自动重连与截断 JSON 兜底恢复。
- **浏览器端副歌裁剪 + 场景胶囊校准**：支持上传最大 50MB 完整歌曲，超长/超限时自动框选能量最高的 30 秒高潮副歌并在浏览器抗混叠编码为 24kHz WAV（30s ≈ 1.4MB）；支持一键勾选音源形态、曲风倾向与最想改善的问题，校准审美标准。
- **诊 → 练 → 测完整闭环**：每条练声处方内置 **Web Audio 钢琴跟练音阶**（按实测音域自动定调、支持升降半音/变速/三种练习模版）与 **跟练倒计时器**；支持本地保存最近 15 次完整报告随时回看，复测时将上次 Top 3 问题与客观声学指标传入模型做 **Take 1 vs Take 2 定向复查**。
- **匿名反馈埋点 & 离线 AI Eval 套件**：支持对报告和单条时间锚点一键反馈准确度（`POST /feedback` 落本地 JSONL），配套 `backend/evals/run_eval.py` 量化回归 Schema 通过率、非歌唱拒识率、时间戳零越界率与同音频打分稳定性。
- **内置 3 段示范声乐音频**：支持无录音一键试听与真实诊断（音频源自 VocalSet，CC BY 4.0）。

## 目录结构

```text
├── backend/
│   ├── main.py              # FastAPI 网关（/health、/analyze-stream SSE、/analyze-sync、/feedback、IP/日配额限流）
│   ├── model.py             # Gemini 3.8 Flash 主引擎 + 千问 Qwen-Omni 自动降级、门控 Schema 与流式 partial 推送
│   ├── prompts.py           # 声乐教练提示词、物理声学摘要、场景胶囊与复测基准注入
│   ├── evals/               # 离线 AI 质量评测脚本（run_eval.py）与黄金样本清单
│   ├── requirements.txt     # 轻量级 Python 依赖
│   ├── .env.example         # 环境变量示例
│   └── tests/               # 29 项后端接口、门控、流式、限流与评测单元测试
└── frontend/
    ├── public/samples/      # 3 个内置示范人声片段（CC BY 4.0）
    └── src/
        ├── App.jsx          # 主流程、副歌裁剪、场景胶囊、SSE 流式消费与复测状态管理
        ├── utils/           # audioEncoder（24kHz 裁剪编码）、pitchAnalyzer（YIN DSP）、toneSynth（钢琴音阶）、historyStore
        ├── data/            # 示范音频清单
        └── components/      # AudioUploader、AudioRecorder、PitchContourChart、RadarChart、PracticeGuideBar、FeedbackDisplay、HistoryDrawer 等
```

## 快速启动（Mac）

### 1. 配置后端环境变量

```bash
cd backend
cp .env.example .env
# 编辑 backend/.env，填入 GEMINI_API_KEY（默认模型 gemini-3.8-flash）
```

### 2. 单端口启动（推荐，前后端共用 8000 端口）

`frontend/dist` 存在时，后端会自动挂载前端页面：

```bash
# 如改动了前端源码，先重新构建
cd frontend && VITE_API_URL=/ npm run build && cd ..

# 启动服务
cd backend
.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000
```

浏览器打开 `http://localhost:8000` 即可使用。

### 3. 前后端分离开发模式

```bash
# 终端 1：启动后端（8000 端口）
cd backend && .venv/bin/uvicorn main:app --host 0.0.0.0 --port 8000 --reload

# 终端 2：启动前端 Vite 开发服（3000 端口，自动代理 /api -> 8000）
cd frontend && npm run dev
```

## 环境变量说明

- `backend/.env`
  - `GEMINI_API_KEY`：Google AI Studio API Key（主引擎必填）
  - `MODEL_NAME`：主引擎模型名，默认 `gemini-3.8-flash`
  - `GEMINI_THINKING_BUDGET`：Gemini 3.8 思考 token 预算，默认 `512`
  - `GEMINI_PRIMARY_TIMEOUT_SEC`：启用降级时主引擎单次超时秒数，默认 `30`
  - `ENABLE_QWEN_FALLBACK`：是否在 Gemini 503/超时后自动降级至千问，默认 `true`
  - `DASHSCOPE_API_KEY`：阿里云百炼 API Key（填写后自动激活千问降级保护）
  - `QWEN_MODEL`：备用千问模型名，默认 `qwen3.8-omni-flash`
  - `QWEN_ENABLE_THINKING`：备用千问是否开启思考链，默认 `false`
  - `QWEN_BASE_URL`：百炼 OpenAI 兼容地址
  - `ALLOWED_ORIGINS`：允许跨源的前端地址列表，英文逗号分隔
  - `RATE_LIMIT_PER_MINUTE`：单 IP 每分钟限流次数，默认 `10`（`0` 表示关闭）
  - `RATE_LIMIT_DAILY_GLOBAL`：全站每日总请求上限，默认 `300`（`0` 表示关闭）
- `frontend/.env`（前后端分离部署上线时使用）
  - `VITE_API_URL`：线上后端地址（单端口打包填 `/`；本地开发留空走 `/api` 代理）
