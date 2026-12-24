/**
 * Local idempotency ledger for account writes.
 *
 * Bilibili offers no server-side idempotency key. This ledger only prevents
 * this plugin from sending twice for the same locally supplied key. It stores
 * a fingerprint and terminal summary, never request objects, payloads or
 * credentials. A key whose outcome is unknown/unconfirmed is never replayed
 * until the caller has performed a read-only reconciliation.
 */

import fs from 'node:fs'

import { safeJsonRead, safeJsonWrite } from './contracts.js'

export const IDEMPOTENCY_SCHEMA_VERSION = 1

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const iso = (millis) => new Date(millis).toISOString()
const nowMillis = (value) => {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? Date.now() : parsed
}
const UNRESOLVED_STATUSES = new Set(['unknown', 'unconfirmed'])

export class IdempotencyError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'IdempotencyError'
    this.code = code
    this.details = details
  }
}

function cleanRecord(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.key !== 'string' || !raw.key) return null
  if (!Number.isSafeInteger(Number(raw.accountMid)) || Number(raw.accountMid) <= 0) return null
  if (typeof raw.action !== 'string' || typeof raw.fingerprint !== 'string') return null
  if (raw.state !== 'running' && raw.state !== 'completed') return null
  return {
    key: raw.key,
    accountMid: Number(raw.accountMid),
    action: raw.action,
    fingerprint: raw.fingerprint,
    batchId: typeof raw.batchId === 'string' ? raw.batchId : null,
    state: raw.state,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : iso(0),
    endedAt: typeof raw.endedAt === 'string' ? raw.endedAt : null,
    unresolved: raw.unresolved === true,
    result: isPlainObject(raw.result) ? raw.result : null,
    ...(isPlainObject(raw.reconciliation) ? { reconciliation: raw.reconciliation } : {}),
  }
}

function sanitizeItem(item) {
  if (!isPlainObject(item)) return item
  const copy = { ...item }
  // Response data can be large/upstream-shaped; it is not needed to replay.
  delete copy.data
  delete copy.raw
  delete copy.transport
  delete copy.eventWarning
  delete copy.eventError
  if (isPlainObject(copy.journal)) copy.journal = { ...copy.journal }
  return copy
}

function sanitizeResult(result) {
  if (!isPlainObject(result)) return {}
  const copy = { ...result }
  delete copy.data
  delete copy.raw
  delete copy.replayed
  delete copy.results
  return copy
}

export function sanitizeResultForLedger(result) {
  const base = sanitizeResult(result)
  return {
    ...base,
    results: Array.isArray(result?.results) ? result.results.map(sanitizeItem) : [],
  }
}

export class IdempotencyLedger {
  constructor({ path = null, now = () => Date.now(), maxRecords = 500 } = {}) {
    this.path = typeof path === 'string' && path ? path : null
    this.now = now
    this.maxRecords = Number.isSafeInteger(maxRecords) && maxRecords > 0 ? maxRecords : 500
    this.records = []
    this.load()
  }

  currentIso() {
    return iso(nowMillis(this.now()))
  }

  load() {
    if (!this.path || !fs.existsSync(this.path)) {
      this.records = []
      return
    }
    const read = safeJsonRead(this.path)
    if (!read.ok) throw new IdempotencyError('IDEMPOTENCY_PARSE_ERROR', `could not read idempotency ledger: ${read.message}`, { path: this.path })
    if (!isPlainObject(read.data) || !Array.isArray(read.data.records)) {
      throw new IdempotencyError('IDEMPOTENCY_SCHEMA_ERROR', 'idempotency ledger must hold a records array', { path: this.path })
    }
    this.records = read.data.records.map(cleanRecord).filter(Boolean)
    // A record still marked running on disk belonged to a previous process that
    // stopped mid-operation. It is conservatively an unknown outcome: the key
    // stays blocked for replay but can now be reconciled read-only.
    for (const record of this.records) {
      if (record.state !== 'running') continue
      record.state = 'completed'
      record.unresolved = true
      record.endedAt = null
      record.result = {
        ok: false,
        status: 'failed',
        action: record.action,
        batchId: record.batchId,
        results: [
          {
            index: 0,
            action: record.action,
            ok: false,
            status: 'unknown',
            outcome: 'unknown',
            code: 'PROCESS_INTERRUPTED',
            requestSent: 'unknown',
            batchId: record.batchId,
          },
        ],
        requestSent: 'unknown',
      }
    }
  }

  persist() {
    if (!this.path) return true
    try {
      safeJsonWrite(this.path, { schemaVersion: IDEMPOTENCY_SCHEMA_VERSION, updatedAt: this.currentIso(), records: this.records })
      return true
    } catch (cause) {
      throw new IdempotencyError('IDEMPOTENCY_PERSIST_FAILED', `could not persist idempotency ledger: ${cause instanceof Error ? cause.message : 'unknown error'}`, { path: this.path })
    }
  }

  find(accountMid, key) {
    const mid = Number(accountMid)
    return this.records.find((record) => record.accountMid === mid && record.key === key) || null
  }

  /** Reserve a new key or report replay/in-progress/conflict/unresolved. */
  begin({ accountMid, key, action, fingerprint, batchId }) {
    const mid = Number(accountMid)
    if (!Number.isSafeInteger(mid) || mid <= 0) throw new IdempotencyError('AUTH_REQUIRED', 'idempotency needs an authenticated account mid')
    if (typeof key !== 'string' || !key) throw new IdempotencyError('IDEMPOTENCY_KEY_INVALID', 'idempotencyKey must be a non-empty string')
    const existing = this.find(mid, key)
    if (existing) {
      if (existing.action !== action || existing.fingerprint !== fingerprint) return { state: 'conflict', record: existing }
      if (existing.state === 'running') return { state: 'in-progress', record: existing }
      if (existing.unresolved) return { state: 'unresolved', record: existing }
      return { state: 'replay', record: existing }
    }
    const record = {
      key,
      accountMid: mid,
      action,
      fingerprint,
      batchId: typeof batchId === 'string' ? batchId : null,
      state: 'running',
      startedAt: this.currentIso(),
      endedAt: null,
      unresolved: false,
      result: null,
    }
    this.records.push(record)
    // Keep terminal history bounded. Running and unresolved records are never
    // pruned: dropping an unresolved key could let a blind retry be sent.
    while (this.records.length > this.maxRecords) {
      const index = this.records.findIndex((item) => item.state === 'completed' && item.unresolved !== true)
      if (index < 0) break
      this.records.splice(index, 1)
    }
    try {
      this.persist()
    } catch (cause) {
      // Nothing was sent when the reservation could not be persisted; do not
      // leave this process looking as though the key is still in progress.
      const index = this.records.indexOf(record)
      if (index >= 0) this.records.splice(index, 1)
      throw cause
    }
    return { state: 'new', record }
  }

  complete(accountMid, key, result) {
    const record = this.find(accountMid, key)
    if (!record || record.state !== 'running') return null
    const clean = sanitizeResultForLedger(result)
    record.state = 'completed'
    record.endedAt = this.currentIso()
    record.result = clean
    record.unresolved = Array.isArray(clean.results) && clean.results.some((item) => UNRESOLVED_STATUSES.has(item?.status))
    this.persist()
    return record
  }

  /** Called only after a read-only reconciliation; never sends or clears data. */
  markReconciled({ accountMid, idempotencyKey, resolution }) {
    const record = this.find(accountMid, idempotencyKey)
    if (!record) throw new IdempotencyError('IDEMPOTENCY_KEY_NOT_FOUND', 'no idempotency record exists for this account and key')
    if (record.state !== 'completed') throw new IdempotencyError('IDEMPOTENCY_IN_PROGRESS', 'the original write is still running in this process')
    if (typeof resolution !== 'string' || !resolution.trim()) throw new IdempotencyError('IDEMPOTENCY_RESOLUTION_REQUIRED', 'a reconciliation resolution is required')
    const cleanResolution = resolution.trim()
    record.reconciliation = { resolution: cleanResolution.slice(0, 80), at: this.currentIso() }
    // 'unresolved' records an attempted check that still could not decide; it
    // must keep blocking replay. Only a decided applied/not-applied clears it.
    record.unresolved = cleanResolution === 'unresolved'
    this.persist()
    return { ...record }
  }

  count() {
    return this.records.length
  }
}
