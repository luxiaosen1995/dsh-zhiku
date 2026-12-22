/**
 * dsh-zhiku Bilibili read-only client.
 *
 * Pure ESM, node: built-ins only. Every network call returns a structured
 * result `{ ok: true, ... } | { ok: false, code, message, ... }`; this module
 * never throws for a remote failure. Read policy:
 *
 *   - 412 / 429  -> `BILI_RATE_LIMITED`, never retried;
 *   - 403 / 412  -> `BILI_BLOCKED` / `BILI_RATE_LIMITED`, never retried;
 *   - 5xx / network / timeout -> at most one retry;
 *   - writes do not exist in this module and are never retried here.
 *
 * Requests are anonymous: only User-Agent, Referer, Accept and Accept-Language
 * are sent. No cookie, token or credential is ever read, stored or logged.
 *
 * The payload parsers (`parseDanmakuXml`, `parseReplyPayload`, `parseBiliInput`,
 * ...) are pure and exported for tests.
 */

import { createHash } from 'node:crypto'

export const BILI_API = 'https://api.bilibili.com'
export const BILI_DANMAKU_HOST = 'https://comment.bilibili.com'
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
export const DEFAULT_REFERER = 'https://www.bilibili.com/'
export const DEFAULT_TIMEOUT_MS = 10_000
export const MAX_READ_RETRIES = 1
export const MAX_DANMAKU = 200
export const MAX_COMMENTS = 40
export const HOT_COMMENTS_LIMIT = 100
export const HOT_COMMENTS_PAGE_SIZE = 20
export const HOT_COMMENTS_MAX_REQUESTS = 160
export const HOT_REPLY_MAX_PAGES = 10
export const MAX_SUBTITLE_ROWS = 3000

const BVID_FULL_RE = /^BV[0-9A-Za-z]{10}$/
const BVID_ANY_RE = /BV[0-9A-Za-z]{10}/
const AV_RE = /\bav(\d+)\b/i
const SHORT_LINK_RE = /^https?:\/\/(?:[a-z0-9-]+\.)?(?:b23\.tv|bili2233\.cn)\//i
const HTTP_URL_RE = /^https?:\/\//i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g
const URL_TEXT_RE = /https?:\/\/\S+/gi
const MENTION_RE = /@[\w\u4e00-\u9fa5·-]{1,24}/g
const SENDER_ID_RE = /\b(?:uid|mid|user[_-]?id|用户id)\s*[:=：]?\s*\d+\b/gi
const TAG_RE = /<[^>]*>/g

export const BILI_ENDPOINTS = Object.freeze({
  view: `${BILI_API}/x/web-interface/view`,
  nav: `${BILI_API}/x/web-interface/nav`,
  player: `${BILI_API}/x/player/v2`,
  playerWbi: `${BILI_API}/x/player/wbi/v2`,
  search: `${BILI_API}/x/web-interface/search/type`,
  reply: `${BILI_API}/x/v2/reply`,
  replyReply: `${BILI_API}/x/v2/reply/reply`,
  danmaku: BILI_DANMAKU_HOST,
})

// Mirrors the public wbi mixin table used by the web player.
const MIXIN_KEY_ENC_TAB = Object.freeze([
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
])

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)

const asPositiveInt = (value) => {
  const number = typeof value === 'string' ? Number(value) : value
  return Number.isInteger(number) && number > 0 ? number : null
}

/** Structured failure; callers return it, never throw. */
export function biliFail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

export function normalizeWhitespace(text) {
  return String(text ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    .trim()
}

export function decodeXmlEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

export function stripHtmlTags(text) {
  return String(text ?? '').replace(TAG_RE, ' ')
}

/** Remove sender identifiers that a source row may embed in its text. */
export function stripSenderIds(text) {
  return normalizeWhitespace(String(text ?? '').replace(SENDER_ID_RE, ' '))
}

/** Replace every occurrence of an author name with the neutral label 用户. */
export function redactUsername(text, name) {
  const author = typeof name === 'string' ? name.trim() : ''
  if (!author || author.length < 2) return String(text ?? '')
  return String(text ?? '').split(author).join('用户')
}

/** Replace @mentions with a neutral label so the sender cannot be recovered. */
export function redactMentions(text) {
  return String(text ?? '').replace(MENTION_RE, '@用户')
}

/** Keep evidence text short and remove links; safe for note evidence arrays. */
export function sanitizeEvidenceText(text, { maxLength = 220 } = {}) {
  let value = String(text ?? '')
    .replace(URL_TEXT_RE, '（链接已省略）')
    .replace(CONTROL_CHARS_RE, ' ')
  value = normalizeWhitespace(redactMentions(value))
  if (value.length > maxLength) value = `${value.slice(0, maxLength)}…`
  return value
}

function isoOf(now) {
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function endpointOf(url) {
  try {
    const parsed = new URL(String(url))
    return parsed.pathname
  } catch {
    return 'unknown'
  }
}

function toHttpUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return null
  const normalized = url.startsWith('//') ? `https:${url}` : url
  return HTTP_URL_RE.test(normalized) ? normalized : null
}

// ---------------------------------------------------------------------------
// Input normalisation
// ---------------------------------------------------------------------------

/** Parse the `p=` / `page=` part selector from a URL or raw string. */
export function parsePart(input) {
  const text = String(input ?? '')
  const match = text.match(/[?&](?:p|page)=(\d{1,4})/i)
  if (!match) return 1
  const part = Number(match[1])
  return Number.isInteger(part) && part >= 1 && part <= 1000 ? part : 1
}

/**
 * Classify one user input. Pure.
 *
 * @param {unknown} input
 * @returns {{kind: 'empty'|'bvid'|'av'|'short'|'url'|'keyword', bvid?: string, aid?: number, part?: number, url?: string, keyword?: string, raw: string}}
 */
export function parseBiliInput(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return { kind: 'empty', raw: '' }
  if (BVID_FULL_RE.test(raw)) {
    return { kind: 'bvid', bvid: raw, part: parsePart(raw), raw }
  }
  if (SHORT_LINK_RE.test(raw)) {
    return { kind: 'short', url: raw, part: parsePart(raw), raw }
  }
  const bvidMatch = raw.match(BVID_ANY_RE)
  if (bvidMatch) {
    return {
      kind: 'url',
      bvid: bvidMatch[0],
      part: parsePart(raw),
      url: HTTP_URL_RE.test(raw) ? raw : undefined,
      raw,
    }
  }
  const avMatch = raw.match(AV_RE)
  if (avMatch) {
    return { kind: 'av', aid: Number(avMatch[1]), part: parsePart(raw), raw }
  }
  if (HTTP_URL_RE.test(raw)) {
    return { kind: 'url', url: raw, part: parsePart(raw), raw }
  }
  return { kind: 'keyword', keyword: raw, raw }
}

/** Canonical watch URL for a bvid; `?p=` only when part > 1. */
export function canonicalVideoUrl(bvid, { part = 1 } = {}) {
  const base = `https://www.bilibili.com/video/${bvid}`
  return part > 1 ? `${base}?p=${part}` : base
}

/** Parse a "mm:ss" or "hh:mm:ss" duration label into seconds. */
export function parseDurationLabel(label) {
  if (typeof label !== 'string') return null
  const parts = label.trim().split(':').map((entry) => Number(entry))
  if (parts.length < 2 || parts.length > 3 || parts.some((entry) => !Number.isFinite(entry))) {
    return null
  }
  return parts.reduce((total, entry) => total * 60 + entry, 0)
}

// ---------------------------------------------------------------------------
// Payload parsers (pure)
// ---------------------------------------------------------------------------

/**
 * Parse a danmaku XML document. Sender ids and row ids live only in the `p`
 * attribute; they are dropped here and never stored. Repeated danmaku are
 * deduplicated with a `count`, then capped.
 *
 * @param {string} xml
 * @param {{limit?: number}} [options]
 */
export function parseDanmakuXml(xml, { limit = MAX_DANMAKU } = {}) {
  const rows = []
  const seen = new Map()
  let rawCount = 0
  const re = /<d\b[^>]*\bp="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g
  let match
  while ((match = re.exec(String(xml ?? ''))) !== null) {
    rawCount += 1
    const fields = match[1].split(',')
    const time = Number(fields[0])
    if (!Number.isFinite(time) || time < 0) continue
    const text = normalizeWhitespace(decodeXmlEntities(stripHtmlTags(match[2])))
    if (!text) continue
    const existing = seen.get(text)
    if (existing) {
      existing.count += 1
      continue
    }
    const row = {
      time: Math.round(time * 100) / 100,
      text,
      count: 1,
      mode: Number(fields[1]) || 1,
    }
    seen.set(text, row)
    rows.push(row)
  }
  const capped = Math.max(1, Number(limit) || MAX_DANMAKU)
  return {
    rows: rows.slice(0, capped),
    rawCount,
    uniqueCount: rows.length,
    truncated: rows.length > capped,
  }
}

/**
 * Parse the reply API `data` object. Author names are replaced by 用户 and
 * @mentions plus links are neutralised before anything is stored.
 *
 * @param {unknown} data
 * @param {{limit?: number}} [options]
 */
export function parseReplyPayload(data, { limit = MAX_COMMENTS } = {}) {
  const replies = isPlainObject(data) && Array.isArray(data.replies) ? data.replies : []
  const capped = Math.max(1, Number(limit) || MAX_COMMENTS)
  const comments = []
  const seen = new Set()
  for (const reply of replies) {
    if (!isPlainObject(reply)) continue
    const message = isPlainObject(reply.content) ? reply.content.message : ''
    const author = isPlainObject(reply.member) ? reply.member.uname : ''
    let text = normalizeWhitespace(String(message ?? ''))
    if (!text) continue
    text = redactUsername(text, author)
    text = sanitizeEvidenceText(stripSenderIds(text))
    if (!text) continue
    const key = text.replace(/\s+/g, '')
    if (seen.has(key)) continue
    seen.add(key)
    comments.push({
      text,
      like: Number.isFinite(Number(reply.like)) ? Number(reply.like) : 0,
      floor: Number.isFinite(Number(reply.floor)) ? Number(reply.floor) : 0,
    })
    if (comments.length >= capped) break
  }
  return { comments, rawCount: replies.length, truncated: replies.length > comments.length }
}

/** Normalise one search result row from `search/type`. */
export function parseSearchPayload(data, { limit = 10 } = {}) {
  const rows = isPlainObject(data) && Array.isArray(data.result) ? data.result : []
  const videos = []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const bvid = typeof row.bvid === 'string' && BVID_FULL_RE.test(row.bvid) ? row.bvid : null
    if (!bvid) continue
    const title = normalizeWhitespace(
      decodeXmlEntities(String(row.title ?? '').replace(TAG_RE, '')),
    )
    if (!title) continue
    videos.push({
      bvid,
      title,
      owner: normalizeWhitespace(String(row.author ?? '')),
      durationSec: parseDurationLabel(String(row.duration ?? '')),
      url: canonicalVideoUrl(bvid),
      cover: toHttpUrl(String(row.pic ?? '')),
      play: Number.isFinite(Number(row.play)) ? Number(row.play) : null,
      publishedAt: Number.isFinite(Number(row.pubdate))
        ? new Date(Number(row.pubdate) * 1000).toISOString()
        : null,
    })
    if (videos.length >= Math.max(1, Number(limit) || 10)) break
  }
  return { videos, rawCount: rows.length }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/**
 * Create a Bilibili client. Requests are anonymous unless the host injects a
 * credential callback/string; an injected Cookie is attached only to
 * api.bilibili.com (never to CDN/subtitle hosts or third-party URLs). All
 * dependencies are injectable so the pipeline is testable offline.
 */
export function createBiliClient(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    userAgent = DEFAULT_USER_AGENT,
    referer = DEFAULT_REFERER,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = MAX_READ_RETRIES,
    retryDelayMs = 250,
    sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now = () => new Date(),
    wbiTtlMs = 10 * 60 * 1000,
    cookie = '',
    getCookie,
  } = options

  const headers = Object.freeze({
    'User-Agent': userAgent,
    Referer: referer,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  })

  let wbiCache = null

  async function authHeadersFor(url) {
    let raw = ''
    try {
      if (typeof getCookie === 'function') {
        const resolved = await getCookie()
        raw =
          typeof resolved === 'string'
            ? resolved
            : resolved && typeof resolved === 'object'
              ? typeof resolved.value === 'string'
                ? resolved.value
                : typeof resolved.cookie === 'string'
                  ? resolved.cookie
                  : ''
              : ''
      } else if (typeof cookie === 'string') {
        raw = cookie
      }
    } catch {
      raw = ''
    }
    raw = raw.trim()
    if (!raw) return {}
    try {
      const host = new URL(String(url)).hostname.toLowerCase()
      // Credentials are for Bilibili's API only. Subtitle CDN URLs are signed
      // public links and must not receive the account cookie.
      if (host !== 'api.bilibili.com') return {}
    } catch {
      return {}
    }
    return { Cookie: raw }
  }

  async function requestRaw(url, { retries = maxRetries, headers: extraHeaders } = {}) {
    if (typeof fetchImpl !== 'function') {
      return biliFail('DEPENDENCY_MISSING', 'no fetch implementation is available', {
        dependency: 'fetch',
        endpoint: endpointOf(url),
      })
    }
    const attemptsAllowed = Math.max(0, Number.isInteger(retries) ? retries : maxRetries)
    let last = { code: 'BILI_UNAVAILABLE', message: 'request failed' }
    for (let attempt = 0; attempt <= attemptsAllowed; attempt += 1) {
      try {
        const authHeaders = await authHeadersFor(url)
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { ...headers, ...authHeaders, ...(extraHeaders ?? {}) },
          redirect: 'follow',
          signal:
            typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(timeoutMs)
              : undefined,
        })
        const status = Number(response.status) || 0
        const text = await response.text()
        const endpoint = endpointOf(url)
        if (status === 412 || status === 429) {
          return biliFail('BILI_RATE_LIMITED', 'Bilibili rate-limited this request', {
            status,
            endpoint,
            rateLimited: true,
            retryable: false,
            attempts: attempt + 1,
          })
        }
        if (status === 403) {
          return biliFail('BILI_BLOCKED', 'Bilibili refused this request', {
            status,
            endpoint,
            retryable: false,
            attempts: attempt + 1,
          })
        }
        if (status >= 500) {
          last = {
            code: 'BILI_UNAVAILABLE',
            message: `HTTP ${status}`,
            status,
            endpoint,
          }
          if (attempt < attemptsAllowed) {
            await sleep(retryDelayMs)
            continue
          }
          return biliFail('BILI_UNAVAILABLE', last.message, {
            status,
            endpoint,
            retryable: false,
            attempts: attempt + 1,
          })
        }
        if (!response.ok) {
          return biliFail('BILI_UNAVAILABLE', `HTTP ${status}`, {
            status,
            endpoint,
            retryable: false,
            attempts: attempt + 1,
          })
        }
        return {
          ok: true,
          status,
          text,
          url: typeof response.url === 'string' && response.url ? response.url : String(url),
          endpoint,
          attempts: attempt + 1,
        }
      } catch (cause) {
        const timeout = cause && (cause.name === 'TimeoutError' || cause.name === 'AbortError')
        last = {
          code: 'BILI_UNAVAILABLE',
          message: timeout ? 'request timed out' : String(cause?.message ?? cause),
          endpoint: endpointOf(url),
        }
        if (attempt < attemptsAllowed) {
          await sleep(retryDelayMs)
          continue
        }
      }
    }
    return biliFail(last.code, last.message, {
      endpoint: last.endpoint,
      retryable: false,
      attempts: attemptsAllowed + 1,
    })
  }

  async function getJson(url, { query, ...rest } = {}) {
    let target
    try {
      target = new URL(url)
    } catch {
      return biliFail('BILI_INVALID_INPUT', 'request URL is invalid', { endpoint: 'unknown' })
    }
    if (isPlainObject(query)) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') continue
        target.searchParams.set(key, String(value))
      }
    }
    const raw = await requestRaw(target.toString(), rest)
    if (!raw.ok) return raw
    try {
      return {
        ok: true,
        status: raw.status,
        data: JSON.parse(raw.text),
        attempts: raw.attempts,
        endpoint: raw.endpoint,
        url: raw.url,
      }
    } catch {
      return biliFail('BILI_PARSE_ERROR', 'response body was not JSON', {
        status: raw.status,
        endpoint: raw.endpoint,
        attempts: raw.attempts,
      })
    }
  }

  async function getText(url, options) {
    return requestRaw(url, options)
  }

  async function getWbiKeys() {
    const stamp = Date.parse(isoOf(now))
    if (wbiCache && Number.isFinite(stamp) && stamp - wbiCache.fetchedAt < wbiTtlMs) {
      return wbiCache
    }
    const result = await getJson(BILI_ENDPOINTS.nav, { retries: 0 })
    if (!result.ok) return null
    const wbi = isPlainObject(result.data) && isPlainObject(result.data.data)
      ? result.data.data.wbi_img
      : null
    if (!isPlainObject(wbi)) return null
    const keyOf = (value) => {
      if (typeof value !== 'string' || !value) return ''
      return value.split('/').pop().split('.')[0]
    }
    const imgKey = keyOf(wbi.img_url)
    const subKey = keyOf(wbi.sub_url)
    if (!imgKey || !subKey) return null
    const original = `${imgKey}${subKey}`
    const mixinKey = MIXIN_KEY_ENC_TAB.map((index) => original[index] ?? '')
      .join('')
      .slice(0, 32)
    if (mixinKey.length !== 32) return null
    wbiCache = {
      mixinKey,
      fetchedAt: Number.isFinite(stamp) ? stamp : Date.now(),
    }
    return wbiCache
  }

  /** Build a signed query string; returns null when keys are unavailable. */
  async function signedQuery(params) {
    const keys = await getWbiKeys()
    if (!keys) return null
    const entries = Object.entries({ ...params, wts: Math.floor(Date.parse(isoOf(now)) / 1000) })
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .sort(([left], [right]) => left.localeCompare(right))
    const query = entries
      .map(([key, value]) => {
        const filtered = String(value).replace(/[!'()*]/g, '')
        return `${encodeURIComponent(key)}=${encodeURIComponent(filtered)}`
      })
      .join('&')
    const sign = createHash('md5').update(`${query}${keys.mixinKey}`).digest('hex')
    return `${query}&w_rid=${sign}`
  }

  async function getSignedJson(url, params, options = {}) {
    const query = await signedQuery(params)
    if (!query) {
      return biliFail('WBI_UNAVAILABLE', 'wbi signing keys are unavailable', {
        endpoint: endpointOf(url),
      })
    }
    let target
    try {
      target = new URL(url)
    } catch {
      return biliFail('BILI_INVALID_INPUT', 'request URL is invalid', { endpoint: 'unknown' })
    }
    target.search = query
    return getJson(target.toString(), options)
  }

  return {
    headers,
    getJson,
    getText,
    getSignedJson,
    signedQuery,
    getWbiKeys,
    endpointOf,
    now,
  }
}

function splitArgs(clientOrInput = {}, maybeInput = {}) {
  if (clientOrInput && typeof clientOrInput.getJson === 'function') {
    return { client: clientOrInput, input: maybeInput }
  }
  const looksLikeOptions =
    isPlainObject(maybeInput) &&
    (typeof maybeInput.fetchImpl === 'function' ||
      (maybeInput.client && typeof maybeInput.client.getJson === 'function') ||
      isPlainObject(maybeInput.ctx))
  const options = looksLikeOptions ? maybeInput : {}
  const client =
    options.client ??
    createBiliClient({
      fetchImpl: options.fetchImpl ?? options.ctx?.fetch,
      now: options.now,
    })
  return { client, input: clientOrInput }
}

function apiErrorFromBody(body, { endpoint, status, attempts } = {}) {
  const code = Number(body?.code)
  const apiMessage =
    typeof body?.message === 'string' && body.message
      ? body.message
      : typeof body?.msg === 'string'
        ? body.msg
        : 'Bilibili API error'
  const map = {
    '-404': 'BILI_NOT_FOUND',
    '-403': 'BILI_BLOCKED',
    '-412': 'BILI_RATE_LIMITED',
    '-509': 'BILI_RATE_LIMITED',
    '-352': 'BILI_BLOCKED',
    62002: 'BILI_UNAVAILABLE',
    62004: 'BILI_NOT_FOUND',
  }
  return biliFail(map[code] ?? 'BILI_API_ERROR', apiMessage, {
    apiCode: Number.isFinite(code) ? code : null,
    endpoint,
    status,
    attempts,
    retryable: false,
    rateLimited: map[code] === 'BILI_RATE_LIMITED',
  })
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * Fetch `x/web-interface/view` and normalise the fields the note needs.
 * Accepts `{bvid}`, `{aid}` and an optional `part` selector.
 */
export async function fetchVideoMeta(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const bvid = typeof input?.bvid === 'string' && BVID_FULL_RE.test(input.bvid) ? input.bvid : null
  const aid = asPositiveInt(input?.aid)
  const part = Number.isInteger(input?.part) && input.part > 0 ? input.part : 1
  if (!bvid && !aid) {
    return biliFail('BILI_INVALID_INPUT', 'fetch_video_meta needs a bvid or aid')
  }
  const query = bvid ? { bvid } : { aid }
  const result = await client.getJson(BILI_ENDPOINTS.view, { query })
  if (!result.ok) return result
  const body = result.data
  if (!isPlainObject(body) || body.code !== 0) {
    return apiErrorFromBody(body, {
      endpoint: result.endpoint,
      status: result.status,
      attempts: result.attempts,
    })
  }
  const data = isPlainObject(body.data) ? body.data : null
  if (!data || typeof data.bvid !== 'string' || !BVID_FULL_RE.test(data.bvid)) {
    return biliFail('BILI_PARSE_ERROR', 'view payload has no usable bvid', {
      endpoint: result.endpoint,
      status: result.status,
    })
  }
  const pages = Array.isArray(data.pages)
    ? data.pages
        .filter((page) => isPlainObject(page) && isFiniteNumber(Number(page.cid)))
        .map((page) => ({
          cid: Number(page.cid),
          page: Number(page.page) || 1,
          part: normalizeWhitespace(String(page.part ?? '')),
          durationSec: Number(page.duration) || 0,
        }))
    : []
  const selectedPage =
    pages.find((page) => page.page === part) ?? pages[0] ?? null
  const cid = selectedPage?.cid ?? Number(data.cid)
  const durationSec = selectedPage?.durationSec ?? (Number(data.duration) || 0)
  const video = {
    bvid: data.bvid,
    aid: Number(data.aid) || 0,
    cid: Number.isFinite(cid) ? cid : 0,
    title: normalizeWhitespace(String(data.title ?? '')),
    owner: normalizeWhitespace(String(data.owner?.name ?? data.owner?.mid ?? '')),
    durationSec: Number.isFinite(durationSec) && durationSec >= 0 ? durationSec : 0,
    url: canonicalVideoUrl(data.bvid, { part: selectedPage?.page ?? part }),
    part: selectedPage?.page ?? part,
    partTitle: selectedPage?.part ?? '',
    pageCount: pages.length || (Number(data.videos) || 1),
    description: normalizeWhitespace(String(data.desc ?? '')),
    cover: toHttpUrl(String(data.pic ?? '')),
    fetchedAt: isoOf(client.now),
  }
  return {
    ok: true,
    video,
    endpoint: result.endpoint,
    status: result.status,
    attempts: result.attempts,
  }
}

function pickSubtitleTrack(tracks) {
  const list = Array.isArray(tracks) ? tracks.filter(isPlainObject) : []
  if (list.length === 0) return null
  return (
    list.find((track) => String(track.lan ?? '').toLowerCase().startsWith('zh')) ??
    list.find((track) => String(track.lan ?? '').toLowerCase().startsWith('ai-zh')) ??
    list[0]
  )
}

/**
 * Classify how a subtitle track was produced. Only an explicit human signal
 * counts as human; an AI host/language or an unknown track must never be
 * promoted to the original source tier by the caller.
 */
export function subtitleProvenance(track) {
  const lan = String(track?.lan ?? '').toLowerCase()
  const doc = String(track?.lan_doc ?? '')
  const url = String(track?.subtitle_url ?? '')
  if (/自动翻译|auto.?translat/i.test(doc)) return 'auto_translate'
  if (/^ai[-_]/.test(lan) || /aisubtitle/i.test(url) || /(^|\b)ai(\b|$)|自动|机器/i.test(doc)) {
    return 'ai'
  }
  if (/人工|字幕组|听译|校对|cc字幕/i.test(doc)) return 'human'
  return 'unknown'
}

function normaliseSubtitleBody(body, { sourceUrl }) {
  const rows = Array.isArray(body?.body) ? body.body : []
  const subtitles = []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const start = Number(row.from)
    const end = Number(row.to)
    const text = normalizeWhitespace(String(row.content ?? ''))
    if (!Number.isFinite(start) || !Number.isFinite(end) || !text) continue
    if (start < 0 || end < start) continue
    subtitles.push({ start, end, text })
    if (subtitles.length >= MAX_SUBTITLE_ROWS) break
  }
  subtitles.sort((left, right) => left.start - right.start)
  return {
    ok: true,
    subtitles,
    count: subtitles.length,
    language: body?.lan ?? body?.lan_doc ?? null,
    sourceUrl,
  }
}

function subtitleListOf(payload) {
  const subtitle = payload?.data?.subtitle
  return Array.isArray(subtitle?.subtitles) ? subtitle.subtitles : []
}

/**
 * Best-effort subtitle fetch: signed `player/wbi/v2` first, then the legacy
 * `player/v2`. A track without a readable body becomes `NO_SUBTITLE`; no
 * timestamp is ever guessed.
 */
export async function fetchSubtitles(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const bvid = typeof input?.bvid === 'string' && BVID_FULL_RE.test(input.bvid) ? input.bvid : null
  const cid = asPositiveInt(input?.cid)
  if (!bvid || !cid) {
    return biliFail('BILI_INVALID_INPUT', 'fetch_subtitles needs a bvid and cid')
  }

  const attempts = []
  let track = null
  let endpoint = null
  let status = null

  const signed = await client.getSignedJson(BILI_ENDPOINTS.playerWbi, { bvid, cid })
  attempts.push({
    endpoint: 'player/wbi/v2',
    ok: signed.ok,
    code: signed.ok ? null : signed.code,
    status: signed.status ?? null,
  })
  if (signed.ok) {
    const body = signed.data
    if (isPlainObject(body) && body.code === 0) {
      track = pickSubtitleTrack(subtitleListOf(body))
      endpoint = signed.endpoint
      status = signed.status
    } else {
      const mapped = apiErrorFromBody(body, {
        endpoint: signed.endpoint,
        status: signed.status,
        attempts: signed.attempts,
      })
      if (mapped.code === 'BILI_RATE_LIMITED') return { ...mapped, attempts_detail: attempts }
    }
  } else if (signed.code === 'BILI_RATE_LIMITED') {
    return { ...signed, attempts_detail: attempts }
  }

  if (!track) {
    const legacy = await client.getJson(BILI_ENDPOINTS.player, { query: { bvid, cid } })
    attempts.push({
      endpoint: 'player/v2',
      ok: legacy.ok,
      code: legacy.ok ? null : legacy.code,
      status: legacy.status ?? null,
    })
    if (!legacy.ok) {
      return { ...legacy, attempts_detail: attempts }
    }
    const body = legacy.data
    if (!isPlainObject(body) || body.code !== 0) {
      const mapped = apiErrorFromBody(body, {
        endpoint: legacy.endpoint,
        status: legacy.status,
        attempts: legacy.attempts,
      })
      return { ...mapped, attempts_detail: attempts }
    }
    track = pickSubtitleTrack(subtitleListOf(body))
    endpoint = legacy.endpoint
    status = legacy.status
  }

  if (!track) {
    return biliFail('NO_SUBTITLE', 'this video has no readable subtitle track', {
      endpoint,
      status,
      attempts_detail: attempts,
    })
  }

  const trackUrl = toHttpUrl(String(track.subtitle_url ?? ''))
  if (!trackUrl) {
    return biliFail('NO_SUBTITLE', 'subtitle track has no readable URL', {
      endpoint,
      status,
      attempts_detail: attempts,
    })
  }
  const content = await client.getJson(trackUrl)
  attempts.push({
    endpoint: 'subtitle',
    ok: content.ok,
    code: content.ok ? null : content.code,
    status: content.status ?? null,
  })
  if (!content.ok) return { ...content, attempts_detail: attempts }
  if (!isPlainObject(content.data)) {
    return biliFail('BILI_PARSE_ERROR', 'subtitle body was not JSON', {
      endpoint: content.endpoint,
      attempts_detail: attempts,
    })
  }
  const normalised = normaliseSubtitleBody(content.data, { sourceUrl: trackUrl })
  if (normalised.subtitles.length === 0) {
    return biliFail('NO_SUBTITLE', 'subtitle track is empty', {
      endpoint,
      status,
      attempts_detail: attempts,
    })
  }
  return {
    ok: true,
    subtitles: normalised.subtitles,
    count: normalised.count,
    language: normalised.language ?? track.lan ?? null,
    provenance: subtitleProvenance(track),
    sourceUrl: trackUrl,
    endpoint,
    status,
    attempts_detail: attempts,
  }
}

/** Fetch and parse the danmaku XML for one cid. */
export async function fetchDanmaku(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const cid = asPositiveInt(input?.cid)
  if (!cid) return biliFail('BILI_INVALID_INPUT', 'fetch_danmaku needs a cid')
  const limit = Number.isInteger(input?.limit) && input.limit > 0 ? input.limit : MAX_DANMAKU
  const result = await client.getText(`${BILI_DANMAKU_HOST}/${cid}.xml`)
  if (!result.ok) return result
  const parsed = parseDanmakuXml(result.text, { limit })
  return {
    ok: true,
    rows: parsed.rows,
    count: parsed.rows.length,
    rawCount: parsed.rawCount,
    uniqueCount: parsed.uniqueCount,
    truncated: parsed.truncated,
    provenance: 'human',
    endpoint: result.endpoint,
    status: result.status,
  }
}

/** Fetch and redact the top replies for one aid. */
export async function fetchComments(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const aid = asPositiveInt(input?.aid)
  if (!aid) return biliFail('BILI_INVALID_INPUT', 'fetch_comments needs an aid')
  const limit = Number.isInteger(input?.limit) && input.limit > 0 ? input.limit : MAX_COMMENTS
  const result = await client.getJson(BILI_ENDPOINTS.reply, {
    // The reply endpoint rejects ps > 20 ("ps out of bounds"); 10-20 is safe.
    query: { type: 1, oid: aid, sort: 2, ps: Math.min(Math.max(limit, 10), 20), pn: 1 },
  })
  if (!result.ok) return result
  const body = result.data
  if (!isPlainObject(body) || body.code !== 0) {
    return apiErrorFromBody(body, {
      endpoint: result.endpoint,
      status: result.status,
      attempts: result.attempts,
    })
  }
  const parsed = parseReplyPayload(body.data, { limit })
  return {
    ok: true,
    comments: parsed.comments,
    count: parsed.comments.length,
    rawCount: parsed.rawCount,
    truncated: parsed.truncated,
    provenance: 'human',
    endpoint: result.endpoint,
    status: result.status,
  }
}

// ---------------------------------------------------------------------------
// Hot comments for snapshots: top 100 + every per-comment reply thread
// ---------------------------------------------------------------------------

function hotReplyId(reply) {
  const rpid = reply?.rpid
  if (typeof rpid === 'string' && rpid) return rpid
  if (typeof rpid === 'number' && Number.isFinite(rpid)) return String(rpid)
  return ''
}

function hotReplyTotal(reply) {
  for (const key of ['rcount', 'rcount_replies', 'count']) {
    const value = Number(reply?.[key])
    if (Number.isFinite(value) && value >= 0) return Math.floor(value)
  }
  return null
}

/** Sanitize one reply row exactly like `parseReplyPayload` does: author names
 *  become 用户, @mentions and links are neutralised, sender ids are stripped. */
function sanitizeHotReply(reply) {
  if (!isPlainObject(reply)) return null
  const message = isPlainObject(reply.content) ? reply.content.message : ''
  const author = isPlainObject(reply.member) ? reply.member.uname : ''
  let text = normalizeWhitespace(String(message ?? ''))
  if (!text) return null
  text = redactUsername(text, author)
  text = sanitizeEvidenceText(stripSenderIds(text))
  if (!text) return null
  const rpid = hotReplyId(reply)
  const floor = Number(reply.floor)
  return {
    ...(rpid ? { rpid } : {}),
    text,
    like: Number.isFinite(Number(reply.like)) ? Number(reply.like) : 0,
    ...(Number.isFinite(floor) && floor > 0 ? { floor } : {}),
  }
}

async function requestReplyPage(client, url, query) {
  const result = await client.getJson(url, { query })
  if (!result.ok) return result
  const body = result.data
  if (!isPlainObject(body) || body.code !== 0) {
    return apiErrorFromBody(body, {
      endpoint: result.endpoint,
      status: result.status,
      attempts: result.attempts,
    })
  }
  return {
    ok: true,
    data: isPlainObject(body.data) ? body.data : {},
    endpoint: result.endpoint,
    status: result.status,
  }
}

function addHotWarning(list, code) {
  if (typeof code !== 'string' || !code) return
  if (!list.includes(code)) list.push(code)
}

/**
 * Fetch the hot comments for one aid: up to `limit` (max 100) top-level hot
 * replies plus every sub-reply (楼中楼) of each of them. Sub-replies never
 * count toward the top-level limit; their count is returned separately.
 *
 * Request budget: `maxRequests` (default 160) caps top-level pages plus
 * sub-reply pages so a viral thread cannot run away. Total requests = page
 * fetches (each logical page is one request). Every reply is sanitized with
 * `sanitizeEvidenceText`; no author name, mid or raw id is kept.
 *
 * @returns {{ok: true, items: object[], count: number, rawCount: number, repliesCaptured: number, truncated: boolean, requests: number, warnings: string[]}
 *   | {ok: false, code: string, message: string, items?: object[], warnings?: string[]}}
 */
export async function fetchHotComments(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const aid = asPositiveInt(input?.aid)
  if (!aid) return biliFail('BILI_INVALID_INPUT', 'fetch_hot_comments needs an aid')
  const requestedLimit = Number.isInteger(input?.limit) && input.limit > 0 ? input.limit : HOT_COMMENTS_LIMIT
  const limit = Math.min(requestedLimit, HOT_COMMENTS_LIMIT)
  const includeReplies = input?.replies !== false
  const ps = Math.min(Math.max(Number.isInteger(input?.pageSize) ? input.pageSize : HOT_COMMENTS_PAGE_SIZE, 10), 20)
  const maxRequests =
    Number.isInteger(input?.maxRequests) && input.maxRequests > 0
      ? input.maxRequests
      : HOT_COMMENTS_MAX_REQUESTS
  const maxReplyPages =
    Number.isInteger(input?.maxReplyPages) && input.maxReplyPages > 0
      ? input.maxReplyPages
      : HOT_REPLY_MAX_PAGES
  const warnings = []
  let requests = 0
  let rawCount = 0
  let truncated = false
  const items = []
  const seenTop = new Set()
  const totalPages = Math.max(1, Math.ceil(limit / ps))

  for (let pn = 1; pn <= totalPages && items.length < limit; pn += 1) {
    if (requests >= maxRequests) {
      addHotWarning(warnings, 'HOT_COMMENTS_BUDGET_EXHAUSTED')
      truncated = true
      break
    }
    requests += 1
    const page = await requestReplyPage(client, BILI_ENDPOINTS.reply, {
      type: 1,
      oid: aid,
      sort: 2,
      ps,
      pn,
    })
    if (!page.ok) {
      if (pn === 1) {
        return { ...page, items: [], warnings }
      }
      addHotWarning(warnings, `HOT_COMMENTS_PARTIAL:${page.code ?? 'UNKNOWN'}`)
      truncated = true
      break
    }
    const replies = Array.isArray(page.data.replies) ? page.data.replies : []
    rawCount += replies.length
    if (replies.length === 0) break
    for (const reply of replies) {
      if (items.length >= limit) {
        truncated = true
        break
      }
      const rpid = hotReplyId(reply)
      if (rpid && seenTop.has(rpid)) continue
      const normalized = sanitizeHotReply(reply)
      if (!normalized) continue
      if (rpid && !normalized.rpid) normalized.rpid = rpid
      if (rpid) seenTop.add(rpid)
      const inline = (Array.isArray(reply.replies) ? reply.replies : [])
        .map((row) => sanitizeHotReply(row))
        .filter(Boolean)
      const declared = hotReplyTotal(reply)
      const repliesTotal = declared === null ? inline.length : Math.max(declared, inline.length)
      items.push({
        ...normalized,
        repliesTotal,
        replies: inline,
        repliesCaptured: inline.length,
        repliesPartial: false,
      })
    }
    if (replies.length < ps) break
  }

  if (rawCount > items.length) truncated = true
  let repliesCaptured = 0
  if (!includeReplies) {
    for (const item of items) {
      item.replies = []
      item.repliesCaptured = 0
      item.repliesTotal = 0
    }
  } else {
    let budgetWarned = false
    for (const item of items) {
      const collected = item.replies.slice()
      const seen = new Set()
      for (const row of collected) {
        if (row.rpid) seen.add(`r:${row.rpid}`)
        seen.add(`t:${row.text.replace(/\s+/g, '')}`)
      }
      if (item.rpid && item.repliesTotal > collected.length) {
        for (let pn = 1; pn <= maxReplyPages; pn += 1) {
          if (collected.length >= item.repliesTotal) break
          if (requests >= maxRequests) {
            item.repliesPartial = true
            if (!budgetWarned) {
              addHotWarning(warnings, 'HOT_REPLIES_BUDGET_EXHAUSTED')
              budgetWarned = true
            }
            break
          }
          requests += 1
          const page = await requestReplyPage(client, BILI_ENDPOINTS.replyReply, {
            type: 1,
            oid: aid,
            root: item.rpid,
            ps,
            pn,
          })
          if (!page.ok) {
            item.repliesPartial = true
            addHotWarning(warnings, `HOT_REPLIES_PARTIAL:${page.code ?? 'UNKNOWN'}`)
            break
          }
          const rows = Array.isArray(page.data.replies) ? page.data.replies : []
          if (rows.length === 0) break
          let added = 0
          for (const row of rows) {
            const normalized = sanitizeHotReply(row)
            if (!normalized) continue
            const keys = []
            if (normalized.rpid) keys.push(`r:${normalized.rpid}`)
            keys.push(`t:${normalized.text.replace(/\s+/g, '')}`)
            if (keys.some((key) => seen.has(key))) continue
            for (const key of keys) seen.add(key)
            collected.push(normalized)
            added += 1
          }
          if (rows.length < ps) break
          if (added === 0) break
        }
        if (collected.length < item.repliesTotal) item.repliesPartial = true
      }
      item.replies = collected
      item.repliesCaptured = collected.length
      repliesCaptured += collected.length
    }
  }

  return {
    ok: true,
    items,
    count: items.length,
    rawCount,
    repliesCaptured,
    truncated,
    requests,
    warnings,
    provenance: 'human',
  }
}

/** Search Bilibili videos by keyword; 412 stays a structured rate limit. */
export async function searchBili(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const keyword = normalizeWhitespace(input?.keyword ?? '')
  if (!keyword) return biliFail('BILI_INVALID_INPUT', 'search_bili needs a keyword')
  const limit = Number.isInteger(input?.limit) && input.limit > 0 ? Math.min(input.limit, 30) : 10
  const result = await client.getJson(BILI_ENDPOINTS.search, {
    query: { search_type: 'video', keyword, page: 1 },
  })
  if (!result.ok) return result
  const body = result.data
  if (!isPlainObject(body) || body.code !== 0) {
    return apiErrorFromBody(body, {
      endpoint: result.endpoint,
      status: result.status,
      attempts: result.attempts,
    })
  }
  const parsed = parseSearchPayload(body.data, { limit })
  return {
    ok: true,
    query: keyword,
    videos: parsed.videos,
    count: parsed.videos.length,
    endpoint: result.endpoint,
    status: result.status,
  }
}

/** Resolve a b23.tv short link to its final URL and video reference. */
export async function fetchShortLink(clientOrInput = {}, maybeInput = {}) {
  const { client, input } = splitArgs(clientOrInput, maybeInput)
  const url = toHttpUrl(String(input?.url ?? ''))
  if (!url || !SHORT_LINK_RE.test(url)) {
    return biliFail('BILI_INVALID_INPUT', 'fetch_short_link needs a b23.tv or bili2233.cn URL')
  }
  const result = await client.getText(url)
  if (!result.ok) return result
  const finalUrl = result.url ?? url
  const parsed = parseBiliInput(finalUrl)
  if (parsed.kind === 'bvid' || parsed.kind === 'url' || parsed.kind === 'av') {
    return { ok: true, finalUrl, ...parsed, endpoint: result.endpoint, status: result.status }
  }
  return biliFail('BILI_SHORTLINK_UNRESOLVED', 'short link did not resolve to a video', {
    endpoint: result.endpoint,
    status: result.status,
    finalUrl,
  })
}

export const BILI_OPERATIONS = Object.freeze({
  fetch_video_meta: fetchVideoMeta,
  fetch_subtitles: fetchSubtitles,
  fetch_danmaku: fetchDanmaku,
  fetch_comments: fetchComments,
  fetch_hot_comments: fetchHotComments,
  search_bili: searchBili,
  fetch_short_link: fetchShortLink,
})
