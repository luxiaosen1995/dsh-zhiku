/**
 * dsh-zhiku snapshot store (P1 data layer).
 *
 * One capture lives at `snapshots/<bvid>/p<p>/<YYYYMMDD-HHmmss>/` and holds
 * page.html (sanitized), meta.json, subtitles.json, danmaku.ndjson.gz,
 * hot-comments.json (top 100 hot comments + per-comment replies; replies never
 * count toward the 100), optional media/cover.jpg, optional
 * video/backup-<height>p.mp4 (the single copy, D8; 480/720/1080/2160) and
 * manifest.json.
 *
 * This module reads/writes/validates only: no network, no capturing. All
 * writes are atomic (temp file + rename in the same directory); captures that
 * already exist under the legacy `snapshots/<bvid>/` layout are ignored.
 *
 * Business failures are returned as `{ ok: false, code, message }`.
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import {
  assertCredentialFree,
  hashObject,
  safeJsonRead,
  sha256,
  sha256Hex,
  writeFileAtomic,
} from './contracts.js'
import {
  PathError,
  assertInside,
  isSnapshotStamp,
  isWithin,
  snapshotCaptureFiles,
  snapshotCaptureStamp,
} from './paths.js'

export const SNAPSHOT_SCHEMA_VERSION = 2
export const SNAPSHOT_HASH_VERSION = 2
export const HOT_COMMENTS_LIMIT = 100
/** Upper bound for one HTML snapshot served to the paper-shell sandbox iframe. */
export const SNAPSHOT_HTML_MAX_BYTES = 8 * 1024 * 1024
export const SNAPSHOT_VIDEO_BACKUP_STATUSES = Object.freeze([
  'ok',
  'pending',
  'failed',
  'off',
  'unknown',
])

/** Fixed snapshot files (forward slashes); video backups also match isVideoBackupFile. */
export const SNAPSHOT_ALLOWED_FILES = Object.freeze([
  'page.html',
  'meta.json',
  'subtitles.json',
  'danmaku.ndjson.gz',
  'hot-comments.json',
  'manifest.json',
  'media/cover.jpg',
  'video/backup-480p.mp4',
])

const VIDEO_BACKUP_FILE_RE = /^video\/backup-[0-9]{3,4}p\.mp4$/
const VIDEO_BACKUP_NAME_RE = /^backup-[0-9]{3,4}p\.mp4$/
const PRUNE_VIDEO_NAME_RE = /^backup-.+\.mp4$/i

/** True when a relative file name is part of the snapshot layout. */
export function isAllowedSnapshotFile(name) {
  return (
    typeof name === 'string' &&
    (SNAPSHOT_ALLOWED_FILES.includes(name) || VIDEO_BACKUP_FILE_RE.test(name))
  )
}

/** True for a quality-tagged video backup path: video/backup-<height>p.mp4. */
export function isVideoBackupFile(name) {
  return typeof name === 'string' && VIDEO_BACKUP_FILE_RE.test(name)
}

export const SNAPSHOT_SECTIONS = Object.freeze(['meta', 'hot', 'danmaku', 'subtitles', 'html'])

const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const SHA256_RE = /^sha256:[0-9a-f]{64}$/
const PAGE_DIR_RE = /^p([1-9]\d{0,4})$/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

export class SnapshotError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SnapshotError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

function cloneJsonSafe(value) {
  try {
    return structuredClone(value)
  } catch {
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }
}

function resolveNowIso(now) {
  if (now === undefined || now === null) return new Date().toISOString()
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function tempSibling(filePath) {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
  )
}

function writeBytesAtomic(filePath, bytes) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = tempSibling(filePath)
  try {
    fs.writeFileSync(temporary, bytes)
    fs.renameSync(temporary, filePath)
  } catch (cause) {
    try {
      fs.unlinkSync(temporary)
    } catch {
      // best-effort cleanup of the temporary only
    }
    throw cause
  }
}

function copyFileAtomic(sourcePath, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const temporary = tempSibling(targetPath)
  try {
    fs.copyFileSync(sourcePath, temporary)
    fs.renameSync(temporary, targetPath)
  } catch (cause) {
    try {
      fs.unlinkSync(temporary)
    } catch {
      // best-effort cleanup of the temporary only
    }
    throw cause
  }
}

// ---------------------------------------------------------------------------
// HTML sanitizer (pure string/regex; defense in depth for sandbox iframes)
// ---------------------------------------------------------------------------

const BLOCK_TAGS = 'script|style|noscript|iframe|object|template'
const PAIRED_BLOCK_RE = new RegExp(
  `<\\s*(${BLOCK_TAGS})\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`,
  'gi',
)
const SELF_CLOSING_BLOCK_RE = new RegExp(`<\\s*(?:${BLOCK_TAGS})\\b[^>]*\\/\\s*>`, 'gi')
const UNCLOSED_BLOCK_RE = new RegExp(`<\\s*(?:${BLOCK_TAGS})\\b[^>]*>[\\s\\S]*$`, 'gi')
const STRAY_CLOSE_BLOCK_RE = new RegExp(`<\\s*\\/\\s*(?:${BLOCK_TAGS})\\s*>`, 'gi')
const LINK_BASE_EMBED_RE = /<\s*(?:embed|link|base)\b[^>]*>/gi
const META_REFRESH_RE = /<\s*meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh[^>]*>/gi
// `/` is a valid attribute separator in HTML (`<img/onerror=...>`); backticks
// are valid unquoted attribute values in sloppy markup. Both are used to smuggle
// handlers past a whitespace-only regex, so both are covered here.
const INLINE_HANDLER_RE = /[\s/]+on[a-z]{3,}\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s"'=<>`]+)/gi
const URL_ATTR_RE =
  /(\s)(href|src|xlink:href|action|formaction|poster|data|background|srcset|ping|srcdoc|archive|codebase|longdesc|manifest|usemap|icon|profile|cite)\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'=<>`]+))/gi
const STYLE_ATTR_RE = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'=<>`]+))/gi

const RESOURCE_ATTRS = new Set([
  'src',
  'xlink:href',
  'poster',
  'data',
  'background',
  'srcset',
  'archive',
  'codebase',
  'longdesc',
  'manifest',
  'usemap',
  'icon',
  'profile',
])
const DANGEROUS_SCHEME_RE = /^(?:javascript|vbscript|livescript|mocha|data):/i
const ALLOWED_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,/i
const NON_HANDLER_ON_NAMES = new Set(['online'])

/** Lowercase scheme probe resistant to entities and embedded whitespace. */
function schemeProbe(value) {
  let text = String(value ?? '')
  text = text.replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
    const code = parseInt(hex, 16)
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
  text = text.replace(/&#(\d+);?/g, (_, dec) => {
    const code = Number(dec)
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
  text = text.replace(/&(colon|tab|newline|sol|period);/gi, (_, name) => {
    const map = { colon: ':', tab: '\t', newline: '\n', sol: '/', period: '.' }
    return map[String(name).toLowerCase()] ?? ''
  })
  return text.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()
}

function sanitizeDetailed(html) {
  const stats = { removedScripts: 0, removedHandlers: 0, removedExternal: 0 }
  if (typeof html !== 'string' || html.length === 0) {
    return { html: typeof html === 'string' ? html : '', ...stats }
  }
  // NUL bytes can split an attribute name (`on\u0000error=...`) and would
  // otherwise become a live handler when removed after the handler pass.
  let out = html.replace(/\u0000/g, '')

  // 1. Dangerous elements and their content.
  out = out.replace(PAIRED_BLOCK_RE, () => {
    stats.removedScripts += 1
    return ''
  })
  out = out.replace(SELF_CLOSING_BLOCK_RE, () => {
    stats.removedScripts += 1
    return ''
  })
  // An unclosed dangerous tag hides the rest of the document: drop it all.
  out = out.replace(UNCLOSED_BLOCK_RE, () => {
    stats.removedScripts += 1
    return ''
  })
  out = out.replace(STRAY_CLOSE_BLOCK_RE, () => {
    stats.removedScripts += 1
    return ''
  })
  // 2. External resource / document-level tags.
  out = out.replace(LINK_BASE_EMBED_RE, () => {
    stats.removedExternal += 1
    return ''
  })
  out = out.replace(META_REFRESH_RE, () => {
    stats.removedExternal += 1
    return ''
  })
  // 3. Inline event handlers.
  out = out.replace(INLINE_HANDLER_RE, (match) => {
    const name = match.trim().split(/\s*=/)[0].replace(/^[\s/]+/, '').toLowerCase()
    if (NON_HANDLER_ON_NAMES.has(name)) return match
    stats.removedHandlers += 1
    return ''
  })
  // 4. URL-bearing attributes.
  out = out.replace(
    URL_ATTR_RE,
    (match, _lead, rawName, doubleQuoted, singleQuoted, backtick, unquoted) => {
      const name = String(rawName).toLowerCase()
      const value = doubleQuoted ?? singleQuoted ?? backtick ?? unquoted ?? ''
      if (name === 'srcdoc') {
        stats.removedHandlers += 1
        return ''
      }
      if (name === 'ping') {
        stats.removedExternal += 1
        return ''
      }
      const probe = schemeProbe(value)
      if (!probe) return match
      if (DANGEROUS_SCHEME_RE.test(probe)) {
        if (RESOURCE_ATTRS.has(name) && ALLOWED_DATA_IMAGE_RE.test(probe)) return match
        stats.removedHandlers += 1
        return ''
      }
      if (probe.startsWith('//')) {
        stats.removedExternal += 1
        return ''
      }
      if (/^[a-z][a-z0-9+.-]*:/.test(probe)) {
        stats.removedExternal += 1
        return ''
      }
      return match
    },
  )
  // 5. Inline styles that can fetch remote resources or execute script.
  out = out.replace(STYLE_ATTR_RE, (match, doubleQuoted, singleQuoted, backtick, unquoted) => {
    const value = doubleQuoted ?? singleQuoted ?? backtick ?? unquoted ?? ''
    if (!value) return match
    if (/expression\s*\(|javascript:|vbscript:|behavior\s*:|@import/i.test(value)) {
      stats.removedHandlers += 1
      return ''
    }
    if (/url\s*\(/i.test(value)) {
      stats.removedExternal += 1
      return ''
    }
    return match
  })
  return { html: out, ...stats }
}

/**
 * Remove active content, inline handlers and external resources from a page
 * snapshot. Pure, never throws; non-strings become ''.
 */
export function sanitizeHtml(html) {
  return sanitizeDetailed(html).html
}

/**
 * Sanitization counters for a page snapshot. `clean` is true when nothing
 * had to be removed (the input was already safe to show).
 *
 * @returns {{removedScripts: number, removedHandlers: number, removedExternal: number, clean: boolean}}
 */
export function htmlSecurityReport(html) {
  const result = sanitizeDetailed(html)
  return {
    removedScripts: result.removedScripts,
    removedHandlers: result.removedHandlers,
    removedExternal: result.removedExternal,
    clean: result.removedScripts + result.removedHandlers + result.removedExternal === 0,
  }
}

// ---------------------------------------------------------------------------
// Manifest build / validate
// ---------------------------------------------------------------------------

function normalizeFileEntry(name, entry) {
  if (!isAllowedSnapshotFile(name)) {
    throw new SnapshotError('SNAPSHOT_FILE_NOT_ALLOWED', `file ${name} is not part of the snapshot layout`)
  }
  if (!isPlainObject(entry)) {
    throw new SnapshotError('INVALID_MANIFEST_FILES', `file entry ${name} must be {bytes, sha256}`)
  }
  const bytes = entry.bytes
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new SnapshotError('INVALID_MANIFEST_FILES', `file entry ${name}.bytes must be a non-negative integer`)
  }
  let digest = entry.sha256
  if (typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)) digest = `sha256:${digest}`
  if (typeof digest !== 'string' || !SHA256_RE.test(digest)) {
    throw new SnapshotError('INVALID_MANIFEST_FILES', `file entry ${name}.sha256 must be sha256:<64 hex>`)
  }
  return { bytes, sha256: digest }
}

function normalizeVideoBackupForBuild(input, files) {
  const row = isPlainObject(input) ? input : {}
  const status = row.status === undefined ? 'off' : row.status
  if (!SNAPSHOT_VIDEO_BACKUP_STATUSES.includes(status)) {
    throw new SnapshotError('INVALID_VIDEO_BACKUP', `videoBackup.status must be one of ${SNAPSHOT_VIDEO_BACKUP_STATUSES.join(', ')}`)
  }
  const videoFiles = Object.keys(files).filter(isVideoBackupFile)
  if (videoFiles.length > 1) {
    throw new SnapshotError('INVALID_VIDEO_BACKUP', 'at most one video backup file is allowed')
  }
  const hasVideoFile = videoFiles.length === 1
  const videoFilePath = hasVideoFile ? videoFiles[0] : null
  if (status === 'ok' && !hasVideoFile) {
    throw new SnapshotError('INVALID_VIDEO_BACKUP', 'videoBackup.status ok requires files["video/backup-<height>p.mp4"]')
  }
  if (status !== 'ok' && hasVideoFile) {
    throw new SnapshotError('INVALID_VIDEO_BACKUP', `files["${videoFilePath}"] requires videoBackup.status ok`)
  }
  const record = { status }
  if (status === 'ok') {
    if (row.path !== undefined && row.path !== null && row.path !== videoFilePath) {
      throw new SnapshotError('INVALID_VIDEO_BACKUP', 'videoBackup.path does not match the stored video file')
    }
    record.path = videoFilePath
    record.bytes = files[videoFilePath].bytes
    record.sha256 = files[videoFilePath].sha256
    if (typeof row.sha256 === 'string' && row.sha256 !== record.sha256) {
      throw new SnapshotError('INVALID_VIDEO_BACKUP', 'videoBackup.sha256 does not match the stored file entry')
    }
  }
  for (const key of ['width', 'height']) {
    if (row[key] !== undefined && row[key] !== null) {
      if (!Number.isInteger(row[key]) || row[key] <= 0) {
        throw new SnapshotError('INVALID_VIDEO_BACKUP', `videoBackup.${key} must be a positive integer`)
      }
      record[key] = row[key]
    }
  }
  if (row.durationSec !== undefined && row.durationSec !== null) {
    if (typeof row.durationSec !== 'number' || !Number.isFinite(row.durationSec) || row.durationSec < 0) {
      throw new SnapshotError('INVALID_VIDEO_BACKUP', 'videoBackup.durationSec must be a non-negative number')
    }
    record.durationSec = row.durationSec
  }
  for (const key of ['sourceUrlAtCapture', 'capturedAt', 'code']) {
    if (row[key] !== undefined && row[key] !== null) {
      if (!isNonEmptyString(row[key])) {
        throw new SnapshotError('INVALID_VIDEO_BACKUP', `videoBackup.${key} must be a non-empty string`)
      }
      record[key] = row[key]
    }
  }
  return record
}

function bareSha256Hex(value) {
  if (typeof value !== 'string') return null
  const hex = value.startsWith('sha256:') ? value.slice(7) : value
  return /^[0-9a-f]{64}$/i.test(hex) ? hex.toLowerCase() : null
}

function metaEssentialOf(metaDoc) {
  const doc = isPlainObject(metaDoc) ? metaDoc : {}
  const video = isPlainObject(doc.video) ? doc.video : {}
  const pickString = (key) => {
    if (typeof doc[key] === 'string' && doc[key]) return doc[key]
    if (typeof video[key] === 'string' && video[key]) return video[key]
    return null
  }
  const rawDuration =
    doc.durationSec !== undefined && doc.durationSec !== null ? doc.durationSec : video.durationSec
  const duration = Number(rawDuration)
  return {
    title: pickString('title'),
    owner: pickString('owner'),
    durationSec:
      rawDuration !== null && rawDuration !== '' && Number.isFinite(duration) ? duration : null,
    url: pickString('url'),
  }
}

function subtitlesEssentialOf(subtitlesDoc) {
  if (!isPlainObject(subtitlesDoc)) return null
  return {
    provenance:
      typeof subtitlesDoc.provenance === 'string' && subtitlesDoc.provenance
        ? subtitlesDoc.provenance
        : null,
    lines: Array.isArray(subtitlesDoc.lines) ? subtitlesDoc.lines : [],
  }
}

function hotCommentsEssentialOf(hotCommentsDoc) {
  if (Array.isArray(hotCommentsDoc)) return hotCommentsDoc
  if (isPlainObject(hotCommentsDoc) && Array.isArray(hotCommentsDoc.items)) return hotCommentsDoc.items
  return null
}

/**
 * Normalized semantic content hash (hashVersion 2).
 * Excludes volatile fields (`capturedAt`, `fetchedAt`, `htmlSecurity`, likes) and
 * raw `page.html` bytes; video contributes only its sha256 when status is ok.
 */
export function computeNormalizedContentHashV2({
  bvid,
  p = 1,
  subtitlesDoc = null,
  hotCommentsDoc = null,
  danmakuSha256 = null,
  videoSha256 = null,
  metaDoc = null,
  hashSeed = null,
} = {}) {
  return hashObject({
    hashVersion: SNAPSHOT_HASH_VERSION,
    bvid: bvid ?? null,
    p,
    subtitles: subtitlesEssentialOf(subtitlesDoc),
    hotComments: hotCommentsEssentialOf(hotCommentsDoc),
    danmakuSha256: bareSha256Hex(danmakuSha256),
    videoSha256: bareSha256Hex(videoSha256),
    meta: metaEssentialOf(metaDoc),
    ...(hashSeed !== undefined && hashSeed !== null ? { hashSeed } : {}),
  })
}

/** Shared normalization for lightweight capture probe comments (both sides). */
export function normalizeProbeHotItems(items) {
  if (!Array.isArray(items)) return []
  return items.slice(0, HOT_COMMENTS_LIMIT).map((item) => {
    const replies = Array.isArray(item?.replies) ? item.replies : []
    return {
      rpid: item?.rpid === undefined || item?.rpid === null ? null : String(item.rpid),
      text: String(item?.text ?? ''),
      replies: replies.map((reply) =>
        typeof reply === 'string' ? reply : String(reply?.text ?? ''),
      ),
    }
  })
}

/**
 * Lightweight probe hash: subtitle lines as-is + comment {rpid,text,replies}
 * (ignores like counts and reply counters that jitter between fetches).
 */
export function computeCaptureProbeHash({
  bvid,
  p = 1,
  subtitlesLines = [],
  hotCommentItems = [],
} = {}) {
  return hashObject({
    bvid,
    p,
    subtitles: Array.isArray(subtitlesLines) ? subtitlesLines : [],
    hotComments: normalizeProbeHotItems(hotCommentItems),
  })
}

/**
 * Normalize a snapshot manifest. Throws SnapshotError on invalid input.
 *
 * @param {object} input
 * @returns {object} manifest with schemaVersion 2 and a `contentHash`
 */
export function buildManifest(input = {}) {
  if (!isPlainObject(input)) {
    throw new SnapshotError('INVALID_MANIFEST', 'manifest input must be an object')
  }
  const { bvid, files, counts, videoBackup, meta, hashSeed, now, htmlSanitized } = input
  const p = input.p === undefined || input.p === null ? 1 : input.p
  const capturedAt = input.capturedAt
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    throw new SnapshotError('INVALID_BVID', 'bvid must look like BV + 10 chars')
  }
  if (!Number.isSafeInteger(p) || p < 1 || p > 99999) {
    throw new SnapshotError('INVALID_SNAPSHOT_PAGE', 'p must be a positive integer')
  }
  if (!isNonEmptyString(capturedAt)) {
    throw new SnapshotError('INVALID_CAPTURED_AT', 'capturedAt must be a non-empty ISO timestamp')
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    throw new SnapshotError('INVALID_MANIFEST_SCHEMA', `only schemaVersion ${SNAPSHOT_SCHEMA_VERSION} is supported`)
  }
  if (files !== undefined && !isPlainObject(files)) {
    throw new SnapshotError('INVALID_MANIFEST_FILES', 'files must be an object')
  }
  const normalizedFiles = {}
  for (const [name, entry] of Object.entries(isPlainObject(files) ? files : {})) {
    normalizedFiles[name] = normalizeFileEntry(name, entry)
  }

  const sourceCounts = isPlainObject(counts) ? counts : {}
  const hotCaptured = sourceCounts.hotCommentsCaptured === undefined ? 0 : sourceCounts.hotCommentsCaptured
  const repliesCaptured = sourceCounts.repliesCaptured === undefined ? 0 : sourceCounts.repliesCaptured
  if (!Number.isInteger(hotCaptured) || hotCaptured < 0 || hotCaptured > HOT_COMMENTS_LIMIT) {
    throw new SnapshotError('INVALID_MANIFEST_COUNTS', `counts.hotCommentsCaptured must be an integer 0..${HOT_COMMENTS_LIMIT}`)
  }
  if (!Number.isInteger(repliesCaptured) || repliesCaptured < 0) {
    throw new SnapshotError('INVALID_MANIFEST_COUNTS', 'counts.repliesCaptured must be a non-negative integer')
  }
  const normalizedCounts = {
    hotCommentsLimit: HOT_COMMENTS_LIMIT,
    hotCommentsCaptured: hotCaptured,
    repliesCaptured,
    repliesNotCounted: true,
  }
  for (const key of ['subtitles', 'danmaku', 'subtitleLines']) {
    const value = sourceCounts[key] === undefined ? 0 : sourceCounts[key]
    if (!Number.isInteger(value) || value < 0) {
      throw new SnapshotError('INVALID_MANIFEST_COUNTS', `counts.${key} must be a non-negative integer`)
    }
    if (key !== 'subtitleLines' || sourceCounts.subtitleLines !== undefined) normalizedCounts[key] = value
  }

  const derivedComplete = {
    meta: Object.prototype.hasOwnProperty.call(normalizedFiles, 'meta.json'),
    html: Object.prototype.hasOwnProperty.call(normalizedFiles, 'page.html'),
    subtitles: Object.prototype.hasOwnProperty.call(normalizedFiles, 'subtitles.json'),
    danmaku: Object.prototype.hasOwnProperty.call(normalizedFiles, 'danmaku.ndjson.gz'),
    hotComments: Object.prototype.hasOwnProperty.call(normalizedFiles, 'hot-comments.json'),
  }
  const complete = { ...derivedComplete }
  if (input.complete !== undefined) {
    if (!isPlainObject(input.complete)) {
      throw new SnapshotError('INVALID_MANIFEST_COMPLETE', 'complete must be an object of booleans')
    }
    for (const key of Object.keys(derivedComplete)) {
      if (input.complete[key] !== undefined) {
        if (typeof input.complete[key] !== 'boolean') {
          throw new SnapshotError('INVALID_MANIFEST_COMPLETE', `complete.${key} must be a boolean`)
        }
        complete[key] = input.complete[key]
      }
    }
  }
  const fileForComplete = {
    meta: 'meta.json',
    html: 'page.html',
    subtitles: 'subtitles.json',
    danmaku: 'danmaku.ndjson.gz',
    hotComments: 'hot-comments.json',
  }
  for (const [key, fileName] of Object.entries(fileForComplete)) {
    const present = Object.prototype.hasOwnProperty.call(normalizedFiles, fileName)
    if (complete[key] !== present) {
      throw new SnapshotError(
        'INVALID_MANIFEST_COMPLETE',
        `complete.${key} (${complete[key]}) disagrees with files["${fileName}"] presence`,
      )
    }
  }

  if (input.hashVersion !== undefined && input.hashVersion !== 1 && input.hashVersion !== SNAPSHOT_HASH_VERSION) {
    throw new SnapshotError('INVALID_HASH_VERSION', `hashVersion must be 1 or ${SNAPSHOT_HASH_VERSION}`)
  }
  if (
    input.probeHash !== undefined &&
    input.probeHash !== null &&
    (typeof input.probeHash !== 'string' || !SHA256_RE.test(input.probeHash))
  ) {
    throw new SnapshotError('INVALID_PROBE_HASH', 'probeHash must be sha256:<64 hex>')
  }
  const hashVersion = input.hashVersion === 1 ? 1 : SNAPSHOT_HASH_VERSION
  const normalizedVideo = normalizeVideoBackupForBuild(videoBackup, normalizedFiles)
  const metaBlock = isPlainObject(meta) ? cloneJsonSafe(meta) : undefined
  let contentHash
  if (hashVersion === 1) {
    contentHash = hashObject({
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      bvid,
      p,
      capturedAt,
      files: normalizedFiles,
      counts: normalizedCounts,
      videoBackup: normalizedVideo,
      ...(metaBlock !== undefined ? { meta: metaBlock } : {}),
      ...(hashSeed !== undefined && hashSeed !== null ? { hashSeed } : {}),
    })
  } else if (isPlainObject(input.contentHashInput)) {
    contentHash = computeNormalizedContentHashV2({
      bvid,
      p,
      ...input.contentHashInput,
    })
  } else {
    // Pure fallback without disk reads (unit tests / callers passing only files):
    // hashes the deterministic manifest file entries except volatile page.html,
    // plus hasHtml, video status+sha and essential meta. Not mixed with the
    // on-disk normalized media digest path used by writeSnapshotFiles.
    const filesDigest = {}
    for (const [name, entry] of Object.entries(normalizedFiles)) {
      if (name === 'page.html') continue
      filesDigest[name] = { bytes: entry.bytes, sha256: entry.sha256 }
    }
    contentHash = hashObject({
      hashVersion: SNAPSHOT_HASH_VERSION,
      bvid,
      p,
      files: filesDigest,
      hasHtml: Boolean(normalizedFiles['page.html']),
      videoBackup: {
        status: normalizedVideo.status,
        sha256: normalizedVideo.status === 'ok' ? normalizedVideo.sha256 : null,
      },
      meta: metaEssentialOf(metaBlock),
      ...(hashSeed !== undefined && hashSeed !== null ? { hashSeed } : {}),
    })
  }
  const manifest = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    bvid,
    p,
    capturedAt,
    contentHash,
    hashVersion,
    ...(input.probeHash !== undefined && input.probeHash !== null
      ? { probeHash: input.probeHash }
      : {}),
    counts: normalizedCounts,
    files: normalizedFiles,
    complete,
    videoBackup: normalizedVideo,
    ...(metaBlock !== undefined ? { meta: metaBlock } : {}),
    ...(isPlainObject(htmlSanitized) ? { htmlSanitized: cloneJsonSafe(htmlSanitized) } : {}),
    updatedAt: resolveNowIso(now),
  }
  return manifest
}

/**
 * Validate a manifest read from disk. Never throws.
 *
 * @returns {{ ok: boolean, errors: Array<{code: string, path: string, message: string}> }}
 */
export function validateManifest(manifest) {
  const errors = []
  const push = (code, pathName, message) => errors.push({ code, path: pathName, message })
  if (!isPlainObject(manifest)) {
    push('MANIFEST_TYPE', 'manifest', 'manifest must be an object')
    return { ok: false, errors }
  }
  if (manifest.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    push('MANIFEST_SCHEMA_VERSION', 'schemaVersion', `schemaVersion must be ${SNAPSHOT_SCHEMA_VERSION}`)
  }
  if (typeof manifest.bvid !== 'string' || !BVID_RE.test(manifest.bvid)) {
    push('MANIFEST_BVID', 'bvid', 'bvid must look like BV + 10 chars')
  }
  if (!Number.isSafeInteger(manifest.p) || manifest.p < 1 || manifest.p > 99999) {
    push('MANIFEST_PAGE', 'p', 'p must be a positive integer')
  }
  if (!isNonEmptyString(manifest.capturedAt)) {
    push('MANIFEST_CAPTURED_AT', 'capturedAt', 'capturedAt must be a non-empty string')
  }
  if (typeof manifest.contentHash !== 'string' || !SHA256_RE.test(manifest.contentHash)) {
    push('MANIFEST_CONTENT_HASH', 'contentHash', 'contentHash must be sha256:<64 hex>')
  }
  if (
    manifest.hashVersion !== undefined &&
    manifest.hashVersion !== 1 &&
    manifest.hashVersion !== SNAPSHOT_HASH_VERSION
  ) {
    push('MANIFEST_HASH_VERSION', 'hashVersion', `hashVersion must be 1 or ${SNAPSHOT_HASH_VERSION}`)
  }
  if (
    manifest.probeHash !== undefined &&
    manifest.probeHash !== null &&
    (typeof manifest.probeHash !== 'string' || !SHA256_RE.test(manifest.probeHash))
  ) {
    push('MANIFEST_PROBE_HASH', 'probeHash', 'probeHash must be sha256:<64 hex>')
  }
  if (!isNonEmptyString(manifest.updatedAt)) {
    push('MANIFEST_UPDATED_AT', 'updatedAt', 'updatedAt must be a non-empty timestamp')
  }

  const files = isPlainObject(manifest.files) ? manifest.files : null
  if (!files) {
    push('MANIFEST_FILES', 'files', 'files must be an object')
  } else {
    for (const [name, entry] of Object.entries(files)) {
      if (!isAllowedSnapshotFile(name)) {
        push('MANIFEST_FILE_NOT_ALLOWED', `files.${name}`, `file ${name} is not part of the snapshot layout`)
        continue
      }
      if (!isPlainObject(entry)) {
        push('MANIFEST_FILE_ENTRY', `files.${name}`, 'file entry must be {bytes, sha256}')
        continue
      }
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
        push('MANIFEST_FILE_BYTES', `files.${name}.bytes`, 'bytes must be a non-negative integer')
      }
      if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
        push('MANIFEST_FILE_HASH', `files.${name}.sha256`, 'sha256 must look like sha256:<64 hex>')
      }
    }
  }

  const counts = isPlainObject(manifest.counts) ? manifest.counts : null
  if (!counts) {
    push('MANIFEST_COUNTS', 'counts', 'counts must be an object')
  } else {
    if (counts.hotCommentsLimit !== HOT_COMMENTS_LIMIT) {
      push('MANIFEST_HOT_LIMIT', 'counts.hotCommentsLimit', `hotCommentsLimit must be ${HOT_COMMENTS_LIMIT}`)
    }
    if (
      !Number.isInteger(counts.hotCommentsCaptured) ||
      counts.hotCommentsCaptured < 0 ||
      counts.hotCommentsCaptured > HOT_COMMENTS_LIMIT
    ) {
      push('MANIFEST_HOT_COUNT', 'counts.hotCommentsCaptured', `hotCommentsCaptured must be 0..${HOT_COMMENTS_LIMIT}`)
    }
    if (counts.repliesNotCounted !== true) {
      push('MANIFEST_REPLIES_NOT_COUNTED', 'counts.repliesNotCounted', 'repliesNotCounted must be true')
    }
    if (!Number.isInteger(counts.repliesCaptured) || counts.repliesCaptured < 0) {
      push('MANIFEST_REPLIES_COUNT', 'counts.repliesCaptured', 'repliesCaptured must be a non-negative integer')
    }
    for (const key of ['subtitles', 'danmaku', 'subtitleLines']) {
      if (counts[key] === undefined && key === 'subtitleLines') continue
      if (!Number.isInteger(counts[key]) || counts[key] < 0) {
        push('MANIFEST_COUNT', `counts.${key}`, `${key} must be a non-negative integer`)
      }
    }
  }

  const complete = isPlainObject(manifest.complete) ? manifest.complete : null
  if (!complete) {
    push('MANIFEST_COMPLETE', 'complete', 'complete must be an object')
  } else {
    const fileForComplete = {
      meta: 'meta.json',
      html: 'page.html',
      subtitles: 'subtitles.json',
      danmaku: 'danmaku.ndjson.gz',
      hotComments: 'hot-comments.json',
    }
    for (const [key, fileName] of Object.entries(fileForComplete)) {
      if (typeof complete[key] !== 'boolean') {
        push('MANIFEST_COMPLETE', `complete.${key}`, 'complete flags must be booleans')
        continue
      }
      if (files) {
        const present = Object.prototype.hasOwnProperty.call(files, fileName)
        if (complete[key] !== present) {
          push(
            'MANIFEST_COMPLETE_MISMATCH',
            `complete.${key}`,
            `complete.${key} disagrees with files["${fileName}"]`,
          )
        }
      }
    }
  }

  const video = manifest.videoBackup
  if (!isPlainObject(video)) {
    push('MANIFEST_VIDEO_BACKUP', 'videoBackup', 'videoBackup must be an object')
  } else {
    if (!SNAPSHOT_VIDEO_BACKUP_STATUSES.includes(video.status)) {
      push(
        'MANIFEST_VIDEO_BACKUP',
        'videoBackup.status',
        `videoBackup.status must be one of ${SNAPSHOT_VIDEO_BACKUP_STATUSES.join(', ')}`,
      )
    }
    const videoFiles = files ? Object.keys(files).filter(isVideoBackupFile) : []
    const hasVideoFile = videoFiles.length > 0
    if (video.status === 'ok') {
      if (videoFiles.length !== 1) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup', 'status ok needs exactly one video backup file')
      }
      if (!isVideoBackupFile(video.path)) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup.path', 'videoBackup.path must look like video/backup-<height>p.mp4')
      } else if (videoFiles.length === 1 && video.path !== videoFiles[0]) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup.path', 'videoBackup.path does not match the stored video file')
      }
      if (typeof video.sha256 !== 'string' || !SHA256_RE.test(video.sha256)) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup.sha256', 'videoBackup.sha256 must be sha256:<64 hex>')
      }
      if (!Number.isSafeInteger(video.bytes) || video.bytes <= 0) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup.bytes', 'videoBackup.bytes must be a positive integer')
      }
      if (isVideoBackupFile(video.path) && files && !Object.prototype.hasOwnProperty.call(files, video.path)) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup', `status ok needs files["${video.path}"]`)
      } else if (isVideoBackupFile(video.path) && files && video.sha256 !== files[video.path]?.sha256) {
        push('MANIFEST_VIDEO_BACKUP', 'videoBackup.sha256', 'videoBackup.sha256 does not match the stored file entry')
      }
    } else if (hasVideoFile) {
      push('MANIFEST_VIDEO_BACKUP', 'videoBackup', 'a stored video backup requires status ok')
    }
    for (const key of ['width', 'height']) {
      if (video[key] !== undefined && (!Number.isInteger(video[key]) || video[key] <= 0)) {
        push('MANIFEST_VIDEO_BACKUP', `videoBackup.${key}`, `${key} must be a positive integer`)
      }
    }
    if (
      video.durationSec !== undefined &&
      (typeof video.durationSec !== 'number' || !Number.isFinite(video.durationSec) || video.durationSec < 0)
    ) {
      push('MANIFEST_VIDEO_BACKUP', 'videoBackup.durationSec', 'durationSec must be a non-negative number')
    }
  }

  const credentials = assertCredentialFree(manifest, 'manifest')
  if (!credentials.ok) {
    push('MANIFEST_CREDENTIAL', credentials.path ?? 'manifest', 'manifests must not store credentials')
  }
  return { ok: errors.length === 0, errors }
}

// ---------------------------------------------------------------------------
// Writing one capture
// ---------------------------------------------------------------------------

function fileEntryOf(filePath) {
  const bytes = fs.readFileSync(filePath)
  const stats = fs.statSync(filePath)
  return { bytes: stats.size, sha256: sha256(bytes) }
}

function normalizeSubtitleItems(subtitles) {
  let rows = []
  let provenance = null
  if (Array.isArray(subtitles)) rows = subtitles
  else if (isPlainObject(subtitles)) {
    if (Array.isArray(subtitles.lines)) rows = subtitles.lines
    else if (Array.isArray(subtitles.items)) rows = subtitles.items
    if (typeof subtitles.provenance === 'string' && subtitles.provenance) provenance = subtitles.provenance
  }
  const items = rows.map((row) => {
    if (typeof row === 'string') return { text: row }
    if (isPlainObject(row)) return cloneJsonSafe(row)
    return { text: String(row ?? '') }
  })
  return { items, provenance }
}

function countNdjsonLines(text) {
  return String(text ?? '')
    .split('\n')
    .filter((line) => line.trim().length > 0).length
}

function danmakuBufferOf(danmaku) {
  if (Buffer.isBuffer(danmaku) || danmaku instanceof Uint8Array) {
    const buffer = Buffer.from(danmaku)
    return { buffer, count: countNdjsonLines(buffer.toString('utf8')) }
  }
  if (typeof danmaku === 'string') {
    return { buffer: Buffer.from(danmaku, 'utf8'), count: countNdjsonLines(danmaku) }
  }
  if (Array.isArray(danmaku)) {
    const lines = danmaku.map((row) => JSON.stringify(row))
    return {
      buffer: Buffer.from(danmaku.length ? `${lines.join('\n')}\n` : '', 'utf8'),
      count: danmaku.length,
    }
  }
  return null
}

function normalizeHotCommentsInput(hotComments) {
  let rows = null
  if (Array.isArray(hotComments)) rows = hotComments
  else if (isPlainObject(hotComments) && Array.isArray(hotComments.items)) rows = hotComments.items
  if (!rows) return null
  const capped = rows.slice(0, HOT_COMMENTS_LIMIT)
  let repliesCaptured = 0
  const items = capped.map((row) => {
    const base = isPlainObject(row) ? cloneJsonSafe(row) : { text: String(row ?? '') }
    const replies = Array.isArray(base.replies)
      ? base.replies.map((reply) => (isPlainObject(reply) ? cloneJsonSafe(reply) : { text: String(reply ?? '') }))
      : []
    base.replies = replies
    base.repliesCount = replies.length
    repliesCaptured += replies.length
    return base
  })
  return { items, captured: items.length, repliesCaptured, received: rows.length }
}

function coverBufferOf(cover) {
  if (cover === undefined || cover === null) return null
  if (Buffer.isBuffer(cover) || cover instanceof Uint8Array) return Buffer.from(cover)
  if (isPlainObject(cover)) {
    if (Buffer.isBuffer(cover.data) || cover.data instanceof Uint8Array) return Buffer.from(cover.data)
    if (typeof cover.sourcePath === 'string' && cover.sourcePath) return fs.readFileSync(cover.sourcePath)
    if (typeof cover.base64 === 'string' && cover.base64) return Buffer.from(cover.base64, 'base64')
  }
  return null
}

function pickVideoFields(record, keys) {
  const picked = {}
  for (const key of keys) {
    if (record[key] !== undefined) picked[key] = record[key]
  }
  return picked
}

function videoBackupHeightOf(value) {
  const number = Number(value)
  return Number.isInteger(number) && number >= 100 && number <= 2160 ? number : null
}

function resolveVideoBackupTarget(files, videoBackup, options = {}) {
  const input = isPlainObject(videoBackup) ? videoBackup : {}
  if (input.path !== undefined && input.path !== null && input.path !== '') {
    if (!isVideoBackupFile(input.path)) {
      return {
        ok: false,
        code: 'INVALID_VIDEO_BACKUP',
        message: 'videoBackup.path must look like video/backup-<height>p.mp4',
      }
    }
    return {
      ok: true,
      relative: input.path,
      absolute: path.join(files.dir, ...input.path.split('/')),
    }
  }
  const height =
    videoBackupHeightOf(options.videoMaxHeight) ??
    videoBackupHeightOf(input.maxHeight) ??
    videoBackupHeightOf(input.videoMaxHeight) ??
    videoBackupHeightOf(input.height) ??
    480
  const relative = `video/backup-${height}p.mp4`
  return { ok: true, relative, absolute: path.join(files.dir, ...relative.split('/')) }
}

function storeVideoBackup(files, videoBackup, nowIso, target = null) {
  const input = isPlainObject(videoBackup) ? videoBackup : {}
  const status = typeof input.status === 'string' ? input.status : input.sourcePath ? 'ok' : 'off'
  const record = { status }
  const videoRel = target?.relative ?? 'video/backup-480p.mp4'
  const videoAbs = target?.absolute ?? files.videoBackup
  for (const key of ['width', 'height', 'durationSec', 'sourceUrlAtCapture', 'capturedAt', 'code']) {
    if (input[key] !== undefined && input[key] !== null) record[key] = input[key]
  }
  let sourcePath = null
  if (typeof input.sourcePath === 'string' && input.sourcePath.length > 0) sourcePath = input.sourcePath
  if (sourcePath) {
    try {
      if (!fs.existsSync(sourcePath)) {
        throw new SnapshotError('VIDEO_BACKUP_SOURCE_MISSING', 'video backup source file does not exist')
      }
      copyFileAtomic(sourcePath, videoAbs)
      const copied = fileEntryOf(videoAbs)
      if (copied.bytes <= 0) {
        try {
          fs.rmSync(videoAbs, { force: true })
        } catch {
          // A zero-byte backup is unusable either way.
        }
        return {
          record: {
            status: 'failed',
            code: typeof input.code === 'string' && input.code ? input.code : 'VIDEO_BACKUP_EMPTY',
            ...pickVideoFields(record, ['width', 'height', 'durationSec', 'sourceUrlAtCapture', 'capturedAt']),
          },
          entry: null,
          relative: videoRel,
        }
      }
      record.status = 'ok'
      delete record.code
      record.path = videoRel
      return { record, entry: copied, relative: videoRel }
    } catch (cause) {
      const failed = {
        status: 'failed',
        code:
          typeof input.code === 'string' && input.code
            ? input.code
            : cause instanceof SnapshotError
              ? cause.code
              : 'VIDEO_BACKUP_FAILED',
        ...pickVideoFields(record, ['width', 'height', 'durationSec', 'sourceUrlAtCapture', 'capturedAt']),
      }
      return { record: failed, entry: null, relative: videoRel }
    }
  }
  if (record.status === 'ok') {
    if (fs.existsSync(videoAbs)) {
      record.path = videoRel
      return { record, entry: fileEntryOf(videoAbs), relative: videoRel }
    }
    record.status = 'failed'
    record.code = typeof input.code === 'string' && input.code ? input.code : 'VIDEO_BACKUP_MISSING'
  }
  return { record, entry: null, relative: videoRel }
}

/**
 * Write one complete/partial capture, atomically per file, manifest last.
 *
 * @returns {{ok: true, manifest: object, dir: string, bytes: {html: number, video: number, total: number}}
 *   | {ok: false, code: string, message: string}}
 */
export function writeSnapshotFiles(paths, options = {}) {
  if (!isPlainObject(options)) return fail('INVALID_SNAPSHOT_PARAM', 'options must be an object')
  const { bvid, meta, html, subtitles, danmaku, hotComments, cover, videoBackup, now } = options
  const p = options.p === undefined || options.p === null ? 1 : options.p
  const capturedAt = options.capturedAt

  let files
  try {
    files = snapshotCaptureFiles(paths, bvid, p, capturedAt)
  } catch (cause) {
    return fail(
      cause instanceof PathError ? cause.code : 'INVALID_SNAPSHOT_PARAM',
      cause instanceof Error ? cause.message : String(cause),
    )
  }

  let capturedText
  if (typeof capturedAt === 'string' && isSnapshotStamp(capturedAt)) {
    capturedText = capturedAt
  } else if (typeof capturedAt === 'string' && !Number.isNaN(Date.parse(capturedAt))) {
    capturedText = capturedAt.trim()
  } else if (capturedAt instanceof Date || (typeof capturedAt === 'number' && Number.isFinite(capturedAt))) {
    const date = capturedAt instanceof Date ? capturedAt : new Date(capturedAt)
    if (Number.isNaN(date.getTime())) return fail('INVALID_CAPTURED_AT', 'capturedAt must be a valid timestamp')
    capturedText = date.toISOString()
  } else {
    return fail('INVALID_CAPTURED_AT', 'capturedAt is required (ISO timestamp)')
  }

  if (!isPlainObject(meta)) return fail('INVALID_SNAPSHOT_PARAM', 'meta must be an object')
  if (html !== undefined && typeof html !== 'string') {
    return fail('INVALID_SNAPSHOT_PARAM', 'html must be a string when provided')
  }
  let subtitleInfo = null
  if (subtitles !== undefined) {
    if (!Array.isArray(subtitles) && !isPlainObject(subtitles)) {
      return fail('INVALID_SNAPSHOT_PARAM', 'subtitles must be an array or {lines, provenance} object')
    }
    subtitleInfo = normalizeSubtitleItems(subtitles)
  }
  let danmakuInfo = null
  if (danmaku !== undefined) {
    danmakuInfo = danmakuBufferOf(danmaku)
    if (!danmakuInfo) return fail('INVALID_SNAPSHOT_PARAM', 'danmaku must be an array, string or Buffer')
  }
  let hotInfo = null
  if (hotComments !== undefined) {
    hotInfo = normalizeHotCommentsInput(hotComments)
    if (!hotInfo) return fail('INVALID_SNAPSHOT_PARAM', 'hotComments must be an array or {items: []}')
  }
  if (videoBackup !== undefined && videoBackup !== null && !isPlainObject(videoBackup)) {
    return fail('INVALID_SNAPSHOT_PARAM', 'videoBackup must be an object')
  }

  const credentials = assertCredentialFree(
    {
      meta,
      subtitles,
      danmaku: typeof danmaku === 'string' || Array.isArray(danmaku) ? danmaku : undefined,
      hotComments,
      videoBackup,
    },
    'snapshot',
  )
  if (!credentials.ok) {
    return fail('CREDENTIAL_IN_PAYLOAD', 'snapshots must not store credentials', {
      path: credentials.path,
    })
  }
  const videoTarget = resolveVideoBackupTarget(files, videoBackup, options)
  if (!videoTarget.ok) {
    return fail(videoTarget.code, videoTarget.message)
  }

  const nowIso = resolveNowIso(now)
  const htmlReport = typeof html === 'string' ? htmlSecurityReport(html) : null
  try {
    fs.mkdirSync(files.dir, { recursive: true })
    fs.mkdirSync(files.mediaDir, { recursive: true })
    fs.mkdirSync(files.videoDir, { recursive: true })
  } catch (cause) {
    return fail('SNAPSHOT_WRITE_FAILED', cause instanceof Error ? cause.message : String(cause))
  }

  const written = {}
  let htmlSanitized = null
  try {
    // meta.json
    writeFileAtomic(files.meta, `${JSON.stringify(meta, null, 2)}\n`)
    written['meta.json'] = fileEntryOf(files.meta)

    // page.html (sanitized)
    if (typeof html === 'string' && html.length > 0) {
      writeFileAtomic(files.page, sanitizeHtml(html))
      written['page.html'] = fileEntryOf(files.page)
      htmlSanitized = {
        removedScripts: htmlReport.removedScripts,
        removedHandlers: htmlReport.removedHandlers,
        removedExternal: htmlReport.removedExternal,
      }
    }

    // subtitles.json
    if (subtitleInfo) {
      const payload = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        bvid,
        p,
        capturedAt: capturedText,
        count: subtitleInfo.items.length,
        ...(subtitleInfo.provenance ? { provenance: subtitleInfo.provenance } : {}),
        lines: subtitleInfo.items,
      }
      writeFileAtomic(files.subtitles, `${JSON.stringify(payload, null, 2)}\n`)
      written['subtitles.json'] = fileEntryOf(files.subtitles)
    }

    // danmaku.ndjson.gz
    if (danmakuInfo) {
      writeBytesAtomic(files.danmaku, zlib.gzipSync(danmakuInfo.buffer))
      written['danmaku.ndjson.gz'] = fileEntryOf(files.danmaku)
    }

    // hot-comments.json (top 100 + replies, replies not counted)
    if (hotInfo) {
      const payload = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        bvid,
        p,
        capturedAt: capturedText,
        limit: HOT_COMMENTS_LIMIT,
        repliesNotCounted: true,
        total: hotInfo.captured,
        repliesCaptured: hotInfo.repliesCaptured,
        items: hotInfo.items,
      }
      writeFileAtomic(files.hotComments, `${JSON.stringify(payload, null, 2)}\n`)
      written['hot-comments.json'] = fileEntryOf(files.hotComments)
    }

    // cover (optional, best effort)
    if (cover !== undefined && cover !== null) {
      try {
        const buffer = coverBufferOf(cover)
        if (buffer && buffer.length > 0) {
          writeBytesAtomic(files.cover, buffer)
          written['media/cover.jpg'] = fileEntryOf(files.cover)
        }
      } catch {
        // A cover that cannot be read must not fail the snapshot.
      }
    }

    // video backup (the single stored copy, D8)
    const video = storeVideoBackup(files, videoBackup, nowIso, videoTarget)
    if (video.entry) written[videoTarget.relative] = video.entry

    const hashVersion = options.hashVersion === 1 ? 1 : SNAPSHOT_HASH_VERSION
    const manifest = buildManifest({
      bvid,
      p,
      capturedAt: capturedText,
      files: written,
      counts: {
        hotCommentsCaptured: hotInfo ? hotInfo.captured : 0,
        repliesCaptured: hotInfo ? hotInfo.repliesCaptured : 0,
        subtitles: subtitleInfo ? subtitleInfo.items.length : 0,
        danmaku: danmakuInfo ? danmakuInfo.count : 0,
      },
      complete: {
        meta: true,
        html: Boolean(written['page.html']),
        subtitles: Boolean(subtitleInfo),
        danmaku: Boolean(danmakuInfo),
        hotComments: Boolean(hotInfo),
      },
      videoBackup: video.record,
      meta,
      htmlSanitized,
      now: nowIso,
      hashVersion,
      hashSeed: options.hashSeed,
      probeHash: computeCaptureProbeHash({
        bvid,
        p,
        subtitlesLines: subtitleInfo ? subtitleInfo.items : [],
        hotCommentItems: hotInfo ? hotInfo.items : [],
      }),
      ...(hashVersion === SNAPSHOT_HASH_VERSION
        ? {
            contentHashInput: {
              subtitlesDoc: subtitleInfo
                ? { provenance: subtitleInfo.provenance, lines: subtitleInfo.items }
                : null,
              hotCommentsDoc: hotInfo ? { items: hotInfo.items } : null,
              danmakuSha256: danmakuInfo ? sha256Hex(danmakuInfo.buffer) : null,
              videoSha256:
                video.record.status === 'ok' && video.entry ? video.entry.sha256 : null,
              metaDoc: meta,
              hashSeed: options.hashSeed ?? null,
            },
          }
        : {}),
    })
    const manifestCheck = validateManifest(manifest)
    if (!manifestCheck.ok) return fail('MANIFEST_INVALID', 'built manifest failed validation', { errors: manifestCheck.errors })
    writeFileAtomic(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`)
    invalidateSummarizeSnapshotsCache(paths)

    const htmlBytes = written['page.html']?.bytes ?? 0
    const videoBytes = written[videoTarget.relative]?.bytes ?? 0
    const totalBytes = Object.values(written).reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)
    return {
      ok: true,
      manifest,
      dir: files.dir,
      bytes: { html: htmlBytes, video: videoBytes, total: totalBytes },
    }
  } catch (cause) {
    return fail(
      cause instanceof SnapshotError ? cause.code : 'SNAPSHOT_WRITE_FAILED',
      cause instanceof Error ? cause.message : String(cause),
    )
  }
}

// ---------------------------------------------------------------------------
// Reading captures
// ---------------------------------------------------------------------------

/** Resolve the capture directory for a ref. When capturedAt is omitted the
 *  newest stamp directory wins. */
function resolveCaptureDir(paths, ref = {}) {
  const { bvid, capturedAt } = isPlainObject(ref) ? ref : {}
  const p = ref?.p === undefined || ref?.p === null ? 1 : ref?.p
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    return fail('INVALID_BVID', 'bvid must look like BV + 10 chars')
  }
  if (!Number.isSafeInteger(p) || p < 1 || p > 99999) {
    return fail('INVALID_SNAPSHOT_PAGE', 'p must be a positive integer')
  }
  let pageDir
  try {
    pageDir = assertInside(paths.snapshotsDir, path.join(paths.snapshotsDir, bvid, `p${p}`), {
      label: 'snapshotPageDir',
    })
  } catch (cause) {
    return fail('PATH_TRAVERSAL', cause instanceof Error ? cause.message : 'snapshot path escapes the data root')
  }
  if (capturedAt !== undefined && capturedAt !== null) {
    let stamp
    try {
      stamp = snapshotCaptureStamp(capturedAt)
    } catch (cause) {
      return fail(cause instanceof PathError ? cause.code : 'INVALID_CAPTURED_AT', cause instanceof Error ? cause.message : 'invalid capturedAt')
    }
    const dir = path.join(pageDir, stamp)
    if (!fs.existsSync(dir)) {
      return fail('SNAPSHOT_NOT_FOUND', `no snapshot for ${bvid} p${p} at ${capturedAt}`)
    }
    return { ok: true, dir, stamp, bvid, p, pageDir }
  }
  let names = []
  try {
    names = fs.readdirSync(pageDir).filter((name) => isSnapshotStamp(name)).sort()
  } catch {
    names = []
  }
  if (names.length === 0) return fail('SNAPSHOT_NOT_FOUND', `no snapshot for ${bvid} p${p}`)
  const stamp = names[names.length - 1]
  return { ok: true, dir: path.join(pageDir, stamp), stamp, bvid, p, pageDir }
}

/**
 * Read and validate a manifest, checking that every listed file exists.
 *
 * @returns {{ok: true, manifest: object, dir: string, stamp: string}
 *   | {ok: false, code: 'SNAPSHOT_NOT_FOUND'|'SNAPSHOT_INVALID'|'SNAPSHOT_PARTIAL'|string, message: string, missing?: string[], errors?: Array<object>}}
 */
export function readSnapshotManifest(paths, ref = {}) {
  const loc = resolveCaptureDir(paths, ref)
  if (!loc.ok) return loc
  const manifestPath = path.join(loc.dir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    return fail('SNAPSHOT_PARTIAL', 'snapshot manifest.json is missing', {
      dir: loc.dir,
      missing: ['manifest.json'],
    })
  }
  const read = safeJsonRead(manifestPath)
  if (!read.ok) {
    if (read.code === 'NOT_FOUND') {
      return fail('SNAPSHOT_PARTIAL', 'snapshot manifest.json is missing', {
        dir: loc.dir,
        missing: ['manifest.json'],
      })
    }
    return fail('SNAPSHOT_INVALID', `manifest.json could not be parsed: ${read.message}`, {
      dir: loc.dir,
      errors: [{ code: 'MANIFEST_PARSE_ERROR', path: 'manifest.json', message: read.message }],
    })
  }
  const validation = validateManifest(read.data)
  if (!validation.ok) {
    return fail('SNAPSHOT_INVALID', 'manifest.json failed validation', {
      dir: loc.dir,
      errors: validation.errors,
    })
  }
  const manifest = read.data
  if (manifest.bvid !== loc.bvid || manifest.p !== loc.p) {
    return fail('SNAPSHOT_INVALID', 'manifest belongs to a different snapshot', {
      dir: loc.dir,
      errors: [
        {
          code: 'MANIFEST_REF_MISMATCH',
          path: 'manifest',
          message: `expected ${loc.bvid} p${loc.p}, found ${manifest.bvid} p${manifest.p}`,
        },
      ],
    })
  }
  const missing = []
  for (const name of Object.keys(manifest.files)) {
    if (!isAllowedSnapshotFile(name)) continue
    if (!fs.existsSync(path.join(loc.dir, ...name.split('/')))) missing.push(name)
  }
  if (missing.length > 0) {
    return fail('SNAPSHOT_PARTIAL', 'snapshot files listed in the manifest are missing', {
      dir: loc.dir,
      missing,
      manifest,
      stamp: loc.stamp,
    })
  }
  return { ok: true, manifest, dir: loc.dir, stamp: loc.stamp }
}

function normalizeHotItem(row) {
  const base = isPlainObject(row) ? row : { text: String(row ?? '') }
  const replies = Array.isArray(base.replies) ? base.replies : []
  return {
    ...base,
    replies,
    repliesCount: Number.isInteger(base.repliesCount) ? base.repliesCount : replies.length,
  }
}

function normalizeOffsetLimit(offset, limit, fallbackLimit = 50) {
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : fallbackLimit
  return { start, size }
}

/**
 * Read one paginated section of a capture. `hot` returns the top-100 items
 * with their per-comment replies; replies never count toward `total`.
 */
export function readSnapshotSection(paths, ref, section, { offset = 0, limit = 50 } = {}) {
  if (!SNAPSHOT_SECTIONS.includes(section)) {
    return fail('INVALID_SECTION', `section must be one of ${SNAPSHOT_SECTIONS.join(', ')}`)
  }
  const metaRead = readSnapshotManifest(paths, ref)
  if (!metaRead.ok) return metaRead
  const { manifest, dir } = metaRead
  const { start, size } = normalizeOffsetLimit(offset, limit)
  const relativeDir = path.relative(paths.dataRoot, dir).split(path.sep).join('/')
  const base = { bvid: manifest.bvid, p: manifest.p, capturedAt: manifest.capturedAt, relativeDir }

  if (section === 'meta') {
    const file = path.join(dir, 'meta.json')
    if (!manifest.complete.meta || !fs.existsSync(file)) {
      return fail('SNAPSHOT_PARTIAL', 'meta.json is not available', { section })
    }
    const read = safeJsonRead(file)
    if (!read.ok) return fail('SNAPSHOT_INVALID', `meta.json could not be read: ${read.message}`, { section })
    return {
      ok: true,
      section: 'meta',
      ...base,
      meta: read.data,
      manifest,
      counts: manifest.counts,
    }
  }

  if (section === 'hot') {
    const file = path.join(dir, 'hot-comments.json')
    if (!manifest.complete.hotComments || !fs.existsSync(file)) {
      return fail('SNAPSHOT_PARTIAL', 'hot-comments.json is not available', { section })
    }
    const read = safeJsonRead(file)
    if (!read.ok) return fail('SNAPSHOT_INVALID', `hot-comments.json could not be read: ${read.message}`, { section })
    const data = read.data
    if (!isPlainObject(data) || !Array.isArray(data.items)) {
      return fail('SNAPSHOT_INVALID', 'hot-comments.json must hold an items array', { section })
    }
    const all = data.items.slice(0, HOT_COMMENTS_LIMIT).map(normalizeHotItem)
    const items = all.slice(start, start + size)
    return {
      ok: true,
      section: 'hot',
      ...base,
      total: manifest.counts.hotCommentsCaptured,
      repliesCaptured: manifest.counts.repliesCaptured,
      repliesNotCounted: true,
      limit: HOT_COMMENTS_LIMIT,
      pageSize: size,
      offset: start,
      items,
      ...(start + items.length < all.length ? { nextOffset: start + items.length } : {}),
    }
  }

  if (section === 'subtitles') {
    const file = path.join(dir, 'subtitles.json')
    if (!manifest.complete.subtitles || !fs.existsSync(file)) {
      return fail('SNAPSHOT_PARTIAL', 'subtitles.json is not available', { section })
    }
    const read = safeJsonRead(file)
    if (!read.ok) return fail('SNAPSHOT_INVALID', `subtitles.json could not be read: ${read.message}`, { section })
    const lines = Array.isArray(read.data?.lines)
      ? read.data.lines
      : Array.isArray(read.data?.items)
        ? read.data.items
        : null
    if (!lines) return fail('SNAPSHOT_INVALID', 'subtitles.json must hold a lines array', { section })
    const items = lines.slice(start, start + size)
    return {
      ok: true,
      section: 'subtitles',
      ...base,
      total: lines.length,
      offset: start,
      limit: size,
      items,
      provenance: typeof read.data?.provenance === 'string' ? read.data.provenance : null,
      ...(start + items.length < lines.length ? { nextOffset: start + items.length } : {}),
    }
  }

  // danmaku
  const file = path.join(dir, 'danmaku.ndjson.gz')
  if (!manifest.complete.danmaku || !fs.existsSync(file)) {
    return fail('SNAPSHOT_PARTIAL', 'danmaku.ndjson.gz is not available', { section })
  }
  let text
  try {
    text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8')
  } catch (cause) {
    return fail('SNAPSHOT_INVALID', `danmaku.ndjson.gz could not be decompressed: ${cause instanceof Error ? cause.message : String(cause)}`, { section })
  }
  const items = []
  let corruptLines = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      items.push(JSON.parse(trimmed))
    } catch {
      corruptLines += 1
    }
  }
  const pageItems = items.slice(start, start + size)
  return {
    ok: true,
    section: 'danmaku',
    ...base,
    total: items.length,
    offset: start,
    limit: size,
    items: pageItems,
    ...(corruptLines > 0 ? { corruptLines } : {}),
    ...(start + pageItems.length < items.length ? { nextOffset: start + pageItems.length } : {}),
  }
}

function captureDirForManifest(paths, manifest) {
  if (!paths || typeof paths.snapshotsDir !== 'string' || !isPlainObject(manifest)) return null
  if (typeof manifest.dir === 'string' && manifest.dir) return manifest.dir
  if (typeof manifest.bvid !== 'string' || !BVID_RE.test(manifest.bvid)) return null
  try {
    return snapshotCaptureFiles(paths, manifest.bvid, manifest.p ?? 1, manifest.capturedAt).dir
  } catch {
    return null
  }
}

/**
 * Recompute the v2 semantic content hash from a capture's stored files on disk.
 * Returns null (never throws) when key files are missing or unreadable.
 */
export function computeStoredContentHashV2(paths, manifest) {
  try {
    const dir = captureDirForManifest(paths, manifest)
    if (!dir || !isPlainObject(manifest)) return null
    const complete = isPlainObject(manifest.complete) ? manifest.complete : {}
    const readJsonPart = (fileName, required) => {
      const filePath = path.join(dir, fileName)
      if (!fs.existsSync(filePath)) return required ? { error: true } : { doc: null }
      const read = safeJsonRead(filePath)
      if (!read.ok || !isPlainObject(read.data)) return { error: true }
      return { doc: read.data }
    }

    const subPart = readJsonPart('subtitles.json', complete.subtitles === true)
    if (subPart.error || (subPart.doc && !Array.isArray(subPart.doc.lines))) return null
    const hotPart = readJsonPart('hot-comments.json', complete.hotComments === true)
    if (hotPart.error || (hotPart.doc && !Array.isArray(hotPart.doc.items))) return null
    const metaPart = readJsonPart('meta.json', complete.meta === true)
    if (metaPart.error) return null

    let danmakuSha256 = null
    const danmakuPath = path.join(dir, 'danmaku.ndjson.gz')
    if (fs.existsSync(danmakuPath)) {
      try {
        const raw = zlib.gunzipSync(fs.readFileSync(danmakuPath))
        danmakuSha256 = sha256Hex(raw)
      } catch {
        return null
      }
    } else if (complete.danmaku === true) {
      return null
    }

    let videoSha256 = null
    if (isPlainObject(manifest.videoBackup) && manifest.videoBackup.status === 'ok') {
      const videoRel = findSnapshotVideoBackup(dir, manifest)
      if (!videoRel) return null
      const abs = path.join(dir, ...videoRel.split('/'))
      const entry = isPlainObject(manifest.files) ? manifest.files[videoRel] : null
      if (
        entry &&
        Number.isSafeInteger(entry.bytes) &&
        typeof entry.sha256 === 'string' &&
        SHA256_RE.test(entry.sha256) &&
        fs.statSync(abs).size === entry.bytes
      ) {
        videoSha256 = entry.sha256
      } else {
        videoSha256 = sha256(fs.readFileSync(abs))
      }
    }

    return computeNormalizedContentHashV2({
      bvid: manifest.bvid,
      p: manifest.p ?? 1,
      subtitlesDoc: subPart.doc,
      hotCommentsDoc: hotPart.doc,
      danmakuSha256,
      videoSha256,
      metaDoc: metaPart.doc,
    })
  } catch {
    return null
  }
}

/** Manifest contentHash when already v2, else recomputed from disk with fallback. */
export function manifestComparableContentHash(paths, manifest) {
  const fallback =
    isPlainObject(manifest) && typeof manifest.contentHash === 'string' && manifest.contentHash
      ? manifest.contentHash
      : null
  try {
    if (manifest?.hashVersion === SNAPSHOT_HASH_VERSION && fallback) return fallback
    const recomputed = computeStoredContentHashV2(paths, manifest)
    return recomputed || fallback
  } catch {
    return fallback
  }
}

/** Probe hash recorded on the manifest, else recomputed from stored subtitles/hot-comments. */
export function readCaptureProbeHash(paths, manifest) {
  try {
    if (isPlainObject(manifest) && typeof manifest.probeHash === 'string' && SHA256_RE.test(manifest.probeHash)) {
      return manifest.probeHash
    }
    const dir = captureDirForManifest(paths, manifest)
    if (!dir) return null
    const subPath = path.join(dir, 'subtitles.json')
    const hotPath = path.join(dir, 'hot-comments.json')
    if (!fs.existsSync(subPath) || !fs.existsSync(hotPath)) return null
    const sub = safeJsonRead(subPath)
    const hot = safeJsonRead(hotPath)
    if (!sub.ok || !hot.ok || !Array.isArray(sub.data?.lines) || !Array.isArray(hot.data?.items)) {
      return null
    }
    return computeCaptureProbeHash({
      bvid: manifest.bvid,
      p: manifest.p ?? 1,
      subtitlesLines: sub.data.lines,
      hotCommentItems: hot.data.items,
    })
  } catch {
    return null
  }
}

/** Find the newest valid capture for (bvid, p) without throwing. */
export function findLatestCaptureManifest(paths, bvid, p = 1) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    return { ok: false, code: 'INVALID_BVID' }
  }
  if (!Number.isSafeInteger(p) || p < 1 || p > 99999) {
    return { ok: false, code: 'INVALID_SNAPSHOT_PAGE' }
  }
  if (!paths || typeof paths.snapshotsDir !== 'string' || !paths.snapshotsDir) {
    return { ok: false, code: 'SNAPSHOT_PATHS_MISSING' }
  }
  try {
    const pageDir = assertInside(
      paths.snapshotsDir,
      path.join(paths.snapshotsDir, bvid, `p${p}`),
      { label: 'snapshotPageDir' },
    )
    const stamps = fs
      .readdirSync(pageDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && isSnapshotStamp(entry.name))
      .map((entry) => entry.name)
    const valid = []
    for (const stamp of stamps) {
      const dir = path.join(pageDir, stamp)
      const read = safeJsonRead(path.join(dir, 'manifest.json'))
      if (!read.ok || !validateManifest(read.data).ok) continue
      const manifest = read.data
      if (manifest.bvid !== bvid || manifest.p !== p) continue
      const parsedMs = Date.parse(manifest.capturedAt)
      const sortMs = Number.isFinite(parsedMs) ? parsedMs : (stampMsOf(stamp) ?? 0)
      valid.push({ manifest, dir, stamp, sortMs })
    }
    if (valid.length === 0) return { ok: false, code: 'SNAPSHOT_NOT_FOUND' }
    valid.sort((a, b) => b.sortMs - a.sortMs || b.stamp.localeCompare(a.stamp))
    const latest = valid[0]
    const parsedMs = Date.parse(latest.manifest.capturedAt)
    return {
      ok: true,
      manifest: latest.manifest,
      dir: latest.dir,
      stamp: latest.stamp,
      ageMs: Number.isFinite(parsedMs) ? Date.now() - parsedMs : NaN,
    }
  } catch (cause) {
    const causeCode = cause?.code
    return {
      ok: false,
      code:
        causeCode === 'ENOENT'
          ? 'SNAPSHOT_NOT_FOUND'
          : typeof causeCode === 'string'
            ? causeCode
            : 'SNAPSHOT_SCAN_FAILED',
    }
  }
}

// In-memory TTL cache for summarizeSnapshots keyed by resolved snapshotsDir.
const summarizeSnapshotsCache = new Map()

/** Invalidate summarizeSnapshots cache for one root (or all when omitted). */
export function invalidateSummarizeSnapshotsCache(paths = null) {
  if (paths && typeof paths.snapshotsDir === 'string' && paths.snapshotsDir) {
    summarizeSnapshotsCache.delete(path.resolve(paths.snapshotsDir))
    return
  }
  summarizeSnapshotsCache.clear()
}

/**
 * Pure read-only inventory of every capture under snapshots/. Broken or
 * partial captures are listed with status invalid/partial and never throw.
 * Cached briefly in memory (default 10s); pass `{ ttlMs, force }` to override.
 */
export function summarizeSnapshots(paths, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const ttlMs = Number.isFinite(Number(opts.ttlMs)) && Number(opts.ttlMs) >= 0 ? Number(opts.ttlMs) : 10000
  const force = opts.force === true
  const cacheKey = paths && typeof paths.snapshotsDir === 'string' ? path.resolve(paths.snapshotsDir) : ''
  if (!force && ttlMs > 0) {
    const hit = summarizeSnapshotsCache.get(cacheKey)
    if (hit && Date.now() - hit.atMs < ttlMs) return hit.result
  }
  const result = computeSummarizeSnapshots(paths)
  summarizeSnapshotsCache.set(cacheKey, { atMs: Date.now(), result })
  return result
}

function computeSummarizeSnapshots(paths) {
  const items = []
  const totals = { count: 0, htmlBytes: 0, videoBytes: 0, totalBytes: 0 }
  let bvids = []
  try {
    bvids = fs
      .readdirSync(paths.snapshotsDir)
      .filter((name) => BVID_RE.test(name))
      .sort()
  } catch {
    bvids = []
  }
  for (const bvid of bvids) {
    let pages = []
    try {
      pages = fs
        .readdirSync(path.join(paths.snapshotsDir, bvid))
        .map((name) => ({ name, match: PAGE_DIR_RE.exec(name) }))
        .filter((row) => row.match)
        .map((row) => ({ name: row.name, p: Number(row.match[1]) }))
        .sort((a, b) => a.p - b.p)
    } catch {
      continue
    }
    for (const page of pages) {
      let stamps = []
      try {
        stamps = fs
          .readdirSync(path.join(paths.snapshotsDir, bvid, page.name))
          .filter((name) => isSnapshotStamp(name))
          .sort()
      } catch {
        continue
      }
      for (const stamp of stamps) {
        const manifestPath = path.join(paths.snapshotsDir, bvid, page.name, stamp, 'manifest.json')
        const read = readSnapshotManifest(paths, { bvid, p: page.p, capturedAt: stamp })
        if (read.ok) {
          const manifest = read.manifest
          const htmlBytes = manifest.files['page.html']?.bytes ?? 0
          const videoEntry = Object.entries(manifest.files).find(([name]) => isVideoBackupFile(name))
          const videoBytes = Number.isSafeInteger(videoEntry?.[1]?.bytes) ? videoEntry[1].bytes : 0
          const totalBytes = Object.values(manifest.files).reduce(
            (sum, entry) => sum + (entry?.bytes ?? 0),
            0,
          )
          items.push({
            bvid,
            p: page.p,
            capturedAt: manifest.capturedAt,
            stamp,
            status: 'ok',
            complete: manifest.complete,
            videoBackup: manifest.videoBackup,
            bytes: { html: htmlBytes, video: videoBytes, total: totalBytes },
            manifestPath,
            dir: read.dir,
          })
          totals.count += 1
          totals.htmlBytes += htmlBytes
          totals.videoBytes += videoBytes
          totals.totalBytes += totalBytes
        } else {
          items.push({
            bvid,
            p: page.p,
            capturedAt: stamp,
            stamp,
            status: read.code === 'SNAPSHOT_PARTIAL' ? 'partial' : 'invalid',
            code: read.code,
            error: read.message,
            ...(read.missing ? { missing: read.missing } : {}),
            complete: null,
            videoBackup: { status: 'unknown' },
            bytes: { html: 0, video: 0, total: 0 },
            manifestPath,
          })
        }
      }
    }
  }
  return { ok: true, items, totals }
}

/**
 * Resolve one allowed snapshot file (D8 single-copy reference entry point).
 * Success returns `{ok: true, path, ...}`; failure returns
 * `{ok: false, code: 'SNAPSHOT_FILE_NOT_ALLOWED'|'SNAPSHOT_NOT_FOUND'|'SNAPSHOT_FILE_NOT_FOUND'|'PATH_TRAVERSAL', message}`.
 */
export function resolveSnapshotFile(paths, ref = {}) {
  const file = isPlainObject(ref) ? ref.file : undefined
  if (typeof file !== 'string' || !isAllowedSnapshotFile(file)) {
    return fail('SNAPSHOT_FILE_NOT_ALLOWED', 'file is not in the snapshot allowlist', {
      file: typeof file === 'string' ? file : null,
    })
  }
  const loc = resolveCaptureDir(paths, ref)
  if (!loc.ok) return loc
  const target = path.join(loc.dir, ...file.split('/'))
  try {
    assertInside(loc.dir, target, { label: 'snapshotFile' })
    assertInside(paths.snapshotsDir, target, { label: 'snapshotFile' })
  } catch {
    return fail('PATH_TRAVERSAL', 'snapshot file escapes the capture directory')
  }
  if (!fs.existsSync(target)) {
    return fail('SNAPSHOT_FILE_NOT_FOUND', `snapshot file ${file} does not exist`, { file })
  }
  try {
    const real = fs.realpathSync(target)
    if (!isWithin(paths.snapshotsDir, real)) {
      return fail('PATH_TRAVERSAL', 'snapshot file resolves outside snapshotsDir')
    }
  } catch {
    return fail('SNAPSHOT_FILE_NOT_FOUND', `snapshot file ${file} could not be resolved`, { file })
  }
  return {
    ok: true,
    path: target,
    file,
    bvid: loc.bvid,
    p: loc.p,
    stamp: loc.stamp,
    dir: loc.dir,
  }
}

/** Convenience: absolute path of the default `video/backup-480p.mp4` for one capture. */
export function videoBackupPath(paths, bvid, p = 1, capturedAt) {
  return snapshotCaptureFiles(paths, bvid, p, capturedAt).videoBackup
}

/**
 * Find an existing, non-empty, regular video backup for one capture directory.
 * Prefers the manifest's recorded path, then falls back to scanning
 * `video/backup-<height>p.mp4`. Returns the capture-relative path or null.
 */
export function findSnapshotVideoBackup(dir, manifest = null) {
  const candidates = []
  const recorded =
    isPlainObject(manifest?.videoBackup) && manifest.videoBackup.status === 'ok'
      ? manifest.videoBackup.path
      : null
  if (isVideoBackupFile(recorded)) candidates.push(recorded)
  try {
    const names = fs
      .readdirSync(path.join(dir, 'video'))
      .filter((name) => VIDEO_BACKUP_NAME_RE.test(name))
      .sort()
    for (const name of names) {
      const rel = `video/${name}`
      if (!candidates.includes(rel)) candidates.push(rel)
    }
  } catch {
    // No video directory: no local backup.
  }
  for (const rel of candidates) {
    try {
      const abs = path.join(dir, ...rel.split('/'))
      const stat = fs.lstatSync(abs)
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) return rel
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Pruning (G1)
// ---------------------------------------------------------------------------

export const SNAPSHOT_PRUNE_DEFAULT_RETENTION_DAYS = 30
export const SNAPSHOT_PRUNE_MAX_RETENTION_DAYS = 365
const DAY_MS = 24 * 60 * 60 * 1000

function capturedAtFromStamp(stamp) {
  return (
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}` +
    `T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.000Z`
  )
}

function stampMsOf(stamp) {
  const value = Date.parse(capturedAtFromStamp(stamp))
  return Number.isFinite(value) ? value : null
}

function isoOfNow(value) {
  try {
    if (value === undefined || value === null) return new Date()
    const raw = typeof value === 'function' ? value() : value
    const date = raw instanceof Date ? raw : new Date(raw)
    return Number.isNaN(date.getTime()) ? new Date() : date
  } catch {
    return new Date()
  }
}

/**
 * A note counts as "fully checked" only when nothing is pending or in
 * conflict. Unknown/legacy claim shapes are kept conservatively.
 */
function noteFullyChecked(note) {
  if (!isPlainObject(note)) return false
  if (Array.isArray(note.pending) && note.pending.length > 0) return false
  if (Array.isArray(note.divergence) && note.divergence.length > 0) return false
  const claims = Array.isArray(note.claims) ? note.claims : []
  if (claims.length === 0) return false
  for (const claim of claims) {
    if (!isPlainObject(claim)) return false
    if (typeof claim.status === 'string') {
      if (claim.status !== 'verified') return false
    } else if (claim.status !== undefined) {
      return false
    }
    if (claim.unresolved === true) return false
    if (claim.conflict === true) return false
    if (typeof claim.status !== 'string' && claim.unresolved !== false) return false
  }
  return true
}

function snapshotRefsOf(notes) {
  const refs = []
  for (const note of Array.isArray(notes) ? notes : []) {
    if (!isPlainObject(note)) continue
    const snapshot = isPlainObject(note.snapshot) ? note.snapshot : null
    if (!snapshot) continue
    const bvid = typeof snapshot.bvid === 'string' ? snapshot.bvid.trim() : ''
    if (!bvid) continue
    const p =
      snapshot.p === undefined || snapshot.p === null
        ? 1
        : Number.isSafeInteger(snapshot.p) && snapshot.p > 0
          ? snapshot.p
          : null
    if (p === null) continue
    refs.push({
      note,
      verified: noteFullyChecked(note),
      bvid,
      p,
      capturedAt:
        typeof snapshot.capturedAt === 'string' && snapshot.capturedAt.trim()
          ? snapshot.capturedAt.trim()
          : null,
    })
  }
  return refs
}

function captureRefMatches(ref, bvid, p, stamp, manifestCapturedAt) {
  if (ref.bvid !== bvid || ref.p !== p) return false
  if (!ref.capturedAt) return true
  if (ref.capturedAt === stamp) return true
  const refMs = Date.parse(ref.capturedAt)
  if (Number.isFinite(refMs)) {
    if (manifestCapturedAt) {
      const capMs = Date.parse(manifestCapturedAt)
      if (Number.isFinite(capMs) && capMs === refMs) return true
    }
    const stampMs = stampMsOf(stamp)
    if (stampMs !== null && stampMs === refMs) return true
  }
  try {
    if (snapshotCaptureStamp(ref.capturedAt) === stamp) return true
  } catch {
    // unparseable ref timestamps simply do not match this stamp
  }
  return false
}

/**
 * Inspect one capture directory for pruning. `releasableBytes` only counts
 * what will actually be removed: when a video backup survives, the whole
 * `video/` directory and `manifest.json` are kept out of the freed bytes.
 */
function scanCaptureForPrune(dir) {
  const result = {
    hasVideo: false,
    videoOnly: false,
    releasableBytes: 0,
    htmlBytes: 0,
    retainedVideoBytes: 0,
  }
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return result
  }
  let totalBytes = 0
  let videoDirBytes = 0
  let manifestFile = false
  let manifestBytes = 0
  let otherRootEntries = 0

  const scanVideoDir = (current, depth) => {
    if (depth > 8) return
    let list = []
    try {
      list = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of list) {
      const full = path.join(current, entry.name)
      let stat
      try {
        stat = fs.lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        scanVideoDir(full, depth + 1)
        continue
      }
      if (!stat.isFile()) continue
      totalBytes += stat.size
      videoDirBytes += stat.size
      if (depth === 0 && PRUNE_VIDEO_NAME_RE.test(entry.name)) result.hasVideo = true
    }
  }

  const scanOtherTree = (current, depth) => {
    if (depth > 8) return
    let list = []
    try {
      list = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of list) {
      const full = path.join(current, entry.name)
      let stat
      try {
        stat = fs.lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        scanOtherTree(full, depth + 1)
        continue
      }
      if (!stat.isFile()) continue
      totalBytes += stat.size
    }
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch {
      continue
    }
    if (entry.name === 'video' && stat.isDirectory() && !stat.isSymbolicLink()) {
      scanVideoDir(full, 0)
      continue
    }
    if (entry.name === 'manifest.json' && stat.isFile() && !stat.isSymbolicLink()) {
      manifestFile = true
      manifestBytes = stat.size
      totalBytes += stat.size
      continue
    }
    otherRootEntries += 1
    if (stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      scanOtherTree(full, 0)
      continue
    }
    if (!stat.isFile()) continue
    totalBytes += stat.size
    if (entry.name === 'page.html') result.htmlBytes += stat.size
  }

  result.retainedVideoBytes = result.hasVideo ? videoDirBytes : 0
  result.releasableBytes = result.hasVideo
    ? Math.max(0, totalBytes - videoDirBytes - (manifestFile ? manifestBytes : 0))
    : totalBytes
  result.videoOnly = result.hasVideo && otherRootEntries === 0
  return result
}

/** Remove everything in a capture except `video/` and `manifest.json`. */
function pruneCaptureContentsPreservingVideo(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    let stat
    try {
      stat = fs.lstatSync(full)
    } catch {
      continue
    }
    if (entry.name === 'video' && stat.isDirectory() && !stat.isSymbolicLink()) continue
    if (entry.name === 'manifest.json' && stat.isFile() && !stat.isSymbolicLink()) continue
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(full)
    } else if (stat.isDirectory()) {
      fs.rmSync(full, { recursive: true, force: false })
    } else {
      fs.rmSync(full, { force: false })
    }
  }
}

function symlinkFreeCapture(paths, bvid, p, stamp, dir) {
  const segments = [bvid, `p${p}`, stamp]
  let current = paths.snapshotsDir
  for (const segment of segments) {
    current = path.join(current, segment)
    let stat
    try {
      if (!isWithin(paths.snapshotsDir, current)) {
        return { ok: false, code: 'PATH_TRAVERSAL', message: 'capture path escapes snapshotsDir' }
      }
      stat = fs.lstatSync(current)
    } catch (cause) {
      return {
        ok: false,
        code: 'SNAPSHOT_DELETE_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
      }
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, code: 'SNAPSHOT_SYMLINK', message: 'snapshot path contains a symbolic link' }
    }
    if (!stat.isDirectory()) {
      return { ok: false, code: 'SNAPSHOT_NOT_DIRECTORY', message: 'snapshot path is not a directory' }
    }
  }
  if (!isWithin(paths.snapshotsDir, dir)) {
    return { ok: false, code: 'PATH_TRAVERSAL', message: 'capture path escapes snapshotsDir' }
  }
  let realRoot
  let realDir
  try {
    realRoot = fs.realpathSync(paths.snapshotsDir)
    realDir = fs.realpathSync(dir)
  } catch (cause) {
    return {
      ok: false,
      code: 'SNAPSHOT_DELETE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  if (!isWithin(realRoot, realDir) || path.resolve(realRoot) === path.resolve(realDir)) {
    return { ok: false, code: 'PATH_TRAVERSAL', message: 'capture resolves outside snapshotsDir' }
  }
  const expectedRelative = segments.join(path.sep)
  if (path.relative(realRoot, realDir) !== expectedRelative) {
    return { ok: false, code: 'PATH_TRAVERSAL', message: 'capture resolves through a symlink' }
  }
  return { ok: true, realDir }
}

/**
 * List and optionally delete expired snapshot captures (G1).
 *
 * Candidates are orphan captures and captures referenced only by fully
 * checked notes; both must be older than `retentionDays`. Referenced captures
 * whose notes still have pending/conflict work, and captures that are too new,
 * are counted in `kept` instead. When a capture holds a video backup, only the
 * non-video content besides `manifest.json` is removed so the original clip
 * stays playable; such captures that were already pruned down to video +
 * manifest are counted in `kept.videoOnly` instead of being listed again.
 * `candidates[].bytes` / `totals.bytes` are the bytes that can be freed;
 * `retainedVideoBytes` reports the kept video bytes separately. Symbolic links
 * are never followed and every per-capture failure is reported in `errors`
 * instead of thrown.
 *
 * @param {object} paths resolvePaths() result (needs `snapshotsDir`)
 * @param {{now?: any, retentionDays?: number, notes?: object[], dryRun?: boolean}} [options]
 */
export function pruneSnapshots(paths, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const dryRun = opts.dryRun !== false
  const rawRetention = opts.retentionDays
  const retentionDays =
    Number.isInteger(rawRetention) &&
    rawRetention >= 1 &&
    rawRetention <= SNAPSHOT_PRUNE_MAX_RETENTION_DAYS
      ? rawRetention
      : SNAPSHOT_PRUNE_DEFAULT_RETENTION_DAYS
  const nowMs = isoOfNow(opts.now).getTime()
  const retentionMs = retentionDays * DAY_MS
  const refs = snapshotRefsOf(opts.notes)
  const candidates = []
  const deleted = []
  const errors = []
  const kept = { referencedPending: 0, tooNew: 0, videoOnly: 0 }
  const totals = { count: 0, bytes: 0, htmlBytes: 0, videoBytes: 0, retainedVideoBytes: 0 }

  if (!paths || typeof paths.snapshotsDir !== 'string' || !paths.snapshotsDir) {
    return {
      ok: false,
      code: 'SNAPSHOT_PATHS_MISSING',
      message: 'pruneSnapshots needs paths.snapshotsDir',
      dryRun,
      retentionDays,
      candidates,
      kept,
      totals,
      deleted,
      errors,
    }
  }

  let bvidNames = []
  try {
    bvidNames = fs
      .readdirSync(paths.snapshotsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && BVID_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch (cause) {
    if (cause?.code !== 'ENOENT') {
      errors.push({
        code: 'SNAPSHOT_SCAN_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }
    bvidNames = []
  }

  for (const bvid of bvidNames) {
    const bvidDir = path.join(paths.snapshotsDir, bvid)
    let pageNames = []
    try {
      pageNames = fs
        .readdirSync(bvidDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && PAGE_DIR_RE.test(entry.name))
        .map((entry) => ({ name: entry.name, p: Number(PAGE_DIR_RE.exec(entry.name)[1]) }))
        .sort((left, right) => left.p - right.p)
    } catch (cause) {
      errors.push({
        bvid,
        code: 'SNAPSHOT_SCAN_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
      })
      continue
    }
    for (const page of pageNames) {
      const pageDir = path.join(bvidDir, page.name)
      let stampNames = []
      try {
        stampNames = fs
          .readdirSync(pageDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && isSnapshotStamp(entry.name))
          .map((entry) => entry.name)
          .sort()
      } catch (cause) {
        errors.push({
          bvid,
          p: page.p,
          code: 'SNAPSHOT_SCAN_FAILED',
          message: cause instanceof Error ? cause.message : String(cause),
        })
        continue
      }
      for (const stamp of stampNames) {
        const dir = path.join(pageDir, stamp)
        let manifest = null
        const read = safeJsonRead(path.join(dir, 'manifest.json'))
        if (read.ok && isPlainObject(read.data)) manifest = read.data
        const capturedAt =
          typeof manifest?.capturedAt === 'string' && manifest.capturedAt
            ? manifest.capturedAt
            : capturedAtFromStamp(stamp)
        const capturedMs = Date.parse(capturedAt)
        const effectiveMs = Number.isFinite(capturedMs) ? capturedMs : stampMsOf(stamp)
        const expired = effectiveMs !== null && nowMs - effectiveMs > retentionMs
        const matched = refs.filter((ref) =>
          captureRefMatches(ref, bvid, page.p, stamp, manifest?.capturedAt),
        )
        const referenced = matched.length > 0
        const state = scanCaptureForPrune(dir)
        if (state.videoOnly) {
          kept.videoOnly += 1
          continue
        }
        if (referenced && matched.some((ref) => !ref.verified)) {
          kept.referencedPending += 1
          continue
        }
        if (!expired) {
          kept.tooNew += 1
          continue
        }
        const candidate = {
          bvid,
          p: page.p,
          capturedAt,
          stamp,
          dir,
          bytes: { html: state.htmlBytes, video: 0, total: state.releasableBytes },
          retainedVideoBytes: state.retainedVideoBytes,
          reason: referenced ? 'verified' : 'orphan',
        }
        candidates.push(candidate)
        totals.count += 1
        totals.bytes += state.releasableBytes
        totals.htmlBytes += state.htmlBytes
        totals.retainedVideoBytes += state.retainedVideoBytes
      }
    }
  }

  if (!dryRun) {
    for (const candidate of candidates) {
      const check = symlinkFreeCapture(
        paths,
        candidate.bvid,
        candidate.p,
        candidate.stamp,
        candidate.dir,
      )
      if (!check.ok) {
        errors.push({
          bvid: candidate.bvid,
          p: candidate.p,
          stamp: candidate.stamp,
          code: check.code,
          message: check.message,
        })
        continue
      }
      try {
        const fresh = scanCaptureForPrune(check.realDir)
        if (fresh.hasVideo) {
          pruneCaptureContentsPreservingVideo(check.realDir)
        } else {
          fs.rmSync(check.realDir, { recursive: true, force: false })
        }
        deleted.push(candidate)
      } catch (cause) {
        errors.push({
          bvid: candidate.bvid,
          p: candidate.p,
          stamp: candidate.stamp,
          code: typeof cause?.code === 'string' ? cause.code : 'SNAPSHOT_DELETE_FAILED',
          message: cause instanceof Error ? cause.message : String(cause),
        })
      }
    }
  }

  if (!dryRun && deleted.length > 0) invalidateSummarizeSnapshotsCache(paths)
  return { ok: true, dryRun, retentionDays, candidates, kept, totals, deleted, errors }
}

// ---------------------------------------------------------------------------
// Duplicate capture cleanup (B4)
// ---------------------------------------------------------------------------

const DUPLICATE_MIN_AGE_MS = 60 * 1000

function directorySizeBytes(dir) {
  let total = 0
  const walk = (current, depth) => {
    if (depth > 8) return
    let list = []
    try {
      list = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of list) {
      const full = path.join(current, entry.name)
      let stat
      try {
        stat = fs.lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) walk(full, depth + 1)
      else if (stat.isFile()) total += stat.size
    }
  }
  walk(dir, 0)
  return total
}

function completeFlagCount(manifest) {
  const complete = isPlainObject(manifest?.complete) ? manifest.complete : {}
  return Object.values(complete).filter((value) => value === true).length
}

function duplicateCandidatePlan(paths, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const dryRun = opts.dryRun !== false
  const nowMs = isoOfNow(opts.now).getTime()
  const protectedSet = new Set(
    (Array.isArray(opts.protectedDirs) ? opts.protectedDirs : [])
      .filter((dir) => typeof dir === 'string' && dir)
      .map((dir) => path.resolve(dir)),
  )
  const refs = snapshotRefsOf(opts.notes)
  const groups = new Map()
  const skipped = []
  const errors = []
  let bytesReclaimable = 0

  const baseResult = { ok: false, code: 'SNAPSHOT_PATHS_MISSING', dryRun, candidates: [], skipped, bytesReclaimable: 0, errors }
  if (!paths || typeof paths.snapshotsDir !== 'string' || !paths.snapshotsDir) return baseResult

  let bvidNames = []
  try {
    bvidNames = fs
      .readdirSync(paths.snapshotsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && BVID_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch (cause) {
    if (cause?.code !== 'ENOENT') {
      return {
        ok: false,
        code: 'SNAPSHOT_SCAN_FAILED',
        message: messageOfError(cause),
        dryRun,
        candidates: [],
        skipped,
        bytesReclaimable: 0,
        errors: [{ code: 'SNAPSHOT_SCAN_FAILED', message: messageOfError(cause) }],
      }
    }
    return { ok: true, dryRun, candidates: [], skipped, bytesReclaimable: 0, errors }
  }

  for (const bvid of bvidNames) {
    let pages = []
    try {
      pages = fs
        .readdirSync(path.join(paths.snapshotsDir, bvid), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && PAGE_DIR_RE.test(entry.name))
        .map((entry) => ({ name: entry.name, p: Number(PAGE_DIR_RE.exec(entry.name)[1]) }))
        .sort((a, b) => a.p - b.p)
    } catch {
      continue
    }
    for (const page of pages) {
      const pageDir = path.join(paths.snapshotsDir, bvid, page.name)
      let stamps = []
      try {
        stamps = fs
          .readdirSync(pageDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && isSnapshotStamp(entry.name))
          .map((entry) => entry.name)
      } catch {
        continue
      }
      const captures = []
      for (const stamp of stamps) {
        const dir = path.join(pageDir, stamp)
        const read = safeJsonRead(path.join(dir, 'manifest.json'))
        if (!read.ok || !isPlainObject(read.data)) {
          skipped.push({ bvid, p: page.p, stamp, dir, reason: 'manifest_invalid' })
          continue
        }
        const manifest = read.data
        const parsedMs = Date.parse(manifest.capturedAt)
        const effectiveMs = Number.isFinite(parsedMs) ? parsedMs : stampMsOf(stamp)
        captures.push({
          bvid,
          p: page.p,
          stamp,
          dir,
          manifest,
          capturedAt: manifest.capturedAt,
          effectiveMs,
          hash: null,
          bytes: null,
        })
      }
      captures.sort((a, b) => (b.effectiveMs ?? 0) - (a.effectiveMs ?? 0) || b.stamp.localeCompare(a.stamp))
      if (captures.length > 1) groups.set(`${bvid}:${page.p}`, captures)
    }
  }

  const candidates = []
  for (const captures of groups.values()) {
    const latest = captures[0]
    const latestHash = manifestComparableContentHash(paths, latest.manifest)
    const latestCompleteCount = completeFlagCount(latest.manifest)
    for (const item of captures.slice(1)) {
      const skip = (reason, code) => {
        skipped.push({
          bvid: item.bvid,
          p: item.p,
          stamp: item.stamp,
          dir: item.dir,
          reason,
          ...(code ? { code } : {}),
        })
      }
      let insidePage = false
      try {
        assertInside(path.join(paths.snapshotsDir, item.bvid, `p${item.p}`), item.dir, { label: 'snapshotCaptureDir' })
        assertInside(
          path.join(paths.snapshotsDir, item.bvid, `p${item.p}`),
          path.join(paths.snapshotsDir, item.bvid, `p${item.p}`, item.stamp),
          { label: 'snapshotCaptureDir' },
        )
        insidePage = path.resolve(item.dir) === path.resolve(path.join(paths.snapshotsDir, item.bvid, `p${item.p}`, item.stamp))
      } catch {
        insidePage = false
      }
      if (!insidePage || !isSnapshotStamp(item.stamp)) {
        skip('unsafe_path', 'PATH_TRAVERSAL')
        continue
      }
      const resolvedDir = path.resolve(item.dir)
      if (protectedSet.has(resolvedDir)) {
        skip('protected_dir', 'SNAPSHOT_PROTECTED')
        continue
      }
      if (item.effectiveMs === null || nowMs - item.effectiveMs < DUPLICATE_MIN_AGE_MS) {
        skip('too_recent')
        continue
      }
      if (refs.some((ref) => captureRefMatches(ref, item.bvid, item.p, item.stamp, item.manifest.capturedAt))) {
        skip('note_referenced', 'SNAPSHOT_REFERENCED')
        continue
      }
      if (item.bytes === null) item.bytes = directorySizeBytes(item.dir)
      // Defer hash computation until cheaper filters pass.
      const candidateHash = manifestComparableContentHash(paths, item.manifest)
      if (!candidateHash || !latestHash || candidateHash !== latestHash) {
        skip(candidateHash ? 'hash_differs' : 'hash_unavailable')
        continue
      }
      const completeCount = completeFlagCount(item.manifest)
      if (completeCount < latestCompleteCount) {
        skip('incomplete_relative')
        continue
      }
      candidates.push({
        bvid: item.bvid,
        p: item.p,
        stamp: item.stamp,
        capturedAt: item.manifest.capturedAt,
        dir: item.dir,
        bytes: item.bytes,
        completeCount,
        reason: 'duplicate',
      })
      bytesReclaimable += item.bytes
    }
  }

  return { ok: true, dryRun, candidates, skipped, bytesReclaimable, errors }
}

function messageOfError(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Read-only plan of duplicate capture removals (never deletes anything). */
export function planDuplicateCaptureCleanup(paths, options = {}) {
  return duplicateCandidatePlan(paths, options)
}

/** Prune duplicate captures (dry-run by default; never deletes latest/referenced). */
export function pruneDuplicateCaptures(paths, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const dryRun = opts.dryRun !== false
  const rawMax = opts.maxRemovals
  const maxRemovals = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : 20
  const plan = duplicateCandidatePlan(paths, { ...opts, dryRun })
  if (!plan.ok) return plan

  const removed = []
  const errors = []
  let bytesFreed = 0
  if (!dryRun) {
    for (const candidate of plan.candidates.slice(0, maxRemovals)) {
      const check = symlinkFreeCapture(
        paths,
        candidate.bvid,
        candidate.p,
        candidate.stamp,
        candidate.dir,
      )
      if (!check.ok) {
        errors.push({
          bvid: candidate.bvid,
          p: candidate.p,
          stamp: candidate.stamp,
          code: check.code,
          message: check.message,
        })
        continue
      }
      try {
        fs.rmSync(check.realDir, { recursive: true, force: true })
        removed.push(candidate)
        bytesFreed += candidate.bytes
      } catch (cause) {
        errors.push({
          bvid: candidate.bvid,
          p: candidate.p,
          stamp: candidate.stamp,
          code: typeof cause?.code === 'string' ? cause.code : 'SNAPSHOT_DELETE_FAILED',
          message: messageOfError(cause),
        })
      }
    }
    if (removed.length > 0) invalidateSummarizeSnapshotsCache(paths)
  }

  return {
    ok: true,
    dryRun,
    candidates: plan.candidates,
    removed,
    errors,
    skipped: plan.skipped,
    bytesReclaimable: plan.bytesReclaimable,
    bytesFreed,
  }
}
