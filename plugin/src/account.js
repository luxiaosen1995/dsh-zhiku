/**
 * dsh-zhiku account surface.
 *
 * This module owns the end-level write gate, the structural account actions
 * (13 account writes, auth reads, favourites / follows / to-view lists) and the
 * refusal path when no account transport is configured.
 *
 * It performs no network I/O itself: every account call leaves the process only
 * through an explicitly injected transport (the real one lives in
 * `bili-account.js` and is built only when a `getCookie` callback is supplied).
 * The gatekeeper from `gates.js` enforces the gate, one-object rule, two
 * confirmations, the serialized queue, the 2-5 second jitter and the 412/429
 * breaker. A disabled gate returns `TOTAL_GATE_OFF` before the transport is
 * inspected, so no credential or network is touched in that path.
 *
 * Two transport shapes are accepted:
 *   - a function `(call) => Promise` (the gates.js contract), and/or
 *   - a Bilibili account transport object from `bili-account.js`
 *     (`{authStatus, favRead, favoriteDuplicates, write, ...}`), or a
 *     `getCookie` callback that builds one.
 *
 * Favourite reads (`fav_read`, `favorite_duplicates`) are local read paths and
 * never require the accountWrites gate. Favourite writes (`fav-add`,
 * `fav-remove`) always go through `writeAction` → the gatekeeper.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  CONFIRMATIONS_REQUIRED,
  DEFAULT_GATES,
  GATE_NAMES,
  WRITE_ACTIONS,
  countConfirmations,
  createGatekeeper,
  normalizeGates,
  readGates,
} from './gates.js'
import {
  appendJournalEntry,
  buildRollbackPlan,
  checkRollbackPrecondition,
  readBatches,
  readJournal,
  upsertBatch,
} from './journal.js'
import { applyReconcile, planReconcile } from './reconcile.js'
import { collectionFolderName, mirrorCollectionIndex } from './paths.js'
import {
  collectionIdForFavorite,
  mergeCollectionSnapshot,
  normalizeCollection,
  validateCollection,
} from './collections.js'
import {
  assertCredentialFree,
  canonicalJson,
  safeJsonRead,
  safeJsonWrite,
  sha256Hex,
} from './contracts.js'
import {
  BILI_ACCOUNT_WRITE_ACTIONS,
  createBilibiliTransport,
  findFavoriteDuplicates,
  normalizeFolderId,
} from './bili-account.js'

export const ACCOUNT_ACTIONS = Object.freeze([...WRITE_ACTIONS])

export const ACCOUNT_READ_ACTIONS = Object.freeze([
  'auth_status',
  'login_qr',
  'login_qr_poll',
  'logout',
  'fav_read',
  'favorite_duplicates',
  'follow_read',
  'toview_read',
])

export const FAVORITE_ORGANIZE_JOURNAL = 'favorite-organize.json'

const ORGANIZE_JOURNAL_MAX_ENTRIES = 20
// The real Bilibili transport carries both favourite membership changes and
// folder operations. Moving a video is orchestrated by `moveFavorite` as
// fav-add (target) followed by fav-remove (source); both are journaled.
const FAVORITE_ACTIONS = BILI_ACCOUNT_WRITE_ACTIONS

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const messageOf = (cause) =>
  cause instanceof Error ? cause.message : String(cause ?? 'unknown error')

const codeOf = (cause, fallback) =>
  typeof cause?.code === 'string' && cause.code ? cause.code : fallback

/** Normalize one membership id for set comparison (folders come back as numbers or strings). */
function membershipKey(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  const text = String(value ?? '').trim()
  return /^\d+$/.test(text) ? String(Number(text)) : text
}

/** Identity of the video an object points at: bvid when present, else aid. */
function videoKeyOf(object) {
  const row = isPlainObject(object) ? object : {}
  if (typeof row.bvid === 'string' && row.bvid) return `bvid:${row.bvid}`
  const aid = Number(row.aid)
  if (Number.isSafeInteger(aid) && aid > 0) return `aid:${aid}`
  return null
}

/**
 * Expected memberships for one rollback item after a partial rollback: start
 * from the batch final state and apply the inversions that already succeeded
 * for the same video (a successful `fav-remove` delists the folder; a
 * successful `fav-add` relists it).
 */
function expectedMembershipsAfterReversals(item, successfulReversals) {
  const base = Array.isArray(item?.batchExpectedMemberships)
    ? item.batchExpectedMemberships
    : Array.isArray(item?.expectedMemberships)
      ? item.expectedMemberships
      : Array.isArray(item?.afterExpected?.memberships)
        ? item.afterExpected.memberships
        : []
  const expected = new Set(base.map(membershipKey))
  const itemVideo = videoKeyOf(item?.object)
  for (const reversal of Array.isArray(successfulReversals) ? successfulReversals : []) {
    if (!isPlainObject(reversal) || reversal.outcome !== 'OK') continue
    if (reversal.action !== 'fav-add' && reversal.action !== 'fav-remove') continue
    const reversalVideo = videoKeyOf(reversal.object)
    const applies =
      itemVideo && reversalVideo ? itemVideo === reversalVideo : reversal.reversalOf === item?.reversalOfSeq
    if (!applies) continue
    const folderId = Number(reversal.object?.folderId)
    if (!Number.isSafeInteger(folderId) || folderId <= 0) continue
    if (reversal.action === 'fav-remove') expected.delete(String(folderId))
    else expected.add(String(folderId))
  }
  return [...expected]
}

/** Normalize whatever the host credential service hands back. The account
 * layer only needs the value; the state string keeps "empty" and "unreadable"
 * apart so a host failure is never reported as "not logged in". */
function normalizeCookieResolution(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return text
      ? { state: 'configured', value: text, source: 'provider' }
      : { state: 'empty', value: '', source: 'provider' }
  }
  if (isPlainObject(value)) {
    const raw = typeof value.value === 'string' ? value.value.trim() : ''
    const state = typeof value.state === 'string' ? value.state : raw ? 'configured' : 'empty'
    if (state === 'configured' && raw) {
      return {
        state: 'configured',
        value: raw,
        source: typeof value.source === 'string' ? value.source : 'provider',
      }
    }
    if (state === 'error') {
      return {
        state: 'error',
        value: '',
        source: typeof value.source === 'string' ? value.source : 'provider',
        code: typeof value.code === 'string' && value.code ? value.code : 'COOKIE_RESOLVE_FAILED',
        message: typeof value.message === 'string' && value.message ? value.message : '读取凭据失败',
      }
    }
    if (state === 'unavailable') {
      return {
        state: 'unavailable',
        value: '',
        source: typeof value.source === 'string' ? value.source : 'provider',
        code:
          typeof value.code === 'string' && value.code
            ? value.code
            : 'COOKIE_RESOLVE_UNAVAILABLE',
        message:
          typeof value.message === 'string' && value.message
            ? value.message
            : '宿主凭据服务不可读',
      }
    }
    return {
      state: 'empty',
      value: '',
      source: typeof value.source === 'string' ? value.source : 'provider',
    }
  }
  return { state: 'empty', value: '', source: 'provider' }
}

const nowMillis = (value) => {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? Date.now() : parsed
}

/** Extract the `{ok, collections}` snapshot from either transport wrapper. */
function snapshotOf(result) {
  if (!isPlainObject(result)) return null
  if (Array.isArray(result.collections)) return result
  if (isPlainObject(result.data) && Array.isArray(result.data.collections)) return result.data
  return null
}

/**
 * Merge configuration defaults with persisted gates. A gates file, when it
 * exists, is authoritative: the local switch belongs to the user, not to a
 * deployment default.
 */
function initialGates(config, paths) {
  if (paths?.gatesFile && fs.existsSync(paths.gatesFile)) {
    try {
      return readGates(paths.gatesFile)
    } catch {
      // A corrupt gate file must fail safe, not silently enable writes.
      return { ...DEFAULT_GATES, accountWrites: false }
    }
  }
  const fromConfig = {}
  for (const key of GATE_NAMES) {
    if (typeof config?.[key] === 'boolean') fromConfig[key] = config[key]
  }
  return normalizeGates({ ...DEFAULT_GATES, ...fromConfig })
}

function notConfigured(action) {
  return {
    ok: false,
    code: 'NOT_CONFIGURED',
    requestSent: false,
    action,
    message:
      '账号通道未配置：本构建只提供本地只读能力，未注入账号 transport，不会伪造成功。',
  }
}

/**
 * Build the favourite-organizing plan from one `fav_read` snapshot.
 *
 * `keep` is a global folder id; `targetByBvid` maps one bvid to a folder id and
 * wins over `keep`. There is no implicit guess: a duplicate group without an
 * explicit target stays unresolved, and the dry-run plan then has
 * `removeFrom: []` so it can never describe a deletion without a keep target.
 *
 * @param {object} snapshot result of `fav_read`
 * @param {{keep?: unknown, targetByBvid?: Record<string, unknown>}} [options]
 * @returns {{
 *   keepFolderId: number|null,
 *   items: Array<object>,
 *   unresolved: string[],
 *   duplicates: Array<object>,
 *   scanned: {folders: number, entries: number, duplicates: number}
 * }}
 */
export function planFavoriteOrganize(snapshot, { keep, targetByBvid } = {}) {
  const found = findFavoriteDuplicates(snapshot)
  const keepFolderId = normalizeFolderId(keep)
  const targets = isPlainObject(targetByBvid) ? targetByBvid : null

  const aids = new Map()
  const collections = Array.isArray(snapshot?.collections) ? snapshot.collections : []
  for (const collection of collections) {
    if (!isPlainObject(collection) || !Array.isArray(collection.entries)) continue
    for (const entry of collection.entries) {
      if (!isPlainObject(entry) || typeof entry.bvid !== 'string') continue
      const aid = Number(entry.aid)
      if (!aids.has(entry.bvid) && Number.isSafeInteger(aid) && aid > 0) {
        aids.set(entry.bvid, aid)
      }
    }
  }

  const items = found.duplicates.map((group) => {
    // An explicit per-video mapping wins over the global keep. If the mapping is
    // present but invalid, stay unresolved instead of silently removing from the
    // other folders; only an absent mapping falls back to `keep`.
    const mapped =
      targets !== null && Object.prototype.hasOwnProperty.call(targets, group.bvid)
        ? normalizeFolderId(targets[group.bvid])
        : keepFolderId
    const target = mapped
    const present = target !== null && group.folderIds.includes(target)
    return {
      bvid: group.bvid,
      title: group.title,
      aid: aids.get(group.bvid) ?? null,
      keepFolderId: target,
      folderIds: group.folderIds.slice(),
      folderTitles: group.folderTitles.slice(),
      addTo: target !== null && !present ? target : null,
      removeFrom:
        target !== null
          ? group.folderIds.filter((folderId) => folderId !== target)
          : [],
    }
  })

  return {
    keepFolderId,
    items,
    unresolved: items
      .filter((item) => item.keepFolderId === null)
      .map((item) => item.bvid),
    duplicates: found.duplicates,
    scanned: found.scanned,
  }
}

/**
 * Deterministic id for one organize plan. It binds the normalized plan (keep
 * folder, per-item targets/removals, scan counts) to the account that produced
 * it. An apply must echo this id; the server re-reads the account and rebuilds
 * the plan before any write, so a stale or hand-written id can never authorize
 * a different set of removals.
 *
 * @param {ReturnType<typeof planFavoriteOrganize>} plan
 * @param {number|null} [mid]
 * @returns {string}
 */
export function favoriteOrganizePlanId(plan, mid = null) {
  const payload = {
    keepFolderId: plan?.keepFolderId ?? null,
    items: Array.isArray(plan?.items) ? plan.items : [],
    unresolved: Array.isArray(plan?.unresolved) ? plan.unresolved : [],
    scanned: isPlainObject(plan?.scanned) ? plan.scanned : {},
    mid: Number.isSafeInteger(mid) ? mid : null,
  }
  return `plan_${sha256Hex(canonicalJson(payload)).slice(0, 40)}`
}

/**
 * Create the account surface bound to one workspace.
 *
 * @param {{
 *   paths: ReturnType<import('./paths.js').resolvePaths>,
 *   config?: object,
 *   transport?: (call: {action: string, object?: unknown, payload?: unknown}) => Promise<any>,
 *   bilibiliTransport?: object,
 *   accountTransport?: object,
 *   getCookie?: () => string|Promise<string>|null,
 *   resolveCookie?: () => Promise<{state?: string, value?: string, source?: string, code?: string, message?: string}|string|null>,
 *   fetchImpl?: typeof fetch,
 *   userAgent?: string,
 *   referer?: string,
 *   timeoutMs?: number,
 *   store?: object,
 *   syncFavorites?: (context: {existing: object|null, incoming: object, now: string}) => object,
 *   now?: () => number|Date|string,
 *   random?: () => number,
 *   sleep?: (milliseconds: number) => Promise<void>,
 *   journalPath?: string,
 * }} options
 */
export function createAccount(options = {}) {
  const { paths, config = {}, transport, now, random, sleep } = options
  const store = options.store ?? null
  const mergeHelper = typeof options.syncFavorites === 'function' ? options.syncFavorites : null
  const mode = config.mode === 'demo' || config.demo === true ? 'demo' : 'live'
  const journalPath =
    options.journalPath ??
    (paths?.localDir ? path.join(paths.localDir, 'write-journal.json') : undefined)

  // Credentials are resolved per operation, never cached as a long-lived fact.
  // The host credential service is authoritative; a legacy sync getCookie (or a
  // Promise-returning one) is wrapped so every account call awaits it exactly
  // once. The resolved value lives in this closure and is handed to the real
  // transport only for the duration of that call.
  const cookieProvider =
    typeof options.resolveCookie === 'function'
      ? options.resolveCookie
      : typeof options.getCookie === 'function'
        ? options.getCookie
        : null
  let cookieValue = ''
  let cookieState = { state: cookieProvider ? 'unresolved' : 'unmanaged', source: null }
  let biliTransportOwned = false

  let biliTransport = isPlainObject(options.bilibiliTransport)
    ? options.bilibiliTransport
    : isPlainObject(options.accountTransport)
      ? options.accountTransport
      : null
  if (!biliTransport && cookieProvider) {
    biliTransport = createBilibiliTransport({
      getCookie: () => cookieValue,
      fetchImpl: options.fetchImpl,
      userAgent: options.userAgent,
      referer: options.referer,
      timeoutMs: options.timeoutMs,
      enableFingerprint: options.enableFingerprint,
      minRequestIntervalMs: options.minRequestIntervalMs,
      maxJitterMs: options.maxJitterMs,
      maxReadRetries: options.maxReadRetries,
      rateLimitCooldownMs: options.rateLimitCooldownMs,
      now,
    })
    biliTransportOwned = true
  }
  const hasBiliWrite = Boolean(biliTransport && typeof biliTransport.write === 'function')

  async function refreshCookie() {
    if (!cookieProvider || !biliTransportOwned) return { state: 'unmanaged', source: null }
    let resolution
    try {
      resolution = normalizeCookieResolution(await cookieProvider())
    } catch (cause) {
      resolution = {
        state: 'error',
        value: '',
        source: 'provider',
        code: codeOf(cause, 'COOKIE_RESOLVE_FAILED'),
        message: messageOf(cause),
      }
    }
    cookieValue = resolution.state === 'configured' ? resolution.value : ''
    cookieState = {
      state: resolution.state,
      source: resolution.source ?? null,
      ...(resolution.code ? { code: resolution.code } : {}),
    }
    return resolution
  }

  // One credential-scoped operation at a time. The resolved value lives in a
  // shared closure because bili-account's transport takes a sync `getCookie`;
  // serializing the resolve + transport call keeps one operation from observing
  // another operation's rotated credential midway.
  let cookieOperation = Promise.resolve()
  function withCookieOperation(action, operation) {
    if (!biliTransportOwned || !cookieProvider) {
      return Promise.resolve().then(() => ({ value: operation() }))
    }
    const run = cookieOperation.then(async () => {
      const resolution = await refreshCookie()
      const failure = cookieFailureOf(resolution, action)
      if (failure) return { cookieFailure: failure }
      return { value: await operation() }
    })
    cookieOperation = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function cookieFailureOf(resolution, action) {
    if (!resolution || (resolution.state !== 'error' && resolution.state !== 'unavailable')) {
      return null
    }
    return {
      ok: false,
      code: resolution.code || 'COOKIE_RESOLVE_FAILED',
      requestSent: false,
      retried: false,
      action,
      cookieState: resolution.state,
      message: resolution.message || '读取宿主凭据失败，未发起请求',
    }
  }

  function biliWrite(call) {
    if (!biliTransportOwned) {
      return Promise.resolve(biliTransport.write(call))
    }
    return (async () => {
      const outcome = await withCookieOperation(call?.action, () => biliTransport.write(call))
      return outcome.cookieFailure ?? outcome.value
    })()
  }

  // The gatekeeper sees one transport function. A Bilibili transport handles
  // favourite writes and favourite-folder create/rename/delete; a generic
  // injected transport keeps every other action.
  const writeTransport =
    typeof transport === 'function' && hasBiliWrite
      ? (call) =>
          call && FAVORITE_ACTIONS.includes(call.action)
            ? biliWrite(call)
            : transport(call)
      : typeof transport === 'function'
        ? transport
        : hasBiliWrite
          ? (call) => biliWrite(call)
          : undefined

  // Report only what the injected transport can really do. The generic
  // transport keeps the full allowlist; the real Bilibili transport reports
  // its five concrete actions. No transport means no supported write action.
  const supportedActions =
    typeof transport === 'function'
      ? [...WRITE_ACTIONS]
      : hasBiliWrite
        ? [...FAVORITE_ACTIONS]
        : []

  const gates = initialGates(config, paths)
  const gatekeeper = createGatekeeper({
    gates,
    gatesPath: paths?.gatesFile,
    journalPath,
    supportedActions,
    ...(typeof writeTransport === 'function' ? { transport: writeTransport } : {}),
    ...(typeof now === 'function' ? { now } : {}),
    ...(typeof random === 'function' ? { random } : {}),
    ...(typeof sleep === 'function' ? { sleep } : {}),
  })

  // One in-process writer at a time: syncing favourites and applying an
  // organize plan both rewrite the collection indexes. Overlapping callers get
  // ACCOUNT_BUSY instead of writing from the same stale snapshot. This is a
  // per-account mutex; no cross-process lock is introduced here.
  let collectionsBusy = false
  function tryAcquireCollections(action) {
    if (collectionsBusy) {
      return {
        ok: false,
        code: 'ACCOUNT_BUSY',
        action,
        requestSent: false,
        message: '另一个收藏夹同步或整理正在进行，请稍后重试',
      }
    }
    collectionsBusy = true
    return null
  }
  function releaseCollections() {
    collectionsBusy = false
  }

  // Plan ids already applied successfully. A replay of the same id is refused
  // until the user previews again; the set is bounded because it is only a
  // local replay guard, not a durable ledger.
  const consumedPlanIds = new Set()
  function rememberConsumedPlan(planId) {
    consumedPlanIds.add(planId)
    while (consumedPlanIds.size > 32) {
      const oldest = consumedPlanIds.values().next().value
      consumedPlanIds.delete(oldest)
    }
  }

  let session = { authenticated: false, mid: null, uname: '' }
  // Last *definitive* probe. A 412/429/timeout must not overwrite this and must
  // not be presented as a fresh "authenticated" result.
  let lastKnown = null

  function isoNow() {
    const value = typeof now === 'function' ? now() : now
    return new Date(nowMillis(value)).toISOString()
  }

  function rememberSession(result) {
    if (!isPlainObject(result)) return
    if (result.ok === true && result.authenticated === true) {
      const next = {
        authenticated: true,
        mid: Number.isSafeInteger(result.mid) ? result.mid : null,
        uname: typeof result.uname === 'string' ? result.uname : '',
      }
      session = next
      lastKnown = { ...next, checkedAt: isoNow() }
      return
    }
    if (result.code === 'AUTH_REQUIRED') {
      session = { authenticated: false, mid: null, uname: '' }
      lastKnown = {
        ...session,
        checkedAt: isoNow(),
        reason: result.requestSent === false ? 'credential_missing' : 'expired',
      }
    }
  }

  function getGates() {
    return { ...gatekeeper.getGates() }
  }

  function status() {
    const snapshot = gatekeeper.status()
    const reportedSupported = [
      ...supportedActions,
      ...(supportedActions.includes('fav-add') && supportedActions.includes('fav-remove')
        ? ['fav-move']
        : []),
    ]
    return {
      ok: true,
      authenticated: session.authenticated,
      session: { ...session },
      lastKnown: lastKnown ? { ...lastKnown } : null,
      credential: { ...cookieState },
      mode,
      gate: { ...snapshot.gates },
      gates: { ...snapshot.gates },
      actions: [...ACCOUNT_ACTIONS],
      supportedActions: reportedSupported,
      transportConfigured: Boolean(snapshot.transportConfigured || biliTransport),
      breaker: snapshot.breaker,
      queueDepth: snapshot.queueDepth,
      journalEntries: snapshot.journalEntries,
    }
  }

  /**
   * Persist one gate. The gatekeeper owns the local file write; a credential is
   * never involved. Throws `GateError` for an unknown gate or non-boolean.
   */
  function setGate(gate, value) {
    const next = gatekeeper.setGate(gate, value)
    return { ok: true, gates: { ...next } }
  }

  /**
   * Run one account write through the full gate chain. A disabled gate returns
   * `TOTAL_GATE_OFF` before the transport exists in the call path; with the gate
   * on but no transport, the result is `NOT_CONFIGURED`, never a fake success.
   */
  // -------------------------------------------------------------------------
  // P6 · account write journal v2 (ndjson) + batch index + rollback
  // -------------------------------------------------------------------------
  function journalPathsReady() {
    return Boolean(paths && paths.accountJournalFile && paths.accountBatchesFile)
  }

  function stampCompact() {
    return String(isoNow()).slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  }

  function newBatchId(prefix = 'batch') {
    const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
    return `${prefix}_${stampCompact()}_${rand}`
  }

  function journalObjectOf(object) {
    const raw = isPlainObject(object) ? object : {}
    const picked = {}
    if (typeof raw.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(raw.bvid)) picked.bvid = raw.bvid
    const aid = Number(raw.aid)
    if (Number.isSafeInteger(aid) && aid > 0) picked.aid = aid
    const folderId = Number(raw.folderId)
    if (Number.isSafeInteger(folderId) && folderId > 0) picked.folderId = folderId
    if (typeof raw.folderTitle === 'string' && raw.folderTitle.trim()) picked.folderTitle = raw.folderTitle.trim()
    for (const key of ['title', 'previousTitle']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) picked[key] = raw[key].trim().slice(0, 120)
    }
    if (raw.privacy === 0 || raw.privacy === 1 || raw.privacy === '0' || raw.privacy === '1') {
      picked.privacy = Number(raw.privacy) === 1 ? 1 : 0
    }
    return picked
  }

  function membershipsFromSnapshot(snapshot, object) {
    if (!isPlainObject(snapshot)) return null
    // The real transport answers a targeted membership lookup with a flat id
    // list; generic/legacy transports return a full favourite snapshot.
    if (Array.isArray(snapshot.memberships)) {
      return [...new Set(snapshot.memberships.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
        .sort((a, b) => a - b)
    }
    if (!Array.isArray(snapshot.collections)) return null
    const target = journalObjectOf(object)
    if (!target.bvid && !target.aid) return []
    const folders = []
    for (const col of snapshot.collections) {
      const sourceId = Number(col?.sourceId)
      if (!Number.isSafeInteger(sourceId) || sourceId <= 0) continue
      const rows = Array.isArray(col.entries) ? col.entries : []
      const hit = rows.some((entry) => {
        if (!isPlainObject(entry)) return false
        if (target.bvid && entry.bvid === target.bvid) return true
        return !target.bvid && Boolean(target.aid) && Number(entry.aid) === target.aid
      })
      if (hit) folders.push(sourceId)
    }
    return [...new Set(folders)].sort((a, b) => a - b)
  }

  async function readMembershipSnapshot(object) {
    if (!biliTransport || typeof biliTransport.favRead !== 'function') return null
    try {
      // Real Bilibili transport: one ids request per folder instead of paging
      // every title. This keeps a real write/rollback fast and avoids opening
      // the rate-limit breaker before the actual write is even queued.
      if (
        isPlainObject(object) &&
        typeof biliTransport.membershipsForVideo === 'function' &&
        (object.bvid || Number(object.aid) > 0)
      ) {
        const fast = await biliTransport.membershipsForVideo(object)
        if (fast && fast.ok === true && Array.isArray(fast.memberships)) {
          return { memberships: fast.memberships }
        }
        if (fast && fast.requestSent === true && (fast.code === 'HTTP_412' || fast.code === 'HTTP_429')) {
          return null
        }
        // An auth/read failure for the fast path falls through to a normal
        // read only when that is still possible; it is never treated as empty.
      }
      const read = await readViaTransport('fav_read', undefined)
      if (!read || read.ok !== true) return null
      return snapshotOf(read)
    } catch (cause) {
      return null
    }
  }

  function expectedAfterOf(action, before, object) {
    if (!before || !Array.isArray(before.memberships)) return null
    const folderId = Number(object?.folderId)
    if (!Number.isSafeInteger(folderId) || folderId <= 0) return null
    const set = new Set(before.memberships.map((value) => String(value)))
    if (action === 'fav-add') set.add(String(folderId))
    else if (action === 'fav-remove') set.delete(String(folderId))
    else return null
    return { memberships: [...set].sort() }
  }

  function appendJournalV2(entry) {
    if (!journalPathsReady()) return null
    try {
      const result = appendJournalEntry(paths, entry, { now })
      return result && result.ok ? result.entry : null
    } catch (cause) {
      return null
    }
  }

  function upsertBatchV2(batch) {
    if (!journalPathsReady()) return null
    try {
      const result = upsertBatch(paths, batch, { now })
      return result && result.ok ? result.batch ?? true : null
    } catch (cause) {
      return null
    }
  }

  function applyLocalIndexForSteps(steps) {
    try {
      if (store && typeof store.applyFavoriteRemovals === 'function') {
        store.applyFavoriteRemovals(steps)
      }
      if (
        store &&
        typeof store.getCollection === 'function' &&
        typeof store.saveCollection === 'function'
      ) {
        for (const step of Array.isArray(steps) ? steps : []) {
          if (!step || step.ok !== true || step.action !== 'fav-add') continue
          const folderId = Number(step.folderId)
          const bvid = typeof step.bvid === 'string' ? step.bvid : ''
          if (!Number.isSafeInteger(folderId) || folderId <= 0 || !bvid) continue
          const collection = store.getCollection('fav_' + folderId)
          if (!collection || !Array.isArray(collection.entries)) continue
          if (collection.entries.some((entry) => entry && entry.bvid === bvid)) continue
          const next = Object.assign({}, collection, {
            entries: collection.entries.concat([
              {
                bvid,
                ...(Number.isSafeInteger(Number(step.aid)) && Number(step.aid) > 0 ? { aid: Number(step.aid) } : {}),
                ...(typeof step.title === 'string' && step.title.trim() ? { title: step.title.trim() } : {}),
              },
            ]),
            updatedAt: isoNow(),
          })
          let validation
          try {
            validation = validateCollection(next)
          } catch (cause) {
            validation = { ok: false }
          }
          if (validation && validation.ok) {
            store.saveCollection(next)
            mirrorCollectionIndex(paths, next)
          }
        }
      }
    } catch (cause) {
      /* local mirror update is best effort; the account state is authoritative */
    }
  }

  /** Apply the just-confirmed local index change so the panel can refresh
   *  immediately, while the remote account remains authoritative. A later full
   *  sync overwrites/reconciles these rows with the real snapshot. */
  function applyLocalAfterWrite(action, object, result) {
    if (!result || result.ok !== true || !store || typeof store.saveCollection !== 'function') return
    try {
      if (action === 'fav-add' || action === 'fav-remove') {
        applyLocalIndexForSteps([{
          action,
          ok: true,
          bvid: object?.bvid,
          aid: object?.aid,
          title: object?.title,
          folderId: object?.folderId,
        }])
        return
      }
      const folderId = Number(object?.folderId ?? result.folderId)
      if (!Number.isSafeInteger(folderId) || folderId <= 0) return
      const id = collectionIdForFavorite(folderId)
      let existing = null
      try {
        existing = store.getCollection(id)
      } catch {
        existing = null
      }
      const stamp = isoNow()
      if (action === 'folder-create') {
        if (existing) return
        const created = normalizeCollection({
          schemaVersion: 1,
          id,
          source: 'bilibili',
          sourceId: folderId,
          title: result.title || object?.title || `收藏夹 ${folderId}`,
          entries: [],
          fetchedAt: stamp,
          updatedAt: stamp,
          local: { dirName: id },
        })
        store.saveCollection(created)
        mirrorCollectionIndex(paths, created)
        return
      }
      if (!existing) return
      if (action === 'folder-rename') {
        const local = isPlainObject(existing.local) ? { ...existing.local } : {}
        // Freeze the old directory before a title change so legacy collections
        // without local.dirName do not start pointing at a new folder.
        if (!local.dirName) local.dirName = collectionFolderName(existing)
        const next = {
          ...existing,
          title: result.title || object?.title || existing.title,
          local,
          updatedAt: stamp,
        }
        const validation = validateCollection(next)
        if (validation && validation.ok) {
          store.saveCollection(next)
          mirrorCollectionIndex(paths, next)
        }
        return
      }
      if (action === 'folder-delete') {
        const next = {
          ...existing,
          local: { ...(isPlainObject(existing.local) ? existing.local : {}), archivedAt: stamp },
          updatedAt: stamp,
        }
        const validation = validateCollection(next)
        if (validation && validation.ok) {
          store.saveCollection(next)
          mirrorCollectionIndex(paths, next)
        }
      }
    } catch {
      // Local mirror is best effort; a failed refresh must not turn a confirmed
      // remote write into a fake failure. The caller can run a full sync.
    }
  }

  function buildReconcilePlan({ localCollections, incoming, notes, snapshotComplete, stamp }) {
    const plan = planReconcile({
      collections: localCollections,
      incoming,
      notes,
      snapshotComplete,
      now: stamp,
    })
    return plan
  }

  function renameSeen(list) {
    return (Array.isArray(list) ? list : []).filter((row) => row && typeof row.id === 'string')
  }

  function summarizeReconcile(plan, applied, { incomplete, nowIso }) {
    if (!plan || !isPlainObject(plan)) return null
    const errors = [
      ...(Array.isArray(plan.errors) ? plan.errors : []),
      ...(isPlainObject(applied) && Array.isArray(applied.errors) ? applied.errors : []),
    ]
    const summary = {
      ok: errors.length === 0 && plan.ok !== false,
      created: Array.isArray(plan.created) ? plan.created.slice() : [],
      renamed: Array.isArray(plan.renamed) ? plan.renamed.slice() : [],
      archived: Array.isArray(plan.archived) ? plan.archived.slice() : [],
      unarchived: Array.isArray(plan.unarchived) ? plan.unarchived.slice() : [],
      updated: Array.isArray(plan.updated) ? plan.updated.slice() : [],
      noteMemberships: isPlainObject(plan.noteMemberships) ? plan.noteMemberships : {},
      movedNotes: Array.isArray(plan.moves) ? plan.moves.length : 0,
      pendingNoteUpdates: isPlainObject(applied) && Array.isArray(applied.pendingNoteUpdates) ? applied.pendingNoteUpdates.length : 0,
      incomplete: incomplete === true,
      errors,
      at: nowIso,
    }
    return summary
  }

  /**
   * Move one video from one favourite folder to another.
   *
   * The remote account has no atomic move endpoint: this orchestrates two
   * confirmed account writes in one journal batch. Add to the target first;
   * remove from the source only if the add succeeded. A failed/partial removal
   * leaves the video in both folders (never lost) and reports partial=true so
   * the caller never claims it moved when only half happened.
   */
  async function moveFavorite(request = {}, ctx = {}) {
    const input = isPlainObject(request) ? request : {}
    const raw = isPlainObject(input.object) ? input.object : {}
    const from = normalizeFolderId(raw.fromFolderId ?? raw.from)
    const to = normalizeFolderId(raw.toFolderId ?? raw.to)
    const rawAid = Number(raw.aid)
    const aid = Number.isSafeInteger(rawAid) && rawAid > 0 ? rawAid : null
    const bvid =
      typeof raw.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(raw.bvid.trim())
        ? raw.bvid.trim()
        : ''
    const fail = (code, message, extra = {}) => ({
      ok: false,
      code,
      action: 'fav-move',
      requestSent: false,
      steps: [],
      ...(message ? { message } : {}),
      ...extra,
    })
    if (!bvid && aid === null) return fail('VIDEO_ID_REQUIRED', '移动视频需要 bvid 或数字 aid')
    if (from === null || to === null) return fail('INVALID_FOLDER_ID', '移动视频需要正整数 fromFolderId 与 toFolderId')
    if (from === to) return fail('SAME_FOLDER', '源收藏夹与目标收藏夹相同，未发起调用')
    if (gatekeeper.getGates().accountWrites !== true) {
      return gatekeeper.authorizeWrite({ action: 'fav-add', object: { bvid, aid, folderId: to }, confirm: input.confirm })
    }
    if (countConfirmations(input.confirm) < CONFIRMATIONS_REQUIRED) {
      return fail('NEEDS_TWO_CONFIRMATIONS', '移动视频需要两次确认', {
        confirmations: countConfirmations(input.confirm),
        required: CONFIRMATIONS_REQUIRED,
      })
    }
    if (typeof writeTransport !== 'function') {
      return fail('NOT_CONFIGURED', '账号通道未配置，未执行移动')
    }
    const supported = Array.isArray(gatekeeper.actions) ? gatekeeper.actions : []
    if (!supported.includes('fav-add') || !supported.includes('fav-remove')) {
      return fail('UNSUPPORTED_TRANSPORT_ACTION', '当前账号 transport 不支持移动视频所需动作')
    }
    const batchId =
      typeof ctx.batchId === 'string' && ctx.batchId ? ctx.batchId : newBatchId('move')
    const createdAt = isoNow()
    const baseObject = { ...(bvid ? { bvid } : {}), ...(aid !== null ? { aid } : {}) }
    const toStep = (action, folderId, result) => ({
      action,
      bvid: bvid || null,
      aid,
      folderId,
      ok: result?.ok === true,
      code: typeof result?.code === 'string' ? result.code : result?.ok === true ? 'OK' : 'FAILED',
      requestSent:
        result?.requestSent === true ? true : result?.requestSent === false ? false : 'unknown',
      status: Number.isInteger(result?.status) ? result.status : null,
      seq: result?.accountJournal?.doneSeq ?? null,
    })
    const steps = []
    const persistBatch = (status, reversible) => upsertBatchV2({
      batchId,
      kind: 'move',
      createdAt,
      items: steps.map((step) => ({
        action: step.action,
        object: { ...baseObject, folderId: step.folderId },
        ok: step.ok,
        code: step.code,
        requestSent: step.requestSent,
        seq: step.seq,
      })),
      status,
      reversible,
    })
    const currentMemberships = async () => {
      const snapshot = await readMembershipSnapshot(baseObject)
      return snapshot ? membershipsFromSnapshot(snapshot, baseObject) : null
    }
    const finishFailure = (code, stage, extra = {}) => {
      const anySent = steps.some((step) => step.requestSent === true)
      persistBatch('partial', false)
      return {
        ok: false,
        code: typeof code === 'string' && code ? code : 'MOVE_FAILED',
        action: 'fav-move',
        fromFolderId: from,
        toFolderId: to,
        stage,
        partial: true,
        requestSent: anySent,
        steps,
        batchId,
        ...extra,
      }
    }

    // Require a real baseline before any write: never infer "not in target"
    // from a failed or empty read. With the real transport this uses the fast
    // ids endpoint; generic transports fall back to fav_read.
    const beforeMemberships = await currentMemberships()
    if (beforeMemberships === null) {
      return fail('MOVE_STATE_UNAVAILABLE', '无法读回当前收藏归属，未发起移动')
    }
    const inSource = beforeMemberships.includes(from)
    const alreadyInTarget = beforeMemberships.includes(to)
    if (!inSource) {
      if (alreadyInTarget) {
        return {
          ok: true,
          code: 'ALREADY_MOVED',
          action: 'fav-move',
          fromFolderId: from,
          toFolderId: to,
          stage: 'done',
          alreadyMoved: true,
          partial: false,
          requestSent: false,
          steps: [],
          message: '视频已只在目标收藏夹中，无需重复写入',
        }
      }
      return fail('NOT_IN_SOURCE_FOLDER', '视频当前不在原收藏夹中，未发起移动', {
        memberships: beforeMemberships,
      })
    }
    let addSkipped = false
    if (!alreadyInTarget) {
      const addResult = await writeAction(
        {
          action: 'fav-add',
          object: { ...baseObject, folderId: to },
          confirm: input.confirm,
        },
        { batchId, kind: 'move' },
      )
      steps.push(toStep('fav-add', to, addResult))
      if (addResult?.ok !== true) {
        if (steps.some((step) => step.requestSent !== false)) {
          persistBatch('partial', false)
        } else {
          upsertBatchV2({
            batchId,
            kind: 'move',
            createdAt,
            items: steps.map((step) => ({
              action: step.action,
              object: { ...baseObject, folderId: step.folderId },
              ok: step.ok,
              code: step.code,
              requestSent: step.requestSent,
              seq: step.seq,
            })),
            status: 'failed',
            reversible: false,
          })
        }
        return {
          ok: false,
          code: addResult?.code ?? 'MOVE_ADD_FAILED',
          action: 'fav-move',
          fromFolderId: from,
          toFolderId: to,
          stage: 'add',
          partial: false,
          requestSent:
            addResult?.requestSent === true ? true : addResult?.requestSent === false ? false : 'unknown',
          steps,
          batchId,
          message: '未确认加入目标收藏夹；没有从原收藏夹移除任何内容',
          ...(typeof addResult?.message === 'string' ? { detail: addResult.message } : {}),
        }
      }
      // code 0 from the deal endpoint is not proof of membership. Only a
      // readback that actually lists the target unlocks the destructive step.
      const afterAdd = await currentMemberships()
      if (afterAdd === null || !afterAdd.includes(to)) {
        return finishFailure(
          afterAdd === null ? 'MOVE_VERIFY_UNAVAILABLE' : 'MOVE_TARGET_NOT_CONFIRMED',
          'verify-target',
          {
            message: '加入目标收藏夹的请求已返回成功，但读回未确认；已停止，未从原收藏夹移除',
            outcomeUnknown: afterAdd === null,
          },
        )
      }
    } else {
      addSkipped = true
    }

    const removeResult = await writeAction(
      {
        action: 'fav-remove',
        object: { ...baseObject, folderId: from },
        confirm: input.confirm,
      },
      { batchId, kind: 'move' },
    )
    steps.push(toStep('fav-remove', from, removeResult))
    const moved = removeResult?.ok === true
    const anySent = steps.some((step) => step.requestSent === true)
    if (!moved) {
      persistBatch(anySent ? 'partial' : 'failed', false)
      return {
        ok: false,
        code: removeResult?.code ?? 'MOVE_REMOVE_FAILED',
        action: 'fav-move',
        fromFolderId: from,
        toFolderId: to,
        stage: 'remove',
        partial: !addSkipped,
        addSkipped,
        requestSent: anySent,
        steps,
        batchId,
        message: addSkipped
          ? '视频已在目标收藏夹中，但未能从原收藏夹移除；没有丢失，请稍后重试或刷新核对。'
          : '已确认加入目标收藏夹，但未能从原收藏夹移除；视频仍在两个收藏夹中，没有丢失。请稍后在写入日志撤销或重试移除。',
        ...(typeof removeResult?.message === 'string' ? { detail: removeResult.message } : {}),
      }
    }
    // Final readback: success means target contains it and source no longer
    // does. A transport code alone is not enough to claim a complete move.
    const afterRemove = await currentMemberships()
    const finalOk =
      afterRemove !== null && afterRemove.includes(to) && !afterRemove.includes(from)
    if (!finalOk) {
      persistBatch('partial', false)
      return {
        ok: false,
        code: afterRemove === null ? 'MOVE_VERIFY_UNAVAILABLE' : 'MOVE_VERIFY_FAILED',
        action: 'fav-move',
        fromFolderId: from,
        toFolderId: to,
        stage: 'verify-final',
        partial: true,
        addSkipped,
        outcomeUnknown: afterRemove === null,
        requestSent: anySent,
        steps,
        batchId,
        memberships: afterRemove,
        message: '移除请求已返回成功，但读回未能确认最终归属；请先刷新收藏夹核对，勿盲目重试。',
      }
    }
    persistBatch('done', true)
    return {
      ok: true,
      code: 'OK',
      action: 'fav-move',
      fromFolderId: from,
      toFolderId: to,
      stage: 'done',
      partial: false,
      addSkipped,
      alreadyMoved: false,
      requestSent: anySent,
      steps,
      batchId,
      memberships: afterRemove,
      message: addSkipped
        ? '视频原本已在目标收藏夹中，已确认从原收藏夹移除'
        : '已先加入目标收藏夹并读回确认，再从原收藏夹移除并读回确认',
    }
  }

  async function writeAction(request = {}, context = {}) {
    const input = isPlainObject(request) ? request : {}
    const ctx = isPlainObject(context) ? context : {}
    const call = {
      action: input.action,
      object: input.object,
      confirm: input.confirm,
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
    }
    // A closed gate or a missing transport refuses before any read or journal
    // write: the gate-off path must stay local and silent.
    if (gatekeeper.getGates().accountWrites !== true) {
      return gatekeeper.authorizeWrite(call)
    }
    if (typeof writeTransport !== 'function') {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        requestSent: false,
        action: typeof input.action === 'string' ? input.action : null,
        message:
          '账号通道未配置：本构建只提供本地只读能力，未注入账号 transport，不会伪造成功。',
      }
    }
    if (!journalPathsReady()) return gatekeeper.authorizeWrite(call)
    // Moving one video between folders is an orchestration of two concrete,
    // separately gated actions: fav-add(target) first, fav-remove(source) only
    // after the add succeeded. Never treat a move as a single atomic request.
    if (input.action === 'fav-move') return moveFavorite(input, ctx)
    // Never read the account before the pure refusals: an invalid action,
    // missing confirmations or an incomplete object must stay local.
    if (typeof input.action !== 'string' || !WRITE_ACTIONS.includes(input.action)) {
      return gatekeeper.authorizeWrite(call)
    }
    if (countConfirmations(input.confirm) < CONFIRMATIONS_REQUIRED) {
      return gatekeeper.authorizeWrite(call)
    }
    {
      const preObject = isPlainObject(input.object) ? input.object : {}
      const preAid = Number(preObject.aid)
      const preFolder = Number(preObject.folderId)
      if (input.action === 'folder-create') {
        if (typeof preObject.title !== 'string' || !preObject.title.trim()) {
          return {
            ok: false,
            code: 'FOLDER_TITLE_REQUIRED',
            action: input.action,
            requestSent: false,
            message: '收藏夹名称不能为空',
          }
        }
      } else if (!Number.isSafeInteger(preFolder) || preFolder <= 0) {
        return gatekeeper.authorizeWrite(call)
      }
      if (
        (input.action === 'folder-rename' || input.action === 'folder-create') &&
        (typeof preObject.title !== 'string' || !preObject.title.trim())
      ) {
        return {
          ok: false,
          code: 'FOLDER_TITLE_REQUIRED',
          action: input.action,
          requestSent: false,
          message: '收藏夹名称不能为空',
        }
      }
      if (input.action === 'fav-add' && !(Number.isSafeInteger(preAid) && preAid > 0)) {
        return gatekeeper.authorizeWrite(call)
      }
      if (
        input.action === 'fav-remove' &&
        !(Number.isSafeInteger(preAid) && preAid > 0) &&
        !(typeof preObject.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(preObject.bvid))
      ) {
        return gatekeeper.authorizeWrite(call)
      }
    }
    const action = typeof input.action === 'string' ? input.action : ''
    const object = journalObjectOf(input.object)
    const kind =
      ctx.kind === 'organize' || ctx.kind === 'rollback' || ctx.kind === 'move'
        ? ctx.kind
        : 'single'
    const batchId =
      typeof ctx.batchId === 'string' && ctx.batchId
        ? ctx.batchId
        : newBatchId(kind === 'rollback' ? 'rollback' : 'batch')
    const planId = typeof ctx.planId === 'string' && ctx.planId ? ctx.planId : null
    const reversalOf = Number.isSafeInteger(Number(ctx.reversalOfSeq)) && Number(ctx.reversalOfSeq) > 0 ? Number(ctx.reversalOfSeq) : null
    const idempotencyKey = `${batchId}:${action}:${object.bvid || object.aid || 'x'}:${object.folderId ?? object.title ?? 'all'}`
    const reversible = action === 'fav-add' || action === 'fav-remove'
    const beforeSnapshot = reversible ? await readMembershipSnapshot(input.object) : null
    const before = beforeSnapshot ? { memberships: membershipsFromSnapshot(beforeSnapshot, input.object) ?? [] } : null
    const afterExpected = expectedAfterOf(action, before, input.object)
    const intent = appendJournalV2({
      phase: 'intent',
      batchId,
      ...(planId ? { planId } : {}),
      action,
      object,
      ...(before ? { before } : {}),
      ...(afterExpected ? { afterExpected } : {}),
      idempotencyKey,
      reversible,
      ...(reversalOf ? { reversalOf } : {}),
      outcome: 'PENDING',
    })
    // Never send an account write whose intent could not be durably journaled.
    if (!intent) {
      return {
        ok: false,
        code: 'JOURNAL_WRITE_FAILED',
        action,
        requestSent: false,
        message: '写入日志不可写，未发起账号请求',
      }
    }
    const result = await gatekeeper.authorizeWrite(call)
    if (result && result.ok === true && isPlainObject(result.data)) {
      for (const key of ['folderId', 'title']) {
        if (result[key] === undefined && result.data[key] !== undefined) result[key] = result.data[key]
      }
    }
    const doneObject =
      action === 'folder-create' && Number.isSafeInteger(Number(result?.folderId)) && Number(result.folderId) > 0
        ? { ...object, folderId: Number(result.folderId) }
        : object
    const requestSent =
      result?.requestSent === true ? true : result?.requestSent === 'unknown' ? 'unknown' : false
    const outcome =
      typeof result?.code === 'string' && result.code
        ? result.code
        : result?.ok === true
          ? 'OK'
          : 'FAILED'
    const done = appendJournalV2({
      phase: 'done',
      batchId,
      ...(planId ? { planId } : {}),
      action,
      object: doneObject,
      ...(before ? { before } : {}),
      ...(afterExpected ? { afterExpected } : {}),
      idempotencyKey,
      reversible,
      requestSent,
      outcome,
      ...(Number.isInteger(result?.status) ? { httpStatus: result.status } : {}),
      ...(Number.isInteger(result?.apiCode) ? { apiCode: result.apiCode } : {}),
      ...(reversalOf ? { reversalOf } : {}),
    })
    if (!done) {
      return {
        ...result,
        ok: false,
        code: 'JOURNAL_DONE_WRITE_FAILED',
        transportOk: result?.ok === true,
        action,
        requestSent,
        batchId,
        message: '账号请求已返回，但写入日志的完成记录未能落盘；请先刷新账号状态核对，勿盲目重试',
        accountJournal: {
          batchId,
          intentSeq: intent?.seq ?? null,
          doneSeq: null,
          reversible: false,
        },
      }
    }
    if (kind === 'single') {
      const okItem = result?.ok === true
      upsertBatchV2({
        batchId,
        ...(planId ? { planId } : {}),
        kind: 'single',
        createdAt: isoNow(),
        items: [{ action, object: doneObject, ok: okItem, code: outcome, requestSent, seq: done?.seq ?? null }],
        status: okItem ? 'done' : requestSent === false ? 'failed' : 'partial',
        reversible: reversible && okItem,
      })
    }
    if (done || intent) {
      result.accountJournal = {
        batchId,
        intentSeq: intent?.seq ?? null,
        doneSeq: done?.seq ?? null,
        reversible: reversible && result?.ok === true,
      }
    }
    if (result?.ok === true) applyLocalAfterWrite(action, doneObject, result)
    return result
  }

  async function readViaTransport(action, object) {
    if (biliTransport) {
      const methods = {
        auth_status: () => biliTransport.authStatus(),
        fav_read: () => biliTransport.favRead(object),
        favorite_duplicates: () => biliTransport.favoriteDuplicates(object),
        login_qr: () => biliTransport.loginQr(object),
        login_qr_poll: () => biliTransport.loginQrPoll(object),
        logout: () => biliTransport.logout(object),
      }
      const method = methods[action]
      if (typeof method === 'function') {
        // auth/favourite reads need the credential; scan-login does not.
        const needsCookie =
          action === 'auth_status' || action === 'fav_read' || action === 'favorite_duplicates'
        try {
          let response
          if (needsCookie && biliTransportOwned) {
            const outcome = await withCookieOperation(action, () => method())
            if (outcome.cookieFailure) return outcome.cookieFailure
            response = outcome.value
          } else {
            response = await method()
          }
          if (!isPlainObject(response)) {
            return {
              ok: false,
              code: 'TRANSPORT_REJECTED',
              requestSent: 'unknown',
              outcomeUnknown: true,
              action,
            }
          }
          return {
            ...response,
            action: typeof response.action === 'string' ? response.action : action,
            requestSent:
              response.requestSent === true
                ? true
                : response.requestSent === false
                  ? false
                  : 'unknown',
          }
        } catch (cause) {
          return {
            ok: false,
            code: codeOf(cause, 'TRANSPORT_ERROR'),
            requestSent: 'unknown',
            outcomeUnknown: true,
            action,
            message: messageOf(cause),
          }
        }
      }
      // e.g. follow_read / toview_read: let a generic transport handle it when
      // one was injected, otherwise refuse honestly.
      if (typeof transport !== 'function') {
        return {
          ok: false,
          code: 'UNSUPPORTED',
          requestSent: false,
          action,
          message: `账号 transport 不支持 ${action}`,
        }
      }
    }
    if (typeof transport !== 'function') return notConfigured(action)
    try {
      const response = await transport({
        action,
        ...(object !== undefined ? { object } : {}),
      })
      if (isPlainObject(response) && response.ok === false) {
        const requestSent =
          response.requestSent === true
            ? true
            : response.requestSent === false
              ? false
              : 'unknown'
        return {
          ok: false,
          code: typeof response.code === 'string' && response.code ? response.code : 'TRANSPORT_REJECTED',
          requestSent,
          action,
          ...(requestSent === 'unknown' ? { outcomeUnknown: true } : {}),
          ...(Number.isInteger(response.status) ? { status: response.status } : {}),
          ...(Number.isInteger(response.httpStatus) ? { httpStatus: response.httpStatus } : {}),
          ...(Number.isInteger(response.apiCode) ? { apiCode: response.apiCode } : {}),
          ...(response.retried === true ? { retried: true } : {}),
          ...(typeof response.message === 'string' && response.message
            ? { message: response.message }
            : {}),
        }
      }
      return {
        ok: true,
        requestSent: isPlainObject(response) && typeof response.requestSent === 'boolean'
          ? response.requestSent
          : true,
        action,
        data: isPlainObject(response) && 'data' in response ? response.data ?? null : response ?? null,
      }
    } catch (cause) {
      return {
        ok: false,
        code: codeOf(cause, 'TRANSPORT_ERROR'),
        requestSent: 'unknown',
        outcomeUnknown: true,
        action,
        message: messageOf(cause),
      }
    }
  }

  async function authStatus() {
    const result = await readViaTransport('auth_status')
    rememberSession(result)
    return result
  }

  function haveStore() {
    return store !== null && typeof store === 'object' && typeof store.saveCollection === 'function'
  }

  /**
   * Read the real favourite folders and merge every one into the local
   * collection indexes. `mergeCollectionSnapshot` keeps `noteIds`, `lastSeen`
   * and local objects; `store.saveCollection` only rewrites `collections/<id>.json`,
   * so notes and media are never deleted by a sync.
   *
   * This is a read path: it does not require the accountWrites gate.
   */
  async function syncFavorites(input = {}) {
    const busy = tryAcquireCollections('sync_favorites')
    if (busy) return busy
    try {
      return await syncFavoritesLocked(input)
    } finally {
      releaseCollections()
    }
  }

  async function syncFavoritesLocked(input = {}) {
    const requestInput = isPlainObject(input) ? input : {}
    if (!haveStore()) {
      return {
        ok: false,
        code: 'NOT_CONFIGURED',
        dependency: 'store',
        action: 'sync_favorites',
        requestSent: false,
        message: '收藏夹同步需要注入本地 store',
      }
    }
    const readInput = {}
    if (requestInput.folderId !== undefined) readInput.folderId = requestInput.folderId
    if (requestInput.mid !== undefined) readInput.mid = requestInput.mid
    const read = await readViaTransport(
      'fav_read',
      Object.keys(readInput).length > 0 ? readInput : undefined,
    )
    if (!read.ok) return read
    const snapshot = snapshotOf(read)
    if (!snapshot) {
      return {
        ok: false,
        code: 'FAV_SNAPSHOT_INVALID',
        action: 'sync_favorites',
        requestSent: read.requestSent === true,
        message: 'fav_read 返回值缺少 collections',
      }
    }

    const stamp = isoNow()
    const synced = []
    const errors = []
    const incomingForReconcile = []
    const createdBySync = []
    const renamedBySync = []
    for (const incomingRaw of snapshot.collections) {
      if (!isPlainObject(incomingRaw)) continue
      const sourceId = Number(incomingRaw.sourceId)
      if (!Number.isSafeInteger(sourceId) || sourceId <= 0) {
        errors.push({
          code: 'INVALID_COLLECTION',
          sourceId: incomingRaw.sourceId ?? null,
          message: 'sourceId must be a positive safe integer',
        })
        continue
      }
      let id
      try {
        id = collectionIdForFavorite(sourceId)
      } catch {
        errors.push({ code: 'INVALID_COLLECTION', sourceId })
        continue
      }

      let existing = null
      try {
        existing = store.getCollection(id)
      } catch (cause) {
        errors.push({
          code: typeof cause?.code === 'string' ? cause.code : 'COLLECTION_READ_ERROR',
          id,
          message: messageOf(cause),
        })
        continue
      }

      const title =
        typeof incomingRaw.title === 'string' && incomingRaw.title.trim()
          ? incomingRaw.title.trim()
          : typeof existing?.title === 'string' && existing.title.trim()
            ? existing.title.trim()
            : `收藏夹 ${sourceId}`
      const incoming = {
        sourceId,
        title,
        entries: Array.isArray(incomingRaw.entries) ? incomingRaw.entries : [],
        fetchedAt: stamp,
        updatedAt: stamp,
      }

      let merged
      try {
        if (existing === null) {
          // New index: normalise the snapshot and let saveCollection persist it.
          // New collections use a stable folder name (fav_<sourceId>) so a later
          // title change never moves files a session cwd may point at.
          merged = normalizeCollection({ ...incoming, local: { ...(isPlainObject(incoming.local) ? incoming.local : {}), dirName: id } })
        } else {
          merged =
            mergeHelper !== null
              ? mergeHelper({ existing, incoming, now: stamp })
              : mergeCollectionSnapshot(existing, incoming, { now: stamp })
          if (!isPlainObject(merged)) {
            merged = mergeCollectionSnapshot(existing, incoming, { now: stamp })
          }
        }
      } catch (cause) {
        errors.push({
          code: 'COLLECTION_MERGE_ERROR',
          id,
          message: messageOf(cause),
        })
        continue
      }

      const validation = validateCollection(merged)
      if (!validation.ok) {
        errors.push({
          code: 'INVALID_COLLECTION',
          id,
          errors: validation.errors.map((entry) => entry.code),
        })
        continue
      }
      try {
        store.saveCollection(merged)
        try {
          // Refresh the mirror on every change, not only when a collection is
          // first created: title and membership edits otherwise leave the
          // folder's index.json stale until something else rewrites it.
          mirrorCollectionIndex(paths, merged)
        } catch (cause) {
          /* the index is canonical; the folder mirror is best effort */
        }
      } catch (cause) {
        errors.push({
          code: typeof cause?.code === 'string' ? cause.code : 'COLLECTION_WRITE_ERROR',
          id,
          message: messageOf(cause),
        })
        continue
      }
      incomingForReconcile.push({
        id,
        title: merged.title,
        sourceId,
        entries: Array.isArray(merged.entries) ? merged.entries : [],
        fetchedAt: stamp,
        updatedAt: stamp,
      })
      if (existing === null) createdBySync.push(id)
      else if (typeof existing.title === 'string' && existing.title !== merged.title) {
        renamedBySync.push({ id, from: existing.title, to: merged.title })
      }

      const before = new Set(
        (Array.isArray(existing?.entries) ? existing.entries : [])
          .map((entry) => entry?.bvid)
          .filter((bvid) => typeof bvid === 'string'),
      )
      const after = new Set(
        (Array.isArray(merged.entries) ? merged.entries : [])
          .map((entry) => entry?.bvid)
          .filter((bvid) => typeof bvid === 'string'),
      )
      let noteCount = 0
      for (const entry of Array.isArray(merged.entries) ? merged.entries : []) {
        if (Array.isArray(entry?.noteIds)) noteCount += entry.noteIds.length
      }
      synced.push({
        id,
        sourceId,
        title: merged.title,
        entries: after.size,
        added: [...after].filter((bvid) => !before.has(bvid)).length,
        removed: [...before].filter((bvid) => !after.has(bvid)).length,
        notes: noteCount,
        created: existing === null,
      })
    }

    // Reconcile remote vs local: archive only on a complete snapshot, rebuild
    // note memberships and mirror indexes. Never deletes notes or media.
    let reconcile = null
    try {
      const localFull = store
        .listCollections()
        .map((summary) => {
          try {
            return store.readCollection(summary.id)
          } catch (cause) {
            return null
          }
        })
        .filter(Boolean)
      const notes = store
        .listNotes()
        .map((summary) => {
          try {
            return store.getNote(summary.id)
          } catch (cause) {
            return null
          }
        })
        .filter(Boolean)
      // A scoped read (single folder or a supplied mid) is never a complete
      // account snapshot: reconciling it as one would archive every other
      // local folder. Only a full, untruncated, error-free snapshot may archive.
      const scopedRead = requestInput.folderId !== undefined || requestInput.mid !== undefined
      const snapshotComplete = !scopedRead && snapshot.truncated !== true && errors.length === 0
      const plan = buildReconcilePlan({
        localCollections: localFull,
        incoming: incomingForReconcile,
        notes,
        snapshotComplete,
        stamp,
      })
      const applied = applyReconcile(store, plan, { now: stamp })
      reconcile = summarizeReconcile(plan, applied, {
        incomplete: !snapshotComplete,
        nowIso: stamp,
      })
      if (reconcile) {
        const createdAll = [...new Set([...createdBySync, ...reconcile.created])]
        reconcile.created = createdAll
        const renamedIds = new Set(renameSeen(reconcile.renamed).map((row) => row.id))
        for (const row of renamedBySync) {
          if (!renamedIds.has(row.id)) {
            reconcile.renamed.push(row)
            renamedIds.add(row.id)
          }
        }
      }
    } catch (cause) {
      reconcile = {
        ok: false,
        code: 'RECONCILE_FAILED',
        message: messageOf(cause),
        created: [],
        renamed: [],
        archived: [],
        unarchived: [],
        updated: [],
        noteMemberships: {},
        movedNotes: 0,
        pendingNoteUpdates: 0,
        incomplete: snapshot.truncated === true || errors.length > 0,
        errors: [{ code: 'RECONCILE_FAILED', message: messageOf(cause) }],
        at: stamp,
      }
    }

    return {
      ok: errors.length === 0,
      action: 'sync_favorites',
      mid: snapshot.mid ?? null,
      collections: synced,
      errors,
      counts: {
        created: synced.filter((entry) => entry.created).length,
        updated: synced.filter((entry) => !entry.created).length,
        errors: errors.length,
      },
      truncated: snapshot.truncated === true,
      requestSent: read.requestSent === true,
      syncedAt: stamp,
      reconcile,
    }
  }

  /** Read-only duplicate audit. Never requires the accountWrites gate. */
  async function favoriteDuplicates(input) {
    return readViaTransport(
      'favorite_duplicates',
      isPlainObject(input) ? input : undefined,
    )
  }

  function organizeJournalFile() {
    if (!paths?.localDir) return null
    return path.join(paths.localDir, FAVORITE_ORGANIZE_JOURNAL)
  }

  function appendOrganizeJournal(entry, stamp) {
    const file = organizeJournalFile()
    if (!file) return { persisted: false, path: null }
    let entries = []
    if (fs.existsSync(file)) {
      const previous = safeJsonRead(file)
      if (
        previous.ok &&
        isPlainObject(previous.data) &&
        Array.isArray(previous.data.entries)
      ) {
        entries = previous.data.entries
          .filter(isPlainObject)
          .slice(-(ORGANIZE_JOURNAL_MAX_ENTRIES - 1))
      }
    }
    entries.push(entry)
    const payload = { schemaVersion: 1, updatedAt: stamp, entries }
    // Audit text is local, but a credential must still never reach a file.
    if (!assertCredentialFree(payload, 'favoriteOrganize').ok) {
      return { persisted: false, path: file }
    }
    try {
      safeJsonWrite(file, payload)
      return { persisted: true, path: file }
    } catch {
      return { persisted: false, path: file }
    }
  }

  /**
   * Audit and organize favourite duplicates.
   *
   * Defaults to `dryRun: true` and `policy: 'ask'`. A dry run reads the account
   * snapshot and returns the plan without any gate or write. An apply refuses
   * `PLAN_NEEDS_TARGET` unless every duplicate group has an explicit keep target,
   * then runs every add first and only then the removals. Every step goes through
   * `writeAction` (the gatekeeper) with the caller's `confirm`, and the first
   * failure stops the run.
   */
  async function organizeFavorites(input = {}) {
    const busy = tryAcquireCollections('organize_favorites')
    if (busy) return busy
    let result
    try {
      result = await organizeFavoritesLocked(input)
    } finally {
      releaseCollections()
    }
    if (result && result.ok === true && isPlainObject(input) && input.dryRun === false) {
      // Successful organize steps changed the remote account: mirror the local
      // index immediately, then refresh and reconcile when the read path works.
      applyLocalIndexForSteps(
        (Array.isArray(result.steps) ? result.steps : []).map((step) => ({
          action: step.action,
          ok: step.ok === true,
          bvid: step.bvid,
          aid: step.aid,
          folderId: step.folderId,
        })),
      )
      try {
        const synced = await syncFavorites({})
        result.reconcile = isPlainObject(synced) && isPlainObject(synced.reconcile) ? synced.reconcile : null
        result.resync = {
          ok: synced?.ok === true,
          code: synced?.code ?? null,
          truncated: synced?.truncated === true,
        }
      } catch (cause) {
        result.resync = { ok: false, code: 'RESYNC_FAILED', message: messageOf(cause) }
      }
    }
    return result
  }

  async function organizeFavoritesLocked(input = {}) {
    const requestInput = isPlainObject(input) ? input : {}
    const dryRun = requestInput.dryRun !== false
    const policy = typeof requestInput.policy === 'string' ? requestInput.policy : 'ask'
    if (policy !== 'ask' && policy !== 'keep-one') {
      return {
        ok: false,
        code: 'PLAN_NEEDS_TARGET',
        action: 'organize_favorites',
        policy,
        dryRun,
        requestSent: false,
        message: "policy 只接受 'ask' 或 'keep-one'",
        steps: [],
        completed: [],
        failed: null,
      }
    }

    const requestedPlanId =
      typeof requestInput.planId === 'string' ? requestInput.planId.trim() : ''
    if (!dryRun && !requestedPlanId) {
      return {
        ok: false,
        code: 'PLAN_REQUIRED',
        action: 'organize_favorites',
        policy,
        dryRun: false,
        requestSent: false,
        message: '执行整理前需要先预览，并带上预览返回的 planId',
        steps: [],
        completed: [],
        failed: null,
      }
    }
    if (!dryRun && consumedPlanIds.has(requestedPlanId)) {
      return {
        ok: false,
        code: 'PLAN_CONSUMED',
        action: 'organize_favorites',
        policy,
        dryRun: false,
        requestSent: false,
        message: '该计划已经执行过；请重新预览后再确认',
        steps: [],
        completed: [],
        failed: null,
      }
    }

    const stamp = isoNow()
    // Never trust a client-supplied snapshot: re-read the account so preview
    // and apply describe the same real state.
    const readInput = {}
    if (requestInput.folderId !== undefined) readInput.folderId = requestInput.folderId
    if (requestInput.mid !== undefined) readInput.mid = requestInput.mid
    const read = await readViaTransport(
      'fav_read',
      Object.keys(readInput).length > 0 ? readInput : undefined,
    )
    if (!read.ok) return read
    const snapshot = snapshotOf(read)
    if (!snapshot) {
      return {
        ok: false,
        code: 'FAV_SNAPSHOT_INVALID',
        action: 'organize_favorites',
        requestSent: read.requestSent === true,
        steps: [],
        completed: [],
        failed: null,
      }
    }

    const plan = planFavoriteOrganize(snapshot, {
      keep: requestInput.keep,
      targetByBvid: requestInput.targetByBvid,
    })
    const mid = Number.isSafeInteger(snapshot.mid) && snapshot.mid > 0 ? snapshot.mid : null
    const planId = favoriteOrganizePlanId(plan, mid)
    const base = {
      action: 'organize_favorites',
      policy,
      dryRun,
      planId,
      plan: {
        keepFolderId: plan.keepFolderId,
        items: plan.items,
        unresolved: plan.unresolved,
        scanned: plan.scanned,
      },
      duplicates: plan.duplicates,
      // `requestSent` describes account writes only; the snapshot read is
      // reported separately so a dry run can never look like a write.
      requestSent: false,
      readRequestSent: read?.requestSent === true,
      journalPath: null,
      journalPersisted: false,
      syncedAt: stamp,
    }

    if (dryRun) {
      return {
        ...base,
        ok: true,
        needsTarget: plan.unresolved.length > 0,
        steps: [],
        completed: [],
        failed: null,
      }
    }

    if (requestedPlanId !== planId) {
      return {
        ...base,
        ok: false,
        code: 'PLAN_STALE',
        message: '账户收藏夹在预览后发生了变化；请重新预览后再确认',
        steps: [],
        completed: [],
        failed: null,
      }
    }

    if (plan.unresolved.length > 0) {
      return {
        ...base,
        ok: false,
        code: 'PLAN_NEEDS_TARGET',
        message: '每一组重复收藏都需要明确的保留文件夹',
        steps: [],
        completed: [],
        failed: null,
      }
    }

    const steps = []
    const completed = []
    let failed = null
    let requestSent = false
    let outcomeUnknown = false
    const organizeBatchId = newBatchId('batch')
    const organizeBatchCreatedAt = isoNow()

    async function runStep(step) {
      const result = await writeAction(
        {
          action: step.action,
          object: { aid: step.aid, bvid: step.bvid, folderId: step.folderId },
          confirm: requestInput.confirm,
        },
        { batchId: organizeBatchId, kind: 'organize', planId },
      )
      const record = {
        action: step.action,
        bvid: step.bvid,
        aid: step.aid,
        folderId: step.folderId,
        ok: result?.ok === true,
        code: typeof result?.code === 'string' ? result.code : null,
        requestSent:
          result?.requestSent === true
            ? true
            : result?.requestSent === false
              ? false
              : 'unknown',
        status: Number.isInteger(result?.status) ? result.status : null,
        targetHash:
          typeof result?.journal?.targetHash === 'string' ? result.journal.targetHash : null,
      }
      steps.push(record)
      if (record.requestSent === true) requestSent = true
      else if (record.requestSent === 'unknown') outcomeUnknown = true
      if (record.ok) completed.push(record)
      else failed = record
      return record.ok
    }

    // Every add happens before any removal. This is stricter than "per item add
    // before remove" and guarantees no video is removed before its keep folder
    // has accepted it.
    for (const item of plan.items) {
      if (item.addTo === null) continue
      if (!(await runStep({ action: 'fav-add', bvid: item.bvid, aid: item.aid, folderId: item.addTo }))) {
        break
      }
    }
    if (failed === null) {
      for (const item of plan.items) {
        for (const folderId of item.removeFrom) {
          if (failed !== null) break
          await runStep({ action: 'fav-remove', bvid: item.bvid, aid: item.aid, folderId })
        }
        if (failed !== null) break
      }
    }

    // A fully successful apply consumes the plan id; replaying it must not
    // repeat removals. A failed run stays retryable because the account is
    // re-read and re-planned on the next attempt.
    if (failed === null) rememberConsumedPlan(planId)

    const journal = appendOrganizeJournal(
      {
        at: stamp,
        policy,
        keepFolderId: plan.keepFolderId,
        items: plan.items.map((item) => ({
          bvid: item.bvid,
          folderIds: item.folderIds,
          keepFolderId: item.keepFolderId,
        })),
        steps: steps.map((step) => ({
          action: step.action,
          bvid: step.bvid,
          folderId: step.folderId,
          code: step.code,
          requestSent: step.requestSent,
        })),
        completed: completed.length,
        failedCode: failed?.code ?? null,
      },
      stamp,
    )

    upsertBatchV2({
      batchId: organizeBatchId,
      planId,
      kind: 'organize',
      createdAt: organizeBatchCreatedAt,
      items: steps.map((step) => ({
        action: step.action,
        object: {
          ...(step.bvid ? { bvid: step.bvid } : {}),
          ...(step.aid ? { aid: step.aid } : {}),
          ...(step.folderId ? { folderId: step.folderId } : {}),
        },
        ok: step.ok === true,
        code: step.code,
        requestSent: step.requestSent,
      })),
      status: failed === null ? 'done' : completed.length > 0 ? 'partial' : 'failed',
      reversible: steps.every((step) => (step.action === 'fav-add' || step.action === 'fav-remove') && step.requestSent === true && step.ok === true),
    })

    return {
      ...base,
      ...(steps.length > 0 ? { batchId: organizeBatchId } : {}),
      ok: failed === null,
      steps,
      completed,
      completedCount: completed.length,
      failed,
      requestSent: requestSent ? true : outcomeUnknown ? 'unknown' : false,
      ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
      journalPath: journal.path,
      journalPersisted: journal.persisted,
    }
  }

  async function accountJournal(input = {}) {
    const opts = isPlainObject(input) ? input : {}
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 500) : 100
    if (!journalPathsReady()) {
      return { ok: true, entries: [], total: 0, nextCursor: null, batches: [], rollbackableBatches: [], unavailable: true }
    }
    const journalRead = readJournal(paths, { limit, ...(opts.cursor ? { cursor: opts.cursor } : {}) })
    const batchesRead = readBatches(paths)
    const entries = Array.isArray(journalRead?.entries) ? journalRead.entries : []
    const batches = Array.isArray(batchesRead?.batches) ? batchesRead.batches : []
    const errors = []
    if (journalRead && journalRead.ok === false) {
      errors.push({ code: journalRead.code ?? 'JOURNAL_READ_FAILED', message: journalRead.message ?? '写入日志不可读' })
    }
    if (batchesRead && batchesRead.ok === false) {
      errors.push({ code: batchesRead.code ?? 'BATCHES_READ_FAILED', message: batchesRead.message ?? '批次索引不可读' })
    }
    return {
      ok: errors.length === 0,
      entries,
      total: Number.isInteger(journalRead?.total) ? journalRead.total : entries.length,
      nextCursor: journalRead?.nextCursor ?? null,
      ...(Number.isInteger(journalRead?.corruptLines) && journalRead.corruptLines > 0 ? { corruptLines: journalRead.corruptLines } : {}),
      batches,
      rollbackableBatches: batches
        .filter((batch) => batch && !batch.rolledBackAt && batch.reversible === true && batch.kind !== 'rollback')
        .map((batch) => ({
          batchId: batch.batchId,
          kind: batch.kind,
          createdAt: batch.createdAt,
          itemCount: Array.isArray(batch.items) ? batch.items.length : 0,
          status: batch.status ?? 'pending',
        })),
      ...(errors.length > 0 ? { errors } : {}),
    }
  }

  async function rollbackAccountBatch(request = {}) {
    const input = isPlainObject(request) ? request : {}
    const batchId = typeof input.batchId === 'string' ? input.batchId.trim() : ''
    if (!batchId) {
      return { ok: false, code: 'BATCH_ID_REQUIRED', message: '回滚需要 batchId', requestSent: false, items: [] }
    }
    if (!journalPathsReady()) {
      return { ok: false, code: 'JOURNAL_UNAVAILABLE', message: '写入日志不可用', requestSent: false, items: [] }
    }
    const batchesRead = readBatches(paths)
    if (!batchesRead.ok) {
      return { ok: false, code: batchesRead.code ?? 'BATCHES_CORRUPT', message: batchesRead.message ?? '批次索引不可读', requestSent: false, items: [] }
    }
    const batch = batchesRead.batches.find((row) => row.batchId === batchId)
    if (!batch) {
      return { ok: false, code: 'BATCH_NOT_FOUND', message: '找不到该写入批次', requestSent: false, items: [] }
    }
    if (batch.rolledBackAt) {
      return { ok: false, code: 'BATCH_ALREADY_ROLLED_BACK', message: '该批次已撤销', rolledBackAt: batch.rolledBackAt, requestSent: false, items: [] }
    }
    if (batch.kind === 'rollback') {
      return { ok: false, code: 'ROLLBACK_UNSUPPORTED', message: '回滚批次不能再回滚', requestSent: false, items: [] }
    }
    // Read the whole journal: the batch entries may be older than the latest
    // page and successful reversal entries live in separate rollback batches.
    const journalRead = readJournal(paths, { all: true })
    if (!journalRead.ok) {
      return { ok: false, code: journalRead.code ?? 'JOURNAL_CORRUPT', message: journalRead.message ?? '写入日志不可读', requestSent: false, items: [] }
    }
    const allEntries = Array.isArray(journalRead.entries) ? journalRead.entries : []
    const batchEntries = allEntries.filter((entry) => entry && entry.batchId === batchId)
    const batchEntrySeqs = new Set(
      batchEntries.map((entry) => entry.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0),
    )
    // Reversal entries from earlier (partial) rollback attempts point at one
    // of this batch's entry seqs through `reversalOf`.
    const reversalEntries = allEntries.filter(
      (entry) =>
        entry &&
        entry.batchId !== batchId &&
        Number.isSafeInteger(entry.reversalOf) &&
        entry.reversalOf > 0 &&
        batchEntrySeqs.has(entry.reversalOf),
    )
    const successfulReversals = reversalEntries.filter(
      (entry) =>
        entry.outcome === 'OK' && (entry.action === 'fav-add' || entry.action === 'fav-remove'),
    )
    const plan = buildRollbackPlan([...batchEntries, ...reversalEntries])
    const items = Array.isArray(plan) ? plan : []
    if (items.length === 0) {
      return { ok: false, code: 'ROLLBACK_EMPTY', message: '该批次没有可回滚的写入', requestSent: false, items: [] }
    }
    const reversible = items.filter((item) => item.reversible === true)
    const unsupported = items.filter((item) => item.reversible !== true)
    if (reversible.length === 0) {
      return {
        ok: false,
        code: 'ROLLBACK_UNSUPPORTED',
        message: '该批次只含不可回滚动作，未执行撤销',
        requestSent: false,
        items: items.map((item) => ({ ...item, executed: false })),
        unsupported: unsupported.length,
      }
    }
    if (countConfirmations(input.confirm) < CONFIRMATIONS_REQUIRED) {
      return {
        ok: false,
        code: 'NEEDS_TWO_CONFIRMATIONS',
        message: '回滚需要两次确认',
        requestSent: false,
        items: [],
        confirmations: countConfirmations(input.confirm),
        required: CONFIRMATIONS_REQUIRED,
      }
    }
    const unknownItems = items.filter(
      (item) => item.requestSent === 'unknown' || item.outcome === 'UNKNOWN',
    )
    if (unknownItems.length > 0 && input.confirmUnknown !== true) {
      return {
        ok: false,
        code: 'ROLLBACK_UNKNOWN_CONFIRM_REQUIRED',
        message: '批次含结果未知的写入；请先读回状态并用 confirmUnknown:true 明确确认',
        unknown: unknownItems.map((item) => ({
          reversalOfSeq: item.reversalOfSeq,
          action: item.action,
          object: item.object,
        })),
        requestSent: false,
        items: [],
      }
    }
    if (gatekeeper.getGates().accountWrites !== true) {
      return { ok: false, code: 'TOTAL_GATE_OFF', message: '账号写入总闸关闭，未执行回滚', requestSent: false, items: [] }
    }
    if (typeof writeTransport !== 'function') {
      return { ok: false, code: 'NOT_CONFIGURED', message: '账号通道未配置，未执行回滚', requestSent: false, items: [] }
    }
    // Read current memberships per distinct video. With the real transport
    // this is the fast ids lookup; a generic test transport still returns a
    // full snapshot and is cached per video for this check.
    const membershipSnapshots = new Map()
    const stale = []
    for (const item of reversible) {
      const video = isPlainObject(item.object) ? item.object : {}
      const key = video.bvid ? `bvid:${video.bvid}` : `aid:${video.aid ?? 'x'}`
      if (!membershipSnapshots.has(key)) {
        membershipSnapshots.set(key, await readMembershipSnapshot(video))
      }
      const snapshot = membershipSnapshots.get(key)
      if (!snapshot) {
        return {
          ok: false,
          code: 'ROLLBACK_STALE',
          reason: 'READ_UNAVAILABLE',
          message: '无法读回当前收藏夹状态，拒绝盲撤',
          requestSent: false,
          items: reversible.map((row) => ({ ...row, executed: false })),
        }
      }
      const actual = { memberships: membershipsFromSnapshot(snapshot, item.object) ?? [] }
      const expectedNow = expectedMembershipsAfterReversals(item, successfulReversals)
      const check = checkRollbackPrecondition(
        { ...item, batchExpectedMemberships: expectedNow },
        actual,
      )
      if (!check.ok) {
        stale.push({
          reversalOfSeq: item.reversalOfSeq,
          action: item.action,
          object: item.object,
          ...check,
        })
      }
    }
    if (stale.length > 0) {
      return {
        ok: false,
        code: 'ROLLBACK_STALE',
        message: '账号状态与写入后的预期不一致，未执行回滚',
        requestSent: false,
        items: reversible.map((item) => ({ ...item, executed: false })),
        stale,
        diffs: stale[0].diffs,
      }
    }
    const rollbackBatchId = newBatchId('rollback')
    const done = []
    const failed = []
    for (const item of reversible) {
      if (failed.length > 0) break
      const result = await writeAction(
        { action: item.action, object: item.object, confirm: input.confirm },
        { batchId: rollbackBatchId, kind: 'rollback', planId: batchId, reversalOfSeq: item.reversalOfSeq },
      )
      const record = {
        reversalOfSeq: item.reversalOfSeq,
        action: item.action,
        object: item.object,
        ok: result?.ok === true,
        code: typeof result?.code === 'string' ? result.code : null,
        requestSent:
          result?.requestSent === true ? true : result?.requestSent === false ? false : 'unknown',
        status: Number.isInteger(result?.status) ? result.status : null,
      }
      if (record.ok) {
        done.push(record)
        applyLocalIndexForSteps([
          { action: record.action, ok: true, bvid: record.object.bvid, aid: record.object.aid, folderId: record.object.folderId },
        ])
      } else {
        failed.push(record)
      }
    }
    upsertBatchV2({
      batchId: rollbackBatchId,
      planId: batchId,
      kind: 'rollback',
      createdAt: isoNow(),
      items: done.concat(failed).map((row) => ({
        action: row.action,
        object: row.object,
        ok: row.ok,
        code: row.code,
        requestSent: row.requestSent,
        reversalOf: row.reversalOfSeq,
      })),
      status: failed.length === 0 ? 'done' : done.length > 0 ? 'partial' : 'failed',
      reversible: false,
    })
    const allDone = failed.length === 0 && done.length === reversible.length
    if (done.length > 0) {
      upsertBatchV2({
        batchId,
        ...(batch.planId ? { planId: batch.planId } : {}),
        kind: batch.kind,
        createdAt: batch.createdAt,
        items: Array.isArray(batch.items) ? batch.items : [],
        status: allDone ? 'done' : 'partial',
        reversible: true,
        ...(allDone ? { rolledBackAt: isoNow() } : {}),
      })
    }
    const anySent = done.concat(failed).some((row) => row.requestSent === true)
    const anyUnknown = done.concat(failed).some((row) => row.requestSent === 'unknown')
    return {
      ok: allDone,
      batchId,
      rollbackBatchId,
      items: done.concat(failed),
      rolledBack: done,
      ...(failed.length > 0 ? { failed: failed[0] } : {}),
      unsupported: unsupported.length,
      ...(failed.length > 0 ? { code: failed[0].code ?? 'ROLLBACK_FAILED' } : {}),
      requestSent: anySent ? true : anyUnknown ? 'unknown' : false,
    }
  }

  return {
    mode,
    actions: ACCOUNT_ACTIONS,
    accountJournal,
    rollbackAccountBatch,
    getGates,
    getJournal: () => gatekeeper.getJournal(),
    status,
    accountStatus: status,
    setGate,
    writeAction,
    moveFavorite,
    authStatus,
    loginQr: (input) => readViaTransport('login_qr', isPlainObject(input) ? input : undefined),
    loginQrPoll: (input) => readViaTransport('login_qr_poll', isPlainObject(input) ? input : undefined),
    logout: (input) => readViaTransport('logout', isPlainObject(input) ? input : undefined),
    favRead: (input) => readViaTransport('fav_read', isPlainObject(input) ? input : undefined),
    favoriteDuplicates,
    followRead: (input) => readViaTransport('follow_read', isPlainObject(input) ? input : undefined),
    toviewRead: (input) => readViaTransport('toview_read', isPlainObject(input) ? input : undefined),
    syncFavorites,
    organizeFavorites,
    favWrite: (request = {}) =>
      writeAction({ ...request, action: request.action ?? 'fav-add' }),
    followWrite: (request = {}) =>
      writeAction({ ...request, action: request.action ?? 'follow' }),
    toviewWrite: (request = {}) =>
      writeAction({ ...request, action: request.action ?? 'toview-add' }),
  }
}
