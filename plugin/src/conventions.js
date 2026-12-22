/**
 * Runtime conventions (N-01).
 *
 * The development-only AGENT.md lives in the code checkout and must never be
 * written by the Agent. Runtime-adjustable conventions live at
 * `<dataRoot>/local/conventions.md`, guarded by the same path checks as every
 * other write. The bundled runtime skill composes this file at `get()` time, so
 * a change takes effect without a bundle reload when the host supports
 * SkillProvider; the register() fallback reports `requiresReload` honestly.
 */

import fs from 'node:fs'

import { conventionsFile } from './paths.js'
import {
  WRITE_MAX_BYTES,
  commitTextWrite,
  contentDiff,
  contractFailure,
  textVersionOf,
  validateWriteContent,
} from './write-contract.js'

export const CONVENTIONS_MAX_BYTES = WRITE_MAX_BYTES
const PREFIX = 'CONVENTION'

/** Read-only snapshot. A missing file is an empty convention, not a failure. */
export function readConventions(paths) {
  let file
  try {
    file = conventionsFile(paths)
  } catch (cause) {
    return {
      ok: false,
      code: cause?.code ?? 'CONVENTION_READ_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  if (!fs.existsSync(file)) {
    return { ok: true, exists: false, content: '', version: null, file }
  }
  try {
    const content = fs.readFileSync(file, 'utf8')
    return { ok: true, exists: true, content, version: textVersionOf(content), file }
  } catch (cause) {
    return {
      ok: false,
      code: 'CONVENTION_READ_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

/** Diff handed to the user before asking for `confirm:true`. */
export function conventionsDiff(paths, proposed) {
  const current = readConventions(paths)
  return {
    ...contentDiff(current.ok ? current.content : '', typeof proposed === 'string' ? proposed : ''),
    currentVersion: current.ok ? current.version : null,
    proposedVersion: typeof proposed === 'string' ? textVersionOf(proposed) : null,
    file: current.file ?? null,
  }
}

/**
 * Append the runtime conventions to the bundled skill body. Pure and bounded:
 * an enormous convention file is truncated here (writes are capped elsewhere).
 */
export function composeRuntimeSkillContent(bundledContent, conventions, { maxBytes = 16 * 1024 } = {}) {
  const base = typeof bundledContent === 'string' ? bundledContent : ''
  const text = typeof conventions === 'string' ? conventions.trim() : ''
  if (!text) return base
  const bounded = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')
  return `${base}\n\n## 运行时约定（数据根 local/conventions.md）\n\n${bounded}\n`
}

/**
 * Write conventions under the shared contract. Without `confirm:true` the
 * call returns `CONVENTION_CONFIRM_REQUIRED` plus the diff, and writes nothing.
 */
export function writeConventions(paths, { content, baseVersion, confirm, now } = {}) {
  const current = readConventions(paths)
  if (!current.ok) return { ...current, code: 'CONVENTION_WRITE_FAILED' }
  // Confirmation is the outermost gate: the model must hand the diff/content
  // to the user before any validation or disk access can claim success.
  if (confirm !== true) {
    return {
      ...contractFailure(PREFIX, 'CONFIRM_REQUIRED', '写入前请把下面的改动读给用户并取得确认，再传 confirm:true'),
      diff: conventionsDiff(paths, content),
      currentVersion: current.version,
      proposedVersion: typeof content === 'string' ? textVersionOf(content) : null,
    }
  }
  const checked = validateWriteContent(content, { prefix: PREFIX, maxBytes: CONVENTIONS_MAX_BYTES })
  if (checked) return checked
  const result = commitTextWrite(paths, {
    prefix: PREFIX,
    id: 'conventions',
    file: current.file,
    content,
    confirm,
    baseVersion,
    historyDir: paths.conventionsHistoryDir,
    historyName: 'conventions',
    extension: 'md',
    now,
    maxBytes: CONVENTIONS_MAX_BYTES,
  })
  return result
}
