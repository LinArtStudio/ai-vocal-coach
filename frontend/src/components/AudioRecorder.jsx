import { useEffect, useRef, useState } from 'react'
import { blobToWavFile } from '../utils/audioEncoder'

const MAX_RECORD_SECONDS = 60
const RECORD_SAMPLE_RATE = 24000

function formatTime(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0')
  const s = String(sec % 60).padStart(2, '0')
  return `${m}:${s}`
}

export default function AudioRecorder({ onRecordComplete }) {
  const [status, setStatus] = useState('idle') // idle | recording | encoding
  const [elapsed, setElapsed] = useState(0)
  const [level, setLevel] = useState(0)
  const [error, setError] = useState(null)

  const mediaRecorderRef = useRef(null)
  const streamRef = useRef(null)
  const chunksRef = useRef([])
  const timerRef = useRef(null)
  const rafRef = useRef(null)
  const audioCtxRef = useRef(null)
  const unmountedRef = useRef(false)

  const cleanupMedia = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {})
      audioCtxRef.current = null
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
    if (!unmountedRef.current) {
      setLevel(0)
    }
  }

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      const recorder = mediaRecorderRef.current
      if (recorder) {
        recorder.ondataavailable = null
        recorder.onstop = null
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop()
          } catch {
            // Ignore recorder stop errors during unmount
          }
        }
        mediaRecorderRef.current = null
      }
      chunksRef.current = []
      cleanupMedia()
    }
  }, [])

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop()
    }
  }

  const startRecording = async () => {
    setError(null)
    if (
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setError('当前浏览器环境不支持网页麦克风录音，请使用最新版 Chrome/Safari 或直接上传本地音频。')
      return
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
      if (unmountedRef.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }

      streamRef.current = stream
      chunksRef.current = []

      // Live input volume meter
      const AudioCtx = window.AudioContext || window.webkitAudioContext
      if (AudioCtx) {
        const ctx = new AudioCtx()
        audioCtxRef.current = ctx
        const source = ctx.createMediaStreamSource(stream)
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 256
        source.connect(analyser)
        const dataArray = new Uint8Array(analyser.frequencyBinCount)

        const tickMeter = () => {
          if (unmountedRef.current) return
          analyser.getByteTimeDomainData(dataArray)
          let sumSq = 0
          for (let i = 0; i < dataArray.length; i++) {
            const v = (dataArray[i] - 128) / 128
            sumSq += v * v
          }
          const rms = Math.sqrt(sumSq / dataArray.length)
          setLevel(Math.min(1, rms * 3.8))
          rafRef.current = requestAnimationFrame(tickMeter)
        }
        tickMeter()
      }

      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ]
      const supportedMime = preferredTypes.find((t) => MediaRecorder.isTypeSupported?.(t)) || ''

      const recorder = supportedMime
        ? new MediaRecorder(stream, { mimeType: supportedMime })
        : new MediaRecorder(stream)
      mediaRecorderRef.current = recorder

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          chunksRef.current.push(e.data)
        }
      }

      recorder.onstop = async () => {
        cleanupMedia()
        if (unmountedRef.current) return

        const rawBlob = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        })
        if (rawBlob.size < 1000) {
          setStatus('idle')
          setError('录音时间过短，请至少清唱 3 秒以上。')
          return
        }

        setStatus('encoding')
        try {
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
          const wavFile = await blobToWavFile(rawBlob, `mic-take-${stamp}.wav`, RECORD_SAMPLE_RATE)
          if (unmountedRef.current) return
          setStatus('idle')
          setElapsed(0)
          onRecordComplete(wavFile)
        } catch (encErr) {
          if (unmountedRef.current) return
          setStatus('idle')
          setError(encErr.message || '录音转码 WAV 失败，请重试或改用本地上传。')
        }
      }

      recorder.start(250)
      setStatus('recording')
      setElapsed(0)

      const startedAt = Date.now()
      timerRef.current = setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000)
        if (!unmountedRef.current) {
          setElapsed(sec)
        }
        if (sec >= MAX_RECORD_SECONDS) {
          stopRecording()
        }
      }, 250)
    } catch (err) {
      cleanupMedia()
      if (unmountedRef.current) return
      setStatus('idle')
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        setError('未获得麦克风权限，请在浏览器地址栏允许访问麦克风后重试。')
      } else {
        setError(`无法启动麦克风：${err.message || '请检查音频输入设备'}`)
      }
    }
  }

  const meterBars = Array.from({ length: 16 }, (_, idx) => {
    const threshold = (idx + 1) / 16
    const active = status === 'recording' && level >= threshold * 0.85
    return (
      <div
        key={idx}
        className={`w-1.5 rounded-full transition-all duration-75 ${
          active
            ? idx > 12
              ? 'bg-amber-400'
              : 'bg-coral-400'
            : 'bg-slate-700/80'
        }`}
        style={{ height: `${24 + Math.sin((idx / 15) * Math.PI) * 28}px` }}
      />
    )
  })

  return (
    <div className="border-2 border-dashed border-slate-700 bg-slate-800/30 rounded-2xl p-8 md:p-10 text-center">
      <div className="flex flex-col items-center gap-5">
        {/* Mic Button */}
        <button
          type="button"
          disabled={status === 'encoding'}
          onClick={status === 'recording' ? stopRecording : startRecording}
          className={`
            relative w-20 h-20 rounded-full flex items-center justify-center transition-all
            ${status === 'recording'
              ? 'bg-rose-500 hover:bg-rose-600 shadow-lg shadow-rose-500/40 scale-105'
              : 'bg-gradient-to-br from-coral-500 to-coral-600 hover:scale-105 shadow-lg shadow-coral-500/30'
            }
            disabled:opacity-60 disabled:cursor-wait
          `}
        >
          {status === 'recording' ? (
            <span className="w-6 h-6 rounded bg-white" />
          ) : (
            <svg className="w-9 h-9 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
              />
            </svg>
          )}
          {status === 'recording' && (
            <span className="absolute -inset-2 rounded-full border-2 border-rose-400/50 animate-ping" />
          )}
        </button>

        {/* Live Meter */}
        <div className="flex items-center justify-center gap-1.5 h-14">{meterBars}</div>

        {/* Status Copy & Timer */}
        <div>
          {status === 'idle' && (
            <>
              <p className="text-lg font-medium text-white mb-1">点击红色按钮，直接清唱录一段</p>
              <p className="text-sm text-slate-400">
                推荐录制 <span className="text-coral-400 font-medium">15–30 秒核心副歌</span>（最长 60 秒，自动转为 24kHz 清晰 WAV）
              </p>
            </>
          )}
          {status === 'recording' && (
            <>
              <p className="text-2xl font-mono font-semibold text-white tracking-wider">
                {formatTime(elapsed)} <span className="text-sm text-slate-500">/ {formatTime(MAX_RECORD_SECONDS)}</span>
              </p>
              <p className="text-xs text-rose-300 mt-1">
                正在录制原声（已关闭人声降噪压缩，保留真实共鸣）· 点击按钮结束录制
              </p>
            </>
          )}
          {status === 'encoding' && (
            <p className="text-sm text-coral-300">正在本地抗混叠转码为 24kHz 清晰 WAV 音频...</p>
          )}
        </div>

        {error && (
          <div className="w-full max-w-md p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs">
            {error}
          </div>
        )}
      </div>
    </div>
  )
}
