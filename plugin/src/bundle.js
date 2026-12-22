/**
 * dsh-zhiku export/import bundles.
 *
 * Layout of `bili-notes/bundles/<bundleId>/`:
 *   manifest.json
 *   notes/<noteId>.json
 *   notes/<noteId>.md
 *   sources/<anchorId>.json   (only when a snapshot exists)
 *   checksums.sha256
 *
 * `checksums.sha256` and `manifest.json` are metadata and are not listed in the
 * checksum file themselves. Import verifies every listed hash before writing
 * anything; a conflicting note is never overwritten. Both versions are kept:
 * the existing note stays in the knowledge base, the incoming one moves to
 * `local/conflicts/<bundle>/` and a merge-queue entry is recorded.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  SCHEMA_VERSION,
  assertCredentialFree,
  hashObject,
  noteContentHash,
  safeJsonRead,
  safeJsonWrite,
  sealNoteIntegrity,
  sha256,
  sha256Hex,
  toExportEntry,
  validateNote,
  writeFileAtomic,
} from './contracts.js'
import {
  PathError,
  assertInside,
  assertNoteId,
  assertSafeWritePath,
  bundlePath,
  ensureLayout,
  resolveBundleInput,
} from './paths.js'

const CHECKSUM_LINE_RE = /^([0-9a-f]{64}) {2}(.+)$/
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const ANCHOR_ID_RE = /^anchor_[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/

export class BundleError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'BundleError'
    this.code = code
    this.details = details
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const timestamp = (value) => {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function relativePosix(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join('/')
}

function fail(code, message, extra = {}) {
  return { ok: false, code, errors: [{ code, path: 'bundle', message }], ...extra }
}

/** Read and shape-check a bundle manifest. Throws BundleError. */
export function readBundleManifest(bundleDir) {
  const manifestPath = path.join(bundleDir, 'manifest.json')
  const result = safeJsonRead(manifestPath)
  if (!result.ok) {
    throw new BundleError(
      result.code === 'NOT_FOUND' ? 'MANIFEST_MISSING' : 'MANIFEST_PARSE_ERROR',
      result.code === 'NOT_FOUND' ? 'manifest.json is missing' : result.message,
      { path: manifestPath },
    )
  }
  const manifest = result.data
  if (
    !isPlainObject(manifest) ||
    manifest.schemaVersion !== SCHEMA_VERSION ||
    typeof manifest.bundleId !== 'string' ||
    !Array.isArray(manifest.files)
  ) {
    throw new BundleError(
      'MANIFEST_INVALID',
      'manifest.json must contain schemaVersion, bundleId and files[]',
      { path: manifestPath },
    )
  }
  return manifest
}

function listFilesRecursive(root) {
  const output = []
  const walk = (directory) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        throw new BundleError('SYMLINK_NOT_ALLOWED', `bundle contains a symlink: ${entry.name}`)
      }
      if (entry.isDirectory()) {
        walk(absolute)
      } else if (entry.isFile()) {
        output.push(absolute)
      }
    }
  }
  walk(root)
  return output.sort((a, b) => a.localeCompare(b))
}

function payloadFiles(root) {
  return listFilesRecursive(root)
    .filter((absolute) => !['manifest.json', 'checksums.sha256'].includes(path.basename(absolute)))
    .map((absolute) => {
      const contents = fs.readFileSync(absolute)
      return {
        path: relativePosix(root, absolute),
        sha256: sha256Hex(contents),
        size: contents.length,
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

function checksumText(files) {
  return `${files.map((file) => `${file.sha256}  ${file.path}`).join('\n')}\n`
}

function combinedHash(files) {
  const lines = files
    .map((file) => `${file.sha256}  ${file.path}`)
    .sort((a, b) => a.localeCompare(b))
    .join('\n')
  return sha256(`${lines}\n`)
}

/**
 * Export one note into a verified bundle directory.
 *
 * @param {ReturnType<import('./store.js').createStore>} store
 * @param {{noteId: string, bundleId?: string, now?: () => (Date|number|string), toolVersion?: string}} options
 */
export function exportBundle(store, { noteId, bundleId, now = () => new Date(), toolVersion = '0.1.0' } = {}) {
  assertNoteId(noteId)
  let note = store.getNote(noteId)
  if (!note) {
    throw new BundleError('NOTE_NOT_FOUND', `note ${noteId} does not exist`, { noteId })
  }
  // Export the sealed view: content hashes and quality are recomputed from the
  // document, never copied from an externally edited block.
  note = sealNoteIntegrity(note)
  const validation = validateNote(note)
  if (!validation.ok) {
    throw new BundleError('NOTE_INVALID', 'refusing to export an invalid note', {
      errors: validation.errors,
    })
  }

  ensureLayout(store.paths)
  const createdAt = timestamp(now())
  const resolvedBundleId = (() => {
    if (bundleId !== undefined) {
      if (typeof bundleId !== 'string' || !BUNDLE_ID_RE.test(bundleId)) {
        throw new BundleError(
          'INVALID_BUNDLE_ID',
          'bundleId must be 1-80 safe filename characters',
        )
      }
      return bundleId
    }
    if (typeof note.id !== 'string' || note.id.length === 0) {
      throw new BundleError('NOTE_INVALID', 'note id is required to derive a bundle id')
    }
    const stamp = Math.floor(Date.parse(createdAt) || Date.now())
    return `bundle_${note.id.replace(/^note_/, '').slice(0, 24)}_${stamp.toString(36)}`
  })()
  const target = bundlePath(store.paths, resolvedBundleId)
  if (fs.existsSync(target)) {
    throw new BundleError('BUNDLE_EXISTS', `bundle ${resolvedBundleId} already exists`, {
      path: target,
    })
  }

  const staging = path.join(store.paths.bundlesDir, `.staging-${resolvedBundleId}-${process.pid}`)
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })

  try {
    const noteJsonPath = path.join(staging, 'notes', `${note.id}.json`)
    safeJsonWrite(noteJsonPath, note, { pretty: true })

    // The markdown lives next to the JSON copy, which may be inside a
    // favourite folder. Read the stored bytes there; only a missing file falls
    // back to a fresh render.
    const location =
      typeof store.noteLocation === 'function' ? store.noteLocation(note.id) : null
    const noteMarkdownStorePath = location
      ? location.markdown
      : path.join(store.paths.notesDir, `${note.id}.md`)
    const markdown = fs.existsSync(noteMarkdownStorePath)
      ? fs.readFileSync(noteMarkdownStorePath, 'utf8')
      : store.renderNoteMarkdown(note)
    writeFileAtomic(path.join(staging, 'notes', `${note.id}.md`), markdown)

    const missingSources = []
    const anchors = Array.isArray(note.anchors) ? note.anchors : []
    for (const anchor of anchors) {
      if (!isPlainObject(anchor) || typeof anchor.id !== 'string') continue
      const snapshot = store.readSource(anchor.id)
      if (!snapshot) {
        missingSources.push(anchor.id)
        continue
      }
      safeJsonWrite(path.join(staging, 'sources', `${anchor.id}.json`), snapshot, { pretty: true })
    }

    const files = payloadFiles(staging)
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      bundleId: resolvedBundleId,
      createdAt,
      tool: { name: 'dsh-zhiku', version: toolVersion },
      kind: 'note',
      note: toExportEntry(note),
      files,
      checksums: { algorithm: 'sha256', file: 'checksums.sha256' },
      missingSources,
    }
    safeJsonWrite(path.join(staging, 'manifest.json'), manifest, { pretty: true })
    writeFileAtomic(path.join(staging, 'checksums.sha256'), checksumText(files))
    fs.renameSync(staging, target)
    return {
      ok: true,
      bundleId: resolvedBundleId,
      path: target,
      manifest,
      hash: combinedHash(files),
    }
  } catch (cause) {
    fs.rmSync(staging, { recursive: true, force: true })
    if (cause instanceof BundleError) throw cause
    if (cause instanceof PathError) throw cause
    if (cause && (cause.code === 'EEXIST' || cause.code === 'EPERM' || cause.code === 'ENOTEMPTY')) {
      throw new BundleError('BUNDLE_EXISTS', `bundle ${resolvedBundleId} already exists`, {
        path: target,
      })
    }
    throw new BundleError('BUNDLE_WRITE_ERROR', cause instanceof Error ? cause.message : String(cause), {
      cause,
    })
  }
}

/** Combined digest of the payload hashes listed in a bundle manifest. */
export function hashBundle(bundleDir) {
  const manifest = readBundleManifest(bundleDir)
  const files = manifest.files.map((entry) => {
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string') {
      throw new BundleError('MANIFEST_INVALID', 'manifest.files entries need path and sha256')
    }
    return { path: entry.path, sha256: entry.sha256 }
  })
  return combinedHash(files)
}

/**
 * Verify bundle integrity: every manifest entry exists, sizes and hashes match,
 * the checksum file agrees with the manifest, and no unlisted file is present.
 * Returns structured errors; it does not throw for a bad bundle.
 */
export function verifyBundle(bundleDir) {
  const errors = []
  let manifest
  try {
    manifest = readBundleManifest(bundleDir)
  } catch (cause) {
    if (cause instanceof BundleError) {
      return { ok: false, errors: [{ code: cause.code, path: 'manifest.json', message: cause.message }], manifest: null, hash: null }
    }
    throw cause
  }

  const seen = new Set()
  // Only entries that pass the shape check may feed the checksum maps below.
  // A null/string/undefined entry is an error, never a property access.
  const digestEntries = []
  for (const [index, entry] of manifest.files.entries()) {
    if (
      !isPlainObject(entry) ||
      typeof entry.path !== 'string' ||
      entry.path.length === 0 ||
      typeof entry.sha256 !== 'string' ||
      entry.path.includes('\0')
    ) {
      errors.push({
        code: 'MANIFEST_INVALID',
        path: `manifest.files[${index}]`,
        message: 'entry needs a relative path and a sha256 hex digest',
      })
      continue
    }
    digestEntries.push(entry)
    const relative = entry.path.replace(/\\/g, '/')
    if (
      path.isAbsolute(relative) ||
      relative.startsWith('../') ||
      relative.includes('/../') ||
      relative === '..'
    ) {
      errors.push({ code: 'PATH_TRAVERSAL', path: relative, message: 'bundle entry escapes the bundle' })
      continue
    }
    if (seen.has(relative)) {
      errors.push({ code: 'DUPLICATE_ENTRY', path: relative, message: 'duplicate manifest entry' })
      continue
    }
    seen.add(relative)
    const absolute = path.resolve(bundleDir, relative)
    let inside = false
    try {
      assertInside(bundleDir, absolute, { label: 'bundleEntry' })
      inside = true
    } catch {
      errors.push({ code: 'PATH_TRAVERSAL', path: relative, message: 'bundle entry escapes the bundle' })
    }
    if (!inside) continue
    if (!fs.existsSync(absolute)) {
      errors.push({ code: 'FILE_MISSING', path: relative, message: 'listed file is missing' })
      continue
    }
    const stat = fs.lstatSync(absolute)
    if (stat.isSymbolicLink()) {
      errors.push({ code: 'SYMLINK_NOT_ALLOWED', path: relative, message: 'symlinks are not allowed' })
      continue
    }
    if (!stat.isFile()) {
      errors.push({ code: 'NOT_A_FILE', path: relative, message: 'listed entry is not a file' })
      continue
    }
    if (Number.isInteger(entry.size) && entry.size !== stat.size) {
      errors.push({
        code: 'SIZE_MISMATCH',
        path: relative,
        message: `expected ${entry.size} bytes, found ${stat.size}`,
      })
    }
    const digest = sha256Hex(fs.readFileSync(absolute))
    if (digest !== entry.sha256) {
      errors.push({ code: 'HASH_MISMATCH', path: relative, message: 'sha256 does not match the manifest' })
    }
  }

  const checksumsPath = path.join(bundleDir, 'checksums.sha256')
  if (!fs.existsSync(checksumsPath)) {
    errors.push({ code: 'CHECKSUMS_MISSING', path: 'checksums.sha256', message: 'checksum file is missing' })
  } else {
    const lines = fs
      .readFileSync(checksumsPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
    const checksums = new Map()
    for (const [index, line] of lines.entries()) {
      const match = CHECKSUM_LINE_RE.exec(line)
      if (!match) {
        errors.push({
          code: 'CHECKSUM_FORMAT',
          path: `checksums.sha256:${index + 1}`,
          message: 'expected "<sha256>  <path>"',
        })
        continue
      }
      const [, digest, relative] = match
      if (checksums.has(relative)) {
        errors.push({ code: 'CHECKSUM_DUPLICATE', path: relative, message: 'duplicate checksum line' })
        continue
      }
      checksums.set(relative, digest)
    }
    const manifestDigests = new Map(
      digestEntries.map((entry) => [entry.path, entry.sha256]),
    )
    for (const [relative, digest] of checksums) {
      if (!manifestDigests.has(relative)) {
        errors.push({
          code: 'CHECKSUM_UNLISTED',
          path: relative,
          message: 'checksum covers a file the manifest does not list',
        })
      } else if (manifestDigests.get(relative) !== digest) {
        errors.push({
          code: 'CHECKSUM_MISMATCH',
          path: relative,
          message: 'checksum differs from the manifest hash',
        })
      }
    }
    for (const relative of manifestDigests.keys()) {
      if (!checksums.has(relative)) {
        errors.push({
          code: 'CHECKSUM_MISSING',
          path: relative,
          message: 'manifest file has no checksum line',
        })
      }
    }
  }

  const listed = new Set(digestEntries.map((entry) => entry.path))
  let unlisted = []
  try {
    unlisted = listFilesRecursive(bundleDir)
      .map((absolute) => relativePosix(bundleDir, absolute))
      .filter((relative) => !['manifest.json', 'checksums.sha256'].includes(relative))
      .filter((relative) => !listed.has(relative))
  } catch (cause) {
    if (cause instanceof BundleError) {
      errors.push({ code: cause.code, path: 'bundle', message: cause.message })
    } else {
      throw cause
    }
  }
  for (const relative of unlisted) {
    errors.push({
      code: 'UNLISTED_FILE',
      path: relative,
      message: 'file is not covered by the manifest',
    })
  }

  let hash = null
  if (errors.length === 0) {
    try {
      hash = hashBundle(bundleDir)
    } catch (cause) {
      errors.push({
        code: 'MANIFEST_INVALID',
        path: 'manifest.json',
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }

  return { ok: errors.length === 0, errors, manifest, hash }
}

/**
 * Import a verified bundle inside the workspace.
 *
 * - refuses paths outside the workspace;
 * - verifies every hash before writing;
 * - imports new notes, skips identical duplicates;
 * - never overwrites a conflicting note: it is copied to
 *   `local/conflicts/<bundle>/notes/` and queued in `local/merge-queue.json`.
 *
 * @param {ReturnType<import('./store.js').createStore>} store
 * @param {{path: string, now?: () => (Date|number|string), cwd?: string}} options
 */
export function importBundle(store, { path: bundleInput, now = () => new Date(), cwd } = {}) {
  const empty = { imported: [], conflicts: [], skipped: [], sourceConflicts: [] }
  let bundleAbs
  try {
    bundleAbs = resolveBundleInput(store.paths, bundleInput, { cwd })
  } catch (cause) {
    return {
      ...fail(
        cause?.code ?? 'INVALID_BUNDLE_PATH',
        cause instanceof Error ? cause.message : 'invalid bundle path',
      ),
      ...empty,
    }
  }
  if (!fs.existsSync(bundleAbs) || !fs.statSync(bundleAbs).isDirectory()) {
    return { ...fail('BUNDLE_NOT_FOUND', 'bundle directory does not exist'), ...empty }
  }
  try {
    // Re-check through symlinks: a path that is lexically inside the workspace
    // must also resolve inside it.
    const realRoot = fs.realpathSync(store.paths.workspaceRoot)
    const realBundle = fs.realpathSync(bundleAbs)
    assertInside(realRoot, realBundle, { label: 'bundlePath' })
  } catch (cause) {
    return {
      ...fail(
        cause?.code === 'PATH_TRAVERSAL' ? 'PATH_TRAVERSAL' : 'INVALID_BUNDLE_PATH',
        cause instanceof Error ? cause.message : 'bundle path is not usable',
      ),
      ...empty,
    }
  }

  const verification = verifyBundle(bundleAbs)
  if (!verification.ok) {
    return {
      ok: false,
      code: 'BUNDLE_INVALID',
      errors: verification.errors,
      ...empty,
    }
  }
  const manifest = verification.manifest
  const bundleId =
    typeof manifest.bundleId === 'string' && BUNDLE_ID_RE.test(manifest.bundleId)
      ? manifest.bundleId
      : path.basename(bundleAbs).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'bundle'

  const noteFiles = manifest.files.filter(
    (entry) => entry.path.startsWith('notes/') && entry.path.endsWith('.json'),
  )
  const markdownFiles = new Map(
    manifest.files
      .filter((entry) => entry.path.startsWith('notes/') && entry.path.endsWith('.md'))
      .map((entry) => [path.basename(entry.path, '.md'), entry.path]),
  )
  const sourceFiles = manifest.files.filter(
    (entry) => entry.path.startsWith('sources/') && entry.path.endsWith('.json'),
  )
  if (noteFiles.length === 0) {
    return { ...fail('BUNDLE_EMPTY', 'bundle contains no note documents'), ...empty }
  }

  // Validate everything before the first write.
  const incomingNotes = []
  for (const entry of noteFiles) {
    const fileName = path.basename(entry.path, '.json')
    const filePath = path.resolve(bundleAbs, entry.path)
    const parsed = safeJsonRead(filePath)
    if (!parsed.ok) {
      return {
        ...fail('BUNDLE_INVALID_NOTE', `could not parse ${entry.path}: ${parsed.message}`, {
          errors: [{ code: 'NOTE_PARSE_ERROR', path: entry.path, message: parsed.message }],
        }),
        ...empty,
      }
    }
    const validation = validateNote(parsed.data)
    if (!validation.ok) {
      return {
        ...fail('BUNDLE_INVALID_NOTE', `${entry.path} does not satisfy the note contract`, {
          errors: validation.errors,
        }),
        ...empty,
      }
    }
    if (parsed.data.id !== fileName) {
      return {
        ...fail('BUNDLE_NOTE_ID_MISMATCH', `${entry.path} does not match note id ${parsed.data.id}`),
        ...empty,
      }
    }
    incomingNotes.push(parsed.data)
  }

  const incomingSources = new Map()
  for (const entry of sourceFiles) {
    const anchorId = path.basename(entry.path, '.json')
    if (!ANCHOR_ID_RE.test(anchorId)) {
      return {
        ...fail('BUNDLE_INVALID_SOURCE', `invalid source anchor id in ${entry.path}`),
        ...empty,
      }
    }
    const parsed = safeJsonRead(path.resolve(bundleAbs, entry.path))
    if (!parsed.ok) {
      return {
        ...fail('BUNDLE_INVALID_SOURCE', `could not parse ${entry.path}: ${parsed.message}`, {
          errors: [{ code: 'SOURCE_PARSE_ERROR', path: entry.path, message: parsed.message }],
        }),
        ...empty,
      }
    }
    const snapshot = parsed.data
    const credentials = assertCredentialFree(snapshot, 'source')
    if (!credentials.ok) {
      return {
        ...fail('BUNDLE_INVALID_SOURCE', `${entry.path} carries credentials`, {
          errors: [
            {
              code: 'CREDENTIAL_IN_SOURCE',
              path: entry.path,
              message: `credential-shaped field at ${credentials.path}`,
            },
          ],
        }),
        ...empty,
      }
    }
    const sourceErrors = []
    for (const channel of ['danmaku', 'comments']) {
      if (!Array.isArray(snapshot?.[channel])) continue
      snapshot[channel].forEach((row, index) => {
        if (typeof row !== 'string') {
          sourceErrors.push({
            code: 'SENDER_IDENTITY',
            path: `${entry.path}.${channel}[${index}]`,
            message: 'sender identity must be stripped before export',
          })
        }
      })
    }
    if (sourceErrors.length > 0) {
      return {
        ...fail('BUNDLE_INVALID_SOURCE', 'bundle source snapshots must be redacted text', {
          errors: sourceErrors,
        }),
        ...empty,
      }
    }
    incomingSources.set(anchorId, snapshot)
  }

  ensureLayout(store.paths)
  const conflictRoot = path.join(
    store.paths.conflictsDir,
    bundleId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'bundle',
  )
  const queueEntries = []
  const imported = []
  const skipped = []
  const conflicts = []
  const sourceConflicts = []

  const copySourceForImport = (anchorId) => {
    const snapshot = incomingSources.get(anchorId)
    if (!snapshot) return
    const existing = store.readSource(anchorId)
    if (!existing) {
      store.saveSource(snapshot)
      return
    }
    if (hashObject(existing) !== hashObject(snapshot)) {
      sourceConflicts.push({ anchorId, reason: 'SOURCE_CONFLICT', kept: 'existing' })
    }
  }

  for (const note of incomingNotes) {
    const existing = store.getNote(note.id)
    if (!existing) {
      store.saveNote(note)
      imported.push({
        noteId: note.id,
        title: note.title,
        demo: note.demo === true,
        pendingCount: Array.isArray(note.pending) ? note.pending.length : 0,
      })
      for (const anchor of Array.isArray(note.anchors) ? note.anchors : []) {
        if (isPlainObject(anchor) && typeof anchor.id === 'string') copySourceForImport(anchor.id)
      }
      continue
    }

    const existingHash = noteContentHash(existing)
    const incomingHash = noteContentHash(note)
    if (existingHash === incomingHash) {
      skipped.push({ noteId: note.id, code: 'DUPLICATE_IDENTICAL' })
      // The note is unchanged, but a missing source snapshot can still be filled in.
      for (const anchor of Array.isArray(note.anchors) ? note.anchors : []) {
        if (isPlainObject(anchor) && typeof anchor.id === 'string') copySourceForImport(anchor.id)
      }
      continue
    }

    const queueId = `merge_${sha256Hex(`${bundleId}|${note.id}|${incomingHash}`).slice(0, 20)}`
    const conflictNotePath = path.join(conflictRoot, 'notes', `${note.id}.json`)
    assertSafeWritePath(store.paths, conflictNotePath, { label: 'conflictNote' })
    safeJsonWrite(conflictNotePath, note, { pretty: true })
    const markdownEntry = markdownFiles.get(note.id)
    if (markdownEntry) {
      writeFileAtomic(
        path.join(conflictRoot, 'notes', `${note.id}.md`),
        fs.readFileSync(path.resolve(bundleAbs, markdownEntry), 'utf8'),
      )
    }
    for (const anchor of Array.isArray(note.anchors) ? note.anchors : []) {
      if (!isPlainObject(anchor) || typeof anchor.id !== 'string') continue
      const snapshot = incomingSources.get(anchor.id)
      if (!snapshot) continue
      safeJsonWrite(path.join(conflictRoot, 'sources', `${anchor.id}.json`), snapshot, {
        pretty: true,
      })
    }
    queueEntries.push({
      queueId,
      kind: 'note',
      noteId: note.id,
      title: note.title,
      bundleId,
      bundlePath: bundleAbs,
      existingHash,
      incomingHash,
      incomingPath: conflictNotePath,
      demo: note.demo === true,
      pendingCount: Array.isArray(note.pending) ? note.pending.length : 0,
      createdAt: timestamp(now()),
    })
    conflicts.push({
      noteId: note.id,
      existingId: note.id,
      incomingId: note.id,
      reason: 'CONTENT_CONFLICT',
      queueId,
      conflictPath: conflictNotePath,
      existingHash,
      incomingHash,
    })
  }

  let mergeQueuePath = null
  if (queueEntries.length > 0) {
    store.appendMergeQueue(queueEntries, { now: timestamp(now()) })
    mergeQueuePath = store.paths.mergeQueueFile
  }

  return {
    ok: true,
    bundleId,
    path: bundleAbs,
    manifest,
    hash: verification.hash,
    imported,
    skipped,
    conflicts,
    sourceConflicts,
    mergeQueuePath,
  }
}
