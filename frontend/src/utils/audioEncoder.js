/**
 * Pure-JS browser audio encoder: converts recorded MediaRecorder blobs (webm/mp4/ogg)
 * into clean 24kHz mono 16-bit PCM WAV files (~1.4MB per 30s, ~2.9MB per 60s),
 * preserving up to 12kHz vocal brilliance/breathiness for fast inline Gemini upload.
 */

function mixToMono(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels
  const length = audioBuffer.length
  if (numChannels === 1) {
    return audioBuffer.getChannelData(0)
  }

  const mono = new Float32Array(length)
  for (let ch = 0; ch < numChannels; ch++) {
    const channelData = audioBuffer.getChannelData(ch)
    for (let i = 0; i < length; i++) {
      mono[i] += channelData[i] / numChannels
    }
  }
  return mono
}

function resampleLinearFallback(samples, sourceRate, targetRate) {
  if (sourceRate === targetRate) return samples
  const ratio = sourceRate / targetRate
  const targetLength = Math.max(1, Math.round(samples.length / ratio))
  const output = new Float32Array(targetLength)

  for (let i = 0; i < targetLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const s0 = samples[idx] ?? 0
    const s1 = samples[Math.min(idx + 1, samples.length - 1)] ?? s0
    output[i] = s0 + (s1 - s0) * frac
  }
  return output
}

/**
 * Use browser-native OfflineAudioContext for anti-aliased polyphase resampling + mono mixdown.
 */
async function resampleToMonoBuffer(audioBuffer, targetSampleRate) {
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext
  if (OfflineCtx && audioBuffer.sampleRate !== targetSampleRate) {
    try {
      const targetFrames = Math.max(1, Math.ceil(audioBuffer.duration * targetSampleRate))
      const offline = new OfflineCtx(1, targetFrames, targetSampleRate)
      const source = offline.createBufferSource()
      source.buffer = audioBuffer
      source.connect(offline.destination)
      source.start(0)
      const rendered = await offline.startRendering()
      return rendered.getChannelData(0)
    } catch (err) {
      console.warn('OfflineAudioContext resampling fallback triggered:', err)
    }
  }
  const mono = mixToMono(audioBuffer)
  return resampleLinearFallback(mono, audioBuffer.sampleRate, targetSampleRate)
}

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i))
  }
}

export function encodeSamplesToWavBlob(samples, sampleRate = 24000) {
  const numSamples = samples.length
  const dataSize = numSamples * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  // RIFF / WAVE header
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // Mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // Byte rate
  view.setUint16(32, 2, true) // Block align
  view.setUint16(34, 16, true) // Bits per sample
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]))
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
    view.setInt16(offset, int16, true)
    offset += 2
  }

  return new Blob([buffer], { type: 'audio/wav' })
}

export function estimateWavBytes(durationSec, sampleRate = 24000) {
  const safeDur = Math.max(0, Number(durationSec) || 0)
  return 44 + Math.ceil(safeDur * sampleRate) * 2
}

function formatClipTag(sec) {
  const s = Math.max(0, Math.floor(sec))
  const m = String(Math.floor(s / 60)).padStart(2, '0')
  const rem = String(s % 60).padStart(2, '0')
  return `${m}${rem}`
}

export async function blobToWavFile(
  blob,
  filename = 'mic-recording.wav',
  targetSampleRate = 24000
) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx) {
    throw new Error('当前浏览器不支持 Web Audio API，请改用本地文件上传。')
  }

  const audioCtx = new AudioCtx()
  try {
    const arrayBuffer = await blob.arrayBuffer()
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer)
    const resampled = await resampleToMonoBuffer(audioBuffer, targetSampleRate)
    const wavBlob = encodeSamplesToWavBlob(resampled, targetSampleRate)
    return new File([wavBlob], filename, { type: 'audio/wav' })
  } finally {
    await audioCtx.close().catch(() => {})
  }
}

/**
 * Trim a local audio file to [startSec, endSec] and encode to anti-aliased 24kHz mono WAV
 * in the browser, keeping even 60s clips under ~2.9MB for fast inline Gemini inference.
 */
export async function trimAndEncodeAudioFile(
  file,
  startSec,
  endSec,
  targetSampleRate = 24000
) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx) {
    throw new Error('当前浏览器不支持音频裁剪编码，请手动截取片段后上传。')
  }

  const audioCtx = new AudioCtx()
  try {
    const arrayBuffer = await file.arrayBuffer()
    const decoded = await audioCtx.decodeAudioData(arrayBuffer)
    const sr = decoded.sampleRate
    const safeStart = Math.max(0, Math.min(decoded.duration - 0.5, Number(startSec) || 0))
    const safeEnd = Math.max(safeStart + 0.5, Math.min(decoded.duration, Number(endSec) || decoded.duration))
    const startSample = Math.floor(safeStart * sr)
    const endSample = Math.min(decoded.length, Math.ceil(safeEnd * sr))
    const frameCount = Math.max(1, endSample - startSample)

    const slicedBuffer = audioCtx.createBuffer(decoded.numberOfChannels, frameCount, sr)
    for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
      const src = decoded.getChannelData(ch).subarray(startSample, endSample)
      slicedBuffer.copyToChannel(src, ch, 0)
    }

    const resampled = await resampleToMonoBuffer(slicedBuffer, targetSampleRate)
    const wavBlob = encodeSamplesToWavBlob(resampled, targetSampleRate)

    const stem = (file.name || 'audio').replace(/\.[^.]+$/, '')
    const filename = `${stem}-${formatClipTag(safeStart)}-${formatClipTag(safeEnd)}.wav`
    return new File([wavBlob], filename, { type: 'audio/wav' })
  } finally {
    await audioCtx.close().catch(() => {})
  }
}
