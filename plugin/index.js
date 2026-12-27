/**
 * dsh-zhiku host entry.
 *
 * Registers the three model-facing tools, the panel's exact HTTP route and the
 * workspace, then leaves the local knowledge layout to be created lazily by the
 * first tool call or panel bootstrap.
 *
 * The module imports Node built-ins and local `src/` files only. Host services
 * are reached through `ctx.get(...)` so the same code runs in the desktop and
 * web profiles.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_DATA_PARENT,
  collectionDirFor,
  detectDataLayout,
  legacyRootHasContent,
  resolvePaths,
  validateDataDirName,
} from './src/paths.js'
import { listSources } from './src/source-registry.js'
import { createStore } from './src/store.js'
import { createNoteLifecycle } from './src/note-lifecycle.js'
import { createOrchestrator } from './src/orchestrator.js'
import { createAccount } from './src/account.js'
import { createAccountSessions, positiveMid } from './src/account-sessions.js'
import { createAccountLocalCleanup } from './src/account-local-cleanup.js'
import { createWatch, isWatchFolderSelected } from './src/watch.js'
import { createCollectionAutoSync } from './src/collection-autosync.js'
import { createSnapshotCollector } from './src/snapshot-collect.js'
import { registerTools } from './src/tools.js'
import { registerHttpRoute, API_PATH, VIDEO_PATH, VIDEO_DIRECT_PATH } from './src/http.js'
import { mergeEditorialConfig } from './src/editorial.js'
import { versionsSettingsOf } from './src/versions.js'
import { safeJsonRead, safeJsonWrite } from './src/contracts.js'
import { createLocalSpeechEngine, ensureSystemCertificateTrust } from './src/asr-models.js'
import { createSpeechHub } from './src/speech-hub.js'

export const name = 'zhiku'
export const inject = ['tools', 'workspaceRegistry']

/**
 * Last successfully applied integration state. `apply()` must not return this
 * object: Cordis treats a resolved apply result as a disposer and rejects a
 * non-function value, which would keep the plugin from activating.
 */
let lastState = null

/** Read-only handle for tests; production activation never depends on it. */
export function getLastState() {
  return lastState
}

function getService(ctx, serviceName) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(serviceName) ?? undefined
  } catch {
    return undefined
  }
}

function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause ?? 'unknown error')
}

function errorCode(cause) {
  return typeof cause?.code === 'string' && cause.code ? cause.code : 'PLUGIN_ERROR'
}

/**
 * Host config rows may still carry the pre-0.7 entry id and package name while
 * the profile is being switched over. Accept both spellings so "保存位置" and
 * "保存设置" keep finding the row during the transition.
 */
const OWN_CONFIG_ENTRY_IDS = Object.freeze(['zhiku', 'bili-notes'])
const OWN_CONFIG_PACKAGE_NAMES = Object.freeze(['dsh-zhiku', 'dsh-bili-notes'])
function isOwnConfigEntry(candidate) {
  const id = candidate?.options?.id
  const packageName = candidate?.options?.name
  return OWN_CONFIG_ENTRY_IDS.includes(id) || OWN_CONFIG_PACKAGE_NAMES.includes(packageName)
}

/**
 * Earlier builds registered the package parent (`…/node_modules`) as
 * “B站笔记”. That workspace is not the knowledge folder and cannot be reused:
 * the registry is keyed by canonical path, so leaving it behind would publish
 * a second, unrelated workspace with the same title. Only that exact mistake
 * is retired; any other same-titled workspace is left alone.
 *
 * 0.6 and earlier also registered the old library folder
 * (`…/plugin-data/dsh-bili-notes/B站笔记`) plus one workspace per favourite
 * (`…/收藏夹/<name>`). After the move to 知库 those paths are gone, so every
 * registration below one of those roots is retired regardless of its title —
 * a favourite workspace is titled with the folder name, not "知库".
 */
function isWithinOrEqual(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  if (relative === '') return true
  return !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
}

function legacyWorkspaceRows(workspaces, workspaceTitle, dataRoot, legacyPaths = [], legacyRoots = []) {
  const target = path.resolve(dataRoot)
  const oldRoots = new Set(legacyPaths.filter(Boolean).map((item) => path.resolve(item)))
  const retiredRoots = (Array.isArray(legacyRoots) ? legacyRoots : [])
    .filter(Boolean)
    .map((item) => path.resolve(item))
  return (Array.isArray(workspaces) ? workspaces : []).filter((workspace) => {
    if (!workspace || typeof workspace.path !== 'string' || !workspace.path) return false
    const workspacePath = path.resolve(workspace.path)
    if (workspacePath === target) return false
    if (retiredRoots.some((root) => isWithinOrEqual(root, workspacePath))) return true
    if (workspace.title !== workspaceTitle) return false
    return oldRoots.has(workspacePath) || path.basename(workspacePath).toLowerCase() === 'node_modules'
  })
}

async function retireLegacyWorkspaces(
  registry,
  workspaceTitle,
  dataRoot,
  legacyPaths = [],
  legacyRoots = [],
) {
  if (!registry || typeof registry.list !== 'function' || typeof registry.delete !== 'function') return null
  let rows = []
  try {
    rows = legacyWorkspaceRows(registry.list(), workspaceTitle, dataRoot, legacyPaths, legacyRoots)
  } catch {
    return []
  }
  const retired = []
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !row.id) continue
    try {
      await registry.delete(row.id)
      retired.push({ id: row.id, path: row.path })
    } catch {
      // A registry that refuses one id must not stop the others from retiring.
    }
  }
  return retired
}

/**
 * Register the folders under 知库 as host workspaces so the host's workspace
 * sidebar can show the same tree as the plugin: 知库 → B站笔记 → 各收藏夹.
 * Registration is idempotent (the registry keeps one record per canonical
 * path). New records are prepended by the registry, so the display order is
 * achieved by creating them back to front and creating the data root last.
 */
async function ensureFolderWorkspaces(registry, paths, logger = null, options = {}) {
  if (!registry || typeof registry.create !== 'function' || !paths) return []
  const allowedPaths = options && options.allowedPaths instanceof Set ? options.allowedPaths : null
  const sessionCache = options && options.sessionCache instanceof Map ? options.sessionCache : null
  const dataRoot = typeof paths.dataRoot === 'string' && paths.dataRoot ? path.resolve(paths.dataRoot) : ''
  const sourceRoot = typeof paths.sourceRoot === 'string' && paths.sourceRoot ? path.resolve(paths.sourceRoot) : ''
  const targets = []
  if (sourceRoot && sourceRoot !== dataRoot) {
    targets.push({ path: sourceRoot, title: path.basename(sourceRoot), kind: 'source' })
  }
  const favoritesDir = typeof paths.favoritesDir === 'string' && paths.favoritesDir ? path.resolve(paths.favoritesDir) : ''
  if (favoritesDir) {
    let entries = []
    try {
      entries = fs.readdirSync(favoritesDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    const names = entries
      .filter((entry) => entry && entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'))
    for (const name of names) {
      const targetPath = path.join(favoritesDir, name)
      if (allowedPaths && !allowedPaths.has(path.resolve(targetPath))) continue
      targets.push({ path: targetPath, title: name, kind: 'collection' })
    }
  }
  const rows = []
  for (const target of targets.slice().reverse()) {
    try {
      const workspace = await registry.create(target.path, target.title)
      if (sessionCache) {
        const key = path.resolve(target.path)
        const ids = sessionCache.get(key)
        if (Array.isArray(ids) && ids.length && typeof workspace?.attachSession === 'function') {
          for (const sid of ids) {
            try {
              await workspace.attachSession(sid)
            } catch {
              // A stale session id must not block re-registering the folder.
            }
          }
        }
        sessionCache.delete(key)
      }
      rows.unshift({
        id: typeof workspace?.id === 'string' ? workspace.id : null,
        path: target.path,
        title: target.title,
        kind: target.kind,
      })
    } catch (cause) {
      // One folder failing to register must not block the root or the others.
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`dsh-zhiku: folder workspace registration failed for ${target.title} (${errorCode(cause)})`)
      }
    }
  }
  return rows
}

/**
 * Bring host workspaces under 收藏夹/ in line with the active account. Rows for
 * other accounts' folders are only unregistered (registry.delete keeps the
 * directory and every session log); their sessionIds are remembered so that
 * switching back re-attaches them on the recreated workspace.
 */
export async function reconcileFolderWorkspaces(registry, paths, allowedPaths = null, logger = null, sessionCache = new Map()) {
  if (!registry || typeof registry.create !== 'function' || !paths) return []
  const favoritesDir = typeof paths.favoritesDir === 'string' && paths.favoritesDir ? path.resolve(paths.favoritesDir) : ''
  if (allowedPaths instanceof Set && favoritesDir && typeof registry.list === 'function' && typeof registry.delete === 'function') {
    let rows = []
    try { rows = registry.list() } catch { rows = [] }
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row.id !== 'string' || typeof row.path !== 'string' || !row.path) continue
      const rowPath = path.resolve(row.path)
      if (path.dirname(rowPath) !== favoritesDir || allowedPaths.has(rowPath)) continue
      try {
        if (Array.isArray(row.sessionIds) && row.sessionIds.length) {
          sessionCache.set(rowPath, row.sessionIds.slice())
        }
        await registry.delete(row.id)
      } catch (cause) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn('dsh-zhiku: folder workspace switch failed (' + errorCode(cause) + ')')
        }
      }
    }
  }
  return ensureFolderWorkspaces(registry, paths, logger, { allowedPaths, sessionCache })
}

/** Retire host workspace rows whose folder under 收藏夹/ no longer exists (for
 *  example an archived collection directory the user removed after a remote
 *  delete). Missing paths cannot be opened as conversations anyway; keeping
 *  their rows only leaves stale entries in the host sidebar. */
async function retireMissingFolderWorkspaces(registry, paths) {
  if (!registry || typeof registry.list !== 'function' || typeof registry.delete !== 'function') return []
  const favoritesDir = typeof paths?.favoritesDir === 'string' && paths.favoritesDir ? path.resolve(paths.favoritesDir) : ''
  if (!favoritesDir) return []
  const retired = []
  let rows = []
  try { rows = registry.list() } catch { return retired }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.id !== 'string' || typeof row.path !== 'string' || !row.path) continue
    const rowPath = path.resolve(row.path)
    if (rowPath === favoritesDir || !isWithinOrEqual(favoritesDir, rowPath)) continue
    if (fs.existsSync(rowPath)) continue
    try {
      await registry.delete(row.id)
      retired.push({ id: row.id, path: row.path })
    } catch {
      // A registry refusal must not block workspace registration.
    }
  }
  return retired
}

/**
 * 0.2.5 and earlier stored the knowledge layout inside the code checkout.
 * The default data parent moved one level up so the B站笔记 workspace is a
 * sibling of the repository; move the old layout once, before the store is
 * created, so existing notes are not silently replaced by an empty directory.
 * An explicit workspacePath keeps the old layout and is never migrated.
 */
function migrateLegacyDataRoot(paths, settings) {
  const configured = typeof settings.workspacePath === 'string' && settings.workspacePath.trim()
  if (configured) return null
  // 0.7 (知库): the real pre-0.7 library lives in
  // `<DSH_HOME>/plugin-data/dsh-bili-notes/B站笔记`, and moving it is the job of
  // `plugin/scripts/migrate-to-zhiku.mjs` (§4 M1). The checkout-embedded
  // `bili-notes/` copy is a stale snapshot ("运行时不再读取"), so dragging it
  // into the new root would publish old notes and hide the real library.
  const pending = (Array.isArray(paths.legacyRetireRoots) ? paths.legacyRetireRoots : []).find(
    (root) => legacyRootHasContent(root),
  )
  if (pending) return null
  const target = paths.dataRoot
  const roots = Array.isArray(paths.legacyDataRoots) ? paths.legacyDataRoots : []
  for (const legacy of roots) {
    if (!legacy || path.resolve(legacy) === path.resolve(target)) continue
    // Empty skeletons left inside node_modules are not a library. Moving them
    // into the new root would publish a flat v2 directory on a fresh install.
    if (!legacyRootHasContent(legacy)) continue
    try {
      if (!fs.existsSync(legacy)) continue
      if (fs.existsSync(target)) {
        if (fs.readdirSync(target).length > 0) return null
        fs.rmdirSync(target)
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      try {
        fs.renameSync(legacy, target)
        return { from: legacy, to: target, mode: 'moved' }
      } catch {
        fs.cpSync(legacy, target, { recursive: true, force: false, errorOnExist: false })
        return { from: legacy, to: target, mode: 'copied' }
      }
    } catch {
      return null
    }
  }
  return null
}

/**
 * Subfolders a v3 source starts with. The available source gets the whole
 * per-source layout; a placeholder source only gets the four folders that can
 * hold its data, so it never looks "ready" (§3.1, same shape the migration
 * script writes).
 */
const SOURCE_SKELETON_DIRS = Object.freeze([
  'notes',
  '收藏夹',
  'collections',
  'media',
  'sources',
  'snapshots',
  'templates',
  'local',
  'bundles',
  'skills',
])
const PLACEHOLDER_SKELETON_DIRS = Object.freeze(['notes', '收藏夹', 'media', 'sources'])

/**
 * Build the v3 (知库) skeleton on a genuinely empty install.
 *
 * Idempotent and deliberately conservative:
 * - a v3 root is left untouched;
 * - a flat root that already holds files is left untouched (warning only —
 *   moving data is `migrate-to-zhiku.mjs`, never this hook);
 * - a pre-0.7 library that still holds data means the migration is pending, so
 *   creating the new root here would make the migration script refuse.
 *
 * @returns {{created: boolean, layout: string, reason: string, warning?: string,
 *   legacyRoot?: string, sources?: string[], error?: object}}
 */
function ensureZhikuLayout(paths) {
  if (!paths || typeof paths.dataRoot !== 'string' || !paths.dataRoot) {
    return { created: false, layout: 'v2', reason: 'no-data-root' }
  }
  if (paths.layout === 'v3') return { created: false, layout: 'v3', reason: 'already-v3' }
  const probe = detectDataLayout(paths.dataRoot)
  if (probe.hasData) {
    return {
      created: false,
      layout: probe.layout,
      reason: 'existing-data-kept',
      warning: 'LEGACY_FLAT_LAYOUT_KEPT',
    }
  }
  for (const legacy of Array.isArray(paths.legacyRetireRoots) ? paths.legacyRetireRoots : []) {
    if (typeof legacy !== 'string' || !legacy) continue
    if (!legacyRootHasContent(legacy)) continue
    return {
      created: false,
      layout: 'v2',
      reason: 'migration-pending',
      warning: 'LEGACY_DATA_MIGRATION_PENDING',
      legacyRoot: legacy,
    }
  }
  const created = []
  try {
    fs.mkdirSync(paths.dataRoot, { recursive: true })
    for (const source of listSources()) {
      const root = path.join(paths.dataRoot, source.dir)
      const dirs = source.available === true ? SOURCE_SKELETON_DIRS : PLACEHOLDER_SKELETON_DIRS
      for (const name of dirs) fs.mkdirSync(path.join(root, name), { recursive: true })
      const manifest = path.join(root, 'source.json')
      if (!fs.existsSync(manifest)) {
        fs.writeFileSync(
          manifest,
          `${JSON.stringify(
            {
              schemaVersion: 1,
              id: source.id,
              sourceId: source.id,
              name: source.dir,
              title: source.title,
              dir: source.dir,
              entry: source.entry,
              aliases: [...source.aliases],
              kind: source.kind,
              idPrefix: source.idPrefix,
              available: source.available === true,
            },
            null,
            2,
          )}\n`,
          'utf8',
        )
      }
      created.push(root)
    }
  } catch (cause) {
    return {
      created: false,
      layout: 'v2',
      reason: 'skeleton-failed',
      error: { code: errorCode(cause), message: messageOf(cause) },
    }
  }
  return { created: true, layout: 'v3', reason: 'fresh-install', sources: created }
}

function moveDataRoot(from, to) {
  if (path.resolve(from) === path.resolve(to)) return { mode: 'unchanged' }
  if (fs.existsSync(to)) {
    if (fs.readdirSync(to).length > 0) {
      const error = new Error(`目标文件夹不是空的：${to}`)
      error.code = 'TARGET_NOT_EMPTY'
      throw error
    }
    fs.rmdirSync(to)
  }
  fs.mkdirSync(path.dirname(to), { recursive: true })
  if (!fs.existsSync(from)) {
    fs.mkdirSync(to, { recursive: true })
    return { mode: 'created' }
  }
  try {
    fs.renameSync(from, to)
    return { mode: 'moved' }
  } catch {
    fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: false })
    return { mode: 'copied' }
  }
}

function rollbackDataRoot(move, from, to) {
  if (!move || move.mode === 'unchanged' || move.mode === 'created') return
  try {
    if (move.mode === 'moved') {
      if (fs.existsSync(from)) fs.rmSync(from, { recursive: true, force: true })
      fs.renameSync(to, from)
    } else if (move.mode === 'copied') {
      fs.rmSync(to, { recursive: true, force: true })
    }
  } catch {
    // The caller still reports the original settings failure; the data remains
    // readable at the new path and bootstrap surfaces the new workspace.
  }
}

/**
 * Expose the host services the pipeline reads through plain property access
 * (`ctx.web`, `ctx.asr`, ...). Getters stay enumerable, so the orchestrator's
 * per-run context merge evaluates them instead of copying a Cordis proxy.
 */
function serviceFacade(ctx, speechHubRef) {
  return {
    get web() {
      return getService(ctx, 'web')
    },
    get asr() {
      return getService(ctx, 'asr')
    },
    get speechToText() {
      // The plugin's own Speech Hub merges host providers with curated presets.
      // Falls back to the raw host service only before the hub is constructed.
      if (typeof speechHubRef === 'function') {
        const hub = speechHubRef()
        if (hub) return hub
      }
      return getService(ctx, 'speechToText')
    },
    get ocr() {
      return getService(ctx, 'ocr')
    },
    get ytdlp() {
      return getService(ctx, 'ytdlp')
    },
    get ffmpeg() {
      return getService(ctx, 'ffmpeg')
    },
    get llm() {
      return getService(ctx, 'llm')
    },
    get agentDefaultModel() {
      return getService(ctx, 'agentDefaultModel')
    },
    get agents() {
      return getService(ctx, 'agents')
    },
    get agentTeams() {
      return getService(ctx, 'agentTeams')
    },
    get permissionPresets() {
      return getService(ctx, 'permissionPresets')
    },
    get agentPresets() {
      return getService(ctx, 'agentPresets')
    },
    get subprocess() {
      return getService(ctx, 'subprocess')
    },
    get fetch() {
      const fetchService = getService(ctx, 'fetch')
      return typeof fetchService === 'function' ? fetchService : undefined
    },
  }
}

/**
 * Activate the plugin.
 *
 * @param {object} ctx Cordis context.
 * @param {object} [config] `cordis.patch.yml` config row.
 */
export async function apply(ctx, config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {}
  const now = () => new Date()
  lastState = null

  let paths = resolvePaths(settings)
  const dataMigration = migrateLegacyDataRoot(paths, settings)
  // Fresh installs get the v3 (知库) skeleton; a root that already holds data
  // is never reorganised here (migration is `plugin/scripts/migrate-to-zhiku.mjs`).
  const layoutSetup = ensureZhikuLayout(paths)
  if (layoutSetup.created) paths = resolvePaths(settings)
  // Editable reading/snapshot/editorial settings live with the data instead of
  // the host config row. Saving the host row makes Cordis re-apply the whole
  // plugin, which disposes every registered tool for several seconds and turns
  // the next call into `unknown tool "bili_notes.settings"`. local/settings.json
  // is written atomically by saveSettings and layered over the host config at
  // activation, so a save is visible immediately and after a restart without a
  // reload (and in-flight polling is not interrupted by a settings change).
  const SETTINGS_SECTIONS = ['reading', 'snapshot', 'collections', 'transcript', 'versions', 'visual', 'editorial']
  const storedSettingsRead = safeJsonRead(path.join(paths.localDir, 'settings.json'))
  if (storedSettingsRead.ok && isPlainConfig(storedSettingsRead.data) && isPlainConfig(storedSettingsRead.data.sections)) {
    for (const section of SETTINGS_SECTIONS) {
      if (!isPlainConfig(storedSettingsRead.data.sections[section])) continue
      settings[section] = section === 'editorial'
        ? mergeEditorialConfig(settings[section], storedSettingsRead.data.sections[section])
        : { ...(isPlainConfig(settings[section]) ? settings[section] : {}), ...storedSettingsRead.data.sections[section] }
    }
  }
  const workspaceTitle =
    typeof settings.workspaceTitle === 'string' && settings.workspaceTitle.trim()
      ? settings.workspaceTitle.trim()
      : '知库'

  const workingDirectory = getService(ctx, 'workingDirectory')
  const state = {
    scopeUnverified: !workingDirectory || typeof workingDirectory.get !== 'function',
    http: 'unavailable',
    httpError: null,
    httpDisposer: null,
    tools: [],
    watch: null,
    watchError: null,
    skill: null,
    workspace: {
      // The workspace is the library folder (知库), not
      // the code checkout that happens to contain the installed package.
      path: paths.dataRoot,
      dataParent: paths.dataParent,
      dataDirName: paths.dataDirName,
      projectRoot: paths.projectRoot,
      legacyDataRoot: paths.legacyDataRoot,
      migration: dataMigration,
      layout: paths.layout,
      layoutSetup,
      sourceId: paths.sourceId,
      sourceRoot: paths.sourceRoot,
      title: workspaceTitle,
      registered: false,
      id: null,
      folders: [],
      retired: null,
      error: null,
    },
    startedAt: now().toISOString(),
  }

  const store = createStore({
    workspacePath: settings.workspacePath,
    dataDirName: settings.dataDirName,
    now,
    ensure: false,
    getVersionKeep: () => versionsSettingsOf(settings).keep,
  })
  // Finish committed manual edits / recycle-bin operations before any derived
  // Markdown compatibility refresh or request is served. For a root with no
  // lifecycle data this is a pure existence check and creates nothing.
  const noteLifecycle = createNoteLifecycle({ store, now })
  // E2 compatibility: notes saved before 0.9.13 have a `.md` companion without
  // the templateData block. Refresh only existing data (never create a root
  // just to migrate) and never let one bad note block activation.
  try {
    if (fs.existsSync(store.paths.notesDir) && typeof store.refreshStoredMarkdown === 'function') {
      const refreshed = store.refreshStoredMarkdown()
      if (refreshed && refreshed.updated > 0 && ctx.logger && typeof ctx.logger.info === 'function') {
        ctx.logger.info(`[dsh-zhiku] refreshed ${refreshed.updated} legacy note markdown file(s)`)
      }
    }
  } catch { /* best-effort compatibility backfill */ }

  // Snapshot collector: cookie is resolved through the same credential service
  // as the account (env fallback only when no service exists); yt-dlp comes from
  // the host facade. Without a cookie the collector returns SNAPSHOT_SKIPPED.
  let speechHub = null
  const serviceCtx = serviceFacade(ctx, () => speechHub)
  const snapshotCollector = createSnapshotCollector({
    paths,
    config: settings,
    ctx: serviceCtx,
    now,
    fetchImpl: globalThis.fetch,
    cookieProvider: resolveCookie,
  })

  const orchestrator = createOrchestrator({
    store,
    config: settings,
    ctx: serviceCtx,
    now,
    snapshotCollector,
    resolveCookie,
    noteLifecycle,
  })

  const credentials = getService(ctx, 'credentials')
  const cookieRef = 'BILI_NOTES_BILI_COOKIE'
  const credentialMethods = {
    resolve: Boolean(credentials && typeof credentials.resolve === 'function'),
    set: Boolean(credentials && typeof credentials.set === 'function'),
    unset: Boolean(credentials && typeof credentials.unset === 'function'),
  }
  // Availability is a capability question, not "the service object exists".
  const credentialAvailable = credentialMethods.resolve || credentialMethods.set

  // Speech Hub: host providers stay host-owned; plugin local presets are
  // downloaded/verified into the plugin data dir and run in a child worker;
  // plugin cloud presets store only their API Key through host credentials.
  const speechCredentials = credentials
    ? {
        ...(typeof credentials.describe === 'function' ? { describe: (ref) => credentials.describe(ref) } : {}),
        resolve: (ref) => credentials.resolve(ref),
        ...(credentialMethods.set ? { set: (ref, value) => credentials.set(ref, value) } : {}),
        ...(credentialMethods.unset ? { unset: (ref) => credentials.unset(ref) } : {}),
      }
    : {
        // Compatibility fallback when the host exposes no credential service.
        describe: async (ref) => {
          const raw = typeof process !== 'undefined' && process.env ? process.env[ref] : ''
          const value = typeof raw === 'string' ? raw.trim() : ''
          return { configured: Boolean(value), source: value ? 'env' : null, writable: false }
        },
        resolve: async (ref) => {
          const raw = typeof process !== 'undefined' && process.env ? process.env[ref] : ''
          return { value: typeof raw === 'string' ? raw : '' }
        },
      }
  try {
    // Windows hosts may run Node without --use-system-ca; model downloads and
    // cloud ASR share globalThis.fetch, so extend trust before creating them.
    ensureSystemCertificateTrust()
    const localEngine = createLocalSpeechEngine({
      modelsRoot: path.join(DEFAULT_DATA_PARENT, 'asr-models'),
      logger: ctx.logger || null,
    })
    speechHub = createSpeechHub({
      hostService: () => getService(ctx, 'speechToText'),
      localEngine,
      credentials: speechCredentials,
      fetchImpl: globalThis.fetch,
      logger: ctx.logger || null,
    })
    void speechHub.refreshCredentials().catch(() => {})
  } catch (cause) {
    speechHub = null
    ctx.logger?.warn?.(`dsh-zhiku: speech hub unavailable (${errorCode(cause)})`)
  }

  function envCookieValue() {
    if (typeof process === 'undefined' || !process.env) return ''
    const value = process.env.BILI_NOTES_BILI_COOKIE
    return typeof value === 'string' ? value.trim() : ''
  }

  /**
   * Read the credential for one operation. A mounted host credential service
   * is authoritative: an empty value and a read failure are different states,
   * and neither falls back to the environment. The environment variable is a
   * compatibility path used only when the host exposes no credential service
   * at all, and its source is reported so callers can explain it.
   */
  async function describeCookie() {
    if (credentials) {
      if (!credentialMethods.resolve) {
        return {
          state: 'unavailable',
          value: '',
          source: 'credentials',
          code: 'CREDENTIAL_RESOLVE_UNAVAILABLE',
          message: '宿主凭据服务不支持读取',
        }
      }
      try {
        const resolved = await credentials.resolve(cookieRef)
        const value =
          typeof resolved === 'string'
            ? resolved.trim()
            : resolved && typeof resolved.value === 'string'
              ? resolved.value.trim()
              : ''
        return value
          ? { state: 'configured', value, source: 'credentials' }
          : { state: 'empty', value: '', source: 'credentials' }
      } catch (cause) {
        return {
          state: 'error',
          value: '',
          source: 'credentials',
          code: errorCode(cause),
          message: messageOf(cause),
        }
      }
    }
    const value = envCookieValue()
    return value
      ? { state: 'configured', value, source: 'env' }
      : { state: 'empty', value: '', source: 'env' }
  }

  async function resolveCookie() {
    return describeCookie()
  }

  async function setCookie(raw) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value) return { ok: false, code: 'COOKIE_REQUIRED', message: 'cookie 不能为空' }
    if (!credentialMethods.set) {
      return { ok: false, code: 'NOT_CONFIGURED', message: '宿主凭据服务不可用' }
    }
    try {
      await credentials.set(cookieRef, value)
      return { ok: true }
    } catch (cause) {
      return { ok: false, code: errorCode(cause), message: messageOf(cause) }
    }
  }
  async function clearCookie() {
    if (credentials && credentialMethods.unset) {
      try {
        await credentials.unset(cookieRef)
      } catch (cause) {
        return {
          ok: false,
          code: errorCode(cause),
          cleared: false,
          message: messageOf(cause),
        }
      }
    } else if (credentials) {
      return {
        ok: false,
        code: 'CREDENTIAL_UNSET_UNAVAILABLE',
        cleared: false,
        message: '宿主凭据服务不支持清除 cookie',
      }
    }
    // Re-read after unset: a second source (environment) may still hold a
    // value, and an unreadable service cannot be reported as cleared.
    const after = await describeCookie()
    if (after.state === 'configured') {
      return {
        ok: false,
        code: 'COOKIE_STILL_CONFIGURED',
        cleared: false,
        source: after.source,
        message:
          after.source === 'env'
            ? '环境变量 BILI_NOTES_BILI_COOKIE 仍配置 cookie，请手动移除'
            : '宿主凭据服务仍返回该 cookie，未能确认清除',
      }
    }
    if (after.state === 'error' || after.state === 'unavailable') {
      return {
        ok: false,
        code: after.code || 'COOKIE_CLEAR_UNVERIFIED',
        cleared: false,
        source: after.source,
        message: after.message || '无法确认 cookie 已清除',
      }
    }
    return { ok: true, cleared: true, source: null }
  }

  const account = createAccount({
    paths,
    config: settings,
    now,
    store,
    resolveCookie,
    fetchImpl: globalThis.fetch,
    enableFingerprint: true,
    minRequestIntervalMs: 650,
    maxJitterMs: 350,
    maxReadRetries: 3,
  })

  // Automatic favourite synchronization is independent from both polling and
  // the manual sync button. The account's single-flight sync is the only
  // operation this scheduler calls; the timer never writes account data.
  let autoSync = null
  try {
    autoSync = createCollectionAutoSync({
      stateFile: paths.autoSyncStateFile,
      collections: settings.collections,
      now: () => {
        const value = now()
        return value instanceof Date ? value.getTime() : value
      },
      getAccount: () => {
        const status = account.status()
        const mid = status?.session?.mid ?? status?.lastKnown?.mid ?? null
        return { mid, authenticated: status?.authenticated === true }
      },
      syncFavorites: (options) => account.syncFavorites({ ...(options || {}), source: 'auto' }),
      logger: ctx.logger ?? null,
    })
    autoSync.start()
    state.autoSync = 'started'
  } catch (cause) {
    state.autoSync = 'error'
    state.autoSyncError = { code: errorCode(cause), message: messageOf(cause) }
    ctx.logger?.warn?.(`dsh-zhiku: auto sync start failed (${errorCode(cause)})`)
  }

  // Multi-account profile index + per-mid cookies in host credentials. The
  // active cookie ref stays unchanged so transport/grants/snapshot keep their
  // single resolution point; activeMid scopes which folders are surfaced.
  const workspaceSessionCache = new Map()
  const accountSessions = createAccountSessions({
    paths,
    account,
    store,
    activeRef: cookieRef,
    setActiveCookie: setCookie,
    clearActiveCookie: clearCookie,
    resolveActiveCookie: describeCookie,
    getSecret: credentials && credentialMethods.resolve
      ? async (ref) => {
          const resolved = await credentials.resolve(ref)
          return typeof resolved === 'string'
            ? resolved.trim()
            : resolved && typeof resolved.value === 'string'
              ? resolved.value.trim()
              : ''
        }
      : null,
    setSecret: credentials && credentialMethods.set
      ? (ref, value) => credentials.set(ref, value)
      : null,
    deleteSecret: credentials && credentialMethods.unset
      ? (ref) => credentials.unset(ref)
      : null,
    describeSecret: credentials && typeof credentials.describe === 'function'
      ? (ref) => credentials.describe(ref)
      : null,
    notifyAccount: (info) => {
      try {
        autoSync?.reconfigure?.({
          account: { mid: positiveMid(info?.mid), authenticated: info?.authenticated === true },
        })
      } catch {
        // Scheduler reconfiguration failure never rolls back a login switch.
      }
    },
    refreshWorkspaces: async (targetMid) => refreshFolderWorkspaces(targetMid),
    now,
    warn: (line) => ctx.logger?.warn?.(line),
  })

  let watch = null

  async function refreshFolderWorkspaces(targetMid) {
    const reg = getService(ctx, 'workspaceRegistry')
    if (!reg || typeof reg.create !== 'function') return { ok: true, skipped: true }
    const mid = positiveMid(targetMid ?? accountSessions.activeMid())
    let allowedPaths = null
    if (mid) {
      let visible = []
      try {
        visible = accountSessions.visibleCollections(
          typeof store.listCollections === 'function' ? store.listCollections() : [],
        )
      } catch {
        visible = []
      }
      // The host sidebar mirrors the polling selection: only folders ticked
      // for automatic polling stay registered. Unregistered rows never delete
      // directories, notes or conversation logs; ticking one again recreates
      // its workspace and re-attaches the remembered sessions below.
      const currentRules = watch && typeof watch.getRules === 'function' ? watch.getRules() : null
      allowedPaths = new Set(
        visible
          .filter((row) => {
            if (row?.local && row.local.archivedAt) return false
            if (!currentRules) return true
            const folderKey = typeof row?.id === 'string' && row.id
              ? row.id
              : typeof row?.sourceId === 'string' || typeof row?.sourceId === 'number'
                ? String(row.sourceId)
                : ''
            // Only Bilibili favourite workspaces follow the tick rule. Future
            // sources or non-numeric rows stay registered instead of silently
            // disappearing because their id is not a fav_<digits> key.
            if (!/^(?:fav_)?[1-9]\d{0,19}$/.test(folderKey)) return true
            return isWatchFolderSelected(currentRules, folderKey)
          })
          .map((row) => {
            try { return path.resolve(collectionDirFor(paths, row)) } catch { return '' }
          })
          .filter(Boolean),
      )
    }
    const folders = await reconcileFolderWorkspaces(reg, paths, allowedPaths, ctx.logger ?? null, workspaceSessionCache)
    state.workspace.folders = folders
    return { ok: true, activeMid: accountSessions.activeMid(), folders }
  }

  async function cleanupDeletedFolderWorkspaces(deletedPaths) {
    const targetPaths = new Set((Array.isArray(deletedPaths) ? deletedPaths : []).map((p) => path.resolve(String(p))))
    if (!targetPaths.size) return
    for (const cached of Array.from(workspaceSessionCache.keys())) {
      if (targetPaths.has(path.resolve(String(cached)))) workspaceSessionCache.delete(cached)
    }
    const reg = getService(ctx, 'workspaceRegistry')
    if (reg && typeof reg.list === 'function' && typeof reg.delete === 'function') {
      let rows = []
      try { rows = reg.list() } catch { rows = [] }
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || !row.id || !row.path) continue
        if (!targetPaths.has(path.resolve(row.path))) continue
        try { await reg.delete(row.id) } catch { /* registry best effort */ }
      }
    }
    await refreshFolderWorkspaces(accountSessions.activeMid())
  }

  const accountLocalCleanup = createAccountLocalCleanup({ store, paths, noteLifecycle, accountSessions })

  // Favourite-folder polling. It owns `local/watch-*.json` and one unref'd
  // timer; a malformed file only warns and falls back to defaults.
  watch = createWatch({
    store,
    account,
    orchestrator,
    paths,
    config: settings,
    now,
    noteLifecycle,
    collectionFilter: (row) => accountSessions.isCollectionVisible(row),
    logger: ctx.logger ?? null,
  })
  try {
    watch.start()
    state.watch = 'started'
  } catch (cause) {
    state.watch = 'error'
    state.watchError = { code: errorCode(cause), message: messageOf(cause) }
    ctx.logger?.warn?.(`dsh-zhiku: watch start failed (${errorCode(cause)})`)
  }

  // Register the workspace when the host exposes the registry. The directory
  // must exist before the registry canonicalizes it, so only the workspace root
  // is created here; the knowledge layout stays lazy until the first tool call
  // or panel bootstrap.
  const registry = getService(ctx, 'workspaceRegistry')
  if (registry && typeof registry.create === 'function') {
    try {
      fs.mkdirSync(paths.dataRoot, { recursive: true })
      const configuredRoot = typeof settings.workspacePath === 'string' && settings.workspacePath.trim()
      const retired = await retireLegacyWorkspaces(
        registry,
        workspaceTitle,
        paths.dataRoot,
        configuredRoot ? [] : paths.legacyDataRoots,
        configuredRoot ? [] : paths.legacyRetireRoots,
      )
      state.workspace.retiredAll = retired
      state.workspace.retired = retired[0] ?? null
      state.workspace.staleFoldersRetired = await retireMissingFolderWorkspaces(registry, paths)
      await refreshFolderWorkspaces(accountSessions.activeMid())
      const workspace = await registry.create(paths.dataRoot, workspaceTitle)
      state.workspace.registered = true
      state.workspace.id = typeof workspace?.id === 'string' ? workspace.id : null
    } catch (cause) {
      state.workspace.registered = false
      state.workspace.error = { code: errorCode(cause), message: messageOf(cause) }
      ctx.logger?.warn?.(`dsh-zhiku: workspace registration failed (${errorCode(cause)})`)
    }
  }

  async function relocateWorkspace(request = {}) {
    const targetParent = typeof request.path === 'string' ? request.path.trim() : ''
    if (!targetParent || !path.isAbsolute(targetParent)) {
      const error = new Error('保存位置必须是完整的绝对路径')
      error.code = 'WORKSPACE_PATH_INVALID'
      throw error
    }
    const name = validateDataDirName(request.name)
    const parent = path.resolve(targetParent)
    const target = path.join(parent, name)
    const configEditor = getService(ctx, 'configEditor')
    if (!configEditor || typeof configEditor.entries !== 'function' || typeof configEditor.edit !== 'function') {
      const error = new Error('当前宿主没有提供配置编辑能力')
      error.code = 'SETTINGS_UNAVAILABLE'
      throw error
    }
    const entry = configEditor.entries().find(isOwnConfigEntry)
    if (!entry) {
      const error = new Error('找不到插件配置项')
      error.code = 'CONFIG_ENTRY_NOT_FOUND'
      throw error
    }
    const portableParent = path.resolve(parent) === path.resolve(DEFAULT_DATA_PARENT) ? '' : parent
    if (path.resolve(target) === path.resolve(paths.dataRoot) && name === workspaceTitle) {
      await configEditor.edit(entry, (current) => ({
        ...current,
        workspacePath: portableParent,
        dataDirName: name,
        workspaceTitle: name,
      }))
      return { ok: true, path: target, name, moved: false, reloading: true }
    }
    fs.mkdirSync(parent, { recursive: true })
    const move = moveDataRoot(paths.dataRoot, target)
    try {
      await retireLegacyWorkspaces(registry, workspaceTitle, target, [], [paths.dataRoot])
      await configEditor.edit(entry, (current) => ({
        ...current,
        workspacePath: portableParent,
        dataDirName: name,
        workspaceTitle: name,
      }))
    } catch (cause) {
      rollbackDataRoot(move, paths.dataRoot, target)
      if (registry && typeof registry.create === 'function') {
        try {
          fs.mkdirSync(paths.dataRoot, { recursive: true })
          await registry.create(paths.dataRoot, workspaceTitle)
        } catch {
          // Re-registration is best effort; the next apply retries it.
        }
      }
      throw cause
    }
    return { ok: true, path: target, name, moved: move.mode !== 'unchanged', reloading: true }
  }

  function isPlainConfig(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /**
   * Persist editable reading/snapshot/editorial settings to local/settings.json
   * inside the data root. The host config row is intentionally not edited: a
   * configEditor.edit re-applies the plugin and disposes all registered tools
   * for several seconds, which surfaced as `unknown tool "bili_notes.settings"`
   * right after a successful update. The file is atomic and layered over the
   * host config on every activation; a failed write surfaces as an error and
   * leaves the in-memory settings unchanged.
   */
  let settingsSaveQueue = Promise.resolve()
  async function saveSettings(patch = {}) {
    const run = async () => {
      let merged = { ...settings }
      for (const section of SETTINGS_SECTIONS) {
        if (!isPlainConfig(patch?.[section])) continue
        merged[section] = section === 'editorial'
          ? mergeEditorialConfig(settings[section], patch[section])
          : {
              ...(isPlainConfig(settings[section]) ? settings[section] : {}),
              ...patch[section],
            }
      }
      const sections = {}
      for (const section of SETTINGS_SECTIONS) {
        if (isPlainConfig(merged[section])) sections[section] = merged[section]
      }
      safeJsonWrite(path.join(paths.localDir, 'settings.json'), {
        schemaVersion: 1,
        updatedAt: now().toISOString(),
        sections,
      })
      for (const section of SETTINGS_SECTIONS) {
        if (isPlainConfig(sections[section])) settings[section] = sections[section]
      }
      merged = { ...settings }
      if (isPlainConfig(patch?.versions) && typeof store.pruneAllVersions === 'function') {
        try { store.pruneAllVersions() } catch { /* retention is best-effort; explicit counts still apply on next save */ }
      }
      return { ok: true, persisted: true, settings: merged }
    }
    const result = settingsSaveQueue.then(run, run)
    settingsSaveQueue = result.catch(() => {})
    return result
  }
  // The audited bundled bili-notes skill was retired from the package. Nothing
  // is registered in its place; tools report that runtime skill composition is
  // unavailable instead of claiming a stale built-in is still effective.
  state.skill = { status: 'retired', mode: 'unavailable', requiresReload: false, refresh: () => 'unsupported' }

  // The library tool reuses the HTTP action dispatcher (same validation and
  // backend implementation) once the route is registered; it never opens the UI.
  let apiDispatcher = null
  const tools = registerTools(ctx, {
    orchestrator,
    account,
    store,
    paths,
    config: settings,
    state,
    watch,
    refreshFolderWorkspaces: async () => refreshFolderWorkspaces(accountSessions.activeMid()),
    skillRuntime: state.skill,
    // Settings and account operations stay in the conversation through plugin
    // tools; the same validator/persistence as the panel is reused here.
    saveSettings,
    autoSync,
    editorialCtx: serviceCtx,
    manageDispatch: async (action, payload) => {
      if (typeof apiDispatcher !== 'function') {
        const error = new Error('插件后端动作分发尚未就绪，无法执行该资料库操作')
        error.code = 'CAPABILITY_UNAVAILABLE'
        throw error
      }
      return apiDispatcher(action, payload)
    },
    // Tools are scoped to the knowledge workspace, never to the code checkout.
    workspaceRoot: paths.dataRoot,
    now,
  })
  state.tools = tools.names

  function registerHttpWith(targetCtx) {
    if (state.http === 'registered') return
    const webServer = getService(targetCtx, 'webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      state.http = 'unavailable'
      return
    }
    try {
      state.httpDisposer = registerHttpRoute({
        webServer,
        store,
        orchestrator,
        account,
        paths,
        noteLifecycle,
        config: settings,
        state,
        watch,
        refreshFolderWorkspaces: async () => refreshFolderWorkspaces(accountSessions.activeMid()),
        autoSync,
        accountSessions,
        accountLocalCleanup,
        cleanupFolderWorkspaces: cleanupDeletedFolderWorkspaces,
        ctx: targetCtx,
        // Capability checks read plain service properties (`ctx.llm`,
        // `ctx.agentDefaultModel`, `ctx.web`). A raw Cordis context only has
        // `get()`, so the API/UI must receive the same service facade the
        // orchestrator uses; `ctx` stays raw for logger/speech helpers.
        editorialCtx: serviceCtx,
        now,
        relocateWorkspace,
        saveSettings,
        collector: snapshotCollector,
        speechService: speechHub,
        credentials: {
          setCookie,
          clearCookie,
          resolveCookie,
          ref: cookieRef,
          available: credentialAvailable,
          methods: { ...credentialMethods },
        },
        onApiHandler: (handler) => {
          apiDispatcher = typeof handler?.dispatchAction === 'function' ? handler.dispatchAction : null
        },
      })
      state.http = 'registered'
      state.httpError = null
    } catch (cause) {
      state.http = 'error'
      state.httpError = { code: errorCode(cause), message: messageOf(cause) }
      ctx.logger?.warn?.(`dsh-zhiku: HTTP route registration failed (${errorCode(cause)})`)
    }
  }

  registerHttpWith(ctx)
  if (state.http !== 'registered' && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => registerHttpWith(webCtx))
    } catch (cause) {
      state.httpError = { code: errorCode(cause), message: messageOf(cause) }
    }
  }

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(
        () => () => {
          try {
            watch.dispose()
          } catch {
            // best effort: the timer may already be gone
          }
          try {
            void orchestrator?.disposeBatchQueue?.({ cancel: false })
          } catch {
            // best effort: the timer may already be gone
          }
          try {
            autoSync?.stop?.()
          } catch {
            // best effort: the scheduler timer may already be gone
          }
          try {
            state.httpDisposer?.()
          } catch {
            // best effort: the route owner may already be disposed
          }
          try {
            void speechHub?.dispose?.()
          } catch {
            // best effort: the speech worker may already be gone
          }
          state.httpDisposer = null
          state.http = 'disposed'
        },
        'dsh-zhiku: HTTP route',
      )
    } catch {
      // effect registration is optional in tiny test contexts
    }
  }

  ctx.logger?.info?.(
    `dsh-zhiku: workspace=${paths.dataRoot} tools=${tools.names.length} http=${state.http} watch=${state.watch}`,
  )

  // Do not return a service bag: Cordis treats an apply() result as a disposer
  // and requires a function (or undefined). Registrations above are owned by
  // ctx.effect / ctx.tools.register, so this plugin has no extra disposer.
  lastState = {
    paths,
    store,
    orchestrator,
    account,
    watch,
    autoSync,
    state,
    tools,
    route: API_PATH,
    videoRoute: VIDEO_PATH,
    videoDirectRoute: VIDEO_DIRECT_PATH,
    speech: speechHub,
  }
}

export default { name, inject, apply }
