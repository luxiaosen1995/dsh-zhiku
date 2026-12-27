/**
 * Pure material chunking, atomic per-chunk synthesis checkpoints and
 * deterministic map-reduce claim merging. Zero third-party dependencies.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CHUNK_MAX_BYTES = 65536
export const DEFAULT_CHUNK_THRESHOLD_BYTES = 98304

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function utf8Bytes(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * Split transcriptRows into contiguous, non-overlapping main intervals and
 * attach budgeted context/danmaku/comments. Intervals are 0-based inclusive
 * `[startRow, endRow]`; concatenating slice(startRow, endRow + 1) for every
 * chunk in order reproduces pack.transcriptRows exactly, with no row split.
 */
export function planMaterialChunks(pack, {
  maxChunkBytes = DEFAULT_CHUNK_MAX_BYTES,
  thresholdBytes = DEFAULT_CHUNK_THRESHOLD_BYTES,
  overlapRows = 2,
} = {}) {
  const value = isPlainObject(pack) ? pack : {}
  const maxBytes = positiveInt(maxChunkBytes, DEFAULT_CHUNK_MAX_BYTES)
  const threshold = positiveInt(thresholdBytes, DEFAULT_CHUNK_THRESHOLD_BYTES)
  const overlap = Number.isInteger(overlapRows) && overlapRows >= 0 ? overlapRows : 2
  const transcriptRows = Array.isArray(value.transcriptRows) ? value.transcriptRows : []
  const danmaku = Array.isArray(value.danmaku) ? value.danmaku : []
  const comments = Array.isArray(value.comments) ? value.comments : []
  const external = Array.isArray(value.external) ? value.external : []
  const warnings = Array.isArray(value.warnings) ? value.warnings : []

  const totalBytes = utf8Bytes(JSON.stringify({ transcriptRows, danmaku, comments }))
  if (totalBytes <= threshold || transcriptRows.length === 0) {
    return { needed: false, totalBytes, thresholdBytes: threshold, chunks: [] }
  }

  // Reserve budget for fixed metadata plus the largest possible contextBefore
  // window so normal (non-oversized-row) chunks stay within maxChunkBytes after
  // danmaku/comment trimming, rather than filling 100% with main rows first.
  let maxContextBytes = 2
  for (let s = 0; s < transcriptRows.length; s += 1) {
    const ctxBytes = utf8Bytes(JSON.stringify(transcriptRows.slice(Math.max(0, s - overlap), s)))
    if (ctxBytes > maxContextBytes) maxContextBytes = ctxBytes
  }
  let maxSingleRowBytes = 0
  for (const row of transcriptRows) maxSingleRowBytes = Math.max(maxSingleRowBytes, utf8Bytes(JSON.stringify(row)))
  const reserveBytes = utf8Bytes(JSON.stringify(value.video ?? {}))
    + maxContextBytes
    + utf8Bytes(JSON.stringify(external))
    + utf8Bytes(JSON.stringify(warnings))
    + 128 // field names / JSON punctuation allowance
  const mainBudget = Math.max(maxSingleRowBytes + 2, maxBytes - reserveBytes)

  const ranges = []
  let rowStart = 0
  while (rowStart < transcriptRows.length) {
    let nextRow = rowStart
    let arrayBytes = 2 // '[' + ']'
    while (nextRow < transcriptRows.length) {
      const rowBytes = utf8Bytes(JSON.stringify(transcriptRows[nextRow]))
      const added = arrayBytes + (nextRow > rowStart ? 1 : 0) + rowBytes
      // A single oversized row gets its own chunk, never a mid-row cut.
      if (nextRow > rowStart && added > mainBudget) break
      arrayBytes = added
      nextRow += 1
    }
    ranges.push({ startRow: rowStart, endRow: nextRow - 1 })
    rowStart = nextRow
  }

  const sortedComments = comments
    .map((comment, order) => ({ comment, order }))
    .sort((a, b) => (Number(b.comment?.likes) || 0) - (Number(a.comment?.likes) || 0) || a.order - b.order)
    .map((entry) => entry.comment)

  let effectiveChunkBytes = maxBytes
  const chunks = ranges.map((range, index) => {
    const { startRow, endRow } = range
    const mainRows = transcriptRows.slice(startRow, endRow + 1)
    const contextBefore = transcriptRows.slice(Math.max(0, startRow - overlap), startRow)
    const first = mainRows[0] ?? {}
    const last = mainRows[mainRows.length - 1] ?? {}
    const startSec = Number.isFinite(Number(first.start)) ? Number(first.start) : 0
    const endSec = Number.isFinite(Number(last.end ?? last.start)) ? Number(last.end ?? last.start) : startSec
    const windowDanmaku = danmaku.filter((row) => {
      const t = Number(row?.time ?? row?.start)
      return Number.isFinite(t) && t >= startSec - 60 && t <= endSec + 60
    })

    let chunkPack = {
      video: value.video ?? {},
      transcriptRows: mainRows,
      contextBefore,
      danmaku: windowDanmaku,
      comments: [],
      external,
      warnings,
    }
    const baseBytesWithDanmaku = utf8Bytes(JSON.stringify(chunkPack))
    // First fit likes-desc comments within the remaining budget. Only if the
    // main rows + context + external + window danmaku alone exceed maxBytes do
    // we trim danmaku (main transcript rows are never dropped).
    let danmakuToKeep = windowDanmaku
    if (baseBytesWithDanmaku > maxBytes) {
      // Keep the two '[' ']' bytes of danmaku array in fixedBytes.
      const fixedBytes = baseBytesWithDanmaku - utf8Bytes(JSON.stringify(windowDanmaku)) + 2
      let remaining = maxBytes - fixedBytes
      danmakuToKeep = []
      for (const row of windowDanmaku) {
        const itemBytes = utf8Bytes(JSON.stringify(row)) + (danmakuToKeep.length ? 1 : 0)
        if (itemBytes <= remaining) {
          danmakuToKeep.push(row)
          remaining -= itemBytes
        }
      }
      chunkPack = { ...chunkPack, danmaku: danmakuToKeep }
    }
    const usedBeforeComments = utf8Bytes(JSON.stringify(chunkPack))
    let commentBudget = maxBytes - usedBeforeComments
    const keptComments = []
    for (const comment of sortedComments) {
      const itemBytes = utf8Bytes(JSON.stringify(comment)) + (keptComments.length ? 1 : 0)
      if (itemBytes <= commentBudget) {
        keptComments.push(comment)
        commentBudget -= itemBytes
      }
    }
    chunkPack = { ...chunkPack, comments: keptComments }
    effectiveChunkBytes = Math.max(effectiveChunkBytes, utf8Bytes(JSON.stringify(chunkPack)))
    return { index, startRow, endRow, startSec, endSec, pack: chunkPack }
  })

  return { needed: true, totalBytes, thresholdBytes: threshold, maxChunkBytes: maxBytes, effectiveChunkBytes, chunks }
}

function safeCheckpointKey(bvid) {
  const raw = String(bvid ?? '')
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60)
  return cleaned || `k_${sha256Hex(raw).slice(0, 16)}`
}

export function synthesisCheckpointDirOf(paths, bvid) {
  const localDir = paths?.localDir
    ?? (paths?.sourceRoot || paths?.dataRoot ? path.join(paths?.sourceRoot ?? paths?.dataRoot, 'local') : null)
    // Never silently fall back to process.cwd() for checkpoints.
    ?? path.join(os.tmpdir(), 'zhiku-editorial-local')
  return path.join(localDir, 'synthesis-checkpoints', safeCheckpointKey(bvid))
}

/**
 * Deterministic checkpoint basename (without `.json`) derived from identity and
 * content inputs. Any model/template/tier/chunk-content change produces a new
 * filename, and expectedMeta is still verified on read.
 */
export function chunkCheckpointFileName({
  bvid,
  part = 1,
  provider,
  model,
  tier,
  templateHash,
  chunkIndex,
  chunkContentHash,
} = {}) {
  const index = Number.isInteger(chunkIndex) && chunkIndex >= 0 ? chunkIndex : 0
  const hash = sha256Hex(JSON.stringify({
    kind: 'zhiku-synthesis-chunk-v1',
    bvid: String(bvid ?? ''),
    part: Number(part) || 1,
    provider: String(provider ?? ''),
    model: String(model ?? ''),
    tier: String(tier ?? ''),
    templateHash: String(templateHash ?? ''),
    chunkIndex: index,
    chunkContentHash: String(chunkContentHash ?? ''),
  }))
  return `c-${index}-${hash.slice(0, 16)}`
}

function checkpointPaths(dir, fileName) {
  if (typeof dir !== 'string' || !dir.trim()) return null
  if (typeof fileName !== 'string') return null
  const base = fileName.replace(/\.json$/, '')
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(base)) return null
  return { base, target: path.join(dir, `${base}.json`) }
}

export function writeChunkCheckpoint(dir, fileName, { meta, value } = {}) {
  const paths = checkpointPaths(dir, fileName)
  if (!paths || !isPlainObject(meta)) {
    return { ok: false, code: 'CHECKPOINT_INVALID', message: 'checkpoint 目录、文件名或 meta 不合法' }
  }
  let serialized
  try {
    serialized = JSON.stringify({ meta, value })
    if (typeof serialized !== 'string') throw new Error('checkpoint value is not JSON serializable')
  } catch (cause) {
    return { ok: false, code: 'CHECKPOINT_WRITE_FAILED', message: String(cause?.message ?? cause) }
  }
  let temporary = null
  try {
    fs.mkdirSync(dir, { recursive: true })
    const nonce = crypto.randomBytes(6).toString('hex')
    temporary = path.join(dir, `${paths.base}.${process.pid}.${nonce}.tmp`)
    fs.writeFileSync(temporary, serialized, 'utf8')
    fs.renameSync(temporary, paths.target)
    return { ok: true, file: paths.target }
  } catch (cause) {
    if (temporary) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* best-effort temp cleanup */ }
    }
    return { ok: false, code: 'CHECKPOINT_WRITE_FAILED', message: String(cause?.message ?? cause) }
  }
}

export function readChunkCheckpoint(dir, fileName, expectedMeta = {}) {
  const paths = checkpointPaths(dir, fileName)
  if (!paths) return { ok: false, reason: 'MISS' }
  let raw
  try {
    raw = fs.readFileSync(paths.target, 'utf8')
  } catch (cause) {
    return { ok: false, reason: cause?.code === 'ENOENT' ? 'MISS' : 'CORRUPT' }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'CORRUPT' }
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.meta) || !Object.prototype.hasOwnProperty.call(parsed, 'value')) {
    return { ok: false, reason: 'CORRUPT' }
  }
  const expected = isPlainObject(expectedMeta) ? expectedMeta : {}
  const mismatchedKeys = []
  for (const key of Object.keys(expected)) {
    if (!Object.is(parsed.meta[key], expected[key])) mismatchedKeys.push(key)
  }
  if (mismatchedKeys.length) return { ok: false, reason: 'MISMATCH', mismatchedKeys }
  return { ok: true, value: parsed.value }
}

export function clearSynthesisCheckpoints(paths, bvid) {
  const dir = synthesisCheckpointDirOf(paths, bvid)
  // Guard against ever deleting anything outside a synthesis-checkpoints child.
  if (path.basename(path.dirname(dir)) !== 'synthesis-checkpoints') return false
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Deterministically merge map-stage claims in first-seen order. Duplicate
 * keys (collapsed-whitespace trimmed claim.text, preserving the first original
 * text verbatim) merge evidence deduped by {channel, id, quote, url}.
 */
export function dedupeMapClaims(mapResults, { maxEvidencePerClaim = 12 } = {}) {
  const evidenceLimit = Number.isInteger(maxEvidencePerClaim) && maxEvidencePerClaim >= 0
    ? maxEvidencePerClaim
    : 12
  const entries = []
  for (const item of Array.isArray(mapResults) ? mapResults : []) {
    if (Array.isArray(item)) entries.push(...item)
    else if (isPlainObject(item) && Array.isArray(item.claims)) entries.push(...item.claims)
  }
  const byText = new Map()
  for (const claim of entries) {
    if (!isPlainObject(claim)) continue
    const key = String(claim.text ?? '').replace(/\s+/g, ' ').trim()
    if (!key) continue
    let bucket = byText.get(key)
    if (!bucket) {
      bucket = { claim, evidence: [], seenEvidence: new Set() }
      byText.set(key, bucket)
    }
    for (const ev of Array.isArray(claim.evidence) ? claim.evidence : []) {
      if (bucket.evidence.length >= evidenceLimit) break
      const evKey = JSON.stringify({
        channel: ev?.channel,
        id: ev?.id,
        quote: ev?.quote,
        url: ev?.url,
      })
      if (bucket.seenEvidence.has(evKey)) continue
      bucket.seenEvidence.add(evKey)
      bucket.evidence.push(ev)
    }
  }
  return [...byText.values()].map((bucket) => ({ ...bucket.claim, evidence: bucket.evidence }))
}
