import { midiToNoteName } from '../utils/pitchAnalyzer'

function formatSec(sec) {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
}

/**
 * Interactive SVG Pitch Contour + RMS energy chart.
 * Syncs with HTMLAudioElement playhead and highlights AI timestamp anchor windows.
 */
export default function PitchContourChart({
  acousticData,
  currentTime = 0,
  timestamps = [],
  activeAnchorIndex = null,
  trimRange = null,
  onSeek,
  onSelectAnchor,
}) {
  if (!acousticData || !acousticData.duration_sec) return null

  const width = 680
  const height = 172
  const padLeft = 42
  const padRight = 14
  const padTop = 16
  const padBottom = 26
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const duration = Math.max(0.5, acousticData.duration_sec)
  const pitchPoints = acousticData.pitch_points || []
  const energyCurve = acousticData.energy_curve || []

  const voicedMidis = pitchPoints.filter((p) => p.midi != null).map((p) => p.midi)
  const minMidi = voicedMidis.length ? Math.floor(Math.min(...voicedMidis) - 2) : 55
  const maxMidi = voicedMidis.length ? Math.ceil(Math.max(...voicedMidis) + 2) : 75
  const midiSpan = Math.max(6, maxMidi - minMidi)

  const xForTime = (t) => padLeft + (Math.max(0, Math.min(duration, t)) / duration) * plotW
  const yForMidi = (midi) => padTop + (1 - (midi - minMidi) / midiSpan) * plotH

  // Build continuous polyline segments across voiced runs (break on pauses/unvoiced frames)
  const segments = []
  let currentSeg = []
  for (let i = 0; i < pitchPoints.length; i++) {
    const pt = pitchPoints[i]
    if (pt.midi != null) {
      currentSeg.push(`${xForTime(pt.t).toFixed(1)},${yForMidi(pt.midi).toFixed(1)}`)
    } else if (currentSeg.length > 0) {
      if (currentSeg.length >= 2) segments.push(currentSeg.join(' '))
      currentSeg = []
    }
  }
  if (currentSeg.length >= 2) segments.push(currentSeg.join(' '))

  // Build subtle RMS energy fill along the bottom of the plot
  const energyPath = (() => {
    if (!energyCurve.length) return ''
    const baseY = padTop + plotH
    const pts = energyCurve.map((e) => {
      const x = xForTime(e.t).toFixed(1)
      const y = (baseY - e.level * (plotH * 0.42)).toFixed(1)
      return `L ${x} ${y}`
    })
    return `M ${xForTime(energyCurve[0].t).toFixed(1)} ${baseY} ${pts.join(' ')} L ${xForTime(
      energyCurve[energyCurve.length - 1].t
    ).toFixed(1)} ${baseY} Z`
  })()

  // Y-axis guide ticks (3 musical notes)
  const yTicks = [minMidi, Math.round((minMidi + maxMidi) / 2), maxMidi]
  const xTickCount = 4
  const xTicks = Array.from({ length: xTickCount + 1 }, (_, i) => (duration * i) / xTickCount)

  const handleSvgClick = (e) => {
    if (!onSeek) return
    const rect = e.currentTarget.getBoundingClientRect()
    const relX = ((e.clientX - rect.left) / rect.width) * width
    const clamped = Math.max(padLeft, Math.min(padLeft + plotW, relX))
    const targetSec = ((clamped - padLeft) / plotW) * duration
    onSeek(targetSec)
  }

  return (
    <div className="w-full">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2 text-xs text-slate-400">
        <span className="font-medium text-slate-300">物理声学音高轮廓（DSP 实时提取）</span>
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-coral-400 inline-block" />
            人声音高线
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-sky-400/20 border border-sky-400/40 inline-block" />
            音量包络
          </span>
          {onSeek && <span className="text-slate-500">点击波形可跳转播放</span>}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        onClick={handleSvgClick}
        className={`w-full h-auto rounded-xl bg-slate-950/60 border border-slate-800/80 ${
          onSeek ? 'cursor-pointer' : ''
        }`}
        role="img"
        aria-label="人声音高轮廓曲线图"
      >
        {/* Horizontal pitch grid */}
        {yTicks.map((midi) => {
          const y = yForMidi(midi)
          return (
            <g key={midi}>
              <line
                x1={padLeft}
                y1={y}
                x2={padLeft + plotW}
                y2={y}
                stroke="rgba(148, 163, 184, 0.12)"
                strokeDasharray="3 3"
              />
              <text
                x={padLeft - 6}
                y={y + 3}
                textAnchor="end"
                className="fill-slate-500 text-[10px] font-mono"
              >
                {midiToNoteName(midi)}
              </text>
            </g>
          )
        })}

        {/* Highlighted AI timestamp anchor regions */}
        {timestamps.map((anchor, idx) => {
          const x1 = xForTime(anchor.start_sec)
          const x2 = Math.max(x1 + 4, xForTime(anchor.end_sec))
          const isActive = activeAnchorIndex === idx
          const isHighlight = anchor.type === 'highlight'
          const fill = isHighlight
            ? isActive
              ? 'rgba(16, 185, 129, 0.28)'
              : 'rgba(16, 185, 129, 0.12)'
            : isActive
              ? 'rgba(255, 107, 71, 0.30)'
              : 'rgba(255, 107, 71, 0.13)'
          const stroke = isHighlight ? 'rgba(16, 185, 129, 0.65)' : 'rgba(255, 107, 71, 0.65)'

          return (
            <rect
              key={`${anchor.start_sec}-${idx}`}
              x={x1}
              y={padTop}
              width={x2 - x1}
              height={plotH}
              fill={fill}
              stroke={isActive ? stroke : 'none'}
              strokeWidth={1.2}
              rx={3}
              onClick={(e) => {
                if (onSelectAnchor) {
                  e.stopPropagation()
                  onSelectAnchor(anchor, idx)
                }
              }}
              className="cursor-pointer transition-opacity"
            />
          )
        })}

        {/* RMS energy backdrop */}
        {energyPath && <path d={energyPath} fill="rgba(56, 189, 248, 0.15)" />}

        {/* Pitch contour lines */}
        {segments.map((pts, idx) => (
          <polyline
            key={idx}
            points={pts}
            fill="none"
            stroke="#ff8b6b"
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}

        {/* Optional chorus trim selection window overlay */}
        {trimRange &&
          typeof trimRange.start === 'number' &&
          typeof trimRange.end === 'number' &&
          trimRange.end > trimRange.start && (() => {
            const xStart = xForTime(trimRange.start)
            const xEnd = xForTime(trimRange.end)
            return (
              <g pointerEvents="none">
                {xStart > padLeft && (
                  <rect
                    x={padLeft}
                    y={padTop}
                    width={xStart - padLeft}
                    height={plotH}
                    fill="rgba(2, 6, 23, 0.68)"
                  />
                )}
                {xEnd < padLeft + plotW && (
                  <rect
                    x={xEnd}
                    y={padTop}
                    width={padLeft + plotW - xEnd}
                    height={plotH}
                    fill="rgba(2, 6, 23, 0.68)"
                  />
                )}
                <rect
                  x={xStart}
                  y={padTop}
                  width={Math.max(2, xEnd - xStart)}
                  height={plotH}
                  fill="rgba(255, 107, 71, 0.08)"
                  stroke="rgba(255, 139, 107, 0.85)"
                  strokeWidth={1.5}
                />
                <line
                  x1={xStart}
                  y1={padTop}
                  x2={xStart}
                  y2={padTop + plotH}
                  stroke="#ff6b47"
                  strokeWidth={2.5}
                />
                <line
                  x1={xEnd}
                  y1={padTop}
                  x2={xEnd}
                  y2={padTop + plotH}
                  stroke="#ff6b47"
                  strokeWidth={2.5}
                />
              </g>
            )
          })()}

        {/* Empty state hint if no clear pitch detected */}
        {segments.length === 0 && (
          <text
            x={padLeft + plotW / 2}
            y={padTop + plotH / 2}
            textAnchor="middle"
            className="fill-slate-500 text-[12px]"
          >
            未检测到明显单音基频（可能伴奏较重或音量较轻），AI 仍将直接听辨原始音频
          </text>
        )}

        {/* Synchronized audio playhead */}
        {currentTime > 0 && currentTime <= duration && (
          <line
            x1={xForTime(currentTime)}
            y1={padTop}
            x2={xForTime(currentTime)}
            y2={padTop + plotH}
            stroke="#f8fafc"
            strokeWidth={1.5}
            strokeDasharray="2 2"
          />
        )}

        {/* Time axis labels */}
        {xTicks.map((t, i) => (
          <text
            key={i}
            x={xForTime(t)}
            y={height - 7}
            textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}
            className="fill-slate-500 text-[10px] font-mono"
          >
            {formatSec(t)}
          </text>
        ))}
      </svg>
    </div>
  )
}
