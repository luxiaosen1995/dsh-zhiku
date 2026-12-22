/**
 * E3 · Read-only transcript lookup for one note/video.
 *
 * Priority: notes/<id>.transcript.json (written with every new note) → the
 * snapshot's subtitles.json (works for notes created before the sidecar).
 * Keyword falls back to literal substring matching; no embeddings, no network.
 */

import { readSnapshotSection } from './snapshots.js'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const BVID_RE = /^BV[0-9A-Za-z]{10}$/

function normalizeRow(row) {
  if (!isPlainObject(row)) return null
  const text = typeof row.text === 'string' ? row.text.trim() : typeof row.content === 'string' ? row.content.trim() : ''
  const start = Number(row.start ?? row.from)
  const end = Number(row.end ?? row.to)
  if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return null
  return { start, end, text }
}

function normalizeRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(normalizeRow).filter(Boolean).sort((a, b) => a.start - b.start || a.end - b.end)
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message: String(message || code), ...extra }
}

function readSnapshotTranscript(paths, ref) {
  const rows = []
  let offset = 0
  let total = null
  let provenance = null
  for (let page = 0; page < 30; page += 1) {
    const result = readSnapshotSection(paths, ref, 'subtitles', { offset, limit: 500 })
    if (!result || result.ok !== true) {
      return fail(
        result?.code || 'SNAPSHOT_UNAVAILABLE',
        result?.message || '快照字幕不可用',
        { source: 'snapshot' },
      )
    }
    if (total === null) total = Number(result.total) || 0
    if (provenance === null && typeof result.provenance === 'string') provenance = result.provenance
    rows.push(...normalizeRows(result.items))
    if (!result.nextOffset || result.nextOffset <= offset) break
    offset = result.nextOffset
  }
  return { ok: true, source: 'snapshot', rows, provenance: provenance || 'unknown', total: total ?? rows.length }
}

function readTranscriptForNote(store, paths, note) {
  try {
    const sidecar = typeof store.readTranscript === 'function' ? store.readTranscript(note.id) : null
    if (sidecar) {
      const rows = normalizeRows(sidecar.rows)
      if (rows.length > 0) {
        return {
          ok: true,
          source: 'sidecar',
          rows,
          provenance: typeof sidecar.provenance === 'string' && sidecar.provenance ? sidecar.provenance : 'unknown',
          total: rows.length,
          transcriptSource: typeof sidecar.transcriptSource === 'string' ? sidecar.transcriptSource : null,
        }
      }
    }
  } catch (cause) {
    return fail('TRANSCRIPT_SIDECAR_INVALID', String(cause?.message ?? cause))
  }
  const bvid = typeof note?.source?.bvid === 'string' && BVID_RE.test(note.source.bvid) ? note.source.bvid : null
  if (!bvid) return fail('TRANSCRIPT_NOT_AVAILABLE', '这篇笔记没有字幕侧车，也没有可用于回查的视频快照')
  const ref = { bvid, p: note?.snapshot?.p ?? 1 }
  if (typeof note?.snapshot?.capturedAt === 'string' && note.snapshot.capturedAt) ref.capturedAt = note.snapshot.capturedAt
  const fromSnapshot = readSnapshotTranscript(paths, ref)
  if (!fromSnapshot.ok) {
    return fail('TRANSCRIPT_NOT_AVAILABLE', '没有可用的字幕侧车或快照字幕（快照可能未开启或尚未抓取）', { cause: fromSnapshot.code, source: 'snapshot' })
  }
  return fromSnapshot
}

function normalizeKeyword(value) {
  return String(value ?? '').trim().toLowerCase()
}

/** Pure query over normalized rows. Exported for direct unit tests. */
export function queryTranscriptRows(rows, options = {}) {
  const sourceRows = normalizeRows(rows)
  const limit = Number.isInteger(options.limit) ? Math.min(50, Math.max(1, options.limit)) : 20
  const context = Number.isInteger(options.context) ? Math.min(3, Math.max(0, options.context)) : 1
  const keywordRaw = normalizeKeyword(options.keyword)
  const terms = keywordRaw ? keywordRaw.split(/\s+/).filter(Boolean) : []
  const hasStart = options.startSec !== undefined && options.startSec !== null
  const hasEnd = options.endSec !== undefined && options.endSec !== null
  const startSec = hasStart ? Number(options.startSec) : null
  const endSec = hasEnd ? Number(options.endSec) : null
  if ((hasStart && (!Number.isFinite(startSec) || startSec < 0)) || (hasEnd && (!Number.isFinite(endSec) || endSec < 0))) {
    return fail('INVALID_TIME_RANGE', 'startSec / endSec 必须是非负数')
  }
  if (hasStart && hasEnd && startSec > endSec) return fail('INVALID_TIME_RANGE', 'startSec 不能大于 endSec')
  const position = options.position === 'start' || options.position === 'end' ? options.position : null
  if (!terms.length && !hasStart && !hasEnd && !position) {
    return fail('QUERY_REQUIRED', '请给 keyword、startSec/endSec 或 position（start/end）中的至少一个')
  }

  let base = sourceRows
  if (hasStart) base = base.filter((row) => row.end >= startSec)
  if (hasEnd) base = base.filter((row) => row.start <= endSec)
  if (position === 'start') base = base.slice(0, 30)
  else if (position === 'end') base = base.slice(-30)

  if (!terms.length) {
    const returned = position === 'end' ? base.slice(-limit) : base.slice(0, limit)
    return {
      ok: true,
      total: sourceRows.length,
      matched: base.length,
      returned: returned.length,
      truncated: base.length > returned.length,
      segments: returned,
    }
  }

  const hits = []
  for (let index = 0; index < base.length; index += 1) {
    const haystack = base[index].text.toLowerCase()
    if (terms.every((term) => haystack.includes(term))) hits.push(index)
  }
  if (hits.length === 0) {
    return { ok: true, total: sourceRows.length, matched: 0, returned: 0, truncated: false, segments: [], context, limit }
  }
  const picked = []
  const seen = new Set()
  const hitSet = new Set(hits)
  for (const hit of hits) {
    for (let index = Math.max(0, hit - context); index <= Math.min(base.length - 1, hit + context); index += 1) {
      if (seen.has(index)) continue
      seen.add(index)
      picked.push({ ...base[index], ...(hitSet.has(index) ? { hit: true } : {}) })
    }
  }
  picked.sort((a, b) => a.start - b.start || a.end - b.end)
  const returned = picked.slice(0, limit)
  return {
    ok: true,
    total: sourceRows.length,
    matched: hits.length,
    returned: returned.length,
    truncated: picked.length > returned.length,
    segments: returned,
    context,
    limit,
  }
}

/**
 * Resolve a note/video transcript and run the lookup. Returns only structured
 * errors (the tool layer converts them to its usual failure envelope).
 */
export function lookupTranscript({ store, paths, noteId, bvid, p, keyword, startSec, endSec, position, limit, context } = {}) {
  const id = typeof noteId === 'string' && noteId.trim() ? noteId.trim() : ''
  const bv = typeof bvid === 'string' && bvid.trim() ? bvid.trim() : ''
  if (!id && !bv) return fail('NOTE_OR_BVID_REQUIRED', '请给 noteId 或 bvid')
  if (bv && !BVID_RE.test(bv)) return fail('INVALID_BVID', 'bvid 必须形如 BV + 10 位字符')
  if (p !== undefined && (!Number.isInteger(p) || p < 1 || p > 99999)) return fail('INVALID_P', 'p 必须是正整数')

  let transcript = null
  let resolvedNoteId = id || null
  if (id) {
    let note = null
    try {
      note = store.getNote(id)
    } catch (cause) {
      return fail(typeof cause?.code === 'string' ? cause.code : 'NOTE_READ_FAILED', String(cause?.message ?? cause))
    }
    if (!note) return fail('NOTE_NOT_FOUND', '笔记不存在', { noteId: id })
    transcript = readTranscriptForNote(store, paths, note)
    if (!transcript.ok) return transcript
  } else {
    // bvid only: try a note sidecar for this video first, then the snapshot.
    let notes = []
    try { notes = typeof store.listNotes === 'function' ? store.listNotes() : [] } catch { notes = [] }
    for (const summary of Array.isArray(notes) ? notes : []) {
      if (!summary || typeof summary.id !== 'string' || summary.source?.bvid !== bv) continue
      let note = null
      try { note = store.getNote(summary.id) } catch { note = null }
      if (!note) continue
      try {
        const sidecar = typeof store.readTranscript === 'function' ? store.readTranscript(note.id) : null
        if (sidecar && Array.isArray(sidecar.rows) && sidecar.rows.length) {
          transcript = { ok: true, source: 'sidecar', rows: normalizeRows(sidecar.rows), provenance: sidecar.provenance || 'unknown', total: sidecar.rows.length, transcriptSource: sidecar.transcriptSource || null }
          resolvedNoteId = note.id
          break
        }
      } catch { /* try next note */ }
    }
    if (!transcript) {
      const ref = { bvid: bv, p: p ?? 1 }
      if (p !== undefined) ref.p = p
      const fromSnapshot = readSnapshotTranscript(paths, ref)
      if (!fromSnapshot.ok) {
        return fail('TRANSCRIPT_NOT_AVAILABLE', '没有这条视频的可用字幕（没有字幕侧车，也没有快照字幕）', { cause: fromSnapshot.code })
      }
      transcript = fromSnapshot
    }
  }
  const query = queryTranscriptRows(transcript.rows, { keyword, startSec, endSec, position, limit, context })
  if (!query.ok) return query
  return {
    ok: true,
    ...(resolvedNoteId ? { noteId: resolvedNoteId } : {}),
    bvid: bv || undefined,
    provenance: transcript.provenance,
    ...(transcript.transcriptSource ? { transcriptSource: transcript.transcriptSource } : {}),
    source: transcript.source,
    ...query,
  }
}
