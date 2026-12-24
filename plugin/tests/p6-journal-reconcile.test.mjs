/**
 * P6 integration tests: account write journal v2 (WAL intent/done + batches),
 * batch rollback with precondition checks, favourite sync reconcile (create /
 * rename / archive only on complete snapshots) and the related HTTP actions.
 * Offline only: a fake account transport, no network, no real account writes.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { API_PATH, HTTP_ACTIONS, createApiHandler } from '../src/http.js'
import { createAccount } from '../src/account.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { normalizeCollection } from '../src/collections.js'
import {
  appendJournalEntry,
  foldJournalStatus,
  readBatches,
  readJournal,
  upsertBatch,
} from '../src/journal.js'

const ORIGIN = 'http://127.0.0.1:17100'
const BVID = 'BV1cZWu6ZENJ'
const BVID2 = 'BV1xx411c7mD'
const fixedNow = () => new Date('2026-12-16T05:00:00.000Z')
const LEGACY_EDITORIAL = { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } }
const CONFIRM = { first: true, second: true }

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-p6-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createMockResponse() {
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

async function invoke(handler, { method = 'POST', headers = {}, body = '' } = {}) {
  const request = new Readable({ read() {} })
  request.method = method
  request.url = API_PATH
  request.headers = { ...headers }
  request.push(Buffer.from(body, 'utf8'))
  request.push(null)
  const response = createMockResponse()
  try {
    await handler(request, response)
  } finally {
    request.destroy()
  }
  let parsed = null
  try {
    parsed = response.bodyText ? JSON.parse(response.bodyText) : null
  } catch {
    parsed = null
  }
  return { status: response.statusCode, headers: response.headers, body: parsed }
}

function invokeAction(handler, action, payload = {}) {
  return invoke(handler, {
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ action, payload }),
  })
}

/** Stateful fake account transport: folders keyed by folder id hold bvids. */
function createFakeAccountTransport(initialFolders) {
  const state = {
    folders: new Map(
      Object.entries(initialFolders).map(([id, value]) => [
        Number(id),
        { sourceId: Number(id), title: String(value.title ?? '收藏夹 ' + id), entries: value.entries.slice() },
      ]),
    ),
    writes: [],
    truncated: false,
    readError: null,
  }

  function readResult() {
    if (state.readError) return state.readError
    return {
      ok: true,
      mid: 10001,
      requestSent: false,
      truncated: state.truncated === true,
      collections: [...state.folders.values()].map((folder) => ({
        sourceId: folder.sourceId,
        title: folder.title,
        entries: folder.entries.map((entry) => ({ ...entry })),
      })),
    }
  }

  const transport = {
    authStatus: async () => ({ ok: true, authenticated: true, mid: 10001 }),
    favRead: async () => readResult(),
    favoriteDuplicates: async () => ({ ok: true, duplicates: [], scanned: { folders: 0, entries: 0, duplicates: 0 } }),
    loginQr: async () => ({ ok: false, code: 'UNSUPPORTED' }),
    loginQrPoll: async () => ({ ok: false, code: 'UNSUPPORTED' }),
    logout: async () => ({ ok: true }),
    write: async (call) => {
      state.writes.push({ action: call.action, object: call.object })
      const folderId = Number(call.object?.folderId)
      const bvid = String(call.object?.bvid ?? '')
      const folder = state.folders.get(folderId)
      if (call.action === 'fav-add') {
        if (!folder) return { ok: false, status: 200, apiCode: 11010, code: 'FOLDER_NOT_FOUND' }
        if (!folder.entries.some((entry) => entry.bvid === bvid)) {
          folder.entries.push({ bvid, aid: Number(call.object?.aid) || 1, title: '视频 ' + bvid })
        }
        return { ok: true, status: 200, apiCode: 0 }
      }
      if (call.action === 'fav-remove') {
        if (folder) folder.entries = folder.entries.filter((entry) => entry.bvid !== bvid)
        return { ok: true, status: 200, apiCode: 0 }
      }
      return { ok: false, status: 200, apiCode: 400, code: 'UNSUPPORTED_TRANSPORT_ACTION' }
    },
  }
  return { transport, state }
}

function makeAccountHarness(t, { folders = {}, config = {}, store = null } = {}) {
  const workspacePath = tempDir(t)
  const merged = {
    mode: 'demo',
    accountWrites: false,
    workspacePath,
    editorial: LEGACY_EDITORIAL,
    ...config,
  }
  const paths = resolvePaths(merged)
  const theStore = store ?? createStore({ workspacePath, now: fixedNow })
  const fake = createFakeAccountTransport(folders)
  const account = createAccount({
    paths,
    config: merged,
    store: theStore,
    bilibiliTransport: fake.transport,
    now: fixedNow,
    sleep: async () => {},
    random: () => 0,
  })
  return { workspacePath, paths, store: theStore, account, fake }
}

/** Complete the persisted two-step backend write grant for the fake account. */
async function activateGrant(account, mid = 10001) {
  const begun = await account.beginWriteGrant({ mid })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const confirmed = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(account.getGates().accountWrites, true)
  return confirmed
}

async function makeHttpHost(t, options = {}) {
  const workspacePath = tempDir(t)
  const config = { mode: 'demo', workspacePath, accountWrites: false, editorial: LEGACY_EDITORIAL, ...(options.config ?? {}) }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const fake = createFakeAccountTransport(options.folders ?? {})
  if (options.prepare) options.prepare({ store, paths, fake })
  const account = createAccount({
    paths,
    config,
    store,
    bilibiliTransport: fake.transport,
    now: fixedNow,
    sleep: async () => {},
    random: () => 0,
  })
  if (options.gateOn !== false) await activateGrant(account, 10001)
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    state: { scopeUnverified: false, http: 'registered', workspace: { path: paths.dataRoot, title: 'B站笔记', registered: true } },
    webServer: { getOrigin: () => ORIGIN },
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
    now: fixedNow,
  })
  return { workspacePath, paths, store, account, fake, orchestrator, handler }
}

// ---------------------------------------------------------------------------
// Journal v2 + rollback
// ---------------------------------------------------------------------------

test('P6 writeAction writes intent+done to the v2 journal, batches it and rolls back after a fresh read', async (t) => {
  const h = makeAccountHarness(t, {
    folders: {
      111: { title: '默认收藏夹', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] },
      222: { title: '餐饮', entries: [] },
    },
  })
  // Local mirror collection for the target folder, to observe the index update.
  h.store.saveCollection(
    normalizeCollection({
      id: 'fav_222',
      source: 'bilibili',
      sourceId: 222,
      title: '餐饮',
      entries: [{ bvid: BVID, aid: 1001, title: '视频', noteIds: [] }],
      fetchedAt: fixedNow().toISOString(),
      updatedAt: fixedNow().toISOString(),
    }),
  )
  await activateGrant(h.account, 10001)

  const added = await h.account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID, aid: 1001, folderId: 222 },
    confirm: CONFIRM,
  })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.equal(added.accountJournal.reversible, true)
  const batchId = added.accountJournal.batchId
  assert.equal(typeof batchId, 'string')
  assert.ok(batchId.length > 0)
  assert.equal(added.batchId, batchId)

  const journal = readJournal(h.paths, { limit: 50 })
  assert.equal(journal.ok, true)
  const entries = journal.entries.slice().reverse()
  const intent = entries.find((row) => row.phase === 'intent')
  const done = entries.find((row) => row.phase === 'done')
  assert.ok(intent && done)
  assert.equal(intent.batchId, batchId)
  assert.equal(intent.action, 'fav-add')
  assert.equal(intent.object.bvid, BVID)
  assert.equal(intent.object.folderId, 222)
  assert.deepEqual(intent.before.memberships.map(String), ['111'])
  assert.deepEqual(intent.afterExpected.memberships.map(String), ['111', '222'])
  assert.equal(done.requestSent, true)
  assert.equal(done.outcome, 'OK')
  assert.equal(done.reversible, true)

  const batchRead = readBatches(h.paths)
  const batch = batchRead.batches.find((row) => row.batchId === batchId)
  assert.ok(batch)
  assert.equal(batch.kind, 'single')
  assert.equal(batch.status, 'done')
  assert.equal(batch.reversible, true)

  const listed = await h.account.accountJournal({ limit: 20 })
  assert.equal(listed.rollbackableBatches.some((row) => row.batchId === batchId), true)

  // The persisted two-step grant, not a per-batch confirm flag, authorises
  // rollback. No confirm payload is needed here.
  const rolled = await h.account.rollbackAccountBatch({ batchId })
  assert.equal(rolled.ok, true, JSON.stringify(rolled))
  assert.equal(rolled.batchId, batchId)
  assert.equal(rolled.rolledBack.length, 1)
  assert.equal(rolled.rolledBack[0].action, 'fav-remove')
  assert.equal(rolled.rolledBack[0].object.folderId, 222)
  assert.equal(h.fake.state.folders.get(222).entries.some((entry) => entry.bvid === BVID), false)
  assert.equal(h.fake.state.folders.get(111).entries.some((entry) => entry.bvid === BVID), true)

  // Local mirror follows the successful inverse write.
  const localAfter = h.store.getCollection('fav_222')
  assert.equal(localAfter.entries.some((entry) => entry.bvid === BVID), false)

  const afterJournal = readJournal(h.paths, { limit: 100 })
  const reversal = afterJournal.entries.find((row) => row.phase === 'done' && row.reversalOf === done.seq)
  assert.ok(reversal, 'reversal entry records reversalOf')
  assert.equal(reversal.action, 'fav-remove')
  assert.equal(reversal.outcome, 'OK')

  const batchesAfter = readBatches(h.paths)
  const target = batchesAfter.batches.find((row) => row.batchId === batchId)
  assert.equal(typeof target.rolledBackAt, 'string')
  const rollbackBatch = batchesAfter.batches.find((row) => row.batchId === rolled.rollbackBatchId)
  assert.equal(rollbackBatch.kind, 'rollback')
  assert.equal(rollbackBatch.reversible, false)

  const again = await h.account.rollbackAccountBatch({ batchId })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'BATCH_ALREADY_ROLLED_BACK')
})

test('P6 rollback refuses stale state, unsupported actions and unreadable account state', async (t) => {
  const h = makeAccountHarness(t, {
    folders: {
      111: { title: '默认收藏夹', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] },
      222: { title: '餐饮', entries: [] },
    },
  })
  await activateGrant(h.account, 10001)
  const added = await h.account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID, aid: 1001, folderId: 222 },
    confirm: CONFIRM,
  })
  assert.equal(added.ok, true)
  const batchId = added.accountJournal.batchId

  // Somebody removes the video from the default folder after our write: the
  // expected post-write membership [111, 222] no longer holds.
  h.fake.state.folders.get(111).entries = []
  const writesBefore = h.fake.state.writes.length
  const stale = await h.account.rollbackAccountBatch({ batchId })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'ROLLBACK_STALE')
  assert.equal(stale.stale.length, 1)
  assert.ok(stale.stale[0].diffs.missing.includes('111'))
  assert.equal(stale.stale[0].executed, false)
  assert.equal(stale.requestSent, false)
  assert.equal(h.fake.state.writes.length, writesBefore, 'stale rollback must not send any write')
  assert.equal(readBatches(h.paths).batches.find((row) => row.batchId === batchId).rolledBackAt, undefined)

  // Read path unavailable -> refuse rather than blind-revert.
  const h2 = makeAccountHarness(t, {
    folders: { 111: { title: '默认收藏夹', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] } },
  })
  await activateGrant(h2.account, 10001)
  const added2 = await h2.account.writeAction({
    action: 'fav-remove',
    object: { bvid: BVID, aid: 1001, folderId: 111 },
    confirm: CONFIRM,
  })
  assert.equal(added2.ok, true)
  h2.fake.state.readError = { ok: false, code: 'AUTH_REQUIRED', message: 'cookie missing' }
  const unreadable = await h2.account.rollbackAccountBatch({
    batchId: added2.accountJournal.batchId,
  })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.code, 'ROLLBACK_STALE')
  assert.equal(unreadable.stale[0].reason, 'READ_UNAVAILABLE')
  assert.equal(unreadable.requestSent, false)

  // A batch that only holds an unsupported action is never auto-reverted.
  const unsupportedBatch = 'batch_unsupported_1'
  upsertBatch(h.paths, {
    batchId: unsupportedBatch,
    kind: 'single',
    createdAt: fixedNow().toISOString(),
    items: [{ action: 'folder-del', object: { folderId: 222 } }],
    status: 'done',
    reversible: false,
  })
  appendJournalEntry(h.paths, {
    phase: 'done',
    batchId: unsupportedBatch,
    action: 'folder-del',
    object: { folderId: 222 },
    requestSent: true,
    outcome: 'OK',
    reversible: false,
  })
  const unsupported = await h.account.rollbackAccountBatch({ batchId: unsupportedBatch })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.code, 'ROLLBACK_UNSUPPORTED')

  // Revoking the active grant stops rollback before any inverse write.
  const h3 = makeAccountHarness(t, {
    folders: {
      111: { title: '默认收藏夹', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] },
      222: { title: '餐饮', entries: [] },
    },
  })
  await activateGrant(h3.account, 10001)
  const added3 = await h3.account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID, aid: 1001, folderId: 222 },
  })
  assert.equal(added3.ok, true, JSON.stringify(added3))
  const revoked = await h3.account.revokeWriteGrant({ reason: 'test' })
  assert.equal(revoked.revoked, true)
  const writesBeforeRevoke = h3.fake.state.writes.length
  const blocked = await h3.account.rollbackAccountBatch({ batchId: added3.accountJournal.batchId })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'TOTAL_GATE_OFF')
  assert.equal(blocked.requestSent, false)
  assert.equal(h3.fake.state.writes.length, writesBeforeRevoke, 'revoked grant never sends a rollback write')

  // An intent without a done row folds to requestSent "unknown" (crash window).
  const crashed = {
    phase: 'intent',
    batchId: 'batch_crash_1',
    action: 'fav-add',
    object: { bvid: BVID, aid: 1001, folderId: 222 },
    requestSent: false,
    outcome: 'PENDING',
  }
  appendJournalEntry(h.paths, crashed)
  const raw = readJournal(h.paths, { limit: 200 }).entries.filter((row) => row.batchId === 'batch_crash_1')
  const folded = foldJournalStatus(raw)
  assert.equal(folded.length, 1)
  assert.equal(folded[0].requestSent, 'unknown')
  assert.equal(folded[0].outcome, 'UNKNOWN')
})

// ---------------------------------------------------------------------------
// HTTP: write_action / journal / rollback / reconcile / bootstrap
// ---------------------------------------------------------------------------

test('P6 journal and rollback HTTP actions report entries, batches and structured refusals', async (t) => {
  const host = await makeHttpHost(t, {
    folders: {
      111: { title: '默认收藏夹', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] },
      222: { title: '餐饮', entries: [] },
    },
  })
  assert.equal(HTTP_ACTIONS.includes('get_account_journal'), true)
  assert.equal(HTTP_ACTIONS.includes('rollback_account_batch'), true)
  assert.equal(HTTP_ACTIONS.includes('reconcile_collections'), true)

  const before = await invokeAction(host.handler, 'get_account_journal', { limit: 20 })
  assert.equal(before.body.ok, true)
  assert.deepEqual(before.body.data.entries, [])
  assert.deepEqual(before.body.data.rollbackableBatches, [])

  const write = await invokeAction(host.handler, 'write_action', {
    action: 'fav-add',
    object: { bvid: BVID, aid: 1001, folderId: 222 },
    confirm: CONFIRM,
  })
  assert.equal(write.body.ok, true, JSON.stringify(write.body))
  const batchId = write.body.data.accountJournal.batchId

  const journal = await invokeAction(host.handler, 'get_account_journal', { limit: 20 })
  assert.equal(journal.body.ok, true)
  assert.equal(journal.body.data.entries.length >= 2, true)
  assert.equal(journal.body.data.rollbackableBatches.length, 1)
  assert.equal(journal.body.data.rollbackableBatches[0].batchId, batchId)

  const boot = await invokeAction(host.handler, 'bootstrap')
  assert.equal(boot.body.ok, true)
  assert.equal(boot.body.data.journal.totals.entries >= 2, true)
  assert.equal(boot.body.data.journal.rollbackableBatches.length, 1)
  assert.equal(Array.isArray(boot.body.data.sources), true)
  assert.equal(boot.body.data.sources[0].id, 'bilibili')
  assert.equal(boot.body.data.sources[0].root, host.paths.dataRoot)

  const unknownBatch = await invokeAction(host.handler, 'rollback_account_batch', {
    batchId: 'batch_missing_1',
  })
  assert.equal(unknownBatch.body.ok, false)
  assert.equal(unknownBatch.body.error.code, 'BATCH_NOT_FOUND')

  const rolled = await invokeAction(host.handler, 'rollback_account_batch', { batchId })
  assert.equal(rolled.body.ok, true, JSON.stringify(rolled.body))
  assert.equal(rolled.body.data.rolledBack.length, 1)
  assert.equal(host.fake.state.folders.get(222).entries.length, 0)

  const after = await invokeAction(host.handler, 'get_account_journal', { limit: 50 })
  assert.equal(after.body.data.rollbackableBatches.length, 0)
})

// ---------------------------------------------------------------------------
// Sync + reconcile
// ---------------------------------------------------------------------------

test('P6 sync_favorites reconciles collections: create, rename, archive only on complete snapshots', async (t) => {
  let localSaved = null
  let demoNoteId = null
  const host = await makeHttpHost(t, {
    gateOn: false,
    folders: {
      111: { title: '默认收藏夹 · 改名', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] },
      222: { title: '餐饮', entries: [{ bvid: BVID, aid: 1001, title: '视频' }] },
    },
    prepare({ store }) {
      localSaved = store
    },
  })

  // Seed local state: two local collections (111 will be renamed, 333 is gone
  // remotely) and one demo note whose source bvid is BVID.
  const run = await host.orchestrator.run({ request: '关于辣子鸡的教程' })
  assert.equal(run.ok, true)
  demoNoteId = run.noteId
  const note = host.store.getNote(demoNoteId)
  const noteBvid = note.source.bvid
  host.fake.state.folders.get(111).entries = [{ bvid: noteBvid, aid: 1001, title: '视频' }]
  host.fake.state.folders.get(222).entries = [{ bvid: noteBvid, aid: 1001, title: '视频' }]

  host.store.saveCollection(
    normalizeCollection({
      id: 'fav_111',
      source: 'bilibili',
      sourceId: 111,
      title: '旧名字',
      fetchedAt: fixedNow().toISOString(),
      updatedAt: fixedNow().toISOString(),
      entries: [{ bvid: noteBvid, aid: 1001, title: '视频', noteIds: [demoNoteId] }],
    }),
  )
  host.store.saveCollection(
    normalizeCollection({
      id: 'fav_333',
      source: 'bilibili',
      sourceId: 333,
      title: '远端已删除',
      fetchedAt: fixedNow().toISOString(),
      updatedAt: fixedNow().toISOString(),
      entries: [],
    }),
  )

  const sync = await invokeAction(host.handler, 'sync_favorites')
  assert.equal(sync.body.ok, true, JSON.stringify(sync.body))
  const reconcile = sync.body.data.reconcile
  assert.ok(reconcile, 'reconcile summary attached')
  assert.equal(reconcile.incomplete, false)
  assert.ok(reconcile.created.includes('fav_222'))
  assert.ok(reconcile.renamed.some((row) => row.id === 'fav_111' && row.from === '旧名字' && row.to === '默认收藏夹 · 改名'))
  assert.ok(reconcile.archived.includes('fav_333'))

  const renamed = host.store.getCollection('fav_111')
  assert.equal(renamed.title, '默认收藏夹 · 改名')
  const created = host.store.getCollection('fav_222')
  assert.equal(created.title, '餐饮')
  assert.equal(created.local.dirName, 'fav_222', 'new collections keep a stable folder name')
  assert.equal(fs.existsSync(path.join(host.paths.favoritesDir, 'fav_222')), true)
  const archived = host.store.getCollection('fav_333')
  assert.equal(typeof archived.local.archivedAt, 'string', 'missing collection is archived, not deleted')
  assert.equal(fs.existsSync(path.join(host.paths.collectionsDir, 'fav_333.json')), true)

  // Notes are never deleted and keep resolving to their acting memberships.
  assert.equal(host.store.getNote(demoNoteId).id, demoNoteId)
  assert.equal(reconcile.noteMemberships[demoNoteId].includes('fav_111'), true)

  // The existing note file and its folder stay where they were.
  assert.equal(typeof localSaved.getCollection('fav_111').title, 'string')

  // A truncated snapshot must not archive anything.
  const host2 = await makeHttpHost(t, {
    gateOn: false,
    folders: { 111: { title: '还在', entries: [] } },
    prepare({ store }) {
      store.saveCollection(
        normalizeCollection({
          id: 'fav_444',
          source: 'bilibili',
          sourceId: 444,
          title: '本地保留',
          fetchedAt: fixedNow().toISOString(),
          updatedAt: fixedNow().toISOString(),
          entries: [],
        }),
      )
    },
  })
  host2.fake.state.truncated = true
  const sync2 = await invokeAction(host2.handler, 'sync_favorites')
  assert.equal(sync2.body.ok, true, JSON.stringify(sync2.body))
  assert.equal(sync2.body.data.truncated, true)
  assert.equal(sync2.body.data.reconcile.incomplete, true)
  assert.deepEqual(sync2.body.data.reconcile.archived, [])
  assert.equal(host2.store.getCollection('fav_444').local?.archivedAt, undefined)

  const manual = await invokeAction(host2.handler, 'reconcile_collections')
  assert.equal(manual.body.ok, true, JSON.stringify(manual.body))
  assert.equal(manual.body.data.reconcile.incomplete, true)
  assert.deepEqual(manual.body.data.reconcile.archived, [])
  assert.equal(host2.store.getCollection('fav_444').local?.archivedAt, undefined)
})
