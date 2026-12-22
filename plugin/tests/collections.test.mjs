/**
 * Behavior tests for collection indexes (shared task-6).
 *
 * Run from the workspace root:
 *   node --test plugin/tests/collections.test.mjs
 *
 * No network access: every test uses a temporary workspace and, where a full
 * NoteDocument is needed, the offline demo fixture.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  COLLECTION_SCHEMA_VERSION,
  collectionIdForFavorite,
  collectionIdsForNote,
  entriesForNote,
  mergeCollectionSnapshot,
  normalizeCollection,
  toCollectionSummary,
  validateCollection,
} from '../src/collections.js'
import {
  PathError,
  collectionFile,
  ensureLayout,
  findMediaDir,
  mediaDirFor,
  resolvePaths,
} from '../src/paths.js'
import { StoreError, createStore } from '../src/store.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO_NOTE = JSON.parse(
  fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'),
)

const DEMO_BVID = DEMO_NOTE.source.bvid // BV1cZWu6ZENJ
const OTHER_BVID = 'BV1Gx411c7hQ'
const FIXED_NOW = () => new Date('2026-12-10T06:00:00.000Z')

function tempWorkspace(t, prefix = 'bili-notes-collections-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function makeStore(workspacePath) {
  return createStore({ workspacePath, now: FIXED_NOW })
}

function makeCollection(overrides = {}) {
  return {
    schemaVersion: COLLECTION_SCHEMA_VERSION,
    id: 'fav_3538925',
    source: 'bilibili',
    sourceId: 3538925,
    title: '辣子鸡收藏夹',
    kind: 'favorite',
    entries: [
      { bvid: DEMO_BVID, aid: 117591288843426, title: '辣子鸡' },
      { bvid: OTHER_BVID, aid: 8047632, title: '另一条视频' },
    ],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:05:00.000Z',
    ...overrides,
  }
}

function makeOtherNote() {
  const note = structuredClone(DEMO_NOTE)
  note.id = 'note_other_000001'
  note.title = '另一条视频的笔记'
  note.demo = false
  note.source = {
    ...note.source,
    bvid: OTHER_BVID,
    aid: 8047632,
    url: `https://www.bilibili.com/video/${OTHER_BVID}`,
    title: '另一条视频',
  }
  return note
}

function errorCodes(result) {
  return result.errors.map((entry) => entry.code)
}

// ---------------------------------------------------------------------------
// Ids and path safety
// ---------------------------------------------------------------------------

test('collection ids come from numeric media ids and are stably path-safe', () => {
  assert.equal(collectionIdForFavorite(3538925), 'fav_3538925')
  assert.equal(collectionIdForFavorite('3538925'), 'fav_3538925')
  assert.equal(collectionIdForFavorite(3538925), collectionIdForFavorite('3538925'))
  assert.equal(collectionIdForFavorite(7), 'fav_7')

  for (const invalid of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '',
    '0',
    '00123',
    'abc',
    '辣子鸡',
    '12/3',
    '../1',
    null,
    undefined,
    true,
    {},
  ]) {
    assert.throws(
      () => collectionIdForFavorite(invalid),
      (error) => error.code === 'INVALID_MEDIA_ID',
      `should reject ${JSON.stringify(invalid)}`,
    )
  }

  // Titles can never become path segments; digests only use safe characters.
  const id = collectionIdForFavorite(3538925)
  assert.equal(/^fav_[1-9]\d*$/.test(id), true)
  assert.equal(id.includes('/'), false)
  assert.equal(id.includes('\\'), false)
  assert.equal(path.basename(id), id)
})

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test('validateCollection accepts a canonical favourite and rejects contract violations', () => {
  const valid = validateCollection(makeCollection())
  assert.equal(valid.ok, true, JSON.stringify(valid.errors))
  assert.deepEqual(valid.errors, [])

  assert.equal(validateCollection(null).ok, false)
  assert.equal(validateCollection([]).ok, false)
  assert.equal(validateCollection('collection').ok, false)

  const cases = [
    [makeCollection({ schemaVersion: 2 }), 'COLLECTION_SCHEMA_VERSION'],
    [makeCollection({ source: 'youtube' }), 'COLLECTION_SOURCE'],
    [makeCollection({ kind: 'watch_later' }), 'COLLECTION_KIND'],
    [makeCollection({ sourceId: '3538925' }), 'COLLECTION_SOURCE_ID'],
    [makeCollection({ sourceId: 0 }), 'COLLECTION_SOURCE_ID'],
    [makeCollection({ id: 'fav_999' }), 'COLLECTION_ID_MISMATCH'],
    [makeCollection({ id: '收藏夹' }), 'COLLECTION_ID'],
    [makeCollection({ title: '   ' }), 'COLLECTION_TITLE'],
    [makeCollection({ fetchedAt: null }), 'COLLECTION_TIMESTAMP'],
    [makeCollection({ updatedAt: 'not-a-time' }), 'COLLECTION_TIMESTAMP'],
    [makeCollection({ entries: 'nope' }), 'COLLECTION_ENTRIES'],
    [makeCollection({ local: 'nope' }), 'COLLECTION_LOCAL'],
  ]
  for (const [collection, code] of cases) {
    const result = validateCollection(collection)
    assert.equal(result.ok, false, code)
    assert.ok(errorCodes(result).includes(code), `${code} in ${errorCodes(result)}`)
  }

  const badEntry = validateCollection(
    makeCollection({
      entries: [
        { bvid: 'not-a-bvid' },
        { bvid: DEMO_BVID, aid: 0 },
        { bvid: OTHER_BVID, noteIds: ['bad-note-id'] },
        { bvid: 'BV1Q541167Qg', local: 'nope' },
      ],
    }),
  )
  assert.equal(badEntry.ok, false)
  for (const code of [
    'COLLECTION_ENTRY_BVID',
    'COLLECTION_ENTRY_AID',
    'COLLECTION_ENTRY_NOTE_ID',
    'COLLECTION_ENTRY_LOCAL',
  ]) {
    assert.ok(errorCodes(badEntry).includes(code), `${code} in ${errorCodes(badEntry)}`)
  }

  const duplicate = validateCollection(
    makeCollection({
      entries: [{ bvid: DEMO_BVID }, { bvid: DEMO_BVID }],
    }),
  )
  assert.equal(duplicate.ok, false)
  assert.ok(errorCodes(duplicate).includes('COLLECTION_ENTRY_DUPLICATE'))
})

test('validateCollection reports credentials by path without echoing the value', () => {
  const withKey = validateCollection(makeCollection({ cookie: 'anything' }))
  assert.equal(withKey.ok, false)
  const keyError = withKey.errors.find((entry) => entry.code === 'COLLECTION_CREDENTIAL')
  assert.ok(keyError)
  assert.equal(keyError.path, 'collection.cookie')
  assert.equal(JSON.stringify(withKey).includes('anything'), false)

  const withValue = validateCollection(makeCollection({ title: 'SESSDATA=super-secret' }))
  assert.equal(withValue.ok, false)
  assert.ok(errorCodes(withValue).includes('COLLECTION_CREDENTIAL'))
  assert.equal(JSON.stringify(withValue).includes('super-secret'), false)
})

test('validateCollection never throws on circular input', () => {
  const collection = makeCollection()
  collection.local = collection
  collection.entries[0].local = collection.entries[0]
  assert.doesNotThrow(() => validateCollection(collection))
})

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

test('normalizeCollection derives ids, trims titles and keeps local fields', () => {
  const normalized = normalizeCollection({
    sourceId: '3538925',
    title: '  辣子鸡收藏夹  ',
    entries: [
      {
        bvid: DEMO_BVID,
        title: '辣子鸡',
        noteIds: ['note_demo_lajizi'],
        lastSeen: '2026-12-09T00:00:00.000Z',
        local: { pinned: true },
      },
    ],
    local: { syncCursor: 'abc' },
  })
  assert.equal(normalized.schemaVersion, COLLECTION_SCHEMA_VERSION)
  assert.equal(normalized.id, 'fav_3538925')
  assert.equal(normalized.sourceId, 3538925)
  assert.equal(normalized.source, 'bilibili')
  assert.equal(normalized.kind, 'favorite')
  assert.equal(normalized.title, '辣子鸡收藏夹')
  assert.equal(normalized.entries.length, 1)
  assert.deepEqual(normalized.entries[0].noteIds, ['note_demo_lajizi'])
  assert.deepEqual(normalized.entries[0].local, { pinned: true })
  assert.deepEqual(normalized.local, { syncCursor: 'abc' })

  const fromId = normalizeCollection({ id: 'fav_42', title: '四十号收藏夹' })
  assert.equal(fromId.id, 'fav_42')
  assert.equal(fromId.sourceId, 42)
  assert.deepEqual(fromId.entries, [])

  const empty = normalizeCollection(null)
  assert.equal(empty.schemaVersion, COLLECTION_SCHEMA_VERSION)
  assert.equal(empty.id, '')
  assert.equal(empty.kind, 'favorite')
  assert.equal(validateCollection(empty).ok, false)
})

// ---------------------------------------------------------------------------
// paths.js additions
// ---------------------------------------------------------------------------

test('layout creates collection and media directories and guards their paths', (t) => {
  const directory = tempWorkspace(t)
  const paths = resolvePaths({ workspacePath: directory })
  ensureLayout(paths)
  ensureLayout(paths) // idempotent

  assert.equal(fs.existsSync(paths.collectionsDir), true)
  assert.equal(fs.existsSync(paths.mediaDir), true)
  assert.equal(paths.collectionsDir, path.join(paths.dataRoot, 'collections'))
  assert.equal(paths.mediaDir, path.join(paths.dataRoot, 'media'))

  assert.equal(collectionFile(paths, 'fav_77'), path.join(paths.collectionsDir, 'fav_77.json'))
  for (const invalid of ['fav_01', 'fav_0', 'fav_', '../fav_1', 'fav_1/../../evil', 'x', '']) {
    assert.throws(
      () => collectionFile(paths, invalid),
      (error) => error instanceof PathError && error.code === 'INVALID_COLLECTION_ID',
      `collectionFile(${JSON.stringify(invalid)})`,
    )
  }

  const media = mediaDirFor(paths, DEMO_BVID)
  assert.equal(media, path.join(paths.mediaDir, DEMO_BVID))
  assert.equal(media.startsWith(paths.mediaDir + path.sep), true)
  for (const invalid of [
    `../${DEMO_BVID}`,
    `${DEMO_BVID}/..`,
    `${DEMO_BVID}/extra`,
    `${DEMO_BVID}\\..\\x`,
    'BVshort',
    '',
    null,
  ]) {
    assert.throws(
      () => mediaDirFor(paths, invalid),
      (error) => error instanceof PathError && (error.code === 'INVALID_BVID' || error.code === 'PATH_TRAVERSAL'),
      `mediaDirFor(${JSON.stringify(invalid)})`,
    )
  }

  // With a favourite, the cache belongs to that favourite's folder.
  const favouriteMedia = mediaDirFor(paths, DEMO_BVID, { title: '餐饮' })
  assert.equal(favouriteMedia, path.join(paths.dataRoot, '收藏夹', '餐饮', 'media', DEMO_BVID))
  fs.mkdirSync(favouriteMedia, { recursive: true })
  assert.equal(findMediaDir(paths, DEMO_BVID), favouriteMedia, 'a video cached in a favourite folder is found there')
  fs.mkdirSync(path.join(paths.mediaDir, OTHER_BVID), { recursive: true })
  assert.equal(findMediaDir(paths, OTHER_BVID), path.join(paths.mediaDir, OTHER_BVID), 'the legacy shared cache stays readable')
  assert.equal(findMediaDir(paths, 'BV1xx411c7mD'), '', 'an uncached video has no directory')
})

// ---------------------------------------------------------------------------
// store.js collection CRUD
// ---------------------------------------------------------------------------

test('store saves, lists, reads, reopens and deletes collection indexes', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)

  const older = makeCollection({
    sourceId: 110,
    id: 'fav_110',
    updatedAt: '2026-12-01T00:00:00.000Z',
  })
  const newer = makeCollection({
    sourceId: 111,
    id: 'fav_111',
    updatedAt: '2026-12-20T00:00:00.000Z',
  })
  assert.equal(store.saveCollection(older).ok, true)
  assert.equal(store.saveCollection(newer).ok, true)

  const listed = store.listCollections()
  assert.deepEqual(
    listed.map((entry) => entry.id),
    ['fav_111', 'fav_110'],
  )
  for (const summary of listed) {
    assert.deepEqual(Object.keys(summary).sort(), [
      'counts',
      'fetchedAt',
      'id',
      'source',
      'sourceId',
      'title',
      'updatedAt',
    ])
    assert.equal('entries' in summary, false)
  }
  assert.deepEqual(listed[0].counts, { entries: 2, notes: 0 })

  const read = store.readCollection('fav_111')
  assert.equal(read.id, 'fav_111')
  assert.equal(read.entries.length, 2)
  assert.equal(read.entries[0].bvid, DEMO_BVID)
  assert.equal(fs.existsSync(path.join(store.paths.collectionsDir, 'fav_111.json')), true)
  const olderRead = store.readCollection('fav_110')

  const leftovers = fs
    .readdirSync(store.paths.collectionsDir)
    .filter((file) => file.startsWith('.'))
  assert.deepEqual(leftovers, [])

  const reopened = makeStore(directory)
  assert.equal(reopened.listCollections().length, 2)
  assert.deepEqual(reopened.readCollection('fav_110'), olderRead)
  assert.deepEqual(reopened.readCollection('fav_111'), read)
  assert.deepEqual(
    reopened.listCollections().map((entry) => entry.id),
    ['fav_111', 'fav_110'],
  )

  assert.equal(store.deleteCollection('fav_111').ok, true)
  assert.equal(store.getCollection('fav_111'), null)
  assert.throws(
    () => store.readCollection('fav_111'),
    (error) => error instanceof StoreError && error.code === 'COLLECTION_NOT_FOUND',
  )
  assert.equal(store.deleteCollection('fav_111').code, 'COLLECTION_NOT_FOUND')
  assert.deepEqual(
    store.listCollections().map((entry) => entry.id),
    ['fav_110'],
  )
})

test('a note follows the favourite that owns it', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveCollection(makeCollection({ sourceId: 110, id: 'fav_110', title: '餐饮' }))
  const note = structuredClone(DEMO_NOTE)
  note.collectionIds = ['fav_110']
  const saved = store.saveNote(note, { markdown: true })
  const folder = path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes', `${note.id}.json`)
  assert.equal(saved.jsonPath, folder, 'the note is written inside its favourite folder')
  assert.equal(fs.existsSync(path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes', `${note.id}.md`)), true)
  assert.equal(store.getNote(note.id).id, note.id, 'reads find the note in its favourite folder')
  note.collectionIds = []
  const moved = store.saveNote(note, { markdown: true })
  assert.equal(moved.jsonPath, path.join(store.paths.dataRoot, 'notes', `${note.id}.json`), 'a note without a favourite returns to the shared directory')
  assert.equal(fs.existsSync(folder), false, 'the old copy is removed when the note moves')
})

test('applyFavoriteRemovals mirrors only confirmed fav-remove steps', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const collection = makeCollection({ sourceId: 110, id: 'fav_110' })
  store.saveCollection(collection)
  const result = store.applyFavoriteRemovals([
    { action: 'fav-remove', ok: true, folderId: 110, bvid: DEMO_BVID },
    { action: 'fav-remove', ok: false, folderId: 110, bvid: OTHER_BVID },
    { action: 'fav-remove', ok: false, code: 'OK', requestSent: false, folderId: 110, bvid: OTHER_BVID },
    { action: 'fav-remove', ok: false, code: 'RATE_LIMITED', requestSent: true, folderId: 110, bvid: OTHER_BVID },
    { action: 'fav-add', ok: true, folderId: 110, bvid: OTHER_BVID },
  ])
  assert.equal(result.updated.length, 1)
  assert.equal(result.updated[0].removed, 1)
  const read = store.readCollection('fav_110')
  assert.equal(read.entries.length, 1)
  assert.equal(read.entries[0].bvid, OTHER_BVID)
})

test('saveCollection fills timestamps, validates, and refuses credentials', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)

  const saved = store.saveCollection({ sourceId: 77, title: '新建收藏夹' })
  assert.equal(saved.ok, true)
  assert.equal(saved.collection.id, 'fav_77')
  assert.equal(saved.collection.updatedAt, '2026-12-10T06:00:00.000Z')
  assert.equal(saved.collection.fetchedAt, saved.collection.updatedAt)
  assert.equal(store.readCollection('fav_77').title, '新建收藏夹')

  assert.throws(
    () =>
      store.saveCollection(
        makeCollection({ entries: [{ bvid: DEMO_BVID }, { bvid: DEMO_BVID }] }),
      ),
    (error) =>
      error instanceof StoreError &&
      error.code === 'INVALID_COLLECTION' &&
      error.details.errors.some((entry) => entry.code === 'COLLECTION_ENTRY_DUPLICATE'),
  )
  assert.throws(
    () => store.saveCollection(makeCollection({ cookie: 'SESSDATA=abc' })),
    (error) => error instanceof StoreError && error.code === 'CREDENTIAL_IN_COLLECTION',
  )
  assert.throws(
    () => store.saveCollection(null),
    (error) => error instanceof StoreError && error.code === 'INVALID_COLLECTION',
  )
})

test('collections are indexes: deleting one never deletes notes or media', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  store.saveNote(structuredClone(DEMO_NOTE))
  const noteFile = path.join(store.paths.notesDir, `${DEMO_NOTE.id}.json`)
  const noteBytes = fs.readFileSync(noteFile, 'utf8')

  const media = mediaDirFor(store.paths, DEMO_BVID)
  fs.mkdirSync(media, { recursive: true })
  const mediaFile = path.join(media, 'video.mp4')
  fs.writeFileSync(mediaFile, 'cached-media-bytes', 'utf8')

  store.saveCollection(makeCollection())
  assert.equal(store.listNotes().length, 1)
  assert.equal(store.listNotes({ collectionId: 'fav_3538925' }).length, 1)

  // One note file and one markdown file, no per-collection copies.
  assert.deepEqual(
    fs.readdirSync(store.paths.notesDir).sort(),
    [`${DEMO_NOTE.id}.json`, `${DEMO_NOTE.id}.md`].sort(),
  )

  assert.equal(store.deleteCollection('fav_3538925').ok, true)
  assert.equal(fs.readFileSync(noteFile, 'utf8'), noteBytes)
  assert.equal(fs.readFileSync(mediaFile, 'utf8'), 'cached-media-bytes')
  assert.equal(store.listNotes().length, 1)
  assert.deepEqual(store.listCollections(), [])
})

// ---------------------------------------------------------------------------
// listNotes({collectionId})
// ---------------------------------------------------------------------------

test('listNotes filters by collection bvid and by noteIds, keeping old filters', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  store.saveNote(structuredClone(DEMO_NOTE))
  store.saveNote(makeOtherNote())

  store.saveCollection(
    makeCollection({
      sourceId: 1,
      id: 'fav_1',
      entries: [{ bvid: DEMO_BVID }],
    }),
  )
  store.saveCollection(
    makeCollection({
      sourceId: 2,
      id: 'fav_2',
      entries: [{ bvid: OTHER_BVID }],
    }),
  )
  store.saveCollection(
    makeCollection({
      sourceId: 3,
      id: 'fav_3',
      entries: [{ bvid: OTHER_BVID, noteIds: ['note_demo_lajizi'] }],
    }),
  )

  const ids = (filter) => store.listNotes(filter).map((entry) => entry.id)

  assert.deepEqual(ids({ collectionId: 'fav_1' }), ['note_demo_lajizi'])
  assert.deepEqual(ids({ collectionId: 'fav_2' }), ['note_other_000001'])
  assert.deepEqual(
    ids({ collectionId: 'fav_3' }).sort(),
    ['note_demo_lajizi', 'note_other_000001'],
  )

  // Existing filters still compose with the collection filter.
  assert.deepEqual(ids({ collectionId: 'fav_1', demo: true }), ['note_demo_lajizi'])
  assert.deepEqual(ids({ collectionId: 'fav_1', demo: false }), [])
  assert.deepEqual(ids({ collectionId: 'fav_1', pending: true }), ['note_demo_lajizi'])
  assert.deepEqual(ids({ collectionId: 'fav_1', template: 'cooking' }), ['note_demo_lajizi'])
  assert.deepEqual(ids({ collectionId: 'fav_1', query: '辣子鸡' }), ['note_demo_lajizi'])
  assert.deepEqual(ids({ collectionId: 'fav_1', query: '完全不存在' }), [])
  assert.equal(ids({ collectionId: 'fav_3', limit: 1 }).length, 1)

  const missing = store.saveCollection({
    sourceId: 4,
    title: '空收藏夹',
    entries: [],
  })
  assert.equal(missing.ok, true)
  assert.deepEqual(ids({ collectionId: 'fav_4' }), [])

  assert.throws(
    () => store.listNotes({ collectionId: 'fav_999' }),
    (error) => error instanceof StoreError && error.code === 'COLLECTION_NOT_FOUND',
  )
  assert.throws(
    () => store.listNotes({ collectionId: 'not-an-id' }),
    (error) => error instanceof PathError && error.code === 'INVALID_COLLECTION_ID',
  )
  assert.throws(
    () => store.listNotes({ collectionId: 42 }),
    (error) => error instanceof StoreError && error.code === 'INVALID_COLLECTION_ID',
  )
})

// ---------------------------------------------------------------------------
// mergeCollectionSnapshot
// ---------------------------------------------------------------------------

test('merge replaces membership but preserves noteIds, lastSeen and local objects', () => {
  const previous = makeCollection({
    entries: [
      {
        bvid: DEMO_BVID,
        aid: 117591288843426,
        title: '旧标题',
        noteIds: ['note_demo_lajizi'],
        lastSeen: '2026-12-09T00:00:00.000Z',
        local: { pinned: true, meta: { a: 1, b: 2 } },
      },
      { bvid: OTHER_BVID, noteIds: ['note_other_000001'] },
    ],
    local: { syncCursor: 'abc', nested: { keep: 1, replace: 'old' } },
  })
  const incoming = makeCollection({
    title: '新收藏夹名',
    entries: [
      { bvid: DEMO_BVID, aid: 117591288843426, title: '新标题' },
      { bvid: 'BV1Q541167Qg', title: '新加入的视频' },
    ],
    local: { nested: { replace: 'new' } },
    updatedAt: '2026-12-10T05:30:00.000Z',
  })

  const merged = mergeCollectionSnapshot(previous, incoming, {
    now: new Date('2026-12-10T06:30:00.000Z'),
  })
  assert.equal(merged.title, '新收藏夹名')
  assert.deepEqual(
    merged.entries.map((entry) => entry.bvid),
    [DEMO_BVID, 'BV1Q541167Qg'],
  )
  assert.equal(merged.entries[0].title, '新标题')
  assert.deepEqual(merged.entries[0].noteIds, ['note_demo_lajizi'])
  assert.equal(merged.entries[0].lastSeen, '2026-12-09T00:00:00.000Z')
  assert.deepEqual(merged.entries[0].local, { pinned: true, meta: { a: 1, b: 2 } })
  assert.equal(merged.updatedAt, '2026-12-10T06:30:00.000Z')
  assert.equal(merged.fetchedAt, '2026-12-10T05:00:00.000Z')
  assert.deepEqual(merged.local, {
    syncCursor: 'abc',
    nested: { keep: 1, replace: 'new' },
  })
  assert.equal(validateCollection(merged).ok, true)

  // Empty snapshot empties membership but leaves local bookkeeping intact.
  const emptied = mergeCollectionSnapshot(merged, makeCollection({ entries: [] }), {
    now: '2026-12-11T00:00:00.000Z',
  })
  assert.deepEqual(emptied.entries, [])
  assert.deepEqual(emptied.local, merged.local)
  assert.equal(emptied.updatedAt, '2026-12-11T00:00:00.000Z')

  // Without a previous index the incoming snapshot is normalized as-is.
  const fresh = mergeCollectionSnapshot(null, incoming, { now: '2026-12-10T07:00:00.000Z' })
  assert.equal(validateCollection(fresh).ok, true)
  assert.equal(fresh.updatedAt, '2026-12-10T07:00:00.000Z')
})

test('merge never deletes the canonical note or media file', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  store.saveNote(makeOtherNote())
  const noteFile = path.join(store.paths.notesDir, 'note_other_000001.json')
  const media = mediaDirFor(store.paths, OTHER_BVID)
  fs.mkdirSync(media, { recursive: true })
  fs.writeFileSync(path.join(media, 'video.mp4'), 'bytes', 'utf8')

  const previous = makeCollection({
    entries: [{ bvid: OTHER_BVID, noteIds: ['note_other_000001'] }],
  })
  store.saveCollection(previous)
  const merged = mergeCollectionSnapshot(previous, makeCollection({ entries: [] }))
  store.saveCollection(merged)

  assert.equal(fs.existsSync(noteFile), true)
  assert.equal(fs.existsSync(path.join(media, 'video.mp4')), true)
  assert.deepEqual(store.listNotes().map((entry) => entry.id), ['note_other_000001'])
  assert.deepEqual(store.readCollection('fav_3538925').entries, [])
})

// ---------------------------------------------------------------------------
// Note lookups and summaries
// ---------------------------------------------------------------------------

test('entriesForNote and collectionIdsForNote resolve by bvid and by noteIds', () => {
  const demo = structuredClone(DEMO_NOTE)
  const other = makeOtherNote()
  const byBvid = { id: 'fav_1', entries: [{ bvid: DEMO_BVID }] }
  const byNoteId = {
    id: 'fav_2',
    entries: [{ bvid: OTHER_BVID, noteIds: ['note_demo_lajizi'] }],
  }
  const unrelated = { id: 'fav_3', entries: [{ bvid: 'BV1Q541167Qg' }] }

  assert.deepEqual(entriesForNote(byBvid, demo), [{ bvid: DEMO_BVID }])
  assert.deepEqual(entriesForNote(byNoteId, demo), byNoteId.entries)
  assert.deepEqual(entriesForNote(unrelated, demo), [])
  assert.deepEqual(entriesForNote(null, demo), [])
  assert.deepEqual(entriesForNote(byBvid, null), [])

  assert.deepEqual(collectionIdsForNote([byBvid, byNoteId, unrelated], demo), ['fav_1', 'fav_2'])
  assert.deepEqual(collectionIdsForNote(byBvid, demo), ['fav_1'])
  assert.deepEqual(collectionIdsForNote([byBvid, byBvid], other), [])
})

test('toCollectionSummary is HTTP-safe and omits entries by default', () => {
  const collection = makeCollection({
    entries: [
      { bvid: DEMO_BVID, noteIds: ['note_demo_lajizi', 'note_other_000001'] },
      { bvid: OTHER_BVID, noteIds: ['note_other_000001'] },
      { bvid: 'BV1Q541167Qg' },
    ],
    local: { internal: true },
  })
  const summary = toCollectionSummary(collection)
  assert.deepEqual(summary, {
    id: 'fav_3538925',
    title: '辣子鸡收藏夹',
    source: 'bilibili',
    sourceId: 3538925,
    counts: { entries: 3, notes: 2 },
    updatedAt: '2026-12-10T05:05:00.000Z',
    fetchedAt: '2026-12-10T05:00:00.000Z',
  })
  assert.equal(JSON.stringify(summary).includes('internal'), false)
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary)

  const withEntries = toCollectionSummary(collection, { entries: true })
  assert.equal(withEntries.entries.length, 3)
  withEntries.entries[0].bvid = 'BV1Q541167Qg'
  assert.equal(collection.entries[0].bvid, DEMO_BVID)
})

// ---------------------------------------------------------------------------
// Corruption and migration
// ---------------------------------------------------------------------------

test('corrupted or mismatched collection files surface as StoreError, never skipped', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)

  store.saveCollection(makeCollection({ sourceId: 1, id: 'fav_1' }))
  fs.writeFileSync(path.join(store.paths.collectionsDir, 'fav_9.json'), '{broken json', 'utf8')
  assert.throws(
    () => store.listCollections(),
    (error) => error instanceof StoreError && error.code === 'COLLECTION_PARSE_ERROR',
  )
  assert.throws(
    () => store.readCollection('fav_9'),
    (error) => error instanceof StoreError && error.code === 'COLLECTION_PARSE_ERROR',
  )

  fs.writeFileSync(
    path.join(store.paths.collectionsDir, 'fav_9.json'),
    `${JSON.stringify(
      makeCollection({
        sourceId: 9,
        id: 'fav_9',
        entries: [{ bvid: DEMO_BVID }, { bvid: DEMO_BVID }],
      }),
    )}\n`,
    'utf8',
  )
  assert.throws(
    () => store.listCollections(),
    (error) =>
      error instanceof StoreError &&
      error.code === 'COLLECTION_SCHEMA_ERROR' &&
      error.details.errors.some((entry) => entry.code === 'COLLECTION_ENTRY_DUPLICATE'),
  )

  fs.writeFileSync(
    path.join(store.paths.collectionsDir, 'fav_8.json'),
    `${JSON.stringify(makeCollection({ sourceId: 9, id: 'fav_9' }))}\n`,
    'utf8',
  )
  assert.throws(
    () => store.listCollections(),
    (error) => error instanceof StoreError && error.code === 'COLLECTION_FILE_MISMATCH',
  )
})

test('an existing note stays valid and visible without any collection (migration)', (t) => {
  const directory = tempWorkspace(t)
  const seeded = makeStore(directory)
  seeded.saveNote(structuredClone(DEMO_NOTE))
  const noteFile = path.join(seeded.paths.notesDir, `${DEMO_NOTE.id}.json`)
  const before = fs.readFileSync(noteFile, 'utf8')

  // A fresh open must create only the new directories; no fake collection,
  // no rewrite of the existing note or kb.
  const reopened = makeStore(directory)
  assert.deepEqual(reopened.listCollections(), [])
  assert.equal(fs.existsSync(reopened.paths.collectionsDir), true)
  assert.equal(fs.existsSync(reopened.paths.mediaDir), true)
  assert.deepEqual(fs.readdirSync(reopened.paths.collectionsDir), [])
  assert.equal(fs.readFileSync(noteFile, 'utf8'), before)
  assert.equal(reopened.listNotes().length, 1)
  assert.equal(reopened.listNotes()[0].id, 'note_demo_lajizi')
  assert.equal(reopened.readNote('note_demo_lajizi').id, 'note_demo_lajizi')
})
