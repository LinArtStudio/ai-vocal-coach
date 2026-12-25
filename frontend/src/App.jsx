import { useState, useCallback, useEffect, useRef } from 'react'
import AudioUploader from './components/AudioUploader'
import FeedbackDisplay from './components/FeedbackDisplay'
import Header from './components/Header'
import HistoryDrawer from './components/HistoryDrawer'
import LoadingState from './components/LoadingState'
import PitchContourChart from './components/PitchContourChart'
import { SAMPLE_AUDIOS } from './data/sampleAudios'
import { estimateWavBytes, trimAndEncodeAudioFile } from './utils/audioEncoder'
import {
  clearHistory,
  deleteHistoryRecord,
  loadHistory,
  recordToFeedback,
  saveDiagnosisRecord,
} from './utils/historyStore'
import {
  analyzeAudioAcoustics,
  findPeakChorusWindow,
  toBackendAcousticSummary,
} from './utils/pitchAnalyzer'

const API_BASE = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, '')
const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024
const AUTO_TRIM_SIZE_BYTES = 7 * 1024 * 1024
const AUTO_TRIM_DURATION_SEC = 45
const MAX_TRIM_WINDOW_SEC = 60
const MIN_TRIM_WINDOW_SEC = 4

const SOURCE_PILLS = [
  { id: 'acappella', label: '纯清唱' },
  { id: 'accompanied', label: '带伴奏' },
]

const STYLE_PILLS = [
  { id: 'pop', label: '流行' },
  { id: 'breathy_ballad', label: '抒情气声' },
  { id: 'power_belt', label: '高音爆发' },
  { id: 'folk_guofeng', label: '民谣古风' },
  { id: 'classical_musical', label: '美声 / 音乐剧' },
]

const GOAL_PILLS = [
  { id: 'pitch', label: '音准稳定' },
  { id: 'high_notes', label: '高音挤卡' },
  { id: 'breath', label: '气息续航' },
  { id: 'expression', label: '情感层次' },
]

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec))
  const m = String(Math.floor(s / 60)).padStart(2, '0')
  const rem = String(s % 60).padStart(2, '0')
  return `${m}:${rem}`
}

function parseSseBlock(block) {
  let eventName = 'message'
  const dataLines = []
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim()
    } else if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trim())
    }
  }
  if (!dataLines.length) return null
  try {
    return { event: eventName, data: JSON.parse(dataLines.join('\n')) }
  } catch {
    return null
  }
}

function App() {
  const [inputMode, setInputMode] = useState('upload') // upload | record
  const [file, setFile] = useState(null)
  const [audioUrl, setAudioUrl] = useState(null)
  const [acousticData, setAcousticData] = useState(null)
  const [analyzingAcoustics, setAnalyzingAcoustics] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const [partialFeedback, setPartialFeedback] = useState(null)
  const [isHistoryView, setIsHistoryView] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingSampleId, setLoadingSampleId] = useState(null)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [healthStatus, setHealthStatus] = useState('checking')
  const [maxFileSizeBytes, setMaxFileSizeBytes] = useState(DEFAULT_MAX_UPLOAD_BYTES)
  const [streamState, setStreamState] = useState({
    progress: 0,
    message: '',
    chars: 0,
    summaryPreview: '',
  })

  // V2.3 Singing context pills (optional, smart-defaulted from DSP)
  const [singingContext, setSingingContext] = useState({
    source_type: 'acappella',
    style: '',
    focus_goal: '',
  })

  // V2.3 In-browser chorus trimmer state
  const [trimEnabled, setTrimEnabled] = useState(false)
  const [trimRange, setTrimRange] = useState({ start: 0, end: 30 })

  const [history, setHistory] = useState(() => loadHistory())
  const [historyOpen, setHistoryOpen] = useState(false)
  const [compareRecord, setCompareRecord] = useState(null)
  const [previewCurrentTime, setPreviewCurrentTime] = useState(0)

  const streamAbortRef = useRef(null)
  const previewAudioRef = useRef(null)
  const previewStopAtRef = useRef(null)
  const selectSeqRef = useRef(0)

  useEffect(() => {
    const controller = new AbortController()

    async function checkBackendHealth() {
      try {
        const res = await fetch(`${API_BASE}/health`, { signal: controller.signal })
        if (!res.ok) {
          setHealthStatus('offline')
          return
        }
        const data = await res.json()
        setHealthStatus(data?.model_status?.configured ? 'ready' : 'missing_key')
        if (typeof data?.model_status?.max_file_size_bytes === 'number') {
          setMaxFileSizeBytes(data.model_status.max_file_size_bytes)
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          setHealthStatus('offline')
        }
      }
    }

    checkBackendHealth()
    return () => controller.abort()
  }, [])

  useEffect(() => {
    return () => {
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl)
      }
    }
  }, [audioUrl])

  const handleFileSelect = useCallback(
    async (selectedFile) => {
      const seq = ++selectSeqRef.current
      setFile(selectedFile)
      setAudioUrl(URL.createObjectURL(selectedFile))
      setFeedback(null)
      setPartialFeedback(null)
      setIsHistoryView(false)
      setError(null)
      setNotice(null)
      setAcousticData(null)
      setPreviewCurrentTime(0)
      setTrimEnabled(false)
      previewStopAtRef.current = null

      setAnalyzingAcoustics(true)
      const acoustic = await analyzeAudioAcoustics(selectedFile)
      if (selectSeqRef.current !== seq) {
        return null
      }
      setAcousticData(acoustic)
      setAnalyzingAcoustics(false)

      if (acoustic) {
        // Smart default source_type from DSP accompaniment detection
        setSingingContext((prev) => ({
          ...prev,
          source_type: acoustic.accompaniment_suspected ? 'accompanied' : 'acappella',
        }))

        const peak = findPeakChorusWindow(acoustic, 30)
        setTrimRange(peak)

        const needsAutoTrim =
          acoustic.duration_sec > AUTO_TRIM_DURATION_SEC ||
          selectedFile.size > Math.min(maxFileSizeBytes, AUTO_TRIM_SIZE_BYTES)
        setTrimEnabled(needsAutoTrim)
      }
      return acoustic
    },
    [maxFileSizeBytes]
  )

  const analyzeFile = useCallback(
    async (targetFile, precomputedAcoustic = null, options = {}) => {
      if (!targetFile) return

      if (streamAbortRef.current) {
        streamAbortRef.current.abort()
      }

      setError(null)
      setNotice(null)
      setPartialFeedback(null)

      let workingFile = targetFile
      let acoustic = precomputedAcoustic || acousticData
      if (!acoustic) {
        acoustic = await analyzeAudioAcoustics(targetFile)
        setAcousticData(acoustic)
      }

      // Fast client-side gate: prevent wasting API quota on silent or <2s audio
      if (acoustic?.is_too_short) {
        setError('当前音频不足 2 秒，无法进行有效声乐诊断，请录制或上传 15–30 秒唱段。')
        return
      }
      if (acoustic?.is_silent) {
        setError('未检测到有效声音信号（音频接近静音），请检查麦克风或更换有声录音。')
        return
      }

      const controller = new AbortController()
      streamAbortRef.current = controller

      setLoading(true)
      setFeedback(null)
      setIsHistoryView(false)
      setStreamState({
        progress: 8,
        message: '正在准备音频与物理声学特征...',
        chars: 0,
        summaryPreview: '',
      })

      try {
        const useTrim =
          options.skipTrim !== true &&
          (trimEnabled || workingFile.size > maxFileSizeBytes) &&
          acoustic?.duration_sec > MIN_TRIM_WINDOW_SEC

        if (useTrim) {
          const safeStart = Math.max(0, trimRange.start)
          const safeEnd = Math.min(
            acoustic.duration_sec,
            Math.max(safeStart + MIN_TRIM_WINDOW_SEC, trimRange.end)
          )
          setStreamState({
            progress: 10,
            message: `正在浏览器端裁剪 ${formatClock(safeStart)}–${formatClock(safeEnd)} 副歌并转码为 24kHz WAV...`,
            chars: 0,
            summaryPreview: '',
          })
          workingFile = await trimAndEncodeAudioFile(workingFile, safeStart, safeEnd, 24000)
          acoustic = await analyzeAudioAcoustics(workingFile)
          setAcousticData(acoustic)
          setAudioUrl(URL.createObjectURL(workingFile))
        }

        if (workingFile.size > maxFileSizeBytes) {
          throw new Error(
            `当前片段编码后仍超过 ${Math.round(maxFileSizeBytes / (1024 * 1024))}MB 上限，请缩短裁剪区间至 60 秒以内重试。`
          )
        }

        setStreamState({
          progress: 12,
          message: '正在上传音频并连接 AI 声乐教练...',
          chars: 0,
          summaryPreview: '',
        })

        const formData = new FormData()
        formData.append('file', workingFile)

        const effectiveSourceType = options.sourceType ?? singingContext.source_type
        const summary = toBackendAcousticSummary(acoustic, {
          forceAccompanied: effectiveSourceType === 'accompanied',
        })
        if (summary) {
          formData.append('acoustic_summary', JSON.stringify(summary))
        }

        // Attach lightweight context pills
        const ctxPayload = {}
        if (effectiveSourceType) ctxPayload.source_type = effectiveSourceType
        if (singingContext.style) ctxPayload.style = singingContext.style
        if (singingContext.focus_goal) ctxPayload.focus_goal = singingContext.focus_goal
        if (Object.keys(ctxPayload).length > 0) {
          formData.append('singing_context', JSON.stringify(ctxPayload))
        }

        // Attach retake baseline context for grounded Take 1 vs Take 2 evaluation
        if (compareRecord) {
          formData.append(
            'baseline_context',
            JSON.stringify({
              audio_file: compareRecord.audio_file,
              overall_score: compareRecord.overall_score,
              scores: compareRecord.scores,
              top_priorities: compareRecord.top_priorities || [],
              duration_sec: compareRecord.duration_sec ?? null,
              vocal_range: compareRecord.vocal_range ?? null,
              pitch_stability_cents: compareRecord.pitch_stability_cents ?? null,
              dynamic_range_db: compareRecord.dynamic_range_db ?? null,
            })
          )
        }

        const response = await fetch(`${API_BASE}/analyze-stream`, {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        })

        if (!response.ok) {
          let detail = '声乐分析失败，请稍后重试。'
          try {
            const errorData = await response.json()
            detail = errorData.detail || detail
          } catch {
            // Ignore non-JSON error body
          }
          throw new Error(detail)
        }

        if (!response.body) {
          throw new Error('当前浏览器不支持流式读取响应，请升级浏览器后重试。')
        }

        const reader = response.body.getReader()
        const decoder = new TextDecoder('utf-8')
        let buffer = ''
        let finalResult = null

        const processBuffer = () => {
          let sepIdx = buffer.indexOf('\n\n')
          while (sepIdx !== -1) {
            const rawBlock = buffer.slice(0, sepIdx)
            buffer = buffer.slice(sepIdx + 2)
            const parsed = parseSseBlock(rawBlock)
            if (parsed) {
              if (parsed.event === 'stage' || parsed.event === 'progress') {
                setStreamState((prev) => ({
                  progress: parsed.data.progress ?? prev.progress,
                  message: parsed.data.message || prev.message,
                  chars: parsed.data.chars ?? prev.chars,
                  summaryPreview: parsed.data.summary_preview || prev.summaryPreview,
                }))
              } else if (parsed.event === 'partial') {
                setPartialFeedback((prev) => ({ ...(prev || {}), ...parsed.data }))
              } else if (parsed.event === 'result') {
                finalResult = parsed.data
              } else if (parsed.event === 'error') {
                throw new Error(parsed.data.detail || '声乐分析失败，请稍后重试。')
              }
            }
            sepIdx = buffer.indexOf('\n\n')
          }
        }

        while (true) {
          const { value, done } = await reader.read()
          if (value) {
            buffer += decoder.decode(value, { stream: !done })
            processBuffer()
          }
          if (done) break
        }
        if (buffer.trim()) {
          buffer += '\n\n'
          processBuffer()
        }

        if (!finalResult) {
          throw new Error('分析流提前结束且未返回完整报告，请重试。')
        }

        setFeedback(finalResult)
        setPartialFeedback(null)
        if (finalResult.is_valid_singing !== false) {
          setHistory(saveDiagnosisRecord(finalResult, acoustic))
        }
      } catch (err) {
        if (err.name === 'AbortError') {
          setNotice('已取消本次诊断，你可以调整音频或随时重新开始。')
        } else {
          setError(err.message || '请求分析服务失败，请检查后端是否运行或网络连接。')
        }
      } finally {
        setLoading(false)
        setPartialFeedback(null)
        streamAbortRef.current = null
      }
    },
    [acousticData, compareRecord, maxFileSizeBytes, singingContext, trimEnabled, trimRange]
  )

  const handleSampleSelect = useCallback(
    async (sample, autoAnalyze = false) => {
      setLoadingSampleId(sample.id)
      setError(null)
      setNotice(null)

      try {
        const response = await fetch(sample.url)
        if (!response.ok) {
          throw new Error(`无法加载示范音频：${sample.title}`)
        }
        const blob = await response.blob()
        const sampleFile = new File([blob], sample.filename, {
          type: sample.mimeType || blob.type || 'audio/wav',
        })
        const acoustic = await handleFileSelect(sampleFile)

        if (autoAnalyze && acoustic) {
          await analyzeFile(sampleFile, acoustic, {
            skipTrim: true,
            sourceType: acoustic.accompaniment_suspected ? 'accompanied' : 'acappella',
          })
        }
      } catch (err) {
        setError(err.message || '加载示范音频失败，请稍后重试。')
      } finally {
        setLoadingSampleId(null)
      }
    },
    [analyzeFile, handleFileSelect]
  )

  const handleCancelAnalyze = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort()
    }
  }, [])

  // Clear only the currently selected audio preview (preserves retake comparison baseline)
  const handleClearSelectedFile = useCallback(() => {
    selectSeqRef.current += 1
    if (streamAbortRef.current) {
      streamAbortRef.current.abort()
    }
    setFile(null)
    setAudioUrl(null)
    setAcousticData(null)
    setAnalyzingAcoustics(false)
    setTrimEnabled(false)
    setError(null)
    setNotice(null)
  }, [])

  // Full reset back to fresh home state
  const handleReset = useCallback(() => {
    selectSeqRef.current += 1
    if (streamAbortRef.current) {
      streamAbortRef.current.abort()
    }
    setFile(null)
    setAudioUrl(null)
    setAcousticData(null)
    setAnalyzingAcoustics(false)
    setFeedback(null)
    setPartialFeedback(null)
    setIsHistoryView(false)
    setTrimEnabled(false)
    setError(null)
    setNotice(null)
    setCompareRecord(null)
  }, [])

  const handleRetryWithMode = useCallback((mode) => {
    selectSeqRef.current += 1
    setInputMode(mode)
    setFile(null)
    setAudioUrl(null)
    setAcousticData(null)
    setFeedback(null)
    setPartialFeedback(null)
    setIsHistoryView(false)
    setTrimEnabled(false)
    setError(null)
    setNotice(null)
  }, [])

  const handleRetakeFromCurrent = useCallback(() => {
    if (feedback && feedback.type === 'unified' && feedback.scores) {
      setCompareRecord({
        id: feedback.id,
        audio_file: feedback.audio_file,
        overall_score: feedback.overall_score,
        scores: feedback.scores,
        top_priorities: feedback.practice_plan?.top_priorities || [],
        duration_sec: acousticData?.duration_sec ?? feedback._duration_sec ?? null,
        vocal_range:
          acousticData?.min_note && acousticData?.max_note
            ? `${acousticData.min_note}–${acousticData.max_note}`
            : feedback._vocal_range ?? null,
        pitch_stability_cents:
          acousticData?.pitch_stability_cents ?? feedback._pitch_stability_cents ?? null,
        dynamic_range_db: acousticData?.dynamic_range_db ?? feedback._dynamic_range_db ?? null,
      })
    }
    selectSeqRef.current += 1
    setFile(null)
    setAudioUrl(null)
    setAcousticData(null)
    setFeedback(null)
    setPartialFeedback(null)
    setIsHistoryView(false)
    setTrimEnabled(false)
    setError(null)
    setNotice(null)
  }, [acousticData, feedback])

  const handleSelectHistoryForRetake = useCallback((record) => {
    selectSeqRef.current += 1
    setCompareRecord(record)
    setFile(null)
    setAudioUrl(null)
    setAcousticData(null)
    setFeedback(null)
    setPartialFeedback(null)
    setIsHistoryView(false)
    setTrimEnabled(false)
    setError(null)
    setNotice(null)
  }, [])

  const handleViewHistoryRecord = useCallback((record) => {
    const reconstructed = recordToFeedback(record)
    if (!reconstructed) return
    selectSeqRef.current += 1
    setFile(null)
    setAudioUrl(null)
    setAcousticData(null)
    setCompareRecord(null)
    setPartialFeedback(null)
    setError(null)
    setNotice(null)
    setIsHistoryView(true)
    setFeedback(reconstructed)
  }, [])

  const handlePreviewSeek = (sec) => {
    if (!previewAudioRef.current) return
    previewStopAtRef.current = null
    previewAudioRef.current.currentTime = sec
    previewAudioRef.current.play().catch(() => {})
  }

  const handlePlayTrimSelection = () => {
    if (!previewAudioRef.current) return
    previewStopAtRef.current = trimRange.end
    previewAudioRef.current.currentTime = trimRange.start
    previewAudioRef.current.play().catch(() => {})
  }

  const handleTrimStartChange = (nextStart) => {
    const dur = acousticData?.duration_sec || 0
    const clampedStart = Math.max(0, Math.min(dur - MIN_TRIM_WINDOW_SEC, Number(nextStart)))
    let nextEnd = trimRange.end
    if (nextEnd < clampedStart + MIN_TRIM_WINDOW_SEC) {
      nextEnd = Math.min(dur, clampedStart + MIN_TRIM_WINDOW_SEC)
    }
    if (nextEnd - clampedStart > MAX_TRIM_WINDOW_SEC) {
      nextEnd = Math.min(dur, clampedStart + MAX_TRIM_WINDOW_SEC)
    }
    setTrimRange({ start: Number(clampedStart.toFixed(1)), end: Number(nextEnd.toFixed(1)) })
  }

  const handleTrimEndChange = (nextEnd) => {
    const dur = acousticData?.duration_sec || 0
    const clampedEnd = Math.max(MIN_TRIM_WINDOW_SEC, Math.min(dur, Number(nextEnd)))
    let nextStart = trimRange.start
    if (nextStart > clampedEnd - MIN_TRIM_WINDOW_SEC) {
      nextStart = Math.max(0, clampedEnd - MIN_TRIM_WINDOW_SEC)
    }
    if (clampedEnd - nextStart > MAX_TRIM_WINDOW_SEC) {
      nextStart = Math.max(0, clampedEnd - MAX_TRIM_WINDOW_SEC)
    }
    setTrimRange({ start: Number(nextStart.toFixed(1)), end: Number(clampedEnd.toFixed(1)) })
  }

  const isTrimMandatory = Boolean(
    file &&
      (file.size > Math.min(maxFileSizeBytes, AUTO_TRIM_SIZE_BYTES) ||
        (acousticData?.duration_sec || 0) > AUTO_TRIM_DURATION_SEC)
  )
  const trimDuration = Math.max(0, trimRange.end - trimRange.start)
  const estimatedClipSize = estimateWavBytes(trimDuration, 24000)

  return (
    <div className="min-h-screen bg-pattern">
      <Header
        healthStatus={healthStatus}
        historyCount={history.length}
        onOpenHistory={() => setHistoryOpen(true)}
      />

      <main className="container mx-auto px-4 py-8 max-w-5xl">
        {/* Hero Section */}
        {!file && !feedback && (
          <div className="text-center mb-8">
            <h1 className="text-4xl md:text-5xl font-bold mb-3 bg-gradient-to-r from-coral-400 to-coral-600 bg-clip-text text-transparent">
              声乐演唱 AI 诊断教练
            </h1>
            <p className="text-base md:text-lg text-slate-400 max-w-2xl mx-auto">
              上传演唱录音或直接麦克风清唱，1 秒呈现物理音高曲线，获取六维能力雷达、可点击问题时间戳与今日练声处方。
            </p>
          </div>
        )}

        {/* Entry Zone: Upload / Direct Mic Recording / Built-in Samples */}
        {!file && !feedback && (
          <AudioUploader
            onFileSelect={handleFileSelect}
            samples={SAMPLE_AUDIOS}
            loadingSampleId={loadingSampleId}
            onSampleSelect={handleSampleSelect}
            compareRecord={compareRecord}
            onClearCompare={() => setCompareRecord(null)}
            inputMode={inputMode}
            onInputModeChange={setInputMode}
            maxFileSizeBytes={maxFileSizeBytes}
          />
        )}

        {/* Global Error / Notice Banner when no file is selected */}
        {!file && !feedback && error && (
          <div className="mt-6 p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
            {error}
          </div>
        )}
        {!file && !feedback && notice && (
          <div className="mt-6 p-4 rounded-xl bg-slate-800/70 border border-slate-700 text-slate-300 text-sm">
            {notice}
          </div>
        )}

        {/* File Selected - Acoustic Preview + Chorus Trimmer + Context Pills */}
        {file && !loading && !feedback && (
          <div className="space-y-5">
            {compareRecord && (
              <div className="p-3.5 rounded-xl bg-sky-500/10 border border-sky-500/30 flex items-center justify-between gap-3 text-xs text-sky-200">
                <span>
                  复测模式已开启：AI 将对照上次「{compareRecord.audio_file}（{Number(compareRecord.overall_score).toFixed(1)} 分）」及待改进项逐条复查进步
                </span>
                <button
                  type="button"
                  onClick={() => setCompareRecord(null)}
                  className="text-sky-300 hover:text-white underline shrink-0"
                >
                  取消对比
                </button>
              </div>
            )}

            <div className="glass-card rounded-2xl p-6 space-y-5">
              <div className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-12 h-12 rounded-xl bg-coral-500/20 flex items-center justify-center shrink-0">
                    <svg className="w-6 h-6 text-coral-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3" />
                    </svg>
                  </div>
                  <div className="min-w-0">
                    <p className="font-medium text-white truncate">{file.name}</p>
                    <p className="text-xs text-slate-400 mt-0.5">
                      {formatFileSize(file.size)}
                      {acousticData?.duration_sec ? ` · ${acousticData.duration_sec.toFixed(1)} 秒` : ''}
                      {acousticData?.accompaniment_suspected
                        ? ' · 检测到伴奏/多音干扰（AI 将直接听辨人声）'
                        : acousticData?.min_note && acousticData?.max_note
                          ? ` · 实测音域 ${acousticData.min_note}~${acousticData.max_note}`
                          : analyzingAcoustics
                            ? ' · 正在提取物理音高曲线...'
                            : ''}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {acousticData?.duration_sec >= 12 && !isTrimMandatory && (
                    <button
                      type="button"
                      onClick={() => {
                        if (!trimEnabled) {
                          setTrimRange(findPeakChorusWindow(acousticData, Math.min(30, acousticData.duration_sec)))
                        }
                        setTrimEnabled((v) => !v)
                      }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                        trimEnabled
                          ? 'bg-coral-500/20 border-coral-400/50 text-coral-200'
                          : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:text-white'
                      }`}
                    >
                      {trimEnabled ? '取消裁剪（诊断全段）' : '裁剪副歌片段'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleClearSelectedFile}
                    title="重选或重录音频"
                    className="p-1.5 text-slate-400 hover:text-white transition-colors"
                  >
                    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>

              {acousticData && (
                <PitchContourChart
                  acousticData={acousticData}
                  currentTime={previewCurrentTime}
                  trimRange={trimEnabled ? trimRange : null}
                  onSeek={handlePreviewSeek}
                />
              )}

              {/* In-Browser Chorus Trimmer Bar */}
              {trimEnabled && acousticData && (
                <div className="rounded-xl bg-slate-900/75 border border-coral-500/30 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 text-coral-200 font-medium">
                      <span>副歌片段裁剪模式</span>
                      <span className="px-2 py-0.5 rounded-full bg-coral-500/15 text-coral-300 font-mono">
                        {formatClock(trimRange.start)} – {formatClock(trimRange.end)}（{trimDuration.toFixed(1)}s）
                      </span>
                      <span className="text-slate-400">
                        转码后约 {formatFileSize(estimatedClipSize)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handlePlayTrimSelection}
                        className="px-2.5 py-1 rounded-lg bg-coral-500/20 hover:bg-coral-500/30 text-coral-200 font-medium transition-colors"
                      >
                        ▶ 试听所选片段
                      </button>
                      <button
                        type="button"
                        onClick={() => setTrimRange(findPeakChorusWindow(acousticData, 30))}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
                      >
                        重定位高潮 30s
                      </button>
                    </div>
                  </div>

                  {isTrimMandatory && (
                    <p className="text-[11px] text-slate-400">
                      已为你自动框选能量最高的 30 秒高潮副歌（最长可选 60 秒），点击诊断将在浏览器自动裁剪并转为 24kHz 清晰 WAV 上传。
                    </p>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                    <label className="space-y-1">
                      <div className="flex justify-between text-slate-400">
                        <span>起点时间</span>
                        <span className="font-mono text-white">{formatClock(trimRange.start)}</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={Math.max(0, acousticData.duration_sec - MIN_TRIM_WINDOW_SEC)}
                        step={0.5}
                        value={trimRange.start}
                        onChange={(e) => handleTrimStartChange(e.target.value)}
                        className="w-full accent-coral-500 cursor-pointer"
                      />
                    </label>
                    <label className="space-y-1">
                      <div className="flex justify-between text-slate-400">
                        <span>终点时间</span>
                        <span className="font-mono text-white">{formatClock(trimRange.end)}</span>
                      </div>
                      <input
                        type="range"
                        min={MIN_TRIM_WINDOW_SEC}
                        max={acousticData.duration_sec}
                        step={0.5}
                        value={trimRange.end}
                        onChange={(e) => handleTrimEndChange(e.target.value)}
                        className="w-full accent-coral-500 cursor-pointer"
                      />
                    </label>
                  </div>
                </div>
              )}

              {audioUrl && (
                <audio
                  ref={previewAudioRef}
                  controls
                  src={audioUrl}
                  onTimeUpdate={(e) => {
                    const t = e.currentTarget.currentTime
                    setPreviewCurrentTime(t)
                    if (previewStopAtRef.current != null && t >= previewStopAtRef.current) {
                      e.currentTarget.pause()
                      previewStopAtRef.current = null
                    }
                  }}
                  className="w-full h-12 rounded-lg"
                  style={{ filter: 'sepia(20%) saturate(70%) grayscale(1) contrast(99%) invert(12%)' }}
                />
              )}
            </div>

            {/* Lightweight Context Calibration Pills (Optional, zero-friction) */}
            <div className="glass-card rounded-2xl p-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-slate-200">
                  告诉教练一点背景（选填，让诊断标准更贴合你的唱法）
                </p>
                <span className="text-[11px] text-slate-500">可跳过直接开测</span>
              </div>

              <div className="space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 w-16 shrink-0">音源形态</span>
                  {SOURCE_PILLS.map((pill) => {
                    const active = singingContext.source_type === pill.id
                    return (
                      <button
                        type="button"
                        key={pill.id}
                        onClick={() =>
                          setSingingContext((prev) => ({ ...prev, source_type: pill.id }))
                        }
                        className={`px-3 py-1.5 rounded-full border transition-all ${
                          active
                            ? 'bg-coral-500/20 border-coral-400 text-coral-200 font-medium'
                            : 'bg-slate-900/60 border-slate-700/80 text-slate-400 hover:text-white'
                        }`}
                      >
                        {pill.label}
                      </button>
                    )
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 w-16 shrink-0">曲风倾向</span>
                  {STYLE_PILLS.map((pill) => {
                    const active = singingContext.style === pill.id
                    return (
                      <button
                        type="button"
                        key={pill.id}
                        onClick={() =>
                          setSingingContext((prev) => ({
                            ...prev,
                            style: active ? '' : pill.id,
                          }))
                        }
                        className={`px-3 py-1.5 rounded-full border transition-all ${
                          active
                            ? 'bg-coral-500/20 border-coral-400 text-coral-200 font-medium'
                            : 'bg-slate-900/60 border-slate-700/80 text-slate-400 hover:text-white'
                        }`}
                      >
                        {pill.label}
                      </button>
                    )
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-400 w-16 shrink-0">最想改善</span>
                  {GOAL_PILLS.map((pill) => {
                    const active = singingContext.focus_goal === pill.id
                    return (
                      <button
                        type="button"
                        key={pill.id}
                        onClick={() =>
                          setSingingContext((prev) => ({
                            ...prev,
                            focus_goal: active ? '' : pill.id,
                          }))
                        }
                        className={`px-3 py-1.5 rounded-full border transition-all ${
                          active
                            ? 'bg-sky-500/20 border-sky-400 text-sky-200 font-medium'
                            : 'bg-slate-900/60 border-slate-700/80 text-slate-400 hover:text-white'
                        }`}
                      >
                        {pill.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => analyzeFile(file, acousticData)}
              className="w-full py-4 px-6 rounded-xl bg-gradient-to-r from-coral-500 to-coral-600 text-white font-semibold text-lg shadow-lg shadow-coral-500/25 hover:shadow-coral-500/40 hover:scale-[1.01] transition-all"
            >
              {trimEnabled
                ? `裁剪所选 ${trimDuration.toFixed(0)} 秒并开始 AI 声乐诊断`
                : '开始 AI 声乐诊断（六维雷达 + 时间戳定位 + 练声处方）'}
            </button>

            {error && (
              <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
                {error}
              </div>
            )}
            {notice && (
              <div className="p-4 rounded-xl bg-slate-800/70 border border-slate-700 text-slate-300 text-sm">
                {notice}
              </div>
            )}
          </div>
        )}

        {/* Loading State: Instant DSP Pitch Chart + Progressive Early Radar & Timestamps */}
        {loading && (
          <LoadingState
            acousticData={acousticData}
            audioUrl={audioUrl}
            streamState={streamState}
            partialFeedback={partialFeedback}
            compareRecord={compareRecord}
            onCancel={handleCancelAnalyze}
          />
        )}

        {/* Unified Interactive Report (live or history replay) */}
        {feedback && (
          <FeedbackDisplay
            feedback={feedback}
            audioUrl={audioUrl}
            acousticData={acousticData}
            compareRecord={compareRecord}
            isHistoryView={isHistoryView}
            apiBase={API_BASE}
            onReset={handleReset}
            onRetake={handleRetakeFromCurrent}
            onRetryMode={handleRetryWithMode}
          />
        )}
      </main>

      <HistoryDrawer
        open={historyOpen}
        records={history}
        onClose={() => setHistoryOpen(false)}
        onViewRecord={handleViewHistoryRecord}
        onSelectForRetake={handleSelectHistoryForRetake}
        onDelete={(id) => setHistory(deleteHistoryRecord(id))}
        onClearAll={() => setHistory(clearHistory())}
      />

      {/* Footer */}
      <footer className="py-8 text-center text-slate-500 text-xs">
        <p>Vocal Coach AI · DSP 声学预检 + 多模态音频大模型驱动 | 内置示范人声源自 VocalSet (CC BY 4.0)</p>
      </footer>
    </div>
  )
}

export default App
