/**
 * dsh-zhiku snapshot collector (P2).
 *
 * Captures one video page into the P1 snapshot layout:
 *
 *   snapshots/<bvid>/p<p>/<stamp>/
 *     page.html            raw HTML handed to writeSnapshotFiles (sanitized there)
 *     meta.json            note.source + capture time + url + integrity flags
 *     subtitles.json       fetchSubtitles (provenance kept: human/ai/auto_translate)
 *     danmaku.ndjson.gz    fetchDanmaku (existing MAX_DANMAKU cap respected)
 *     hot-comments.json    top 100 hot comments + every sub-reply (replies never
 *                          count toward the 100)
 *     video/backup-<height>p.mp4  optional quality backup (single copy, D8)
 *     manifest.json        written by writeSnapshotFiles
 *
 * Everything is injectable for offline tests:
 *   - `fetchImpl` as a function `fetch(url, init) -> Response` OR a getter
 *     object `{ get(url, opts) -> {ok, status, text|json} }`;
 *   - `fetchers` per-section overrides (meta/html/subtitles/danmaku/hotComments/
 *     videoBackup);
 *   - `ytdlp` via `ctx.ytdlp` (function or `{download}` / `{run}` object);
 *   - `cookieProvider` (also `ctx.cookieProvider` or `ctx.credentials.resolve`).
 *
 * A missing cookie/network never throws: `collectForNote` returns
 * `{ok:false, status:'skipped', code:'SNAPSHOT_SKIPPED', warnings:[...]}`.
 * The cookie value is only sent as a request header to Bilibili hosts; it is
 * never written to snapshot files, meta, manifest or warnings.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_REFERER,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  MAX_DANMAKU,
  canonicalVideoUrl,
  createBiliClient,
  fetchDanmaku,
  fetchHotComments,
  fetchSubtitles,
  fetchVideoMeta,
  parsePart,
} from './bili.js'
import { sha256 } from './contracts.js'
import { snapshotCaptureFiles } from './paths.js'
import { createYtdlpCliDownloader } from './ytdlp-cli.js'
import {
  HOT_COMMENTS_LIMIT,
  SNAPSHOT_HTML_MAX_BYTES,
  SNAPSHOT_SCHEMA_VERSION,
  buildManifest,
  computeCaptureProbeHash,
  computeStoredContentHashV2,
  findLatestCaptureManifest,
  findSnapshotVideoBackup,
  htmlSecurityReport,
  invalidateSummarizeSnapshotsCache,
  isVideoBackupFile,
  normalizeProbeHotItems,
  readCaptureProbeHash,
  readSnapshotManifest,
  validateManifest,
  writeSnapshotFiles,
} from './snapshots.js'

export { SNAPSHOT_HTML_MAX_BYTES }
export const SNAPSHOT_VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000
export const DEFAULT_SNAPSHOT_REUSE_TTL_MS = 24 * 60 * 60 * 1000
export const VIDEO_QUALITY_PROFILES = Object.freeze({
  space: Object.freeze({ videoMaxHeight: 480, videoBitrateKbps: 700 }),
  balanced: Object.freeze({ videoMaxHeight: 720, videoBitrateKbps: 1500 }),
  hd: Object.freeze({ videoMaxHeight: 1080, videoBitrateKbps: 3000 }),
  ultra: Object.freeze({ videoMaxHeight: 2160, videoBitrateKbps: 5000 }),
})
export const VIDEO_QUALITY_VALUES = Object.freeze(Object.keys(VIDEO_QUALITY_PROFILES))
export const SNAPSHOT_SETTINGS_DEFAULTS = Object.freeze({
  enabled: true,
  videoBackup: true,
  hotCommentsLimit: HOT_COMMENTS_LIMIT,
  videoQuality: 'space',
  videoMaxHeight: 480,
  videoBitrateKbps: 700,
  htmlMaxBytes: SNAPSHOT_HTML_MAX_BYTES,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  retentionDays: 30,
  videoBackupMode: 'always',
  reuseEnabled: true,
  reuseTtlMs: DEFAULT_SNAPSHOT_REUSE_TTL_MS,
  autoPruneDuplicates: true,
})
export const SNAPSHOT_VIDEO_BACKUP_CODES = Object.freeze([
  'DEPENDENCY_MISSING:yt-dlp',
  'VIDEO_BACKUP_FAILED',
  'RATE_LIMITED',
  'VIDEO_UNAVAILABLE',
  'VIDEO_BACKUP_SOURCE_MISSING',
  'VIDEO_BACKUP_EMPTY',
])

const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const STAMP_RE = /^\d{8}-\d{6}$/
const VIDEO_EXT_RE = /\.(?:mp4|mkv|flv|webm|mov|m4v|ts)$/i

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const messageOf = (cause) =>
  cause instanceof Error ? cause.message : String(cause ?? 'unknown error')

const positiveInt = (value) => {
  const number = typeof value === 'string' ? Number(value) : value
  return Number.isInteger(number) && number > 0 ? number : null
}

function safeGet(target, key) {
  if (!target || typeof target !== 'object') return undefined
  try {
    return target[key]
  } catch {
    return undefined
  }
}

function addWarning(list, code) {
  if (typeof code !== 'string' || !code) return
  if (!list.includes(code)) list.push(code)
}

function isoNowOf(now) {
  try {
    const value = typeof now === 'function' ? now() : now
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  } catch {
    return new Date().toISOString()
  }
}

function stampToIso(stamp) {
  return (
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}` +
    `T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.000Z`
  )
}

function resolveCapturedAt(value, fallbackIso) {
  if (value === undefined || value === null || value === '') return { ok: true, value: fallbackIso }
  if (typeof value === 'string' && STAMP_RE.test(value)) {
    return { ok: true, value: stampToIso(value) }
  }
  const date =
    value instanceof Date
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? new Date(value)
        : typeof value === 'string'
          ? new Date(value)
          : null
  if (!date || Number.isNaN(date.getTime())) return { ok: false }
  return { ok: true, value: date.toISOString() }
}

function timeoutSignal(timeoutMs) {
  if (
    typeof AbortSignal !== 'undefined' &&
    typeof AbortSignal.timeout === 'function' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    return AbortSignal.timeout(timeoutMs)
  }
  return undefined
}

function withTimeout(promise, timeoutMs, label = 'TIMEOUT') {
  const limit = Number(timeoutMs)
  if (!Number.isFinite(limit) || limit <= 0) return Promise.resolve(promise)
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} after ${limit}ms`)
      error.code = label
      error.timeout = true
      reject(error)
    }, limit)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Normalise `config.snapshot` (plus related legacy knobs) with the documented
 * defaults. Missing/invalid values use defaults; an explicit `false` is kept.
 */
export function snapshotSettingsOf(config = {}) {
  const cfg = isPlainObject(config) ? config : {}
  const raw = isPlainObject(cfg.snapshot) ? cfg.snapshot : {}
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
  const intIn = (value, min, max, fallback) =>
    Number.isInteger(value) && value >= min && value <= max ? value : fallback
  const selectedQuality =
    typeof raw.videoQuality === 'string' &&
    Object.prototype.hasOwnProperty.call(VIDEO_QUALITY_PROFILES, raw.videoQuality)
      ? raw.videoQuality
      : null
  let videoQuality
  let videoMaxHeight
  let videoBitrateKbps
  if (selectedQuality) {
    const profile = VIDEO_QUALITY_PROFILES[selectedQuality]
    videoQuality = selectedQuality
    videoMaxHeight = profile.videoMaxHeight
    videoBitrateKbps = profile.videoBitrateKbps
  } else {
    videoMaxHeight = intIn(raw.videoMaxHeight, 144, 2160, SNAPSHOT_SETTINGS_DEFAULTS.videoMaxHeight)
    videoBitrateKbps = intIn(
      raw.videoBitrateKbps,
      100,
      5000,
      SNAPSHOT_SETTINGS_DEFAULTS.videoBitrateKbps,
    )
    videoQuality =
      VIDEO_QUALITY_VALUES.find((key) => {
        const profile = VIDEO_QUALITY_PROFILES[key]
        return (
          profile.videoMaxHeight === videoMaxHeight &&
          profile.videoBitrateKbps === videoBitrateKbps
        )
      }) ??
      VIDEO_QUALITY_VALUES.find(
        (key) => VIDEO_QUALITY_PROFILES[key].videoMaxHeight === videoMaxHeight,
      ) ??
      'space'
  }
  const legacyTimeout = Number(cfg.timeoutMs)
  const snapshotTimeout = Number(raw.timeoutMs)
  const timeoutMs =
    Number.isFinite(snapshotTimeout) && snapshotTimeout > 0
      ? Math.floor(snapshotTimeout)
      : Number.isFinite(legacyTimeout) && legacyTimeout > 0
        ? Math.floor(legacyTimeout)
        : SNAPSHOT_SETTINGS_DEFAULTS.timeoutMs
  const legacyDanmaku =
    Number.isInteger(cfg.maxDanmaku) && cfg.maxDanmaku > 0 ? cfg.maxDanmaku : MAX_DANMAKU
  return {
    enabled: bool(raw.enabled, SNAPSHOT_SETTINGS_DEFAULTS.enabled),
    videoBackup: bool(raw.videoBackup, SNAPSHOT_SETTINGS_DEFAULTS.videoBackup),
    hotCommentsLimit: intIn(
      raw.hotCommentsLimit,
      1,
      HOT_COMMENTS_LIMIT,
      SNAPSHOT_SETTINGS_DEFAULTS.hotCommentsLimit,
    ),
    videoQuality,
    videoMaxHeight,
    videoBitrateKbps,
    htmlMaxBytes: intIn(raw.htmlMaxBytes, 1024, 32 * 1024 * 1024, SNAPSHOT_SETTINGS_DEFAULTS.htmlMaxBytes),
    retentionDays: intIn(raw.retentionDays, 1, 365, SNAPSHOT_SETTINGS_DEFAULTS.retentionDays),
    timeoutMs,
    danmakuLimit:
      Number.isInteger(raw.danmakuLimit) && raw.danmakuLimit > 0
        ? Math.min(raw.danmakuLimit, MAX_DANMAKU)
        : legacyDanmaku,
    videoBackupMode:
      raw.videoBackupMode === 'on-demand' ? 'on-demand' : SNAPSHOT_SETTINGS_DEFAULTS.videoBackupMode,
    reuseEnabled: bool(raw.reuseEnabled, SNAPSHOT_SETTINGS_DEFAULTS.reuseEnabled),
    reuseTtlMs:
      Number.isFinite(Number(raw.reuseTtlMs)) && Number(raw.reuseTtlMs) > 0
        ? Math.min(30 * 24 * 60 * 60 * 1000, Math.max(60_000, Math.floor(Number(raw.reuseTtlMs))))
        : SNAPSHOT_SETTINGS_DEFAULTS.reuseTtlMs,
    autoPruneDuplicates: bool(raw.autoPruneDuplicates, SNAPSHOT_SETTINGS_DEFAULTS.autoPruneDuplicates),
    hotCommentsMaxRequests:
      Number.isInteger(raw.hotCommentsMaxRequests) && raw.hotCommentsMaxRequests > 0
        ? raw.hotCommentsMaxRequests
        : undefined,
    videoDownloadTimeoutMs:
      Number.isFinite(Number(raw.videoDownloadTimeoutMs)) && Number(raw.videoDownloadTimeoutMs) > 0
        ? Math.floor(Number(raw.videoDownloadTimeoutMs))
        : SNAPSHOT_VIDEO_DOWNLOAD_TIMEOUT_MS,
  }
}

/** Backup filename for the configured maxHeight profile. */
function videoBackupRelPathFor(maxHeight) {
  const height = positiveInt(maxHeight)
  return `video/backup-${height && height >= 100 && height <= 9999 ? height : 480}p.mp4`
}

/** Snapshot reference stored on `note.snapshot` (D8 single-copy pointer). */
export function snapshotReferenceOf(manifest) {
  if (!isPlainObject(manifest)) return null
  const videoStatus =
    isPlainObject(manifest.videoBackup) && typeof manifest.videoBackup.status === 'string'
      ? manifest.videoBackup.status
      : 'unknown'
  return {
    bvid: manifest.bvid,
    p: manifest.p,
    capturedAt: manifest.capturedAt,
    hash: manifest.contentHash,
    videoBackup: videoStatus,
  }
}

// ---------------------------------------------------------------------------
// HTTP transport adapters
// ---------------------------------------------------------------------------

function statusCodeToCode(status) {
  if (status === 412 || status === 429) return 'BILI_RATE_LIMITED'
  if (status === 403) return 'BILI_BLOCKED'
  if (status === 404) return 'HTTP_404'
  return `HTTP_${status || 'ERROR'}`
}

function normalizeGetterResult(raw) {
  if (raw === undefined || raw === null) {
    return { ok: false, status: 0, code: 'NETWORK_ERROR', message: 'fetch returned nothing' }
  }
  if (typeof raw === 'string') return { ok: true, status: 200, text: raw }
  if (!isPlainObject(raw)) {
    return { ok: false, status: 0, code: 'NETWORK_ERROR', message: 'unsupported fetch result' }
  }
  const status = Number(raw.status) || 0
  let text = ''
  if (typeof raw.text === 'string') text = raw.text
  else if (typeof raw.body === 'string') text = raw.body
  else if (raw.json !== undefined) text = typeof raw.json === 'string' ? raw.json : JSON.stringify(raw.json)
  else if (raw.body !== undefined) text = JSON.stringify(raw.body)
  const ok = typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300
  if (!ok) {
    const code =
      typeof raw.code === 'string' && raw.code ? raw.code : statusCodeToCode(status)
    return {
      ok: false,
      status,
      code,
      message: typeof raw.message === 'string' && raw.message ? raw.message : `HTTP ${status}`,
      text,
    }
  }
  return { ok: true, status: status || 200, text }
}

async function normalizeResponseResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, status: 0, code: 'NETWORK_ERROR', message: 'fetch returned no response' }
  }
  const status = Number(raw.status) || 0
  let text = ''
  try {
    if (typeof raw.text === 'function') text = await raw.text()
    else if (typeof raw.text === 'string') text = raw.text
    else if (raw.body !== undefined) text = typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body)
  } catch (cause) {
    return { ok: false, status, code: 'NETWORK_ERROR', message: messageOf(cause) }
  }
  const ok = typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300
  if (!ok) {
    return {
      ok: false,
      status,
      code: statusCodeToCode(status),
      message: `HTTP ${status}`,
      text: typeof text === 'string' ? text : String(text ?? ''),
    }
  }
  return {
    ok: true,
    status: status || 200,
    text: typeof text === 'string' ? text : String(text ?? ''),
    url: typeof raw.url === 'string' ? raw.url : undefined,
  }
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isBiliHost(url) {
  const host = hostOf(url)
  return (
    host === 'bilibili.com' ||
    host.endsWith('.bilibili.com') ||
    host.endsWith('.hdslb.com') ||
    host.endsWith('.biliapi.net') ||
    host.endsWith('.biliapi.com')
  )
}

function buildTransport(fetchImpl, { userAgent, referer, timeoutMs, getTimeoutMs }) {
  const isGetter = Boolean(
    fetchImpl && typeof fetchImpl === 'object' && typeof fetchImpl.get === 'function',
  )
  const isFn = typeof fetchImpl === 'function'

  async function getText(url, { headers = {}, cookie = '', timeout } = {}) {
    // Resolve the timeout per request: settings can change after the collector
    // was constructed, but a getter must never leak into Number()/setTimeout.
    const rawLimit =
      timeout !== undefined
        ? timeout
        : typeof getTimeoutMs === 'function'
          ? getTimeoutMs()
          : timeoutMs
    const limit = Number(rawLimit)
    if (!isFn && !isGetter) {
      return {
        ok: false,
        status: 0,
        code: 'DEPENDENCY_MISSING',
        message: 'no fetch implementation is available',
        url,
      }
    }
    const mergedHeaders = {
      'User-Agent': userAgent,
      Referer: referer,
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...headers,
    }
    if (cookie && isBiliHost(url)) {
      const hasCookie = Object.keys(mergedHeaders).some((key) => key.toLowerCase() === 'cookie')
      if (!hasCookie) mergedHeaders.Cookie = cookie
    }
    try {
      let result
      if (isGetter) {
        const raw = await withTimeout(
          Promise.resolve().then(() => fetchImpl.get(url, { headers: mergedHeaders, timeoutMs: limit })),
          limit,
          'TIMEOUT',
        )
        result = normalizeGetterResult(raw)
      } else {
        const response = await withTimeout(
          Promise.resolve().then(() =>
            fetchImpl(url, {
              method: 'GET',
              headers: mergedHeaders,
              redirect: 'follow',
              signal: timeoutSignal(limit),
            }),
          ),
          limit,
          'TIMEOUT',
        )
        result = await normalizeResponseResult(response)
      }
      return { ...result, url }
    } catch (cause) {
      const timedOut =
        cause?.timeout === true ||
        cause?.code === 'TIMEOUT' ||
        cause?.name === 'TimeoutError' ||
        cause?.name === 'AbortError'
      return {
        ok: false,
        status: 0,
        code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: messageOf(cause),
        url,
      }
    }
  }

  /** Fetch-compatible adapter for `createBiliClient`. */
  async function clientFetch(url, init = {}) {
    const headers = isPlainObject(init?.headers) ? init.headers : {}
    const result = await getText(url, { headers })
    if (!result.ok && (result.code === 'TIMEOUT' || result.code === 'NETWORK_ERROR')) {
      const error = new Error(result.message || result.code)
      error.code = result.code
      error.name = result.code === 'TIMEOUT' ? 'TimeoutError' : 'Error'
      throw error
    }
    return {
      ok: Boolean(result.ok),
      status: Number(result.status) || 0,
      url: result.url ?? String(url),
      text: async () => (typeof result.text === 'string' ? result.text : ''),
    }
  }

  return { isGetter, isFn, getText, clientFetch }
}

// ---------------------------------------------------------------------------
// Cookie + yt-dlp helpers
// ---------------------------------------------------------------------------

function cookieProviderOf(options, ctx) {
  if (typeof options.cookieProvider === 'function') return options.cookieProvider
  const fromCtx = safeGet(ctx, 'cookieProvider')
  if (typeof fromCtx === 'function') return fromCtx
  const credentials = safeGet(ctx, 'credentials')
  if (credentials && typeof credentials.resolve === 'function') {
    return () => credentials.resolve('BILI_NOTES_BILI_COOKIE')
  }
  return null
}

async function resolveCookie(provider) {
  if (!provider) return { ok: false, reason: 'NO_COOKIE_PROVIDER' }
  try {
    const result = await provider()
    if (typeof result === 'string') {
      const value = result.trim()
      return value ? { ok: true, value } : { ok: false, reason: 'NO_COOKIE' }
    }
    if (isPlainObject(result)) {
      const state = typeof result.state === 'string' ? result.state.toLowerCase() : ''
      if (state && state !== 'configured') {
        return { ok: false, reason: state.toUpperCase() }
      }
      if (typeof result.value === 'string' && result.value.trim()) {
        return { ok: true, value: result.value.trim() }
      }
      if (typeof result.cookie === 'string' && result.cookie.trim() && result.ok !== false) {
        return { ok: true, value: result.cookie.trim() }
      }
      return {
        ok: false,
        reason:
          typeof result.code === 'string' && result.code
            ? result.code
            : state
              ? state.toUpperCase()
              : 'NO_COOKIE',
      }
    }
    return { ok: false, reason: 'NO_COOKIE' }
  } catch (cause) {
    return {
      ok: false,
      reason: typeof cause?.code === 'string' && cause.code ? cause.code : 'COOKIE_ERROR',
    }
  }
}

function normalizeBackupCode(code) {
  const raw = typeof code === 'string' ? code : ''
  if (/RATE.?LIMIT|412|429/i.test(raw)) return 'RATE_LIMITED'
  if (/DEPENDENCY_MISSING/i.test(raw)) return 'DEPENDENCY_MISSING:yt-dlp'
  if (raw === 'VIDEO_BACKUP_FAILED' || raw === 'VIDEO_BACKUP_SOURCE_MISSING' || raw === 'VIDEO_BACKUP_EMPTY' || raw === 'VIDEO_UNAVAILABLE') {
    return raw
  }
  return 'VIDEO_BACKUP_FAILED'
}

function videoFieldsFrom(result) {
  const out = {}
  const source = isPlainObject(result) ? result : {}
  const meta = isPlainObject(source.meta) ? source.meta : isPlainObject(source.info) ? source.info : {}
  const pick = (key) => source[key] ?? meta[key]
  for (const key of ['width', 'height']) {
    const value = Number(pick(key))
    if (Number.isInteger(value) && value > 0) out[key] = value
  }
  const duration = Number(pick('durationSec') ?? pick('duration'))
  if (Number.isFinite(duration) && duration >= 0) out.durationSec = duration
  return out
}

function findDownloadedFile(dir) {
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  let best = null
  for (const name of names) {
    if (name.startsWith('.') || name.endsWith('.part') || name.endsWith('.ytdl')) continue
    if (!VIDEO_EXT_RE.test(name)) continue
    const file = path.join(dir, name)
    try {
      const stats = fs.statSync(file)
      if (!stats.isFile() || stats.size <= 0) continue
      if (!best || stats.size > best.size) best = { file, size: stats.size }
    } catch {
      // best effort: a file that vanished is skipped
    }
  }
  return best ? best.file : null
}

function interpretDownloadResult(result, tempDir) {
  if (result === false) {
    return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: 'yt-dlp 下载失败' }
  }
  if (result === null) {
    return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: 'yt-dlp 没有返回结果' }
  }
  let sourcePath = null
  let extra = {}
  if (typeof result === 'string') {
    sourcePath = result
  } else if (isPlainObject(result)) {
    if (result.ok === false) {
      const rawCode =
        result.rateLimited === true
          ? 'RATE_LIMITED'
          : typeof result.code === 'string'
            ? result.code
            : ''
      return {
        ok: false,
        code: normalizeBackupCode(rawCode),
        message:
          typeof result.message === 'string' && result.message
            ? result.message
            : 'yt-dlp 下载失败',
      }
    }
    sourcePath =
      typeof result.path === 'string'
        ? result.path
        : typeof result.filePath === 'string'
          ? result.filePath
          : typeof result.outputPath === 'string'
            ? result.outputPath
            : typeof result.file === 'string'
              ? result.file
              : null
    extra = videoFieldsFrom(result)
  } else if (result !== undefined) {
    return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: 'yt-dlp 返回了无法识别的结果' }
  }
  if (!sourcePath) sourcePath = findDownloadedFile(tempDir)
  if (!sourcePath) {
    return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: 'yt-dlp 没有产出视频文件' }
  }
  const resolved = path.resolve(sourcePath)
  let stats = null
  try {
    stats = fs.statSync(resolved)
  } catch {
    stats = null
  }
  if (!stats || !stats.isFile()) {
    return {
      ok: false,
      code: 'VIDEO_BACKUP_SOURCE_MISSING',
      message: '下载的视频文件不存在',
    }
  }
  if (stats.size <= 0) {
    return { ok: false, code: 'VIDEO_BACKUP_EMPTY', message: '下载的视频文件为空' }
  }
  return { ok: true, sourcePath: resolved, ...extra }
}

function mapVideoThrown(cause) {
  if (cause?.timeout === true || cause?.code === 'VIDEO_BACKUP_TIMEOUT' || cause?.name === 'TimeoutError' || cause?.name === 'AbortError') {
    return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: `yt-dlp 下载超时：${messageOf(cause)}` }
  }
  const rawCode = typeof cause?.code === 'string' ? cause.code : ''
  if (/ENOENT/i.test(rawCode) || /DEPENDENCY_MISSING/i.test(rawCode)) {
    return { ok: false, code: 'DEPENDENCY_MISSING:yt-dlp', message: messageOf(cause) }
  }
  const code = normalizeBackupCode(rawCode || messageOf(cause))
  return { ok: false, code, message: messageOf(cause) }
}

// ---------------------------------------------------------------------------
// Collector factory
// ---------------------------------------------------------------------------

/**
 * Create a snapshot collector bound to one workspace layout.
 *
 * @param {{
 *   paths?: object, config?: object, ctx?: object, now?: Function,
 *   fetchImpl?: Function|{get: Function}, cookieProvider?: Function,
 *   biliClientFactory?: Function, ytdlp?: any, fetchers?: object,
 * }} [options]
 * @returns {{collectForNote: Function, retryVideoBackup: Function, isAvailable: Function, settings: object}}
 */
export function createSnapshotCollector(options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const paths = opts.paths ?? null
  const config = isPlainObject(opts.config) ? opts.config : {}
  const ctx = isPlainObject(opts.ctx) ? opts.ctx : opts.ctx && typeof opts.ctx === 'object' ? opts.ctx : {}
  const now = opts.now ?? (() => new Date())
  const currentSettings = () => snapshotSettingsOf(config)
  const userAgent =
    typeof config.userAgent === 'string' && config.userAgent.trim()
      ? config.userAgent.trim()
      : DEFAULT_USER_AGENT
  const referer =
    typeof config.referer === 'string' && config.referer.trim()
      ? config.referer.trim()
      : DEFAULT_REFERER
  const fetchImpl = opts.fetchImpl ?? safeGet(ctx, 'fetch') ?? globalThis.fetch
  const transport = buildTransport(fetchImpl, {
    userAgent,
    referer,
    timeoutMs: snapshotSettingsOf(config).timeoutMs,
    getTimeoutMs: () => currentSettings().timeoutMs,
  })
  const fetchers = isPlainObject(opts.fetchers) ? opts.fetchers : {}
  const hasAnyFetcher = Object.values(fetchers).some((value) => typeof value === 'function')
  const cookieProvider = cookieProviderOf(opts, ctx)
  const biliClientFactory =
    typeof opts.biliClientFactory === 'function' ? opts.biliClientFactory : createBiliClient
  const ytdlpOption = opts.ytdlp !== undefined ? opts.ytdlp : safeGet(ctx, 'ytdlp')
  const cliDownloader =
    opts.cliDownloader === false
      ? null
      : typeof opts.cliDownloader === 'function'
        ? opts.cliDownloader
        : createYtdlpCliDownloader()

  let cachedManifest = null

  function isAvailable() {
    return Boolean(paths) && (transport.isFn || transport.isGetter || hasAnyFetcher)
  }

  function makeClient(cookie = '') {
    return biliClientFactory({
      fetchImpl: transport.clientFetch,
      now,
      userAgent,
      referer,
      cookie,
      timeoutMs: currentSettings().timeoutMs,
      maxRetries: 0,
    })
  }

  function failureSummary(code, message, extra = {}) {
    return {
      ok: false,
      status: 'failed',
      code,
      message,
      warnings: [code],
      counts: {},
      videoBackup: { status: 'unknown' },
      ...extra,
    }
  }

  async function obtainVideoBackup({
    url,
    bvid,
    p,
    backupInput,
    tempDir,
    capturedAtIso,
    trigger,
  }) {
    const warnings = []
    const overridePath =
      isPlainObject(backupInput) &&
      typeof backupInput.sourcePath === 'string' &&
      backupInput.sourcePath.trim()
        ? path.resolve(backupInput.sourcePath.trim())
        : null
    if (overridePath) {
      if (!fs.existsSync(overridePath)) {
        return {
          ok: false,
          code: 'VIDEO_BACKUP_SOURCE_MISSING',
          message: 'video backup source file does not exist',
          warnings,
        }
      }
      return {
        ok: true,
        sourcePath: overridePath,
        ...videoFieldsFrom(backupInput),
        ...(typeof backupInput.sourceUrlAtCapture === 'string' && backupInput.sourceUrlAtCapture
          ? { sourceUrlAtCapture: backupInput.sourceUrlAtCapture }
          : {}),
        warnings,
      }
    }
    const liveSettings = currentSettings()
    const format = {
      maxHeight: liveSettings.videoMaxHeight,
      maxBitrateKbps: liveSettings.videoBitrateKbps,
    }
    if (typeof fetchers.videoBackup === 'function') {
      try {
        const result = await withTimeout(
          Promise.resolve().then(() =>
            fetchers.videoBackup({
              url,
              bvid,
              p,
              tempDir,
              outDir: tempDir,
              format,
              capturedAt: capturedAtIso,
              trigger,
            }),
          ),
          liveSettings.videoDownloadTimeoutMs,
          'VIDEO_BACKUP_TIMEOUT',
        )
        return { ...interpretDownloadResult(result, tempDir), warnings }
      } catch (cause) {
        return { ...mapVideoThrown(cause), warnings }
      }
    }
    const ytdlp = fetchers.videoBackup === false ? null : ytdlpOption
    let downloader = null
    if (typeof ytdlp === 'function') {
      downloader = (params) => ytdlp(params)
    } else if (ytdlp && typeof ytdlp === 'object') {
      if (typeof ytdlp.download === 'function') downloader = (params) => ytdlp.download(params)
      else if (typeof ytdlp.run === 'function') downloader = (params) => ytdlp.run(params)
    }
    if (!downloader && fetchers.videoBackup !== false && opts.ytdlp !== false && cliDownloader) {
      // The desktop profile exposes yt-dlp on PATH but not always as a host
      // service. Use the installed binary directly; the collector still
      // validates the resulting file and reports real failures honestly.
      downloader = (params) =>
        cliDownloader({ ...params, timeoutMs: liveSettings.videoDownloadTimeoutMs })
    }
    if (!downloader) {
      return {
        ok: false,
        code: 'DEPENDENCY_MISSING:yt-dlp',
        message: '宿主没有可用的 yt-dlp 服务，未备份低清原片',
        warnings,
      }
    }
    try {
      fs.mkdirSync(tempDir, { recursive: true })
    } catch (cause) {
      return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: messageOf(cause), warnings }
    }
    try {
      const result = await withTimeout(
        Promise.resolve().then(() =>
          downloader({
            url,
            outDir: tempDir,
            format,
          }),
        ),
        liveSettings.videoDownloadTimeoutMs,
        'VIDEO_BACKUP_TIMEOUT',
      )
      return { ...interpretDownloadResult(result, tempDir), warnings }
    } catch (cause) {
      return { ...mapVideoThrown(cause), warnings }
    }
  }

  function backupEnabledFor(input, backupInput) {
    if (input.includeVideo === false || input.videoBackup === false) return false
    if (
      input.includeVideo === true ||
      (isPlainObject(backupInput) && typeof backupInput.sourcePath === 'string' && backupInput.sourcePath.trim()) ||
      typeof fetchers.videoBackup === 'function'
    ) {
      return true
    }
    return currentSettings().videoBackup !== false
  }

  function cleanupTemp(tempDir) {
    if (!tempDir) return
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // Temporary download cleanup is best effort.
    }
  }

  function summarizeWritten(written, warnings, extra = {}) {
    const manifest = written.manifest
    const complete = isPlainObject(manifest.complete) ? manifest.complete : {}
    const sections = ['html', 'subtitles', 'danmaku', 'hotComments']
    const done = sections.filter((key) => complete[key] === true).length
    const status = done === sections.length ? 'ok' : 'partial'
    const videoBackup = isPlainObject(manifest.videoBackup) ? { ...manifest.videoBackup } : { status: 'unknown' }
    const message =
      extra.videoBackupMessage && videoBackup.status === 'failed' && !videoBackup.message
        ? extra.videoBackupMessage
        : undefined
    return {
      ok: true,
      status,
      dir: written.dir,
      capturedAt: manifest.capturedAt,
      bvid: manifest.bvid,
      p: manifest.p,
      hash: manifest.contentHash,
      manifest,
      counts: manifest.counts,
      videoBackup: message ? { ...videoBackup, message } : videoBackup,
      warnings,
      bytes: written.bytes,
      ...(manifest.htmlSanitized ? { htmlSanitized: manifest.htmlSanitized } : {}),
    }
  }

  async function fetchSubtitlesSection({ bvid, cid, getClient }) {
    if (!cid) return { ok: false, code: 'NO_CID', warning: 'SUBTITLES_FAILED:NO_CID', lines: [] }
    try {
      const result =
        typeof fetchers.subtitles === 'function'
          ? await fetchers.subtitles({ bvid, cid, client: getClient() })
          : await fetchSubtitles(getClient(), { bvid, cid })
      if (result && result.ok !== false) {
        const lines = Array.isArray(result.lines)
          ? result.lines
          : Array.isArray(result.subtitles)
            ? result.subtitles
            : Array.isArray(result.items)
              ? result.items
              : []
        if (lines.length > 0) {
          const provenance =
            typeof result.provenance === 'string' && result.provenance ? result.provenance : undefined
          return { ok: true, payload: { lines, ...(provenance ? { provenance } : {}) }, lines }
        }
        // Interface succeeded with no subtitle track: honest empty, not a network failure.
        return { ok: true, empty: true, payload: null, lines: [], warning: 'SUBTITLES_FAILED:EMPTY' }
      }
      return { ok: false, code: result?.code ?? 'UNKNOWN', lines: [], warning: `SUBTITLES_FAILED:${result?.code ?? 'UNKNOWN'}` }
    } catch (cause) {
      const code = cause?.code ?? 'EXCEPTION'
      return {
        ok: false,
        code,
        message: messageOf(cause),
        lines: [],
        warning: `SUBTITLES_FAILED:${code}`,
      }
    }
  }

  async function fetchHotCommentsSection({ aid, getClient, settings, limit }) {
    if (!aid) return { ok: false, code: 'NO_AID', warning: 'HOT_COMMENTS_FAILED:NO_AID', items: [] }
    try {
      const result =
        typeof fetchers.hotComments === 'function'
          ? await fetchers.hotComments({
              aid,
              client: getClient(),
              limit,
              replies: true,
              maxRequests: settings.hotCommentsMaxRequests,
            })
          : await fetchHotComments(getClient(), {
              aid,
              limit,
              replies: true,
              ...(settings.hotCommentsMaxRequests ? { maxRequests: settings.hotCommentsMaxRequests } : {}),
            })
      if (result && result.ok !== false) {
        const items = Array.isArray(result.items) ? result.items : Array.isArray(result) ? result : []
        return {
          ok: true,
          items,
          warnings: Array.isArray(result.warnings) ? result.warnings.filter((w) => typeof w === 'string' && w) : [],
          truncated: result.truncated === true,
        }
      }
      return { ok: false, code: result?.code ?? 'UNKNOWN', items: [], warning: `HOT_COMMENTS_FAILED:${result?.code ?? 'UNKNOWN'}` }
    } catch (cause) {
      const code = cause?.code ?? 'EXCEPTION'
      return {
        ok: false,
        code,
        message: messageOf(cause),
        items: [],
        warning: `HOT_COMMENTS_FAILED:${code}`,
      }
    }
  }

  /**
   * Lightweight probe (B2): fetches subtitles and hot comments only — never
   * downloads video, never fetches page.html, never writes to disk.
   */
  async function probeForReuse({ bvid, p = 1, note = null, aid: aidArg, cid: cidArg, signal } = {}) {
    const settings = currentSettings()
    if (signal?.aborted) return { ok: false, code: 'ABORTED', message: 'probe aborted' }
    if (!paths || typeof paths !== 'object') {
      return { ok: false, code: 'SNAPSHOT_PATHS_MISSING', message: 'snapshot collector needs resolved paths' }
    }
    if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
      return { ok: false, code: 'INVALID_BVID', message: 'bvid must look like BV + 10 chars' }
    }
    const source = isPlainObject(note?.source) ? note.source : {}
    let aid = positiveInt(aidArg) ?? positiveInt(source.aid)
    let cid = positiveInt(cidArg) ?? positiveInt(source.cid)

    const cookie = await resolveCookie(cookieProvider)
    if (!cookie.ok && !hasAnyFetcher) {
      return { ok: false, code: 'SNAPSHOT_SKIPPED', message: cookie.reason || 'NO_COOKIE' }
    }
    const client = makeClient(cookie.ok ? cookie.value : '')
    const getClient = () => client

    if ((!aid || !cid) && (typeof fetchers.meta === 'function' || transport.isFn || transport.isGetter)) {
      try {
        const result = await withTimeout(
          Promise.resolve(
            typeof fetchers.meta === 'function'
              ? fetchers.meta({ bvid, aid, p, client })
              : fetchVideoMeta(client, { bvid, ...(aid ? { aid } : {}), part: p }),
          ),
          settings.timeoutMs,
          'PROBE_TIMEOUT',
        )
        if (result && result.ok !== false) {
          const fetched = isPlainObject(result.video) ? result.video : isPlainObject(result.meta) ? result.meta : result
          if (isPlainObject(fetched)) {
            aid = positiveInt(fetched.aid) ?? aid
            cid = positiveInt(fetched.cid) ?? cid
          }
        }
      } catch {
        // Subtitle/hot-comment steps below report missing ids honestly.
      }
    }
    if (!cid) return { ok: false, code: 'PROBE_SUBTITLE_NO_CID', message: 'probe needs cid to fetch subtitles' }
    if (!aid) return { ok: false, code: 'PROBE_HOT_COMMENTS_NO_AID', message: 'probe needs aid to fetch hot comments' }

    let subProbe
    try {
      subProbe = await withTimeout(
        fetchSubtitlesSection({ bvid, cid, getClient }),
        settings.timeoutMs,
        'PROBE_TIMEOUT',
      )
    } catch (cause) {
      return { ok: false, code: cause?.code ?? 'SUBTITLES_PROBE_FAILED', message: messageOf(cause) }
    }
    if (!subProbe.ok) {
      return { ok: false, code: subProbe.code || 'SUBTITLES_PROBE_FAILED', message: subProbe.message || `字幕探测失败（${subProbe.code || 'UNKNOWN'}）` }
    }

    let hotProbe
    try {
      hotProbe = await withTimeout(
        fetchHotCommentsSection({ aid, getClient, settings, limit: settings.hotCommentsLimit }),
        settings.timeoutMs,
        'PROBE_TIMEOUT',
      )
    } catch (cause) {
      return { ok: false, code: cause?.code ?? 'HOT_COMMENTS_PROBE_FAILED', message: messageOf(cause) }
    }
    if (!hotProbe.ok) {
      return { ok: false, code: hotProbe.code || 'HOT_COMMENTS_PROBE_FAILED', message: hotProbe.message || `热评探测失败（${hotProbe.code || 'UNKNOWN'}）` }
    }

    const subtitlesLines = subProbe.lines
    const hotCommentItems = normalizeProbeHotItems(hotProbe.items)
    const probeHash = computeCaptureProbeHash({ bvid, p, subtitlesLines, hotCommentItems })
    return {
      ok: true,
      probeHash,
      subtitlesLines,
      hotCommentItems,
      subtitleCount: subtitlesLines.length,
      commentCount: hotCommentItems.length,
      probedAt: isoNowOf(now),
    }
  }

  function reuseSummaryOf(existing, { warnings, probeHash, probeCode }) {
    const manifest = existing.manifest
    const files = isPlainObject(manifest.files) ? manifest.files : {}
    const bytes = {
      html: files['page.html']?.bytes ?? 0,
      video: Object.entries(files)
        .filter(([name]) => isVideoBackupFile(name))
        .reduce((sum, [, entry]) => sum + (entry?.bytes ?? 0), 0),
      total: Object.values(files).reduce((sum, entry) => sum + (entry?.bytes ?? 0), 0),
    }
    return {
      ok: true,
      status: 'reused',
      dir: existing.dir,
      capturedAt: manifest.capturedAt,
      bvid: manifest.bvid,
      p: manifest.p,
      hash: manifest.contentHash,
      manifest,
      counts: manifest.counts,
      videoBackup: isPlainObject(manifest.videoBackup) ? { ...manifest.videoBackup } : { status: 'unknown' },
      bytes,
      warnings,
      reusedCapture: true,
      probeHash: probeHash ?? null,
      ...(probeCode ? { probeCode } : {}),
      ...(manifest.htmlSanitized ? { htmlSanitized: manifest.htmlSanitized } : {}),
    }
  }

  /**
   * B2 TTL-bounded capture reuse. Reuse paths never download video, never touch
   * videoBackup fetcher and never rewrite manifest.json.
   */
  async function collectForNoteWithReuse(input = {}) {
    const args = isPlainObject(input) ? input : {}
    const withReuse = (result, reused, reason) =>
      isPlainObject(result) ? { ...result, reusedCapture: reused, reuseReason: reason } : result

    const refresh = args.refresh === true || args.forceRefresh === true
    const reuseEnabled = args.reuseEnabled !== false
    if (!reuseEnabled || refresh) {
      const result = await collectForNote(args)
      return withReuse(result, false, refresh ? 'refresh' : 'reuse_disabled')
    }

    const source = isPlainObject(args.note?.source) ? args.note.source : {}
    const bvid =
      typeof source.bvid === 'string' && source.bvid.trim()
        ? source.bvid.trim()
        : typeof args.bvid === 'string'
          ? args.bvid.trim()
          : ''
    const p = positiveInt(source.part ?? source.p ?? args.p ?? 1) ?? 1
    if (!BVID_RE.test(bvid)) {
      const result = await collectForNote(args)
      return withReuse(result, false, 'no_existing_capture')
    }

    const existing = findLatestCaptureManifest(paths, bvid, p)
    if (!existing.ok) {
      const result = await collectForNote(args)
      return withReuse(result, false, 'no_existing_capture')
    }
    const rawTtl = Number(args.ttlMs ?? currentSettings().reuseTtlMs ?? DEFAULT_SNAPSHOT_REUSE_TTL_MS)
    const ttlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : DEFAULT_SNAPSHOT_REUSE_TTL_MS
    if (!Number.isFinite(existing.ageMs) || existing.ageMs > ttlMs) {
      const result = await collectForNote(args)
      return withReuse(result, false, 'ttl_expired')
    }

    let probe
    try {
      probe = await probeForReuse({
        bvid,
        p,
        note: args.note,
        aid: args.aid,
        cid: args.cid,
        signal: args.signal,
      })
    } catch (cause) {
      probe = { ok: false, code: typeof cause?.code === 'string' ? cause.code : 'PROBE_EXCEPTION' }
    }

    if (probe && probe.ok && probe.probeHash) {
      const existingHash = readCaptureProbeHash(paths, existing.manifest)
      if (existingHash && existingHash === probe.probeHash) {
        cachedManifest = existing.manifest
        return {
          ...reuseSummaryOf(existing, { warnings: [], probeHash: probe.probeHash }),
          reuseReason: 'probe_match',
        }
      }
      const result = await collectForNote(args)
      return withReuse(result, false, 'probe_mismatch')
    }

    // Bounded fallback on probe network failure:
    // - only within reuse TTL (checked above);
    // - explicitly flagged via warnings:['SNAPSHOT_PROBE_UNAVAILABLE_REUSED'];
    // - bypassed whenever caller passes refresh/forceRefresh/reuseEnabled:false.
    // Can be removed once probe availability is guaranteed (e.g. offline mode).
    cachedManifest = existing.manifest
    return {
      ...reuseSummaryOf(existing, {
        warnings: ['SNAPSHOT_PROBE_UNAVAILABLE_REUSED'],
        probeHash: null,
        probeCode: probe?.code ?? 'PROBE_FAILED',
      }),
      reuseReason: 'probe_unavailable_fallback',
    }
  }

  async function collectImpl(input = {}) {
    const args = isPlainObject(input) ? input : {}
    const settings = currentSettings()
    if (!paths || typeof paths !== 'object') {
      return failureSummary('SNAPSHOT_PATHS_MISSING', 'snapshot collector needs resolved paths')
    }
    const note = isPlainObject(args.note) ? args.note : null
    const source = isPlainObject(note?.source) ? note.source : {}
    const bvid =
      typeof args.bvid === 'string' && args.bvid.trim()
        ? args.bvid.trim()
        : typeof source.bvid === 'string'
          ? source.bvid.trim()
          : ''
    if (!BVID_RE.test(bvid)) {
      return failureSummary('INVALID_BVID', 'bvid must look like BV + 10 chars')
    }
    const rawP = args.p ?? note?.snapshot?.p ?? parsePart(source.url) ?? 1
    const p = positiveInt(rawP)
    if (!p || p > 99999) {
      return failureSummary('INVALID_SNAPSHOT_PAGE', 'snapshot page p must be a positive integer')
    }
    const nowIso = isoNowOf(now)
    const captured = resolveCapturedAt(args.capturedAt, nowIso)
    if (!captured.ok) {
      return failureSummary('INVALID_CAPTURED_AT', 'capturedAt must be a valid timestamp')
    }
    const capturedAtIso = captured.value
    let files
    try {
      files = snapshotCaptureFiles(paths, bvid, p, capturedAtIso)
    } catch (cause) {
      return failureSummary(
        typeof cause?.code === 'string' ? cause.code : 'INVALID_SNAPSHOT_PARAM',
        messageOf(cause),
      )
    }

    const cookie = await resolveCookie(cookieProvider)
    if (!cookie.ok && !hasAnyFetcher) {
      const reason = cookie.reason || 'NO_COOKIE'
      return {
        ok: false,
        status: 'skipped',
        code: 'SNAPSHOT_SKIPPED',
        reason,
        bvid,
        p,
        warnings: [`SNAPSHOT_SKIPPED:${reason}`],
        counts: {},
        videoBackup: { status: 'off' },
      }
    }
    if (!transport.isFn && !transport.isGetter && !hasAnyFetcher) {
      return {
        ok: false,
        status: 'skipped',
        code: 'SNAPSHOT_SKIPPED',
        reason: 'NO_FETCH',
        bvid,
        p,
        warnings: ['SNAPSHOT_SKIPPED:NO_FETCH'],
        counts: {},
        videoBackup: { status: 'off' },
      }
    }
    const cookieValue = cookie.ok ? cookie.value : ''

    const warnings = []
    let client = null
    const getClient = () => {
      if (!client) client = makeClient(cookieValue)
      return client
    }

    // 1. Metadata (reuse note.source; fetch only when id fields are missing).
    const video = {
      bvid,
      aid: positiveInt(source.aid),
      cid: positiveInt(source.cid),
      title: typeof source.title === 'string' ? source.title : '',
      owner: typeof source.owner === 'string' ? source.owner : '',
      durationSec:
        Number.isFinite(Number(source.durationSec)) && Number(source.durationSec) >= 0
          ? Number(source.durationSec)
          : null,
      part: p,
      url: canonicalVideoUrl(bvid, { part: p }),
    }
    let metaFetched = false
    if (typeof fetchers.meta === 'function' || !video.aid || !video.cid || !video.title) {
      try {
        const result =
          typeof fetchers.meta === 'function'
            ? await fetchers.meta({ bvid, aid: video.aid, p, client: getClient() })
            : await fetchVideoMeta(getClient(), { bvid, ...(video.aid ? { aid: video.aid } : {}), part: p })
        if (result && result.ok !== false) {
          const fetched = isPlainObject(result.video) ? result.video : isPlainObject(result.meta) ? result.meta : result
          if (isPlainObject(fetched)) {
            video.aid = positiveInt(fetched.aid) ?? video.aid
            video.cid = positiveInt(fetched.cid) ?? video.cid
            video.title =
              typeof fetched.title === 'string' && fetched.title ? fetched.title : video.title
            video.owner =
              typeof fetched.owner === 'string' && fetched.owner ? fetched.owner : video.owner
            if (
              Number.isFinite(Number(fetched.durationSec)) &&
              Number(fetched.durationSec) >= 0
            ) {
              video.durationSec = Number(fetched.durationSec)
            }
            if (typeof fetched.url === 'string' && fetched.url) video.url = fetched.url
            metaFetched = true
          }
        } else {
          addWarning(warnings, `META_FETCH_FAILED:${result?.code ?? 'UNKNOWN'}`)
        }
      } catch (cause) {
        addWarning(warnings, `META_FETCH_FAILED:${cause?.code ?? 'EXCEPTION'}`)
      }
    }
    const aid = video.aid
    const cid = video.cid
    const watchUrl = canonicalVideoUrl(bvid, { part: p })
    video.url = watchUrl

    // 2. Original page HTML (sanitized by writeSnapshotFiles, never here).
    let htmlText = null
    let htmlSecurity = null
    let htmlError = null
    try {
      const result =
        typeof fetchers.html === 'function'
          ? await fetchers.html({ bvid, p, url: watchUrl, cookie: cookieValue, httpGet: transport.getText })
          : await transport.getText(watchUrl, {
              headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
              cookie: cookieValue,
            })
      if (result?.ok) {
        const text = typeof result.text === 'string' ? result.text : ''
        const bytes = Buffer.byteLength(text, 'utf8')
        if (bytes > settings.htmlMaxBytes) {
          htmlError = 'HTML_TOO_LARGE'
        } else if (!text) {
          htmlError = 'HTML_EMPTY'
        } else {
          htmlText = text
          htmlSecurity = htmlSecurityReport(text)
        }
      } else {
        htmlError = result?.code ?? 'HTML_FETCH_FAILED'
      }
    } catch (cause) {
      htmlError = cause?.code ?? 'HTML_FETCH_EXCEPTION'
    }
    if (htmlError) addWarning(warnings, `HTML_FETCH_FAILED:${htmlError}`)

    // 3. Subtitles (AI transcripts keep their provenance).
    const subtitleFetch = await fetchSubtitlesSection({ bvid, cid, getClient })
    const subtitlesPayload = subtitleFetch.ok ? subtitleFetch.payload : null
    if (subtitleFetch.warning) addWarning(warnings, subtitleFetch.warning)

    // 4. Danmaku (existing MAX_DANMAKU cap; counts report what was stored).
    let danmakuRows = null
    if (cid) {
      try {
        const result =
          typeof fetchers.danmaku === 'function'
            ? await fetchers.danmaku({ cid, client: getClient(), limit: settings.danmakuLimit })
            : await fetchDanmaku(getClient(), { cid, limit: settings.danmakuLimit })
        if (result && result.ok !== false) {
          const rows = Array.isArray(result.rows) ? result.rows : Array.isArray(result.items) ? result.items : []
          danmakuRows = rows
          if (result.truncated === true) addWarning(warnings, 'DANMAKU_TRUNCATED')
        } else {
          addWarning(warnings, `DANMAKU_FAILED:${result?.code ?? 'UNKNOWN'}`)
        }
      } catch (cause) {
        addWarning(warnings, `DANMAKU_FAILED:${cause?.code ?? 'EXCEPTION'}`)
      }
    } else {
      addWarning(warnings, 'DANMAKU_FAILED:NO_CID')
    }

    // 5. Hot comments: top N (default 100, max 100) + every sub-reply.
    const hotFetch = await fetchHotCommentsSection({ aid, getClient, settings, limit: settings.hotCommentsLimit })
    const hotItems = hotFetch.ok ? hotFetch.items : null
    if (hotFetch.warning) addWarning(warnings, hotFetch.warning)
    for (const warning of hotFetch.warnings || []) addWarning(warnings, warning)
    if (hotFetch.truncated) addWarning(warnings, 'HOT_COMMENTS_TRUNCATED')

    // 6. Low-res video backup (single copy, D8), failure never blocks.
    const backupInput = isPlainObject(args.videoBackup) ? args.videoBackup : null
    const onDemandSkip =
      settings.videoBackupMode === 'on-demand' &&
      args.includeVideo !== true &&
      args.forceVideoBackup !== true
    const wantBackup = !onDemandSkip && backupEnabledFor(args, backupInput)
    const tempDir = path.join(files.dir, '.video-tmp')
    const videoRelPath = videoBackupRelPathFor(settings.videoMaxHeight)
    let videoBackupArg
    let videoBackupMessage
    if (onDemandSkip) {
      videoBackupArg = { status: 'off', code: 'VIDEO_BACKUP_ON_DEMAND' }
    } else if (!wantBackup) {
      videoBackupArg = { status: 'off' }
    } else {
      const backup = await obtainVideoBackup({
        url: watchUrl,
        bvid,
        p,
        backupInput,
        tempDir,
        capturedAtIso,
        trigger: args.reason === 'refresh' ? 'refresh' : 'collect',
      })
      if (backup.ok) {
        videoBackupArg = {
          status: 'ok',
          path: videoRelPath,
          sourcePath: backup.sourcePath,
          sourceUrlAtCapture: backup.sourceUrlAtCapture ?? watchUrl,
          capturedAt: capturedAtIso,
          ...(backup.width ? { width: backup.width } : {}),
          ...(backup.height ? { height: backup.height } : {}),
          ...(backup.durationSec !== undefined ? { durationSec: backup.durationSec } : {}),
        }
      } else {
        videoBackupArg = { status: 'failed', code: backup.code ?? 'VIDEO_BACKUP_FAILED' }
        videoBackupMessage = backup.message
        addWarning(warnings, `VIDEO_BACKUP_FAILED:${backup.code ?? 'VIDEO_BACKUP_FAILED'}`)
      }
    }

    // 7. meta.json content (never contains a cookie or credential).
    const meta = {
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      bvid,
      p,
      capturedAt: capturedAtIso,
      fetchedAt: nowIso,
      url: watchUrl,
      title: video.title,
      owner: video.owner,
      durationSec: video.durationSec,
      video: {
        bvid,
        aid: video.aid ?? null,
        cid: video.cid ?? null,
        title: video.title,
        owner: video.owner,
        durationSec: video.durationSec,
        part: p,
        url: watchUrl,
        metaFetched,
      },
      source: pickSourceFields(source),
      htmlSecurity,
      integrity: {
        meta: true,
        html: Boolean(htmlText),
        subtitles: Boolean(subtitlesPayload),
        danmaku: Array.isArray(danmakuRows),
        hotComments: Array.isArray(hotItems),
        videoBackup: videoBackupArg.status,
      },
      ...(typeof args.reason === 'string' && args.reason ? { reason: args.reason.slice(0, 60) } : {}),
    }

    let written
    try {
      written = writeSnapshotFiles(paths, {
        bvid,
        p,
        capturedAt: capturedAtIso,
        meta,
        ...(htmlText ? { html: htmlText } : {}),
        ...(subtitlesPayload ? { subtitles: subtitlesPayload } : {}),
        ...(Array.isArray(danmakuRows) ? { danmaku: danmakuRows } : {}),
        ...(Array.isArray(hotItems) ? { hotComments: hotItems } : {}),
        videoBackup: videoBackupArg,
        now: nowIso,
      })
    } finally {
      cleanupTemp(tempDir)
    }
    if (!written || written.ok === false) {
      const code = written?.code ?? 'SNAPSHOT_WRITE_FAILED'
      addWarning(warnings, `SNAPSHOT_WRITE_FAILED:${code}`)
      return {
        ok: false,
        status: 'failed',
        code,
        message: written?.message ?? 'snapshot could not be written',
        warnings,
        counts: {},
        videoBackup: {
          status: videoBackupArg.status,
          ...(videoBackupArg.code ? { code: videoBackupArg.code } : {}),
          ...(videoBackupMessage ? { message: videoBackupMessage } : {}),
        },
      }
    }
    const manifest = written.manifest
    if (manifest.videoBackup?.status === 'failed') {
      const code = manifest.videoBackup.code ?? 'VIDEO_BACKUP_FAILED'
      addWarning(warnings, `VIDEO_BACKUP_FAILED:${code}`)
      if (!videoBackupMessage) videoBackupMessage = '低清原片备份失败'
    }
    cachedManifest = manifest
    return summarizeWritten(written, warnings, { videoBackupMessage })
  }

  async function collectForNote(input = {}) {
    try {
      return await collectImpl(input)
    } catch (cause) {
      return failureSummary(
        typeof cause?.code === 'string' ? cause.code : 'SNAPSHOT_FAILED',
        messageOf(cause),
      )
    }
  }

  /**
   * Retry only the low-res video backup of an existing capture; never refetches
   * HTML, subtitles, danmaku or comments.
   */
  async function retryVideoBackup(input = {}) {
    try {
      const args = isPlainObject(input) ? input : {}
      if (!paths || typeof paths !== 'object') {
        return failureSummary('SNAPSHOT_PATHS_MISSING', 'snapshot collector needs resolved paths')
      }
      const note = isPlainObject(args.note) ? args.note : null
      const source = isPlainObject(note?.source) ? note.source : {}
      const bvid =
        typeof args.bvid === 'string' && args.bvid.trim()
          ? args.bvid.trim()
          : typeof source.bvid === 'string'
            ? source.bvid.trim()
            : ''
      if (!BVID_RE.test(bvid)) {
        return failureSummary('INVALID_BVID', 'bvid must look like BV + 10 chars')
      }
      const p = positiveInt(args.p ?? note?.snapshot?.p ?? parsePart(source.url) ?? 1)
      if (!p || p > 99999) {
        return failureSummary('INVALID_SNAPSHOT_PAGE', 'snapshot page p must be a positive integer')
      }
      const ref = { bvid, p }
      if (args.capturedAt) {
        const captured = resolveCapturedAt(args.capturedAt, '')
        if (!captured.ok) return failureSummary('INVALID_CAPTURED_AT', 'capturedAt must be a valid timestamp')
        ref.capturedAt = captured.value
      } else if (typeof note?.snapshot?.capturedAt === 'string' && note.snapshot.capturedAt) {
        ref.capturedAt = note.snapshot.capturedAt
      }
      const read = readSnapshotManifest(paths, ref)
      if (!read.ok) {
        return {
          ok: false,
          status: read.code === 'SNAPSHOT_NOT_FOUND' ? 'not_found' : 'failed',
          code: read.code,
          message: read.message,
          warnings: [read.code],
          counts: {},
          videoBackup: { status: 'unknown' },
        }
      }
      const manifest = read.manifest
      const dir = read.dir
      const existingVideo =
        manifest.videoBackup?.status === 'ok' && findSnapshotVideoBackup(dir, manifest)
          ? manifest.videoBackup
          : null
      const backupInput = isPlainObject(args.videoBackup) ? args.videoBackup : null
      const wantBackup =
        args.includeVideo === false || args.videoBackup === false
          ? false
          : args.includeVideo === true ||
            (backupInput && typeof backupInput.sourcePath === 'string') ||
            typeof fetchers.videoBackup === 'function' ||
            currentSettings().videoBackup !== false
      const nowIso = isoNowOf(now)
      if (!wantBackup) {
        return {
          ok: true,
          status: 'ok',
          dir,
          capturedAt: manifest.capturedAt,
          bvid: manifest.bvid,
          p: manifest.p,
          hash: manifest.contentHash,
          manifest,
          counts: manifest.counts,
          videoBackup: { status: 'off' },
          warnings: [],
        }
      }
      const tempDir = path.join(dir, '.video-tmp')
      const watchUrl = canonicalVideoUrl(bvid, { part: p })
      const backup = await obtainVideoBackup({
        url: watchUrl,
        bvid,
        p,
        backupInput,
        tempDir,
        capturedAtIso: manifest.capturedAt,
        trigger: 'retry',
      })
      try {
        if (!backup.ok) {
          const code = backup.code ?? 'VIDEO_BACKUP_FAILED'
          return {
            ok: false,
            status: 'failed',
            code,
            message: backup.message ?? '低清原片备份失败',
            dir,
            capturedAt: manifest.capturedAt,
            bvid: manifest.bvid,
            p: manifest.p,
            manifest: existingVideo ? manifest : rebuildManifestWithVideo(paths, manifest, read.dir, null, nowIso),
            counts: manifest.counts,
            videoBackup: { status: 'failed', code, ...(backup.message ? { message: backup.message } : {}) },
            warnings: [`VIDEO_BACKUP_FAILED:${code}`],
          }
        }
        const targetRelPath = videoBackupRelPathFor(currentSettings().videoMaxHeight)
        const target = path.join(dir, ...targetRelPath.split('/'))
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true })
          const temporary = path.join(
            path.dirname(target),
            `.${path.basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
          )
          fs.copyFileSync(backup.sourcePath, temporary)
          fs.renameSync(temporary, target)
        } catch (cause) {
          return {
            ok: false,
            status: 'failed',
            code: 'VIDEO_BACKUP_FAILED',
            message: messageOf(cause),
            dir,
            capturedAt: manifest.capturedAt,
            bvid: manifest.bvid,
            p: manifest.p,
            manifest: existingVideo ? manifest : rebuildManifestWithVideo(paths, manifest, read.dir, null, nowIso),
            counts: manifest.counts,
            videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED', message: messageOf(cause) },
            warnings: ['VIDEO_BACKUP_FAILED:VIDEO_BACKUP_FAILED'],
          }
        }
        const bytes = fs.statSync(target).size
        if (bytes <= 0) {
          try {
            fs.rmSync(target, { force: true })
          } catch {
            // best effort
          }
          return {
            ok: false,
            status: 'failed',
            code: 'VIDEO_BACKUP_EMPTY',
            message: 'video backup file is empty',
            dir,
            capturedAt: manifest.capturedAt,
            bvid: manifest.bvid,
            p: manifest.p,
            manifest: existingVideo ? manifest : rebuildManifestWithVideo(paths, manifest, read.dir, null, nowIso),
            counts: manifest.counts,
            videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_EMPTY' },
            warnings: ['VIDEO_BACKUP_FAILED:VIDEO_BACKUP_EMPTY'],
          }
        }
        const digest = sha256(fs.readFileSync(target))
        // A successful retry may switch quality; keep only one backup copy.
        try {
          const videoDir = path.dirname(target)
          for (const name of fs.readdirSync(videoDir)) {
            if (name === path.basename(target)) continue
            if (!/^backup-[0-9]{3,4}p\.mp4$/.test(name)) continue
            const stale = path.join(videoDir, name)
            try {
              if (fs.lstatSync(stale).isFile()) fs.rmSync(stale, { force: true })
            } catch {
              // best effort cleanup of an older quality backup
            }
          }
        } catch {
          // best effort cleanup of an older quality backup
        }
        const nextVideo = {
          status: 'ok',
          path: targetRelPath,
          bytes,
          sha256: digest,
          sourceUrlAtCapture: backup.sourceUrlAtCapture ?? watchUrl,
          capturedAt: nowIso,
          ...(backup.width ? { width: backup.width } : {}),
          ...(backup.height ? { height: backup.height } : {}),
          ...(backup.durationSec !== undefined ? { durationSec: backup.durationSec } : {}),
        }
        const rebuilt = rebuildManifestWithVideo(paths, manifest, read.dir, nextVideo, nowIso)
        if (!rebuilt || rebuilt.ok === false) {
          return {
            ok: false,
            status: 'failed',
            code: rebuilt?.code ?? 'MANIFEST_INVALID',
            message: rebuilt?.message ?? 'manifest could not be updated',
            dir,
            capturedAt: manifest.capturedAt,
            bvid: manifest.bvid,
            p: manifest.p,
            counts: manifest.counts,
            videoBackup: nextVideo,
            warnings: [rebuilt?.code ?? 'MANIFEST_INVALID'],
          }
        }
        cachedManifest = rebuilt.manifest
        const sections = ['html', 'subtitles', 'danmaku', 'hotComments']
        const status = sections.every((key) => rebuilt.manifest.complete?.[key] === true) ? 'ok' : 'partial'
        return {
          ok: true,
          status,
          dir,
          capturedAt: rebuilt.manifest.capturedAt,
          bvid: rebuilt.manifest.bvid,
          p: rebuilt.manifest.p,
          hash: rebuilt.manifest.contentHash,
          manifest: rebuilt.manifest,
          counts: rebuilt.manifest.counts,
          videoBackup: rebuilt.manifest.videoBackup,
          warnings: [],
        }
      } finally {
        cleanupTemp(tempDir)
      }
    } catch (cause) {
      return failureSummary(
        typeof cause?.code === 'string' ? cause.code : 'SNAPSHOT_FAILED',
        messageOf(cause),
      )
    }
  }

  return {
    collectForNote,
    collectForNoteWithReuse,
    probeForReuse,
    retryVideoBackup,
    isAvailable,
    get settings() {
      return currentSettings()
    },
    get lastManifest() {
      return cachedManifest
    },
  }
}

function pickSourceFields(source) {
  if (!isPlainObject(source)) return null
  const picked = {}
  for (const key of ['bvid', 'aid', 'cid', 'title', 'owner', 'durationSec', 'url', 'part', 'fetchedAt', 'provenance']) {
    const value = source[key]
    if (value === undefined || value === null) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      picked[key] = value
    }
  }
  return Object.keys(picked).length > 0 ? picked : null
}

function writeJsonAtomic(filePath, value) {
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  )
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, filePath)
  } catch (cause) {
    try {
      fs.rmSync(temporary, { force: true })
    } catch {
      // best-effort temp cleanup
    }
    throw cause
  }
}

function rebuildManifestWithVideo(paths, manifest, dir, videoRecord, nowIso) {
  try {
    const nextFiles = { ...(isPlainObject(manifest.files) ? manifest.files : {}) }
    for (const key of Object.keys(nextFiles)) {
      if (isVideoBackupFile(key)) delete nextFiles[key]
    }
    if (videoRecord) {
      if (!isVideoBackupFile(videoRecord.path)) {
        return {
          ok: false,
          code: 'INVALID_VIDEO_BACKUP',
          message: 'video backup path must look like video/backup-<height>p.mp4',
        }
      }
      const target = path.join(dir, ...videoRecord.path.split('/'))
      const bytes = fs.statSync(target).size
      const digest =
        typeof videoRecord.sha256 === 'string' && videoRecord.sha256
          ? videoRecord.sha256
          : sha256(fs.readFileSync(target))
      nextFiles[videoRecord.path] = { bytes, sha256: digest }
    }
    const nextVideo = videoRecord ?? { status: 'failed', code: 'VIDEO_BACKUP_FAILED' }
    const next = buildManifest({
      bvid: manifest.bvid,
      p: manifest.p,
      capturedAt: manifest.capturedAt,
      files: nextFiles,
      counts: manifest.counts,
      complete: manifest.complete,
      meta: manifest.meta,
      htmlSanitized: manifest.htmlSanitized,
      videoBackup: nextVideo,
      now: nowIso,
      ...(manifest.hashVersion !== undefined ? { hashVersion: manifest.hashVersion } : {}),
      ...(typeof manifest.probeHash === 'string' ? { probeHash: manifest.probeHash } : {}),
    })
    const check = validateManifest(next)
    if (!check.ok) {
      return { ok: false, code: 'MANIFEST_INVALID', message: 'rebuilt manifest failed validation', errors: check.errors }
    }
    const manifestPath = path.join(dir, 'manifest.json')
    writeJsonAtomic(manifestPath, next)
    if (next.hashVersion === 2) {
      // Keep stored contentHash in sync with disk files (fallback built from entries only).
      const storedHash = computeStoredContentHashV2(paths, { ...next, dir })
      if (storedHash && storedHash !== next.contentHash) {
        next.contentHash = storedHash
        writeJsonAtomic(manifestPath, next)
      }
    }
    invalidateSummarizeSnapshotsCache(paths)
    return { ok: true, manifest: next }
  } catch (cause) {
    return {
      ok: false,
      code: typeof cause?.code === 'string' ? cause.code : 'MANIFEST_WRITE_FAILED',
      message: messageOf(cause),
    }
  }
}
