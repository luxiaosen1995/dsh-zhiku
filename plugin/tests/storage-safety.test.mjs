/**
 * Storage safety regressions for the 2026-12-15 deep review.
 *
 * SEC-01  illegal note ids must never reach the disk (read/delete/export),
 *         and a symlinked note may not escape the data root.
 * DATA-01 a move writes the new copy first, commits kb.json, then removes the
 *         old copy; a failed write keeps the old copy readable.
 * ST-11   exportBundle reads the stored markdown from the real note location.
 * ST-16   verifyBundle reports a malformed manifest.files entry instead of
 *         throwing a bare TypeError.
 *
 * Every test uses a temporary workspace and synthetic failures only. No
 * network, credentials or real Bilibili data are involved.
 *
 * Run from the plugin directory:
 *   node --test "tests/*.test.mjs"
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { COLLECTION_SCHEMA_VERSION } from '../src/collections.js'
import { PathError } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { exportBundle, importBundle, verifyBundle } from '../src/bundle.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO_NOTE = JSON.parse(
  fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'),
)
const DEMO_BVID = DEMO_NOTE.source.bvid
const FIXED_NOW = () => new Date('2026-12-10T06:00:00.000Z')

function tempWorkspace(t, prefix = 'bili-notes-storage-') {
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
    id: 'fav_110',
    source: 'bilibili',
    sourceId: 110,
    title: '餐饮',
    kind: 'favorite',
    entries: [{ bvid: DEMO_BVID, aid: 117591288843426, title: '辣子鸡' }],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:05:00.000Z',
    ...overrides,
  }
}

function makeNote(overrides = {}) {
  return { ...structuredClone(DEMO_NOTE), ...overrides }
}

function assertInvalidNoteId(fn, label) {
  assert.throws(
    fn,
    (error) => error instanceof PathError && error.code === 'INVALID_NOTE_ID',
    `${label} must reject INVALID_NOTE_ID before touching the disk`,
  )
}

/** Patch node:fs so writes matching `predicate` fail with a synthetic code. */
function injectWriteFailure(predicate, code) {
  const original = fs.writeFileSync
  fs.writeFileSync = function patchedWriteFileSync(file, ...rest) {
    if (typeof file === 'string' && predicate(file)) {
      const error = new Error(`${code}: injected write failure`)
      error.code = code
      throw error
    }
    return original.call(fs, file, ...rest)
  }
  return () => {
    fs.writeFileSync = original
  }
}

test('SEC-01: illegal note ids are rejected before any disk access', (t) => {
  const store = makeStore(tempWorkspace(t))
  const sentinelJson = path.join(store.paths.workspaceRoot, 'sentinel.json')
  const sentinelMarkdown = path.join(store.paths.workspaceRoot, 'sentinel.md')
  fs.writeFileSync(sentinelJson, '{"sentinel":true}\n', 'utf8')
  fs.writeFileSync(sentinelMarkdown, 'sentinel\n', 'utf8')

  const illegalIds = [
    '..\\..\\sentinel',
    '../../sentinel',
    '',
    '   ',
    'note_ab',
    `note_${'a'.repeat(200)}`,
    'Note_abcd',
    'NOTE_abcd',
    'note_abcd/..',
    'note_abcd\\..',
    'note_abcd\0x',
    null,
    undefined,
    42,
    {},
  ]

  for (const id of illegalIds) {
    const label = JSON.stringify(id)
    assertInvalidNoteId(() => store.getNote(id), `getNote(${label})`)
    assertInvalidNoteId(() => store.existsNote(id), `existsNote(${label})`)
    assertInvalidNoteId(() => store.deleteNote(id), `deleteNote(${label})`)
    assertInvalidNoteId(
      () => exportBundle(store, { noteId: id }),
      `exportBundle(${label})`,
    )
  }

  assert.equal(fs.readFileSync(sentinelJson, 'utf8'), '{"sentinel":true}\n')
  assert.equal(fs.readFileSync(sentinelMarkdown, 'utf8'), 'sentinel\n')
  assert.equal(fs.existsSync(store.paths.kbFile), false, 'refused ids must not create an index')
  assert.deepEqual(fs.readdirSync(store.paths.notesDir), [], 'refused ids must not write a note')
})

test('SEC-01: a symlinked note cannot escape the data root', (t) => {
  const store = makeStore(tempWorkspace(t))
  const outside = path.join(store.paths.workspaceRoot, 'outside-secret.json')
  fs.writeFileSync(outside, '{"secret":"must-not-be-read"}\n', 'utf8')

  const sharedId = 'note_symlink_shared_01'
  const sharedLink = path.join(store.paths.notesDir, `${sharedId}.json`)
  const favouriteId = 'note_symlink_fav_01'
  const favouriteNotes = path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes')
  const favouriteLink = path.join(favouriteNotes, `${favouriteId}.json`)

  let symlinksReady = true
  try {
    fs.symlinkSync(outside, sharedLink, 'file')
    fs.mkdirSync(favouriteNotes, { recursive: true })
    fs.symlinkSync(outside, favouriteLink, 'file')
  } catch (cause) {
    symlinksReady = false
    t.diagnostic(`symlinks unavailable on this host: ${cause?.code ?? cause?.message ?? cause}`)
  }

  if (symlinksReady) {
    for (const [label, id] of [
      ['shared notes directory', sharedId],
      ['favourite notes directory', favouriteId],
    ]) {
      for (const [operation, fn] of [
        ['getNote', () => store.getNote(id)],
        ['existsNote', () => store.existsNote(id)],
        ['deleteNote', () => store.deleteNote(id)],
        ['exportBundle', () => exportBundle(store, { noteId: id })],
      ]) {
        assert.throws(
          fn,
          (error) => error instanceof PathError && error.code === 'PATH_ESCAPE',
          `${operation} must refuse a symlink in the ${label}`,
        )
      }
    }
    assert.equal(fs.existsSync(outside), true, 'the symlink target must not be deleted')
    assert.equal(fs.existsSync(sharedLink), true)
    assert.equal(fs.existsSync(favouriteLink), true)
  }

  // The guard must not block ordinary shared/favourite notes on this host.
  const note = makeNote()
  store.saveNote(note)
  assert.equal(store.getNote(note.id).id, note.id)
  assert.equal(store.existsNote(note.id), true)
})

test('SEC-01: legal shared and favourite notes still read, move and delete', (t) => {
  const store = makeStore(tempWorkspace(t))
  const shared = makeNote()
  const savedShared = store.saveNote(shared)
  assert.equal(store.existsNote(shared.id), true)
  assert.equal(store.getNote(shared.id).title, shared.title)
  assert.equal(fs.existsSync(savedShared.markdownPath), true)

  const deletedShared = store.deleteNote(shared.id)
  assert.equal(deletedShared.ok, true)
  assert.equal(store.existsNote(shared.id), false)
  assert.equal(fs.existsSync(savedShared.jsonPath), false)
  assert.equal(fs.existsSync(savedShared.markdownPath), false)

  store.saveCollection(makeCollection())
  const favourite = makeNote({
    id: 'note_favsafe_0001',
    title: '收藏夹里的安全笔记',
    collectionIds: ['fav_110'],
  })
  const savedFavourite = store.saveNote(favourite)
  assert.equal(
    savedFavourite.jsonPath,
    path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes', `${favourite.id}.json`),
  )
  assert.equal(store.existsNote(favourite.id), true)
  assert.equal(store.getNote(favourite.id).title, favourite.title)
  assert.equal(store.noteLocation(favourite.id).json, savedFavourite.jsonPath)
  assert.equal(fs.existsSync(savedFavourite.markdownPath), true)

  const deletedFavourite = store.deleteNote(favourite.id)
  assert.equal(deletedFavourite.ok, true)
  assert.equal(store.existsNote(favourite.id), false)
  assert.equal(fs.existsSync(savedFavourite.jsonPath), false)
  assert.equal(fs.existsSync(savedFavourite.markdownPath), false)
})

test('DATA-01: a failed move keeps the old note and never leaves a ghost summary', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveCollection(makeCollection())
  const oldNote = makeNote({ title: '共享旧副本', collectionIds: [] })
  const first = store.saveNote(oldNote)
  const oldJson = first.jsonPath
  const oldMarkdown = first.markdownPath
  const moved = makeNote({
    title: '迁移后的新副本',
    collectionIds: ['fav_110'],
    updatedAt: '2026-12-11T00:00:00.000Z',
  })
  const favouriteNotes = path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes')
  const targetJson = path.join(favouriteNotes, `${moved.id}.json`)

  const restore = injectWriteFailure(
    (file) => file.startsWith(favouriteNotes + path.sep) && path.basename(file).startsWith('.'),
    'ENOSPC',
  )
  try {
    assert.throws(
      () => store.saveNote(moved, { markdown: true }),
      (error) => error?.code === 'ENOSPC',
    )
  } finally {
    restore()
  }

  assert.equal(fs.existsSync(oldJson), true, 'the old JSON copy must survive')
  assert.equal(fs.existsSync(oldMarkdown), true, 'the old markdown copy must survive')
  assert.equal(JSON.parse(fs.readFileSync(oldJson, 'utf8')).title, '共享旧副本')
  assert.equal(store.getNote(moved.id).title, '共享旧副本', 'reads must still see a complete note')
  assert.equal(fs.existsSync(targetJson), false, 'a failed target write must be rolled back')

  const failedKb = store.readKb()
  assert.equal(failedKb.notes.length, 1, 'no ghost summary may be added')
  assert.equal(failedKb.notes[0].title, '共享旧副本')
  for (const summary of failedKb.notes) {
    assert.ok(store.getNote(summary.id), `summary ${summary.id} must point at a readable note`)
  }

  const retried = store.saveNote(moved, { markdown: true })
  assert.equal(retried.ok, true)
  assert.deepEqual(retried.pendingCleanup, [])
  assert.equal(fs.existsSync(oldJson), false, 'the old copy is removed only after the move commits')
  assert.equal(fs.existsSync(oldMarkdown), false)
  assert.equal(store.getNote(moved.id).title, '迁移后的新副本')
  const committedKb = store.readKb()
  assert.equal(committedKb.notes.length, 1)
  assert.equal(committedKb.notes[0].title, '迁移后的新副本')
  assert.equal(fs.existsSync(targetJson), true)
  assert.equal(store.noteLocation(moved.id).json, targetJson)
})

test('DATA-01: a failed markdown write rolls back the newly written JSON copy', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveCollection(makeCollection())
  const oldNote = makeNote({ title: '旧的共享版本', collectionIds: [] })
  const first = store.saveNote(oldNote)
  const moved = makeNote({ title: '新的收藏夹版本', collectionIds: ['fav_110'] })
  const favouriteNotes = path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes')
  const targetJson = path.join(favouriteNotes, `${moved.id}.json`)

  const restore = injectWriteFailure(
    (file) => file.startsWith(favouriteNotes + path.sep) && path.basename(file).includes('.md.tmp-'),
    'ENOSPC',
  )
  try {
    assert.throws(
      () => store.saveNote(moved, { markdown: true }),
      (error) => error?.code === 'ENOSPC',
    )
  } finally {
    restore()
  }

  assert.equal(fs.existsSync(targetJson), false, 'the new JSON written before the markdown must roll back')
  assert.equal(fs.existsSync(first.jsonPath), true)
  assert.equal(fs.existsSync(first.markdownPath), true)
  assert.equal(store.getNote(moved.id).title, '旧的共享版本')
  assert.equal(store.readKb().notes[0].title, '旧的共享版本')
})

test('DATA-01: a failed kb write rolls back the new copies and keeps the old index', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveCollection(makeCollection())
  const oldNote = makeNote({ title: '索引失败前的版本', collectionIds: [] })
  const first = store.saveNote(oldNote)
  const moved = makeNote({ title: '索引失败后的版本', collectionIds: ['fav_110'] })
  const favouriteNotes = path.join(store.paths.dataRoot, '收藏夹', '餐饮', 'notes')
  const targetJson = path.join(favouriteNotes, `${moved.id}.json`)
  const targetMarkdown = path.join(favouriteNotes, `${moved.id}.md`)

  const restore = injectWriteFailure(
    (file) => path.basename(file).startsWith('.kb.json'),
    'ENOSPC',
  )
  try {
    assert.throws(
      () => store.saveNote(moved, { markdown: true }),
      (error) => error?.code === 'ENOSPC',
    )
  } finally {
    restore()
  }

  assert.equal(fs.existsSync(targetJson), false)
  assert.equal(fs.existsSync(targetMarkdown), false)
  assert.equal(fs.existsSync(first.jsonPath), true)
  assert.equal(fs.existsSync(first.markdownPath), true)
  assert.equal(store.getNote(moved.id).title, '索引失败前的版本')
  const kb = store.readKb()
  assert.equal(kb.notes.length, 1)
  assert.equal(kb.notes[0].title, '索引失败前的版本')

  const retried = store.saveNote(moved, { markdown: true })
  assert.equal(retried.ok, true)
  assert.equal(store.getNote(moved.id).title, '索引失败后的版本')
  assert.equal(store.readKb().notes[0].title, '索引失败后的版本')
  assert.equal(fs.existsSync(targetJson), true)
})

test('DATA-01: a failed old-copy delete is reported and never rolls back the new copy', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveCollection(makeCollection())
  const oldNote = makeNote({ title: '清理失败前的版本', collectionIds: [] })
  const first = store.saveNote(oldNote)
  const moved = makeNote({ title: '清理失败后的版本', collectionIds: ['fav_110'] })

  const originalRm = fs.rmSync
  fs.rmSync = function patchedRmSync(target, options) {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(first.jsonPath)) {
      const error = new Error('EPERM: injected delete failure')
      error.code = 'EPERM'
      throw error
    }
    return originalRm.call(fs, target, options)
  }
  let committed
  try {
    committed = store.saveNote(moved, { markdown: true })
  } finally {
    fs.rmSync = originalRm
  }

  assert.equal(committed.ok, true, 'a cleanup failure is not a save failure')
  assert.equal(committed.pendingCleanup.length, 1)
  assert.equal(path.resolve(committed.pendingCleanup[0].path), path.resolve(first.jsonPath))
  assert.equal(committed.pendingCleanup[0].code, 'EPERM')
  assert.equal(fs.existsSync(first.jsonPath), true, 'the old duplicate is left for later cleanup')
  assert.equal(fs.existsSync(committed.jsonPath), true, 'the new copy must not be rolled back')
  assert.equal(store.getNote(moved.id).title, '清理失败后的版本')
  const kb = store.readKb()
  assert.equal(kb.notes.length, 1)
  assert.equal(kb.notes[0].title, '清理失败后的版本')
})

test('DATA-01: saving to the current path writes once and queues no cleanup', (t) => {
  const store = makeStore(tempWorkspace(t))
  const note = makeNote()
  const first = store.saveNote(note)
  const second = store.saveNote(note)
  assert.equal(second.jsonPath, first.jsonPath)
  assert.deepEqual(second.pendingCleanup, [])
  assert.deepEqual(
    fs.readdirSync(store.paths.notesDir).sort(),
    [`${note.id}.json`, `${note.id}.md`].sort(),
  )
  assert.equal(fs.existsSync(first.jsonPath), true)
  assert.equal(fs.existsSync(first.markdownPath), true)
})

test('ST-11: exportBundle copies the stored markdown from the note location', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveCollection(makeCollection())
  const marker = '\n<!-- EDITED_IN_FAVOURITE_MARKDOWN -->\n'

  const favourite = makeNote({
    id: 'note_export_fav_01',
    title: '收藏夹导出',
    collectionIds: ['fav_110'],
  })
  const savedFavourite = store.saveNote(favourite)
  fs.appendFileSync(savedFavourite.markdownPath, marker, 'utf8')
  const exportedFavourite = exportBundle(store, {
    noteId: favourite.id,
    bundleId: 'bundle_export_fav_01',
    now: () => new Date('2026-12-12T00:00:00.000Z'),
  })
  const bundledFavourite = fs.readFileSync(
    path.join(exportedFavourite.path, 'notes', `${favourite.id}.md`),
    'utf8',
  )
  assert.equal(bundledFavourite, fs.readFileSync(savedFavourite.markdownPath, 'utf8'))
  assert.ok(bundledFavourite.includes('EDITED_IN_FAVOURITE_MARKDOWN'))
  assert.equal(verifyBundle(exportedFavourite.path).ok, true)

  const shared = makeNote({ id: 'note_export_shared_02', title: '共享导出' })
  const savedShared = store.saveNote(shared)
  fs.appendFileSync(savedShared.markdownPath, marker, 'utf8')
  const exportedShared = exportBundle(store, {
    noteId: shared.id,
    bundleId: 'bundle_export_shared_02',
    now: () => new Date('2026-12-12T00:00:00.000Z'),
  })
  const bundledShared = fs.readFileSync(
    path.join(exportedShared.path, 'notes', `${shared.id}.md`),
    'utf8',
  )
  assert.equal(bundledShared, fs.readFileSync(savedShared.markdownPath, 'utf8'))
  assert.ok(bundledShared.includes('EDITED_IN_FAVOURITE_MARKDOWN'))
})

test('ST-16: verifyBundle returns structured errors for malformed manifest.files', (t) => {
  const bundleDir = tempWorkspace(t, 'bili-notes-bad-bundle-')
  fs.writeFileSync(
    path.join(bundleDir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      bundleId: 'bad_bundle',
      files: [
        null,
        {},
        'notes/x.json',
        42,
        { path: 'notes/ok.json', sha256: '0'.repeat(64) },
      ],
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(bundleDir, 'checksums.sha256'),
    `${'0'.repeat(64)}  notes/ok.json\n`,
    'utf8',
  )

  let result
  assert.doesNotThrow(() => {
    result = verifyBundle(bundleDir)
  })
  assert.equal(result.ok, false)
  assert.equal(result.hash, null)
  assert.ok(
    result.errors.some((entry) => entry.code === 'MANIFEST_INVALID'),
    'malformed entries must be reported as MANIFEST_INVALID',
  )

  // importBundle must turn the same broken bundle into a structured refusal.
  const workspace = tempWorkspace(t)
  const store = makeStore(workspace)
  const input = path.join(workspace, 'bad-bundle')
  fs.mkdirSync(input)
  fs.copyFileSync(path.join(bundleDir, 'manifest.json'), path.join(input, 'manifest.json'))
  fs.copyFileSync(path.join(bundleDir, 'checksums.sha256'), path.join(input, 'checksums.sha256'))
  const imported = importBundle(store, { path: input })
  assert.equal(imported.ok, false)
  assert.equal(imported.code, 'BUNDLE_INVALID')
  assert.deepEqual(fs.readdirSync(store.paths.notesDir), [], 'a rejected bundle must not write a note')
})

test('legacy kb summaries without divergenceCount are enriched from the note file', (t) => {
  const store = makeStore(tempWorkspace(t))
  const note = makeNote()
  store.saveNote(note)
  const kb = JSON.parse(fs.readFileSync(store.paths.kbFile, 'utf8'))
  delete kb.notes[0].divergenceCount
  fs.writeFileSync(store.paths.kbFile, JSON.stringify(kb, null, 2))
  const rows = store.listNotes()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].divergenceCount, DEMO_NOTE.divergence.length, 'the footer and the note header must agree')
})

test('kb summaries keep divergence and reference fields across writes and return isolated copies', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveNote(makeNote())
  const written = JSON.parse(fs.readFileSync(store.paths.kbFile, 'utf8'))
  assert.equal(written.notes[0].divergenceCount, DEMO_NOTE.divergence.length)
  assert.equal(written.notes[0].referenceCount, 0)
  assert.deepEqual(written.notes[0].referenceKinds, [])

  const current = store.readKb()
  current.notes[0].divergenceCount = 3
  current.notes[0].referenceCount = 2
  current.notes[0].referenceKinds = ['comment', 'web', 'comment']
  current.notes[0].pending[0].text = 'returned copy only'
  store.writeKb(current)
  const reread = store.readKb()
  assert.equal(reread.notes[0].divergenceCount, 3)
  assert.equal(reread.notes[0].referenceCount, 2)
  assert.deepEqual(reread.notes[0].referenceKinds, ['comment', 'web'])

  // The cache must hand out independent objects: mutating one read cannot leak
  // into the next read, listNotes, or a later write.
  const cached = store.readKb()
  const originalPending = cached.notes[0].pending[0].text
  cached.notes[0].pending[0].text = 'mutated'
  cached.notes[0].referenceKinds.push('mutated')
  cached.notes.length = 0
  const fresh = store.readKb()
  assert.equal(fresh.notes.length, 1)
  assert.equal(fresh.notes[0].pending[0].text, originalPending)
  assert.deepEqual(fresh.notes[0].referenceKinds, ['comment', 'web'])
})

test('legacy summaries backfill all derived fields, reuse the snapshot and notice external edits', (t) => {
  const store = makeStore(tempWorkspace(t))
  store.saveNote(makeNote())
  const kb = JSON.parse(fs.readFileSync(store.paths.kbFile, 'utf8'))
  for (const key of ['divergenceCount', 'referenceCount', 'referenceKinds']) delete kb.notes[0][key]
  fs.writeFileSync(store.paths.kbFile, JSON.stringify(kb, null, 2))

  const first = store.listNotes()
  assert.equal(first[0].divergenceCount, DEMO_NOTE.divergence.length)
  assert.equal(first[0].referenceCount, 0)
  assert.deepEqual(first[0].referenceKinds, [])
  assert.equal(Object.prototype.hasOwnProperty.call(first[0], 'searchText'), false)

  // A second read serves the enriched snapshot without losing the legacy
  // enrichment or exposing the internal object for mutation.
  first[0].pending[0].text = 'mutated result'
  const second = store.readKb()
  assert.equal(second.notes[0].divergenceCount, DEMO_NOTE.divergence.length)
  assert.notEqual(second.notes[0].pending[0].text, 'mutated result')

  // An external change to kb.json (not through writeKb) must invalidate it.
  kb.notes[0].referenceCount = 7
  kb.notes[0].referenceKinds = ['web']
  fs.writeFileSync(store.paths.kbFile, JSON.stringify(kb, null, 3))
  const changed = store.readKb()
  assert.equal(changed.notes[0].referenceCount, 7)
  assert.deepEqual(changed.notes[0].referenceKinds, ['web'])

  // An in-process write must invalidate too, including delete.
  store.deleteNote(DEMO_NOTE.id)
  assert.deepEqual(store.readKb().notes, [])
})
