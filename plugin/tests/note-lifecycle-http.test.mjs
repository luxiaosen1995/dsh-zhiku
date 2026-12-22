/**
 * Real HTTP-handler lifecycle tests. Drives createApiHandler with an actual
 * temporary store, orchestrator, account and noteLifecycle; no sockets/network.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { createApiHandler, HTTP_ACTIONS } from '../src/http.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createAccount } from '../src/account.js'
import { resolvePaths } from '../src/paths.js'
import { createNoteLifecycle } from '../src/note-lifecycle.js'
import { noteContentHash } from '../src/contracts.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))
const NOTE_ID = 'note_lifecycle_http'
const ORIGIN = 'http://127.0.0.1:17100'
const FIXED_NOW = '2026-12-19T04:00:00.000Z'
const LIFE_START = '2027-01-02T03:04:05.000Z'
const NEW_ACTIONS = [
  'update_note_details',
  'trash_note',
  'list_note_trash',
  'restore_note_from_trash',
  'purge_note_from_trash',
]

function fixedNow() {
  return new Date(FIXED_NOW)
}

function createClock(start = LIFE_START) {
  let ms = Date.parse(start)
  const clock = {
    now() {
      return new Date(ms)
    },
    advance(step = 1000) {
      ms += step
      return new Date(ms)
    },
    iso() {
      return new Date(ms).toISOString()
    },
  }
  return clock
}

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-note-lifecycle-http-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function noteInput(overrides = {}) {
  return {
    ...structuredClone(DEMO),
    id: NOTE_ID,
    demo: false,
    title: 'HTTP生成原标题 HTTPOLD7381',
    titleSource: 'model',
    updatedAt: '2026-12-19T04:00:00.000Z',
    ...overrides,
  }
}

function makeMockResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    getHeader(name) {
      return this.headers[String(name).toLowerCase()]
    },
    end(value) {
      if (value !== undefined && value !== null) {
        chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)))
      }
      this.bodyText = Buffer.concat(chunks).toString('utf8')
      this.writableEnded = true
    },
  }
}

async function invoke(handler, action, payload = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'
  request.url = '/zhiku/api'
  request.headers = {
    'content-type': 'application/json',
    origin: ORIGIN,
  }
  request.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8'))
  request.push(null)
  const response = makeMockResponse()
  try {
    await handler(request, response)
  } finally {
    request.destroy()
  }
  let body = null
  try {
    body = response.bodyText ? JSON.parse(response.bodyText) : null
  } catch {
    body = null
  }
  return { status: response.statusCode, headers: response.headers, body, raw: response.bodyText }
}

function expectError(response, status, code) {
  assert.equal(response.status, status, 'HTTP status for ' + code + ': ' + response.raw)
  assert.equal(response.body.ok, false)
  assert.equal(response.body.error.code, code)
}

function makeHarness(t, { withLifecycle = true } = {}) {
  const workspacePath = tempDir(t)
  const config = {
    workspacePath,
    mode: 'demo',
    demoFallback: true,
    accountWrites: false,
    editorial: { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } },
  }
  const paths = resolvePaths(config)
  const store = createStore({
    workspacePath,
    dataDirName: config.dataDirName,
    now: fixedNow,
  })
  store.ensure()
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const account = createAccount({
    paths,
    config,
    now: fixedNow,
    sleep: async () => {},
    random: () => 0,
  })
  const clock = createClock()
  const lifecycle = withLifecycle ? createNoteLifecycle({ store, now: clock.now }) : null
  const state = {
    scopeUnverified: false,
    http: 'registered',
    workspace: {
      path: paths.dataRoot,
      projectRoot: paths.projectRoot,
      title: 'B站笔记',
      registered: true,
    },
  }
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    state,
    noteLifecycle: lifecycle,
    webServer: { getOrigin: () => ORIGIN },
    now: fixedNow,
  })
  const seeded = store.saveNote(noteInput())
  assert.equal(seeded.ok, true)
  return { workspacePath, config, paths, store, orchestrator, account, clock, lifecycle, handler }
}

test('HTTP_ACTIONS includes the five lifecycle actions; missing injection returns 503 for them and legacy get_note has no revision/editable', async (t) => {
  for (const action of NEW_ACTIONS) assert.ok(HTTP_ACTIONS.includes(action), 'missing HTTP action ' + action)

  const h = makeHarness(t, { withLifecycle: false })
  const payloads = [
    { noteId: NOTE_ID, baseRevision: 'x', title: '标题' },
    { noteId: NOTE_ID, baseRevision: 'x', confirm: true },
    {},
    { trashId: 'trash_missing_abcdef' },
    { trashId: 'trash_missing_abcdef', confirm: true },
  ]
  for (let index = 0; index < NEW_ACTIONS.length; index += 1) {
    const response = await invoke(h.handler, NEW_ACTIONS[index], payloads[index])
    expectError(response, 503, 'NOTE_LIFECYCLE_UNAVAILABLE')
  }

  const got = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(got.status, 200)
  assert.equal(got.body.ok, true)
  assert.equal(got.body.data.note.title, 'HTTP生成原标题 HTTPOLD7381')
  assert.equal(Object.prototype.hasOwnProperty.call(got.body.data, 'revision'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(got.body.data, 'editable'), false)
})

test('HTTP get_note/update_note_details: revision/editable, 400/409/404 mapping, KB/search counts and safe Markdown/HTML exports', async (t) => {
  const h = makeHarness(t)
  const baseline = h.store.getNote(NOTE_ID)
  const baselineRevision = noteContentHash(baseline)

  const initial = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(initial.status, 200)
  assert.equal(initial.body.ok, true)
  assert.equal(initial.body.data.revision, baselineRevision)
  assert.equal(initial.body.data.note.title, baseline.title)
  assert.equal(initial.body.data.noteFile, 'notes/' + NOTE_ID + '.md')
  assert.deepEqual(initial.body.data.editable, { title: baseline.title, personalNote: '' })

  const stale = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: 'sha256:' + '0'.repeat(64),
    title: '陈旧标题',
    personalNote: '陈旧补充',
  })
  expectError(stale, 409, 'NOTE_CHANGED')

  const badTitle = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: baselineRevision,
    title: '   ',
    personalNote: '',
  })
  expectError(badTitle, 400, 'TITLE_REQUIRED')

  const badPersonal = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: baselineRevision,
    title: '合法标题',
    personalNote: 'x'.repeat(10001),
  })
  expectError(badPersonal, 400, 'PERSONAL_NOTE_INVALID')

  const badControl = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: baselineRevision,
    title: '合法标题',
    personalNote: '坏\u0000补充',
  })
  expectError(badControl, 400, 'PERSONAL_NOTE_INVALID')

  const missing = await invoke(h.handler, 'update_note_details', {
    noteId: 'note_missing_http',
    baseRevision: baselineRevision,
    title: '合法标题',
    personalNote: '',
  })
  expectError(missing, 404, 'NOTE_NOT_FOUND')

  const unchanged = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(unchanged.body.data.revision, baselineRevision)
  assert.equal(unchanged.body.data.note.title, baseline.title)

  const title = '人工HTTP标题 HTTPMANUAL3344 **加粗** [链接](https://example.test) <script>alert(1)</script>'
  const personal = [
    '第一行个人补充 PERSONALHTTP5521',
    '<script>globalThis.__dshXss=1</script>',
    '<img src=x onerror="alert(2)">',
    '<b>粗体</b>',
  ].join('\n')
  h.clock.advance()
  const stamp = h.clock.iso()
  const updated = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: baselineRevision,
    title,
    personalNote: personal,
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.ok, true)
  assert.equal(updated.body.data.ok, true)
  assert.equal(updated.body.data.noteId, NOTE_ID)
  assert.equal(updated.body.data.note.title, title)
  assert.equal(updated.body.data.note.personalNote, personal)
  assert.equal(updated.body.data.note.titleSource, 'manual')
  assert.equal(updated.body.data.note.updatedAt, stamp)
  assert.equal(updated.body.data.revision, noteContentHash(updated.body.data.note))
  assert.notEqual(updated.body.data.revision, baselineRevision)
  assert.equal(typeof updated.body.data.archivedVersion, 'string')
  assert.equal(updated.body.data.warnings, undefined)

  const current = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(current.status, 200)
  assert.equal(current.body.data.revision, updated.body.data.revision)
  assert.deepEqual(current.body.data.editable, { title, personalNote: personal })
  assert.equal(current.body.data.note.updatedAt, stamp)

  const listed = await invoke(h.handler, 'list_notes', {})
  assert.equal(listed.status, 200)
  assert.equal(listed.body.ok, true)
  assert.equal(listed.body.data.notes.length, 1)
  assert.equal(listed.body.data.notes[0].title, title)
  assert.equal(listed.body.data.notes[0].manualTitle, true)
  assert.equal(listed.body.data.notes[0].hasPersonalNote, true)

  const oldHits = await invoke(h.handler, 'kb_search', { query: 'HTTPOLD7381' })
  assert.equal(oldHits.status, 200)
  assert.deepEqual(oldHits.body.data.hits, [])
  for (const query of ['HTTPMANUAL3344', 'PERSONALHTTP5521']) {
    const hits = await invoke(h.handler, 'kb_search', { query })
    assert.equal(hits.status, 200)
    assert.equal(hits.body.data.hits.length, 1)
    assert.equal(hits.body.data.hits[0].id, NOTE_ID)
  }

  const markdown = await invoke(h.handler, 'export_note', { noteId: NOTE_ID, format: 'markdown' })
  assert.equal(markdown.status, 200)
  assert.equal(markdown.body.ok, true)
  assert.equal(markdown.body.data.format, 'markdown')
  assert.ok(markdown.body.data.mime.includes('text/markdown'))
  assert.ok(markdown.body.data.filename.endsWith('.md'))
  const md = markdown.body.data.content
  assert.ok(md.includes('## 个人补充（本人填写，非生成内容）'))
  assert.ok(md.includes('> 第一行个人补充 PERSONALHTTP5521'))
  assert.ok(md.includes('HTTPMANUAL3344'))
  assert.equal(md.includes('<script>'), false)
  assert.equal(/(^|[^\\])<img/.test(md), false)
  assert.equal(/(^|[^\\])<b(?:\s|>)/.test(md), false)
  assert.equal(md.includes('](javascript:'), false)
  assert.ok(md.includes('\\*\\*加粗\\*\\*'))

  const html = await invoke(h.handler, 'export_note', { noteId: NOTE_ID, format: 'html' })
  assert.equal(html.status, 200)
  assert.equal(html.body.ok, true)
  assert.equal(html.body.data.format, 'html')
  assert.ok(html.body.data.mime.includes('text/html'))
  const page = html.body.data.content
  assert.ok(page.includes('PERSONALHTTP5521'))
  assert.ok(page.includes('&lt;script&gt;globalThis.__dshXss=1&lt;/script&gt;'))
  assert.ok(page.includes('&lt;img src=x onerror='))
  assert.ok(page.includes('&lt;b&gt;粗体&lt;/b&gt;'))
  assert.equal(page.includes('<script'), false)
  assert.equal(page.includes('<img'), false)
  assert.equal(/<b(?:\s|>)/i.test(page), false)
  assert.equal(page.includes('<strong>加粗</strong>'), false)
})

test('HTTP lifecycle flow: confirm/stale errors, trash hides, list/restore/purge envelopes, 409/400/404 statuses and idempotence', async (t) => {
  const h = makeHarness(t)
  const baseline = h.store.getNote(NOTE_ID)
  const baselineRevision = noteContentHash(baseline)
  const first = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(first.status, 200)
  const baselineEditable = first.body.data.editable

  const title = 'HTTP回收前标题 HTTPTRASH7001'
  const personal = 'HTTP回收前补充 HTTPTRASHNOTE7002\n第二行'
  h.clock.advance()
  const updated = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: baselineRevision,
    title,
    personalNote: personal,
  })
  assert.equal(updated.status, 200)
  const revision = updated.body.data.revision
  assert.notEqual(revision, baselineRevision)
  assert.notEqual(baselineEditable.title, title)
  h.store.saveTranscript(NOTE_ID, {
    rows: [{ start: 0, end: 1, text: 'HTTP 回收站保留逐字稿。' }],
    bvid: DEMO.source.bvid,
    provenance: 'human',
  })

  const missingConfirm = await invoke(h.handler, 'trash_note', { noteId: NOTE_ID, baseRevision: revision })
  expectError(missingConfirm, 400, 'CONFIRM_REQUIRED')
  const falseConfirm = await invoke(h.handler, 'trash_note', { noteId: NOTE_ID, baseRevision: revision, confirm: false })
  expectError(falseConfirm, 400, 'CONFIRM_REQUIRED')
  const staleTrash = await invoke(h.handler, 'trash_note', { noteId: NOTE_ID, baseRevision: baselineRevision, confirm: true })
  expectError(staleTrash, 409, 'NOTE_CHANGED')
  const stillActive = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(stillActive.body.ok, true)
  assert.equal(stillActive.body.data.revision, revision)

  h.clock.advance()
  const deletedAt = h.clock.iso()
  const trashed = await invoke(h.handler, 'trash_note', { noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed.status, 200)
  assert.equal(trashed.body.ok, true)
  assert.equal(trashed.body.data.ok, true)
  assert.equal(trashed.body.data.noteId, NOTE_ID)
  assert.equal(trashed.body.data.deletedAt, deletedAt)
  assert.equal(typeof trashed.body.data.trashId, 'string')
  assert.ok(trashed.body.data.trashId.startsWith('trash_'))
  const trashId = trashed.body.data.trashId

  const hidden = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(hidden.body.ok, false)
  assert.ok(['NOT_FOUND', 'NOTE_NOT_FOUND'].includes(hidden.body.error.code))
  const listedAfterTrash = await invoke(h.handler, 'list_notes', {})
  assert.equal(listedAfterTrash.status, 200)
  assert.deepEqual(listedAfterTrash.body.data.notes, [])
  const searchAfterTrash = await invoke(h.handler, 'kb_search', { query: 'HTTPTRASH7001' })
  assert.equal(searchAfterTrash.status, 200)
  assert.deepEqual(searchAfterTrash.body.data.hits, [])
  const exportAfterTrash = await invoke(h.handler, 'export_note', { noteId: NOTE_ID, format: 'markdown' })
  expectError(exportAfterTrash, 404, 'NOTE_NOT_FOUND')
  const updateAfterTrash = await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: revision,
    title: '不应更新回收站里的笔记',
    personalNote: '不应写入',
  })
  expectError(updateAfterTrash, 409, 'NOTE_IN_TRASH')

  const repeatedTrash = await invoke(h.handler, 'trash_note', { noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(repeatedTrash.status, 200)
  assert.equal(repeatedTrash.body.ok, true)
  assert.equal(repeatedTrash.body.data.alreadyTrashed, true)
  assert.equal(repeatedTrash.body.data.trashId, trashId)

  const trashList = await invoke(h.handler, 'list_note_trash', {})
  assert.equal(trashList.status, 200)
  assert.equal(trashList.body.ok, true)
  assert.equal(trashList.body.data.ok, true)
  assert.equal(trashList.body.data.total, 1)
  assert.equal(trashList.body.data.items.length, 1)
  assert.equal(trashList.body.data.items[0].trashId, trashId)
  assert.equal(trashList.body.data.items[0].noteId, NOTE_ID)
  assert.equal(trashList.body.data.items[0].title, title)
  assert.equal(trashList.body.data.items[0].versionCount, 1)
  assert.equal(trashList.body.data.items[0].hasTranscript, true)

  const missingRestore = await invoke(h.handler, 'restore_note_from_trash', { trashId: 'trash_missing_abcdef' })
  expectError(missingRestore, 404, 'TRASH_NOT_FOUND')

  h.clock.advance()
  const restored = await invoke(h.handler, 'restore_note_from_trash', { trashId })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.ok, true)
  assert.equal(restored.body.data.ok, true)
  assert.equal(restored.body.data.trashId, trashId)
  assert.equal(restored.body.data.noteId, NOTE_ID)
  assert.equal(restored.body.data.revision, revision)
  assert.equal(restored.body.data.note.title, title)
  assert.equal(restored.body.data.note.personalNote, personal)
  assert.equal(restored.body.data.warnings, undefined)

  const activeAgain = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(activeAgain.status, 200)
  assert.equal(activeAgain.body.ok, true)
  assert.equal(activeAgain.body.data.revision, revision)
  assert.deepEqual(activeAgain.body.data.editable, { title, personalNote: personal })
  const listedAgain = await invoke(h.handler, 'list_notes', {})
  assert.equal(listedAgain.body.data.notes.length, 1)
  assert.equal(listedAgain.body.data.notes[0].title, title)
  const searchAgain = await invoke(h.handler, 'kb_search', { query: 'HTTPTRASHNOTE7002' })
  assert.equal(searchAgain.status, 200)
  const exportAgain = await invoke(h.handler, 'export_note', { noteId: NOTE_ID, format: 'markdown' })
  assert.equal(exportAgain.status, 200)
  assert.ok(exportAgain.body.data.content.includes('HTTPTRASHNOTE7002'))
  assert.equal((await invoke(h.handler, 'list_note_trash', {})).body.data.total, 0)

  const repeatedRestore = await invoke(h.handler, 'restore_note_from_trash', { trashId })
  assert.equal(repeatedRestore.status, 200)
  assert.equal(repeatedRestore.body.ok, true)
  assert.equal(repeatedRestore.body.data.alreadyRestored, true)
  assert.equal(repeatedRestore.body.data.revision, revision)
  assert.equal((await invoke(h.handler, 'list_note_trash', {})).body.data.total, 0)
  assert.equal(searchAgain.body.data.hits.some((row) => row.id === NOTE_ID), true)

  h.clock.advance()
  const trashed2 = await invoke(h.handler, 'trash_note', { noteId: NOTE_ID, baseRevision: revision, confirm: true })
  assert.equal(trashed2.status, 200)
  const trashId2 = trashed2.body.data.trashId
  assert.notEqual(trashId2, trashId)
  const purgeNoConfirm = await invoke(h.handler, 'purge_note_from_trash', { trashId: trashId2 })
  expectError(purgeNoConfirm, 400, 'CONFIRM_REQUIRED')
  assert.equal((await invoke(h.handler, 'list_note_trash', {})).body.data.total, 1)

  h.clock.advance()
  const purged = await invoke(h.handler, 'purge_note_from_trash', { trashId: trashId2, confirm: true })
  assert.equal(purged.status, 200)
  assert.equal(purged.body.ok, true)
  assert.equal(purged.body.data.ok, true)
  assert.equal(purged.body.data.trashId, trashId2)
  assert.equal(purged.body.data.noteId, NOTE_ID)
  assert.equal(purged.body.data.warnings, undefined)
  const listedAfterPurge = await invoke(h.handler, 'list_notes', {})
  assert.deepEqual(listedAfterPurge.body.data.notes, [])
  assert.equal((await invoke(h.handler, 'list_note_trash', {})).body.data.total, 0)
  const getAfterPurge = await invoke(h.handler, 'get_note', { id: NOTE_ID })
  assert.equal(getAfterPurge.body.ok, false)
  const searchAfterPurge = await invoke(h.handler, 'kb_search', { query: 'HTTPTRASH7001' })
  assert.deepEqual(searchAfterPurge.body.data.hits, [])
  expectError(await invoke(h.handler, 'export_note', { noteId: NOTE_ID, format: 'markdown' }), 404, 'NOTE_NOT_FOUND')
  expectError(await invoke(h.handler, 'restore_note_from_trash', { trashId: trashId2 }), 404, 'TRASH_NOT_FOUND')
  expectError(await invoke(h.handler, 'update_note_details', {
    noteId: NOTE_ID,
    baseRevision: revision,
    title: '清除后不可更新',
    personalNote: '',
  }), 404, 'NOTE_NOT_FOUND')

  const purgeAgain = await invoke(h.handler, 'purge_note_from_trash', { trashId: trashId2, confirm: true })
  assert.equal(purgeAgain.status, 200)
  assert.equal(purgeAgain.body.ok, true)
  assert.equal(purgeAgain.body.data.alreadyPurged, true)
  assert.equal(purgeAgain.body.data.trashId, trashId2)
  assert.equal(purgeAgain.body.data.noteId, NOTE_ID)
  assert.equal((await invoke(h.handler, 'list_note_trash', {})).body.data.total, 0)
})
