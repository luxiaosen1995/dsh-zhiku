import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import {
  lookupTranscript,
  queryTranscriptRows,
} from '../src/transcript-lookup.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'
import { writeSnapshotFiles } from '../src/snapshots.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))

function tempStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-transcript-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const store = createStore({ workspacePath: directory, now: () => new Date('2026-12-19T04:00:00.000Z') })
  store.ensure()
  return store
}

const ROWS = [
  { start: 0, end: 4, text: '今天教大家做辣子鸡。' },
  { start: 4, end: 8, text: '鸡腿肉带皮切成两厘米见方。' },
  { start: 8, end: 12, text: '加盐和料酒腌二十分钟。' },
  { start: 12, end: 18, text: '辣椒先用温水泡软，再剪成段。' },
  { start: 18, end: 24, text: '第一次油炸定型，第二次高温复炸。' },
  { start: 24, end: 30, text: '冰糖炒糖色时用小火，别炒糊。' },
]

test('keyword hit returns the line plus context and hit flags', () => {
  const result = queryTranscriptRows(ROWS, { keyword: '辣椒' })
  assert.equal(result.ok, true)
  assert.equal(result.total, 6)
  assert.equal(result.matched, 1)
  assert.equal(result.returned, 3)
  assert.deepEqual(result.segments.map((row) => row.text), [
    '加盐和料酒腌二十分钟。',
    '辣椒先用温水泡软，再剪成段。',
    '第一次油炸定型，第二次高温复炸。',
  ])
  assert.equal(result.segments[1].hit, true)
  assert.equal(result.segments[0].hit, undefined)
})

test('multiple keywords require all terms; context=0 and limit/truncated are honest', () => {
  const both = queryTranscriptRows(ROWS, { keyword: '鸡腿肉 料酒', context: 0 })
  assert.equal(both.matched, 0, 'no single row contains both terms')
  const one = queryTranscriptRows(ROWS, { keyword: '鸡腿肉', context: 0 })
  assert.equal(one.matched, 1)
  assert.equal(one.returned, 1)
  assert.equal(one.segments[0].text, '鸡腿肉带皮切成两厘米见方。')
  const limited = queryTranscriptRows(ROWS, { keyword: '鸡腿肉', context: 2, limit: 2 })
  assert.equal(limited.returned, 2)
  assert.equal(limited.truncated, true)
  assert.equal(limited.segments.length, 2)
})

test('time window and position selectors work; invalid ranges are errors', () => {
  const windowed = queryTranscriptRows(ROWS, { startSec: 9, endSec: 13 })
  assert.deepEqual(windowed.segments.map((row) => row.start), [8, 12])
  const head = queryTranscriptRows(ROWS, { position: 'start', limit: 2 })
  assert.deepEqual(head.segments.map((row) => row.start), [0, 4])
  const tail = queryTranscriptRows(ROWS, { position: 'end', limit: 2 })
  assert.deepEqual(tail.segments.map((row) => row.start), [18, 24])
  assert.equal(queryTranscriptRows(ROWS, { startSec: 13, endSec: 9 }).code, 'INVALID_TIME_RANGE')
  assert.equal(queryTranscriptRows(ROWS, {}).code, 'QUERY_REQUIRED')
  const none = queryTranscriptRows(ROWS, { keyword: '不存在的词' })
  assert.equal(none.ok, true)
  assert.equal(none.matched, 0)
  assert.equal(none.returned, 0)
})

test('lookup uses the note transcript sidecar and returns metadata', (t) => {
  const store = tempStore(t)
  store.saveNote(DEMO)
  store.saveTranscript(DEMO.id, {
    rows: ROWS, bvid: DEMO.source.bvid, provenance: 'ai', transcriptSource: 'local_asr',
  })
  const result = lookupTranscript({ store, paths: store.paths, noteId: DEMO.id, keyword: '冰糖', context: 0 })
  assert.equal(result.ok, true)
  assert.equal(result.source, 'sidecar')
  assert.equal(result.noteId, DEMO.id)
  assert.equal(result.provenance, 'ai')
  assert.equal(result.transcriptSource, 'local_asr')
  assert.equal(result.segments[0].text, '冰糖炒糖色时用小火，别炒糊。')
  const byBvid = lookupTranscript({ store, paths: store.paths, bvid: DEMO.source.bvid, keyword: '辣椒' })
  assert.equal(byBvid.ok, true)
  assert.equal(byBvid.noteId, DEMO.id)
  assert.equal(byBvid.segments.some((row) => row.hit === true), true)
})

test('missing transcript returns structured TRANSCRIPT_NOT_AVAILABLE (no fake rows)', (t) => {
  const store = tempStore(t)
  store.saveNote(DEMO)
  const result = lookupTranscript({ store, paths: store.paths, noteId: DEMO.id, keyword: '冰糖' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TRANSCRIPT_NOT_AVAILABLE')
  const missing = lookupTranscript({ store, paths: store.paths, noteId: 'note_missing_1', keyword: 'x' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'NOTE_NOT_FOUND')
  assert.equal(lookupTranscript({ store, paths: store.paths }).code, 'NOTE_OR_BVID_REQUIRED')
})

test('readTranscript validates malformed sidecars instead of throwing or faking', (t) => {
  const store = tempStore(t)
  fs.mkdirSync(store.paths.notesDir, { recursive: true })
  fs.writeFileSync(path.join(store.paths.notesDir, `${DEMO.id}.transcript.json`), '{bad json', 'utf8')
  store.saveNote(DEMO)
  const result = lookupTranscript({ store, paths: store.paths, noteId: DEMO.id, keyword: '冰糖' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TRANSCRIPT_SIDECAR_INVALID')
})

test('lookup falls back to snapshot subtitles when the note has no sidecar', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-transcript-snap-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const paths = resolvePaths({ workspacePath: directory })
  const capturedAt = '2026-12-19T04:00:00.000Z'
  const written = writeSnapshotFiles(paths, {
    bvid: DEMO.source.bvid, p: 1, capturedAt,
    meta: { bvid: DEMO.source.bvid, title: '字幕快照回退', owner: '测试UP', url: 'https://www.bilibili.com/video/' + DEMO.source.bvid, fetchedAt: capturedAt },
    html: '<html><body>x</body></html>',
    subtitles: [{ start: 0, end: 2, text: '第一句。' }, { start: 2, end: 4, text: '冰糖炒糖色用小火。' }, { start: 4, end: 6, text: '第三句。' }],
    danmaku: [{ t: 1, text: '弹' }],
    hotComments: [{ user: '@u', text: '热评', like: 1 }],
    now: capturedAt,
  })
  assert.equal(written.ok, true)
  const store = createStore({ workspacePath: directory, now: () => new Date(capturedAt) })
  store.ensure()
  store.saveNote({ ...DEMO, snapshot: { bvid: DEMO.source.bvid, p: 1, capturedAt } })
  const result = lookupTranscript({ store, paths, noteId: DEMO.id, keyword: '冰糖', context: 0 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.source, 'snapshot')
  assert.equal(result.segments.length, 1)
  assert.equal(result.segments[0].text, '冰糖炒糖色用小火。')
  const byBvid = lookupTranscript({ store, paths, bvid: DEMO.source.bvid, startSec: 0, endSec: 1 })
  assert.equal(byBvid.ok, true)
  assert.equal(byBvid.segments[0].text, '第一句。')
})
