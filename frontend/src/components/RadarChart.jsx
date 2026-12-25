/**
 * Pure SVG 6-dimension vocal ability radar chart.
 * Supports optional dashed baseline overlay for Take 1 vs Take 2 retake progress comparison.
 */

export const DIMENSION_META = [
  { key: 'pitch', label: '音准控制', shortLabel: '音准' },
  { key: 'timing', label: '节奏律动', shortLabel: '节奏' },
  { key: 'breath', label: '气息支撑', shortLabel: '气息' },
  { key: 'tone', label: '音色共鸣', shortLabel: '音色' },
  { key: 'expression', label: '情感表达', shortLabel: '情感' },
  { key: 'technique', label: '演唱技巧', shortLabel: '技巧' },
]

function polarToCartesian(cx, cy, radius, angleRad) {
  return {
    x: cx + radius * Math.cos(angleRad),
    y: cy + radius * Math.sin(angleRad),
  }
}

export default function RadarChart({ scores, previousScores = null, size = 280 }) {
  if (!scores) return null

  const cx = size / 2
  const cy = size / 2
  const maxRadius = size * 0.34
  const levels = [2, 4, 6, 8, 10]
  const count = DIMENSION_META.length

  const angleFor = (index) => -Math.PI / 2 + (index * 2 * Math.PI) / count

  const buildPolygonPoints = (scoreMap) =>
    DIMENSION_META.map((dim, i) => {
      const val = Math.max(0, Math.min(10, Number(scoreMap?.[dim.key] ?? 0)))
      const pt = polarToCartesian(cx, cy, (val / 10) * maxRadius, angleFor(i))
      return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`
    }).join(' ')

  return (
    <div className="flex flex-col items-center">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="overflow-visible select-none"
        role="img"
        aria-label="六维声乐能力雷达图"
      >
        {/* Concentric web levels */}
        {levels.map((lvl) => {
          const r = (lvl / 10) * maxRadius
          const pts = DIMENSION_META.map((_, i) => {
            const p = polarToCartesian(cx, cy, r, angleFor(i))
            return `${p.x.toFixed(1)},${p.y.toFixed(1)}`
          }).join(' ')
          return (
            <polygon
              key={lvl}
              points={pts}
              fill="none"
              stroke="rgba(148, 163, 184, 0.16)"
              strokeWidth={lvl === 10 ? 1.2 : 1}
            />
          )
        })}

        {/* Axis spokes */}
        {DIMENSION_META.map((dim, i) => {
          const end = polarToCartesian(cx, cy, maxRadius, angleFor(i))
          return (
            <line
              key={dim.key}
              x1={cx}
              y1={cy}
              x2={end.x}
              y2={end.y}
              stroke="rgba(148, 163, 184, 0.18)"
              strokeWidth={1}
            />
          )
        })}

        {/* Optional baseline (previous take) dashed overlay */}
        {previousScores && (
          <polygon
            points={buildPolygonPoints(previousScores)}
            fill="rgba(56, 189, 248, 0.14)"
            stroke="#38bdf8"
            strokeWidth={2}
            strokeDasharray="5 4"
          />
        )}

        {/* Current take polygon */}
        <polygon
          points={buildPolygonPoints(scores)}
          fill="rgba(255, 107, 71, 0.24)"
          stroke="#ff6b47"
          strokeWidth={2.4}
          strokeLinejoin="round"
        />

        {/* Vertex dots and axis labels */}
        {DIMENSION_META.map((dim, i) => {
          const angle = angleFor(i)
          const val = Math.max(0, Math.min(10, Number(scores?.[dim.key] ?? 0)))
          const dotPt = polarToCartesian(cx, cy, (val / 10) * maxRadius, angle)
          const labelPt = polarToCartesian(cx, cy, maxRadius + 24, angle)

          return (
            <g key={dim.key}>
              <circle
                cx={dotPt.x}
                cy={dotPt.y}
                r={4}
                fill="#ff6b47"
                stroke="#0f172a"
                strokeWidth={1.5}
              />
              <text
                x={labelPt.x}
                y={labelPt.y - 3}
                textAnchor="middle"
                dominantBaseline="middle"
                className="fill-slate-200 text-[12px] font-medium"
              >
                {dim.shortLabel}
              </text>
              <text
                x={labelPt.x}
                y={labelPt.y + 11}
                textAnchor="middle"
                dominantBaseline="middle"
                className="fill-coral-400 text-[11px] font-semibold"
              >
                {val.toFixed(1)}
              </text>
            </g>
          )
        })}
      </svg>

      {/* Legend when comparing */}
      {previousScores && (
        <div className="flex items-center gap-5 text-xs text-slate-400 mt-1">
          <span className="flex items-center gap-1.5">
            <span className="w-3 h-0.5 bg-coral-500 inline-block" />
            本次复测
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-3 h-0.5 border-t-2 border-dashed border-sky-400 inline-block" />
            上次基准
          </span>
        </div>
      )}
    </div>
  )
}
