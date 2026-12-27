/**
 * dsh-zhiku favourite-folder polling.
 *
 * One watch instance owns two local files (`local/watch-rules.json` and
 * `local/watch-state.json`), the per-folder automatic opt-outs, the per-cycle
 * and per-folder note caps, failure backoff and one automatic timer. It never
 * writes account data and never reads a credential. Scheduled and ordinary
 * manual cycles read the already-synced local indexes; an explicit
 * `refresh:true` is the only path that asks the injected account to refresh
 * those indexes. Every note goes through the orchestrator with
 * `allowDemo:false` so an unattended cycle cannot save the demo fixture.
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
import { AUTHORIZED_ROUTE_CHANGED, EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED } from './model-policy.js'

// Re-exported so existing callers keep one import site for the stop vocabulary.
export { WATCH_STOP_CODES } from './error-codes.js'

export const WATCH_RULES_SCHEMA_VERSION = 2
export const WATCH_STATE_SCHEMA_VERSION = 2
export const WATCH_MAX_PER_RUN = 99
export const WATCH_MIN_INTERVAL_MINUTES = 1
export const WATCH_MAX_INTERVAL_MINUTES = 4320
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
/** Minimum gap between intermediate watch-state.json writes inside runCycle. */
export const WATCH_STATE_FLUSH_INTERVAL_MS = 300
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
  'autoRun',
  'intervalMinutes',
  'mode',
  'folders',
  'newFolderDefault',
  'onboard',
  'maxPerRun',
  'schedule',
  'migrationNotice',
  'updatedAt',
])

// Read-only derived/notice fields cannot be written directly through a patch.
const PATCH_KEYS = new Set([...RULES_KEYS].filter((key) => key !== 'migrationNotice'))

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

/**
 * Default rules. Automatic polling is off (`intervalMinutes:0`). The old
 * `mode` / `newFolderDefault` keys are retained as deprecated read aliases;
 * selection is per folder: only an explicit `autoNote:false` opts out.
 * `schedule` and `enabled` mirror the minute interval for older readers.
 */
export function defaultWatchRules() {
  return {
    schemaVersion: WATCH_RULES_SCHEMA_VERSION,
    enabled: false,
    autoRun: false,
    intervalMinutes: 0,
    mode: 'all',
    folders: {},
    newFolderDefault: 'on',
    onboard: 'mark-seen',
    maxPerRun: 2,
    schedule: null,
    migrationNotice: null,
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
    // Fixed-grid bookkeeping for the automatic timer. Manual runs never write
    // these values; only enabling/changing the interval re-anchors the grid.
    autoGridAt: null,
    autoScheduleMinutes: null,
    holdUntilAt: null,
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
      ...(entry.dead === true ? { dead: true } : {}),
      ...(typeof entry.message === 'string' && entry.message ? { message: entry.message.slice(0, 300) } : {}),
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
  state.autoGridAt =
    typeof value.autoGridAt === 'string' && !Number.isNaN(Date.parse(value.autoGridAt))
      ? value.autoGridAt
      : null
  state.autoScheduleMinutes =
    value.autoScheduleMinutes === null || value.autoScheduleMinutes === undefined
      ? null
      : Number.isInteger(value.autoScheduleMinutes) &&
          value.autoScheduleMinutes >= 0 &&
          value.autoScheduleMinutes <= WATCH_MAX_INTERVAL_MINUTES
        ? value.autoScheduleMinutes
        : null
  state.holdUntilAt =
    typeof value.holdUntilAt === 'string' && !Number.isNaN(Date.parse(value.holdUntilAt))
      ? value.holdUntilAt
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
    if (value.minutes !== undefined) {
      if (
        !Number.isInteger(value.minutes) ||
        value.minutes < WATCH_MIN_INTERVAL_MINUTES ||
        value.minutes > WATCH_MAX_INTERVAL_MINUTES
      ) {
        return invalid(
          'INVALID_SCHEDULE_MINUTES',
          `every 的 minutes 必须是 ${WATCH_MIN_INTERVAL_MINUTES} 到 ${WATCH_MAX_INTERVAL_MINUTES} 的整数`,
        )
      }
      return { ok: true, value: { kind: 'every', minutes: value.minutes } }
    }
    if (!Number.isInteger(value.hours) || value.hours < 1 || value.hours > 168) {
      return invalid('INVALID_SCHEDULE_HOURS', 'every 的 hours 必须是 1 到 168 的整数')
    }
    // Kept as a legacy shape here; resolveLegacyPlan below decides whether it
    // fits the new 1..4320 minute range or must be paused for a user reset.
    return { ok: true, value: { kind: 'every', hours: value.hours } }
  }
  if (value.kind === 'manual') return { ok: true, value: null }
  return invalid('INVALID_SCHEDULE', 'schedule.kind 只接受 daily、every 或 manual')
}

function watchResetNotice(schedule, nowValue) {
  const previousSchedule =
    schedule === null || schedule === undefined ? null : clone(schedule)
  return {
    code: 'WATCH_OLD_SCHEDULE_REQUIRES_RESET',
    message: '旧版固定时刻或超出范围的自动计划无法等价换算，已暂停自动轮询，请重新设置自动运行间隔。',
    previousSchedule,
    detectedAt: isoOf(nowValue),
  }
}

/**
 * Convert the old enabled/schedule pair into the minute interval. A fixed
 * daily wall-clock plan and an interval above the new ceiling are not silently
 * changed: automatic polling stays off and a reset notice is retained.
 */
function resolveLegacyPlan(enabled, schedule, nowValue) {
  if (enabled !== true) return { intervalMinutes: 0, notice: null }
  if (schedule === null || schedule === undefined) {
    return { intervalMinutes: 0, notice: null }
  }
  if (!isPlainObject(schedule)) {
    return { intervalMinutes: 0, notice: watchResetNotice(schedule, nowValue) }
  }
  if (schedule.kind === 'manual') return { intervalMinutes: 0, notice: null }
  if (schedule.kind === 'every') {
    let minutes = null
    if (
      Number.isInteger(schedule.minutes) &&
      schedule.minutes >= WATCH_MIN_INTERVAL_MINUTES &&
      schedule.minutes <= WATCH_MAX_INTERVAL_MINUTES
    ) {
      minutes = schedule.minutes
    } else if (Number.isInteger(schedule.hours)) {
      const converted = schedule.hours * 60
      if (
        schedule.hours >= 1 &&
        schedule.hours <= 168 &&
        converted >= WATCH_MIN_INTERVAL_MINUTES &&
        converted <= WATCH_MAX_INTERVAL_MINUTES
      ) {
        minutes = converted
      }
    }
    if (minutes !== null) return { intervalMinutes: minutes, notice: null }
  }
  return { intervalMinutes: 0, notice: watchResetNotice(schedule, nowValue) }
}

const MIGRATION_NOTICE_KEYS = new Set([
  'code',
  'message',
  'previousSchedule',
  'detectedAt',
])

function normalizeMigrationNotice(value) {
  if (value === null || value === undefined) return { ok: true, notice: null }
  if (!isPlainObject(value)) return { ok: false }
  for (const key of Object.keys(value)) {
    if (!MIGRATION_NOTICE_KEYS.has(key)) return { ok: false }
  }
  if (value.code !== 'WATCH_OLD_SCHEDULE_REQUIRES_RESET') return { ok: false }
  return {
    ok: true,
    notice: {
      code: value.code,
      message:
        typeof value.message === 'string' && value.message
          ? value.message
          : watchResetNotice(null, new Date(0)).message,
      previousSchedule:
        value.previousSchedule === null || value.previousSchedule === undefined
          ? null
          : clone(value.previousSchedule),
      detectedAt:
        typeof value.detectedAt === 'string' && !Number.isNaN(Date.parse(value.detectedAt))
          ? value.detectedAt
          : new Date(0).toISOString(),
    },
  }
}

function mergeFolders(current, patch, { allowEmpty = false } = {}) {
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
    if (value.autoNote !== undefined && typeof value.autoNote !== 'boolean') {
      return invalid('INVALID_FOLDER_RULE', `folders.${key}.autoNote 必须是布尔值`)
    }
    if (
      value.maxPerRun !== undefined &&
      (!Number.isInteger(value.maxPerRun) ||
        value.maxPerRun < 1 ||
        value.maxPerRun > WATCH_MAX_PER_RUN)
    ) {
      return invalid(
        'INVALID_FOLDER_MAX',
        `folders.${key}.maxPerRun 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`,
      )
    }
    if (value.autoNote === undefined && value.maxPerRun === undefined) {
      if (allowEmpty) continue
      return invalid('INVALID_FOLDER_RULE', `folders.${key} 至少需要 autoNote 或 maxPerRun`)
    }
    const base = isPlainObject(current[key]) ? { ...current[key] } : {}
    if (value.autoNote !== undefined) base.autoNote = value.autoNote
    else if (typeof base.autoNote !== 'boolean') base.autoNote = true
    if (value.maxPerRun !== undefined) base.maxPerRun = value.maxPerRun
    merged[key] = base
  }
  return { ok: true, value: merged }
}

function isCanonicalSchedule(schedule, intervalMinutes) {
  if (intervalMinutes === 0) return schedule === null
  return (
    isPlainObject(schedule) &&
    schedule.kind === 'every' &&
    schedule.minutes === intervalMinutes &&
    Object.keys(schedule).length === 2
  )
}

/**
 * Validate a stored rules value and migrate the v1 schedule. Returns a plain
 * outcome so applyWatchRulesPatch can reuse the exact same normalisation.
 */
function normalizeRulesValue(value, nowValue) {
  if (!isPlainObject(value)) return invalid('INVALID_RULES', 'rules 必须是对象')
  for (const key of Object.keys(value)) {
    if (!RULES_KEYS.has(key)) return invalid('UNKNOWN_RULE_KEY', `未知规则字段：${key}`)
  }
  const version = value.schemaVersion
  if (version !== undefined && version !== 1 && version !== WATCH_RULES_SCHEMA_VERSION) {
    return invalid('INVALID_SCHEMA_VERSION', `schemaVersion 必须是 ${WATCH_RULES_SCHEMA_VERSION}`)
  }
  const next = defaultWatchRules()
  if (value.mode !== undefined) {
    if (value.mode !== 'allowlist' && value.mode !== 'all') {
      return invalid('INVALID_MODE', "mode 只接受 'allowlist' 或 'all'")
    }
    next.mode = value.mode
  }
  if (value.newFolderDefault !== undefined) {
    if (value.newFolderDefault !== 'off' && value.newFolderDefault !== 'on') {
      return invalid('INVALID_NEW_FOLDER_DEFAULT', "newFolderDefault 只接受 'off' 或 'on'")
    }
    next.newFolderDefault = value.newFolderDefault
  }
  if (value.onboard !== undefined) {
    if (value.onboard !== 'mark-seen') {
      return invalid('INVALID_ONBOARD', "onboard 只接受 'mark-seen'")
    }
    next.onboard = value.onboard
  }
  if (value.maxPerRun !== undefined) {
    if (
      !Number.isInteger(value.maxPerRun) ||
      value.maxPerRun < 1 ||
      value.maxPerRun > WATCH_MAX_PER_RUN
    ) {
      return invalid(
        'INVALID_MAX_PER_RUN',
        `maxPerRun 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`,
      )
    }
    next.maxPerRun = value.maxPerRun
  }
  if (value.folders !== undefined) {
    const folders = mergeFolders({}, value.folders, { allowEmpty: true })
    if (!folders.ok) return folders
    next.folders = folders.value
  }
  if (value.updatedAt !== undefined) {
    if (value.updatedAt === null) next.updatedAt = null
    else if (typeof value.updatedAt !== 'string' || Number.isNaN(Date.parse(value.updatedAt))) {
      return invalid('INVALID_UPDATED_AT', 'updatedAt 必须是 ISO 时间')
    } else next.updatedAt = value.updatedAt
  }

  const suppliedNotice = normalizeMigrationNotice(value.migrationNotice)
  if (!suppliedNotice.ok) return invalid('INVALID_MIGRATION_NOTICE', 'migrationNotice 不合法')

  const hasInterval = value.intervalMinutes !== undefined && value.intervalMinutes !== null
  let intervalMinutes = 0
  let notice = null
  if (hasInterval) {
    if (
      !Number.isInteger(value.intervalMinutes) ||
      value.intervalMinutes < 0 ||
      value.intervalMinutes > WATCH_MAX_INTERVAL_MINUTES
    ) {
      return invalid(
        'INVALID_INTERVAL',
        `intervalMinutes 必须是 0（关）或 1 到 ${WATCH_MAX_INTERVAL_MINUTES} 的整数`,
      )
    }
    intervalMinutes = value.intervalMinutes
    const active = intervalMinutes > 0
    if (value.enabled !== undefined && value.enabled !== active) {
      return invalid('INVALID_ENABLED', 'enabled 与 intervalMinutes 不一致')
    }
    if (value.autoRun !== undefined && value.autoRun !== active) {
      return invalid('INVALID_AUTO_RUN', 'autoRun 与 intervalMinutes 不一致')
    }
    if (value.schedule !== undefined && !isCanonicalSchedule(value.schedule, intervalMinutes)) {
      return invalid('INVALID_SCHEDULE', 'schedule 与 intervalMinutes 不一致')
    }
    notice = active ? null : suppliedNotice.notice ?? null
  } else {
    const autoRun = value.autoRun === undefined ? undefined : value.autoRun
    if (autoRun !== undefined && typeof autoRun !== 'boolean') {
      return invalid('INVALID_AUTO_RUN', 'autoRun 必须是布尔值')
    }
    let enabled = value.enabled
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return invalid('INVALID_ENABLED', 'enabled 必须是布尔值')
    }
    if (enabled === undefined) enabled = autoRun === true
    if (autoRun !== undefined && autoRun !== true && enabled === true) {
      return invalid('INVALID_AUTO_RUN', 'autoRun 与 enabled 不一致')
    }
    let schedule = null
    if (value.schedule !== undefined) {
      const normalized = normalizeSchedule(value.schedule)
      if (normalized.ok) {
        schedule = normalized.value
      } else {
        // Patches reject an invalid schedule, but an old stored plan must not be
        // silently thrown away: keep its raw shape for the reset notice and
        // leave automatic polling paused until the user chooses an interval.
        schedule = value.schedule
      }
    }
    const resolved = resolveLegacyPlan(enabled === true, schedule, nowValue)
    intervalMinutes = resolved.intervalMinutes
    notice = resolved.notice ?? suppliedNotice.notice ?? null
  }
  next.intervalMinutes = intervalMinutes
  next.enabled = intervalMinutes > 0
  next.autoRun = intervalMinutes > 0
  next.schedule = intervalMinutes > 0 ? { kind: 'every', minutes: intervalMinutes } : null
  next.migrationNotice = notice
  next.schemaVersion = WATCH_RULES_SCHEMA_VERSION
  return { ok: true, rules: next }
}

/**
 * Validate and deep-merge one rules patch. Canonical callers send
 * `intervalMinutes` (0 off, 1..4320 on), `maxPerRun` (1..99) and per-folder
 * partial rules. The legacy `enabled`/`schedule` pair is still accepted and
 * converted, but never decides selection; `mode`/`newFolderDefault` are
 * stored only as deprecated aliases.
 */
export function applyWatchRulesPatch(currentInput, patch, now = () => new Date()) {
  const nowValue = typeof now === 'function' ? now() : now
  if (!isPlainObject(patch)) return invalid('INVALID_PATCH', 'patch 必须是对象')
  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.has(key)) return invalid('UNKNOWN_RULE_KEY', `未知规则字段：${key}`)
  }
  if (
    patch.schemaVersion !== undefined &&
    patch.schemaVersion !== 1 &&
    patch.schemaVersion !== WATCH_RULES_SCHEMA_VERSION
  ) {
    return invalid('INVALID_SCHEMA_VERSION', `schemaVersion 必须是 ${WATCH_RULES_SCHEMA_VERSION}`)
  }
  const baseResult = normalizeRulesValue(
    isPlainObject(currentInput) ? currentInput : defaultWatchRules(),
    nowValue,
  )
  if (!baseResult.ok) return baseResult
  const next = clone(baseResult.rules)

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
  if (patch.onboard !== undefined && patch.onboard !== 'mark-seen') {
    return invalid('INVALID_ONBOARD', "onboard 只接受 'mark-seen'")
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

  // Validate booleans before resolving the plan. A single request can be
  // rejected cleanly without changing any state.
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
    return invalid('INVALID_ENABLED', 'enabled 必须是布尔值')
  }
  if (patch.autoRun !== undefined && typeof patch.autoRun !== 'boolean') {
    return invalid('INVALID_AUTO_RUN', 'autoRun 必须是布尔值')
  }
  let patchSchedule
  if (patch.schedule !== undefined) {
    const schedule = normalizeSchedule(patch.schedule)
    if (!schedule.ok) return schedule
    patchSchedule = schedule.value
  }
  const hasInterval = patch.intervalMinutes !== undefined
  if (hasInterval) {
    if (
      !Number.isInteger(patch.intervalMinutes) ||
      patch.intervalMinutes < 0 ||
      patch.intervalMinutes > WATCH_MAX_INTERVAL_MINUTES
    ) {
      return invalid(
        'INVALID_INTERVAL',
        `intervalMinutes 必须是 0（关）或 1 到 ${WATCH_MAX_INTERVAL_MINUTES} 的整数`,
      )
    }
    const active = patch.intervalMinutes > 0
    if (patch.enabled !== undefined && patch.enabled !== active) {
      return invalid('INVALID_ENABLED', 'enabled 与 intervalMinutes 不一致')
    }
    if (patch.autoRun !== undefined && patch.autoRun !== active) {
      return invalid('INVALID_AUTO_RUN', 'autoRun 与 intervalMinutes 不一致')
    }
    if (patch.schedule !== undefined && !isCanonicalSchedule(patchSchedule, patch.intervalMinutes)) {
      return invalid('CONFLICTING_SCHEDULE', '请只使用 intervalMinutes，不要同时提交旧计划')
    }
    next.intervalMinutes = patch.intervalMinutes
    next.enabled = active
    next.autoRun = active
    next.schedule = active ? { kind: 'every', minutes: patch.intervalMinutes } : null
    next.migrationNotice = null
  } else if (patch.autoRun !== undefined) {
    if (patch.autoRun === true && next.intervalMinutes <= 0) {
      return invalid(
        'INTERVAL_REQUIRED',
        `开启自动轮询需要设置 intervalMinutes（1 到 ${WATCH_MAX_INTERVAL_MINUTES}）`,
      )
    }
    if (patch.enabled !== undefined && patch.enabled !== patch.autoRun) {
      return invalid('INVALID_ENABLED', 'enabled 与 autoRun 不一致')
    }
    if (patch.schedule !== undefined && patch.schedule !== null) {
      return invalid('CONFLICTING_SCHEDULE', '请只使用 intervalMinutes，不要同时提交旧计划')
    }
    const active = patch.autoRun && next.intervalMinutes > 0
    next.enabled = active
    next.autoRun = active
    next.schedule = active ? { kind: 'every', minutes: next.intervalMinutes } : null
    if (patch.autoRun === false) next.intervalMinutes = 0
    next.migrationNotice = null
  } else if (patch.enabled !== undefined || patch.schedule !== undefined) {
    const effectiveEnabled = patch.enabled !== undefined ? patch.enabled : next.enabled
    const effectiveSchedule =
      patch.schedule !== undefined
        ? patchSchedule
        : next.intervalMinutes > 0
          ? { kind: 'every', minutes: next.intervalMinutes }
          : null
    const resolved = resolveLegacyPlan(effectiveEnabled, effectiveSchedule, nowValue)
    next.intervalMinutes = resolved.intervalMinutes
    next.enabled = resolved.intervalMinutes > 0
    next.autoRun = resolved.intervalMinutes > 0
    next.schedule =
      resolved.intervalMinutes > 0 ? { kind: 'every', minutes: resolved.intervalMinutes } : null
    next.migrationNotice = resolved.notice ?? null
  }

  if (patch.folders !== undefined) {
    const folders = mergeFolders(next.folders, patch.folders)
    if (!folders.ok) return folders
    next.folders = folders.value
  }
  if (patch.updatedAt !== undefined) {
    if (patch.updatedAt === null) next.updatedAt = null
    else if (typeof patch.updatedAt !== 'string' || Number.isNaN(Date.parse(patch.updatedAt))) {
      return invalid('INVALID_UPDATED_AT', 'updatedAt 必须是 ISO 时间')
    } else next.updatedAt = patch.updatedAt
  } else if (Object.keys(patch).length === 0 && isPlainObject(currentInput)) {
    // Re-reading an already canonical object through the patch path should not
    // stamp a new edit time.
    next.updatedAt = baseResult.rules.updatedAt
  } else {
    next.updatedAt = isoOf(nowValue)
  }
  next.schemaVersion = WATCH_RULES_SCHEMA_VERSION
  return { ok: true, rules: next }
}

/** Normalise a rules file, migrating v1 plans conservatively. */
export function normalizeWatchRules(value, now = () => new Date()) {
  if (!isPlainObject(value)) return null
  const nowValue = typeof now === 'function' ? now() : now
  const result = normalizeRulesValue(value, nowValue)
  return result.ok ? result.rules : null
}

// ---------------------------------------------------------------------------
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

/**
 * First future point on the fixed grid after `now`. When `plannedAt` is
 * already in the future it is kept unchanged. This is the only arithmetic the
 * automatic timer uses, so a late/long run coalesces missed slots instead of
 * shifting the grid to its completion time.
 */
export function advanceFixedGrid(plannedAt, intervalMinutes, nowValue = new Date()) {
  if (
    !Number.isInteger(intervalMinutes) ||
    intervalMinutes < WATCH_MIN_INTERVAL_MINUTES ||
    intervalMinutes > WATCH_MAX_INTERVAL_MINUTES
  ) {
    return null
  }
  const planned = new Date(plannedAt).getTime()
  const now = toDate(nowValue).getTime()
  if (!Number.isFinite(planned)) return null
  const step = intervalMinutes * 60 * 1000
  let next = planned
  if (next <= now) next += (Math.floor((now - next) / step) + 1) * step
  return new Date(next).toISOString()
}

/**
 * Next run for canonical rules (or a legacy shape converted on the fly), or
 * null when automatic polling is off / an old daily plan was paused.
 */
export function nextRunAtFor(rules, nowValue = new Date()) {
  if (!isPlainObject(rules)) return null
  const now = toDate(nowValue)
  const normalized = normalizeRulesValue(rules, now)
  if (!normalized.ok || normalized.rules.intervalMinutes <= 0) return null
  return new Date(now.getTime() + normalized.rules.intervalMinutes * 60 * 1000).toISOString()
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

/**
 * Automatic selection is per folder and default-on: only an explicit
 * `autoNote:false` opts out. The legacy global mode/newFolderDefault values do
 * not take part. Manual cycles ignore even an explicit opt-out.
 */
function selectedFolder(rules, sourceId, rule) {
  const folderRule = isPlainObject(rule) ? rule : null
  return folderRule?.autoNote !== false
}

/**
 * Effective automatic-polling selection for one folder (or one `fav_<id>`).
 * Missing rules mean selected; only an explicit `autoNote:false` opts out.
 * Exposed so workspace visibility and Agent status use the exact same rule as
 * the scheduler instead of re-implementing the default.
 */
export function isWatchFolderSelected(rules, sourceId, folderRule) {
  const key = normalizeFolderId(sourceId)
  if (!key) return false
  const rule = folderRule !== undefined
    ? folderRule
    : isPlainObject(rules?.folders) && isPlainObject(rules.folders[key])
      ? rules.folders[key]
      : null
  return selectedFolder(rules, key, rule)
}

/**
 * Plain list of the saved selection the settings page, the sidebars and the
 * Agent all read. `selected`/`unselected` carry both the stable sourceId and
 * the local collection id (fav_<id>) plus the display title, so an Agent can
 * answer "which favourites are ticked?" without taking screenshots.
 */
export function watchSelectionSummary(rules, folders) {
  const rows = []
  for (const raw of Array.isArray(folders) ? folders : []) {
    if (!isPlainObject(raw)) continue
    const sourceId = normalizeFolderId(raw.sourceId ?? raw.id)
    if (!sourceId) continue
    const id = typeof raw.id === 'string' && /^fav_[1-9]\d{0,19}$/.test(raw.id)
      ? raw.id
      : 'fav_' + sourceId
    const title = typeof raw.title === 'string' && raw.title ? raw.title : sourceId
    const selected = typeof raw.selected === 'boolean'
      ? raw.selected
      : typeof raw.autoNote === 'boolean'
        ? raw.autoNote
        : isWatchFolderSelected(rules, sourceId)
    rows.push({ id, sourceId, title, selected })
  }
  const selected = rows.filter((row) => row.selected).map(({ id, sourceId, title }) => ({ id, sourceId, title }))
  const unselected = rows.filter((row) => !row.selected).map(({ id, sourceId, title }) => ({ id, sourceId, title }))
  return {
    saved: true,
    complete: true,
    source: 'watch-rules',
    revision: typeof rules?.updatedAt === 'string' ? rules.updatedAt : null,
    totalCount: rows.length,
    selectedCount: selected.length,
    unselectedCount: unselected.length,
    allSelected: rows.length > 0 && unselected.length === 0,
    selected,
    unselected,
    folders: rows,
  }
}

/**
 * Aggregate watch skip rows into `{ total, byReason }`. Pure; missing or blank
 * reasons fall back to `'UNKNOWN'`. Keys are inserted in deterministic order:
 * count descending, then codepoint-ascending reason for ties.
 */
export function summarizeWatchSkips(skips) {
  const rows = Array.isArray(skips) ? skips : []
  const counts = new Map()
  for (const row of rows) {
    const reason =
      row && typeof row.reason === 'string' && row.reason.trim()
        ? row.reason.trim()
        : 'UNKNOWN'
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  const ordered = [...counts.entries()].sort((a, b) =>
    b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const byReason = {}
  for (const [reason, count] of ordered) {
    Object.defineProperty(byReason, reason, {
      value: count,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return { total: rows.length, byReason }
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
  const manual = input.manual === true
  const sourceId = typeof input.sourceId === 'string' ? input.sourceId : ''
  const folderState = normalizeFolderState(input.folderState)
  const noted =
    input.notedBvids instanceof Set ? input.notedBvids : new Set(uniqueStrings(input.notedBvids))
  const collectedAt = Number.isFinite(input.collectedAt) ? input.collectedAt : 0
  const entries = uniqueEntries(input.entries)
  const known = new Set(folderState.knownBvids)
  const selected = manual || selectedFolder(rules, sourceId, rule)
  const initialized = folderState.initialized === true
  // Only an automatic cycle records a baseline. A manual run never consumes or
  // initialises that state; note-store and known-BVID dedupe still apply.
  const baseline = !manual && selected && !initialized && input.backfill !== true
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
      if (input.forceRetry !== true && folderState.failures[entry.bvid]?.dead === true) {
        if (selected) skips.push({ bvid: entry.bvid, reason: 'DEAD_LETTER' })
        continue
      }
      if (input.forceRetry !== true && failurePending(folderState.failures[entry.bvid], collectedAt)) {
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
  const manual = input.manual === true
  const reserved = new Set()
  const folders = []
  let remaining = limit
  let totalNew = 0
  let totalBaseline = 0
  let totalBacklog = 0
  let totalRetryPending = 0

  for (const folder of Array.isArray(input.folders) ? input.folders : []) {
    const base = planWatchFolder({ ...folder, rules, backfill, manual, collectedAt, forceRetry: input.forceRetry === true })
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
  const { store, account, orchestrator, paths } = options
  const watchConfig = isPlainObject(options.config) ? options.config : {}
  const watchDefaultConcurrency = options.concurrency
  const collectionFilter = typeof options.collectionFilter === 'function' ? options.collectionFilter : null
  const noteLifecycle = options.noteLifecycle && typeof options.noteLifecycle.suppressedBvids === 'function' ? options.noteLifecycle : null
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
  // Between-item pacing must not delay cancellation: when the caller's tool
  // signal aborts, resolve the pause immediately so the cycle can release its
  // run lock and persist partial progress instead of lingering as an orphan.
  function sleepUnlessAborted(ms, signal) {
    if (!signal || typeof signal.addEventListener !== 'function') return sleep(ms)
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        try { signal.removeEventListener('abort', finish) } catch { /* ignore */ }
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
      Promise.resolve(sleep(ms)).then(finish, finish)
    })
  }
  const random = typeof options.random === 'function' ? options.random : Math.random
  const logger = isPlainObject(options.logger) ? options.logger : null
  // Timer injection keeps scheduled-grid tests deterministic without waiting
  // real minutes. Production uses the ordinary global functions.
  const setTimer =
    typeof options.setTimeout === 'function'
      ? options.setTimeout
      : (callback, milliseconds) => setTimeout(callback, milliseconds)
  const clearTimerHandle =
    typeof options.clearTimeout === 'function'
      ? options.clearTimeout
      : (handle) => clearTimeout(handle)

  let rules = defaultWatchRules()
  let state = defaultWatchState()
  let started = false
  let disposed = false
  let running = false
  let activeKind = null
  let pendingAuto = false
  let inRunCycle = false
  let runCycleDryRun = false
  let lastStateWriteAt = 0
  let timer = null
  let catchUpAt = null
  // Server-side cooldown (epoch ms) written by a stop; it only ever delays a run.
  let holdUntilMs = null
  // BVIDs currently owned by non-terminal async batch jobs (F1):
  // Map<bvid, Set<ownerToken>> so overlapping batches never release each
  // other's reservation early. Ordinary runCycle passes skip reserved BVIDs.
  const batchReservedOwners = new Map()
  // Real batch outcomes that finish while a dryRun cycle holds inRunCycle are
  // queued here and replayed in runCycle's finally (never silently dropped).
  let pendingBatchOutcomes = []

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
    // Persist the conservative v1 -> v2 conversion once so the reset notice
    // and the minute interval survive the next restart instead of being
    // re-derived (or mistaken for a user-edited interval).
    const needsMigration =
      result.data.schemaVersion !== WATCH_RULES_SCHEMA_VERSION ||
      !Object.hasOwn(result.data, 'intervalMinutes') ||
      !Object.hasOwn(result.data, 'autoRun')
    if (needsMigration) {
      try {
        safeJsonWrite(paths.watchRulesFile, normalized)
      } catch (cause) {
        warn(`watch: rules migration could not be persisted (${messageOf(cause)})`)
      }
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

  function writeStateFile({ force = false } = {}) {
    if (disposed) return
    if (inRunCycle) {
      // dryRun never persists polling state, even when a helper asks to write.
      if (runCycleDryRun) return
      const nowMs = Date.now()
      if (!force && nowMs - lastStateWriteAt < WATCH_STATE_FLUSH_INTERVAL_MS) return
      safeJsonWrite(paths.watchStateFile, state)
      lastStateWriteAt = nowMs
      return
    }
    safeJsonWrite(paths.watchStateFile, state)
    lastStateWriteAt = Date.now()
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
    if (timer !== null) {
      clearTimerHandle(timer)
      timer = null
    }
  }

  function autoEnabled() {
    return Number.isInteger(rules.intervalMinutes) && rules.intervalMinutes > 0
  }

  function intervalMs() {
    return (autoEnabled() ? rules.intervalMinutes : 0) * 60 * 1000
  }

  function parseStamp(value) {
    if (typeof value !== 'string' || !value) return null
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  function scheduleAt(timestamp, catchUp = false) {
    clearTimer()
    if (disposed || !started || !autoEnabled()) return
    const delay = Math.max(0, Date.parse(timestamp) - nowMs())
    catchUpAt = catchUp ? timestamp : null
    let fired = false
    const handle = setTimer(() => {
      if (fired) return
      fired = true
      timer = null
      void onTimer(catchUp)
    }, delay)
    if (handle && typeof handle.unref === 'function') handle.unref()
    timer = handle
  }

  function activeHold() {
    if (holdUntilMs === null && started) {
      const persisted = parseStamp(state.holdUntilAt)
      if (persisted !== null && persisted > nowMs()) holdUntilMs = persisted
    }
    if (holdUntilMs === null) return null
    if (holdUntilMs <= nowMs()) {
      holdUntilMs = null
      state.holdUntilAt = null
      return null
    }
    return holdUntilMs
  }

  /**
   * Target for the next automatic attempt. The grid is fixed; a stop may push
   * the attempt later, but never changes the grid and a manual cycle never
   * touches either value.
   */
  function computeTarget() {
    const hold = activeHold()
    let grid = null
    if (autoEnabled()) {
      grid = parseStamp(state.autoGridAt)
      if (grid === null) {
        grid = nowMs() + intervalMs()
        state.autoGridAt = new Date(grid).toISOString()
        state.autoScheduleMinutes = rules.intervalMinutes
      }
    }
    let target = grid
    if (hold !== null) target = target === null ? hold : Math.max(target, hold)
    return { grid, hold, target }
  }

  function persistPlanTarget() {
    if (!autoEnabled()) {
      pendingAuto = false
      const hold = activeHold()
      state.nextRunAt = hold === null ? null : new Date(hold).toISOString()
      return state.nextRunAt
    }
    const { grid, hold, target } = computeTarget()
    // A queued attempt is already due; a cooldown only delays it until the hold
    // deadline, even when that deadline is earlier than the next regular grid
    // slot (which stays untouched).
    const planned = pendingAuto && hold !== null ? hold : target
    state.nextRunAt = planned === null ? null : new Date(planned).toISOString()
    void grid
    return state.nextRunAt
  }

  function armTimer() {
    clearTimer()
    if (disposed || !started) return state.nextRunAt
    const next = persistPlanTarget()
    try {
      writeStateFile()
    } catch (cause) {
      warn(`watch: state write failed while arming timer (${messageOf(cause)})`)
    }
    if (!autoEnabled() || next === null) return next
    const { grid } = computeTarget()
    scheduleAt(next, grid !== null && grid <= nowMs())
    return next
  }

  function reschedule() {
    if (disposed || !started) return
    if (pendingAuto && autoEnabled()) {
      const hold = activeHold()
      if (hold === null) {
        // At most one extra automatic cycle: a tick during a running cycle sets
        // pendingAuto, and further ticks keep it merely true. The regular next
        // grid remains armed while this coalesced cycle runs.
        pendingAuto = false
        armTimer()
        queueMicrotask(() => {
          if (disposed || !started || !autoEnabled()) return
          if (running) {
            pendingAuto = true
            return
          }
          void startScheduled('schedule')
        })
        return
      }
    }
    armTimer()
  }

  async function startScheduled(trigger) {
    try {
      await runCycle({ manual: false, trigger })
    } catch (cause) {
      warn(`watch: scheduled cycle failed (${messageOf(cause)})`)
      if (started && !disposed && !running) armTimer()
    }
  }

  /**
   * Consume one due automatic tick. The grid advances from its previous point
   * at the moment of the tick, not when the cycle finishes. If a manual or
   * automatic cycle is still running the tick only marks one pending run; the
   * regular next grid is still armed independently.
   */
  async function onTimer(isCatchUp) {
    if (disposed || !started || !autoEnabled()) return
    catchUpAt = null
    const now = nowMs()
    const previous =
      parseStamp(state.autoGridAt) ?? new Date(now - intervalMs()).toISOString()
    const advanced = advanceFixedGrid(new Date(previous).toISOString(), rules.intervalMinutes, new Date(now))
    state.autoGridAt = advanced ?? new Date(now + intervalMs()).toISOString()
    state.autoScheduleMinutes = rules.intervalMinutes
    // Arm the following grid before doing any work so a long run cannot make
    // the timer forget its cadence.
    armTimer()
    if (running) {
      pendingAuto = true
      try {
        writeStateFile({ force: true })
      } catch (cause) {
        warn(`watch: state write failed while coalescing tick (${messageOf(cause)})`)
      }
      return
    }
    pendingAuto = false
    await startScheduled(isCatchUp ? 'catch-up' : 'schedule')
  }

  /**
   * Record one stop: remember the wait the transport asked for. It only ever
   * delays the next attempt; neither the fixed grid nor manual runs move it.
   */
  function noteStop(source) {
    const delay = stopDelayMs(source, nowMs())
    if (delay > 0) {
      holdUntilMs = nowMs() + delay
      state.holdUntilAt = new Date(holdUntilMs).toISOString()
    }
    return delay
  }

  function start() {
    if (started) return getStatus()
    rules = readRulesFile()
    state = readStateFile()
    started = true
    pendingAuto = false
    activeKind = null
    catchUpAt = null
    holdUntilMs = parseStamp(state.holdUntilAt)
    activeHold()
    if (autoEnabled()) {
      let grid = parseStamp(state.autoGridAt)
      const storedMinutes = state.autoScheduleMinutes
      // The persisted cadence differs from the saved rules: the user changed
      // the interval while the service was stopped. Re-anchor from now instead
      // of firing on the old cadence. Legacy state (no recorded cadence) keeps
      // its planned slot for one-time continuity.
      if (storedMinutes !== null && storedMinutes !== rules.intervalMinutes) {
        grid = null
      }
      if (storedMinutes !== rules.intervalMinutes || grid === null) {
        // One-time continuity for pre-v2 state: its nextRunAt was the planned
        // slot. Otherwise a changed interval while the process was stopped is
        // an explicit new schedule anchored from now.
        if (storedMinutes === null && grid === null) {
          const legacyNext = parseStamp(state.nextRunAt)
          if (legacyNext !== null) grid = legacyNext
        }
        if (grid === null) grid = nowMs() + intervalMs()
        state.autoGridAt = new Date(grid).toISOString()
        state.autoScheduleMinutes = rules.intervalMinutes
      }
      const hold = activeHold()
      let target = grid
      if (hold !== null) target = Math.max(target, hold)
      if (target <= nowMs()) {
        // Missed slots coalesce into one catch-up attempt shortly after start.
        target = nowMs() + WATCH_CATCH_UP_DELAY_MS
        if (hold !== null) target = Math.max(target, hold)
      }
      state.nextRunAt = new Date(target).toISOString()
      try {
        writeStateFile()
      } catch (cause) {
        warn(`watch: start state write failed (${messageOf(cause)})`)
      }
      const catchUp = grid <= nowMs()
      scheduleAt(state.nextRunAt, catchUp)
    } else {
      state.autoGridAt = null
      state.autoScheduleMinutes = 0
      const hold = activeHold()
      state.nextRunAt = hold === null ? null : new Date(hold).toISOString()
      try {
        writeStateFile()
      } catch (cause) {
        warn(`watch: start state write failed (${messageOf(cause)})`)
      }
      clearTimer()
    }
    return getStatus()
  }

  function dispose() {
    disposed = true
    started = false
    pendingAuto = false
    batchReservedOwners.clear()
    pendingBatchOutcomes = []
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
    const intervalChanged = previous.intervalMinutes !== result.rules.intervalMinutes
    const foldersChanged = JSON.stringify(previous.folders) !== JSON.stringify(result.rules.folders)
    rules = result.rules
    try {
      writeRulesFile()
    } catch (cause) {
      rules = previous
      return invalid('RULES_WRITE_FAILED', messageOf(cause))
    }
    if (intervalChanged) {
      // Only changing the automatic cadence (including on/off) re-anchors the
      // grid and clears an old cooldown. Saving checkboxes/caps does not move
      // nextRunAt and does not reset the timer.
      pendingAuto = false
      holdUntilMs = null
      state.holdUntilAt = null
      catchUpAt = null
      if (autoEnabled()) {
        state.autoGridAt = new Date(nowMs() + intervalMs()).toISOString()
        state.autoScheduleMinutes = rules.intervalMinutes
      } else {
        state.autoGridAt = null
        state.autoScheduleMinutes = 0
      }
    }
    let next = null
    if (started) {
      next = armTimer()
    } else {
      next = persistPlanTarget()
    }
    try {
      writeStateFile()
    } catch (cause) {
      warn(`watch: state write failed after setRules (${messageOf(cause)})`)
    }
    return {
      ok: true,
      rules: clone(rules),
      nextRunAt: next,
      intervalChanged,
      foldersChanged,
    }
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
      if (collectionFilter && Array.isArray(collections)) {
        collections = collections.filter((row) => collectionFilter(row))
      }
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

  function folderRowsView() {
    const inputs = folderInputs()
    if (!inputs.ok) {
      return {
        ok: false,
        rows: [],
        warning: { code: inputs.code, message: inputs.message },
      }
    }
    return {
      ok: true,
      rows: inputs.rows.map((row) => ({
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
      })),
    }
  }

  function folderRows() {
    return folderRowsView().rows
  }

  function getStatus(options = {}) {
    if (!started && !running) {
      rules = readRulesFile()
      state = readStateFile()
    }
    let nextRunAt = state.nextRunAt
    if (!autoEnabled()) {
      const hold = activeHold()
      nextRunAt = hold === null ? null : new Date(hold).toISOString()
    }
    const view = folderRowsView()
    const visibleFolders = view.rows
    const selection = watchSelectionSummary(rules, visibleFolders)
    selection.complete = view.ok === true
    if (!view.ok) selection.warning = view.warning
    const status = {
      ok: true,
      enabled: autoEnabled(),
      autoRun: autoEnabled(),
      intervalMinutes: rules.intervalMinutes,
      migrationNotice: rules.migrationNotice ?? null,
      running,
      manualRunning: running && activeKind === 'manual',
      autoRunning: running && activeKind === 'auto',
      pendingAuto: pendingAuto === true,
      nextRunAt,
      autoGridAt: state.autoGridAt,
      lastCycleAt: state.lastCycleAt,
      lastRunAt: state.lastCycleAt,
      lastCycle: state.lastCycle,
      rules: clone(rules),
      folders: visibleFolders,
      selection,
    }
    if (options && options.selectionOnly === true) {
      const {
        migrationNotice: _migrationNotice,
        autoGridAt: _autoGridAt,
        rules: _rules,
        folders: _folders,
        ...light
      } = status
      return light
    }
    return status
  }

  async function listFolders({ refresh = false } = {}) {
    if (!started && !running) {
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
      enabled: autoEnabled(),
      autoRun: autoEnabled(),
      intervalMinutes: rules.intervalMinutes,
      migrationNotice: rules.migrationNotice ?? null,
      rules: clone(rules),
      folders,
      refreshed,
      nextRunAt: state.nextRunAt,
      ...(syncErrors.length > 0 ? { syncErrors } : {}),
      ...(stoppedBy ? { stoppedBy } : {}),
    }
  }

  function selectFolders({ folderIds, mode, manual = false } = {}) {
    let backfill = false
    if (mode === 'backfill') backfill = true
    else if (
      mode !== undefined &&
      mode !== null &&
      mode !== 'auto' &&
      mode !== 'allowlist' &&
      mode !== 'all'
    ) {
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
      if (!manual) {
        keys = keys.filter((key) =>
          selectedFor(key, isPlainObject(rules.folders[key]) ? rules.folders[key] : null),
        )
      }
    } else {
      let collections = []
      try {
        collections = typeof store.listCollections === 'function' ? store.listCollections() : []
      } catch (cause) {
        return invalid('COLLECTIONS_READ_FAILED', messageOf(cause))
      }
      const allKeys = []
      for (const collection of Array.isArray(collections) ? collections : []) {
        if (collectionFilter && !collectionFilter(collection)) continue
        const key = typeof collection?.id === 'string' ? normalizeFolderId(collection.id) : null
        if (key && !allKeys.includes(key)) allKeys.push(key)
      }
      // A manual immediate run ignores the per-folder opt-out completely and
      // uses every local collection. An automatic plan uses every collection
      // except those whose stable sourceId carries an explicit autoNote:false.
      keys = manual
        ? allKeys
        : allKeys.filter((key) =>
            selectedFor(key, isPlainObject(rules.folders[key]) ? rules.folders[key] : null),
          )
    }
    return {
      ok: true,
      backfill,
      manual,
      folders: keys.map((key) => ({
        sourceId: key,
        id: `fav_${key}`,
        rule: isPlainObject(rules.folders[key]) ? rules.folders[key] : null,
      })),
    }
  }


  async function preview({ folderIds, refresh = false, limit, mode, manual = false } = {}) {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > WATCH_MAX_PER_RUN)) {
      return invalid('INVALID_LIMIT', `limit 必须是 1 到 ${WATCH_MAX_PER_RUN} 的整数`)
    }
    if (mode !== undefined && mode !== null && mode !== 'auto' && mode !== 'backfill') {
      return invalid('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'")
    }
    if (!started && !running) {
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
    const plan = planWatchCycle({
      folders: rows,
      rules,
      limit,
      mode,
      manual: manual === true,
      collectedAt: nowMs(),
    })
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
      manual: manual === true,
      enabled: autoEnabled(),
      autoRun: autoEnabled(),
      intervalMinutes: rules.intervalMinutes,
      migrationNotice: rules.migrationNotice ?? null,
      rules: clone(rules),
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
      enabled: autoEnabled(),
      autoRun: autoEnabled(),
      intervalMinutes: rules.intervalMinutes,
      migrationNotice: rules.migrationNotice ?? null,
      rules: clone(rules),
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
    // Optional cooperative limits for long agent-driven batches. A time budget
    // stops before starting another video (never mid-request) and returns the
    // partial result with stoppedBy:'TIME_BUDGET'; an aborted caller signal
    // releases the run lock with stoppedBy:'ABORTED'. Both leave completed
    // progress persisted, so calling poll again resumes the remaining videos.
    const maxDurationMs = Number.isFinite(options.maxDurationMs) && options.maxDurationMs > 0 ? Math.floor(options.maxDurationMs) : null
    const signal = options.signal && typeof options.signal === 'object' ? options.signal : null
    const abortRequested = () => signal?.aborted === true
    if (running) {
      return {
        ok: false,
        code: 'CYCLE_RUNNING',
        message: '上一轮轮询还没结束',
      }
    }
    if (!started && !running) {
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
    const selection = selectFolders({ folderIds, mode, manual })
    if (!selection.ok) return selection
    const configConcurrency = watchConfig?.editorial?.runtime?.concurrency
    const requestedConcurrency = options.concurrency !== undefined ? options.concurrency : watchDefaultConcurrency
    const effectiveConcurrency = requestedConcurrency === undefined
      ? (Number.isInteger(configConcurrency) && configConcurrency >= 1 && configConcurrency <= 8 ? configConcurrency : 3)
      : requestedConcurrency
    if (!Number.isInteger(effectiveConcurrency) || effectiveConcurrency < 1 || effectiveConcurrency > 8) {
      return invalid('INVALID_CONCURRENCY', 'concurrency 必须是 1 到 8 的整数')
    }
    const concurrency = effectiveConcurrency
    // One human-authorized policy lease covers the entire poll batch. Every
    // model call checks it, and the shared budget counts dispatched calls.
    const modelPolicyLease = typeof orchestrator?.modelPolicyLease === 'function' ? orchestrator.modelPolicyLease() : null
    const forceRetry = options.forceRetry === true

    const startedDate = nowDate()
    const startedAt = startedDate.toISOString()
    const deadlineAt = maxDurationMs === null ? null : startedDate.getTime() + maxDurationMs
    const budgetExhausted = () => deadlineAt !== null && nowMs() >= deadlineAt
    running = true
    activeKind = manual ? 'manual' : 'auto'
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
    let processedFolders = 0
    let remaining = Number.isInteger(limit)
      ? Math.min(limit, rules.maxPerRun)
      : rules.maxPerRun
    if (dryRun && refresh) {
      warnings.push('dryRun 带了 refresh：会读一次收藏夹，syncFavorites 仍会更新本地收藏夹索引/镜像（collections 与 mirror）；本轮不创建笔记/评估、不写 watch 计划状态（其它在跑批量作业回传的真实结果仍会落盘）')
    }

    // Snapshot pre-cycle state for dryRun so that any in-memory dryRun mutation
    // on `state` (e.g. noteStop writing state.holdUntilAt on refresh 412/429) can
    // be rolled back BEFORE replaying real deferred batch outcomes & flushing.
    const preCycleDryState = dryRun ? structuredClone(state) : null
    const preCycleHoldMs = holdUntilMs
    inRunCycle = true
    runCycleDryRun = dryRun
    try {
      for (const folder of selection.folders) {
        if (stoppedBy) break
        if (abortRequested()) { stoppedBy = 'ABORTED'; break }
        if (budgetExhausted()) { stoppedBy = 'TIME_BUDGET'; break }
        // Only an explicit refresh request reads the account here. Scheduled
        // and default manual cycles use the already-synced local indexes;
        // there is no hidden TTL reconcile inside polling any more.
        if (refresh) {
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
            if (!dryRun) noteStop(sync)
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
          manual,
          collectedAt,
          forceRetry,
        })
        const known = new Set(folderState.knownBvids)
        let notedInFolder = 0
        let assessedInFolder = 0
        let skippedInFolder = 0
        let failedInFolder = 0

        if (batchReservedOwners.size > 0) {
          const beforeReserved = plan.runnable.length
          plan.runnable = plan.runnable.filter((entry) => {
            if (!batchReservedOwners.has(entry.bvid)) return true
            skipped.push({ bvid: entry.bvid, reason: 'BATCH_RESERVED', sourceId: folder.sourceId })
            skippedInFolder += 1
            return false
          })
          if (plan.runnable.length !== beforeReserved) plan.backlog = plan.runnable.length
        }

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

        // Only an automatic cycle (including automatic backfill) initialises
        // the baseline marker. A manual run leaves it untouched so the first
        // scheduled tick still records its snapshot and never backfills.
        if (manual === false && folderState.initialized !== true) {
          folderState.initialized = true
        }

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
        if (dryRun) {
          for (const entry of plan.runnable) {
            if (stoppedBy) break
            const bvid = entry.bvid
            if (succeeded.has(bvid)) {
              skipped.push({ bvid, reason: 'DUPLICATE_IN_CYCLE', sourceId: folder.sourceId })
              skippedInFolder += 1
              if (!known.has(bvid)) {
                known.add(bvid)
                folderState.knownBvids.push(bvid)
              }
              continue
            }
            if (folderRemaining <= 0 || remaining <= 0) {
              skipped.push({ bvid, reason: 'LIMIT', sourceId: folder.sourceId })
              skippedInFolder += 1
              continue
            }
            planned.push({ bvid, title: entry.title, sourceId: folder.sourceId })
            succeeded.add(bvid)
            folderRemaining -= 1
            remaining -= 1
          }
        } else {
          // Serial state machine executed ONLY on the coordinator task:
          // folderState, knownBvids, counters and watch-state.json are never
          // touched concurrently by workers.
          const applyOutcome = async (entry, result) => {
            const bvid = entry.bvid
            const demoResult = result?.ok === true && result.demo === true
            const skippedByEditorial = result?.ok === true && result.mode === 'skipped' && result.created === false
            if (result?.code === 'EDITORIAL_MODEL_ABORTED' || (abortRequested() && result?.ok === false && result?.code === 'ABORTED')) {
              if (!stoppedBy) stoppedBy = 'ABORTED'
              return
            }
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
                title: typeof card.title === 'string' && card.title ? card.title : entry.title || bvid,
              })
            } else if (skippedByEditorial) {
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
                : typeof result?.code === 'string' && result.code ? result.code : 'RUN_FAILED'
              const message = demoResult
                ? '轮询拒绝了 demo 回退结果'
                : typeof result?.message === 'string' ? result.message : '笔记生成失败'
              const attempts = (folderState.failures[bvid]?.attempts ?? 0) + 1
              const hardFailure = result?.retryable === false
              const dead = !demoResult && (hardFailure || attempts >= 4)
              folderState.failures[bvid] = {
                code,
                attempts,
                nextRetryAt: dead ? null : new Date(nowMs() + retryDelayMs(attempts)).toISOString(),
                ...(dead ? { dead: true } : {}),
                ...(message ? { message: String(message).slice(0, 300) } : {}),
              }
              failedInFolder += 1
              failed.push({ bvid, code, message })
              const fatalConfigCode = !demoResult && (code === 'EDITORIAL_MODEL_UNAVAILABLE' || code === 'EDITORIAL_TEAM_UNAVAILABLE' || code === 'EDITORIAL_TEMPLATE_INVALID' || code === AUTHORIZED_ROUTE_CHANGED || code === EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED) ? code : null
              const stop = demoResult || fatalConfigCode ? null : stopCodeOf(result)
              if (fatalConfigCode) {
                stoppedBy = fatalConfigCode
              } else if (stop) {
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
            writeStateFile()
            if (concurrency === 1 && !stoppedBy) {
              const delay = 2000 + Math.floor(random() * 3000)
              await sleepUnlessAborted(delay, signal)
            }
          }

          const completed = []
          let inFlight = 0
          let cursor = 0
          let wake = null
          const notify = () => { if (wake) { const w = wake; wake = null; w() } }
          const dispatch = (entry) => {
            inFlight += 1
            Promise.resolve()
              .then(() => orchestrator.run({
                request: entry.bvid,
                allowDemo: false,
                explicitRunRerun: false,
                trigger: 'watch',
                ...(forceRetry ? { forceRetry: true } : {}),
                ...(signal ? { signal } : {}),
                ...(modelPolicyLease ? { modelPolicyLease } : {}),
              }))
              .catch((cause) => ({
                ok: false,
                code: typeof cause?.code === 'string' ? cause.code : 'RUN_FAILED',
                message: messageOf(cause),
              }))
              .then((result) => { completed.push({ entry, result }) })
              .finally(() => { inFlight -= 1; notify() })
          }
          const markDuplicateKnown = (bvid) => {
            skipped.push({ bvid, reason: 'DUPLICATE_IN_CYCLE', sourceId: folder.sourceId })
            skippedInFolder += 1
            if (!known.has(bvid)) {
              known.add(bvid)
              folderState.knownBvids.push(bvid)
              writeStateFile()
            }
          }
          const noteRemainingSkips = (fromCursor) => {
            // Mirrors the original loop tail: succeeded check precedes LIMIT and
            // does not stop on exhausted budget (only stoppedBy breaks the loop).
            for (let i = fromCursor; i < plan.runnable.length; i += 1) {
              const item = plan.runnable[i]
              if (succeeded.has(item.bvid)) {
                markDuplicateKnown(item.bvid)
              } else {
                skipped.push({ bvid: item.bvid, reason: 'LIMIT', sourceId: folder.sourceId })
                skippedInFolder += 1
              }
            }
          }

          while (true) {
            if (!stoppedBy && abortRequested()) stoppedBy = 'ABORTED'
            if (!stoppedBy && budgetExhausted()) stoppedBy = 'TIME_BUDGET'
            while (!stoppedBy && cursor < plan.runnable.length && succeeded.has(plan.runnable[cursor].bvid)) {
              markDuplicateKnown(plan.runnable[cursor].bvid)
              cursor += 1
            }
            // Reserve budget for in-flight items so successes never exceed limit.
            while (
              !stoppedBy && cursor < plan.runnable.length && inFlight < concurrency
              && inFlight < remaining && inFlight < folderRemaining
            ) {
              const item = plan.runnable[cursor]
              cursor += 1
              dispatch(item)
            }
            if (inFlight === 0) break
            while (completed.length === 0 && inFlight > 0) {
              await new Promise((resolve) => { wake = resolve })
              wake = null
            }
            while (completed.length > 0) {
              const done = completed.shift()
              await applyOutcome(done.entry, done.result)
            }
          }
          if (!stoppedBy) noteRemainingSkips(cursor)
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
      inRunCycle = false
      runCycleDryRun = false
      running = false
      activeKind = null
      const hadDeferredBatchOutcomes = pendingBatchOutcomes.length > 0
      if (preCycleDryState) {
        // Roll back ALL dryRun in-memory side effects on state/holdUntilMs before
        // applying real batch outcomes, so only genuine batch effects persist.
        state = preCycleDryState
        holdUntilMs = preCycleHoldMs
      }
      if (hadDeferredBatchOutcomes) {
        const replay = pendingBatchOutcomes.splice(0, pendingBatchOutcomes.length)
        for (const entry of replay) {
          try {
            recordBatchOutcome(entry, { deferWrite: true })
          } catch (cause) {
            warn(`watch: deferred batch outcome replay failed (${messageOf(cause)})`)
          }
        }
      }
      // Replayed batch outcomes are REAL outcomes (incl. 412/429 holds), so they
      // flush even when the enclosing cycle itself was a dryRun. dryRun's own
      // folder state changes are never persisted by this flush.
      if (!dryRun || hadDeferredBatchOutcomes) {
        try {
          writeStateFile({ force: true })
        } catch (cause) {
          warn(`watch: batch state flush failed (${messageOf(cause)})`)
        }
      }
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
      // A clean cycle does not rewrite the fixed grid and does not clear a
      // cooldown early. The hold expires by time; reschedule only arms the
      // existing grid (or the later hold deadline).
      if (started) {
        reschedule()
      } else if (
        manual &&
        (!autoEnabled() || parseStamp(state.autoGridAt) === null)
      ) {
        // A manual run against a never-started service must not invent a grid
        // or move nextRunAt. A pre-existing hold is still reported as-is.
        const hold = activeHold()
        state.nextRunAt = hold === null ? null : new Date(hold).toISOString()
      } else {
        state.nextRunAt = persistPlanTarget()
      }
      try {
        writeStateFile()
      } catch (cause) {
        warn(`watch: final state write failed (${messageOf(cause)})`)
      }
      nextRunAt = state.nextRunAt
    } else {
      nextRunAt = state.nextRunAt
    }

    return {
      ok: true,
      dryRun,
      manual,
      refreshed,
      enabled: autoEnabled(),
      autoRun: autoEnabled(),
      intervalMinutes: rules.intervalMinutes,
      migrationNotice: rules.migrationNotice ?? null,
      rules: clone(rules),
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
      ...(warnings.length > 0 ? { warnings } : {}),
      folderErrors,
      stoppedBy,
      nextRunAt,
    }
  }

  /**
   * Read-only planning snapshot for F1 deterministic batch planning. Uses the
   * exact same `folderInputs()` source as runCycle (rules, per-folder state
   * incl. failures/knownBvids, entries, and notedBvids including suppressed
   * recycle-bin BVIDs) without syncing favourites or writing state.
   */
  function getBatchPlanInputs({ folderIds = null } = {}) {
    if (!started && !running) {
      rules = readRulesFile()
      state = readStateFile()
    }
    const inputs = folderInputs()
    if (!inputs.ok) return inputs
    const wanted = Array.isArray(folderIds) && folderIds.length > 0
      ? new Set(folderIds.map((value) => String(value).trim()).filter(Boolean).map((value) => value.replace(/^fav_/, '')))
      : null
    const rows = inputs.rows
      .filter((row) => wanted === null || wanted.has(String(row.sourceId)))
      .map((row) => ({
        id: row.id,
        sourceId: row.sourceId,
        title: row.title,
        rule: clone(row.rule ?? null),
        folderState: structuredClone(row.folderState),
        entries: row.entries.map((entry) => ({ ...entry })),
        notedBvids: [...row.notedBvids],
        error: row.error ? { ...row.error } : null,
      }))
    return { ok: true, rules: clone(rules), folders: rows }
  }

  function reserveBatchBvids(bvids, ownerToken = 'default') {
    const owner = String(ownerToken || 'default')
    for (const bvid of Array.isArray(bvids) ? bvids : []) {
      if (typeof bvid !== 'string' || !bvid.trim()) continue
      const key = bvid.trim()
      if (!batchReservedOwners.has(key)) batchReservedOwners.set(key, new Set())
      batchReservedOwners.get(key).add(owner)
    }
    return batchReservedOwners.size
  }

  function releaseBatchBvids(bvids, ownerToken = 'default') {
    const owner = String(ownerToken || 'default')
    for (const bvid of Array.isArray(bvids) ? bvids : []) {
      if (typeof bvid !== 'string' || !bvid.trim()) continue
      const key = bvid.trim()
      const owners = batchReservedOwners.get(key)
      if (!owners) continue
      owners.delete(owner)
      if (owners.size === 0) batchReservedOwners.delete(key)
    }
    return batchReservedOwners.size
  }

  /**
   * Serial watch-state bookkeeping for one batch-queue item outcome, mirroring
   * runCycle's applyOutcome semantics (knownBvids on note/assessment skip,
   * failure attempts/backoff/dead-letter on ordinary failure, hold on
   * Bilibili 412/429). Never penalises caller cancellation, batch lease budget
   * exhaustion or policy route changes, and never touches state mid-dryRun.
   */
  function recordBatchOutcome(input = {}, { deferWrite = false } = {}) {
    const bvid = typeof input.bvid === 'string' ? input.bvid.trim() : ''
    if (!bvid) return { ok: false, code: 'BVID_REQUIRED' }
    if (disposed) return { ok: true, bvid, skipped: true }
    if (inRunCycle && runCycleDryRun) {
      // Never apply dryRun's transient state clone / never write during dryRun;
      // queue this real batch outcome and replay it in runCycle's finally.
      pendingBatchOutcomes.push({ ...input, bvid })
      return { ok: true, bvid, deferred: true }
    }
    if (!started && !inRunCycle) {
      rules = readRulesFile()
      state = readStateFile()
    }
    const rawSourceId = input.sourceId !== undefined && input.sourceId !== null ? String(input.sourceId).trim() : ''
    const sourceId = rawSourceId.replace(/^fav_/, '')
    const code = typeof input.code === 'string' && input.code ? input.code : ''
    const nonPenaltyCodes = new Set([
      'ABORTED',
      'EDITORIAL_MODEL_ABORTED',
      'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED',
      'AUTHORIZED_ROUTE_CHANGED',
      'JOB_FATAL_ABORTED',
      'JOB_NOT_FOUND',
    ])
    const status = input.status
    let folderKey =
      sourceId && isPlainObject(state.folders[`fav_${sourceId}`])
        ? `fav_${sourceId}`
        : sourceId && isPlainObject(state.folders[sourceId])
          ? sourceId
          : sourceId
            ? `fav_${sourceId}`
            : Object.keys(state.folders).find((key) => {
                const row = state.folders[key]
                return Array.isArray(row?.knownBvids) && row.knownBvids.includes(bvid)
              }) ?? null

    // Explicit batch items may omit sourceId: resolve the owning favourite
    // collection from local store entries so knownBvids/failures still land.
    if (!folderKey) {
      try {
        const collections = typeof store.listCollections === 'function' ? store.listCollections() : []
        for (const collection of Array.isArray(collections) ? collections : []) {
          const cid = typeof collection?.id === 'string' ? collection.id : ''
          if (!cid) continue
          const detail = store.getCollection(cid)
          if (Array.isArray(detail?.entries) && detail.entries.some((entry) => entry?.bvid === bvid)) {
            folderKey = cid
            break
          }
        }
      } catch (cause) {
        warn(`watch: batch folder lookup failed for ${bvid} (${messageOf(cause)})`)
      }
    }

    if (status === 'done' || status === 'skipped') {
      if (folderKey) {
        const folderState = folderStateFor(folderKey)
        if (!folderState.knownBvids.includes(bvid)) folderState.knownBvids.push(bvid)
        delete folderState.failures[bvid]
      }
      if (!deferWrite) writeStateFile({ force: !inRunCycle })
      return { ok: true, bvid, status: status === 'done' ? 'known' : 'assessed' }
    }

    if (status === 'failed') {
      const isBiliStop = stopCodeOf(input) !== null
      const requestedHoldMs = stopDelayMs(input, nowMs())
      if (isBiliStop) noteStop({ ...input, retryAfterMs: requestedHoldMs > 0 ? requestedHoldMs : 10 * 60 * 1000 })
      const holdDelay = isBiliStop ? (requestedHoldMs > 0 ? requestedHoldMs : 10 * 60 * 1000) : 0
      if (folderKey && !nonPenaltyCodes.has(code)) {
        const folderState = folderStateFor(folderKey)
        const attempts = (folderState.failures[bvid]?.attempts ?? 0) + 1
        const hardFailure = input.retryable === false
        const dead = hardFailure || attempts >= 4
        folderState.failures[bvid] = {
          code: code || 'RUN_FAILED',
          attempts,
          nextRetryAt: dead ? null : new Date(nowMs() + retryDelayMs(attempts)).toISOString(),
          ...(dead ? { dead: true } : {}),
          ...(input.message ? { message: String(input.message).slice(0, 300) } : {}),
        }
      }
      if (!deferWrite) writeStateFile({ force: !inRunCycle })
      return { ok: true, bvid, status: 'failed', holdMs: holdDelay }
    }

    // Cancelled or unknown terminal bookkeeping: release reservation only.
    return { ok: true, bvid, status: String(status ?? 'ignored') }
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
    getBatchPlanInputs,
    reserveBatchBvids,
    releaseBatchBvids,
    recordBatchOutcome,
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
