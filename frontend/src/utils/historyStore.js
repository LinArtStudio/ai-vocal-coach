/**
 * Lightweight browser localStorage history store for vocal practice progress,
 * full report replay, and Take 1 vs Take 2 retakes.
 * Stores structured diagnosis reports only (no raw audio blobs) so storage stays compact (~3-4KB/item).
 */

const STORAGE_KEY = 'vocal_coach_history_v1'
const MAX_ITEMS = 15

export function loadHistory() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function saveDiagnosisRecord(feedback, acousticData = null) {
  if (
    !feedback ||
    feedback.type !== 'unified' ||
    feedback.is_valid_singing === false ||
    !feedback.scores
  ) {
    return loadHistory()
  }

  const record = {
    id: feedback.id || `take-${Date.now()}`,
    created_at: new Date().toISOString(),
    audio_file: feedback.audio_file || '演唱录音',
    duration_sec: acousticData?.duration_sec ?? null,
    vocal_range:
      acousticData?.min_note && acousticData?.max_note
        ? `${acousticData.min_note}–${acousticData.max_note}`
        : null,
    pitch_stability_cents: acousticData?.pitch_stability_cents ?? null,
    dynamic_range_db: acousticData?.dynamic_range_db ?? null,
    overall_score: feedback.overall_score,
    scores: feedback.scores,
    summary: feedback.summary || '',
    timestamps: Array.isArray(feedback.timestamps) ? feedback.timestamps : [],
    aspects: feedback.aspects || null,
    practice_plan: feedback.practice_plan || null,
    retake_comparison: feedback.retake_comparison || null,
    top_priorities: feedback.practice_plan?.top_priorities || [],
    model: feedback.model || '',
  }

  const existing = loadHistory().filter((item) => item.id !== record.id)
  const next = [record, ...existing].slice(0, MAX_ITEMS)
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch (err) {
    console.warn('Failed to persist vocal history:', err)
  }
  return next
}

/**
 * Reconstruct a FeedbackDisplay-compatible object from a stored history record
 * (gracefully handles legacy v1 records that only stored summary + scores + top_priorities).
 */
export function recordToFeedback(record) {
  if (!record) return null
  const practicePlan = record.practice_plan || {
    top_priorities: record.top_priorities || [],
    exercises: [],
  }
  return {
    id: record.id,
    type: 'unified',
    status: 'completed',
    is_valid_singing: true,
    audio_category: 'singing',
    audio_file: record.audio_file || '历史录音',
    model: record.model || '',
    created_at: record.created_at,
    overall_score: record.overall_score,
    summary: record.summary || '',
    scores: record.scores || null,
    timestamps: Array.isArray(record.timestamps) ? record.timestamps : [],
    aspects: record.aspects || null,
    practice_plan: practicePlan,
    retake_comparison: record.retake_comparison || null,
    _duration_sec: record.duration_sec ?? null,
    _vocal_range: record.vocal_range ?? null,
    _pitch_stability_cents: record.pitch_stability_cents ?? null,
    _dynamic_range_db: record.dynamic_range_db ?? null,
  }
}

export function deleteHistoryRecord(id) {
  const next = loadHistory().filter((item) => item.id !== id)
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage errors
  }
  return next
}

export function clearHistory() {
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Ignore storage errors
  }
  return []
}
