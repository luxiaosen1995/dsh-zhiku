/**
 * Regression tests for note placement and collection membership.
 *
 * Generated notes carry no explicit collectionIds; the store must derive the
 * membership from the favourite indexes so the note lands in its folder, and
 * reconciliation must move the one note when its video moves or leaves.
 * Every test uses a temporary workspace and a synthetic note fixture.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { COLLECTION_SCHEMA_VERSION } from '../src/collections.js'
import { applyReconcile, planReconcile } from '../src/reconcile.js'
import { createStore } from '../src/store.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))
const BVID = FIXTURE.source.bvid
const NOW = '2026-12-26T03:00:00.000Z'

function tempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-membership-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeStore(t) {
  return createStore({ workspacePath: tempWorkspace(t), dataDirName: '知库', now: () => new Date(NOW) })
}

function makeNote(id, overrides = {}) {
  const note = structuredClone(FIXTURE)
  note.id = id
  note.demo = false
  note.title = '归属回归 ' + id
  return Object.assign(note, overrides)
}

function makeCollection(id, title, bvids, updatedAt = NOW) {
  return {
    schemaVersion: COLLECTION_SCHEMA_VERSION,
    id,
    source: 'bilibili',
    sourceId: Number(id.slice('fav_'.length)),
    kind: 'favorite',
    title,
    entries: bvids.map((bvid) => ({ bvid, title: 'video ' + bvid })),
    fetchedAt: NOW,
    updatedAt,
    local: { dirName: id },
  }
}

function incoming(id, title, bvids) {
  return { id, title, entries: bvids.map((bvid) => ({ bvid })) }
}

test('a generated note without collectionIds is filed into its favourite folder once on save', (t) => {
  const store = makeStore(t)
  store.saveCollection(makeCollection('fav_110', '餐饮', [BVID]))
  const note = makeNote('note_membership_auto_01')
  assert.equal(Object.prototype.hasOwnProperty.call(note, 'collectionIds'), false)
  const saved = store.saveNote(note)
  assert.deepEqual(saved.note.collectionIds, ['fav_110'])
  assert.deepEqual(saved.note.collectionIds, saved.note.collectionIds.slice(), 'array survives validation')
  const expectedDir = path.join(store.paths.favoritesDir, 'fav_110', 'notes')
  assert.equal(saved.jsonPath, path.join(expectedDir, note.id + '.json'))
  assert.equal(saved.markdownPath, path.join(expectedDir, note.id + '.md'))
  assert.equal(fs.existsSync(saved.jsonPath), true)
  assert.equal(fs.existsSync(saved.markdownPath), true)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, note.id + '.json')), false)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, note.id + '.md')), false)
  assert.equal(store.getNote(note.id).collectionIds[0], 'fav_110')
  assert.equal(store.noteLocation(note.id).json, saved.jsonPath)
  assert.equal(store.noteLocation(note.id).markdown, saved.markdownPath)
  assert.equal(store.listNotes().filter((row) => row.id === note.id).length, 1)
})

test('a note with no matching favourite and an explicit empty membership stay in the shared notes directory', (t) => {
  const store = makeStore(t)
  store.saveCollection(makeCollection('fav_110', '餐饮', [BVID]))
  const orphan = makeNote('note_membership_orphan_01', { source: { ...FIXTURE.source, bvid: 'BV1aaaaaaaaa' } })
  const orphanSaved = store.saveNote(orphan)
  assert.equal(orphanSaved.jsonPath, path.join(store.paths.notesDir, orphan.id + '.json'))
  assert.equal(orphanSaved.note.collectionIds, undefined)
  const explicit = makeNote('note_membership_empty_01', { collectionIds: [] })
  const explicitSaved = store.saveNote(explicit)
  assert.equal(explicitSaved.jsonPath, path.join(store.paths.notesDir, explicit.id + '.json'))
  assert.deepEqual(explicitSaved.note.collectionIds, [])
})

test('reconciliation updates collectionIds and moves the one note without duplicating files', (t) => {
  const store = makeStore(t)
  store.saveCollection(makeCollection('fav_110', '餐饮', [BVID]))
  store.saveCollection(makeCollection('fav_220', '饮品', [BVID]))
  const note = makeNote('note_membership_move_01')
  const saved = store.saveNote(note)
  assert.deepEqual(saved.note.collectionIds, ['fav_110', 'fav_220'])
  assert.equal(saved.jsonPath, path.join(store.paths.favoritesDir, 'fav_110', 'notes', note.id + '.json'))
  const before = store.getNote(note.id)
  const collections = store.listCollections().map((row) => store.readCollection(row.id))
  // The video leaves the first favourite but stays in the second.
  const plan = planReconcile({
    collections,
    incoming: [incoming('fav_110', '餐饮', []), incoming('fav_220', '饮品', [BVID])],
    notes: [before],
    snapshotComplete: true,
    now: NOW,
  })
  assert.deepEqual(plan.noteUpdates, [{ noteId: note.id, collectionIds: ['fav_220'] }])
  const applied = applyReconcile(store, plan, { now: NOW })
  assert.equal(applied.ok, true, JSON.stringify(applied.errors))
  assert.deepEqual(applied.updatedNotes, [{ noteId: note.id, collectionIds: ['fav_220'] }])
  assert.deepEqual(applied.pendingNoteUpdates, [])
  assert.deepEqual(applied.errors, [])
  const after = store.getNote(note.id)
  assert.deepEqual(after.collectionIds, ['fav_220'])
  const movedJson = path.join(store.paths.favoritesDir, 'fav_220', 'notes', note.id + '.json')
  assert.equal(store.noteLocation(note.id).json, movedJson)
  assert.equal(store.noteLocation(note.id).markdown, path.join(store.paths.favoritesDir, 'fav_220', 'notes', note.id + '.md'))
  assert.equal(fs.existsSync(path.join(store.paths.favoritesDir, 'fav_110', 'notes', note.id + '.json')), false)
  assert.equal(fs.existsSync(path.join(store.paths.favoritesDir, 'fav_110', 'notes', note.id + '.md')), false)
  assert.equal(fs.existsSync(movedJson), true)
  assert.deepEqual(store.readCollection('fav_220').entries[0].noteIds, [note.id])
  assert.equal(store.readCollection('fav_110').entries.length, 0)
  assert.equal(store.listNotes().filter((row) => row.id === note.id).length, 1)
  // Removing it from the only favourite archives that folder and returns the
  // note to the shared notes directory: still one note, no ghosts.
  const fresh = store.listCollections().map((row) => store.readCollection(row.id))
  const removal = planReconcile({
    collections: fresh,
    incoming: [incoming('fav_110', '餐饮', [])],
    notes: [store.getNote(note.id)],
    snapshotComplete: true,
    now: NOW,
  })
  assert.deepEqual(removal.archived, ['fav_220'])
  assert.deepEqual(removal.noteUpdates, [{ noteId: note.id, collectionIds: [] }])
  const removed = applyReconcile(store, removal, { now: NOW })
  assert.equal(removed.ok, true, JSON.stringify(removed.errors))
  assert.deepEqual(removed.updatedNotes, [{ noteId: note.id, collectionIds: [] }])
  assert.deepEqual(store.getNote(note.id).collectionIds, [])
  assert.equal(store.noteLocation(note.id).json, path.join(store.paths.notesDir, note.id + '.json'))
  assert.equal(fs.existsSync(movedJson), false)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, note.id + '.json')), true)
  assert.equal(store.listNotes().filter((row) => row.id === note.id).length, 1)
})

test('a store without note writes still receives the pending membership updates', (t) => {
  const store = makeStore(t)
  const plan = planReconcile({
    collections: [],
    incoming: [incoming('fav_110', '餐饮', [BVID])],
    notes: [{ id: 'note_20261226_pend_01', source: { bvid: BVID } }],
    snapshotComplete: true,
    now: NOW,
  })
  assert.equal(plan.noteUpdates.length, 1)
  const applied = applyReconcile({ saveCollection: store.saveCollection }, plan, { now: NOW })
  assert.equal(applied.ok, true)
  assert.deepEqual(applied.updatedNotes, [])
  assert.deepEqual(applied.pendingNoteUpdates, plan.noteUpdates)
})

test('saving a note immediately updates entry noteIds, counts.notes and folder index mirror without reconcile', (t) => {
  const store = makeStore(t)
  store.saveCollection(makeCollection('fav_110', '美食', [BVID, 'BV1xx411c7aB']))
  store.saveCollection(makeCollection('fav_120', 'NAS', ['BV1xx411c7aC']))
  assert.equal(store.listCollections().find((c) => c.id === 'fav_110').counts.notes, 0)

  const n1 = makeNote('note_link_sync_01', { source: Object.assign({}, FIXTURE.source, { bvid: BVID }) })
  store.saveNote(n1)
  const c1 = store.readCollection('fav_110')
  assert.deepEqual(c1.entries.find((e) => e.bvid === BVID).noteIds, ['note_link_sync_01'])
  assert.equal(store.listCollections().find((c) => c.id === 'fav_110').counts.notes, 1, 'sidebar count reflects saved note immediately')
  const mirror = JSON.parse(fs.readFileSync(path.join(store.paths.favoritesDir, 'fav_110', 'index.json'), 'utf8'))
  assert.deepEqual(mirror.entries.find((e) => e.bvid === BVID).noteIds, ['note_link_sync_01'], 'folder index.json mirror updated')

  // Explicit collectionIds move links the new collection and unlinks the old one.
  store.saveNote(Object.assign({}, n1, { collectionIds: ['fav_110', 'fav_120'] }))
  assert.deepEqual(store.readCollection('fav_120').entries[0].noteIds, undefined, 'fav_120 does not contain this bvid so no unrelated entry is polluted')
  store.saveCollection(makeCollection('fav_120', 'NAS', ['BV1xx411c7aC', BVID]))
  store.saveNote(Object.assign({}, n1, { collectionIds: ['fav_120'] }))
  assert.equal(store.readCollection('fav_110').entries[0].noteIds, undefined, 'unlinked from previous collection')
  assert.deepEqual(store.readCollection('fav_120').entries.find((e) => e.bvid === BVID).noteIds, ['note_link_sync_01'])
  assert.equal(store.listCollections().find((c) => c.id === 'fav_110').counts.notes, 0)
  assert.equal(store.listCollections().find((c) => c.id === 'fav_120').counts.notes, 1)

  // Explicit [] (unfiled) removes it from all collections.
  store.saveNote(Object.assign({}, n1, { collectionIds: [] }))
  assert.equal(store.listCollections().find((c) => c.id === 'fav_120').counts.notes, 0)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, n1.id + '.json')), true)
})
