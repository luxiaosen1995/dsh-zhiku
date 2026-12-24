/**
 * Persistent, revocable account-write authorisation.
 *
 * A grant only exists after two separate backend calls: begin (first explicit
 * confirmation) returns a one-time challenge; confirm (second explicit
 * confirmation) consumes it and writes the active grant. A single request
 * carrying two booleans cannot enable writes. No cookie, csrf value or request
 * header is ever stored here.
 */

import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

import { safeJsonRead, safeJsonWrite, sha256Hex } from './contracts.js'

export const GRANT_SCHEMA_VERSION = 1
export const GRANT_CHALLENGE_TTL_MS = 5 * 60 * 1000

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const toMillis = (value) => {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? Date.now() : parsed
}

const iso = (milliseconds) => new Date(milliseconds).toISOString()

function positiveMid(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

export class GrantError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'GrantError'
    this.code = code
    this.details = details
  }
}

function cleanActions(actions) {
  return [...new Set((Array.isArray(actions) ? actions : []).filter((item) => typeof item === 'string' && item))]
}

function cleanGrant(raw) {
  if (!isPlainObject(raw)) return null
  const mid = positiveMid(raw.accountMid)
  if (!mid || typeof raw.id !== 'string' || !raw.id) return null
  const status = raw.status === 'active' || raw.status === 'revoked' ? raw.status : null
  if (!status) return null
  const actions = cleanActions(raw.actions)
  if (actions.length === 0) return null
  const confirmations = (Array.isArray(raw.confirmations) ? raw.confirmations : [])
    .filter((item) => isPlainObject(item) && (item.stage === 1 || item.stage === 2))
    .map((item) => ({
      stage: item.stage,
      at: typeof item.at === 'string' ? item.at : iso(0),
      requestId: typeof item.requestId === 'string' ? item.requestId : null,
    }))
  const hasFirst = confirmations.some((item) => item.stage === 1)
  const hasSecond = confirmations.some((item) => item.stage === 2)
  // Only a complete, server-recorded pair is loaded as a grant.
  if (!hasFirst || !hasSecond) return null
  if (typeof raw.createdAt !== 'string' || typeof raw.secondConfirmedAt !== 'string') return null
  return {
    id: raw.id,
    accountMid: mid,
    actions,
    status,
    createdAt: raw.createdAt,
    firstConfirmedAt: typeof raw.firstConfirmedAt === 'string' ? raw.firstConfirmedAt : confirmations.find((item) => item.stage === 1).at,
    secondConfirmedAt: raw.secondConfirmedAt,
    confirmations,
    ...(status === 'revoked'
      ? {
          revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
          revokedBy: typeof raw.revokedBy === 'string' ? raw.revokedBy : 'unspecified',
        }
      : {}),
  }
}

function emptyState() {
  return { grants: [], pending: null }
}

function cleanState(data) {
  const state = emptyState()
  if (!isPlainObject(data)) return state
  state.grants = (Array.isArray(data.grants) ? data.grants : []).map(cleanGrant).filter(Boolean)
  const pending = isPlainObject(data.pending) ? data.pending : null
  if (pending) {
    const mid = positiveMid(pending.accountMid)
    const actions = cleanActions(pending.actions)
    const expiresAt = toMillis(pending.expiresAt)
    const createdAt = toMillis(pending.createdAt)
    if (mid && actions.length && typeof pending.tokenHash === 'string' && pending.tokenHash.length === 64 && Number.isFinite(expiresAt) && Number.isFinite(createdAt)) {
      state.pending = {
        tokenHash: pending.tokenHash,
        accountMid: mid,
        actions,
        createdAt: iso(createdAt),
        firstConfirmedAt: iso(createdAt),
        expiresAt: iso(expiresAt),
        requestId: typeof pending.requestId === 'string' ? pending.requestId : null,
      }
    }
  }
  return state
}

/**
 * Local grant ledger. One optional pending challenge and an append-only grant
 * history (current active grant is the last active entry).
 */
export class GrantStore {
  constructor({ path = null, now = () => Date.now(), idGenerator = () => randomUUID() } = {}) {
    this.path = typeof path === 'string' && path ? path : null
    this.now = now
    this.idGenerator = idGenerator
    this.state = emptyState()
    this.load()
  }

  currentMillis() {
    return toMillis(this.now())
  }

  load() {
    if (!this.path || !fs.existsSync(this.path)) {
      this.state = emptyState()
      return this.state
    }
    const result = safeJsonRead(this.path)
    if (!result.ok) {
      throw new GrantError('GRANTS_PARSE_ERROR', `could not read account-write grants: ${result.message}`, { path: this.path })
    }
    if (!isPlainObject(result.data)) {
      throw new GrantError('GRANTS_SCHEMA_ERROR', 'account-write grants must be an object', { path: this.path })
    }
    this.state = cleanState(result.data)
    return this.state
  }

  persist() {
    if (!this.path) return true
    try {
      safeJsonWrite(this.path, {
        schemaVersion: GRANT_SCHEMA_VERSION,
        updatedAt: iso(this.currentMillis()),
        grants: this.state.grants,
        pending: this.state.pending,
      })
      return true
    } catch (cause) {
      throw new GrantError('GRANT_PERSIST_FAILED', `could not persist account-write grants: ${cause instanceof Error ? cause.message : 'unknown error'}`, { path: this.path })
    }
  }

  activeGrant() {
    for (let index = this.state.grants.length - 1; index >= 0; index -= 1) {
      if (this.state.grants[index].status === 'active') return this.state.grants[index]
    }
    return null
  }

  pendingInfo() {
    const pending = this.state.pending
    if (!pending) return null
    const expired = this.currentMillis() >= toMillis(pending.expiresAt)
    return {
      accountMid: pending.accountMid,
      actions: [...pending.actions],
      createdAt: pending.createdAt,
      firstConfirmedAt: pending.firstConfirmedAt,
      expiresAt: pending.expiresAt,
      expired,
    }
  }

  begin({ accountMid, actions, requireNoActive = true } = {}) {
    const mid = positiveMid(accountMid)
    if (!mid) throw new GrantError('AUTH_REQUIRED', 'an authenticated Bilibili account is required')
    const scope = cleanActions(actions)
    if (scope.length === 0) throw new GrantError('GRANT_SCOPE_REQUIRED', 'a grant needs at least one action')
    // Drop an expired challenge before replacing it; neither is a confirmation.
    if (this.state.pending && this.currentMillis() >= toMillis(this.state.pending.expiresAt)) {
      this.state.pending = null
    }
    if (requireNoActive && this.activeGrant()) {
      throw new GrantError('GRANT_ALREADY_ACTIVE', 'account-write authorisation is already active; revoke it before requesting another')
    }
    const at = this.currentMillis()
    const challengeId = String(this.idGenerator())
    if (!challengeId) throw new GrantError('GRANT_ID_FAILED', 'could not allocate a challenge id')
    const requestId = String(this.idGenerator())
    this.state.pending = {
      tokenHash: sha256Hex(challengeId),
      accountMid: mid,
      actions: scope,
      createdAt: iso(at),
      firstConfirmedAt: iso(at),
      expiresAt: iso(at + GRANT_CHALLENGE_TTL_MS),
      requestId,
    }
    this.persist()
    return {
      challengeId,
      accountMid: mid,
      actions: [...scope],
      firstConfirmedAt: iso(at),
      expiresAt: iso(at + GRANT_CHALLENGE_TTL_MS),
    }
  }

  confirm({ challengeId, accountMid } = {}) {
    const mid = positiveMid(accountMid)
    if (!mid) throw new GrantError('AUTH_REQUIRED', 'an authenticated Bilibili account is required')
    const pending = this.state.pending
    if (!pending || typeof challengeId !== 'string' || !challengeId) {
      throw new GrantError('GRANT_CHALLENGE_INVALID', 'the confirmation challenge is missing, used or invalid')
    }
    if (sha256Hex(challengeId) !== pending.tokenHash) {
      throw new GrantError('GRANT_CHALLENGE_INVALID', 'the confirmation challenge does not match')
    }
    if (pending.accountMid !== mid) {
      throw new GrantError('GRANT_ACCOUNT_MISMATCH', 'the confirmation challenge belongs to another account')
    }
    const at = this.currentMillis()
    if (at >= toMillis(pending.expiresAt)) {
      this.state.pending = null
      this.persist()
      throw new GrantError('GRANT_CHALLENGE_EXPIRED', 'the confirmation challenge has expired; start again')
    }
    // A new confirmed grant supersedes any leftover active record only when it
    // was not protected by the live gate (recovery from an inconsistent file).
    for (const old of this.state.grants) {
      if (old.status === 'active') {
        old.status = 'revoked'
        old.revokedAt = iso(at)
        old.revokedBy = 'superseded'
      }
    }
    const grantId = String(this.idGenerator())
    const requestId = String(this.idGenerator())
    if (!grantId) throw new GrantError('GRANT_ID_FAILED', 'could not allocate a grant id')
    const grant = {
      id: grantId,
      accountMid: mid,
      actions: [...pending.actions],
      status: 'active',
      createdAt: iso(at),
      firstConfirmedAt: pending.firstConfirmedAt,
      secondConfirmedAt: iso(at),
      confirmations: [
        { stage: 1, at: pending.firstConfirmedAt, requestId: pending.requestId },
        { stage: 2, at: iso(at), requestId },
      ],
    }
    this.state.grants.push(grant)
    // Consume the challenge in the same atomic file write that creates the grant.
    this.state.pending = null
    this.persist()
    return { ...grant, actions: [...grant.actions], confirmations: grant.confirmations.map((item) => ({ ...item })) }
  }

  revoke({ reason = 'user', grantId = null } = {}) {
    const at = this.currentMillis()
    const safeReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 80) : 'unspecified'
    let revoked = null
    for (const grant of this.state.grants) {
      if (grant.status !== 'active') continue
      if (grantId && grant.id !== grantId) continue
      grant.status = 'revoked'
      grant.revokedAt = iso(at)
      grant.revokedBy = safeReason
      revoked = grant
    }
    const hadPending = this.state.pending !== null
    this.state.pending = null
    if (revoked || hadPending) this.persist()
    return revoked
  }

  publicGrant(grant = this.activeGrant()) {
    if (!grant) return null
    return {
      id: grant.id,
      accountMid: grant.accountMid,
      actions: [...grant.actions],
      status: grant.status,
      createdAt: grant.createdAt,
      firstConfirmedAt: grant.firstConfirmedAt,
      secondConfirmedAt: grant.secondConfirmedAt,
      confirmations: grant.confirmations.map((item) => ({ ...item })),
    }
  }
}
