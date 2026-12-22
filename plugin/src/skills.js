/**
 * User generated skills (N-02).
 *
 * Skills live at `<dataRoot>/skills/<id>/SKILL.md` with flat frontmatter
 * (name/description/whenToUse) plus a markdown body. `listSkillCandidates()`
 * only reads the frontmatter; `createSkillProvider().get()` is the only place
 * that loads a body. Overwrites and deletes are backed up to `skills/.history`.
 *
 * The legacy bundled skill was retired from the package. The id `bili-notes`
 * remains reserved here for backward compatibility and is never writable or
 * deletable through these functions.
 */

import fs from 'node:fs'
import path from 'node:path'

import { composeRuntimeSkillContent } from './conventions.js'
import {
  SKILL_ID_RE,
  skillFile,
  skillHistoryFile,
} from './paths.js'
import {
  BUNDLED_RANK,
  USER_RANK,
  createTwoLevelProvider,
  locatorOf,
  makeCandidate,
  makeDefinition,
  toKebabCase,
} from './two-level-loader.js'
import {
  WRITE_MAX_BYTES,
  commitTextDelete,
  commitTextWrite,
  contentDiff,
  contractFailure,
  textVersionOf,
  validateWriteContent,
  validateWriteId,
} from './write-contract.js'

export { SKILL_ID_RE }

export const BUILTIN_SKILL_ID = 'bili-notes'
export const SKILL_MAX_BYTES = WRITE_MAX_BYTES
const PREFIX = 'SKILL'
const FRONTMATTER_BYTES = 4096

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Split one SKILL.md into flat frontmatter and body. No YAML dependency: the
 * frontmatter is a plain `key: value` block by contract. A missing frontmatter
 * keeps the whole file as body and is reported through `hasFrontmatter`.
 */
export function parseSkillDocument(text) {
  if (typeof text !== 'string') return null
  const normalized = text.replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(normalized)
  const meta = {}
  let body = normalized
  if (match) {
    body = normalized.slice(match[0].length)
    for (const line of match[1].split(/\r?\n/)) {
      const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim())
      if (!pair) continue
      let value = pair[2].trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      if (value) meta[pair[1]] = value
    }
  }
  const content = body.trim()
  if (!content) return null
  return {
    name: typeof meta.name === 'string' && meta.name ? meta.name : 'bili-notes',
    description:
      typeof meta.description === 'string' && meta.description
        ? meta.description
        : '配置 B站收藏夹轮询、做笔记、找视频、查看账号只读状态。',
    whenToUse:
      typeof meta.whenToUse === 'string' && meta.whenToUse
        ? meta.whenToUse
        : '需要配置或执行 B站收藏夹轮询、批量做笔记、查看收藏夹与账号只读状态时使用。',
    meta,
    hasFrontmatter: Boolean(match),
    content,
  }
}

/** Read only the frontmatter head of a skill file (bounded, no body in memory). */
function readSkillHead(file) {
  const handle = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(FRONTMATTER_BYTES)
    const read = fs.readSync(handle, buffer, 0, buffer.length, 0)
    return buffer.subarray(0, read).toString('utf8')
  } finally {
    fs.closeSync(handle)
  }
}

function validateSkillDocument(document) {
  if (!document || !document.hasFrontmatter) {
    return contractFailure(PREFIX, 'INVALID_CONTENT', 'SKILL.md 需要 --- 包裹的 frontmatter 与正文')
  }
  for (const field of ['name', 'description', 'whenToUse']) {
    if (typeof document.meta?.[field] !== 'string' || !document.meta[field].trim()) {
      return contractFailure(PREFIX, 'INVALID_CONTENT', `SKILL.md frontmatter 缺少 ${field}`)
    }
  }
  if (!SKILL_ID_RE.test(document.name) || document.name.length > 64) {
    return contractFailure(PREFIX, 'INVALID_CONTENT', 'name 必须是不含路径分隔符的小写短 slug')
  }
  if (document.description.length > 400 || document.whenToUse.length > 400) {
    return contractFailure(PREFIX, 'INVALID_CONTENT', 'description / whenToUse 不能超过 400 字')
  }
  return null
}

/** Lightweight candidate rows; a broken or escaping entry is skipped, never fatal. */
export function listSkillCandidates(paths) {
  const dir = paths.skillsDir ?? path.join(paths.dataRoot, 'skills')
  let names = []
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const rows = []
  for (const entry of names) {
    if (!entry.isDirectory() || !SKILL_ID_RE.test(entry.name) || entry.name === '.history') continue
    try {
      const file = skillFile(paths, entry.name)
      if (!fs.existsSync(file)) continue
      if (fs.lstatSync(file).isSymbolicLink()) continue
      const head = readSkillHead(file)
      const document = parseSkillDocument(head)
      if (!document || !document.hasFrontmatter) continue
      const invalid = validateSkillDocument(document)
      if (invalid) continue
      rows.push(makeCandidate({
        name: document.name,
        description: document.description,
        whenToUse: document.whenToUse,
        locator: entry.name,
        source: 'custom',
        rank: USER_RANK,
        file,
      }))
    } catch {
      // PathError (traversal / symlink escape) or an unreadable file: skip it.
    }
  }
  return rows.sort((a, b) => a.locator.localeCompare(b.locator))
}

/** Full read of one user skill (body included). */
export function readSkill(paths, id) {
  const checked = validateWriteId(id, SKILL_ID_RE, PREFIX)
  if (checked) return checked
  let file
  try {
    file = skillFile(paths, id)
  } catch (cause) {
    return { ok: false, code: cause?.code ?? 'SKILL_WRITE_FAILED', message: cause instanceof Error ? cause.message : String(cause) }
  }
  if (!fs.existsSync(file)) {
    return contractFailure(PREFIX, 'NOT_FOUND', `skill ${id} 不存在`)
  }
  try {
    const text = fs.readFileSync(file, 'utf8')
    const document = parseSkillDocument(text)
    const invalid = validateSkillDocument(document)
    if (invalid) return invalid
    return {
      ok: true,
      id,
      document,
      content: text,
      version: textVersionOf(text),
      file,
      builtin: false,
    }
  } catch (cause) {
    return contractFailure(PREFIX, 'WRITE_FAILED', cause instanceof Error ? cause.message : String(cause))
  }
}

function skillDiff(paths, id, proposed) {
  const current = readSkill(paths, id)
  return {
    ...contentDiff(current.ok ? current.content : '', typeof proposed === 'string' ? proposed : ''),
    currentVersion: current.ok ? current.version : null,
    proposedVersion: typeof proposed === 'string' ? textVersionOf(proposed) : null,
  }
}

/** Create or overwrite one user skill under the shared write contract. */
export function writeSkill(paths, { id, content, baseVersion, confirm, now } = {}) {
  const badId = validateWriteId(id, SKILL_ID_RE, PREFIX)
  if (badId) return badId
  if (id === BUILTIN_SKILL_ID) {
    return contractFailure(PREFIX, 'BUILTIN', '内置 bili-notes 技能不可写')
  }
  let file
  try {
    file = skillFile(paths, id)
  } catch (cause) {
    return { ok: false, code: cause?.code ?? 'SKILL_WRITE_FAILED', message: cause instanceof Error ? cause.message : String(cause) }
  }
  if (confirm !== true) {
    return {
      ...contractFailure(PREFIX, 'CONFIRM_REQUIRED', '写入前请把下面的改动读给用户并取得确认，再传 confirm:true'),
      diff: skillDiff(paths, id, content),
      id,
    }
  }
  const checked = validateWriteContent(content, { prefix: PREFIX, maxBytes: SKILL_MAX_BYTES })
  if (checked) return checked
  const invalidDocument = validateSkillDocument(parseSkillDocument(content))
  if (invalidDocument) return invalidDocument
  return commitTextWrite(paths, {
    prefix: PREFIX,
    id,
    file,
    content,
    confirm,
    baseVersion,
    historyDir: paths.skillsHistoryDir ?? path.join(paths.dataRoot, 'skills', '.history'),
    historyName: id,
    extension: 'md',
    now,
    maxBytes: SKILL_MAX_BYTES,
  })
}

/** Delete one user skill; the reserved bili-notes id and in-use skills are refused. */
export function deleteSkill(paths, { id, confirm, referenced = 0, now } = {}) {
  const badId = validateWriteId(id, SKILL_ID_RE, PREFIX)
  if (badId) return badId
  let file
  try {
    file = skillFile(paths, id)
  } catch (cause) {
    return { ok: false, code: cause?.code ?? 'SKILL_WRITE_FAILED', message: cause instanceof Error ? cause.message : String(cause) }
  }
  return commitTextDelete(paths, {
    prefix: PREFIX,
    id,
    file,
    confirm,
    referenced,
    builtin: id === BUILTIN_SKILL_ID,
    historyDir: paths.skillsHistoryDir ?? path.join(paths.dataRoot, 'skills', '.history'),
    historyName: id,
    extension: 'md',
    now,
  })
}

/**
 * SkillProvider for `ctx.skills.registerProvider((control) => provider)`
 * (verified 0.3.0-rc.2 signature, C-2/C-4/C-5/C-6). `list(options)` scans the
 * data root on every call, `get(candidate, options)` reads exactly one body and
 * returns a `SkillDefinition` without rank/locator. The returned object also
 * exposes `attachControl(control)` / `invalidate()` so a write/delete can clear
 * the host's candidate cache through `control.invalidate()`; the host does not
 * discover `<dataRoot>/skills/` on its own (C-11 / probe §5.1.5).
 * The bundled candidate composes the runtime conventions at get() time.
 */
export function createSkillProvider(paths, bundledDocument, {
  conventions,
  name = 'dsh-zhiku',
} = {}) {
  const bundled = isPlainObject(bundledDocument) ? bundledDocument : {}
  function conventionsText() {
    let value = conventions
    if (typeof value === 'function') {
      try {
        value = value(paths)
      } catch {
        value = null
      }
    }
    if (isPlainObject(value)) value = value.content
    return typeof value === 'string' ? value : ''
  }
  const bundledCandidate = makeCandidate({
    name: bundled.name || BUILTIN_SKILL_ID,
    description: bundled.description || 'B站笔记运行时技能',
    whenToUse: bundled.whenToUse || '需要操作 B站笔记时使用',
    locator: BUILTIN_SKILL_ID,
    source: 'bundled',
    rank: BUNDLED_RANK,
  })
  return createTwoLevelProvider({
    name,
    list: () => [bundledCandidate, ...listSkillCandidates(paths)],
    get: (candidate, options) => {
      const locator = locatorOf(candidate)
      if (locator === BUILTIN_SKILL_ID) {
        return makeDefinition(
          bundledCandidate,
          composeRuntimeSkillContent(bundled.content ?? '', conventionsText()),
        )
      }
      if (!SKILL_ID_RE.test(locator) || locator === BUILTIN_SKILL_ID) return null
      const read = readSkill(paths, locator)
      if (!read.ok) return null
      // Definition must share the candidate's kebab-case name; no rank/locator.
      return makeDefinition({ ...candidate, name: toKebabCase(candidate?.name ?? locator) }, read.document.content)
    },
  })
}

/** History path helper exposed for diagnostics/tests. */
export function historyFileFor(paths, id, stamp) {
  return skillHistoryFile(paths, id, stamp)
}
