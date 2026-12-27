/**
 * Deterministic policy for editorial cache keys, rerun penetration and the
 * per-bvid lifetime attempt gate. Pure apart from atomic JSON read/write for
 * the local attempt-gate ledger; never calls models and never touches host config.
 */

import fs from 'node:fs'
import path from 'node:path'

import { sha256 } from './contracts.js'
import { editorialFingerprint } from './editorial-store.js'
import { editorialProfileCacheFingerprint } from './model-profiles.js'
import { EDITORIAL_POLICY_VERSION, ASSESSMENT_THRESHOLD } from './editorial-schema.js'

export const FINGERPRINT_HASH_VERSION = 2
export const BVID_ATTEMPT_GATE_LIMIT = 12
export const BVID_ATTEMPT_GATE_SCHEMA_VERSION = 1
const MAX_GATE_BVIDS = 20000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function localDirOf(paths) {
  if (typeof paths?.localDir === 'string' && paths.localDir) return paths.localDir
  if (typeof paths?.dataRoot === 'string' && paths.dataRoot) return path.join(paths.dataRoot, 'local')
  if (typeof paths?.sourceRoot === 'string' && paths.sourceRoot) return path.join(paths.sourceRoot, 'local')
  return null
}

/**
 * Compute both materialHash v2 (complete deduplicated sorted sets for danmaku
 * and comments, no Top-N truncation) and legacy materialHash v1 (order-sensitive),
 * wrapped with the unchanged fingerprint inputs including provider/model, tier,
 * threshold, policyVersion and stage profile fingerprints (prompt hash / effort).
 *
 * Legacy materialHash intentionally uses sha256(JSON.stringify(...)) to match
 * pre-0.14.7 persisted fingerprints byte-for-byte.
 */
export function computeEditorialCacheFingerprints(input = {}) {
  const part = Number(input.part) || 1
  const bvid = input.bvid ?? ''
  const description = input.description ?? ''
  const transcriptRows = Array.isArray(input.transcriptRows) ? input.transcriptRows : []
  const danmaku = Array.isArray(input.danmaku) ? input.danmaku : []
  const comments = Array.isArray(input.comments) ? input.comments : []
  const base = { bvid, part, title: input.title ?? '', description, provenance: input.provenance ?? 'unknown' }

  const materialHash = sha256(JSON.stringify({
    ...base,
    transcriptRows,
    danmaku: [...new Set(danmaku.map((row) => String(row?.text ?? '')))].sort(),
    comments: [...new Set(comments.map((row) => String(row?.text ?? '')))].sort(),
    external: [],
  }))
  const legacyMaterialHash = sha256(JSON.stringify({
    ...base,
    transcriptRows,
    danmaku: danmaku.map((row) => row?.text),
    comments: comments.map((row) => row?.text),
    external: [],
  }))

  const fpInput = {
    policyVersion: input.policyVersion ?? EDITORIAL_POLICY_VERSION,
    threshold: input.threshold ?? ASSESSMENT_THRESHOLD,
    tier: input.tier ?? 'basic',
    provider: input.provider ?? '',
    model: input.model ?? '',
    bvid,
    part,
  }
  const cacheProfiles = isPlainObject(input.cacheProfiles) ? input.cacheProfiles : {}
  const fingerprint = editorialProfileCacheFingerprint(
    editorialFingerprint({ ...fpInput, materialHash }),
    cacheProfiles,
  )
  const legacyFingerprint = editorialProfileCacheFingerprint(
    editorialFingerprint({ ...fpInput, materialHash: legacyMaterialHash }),
    cacheProfiles,
  )
  return { materialHash, legacyMaterialHash, fingerprint, legacyFingerprint, fingerprintVersion: FINGERPRINT_HASH_VERSION }
}

/**
 * Single source of truth for C2 cache-shortcut penetration. Any explicit redo
 * signal bypasses the positive (`included`) short-circuit.
 */
export function wantsRerunForEditorial(input = {}) {
  return Boolean(
    input.forceRetry === true ||
    input.forceRefresh === true ||
    input.refresh === true ||
    input.explicitRunRerun === true ||
    (Array.isArray(input.intent?.actions) && input.intent.actions.includes('refresh')),
  )
}

export function attemptGateFileOf(paths) {
  const dir = localDirOf(paths)
  return dir ? path.join(dir, 'bvid-attempt-gate.json') : null
}

function normalizeGateState(parsed) {
  if (!isPlainObject(parsed) || !isPlainObject(parsed.bvids)) return null
  const bvids = {}
  for (const [bvid, row] of Object.entries(parsed.bvids)) {
    if (!bvid || !isPlainObject(row)) continue
    const attempts = Number(row.attempts)
    if (!Number.isFinite(attempts) || attempts < 0) continue
    bvids[bvid] = {
      attempts: Math.floor(attempts),
      lastAt: typeof row.lastAt === 'string' ? row.lastAt : '',
      dead: row.dead === true,
      ...(typeof row.deadAt === 'string' && row.deadAt ? { deadAt: row.deadAt } : {}),
    }
  }
  return { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids }
}

/** Read gate state without throwing. Missing file is an empty ok state; corrupt/unreadable flags warning. */
export function readAttemptGateState(paths) {
  const file = attemptGateFileOf(paths)
  if (!file) return { ok: false, code: 'ATTEMPT_GATE_NO_LOCAL_DIR', state: { schemaVersion: 1, bvids: {} }, warning: 'ATTEMPT_GATE_NO_LOCAL_DIR' }
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (cause) {
    if (cause && cause.code === 'ENOENT') return { ok: true, state: { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids: {} } }
    return { ok: false, code: 'ATTEMPT_GATE_READ_FAILED', message: String(cause?.message ?? cause), state: { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids: {} }, warning: 'ATTEMPT_GATE_READ_FAILED' }
  }
  try {
    const parsed = JSON.parse(raw)
    const state = normalizeGateState(parsed)
    if (!state) return { ok: false, code: 'ATTEMPT_GATE_CORRUPT', state: { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids: {} }, warning: 'ATTEMPT_GATE_CORRUPT' }
    return { ok: true, state }
  } catch {
    return { ok: false, code: 'ATTEMPT_GATE_CORRUPT', state: { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids: {} }, warning: 'ATTEMPT_GATE_CORRUPT' }
  }
}

export function checkAttemptGate(paths, bvid, { limit = BVID_ATTEMPT_GATE_LIMIT } = {}) {
  const effectiveLimit = Number.isInteger(limit) && limit > 0 ? limit : BVID_ATTEMPT_GATE_LIMIT
  const read = readAttemptGateState(paths)
  const row = read.state.bvids[bvid] ?? { attempts: 0 }
  const allowed = row.attempts < effectiveLimit
  return {
    ok: read.ok,
    allowed,
    bvid,
    attempts: row.attempts,
    limit: effectiveLimit,
    remaining: Math.max(0, effectiveLimit - row.attempts),
    ...(read.warning ? { warning: read.warning } : {}),
  }
}

function writeGateState(paths, state) {
  const file = attemptGateFileOf(paths)
  if (!file) return { ok: false, code: 'ATTEMPT_GATE_NO_LOCAL_DIR' }
  const entries = Object.entries(state.bvids)
  entries.sort((a, b) => String(b[1].lastAt || '').localeCompare(String(a[1].lastAt || '')) || a[0].localeCompare(b[0]))
  const pruned = {}
  for (const [key, value] of entries.slice(0, MAX_GATE_BVIDS)) pruned[key] = value
  const next = { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids: pruned }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true, state: next }
  } catch (cause) {
    return { ok: false, code: 'ATTEMPT_GATE_WRITE_FAILED', message: String(cause?.message ?? cause) }
  }
}

function resolveStamp(value) {
  const candidate = typeof value === 'function' ? value() : value
  const date = candidate instanceof Date ? candidate : new Date(candidate ?? Date.now())
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString()
}

/** Increment one non-short-circuited attempt. Caller decides whether forceRetry bypassed the gate. */
export function incrementAttemptGate(paths, bvid, { now } = {}) {
  if (typeof bvid !== 'string' || !bvid) return { ok: false, code: 'ATTEMPT_GATE_BVID_REQUIRED' }
  const read = readAttemptGateState(paths)
  if (!read.ok) {
    // Never overwrite a corrupt/unreadable ledger with a partial state: keep prior counts intact.
    return { ok: false, code: read.code, ...(read.warning ? { warning: read.warning } : {}) }
  }
  const stamp = resolveStamp(now)
  const prev = read.state.bvids[bvid] ?? { attempts: 0 }
  const attempts = Math.max(0, Number(prev.attempts) || 0) + 1
  const row = {
    attempts,
    lastAt: stamp,
    dead: attempts >= BVID_ATTEMPT_GATE_LIMIT,
    ...(attempts >= BVID_ATTEMPT_GATE_LIMIT ? { deadAt: prev.deadAt || stamp } : {}),
  }
  const next = { schemaVersion: BVID_ATTEMPT_GATE_SCHEMA_VERSION, bvids: { ...read.state.bvids, [bvid]: row } }
  const written = writeGateState(paths, next)
  return written.ok
    ? { ok: true, bvid, attempts, dead: row.dead, ...(read.warning ? { warning: read.warning } : {}) }
    : written
}
