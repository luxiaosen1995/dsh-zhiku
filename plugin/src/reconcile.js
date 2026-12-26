/**
 * dsh-zhiku favourite reconciliation planner (P1, pure).
 *
 * `planReconcile` compares local collection indexes with a freshly fetched
 * favourite list and returns the complete plan without touching the disk:
 *   - new remote favourites → `created`
 *   - title changes → `renamed` (title only; local.dirName and folders stay)
 *   - remote-missing local favourites → `archived` **only** when the snapshot
 *     is complete (`snapshotComplete === true`); never deletes notes or media
 *   - previously archived favourites that reappear → `unarchived`
 *   - per-note membership across active collections → `noteMemberships`,
 *     primary moves → `moves`
 *
 * Archived favourites stay on disk (hidden, recoverable) and are excluded
 * from active note membership. Notes are matched by `note.source.bvid` (or
 * `note.bvid`). `applyReconcile` only writes collection indexes through an
 * existing store; moving note files stays with the P6 store integration.
 *
 * Pure ESM, node: built-ins only.
 */

import { canonicalJson } from './contracts.js'
import { COLLECTION_SCHEMA_VERSION, mergeCollectionSnapshot } from './collections.js'

const COLLECTION_ID_RE = /^fav_([1-9]\d{0,19})$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function resolveNowIso(now) {
  if (now === undefined || now === null) return new Date().toISOString()
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function cloneJsonSafe(value) {
  try {
    return structuredClone(value)
  } catch {
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }
}

function isArchivedCollection(collection) {
  return isPlainObject(collection?.local) && typeof collection.local.archivedAt === 'string'
}

function entryBvidsOf(collection) {
  if (!Array.isArray(collection?.entries)) return []
  return collection.entries
    .filter((entry) => isPlainObject(entry) && typeof entry.bvid === 'string')
    .map((entry) => entry.bvid)
}

function noteBvidOf(note) {
  if (!isPlainObject(note)) return ''
  const fromSource = isPlainObject(note.source) && typeof note.source.bvid === 'string' ? note.source.bvid : ''
  const direct = typeof note.bvid === 'string' ? note.bvid : ''
  const bvid = fromSource || direct
  return BVID_RE.test(bvid) ? bvid : ''
}

/** Canonical incoming favourite → a collection snapshot (no local fields). */
function incomingToSnapshot(raw) {
  if (!isPlainObject(raw)) return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const match = COLLECTION_ID_RE.exec(id)
  if (!match) return null
  const numeric = Number(match[1])
  const sourceId = Number.isSafeInteger(numeric) && numeric > 0 ? numeric : raw.sourceId
  const seen = new Set()
  const entries = []
  for (const row of Array.isArray(raw.entries) ? raw.entries : []) {
    if (!isPlainObject(row)) continue
    const bvid = typeof row.bvid === 'string' ? row.bvid.trim() : ''
    if (!BVID_RE.test(bvid) || seen.has(bvid)) continue
    seen.add(bvid)
    const entry = { bvid }
    if (Number.isSafeInteger(row.aid) && row.aid > 0) entry.aid = row.aid
    if (typeof row.title === 'string') entry.title = row.title
    if (typeof row.lastSeen === 'string') entry.lastSeen = row.lastSeen
    entries.push(entry)
  }
  const snapshot = {
    schemaVersion: COLLECTION_SCHEMA_VERSION,
    id,
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'bilibili',
    sourceId,
    title: typeof raw.title === 'string' ? raw.title.trim() : '',
    kind: 'favorite',
    entries,
  }
  return snapshot
}

function collectionContentKey(collection) {
  return canonicalJson({
    id: collection.id,
    title: collection.title,
    entries: Array.isArray(collection.entries) ? collection.entries : [],
    local: isPlainObject(collection.local) ? collection.local : null,
  })
}

/**
 * Compute a reconciliation plan. Pure: no disk access, no mutation of inputs.
 *
 * @param {object} input
 * @param {object[]} [input.collections] local collection indexes
 * @param {object[]} [input.incoming] remote favourites `{id,title,entries}`
 * @param {object[]} [input.notes] note documents or summaries
 * @param {boolean} [input.snapshotComplete] true only when the fetch was complete
 * @param {string|number|Date} [input.now]
 */
export function planReconcile(input = {}) {
  const {
    collections,
    incoming,
    notes,
    snapshotComplete,
    now,
  } = isPlainObject(input) ? input : {}
  const localList = Array.isArray(collections) ? collections.filter(isPlainObject) : []
  const incomingList = Array.isArray(incoming) ? incoming : []
  const noteList = Array.isArray(notes) ? notes.filter((note) => isPlainObject(note) && typeof note.id === 'string' && note.id) : []
  const complete = snapshotComplete === true
  const nowIso = resolveNowIso(now)
  const errors = []

  const localById = new Map()
  for (const collection of localList) {
    if (typeof collection.id !== 'string' || !collection.id) continue
    if (!localById.has(collection.id)) localById.set(collection.id, collection)
  }

  // Normalize + de-duplicate incoming (first occurrence wins).
  const incomingRows = []
  const incomingIds = new Set()
  for (const raw of incomingList) {
    const snapshot = incomingToSnapshot(raw)
    if (!snapshot) {
      errors.push({
        code: 'INVALID_COLLECTION_ID',
        id: isPlainObject(raw) && typeof raw.id === 'string' ? raw.id : null,
        message: 'incoming collection needs an id like fav_<digits>',
      })
      continue
    }
    if (incomingIds.has(snapshot.id)) continue
    incomingIds.add(snapshot.id)
    incomingRows.push(snapshot)
  }

  // Notes indexed by bvid (stable note order as given).
  const notesByBvid = new Map()
  for (const note of noteList) {
    const bvid = noteBvidOf(note)
    if (!bvid) continue
    if (!notesByBvid.has(bvid)) notesByBvid.set(bvid, [])
    const bucket = notesByBvid.get(bvid)
    if (!bucket.includes(note.id)) bucket.push(note.id)
  }

  const created = []
  const renamed = []
  const updated = []
  const archived = []
  const unarchived = []
  const kept = []
  const entriesToIndex = {}
  const nextIncoming = new Map()

  for (const snapshot of incomingRows) {
    const local = localById.get(snapshot.id) ?? null
    const merged = mergeCollectionSnapshot(local, snapshot, { now: nowIso })
    if (!isPlainObject(merged)) {
      errors.push({
        code: 'MERGE_FAILED',
        id: snapshot.id,
        message: 'could not merge collection snapshot',
      })
      continue
    }
    const next = cloneJsonSafe(merged)
    const incomingTitle = snapshot.title.trim() ? snapshot.title.trim() : null
    next.title = incomingTitle ?? (typeof local?.title === 'string' ? local.title : next.title)

    // Reappearing previously archived collection becomes active again.
    if (isArchivedCollection(local)) {
      unarchived.push(snapshot.id)
      if (isPlainObject(next.local)) {
        const localBlock = { ...next.local }
        delete localBlock.archivedAt
        if (Object.keys(localBlock).length > 0) next.local = localBlock
        else delete next.local
      }
    }

    // Rebuild entries[].noteIds from notes (match by bvid).
    const entries = Array.isArray(next.entries) ? next.entries.filter(isPlainObject) : []
    for (const entry of entries) {
      const matched = typeof entry.bvid === 'string' ? notesByBvid.get(entry.bvid) ?? [] : []
      if (matched.length > 0) entry.noteIds = matched.slice()
      else delete entry.noteIds
    }
    next.entries = entries

    nextIncoming.set(snapshot.id, next)
    entriesToIndex[snapshot.id] = entryBvidsOf(next)

    if (!local) {
      created.push(snapshot.id)
      continue
    }
    if (typeof local.title === 'string' && local.title !== next.title) {
      renamed.push({ id: snapshot.id, from: local.title, to: next.title })
    }
    if (collectionContentKey(local) !== collectionContentKey(next)) {
      updated.push(snapshot.id)
    }
  }

  // Collections present locally but missing from the incoming snapshot.
  const nextCollections = incomingRows
    .map((row) => nextIncoming.get(row.id))
    .filter(isPlainObject)
  const missingLocals = [...localById.values()]
    .filter((local) => !incomingIds.has(local.id))
    .sort((a, b) => a.id.localeCompare(b.id))
  for (const local of missingLocals) {
    const copy = cloneJsonSafe(local)
    entriesToIndex[local.id] = entryBvidsOf(copy)
    if (complete) {
      if (isArchivedCollection(local)) {
        // Already archived: keep as-is (idempotent repeat plans).
        nextCollections.push(copy)
        continue
      }
      copy.local = {
        ...(isPlainObject(copy.local) ? copy.local : {}),
        archivedAt: nowIso,
      }
      archived.push(local.id)
      updated.push(local.id)
      nextCollections.push(copy)
    } else {
      kept.push(local.id)
      nextCollections.push(copy)
    }
  }

  // Active membership: archived collections are excluded.
  const activeCollections = nextCollections.filter((collection) => !isArchivedCollection(collection))
  const noteMemberships = {}
  const moves = []
  const membershipChanges = []
  for (const note of noteList) {
    const bvid = noteBvidOf(note)
    const ids = []
    if (bvid) {
      for (const collection of activeCollections) {
        if (
          Array.isArray(collection.entries) &&
          collection.entries.some((entry) => isPlainObject(entry) && entry.bvid === bvid)
        ) {
          ids.push(collection.id)
        }
      }
    }
    noteMemberships[note.id] = ids
    // Only a recorded membership is a prior. Legacy notes written before the
    // field existed live in the shared notes/ directory (the store only
    // relocates a note from its collectionIds), so inferring a prior from the
    // local favourite entries hid the missing placement from reconciliation:
    // the move and the note update were never planned. Treat a missing field
    // as "not placed yet" so the first reconcile writes collectionIds and the
    // store moves the note into its folder.
    const priorRaw = Array.isArray(note.collectionIds)
      ? note.collectionIds.filter((id) => typeof id === 'string' && id)
      : []
    const before = [...new Set(priorRaw)]
    if (before.join('|') !== ids.join('|')) {
      membershipChanges.push({ noteId: note.id, from: before, to: ids })
    }
    const fromPrimary = before[0] ?? null
    const toPrimary = ids[0] ?? null
    if (fromPrimary !== toPrimary) {
      moves.push({ noteId: note.id, from: fromPrimary, to: toPrimary })
    }
  }

  return {
    ok: true,
    created,
    renamed,
    updated,
    archived,
    unarchived,
    kept,
    noteMemberships,
    moves,
    membershipChanges,
    noteUpdates: membershipChanges.map((row) => ({ noteId: row.noteId, collectionIds: row.to })),
    entriesToIndex,
    incomplete: !complete,
    collections: nextCollections,
    errors,
    now: nowIso,
  }
}

/**
 * Apply a reconcile plan through an existing store. Only created/renamed/
 * updated/archived/unarchived collections are written. Each `plan.noteUpdates`
 * entry is saved back to the note (`store.saveNote(..., { version: false })`),
 * which writes the note's collectionIds and relocates its JSON/Markdown into
 * the owning favourite folder (or back to shared notes/). Entries whose note
 * cannot be read yet stay in `pendingNoteUpdates`; failed writes are reported
 * in `errors` and stay pending for a retry.
 */
export function applyReconcile(store, plan, { now } = {}) {
  if (!store || typeof store.saveCollection !== 'function') {
    return { ok: false, code: 'STORE_UNSUPPORTED', message: 'store.saveCollection is required' }
  }
  if (!isPlainObject(plan) || !Array.isArray(plan.collections)) {
    return { ok: false, code: 'INVALID_PLAN', message: 'plan must come from planReconcile' }
  }
  const changedIds = new Set()
  for (const id of Array.isArray(plan.created) ? plan.created : []) changedIds.add(id)
  for (const row of Array.isArray(plan.renamed) ? plan.renamed : []) {
    changedIds.add(isPlainObject(row) ? row.id : row)
  }
  for (const key of ['archived', 'unarchived', 'updated']) {
    for (const id of Array.isArray(plan[key]) ? plan[key] : []) changedIds.add(id)
  }
  const savedCollections = []
  const errors = []
  for (const collection of plan.collections) {
    if (!isPlainObject(collection) || typeof collection.id !== 'string') continue
    if (!changedIds.has(collection.id)) continue
    try {
      store.saveCollection(collection)
      savedCollections.push(collection.id)
    } catch (cause) {
      errors.push({
        id: collection.id,
        code: cause && typeof cause.code === 'string' ? cause.code : 'COLLECTION_WRITE_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }
  // Membership follows the reconciled collections: write the note's new
  // collectionIds through the store, which also relocates its JSON/Markdown to
  // the owning favourite folder (or back to the shared notes directory).
  // Stores that cannot save notes still receive the untouched plan as pending
  // updates; a failed note write is reported and stays pending for retry.
  const updatedNotes = []
  const pendingNoteUpdates = []
  const noteUpdates = Array.isArray(plan.noteUpdates) ? plan.noteUpdates : []
  if (noteUpdates.length > 0) {
    if (typeof store.getNote !== 'function' || typeof store.saveNote !== 'function') {
      pendingNoteUpdates.push(...noteUpdates)
    } else {
      for (const update of noteUpdates) {
        if (!isPlainObject(update) || typeof update.noteId !== 'string' || !Array.isArray(update.collectionIds)) {
          errors.push({
            noteId: update?.noteId ?? null,
            code: 'INVALID_NOTE_MEMBERSHIP_UPDATE',
            message: 'note membership update needs noteId and a collectionIds array',
          })
          continue
        }
        const collectionIds = update.collectionIds.filter((id) => typeof id === 'string' && id)
        try {
          const note = store.getNote(update.noteId)
          if (!note || !isPlainObject(note)) {
            pendingNoteUpdates.push(update)
            continue
          }
          store.saveNote({ ...note, collectionIds }, { version: false })
          updatedNotes.push({ noteId: update.noteId, collectionIds })
        } catch (cause) {
          errors.push({
            noteId: update.noteId,
            code: cause && typeof cause.code === 'string' ? cause.code : 'NOTE_MEMBERSHIP_UPDATE_FAILED',
            message: cause instanceof Error ? cause.message : String(cause),
          })
          pendingNoteUpdates.push(update)
        }
      }
    }
  }
  return {
    ok: errors.length === 0,
    savedCollections,
    updatedNotes,
    pendingNoteUpdates,
    errors,
    at: resolveNowIso(now),
  }
}
