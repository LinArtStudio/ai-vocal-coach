/**
 * Pure Web Audio API vocal warm-up scale synthesizer.
 * Zero external audio samples, zero copyright/network overhead.
 * Generates warm electric-piano tones tailored to the singer's detected vocal range.
 */

import { midiToNoteName, noteNameToMidi } from './pitchAnalyzer.js'

export const PRACTICE_PATTERNS = {
  five_tone: {
    id: 'five_tone',
    label: '五度音阶',
    description: '1-2-3-4-5-4-3-2-1，适合唇颤音、哼鸣与音准稳定',
    intervals: [0, 2, 4, 5, 7, 5, 4, 2, 0],
    stepLabels: ['1', '2', '3', '4', '5', '4', '3', '2', '1'],
  },
  arpeggio: {
    id: 'arpeggio',
    label: '八度琶音',
    description: '1-3-5-8-5-3-1，适合混声衔接、高音拓展与共鸣切换',
    intervals: [0, 4, 7, 12, 7, 4, 0],
    stepLabels: ['1', '3', '5', '8', '5', '3', '1'],
  },
  sustain: {
    id: 'sustain',
    label: '长音节拍',
    description: '稳定单音 + 4 拍匀速节拍提示，适合气息支撑与嘶音长气',
    intervals: [0, 0, 0, 0],
    stepLabels: ['1拍', '2拍', '3拍', '4拍'],
    isSustain: true,
  },
}

export const TEMPO_PRESETS = [
  { id: 'slow', label: '慢速', bpm: 78 },
  { id: 'medium', label: '中速', bpm: 104 },
  { id: 'fast', label: '较快', bpm: 128 },
]

export function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

/**
 * Infer the most suitable warm-up audio guide pattern from an AI-prescribed exercise.
 */
export function inferPatternFromExercise(exercise) {
  const text = `${exercise?.name || ''} ${exercise?.target || ''} ${exercise?.steps || ''}`
  if (/嘶音|长气|长音|呼吸|吸气|憋气|换气|托举|气声/.test(text)) {
    return 'sustain'
  }
  if (/高音|混声|假声|换声|八度|琶音|挤卡|共鸣/.test(text)) {
    return 'arpeggio'
  }
  return 'five_tone'
}

/**
 * Parse natural Chinese/English duration strings like "每天 3 分钟 / 3 组" or "90 秒" into seconds.
 */
export function parseDurationSeconds(durationStr) {
  if (!durationStr || typeof durationStr !== 'string') return 120
  const minMatch = durationStr.match(/(\d+(?:\.\d+)?)\s*(?:分钟|分|min)/i)
  if (minMatch) {
    const sec = Math.round(Number(minMatch[1]) * 60)
    return Math.max(30, Math.min(600, sec))
  }
  const secMatch = durationStr.match(/(\d+)\s*(?:秒|sec|s\b)/i)
  if (secMatch) {
    return Math.max(20, Math.min(600, Number(secMatch[1])))
  }
  return 120
}

/**
 * Pick a comfortable starting root MIDI note based on the user's detected vocal range.
 */
export function resolveStartingRootMidi(acousticData, feedback) {
  let minMidi = typeof acousticData?.min_midi === 'number' ? acousticData.min_midi : null

  if (minMidi == null && typeof feedback?._vocal_range === 'string') {
    const firstNote = feedback._vocal_range.split(/[–~-]/)[0]?.trim()
    minMidi = noteNameToMidi(firstNote)
  }

  if (minMidi == null) return 60 // Default C4
  // Place root 2 semitones above the singer's lowest comfortable pitch, clamped to C3..G4
  return Math.max(48, Math.min(67, Math.round(minMidi + 2)))
}

/**
 * Synthesize one warm electric-piano tone with clean ADSR envelope (no clicks).
 */
function triggerPianoTone(ctx, midi, durationSec, volume = 0.24) {
  const now = ctx.currentTime
  const freq = midiToHz(midi)

  const masterGain = ctx.createGain()
  masterGain.gain.setValueAtTime(0.0001, now)
  masterGain.gain.linearRampToValueAtTime(volume, now + 0.015)
  masterGain.gain.exponentialRampToValueAtTime(Math.max(0.001, volume * 0.45), now + durationSec * 0.65)
  masterGain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec + 0.06)
  masterGain.connect(ctx.destination)

  const partials = [
    { ratio: 1, gain: 1.0, type: 'sine' },
    { ratio: 2, gain: 0.22, type: 'triangle' },
    { ratio: 3, gain: 0.06, type: 'sine' },
  ]

  for (const p of partials) {
    const osc = ctx.createOscillator()
    const pGain = ctx.createGain()
    osc.type = p.type
    osc.frequency.setValueAtTime(freq * p.ratio, now)
    pGain.gain.setValueAtTime(p.gain, now)
    osc.connect(pGain)
    pGain.connect(masterGain)
    osc.start(now)
    osc.stop(now + durationSec + 0.08)
  }
}

/**
 * Synthesize a soft woodblock metronome tick for sustain-breath beat counting.
 */
function triggerSoftTick(ctx, accent = false) {
  const now = ctx.currentTime
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(accent ? 1100 : 820, now)
  gain.gain.setValueAtTime(0.0001, now)
  gain.gain.linearRampToValueAtTime(accent ? 0.14 : 0.08, now + 0.004)
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.055)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(now)
  osc.stop(now + 0.065)
}

/**
 * Interactive loop controller for playing guided vocal scales in the browser.
 */
export class ScaleGuidePlayer {
  constructor() {
    this.ctx = null
    this.timerId = null
    this.running = false
    this.stepIdx = 0
  }

  _ensureContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx) {
      throw new Error('当前浏览器不支持 Web Audio 播放引导音阶。')
    }
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioCtx()
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {})
    }
    return this.ctx
  }

  start({ rootMidi, patternId = 'five_tone', bpm = 104, onStep, onStop }) {
    this.stop(false)
    const ctx = this._ensureContext()
    const pattern = PRACTICE_PATTERNS[patternId] || PRACTICE_PATTERNS.five_tone
    const beatMs = Math.round((60 / Math.max(50, bpm)) * 1000)

    this.running = true
    this.stepIdx = 0

    const scheduleNext = () => {
      if (!this.running) return

      const intervals = pattern.intervals
      const idx = this.stepIdx

      if (idx < intervals.length) {
        const midi = rootMidi + intervals[idx]
        const noteName = midiToNoteName(midi)

        if (pattern.isSustain) {
          if (idx === 0) {
            triggerPianoTone(ctx, midi, (beatMs * intervals.length) / 1000, 0.22)
          }
          triggerSoftTick(ctx, idx === 0)
        } else {
          const isLast = idx === intervals.length - 1
          const noteDur = isLast ? (beatMs * 1.45) / 1000 : (beatMs * 0.9) / 1000
          triggerPianoTone(ctx, midi, noteDur, 0.24)
        }

        onStep?.({
          stepIdx: idx,
          totalSteps: intervals.length,
          midi,
          noteName,
          stepLabel: pattern.stepLabels[idx] || String(idx + 1),
        })

        this.stepIdx += 1
        const delay = idx === intervals.length - 1 ? Math.round(beatMs * 1.8) : beatMs
        this.timerId = setTimeout(scheduleNext, delay)
      } else {
        // Brief breath pause before repeating the warm-up phrase
        this.stepIdx = 0
        onStep?.({
          stepIdx: -1,
          totalSteps: intervals.length,
          midi: rootMidi,
          noteName: midiToNoteName(rootMidi),
          stepLabel: '换气',
        })
        this.timerId = setTimeout(scheduleNext, Math.round(beatMs * 1.2))
      }
    }

    scheduleNext()
    this._onStop = onStop
  }

  stop(notify = true) {
    this.running = false
    if (this.timerId) {
      clearTimeout(this.timerId)
      this.timerId = null
    }
    if (notify) {
      this._onStop?.()
    }
  }

  dispose() {
    this.stop(false)
    if (this.ctx) {
      this.ctx.close().catch(() => {})
      this.ctx = null
    }
  }
}
