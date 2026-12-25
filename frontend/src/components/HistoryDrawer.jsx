import { DIMENSION_META } from './RadarChart'

function formatDateTime(iso) {
  try {
    const d = new Date(iso)
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(
      d.getMinutes()
    ).padStart(2, '0')}`
  } catch {
    return ''
  }
}

export default function HistoryDrawer({
  open,
  records = [],
  onClose,
  onViewRecord,
  onSelectForRetake,
  onDelete,
  onClearAll,
}) {
  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Drawer Panel */}
      <aside className="relative z-10 w-full max-w-md bg-slate-900 border-l border-slate-800 h-full flex flex-col shadow-2xl">
        <div className="p-5 border-b border-slate-800 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-white">练习历史记录</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              保存在当前浏览器本地（最多保留最近 15 次完整诊断报告）
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            aria-label="关闭历史记录"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {records.length === 0 ? (
            <div className="text-center py-16 text-slate-500 text-sm">
              暂无练习记录，完成一次有效 AI 诊断后会自动保存在这里。
            </div>
          ) : (
            records.map((rec) => {
              const hasFullReport = Boolean(rec.aspects || rec.practice_plan?.exercises?.length)
              return (
                <div
                  key={rec.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium text-white text-sm truncate">{rec.audio_file}</p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {formatDateTime(rec.created_at)}
                        {rec.duration_sec ? ` · ${rec.duration_sec.toFixed(1)}s` : ''}
                        {rec.vocal_range ? ` · 音域 ${rec.vocal_range}` : ''}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <span className="text-xl font-bold text-coral-400">
                        {Number(rec.overall_score ?? 0).toFixed(1)}
                      </span>
                      <span className="text-xs text-slate-500"> / 10</span>
                    </div>
                  </div>

                  {rec.summary && (
                    <p className="text-xs text-slate-300 leading-relaxed line-clamp-2">
                      {rec.summary}
                    </p>
                  )}

                  {rec.scores && (
                    <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                      {DIMENSION_META.map((dim) => (
                        <div
                          key={dim.key}
                          className="flex items-center justify-between px-2 py-1 rounded bg-slate-900/90 text-slate-300"
                        >
                          <span className="text-slate-500">{dim.shortLabel}</span>
                          <span className="font-medium">
                            {Number(rec.scores[dim.key] ?? 0).toFixed(1)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    {onViewRecord && (
                      <button
                        type="button"
                        onClick={() => {
                          onViewRecord(rec)
                          onClose()
                        }}
                        className="flex-1 py-1.5 px-2.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 transition-colors"
                      >
                        {hasFullReport ? '查看完整报告' : '查看历史摘要'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        onSelectForRetake(rec)
                        onClose()
                      }}
                      className="flex-1 py-1.5 px-2.5 rounded-lg text-xs font-medium bg-coral-500/15 text-coral-300 hover:bg-coral-500/25 border border-coral-500/30 transition-colors"
                    >
                      设为基准复测
                    </button>
                    <button
                      type="button"
                      onClick={() => onDelete(rec.id)}
                      className="py-1.5 px-2 rounded-lg text-xs text-slate-500 hover:text-rose-400 hover:bg-slate-800 transition-colors"
                    >
                      删除
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>

        {records.length > 0 && (
          <div className="p-4 border-t border-slate-800 flex justify-end">
            <button
              type="button"
              onClick={onClearAll}
              className="text-xs text-slate-500 hover:text-rose-400 transition-colors"
            >
              清空全部本地记录
            </button>
          </div>
        )}
      </aside>
    </div>
  )
}
