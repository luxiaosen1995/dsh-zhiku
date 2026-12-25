/**
 * Persistent, revocable account-write authorisation.
 *
 * Schema v2: a single explicit user confirmation creates an active grant
 * (`enable`). The grant has no expiry and is bound to the Bilibili account
 * (mid) that was logged in at confirmation time. It is revoked only by an
 * explicit user action, a logout, or an account switch.
 *
 * Older schema v1 records are migrated conservatively when loaded: a complete
 * pair of confirmations whose legacy gate was on stays active; an incomplete
 * pending challenge is discarded; a legacy gate without a grant is not
 * treated as an authorisation. A damaged state file fails closed and is kept
 * as a backup next to the original. No cookie, csrf value or request header is
 * ever stored here.
 */

import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

import { safeJsonRead, safeJsonWrite, sha256Hex } from './contracts.js'

export const GRANT_SCHEMA_VERSION = 2
/** Legacy two-call challenge TTL; only used by the compatibility begin/confirm pair. */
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

function cleanConfirmations(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((item) => isPlainObject(item) && (item.stage === 1 || item.stage === 2 || item.stage === 'confirm'))
    .map((item) => ({
      stage: item.stage,
      at: typeof item.at === 'string' ? item.at : iso(0),
      requestId: typeof item.requestId === 'string' ? item.requestId : null,
    }))
}

/** Accept a complete schema-v1 two-step grant or a schema-v2 single-confirm grant. */
function cleanGrant(raw) {
  if (!isPlainObject(raw)) return null
  const mid = positiveMid(raw.accountMid)
  if (!mid || typeof raw.id !== 'string' || !raw.id) return null
  const status = raw.status === 'active' || raw.status === 'revoked' ? raw.status : null
  if (!status) return null
  const actions = cleanActions(raw.actions)
  if (actions.length === 0) return null
  const confirmations = cleanConfirmations(raw.confirmations)
  const first = confirmations.find((item) => item.stage === 1)
  const second = confirmations.find((item) => item.stage === 2)
  const single = confirmations.find((item) => item.stage === 'confirm')
  const legacyPair = Boolean(first && second)
  if (!legacyPair && !single) return null
  if (typeof raw.createdAt !== 'string' || !raw.createdAt) return null
  const legacyConfirmedAt = typeof raw.secondConfirmedAt === 'string' ? raw.secondConfirmedAt : null
  const confirmedAt =
    typeof raw.confirmedAt === 'string' && raw.confirmedAt
      ? raw.confirmedAt
      : single
        ? single.at
        : legacyConfirmedAt
  if (typeof confirmedAt !== 'string' || !confirmedAt) return null
  return {
    id: raw.id,
    accountMid: mid,
    actions,
    status,
    createdAt: raw.createdAt,
    confirmedAt,
    firstConfirmedAt:
      typeof raw.firstConfirmedAt === 'string'
        ? raw.firstConfirmedAt
        : legacyPair
          ? first.at
          : single.at,
    secondConfirmedAt: legacyConfirmedAt,
    confirmationMode: single && !legacyPair ? 'single' : legacyPair ? 'legacy-two-step' : 'single',
    confirmations,
    ...(typeof raw.requestId === 'string' && raw.requestId ? { requestId: raw.requestId } : {}),
    ...(status === 'revoked'
      ? {
          revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
          revokedBy: typeof raw.revokedBy === 'string' ? raw.revokedBy : 'unspecified',
        }
      : {}),
  }
}

function emptyState() {
  return { grants: [], pending: null, migration: null }
}

function cleanPending(pending) {
  if (!isPlainObject(pending)) return null
  const mid = positiveMid(pending.accountMid)
  const actions = cleanActions(pending.actions)
  const expiresAt = toMillis(pending.expiresAt)
  const createdAt = toMillis(pending.createdAt)
  if (!mid || !actions.length || typeof pending.tokenHash !== 'string' || pending.tokenHash.length !== 64 || !Number.isFinite(expiresAt) || !Number.isFinite(createdAt)) {
    return null
  }
  return {
    tokenHash: pending.tokenHash,
    accountMid: mid,
    actions,
    createdAt: iso(createdAt),
    firstConfirmedAt: iso(createdAt),
    expiresAt: iso(expiresAt),
    requestId: typeof pending.requestId === 'string' ? pending.requestId : null,
  }
}

function cleanState(data) {
  const state = emptyState()
  if (!isPlainObject(data)) return state
  state.grants = (Array.isArray(data.grants) ? data.grants : []).map(cleanGrant).filter(Boolean)
  state.pending = cleanPending(data.pending)
  if (isPlainObject(data.migration) && Array.isArray(data.migration.notes)) {
    state.migration = {
      fromSchemaVersion: data.migration.fromSchemaVersion ?? 1,
      at: typeof data.migration.at === 'string' ? data.migration.at : null,
      notes: data.migration.notes.filter((note) => isPlainObject(note) && typeof note.code === 'string'),
    }
  }
  return state
}

/**
 * Local grant ledger. One optional legacy pending challenge and an append-only
 * grant history (the current active grant is the only authority, derived from
 * the ledger itself; gates.json is never consulted for authorisation).
 */
export class GrantStore {
  constructor({ path = null, now = () => Date.now(), idGenerator = () => randomUUID(), legacyAccountWrites = null } = {}) {
    this.path = typeof path === 'string' && path ? path : null
    this.now = now
    this.idGenerator = idGenerator
    this.state = emptyState()
    this.loadError = null
    this.lastPersistError = null
    this.loadedSchemaVersion = null
    this.migration = null
    this.dirty = false
    this.load({ legacyAccountWrites })
  }

  currentMillis() {
    return toMillis(this.now())
  }

  corrupt(code, message) {
    const at = iso(this.currentMillis())
    let backupPath = null
    try {
      if (this.path && fs.existsSync(this.path)) {
        backupPath = `${this.path}.corrupt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        fs.copyFileSync(this.path, backupPath)
      }
    } catch {
      backupPath = null
    }
    this.state = emptyState()
    this.migration = null
    this.loadedSchemaVersion = null
    this.dirty = false
    this.loadError = { code, message, path: this.path, at, backupPath }
    return this.state
  }

  load({ legacyAccountWrites = null } = {}) {
    this.state = emptyState()
    this.loadError = null
    this.lastPersistError = null
    this.loadedSchemaVersion = null
    this.migration = null
    this.dirty = false
    if (!this.path || !fs.existsSync(this.path)) return this.state
    const result = safeJsonRead(this.path)
    if (!result.ok) return this.corrupt('GRANTS_STATE_CORRUPTED', `could not read account-write grants: ${result.message}`)
    if (!isPlainObject(result.data)) return this.corrupt('GRANTS_STATE_CORRUPTED', 'account-write grants must be an object')
    const rawSchema = result.data.schemaVersion === undefined ? 1 : Number(result.data.schemaVersion)
    if (rawSchema !== 1 && rawSchema !== 2) {
      return this.corrupt('GRANTS_SCHEMA_UNSUPPORTED', `unsupported account-write grants schema: ${String(result.data.schemaVersion)}`)
    }
    this.loadedSchemaVersion = rawSchema
    this.state = cleanState(result.data)
    if (rawSchema === 1) this.migrateV1(legacyAccountWrites === true)
    else if (this.state.migration) this.migration = { ...this.state.migration, toSchemaVersion: 2, persisted: true }
    return this.state
  }

  migrateV1(legacyGateOn) {
    const at = iso(this.currentMillis())
    const notes = []
    const hadPending = this.state.pending !== null
    this.state.pending = null
    if (hadPending) {
      notes.push({
        code: 'LEGACY_PENDING_DISCARDED',
        message: '旧版只完成第一步确认的待确认记录已作废，不构成账号写入授权。',
      })
    }
    const actives = this.state.grants.filter((grant) => grant.status === 'active')
    let legacyGateWithoutGrant = false
    if (actives.length > 0) {
      if (legacyGateOn) {
        for (const grant of actives) grant.confirmationMode = 'legacy-two-step'
        notes.push({
          code: 'LEGACY_GRANT_KEPT',
          message: '旧版已生效的完整授权已迁移为长期授权，仍绑定原账号，无需重新确认。',
        })
      } else {
        for (const grant of actives) {
          grant.status = 'revoked'
          grant.revokedAt = at
          grant.revokedBy = 'legacy_inconsistent'
        }
        notes.push({
          code: 'LEGACY_GRANT_REVOKED',
          message: '旧版授权记录与总闸不一致（旧总闸未开启），已按撤销处理，需要重新确认一次。',
        })
      }
    } else if (legacyGateOn) {
      legacyGateWithoutGrant = true
      notes.push({
        code: 'LEGACY_GATE_WITHOUT_GRANT',
        message: '旧版总闸为开启但缺少完整授权记录，未开启授权，需要重新确认一次。',
      })
    }
    this.state.migration = { fromSchemaVersion: 1, at, notes }
    this.migration = {
      fromSchemaVersion: 1,
      toSchemaVersion: 2,
      at,
      legacyGateWasOn: legacyGateOn,
      legacyGateWithoutGrant,
      notes: notes.map((note) => ({ ...note })),
      persisted: false,
    }
    // Persist the migrated v2 ledger. A failed migration write keeps the
    // migrated in-memory view (fail-safe, never broader than the old state)
    // and is retried/reported through lastPersistError.
    try {
      this.persist()
      this.migration.persisted = true
    } catch {
      this.migration.persisted = false
      this.migration.error = this.lastPersistError ? this.lastPersistError.message : 'persist failed'
      if (this.lastPersistError) this.lastPersistError.operation = 'migration'
    }
  }

  persist() {
    if (!this.path) {
      this.lastPersistError = null
      this.dirty = false
      return true
    }
    try {
      safeJsonWrite(this.path, {
        schemaVersion: GRANT_SCHEMA_VERSION,
        updatedAt: iso(this.currentMillis()),
        grants: this.state.grants,
        pending: this.state.pending,
        ...(this.state.migration ? { migration: this.state.migration } : {}),
      })
      this.lastPersistError = null
      this.dirty = false
      return true
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'unknown error'
      this.lastPersistError = {
        code: 'GRANT_PERSIST_FAILED',
        message: `could not persist account-write grants: ${message}`,
        path: this.path,
        at: iso(this.currentMillis()),
        operation: this.lastPersistError && this.lastPersistError.operation ? this.lastPersistError.operation : null,
      }
      this.dirty = true
      throw new GrantError('GRANT_PERSIST_FAILED', this.lastPersistError.message, { path: this.path })
    }
  }

  /** Retry a write whose in-memory state is ahead of disk (e.g. a failed revocation). */
  retryPersist() {
    if (!this.dirty) return false
    try {
      return this.persist()
    } catch {
      return false
    }
  }

  activeGrant() {
    for (let index = this.state.grants.length - 1; index >= 0; index -= 1) {
      if (this.state.grants[index].status === 'active') return this.state.grants[index]
    }
    return null
  }

  lastRevokedGrant() {
    for (let index = this.state.grants.length - 1; index >= 0; index -= 1) {
      if (this.state.grants[index].status === 'revoked') return this.state.grants[index]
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

  /**
   * Single-confirmation enable. Persists the new active grant before it
   * becomes visible; if the write fails the in-memory ledger is rolled back so
   * memory and disk never disagree about being enabled.
   */
  enable({ accountMid, actions, requestId = null } = {}) {
    const mid = positiveMid(accountMid)
    if (!mid) throw new GrantError('AUTH_REQUIRED', 'an authenticated Bilibili account is required')
    const scope = cleanActions(actions)
    if (scope.length === 0) throw new GrantError('GRANT_SCOPE_REQUIRED', 'a grant needs at least one action')
    const existing = this.activeGrant()
    if (existing) return { grant: existing, created: false, alreadyActive: true }
    const at = this.currentMillis()
    const grantId = String(this.idGenerator())
    if (!grantId || grantId === 'undefined') throw new GrantError('GRANT_ID_FAILED', 'could not allocate a grant id')
    const normalizedRequestId =
      typeof requestId === 'string' && requestId.trim() ? requestId.trim().slice(0, 128) : String(this.idGenerator())
    const grant = {
      id: grantId,
      accountMid: mid,
      actions: [...scope],
      status: 'active',
      createdAt: iso(at),
      confirmedAt: iso(at),
      firstConfirmedAt: iso(at),
      secondConfirmedAt: null,
      confirmationMode: 'single',
      requestId: normalizedRequestId,
      confirmations: [{ stage: 'confirm', at: iso(at), requestId: normalizedRequestId }],
    }
    const previousPending = this.state.pending
    this.state.grants.push(grant)
    this.state.pending = null
    try {
      this.persist()
    } catch (cause) {
      // Roll back memory: a failed disk write must never leave the gate open.
      this.state.grants.pop()
      this.state.pending = previousPending
      this.dirty = false
      if (this.lastPersistError) this.lastPersistError.operation = 'enable'
      throw cause
    }
    return { grant, created: true, alreadyActive: false }
  }

  /** Legacy internal first call kept for compatibility; never exposed as UI. */
  begin({ accountMid, actions, requireNoActive = true } = {}) {
    const mid = positiveMid(accountMid)
    if (!mid) throw new GrantError('AUTH_REQUIRED', 'an authenticated Bilibili account is required')
    const scope = cleanActions(actions)
    if (scope.length === 0) throw new GrantError('GRANT_SCOPE_REQUIRED', 'a grant needs at least one action')
    if (this.state.pending && this.currentMillis() >= toMillis(this.state.pending.expiresAt)) {
      this.state.pending = null
    }
    if (requireNoActive && this.activeGrant()) {
      throw new GrantError('GRANT_ALREADY_ACTIVE', 'account-write authorisation is already active; revoke it before requesting another')
    }
    const at = this.currentMillis()
    const challengeId = String(this.idGenerator())
    if (!challengeId || challengeId === 'undefined') throw new GrantError('GRANT_ID_FAILED', 'could not allocate a challenge id')
    const requestId = String(this.idGenerator())
    const previousPending = this.state.pending
    this.state.pending = {
      tokenHash: sha256Hex(challengeId),
      accountMid: mid,
      actions: scope,
      createdAt: iso(at),
      firstConfirmedAt: iso(at),
      expiresAt: iso(at + GRANT_CHALLENGE_TTL_MS),
      requestId,
    }
    try {
      this.persist()
    } catch (cause) {
      this.state.pending = previousPending
      if (this.lastPersistError) this.lastPersistError.operation = 'begin'
      throw cause
    }
    return {
      challengeId,
      accountMid: mid,
      actions: [...scope],
      firstConfirmedAt: iso(at),
      expiresAt: iso(at + GRANT_CHALLENGE_TTL_MS),
    }
  }

  /** Legacy internal second call kept for compatibility; the UI never uses it. */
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
    for (const old of this.state.grants) {
      if (old.status === 'active') {
        old.status = 'revoked'
        old.revokedAt = iso(at)
        old.revokedBy = 'superseded'
      }
    }
    const grantId = String(this.idGenerator())
    const requestId = String(this.idGenerator())
    if (!grantId || grantId === 'undefined') throw new GrantError('GRANT_ID_FAILED', 'could not allocate a grant id')
    const grant = {
      id: grantId,
      accountMid: mid,
      actions: [...pending.actions],
      status: 'active',
      createdAt: iso(at),
      confirmedAt: iso(at),
      firstConfirmedAt: pending.firstConfirmedAt,
      secondConfirmedAt: iso(at),
      confirmationMode: 'legacy-two-step',
      requestId,
      confirmations: [
        { stage: 1, at: pending.firstConfirmedAt, requestId: pending.requestId },
        { stage: 2, at: iso(at), requestId },
      ],
    }
    const previousPending = this.state.pending
    this.state.grants.push(grant)
    this.state.pending = null
    try {
      this.persist()
    } catch (cause) {
      this.state.grants.pop()
      this.state.pending = previousPending
      if (this.lastPersistError) this.lastPersistError.operation = 'confirm'
      throw cause
    }
    return { ...grant, actions: [...grant.actions], confirmations: grant.confirmations.map((item) => ({ ...item })) }
  }

  /**
   * Revoke immediately in memory, then persist. A failed persistence keeps the
   * revocation effective for this process, marks the ledger dirty (so a later
   * success is retried), and reports the failure to the caller.
   */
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
    let persisted = true
    let warning = null
    if (revoked || hadPending) {
      try {
        this.persist()
      } catch (cause) {
        persisted = false
        warning = cause instanceof Error ? cause.message : String(cause)
        this.dirty = true
        if (this.lastPersistError) this.lastPersistError.operation = 'revoke'
      }
    }
    return { revoked, persisted, warning }
  }

  publicGrant(grant = this.activeGrant()) {
    if (!grant) return null
    return {
      id: grant.id,
      accountMid: grant.accountMid,
      actions: [...grant.actions],
      status: grant.status,
      createdAt: grant.createdAt,
      confirmedAt: grant.confirmedAt ?? grant.secondConfirmedAt ?? null,
      firstConfirmedAt: grant.firstConfirmedAt ?? grant.confirmedAt ?? null,
      secondConfirmedAt: grant.secondConfirmedAt ?? null,
      confirmationMode: grant.confirmationMode ?? 'single',
      requestId: grant.requestId ?? null,
      confirmations: grant.confirmations.map((item) => ({ ...item })),
    }
  }
}
