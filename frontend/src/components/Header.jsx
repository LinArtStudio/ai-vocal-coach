const STATUS_META = {
  ready: {
    dotClass: 'bg-emerald-500 animate-pulse',
    label: 'AI 引擎就绪',
  },
  missing_key: {
    dotClass: 'bg-amber-400',
    label: '未配置 API Key',
  },
  offline: {
    dotClass: 'bg-rose-500',
    label: '后端未连接',
  },
  checking: {
    dotClass: 'bg-slate-400 animate-pulse',
    label: '正在检查服务...',
  },
}

export default function Header({
  healthStatus = 'checking',
  historyCount = 0,
  onOpenHistory,
}) {
  const status = STATUS_META[healthStatus] || STATUS_META.checking

  return (
    <header className="border-b border-slate-800/50">
      <div className="container mx-auto px-4 py-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {/* Logo */}
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-coral-500 to-coral-600 flex items-center justify-center shadow-lg shadow-coral-500/25">
            <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2.5}
                d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
              />
            </svg>
          </div>
          <div>
            <h1 className="text-xl font-bold text-white">Vocal Coach AI</h1>
            <p className="text-xs text-slate-400">声乐演唱 AI 诊断教练</p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {onOpenHistory && (
            <button
              type="button"
              onClick={onOpenHistory}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-900/70 hover:bg-slate-800 border border-slate-800 text-xs text-slate-300 transition-colors"
            >
              <svg className="w-3.5 h-3.5 text-coral-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <span>练习记录</span>
              {historyCount > 0 && (
                <span className="px-1.5 py-0.2 rounded-full bg-coral-500/20 text-coral-300 font-semibold">
                  {historyCount}
                </span>
              )}
            </button>
          )}

          {/* Live backend status indicator */}
          <div className="flex items-center gap-2 text-sm px-3 py-1.5 rounded-full bg-slate-900/60 border border-slate-800">
            <span className={`w-2 h-2 rounded-full ${status.dotClass}`}></span>
            <span className="text-slate-300 text-xs hidden sm:inline">{status.label}</span>
          </div>
        </div>
      </div>
    </header>
  )
}
