/**
 * Single-process persistent asynchronous batch job queue (v2.1 F1).
 *
 * One JSON file per job under `dir` (`<jobId>.json`), written atomically via a
 * temp file + rename. Runtime-only handles (AbortController, AbortSignal,
 * Promise loops and the shared `modelPolicyLease`) live exclusively in memory
 * Maps and are never serialized: `serializeJob` whitelists plain data fields.
 *
 * Job statuses: `'queued' | 'running' | 'succeeded' | 'cancelled' | 'failed'`
 * (`'failed'` is reserved for job-level fatal errors such as an invalidated
 * model policy lease; ordinary per-item business failures still finish with
 * job `'succeeded'` and are reported through `counts.failed`).
 * Item statuses: `'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled'`.
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

import { hashObject } from './contracts.js'
import { detectTemplateId } from './compose.js'
import {
  defaultWatchRules,
  planWatchFolder,
  summarizeWatchSkips,
} from './watch.js'

export const JOB_QUEUE_SCHEMA_VERSION = 1

const JOB_ID_RE = /^job_[0-9a-f]{16}$/
const JOB_FILE_RE = /^job_[0-9a-f]{16}\.json$/
const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'failed', 'cancelled'])
const JOB_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled'])
const ITEM_STATUSES = new Set(['pending', 'running', 'done', 'failed', 'skipped', 'cancelled'])
const TERMINAL_ITEM_STATUSES = new Set(['done', 'failed', 'skipped', 'cancelled'])
// Fatal for the whole batch: model policy lease route changed under the batch.
const FATAL_ITEM_CODES = new Set([
  'AUTHORIZED_ROUTE_CHANGED',
])
// Batch model-call budget exhaustion is NOT a fatal route/config error: stop
// dispatching new items, leave the executed item's budget error in place, and
// mark not-yet-run items cancelled (resumable by a fresh start_batch) instead
// of sweeping them into failed/JOB_FATAL_ABORTED. One batch budget no longer
// poisons every remaining video in a large batch.
const BUDGET_STOP_ITEM_CODE = 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED'
const BUDGET_PAUSED_ITEM_CODE = 'BATCH_BUDGET_PAUSED'
const DEFAULT_CONCURRENCY = 3
const MAX_ITEM_LIMIT = 1000
const MAX_PROGRESS_JSON_NOTE = 'progress.completed = done + skipped（成功处理数）；progress.finishedItems = total - pending - running（所有已结算条目数，percent 据此四舍五入）。'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function clampInt(value, min, max, fallback) {
  if (!Number.isInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? new Date() : value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value)
  if (typeof value === 'string') {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date()
}

function toMs(value) {
  return toDate(value).getTime()
}

function messageText(value, fallback = '') {
  if (typeof value === 'string') return value.slice(0, 300)
  if (value !== null && value !== undefined) return String(value).slice(0, 300)
  return fallback
}

/** Keep only plain JSON-serializable values (no functions/signals/classes). */
function plainJson(value, depth = 0) {
  if (depth > 8) return null
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((entry) => plainJson(entry, depth + 1))
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      const clean = plainJson(entry, depth + 1)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  return null
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex')
}

function atomicWriteJson(file, data) {
  const text = JSON.stringify(data, null, 2)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomHex(4)}.tmp`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  } catch (cause) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // Best-effort temp cleanup; original write error is reported below.
    }
    throw cause
  }
}

/**
 * Explicit whitelist of persisted job fields. Never stringify a runtime job
 * object directly: controllers, signals and model policy leases are not part
 * of the return value by construction.
 */
function serializeJob(job) {
  return {
    schemaVersion: JOB_QUEUE_SCHEMA_VERSION,
    id: job.id,
    idempotencyKey: job.idempotencyKey,
    status: job.status,
    autoStart: job.autoStart !== false,
    concurrency: job.concurrency,
    options: plainJson(job.options ?? {}) ?? {},
    items: job.items.map((item) => ({
      id: String(item.id),
      bvid: String(item.bvid),
      title: String(item.title ?? item.bvid),
      sourceId: item.sourceId ?? null,
      templateId: typeof item.templateId === 'string' && item.templateId ? item.templateId : null,
      status: item.status,
      attempts: Number.isInteger(item.attempts) ? item.attempts : 0,
      noteId: typeof item.noteId === 'string' && item.noteId ? item.noteId : null,
      code: typeof item.code === 'string' && item.code ? item.code : null,
      message: typeof item.message === 'string' ? item.message.slice(0, 300) : '',
      retryable: item.retryable === true,
      durationMs: Number.isFinite(item.durationMs) ? Math.max(0, item.durationMs) : 0,
      updatedAt: item.updatedAt ?? null,
    })),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    error: isPlainObject(job.error)
      ? { code: String(job.error.code ?? 'JOB_FAILED'), message: messageText(job.error.message) }
      : null,
    revision: Number.isInteger(job.revision) ? job.revision : 0,
  }
}

function computeCounts(job) {
  const counts = {
    total: Array.isArray(job?.items) ? job.items.length : 0,
    pending: 0,
    running: 0,
    done: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
  }
  for (const item of job?.items ?? []) {
    if (Object.prototype.hasOwnProperty.call(counts, item.status)) counts[item.status] += 1
  }
  return counts
}

function extractNoteBvid(note) {
  if (typeof note === 'string') return note.trim()
  if (!isPlainObject(note)) return ''
  if (typeof note.bvid === 'string' && note.bvid.trim()) return note.bvid.trim()
  if (isPlainObject(note.source) && typeof note.source.bvid === 'string') return note.source.bvid.trim()
  return ''
}

function resolveTemplateSafely(input, entry) {
  try {
    const value =
      typeof input.resolveTemplate === 'function'
        ? input.resolveTemplate(entry)
        : detectTemplateId({ title: entry.title || entry.bvid, request: entry.bvid })
    return typeof value === 'string' && value.trim() ? value : null
  } catch {
    return null
  }
}

function watchFolderStateFor(watchState, folder, sourceId) {
  const folders = isPlainObject(watchState?.folders) ? watchState.folders : null
  if (!folders) return null
  const keys = []
  if (typeof folder.id === 'string' && folder.id) keys.push(folder.id)
  if (sourceId) {
    keys.push(sourceId)
    keys.push(`fav_${sourceId}`)
  }
  for (const key of keys) {
    if (isPlainObject(folders[key])) return folders[key]
  }
  return null
}

/**
 * Pure, deterministic batch planner.
 *
 * Reuses `planWatchFolder` per folder (so per-folder dead-letter/backoff,
 * NOTE_EXISTS and opt-out rules match watch). It intentionally applies
 * `limit` itself rather than `planWatchCycle`'s global cap, because
 * `planWatchCycle` clamps `limit` to `WATCH_MAX_PER_RUN` (99) and multiplies
 * it by `rules.maxPerRun` (default 2). Consequently a batch plan is not
 * silently capped at 99 or 2: `limit` is an exact positive-integer item cap
 * (null = uncapped); items cut by the cap are counted in `skips` as `'LIMIT'`
 * and `truncatedByLimit` is true.
 *
 * Count semantics: `totalCandidates = items.length + skippedCount`, i.e. every
 * candidate decision made by this planner lands in either `items` or `skips`.
 * Entries already in `folderState.knownBvids` (or automatic baseline entries
 * when `manual:false`) are pre-existing bookkeeping and are not decisions, so
 * they are excluded from `totalCandidates`. Sum of `skipsByReason` values
 * equals `skippedCount` exactly.
 */
export function computeBatchPlan(input = {}) {
  const source = isPlainObject(input) ? input : {}
  const rules = isPlainObject(source.rules) ? source.rules : defaultWatchRules()
  const forceRetry = source.forceRetry === true
  const manual = source.manual !== false
  const collectedAt = toMs(source.now ?? Date.now())
  const limit = Number.isInteger(source.limit) && source.limit >= 1 ? source.limit : null
  const folders = Array.isArray(source.folders) ? source.folders : []

  const notedBvids = new Set()
  for (const note of Array.isArray(source.notes) ? source.notes : []) {
    const bvid = extractNoteBvid(note)
    if (bvid) notedBvids.add(bvid)
  }

  const excludeSet = source.excludeBvids instanceof Set
    ? source.excludeBvids
    : new Set(Array.isArray(source.excludeBvids) ? source.excludeBvids.filter((b) => typeof b === 'string' && b) : [])
  const skips = []
  const candidates = []

  for (const folder of folders) {
    if (!isPlainObject(folder)) continue
    const sourceId = String(folder.sourceId ?? '')
    const ownState = isPlainObject(folder.folderState) ? folder.folderState : {}
    let folderState = ownState
    if (!Object.prototype.hasOwnProperty.call(ownState, 'failures')) {
      const watchFolderState = watchFolderStateFor(source.watchState, folder, sourceId)
      if (watchFolderState && isPlainObject(watchFolderState.failures)) {
        folderState = { ...ownState, failures: watchFolderState.failures }
      }
    }

    // Count duplicates dropped inside planWatchFolder's uniqueEntries so every
    // explicit duplicate decision is visible in skips/skipsByReason.
    const localSeen = new Set()
    for (const entry of Array.isArray(folder.entries) ? folder.entries : []) {
      const bvid = typeof entry?.bvid === 'string' ? entry.bvid.trim() : ''
      if (!bvid) continue
      if (localSeen.has(bvid)) skips.push({ bvid, reason: 'DUPLICATE_IN_CYCLE' })
      localSeen.add(bvid)
    }

    const folderExtraNoted = new Set()
    if (Array.isArray(folder.notedBvids) || folder.notedBvids instanceof Set) {
      for (const value of Array.from(folder.notedBvids)) {
        if (typeof value === 'string' && value.trim()) folderExtraNoted.add(value.trim())
      }
    }
    const notedSet = folderExtraNoted.size > 0
      ? new Set([...notedBvids, ...folderExtraNoted])
      : notedBvids

    const base = planWatchFolder({
      rules,
      rule: folder.rule ?? (isPlainObject(rules.folders) ? rules.folders[sourceId] ?? null : null),
      sourceId,
      entries: folder.entries,
      folderState,
      notedBvids: notedSet,
      forceRetry,
      manual,
      collectedAt,
    })

    for (const skip of base.skips) skips.push({ bvid: skip.bvid, reason: skip.reason })

    if (!base.selected) {
      for (const entry of base.runnable) skips.push({ bvid: entry.bvid, reason: 'FOLDER_DISABLED' })
      continue
    }
    if (base.baseline) {
      for (const entry of base.runnable) skips.push({ bvid: entry.bvid, reason: 'BASELINE' })
      continue
    }

    for (const entry of base.runnable) {
      if (excludeSet.has(entry.bvid)) {
        skips.push({ bvid: entry.bvid, reason: 'BATCH_IN_FLIGHT' })
        continue
      }
      candidates.push({
        entry,
        sourceId: base.sourceId,
      })
    }
  }

  // Cross-folder dedupe keeps the first runnable occurrence in folder/entry order.
  const seenRunnable = new Set()
  const dedupedCandidates = []
  for (const row of candidates) {
    if (seenRunnable.has(row.entry.bvid)) {
      skips.push({ bvid: row.entry.bvid, reason: 'DUPLICATE_IN_CYCLE' })
      continue
    }
    seenRunnable.add(row.entry.bvid)
    dedupedCandidates.push(row)
  }

  let runnable = dedupedCandidates
  let truncatedByLimit = false
  if (limit !== null && dedupedCandidates.length > limit) {
    runnable = dedupedCandidates.slice(0, limit)
    for (const row of dedupedCandidates.slice(limit)) {
      skips.push({ bvid: row.entry.bvid, reason: 'LIMIT' })
    }
    truncatedByLimit = true
  }

  const items = runnable.map(({ entry, sourceId }) => {
    const cleanTitle = typeof entry.title === 'string' && entry.title ? entry.title : entry.bvid
    return {
      bvid: entry.bvid,
      title: cleanTitle,
      sourceId,
      templateId: resolveTemplateSafely(source, { ...entry, bvid: entry.bvid, title: entry.title || entry.bvid }),
    }
  })

  const summary = summarizeWatchSkips(skips)
  const skippedCount = skips.length
  const deadLetters = skips
    .filter((row) => row.reason === 'DEAD_LETTER')
    .map((row) => ({ bvid: row.bvid, reason: row.reason }))
  const planHash = hashObject(items.map((item) => [item.bvid, item.sourceId, item.templateId]))

  return {
    ok: true,
    items,
    plannedCount: items.length,
    totalCandidates: items.length + skippedCount,
    skippedCount,
    skipsByReason: summary.byReason,
    deadLetters,
    planHash,
    limit,
    truncatedByLimit,
  }
}

/**
 * Create the persistent job queue.
 *
 * `options`:
 * - `dir` (required absolute directory path)
 * - `runner` (required async `(item, { signal, jobId, modelPolicyLease, attempt }) => result`)
 * - `defaultConcurrency` (1–4, default 3)
 * - `leaseFactory` (optional `() => modelPolicyLease`, called once per job run
 *   and shared across that job's items via `runtimeLeases`, never persisted)
 * - `maxItemAttempts` (1–3, default 1; retries only `retryable:true` failures)
 * - `now` (optional clock returning Date or ms; used for persisted timestamps)
 * - `logger` (optional `{ warn }` for observable background persistence warnings)
 */
export function createJobQueue(options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const dir = opts.dir
  if (typeof dir !== 'string' || !dir.trim() || !path.isAbsolute(dir)) {
    throw new TypeError('createJobQueue requires an absolute non-empty options.dir path')
  }
  if (typeof opts.runner !== 'function') {
    throw new TypeError('createJobQueue requires a runner function')
  }

  const runner = opts.runner
  const defaultConcurrency = clampInt(opts.defaultConcurrency, 1, 4, DEFAULT_CONCURRENCY)
  const leaseFactory = typeof opts.leaseFactory === 'function' ? opts.leaseFactory : null
  const maxItemAttempts = clampInt(opts.maxItemAttempts, 1, 3, 1)
  const nowOption = opts.now
  const clock =
    typeof nowOption === 'function'
      ? nowOption
      : nowOption !== undefined
        ? () => nowOption
        : () => new Date()
  const logger = isPlainObject(opts.logger) ? opts.logger : null

  const jobs = new Map()
  const activeLoops = new Set()
  const loopPromises = new Map()
  const controllers = new Map()
  const runtimeLeases = new Map()
  const waiters = new Map() // jobId -> Set<callback>
  const persistWarnings = []

  let initialized = false
  let initSummary = null
  let disposed = false

  const nowDate = () => toDate(clock())
  const nowIso = () => nowDate().toISOString()

  function warn(entry) {
    persistWarnings.push(entry)
    try {
      logger?.warn?.(`job-queue: ${entry.code} ${entry.message ?? ''}`)
    } catch {
      // Logger failure must not interrupt queue execution.
    }
  }

  function fileFor(jobId) {
    return path.join(dir, `${jobId}.json`)
  }

  function persistNow(job) {
    if (disposed) return { ok: true, skipped: true }
    try {
      atomicWriteJson(fileFor(job.id), serializeJob(job))
      return { ok: true }
    } catch (cause) {
      const entry = {
        jobId: job.id,
        code: 'JOB_PERSIST_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
        at: nowIso(),
      }
      warn(entry)
      return { ok: false, code: entry.code, message: entry.message }
    }
  }

  function touch(job) {
    job.updatedAt = nowIso()
    job.revision = (Number.isInteger(job.revision) ? job.revision : 0) + 1
  }

  function notifyJob(jobId) {
    const set = waiters.get(jobId)
    if (!set || set.size === 0) return
    for (const callback of [...set]) {
      try {
        callback()
      } catch {
        // Each waiter callback only resolves its own promise.
      }
    }
  }

  function notifyAll() {
    for (const jobId of [...waiters.keys()]) notifyJob(jobId)
  }

  function commitChange(job) {
    touch(job)
    persistNow(job)
    notifyJob(job.id)
  }

  function waitForChange(jobId, ms, signal) {
    return new Promise((resolve) => {
      let settled = false
      let timer = null
      const cleanup = () => {
        if (timer !== null) clearTimeout(timer)
        const set = waiters.get(jobId)
        if (set) {
          set.delete(onNotify)
          if (set.size === 0) waiters.delete(jobId)
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      }
      const finish = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const onNotify = () => finish()
      const onAbort = () => finish()

      if (disposed || (signal && signal.aborted)) {
        resolve()
        return
      }
      let set = waiters.get(jobId)
      if (!set) {
        set = new Set()
        waiters.set(jobId, set)
      }
      set.add(onNotify)
      // Keep the timer referenced while an active waiter awaits it: with an
      // unref'd timer and no other handles, Node's event loop drains mid-wait
      // and the promise never resolves. `finish` always clearTimeout()s before
      // resolving, so a settled waiter never keeps the process alive.
      timer = setTimeout(finish, Math.max(0, ms))
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  function isTerminalJob(status) {
    return TERMINAL_JOB_STATUSES.has(status)
  }

  function isJobSettled(job) {
    if (!isTerminalJob(job.status)) return false
    return !job.items.some((item) => item.status === 'pending' || item.status === 'running')
  }

  // Job-level lifecycle observer hooks (never persisted). `onJobActive` fires
  // synchronously at coordinator start (covering fresh AND crash-resumed jobs
  // BEFORE any worker starts); `onJobSettled` fires once per job only when all
  // items are terminal AND no runner is still in flight.
  const settledNotified = new Set()

  function notifyJobActive(job) {
    if (typeof opts.onJobActive !== 'function') return
    const bvids = [...new Set(job.items
      .filter((item) => item.status === 'pending' || item.status === 'running')
      .map((item) => item.bvid))]
    try {
      opts.onJobActive(job.id, bvids)
    } catch (cause) {
      warn({ jobId: job.id, code: 'JOB_ACTIVE_HOOK_FAILED', message: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  function maybeNotifyJobSettled(job) {
    if (!isJobSettled(job) || settledNotified.has(job.id)) return
    settledNotified.add(job.id)
    if (typeof opts.onJobSettled !== 'function') return
    try {
      opts.onJobSettled(job.id, { status: job.status, bvids: job.items.map((item) => item.bvid) })
    } catch (cause) {
      warn({ jobId: job.id, code: 'JOB_SETTLED_HOOK_FAILED', message: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  function normalizeLoadedJob(raw) {
    const items = raw.items.map((item, index) => ({
      id: typeof item?.id === 'string' && item.id ? item.id : `it_${index + 1}`,
      bvid: String(item?.bvid ?? ''),
      title: typeof item?.title === 'string' ? item.title : String(item?.bvid ?? ''),
      sourceId: item?.sourceId ?? null,
      templateId: typeof item?.templateId === 'string' && item.templateId ? item.templateId : null,
      status: ITEM_STATUSES.has(item?.status) ? item.status : 'pending',
      attempts: Number.isInteger(item?.attempts) && item.attempts >= 0 ? item.attempts : 0,
      noteId: typeof item?.noteId === 'string' && item.noteId ? item.noteId : null,
      code: typeof item?.code === 'string' && item.code ? item.code : null,
      message: typeof item?.message === 'string' ? item.message.slice(0, 300) : '',
      retryable: item?.retryable === true,
      durationMs: Number.isFinite(item?.durationMs) ? Math.max(0, item.durationMs) : 0,
      updatedAt: item?.updatedAt ?? raw.updatedAt ?? null,
    }))
    return {
      schemaVersion: JOB_QUEUE_SCHEMA_VERSION,
      id: raw.id,
      idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : '',
      status: raw.status,
      autoStart: raw.autoStart !== false,
      concurrency: clampInt(raw.concurrency, 1, 4, defaultConcurrency),
      options: isPlainObject(raw.options) ? plainJson(raw.options) : {},
      items,
      createdAt: raw.createdAt ?? nowIso(),
      updatedAt: raw.updatedAt ?? raw.createdAt ?? nowIso(),
      startedAt: raw.startedAt ?? null,
      finishedAt: raw.finishedAt ?? null,
      error: isPlainObject(raw.error)
        ? { code: String(raw.error.code ?? 'JOB_FAILED'), message: messageText(raw.error.message) }
        : null,
      revision: Number.isInteger(raw.revision) ? raw.revision : 0,
    }
  }

  function ensureInit() {
    if (initialized) return
    initialized = true
    const warnings = []
    const resumeIds = []
    let loaded = 0

    let names = []
    try {
      if (fs.existsSync(dir)) names = fs.readdirSync(dir)
    } catch (cause) {
      warnings.push({
        file: dir,
        code: 'JOB_DIR_READ_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }

    for (const file of names.filter((name) => JOB_FILE_RE.test(name)).sort()) {
      const fullPath = path.join(dir, file)
      let parsed = null
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'))
      } catch (cause) {
        warnings.push({
          file,
          code: 'JOB_FILE_CORRUPT',
          message: cause instanceof Error ? cause.message : String(cause),
        })
        continue
      }
      if (
        !isPlainObject(parsed) ||
        typeof parsed.id !== 'string' ||
        !JOB_ID_RE.test(parsed.id) ||
        !Array.isArray(parsed.items) ||
        !JOB_STATUSES.has(parsed.status) ||
        (parsed.schemaVersion !== undefined && parsed.schemaVersion !== JOB_QUEUE_SCHEMA_VERSION)
      ) {
        warnings.push({
          file,
          code: 'JOB_FILE_CORRUPT',
          message: 'job 文件结构或 schemaVersion 不合法，已跳过',
        })
        continue
      }
      const job = normalizeLoadedJob(parsed)
      // Zombie terminal files (e.g. crashed/disposed mid-abort after cancelJob
      // persisted status:'cancelled' with running:1) must never stay unsettled:
      // normalize residual pending/running items to cancelled and persist once.
      if (isTerminalJob(job.status) && job.items.some((item) => item.status === 'pending' || item.status === 'running')) {
        for (const item of job.items) {
          if (item.status === 'pending' || item.status === 'running') {
            item.status = 'cancelled'
            item.retryable = false
            item.updatedAt = nowIso()
          }
        }
        touch(job)
        persistNow(job)
      }
      if (job.status === 'running') {
        for (const item of job.items) {
          if (item.status === 'running') {
            item.status = 'pending'
            item.updatedAt = nowIso()
          }
        }
        job.status = 'queued'
        job.finishedAt = null
        touch(job)
        persistNow(job)
        if (job.autoStart !== false) resumeIds.push(job.id)
      } else if (job.status === 'queued') {
        if (job.autoStart !== false) resumeIds.push(job.id)
      }
      jobs.set(job.id, job)
      loaded += 1
    }

    initSummary = {
      ok: true,
      loaded,
      resumed: resumeIds.length,
      warnings,
    }

    for (const jobId of resumeIds) ensureLoop(jobId)
  }

  async function runCoordinator(jobId) {
    const job = jobs.get(jobId)
    if (!job || disposed || isTerminalJob(job.status)) return
    // Synchronous reservation BEFORE first await/worker dispatch so fast-settling
    // items never settle before their reservation exists, and crash-resumed jobs
    // reserve all pending/running BVIDs before touching them.
    notifyJobActive(job)

    let controller = controllers.get(jobId)
    if (!controller || (controller.signal.aborted && job.status !== 'cancelled')) {
      controller = new AbortController()
      controllers.set(jobId, controller)
    }
    const signal = controller.signal

    if (leaseFactory && !runtimeLeases.has(jobId)) {
      try {
        runtimeLeases.set(jobId, leaseFactory() ?? null)
      } catch (cause) {
        warn({
          jobId,
          code: 'JOB_LEASE_FACTORY_FAILED',
          message: cause instanceof Error ? cause.message : String(cause),
          at: nowIso(),
        })
        runtimeLeases.set(jobId, null)
      }
    }
    const modelPolicyLease = runtimeLeases.get(jobId) ?? null

    if (job.status !== 'cancelled') {
      job.status = 'running'
      if (!job.startedAt) job.startedAt = nowIso()
      commitChange(job)
    }

    let fatalError = null
    let budgetStop = null

    async function runOneItem(item) {
      while (!disposed) {
        if (job.status === 'cancelled' || signal.aborted) {
          if (item.status === 'running' || item.status === 'pending') {
            item.status = 'cancelled'
            item.retryable = false
            item.updatedAt = nowIso()
            commitChange(job)
          }
          return
        }
        if (fatalError || budgetStop) return

        item.status = 'running'
        item.attempts += 1
        item.updatedAt = nowIso()
        commitChange(job)

        const startedMs = Date.now()
        let result = null
        let thrown = null
        try {
          const runnerItem = {
            id: item.id,
            bvid: item.bvid,
            title: item.title,
            sourceId: item.sourceId,
            templateId: item.templateId,
          }
          result = await runner(runnerItem, {
            signal,
            jobId: job.id,
            modelPolicyLease,
            attempt: item.attempts,
            options: job.options ?? {},
          })
        } catch (cause) {
          thrown = cause
        }

        item.durationMs = Math.max(0, Date.now() - startedMs)

        // Cancellation always wins over late runner results.
        if (job.status === 'cancelled' || signal.aborted) {
          item.status = 'cancelled'
          item.retryable = false
          item.updatedAt = nowIso()
          commitChange(job)
          return
        }

        if (thrown) {
          item.status = 'failed'
          item.code = typeof thrown?.code === 'string' && thrown.code ? thrown.code : 'JOB_ITEM_THROW'
          item.message = messageText(thrown?.message ?? thrown)
          item.retryable = false
          item.noteId = null
        } else if (isPlainObject(result) && result.ok === true) {
          item.status = result.skipped === true ? 'skipped' : 'done'
          item.noteId = typeof result.noteId === 'string' && result.noteId ? result.noteId : null
          item.code = null
          item.message = messageText(result.message)
          item.retryable = false
        } else {
          item.status = 'failed'
          item.code =
            isPlainObject(result) && typeof result.code === 'string' && result.code
              ? result.code
              : isPlainObject(result)
                ? 'JOB_ITEM_FAILED'
                : 'JOB_ITEM_INVALID_RESULT'
          item.message =
            isPlainObject(result) && result.message !== undefined
              ? messageText(result.message)
              : isPlainObject(result)
                ? ''
                : 'runner 未返回有效的结果对象'
          item.retryable = isPlainObject(result) ? result.retryable === true : false
          item.noteId = null
        }

        if (item.status === 'failed' && FATAL_ITEM_CODES.has(item.code)) {
          fatalError = { code: item.code, message: item.message || item.code }
          item.updatedAt = nowIso()
          commitChange(job)
          return
        }
        if (item.status === 'failed' && item.code === BUDGET_STOP_ITEM_CODE) {
          // Shared job-level budget is exhausted: stop dispatching immediately;
          // pending items stay resumable (see final settlement below).
          budgetStop = { code: item.code, message: item.message || item.code }
          item.updatedAt = nowIso()
          commitChange(job)
          return
        }

        if (item.status === 'failed' && item.retryable && item.attempts < maxItemAttempts) {
          // Soft failure with attempts left: immediately retry in this worker.
          item.updatedAt = nowIso()
          commitChange(job)
          continue
        }

        item.updatedAt = nowIso()
        commitChange(job)
        return
      }
    }

    async function worker() {
      while (!disposed && !fatalError && !budgetStop && job.status !== 'cancelled' && !signal.aborted) {
        const next = job.items.find((item) => item.status === 'pending')
        if (!next) return
        // Synchronous claim: no other worker in this process can grab the same item.
        next.status = 'running'
        await runOneItem(next)
      }
    }

    try {
      const workers = []
      const concurrency = clampInt(job.concurrency, 1, 4, defaultConcurrency)
      for (let index = 0; index < concurrency; index += 1) workers.push(worker())
      await Promise.all(workers)
    } catch (cause) {
      if (!fatalError) {
        fatalError = {
          code: 'JOB_COORDINATOR_FAILED',
          message: cause instanceof Error ? cause.message : String(cause),
        }
      }
    }

    if (disposed) return

    if (job.status === 'cancelled') {
      for (const item of job.items) {
        if (item.status === 'pending' || item.status === 'running') {
          item.status = 'cancelled'
          item.updatedAt = nowIso()
        }
      }
      if (!job.finishedAt) job.finishedAt = nowIso()
      commitChange(job)
    } else if (fatalError) {
      for (const item of job.items) {
        if (item.status === 'pending' || item.status === 'running') {
          item.status = 'failed'
          item.code = 'JOB_FATAL_ABORTED'
          item.message = messageText(`批次因致命错误终止：${fatalError.code}`)
          item.retryable = false
          item.updatedAt = nowIso()
        }
      }
      job.status = 'failed'
      job.error = { code: fatalError.code, message: messageText(fatalError.message) }
      job.finishedAt = nowIso()
      commitChange(job)
    } else if (budgetStop) {
      for (const item of job.items) {
        if (item.status === 'pending' || item.status === 'running') {
          item.status = 'cancelled'
          item.code = BUDGET_PAUSED_ITEM_CODE
          item.message = messageText('本批模型调用预算已耗尽，该条尚未执行；可重新 start_batch（或 plan_batch 后 start_batch）继续剩余条目。')
          item.retryable = false
          item.updatedAt = nowIso()
        }
      }
      job.status = 'failed'
      job.error = { code: budgetStop.code, message: messageText(budgetStop.message) }
      job.finishedAt = nowIso()
      commitChange(job)
    } else {
      for (const item of job.items) {
        if (item.status === 'pending' || item.status === 'running') {
          item.status = 'cancelled'
          item.updatedAt = nowIso()
        }
      }
      job.status = 'succeeded'
      job.finishedAt = nowIso()
      commitChange(job)
    }

    // All items settled synchronously above (pending/running bulk-resolved on
    // cancel/fatal paths) — release any job-level reservation stragglers now.
    maybeNotifyJobSettled(job)
    controllers.delete(jobId)
    runtimeLeases.delete(jobId)
  }

  function ensureLoop(jobId) {
    if (disposed) return Promise.resolve()
    const job = jobs.get(jobId)
    if (!job || isTerminalJob(job.status)) return Promise.resolve()
    if (activeLoops.has(jobId)) return loopPromises.get(jobId) ?? Promise.resolve()

    activeLoops.add(jobId)
    let promise = null
    promise = (async () => {
      try {
        await runCoordinator(jobId)
      } catch (cause) {
        warn({
          jobId,
          code: 'JOB_LOOP_UNCAUGHT',
          message: cause instanceof Error ? cause.message : String(cause),
          at: nowIso(),
        })
      } finally {
        // Safety net: if coordinator ever exited abnormally with a settled job,
        // never leave job-level reservations or leaked handles behind.
        const finishedJob = jobs.get(jobId)
        if (finishedJob && !disposed) maybeNotifyJobSettled(finishedJob)
        activeLoops.delete(jobId)
        if (loopPromises.get(jobId) === promise) loopPromises.delete(jobId)
      }
    })()
    loopPromises.set(jobId, promise)
    return promise
  }

  function buildProgress(job) {
    const counts = computeCounts(job)
    const finishedItems = counts.total - counts.pending - counts.running
    const completed = counts.done + counts.skipped
    const percent = counts.total > 0 ? Math.round((finishedItems / counts.total) * 100) : 100
    const activeBvids = job.items
      .filter((item) => item.status === 'running')
      .slice(0, 10)
      .map((item) => item.bvid)
    const doneItems = job.items.filter((item) => item.status === 'done')
    const failedItems = job.items.filter((item) => item.status === 'failed')
    const recentDone = doneItems.slice(-5).map((item) => ({ bvid: item.bvid, noteId: item.noteId }))
    const recentFailed = failedItems.slice(-5).map((item) => ({
      bvid: item.bvid,
      code: item.code,
      retryable: item.retryable === true,
    }))
    const failedByCode = {}
    for (const item of failedItems) {
      const code = item.code || 'JOB_ITEM_FAILED'
      failedByCode[code] = (failedByCode[code] ?? 0) + 1
    }
    return {
      ok: true,
      jobId: job.id,
      status: job.status,
      counts,
      progress: { completed, total: counts.total, percent, finishedItems },
      activeBvids,
      recentDone,
      recentFailed,
      failedByCode,
      idempotencyKey: job.idempotencyKey,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt ?? null,
      finishedAt: job.finishedAt ?? null,
      error: job.error ? { code: job.error.code, message: job.error.message } : null,
    }
  }

  function generateJobId() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = `job_${randomHex(8)}`
      if (jobs.has(candidate)) continue
      if (fs.existsSync(fileFor(candidate))) continue
      return candidate
    }
    throw new Error('无法生成唯一的 jobId')
  }

  async function startBatch({
    items,
    idempotencyKey = '',
    concurrency = null,
    options: batchOptions = {},
    forceNew = false,
    autoStart = true,
  } = {}) {
    ensureInit()
    if (disposed) return { ok: false, code: 'JOB_QUEUE_DISPOSED', message: '作业队列已销毁' }

    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > MAX_ITEM_LIMIT ||
      items.some((item) => !isPlainObject(item) || typeof item.bvid !== 'string' || !item.bvid.trim())
    ) {
      return {
        ok: false,
        code: 'INVALID_BATCH_ITEMS',
        message: `items 必须是非空数组（最多 ${MAX_ITEM_LIMIT} 项），且每项含非空字符串 bvid`,
      }
    }

    // Dedupe by trimmed bvid inside the queue as well (keep first occurrence),
    // so direct callers cannot schedule the same BVID twice in one batch.
    const dedupedItems = []
    const inputSeen = new Set()
    for (const item of items) {
      const bvid = item.bvid.trim()
      if (inputSeen.has(bvid)) continue
      inputSeen.add(bvid)
      dedupedItems.push({ ...item, bvid })
    }

    const safeOptions = isPlainObject(batchOptions) ? plainJson(batchOptions) : {}
    const explicitKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : ''
    const effectiveKey = explicitKey || hashObject({
      bvids: dedupedItems.map((item) => item.bvid).sort(),
      planHash: typeof safeOptions?.planHash === 'string' ? safeOptions.planHash : '',
    })

    if (forceNew !== true) {
      const candidates = [...jobs.values()].filter((job) => job.idempotencyKey === effectiveKey)
      const nonTerminal = candidates.find((job) => !isTerminalJob(job.status)) ?? null
      // Auto-derived key deduplicates ONLY in-flight jobs (so re-starting a
      // cancelled/succeeded batch does not silently return a dead old job).
      // Explicit caller idempotencyKey keeps strict idempotency across terminal
      // states with an explicit forceNew hint.
      const existing = explicitKey
        ? (nonTerminal ?? candidates.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0] ?? null)
        : nonTerminal
      if (existing) {
        if (!isTerminalJob(existing.status)) ensureLoop(existing.id)
        const terminalNote = isTerminalJob(existing.status)
          ? `该作业当前已是终态（${existing.status}）；如需用同一显式幂等键重跑，请传 forceNew:true。`
          : ''
        return {
          ok: true,
          jobId: existing.id,
          status: existing.status,
          total: existing.items.length,
          deduplicated: true,
          hint: '命中相同幂等键的已有作业，未重复派发；如需强制另起新作业传 forceNew:true。' + terminalNote,
        }
      }
    }

    const stamp = nowIso()
    const normalizedItems = dedupedItems.map((item, index) => ({
      id: `it_${index + 1}`,
      bvid: item.bvid.trim(),
      title: String(item.title ?? item.bvid).slice(0, 200),
      sourceId: item.sourceId !== undefined && item.sourceId !== null ? String(item.sourceId) : null,
      templateId: typeof item.templateId === 'string' && item.templateId ? item.templateId : null,
      status: 'pending',
      attempts: 0,
      noteId: null,
      code: null,
      message: '',
      retryable: false,
      durationMs: 0,
      updatedAt: stamp,
    }))

    const job = {
      schemaVersion: JOB_QUEUE_SCHEMA_VERSION,
      id: generateJobId(),
      idempotencyKey: effectiveKey,
      status: 'queued',
      autoStart: autoStart !== false,
      concurrency: clampInt(concurrency, 1, 4, defaultConcurrency),
      options: safeOptions ?? {},
      items: normalizedItems,
      createdAt: stamp,
      updatedAt: stamp,
      startedAt: null,
      finishedAt: null,
      error: null,
      revision: 0,
    }

    const persisted = persistNow(job)
    if (!persisted.ok) {
      return {
        ok: false,
        code: persisted.code || 'JOB_PERSIST_FAILED',
        message: persisted.message || '作业持久化失败，未启动',
      }
    }
    jobs.set(job.id, job)

    if (autoStart !== false) ensureLoop(job.id)

    return {
      ok: true,
      jobId: job.id,
      status: job.status,
      total: job.items.length,
      deduplicated: false,
      hint:
        autoStart !== false
          ? `作业已持久化并转入后台推进；用 getProgress 查看轻量进度、getResult 分页读取条目结果。${MAX_PROGRESS_JSON_NOTE}`
          : `作业已持久化（autoStart:false，未自动启动）；调用 pumpJob 启动并推进。${MAX_PROGRESS_JSON_NOTE}`,
    }
  }

  async function getProgress(jobOrOptions, maybeWaitMs) {
    ensureInit()
    const callOptions =
      typeof jobOrOptions === 'string'
        ? { jobId: jobOrOptions, waitMs: maybeWaitMs }
        : isPlainObject(jobOrOptions)
          ? jobOrOptions
          : {}
    const jobId = typeof callOptions.jobId === 'string' ? callOptions.jobId : ''
    const job = jobs.get(jobId)
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', message: `找不到作业：${jobId || '(empty)'}` }
    }

    const numericWait = Number(callOptions.waitMs ?? 0)
    const waitMs = Number.isFinite(numericWait)
      ? Math.min(30000, Math.max(0, numericWait))
      : 0
    const startRevision = job.revision
    let waitTimedOut = false

    if (waitMs > 0 && !isJobSettled(job) && !disposed) {
      await waitForChange(jobId, waitMs, callOptions.signal)
      if (job.revision === startRevision && !isJobSettled(job) && !disposed) {
        // Distinguish timer expiry from signal abort by checking remaining wait.
        // Timer resolution alone means timed out unless signal aborted.
        if (!callOptions.signal?.aborted) waitTimedOut = true
      }
    }

    const summary = buildProgress(job)
    summary.waitChanged = job.revision !== startRevision
    summary.waitTimedOut = waitTimedOut
    return summary
  }

  async function getResult({ jobId, status = null, limit = 50, cursor = 0 } = {}) {
    ensureInit()
    const job = jobs.get(typeof jobId === 'string' ? jobId : '')
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', message: `找不到作业：${String(jobId ?? '')}` }
    }
    const filterStatus = status === undefined ? null : status
    if (filterStatus !== null && !ITEM_STATUSES.has(filterStatus)) {
      return { ok: false, code: 'INVALID_ITEM_STATUS', message: `不支持的条目状态：${String(filterStatus)}` }
    }

    let effectiveLimit = 50
    if (Number.isInteger(limit)) effectiveLimit = Math.min(200, Math.max(1, limit))
    let offset = 0
    if (Number.isInteger(cursor) && cursor >= 0) {
      offset = cursor
    } else if (typeof cursor === 'string' && /^\d+$/.test(cursor)) {
      const parsed = Number(cursor)
      if (Number.isSafeInteger(parsed)) offset = parsed
      else return { ok: false, code: 'INVALID_CURSOR', message: `非法游标：${cursor}` }
    } else {
      return { ok: false, code: 'INVALID_CURSOR', message: `游标必须是非负整数或数字字符串：${String(cursor)}` }
    }

    const filtered = filterStatus === null ? job.items : job.items.filter((item) => item.status === filterStatus)
    const end = Math.min(filtered.length, offset + effectiveLimit)
    const slice = offset >= filtered.length ? [] : filtered.slice(offset, end)
    const hasMore = end < filtered.length

    return {
      ok: true,
      jobId: job.id,
      jobStatus: job.status,
      filterStatus,
      items: slice.map((item) => ({
        bvid: item.bvid,
        title: item.title,
        status: item.status,
        noteId: item.noteId,
        code: item.code,
        message: item.message,
        retryable: item.retryable,
        attempts: item.attempts,
        durationMs: item.durationMs,
      })),
      total: filtered.length,
      limit: effectiveLimit,
      cursor: String(offset),
      nextCursor: hasMore ? String(end) : null,
      hasMore,
    }
  }

  async function cancelJob(jobOrId) {
    ensureInit()
    const jobId = typeof jobOrId === 'string' ? jobOrId : isPlainObject(jobOrId) ? jobOrId.jobId : ''
    const job = jobs.get(typeof jobId === 'string' ? jobId : '')
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', message: `找不到作业：${String(jobId ?? '')}` }
    }
    if (isTerminalJob(job.status)) {
      // Defensive cleanup for any residual pending/running items on a terminal job.
      let changed = false
      for (const item of job.items) {
        if (item.status === 'pending' || item.status === 'running') {
          item.status = 'cancelled'
          item.retryable = false
          item.updatedAt = nowIso()
          changed = true
        }
      }
      if (changed) commitChange(job)
      maybeNotifyJobSettled(job)
      return { ok: true, jobId: job.id, status: job.status, alreadyFinished: true, counts: computeCounts(job) }
    }

    job.status = 'cancelled'
    job.finishedAt = nowIso()
    for (const item of job.items) {
      if (item.status === 'pending') {
        item.status = 'cancelled'
        item.retryable = false
        item.updatedAt = nowIso()
      }
    }
    touch(job)
    persistNow(job)

    let controller = controllers.get(job.id)
    if (!controller) {
      controller = new AbortController()
      controllers.set(job.id, controller)
    }
    controller.abort()
    notifyJob(job.id)
    // Fires immediately if nothing is in flight (e.g. autoStart:false or all
    // items already terminal); otherwise runCoordinator fires it once the last
    // in-flight runner has actually settled.
    maybeNotifyJobSettled(job)

    return { ok: true, jobId: job.id, status: job.status, counts: computeCounts(job) }
  }

  async function pumpJob({ jobId, maxDurationMs = 30000 } = {}) {
    ensureInit()
    const job = jobs.get(typeof jobId === 'string' ? jobId : '')
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', message: `找不到作业：${String(jobId ?? '')}` }
    }
    const numericDuration = Number(maxDurationMs)
    const budget = Number.isFinite(numericDuration)
      ? Math.min(120000, Math.max(0, numericDuration))
      : 30000

    if (!disposed) {
      // An explicit pumpJob starts a previously autoStart:false job; once
      // started it becomes a normal job and auto-resumes after a crash.
      if (job.autoStart === false) job.autoStart = true
      ensureLoop(job.id)
    }

    const deadline = Date.now() + budget
    while (!disposed && !isJobSettled(job)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await waitForChange(job.id, remaining, null)
    }

    const summary = buildProgress(job)
    summary.waitChanged = false
    summary.waitTimedOut = false
    return summary
  }

  function listJobs({ limit = 10 } = {}) {
    ensureInit()
    const effectiveLimit = Number.isInteger(limit) ? Math.min(100, Math.max(1, limit)) : 10
    const rows = [...jobs.values()]
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.id.localeCompare(b.id))
      .slice(0, effectiveLimit)
      .map((job) => ({
        jobId: job.id,
        status: job.status,
        counts: computeCounts(job),
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      }))
    return { ok: true, jobs: rows }
  }

  async function dispose({ cancel = false } = {}) {
    if (disposed) return { ok: true, alreadyDisposed: true }

    // Flush a recoverable snapshot BEFORE setting `disposed = true` so workers
    // settling later cannot write stale state over an instance that resumes us.
    // cancel:false leaves jobs non-terminal on disk ('queued', running -> pending)
    // and never marks them cancelled. Terminal jobs are never touched.
    for (const job of jobs.values()) {
      if (isTerminalJob(job.status)) continue
      if (cancel === true) {
        job.status = 'cancelled'
        job.finishedAt = nowIso()
        // Since the instance is being disposed right now (disposed=true set
        // before any worker continuation can persist), running items will never
        // resume under this job's in-flight worker — persist them cancelled too.
        for (const item of job.items) {
          if (item.status === 'pending' || item.status === 'running') {
            item.status = 'cancelled'
            item.retryable = false
            item.updatedAt = nowIso()
          }
        }
      } else {
        job.status = 'queued'
        for (const item of job.items) {
          if (item.status === 'running') item.status = 'pending'
        }
      }
      touch(job)
      persistNow(job)
    }

    disposed = true
    for (const controller of controllers.values()) {
      try {
        controller.abort()
      } catch {
        // Ignore abort errors from already-aborted signals.
      }
    }
    controllers.clear()
    runtimeLeases.clear()
    notifyAll()

    return { ok: true, cancel: cancel === true }
  }

  return {
    init: async () => {
      ensureInit()
      return structuredClone(initSummary)
    },
    startBatch,
    getProgress,
    getResult,
    cancelJob,
    pumpJob,
    listJobs,
    dispose,
    getWarnings: () => persistWarnings.map((entry) => ({ ...entry })),
  }
}
