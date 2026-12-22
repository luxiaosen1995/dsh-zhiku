/**
 * dsh-zhiku source registry (G5 / 知库 v3).
 *
 * A "source" is one place a note can come from. Only `bilibili` is actually
 * available: it owns the favourite folders and `fav_<sourceId>` ids. `xhs` is
 * a registered placeholder (`available: false`) so the knowledge base can
 * group by source and reserve an `xhs_<sourceId>` namespace without
 * implementing login, fetching or scraping.
 *
 * v3 (知库) added three fields per source: `dir` (the folder under the library
 * root that holds this source's data), `entry` (the client entry id) and
 * `aliases` (tool-argument spellings such as `bili`). Canonical ids stay
 * `bilibili` / `xhs`: `collections/fav_*.json` already stores
 * `"source": "bilibili"` and the backend tests pin those two ids.
 *
 * This module is pure: no fs, no network. It is separate from `sources.js`,
 * which is the online "second source" search tool.
 */

import path from 'node:path'

const SOURCE_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/
const DIGITS_RE = /^[1-9]\d{0,19}$/

/** The source a call uses when the caller names none. */
export const DEFAULT_SOURCE_ID = 'bilibili'

export class SourceRegistryError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'SourceRegistryError'
    this.code = code
    this.details = details
  }
}

/**
 * Built-in sources, in display order. `idPrefix` is the collection id prefix
 * owned by the source (`fav_` keeps its historical name for Bilibili).
 */
export const SOURCE_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'bilibili',
    title: 'B站笔记',
    dir: 'B站笔记',
    entry: 'bili-notes',
    aliases: Object.freeze(['bili', 'bilibili']),
    available: true,
    idPrefix: 'fav_',
    kind: 'favorite',
  }),
  Object.freeze({
    id: 'xhs',
    title: '小红书笔记',
    dir: '小红书笔记',
    entry: 'xhs-notes',
    aliases: Object.freeze(['xiaohongshu']),
    available: false,
    idPrefix: 'xhs_',
    kind: 'favorite',
  }),
])

function copyDefinition(def) {
  return {
    id: def.id,
    title: def.title,
    dir: def.dir,
    entry: def.entry,
    aliases: [...def.aliases],
    available: def.available === true,
    idPrefix: def.idPrefix,
    kind: def.kind,
  }
}

/**
 * All registered sources as plain rows (frozen registry is never exposed).
 * Rows carry `dir` / `entry` / `aliases` in addition to the original fields.
 */
export function listSources() {
  return SOURCE_REGISTRY.map(copyDefinition)
}

/** One registered source by canonical id, or null when unknown. */
export function getSource(id) {
  if (typeof id !== 'string') return null
  const key = id.trim()
  if (!key) return null
  const found = SOURCE_REGISTRY.find((def) => def.id === key)
  return found ? copyDefinition(found) : null
}

/**
 * Canonical id for anything a caller may pass: a canonical id, an alias, or
 * nothing. Case-insensitive, surrounding whitespace trimmed.
 *
 * - empty / undefined / null → `'bilibili'` (the default source)
 * - unknown value → `null` (never throws; the caller decides the error shape)
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeSourceId(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!raw) return DEFAULT_SOURCE_ID
  for (const def of SOURCE_REGISTRY) {
    if (def.id === raw) return def.id
  }
  for (const def of SOURCE_REGISTRY) {
    if (def.aliases.includes(raw)) return def.id
  }
  return null
}

/** The registry row for a canonical id or alias, or null when unknown. */
export function sourceEntryFor(value) {
  const id = normalizeSourceId(value)
  return id ? getSource(id) : null
}

function digitsOf(sourceId) {
  if (typeof sourceId === 'number') {
    return Number.isSafeInteger(sourceId) && sourceId > 0 ? String(sourceId) : null
  }
  if (typeof sourceId === 'bigint') {
    const text = sourceId.toString()
    return sourceId > 0n && DIGITS_RE.test(text) ? text : null
  }
  if (typeof sourceId === 'string') {
    const text = sourceId.trim()
    return DIGITS_RE.test(text) ? text : null
  }
  return null
}

/**
 * Stable collection id for one source. `source` defaults to `bilibili` so old
 * callers that only know the Bilibili namespace keep working. Aliases such as
 * `bili` are accepted here too.
 *
 * @param {string} [source]
 * @param {number|bigint|string} sourceId positive safe integer or digits string
 * @returns {string} `<idPrefix><digits>` (e.g. `fav_123`, `xhs_456`)
 */
export function collectionIdForSource(source, sourceId) {
  const def = sourceEntryFor(source)
  if (!def) {
    throw new SourceRegistryError('INVALID_SOURCE', `unknown source: ${String(source)}`)
  }
  const digits = digitsOf(sourceId)
  if (digits === null) {
    throw new SourceRegistryError(
      'INVALID_SOURCE_ID',
      'source id must be a positive integer or digits-only string',
    )
  }
  return `${def.idPrefix}${digits}`
}

/**
 * Parse a namespaced collection id back to its source and numeric id.
 * Unknown prefixes return null.
 *
 * @param {unknown} id
 * @returns {{source: string, sourceId: number, id: string} | null}
 */
export function parseCollectionId(id) {
  if (typeof id !== 'string') return null
  const text = id.trim()
  if (!text) return null
  for (const def of SOURCE_REGISTRY) {
    if (!text.startsWith(def.idPrefix)) continue
    const digits = text.slice(def.idPrefix.length)
    if (!DIGITS_RE.test(digits)) return null
    const numeric = Number(digits)
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return null
    return { source: def.id, sourceId: numeric, id: text }
  }
  return null
}

/**
 * Root folder for one source inside the library root. In the v3 layout this is
 * `<dataRoot>/<dir>` (e.g. `知库/B站笔记`); a flat v2 root passes its own path
 * as `dataRoot` with the layout already collapsed, so callers that hold a
 * resolved `paths` object should read `paths.sourcesRegistry[id].root` instead
 * of recomputing it.
 *
 * Unavailable sources have no root yet, so the panel renders them as
 * placeholders only.
 *
 * @param {string} sourceId canonical id or alias
 * @param {{dataRoot?: string, dataParent?: string, sourcesRoot?: string}} [options]
 *   `dataRoot` (alias: `dataParent`, `sourcesRoot`) is the library root that
 *   owns the per-source folders.
 * @returns {string|null} absolute path, or null when unavailable/unknown
 */
export function sourceRootFor(sourceId, options = {}) {
  const def = sourceEntryFor(sourceId)
  if (!def || def.available !== true) return null
  const raw =
    options && typeof options === 'object'
      ? options.dataRoot ?? options.dataParent ?? options.sourcesRoot
      : ''
  const dataRoot = typeof raw === 'string' ? raw.trim() : ''
  if (!dataRoot) return null
  return path.join(path.resolve(dataRoot), def.dir)
}

/** True when the value is a well-formed registered source id string. */
export function isRegisteredSourceId(id) {
  return typeof id === 'string' && SOURCE_ID_RE.test(id) && Boolean(getSource(id))
}