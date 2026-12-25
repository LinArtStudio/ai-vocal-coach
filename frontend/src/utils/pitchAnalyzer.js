/**
 * Lightweight client-side DSP vocal acoustic analyzer (YIN pitch detection + RMS dynamics).
 * Runs in <1s inside the browser to:
 * 1) Show accurate pitch contour and vocal range immediately while waiting for the LLM.
 * 2) Provide grounded duration/pitch/energy metadata and accompaniment detection
 *    to reduce LLM timestamp & pitch hallucinations.
 */

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const MIN_SINGING_HZ = 80 // ~E2
const MAX_SINGING_HZ = 1050 // ~C6
const MIN_VALID_DURATION_SEC = 2.0
const MIN_AUDIBLE_RMS = 0.005

export function hzToMidi(hz) {
  return 69 + 12 * Math.log2(hz / 440)
}

export function midiToNoteName(midi) {
  const rounded = Math.round(midi)
  const name = NOTE_NAMES[((rounded % 12) + 12) % 12]
  const octave = Math.floor(rounded / 12) - 1
  return `${name}${octave}`
}

export function noteNameToMidi(noteName) {
  if (!noteName || typeof noteName !== 'string') return null
  const match = noteName.trim().match(/^([A-G]#?)(-?\d+)$/i)
  if (!match) return null
  const idx = NOTE_NAMES.indexOf(match[1].toUpperCase())
  if (idx === -1) return null
  const octave = Number(match[2])
  return (octave + 1) * 12 + idx
}

/**
 * Find the contiguous window (default 30s) with highest average vocal/music energy
 * so users uploading a full 3-4 min song get an automatic chorus pre-selection.
 */
export function findPeakChorusWindow(acousticData, targetWindowSec = 30) {
  const duration = Number(acousticData?.duration_sec || 0)
  if (duration <= 0) return { start: 0, end: 0 }

  const win = Math.min(duration, Math.max(5, targetWindowSec))
  if (duration <= win + 1) {
    return { start: 0, end: Number(duration.toFixed(1)) }
  }

  const curve = acousticData?.energy_curve || []
  if (curve.length < 4) {
    const start = Math.max(0, Math.round((duration - win) * 0.35))
    return { start, end: Number(Math.min(duration, start + win).toFixed(1)) }
  }

  let bestStart = 0
  let bestScore = -1
  const step = Math.max(0.5, duration / 80)

  for (let s = 0; s + win <= duration + 0.01; s += step) {
    const e = Math.min(duration, s + win)
    let sum = 0
    let count = 0
    for (let i = 0; i < curve.length; i++) {
      const pt = curve[i]
      if (pt.t >= s && pt.t <= e) {
        sum += pt.level
        count++
      }
    }
    const avg = count > 0 ? sum / count : 0
    if (avg > bestScore) {
      bestScore = avg
      bestStart = s
    }
  }

  const start = Number((Math.round(bestStart * 2) / 2).toFixed(1))
  const end = Number(Math.min(duration, start + win).toFixed(1))
  return { start, end }
}

/**
 * Standard YIN cumulative mean normalized difference (CMND) pitch estimator.
 * Computes full diff[1..maxLag] and cmnd[1..maxLag] before searching the first
 * local minimum below threshold, avoiding forward-read and high-note normalization bias.
 */
export function detectPitchYin(frame, sampleRate, threshold = 0.16) {
  const halfLen = Math.floor(frame.length / 2)
  const minLag = Math.max(2, Math.floor(sampleRate / MAX_SINGING_HZ))
  const maxLag = Math.min(halfLen - 1, Math.floor(sampleRate / MIN_SINGING_HZ))
  if (maxLag <= minLag) return null

  // 1) Difference function d(tau) starting from tau = 1 for accurate CMND normalization
  const diff = new Float32Array(maxLag + 1)
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0
    for (let i = 0; i < halfLen; i++) {
      const d = frame[i] - frame[i + tau]
      sum += d * d
    }
    diff[tau] = sum
  }

  // 2) Full CMND curve d'(tau)
  const cmnd = new Float32Array(maxLag + 1)
  cmnd[0] = 1
  let runningSum = 0
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += diff[tau]
    cmnd[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1
  }

  // 3) Absolute threshold search with local minimum walk on fully computed CMND
  let bestTau = -1
  let bestVal = 1.0
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmnd[tau] < threshold) {
      let localTau = tau
      while (localTau + 1 <= maxLag && cmnd[localTau + 1] < cmnd[localTau]) {
        localTau++
      }
      bestTau = localTau
      bestVal = cmnd[localTau]
      break
    }
    if (cmnd[tau] < bestVal) {
      bestVal = cmnd[tau]
      bestTau = tau
    }
  }

  if (bestTau < minLag || bestVal > 0.28) return null

  // 4) Parabolic interpolation around bestTau for sub-sample precision
  let refinedTau = bestTau
  if (bestTau > minLag && bestTau < maxLag) {
    const s0 = cmnd[bestTau - 1]
    const s1 = cmnd[bestTau]
    const s2 = cmnd[bestTau + 1]
    const denom = 2 * s1 - s2 - s0
    if (Math.abs(denom) > 1e-6) {
      const shift = (s2 - s0) / (2 * denom)
      if (Math.abs(shift) <= 1) {
        refinedTau = bestTau + shift
      }
    }
  }

  const hz = sampleRate / refinedTau
  if (hz < MIN_SINGING_HZ || hz > MAX_SINGING_HZ) return null

  const confidence = Number(Math.max(0, Math.min(1, 1 - bestVal)).toFixed(3))
  return { hz, confidence }
}

/**
 * Box-filtered downsampling to reduce high-frequency aliasing before YIN pitch tracking.
 */
function downsampleWithAntiAlias(mono, sourceRate, targetRate) {
  if (sourceRate <= targetRate) return mono
  const stepRatio = sourceRate / targetRate
  const dsLen = Math.floor(mono.length / stepRatio)
  const samples = new Float32Array(dsLen)
  const windowHalf = Math.max(1, Math.floor(stepRatio / 2))

  for (let i = 0; i < dsLen; i++) {
    const center = Math.floor(i * stepRatio)
    const start = Math.max(0, center - windowHalf)
    const end = Math.min(mono.length - 1, center + windowHalf)
    let sum = 0
    for (let j = start; j <= end; j++) {
      sum += mono[j]
    }
    samples[i] = sum / (end - start + 1)
  }
  return samples
}

function medianOf(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

function smoothPitchPoints(points) {
  if (points.length < 3) return points
  return points.map((pt, i) => {
    if (pt.midi == null) return pt
    const window = []
    for (let j = Math.max(0, i - 1); j <= Math.min(points.length - 1, i + 1); j++) {
      if (points[j].midi != null) window.push(points[j].midi)
    }
    if (window.length < 2) return pt
    const med = medianOf(window)
    // Suppress isolated octave jumps (> 7 semitones away from neighbors)
    const finalMidi = Math.abs(pt.midi - med) > 7 ? med : pt.midi
    return {
      ...pt,
      midi: Number(finalMidi.toFixed(2)),
      note: midiToNoteName(finalMidi),
    }
  })
}

function buildTimelineBuckets(durationSec, points, energyMax) {
  if (durationSec <= 0 || !points.length) return []
  const bucketSize = durationSec <= 16 ? 1.5 : Math.max(2, Math.ceil(durationSec / 14))
  const bucketCount = Math.min(16, Math.max(1, Math.ceil(durationSec / bucketSize)))
  const buckets = []

  for (let b = 0; b < bucketCount; b++) {
    const tStart = Number((b * bucketSize).toFixed(1))
    const tEnd = Number(Math.min(durationSec, (b + 1) * bucketSize).toFixed(1))
    if (tEnd <= tStart) break

    const slice = points.filter((p) => p.t >= tStart && p.t < tEnd)
    const voiced = slice.filter((p) => p.midi != null)
    const avgRms = slice.length
      ? slice.reduce((acc, p) => acc + p.rms, 0) / slice.length
      : 0
    const normEnergy = energyMax > 0 ? avgRms / energyMax : 0
    const energyLabel =
      normEnergy < 0.12
        ? '极弱/换气停顿'
        : normEnergy < 0.42
          ? '中弱音量'
          : normEnergy < 0.75
            ? '中等饱满'
            : '强声段落'

    if (voiced.length === 0) {
      buckets.push({
        t_start: tStart,
        t_end: tEnd,
        avg_note: null,
        trend: '停顿/无明显音高',
        energy_level: energyLabel,
      })
      continue
    }

    const avgMidi = voiced.reduce((acc, p) => acc + p.midi, 0) / voiced.length
    let trend = '音高较平稳'
    if (voiced.length >= 2) {
      const delta = voiced[voiced.length - 1].midi - voiced[0].midi
      if (delta > 0.8) trend = `音高上行（+${delta.toFixed(1)}半音）`
      else if (delta < -0.8) trend = `音高下行/回落（${delta.toFixed(1)}半音）`
    }

    buckets.push({
      t_start: tStart,
      t_end: tEnd,
      avg_note: midiToNoteName(avgMidi),
      trend,
      energy_level: energyLabel,
    })
  }

  return buckets
}

/**
 * Compute pitch jitter (cents) strictly on sustained/steady notes
 * (3+ consecutive voiced frames within 0.6 semitone), avoiding penalizing melodic motion.
 */
function computeSustainedPitchStability(pitchPoints) {
  const jitterCents = []
  for (let i = 1; i < pitchPoints.length - 1; i++) {
    const prev = pitchPoints[i - 1]
    const curr = pitchPoints[i]
    const next = pitchPoints[i + 1]
    if (prev.midi == null || curr.midi == null || next.midi == null) continue

    const stepLeft = Math.abs(curr.midi - prev.midi)
    const stepRight = Math.abs(next.midi - curr.midi)
    const span = Math.abs(next.midi - prev.midi)
    // Only treat as a sustained note if adjacent movement is < 0.6 semitones and not a monotonic glide
    if (stepLeft < 0.6 && stepRight < 0.6 && span < 0.8) {
      const localMean = (prev.midi + curr.midi + next.midi) / 3
      jitterCents.push(Math.abs(curr.midi - localMean) * 100)
    }
  }
  if (jitterCents.length < 3) return 0
  return Number((jitterCents.reduce((a, b) => a + b, 0) / jitterCents.length).toFixed(0))
}

export async function analyzeAudioAcoustics(file) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx || !file) return null

  const audioCtx = new AudioCtx()
  try {
    const arrayBuffer = await file.arrayBuffer()
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
    const durationSec = Number(audioBuffer.duration.toFixed(2))
    const sourceRate = audioBuffer.sampleRate

    // Mix down to mono
    const length = audioBuffer.length
    const mono = new Float32Array(length)
    const channels = audioBuffer.numberOfChannels
    for (let ch = 0; ch < channels; ch++) {
      const data = audioBuffer.getChannelData(ch)
      for (let i = 0; i < length; i++) {
        mono[i] += data[i] / channels
      }
    }

    // Anti-aliased downsample to ~16kHz for fast, clean YIN calculation
    const targetRate = Math.min(sourceRate, 16000)
    const samples = downsampleWithAntiAlias(mono, sourceRate, targetRate)

    // Limit to ~180 analysis frames so even 2-minute songs analyze in <300ms
    const targetFrames = Math.min(180, Math.max(40, Math.round(durationSec * 10)))
    const frameSize = Math.min(1024, samples.length)
    const hopSize = Math.max(
      160,
      Math.floor((samples.length - frameSize) / Math.max(1, targetFrames))
    )

    // Compute overall RMS threshold to skip silence
    const rawFrames = []
    let maxRms = 0
    for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
      let sumSq = 0
      for (let i = 0; i < frameSize; i++) {
        const s = samples[start + i]
        sumSq += s * s
      }
      const rms = Math.sqrt(sumSq / frameSize)
      if (rms > maxRms) maxRms = rms
      rawFrames.push({ start, rms, t: Number(((start + frameSize / 2) / targetRate).toFixed(2)) })
    }

    const silenceFloor = Math.max(0.008, maxRms * 0.08)
    let activeFrameCount = 0
    const rawPoints = rawFrames.map(({ start, rms, t }) => {
      if (rms < silenceFloor) {
        return { t, rms, hz: null, midi: null, note: null, confidence: 0 }
      }
      activeFrameCount++
      const slice = samples.subarray(start, start + frameSize)
      const detected = detectPitchYin(slice, targetRate)
      if (!detected) {
        return { t, rms, hz: null, midi: null, note: null, confidence: 0 }
      }
      const midi = hzToMidi(detected.hz)
      return {
        t,
        rms,
        hz: Number(detected.hz.toFixed(1)),
        midi: Number(midi.toFixed(2)),
        note: midiToNoteName(midi),
        confidence: detected.confidence,
      }
    })

    const pitchPoints = smoothPitchPoints(rawPoints)
    const voicedPoints = pitchPoints.filter((p) => p.midi != null)
    const voicedRatio = pitchPoints.length ? voicedPoints.length / pitchPoints.length : 0
    const voicedInActiveRatio =
      activeFrameCount > 0 ? voicedPoints.length / activeFrameCount : 0
    const avgConfidence = voicedPoints.length
      ? Number(
          (
            voicedPoints.reduce((acc, p) => acc + (p.confidence || 0), 0) /
            voicedPoints.length
          ).toFixed(2)
        )
      : 0

    // Suspect polyphonic accompaniment or heavy noise when many loud frames lack clean monophonic F0
    const accompanimentSuspected =
      activeFrameCount >= 8 && (voicedInActiveRatio < 0.45 || avgConfidence < 0.78)

    // Pitch range (use 5th-95th percentile to ignore single-frame outliers)
    const sortedMidis = voicedPoints.map((p) => p.midi).sort((a, b) => a - b)
    const minMidi = sortedMidis.length ? percentile(sortedMidis, 0.05) : null
    const maxMidi = sortedMidis.length ? percentile(sortedMidis, 0.95) : null
    const medianMidi = sortedMidis.length ? medianOf(sortedMidis) : null

    const pitchStabilityCents = computeSustainedPitchStability(pitchPoints)

    // Dynamic range in dB across voiced frames
    const voicedRmsSorted = voicedPoints.map((p) => p.rms).sort((a, b) => a - b)
    let dynamicRangeDb = 0
    if (voicedRmsSorted.length >= 4) {
      const p20 = Math.max(1e-5, percentile(voicedRmsSorted, 0.2))
      const p90 = Math.max(p20, percentile(voicedRmsSorted, 0.9))
      dynamicRangeDb = Number((20 * Math.log10(p90 / p20)).toFixed(1))
    }

    const energyCurve = pitchPoints.map((p) => ({
      t: p.t,
      level: maxRms > 0 ? Number(Math.min(1, p.rms / maxRms).toFixed(3)) : 0,
    }))

    const timeline = buildTimelineBuckets(durationSec, pitchPoints, maxRms)

    const isTooShort = durationSec < MIN_VALID_DURATION_SEC
    const isSilent = maxRms < MIN_AUDIBLE_RMS

    return {
      duration_sec: durationSec,
      max_rms: Number(maxRms.toFixed(4)),
      is_too_short: isTooShort,
      is_silent: isSilent,
      voiced_ratio: Number(voicedRatio.toFixed(2)),
      pitch_confidence: avgConfidence,
      accompaniment_suspected: accompanimentSuspected,
      min_midi: minMidi != null ? Number(minMidi.toFixed(1)) : null,
      max_midi: maxMidi != null ? Number(maxMidi.toFixed(1)) : null,
      min_note: minMidi != null ? midiToNoteName(minMidi) : null,
      max_note: maxMidi != null ? midiToNoteName(maxMidi) : null,
      median_note: medianMidi != null ? midiToNoteName(medianMidi) : null,
      pitch_stability_cents: pitchStabilityCents,
      dynamic_range_db: dynamicRangeDb,
      pitch_points: pitchPoints.map(({ t, midi, note }) => ({ t, midi, note })),
      energy_curve: energyCurve,
      timeline,
    }
  } catch (err) {
    console.warn('Client-side DSP acoustic pre-analysis skipped:', err)
    return null
  } finally {
    await audioCtx.close().catch(() => {})
  }
}

export function toBackendAcousticSummary(analysis, options = {}) {
  if (!analysis) return null
  const treatAsAccompanied = Boolean(
    options.forceAccompanied || analysis.accompaniment_suspected
  )
  const base = {
    duration_sec: analysis.duration_sec,
    voiced_ratio: analysis.voiced_ratio,
    pitch_confidence: analysis.pitch_confidence,
    accompaniment_suspected: treatAsAccompanied,
    dynamic_range_db: analysis.dynamic_range_db,
  }
  // When polyphonic accompaniment or noise degrades monophonic YIN, avoid injecting noisy pitch notes
  if (treatAsAccompanied) {
    return base
  }
  return {
    ...base,
    min_note: analysis.min_note,
    max_note: analysis.max_note,
    median_note: analysis.median_note,
    pitch_stability_cents: analysis.pitch_stability_cents,
    timeline: analysis.timeline,
  }
}
