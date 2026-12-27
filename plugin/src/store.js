/**
 * dsh-zhiku file store.
 *
 * Owns the on-disk knowledge layout:
 *   kb.json, notes/<id>.json, notes/<id>.md, sources/<anchorId>.json,
 *   collections/<fav_id>.json, media/<bvid>/,
 *   local/merge-queue.json, local/tasks.json, local/gates.json, local/account.json
 *
 * Collections are indexes over the canonical notes: one note/media file per
 * object, never a copy per collection. Deleting a collection or removing an
 * entry never deletes note or media bytes.
 *
 * Writes are atomic (temp file + rename). Parse errors are reported, never
 * swallowed. Reads and listings are deterministic: stable sort keys, injected
 * clock, no reliance on filesystem enumeration order.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  SCHEMA_VERSION,
  assertCredentialFree,
  deriveNoteQuality,
  extractCitationMarkers,
  noteContentHash,
  safeJsonRead,
  safeJsonWrite,
  sealNoteIntegrity,
  toNoteSummary,
  validateNote,
  writeFileAtomic,
} from './contracts.js'
import {
  collectionIdsForNote,
  normalizeCollection,
  toCollectionSummary,
  validateCollection,
} from './collections.js'
import {
  assertNoteId,
  collectionFile,
  ensureLayout,
  noteFile,
  noteMarkdownFile,
  findNoteFiles,
  favouriteNoteDirs,
  mirrorCollectionIndex,
  resolvePaths,
  sourceFile,
} from './paths.js'
import { renderNoteMarkdown } from './note-export.js'
import { readTemplate } from './templates.js'
import {
  NOTE_VERSION_ID_RE,
  NOTE_VERSION_SCHEMA_VERSION,
  VERSIONS_KEEP_DEFAULT,
  makeVersionId,
  versionsSettingsOf,
} from './versions.js'

export { renderNoteMarkdown }

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export class StoreError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    this.details = details
  }
}

function emptyKb() {
  return { schemaVersion: SCHEMA_VERSION, notes: [], updatedAt: null }
}

function compareSummaries(a, b) {
  const left = typeof a?.updatedAt === 'string' ? a.updatedAt : ''
  const right = typeof b?.updatedAt === 'string' ? b.updatedAt : ''
  if (left !== right) return right.localeCompare(left)
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

function compareCollections(a, b) {
  const left = typeof a?.updatedAt === 'string' ? a.updatedAt : ''
  const right = typeof b?.updatedAt === 'string' ? b.updatedAt : ''
  if (left !== right) return right.localeCompare(left)
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

function normalizeSummary(summary) {
  const source = isPlainObject(summary?.source) ? summary.source : {}
  const referenceKinds = Array.isArray(summary?.referenceKinds)
    ? [...new Set(summary.referenceKinds.filter((kind) => typeof kind === 'string'))]
    : []
  return {
    id: typeof summary?.id === 'string' ? summary.id : '',
    title: typeof summary?.title === 'string' ? summary.title : '',
    manualTitle: summary?.manualTitle === true,
    hasPersonalNote: summary?.hasPersonalNote === true,
    template: typeof summary?.template === 'string' ? summary.template : 'generic',
    templateId: typeof summary?.templateId === 'string' && summary.templateId ? summary.templateId : null,
    createdAt: typeof summary?.createdAt === 'string' ? summary.createdAt : null,
    updatedAt: typeof summary?.updatedAt === 'string' ? summary.updatedAt : null,
    demo: summary?.demo === true,
    source: {
      bvid: typeof source.bvid === 'string' ? source.bvid : '',
      title: typeof source.title === 'string' ? source.title : '',
      owner: typeof source.owner === 'string' ? source.owner : '',
      durationSec: typeof source.durationSec === 'number' ? source.durationSec : 0,
    },
    claimCount: Number.isInteger(summary?.claimCount) ? summary.claimCount : 0,
    anchorCount: Number.isInteger(summary?.anchorCount) ? summary.anchorCount : 0,
    referenceCount: Number.isInteger(summary?.referenceCount) ? summary.referenceCount : 0,
    referenceKinds,
    divergenceCount: Number.isInteger(summary?.divergenceCount) ? summary.divergenceCount : 0,
    pendingCount: Number.isInteger(summary?.pendingCount) ? summary.pendingCount : 0,
    pending: Array.isArray(summary?.pending)
      ? summary.pending
          .filter(isPlainObject)
          .map((entry) => ({
            claimId: typeof entry.claimId === 'string' ? entry.claimId : '',
            text: typeof entry.text === 'string' ? entry.text : '',
            reason: typeof entry.reason === 'string' ? entry.reason : '',
          }))
      : [],
    searchText: typeof summary?.searchText === 'string' ? summary.searchText : '',
  }
}

function tokenizeQuery(query) {
  const lower = String(query ?? '').trim().toLowerCase()
  if (!lower) return []
  const tokens = new Set([lower])
  for (const token of lower.split(/[\s,，。;；:：!?！？、"“”'‘’()（）[\]【】<>《》/\\|]+/)) {
    const trimmed = token.trim()
    if (trimmed.length > 0) tokens.add(trimmed)
  }
  return [...tokens]
}

function buildSnippet(text, terms, maxLength = 150) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const lower = text.toLowerCase()
  let index = -1
  for (const term of terms) {
    const at = lower.indexOf(term)
    if (at >= 0 && (index < 0 || at < index)) index = at
  }
  if (index < 0) index = 0
  const start = Math.max(0, index - 40)
  const end = Math.min(text.length, start + maxLength)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

/**
 * Create a store bound to one workspace.
 *
 * @param {{
 *   workspacePath?: string,
 *   dataDirName?: string,
 *   packageDir?: string,
 *   cwd?: string,
 *   now?: () => Date|number|string,
 *   ensure?: boolean,
 * }} [options]
 */
export function createStore(options = {}) {
  const {
    workspacePath,
    dataDirName,
    packageDir,
    cwd,
    now = () => new Date(),
    ensure = true,
    getVersionKeep = () => VERSIONS_KEEP_DEFAULT,
  } = options

  const paths = resolvePaths({ workspacePath, dataDirName }, { packageDir, cwd })
  if (ensure) ensureLayout(paths)

  function isoNow() {
    const value = now()
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  }

  function ensureReady() {
    ensureLayout(paths)
    return paths
  }

  // Parsed kb.json snapshots are reused until the file itself changes. Every
  // caller gets an independent copy, so a returned summary can still be
  // inspected or changed without mutating later reads.
  let kbCache = null
  let noteLifecycleGuard = null

  function kbSignature() {
    try {
      const stat = fs.statSync(paths.kbFile)
      return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
    } catch {
      return null
    }
  }

  function cloneSummary(summary) {
    return {
      ...summary,
      source: { ...summary.source },
      referenceKinds: summary.referenceKinds.slice(),
      pending: summary.pending.map((entry) => ({ ...entry })),
    }
  }

  function cloneKb(kb) {
    return {
      schemaVersion: kb.schemaVersion,
      notes: kb.notes.map(cloneSummary),
      updatedAt: kb.updatedAt,
    }
  }

  // -------------------------------------------------------------------------
  // E7 · note version retention (notes/.versions/<noteId>/<versionId>.json)
  // -------------------------------------------------------------------------

  function versionKeep() {
    try {
      const value = typeof getVersionKeep === 'function' ? Number(getVersionKeep()) : Number(getVersionKeep)
      return Number.isInteger(value) && value >= 0 && value <= 50 ? value : VERSIONS_KEEP_DEFAULT
    } catch {
      return VERSIONS_KEEP_DEFAULT
    }
  }

  function versionsRoot() {
    return path.join(paths.notesDir, '.versions')
  }

  function versionDir(noteId) {
    assertNoteId(noteId)
    return path.join(versionsRoot(), noteId)
  }

  function versionFile(noteId, versionId) {
    assertNoteId(noteId)
    if (typeof versionId !== 'string' || !NOTE_VERSION_ID_RE.test(versionId)) {
      throw new StoreError('INVALID_VERSION_ID', 'versionId 不合法')
    }
    return path.join(versionDir(noteId), `${versionId}.json`)
  }

  function versionEntries(noteId) {
    const dir = versionDir(noteId)
    let names = []
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.json') && NOTE_VERSION_ID_RE.test(name.slice(0, -5)))
    } catch {
      names = []
    }
    // Version ids start with a UTC timestamp, so lexical descending is newest first.
    return names.sort().reverse()
  }

  function versionMeta(versionId, envelope) {
    const note = isPlainObject(envelope?.note) ? envelope.note : {}
    return {
      versionId,
      savedAt: typeof envelope?.savedAt === 'string' ? envelope.savedAt : null,
      reason: typeof envelope?.reason === 'string' ? envelope.reason : '',
      title: typeof note.title === 'string' ? note.title : '',
      templateId: typeof note.templateId === 'string' && note.templateId ? note.templateId : (typeof note.template === 'string' ? note.template : null),
      titleSource: typeof note.titleSource === 'string' ? note.titleSource : null,
      claimCount: Array.isArray(note.claims) ? note.claims.length : 0,
      pendingCount: Array.isArray(note.pending) ? note.pending.length : 0,
      demo: note.demo === true,
    }
  }

  function pruneNoteVersions(noteId, keep = versionKeep()) {
    const dir = versionDir(noteId)
    const entries = versionEntries(noteId)
    let removed = 0
    if (keep <= 0) {
      try { fs.rmSync(dir, { recursive: true, force: true }); removed = entries.length } catch { /* reported on next archive */ }
      return removed
    }
    for (const name of entries.slice(keep)) {
      try { fs.rmSync(path.join(dir, name), { force: true }); removed += 1 } catch { /* leave for later */ }
    }
    return removed
  }

  function pruneAllVersions() {
    const root = versionsRoot()
    let removed = 0
    let dirs = []
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) } catch { dirs = [] }
    for (const noteId of dirs) {
      try { removed += pruneNoteVersions(noteId, versionKeep()) } catch { /* keep going */ }
    }
    const keep = versionKeep()
    if (keep <= 0) {
      try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
    }
    return { ok: true, removed }
  }

  function archiveNoteVersion(previous, reason = 'overwrite', { prune = true } = {}) {
    const keep = versionKeep()
    if (keep <= 0 || !isPlainObject(previous) || typeof previous.id !== 'string') return null
    assertNoteId(previous.id)
    const dir = versionDir(previous.id)
    fs.mkdirSync(dir, { recursive: true })
    // Make ids strictly increasing even when a caller injects a frozen clock:
    // landing in the same millisecond bumps the timestamp by 1 ms.
    const newestExisting = versionEntries(previous.id)[0] || ''
    let stamp = new Date(isoNow())
    if (Number.isNaN(stamp.getTime())) stamp = new Date()
    let versionId = makeVersionId(stamp)
    let file = versionFile(previous.id, versionId)
    for (let attempt = 0; attempt < 100 && (fs.existsSync(file) || versionId <= newestExisting); attempt += 1) {
      stamp = new Date(stamp.getTime() + 1)
      versionId = makeVersionId(stamp)
      file = versionFile(previous.id, versionId)
    }
    const savedAt = stamp.toISOString()
    const envelope = {
      schemaVersion: NOTE_VERSION_SCHEMA_VERSION,
      versionId,
      noteId: previous.id,
      savedAt,
      reason,
      note: previous,
    }
    try {
      safeJsonWrite(file, envelope)
    } catch (cause) {
      throw new StoreError('NOTE_VERSION_ARCHIVE_FAILED', `旧版本归档失败：${cause?.message ?? cause}`)
    }
    if (prune) pruneNoteVersions(previous.id, keep)
    return { versionId, file, savedAt, meta: versionMeta(versionId, envelope) }
  }

  function listNoteVersions(noteId) {
    assertNoteId(noteId)
    const versions = []
    const dir = versionDir(noteId)
    for (const name of versionEntries(noteId)) {
      const versionId = name.slice(0, -'.json'.length)
      const read = safeJsonRead(path.join(dir, name))
      if (!read.ok || !isPlainObject(read.data) || read.data.schemaVersion !== NOTE_VERSION_SCHEMA_VERSION) continue
      if (read.data.versionId !== versionId || read.data.noteId !== noteId) continue
      versions.push(versionMeta(versionId, read.data))
    }
    return versions
  }

  function readNoteVersion(noteId, versionId) {
    const file = versionFile(noteId, versionId)
    const read = safeJsonRead(file)
    if (!read.ok) {
      if (read.code === 'NOT_FOUND') throw new StoreError('NOTE_VERSION_NOT_FOUND', '这个历史版本不存在')
      throw new StoreError('NOTE_VERSION_INVALID', `历史版本无法读取：${read.message}`)
    }
    const envelope = read.data
    if (!isPlainObject(envelope) || envelope.schemaVersion !== NOTE_VERSION_SCHEMA_VERSION || envelope.noteId !== noteId || envelope.versionId !== versionId || !isPlainObject(envelope.note)) {
      throw new StoreError('NOTE_VERSION_INVALID', '历史版本文件格式不正确')
    }
    return envelope
  }

  function getNoteVersion(noteId, versionId) {
    const envelope = readNoteVersion(noteId, versionId)
    return { version: versionMeta(versionId, envelope), note: envelope.note }
  }

  function restoreNoteVersion(noteId, versionId) {
    const envelope = readNoteVersion(noteId, versionId)
    const restored = envelope.note
    if (!isPlainObject(restored) || restored.id !== noteId) {
      throw new StoreError('NOTE_VERSION_INVALID', '历史版本与当前笔记不匹配')
    }
    const validation = validateNote(restored)
    if (!validation.ok) {
      throw new StoreError('NOTE_VERSION_INVALID', '历史版本未通过当前笔记契约校验', { errors: validation.errors })
    }
    const next = { ...restored, updatedAt: isoNow() }
    const saved = saveNote(next)
    return { ok: true, note: saved.note, restoredFrom: versionId }
  }

  // -------------------------------------------------------------------------
  // E3 · full transcript sidecar (read by bili_notes.transcript_lookup)
  // -------------------------------------------------------------------------

  function transcriptFile(noteId) {
    assertNoteId(noteId)
    return path.join(paths.notesDir, `${noteId}.transcript.json`)
  }

  function saveTranscript(noteId, payload = {}) {
    assertNoteId(noteId)
    ensureReady()
    const rows = (Array.isArray(payload.rows) ? payload.rows : [])
      .filter(isPlainObject)
      .map((row) => ({
        start: Number(row.start),
        end: Number(row.end),
        text: typeof row.text === 'string' ? row.text.trim() : '',
      }))
      .filter((row) => row.text && Number.isFinite(row.start) && Number.isFinite(row.end) && row.start >= 0 && row.end >= row.start)
    if (rows.length === 0) throw new StoreError('INVALID_TRANSCRIPT', 'transcript rows 不能为空')
    const data = {
      schemaVersion: 1,
      noteId,
      ...(typeof payload.bvid === 'string' && payload.bvid ? { bvid: payload.bvid } : {}),
      provenance: typeof payload.provenance === 'string' && payload.provenance ? payload.provenance : 'unknown',
      ...(typeof payload.transcriptSource === 'string' && payload.transcriptSource ? { transcriptSource: payload.transcriptSource } : {}),
      ...(typeof payload.language === 'string' && payload.language ? { language: payload.language } : {}),
      ...(typeof payload.sourceUrl === 'string' && payload.sourceUrl ? { sourceUrl: payload.sourceUrl } : {}),
      savedAt: isoNow(),
      rows,
    }
    const file = transcriptFile(noteId)
    safeJsonWrite(file, data)
    return { ok: true, file, rows: rows.length }
  }

  function readTranscript(noteId) {
    assertNoteId(noteId)
    const file = transcriptFile(noteId)
    if (!fs.existsSync(file)) return null
    const read = safeJsonRead(file)
    if (!read.ok) throw new StoreError('TRANSCRIPT_PARSE_ERROR', `字幕侧车无法读取：${read.message}`)
    if (!isPlainObject(read.data) || !Array.isArray(read.data.rows)) throw new StoreError('TRANSCRIPT_INVALID', '字幕侧车格式不正确')
    return read.data
  }

  function templateForNote(note) {
    const id = typeof note?.templateId === 'string' && note.templateId.trim() ? note.templateId.trim() : null
    if (!id) return null
    try {
      const read = readTemplate(paths, id)
      return read && read.ok ? read.template : null
    } catch {
      return null
    }
  }

  function readKb() {
    if (!fs.existsSync(paths.kbFile)) return emptyKb()
    const signatureBefore = kbSignature()
    if (kbCache && signatureBefore && kbCache.signature === signatureBefore) {
      return cloneKb(kbCache.value)
    }
    const result = safeJsonRead(paths.kbFile)
    if (!result.ok) {
      throw new StoreError('KB_PARSE_ERROR', `could not read kb.json: ${result.message}`, {
        code: result.code,
        path: paths.kbFile,
      })
    }
    const kb = result.data
    if (
      !isPlainObject(kb) ||
      kb.schemaVersion !== SCHEMA_VERSION ||
      !Array.isArray(kb.notes)
    ) {
      throw new StoreError('KB_SCHEMA_ERROR', 'kb.json does not match {schemaVersion, notes, updatedAt}', {
        path: paths.kbFile,
      })
    }
    const rawNotes = kb.notes.filter(isPlainObject)
    // Summaries written before these fields were stored are enriched once from
    // the canonical note. Keeping the enriched snapshot in memory avoids one
    // directory search + note parse per summary on every subsequent read/search.
    // New writes keep these fields in kb.json, so they need no note reads.
    const derivedFields = ['divergenceCount', 'referenceCount', 'referenceKinds', 'templateId']
    const notes = rawNotes.map((row) => {
      const summary = normalizeSummary(row)
      if (derivedFields.every((key) => Object.prototype.hasOwnProperty.call(row, key))) return summary
      try {
        if (typeof summary.id === 'string' && summary.id) {
          const found = findNoteFiles(paths, summary.id)
          const noteRead = found ? safeJsonRead(found.json) : null
          if (noteRead && noteRead.ok && isPlainObject(noteRead.data)) {
            const note = noteRead.data
            if (!Object.prototype.hasOwnProperty.call(row, 'divergenceCount')) {
              summary.divergenceCount = Array.isArray(note.divergence) ? note.divergence.length : 0
            }
            if (!Object.prototype.hasOwnProperty.call(row, 'referenceCount')) {
              summary.referenceCount = Array.isArray(note.references) ? note.references.length : 0
            }
            if (!Object.prototype.hasOwnProperty.call(row, 'referenceKinds')) {
              summary.referenceKinds = [...new Set((Array.isArray(note.references) ? note.references : [])
                .map((reference) => reference?.kind)
                .filter((kind) => typeof kind === 'string'))]
            }
            if (!Object.prototype.hasOwnProperty.call(row, 'templateId')) {
              summary.templateId = typeof note.templateId === 'string' && note.templateId ? note.templateId : null
            }
          }
        }
      } catch {
        // A broken note must not make the whole index unreadable; leave the
        // summary without the optional field.
      }
      return summary
    })
    const normalized = {
      schemaVersion: SCHEMA_VERSION,
      notes: notes.sort(compareSummaries),
      updatedAt: typeof kb.updatedAt === 'string' ? kb.updatedAt : null,
    }
    const signatureAfter = kbSignature()
    if (signatureBefore && signatureAfter === signatureBefore) {
      kbCache = { signature: signatureAfter, value: normalized }
    }
    return cloneKb(normalized)
  }

  function writeKb(kb) {
    if (
      !isPlainObject(kb) ||
      kb.schemaVersion !== SCHEMA_VERSION ||
      !Array.isArray(kb.notes)
    ) {
      throw new StoreError('KB_SCHEMA_ERROR', 'refusing to write an invalid kb.json')
    }
    const markers = readKbMarkers()
    const next = {
      schemaVersion: SCHEMA_VERSION,
      ...markers,
      notes: kb.notes.map(normalizeSummary).sort(compareSummaries),
      updatedAt: typeof kb.updatedAt === 'string' ? kb.updatedAt : isoNow(),
    }
    ensureReady()
    safeJsonWrite(paths.kbFile, next)
    kbCache = null
    return next
  }

  /**
   * The v3 layout markers (`layout` / `dataRootName` / `sources`) of kb.json.
   *
   * `readKb()` deliberately returns only `{schemaVersion, notes, updatedAt}` so
   * no caller starts trusting extra keys, but a plain rewrite used to erase the
   * migration markers — the first saved note silently turned a v3 root back
   * into an unmarked one. The file's own markers win when present (the
   * migration wrote them); otherwise they are derived from the resolved paths.
   */
  function readKbMarkers() {
    const markers = {
      layout: typeof paths.layout === 'string' ? paths.layout : 'v2',
      dataRootName: paths.dataDirName,
      sources: Object.keys(isPlainObject(paths.sourcesRegistry) ? paths.sourcesRegistry : {}),
    }
    try {
      if (!fs.existsSync(paths.kbFile)) return markers
      const existing = safeJsonRead(paths.kbFile)
      if (!existing.ok || !isPlainObject(existing.data)) return markers
      if (typeof existing.data.layout === 'string' && existing.data.layout) {
        markers.layout = existing.data.layout
      }
      if (typeof existing.data.dataRootName === 'string' && existing.data.dataRootName) {
        markers.dataRootName = existing.data.dataRootName
      }
      if (Array.isArray(existing.data.sources)) {
        markers.sources = existing.data.sources.filter((row) => typeof row === 'string' && row)
      }
    } catch {
      // An unreadable index is still writable; deriving markers keeps it honest.
    }
    return markers
  }

  function rebuildKb() {
    ensureReady()
    const skipped = []
    const summaries = []
    const noteDirs = [paths.notesDir, ...favouriteNoteDirs(paths)]
    const files = noteDirs.flatMap((dir) => fs
      .readdirSync(dir)
      .filter((file) => file.endsWith('.json'))
      .map((file) => ({ dir, file })))
      .sort((a, b) => (a.file === b.file ? a.dir.localeCompare(b.dir) : a.file.localeCompare(b.file)))
    for (const entry of files) {
      const file = entry.file
      const absolute = path.join(entry.dir, file)
      const result = safeJsonRead(absolute)
      if (!result.ok) {
        throw new StoreError('NOTE_PARSE_ERROR', `could not parse ${file}: ${result.message}`, {
          code: result.code,
          path: absolute,
        })
      }
      const validation = validateNote(result.data)
      if (!validation.ok) {
        skipped.push({ file, code: 'INVALID_NOTE', errors: validation.errors })
        continue
      }
      if (!result.data.id || `${result.data.id}.json` !== file) {
        skipped.push({ file, code: 'NOTE_FILE_MISMATCH', errors: [] })
        continue
      }
      summaries.push(toNoteSummary(result.data))
    }
    const kb = writeKb({
      schemaVersion: SCHEMA_VERSION,
      notes: summaries,
      updatedAt: isoNow(),
    })
    return { ok: true, kb, skipped }
  }

  function getNote(id) {
    assertNoteId(id)
    const found = findNoteFiles(paths, id)
    const file = found ? found.json : noteFile(paths, id)
    const result = safeJsonRead(file)
    if (!result.ok) {
      if (result.code === 'NOT_FOUND') return null
      throw new StoreError('NOTE_PARSE_ERROR', `could not parse note ${id}: ${result.message}`, {
        code: result.code,
        path: file,
      })
    }
    if (noteLifecycleGuard && typeof noteLifecycleGuard.isHidden === 'function') {
      try { if (noteLifecycleGuard.isHidden(id)) return null } catch { /* a guard must never make a readable note disappear */ }
    }
    return result.data
  }

  function setNoteLifecycleGuard(guard) {
    noteLifecycleGuard = isPlainObject(guard) ? guard : null
    return () => { if (noteLifecycleGuard === guard) noteLifecycleGuard = null }
  }

  function readNote(id) {
    const note = getNote(id)
    if (!note) {
      throw new StoreError('NOTE_NOT_FOUND', `note ${id} does not exist`, { id })
    }
    return note
  }

  /** Where a note currently lives on disk (validated id + symlink escape check). */
  function noteLocation(id) {
    assertNoteId(id)
    return findNoteFiles(paths, id)
  }

  function saveNote(note, { markdown = true, index = true, version = true, preserveManual = false } = {}) {
    ensureReady()
    if (noteLifecycleGuard && typeof noteLifecycleGuard.beforeSave === 'function') {
      const verdict = noteLifecycleGuard.beforeSave(note)
      if (verdict && verdict.code) throw new StoreError(verdict.code, verdict.message || 'note is in the recycle bin', { id: note?.id })
    }
    // Generation may refresh a note that has human-entered details. Those two
    // fields are not model output, so an ordinary generated save carries them
    // forward instead of silently overwriting human work. Explicit version
    // restore and ordinary low-level saves deliberately do not set this option.
    let incoming = note
    if (
      preserveManual === true &&
      isPlainObject(note) &&
      typeof note.id === 'string' &&
      /^note_[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/.test(note.id)
    ) {
      const prior = findNoteFiles(paths, note.id)
      const priorRead = prior ? safeJsonRead(prior.json) : null
      if (priorRead && priorRead.ok && isPlainObject(priorRead.data) && priorRead.data.id === note.id) {
        const old = priorRead.data
        const oldManual = isPlainObject(old.manualEdit) ? old.manualEdit : null
        if (oldManual || old.titleSource === 'manual' || typeof old.personalNote === 'string') {
          incoming = structuredClone(note)
          const manual = {}
          if (old.titleSource === 'manual' && oldManual && typeof oldManual.titleEditedAt === 'string' && typeof old.title === 'string') {
            incoming.title = old.title
            incoming.titleSource = 'manual'
            manual.titleEditedAt = oldManual.titleEditedAt
            if (typeof oldManual.originalTitle === 'string') manual.originalTitle = oldManual.originalTitle
          }
          if (oldManual && typeof oldManual.supplementEditedAt === 'string') {
            manual.supplementEditedAt = oldManual.supplementEditedAt
          }
          if (typeof old.personalNote === 'string' && old.personalNote.trim()) incoming.personalNote = old.personalNote
          else delete incoming.personalNote
          if (Object.keys(manual).length > 0) incoming.manualEdit = manual
          else delete incoming.manualEdit
        }
      }
    }
    // Recompute evidence hashes and derived quality before validation: an
    // externally supplied hash/quality block must never be trusted on write.
    // sealNoteIntegrity clones; keep the old clone fallback for exotic inputs.
    const sealed = sealNoteIntegrity(incoming)
    const candidate = sealed === incoming ? structuredClone(incoming) : sealed
    const validation = validateNote(candidate)
    if (!validation.ok) {
      throw new StoreError('INVALID_NOTE', 'note failed contract validation', {
        errors: validation.errors,
      })
    }
    const next = candidate
    // A note generated without an explicit membership follows its video's
    // favourite folders. Only a missing field is derived: an explicit
    // collectionIds (including []) is authoritative and is what reconciliation
    // writes when a video moves between or leaves folders.
    if (next.collectionIds === undefined) {
      try {
        const active = listCollections()
          .filter((row) => !(isPlainObject(row.local) && typeof row.local.archivedAt === 'string'))
          .map((row) => getCollection(row.id))
          .filter((collection) => isPlainObject(collection))
        const ids = collectionIdsForNote(active, next)
        if (ids.length > 0) next.collectionIds = ids
      } catch {
        // Membership derivation is best-effort; it must never block a note save.
      }
    }
    const derived = deriveNoteQuality(next, { schemaValid: true })
    next.quality = {
      ...(isPlainObject(next.quality) ? next.quality : {}),
      ...derived,
      schemaValid: true,
    }
    // A note follows its video's favourite: one collection means one folder.
    // A note with no resolvable collection stays in the shared notes/ directory.
    const collection = collectionForNote(next)
    const jsonPath = noteFile(paths, next.id, collection)
    const markdownPath = noteMarkdownFile(paths, next.id, collection)
    const previous = findNoteFiles(paths, next.id)
    const moving = Boolean(previous) && path.resolve(previous.json) !== path.resolve(jsonPath)
    // E7: keep the old note before overwriting. Archiving happens before any
    // target byte is touched, so an archive failure cannot leave a half-saved
    // new note; only parsed notes are archived (a corrupt old file never
    // blocks a recovery write).
    let archived = null
    const keepForSave = versionKeep()
    if (version && previous && keepForSave <= 0) {
      try { pruneNoteVersions(next.id, 0) } catch { /* retention is best-effort */ }
    } else if (version && previous) {
      const prevRead = safeJsonRead(previous.json)
      if (
        prevRead.ok &&
        isPlainObject(prevRead.data) &&
        prevRead.data.id === next.id &&
        noteContentHash(prevRead.data) !== noteContentHash(next)
      ) {
        archived = archiveNoteVersion(prevRead.data, 'overwrite')
      }
    }
    if (version && previous && keepForSave > 0) pruneNoteVersions(next.id, keepForSave)
    // A move across directories is not one rename. Write the complete new
    // copy first, keep the old copy readable until kb.json accepts the new
    // summary, and only then remove the old copy. If any write fails, remove
    // the copies this call created so the old one stays the only readable
    // copy and the index never points at a missing file.
    const targetExisted = fs.existsSync(jsonPath)
    const targetMarkdownExisted = fs.existsSync(markdownPath)
    const rollbackTarget = () => {
      if (!targetExisted) {
        try {
          fs.rmSync(jsonPath, { force: true })
        } catch {
          // The old copy is still readable; a leftover temp copy is recoverable.
        }
      }
      if (markdown && !targetMarkdownExisted) {
        try {
          fs.rmSync(markdownPath, { force: true })
        } catch {
          // Same as above: never mask the original write error.
        }
      }
    }
    try {
      safeJsonWrite(jsonPath, next)
      if (markdown) writeFileAtomic(markdownPath, renderNoteMarkdown(next, { template: templateForNote(next) }))
      if (index) {
        const kb = readKb()
        const summary = toNoteSummary(next)
        const notes = kb.notes
          .filter((entry) => entry.id !== next.id)
          .concat(summary)
          .sort(compareSummaries)
        writeKb({ schemaVersion: SCHEMA_VERSION, notes, updatedAt: isoNow() })
      }
    } catch (cause) {
      rollbackTarget()
      throw cause
    }
    // The new copy and kb.json are already committed. A failed delete leaves
    // a duplicate behind, which is reported instead of rolled back: deleting
    // the new copy here would turn a cleanup problem into data loss.
    const pendingCleanup = []
    if (moving && previous) {
      for (const oldPath of [previous.json, previous.markdown]) {
        if (!oldPath) continue
        if (path.resolve(oldPath) === path.resolve(jsonPath)) continue
        if (path.resolve(oldPath) === path.resolve(markdownPath)) continue
        try {
          fs.rmSync(oldPath, { force: true })
        } catch (cause) {
          pendingCleanup.push({
            path: oldPath,
            code: cause?.code ?? 'CLEANUP_FAILED',
            message: cause instanceof Error ? cause.message : String(cause),
          })
        }
      }
    }
    syncCollectionNoteIds(next)
    return {
      ok: true,
      note: next,
      jsonPath,
      markdownPath: markdown ? markdownPath : null,
      pendingCleanup,
      ...(archived ? { archivedVersion: archived.versionId } : {}),
    }
  }

  function deleteNote(id, { index = true } = {}) {
    assertNoteId(id)
    const found = findNoteFiles(paths, id)
    const jsonPath = found ? found.json : noteFile(paths, id)
    if (!fs.existsSync(jsonPath)) {
      return { ok: false, code: 'NOTE_NOT_FOUND', id }
    }
    const note = getNote(id)
    const markdownPath = found ? found.markdown : noteMarkdownFile(paths, id)
    fs.rmSync(jsonPath, { force: true })
    fs.rmSync(markdownPath, { force: true })
    // E7/E3 companions follow the note.
    try { fs.rmSync(versionDir(id), { recursive: true, force: true }) } catch { /* best effort */ }
    try { fs.rmSync(transcriptFile(id), { force: true }) } catch { /* best effort */ }
    if (index) {
      const kb = readKb()
      writeKb({
        schemaVersion: SCHEMA_VERSION,
        notes: kb.notes.filter((entry) => entry.id !== id),
        updatedAt: isoNow(),
      })
    }
    const anchorIds = Array.isArray(note?.anchors)
      ? note.anchors.map((anchor) => anchor?.id).filter((value) => typeof value === 'string')
      : []
    return { ok: true, id, anchorIds }
  }

  function listNotes(filter = {}) {
    const kb = readKb()
    let notes = kb.notes.slice()
    if (noteLifecycleGuard && typeof noteLifecycleGuard.isHidden === 'function') {
      try { notes = notes.filter((entry) => !noteLifecycleGuard.isHidden(entry.id)) } catch { /* see getNote */ }
    }
    if (typeof filter.template === 'string') {
      notes = notes.filter((entry) => entry.template === filter.template)
    }
    if (typeof filter.bvid === 'string' && filter.bvid.trim()) {
      const target = filter.bvid.trim().toUpperCase()
      notes = notes.filter(
        (entry) =>
          (typeof entry.source?.bvid === 'string' && entry.source.bvid.trim().toUpperCase() === target) ||
          (typeof entry.bvid === 'string' && entry.bvid.trim().toUpperCase() === target),
      )
    }
    if (Array.isArray(filter.bvids)) {
      const wanted = new Set(
        filter.bvids
          .filter((value) => typeof value === 'string' && value.trim())
          .map((value) => value.trim().toUpperCase()),
      )
      notes = notes.filter((entry) => {
        const sourceBvid = typeof entry.source?.bvid === 'string' ? entry.source.bvid.trim().toUpperCase() : ''
        const topBvid = typeof entry.bvid === 'string' ? entry.bvid.trim().toUpperCase() : ''
        return (sourceBvid && wanted.has(sourceBvid)) || (topBvid && wanted.has(topBvid))
      })
    }
    if (typeof filter.templateId === 'string' && filter.templateId.trim()) {
      const templateId = filter.templateId.trim()
      notes = notes.filter((entry) => entry.templateId === templateId)
    }
    if (typeof filter.demo === 'boolean') {
      notes = notes.filter((entry) => entry.demo === filter.demo)
    }
    if (filter.pending === true) {
      notes = notes.filter((entry) => entry.pendingCount > 0)
    } else if (filter.pending === false) {
      notes = notes.filter((entry) => entry.pendingCount === 0)
    }
    if (typeof filter.query === 'string' && filter.query.trim()) {
      const needle = filter.query.trim().toLowerCase()
      notes = notes.filter(
        (entry) =>
          entry.title.toLowerCase().includes(needle) ||
          entry.pending.some((row) => row.text.toLowerCase().includes(needle)),
      )
    }
    if (filter.collectionId !== undefined && filter.collectionId !== null) {
      if (typeof filter.collectionId !== 'string' || filter.collectionId.length === 0) {
        throw new StoreError('INVALID_COLLECTION_ID', 'collectionId must be a collection id string')
      }
      const collection = readCollection(filter.collectionId)
      const bvids = new Set()
      const noteIds = new Set()
      for (const entry of collection.entries) {
        if (typeof entry.bvid === 'string' && entry.bvid) bvids.add(entry.bvid)
        if (Array.isArray(entry.noteIds)) {
          for (const noteId of entry.noteIds) noteIds.add(noteId)
        }
      }
      notes = notes.filter(
        (entry) => bvids.has(entry.source?.bvid ?? '') || noteIds.has(entry.id),
      )
    }
    notes.sort(compareSummaries)
    if (Number.isInteger(filter.limit) && filter.limit > 0) {
      notes = notes.slice(0, filter.limit)
    }
    return notes.map(({ searchText: _searchText, ...summary }) => summary)
  }

  /**
   * E2 backfill: stored `.md` companions written before 0.9.13 lack the
   * templateData block (steps/ingredients/params). Re-render only when the
   * content differs; JSON stays the single source of truth and a broken note
   * never blocks the rest of the backfill. Callers should guard against
   * creating a new data root (index.js checks the notes directory exists).
   */
  function refreshStoredMarkdown() {
    ensureReady()
    const result = { ok: true, updated: 0, unchanged: 0, failed: 0, errors: [] }
    let kb
    try {
      kb = readKb()
    } catch (cause) {
      return { ...result, ok: false, errors: [{ id: '', code: cause?.code ?? 'KB_READ_FAILED', message: String(cause?.message ?? cause) }] }
    }
    const seen = new Set()
    for (const summary of Array.isArray(kb?.notes) ? kb.notes : []) {
      const id = summary && typeof summary.id === 'string' ? summary.id : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      try {
        const found = findNoteFiles(paths, id)
        if (!found || !found.markdown) continue
        const note = getNote(id)
        if (!note) continue
        const content = renderNoteMarkdown(note, { template: templateForNote(note) })
        let existing = null
        try { existing = fs.readFileSync(found.markdown, 'utf8') } catch { existing = null }
        if (existing === content) {
          result.unchanged += 1
          continue
        }
        writeFileAtomic(found.markdown, content)
        result.updated += 1
      } catch (cause) {
        result.failed += 1
        result.errors.push({ id, code: cause?.code ?? 'MARKDOWN_REFRESH_FAILED', message: String(cause?.message ?? cause) })
      }
    }
    if (result.failed > 0) result.ok = false
    return result
  }

  function parseCollectionFile(file) {
    const result = safeJsonRead(file)
    if (!result.ok) {
      throw new StoreError(
        'COLLECTION_PARSE_ERROR',
        `could not parse ${path.basename(file)}: ${result.message}`,
        { code: result.code, path: file },
      )
    }
    const validation = validateCollection(result.data)
    if (!validation.ok) {
      throw new StoreError(
        'COLLECTION_SCHEMA_ERROR',
        `${path.basename(file)} does not match the collection contract`,
        { path: file, errors: validation.errors },
      )
    }
    if (`${result.data.id}.json` !== path.basename(file)) {
      throw new StoreError(
        'COLLECTION_FILE_MISMATCH',
        `${path.basename(file)} does not match collection id ${result.data.id}`,
        { path: file, id: result.data.id },
      )
    }
    return result.data
  }

  function getCollection(id) {
    const file = collectionFile(paths, id)
    if (!fs.existsSync(file)) return null
    return parseCollectionFile(file)
  }

  function readCollection(id) {
    const collection = getCollection(id)
    if (!collection) {
      throw new StoreError('COLLECTION_NOT_FOUND', `collection ${id} does not exist`, { id })
    }
    return collection
  }

  /**
   * List collection summaries, newest `updatedAt` first, ties by id. Entries are
   * omitted here; use readCollection for the full index. Corrupted files throw
   * instead of being skipped, so a partial list is never returned.
   */
  function listCollections() {
    ensureReady()
    const files = fs
      .readdirSync(paths.collectionsDir)
      .filter((file) => file.endsWith('.json'))
      .sort((a, b) => a.localeCompare(b))
    const collections = files.map((file) =>
      parseCollectionFile(path.join(paths.collectionsDir, file)),
    )
    collections.sort(compareCollections)
    return collections.map((collection) => toCollectionSummary(collection))
  }

  /** The one favourite that owns a note, if the note names one that exists. */
  function collectionForNote(note) {
    const ids = Array.isArray(note?.collectionIds) ? note.collectionIds : []
    if (!ids.length) return null
    try {
      const rows = listCollections()
      for (const id of ids) {
        const row = rows.find((item) => item.id === id)
        if (row) return { id: row.id, title: row.title, local: row.local }
      }
    } catch {
      return null
    }
    return null
  }

  /**
   * Keep entries[].noteIds in sync when a note is saved with a derived or
   * explicit collectionIds, so toCollectionSummary().counts.notes and the
   * favourite sidebar count reflect real placements immediately instead of
   * waiting for the next collection reconcile. Synchronous throughout.
   */
  function syncCollectionNoteIds(note) {
    const noteId = note && typeof note.id === 'string' ? note.id : ''
    if (!noteId) return
    const bvid = isPlainObject(note.source) && typeof note.source.bvid === 'string' ? note.source.bvid : ''
    const memberIds = new Set(
      Array.isArray(note.collectionIds) ? note.collectionIds.filter((id) => typeof id === 'string' && id) : [],
    )
    let files = []
    try {
      files = fs.readdirSync(paths.collectionsDir).filter((name) => name.endsWith('.json')).sort()
    } catch {
      return
    }
    for (const name of files) {
      let parsed = null
      try {
        parsed = parseCollectionFile(path.join(paths.collectionsDir, name))
      } catch {
        continue
      }
      if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) continue
      const belongs = memberIds.has(parsed.id)
      let changed = false
      const entries = parsed.entries.map((entry) => {
        if (!isPlainObject(entry)) return entry
        const prior = Array.isArray(entry.noteIds) ? entry.noteIds.filter((id) => typeof id === 'string' && id) : []
        const linked = prior.includes(noteId)
        const shouldLink = belongs && bvid !== '' && entry.bvid === bvid
        if ((shouldLink && linked) || (!shouldLink && !linked)) return entry
        changed = true
        const nextIds = shouldLink ? prior.concat(noteId) : prior.filter((id) => id !== noteId)
        const nextEntry = { ...entry }
        if (nextIds.length > 0) nextEntry.noteIds = nextIds
        else delete nextEntry.noteIds
        return nextEntry
      })
      if (!changed) continue
      try {
        const saved = saveCollection({ ...parsed, entries }).collection
        mirrorCollectionIndex(paths, saved)
      } catch {
        // Index link update is best-effort after the note and kb.json commit;
        // the next reconcile_collections will repair any missed link.
      }
    }
  }

  function saveCollection(collection) {
    ensureReady()
    if (!isPlainObject(collection)) {
      throw new StoreError('INVALID_COLLECTION', 'collection must be an object')
    }
    const credentials = assertCredentialFree(collection, 'collection')
    if (!credentials.ok) {
      throw new StoreError(
        'CREDENTIAL_IN_COLLECTION',
        'collection must not contain credentials',
        { path: credentials.path },
      )
    }
    const candidate = normalizeCollection(collection)
    const stamp = isoNow()
    if (typeof candidate.updatedAt !== 'string') candidate.updatedAt = stamp
    if (typeof candidate.fetchedAt !== 'string') candidate.fetchedAt = candidate.updatedAt
    const validation = validateCollection(candidate)
    if (!validation.ok) {
      throw new StoreError('INVALID_COLLECTION', 'collection failed contract validation', {
        errors: validation.errors,
      })
    }
    const file = collectionFile(paths, candidate.id)
    try {
      safeJsonWrite(file, candidate)
    } catch (cause) {
      if (cause instanceof StoreError) throw cause
      throw new StoreError(
        'COLLECTION_WRITE_ERROR',
        `could not write collection ${candidate.id}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
        { path: file },
      )
    }
    return { ok: true, collection: candidate, path: file }
  }

  /**
   * Delete one collection index only. Notes and media are canonical and are
   * never removed here, even when the collection still lists them.
   */
  /**
 * Reflect successful `fav-remove` steps into the local collection mirrors.
 * This is a local index update after the account already confirmed each
 * removal; it never sends a network request and never invents a removal.
 */
  function applyFavoriteRemovals(steps) {
    const byFolder = new Map()
    for (const step of Array.isArray(steps) ? steps : []) {
      if (!isPlainObject(step) || step.action !== 'fav-remove') continue
      // Only an explicitly successful removal may change the local mirror.
      // `requestSent` or a business code alone never proves the removal landed.
      if (step.ok !== true) continue
      const folderId = Number(step.folderId)
      const bvid = typeof step.bvid === 'string' ? step.bvid : ''
      if (!Number.isSafeInteger(folderId) || !bvid) continue
      if (!byFolder.has(folderId)) byFolder.set(folderId, new Set())
      byFolder.get(folderId).add(bvid)
    }
    const updated = []
    for (const [folderId, bvids] of byFolder) {
      const collection = getCollection('fav_' + folderId)
      if (!collection) continue
      const before = Array.isArray(collection.entries) ? collection.entries.length : 0
      const entries = collection.entries.filter((entry) => !bvids.has(entry?.bvid))
      if (entries.length === before) continue
      saveCollection(Object.assign({}, collection, {
        entries,
        updatedAt: isoNow(),
      }))
      updated.push({ id: collection.id, removed: before - entries.length, entries: entries.length })
    }
    return { updated }
  }

  function deleteCollection(id) {
    const file = collectionFile(paths, id)
    if (!fs.existsSync(file)) {
      return { ok: false, code: 'COLLECTION_NOT_FOUND', id }
    }
    fs.rmSync(file, { force: true })
    return { ok: true, id }
  }

  function kbSearch(query, { limit = 10 } = {}) {
    const terms = tokenizeQuery(query)
    if (terms.length === 0) return { ok: true, query: '', hits: [] }
    const full = terms[0]
    const hits = []
    let kb = readKb()
    if (kb.notes.some((summary) => !summary.searchText)) {
      // One-time migration for indexes written before searchText existed. The
      // rebuild reads every note once; every later search is an index read.
      try {
        const rebuilt = rebuildKb()
        if (rebuilt && rebuilt.ok && rebuilt.kb) kb = rebuilt.kb
      } catch (cause) {
        /* keep serving from the old index; fallback below reads notes */
      }
    }
    for (const summary of kb.notes) {
      // New indexes carry searchText, so a search stays a pure index read.
      // Old indexes (or notes saved before this field existed) fall back to a
      // one-note read and still work.
      let note = null
      let haystack = summary.searchText
      let body = ''
      if (!haystack) {
        note = getNote(summary.id)
        if (!note) continue
        const claims = Array.isArray(note.claims) ? note.claims : []
        const pending = Array.isArray(note.pending) ? note.pending : []
        body = typeof note.body === 'string' ? note.body : ''
        haystack = [
          summary.title,
          body,
          ...claims.map((claim) => (isPlainObject(claim) ? String(claim.text ?? '') : '')),
          ...pending.map((entry) => (isPlainObject(entry) ? String(entry.text ?? '') : '')),
          isPlainObject(note.source) ? `${note.source.title ?? ''} ${note.source.owner ?? ''}` : '',
        ].filter(Boolean).join(' ').toLowerCase()
      }
      const title = summary.title.toLowerCase()
      const sourceText = `${summary.source?.title ?? ''} ${summary.source?.owner ?? ''}`.toLowerCase()
      let score = 0
      if (title.includes(full)) score += 12
      for (const term of terms) {
        if (title.includes(term)) score += 4
        if (haystack.includes(term)) score += 2
        if (sourceText.includes(term)) score += 1
      }
      if (score === 0) continue
      const snippet = buildSnippet(haystack || body, terms)
      if (noteLifecycleGuard && typeof noteLifecycleGuard.isHidden === 'function') {
        try { if (noteLifecycleGuard.isHidden(summary.id)) continue } catch { /* see getNote */ }
      }
      const { searchText: _searchText, ...publicSummary } = summary
      hits.push({ ...publicSummary, score, snippet })
    }
    hits.sort(
      (a, b) =>
        b.score - a.score ||
        String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')) ||
        a.id.localeCompare(b.id),
    )
    const max = Number.isInteger(limit) && limit > 0 ? limit : 10
    return { ok: true, query: String(query).trim(), hits: hits.slice(0, max) }
  }

  function saveSource(snapshot) {
    ensureReady()
    if (!isPlainObject(snapshot)) {
      throw new StoreError('INVALID_SOURCE', 'source snapshot must be an object')
    }
    const anchorId = snapshot.id ?? snapshot.anchorId
    if (typeof anchorId !== 'string' || !anchorId) {
      throw new StoreError('INVALID_SOURCE', 'source snapshot needs an anchor id')
    }
    if (Array.isArray(snapshot.danmaku)) {
      for (const row of snapshot.danmaku) {
        if (typeof row !== 'string') {
          throw new StoreError('SENDER_IDENTITY', 'danmaku rows must be redacted strings')
        }
      }
    }
    if (Array.isArray(snapshot.comments)) {
      for (const row of snapshot.comments) {
        if (typeof row !== 'string') {
          throw new StoreError('SENDER_IDENTITY', 'comment rows must be redacted strings')
        }
      }
    }
    const credentials = assertCredentialFree(snapshot, 'source')
    if (!credentials.ok) {
      throw new StoreError('CREDENTIAL_IN_SOURCE', 'source snapshot must not contain credentials', credentials)
    }
    const file = sourceFile(paths, anchorId)
    safeJsonWrite(file, snapshot)
    return { ok: true, path: file, anchorId }
  }

  function readSource(anchorId) {
    const file = sourceFile(paths, anchorId)
    const result = safeJsonRead(file)
    if (!result.ok) {
      if (result.code === 'NOT_FOUND') return null
      throw new StoreError('SOURCE_PARSE_ERROR', `could not parse source ${anchorId}: ${result.message}`, {
        code: result.code,
        path: file,
      })
    }
    return result.data
  }

  function listSources() {
    ensureReady()
    return fs
      .readdirSync(paths.sourcesDir)
      .filter((file) => file.endsWith('.json'))
      .sort((a, b) => a.localeCompare(b))
      .map((file) => file.slice(0, -'.json'.length))
  }

  function readMergeQueue() {
    const empty = { schemaVersion: SCHEMA_VERSION, entries: [], updatedAt: null }
    if (!fs.existsSync(paths.mergeQueueFile)) return empty
    const result = safeJsonRead(paths.mergeQueueFile)
    if (!result.ok) {
      throw new StoreError('MERGE_QUEUE_PARSE_ERROR', `could not read merge queue: ${result.message}`, {
        code: result.code,
        path: paths.mergeQueueFile,
      })
    }
    if (!isPlainObject(result.data) || !Array.isArray(result.data.entries)) {
      throw new StoreError('MERGE_QUEUE_SCHEMA_ERROR', 'merge queue must hold an entries array', {
        path: paths.mergeQueueFile,
      })
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      entries: result.data.entries.filter(isPlainObject),
      updatedAt: typeof result.data.updatedAt === 'string' ? result.data.updatedAt : null,
    }
  }

  function appendMergeQueue(entries, { now: nowValue } = {}) {
    const queue = readMergeQueue()
    const seen = new Set(queue.entries.map((entry) => entry.queueId))
    const added = []
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!isPlainObject(entry) || typeof entry.queueId !== 'string' || !entry.queueId) {
        throw new StoreError('INVALID_MERGE_ENTRY', 'merge queue entries need a queueId')
      }
      if (seen.has(entry.queueId)) continue
      seen.add(entry.queueId)
      queue.entries.push(entry)
      added.push(entry)
    }
    const updatedAt =
      nowValue instanceof Date
        ? nowValue.toISOString()
        : typeof nowValue === 'string'
          ? nowValue
          : isoNow()
    const next = { schemaVersion: SCHEMA_VERSION, entries: queue.entries, updatedAt }
    ensureReady()
    safeJsonWrite(paths.mergeQueueFile, next)
    return { ok: true, queue: next, added }
  }

  function existsNote(id) {
    assertNoteId(id)
    if (noteLifecycleGuard && typeof noteLifecycleGuard.isHidden === 'function') {
      try { if (noteLifecycleGuard.isHidden(id)) return false } catch { /* see getNote */ }
    }
    return Boolean(findNoteFiles(paths, id))
  }

  return {
    paths,
    ensure: ensureReady,
    clock: isoNow,
    readKb,
    writeKb,
    rebuildKb,
    getNote,
    readNote,
    noteLocation,
    saveNote,
    setNoteLifecycleGuard,
    deleteNote,
    archiveNoteVersion,
    transcriptFile,
    listNoteVersions,
    getNoteVersion,
    restoreNoteVersion,
    pruneNoteVersions,
    pruneAllVersions,
    saveTranscript,
    readTranscript,
    refreshStoredMarkdown,
    listNotes,
    getCollection,
    readCollection,
    listCollections,
    saveCollection,
    deleteCollection,
    applyFavoriteRemovals,
    kbSearch,
    saveSource,
    readSource,
    listSources,
    readMergeQueue,
    appendMergeQueue,
    noteContentHash,
    renderNoteMarkdown,
    existsNote,
  }
}

export { noteContentHash, extractCitationMarkers }
