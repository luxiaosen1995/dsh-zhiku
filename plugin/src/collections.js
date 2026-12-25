/**
 * dsh-zhiku collection contracts.
 *
 * A collection is a local index of one Bilibili favourite folder. It owns
 * membership only: a note is stored once under notes/ and cached media once
 * under media/<bvid>/, so removing a video from a favourite never deletes the
 * note or the media file.
 *
 * Pure ESM, node: built-ins only. Validation returns `{ ok, errors }` and never
 * throws. Collection ids are derived from the numeric Bilibili media id, never
 * from a title, so they are stable and path-safe.
 */

import { assertCredentialFree } from './contracts.js'
import { NOTE_ID_RE } from './paths.js'
import {
  collectionIdForSource,
  getSource,
  listSources,
  parseCollectionId,
} from './source-registry.js'

export const COLLECTION_SCHEMA_VERSION = 1
export const COLLECTION_SOURCE = 'bilibili'
export const COLLECTION_KIND = 'favorite'

const COLLECTION_ID_RE = /^fav_([1-9]\d{0,19})$/
const MEDIA_ID_RE = /^[1-9]\d{0,19}$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const hasOwn = (value, key) =>
  value !== null &&
  typeof value === 'object' &&
  Object.prototype.hasOwnProperty.call(value, key)

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

const isIsoTimestamp = (value) =>
  typeof value === 'string' && ISO_RE.test(value) && !Number.isNaN(Date.parse(value))

export class CollectionError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'CollectionError'
    this.code = code
    this.details = details
  }
}

/** Canonical digits for a numeric Bilibili media id, or null. */
function mediaIdDigits(mediaId) {
  if (typeof mediaId === 'number') {
    return Number.isSafeInteger(mediaId) && mediaId > 0 ? String(mediaId) : null
  }
  if (typeof mediaId === 'bigint') {
    const digits = mediaId.toString()
    return mediaId > 0n && MEDIA_ID_RE.test(digits) ? digits : null
  }
  if (typeof mediaId === 'string') {
    const value = mediaId.trim()
    return MEDIA_ID_RE.test(value) ? value : null
  }
  return null
}

/**
 * Stable collection id for a Bilibili favourite folder (`media_id`).
 * Titles and user input never become path segments.
 *
 * @param {number|bigint|string} mediaId positive integer or digits-only string
 * @returns {string} `fav_<digits>`
 */
export function collectionIdForFavorite(mediaId) {
  const digits = mediaIdDigits(mediaId)
  if (digits === null) {
    throw new CollectionError(
      'INVALID_MEDIA_ID',
      'favorite media id must be a positive integer or digits-only string',
    )
  }
  return `fav_${digits}`
}

function normalizeEntry(entry) {
  if (!isPlainObject(entry)) return entry
  const normalized = {}
  if (hasOwn(entry, 'bvid')) {
    normalized.bvid = typeof entry.bvid === 'string' ? entry.bvid.trim() : entry.bvid
  }
  if (hasOwn(entry, 'aid')) normalized.aid = entry.aid
  if (hasOwn(entry, 'title')) normalized.title = entry.title
  if (hasOwn(entry, 'noteIds')) {
    normalized.noteIds = Array.isArray(entry.noteIds) ? entry.noteIds.slice() : entry.noteIds
  }
  if (hasOwn(entry, 'lastSeen')) normalized.lastSeen = entry.lastSeen
  if (hasOwn(entry, 'local')) {
    normalized.local = isPlainObject(entry.local) ? { ...entry.local } : entry.local
  }
  return normalized
}

/**
 * Build the canonical collection shape without discarding values that
 * validation must reject (ids/timestamps are derived, types are preserved).
 *
 * @param {unknown} input
 * @returns {object} canonical collection candidate
 */
export function normalizeCollection(input) {
  const source = isPlainObject(input) ? input : {}
  // Legacy data has no `source` field: it always belongs to `bilibili`.
  const declaredSource =
    typeof source.source === 'string' && getSource(source.source.trim())
      ? source.source.trim()
      : COLLECTION_SOURCE
  let digits = mediaIdDigits(source.sourceId)
  if (digits === null && typeof source.id === 'string') {
    const parsed = parseCollectionId(source.id.trim())
    if (parsed && parsed.source === declaredSource) digits = String(parsed.sourceId)
  }
  let sourceId = source.sourceId
  if (digits !== null) {
    const numeric = Number(digits)
    sourceId = Number.isSafeInteger(numeric) && numeric > 0 ? numeric : source.sourceId
  }
  const id =
    digits !== null
      ? collectionIdForSource(declaredSource, digits)
      : typeof source.id === 'string'
        ? source.id.trim()
        : ''

  const normalized = {
    schemaVersion: COLLECTION_SCHEMA_VERSION,
    id,
    source: declaredSource,
    sourceId,
    title: typeof source.title === 'string' ? source.title.trim() : source.title,
    kind: COLLECTION_KIND,
    entries:
      source.entries === undefined
        ? []
        : Array.isArray(source.entries)
          ? source.entries.map(normalizeEntry)
          : source.entries,
    fetchedAt: typeof source.fetchedAt === 'string' ? source.fetchedAt : null,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : null,
  }
  if (hasOwn(source, 'local')) {
    normalized.local = isPlainObject(source.local) ? { ...source.local } : source.local
  }
  return normalized
}

/**
 * Validate one collection index. Never throws; credential-shaped keys/values
 * are reported by path but the secret is never echoed back.
 *
 * @param {unknown} collection
 * @returns {{ok: boolean, errors: Array<{code: string, path: string, message: string}>}}
 */
export function validateCollection(collection) {
  const errors = []
  const push = (code, errorPath, message) => errors.push({ code, path: errorPath, message })

  if (!isPlainObject(collection)) {
    push('COLLECTION_TYPE', 'collection', 'collection must be an object')
    return { ok: false, errors }
  }

  if (collection.schemaVersion !== COLLECTION_SCHEMA_VERSION) {
    push(
      'COLLECTION_SCHEMA_VERSION',
      'schemaVersion',
      `schemaVersion must be ${COLLECTION_SCHEMA_VERSION}`,
    )
  }
  if (collection.source !== undefined) {
    if (typeof collection.source !== 'string' || !getSource(collection.source)) {
      const known = listSources().map((row) => row.id).join(', ')
      push('COLLECTION_SOURCE', 'source', `source must be one of ${known}`)
    }
  }
  // `source` is optional on legacy input and defaults to bilibili; the id
  // namespace follows whichever registered source the collection belongs to.
  const declaredSource =
    collection.source === undefined ? COLLECTION_SOURCE : collection.source
  const sourceDef = typeof declaredSource === 'string' ? getSource(declaredSource) : null
  if (collection.kind !== COLLECTION_KIND) {
    push('COLLECTION_KIND', 'kind', `kind must be '${COLLECTION_KIND}'`)
  }

  const sourceIdValid =
    typeof collection.sourceId === 'number' &&
    Number.isSafeInteger(collection.sourceId) &&
    collection.sourceId > 0
  if (!sourceIdValid) {
    push('COLLECTION_SOURCE_ID', 'sourceId', 'sourceId must be a positive safe integer')
  }

  const prefix = sourceDef ? sourceDef.idPrefix : 'fav_'
  const idPattern = new RegExp(
    `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[1-9]\\d{0,19}$`,
  )
  if (typeof collection.id !== 'string' || !idPattern.test(collection.id)) {
    push('COLLECTION_ID', 'id', `collection id must look like ${prefix}<digits>`)
  } else if (sourceIdValid && sourceDef) {
    let expected = null
    try {
      expected = collectionIdForSource(sourceDef.id, collection.sourceId)
    } catch {
      expected = null
    }
    if (expected && collection.id !== expected) {
      push('COLLECTION_ID_MISMATCH', 'id', 'collection id must match sourceId')
    }
  }

  if (!isNonEmptyString(collection.title)) {
    push('COLLECTION_TITLE', 'title', 'title must be a non-empty string')
  }

  for (const key of ['fetchedAt', 'updatedAt']) {
    if (!isIsoTimestamp(collection[key])) {
      push('COLLECTION_TIMESTAMP', key, `${key} must be an ISO timestamp`)
    }
  }

  if (!Array.isArray(collection.entries)) {
    push('COLLECTION_ENTRIES', 'entries', 'entries must be an array')
  } else {
    const seen = new Set()
    collection.entries.forEach((entry, index) => {
      const base = `entries[${index}]`
      if (!isPlainObject(entry)) {
        push('COLLECTION_ENTRY_TYPE', base, 'entry must be an object')
        return
      }
      if (typeof entry.bvid !== 'string' || !BVID_RE.test(entry.bvid)) {
        push('COLLECTION_ENTRY_BVID', `${base}.bvid`, 'bvid must look like BV + 10 characters')
      } else if (seen.has(entry.bvid)) {
        push('COLLECTION_ENTRY_DUPLICATE', `${base}.bvid`, 'bvid appears more than once')
      } else {
        seen.add(entry.bvid)
      }
      if (entry.aid !== undefined && entry.aid !== null) {
        if (!Number.isSafeInteger(entry.aid) || entry.aid <= 0) {
          push('COLLECTION_ENTRY_AID', `${base}.aid`, 'aid must be a positive safe integer')
        }
      }
      if (entry.title !== undefined && typeof entry.title !== 'string') {
        push('COLLECTION_ENTRY_TITLE', `${base}.title`, 'title must be a string when present')
      }
      if (entry.noteIds !== undefined) {
        if (!Array.isArray(entry.noteIds)) {
          push('COLLECTION_ENTRY_NOTE_IDS', `${base}.noteIds`, 'noteIds must be an array')
        } else {
          entry.noteIds.forEach((noteId, noteIndex) => {
            if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) {
              push(
                'COLLECTION_ENTRY_NOTE_ID',
                `${base}.noteIds[${noteIndex}]`,
                'noteId must look like note_<stamp>_<suffix>',
              )
            }
          })
        }
      }
      if (entry.lastSeen !== undefined && !isIsoTimestamp(entry.lastSeen)) {
        push('COLLECTION_ENTRY_LAST_SEEN', `${base}.lastSeen`, 'lastSeen must be an ISO timestamp')
      }
      if (entry.local !== undefined && !isPlainObject(entry.local)) {
        push('COLLECTION_ENTRY_LOCAL', `${base}.local`, 'local must be an object')
      }
    })
  }

  if (collection.local !== undefined && !isPlainObject(collection.local)) {
    push('COLLECTION_LOCAL', 'local', 'local must be an object')
  }

  const credentials = assertCredentialFree(collection, 'collection')
  if (!credentials.ok) {
    push(
      'COLLECTION_CREDENTIAL',
      credentials.path ?? 'collection',
      'collections must not store credentials',
    )
  }

  return { ok: errors.length === 0, errors }
}

function uniqueStrings(values) {
  const result = []
  for (const value of values) {
    if (typeof value !== 'string' || result.includes(value)) continue
    result.push(value)
  }
  return result
}

function mergeLocalObjects(previous, incoming) {
  const previousObject = isPlainObject(previous) ? previous : undefined
  const incomingObject = isPlainObject(incoming) ? incoming : undefined
  if (!previousObject && !incomingObject) return undefined
  const result = { ...(previousObject ?? {}) }
  for (const [key, value] of Object.entries(incomingObject ?? {})) {
    const before = result[key]
    if (isPlainObject(before) && isPlainObject(value)) {
      result[key] = mergeLocalObjects(before, value)
    } else if (isPlainObject(value)) {
      result[key] = { ...value }
    } else {
      result[key] = value
    }
  }
  return result
}

function resolveNow(now) {
  if (now === undefined || now === null) return null
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * Merge a fresh favourite snapshot into the local index.
 *
 * Membership is replaced by the incoming snapshot, while local-only facts on
 * surviving entries (`noteIds`, `lastSeen`, an entry `local` object) and the
 * collection-level `local` object are preserved. This function never touches
 * notes or media files: removing an entry only removes an index row.
 *
 * @param {object|null|undefined} previous current local collection
 * @param {object} incoming fresh snapshot
 * @param {{now?: Date|number|string|(() => Date|number|string)}} [options]
 * @returns {object} merged collection candidate (validate before saving)
 */
export function mergeCollectionSnapshot(previous, incoming, { now } = {}) {
  const prior = isPlainObject(previous) ? normalizeCollection(previous) : null
  const next = normalizeCollection(incoming)

  const previousEntries = new Map()
  for (const entry of Array.isArray(prior?.entries) ? prior.entries : []) {
    if (isPlainObject(entry) && typeof entry.bvid === 'string') {
      previousEntries.set(entry.bvid, entry)
    }
  }

  const entries = Array.isArray(next.entries)
    ? next.entries.map((entry) => {
        if (!isPlainObject(entry)) return entry
        const before = previousEntries.get(entry.bvid)
        if (!before) return entry
        const merged = { ...entry }
        const previousNoteIds = Array.isArray(before.noteIds) ? before.noteIds : []
        const incomingNoteIds = Array.isArray(entry.noteIds) ? entry.noteIds : []
        const noteIds = uniqueStrings([...previousNoteIds, ...incomingNoteIds])
        if (noteIds.length > 0) merged.noteIds = noteIds
        if (entry.lastSeen === undefined && before.lastSeen !== undefined) {
          merged.lastSeen = before.lastSeen
        }
        if (before.local !== undefined || entry.local !== undefined) {
          const local = mergeLocalObjects(before.local, entry.local)
          if (local !== undefined) merged.local = local
        }
        return merged
      })
    : next.entries

  const nowIso = resolveNow(now)
  const updatedAt = nowIso ?? next.updatedAt ?? next.fetchedAt ?? prior?.updatedAt ?? null
  const fetchedAt = next.fetchedAt ?? updatedAt
  const mergedCollection = { ...next, entries, fetchedAt, updatedAt }
  if (prior?.local !== undefined || next.local !== undefined) {
    const local = mergeLocalObjects(prior?.local, next.local)
    if (local !== undefined) mergedCollection.local = local
  }
  return mergedCollection
}

function entryMatchesNote(entry, note) {
  if (!isPlainObject(entry) || !isPlainObject(note)) return false
  const noteId = typeof note.id === 'string' ? note.id : ''
  const source = isPlainObject(note.source) ? note.source : {}
  const bvid = typeof source.bvid === 'string' ? source.bvid : ''
  if (bvid !== '' && entry.bvid === bvid) return true
  return noteId !== '' && Array.isArray(entry.noteIds) && entry.noteIds.includes(noteId)
}

/**
 * Entries in one collection that point at a note, by BVID or by noteIds.
 *
 * @param {object} collection
 * @param {object} note NoteDocument
 * @returns {Array<object>} matching entries (empty when none)
 */
export function entriesForNote(collection, note) {
  if (!isPlainObject(collection) || !Array.isArray(collection.entries)) return []
  return collection.entries.filter((entry) => entryMatchesNote(entry, note))
}

/**
 * Collection ids whose entries point at a note. Accepts one collection or a
 * list; invalid items are skipped.
 *
 * @param {object|Array<object>} collections
 * @param {object} note
 * @returns {string[]}
 */
export function collectionIdsForNote(collections, note) {
  const list = Array.isArray(collections) ? collections : [collections]
  const ids = []
  for (const collection of list) {
    if (entriesForNote(collection, note).length === 0) continue
    if (typeof collection.id !== 'string' || ids.includes(collection.id)) continue
    ids.push(collection.id)
  }
  return ids
}

function cloneEntry(entry) {
  try {
    return structuredClone(entry)
  } catch {
    return { ...entry }
  }
}

/**
 * Compact, HTTP-safe collection summary. Entries are omitted by default; pass
 * `{ entries: true }` only for local diagnostics.
 *
 * @param {object} collection
 * @param {{entries?: boolean}} [options]
 * @returns {object}
 */
export function toCollectionSummary(collection, { entries = false } = {}) {
  const rows =
    isPlainObject(collection) && Array.isArray(collection.entries)
      ? collection.entries.filter(isPlainObject)
      : []
  const noteIds = new Set()
  for (const row of rows) {
    if (!Array.isArray(row.noteIds)) continue
    for (const noteId of row.noteIds) {
      if (typeof noteId === 'string') noteIds.add(noteId)
    }
  }
  const summary = {
    id: typeof collection?.id === 'string' ? collection.id : '',
    title: typeof collection?.title === 'string' ? collection.title : '',
    source: typeof collection?.source === 'string' ? collection.source : COLLECTION_SOURCE,
    sourceId:
      Number.isSafeInteger(collection?.sourceId) && collection.sourceId > 0
        ? collection.sourceId
        : null,
    counts: { entries: rows.length, notes: noteIds.size },
    updatedAt: typeof collection?.updatedAt === 'string' ? collection.updatedAt : null,
    fetchedAt: typeof collection?.fetchedAt === 'string' ? collection.fetchedAt : null,
  }
  // Keep only the safe, path/archive metadata bootstrap needs to mirror a
  // collection into the same stable directory. Render state such as dirName
  // and archivedAt is derived from local, but toCollectionSummary used to drop
  // it entirely: a newly synced fav_<id> then got a second title-named folder
  // on the next bootstrap, and renamed/archived rows lost their directory.
  if (isPlainObject(collection?.local)) {
    const local = {}
    if (typeof collection.local.dirName === 'string' && collection.local.dirName.trim()) {
      local.dirName = collection.local.dirName.trim()
    }
    if (typeof collection.local.archivedAt === 'string' && collection.local.archivedAt.trim()) {
      local.archivedAt = collection.local.archivedAt.trim()
    }
    if (Number.isSafeInteger(Number(collection.local.ownerMid)) && Number(collection.local.ownerMid) > 0) {
      local.ownerMid = Number(collection.local.ownerMid)
    }
    if (Object.keys(local).length > 0) summary.local = local
  }
  if (entries === true) summary.entries = rows.map(cloneEntry)
  return summary
}
