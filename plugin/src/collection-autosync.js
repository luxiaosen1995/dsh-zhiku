/**
 * Collections auto-sync scheduler.
 *
 * This module owns only timing and durable scheduling state. It never reads a
 * cookie, talks to Bilibili, or writes host configuration. The account layer
 * injects a single-flight sync runner; manual sync calls that runner directly
 * and deliberately never pass through this scheduler, so they cannot reset its
 * due time, failure counters or backoff.
 *
 * Scheduling contract:
 *   - autoSyncMinutes: 30 by default, 0 disables, otherwise an integer 1..4320;
 *   - the first enabled start and every interval change schedule now + interval;
 *   - a regular due tick advances on the original grid, independent of when the
 *     sync finishes; missed ticks while a sync is long are coalesced, not replayed;
 *   - an automatic 412/429 failure backs off exponentially from
 *     max(interval, 10 minutes), capped at 6 hours;
 *   - an automatic authentication failure pauses until resumeAfterLogin(mid),
 *     which schedules now + interval again;
 *   - state is isolated by account mid and persisted atomically.
 */

import fs from 'node:fs'

import { safeJsonRead, safeJsonWrite } from './contracts.js'
import { codesOf, isAuthStop, isRateLimit } from './error-codes.js'

export const COLLECTION_AUTOSYNC_STATE_FILE = 'collection-autosync.json'
export const AUTO_SYNC_DEFAULT_MINUTES = 30
export const AUTO_SYNC_MIN_MINUTES = 1
export const AUTO_SYNC_MAX_MINUTES = 4320
export const AUTO_SYNC_RATE_LIMIT_BASE_MS = 10 * 60 * 1000
export const AUTO_SYNC_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000

const MAX_TIMER_DELAY_MS = 2_147_483_647
const MINUTE_MS = 60 * 1000
const SCHEMA_VERSION = 1
const AUTH_REQUIRED = 'AUTH_REQUIRED'
const RATE_LIMITED = 'RATE_LIMITED'

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** Parse an integer-minute value. Returns null for anything outside 0..4320. */
export function parseAutoSyncMinutes(value) {
  let number = null
  if (typeof value === 'number') number = value
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) number = Number(value.trim())
  if (number === null || !Number.isInteger(number)) return null
  if (number < 0 || number > AUTO_SYNC_MAX_MINUTES) return null
  return number
}

/** True only for 0 or an integer number of minutes in 1..4320. */
export function isValidAutoSyncMinutes(value) {
  return parseAutoSyncMinutes(value) !== null
}

/** Normalize a value, falling back to 30 minutes when it is not valid. */
export function normalizeAutoSyncMinutes(value, fallback = AUTO_SYNC_DEFAULT_MINUTES) {
  const parsed = parseAutoSyncMinutes(value)
  if (parsed !== null) return parsed
  const safeFallback = parseAutoSyncMinutes(fallback)
  return safeFallback === null ? AUTO_SYNC_DEFAULT_MINUTES : safeFallback
}

function legacyAgeMinutes(raw) {
  const number = toFiniteNumber(raw)
  if (number === null) return AUTO_SYNC_DEFAULT_MINUTES
  return Math.min(
    AUTO_SYNC_MAX_MINUTES,
    Math.max(AUTO_SYNC_MIN_MINUTES, Math.trunc(number)),
  )
}

/**
 * Canonicalize collections timing settings and migrate old TTL fields.
 *
 * Accepted inputs are a full config object with a .collections object, or the
 * collections object itself. The result's .collections contains only the new
 * canonical timing field in addition to unrelated collection settings.
 *
 * Migration:
 *   - a valid autoSyncMinutes always wins; an invalid explicit new value falls
 *     back to 30 and never revives a stale legacy value;
 *   - explicit legacy reconcileOnCycle:false becomes 0 (an opt-out is kept);
 *   - otherwise legacy syncMaxAgeMinutes (default 30) is truncated and clamped
 *     into 1..4320;
 *   - absent legacy settings become 30.
 *
 * @returns {{autoSyncMinutes:number, collections:object, source:string, changed:boolean, migrated:boolean}}
 */
export function migrateCollectionsConfig(input = {}) {
  const source = isPlainObject(input?.collections)
    ? input.collections
    : isPlainObject(input)
      ? input
      : {}
  const hasNew = hasOwn(source, 'autoSyncMinutes')
  let autoSyncMinutes
  let sourceKind
  if (hasNew) {
    const parsed = parseAutoSyncMinutes(source.autoSyncMinutes)
    autoSyncMinutes = parsed === null ? AUTO_SYNC_DEFAULT_MINUTES : parsed
    sourceKind = parsed === null ? 'explicit-invalid' : 'explicit'
  } else if (source.reconcileOnCycle === false) {
    autoSyncMinutes = 0
    sourceKind = 'legacy-disabled'
  } else if (hasOwn(source, 'syncMaxAgeMinutes')) {
    autoSyncMinutes = legacyAgeMinutes(source.syncMaxAgeMinutes)
    sourceKind = 'legacy-age'
  } else {
    autoSyncMinutes = AUTO_SYNC_DEFAULT_MINUTES
    sourceKind = 'default'
  }
  const collections = {}
  for (const [key, value] of Object.entries(source)) {
    if (key === 'autoSyncMinutes' || key === 'syncMaxAgeMinutes' || key === 'reconcileOnCycle') continue
    collections[key] = value
  }
  collections.autoSyncMinutes = autoSyncMinutes
  let changed = true
  try {
    changed = JSON.stringify(source) !== JSON.stringify(collections)
  } catch {
    changed = true
  }
  const hadLegacy = hasOwn(source, 'syncMaxAgeMinutes') || hasOwn(source, 'reconcileOnCycle')
  return {
    autoSyncMinutes,
    collections,
    source: sourceKind,
    changed,
    migrated: !hasNew && (hadLegacy || sourceKind === 'default'),
  }
}

function isoFromMs(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString()
}

function stampMs(value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

function normalizeMid(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const text = value.trim().replace(/^0+(?=\d)/, '')
    return text === '0' ? null : text
  }
  return null
}

function safeCode(value) {
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 80)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function isNumericHttpLimit(value) {
  if (!isPlainObject(value)) return false
  for (const key of ['httpStatus', 'status', 'statusCode', 'httpCode']) {
    const status = toFiniteNumber(value[key])
    if (status === 412 || status === 429) return true
  }
  const code = toFiniteNumber(value.code)
  return code === 412 || code === 429 || code === -412 || code === -509 || code === -799
}

/**
 * Classify one automatic runner outcome without ever relying on error text.
 * Thrown errors may carry .code/.status/.httpStatus like a returned failure.
 */
export function classifyAutoSyncResult(result, error) {
  if (error) {
    const rate = isNumericHttpLimit(error) || codesOf(error).some((code) => isRateLimit(code))
    const auth = codesOf(error).some((code) => isAuthStop(code))
    return {
      kind: rate ? 'rate_limited' : auth ? 'auth_required' : 'failed',
      code: safeCode(error?.code) ?? (rate ? RATE_LIMITED : auth ? AUTH_REQUIRED : 'SYNC_FAILED'),
    }
  }
  if (isPlainObject(result) && result.ok === true) {
    return { kind: 'success', code: null }
  }
  const codes = codesOf(result)
  const rate = isNumericHttpLimit(result) || codes.some((code) => isRateLimit(code))
  const auth = codes.some((code) => isAuthStop(code))
  return {
    kind: rate ? 'rate_limited' : auth ? 'auth_required' : 'failed',
    code:
      safeCode(result?.code) ??
      safeCode(result?.reason?.code) ??
      (rate ? RATE_LIMITED : auth ? AUTH_REQUIRED : 'SYNC_FAILED'),
  }
}

function firstGridAfter(dueMs, intervalMs, nowMs) {
  if (!Number.isFinite(dueMs)) return nowMs + intervalMs
  if (dueMs > nowMs) return dueMs
  const steps = Math.floor((nowMs - dueMs) / intervalMs) + 1
  const next = dueMs + steps * intervalMs
  return Number.isSafeInteger(next) ? next : nowMs + intervalMs
}

function emptyRecord(mid) {
  return {
    mid,
    intervalMinutes: null,
    nextDueMs: null,
    lastAttemptMs: null,
    lastSuccessMs: null,
    lastOutcome: null,
    lastCode: null,
    consecutiveFailures: 0,
    rateLimitFailures: 0,
    blockedReason: null,
    backoffUntilMs: null,
    updatedMs: null,
  }
}

/**
 * Create an isolated auto-sync scheduler.
 *
 * @param {object} options
 * @param {string|null} [options.stateFile] durable JSON state path;
 *   omit for an in-memory scheduler (tests / wiring previews)
 * @param {object} [options.collections] collections config or full config with .collections
 * @param {Function} [options.syncFavorites] injected single-flight runner; resolves to a sync result
 * @param {object} [options.account] initial {mid, authenticated}; mid may also be given directly
 * @param {number|string} [options.mid] initial account mid
 * @param {boolean} [options.authenticated] defaults to true when a mid is supplied
 * @param {Function} [options.getAccount] dynamic () => {mid, authenticated}; explicit setAccount/ resumeAfterLogin pin the account
 * @param {Function} [options.now] clock returning ms or Date, default Date.now
 * @param {Function} [options.setTimeout] timer injection
 * @param {Function} [options.clearTimeout] timer injection
 * @param {{warn?:Function,error?:Function}} [options.logger]
 */
export function createCollectionAutoSync(options = {}) {
  const stateFile =
    typeof options.stateFile === 'string' && options.stateFile.trim()
      ? options.stateFile.trim()
      : null
  const now = typeof options.now === 'function' ? options.now : Date.now
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout
  const clearTimer =
    typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout
  const logger = isPlainObject(options.logger) ? options.logger : null
  const getAccount = typeof options.getAccount === 'function' ? options.getAccount : null

  let intervalMinutes = migrateCollectionsConfig(
    options.collections ?? options.config ?? {},
  ).autoSyncMinutes
  let syncFavorites = typeof options.syncFavorites === 'function' ? options.syncFavorites : null

  let accountPinned = false
  let accountCache = { mid: null, authenticated: false }
  if (options.account !== undefined || options.mid !== undefined) {
    accountPinned = true
    accountCache = readAccountInput(
      options.account !== undefined ? options.account : options.mid,
      options.authenticated,
    )
  }

  const accounts = Object.create(null)
  let loadError = null
  let persistError = null
  let started = false
  let timerHandle = null
  let timerEpoch = 0
  let inFlight = null
  let currentMid = null
  let currentAuthenticated = false
  let state = null
  let scheduleGeneration = 0
  let lastAutoResult = null

  function readAccountInput(value, explicitAuthenticated) {
    if (isPlainObject(value)) {
      const mid = normalizeMid(value.mid ?? value.uid)
      const authenticated =
        typeof explicitAuthenticated === 'boolean'
          ? explicitAuthenticated
          : typeof value.authenticated === 'boolean'
            ? value.authenticated
            : mid !== null
      return { mid, authenticated: mid !== null && authenticated === true }
    }
    const mid = normalizeMid(value)
    const authenticated =
      typeof explicitAuthenticated === 'boolean' ? explicitAuthenticated : mid !== null
    return { mid, authenticated: mid !== null && authenticated === true }
  }

  function readDynamicAccount() {
    if (accountPinned || !getAccount) return { ...accountCache }
    let raw
    try {
      raw = getAccount()
    } catch {
      return { mid: null, authenticated: false }
    }
    if (isPlainObject(raw)) return readAccountInput(raw, undefined)
    return readAccountInput(raw, undefined)
  }

  function backupUnreadableState() {
    if (!stateFile) return
    try {
      if (!fs.existsSync(stateFile)) return
      const suffix = `${nowMs()}-${Math.random().toString(36).slice(2, 8)}`
      fs.copyFileSync(stateFile, `${stateFile}.corrupt-${suffix}`)
    } catch {
      // The original file is left in place; persistence will report its error.
    }
  }

  function parseRecord(mid, raw) {
    if (!isPlainObject(raw)) return null
    const interval = parseAutoSyncMinutes(raw.intervalMinutes)
    if (interval === null) return null
    const nextDueMs = stampMs(raw.nextDueAt)
    if (raw.nextDueAt !== null && raw.nextDueAt !== undefined && nextDueMs === null) return null
    const backoffUntilMs = stampMs(raw.backoffUntilAt)
    if (
      raw.backoffUntilAt !== null &&
      raw.backoffUntilAt !== undefined &&
      backoffUntilMs === null
    ) {
      return null
    }
    const count = (value) =>
      Number.isSafeInteger(value) && value >= 0 ? value : 0
    const blockedReason =
      raw.blockedReason === AUTH_REQUIRED || raw.blockedReason === RATE_LIMITED
        ? raw.blockedReason
        : null
    return {
      mid,
      intervalMinutes: interval,
      nextDueMs: nextDueMs === undefined ? null : nextDueMs,
      lastAttemptMs: stampMs(raw.lastAttemptAt),
      lastSuccessMs: stampMs(raw.lastSuccessAt),
      lastOutcome: typeof raw.lastOutcome === 'string' ? raw.lastOutcome.slice(0, 40) : null,
      lastCode: typeof raw.lastCode === 'string' ? raw.lastCode.slice(0, 80) : null,
      consecutiveFailures: count(raw.consecutiveFailures),
      rateLimitFailures: count(raw.rateLimitFailures),
      blockedReason,
      backoffUntilMs: backoffUntilMs === undefined ? null : backoffUntilMs,
      updatedMs: stampMs(raw.updatedAt),
    }
  }

  function loadState() {
    if (!stateFile) return
    const read = safeJsonRead(stateFile)
    if (!read.ok) {
      if (read.code === 'NOT_FOUND') return
      loadError = { code: read.code || 'STATE_READ_FAILED' }
      backupUnreadableState()
      return
    }
    const data = read.data
    if (
      !isPlainObject(data) ||
      (data.schemaVersion !== undefined && data.schemaVersion !== SCHEMA_VERSION) ||
      !isPlainObject(data.accounts)
    ) {
      loadError = { code: 'STATE_INVALID' }
      backupUnreadableState()
      return
    }
    for (const [key, raw] of Object.entries(data.accounts)) {
      const mid = normalizeMid(key)
      if (!mid || mid !== normalizeMid(raw?.mid ?? key)) {
        loadError = loadError ?? { code: 'STATE_INVALID' }
        continue
      }
      const record = parseRecord(mid, raw)
      if (!record) {
        loadError = loadError ?? { code: 'STATE_INVALID' }
        continue
      }
      accounts[mid] = record
    }
    if (loadError) backupUnreadableState()
  }

  function storedRecord(record) {
    return {
      mid: record.mid,
      intervalMinutes: record.intervalMinutes,
      nextDueAt: isoFromMs(record.nextDueMs),
      lastAttemptAt: isoFromMs(record.lastAttemptMs),
      lastSuccessAt: isoFromMs(record.lastSuccessMs),
      lastOutcome: record.lastOutcome,
      lastCode: record.lastCode,
      consecutiveFailures: record.consecutiveFailures,
      rateLimitFailures: record.rateLimitFailures,
      blockedReason: record.blockedReason,
      backoffUntilAt: isoFromMs(record.backoffUntilMs),
      updatedAt: isoFromMs(record.updatedMs),
    }
  }

  function persist() {
    if (!stateFile) return true
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: isoFromMs(nowMs()),
      accounts: {},
    }
    for (const [mid, record] of Object.entries(accounts)) {
      payload.accounts[mid] = storedRecord(record)
    }
    try {
      safeJsonWrite(stateFile, payload)
      persistError = null
      return true
    } catch (cause) {
      persistError = {
        code: safeCode(cause?.code) ?? 'STATE_WRITE_FAILED',
      }
      try {
        logger?.warn?.('collection-autosync: state could not be persisted', persistError.code)
      } catch {
        // logging must never break scheduling
      }
      return false
    }
  }

  function ensureRecord(mid) {
    if (!accounts[mid]) accounts[mid] = emptyRecord(mid)
    return accounts[mid]
  }

  function nowMs() {
    const value = now()
    const ms = value instanceof Date ? value.getTime() : Number(value)
    if (!Number.isFinite(ms)) throw new TypeError('collection-autosync clock returned a non-finite value')
    return ms
  }

  function cancelTimer() {
    timerEpoch += 1
    if (timerHandle !== null) {
      try {
        clearTimer(timerHandle)
      } catch {
        // An injected timer may already have fired; the epoch still invalidates it.
      }
      timerHandle = null
    }
  }

  function armAt(dueMs) {
    cancelTimer()
    if (!started || intervalMinutes <= 0 || !currentMid || !state) return
    if (!currentAuthenticated || state.blockedReason === AUTH_REQUIRED) return
    if (state.nextDueMs === null || state.nextDueMs === undefined) return
    const epoch = timerEpoch
    const target = typeof dueMs === 'number' ? dueMs : state.nextDueMs
    const armChunk = () => {
      if (epoch !== timerEpoch) return
      const remaining = target - nowMs()
      const delay = Math.max(0, Math.min(remaining, MAX_TIMER_DELAY_MS))
      timerHandle = setTimer(() => {
        if (epoch !== timerEpoch) return
        timerHandle = null
        const left = target - nowMs()
        if (left > 0) {
          armChunk()
          return
        }
        void runTimerDue(epoch)
      }, delay)
    }
    armChunk()
  }

  function armCurrent() {
    if (!started || intervalMinutes <= 0 || !currentMid || !state) {
      cancelTimer()
      return
    }
    if (!currentAuthenticated || state.blockedReason === AUTH_REQUIRED || state.nextDueMs === null) {
      cancelTimer()
      return
    }
    armAt(state.nextDueMs)
  }

  function setFreshSchedule(record, nowValue) {
    record.intervalMinutes = intervalMinutes
    record.nextDueMs = nowValue + intervalMinutes * MINUTE_MS
    record.blockedReason = null
    record.backoffUntilMs = null
    record.consecutiveFailures = 0
    record.rateLimitFailures = 0
    record.updatedMs = nowValue
  }

  function setDisabled(record, nowValue) {
    record.intervalMinutes = 0
    record.nextDueMs = null
    record.blockedReason = null
    record.backoffUntilMs = null
    record.consecutiveFailures = 0
    record.rateLimitFailures = 0
    record.updatedMs = nowValue
  }

  function setAuthBlocked(record, nowValue) {
    record.intervalMinutes = intervalMinutes
    record.nextDueMs = null
    record.blockedReason = AUTH_REQUIRED
    record.backoffUntilMs = null
    record.updatedMs = nowValue
  }

  /**
   * Reconcile an account observation. fromStart restores a saved grid for the
   * same startup account; every other account change starts a fresh grid.
   */
  function applyAccount(info, nowValue, { fromStart = false } = {}) {
    const nextMid = info.mid
    const nextAuth = info.mid !== null && info.authenticated === true
    if (nextMid !== currentMid) {
      cancelTimer()
      scheduleGeneration += 1
      currentMid = nextMid
      currentAuthenticated = nextAuth
      state = nextMid ? ensureRecord(nextMid) : null
      if (state) {
        if (intervalMinutes <= 0) setDisabled(state, nowValue)
        else if (!nextAuth) setAuthBlocked(state, nowValue)
        else if (
          fromStart &&
          state.intervalMinutes === intervalMinutes &&
          state.nextDueMs !== null &&
          state.blockedReason !== AUTH_REQUIRED
        ) {
          state.updatedMs = nowValue
        } else {
          setFreshSchedule(state, nowValue)
        }
        persist()
      }
      if (started) armCurrent()
      return true
    }

    const wasAuthenticated = currentAuthenticated
    currentAuthenticated = nextAuth
    if (nextMid && !state) state = ensureRecord(nextMid)
    if (!state) {
      cancelTimer()
      return false
    }
    if (intervalMinutes <= 0) {
      cancelTimer()
      setDisabled(state, nowValue)
      persist()
      return false
    }
    if (!nextAuth) {
      cancelTimer()
      setAuthBlocked(state, nowValue)
      persist()
      return false
    }
    if (fromStart) {
      if (
        state.intervalMinutes !== intervalMinutes ||
        state.nextDueMs === null ||
        state.blockedReason === AUTH_REQUIRED
      ) {
        setFreshSchedule(state, nowValue)
        persist()
      }
      if (started) armCurrent()
      return true
    }
    if (!wasAuthenticated || state.blockedReason === AUTH_REQUIRED) {
      scheduleGeneration += 1
      cancelTimer()
      setFreshSchedule(state, nowValue)
      persist()
    } else if (state.blockedReason === RATE_LIMITED) {
      // Re-observing a valid login must not erase an active rate-limit backoff.
      state.updatedMs = nowValue
    }
    if (started) armCurrent()
    return true
  }

  function applyInterval(nextInterval, nowValue) {
    if (nextInterval === intervalMinutes) return false
    intervalMinutes = nextInterval
    scheduleGeneration += 1
    cancelTimer()
    if (!started || !state) return true
    if (intervalMinutes <= 0) {
      setDisabled(state, nowValue)
    } else if (!currentAuthenticated) {
      setAuthBlocked(state, nowValue)
    } else {
      // Explicitly changing the interval to a positive value is a fresh plan.
      setFreshSchedule(state, nowValue)
    }
    persist()
    armCurrent()
    return true
  }

  /** Start the timer. Idempotent. Never performs a sync immediately on a fresh start. */
  function start() {
    if (started) return getStatus()
    const nowValue = nowMs()
    started = true
    const info = readDynamicAccount()
    applyAccount(info, nowValue, { fromStart: true })
    if (!state && intervalMinutes <= 0) {
      // Disabled without an account still needs no timer or state.
    }
    return getStatus()
  }

  /** Stop the timer without cancelling an already-issued sync request. */
  function stop() {
    started = false
    cancelTimer()
    return getStatus()
  }

  /**
   * Apply live settings and/or account information.
   *
   * @param {object} patch
   * @param {object} [patch.collections] collections config or full config
   * @param {number} [patch.intervalMinutes] direct canonical interval
   * @param {object|number|string} [patch.account] account descriptor/mid
   * @param {number|string} [patch.mid] account mid
   * @param {boolean} [patch.authenticated] explicit authentication state
   * @param {Function} [patch.syncFavorites] replacement runner
   */
  function reconfigure(patch = {}) {
    if (!isPlainObject(patch)) return getStatus()
    if (typeof patch.syncFavorites === 'function') syncFavorites = patch.syncFavorites
    const nowValue = nowMs()
    let nextInterval = intervalMinutes
    if (hasOwn(patch, 'collections')) {
      nextInterval = migrateCollectionsConfig(patch.collections).autoSyncMinutes
    }
    if (hasOwn(patch, 'config')) {
      nextInterval = migrateCollectionsConfig(patch.config).autoSyncMinutes
    }
    if (hasOwn(patch, 'intervalMinutes')) {
      const parsed = parseAutoSyncMinutes(patch.intervalMinutes)
      if (parsed === null) throw new RangeError('autoSyncMinutes must be an integer from 0 to 4320')
      nextInterval = parsed
    }
    let accountTouched = false
    if (hasOwn(patch, 'account')) {
      accountPinned = true
      accountCache = readAccountInput(patch.account, patch.authenticated)
      accountTouched = true
    } else if (hasOwn(patch, 'mid') || hasOwn(patch, 'authenticated')) {
      accountPinned = true
      const nextMid = hasOwn(patch, 'mid') ? normalizeMid(patch.mid) : accountCache.mid
      const nextAuth = hasOwn(patch, 'authenticated')
        ? patch.authenticated === true
        : nextMid !== accountCache.mid
          ? nextMid !== null
          : accountCache.authenticated
      accountCache = { mid: nextMid, authenticated: nextMid !== null && nextAuth === true }
      accountTouched = true
    }
    if (nextInterval !== intervalMinutes) applyInterval(nextInterval, nowValue)
    if (!started) return getStatus()
    const info = accountTouched ? { ...accountCache } : readDynamicAccount()
    if (
      accountTouched ||
      info.mid !== currentMid ||
      info.authenticated !== currentAuthenticated ||
      !state
    ) {
      applyAccount(info, nowValue, { fromStart: false })
    } else if (state && state.blockedReason !== AUTH_REQUIRED) {
      armCurrent()
    }
    return getStatus()
  }

  /**
   * Set/replace the active account. Explicit calls pin the account cache ahead
   * of any getAccount getter. Switching mid cancels the old timer and starts a
   * fresh now + interval plan for the new account; per-mid history stays isolated.
   */
  function setAccount(input = {}) {
    let info
    if (hasOwn(input, 'account') && input.account !== undefined) {
      info = readAccountInput(input.account, input.authenticated)
    } else if (hasOwn(input, 'mid')) {
      info = readAccountInput(input.mid, input.authenticated)
    } else if (hasOwn(input, 'authenticated')) {
      info = readAccountInput(accountCache, input.authenticated)
    } else {
      info = { ...accountCache }
    }
    accountPinned = true
    accountCache = info
    if (started) applyAccount(info, nowMs(), { fromStart: false })
    return getStatus()
  }

  /**
   * Resume automatic sync after the user logs in with the given mid. Clears an
   * auth pause and schedules now + interval. If the mid differs from the active
   * account it becomes the active account. When auto sync is off it only marks
   * login state and still schedules nothing.
   */
  function resumeAfterLogin(mid) {
    const normalized = normalizeMid(mid)
    if (!normalized) throw new TypeError('resumeAfterLogin requires a positive numeric mid')
    accountPinned = true
    accountCache = { mid: normalized, authenticated: true }
    if (!started) return getStatus()
    const nowValue = nowMs()
    if (currentMid !== normalized) {
      applyAccount({ mid: normalized, authenticated: true }, nowValue, { fromStart: false })
    } else {
      currentAuthenticated = true
      if (intervalMinutes > 0) {
        const record = ensureRecord(normalized)
        state = record
        scheduleGeneration += 1
        cancelTimer()
        setFreshSchedule(record, nowValue)
        persist()
        armCurrent()
      } else if (state) {
        setDisabled(state, nowValue)
        persist()
      }
    }
    return getStatus()
  }

  function finishAttempt(token, nowValue, result, error) {
    const classified = error
      ? classifyAutoSyncResult(null, error)
      : classifyAutoSyncResult(result, null)
    const record = accounts[token.mid]
    if (!record) {
      return {
        ran: true,
        ok: classified.kind === 'success',
        outcome: classified.kind,
        code: classified.code,
        mid: token.mid,
        result: result ?? null,
      }
    }
    const outcome =
      classified.kind === 'success'
        ? 'success'
        : classified.kind === 'rate_limited'
          ? 'rate_limited'
          : classified.kind === 'auth_required'
            ? 'auth_required'
            : 'failed'
    record.lastOutcome = outcome
    record.lastCode = classified.code
    record.updatedMs = nowValue
    if (classified.kind === 'success') record.lastSuccessMs = nowValue

    const current =
      token.generation === scheduleGeneration && token.mid === currentMid && record === state
    if (current) {
      const intervalMs = intervalMinutes * MINUTE_MS
      record.intervalMinutes = intervalMinutes
      if (classified.kind === 'success') {
        record.consecutiveFailures = 0
        record.rateLimitFailures = 0
        record.blockedReason = null
        record.backoffUntilMs = null
        if (record.nextDueMs === null) record.nextDueMs = nowValue + intervalMs
        else if (record.nextDueMs <= nowValue) {
          record.nextDueMs = firstGridAfter(record.nextDueMs, intervalMs, nowValue)
        }
      } else if (classified.kind === 'auth_required') {
        record.consecutiveFailures += 1
        record.rateLimitFailures = 0
        record.blockedReason = AUTH_REQUIRED
        record.nextDueMs = null
        record.backoffUntilMs = null
        currentAuthenticated = false
      } else if (classified.kind === 'rate_limited') {
        record.consecutiveFailures += 1
        record.rateLimitFailures += 1
        const base = Math.max(intervalMs, AUTO_SYNC_RATE_LIMIT_BASE_MS)
        const exponent = Math.min(30, record.rateLimitFailures - 1)
        const delay = Math.min(AUTO_SYNC_BACKOFF_CAP_MS, base * 2 ** exponent)
        record.nextDueMs = nowValue + delay
        record.backoffUntilMs = record.nextDueMs
        record.blockedReason = RATE_LIMITED
      } else {
        record.consecutiveFailures += 1
        record.rateLimitFailures = 0
        record.blockedReason = null
        record.backoffUntilMs = null
        record.nextDueMs = nowValue + intervalMs
      }
      persist()
      if (started) armCurrent()
    } else {
      // An interval/config/account change happened while this request was in
      // flight. Keep the terminal stats for its own mid, but never apply its
      // old scheduling outcome to the new plan or arm a timer from stale state.
      persist()
    }
    lastAutoResult = {
      ran: true,
      ok: classified.kind === 'success',
      outcome,
      code: classified.code,
      mid: token.mid,
      result: result ?? null,
    }
    return lastAutoResult
  }

  async function launchAttempt(nowValue, { advance, dueMs, forced = false }) {
    const mid = currentMid
    const record = state
    if (!mid || !record || intervalMinutes <= 0) {
      return { ran: false, ok: false, reason: 'DISABLED', status: getStatus() }
    }
    const intervalMs = intervalMinutes * MINUTE_MS
    const generation = scheduleGeneration
    if (advance) {
      record.nextDueMs = firstGridAfter(dueMs, intervalMs, nowValue)
      record.blockedReason = null
      record.backoffUntilMs = null
    }
    record.lastAttemptMs = nowValue
    record.lastOutcome = 'unknown'
    record.lastCode = null
    record.updatedMs = nowValue
    persist()
    armCurrent()

    const token = { mid, generation }
    inFlight = token
    let result
    let error = null
    try {
      if (typeof syncFavorites !== 'function') {
        error = Object.assign(new Error('auto sync runner is not configured'), {
          code: 'SYNC_NOT_CONFIGURED',
        })
      } else {
        try {
          const pending = syncFavorites({
            automatic: true,
            mid,
            scheduledFor: isoFromMs(dueMs),
            forced,
          })
          result = await Promise.resolve(pending)
        } catch (cause) {
          error = cause
        }
      }
      const report = finishAttempt(token, nowMs(), result, error)
      return report
    } finally {
      if (inFlight === token) inFlight = null
    }
  }

  async function handleDue(nowValue) {
    const record = state
    if (!record) return { ran: false, ok: false, reason: 'NOT_SCHEDULED', status: getStatus() }
    if (!currentAuthenticated) {
      cancelTimer()
      currentAuthenticated = false
      setAuthBlocked(record, nowValue)
      record.lastOutcome = 'auth_required'
      record.lastCode = AUTH_REQUIRED
      persist()
      return { ran: false, ok: false, reason: AUTH_REQUIRED, status: getStatus() }
    }
    if (inFlight) {
      // Always advance for this due tick even when joining an in-flight sync.
      // A long sync may have skipped several ticks; coalesce to one next future point.
      record.nextDueMs = firstGridAfter(record.nextDueMs, intervalMinutes * MINUTE_MS, nowValue)
      record.updatedMs = nowValue
      persist()
      armCurrent()
      const report = await inFlight.promise
      return { ...report, joined: true }
    }
    const dueMs = record.nextDueMs
    return launchAttempt(nowValue, { advance: true, dueMs })
  }

  async function runTimerDue(epoch) {
    if (epoch !== timerEpoch) return
    if (!started || intervalMinutes <= 0 || !currentMid || !state) return
    const nowValue = nowMs()
    if (state.nextDueMs === null) return
    if (nowValue < state.nextDueMs) {
      armAt(state.nextDueMs)
      return
    }
    try {
      await handleDue(nowValue)
    } catch (cause) {
      try {
        logger?.error?.(
          'collection-autosync: tick failed',
          safeCode(cause?.code) ?? 'AUTO_SYNC_TICK_FAILED',
        )
      } catch {
        // keep the timer alive
      }
      if (inFlight === null && started) armCurrent()
    }
  }

  /**
   * Trigger the automatic path immediately. This is not the manual user sync:
   * manual sync never calls kick and never touches schedule state.
   *
   * Without force, only runs when enabled and actually due. With force:true it
   * runs one extra automatic attempt while enabled, keeping a still-future due
   * grid intact on success. While another automatic attempt is running it joins
   * that attempt instead of issuing a second runner call.
   *
   * @param {{force?:boolean}} [options]
   * @returns {Promise<object>} report including ran/ok/outcome/code and fresh status
   */
  async function kick(optionsArg = {}) {
    const force = isPlainObject(optionsArg) && optionsArg.force === true
    if (!started) start()
    const nowValue = nowMs()
    if (intervalMinutes <= 0 || !currentMid) {
      return {
        ran: false,
        ok: false,
        reason: intervalMinutes <= 0 ? 'DISABLED' : AUTH_REQUIRED,
        status: getStatus(),
      }
    }
    if (!currentAuthenticated) {
      return { ran: false, ok: false, reason: AUTH_REQUIRED, status: getStatus() }
    }
    if (inFlight) {
      const report = await inFlight.promise
      return { ...report, joined: true, status: getStatus() }
    }
    const record = state
    if (!record || (record.nextDueMs === null && !force)) {
      return { ran: false, ok: false, reason: 'NOT_SCHEDULED', status: getStatus() }
    }
    if (!force) {
      if (nowValue < record.nextDueMs) {
        return { ran: false, ok: false, reason: 'NOT_DUE', status: getStatus() }
      }
      return { ...(await handleDue(nowValue)), status: getStatus() }
    }
    const early = record.nextDueMs !== null && nowValue < record.nextDueMs
    const report = await launchAttempt(nowValue, {
      advance: !early,
      dueMs: record.nextDueMs ?? nowValue,
      forced: true,
    })
    return { ...report, status: getStatus() }
  }

  function getStatus() {
    const info = started
      ? { mid: currentMid, authenticated: currentAuthenticated }
      : readDynamicAccount()
    const record = info.mid ? accounts[info.mid] ?? null : null
    const enabled = intervalMinutes > 0
    const authed = info.mid !== null && info.authenticated === true
    const blocked =
      !enabled
        ? null
        : !info.mid || !authed
          ? AUTH_REQUIRED
          : record?.blockedReason === AUTH_REQUIRED
            ? null
            : record?.blockedReason ?? null
    return {
      ok: true,
      stateFile,
      started,
      running: started,
      enabled,
      intervalMinutes,
      mid: info.mid ?? null,
      authenticated: authed,
      nextDueAt:
        enabled && authed && (started ? state === record : true) && record?.nextDueMs !== null
          ? isoFromMs(record?.nextDueMs ?? null)
          : null,
      lastAttemptAt: isoFromMs(record?.lastAttemptMs ?? null),
      lastSuccessAt: isoFromMs(record?.lastSuccessMs ?? null),
      lastOutcome: record?.lastOutcome ?? null,
      lastCode: record?.lastCode ?? null,
      consecutiveFailures: record?.consecutiveFailures ?? 0,
      rateLimitFailures: record?.rateLimitFailures ?? 0,
      blockedReason: blocked,
      backoffUntil:
        enabled && authed && blocked === RATE_LIMITED && record?.backoffUntilMs !== null
          ? isoFromMs(record?.backoffUntilMs ?? null)
          : null,
      timerArmed: timerHandle !== null,
      inFlight: inFlight !== null,
      inFlightMid: inFlight?.mid ?? null,
      lastResult: lastAutoResult,
      loadError: loadError ? { ...loadError } : null,
      persistError: persistError ? { ...persistError } : null,
    }
  }

  loadState()

  return {
    start,
    stop,
    reconfigure,
    setAccount,
    resumeAfterLogin,
    kick,
    getStatus,
  }
}
