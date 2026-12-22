/**
 * Note lifecycle tests: manual title/supplement, version provenance, recycle bin,
 * derived artifact repair and injected process-level I/O failures.
 *
 * Every test runs in a fresh temporary workspace. No real knowledge base is read.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { createStore } from '../src/store.js'
import {
  createNoteLifecycle,
  normalizeManualTitle,
  normalizePersonalNote,
} from '../src/note-lifecycle.js'
import { noteContentHash } from '../src/contracts.js'
import { renderNoteHtml, renderNoteMarkdown } from '../src/note-export.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))
const NOTE_ID = 'note_lifecycle_test'
const OTHER_ID = 'note_lifecycle_other'
const FIXED_START = '2027-01-02T03:04:05.000Z'

function createClock(start = FIXED_START) {
  let ms = Date.parse(start)
  const clock = {
    calls: 0,
    now() {
      clock.calls += 1
      return new Date(ms)
    },
    advance(step = 1000) {
      ms += step
      return new Date(ms)
    },
    iso() {
      return new Date(ms).toISOString()
    },
    resetCalls() {
      clock.calls = 0
    },
  }
  return clock
}

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-note-lifecycle-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function openStore(workspacePath, clock, keep = 10) {
  const state = { keep }
  const store = createStore({
    workspacePath,
    now: clock.now,
    getVersionKeep: () => state.keep,
  })
  store.ensure()
  return { store, state }
}

function makeWorkspace(t, { keep = 10, clock = createClock() } = {}) {
  const directory = tempDir(t)
  const { store, state } = openStore(directory, clock, keep)
  return { directory, store, state, clock }
}

function noteInput(overrides = {}) {
  return {
    ...structuredClone(DEMO),
    id: NOTE_ID,
    demo: false,
    title: '生成原标题 OLDGEN-7391',
    titleSource: 'model',
    updatedAt: '2026-12-19T04:00:00.000Z',
    ...overrides,
  }
}

function seedNote(store, overrides = {}) {
  const saved = store.saveNote(noteInput(overrides))
  assert.equal(saved.ok, true)
  return store.getNote(overrides.id ?? NOTE_ID)
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

function readDirSafe(directory) {
  try {
    return fs.readdirSync(directory).sort()
  } catch {
    return []
  }
}

function jsonFilesIn(directory) {
  return readDirSafe(directory).filter((name) => name.endsWith('.json'))
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function snapshotActive(store, noteId) {
  const location = store.noteLocation(noteId)
  assert.ok(location && location.json, 'active note location must exist')
  const transcriptPath = typeof store.transcriptFile === 'function' ? store.transcriptFile(noteId) : null
  const versionsDirectory = path.join(store.paths.notesDir, '.versions', noteId)
  const versions = {}
  if (fs.existsSync(versionsDirectory)) {
    for (const name of fs.readdirSync(versionsDirectory).sort()) {
      if (!name.endsWith('.json')) continue
      versions[name] = fs.readFileSync(path.join(versionsDirectory, name)).toString('base64')
    }
  }
  return {
    json: fs.readFileSync(location.json).toString('base64'),
    markdown: fs.readFileSync(location.markdown).toString('base64'),
    versions,
    transcript: transcriptPath && fs.existsSync(transcriptPath)
      ? fs.readFileSync(transcriptPath).toString('base64')
      : null,
  }
}

function assertSingleCanonical(store, noteId) {
  const entries = fs.readdirSync(store.paths.notesDir)
  assert.equal(entries.filter((name) => name.startsWith(noteId + '.json')).length, 1)
  assert.ok(entries.includes(noteId + '.json'))
  assert.equal(entries.filter((name) => name.startsWith(noteId + '.md')).length, 1)
  assert.equal(entries.filter((name) => name.includes('.tmp-') || name.includes('.restore-')).length, 0)
  const kb = store.readKb()
  assert.equal(kb.notes.filter((row) => row.id === noteId).length, 1)
}

function createFaultIo() {
  const rules = []
  const io = Object.create(fs)
  for (const method of ['writeFileSync', 'renameSync', 'rmSync']) {
    io[method] = (...args) => {
      for (const rule of rules) {
        if (rule.method !== method || rule.hits >= rule.times) continue
        if (rule.when && !rule.when()) continue
        if (!rule.match(...args)) continue
        rule.hits += 1
        const error = new Error('injected ' + method + ' failure')
        error.code = rule.code
        throw error
      }
      return fs[method](...args)
    }
  }
  return {
    io,
    rules,
    fail(method, match, { times = 1, when = undefined, code = 'EIO' } = {}) {
      const rule = { method, match, times, when, code, hits: 0 }
      rules.push(rule)
      return rule
    },
  }
}

function plantSharedArtifacts(store) {
  const entries = [
    {
      file: path.join(store.paths.sourcesDir, 'anchor_shared_lifecycle.json'),
      data: Buffer.from(JSON.stringify({ id: 'anchor_shared_lifecycle', marker: 'SHARED-SOURCE-111' }, null, 2) + '\n'),
    },
    {
      file: path.join(store.paths.snapshotsDir, 'snap_shared_lifecycle', 'snapshot.json'),
      data: Buffer.from(JSON.stringify({ marker: 'SHARED-SNAPSHOT-222' }, null, 2) + '\n'),
    },
    {
      file: path.join(store.paths.collectionsDir, 'col_shared_lifecycle.json'),
      data: Buffer.from(JSON.stringify({ id: 'col_shared_lifecycle', marker: 'SHARED-COLLECTION-333' }, null, 2) + '\n'),
    },
  ]
  for (const entry of entries) {
    fs.mkdirSync(path.dirname(entry.file), { recursive: true })
    fs.writeFileSync(entry.file, entry.data)
  }
  return entries
}

function assertSharedArtifactsUnchanged(entries) {
  for (const entry of entries) {
    assert.equal(fs.existsSync(entry.file), true, 'shared artifact kept: ' + entry.file)
    assert.deepEqual(fs.readFileSync(entry.file), entry.data)
  }
}

// ---------------------------------------------------------------------------
// 1. Manual details: normalization, provenance, evidence and derived quality
// ---------------------------------------------------------------------------

test('normalizers: whitespace, 120/10000 code-point limits and unsupported controls', () => {
  assert.equal(normalizeManualTitle('  人工\n\t标题   二次  '), '人工 标题 二次')
  assert.equal([...normalizeManualTitle('😀'.repeat(120))].length, 120)
  expectCode(() => normalizeManualTitle('😀'.repeat(120) + 'x'), 'TITLE_TOO_LONG')

  for (const bad of [undefined, null, 42, '', '   \n\t  ', '标题\u0000尾', '标题\u0007尾', '标题\u007f尾']) {
    expectCode(() => normalizeManualTitle(bad), 'TITLE_REQUIRED')
  }

  assert.equal(normalizePersonalNote(undefined), '')
  assert.equal(normalizePersonalNote(null), '')
  assert.equal(normalizePersonalNote('  第一行\r\n第二行\r第三行\t '), '第一行\n第二行\n第三行')
  assert.equal(normalizePersonalNote('a\tb\nc'), 'a\tb\nc')
  assert.equal([...normalizePersonalNote('😀'.repeat(10000))].length, 10000)

  for (const bad of [
    'x'.repeat(10001),
    42,
    {},
    ['text'],
    'a\u0000b',
    'a\u0007b',
    'a\u0008b',
    'a\u000bb',
    'a\u000cb',
    'a\u001bb',
    'a\u001fb',
    'a\u007fb',
  ]) {
    expectCode(() => normalizePersonalNote(bad), 'PERSONAL_NOTE_INVALID')
  }
})

test('update rejects invalid manual input without side effects, then accepts both length limits', (t) => {
  const { store, clock, directory } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const baseline = seedNote(store)
  const revision = noteContentHash(baseline)
  const filesBefore = snapshotActive(store, NOTE_ID)
  const kbBefore = fs.readFileSync(store.paths.kbFile).toString('base64')

  const invalid = [
    [{ title: undefined }, 'TITLE_REQUIRED'],
    [{ title: '   \n\t ' }, 'TITLE_REQUIRED'],
    [{ title: '坏\u0000标题' }, 'TITLE_REQUIRED'],
    [{ title: 'x'.repeat(121) }, 'TITLE_TOO_LONG'],
    [{ title: '有效标题', personalNote: 123 }, 'PERSONAL_NOTE_INVALID'],
    [{ title: '有效标题', personalNote: '坏\u0000补充' }, 'PERSONAL_NOTE_INVALID'],
    [{ title: '有效标题', personalNote: 'a\u007fb' }, 'PERSONAL_NOTE_INVALID'],
    [{ title: '有效标题', personalNote: 'x'.repeat(10001) }, 'PERSONAL_NOTE_INVALID'],
  ]
  for (const [payload, code] of invalid) {
    expectCode(() => lc.updateDetails({ noteId: NOTE_ID, baseRevision: revision, ...payload }), code)
  }

  assert.deepEqual(snapshotActive(store, NOTE_ID), filesBefore)
  assert.deepEqual(store.getNote(NOTE_ID), baseline)
  assert.equal(fs.readFileSync(store.paths.kbFile).toString('base64'), kbBefore)
  assert.deepEqual(store.listNoteVersions(NOTE_ID), [])
  assert.deepEqual(lc.listTrash().items, [])

  clock.advance()
  const stamp = clock.iso()
  const longTitle = '😀'.repeat(120)
  const longPersonal = '😀'.repeat(10000)
  const result = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: revision,
    title: longTitle,
    personalNote: longPersonal,
  })
  assert.equal(result.ok, true)
  assert.equal([...result.note.title].length, 120)
  assert.equal([...result.note.personalNote].length, 10000)
  assert.equal(result.note.titleSource, 'manual')
  assert.equal(result.note.updatedAt, stamp)
  assert.equal(result.note.manualEdit.titleEditedAt, stamp)
  assert.equal(result.note.manualEdit.supplementEditedAt, stamp)
  assert.equal(result.note.manualEdit.originalTitle, baseline.title)
  const reopened = openStore(directory, clock).store
  assert.equal(reopened.getNote(NOTE_ID).title, longTitle)
  assert.equal(reopened.getNote(NOTE_ID).personalNote, longPersonal)
})

test('manual edit normalizes both inputs, preserves evidence byte-for-byte, archives old version and keeps timestamps', (t) => {
  const { store, clock, directory } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  const originalRevision = noteContentHash(original)
  assert.equal(original.quality.integritySealed, true)

  const firstTitle = '人工编辑标题 NEWMANUAL4821'
  const firstPersonal = '第一行个人补充 PERSONAL9274\n第二行\t带制表符'
  clock.advance()
  const stamp1 = clock.iso()
  const firstInput = {
    noteId: NOTE_ID,
    baseRevision: originalRevision,
    title: '  人工编辑标题   NEWMANUAL4821  ',
    personalNote: '第一行个人补充 PERSONAL9274\r\n第二行\t带制表符  ',
    // Attempts to smuggle provider-owned fields must be ignored.
    body: '篡改正文',
    claims: [],
    anchors: [],
    sources: [],
    references: [],
    pending: [],
    divergence: [],
    templateData: {},
    templateId: 'tampered',
    source: { title: 'tampered' },
    titleSource: 'model',
    createdAt: '1999-01-01T00:00:00.000Z',
    updatedAt: '1999-01-01T00:00:00.000Z',
    quality: { hash: 'sha256:' + '0'.repeat(64), integritySealed: false },
  }
  const first = lc.updateDetails(firstInput)
  assert.equal(first.ok, true)
  assert.equal(first.revision, noteContentHash(first.note))
  assert.notEqual(first.revision, originalRevision)
  assert.equal(first.note.title, firstTitle)
  assert.equal(first.note.personalNote, firstPersonal)
  assert.equal(first.note.titleSource, 'manual')
  assert.equal(first.note.updatedAt, stamp1)
  assert.deepEqual(first.note.manualEdit, {
    titleEditedAt: stamp1,
    supplementEditedAt: stamp1,
    originalTitle: original.title,
  })

  for (const key of [
    'id', 'createdAt', 'source', 'body', 'claims', 'anchors', 'sources', 'references',
    'pending', 'divergence', 'templateData', 'templateId', 'overview', 'schemaVersion', 'demo',
  ]) {
    if (Object.prototype.hasOwnProperty.call(original, key)) {
      assert.deepEqual(first.note[key], original[key], 'provider field changed: ' + key)
    }
  }
  assert.deepEqual(first.note.anchors, original.anchors)
  assert.equal(first.note.quality.integritySealed, true)
  assert.equal(first.note.quality.hash, first.revision)
  assert.notEqual(first.note.quality.hash, original.quality.hash)

  const savedFirst = store.getNote(NOTE_ID)
  assert.deepEqual(savedFirst, first.note)
  assert.equal(noteContentHash(savedFirst), first.revision)
  const firstMarkdown = fs.readFileSync(store.noteLocation(NOTE_ID).markdown, 'utf8')
  assert.ok(firstMarkdown.startsWith('# ' + firstTitle + '\n'))
  assert.ok(firstMarkdown.includes('## 个人补充（本人填写，非生成内容）'))
  assert.ok(firstMarkdown.includes('PERSONAL9274'))

  const versions1 = store.listNoteVersions(NOTE_ID)
  assert.equal(versions1.length, 1)
  assert.equal(versions1[0].reason, 'manual-edit')
  assert.equal(versions1[0].versionId, first.archivedVersion)
  assert.equal(versions1[0].title, original.title)
  assert.deepEqual(store.getNoteVersion(NOTE_ID, first.archivedVersion).note, original)

  // Persist across a fresh store + lifecycle.
  const reopenedStore = openStore(directory, clock).store
  const reopened = createNoteLifecycle({ store: reopenedStore, now: clock.now })
  assert.deepEqual(reopenedStore.getNote(NOTE_ID), first.note)
  assert.deepEqual(reopened.editableView(reopenedStore.getNote(NOTE_ID)), {
    title: firstTitle,
    personalNote: firstPersonal,
  })

  // A stale baseRevision must fail closed, with no bytes/versions/KB change.
  const afterFirstFiles = snapshotActive(store, NOTE_ID)
  expectCode(() => lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: originalRevision,
    title: '陈旧写入不应出现',
    personalNote: '陈旧补充不应出现',
  }), 'NOTE_CHANGED')
  assert.deepEqual(snapshotActive(store, NOTE_ID), afterFirstFiles)
  assert.deepEqual(store.getNote(NOTE_ID), first.note)
  assert.deepEqual(store.listNoteVersions(NOTE_ID), versions1)

  // Same normalized values are a true no-op: no new bytes, version or clock tick.
  clock.resetCalls()
  const noop = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: first.revision,
    title: '  人工编辑标题 NEWMANUAL4821  ',
    personalNote: firstPersonal + '\r\n  ',
  })
  assert.equal(noop.ok, true)
  assert.equal(noop.noChange, true)
  assert.equal(noop.revision, first.revision)
  assert.equal(noop.note.updatedAt, stamp1)
  assert.equal(clock.calls, 0)
  assert.deepEqual(snapshotActive(store, NOTE_ID), afterFirstFiles)
  assert.deepEqual(store.listNoteVersions(NOTE_ID), versions1)

  // Second title edit keeps the ORIGINAL generated title and only bumps title timestamp.
  clock.advance()
  const stamp2 = clock.iso()
  const secondTitle = '人工编辑标题二次 SECONDMANUAL-5538'
  const second = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: first.revision,
    title: secondTitle,
    personalNote: firstPersonal,
  })
  assert.equal(second.ok, true)
  assert.equal(second.note.title, secondTitle)
  assert.equal(second.note.personalNote, firstPersonal)
  assert.equal(second.note.updatedAt, stamp2)
  assert.deepEqual(second.note.manualEdit, {
    titleEditedAt: stamp2,
    supplementEditedAt: stamp1,
    originalTitle: original.title,
  })
  assert.equal(second.note.titleSource, 'manual')
  assert.equal(second.note.quality.integritySealed, true)
  assert.equal(second.note.quality.hash, second.revision)
  assert.notEqual(second.revision, first.revision)
  assert.deepEqual(second.note.anchors, original.anchors)
  assert.equal(store.listNoteVersions(NOTE_ID).length, 2)
  assert.equal(store.listNoteVersions(NOTE_ID)[0].reason, 'manual-edit')
  assert.equal(store.listNoteVersions(NOTE_ID)[0].title, firstTitle)
  assert.deepEqual(store.getNoteVersion(NOTE_ID, second.archivedVersion).note, first.note)

  // Personal-only edit (title resent unchanged) does not alter manual title provenance.
  clock.advance()
  const stamp3 = clock.iso()
  const thirdPersonal = '仅修改补充 THIRDNOTE-6619\n第二行'
  const third = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: second.revision,
    title: secondTitle,
    personalNote: '  仅修改补充 THIRDNOTE-6619\r\n第二行  ',
  })
  assert.equal(third.ok, true)
  assert.equal(third.note.title, secondTitle)
  assert.equal(third.note.personalNote, thirdPersonal)
  assert.equal(third.note.updatedAt, stamp3)
  assert.deepEqual(third.note.manualEdit, {
    titleEditedAt: stamp2,
    supplementEditedAt: stamp3,
    originalTitle: original.title,
  })
  assert.equal(third.note.quality.hash, third.revision)
  assert.notEqual(third.revision, second.revision)
  assert.deepEqual(third.note.anchors, original.anchors)
  let summary = store.listNotes().find((row) => row.id === NOTE_ID)
  assert.equal(summary.title, secondTitle)
  assert.equal(summary.manualTitle, true)
  assert.equal(summary.hasPersonalNote, true)

  // Clearing the supplement removes the optional field, keeps manual title/timestamps separate.
  clock.advance()
  const stamp4 = clock.iso()
  const cleared = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: third.revision,
    title: secondTitle,
    personalNote: '',
  })
  assert.equal(cleared.ok, true)
  assert.equal(Object.prototype.hasOwnProperty.call(cleared.note, 'personalNote'), false)
  assert.equal(cleared.note.title, secondTitle)
  assert.equal(cleared.note.titleSource, 'manual')
  assert.equal(cleared.note.updatedAt, stamp4)
  assert.deepEqual(cleared.note.manualEdit, {
    titleEditedAt: stamp2,
    supplementEditedAt: stamp4,
    originalTitle: original.title,
  })
  assert.equal(cleared.note.quality.hash, cleared.revision)
  assert.notEqual(cleared.revision, third.revision)
  assert.deepEqual(cleared.note.anchors, original.anchors)
  summary = store.listNotes().find((row) => row.id === NOTE_ID)
  assert.equal(summary.manualTitle, true)
  assert.equal(summary.hasPersonalNote, false)
  const clearedMarkdown = fs.readFileSync(store.noteLocation(NOTE_ID).markdown, 'utf8')
  assert.equal(clearedMarkdown.includes('个人补充（本人填写'), false)
  assert.equal(clearedMarkdown.includes('THIRDNOTE-6619'), false)

  const finalStore = openStore(directory, clock).store
  const finalLifecycle = createNoteLifecycle({ store: finalStore, now: clock.now })
  assert.deepEqual(finalStore.getNote(NOTE_ID), cleared.note)
  assert.deepEqual(finalLifecycle.editableView(finalStore.getNote(NOTE_ID)), {
    title: secondTitle,
    personalNote: '',
  })
})

test('supplement-only edit keeps titleSource model and records only supplement provenance', (t) => {
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  const originalRevision = noteContentHash(original)
  clock.advance()
  const stamp = clock.iso()
  const result = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: originalRevision,
    title: original.title,
    personalNote: '只写个人补充 ONLYPERSONAL-2841\r\n第二行',
  })
  assert.equal(result.ok, true)
  assert.equal(result.note.title, original.title)
  assert.equal(result.note.titleSource, 'model')
  assert.equal(result.note.personalNote, '只写个人补充 ONLYPERSONAL-2841\n第二行')
  assert.equal(result.note.updatedAt, stamp)
  assert.deepEqual(Object.keys(result.note.manualEdit), ['supplementEditedAt'])
  assert.equal(result.note.manualEdit.supplementEditedAt, stamp)
  assert.equal(result.note.manualEdit.originalTitle, undefined)
  assert.equal(result.note.manualEdit.titleEditedAt, undefined)
  assert.equal(result.note.quality.integritySealed, true)
  assert.equal(result.note.quality.hash, result.revision)
  assert.notEqual(result.revision, originalRevision)
  assert.deepEqual(result.note.anchors, original.anchors)
  assert.equal(store.listNoteVersions(NOTE_ID)[0].reason, 'manual-edit')
  const summary = store.listNotes().find((row) => row.id === NOTE_ID)
  assert.equal(summary.title, original.title)
  assert.equal(summary.manualTitle, false)
  assert.equal(summary.hasPersonalNote, true)
})

// ---------------------------------------------------------------------------
// 2. Version restore, generated saves and retention
// ---------------------------------------------------------------------------

test('restoring an old version goes back to it, archives the current manual version, and does not preserve manual fields', (t) => {
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  const v0 = noteContentHash(original)
  clock.advance()
  lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: v0,
    title: '第一版人工标题 RESTORE-M1',
    personalNote: '第一版人工补充 RESTORE-P1',
  })
  clock.advance()
  const r2 = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(store.getNote(NOTE_ID)),
    title: '第二版人工标题 RESTORE-M2',
    personalNote: '第二版人工补充 RESTORE-P2',
  })
  const currentBefore = store.getNote(NOTE_ID)
  assert.equal(currentBefore.title, '第二版人工标题 RESTORE-M2')
  assert.equal(currentBefore.titleSource, 'manual')
  assert.equal(currentBefore.personalNote, '第二版人工补充 RESTORE-P2')
  assert.equal(r2.note.manualEdit.originalTitle, original.title)

  const versionsBefore = store.listNoteVersions(NOTE_ID)
  assert.equal(versionsBefore.length, 2)
  assert.equal(versionsBefore[0].reason, 'manual-edit')
  assert.equal(versionsBefore[0].title, '第一版人工标题 RESTORE-M1')
  assert.equal(versionsBefore[1].reason, 'manual-edit')
  assert.equal(versionsBefore[1].title, original.title)

  const restored = store.restoreNoteVersion(NOTE_ID, versionsBefore[1].versionId)
  assert.equal(restored.ok, true)
  assert.equal(restored.restoredFrom, versionsBefore[1].versionId)
  const after = store.getNote(NOTE_ID)
  assert.equal(after.title, original.title)
  assert.equal(after.titleSource, 'model')
  assert.equal(Object.prototype.hasOwnProperty.call(after, 'personalNote'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(after, 'manualEdit'), false)
  assert.equal(after.quality.integritySealed, true)
  for (const key of ['id', 'source', 'body', 'claims', 'anchors', 'sources', 'references', 'templateData']) {
    assert.deepEqual(after[key], original[key], 'restored old generated content: ' + key)
  }

  const versionsAfter = store.listNoteVersions(NOTE_ID)
  assert.equal(versionsAfter.length, 3)
  assert.equal(versionsAfter[0].reason, 'overwrite')
  assert.equal(versionsAfter[0].title, currentBefore.title)
  assert.deepEqual(store.getNoteVersion(NOTE_ID, versionsAfter[0].versionId).note, currentBefore)
  assert.equal(versionsAfter[1].versionId, versionsBefore[0].versionId)
  assert.equal(versionsAfter[2].versionId, versionsBefore[1].versionId)
})

test('generated save with preserveManual keeps manual title/personal but overwrites generated fields', (t) => {
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  clock.advance()
  const edited = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(original),
    title: '人工保留标题 PRESERVEMANUAL-7712',
    personalNote: '人工保留补充 PRESERVENOTE-8823\n第二行',
  }).note
  assert.equal(edited.titleSource, 'manual')

  const incoming = structuredClone(edited)
  incoming.title = '生成器覆盖标题 GENERATED-OVERWRITE'
  incoming.titleSource = 'model'
  incoming.personalNote = '生成器企图覆盖的补充'
  delete incoming.manualEdit
  incoming.body = incoming.body + '\n\n生成器新增段落 GENERATORBODY-9934。'
  incoming.updatedAt = '2027-03-04T05:06:07.000Z'
  const saved = store.saveNote(incoming, { preserveManual: true })
  assert.equal(saved.ok, true)
  assert.equal(saved.note.title, edited.title)
  assert.equal(saved.note.titleSource, 'manual')
  assert.equal(saved.note.personalNote, edited.personalNote)
  assert.deepEqual(saved.note.manualEdit, edited.manualEdit)
  assert.equal(saved.note.body, incoming.body)
  assert.ok(saved.note.body.includes('GENERATORBODY-9934'))
  assert.equal(saved.note.updatedAt, incoming.updatedAt)
  assert.notEqual(noteContentHash(saved.note), noteContentHash(edited))
  assert.notEqual(saved.note.quality.integritySealed, false)

  assert.equal(saved.archivedVersion, store.listNoteVersions(NOTE_ID)[0].versionId)
  assert.equal(store.listNoteVersions(NOTE_ID)[0].reason, 'overwrite')
  assert.deepEqual(store.listNoteVersions(NOTE_ID)[0].title, edited.title)
  assert.deepEqual(store.getNoteVersion(NOTE_ID, saved.archivedVersion).note, edited)
  assert.deepEqual(store.getNote(NOTE_ID), saved.note)
})

test('manual edits honor version keep retention and prune the oldest archived versions', (t) => {
  const { store, clock } = makeWorkspace(t, { keep: 2 })
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  const originalVersionTitle = original.title
  let revision = noteContentHash(original)
  let firstArchived = null
  for (let index = 1; index <= 3; index += 1) {
    clock.advance()
    const result = lc.updateDetails({
      noteId: NOTE_ID,
      baseRevision: revision,
      title: '保留版本 M' + index,
      personalNote: '保留补充 P' + index,
    })
    assert.equal(result.ok, true)
    revision = result.revision
    if (index === 1) firstArchived = result.archivedVersion
  }
  const versions = store.listNoteVersions(NOTE_ID)
  assert.equal(versions.length, 2)
  assert.deepEqual(versions.map((row) => row.title), ['保留版本 M2', '保留版本 M1'])
  assert.ok(versions.every((row) => row.reason === 'manual-edit'))
  assert.equal(versions.some((row) => row.title === originalVersionTitle), false)
  expectCode(() => store.getNoteVersion(NOTE_ID, firstArchived), 'NOTE_VERSION_NOT_FOUND')
  assert.equal(store.getNote(NOTE_ID).title, '保留版本 M3')
})

// ---------------------------------------------------------------------------
// 3. Search, KB, exports and escaping
// ---------------------------------------------------------------------------

test('search and KB counts stay stable; new title/personal hit, old generated title misses; Markdown/HTML exports include personal note', (t) => {
  const { store, clock } = makeWorkspace(t)
  seedNote(store, { id: OTHER_ID, title: '另一篇保留笔记 OTHERNOTE-1020' })
  const original = seedNote(store)
  assert.equal(store.listNotes().length, 2)
  assert.equal(store.readKb().notes.length, 2)
  const baselineHits = store.kbSearch('OLDGEN-7391')
  assert.equal(baselineHits.hits.length, 1)
  assert.equal(baselineHits.hits[0].id, NOTE_ID)
  assert.equal(store.kbSearch('PERSONALSEARCH5462').hits.length, 0)

  const lc = createNoteLifecycle({ store, now: clock.now })
  clock.advance()
  const result = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(original),
    title: '人工检索标题 SEARCHNEW3187',
    personalNote: '检索个人补充 PERSONALSEARCH5462\n第二行 PERSONALEXTRA1109',
  })
  assert.equal(result.ok, true)

  assert.equal(store.listNotes().length, 2)
  assert.equal(store.readKb().notes.length, 2)
  assert.equal(store.listNotes().filter((row) => row.id === NOTE_ID).length, 1)
  const rawSummary = store.readKb().notes.find((row) => row.id === NOTE_ID)
  assert.equal(rawSummary.title, '人工检索标题 SEARCHNEW3187')
  assert.equal(rawSummary.manualTitle, true)
  assert.equal(rawSummary.hasPersonalNote, true)
  assert.ok(rawSummary.searchText.includes('searchnew3187'))
  assert.ok(rawSummary.searchText.includes('personalsearch5462'))
  assert.equal(rawSummary.claimCount, original.claims.length)
  assert.equal(rawSummary.anchorCount, original.anchors.length)
  assert.equal(rawSummary.source.bvid, DEMO.source.bvid)

  assert.equal(store.kbSearch('OLDGEN-7391').hits.some((row) => row.id === NOTE_ID), false)
  assert.equal(store.kbSearch('OLDGEN-7391').hits.length, 0)
  assert.equal(store.kbSearch('生成原标题').hits.length, 0)
  assert.deepEqual(store.listNotes({ query: 'OLDGEN-7391' }), [])
  assert.equal(store.listNotes({ query: 'OTHERNOTE-1020' }).length, 1)

  const byNewTitle = store.kbSearch('SEARCHNEW3187')
  assert.equal(byNewTitle.hits.length, 1)
  assert.equal(byNewTitle.hits[0].id, NOTE_ID)
  assert.equal(byNewTitle.hits[0].title, '人工检索标题 SEARCHNEW3187')
  const byPersonal = store.kbSearch('PERSONALSEARCH5462')
  assert.equal(byPersonal.hits.length, 1)
  assert.equal(byPersonal.hits[0].id, NOTE_ID)
  assert.equal(store.kbSearch('PERSONALEXTRA1109').hits[0].id, NOTE_ID)
  assert.equal(store.kbSearch('OTHERNOTE-1020').hits[0].id, OTHER_ID)

  const note = store.getNote(NOTE_ID)
  const markdown = renderNoteMarkdown(note)
  const html = renderNoteHtml(note)
  assert.ok(markdown.includes('## 个人补充（本人填写，非生成内容）'))
  assert.ok(markdown.includes('> 检索个人补充 PERSONALSEARCH5462'))
  assert.ok(markdown.includes('> 第二行 PERSONALEXTRA1109'))
  assert.ok(html.includes('个人补充（本人填写，非生成内容）'))
  assert.ok(html.includes('PERSONALSEARCH5462'))
  assert.ok(html.includes('PERSONALEXTRA1109'))
  assert.ok(markdown.startsWith('# 人工检索标题 SEARCHNEW3187\n'))
})

test('manual title and personal note cannot inject Markdown links or raw HTML/script/b tags', (t) => {
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  const title = '人工标题 XSSHEAD3344 **加粗** [链接](https://example.test) <script>alert(1)</script>'
  const personal = [
    '个人补充第一行 XSSBODY4455',
    '<script>alert(2)</script>',
    '<img src=x onerror="alert(3)">',
    '<b>粗体</b>',
    '[链接](javascript:alert(4))',
  ].join('\n')
  clock.advance()
  const result = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(original),
    title,
    personalNote: personal,
  })
  assert.equal(result.ok, true)
  assert.equal(result.note.title, title)
  const markdown = renderNoteMarkdown(store.getNote(NOTE_ID))
  const html = renderNoteHtml(store.getNote(NOTE_ID))
  const heading = markdown.split('\n')[0]

  assert.ok(heading.startsWith('# 人工标题 XSSHEAD3344'))
  assert.ok(heading.includes('\\*\\*加粗\\*\\*'))
  assert.ok(heading.includes('\\[链接\\]'))
  assert.ok(heading.includes('\\<script\\>'))
  assert.equal(heading.includes('**加粗**'), false)
  assert.equal(markdown.includes('<script>'), false)
  assert.equal(/(^|[^\\])<img/.test(markdown), false)
  assert.equal(/(^|[^\\])<b(?:\s|>)/.test(markdown), false)
  assert.equal(markdown.includes('](javascript:'), false)
  assert.ok(markdown.includes('## 个人补充（本人填写，非生成内容）'))
  assert.ok(markdown.includes('XSSBODY4455'))
  assert.ok(markdown.includes('\\<script\\>alert\\(2\\)'))
  assert.ok(markdown.includes('\\<img src=x onerror='))
  const personalLines = markdown.split('\n').filter((line) => line.startsWith('> <') || line.startsWith('> \\<') || line.includes('XSSBODY') || line.includes('粗体'))
  assert.ok(personalLines.length >= 3)
  for (const line of markdown.split('\n').filter((row) => row.includes('XSSBODY') || row.includes('alert(2)') || row.includes('粗体'))) {
    assert.ok(line.startsWith('> '), 'personal line must be quoted: ' + line)
  }

  assert.equal(html.includes('<script'), false)
  assert.equal(html.includes('<img'), false)
  assert.equal(/<b(?:\s|>)/i.test(html), false)
  assert.equal(html.includes('<strong>加粗</strong>'), false)
  assert.ok(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'))
  assert.ok(html.includes('&lt;img src=x onerror='))
  assert.ok(html.includes('&lt;b&gt;粗体&lt;/b&gt;'))
  assert.ok(html.includes('XSSBODY4455'))
  assert.ok(html.includes('XSSHEAD3344'))
})

// ---------------------------------------------------------------------------
// 4. Validation and error codes
// ---------------------------------------------------------------------------

test('invalid ids, stale revisions and missing confirmations fail with stable codes and no side effects', (t) => {
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const note = seedNote(store)
  const revision = noteContentHash(note)
  const filesBefore = snapshotActive(store, NOTE_ID)
  const kbBefore = fs.readFileSync(store.paths.kbFile).toString('base64')

  expectCode(() => lc.updateDetails({ noteId: 'not-a-note', baseRevision: revision, title: '合法标题' }), 'NOTE_NOT_FOUND')
  expectCode(() => lc.updateDetails({ noteId: 'note_missing_lifecycle', baseRevision: revision, title: '合法标题' }), 'NOTE_NOT_FOUND')
  expectCode(() => lc.trashNote({ noteId: 'not-a-note', baseRevision: revision, confirm: true }), 'NOTE_NOT_FOUND')
  expectCode(() => lc.trashNote({ noteId: 'note_missing_lifecycle', baseRevision: revision, confirm: true }), 'NOTE_NOT_FOUND')
  expectCode(() => lc.restoreFromTrash({ trashId: 'trash_missing_abcdef' }), 'TRASH_NOT_FOUND')
  expectCode(() => lc.purgeFromTrash({ trashId: 'trash_missing_abcdef', confirm: true }), 'TRASH_NOT_FOUND')
  expectCode(() => lc.purgeFromTrash({ trashId: 'trash_missing_abcdef' }), 'CONFIRM_REQUIRED')
  expectCode(() => lc.trashNote({ noteId: NOTE_ID, baseRevision: revision }), 'CONFIRM_REQUIRED')
  expectCode(() => lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: false }), 'CONFIRM_REQUIRED')
  expectCode(() => lc.trashNote({ noteId: NOTE_ID, baseRevision: 'stale-revision', confirm: true }), 'NOTE_CHANGED')
  expectCode(() => lc.updateDetails({ noteId: NOTE_ID, baseRevision: 'stale-revision', title: '不应写入' }), 'NOTE_CHANGED')
  expectCode(() => lc.trashNote({ noteId: NOTE_ID, confirm: true }), 'NOTE_CHANGED')

  assert.deepEqual(snapshotActive(store, NOTE_ID), filesBefore)
  assert.deepEqual(store.getNote(NOTE_ID), note)
  assert.equal(fs.readFileSync(store.paths.kbFile).toString('base64'), kbBefore)
  assert.deepEqual(store.listNoteVersions(NOTE_ID), [])
  assert.equal(lc.listTrash().total, 0)
  assert.equal(lc.committedEntries().length, 0)
})

// ---------------------------------------------------------------------------
// 5. Recycle bin: complete bundle, shared artifacts, restore bytes, purge
// ---------------------------------------------------------------------------

test('trash keeps a verified complete bundle, hides active note, restore returns exact bytes, purge tombstones by bvid', (t) => {
  const { store, clock, directory } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const initial = seedNote(store)
  clock.advance()
  lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(initial),
    title: '回收前标题 TRASHBEFORE-7011',
    personalNote: '回收前补充 TRASHNOTE-7022',
  })
  clock.advance()
  const latest = lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(store.getNote(NOTE_ID)),
    title: '回收前标题二 TRASHBEFORE-7033',
    personalNote: '回收前补充二 TRASHNOTE-7044',
  })
  assert.equal(latest.ok, true)
  store.saveTranscript(NOTE_ID, {
    rows: [{ start: 0, end: 1.2, text: '回收站也要保留这段逐字稿。' }],
    bvid: DEMO.source.bvid,
    provenance: 'human',
  })
  const shared = plantSharedArtifacts(store)

  const revision = noteContentHash(store.getNote(NOTE_ID))
  const beforeNote = store.getNote(NOTE_ID)
  const beforeFiles = snapshotActive(store, NOTE_ID)
  const beforeVersions = store.listNoteVersions(NOTE_ID)
  const beforeTranscript = store.readTranscript(NOTE_ID)
  assert.equal(beforeVersions.length, 2)
  assert.equal(Object.keys(beforeFiles.versions).length, 2)
  assert.ok(beforeFiles.transcript)
  assert.ok(beforeTranscript)
  const location = store.noteLocation(NOTE_ID)
  const transcriptPath = store.transcriptFile(NOTE_ID)
  const versionsDirectory = path.join(store.paths.notesDir, '.versions', NOTE_ID)

  expectCode(() => lc.trashNote({ noteId: NOTE_ID, baseRevision: revision }), 'CONFIRM_REQUIRED')
  expectCode(() => lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: false }), 'CONFIRM_REQUIRED')
  expectCode(() => lc.trashNote({ noteId: NOTE_ID, baseRevision: 'stale-revision', confirm: true }), 'NOTE_CHANGED')
  assert.deepEqual(snapshotActive(store, NOTE_ID), beforeFiles)

  clock.advance()
  const deletedAt = clock.iso()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.ok, true)
  assert.equal(trashed.trashId.startsWith('trash_'), true)
  assert.equal(trashed.deletedAt, deletedAt, 'deletedAt must use the injected fixed clock')
  assert.equal(trashed.warnings, undefined)

  const entries = lc.committedEntries()
  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.equal(entry.trashId, trashed.trashId)
  assert.equal(entry.manifest.noteId, NOTE_ID)
  assert.equal(entry.manifest.bvid, DEMO.source.bvid)
  assert.equal(entry.manifest.sourceRevision, revision)
  assert.equal(entry.manifest.title, beforeNote.title)
  assert.equal(entry.manifest.deletedAt, deletedAt)
  const manifestRoles = entry.manifest.files.map((row) => row.role).sort()
  assert.deepEqual(manifestRoles, ['markdown', 'note', 'transcript', 'version', 'version'].sort())
  const noteCopy = entry.manifest.files.find((row) => row.role === 'note')
  const markdownCopy = entry.manifest.files.find((row) => row.role === 'markdown')
  const transcriptCopy = entry.manifest.files.find((row) => row.role === 'transcript')
  assert.equal(noteCopy.name, 'note.json')
  assert.equal(markdownCopy.name, 'note.md')
  assert.equal(transcriptCopy.name, 'transcript.json')
  assert.equal(fs.readFileSync(path.join(entry.dir, noteCopy.name)).toString('base64'), beforeFiles.json)
  assert.equal(fs.readFileSync(path.join(entry.dir, markdownCopy.name)).toString('base64'), beforeFiles.markdown)
  assert.equal(fs.readFileSync(path.join(entry.dir, transcriptCopy.name)).toString('base64'), beforeFiles.transcript)
  const versionRows = entry.manifest.files.filter((row) => row.role === 'version')
  assert.deepEqual(
    versionRows.map((row) => row.name).sort(),
    Object.keys(beforeFiles.versions).map((name) => 'versions/' + name).sort(),
  )
  for (const row of versionRows) {
    const copyName = path.basename(row.name)
    assert.equal(fs.readFileSync(path.join(entry.dir, ...row.name.split('/'))).toString('base64'), beforeFiles.versions[copyName])
  }

  // Active view and projections disappear; shared roots are untouched.
  assert.equal(store.getNote(NOTE_ID), null)
  assert.equal(store.listNotes().some((row) => row.id === NOTE_ID), false)
  assert.equal(store.readKb().notes.some((row) => row.id === NOTE_ID), false)
  for (const query of ['TRASHBEFORE-7033', 'TRASHNOTE-7044', 'OLDGEN-7391']) {
    assert.equal(store.kbSearch(query).hits.some((row) => row.id === NOTE_ID), false)
  }
  assert.equal(fs.existsSync(location.json), false)
  assert.equal(fs.existsSync(location.markdown), false)
  assert.equal(fs.existsSync(transcriptPath), false)
  assert.equal(fs.existsSync(versionsDirectory), false)
  assert.equal(lc.isHidden(NOTE_ID), true)
  assert.equal(lc.isSourceSuppressed(DEMO.source.bvid), true)
  assert.deepEqual(lc.suppressedBvids(), [DEMO.source.bvid])
  assertSharedArtifactsUnchanged(shared)

  // Guarded store and mutation entry points refuse overwriting a trashed note.
  expectCode(() => store.saveNote(structuredClone(beforeNote)), 'NOTE_IN_TRASH')
  expectCode(() => lc.updateDetails({ noteId: NOTE_ID, baseRevision: revision, title: '不应该更新回收站里的笔记' }), 'NOTE_IN_TRASH')
  assert.deepEqual(lc.committedEntries().length, 1)
  assert.equal(lc.listTrash().total, 1)

  const repeatedTrash = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(repeatedTrash.ok, true)
  assert.equal(repeatedTrash.alreadyTrashed, true)
  assert.equal(repeatedTrash.trashId, trashed.trashId)
  assert.equal(lc.committedEntries().length, 1)
  assert.equal(lc.listTrash().total, 1)

  clock.advance()
  const restored = lc.restoreFromTrash({ trashId: trashed.trashId })
  assert.equal(restored.ok, true)
  assert.equal(restored.trashId, trashed.trashId)
  assert.equal(restored.noteId, NOTE_ID)
  assert.equal(restored.revision, revision)
  assert.equal(restored.alreadyRestored, undefined)
  assert.equal(restored.warnings, undefined)
  assert.deepEqual(restored.note, beforeNote)
  assert.deepEqual(store.getNote(NOTE_ID), beforeNote)
  assert.equal(noteContentHash(store.getNote(NOTE_ID)), revision)
  assert.deepEqual(snapshotActive(store, NOTE_ID), beforeFiles)
  assert.deepEqual(store.listNoteVersions(NOTE_ID), beforeVersions)
  assert.deepEqual(store.readTranscript(NOTE_ID), beforeTranscript)
  assert.equal(store.listNotes().some((row) => row.id === NOTE_ID), true)
  assert.equal(store.readKb().notes.filter((row) => row.id === NOTE_ID).length, 1)
  assert.equal(store.kbSearch('TRASHBEFORE-7033').hits.some((row) => row.id === NOTE_ID), true)
  assert.equal(lc.isHidden(NOTE_ID), false)
  assert.equal(lc.isSourceSuppressed(DEMO.source.bvid), false)
  assert.deepEqual(lc.suppressedBvids(), [])
  assert.equal(lc.committedEntries().length, 0)
  assert.equal(lc.listTrash().total, 0)
  assertSharedArtifactsUnchanged(shared)

  const repeatedRestore = lc.restoreFromTrash({ trashId: trashed.trashId })
  assert.equal(repeatedRestore.ok, true)
  assert.equal(repeatedRestore.alreadyRestored, true)
  assert.equal(repeatedRestore.trashId, trashed.trashId)
  assert.equal(repeatedRestore.revision, revision)
  assert.deepEqual(snapshotActive(store, NOTE_ID), beforeFiles)
  assert.equal(lc.listTrash().total, 0)

  // Trash again, then verify permanent-delete confirmation, idempotence and tombstone.
  clock.advance()
  const trashed2 = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed2.ok, true)
  expectCode(() => lc.purgeFromTrash({ trashId: trashed2.trashId }), 'CONFIRM_REQUIRED')
  expectCode(() => lc.purgeFromTrash({ trashId: trashed2.trashId, confirm: false }), 'CONFIRM_REQUIRED')
  assert.equal(lc.listTrash().total, 1)

  clock.advance()
  const purged = lc.purgeFromTrash({ trashId: trashed2.trashId, confirm: true })
  assert.equal(purged.ok, true)
  assert.equal(purged.trashId, trashed2.trashId)
  assert.equal(purged.noteId, NOTE_ID)
  assert.equal(purged.warnings, undefined)
  assert.equal(lc.committedEntries().length, 0)
  assert.equal(lc.listTrash().total, 0)
  assert.equal(fs.existsSync(path.join(lc.paths.trash(), trashed2.trashId)), false)
  assert.equal(fs.existsSync(path.join(lc.paths.purging(), trashed2.trashId)), false)
  assert.equal(store.getNote(NOTE_ID), null)
  assert.equal(fs.existsSync(location.json), false)
  assert.equal(fs.existsSync(location.markdown), false)
  assert.equal(fs.existsSync(transcriptPath), false)
  assert.equal(fs.existsSync(versionsDirectory), false)
  assert.equal(lc.isSourceSuppressed(DEMO.source.bvid), true)
  assert.ok(lc.suppressedBvids().includes(DEMO.source.bvid))
  const registry = readJsonFile(lc.paths.registry())
  assert.ok(registry.purged.some((row) => row.trashId === trashed2.trashId && row.noteId === NOTE_ID && row.bvid === DEMO.source.bvid))
  assertSharedArtifactsUnchanged(shared)

  const purgeAgain = lc.purgeFromTrash({ trashId: trashed2.trashId, confirm: true })
  assert.equal(purgeAgain.ok, true)
  assert.equal(purgeAgain.alreadyPurged, true)
  assert.equal(purgeAgain.trashId, trashed2.trashId)
  assert.equal(purgeAgain.noteId, NOTE_ID)
  expectCode(() => lc.restoreFromTrash({ trashId: trashed2.trashId }), 'TRASH_NOT_FOUND')
  expectCode(() => store.saveNote(structuredClone(beforeNote)), 'NOTE_IN_TRASH')
  assert.deepEqual(lc.suppressedBvids(), [DEMO.source.bvid])

  // Tombstone and guard survive a restart in a fresh store/lifecycle.
  const reopenedStore = openStore(directory, clock).store
  const reopened = createNoteLifecycle({ store: reopenedStore, now: clock.now })
  assert.equal(reopened.isSourceSuppressed(DEMO.source.bvid), true)
  assert.deepEqual(reopened.suppressedBvids(), [DEMO.source.bvid])
  expectCode(() => reopenedStore.saveNote(structuredClone(beforeNote)), 'NOTE_IN_TRASH')
  assert.equal(reopenedStore.getNote(NOTE_ID), null)
  assert.equal(reopened.listTrash().total, 0)
  assertSharedArtifactsUnchanged(shared)
})

test('restore refuses an active-note conflict without deleting or overwriting the active bytes', (t) => {
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, now: clock.now })
  const original = seedNote(store)
  clock.advance()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: noteContentHash(original), confirm: true })
  assert.equal(trashed.ok, true)

  const canonicalPath = path.join(store.paths.notesDir, NOTE_ID + '.json')
  const markdownPath = path.join(store.paths.notesDir, NOTE_ID + '.md')
  const conflictNote = {
    ...structuredClone(original),
    title: '活动冲突笔记 ACTIVE-CONFLICT-8842',
    updatedAt: clock.iso(),
  }
  const conflictJson = Buffer.from(JSON.stringify(conflictNote, null, 2) + '\n', 'utf8')
  const conflictMarkdown = Buffer.from('# ACTIVE CONFLICT MARKDOWN\n', 'utf8')
  fs.writeFileSync(canonicalPath, conflictJson)
  fs.writeFileSync(markdownPath, conflictMarkdown)

  expectCode(() => lc.restoreFromTrash({ trashId: trashed.trashId }), 'TRASH_RESTORE_CONFLICT')
  assert.deepEqual(fs.readFileSync(canonicalPath), conflictJson)
  assert.deepEqual(fs.readFileSync(markdownPath), conflictMarkdown)
  assert.equal(lc.committedEntries().length, 1)
  assert.equal(lc.committedEntries()[0].trashId, trashed.trashId)
  assert.deepEqual(jsonFilesIn(lc.paths.ops()), [])
  assert.equal(lc.isHidden(NOTE_ID), true)
})

// ---------------------------------------------------------------------------
// 6. Process-level fault injection (custom io/store wrappers)
// ---------------------------------------------------------------------------

test('trash staging copy/rename failures leave active note, transcript and versions byte-identical', async (t) => {
  for (const mode of ['staging-copy', 'staging-rename']) {
    await t.test(mode, (t2) => {
      const fault = createFaultIo()
      const { store, clock } = makeWorkspace(t2)
      const first = seedNote(store)
      store.saveNote(noteInput({ title: '第二版生成标题 SECONDGEN-8241' }))
      store.saveTranscript(NOTE_ID, {
        rows: [{ start: 0, end: 2, text: '故障注入前已有逐字稿。' }],
        bvid: DEMO.source.bvid,
        provenance: 'human',
      })
      const lc = createNoteLifecycle({ store, io: fault.io, now: clock.now })
      const activeNote = store.getNote(NOTE_ID)
      const before = snapshotActive(store, NOTE_ID)
      const kbBefore = fs.readFileSync(store.paths.kbFile).toString('base64')
      assert.equal(store.listNoteVersions(NOTE_ID).length, 1)
      assert.equal(first.title, '生成原标题 OLDGEN-7391')

      if (mode === 'staging-copy') {
        fault.fail('writeFileSync', (file) => typeof file === 'string' &&
          file.startsWith(lc.paths.staging() + path.sep) && path.basename(file) === 'note.md')
      } else {
        fault.fail('renameSync', (source, destination) => typeof source === 'string' &&
          source.startsWith(lc.paths.staging() + path.sep) && typeof destination === 'string' &&
          destination.startsWith(lc.paths.trash() + path.sep))
      }

      clock.advance()
      expectCode(() => lc.trashNote({
        noteId: NOTE_ID,
        baseRevision: noteContentHash(activeNote),
        confirm: true,
      }), 'EIO')

      assert.deepEqual(snapshotActive(store, NOTE_ID), before)
      assert.deepEqual(store.getNote(NOTE_ID), activeNote)
      assert.equal(fs.readFileSync(store.paths.kbFile).toString('base64'), kbBefore)
      assert.deepEqual(lc.committedEntries(), [])
      assert.deepEqual(lc.listTrash().items, [])
      assert.deepEqual(readDirSafe(lc.paths.staging()), [])
      assert.deepEqual(readDirSafe(lc.paths.trash()), [])
      assert.deepEqual(jsonFilesIn(lc.paths.ops()), [])
    })
  }
})

test('edit canonical write failure leaves the previous canonical, markdown and KB intact', (t) => {
  const fault = createFaultIo()
  const { store, clock } = makeWorkspace(t)
  const original = seedNote(store)
  const lc = createNoteLifecycle({ store, io: fault.io, now: clock.now })
  const location = store.noteLocation(NOTE_ID)
  const before = snapshotActive(store, NOTE_ID)
  const beforeNote = store.getNote(NOTE_ID)
  const revision = noteContentHash(beforeNote)
  const kbBefore = fs.readFileSync(store.paths.kbFile).toString('base64')
  const markdownBefore = fs.readFileSync(location.markdown).toString('base64')
  fault.fail('renameSync', (source, destination) => typeof destination === 'string' && destination === location.json)

  clock.advance()
  expectCode(() => lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: revision,
    title: '注入失败不应写入 FAILEDIT-1122',
    personalNote: '注入失败不应写入补充 FAILNOTE-3344',
  }), 'EIO')

  assert.equal(fs.readFileSync(location.json).toString('base64'), before.json)
  assert.equal(fs.readFileSync(location.markdown).toString('base64'), markdownBefore)
  assert.deepEqual(store.getNote(NOTE_ID), beforeNote)
  assert.equal(noteContentHash(store.getNote(NOTE_ID)), revision)
  assert.equal(fs.readFileSync(store.paths.kbFile).toString('base64'), kbBefore)
  assert.equal(store.getNote(NOTE_ID).title, original.title)
  assert.equal(fs.readFileSync(location.json, 'utf8').includes('FAILEDIT-1122'), false)
  const entries = fs.readdirSync(store.paths.notesDir)
  assert.equal(entries.some((name) => name.includes('.tmp-') || name.includes('.restore-')), false)
  assert.deepEqual(jsonFilesIn(lc.paths.ops()), [])
  assert.deepEqual(lc.listTrash().items, [])
})

test('edit committed before derived refresh/rebuild failure returns warnings; reopen heals MD and KB exactly once', async (t) => {
  for (const failedMethod of ['rebuildKb', 'refreshStoredMarkdown']) {
    await t.test(failedMethod, (t2) => {
      const { store, clock, directory } = makeWorkspace(t2)
      const original = seedNote(store)
      const flags = { rebuildKb: false, refreshStoredMarkdown: false }
      const proxy = { ...store }
      for (const name of Object.keys(flags)) {
        proxy[name] = (...args) => {
          if (flags[name]) {
            const error = new Error('injected ' + name + ' failure')
            error.code = 'INJECTED_STORE_FAILURE'
            throw error
          }
          return store[name](...args)
        }
      }
      const lc = createNoteLifecycle({ store: proxy, io: fs, now: clock.now })
      const markdownPath = store.noteLocation(NOTE_ID).markdown
      const markdownBefore = fs.readFileSync(markdownPath, 'utf8')
      flags[failedMethod] = true
      clock.advance()
      const stamp = clock.iso()
      const title = '提交成功但派生失败 HEALNEW5577'
      const personal = '提交成功个人补充 HEALNOTE6688\n第二行'
      const result = lc.updateDetails({
        noteId: NOTE_ID,
        baseRevision: noteContentHash(original),
        title,
        personalNote: personal,
      })

      assert.equal(result.ok, true)
      assert.equal(result.revision, noteContentHash(result.note))
      assert.equal(result.note.title, title)
      assert.equal(result.note.personalNote, personal)
      assert.equal(result.note.updatedAt, stamp)
      assert.ok(Array.isArray(result.warnings), 'derived sync failure must be reported as warnings')
      assert.ok(result.warnings.length >= 1)
      assert.ok(result.warnings.every((warning) => typeof warning.code === 'string'))
      assert.equal(store.getNote(NOTE_ID).title, title)
      assert.equal(noteContentHash(store.getNote(NOTE_ID)), result.revision)
      assert.equal(fs.readFileSync(markdownPath, 'utf8'), markdownBefore)
      assert.equal(fs.readFileSync(markdownPath, 'utf8').includes('HEALNOTE6688'), false)
      assert.equal(jsonFilesIn(lc.paths.ops()).length, 1)

      flags[failedMethod] = false
      const reopened = createNoteLifecycle({ store, now: clock.now })
      const recovery = reopened.recover()
      assert.equal(recovery.ok, true)
      assert.deepEqual(recovery.warnings, [])

      const healed = store.getNote(NOTE_ID)
      assert.equal(healed.title, title)
      assert.equal(healed.personalNote, personal)
      assert.equal(noteContentHash(healed), result.revision)
      const markdown = fs.readFileSync(markdownPath, 'utf8')
      assert.ok(markdown.includes('# ' + title + '\n'))
      assert.ok(markdown.includes('## 个人补充（本人填写，非生成内容）'))
      assert.ok(markdown.includes('HEALNOTE6688'))
      const kb = store.readKb()
      assert.equal(kb.notes.length, 1)
      assert.equal(kb.notes[0].title, title)
      assert.equal(kb.notes[0].manualTitle, true)
      assert.equal(kb.notes[0].hasPersonalNote, true)
      assert.equal(store.listNotes().length, 1)
      assert.ok(store.kbSearch('HEALNEW5577').hits.some((row) => row.id === NOTE_ID))
      assert.ok(store.kbSearch('HEALNOTE6688').hits.some((row) => row.id === NOTE_ID))
      assertSingleCanonical(store, NOTE_ID)
      assert.equal(store.listNoteVersions(NOTE_ID).length, 1)
      assert.deepEqual(jsonFilesIn(reopened.paths.ops()), [])
      assert.equal(reopened.listTrash().total, 0)

      // A second reopen/recover is a harmless idempotent pass.
      const reopenedAgain = createNoteLifecycle({ store, now: clock.now })
      assert.equal(reopenedAgain.recover().ok, true)
      assert.deepEqual(jsonFilesIn(reopenedAgain.paths.ops()), [])
      assertSingleCanonical(store, NOTE_ID)
    })
  }
})

test('trash committed before active cleanup fails still hides note; reopen finishes cleanup and keeps the trash bundle restorable', (t) => {
  const fault = createFaultIo()
  const { store, clock } = makeWorkspace(t)
  const original = seedNote(store)
  store.saveTranscript(NOTE_ID, {
    rows: [{ start: 0, end: 1, text: '提交清理失败前已有逐字稿。' }],
    bvid: DEMO.source.bvid,
    provenance: 'human',
  })
  const lc = createNoteLifecycle({ store, io: fault.io, now: clock.now })
  const location = store.noteLocation(NOTE_ID)
  const revision = noteContentHash(store.getNote(NOTE_ID))
  let hold = true
  fault.fail('rmSync', (target) => typeof target === 'string' && target === location.json, {
    when: () => hold,
    times: Infinity,
    code: 'EPERM',
  })

  clock.advance()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.ok, true)
  assert.ok(Array.isArray(trashed.warnings))
  assert.ok(trashed.warnings.some((warning) => warning.code === 'CLEANUP_FAILED'))
  assert.equal(lc.committedEntries().length, 1)
  assert.equal(fs.existsSync(location.json), true, 'injected cleanup failure leaves canonical bytes on disk')
  assert.equal(fs.existsSync(location.markdown), false)
  assert.equal(fs.existsSync(store.transcriptFile(NOTE_ID)), false)
  assert.equal(store.getNote(NOTE_ID), null)
  assert.equal(lc.listTrash().total, 1)
  assert.equal(jsonFilesIn(lc.paths.ops()).length, 1)

  hold = false
  const reopened = createNoteLifecycle({ store, io: fault.io, now: clock.now })
  const recovery = reopened.recover()
  assert.equal(recovery.ok, true)
  assert.deepEqual(recovery.warnings, [])
  assert.equal(fs.existsSync(location.json), false)
  assert.equal(fs.existsSync(location.markdown), false)
  assert.equal(fs.existsSync(store.transcriptFile(NOTE_ID)), false)
  assert.deepEqual(jsonFilesIn(reopened.paths.ops()), [])
  assert.equal(reopened.committedEntries().length, 1)
  assert.equal(reopened.listTrash().total, 1)
  assert.equal(store.getNote(NOTE_ID), null)
  assert.equal(store.listNotes().length, 0)
  assert.equal(store.readKb().notes.length, 0)

  const restored = reopened.restoreFromTrash({ trashId: trashed.trashId })
  assert.equal(restored.ok, true)
  assert.equal(restored.revision, revision)
  assert.equal(store.getNote(NOTE_ID).title, original.title)
  assert.equal(reopened.listTrash().total, 0)
})

test('restore canonical write failure keeps the trash bundle; reopen finishes restore to exact original bytes', (t) => {
  const fault = createFaultIo()
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, io: fault.io, now: clock.now })
  const initial = seedNote(store)
  clock.advance()
  lc.updateDetails({
    noteId: NOTE_ID,
    baseRevision: noteContentHash(initial),
    title: '恢复失败测试保持旧内容 RESTORECANON-9251',
    personalNote: '恢复失败测试补充 RESTORENOTE-9362',
  })
  store.saveTranscript(NOTE_ID, {
    rows: [{ start: 0, end: 2, text: '恢复 canonical 前失败仍保留回收站。' }],
    bvid: DEMO.source.bvid,
    provenance: 'human',
  })
  const beforeNote = store.getNote(NOTE_ID)
  const revision = noteContentHash(beforeNote)
  const beforeFiles = snapshotActive(store, NOTE_ID)
  clock.advance()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.ok, true)
  const canonicalPath = path.join(store.paths.notesDir, NOTE_ID + '.json')
  let hold = true
  fault.fail('renameSync', (source, destination) => typeof destination === 'string' && destination === canonicalPath, {
    when: () => hold,
    times: Infinity,
    code: 'EPERM',
  })

  clock.advance()
  expectCode(() => lc.restoreFromTrash({ trashId: trashed.trashId }), 'EPERM')
  assert.equal(fs.existsSync(canonicalPath), false)
  assert.equal(lc.committedEntries().length, 1)
  assert.equal(lc.committedEntries()[0].trashId, trashed.trashId)
  assert.equal(jsonFilesIn(lc.paths.ops()).length, 1)
  assert.equal(store.getNote(NOTE_ID), null)

  hold = false
  const reopened = createNoteLifecycle({ store, now: clock.now })
  const recovery = reopened.recover()
  assert.equal(recovery.ok, true)
  assert.deepEqual(recovery.warnings, [])
  assert.deepEqual(store.getNote(NOTE_ID), beforeNote)
  assert.equal(noteContentHash(store.getNote(NOTE_ID)), revision)
  assert.deepEqual(snapshotActive(store, NOTE_ID), beforeFiles)
  assert.equal(reopened.committedEntries().length, 0)
  assert.equal(reopened.listTrash().total, 0)
  assert.deepEqual(jsonFilesIn(reopened.paths.ops()), [])
  assert.deepEqual(readDirSafe(reopened.paths.purging()), [])
  assert.equal(fs.existsSync(store.transcriptFile(NOTE_ID)), true)
  assert.equal(store.listNotes().length, 1)
  assertSingleCanonical(store, NOTE_ID)
})

test('restore KB rebuild failure after retiring trash reports warning; reopen repairs the index without touching restored files', (t) => {
  const { store, clock } = makeWorkspace(t)
  let kbFailure = false
  const proxy = { ...store }
  proxy.rebuildKb = () => {
    if (kbFailure) {
      const error = new Error('injected rebuildKb failure after retire')
      error.code = 'INJECTED_STORE_FAILURE'
      throw error
    }
    return store.rebuildKb()
  }
  const lc = createNoteLifecycle({ store: proxy, now: clock.now })
  const original = seedNote(store)
  const revision = noteContentHash(original)
  const beforeFiles = snapshotActive(store, NOTE_ID)
  clock.advance()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.ok, true)
  assert.equal(lc.listTrash().total, 1)

  kbFailure = true
  const restored = lc.restoreFromTrash({ trashId: trashed.trashId })
  assert.equal(restored.ok, true)
  assert.equal(restored.trashId, trashed.trashId)
  assert.equal(restored.revision, revision)
  assert.ok(Array.isArray(restored.warnings))
  assert.ok(restored.warnings.some((warning) => warning.code === 'KB_SYNC_FAILED'))
  assert.equal(proxy.getNote(NOTE_ID).title, original.title)
  assert.equal(store.getNote(NOTE_ID).title, original.title)
  assert.equal(store.listNotes().length, 0, 'stale KB is still empty pending repair')
  assert.equal(lc.committedEntries().length, 0)
  assert.equal(fs.existsSync(path.join(lc.paths.purging(), trashed.trashId)), true)
  assert.equal(jsonFilesIn(lc.paths.ops()).length, 1)

  kbFailure = false
  const reopened = createNoteLifecycle({ store, now: clock.now })
  const recovery = reopened.recover()
  assert.equal(recovery.ok, true)
  assert.deepEqual(recovery.warnings, [])
  assert.deepEqual(store.getNote(NOTE_ID), original)
  assert.deepEqual(snapshotActive(store, NOTE_ID), beforeFiles)
  assert.equal(store.listNotes().length, 1)
  assert.equal(store.readKb().notes.length, 1)
  assert.equal(store.readKb().notes[0].title, original.title)
  assert.equal(store.kbSearch('OLDGEN-7391').hits.some((row) => row.id === NOTE_ID), true)
  assert.equal(fs.existsSync(path.join(reopened.paths.purging(), trashed.trashId)), false)
  assert.deepEqual(jsonFilesIn(reopened.paths.ops()), [])
  assert.equal(reopened.listTrash().total, 0)
  assert.equal(reopened.isHidden(NOTE_ID), false)
  assertSingleCanonical(store, NOTE_ID)
})

test('purge rename failure with failed tombstone rollback keeps the intent op; reopen completes cleanup', (t) => {
  const fault = createFaultIo()
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, io: fault.io, now: clock.now })
  const original = seedNote(store)
  const revision = noteContentHash(original)
  clock.advance()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.ok, true)
  assert.equal(lc.committedEntries().length, 1)
  const entry = lc.committedEntries()[0]
  const target = path.join(lc.paths.purging(), trashed.trashId)
  let registryRenames = 0

  // First tombstone write succeeds; the rollback write (second registry rename) fails.
  fault.fail('renameSync', (source, destination) => {
    if (typeof destination !== 'string' || destination !== lc.paths.registry()) return false
    registryRenames += 1
    return registryRenames === 2
  }, { times: 1, code: 'EPERM' })
  // The trash -> purging rename itself fails before anything moves.
  fault.fail('renameSync', (source, destination) =>
    typeof source === 'string' && source === entry.dir && destination === target,
  { times: 1, code: 'EXDEV' })

  expectCode(() => lc.purgeFromTrash({ trashId: trashed.trashId, confirm: true }), 'EXDEV')
  assert.equal(registryRenames, 2)
  const registry = readJsonFile(lc.paths.registry())
  assert.ok(registry.purged.some((row) => row.trashId === trashed.trashId))
  assert.equal(fs.existsSync(entry.dir), true, 'failed rename leaves the committed trash bundle in place')
  assert.equal(fs.existsSync(target), false)
  assert.equal(lc.committedEntries().length, 1)
  assert.equal(jsonFilesIn(lc.paths.ops()).length, 1, 'failed rollback must retain the purge intent op')

  // Recovery must not trust the already-written tombstone as proof cleanup finished.
  const reopened = createNoteLifecycle({ store, now: clock.now })
  const recovery = reopened.recover()
  assert.equal(recovery.ok, true)
  assert.deepEqual(recovery.warnings, [])
  assert.equal(fs.existsSync(entry.dir), false)
  assert.equal(fs.existsSync(target), false)
  assert.equal(reopened.committedEntries().length, 0)
  assert.deepEqual(jsonFilesIn(reopened.paths.ops()), [])
  assert.equal(reopened.listTrash().total, 0)
  assert.equal(reopened.isSourceSuppressed(DEMO.source.bvid), true)
  assert.ok(reopened.suppressedBvids().includes(DEMO.source.bvid))
  expectCode(() => reopened.restoreFromTrash({ trashId: trashed.trashId }), 'TRASH_NOT_FOUND')
  const purgeAgain = reopened.purgeFromTrash({ trashId: trashed.trashId, confirm: true })
  assert.equal(purgeAgain.ok, true)
  assert.equal(purgeAgain.alreadyPurged, true)
  assert.equal(reopened.isHidden(NOTE_ID), false)
  assert.equal(store.getNote(NOTE_ID), null)
  expectCode(() => store.saveNote(structuredClone(original)), 'NOTE_IN_TRASH')
})

test('purge cleanup rm failure disappears from trash list and is cleaned on reopen while tombstone remains', (t) => {
  const fault = createFaultIo()
  const { store, clock } = makeWorkspace(t)
  const lc = createNoteLifecycle({ store, io: fault.io, now: clock.now })
  const original = seedNote(store)
  const revision = noteContentHash(original)
  clock.advance()
  const trashed = lc.trashNote({ noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.ok, true)
  const target = path.join(lc.paths.purging(), trashed.trashId)
  let hold = true
  fault.fail('rmSync', (candidate) => typeof candidate === 'string' && candidate === target, {
    when: () => hold,
    times: Infinity,
    code: 'EPERM',
  })

  clock.advance()
  const purged = lc.purgeFromTrash({ trashId: trashed.trashId, confirm: true })
  assert.equal(purged.ok, true)
  assert.ok(Array.isArray(purged.warnings))
  assert.ok(purged.warnings.some((warning) => warning.code === 'PURGE_CLEANUP_PENDING'))
  assert.equal(fs.existsSync(target), true)
  assert.equal(lc.committedEntries().length, 0)
  assert.equal(lc.isSourceSuppressed(DEMO.source.bvid), true)
  assert.ok(lc.suppressedBvids().includes(DEMO.source.bvid))
  assert.ok(readJsonFile(lc.paths.registry()).purged.some((row) => row.trashId === trashed.trashId))
  assert.equal(jsonFilesIn(lc.paths.ops()).length, 1)

  const listWhileHeld = lc.listTrash()
  assert.equal(listWhileHeld.total, 0)
  assert.deepEqual(listWhileHeld.items, [])
  assert.equal(fs.existsSync(target), true)
  assert.equal(lc.committedEntries().length, 0)

  hold = false
  const reopened = createNoteLifecycle({ store, now: clock.now })
  const recovery = reopened.recover()
  assert.equal(recovery.ok, true)
  assert.deepEqual(recovery.warnings, [])
  assert.equal(fs.existsSync(target), false)
  assert.deepEqual(readDirSafe(reopened.paths.purging()), [])
  assert.deepEqual(jsonFilesIn(reopened.paths.ops()), [])
  assert.equal(reopened.listTrash().total, 0)
  assert.equal(reopened.committedEntries().length, 0)
  assert.equal(reopened.isSourceSuppressed(DEMO.source.bvid), true)
  assert.ok(reopened.suppressedBvids().includes(DEMO.source.bvid))
  expectCode(() => store.saveNote(structuredClone(original)), 'NOTE_IN_TRASH')
  assert.equal(store.getNote(NOTE_ID), null)
  assert.deepEqual(jsonFilesIn(lc.paths.ops()), [])
})
