/**
 * Note lifecycle for existing notes.
 *
 * Owns manual title/personal-note updates and a recoverable recycle bin under
 * local/note-lifecycle. The canonical note JSON is the source of truth; the
 * companion Markdown and kb.json are derived projections. A small write-ahead
 * journal lets startup finish committed work after an interrupted write.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  MANUAL_TITLE_MAX,
  PERSONAL_NOTE_MAX,
  deriveNoteQuality,
  noteContentHash,
  validateNote,
} from './contracts.js'
import { NOTE_VERSION_ID_RE } from './versions.js'

const SCHEMA = 1
const NOTE_ID_RE = /^note_[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/
const TRASH_ID_RE = /^trash_[a-z0-9]+_[a-f0-9]{6,}$/
const OP_ID_RE = /^op_[a-z0-9]+_[a-f0-9]{6,}$/
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export class NoteLifecycleError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'NoteLifecycleError'
    this.code = code
    this.details = details
  }
}

function fail(code, message, details = {}) {
  throw new NoteLifecycleError(code, message, details)
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function charLength(value) {
  return [...value].length
}

/** Normalize the two human inputs. Server validation is authoritative. */
export function normalizeManualTitle(value) {
  if (typeof value !== 'string') fail('TITLE_REQUIRED', 'title must be a non-empty single line')
  const title = value.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim()
  if (!title) fail('TITLE_REQUIRED', 'title must not be empty')
  if (charLength(title) > MANUAL_TITLE_MAX) fail('TITLE_TOO_LONG', 'title must be at most ' + MANUAL_TITLE_MAX + ' characters')
  if (/[\u0000-\u001f\u007f]/.test(title)) fail('TITLE_REQUIRED', 'title must be plain single-line text')
  return title
}

export function normalizePersonalNote(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') fail('PERSONAL_NOTE_INVALID', 'personal note must be plain text')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    fail('PERSONAL_NOTE_INVALID', 'personal note contains unsupported control characters')
  }
  const text = value.replace(/\r\n?/g, '\n').trim()
  if (charLength(text) > PERSONAL_NOTE_MAX) fail('PERSONAL_NOTE_INVALID', 'personal note must be at most ' + PERSONAL_NOTE_MAX + ' characters')
  return text
}

export function createNoteLifecycle(options = {}) {
  const store = options.store
  if (!store || !store.paths) throw new Error('note-lifecycle needs a store')
  const io = options.io || fs
  const clock = typeof options.now === 'function' ? options.now : (() => store.clock())
  const paths = store.paths

  function nowIso() {
    let value
    try { value = clock() } catch { value = new Date() }
    if (value && typeof value.toISOString === 'function') {
      const iso = value.toISOString()
      if (typeof iso === 'string' && !Number.isNaN(new Date(iso).getTime())) return new Date(iso).toISOString()
    }
    if (typeof value === 'string') {
      const parsed = new Date(value)
      if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
    }
    return new Date().toISOString()
  }

  function rootDir() { return path.join(paths.localDir, 'note-lifecycle') }
  function trashDir() { return path.join(rootDir(), 'trash') }
  function stagingDir() { return path.join(rootDir(), 'staging') }
  function purgingDir() { return path.join(rootDir(), 'purging') }
  function opsDir() { return path.join(rootDir(), 'ops') }
  function registryFile() { return path.join(rootDir(), 'registry.json') }
  function ensureDirs() {
    for (const dir of [rootDir(), trashDir(), stagingDir(), purgingDir(), opsDir()]) io.mkdirSync(dir, { recursive: true })
  }

  function newId(prefix, bytes = 6) {
    return prefix + '_' + Date.now().toString(36) + '_' + randomBytes(bytes).toString('hex')
  }

  function readJson(file) {
    let raw
    try { raw = io.readFileSync(file, 'utf8') } catch (cause) {
      if (cause && cause.code === 'ENOENT') return null
      throw cause
    }
    try { return JSON.parse(raw) } catch (cause) {
      fail('NOTE_LIFECYCLE_CORRUPT', 'cannot parse lifecycle file ' + path.basename(file))
    }
  }

  function writeJsonAtomic(file, value) {
    io.mkdirSync(path.dirname(file), { recursive: true })
    const temp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex')
    const data = JSON.stringify(value, null, 2) + '\n'
    try {
      io.writeFileSync(temp, data, 'utf8')
      io.renameSync(temp, file)
    } catch (cause) {
      try { io.rmSync(temp, { force: true }) } catch { /* best effort */ }
      throw cause
    }
  }

  function hashFile(file) {
    return sha256(io.readFileSync(file))
  }

  function copyVerified(source, destination) {
    const data = io.readFileSync(source)
    io.mkdirSync(path.dirname(destination), { recursive: true })
    io.writeFileSync(destination, data)
    const saved = io.readFileSync(destination)
    if (saved.length !== data.length || sha256(saved) !== sha256(data)) fail('NOTE_BUNDLE_COPY_FAILED', 'copied file failed verification')
    return { sha256: sha256(data), size: data.length }
  }

  function restoreVerified(source, destination, atomic = false) {
    const data = io.readFileSync(source)
    if (sha256(data) === undefined) fail('NOTE_BUNDLE_COPY_FAILED', 'unreadable recycle copy')
    io.mkdirSync(path.dirname(destination), { recursive: true })
    if (!atomic) {
      io.writeFileSync(destination, data)
      if (hashFile(destination) !== sha256(data)) fail('NOTE_BUNDLE_COPY_FAILED', 'restored file failed verification')
      return
    }
    const temp = destination + '.restore-' + randomBytes(4).toString('hex')
    try {
      io.writeFileSync(temp, data)
      io.renameSync(temp, destination)
    } catch (cause) {
      try { io.rmSync(temp, { force: true }) } catch { /* best effort */ }
      throw cause
    }
  }

  function readRegistry() {
    const raw = readJson(registryFile())
    if (raw === null) return { schemaVersion: SCHEMA, purged: [], restored: [] }
    if (!isPlainObject(raw) || raw.schemaVersion !== SCHEMA || !Array.isArray(raw.purged) || !Array.isArray(raw.restored)) {
      fail('NOTE_LIFECYCLE_CORRUPT', 'note lifecycle registry is invalid')
    }
    return { schemaVersion: SCHEMA, purged: raw.purged.filter(isPlainObject), restored: raw.restored.filter(isPlainObject) }
  }

  function writeRegistry(registry) {
    ensureDirs()
    writeJsonAtomic(registryFile(), { schemaVersion: SCHEMA, purged: registry.purged, restored: registry.restored })
  }

  function opFile(opId) { return path.join(opsDir(), opId + '.json') }
  function writeOp(op) { writeJsonAtomic(opFile(op.opId), { schemaVersion: SCHEMA, ...op }) }
  function deleteOp(opId) { try { io.rmSync(opFile(opId), { force: true }) } catch { /* recovery retries */ } }

  function validManifest(manifest, trashId) {
    return isPlainObject(manifest) && manifest.schemaVersion === SCHEMA && manifest.trashId === trashId &&
      typeof manifest.noteId === 'string' && NOTE_ID_RE.test(manifest.noteId) && isPlainObject(manifest.original) && Array.isArray(manifest.files)
  }

  function readManifest(trashId) {
    if (typeof trashId !== 'string' || !TRASH_ID_RE.test(trashId)) return null
    const dir = path.join(trashDir(), trashId)
    if (!io.existsSync(dir)) return null
    const manifest = readJson(path.join(dir, 'manifest.json'))
    if (!validManifest(manifest, trashId)) fail('NOTE_LIFECYCLE_CORRUPT', 'recycle entry manifest is invalid')
    return { trashId, dir, manifest }
  }

  function committedEntries() {
    let names = []
    try { names = io.readdirSync(trashDir(), { withFileTypes: true }).filter((row) => row.isDirectory() && TRASH_ID_RE.test(row.name)).map((row) => row.name) } catch (cause) {
      if (cause && cause.code === 'ENOENT') return []
      throw cause
    }
    const entries = []
    for (const trashId of names.sort()) {
      const entry = readManifest(trashId)
      if (entry) entries.push(entry)
    }
    return entries.sort((a, b) => String(b.manifest.deletedAt || '').localeCompare(String(a.manifest.deletedAt || '')) || a.trashId.localeCompare(b.trashId))
  }

  function committedForNote(noteId) { return committedEntries().find((entry) => entry.manifest.noteId === noteId) || null }

  function publicMeta(manifest) {
    const files = Array.isArray(manifest.files) ? manifest.files : []
    return {
      trashId: manifest.trashId,
      noteId: manifest.noteId,
      title: typeof manifest.title === 'string' ? manifest.title : '',
      sourceTitle: typeof manifest.sourceTitle === 'string' ? manifest.sourceTitle : '',
      owner: typeof manifest.owner === 'string' ? manifest.owner : '',
      deletedAt: manifest.deletedAt || null,
      versionCount: files.filter((row) => row && row.role === 'version').length,
      hasTranscript: files.some((row) => row && row.role === 'transcript'),
    }
  }

  function isHidden(noteId) {
    try { return Boolean(committedForNote(noteId)) } catch { return false }
  }

  function beforeSave(note) {
    try {
      const id = note && typeof note.id === 'string' ? note.id : ''
      if (!id) return null
      if (committedForNote(id)) return { code: 'NOTE_IN_TRASH', message: 'note is in the recycle bin; restore it before generating again' }
      const registry = readRegistry()
      if (registry.purged.some((row) => row.noteId === id)) return { code: 'NOTE_IN_TRASH', message: 'note was permanently removed; generate a new explicit note instead' }
    } catch { /* an unavailable guard does not grant writes: the store still validates */ }
    return null
  }

  function isSourceSuppressed(bvid) {
    if (typeof bvid !== 'string' || !bvid) return false
    try {
      if (committedEntries().some((entry) => entry.manifest.bvid === bvid)) return true
      return readRegistry().purged.some((row) => row.bvid === bvid)
    } catch { return false }
  }

  function suppressedBvids() {
    const ids = new Set()
    try {
      for (const entry of committedEntries()) {
        if (typeof entry.manifest.bvid === 'string' && entry.manifest.bvid) ids.add(entry.manifest.bvid)
      }
      for (const row of readRegistry().purged) {
        if (typeof row.bvid === 'string' && row.bvid) ids.add(row.bvid)
      }
    } catch { /* watch falls back to the active-note index */ }
    return [...ids]
  }

  function assertNoteId(value) {
    if (typeof value !== 'string' || !NOTE_ID_RE.test(value)) fail('NOTE_NOT_FOUND', 'note id is invalid')
  }

  function assertRevision(value) {
    if (typeof value !== 'string' || !value) fail('NOTE_CHANGED', 'baseRevision is required')
  }

  function sourceRelative(absolute) {
    const rel = path.relative(paths.sourceRoot, absolute)
    if (!rel || path.isAbsolute(rel) || rel.startsWith('..' + path.sep) || rel === '..') fail('NOTE_PATH_INVALID', 'note path escapes the source root')
    return rel.split(path.sep).join('/')
  }

  function resolveOriginal(rel, noteId, fileName) {
    if (typeof rel !== 'string' || !rel || rel.includes('\\')) {
      if (typeof rel === 'string' && rel && !path.isAbsolute(rel) && !rel.split('/').includes('..')) {
        const candidate = path.resolve(paths.sourceRoot, rel)
        if (candidate.startsWith(path.resolve(paths.sourceRoot) + path.sep)) return candidate
      }
      fail('NOTE_LIFECYCLE_CORRUPT', 'recorded note path is invalid')
    }
    const absolute = path.resolve(paths.sourceRoot, ...rel.split('/'))
    const root = path.resolve(paths.sourceRoot) + path.sep
    if (!absolute.startsWith(root)) fail('NOTE_LIFECYCLE_CORRUPT', 'recorded note path escapes the source root')
    if (path.basename(absolute) !== fileName) fail('NOTE_LIFECYCLE_CORRUPT', 'recorded note filename does not match its note')
    if (path.basename(path.dirname(absolute)) !== 'notes') fail('NOTE_LIFECYCLE_CORRUPT', 'recorded note is not in a notes directory')
    return absolute
  }

  function versionsDirectory(noteId) { return path.join(paths.notesDir, '.versions', noteId) }

  function listVersionFiles(noteId) {
    let entries = []
    try { entries = io.readdirSync(versionsDirectory(noteId), { withFileTypes: true }) } catch { return [] }
    return entries.filter((row) => row.isFile() && row.name.endsWith('.json') && NOTE_VERSION_ID_RE.test(row.name.slice(0, -5))).map((row) => row.name).sort()
  }

  // -----------------------------------------------------------------------
  // Manual details
  // -----------------------------------------------------------------------

  function editableView(note) {
    return {
      title: typeof note?.title === 'string' ? note.title : '',
      personalNote: typeof note?.personalNote === 'string' ? note.personalNote : '',
    }
  }

  function finalizeEdit(noteId) {
    const warnings = []
    try {
      const kb = store.rebuildKb()
      if (kb && kb.ok === false) warnings.push({ code: 'KB_SYNC_FAILED', message: 'knowledge index rebuild failed' })
      const refreshed = store.refreshStoredMarkdown()
      if (refreshed && refreshed.ok === false) warnings.push({ code: 'MARKDOWN_SYNC_FAILED', message: 'companion markdown refresh failed' })
    } catch (cause) {
      warnings.push({ code: 'DERIVED_ARTIFACTS_PENDING', message: String(cause?.message || cause) })
    }
    if (warnings.length === 0) {
      try { store.pruneNoteVersions(noteId) } catch { /* retention is best effort */ }
    }
    return warnings
  }

  function updateDetails(payload = {}) {
    recover()
    if (!isPlainObject(payload)) fail('NOTE_NOT_FOUND', 'invalid update payload')
    assertNoteId(payload.noteId)
    assertRevision(payload.baseRevision)
    const title = normalizeManualTitle(payload.title)
    const personal = normalizePersonalNote(payload.personalNote)
    const old = store.getNote(payload.noteId)
    if (!old) {
      if (committedForNote(payload.noteId)) fail('NOTE_IN_TRASH', 'note is in the recycle bin')
      fail('NOTE_NOT_FOUND', 'note does not exist')
    }
    const oldRevision = noteContentHash(old)
    if (payload.baseRevision !== oldRevision) fail('NOTE_CHANGED', 'note changed after it was opened', { currentRevision: oldRevision })
    const oldPersonal = typeof old.personalNote === 'string' ? old.personalNote : ''
    if (title === old.title && personal === oldPersonal) {
      return { ok: true, noteId: old.id, note: old, revision: oldRevision, noChange: true }
    }
    const stamp = nowIso()
    const next = structuredClone(old)
    const manual = isPlainObject(next.manualEdit) ? { ...next.manualEdit } : {}
    if (title !== old.title) {
      const alreadyManual = old.titleSource === 'manual' && isPlainObject(old.manualEdit) && typeof old.manualEdit.titleEditedAt === 'string'
      if (!alreadyManual) manual.originalTitle = old.title
      else if (typeof manual.originalTitle !== 'string') manual.originalTitle = typeof old.title === 'string' ? old.title : title
      next.title = title
      next.titleSource = 'manual'
      manual.titleEditedAt = stamp
    }
    if (personal !== oldPersonal) {
      if (personal) next.personalNote = personal
      else delete next.personalNote
      manual.supplementEditedAt = stamp
    }
    if (Object.keys(manual).length > 0) next.manualEdit = manual
    else delete next.manualEdit
    next.updatedAt = stamp
    // Deliberately do not call sealNoteIntegrity: evidence bytes and hashes are
    // original. Only the document's derived quality/hash is refreshed.
    const previousQuality = isPlainObject(old.quality) ? old.quality : {}
    next.quality = { ...previousQuality, ...deriveNoteQuality(next, { schemaValid: true }), schemaValid: true }
    const validation = validateNote(next)
    if (!validation.ok) fail('PERSONAL_NOTE_INVALID', 'manual details failed note validation', { errors: validation.errors })
    next.quality = { ...previousQuality, ...deriveNoteQuality(next, { schemaValid: true }), schemaValid: true }
    const newRevision = noteContentHash(next)
    const location = store.noteLocation(old.id)
    if (!location || !io.existsSync(location.json)) fail('NOTE_NOT_FOUND', 'note file is missing')

    let archived = null
    if (typeof store.archiveNoteVersion === 'function') {
      archived = store.archiveNoteVersion(old, 'manual-edit', { prune: false })
    }
    const opId = newId('op')
    const op = { opId, kind: 'edit', noteId: old.id, oldHash: oldRevision, newHash: newRevision, createdAt: stamp }
    writeOp(op)
    let committed = false
    try {
      writeJsonAtomic(location.json, next)
      committed = true
    } catch (cause) {
      // The canonical file was not replaced; journal can be dropped safely.
      deleteOp(opId)
      throw cause
    }
    if (!committed) fail('NOTE_WRITE_FAILED', 'manual update was not written')
    const warnings = finalizeEdit(old.id)
    if (warnings.length === 0) deleteOp(opId)
    return {
      ok: true, noteId: old.id, note: next, revision: newRevision,
      ...(archived && archived.versionId ? { archivedVersion: archived.versionId } : {}),
      ...(warnings.length ? { warnings } : {}),
    }
  }

  // -----------------------------------------------------------------------
  // Recycle bin
  // -----------------------------------------------------------------------

  function manifestPath(dir, relative) {
    const absolute = path.resolve(dir, ...String(relative).split('/'))
    if (!absolute.startsWith(path.resolve(dir) + path.sep)) fail('NOTE_LIFECYCLE_CORRUPT', 'bundle path escapes its entry')
    return absolute
  }

  function cleanupActiveTrash(noteId, manifest) {
    const errors = []
    const jsonTargets = new Set()
    try {
      const original = resolveOriginal(manifest.original && manifest.original.json, noteId, noteId + '.json')
      jsonTargets.add(original)
    } catch (cause) { errors.push({ code: cause.code || 'CLEANUP_FAILED', message: String(cause.message || cause) }) }
    const located = store.noteLocation(noteId)
    if (located && located.json) jsonTargets.add(located.json)
    // A committed trash bundle only owns the bytes that were moved into it.
    // If another active note with the same id is now at a target path, it is a
    // restore conflict, never rubbish: leave every active artifact untouched
    // and let restoreFromTrash report TRASH_RESTORE_CONFLICT.
    for (const target of jsonTargets) {
      if (!io.existsSync(target)) continue
      let same = false
      try {
        const candidate = JSON.parse(io.readFileSync(target, 'utf8'))
        same = candidate && candidate.id === noteId && noteContentHash(candidate) === manifest.sourceRevision
      } catch { same = false }
      if (!same) {
        return [{ code: 'TRASH_CLEANUP_CONFLICT', message: 'an active note with the same id differs from the trashed copy; active files were preserved' }]
      }
    }
    for (const target of jsonTargets) {
      try { io.rmSync(target, { force: true }) } catch (cause) { errors.push({ code: 'CLEANUP_FAILED', message: String(cause.message || cause) }) }
    }
    const extra = []
    if (located) extra.push(located.markdown)
    if (manifest.original && manifest.original.markdown) {
      try { extra.push(resolveOriginal(manifest.original.markdown, noteId, noteId + '.md')) } catch { /* optional companion */ }
    }
    for (const file of new Set(extra.filter(Boolean))) {
      try { io.rmSync(file, { force: true }) } catch (cause) { errors.push({ code: 'CLEANUP_FAILED', message: String(cause.message || cause) }) }
    }
    try { io.rmSync(versionsDirectory(noteId), { recursive: true, force: true }) } catch (cause) { errors.push({ code: 'CLEANUP_FAILED', message: String(cause.message || cause) }) }
    try {
      const transcript = typeof store.transcriptFile === 'function' ? store.transcriptFile(noteId) : path.join(paths.notesDir, noteId + '.transcript.json')
      io.rmSync(transcript, { force: true })
    } catch (cause) { errors.push({ code: 'CLEANUP_FAILED', message: String(cause.message || cause) }) }
    try {
      const rebuilt = store.rebuildKb()
      if (rebuilt && rebuilt.ok === false) errors.push({ code: 'KB_SYNC_FAILED', message: 'knowledge index rebuild failed' })
    } catch (cause) { errors.push({ code: 'KB_SYNC_FAILED', message: String(cause.message || cause) }) }
    return errors
  }

  function trashNote(payload = {}) {
    recover()
    if (!isPlainObject(payload)) fail('NOTE_NOT_FOUND', 'invalid delete payload')
    if (payload.confirm !== true) fail('CONFIRM_REQUIRED', 'moving a note to the recycle bin requires confirm:true')
    assertNoteId(payload.noteId)
    assertRevision(payload.baseRevision)
    const noteId = payload.noteId
    const existing = committedForNote(noteId)
    const active = store.getNote(noteId)
    if (!active) {
      if (existing && existing.manifest.sourceRevision === payload.baseRevision) {
        return { ok: true, ...publicMeta(existing.manifest), alreadyTrashed: true, warnings: [] }
      }
      fail('NOTE_NOT_FOUND', 'note does not exist')
    }
    if (existing) {
      if (existing.manifest.sourceRevision === payload.baseRevision) return { ok: true, ...publicMeta(existing.manifest), alreadyTrashed: true, warnings: [] }
      fail('NOTE_IN_TRASH', 'note is already in the recycle bin')
    }
    const revision = noteContentHash(active)
    if (payload.baseRevision !== revision) fail('NOTE_CHANGED', 'note changed after it was opened', { currentRevision: revision })
    const location = store.noteLocation(noteId)
    if (!location || !io.existsSync(location.json)) fail('NOTE_NOT_FOUND', 'note file is missing')
    ensureDirs()
    const trashId = newId('trash')
    const opId = newId('op')
    const deletedAt = nowIso()
    const op = { opId, kind: 'trash', trashId, noteId, createdAt: deletedAt }
    writeOp(op)
    const staging = path.join(stagingDir(), trashId)
    const committed = path.join(trashDir(), trashId)
    const files = []
    try {
      io.mkdirSync(staging, { recursive: true })
      const noteCopy = copyVerified(location.json, path.join(staging, 'note.json'))
      files.push({ role: 'note', name: 'note.json', ...noteCopy })
      const markdownExists = Boolean(location.markdown && io.existsSync(location.markdown))
      if (markdownExists) files.push({ role: 'markdown', name: 'note.md', ...copyVerified(location.markdown, path.join(staging, 'note.md')) })
      for (const name of listVersionFiles(noteId)) {
        files.push({ role: 'version', name: 'versions/' + name, ...copyVerified(path.join(versionsDirectory(noteId), name), path.join(staging, 'versions', name)) })
      }
      const transcript = typeof store.transcriptFile === 'function' ? store.transcriptFile(noteId) : path.join(paths.notesDir, noteId + '.transcript.json')
      if (io.existsSync(transcript)) files.push({ role: 'transcript', name: 'transcript.json', ...copyVerified(transcript, path.join(staging, 'transcript.json')) })
      if (hashFile(path.join(staging, 'note.json')) !== noteCopy.sha256) fail('NOTE_BUNDLE_COPY_FAILED', 'note copy hash mismatch')
      const manifest = {
        schemaVersion: SCHEMA, trashId, noteId,
        title: typeof active.title === 'string' ? active.title : '',
        sourceTitle: typeof active.source?.title === 'string' ? active.source.title : '',
        owner: typeof active.source?.owner === 'string' ? active.source.owner : '',
        bvid: typeof active.source?.bvid === 'string' ? active.source.bvid : '',
        templateId: typeof active.templateId === 'string' ? active.templateId : null,
        deletedAt, sourceRevision: revision,
        original: {
          json: sourceRelative(location.json),
          markdown: sourceRelative(location.markdown),
          hadMarkdown: markdownExists,
        },
        files,
      }
      writeJsonAtomic(path.join(staging, 'manifest.json'), manifest)
      io.renameSync(staging, committed)
    } catch (cause) {
      // Not committed: roll back staging and the journal. Active files untouched.
      try { io.rmSync(staging, { recursive: true, force: true }) } catch { /* recovery also clears staging */ }
      deleteOp(opId)
      throw cause
    }
    const warnings = cleanupActiveTrash(noteId, readManifest(trashId).manifest)
    if (warnings.length === 0) deleteOp(opId)
    return {
      ok: true, trashId, noteId, title: typeof active.title === 'string' ? active.title : '', deletedAt,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  function listTrash() {
    recover()
    const items = committedEntries().map((entry) => publicMeta(entry.manifest))
    return { ok: true, items, total: items.length }
  }

  function removeTombstone(registry, noteId) {
    registry.purged = registry.purged.filter((row) => row.noteId !== noteId)
  }

  function markRestored(trashId, noteId, restoredAt) {
    const registry = readRegistry()
    removeTombstone(registry, noteId)
    registry.restored = registry.restored.filter((row) => row.trashId !== trashId)
    registry.restored.push({ trashId, noteId, restoredAt })
    writeRegistry(registry)
  }

  function restoreEntry(entry, op) {
    const trashId = entry.trashId
    const manifest = entry.manifest
    const noteId = manifest.noteId
    const dir = entry.dir
    const originalJson = resolveOriginal(manifest.original.json, noteId, noteId + '.json')
    const originalMarkdown = resolveOriginal(manifest.original.markdown, noteId, noteId + '.md')
    const originalDirExists = io.existsSync(path.dirname(originalJson))
    const destinationDir = originalDirExists ? path.dirname(originalJson) : paths.notesDir
    const finalJson = path.join(destinationDir, noteId + '.json')
    const finalMarkdown = path.join(destinationDir, noteId + '.md')
    const markdownTarget = originalDirExists ? originalMarkdown : finalMarkdown
    // Ancillary files first: none of them makes a note visible by itself.
    for (const row of manifest.files) {
      if (!row || typeof row.name !== 'string') fail('NOTE_LIFECYCLE_CORRUPT', 'invalid bundle file row')
      const source = manifestPath(dir, row.name)
      if (row.role === 'markdown') {
        restoreVerified(source, markdownTarget)
      } else if (row.role === 'version') {
        const filename = path.basename(row.name)
        if (!filename.endsWith('.json') || row.name !== 'versions/' + filename || !NOTE_VERSION_ID_RE.test(filename.slice(0, -5))) fail('NOTE_LIFECYCLE_CORRUPT', 'invalid version in bundle')
        restoreVerified(source, path.join(versionsDirectory(noteId), filename))
      } else if (row.role === 'transcript') {
        const target = typeof store.transcriptFile === 'function' ? store.transcriptFile(noteId) : path.join(paths.notesDir, noteId + '.transcript.json')
        restoreVerified(source, target)
      }
    }
    const noteSource = manifestPath(dir, 'note.json')
    restoreVerified(noteSource, finalJson, true)
    const canonical = readJson(finalJson)
    if (!isPlainObject(canonical) || canonical.id !== noteId || noteContentHash(canonical) !== manifest.sourceRevision) fail('NOTE_BUNDLE_COPY_FAILED', 'restored note failed fingerprint verification')
    // Canonical JSON is back: retire the visible trash entry, then repair the index.
    const warnings = []
    const stamp = nowIso()
    try { markRestored(trashId, noteId, stamp) } catch (cause) { warnings.push({ code: 'REGISTRY_SYNC_FAILED', message: String(cause.message || cause) }) }
    const targetPurging = path.join(purgingDir(), trashId)
    try {
      io.mkdirSync(purgingDir(), { recursive: true })
      try { io.rmSync(targetPurging, { recursive: true, force: true }) } catch { /* retry below */ }
      io.renameSync(dir, targetPurging)
    } catch (cause) {
      warnings.push({ code: 'TRASH_RETIRE_PENDING', message: String(cause.message || cause) })
      return { ok: true, trashId, noteId, note: canonical, revision: noteContentHash(canonical), warnings }
    }
    try {
      const rebuilt = store.rebuildKb()
      if (rebuilt && rebuilt.ok === false) warnings.push({ code: 'KB_SYNC_FAILED', message: 'knowledge index rebuild failed' })
    } catch (cause) { warnings.push({ code: 'KB_SYNC_FAILED', message: String(cause.message || cause) }) }
    if (warnings.length === 0) {
      deleteOp(op.opId)
      try { io.rmSync(targetPurging, { recursive: true, force: true }) } catch { /* startup clears orphan purging dirs */ }
    }
    return { ok: true, trashId, noteId, note: canonical, revision: noteContentHash(canonical), ...(warnings.length ? { warnings } : {}) }
  }

  function restoreFromTrash(payload = {}) {
    recover()
    if (!isPlainObject(payload)) fail('TRASH_NOT_FOUND', 'invalid restore payload')
    const trashId = typeof payload.trashId === 'string' ? payload.trashId.trim() : ''
    if (!TRASH_ID_RE.test(trashId)) fail('TRASH_NOT_FOUND', 'recycle entry does not exist')
    const entry = readManifest(trashId)
    if (!entry) {
      const remembered = readRegistry().restored.find((row) => row.trashId === trashId)
      if (remembered) {
        const note = store.getNote(remembered.noteId)
        if (note) return { ok: true, trashId, noteId: remembered.noteId, note, revision: noteContentHash(note), alreadyRestored: true }
      }
      fail('TRASH_NOT_FOUND', 'recycle entry does not exist')
    }
    const noteId = entry.manifest.noteId
    const originalJson = resolveOriginal(entry.manifest.original.json, noteId, noteId + '.json')
    if (io.existsSync(originalJson) || store.noteLocation(noteId)) fail('TRASH_RESTORE_CONFLICT', 'an active note already occupies this location', { noteId })
    const opId = newId('op')
    const op = { opId, kind: 'restore', trashId, noteId, createdAt: nowIso() }
    writeOp(op)
    return restoreEntry(entry, op)
  }

  function purgeFromTrash(payload = {}) {
    recover()
    if (!isPlainObject(payload)) fail('TRASH_NOT_FOUND', 'invalid purge payload')
    if (payload.confirm !== true) fail('CONFIRM_REQUIRED', 'permanent deletion requires confirm:true')
    const trashId = typeof payload.trashId === 'string' ? payload.trashId.trim() : ''
    if (!TRASH_ID_RE.test(trashId)) fail('TRASH_NOT_FOUND', 'recycle entry does not exist')
    const registry = readRegistry()
    if (registry.purged.some((row) => row.trashId === trashId)) return { ok: true, trashId, noteId: registry.purged.find((row) => row.trashId === trashId).noteId, alreadyPurged: true }
    const entry = readManifest(trashId)
    if (!entry) fail('TRASH_NOT_FOUND', 'recycle entry does not exist')
    const noteId = entry.manifest.noteId
    const stamp = nowIso()
    const opId = newId('op')
    const op = { opId, kind: 'purge', trashId, noteId, createdAt: stamp }
    writeOp(op)
    const previous = { purged: registry.purged.slice(), restored: registry.restored.slice() }
    try {
      registry.purged.push({
        trashId, noteId, bvid: entry.manifest.bvid || '',
        title: entry.manifest.title || '', deletedAt: entry.manifest.deletedAt || null, purgedAt: stamp,
      })
      writeRegistry(registry)
    } catch (cause) {
      deleteOp(opId)
      throw cause
    }
    const target = path.join(purgingDir(), trashId)
    try {
      io.mkdirSync(purgingDir(), { recursive: true })
      io.renameSync(entry.dir, target)
    } catch (cause) {
      let rolledBack = false
      try { writeRegistry(previous); rolledBack = true } catch { /* keep the intent op: recovery finishes the purge */ }
      if (rolledBack) deleteOp(opId)
      throw cause
    }
    let warnings = []
    try { io.rmSync(target, { recursive: true, force: true }) } catch (cause) { warnings.push({ code: 'PURGE_CLEANUP_PENDING', message: String(cause.message || cause) }) }
    if (warnings.length === 0) deleteOp(opId)
    return { ok: true, trashId, noteId, ...(warnings.length ? { warnings } : {}) }
  }

  // -----------------------------------------------------------------------
  // Recovery
  // -----------------------------------------------------------------------

  const warningsOut = []

  function recoverEditOp(op) {
    const location = store.noteLocation(op.noteId)
    if (!location || !io.existsSync(location.json)) { deleteOp(op.opId); return }
    const raw = readJson(location.json)
    if (!isPlainObject(raw)) { deleteOp(op.opId); return }
    const current = noteContentHash(raw)
    if (current === op.newHash) {
      const warnings = finalizeEdit(op.noteId)
      if (warnings.length === 0) deleteOp(op.opId)
      else warningsOut.push(...warnings.map((row) => ({ ...row, noteId: op.noteId })))
    } else if (current === op.oldHash) {
      deleteOp(op.opId)
    } else {
      // Something outside this operation changed the note; never overwrite it.
      deleteOp(op.opId)
    }
  }

  function recoverTrashOp(op) {
    const committed = readManifest(op.trashId)
    if (!committed) {
      try { io.rmSync(path.join(stagingDir(), op.trashId), { recursive: true, force: true }) } catch { /* retry next start */ }
      deleteOp(op.opId)
      return
    }
    const errors = cleanupActiveTrash(op.noteId, committed.manifest)
    if (errors.length === 0) deleteOp(op.opId)
    else warningsOut.push(...errors.map((row) => ({ ...row, noteId: op.noteId })))
  }

  function recoverRestoreOp(op) {
    const entry = readManifest(op.trashId)
    if (entry) {
      // Idempotent: existing canonical may be our own partial restore, not a conflict.
      const originalJson = resolveOriginal(entry.manifest.original.json, op.noteId, op.noteId + '.json')
      if (!io.existsSync(originalJson)) {
        // Fall through to finishEntry even if a default-location copy exists; it overwrites only our own target.
      }
      const result = restoreEntry(entry, op)
      if (result.warnings && result.warnings.length) warningsOut.push(...result.warnings.map((row) => ({ ...row, noteId: op.noteId })))
      return
    }
    // Trash already retired; make sure restored registry and index are repaired.
    const warnings = []
    try { markRestored(op.trashId, op.noteId, nowIso()) } catch (cause) { warnings.push({ code: 'REGISTRY_SYNC_FAILED', message: String(cause.message || cause) }) }
    try {
      const rebuilt = store.rebuildKb()
      if (rebuilt && rebuilt.ok === false) warnings.push({ code: 'KB_SYNC_FAILED', message: 'knowledge index rebuild failed' })
    } catch (cause) { warnings.push({ code: 'KB_SYNC_FAILED', message: String(cause.message || cause) }) }
    try { io.rmSync(path.join(purgingDir(), op.trashId), { recursive: true, force: true }) } catch { warnings.push({ code: 'CLEANUP_PENDING', message: 'retired bundle cleanup pending' }) }
    if (warnings.length === 0) deleteOp(op.opId)
    else warningsOut.push(...warnings.map((row) => ({ ...row, noteId: op.noteId })))
  }

  function recoverPurgeOp(op) {
    const registry = readRegistry()
    if (!registry.purged.some((row) => row.trashId === op.trashId)) {
      const committed = readManifest(op.trashId)
      registry.purged.push({
        trashId: op.trashId, noteId: op.noteId, bvid: committed?.manifest?.bvid || '',
        title: committed?.manifest?.title || '', deletedAt: committed?.manifest?.deletedAt || null, purgedAt: nowIso(),
      })
      try { writeRegistry(registry) } catch (cause) {
        warningsOut.push({ code: 'REGISTRY_SYNC_FAILED', noteId: op.noteId, message: String(cause.message || cause) })
        return
      }
    }
    const target = path.join(purgingDir(), op.trashId)
    const committedDir = path.join(trashDir(), op.trashId)
    try {
      if (io.existsSync(committedDir)) {
        io.mkdirSync(purgingDir(), { recursive: true })
        try { io.rmSync(target, { recursive: true, force: true }) } catch { /* retry */ }
        io.renameSync(committedDir, target)
      }
      if (io.existsSync(target)) io.rmSync(target, { recursive: true, force: true })
      deleteOp(op.opId)
    } catch (cause) {
      warningsOut.push({ code: 'PURGE_CLEANUP_PENDING', noteId: op.noteId, message: String(cause.message || cause) })
    }
  }

  function recover() {
    warningsOut.length = 0
    if (!io.existsSync(rootDir())) return { ok: true, warnings: [] }
    ensureDirs()
    let names = []
    const pendingRestores = new Set()
    try { names = io.readdirSync(opsDir()).filter((name) => name.endsWith('.json') && OP_ID_RE.test(name.slice(0, -5))).sort() } catch { names = [] }
    for (const name of names) {
      let op
      try { op = readJson(path.join(opsDir(), name)); if (op && op.kind === 'restore' && typeof op.trashId === 'string') pendingRestores.add(op.trashId) } catch (cause) {
        warningsOut.push({ code: 'OP_CORRUPT', message: String(cause.message || cause) })
        continue
      }
      if (!isPlainObject(op) || op.opId + '.json' !== name) continue
      try {
        // A restore must finish before generic committed-trash cleanup: the
        // canonical copy is already back while the bundle is being retired.
        if (op.kind === 'edit') recoverEditOp(op)
        else if (op.kind === 'restore') recoverRestoreOp(op)
        else if (op.kind === 'purge') recoverPurgeOp(op)
        else if (op.kind === 'trash') recoverTrashOp(op)
        else deleteOp(op.opId)
      } catch (cause) {
        warningsOut.push({ code: cause.code || 'RECOVERY_PENDING', noteId: op.noteId || '', message: String(cause.message || cause) })
      }
    }
    // A committed bundle always wins over leftover active files from an
    // interrupted cleanup. Never run this for an id with a pending restore op.
    for (const entry of committedEntries()) {
      // A restore whose bundle is still committed is an unfinished restore,
      // not a deleted note: never sweep the canonical copy it just put back.
      if (pendingRestores.has(entry.trashId)) continue
      try {
        const errors = cleanupActiveTrash(entry.manifest.noteId, entry.manifest)
        if (errors.length) warningsOut.push(...errors.map((row) => ({ ...row, noteId: entry.manifest.noteId })))
      } catch (cause) { warningsOut.push({ code: 'RECOVERY_PENDING', noteId: entry.manifest.noteId, message: String(cause.message || cause) }) }
    }
    // Orphan staging dirs (crash before/while writing journal) can be discarded;
    // purging dirs have already passed the irreversible commit point.
    for (const [dir, remove] of [[stagingDir(), true], [purgingDir(), true]]) {
      let rows = []
      try { rows = io.readdirSync(dir, { withFileTypes: true }).filter((row) => row.isDirectory()).map((row) => row.name) } catch { rows = [] }
      for (const name of rows) {
        if (!remove) continue
        const hasOp = names.some((fileName) => {
          try { const op = readJson(path.join(opsDir(), fileName)); return op && op.trashId === name } catch { return false }
        })
        if (dir === stagingDir() && hasOp) continue
        if (dir === purgingDir() && hasOp) continue
        try { io.rmSync(path.join(dir, name), { recursive: true, force: true }) } catch { /* next start */ }
      }
    }
    return { ok: warningsOut.length === 0, warnings: warningsOut.slice() }
  }

  const lifecycle = {
    paths: { root: rootDir, trash: trashDir, staging: stagingDir, purging: purgingDir, ops: opsDir, registry: registryFile },
    recover,
    updateDetails,
    editableView,
    trashNote,
    listTrash,
    restoreFromTrash,
    purgeFromTrash,
    isHidden,
    isSourceSuppressed,
    suppressedBvids,
    beforeSave,
    committedEntries,
  }
  recover()
  if (typeof store.setNoteLifecycleGuard === 'function') store.setNoteLifecycleGuard({ isHidden, beforeSave })
  return lifecycle
}
