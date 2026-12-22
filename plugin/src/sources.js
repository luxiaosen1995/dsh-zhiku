/**
 * dsh-zhiku source services.
 *
 * Input resolution, external web research, optional local tooling (ASR, OCR,
 * yt-dlp, ffmpeg) and evidence-noise cleanup. Every remote or optional call
 * returns a structured result; a missing dependency is reported as
 * `DEPENDENCY_MISSING` with the dependency name — never as a fake success.
 *
 * The pure helpers (`dedupeNoise`, the text/redaction utilities) are exported
 * separately so tests can exercise them without a network or a host service.
 */

import fs from 'node:fs'
import path from 'node:path'

import { sha256, safeJsonWrite } from './contracts.js'
import { isWithin, snapshotDir } from './paths.js'
import {
  createBiliClient,
  fetchShortLink,
  normalizeWhitespace,
  parseBiliInput,
  redactMentions,
  redactUsername,
  sanitizeEvidenceText,
  searchBili,
  stripHtmlTags,
  stripSenderIds,
  decodeXmlEntities,
} from './bili.js'

export const WEB_SOURCE_LEVEL = 'third_party'
export const MAX_PAGE_CHARS = 6000
export const DEFAULT_MAX_DANMAKU = 120
export const DEFAULT_MAX_COMMENTS = 30
export const DEFAULT_PAGE_TIMEOUT_MS = 8000
export const DEFAULT_PAGE_MAX_BYTES = 512 * 1024

const HTTP_URL_RE = /^https?:\/\//i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function isoOf(now) {
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/** Structured missing-dependency result. */
export function missingDependency(dependency, detail = '') {
  return {
    ok: false,
    code: 'DEPENDENCY_MISSING',
    dependency,
    message: detail || `optional dependency is not available: ${dependency}`,
  }
}

function toHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  const normalized = value.startsWith('//') ? `https:${value}` : value
  return HTTP_URL_RE.test(normalized) ? normalized : null
}

// ---------------------------------------------------------------------------
// Text cleanup
// ---------------------------------------------------------------------------

function textOf(row) {
  if (typeof row === 'string') return row
  if (!isPlainObject(row)) return ''
  for (const key of ['text', 'content', 'message', 'caption']) {
    if (typeof row[key] === 'string') return row[key]
  }
  return ''
}

/**
 * Remove sender identity from one evidence row and neutralise links/mentions.
 * Pure; an object row keeps only its text.
 */
export function sanitizeEvidenceRow(row, { maxLength = 220 } = {}) {
  let text = String(textOf(row) ?? '')
  if (isPlainObject(row)) {
    const author = row.uname ?? row.author ?? row.username ?? row.name
    text = redactUsername(text, author)
  }
  text = stripSenderIds(text)
  text = sanitizeEvidenceText(text, { maxLength })
  text = redactMentions(text)
  return normalizeWhitespace(text)
}

function dedupeRows(rows, cap) {
  const list = Array.isArray(rows) ? rows : []
  const seen = new Map()
  let rawCount = 0
  for (const row of list) {
    const text = sanitizeEvidenceRow(row)
    if (!text) continue
    rawCount += 1
    const existing = seen.get(text)
    if (existing) {
      existing.count += 1
      continue
    }
    seen.set(text, { text, count: 1 })
  }
  const unique = [...seen.values()]
  const capped = Math.max(1, Number(cap) || 1)
  return {
    rows: unique.slice(0, capped),
    rawCount,
    uniqueCount: unique.length,
    truncated: unique.length > capped,
  }
}

/**
 * Deduplicate, redact and cap danmaku/comments. Sender ids, author names and
 * @mentions never survive this step.
 *
 * @param {{danmaku?: unknown[], comments?: unknown[]}} input
 * @param {{maxDanmaku?: number, maxComments?: number}} [options]
 */
export function dedupeNoise(input = {}, options = {}) {
  const payload = Array.isArray(input) ? { danmaku: input } : isPlainObject(input) ? input : {}
  const maxDanmaku = Number.isInteger(options.maxDanmaku) && options.maxDanmaku > 0
    ? options.maxDanmaku
    : DEFAULT_MAX_DANMAKU
  const maxComments = Number.isInteger(options.maxComments) && options.maxComments > 0
    ? options.maxComments
    : DEFAULT_MAX_COMMENTS
  const danmaku = dedupeRows(payload?.danmaku, maxDanmaku)
  const comments = dedupeRows(payload?.comments, maxComments)
  return {
    danmaku: danmaku.rows.map((row) => row.text),
    comments: comments.rows.map((row) => row.text),
    detail: { danmaku: danmaku.rows, comments: comments.rows },
    stats: {
      danmakuIn: Array.isArray(payload?.danmaku) ? payload.danmaku.length : 0,
      danmakuOut: danmaku.rows.length,
      danmakuDuplicates: Math.max(0, danmaku.rawCount - danmaku.uniqueCount),
      commentsIn: Array.isArray(payload?.comments) ? payload.comments.length : 0,
      commentsOut: comments.rows.length,
      commentsDuplicates: Math.max(0, comments.rawCount - comments.uniqueCount),
      truncated: danmaku.truncated || comments.truncated,
    },
  }
}

// ---------------------------------------------------------------------------
// Input resolution
// ---------------------------------------------------------------------------

function clientOf(client, ctx) {
  if (client && typeof client.getJson === 'function') return client
  return createBiliClient({ fetchImpl: ctx?.fetch })
}

function searchProvider(ctx) {
  const provider = ctx?.web
  if (!provider) return null
  if (typeof provider.search === 'function') return { provider, kind: 'search' }
  return null
}

function webResultToRef(result) {
  const url = toHttpUrl(result?.url ?? result?.link ?? '')
  if (!url) return null
  const parsed = parseBiliInput(url)
  if (parsed.kind === 'bvid' || parsed.kind === 'url') {
    return { url, parsed, bvid: parsed.bvid ?? null }
  }
  if (parsed.kind === 'av') return { url, parsed, bvid: null, aid: parsed.aid }
  if (parsed.kind === 'short') return { url, parsed, bvid: null, short: true }
  return null
}

/**
 * Resolve one user input to a video reference. Pure for bvid/av inputs; keyword
 * inputs need Bilibili search or `ctx.web.search`. Network failures stay
 * structured and are never turned into a guessed video.
 *
 * @param {string|{request?: string, bvid?: string, aid?: number, url?: string, keyword?: string, part?: number}} input
 * @param {{client?: object, ctx?: object, config?: object, now?: () => Date|string|number}} [options]
 */
export async function resolveInput(input, { client, ctx = {}, config = {}, now } = {}) {
  const payload = isPlainObject(input) ? input : { request: String(input ?? '') }
  const bili = clientOf(client, ctx)

  let parsed
  let explicitPart
  if (typeof payload.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(payload.bvid)) {
    parsed = { kind: 'bvid', bvid: payload.bvid }
    explicitPart = payload.part
  } else if (Number.isInteger(Number(payload.aid)) && Number(payload.aid) > 0) {
    parsed = { kind: 'av', aid: Number(payload.aid) }
    explicitPart = payload.part
  } else if (typeof payload.url === 'string' && payload.url) {
    parsed = parseBiliInput(payload.url)
    explicitPart = payload.part
  } else {
    parsed = parseBiliInput(String(payload.request ?? payload.keyword ?? ''))
    explicitPart = payload.part
  }

  if (parsed.kind === 'empty') {
    return fail('BILI_INVALID_INPUT', 'resolve_input received an empty input')
  }

  const part = Number.isInteger(Number(explicitPart))
    ? Math.max(1, Number(explicitPart))
    : parsed.part ?? 1
  const provenance = {
    provider: 'bilibili',
    endpoint: null,
    status: null,
    query: parsed.keyword ?? null,
    resolvedAt: isoOf(now),
  }

  if (parsed.kind === 'bvid') {
    return {
      ok: true,
      mode: 'bvid',
      bvid: parsed.bvid,
      aid: null,
      part,
      url: null,
      selected: null,
      candidates: [],
      provenance,
    }
  }

  if (parsed.kind === 'av') {
    return {
      ok: true,
      mode: 'av',
      bvid: null,
      aid: parsed.aid,
      part,
      url: null,
      selected: null,
      candidates: [],
      provenance,
    }
  }

  if (parsed.kind === 'url') {
    if (parsed.bvid) {
      return {
        ok: true,
        mode: 'url',
        bvid: parsed.bvid,
        aid: null,
        part,
        url: parsed.url ?? null,
        selected: null,
        candidates: [],
        provenance,
      }
    }
    return fail('BILI_INVALID_INPUT', 'that URL does not contain a Bilibili video id', {
      input: parsed.raw,
    })
  }

  if (parsed.kind === 'short') {
    const expanded = await fetchShortLink(bili, { url: parsed.url })
    if (!expanded.ok) return expanded
    const expandedPart = Number.isInteger(expanded.part) && expanded.part > 0 ? expanded.part : part
    if (expanded.bvid) {
      return {
        ok: true,
        mode: 'short',
        bvid: expanded.bvid,
        aid: null,
        part: expandedPart,
        url: expanded.finalUrl ?? parsed.url,
        selected: null,
        candidates: [],
        provenance: {
          ...provenance,
          endpoint: expanded.endpoint ?? null,
          status: expanded.status ?? null,
        },
      }
    }
    if (expanded.aid) {
      return {
        ok: true,
        mode: 'short',
        bvid: null,
        aid: expanded.aid,
        part: expandedPart,
        url: expanded.finalUrl ?? parsed.url,
        selected: null,
        candidates: [],
        provenance: {
          ...provenance,
          endpoint: expanded.endpoint ?? null,
          status: expanded.status ?? null,
        },
      }
    }
    return fail('BILI_SHORTLINK_UNRESOLVED', 'short link did not resolve to a video')
  }

  // keyword ---------------------------------------------------------------
  const keyword = normalizeWhitespace(String(payload.keyword ?? parsed.keyword ?? ''))
  if (!keyword) return fail('BILI_INVALID_INPUT', 'resolve_input needs a keyword or video id')

  const search = await searchBili(bili, { keyword, limit: 5 })
  if (search.ok && search.videos.length > 0) {
    const selected = search.videos[0]
    return {
      ok: true,
      mode: 'keyword',
      bvid: selected.bvid,
      aid: null,
      part,
      url: selected.url,
      selected,
      candidates: search.videos,
      provenance: {
        ...provenance,
        endpoint: search.endpoint ?? null,
        status: search.status ?? null,
        query: keyword,
      },
    }
  }

  const provider = searchProvider(ctx)
  if (provider) {
    const web = await searchWeb({ query: keyword, limit: 5 }, { ctx })
    if (web.ok) {
      for (const result of web.results) {
        const ref = webResultToRef(result)
        if (!ref) continue
        if (ref.short) {
          const expanded = await fetchShortLink(bili, { url: ref.url })
          if (expanded.ok && expanded.bvid) {
            return {
              ok: true,
              mode: 'keyword',
              bvid: expanded.bvid,
              aid: null,
              part,
              url: expanded.finalUrl ?? ref.url,
              selected: { bvid: expanded.bvid, title: result.title ?? '', url: ref.url },
              candidates: web.results,
              provenance: {
                ...provenance,
                provider: 'ctx.web.search',
                endpoint: web.provider ?? null,
                status: null,
                query: keyword,
              },
            }
          }
          continue
        }
        if (ref.bvid) {
          return {
            ok: true,
            mode: 'keyword',
            bvid: ref.bvid,
            aid: null,
            part,
            url: ref.url,
            selected: { bvid: ref.bvid, title: result.title ?? '', url: ref.url },
            candidates: web.results,
            provenance: {
              ...provenance,
              provider: 'ctx.web.search',
              endpoint: web.provider ?? null,
              status: null,
              query: keyword,
            },
          }
        }
      }
      if (!search.ok && search.code) {
        return { ...search, keyword, webFallbackTried: true }
      }
      return fail('NO_VIDEO_MATCH', 'no Bilibili video matched that request', { keyword })
    }
    if (!search.ok && search.code) return { ...search, keyword, webFallbackTried: true }
    return web
  }

  if (!search.ok) return { ...search, keyword }
  return fail('NO_VIDEO_MATCH', 'Bilibili search returned no video for that request', {
    keyword,
  })
}

// ---------------------------------------------------------------------------
// Web research
// ---------------------------------------------------------------------------

function normaliseWebResult(raw) {
  if (!isPlainObject(raw)) return null
  const url = toHttpUrl(raw.url ?? raw.link ?? '')
  if (!url) return null
  return {
    title: normalizeWhitespace(String(raw.title ?? raw.name ?? '')),
    url,
    snippet: normalizeWhitespace(
      stripHtmlTags(String(raw.snippet ?? raw.description ?? raw.content ?? '')),
    ).slice(0, 400),
    level: WEB_SOURCE_LEVEL,
    provenance: 'unknown',
  }
}

/**
 * Search through the host web provider (`ctx.web.search`). No provider means a
 * structured `DEPENDENCY_MISSING`, not an empty result.
 */
export async function searchWeb({ query, limit = 5 } = {}, { ctx = {} } = {}) {
  const provider = searchProvider(ctx)
  if (!provider) {
    return missingDependency('web.search', 'the host has no ctx.web.search provider')
  }
  const needle = normalizeWhitespace(String(query ?? ''))
  if (!needle) return fail('INVALID_QUERY', 'search_web needs a query')
  let raw
  try {
    raw = await provider.provider.search(needle)
  } catch (cause) {
    return fail('WEB_SEARCH_FAILED', String(cause?.message ?? cause))
  }
  const rows = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.results)
      ? raw.results
      : Array.isArray(raw?.items)
        ? raw.items
        : Array.isArray(raw?.hits)
          ? raw.hits
          : []
  const capped = Math.max(1, Number(limit) || 5)
  const results = rows
    .map(normaliseWebResult)
    .filter(Boolean)
    .slice(0, capped)
  return {
    ok: true,
    query: needle,
    results,
    count: results.length,
    provider: 'ctx.web.search',
  }
}

function extractReadableText(html, { maxChars = MAX_PAGE_CHARS } = {}) {
  const source = String(html ?? '')
  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = normalizeWhitespace(
    decodeXmlEntities(stripHtmlTags(titleMatch?.[1] ?? '')),
  )
  let text = source
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
  text = decodeXmlEntities(text)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
  const cap = Math.max(200, Number(maxChars) || MAX_PAGE_CHARS)
  if (text.length > cap) text = `${text.slice(0, cap)}…`
  return { title, text }
}

/**
 * Fetch one external page through `ctx.web` when present, else plain fetch.
 * The page body is reduced to readable text and hashed; nothing is trusted as
 * an original source (external pages are `third_party`).
 */
export async function fetchPage(
  {
    url,
    maxChars = MAX_PAGE_CHARS,
    timeoutMs = DEFAULT_PAGE_TIMEOUT_MS,
    maxBytes = DEFAULT_PAGE_MAX_BYTES,
    signal,
  } = {},
  { ctx = {}, fetchImpl, config = {}, now } = {},
) {
  let parsed
  try {
    parsed = new URL(String(url ?? ''))
  } catch {
    return fail('INVALID_URL', 'fetch_page needs an http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return fail('INVALID_URL', 'fetch_page needs an http(s) URL')
  }
  if (parsed.username || parsed.password) {
    return fail('CREDENTIAL_IN_URL', 'refusing to fetch a URL with embedded credentials')
  }
  if (isPrivateHostname(parsed.hostname)) {
    return fail('URL_NOT_ALLOWED', 'refusing to fetch a private or local address', {
      host: parsed.hostname,
    })
  }
  const limitMs = Math.max(250, Number(timeoutMs) || DEFAULT_PAGE_TIMEOUT_MS)
  const byteLimit = Math.max(1024, Number(maxBytes) || DEFAULT_PAGE_MAX_BYTES)

  const provider = ctx?.web
  let html = null
  let finalUrl = parsed.toString()
  let status = null
  let providerName = 'fetch'
  try {
    const providerCall =
      typeof provider?.fetchPage === 'function'
        ? () =>
            provider.fetchPage(finalUrl, { timeoutMs: limitMs, maxBytes: byteLimit, signal })
        : typeof provider?.fetch === 'function'
          ? () => provider.fetch(finalUrl, { timeoutMs: limitMs, maxBytes: byteLimit, signal })
          : null
    if (providerCall) {
      providerName = typeof provider?.fetchPage === 'function' ? 'ctx.web.fetchPage' : 'ctx.web.fetch'
      const raw = await withPageTimeout(providerCall(), limitMs)
      if (typeof raw === 'string') html = raw
      else if (isPlainObject(raw)) {
        html = String(raw.text ?? raw.body ?? raw.html ?? '')
        finalUrl = toHttpUrl(raw.url ?? finalUrl) ?? finalUrl
        status = Number.isFinite(Number(raw.status)) ? Number(raw.status) : null
      }
    } else {
      const doFetch = fetchImpl ?? ctx?.fetch ?? globalThis.fetch
      if (typeof doFetch !== 'function') {
        return missingDependency('fetch', 'no fetch implementation for fetch_page')
      }
      const headers = {
        'User-Agent': config.userAgent ?? 'dsh-zhiku/0.7.0',
        Accept: 'text/html,application/xhtml+xml',
      }
      let response = null
      let currentUrl = finalUrl
      for (let hop = 0; hop < 4; hop += 1) {
        response = await doFetch(currentUrl, {
          headers,
          redirect: 'manual',
          signal:
            signal ??
            (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(limitMs)
              : undefined),
        })
        const hopStatus = Number(response.status) || 0
        if (![301, 302, 303, 307, 308].includes(hopStatus)) break
        const location = response.headers?.get?.('location')
        if (!location) break
        let next
        try {
          next = new URL(location, currentUrl)
        } catch {
          return fail('INVALID_URL', 'external page redirected to an invalid URL')
        }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          return fail('URL_NOT_ALLOWED', 'external page redirected to a non-http URL')
        }
        if (next.username || next.password) {
          return fail('CREDENTIAL_IN_URL', 'refusing to follow a URL with embedded credentials')
        }
        if (isPrivateHostname(next.hostname)) {
          return fail('URL_NOT_ALLOWED', 'external page redirected to a private or local address', {
            host: next.hostname,
          })
        }
        currentUrl = next.toString()
        finalUrl = currentUrl
        response = null
      }
      if (!response) {
        return fail('PAGE_REDIRECT_LIMIT', 'external page redirected too many times')
      }
      status = Number(response.status) || 0
      if (status === 412 || status === 429) {
        return fail('PAGE_RATE_LIMITED', 'external page rate-limited the request', { status })
      }
      if (status === 403) {
        return fail('PAGE_BLOCKED', 'external page refused the request', { status })
      }
      if (!response.ok) {
        return fail('PAGE_UNAVAILABLE', 'external page returned HTTP ' + status, { status })
      }
      const declared = Number(response.headers?.get?.('content-length'))
      if (Number.isFinite(declared) && declared > byteLimit) {
        return fail('PAGE_TOO_LARGE', 'external page exceeds the byte limit', {
          status,
          bytes: declared,
          limit: byteLimit,
        })
      }
      html = await response.text()
      finalUrl = typeof response.url === 'string' && response.url ? response.url : finalUrl
    }
  } catch (cause) {
    if (isTimeoutCause(cause)) {
      return fail('PAGE_TIMEOUT', 'external page timed out', { timeoutMs: limitMs })
    }
    return fail('PAGE_FAILED', String(cause?.message ?? cause))
  }

  if (typeof html !== 'string' || !html.trim()) {
    return fail('PAGE_EMPTY', 'external page returned no readable content')
  }
  let finalParsed
  try {
    finalParsed = new URL(finalUrl)
  } catch {
    return fail('INVALID_URL', 'external page redirected to an invalid URL')
  }
  if (isPrivateHostname(finalParsed.hostname)) {
    return fail('URL_NOT_ALLOWED', 'external page redirected to a private or local address', {
      host: finalParsed.hostname,
    })
  }
  if (html.length > byteLimit) html = html.slice(0, byteLimit)
  const { title, text } = extractReadableText(html, { maxChars })
  if (!text) return fail('PAGE_EMPTY', 'external page had no readable text')
  return {
    ok: true,
    page: {
      url: finalUrl,
      title: title || finalUrl,
      text,
      hash: sha256(text),
      fetchedAt: isoOf(now ?? config.now),
      level: WEB_SOURCE_LEVEL,
      provenance: 'unknown',
    },
    provider: providerName,
    status,
    bytes: html.length,
  }
}

// Page fetching stays on the public network: no localhost, private ranges or
// file/data URLs, and every request has a timeout plus a byte ceiling.
function isPrivateHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  if (host === '0.0.0.0' || host === '::' || host === '::1') return true
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true
  }
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true
  if (/^fe80:/i.test(host) || /^fc[0-9a-f]{2}:/i.test(host) || /^fd[0-9a-f]{2}:/i.test(host)) return true
  if (/^::ffff:(127|10|192\.168|169\.254|172\.(1[6-9]|2\d|3[0-1]))/i.test(host)) return true
  return false
}

function pageTimeoutError() {
  const error = new Error('external page timed out')
  error.code = 'PAGE_TIMEOUT'
  return error
}

function withPageTimeout(promise, timeoutMs) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(pageTimeoutError()), timeoutMs)
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

function isTimeoutCause(cause) {
  return Boolean(
    cause &&
      (cause.code === 'PAGE_TIMEOUT' ||
        cause.name === 'TimeoutError' ||
        cause.name === 'AbortError'),
  )
}

// ---------------------------------------------------------------------------
// Optional local tooling
// ---------------------------------------------------------------------------

function normaliseTranscript(raw) {
  if (typeof raw === 'string') {
    const text = normalizeWhitespace(raw)
    return text ? [{ start: 0, end: 0, text }] : []
  }
  if (Array.isArray(raw)) {
    return raw
      .filter(isPlainObject)
      .map((row) => ({
        start: Number(row.start ?? row.from ?? 0),
        end: Number(row.end ?? row.to ?? 0),
        text: normalizeWhitespace(String(row.text ?? row.content ?? '')),
      }))
      .filter((row) => row.text && Number.isFinite(row.start) && Number.isFinite(row.end))
  }
  if (isPlainObject(raw) && Array.isArray(raw.segments)) {
    return normaliseTranscript(raw.segments)
  }
  if (isPlainObject(raw) && typeof raw.text === 'string' && raw.text.trim()) {
    return [{ start: 0, end: 0, text: normalizeWhitespace(raw.text) }]
  }
  return []
}

/** Transcribe audio through an injected ASR service. Never fakes a result. */
export async function transcribe({ audioPath, language, model } = {}, { ctx = {}, config = {} } = {}) {
  const service = ctx?.asr
  if (!service || typeof service.transcribe !== 'function') {
    return missingDependency(
      'asr',
      'no ASR service is available (whisper or a configured cloud ASR)',
    )
  }
  if (typeof audioPath !== 'string' || !audioPath) {
    return fail('INVALID_INPUT', 'transcribe needs an audioPath')
  }
  try {
    const raw = await service.transcribe({
      audioPath,
      language: language ?? config.asrLanguage ?? 'zh',
      model: model ?? config.asrModel,
    })
    const segments = normaliseTranscript(raw)
    if (segments.length === 0) {
      return fail('ASR_EMPTY', 'ASR returned no transcript segments')
    }
    return {
      ok: true,
      segments,
      count: segments.length,
      engine: service.name ?? 'asr',
      provenance: 'ai',
    }
  } catch (cause) {
    return fail('ASR_FAILED', String(cause?.message ?? cause))
  }
}

/** OCR frames through an injected OCR service. Never fakes a result. */
export async function ocrFrames({ frames, language = 'chi_sim' } = {}, { ctx = {} } = {}) {
  const service = ctx?.ocr
  if (!service || typeof service.recognize !== 'function') {
    return missingDependency('ocr', 'no OCR service is available (for example tesseract)')
  }
  const list = Array.isArray(frames) ? frames.filter((frame) => typeof frame === 'string') : []
  if (list.length === 0) return fail('INVALID_INPUT', 'ocr_frames needs at least one frame path')
  const missingFrames = list.filter((frame) => !fs.existsSync(frame))
  if (missingFrames.length > 0) {
    return fail('SOURCE_MISSING', 'frame files do not exist', { missing: missingFrames })
  }
  const results = []
  try {
    for (const frame of list) {
      const raw = await service.recognize({ path: frame, language })
      const text = typeof raw === 'string'
        ? normalizeWhitespace(raw)
        : normalizeWhitespace(String(raw?.text ?? ''))
      results.push({ path: frame, text })
    }
  } catch (cause) {
    return fail('OCR_FAILED', String(cause?.message ?? cause))
  }
  return {
    ok: true,
    frames: results,
    text: results.map((row) => row.text).filter(Boolean).join('\n'),
    engine: service.name ?? 'ocr',
    provenance: 'ai',
  }
}

function downloadsDisabled(config) {
  if (config?.allowDownloads === false) return true
  if (config?.gates && config.gates.allowDownloads === false) return true
  return false
}

/** Download a video through an injected yt-dlp service. Never fakes a file. */
export async function downloadVideo(
  { bvid, url, outDir } = {},
  { ctx = {}, config = {}, store } = {},
) {
  if (downloadsDisabled(config)) {
    return {
      ok: false,
      code: 'DOWNLOADS_DISABLED',
      message: 'downloads are disabled by the end-level gate',
      requestSent: false,
    }
  }
  const service = ctx?.ytdlp
  if (!service) {
    return missingDependency('yt-dlp', 'no yt-dlp service is available')
  }
  const targetUrl = toHttpUrl(url)
  if (!targetUrl && !(typeof bvid === 'string' && bvid)) {
    return fail('INVALID_INPUT', 'download_video needs a video URL or bvid')
  }
  const directory =
    typeof outDir === 'string' && outDir
      ? outDir
      : store?.paths?.snapshotsDir && bvid
        ? path.join(store.paths.snapshotsDir, bvid)
        : null
  if (store?.paths && directory && !isWithin(store.paths.workspaceRoot, directory)) {
    return fail('PATH_NOT_ALLOWED', 'download target must stay inside the workspace')
  }
  if (directory) fs.mkdirSync(directory, { recursive: true })
  try {
    const runner = typeof service === 'function' ? service : service.download
    if (typeof runner !== 'function') {
      return missingDependency('yt-dlp', 'the yt-dlp service has no download method')
    }
    const raw = await runner.call(service, {
      url: targetUrl ?? undefined,
      bvid,
      outDir: directory,
    })
    const filePath = typeof raw === 'string' ? raw : raw?.path ?? raw?.filePath
    if (typeof filePath !== 'string' || !fs.existsSync(filePath)) {
      return fail('DOWNLOAD_FAILED', 'yt-dlp returned no readable file')
    }
    if (store?.paths && !isWithin(store.paths.workspaceRoot, filePath)) {
      return fail('PATH_NOT_ALLOWED', 'downloaded file must stay inside the workspace')
    }
    return { ok: true, filePath, bytes: fs.statSync(filePath).size }
  } catch (cause) {
    return fail('DOWNLOAD_FAILED', String(cause?.message ?? cause))
  }
}

/**
 * Copy already-downloaded local files into `snapshots/<bvid>/` and write a
 * checksummed manifest. Local only; never invents a frame or thumbnail.
 */
export function snapshot({ bvid, files, title = '' } = {}, { store, now } = {}) {
  if (!store?.paths) return missingDependency('store', 'snapshot needs the workspace store')
  if (typeof bvid !== 'string' || !/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
    return fail('INVALID_BVID', 'snapshot needs a valid bvid')
  }
  const list = Array.isArray(files) ? files.filter((file) => typeof file === 'string') : []
  if (list.length === 0) return fail('INVALID_INPUT', 'snapshot needs at least one local file')
  let directory
  try {
    directory = snapshotDir(store.paths, bvid)
  } catch (cause) {
    return fail(cause?.code ?? 'PATH_NOT_ALLOWED', String(cause?.message ?? cause))
  }
  const missingFiles = list.filter((file) => !fs.existsSync(file))
  if (missingFiles.length > 0) {
    return fail('SOURCE_MISSING', 'snapshot input files do not exist', { missing: missingFiles })
  }
  const outside = list.filter((file) => !isWithin(store.paths.workspaceRoot, file))
  if (outside.length > 0) {
    return fail('PATH_NOT_ALLOWED', 'snapshot inputs must stay inside the workspace')
  }
  fs.mkdirSync(directory, { recursive: true })
  const entries = []
  list.forEach((file, index) => {
    const extension = path.extname(file) || ''
    const name = `snapshot-${String(index + 1).padStart(2, '0')}${extension}`
    const target = path.join(directory, name)
    fs.copyFileSync(file, target)
    const bytes = fs.readFileSync(target)
    entries.push({ name, sha256: sha256(bytes), size: bytes.length })
  })
  const manifest = {
    schemaVersion: 1,
    bvid,
    title: normalizeWhitespace(String(title)),
    createdAt: isoOf(now),
    files: entries,
  }
  const manifestPath = path.join(directory, 'manifest.json')
  safeJsonWrite(manifestPath, manifest)
  return { ok: true, bvid, dir: directory, manifestPath, manifest }
}

/** Extract one replay frame through an injected ffmpeg service. */
export async function replayFrame(
  { bvid, second, videoPath, outPath } = {},
  { ctx = {}, config = {}, store } = {},
) {
  const service = ctx?.ffmpeg
  if (!service) return missingDependency('ffmpeg', 'no ffmpeg service is available')
  const seconds = Number(second)
  if (!Number.isFinite(seconds) || seconds < 0) {
    return fail('INVALID_INPUT', 'replay_frame needs a non-negative second')
  }
  if (typeof videoPath !== 'string' || !fs.existsSync(videoPath)) {
    return fail('SOURCE_MISSING', 'replay_frame needs an existing local video file', {
      videoPath: typeof videoPath === 'string' ? videoPath : null,
    })
  }
  let target = outPath
  if (!target && store?.paths && typeof bvid === 'string') {
    target = path.join(store.paths.snapshotsDir, bvid, `frame-${Math.round(seconds)}.jpg`)
  }
  if (typeof target !== 'string' || !target) {
    return fail('INVALID_INPUT', 'replay_frame needs an output path')
  }
  if (store?.paths && !isWithin(store.paths.workspaceRoot, target)) {
    return fail('PATH_NOT_ALLOWED', 'frame output must stay inside the workspace')
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    const runner = typeof service === 'function' ? service : service.frame
    if (typeof runner !== 'function') {
      return missingDependency('ffmpeg', 'the ffmpeg service has no frame method')
    }
    const raw = await runner.call(service, { videoPath, second: seconds, outPath: target })
    const framePath = typeof raw === 'string' ? raw : raw?.path ?? target
    if (!fs.existsSync(framePath)) {
      return fail('FRAME_FAILED', 'ffmpeg did not produce a frame file')
    }
    return { ok: true, framePath, second: seconds }
  } catch (cause) {
    return fail('FRAME_FAILED', String(cause?.message ?? cause))
  }
}

export const SOURCE_OPERATIONS = Object.freeze({
  resolve_input: resolveInput,
  search_web: searchWeb,
  fetch_page: fetchPage,
  dedupe_noise: dedupeNoise,
  transcribe,
  ocr_frames: ocrFrames,
  download_video: downloadVideo,
  snapshot,
  replay_frame: replayFrame,
})
