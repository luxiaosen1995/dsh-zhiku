/**
 * dsh-zhiku account-write gates.
 *
 * Defaults: accountWrites=false, allowDownloads=true, noteMaking=true.
 *
 * An account write requires, in this order:
 *   1. end-level gate on;
 *   2. an action from the authoritative 13-action allowlist;
 *   3. exactly one target object;
 *   4. two explicit confirmations;
 *   5. a closed circuit breaker;
 *   6. a serialized queue with a 2-5 second jitter before the transport call.
 *
 * A 412/429 response opens the breaker and is never retried in this path.
 * The gatekeeper performs no network or credential access itself: the caller
 * injects a transport callback, and credential-shaped payloads are refused
 * before that callback is invoked. Journal entries store a target hash, never
 * the raw target or any secret.
 */

import fs from 'node:fs'

import {
  assertCredentialFree,
  canonicalJson,
  safeJsonRead,
  safeJsonWrite,
  sha256Hex,
} from './contracts.js'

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

export const CONFIRMATIONS_REQUIRED = 2

export const JITTER_MS = Object.freeze({ min: 2000, max: 5000 })

export const BREAKER_COOLDOWN_MS = 10 * 60 * 1000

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

function isConfirmed(value) {
  // Confirmation is a deliberate boolean signal, never "any non-empty text".
  // Strings such as "yes" or "no" used to pass; that made two confirmations
  // indistinguishable from one because a caller could send arbitrary labels.
  if (value === true) return true
  if (isPlainObject(value) && value.confirmed === true) return true
  return false
}

/**
 * Count explicit confirmations. Accepted shapes:
 *   [true, true] / {first: true, second: true}
 *   {confirm1: true, confirm2: true} / {stage1: true, stage2: true}
 */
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

/** Persist gates atomically. Only local state; never a credential. */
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

/** Pure single-gate update. Throws GateError for unknown gates or non-boolean values. */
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

/** The transport's own account of whether a request left the process. A
 * missing declaration is reported as `'unknown'`; the gatekeeper never invents
 * `true` for a call it cannot verify. */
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
  return Number.isFinite(number) && Number.isInteger(number) ? number : undefined
}

/** Recognize a rate-limit response from its status, httpStatus or Bilibili
 * HTTP_412/HTTP_429 code even when no numeric status was declared. */
function rateLimitStatusOf(response, status) {
  if (status === 412 || status === 429) return status
  if (!response || typeof response !== 'object') return null
  const httpStatus = Number(response.httpStatus)
  if (httpStatus === 412 || httpStatus === 429) return httpStatus
  const code = typeof response.code === 'string' ? response.code : ''
  if (code === 'HTTP_412') return 412
  if (code === 'HTTP_429') return 429
  return null
}

/** Journal-safe flag: `true`/`false` when declared, otherwise `'unknown'`. */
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

  // The allowlist above is the product contract; the transport may support
  // fewer actions (the real Bilibili transport only writes favourites). An
  // unsupported action is refused before any jitter or transport call instead
  // of pretending a request was sent.
  const supportedActions = Object.freeze(
    (Array.isArray(options.supportedActions) ? options.supportedActions : WRITE_ACTIONS)
      .filter((action) => typeof action === 'string' && WRITE_ACTIONS.includes(action)),
  )

  let currentGates = normalizeGates(gates ?? (gatesPath ? readGates(gatesPath) : DEFAULT_GATES))
  const journalEntries = loadJournal(journalPath)
  let queue = Promise.resolve()
  let queueDepth = 0
  let breaker = { open: false, status: null, openedAt: null, resumeAt: null }

  const min = Math.max(0, Math.min(jitterMinMs, jitterMaxMs))
  const max = Math.max(0, Math.max(jitterMinMs, jitterMaxMs))

  function jitter() {
    const span = max - min
    return min + Math.floor(Math.abs(Number(random()) || 0) * (span + 1))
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

  async function execute({ action, target, targetHash, payload, delayMs }) {
    await sleep(delayMs)
    // The queue may have waited seconds. Re-read the live gate and breaker so a
    // write that was authorized before a user closed the gate (or before the
    // previous item opened the 412/429 breaker) is cancelled instead of being
    // sent on a stale snapshot. Rejections are not journaled as network facts.
    const gatesSnapshot = { ...currentGates }
    if (gatesSnapshot.accountWrites !== true) {
      return {
        ok: false,
        code: 'GATE_CLOSED_WHILE_QUEUED',
        requestSent: false,
        retried: false,
        gates: gatesSnapshot,
      }
    }
    const breakerSnapshot = breakerState()
    if (breakerSnapshot.open) {
      return {
        ok: false,
        code: 'CIRCUIT_OPEN',
        requestSent: false,
        retried: false,
        breakerOpen: true,
        breakerResumeAt: breakerSnapshot.resumeAt,
      }
    }
    let response
    let transportError = null
    try {
      const call = { action, object: target }
      if (payload !== undefined) call.payload = payload
      response = await transport(call)
    } catch (cause) {
      transportError = cause
    }
    const status = extractStatus(response)
    const structured = isPlainObject(response) ? response : null
    const rateStatus = transportError ? null : rateLimitStatusOf(structured, status)
    let result
    if (transportError) {
      result = {
        ok: false,
        code: 'TRANSPORT_ERROR',
        requestSent: 'unknown',
        outcomeUnknown: true,
        retried: false,
        causeName:
          transportError && typeof transportError.name === 'string'
            ? transportError.name
            : 'Error',
      }
    } else if (rateStatus !== null) {
      const state = openBreaker(rateStatus)
      result = {
        ok: false,
        code: rateStatus === 429 ? 'HTTP_429' : 'HTTP_412',
        requestSent: true,
        retried: false,
        status: rateStatus,
        httpStatus: rateStatus,
        ...(safeApiCode(structured?.apiCode) !== undefined
          ? { apiCode: safeApiCode(structured.apiCode) }
          : {}),
        breakerOpen: state.open,
        breakerResumeAt: state.resumeAt,
      }
    } else if (structured && structured.ok === false) {
      // A structured transport refusal keeps its real code, message and
      // requestSent. Missing cookie / aid / csrf are not rewritten into a fake
      // "sent" network error.
      const requestSent = declaredRequestSent(structured)
      result = {
        ok: false,
        code: safeText(structured.code) ?? 'TRANSPORT_REJECTED',
        requestSent,
        retried: structured.retried === true,
        ...(safeApiCode(structured.apiCode) !== undefined
          ? { apiCode: safeApiCode(structured.apiCode) }
          : {}),
        ...(status !== null ? { status } : {}),
        ...(safeText(structured.message) ? { message: safeText(structured.message) } : {}),
      }
      if (requestSent === 'unknown') result.outcomeUnknown = true
    } else if (status !== null) {
      if (status >= 200 && status < 300) {
        result = {
          ok: true,
          code: 'OK',
          requestSent: declaredRequestSent(structured) === 'unknown'
            ? true
            : declaredRequestSent(structured),
          retried: false,
          status,
          data: isPlainObject(response) ? response.data ?? null : null,
        }
      } else {
        const requestSent = declaredRequestSent(structured)
        result = {
          ok: false,
          code: safeText(structured?.code) ?? 'TRANSPORT_STATUS',
          requestSent,
          retried: false,
          status,
          ...(safeApiCode(structured?.apiCode) !== undefined
            ? { apiCode: safeApiCode(structured.apiCode) }
            : {}),
          ...(safeText(structured?.message) ? { message: safeText(structured.message) } : {}),
        }
        if (requestSent === 'unknown') result.outcomeUnknown = true
      }
    } else {
      result = {
        ok: true,
        code: 'OK',
        requestSent: true,
        retried: false,
        status: null,
        data: isPlainObject(response) ? response.data ?? null : null,
      }
    }

    const journalEntry = {
      at: isoFromMillis(nowMillis(now())),
      action,
      targetHash,
      outcome: result.code,
      requestSent: journalRequestSent(result.requestSent),
      status: result.status ?? null,
      ...(result.apiCode !== undefined ? { apiCode: result.apiCode } : {}),
      delayMs,
    }
    const persisted = appendJournal(journalEntry)
    result.journal = journalEntry
    if (!persisted) result.journalPersisted = false
    return result
  }

  /**
   * Authorize and run one account write. Never throws for invalid input; every
   * rejected path returns `{ok:false, code, requestSent:false}` and never calls
   * the transport.
   */
  async function authorizeWrite(request = {}) {
    const snapshot = { ...currentGates }
    if (snapshot.accountWrites !== true) {
      return {
        ok: false,
        code: 'TOTAL_GATE_OFF',
        requestSent: false,
        gates: snapshot,
      }
    }
    const action = isPlainObject(request) ? request.action : undefined
    if (typeof action !== 'string' || !WRITE_ACTIONS.includes(action)) {
      return {
        ok: false,
        code: 'ACTION_NOT_ALLOWED',
        requestSent: false,
        allowedActions: [...WRITE_ACTIONS],
      }
    }
    if (!supportedActions.includes(action)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_TRANSPORT_ACTION',
        requestSent: false,
        action,
        supportedActions: [...supportedActions],
        message: '当前账号 transport 不支持该写动作，未发送请求',
      }
    }
    const targetResult = normalizeTarget(isPlainObject(request) ? request.object : undefined)
    if (!targetResult.ok) {
      return {
        ok: false,
        code: targetResult.code,
        message: targetResult.message,
        requestSent: false,
      }
    }
    const confirmations = countConfirmations(isPlainObject(request) ? request.confirm : undefined)
    if (confirmations < CONFIRMATIONS_REQUIRED) {
      return {
        ok: false,
        code: 'NEEDS_TWO_CONFIRMATIONS',
        requestSent: false,
        confirmations,
        required: CONFIRMATIONS_REQUIRED,
      }
    }
    let payload
    if (isPlainObject(request) && request.payload !== undefined) {
      const credentials = assertCredentialFree(request.payload, 'payload')
      if (!credentials.ok) {
        return {
          ok: false,
          code: 'CREDENTIAL_IN_PAYLOAD',
          message: 'credentials must never appear in a write payload',
          path: credentials.path,
          requestSent: false,
        }
      }
      try {
        if (canonicalJson(request.payload).length > 8000) {
          return {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            requestSent: false,
            message: 'payload must stay under 8000 bytes',
          }
        }
      } catch (cause) {
        return {
          ok: false,
          code: 'PAYLOAD_INVALID',
          message: cause instanceof Error ? cause.message : 'payload cannot be serialized',
          requestSent: false,
        }
      }
      payload = request.payload
    }
    const state = breakerState()
    if (state.open) {
      return {
        ok: false,
        code: 'CIRCUIT_OPEN',
        requestSent: false,
        breakerOpen: true,
        breakerResumeAt: state.resumeAt,
      }
    }
    if (typeof transport !== 'function') {
      return { ok: false, code: 'TRANSPORT_MISSING', requestSent: false }
    }

    const delayMs = jitter()
    const targetHash = sha256Hex(targetResult.serialized).slice(0, 20)
    queueDepth += 1
    const task = queue.then(
      () =>
        execute({ action, target: targetResult.target, targetHash, payload, delayMs }).finally(
          () => {
            queueDepth = Math.max(0, queueDepth - 1)
          },
        ),
      () =>
        execute({ action, target: targetResult.target, targetHash, payload, delayMs }).finally(
          () => {
            queueDepth = Math.max(0, queueDepth - 1)
          },
        ),
    )
    queue = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  function status() {
    return {
      gates: { ...currentGates },
      actions: [...supportedActions],
      declaredActions: [...WRITE_ACTIONS],
      breaker: breakerState(),
      queueDepth,
      transportConfigured: typeof transport === 'function',
      journalEntries: journalEntries.length,
    }
  }

  function updateGate(gate, value) {
    // Persist first, then switch the effective value. A failed disk write must
    // not leave memory enabled while the file still says disabled.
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
    status,
    getGates: () => ({ ...currentGates }),
    setGate: updateGate,
    resetBreaker() {
      breaker = { open: false, status: null, openedAt: null, resumeAt: null }
      return breakerState()
    },
    getJournal: () => journalEntries.map((entry) => ({ ...entry })),
    actions: supportedActions,
  }
}
