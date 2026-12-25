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
  DEFAULT_GATES,
  GATE_NAMES,
  WRITE_ACTIONS,
  createGatekeeper,
  normalizeGates,
  readGates,
} from './gates.js'
import {
  appendJournalEntry,
  buildRollbackPlan,
  checkRollbackPrecondition,
  foldJournalStatus,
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
  validateBiliWriteObject,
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
/**
 * Classify one Bilibili auth probe into an explicit login state.
 *  - authenticated: the probe proved a logged-in mid;
 *  - unauthenticated: no cookie / no SESSDATA was configured (definitely logged out);
 *  - expired: a request was sent and Bilibili rejected the session (-101);
 *  - unavailable: cookie read failure, rate limit, timeout, network error... (unknown).
 * Only definitive results may revoke a grant or clear the session.
 */
export function classifyAuthProbe(result) {
  if (result && result.authenticated === true && result.ok !== false) {
    return {
      state: 'authenticated',
      authenticated: true,
      mid: Number.isSafeInteger(Number(result.mid)) ? Number(result.mid) : null,
      uname: typeof result.uname === 'string' ? result.uname : '',
      code: null,
      message: '',
    }
  }
  const code = result && typeof result.code === 'string' ? result.code : null
  const message = result && typeof result.message === 'string' ? result.message : ''
  if (code === 'AUTH_REQUIRED') {
    const missing = /未配置\s*cookie|缺少\s*SESSDATA/i.test(message)
    if (missing) {
      return { state: 'unauthenticated', authenticated: false, mid: null, uname: '', code, message }
    }
    if (result.requestSent === true) {
      return { state: 'expired', authenticated: false, mid: null, uname: '', code, message }
    }
    // Cookie provider failure with no request sent: temporary, not a logout.
    return {
      state: 'unavailable',
      authenticated: null,
      mid: null,
      uname: '',
      code,
      message: message || '读取登录凭据暂时失败，未发起请求',
    }
  }
  if (result && result.authenticated === false && !code) {
    // An injected auth provider answered plainly "not signed in".
    return { state: 'unauthenticated', authenticated: false, mid: null, uname: '', code: null, message }
  }
  return {
    state: 'unavailable',
    authenticated: null,
    mid: null,
    uname: '',
    code: code || 'PROBE_UNAVAILABLE',
    message: message || '暂时无法确认登录状态',
  }
}

const AUTHZ_REASON_TEXT = {
  active: '账号写入授权已开启',
  login_required: '授权仍然保留，但当前未登录 B 站账号；登录原账号后可继续使用',
  login_expired: '授权仍然保留，但 B 站登录已过期；请重新登录原账号',
  login_unknown: '授权仍然保留，但暂时无法确认 B 站登录状态；稍后重试，授权不会被撤销',
  not_logged_in: '尚未开启账号写入授权；需要先登录 B 站账号',
  account_switch: '已撤销：当前登录的 B 站账号与授权绑定的账号不同',
}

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
  // every concrete action it can really carry out. No transport means no
  // supported write action.
  const supportedActions =
    typeof transport === 'function'
      ? [...WRITE_ACTIONS]
      : hasBiliWrite
        ? [...FAVORITE_ACTIONS]
        : []

  const gates = initialGates(config, paths)
  let session = { authenticated: false, mid: null, uname: '' }
  // Last *definitive* probe. A 412/429/timeout must not overwrite this and must
  // not be presented as a fresh "authenticated" result.
  let lastKnown = null
  const gateAuth =
    typeof options.auth === 'function'
      ? options.auth
      : biliTransport
        ? async () => {
            if (!session.authenticated || !session.mid) {
              try {
                await authStatus()
              } catch {
                /* an unavailable probe leaves the session unauthenticated */
              }
            }
            return {
              authenticated: session.authenticated === true,
              mid: session.mid ?? undefined,
            }
          }
        : undefined
  const gatekeeper = createGatekeeper({
    gates,
    gatesPath: paths?.gatesFile,
    journalPath,
    ...(paths?.writeGrantsFile ? { grantsPath: paths.writeGrantsFile } : {}),
    ...(typeof gateAuth === 'function' ? { auth: gateAuth } : {}),
    supportedActions,
    ...(typeof writeTransport === 'function' ? { transport: writeTransport } : {}),
    ...(typeof now === 'function' ? { now } : {}),
    ...(typeof random === 'function' ? { random } : {}),
    ...(typeof sleep === 'function' ? { sleep } : {}),
  })

  // Sync callers share one in-flight promise. Organize apply is a writer and
  // remains mutually exclusive with any sync. This is a per-account lock; no
  // cross-process lock is introduced here.
  let collectionsBusy = false
  let syncInFlight = null
  let syncRunCounter = 0
  const syncSettledListeners = new Set()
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

  function isoNow() {
    const value = typeof now === 'function' ? now() : now
    return new Date(nowMillis(value)).toISOString()
  }

  // Latest probe classification (including transient failures). A transient
  // failure never clears session/lastKnown and never revokes a grant.
  let lastProbe = null

  function rememberSession(result) {
    if (!isPlainObject(result)) return
    const probe = classifyAuthProbe(result)
    lastProbe = { ...probe, at: isoNow() }
    if (probe.state === 'authenticated') {
      const next = {
        authenticated: true,
        mid: Number.isSafeInteger(probe.mid) ? probe.mid : null,
        uname: probe.uname,
      }
      session = next
      lastKnown = { ...next, checkedAt: isoNow() }
      // Switching to a different Bilibili account revokes a grant bound to the
      // previous account immediately (and persists the revocation).
      try {
        const grant = typeof gatekeeper.getGrantStatus === 'function' ? gatekeeper.getGrantStatus() : null
        if (grant && grant.active === true && validMid(grant.accountMid) && validMid(grant.accountMid) !== validMid(next.mid)) {
          gatekeeper.revokeGrant('account_switch')
        }
      } catch {
        /* revocation persistence failures are reported by the grant status */
      }
      return
    }
    if (probe.state === 'unauthenticated' || probe.state === 'expired') {
      session = { authenticated: false, mid: null, uname: '' }
      lastKnown = {
        ...session,
        checkedAt: isoNow(),
        reason: probe.state === 'unauthenticated' ? 'credential_missing' : 'expired',
      }
    }
    // probe.state === 'unavailable': keep the previous definitive session and
    // lastKnown untouched; lastProbe carries the temporary failure.
  }

  /** Live login view for authorization: never claims authenticated on a transient failure. */
  function liveLoginView() {
    if (lastProbe) {
      return {
        state: lastProbe.state,
        authenticated: lastProbe.state === 'authenticated' ? true : lastProbe.state === 'unavailable' ? null : false,
        mid: lastProbe.mid ?? null,
        uname: lastProbe.uname ?? '',
        code: lastProbe.code ?? null,
        message: lastProbe.message ?? '',
        checkedAt: lastProbe.at ?? null,
      }
    }
    if (session.authenticated === true && validMid(session.mid)) {
      return { state: 'authenticated', authenticated: true, mid: session.mid, uname: session.uname || '', code: null, message: '', checkedAt: lastKnown?.checkedAt ?? null }
    }
    if (lastKnown && lastKnown.reason === 'credential_missing') {
      return { state: 'unauthenticated', authenticated: false, mid: null, uname: '', code: 'AUTH_REQUIRED', message: '', checkedAt: lastKnown.checkedAt ?? null }
    }
    if (lastKnown && lastKnown.reason === 'expired') {
      return { state: 'expired', authenticated: false, mid: null, uname: '', code: 'AUTH_REQUIRED', message: '', checkedAt: lastKnown.checkedAt ?? null }
    }
    return { state: 'unknown', authenticated: null, mid: null, uname: '', code: null, message: '', checkedAt: null }
  }

  /**
   * The one authorization view shared by account_status, get_write_grant,
   * enable/revoke responses and the UI. It enriches the stored ledger state
   * with the live login state: an active grant whose login is temporarily
   * unverifiable stays active and is NOT revoked; it is merely not writable
   * until the login can be confirmed again.
   */
  function authorizationView() {
    const base = gatekeeper.getGrantStatus()
    const live = liveLoginView()
    let reason = base.reason
    let writable = false
    if (base.active) {
      if (live.authenticated === true && validMid(live.mid) === validMid(base.accountMid)) {
        reason = 'active'
        writable = true
      } else if (live.authenticated === true) {
        reason = 'account_switch'
      } else if (live.state === 'expired') {
        reason = 'login_expired'
      } else if (live.state === 'unauthenticated') {
        reason = 'login_required'
      } else {
        reason = 'login_unknown'
      }
    } else if (base.reason === 'not_enabled') {
      if (live.state === 'unauthenticated') reason = 'not_logged_in'
      else if (live.state === 'expired') reason = 'login_expired'
      else if (live.state !== 'authenticated') reason = 'login_unknown'
    }
    return {
      ...base,
      reason,
      reasonText: AUTHZ_REASON_TEXT[reason] || base.reasonText,
      writable,
      login: live,
      gates: { ...base.gates, accountWrites: base.active === true },
    }
  }

  function getGates() {
    return { ...gatekeeper.getGates() }
  }

  function status() {
    const snapshot = gatekeeper.status()
    const grant = typeof gatekeeper.getGrantStatus === 'function' ? authorizationView() : null
    const gates = { ...snapshot.gates, ...(grant ? { accountWrites: grant.active === true } : {}) }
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
      gate: { ...gates },
      gates: { ...gates },
      actions: [...ACCOUNT_ACTIONS],
      supportedActions: reportedSupported,
      transportConfigured: Boolean(snapshot.transportConfigured || biliTransport),
      breaker: snapshot.breaker,
      queueDepth: snapshot.queueDepth,
      journalEntries: snapshot.journalEntries,
      ...(grant ? { authorization: grant, writeGrant: grant } : {}),
      syncing: Boolean(syncInFlight),
      syncRunId: syncInFlight ? syncInFlight.runId : null,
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

  function validMid(value) {
    const number = Number(value)
    return Number.isSafeInteger(number) && number > 0 ? number : null
  }

  async function grantMid(input = {}) {
    const explicit = validMid(input?.mid ?? input?.accountMid)
    if (explicit) return explicit
    if (biliTransport && (!session.authenticated || !session.mid)) {
      try {
        await authStatus()
      } catch {
        /* fall through to whichever mid is already known */
      }
    }
    return validMid(session.mid) ?? validMid(lastKnown?.mid)
  }

  /** Refresh the login state through the real transport (or the injected auth provider). */
  async function freshLoginProbe() {
    if (biliTransport) {
      try {
        await authStatus()
      } catch {
        /* lastProbe keeps the previous classification; status stays honest */
      }
      return
    }
    if (typeof options.auth === 'function') {
      try {
        const value = await options.auth()
        // Route injected providers through the same session memory so an
        // account switch revokes exactly like it does for the real transport.
        rememberSession(value)
      } catch {
        lastProbe = { state: 'unavailable', authenticated: null, mid: null, uname: '', code: 'PROBE_UNAVAILABLE', message: '暂时无法确认登录状态', at: isoNow() }
      }
    }
  }

  /** Read-only view of the durable account-write authorisation plus the live login state. */
  async function getWriteGrantStatus() {
    await freshLoginProbe()
    const authorization = authorizationView()
    return { ok: true, ...authorization, authorization, gates: getGates() }
  }

  /**
   * Single confirmation enable: one explicit user action from the settings UI.
   * Requires a fresh authenticated login probe; binds the grant to that mid.
   * Repeated calls while active are idempotent and never ask again.
   */
  async function enableWriteGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    if (typeof gatekeeper.enableGrant !== 'function') {
      return { ok: false, code: 'NOT_CONFIGURED', message: '账号写入授权能力未接入', requestSent: false }
    }
    await freshLoginProbe()
    const live = liveLoginView()
    if (live.state !== 'authenticated' || !validMid(live.mid)) {
      const code = live.state === 'unauthenticated' || live.state === 'expired' ? 'AUTH_REQUIRED' : 'AUTH_UNAVAILABLE'
      return {
        ok: false,
        code,
        message:
          code === 'AUTH_REQUIRED'
            ? '请先登录 B 站账号，再确认开启账号写入授权'
            : '暂时无法确认 B 站登录状态，授权未开启；请稍后重试',
        requestSent: false,
        authorization: authorizationView(),
        gates: getGates(),
      }
    }
    const result = await gatekeeper.enableGrant({
      mid: live.mid,
      ...(typeof request.requestId === 'string' && request.requestId.trim() ? { requestId: request.requestId.trim().slice(0, 128) } : {}),
    })
    return { ...result, gates: getGates(), authorization: authorizationView() }
  }

  /** Legacy internal first call kept for compatibility; the UI never uses it. */
  async function beginWriteGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    if (typeof gatekeeper.beginGrant !== 'function') {
      return { ok: false, code: 'NOT_CONFIGURED', message: '账号写入授权能力未接入' }
    }
    const mid = await grantMid(request)
    if (!mid) return { ok: false, code: 'AUTH_REQUIRED', message: '请先登录 B 站账号，再开始写入授权' }
    const result = await gatekeeper.beginGrant({ mid })
    return { ...result, ...(result && result.gates ? {} : { gates: getGates() }), authorization: gatekeeper.getGrantStatus() }
  }

  /** Second explicit backend confirmation; atomically activates the grant. */
  async function confirmWriteGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    if (typeof gatekeeper.confirmGrant !== 'function') {
      return { ok: false, code: 'NOT_CONFIGURED', message: '账号写入授权能力未接入' }
    }
    const mid = await grantMid(request)
    if (!mid) return { ok: false, code: 'AUTH_REQUIRED', message: '请先登录 B 站账号，再确认写入授权' }
    const challengeId = typeof request.challengeId === 'string' ? request.challengeId.trim() : ''
    if (!challengeId) return { ok: false, code: 'GRANT_CHALLENGE_REQUIRED', message: '缺少第一次确认生成的挑战标识' }
    const result = await gatekeeper.confirmGrant({ challengeId, mid })
    return { ...result, gates: getGates(), authorization: gatekeeper.getGrantStatus() }
  }

  /** Revoke immediately. Unsent queued items fail their pre-send grant check. */
  async function revokeWriteGrant(input = {}) {
    const request = isPlainObject(input) ? input : {}
    const reason =
      typeof input === 'string' && input.trim()
        ? input.trim()
        : typeof request.reason === 'string' && request.reason.trim()
          ? request.reason.trim()
          : 'user'
    const result = gatekeeper.revokeGrant(reason)
    return { ...result, gates: getGates(), authorization: gatekeeper.getGrantStatus() }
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
    // Follow / relation-group / watch-later identifiers. Only whitelisted,
    // non-secret ids and names ever reach the journal; unknown fields (and
    // anything credential-shaped) are dropped here.
    for (const key of ['mid', 'fid', 'tagId', 'fromTagId', 'toTagId']) {
      const value = Number(raw[key])
      if (Number.isSafeInteger(value) && value > 0) picked[key] = value
    }
    for (const key of ['name', 'newName', 'previousName']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) picked[key] = raw[key].trim().slice(0, 80)
    }
    for (const key of ['beforeTagIds', 'afterTagIds']) {
      if (Array.isArray(raw[key])) {
        const ids = [...new Set(raw[key].map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b)
        picked[key] = ids
      }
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
      status: Number.isInteger(result?.httpStatus) ? result.httpStatus : Number.isInteger(result?.status) ? result.status : null,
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

  const NEW_ACCOUNT_WRITE_ACTIONS = Object.freeze([
    'follow', 'unfollow', 'group-create', 'group-rename', 'group-delete', 'group-move',
    'toview-add', 'toview-remove',
  ])
  const POTENTIALLY_REVERSIBLE = new Set([
    'fav-add', 'fav-remove', 'follow', 'unfollow', 'group-create', 'group-rename', 'group-move',
    'toview-add', 'toview-remove',
  ])

  function emptyCounts() {
    return { total: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0, unconfirmed: 0, alreadyApplied: 0 }
  }

  function writeFailureEnvelope(action, code, message, extra = {}) {
    return {
      ok: false, status: 'failed', action: typeof action === 'string' ? action : null,
      code, ...(message ? { message } : {}), requestSent: false, results: [], counts: emptyCounts(), retried: false, ...extra,
    }
  }

  function normalizeWriteObject(action, raw) {
    if (NEW_ACCOUNT_WRITE_ACTIONS.includes(action)) return validateBiliWriteObject(action, raw)
    if (!isPlainObject(raw)) return { ok: false, code: 'OBJECT_TYPE', message: '写对象必须是普通对象' }
    const folderId = Number(raw.folderId)
    const hasFolder = Number.isSafeInteger(folderId) && folderId > 0
    const hasAid = Number.isSafeInteger(Number(raw.aid)) && Number(raw.aid) > 0
    const hasBvid = typeof raw.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(raw.bvid.trim())
    if (action === 'folder-create') {
      if (typeof raw.title !== 'string' || !raw.title.trim()) return { ok: false, code: 'FOLDER_TITLE_REQUIRED', message: '收藏夹名称不能为空' }
      return { ok: true, object: { ...raw } }
    }
    if (!hasFolder) return { ok: false, code: 'INVALID_FOLDER_ID', message: '收藏夹操作需要正整数 folderId' }
    if ((action === 'folder-rename' || action === 'folder-create') && (typeof raw.title !== 'string' || !raw.title.trim())) {
      return { ok: false, code: 'FOLDER_TITLE_REQUIRED', message: '收藏夹名称不能为空' }
    }
    if (action === 'fav-add' && !hasAid) return { ok: false, code: 'INVALID_AID', message: '加入收藏夹需要数字 aid' }
    if (action === 'fav-remove' && !hasAid && !hasBvid) return { ok: false, code: 'VIDEO_ID_REQUIRED', message: '移出收藏夹需要 aid 或 bvid' }
    return { ok: true, object: { ...raw } }
  }

  function journalOutcomeFor(item) {
    if (item?.ok === true || item?.status === 'succeeded') {
      return item?.alreadyApplied === true || item?.code === 'ALREADY_APPLIED' ? 'ALREADY_APPLIED' : 'OK'
    }
    if (item?.status === 'unknown') return 'UNKNOWN'
    if (item?.status === 'unconfirmed') return 'UNCONFIRMED'
    if (item?.status === 'cancelled') return 'CANCELLED'
    return typeof item?.code === 'string' && item.code ? item.code : 'FAILED'
  }

  function transportMetaOf(item) {
    const meta = isPlainObject(item?.transport) ? item.transport : {}
    const out = { ...meta }
    // Early generic transports and already-applied aliases may only expose the
    // canonical top-level fields, so keep those as a fallback.
    for (const key of ['bvid', 'aid', 'mid', 'fid', 'tagId', 'previousName', 'newName', 'name']) {
      if (out[key] === undefined && item?.[key] !== undefined) out[key] = item[key]
    }
    return out
  }

  function journalDoneObject(action, rawObject, item) {
    const meta = transportMetaOf(item)
    const merged = { ...journalObjectOf(rawObject) }
    for (const key of ['mid', 'fid', 'tagId', 'fromTagId', 'toTagId', 'bvid', 'aid', 'name', 'newName', 'previousName']) {
      if (meta[key] !== undefined && meta[key] !== null) merged[key] = meta[key]
    }
    for (const key of ['beforeTagIds', 'afterTagIds']) {
      if (Array.isArray(meta[key])) merged[key] = meta[key].slice()
    }
    if (action === 'group-create') {
      const tagId = Number(meta.tagId ?? merged.tagId ?? merged.groupId)
      if (Number.isSafeInteger(tagId) && tagId > 0) merged.tagId = tagId
      else delete merged.tagId
    }
    if (action === 'group-rename') {
      const oldName = meta.previousName ?? meta.oldName ?? meta.before?.name ?? merged.previousName
      const newName = meta.newName ?? merged.newName ?? meta.afterActual?.name ?? meta.afterExpected?.name
      if (typeof oldName === 'string' && oldName) merged.previousName = oldName
      if (typeof newName === 'string' && newName) merged.newName = newName
      delete merged.name
    }
    if (action === 'folder-create' && Number.isSafeInteger(Number(item?.data?.folderId)) && Number(item.data.folderId) > 0) {
      merged.folderId = Number(item.data.folderId)
    }
    return journalObjectOf(merged)
  }

  function batchStatusFromRows(rows, total) {
    if (rows.length < total) return 'pending'
    if (rows.every((row) => row.ok)) return 'done'
    if (rows.some((row) => row.ok) || rows.some((row) => row.outcome === 'UNKNOWN' || row.outcome === 'UNCONFIRMED')) return 'partial'
    return 'failed'
  }

  async function writeAction(request = {}, context = {}) {
    const input = isPlainObject(request) ? request : {}
    const ctx = isPlainObject(context) ? context : {}
    if (input.action === 'fav-move') return moveFavorite(input, ctx)
    // A closed gate stays a pure local refusal: no snapshot read, no journal
    // write and no transport call. authorizeWrite returns the legacy flat shape.
    if (gatekeeper.getGates().accountWrites !== true) {
      return gatekeeper.authorizeWrite({
        action: input.action,
        object: input.object ?? (Array.isArray(input.objects) ? input.objects[0] : undefined),
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
      })
    }
    if (typeof writeTransport !== 'function') {
      return {
        ok: false, code: 'NOT_CONFIGURED', requestSent: false,
        action: typeof input.action === 'string' ? input.action : null,
        message: '账号通道未配置：本构建只提供本地只读能力，未注入账号 transport，不会伪造成功。',
      }
    }
    const action = input.action
    if (typeof action !== 'string' || !WRITE_ACTIONS.includes(action)) {
      return gatekeeper.authorizeWrite({ action, object: input.object })
    }
    const hasObjects = Object.prototype.hasOwnProperty.call(input, 'objects')
    if (hasObjects && input.object !== undefined) {
      return writeFailureEnvelope(action, 'REQUEST_SHAPE_INVALID', '不能同时提交 object 和 objects；请只选择一种')
    }
    let rawObjects
    let legacySingle = true
    if (hasObjects) {
      if (!Array.isArray(input.objects)) return writeFailureEnvelope(action, 'OBJECTS_REQUIRED', 'objects 必须是按顺序排列的数组')
      rawObjects = input.objects
      legacySingle = false
    } else {
      if (input.object === undefined) return writeFailureEnvelope(action, 'OBJECT_REQUIRED', '需要提供一个写对象或非空 objects[]')
      rawObjects = [input.object]
    }
    if (rawObjects.length === 0) return writeFailureEnvelope(action, 'OBJECT_REQUIRED', '至少需要一个写对象')
    if (rawObjects.length > 100) {
      return writeFailureEnvelope(action, 'BATCH_TOO_LARGE', '一次有序批量最多 100 个对象', { maxObjects: 100, received: rawObjects.length })
    }
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== null &&
        (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > 256)) {
      return writeFailureEnvelope(action, 'IDEMPOTENCY_KEY_INVALID', 'idempotencyKey 必须是 1–256 字符的非空字符串')
    }
    const objects = []
    for (let index = 0; index < rawObjects.length; index += 1) {
      const normalized = normalizeWriteObject(action, rawObjects[index])
      if (!normalized.ok) {
        return writeFailureEnvelope(action, normalized.code ?? 'INVALID_OBJECT', normalized.message ?? '写对象校验失败', { index })
      }
      objects.push(normalized.object)
    }
    const requestKeyHash =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey ? sha256Hex(input.idempotencyKey) : null
    const kind = ctx.kind === 'organize' || ctx.kind === 'rollback' || ctx.kind === 'move' ? ctx.kind : 'single'
    const planId = typeof ctx.planId === 'string' && ctx.planId ? ctx.planId : null
    const reversalOf = Number.isSafeInteger(Number(ctx.reversalOfSeq)) && Number(ctx.reversalOfSeq) > 0 ? Number(ctx.reversalOfSeq) : null
    const potentialReversible = POTENTIALLY_REVERSIBLE.has(action)
    const favoriteBefore = new Map()
    if (action === 'fav-add' || action === 'fav-remove') {
      for (let index = 0; index < objects.length; index += 1) {
        const snapshot = await readMembershipSnapshot(objects[index])
        const before = snapshot ? { memberships: membershipsFromSnapshot(snapshot, objects[index]) ?? [] } : null
        favoriteBefore.set(index, { before, afterExpected: expectedAfterOf(action, before, objects[index]) })
      }
    }
    const journalReady = journalPathsReady()
    let journalBatchId = typeof ctx.batchId === 'string' && ctx.batchId ? ctx.batchId : null
    const gateBatchIds = new Set()
    const intentByIndex = new Map()
    const rowsByIndex = new Map()
    const patchesByIndex = new Map()
    let journalFinalFailure = false
    const createdAt = isoNow()
    const indexEnabled = kind === 'single'

    function persistIndex() {
      if (!journalReady || !indexEnabled || !journalBatchId) return
      const rows = [...rowsByIndex.values()].sort((a, b) => a.index - b.index)
      upsertBatchV2({
        batchId: journalBatchId,
        ...(planId ? { planId } : {}),
        kind: 'single',
        createdAt,
        items: rows.map((row) => ({
          index: row.index, action: row.action, object: row.object, ok: row.ok, code: row.code,
          requestSent: row.requestSent, outcome: row.outcome, seq: row.seq ?? null, reversible: row.reversible === true,
        })),
        status: batchStatusFromRows(rows, objects.length),
        reversible: rows.some((row) => row.ok === true && row.reversible === true),
      })
    }

    function onBeforeSend(event = {}) {
      if (!journalReady) return { ok: true }
      // The gate also emits a `finalized` event through this hook after the
      // transport returns. Only the pre-send event may create the single
      // intent record; ignoring other types prevents a phantom intent after done.
      if (event.type !== 'before-send') return { ok: true }
      if (!journalBatchId) journalBatchId = event.batchId
      gateBatchIds.add(event.batchId)
      const index = Number.isInteger(event.index) ? event.index : 0
      const pre = favoriteBefore.get(index) ?? {}
      const operationId = event.batchId + ':' + index
      const object = journalObjectOf(event.object)
      const entry = appendJournalV2({
        phase: 'intent', batchId: journalBatchId, operationId, index, action, object,
        ...(pre.before ? { before: pre.before } : {}),
        ...(pre.afterExpected ? { afterExpected: pre.afterExpected } : {}),
        ...(planId ? { planId } : {}),
        idempotencyKey: operationId, idempotencyKeyHash: requestKeyHash ?? sha256Hex(operationId),
        reversible: potentialReversible,
        ...(reversalOf ? { reversalOf } : {}),
        ...(event.grantId ? { grantId: event.grantId } : {}),
        targetHash: event.targetHash ?? null,
        outcome: 'PENDING',
      })
      if (!entry) return { ok: false, code: 'JOURNAL_WRITE_FAILED', message: '写入日志不可写，未发起账号请求' }
      intentByIndex.set(index, { seq: entry.seq, operationId, object, before: pre.before ?? null, afterExpected: pre.afterExpected ?? null })
      return { ok: true }
    }

    function onFinalized(item = {}) {
      if (!journalReady) return
      const index = Number.isInteger(item.index) ? item.index : 0
      // Legacy folder transports put the created/renamed folder in `data`;
      // surface the same convenience ids the old flat response exposed.
      if (isPlainObject(item.data) && (action === 'folder-create' || action === 'folder-rename')) {
        const folderId = Number(item.data.folderId ?? item.data.id)
        if (Number.isSafeInteger(folderId) && folderId > 0 && item.folderId === undefined) item.folderId = folderId
        if (typeof item.data.title === 'string' && item.title === undefined) item.title = item.data.title
        patchesByIndex.set(index, { ...(patchesByIndex.get(index) ?? {}), ...(item.folderId !== undefined ? { folderId: item.folderId } : {}), ...(item.title !== undefined ? { title: item.title } : {}) })
      }
      if (item.batchId) {
        gateBatchIds.add(item.batchId)
        if (!journalBatchId) journalBatchId = item.batchId
      }
      const saved = intentByIndex.get(index) ?? null
      const rawObject = isPlainObject(item.object) ? item.object : rawObjects[index]
      const doneObject = journalDoneObject(action, rawObject, item)
      const meta = transportMetaOf(item)
      // Surface the sanitised transport facts on the returned item as well as
      // in its journal entry, so callers never need to dig into item.transport.
      const convenience = {}
      for (const key of ['mid', 'fid', 'tagId', 'groupId', 'fromTagId', 'toTagId', 'bvid', 'aid', 'name', 'oldName', 'newName', 'previousName', 'memberCount', 'beforeTagIds', 'afterTagIds', 'before', 'afterExpected', 'afterActual']) {
        if (meta[key] !== undefined && meta[key] !== null) convenience[key] = meta[key]
      }
      patchesByIndex.set(index, { ...(patchesByIndex.get(index) ?? {}), ...convenience })
      const before = meta.before ?? saved?.before ?? null
      const afterExpected = meta.afterExpected ?? saved?.afterExpected ?? null
      const afterActual = meta.afterActual ?? null
      let outcome = saved ? journalOutcomeFor(item) : 'CANCELLED'
      if (!saved && item.status !== 'cancelled') outcome = journalOutcomeFor(item)
      const requestSent = item.requestSent === true ? true : item.requestSent === 'unknown' ? 'unknown' : false
      const operationId = saved?.operationId ?? ((item.batchId || journalBatchId || 'op') + ':' + index + (saved ? '' : ':terminal'))
      const done = appendJournalV2({
        phase: 'done', batchId: journalBatchId || item.batchId, operationId, index, action, object: doneObject,
        ...(before ? { before } : {}),
        ...(afterExpected ? { afterExpected } : {}),
        ...(afterActual ? { afterActual } : {}),
        ...(planId ? { planId } : {}),
        idempotencyKey: operationId, idempotencyKeyHash: requestKeyHash ?? sha256Hex(operationId),
        reversible: potentialReversible,
        ...(reversalOf ? { reversalOf } : {}),
        ...(item.grantId ? { grantId: item.grantId } : {}),
        targetHash: item.targetHash ?? null,
        requestSent, outcome,
        ...(Number.isInteger(item.httpStatus) ? { httpStatus: item.httpStatus } : {}),
        ...(Number.isInteger(item.apiCode) ? { apiCode: item.apiCode } : {}),
      })
      if (!done) {
        journalFinalFailure = true
        const originalCode = typeof item.code === 'string' && item.code ? item.code : null
        const finalCode = saved ? 'JOURNAL_DONE_WRITE_FAILED' : (originalCode ?? 'JOURNAL_WRITE_FAILED')
        item.transportOk = item.ok === true
        item.ok = false
        item.status = 'failed'
        item.outcome = 'journal_failed'
        item.code = finalCode
        item.message = saved
          ? '账号请求已返回，但写入日志的完成记录未能落盘；请先刷新账号状态核对，勿盲目重试'
          : '写入日志不可写，未发送任何账号请求'
        item.accountJournal = {
          batchId: journalBatchId || item.batchId, intentSeq: saved?.seq ?? null, doneSeq: null,
          reversible: false, reconciled: false, operationId, error: finalCode,
        }
        patchesByIndex.set(index, {
          ok: false, status: 'failed', outcome: 'journal_failed', code: finalCode,
          message: item.message, transportOk: item.transportOk, accountJournal: item.accountJournal,
        })
      } else {
        const ok = item.ok === true
        item.accountJournal = {
          batchId: journalBatchId || item.batchId, intentSeq: saved?.seq ?? null, doneSeq: done.seq,
          reversible: potentialReversible && ok && outcome === 'OK', reconciled: false, operationId,
        }
        patchesByIndex.set(index, { ...(patchesByIndex.get(index) ?? {}), accountJournal: item.accountJournal })
      }
      rowsByIndex.set(index, {
        index, action, object: doneObject, ok: item.ok === true, code: item.code ?? outcome,
        requestSent: item.requestSent === true ? true : item.requestSent === 'unknown' ? 'unknown' : false,
        outcome, seq: done?.seq ?? null, reversible: potentialReversible && item.ok === true && outcome === 'OK',
      })
      persistIndex()
    }

    const batchRequest = {
      action, objects, retry: false,
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(journalReady ? { onEvent: onBeforeSend, onItem: onFinalized } : {}),
    }
    const top = await gatekeeper.executeBatch(batchRequest)
    if (Array.isArray(top?.results) && top.results.length > 0) {
      // The gate passes a shallow copy of each finalized item to onItem, so the
      // account-layer journal handles are merged back onto the returned items
      // by index after execution. Without this the UI and rollback would not
      // see which journal entry a result corresponds to.
      for (const item of top.results) {
        const patch = patchesByIndex.get(item.index)
        if (patch) Object.assign(item, patch)
      }
      // If the durable done record failed after a real send, the gate summary
      // was computed from an optimistic item. Recompute it from the final,
      // honest per-item verdicts so top-level ok/status/counts never claim success.
      if (journalFinalFailure) {
        const rows = top.results
        const counts = {
          total: rows.length,
          succeeded: rows.filter((item) => item.ok === true).length,
          failed: rows.filter((item) => !item.ok && item.status !== 'cancelled').length,
          cancelled: rows.filter((item) => item.status === 'cancelled').length,
          unknown: rows.filter((item) => item.status === 'unknown').length,
          unconfirmed: rows.filter((item) => item.status === 'unconfirmed').length,
          alreadyApplied: rows.filter((item) => item.alreadyApplied === true).length,
        }
        top.counts = counts
        top.ok = counts.succeeded === counts.total
        top.status = top.ok ? 'succeeded' : counts.succeeded > 0 ? 'partial' : counts.cancelled === counts.total ? 'cancelled' : 'failed'
        top.requestSent = rows.some((item) => item.requestSent === true) ? true : rows.some((item) => item.requestSent === 'unknown') ? 'unknown' : false
      }
      // Idempotency replay returns the gate's stored result. Attach the local
      // journal handles again by operation id without writing or sending anything.
      if (top.replayed === true && journalReady) {
        const replayJournal = readJournal(paths, { all: true })
        if (replayJournal.ok) {
          const replayFolded = foldJournalStatus(replayJournal.entries)
          for (const item of top.results) {
            if (item.accountJournal) continue
            const row = replayFolded.find((entry) => entry.operationId === (top.batchId + ':' + item.index) || (entry.batchId === top.batchId && entry.index === item.index))
            if (!row) continue
            item.accountJournal = {
              batchId: row.batchId, intentSeq: row.intentSeq, doneSeq: row.doneSeq, operationId: row.operationId,
              reversible: row.outcome === 'OK' && POTENTIALLY_REVERSIBLE.has(row.action), reconciled: row.reconciled === true,
            }
          }
        }
      }
      if (journalReady) {
        if (!journalBatchId && top.batchId) journalBatchId = top.batchId
        for (const item of top.results) {
          if (!item.accountJournal && journalReady) {
            // Defensive: if a future gate version skipped onItem, never claim a
            // durable log. The missing journal is surfaced instead of invented.
            item.journalMissing = true
          }
          if (item.ok === true && (action === 'fav-add' || action === 'fav-remove' || action === 'folder-create' || action === 'folder-rename' || action === 'folder-delete')) {
            applyLocalAfterWrite(action, item.object ?? objects[item.index], item)
          }
        }
        persistIndex()
      }
      if (legacySingle && top.results.length === 1) {
        const item = top.results[0]
        return {
          ...top, ...item,
          status: Number.isInteger(item.httpStatus) ? item.httpStatus : item.status,
          itemStatus: item.status,
          ...(top.replayed === true ? { requestSent: false } : {}),
        }
      }
    }
    return top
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

  /** Cookie-aware read-only relation helpers used by UI, reconcile and rollback checks. */
  async function biliAccountRead(action, method, input) {
    if (!biliTransport || typeof biliTransport[method] !== 'function') {
      if (typeof transport === 'function') return readViaTransport(action, input)
      return notConfigured(action)
    }
    try {
      const invoke = () => biliTransport[method](input)
      let response
      if (biliTransportOwned) {
        const outcome = await withCookieOperation(action, invoke)
        if (outcome.cookieFailure) return outcome.cookieFailure
        response = outcome.value
      } else {
        response = await invoke()
      }
      if (!isPlainObject(response)) {
        return { ok: false, code: 'TRANSPORT_REJECTED', requestSent: 'unknown', outcomeUnknown: true, action }
      }
      return { ...response, action: typeof response.action === 'string' ? response.action : action }
    } catch (cause) {
      return { ok: false, code: codeOf(cause, 'TRANSPORT_ERROR'), requestSent: 'unknown', outcomeUnknown: true, action, message: messageOf(cause) }
    }
  }

  function listRelationGroups(input = {}) {
    return biliAccountRead('list_relation_groups', 'listRelationGroups', input)
  }
  function relationStatus(input = {}) {
    return biliAccountRead('relation_status', 'relationStatus', input)
  }
  function userRelationGroups(input = {}) {
    return biliAccountRead('relation_user_groups', 'getUserRelationGroups', input)
  }
  function relationTagMembers(input = {}) {
    return biliAccountRead('relation_tag_members', 'getRelationTagMembers', input)
  }
  function listWatchLater(input = {}) {
    return biliAccountRead('toview_list', 'listWatchLater', input)
  }
  function lookupWatchLater(input = {}) {
    return biliAccountRead('toview_lookup', 'lookupWatchLater', input)
  }
  function resolveVideo(input = {}) {
    return biliAccountRead('video_resolve', 'resolveVideo', input)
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
    // Single-flight for manual clicks, API callers and the independent
    // auto-sync scheduler alike. A caller arriving while a sync is running
    // receives that same operation's result; no second read is issued.
    if (syncInFlight) {
      const joined = await syncInFlight.promise
      return isPlainObject(joined) ? { ...joined, shared: true, joined: true } : joined
    }
    if (collectionsBusy) {
      return {
        ok: false,
        code: 'ACCOUNT_BUSY',
        action: 'sync_favorites',
        requestSent: false,
        message: '收藏夹整理正在应用写入，稍后再同步',
      }
    }
    const requestInput = isPlainObject(input) ? input : {}
    const source =
      typeof requestInput.source === 'string' && requestInput.source ? requestInput.source.slice(0, 32) : 'manual'
    const startedAt = isoNow()
    const runId = `sync_${++syncRunCounter}_${Date.now().toString(36)}`
    const flight = { runId, source, startedAt, joined: 0, promise: null }
    // A running sync is also a collections operation: organize apply must not
    // interleave writes with it. Joiners returned above share this flight and
    // never observe ACCOUNT_BUSY because of it.
    collectionsBusy = true
    // One rejection-free promise is shared by the leader and every joiner. It
    // resolves only after the settled listeners finish, so all callers observe
    // the same enriched result (source/run id/timestamps) and listeners run once.
    flight.promise = (async () => {
      let raw
      try {
        raw = await syncFavoritesLocked(requestInput)
      } catch (cause) {
        raw = {
          ok: false,
          code: codeOf(cause, 'SYNC_FAILED'),
          action: 'sync_favorites',
          requestSent: 'unknown',
          message: messageOf(cause),
        }
      }
      const enriched = isPlainObject(raw)
        ? { ...raw, source, syncRunId: runId, startedAt, settledAt: isoNow() }
        : raw
      // The run is settled before observers are notified. Clear the locks first
      // so a listener can start a follow-up sync/organize without deadlocking or
      // hitting its own in-flight marker; the finally block only releases locks
      // still owned by this flight.
      if (syncInFlight === flight) {
        syncInFlight = null
        releaseCollections()
      }
      for (const listener of [...syncSettledListeners]) {
        try {
          await listener({ source, runId, startedAt, result: enriched })
        } catch {
          /* observer failures never alter the sync result */
        }
      }
      return enriched
    })()
    syncInFlight = flight
    try {
      return await flight.promise
    } finally {
      if (syncInFlight === flight) {
        syncInFlight = null
        releaseCollections()
      }
    }
  }

  function isSyncInFlight() {
    return Boolean(syncInFlight)
  }

  /** Subscribe to settled syncs (manual or auto). Returns an unsubscribe fn. */
  function onSyncSettled(listener) {
    if (typeof listener !== 'function') return () => {}
    syncSettledListeners.add(listener)
    return () => syncSettledListeners.delete(listener)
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
    const snapshotOwnerMid =
      Number.isSafeInteger(Number(snapshot.mid)) && Number(snapshot.mid) > 0 ? Number(snapshot.mid) : null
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
        ...(snapshotOwnerMid
          ? { local: { ...(isPlainObject(existing?.local) ? existing.local : {}), ownerMid: snapshotOwnerMid } }
          : {}),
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
      const localAll = store
        .listCollections()
        .map((summary) => {
          try {
            return store.readCollection(summary.id)
          } catch (cause) {
            return null
          }
        })
        .filter(Boolean)
      // Cross-account isolation: a complete snapshot for account B must never
      // archive folders that belong to another local account A.
      const localFull = snapshotOwnerMid
        ? localAll.filter((row) => {
            const owner = Number(row?.local?.ownerMid)
            return !Number.isSafeInteger(owner) || owner <= 0 || owner === snapshotOwnerMid
          })
        : localAll
      const allNotes = store
        .listNotes()
        .map((summary) => {
          try {
            return store.getNote(summary.id)
          } catch (cause) {
            return null
          }
        })
        .filter(Boolean)
      const scopeIds = new Set(localFull.map((row) => row.id))
      const scopeBvids = new Set(
        incomingForReconcile.flatMap((row) =>
          (Array.isArray(row.entries) ? row.entries : []).map((entry) => entry?.bvid).filter(Boolean),
        ),
      )
      const notes = snapshotOwnerMid
        ? allNotes.filter((note) => {
            const ids = Array.isArray(note?.collectionIds) ? note.collectionIds : []
            const bvid = note?.source?.bvid || note?.bvid || ''
            return ids.some((id) => scopeIds.has(id)) || Boolean(bvid && scopeBvids.has(bvid))
          })
        : allNotes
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

  function sortedIdsOf(value) {
    if (!Array.isArray(value)) return null
    const ids = value.map(Number)
    if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return null
    return [...new Set(ids)].sort((a, b) => a - b)
  }

  function sameIdsOf(left, right) {
    const a = sortedIdsOf(left)
    const b = sortedIdsOf(right)
    return Boolean(a && b && a.length === b.length && a.every((id, index) => id === b[index]))
  }

  function reconcileUnresolved(reason, message) {
    return { ok: true, classification: 'unresolved', reconciled: false, reason, message }
  }

  // Read-only observation for one uncertain write. It never mutates the
  // account: it only classifies the current server state as confirmed,
  // not-applied, or unresolved when state changed in a way that does not match
  // either side of the recorded expectation.
  async function observeAccountWrite(folded) {
    const action = folded.action
    const object = isPlainObject(folded.object) ? folded.object : {}
    const before = isPlainObject(folded.before) ? folded.before : null
    const expected = isPlainObject(folded.afterExpected) ? folded.afterExpected : null
    const actual = isPlainObject(folded.afterActual) ? folded.afterActual : null
    const outcome = (read) => {
      if (!read || read.ok !== true) {
        const code = read?.code ?? 'READ_FAILED'
        if (code === 'NOT_CONFIGURED') return { fatal: true, code: 'RECONCILE_UNSUPPORTED', message: read?.message ?? '没有可用的只读通道，无法核对' }
        return { unresolved: true, reason: code, message: read?.message ?? '读回账号状态失败，暂不能判定；未发送任何写请求' }
      }
      return null
    }
    if (action === 'follow' || action === 'unfollow') {
      const mid = Number(object.mid ?? before?.mid)
      if (!Number.isSafeInteger(mid) || mid <= 0) return { unresolved: true, reason: 'SNAPSHOT_INCOMPLETE', message: '日志缺少目标 mid，无法读回' }
      const read = await relationStatus({ mid })
      const fail = outcome(read)
      if (fail) return fail
      const snapshot = { mid: read.mid ?? mid, attribute: read.attribute ?? null, following: read.following === true, mutual: read.mutual === true, special: read.special === true }
      const wantFollowing = action === 'follow'
      if (snapshot.following === wantFollowing) {
        return { classification: 'confirmed', observed: snapshot, afterActual: { mid, following: wantFollowing }, objectPatch: { mid } }
      }
      if (snapshot.following !== wantFollowing) {
        return { classification: 'not-applied', observed: snapshot }
      }
      return { unresolved: true, reason: 'RELATION_CHANGED', message: '当前关注关系与写入前后均不一致' }
    }
    if (action === 'group-create' || action === 'group-rename' || action === 'group-delete') {
      const read = await listRelationGroups()
      const fail = outcome(read)
      if (fail) return fail
      const groups = Array.isArray(read.groups) ? read.groups.filter((g) => g && Number.isSafeInteger(Number(g.tagId)) && Number(g.tagId) > 0) : null
      if (!groups) return { unresolved: true, reason: 'GROUPS_UNAVAILABLE', message: '读回的分组列表格式不完整' }
      if (action === 'group-create') {
        const name = object.name ?? expected?.name ?? actual?.name ?? null
        const wantedId = Number(object.tagId ?? expected?.tagId ?? actual?.tagId)
        const beforeGroups = Array.isArray(before?.groups) ? before.groups : []
        const beforeIds = new Set(beforeGroups.map((g) => Number(g.tagId)))
        let found = null
        if (Number.isSafeInteger(wantedId) && wantedId > 0) found = groups.find((g) => Number(g.tagId) === wantedId) ?? null
        else if (typeof name === 'string' && name) {
          const candidates = groups.filter((g) => !beforeIds.has(Number(g.tagId)) && g.name === name)
          if (candidates.length === 1) found = candidates[0]
          else if (candidates.length > 1) return { unresolved: true, reason: 'AMBIGUOUS_NEW_GROUPS', message: '存在多个同名新分组，无法唯一确定写入结果' }
        }
        if (found) {
          if (name !== null && found.name !== name) return { unresolved: true, reason: 'GROUP_NAME_CHANGED', message: '目标分组存在但名称与记录不一致' }
          const snapshot = { tagId: Number(found.tagId), name: found.name, memberCount: Number.isInteger(found.memberCount) ? found.memberCount : null }
          return { classification: 'confirmed', observed: snapshot, afterActual: snapshot, objectPatch: { tagId: snapshot.tagId, name: snapshot.name } }
        }
        if (groups.length === 0 && beforeGroups.length === 0) return { classification: 'not-applied', observed: { groups: [] } }
        if (beforeGroups.every((bg) => groups.some((g) => Number(g.tagId) === Number(bg.tagId) && g.name === bg.name))) {
          return { classification: 'not-applied', observed: { groups: groups.map((g) => ({ tagId: Number(g.tagId), name: g.name, memberCount: g.memberCount ?? null })) } }
        }
        return { unresolved: true, reason: 'GROUPS_CHANGED', message: '分组列表变化既不符合写入前也不符合写入后的预期' }
      }
      if (action === 'group-rename') {
        const tagId = Number(object.tagId ?? before?.tagId ?? expected?.tagId)
        if (!Number.isSafeInteger(tagId) || tagId <= 0) return { unresolved: true, reason: 'SNAPSHOT_INCOMPLETE', message: '日志缺少 tagId，无法读回' }
        const oldName = before?.name ?? object.previousName ?? null
        const newName = expected?.name ?? object.newName ?? actual?.name ?? null
        const found = groups.find((g) => Number(g.tagId) === tagId) ?? null
        if (!found) return { unresolved: true, reason: 'GROUP_MISSING', message: '目标分组已不存在，无法判定是改名未生效还是后续被删除' }
        const snapshot = { tagId, name: found.name, memberCount: Number.isInteger(found.memberCount) ? found.memberCount : null }
        if (found.name === newName) return { classification: 'confirmed', observed: snapshot, afterActual: snapshot }
        if (found.name === oldName) return { classification: 'not-applied', observed: snapshot }
        return { unresolved: true, reason: 'GROUP_NAME_CHANGED', message: '分组名称既不是写入前也不是写入后的值' }
      }
      const tagId = Number(object.tagId ?? before?.tagId ?? expected?.tagId)
      if (!Number.isSafeInteger(tagId) || tagId <= 0) return { unresolved: true, reason: 'SNAPSHOT_INCOMPLETE', message: '日志缺少 tagId，无法读回' }
      const found = groups.find((g) => Number(g.tagId) === tagId) ?? null
      if (!found) return { classification: 'confirmed', observed: { tagId, exists: false } }
      return { classification: 'not-applied', observed: { tagId, exists: true, name: found.name } }
    }
    if (action === 'group-move') {
      const fid = Number(object.fid ?? before?.fid ?? expected?.fid)
      if (!Number.isSafeInteger(fid) || fid <= 0) return { unresolved: true, reason: 'SNAPSHOT_INCOMPLETE', message: '日志缺少 fid，无法读回' }
      const read = await userRelationGroups({ fid })
      const fail = outcome(read)
      if (fail) return fail
      let current
      if (Array.isArray(read.groups)) current = sortedIdsOf(read.groups.map((g) => Number(g.tagId ?? g.id)))
      else if (Array.isArray(read.memberships)) current = sortedIdsOf(read.memberships)
      if (!current) return { unresolved: true, reason: 'MEMBERSHIP_UNAVAILABLE', message: '读回的分组归属不完整' }
      const wanted = sortedIdsOf(expected?.tagIds ?? actual?.tagIds ?? object.afterTagIds)
      const original = sortedIdsOf(before?.tagIds ?? object.beforeTagIds)
      if (wanted && sameIdsOf(current, wanted)) return { classification: 'confirmed', observed: { fid, tagIds: current }, afterActual: { fid, tagIds: current } }
      if (original && sameIdsOf(current, original)) return { classification: 'not-applied', observed: { fid, tagIds: current } }
      return { unresolved: true, reason: 'MEMBERSHIPS_CHANGED', message: '当前分组归属与写入前、写入后的记录均不一致' }
    }
    if (action === 'toview-add' || action === 'toview-remove') {
      const lookupInput = {}
      if (typeof object.bvid === 'string' && object.bvid) lookupInput.bvid = object.bvid
      if (Number.isSafeInteger(Number(object.aid)) && Number(object.aid) > 0) lookupInput.aid = Number(object.aid)
      if (lookupInput.bvid === undefined && lookupInput.aid === undefined) return { unresolved: true, reason: 'SNAPSHOT_INCOMPLETE', message: '日志缺少视频标识，无法读回' }
      const read = await lookupWatchLater(lookupInput)
      const fail = outcome(read)
      if (fail) return fail
      const present = read.present === true
      const observed = { present, item: read.item ?? null }
      const wantPresent = action === 'toview-add'
      if (present === wantPresent) return { classification: 'confirmed', observed, afterActual: observed, objectPatch: { ...lookupInput } }
      return { classification: 'not-applied', observed }
    }
    if (action === 'fav-add' || action === 'fav-remove') {
      const snapshot = await readMembershipSnapshot(object)
      if (!snapshot) return { unresolved: true, reason: 'SNAPSHOT_UNAVAILABLE', message: '无法读回收藏夹归属，暂不能判定' }
      const current = membershipsFromSnapshot(snapshot, object) ?? []
      if (sameIdsOf(current, expected?.memberships)) return { classification: 'confirmed', observed: { memberships: current }, afterActual: { memberships: current } }
      if (sameIdsOf(current, before?.memberships)) return { classification: 'not-applied', observed: { memberships: current } }
      return { unresolved: true, reason: 'MEMBERSHIPS_CHANGED', message: '收藏夹归属与写入前、写入后的记录均不一致' }
    }
    return { unresolved: true, reason: 'RECONCILE_ACTION_UNSUPPORTED', message: '该动作没有可用的只读核对方式' }
  }

  async function reconcileAccountWrite(input = {}) {
    const opts = isPlainObject(input) ? input : {}
    if (!journalPathsReady()) {
      return { ok: false, code: 'JOURNAL_UNAVAILABLE', message: '写入日志不可用，无法核对', requestSent: false }
    }
    const journalRead = readJournal(paths, { all: true })
    if (!journalRead.ok) {
      return { ok: false, code: journalRead.code ?? 'JOURNAL_CORRUPT', message: journalRead.message ?? '写入日志不可读', requestSent: false }
    }
    const allEntries = Array.isArray(journalRead.entries) ? journalRead.entries : []
    const foldedAll = foldJournalStatus(allEntries)
    const seqInput = Number(opts.seq ?? opts.doneSeq ?? opts.intentSeq)
    const operationId = typeof opts.operationId === 'string' && opts.operationId ? opts.operationId : null
    let folded = null
    if (Number.isSafeInteger(seqInput) && seqInput > 0) {
      folded = foldedAll.find((row) => row.seq === seqInput || row.doneSeq === seqInput || row.intentSeq === seqInput) ?? null
    } else if (operationId) {
      folded = foldedAll.find((row) => row.operationId === operationId) ?? null
    }
    if (!folded) {
      return {
        ok: false,
        code: Number.isSafeInteger(seqInput) || operationId ? 'JOURNAL_ENTRY_NOT_FOUND' : 'RECONCILE_TARGET_REQUIRED',
        message: Number.isSafeInteger(seqInput) || operationId ? '找不到对应的写入日志项' : '核对需要 seq（日志序号）或 operationId',
        requestSent: false,
      }
    }
    const base = {
      ok: true, action: folded.action, object: folded.object, seq: folded.seq, intentSeq: folded.intentSeq, doneSeq: folded.doneSeq,
      operationId: folded.operationId, batchId: folded.batchId, index: folded.index,
      previousOutcome: folded.outcome, alreadyReconciled: folded.reconciled === true,
    }
    const known = (classification) => ({ ...base, classification, reconciled: folded.reconciled === true, entry: folded, requestSent: false })
    if (folded.outcome === 'OK') return known('confirmed')
    if (folded.outcome === 'ALREADY_APPLIED') return known('already-applied')
    if (folded.outcome === 'NOT_APPLIED') return known('not-applied')
    if (folded.outcome === 'CANCELLED' || folded.requestSent === false) return known('not-applied')
    if (folded.outcome !== 'UNKNOWN' && folded.outcome !== 'UNCONFIRMED' && folded.outcome !== 'PENDING') {
      // A definite business rejection is already a settled not-applied result.
      return known('not-applied')
    }
    if (typeof writeTransport !== 'function' && !biliTransport) {
      return { ...base, ok: false, code: 'RECONCILE_UNSUPPORTED', classification: 'unresolved', reconciled: false, requestSent: false, message: '没有可用的只读通道，无法核对；未发送任何写请求' }
    }
    const observed = await observeAccountWrite(folded)
    if (observed.fatal) {
      return { ...base, ok: false, code: observed.code, classification: 'unresolved', reconciled: false, requestSent: false, message: observed.message }
    }
    if (observed.unresolved) {
      return { ...base, classification: 'unresolved', reconciled: false, reason: observed.reason, message: observed.message, requestSent: false }
    }
    const classification = observed.classification
    const confirmed = classification === 'confirmed'
    const observedObject = { ...(isPlainObject(folded.object) ? folded.object : {}), ...(observed.objectPatch ?? {}) }
    const originalSent = folded.requestSent
    const requestSent = confirmed ? true : originalSent === false ? false : originalSent === 'unknown' ? 'unknown' : true
    // Persist a new terminal observation under the same operation key. The
    // original intent/done entries remain append-only; folding picks the latest.
    const override = appendJournalV2({
      phase: 'done', batchId: folded.batchId, operationId: folded.operationId ?? ('reconcile:' + folded.seq), index: folded.index,
      action: folded.action, object: observedObject,
      ...(folded.before ? { before: folded.before } : {}),
      ...(folded.afterExpected ? { afterExpected: folded.afterExpected } : {}),
      ...(observed.afterActual ? { afterActual: observed.afterActual } : folded.afterActual ? { afterActual: folded.afterActual } : {}),
      ...(folded.planId ? { planId: folded.planId } : {}),
      idempotencyKey: folded.idempotencyKey ?? folded.operationId ?? ('reconcile:' + folded.seq),
      ...(folded.grantId ? { grantId: folded.grantId } : {}),
      requestSent, outcome: confirmed ? 'OK' : 'NOT_APPLIED', reversible: folded.reversible === true, reconciled: true,
    })
    if (!override) {
      return { ...base, ok: false, code: 'JOURNAL_WRITE_FAILED', classification, reconciled: false, requestSent: false, observed: observed.observed, message: '核对结论已得出，但无法写入日志；未发送任何写请求' }
    }
    // Update the indexed batch row so a confirmed uncertain write becomes a
    // rollback candidate, and a not-applied one is no longer shown as pending.
    const batchesRead = readBatches(paths)
    if (batchesRead.ok) {
      const target = batchesRead.batches.find((row) => row.batchId === folded.batchId)
      if (target && Array.isArray(target.items)) {
        const nextItems = target.items.map((row) => {
          if (row.seq !== folded.seq && row.seq !== folded.doneSeq && row.seq !== folded.intentSeq) return row
          return {
            ...row, object: observedObject, ok: confirmed, seq: override.seq,
            code: confirmed ? 'RECONCILED' : 'NOT_APPLIED', outcome: confirmed ? 'OK' : 'NOT_APPLIED',
            requestSent: confirmed ? true : row.requestSent, reconciled: true,
            reversible: confirmed && POTENTIALLY_REVERSIBLE.has(folded.action),
          }
        })
        const nextReversible = nextItems.some((row) => row.ok === true && row.reversible === true)
        const nextStatus = batchStatusFromRows(nextItems, nextItems.length)
        upsertBatchV2({
          batchId: target.batchId, ...(target.planId ? { planId: target.planId } : {}), kind: target.kind, createdAt: target.createdAt,
          items: nextItems, status: nextStatus,
          reversible: nextReversible, ...(target.rollbackBatchId ? { rollbackBatchId: target.rollbackBatchId } : {}),
        })
      }
    }
    return {
      ...base, ok: true, classification, reconciled: true, seq: override.seq, doneSeq: override.seq, object: observedObject,
      observed: observed.observed, requestSent: false, entry: { ...folded, seq: override.seq, doneSeq: override.seq, outcome: confirmed ? 'OK' : 'NOT_APPLIED', requestSent, reconciled: true, object: observedObject },
      message: confirmed ? '已读回账号状态，确认写入已生效' : '已读回账号状态，确认写入未生效；未自动重发',
    }
  }

  async function accountJournal(input = {}) {
    const opts = isPlainObject(input) ? input : {}
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 500) : 100
    if (!journalPathsReady()) {
      return { ok: true, entries: [], folded: [], total: 0, nextCursor: null, batches: [], rollbackableBatches: [], unavailable: true }
    }
    const journalRead = readJournal(paths, { limit, ...(opts.cursor ? { cursor: opts.cursor } : {}) })
    const journalAll = readJournal(paths, { all: true })
    const folded = journalAll.ok ? foldJournalStatus(journalAll.entries) : []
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
      folded,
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

  async function checkRollbackPreconditionV2(item, successfulReversals = []) {
    const object = isPlainObject(item.object) ? item.object : {}
    const stale = (reason, message, extra = {}) => ({ ok: false, code: 'ROLLBACK_STALE', reason, message, ...extra })
    const readFailure = (read) => stale('READ_UNAVAILABLE', read?.message ?? '无法读回当前账号状态，拒绝盲撤', { readCode: read?.code ?? 'READ_FAILED' })
    if (item.action === 'fav-add' || item.action === 'fav-remove') {
      const snapshot = await readMembershipSnapshot(object)
      if (!snapshot) return stale('READ_UNAVAILABLE', '无法读回当前收藏夹状态，拒绝盲撤')
      const actual = { memberships: membershipsFromSnapshot(snapshot, object) ?? [] }
      const expectedNow = expectedMembershipsAfterReversals(item, successfulReversals)
      return checkRollbackPrecondition({ ...item, batchExpectedMemberships: expectedNow }, actual)
    }
    if (item.originalAction === 'follow' || item.originalAction === 'unfollow') {
      const mid = Number(object.mid)
      if (!Number.isSafeInteger(mid) || mid <= 0) return stale('SNAPSHOT_INCOMPLETE', '日志缺少 mid，无法核对当前关注关系')
      const read = await relationStatus({ mid })
      if (!read || read.ok !== true) return readFailure(read)
      const expectedFollowing = item.afterActual?.following
      if (typeof expectedFollowing !== 'boolean') return stale('SNAPSHOT_INCOMPLETE', '日志缺少写入后的关注状态，无法安全撤销')
      if (read.following !== expectedFollowing) {
        return stale('RELATION_CHANGED', '关注关系在写入后已被改动，未撤销', { expected: { following: expectedFollowing }, actual: { following: read.following === true } })
      }
      return { ok: true }
    }
    if (item.originalAction === 'group-create' && item.action === 'group-delete') {
      const tagId = Number(object.tagId)
      if (!Number.isSafeInteger(tagId) || tagId <= 0) return stale('SNAPSHOT_INCOMPLETE', '日志缺少新分组 id，无法安全撤销')
      const read = await listRelationGroups()
      if (!read || read.ok !== true) return readFailure(read)
      const groups = Array.isArray(read.groups) ? read.groups : [];
      const found = groups.find((g) => Number(g?.tagId) === tagId)
      if (!found) return stale('GROUP_CHANGED', '新建的分组已不存在，未执行删除')
      const expectedNames = new Set()
      for (const key of [item.afterActual?.name, item.afterExpected?.name, object.name]) {
        if (typeof key === 'string' && key) expectedNames.add(key)
      }
      // A prior successful rollback of a later rename restores the old name on
      // this same new group; deleting by id is still the inverse of creation.
      for (const reversal of successfulReversals) {
        const rev = reversal?.object
        if (reversal?.action === 'group-rename' && rev && Number(rev.tagId) === tagId && typeof rev.newName === 'string') expectedNames.add(rev.newName)
      }
      if (expectedNames.size === 0) return stale('SNAPSHOT_INCOMPLETE', '日志缺少新分组名称，无法确认同名')
      if (!expectedNames.has(found.name)) {
        return stale('GROUP_CHANGED', '分组名称已被改动，不再是刚创建的同名分组', { expected: [...expectedNames], actual: { name: found.name } })
      }
      const originalMembers = item.afterActual?.memberCount
      if (Number.isInteger(originalMembers) && originalMembers !== 0) return stale('GROUP_NOT_EMPTY', '该分组在创建完成后已含成员，不能按空组删除')
      if (Number(found.memberCount ?? 0) !== 0) return stale('GROUP_NOT_EMPTY', '分组当前含成员，不能按新建空组撤销', { actual: { memberCount: found.memberCount ?? null } })
      return { ok: true }
    }
    if (item.originalAction === 'group-rename' && item.action === 'group-rename') {
      const tagId = Number(object.tagId)
      if (!Number.isSafeInteger(tagId) || tagId <= 0) return stale('SNAPSHOT_INCOMPLETE', '日志缺少 tagId，无法核对改名')
      const expectedName = item.afterActual?.name ?? item.afterExpected?.name ?? object.previousName
      if (typeof expectedName !== 'string' || !expectedName) return stale('SNAPSHOT_INCOMPLETE', '日志缺少写入后的分组名称，无法安全改回')
      const read = await listRelationGroups()
      if (!read || read.ok !== true) return readFailure(read)
      const found = (Array.isArray(read.groups) ? read.groups : []).find((g) => Number(g?.tagId) === tagId)
      if (!found) return stale('GROUP_MISSING', '原分组已不存在，无法改名回退')
      if (found.name !== expectedName) return stale('GROUP_NAME_CHANGED', '分组名称在写入后已被改动，未改回', { expected: { name: expectedName }, actual: { name: found.name } })
      return { ok: true }
    }
    if (item.originalAction === 'group-move' && item.action === 'group-move') {
      const fid = Number(object.fid)
      if (!Number.isSafeInteger(fid) || fid <= 0) return stale('SNAPSHOT_INCOMPLETE', '日志缺少 fid，无法核对分组归属')
      const read = await userRelationGroups({ fid })
      if (!read || read.ok !== true) return readFailure(read)
      let current
      if (Array.isArray(read.groups)) current = sortedIdsOf(read.groups.map((g) => Number(g?.tagId ?? g?.id)))
      else if (Array.isArray(read.memberships)) current = sortedIdsOf(read.memberships)
      if (!current) return stale('MEMBERSHIP_UNAVAILABLE', '读回的分组归属不完整，拒绝盲撤')
      const expectedTags = sortedIdsOf(item.afterActual?.tagIds ?? item.afterExpected?.tagIds ?? object.beforeTagIds)
      if (!expectedTags) return stale('SNAPSHOT_INCOMPLETE', '日志缺少写入后的完整分组集合，无法安全撤销')
      if (!sameIdsOf(current, expectedTags)) {
        return stale('MEMBERSHIPS_CHANGED', '视频的分组归属在写入后已被改动，未执行撤销', { expected: { tagIds: expectedTags }, actual: { tagIds: current } })
      }
      if (typeof item.afterExpected?.specialFollow === 'boolean' && typeof read.specialFollow === 'boolean' && read.specialFollow !== item.afterExpected.specialFollow) {
        return stale('SPECIAL_FOLLOW_CHANGED', '特别关注归属与写入后的记录不一致，未执行撤销')
      }
      return { ok: true }
    }
    if (item.originalAction === 'toview-add' && item.action === 'toview-remove') {
      const lookup = {}
      if (typeof object.bvid === 'string' && object.bvid) lookup.bvid = object.bvid
      if (Number.isSafeInteger(Number(object.aid)) && Number(object.aid) > 0) lookup.aid = Number(object.aid)
      const read = await lookupWatchLater(lookup)
      if (!read || read.ok !== true) return readFailure(read)
      if (read.present !== true) return stale('ITEM_CHANGED', '该视频已不在稍后再看中，未重复撤销')
      const recorded = item.afterActual?.item
      if (isPlainObject(recorded) && isPlainObject(read.item)) {
        for (const key of ['progress', 'addAt', 'aid']) {
          if (recorded[key] !== undefined && recorded[key] !== null && read.item[key] !== recorded[key]) {
            return stale('ITEM_CHANGED', '稍后再看条目的进度或加入信息在写入后已变化，未撤销', { field: key, expected: recorded[key], actual: read.item[key] ?? null })
          }
        }
      }
      return { ok: true }
    }
    if (item.originalAction === 'toview-remove' && item.action === 'toview-add') {
      const lookup = {}
      if (typeof object.bvid === 'string' && object.bvid) lookup.bvid = object.bvid
      if (Number.isSafeInteger(Number(object.aid)) && Number(object.aid) > 0) lookup.aid = Number(object.aid)
      const read = await lookupWatchLater(lookup)
      if (!read || read.ok !== true) return readFailure(read)
      if (read.present === true) return stale('ITEM_CHANGED', '该视频当前已在稍后再看中，不再重复加入')
      return { ok: true }
    }
    return stale('PRECONDITION_UNSUPPORTED', '该动作没有可用的回滚前置核对')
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
    const journalRead = readJournal(paths, { all: true })
    if (!journalRead.ok) {
      return { ok: false, code: journalRead.code ?? 'JOURNAL_CORRUPT', message: journalRead.message ?? '写入日志不可读', requestSent: false, items: [] }
    }
    const allEntries = Array.isArray(journalRead.entries) ? journalRead.entries : []
    const foldedAll = foldJournalStatus(allEntries)
    const batchEntries = allEntries.filter((entry) => entry && entry.batchId === batchId)
    const batchEntrySeqs = new Set(batchEntries.map((entry) => entry.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0))
    const reversalEntries = allEntries.filter((entry) => entry && entry.batchId !== batchId && Number.isSafeInteger(entry.reversalOf) && entry.reversalOf > 0 && batchEntrySeqs.has(entry.reversalOf))
    // Any write in this batch whose result is still uncertain blocks the whole
    // rollback until it is explicitly reconciled by a read-only check.
    const uncertain = foldedAll.filter((row) =>
      row.batchId === batchId && (row.reversalOf === null || row.reversalOf === undefined) &&
      (row.outcome === 'UNKNOWN' || row.outcome === 'UNCONFIRMED' || row.outcome === 'PENDING' || !row.settled))
    if (uncertain.length > 0) {
      return {
        ok: false, code: 'ROLLBACK_NEEDS_RECONCILE',
        message: '批次含结果未知或未确认的写入，回滚不会猜测；请先逐项只读核对，再重试',
        requestSent: false, items: [],
        unknown: uncertain.map((row) => ({ seq: row.seq, action: row.action, object: row.object, outcome: row.outcome })),
      }
    }
    const successfulReversals = reversalEntries.filter((entry) => entry.outcome === 'OK')
    const plan = buildRollbackPlan([...batchEntries, ...reversalEntries])
    const items = Array.isArray(plan) ? plan : []
    if (items.length === 0) {
      return { ok: false, code: 'ROLLBACK_EMPTY', message: '该批次没有可回滚的写入', requestSent: false, items: [] }
    }
    const reversible = items.filter((item) => item.reversible === true)
    const unsupported = items.filter((item) => item.reversible !== true)
    if (reversible.length === 0) {
      return {
        ok: false, code: 'ROLLBACK_UNSUPPORTED', message: '该批次只含不可回滚动作，未执行撤销', requestSent: false,
        items: items.map((item) => ({ ...item, executed: false })),
        unsupported: unsupported.length,
      }
    }
    if (gatekeeper.getGates().accountWrites !== true) {
      return { ok: false, code: 'TOTAL_GATE_OFF', message: '账号写入总闸关闭，未执行回滚', requestSent: false, items: [] }
    }
    if (typeof writeTransport !== 'function') {
      return { ok: false, code: 'NOT_CONFIGURED', message: '账号通道未配置，未执行回滚', requestSent: false, items: [] }
    }
    // Phase 1: read-only precondition checks for every planned inverse against
    // the current account state. Nothing is sent if reads fail or state drifted.
    const records = new Map()
    for (const item of unsupported) {
      records.set(item.reversalOfSeq, { ...item, executed: false, requestSent: false })
    }
    const ready = []
    const stale = []
    for (const item of reversible) {
      const check = await checkRollbackPreconditionV2(item, successfulReversals)
      if (check.ok) {
        ready.push(item)
      } else {
        const record = {
          ...item, executed: false, ok: false, code: check.code ?? 'ROLLBACK_STALE', reason: check.reason ?? 'PRECONDITION_FAILED',
          message: check.message ?? '账号状态与写入后的预期不一致，未执行撤销', requestSent: false,
          ...(check.field ? { field: check.field } : {}),
          ...(check.readCode ? { readCode: check.readCode } : {}),
          ...(check.expected ? { expected: check.expected } : {}), ...(check.actual ? { actual: check.actual } : {}),
          ...(check.diffs ? { diffs: check.diffs } : {}),
        }
        stale.push(record)
        records.set(item.reversalOfSeq, record)
      }
    }
    // Phase 2: confirmed authenticated writes, serial in plan order. No
    // per-item confirm: the active two-step grant is re-checked by the gate
    // before every send. Unknown/unconfirmed/auth/rate-limit stops the rest.
    const rollbackBatchId = newBatchId('rollback')
    const done = []
    const failed = []
    let stopRemaining = null
    for (const item of ready) {
      if (stopRemaining) {
        const record = {
          ...item, executed: false, ok: false, code: 'ROLLBACK_CANCELLED', message: '前一项结果未知或授权已变化，停止发送后续回滚', requestSent: false,
          stoppedBySeq: stopRemaining, status: 'cancelled',
        }
        failed.push(record)
        records.set(item.reversalOfSeq, record)
        continue
      }
      const result = await writeAction(
        { action: item.action, object: item.object },
        { batchId: rollbackBatchId, kind: 'rollback', planId: batchId, reversalOfSeq: item.reversalOfSeq },
      )
      const sent = result?.requestSent === true ? true : result?.requestSent === false ? false : 'unknown'
      const record = {
        reversalOfSeq: item.reversalOfSeq, originalAction: item.originalAction, action: item.action, object: item.object,
        ok: result?.ok === true, code: typeof result?.code === 'string' ? result.code : null,
        ...(typeof result?.message === 'string' ? { message: result.message } : {}),
        requestSent: sent, executed: sent === true || sent === 'unknown',
        outcome: typeof result?.outcome === 'string' ? result.outcome : null,
        httpStatus: Number.isInteger(result?.httpStatus) ? result.httpStatus : null,
        journalSeq: result?.accountJournal?.doneSeq ?? null,
        ...(item.lossy === true ? { lossy: true, warning: item.warning } : {}),
      }
      records.set(item.reversalOfSeq, record)
      if (record.ok) {
        done.push(record)
        applyLocalIndexForSteps([
          { action: record.action, ok: true, bvid: record.object?.bvid, aid: record.object?.aid, folderId: record.object?.folderId },
        ])
      } else {
        failed.push(record)
        if (sent !== false || result?.outcome === 'unknown' || result?.outcome === 'unconfirmed' ||
            ['AUTHORIZATION_REVOKED', 'GRANT_REVOKED', 'AUTH_REQUIRED', 'TOTAL_GATE_OFF', 'CIRCUIT_OPEN', 'RATE_LIMITED'].includes(record.code)) {
          stopRemaining = item.reversalOfSeq
        }
      }
    }
    const attemptRecords = done.concat(failed)
    if (attemptRecords.some((row) => row.executed === true)) {
      upsertBatchV2({
        batchId: rollbackBatchId, planId: batchId, kind: 'rollback', createdAt: isoNow(),
        items: attemptRecords.map((row) => ({
          action: row.action, object: row.object, ok: row.ok, code: row.code,
          requestSent: row.requestSent, reversalOf: row.reversalOfSeq, executed: row.executed,
        })),
        status: failed.length === 0 ? 'done' : done.length > 0 ? 'partial' : 'failed', reversible: false,
      })
    }
    const allDone = stale.length === 0 && failed.length === 0 && done.length === reversible.length
    if (done.length > 0) {
      upsertBatchV2({
        batchId, ...(batch.planId ? { planId: batch.planId } : {}), kind: batch.kind, createdAt: batch.createdAt,
        items: Array.isArray(batch.items) ? batch.items : [], status: allDone ? 'done' : 'partial', reversible: true,
        ...(allDone ? { rolledBackAt: isoNow() } : {}),
      })
    }
    const orderedItems = items.map((item) => records.get(item.reversalOfSeq) ?? { ...item, executed: false })
    const lossyWarnings = reversible.filter((item) => item.lossy === true).map((item) => ({
      reversalOfSeq: item.reversalOfSeq, action: item.action, object: item.object, warning: item.warning,
    }))
    const anySent = attemptRecords.some((row) => row.requestSent === true)
    const anyUnknown = attemptRecords.some((row) => row.requestSent === 'unknown' || row.outcome === 'unknown' || row.outcome === 'unconfirmed')
    const status = allDone ? 'done' : done.length > 0 ? 'partial' : 'failed'
    return {
      ok: allDone, status, batchId, rollbackBatchId, items: orderedItems, rolledBack: done,
      ...(failed.length > 0 ? { failed: failed[0] } : {}),
      ...(stale.length > 0 ? { stale } : {}),
      ...(stale.length > 0 && failed.length === 0 ? { code: 'ROLLBACK_STALE' } : {}),
      unsupported: unsupported.length, lossyWarnings,
      ...(lossyWarnings.length > 0 ? { warning: '部分撤销是有损补偿：' + lossyWarnings.map((row) => row.warning).join('；') } : {}),
      ...(failed.length > 0 ? { code: failed[0].code ?? 'ROLLBACK_FAILED' } : {}),
      requestSent: anySent ? true : anyUnknown ? 'unknown' : false,
    }
  }

  return {
    mode,
    actions: ACCOUNT_ACTIONS,
    accountJournal,
    rollbackAccountBatch,
    reconcileAccountWrite,
    getGates,
    getJournal: () => gatekeeper.getJournal(),
    status,
    accountStatus: status,
    setGate,
    getWriteGrantStatus,
    enableWriteGrant,
    beginWriteGrant,
    confirmWriteGrant,
    revokeWriteGrant,
    writeAction,
    moveFavorite,
    authStatus,
    listRelationGroups,
    relationStatus,
    getUserRelationGroups: userRelationGroups,
    getRelationTagMembers: relationTagMembers,
    listWatchLater,
    lookupWatchLater,
    resolveVideo,
    loginQr: (input) => readViaTransport('login_qr', isPlainObject(input) ? input : undefined),
    loginQrPoll: (input) => readViaTransport('login_qr_poll', isPlainObject(input) ? input : undefined),
    logout: async (input) => {
      const result = await readViaTransport('logout', isPlainObject(input) ? input : undefined)
      if (isPlainObject(result) && result.ok === true) gatekeeper.revokeGrant('logout')
      return result
    },
    favRead: (input) => readViaTransport('fav_read', isPlainObject(input) ? input : undefined),
    favoriteDuplicates,
    followRead: (input) => readViaTransport('follow_read', isPlainObject(input) ? input : undefined),
    toviewRead: (input) => readViaTransport('toview_read', isPlainObject(input) ? input : undefined),
    syncFavorites,
    syncCollectionsShared: syncFavorites,
    isSyncInFlight,
    isSyncing: isSyncInFlight,
    onSyncSettled,
    organizeFavorites,
    favWrite: (request = {}) =>
      writeAction({ ...request, action: request.action ?? 'fav-add' }),
    followWrite: (request = {}) =>
      writeAction({ ...request, action: request.action ?? 'follow' }),
    toviewWrite: (request = {}) =>
      writeAction({ ...request, action: request.action ?? 'toview-add' }),
  }
}
