/**
 * dsh-zhiku account write journal v2 (WAL) and batch index (P1 data layer).
 *
 * `local/account-journal.ndjson` is append-only, one JSON object per line:
 *   {seq, batchId, at, phase: 'intent'|'done', action, object, before,
 *    afterExpected, afterActual, requestSent, outcome, httpStatus, apiCode,
 *    idempotencyKey, reversible, reversalOf, error, planId, grantId, index}
 * Single terminal entries without `phase` stay readable. An `intent` without
 * a matching `done` folds to `requestSent: 'unknown', outcome: 'UNKNOWN'`.
 *
 * `local/account-batches.json` indexes batches: {schemaVersion: 2, batches}.
 *
 * Pure helpers `foldJournalStatus`, `buildRollbackPlan` and
 * `checkRollbackPrecondition` never touch the disk. Credential-shaped keys or
 * values are refused before anything is written. No network here.
 */

import fs from 'node:fs'
import path from 'node:path'

import { assertCredentialFree, safeJsonRead, safeJsonWrite } from './contracts.js'

export const JOURNAL_SCHEMA_VERSION = 2
export const BATCHES_SCHEMA_VERSION = 2

export const JOURNAL_PHASES = Object.freeze(['intent', 'done'])
export const BATCH_KINDS = Object.freeze(['organize', 'single', 'move', 'rollback'])
export const BATCH_STATUSES = Object.freeze(['done', 'partial', 'failed', 'pending'])
export const REQUEST_SENT_VALUES = Object.freeze([true, false, 'unknown'])

const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

const isIsoTimestamp = (value) =>
  typeof value === 'string' && ISO_RE.test(value) && !Number.isNaN(Date.parse(value))

const isPositiveInt = (value) => Number.isSafeInteger(value) && value > 0

const isRequestSent = (value) => value === true || value === false || value === 'unknown'

// Journal-specific credential key guard: csrf and task-adjacent aliases are
// refused in addition to what contracts.assertCredentialFree already catches.
const FORBIDDEN_KEY_RE =
  /(cookie|csrf|xsrf|sessdata|bili_jct|buvid|authorization|password|passwd|token|secret|credential|api[_-]?key)/i

/** Recursively find the first credential-shaped key. Returns its path or null. */
function findForbiddenCredentialKey(value, pathName = 'entry') {
  const seen = new WeakSet()
  const walk = (current, currentPath) => {
    if (current === null || typeof current !== 'object') return null
    if (seen.has(current)) return null
    seen.add(current)
    for (const [key, child] of Object.entries(current)) {
      const childPath = currentPath ? `${currentPath}.${key}` : key
      if (FORBIDDEN_KEY_RE.test(key)) return childPath
      const nested = walk(child, childPath)
      if (nested) return nested
    }
    return null
  }
  return walk(value, pathName)
}

function resolveNowIso(now) {
  if (now === undefined || now === null) return new Date().toISOString()
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function journalFileOf(paths) {
  if (paths && typeof paths.accountJournalFile === 'string' && paths.accountJournalFile) {
    return paths.accountJournalFile
  }
  if (paths && typeof paths.localDir === 'string' && paths.localDir) {
    return path.join(paths.localDir, 'account-journal.ndjson')
  }
  return null
}

function batchesFileOf(paths) {
  if (paths && typeof paths.accountBatchesFile === 'string' && paths.accountBatchesFile) {
    return paths.accountBatchesFile
  }
  if (paths && typeof paths.localDir === 'string' && paths.localDir) {
    return path.join(paths.localDir, 'account-batches.json')
  }
  return null
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate one journal entry shape (no disk access). Never throws.
 *
 * @returns {{ok: boolean, errors: Array<{code: string, path: string, message: string}>}}
 */
export function validateJournalEntry(entry) {
  const errors = []
  const push = (code, pathName, message) => errors.push({ code, path: pathName, message })
  if (!isPlainObject(entry)) {
    push('JOURNAL_ENTRY_TYPE', 'entry', 'journal entry must be an object')
    return { ok: false, errors }
  }
  if (entry.phase !== undefined && !JOURNAL_PHASES.includes(entry.phase)) {
    push('JOURNAL_PHASE', 'phase', "phase must be 'intent' or 'done' when present")
  }
  if (!isNonEmptyString(entry.action)) {
    push('JOURNAL_ACTION', 'action', 'action must be a non-empty string')
  }
  if (entry.at !== undefined && !isIsoTimestamp(entry.at)) {
    push('JOURNAL_AT', 'at', 'at must be an ISO timestamp when present')
  }
  for (const key of ['batchId', 'idempotencyKey', 'planId']) {
    if (entry[key] !== undefined && entry[key] !== null && !isNonEmptyString(entry[key])) {
      push('JOURNAL_FIELD', key, `${key} must be a non-empty string when present`)
    }
  }
  if (entry.seq !== undefined && entry.seq !== null && !isPositiveInt(entry.seq)) {
    push('JOURNAL_SEQ', 'seq', 'seq must be a positive integer when present')
  }
  if (entry.object !== undefined) {
    if (!isPlainObject(entry.object)) {
      push('JOURNAL_OBJECT', 'object', 'object must be an object')
    } else {
      const object = entry.object
      if (object.bvid !== undefined && (typeof object.bvid !== 'string' || !BVID_RE.test(object.bvid))) {
        push('JOURNAL_OBJECT', 'object.bvid', 'object.bvid must look like BV + 10 chars')
      }
      if (object.aid !== undefined && object.aid !== null && !isPositiveInt(object.aid)) {
        push('JOURNAL_OBJECT', 'object.aid', 'object.aid must be a positive integer')
      }
      if (object.folderId !== undefined && object.folderId !== null && !isPositiveInt(object.folderId)) {
        push('JOURNAL_OBJECT', 'object.folderId', 'object.folderId must be a positive integer')
      }
      if (object.folderTitle !== undefined && typeof object.folderTitle !== 'string') {
        push('JOURNAL_OBJECT', 'object.folderTitle', 'object.folderTitle must be a string')
      }
      if (object.mediaIds !== undefined) {
        if (
          !Array.isArray(object.mediaIds) ||
          object.mediaIds.some(
            (id) =>
              !(isPositiveInt(id) || (typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id))),
          )
        ) {
          push('JOURNAL_OBJECT', 'object.mediaIds', 'object.mediaIds must be an array of positive ids')
        }
      }
      // Identifiers for the follow / relation-group / watch-later actions.
      // They are account ids, never credentials.
      for (const key of ['mid', 'fid']) {
        if (object[key] !== undefined && object[key] !== null && !isPositiveInt(object[key])) {
          push('JOURNAL_OBJECT', `object.${key}`, `${key} must be a positive integer`)
        }
      }
      for (const key of ['tagId', 'fromTagId', 'toTagId']) {
        if (object[key] !== undefined && object[key] !== null && !isPositiveInt(object[key])) {
          push('JOURNAL_OBJECT', `object.${key}`, `${key} must be a positive integer`)
        }
      }
      for (const key of ['name', 'newName', 'previousName']) {
        if (object[key] !== undefined && object[key] !== null && typeof object[key] !== 'string') {
          push('JOURNAL_OBJECT', `object.${key}`, `${key} must be a string`)
        }
      }
      for (const key of ['beforeTagIds', 'afterTagIds', 'beforeTagids', 'afterTagids']) {
        if (
          object[key] !== undefined &&
          (!Array.isArray(object[key]) || object[key].some((id) => !isPositiveInt(id)))
        ) {
          push('JOURNAL_OBJECT', `object.${key}`, `${key} must be an array of positive tag ids`)
        }
      }
    }
  }
  if (entry.index !== undefined && entry.index !== null && (!Number.isInteger(entry.index) || entry.index < 0)) {
    push('JOURNAL_INDEX', 'index', 'index must be a non-negative integer')
  }
  for (const key of ['grantId', 'operationId']) {
    if (entry[key] !== undefined && entry[key] !== null && !isNonEmptyString(entry[key])) {
      push('JOURNAL_FIELD', key, `${key} must be a non-empty string when present`)
    }
  }
  for (const key of ['before', 'afterExpected', 'afterActual']) {
    if (entry[key] !== undefined && entry[key] !== null) {
      if (!isPlainObject(entry[key])) {
        push('JOURNAL_STATE', key, `${key} must be an object when present`)
      } else if (entry[key].memberships !== undefined && !Array.isArray(entry[key].memberships)) {
        push('JOURNAL_STATE', `${key}.memberships`, 'memberships must be an array')
      }
    }
  }
  if (entry.requestSent !== undefined && !isRequestSent(entry.requestSent)) {
    push('JOURNAL_REQUEST_SENT', 'requestSent', "requestSent must be true, false or 'unknown'")
  }
  if (entry.outcome !== undefined && entry.outcome !== null && !isNonEmptyString(entry.outcome)) {
    push('JOURNAL_OUTCOME', 'outcome', 'outcome must be a non-empty string when present')
  }
  if (
    entry.httpStatus !== undefined &&
    entry.httpStatus !== null &&
    (!Number.isInteger(entry.httpStatus) || entry.httpStatus < 0)
  ) {
    push('JOURNAL_FIELD', 'httpStatus', 'httpStatus must be a non-negative integer or null')
  }
  // Bilibili business codes are commonly negative (-101 not logged in,
  // -111 csrf invalid, -400 bad request, …). Rejecting them here used to make
  // the done entry fail silently while the API lookup had already happened.
  if (
    entry.apiCode !== undefined &&
    entry.apiCode !== null &&
    !Number.isInteger(entry.apiCode)
  ) {
    push('JOURNAL_FIELD', 'apiCode', 'apiCode must be an integer or null')
  }
  if (entry.reversible !== undefined && typeof entry.reversible !== 'boolean') {
    push('JOURNAL_REVERSIBLE', 'reversible', 'reversible must be a boolean when present')
  }
  if (
    entry.reversalOf !== undefined &&
    entry.reversalOf !== null &&
    !isPositiveInt(entry.reversalOf)
  ) {
    push('JOURNAL_REVERSAL_OF', 'reversalOf', 'reversalOf must be a positive seq or null')
  }
  if (entry.reconciled !== undefined && typeof entry.reconciled !== 'boolean') {
    push('JOURNAL_RECONCILED', 'reconciled', 'reconciled must be a boolean when present')
  }
  if (
    entry.error !== undefined &&
    entry.error !== null &&
    typeof entry.error !== 'string' &&
    !isPlainObject(entry.error)
  ) {
    push('JOURNAL_ERROR', 'error', 'error must be a string, object or null')
  }
  const credentials = assertCredentialFree(entry, 'entry')
  if (!credentials.ok) {
    push('CREDENTIAL_IN_PAYLOAD', credentials.path ?? 'entry', 'journal entries must never contain credentials')
  } else {
    const forbiddenKey = findForbiddenCredentialKey(entry, 'entry')
    if (forbiddenKey) {
      push('CREDENTIAL_IN_PAYLOAD', forbiddenKey, 'journal entries must never contain credentials')
    }
  }
  return { ok: errors.length === 0, errors }
}

// ---------------------------------------------------------------------------
// Append-only journal
// ---------------------------------------------------------------------------

function readJournalFile(file) {
  let text = ''
  try {
    if (!fs.existsSync(file)) return { ok: true, text: '', exists: false, entries: [], corruptLines: 0 }
    text = fs.readFileSync(file, 'utf8')
  } catch (cause) {
    return {
      ok: false,
      code: 'JOURNAL_READ_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  const entries = []
  let corruptLines = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const row = JSON.parse(line)
      if (!isPlainObject(row) || !isPositiveInt(row.seq)) {
        corruptLines += 1
        continue
      }
      entries.push(row)
    } catch {
      corruptLines += 1
    }
  }
  return { ok: true, text, exists: true, entries, corruptLines }
}

/**
 * Append one journal entry, assigning the next monotonic `seq` (max + 1) and
 * defaulting `at`. Corrupt trailing lines are skipped, never repaired.
 *
 * @returns {{ok: true, entry: object} | {ok: false, code: string, message: string, errors?: Array<object>}}
 */
export function appendJournalEntry(paths, entry, { now } = {}) {
  const file = journalFileOf(paths)
  if (!file) return { ok: false, code: 'JOURNAL_PATH_MISSING', message: 'accountJournalFile is not resolved' }
  if (!isPlainObject(entry)) {
    return { ok: false, code: 'INVALID_JOURNAL_ENTRY', message: 'journal entry must be an object' }
  }
  const credentials = assertCredentialFree(entry, 'entry')
  if (!credentials.ok) {
    return {
      ok: false,
      code: 'CREDENTIAL_IN_PAYLOAD',
      message: 'journal entries must never contain credentials',
      path: credentials.path,
    }
  }
  const forbiddenKey = findForbiddenCredentialKey(entry, 'entry')
  if (forbiddenKey) {
    return {
      ok: false,
      code: 'CREDENTIAL_IN_PAYLOAD',
      message: 'journal entries must never contain credentials',
      path: forbiddenKey,
    }
  }
  const validation = validateJournalEntry(entry)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'INVALID_JOURNAL_ENTRY',
      message: 'journal entry failed validation',
      errors: validation.errors,
    }
  }
  const existing = readJournalFile(file)
  if (!existing.ok) return existing
  const maxSeq = existing.entries.reduce(
    (max, row) => (Number.isSafeInteger(row.seq) && row.seq > max ? row.seq : max),
    0,
  )
  const saved = {
    ...entry,
    seq: maxSeq + 1,
    at: isIsoTimestamp(entry.at) ? entry.at : resolveNowIso(now),
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const needsNewline = existing.exists && existing.text.length > 0 && !existing.text.endsWith('\n')
    fs.appendFileSync(file, `${needsNewline ? '\n' : ''}${JSON.stringify(saved)}\n`, 'utf8')
  } catch (cause) {
    return {
      ok: false,
      code: 'JOURNAL_WRITE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  return { ok: true, entry: saved }
}

/**
 * Read journal entries newest-first (seq descending) with seq-cursor paging.
 * Corrupt lines are counted and skipped instead of throwing.
 *
 * `all: true` (or `limit: Infinity`) returns every valid entry without a page
 * bound; rollback analysis must never work on a truncated journal.
 *
 * @returns {{ok: true, entries: object[], nextCursor: number|null, total: number, corruptLines: number}
 *   | {ok: false, code: string, message: string}}
 */
export function readJournal(paths, { limit = 50, cursor, all = false } = {}) {
  const file = journalFileOf(paths)
  if (!file) return { ok: false, code: 'JOURNAL_PATH_MISSING', message: 'accountJournalFile is not resolved' }
  const read = readJournalFile(file)
  if (!read.ok) return read
  const wantsAll = all === true || limit === Infinity || limit === null
  const size = wantsAll
    ? null
    : Number.isInteger(limit) && limit > 0
      ? Math.min(limit, 500)
      : 50
  const ordered = read.entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.seq - a.entry.seq || b.index - a.index)
    .map((row) => row.entry)
  let cursorSeq = null
  if (typeof cursor === 'number' && Number.isInteger(cursor) && cursor > 0) cursorSeq = cursor
  else if (typeof cursor === 'string' && /^[1-9]\d*$/.test(cursor.trim())) cursorSeq = Number(cursor.trim())
  const filtered = cursorSeq === null ? ordered : ordered.filter((entry) => entry.seq < cursorSeq)
  const page = size === null ? filtered : filtered.slice(0, size)
  const nextCursor =
    size !== null && filtered.length > page.length && page.length > 0
      ? page[page.length - 1].seq
      : null
  return {
    ok: true,
    entries: page,
    nextCursor,
    total: ordered.length,
    corruptLines: read.corruptLines,
  }
}

// ---------------------------------------------------------------------------
// Batches index
// ---------------------------------------------------------------------------

/**
 * Read `local/account-batches.json`. Missing file → empty list; corrupt file →
 * structured error.
 *
 * @returns {{ok: true, schemaVersion: 2, batches: object[], updatedAt: string|null}
 *   | {ok: false, code: string, message: string}}
 */
export function readBatches(paths) {
  const file = batchesFileOf(paths)
  if (!file) return { ok: false, code: 'BATCHES_PATH_MISSING', message: 'accountBatchesFile is not resolved' }
  if (!fs.existsSync(file)) {
    return { ok: true, schemaVersion: BATCHES_SCHEMA_VERSION, batches: [], updatedAt: null }
  }
  const read = safeJsonRead(file)
  if (!read.ok) {
    return { ok: false, code: 'BATCHES_CORRUPT', message: `could not read account batches: ${read.message}` }
  }
  const data = read.data
  if (!isPlainObject(data) || !Array.isArray(data.batches)) {
    return { ok: false, code: 'BATCHES_INVALID', message: 'account-batches.json must hold a batches array' }
  }
  return {
    ok: true,
    schemaVersion: BATCHES_SCHEMA_VERSION,
    batches: data.batches.filter(isPlainObject),
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  }
}

function normalizeBatch(batch, nowIso) {
  const errors = []
  const push = (code, pathName, message) => errors.push({ code, path: pathName, message })
  if (!isPlainObject(batch)) {
    return { ok: false, errors: [{ code: 'BATCH_TYPE', path: 'batch', message: 'batch must be an object' }] }
  }
  if (typeof batch.batchId !== 'string' || !BATCH_ID_RE.test(batch.batchId)) {
    push('BATCH_ID', 'batch.batchId', 'batchId must be 1-120 safe characters')
  }
  if (batch.kind !== undefined && !BATCH_KINDS.includes(batch.kind)) {
    push('BATCH_KIND', 'batch.kind', `kind must be one of ${BATCH_KINDS.join(', ')}`)
  }
  if (batch.status !== undefined && !BATCH_STATUSES.includes(batch.status)) {
    push('BATCH_STATUS', 'batch.status', `status must be one of ${BATCH_STATUSES.join(', ')}`)
  }
  if (batch.createdAt !== undefined && !isIsoTimestamp(batch.createdAt)) {
    push('BATCH_CREATED_AT', 'batch.createdAt', 'createdAt must be an ISO timestamp')
  }
  if (batch.items !== undefined && !Array.isArray(batch.items)) {
    push('BATCH_ITEMS', 'batch.items', 'items must be an array')
  }
  if (batch.reversible !== undefined && typeof batch.reversible !== 'boolean') {
    push('BATCH_REVERSIBLE', 'batch.reversible', 'reversible must be a boolean')
  }
  if (batch.planId !== undefined && batch.planId !== null && !isNonEmptyString(batch.planId)) {
    push('BATCH_PLAN_ID', 'batch.planId', 'planId must be a non-empty string when present')
  }
  if (batch.rolledBackAt !== undefined && batch.rolledBackAt !== null && !isIsoTimestamp(batch.rolledBackAt)) {
    push('BATCH_ROLLED_BACK_AT', 'batch.rolledBackAt', 'rolledBackAt must be an ISO timestamp or null')
  }
  const credentials = assertCredentialFree(batch, 'batch')
  if (!credentials.ok) {
    push('CREDENTIAL_IN_PAYLOAD', credentials.path ?? 'batch', 'batches must never contain credentials')
  } else {
    const forbiddenKey = findForbiddenCredentialKey(batch, 'batch')
    if (forbiddenKey) {
      push('CREDENTIAL_IN_PAYLOAD', forbiddenKey, 'batches must never contain credentials')
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  const normalized = {
    batchId: batch.batchId,
    planId: batch.planId ?? null,
    kind: batch.kind ?? 'single',
    createdAt: batch.createdAt ?? nowIso,
    items: Array.isArray(batch.items) ? batch.items : [],
    status: batch.status ?? 'pending',
    reversible: batch.reversible === true,
  }
  if (isIsoTimestamp(batch.rolledBackAt)) normalized.rolledBackAt = batch.rolledBackAt
  return { ok: true, batch: normalized, createdAtProvided: batch.createdAt !== undefined }
}

/**
 * Insert or replace one batch in `local/account-batches.json`.
 *
 * @returns {{ok: true, batch: object, batches: object[]} | {ok: false, code: string, message: string, errors?: Array<object>}}
 */
export function upsertBatch(paths, batch, { now } = {}) {
  const file = batchesFileOf(paths)
  if (!file) return { ok: false, code: 'BATCHES_PATH_MISSING', message: 'accountBatchesFile is not resolved' }
  const nowIso = resolveNowIso(now)
  const current = readBatches(paths)
  if (!current.ok) return current
  const existing = current.batches.find((row) => row.batchId === batch?.batchId) ?? null
  // Upsert merges into the stored batch so omitted fields keep their values.
  const mergedInput = existing && isPlainObject(batch) ? { ...existing, ...batch } : batch
  if (existing && isPlainObject(batch) && batch.createdAt === undefined) {
    mergedInput.createdAt = existing.createdAt
  }
  const normalized = normalizeBatch(mergedInput, nowIso)
  if (!normalized.ok) {
    return {
      ok: false,
      code: 'INVALID_BATCH',
      message: 'batch failed validation',
      errors: normalized.errors,
    }
  }
  const saved = { ...normalized.batch }
  if (isPlainObject(batch) && Object.prototype.hasOwnProperty.call(batch, 'rolledBackAt') && batch.rolledBackAt === null) {
    delete saved.rolledBackAt
  }
  const batches = current.batches
    .filter((row) => row.batchId !== saved.batchId)
    .concat([saved])
    .sort(
      (a, b) =>
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
        String(a.batchId ?? '').localeCompare(String(b.batchId ?? '')),
    )
  try {
    safeJsonWrite(file, {
      schemaVersion: BATCHES_SCHEMA_VERSION,
      batches,
      updatedAt: nowIso,
    })
  } catch (cause) {
    return {
      ok: false,
      code: 'BATCHES_WRITE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  return { ok: true, batch: saved, batches }
}

// ---------------------------------------------------------------------------
// Pure folding / rollback planning
// ---------------------------------------------------------------------------

function objectIdentity(object) {
  const row = isPlainObject(object) ? object : {}
  return [
    typeof row.bvid === 'string' ? row.bvid : '',
    row.aid !== undefined && row.aid !== null ? String(row.aid) : '',
    row.folderId !== undefined && row.folderId !== null ? String(row.folderId) : '',
    Array.isArray(row.mediaIds) ? row.mediaIds.join(',') : '',
  ].join('|')
}

function foldKeyOf(entry) {
  const idem = isNonEmptyString(entry.idempotencyKey) ? entry.idempotencyKey : ''
  if (idem) return `idem:${idem}`
  const batchId = isNonEmptyString(entry.batchId) ? entry.batchId : ''
  if (batchId) {
    return `batch:${batchId}|${entry.action ?? ''}|${objectIdentity(entry.object)}`
  }
  const seq = Number.isInteger(entry.seq) && entry.seq > 0 ? entry.seq : 0
  return `seq:${seq}`
}

function laterOf(left, right) {
  if (!left) return right ?? null
  if (!right) return left
  return (right.seq ?? 0) >= (left.seq ?? 0) ? right : left
}

/**
 * Fold intent/done pairs into one settled record per operation. An intent
 * with no `done` settles as `{requestSent: 'unknown', outcome: 'UNKNOWN'}`.
 * Terminal entries without `phase` are treated as done.
 *
 * @param {object[]} entries journal entries (any order)
 * @returns {object[]} folded records sorted by seq ascending
 */
export function foldJournalStatus(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter(isPlainObject)
  const ordered = list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.seq ?? 0) - (b.entry.seq ?? 0) || a.index - b.index)
  const groups = new Map()
  for (const { entry } of ordered) {
    const key = foldKeyOf(entry)
    if (!groups.has(key)) groups.set(key, { key, intents: [], dones: [] })
    const group = groups.get(key)
    if (entry.phase === 'intent') group.intents.push(entry)
    else group.dones.push(entry)
  }
  const folded = []
  for (const group of groups.values()) {
    let intent = null
    for (const entry of group.intents) intent = laterOf(intent, entry)
    let done = null
    for (const entry of group.dones) done = laterOf(done, entry)
    const settled = Boolean(done)
    const primary = done ?? intent ?? {}
    const fallback = intent ?? done ?? {}
    let requestSent = 'unknown'
    if (settled) {
      if (isRequestSent(done.requestSent)) requestSent = done.requestSent
      else if (isRequestSent(intent?.requestSent)) requestSent = intent.requestSent
    }
    folded.push({
      key: group.key,
      seq: Number.isInteger(primary.seq) ? primary.seq : null,
      batchId: primary.batchId ?? fallback.batchId ?? null,
      idempotencyKey: primary.idempotencyKey ?? fallback.idempotencyKey ?? null,
      planId: primary.planId ?? fallback.planId ?? null,
      action: primary.action ?? fallback.action ?? '',
      object: primary.object ?? fallback.object ?? null,
      before: primary.before ?? fallback.before ?? null,
      afterExpected: primary.afterExpected ?? fallback.afterExpected ?? null,
      afterActual: primary.afterActual ?? fallback.afterActual ?? null,
      requestSent,
      outcome: settled ? (isNonEmptyString(done.outcome) ? done.outcome : 'UNKNOWN') : 'UNKNOWN',
      httpStatus: settled && Number.isInteger(done.httpStatus) ? done.httpStatus : null,
      apiCode: settled && Number.isInteger(done.apiCode) ? done.apiCode : null,
      reversible: typeof primary.reversible === 'boolean' ? primary.reversible : fallback.reversible === true,
      reversalOf: primary.reversalOf ?? fallback.reversalOf ?? null,
      error: primary.error ?? fallback.error ?? null,
      at: primary.at ?? fallback.at ?? null,
      settled,
      intentSeq: intent && Number.isInteger(intent.seq) ? intent.seq : null,
      doneSeq: done && Number.isInteger(done.seq) ? done.seq : null,
      grantId: primary.grantId ?? fallback.grantId ?? null,
      operationId: primary.operationId ?? fallback.operationId ?? null,
      index: Number.isInteger(primary.index) ? primary.index : Number.isInteger(fallback.index) ? fallback.index : null,
      reconciled: primary.reconciled === true || done?.reconciled === true,
    })
  }
  return folded.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
}

function pickObject(object, keys) {
  const row = isPlainObject(object) ? object : {}
  const picked = {}
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) picked[key] = row[key]
  }
  return picked
}

function folderIdOf(value) {
  if (Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value.trim())) return Number(value.trim())
  return null
}

function positiveIdOf(value) {
  if (Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value.trim())) {
    const number = Number(value.trim())
    return Number.isSafeInteger(number) && number > 0 ? number : null
  }
  return null
}

function tagSetOf(...candidates) {
  for (const value of candidates) {
    if (!Array.isArray(value)) continue
    const ids = value.map(positiveIdOf)
    if (ids.some((id) => id === null)) continue
    return [...new Set(ids)].sort((a, b) => a - b)
  }
  return null
}

const LOSSY_WATCH_LATER_WARNING =
  '重新加入只能尽量恢复“在稍后再看中”，不能保证恢复原进度、加入时间或排序'

/** Stable identity of the video one journal object refers to (bvid wins, aid fallback). */
function videoObjectKey(object) {
  const row = isPlainObject(object) ? object : {}
  if (typeof row.bvid === 'string' && row.bvid) return `bvid:${row.bvid}`
  const aid = Number(row.aid)
  if (Number.isSafeInteger(aid) && aid > 0) return `aid:${aid}`
  return null
}

/**
 * Build the inverse-operation plan for a batch or the whole journal.
 *
 * - `fav-add` → `fav-remove` (same folderId)
 * - `fav-remove` → `fav-add` (same folderId)
 * - `move` / `fav-move` → reverse move when `object.from`/`object.to` (or
 *   `fromFolderId`/`toFolderId`) were recorded, otherwise unsupported
 * - `folder-del` / `folder-delete` and every other action →
 *   `{reversible: false, code: 'ROLLBACK_UNSUPPORTED'}`
 *
 * Entries that are themselves reversals (`reversalOf` set) and entries
 * already reversed by a successful (`outcome: 'OK'`) reversal are skipped.
 * Each plan item carries `{reversalOfSeq, action, object, expectedMemberships}`
 * plus `batchExpectedMemberships` when the video has a known final state: the
 * last settled non-reversal expectation for that same video (bvid, else aid),
 * so a multi-step batch on one object (add then remove) can be verified
 * against its final state instead of each intermediate step.
 *
 * The plan is ordered by seq descending so undo runs most-recent step first.
 *
 * @param {object[]} entries journal entries
 * @returns {object[]} plan items (reversible or explicitly unsupported)
 */
export function buildRollbackPlan(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter(isPlainObject)
  const reversedSeqs = new Set()
  for (const entry of list) {
    if (isPositiveInt(entry.reversalOf) && entry.outcome === 'OK') {
      reversedSeqs.add(entry.reversalOf)
    }
  }
  const folded = foldJournalStatus(list)
  // Final expected memberships per video object across the whole batch, from
  // the last step that could have changed the account (seq ascending).
  const batchFinalExpected = new Map()
  for (const item of folded) {
    if (item.reversalOf !== null && item.reversalOf !== undefined) continue
    if (item.requestSent === false && item.outcome !== 'OK') continue
    const key = videoObjectKey(item.object)
    if (!key || !Array.isArray(item.afterExpected?.memberships)) continue
    batchFinalExpected.set(key, item.afterExpected.memberships.slice())
  }
  const plan = []
  for (const item of folded) {
    if (item.reversalOf !== null && item.reversalOf !== undefined) continue
    if (!Number.isInteger(item.seq) || reversedSeqs.has(item.seq)) continue
    // Only a confirmed successful write can be compensated. Definitively failed,
    // unknown and unconfirmed outcomes never enter the rollback plan; the
    // latter two must be reconciled by an explicit read first. "Already
    // applied" means no request was sent, so there is nothing to undo either.
    if (item.alreadyApplied === true || item.outcome !== 'OK') continue
    if (item.requestSent === false) continue
    const object = isPlainObject(item.object) ? item.object : {}
    const expectedMemberships = Array.isArray(item.afterExpected?.memberships)
      ? item.afterExpected.memberships.slice()
      : []
    const objectKey = videoObjectKey(object)
    const batchExpected =
      objectKey && batchFinalExpected.has(objectKey) ? batchFinalExpected.get(objectKey).slice() : null
    const base = {
      reversalOfSeq: item.seq,
      batchId: item.batchId ?? null,
      originalAction: item.action,
      requestSent: item.requestSent,
      outcome: item.outcome,
      expectedMemberships,
      ...(batchExpected ? { batchExpectedMemberships: batchExpected } : {}),
      before: item.before ?? null,
      afterExpected: item.afterExpected ?? null,
      afterActual: item.afterActual ?? null,
      ...(item.reconciled === true ? { reconciled: true } : {}),
      reversible: false,
    }
    if (item.action === 'fav-add') {
      plan.push({
        ...base,
        action: 'fav-remove',
        object: pickObject(object, ['bvid', 'aid', 'folderId', 'folderTitle']),
        reversible: true,
      })
      continue
    }
    if (item.action === 'fav-remove') {
      plan.push({
        ...base,
        action: 'fav-add',
        object: pickObject(object, ['bvid', 'aid', 'folderId', 'folderTitle']),
        reversible: true,
      })
      continue
    }
    if (item.action === 'move' || item.action === 'fav-move') {
      const from = folderIdOf(object.from ?? object.fromFolderId)
      const to = folderIdOf(object.to ?? object.toFolderId)
      if (from && to) {
        plan.push({
          ...base,
          action: 'move',
          object: { ...pickObject(object, ['bvid', 'aid']), from: to, to: from },
          reversible: true,
        })
      } else {
        plan.push({
          ...base,
          action: 'move',
          object: pickObject(object, ['bvid', 'aid', 'from', 'to', 'fromFolderId', 'toFolderId']),
          reversible: false,
          code: 'ROLLBACK_UNSUPPORTED',
          reason: 'move without recorded from/to folders cannot be reversed',
        })
      }
      continue
    }
    if (item.action === 'folder-del' || item.action === 'folder-delete') {
      plan.push({
        ...base,
        action: item.action,
        object: pickObject(object, ['folderId', 'folderTitle', 'mediaIds']),
        reversible: false,
        code: 'ROLLBACK_UNSUPPORTED',
        reason: 'folder deletion is irreversible and never enters rollback',
      })
      continue
    }
    if (item.action === 'follow' || item.action === 'unfollow') {
      const mid = positiveIdOf(object.mid ?? object.fid ?? item.afterActual?.mid ?? item.before?.mid)
      if (mid) {
        plan.push({
          ...base,
          // Ordinary follow state can be inverted after a fresh read confirms
          // the account is still exactly in the state our write left behind.
          action: item.action === 'follow' ? 'unfollow' : 'follow',
          object: { mid },
          reversible: true,
          conditional: true,
          compensation: 'inverse-relation',
        })
      } else {
        plan.push({
          ...base,
          action: item.action,
          object: pickObject(object, ['mid', 'fid']),
          code: 'ROLLBACK_UNSUPPORTED',
          reason: 'relation target id was not recorded',
        })
      }
      continue
    }
    if (item.action === 'group-create') {
      const tagId = positiveIdOf(object.tagId ?? object.tagid ?? object.groupId ?? item.afterActual?.tagId ?? item.afterExpected?.tagId)
      const name = object.name ?? item.afterActual?.name ?? item.afterExpected?.name ?? null
      if (tagId) {
        plan.push({
          ...base,
          action: 'group-delete',
          object: { tagId, ...(typeof name === 'string' && name ? { name } : {}) },
          reversible: true,
          conditional: true,
          compensation: 'delete-new-empty-group',
          reason: '仅当新分组仍存在、同名且为空时才会删除；有后续改动则报过期',
        })
      } else {
        plan.push({
          ...base,
          action: 'group-create',
          object: pickObject(object, ['name']),
          code: 'ROLLBACK_UNSUPPORTED',
          reason: 'the created group id is unknown; reconcile the write before any compensation',
        })
      }
      continue
    }
    if (item.action === 'group-rename') {
      const tagId = positiveIdOf(object.tagId ?? object.tagid ?? item.afterActual?.tagId ?? item.before?.tagId)
      const newName = object.newName ?? object.name ?? item.afterActual?.name ?? item.afterExpected?.name
      const oldName = object.previousName ?? item.before?.name ?? item.before?.previousName
      if (tagId && typeof newName === 'string' && newName && typeof oldName === 'string' && oldName) {
        plan.push({
          ...base,
          action: 'group-rename',
          object: { tagId, previousName: newName, newName: oldName },
          reversible: true,
          conditional: true,
          compensation: 'rename-back',
        })
      } else {
        plan.push({
          ...base,
          action: 'group-rename',
          object: pickObject(object, ['tagId', 'name', 'newName', 'previousName']),
          code: 'ROLLBACK_UNSUPPORTED',
          reason: 'the previous or new group name was not recorded',
        })
      }
      continue
    }
    if (item.action === 'group-move') {
      const fid = positiveIdOf(object.fid ?? object.mid ?? item.afterActual?.fid ?? item.before?.fid)
      const fromTagId = positiveIdOf(object.fromTagId ?? item.before?.fromTagId)
      const toTagId = positiveIdOf(object.toTagId ?? item.afterExpected?.toTagId)
      const beforeTags = tagSetOf(object.beforeTagIds, object.beforeTagids, item.before?.tagIds, item.before?.tags, item.before?.memberships)
      const afterTags = tagSetOf(object.afterTagIds, object.afterTagids, item.afterExpected?.tagIds, item.afterExpected?.tags, item.afterExpected?.memberships)
      if (fid && fromTagId && toTagId && beforeTags && afterTags) {
        plan.push({
          ...base,
          action: 'group-move',
          object: {
            fid,
            fromTagId: toTagId,
            toTagId: fromTagId,
            beforeTagIds: afterTags,
            afterTagIds: beforeTags,
          },
          reversible: true,
          conditional: true,
          compensation: 'restore-full-membership-set',
        })
      } else {
        plan.push({
          ...base,
          action: 'group-move',
          object: pickObject(object, ['fid', 'fromTagId', 'toTagId', 'beforeTagIds', 'afterTagIds']),
          code: 'ROLLBACK_UNSUPPORTED',
          reason: 'the full before/after relation-group sets were not recorded',
        })
      }
      continue
    }
    if (item.action === 'group-delete') {
      plan.push({
        ...base,
        action: 'group-delete',
        object: pickObject(object, ['tagId', 'name']),
        code: 'ROLLBACK_UNSUPPORTED',
        reason: '分组删除不可逆：重建会得到新 id，也无法可靠恢复原归属；仅保留名称和成员快照供人工重建',
      })
      continue
    }
    if (item.action === 'toview-add' || item.action === 'toview-remove') {
      const bvid = typeof object.bvid === 'string' && BVID_RE.test(object.bvid) ? object.bvid : null
      const aid = positiveIdOf(object.aid ?? item.afterActual?.aid ?? item.before?.aid)
      if (item.action === 'toview-add' && (bvid || aid)) {
        plan.push({
          ...base,
          action: 'toview-remove',
          object: { ...(bvid ? { bvid } : {}), ...(aid ? { aid } : {}) },
          reversible: true,
          conditional: true,
          compensation: 'remove-added-item',
        })
      } else if (item.action === 'toview-remove' && bvid) {
        plan.push({
          ...base,
          action: 'toview-add',
          object: { bvid, ...(aid ? { aid } : {}) },
          reversible: true,
          conditional: true,
          lossy: true,
          warning: LOSSY_WATCH_LATER_WARNING,
          compensation: 'lossy-readd-membership-only',
          reason: LOSSY_WATCH_LATER_WARNING,
        })
      } else {
        plan.push({
          ...base,
          action: item.action,
          object: pickObject(object, ['bvid', 'aid']),
          code: 'ROLLBACK_UNSUPPORTED',
          reason: item.action === 'toview-remove' ? 're-adding needs the BV id; only an aid was recorded' : 'no watch-later item id was recorded',
        })
      }
      continue
    }
    plan.push({
      ...base,
      action: item.action,
      object: pickObject(object, ['bvid', 'aid', 'folderId', 'folderTitle', 'mediaIds', 'from', 'to', 'mid', 'fid', 'tagId', 'name', 'newName']),
      reversible: false,
      code: 'ROLLBACK_UNSUPPORTED',
    })
  }
  // Undo the most recent step first (seq descending).
  return plan.sort((a, b) => (b.reversalOfSeq ?? 0) - (a.reversalOfSeq ?? 0))
}

function memberKey(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  const text = String(value ?? '').trim()
  return /^\d+$/.test(text) ? String(Number(text)) : text
}

function currentMembershipsOf(current) {
  if (Array.isArray(current)) return current
  if (isPlainObject(current)) {
    if (Array.isArray(current.memberships)) return current.memberships
    if (Array.isArray(current.afterExpected?.memberships)) return current.afterExpected.memberships
  }
  return null
}

/**
 * Check that the freshly read memberships still equal the expected state.
 * A batch item on a multi-step object prefers `batchExpectedMemberships`
 * (the batch's final state for that video); otherwise the item's own
 * `expectedMemberships` / `afterExpected.memberships` is used. Any difference
 * → ROLLBACK_STALE; rollback must never blind-revert.
 *
 * @returns {{ok: true} | {ok: false, code: 'ROLLBACK_STALE', diffs: {missing: string[], extra: string[]}, expected?: string[], actual?: string[]}}
 */
export function checkRollbackPrecondition(item, current) {
  const expectedRaw = Array.isArray(item?.batchExpectedMemberships)
    ? item.batchExpectedMemberships
    : Array.isArray(item?.expectedMemberships)
      ? item.expectedMemberships
      : Array.isArray(item?.afterExpected?.memberships)
        ? item.afterExpected.memberships
        : []
  const expected = expectedRaw.map(memberKey)
  const actualRaw = currentMembershipsOf(current)
  if (!actualRaw) {
    return {
      ok: false,
      code: 'ROLLBACK_STALE',
      diffs: { missing: expected, extra: [] },
      expected: [...new Set(expected)].sort(),
      actual: null,
    }
  }
  const actual = actualRaw.map(memberKey)
  const expectedSet = new Set(expected)
  const actualSet = new Set(actual)
  const missing = [...expectedSet].filter((value) => !actualSet.has(value)).sort()
  const extra = [...actualSet].filter((value) => !expectedSet.has(value)).sort()
  if (missing.length > 0 || extra.length > 0) {
    return {
      ok: false,
      code: 'ROLLBACK_STALE',
      diffs: { missing, extra },
      expected: [...expectedSet].sort(),
      actual: [...actualSet].sort(),
    }
  }
  return { ok: true }
}
