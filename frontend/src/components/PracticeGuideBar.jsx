import { useEffect, useMemo, useRef, useState } from 'react'
import { midiToNoteName } from '../utils/pitchAnalyzer'
import {
  PRACTICE_PATTERNS,
  ScaleGuidePlayer,
  TEMPO_PRESETS,
  inferPatternFromExercise,
  parseDurationSeconds,
} from '../utils/toneSynth'

function formatTimer(sec) {
  const s = Math.max(0, Math.floor(sec))
  const m = String(Math.floor(s / 60)).padStart(2, '0')
  const rem = String(s % 60).padStart(2, '0')
  return `${m}:${rem}`
}

/**
 * Interactive vocal warm-up guide bar embedded in each exercise card:
 * 1) Plays synthesized piano guide scales tailored to the user's vocal range.
 * 2) Provides a countdown timer that leads directly into Take 2 retake recording.
 */
export default function PracticeGuideBar({
  exercise,
  baseRootMidi = 60,
  onRetake,
}) {
  const initialPattern = useMemo(() => inferPatternFromExercise(exercise), [exercise])
  const initialSeconds = useMemo(() => parseDurationSeconds(exercise?.duration), [exercise])

  const [patternId, setPatternId] = useState(initialPattern)
  const [transpose, setTranspose] = useState(0)
  const [tempoId, setTempoId] = useState('medium')
  const [isPlaying, setIsPlaying] = useState(false)
  const [activeStep, setActiveStep] = useState(null)
  const [audioError, setAudioError] = useState(null)

  const [remainingSec, setRemainingSec] = useState(initialSeconds)
  const [timerRunning, setTimerRunning] = useState(false)
  const [timerDone, setTimerDone] = useState(false)

  const playerRef = useRef(null)
  const effectiveRootMidi = Math.max(45, Math.min(72, baseRootMidi + transpose))
  const currentTempo = TEMPO_PRESETS.find((t) => t.id === tempoId) || TEMPO_PRESETS[1]
  const currentPattern = PRACTICE_PATTERNS[patternId] || PRACTICE_PATTERNS.five_tone

  useEffect(() => {
    playerRef.current = new ScaleGuidePlayer()
    return () => {
      playerRef.current?.dispose()
      playerRef.current = null
    }
  }, [])

  // Restart playback cleanly if user changes pitch/pattern/tempo while playing
  useEffect(() => {
    if (!isPlaying || !playerRef.current) return
    try {
      playerRef.current.start({
        rootMidi: effectiveRootMidi,
        patternId,
        bpm: currentTempo.bpm,
        onStep: (info) => setActiveStep(info),
        onStop: () => {
          setIsPlaying(false)
          setActiveStep(null)
        },
      })
    } catch (err) {
      setAudioError(err.message || '无法播放引导音阶')
      setIsPlaying(false)
    }
  }, [effectiveRootMidi, patternId, currentTempo.bpm, isPlaying])

  // Countdown interval
  useEffect(() => {
    if (!timerRunning) return undefined
    const id = setInterval(() => {
      setRemainingSec((prev) => {
        if (prev <= 1) {
          clearInterval(id)
          setTimerRunning(false)
          setTimerDone(true)
          playerRef.current?.stop(true)
          return 0
        }
        return prev - 1
      })
    }, 1000)
    return () => clearInterval(id)
  }, [timerRunning])

  const handleTogglePlay = () => {
    setAudioError(null)
    if (isPlaying) {
      playerRef.current?.stop(true)
      setIsPlaying(false)
      setActiveStep(null)
      return
    }
    setIsPlaying(true)
  }

  const handleToggleTimer = () => {
    if (timerDone) {
      setRemainingSec(initialSeconds)
      setTimerDone(false)
      setTimerRunning(true)
      return
    }
    setTimerRunning((v) => !v)
  }

  const handleResetTimer = () => {
    setTimerRunning(false)
    setTimerDone(false)
    setRemainingSec(initialSeconds)
  }

  return (
    <div className="pt-3 mt-3 border-t border-slate-800/90 space-y-3">
      {/* Row 1: Synthesized Scale Guide Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={handleTogglePlay}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
            isPlaying
              ? 'bg-rose-500/20 text-rose-200 border border-rose-500/40 hover:bg-rose-500/30'
              : 'bg-coral-500/20 text-coral-200 border border-coral-500/40 hover:bg-coral-500/30'
          }`}
        >
          <span>{isPlaying ? '■ 停止引导音' : '▶ 播放钢琴跟练音阶'}</span>
        </button>

        {/* Pitch Root Transpose */}
        <div className="inline-flex items-center gap-1 bg-slate-950/70 border border-slate-800 rounded-lg px-1.5 py-1 text-[11px]">
          <button
            type="button"
            onClick={() => setTranspose((v) => Math.max(-6, v - 1))}
            className="w-5 h-5 rounded hover:bg-slate-800 text-slate-300 font-bold"
            title="降半音"
          >
            −
          </button>
          <span className="px-1.5 font-mono text-white font-semibold" title="起始基准音">
            {midiToNoteName(effectiveRootMidi)}
          </span>
          <button
            type="button"
            onClick={() => setTranspose((v) => Math.min(6, v + 1))}
            className="w-5 h-5 rounded hover:bg-slate-800 text-slate-300 font-bold"
            title="升半音"
          >
            +
          </button>
        </div>
      </div>

      {/* Pattern & Tempo Compact Selectors */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1">
          {Object.values(PRACTICE_PATTERNS).map((pat) => (
            <button
              key={pat.id}
              type="button"
              onClick={() => setPatternId(pat.id)}
              className={`px-2 py-1 rounded-md border transition-colors ${
                patternId === pat.id
                  ? 'bg-slate-800 border-coral-500/40 text-coral-200'
                  : 'bg-slate-950/50 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {pat.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1">
          {TEMPO_PRESETS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTempoId(t.id)}
              className={`px-2 py-1 rounded-md border transition-colors ${
                tempoId === t.id
                  ? 'bg-slate-800 border-sky-500/40 text-sky-200'
                  : 'bg-slate-950/50 border-slate-800 text-slate-500 hover:text-slate-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Live Visual Note Dots when Playing */}
      {isPlaying && (
        <div className="rounded-lg bg-slate-950/70 border border-slate-800 px-3 py-2 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-slate-400">{currentPattern.description}</span>
            <span className="font-mono font-semibold text-coral-300 shrink-0 ml-2">
              {activeStep?.stepIdx === -1 ? '换气准备' : activeStep?.noteName || midiToNoteName(effectiveRootMidi)}
            </span>
          </div>
          <div className="flex items-center gap-1">
            {currentPattern.stepLabels.map((lbl, idx) => {
              const lit = activeStep?.stepIdx === idx
              return (
                <span
                  key={idx}
                  className={`flex-1 text-center py-0.5 rounded text-[10px] font-mono transition-all ${
                    lit
                      ? 'bg-coral-500 text-white font-bold scale-105'
                      : 'bg-slate-900 text-slate-500'
                  }`}
                >
                  {lbl}
                </span>
              )
            })}
          </div>
        </div>
      )}

      {audioError && <p className="text-[11px] text-amber-300">{audioError}</p>}

      {/* Row 2: Practice Countdown Timer -> Direct Retake CTA */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-mono text-sm font-semibold text-white bg-slate-950/80 border border-slate-800 px-2.5 py-1 rounded-lg">
            {formatTimer(remainingSec)}
          </span>
          <button
            type="button"
            onClick={handleToggleTimer}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs transition-colors"
          >
            {timerRunning ? '暂停计时' : timerDone ? '再练一组' : '开始跟练计时'}
          </button>
          {remainingSec !== initialSeconds && (
            <button
              type="button"
              onClick={handleResetTimer}
              className="text-[11px] text-slate-500 hover:text-slate-300"
            >
              重置
            </button>
          )}
        </div>

        {onRetake && (
          <button
            type="button"
            onClick={() => {
              playerRef.current?.stop(true)
              setTimerRunning(false)
              onRetake()
            }}
            className={`px-3 py-1 rounded-lg text-xs font-medium transition-all ${
              timerDone
                ? 'bg-emerald-500 hover:bg-emerald-600 text-white shadow-md shadow-emerald-500/25'
                : 'text-sky-300 hover:text-white hover:bg-sky-500/15'
            }`}
          >
            {timerDone ? '🎉 练完了！趁手感热立刻复测 →' : '练完去复测 →'}
          </button>
        )}
      </div>
    </div>
  )
}
