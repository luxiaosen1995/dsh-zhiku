import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { createStore } from '../src/store.js'
import { makeVersionId, validateVersionsPatch, versionsSettingsOf } from '../src/versions.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))

function makeStore(t, keep) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-versions-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const state = { keep }
  const store = createStore({
    workspacePath: directory,
    now: () => new Date('2026-12-19T04:00:00.000Z'),
    getVersionKeep: () => state.keep,
  })
  store.ensure()
  return { store, state }
}

function noteWith(title, extra = {}) {
  return {
    ...structuredClone(DEMO),
    title,
    updatedAt: '2026-12-19T04:00:00.000Z',
    ...extra,
  }
}

test('versions settings: default 10, integer bounds, validation', () => {
  assert.deepEqual(versionsSettingsOf(), { keep: 10 })
  assert.deepEqual(versionsSettingsOf({ versions: { keep: 0 } }), { keep: 0 })
  assert.deepEqual(versionsSettingsOf({ versions: { keep: 51 } }), { keep: 10 })
  assert.equal(validateVersionsPatch({ keep: 0 }).ok, true)
  assert.equal(validateVersionsPatch({ keep: 50 }).ok, true)
  assert.equal(validateVersionsPatch({ keep: 51 }).code, 'INVALID_VERSIONS_KEEP')
  assert.equal(validateVersionsPatch({ keep: 1.5 }).code, 'INVALID_VERSIONS_KEEP')
  assert.equal(validateVersionsPatch({ keep: '10' }).code, 'INVALID_VERSIONS_KEEP')
  assert.equal(validateVersionsPatch({ other: 1 }).code, 'INVALID_VERSIONS_SETTINGS')
  assert.equal(makeVersionId(new Date('2026-12-19T04:05:06.007Z'), () => 0).startsWith('v20261219T040506007Z-'), true)
})

test('first save creates no version; overwrite archives the old content; list newest first', (t) => {
  const { store } = makeStore(t, 10)
  store.saveNote(noteWith('第一版'))
  assert.deepEqual(store.listNoteVersions(DEMO.id), [])
  store.saveNote(noteWith('第二版'))
  let versions = store.listNoteVersions(DEMO.id)
  assert.equal(versions.length, 1)
  assert.equal(versions[0].title, '第一版')
  assert.equal(versions[0].reason, 'overwrite')
  const old = store.getNoteVersion(DEMO.id, versions[0].versionId)
  assert.equal(old.note.title, '第一版')
  assert.equal(store.getNote(DEMO.id).title, '第二版')
  store.saveNote(noteWith('第三版'))
  versions = store.listNoteVersions(DEMO.id)
  assert.equal(versions.length, 2)
  assert.equal(versions[0].title, '第二版')
  assert.equal(versions[1].title, '第一版')
})

test('identical save is not archived; retention trims oldest and keep=0 disables', (t) => {
  const { store, state } = makeStore(t, 2)
  store.saveNote(noteWith('反复保存'))
  store.saveNote(noteWith('反复保存'))
  assert.equal(store.listNoteVersions(DEMO.id).length, 0, 'identical content is not a new version')
  store.saveNote(noteWith('v2'))
  store.saveNote(noteWith('v3'))
  store.saveNote(noteWith('v4'))
  const versions = store.listNoteVersions(DEMO.id)
  assert.equal(versions.length, 2)
  assert.equal(versions[0].title, 'v3')
  assert.equal(versions[1].title, 'v2')
  state.keep = 0
  store.saveNote(noteWith('v5'))
  assert.equal(store.listNoteVersions(DEMO.id).length, 0)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, '.versions', DEMO.id)), false)
})

test('restore restores old content, archives the previous current, and validates ids', (t) => {
  const { store } = makeStore(t, 10)
  store.saveNote(noteWith('旧版更好'))
  store.saveNote(noteWith('新版丢了细节'))
  const old = store.listNoteVersions(DEMO.id)[0]
  const result = store.restoreNoteVersion(DEMO.id, old.versionId)
  assert.equal(result.ok, true)
  assert.equal(result.restoredFrom, old.versionId)
  assert.equal(store.getNote(DEMO.id).title, '旧版更好')
  const versions = store.listNoteVersions(DEMO.id)
  assert.equal(versions.length, 2)
  assert.equal(versions[0].title, '新版丢了细节')
  assert.throws(() => store.getNoteVersion(DEMO.id, 'bad-id'), (error) => error.code === 'INVALID_VERSION_ID')
  assert.throws(() => store.getNoteVersion(DEMO.id, 'v20261219T040000000Z-zzzzzz'), (error) => error.code === 'NOTE_VERSION_NOT_FOUND')
})

test('pruneAllVersions applies a lowered keep immediately; deleteNote removes history and transcript', (t) => {
  const { store, state } = makeStore(t, 3)
  store.saveNote(noteWith('a'))
  store.saveNote(noteWith('b'))
  store.saveNote(noteWith('c'))
  store.saveNote(noteWith('d'))
  assert.equal(store.listNoteVersions(DEMO.id).length, 3)
  state.keep = 1
  const pruned = store.pruneAllVersions()
  assert.equal(pruned.ok, true)
  assert.equal(store.listNoteVersions(DEMO.id).length, 1)
  store.saveTranscript(DEMO.id, { rows: [{ start: 0, end: 1, text: '一句话' }], bvid: DEMO.source.bvid, provenance: 'human' })
  store.deleteNote(DEMO.id)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, '.versions', DEMO.id)), false)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, `${DEMO.id}.transcript.json`)), false)
})

test('legacy note without templateData is archived and restorable unchanged', (t) => {
  const { store } = makeStore(t, 10)
  const legacy = noteWith('旧格式'); delete legacy.templateId; delete legacy.overview; delete legacy.templateData
  store.saveNote(legacy)
  store.saveNote(noteWith('新格式'))
  const version = store.listNoteVersions(DEMO.id)[0]
  const restored = store.restoreNoteVersion(DEMO.id, version.versionId)
  assert.equal(restored.note.title, '旧格式')
  assert.equal(Object.prototype.hasOwnProperty.call(store.getNote(DEMO.id), 'templateData'), false)
})
