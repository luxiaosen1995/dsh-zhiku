/**
 * Shared stop-code classification for the favourite poller.
 *
 * One Bilibili read can fail in several shapes, and every one of them must
 * stop an unattended cycle instead of being retried folder after folder:
 *
 *   - the transport returns `{ code: 'HTTP_412', retryAfterMs }` (or
 *     `HTTP_429`, `BILI_RATE_LIMITED`, `COOLDOWN`);
 *   - the orchestrator returns `{ ok:false, code:'LIVE_EVIDENCE_UNAVAILABLE',
 *     reason:{ code:'RATE_LIMITED' } }` and summarises the live attempts in
 *     `liveAttempt.nodes.*.code` (fallbacks also use `attempts.nodes`);
 *   - a thrown error carries `.code`.
 *
 * The poller used to test a single `code` field with `includes()`, so a
 * 412 folded into `reason` or `liveAttempt` looked like an ordinary note
 * failure and the next folder immediately hit the same block. The
 * classification therefore lives in one module: one vocabulary, one walker.
 */

/** Raw codes that mean "Bilibili asked us to slow down". */
export const RATE_LIMIT_CODES = Object.freeze([
  'HTTP_412',
  'HTTP_429',
  'BILI_RATE_LIMITED',
  'COOLDOWN',
  'RATE_LIMITED',
])

/** Raw codes that mean "the stored credential can no longer read". */
export const AUTH_STOP_CODES = Object.freeze(['AUTH_REQUIRED', 'BILI_AUTH_REQUIRED'])

/**
 * Canonical `stoppedBy` vocabulary. The panel already renders these four
 * values, so every raw code above is folded into one of them.
 */
export const WATCH_STOP_CODES = Object.freeze([
  'AUTH_REQUIRED',
  'BILI_AUTH_REQUIRED',
  'COOLDOWN',
  'RATE_LIMITED',
])

export const RATE_LIMIT_STOP_CODE = 'RATE_LIMITED'
export const AUTH_STOP_CODE = 'AUTH_REQUIRED'

const RATE_LIMIT_SET = new Set(RATE_LIMIT_CODES)
const AUTH_STOP_SET = new Set(AUTH_STOP_CODES)

function normalizeCode(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}

/** True when `code` is a rate-limit/cooldown code (case-insensitive). */
export function isRateLimit(code) {
  return RATE_LIMIT_SET.has(normalizeCode(code))
}

/** True when `code` is an auth stop code (case-insensitive). */
export function isAuthStop(code) {
  return AUTH_STOP_SET.has(normalizeCode(code))
}

/** Fold any raw stop code into the `stoppedBy` vocabulary, or null. */
export function canonicalStopCode(code) {
  const normalized = normalizeCode(code)
  if (AUTH_STOP_SET.has(normalized)) return AUTH_STOP_CODE
  if (RATE_LIMIT_SET.has(normalized)) return RATE_LIMIT_STOP_CODE
  return null
}

/**
 * Every code reachable from one result, in the order the poller trusts them:
 * the result's own code, `reason.code`, then the per-node attempt summary.
 */
export function codesOf(value) {
  const codes = []
  const push = (candidate) => {
    if (typeof candidate === 'string' && candidate.trim()) codes.push(candidate.trim())
  }
  if (!value) return codes
  if (typeof value === 'string') {
    push(value)
    return codes
  }
  if (typeof value !== 'object') return codes
  push(value.code)
  if (typeof value.reason === 'string') push(value.reason)
  push(value.reason?.code)
  for (const summary of [value.liveAttempt, value.attempts]) {
    const nodes = summary?.nodes
    if (!nodes || typeof nodes !== 'object') continue
    for (const node of Object.values(nodes)) push(node?.code)
  }
  return codes
}

/**
 * Canonical stop code for a sync/orchestrator result, thrown error or attempt
 * summary, or null when the failure is an ordinary per-note one.
 */
export function stopCodeOf(value) {
  for (const code of codesOf(value)) {
    const stop = canonicalStopCode(code)
    if (stop) return stop
  }
  return null
}

function timestampOf(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * How long the poller should stay away from Bilibili after `value`, in
 * milliseconds from `nowMs`. `retryAfterMs`/`cooldownUntil` come from the
 * transport, `retryAfter` (seconds) is accepted for HTTP responses that are
 * mapped elsewhere. Unknown hints return 0: the cycle still stops, it just
 * keeps the normal schedule.
 */
export function stopDelayMs(value, nowMs = Date.now()) {
  if (!value || typeof value !== 'object') return 0
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  let delay = 0
  for (const source of [value, value.reason, value.liveAttempt, value.attempts]) {
    if (!source || typeof source !== 'object') continue
    const retryAfterMs = Number(source.retryAfterMs)
    if (Number.isFinite(retryAfterMs) && retryAfterMs > delay) delay = retryAfterMs
    const cooldownUntil = timestampOf(source.cooldownUntil ?? source.cooldown_at)
    if (cooldownUntil !== null && cooldownUntil - now > delay) delay = cooldownUntil - now
    const retryAfter = Number(source.retryAfter)
    if (Number.isFinite(retryAfter) && retryAfter * 1000 > delay) delay = retryAfter * 1000
  }
  return delay > 0 ? Math.round(delay) : 0
}
