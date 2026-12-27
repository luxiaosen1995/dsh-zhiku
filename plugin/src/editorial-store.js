/**
 * Local-only assessment records for the optional editorial pipeline.
 *
 * Stored under the selected source's local/ directory, never in note bundles
 * and never synced. Only scores, reasons, routing metadata and timestamps are
 * kept; transcript rows, comments, danmaku and web page text are never copied
 * here. Retryable model/network failures are NOT written: a negative cache
 * would misrepresent an outage as "not worth making".
 */

import fs from 'node:fs'
import path from 'node:path'

import { hashObject } from './contracts.js'
import { EDITORIAL_POLICY_VERSION } from './editorial-schema.js'

export const ASSESSMENT_STORE_SCHEMA_VERSION = 1
export const ASSESSMENT_STATUSES = Object.freeze(['included', 'not_worthy', 'insufficient'])
const STORE_CORRUPT_CODE = 'ASSESSMENT_STORE_CORRUPT'
const STORE_UNREADABLE_CODE = 'ASSESSMENT_STORE_UNREADABLE'
export const MAX_ASSESSMENT_RECORDS = 5000
const MAX_RECORDS = MAX_ASSESSMENT_RECORDS
const MAX_CACHED_FILES = 32

// In-memory lookup indexes keyed by resolved file path. Disk reads remain
// authoritative whenever stat metadata changes; a failed/corrupt read always
// evicts the cached entry rather than falling back to stale memory.
const storeCache = new Map()
// In-memory LRU touches keyed by `${resolvedFile}|${assessmentKey}`. Read hits
// never rewrite a multi-megabyte ledger just to update a timestamp; the touch
// takes effect on the next recordAssessment write via max(updatedAt, lastUsedAt).
const lastUsedAtByKey = new Map()
let lruClock = 0

function nextLruTimestamp() {
  lruClock = Math.max(Date.now(), lruClock + 1)
  return lruClock
}

function lruKeyFor(file, row) {
  return `${file}|${assessmentKeyOf(row)}`
}

function iso(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now())
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString()
}

export function assessmentsFileOf(paths) {
  const localDir = paths?.localDir ?? path.join(paths?.sourceRoot ?? paths?.dataRoot ?? '.', 'local')
  return path.join(localDir, 'assessments.json')
}

/** Read the local ledger without ever treating an unreadable or malformed
 *  file as an empty one: callers must not overwrite history after a bad read. */
function readStore(paths) {
  const file = assessmentsFileOf(paths)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (cause) {
    if (cause && cause.code === 'ENOENT') {
      return { ok: true, store: { schemaVersion: ASSESSMENT_STORE_SCHEMA_VERSION, records: [] } }
    }
    return { ok: false, code: STORE_UNREADABLE_CODE, message: '评估记录文件无法读取，已保留原文件' }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, code: STORE_CORRUPT_CODE, message: '评估记录文件内容损坏或结构不符，已保留原文件' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.records)) {
    return { ok: false, code: STORE_CORRUPT_CODE, message: '评估记录文件内容损坏或结构不符，已保留原文件' }
  }
  const records = parsed.records.filter((row) => row && typeof row === 'object')
  return { ok: true, store: { schemaVersion: ASSESSMENT_STORE_SCHEMA_VERSION, records } }
}

function writeStore(paths, store) {
  const file = assessmentsFileOf(paths)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(store, null, 2) + '\n', 'utf8')
    fs.renameSync(temporary, file)
  } catch (cause) {
    try { fs.rmSync(temporary, { force: true }) } catch { /* best-effort cleanup */ }
    throw cause
  }
  cacheWrittenStore(file, store)
}

function buildIndexes(store) {
  const byKey = new Map()
  const byBvidPart = new Map()
  for (const row of store.records) {
    if (!row || typeof row !== 'object') continue
    const key = assessmentKeyOf(row)
    if (!byKey.has(key)) byKey.set(key, row)
    const bucketKey = `${row.bvid}:${Number(row.part) || 1}`
    let bucket = byBvidPart.get(bucketKey)
    if (!bucket) { bucket = []; byBvidPart.set(bucketKey, bucket) }
    bucket.push(row)
  }
  return { byKey, byBvidPart }
}

function makeCacheEntry(store, stat) {
  return {
    mtimeMs: stat?.mtimeMs ?? null,
    size: stat?.size ?? null,
    store,
    ...buildIndexes(store),
  }
}

function pruneLastUsedForFile(absFile, validKeys) {
  const prefix = `${absFile}|`
  for (const key of lastUsedAtByKey.keys()) {
    if (key.startsWith(prefix) && !validKeys.has(key.slice(prefix.length))) lastUsedAtByKey.delete(key)
  }
}

function cacheEntryFor(absFile, entry) {
  storeCache.delete(absFile)
  storeCache.set(absFile, entry)
  while (storeCache.size > MAX_CACHED_FILES) {
    const oldest = storeCache.keys().next().value
    storeCache.delete(oldest)
  }
}

function cacheWrittenStore(file, store) {
  const absFile = path.resolve(file)
  try {
    const stat = fs.statSync(file)
    cacheEntryFor(absFile, makeCacheEntry(store, stat))
  } catch {
    storeCache.delete(absFile)
    return
  }
  pruneLastUsedForFile(absFile, storeCache.get(absFile).byKey)
}

function readStoreCached(paths) {
  const file = assessmentsFileOf(paths)
  const absFile = path.resolve(file)
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    storeCache.delete(absFile)
    const missing = readStore(paths)
    return { ...missing, entry: missing.ok ? makeCacheEntry(missing.store, null) : null }
  }
  const cached = storeCache.get(absFile)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { ok: true, store: cached.store, entry: cached }
  }
  const read = readStore(paths)
  if (!read.ok) {
    storeCache.delete(absFile)
    return read
  }
  // Only cache when the file did not change underneath the read. Always return
  // an entry (cached or ephemeral) so callers can use its indexes immediately.
  try {
    const after = fs.statSync(file)
    const entry = makeCacheEntry(read.store, after)
    if (after.mtimeMs === stat.mtimeMs && after.size === stat.size) {
      cacheEntryFor(absFile, entry)
      pruneLastUsedForFile(absFile, entry.byKey)
    }
    return { ok: true, store: read.store, entry }
  } catch {
    return { ok: true, store: read.store, entry: makeCacheEntry(read.store, null) }
  }
}

export function assessmentKeyOf({ bvid, part = 1, fingerprint }) {
  const normalizedPart = Number.isInteger(Number(part)) && Number(part) > 0 ? Number(part) : 1
  return `${bvid}:${normalizedPart}:${fingerprint}`
}

/** Fingerprint of the inputs that legitimately change a judgement. */
export function editorialFingerprint(input = {}) {
  return hashObject({
    policy: 'editorial',
    policyVersion: input.policyVersion ?? EDITORIAL_POLICY_VERSION,
    threshold: input.threshold ?? 70,
    tier: input.tier ?? 'basic',
    provider: input.provider ?? '',
    model: input.model ?? '',
    bvid: input.bvid ?? '',
    part: Number(input.part) || 1,
    materialHash: input.materialHash ?? '',
  })
}

function safeStrings(value, limit = 24, length = 500) {
  return (Array.isArray(value) ? value : [])
    .filter((row) => typeof row === 'string' && row.trim())
    .slice(0, limit)
    .map((row) => row.trim().slice(0, length))
}

function cleanScores(value) {
  if (!value || typeof value !== 'object') return null
  const next = {}
  for (const key of ['substance', 'reuse', 'evidence', 'novelty', 'fit']) {
    const n = finiteNumber(value[key])
    if (n !== null) next[key] = n
  }
  return Object.keys(next).length ? next : null
}

/** Number(null) and Number('') are 0 in JS; an absent score must stay absent. */
function finiteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function cleanRecord(input, now) {
  const status = ASSESSMENT_STATUSES.includes(input?.status) ? input.status : null
  if (!status || typeof input?.bvid !== 'string' || !input.bvid) return null
  const created = typeof input.createdAt === 'string' ? input.createdAt : iso(now)
  const score = finiteNumber(input.score)
  const threshold = finiteNumber(input.threshold)
  const rubricVersion = finiteNumber(input.rubricVersion)
  const policyVersion = finiteNumber(input.policyVersion)
  return {
    schemaVersion: ASSESSMENT_STORE_SCHEMA_VERSION,
    id: typeof input.id === 'string' && input.id ? input.id : `assess_${hashObject({ bvid: input.bvid, part: input.part ?? 1, fingerprint: input.fingerprint ?? '', at: created }).slice(0, 16)}`,
    bvid: input.bvid,
    part: Number.isInteger(input.part) && input.part > 0 ? input.part : 1,
    title: typeof input.title === 'string' ? input.title.slice(0, 200) : '',
    status,
    verdict: status === 'included' ? 'worth' : status === 'not_worthy' ? 'not_worthy' : 'insufficient',
    score,
    scores: cleanScores(input.scores),
    reasons: safeStrings(input.reasons, 24),
    missing: safeStrings(input.missing, 12),
    threshold,
    rubricVersion,
    policyVersion: policyVersion === null ? 1 : policyVersion,
    tier: ['basic', 'community', 'web'].includes(input.tier) ? input.tier : 'basic',
    provider: typeof input.provider === 'string' ? input.provider : '',
    model: typeof input.model === 'string' ? input.model : '',
    fingerprint: typeof input.fingerprint === 'string' ? input.fingerprint : '',
    reasonCode: typeof input.reasonCode === 'string' ? input.reasonCode : '',
    ...(typeof input.noteId === 'string' && input.noteId ? { noteId: input.noteId } : {}),
    ...(Number.isInteger(input.fingerprintVersion) ? { fingerprintVersion: input.fingerprintVersion } : {}),
    createdAt: created,
    updatedAt: iso(now),
  }
}

export function findAssessment(paths, { bvid, part = 1, fingerprint } = {}) {
  if (typeof bvid !== 'string' || typeof fingerprint !== 'string' || !fingerprint) return null
  const absFile = path.resolve(assessmentsFileOf(paths))
  const read = readStoreCached(paths)
  // A damaged cache is a miss, never a crash and never a reason to rewrite it.
  if (!read.ok) return null
  const bucket = read.entry?.byBvidPart.get(`${bvid}:${Number(part) || 1}`) ?? []
  const found = bucket.find(
    (row) => row && row.bvid === bvid && (Number(row.part) || 1) === (Number(part) || 1) && row.fingerprint === fingerprint,
  ) ?? null
  if (found) lastUsedAtByKey.set(lruKeyFor(absFile, found), nextLruTimestamp())
  return found
}

function activityTimeOf(absFile, row) {
  const updatedMs = Date.parse(row?.updatedAt ?? '')
  const touchedMs = lastUsedAtByKey.get(lruKeyFor(absFile, row)) ?? 0
  return Math.max(Number.isFinite(updatedMs) ? updatedMs : 0, touchedMs)
}

export function recordAssessment(paths, input, { now = new Date() } = {}) {
  const record = cleanRecord(input, now)
  if (!record) return { ok: false, code: 'ASSESSMENT_INVALID' }
  const absFile = path.resolve(assessmentsFileOf(paths))
  const read = readStoreCached(paths)
  if (!read.ok) return { ok: false, code: read.code, message: read.message }
  try {
    const store = read.store
    const key = assessmentKeyOf(record)
    const existing = (read.entry?.byKey.get(key)) ?? store.records.find((row) => assessmentKeyOf(row) === key)
    if (existing) {
      record.id = existing.id
      record.createdAt = existing.createdAt
    }
    const records = store.records.filter((row) => assessmentKeyOf(row) !== key)
    records.push(record)
    // Effective LRU activity orders eviction (and persisted order) while each
    // record keeps its own updatedAt for display/audit compatibility.
    records.sort((a, b) => activityTimeOf(absFile, b) - activityTimeOf(absFile, a) || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    const kept = records.slice(0, MAX_RECORDS)
    writeStore(paths, { schemaVersion: ASSESSMENT_STORE_SCHEMA_VERSION, records: kept })
    return { ok: true, record }
  } catch (cause) {
    return { ok: false, code: 'ASSESSMENT_WRITE_FAILED', message: String(cause?.message ?? cause) }
  }
}

/**
 * Re-key one cached assessment onto a newer fingerprint without changing its
 * judgement or creation metadata. Disk is read directly; corrupt/unreadable
 * ledgers are never overwritten.
 */
export function migrateAssessmentFingerprint(paths, {
  bvid,
  part = 1,
  fromFingerprint,
  toFingerprint,
  fingerprintVersion = 2,
  // Accepted for API symmetry; migration intentionally preserves updatedAt.
  now: _now = new Date(),
} = {}) {
  void _now
  // Part follows assessmentKeyOf's positive-integer defaulting convention.
  const normalizedPart = Number.isInteger(Number(part)) && Number(part) > 0 ? Number(part) : 1
  if (
    typeof bvid !== 'string' || !bvid
    || typeof fromFingerprint !== 'string' || !fromFingerprint
    || typeof toFingerprint !== 'string' || !toFingerprint
    || !Number.isInteger(fingerprintVersion)
  ) {
    return { ok: false, migrated: false, code: 'ASSESSMENT_INVALID' }
  }
  const absFile = path.resolve(assessmentsFileOf(paths))
  // Read straight from disk and drop any cached view on failure.
  const read = readStore(paths)
  if (!read.ok) {
    storeCache.delete(absFile)
    return { ok: false, migrated: false, code: read.code }
  }
  try {
    const store = read.store
    const source = store.records.find(
      (row) => row && row.bvid === bvid && (Number(row.part) || 1) === normalizedPart && row.fingerprint === fromFingerprint,
    )
    if (!source) return { ok: false, migrated: false, code: 'ASSESSMENT_NOT_FOUND' }
    const targetKey = assessmentKeyOf({ bvid, part: normalizedPart, fingerprint: toFingerprint })
    const sourceKey = assessmentKeyOf(source)
    const conflictingTarget = store.records.find(
      (row) => row && assessmentKeyOf(row) === targetKey && assessmentKeyOf(row) !== sourceKey,
    )
    const inheritedNoteId = !source.noteId && typeof conflictingTarget?.noteId === 'string' && conflictingTarget.noteId
      ? { noteId: conflictingTarget.noteId }
      : {}
    const migrated = {
      ...source,
      ...inheritedNoteId,
      fingerprint: toFingerprint,
      fingerprintVersion,
    }
    const records = store.records.filter((row) => {
      const key = assessmentKeyOf(row)
      return key !== sourceKey && key !== targetKey
    })
    records.push(migrated)
    records.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    writeStore(paths, { schemaVersion: ASSESSMENT_STORE_SCHEMA_VERSION, records: records.slice(0, MAX_RECORDS) })
    return { ok: true, migrated: true, record: migrated }
  } catch (cause) {
    return { ok: false, migrated: false, code: 'ASSESSMENT_WRITE_FAILED', message: String(cause?.message ?? cause) }
  }
}

export function listAssessments(paths, { limit = 50, status = null } = {}) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const read = readStoreCached(paths)
  if (!read.ok) {
    return {
      ok: false,
      code: read.code,
      message: read.message,
      assessments: [],
      total: 0,
      counts: { included: 0, not_worthy: 0, insufficient: 0 },
    }
  }
  const store = read.store
  const filtered = store.records.filter((row) => (status ? row.status === status : true))
  filtered.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  return {
    ok: true,
    assessments: filtered.slice(0, safeLimit),
    total: filtered.length,
    counts: {
      included: store.records.filter((row) => row.status === 'included').length,
      not_worthy: store.records.filter((row) => row.status === 'not_worthy').length,
      insufficient: store.records.filter((row) => row.status === 'insufficient').length,
    },
  }
}
