/**
 * Shared write contract (N-05).
 *
 * Template, user-skill and convention writes all follow the same order:
 *   confirm → id/content validation → baseVersion → .history backup →
 *   atomic write → structured error code.
 *
 * The decision helpers below are pure: they never touch the disk and never
 * assume success. `commitTextWrite` / `commitTextDelete` are the only functions
 * with side effects, and they return `{ok:false, code}` instead of throwing for
 * any expected failure. Path errors keep their `PATH_*` codes so traversal and
 * symlink escapes are never silently converted into a generic failure.
 */

import fs from 'node:fs'
import path from 'node:path'

import { assertCredentialFree, sha256, writeFileAtomic } from './contracts.js'
import { PathError, assertSafeWritePath } from './paths.js'

/** Canonical suffixes shared by TEMPLATE_*, SKILL_* and CONVENTION_* codes. */
export const WRITE_ERROR_SUFFIXES = Object.freeze([
  'CONFIRM_REQUIRED',
  'STALE',
  'INVALID_ID',
  'INVALID_CONTENT',
  'CONTENT_TOO_LARGE',
  'BUILTIN',
  'IN_USE',
  'NOT_FOUND',
  'WRITE_FAILED',
  'HISTORY_FAILED',
  'DELETE_FAILED',
])

/** Prefixes of the three surfaces that reuse this contract. */
export const WRITE_PREFIXES = Object.freeze({
  template: 'TEMPLATE',
  skill: 'SKILL',
  conventions: 'CONVENTION',
})

export const WRITE_HISTORY_KEEP = 10
export const WRITE_MAX_BYTES = 64 * 1024

export function writeErrorCode(prefix, suffix) {
  const head = typeof prefix === 'string' && prefix ? prefix : 'WRITE'
  if (!WRITE_ERROR_SUFFIXES.includes(suffix)) {
    throw new TypeError(`unknown write-contract suffix: ${String(suffix)}`)
  }
  return `${head}_${suffix}`
}

/** Structured, non-throwing failure with one consistent shape. */
export function contractFailure(prefix, suffix, message, extra = {}) {
  return {
    ok: false,
    code: writeErrorCode(prefix, suffix),
    message: typeof message === 'string' && message ? message : '写入未执行',
    ...(extra && typeof extra === 'object' ? extra : {}),
  }
}

export function requireConfirm(confirm, prefix, message = '写入需要用户确认后显式传 confirm:true') {
  return confirm === true ? null : contractFailure(prefix, 'CONFIRM_REQUIRED', message)
}

export function checkVersion(baseVersion, currentVersion, prefix) {
  if (baseVersion === undefined) return null
  if ((baseVersion ?? null) === (currentVersion ?? null)) return null
  return contractFailure(
    prefix,
    'STALE',
    '内容已被改动，请重新读取再写',
    { currentVersion: currentVersion ?? null },
  )
}

export function validateWriteId(id, pattern, prefix) {
  if (typeof id !== 'string' || !(pattern instanceof RegExp ? pattern.test(id) : false)) {
    return contractFailure(prefix, 'INVALID_ID', 'id 必须是不含路径分隔符的小写短 slug')
  }
  return null
}

/**
 * Pure content check: type, UTF-8 byte size, no credential-shaped text.
 * `reason` keeps the underlying cause without leaking the value.
 */
export function validateWriteContent(content, {
  prefix,
  maxBytes = WRITE_MAX_BYTES,
  allowEmpty = false,
  label = 'content',
} = {}) {
  if (typeof content !== 'string') {
    return contractFailure(prefix, 'INVALID_CONTENT', `${label} 必须是字符串`)
  }
  if (!allowEmpty && content.trim().length === 0) {
    return contractFailure(prefix, 'INVALID_CONTENT', `${label} 不能为空`)
  }
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    return contractFailure(prefix, 'CONTENT_TOO_LARGE', `${label} 超过 ${maxBytes} 字节`)
  }
  const credential = assertCredentialFree(content, label)
  if (credential.ok === false) {
    return contractFailure(prefix, 'INVALID_CONTENT', `${label} 含凭据形状的内容，拒绝落盘`, {
      reason: credential.code,
    })
  }
  return null
}

/** Content version: a stable sha256 of exactly the bytes that get stored. */
export function textVersionOf(text) {
  return sha256(typeof text === 'string' ? text : String(text ?? ''))
}

/**
 * Bounded line-level diff handed to the user before a write. It is a review
 * aid, not a patch engine: lines only in the proposal are `+`, lines only in
 * the current text are `-`; the preview is capped so it cannot bloat context.
 */
export function contentDiff(current, proposed, { maxLines = 120 } = {}) {
  const before = typeof current === 'string' ? current.split(/\r?\n/) : []
  const after = typeof proposed === 'string' ? proposed.split(/\r?\n/) : []
  const beforeSet = new Set(before.filter((line) => line.trim()))
  const afterSet = new Set(after.filter((line) => line.trim()))
  const removed = before.filter((line) => line.trim() && !afterSet.has(line))
  const added = after.filter((line) => line.trim() && !beforeSet.has(line))
  const preview = [
    ...removed.slice(0, maxLines / 2).map((line) => `-${line}`),
    ...added.slice(0, maxLines / 2).map((line) => `+${line}`),
  ].slice(0, maxLines)
  return {
    changed: removed.length > 0 || added.length > 0,
    added: added.length,
    removed: removed.length,
    preview,
  }
}

function resolveNowIso(now) {
  if (now === undefined || now === null) return new Date().toISOString()
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function utcHistoryStamp(date) {
  const iso = date.toISOString()
  return (
    iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + '-' +
    iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19)
  )
}

/** First unused `<name>-<stamp>` in the (already validated) history dir. */
function uniqueHistoryFile(paths, historyDir, name, date, extension) {
  const base = utcHistoryStamp(date)
  for (let suffix = 1; suffix <= 99; suffix += 1) {
    const stamp = suffix === 1 ? base : `${base}-${suffix}`
    const file = assertSafeWritePath(paths, path.join(historyDir, `${name}-${stamp}.${extension}`), {
      label: 'historyFile',
    })
    if (!fs.existsSync(file)) return file
  }
  throw new PathError('HISTORY_STAMP_EXHAUSTED', 'no free history stamp')
}

function pruneHistory(paths, historyDir, name, extension) {
  let names = []
  try {
    names = fs
      .readdirSync(historyDir)
      .filter((row) => row.startsWith(`${name}-`) && row.endsWith(`.${extension}`))
      .sort()
  } catch {
    return
  }
  for (const row of names.slice(0, Math.max(0, names.length - WRITE_HISTORY_KEEP))) {
    try {
      const file = assertSafeWritePath(paths, path.join(historyDir, row), { label: 'historyFile' })
      fs.rmSync(file, { force: true })
    } catch {
      // Pruning is best effort; a leftover backup is harmless.
    }
  }
}

function pathFailure(cause, prefix) {
  if (cause instanceof PathError) {
    return { ok: false, code: cause.code, message: cause.message }
  }
  return contractFailure(prefix, 'WRITE_FAILED', cause instanceof Error ? cause.message : String(cause))
}

/**
 * One confirmed text write with an optimistic lock and a history backup.
 * `confirm: true` is mandatory: no caller can bypass the user-confirmation
 * gate by omitting the argument (fail-closed, never fail-open).
 */
export function commitTextWrite(paths, {
  prefix,
  id,
  file,
  content,
  confirm,
  baseVersion,
  historyDir,
  historyName,
  extension = 'md',
  now,
  maxBytes = WRITE_MAX_BYTES,
} = {}) {
  const gate = requireConfirm(confirm, prefix)
  if (gate) return gate
  const invalid = validateWriteContent(content, { prefix, maxBytes })
  if (invalid) return invalid

  let target
  let historyRoot
  try {
    target = assertSafeWritePath(paths, file, { label: 'writeTarget' })
    historyRoot = assertSafeWritePath(paths, historyDir, { label: 'historyDir' })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.mkdirSync(historyRoot, { recursive: true })
  } catch (cause) {
    return pathFailure(cause, prefix)
  }

  let current = null
  if (fs.existsSync(target)) {
    try {
      current = fs.readFileSync(target, 'utf8')
    } catch (cause) {
      return contractFailure(prefix, 'WRITE_FAILED', cause instanceof Error ? cause.message : String(cause))
    }
  }
  const currentVersion = current === null ? null : textVersionOf(current)
  const stale = checkVersion(baseVersion, currentVersion, prefix)
  if (stale) return stale

  let historyFile = null
  try {
    if (current !== null) {
      historyFile = uniqueHistoryFile(paths, historyRoot, historyName ?? id, new Date(resolveNowIso(now)), extension)
      fs.copyFileSync(target, historyFile)
    }
  } catch (cause) {
    const failure = pathFailure(cause, prefix)
    return cause instanceof PathError
      ? failure
      : { ...failure, code: writeErrorCode(prefix, 'HISTORY_FAILED') }
  }

  try {
    writeFileAtomic(target, content)
  } catch (cause) {
    return contractFailure(prefix, 'WRITE_FAILED', cause instanceof Error ? cause.message : String(cause))
  }
  pruneHistory(paths, historyRoot, historyName ?? id, extension)
  return {
    ok: true,
    id,
    version: textVersionOf(content),
    file: target,
    historyFile,
    currentVersion,
  }
}

/** One confirmed delete, backed up into .history before the bytes disappear. */
export function commitTextDelete(paths, {
  prefix,
  id,
  file,
  confirm,
  historyDir,
  historyName,
  extension = 'md',
  builtin = false,
  referenced = 0,
  now,
} = {}) {
  if (builtin) {
    return contractFailure(prefix, 'BUILTIN', `${id} 是内置项，不能删除`)
  }
  const gate = requireConfirm(confirm, prefix, '删除需要用户确认后显式传 confirm:true')
  if (gate) return gate
  if (Number(referenced) > 0) {
    return contractFailure(prefix, 'IN_USE', `${id} 仍被 ${Number(referenced)} 处引用`, {
      referenced: Number(referenced),
    })
  }
  let target
  let historyRoot
  try {
    target = assertSafeWritePath(paths, file, { label: 'deleteTarget' })
    historyRoot = assertSafeWritePath(paths, historyDir, { label: 'historyDir' })
  } catch (cause) {
    return pathFailure(cause, prefix)
  }
  if (!fs.existsSync(target)) {
    return contractFailure(prefix, 'NOT_FOUND', `${id} 不存在`)
  }
  try {
    fs.mkdirSync(historyRoot, { recursive: true })
    const backup = uniqueHistoryFile(paths, historyRoot, historyName ?? id, new Date(resolveNowIso(now)), extension)
    fs.copyFileSync(target, backup)
    fs.rmSync(target, { force: true })
    const directory = path.dirname(target)
    try {
      if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory)
    } catch {
      // Empty-directory cleanup is cosmetic only.
    }
    pruneHistory(paths, historyRoot, historyName ?? id, extension)
    return { ok: true, id, historyFile: backup, file: target }
  } catch (cause) {
    const failure = pathFailure(cause, prefix)
    return { ...failure, code: failure.code.startsWith('PATH_') || failure.code === 'CREDENTIAL_PATH'
      ? failure.code
      : writeErrorCode(prefix, 'DELETE_FAILED') }
  }
}
