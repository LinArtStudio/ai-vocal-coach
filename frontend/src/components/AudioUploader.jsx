import { useState, useRef, useCallback } from 'react'
import AudioRecorder from './AudioRecorder'

const ACCEPTED_FORMATS = '.wav,.mp3,.flac,.m4a,.ogg'
const DEFAULT_MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024
const BROWSER_DECODE_MAX_BYTES = 50 * 1024 * 1024

function formatLimitLabel(bytes) {
  const mb = bytes / (1024 * 1024)
  return mb >= 1 ? `${Math.round(mb)}MB` : `${Math.round(bytes / 1024)}KB`
}

export default function AudioUploader({
  onFileSelect,
  samples = [],
  loadingSampleId = null,
  onSampleSelect,
  compareRecord = null,
  onClearCompare,
  inputMode: controlledMode,
  onInputModeChange,
  defaultMode = 'upload',
  maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
}) {
  const [internalMode, setInternalMode] = useState(defaultMode)
  const inputMode = controlledMode ?? internalMode
  const setInputMode = (nextMode) => {
    if (onInputModeChange) {
      onInputModeChange(nextMode)
    } else {
      setInternalMode(nextMode)
    }
  }

  const [isDragging, setIsDragging] = useState(false)
  const [localError, setLocalError] = useState(null)
  const fileInputRef = useRef(null)

  const validateAndSelect = useCallback(
    (file) => {
      setLocalError(null)
      if (!isValidAudioFile(file)) {
        setLocalError('暂不支持该文件格式，请上传 WAV、MP3、FLAC、M4A 或 OGG 音频。')
        return
      }
      if (file.size === 0) {
        setLocalError('所选音频文件为空，请重新选择有效音频。')
        return
      }
      if (file.size > Math.max(maxFileSizeBytes, BROWSER_DECODE_MAX_BYTES)) {
        setLocalError('音频文件超过 50MB 浏览器解码上限，请先压缩或分段后再上传。')
        return
      }
      onFileSelect(file)
    },
    [maxFileSizeBytes, onFileSelect]
  )

  const handleDrag = useCallback((e) => {
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const handleDragIn = useCallback((e) => {
    e.preventDefault()
    e.stopPropagation()
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      setIsDragging(true)
    }
  }, [])

  const handleDragOut = useCallback((e) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)
  }, [])

  const handleDrop = useCallback(
    (e) => {
      e.preventDefault()
      e.stopPropagation()
      setIsDragging(false)

      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        validateAndSelect(e.dataTransfer.files[0])
        e.dataTransfer.clearData()
      }
    },
    [validateAndSelect]
  )

  const handleFileChange = useCallback(
    (e) => {
      if (e.target.files && e.target.files.length > 0) {
        validateAndSelect(e.target.files[0])
      }
    },
    [validateAndSelect]
  )

  const isValidAudioFile = (file) => {
    const validTypes = [
      'audio/wav',
      'audio/x-wav',
      'audio/mpeg',
      'audio/mp3',
      'audio/flac',
      'audio/mp4',
      'audio/m4a',
      'audio/x-m4a',
      'audio/ogg',
    ]
    return validTypes.includes(file.type) || /\.(wav|mp3|flac|m4a|ogg)$/i.test(file.name)
  }

  const handleClick = () => {
    fileInputRef.current?.click()
  }

  return (
    <div className="space-y-6">
      {/* Retake Comparison Banner */}
      {compareRecord && (
        <div className="p-4 rounded-xl bg-sky-500/10 border border-sky-500/30 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-sm text-sky-200">
            <span className="w-2.5 h-2.5 rounded-full bg-sky-400 shrink-0" />
            <span>
              复测对比模式：本次诊断完成后，将与基准「
              <strong className="text-white">{compareRecord.audio_file}</strong>（综合{' '}
              {Number(compareRecord.overall_score ?? 0).toFixed(1)} 分）」在雷达图上叠加对比
            </span>
          </div>
          {onClearCompare && (
            <button
              type="button"
              onClick={onClearCompare}
              className="text-xs text-sky-300 hover:text-white underline underline-offset-2 shrink-0"
            >
              取消对比
            </button>
          )}
        </div>
      )}

      {/* Dual Entry Switcher: Upload vs Direct Mic Recording */}
      <div className="flex justify-center">
        <div className="inline-flex p-1 rounded-xl bg-slate-900/80 border border-slate-800">
          <button
            type="button"
            onClick={() => {
              setInputMode('upload')
              setLocalError(null)
            }}
            className={`px-5 py-2 rounded-lg text-sm font-medium transition-all ${
              inputMode === 'upload'
                ? 'bg-coral-500 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            上传本地音频
          </button>
          <button
            type="button"
            onClick={() => {
              setInputMode('record')
              setLocalError(null)
            }}
            className={`px-5 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-1.5 ${
              inputMode === 'record'
                ? 'bg-coral-500 text-white shadow'
                : 'text-slate-400 hover:text-white'
            }`}
          >
            <span className="w-2 h-2 rounded-full bg-current" />
            麦克风直接录唱
          </button>
        </div>
      </div>

      {/* Mode A: Upload Dropzone */}
      {inputMode === 'upload' ? (
        <div
          onDragEnter={handleDragIn}
          onDragLeave={handleDragOut}
          onDragOver={handleDrag}
          onDrop={handleDrop}
          onClick={handleClick}
          className={`
            drop-zone relative cursor-pointer
            border-2 border-dashed rounded-2xl p-9 md:p-11
            transition-all duration-300 ease-out
            ${
              isDragging
                ? 'active border-coral-500 bg-coral-500/10'
                : 'border-slate-700 hover:border-slate-500 bg-slate-800/30'
            }
          `}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={ACCEPTED_FORMATS}
            onChange={handleFileChange}
            className="hidden"
          />

          <div className="flex flex-col items-center gap-5">
            <div
              className={`
                relative w-20 h-20 rounded-2xl
                bg-gradient-to-br from-coral-500/20 to-coral-600/10
                flex items-center justify-center
                ${isDragging ? 'scale-110' : ''}
                transition-transform duration-300
              `}
            >
              <svg
                className={`w-10 h-10 ${isDragging ? 'text-coral-400' : 'text-coral-500'} transition-colors`}
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                />
              </svg>
              <div className="absolute inset-0 rounded-2xl border border-coral-500/20 animate-pulse-slow" />
            </div>

            <div className="text-center">
              <p className="text-lg font-medium text-white mb-1.5">
                {isDragging ? '松开即可上传音频' : '拖拽你的演唱录音到这里'}
              </p>
              <p className="text-slate-400 text-sm">
                或{' '}
                <span className="text-coral-400 hover:text-coral-300 underline underline-offset-2">
                  点击选择本地文件
                </span>
              </p>
            </div>

            <div className="flex flex-wrap justify-center gap-2">
              {['WAV', 'MP3', 'FLAC', 'M4A', 'OGG'].map((format) => (
                <span
                  key={format}
                  className="px-3 py-1 rounded-full text-xs font-medium bg-slate-700/50 text-slate-300"
                >
                  {format}
                </span>
              ))}
            </div>

            <p className="text-xs text-slate-500">
              支持最大 <span className="text-slate-300">50MB</span> 完整歌曲：超过{' '}
              <span className="text-slate-300">45 秒或 7MB</span>{' '}
              时，浏览器将自动框选 30 秒高潮副歌并无损转码，兼顾极速响应与高负载降级保护
            </p>
          </div>
        </div>
      ) : (
        <AudioRecorder onRecordComplete={onFileSelect} />
      )}

      {localError && (
        <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
          {localError}
        </div>
      )}

      {/* Built-in vocal samples */}
      {samples.length > 0 && (
        <section className="glass-card rounded-2xl p-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-5">
            <div>
              <h2 className="text-base font-semibold text-white">
                手头没有录音？试试内置声乐示范片段
              </h2>
              <p className="text-xs text-slate-400 mt-1">
                载入真实人声片段试听并查看物理音高曲线，或一键发起实时 AI 诊断
              </p>
            </div>
            <span className="text-xs text-slate-500">来源：VocalSet (CC BY 4.0)</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {samples.map((sample) => {
              const isLoadingThis = loadingSampleId === sample.id
              const isBusy = Boolean(loadingSampleId)

              return (
                <div
                  key={sample.id}
                  className="rounded-xl border border-slate-700/70 bg-slate-900/50 p-4 flex flex-col justify-between gap-4 hover:border-slate-600 transition-colors"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-2">
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-coral-500/15 text-coral-300">
                        {sample.tag}
                      </span>
                      <span className="text-xs text-slate-500">{sample.duration}</span>
                    </div>
                    <h3 className="font-medium text-white text-sm mb-1.5">{sample.title}</h3>
                    <p className="text-xs text-slate-400 leading-relaxed">{sample.description}</p>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onSampleSelect?.(sample, false)}
                      className="flex-1 py-2 px-3 rounded-lg text-xs font-medium border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {isLoadingThis ? '加载中...' : '试听音频'}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onSampleSelect?.(sample, true)}
                      className="flex-1 py-2 px-3 rounded-lg text-xs font-semibold bg-coral-500 hover:bg-coral-600 text-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {isLoadingThis ? '准备中...' : '一键诊断'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}
