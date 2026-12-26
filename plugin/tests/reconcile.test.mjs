/**
 * Behavior tests for the pure favourite reconciliation planner and the store
 * apply helper. No network; temporary workspace only.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { applyReconcile, planReconcile } from '../src/reconcile.js'
import { createStore } from '../src/store.js'

const B1 = 'BV1Gx411c7hQ'
const B2 = 'BV1cZWu6ZENJ'
const B3 = 'BV1JU9zSBVc3'
const NOW = '2026-12-16T06:00:00.000Z'
const OLD = '2026-01-01T00:00:00.000Z'

const NOTE_A = 'note_20261216_aaa111'
const NOTE_B = 'note_20261216_bbb222'
const NOTE_C = 'note_20261216_ccc333'

function localCollection(id, title, entries, local) {
  const row = {
    schemaVersion: 1,
    id,
    source: 'bilibili',
    sourceId: Number(id.slice('fav_'.length)),
    kind: 'favorite',
    title,
    entries,
    fetchedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
  if (local) row.local = local
  return row
}

function fixtureInput() {
  return {
    collections: [
      localCollection('fav_100', '老名字', [{ bvid: B1, noteIds: [NOTE_A] }], { dirName: '旧目录' }),
      localCollection('fav_200', '已存在', [{ bvid: B2, noteIds: [NOTE_B] }]),
      localCollection('fav_300', '将被归档', [{ bvid: B1, noteIds: [NOTE_A] }]),
    ],
    incoming: [
      { id: 'fav_100', title: '新名字', source: 'bilibili', media_count: 2, entries: [{ bvid: B1, title: '视频一' }, { bvid: B2, title: '视频二' }] },
      { id: 'fav_200', title: '已存在', entries: [{ bvid: B2 }] },
      { id: 'fav_400', title: '新收藏夹', entries: [{ bvid: B3, title: '视频三' }] },
    ],
    notes: [
      { id: NOTE_A, source: { bvid: B1 } },
      { id: NOTE_B, source: { bvid: B2 } },
      { id: NOTE_C, bvid: B3 },
    ],
    now: NOW,
  }
}

function tempWorkspace(t, prefix = 'bili-notes-reconcile-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

test('planReconcile creates, renames, archives and keeps stable folders', () => {
  const input = fixtureInput()
  const snapshot = structuredClone({ ...input, snapshotComplete: true })
  const plan = planReconcile(snapshot)

  assert.equal(plan.ok, true)
  assert.deepEqual(plan.created, ['fav_400'])
  assert.deepEqual(plan.renamed, [{ id: 'fav_100', from: '老名字', to: '新名字' }])
  assert.deepEqual(plan.archived, ['fav_300'])
  assert.deepEqual(plan.unarchived, [])
  assert.deepEqual(plan.kept, [])
  assert.deepEqual(plan.errors, [])
  assert.equal(plan.incomplete, false)

  const byId = new Map(plan.collections.map((row) => [row.id, row]))
  assert.deepEqual(plan.collections.map((row) => row.id), ['fav_100', 'fav_200', 'fav_400', 'fav_300'])
  const renamed = byId.get('fav_100')
  assert.equal(renamed.title, '新名字')
  assert.equal(renamed.local.dirName, '旧目录', 'rename only touches title; the folder stays')
  assert.deepEqual(renamed.entries.map((entry) => entry.bvid), [B1, B2])
  assert.deepEqual(renamed.entries.map((entry) => entry.noteIds), [[NOTE_A], [NOTE_B]])
  assert.equal(Object.prototype.hasOwnProperty.call(renamed, 'media_count'), false)

  const archived = byId.get('fav_300')
  assert.equal(archived.title, '将被归档')
  assert.equal(archived.local.archivedAt, NOW)
  assert.deepEqual(archived.entries.map((entry) => entry.bvid), [B1], 'archiving never deletes entries or notes')

  const created = byId.get('fav_400')
  assert.equal(created.title, '新收藏夹')
  assert.deepEqual(created.entries[0].noteIds, [NOTE_C])

  assert.deepEqual(plan.entriesToIndex, {
    fav_100: [B1, B2],
    fav_200: [B2],
    fav_400: [B3],
    fav_300: [B1],
  })
  assert.equal(Object.keys(plan.noteMemberships).length, 3)
  assert.deepEqual(plan.deleted, undefined)

  // Inputs are never mutated.
  assert.deepEqual(snapshot, { ...input, snapshotComplete: true })
})

test('planReconcile maps multi-membership and note moves deterministically', () => {
  const plan = planReconcile({ ...fixtureInput(), snapshotComplete: true })
  assert.deepEqual(plan.noteMemberships, {
    [NOTE_A]: ['fav_100'],
    [NOTE_B]: ['fav_100', 'fav_200'],
    [NOTE_C]: ['fav_400'],
  })
  // None of the fixture notes records collectionIds: legacy notes count as
  // unplaced (they physically live in shared notes/), never as already placed
  // merely because a local folder contains their bvid.
  assert.deepEqual(plan.moves, [
    { noteId: NOTE_A, from: null, to: 'fav_100' },
    { noteId: NOTE_B, from: null, to: 'fav_100' },
    { noteId: NOTE_C, from: null, to: 'fav_400' },
  ])
  const changeA = plan.membershipChanges.find((row) => row.noteId === NOTE_A)
  assert.deepEqual(changeA.from, [])
  assert.deepEqual(changeA.to, ['fav_100'])
  assert.deepEqual(plan.noteUpdates, [
    { noteId: NOTE_A, collectionIds: ['fav_100'] },
    { noteId: NOTE_B, collectionIds: ['fav_100', 'fav_200'] },
    { noteId: NOTE_C, collectionIds: ['fav_400'] },
  ])

  // Explicit prior collectionIds on the note take precedence.
  const explicit = planReconcile({
    collections: [localCollection('fav_200', '已存在', [{ bvid: B2 }])],
    incoming: [{ id: 'fav_100', title: '甲', entries: [{ bvid: B2 }] }],
    notes: [{ id: NOTE_B, source: { bvid: B2 }, collectionIds: ['fav_200'] }],
    snapshotComplete: true,
    now: NOW,
  })
  assert.deepEqual(explicit.noteMemberships[NOTE_B], ['fav_100'])
  assert.deepEqual(explicit.moves, [{ noteId: NOTE_B, from: 'fav_200', to: 'fav_100' }])
})

test('incomplete snapshots never archive local collections', () => {
  for (const flag of [false, undefined, 'yes']) {
    const plan = planReconcile({ ...fixtureInput(), snapshotComplete: flag })
    assert.deepEqual(plan.archived, [], `archived must be empty for ${String(flag)}`)
    assert.deepEqual(plan.kept, ['fav_300'])
    assert.equal(plan.incomplete, true)
    const kept = plan.collections.find((row) => row.id === 'fav_300')
    assert.equal(kept.local?.archivedAt, undefined)
    assert.deepEqual(kept.entries.map((entry) => entry.bvid), [B1])
    assert.deepEqual(plan.noteMemberships[NOTE_A], ['fav_100', 'fav_300'])
  }
})

test('archive is idempotent and unarchive clears archivedAt', () => {
  const first = planReconcile({ ...fixtureInput(), snapshotComplete: true })
  assert.deepEqual(first.archived, ['fav_300'])

  // Feeding the archived plan back in (with the note updates applied) does not
  // re-archive or bump the stamp.
  const persistedNotes = fixtureInput().notes.map((note) => ({
    ...note,
    collectionIds: first.noteMemberships[note.id] ?? [],
  }))
  const again = planReconcile({
    collections: first.collections,
    incoming: fixtureInput().incoming,
    notes: persistedNotes,
    snapshotComplete: true,
    now: '2026-12-17T00:00:00.000Z',
  })
  assert.deepEqual(again.archived, [])
  assert.deepEqual(again.created, [])
  assert.deepEqual(again.renamed, [])
  assert.deepEqual(again.moves, [])
  assert.deepEqual(again.noteUpdates, [])
  assert.equal(again.collections.find((row) => row.id === 'fav_300').local.archivedAt, NOW)
  assert.deepEqual(again.noteMemberships, first.noteMemberships)

  // A previously archived favourite that reappears is unarchived.
  const back = planReconcile({
    collections: [
      localCollection('fav_500', '回归', [{ bvid: B1 }], { archivedAt: OLD, dirName: '旧五号' }),
      localCollection('fav_600', '回归无目录', [{ bvid: B2 }], { archivedAt: OLD }),
    ],
    incoming: [
      { id: 'fav_500', title: '回归', entries: [{ bvid: B1 }] },
      { id: 'fav_600', title: '回归无目录', entries: [{ bvid: B2 }] },
    ],
    notes: [{ id: NOTE_A, source: { bvid: B1 } }],
    snapshotComplete: true,
    now: NOW,
  })
  assert.deepEqual(back.unarchived, ['fav_500', 'fav_600'])
  assert.deepEqual(back.archived, [])
  const fav500 = back.collections.find((row) => row.id === 'fav_500')
  assert.equal(fav500.local.archivedAt, undefined)
  assert.equal(fav500.local.dirName, '旧五号')
  const fav600 = back.collections.find((row) => row.id === 'fav_600')
  assert.equal(fav600.local, undefined)
  assert.deepEqual(back.noteMemberships[NOTE_A], ['fav_500'])
})

test('missing local favourites already archived stay archived without re-listing', () => {
  const plan = planReconcile({
    collections: [
      localCollection('fav_700', '早就归档', [{ bvid: B1 }], { archivedAt: OLD }),
      localCollection('fav_800', '仍在', [{ bvid: B2 }]),
    ],
    incoming: [{ id: 'fav_800', title: '仍在', entries: [{ bvid: B2 }] }],
    notes: [{ id: NOTE_A, source: { bvid: B1 } }, { id: NOTE_B, source: { bvid: B2 } }],
    snapshotComplete: true,
    now: NOW,
  })
  assert.deepEqual(plan.archived, [])
  assert.deepEqual(plan.kept, [])
  const old = plan.collections.find((row) => row.id === 'fav_700')
  assert.equal(old.local.archivedAt, OLD)
  assert.equal(plan.entriesToIndex.fav_700[0], B1)
  assert.deepEqual(plan.noteMemberships[NOTE_A], [], 'archived favourites are not active membership')
  assert.deepEqual(plan.noteMemberships[NOTE_B], ['fav_800'])
})

test('planReconcile is deterministic, pure and tolerant of bad input', () => {
  const input = { ...fixtureInput(), snapshotComplete: true }
  const before = structuredClone(input)
  const first = planReconcile(input)
  const second = planReconcile(input)
  assert.deepEqual(first, second)
  assert.deepEqual(input, before)

  // Applying the plan and reconciling again is stable (no further changes);
  // applying means persisting the planned note membership back onto the notes.
  const persistedNotes = input.notes.map((note) => ({
    ...note,
    collectionIds: first.noteMemberships[note.id] ?? [],
  }))
  const next = planReconcile({
    collections: first.collections,
    incoming: input.incoming,
    notes: persistedNotes,
    snapshotComplete: true,
    now: '2026-12-18T00:00:00.000Z',
  })
  assert.deepEqual(next.created, [])
  assert.deepEqual(next.renamed, [])
  assert.deepEqual(next.archived, [])
  assert.deepEqual(next.unarchived, [])
  assert.deepEqual(next.moves, [])
  assert.deepEqual(next.noteUpdates, [])
  assert.deepEqual(next.noteMemberships, first.noteMemberships)
  assert.deepEqual(next.entriesToIndex, first.entriesToIndex)

  const empty = planReconcile()
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.created, [])
  assert.deepEqual(empty.archived, [])
  assert.deepEqual(empty.noteMemberships, {})
  assert.equal(empty.incomplete, true)

  const tolerant = planReconcile({
    collections: [localCollection('fav_100', '一', [{ bvid: B1 }])],
    incoming: [
      { id: '../../evil', title: '坏', entries: [] },
      { id: 'fav_100', title: '一', entries: [{ bvid: 'not-bvid' }, { bvid: B2 }, { bvid: B2 }] },
      { id: 'fav_100', title: '重复', entries: [] },
    ],
    notes: [{ id: NOTE_A, source: { bvid: B1 } }, { id: NOTE_B, source: { bvid: B2 } }, { id: 'note_nobvid' }],
    snapshotComplete: true,
    now: NOW,
  })
  assert.equal(tolerant.ok, true)
  assert.equal(tolerant.errors.length, 1)
  assert.equal(tolerant.errors[0].code, 'INVALID_COLLECTION_ID')
  assert.deepEqual(tolerant.collections[0].entries.map((entry) => entry.bvid), [B2], 'invalid and duplicate entries are dropped')
  assert.deepEqual(tolerant.entriesToIndex.fav_100, [B2])
  assert.deepEqual(tolerant.noteMemberships.note_nobvid, [])
})

test('applyReconcile writes only changed collections through the store', (t) => {
  const workspacePath = tempWorkspace(t)
  const store = createStore({ workspacePath, now: () => new Date(NOW) })
  for (const collection of fixtureInput().collections) {
    const saved = store.saveCollection(collection)
    assert.equal(saved.ok, true)
  }
  const plan = planReconcile({ ...fixtureInput(), snapshotComplete: true })
  const applied = applyReconcile(store, plan, { now: NOW })
  assert.equal(applied.ok, true, JSON.stringify(applied.errors))
  assert.deepEqual(applied.savedCollections.sort(), ['fav_100', 'fav_300', 'fav_400'].sort())
  assert.deepEqual(applied.errors, [])
  assert.deepEqual(applied.updatedNotes, [])
  assert.equal(applied.pendingNoteUpdates.length, plan.noteUpdates.length)

  const renamed = store.readCollection('fav_100')
  assert.equal(renamed.title, '新名字')
  assert.equal(renamed.local.dirName, '旧目录')
  assert.deepEqual(renamed.entries.map((entry) => entry.bvid), [B1, B2])
  assert.deepEqual(renamed.entries[0].noteIds, [NOTE_A])

  const created = store.readCollection('fav_400')
  assert.equal(created.title, '新收藏夹')
  assert.deepEqual(created.entries[0].noteIds, [NOTE_C])

  const archived = store.readCollection('fav_300')
  assert.equal(archived.local.archivedAt, NOW)

  const untouched = store.readCollection('fav_200')
  assert.equal(untouched.updatedAt, '2026-12-01T00:00:00.000Z', 'unchanged collections are not rewritten')

  assert.equal(applyReconcile(null, plan).ok, false)
  assert.equal(applyReconcile(null, plan).code, 'STORE_UNSUPPORTED')
  assert.equal(applyReconcile(store, { collections: 'nope' }).code, 'INVALID_PLAN')
})