import { useEffect, useRef, useState } from 'react'
import PitchContourChart from './PitchContourChart'
import RadarChart, { DIMENSION_META } from './RadarChart'

const BAR_HEIGHTS = [35, 65, 45, 80, 55, 90, 60, 75, 40, 85, 50, 65]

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
    return { text: `+${diff.toFixed(1)}`, className: 'text-emerald-300 bg-emerald-500/15' }
  }
  return { text: diff.toFixed(1), className: 'text-amber-300 bg-amber-500/15' }
}

export default function LoadingState({
  acousticData = null,
  audioUrl = null,
  streamState = {},
  partialFeedback = null,
  compareRecord = null,
  onCancel,
}) {
  const audioRef = useRef(null)
  const stopAtRef = useRef(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [activeAnchorIdx, setActiveAnchorIdx] = useState(0)
  const [elapsedSec, setElapsedSec] = useState(0)

  useEffect(() => {
    const startedAt = Date.now()
    const id = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => clearInterval(id)
  }, [])

  const progress = Math.max(8, Math.min(99, streamState.progress ?? 12))
  const message = streamState.message || '正在连接 AI 声乐教练并解析音频特征...'
  const chars = streamState.chars || 0
  const summaryPreview = partialFeedback?.summary || streamState.summaryPreview || ''
  const hasPartialRadar = Boolean(partialFeedback?.scores)
  const partialTimestamps = partialFeedback?.timestamps || []

  const handleTimeUpdate = (e) => {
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
    setActiveAnchorIdx(idx)
    if (!audioRef.current) return
    stopAtRef.current = anchor.end_sec
    audioRef.current.currentTime = anchor.start_sec
    audioRef.current.play().catch(() => {})
  }

  // Progressive Streaming Reveal Mode: Radar + Summary + Timestamps already live!
  if (hasPartialRadar) {
    const overallDelta =
      typeof partialFeedback.overall_score === 'number' && compareRecord
        ? formatDelta(partialFeedback.overall_score, compareRecord.overall_score)
        : null
    const activeAnchor =
      partialTimestamps.length > 0
        ? partialTimestamps[Math.min(activeAnchorIdx, partialTimestamps.length - 1)]
        : null

    return (
      <div className="space-y-6">
        {/* Live Compact Streaming Progress Banner */}
        <div className="glass-card rounded-2xl p-4 border border-coral-500/30 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="w-2.5 h-2.5 rounded-full bg-coral-400 animate-pulse shrink-0" />
              <span className="text-sm font-medium text-white">{message}</span>
              <span className="text-xs text-slate-400">
                {progress}%{chars > 0 ? ` · 已生成 ${chars} 字符` : ''}
              </span>
            </div>
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                className="text-xs text-slate-400 hover:text-white underline underline-offset-2"
              >
                取消分析
              </button>
            )}
          </div>
          <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-coral-500 to-amber-400 transition-all duration-500"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>

        {/* Early Rendered 6D Radar + Summary + Dimension Scores */}
        <div className="glass-card rounded-2xl p-6">
          <div className="flex items-center justify-between gap-2 mb-4">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
              <span className="w-2 h-2 rounded-full bg-emerald-400" />
              评分雷达与总评已流式出炉，可先浏览并点听音频
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
            <div className="lg:col-span-5 flex justify-center">
              <RadarChart
                scores={partialFeedback.scores}
                previousScores={compareRecord?.scores || null}
              />
            </div>

            <div className="lg:col-span-7 space-y-4">
              {typeof partialFeedback.overall_score === 'number' && (
                <div className="flex flex-wrap items-baseline gap-3">
                  <span className="text-5xl font-bold bg-gradient-to-r from-coral-400 to-amber-300 bg-clip-text text-transparent">
                    {Number(partialFeedback.overall_score).toFixed(1)}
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
              )}

              {summaryPreview && (
                <p className="text-sm text-slate-200 leading-relaxed bg-slate-900/60 border border-slate-800 rounded-xl p-4">
                  {summaryPreview}
                </p>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {DIMENSION_META.map((dim) => {
                  const val = Number(partialFeedback.scores[dim.key] ?? 0)
                  const delta = formatDelta(val, compareRecord?.scores?.[dim.key])
                  return (
                    <div
                      key={dim.key}
                      className="p-2.5 rounded-xl bg-slate-900/60 border border-slate-800/80"
                    >
                      <div className="flex items-center justify-between text-xs mb-1.5">
                        <span className="text-slate-300">{dim.shortLabel}</span>
                        <div className="flex items-center gap-1">
                          {delta && (
                            <span className={`px-1 rounded text-[10px] font-semibold ${delta.className}`}>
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
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Early Pitch Contour + Live Clickable Timestamps */}
        {(acousticData || audioUrl || partialTimestamps.length > 0) && (
          <div className="glass-card rounded-2xl p-6 space-y-4">
            {acousticData && (
              <PitchContourChart
                acousticData={acousticData}
                currentTime={currentTime}
                timestamps={partialTimestamps}
                activeAnchorIndex={activeAnchor ? Math.min(activeAnchorIdx, partialTimestamps.length - 1) : null}
                onSeek={audioUrl ? handleSeek : undefined}
                onSelectAnchor={handlePlayAnchor}
              />
            )}

            {audioUrl && (
              <audio
                ref={audioRef}
                controls
                src={audioUrl}
                onTimeUpdate={handleTimeUpdate}
                className="w-full h-11 rounded-lg"
                style={{ filter: 'sepia(20%) saturate(70%) grayscale(1) contrast(99%) invert(12%)' }}
              />
            )}

            {partialTimestamps.length > 0 ? (
              <div className="space-y-3">
                <p className="text-xs font-semibold text-white">
                  关键听感时间锚点已就绪（点击直接跳转播放）
                </p>
                <div className="flex flex-wrap gap-2">
                  {partialTimestamps.map((anchor, idx) => {
                    const isHighlight = anchor.type === 'highlight'
                    const isActive = activeAnchorIdx === idx
                    return (
                      <button
                        type="button"
                        key={`${anchor.start_sec}-${idx}`}
                        onClick={() => handlePlayAnchor(anchor, idx)}
                        className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-medium border transition-all ${
                          isHighlight
                            ? isActive
                              ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                            : isActive
                              ? 'bg-coral-500/25 border-coral-400 text-coral-100'
                              : 'bg-coral-500/10 border-coral-500/30 text-coral-200'
                        }`}
                      >
                        <span className="font-mono text-[11px]">
                          ▶ {formatSecLabel(anchor.start_sec)}–{formatSecLabel(anchor.end_sec)}
                        </span>
                        <span>{anchor.label}</span>
                      </button>
                    )
                  })}
                </div>
                {activeAnchor && (
                  <p className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 text-xs text-slate-300 leading-relaxed">
                    {activeAnchor.detail}
                  </p>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span className="w-2 h-2 rounded-full bg-coral-400 animate-ping" />
                正在定位音频中的关键亮点与问题时间戳...
              </div>
            )}
          </div>
        )}

        {/* Skeleton Placeholder for Remaining Detailed Aspects & Practice Plan */}
        <div className="glass-card rounded-2xl p-6 space-y-4">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <span className="w-2 h-2 rounded-full bg-coral-400 animate-pulse" />
            正在撰写六大声乐维度精讲与今日练声动作处方...
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 animate-pulse">
            <div className="h-24 rounded-xl bg-slate-800/60" />
            <div className="h-24 rounded-xl bg-slate-800/60" />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Instant (<1s) Physical Acoustic Preview Card */}
      {acousticData && (
        <div className="glass-card rounded-2xl p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                物理声学预检测已完成（已注入 AI 辅助防音高幻觉）
              </span>
              <h3 className="text-base font-semibold text-white mt-1">
                等待 AI 精讲期间，可先查看你的实时音高轮廓
              </h3>
            </div>
          </div>

          {/* 4 Instant Acoustic Stat Chips */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <StatChip label="音频时长" value={`${acousticData.duration_sec.toFixed(1)} 秒`} />
            <StatChip
              label="实测音域"
              value={
                acousticData.accompaniment_suspected
                  ? '含伴奏（以听感为准）'
                  : acousticData.min_note && acousticData.max_note
                    ? `${acousticData.min_note} ~ ${acousticData.max_note}`
                    : '未检出单音'
              }
            />
            <StatChip
              label="有效发声占比"
              value={`${Math.round((acousticData.voiced_ratio || 0) * 100)}%`}
            />
            <StatChip
              label="音量动态范围"
              value={acousticData.dynamic_range_db ? `${acousticData.dynamic_range_db} dB` : '--'}
            />
          </div>

          <PitchContourChart
            acousticData={acousticData}
            currentTime={currentTime}
            onSeek={audioUrl ? handleSeek : undefined}
          />

          {audioUrl && (
            <audio
              ref={audioRef}
              controls
              src={audioUrl}
              onTimeUpdate={handleTimeUpdate}
              className="w-full h-11 rounded-lg"
              style={{ filter: 'sepia(20%) saturate(70%) grayscale(1) contrast(99%) invert(12%)' }}
            />
          )}
        </div>
      )}

      {/* Real-time SSE Streaming Progress Card */}
      <div className="glass-card rounded-2xl p-8 text-center space-y-5">
        <div className="flex items-end justify-center gap-1.5 h-12">
          {BAR_HEIGHTS.map((height, i) => (
            <div
              key={i}
              className="loading-bar w-1.5 bg-gradient-to-t from-coral-600 to-coral-400 rounded-full"
              style={{
                height: `${height}%`,
                animationDelay: `${i * 0.08}s`,
              }}
            />
          ))}
        </div>

        <div>
          <h3 className="text-lg font-semibold text-white">{message}</h3>
          <p className="text-xs text-slate-400 mt-1">
            实时流式进度 {progress}% · 已耗时 {elapsedSec} 秒
            {chars > 0 ? ` · 已生成 ${chars} 字符` : ' · 正在聆听音频并思考首字响应'}
          </p>
        </div>

        {/* Real Progress Bar */}
        <div className="max-w-lg mx-auto">
          <div className="w-full h-2.5 rounded-full bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-coral-500 to-amber-400 transition-all duration-500"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>

        {/* Early Streaming Summary Preview */}
        {summaryPreview && (
          <div className="max-w-xl mx-auto p-4 rounded-xl bg-coral-500/10 border border-coral-500/25 text-left">
            <p className="text-xs font-semibold text-coral-300 mb-1">AI 教练总评抢先看</p>
            <p className="text-sm text-slate-200 leading-relaxed">{summaryPreview}</p>
          </div>
        )}

        {onCancel && (
          <div>
            <button
              type="button"
              onClick={onCancel}
              className="text-xs text-slate-500 hover:text-slate-300 underline underline-offset-2 transition-colors"
            >
              取消本次分析
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function StatChip({ label, value }) {
  return (
    <div className="rounded-xl bg-slate-900/70 border border-slate-800 px-3.5 py-2.5">
      <p className="text-[11px] text-slate-500">{label}</p>
      <p className="text-sm font-semibold text-white mt-0.5">{value}</p>
    </div>
  )
}
