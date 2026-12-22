/**
 * dsh-zhiku favourite-folder polling.
 *
 * One watch instance owns two local files (`local/watch-rules.json` and
 * `local/watch-state.json`), the allowlist/all folder selection, the per-cycle
 * and per-folder note caps, failure backoff and one timer. It never writes
 * account data and never reads a credential: every network read goes through
 * the injected `account.syncFavorites`, and every note goes through the
 * orchestrator with `allowDemo:false` so an unattended cycle cannot save the
 * demo fixture as a real note.
 *
 * A 412/429/auth failure ends the cycle where it happens and pushes the next
 * run behind the wait Bilibili asked for; `dryRun` never touches the account
 * unless the caller explicitly asks for a refresh, and never writes.
 *
 * The service is deliberately plain: `createWatch()` takes its clock, sleep,
 * random source and logger as options, so tests can drive whole cycles without
 * timers, sockets or credentials.
 */

import { safeJsonRead, safeJsonWrite } from './contracts.js'
import { stopCodeOf, stopDelayMs } from './error-codes.js'

// Re-exported so existing callers keep one import site for the stop vocabulary.
export { WATCH_STOP_CODES } from './error-codes.js'

export const WATCH_RULES_SCHEMA_VERSION = 1
export const WATCH_STATE_SCHEMA_VERSION = 1
export const WATCH_MAX_PER_RUN = 20
export const WATCH_FOLDER_KEY_RE = /^[1-9]\d{0,19}$/
export const WATCH_DAILY_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
/** Baseline BVIDs listed in one result; beyond this only the count is reported. */
export const WATCH_BASELINE_LIST_MAX = 100
export const WATCH_RETRY_DELAYS_MS = Object.freeze([
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
])
export const WATCH_CATCH_UP_DELAY_MS = 5000
export const COLLECTIONS_SETTINGS_DEFAULTS = Object.freeze({
  reconcileOnCycle: true,
  syncMaxAgeMinutes: 30,
})
export const COLLECTIONS_SYNC_MAX_AGE_MAX_MINUTES = 1440

/**
 * Normalise `config.collections` with the documented defaults (G4). Missing or
 * invalid values fall back to the defaults; an explicit `false` stays false.
 */
export function collectionsSettingsOf(config = {}) {
  const cfg = isPlainObject(config) ? config : {}
  const raw = isPlainObject(cfg.collections) ? cfg.collections : {}
  const maxAge =
    Number.isInteger(raw.syncMaxAgeMinutes) &&
    raw.syncMaxAgeMinutes >= 1 &&
    raw.syncMaxAgeMinutes <= COLLECTIONS_SYNC_MAX_AGE_MAX_MINUTES
      ? raw.syncMaxAgeMinutes
      : COLLECTIONS_SETTINGS_DEFAULTS.syncMaxAgeMinutes
  return {
    reconcileOnCycle:
      typeof raw.reconcileOnCycle === 'boolean'
        ? raw.reconcileOnCycle
        : COLLECTIONS_SETTINGS_DEFAULTS.reconcileOnCycle,
    syncMaxAgeMinutes: maxAge,
  }
}

const RULES_KEYS = new Set([
  'schemaVersion',
  'enabled',
  'mode',
  'folders',
  'newFolderDefault',
  'onboard',
  'maxPerRun',
  'schedule',
  'updatedAt',
])

const FOLDER_KEYS = new Set(['autoNote', 'maxPerRun'])

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const messageOf = (cause) =>
  cause instanceof Error ? cause.message : String(cause ?? 'unknown error')

function defaultSleep(milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

function toDate(value) {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date() : date
}

function isoOf(value) {
  return toDate(value).toISOString()
}

function clone(value) {
  return structuredClone(value)
}

function uniqueStrings(values) {
  const seen = new Set()
  const result = []
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** Default rules. `schedule` stays null until the user enables a plan. */
export function defaultWatchRules() {
  return {
    schemaVersion: WATCH_RULES_SCHEMA_VERSION,
    enabled: false,
    mode: 'allowlist',
    folders: {},
    newFolderDefault: 'off',
    onboard: 'mark-seen',
    maxPerRun: 2,
    schedule: null,
    updatedAt: null,
  }
}

/** Default state. Nothing is initialised and no folder is known yet. */
export function defaultWatchState() {
  return {
    schemaVersion: WATCH_STATE_SCHEMA_VERSION,
    folders: {},
    lastCycleAt: null,
    lastCycle: null,
    nextRunAt: null,
    lastReconcileAt: null,
  }
}

function normalizeLastResult(value) {
  if (!isPlainObject(value)) return null
  return {
    noted: Number.isInteger(value.noted) && value.noted >= 0 ? value.noted : 0,
    skipped: Number.isInteger(value.skipped) && value.skipped >= 0 ? value.skipped : 0,
    failed: Number.isInteger(value.failed) && value.failed >= 0 ? value.failed : 0,
  }
}

function normalizeFailures(value) {
  const failures = {}
  if (!isPlainObject(value)) return failures
  for (const [bvid, entry] of Object.entries(value)) {
    if (!isPlainObject(entry) || !bvid) continue
    failures[bvid] = {
      code: typeof entry.code === 'string' && entry.code ? entry.code : 'RUN_FAILED',
      attempts:
        Number.isInteger(entry.attempts) && entry.attempts > 0 ? entry.attempts : 1,
      nextRetryAt:
        typeof entry.nextRetryAt === 'string' && !Number.isNaN(Date.parse(entry.nextRetryAt))
          ? entry.nextRetryAt
          : null,
    }
  }
  return failures
}

function normalizeFolderState(value) {
  const source = isPlainObject(value) ? value : {}
  return {
    initialized: source.initialized === true,
    knownBvids: uniqueStrings(source.knownBvids),
    lastSyncAt:
      typeof source.lastSyncAt === 'string' && !Number.isNaN(Date.parse(source.lastSyncAt))
        ? source.lastSyncAt
        : null,
    lastRunAt:
      typeof source.lastRunAt === 'string' && !Number.isNaN(Date.parse(source.lastRunAt))
        ? source.lastRunAt
        : null,
    lastResult: normalizeLastResult(source.lastResult),
    failures: normalizeFailures(source.failures),
  }
}

function normalizeState(value) {
  const state = defaultWatchState()
  if (!isPlainObject(value)) return state
  if (isPlainObject(value.folders)) {
    for (const [id, folder] of Object.entries(value.folders)) {
      if (!isPlainObject(folder)) continue
      state.folders[id] = normalizeFolderState(folder)
    }
  }
  state.lastCycleAt =
    typeof value.lastCycleAt === 'string' && !Number.isNaN(Date.parse(value.lastCycleAt))
      ? value.lastCycleAt
      : null
  if (isPlainObject(value.lastCycle)) {
    state.lastCycle = {
      folders: Number.isInteger(value.lastCycle.folders) ? value.lastCycle.folders : 0,
      noted: Number.isInteger(value.lastCycle.noted) ? value.lastCycle.noted : 0,
      skipped: Number.isInteger(value.lastCycle.skipped) ? value.lastCycle.skipped : 0,
      failed: Number.isInteger(value.lastCycle.failed) ? value.lastCycle.failed : 0,
      stoppedBy:
        typeof value.lastCycle.stoppedBy === 'string' ? value.lastCycle.stoppedBy : null,
      durationMs:
        Number.isInteger(value.lastCycle.durationMs) && value.lastCycle.durationMs >= 0
          ? value.lastCycle.durationMs
          : 0,
    }
  }
  state.nextRunAt =
    typeof value.nextRunAt === 'string' && !Number.isNaN(Date.parse(value.nextRunAt))
      ? value.nextRunAt
      : null
  // Omitted by state files written before G4; compatibility keeps it null.
  state.lastReconcileAt =
    typeof value.lastReconcileAt === 'string' &&
    !Number.isNaN(Date.parse(value.lastReconcileAt))
      ? value.lastReconcileAt
      : null
  // `running` is process state. A persisted true must never block the next
  // process, so it is not read at all (and never written).
  return state
}

function invalid(code, message) {
  return { ok: false, code, message }
}

function normalizeSchedule(value) {
  if (value === null || value === undefined) return { ok: true, value: null }
  if (!isPlainObject(value)) return invalid('INVALID_SCHEDULE', 'schedule 必须是对象或 null')
  if (value.kind === 'daily') {
    if (typeof value.time !== 'string' || !WATCH_DAILY_TIME_RE.test(value.time)) {
      return invalid('INVALID_SCHEDULE_TIME', 'daily 的 time 必须是 HH:mm')
    }
    const timeZone =
      typeof value.timeZone === 'string' && value.timeZone.trim()
        ? value.timeZone.trim()
        : 'Asia/Shanghai'
    try {
      new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0))
    } catch {
      return invalid('INVALID_SCHEDULE_TIME_ZONE', `未知时区：${timeZone}`)
    }
    return { ok: true, value: { kind: 'daily', time: value.time, timeZone } }
  }
  if (value.kind === 'every') {
    if (!Number.isInteger(value.hours) || value.hours < 1 || value.hours > 168) {
      return invalid('INVALID_SCHEDULE_HOURS', 'every 的 hours 必须是 1 到 168 的整数')
    }
    return { ok: true, value: { kind: 'every', hours: value.hours } }
  }
  return invalid('INVALID_SCHEDULE', 'schedule.kind 只接受 daily 或 every')
}

function mergeFolders(current, patch) {
  if (!isPlainObject(patch)) return invalid('INVALID_FOLDERS', 'folders 必须是对象')
  const merged = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (!WATCH_FOLDER_KEY_RE.test(key)) {
      return invalid('INVALID_FOLDER_KEY', `收藏夹键必须是数字 sourceId：${key}`)
    }
    if (!isPlainObject(value)) {
      return invalid('INVALID_FOLDER_RULE', `folders.${key} 必须是对象`)
    }
    for (const folderKey of Object.keys(value)) {
      if (!FOLDER_KEYS.has(folderKey)) {
        return invalid('INVALID_FOLDER_RULE', `folders.${key} 不支持字段 ${folderKey}`)
      }
    }
    if (typeof value.autoNote !== 'boolean') {
      return invalid('INVALID_FOLDER_RULE', `folders.${key}.autoNote 必须是布尔值`)
    }
    if (
      value.maxPerRun !== undefined &&
      (!Number.isInteger(value.maxPerRun) || value.maxPerRun < 1 || value.maxPerRun > WATCH_MAX_PER_RUN)
    ) {
      return invalid(
        'INVALID_FOLDER_MAX',
        `folders.${key}.maxPerRun 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`,
      )
    }
    merged[key] = {
      ...(isPlainObject(current[key]) ? current[key] : {}),
      autoNote: value.autoNote,
      ...(value.maxPerRun === undefined ? {} : { maxPerRun: value.maxPerRun }),
    }
  }
  return { ok: true, value: merged }
}

/**
 * Validate and deep-merge one rules patch. `patch` only needs the keys the
 * caller wants to change; `folders` merges per sourceId and never clears the
 * other entries.
 */
export function applyWatchRulesPatch(currentInput, patch, now = () => new Date()) {
  const current = isPlainObject(currentInput) ? currentInput : defaultWatchRules()
  const nowValue = typeof now === 'function' ? now() : now
  if (!isPlainObject(patch)) return invalid('INVALID_PATCH', 'patch 必须是对象')
  const next = {
    ...current,
    folders: isPlainObject(current.folders) ? { ...current.folders } : {},
  }
  for (const key of Object.keys(patch)) {
    if (!RULES_KEYS.has(key)) return invalid('UNKNOWN_RULE_KEY', `未知规则字段：${key}`)
  }
  if (patch.schemaVersion !== undefined && patch.schemaVersion !== WATCH_RULES_SCHEMA_VERSION) {
    return invalid('INVALID_SCHEMA_VERSION', `schemaVersion 必须是 ${WATCH_RULES_SCHEMA_VERSION}`)
  }
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') {
      return invalid('INVALID_ENABLED', 'enabled 必须是布尔值')
    }
    next.enabled = patch.enabled
  }
  if (patch.mode !== undefined) {
    if (patch.mode !== 'allowlist' && patch.mode !== 'all') {
      return invalid('INVALID_MODE', "mode 只接受 'allowlist' 或 'all'")
    }
    next.mode = patch.mode
  }
  if (patch.newFolderDefault !== undefined) {
    if (patch.newFolderDefault !== 'off' && patch.newFolderDefault !== 'on') {
      return invalid('INVALID_NEW_FOLDER_DEFAULT', "newFolderDefault 只接受 'off' 或 'on'")
    }
    next.newFolderDefault = patch.newFolderDefault
  }
  if (patch.onboard !== undefined) {
    if (patch.onboard !== 'mark-seen') {
      return invalid('INVALID_ONBOARD', "onboard 只接受 'mark-seen'")
    }
    next.onboard = patch.onboard
  }
  if (patch.maxPerRun !== undefined) {
    if (
      !Number.isInteger(patch.maxPerRun) ||
      patch.maxPerRun < 1 ||
      patch.maxPerRun > WATCH_MAX_PER_RUN
    ) {
      return invalid(
        'INVALID_MAX_PER_RUN',
        `maxPerRun 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`,
      )
    }
    next.maxPerRun = patch.maxPerRun
  }
  if (patch.schedule !== undefined) {
    const schedule = normalizeSchedule(patch.schedule)
    if (!schedule.ok) return schedule
    next.schedule = schedule.value
  }
  if (patch.folders !== undefined) {
    const folders = mergeFolders(next.folders, patch.folders)
    if (!folders.ok) return folders
    next.folders = folders.value
  }
  next.schemaVersion = WATCH_RULES_SCHEMA_VERSION
  if (patch.updatedAt !== undefined) {
    if (patch.updatedAt === null) {
      next.updatedAt = null
    } else if (typeof patch.updatedAt !== 'string' || Number.isNaN(Date.parse(patch.updatedAt))) {
      return invalid('INVALID_UPDATED_AT', 'updatedAt 必须是 ISO 时间')
    } else {
      next.updatedAt = patch.updatedAt
    }
  } else {
    next.updatedAt = isoOf(nowValue)
  }
  return { ok: true, rules: next }
}

/** Normalise a rules file. Invalid content falls back to defaults. */
export function normalizeWatchRules(value, now = () => new Date()) {
  if (!isPlainObject(value)) return null
  const result = applyWatchRulesPatch(defaultWatchRules(), value, now)
  return result.ok ? result.rules : null
}

// ---------------------------------------------------------------------------
// Time zone helpers
// ---------------------------------------------------------------------------

const ZONE_FORMATTERS = new Map()

function formatterFor(timeZone) {
  let formatter = ZONE_FORMATTERS.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    ZONE_FORMATTERS.set(timeZone, formatter)
  }
  return formatter
}

function partsInZone(date, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(date)
  const output = {}
  for (const part of parts) {
    if (part.type !== 'literal') output[part.type] = Number(part.value)
  }
  return {
    year: output.year,
    month: output.month,
    day: output.day,
    hour: output.hour,
    minute: output.minute,
    second: output.second,
  }
}

/**
 * Resolve one wall-clock reading in `timeZone` to an instant.
 *
 * Two offset probes cover the ordinary case and both DST edges: when the wall
 * time happens twice (fall back) the earlier instant wins, and when it does not
 * exist (spring forward) the reading moves forward by the size of the gap.
 * Nothing here assumes whole-hour offsets or a one-hour DST shift, so a zone
 * such as Asia/Kathmandu (+05:45) or Australia/Lord_Howe (30-minute DST) is
 * resolved exactly like a whole-hour one.
 */
function resolveWallTime({ year, month, day, hour, minute }, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  const offsetAt = (timestamp) => {
    const parts = partsInZone(new Date(timestamp), timeZone)
    return (
      Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
      timestamp
    )
  }
  const first = guess - offsetAt(guess)
  const second = guess - offsetAt(first)
  const probes = first === second ? [first] : [first, second]
  const matches = probes.filter((timestamp) => {
    const parts = partsInZone(new Date(timestamp), timeZone)
    return parts.day === day && parts.hour === hour && parts.minute === minute
  })
  if (matches.length > 0) return new Date(Math.min(...matches))
  // The reading does not exist in this zone: take the later probe, which is
  // what a "compatible" wall-clock reading resolves to in every browser.
  return new Date(Math.max(...probes))
}

function nextCalendarDay({ year, month, day }) {
  const next = new Date(Date.UTC(year, month - 1, day + 1))
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  }
}

/**
 * Next local `HH:mm` strictly after `now`.
 *
 * The plan walks local calendar days in `timeZone` and resolves each one
 * separately instead of adding 24 hours to an instant: a daily 09:00 in
 * America/New_York is 24 hours apart for most of the year, 23 or 25 hours
 * around the DST switches, and a 30-minute zone changes the wall clock too.
 */
export function nextDailyRunAt(time, timeZone, nowValue = new Date()) {
  const now = toDate(nowValue)
  const [hour, minute] = String(time).split(':').map(Number)
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
    throw new TypeError(`daily time is not HH:mm: ${time}`)
  }
  const today = partsInZone(now, timeZone)
  let date = { year: today.year, month: today.month, day: today.day }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = resolveWallTime({ ...date, hour, minute }, timeZone)
    if (candidate.getTime() > now.getTime()) return candidate
    date = nextCalendarDay(date)
  }
  // Unreachable for real IANA zones: one wall time cannot be missing for eight
  // consecutive local days. Keep the poller alive with the next calendar day.
  return resolveWallTime({ ...date, hour, minute }, timeZone)
}

/** Next run for the current rules, or null when disabled/unscheduled. */
export function nextRunAtFor(rules, nowValue = new Date()) {
  if (!isPlainObject(rules) || rules.enabled !== true) return null
  const schedule = rules.schedule
  if (!isPlainObject(schedule)) return null
  const now = toDate(nowValue)
  if (schedule.kind === 'every') {
    if (!Number.isInteger(schedule.hours) || schedule.hours <= 0) return null
    return new Date(now.getTime() + schedule.hours * 60 * 60 * 1000).toISOString()
  }
  if (schedule.kind === 'daily') {
    if (typeof schedule.time !== 'string' || !WATCH_DAILY_TIME_RE.test(schedule.time)) return null
    const timeZone = typeof schedule.timeZone === 'string' && schedule.timeZone
      ? schedule.timeZone
      : 'Asia/Shanghai'
    try {
      return nextDailyRunAt(schedule.time, timeZone, now).toISOString()
    } catch {
      return null
    }
  }
  return null
}

function retryDelayMs(attempts) {
  const index = Math.min(Math.max(attempts - 1, 0), WATCH_RETRY_DELAYS_MS.length - 1)
  return WATCH_RETRY_DELAYS_MS[index]
}

function normalizeFolderId(value) {
  const text = String(value ?? '').trim()
  const match = /^(?:fav_)?([1-9]\d{0,19})$/.exec(text)
  return match ? match[1] : null
}

// ---------------------------------------------------------------------------
// Planning (pure)
// ---------------------------------------------------------------------------

/** Dedupe favourite entries by BVID, keeping the first title seen. */
function uniqueEntries(entries) {
  const seen = new Set()
  const rows = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const bvid = typeof entry?.bvid === 'string' ? entry.bvid.trim() : ''
    if (!bvid || seen.has(bvid)) continue
    seen.add(bvid)
    rows.push({ bvid, title: typeof entry?.title === 'string' ? entry.title : '' })
  }
  return rows
}

function folderCapFor(rules, rule) {
  const cap = rule?.maxPerRun
  if (Number.isInteger(cap) && cap >= 1 && cap <= WATCH_MAX_PER_RUN) return cap
  return rules.maxPerRun
}

/** Whether these rules would process this folder on an automatic cycle. */
function selectedFolder(rules, sourceId, rule) {
  const folderRule = isPlainObject(rule) ? rule : null
  if (rules.mode === 'allowlist') return folderRule?.autoNote === true
  if (folderRule) return folderRule.autoNote !== false
  return rules.newFolderDefault === 'on'
}

/**
 * Retry gate for one recorded failure.
 *
 * A recorded failure blocks a retry only while nextRetryAt is a real future
 * stamp. A missing or unparseable stamp used to mean "pending forever", so one
 * truncated state file could park a video for good; it now counts as due, and
 * the next attempt writes a fresh stamp.
 */
function failurePending(failure, timestamp) {
  if (!isPlainObject(failure)) return false
  if (typeof failure.nextRetryAt !== 'string' || !failure.nextRetryAt) return false
  const retryAt = Date.parse(failure.nextRetryAt)
  if (!Number.isFinite(retryAt)) return false
  return retryAt > timestamp
}

/**
 * One folder's place in a cycle, computed from plain values only.
 *
 * runnable is the uncapped, ordered list the cycle may still generate, so the
 * caller decides how much of it fits under the per-folder and per-cycle caps.
 * skips holds the per-entry decisions that need no budget (NOTE_EXISTS,
 * RETRY_PENDING).
 */
export function planWatchFolder(input = {}) {
  const rules = isPlainObject(input.rules) ? input.rules : defaultWatchRules()
  const rule = isPlainObject(input.rule) ? input.rule : null
  const sourceId = typeof input.sourceId === 'string' ? input.sourceId : ''
  const folderState = normalizeFolderState(input.folderState)
  const noted =
    input.notedBvids instanceof Set ? input.notedBvids : new Set(uniqueStrings(input.notedBvids))
  const collectedAt = Number.isFinite(input.collectedAt) ? input.collectedAt : 0
  const entries = uniqueEntries(input.entries)
  const known = new Set(folderState.knownBvids)
  const selected = selectedFolder(rules, sourceId, rule)
  const initialized = folderState.initialized === true
  const baseline = selected && !initialized && input.backfill !== true
  const runnable = []
  const skips = []
  let alreadyNoted = 0
  let retryPending = 0
  if (baseline) {
    // The first automatic cycle only records what is already there. Planning a
    // note here is what made the old preview promise work the run would never do.
    for (const entry of entries) if (noted.has(entry.bvid)) alreadyNoted += 1
  } else {
    for (const entry of entries) {
      if (known.has(entry.bvid)) continue
      if (noted.has(entry.bvid)) {
        alreadyNoted += 1
        if (selected) skips.push({ bvid: entry.bvid, reason: 'NOTE_EXISTS' })
        continue
      }
      if (failurePending(folderState.failures[entry.bvid], collectedAt)) {
        retryPending += 1
        if (selected) skips.push({ bvid: entry.bvid, reason: 'RETRY_PENDING' })
        continue
      }
      runnable.push(entry)
    }
  }
  return {
    sourceId,
    selected,
    initialized,
    initializing: !initialized,
    baseline,
    baselineCount: baseline ? entries.length : 0,
    entryList: entries,
    entries: entries.length,
    known: known.size,
    alreadyNoted,
    retryPending,
    backlog: baseline ? entries.length : runnable.length,
    runnable,
    skips,
    cap: folderCapFor(rules, rule),
  }
}

/**
 * Whole-cycle plan shared by preview, listFolders and dryRun.
 *
 * Applying the caps in one place is what keeps the preview and the real cycle
 * on the same numbers: both walk the folders in the same order, reserve the
 * same BVIDs and stop at the same budget. The run itself re-derives the
 * per-entry decisions from runnable because only a real attempt knows whether
 * it succeeded.
 */
export function planWatchCycle(input = {}) {
  const rules = isPlainObject(input.rules) ? input.rules : defaultWatchRules()
  const limit =
    Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= WATCH_MAX_PER_RUN
      ? Math.min(input.limit, rules.maxPerRun)
      : rules.maxPerRun
  const collectedAt = Number.isFinite(input.collectedAt) ? input.collectedAt : 0
  const backfill = input.mode === 'backfill'
  const reserved = new Set()
  const folders = []
  let remaining = limit
  let totalNew = 0
  let totalBaseline = 0
  let totalBacklog = 0
  let totalRetryPending = 0

  for (const folder of Array.isArray(input.folders) ? input.folders : []) {
    const base = planWatchFolder({ ...folder, rules, backfill, collectedAt })
    const planned = []
    const skipped = [...base.skips]
    if (base.selected && !base.baseline) {
      const budget = Math.min(base.cap, Math.max(0, remaining))
      for (const entry of base.runnable) {
        if (reserved.has(entry.bvid)) {
          skipped.push({ bvid: entry.bvid, reason: 'DUPLICATE_IN_CYCLE' })
          continue
        }
        if (planned.length >= budget) {
          skipped.push({ bvid: entry.bvid, reason: 'LIMIT' })
          continue
        }
        planned.push(entry)
        reserved.add(entry.bvid)
      }
      remaining -= planned.length
    }
    totalNew += planned.length
    totalBaseline += base.baselineCount
    totalBacklog += base.backlog
    totalRetryPending += base.retryPending
    folders.push({
      id: typeof folder.id === 'string' ? folder.id : '',
      sourceId: base.sourceId,
      title: typeof folder.title === 'string' ? folder.title : base.sourceId,
      noted: Number.isInteger(folder.noted) ? folder.noted : 0,
      ...(isPlainObject(folder.error) ? { error: folder.error } : {}),
      selected: base.selected,
      initializing: base.initializing,
      baseline: base.baseline,
      baselineCount: base.baselineCount,
      entries: base.entries,
      known: base.known,
      alreadyNoted: base.alreadyNoted,
      retryPending: base.retryPending,
      backlog: base.backlog,
      newCount: planned.length,
      planned,
      skipped,
    })
  }

  return {
    ok: true,
    limit,
    remaining,
    totalNew,
    totalBaseline,
    totalBacklog,
    totalRetryPending,
    folders,
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Create the polling service.
 *
 * @param {{
 *   store: object,
 *   account: object,
 *   orchestrator: object,
 *   paths: object,
 *   config?: object,
 *   now?: () => Date,
 *   sleep?: (milliseconds: number) => Promise<void>,
 *   random?: () => number,
 *   logger?: object|null,
 * }} options
 */
export function createWatch(options = {}) {
  const { store, account, orchestrator, paths, config = {} } = options
  const noteLifecycle = options.noteLifecycle && typeof options.noteLifecycle.suppressedBvids === 'function' ? options.noteLifecycle : null
  // G4 only runs when the composition actually injected its settings object
  // (index.js always does). A bare createWatch() stays a pure poller so tests
  // and embedders that never supply config do not see an extra account read.
  const configProvided = isPlainObject(options.config)
  if (!store || typeof store.getCollection !== 'function') {
    throw new TypeError('createWatch needs a store')
  }
  if (!account || typeof account.syncFavorites !== 'function') {
    throw new TypeError('createWatch needs an account with syncFavorites()')
  }
  if (!orchestrator || typeof orchestrator.run !== 'function') {
    throw new TypeError('createWatch needs an orchestrator')
  }
  if (!paths || typeof paths.watchRulesFile !== 'string' || typeof paths.watchStateFile !== 'string') {
    throw new TypeError('createWatch needs paths with watchRulesFile/watchStateFile')
  }

  const nowOption = options.now
  const now =
    typeof nowOption === 'function'
      ? nowOption
      : nowOption === undefined
        ? () => new Date()
        : () => nowOption
  const sleep = options.sleep ?? defaultSleep
  const random = typeof options.random === 'function' ? options.random : Math.random
  const logger = isPlainObject(options.logger) ? options.logger : null
  void config

  let rules = defaultWatchRules()
  let state = defaultWatchState()
  let started = false
  let disposed = false
  let running = false
  let timer = null
  let catchUpAt = null
  // Server-side cooldown (epoch ms) written by a stop; it only ever delays a run.
  let holdUntilMs = null

  function warn(message) {
    try {
      logger?.warn?.(message)
    } catch {
      // A logger must never break polling.
    }
  }

  function nowDate() {
    return toDate(now())
  }

  function nowMs() {
    return nowDate().getTime()
  }

  function readRulesFile() {
    const result = safeJsonRead(paths.watchRulesFile)
    if (!result.ok) {
      if (result.code !== 'NOT_FOUND') {
        warn(`watch: rules unreadable (${result.code}); using defaults`)
      }
      return defaultWatchRules()
    }
    const normalized = normalizeWatchRules(result.data, now)
    if (!normalized) {
      warn('watch: rules invalid; using defaults')
      return defaultWatchRules()
    }
    return normalized
  }

  function readStateFile() {
    const result = safeJsonRead(paths.watchStateFile)
    if (!result.ok) {
      if (result.code !== 'NOT_FOUND') {
        warn(`watch: state unreadable (${result.code}); using defaults`)
      }
      return defaultWatchState()
    }
    return normalizeState(result.data)
  }

  function writeRulesFile() {
    if (disposed) return
    safeJsonWrite(paths.watchRulesFile, rules)
  }

  function writeStateFile() {
    if (disposed) return
    safeJsonWrite(paths.watchStateFile, state)
  }

  function loadRules() {
    rules = readRulesFile()
    return rules
  }

  function folderStateFor(id, { transient = false } = {}) {
    if (isPlainObject(state.folders[id])) {
      return transient ? structuredClone(state.folders[id]) : state.folders[id]
    }
    const fresh = normalizeFolderState(null)
    if (!transient) state.folders[id] = fresh
    return fresh
  }

  function noteIndexFor(collectionId) {
    const notes = store.listNotes({ collectionId })
    const rows = Array.isArray(notes) ? notes : []
    const bvids = new Set()
    for (const note of rows) {
      const bvid = note?.source?.bvid
      if (typeof bvid === 'string' && bvid) bvids.add(bvid)
    }
    if (noteLifecycle) {
      // Recycle-bin and permanently removed notes still count as intentionally
      // handled for automatic polling, but not as active notes in the UI count.
      for (const bvid of noteLifecycle.suppressedBvids()) bvids.add(bvid)
    }
    // `noted` is the note count, not only the BVIDs still present in the
    // folder: the panel shows "已有笔记", and a note survives removal from the
    // favourite list.
    return { bvids, noted: rows.length }
  }

  function noteBvidsFor(collectionId) {
    return noteIndexFor(collectionId).bvids
  }

  function selectedFor(key, folderRule) {
    return selectedFolder(rules, key, folderRule)
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  function scheduleAt(timestamp, catchUp = false) {
    clearTimer()
    if (disposed || !started || !rules.enabled) return
    const delay = Math.max(0, Date.parse(timestamp) - nowMs())
    catchUpAt = catchUp ? timestamp : null
    const handle = setTimeout(() => {
      timer = null
      void onTimer(catchUp)
    }, delay)
    if (handle && typeof handle.unref === 'function') handle.unref()
    timer = handle
  }

  async function onTimer(isCatchUp) {
    if (disposed) return
    try {
      if (isCatchUp) catchUpAt = null
      await runCycle({ manual: false, trigger: isCatchUp ? 'catch-up' : 'schedule' })
    } catch (cause) {
      warn(`watch: scheduled cycle failed (${messageOf(cause)})`)
    } finally {
      reschedule()
    }
  }

  function activeHold() {
    if (holdUntilMs === null) return null
    if (holdUntilMs <= nowMs()) {
      holdUntilMs = null
      return null
    }
    return holdUntilMs
  }

  function plannedRunAt() {
    return nextRunAtFor(rules, nowDate())
  }

  /**
   * The scheduled run, pushed later when Bilibili asked the poller to wait.
   * A hold only ever delays a run; it never moves the plan forward.
   */
  function nextRunAtWithHold() {
    const planned = plannedRunAt()
    const hold = activeHold()
    if (planned && hold) return new Date(Math.max(Date.parse(planned), hold)).toISOString()
    if (planned) return planned
    return hold ? new Date(hold).toISOString() : null
  }

  /**
   * Record one stop: remember the wait the transport asked for. The caller
   * keeps the timer away until it ends (see reschedule / nextRunAtWithHold).
   */
  function noteStop(source) {
    const delay = stopDelayMs(source, nowMs())
    if (delay > 0) holdUntilMs = nowMs() + delay
    return delay
  }

  function reschedule() {
    if (disposed || !started) return
    if (!rules.enabled) {
      clearTimer()
      return
    }
    const planned = plannedRunAt()
    const next = nextRunAtWithHold()
    state.nextRunAt = next
    writeStateFile()
    if (!planned || !next) {
      clearTimer()
      return
    }
    scheduleAt(next, false)
  }

  function start() {
    if (started) return getStatus()
    started = true
    rules = readRulesFile()
    state = readStateFile()
    const persisted = state.nextRunAt ? Date.parse(state.nextRunAt) : null
    const missed = rules.enabled && persisted !== null && persisted <= nowMs()
    const planned = plannedRunAt()
    // A hold written before a restart is the only reason a persisted plan can
    // be later than the fresh one; keeping it is what survives a crash.
    const persistedHold =
      planned && persisted !== null && persisted > nowMs() && persisted > Date.parse(planned)
        ? state.nextRunAt
        : null
    const next = persistedHold ?? nextRunAtWithHold()
    state.nextRunAt = next
    writeStateFile()
    if (rules.enabled && missed) {
      // One catch-up only: the timer fires once and the cycle reschedules the
      // regular plan afterwards.
      scheduleAt(new Date(nowMs() + WATCH_CATCH_UP_DELAY_MS).toISOString(), true)
    } else if (next) {
      scheduleAt(next, false)
    }
    return getStatus()
  }

  function dispose() {
    disposed = true
    started = false
    clearTimer()
    catchUpAt = null
  }

  function getRules() {
    if (!started) loadRules()
    return clone(rules)
  }

  function setRules(patch) {
    if (!started) loadRules()
    const result = applyWatchRulesPatch(rules, patch, now)
    if (!result.ok) return result
    const previous = rules
    rules = result.rules
    try {
      writeRulesFile()
    } catch (cause) {
      rules = previous
      return invalid('RULES_WRITE_FAILED', messageOf(cause))
    }
    const next = nextRunAtWithHold()
    state.nextRunAt = next
    try {
      writeStateFile()
    } catch (cause) {
      warn(`watch: state write failed after setRules (${messageOf(cause)})`)
    }
    if (started) {
      // A hold is not a plan: only an enabled schedule owns a timer.
      if (rules.enabled && plannedRunAt()) scheduleAt(next, false)
      else clearTimer()
    }
    return { ok: true, rules: clone(rules), nextRunAt: next }
  }

  /**
   * One row per local collection: display fields plus everything the planner
   * needs. A collection that cannot be read keeps its row and carries an
   * error object, because a folder that silently disappears from the panel
   * looks like a deletion.
   */
  function folderInputs() {
    let collections = []
    try {
      collections = typeof store.listCollections === 'function' ? store.listCollections() : []
    } catch (cause) {
      warn(`watch: collections unreadable (${messageOf(cause)})`)
      return { ok: false, code: 'COLLECTIONS_READ_FAILED', message: messageOf(cause) }
    }
    const rows = []
    for (const collection of Array.isArray(collections) ? collections : []) {
      const id = typeof collection.id === 'string' ? collection.id : ''
      const sourceId = id.startsWith('fav_') ? id.slice(4) : ''
      const folderRule =
        sourceId && isPlainObject(rules.folders[sourceId]) ? rules.folders[sourceId] : null
      const folderState = isPlainObject(state.folders[id])
        ? state.folders[id]
        : normalizeFolderState(null)
      const row = {
        id,
        sourceId,
        title: typeof collection.title === 'string' ? collection.title : sourceId,
        rule: folderRule,
        folderState,
        entries: [],
        entriesCount: 0,
        notedBvids: new Set(),
        noted: 0,
        selected: sourceId ? selectedFor(sourceId, folderRule) : false,
        // `autoNote` is the effective selection the panel echoes back: in
        // mode:all with newFolderDefault:"on" an unconfigured folder is on,
        // and saving that value must not silently exclude it.
        autoNote: sourceId ? selectedFor(sourceId, folderRule) : false,
        maxPerRun: Number.isInteger(folderRule?.maxPerRun) ? folderRule.maxPerRun : null,
        initialized: folderState.initialized === true,
        known: folderState.knownBvids.length,
        lastRunAt: folderState.lastRunAt ?? null,
        lastResult: folderState.lastResult ?? null,
        failures: Object.keys(folderState.failures).length,
      }
      try {
        const collectionData = store.getCollection(id)
        row.entries = uniqueEntries(collectionData?.entries)
        row.entriesCount = row.entries.length
        const noteIndex = noteIndexFor(id)
        row.notedBvids = noteIndex.bvids
        row.noted = noteIndex.noted
      } catch (cause) {
        row.error = {
          code: typeof cause?.code === 'string' ? cause.code : 'COLLECTION_READ_FAILED',
          message: messageOf(cause),
        }
        row.entriesCount = Number.isInteger(collection.counts?.entries)
          ? collection.counts.entries
          : 0
      }
      rows.push(row)
    }
    return { ok: true, rows }
  }

  function folderRows() {
    const inputs = folderInputs()
    if (!inputs.ok) return []
    return inputs.rows.map((row) => ({
      id: row.id,
      sourceId: row.sourceId,
      title: row.title,
      entries: row.entriesCount,
      noted: row.noted,
      selected: row.selected,
      autoNote: row.autoNote,
      maxPerRun: row.maxPerRun,
      initialized: row.initialized,
      known: row.known,
      lastRunAt: row.lastRunAt,
      lastResult: row.lastResult,
      failures: row.failures,
      ...(row.error ? { error: row.error } : {}),
    }))
  }

  function getStatus() {
    if (!started) {
      rules = readRulesFile()
      state = readStateFile()
    }
    const nextRunAt = rules.enabled ? nextRunAtWithHold() : null
    return {
      ok: true,
      enabled: rules.enabled === true,
      running,
      nextRunAt,
      lastCycleAt: state.lastCycleAt,
      lastCycle: state.lastCycle,
      rules: clone(rules),
      folders: folderRows(),
    }
  }

  async function listFolders({ refresh = false } = {}) {
    if (!started) {
      rules = readRulesFile()
      state = readStateFile()
    }
    let refreshed = false
    let syncErrors = []
    let stoppedBy = null
    if (refresh) {
      refreshed = true
      let sync
      try {
        sync = await account.syncFavorites()
      } catch (cause) {
        sync = {
          ok: false,
          code: typeof cause?.code === 'string' ? cause.code : 'FAVORITES_SYNC_FAILED',
          message: messageOf(cause),
        }
      }
      const stop = stopCodeOf(sync)
      if (stop) {
        stoppedBy = stop
        noteStop(sync)
        if (started) reschedule()
      }
      if (sync && sync.ok === false) {
        syncErrors = [
          {
            code: typeof sync.code === 'string' ? sync.code : 'FAVORITES_SYNC_FAILED',
            message: typeof sync.message === 'string' ? sync.message : '收藏夹同步失败',
          },
          ...(Array.isArray(sync.errors) ? sync.errors : []),
        ]
      } else if (Array.isArray(sync?.errors)) {
        syncErrors = sync.errors
      }
    }
    const inputs = folderInputs()
    if (!inputs.ok) return invalid(inputs.code, inputs.message)
    const plan = planWatchCycle({ folders: inputs.rows, rules, collectedAt: nowMs() })
    const folders = inputs.rows.map((row, index) => {
      const planned = plan.folders[index]
      return {
        id: row.id,
        sourceId: row.sourceId,
        title: row.title,
        entries: row.entriesCount,
        noted: row.noted,
        selected: row.selected,
        autoNote: row.autoNote,
        maxPerRun: row.maxPerRun,
        initialized: row.initialized,
        known: row.known,
        lastRunAt: row.lastRunAt,
        lastResult: row.lastResult,
        failures: row.failures,
        ...(row.error ? { error: row.error } : {}),
        initializing: planned.initializing,
        baselineCount: planned.baselineCount,
        newCount: planned.newCount,
        alreadyNoted: planned.alreadyNoted,
        retryPending: planned.retryPending,
        backlog: planned.backlog,
      }
    })
    return {
      ok: true,
      mode: rules.mode,
      rules: clone(rules),
      folders,
      refreshed,
      ...(syncErrors.length > 0 ? { syncErrors } : {}),
      ...(stoppedBy ? { stoppedBy } : {}),
    }
  }

  function selectFolders({ folderIds, mode } = {}) {
    let selectionMode = rules.mode
    let backfill = false
    if (mode === 'allowlist' || mode === 'all') selectionMode = mode
    else if (mode === 'backfill') backfill = true
    else if (mode !== undefined && mode !== null && mode !== 'auto') {
      return invalid('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'")
    }

    const explicit = Array.isArray(folderIds) && folderIds.length > 0
    let keys = []
    if (explicit) {
      for (const value of folderIds) {
        const key = normalizeFolderId(value)
        if (!key) return invalid('INVALID_FOLDER_ID', `收藏夹 id 不合法：${String(value)}`)
        if (!keys.includes(key)) keys.push(key)
      }
    } else if (selectionMode === 'allowlist') {
      keys = Object.keys(rules.folders).filter(
        (key) => isPlainObject(rules.folders[key]) && rules.folders[key].autoNote === true,
      )
    } else {
      let collections = []
      try {
        collections = typeof store.listCollections === 'function' ? store.listCollections() : []
      } catch (cause) {
        return invalid('COLLECTIONS_READ_FAILED', messageOf(cause))
      }
      keys = collections
        .map((collection) => (typeof collection.id === 'string' ? collection.id.slice(4) : ''))
        .filter((key) => {
          if (!WATCH_FOLDER_KEY_RE.test(key)) return false
          const folderRule = isPlainObject(rules.folders[key]) ? rules.folders[key] : null
          return selectedFor(key, folderRule)
        })
    }
    return {
      ok: true,
      backfill,
      folders: keys.map((key) => ({
        sourceId: key,
        id: `fav_${key}`,
        rule: isPlainObject(rules.folders[key]) ? rules.folders[key] : null,
      })),
    }
  }

  async function preview({ folderIds, refresh = false, limit, mode } = {}) {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > WATCH_MAX_PER_RUN)) {
      return invalid('INVALID_LIMIT', `limit 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`)
    }
    if (mode !== undefined && mode !== null && mode !== 'auto' && mode !== 'backfill') {
      return invalid('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'")
    }
    if (!started) {
      rules = readRulesFile()
      state = readStateFile()
    }
    let wanted = null
    if (Array.isArray(folderIds) && folderIds.length > 0) {
      wanted = new Set()
      for (const value of folderIds) {
        const key = normalizeFolderId(value)
        if (!key) return invalid('INVALID_FOLDER_ID', `收藏夹 id 不合法：${String(value)}`)
        wanted.add(key)
      }
    }
    const syncErrors = []
    let stoppedBy = null
    const refreshed = refresh === true
    if (refreshed) {
      // A targeted preview must not refresh every folder: that would walk the
      // whole account for one click. Sync the named folders only, stopping the
      // sweep on auth/cooldown like a real cycle does.
      const keys = wanted === null ? [null] : [...wanted]
      for (const key of keys) {
        let sync
        try {
          sync =
            key === null
              ? await account.syncFavorites()
              : await account.syncFavorites({ folderId: Number(key) })
        } catch (cause) {
          sync = {
            ok: false,
            code: typeof cause?.code === 'string' ? cause.code : 'FAVORITES_SYNC_FAILED',
            message: messageOf(cause),
          }
        }
        if (!sync || sync.ok === false) {
          syncErrors.push({
            ...(key === null ? {} : { sourceId: key }),
            code:
              typeof sync?.code === 'string' && sync.code ? sync.code : 'FAVORITES_SYNC_FAILED',
            message: typeof sync?.message === 'string' ? sync.message : '收藏夹同步失败',
          })
          const stop = stopCodeOf(sync)
          if (stop) {
            stoppedBy = stop
            noteStop(sync)
            if (started) reschedule()
            break
          }
        } else if (Array.isArray(sync.errors)) {
          syncErrors.push(...sync.errors)
        }
      }
    }
    const inputs = folderInputs()
    if (!inputs.ok) return invalid(inputs.code, inputs.message)
    let rows = inputs.rows
    if (wanted !== null) {
      rows = rows.filter((row) => wanted.has(row.sourceId))
      // Keep the requested order: the caps are handed out in folder order, so
      // the preview must walk the same order a real cycle would.
      const order = [...wanted]
      rows = rows.slice().sort((a, b) => order.indexOf(a.sourceId) - order.indexOf(b.sourceId))
    }
    const plan = planWatchCycle({ folders: rows, rules, limit, mode, collectedAt: nowMs() })
    const folders = plan.folders.map((row) => ({
      sourceId: row.sourceId,
      title: row.title,
      selected: row.selected,
      initializing: row.initializing,
      baselineCount: row.baselineCount,
      entries: row.entries,
      known: row.known,
      noted: row.noted,
      newCount: row.newCount,
      alreadyNoted: row.alreadyNoted,
      retryPending: row.retryPending,
      backlog: row.backlog,
      ...(row.error ? { error: row.error } : {}),
    }))
    return {
      ok: true,
      refreshed,
      mode: mode === 'backfill' ? 'backfill' : 'auto',
      totalNew: plan.totalNew,
      totalBaseline: plan.totalBaseline,
      totalBacklog: plan.totalBacklog,
      folders,
      stoppedBy,
      ...(syncErrors.length > 0 ? { syncErrors } : {}),
    }
  }

  function emptyResult(fields) {
    return {
      ok: true,
      dryRun: fields.dryRun === true,
      manual: fields.manual !== false,
      refreshed: false,
      startedAt: fields.startedAt,
      finishedAt: fields.finishedAt,
      noted: [],
      planned: [],
      skipped: [],
      failed: [],
      baselineCount: 0,
      baselineSkipped: [],
      folderErrors: [],
      stoppedBy: null,
      nextRunAt: state.nextRunAt,
      ...(fields.skipped === true ? { skippedRun: true, reason: fields.reason } : {}),
    }
  }

  async function runCycle(options = {}) {
    const dryRun = options.dryRun === true
    const manual = options.manual !== false
    // WATCH-02: dryRun is read-only. It never touches the account unless the
    // caller explicitly passes refresh:true, and even then it writes nothing.
    const refresh = options.refresh === true
    const { folderIds, mode, limit } = options
    if (running) {
      return {
        ok: false,
        code: 'CYCLE_RUNNING',
        message: '上一轮轮询还没结束',
      }
    }
    if (!started) {
      rules = readRulesFile()
      state = readStateFile()
    }
    if (manual === false && rules.enabled !== true) {
      return emptyResult({
        dryRun,
        manual,
        startedAt: isoOf(nowDate()),
        finishedAt: isoOf(nowDate()),
        skipped: true,
        reason: 'DISABLED',
      })
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > WATCH_MAX_PER_RUN)) {
      return invalid('INVALID_LIMIT', `limit 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`)
    }
    const selection = selectFolders({ folderIds, mode })
    if (!selection.ok) return selection

    const startedDate = nowDate()
    const startedAt = startedDate.toISOString()
    running = true
    const noted = []
    const assessed = []
    const planned = []
    const skipped = []
    const failed = []
    const folderErrors = []
    const baselineSkipped = []
    const warnings = []
    // WATCH-03: a BVID is deduped across folders only after it actually
    // succeeded. A failure leaves it available to the next folder instead of
    // being recorded as seen with no note.
    const succeeded = new Set()
    let baselineCount = 0
    let baselineTruncated = false
    let stoppedBy = null
    let refreshed = false
    let reconcile = null
    let processedFolders = 0
    let remaining = Number.isInteger(limit)
      ? Math.min(limit, rules.maxPerRun)
      : rules.maxPerRun
    const networkAllowed = !dryRun || refresh
    if (dryRun && refresh) {
      warnings.push('dryRun 带了 refresh：会读一次收藏夹，但不会写任何本地文件')
    }

    // G4: periodic throttled reconcile. Never on dryRun or explicit refresh
    // (those have their own sync path) and never while a cooldown hold is
    // active. Failure only appends a warning; it cannot affect polling.
    if (!dryRun && !refresh) {
      const reconcileSettings = configProvided
        ? collectionsSettingsOf(config)
        : { reconcileOnCycle: false, syncMaxAgeMinutes: 30 }
      if (reconcileSettings.reconcileOnCycle !== false) {
        const lastMs =
          typeof state.lastReconcileAt === 'string' ? Date.parse(state.lastReconcileAt) : NaN
        const maxAgeMs = reconcileSettings.syncMaxAgeMinutes * 60 * 1000
        const due = !Number.isFinite(lastMs) || nowMs() - lastMs > maxAgeMs
        if (due && activeHold() === null) {
          let sync
          try {
            sync = await account.syncFavorites()
          } catch (cause) {
            sync = {
              ok: false,
              code: typeof cause?.code === 'string' ? cause.code : 'SYNC_FAILED',
              message: messageOf(cause),
            }
          }
          if (sync && sync.ok !== false) {
            const stamp = isoOf(nowDate())
            state.lastReconcileAt = stamp
            try {
              writeStateFile()
            } catch {
              // Reconcile already succeeded; a state-write failure only means
              // the next cycle may reconcile again.
            }
            if (isPlainObject(sync.reconcile)) {
              reconcile = sync.reconcile
            } else {
              const syncErrors = Array.isArray(sync.errors) ? sync.errors : []
              reconcile = {
                ok: true,
                syncedAt: typeof sync.syncedAt === 'string' ? sync.syncedAt : stamp,
                truncated: sync.truncated === true,
                counts: isPlainObject(sync.counts) ? sync.counts : null,
                errors: syncErrors,
                incomplete: sync.truncated === true || syncErrors.length > 0,
              }
            }
          } else {
            const code =
              typeof sync?.code === 'string' && sync.code ? sync.code : 'SYNC_FAILED'
            warnings.push(`RECONCILE_FAILED:${code}`)
          }
        }
      }
    }

    try {
      for (const folder of selection.folders) {
        if (stoppedBy) break
        if (networkAllowed) {
          refreshed = true
          let sync
          try {
            sync = await account.syncFavorites({ folderId: Number(folder.sourceId) })
          } catch (cause) {
            sync = {
              ok: false,
              code: typeof cause?.code === 'string' ? cause.code : 'FAVORITES_SYNC_FAILED',
              message: messageOf(cause),
              ...(cause?.retryAfterMs === undefined ? {} : { retryAfterMs: cause.retryAfterMs }),
              ...(cause?.cooldownUntil === undefined
                ? {}
                : { cooldownUntil: cause.cooldownUntil }),
            }
          }
          // WATCH-01: one 412/429/auth stop ends the whole cycle. Walking the
          // remaining folders would only repeat the blocked request.
          const stop = stopCodeOf(sync)
          if (stop) {
            stoppedBy = stop
            noteStop(sync)
            break
          }
          if (!sync || sync.ok === false) {
            folderErrors.push({
              sourceId: folder.sourceId,
              code: typeof sync?.code === 'string' ? sync.code : 'FAVORITES_SYNC_FAILED',
              message: typeof sync?.message === 'string' ? sync.message : '收藏夹同步失败',
            })
            continue
          }
        }

        let collection
        try {
          collection = store.getCollection(folder.id)
        } catch (cause) {
          folderErrors.push({
            sourceId: folder.sourceId,
            code: typeof cause?.code === 'string' ? cause.code : 'COLLECTION_READ_FAILED',
            message: messageOf(cause),
          })
          continue
        }
        if (!collection) {
          folderErrors.push({
            sourceId: folder.sourceId,
            code: 'COLLECTION_NOT_FOUND',
            message: '收藏夹还没有本地索引，先同步一次',
          })
          continue
        }

        processedFolders += 1
        const folderState = folderStateFor(folder.id, { transient: dryRun })
        if (!dryRun) folderState.lastSyncAt = isoOf(nowDate())
        const collectedAt = nowMs()
        let notedBvids
        try {
          notedBvids = noteBvidsFor(folder.id)
        } catch (cause) {
          folderErrors.push({
            sourceId: folder.sourceId,
            code: typeof cause?.code === 'string' ? cause.code : 'NOTE_INDEX_UNAVAILABLE',
            message: messageOf(cause),
          })
          continue
        }

        // The same pure planner the preview uses, so the two cannot drift.
        const plan = planWatchFolder({
          sourceId: folder.sourceId,
          rule: folder.rule,
          rules,
          folderState,
          notedBvids,
          entries: collection.entries,
          backfill: selection.backfill,
          collectedAt,
        })
        const known = new Set(folderState.knownBvids)
        let notedInFolder = 0
        let assessedInFolder = 0
        let skippedInFolder = 0
        let failedInFolder = 0

        if (plan.baseline) {
          // First automatic contact with this folder: everything already there
          // is recorded as seen and nothing is generated.
          for (const entry of plan.entryList) {
            if (known.has(entry.bvid)) continue
            known.add(entry.bvid)
            folderState.knownBvids.push(entry.bvid)
          }
          folderState.initialized = true
          folderState.lastRunAt = isoOf(nowDate())
          folderState.lastResult = { noted: 0, skipped: plan.baselineCount, failed: 0 }
          baselineCount += plan.baselineCount
          for (const entry of plan.entryList) {
            if (baselineSkipped.length >= WATCH_BASELINE_LIST_MAX) {
              baselineTruncated = true
              break
            }
            baselineSkipped.push({ bvid: entry.bvid, sourceId: folder.sourceId })
          }
          if (!dryRun) writeStateFile()
          continue
        }

        // A backfilled folder counts as initialised from now on.
        if (folderState.initialized !== true) folderState.initialized = true

        // Entries the planner already settled: no attempt, no budget.
        for (const skip of plan.skips) {
          skipped.push({ bvid: skip.bvid, reason: skip.reason, sourceId: folder.sourceId })
          skippedInFolder += 1
          if (skip.reason === 'NOTE_EXISTS' && !known.has(skip.bvid)) {
            known.add(skip.bvid)
            folderState.knownBvids.push(skip.bvid)
            if (!dryRun) writeStateFile()
          }
        }

        let folderRemaining = plan.cap
        for (const entry of plan.runnable) {
          if (stoppedBy) break
          const bvid = entry.bvid
          if (succeeded.has(bvid)) {
            skipped.push({ bvid, reason: 'DUPLICATE_IN_CYCLE', sourceId: folder.sourceId })
            skippedInFolder += 1
            if (!known.has(bvid)) {
              known.add(bvid)
              folderState.knownBvids.push(bvid)
              if (!dryRun) writeStateFile()
            }
            continue
          }
          if (folderRemaining <= 0 || remaining <= 0) {
            skipped.push({ bvid, reason: 'LIMIT', sourceId: folder.sourceId })
            skippedInFolder += 1
            continue
          }

          if (dryRun) {
            planned.push({ bvid, title: entry.title, sourceId: folder.sourceId })
            succeeded.add(bvid)
            folderRemaining -= 1
            remaining -= 1
            continue
          }

          let result
          try {
            // A poll cycle is unattended: never accept the demo fixture.
            result = await orchestrator.run({ request: bvid, allowDemo: false })
          } catch (cause) {
            result = {
              ok: false,
              code: typeof cause?.code === 'string' ? cause.code : 'RUN_FAILED',
              message: messageOf(cause),
              ...(cause?.reason === undefined ? {} : { reason: cause.reason }),
            }
          }
          const demoResult = result?.ok === true && result.demo === true
          const skippedByEditorial = result?.ok === true && result.mode === 'skipped' && result.created === false
          if (result?.ok === true && !demoResult && !skippedByEditorial) {
            known.add(bvid)
            folderState.knownBvids.push(bvid)
            delete folderState.failures[bvid]
            folderRemaining -= 1
            remaining -= 1
            succeeded.add(bvid)
            notedInFolder += 1
            const card = isPlainObject(result.card) ? result.card : {}
            noted.push({
              bvid,
              noteId: typeof result.noteId === 'string' ? result.noteId : '',
              title:
                typeof card.title === 'string' && card.title
                  ? card.title
                  : entry.title || bvid,
            })
          } else if (skippedByEditorial) {
            // Decided not to make a note (low score or insufficient material).
            // It is processed (no retry storm, consumes the cap once) but is
            // deliberately kept out of `noted`; the local assessment record
            // makes it visible to the user and allows a later manual
            // re-evaluation when the material fingerprint changes.
            known.add(bvid)
            folderState.knownBvids.push(bvid)
            delete folderState.failures[bvid]
            folderRemaining -= 1
            remaining -= 1
            succeeded.add(bvid)
            assessedInFolder += 1
            const record = isPlainObject(result.assessment) ? result.assessment : {}
            assessed.push({
              bvid,
              title: entry.title || record.title || bvid,
              status: record.status === 'insufficient' ? 'insufficient' : 'not_worthy',
              score: typeof record.score === 'number' && Number.isFinite(record.score) ? record.score : null,
              threshold: typeof record.threshold === 'number' && Number.isFinite(record.threshold) ? record.threshold : null,
              reasons: Array.isArray(record.reasons) ? record.reasons : [],
              missing: Array.isArray(record.missing) ? record.missing : [],
              notice: typeof result.notice === 'string' ? result.notice : '',
              noteCreated: false,
              sourceId: folder.sourceId,
              ...(record.provider || result.provider ? { provider: record.provider || result.provider } : {}),
              ...(record.model || result.model ? { model: record.model || result.model } : {}),
              ...(result.tier ? { tier: result.tier } : {}),
            })
          } else {
            const code = demoResult
              ? 'DEMO_RESULT_REJECTED'
              : typeof result?.code === 'string' && result.code
                ? result.code
                : 'RUN_FAILED'
            const message = demoResult
              ? '轮询拒绝了 demo 回退结果'
              : typeof result?.message === 'string'
                ? result.message
                : '笔记生成失败'
            const attempts = (folderState.failures[bvid]?.attempts ?? 0) + 1
            folderState.failures[bvid] = {
              code,
              attempts,
              nextRetryAt: new Date(nowMs() + retryDelayMs(attempts)).toISOString(),
            }
            failedInFolder += 1
            failed.push({ bvid, code, message })
            // A 412 folded into reason.code or liveAttempt.nodes.*.code still
            // stops the cycle here.
            const stop = demoResult ? null : stopCodeOf(result)
            if (stop) {
              stoppedBy = stop
              noteStop(result)
            }
          }
          folderState.lastResult = {
            noted: notedInFolder,
            skipped: skippedInFolder,
            failed: failedInFolder,
            ...(assessedInFolder > 0 ? { assessed: assessedInFolder } : {}),
          }
          if (!dryRun) writeStateFile()
          if (!stoppedBy) {
            // 2-5s jitter between generations so a burst never looks synthetic.
            const delay = 2000 + Math.floor(random() * 3000)
            await sleep(delay)
          }
        }
        folderState.lastRunAt = isoOf(nowDate())
        folderState.lastResult = {
          noted: notedInFolder,
          skipped: skippedInFolder,
          failed: failedInFolder,
          ...(assessedInFolder > 0 ? { assessed: assessedInFolder } : {}),
        }
        if (!dryRun) writeStateFile()
      }
    } finally {
      running = false
    }

    const finishedAt = isoOf(nowDate())
    let nextRunAt
    if (!dryRun) {
      state.lastCycleAt = finishedAt
      state.lastCycle = {
        folders: processedFolders,
        noted: noted.length,
        skipped: skipped.length,
        failed: failed.length,
        ...(assessed.length > 0 ? { assessed: assessed.length } : {}),
        stoppedBy,
        durationMs: Math.max(0, Date.parse(finishedAt) - startedDate.getTime()),
      }
      // A clean cycle means the cooldown is over; a stopped one keeps it.
      if (!stoppedBy) holdUntilMs = null
      nextRunAt = nextRunAtWithHold()
      state.nextRunAt = nextRunAt
      writeStateFile()
      if (started) reschedule()
    } else {
      nextRunAt = nextRunAtWithHold() ?? state.nextRunAt
    }

    return {
      ok: true,
      dryRun,
      manual,
      refreshed,
      startedAt,
      finishedAt,
      noted,
      assessed,
      planned,
      skipped,
      failed,
      baselineCount,
      baselineSkipped,
      ...(baselineTruncated ? { baselineTruncated: true } : {}),
      ...(reconcile ? { reconcile } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      folderErrors,
      stoppedBy,
      nextRunAt,
    }
  }

  return {
    start,
    dispose,
    getRules,
    setRules,
    getStatus,
    listFolders,
    preview,
    runCycle,
    /** Read-only diagnostics for tests and status output. */
    get paths() {
      return { rules: paths.watchRulesFile, state: paths.watchStateFile }
    },
    get running() {
      return running
    },
    get catchUpScheduledAt() {
      return catchUpAt
    },
  }
}
