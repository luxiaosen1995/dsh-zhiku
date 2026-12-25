/**
 * dsh-zhiku host HTTP bridge.
 *
 * One exact route, `POST /zhiku/api`, serves the panel. It accepts JSON
 * only, rejects cross-origin origins, caps the body at 1 MiB and returns
 * `{ok:true,data}` or `{ok:false,error:{code,message}}`.
 *
 * The model-facing `run` action is intentionally not exposed here: notes are
 * produced by the Agent tool, never by the panel.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'

import { noteContentHash, safeJsonRead, sealNoteIntegrity, validateNote } from './contracts.js'
import { exportBundle, importBundle } from './bundle.js'
import { detectDependencies } from './deps.js'
import { GLOBAL_TOOL_NAMES, SCOPED_TOOL_NAMES } from './tools.js'
import { mirrorCollectionIndex } from './paths.js'
import {
  deleteTemplate,
  listTemplates,
  readTemplate,
  saveTemplate,
  seedDefaultTemplates,
  validateTemplateData,
} from './templates.js'
import {
  buildFallbackTemplateData,
  legacyTemplateForId,
  templateIdForLegacyTemplate,
} from './compose.js'
import { catalogSummary, describeCatalog, getCatalogEntry } from './catalog.js'
import { collectionsSettingsOf, watchSelectionSummary, WATCH_MAX_PER_RUN } from './watch.js'
import { migrateCollectionsConfig } from './collection-autosync.js'
import { listSources, sourceRootFor } from './source-registry.js'
import {
  SNAPSHOT_HTML_MAX_BYTES,
  SNAPSHOT_SECTIONS,
  findSnapshotVideoBackup,
  isVideoBackupFile,
  pruneSnapshots,
  readSnapshotManifest,
  readSnapshotSection,
  resolveSnapshotFile,
  sanitizeHtml,
  summarizeSnapshots,
} from './snapshots.js'
import {
  VIDEO_QUALITY_PROFILES,
  createSnapshotCollector,
  snapshotReferenceOf,
  snapshotSettingsOf,
} from './snapshot-collect.js'
import {
  exportFileName,
  renderNoteHtml,
  renderNoteMarkdown,
} from './note-export.js'
import {
  evidenceFrameForNote,
  validateVisualPatch,
  visualSettingsOf,
} from './frames.js'
import {
  cancelSpeechProvider,
  prepareSpeechProvider,
  speechStatus,
  transcriptSettingsOf,
  validateTranscriptPatch,
} from './speech.js'
import {
  validateVersionsPatch,
  versionsSettingsOf,
} from './versions.js'
import {
  editorialCapabilities,
  editorialSettingsOf,
  editorialRuntimeInfo,
  mergeEditorialConfig,
  validateEditorialPatch,
  validateEditorialProfilePatch,
} from './editorial.js'

export const API_PATH = '/zhiku/api'
export const VIDEO_PATH = '/zhiku/video'
export const VIDEO_DIRECT_PATH = '/zhiku/video-direct'
export const VIDEO_DIRECT_TTL_SECONDS = 7 * 24 * 60 * 60
export const MAX_BODY_BYTES = 1024 * 1024
// Per-request read buffer for the streaming video route. Memory stays bounded
// by this value regardless of the file size.
export const VIDEO_STREAM_HIGH_WATER_MARK = 256 * 1024
// Legacy `get_snapshot {section:'video'}` base64 JSON only. The UI plays local
// videos through VIDEO_PATH with HTTP Range requests and has no size ceiling.
// Keep the old JSON response bounded for older callers and tests.
export const SNAPSHOT_VIDEO_RESPONSE_MAX_BYTES = 64 * 1024 * 1024

const NOTE_ID_RE = /^note_[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/
const VIDEO_ETAG_RE = /^sha256:[0-9a-f]{64}$/

export const HTTP_ACTIONS = Object.freeze([
  'bootstrap',
  'list_collections',
  'get_collection',
  'sync_favorites',
  'favorite_duplicates',
  'organize_favorites',
  'set_bili_cookie',
  'clear_bili_cookie',
  'list_accounts',
  'switch_account',
  'logout_account',
  'remove_account',
  'list_account_local_assets',
  'remove_account_local_assets',
  'login_qr',
  'login_qr_poll',
  'get_note',
  'list_notes',
  'kb_search',
  'export_note',
  'list_note_versions',
  'restore_note_version',
  'update_note_details',
  'trash_note',
  'list_note_trash',
  'restore_note_from_trash',
  'purge_note_from_trash',
  'evidence_frame',
  'speech_status',
  'speech_prepare',
  'speech_cancel',
  'speech_set_api_key',
  'speech_clear_api_key',
  'speech_remove_model',
  'export_bundle',
  'import_bundle',
  'account_status',
  'set_gate',
  'get_write_grant',
  'enable_write_grant',
  'begin_write_grant',
  'confirm_write_grant',
  'revoke_write_grant',
  'list_account_groups',
  'reconcile_account_write',
  'get_ai_settings',
  'write_action',
  'update_workspace_location',
  'refresh',
  'get_watch_rules',
  'set_watch_rules',
  'preview_watch',
  'run_watch_now',
  'list_templates',
  'get_template',
  'save_template',
  'delete_template',
  'get_snapshot',
  'video_ticket',
  'prune_snapshots',
  'refresh_snapshot',
  'reapply_template',
  'set_settings',
  'get_account_journal',
  'rollback_account_batch',
  'reconcile_collections',
  'describe_catalog',
  'get_catalog_entry',
  'list_assessments',
])

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const messageOf = (cause) =>
  cause instanceof Error ? cause.message : String(cause ?? 'unknown error')

/** A protocol or action failure with its HTTP status. Action errors stay 200. */
export class ApiError extends Error {
  constructor(code, message, status = 200, details = null) {
    super(message)
    this.name = 'ApiError'
    this.code = typeof code === 'string' && code ? code : 'API_ERROR'
    this.status = status
    this.details = details && typeof details === 'object' ? details : null
  }
}

function headerOf(req, name) {
  const headers = req && req.headers ? req.headers : {}
  const value = headers[name] ?? headers[String(name).toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

function normalizeOrigin(value) {
  return String(value ?? '')
    .trim()
    .replace(/\/+$/, '')
}

function videoDirectKey(secret) {
  if (typeof secret === 'string' && secret.length >= 16) return Buffer.from(secret, 'utf8')
  if (secret && typeof secret.length === 'number' && secret.length >= 16) return secret
  return null
}

function videoDirectMac(secret, noteId, version, exp) {
  return createHmac('sha256', secret)
    .update('v1\n' + noteId + '\n' + version + '\n' + String(exp))
    .digest('hex')
}

/**
 * Mint a short-lived, self-contained capability for one note snapshot. The
 * signed value only names noteId + snapshot version + expiry; it never carries
 * a filesystem path. The direct handler still resolves the bytes through the
 * note store, manifest allowlist and realpath containment checks.
 */
export function createVideoDirectTicket(secret, noteId, version, options = {}) {
  const key = videoDirectKey(secret)
  if (!key) return null
  const nowMs = typeof options.now === 'function' ? Number(options.now()) : Date.now()
  const ttlSeconds =
    Number.isFinite(options.ttlSeconds) && options.ttlSeconds > 0
      ? Math.floor(options.ttlSeconds)
      : VIDEO_DIRECT_TTL_SECONDS
  const exp = Math.floor((Number.isFinite(nowMs) ? nowMs : Date.now()) / 1000) + ttlSeconds
  const signature = videoDirectMac(key, noteId, version, exp)
  const query = new URLSearchParams({
    noteId,
    v: version,
    e: String(exp),
    s: signature,
  }).toString()
  return {
    path: VIDEO_DIRECT_PATH + '?' + query,
    expiresAt: exp * 1000,
  }
}

/** Validate the signed query used by the loopback media route. */
export function verifyVideoDirectTicket(secret, requestUrl, nowMs = Date.now()) {
  const key = videoDirectKey(secret)
  if (!key) return { ok: false, code: 'VIDEO_DIRECT_UNAVAILABLE' }
  let url
  try {
    url = requestUrl instanceof URL ? requestUrl : new URL(String(requestUrl || '/'), 'http://localhost')
  } catch {
    return { ok: false, code: 'INVALID_URL' }
  }
  const noteId = String(url.searchParams.get('noteId') || '').trim()
  const version = String(url.searchParams.get('v') || '').trim()
  const expText = String(url.searchParams.get('e') || '').trim()
  const signature = String(url.searchParams.get('s') || '').trim().toLowerCase()
  if (
    !NOTE_ID_RE.test(noteId) ||
    !version ||
    version.length > 200 ||
    !/^\d{1,12}$/.test(expText) ||
    !/^[0-9a-f]{64}$/.test(signature)
  ) {
    return { ok: false, code: 'VIDEO_DIRECT_TICKET_INVALID' }
  }
  const exp = Number(expText)
  const nowSeconds = Math.floor((Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()) / 1000)
  if (!Number.isSafeInteger(exp) || exp < nowSeconds) {
    return { ok: false, code: 'VIDEO_DIRECT_TICKET_EXPIRED' }
  }
  const expected = Buffer.from(videoDirectMac(key, noteId, version, exp), 'hex')
  const supplied = Buffer.from(signature, 'hex')
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return { ok: false, code: 'VIDEO_DIRECT_TICKET_INVALID' }
  }
  return { ok: true, noteId, version, exp }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (!res || typeof res.end !== 'function') return
  if (res.writableEnded === true) return
  let text
  try {
    text = JSON.stringify(payload)
  } catch {
    status = 500
    text = JSON.stringify({
      ok: false,
      error: { code: 'SERIALIZE_FAILED', message: 'response could not be serialized' },
    })
  }
  res.statusCode = status
  if (typeof res.setHeader === 'function') {
    for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value)
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
  }
  res.end(text)
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(headerOf(req, 'content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.reject(
      new ApiError('BODY_TOO_LARGE', `请求体超过 ${maxBytes} 字节`, 413),
    )
  }
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const cleanup = () => {
      if (typeof req.removeListener === 'function') {
        req.removeListener('data', onData)
        req.removeListener('end', onEnd)
        req.removeListener('error', onError)
      }
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const onData = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      total += buffer.length
      if (total > maxBytes) {
        if (typeof req.resume === 'function') req.resume()
        finish(
          reject,
          new ApiError('BODY_TOO_LARGE', `请求体超过 ${maxBytes} 字节`, 413),
        )
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => finish(resolve, Buffer.concat(chunks))
    const onError = (cause) =>
      finish(reject, new ApiError('BODY_READ_ERROR', messageOf(cause), 400))
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

function fail(code, message, status = 200) {
  throw new ApiError(code, message, status)
}

/**
 * Parse one HTTP byte-range header for a non-empty file.
 *
 * Only a single range is accepted (`bytes=start-end`, `start-`, `-suffix`);
 * multiple ranges are refused with 416 rather than silently returning the
 * entire file. End values past EOF are clamped to the last byte, as RFC 9110
 * requires. BigInt parsing avoids precision loss for absurdly large numbers.
 */
export function parseVideoRange(rangeHeader, size) {
  if (rangeHeader === undefined || rangeHeader === null) return { kind: 'none' }
  if (!Number.isSafeInteger(size) || size <= 0) return { kind: 'invalid' }
  const raw = Array.isArray(rangeHeader) ? rangeHeader.join(',') : String(rangeHeader)
  const value = raw.trim()
  if (!value) return { kind: 'invalid' }
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/i.exec(value)
  if (!match || (!match[1] && !match[2])) return { kind: 'invalid' }
  const total = BigInt(size)
  if (!match[1]) {
    const suffix = BigInt(match[2])
    if (suffix <= 0n) return { kind: 'unsatisfiable' }
    const start = suffix >= total ? 0 : size - Number(suffix)
    return { kind: 'range', start, end: size - 1, length: size - start }
  }
  const startBig = BigInt(match[1])
  if (startBig >= total) return { kind: 'unsatisfiable' }
  const start = Number(startBig)
  if (!match[2]) return { kind: 'range', start, end: size - 1, length: size - start }
  const endBig = BigInt(match[2])
  if (endBig < startBig) return { kind: 'unsatisfiable' }
  const end = endBig >= total ? size - 1 : Number(endBig)
  return { kind: 'range', start, end, length: end - start + 1 }
}

function sendEmptyVideoError(req, res, status, headers = {}) {
  if (!res || res.writableEnded) return
  res.statusCode = status
  for (const [name, value] of Object.entries(headers)) res.setHeader?.(name, value)
  res.setHeader?.('x-content-type-options', 'nosniff')
  res.setHeader?.('cache-control', 'no-store')
  res.setHeader?.('content-length', '0')
  res.end()
}

function sendVideoError(req, res, status, code, message, headers = {}) {
  if (!res || res.writableEnded) return
  const body = JSON.stringify({ ok: false, error: { code, message } })
  if (req && req.method === 'HEAD') {
    res.statusCode = status
    for (const [name, value] of Object.entries(headers)) res.setHeader?.(name, value)
    res.setHeader?.('content-type', 'application/json; charset=utf-8')
    res.setHeader?.('cache-control', 'no-store')
    res.setHeader?.('x-content-type-options', 'nosniff')
    res.setHeader?.('content-length', String(Buffer.byteLength(body)))
    res.end()
    return
  }
  sendJson(res, status, { ok: false, error: { code, message } }, headers)
}

/** Strong entity tag for an immutable capture; weak fallback if the manifest lacks a hash. */
function videoEtagOf(video, stat) {
  const sha = video?.sha256
  if (typeof sha === 'string' && VIDEO_ETAG_RE.test(sha)) return `"${sha}"`
  return `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs || 0).toString(16)}"`
}

/** If-Range uses strong comparison for entity tags and exact second match for dates. */
function ifRangeMatches(ifRange, etag, lastModified) {
  if (ifRange === undefined || ifRange === null) return true
  const value = String(ifRange).trim()
  if (!value) return true
  if (value.startsWith('"') || value.startsWith('W/') || value.startsWith('w/')) {
    if (value.startsWith('W/') || value.startsWith('w/')) return false
    return !String(etag).startsWith('W/') && value === etag
  }
  const wanted = Date.parse(value)
  const actual = Date.parse(lastModified)
  return Number.isFinite(wanted) && Number.isFinite(actual) &&
    Math.floor(wanted / 1000) === Math.floor(actual / 1000)
}

function isVideoStreamAbort(cause, req, res) {
  const code = cause && typeof cause.code === 'string' ? cause.code : ''
  if (
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_STREAM_DESTROYED'
  ) return true
  return Boolean(
    req?.aborted ||
    req?.destroyed ||
    res?.destroyed ||
    (res?.headersSent && res?.closed === true),
  )
}

/** Availability is a capability question, not "the wrapper object exists". */
function credentialAvailableOf(credentials) {
  if (!credentials) return false
  if (typeof credentials.available === 'boolean') return credentials.available
  return (
    typeof credentials.resolveCookie === 'function' ||
    typeof credentials.setCookie === 'function'
  )
}

/**
 * Classify one live auth probe. The result distinguishes "currently verified",
 * "definitively logged out", "nothing configured" and "could not tell now"
 * (rate limit / network). Only the first reports `authenticated: true`.
 */
function authProbeOf(auth) {
  if (!isPlainObject(auth)) {
    return {
      state: 'unknown',
      authenticated: null,
      error: { code: 'AUTH_STATUS_UNAVAILABLE', message: '没有可用的登录态探测结果' },
    }
  }
  const code = typeof auth.code === 'string' ? auth.code : ''
  const message =
    typeof auth.message === 'string' && auth.message ? auth.message : '本次无法确认登录态'
  if (auth.ok === true && auth.authenticated === true) {
    return { state: 'authenticated', authenticated: true, error: null }
  }
  if (code === 'AUTH_REQUIRED') {
    // Missing cookie / missing SESSDATA is a definitive "not logged in"; a
    // request that reached Bilibili and was rejected (-101) is an expired
    // session; a credential read failure that never sent a request is only
    // "could not confirm right now" and must not be shown as logged out or
    // allowed to revoke anything.
    const missingCredential = /未配置\s*cookie|缺少\s*SESSDATA/i.test(message)
    if (auth.requestSent === false || missingCredential) {
      return { state: 'unauthenticated', authenticated: false, error: null }
    }
    if (auth.requestSent === true) return { state: 'expired', authenticated: false, error: null }
    return { state: 'unavailable', authenticated: false, error: { code: code || 'AUTH_PROBE_UNKNOWN', message } }
  }
  if (
    code === 'NOT_CONFIGURED' ||
    code === 'DEPENDENCY_MISSING' ||
    code === 'CREDENTIAL_RESOLVE_UNAVAILABLE' ||
    code === 'COOKIE_RESOLVE_UNAVAILABLE' ||
    code === 'COOKIE_RESOLVE_FAILED'
  ) {
    return { state: 'unavailable', authenticated: false, error: null }
  }
  if (
    code === 'HTTP_412' ||
    code === 'HTTP_429' ||
    code === 'TIMEOUT' ||
    code === 'NETWORK_ERROR' ||
    code === 'TRANSPORT_ERROR' ||
    code === 'TRANSPORT_REJECTED' ||
    code === 'AUTH_STATUS_FAILED' ||
    (Number.isInteger(auth.status) && auth.status >= 500)
  ) {
    return {
      state: 'unknown',
      authenticated: null,
      error: { code: code || 'AUTH_PROBE_UNKNOWN', message },
    }
  }
  if (auth.authenticated === false) {
    return { state: 'expired', authenticated: false, error: null }
  }
  return {
    state: 'unknown',
    authenticated: null,
    error: { code: code || 'AUTH_PROBE_UNKNOWN', message },
  }
}

function summarizeJournal(journal) {
  const nodes = Array.isArray(journal.nodes) ? journal.nodes : []
  return {
    schemaVersion: journal.schemaVersion,
    taskId: typeof journal.taskId === 'string' ? journal.taskId : '',
    request: typeof journal.request === 'string' ? journal.request : '',
    intent: isPlainObject(journal.intent) ? journal.intent : null,
    updatedAt: typeof journal.updatedAt === 'string' ? journal.updatedAt : null,
    nodes: nodes
      .filter(isPlainObject)
      .map((node) => ({
        id: typeof node.id === 'string' ? node.id : '',
        op: typeof node.op === 'string' ? node.op : '',
        status: typeof node.status === 'string' ? node.status : 'pending',
        ...(node.error?.code ? { error: node.error.code } : {}),
        ...(typeof node.outputHash === 'string' ? { outputHash: node.outputHash } : {}),
      })),
  }
}

function readTaskJournal(taskFile) {
  if (typeof taskFile !== 'string' || !taskFile) return { tasks: [], warnings: [] }
  const result = safeJsonRead(taskFile)
  if (!result.ok) {
    if (result.code === 'NOT_FOUND') return { tasks: [], warnings: [] }
    return { tasks: [], warnings: [`TASK_JOURNAL_${result.code}`] }
  }
  const data = result.data
  if (!isPlainObject(data) || data.schemaVersion !== 1 || !Array.isArray(data.nodes)) {
    return { tasks: [], warnings: ['TASK_JOURNAL_INVALID'] }
  }
  return { tasks: [summarizeJournal(data)], warnings: [] }
}

function readSubscriptions(accountFile) {
  if (typeof accountFile !== 'string' || !accountFile) return { subscriptions: [], warnings: [] }
  const result = safeJsonRead(accountFile)
  if (!result.ok) {
    if (result.code === 'NOT_FOUND') return { subscriptions: [], warnings: [] }
    return { subscriptions: [], warnings: [`ACCOUNT_${result.code}`] }
  }
  const data = result.data
  if (Array.isArray(data)) return { subscriptions: data, warnings: [] }
  if (isPlainObject(data) && Array.isArray(data.subscriptions)) {
    return { subscriptions: data.subscriptions, warnings: [] }
  }
  return { subscriptions: [], warnings: [] }
}

function resolveNowIso(now) {
  try {
    const value = typeof now === 'function' ? now() : now
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  } catch {
    return new Date().toISOString()
  }
}

/** Public view of reading + snapshot settings with documented defaults. */
export function describeSettings(config = {}) {
  const cfg = isPlainObject(config) ? config : {}
  const reading = isPlainObject(cfg.reading) ? cfg.reading : {}
  const snapshot = snapshotSettingsOf(cfg)
  const collections = collectionsSettingsOf(cfg)
  return {
    receiptDefaultOpen:
      typeof reading.receiptDefaultOpen === 'boolean' ? reading.receiptDefaultOpen : true,
    chatDefaultOpen:
      typeof reading.chatDefaultOpen === 'boolean' ? reading.chatDefaultOpen : true,
    defaultView:
      typeof reading.defaultView === 'string' && reading.defaultView ? reading.defaultView : 'note',
    snapshot: {
      enabled: snapshot.enabled,
      videoBackup: snapshot.videoBackup,
      hotCommentsLimit: snapshot.hotCommentsLimit,
      videoQuality: snapshot.videoQuality,
      videoMaxHeight: snapshot.videoMaxHeight,
      videoBitrateKbps: snapshot.videoBitrateKbps,
      retentionDays: snapshot.retentionDays,
    },
    collections: {
      autoSyncMinutes: migrateCollectionsConfig(cfg).autoSyncMinutes,
      // Read-side compatibility for older clients; new saves write only the
      // canonical autoSyncMinutes field.
      reconcileOnCycle: migrateCollectionsConfig(cfg).autoSyncMinutes > 0,
      syncMaxAgeMinutes: collections.syncMaxAgeMinutes,
    },
    transcript: transcriptSettingsOf(cfg),
    versions: versionsSettingsOf(cfg),
    visual: visualSettingsOf(cfg),
    editorial: editorialSettingsOf(cfg),
  }
}

function mergeSettingsView(config, patch) {
  const base = isPlainObject(config) ? config : {}
  const next = { ...base }
  if (isPlainObject(patch?.reading)) {
    next.reading = { ...(isPlainObject(base.reading) ? base.reading : {}), ...patch.reading }
  }
  if (isPlainObject(patch?.snapshot)) {
    next.snapshot = { ...(isPlainObject(base.snapshot) ? base.snapshot : {}), ...patch.snapshot }
  }
  if (isPlainObject(patch?.collections)) {
    next.collections = {
      ...(isPlainObject(base.collections) ? base.collections : {}),
      ...patch.collections,
    }
  }
  for (const section of ['transcript', 'versions', 'visual']) {
    if (isPlainObject(patch?.[section])) {
      next[section] = { ...(isPlainObject(base[section]) ? base[section] : {}), ...patch[section] }
    }
  }
  if (isPlainObject(patch?.editorial)) {
    next.editorial = mergeEditorialConfig(base.editorial, patch.editorial)
  }
  return next
}

/**
 * Build one handler bound to a workspace. Exported so tests can drive it with
 * mock `req`/`res` objects without opening a socket.
 */
export function createApiHandler(options = {}) {
  const {
    store,
    orchestrator,
    account,
    paths,
    noteLifecycle = null,
    config = {},
    state = {},
    webServer,
    credentials = null,
    watch = null,
    depsProbe = detectDependencies,
    autoSync = null,
    accountSessions = null,
    accountLocalCleanup = null,
    cleanupFolderWorkspaces = null,
    refreshFolderWorkspaces = null,
    relocateWorkspace = null,
    saveSettings = null,
    collector: injectedCollector = null,
    collectorFactory = null,
    cookieProvider = null,
    fetchImpl = undefined,
    templates: templateOverrides = null,
    snapshots: snapshotOverrides = null,
    speechService: injectedSpeechService = null,
    extractFrame: frameExtractor = null,
    videoDirectSecret = null,
    videoDirectOrigin = null,
    editorialCtx: injectedEditorialCtx = null,
    now = () => new Date(),
  } = options
  if (!store || !orchestrator || !account || !paths) {
    throw new TypeError('createApiHandler needs store, orchestrator, account and paths')
  }
  const templateApi = {
    seedDefaultTemplates,
    listTemplates,
    readTemplate,
    saveTemplate,
    deleteTemplate,
    ...(isPlainObject(templateOverrides) ? templateOverrides : {}),
  }
  let lastAutoSyncAccountKey = ''
  function notifyAutoSyncAccount(info) {
    if (!autoSync || typeof autoSync.reconfigure !== 'function') return
    const mid = Number.isSafeInteger(Number(info?.mid)) && Number(info?.mid) > 0 ? Number(info.mid) : null
    const authenticated = mid !== null && info?.authenticated === true
    const key = `${mid ?? ''}:${authenticated ? '1' : '0'}`
    if (key === lastAutoSyncAccountKey) return
    lastAutoSyncAccountKey = key
    try {
      autoSync.reconfigure({ account: { mid, authenticated } })
    } catch {
      // Scheduler account failure must not break the account probe itself.
    }
  }
  async function refreshAutoSyncAccountAfterLogin() {
    if (!autoSync || typeof autoSync.reconfigure !== 'function') return
    try {
      const auth = typeof account.authStatus === 'function' ? await account.authStatus() : null
      const info = {
        mid: auth?.mid ?? auth?.user?.mid ?? account?.status?.()?.session?.mid ?? null,
        authenticated: auth?.authenticated === true,
      }
      // A transient probe failure is not a logout. Only a confirmed successful
      // probe may (re)start automatic sync; definitive expiration is observed
      // by account_status and by the scheduler's own classified sync failures.
      if (info.authenticated !== true || info.mid === null || info.mid === undefined) return
      notifyAutoSyncAccount(info)
    } catch {
      // A transient probe failure must not turn a completed login into an
      // error; the scheduler keeps its previous state and retries next start.
    }
  }
  function collectionVisibleForActiveAccount(row) {
    if (accountSessions && typeof accountSessions.isCollectionVisible === 'function') {
      return accountSessions.isCollectionVisible(row)
    }
    return true
  }
  function requireAccountSessions() {
    if (!accountSessions) fail('NOT_CONFIGURED', '多账号管理未接入', 400)
    return accountSessions
  }
  async function accountProfilesPayload() {
    const status = typeof account?.status === 'function' ? account.status() : null
    const session = isPlainObject(status?.session) ? status.session : null
    const currentMid = session && session.authenticated === true ? session.mid : null
    if (!accountSessions || typeof accountSessions.listAccounts !== 'function') {
      return { ok: true, multiAccountAvailable: false, activeMid: null, currentMid, accounts: [] }
    }
    return accountSessions.listAccounts({
      currentMid,
      currentAuthenticated: currentMid !== null,
      currentUname: session?.uname || '',
    })
  }
  function runLifecycle(method, payload) {
    if (!noteLifecycle || typeof noteLifecycle[method] !== 'function') {
      fail('NOTE_LIFECYCLE_UNAVAILABLE', '当前宿主未接入笔记管理服务', 503)
    }
    try {
      return noteLifecycle[method](payload)
    } catch (cause) {
      if (cause instanceof ApiError) throw cause
      const code = typeof cause?.code === 'string' && cause.code ? cause.code : 'NOTE_LIFECYCLE_FAILED'
      const status = {
        NOTE_NOT_FOUND: 404, TRASH_NOT_FOUND: 404, NOTE_CHANGED: 409, NOTE_IN_TRASH: 409,
        TRASH_RESTORE_CONFLICT: 409, TITLE_REQUIRED: 400, TITLE_TOO_LONG: 400,
        PERSONAL_NOTE_INVALID: 400, CONFIRM_REQUIRED: 400,
      }[code] ?? 200
      throw new ApiError(code, messageOf(cause), status, isPlainObject(cause?.details) ? cause.details : null)
    }
  }
  const snapshotApi = {
    SNAPSHOT_SECTIONS,
    readSnapshotManifest,
    readSnapshotSection,
    summarizeSnapshots,
    ...(isPlainObject(snapshotOverrides) ? snapshotOverrides : {}),
  }
  function getSpeechService() {
    if (injectedSpeechService) return injectedSpeechService
    try {
      return typeof options.ctx?.get === 'function' ? options.ctx.get('speechToText') : undefined
    } catch {
      return undefined
    }
  }
  // The Speech Hub refreshes cloud API-key state from host credentials before
  // each status/prepare action. Injected host-only services simply lack it.
  async function refreshSpeechCredentials(service) {
    if (service && typeof service.refreshCredentials === 'function') {
      try { await service.refreshCredentials() } catch { /* status still reports cached state */ }
    }
  }
  let defaultCollector = null

  function seedTemplatesSafe() {
    try {
      const seeded = templateApi.seedDefaultTemplates(paths)
      return seeded?.ok === false ? ['TEMPLATES_SEED_FAILED'] : []
    } catch {
      return ['TEMPLATES_SEED_FAILED']
    }
  }

  function collectTemplateUsage() {
    const counts = new Map()
    let notes = []
    try {
      if (typeof store.listNotes === 'function') notes = store.listNotes()
    } catch {
      notes = []
    }
    for (const row of Array.isArray(notes) ? notes : []) {
      const id = typeof row?.id === 'string' ? row.id : ''
      if (!id) continue
      let note = null
      try {
        if (typeof store.getNote === 'function') note = store.getNote(id)
      } catch {
        note = null
      }
      const templateId =
        typeof note?.templateId === 'string' && note.templateId ? note.templateId : null
      if (templateId) counts.set(templateId, (counts.get(templateId) ?? 0) + 1)
    }
    return counts
  }

  function listTemplateRows() {
    const warnings = seedTemplatesSafe()
    let listed
    try {
      listed = templateApi.listTemplates(paths)
    } catch (cause) {
      return {
        templates: [],
        errors: [{ code: 'TEMPLATES_READ_FAILED', message: messageOf(cause) }],
        warnings: [...warnings, 'TEMPLATES_READ_FAILED'],
      }
    }
    const counts = collectTemplateUsage()
    const rows = (Array.isArray(listed?.templates) ? listed.templates : []).map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      when: Array.isArray(row.when) ? row.when : [],
      file: row.file ?? null,
      version: row.version ?? null,
      builtin: row.builtin === true,
      valid: row.valid !== false,
      usedBy: counts.get(row.id) ?? 0,
    }))
    return {
      templates: rows,
      ...(Array.isArray(listed?.errors) && listed.errors.length > 0
        ? { errors: listed.errors }
        : {}),
      warnings,
    }
  }

  function getSnapshotCollector() {
    if (injectedCollector && typeof injectedCollector.collectForNote === 'function') {
      return injectedCollector
    }
    if (typeof collectorFactory === 'function') {
      try {
        const built = collectorFactory({
          paths,
          config,
          ctx: options.ctx,
          now,
          cookieProvider: typeof cookieProvider === 'function' ? cookieProvider : undefined,
          fetchImpl,
        })
        if (built && typeof built.collectForNote === 'function') return built
      } catch {
        return null
      }
    }
    if (!defaultCollector) {
      try {
        defaultCollector = createSnapshotCollector({
          paths,
          config,
          ctx: options.ctx,
          now,
          fetchImpl,
          ...(typeof cookieProvider === 'function' ? { cookieProvider } : {}),
        })
      } catch {
        defaultCollector = null
      }
    }
    return defaultCollector
  }

  /** Relative markdown path for the panel's quote attribution (D8 single copy). */
  function noteRelativeFileOf(id) {
    const fallback = `notes/${id}.md`
    if (typeof id !== 'string' || !id) return fallback
    try {
      const loc = typeof store.noteLocation === 'function' ? store.noteLocation(id) : null
      const absolute = loc?.markdown || (loc?.dir ? path.join(loc.dir, `${id}.md`) : null)
      if (!absolute) return fallback
      return path.relative(paths.dataRoot, absolute).split(path.sep).join('/')
    } catch {
      return fallback
    }
  }

  /** Full note documents (listNotes returns summaries without `snapshot`). */
  function loadFullNotesForPrune() {
    let summaries = []
    try {
      if (typeof store.listNotes !== 'function') throw new Error('listNotes unavailable')
      summaries = store.listNotes()
    } catch (cause) {
      const error = new Error('笔记索引不可读，拒绝清理快照')
      error.code = 'PRUNE_NOTES_UNAVAILABLE'
      error.cause = cause
      throw error
    }
    const notes = []
    for (const row of Array.isArray(summaries) ? summaries : []) {
      const id = typeof row?.id === 'string' && row.id ? row.id : ''
      if (!id) continue
      let note = null
      try {
        if (typeof store.getNote !== 'function') throw new Error('getNote unavailable')
        note = store.getNote(id)
      } catch (cause) {
        // Fail closed: an unreadable note might reference the capture we are
        // about to delete. Never treat a read failure as "no reference".
        const error = new Error('有笔记无法读取，拒绝清理快照')
        error.code = 'PRUNE_NOTES_UNAVAILABLE'
        error.cause = cause
        throw error
      }
      if (note) notes.push(note)
    }
    return notes
  }

  /**
   * Write `note.snapshot` from a validated manifest. Returns true only when the
   * sealed note passed validateNote and was saved.
   */
  function attachSnapshotReference(note, manifest) {
    if (!isPlainObject(note) || !isPlainObject(manifest)) return false
    try {
      const ref = snapshotReferenceOf(manifest)
      if (!ref) return false
      const next = sealNoteIntegrity({ ...structuredClone(note), snapshot: ref })
      const validation = validateNote(next)
      if (!validation.ok) return false
      store.saveNote(next)
      return true
    } catch {
      return false
    }
  }

  function requireWatchService() {
    if (!watch || typeof watch.getStatus !== 'function') {
      fail('WATCH_UNAVAILABLE', '轮询服务未注入，当前构建不能读写收藏夹轮询规则', 409)
    }
    return watch
  }

  function readFolderIds(payload) {
    if (payload.folderIds === undefined) return undefined
    if (!Array.isArray(payload.folderIds)) {
      fail('INVALID_FOLDER_IDS', 'folderIds 必须是数组', 400)
    }
    return payload.folderIds
  }

  async function buildBootstrap() {
    try {
      if (typeof store.ensure === 'function') store.ensure()
    } catch (cause) {
      fail(
        typeof cause?.code === 'string' ? cause.code : 'LAYOUT_UNAVAILABLE',
        messageOf(cause),
      )
    }
    let notes
    try {
      notes = store.listNotes()
    } catch (cause) {
      fail(
        typeof cause?.code === 'string' ? cause.code : 'KB_READ_FAILED',
        messageOf(cause),
      )
    }
    const tasks = readTaskJournal(paths.tasksFile)
    const subscriptions = readSubscriptions(paths.accountFile)
    let collections = []
    const collectionWarnings = []
    // Partial failure is a recoverable state, not an empty favourite list. The
    // panel must keep user metadata when this flag is false; never prune on a
    // list that was produced by a failed read.
    let collectionsComplete = true
    try {
      if (typeof store.listCollections === 'function') collections = store.listCollections()
      else {
        collectionsComplete = false
        collectionWarnings.push('COLLECTIONS_UNAVAILABLE')
      }
      if (Array.isArray(collections)) {
        collections = collections.filter(collectionVisibleForActiveAccount)
      }
    } catch (cause) {
      collections = []
      collectionsComplete = false
      collectionWarnings.push(typeof cause?.code === 'string' ? cause.code : 'COLLECTIONS_READ_FAILED')
    }
    // Every favourite owns a folder under 收藏夹/; its conversation is bound to
    // that path so it can read and write files there.
    collections = collections.map((row) => {
      try {
        return Object.assign({}, row, { dir: mirrorCollectionIndex(paths, row) })
      } catch (cause) {
        collectionsComplete = false
        collectionWarnings.push(typeof cause?.code === 'string' ? cause.code : 'COLLECTION_DIR_FAILED')
        return row
      }
    })
    const status = orchestrator.status() ?? {}
    status.scopeUnverified = state.scopeUnverified === true
    status.http = typeof state.http === 'string' ? state.http : 'unknown'
    status.scope = {
      verified: state.scopeUnverified !== true,
      mode: typeof state.scopeMode === 'string' ? state.scopeMode : 'unknown',
      ...(typeof state.scopeReason === 'string' && state.scopeReason
        ? { reason: state.scopeReason }
        : {}),
      scopedTools: [...SCOPED_TOOL_NAMES],
      globalTools: [...GLOBAL_TOOL_NAMES],
    }
    const kb = safeJsonRead(paths.kbFile)
    const updatedAt =
      kb.ok && isPlainObject(kb.data) && typeof kb.data.updatedAt === 'string'
        ? kb.data.updatedAt
        : null
    const workspaceState = isPlainObject(state.workspace) ? state.workspace : {}
    const templateListing = listTemplateRows()
    let snapshotsSummary = {
      ok: true,
      items: [],
      totals: { count: 0, htmlBytes: 0, videoBytes: 0, totalBytes: 0 },
    }
    const snapshotWarnings = []
    try {
      snapshotsSummary = snapshotApi.summarizeSnapshots(paths)
    } catch (cause) {
      snapshotWarnings.push('SNAPSHOTS_SUMMARY_FAILED')
    }
    const workspace = {
      // “B站笔记” is the knowledge folder, not the code checkout that owns the
      // installed package. The panel binds to this path (and id when present).
      path: typeof workspaceState.path === 'string' && workspaceState.path ? workspaceState.path : paths.dataRoot,
      dataRoot: paths.dataRoot,
      dataParent: typeof workspaceState.dataParent === 'string' && workspaceState.dataParent
        ? workspaceState.dataParent
        : paths.workspaceRoot,
      dataDirName: typeof workspaceState.dataDirName === 'string' && workspaceState.dataDirName
        ? workspaceState.dataDirName
        : paths.dataDirName,
      projectRoot: paths.projectRoot,
      ...(typeof workspaceState.id === 'string' && workspaceState.id ? { id: workspaceState.id } : {}),
      title:
        typeof workspaceState.title === 'string' && workspaceState.title
          ? workspaceState.title
          : typeof config.workspaceTitle === 'string' && config.workspaceTitle
            ? config.workspaceTitle
            : '知库',
      registered: workspaceState.registered === true,
      ...(workspaceState.error ? { error: workspaceState.error } : {}),
    }
    let journalSummary = null
    try {
      if (typeof account.accountJournal === 'function') {
        const j = await account.accountJournal({ limit: 20 })
        const jEntries = Array.isArray(j?.entries) ? j.entries : []
        journalSummary = {
          ok: j?.ok !== false,
          totals: {
            entries: Number.isInteger(j?.total) ? j.total : jEntries.length,
            batches: Array.isArray(j?.batches) ? j.batches.length : 0,
          },
          recent: jEntries.slice(0, 5),
          rollbackableBatches: Array.isArray(j?.rollbackableBatches) ? j.rollbackableBatches : [],
        }
      }
    } catch (cause) {
      journalSummary = {
        ok: false,
        code: 'JOURNAL_READ_FAILED',
        message: messageOf(cause),
        totals: { entries: 0, batches: 0 },
        recent: [],
        rollbackableBatches: [],
      }
    }
    // Sources come from the registry (G5): bilibili owns the canonical rows and
    // keeps its existing shape; unavailable sources (xhs) are listed as
    // placeholders with no root and no collections.
    const collectionRows = (Array.isArray(collections) ? collections : []).map((row) => ({
      id: row && typeof row.id === 'string' ? row.id : null,
      title: row && typeof row.title === 'string' ? row.title : '',
      source: row && typeof row.source === 'string' ? row.source : 'bilibili',
      archived: Boolean(row && (row.archivedAt || (row.local && row.local.archivedAt))),
      dir: row && row.local && typeof row.local.dirName === 'string' ? row.local.dirName : null,
    }))
    const sourceRows = listSources().map((def) => {
      // The resolved registry already knows where each source lives: the library
      // root itself on a flat v2 layout, `<root>/<dir>` after the v3 move.
      const root =
        paths.sourcesRegistry && paths.sourcesRegistry[def.id]
          ? paths.sourcesRegistry[def.id].root ?? null
          : sourceRootFor(def.id, { dataRoot: paths.dataRoot })
      if (def.id === 'bilibili') {
        return {
          id: def.id,
          title: def.title,
          available: def.available === true,
          root,
          workspaceId: workspace && typeof workspace.id === 'string' ? workspace.id : null,
          collections: collectionRows,
        }
      }
      return {
        id: def.id,
        title: def.title,
        available: def.available === true,
        root,
        workspaceId: null,
        collections: [],
      }
    })

    return {
      workspace,
      activeAccountMid:
        accountSessions && typeof accountSessions.activeMid === 'function'
          ? accountSessions.activeMid()
          : null,
      gates: account.getGates(),
      mode: orchestrator.mode,
      status,
      notes: (Array.isArray(notes) ? notes : []).map((row) => ({
        ...row,
        noteFile: noteRelativeFileOf(row?.id),
      })),
      collections,
      collectionsComplete,
      tasks: tasks.tasks,
      subscriptions: subscriptions.subscriptions,
      updatedAt,
      watch: watch && typeof watch.getStatus === 'function' ? watch.getStatus() : null,
      autoSync: autoSync && typeof autoSync.getStatus === 'function' ? autoSync.getStatus() : null,
      templates: templateListing.templates,
      snapshots: snapshotsSummary,
      journal: journalSummary,
      sources: sourceRows,
      // N-03: version + per-intent counts only; bodies stay behind
      // describe_catalog / get_catalog_entry so bootstrap stays light.
      catalog: catalogSummary(),
      settings: describeSettings(config),
      editorialCapabilities: editorialCapabilities(injectedEditorialCtx ?? options.ctx ?? {}, {
        threshold: editorialSettingsOf(config).assessment.threshold,
      }),
      warnings: [
        ...tasks.warnings,
        ...subscriptions.warnings,
        ...collectionWarnings,
        ...templateListing.warnings,
        ...snapshotWarnings,
      ],
    }
  }

  let depsCache = null
  async function probeDepsCached() {
    const cachedAt = depsCache ? depsCache.at : 0
    const current = typeof now === 'function' ? new Date(now()).getTime() : Date.now()
    if (depsCache && current - cachedAt < 10_000) return depsCache.value
    let report = null
    try {
      report = await depsProbe({ ctx: options.ctx, config, workspaceRoot: paths.workspaceRoot })
    } catch (cause) {
      report = {
        ok: false,
        error: { code: 'DEPS_PROBE_FAILED', message: messageOf(cause) },
        deps: {},
        missing: [],
      }
    }
    depsCache = { at: current, value: report }
    return report
  }

  async function dispatchAction(action, payload = {}) {
    switch (action) {
      case 'bootstrap':
      case 'refresh':
        return buildBootstrap()

      case 'get_ai_settings': {
        const runtimeCtx = injectedEditorialCtx ?? options.ctx ?? {}
        let info
        try {
          info = await editorialRuntimeInfo(runtimeCtx, config)
        } catch (cause) {
          fail('AI_SETTINGS_UNAVAILABLE', '读取模型与提示词设置失败：' + messageOf(cause), 409)
        }
        const capability = editorialCapabilities(runtimeCtx, {
          threshold: info.settings.assessment.threshold,
        })
        const teamReason = capability.team?.reason || capability.team?.message || '当前宿主未提供可安全隔离的团队协作运行入口'
        return {
          ok: true,
          settings: info.settings,
          providers: Array.isArray(info.catalog?.providers) ? info.catalog.providers : [],
          hostDefault: info.catalog?.default ?? null,
          catalog: {
            ok: info.catalog?.ok !== false,
            code: info.catalog?.code ?? null,
            message: info.catalog?.message ?? null,
            errors: Array.isArray(info.catalog?.errors) ? info.catalog.errors : [],
          },
          defaults: info.templates.defaults,
          stages: info.capabilities.stages,
          capabilities: {
            teamCollaboration: {
              available: capability.team?.available === true,
              code: capability.team?.code ?? null,
              reason: teamReason,
            },
            workspaceWrite: {
              available: capability.team?.available === true && capability.team?.workspaceWrite === true,
              permission: 'workspace-write',
              reason: capability.team?.available === true ? '协作任务固定使用宿主 workspace-write 权限' : teamReason,
            },
            model: capability.model,
            web: capability.web,
          },
        }
      }

      case 'describe_catalog': {
        const result = describeCatalog()
        if (!result.ok) fail(result.code ?? 'CATALOG_READ_FAILED', '目录读取失败')
        return result
      }

      case 'get_catalog_entry': {
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!id) fail('CATALOG_ID_REQUIRED', 'get_catalog_entry 需要 id', 400)
        const result = getCatalogEntry(id)
        if (!result.ok) fail(result.code, result.message ?? '目录条目不存在', 404)
        return result
      }

      case 'get_note': {
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!id) fail('ID_REQUIRED', 'get_note 需要 note id', 400)
        const result = orchestrator.getNote(id)
        if (!result || result.ok === false) {
          const code = result?.code === 'NOTE_NOT_FOUND' ? 'NOT_FOUND' : result?.code ?? 'NOTE_READ_FAILED'
          fail(code, result?.message ?? '笔记读取失败')
        }
        if (noteLifecycle && typeof noteLifecycle.editableView === 'function') {
          return {
            note: result.note,
            noteFile: noteRelativeFileOf(id),
            revision: noteContentHash(result.note),
            editable: noteLifecycle.editableView(result.note),
          }
        }
        return { note: result.note, noteFile: noteRelativeFileOf(id) }
      }

      case 'list_notes': {
        const filter = isPlainObject(payload.filter) ? payload.filter : {}
        if (typeof payload.collectionId === 'string' && payload.collectionId) {
          filter.collectionId = payload.collectionId
        }
        return { notes: store.listNotes(filter) }
      }

      case 'list_assessments': {
        const filter = isPlainObject(payload.filter) ? payload.filter : {}
        const limit = Number.isInteger(payload.limit) ? payload.limit : Number.isInteger(filter.limit) ? filter.limit : 50
        const status = ['included', 'not_worthy', 'insufficient'].includes(payload.status)
          ? payload.status
          : ['included', 'not_worthy', 'insufficient'].includes(filter.status) ? filter.status : null
        const result = typeof orchestrator.listAssessments === 'function'
          ? orchestrator.listAssessments({ limit, status })
          : { ok: true, assessments: [], total: 0, counts: { included: 0, not_worthy: 0, insufficient: 0 } }
        return { ok: true, ...result }
      }

      case 'list_collections': {
        try {
          const collections = typeof store.listCollections === 'function' ? store.listCollections() : []
          return { collections }
        } catch (cause) {
          fail(typeof cause?.code === 'string' ? cause.code : 'COLLECTIONS_READ_FAILED', messageOf(cause))
        }
      }

      case 'get_collection': {
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!id) fail('COLLECTION_ID_REQUIRED', 'get_collection 需要收藏夹 id', 400)
        let collection = null
        try {
          collection = typeof store.readCollection === 'function' ? store.readCollection(id) : null
        } catch (cause) {
          const code = typeof cause?.code === 'string' ? cause.code : 'COLLECTION_READ_FAILED'
          fail(code === 'COLLECTION_NOT_FOUND' ? 'COLLECTION_NOT_FOUND' : code, messageOf(cause), code === 'COLLECTION_NOT_FOUND' ? 404 : 200)
        }
        if (!collection) fail('COLLECTION_NOT_FOUND', '收藏夹不存在', 404)
        return { collection }
      }

      case 'sync_favorites': {
        if (typeof account.syncFavorites !== 'function') {
          fail('NOT_CONFIGURED', '账号收藏夹能力未接入', 400)
        }
        const result = await account.syncFavorites(payload)
        if (!result || result.ok === false) {
          fail(result?.code ?? 'FAVORITES_SYNC_FAILED', result?.message ?? '收藏夹同步失败')
        }
        return result
      }

      case 'favorite_duplicates': {
        if (typeof account.favoriteDuplicates !== 'function') {
          fail('NOT_CONFIGURED', '账号收藏夹能力未接入', 400)
        }
        const result = await account.favoriteDuplicates(payload)
        if (!result || result.ok === false) {
          fail(result?.code ?? 'FAVORITES_AUDIT_FAILED', result?.message ?? '重复收藏检测失败')
        }
        return result
      }

      case 'organize_favorites': {
        if (typeof account.organizeFavorites !== 'function') {
          fail('NOT_CONFIGURED', '账号收藏夹能力未接入', 400)
        }
        if (payload.snapshot !== undefined) {
          fail(
            'SNAPSHOT_NOT_ACCEPTED',
            '不接受客户端快照；整理前请重新预览，由服务器读取真实账户',
            400,
          )
        }
        // The panel may only drive the organizer with these fields. Everything
        // else (folderId, mid, snapshot, ...) is dropped; the account snapshot
        // always comes from the real transport.
        const organizeInput = {}
        for (const key of ['dryRun', 'policy', 'keep', 'targetByBvid', 'confirm', 'planId']) {
          if (payload[key] !== undefined) organizeInput[key] = payload[key]
        }
        const result = await account.organizeFavorites(organizeInput)
        if (!result || result.ok === false) {
          fail(result?.code ?? 'FAVORITES_ORGANIZE_FAILED', result?.message ?? '整理收藏夹失败')
        }
        // The account confirmed each removal; mirror those exact steps into the
        // local collection indexes so the panel does not show stale counts.
        if (result.requestSent === true && Array.isArray(result.completed)) {
          try {
            const mirrored = store.applyFavoriteRemovals(result.completed)
            if (mirrored && mirrored.updated.length > 0) {
              result.localIndex = mirrored.updated
            }
          } catch (cause) {
            result.localIndexError = {
              code: typeof cause?.code === 'string' ? cause.code : 'LOCAL_INDEX_UPDATE_FAILED',
              message: messageOf(cause),
            }
          }
        }
        return result
      }

      case 'set_bili_cookie': {
        if (!credentials || typeof credentials.setCookie !== 'function') {
          fail('NOT_CONFIGURED', '宿主凭据服务不可用', 400)
        }
        const raw = typeof payload.cookie === 'string' ? payload.cookie : ''
        const prevSessionMid = account?.status?.()?.session?.mid ?? null
        const result = await credentials.setCookie(raw)
        if (!result || result.ok !== true) {
          fail(result?.code ?? 'COOKIE_WRITE_FAILED', result?.message ?? 'Cookie 保存失败')
        }
        await refreshAutoSyncAccountAfterLogin()
        let profileWarning = ''
        if (accountSessions && typeof accountSessions.afterCookieSaved === 'function') {
          try {
            const recorded = await accountSessions.afterCookieSaved(raw, prevSessionMid)
            if (recorded && recorded.warning) profileWarning = recorded.warning
          } catch {
            // Active cookie is already saved; profile mirroring never fails it.
          }
        }
        return { ok: true, stored: true, configured: true, ...(profileWarning ? { warning: profileWarning } : {}) }
      }

      case 'clear_bili_cookie': {
        if (!credentials || typeof credentials.clearCookie !== 'function') {
          fail('NOT_CONFIGURED', '宿主凭据服务不可用', 400)
        }
        const result = await credentials.clearCookie()
        if (!result || result.ok !== true) {
          fail(result?.code ?? 'COOKIE_CLEAR_FAILED', result?.message ?? 'Cookie 清除失败')
        }
        if (result.cleared !== true) {
          fail(
            result?.code ?? 'COOKIE_STILL_CONFIGURED',
            result?.message ?? 'Cookie 仍处于配置状态，未能确认清除',
          )
        }
        notifyAutoSyncAccount({ mid: null, authenticated: false })
        if (accountSessions && typeof accountSessions.noteActiveCookieCleared === 'function') {
          try { await accountSessions.noteActiveCookieCleared() } catch { /* active cookie already cleared */ }
        }
        // An explicit logout revokes the account-write grant immediately and
        // persists the revocation; logging in again must never revive it.
        let revocation = null
        try {
          if (typeof account.revokeWriteGrant === 'function') {
            revocation = await account.revokeWriteGrant({ reason: 'logout' })
          }
        } catch {
          revocation = null
        }
        return { ok: true, cleared: true, ...(revocation ? { authorization: revocation.authorization ?? null } : {}) }
      }

      case 'list_accounts': {
        if (!accountSessions) {
          return { ok: true, multiAccountAvailable: false, activeMid: null, accounts: [] }
        }
        const status = typeof account.status === 'function' ? account.status() : null
        const session = isPlainObject(status?.session) ? status.session : null
        if (session && session.authenticated === true && session.mid) {
          try {
            accountSessions.adoptCurrentLogin({ mid: session.mid, uname: session.uname || '' })
            await accountSessions.ensureProfileCookieStored(session.mid)
          } catch {
            // Listing saved accounts must still succeed if mirroring failed.
          }
        }
        return accountProfilesPayload()
      }

      case 'switch_account': {
        const manager = requireAccountSessions()
        const res = await manager.switchAccount({ mid: payload.mid })
        if (!res || res.ok !== true) {
          fail(res?.code ?? 'ACCOUNT_SWITCH_FAILED', res?.message ?? '切换账号失败')
        }
        const profiles = await accountProfilesPayload()
        return { ...res, accounts: profiles.accounts }
      }

      case 'logout_account': {
        const manager = requireAccountSessions()
        const res = await manager.logoutAccount({ mid: payload.mid })
        if (!res || res.ok !== true) {
          fail(res?.code ?? 'LOGOUT_FAILED', res?.message ?? '退出账号失败')
        }
        notifyAutoSyncAccount({ mid: null, authenticated: false })
        const profiles = await accountProfilesPayload()
        return { ...res, accounts: profiles.accounts }
      }

      case 'remove_account': {
        const manager = requireAccountSessions()
        const res = await manager.removeAccount({ mid: payload.mid })
        if (!res || res.ok !== true) {
          fail(res?.code ?? 'REMOVE_ACCOUNT_FAILED', res?.message ?? '清除账号失败')
        }
        const profiles = await accountProfilesPayload()
        return { ...res, accounts: profiles.accounts }
      }

      case 'list_account_local_assets': {
        if (!accountLocalCleanup) {
          return { ok: true, unavailable: true, activeMid: null, targetMid: null, owners: [], folders: [], notes: [] }
        }
        try {
          return accountLocalCleanup.listAccountLocalAssets({ mid: payload.mid })
        } catch (cause) {
          const code = typeof cause?.code === 'string' ? cause.code : 'LOCAL_ASSETS_LIST_FAILED'
          const status = code === 'INVALID_ACCOUNT_MID' ? 400 : 500
          fail(code, messageOf(cause), status)
        }
      }

      case 'remove_account_local_assets': {
        if (!accountLocalCleanup) fail('LOCAL_ASSETS_CLEANUP_UNAVAILABLE', '本地文件清理能力未接入', 503)
        let result
        try {
          result = accountLocalCleanup.removeSelectedLocalAssets(payload)
        } catch (cause) {
          const code = typeof cause?.code === 'string' ? cause.code : 'LOCAL_ASSETS_REMOVE_FAILED'
          const badRequest = ['INVALID_PAYLOAD', 'INVALID_ACCOUNT_MID', 'INVALID_IDS', 'CONFIRM_REQUIRED'].includes(code)
          fail(code, messageOf(cause), badRequest ? 400 : 500)
        }
        if (Array.isArray(result.deletedPaths) && result.deletedPaths.length && typeof cleanupFolderWorkspaces === 'function') {
          try {
            await cleanupFolderWorkspaces(result.deletedPaths)
          } catch (cause) {
            result.workspaceWarning = messageOf(cause)
            if (result.ok) result.ok = false
          }
        }
        // Never echo internal absolute paths to the client beyond safe relative info.
        delete result.deletedPaths
        return result
      }

      case 'login_qr': {
        if (!account || typeof account.loginQr !== 'function') {
          fail('NOT_CONFIGURED', '账号能力未接入', 400)
        }
        const result = await account.loginQr({})
        if (!result || result.ok !== true) {
          fail(result?.code ?? 'LOGIN_QR_FAILED', result?.message ?? '扫码登录不可用')
        }
        return { ok: true, url: result.url, qrcodeKey: result.qrcodeKey }
      }

      case 'login_qr_poll': {
        if (!account || typeof account.loginQrPoll !== 'function') {
          fail('NOT_CONFIGURED', '账号能力未接入', 400)
        }
        const key = typeof payload.qrcodeKey === 'string' ? payload.qrcodeKey : ''
        const result = await account.loginQrPoll({ qrcodeKey: key })
        if (!result || result.ok !== true) {
          fail(result?.code ?? 'LOGIN_QR_FAILED', result?.message ?? '扫码登录失败')
        }
        // Waiting, scanned and expired are normal poll states. Only a finished
        // login writes credentials, and the cookie never leaves the host.
        if (result.state !== 'done') return { ok: true, state: result.state || 'waiting' }
        if (!credentials || typeof credentials.setCookie !== 'function') {
          fail('NOT_CONFIGURED', '宿主凭据服务不可用', 400)
        }
        const prevSessionMid = account?.status?.()?.session?.mid ?? null
        const saved = await credentials.setCookie(result.cookie)
        if (!saved || saved.ok !== true) {
          fail(saved?.code ?? 'COOKIE_WRITE_FAILED', saved?.message ?? 'Cookie 保存失败')
        }
        await refreshAutoSyncAccountAfterLogin()
        let profileWarning = ''
        if (accountSessions && typeof accountSessions.afterCookieSaved === 'function') {
          try {
            const recorded = await accountSessions.afterCookieSaved(result.cookie, prevSessionMid)
            if (recorded && recorded.warning) profileWarning = recorded.warning
          } catch {
            // Cookie is already saved in host credentials.
          }
        }
        return { ok: true, state: 'done', stored: true, ...(profileWarning ? { warning: profileWarning } : {}) }
      }

      case 'kb_search': {
        const query = typeof payload.query === 'string' ? payload.query.trim() : ''
        if (!query) fail('QUERY_REQUIRED', 'kb_search 需要检索词', 400)
        let limit = 10
        if (payload.limit !== undefined) {
          if (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > 50) {
            fail('INVALID_LIMIT', 'limit 必须是 1 到 50 之间的整数', 400)
          }
          limit = payload.limit
        }
        const result = orchestrator.kbSearch(query, { limit })
        if (!result || result.ok === false) {
          fail(result?.code ?? 'KB_SEARCH_FAILED', result?.message ?? '知识库检索失败')
        }
        return { query: result.query ?? query, hits: result.hits ?? [] }
      }

      case 'export_note': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!noteId) fail('NOTE_ID_REQUIRED', 'export_note 需要 noteId', 400)
        const format = payload.format === undefined ? 'markdown' : payload.format
        if (format !== 'markdown' && format !== 'html') {
          fail('INVALID_EXPORT_FORMAT', 'export_note.format 只接受 markdown 或 html', 400)
        }
        let note = null
        let versionId = null
        if (typeof payload.versionId === 'string' && payload.versionId.trim()) {
          versionId = payload.versionId.trim()
          try {
            const versioned = store.getNoteVersion(noteId, versionId)
            note = versioned.note
          } catch (cause) {
            fail(
              typeof cause?.code === 'string' ? cause.code : 'NOTE_VERSION_READ_FAILED',
              messageOf(cause),
              cause?.code === 'NOTE_VERSION_NOT_FOUND' ? 404 : 200,
            )
          }
        } else {
          const got = orchestrator.getNote(noteId)
          if (!got || got.ok === false) {
            fail(
              got?.code === 'NOTE_NOT_FOUND' ? 'NOTE_NOT_FOUND' : got?.code ?? 'NOTE_READ_FAILED',
              got?.message ?? '笔记不存在',
              got?.code === 'NOTE_NOT_FOUND' ? 404 : 200,
            )
          }
          note = got.note
        }
        let template = null
        if (typeof note?.templateId === 'string' && note.templateId) {
          try {
            const read = readTemplate(paths, note.templateId)
            if (read && read.ok) template = read.template
          } catch { template = null }
        }
        const content = format === 'html'
          ? renderNoteHtml(note, { template })
          : renderNoteMarkdown(note, { template })
        return {
          ok: true,
          noteId,
          ...(versionId ? { versionId } : {}),
          format,
          mime: format === 'html' ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8',
          filename: exportFileName(note, format === 'html' ? 'html' : 'md'),
          content,
          bytes: Buffer.byteLength(content, 'utf8'),
        }
      }

      case 'list_note_versions': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!noteId) fail('NOTE_ID_REQUIRED', 'list_note_versions 需要 noteId', 400)
        try {
          return {
            ok: true,
            noteId,
            keep: versionsSettingsOf(config).keep,
            versions: typeof store.listNoteVersions === 'function' ? store.listNoteVersions(noteId) : [],
          }
        } catch (cause) {
          fail(typeof cause?.code === 'string' ? cause.code : 'NOTE_VERSION_LIST_FAILED', messageOf(cause))
        }
        break
      }

      case 'restore_note_version': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        const versionId = typeof payload.versionId === 'string' ? payload.versionId.trim() : ''
        if (!noteId || !versionId) fail('NOTE_ID_REQUIRED', 'restore_note_version 需要 noteId 与 versionId', 400)
        if (payload.confirm !== true) {
          fail('CONFIRM_REQUIRED', '恢复历史版本需要 confirm:true（旧版会被保留为历史，当前版也会先归档）', 400)
        }
        try {
          const result = store.restoreNoteVersion(noteId, versionId)
          return {
            ok: true,
            noteId,
            restoredFrom: versionId,
            note: result.note,
            versions: typeof store.listNoteVersions === 'function' ? store.listNoteVersions(noteId) : [],
          }
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'NOTE_VERSION_RESTORE_FAILED',
            messageOf(cause),
            cause?.code === 'NOTE_VERSION_NOT_FOUND' ? 404 : 200,
          )
        }
        break
      }

      case 'update_note_details':
        return runLifecycle('updateDetails', payload)

      case 'trash_note':
        return runLifecycle('trashNote', payload)

      case 'list_note_trash':
        return runLifecycle('listTrash', payload)

      case 'restore_note_from_trash':
        return runLifecycle('restoreFromTrash', payload)

      case 'purge_note_from_trash':
        return runLifecycle('purgeFromTrash', payload)

      case 'evidence_frame': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!noteId) fail('NOTE_ID_REQUIRED', 'evidence_frame 需要 noteId', 400)
        const got = orchestrator.getNote(noteId)
        if (!got || got.ok === false) {
          fail(
            got?.code === 'NOTE_NOT_FOUND' ? 'NOTE_NOT_FOUND' : got?.code ?? 'NOTE_READ_FAILED',
            got?.message ?? '笔记不存在',
            got?.code === 'NOTE_NOT_FOUND' ? 404 : 200,
          )
        }
        const claimId = typeof payload.claimId === 'string' && payload.claimId.trim() ? payload.claimId.trim() : undefined
        const sec = payload.sec === undefined || payload.sec === null ? undefined : payload.sec
        const frame = await evidenceFrameForNote({
          paths, note: got.note, claimId, sec, config,
          ...(frameExtractor ? { extractFrame: frameExtractor } : {}),
        })
        if (!frame || frame.ok !== true) {
          fail(frame?.code ?? 'FRAME_FAILED', frame?.message ?? '没有取到该秒画面')
        }
        return frame
      }

      case 'speech_status':
        await refreshSpeechCredentials(getSpeechService())
        return speechStatus(getSpeechService(), config)

      case 'speech_prepare': {
        const providerId = typeof payload.providerId === 'string' ? payload.providerId.trim() : ''
        if (!providerId) fail('ASR_PROVIDER_REQUIRED', 'speech_prepare 需要 providerId', 400)
        await refreshSpeechCredentials(getSpeechService())
        const prepared = prepareSpeechProvider(getSpeechService(), providerId, {
          ...(typeof payload.downloadSource === 'string' ? { downloadSource: payload.downloadSource } : {}),
        })
        if (!prepared.ok) fail(prepared.code ?? 'SPEECH_PREPARE_FAILED', prepared.message ?? '语音模型准备失败')
        return { ...speechStatus(getSpeechService(), config), preparedProviderId: prepared.providerId }
      }

      case 'speech_cancel': {
        const providerId = typeof payload.providerId === 'string' ? payload.providerId.trim() : ''
        if (!providerId) fail('ASR_PROVIDER_REQUIRED', 'speech_cancel 需要 providerId', 400)
        const cancelled = cancelSpeechProvider(getSpeechService(), providerId)
        if (!cancelled.ok) fail(cancelled.code ?? 'SPEECH_CANCEL_FAILED', cancelled.message ?? '取消语音模型准备失败')
        return { ...speechStatus(getSpeechService(), config), cancelledProviderId: providerId }
      }

      case 'speech_set_api_key': {
        const service = getSpeechService()
        const providerId = typeof payload.providerId === 'string' ? payload.providerId.trim() : ''
        if (!providerId) fail('ASR_PROVIDER_REQUIRED', 'speech_set_api_key 需要 providerId', 400)
        if (typeof payload.apiKey !== 'string') fail('INVALID_API_KEY', '请输入 API Key')
        if (!service || typeof service.setApiKey !== 'function') fail('SPEECH_UNAVAILABLE', '当前宿主未提供语音识别服务')
        try {
          await service.setApiKey(providerId, payload.apiKey)
        } catch (cause) {
          if (cause instanceof ApiError) throw cause
          if (cause && typeof cause.code === 'string' && cause.code) fail(cause.code, messageOf(cause))
          throw cause
        }
        return { ...speechStatus(service, config), updatedProviderId: providerId }
      }

      case 'speech_clear_api_key': {
        const service = getSpeechService()
        const providerId = typeof payload.providerId === 'string' ? payload.providerId.trim() : ''
        if (!providerId) fail('ASR_PROVIDER_REQUIRED', 'speech_clear_api_key 需要 providerId', 400)
        if (!service || typeof service.clearApiKey !== 'function') fail('SPEECH_UNAVAILABLE', '当前宿主未提供语音识别服务')
        try {
          await service.clearApiKey(providerId)
        } catch (cause) {
          if (cause instanceof ApiError) throw cause
          if (cause && typeof cause.code === 'string' && cause.code) fail(cause.code, messageOf(cause))
          throw cause
        }
        return { ...speechStatus(service, config), clearedProviderId: providerId }
      }

      case 'speech_remove_model': {
        const service = getSpeechService()
        const providerId = typeof payload.providerId === 'string' ? payload.providerId.trim() : ''
        if (!providerId) fail('ASR_PROVIDER_REQUIRED', 'speech_remove_model 需要 providerId', 400)
        if (!service || typeof service.removeModel !== 'function') fail('SPEECH_UNAVAILABLE', '当前宿主未提供语音识别服务')
        try {
          await service.removeModel(providerId)
        } catch (cause) {
          if (cause instanceof ApiError) throw cause
          if (cause && typeof cause.code === 'string' && cause.code) fail(cause.code, messageOf(cause))
          throw cause
        }
        return { ...speechStatus(service, config), removedProviderId: providerId }
      }

      case 'export_bundle': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!noteId) fail('NOTE_ID_REQUIRED', 'export_bundle 需要 noteId', 400)
        const bundleId = typeof payload.bundleId === 'string' ? payload.bundleId : undefined
        try {
          const result = exportBundle(store, { noteId, bundleId, now })
          return {
            bundleId: result.bundleId,
            path: result.path,
            hash: result.hash,
            missingSources: Array.isArray(result.manifest?.missingSources)
              ? result.manifest.missingSources
              : [],
          }
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'EXPORT_FAILED',
            messageOf(cause),
          )
        }
        break
      }

      case 'import_bundle': {
        const bundlePath = typeof payload.path === 'string' ? payload.path.trim() : ''
        if (!bundlePath) fail('BUNDLE_PATH_REQUIRED', 'import_bundle 需要 bundle 路径', 400)
        const result = importBundle(store, { path: bundlePath, cwd: paths.workspaceRoot, now })
        if (!result || result.ok === false) {
          const detail = Array.isArray(result?.errors) && result.errors[0]?.message
            ? result.errors[0].message
            : null
          fail(result?.code ?? 'IMPORT_FAILED', detail ?? 'bundle 导入失败')
        }
        return {
          bundleId: result.bundleId,
          path: result.path,
          hash: result.hash,
          imported: result.imported ?? [],
          conflicts: result.conflicts ?? [],
          skipped: result.skipped ?? [],
          sourceConflicts: result.sourceConflicts ?? [],
          mergeQueuePath: result.mergeQueuePath ?? null,
        }
      }

      case 'account_status': {
        let auth = null
        try {
          if (typeof account.authStatus === 'function') auth = await account.authStatus()
        } catch (cause) {
          auth = { ok: false, code: 'AUTH_STATUS_FAILED', message: messageOf(cause) }
        }
        const accountStatus = account.status()
        const report = await probeDepsCached()
        const probe = authProbeOf(auth)
        // `authenticated:null` means the probe could not tell (timeout, 412/429,
        // transient transport error). Never interpret that as a logout or reset
        // the scheduler's saved plan because of a read-only status check.
        if (probe.authenticated === true) {
          notifyAutoSyncAccount({
            mid: auth?.mid ?? accountStatus?.session?.mid ?? null,
            authenticated: true,
          })
        } else if (probe.authenticated === false) {
          notifyAutoSyncAccount({ mid: null, authenticated: false })
        }
        const lastKnown = isPlainObject(accountStatus?.lastKnown)
          ? accountStatus.lastKnown
          : null
        const lastAuthenticated =
          lastKnown && typeof lastKnown.authenticated === 'boolean'
            ? lastKnown.authenticated
            : null
        let multiAccountSummary = null
        if (accountSessions) {
          const liveMid = Number.isSafeInteger(Number(auth?.mid)) && Number(auth.mid) > 0 ? Number(auth.mid) : null
          // Adopt an existing legacy cookie login into per-mid storage once,
          // so the dropdown can offer instant switching without re-login.
          if (probe.authenticated === true && liveMid) {
            try {
              accountSessions.adoptCurrentLogin({ mid: liveMid, uname: auth?.uname || '' })
              await accountSessions.ensureProfileCookieStored(liveMid)
            } catch { /* profile mirroring is best effort */ }
          }
          try { multiAccountSummary = await accountProfilesPayload() } catch { multiAccountSummary = null }
        }
        return {
          state: probe.state,
          authenticated: probe.authenticated,
          auth: auth ? {
            ok: auth.ok !== false,
            code: auth.code ?? null,
            authenticated: auth.authenticated === true,
            mid: Number.isSafeInteger(auth.mid) ? auth.mid : null,
            uname: typeof auth.uname === 'string' ? auth.uname : '',
            requestSent:
              auth.requestSent === true
                ? true
                : auth.requestSent === false
                  ? false
                  : 'unknown',
            ...(Number.isInteger(auth.status) ? { status: auth.status } : {}),
            ...(Number.isInteger(auth.httpStatus) ? { httpStatus: auth.httpStatus } : {}),
            ...(Number.isInteger(auth.apiCode) ? { apiCode: auth.apiCode } : {}),
            ...(typeof auth.message === 'string' && auth.message
              ? { message: auth.message }
              : {}),
            ...(lastKnown
              ? {
                  previous: {
                    authenticated: lastKnown.authenticated === true,
                    mid: Number.isSafeInteger(lastKnown.mid) ? lastKnown.mid : null,
                    uname: typeof lastKnown.uname === 'string' ? lastKnown.uname : '',
                    checkedAt:
                      typeof lastKnown.checkedAt === 'string' ? lastKnown.checkedAt : null,
                  },
                }
              : {}),
          } : null,
          lastKnown,
          lastAuthenticated,
          lastSignedIn: lastAuthenticated,
          activeAccountMid:
            accountSessions && typeof accountSessions.activeMid === 'function'
              ? accountSessions.activeMid()
              : null,
          accounts: multiAccountSummary ? multiAccountSummary.accounts : [],
          multiAccountAvailable: multiAccountSummary ? multiAccountSummary.multiAccountAvailable === true : false,
          ...(probe.error ? { authError: probe.error, error: probe.error } : {}),
          credentialAvailable: credentialAvailableOf(credentials),
          credentialSource:
            isPlainObject(accountStatus?.credential) &&
            typeof accountStatus.credential.source === 'string'
              ? accountStatus.credential.source
              : null,
          mode: accountStatus.mode,
          gate: accountStatus.gate,
          gates: accountStatus.gates,
          ...(accountStatus.authorization ? { authorization: accountStatus.authorization } : {}),
          ...(autoSync && typeof autoSync.getStatus === 'function' ? { autoSync: autoSync.getStatus() } : {}),
          actions: accountStatus.actions,
          ...(Array.isArray(accountStatus.supportedActions)
            ? { supportedActions: accountStatus.supportedActions }
            : {}),
          // The settings panel needs the locally synced folders to offer a
          // target/source picker before another sync. This is a local index
          // summary, not a claim that the remote account was just re-read.
          collections: (() => {
            try {
              return typeof store.listCollections === 'function'
                ? store.listCollections().filter((row) => !(row && row.local && row.local.archivedAt) && collectionVisibleForActiveAccount(row))
                : []
            } catch {
              return []
            }
          })(),
          transportConfigured: accountStatus.transportConfigured === true,
          deps: isPlainObject(report?.deps) ? report.deps : {},
          missing: Array.isArray(report?.missing) ? report.missing : [],
          checkedAt: typeof report?.checkedAt === 'string' ? report.checkedAt : null,
          ...(probe.error
            ? {}
            : report?.ok === false && report.error
              ? { error: report.error }
              : {}),
        }
      }

      case 'update_workspace_location': {
        if (typeof relocateWorkspace !== 'function') {
          fail('SETTINGS_UNAVAILABLE', '当前宿主没有提供工作区设置能力', 409)
        }
        const targetPath = typeof payload.path === 'string' ? payload.path.trim() : ''
        const targetName = typeof payload.name === 'string' ? payload.name.trim() : ''
        if (!targetPath) fail('WORKSPACE_PATH_REQUIRED', '请填写保存位置', 400)
        if (!targetName) fail('WORKSPACE_NAME_REQUIRED', '请填写文件夹名称', 400)
        try {
          return await relocateWorkspace({ path: targetPath, name: targetName })
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'WORKSPACE_MOVE_FAILED',
            messageOf(cause),
          )
        }
        break
      }

      case 'set_gate': {
        if (typeof payload.gate !== 'string' || !payload.gate) {
          fail('GATE_REQUIRED', 'set_gate 需要 gate 名称', 400)
        }
        if (typeof payload.value !== 'boolean') {
          fail('GATE_VALUE_REQUIRED', 'set_gate 的 value 必须是布尔值', 400)
        }
        try {
          return account.setGate(payload.gate, payload.value)
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'INVALID_GATE',
            messageOf(cause),
          )
        }
        break
      }

      case 'write_action': {
        const result = await account.writeAction(payload)
        return result
      }

      case 'get_write_grant': {
        if (typeof account.getWriteGrantStatus !== 'function') {
          fail('NOT_CONFIGURED', '账号写入授权能力未接入', 409)
        }
        return await account.getWriteGrantStatus()
      }

      case 'enable_write_grant': {
        if (typeof account.enableWriteGrant !== 'function') {
          fail('NOT_CONFIGURED', '账号写入授权能力未接入', 409)
        }
        const result = await account.enableWriteGrant(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(result?.code ?? 'GRANT_ENABLE_FAILED', result?.message ?? '无法开启账号写入授权')
        }
        return result
      }

      case 'begin_write_grant': {
        if (typeof account.beginWriteGrant !== 'function') {
          fail('NOT_CONFIGURED', '账号写入授权能力未接入', 409)
        }
        const result = await account.beginWriteGrant(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(result?.code ?? 'GRANT_BEGIN_FAILED', result?.message ?? '无法开始写入授权', 200, result)
        }
        return result
      }

      case 'confirm_write_grant': {
        if (typeof account.confirmWriteGrant !== 'function') {
          fail('NOT_CONFIGURED', '账号写入授权能力未接入', 409)
        }
        const result = await account.confirmWriteGrant(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(result?.code ?? 'GRANT_CONFIRM_FAILED', result?.message ?? '无法确认写入授权', 200, result)
        }
        return result
      }

      case 'revoke_write_grant': {
        if (typeof account.revokeWriteGrant !== 'function') {
          fail('NOT_CONFIGURED', '账号写入授权能力未接入', 409)
        }
        const result = await account.revokeWriteGrant(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(result?.code ?? 'GRANT_REVOKE_FAILED', result?.message ?? '无法撤销写入授权', 200, result)
        }
        return result
      }

      case 'list_account_groups': {
        if (typeof account.listRelationGroups !== 'function') {
          fail('NOT_CONFIGURED', '关注分组读取能力未接入', 409)
        }
        const result = await account.listRelationGroups(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(result?.code ?? 'GROUP_READ_FAILED', result?.message ?? '读取关注分组失败', 200, result)
        }
        return result
      }

      case 'reconcile_account_write': {
        if (typeof account.reconcileAccountWrite !== 'function') {
          fail('NOT_CONFIGURED', '写入核对能力未接入', 409)
        }
        const result = await account.reconcileAccountWrite(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(result?.code ?? 'RECONCILE_WRITE_FAILED', result?.message ?? '核对写入结果失败', 200, result)
        }
        return result
      }

      case 'get_watch_rules': {
        const service = requireWatchService()
        const rules = service.getRules()
        const status = service.getStatus()
        let folders = []
        if (typeof service.listFolders === 'function') {
          const listing = await service.listFolders({ refresh: false })
          if (listing && listing.ok !== false && Array.isArray(listing.folders)) {
            folders = listing.folders
          }
        }
        const selectionRows = folders.length
          ? folders
          : Array.isArray(status && status.folders) ? status.folders : []
        const selection = isPlainObject(status && status.selection)
          ? status.selection
          : watchSelectionSummary(rules, selectionRows)
        return { rules, status, folders, selection }
      }

      case 'set_watch_rules': {
        const service = requireWatchService()
        if (!isPlainObject(payload.patch)) {
          fail('INVALID_PATCH', 'set_watch_rules 需要 patch 对象', 400)
        }
        const result = service.setRules(payload.patch)
        if (!result || result.ok === false) {
          fail(
            result?.code ?? 'RULES_WRITE_FAILED',
            result?.message ?? '轮询规则保存失败',
          )
        }
        // The tick selection is part of the host UI too: keep the workspace
        // registry mirror in step before acknowledging this save. The settings
        // page saves each tick immediately, so the panel, both sidebars and
        // the Agent status all converge on the same persisted rules.
        let workspaceSync = null
        if (typeof refreshFolderWorkspaces === 'function') {
          try {
            const refreshed = await refreshFolderWorkspaces()
            workspaceSync = refreshed && typeof refreshed === 'object'
              ? {
                  ok: refreshed.ok !== false,
                  skipped: refreshed.skipped === true,
                  visibleFolders: Array.isArray(refreshed.folders) ? refreshed.folders.length : null,
                }
              : { ok: true }
          } catch (cause) {
            workspaceSync = {
              ok: false,
              error: {
                code: typeof cause?.code === 'string' && cause.code ? cause.code : 'WORKSPACE_SYNC_FAILED',
                message: messageOf(cause),
              },
            }
          }
        }
        const status = service.getStatus()
        const selectionRows = Array.isArray(status && status.folders) ? status.folders : []
        const selection = isPlainObject(status && status.selection)
          ? status.selection
          : watchSelectionSummary(result.rules, selectionRows)
        return {
          rules: result.rules,
          status,
          selection,
          ...(workspaceSync ? { workspaceSync } : {}),
        }
      }

      case 'preview_watch': {
        const service = requireWatchService()
        const folderIds = readFolderIds(payload)
        if (payload.refresh !== undefined && typeof payload.refresh !== 'boolean') {
          fail('INVALID_REFRESH', 'refresh 必须是布尔值', 400)
        }
        if (payload.mode !== undefined && payload.mode !== 'auto' && payload.mode !== 'backfill') {
          fail('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'", 400)
        }
        if (
          payload.limit !== undefined &&
          (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > WATCH_MAX_PER_RUN)
        ) {
          fail('INVALID_LIMIT', `limit 必须是 1 到 ${WATCH_MAX_PER_RUN} 之间的整数`, 400)
        }
        const result = await service.preview({
          ...(folderIds === undefined ? {} : { folderIds }),
          refresh: payload.refresh === true,
          ...(payload.mode === undefined ? {} : { mode: payload.mode }),
          ...(payload.limit === undefined ? {} : { limit: payload.limit }),
          ...(payload.manual === true ? { manual: true } : {}),
        })
        if (!result || result.ok === false) {
          fail(result?.code ?? 'WATCH_PREVIEW_FAILED', result?.message ?? '预览失败')
        }
        return result
      }

      case 'run_watch_now': {
        const service = requireWatchService()
        const folderIds = readFolderIds(payload)
        if (payload.refresh !== undefined && typeof payload.refresh !== 'boolean') {
          fail('INVALID_REFRESH', 'refresh 必须是布尔值', 400)
        }
        if (payload.mode !== undefined && payload.mode !== 'auto' && payload.mode !== 'backfill') {
          fail('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'", 400)
        }
        if (
          payload.limit !== undefined &&
          (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > WATCH_MAX_PER_RUN)
        ) {
          fail('INVALID_LIMIT', `limit 必须是 1 到 ${WATCH_MAX_PER_RUN} 之间的整数`, 400)
        }
        const result = await service.runCycle({
          dryRun: payload.dryRun === true,
          manual: true,
          ...(payload.refresh === true ? { refresh: true } : {}),
          ...(folderIds === undefined ? {} : { folderIds }),
          ...(payload.mode === undefined ? {} : { mode: payload.mode }),
          ...(payload.limit === undefined ? {} : { limit: payload.limit }),
        })
        if (!result || result.ok === false) {
          fail(result?.code ?? 'POLL_FAILED', result?.message ?? '轮询没有完成')
        }
        return result
      }

      case 'list_templates': {
        const listing = listTemplateRows()
        return {
          templates: listing.templates,
          ...(listing.errors ? { errors: listing.errors } : {}),
          ...(listing.warnings.length > 0 ? { warnings: listing.warnings } : {}),
        }
      }

      case 'get_template': {
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!id) fail('TEMPLATE_ID_REQUIRED', 'get_template 需要模板 id', 400)
        seedTemplatesSafe()
        const result = templateApi.readTemplate(paths, id)
        if (!result || result.ok !== true) {
          fail(
            result?.code ?? 'TEMPLATE_NOT_FOUND',
            result?.message ?? '模板不存在',
            result?.code === 'TEMPLATE_NOT_FOUND' ? 404 : 200,
          )
        }
        return {
          template: result.template,
          prompt: result.prompt,
          version: result.version,
          builtin: result.builtin === true,
        }
      }

      case 'save_template': {
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!id) fail('TEMPLATE_ID_REQUIRED', 'save_template 需要模板 id', 400)
        if (payload.template === undefined || payload.template === null) {
          fail('TEMPLATE_INVALID', 'save_template 需要 template 对象或 JSON 字符串', 400)
        }
        if (payload.prompt !== undefined && typeof payload.prompt !== 'string') {
          fail('TEMPLATE_INVALID', 'prompt 必须是字符串', 400)
        }
        if (
          payload.baseVersion !== undefined &&
          payload.baseVersion !== null &&
          typeof payload.baseVersion !== 'string'
        ) {
          fail('TEMPLATE_INVALID', 'baseVersion 必须是字符串', 400)
        }
        seedTemplatesSafe()
        const result = templateApi.saveTemplate(paths, {
          id,
          template: payload.template,
          ...(payload.prompt === undefined ? {} : { prompt: payload.prompt }),
          ...(payload.baseVersion === undefined ? {} : { baseVersion: payload.baseVersion }),
          now: resolveNowIso(now),
        })
        if (!result || result.ok !== true) {
          fail(result?.code ?? 'TEMPLATE_INVALID', result?.message ?? '模板保存失败')
        }
        let builtin = false
        try {
          const read = templateApi.readTemplate(paths, id)
          if (read?.ok) builtin = read.builtin === true
        } catch {
          builtin = false
        }
        return {
          ok: true,
          id: result.id,
          version: result.version,
          file: result.file,
          promptFile: result.promptFile,
          historyFile: result.historyFile ?? null,
          builtin,
        }
      }

      case 'delete_template': {
        const id = typeof payload.id === 'string' ? payload.id.trim() : ''
        if (!id) fail('TEMPLATE_ID_REQUIRED', 'delete_template 需要模板 id', 400)
        const counts = collectTemplateUsage()
        const referenced = counts.get(id) ?? 0
        const result = templateApi.deleteTemplate(paths, {
          id,
          confirm: payload.confirm === true,
          referenced,
          now: resolveNowIso(now),
        })
        if (!result || result.ok !== true) {
          fail(result?.code ?? 'TEMPLATE_DELETE_FAILED', result?.message ?? '模板删除失败')
        }
        return { ok: true, id, referenced: 0 }
      }

      case 'video_ticket': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!NOTE_ID_RE.test(noteId)) fail('INVALID_NOTE_ID', 'noteId 无效', 400)
        const version = typeof payload.v === 'string' ? payload.v.trim() : ''
        if (!version) fail('VIDEO_VERSION_REQUIRED', '缺少快照版本 v', 400)
        if (version.length > 200) fail('INVALID_VIDEO_VERSION', '快照版本 v 无效', 400)
        let note = null
        try {
          note = store.getNote(noteId)
        } catch (cause) {
          note = null
        }
        if (!note) fail('VIDEO_NOT_FOUND', '本地原片不存在', 404)
        const snap = isPlainObject(note.snapshot) ? note.snapshot : null
        if (!snap || typeof snap.capturedAt !== 'string' || !snap.capturedAt.trim()) {
          fail('VIDEO_NOT_FOUND', '本地原片不存在', 404)
        }
        const versionMatches =
          version === snap.capturedAt ||
          (typeof snap.hash === 'string' && snap.hash.length > 0 && version === snap.hash)
        if (!versionMatches) {
          fail('SNAPSHOT_VERSION_MISMATCH', '本地原片快照已更新，请重新打开视频', 409)
        }
        const bvid = typeof snap.bvid === 'string' ? snap.bvid : ''
        const p = snap.p === undefined || snap.p === null ? 1 : snap.p
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || !Number.isSafeInteger(p) || p < 1 || p > 99999) {
          fail('VIDEO_NOT_FOUND', '本地原片不存在', 404)
        }
        const ref = { bvid, p, capturedAt: snap.capturedAt }
        const manifestRead = readSnapshotManifest(paths, ref)
        const readable =
          manifestRead &&
          (manifestRead.ok === true ||
            (manifestRead.code === 'SNAPSHOT_PARTIAL' && isPlainObject(manifestRead.manifest)))
        if (
          !readable ||
          !isPlainObject(manifestRead.manifest) ||
          typeof manifestRead.dir !== 'string'
        ) {
          fail('VIDEO_NOT_FOUND', '本地原片备份不存在', 404)
        }
        const manifest = manifestRead.manifest
        const video = isPlainObject(manifest.videoBackup) ? manifest.videoBackup : null
        const videoRelPath = video ? findSnapshotVideoBackup(manifestRead.dir, manifest) : null
        if (
          !video ||
          video.status !== 'ok' ||
          !isVideoBackupFile(video.path) ||
          !videoRelPath ||
          videoRelPath !== video.path
        ) {
          fail('VIDEO_NOT_FOUND', '本地原片备份不存在', 404)
        }
        const located = resolveSnapshotFile(paths, { ...ref, file: videoRelPath })
        if (!located || located.ok !== true || typeof located.path !== 'string') {
          fail('VIDEO_NOT_FOUND', '本地原片备份不存在', 404)
        }
        let stat
        try {
          stat = fs.statSync(located.path)
        } catch {
          fail('VIDEO_NOT_FOUND', '本地原片备份不可读', 404)
        }
        if (!stat.isFile() || stat.size <= 0 || !Number.isSafeInteger(stat.size)) {
          fail('VIDEO_NOT_FOUND', '本地原片备份不可读', 404)
        }
        if (Number.isSafeInteger(video.bytes) && video.bytes > 0 && stat.size !== video.bytes) {
          fail('VIDEO_STATE_CHANGED', '本地原片与快照记录不一致，请重新抓取网页存档', 409)
        }
        const current = typeof now === 'function' ? now() : new Date()
        const nowMs = current instanceof Date ? current.getTime() : Number(current)
        const ticket = createVideoDirectTicket(videoDirectSecret, noteId, version, {
          now: () => nowMs,
        })
        if (!ticket) fail('VIDEO_DIRECT_UNAVAILABLE', '当前宿主不支持本地原片直连', 503)
        let origin = ''
        try {
          origin = typeof videoDirectOrigin === 'string'
            ? videoDirectOrigin
            : videoDirectOrigin && typeof videoDirectOrigin.then === 'function'
              ? await videoDirectOrigin
              : ''
        } catch (cause) {
          origin = ''
        }
        if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
          fail('VIDEO_DIRECT_UNAVAILABLE', '当前宿主无法启动本地原片直连服务', 503)
        }
        return { ...ticket, origin }
      }

      case 'get_snapshot': {
        const section = payload.section === undefined ? 'meta' : payload.section
        const sections = Array.isArray(snapshotApi.SNAPSHOT_SECTIONS)
          ? snapshotApi.SNAPSHOT_SECTIONS
          : SNAPSHOT_SECTIONS
        if (typeof section !== 'string' || (section !== 'video' && !sections.includes(section))) {
          fail('INVALID_INPUT', `section 必须是 ${sections.join(' / ')} 之一`, 400)
        }
        let bvid = typeof payload.bvid === 'string' ? payload.bvid.trim() : ''
        let p = payload.p
        let capturedAt = payload.capturedAt
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!bvid && noteId) {
          const got = orchestrator.getNote(noteId)
          if (!got || got.ok === false) {
            fail(
              got?.code === 'NOTE_NOT_FOUND' ? 'NOTE_NOT_FOUND' : got?.code ?? 'NOTE_READ_FAILED',
              got?.message ?? '笔记不存在',
              got?.code === 'NOTE_NOT_FOUND' ? 404 : 200,
            )
          }
          const note = got.note
          bvid =
            typeof note?.snapshot?.bvid === 'string' && note.snapshot.bvid
              ? note.snapshot.bvid
              : typeof note?.source?.bvid === 'string'
                ? note.source.bvid
                : ''
          if (p === undefined) p = note?.snapshot?.p ?? 1
          if (capturedAt === undefined && typeof note?.snapshot?.capturedAt === 'string') {
            capturedAt = note.snapshot.capturedAt
          }
        }
        if (!bvid) fail('INVALID_INPUT', 'get_snapshot 需要 bvid 或 noteId', 400)
        if (p === undefined || p === null) p = 1
        if (!Number.isSafeInteger(p) || p < 1 || p > 99999) {
          fail('INVALID_INPUT', 'p 必须是正整数', 400)
        }
        let offset
        if (payload.offset !== undefined) {
          if (!Number.isInteger(payload.offset) || payload.offset < 0) {
            fail('INVALID_INPUT', 'offset 必须是非负整数', 400)
          }
          offset = payload.offset
        }
        let limit
        if (payload.limit !== undefined) {
          if (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > 500) {
            fail('INVALID_INPUT', 'limit 必须是 1 到 500 之间的整数', 400)
          }
          limit = payload.limit
        }
        if (
          capturedAt !== undefined &&
          capturedAt !== null &&
          capturedAt !== '' &&
          typeof capturedAt !== 'string'
        ) {
          fail('INVALID_INPUT', 'capturedAt 必须是时间戳字符串', 400)
        }
        const ref = { bvid, p }
        if (typeof capturedAt === 'string' && capturedAt) ref.capturedAt = capturedAt
        if (section === 'video') {
          const manifestRead = snapshotApi.readSnapshotManifest(paths, ref)
          const captureDir =
            manifestRead && typeof manifestRead.dir === 'string' ? manifestRead.dir : null
          if (!captureDir) {
            fail(
              'SNAPSHOT_VIDEO_NOT_FOUND',
              manifestRead?.message ?? '本地原片备份不存在',
              manifestRead?.code === 'SNAPSHOT_NOT_FOUND' ? 404 : 200,
            )
          }
          let manifest = isPlainObject(manifestRead?.manifest) ? manifestRead.manifest : null
          if (!manifest) {
            const parsed = safeJsonRead(path.join(captureDir, 'manifest.json'))
            if (parsed.ok && isPlainObject(parsed.data)) manifest = parsed.data
          }
          const videoRelPath = findSnapshotVideoBackup(captureDir, manifest)
          if (!videoRelPath) {
            fail('SNAPSHOT_VIDEO_NOT_FOUND', '本地原片备份不存在', 200)
          }
          const located = resolveSnapshotFile(paths, { ...ref, file: videoRelPath })
          if (!located || located.ok !== true) {
            fail(
              'SNAPSHOT_VIDEO_NOT_FOUND',
              located?.message ?? '本地原片备份不存在',
              located?.code === 'SNAPSHOT_NOT_FOUND' ? 404 : 200,
            )
          }
          let bytes = 0
          try {
            bytes = fs.statSync(located.path).size
          } catch (cause) {
            fail('SNAPSHOT_VIDEO_NOT_FOUND', cause?.message ?? '本地原片备份不可读', 404)
          }
          if (!Number.isFinite(bytes) || bytes <= 0) fail('SNAPSHOT_VIDEO_NOT_FOUND', '本地原片备份为空', 404)
          if (bytes > SNAPSHOT_VIDEO_RESPONSE_MAX_BYTES) {
            fail('SNAPSHOT_VIDEO_TOO_LARGE', `本地原片超过 ${SNAPSHOT_VIDEO_RESPONSE_MAX_BYTES} 字节，界面暂不内嵌播放`, 200)
          }
          let base64 = ''
          try {
            base64 = fs.readFileSync(located.path).toString('base64')
          } catch (cause) {
            fail('SNAPSHOT_VIDEO_NOT_FOUND', cause?.message ?? '本地原片备份不可读', 404)
          }
          return {
            section: 'video',
            bvid,
            p,
            capturedAt: typeof capturedAt === 'string' && capturedAt ? capturedAt : null,
            mime: 'video/mp4',
            bytes,
            base64,
          }
        }
        if (section === 'html') {
          const located = resolveSnapshotFile(paths, { ...ref, file: 'page.html' })
          if (!located || located.ok !== true) {
            fail(
              located?.code === 'SNAPSHOT_FILE_NOT_FOUND' ? 'SNAPSHOT_NOT_FOUND' : (located?.code ?? 'SNAPSHOT_NOT_FOUND'),
              located?.message ?? '快照 HTML 不存在',
              located?.code === 'SNAPSHOT_NOT_FOUND' ? 404 : 200,
            )
          }
          let html = ''
          try {
            const bytes = fs.statSync(located.path).size
            if (bytes > SNAPSHOT_HTML_MAX_BYTES) fail('SNAPSHOT_TOO_LARGE', '快照 HTML 超出可展示上限', 200)
            html = fs.readFileSync(located.path, 'utf8')
          } catch (cause) {
            if (cause && cause.code === 'SNAPSHOT_TOO_LARGE') throw cause
            fail('SNAPSHOT_NOT_FOUND', cause?.message ?? '快照 HTML 读取失败', 404)
          }
          return {
            section: 'html',
            bvid,
            p,
            capturedAt: typeof capturedAt === 'string' && capturedAt ? capturedAt : null,
            html: sanitizeHtml(html),
            bytes: Buffer.byteLength(html, 'utf8'),
            sanitized: true,
          }
        }
        const result = snapshotApi.readSnapshotSection(paths, ref, section, {
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
        })
        if (!result || result.ok !== true) {
          const code = result?.code
          if (code === 'SNAPSHOT_NOT_FOUND') {
            fail('SNAPSHOT_NOT_FOUND', result?.message ?? '快照不存在', 404)
          }
          if (code === 'SNAPSHOT_PARTIAL') {
            fail('SNAPSHOT_PARTIAL', result?.message ?? '快照不完整', 200)
          }
          if (code === 'SNAPSHOT_INVALID') {
            fail('SNAPSHOT_INVALID', result?.message ?? '快照无效', 200)
          }
          fail('INVALID_INPUT', result?.message ?? '快照请求参数无效', 400)
        }
        return result
      }

      case 'prune_snapshots': {
        const confirm = payload.confirm
        let dryRun = true
        if (confirm === undefined || confirm === null) {
          dryRun = true
        } else if (confirm === true || (isPlainObject(confirm) && confirm.confirmed === true)) {
          dryRun = false
        } else {
          fail('INVALID_CONFIRM', 'confirm 只接受 true 或 {confirmed:true}；预览请不要传 confirm', 400)
        }
        const retentionDays = snapshotSettingsOf(config).retentionDays
        let notes
        try {
          notes = loadFullNotesForPrune()
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'PRUNE_NOTES_UNAVAILABLE',
            cause?.message ?? '笔记不可读，拒绝清理快照',
            500,
          )
        }
        const result = pruneSnapshots(paths, {
          now: resolveNowIso(now),
          retentionDays,
          notes,
          dryRun,
        })
        if (!result || result.ok === false) {
          fail(result?.code ?? 'SNAPSHOT_PRUNE_FAILED', result?.message ?? '快照清理失败')
        }
        // The panel only needs the snapshot identity, never an absolute path.
        return {
          ...result,
          candidates: (Array.isArray(result.candidates) ? result.candidates : []).map(
            ({ dir: _dir, ...row }) => row,
          ),
          deleted: (Array.isArray(result.deleted) ? result.deleted : []).map(
            (row) => (typeof row === 'string' ? row : (({ dir: _dir, ...rest }) => rest)(row)),
          ),
        }
      }

      case 'refresh_snapshot': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!noteId) fail('NOTE_ID_REQUIRED', 'refresh_snapshot 需要 noteId', 400)
        if (payload.includeVideo !== undefined && typeof payload.includeVideo !== 'boolean') {
          fail('INVALID_INPUT', 'includeVideo 必须是布尔值', 400)
        }
        const mode = payload.mode === undefined || payload.mode === null ? 'full' : payload.mode
        if (mode !== 'full' && mode !== 'video') {
          fail('INVALID_MODE', "mode 只接受 'full' 或 'video'", 400)
        }
        const got = orchestrator.getNote(noteId)
        if (!got || got.ok === false) {
          fail(
            got?.code === 'NOTE_NOT_FOUND' ? 'NOTE_NOT_FOUND' : got?.code ?? 'NOTE_READ_FAILED',
            got?.message ?? '笔记不存在',
            got?.code === 'NOTE_NOT_FOUND' ? 404 : 200,
          )
        }
        const collector = getSnapshotCollector()
        if (!collector || typeof collector.collectForNote !== 'function') {
          fail('SNAPSHOT_UNAVAILABLE', '快照采集器不可用', 200)
        }

        if (mode === 'video') {
          if (typeof collector.retryVideoBackup !== 'function') {
            fail('SNAPSHOT_UNAVAILABLE', '快照采集器不支持单独重试视频备份', 200)
          }
          let retried
          try {
            retried = await collector.retryVideoBackup({ note: got.note })
          } catch (cause) {
            fail(
              typeof cause?.code === 'string' ? cause.code : 'SNAPSHOT_FAILED',
              messageOf(cause),
            )
          }
          if (!retried || typeof retried !== 'object') {
            fail('SNAPSHOT_FAILED', '视频备份重试没有返回结果')
          }
          if (retried.ok !== true) {
            const code =
              typeof retried.code === 'string' && retried.code
                ? retried.code
                : 'SNAPSHOT_FAILED'
            if (code === 'SNAPSHOT_NOT_FOUND' || retried.status === 'not_found') {
              fail('SNAPSHOT_NOT_FOUND', retried.message ?? '快照不存在', 404)
            }
            const backupFailure =
              retried.status === 'failed' &&
              isPlainObject(retried.videoBackup) &&
              retried.videoBackup.status === 'failed' &&
              Boolean(retried.dir || retried.manifest)
            if (!backupFailure) {
              fail(code, retried.message ?? '视频备份重试失败', 200)
            }
            const manifest = isPlainObject(retried.manifest) ? retried.manifest : null
            const warnings = Array.isArray(retried.warnings)
              ? retried.warnings.filter((row) => typeof row === 'string' && row)
              : []
            const backupCode =
              (isPlainObject(retried.videoBackup) &&
                typeof retried.videoBackup.code === 'string' &&
                retried.videoBackup.code) ||
              code
            const warning = `VIDEO_BACKUP_FAILED:${backupCode}`
            if (!warnings.includes(warning)) warnings.push(warning)
            const noteUpdated = manifest ? attachSnapshotReference(got.note, manifest) : false
            return {
              ok: true,
              mode: 'video',
              status: 'partial',
              dir: retried.dir ?? null,
              capturedAt: retried.capturedAt ?? manifest?.capturedAt ?? null,
              videoBackup: isPlainObject(retried.videoBackup)
                ? retried.videoBackup
                : { status: 'failed', code: backupCode },
              manifest,
              noteUpdated,
              warnings,
              counts: manifest?.counts ?? retried.counts ?? {},
            }
          }
          const manifest = isPlainObject(retried.manifest) ? retried.manifest : null
          const warnings = Array.isArray(retried.warnings)
            ? retried.warnings.filter((row) => typeof row === 'string' && row)
            : []
          const videoBackup = isPlainObject(retried.videoBackup)
            ? retried.videoBackup
            : isPlainObject(manifest?.videoBackup)
              ? manifest.videoBackup
              : { status: 'unknown' }
          let status = retried.status === 'partial' ? 'partial' : 'ok'
          if (videoBackup.status === 'failed') {
            status = 'partial'
            const warning = `VIDEO_BACKUP_FAILED:${videoBackup.code ?? 'VIDEO_BACKUP_FAILED'}`
            if (!warnings.includes(warning)) warnings.push(warning)
          }
          const noteUpdated = manifest ? attachSnapshotReference(got.note, manifest) : false
          return {
            ok: true,
            mode: 'video',
            status,
            dir: retried.dir ?? null,
            capturedAt: retried.capturedAt ?? manifest?.capturedAt ?? null,
            videoBackup,
            manifest,
            noteUpdated,
            warnings,
            counts: manifest?.counts ?? retried.counts ?? {},
          }
        }

        let result
        try {
          result = await collector.collectForNote({
            note: got.note,
            reason: 'refresh',
            ...(payload.includeVideo === false ? { includeVideo: false } : {}),
            ...(payload.includeVideo === true ? { includeVideo: true } : {}),
          })
        } catch (cause) {
          fail(typeof cause?.code === 'string' ? cause.code : 'SNAPSHOT_FAILED', messageOf(cause))
        }
        if (!result || result.ok === false) {
          fail(
            result?.code ??
              (result?.status === 'skipped' ? 'SNAPSHOT_SKIPPED' : 'SNAPSHOT_FAILED'),
            result?.message ??
              (result?.reason ? `快照未抓取：${result.reason}` : '快照抓取失败'),
          )
        }
        const manifest = isPlainObject(result.manifest) ? result.manifest : null
        const noteUpdated = manifest ? attachSnapshotReference(got.note, manifest) : false
        return {
          ok: true,
          mode: 'full',
          status: typeof result.status === 'string' ? result.status : 'ok',
          dir: result.dir ?? null,
          capturedAt: manifest?.capturedAt ?? result.capturedAt ?? null,
          counts: manifest?.counts ?? result.counts ?? {},
          videoBackup: manifest?.videoBackup ?? result.videoBackup ?? { status: 'unknown' },
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          htmlSanitized: manifest?.htmlSanitized ?? result.htmlSanitized ?? null,
          manifest,
          noteUpdated,
        }
      }

      case 'reapply_template': {
        const noteId = typeof payload.noteId === 'string' ? payload.noteId.trim() : ''
        if (!noteId) fail('NOTE_ID_REQUIRED', 'reapply_template 需要 noteId', 400)
        if (
          payload.templateId !== undefined &&
          payload.templateId !== null &&
          payload.templateId !== '' &&
          typeof payload.templateId !== 'string'
        ) {
          fail('TEMPLATE_INVALID', 'templateId 必须是字符串', 400)
        }
        const got = orchestrator.getNote(noteId)
        if (!got || got.ok === false) {
          fail(
            got?.code === 'NOTE_NOT_FOUND' ? 'NOTE_NOT_FOUND' : got?.code ?? 'NOTE_READ_FAILED',
            got?.message ?? '笔记不存在',
            got?.code === 'NOTE_NOT_FOUND' ? 404 : 200,
          )
        }
        const note = got.note
        if (!isPlainObject(note)) fail('NOTE_NOT_FOUND', '笔记不存在', 404)
        const claims = Array.isArray(note.claims) ? note.claims : []
        if (claims.length === 0) {
          fail('NOTE_HAS_NO_CLAIMS', '笔记没有 claims，无法重新套用模板', 400)
        }
        let templateId =
          typeof payload.templateId === 'string' && payload.templateId.trim()
            ? payload.templateId.trim()
            : typeof note.templateId === 'string' && note.templateId.trim()
              ? note.templateId.trim()
              : templateIdForLegacyTemplate(
                  typeof note.template === 'string' ? note.template : '',
                )
        // A legacy `generic` note has no template identity: reapplying without
        // an explicit id must not silently choose a template for the user.
        if (!templateId) {
          fail('TEMPLATE_ID_REQUIRED', '通用笔记需要显式 templateId 才能重新套用模板', 400)
        }

        seedTemplatesSafe()
        let read
        try {
          read = templateApi.readTemplate(paths, templateId)
        } catch (cause) {
          fail('TEMPLATE_INVALID', messageOf(cause), 400)
        }
        if (!read || read.ok !== true) {
          if (read?.code === 'TEMPLATE_NOT_FOUND') {
            fail('TEMPLATE_NOT_FOUND', read?.message ?? `模板 ${templateId} 不存在`, 404)
          }
          fail('TEMPLATE_INVALID', read?.message ?? '模板无效', 400)
        }
        const template = read.template
        const divergence = Array.isArray(note.divergence) ? note.divergence : []
        let data = null
        try {
          data = buildFallbackTemplateData(template, {
            title: note.title,
            claims,
            divergence,
          })
        } catch {
          data = null
        }
        if (!data) {
          fail('TEMPLATE_INVALID', '无法从现有 claims 生成该模板的字段', 400)
        }
        const dataCheck = validateTemplateData(template, data, claims)
        if (!dataCheck.ok) {
          fail(
            'TEMPLATE_INVALID',
            '生成的模板数据未通过校验',
            400,
          )
        }
        const legacyTemplate = legacyTemplateForId(
          templateId,
          typeof note.template === 'string' && note.template ? note.template : 'generic',
        )
        let next
        try {
          next = sealNoteIntegrity({
            ...structuredClone(note),
            template: legacyTemplate,
            templateId,
            templateVersion: read.version,
            templateData: data,
          })
        } catch (cause) {
          fail('TEMPLATE_INVALID', messageOf(cause), 400)
        }
        const validation = validateNote(next)
        if (!validation.ok) {
          fail(
            'TEMPLATE_INVALID',
            '套用模板后的笔记未通过校验',
            400,
          )
        }
        let saved
        try {
          saved = store.saveNote(next)
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'NOTE_WRITE_FAILED',
            messageOf(cause),
            409,
          )
        }
        return {
          ok: true,
          note: isPlainObject(saved?.note) ? saved.note : next,
          templateId,
          templateVersion: read.version,
          warnings: [],
        }
      }

      case 'set_settings': {
        if (!isPlainObject(payload)) fail('INVALID_SETTINGS', 'set_settings 需要对象', 400)
        const allowedTop = new Set([
          'receiptDefaultOpen', 'chatDefaultOpen', 'snapshot', 'reading', 'collections',
          'transcript', 'versions', 'visual', 'editorial',
        ])
        const unknownTop = Object.keys(payload).filter((key) => !allowedTop.has(key))
        if (unknownTop.length > 0) {
          fail('INVALID_SETTINGS', `未知设置项：${unknownTop.join(', ')}`, 400)
        }
        const patch = {}
        const readingPatch = {}
        let receiptProvided = false
        let receiptValue
        let chatProvided = false
        let chatValue
        if (payload.reading !== undefined) {
          if (!isPlainObject(payload.reading)) {
            fail('INVALID_SETTINGS', 'reading 必须是对象', 400)
          }
          const unknownReading = Object.keys(payload.reading).filter(
            (key) => key !== 'receiptDefaultOpen' && key !== 'chatDefaultOpen',
          )
          if (unknownReading.length > 0) {
            fail('INVALID_SETTINGS', `不支持的阅读设置：${unknownReading.join(', ')}`, 400)
          }
          if (payload.reading.receiptDefaultOpen !== undefined) {
            receiptProvided = true
            receiptValue = payload.reading.receiptDefaultOpen
          }
          if (payload.reading.chatDefaultOpen !== undefined) {
            chatProvided = true
            chatValue = payload.reading.chatDefaultOpen
          }
        }
        if (payload.receiptDefaultOpen !== undefined) {
          if (
            receiptProvided &&
            payload.receiptDefaultOpen !== receiptValue
          ) {
            fail('INVALID_SETTINGS', 'receiptDefaultOpen 前后不一致', 400)
          }
          receiptProvided = true
          receiptValue = payload.receiptDefaultOpen
        }
        if (payload.chatDefaultOpen !== undefined) {
          if (
            chatProvided &&
            payload.chatDefaultOpen !== chatValue
          ) {
            fail('INVALID_SETTINGS', 'chatDefaultOpen 前后不一致', 400)
          }
          chatProvided = true
          chatValue = payload.chatDefaultOpen
        }
        if (receiptProvided) {
          if (typeof receiptValue !== 'boolean') {
            fail('INVALID_RECEIPT_DEFAULT_OPEN', 'receiptDefaultOpen 必须是布尔值', 400)
          }
          readingPatch.receiptDefaultOpen = receiptValue
        }
        if (chatProvided) {
          if (typeof chatValue !== 'boolean') {
            fail('INVALID_CHAT_DEFAULT_OPEN', 'chatDefaultOpen 必须是布尔值', 400)
          }
          readingPatch.chatDefaultOpen = chatValue
        }
        if (Object.keys(readingPatch).length > 0) {
          patch.reading = readingPatch
        }
        if (payload.snapshot !== undefined) {
          if (!isPlainObject(payload.snapshot)) {
            fail('INVALID_SNAPSHOT_SETTINGS', 'snapshot 必须是对象', 400)
          }
          const allowedSnapshot = [
            'enabled',
            'videoBackup',
            'hotCommentsLimit',
            'videoQuality',
            'retentionDays',
          ]
          const unknownSnapshot = Object.keys(payload.snapshot).filter(
            (key) => !allowedSnapshot.includes(key),
          )
          if (unknownSnapshot.length > 0) {
            fail('INVALID_SNAPSHOT_SETTINGS', `不支持的快照设置：${unknownSnapshot.join(', ')}`, 400)
          }
          const snap = {}
          if (payload.snapshot.enabled !== undefined) {
            if (typeof payload.snapshot.enabled !== 'boolean') {
              fail('INVALID_SNAPSHOT_ENABLED', 'snapshot.enabled 必须是布尔值', 400)
            }
            snap.enabled = payload.snapshot.enabled
          }
          if (payload.snapshot.videoBackup !== undefined) {
            if (typeof payload.snapshot.videoBackup !== 'boolean') {
              fail('INVALID_VIDEO_BACKUP', 'snapshot.videoBackup 必须是布尔值', 400)
            }
            snap.videoBackup = payload.snapshot.videoBackup
          }
          if (payload.snapshot.hotCommentsLimit !== undefined) {
            if (
              !Number.isInteger(payload.snapshot.hotCommentsLimit) ||
              payload.snapshot.hotCommentsLimit < 1 ||
              payload.snapshot.hotCommentsLimit > 100
            ) {
              fail(
                'INVALID_HOT_COMMENTS_LIMIT',
                'snapshot.hotCommentsLimit 必须是 1 到 100 之间的整数',
                400,
              )
            }
            snap.hotCommentsLimit = payload.snapshot.hotCommentsLimit
          }
          if (payload.snapshot.videoQuality !== undefined) {
            if (
              typeof payload.snapshot.videoQuality !== 'string' ||
              !Object.prototype.hasOwnProperty.call(
                VIDEO_QUALITY_PROFILES,
                payload.snapshot.videoQuality,
              )
            ) {
              fail(
                'INVALID_VIDEO_QUALITY',
                `snapshot.videoQuality 只接受 ${Object.keys(VIDEO_QUALITY_PROFILES).join(' / ')}`,
                400,
              )
            }
            snap.videoQuality = payload.snapshot.videoQuality
          }
          if (payload.snapshot.retentionDays !== undefined) {
            if (
              !Number.isInteger(payload.snapshot.retentionDays) ||
              payload.snapshot.retentionDays < 1 ||
              payload.snapshot.retentionDays > 365
            ) {
              fail(
                'INVALID_RETENTION_DAYS',
                'snapshot.retentionDays 必须是 1 到 365 之间的整数',
                400,
              )
            }
            snap.retentionDays = payload.snapshot.retentionDays
          }
          if (Object.keys(snap).length === 0) {
            fail('INVALID_SNAPSHOT_SETTINGS', 'snapshot 里没有可保存的设置', 400)
          }
          patch.snapshot = snap
        }
        if (payload.collections !== undefined) {
          if (!isPlainObject(payload.collections)) {
            fail('INVALID_COLLECTIONS_SETTINGS', 'collections 必须是对象', 400)
          }
          const allowedCollections = ['autoSyncMinutes', 'reconcileOnCycle', 'syncMaxAgeMinutes']
          const unknownCollections = Object.keys(payload.collections).filter(
            (key) => !allowedCollections.includes(key),
          )
          if (unknownCollections.length > 0) {
            fail(
              'INVALID_COLLECTIONS_SETTINGS',
              `不支持的收藏夹设置：${unknownCollections.join(', ')}`,
              400,
            )
          }
          const coll = {}
          const legacyCollectionKeys = ['reconcileOnCycle', 'syncMaxAgeMinutes'].filter(
            (key) => payload.collections[key] !== undefined,
          )
          if (payload.collections.autoSyncMinutes !== undefined) {
            if (legacyCollectionKeys.length > 0) {
              fail(
                'INVALID_COLLECTIONS_SETTINGS',
                'collections.autoSyncMinutes 不能和旧的周期字段同时提交',
                400,
              )
            }
            if (
              !Number.isInteger(payload.collections.autoSyncMinutes) ||
              payload.collections.autoSyncMinutes < 0 ||
              payload.collections.autoSyncMinutes > 4320
            ) {
              fail(
                'INVALID_COLLECTIONS_SETTINGS',
                'collections.autoSyncMinutes 必须是 0（关闭）或 1 到 4320 之间的整数',
                400,
              )
            }
            coll.autoSyncMinutes = payload.collections.autoSyncMinutes
          }
          if (payload.collections.reconcileOnCycle !== undefined) {
            if (typeof payload.collections.reconcileOnCycle !== 'boolean') {
              fail('INVALID_COLLECTIONS_SETTINGS', 'collections.reconcileOnCycle 必须是布尔值', 400)
            }
            // Legacy inputs are translated below into one canonical field.
          }
          if (payload.collections.syncMaxAgeMinutes !== undefined) {
            if (
              !Number.isInteger(payload.collections.syncMaxAgeMinutes) ||
              payload.collections.syncMaxAgeMinutes < 1 ||
              payload.collections.syncMaxAgeMinutes > 1440
            ) {
              fail(
                'INVALID_COLLECTIONS_SETTINGS',
                'collections.syncMaxAgeMinutes 必须是 1 到 1440 之间的整数',
                400,
              )
            }
          }
          if (payload.collections.autoSyncMinutes === undefined && legacyCollectionKeys.length > 0) {
            const legacyBase = isPlainObject(config?.collections) ? { ...config.collections } : {}
            // A legacy payload must be interpreted on its own terms. Keeping a
            // newer canonical value from the stored config in the merge would
            // let that stale value override the caller's explicit old fields.
            delete legacyBase.autoSyncMinutes
            coll.autoSyncMinutes = migrateCollectionsConfig({
              collections: {
                ...legacyBase,
                ...payload.collections,
              },
            }).autoSyncMinutes
          }
          if (Object.keys(coll).length === 0) {
            fail('INVALID_COLLECTIONS_SETTINGS', 'collections 里没有可保存的设置', 400)
          }
          patch.collections = coll
        }
        if (payload.transcript !== undefined) {
          const checked = validateTranscriptPatch(payload.transcript, config?.transcript)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.transcript = checked.patch
        }
        if (payload.versions !== undefined) {
          const checked = validateVersionsPatch(payload.versions)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.versions = checked.patch
        }
        if (payload.visual !== undefined) {
          const checked = validateVisualPatch(payload.visual)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.visual = checked.patch
        }
        if (payload.editorial !== undefined) {
          const checked = typeof validateEditorialProfilePatch === 'function'
            ? await validateEditorialProfilePatch(payload.editorial, injectedEditorialCtx ?? options.ctx ?? {}, {
                base: { editorial: config?.editorial },
              })
            : validateEditorialPatch(payload.editorial)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.editorial = checked.patch
        }
        if (!patch.reading && !patch.snapshot && !patch.collections && !patch.transcript && !patch.versions && !patch.visual && !patch.editorial) {
          fail('INVALID_SETTINGS', '没有可保存的设置', 400)
        }
        if (typeof saveSettings !== 'function') {
          fail('SETTINGS_UNAVAILABLE', '当前宿主没有提供配置写入能力', 409)
        }
        let saved
        try {
          saved = await saveSettings(patch)
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'SETTINGS_WRITE_FAILED',
            messageOf(cause),
            409,
          )
        }
        if (isPlainObject(saved) && saved.ok === false) {
          fail(saved.code ?? 'SETTINGS_WRITE_FAILED', saved.message ?? '设置保存失败', 409)
        }
        if (patch.versions && typeof store.pruneAllVersions === 'function') {
          try { store.pruneAllVersions() } catch { /* retention is best-effort; the setting itself is saved */ }
        }
        if (patch.collections && autoSync && typeof autoSync.reconfigure === 'function') {
          try {
            autoSync.reconfigure({ collections: { autoSyncMinutes: patch.collections.autoSyncMinutes } })
          } catch {
            // The setting is already saved; the scheduler will read it again on reconfigure/restart.
          }
        }
        const merged = isPlainObject(saved?.settings)
          ? saved.settings
          : mergeSettingsView(config, patch)
        return {
          ok: true,
          persisted: saved?.persisted !== false,
          settings: describeSettings(merged),
          ...(autoSync && typeof autoSync.getStatus === 'function' ? { autoSync: autoSync.getStatus() } : {}),
          editorialCapabilities: editorialCapabilities(injectedEditorialCtx ?? options.ctx ?? {}, {
            threshold: editorialSettingsOf(merged).assessment.threshold,
          }),
        }
      }

      case 'get_account_journal': {
        if (typeof account.accountJournal !== 'function') {
          fail('NOT_CONFIGURED', '账号写入日志能力未接入', 409)
        }
        const result = await account.accountJournal(isPlainObject(payload) ? payload : {})
        if (result && result.ok === false) {
          fail(result.code ?? 'JOURNAL_READ_FAILED', result.message ?? '写入日志读取失败', 200, result)
        }
        return result
      }

      case 'rollback_account_batch': {
        if (typeof account.rollbackAccountBatch !== 'function') {
          fail('NOT_CONFIGURED', '账号回滚能力未接入', 409)
        }
        const result = await account.rollbackAccountBatch(isPlainObject(payload) ? payload : {})
        if (!result || result.ok === false) {
          fail(
            result?.code ?? 'ROLLBACK_FAILED',
            result?.message ?? '回滚失败',
            200,
            result && typeof result === 'object' ? result : null,
          )
        }
        return result
      }

      case 'reconcile_collections': {
        if (typeof account.syncFavorites !== 'function') {
          fail('NOT_CONFIGURED', '收藏夹同步能力未接入', 409)
        }
        const result = await account.syncFavorites({})
        if (!result || result.ok === false) {
          fail(
            result?.code ?? 'RECONCILE_FAILED',
            result?.message ?? '收藏夹对账失败',
            200,
            result && typeof result === 'object' ? result : null,
          )
        }
        const errors = Array.isArray(result.errors) ? result.errors : []
        const truncated = result.truncated === true
        const incomplete = truncated || errors.length > 0
        return {
          ok: true,
          incomplete,
          ...(incomplete ? { code: 'RECONCILE_INCOMPLETE' } : {}),
          reconcile: result.reconcile ?? null,
          syncedAt: result.syncedAt ?? null,
          truncated,
          counts: result.counts ?? null,
          errors,
        }
      }

      default:
        fail(
          'UNKNOWN_ACTION',
          `未知动作：${String(action)}（run 只在 Agent 工具中提供）`,
          400,
        )
    }
  }

  return async function biliNotesApiHandler(req, res) {
    try {
      if (!req || req.method !== 'POST') {
        res.setHeader?.('allow', 'POST')
        fail('METHOD_NOT_ALLOWED', '只接受 POST', 405)
      }
      const origin = headerOf(req, 'origin')
      if (origin !== undefined && String(origin).trim() !== '') {
        let expected
        try {
          expected =
            webServer && typeof webServer.getOrigin === 'function'
              ? webServer.getOrigin()
              : undefined
        } catch {
          expected = undefined
        }
        if (!expected || normalizeOrigin(origin) !== normalizeOrigin(expected)) {
          fail('FORBIDDEN_ORIGIN', '跨源请求被拒绝', 403)
        }
      }
      const contentType = headerOf(req, 'content-type')
      const mediaType = typeof contentType === 'string'
        ? contentType.split(';')[0].trim().toLowerCase()
        : ''
      if (mediaType !== 'application/json') {
        fail('UNSUPPORTED_MEDIA_TYPE', '只接受 application/json', 415)
      }

      const raw = await readBody(req, MAX_BODY_BYTES)
      let parsed
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch {
        fail('BAD_JSON', '请求体不是合法 JSON', 400)
      }
      if (!isPlainObject(parsed)) {
        fail('INVALID_BODY', '请求体必须是 {action, payload} 对象', 400)
      }
      const action = typeof parsed.action === 'string' ? parsed.action : ''
      if (!action) fail('ACTION_REQUIRED', '缺少 action', 400)
      const payload = parsed.payload === undefined ? {} : parsed.payload
      if (!isPlainObject(payload)) {
        fail('INVALID_PAYLOAD', 'payload 必须是对象', 400)
      }

      const data = await dispatchAction(action, payload)
      sendJson(res, 200, { ok: true, data })
    } catch (cause) {
      if (cause instanceof ApiError) {
        sendJson(res, cause.status, {
          ok: false,
          error: {
            code: cause.code,
            message: cause.message,
            ...(cause.details ? { detail: cause.details } : {}),
          },
        })
        return
      }
      // D-09: internal details (absolute paths, module names, driver messages)
      // go to the host logger only. The caller gets a code + a generic line;
      // ApiError paths above still return their structured code/detail.
      const detail = messageOf(cause)
      try {
        const logger = options.ctx?.logger
        const line = `dsh-zhiku: internal API error (${String(cause?.code ?? 'UNEXPECTED')}): ${detail}`
        if (typeof logger?.error === 'function') logger.error(line)
        else if (typeof logger?.warn === 'function') logger.warn(line)
      } catch {
        // logging is best effort; the response stays redacted either way
      }
      sendJson(res, 500, {
        ok: false,
        error: { code: 'INTERNAL', message: '插件内部错误，详情见插件日志' },
      })
    }
  }
}

/**
 * Same-origin read-only video stream. Resolves the file only through the note's
 * snapshot reference + manifest allowlist, then serves one byte range at a
 * time with `fs.createReadStream` + `pipeline`. Memory is bounded by
 * VIDEO_STREAM_HIGH_WATER_MARK, not by the video size; there is no 64 MiB cap.
 */
export function createVideoHandler(options = {}) {
  return createVideoHandlerImpl({ ...options, videoDirect: false })
}

/**
 * Loopback direct route for the Desktop renderer. The route is registered
 * with `auth: 'anonymous'` so a media element on `dsh-app://app` can load it
 * without the Electron-private session cookie; every request must still carry
 * a valid HMAC ticket bound to one note snapshot and expiry.
 */
export function createVideoDirectHandler(options = {}) {
  return createVideoHandlerImpl({ ...options, videoDirect: true })
}

/**
 * Dedicated loopback HTTP server for Desktop media. It deliberately does not
 * sit behind the DSH webServer's browser marker fence: Chromium sends
 * `Sec-Fetch-Site: cross-site` for media loaded from `dsh-app://app` to a
 * loopback HTTP URL, which the main server rejects even for anonymous routes.
 * Binding a random 127.0.0.1 port keeps the network surface local, the Host
 * header check blocks DNS rebinding, and the HMAC ticket remains the authority.
 */
export async function startVideoDirectServer(options = {}) {
  const handler = createVideoDirectHandler(options)
  const server = createServer((req, res) => {
    const host = String(req && req.headers && req.headers.host ? req.headers.host : '')
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
      try {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('forbidden')
      } catch (error) {}
      return
    }
    Promise.resolve(handler(req, res)).catch(() => {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        if (!res.writableEnded) res.end()
      } catch (error) {}
    })
  })
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
  try { server.unref() } catch (error) {}
  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : 0
  if (!Number.isSafeInteger(port) || port <= 0) {
    try { server.close() } catch (error) {}
    throw new Error('video-direct server did not bind a loopback port')
  }
  let closed = false
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => {
      if (closed) {
        resolve()
        return
      }
      closed = true
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      try {
        server.close(finish)
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      } catch (error) {
        finish()
      }
      const timer = setTimeout(finish, 500)
      if (timer && typeof timer.unref === 'function') timer.unref()
    }),
  }
}

function createVideoHandlerImpl(options = {}) {
  const {
    store,
    paths,
    videoDirect = false,
    videoDirectSecret = null,
    now = () => Date.now(),
  } = options
  if (!store || typeof store.getNote !== 'function' || !paths) {
    throw new TypeError('createVideoHandler needs store and paths')
  }
  const logger = options.ctx?.logger
  const logWarn = (line) => {
    try {
      if (typeof logger?.warn === 'function') logger.warn(line)
      else if (typeof logger?.error === 'function') logger.error(line)
    } catch {
      // logging is best effort
    }
  }

  return async function biliNotesVideoHandler(req, res) {
    if (!res || typeof res.end !== 'function') return
    if (!req || (req.method !== 'GET' && req.method !== 'HEAD')) {
      sendVideoError(req, res, 405, 'METHOD_NOT_ALLOWED', '只接受 GET 或 HEAD', {
        allow: 'GET, HEAD',
      })
      return
    }
    try {
      let url
      try {
        url = new URL(req.url || '/', 'http://localhost')
      } catch {
        sendVideoError(req, res, 400, 'INVALID_URL', '视频请求地址无效')
        return
      }
      if (videoDirect) {
        const ticket = verifyVideoDirectTicket(
          videoDirectSecret,
          url,
          typeof now === 'function' ? Number(now()) : Date.now(),
        )
        if (!ticket.ok) {
          sendVideoError(req, res, 403, ticket.code, '本地原片直连签名无效或已过期')
          return
        }
      }
      const noteId = String(url.searchParams.get('noteId') || '').trim()
      if (!NOTE_ID_RE.test(noteId)) {
        sendVideoError(req, res, 400, 'INVALID_NOTE_ID', 'noteId 无效')
        return
      }
      const version = String(url.searchParams.get('v') || '').trim()
      if (!version) {
        sendVideoError(req, res, 400, 'VIDEO_VERSION_REQUIRED', '缺少快照版本 v')
        return
      }
      if (version.length > 200) {
        sendVideoError(req, res, 400, 'INVALID_VIDEO_VERSION', '快照版本 v 无效')
        return
      }
      let note = null
      try {
        note = store.getNote(noteId)
      } catch (cause) {
        logWarn(`dsh-zhiku: video note read failed (${String(cause?.code ?? 'NOTE_READ_FAILED')})`)
        note = null
      }
      if (!note) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片不存在')
        return
      }
      const snap = isPlainObject(note.snapshot) ? note.snapshot : null
      if (!snap || typeof snap.capturedAt !== 'string' || !snap.capturedAt.trim()) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片不存在')
        return
      }
      const versionMatches =
        version === snap.capturedAt ||
        (typeof snap.hash === 'string' && snap.hash.length > 0 && version === snap.hash)
      if (!versionMatches) {
        sendVideoError(req, res, 409, 'SNAPSHOT_VERSION_MISMATCH', '本地原片快照已更新，请重新打开视频')
        return
      }
      const bvid = typeof snap.bvid === 'string' ? snap.bvid : ''
      const p = snap.p === undefined || snap.p === null ? 1 : snap.p
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid) || !Number.isSafeInteger(p) || p < 1 || p > 99999) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片不存在')
        return
      }
      const ref = { bvid, p, capturedAt: snap.capturedAt }
      const manifestRead = readSnapshotManifest(paths, ref)
      // Pruning keeps `video/` + `manifest.json` while removing page/text files,
      // so the manifest becomes SNAPSHOT_PARTIAL. It was still parsed and
      // validated, and the video allowlist below stays authoritative.
      const readable =
        manifestRead &&
        (manifestRead.ok === true ||
          (manifestRead.code === 'SNAPSHOT_PARTIAL' && isPlainObject(manifestRead.manifest)))
      if (
        !readable ||
        !isPlainObject(manifestRead.manifest) ||
        typeof manifestRead.dir !== 'string'
      ) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片备份不存在')
        return
      }
      const manifest = manifestRead.manifest
      const video = isPlainObject(manifest.videoBackup) ? manifest.videoBackup : null
      if (!video || video.status !== 'ok' || !isVideoBackupFile(video.path)) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片备份不存在')
        return
      }
      const videoRelPath = findSnapshotVideoBackup(manifestRead.dir, manifest)
      if (!videoRelPath || videoRelPath !== video.path) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片备份不存在')
        return
      }
      const located = resolveSnapshotFile(paths, { ...ref, file: videoRelPath })
      if (!located || located.ok !== true || typeof located.path !== 'string') {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片备份不存在')
        return
      }
      let stat
      try {
        stat = fs.statSync(located.path)
      } catch {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片备份不可读')
        return
      }
      if (!stat.isFile() || stat.size <= 0 || !Number.isSafeInteger(stat.size)) {
        sendVideoError(req, res, 404, 'VIDEO_NOT_FOUND', '本地原片备份不可读')
        return
      }
      if (Number.isSafeInteger(video.bytes) && video.bytes > 0 && stat.size !== video.bytes) {
        sendVideoError(req, res, 409, 'VIDEO_STATE_CHANGED', '本地原片与快照记录不一致，请重新抓取网页存档')
        return
      }
      const etag = videoEtagOf(video, stat)
      const lastModified = stat.mtime.toUTCString()
      let rangeHeader = headerOf(req, 'range')
      if (
        rangeHeader !== undefined &&
        rangeHeader !== null &&
        !ifRangeMatches(headerOf(req, 'if-range'), etag, lastModified)
      ) {
        // A stale validator turns the request into a fresh full response.
        rangeHeader = undefined
      }
      const parsed = parseVideoRange(rangeHeader, stat.size)
      if (parsed.kind === 'invalid' || parsed.kind === 'unsatisfiable') {
        sendEmptyVideoError(req, res, 416, {
          'content-range': `bytes */${stat.size}`,
          'accept-ranges': 'bytes',
        })
        return
      }
      const ranged = parsed.kind === 'range'
      const start = ranged ? parsed.start : 0
      const end = ranged ? parsed.end : stat.size - 1
      res.statusCode = ranged ? 206 : 200
      res.setHeader('content-type', 'video/mp4')
      res.setHeader('accept-ranges', 'bytes')
      res.setHeader('content-length', String(end - start + 1))
      res.setHeader('cache-control', 'private, max-age=0, must-revalidate')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('etag', etag)
      res.setHeader('last-modified', lastModified)
      if (ranged) res.setHeader('content-range', `bytes ${start}-${end}/${stat.size}`)
      if (videoDirect) {
        res.setHeader('cross-origin-resource-policy', 'cross-origin')
        if (String(headerOf(req, 'origin') || '') === 'dsh-app://app') {
          res.setHeader('access-control-allow-origin', 'dsh-app://app')
          res.setHeader('vary', 'origin')
        }
      }
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      let stream
      try {
        stream = fs.createReadStream(located.path, {
          start,
          end,
          highWaterMark: VIDEO_STREAM_HIGH_WATER_MARK,
        })
      } catch (cause) {
        const code = typeof cause?.code === 'string' ? cause.code : 'STREAM_OPEN_FAILED'
        logWarn(`dsh-zhiku: video stream open failed (${code})`)
        try { res.destroy(cause) } catch { /* already closed */ }
        return
      }
      try {
        await pipeline(stream, res)
      } catch (cause) {
        if (isVideoStreamAbort(cause, req, res)) return
        const code = typeof cause?.code === 'string' ? cause.code : 'STREAM_FAILED'
        logWarn(`dsh-zhiku: video stream failed (${code})`)
        try {
          if (!res.destroyed) res.destroy(cause)
        } catch {
          // already closed
        }
      }
    } catch (cause) {
      const code = typeof cause?.code === 'string' ? cause.code : 'VIDEO_STREAM_FAILED'
      logWarn(`dsh-zhiku: video handler failed (${code})`)
      if (!res.headersSent) {
        sendVideoError(req, res, 500, 'VIDEO_STREAM_FAILED', '本地原片读取失败')
      } else {
        try {
          if (!res.destroyed) res.destroy(cause)
        } catch {
          // already closed
        }
      }
    }
  }
}

/**
 * Register the API route and the read-only Web streaming route, and start the
 * separate signed loopback server used by the Desktop renderer. `/zhiku/video`
 * keeps normal session auth for Web and the OPFS cache fallback. The Desktop
 * direct server binds a random 127.0.0.1 port outside DSH webServer because
 * Chromium's media request for that origin carries `Sec-Fetch-Site: cross-site`
 * and is refused by the webServer marker fence even on an anonymous route;
 * every request to the dedicated server is gated by a signed ticket instead.
 * Returns a merged, idempotent disposer that also closes the loopback server;
 * if a webServer registration fails, all earlier routes and the server are
 * released before rethrowing.
 */
export function registerHttpRoute(options = {}) {
  const { webServer } = options
  if (!webServer || typeof webServer.register !== 'function') {
    throw new TypeError('registerHttpRoute needs a webServer with register()')
  }
  const directSecret = videoDirectKey(options.videoDirectSecret) || randomBytes(32)
  const sharedOptions = { ...options, videoDirectSecret: directSecret }
  let directServerPromise = null
  const closeDirect = () => {
    if (!directServerPromise) return
    const pending = directServerPromise
    directServerPromise = null
    pending.then((server) => server.close()).catch(() => {})
  }
  const disposers = []
  const disposeAll = () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop()
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // best effort: the route owner may already be disposed
      }
    }
  }
  try {
    directServerPromise = startVideoDirectServer(sharedOptions)
    // The API action awaits this promise when minting a ticket. Attach a
    // rejection handler so a rare port-bind failure cannot become unhandled;
    // Web playback and the OPFS fallback keep working in that case.
    directServerPromise.catch(() => {})
    const directOriginPromise = directServerPromise.then((server) => server.origin)
    directOriginPromise.catch(() => {})
    const apiOptions = { ...sharedOptions, videoDirectOrigin: directOriginPromise }
    disposers.push(
      webServer.register({
        kind: 'exact',
        path: API_PATH,
        handler: createApiHandler(apiOptions),
      }),
    )
    disposers.push(
      webServer.register({
        kind: 'exact',
        path: VIDEO_PATH,
        handler: createVideoHandler(sharedOptions),
      }),
    )
  } catch (cause) {
    disposeAll()
    closeDirect()
    throw cause
  }
  return () => {
    disposeAll()
    closeDirect()
  }
}
