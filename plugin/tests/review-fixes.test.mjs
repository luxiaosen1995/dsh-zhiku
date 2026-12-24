/**
 * Regression tests for the independent L3 review fixes (2026-12-16).
 * Offline only: temp data roots, fake account transport, no network.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { API_PATH, createApiHandler } from '../src/http.js'
import { createAccount } from '../src/account.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { sanitizeHtml, writeSnapshotFiles } from '../src/snapshots.js'
import { createSnapshotCollector } from '../src/snapshot-collect.js'
import { appendJournalEntry, upsertBatch } from '../src/journal.js'

const ORIGIN = 'http://127.0.0.1:17201'
const BVID = 'BV1cZWu6ZENJ'
const NOW = () => new Date('2026-12-16T08:00:00.000Z')
const CONFIRM = { first: true, second: true }

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-review-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    getHeader(name) { return this.headers[String(name).toLowerCase()] },
    end(value) {
      if (value !== undefined && value !== null) chunks.push(Buffer.from(String(value)))
      this.bodyText = Buffer.concat(chunks).toString('utf8')
      this.writableEnded = true
    },
  }
}

async function invoke(handler, action, payload = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'
  request.url = API_PATH
  request.headers = { 'content-type': 'application/json', origin: ORIGIN }
  request.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8'))
  request.push(null)
  const response = makeResponse()
  try { await handler(request, response) } finally { request.destroy() }
  return { status: response.statusCode, body: response.bodyText ? JSON.parse(response.bodyText) : null }
}

function makeHost(t, options = {}) {
  const workspacePath = options.workspacePath ?? tempDir(t)
  const config = { mode: 'demo', workspacePath, accountWrites: false, ...(options.config ?? {}) }
  const paths = resolvePaths(config)
  const store = options.store ?? createStore({ workspacePath, now: NOW })
  const orchestrator = options.orchestrator ?? createOrchestrator({ store, config, now: NOW })
  const account = options.account ?? {
    status: () => ({ mode: 'demo', gates: {}, actions: {} }),
    getGates: () => ({}),
    syncFavorites: async () => ({ ok: true, errors: [] }),
  }
  const handler = createApiHandler({
    store, orchestrator, account, paths, config,
    state: { scopeUnverified: false, http: 'registered' },
    webServer: { getOrigin: () => ORIGIN },
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
    now: NOW,
  })
  return { workspacePath, config, paths, store, orchestrator, account, handler }
}

function writeCapture(paths, bvid, capturedAt, html = '<html><body><p>正文</p></body></html>') {
  const written = writeSnapshotFiles(paths, {
    bvid, p: 1, capturedAt,
    meta: { schemaVersion: 2, bvid, p: 1, capturedAt, title: '视频 ' + bvid },
    html,
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  return written
}

function fakeTransportState(initialFolders) {
  const folders = new Map(Object.entries(initialFolders).map(([id, row]) => [
    Number(id), { sourceId: Number(id), title: row.title, entries: row.entries.slice() },
  ]))
  const writes = []
  const transport = {
    authStatus: async () => ({ ok: true, authenticated: true, mid: 1 }),
    favRead: async () => ({
      ok: true, mid: 1, requestSent: false, truncated: false,
      collections: [...folders.values()].map((row) => ({ sourceId: row.sourceId, title: row.title, entries: row.entries.map((e) => ({ ...e })) })),
    }),
    favoriteDuplicates: async () => ({ ok: true, duplicates: [], scanned: {} }),
    loginQr: async () => ({ ok: false }), loginQrPoll: async () => ({ ok: false }), logout: async () => ({ ok: true }),
    write: async (call) => {
      writes.push({ action: call.action, object: call.object })
      const folder = folders.get(Number(call.object?.folderId))
      const bvid = String(call.object?.bvid ?? '')
      if (call.action === 'fav-add') {
        if (folder && !folder.entries.some((e) => e.bvid === bvid)) folder.entries.push({ bvid, aid: 1, title: 'v' })
        return { ok: true, status: 200, apiCode: 0 }
      }
      if (call.action === 'fav-remove') {
        if (folder) folder.entries = folder.entries.filter((e) => e.bvid !== bvid)
        return { ok: true, status: 200, apiCode: 0 }
      }
      return { ok: false, code: 'UNSUPPORTED_TRANSPORT_ACTION' }
    },
  }
  return { transport, folders, writes }
}

async function makeAccount(t, initialFolders) {
  const workspacePath = tempDir(t)
  const config = { mode: 'demo', workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: NOW })
  const fake = fakeTransportState(initialFolders)
  const account = createAccount({
    paths, config, store, bilibiliTransport: fake.transport,
    now: NOW, sleep: async () => {}, random: () => 0,
  })
  const begun = await account.beginWriteGrant({ mid: 1 })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const confirmed = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid: 1 })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(account.getGates().accountWrites, true)
  return { paths, store, account, fake }
}

// ---------------------------------------------------------------------------
// sanitizeHtml bypasses reported by the reviewer
// ---------------------------------------------------------------------------

test('sanitizeHtml removes slash-separated handlers, backtick values and svg/body handlers', () => {
  for (const payload of [
    '<img/onerror=alert(1)>',
    '<img src="x" onerror=`alert(1)`>',
    '<svg/onload=alert(1)>',
    '<body onload=alert(1)>',
    '<p onclick=alert(1)>正文</p>',
    '<img on\u0000error=alert(1)>',
  ]) {
    const html = sanitizeHtml(payload)
    assert.equal(/on(?:error|load|click)\s*=/i.test(html), false, `handler survived: ${payload} -> ${html}`)
  }
  assert.ok(sanitizeHtml('<p>安全段落</p>').includes('安全段落'))
})

// ---------------------------------------------------------------------------
// get_snapshot section=html (sandboxed raw view)
// ---------------------------------------------------------------------------

test('get_snapshot section html returns sanitized page.html and refuses missing captures', async (t) => {
  const h = makeHost(t)
  const capturedAt = '2026-12-15T12:00:00.000Z'
  writeCapture(h.paths, BVID, capturedAt,
    '<html><body><p onclick=alert(1)>正文</p><script>evil()</script></body></html>')
  const ok = await invoke(h.handler, 'get_snapshot', { bvid: BVID, p: 1, capturedAt, section: 'html' })
  assert.equal(ok.status, 200, JSON.stringify(ok))
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.data.section, 'html')
  assert.equal(ok.body.data.sanitized, true)
  assert.equal(/<script|onclick\s*=/i.test(ok.body.data.html), false, JSON.stringify(ok.body.data.html))
  assert.ok(ok.body.data.html.includes('正文'))
  const missing = await invoke(h.handler, 'get_snapshot', { bvid: 'BV1zz411c7mA', p: 1, section: 'html' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'SNAPSHOT_NOT_FOUND')
})

// ---------------------------------------------------------------------------
// prune fail-closed and response hygiene
// ---------------------------------------------------------------------------

test('prune_snapshots refuses to delete when notes cannot be read', async (t) => {
  const h = makeHost(t)
  const capturedAt = '2026-12-01T12:00:00.000Z'
  writeCapture(h.paths, BVID, capturedAt)
  h.store.listNotes = () => { throw new Error('kb.json broken') }
  const preview = await invoke(h.handler, 'prune_snapshots', {})
  assert.equal(preview.body.ok, false)
  assert.equal(preview.body.error.code, 'PRUNE_NOTES_UNAVAILABLE')
  const confirmed = await invoke(h.handler, 'prune_snapshots', { confirm: true })
  assert.equal(confirmed.body.ok, false)
  assert.equal(confirmed.body.error.code, 'PRUNE_NOTES_UNAVAILABLE')
  assert.ok(fs.existsSync(h.paths.snapshotsDir) && fs.readdirSync(h.paths.snapshotsDir).length > 0)

  // A single unreadable note also fails closed.
  h.store.listNotes = () => [{ id: 'note_broken' }]
  h.store.getNote = () => { throw new Error('note broken') }
  const single = await invoke(h.handler, 'prune_snapshots', { confirm: true })
  assert.equal(single.body.error.code, 'PRUNE_NOTES_UNAVAILABLE')
})

// ---------------------------------------------------------------------------
// noteFile attribution + reapply template guard
// ---------------------------------------------------------------------------

test('get_note and bootstrap expose the real relative noteFile path', async (t) => {
  const h = makeHost(t)
  const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'demo-lajizi.json')
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  const note = { ...fixture, id: 'note_review', template: 'generic' }
  delete note.templateId
  delete note.templateData
  const saved = h.store.saveNote(note)
  assert.ok(saved)
  const got = await invoke(h.handler, 'get_note', { id: 'note_review' })
  assert.equal(got.body.ok, true)
  assert.equal(got.body.data.noteFile, 'notes/note_review.md')
  const boot = await invoke(h.handler, 'bootstrap')
  const row = boot.body.data.notes.find((entry) => entry.id === 'note_review')
  assert.ok(row && row.noteFile === 'notes/note_review.md')

  const reapplied = await invoke(h.handler, 'reapply_template', { noteId: 'note_review' })
  assert.equal(reapplied.body.ok, false)
  assert.equal(reapplied.body.error.code, 'TEMPLATE_ID_REQUIRED')
})

// ---------------------------------------------------------------------------
// account journal rollback: multi-step batches, full journal, unknown confirm
// ---------------------------------------------------------------------------

test('rolling back a multi-step batch on one video succeeds against the batch final state', async (t) => {
  const h = await makeAccount(t, {
    111: { title: '默认', entries: [{ bvid: BVID, aid: 1001, title: 'v' }] },
    222: { title: '餐饮', entries: [] },
  })
  const first = await h.account.writeAction({
    action: 'fav-add', object: { bvid: BVID, aid: 1001, folderId: 222 }, confirm: CONFIRM,
  }, { batchId: 'batch_multi' })
  assert.equal(first.ok, true, JSON.stringify(first))
  const second = await h.account.writeAction({
    action: 'fav-remove', object: { bvid: BVID, aid: 1001, folderId: 111 }, confirm: CONFIRM,
  }, { batchId: 'batch_multi' })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(h.fake.folders.get(111).entries.some((e) => e.bvid === BVID), false)
  assert.equal(h.fake.folders.get(222).entries.some((e) => e.bvid === BVID), true)

  const rolled = await h.account.rollbackAccountBatch({ batchId: 'batch_multi' })
  assert.equal(rolled.ok, true, JSON.stringify(rolled))
  assert.equal(rolled.rolledBack.length, 2)
  assert.equal(h.fake.folders.get(111).entries.some((e) => e.bvid === BVID), true)
  assert.equal(h.fake.folders.get(222).entries.some((e) => e.bvid === BVID), false)
})

test('rollback refuses unknown-result writes until a read-only reconcile confirms them', async (t) => {
  const h = await makeAccount(t, { 111: { title: '默认', entries: [] } })
  const batchId = 'batch_unknown_review'
  appendJournalEntry(h.paths, {
    seq: 9001, batchId, phase: 'intent', at: NOW().toISOString(), action: 'fav-add',
    object: { bvid: BVID, aid: 1, folderId: 111 }, before: { memberships: [] },
    afterExpected: { memberships: [111] }, requestSent: 'unknown', reversible: true,
    idempotencyKey: 'unknown-review', reversalOf: null, outcome: 'UNKNOWN',
  })
  upsertBatch(h.paths, {
    batchId, kind: 'single', createdAt: NOW().toISOString(), status: 'pending', reversible: true,
    items: [{ action: 'fav-add', object: { bvid: BVID, folderId: 111 } }],
  })
  const refused = await h.account.rollbackAccountBatch({
    batchId,
    confirm: CONFIRM,
    confirmUnknown: true,
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'ROLLBACK_NEEDS_RECONCILE')
  assert.equal(refused.requestSent, false)
  assert.ok(Array.isArray(refused.unknown) && refused.unknown.length === 1)
  assert.equal(h.fake.writes.length, 0, 'no write is sent before read-only reconciliation')
})

test('collector resolves the live timeout as a number on every request', async (t) => {
  const config = { workspacePath: tempDir(t), snapshot: { enabled: true, videoBackup: false, timeoutMs: 80 } }
  const paths = resolvePaths(config)
  const keepAlive = setInterval(() => {}, 20)
  try {
    const collector = createSnapshotCollector({
      paths, config, ctx: {}, now: NOW,
      fetchImpl: () => new Promise(() => {}),
      cookieProvider: async () => 'buvid3=x; sessdata=y; bili_jct=z',
    })
    const started = Date.now()
    const result = await collector.collectForNote({
      note: {
        source: { bvid: BVID, aid: 1, cid: 2, title: 'x', url: `https://www.bilibili.com/video/${BVID}` },
      },
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 2000, `a hung fetch must time out quickly, took ${elapsed}ms`)
    assert.ok(result.warnings.some((warning) => String(warning).includes('TIMEOUT')),
      `timeout must be reported, got ${JSON.stringify(result.warnings)}`)
  } finally {
    clearInterval(keepAlive)
  }
})
