/**
 * dsh-zhiku account-write gates.
 *
 * Defaults: accountWrites=false, allowDownloads=true, noteMaking=true.
 *
 * An account write requires, in this order:
 *   1. an active, backend-recorded authorisation grant bound to the logged-in mid;
 *   2. an action from the authoritative 13-action allowlist that the transport supports;
 *   3. one or an ordered list of credential-free target objects (up to 100);
 *   4. a closed circuit breaker;
 *   5. a serialized queue with a 2-5 second jitter before each transport call.
 *
 * The accountWrites gate is derived from one authority: the active grant in the
 * account-write grant ledger (account-write-grants.json). A single explicit
 * confirmation enables that grant; it never expires, and only a manual close,
 * logout or account switch revokes it. gates.json no longer decides
 * accountWrites: it is only a best-effort mirror for older readers and the
 * home of the unrelated allowDownloads/noteMaking gates. Revoking takes effect
 * immediately in memory, and queued unsent items re-check the grant before
 * every send. A 412/429 response opens the breaker for ten minutes and is never
 * retried here.
 *
 * Bilibili has no server-side idempotency key. The optional local key protects
 * only calls that went through this plugin and were durably recorded; unknown
 * outcomes must be reconciled read-only before that key can be reused.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import {
  assertCredentialFree,
  canonicalJson,
  safeJsonRead,
  safeJsonWrite,
  sha256Hex,
} from './contracts.js'
import {
  GRANT_CHALLENGE_TTL_MS,
  GRANT_SCHEMA_VERSION,
  GrantError,
  GrantStore,
} from './write-grants.js'
import {
  IDEMPOTENCY_SCHEMA_VERSION,
  IdempotencyError,
  IdempotencyLedger,
} from './write-idempotency.js'

export { GRANT_CHALLENGE_TTL_MS, GRANT_SCHEMA_VERSION, GrantError, GrantStore }
export { IDEMPOTENCY_SCHEMA_VERSION, IdempotencyError, IdempotencyLedger }

export const WRITE_ACTIONS = Object.freeze([
  'fav-add',
  'fav-remove',
  'folder-create',
  'folder-rename',
  'folder-delete',
  'follow',
  'unfollow',
  'group-create',
  'group-rename',
  'group-delete',
  'group-move',
  'toview-add',
  'toview-remove',
])

export const GATE_NAMES = Object.freeze(['accountWrites', 'allowDownloads', 'noteMaking'])

export const DEFAULT_GATES = Object.freeze({
  accountWrites: false,
  allowDownloads: true,
  noteMaking: true,
})

/** A single explicit user confirmation enables the grant; writes never ask per object. */
export const CONFIRMATIONS_REQUIRED = 1
export const GRANT_CONFIRMATIONS_REQUIRED = 1
export const GRANT_CONFIRMATION_STAGES = Object.freeze(['confirm'])

export const JITTER_MS = Object.freeze({ min: 2000, max: 5000 })
export const BREAKER_COOLDOWN_MS = 10 * 60 * 1000
export const MAX_BATCH_OBJECTS = 100
export const MAX_IDEMPOTENCY_KEY_LENGTH = 256
/** Non-secret transport metadata forwarded to account snapshots/rollback. */
export const TRANSPORT_SNAPSHOT_FIELDS = Object.freeze([
  'before',
  'afterExpected',
  'afterActual',
  'mid',
  'fid',
  'tagId',
  'groupId',
  'fromTagId',
  'toTagId',
  'beforeTagIds',
  'afterTagIds',
  'bvid',
  'aid',
  'name',
  'oldName',
  'newName',
  'previousName',
  'memberCount',
  'alreadyApplied',
  'outcomeLower',
  'transportOutcome',
])

export class GateError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'GateError'
    this.code = code
    this.details = details
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const nowMillis = (value) => {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? Date.now() : parsed
}

function isoFromMillis(milliseconds) {
  return new Date(milliseconds).toISOString()
}

function positiveMid(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

function isConfirmed(value) {
  if (value === true) return true
  if (isPlainObject(value) && value.confirmed === true) return true
  return false
}

/** Legacy pure helper. Current writes do not require per-object confirmations. */
export function countConfirmations(confirm) {
  if (Array.isArray(confirm)) {
    return confirm.filter((value) => isConfirmed(value)).length
  }
  if (isPlainObject(confirm)) {
    return ['first', 'second', 'confirm1', 'confirm2', 'stage1', 'stage2'].filter((key) =>
      isConfirmed(confirm[key]),
    ).length
  }
  return isConfirmed(confirm) ? 1 : 0
}

/** Normalize a gates object, filling defaults and rejecting non-boolean values. */
export function normalizeGates(input = {}) {
  const source = isPlainObject(input) && isPlainObject(input.gates) ? input.gates : input
  if (!isPlainObject(source)) {
    throw new GateError('INVALID_GATES', 'gates must be an object of booleans')
  }
  const gates = { ...DEFAULT_GATES }
  for (const [key, value] of Object.entries(source)) {
    if (!GATE_NAMES.includes(key)) continue
    if (typeof value !== 'boolean') {
      throw new GateError('INVALID_GATE', `gate ${key} must be a boolean`)
    }
    gates[key] = value
  }
  return gates
}

/** Read local/gates.json; missing file means the safe defaults. */
export function readGates(gatesFile) {
  if (!gatesFile) return { ...DEFAULT_GATES }
  if (!fs.existsSync(gatesFile)) return { ...DEFAULT_GATES }
  const result = safeJsonRead(gatesFile)
  if (!result.ok) {
    throw new GateError('GATES_PARSE_ERROR', `could not read gates.json: ${result.message}`, {
      path: gatesFile,
    })
  }
  return normalizeGates(result.data)
}

/** Persist gates atomically. This low-level helper does not create a grant. */
export function writeGates(gatesFile, gates, { now = () => Date.now() } = {}) {
  const normalized = normalizeGates(gates)
  const payload = {
    schemaVersion: 1,
    ...normalized,
    updatedAt: isoFromMillis(nowMillis(now())),
  }
  safeJsonWrite(gatesFile, payload)
  return normalized
}

/** Pure single-gate update. A gatekeeper must still enforce the two-step grant. */
export function setGate(gates, gate, value) {
  if (!GATE_NAMES.includes(gate)) {
    throw new GateError('INVALID_GATE', `unknown gate ${String(gate)}`)
  }
  if (typeof value !== 'boolean') {
    throw new GateError('INVALID_GATE', `gate ${gate} must be a boolean`)
  }
  return { ...normalizeGates(gates), [gate]: value }
}

function normalizeTarget(object) {
  let value = object
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { ok: false, code: 'OBJECT_REQUIRED', message: 'one target object is required' }
    }
    if (value.length > 1) {
      return { ok: false, code: 'ONE_OBJECT_ONLY', message: 'exactly one target object per call' }
    }
    value = value[0]
  }
  if (value === undefined || value === null) {
    return { ok: false, code: 'OBJECT_REQUIRED', message: 'one target object is required' }
  }
  if (typeof value !== 'string' && typeof value !== 'number' && !isPlainObject(value)) {
    return { ok: false, code: 'OBJECT_TYPE', message: 'target must be a string, number or object' }
  }
  let serialized
  try {
    serialized = canonicalJson(value)
  } catch (cause) {
    return {
      ok: false,
      code: 'OBJECT_TYPE',
      message: `target cannot be serialized: ${cause instanceof Error ? cause.message : 'unknown'}`,
    }
  }
  if (serialized.length > 4000) {
    return { ok: false, code: 'OBJECT_TOO_LARGE', message: 'target must stay under 4000 bytes' }
  }
  const credentials = assertCredentialFree({ target: value }, 'target')
  if (!credentials.ok) {
    return {
      ok: false,
      code: 'CREDENTIAL_IN_PAYLOAD',
      message: 'credentials must never appear in a write payload',
      path: credentials.path,
    }
  }
  return { ok: true, target: value, serialized }
}

function normalizeBatchTarget(object) {
  if (Array.isArray(object)) {
    return { ok: false, code: 'OBJECT_TYPE', message: 'each objects[] entry must be one target, not an array' }
  }
  return normalizeTarget(object)
}

function extractStatus(response) {
  if (!response || typeof response !== 'object') return null
  for (const key of ['status', 'httpStatus', 'statusCode']) {
    const value = Number(response[key])
    if (Number.isInteger(value) && value >= 100 && value < 600) return value
  }
  const code = response.code
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code < 600) return code
  if (typeof code === 'string' && /^[1-5]\d{2}$/.test(code)) return Number(code)
  return null
}

function declaredRequestSent(response) {
  if (response && typeof response === 'object' && typeof response.requestSent === 'boolean') {
    return response.requestSent
  }
  return 'unknown'
}

function safeText(value, maxLength = 400) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

function safeApiCode(value) {
  const number = Number(value)
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number) && Number.isInteger(number)
    ? number
    : undefined
}

/** A detached, credential-free copy of a transport's extra metadata. Used only
 * for the in-process result/hook; the local gate journal and idempotency ledger
 * never store it. */
function safeTransportMetadata(response) {
  if (!isPlainObject(response)) return null
  const out = {}
  for (const key of TRANSPORT_SNAPSHOT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(response, key)) continue
    const value = response[key]
    if (!assertCredentialFree({ [key]: value }, 'transport').ok) continue
    try {
      out[key] = JSON.parse(JSON.stringify(value))
    } catch {
      // Non-JSON metadata is not needed for logs or rollback snapshots.
    }
  }
  return Object.keys(out).length ? out : null
}

/** Recognize a rate-limit response from status, httpStatus, code or apiCode. */
function rateLimitStatusOf(response, status) {
  if (status === 412 || status === 429) return status
  if (!response || typeof response !== 'object') return null
  const httpStatus = Number(response.httpStatus)
  if (httpStatus === 412 || httpStatus === 429) return httpStatus
  const code = typeof response.code === 'string' ? response.code : ''
  if (code === 'HTTP_412') return 412
  if (code === 'HTTP_429') return 429
  const apiCode = safeApiCode(response.apiCode)
  if (apiCode === -412) return 412
  if (apiCode === -429) return 429
  return null
}

function authFailureCode(code) {
  return (
    typeof code === 'string' &&
    /^(AUTH_REQUIRED|AUTH_[A-Z_]+|GRANT_ACCOUNT_MISMATCH|LOGIN_[A-Z_]+|NOT_LOGGED_IN|CSRF_[A-Z_]+|INVALID_CSRF|COOKIE_[A-Z_]+|NOT_CONFIGURED)$/.test(
      code,
    )
  )
}

function journalRequestSent(value) {
  if (value === true || value === false) return value
  return 'unknown'
}

function loadJournal(journalPath) {
  if (!journalPath || !fs.existsSync(journalPath)) return []
  const result = safeJsonRead(journalPath)
  if (!result.ok) {
    throw new GateError('JOURNAL_PARSE_ERROR', `could not read the write journal: ${result.message}`, {
      path: journalPath,
    })
  }
  if (!isPlainObject(result.data) || !Array.isArray(result.data.entries)) {
    throw new GateError('JOURNAL_SCHEMA_ERROR', 'write journal must hold an entries array', {
      path: journalPath,
    })
  }
  return result.data.entries.filter(isPlainObject)
}

const defaultSleep = (milliseconds) =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })

/**
 * Create a gatekeeper bound to one workspace.
 *
 * @param {{
 *   gates?: object,
 *   gatesPath?: string,
 *   journalPath?: string,
 *   grantsPath?: string,
 *   idempotencyPath?: string,
 *   grantStore?: GrantStore,
 *   idempotencyLedger?: IdempotencyLedger,
 *   auth?: () => ({authenticated: boolean, mid?: number|string}) | Promise<{authenticated: boolean, mid?: number|string}>,
 *   accountMid?: number|string,
 *   idGenerator?: () => string,
 *   transport?: (call: {action: string, object: unknown, payload?: unknown}) => Promise<any>,
 *   now?: () => number|Date|string,
 *   random?: () => number,
 *   sleep?: (milliseconds: number) => Promise<void>,
 *   breakerCooldownMs?: number,
 *   jitterMinMs?: number,
 *   jitterMaxMs?: number,
 *   supportedActions?: string[],
 * }} [options]
 */
export function createGatekeeper(options = {}) {
  const {
    gates,
    gatesPath,
    journalPath,
    transport,
    now = () => Date.now(),
    random = Math.random,
    sleep = defaultSleep,
    breakerCooldownMs = BREAKER_COOLDOWN_MS,
    jitterMinMs = JITTER_MS.min,
    jitterMaxMs = JITTER_MS.max,
  } = options

  const idGenerator =
    typeof options.idGenerator === 'function'
      ? () => String(options.idGenerator())
      : () => randomUUID()

  const supportedActions = Object.freeze(
    (Array.isArray(options.supportedActions) ? options.supportedActions : WRITE_ACTIONS)
      .filter((action) => typeof action === 'string' && WRITE_ACTIONS.includes(action)),
  )

  const directory = gatesPath ? path.dirname(gatesPath) : journalPath ? path.dirname(journalPath) : null
  const grantsPath =
    options.grantsPath === undefined
      ? directory
        ? path.join(directory, 'account-write-grants.json')
        : null
      : options.grantsPath
  const idempotencyPath =
    options.idempotencyPath === undefined
      ? directory
        ? path.join(directory, 'account-write-idempotency.json')
        : null
      : options.idempotencyPath
  const idempotencyLedger =
    options.idempotencyLedger instanceof IdempotencyLedger
      ? options.idempotencyLedger
      : new IdempotencyLedger({ path: idempotencyPath || null, now })

  // gates.json is read leniently: a damaged file may never crash the control
  // plane, and its accountWrites value is only consulted while migrating a
  // schema-v1 grant ledger. It is never an authority for new authorisations.
  let gatesLoadError = null
  let rawGates
  try {
    rawGates = normalizeGates(gates ?? (gatesPath ? readGates(gatesPath) : DEFAULT_GATES))
  } catch (cause) {
    gatesLoadError = {
      code: cause && typeof cause.code === 'string' ? cause.code : 'GATES_LOAD_ERROR',
      message: cause instanceof Error ? cause.message : 'could not read gates.json',
      at: isoFromMillis(nowMillis(now())),
    }
    rawGates = { ...DEFAULT_GATES, accountWrites: false }
  }
  const legacyGateWasOn = rawGates.accountWrites === true
  const grantStore =
    options.grantStore instanceof GrantStore
      ? options.grantStore
      : new GrantStore({ path: grantsPath || null, now, idGenerator, legacyAccountWrites: legacyGateWasOn })
  // The only authority: active grant present in the ledger.
  let currentGates = {
    ...rawGates,
    accountWrites: grantStore.activeGrant() !== null,
  }
  let legacyNeedsReauthorization =
    grantStore.activeGrant() === null &&
    legacyGateWasOn &&
    (grantStore.loadedSchemaVersion === null || grantStore.loadedSchemaVersion < 2)

  const journalEntries = loadJournal(journalPath)
  let queue = Promise.resolve()
  let queueDepth = 0
  let breaker = { open: false, status: null, openedAt: null, resumeAt: null }
  let lastRevocation = null

  const min = Math.max(0, Math.min(jitterMinMs, jitterMaxMs))
  const max = Math.max(0, Math.max(jitterMinMs, jitterMaxMs))

  function jitter() {
    const span = max - min
    const value = min + Math.floor(Math.abs(Number(random()) || 0) * span)
    return Math.max(min, Math.min(max, value))
  }

  function breakerState() {
    if (!breaker.open) {
      return { open: false, status: null, openedAt: null, resumeAt: null }
    }
    if (nowMillis(now()) >= breaker.resumeAt) {
      breaker = { open: false, status: breaker.status, openedAt: breaker.openedAt, resumeAt: null }
      return { open: false, status: breaker.status, openedAt: breaker.openedAt, resumeAt: null }
    }
    return {
      open: true,
      status: breaker.status,
      openedAt: breaker.openedAt,
      resumeAt: breaker.resumeAt,
    }
  }

  function openBreaker(status) {
    const openedAt = nowMillis(now())
    breaker = {
      open: true,
      status,
      openedAt,
      resumeAt: openedAt + Math.max(0, breakerCooldownMs),
    }
    return breakerState()
  }

  function appendJournal(entry) {
    journalEntries.push(entry)
    if (!journalPath) return true
    try {
      safeJsonWrite(journalPath, {
        schemaVersion: 1,
        entries: journalEntries,
        updatedAt: entry.at,
      })
      return true
    } catch {
      return false
    }
  }

  function persistEffectiveGates() {
    if (!gatesPath) return { ok: true }
    try {
      writeGates(gatesPath, currentGates, { now })
      return { ok: true }
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : 'unknown error' }
    }
  }

  async function providerAuth() {
    if (typeof options.auth === 'function') {
      try {
        const value = await options.auth()
        if (isPlainObject(value) && value.authenticated === true) {
          const mid = positiveMid(value.mid)
          if (mid) return { provided: true, authenticated: true, mid }
        }
        // A numeric return is accepted only as an authenticated mid, never as 0/null.
        const numeric = typeof value === 'number' || typeof value === 'string' ? positiveMid(value) : null
        if (numeric) return { provided: true, authenticated: true, mid: numeric }
        return { provided: true, authenticated: false, mid: null }
      } catch {
        return { provided: true, authenticated: false, mid: null }
      }
    }
    if (options.accountMid !== undefined) {
      const mid = positiveMid(options.accountMid)
      return mid
        ? { provided: true, authenticated: true, mid }
        : { provided: true, authenticated: false, mid: null }
    }
    return { provided: false, authenticated: false, mid: null }
  }

  async function resolveConfirmedMid(inputMid) {
    const auth = await providerAuth()
    const requested = positiveMid(inputMid)
    if (auth.provided) {
      if (!auth.authenticated) {
        return { ok: false, code: 'AUTH_REQUIRED', message: '请先登录 B 站账号，再确认账号写入授权', requestSent: false }
      }
      if (requested && requested !== auth.mid) {
        return { ok: false, code: 'GRANT_ACCOUNT_MISMATCH', message: '确认的账号与当前登录账号不一致', requestSent: false }
      }
      return { ok: true, mid: auth.mid }
    }
    // Without a provider the authenticated account layer supplies the proven mid.
    if (!requested) {
      return { ok: false, code: 'AUTH_REQUIRED', message: '需要已登录账号的 mid 才能确认授权', requestSent: false }
    }
    return { ok: true, mid: requested }
  }

  const GRANT_REASON_TEXT = {
    active: '账号写入授权已开启',
    not_enabled: '尚未开启账号写入授权',
    not_logged_in: '尚未开启账号写入授权；需要先登录 B 站账号',
    login_required: '授权仍然保留，但当前未登录 B 站账号；登录原账号后可继续使用',
    login_expired: '授权仍然保留，但 B 站登录已过期；请重新登录原账号',
    login_unknown: '授权仍然保留，但暂时无法确认 B 站登录状态；稍后重试，授权不会被撤销',
    user_revoked: '已撤销：你手动关闭了账号写入授权',
    logout_revoked: '已撤销：你已退出 B 站账号登录；重新登录不会自动恢复',
    account_switch: '已撤销：当前登录的 B 站账号与授权绑定的账号不同',
    legacy_incomplete: '旧版总闸记录缺少完整授权，未生效；请重新确认一次以开启',
    legacy_inconsistent: '旧版授权记录与总闸不一致，已按撤销处理；请重新确认一次',
    legacy_pending_discarded: '旧版只完成了第一步确认，待确认记录已作废，授权未开启；请重新确认一次',
    state_corrupted: '授权状态文件损坏，已按未开启处理并保留损坏文件备份；请重新确认一次',
    persist_failed: '授权保存失败，当前仍未开启；请检查磁盘后重试',
    superseded: '原授权已被新授权取代',
    revoked: '授权已撤销',
  }

  function revokedReasonOf(revokedBy) {
    switch (revokedBy) {
      case 'user':
        return 'user_revoked'
      case 'logout':
        return 'logout_revoked'
      case 'account_switch':
      case 'account_mismatch':
        return 'account_switch'
      case 'legacy_inconsistent':
      case 'legacy_gate_off':
      case 'gate_mismatch':
        return 'legacy_inconsistent'
      case 'superseded':
        return 'superseded'
      default:
        return 'revoked'
    }
  }

  function grantReason(activeGrant) {
    if (activeGrant) return 'active'
    if (grantStore.lastPersistError && grantStore.lastPersistError.operation === 'enable') return 'persist_failed'
    if (grantStore.loadError) return 'state_corrupted'
    if (legacyNeedsReauthorization) return 'legacy_incomplete'
    const revoked = typeof grantStore.lastRevokedGrant === 'function' ? grantStore.lastRevokedGrant() : null
    if (revoked) return revokedReasonOf(revoked.revokedBy)
    const notes = grantStore.migration && Array.isArray(grantStore.migration.notes) ? grantStore.migration.notes : []
    if (notes.some((note) => note.code === 'LEGACY_PENDING_DISCARDED')) return 'legacy_pending_discarded'
    if (grantStore.loadedSchemaVersion === 2 && notes.some((note) => note.code === 'LEGACY_GRANT_REVOKED')) return 'legacy_inconsistent'
    return 'not_enabled'
  }

  function persistenceView() {
    const failure = grantStore.lastPersistError
    if (!failure) return { ok: true, error: null }
    return {
      ok: false,
      error: {
        code: failure.code || 'GRANT_PERSIST_FAILED',
        message: failure.message,
        operation: failure.operation ?? null,
        path: failure.path ?? null,
        at: failure.at ?? null,
      },
    }
  }

  function getGrantStatus() {
    // A revocation whose disk write failed stays effective in memory; retry
    // the write on every status read so a transient disk problem can recover.
    try {
      if (typeof grantStore.retryPersist === 'function') grantStore.retryPersist()
    } catch {
      /* retryPersist never throws; the failure stays reported below */
    }
    const activeGrant = grantStore.activeGrant()
    const effectiveActive = activeGrant !== null
    if (currentGates.accountWrites !== effectiveActive) {
      currentGates = { ...currentGates, accountWrites: effectiveActive }
    }
    const pendingInfo = grantStore.pendingInfo()
    const publicActive = effectiveActive ? grantStore.publicGrant(activeGrant) : null
    const revoked = typeof grantStore.lastRevokedGrant === 'function' ? grantStore.lastRevokedGrant() : null
    const reason = grantReason(activeGrant)
    const migration = grantStore.migration ? { ...grantStore.migration, notes: (grantStore.migration.notes || []).map((note) => ({ ...note })) } : null
    const stateError = grantStore.loadError ? { ...grantStore.loadError } : null
    return {
      gate: 'accountWrites',
      active: effectiveActive,
      enabled: effectiveActive,
      grantId: publicActive?.id ?? null,
      accountMid: publicActive?.accountMid ?? null,
      actions: publicActive ? [...publicActive.actions] : [],
      confirmedAt: publicActive?.confirmedAt ?? null,
      firstConfirmedAt: publicActive?.firstConfirmedAt ?? null,
      secondConfirmedAt: publicActive?.secondConfirmedAt ?? null,
      confirmationMode: publicActive?.confirmationMode ?? null,
      confirmations: publicActive ? publicActive.confirmations : [],
      pending: pendingInfo,
      legacyNeedsReauthorization,
      legacy: Boolean(
        legacyNeedsReauthorization ||
          migration ||
          (publicActive && publicActive.confirmationMode === 'legacy-two-step'),
      ),
      reason,
      reasonText: GRANT_REASON_TEXT[reason] ?? GRANT_REASON_TEXT.revoked,
      ...(revoked
        ? { revokedAt: revoked.revokedAt ?? null, revokedBy: revoked.revokedBy ?? null, lastAccountMid: revoked.accountMid ?? null }
        : {}),
      persisted: !grantStore.lastPersistError,
      persistence: persistenceView(),
      stateError,
      ...(gatesLoadError ? { gatesError: { ...gatesLoadError } } : {}),
      migration,
      gates: { ...currentGates },
      breaker: breakerState(),
    }
  }

  async function beginGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    if (request.action !== undefined && request.action !== 'accountWrites') {
      return { ok: false, code: 'INVALID_GATE', message: '授权只适用于 accountWrites 总闸', requestSent: false }
    }
    const identity = await resolveConfirmedMid(request.mid)
    if (!identity.ok) return identity
    try {
      const active = grantStore.activeGrant()
      if (active && currentGates.accountWrites === true) {
        return {
          ok: false,
          code: 'GRANT_ALREADY_ACTIVE',
          message: '账号写入授权已经生效；如需重新授权，请先关闭总闸',
          requestSent: false,
          authorization: getGrantStatus(),
        }
      }
      if (active) {
        // Inconsistent leftover: gate is off but a grant file still says active.
        grantStore.revoke({ reason: 'gate_mismatch', grantId: active.id })
      }
      const started = grantStore.begin({
        accountMid: identity.mid,
        actions: [...WRITE_ACTIONS],
        requireNoActive: false,
      })
      return {
        ok: true,
        status: 'awaiting_second_confirmation',
        gate: 'accountWrites',
        confirmationStage: 1,
        confirmations: 1,
        ...started,
        authorization: getGrantStatus(),
      }
    } catch (cause) {
      if (cause instanceof GrantError) return { ok: false, code: cause.code, message: cause.message, requestSent: false }
      throw cause
    }
  }

  async function confirmGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    const identity = await resolveConfirmedMid(request.mid)
    if (!identity.ok) return identity
    // The second call must use the server-issued challenge; booleans alone never grant.
    if (request.confirm === true && !request.challengeId) {
      return { ok: false, code: 'GRANT_CHALLENGE_INVALID', message: '需要第一步返回的一次性 challengeId', requestSent: false }
    }
    if (typeof request.challengeId !== 'string' || !request.challengeId) {
      return { ok: false, code: 'GRANT_CHALLENGE_INVALID', message: '缺少一次性 challengeId', requestSent: false }
    }
    try {
      const active = grantStore.activeGrant()
      if (active) {
        return { ok: false, code: 'GRANT_ALREADY_ACTIVE', message: '账号写入授权已经生效', requestSent: false }
      }
      const grant = grantStore.confirm({ challengeId: request.challengeId, accountMid: identity.mid })
      currentGates = { ...currentGates, accountWrites: true }
      legacyNeedsReauthorization = false
      // The grant ledger is the single authority and has already been written
      // atomically by grantStore.confirm. gates.json is only a best-effort
      // mirror for older readers; its failure never weakens the grant.
      const mirror = persistEffectiveGates()
      return {
        ok: true,
        status: 'active',
        gate: 'accountWrites',
        grantId: grant.id,
        accountMid: grant.accountMid,
        actions: [...grant.actions],
        createdAt: grant.createdAt,
        confirmedAt: grant.confirmedAt,
        firstConfirmedAt: grant.firstConfirmedAt,
        secondConfirmedAt: grant.secondConfirmedAt,
        confirmationMode: grant.confirmationMode,
        confirmations: grant.confirmations,
        ...(mirror.ok ? {} : { warning: `could not persist gates.json mirror: ${mirror.message}` }),
        authorization: getGrantStatus(),
      }
    } catch (cause) {
      if (cause instanceof GrantError || cause instanceof GateError) {
        return { ok: false, code: cause.code, message: cause.message, requestSent: false, authorization: getGrantStatus() }
      }
      throw cause
    }
  }

  /**
   * Single-confirmation entrypoint used by the settings UI: one explicit user
   * confirmation enables all supported actions for the currently logged-in
   * account. Repeated or concurrent calls are idempotent while that grant is
   * active; a grant bound to another account is revoked first (account switch).
   */
  async function enableGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    if (request.action !== undefined && request.action !== 'accountWrites') {
      return { ok: false, code: 'INVALID_GATE', message: '授权只适用于 accountWrites 总闸', requestSent: false }
    }
    const identity = await resolveConfirmedMid(request.mid)
    if (!identity.ok) return identity
    try {
      let active = grantStore.activeGrant()
      if (active && active.accountMid !== identity.mid) {
        revokeGrant({ reason: 'account_switch' })
        active = grantStore.activeGrant()
      }
      if (active && active.accountMid === identity.mid) {
        currentGates = { ...currentGates, accountWrites: true }
        legacyNeedsReauthorization = false
        const publicActive = grantStore.publicGrant(active)
        return {
          ok: true,
          status: 'active',
          alreadyActive: true,
          created: false,
          gate: 'accountWrites',
          ...publicActive,
          grantId: publicActive.id,
          authorization: getGrantStatus(),
        }
      }
      const result = grantStore.enable({
        accountMid: identity.mid,
        actions: [...WRITE_ACTIONS],
        requestId: typeof request.requestId === 'string' ? request.requestId : null,
      })
      currentGates = { ...currentGates, accountWrites: true }
      legacyNeedsReauthorization = false
      const mirror = persistEffectiveGates()
      const publicGrant = grantStore.publicGrant(result.grant)
      return {
        ok: true,
        status: 'active',
        alreadyActive: !result.created,
        created: result.created,
        gate: 'accountWrites',
        ...publicGrant,
        grantId: publicGrant.id,
        ...(mirror.ok ? {} : { warning: `could not persist gates.json mirror: ${mirror.message}` }),
        authorization: getGrantStatus(),
      }
    } catch (cause) {
      if (cause instanceof GrantError || cause instanceof GateError) {
        // A failed disk write leaves the grant closed in memory too.
        currentGates = { ...currentGates, accountWrites: grantStore.activeGrant() !== null }
        return { ok: false, code: cause.code, message: cause.message, requestSent: false, authorization: getGrantStatus() }
      }
      throw cause
    }
  }

  async function grantStatus() {
    return getGrantStatus()
  }

  function revokeGrant(input = {}) {
    const reasonValue = typeof input === 'string' ? input : isPlainObject(input) ? input.reason : 'user'
    const reason = typeof reasonValue === 'string' && reasonValue.trim() ? reasonValue.trim().slice(0, 80) : 'user'
    const active = grantStore.activeGrant()
    const outcome = grantStore.revoke({ reason })
    const revoked = outcome?.revoked ?? null
    let warning = outcome?.warning ?? null
    let persisted = outcome ? outcome.persisted !== false : true
    const grantId = revoked?.id ?? active?.id ?? null
    // Revocation is effective immediately in memory even if the disk write
    // failed; the failure is surfaced through warning/persisted/persistence.
    currentGates = { ...currentGates, accountWrites: grantStore.activeGrant() !== null }
    lastRevocation = { grantId, reason, at: isoFromMillis(nowMillis(now())) }
    const mirror = persistEffectiveGates()
    if (!mirror.ok) {
      // The mirror is not an authority. Keep a separate note only when the
      // authoritative ledger write itself succeeded.
      if (!warning) warning = `could not update gates.json mirror: ${mirror.message}`
    }
    return {
      ok: true,
      code: 'GRANT_REVOKED',
      revoked: grantId !== null,
      grantId,
      reason,
      ...(persisted ? { persisted: true } : { persisted: false, warning, warningCode: 'GRANT_REVOKE_NOT_DURABLE' }),
      authorization: getGrantStatus(),
    }
  }

  async function checkAuthorization(action, expectedGrantId = null) {
    // Single authority: the active grant in the ledger decides, right here,
    // right before every send. gates.json/currentGates mirrors are ignored.
    const grant = grantStore.activeGrant()
    const gatesSnapshot = { ...currentGates, accountWrites: grant !== null }
    if (!grant || grant.status !== 'active') {
      if (grant === null && currentGates.accountWrites !== false) currentGates = { ...currentGates, accountWrites: false }
      return {
        ok: false,
        code: expectedGrantId ? 'AUTHORIZATION_REVOKED' : 'TOTAL_GATE_OFF',
        message: expectedGrantId ? '账号写入授权已撤销，未发送请求' : '账号写入授权未启用或已撤销，未发送请求',
        requestSent: false,
        gates: gatesSnapshot,
      }
    }
    if (expectedGrantId && grant.id !== expectedGrantId) {
      return {
        ok: false,
        code: 'AUTHORIZATION_REVOKED',
        message: '原授权已撤销或被新授权取代，未发送请求',
        requestSent: false,
        gates: gatesSnapshot,
      }
    }
    const auth = await providerAuth()
    if (auth.provided) {
      if (!auth.authenticated) {
        return {
          ok: false,
          code: 'AUTH_REQUIRED',
          message: 'B 站登录态不可用，未发送账号写入',
          requestSent: false,
          gates: gatesSnapshot,
        }
      }
      if (auth.mid !== grant.accountMid) {
        // Switching accounts must never inherit the previous account's authorisation.
        const revoked = revokeGrant({ reason: 'account_switch' })
        return {
          ok: false,
          code: 'GRANT_ACCOUNT_MISMATCH',
          message: '当前登录账号与授权绑定的账号不一致，授权已撤销',
          requestSent: false,
          gates: { ...currentGates },
          authorization: revoked.authorization,
        }
      }
    }
    if (!Array.isArray(grant.actions) || !grant.actions.includes(action)) {
      return {
        ok: false,
        code: 'GRANT_ACTION_NOT_IN_SCOPE',
        message: '该写入动作不在本次授权范围内',
        requestSent: false,
        gates: gatesSnapshot,
      }
    }
    return { ok: true, grantId: grant.id, accountMid: grant.accountMid, actions: [...grant.actions] }
  }

  function journalSnapshot(result, { action, targetHash, delayMs, batchId, index, grantId, accountMid }) {
    return {
      at: isoFromMillis(nowMillis(now())),
      action,
      targetHash,
      outcome: result.code,
      state: result.status,
      requestSent: journalRequestSent(result.requestSent),
      httpStatus: result.httpStatus ?? null,
      ...(result.apiCode !== undefined ? { apiCode: result.apiCode } : {}),
      delayMs,
      ...(batchId ? { batchId } : {}),
      ...(Number.isInteger(index) ? { index } : {}),
      ...(grantId ? { grantId } : {}),
      ...(accountMid ? { accountMid } : {}),
    }
  }

  function withJournal(base, journal, persisted) {
    const result = { ...base, journal }
    if (!persisted) result.journalPersisted = false
    return result
  }

  function requestBody(target, payload) {
    const call = { action: target.action, object: target.target }
    if (payload !== undefined) call.payload = payload
    return call
  }

  /** Turn one transport response into a definite success/rejection or uncertainty. */
  function interpretTransport({ action, targetHash, response, transportError }) {
    const base = { action, targetHash, retried: false }
    const structured = isPlainObject(response) ? response : null
    if (transportError) {
      return {
        ...base,
        ok: false,
        status: 'unknown',
        outcome: 'unknown',
        code: 'TRANSPORT_ERROR',
        requestSent: 'unknown',
        causeName: transportError && typeof transportError.name === 'string' ? transportError.name : 'Error',
        stopReason: 'unknown',
      }
    }
    const httpStatus = extractStatus(response)
    const rateStatus = rateLimitStatusOf(structured, httpStatus)
    if (rateStatus !== null) {
      const state = openBreaker(rateStatus)
      return {
        ...base,
        ok: false,
        status: 'rejected',
        outcome: 'not_applied',
        code: rateStatus === 429 ? 'HTTP_429' : 'HTTP_412',
        requestSent: true,
        httpStatus: rateStatus,
        ...(safeApiCode(structured?.apiCode) !== undefined ? { apiCode: safeApiCode(structured.apiCode) } : {}),
        ...(safeText(structured?.message) ? { message: safeText(structured.message) } : {}),
        breakerOpen: state.open,
        breakerResumeAt: state.resumeAt,
        rateLimited: true,
        stopReason: 'rate_limit',
      }
    }
    if (structured && (structured.outcome === 'unknown' || structured.outcomeUnknown === true)) {
      return {
        ...base,
        ok: false,
        status: 'unknown',
        outcome: 'unknown',
        code: safeText(structured.code) ?? 'OUTCOME_UNKNOWN',
        requestSent: declaredRequestSent(structured),
        ...(safeApiCode(structured.apiCode) !== undefined ? { apiCode: safeApiCode(structured.apiCode) } : {}),
        ...(httpStatus !== null ? { httpStatus } : {}),
        ...(safeText(structured.message) ? { message: safeText(structured.message) } : {}),
        stopReason: 'unknown',
      }
    }
    if (structured && (structured.outcome === 'unconfirmed' || structured.unconfirmed === true)) {
      const declared = declaredRequestSent(structured)
      return {
        ...base,
        ok: false,
        status: 'unconfirmed',
        outcome: 'unconfirmed',
        code: safeText(structured.code) ?? 'OUTCOME_UNCONFIRMED',
        requestSent: declared === 'unknown' ? true : declared,
        ...(safeApiCode(structured.apiCode) !== undefined ? { apiCode: safeApiCode(structured.apiCode) } : {}),
        ...(httpStatus !== null ? { httpStatus } : {}),
        ...(safeText(structured.message) ? { message: safeText(structured.message) } : {}),
        stopReason: 'unconfirmed',
      }
    }
    if (structured?.ok === true && structured.alreadyApplied === true && structured.requestSent === false) {
      return {
        ...base,
        ok: true,
        status: 'succeeded',
        outcome: 'succeeded',
        code: safeText(structured.code) ?? 'ALREADY_APPLIED',
        requestSent: false,
        alreadyApplied: true,
        ...(httpStatus !== null ? { httpStatus } : {}),
        data: structured.data ?? null,
      }
    }
    if (structured && structured.ok === false) {
      const requestSent = declaredRequestSent(structured)
      const baseFailure = {
        ...base,
        ok: false,
        requestSent,
        ...(safeApiCode(structured.apiCode) !== undefined ? { apiCode: safeApiCode(structured.apiCode) } : {}),
        ...(httpStatus !== null ? { httpStatus } : {}),
        ...(safeText(structured.message) ? { message: safeText(structured.message) } : {}),
      }
      if (requestSent === false) {
        return {
          ...baseFailure,
          status: 'rejected',
          outcome: 'not_applied',
          code: safeText(structured.code) ?? 'TRANSPORT_REJECTED',
          ...(authFailureCode(structured.code) ? { stopReason: 'auth' } : {}),
        }
      }
      if (requestSent === 'unknown') {
        return {
          ...baseFailure,
          status: 'unknown',
          outcome: 'unknown',
          code: safeText(structured.code) ?? 'OUTCOME_UNKNOWN',
          stopReason: 'unknown',
        }
      }
      // The transport says the request left the process but no definite
      // business result is available (5xx, timeout or an explicitly ambiguous error).
      const code = safeText(structured.code) ?? 'TRANSPORT_REJECTED'
      const ambiguous =
        (Number.isInteger(httpStatus) && httpStatus >= 500) ||
        /TRANSPORT_ERROR|TIMEOUT|NETWORK|UNKNOWN|UNCONFIRMED/i.test(code)
      if (ambiguous) {
        return {
          ...baseFailure,
          status: 'unconfirmed',
          outcome: 'unconfirmed',
          code,
          stopReason: 'unconfirmed',
        }
      }
      return {
        ...baseFailure,
        status: 'rejected',
        outcome: 'not_applied',
        code,
        ...(authFailureCode(code) || httpStatus === 401 || httpStatus === 403 ? { stopReason: 'auth' } : {}),
      }
    }
    if (httpStatus !== null) {
      if (httpStatus >= 200 && httpStatus < 300) {
        const declared = declaredRequestSent(structured)
        if (structured?.requestSent === false) {
          // "Accepted" but explicitly not sent is not a successful write. A
          // genuine already-applied no-op was handled above with its explicit flag.
          return {
            ...base,
            ok: false,
            status: 'rejected',
            outcome: 'not_applied',
            code: safeText(structured.code) ?? 'NOT_SENT',
            requestSent: false,
            httpStatus,
            message: 'transport 声明未发送请求，不能记为写入成功',
          }
        }
        return {
          ...base,
          ok: true,
          status: 'succeeded',
          outcome: 'succeeded',
          code: 'OK',
          requestSent: declared === 'unknown' ? true : declared,
          httpStatus,
          data: structured ? structured.data ?? null : null,
        }
      }
      const requestSent = declaredRequestSent(structured)
      const code = safeText(structured?.code) ?? 'TRANSPORT_STATUS'
      const authStop = authFailureCode(code) || httpStatus === 401 || httpStatus === 403
      if (httpStatus >= 500) {
        return {
          ...base,
          ok: false,
          status: 'unconfirmed',
          outcome: 'unconfirmed',
          code,
          requestSent,
          httpStatus,
          ...(safeApiCode(structured?.apiCode) !== undefined ? { apiCode: safeApiCode(structured.apiCode) } : {}),
          ...(safeText(structured?.message) ? { message: safeText(structured.message) } : {}),
          stopReason: 'unconfirmed',
        }
      }
      return {
        ...base,
        ok: false,
        status: 'rejected',
        outcome: 'not_applied',
        code,
        requestSent,
        httpStatus,
        ...(safeApiCode(structured?.apiCode) !== undefined ? { apiCode: safeApiCode(structured.apiCode) } : {}),
        ...(safeText(structured?.message) ? { message: safeText(structured.message) } : {}),
        ...(authStop ? { stopReason: 'auth' } : {}),
      }
    }
    if (structured && structured.ok === true && structured.requestSent === false) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        outcome: 'not_applied',
        code: safeText(structured.code) ?? 'NOT_SENT',
        requestSent: false,
        message: 'transport 声明未发送请求，不能记为写入成功',
      }
    }
    // Contract of the injected transport: an ordinary return with no failure
    // status means the request was sent and accepted.
    return {
      ...base,
      ok: true,
      status: 'succeeded',
      outcome: 'succeeded',
      code: 'OK',
      requestSent: true,
      data: structured ? structured.data ?? null : null,
    }
  }

  function cancelledResult({ action, targetHash, code, message, extra = {} }) {
    return {
      action,
      targetHash,
      ok: false,
      status: 'cancelled',
      outcome: 'cancelled',
      code,
      requestSent: false,
      retried: false,
      ...(message ? { message } : {}),
      ...extra,
    }
  }

  function summarize({ action, batchId, grantId, results }) {
    const counts = {
      total: results.length,
      succeeded: results.filter((item) => item.ok === true).length,
      failed: results.filter((item) => !item.ok && item.status !== 'cancelled').length,
      cancelled: results.filter((item) => item.status === 'cancelled').length,
      unknown: results.filter((item) => item.status === 'unknown').length,
      unconfirmed: results.filter((item) => item.status === 'unconfirmed').length,
      alreadyApplied: results.filter((item) => item.alreadyApplied === true).length,
    }
    let status = 'failed'
    if (counts.succeeded === counts.total) status = 'succeeded'
    else if (counts.succeeded > 0) status = 'partial'
    else if (counts.cancelled === counts.total) status = 'cancelled'
    const sent = results.some((item) => item.requestSent === true)
      ? true
      : results.some((item) => item.requestSent === 'unknown')
        ? 'unknown'
        : false
    return {
      ok: status === 'succeeded',
      status,
      action,
      batchId,
      grantId,
      counts,
      results,
      requestSent: sent,
      retried: false,
    }
  }

  async function runBatch({ action, targets, payload, batchId, grantId, accountMid, onEvent, onItem }) {
    const results = []
    let stop = null
    const callOnItem = (finalized, object) => {
      if (typeof onItem !== 'function') return finalized
      try {
        const verdict = onItem({
          ...finalized,
          object,
          ...(finalized.transport ? { transport: finalized.transport } : {}),
        })
        if (verdict && verdict.ok === false) {
          finalized.eventWarning = {
            code: safeText(verdict.code) ?? 'ON_ITEM_FAILED',
            message: safeText(verdict.message) ?? 'onItem reported a failure after the item was finalized',
          }
        }
      } catch (cause) {
        finalized.eventWarning = {
          code: 'ON_ITEM_FAILED',
          message: cause instanceof Error ? cause.message : 'onItem failed after the item was finalized',
        }
      }
      return finalized
    }
    for (let index = 0; index < targets.length; index += 1) {
      const normalized = targets[index]
      const targetHash = normalized.hash
      const makeCancelled = (code, message, extra = {}) => {
        const base = {
          index,
          ...cancelledResult({ action, targetHash, code, message, extra }),
        }
        base.batchId = batchId
        base.grantId = grantId
        if (stop?.index !== undefined) base.stoppedByIndex = stop.index
        const journal = journalSnapshot(base, {
          action,
          targetHash,
          delayMs: 0,
          batchId,
          index,
          grantId,
          accountMid,
        })
        const persisted = appendJournal(journal)
        return callOnItem(withJournal(base, journal, persisted), normalized.target)
      }
      if (stop) {
        results.push(makeCancelled(stop.code, stop.message))
        continue
      }
      const before = await checkAuthorization(action, grantId)
      if (!before.ok) {
        const item = makeCancelled(before.code, before.message)
        results.push(item)
        stop = {
          index,
          code: before.code,
          message: before.message,
          reason: before.code === 'AUTHORIZATION_REVOKED' ? 'authorization' : 'auth',
        }
        continue
      }
      let open = breakerState()
      if (open.open) {
        const item = makeCancelled('CIRCUIT_OPEN', '限流熔断尚未恢复，未发送请求', {
          breakerOpen: true,
          breakerResumeAt: open.resumeAt,
        })
        results.push(item)
        stop = { index, code: 'CIRCUIT_OPEN', message: '限流熔断尚未恢复' }
        continue
      }

      const delayMs = jitter()
      await sleep(delayMs)

      // Re-check after the delay: a close during the jitter interval must cancel
      // this item before it reaches the transport. Breaker and account are re-read too.
      const after = await checkAuthorization(action, grantId)
      if (!after.ok) {
        const item = makeCancelled(after.code, after.message)
        results.push(item)
        stop = { index, code: after.code, message: after.message, reason: 'authorization' }
        continue
      }
      open = breakerState()
      if (open.open) {
        const item = makeCancelled('CIRCUIT_OPEN', '限流熔断尚未恢复，未发送请求', {
          breakerOpen: true,
          breakerResumeAt: open.resumeAt,
        })
        results.push(item)
        stop = { index, code: 'CIRCUIT_OPEN', message: '限流熔断尚未恢复' }
        continue
      }

      // Account-layer intent logging happens here, after every authorization
      // and breaker check and immediately before the transport call. A veto
      // (durable intent could not be recorded) cancels this and remaining items.
      if (typeof onEvent === 'function') {
        let verdict = { ok: true }
        try {
          verdict = await onEvent({
            type: 'before-send',
            at: isoFromMillis(nowMillis(now())),
            action,
            index,
            object: normalized.target,
            targetHash,
            delayMs,
            batchId,
            grantId,
            accountMid,
          })
        } catch (cause) {
          verdict = { ok: false, code: 'EVENT_HOOK_FAILED', message: cause instanceof Error ? cause.message : 'before-send hook failed' }
        }
        if (verdict && verdict.ok === false) {
          const code = safeText(verdict.code) ?? 'EVENT_REJECTED'
          const message = safeText(verdict.message) ?? '写入前事件处理失败，未发送请求'
          const item = makeCancelled(code, message, { eventVeto: true })
          results.push(item)
          stop = { index, code, message, reason: 'event' }
          continue
        }
      }

      let response
      let transportError = null
      try {
        response = await transport(requestBody({ action, target: normalized.target }, payload))
      } catch (cause) {
        transportError = cause
      }
      const interpreted = interpretTransport({ action, targetHash, response, transportError })
      if (interpreted.data === undefined && isPlainObject(response) && response.data !== undefined) {
        interpreted.data = response.data
      }
      const stopReason = interpreted.stopReason
      delete interpreted.stopReason
      const item = { index, ...interpreted, batchId, grantId }
      const transportMetadata = safeTransportMetadata(response)
      if (transportMetadata) item.transport = transportMetadata
      const journal = journalSnapshot(item, {
        action,
        targetHash,
        delayMs,
        batchId,
        index,
        grantId,
        accountMid,
      })
      const persisted = appendJournal(journal)
      const finalized = withJournal(item, journal, persisted)
      callOnItem(finalized, normalized.target)
      if (typeof onEvent === 'function') {
        try {
          const verdict = await onEvent({
            type: 'finalized',
            at: isoFromMillis(nowMillis(now())),
            action,
            index,
            object: normalized.target,
            targetHash,
            batchId,
            grantId,
            accountMid,
            item: { ...finalized },
            transport: transportMetadata,
          })
          if (verdict && verdict.ok === false) {
            finalized.eventWarning = {
              code: safeText(verdict.code) ?? 'FINALIZE_HOOK_FAILED',
              message: safeText(verdict.message) ?? 'finalized hook reported a failure after the transport call',
            }
          }
        } catch (cause) {
          finalized.eventWarning = {
            code: 'FINALIZE_HOOK_FAILED',
            message: cause instanceof Error ? cause.message : 'finalized hook failed after the transport call',
          }
        }
      }
      results.push(finalized)

      if (stopReason === 'rate_limit') {
        stop = { index, code: 'CIRCUIT_OPEN', message: '上一项触发限流熔断，本批剩余项已取消', reason: 'rate_limit' }
      } else if (stopReason === 'unknown') {
        stop = { index, code: 'PREVIOUS_OUTCOME_UNKNOWN', message: '上一项结果未知，剩余项已取消且不会自动重试', reason: 'unknown' }
      } else if (stopReason === 'unconfirmed') {
        stop = { index, code: 'PREVIOUS_OUTCOME_UNCONFIRMED', message: '上一项未能确认结果，剩余项已取消且不会自动重试', reason: 'unconfirmed' }
      } else if (stopReason === 'auth') {
        stop = { index, code: item.code, message: '账号登录态或权限不可用，剩余项已取消', reason: 'auth' }
      }
    }
    return summarize({ action, batchId, grantId, results })
  }

  function enqueue(work) {
    queueDepth += 1
    const task = queue.then(work, work)
    queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task.finally(() => {
      queueDepth = Math.max(0, queueDepth - 1)
    })
  }

  function envelopeFailure(code, message, extra = {}) {
    return {
      ok: false,
      status: 'failed',
      code,
      ...(message ? { message } : {}),
      requestSent: false,
      results: [],
      counts: { total: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0, unconfirmed: 0, alreadyApplied: 0 },
      retried: false,
      ...extra,
    }
  }

  function hasExplicitCredentialKey(value, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') return false
    if (seen.has(value)) return false
    seen.add(value)
    for (const [key, child] of Object.entries(value)) {
      if (/csrf|sessdata|bili_jct|dedeuserid|ac_time_value|refresh_token|access_token|authorization/i.test(key)) return true
      if (hasExplicitCredentialKey(child, seen)) return true
    }
    return false
  }

  function validatePayload(payload) {
    if (payload === undefined) return { ok: true }
    if (hasExplicitCredentialKey(payload)) {
      return {
        ok: false,
        code: 'CREDENTIAL_IN_PAYLOAD',
        message: 'credentials must never appear in a write payload',
      }
    }
    const credentials = assertCredentialFree(payload, 'payload')
    if (!credentials.ok) {
      return {
        ok: false,
        code: 'CREDENTIAL_IN_PAYLOAD',
        message: 'credentials must never appear in a write payload',
        path: credentials.path,
      }
    }
    try {
      if (canonicalJson(payload).length > 8000) {
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'payload must stay under 8000 bytes' }
      }
    } catch (cause) {
      return {
        ok: false,
        code: 'PAYLOAD_INVALID',
        message: cause instanceof Error ? cause.message : 'payload cannot be serialized',
      }
    }
    return { ok: true }
  }

  /**
   * Ordered, single-action batch entrypoint. All input is validated before any
   * request is queued; each item then passes its own pre-send authorization,
   * breaker and jitter checks inside one serialized queue slot.
   */
  async function executeBatch(request = {}) {
    const input = isPlainObject(request) ? request : {}
    const onEvent = typeof input.onEvent === 'function' ? input.onEvent : typeof options.onEvent === 'function' ? options.onEvent : null
    const onItem = typeof input.onItem === 'function' ? input.onItem : typeof options.onItem === 'function' ? options.onItem : null
    if (currentGates.accountWrites !== true) {
      return envelopeFailure('TOTAL_GATE_OFF', '账号写入总闸关闭，未发送请求', { gates: { ...currentGates } })
    }
    const action = input.action
    if (typeof action !== 'string' || !WRITE_ACTIONS.includes(action)) {
      return envelopeFailure('ACTION_NOT_ALLOWED', 'action is not in the authoritative allowlist', {
        allowedActions: [...WRITE_ACTIONS],
      })
    }
    if (!supportedActions.includes(action)) {
      return envelopeFailure('UNSUPPORTED_TRANSPORT_ACTION', '当前账号 transport 不支持该写动作，未发送请求', {
        action,
        supportedActions: [...supportedActions],
      })
    }
    if (!Array.isArray(input.objects)) {
      return envelopeFailure('OBJECTS_REQUIRED', 'objects[] is required for a batch write')
    }
    if (input.objects.length === 0) {
      return envelopeFailure('OBJECT_REQUIRED', 'at least one target object is required')
    }
    if (input.objects.length > MAX_BATCH_OBJECTS) {
      return envelopeFailure('BATCH_TOO_LARGE', `a batch may contain at most ${MAX_BATCH_OBJECTS} objects`, {
        maxObjects: MAX_BATCH_OBJECTS,
        received: input.objects.length,
      })
    }
    const normalized = []
    for (let index = 0; index < input.objects.length; index += 1) {
      const target = normalizeBatchTarget(input.objects[index])
      if (!target.ok) {
        return envelopeFailure(target.code, target.message, {
          index,
          ...(target.path ? { path: target.path } : {}),
        })
      }
      normalized.push({
        target: target.target,
        serialized: target.serialized,
        hash: sha256Hex(target.serialized).slice(0, 20),
      })
    }
    const payloadResult = validatePayload(input.payload)
    if (!payloadResult.ok) return envelopeFailure(payloadResult.code, payloadResult.message, payloadResult.path ? { path: payloadResult.path } : {})
    const payload = input.payload

    let idempotencyKey = null
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
      if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        return envelopeFailure('IDEMPOTENCY_KEY_INVALID', `idempotencyKey must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`)
      }
      idempotencyKey = input.idempotencyKey
    }
    const authorized = await checkAuthorization(action)
    if (!authorized.ok) {
      return envelopeFailure(authorized.code, authorized.message, {
        ...(authorized.gates ? { gates: authorized.gates } : {}),
        ...(authorized.authorization ? { authorization: authorized.authorization } : {}),
      })
    }
    if (typeof transport !== 'function') {
      return envelopeFailure('TRANSPORT_MISSING', '账号 transport 未配置，未发送请求')
    }
    // Re-read after async auth in case the gate was revoked meanwhile.
    const afterAuth = await checkAuthorization(action, authorized.grantId)
    if (!afterAuth.ok) return envelopeFailure(afterAuth.code, afterAuth.message, { gates: afterAuth.gates ?? { ...currentGates } })

    const batchId = idGenerator()
    let fingerprint = null
    if (idempotencyKey !== null) {
      fingerprint = sha256Hex(
        canonicalJson({
          action,
          objects: normalized.map((item) => item.target),
          payload: payload === undefined ? null : payload,
        }),
      )
      let reserve
      try {
        reserve = idempotencyLedger.begin({
          accountMid: authorized.accountMid,
          key: idempotencyKey,
          action,
          fingerprint,
          batchId,
        })
      } catch (cause) {
        return envelopeFailure(cause?.code ?? 'IDEMPOTENCY_PERSIST_FAILED', cause instanceof Error ? cause.message : 'could not persist idempotency reservation')
      }
      if (reserve.state === 'conflict') {
        return envelopeFailure('IDEMPOTENCY_CONFLICT', '该幂等键已用于不同动作或不同对象顺序')
      }
      if (reserve.state === 'in-progress') {
        return envelopeFailure('IDEMPOTENCY_IN_PROGRESS', '相同幂等键的写入仍在执行，未重复发送')
      }
      if (reserve.state === 'unresolved') {
        return envelopeFailure('IDEMPOTENCY_UNRESOLVED', '相同幂等键的上一笔结果未知或未确认，请先只读核对，不能直接重放')
      }
      if (reserve.state === 'replay') {
        const stored = reserve.record.result
        return {
          ...(isPlainObject(stored) ? stored : {}),
          ok: stored?.ok === true,
          status: stored?.status ?? 'failed',
          action,
          batchId: reserve.record.batchId ?? batchId,
          grantId: authorized.grantId,
          results: Array.isArray(stored?.results) ? stored.results.map((item) => ({ ...item })) : [],
          replayed: true,
          requestSent: false,
        }
      }
    }

    let result
    try {
      result = await enqueue(() =>
        runBatch({
          action,
          targets: normalized,
          payload,
          batchId,
          grantId: authorized.grantId,
          accountMid: authorized.accountMid,
          onEvent,
          onItem,
        }),
      )
    } catch (cause) {
      // An unexpected internal failure after reserving the key must stay
      // unresolved rather than inviting a blind retry.
      result = envelopeFailure('INTERNAL_ERROR', cause instanceof Error ? cause.message : 'unexpected batch failure', {
        action,
        batchId,
        grantId: authorized.grantId,
        results: [
          {
            index: 0,
            action,
            targetHash: normalized[0]?.hash ?? null,
            ok: false,
            status: 'unknown',
            outcome: 'unknown',
            code: 'INTERNAL_ERROR',
            requestSent: 'unknown',
            batchId,
            grantId: authorized.grantId,
          },
        ],
      })
    }
    if (idempotencyKey !== null) {
      try {
        idempotencyLedger.complete(authorized.accountMid, idempotencyKey, result)
      } catch (cause) {
        result.idempotencyPersisted = false
        result.idempotencyWarning = cause instanceof Error ? cause.message : 'could not persist idempotency result'
      }
    }
    return result
  }

  /**
   * Legacy single-object entrypoint. Returns batch/summary fields flattened with
   * the single item. Per-object confirmations are accepted for wire compatibility
   * but ignored; the active grant is the only writes authority.
   */
  async function authorizeWrite(request = {}) {
    const input = isPlainObject(request) ? request : {}
    const object = input.object
    let objects
    let mappedCode = null
    if (object === undefined || object === null) {
      mappedCode = 'OBJECT_REQUIRED'
    } else if (Array.isArray(object)) {
      if (object.length === 0) mappedCode = 'OBJECT_REQUIRED'
      else if (object.length > 1) mappedCode = 'ONE_OBJECT_ONLY'
      else objects = [object[0]]
    } else {
      objects = [object]
    }
    if (mappedCode) {
      return {
        ok: false,
        code: mappedCode,
        message: mappedCode === 'ONE_OBJECT_ONLY' ? 'authorizeWrite 只执行一个对象；请用 executeBatch({action, objects}) 发送有序批量' : 'one target object is required',
        requestSent: false,
      }
    }
    const top = await executeBatch({
      action: input.action,
      objects,
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.mid !== undefined ? { mid: input.mid } : {}),
    })
    if (Array.isArray(top.results) && top.results.length === 1) {
      const item = top.results[0]
      const single = { ...top, ...item }
      delete single.results
      delete single.index
      return single
    }
    return { ...top }
  }

  function markReconciled(input = {}) {
    const request = isPlainObject(input) ? input : {}
    const key = request.idempotencyKey ?? request.key
    const mid = positiveMid(request.mid ?? request.accountMid)
    if (!key) return { ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'idempotencyKey is required' }
    if (request.resolution !== 'applied' && request.resolution !== 'not-applied' && request.resolution !== 'unresolved') {
      return { ok: false, code: 'IDEMPOTENCY_RESOLUTION_REQUIRED', message: 'resolution must be applied, not-applied or unresolved' }
    }
    // Reconciliation never permits a resend: unknown keys remain replay-blocked
    // after being marked, because the stored terminal result is still unknown.
    const lookupMid = mid ?? idempotencyLedger.records.find((record) => record.key === key)?.accountMid
    if (!lookupMid) return { ok: false, code: 'IDEMPOTENCY_KEY_NOT_FOUND', message: 'no idempotency record matches this key' }
    try {
      const record = idempotencyLedger.markReconciled({ accountMid: lookupMid, idempotencyKey: key, resolution: request.resolution })
      return { ok: true, record: { ...record, result: undefined } }
    } catch (cause) {
      return { ok: false, code: cause?.code ?? 'IDEMPOTENCY_RECONCILE_FAILED', message: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  function status() {
    return {
      gates: { ...currentGates },
      actions: [...supportedActions],
      declaredActions: [...WRITE_ACTIONS],
      authorization: getGrantStatus(),
      breaker: breakerState(),
      queueDepth,
      transportConfigured: typeof transport === 'function',
      journalEntries: journalEntries.length,
      idempotencyRecords: idempotencyLedger.count(),
    }
  }

  function updateGate(gate, value) {
    if (gate === 'accountWrites') {
      if (value === true) {
        throw new GateError(
          'TWO_STEP_REQUIRED',
          '启用账号写入授权必须由用户确认一次并调用 enable_write_grant（后端单次开启），不能直接打开总闸',
          { gate },
        )
      }
      const revoked = revokeGrant({ reason: 'user' })
      return { ...currentGates }
    }
    // Persist first, then switch the effective value for the ordinary gates.
    const next = setGate(currentGates, gate, value)
    if (gatesPath) {
      try {
        writeGates(gatesPath, next, { now: () => nowMillis(now()) })
      } catch (cause) {
        throw new GateError(
          'GATE_PERSIST_FAILED',
          `could not persist gates.json: ${cause instanceof Error ? cause.message : 'unknown error'}`,
          { gate, path: gatesPath },
        )
      }
    }
    currentGates = next
    return { ...currentGates }
  }

  return {
    authorizeWrite,
    executeBatch,
    status,
    getGates: () => ({ ...currentGates }),
    setGate: updateGate,
    getGrantStatus,
    grantStatus,
    enableGrant,
    beginGrant,
    confirmGrant,
    revokeGrant,
    markReconciled,
    resolveIdempotency: markReconciled,
    resetBreaker() {
      breaker = { open: false, status: null, openedAt: null, resumeAt: null }
      return breakerState()
    },
    getJournal: () => journalEntries.map((entry) => ({ ...entry })),
    actions: supportedActions,
    lastRevocation: () => (lastRevocation ? { ...lastRevocation } : null),
  }
}
