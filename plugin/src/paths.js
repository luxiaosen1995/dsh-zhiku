/**
 * dsh-zhiku path resolution and write-target guards.
 *
 * Workspace root = config.workspacePath, or the plugin's own data parent. The
 * library root (`dataRoot`) lives at `<workspaceRoot>/<dataDirName>` (default
 * `知库`), sits beside the code workspace instead of inside it, and is the one
 * DSH workspace the plugin registers.
 *
 * v3 layout (知库): the library root holds `kb.json` and one folder per source
 * (`B站笔记/`, `小红书笔记/`); every per-source directory below `sourceRoot`
 * belongs to the selected source. A flat v2 root (the pre-0.7 layout, still
 * readable) keeps everything directly under `dataRoot`, so `sourceRoot` simply
 * equals `dataRoot` there and nothing moves on disk.
 *
 * Every path that leaves this module has been checked to stay inside the
 * intended root; credential-shaped files are refused.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_SOURCE_ID,
  SOURCE_REGISTRY,
  getSource,
  listSources,
  normalizeSourceId,
} from './source-registry.js'

/** Library folder name under the workspace root (the registered workspace). */
export const DEFAULT_DATA_DIR_NAME = '知库'
const DSH_HOME =
  typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')
/** `<DSH_HOME>/plugin-data/dsh-zhiku` — the parent of the library root. */
export const DEFAULT_DATA_PARENT = path.join(DSH_HOME, 'plugin-data', 'dsh-zhiku')
/** Pre-0.7 data parent; only read/migrated, never written by this module. */
export const LEGACY_DATA_PARENT = path.join(DSH_HOME, 'plugin-data', 'dsh-bili-notes')
/** Pre-0.7 library folder name under `LEGACY_DATA_PARENT`. */
export const LEGACY_DATA_DIR_NAME = 'B站笔记'
const FAVORITES_DIR_NAME = '收藏夹'
// A flat (v2) root can be recognised by these top-level directories. `notes`
// and `collections` never appear in a v3 root; 收藏夹/ lives under a source.
const FLAT_LAYOUT_MARKERS = ['notes', 'collections', FAVORITES_DIR_NAME]

// Resolve the real installation path before taking its parent: a linked bundle
// is imported through the profile's node_modules symlink, so `import.meta.url`
// alone would make the workspace `<profile>/node_modules` instead of the
// folder that owns this checkout.
const PACKAGE_DIR = fs.realpathSync(path.dirname(path.dirname(fileURLToPath(import.meta.url))))
// One note-id boundary for every disk-facing helper. It is the stricter of the
// two previously duplicated rules (contracts.js used `{3,80}`, paths.js `{2,80}`);
// contracts.js still keeps its own copy until DATA-07 merges them. Every id that
// contracts accepts must also pass here, never the other way around.
export const NOTE_ID_RE = /^note_[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/
const ANCHOR_ID_RE = /^anchor_[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const COLLECTION_ID_RE = /^fav_[1-9]\d{0,19}$/
/** Template ids are lowercase slugs and become file names under templates/. */
export const TEMPLATE_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/
/** User-generated skill ids reuse the template slug semantics (N-02). */
export const SKILL_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/
// Snapshot capture folders use a UTC `YYYYMMDD-HHmmss` stamp so lexical order
// is chronological order.
const SNAPSHOT_STAMP_RE = /^\d{8}-\d{6}$/
const HISTORY_STAMP_RE = /^\d{8}-\d{6}(?:-\d{1,3})?$/

const CREDENTIAL_BASENAMES = Object.freeze([
  /^\.?env(\..*)?$/i,
  /^cookies?\.(json|txt)$/i,
  /^cookies?$/i,
  /^sessdata.*$/i,
  /^bili_jct.*$/i,
  /^buvid.*$/i,
  /^credentials?\.(json|txt|ya?ml)$/i,
  /^auth\.json$/i,
  /^tokens?\.json$/i,
  /^secrets?\.(json|txt|ya?ml)$/i,
  /^password.*$/i,
  /^ac_time_value.*$/i,
])

export class PathError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'PathError'
    this.code = code
    this.details = details
  }
}

/** True when `target` is `root` or lives below it (lexical check). */
export function isWithin(root, target) {
  const rootAbs = path.resolve(root)
  const targetAbs = path.resolve(target)
  const relative = path.relative(rootAbs, targetAbs)
  if (relative === '') return true
  return !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
}

/**
 * Assert a path stays inside a root. Throws PathError('PATH_TRAVERSAL').
 */
export function assertInside(root, target, { label = 'path' } = {}) {
  if (typeof target !== 'string' || target.includes('\0')) {
    throw new PathError('INVALID_PATH', `${label} must be a path without NUL bytes`)
  }
  if (!isWithin(root, target)) {
    throw new PathError('PATH_TRAVERSAL', `${label} escapes ${path.resolve(root)}`)
  }
  return path.resolve(target)
}

/**
 * Resolve the workspace root from config or the installed package location.
 *
 * The default data parent is the plugin's own DSH data directory
 * (`<DSH_HOME>/plugin-data/dsh-zhiku`), so the notebook workspace is not
 * nested under the code checkout and survives plugin updates. A configured
 * `workspacePath` overrides it.
 */
export function resolveWorkspaceRoot({
  workspacePath,
  packageDir = PACKAGE_DIR,
  cwd = process.cwd(),
} = {}) {
  if (typeof workspacePath === 'string' && workspacePath.trim().length > 0) {
    const raw = workspacePath.trim()
    if (raw.includes('\0')) {
      throw new PathError('INVALID_PATH', 'workspacePath contains a NUL byte')
    }
    return path.resolve(cwd, raw)
  }
  if (typeof packageDir !== 'string' || packageDir.length === 0) {
    throw new PathError('PACKAGE_DIR_REQUIRED', 'packageDir is required when workspacePath is empty')
  }
  return DEFAULT_DATA_PARENT
}

/** Validate the per-workspace data directory name (a single path segment). */
export function validateDataDirName(name = DEFAULT_DATA_DIR_NAME) {
  const value = name === undefined || name === null || name === '' ? DEFAULT_DATA_DIR_NAME : String(name).trim()
  if (
    value.length === 0 ||
    value.length > 64 ||
    value === '.' ||
    value === '..' ||
    value.startsWith('.') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0') ||
    path.isAbsolute(value)
  ) {
    throw new PathError(
      'INVALID_DATA_DIR_NAME',
      'dataDirName must be a single directory name such as 知库',
    )
  }
  return value
}

/**
 * Resolve every path the host half needs.
 *
 * @param {{workspacePath?: string, dataDirName?: string, sourceId?: string}} [config]
 * @param {{packageDir?: string, cwd?: string}} [options]
 */
export function resolvePaths(config = {}, options = {}) {
  const { packageDir = PACKAGE_DIR, cwd = process.cwd() } = options
  const workspaceRoot = resolveWorkspaceRoot({
    workspacePath: config?.workspacePath,
    packageDir,
    cwd,
  })
  const dataDirName = validateDataDirName(config?.dataDirName)
  const dataRoot = path.join(workspaceRoot, dataDirName)
  assertInside(workspaceRoot, dataRoot, { label: 'dataRoot' })
  const configuredRoot = typeof config?.workspacePath === 'string' && config.workspacePath.trim()
  const installRoot = path.dirname(path.resolve(cwd, packageDir))
  const projectRoot = configuredRoot ? workspaceRoot : installRoot
  const legacyDataRoots = configuredRoot
    ? []
    : Array.from(new Set([
        path.join(path.dirname(installRoot), 'bili-notes'),
        path.join(installRoot, 'bili-notes'),
        path.join(installRoot, LEGACY_DATA_DIR_NAME),
      ])).filter((item) => path.resolve(item) !== path.resolve(dataRoot))
  const legacyDataRoot = legacyDataRoots[0] || ''
  const legacyRetireRoots = configuredRoot
    ? []
    : Array.from(new Set([
        path.join(LEGACY_DATA_PARENT, LEGACY_DATA_DIR_NAME),
        ...legacyDataRoots,
      ])).filter((item) => path.resolve(item) !== path.resolve(dataRoot))

  // Layout probe. A v3 root owns one folder per registered source; anything
  // else stays flat (v2), which is what every pre-0.7 root and every empty
  // temp directory looks like. `layout` is exposed so callers (apply(),
  // migration tooling, tests) never have to re-derive it.
  const layoutInfo = detectDataLayout(dataRoot)
  const requestedSourceId = normalizeSourceId(config?.sourceId) ?? DEFAULT_SOURCE_ID
  const sourceRoot = layoutInfo.layout === 'v3'
    ? path.join(dataRoot, (getSource(requestedSourceId) ?? getSource(DEFAULT_SOURCE_ID)).dir)
    : dataRoot

  const sourceLayout = sourcePathsAt(dataRoot, sourceRoot)

  return {
    workspaceRoot,
    projectRoot,
    legacyDataRoot,
    legacyDataRoots,
    legacyRetireRoots,
    dataParent: workspaceRoot,
    packageDir: path.resolve(cwd, packageDir),
    dataDirName,
    dataRoot,
    layout: layoutInfo.layout,
    hasLayoutData: layoutInfo.hasData,
    // The source this resolution was asked for (canonical id) and its folder.
    sourceId: requestedSourceId,
    sourceRoot,
    sourcesRoot: dataRoot,
    sourcesRegistry: layoutInfo.sourcesRegistry,
    ...sourceLayout,
    // The whole-library index stays at the library root, not under a source.
    kbFile: path.join(dataRoot, 'kb.json'),
  }
}

/**
 * Every per-source directory for one `sourceRoot`. Kept in one place so
 * `resolvePaths()` and `resolveSourcePaths()` cannot drift apart.
 */
function sourcePathsAt(dataRoot, sourceRoot) {
  const notesDir = path.join(sourceRoot, 'notes')
  const sourcesDir = path.join(sourceRoot, 'sources')
  const snapshotsDir = path.join(sourceRoot, 'snapshots')
  const collectionsDir = path.join(sourceRoot, 'collections')
  const mediaDir = path.join(sourceRoot, 'media')
  const localDir = path.join(sourceRoot, 'local')
  const bundlesDir = path.join(sourceRoot, 'bundles')
  const conflictsDir = path.join(localDir, 'conflicts')
  const templatesDir = path.join(sourceRoot, 'templates')
  const templatesHistoryDir = path.join(templatesDir, '.history')
  const skillsDir = path.join(sourceRoot, 'skills')
  const skillsHistoryDir = path.join(skillsDir, '.history')
  const conventionsFile = path.join(localDir, 'conventions.md')
  const conventionsHistoryDir = path.join(localDir, 'conventions.history')
  const catalogFile = path.join(localDir, 'catalog.json')

  return {
    dataRoot,
    sourceRoot,
    favoritesDir: path.join(sourceRoot, FAVORITES_DIR_NAME),
    notesDir,
    sourcesDir,
    snapshotsDir,
    templatesDir,
    templatesHistoryDir,
    skillsDir,
    skillsHistoryDir,
    conventionsFile,
    conventionsHistoryDir,
    catalogFile,
    collectionsDir,
    mediaDir,
    localDir,
    bundlesDir,
    conflictsDir,
    sourceManifestFile: path.join(sourceRoot, 'source.json'),
    templatesLogFile: path.join(localDir, 'templates.log'),
    accountJournalFile: path.join(localDir, 'account-journal.ndjson'),
    accountBatchesFile: path.join(localDir, 'account-batches.json'),
    tasksFile: path.join(localDir, 'tasks.json'),
    gatesFile: path.join(localDir, 'gates.json'),
    writeGrantsFile: path.join(localDir, 'account-write-grants.json'),
    autoSyncStateFile: path.join(localDir, 'collection-autosync.json'),
    accountFile: path.join(localDir, 'account.json'),
    accountProfilesFile: path.join(localDir, 'account-profiles.json'),
    mergeQueueFile: path.join(localDir, 'merge-queue.json'),
    watchRulesFile: path.join(localDir, 'watch-rules.json'),
    watchStateFile: path.join(localDir, 'watch-state.json'),
  }
}

/**
 * The same resolved `paths` moved onto one source's folder (v3), or the same
 * object when the id is already the resolved source. Returns null when the
 * source is unknown or unavailable (xhs has no root, so it must not silently
 * fall back to the Bilibili folder).
 *
 * @param {object} paths a `resolvePaths()` result
 * @param {string} [sourceId]
 * @returns {object|null}
 */
export function resolveSourcePaths(paths, sourceId) {
  if (!paths || typeof paths !== 'object') return null
  const id = normalizeSourceId(sourceId)
  if (!id) return null
  const entry =
    paths.sourcesRegistry && typeof paths.sourcesRegistry === 'object'
      ? paths.sourcesRegistry[id]
      : null
  if (!entry || entry.available !== true || typeof entry.root !== 'string' || !entry.root) return null
  const sourceRoot = path.resolve(entry.root)
  const same = path.resolve(paths.sourceRoot ?? paths.dataRoot) === sourceRoot
  if (same) return { ...paths, sourceId: id }
  return { ...paths, ...sourcePathsAt(paths.dataRoot, sourceRoot), sourceId: id }
}

/**
 * Probe one library root: `v3` when it owns per-source folders, `v2` (flat)
 * otherwise. `hasData` says whether anything that looks like knowledge lives
 * there — used by `apply()` so a new install may build the v3 skeleton while a
 * root with real files is never touched.
 *
 * @param {string} dataRoot
 * @returns {{layout: 'v2'|'v3', layoutVersion: number, sourceDirs: string[],
 *   flatMarkers: string[], hasData: boolean, empty: boolean,
 *   sourcesRegistry: Record<string, object>}}
 */
export function detectDataLayout(dataRoot) {
  const root = String(dataRoot ?? '')
  const sourceDirs = SOURCE_REGISTRY
    .map((def) => def.dir)
    .filter((dir) => typeof dir === 'string' && dir && isDirectory(path.join(root, dir)))
  const flatMarkers = FLAT_LAYOUT_MARKERS.filter((name) => isDirectory(path.join(root, name)))
  const layout = sourceDirs.length > 0 ? 'v3' : 'v2'
  const hasData = layout === 'v3'
    ? sourceDirs.some((dir) => directoryHasEntries(path.join(root, dir)))
    : flatMarkers.length > 0 || fs.existsSync(path.join(root, 'kb.json'))
  const sourcesRegistry = {}
  for (const def of listSources()) {
    sourcesRegistry[def.id] = {
      id: def.id,
      name: def.title,
      title: def.title,
      dir: def.dir,
      entry: def.entry,
      aliases: [...def.aliases],
      available: def.available === true,
      idPrefix: def.idPrefix,
      kind: def.kind,
      // A flat root already is the (only) source folder; a v3 root gives each
      // source its own subfolder. An unavailable source never gets a root.
      root:
        def.available !== true
          ? null
          : layout === 'v3'
            ? path.join(root, def.dir)
            : root,
    }
  }
  return {
    layout,
    layoutVersion: layout === 'v3' ? 3 : 2,
    sourceDirs,
    flatMarkers,
    hasData,
    empty: layout === 'v2' && !hasData,
    sourcesRegistry,
  }
}


/**
 * True only when a legacy library root holds at least one real file.
 *
 * Old builds left empty flat skeletons (notes/, sources/, ...) inside
 * node_modules or beside the checkout. Those directories still match
 * detectDataLayout().hasData because it probes marker directories, but they
 * are not a library waiting to be migrated. Treating them as pending data on a
 * genuinely empty install blocked the v3 skeleton and produced a flat v2 root.
 * Real legacy data (any file under a recognised library root) still counts and
 * keeps the existing conservative migration-pending behaviour.
 */
export function legacyRootHasContent(root) {
  const base = String(root ?? '')
  if (!base) return false
  try {
    if (!fs.statSync(base).isDirectory()) return false
  } catch {
    return false
  }
  if (!detectDataLayout(base).hasData) return false
  const stack = [base]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isFile()) return true
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(path.join(dir, entry.name))
    }
  }
  return false
}

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function directoryHasEntries(candidate) {
  try {
    return fs.readdirSync(candidate).length > 0
  } catch {
    return false
  }
}

/** A stable, filesystem-safe folder name for one favourite. Titles are what the
 *  user reads, so they own the folder name; the favourite id is the fallback for
 *  a title that sanitises to nothing. */
export function collectionFolderName(collection) {
  const title = typeof collection?.title === 'string' ? collection.title.trim() : ''
  const safe = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48)
  if (safe) return safe
  const id = typeof collection?.id === 'string' ? collection.id.replace(/[^A-Za-z0-9_-]/g, '') : ''
  return id || 'collection'
}

/** A recorded directory name is one safe path segment: no separators, no NUL,
 *  no `..`, no leading dot and no credential-shaped name. */
function isSafeCollectionDirName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 80 &&
    name === name.trim() &&
    name !== '.' &&
    name !== '..' &&
    !name.startsWith('.') &&
    !name.includes('..') &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0') &&
    !/[\u0000-\u001f]/.test(name) &&
    !isCredentialLikePath(name)
  )
}

/** Stable directory name for a favourite: the recorded `local.dirName`, else
 *  the collection id, else the legacy title-based folder name. */
export function stableCollectionDirName(collection) {
  const recorded = typeof collection?.local?.dirName === 'string' ? collection.local.dirName.trim() : ''
  if (recorded && isSafeCollectionDirName(recorded)) return recorded
  const id = typeof collection?.id === 'string' ? collection.id.trim() : ''
  if (id && isSafeCollectionDirName(id)) return id
  return collectionFolderName(collection)
}

/** `收藏夹/<stableDir>`: where new mirrors and conversations should live. */
export function stableCollectionDir(paths, collection) {
  const dirName = stableCollectionDirName(collection)
  const base = paths.favoritesDir || path.join(paths.sourceRoot ?? paths.dataRoot, FAVORITES_DIR_NAME)
  return assertSafeWritePath(paths, path.join(base, dirName), { label: 'stableCollectionDir' })
}

/** The favourite's own folder under 收藏夹/. A favourite conversation is bound
 *  to this path so it can read and write the files in it. A recorded
 *  `local.dirName` wins; otherwise the legacy title-derived folder name is kept
 *  so existing bindings never move. */
export function collectionDirFor(paths, collection) {
  const base = paths.favoritesDir || path.join(paths.sourceRoot ?? paths.dataRoot, FAVORITES_DIR_NAME)
  const recorded = typeof collection?.local?.dirName === 'string' ? collection.local.dirName.trim() : ''
  if (recorded && isSafeCollectionDirName(recorded)) {
    return path.join(base, recorded)
  }
  return path.join(base, collectionFolderName(collection))
}

/** Make sure the favourite's folder exists and mirrors its index. Runs on every
 *  bootstrap: the canonical index stays in collections/<id>.json, the folder copy
 *  is what a favourite conversation reads and edits. */
export function mirrorCollectionIndex(paths, collection) {
  const dir = collectionDirFor(paths, collection)
  fs.mkdirSync(dir, { recursive: true })
  const id = typeof collection?.id === 'string' ? collection.id : ''
  const source = id ? path.join(paths.collectionsDir, `${id}.json`) : ''
  const target = path.join(dir, 'index.json')
  try {
    if (source && fs.existsSync(source)) {
      fs.copyFileSync(source, target)
      return dir
    }
  } catch {
    // Fall through to the summary form; a locked index must not break boot.
  }
  try {
    fs.writeFileSync(
      target,
      `${JSON.stringify(
        {
          v: 1,
          id: id || null,
          title: typeof collection?.title === 'string' ? collection.title : '',
          entries: Number.isFinite(collection?.count) ? collection.count : null,
          notes: Number.isFinite(collection?.noteCount) ? collection.noteCount : null,
          updatedAt: typeof collection?.updatedAt === 'string' ? collection.updatedAt : null,
          source: source ? path.relative(dir, source).replace(/\\/g, '/') : null,
        },
        null,
        2,
      )}\n`,
    )
  } catch {
    // Read-only media still leaves the folder for the conversation to use.
  }
  return dir
}

/** Create the data layout. Safe to call repeatedly. In a v3 root this creates
 *  the library root plus the per-source folders of the resolved source. */
export function ensureLayout(paths) {
  const directories = [
    paths.dataRoot,
    paths.sourceRoot,
    paths.notesDir,
    paths.sourcesDir,
    paths.snapshotsDir,
    paths.templatesDir,
    paths.templatesHistoryDir,
    paths.skillsDir,
    paths.skillsHistoryDir,
    paths.conventionsHistoryDir,
    paths.collectionsDir,
    paths.mediaDir,
    paths.localDir,
    paths.bundlesDir,
    paths.conflictsDir,
  ]
  for (const directory of directories) {
    if (typeof directory !== 'string' || !directory) continue
    fs.mkdirSync(directory, { recursive: true })
  }
  return paths
}

/** True when a filename looks like a stored credential; the value is never read. */
export function isCredentialLikePath(filePath) {
  const base = path.basename(String(filePath)).toLowerCase()
  return CREDENTIAL_BASENAMES.some((pattern) => pattern.test(base))
}

function assertNoSymlinkEscape(root, target) {
  let rootReal
  try {
    rootReal = fs.realpathSync(root)
  } catch (cause) {
    if (cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')) return
    throw cause
  }
  let probe = path.resolve(target)
  for (let depth = 0; depth < 512; depth += 1) {
    if (fs.existsSync(probe)) {
      const real = fs.realpathSync(probe)
      const relative = path.relative(rootReal, real)
      if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
        throw new PathError('PATH_ESCAPE', 'resolved path escapes the data root through a symlink')
      }
      return
    }
    const parent = path.dirname(probe)
    if (parent === probe) return
    probe = parent
  }
}

/**
 * Resolve and validate a write target inside the data root.
 * Rejects traversal, symlink escapes, `.git` internals and credential files.
 */
export function assertSafeWritePath(paths, target, { label = 'path' } = {}) {
  // Relative targets are relative to the resolved source folder (the library
  // root itself on a flat v2 layout); absolute targets are taken as given but
  // still have to stay inside the library root.
  const base =
    typeof paths.sourceRoot === 'string' && paths.sourceRoot ? paths.sourceRoot : paths.dataRoot
  const absolute = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(base, target)
  assertInside(paths.dataRoot, absolute, { label })
  if (isCredentialLikePath(absolute)) {
    throw new PathError(
      'CREDENTIAL_PATH',
      `${label}: credentials are never written by this plugin (${path.basename(absolute)})`,
    )
  }
  const segments = path.relative(paths.dataRoot, absolute).split(path.sep)
  if (segments.some((segment) => segment.toLowerCase() === '.git')) {
    throw new PathError('FORBIDDEN_PATH', `${label} must not write inside .git`)
  }
  assertNoSymlinkEscape(paths.dataRoot, absolute)
  return absolute
}

/** Resolve a path inside the data root; does not check write-specific rules. */
export function resolveDataPath(paths, ...segments) {
  const joined = path.resolve(paths.dataRoot, ...segments.map(String))
  return assertInside(paths.dataRoot, joined, { label: 'dataPath' })
}

/** Path relative to the data root using forward slashes (for manifests). */
export function dataRelative(paths, absolute) {
  return path.relative(paths.dataRoot, absolute).split(path.sep).join('/')
}

/** Favourite folders that hold notes, newest layout first. */
export function favouriteNoteDirs(paths) {
  const dirs = []
  const base = paths.favoritesDir || path.join(paths.sourceRoot ?? paths.dataRoot, FAVORITES_DIR_NAME)
  try {
    // Stable order so duplicate layouts resolve the same way on every host.
    for (const name of fs.readdirSync(base).sort()) {
      const dir = path.join(base, name, 'notes')
      if (fs.existsSync(dir)) dirs.push(dir)
    }
  } catch {
    return dirs
  }
  return dirs
}

/** Reject anything that is not a canonical note id before touching the disk. */
export function assertNoteId(id) {
  if (typeof id !== 'string' || !NOTE_ID_RE.test(id)) {
    throw new PathError('INVALID_NOTE_ID', 'note id must look like note_<stamp>_<suffix>')
  }
  return id
}

export function noteFile(paths, id, collection) {
  assertNoteId(id)
  const base = collection && (collection.title || collection.id)
    ? path.join(collectionDirFor(paths, collection), 'notes')
    : paths.notesDir
  return assertSafeWritePath(paths, path.join(base, `${id}.json`), { label: 'noteFile' })
}

export function noteMarkdownFile(paths, id, collection) {
  assertNoteId(id)
  const base = collection && (collection.title || collection.id)
    ? path.join(collectionDirFor(paths, collection), 'notes')
    : paths.notesDir
  return assertSafeWritePath(paths, path.join(base, `${id}.md`), { label: 'noteMarkdownFile' })
}

/** Every existing copy of a note: favourite folders first, then the shared
 *  directory. Used for reads and for deleting whichever copy exists. The id is
 *  validated before any filesystem probe, and hits are resolved through
 *  `realpath` so a symlinked note cannot be read or deleted outside `dataRoot`. */
export function findNoteFiles(paths, id) {
  assertNoteId(id)
  const dirs = [...favouriteNoteDirs(paths), paths.notesDir]
  for (const dir of dirs) {
    const json = path.join(dir, `${id}.json`)
    if (!fs.existsSync(json)) continue
    assertNoSymlinkEscape(paths.dataRoot, json)
    const markdown = path.join(dir, `${id}.md`)
    if (fs.existsSync(markdown)) assertNoSymlinkEscape(paths.dataRoot, markdown)
    return { json, markdown, dir }
  }
  return null
}

export function sourceFile(paths, anchorId) {
  if (typeof anchorId !== 'string' || !ANCHOR_ID_RE.test(anchorId)) {
    throw new PathError('INVALID_ANCHOR_ID', 'anchor id must look like anchor_1')
  }
  return assertSafeWritePath(paths, path.join(paths.sourcesDir, `${anchorId}.json`), {
    label: 'sourceFile',
  })
}

export function snapshotDir(paths, bvid) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    throw new PathError('INVALID_BVID', 'bvid must look like BV + 10 chars')
  }
  return assertSafeWritePath(paths, path.join(paths.snapshotsDir, bvid), { label: 'snapshotDir' })
}

/** Reject anything but a template slug before touching templates/. */
export function assertTemplateId(id) {
  if (typeof id !== 'string' || !TEMPLATE_ID_RE.test(id)) {
    throw new PathError(
      'INVALID_TEMPLATE_ID',
      'template id must be a lowercase slug such as recipe (max 40 chars)',
    )
  }
  return id
}

/** `templates/<id>.json` */
export function templateFile(paths, id) {
  assertTemplateId(id)
  return assertSafeWritePath(paths, path.join(paths.templatesDir, `${id}.json`), {
    label: 'templateFile',
  })
}

/** `templates/<id>.prompt.md` */
export function templatePromptFile(paths, id) {
  assertTemplateId(id)
  return assertSafeWritePath(paths, path.join(paths.templatesDir, `${id}.prompt.md`), {
    label: 'templatePromptFile',
  })
}

/** `templates/.history/<id>-<stamp>.json|md` (overwrite backups). */
export function templateHistoryFile(paths, id, stamp, ext = 'json') {
  assertTemplateId(id)
  const extension = ext === 'md' ? 'md' : 'json'
  if (typeof stamp !== 'string' || !HISTORY_STAMP_RE.test(stamp)) {
    throw new PathError('INVALID_HISTORY_STAMP', 'history stamp must look like YYYYMMDD-HHmmss')
  }
  return assertSafeWritePath(
    paths,
    path.join(paths.templatesHistoryDir, `${id}-${stamp}.${extension}`),
    { label: 'templateHistoryFile' },
  )
}

/** Reject anything but a lowercase skill slug before touching skills/ (N-02). */
export function assertSkillId(id) {
  if (typeof id !== 'string' || !SKILL_ID_RE.test(id)) {
    throw new PathError(
      'INVALID_SKILL_ID',
      'skill id must be a lowercase slug such as my-flow (max 40 chars)',
    )
  }
  return id
}

/** `skills/<id>/SKILL.md` — user generated skill body and frontmatter. */
export function skillFile(paths, id) {
  assertSkillId(id)
  return assertSafeWritePath(paths, path.join(paths.skillsDir ?? path.join(paths.dataRoot, 'skills'), id, 'SKILL.md'), {
    label: 'skillFile',
  })
}

/** `skills/.history/<id>-<stamp>.md` — one backup per overwrite/delete. */
export function skillHistoryFile(paths, id, stamp) {
  assertSkillId(id)
  if (typeof stamp !== 'string' || !HISTORY_STAMP_RE.test(stamp)) {
    throw new PathError('INVALID_HISTORY_STAMP', 'history stamp must look like YYYYMMDD-HHmmss')
  }
  const dir = paths.skillsHistoryDir ?? path.join(paths.dataRoot, 'skills', '.history')
  return assertSafeWritePath(paths, path.join(dir, `${id}-${stamp}.md`), {
    label: 'skillHistoryFile',
  })
}

/** `local/conventions.md` — the only runtime-conventions write target (N-01). */
export function conventionsFile(paths) {
  return assertSafeWritePath(paths, paths.conventionsFile ?? path.join(paths.localDir, 'conventions.md'), {
    label: 'conventionsFile',
  })
}

/** True for a directory stamp (`YYYYMMDD-HHmmss`, UTC). */
export function isSnapshotStamp(value) {
  return typeof value === 'string' && SNAPSHOT_STAMP_RE.test(value)
}

/** Convert an ISO timestamp (or Date / millis / existing stamp) into the safe
 *  UTC directory stamp `YYYYMMDD-HHmmss`. Throws PathError on bad input. */
export function snapshotCaptureStamp(capturedAt) {
  if (isSnapshotStamp(capturedAt)) return capturedAt
  let date = null
  if (capturedAt instanceof Date) date = capturedAt
  else if (typeof capturedAt === 'number' && Number.isFinite(capturedAt)) date = new Date(capturedAt)
  else if (typeof capturedAt === 'string' && capturedAt.trim().length > 0) date = new Date(capturedAt)
  if (!date || Number.isNaN(date.getTime())) {
    throw new PathError('INVALID_CAPTURED_AT', 'capturedAt must be an ISO timestamp')
  }
  return formatUtcStamp(date)
}

/** `YYYYMMDD-HHmmss` in UTC for a Date. */
function formatUtcStamp(date) {
  const iso = date.toISOString()
  return (
    iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + '-' +
    iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19)
  )
}

function assertSnapshotPage(p) {
  if (p === undefined || p === null) return 1
  if (!Number.isSafeInteger(p) || p < 1 || p > 99999) {
    throw new PathError('INVALID_SNAPSHOT_PAGE', 'snapshot page p must be a positive integer')
  }
  return p
}

/** `snapshots/<bvid>/p<p>/` */
export function snapshotPageDir(paths, bvid, p = 1) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    throw new PathError('INVALID_BVID', 'bvid must look like BV + 10 chars')
  }
  const page = assertSnapshotPage(p)
  return assertInside(paths.snapshotsDir, path.join(paths.snapshotsDir, bvid, `p${page}`), {
    label: 'snapshotPageDir',
  })
}

/** `snapshots/<bvid>/p<p>/<YYMMDD-HHmmss>/` — one capture, one directory. */
export function snapshotCaptureDir(paths, bvid, p = 1, capturedAt) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    throw new PathError('INVALID_BVID', 'bvid must look like BV + 10 chars')
  }
  const page = assertSnapshotPage(p)
  const stamp = snapshotCaptureStamp(capturedAt)
  return assertSafeWritePath(
    paths,
    path.join(paths.snapshotsDir, bvid, `p${page}`, stamp),
    { label: 'snapshotCaptureDir' },
  )
}

/** Every file path inside one capture directory (all inside snapshotsDir). */
export function snapshotCaptureFiles(paths, bvid, p = 1, capturedAt) {
  const dir = snapshotCaptureDir(paths, bvid, p, capturedAt)
  const mediaDir = path.join(dir, 'media')
  const videoDir = path.join(dir, 'video')
  return {
    dir,
    page: path.join(dir, 'page.html'),
    meta: path.join(dir, 'meta.json'),
    subtitles: path.join(dir, 'subtitles.json'),
    danmaku: path.join(dir, 'danmaku.ndjson.gz'),
    hotComments: path.join(dir, 'hot-comments.json'),
    manifest: path.join(dir, 'manifest.json'),
    cover: path.join(mediaDir, 'cover.jpg'),
    videoBackup: path.join(videoDir, 'backup-480p.mp4'),
    videoDir,
    mediaDir,
  }
}

/**
 * Path of one collection index file. Collection ids come only from the numeric
 * Bilibili favourite media id (`fav_<digits>`); titles are never path segments.
 */
export function collectionFile(paths, id) {
  if (
    typeof id !== 'string' ||
    !COLLECTION_ID_RE.test(id) ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('\0')
  ) {
    throw new PathError('INVALID_COLLECTION_ID', 'collection id must look like fav_<digits>')
  }
  return assertSafeWritePath(paths, path.join(paths.collectionsDir, `${id}.json`), {
    label: 'collectionFile',
  })
}

/**
 * Cache directory for one video's media (`media/<bvid>/`). The BVID shape is
 * checked explicitly and traversal is impossible: the result stays in mediaDir.
 */
export function mediaDirFor(paths, bvid, collection) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) {
    throw new PathError('INVALID_BVID', 'bvid must look like BV + 10 chars')
  }
  if (bvid.includes('/') || bvid.includes('\\') || bvid.includes('\0') || bvid === '.' || bvid === '..') {
    throw new PathError('PATH_TRAVERSAL', 'bvid must be a single path segment')
  }
  // With a favourite, the video's cache lives in that favourite's folder so the
  // conversation working there owns the bytes. Without one it stays in the
  // shared media/ directory (the knowledge base and the umbrella scope).
  const base = collection && (collection.title || collection.id)
    ? collectionMediaDir(paths, collection)
    : paths.mediaDir
  return assertSafeWritePath(paths, path.join(base, bvid), { label: 'mediaDirFor' })
}

/** The `media/` directory inside one favourite's folder. */
export function collectionMediaDir(paths, collection) {
  return path.join(collectionDirFor(paths, collection), 'media')
}

/** Where an already cached video lives. Favourite folders are searched first so
 *  a video that moved into its owning favourite is still found; the legacy
 *  shared media/ directory stays readable. */
export function findMediaDir(paths, bvid) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid) || bvid.includes('/') || bvid.includes('\\')) return ''
  const legacy = path.join(paths.mediaDir, bvid)
  if (fs.existsSync(legacy)) return legacy
  try {
    for (const name of fs.readdirSync(paths.favoritesDir)) {
      const candidate = path.join(paths.favoritesDir, name, 'media', bvid)
      if (fs.existsSync(candidate)) return candidate
    }
  } catch {
    return ''
  }
  return ''
}

export function bundlePath(paths, bundleId) {
  if (
    typeof bundleId !== 'string' ||
    !BUNDLE_ID_RE.test(bundleId) ||
    bundleId === '.' ||
    bundleId === '..'
  ) {
    throw new PathError('INVALID_BUNDLE_ID', 'bundleId must be 1-80 safe filename characters')
  }
  return assertSafeWritePath(paths, path.join(paths.bundlesDir, bundleId), { label: 'bundlePath' })
}

/** Validate a bundle input path: it must live inside the workspace. */
export function resolveBundleInput(paths, input, { cwd = process.cwd() } = {}) {
  if (typeof input !== 'string' || input.trim().length === 0 || input.includes('\0')) {
    throw new PathError('INVALID_BUNDLE_PATH', 'bundle path must be a non-empty path string')
  }
  const absolute = path.isAbsolute(input.trim())
    ? path.resolve(input.trim())
    : path.resolve(cwd, input.trim())
  return assertInside(paths.workspaceRoot, absolute, { label: 'bundlePath' })
}
