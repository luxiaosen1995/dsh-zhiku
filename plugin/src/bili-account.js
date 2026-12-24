/**
 * dsh-zhiku real Bilibili account transport.
 *
 * Endpoints used:
 *   GET  https://api.bilibili.com/x/web-interface/nav
 *   GET  https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=<mid>
 *   GET  https://api.bilibili.com/x/v3/fav/resource/list?media_id=<id>&pn=<n>&ps=20
 *   POST https://api.bilibili.com/x/v3/fav/resource/deal
 *        form: rid=<aid>&type=2&csrf=<bili_jct>&add_media_ids=<folderId>
 *              or del_media_ids=<folderId>
 *   GET  https://api.bilibili.com/x/v3/fav/resource/ids?media_id=<id>
 *        lightweight membership lookup used before a write and for rollback
 *   POST https://api.bilibili.com/x/v3/fav/folder/add
 *        form: title=<title>&privacy=0|1&csrf=<bili_jct>[&intro=…&cover=…]
 *   POST https://api.bilibili.com/x/v3/fav/folder/edit
 *        form: media_id=<id>&title=<title>&csrf=<bili_jct>[&intro=…&privacy=…&cover=…]
 *   POST https://api.bilibili.com/x/v3/fav/folder/del
 *        form: media_ids=<id>&csrf=<bili_jct>
 *
 * Credential rules:
 *   - the cookie comes only from the injected `getCookie` callback;
 *   - it is placed only in the Cookie request header and is never logged,
 *     returned in any result, journaled, or written to a file;
 *   - a missing SESSDATA is `AUTH_REQUIRED`; a missing bili_jct is
 *     `CSRF_MISSING` and no write request is sent.
 *
 * Network rules: calls are serialized with pacing + jitter. Read-only calls use
 * bounded jittered backoff and a cooldown; write calls are one attempt. HTTP
 * 412/429 (and the equivalent API codes -412/-509/-799) are returned with
 * `httpStatus` so the gatekeeper's circuit breaker in gates.js opens.
 */

import { DEFAULT_REFERER, DEFAULT_TIMEOUT_MS, DEFAULT_USER_AGENT } from './bili.js'
import {
  BILI_RELATION_WRITE_ACTIONS,
  BILI_WRITE_ENDPOINTS,
  createBiliWriteActions,
} from './bili-write-actions.js'

export {
  BILI_RELATION_WRITE_ACTIONS,
  BILI_WRITE_ENDPOINTS,
  normalizeBvid,
  normalizeGroupName,
  normalizePositiveId,
  validateBiliWriteObject,
} from './bili-write-actions.js'

export const BILI_API = 'https://api.bilibili.com'
export const BILI_PASSPORT = 'https://passport.bilibili.com'

export const BILI_ACCOUNT_ENDPOINTS = Object.freeze({
  nav: `${BILI_API}/x/web-interface/nav`,
  folderListAll: `${BILI_API}/x/v3/fav/folder/created/list-all`,
  resourceList: `${BILI_API}/x/v3/fav/resource/list`,
  resourceIds: `${BILI_API}/x/v3/fav/resource/ids`,
  resourceDeal: `${BILI_API}/x/v3/fav/resource/deal`,
  folderAdd: `${BILI_API}/x/v3/fav/folder/add`,
  folderInfo: `${BILI_API}/x/v3/fav/folder/info`,
  folderEdit: `${BILI_API}/x/v3/fav/folder/edit`,
  folderDelete: `${BILI_API}/x/v3/fav/folder/del`,
  ...BILI_WRITE_ENDPOINTS,
})

/** Account actions the real Bilibili transport can carry out.
 *  Moving a video is still an account-level orchestration of fav-add then
 *  fav-remove; it is deliberately not a single transport action. The other
 *  eight actions are carried by bili-write-actions.js. */
export const BILI_ACCOUNT_WRITE_ACTIONS = Object.freeze([
  'fav-add',
  'fav-remove',
  'folder-create',
  'folder-rename',
  'folder-delete',
  ...BILI_RELATION_WRITE_ACTIONS,
])

export const FAV_LIMITS = Object.freeze({
  maxFolders: 50,
  maxItemsPerFolder: 2000,
  pageSize: 20,
})

const MAX_PAGES_PER_FOLDER = 120
const MAX_TEXT_LENGTH = 300

const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const POSITIVE_ID_RE = /^[1-9]\d{0,19}$/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Canonical positive folder/media id: number or digits-only string; anything
 * else (including `0`, negatives, decimals) becomes null.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function normalizeFolderId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!POSITIVE_ID_RE.test(trimmed)) return null
    const number = Number(trimmed)
    return Number.isSafeInteger(number) && number > 0 ? number : null
  }
  if (isPlainObject(value)) {
    return normalizeFolderId(value.folderId ?? value.mediaId ?? value.id ?? value.fid)
  }
  return null
}

function cleanText(value, maxLength = MAX_TEXT_LENGTH) {
  const text = String(value ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    .trim()
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** User-entered favourite-folder title: trim only, reject control characters
 *  or oversize input instead of silently rewriting what will be sent. */
function folderTitleInput(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > 100 || /[\u0000-\u001f\u007f]/.test(text)) return ''
  return text
}

/** Redact cookie-shaped substrings from a remote message; never echo a secret. */
function redactSecrets(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[redacted]')
  }
  return out
    .replace(/SESSDATA=[^;\s]*/gi, 'SESSDATA=[redacted]')
    .replace(/bili_jct=[^;\s]*/gi, 'bili_jct=[redacted]')
    .slice(0, MAX_TEXT_LENGTH)
}

function cookieParts(raw) {
    const parts = new Map()
  for (const segment of raw.split(';')) {
    const at = segment.indexOf('=')
    if (at <= 0) continue
    const key = segment.slice(0, at).trim()
    if (!key) continue
    parts.set(key, segment.slice(at + 1).trim())
  }
    const sessdata = parts.get('SESSDATA') ?? ''
    const csrf = parts.get('bili_jct') ?? ''
    const rawMid = parts.get('DedeUserID') ?? ''
    const mid = /^[1-9]\d{0,19}$/.test(rawMid) && Number.isSafeInteger(Number(rawMid)) ? Number(rawMid) : null
    return { ok: sessdata.length > 0, sessdata, csrf, mid }
  }

function parseFolderList(payload) {
  const data = isPlainObject(payload?.data) ? payload.data : null
  const rows = Array.isArray(data?.list)
    ? data.list
    : Array.isArray(payload?.data)
      ? payload.data
      : []
  const folders = []
  const seen = new Set()
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const mediaId = normalizeFolderId(row.id ?? row.media_id ?? row.fid)
    if (mediaId === null || seen.has(mediaId)) continue
    seen.add(mediaId)
    const mediaCount = Number(row.media_count)
    folders.push({
      mediaId,
      title: cleanText(row.title, 120),
      mediaCount: Number.isSafeInteger(mediaCount) && mediaCount >= 0 ? mediaCount : 0,
    })
  }
  return folders
}

function normalizeMedia(media) {
  if (!isPlainObject(media)) return null
  const rawBvid = typeof media.bvid === 'string' ? media.bvid.trim() : ''
  if (!BVID_RE.test(rawBvid)) return null
  const aid = Number(media.id ?? media.aid)
  const entry = { bvid: rawBvid, title: cleanText(media.title) }
  if (Number.isSafeInteger(aid) && aid > 0) entry.aid = aid
  return entry
}

/**
 * Pure duplicate audit over a `fav_read` snapshot. A video is a duplicate when
 * it appears in two or more favourite folders.
 *
 * @param {{collections?: Array<{sourceId?: unknown, title?: unknown, entries?: Array<{bvid?: unknown, title?: unknown, aid?: unknown}>}>}} snapshot
 * @returns {{duplicates: Array<{bvid: string, title: string, folderIds: number[], folderTitles: string[]}>, scanned: {folders: number, entries: number, duplicates: number}}}
 */
export function findFavoriteDuplicates(snapshot) {
  const collections = Array.isArray(snapshot?.collections) ? snapshot.collections : []
  const byBvid = new Map()
  let entryCount = 0
  let folderCount = 0
  for (const collection of collections) {
    if (!isPlainObject(collection) || !Array.isArray(collection.entries)) continue
    folderCount += 1
    const folderId = normalizeFolderId(collection.sourceId)
    const folderTitle = cleanText(collection.title, 120)
    for (const entry of collection.entries) {
      if (!isPlainObject(entry)) continue
      const bvid = typeof entry.bvid === 'string' ? entry.bvid.trim() : ''
      if (!BVID_RE.test(bvid)) continue
      entryCount += 1
      let row = byBvid.get(bvid)
      if (!row) {
        row = {
          bvid,
          title: cleanText(entry.title) || bvid,
          folderIds: [],
          folderTitles: [],
        }
        byBvid.set(bvid, row)
      }
      if (folderId === null || row.folderIds.includes(folderId)) continue
      row.folderIds.push(folderId)
      row.folderTitles.push(folderTitle)
      const entryTitle = cleanText(entry.title)
      if (entryTitle && (row.title === bvid || row.title === '')) row.title = entryTitle
    }
  }
  const duplicates = [...byBvid.values()].filter((row) => row.folderIds.length >= 2)
  return {
    duplicates,
    scanned: { folders: folderCount, entries: entryCount, duplicates: duplicates.length },
  }
}

/**
 * Create the real account transport. The returned object is callable through
 * `write(call)` / `call(call)` (the gates.js transport contract) and exposes the
 * named read operations directly.
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   getCookie?: () => string|null|undefined,
 *   userAgent?: string,
 *   referer?: string,
 *   timeoutMs?: number,
 *   now?: () => Date|number|string,
 *   maxFolders?: number,
 *   maxItemsPerFolder?: number,
 *   pageSize?: number,
 * }} [options]
 */
export function createBilibiliTransport(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    getCookie,
    userAgent = DEFAULT_USER_AGENT,
    referer = DEFAULT_REFERER,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options

  const folderCap = Math.max(1, Number(options.maxFolders) || FAV_LIMITS.maxFolders)
  const itemCap = Math.max(1, Number(options.maxItemsPerFolder) || FAV_LIMITS.maxItemsPerFolder)
  const pageSize = Math.min(Math.max(1, Number(options.pageSize) || FAV_LIMITS.pageSize), 40)
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
  const random = typeof options.random === 'function' ? options.random : Math.random
  const clock = typeof options.now === 'function'
    ? () => new Date(options.now()).getTime()
    : () => Date.now()
  const injectedFetch = typeof options.fetchImpl === 'function'
  const minRequestIntervalMs = Number.isFinite(Number(options.minRequestIntervalMs))
    ? Math.max(0, Number(options.minRequestIntervalMs))
    : injectedFetch
      ? 0
      : 650
  const maxJitterMs = Number.isFinite(Number(options.maxJitterMs))
    ? Math.max(0, Number(options.maxJitterMs))
    : injectedFetch
      ? 0
      : 350
  const maxReadRetries = Number.isFinite(Number(options.maxReadRetries))
    ? Math.max(0, Math.floor(Number(options.maxReadRetries)))
    : injectedFetch
      ? 0
      : 3
  const rateLimitCooldownMs = Number.isFinite(Number(options.rateLimitCooldownMs))
    ? Math.max(30_000, Number(options.rateLimitCooldownMs))
    : 600_000
  // Tests inject a fake fetch and expect exact call counts; only the production
  // default fetch path opts into the extra anonymous fingerprint request.
  const fingerprintEnabled =
    options.fingerprint !== false &&
    (typeof options.fetchImpl !== 'function' || options.enableFingerprint === true)

  let requestSlot = 0
  let requestQueue = Promise.resolve()
  let cooldownUntil = 0
  let deviceCookie = null
  let deviceTried = false

  function nextJitter() {
    return Math.floor(random() * (maxJitterMs + 1))
  }

  function pace() {
    const run = requestQueue.then(async () => {
      const wait = Math.max(0, requestSlot - clock())
      if (wait > 0) await sleep(wait)
      requestSlot = clock() + minRequestIntervalMs + nextJitter()
    })
    requestQueue = run.catch(() => {})
    return run
  }

  function retryAfterOf(response) {
    try {
      const raw = response?.headers?.get?.('retry-after')
      if (!raw) return 0
      const seconds = Number(raw)
      const milliseconds = Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(raw) - Date.now()
      if (!Number.isFinite(milliseconds)) return 0
      return Math.min(600_000, Math.max(30_000, milliseconds))
    } catch {
      return 0
    }
  }

  async function ensureDeviceCookie() {
    if (!fingerprintEnabled || deviceCookie || deviceTried || typeof fetchImpl !== 'function') {
      return deviceCookie
    }
    deviceTried = true
    try {
      await pace()
      const response = await fetchImpl('https://api.bilibili.com/x/frontend/finger/spi', {
        method: 'GET',
        headers: {
          'User-Agent': userAgent,
          Referer: referer,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        redirect: 'follow',
      })
      if (!response || response.status !== 200) return null
      const data = await response.json()
      const body = data?.data
      const pairs = [
        body?.b_3 ? 'buvid3=' + body.b_3 : '',
        body?.b_4 ? 'buvid4=' + body.b_4 : '',
        body?.b_nut ? 'b_nut=' + body.b_nut : '',
      ].filter(Boolean)
      if (pairs.length > 0) deviceCookie = pairs.join('; ')
    } catch {
      deviceCookie = null
    }
    return deviceCookie
  }

  /** Internal only: the returned object never leaves this function. */
  function loadCookie() {
    let raw
    try {
      raw = typeof getCookie === 'function' ? getCookie() : null
    } catch {
      return { ok: false, code: 'AUTH_REQUIRED', message: '读取 cookie 失败；未发起请求' }
    }
    if (typeof raw !== 'string' || raw.trim() === '') {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        message: '未配置 cookie；本构建只支持导入 SESSDATA 与 bili_jct',
      }
    }
    const parts = cookieParts(raw)
    if (!parts.ok) {
      return { ok: false, code: 'AUTH_REQUIRED', message: 'cookie 缺少 SESSDATA，请重新导入' }
    }
    return { ok: true, raw, sessdata: parts.sessdata, csrf: parts.csrf, mid: parts.mid }
  }

  function endpoint(url, query) {
    const target = new URL(url)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue
      target.searchParams.set(key, String(value))
    }
    return target.toString()
  }

  async function request({ url, method = 'GET', cookie, form }) {
    if (typeof fetchImpl !== 'function') {
      return {
        ok: false,
        code: 'DEPENDENCY_MISSING',
        message: '没有可用的 fetch 实现',
        requestSent: false,
        retried: false,
      }
    }
    await pace()
    const headers = {
      'User-Agent': userAgent,
      Referer: referer,
      Origin: 'https://www.bilibili.com',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    }
    if (cookie?.raw) {
      const extra = deviceCookie && !/buvid3=/i.test(cookie.raw) ? '; ' + deviceCookie : ''
      headers.Cookie = cookie.raw + extra
    }
    let body
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(form).toString()
    }
    let response
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'follow',
        ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? { signal: AbortSignal.timeout(timeoutMs) }
          : {}),
      })
    } catch (cause) {
      const timeout = Boolean(cause && (cause.name === 'TimeoutError' || cause.name === 'AbortError'))
      return {
        ok: false,
        code: timeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: timeout ? '请求超时' : '网络请求失败',
        requestSent: true,
        retried: false,
      }
    }
    const status = Number(response?.status) || 0
    if (status === 412 || status === 429) {
      return {
        ok: false,
        code: status === 429 ? 'HTTP_429' : 'HTTP_412',
        httpStatus: status,
        status,
        retryAfterMs: retryAfterOf(response),
        requestSent: true,
        retried: false,
      }
    }
    let text
    try {
      text = await response.text()
    } catch {
      return {
        ok: false,
        code: 'BILI_PARSE_ERROR',
        status,
        message: '响应无法读取',
        requestSent: true,
        retried: false,
      }
    }
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        code: 'HTTP_ERROR',
        status,
        message: `HTTP ${status}`,
        requestSent: true,
        retried: false,
      }
    }
    let data
    try {
      data = JSON.parse(text)
    } catch {
      return {
        ok: false,
        code: 'BILI_PARSE_ERROR',
        status,
        message: '响应不是 JSON',
        requestSent: true,
        retried: false,
      }
    }
    // The scan-login poll carries the session cookies on the response, so keep
    // them when the runtime exposes them. Nothing else reads this field.
    const setCookies = response && response.headers && typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : []
    return {
      ok: true,
      status,
      data,
      requestSent: true,
      retried: false,
      ...(setCookies.length ? { setCookies } : {}),
    }
  }

  function rateLimitOf(body) {
    const code = Number(body?.code)
    if (code === -412) return 412
    if (code === -509 || code === -799) return 429
    return null
  }

  function rateLimitResult(httpStatus, apiCode, extra = {}) {
    return {
      ok: false,
      code: httpStatus === 429 ? 'HTTP_429' : 'HTTP_412',
      httpStatus,
      status: httpStatus,
      apiCode: Number.isFinite(apiCode) ? apiCode : null,
      requestSent: true,
      retried: false,
      ...extra,
    }
  }

  function apiFailure(body, secrets = []) {
    const apiCode = Number(body?.code)
    const message = redactSecrets(body?.message ?? body?.msg ?? 'Bilibili API error', secrets)
    if (apiCode === -101) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        apiCode,
        message: 'cookie 已失效或未登录',
        requestSent: true,
        retried: false,
      }
    }
    if (apiCode === -111) {
      return {
        ok: false,
        code: 'CSRF_INVALID',
        apiCode,
        message: 'csrf 校验失败，bili_jct 可能已过期',
        requestSent: true,
        retried: false,
      }
    }
    if (apiCode === 62002) {
      return {
        ok: false,
        code: 'FAV_FOLDER_UNAVAILABLE',
        apiCode,
        message,
        requestSent: true,
        retried: false,
      }
    }
    if (apiCode === 62004) {
      return {
        ok: false,
        code: 'FAV_FOLDER_NOT_FOUND',
        apiCode,
        message,
        requestSent: true,
        retried: false,
      }
    }
    return {
      ok: false,
      code: 'BILI_API_ERROR',
      apiCode: Number.isFinite(apiCode) ? apiCode : null,
      message,
      requestSent: true,
      retried: false,
    }
  }

  async function readOnce(url, cookie, query, secrets) {
    const result = await request({ url: endpoint(url, query), cookie })
    if (!result.ok) return result
    const body = result.data
    if (!isPlainObject(body)) {
      return {
        ok: false,
        code: 'BILI_PARSE_ERROR',
        status: result.status,
        message: '响应结构不可识别',
        requestSent: true,
        retried: false,
      }
    }
    const rate = rateLimitOf(body)
    if (rate !== null) {
      return rateLimitResult(rate, body.code, {
        retryAfterMs: result.retryAfterMs || 0,
        requestSent: true,
      })
    }
    if (Number(body.code) !== 0) return apiFailure(body, secrets)
    return result
  }

  /**
   * Read-only calls get bounded backoff with jitter. The backoff schedule
   * (2s/6s/12s, ~20s total) covers Bilibili's usual short rhythm-control window;
   * after that the transport opens a cooldown so a background retry loop cannot
   * keep renewing the block. Write calls never use this helper.
   */
  async function readJson(url, cookie, query, secrets, options = {}) {
    const retry = options.retry !== false
    const bypassCooldown = options.bypassCooldown === true
    const retries = retry ? maxReadRetries : 0
    const delays = [2_000, 6_000, 12_000]
    let last = null
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (!bypassCooldown && cooldownUntil > clock()) {
        return rateLimitResult(412, null, {
          retryAfterMs: cooldownUntil - clock(),
          cooldownUntil,
          retried: false,
          message: 'B站限流冷却中；请稍后再试',
        })
      }
      const result = await readOnce(url, cookie, query, secrets)
      if (result.ok) return result
      if (result.code !== 'HTTP_412' && result.code !== 'HTTP_429') return result
      last = result
      if (attempt >= retries) break
      // A 412 is also the point where a browser-like anonymous fingerprint can
      // help; fetch it once before the first backoff instead of on every call.
      await ensureDeviceCookie()
      const base = result.retryAfterMs && result.retryAfterMs > 0
        ? result.retryAfterMs
        : delays[Math.min(attempt, delays.length - 1)]
      await sleep(base + nextJitter())
    }
    cooldownUntil = clock() + rateLimitCooldownMs
    return {
      ...(last || {}),
      ok: false,
      code: last?.code || 'HTTP_412',
      httpStatus: last?.httpStatus || 412,
      status: last?.status || 412,
      retryAfterMs: rateLimitCooldownMs,
      cooldownUntil,
      retried: retries > 0,
      message: 'B站限流，已进入冷却；请稍后再试',
    }
  }

  async function authStatus() {
    const cookie = loadCookie()
    if (!cookie.ok) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        authenticated: false,
        action: 'auth_status',
        requestSent: false,
        retried: false,
        message: cookie.message,
      }
    }
    const result = await readJson(BILI_ACCOUNT_ENDPOINTS.nav, cookie, undefined, [
      cookie.sessdata,
      cookie.csrf,
      cookie.raw,
    ], { retry: false, bypassCooldown: true })
    if (!result.ok) return { ...result, authenticated: false, action: 'auth_status' }
    const data = isPlainObject(result.data.data) ? result.data.data : {}
    if (data.isLogin !== true) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        authenticated: false,
        action: 'auth_status',
        requestSent: true,
        retried: false,
        message: '登录态无效或已过期',
      }
    }
    const mid = Number(data.mid)
    return {
      ok: true,
      authenticated: true,
      mid: Number.isSafeInteger(mid) && mid > 0 ? mid : null,
      uname: cleanText(data.uname, 80),
      action: 'auth_status',
      requestSent: true,
      retried: false,
    }
  }

  async function readFolder(folderId, cookie, secrets, hint) {
    const entries = []
    const seen = new Set()
    let info = null
    let hasMore = true
    let truncated = false
    let page = 1
    let scanned = 0
    while (hasMore) {
      const result = await readJson(
        BILI_ACCOUNT_ENDPOINTS.resourceList,
        cookie,
        { media_id: folderId, pn: page, ps: pageSize },
        secrets,
      )
      if (!result.ok) return { ...result, folderId }
      const data = isPlainObject(result.data.data) ? result.data.data : {}
      if (!info && isPlainObject(data.info)) info = data.info
      const medias = Array.isArray(data.medias) ? data.medias : []
      for (const media of medias) {
        scanned += 1
        const entry = normalizeMedia(media)
        if (!entry || seen.has(entry.bvid)) continue
        seen.add(entry.bvid)
        entries.push(entry)
        if (entries.length >= itemCap) {
          truncated = true
          break
        }
      }
      page += 1
      hasMore = data.has_more === true || data.has_more === 1
      if (
        !hasMore ||
        entries.length >= itemCap ||
        medias.length === 0 ||
        page > MAX_PAGES_PER_FOLDER
      ) {
        break
      }
    }
    const mediaCount = Number(info?.media_count)
    const titleText = cleanText(info?.title ?? hint?.title ?? '', 120)
    return {
      ok: true,
      collection: {
        sourceId: folderId,
        title: titleText || `收藏夹 ${folderId}`,
        entries,
        mediaCount: Number.isSafeInteger(mediaCount) && mediaCount >= 0
          ? mediaCount
          : Number(hint?.mediaCount) || entries.length,
        ...(titleText ? {} : { titleFallback: true }),
      },
      truncated,
      scanned,
      pages: page - 1,
      requestSent: true,
    }
  }

  async function favRead(input = {}) {
    const requestInput = isPlainObject(input) ? input : {}
    const cookie = loadCookie()
    if (!cookie.ok) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        action: 'fav_read',
        collections: [],
        requestSent: false,
        retried: false,
        message: cookie.message,
      }
    }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw]

    let folderId = null
    if (requestInput.folderId !== undefined && requestInput.folderId !== null) {
      folderId = normalizeFolderId(requestInput.folderId)
      if (folderId === null) {
        return {
          ok: false,
          code: 'INVALID_FOLDER_ID',
          action: 'fav_read',
          collections: [],
          requestSent: false,
          retried: false,
          message: 'folderId 必须是正整数',
        }
      }
    }

    let mid = normalizeFolderId(requestInput.mid)
    if (mid === null) {
      const auth = await authStatus()
      if (!auth.ok) return { ...auth, action: 'fav_read', collections: [] }
      mid = auth.mid
      if (!mid) {
        return {
          ok: false,
          code: 'AUTH_REQUIRED',
          action: 'fav_read',
          collections: [],
          requestSent: true,
          retried: false,
          message: '登录响应缺少 mid',
        }
      }
    }

    if (folderId !== null) {
      const read = await readFolder(folderId, cookie, secrets, null)
      if (!read.ok) return { ...read, action: 'fav_read', mid, collections: [] }
      return {
        ok: true,
        mid,
        collections: [read.collection],
        truncated: read.truncated === true,
        action: 'fav_read',
        requestSent: true,
        retried: false,
      }
    }

    const list = await readJson(
      BILI_ACCOUNT_ENDPOINTS.folderListAll,
      cookie,
      { up_mid: mid },
      secrets,
    )
    if (!list.ok) return { ...list, action: 'fav_read', mid, collections: [] }
    const folders = parseFolderList(list.data)
    const capped = folders.slice(0, folderCap)
    let truncated = folders.length > capped.length
    const collections = []
    for (const folder of capped) {
      const read = await readFolder(folder.mediaId, cookie, secrets, folder)
      if (!read.ok) return { ...read, action: 'fav_read', mid, collections }
      collections.push(read.collection)
      if (read.truncated) truncated = true
    }
    return {
      ok: true,
      mid,
      collections,
      truncated,
      action: 'fav_read',
      requestSent: true,
      retried: false,
    }
  }

  async function favoriteDuplicates(input = {}) {
    const read = await favRead(input)
    if (!read.ok) return { ...read, action: 'favorite_duplicates' }
    const found = findFavoriteDuplicates(read)
    return {
      ok: true,
      duplicates: found.duplicates,
      scanned: found.scanned,
      mid: read.mid,
      truncated: read.truncated === true,
      action: 'favorite_duplicates',
      requestSent: read.requestSent === true,
      retried: false,
    }
  }

  /**
   * Read-only membership lookup for one video. The per-folder resource page
   * API returns titles and needs dozens of paced requests for a large folder;
   * the ids endpoint returns the whole folder in one response. Use it before a
   * write and for rollback checks so a real write is not blocked by an 80s scan.
   */
  async function membershipsForVideo(input = {}) {
    const raw = isPlainObject(input) ? input : {}
    const bvid = typeof raw.bvid === 'string' && BVID_RE.test(raw.bvid.trim()) ? raw.bvid.trim() : ''
    const rawAid = Number(raw.aid)
    const aid = Number.isSafeInteger(rawAid) && rawAid > 0 ? rawAid : null
    if (!bvid && aid === null) {
      return {
        ok: false,
        code: 'VIDEO_ID_REQUIRED',
        action: 'favorite_membership',
        memberships: [],
        requestSent: false,
        retried: false,
        message: '收藏归属查询需要 bvid 或数字 aid',
      }
    }
    const cookie = loadCookie()
    if (!cookie.ok) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        action: 'favorite_membership',
        memberships: [],
        requestSent: false,
        retried: false,
        message: cookie.message,
      }
    }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw]
    let mid = normalizeFolderId(raw.mid)
    if (mid === null) {
      const auth = await authStatus()
      if (!auth.ok) return { ...auth, action: 'favorite_membership', memberships: [] }
      mid = auth.mid
      if (!mid) {
        return {
          ok: false,
          code: 'AUTH_REQUIRED',
          action: 'favorite_membership',
          memberships: [],
          requestSent: false,
          retried: false,
          message: '登录响应缺少 mid',
        }
      }
    }
    const list = await readJson(
      BILI_ACCOUNT_ENDPOINTS.folderListAll,
      cookie,
      { up_mid: mid },
      secrets,
    )
    if (!list.ok) return { ...list, action: 'favorite_membership', memberships: [] }
    const folders = parseFolderList(list.data)
    const memberships = []
    for (const folder of folders) {
      const result = await readJson(
        BILI_ACCOUNT_ENDPOINTS.resourceIds,
        cookie,
        { media_id: folder.mediaId },
        secrets,
      )
      if (!result.ok) {
        return { ...result, action: 'favorite_membership', memberships: [] }
      }
      const rows = result.data?.data
      if (!Array.isArray(rows)) {
        return {
          ok: false,
          code: 'BILI_PARSE_ERROR',
          action: 'favorite_membership',
          memberships: [],
          requestSent: true,
          retried: false,
          message: '收藏夹内容 id 列表格式不可识别',
        }
      }
      const hit = rows.some((row) => {
        if (!isPlainObject(row)) return false
        const rowBvid = typeof row.bvid === 'string' ? row.bvid.trim() : ''
        if (bvid && rowBvid === bvid) return true
        if (!bvid && rowBvid) return false
        const rowAid = Number(row.id ?? row.aid)
        return aid !== null && Number.isSafeInteger(rowAid) && rowAid === aid
      })
      if (hit) memberships.push(folder.mediaId)
    }
    return {
      ok: true,
      mid,
      folders: folders.map((folder) => ({ folderId: folder.mediaId, title: folder.title })),
      memberships: memberships.sort((a, b) => a - b),
      action: 'favorite_membership',
      requestSent: true,
      retried: false,
    }
  }

  const relationWrites = createBiliWriteActions({
    request,
    readJson,
    loadCookie,
    redactSecrets,
    rateLimitOf,
    apiFailure,
  })

  async function write(call = {}) {
    const requestInput = isPlainObject(call) ? call : {}
    const action = requestInput.action
    if (BILI_RELATION_WRITE_ACTIONS.includes(action)) {
      return relationWrites.write(requestInput)
    }
    if (!BILI_ACCOUNT_WRITE_ACTIONS.includes(action)) {
      return {
        ok: false,
        code: 'ACTION_NOT_ALLOWED',
        action: typeof action === 'string' ? action : null,
        requestSent: false,
        retried: false,
        message: '账号 transport 不支持该写动作',
      }
    }
    const object = isPlainObject(requestInput.object) ? requestInput.object : {}
    let aid = null
    let folderId = null
    let title = ''
    if (action === 'fav-add' || action === 'fav-remove') {
      aid = Number(object.aid)
      if (!Number.isSafeInteger(aid) || aid <= 0) {
        return {
          ok: false,
          code: 'AID_REQUIRED',
          action,
          requestSent: false,
          retried: false,
          message: '收藏写入需要数字 aid',
        }
      }
      folderId = normalizeFolderId(object.folderId)
      if (folderId === null) {
        return {
          ok: false,
          code: 'INVALID_FOLDER_ID',
          action,
          requestSent: false,
          retried: false,
          message: '收藏写入需要数字 folderId',
        }
      }
    } else if (action === 'folder-rename' || action === 'folder-delete') {
      folderId = normalizeFolderId(object.folderId)
      if (folderId === null) {
        return {
          ok: false,
          code: 'INVALID_FOLDER_ID',
          action,
          requestSent: false,
          retried: false,
          message: '收藏夹操作需要数字 folderId',
        }
      }
    }
    if (action === 'folder-create' || action === 'folder-rename') {
      title = folderTitleInput(object.title)
      if (!title) {
        return {
          ok: false,
          code: 'FOLDER_TITLE_REQUIRED',
          action,
          requestSent: false,
          retried: false,
          message: '收藏夹名称不能为空',
        }
      }
    } else if (action === 'fav-add' || action === 'fav-remove') {
      aid = Number(object.aid)
    } else if (action === 'folder-delete') {
      // folderId was validated above
    }
    const cookie = loadCookie()
    if (!cookie.ok) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        action,
        ...(folderId !== null ? { folderId } : {}),
        requestSent: false,
        retried: false,
        message: cookie.message,
      }
    }
    if (!cookie.csrf) {
      return {
        ok: false,
        code: 'CSRF_MISSING',
        action,
        ...(folderId !== null ? { folderId } : {}),
        requestSent: false,
        retried: false,
        message: 'cookie 缺少 bili_jct，已拒绝账号写入',
      }
    }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw]

    if (action === 'folder-create' || action === 'folder-rename') {
      let existingFolder = null
      if (action === 'folder-rename') {
        // Never reset a private folder to public or wipe its intro: read the
        // current metadata and send it back unchanged for fields not edited.
        const info = await readJson(
          BILI_ACCOUNT_ENDPOINTS.folderInfo,
          cookie,
          { media_id: folderId },
          secrets,
        )
        if (!info.ok) {
          return {
            ...info,
            ok: false,
            code: info.code || 'FOLDER_INFO_FAILED',
            action,
            folderId,
            requestSent: false,
            message: info.message || '读取收藏夹信息失败，未发起改名',
          }
        }
        const meta = isPlainObject(info.data?.data) ? info.data.data : null
        if (!meta || normalizeFolderId(meta.id) !== folderId) {
          return {
            ok: false,
            code: 'FAV_FOLDER_NOT_FOUND',
            action,
            folderId,
            requestSent: false,
            retried: false,
            message: '无法确认要改名的收藏夹存在且归属当前账号，未发起请求',
          }
        }
        if (cookie.mid && Number.isSafeInteger(Number(meta.mid)) && Number(meta.mid) !== cookie.mid) {
          return {
            ok: false,
            code: 'FAV_FOLDER_NOT_OWNED',
            action,
            folderId,
            requestSent: false,
            retried: false,
            message: '收藏夹不属于当前登录账号，未发起请求',
          }
        }
        existingFolder = meta
      }
      const form = { title, csrf: cookie.csrf }
      if (action === 'folder-rename') form.media_id = String(folderId)
      if (action === 'folder-create') {
        form.privacy = Number(object.privacy) === 1 || object.privacy === true ? '1' : '0'
      } else {
        const originalPrivate = (Number(existingFolder?.attr) & 1) === 1
        form.privacy = object.privacy !== undefined && object.privacy !== null
          ? (Number(object.privacy) === 1 || object.privacy === true ? '1' : '0')
          : (originalPrivate ? '1' : '0')
        form.intro = typeof object.intro === 'string'
          ? object.intro
          : (typeof existingFolder?.intro === 'string' ? existingFolder.intro : '')
        const cover = typeof object.cover === 'string' ? object.cover : existingFolder?.cover
        if (typeof cover === 'string' && /^https?:\/\//i.test(cover.trim())) {
          form.cover = cover.trim().slice(0, 500)
        }
      }
      if (action === 'folder-create' && typeof object.intro === 'string') form.intro = object.intro.slice(0, 500)
      if (action === 'folder-create' && typeof object.cover === 'string' && /^https?:\/\//i.test(object.cover.trim())) {
        form.cover = object.cover.trim().slice(0, 500)
      }
      const result = await request({
        url: action === 'folder-create'
          ? BILI_ACCOUNT_ENDPOINTS.folderAdd
          : BILI_ACCOUNT_ENDPOINTS.folderEdit,
        method: 'POST',
        cookie,
        form,
      })
      if (!result.ok) {
        return { ...result, action, ...(folderId !== null ? { folderId } : {}) }
      }
      const body = result.data
      if (!isPlainObject(body)) {
        return {
          ok: false,
          code: 'BILI_PARSE_ERROR',
          action,
          ...(folderId !== null ? { folderId } : {}),
          requestSent: true,
          retried: false,
        }
      }
      const rate = rateLimitOf(body)
      if (rate !== null) {
        return { ...rateLimitResult(rate, body.code), action, ...(folderId !== null ? { folderId } : {}) }
      }
      if (Number(body.code) !== 0) {
        return { ...apiFailure(body, secrets), action, ...(folderId !== null ? { folderId } : {}) }
      }
      if (action === 'folder-create') {
        const created = isPlainObject(body.data) ? body.data : {}
        const createdId = normalizeFolderId(created.id ?? created.media_id ?? created.fid)
        if (createdId === null) {
          return {
            ok: false,
            code: 'BILI_FOLDER_ID_MISSING',
            action,
            requestSent: true,
            outcomeUnknown: true,
            retried: false,
            message: 'B站返回成功但缺少新收藏夹 id；请先同步确认，勿盲目重试',
          }
        }
        return {
          ok: true,
          code: 'OK',
          action,
          folderId: createdId,
          title: cleanText(created.title ?? title, 120) || title,
          status: result.status,
          requestSent: true,
          retried: false,
          data: { folderId: createdId, title },
        }
      }
      return {
        ok: true,
        code: 'OK',
        action,
        folderId,
        title,
        status: result.status,
        requestSent: true,
        retried: false,
        data: { folderId, title },
      }
    }

    if (action === 'folder-delete') {
      const result = await request({
        url: BILI_ACCOUNT_ENDPOINTS.folderDelete,
        method: 'POST',
        cookie,
        form: { media_ids: String(folderId), csrf: cookie.csrf },
      })
      if (!result.ok) return { ...result, action, folderId }
      const body = result.data
      if (!isPlainObject(body)) {
        return { ok: false, code: 'BILI_PARSE_ERROR', action, folderId, requestSent: true, retried: false }
      }
      const rate = rateLimitOf(body)
      if (rate !== null) return { ...rateLimitResult(rate, body.code), action, folderId }
      if (Number(body.code) !== 0) return { ...apiFailure(body, secrets), action, folderId }
      return {
        ok: true,
        code: 'OK',
        action,
        folderId,
        status: result.status,
        requestSent: true,
        retried: false,
        data: { folderId },
      }
    }

    const form = { rid: String(aid), type: '2', csrf: cookie.csrf }
    if (action === 'fav-add') form.add_media_ids = String(folderId)
    else form.del_media_ids = String(folderId)

    const result = await request({
      url: BILI_ACCOUNT_ENDPOINTS.resourceDeal,
      method: 'POST',
      cookie,
      form,
    })
    if (!result.ok) return { ...result, action, folderId }
    const body = result.data
    if (!isPlainObject(body)) {
      return {
        ok: false,
        code: 'BILI_PARSE_ERROR',
        action,
        folderId,
        requestSent: true,
        retried: false,
      }
    }
    const rate = rateLimitOf(body)
    if (rate !== null) return { ...rateLimitResult(rate, body.code), action, folderId }
    if (Number(body.code) !== 0) {
      return {
        ...apiFailure(body, [cookie.sessdata, cookie.csrf, cookie.raw]),
        action,
        folderId,
      }
    }
    return {
      ok: true,
      code: 'OK',
      action,
      folderId,
      aid,
      status: result.status,
      requestSent: true,
      retried: false,
      data: { aid, folderId },
    }
  }

  function logout() {
    return {
      ok: false,
      code: 'UNSUPPORTED',
      action: 'logout',
      requestSent: false,
      retried: false,
      message: '本构建不读写或删除 cookie；退出登录请清除你自己的 cookie 提供方。',
    }
  }

  /** Combine the poll's Set-Cookie lines with the redirect URL's raw query.
   *  The URL values are already URL-encoded, which is the form a Cookie header
   *  expects, so they are copied verbatim rather than decoded. */
  function cookieFromLogin(result, body) {
    const pairs = []
    const push = (name, value) => {
      if (!name || value === undefined || value === null || value === '') return
      if (pairs.some(([key]) => key === name)) return
      pairs.push([name, String(value)])
    }
    for (const line of Array.isArray(result.setCookies) ? result.setCookies : []) {
      const first = String(line).split(';')[0]
      const index = first.indexOf('=')
      if (index > 0) push(first.slice(0, index).trim(), first.slice(index + 1).trim())
    }
    const url = String(body?.data?.url ?? '')
    const query = url.indexOf('?') >= 0 ? url.slice(url.indexOf('?') + 1) : ''
    for (const part of query.split('&')) {
      const index = part.indexOf('=')
      if (index <= 0) continue
      const name = part.slice(0, index)
      if (!['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3'].includes(name)) continue
      push(name, part.slice(index + 1))
    }
    return pairs.map(([name, value]) => name + '=' + value).join('; ')
  }

  /** Start one scan login: the passport service returns the content to encode
   *  and the key to poll. This requests nothing about the account itself. */
  async function loginQr() {
    const result = await request({ url: BILI_PASSPORT + '/x/passport-login/web/qrcode/generate' })
    if (!result.ok) return result
    const body = result.data
    const data = body && body.data
    if (Number(body?.code) !== 0 || !data || !data.url || !data.qrcode_key) {
      return {
        ok: false,
        code: 'LOGIN_QR_FAILED',
        apiCode: Number.isFinite(Number(body?.code)) ? Number(body.code) : null,
        message: 'B站没有返回可用的二维码',
        requestSent: true,
        retried: false,
      }
    }
    return {
      ok: true,
      url: String(data.url),
      qrcodeKey: String(data.qrcode_key),
      requestSent: true,
      retried: false,
    }
  }

  /** One poll step. Waiting / scanned / expired are normal states, not errors;
   *  only a finished login carries the cookie. */
  async function loginQrPoll(input) {
    const key = typeof input?.qrcodeKey === 'string' ? input.qrcodeKey.trim() : ''
    if (!key) {
      return { ok: false, code: 'QR_KEY_REQUIRED', message: '缺少二维码 key', requestSent: false, retried: false }
    }
    const result = await request({
      url: endpoint(BILI_PASSPORT + '/x/passport-login/web/qrcode/poll', { qrcode_key: key }),
    })
    if (!result.ok) return result
    const body = result.data
    const data = body && body.data
    const pollCode = Number(data?.code)
    if (Number(body?.code) === 0 && pollCode === 0) {
      const cookie = cookieFromLogin(result, body)
      if (!/SESSDATA=/i.test(cookie)) {
        return {
          ok: false,
          code: 'LOGIN_COOKIE_MISSING',
          message: '登录成功但没有拿到 Cookie',
          requestSent: true,
          retried: false,
        }
      }
      return { ok: true, state: 'done', cookie, requestSent: true, retried: false }
    }
    if (pollCode === 86101) return { ok: true, state: 'waiting', requestSent: true, retried: false }
    if (pollCode === 86090) return { ok: true, state: 'scanned', requestSent: true, retried: false }
    if (pollCode === 86038) return { ok: true, state: 'expired', requestSent: true, retried: false }
    return {
      ok: false,
      code: 'LOGIN_QR_FAILED',
      apiCode: Number.isFinite(Number(body?.code)) ? Number(body.code) : null,
      message: '扫码登录失败',
      requestSent: true,
      retried: false,
    }
  }

  return {
    kind: 'bilibili',
    endpoints: BILI_ACCOUNT_ENDPOINTS,
    limits: { maxFolders: folderCap, maxItemsPerFolder: itemCap, pageSize },
    authStatus,
    favRead,
    favoriteDuplicates,
    membershipsForVideo,
    relationStatus: relationWrites.relationStatus,
    listRelationGroups: relationWrites.listRelationGroups,
    getUserRelationGroups: relationWrites.getUserRelationGroups,
    getRelationTagMembers: relationWrites.getRelationTagMembers,
    listWatchLater: relationWrites.listWatchLater,
    lookupWatchLater: relationWrites.lookupWatchLater,
    resolveVideo: relationWrites.resolveVideo,
    favAdd: (object) => write({ action: 'fav-add', object }),
    favRemove: (object) => write({ action: 'fav-remove', object }),
    write,
    call: write,
    logout,
    loginQr,
    loginQrPoll,
  }
}
