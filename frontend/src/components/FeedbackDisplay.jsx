import { useEffect, useRef, useState } from 'react'
import { noteNameToMidi } from '../utils/pitchAnalyzer'
import { resolveStartingRootMidi } from '../utils/toneSynth'
import PitchContourChart from './PitchContourChart'
import PracticeGuideBar from './PracticeGuideBar'
import RadarChart, { DIMENSION_META } from './RadarChart'

const FEEDBACK_REASONS = [
  { id: 'timestamp_off', label: '时间戳偏了' },
  { id: 'pitch_wrong', label: '音准说反了' },
  { id: 'too_generic', label: '建议太笼统' },
  { id: 'score_unfair', label: '打分偏高/偏低' },
]

const CATEGORY_LABELS = {
  speech: '检测到语音说话 / 朗读',
  instrumental: '检测到纯音乐 / 无人声主唱',
  noise_or_too_short: '有效人声过短或干扰较重',
}

const RETAKE_STATUS_META = {
  improved: {
    label: '已改善',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  },
  unchanged: {
    label: '基本持平',
    badgeClass: 'bg-slate-700/60 text-slate-300 border-slate-600/60',
  },
  regressed: {
    label: '仍需注意',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  },
}

function parseRangeCenterMidi(rangeStr) {
  if (!rangeStr || typeof rangeStr !== 'string') return null
  const parts = rangeStr.split(/[–~-]/).map((s) => s.trim())
  if (parts.length !== 2) return null
  const low = noteNameToMidi(parts[0])
  const high = noteNameToMidi(parts[1])
  if (low == null || high == null) return null
  return (low + high) / 2
}

function detectRetakeMismatch(acousticData, compareRecord) {
  if (!acousticData || !compareRecord) return false
  const curDur = acousticData.duration_sec
  const prevDur = compareRecord.duration_sec
  if (typeof curDur === 'number' && typeof prevDur === 'number' && Math.max(curDur, prevDur) > 0) {
    const diff = Math.abs(curDur - prevDur)
    if (diff > 5 && diff / Math.max(curDur, prevDur) > 0.45) {
      return true
    }
  }
  const prevCenter = parseRangeCenterMidi(compareRecord.vocal_range)
  const curCenter =
    typeof acousticData.min_midi === 'number' && typeof acousticData.max_midi === 'number'
      ? (acousticData.min_midi + acousticData.max_midi) / 2
      : null
  if (prevCenter != null && curCenter != null && Math.abs(curCenter - prevCenter) >= 7) {
    return true
  }
  return false
}

function formatSecLabel(sec) {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}

function formatDelta(current, previous) {
  if (typeof current !== 'number' || typeof previous !== 'number') return null
  const diff = Number((current - previous).toFixed(1))
  if (diff === 0) return { text: '持平', className: 'text-slate-400 bg-slate-800' }
  if (diff > 0) {
    return {
      text: `+${diff.toFixed(1)}`,
      className: 'text-emerald-300 bg-emerald-500/15',
    }
  }
  return {
    text: diff.toFixed(1),
    className: 'text-amber-300 bg-amber-500/15',
  }
}

export default function FeedbackDisplay({
  feedback,
  audioUrl,
  acousticData = null,
  compareRecord = null,
  isHistoryView = false,
  apiBase = '/api',
  onReset,
  onRetake,
  onRetryMode,
}) {
  const isRejected = feedback.is_valid_singing === false
  const isUnified = !isRejected && feedback.type === 'unified' && Boolean(feedback.scores)
  const isLegacyDetailed = !isRejected && feedback.type === 'detailed' && Boolean(feedback.aspects)

  const hasAspects = Boolean(feedback.aspects && Object.keys(feedback.aspects).length > 0)
  const aspectKeys = isUnified
    ? ['practice', ...(hasAspects ? DIMENSION_META.map((d) => d.key) : [])]
    : isLegacyDetailed
      ? Object.keys(feedback.aspects)
      : []

  const timestamps = isUnified ? feedback.timestamps || [] : []

  const [activeTab, setActiveTab] = useState(aspectKeys[0] || 'practice')
  const [copied, setCopied] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [isAudioPlaying, setIsAudioPlaying] = useState(false)
  const [activeAnchorIdx, setActiveAnchorIdx] = useState(timestamps.length > 0 ? 0 : null)
  const [anchorVotes, setAnchorVotes] = useState({})
  const [reportVote, setReportVote] = useState(null) // null | 'helpful' | 'picking_reason' | 'submitted'

  const audioRef = useRef(null)
  const stopAtRef = useRef(null)
  const detailSectionRef = useRef(null)

  useEffect(() => {
    setActiveTab(aspectKeys[0] || 'practice')
    setActiveAnchorIdx(timestamps.length > 0 ? 0 : null)
    setCurrentTime(0)
    setIsAudioPlaying(false)
    setAnchorVotes({})
    setReportVote(null)
    stopAtRef.current = null
  }, [feedback?.id])

  const submitQualityFeedback = async ({ targetType, targetLabel, rating, reason = '' }) => {
    try {
      await fetch(`${apiBase}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          diagnosis_id: feedback?.id || '',
          target_type: targetType,
          target_label: targetLabel || '',
          rating,
          reason,
          model: feedback?.model || '',
          audio_category: feedback?.audio_category || 'singing',
          overall_score: typeof feedback?.overall_score === 'number' ? feedback.overall_score : null,
        }),
      })
    } catch {
      // Never disturb user flow if telemetry endpoint is temporarily unreachable
    }
  }

  const handleAnchorVote = (idx, anchor, rating) => {
    setAnchorVotes((prev) => ({ ...prev, [idx]: rating }))
    submitQualityFeedback({
      targetType: 'timestamp',
      targetLabel: `${formatSecLabel(anchor.start_sec)}-${formatSecLabel(anchor.end_sec)} ${anchor.label}`,
      rating,
      reason: rating === 'inaccurate' ? 'timestamp_off' : '',
    })
  }

  const handleReportVote = (rating, reason = '') => {
    if (rating === 'helpful') {
      setReportVote('helpful')
      submitQualityFeedback({ targetType: 'report', targetLabel: 'overall', rating: 'helpful' })
      return
    }
    if (!reason) {
      setReportVote('picking_reason')
      return
    }
    setReportVote('submitted')
    submitQualityFeedback({
      targetType: 'report',
      targetLabel: 'overall',
      rating: 'inaccurate',
      reason,
    })
  }

  // Graceful non-singing / invalid audio guidance card
  if (isRejected) {
    const categoryLabel =
      CATEGORY_LABELS[feedback.audio_category] || '未检测到有效人声歌唱'
    const reasonText =
      feedback.rejection_reason ||
      feedback.summary ||
      '当前音频未能识别为有效的人声歌唱片段，请录制或上传包含清晰歌唱人声的音频。'

    return (
      <div className="space-y-6">
        <div className="glass-card rounded-2xl p-8 border border-amber-500/30 space-y-6">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-amber-500/20 flex items-center justify-center shrink-0">
              <svg
                className="w-6 h-6 text-amber-400"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
                />
              </svg>
            </div>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold text-white">未生成声乐评分（已过滤无效音频）</h2>
                <span className="px-2.5 py-0.5 rounded-full text-xs font-medium bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  {categoryLabel}
                </span>
              </div>
              <p className="text-sm text-slate-200 leading-relaxed">{reasonText}</p>
              <p className="text-xs text-slate-400">
                本次音频：{feedback.audio_file}（未计入练习历史记录）
              </p>
            </div>
          </div>

          <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-4 text-xs text-slate-300 space-y-1.5">
            <p className="font-semibold text-white">录唱小建议（确保准确诊断）：</p>
            <p>• 录制或截取 15–30 秒包含明显旋律起伏的副歌清唱，尽量避开纯前奏或过长空白。</p>
            <p>• 保持安静环境并让嘴巴距离麦克风约 15–25 厘米，避免喷麦或音量过小。</p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => (onRetryMode ? onRetryMode('record') : onReset())}
              className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-coral-500 to-coral-600 hover:from-coral-600 hover:to-coral-700 text-white text-sm font-semibold shadow-md shadow-coral-500/20 transition-all"
            >
              重新麦克风录唱
            </button>
            <button
              type="button"
              onClick={() => (onRetryMode ? onRetryMode('upload') : onReset())}
              className="px-5 py-2.5 rounded-xl bg-slate-700 hover:bg-slate-600 text-white text-sm font-medium transition-colors"
            >
              更换本地音频
            </button>
          </div>
        </div>
      </div>
    )
  }

  const handleAudioTimeUpdate = (e) => {
    const t = e.currentTarget.currentTime
    setCurrentTime(t)
    if (stopAtRef.current != null && t >= stopAtRef.current) {
      e.currentTarget.pause()
      stopAtRef.current = null
    }
  }

  const handleSeek = (sec) => {
    if (!audioRef.current) return
    stopAtRef.current = null
    audioRef.current.currentTime = sec
    audioRef.current.play().catch(() => {})
  }

  const handlePlayAnchor = (anchor, idx) => {
    // When viewing history without audio, clicking simply switches the active detail card
    if (!audioRef.current) {
      setActiveAnchorIdx(idx)
      return
    }
    // Toggle pause if clicking the currently playing anchor
    if (activeAnchorIdx === idx && isAudioPlaying) {
      audioRef.current.pause()
      stopAtRef.current = null
      return
    }
    setActiveAnchorIdx(idx)
    stopAtRef.current = anchor.end_sec
    audioRef.current.currentTime = anchor.start_sec
    audioRef.current.play().catch(() => {})
  }

  const handleDimensionClick = (dimKey) => {
    if (!aspectKeys.includes(dimKey)) return
    setActiveTab(dimKey)
    detailSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const handleCopy = async () => {
    const success = await copyToClipboard(feedback)
    if (success) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  const activeAnchor = activeAnchorIdx != null ? timestamps[activeAnchorIdx] : null
  const overallDelta =
    isUnified && compareRecord
      ? formatDelta(feedback.overall_score, compareRecord.overall_score)
      : null

  const displayDuration = acousticData?.duration_sec ?? feedback._duration_sec
  const displayRange =
    acousticData?.min_note && acousticData?.max_note
      ? `${acousticData.min_note}~${acousticData.max_note}`
      : feedback._vocal_range
  const isRetakeMismatch = detectRetakeMismatch(acousticData, compareRecord)
  const retakeComparison = isUnified ? feedback.retake_comparison : null
  const currentJitter = acousticData?.pitch_stability_cents ?? feedback._pitch_stability_cents
  const currentDynamic = acousticData?.dynamic_range_db ?? feedback._dynamic_range_db
  const hasObjectiveDelta = Boolean(
    compareRecord &&
      ((currentJitter > 0 && compareRecord.pitch_stability_cents > 0) ||
        (currentDynamic > 0 && compareRecord.dynamic_range_db > 0))
  )

  return (
    <div className="space-y-6">
      {/* Top Status Banner */}
      <div className="glass-card rounded-2xl p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div
              className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 ${
                isHistoryView ? 'bg-sky-500/20' : 'bg-emerald-500/20'
              }`}
            >
              <svg
                className={`w-6 h-6 ${isHistoryView ? 'text-sky-400' : 'text-emerald-400'}`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                {isHistoryView ? (
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                ) : (
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                )}
              </svg>
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-semibold text-white">
                  {isHistoryView ? '历史诊断报告回看' : '声乐诊断已完成'}
                </p>
                {isHistoryView && (
                  <span className="px-2 py-0.5 rounded-full text-[11px] bg-sky-500/15 text-sky-300 border border-sky-500/30">
                    本地已存档
                  </span>
                )}
                {feedback.fallback_used && (
                  <span
                    title={feedback.fallback_reason || '主引擎高负载时已自动降级由备用引擎完成'}
                    className="px-2 py-0.5 rounded-full text-[11px] bg-amber-500/15 text-amber-300 border border-amber-500/30"
                  >
                    高负载自动降级完成
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {feedback.audio_file}
                {displayDuration ? ` · ${Number(displayDuration).toFixed(1)}s` : ''}
                {displayRange ? ` · 音域 ${displayRange}` : ''}
                {feedback.model ? ` · ${feedback.model}` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {isUnified && onRetake && (
              <button
                type="button"
                onClick={onRetake}
                className="px-4 py-2 rounded-lg bg-gradient-to-r from-coral-500 to-coral-600 hover:from-coral-600 hover:to-coral-700 text-white text-sm font-semibold shadow-md shadow-coral-500/20 transition-all"
              >
                {isHistoryView ? '以此为基准复测对比' : '练完立刻复测（对比进步）'}
              </button>
            )}
            <button
              type="button"
              onClick={onReset}
              className="px-4 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-sm font-medium transition-colors"
            >
              {isHistoryView ? '返回首页' : '诊断新音频'}
            </button>
          </div>
        </div>
      </div>

      {/* Unified Overview: 6D Radar + Overall Score + Dimension Bars */}
      {isUnified && (
        <div className="glass-card rounded-2xl p-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
            <div className="lg:col-span-5 flex justify-center">
              <RadarChart
                scores={feedback.scores}
                previousScores={compareRecord?.scores || null}
              />
            </div>

            <div className="lg:col-span-7 space-y-5">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <div className="flex items-baseline gap-3">
                  <span className="text-5xl font-bold bg-gradient-to-r from-coral-400 to-amber-300 bg-clip-text text-transparent">
                    {Number(feedback.overall_score).toFixed(1)}
                  </span>
                  <span className="text-sm text-slate-400">/ 10 综合评分</span>
                  {overallDelta && (
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${overallDelta.className}`}
                    >
                      较上次 {overallDelta.text}
                    </span>
                  )}
                </div>
                {compareRecord && (
                  <span className="text-xs text-sky-300">
                    对比基准：{compareRecord.audio_file}
                  </span>
                )}
              </div>

              <p className="text-sm text-slate-200 leading-relaxed bg-slate-900/60 border border-slate-800 rounded-xl p-4">
                {feedback.summary}
              </p>

              {isRetakeMismatch && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200">
                  提示：本次音频与对比基准的时长或音域差异较大，疑似不同唱段，分数对比仅供参考。
                </div>
              )}

              {/* 6-Dimension Score Bars */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {DIMENSION_META.map((dim) => {
                  const val = Number(feedback.scores[dim.key] ?? 0)
                  const prevVal = compareRecord?.scores?.[dim.key]
                  const delta = formatDelta(val, prevVal)
                  const clickable = aspectKeys.includes(dim.key)
                  return (
                    <button
                      type="button"
                      key={dim.key}
                      disabled={!clickable}
                      onClick={() => handleDimensionClick(dim.key)}
                      className="text-left p-2.5 rounded-xl bg-slate-900/50 hover:bg-slate-800/80 disabled:hover:bg-slate-900/50 disabled:cursor-default border border-slate-800/80 transition-colors"
                    >
                      <div className="flex items-center justify-between text-xs mb-1.5">
                        <span className="text-slate-300 font-medium">{dim.label}</span>
                        <div className="flex items-center gap-1.5">
                          {delta && (
                            <span className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${delta.className}`}>
                              {delta.text}
                            </span>
                          )}
                          <span className="text-white font-semibold">{val.toFixed(1)}</span>
                        </div>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-coral-500 to-coral-400"
                          style={{ width: `${Math.min(100, val * 10)}%` }}
                        />
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Targeted Retake Comparison Card (Take 1 vs Take 2) */}
      {isUnified && (retakeComparison || hasObjectiveDelta) && (
        <div className="glass-card rounded-2xl p-6 border border-sky-500/25 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-semibold text-white flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-sky-400" />
                本次复测定向复查（对比上次基准）
              </h3>
              {retakeComparison?.overall_verdict && (
                <p className="text-sm text-slate-200 mt-1.5 leading-relaxed">
                  {retakeComparison.overall_verdict}
                </p>
              )}
            </div>
            {compareRecord?.audio_file && (
              <span className="text-xs text-sky-300 bg-sky-500/10 border border-sky-500/20 px-2.5 py-1 rounded-full">
                基准：{compareRecord.audio_file}
              </span>
            )}
          </div>

          {hasObjectiveDelta && (
            <div className="flex flex-wrap gap-2.5 text-xs">
              {currentJitter > 0 && compareRecord?.pitch_stability_cents > 0 && (
                <div className="px-3 py-1.5 rounded-lg bg-slate-900/80 border border-slate-800 text-slate-300">
                  平稳音抖动：{compareRecord.pitch_stability_cents} →{' '}
                  <strong className="text-white">{currentJitter} 音分</strong>
                  <span
                    className={`ml-1.5 font-medium ${
                      currentJitter < compareRecord.pitch_stability_cents
                        ? 'text-emerald-400'
                        : currentJitter > compareRecord.pitch_stability_cents
                          ? 'text-amber-300'
                          : 'text-slate-400'
                    }`}
                  >
                    {currentJitter < compareRecord.pitch_stability_cents
                      ? '↓ 更稳'
                      : currentJitter > compareRecord.pitch_stability_cents
                        ? '↑ 略抖'
                        : '持平'}
                  </span>
                </div>
              )}
              {currentDynamic > 0 && compareRecord?.dynamic_range_db > 0 && (
                <div className="px-3 py-1.5 rounded-lg bg-slate-900/80 border border-slate-800 text-slate-300">
                  音量动态：{compareRecord.dynamic_range_db} →{' '}
                  <strong className="text-white">{currentDynamic} dB</strong>
                </div>
              )}
            </div>
          )}

          {retakeComparison?.items?.length > 0 && (
            <div className="space-y-2.5">
              {retakeComparison.items.map((item, idx) => {
                const meta = RETAKE_STATUS_META[item.status] || RETAKE_STATUS_META.unchanged
                return (
                  <div
                    key={idx}
                    className="p-3.5 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-start gap-2.5"
                  >
                    <span
                      className={`px-2.5 py-0.5 rounded-full text-xs font-medium border shrink-0 self-start ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-white">{item.priority}</p>
                      <p className="text-xs text-slate-300 leading-relaxed">{item.evidence}</p>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Interactive Audio Player + Pitch Contour + Clickable Timestamp Anchors */}
      {(acousticData || audioUrl || timestamps.length > 0) && (
        <div className="glass-card rounded-2xl p-6 space-y-5">
          {acousticData && (
            <PitchContourChart
              acousticData={acousticData}
              currentTime={currentTime}
              timestamps={timestamps}
              activeAnchorIndex={activeAnchorIdx}
              onSeek={audioUrl ? handleSeek : undefined}
              onSelectAnchor={handlePlayAnchor}
            />
          )}

          {audioUrl && (
            <audio
              ref={audioRef}
              controls
              src={audioUrl}
              onTimeUpdate={handleAudioTimeUpdate}
              onPlay={() => setIsAudioPlaying(true)}
              onPause={() => setIsAudioPlaying(false)}
              onEnded={() => {
                setIsAudioPlaying(false)
                stopAtRef.current = null
              }}
              className="w-full h-12 rounded-lg"
              style={{ filter: 'sepia(20%) saturate(70%) grayscale(1) contrast(99%) invert(12%)' }}
            />
          )}

          {timestamps.length > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">
                  {audioUrl
                    ? '关键听感时间锚点（点击跳转播放 / 再次点击暂停）'
                    : '关键听感时间锚点（历史记录不含原音频，点击切换详解）'}
                </h3>
                <span className="text-xs text-slate-500">绿标为亮点 · 橙标为待改进</span>
              </div>

              <div className="flex flex-wrap gap-2">
                {timestamps.map((anchor, idx) => {
                  const isHighlight = anchor.type === 'highlight'
                  const isActive = activeAnchorIdx === idx
                  const isPlayingThis = isActive && isAudioPlaying && Boolean(audioUrl)
                  return (
                    <button
                      type="button"
                      key={`${anchor.start_sec}-${idx}`}
                      onClick={() => handlePlayAnchor(anchor, idx)}
                      className={`
                        inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-medium border transition-all
                        ${
                          isHighlight
                            ? isActive
                              ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                            : isActive
                              ? 'bg-coral-500/25 border-coral-400 text-coral-100'
                              : 'bg-coral-500/10 border-coral-500/30 text-coral-200 hover:bg-coral-500/20'
                        }
                      `}
                    >
                      <span className="font-mono text-[11px] opacity-90">
                        {isPlayingThis ? '❚❚' : audioUrl ? '▶' : '●'}{' '}
                        {formatSecLabel(anchor.start_sec)}–{formatSecLabel(anchor.end_sec)}
                      </span>
                      <span>{anchor.label}</span>
                    </button>
                  )
                })}
              </div>

              {activeAnchor && (
                <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-700/80 text-sm text-slate-200 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <span className="px-2 py-0.5 rounded text-xs font-medium bg-slate-800 text-coral-300 shrink-0">
                      {formatAspectName(activeAnchor.dimension)}
                    </span>
                    <p className="leading-relaxed">{activeAnchor.detail}</p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-start text-[11px]">
                    {anchorVotes[activeAnchorIdx] ? (
                      <span className="text-slate-400">
                        {anchorVotes[activeAnchorIdx] === 'helpful' ? '已记为准确' : '已记为偏差'}
                      </span>
                    ) : (
                      <>
                        <span className="text-slate-500">准吗？</span>
                        <button
                          type="button"
                          onClick={() => handleAnchorVote(activeAnchorIdx, activeAnchor, 'helpful')}
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-emerald-500/20 text-slate-300 hover:text-emerald-300 transition-colors"
                        >
                          准
                        </button>
                        <button
                          type="button"
                          onClick={() => handleAnchorVote(activeAnchorIdx, activeAnchor, 'inaccurate')}
                          className="px-2 py-0.5 rounded bg-slate-800 hover:bg-amber-500/20 text-slate-300 hover:text-amber-300 transition-colors"
                        >
                          偏了
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tabbed Detail Area */}
      <div ref={detailSectionRef} className="space-y-4 scroll-mt-6">
        {aspectKeys.length > 0 && (
          <div className="flex gap-2 overflow-x-auto pb-1">
            {aspectKeys.map((tabKey) => (
              <button
                type="button"
                key={tabKey}
                onClick={() => setActiveTab(tabKey)}
                className={`
                  px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-all
                  ${
                    activeTab === tabKey
                      ? 'bg-coral-500 text-white shadow'
                      : 'bg-slate-800/90 text-slate-400 hover:text-white hover:bg-slate-700'
                  }
                `}
              >
                {formatAspectName(tabKey)}
              </button>
            ))}
          </div>
        )}

        {/* Main Content Card */}
        <div className="glass-card rounded-2xl p-6">
          {isUnified && activeTab === 'practice' ? (
            <PracticePlanView
              plan={feedback.practice_plan}
              baseRootMidi={resolveStartingRootMidi(acousticData, feedback)}
              onRetake={onRetake}
            />
          ) : isUnified ? (
            <div>
              <div className="flex items-center justify-between gap-2 mb-4">
                <h2 className="text-xl font-semibold text-coral-400">
                  {formatAspectName(activeTab)}
                </h2>
                {feedback.scores?.[activeTab] != null && (
                  <span className="px-3 py-1 rounded-full bg-coral-500/15 text-coral-300 text-sm font-semibold">
                    {Number(feedback.scores[activeTab]).toFixed(1)} / 10
                  </span>
                )}
              </div>
              <div className="feedback-content prose prose-invert max-w-none">
                <FormattedFeedback text={feedback.aspects?.[activeTab]} />
              </div>
            </div>
          ) : isLegacyDetailed ? (
            <div>
              <h2 className="text-xl font-semibold text-coral-400 mb-4">
                {formatAspectName(activeTab)}
              </h2>
              <div className="feedback-content prose prose-invert max-w-none">
                <FormattedFeedback text={feedback.aspects[activeTab]} />
              </div>
            </div>
          ) : (
            <div>
              <h2 className="text-xl font-semibold text-coral-400 mb-4">综合声乐诊断报告</h2>
              <div className="feedback-content prose prose-invert max-w-none">
                <FormattedFeedback text={feedback.analysis} />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Lightweight Accuracy Feedback Loop (for AI prompt/eval iteration) */}
      {isUnified && (
        <div className="glass-card rounded-2xl px-5 py-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-slate-300">
              这份 AI 声乐诊断对你准确、有帮助吗？（匿名记录，仅用于持续校准声乐教练）
            </span>
            <div className="flex items-center gap-2">
              {reportVote === 'helpful' || reportVote === 'submitted' ? (
                <span className="text-xs text-emerald-400 font-medium">
                  ✓ 感谢反馈，已记录用于后续迭代优化
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => handleReportVote('helpful')}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 transition-colors"
                  >
                    挺准的
                  </button>
                  <button
                    type="button"
                    onClick={() => handleReportVote('inaccurate')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                      reportVote === 'picking_reason'
                        ? 'bg-amber-500/25 border-amber-400 text-amber-200'
                        : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border-slate-700'
                    }`}
                  >
                    有偏差
                  </button>
                </>
              )}
            </div>
          </div>

          {reportVote === 'picking_reason' && (
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/80 text-xs">
              <span className="text-slate-400">主要哪里不够准？（点一下即可提交）</span>
              {FEEDBACK_REASONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleReportVote('inaccurate', item.id)}
                  className="px-2.5 py-1 rounded-full bg-slate-900 hover:bg-amber-500/20 text-slate-200 hover:text-amber-200 border border-slate-700 hover:border-amber-500/40 transition-colors"
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Quick Actions */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <ActionCard
          icon={
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
          }
          title="导出诊断报告"
          description="下载为本地 .txt 文本"
          onClick={() => downloadFeedback(feedback)}
        />
        <ActionCard
          icon={
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
            </svg>
          }
          title={copied ? '已复制到剪贴板' : '复制报告全文'}
          description="方便记录或分享练习笔记"
          onClick={handleCopy}
        />
        <ActionCard
          icon={
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          }
          title={isUnified && onRetake ? '复测对比进步' : '重新上传录音'}
          description={isUnified && onRetake ? '练完再唱一遍看分数变化' : '对比不同唱段的表现'}
          onClick={isUnified && onRetake ? onRetake : onReset}
        />
      </div>
    </div>
  )
}

function PracticePlanView({ plan, baseRootMidi = 60, onRetake }) {
  const priorities = plan?.top_priorities || []
  const exercises = plan?.exercises || []

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-coral-400 mb-3">最优先突破的 Top 3 核心问题</h2>
        {priorities.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {priorities.map((item, idx) => (
              <div
                key={idx}
                className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 flex items-start gap-3"
              >
                <span className="w-6 h-6 rounded-full bg-coral-500/20 text-coral-300 text-xs font-bold flex items-center justify-center shrink-0">
                  {idx + 1}
                </span>
                <p className="text-sm text-slate-200 leading-relaxed">{item}</p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-slate-400">暂无优先改进项。</p>
        )}
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h3 className="text-lg font-semibold text-white">今日针对性练声动作（内置钢琴跟练音阶）</h3>
          <span className="text-xs text-slate-400">已按你的实测音域自动定调，可随时升降半音</span>
        </div>
        {exercises.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {exercises.map((ex, idx) => (
              <div
                key={idx}
                className="p-5 rounded-xl bg-slate-900/60 border border-slate-700/70 flex flex-col justify-between gap-2"
              >
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="font-semibold text-white">{ex.name}</h4>
                    <span className="px-2.5 py-0.5 rounded-full text-xs bg-coral-500/15 text-coral-300 shrink-0">
                      {ex.duration}
                    </span>
                  </div>
                  <p className="text-xs text-sky-300">目标：{ex.target}</p>
                  <p className="text-sm text-slate-300 leading-relaxed">{ex.steps}</p>
                </div>

                <PracticeGuideBar
                  exercise={ex}
                  baseRootMidi={baseRootMidi}
                  onRetake={onRetake}
                />
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-slate-400">该历史记录未保存练声动作明细（旧版本记录）。</p>
        )}
      </div>
    </div>
  )
}

function renderInlineBold(text) {
  if (!text.includes('**')) return text
  const parts = text.split(/\*\*(.*?)\*\*/g)
  return parts.map((part, j) =>
    j % 2 === 1 ? (
      <strong key={j} className="text-white font-semibold">
        {part}
      </strong>
    ) : (
      part
    )
  )
}

function FormattedFeedback({ text }) {
  if (!text) return <p className="text-slate-400">暂无诊断内容。</p>

  const lines = text.split('\n')

  return (
    <div className="space-y-2">
      {lines.map((rawLine, i) => {
        const line = rawLine.trim()
        if (!line) return <div key={i} className="h-2" />
        if (line.startsWith('### ')) {
          return (
            <h3 key={i} className="text-slate-200 font-semibold mt-4">
              {renderInlineBold(line.slice(4))}
            </h3>
          )
        }
        if (line.startsWith('## ')) {
          return (
            <h2 key={i} className="text-coral-400 font-semibold mt-6">
              {renderInlineBold(line.slice(3))}
            </h2>
          )
        }
        if (line.startsWith('# ')) {
          return (
            <h2 key={i} className="text-coral-400 font-bold text-xl mt-6">
              {renderInlineBold(line.slice(2))}
            </h2>
          )
        }
        if (line.startsWith('- ') || line.startsWith('* ')) {
          return (
            <li key={i} className="text-slate-300 ml-5 list-disc leading-relaxed">
              {renderInlineBold(line.slice(2))}
            </li>
          )
        }
        if (/^\d+\.\s/.test(line)) {
          return (
            <li key={i} className="text-slate-300 ml-5 list-decimal leading-relaxed">
              {renderInlineBold(line.replace(/^\d+\.\s/, ''))}
            </li>
          )
        }
        return (
          <p key={i} className="text-slate-300 leading-relaxed">
            {renderInlineBold(line)}
          </p>
        )
      })}
    </div>
  )
}

function ActionCard({ icon, title, description, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="p-4 rounded-xl bg-slate-800/50 hover:bg-slate-800 border border-slate-700/50 hover:border-slate-600 text-left transition-all group"
    >
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-lg bg-slate-700 group-hover:bg-coral-500/20 flex items-center justify-center text-slate-400 group-hover:text-coral-400 transition-colors">
          {icon}
        </div>
        <div>
          <p className="font-medium text-white">{title}</p>
          <p className="text-xs text-slate-500">{description}</p>
        </div>
      </div>
    </button>
  )
}

function formatAspectName(aspect) {
  const names = {
    practice: '今日练声处方',
    pitch: '音准控制',
    timing: '节奏律动',
    breath: '气息支撑',
    tone: '音色共鸣',
    expression: '情感表达',
    technique: '演唱技巧',
    improvements: '练声处方',
  }
  return names[aspect] || aspect
}

function buildReportPlainText(feedback) {
  let content = `声乐演唱 AI 诊断报告\n${'='.repeat(50)}\n`
  content += `音频文件: ${feedback.audio_file}\n`
  content += `生成时间: ${new Date().toLocaleString()}\n`

  if (feedback.type === 'unified' && feedback.scores) {
    content += `综合评分: ${feedback.overall_score} / 10\n\n`
    content += `【综合总评】\n${feedback.summary}\n\n`
    content += `【六维评分】\n`
    for (const dim of DIMENSION_META) {
      content += `- ${dim.label}: ${feedback.scores[dim.key]} / 10\n`
    }
    if (feedback.timestamps?.length) {
      content += `\n【关键时间锚点】\n`
      for (const ts of feedback.timestamps) {
        content += `- [${formatSecLabel(ts.start_sec)}-${formatSecLabel(ts.end_sec)}] ${ts.label}: ${ts.detail}\n`
      }
    }
    if (feedback.retake_comparison) {
      content += `\n【复测定向复查】\n${feedback.retake_comparison.overall_verdict}\n`
      for (const item of feedback.retake_comparison.items || []) {
        const statusText = RETAKE_STATUS_META[item.status]?.label || item.status
        content += `- [${statusText}] ${item.priority}：${item.evidence}\n`
      }
    }
    if (feedback.practice_plan) {
      content += `\n【Top 3 优先突破点】\n`
      ;(feedback.practice_plan.top_priorities || []).forEach((p, idx) => {
        content += `${idx + 1}. ${p}\n`
      })
      content += `\n【今日练声动作】\n`
      for (const ex of feedback.practice_plan.exercises || []) {
        content += `- ${ex.name}（${ex.duration}｜目标：${ex.target}）：${ex.steps}\n`
      }
    }
    if (feedback.aspects) {
      for (const dim of DIMENSION_META) {
        if (feedback.aspects[dim.key]) {
          content += `\n## ${dim.label}\n${feedback.aspects[dim.key]}\n`
        }
      }
    }
    return content
  }

  if (feedback.aspects) {
    for (const [aspect, text] of Object.entries(feedback.aspects)) {
      content += `\n## ${formatAspectName(aspect)}\n${text}\n`
    }
    return content
  }

  return content + '\n' + (feedback.analysis || '')
}

function downloadFeedback(feedback) {
  const content = buildReportPlainText(feedback)
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `vocal-coach-report-${Date.now()}.txt`
  a.click()
  URL.revokeObjectURL(url)
}

async function copyToClipboard(feedback) {
  try {
    await navigator.clipboard.writeText(buildReportPlainText(feedback))
    return true
  } catch (err) {
    console.error('Failed to copy:', err)
    return false
  }
}
