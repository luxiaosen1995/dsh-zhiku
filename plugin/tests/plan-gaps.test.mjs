/**
 * Plan gap closure tests (docs/plan-gaps-2026-12-16.md G1–G5, backend only).
 * Offline: temp directories, stub collectors and fake account transports.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { API_PATH, HTTP_ACTIONS, createApiHandler, describeSettings } from '../src/http.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createWatch, defaultWatchRules, defaultWatchState } from '../src/watch.js'
import { migrateCollectionsConfig } from '../src/collection-autosync.js'
import { pruneSnapshots, writeSnapshotFiles } from '../src/snapshots.js'
import { validateNote } from '../src/contracts.js'
import {
  normalizeCollection,
  validateCollection,
} from '../src/collections.js'
import {
  SOURCE_REGISTRY,
  collectionIdForSource,
  getSource,
  listSources,
  normalizeSourceId,
  parseCollectionId,
  sourceRootFor,
} from '../src/source-registry.js'

const ORIGIN = 'http://127.0.0.1:17200'
const fixedNow = () => new Date('2026-12-16T06:00:00.000Z')
const LEGACY_EDITORIAL = { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } }
const BVID_ORPHAN_OLD = 'BV1aa411c7mA'
const BVID_ORPHAN_NEW = 'BV1bb411c7mB'
const BVID_VERIFIED_OLD = 'BV1cc411c7mC'
const BVID_VERIFIED_NEW = 'BV1dd411c7mD'
const BVID_PENDING_OLD = 'BV1ee411c7mE'
const DEMO_BVID = 'BV1cZWu6ZENJ'

function tempDir(t, prefix = 'bili-notes-gaps-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    try {
      fs.rmSync(directory, { recursive: true, force: true })
    } catch {
      // best effort cleanup
    }
  })
  return directory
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

async function invoke(handler, { headers = {}, body = '' } = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'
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

function makeHost(t, options = {}) {
  const workspacePath = options.workspacePath ?? tempDir(t)
  const config = {
    mode: 'demo',
    demoFallback: true,
    accountWrites: false,
    workspacePath,
    editorial: LEGACY_EDITORIAL,
    ...(options.config ?? {}),
  }
  const paths = resolvePaths(config)
  const store = options.store ?? createStore({ workspacePath, now: fixedNow })
  const orchestrator = options.orchestrator ?? createOrchestrator({ store, config, now: fixedNow })
  const account = options.account ?? {
    status: () => ({ mode: 'demo', gates: {}, actions: {} }),
    getGates: () => ({}),
    syncFavorites: async () => ({ ok: true, errors: [], reconcile: null }),
  }
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    state: { scopeUnverified: false, http: 'registered' },
    webServer: { getOrigin: () => ORIGIN },
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
    now: fixedNow,
    ...(options.collector ? { collector: options.collector } : {}),
    ...(options.saveSettings ? { saveSettings: options.saveSettings } : {}),
  })
  return { workspacePath, config, paths, store, orchestrator, account, handler }
}

function writeCapture(paths, bvid, capturedAt, overrides = {}) {
  const written = writeSnapshotFiles(paths, {
    bvid,
    p: 1,
    capturedAt,
    meta: { schemaVersion: 2, bvid, p: 1, capturedAt, title: `视频 ${bvid}` },
    html: '<html><body><p>正文</p></body></html>',
    ...overrides,
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  return written
}

function pruneNote(id, bvid, capturedAt, { verified }) {
  return {
    id,
    snapshot: { bvid, p: 1, capturedAt },
    claims: [
      verified
        ? { id: 'claim_1', text: '有出处的结论。', unresolved: false }
        : { id: 'claim_1', text: '还没核完的说法。', unresolved: true },
    ],
    pending: verified ? [] : [{ claimId: 'claim_1', text: '还没核完的说法。', reason: 'NO_SECOND_SOURCE' }],
    divergence: [],
  }
}

// ---------------------------------------------------------------------------
// G5 source registry
// ---------------------------------------------------------------------------

test('G5 source registry: built-in sources, id namespaces, roots and collection validation', () => {
  assert.equal(HTTP_ACTIONS.includes('reapply_template'), true)
  assert.equal(HTTP_ACTIONS.includes('prune_snapshots'), true)
  assert.equal(Array.isArray(SOURCE_REGISTRY), true)

  const sources = listSources()
  assert.deepEqual(sources.map((row) => row.id), ['bilibili', 'xhs'])
  assert.equal(sources[0].available, true)
  assert.equal(sources[0].title, 'B站笔记')
  assert.equal(sources[0].idPrefix, 'fav_')
  assert.equal(sources[1].available, false)
  assert.equal(sources[1].title, '小红书笔记')
  assert.equal(sources[1].idPrefix, 'xhs_')
  assert.equal(getSource('bilibili').available, true)
  assert.equal(getSource('xhs').available, false)
  assert.equal(getSource('youtube'), null)
  assert.equal(getSource(''), null)

  assert.equal(collectionIdForSource('bilibili', 123), 'fav_123')
  assert.equal(collectionIdForSource('xhs', '456'), 'xhs_456')
  assert.equal(collectionIdForSource(undefined, 7), 'fav_7')
  assert.throws(() => collectionIdForSource('youtube', 1), (error) => error.code === 'INVALID_SOURCE')
  assert.throws(() => collectionIdForSource('bilibili', 0), (error) => error.code === 'INVALID_SOURCE_ID')

  assert.deepEqual(parseCollectionId('fav_123'), {
    source: 'bilibili',
    sourceId: 123,
    id: 'fav_123',
  })
  assert.deepEqual(parseCollectionId('xhs_456'), {
    source: 'xhs',
    sourceId: 456,
    id: 'xhs_456',
  })
  assert.equal(parseCollectionId('fav_0'), null)
  assert.equal(parseCollectionId('xhs_abc'), null)
  assert.equal(parseCollectionId('other_1'), null)
  assert.equal(parseCollectionId(null), null)

  // 知库 v3: one folder per source under the library root; a placeholder
  // source and an unknown id both resolve to null.
  assert.equal(
    sourceRootFor('bilibili', { dataRoot: '/tmp/kb' }),
    path.join(path.resolve('/tmp/kb'), 'B站笔记'),
  )
  assert.equal(
    sourceRootFor('bili', { dataRoot: '/tmp/kb' }),
    path.join(path.resolve('/tmp/kb'), 'B站笔记'),
  )
  assert.equal(sourceRootFor('xhs', { dataRoot: '/tmp/kb' }), null)
  assert.equal(sourceRootFor('youtube', { dataRoot: '/tmp/kb' }), null)
  assert.equal(sourceRootFor('bilibili', {}), null)

  // Tool arguments may use canonical ids or aliases; an empty value is the
  // default source and an unknown value is `null` (the caller owns the error).
  assert.equal(normalizeSourceId('bili'), 'bilibili')
  assert.equal(normalizeSourceId('BiLi '), 'bilibili')
  assert.equal(normalizeSourceId('xiaohongshu'), 'xhs')
  assert.equal(normalizeSourceId('xhs'), 'xhs')
  assert.equal(normalizeSourceId(''), 'bilibili')
  assert.equal(normalizeSourceId(undefined), 'bilibili')
  assert.equal(normalizeSourceId(null), 'bilibili')
  assert.equal(normalizeSourceId('未知'), null)
  assert.equal(sources[0].dir, 'B站笔记')
  assert.equal(sources[0].entry, 'bili-notes')
  assert.deepEqual(sources[0].aliases, ['bili', 'bilibili'])
  assert.equal(sources[1].dir, '小红书笔记')
  assert.equal(sources[1].entry, 'xhs-notes')
  assert.deepEqual(sources[1].aliases, ['xiaohongshu'])

  const stamp = fixedNow().toISOString()
  const xhs = normalizeCollection({
    source: 'xhs',
    sourceId: 456,
    title: '小红书收藏',
    entries: [],
    fetchedAt: stamp,
    updatedAt: stamp,
  })
  assert.equal(xhs.source, 'xhs')
  assert.equal(xhs.id, 'xhs_456')
  assert.equal(validateCollection(xhs).ok, true, JSON.stringify(validateCollection(xhs).errors))

  const legacyRaw = {
    schemaVersion: 1,
    id: 'fav_42',
    source: undefined,
    sourceId: 42,
    title: '旧收藏夹',
    kind: 'favorite',
    entries: [],
    fetchedAt: stamp,
    updatedAt: stamp,
  }
  assert.equal(validateCollection(legacyRaw).ok, true)
  assert.equal(normalizeCollection({ sourceId: 42, title: '旧' }).source, 'bilibili')
  assert.equal(normalizeCollection({ sourceId: 42, title: '旧' }).id, 'fav_42')

  const badXhsId = { ...xhs, id: 'fav_456' }
  const bad = validateCollection(badXhsId)
  assert.equal(bad.ok, false)
  assert.equal(bad.errors.some((entry) => entry.code === 'COLLECTION_ID'), true)
  const mismatch = validateCollection({ ...xhs, id: 'xhs_789' })
  assert.equal(mismatch.errors.some((entry) => entry.code === 'COLLECTION_ID_MISMATCH'), true)
  const unknownSource = validateCollection({ ...xhs, source: 'youtube' })
  assert.equal(unknownSource.errors.some((entry) => entry.code === 'COLLECTION_SOURCE'), true)
})

test('G5 bootstrap.sources comes from the registry and keeps bilibili first with the data root', async (t) => {
  const host = makeHost(t)
  const boot = await invokeAction(host.handler, 'bootstrap')
  assert.equal(boot.body.ok, true, JSON.stringify(boot.body))
  const sources = boot.body.data.sources
  assert.equal(Array.isArray(sources), true)
  assert.equal(sources[0].id, 'bilibili')
  assert.equal(sources[0].title, 'B站笔记')
  assert.equal(sources[0].available, true)
  assert.equal(sources[0].root, host.paths.dataRoot)
  assert.equal(Array.isArray(sources[0].collections), true)
  assert.deepEqual(sources[1], {
    id: 'xhs',
    title: '小红书笔记',
    available: false,
    root: null,
    workspaceId: null,
    collections: [],
  })
})

// ---------------------------------------------------------------------------
// G1 pruneSnapshots
// ---------------------------------------------------------------------------

test('G1 pruneSnapshots keeps referenced-pending and too-new captures, lists orphans/verified and deletes only confirmed', (t) => {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  const oldAt = '2026-01-01T00:00:00.000Z'
  const newAt = '2026-12-15T00:00:00.000Z'
  const oldOrphan = writeCapture(paths, BVID_ORPHAN_OLD, oldAt)
  const newOrphan = writeCapture(paths, BVID_ORPHAN_NEW, newAt)
  const oldVerified = writeCapture(paths, BVID_VERIFIED_OLD, oldAt)
  const newVerified = writeCapture(paths, BVID_VERIFIED_NEW, newAt)
  const oldPending = writeCapture(paths, BVID_PENDING_OLD, oldAt)

  const notes = [
    pruneNote('note_verified_1', BVID_VERIFIED_OLD, oldAt, { verified: true }),
    pruneNote('note_verified_2', BVID_VERIFIED_NEW, newAt, { verified: true }),
    pruneNote('note_pending_1', BVID_PENDING_OLD, oldAt, { verified: false }),
  ]

  const preview = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes,
  })
  assert.equal(preview.ok, true)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.retentionDays, 30)
  assert.deepEqual(
    preview.candidates.map((row) => ({ bvid: row.bvid, p: row.p, reason: row.reason })).sort((a, b) => a.bvid.localeCompare(b.bvid)),
    [
      { bvid: BVID_ORPHAN_OLD, p: 1, reason: 'orphan' },
      { bvid: BVID_VERIFIED_OLD, p: 1, reason: 'verified' },
    ],
  )
  assert.equal(preview.kept.referencedPending, 1)
  assert.equal(preview.kept.tooNew, 2)
  assert.equal(preview.totals.count, 2)
  assert.ok(preview.totals.bytes > 0)
  assert.ok(preview.totals.htmlBytes > 0)
  assert.equal(preview.totals.videoBytes, 0)
  assert.equal(preview.totals.retainedVideoBytes, 0)
  assert.deepEqual(preview.deleted, [])
  assert.deepEqual(preview.errors, [])
  for (const candidate of preview.candidates) {
    assert.equal(typeof candidate.dir, 'string')
    assert.equal(typeof candidate.stamp, 'string')
    assert.equal(typeof candidate.capturedAt, 'string')
    assert.ok(candidate.bytes.total >= candidate.bytes.html)
    assert.equal(candidate.bytes.video, 0)
    assert.equal(candidate.retainedVideoBytes, 0)
  }
  // dryRun never deletes.
  assert.equal(fs.existsSync(oldOrphan.dir), true)
  assert.equal(fs.existsSync(oldVerified.dir), true)

  const executed = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes,
    dryRun: false,
  })
  assert.equal(executed.ok, true)
  assert.equal(executed.dryRun, false)
  assert.equal(executed.deleted.length, 2)
  assert.deepEqual(executed.errors, [])
  assert.equal(fs.existsSync(oldOrphan.dir), false)
  assert.equal(fs.existsSync(oldVerified.dir), false)
  assert.equal(fs.existsSync(newOrphan.dir), true)
  assert.equal(fs.existsSync(newVerified.dir), true)
  assert.equal(fs.existsSync(oldPending.dir), true)

  // Legacy/minimal claims without a reliable verified shape are kept.
  const conservative = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes: [
      {
        id: 'note_legacy',
        snapshot: { bvid: BVID_PENDING_OLD, p: 1, capturedAt: oldAt },
        claims: [{ id: 'claim_1', text: '旧笔记 claim 没有 unresolved 字段' }],
      },
    ],
  })
  assert.equal(conservative.candidates.length, 0)
  assert.equal(conservative.kept.referencedPending, 1)
})

test('G1 pruneSnapshots refuses symlinked capture directories instead of following them', (t) => {
  const workspacePath = tempDir(t)
  const externalDir = tempDir(t, 'bili-notes-outside-')
  const paths = resolvePaths({ workspacePath })
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })
  const linkPath = path.join(paths.snapshotsDir, BVID_ORPHAN_OLD, 'p1', '20260101-000000')
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  fs.writeFileSync(path.join(externalDir, 'keep.txt'), 'outside data', 'utf8')
  let linked = false
  try {
    fs.symlinkSync(externalDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {
    linked = false
  }
  if (!linked) return
  const result = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes: [],
    dryRun: false,
  })
  assert.equal(result.ok, true)
  assert.equal(result.candidates.length, 0, 'symlinked capture is never a candidate')
  assert.equal(result.deleted.length, 0)
  assert.equal(fs.existsSync(path.join(externalDir, 'keep.txt')), true)
})

test('G1 pruneSnapshots keeps video backups, counts only releasable bytes and skips already-cleaned captures', (t) => {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  const oldAt = '2026-01-01T00:00:00.000Z'
  const sourceVideo = path.join(workspacePath, 'source-720.mp4')
  fs.writeFileSync(sourceVideo, Buffer.alloc(7200, 3))
  const written = writeCapture(paths, BVID_ORPHAN_OLD, oldAt, {
    cover: Buffer.alloc(123, 1),
    videoBackup: {
      sourcePath: sourceVideo,
      path: 'video/backup-720p.mp4',
      width: 1280,
      height: 720,
    },
  })
  assert.equal(written.manifest.videoBackup.path, 'video/backup-720p.mp4')
  const dir = written.dir
  const manifestBytes = fs.statSync(path.join(dir, 'manifest.json')).size
  const videoBytes = fs.statSync(path.join(dir, 'video', 'backup-720p.mp4')).size
  assert.equal(videoBytes, 7200)
  let allBytes = 0
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else allBytes += fs.statSync(full).size
    }
  }
  walk(dir)

  const preview = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes: [],
  })
  assert.equal(preview.ok, true)
  assert.equal(preview.candidates.length, 1)
  const candidate = preview.candidates[0]
  assert.equal(candidate.bvid, BVID_ORPHAN_OLD)
  assert.equal(candidate.reason, 'orphan')
  // Released bytes exclude both the kept video and the kept manifest.
  assert.equal(candidate.bytes.total, allBytes - videoBytes - manifestBytes)
  assert.ok(candidate.bytes.total > 0)
  assert.equal(candidate.bytes.video, 0)
  assert.equal(candidate.retainedVideoBytes, videoBytes)
  assert.equal(preview.totals.count, 1)
  assert.equal(preview.totals.bytes, candidate.bytes.total)
  assert.equal(preview.totals.videoBytes, 0)
  assert.equal(preview.totals.retainedVideoBytes, videoBytes)
  assert.equal(fs.existsSync(path.join(dir, 'page.html')), true)
  assert.equal(preview.deleted.length, 0)

  const executed = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes: [],
    dryRun: false,
  })
  assert.equal(executed.ok, true)
  assert.equal(executed.deleted.length, 1)
  assert.deepEqual(executed.errors, [])
  assert.equal(fs.existsSync(dir), true)
  assert.equal(fs.existsSync(path.join(dir, 'manifest.json')), true)
  assert.equal(fs.existsSync(path.join(dir, 'video', 'backup-720p.mp4')), true)
  assert.equal(fs.statSync(path.join(dir, 'video', 'backup-720p.mp4')).size, videoBytes)
  for (const gone of ['page.html', 'meta.json', 'media/cover.jpg']) {
    assert.equal(fs.existsSync(path.join(dir, ...gone.split('/'))), false, `${gone} should be pruned`)
  }
  assert.equal(fs.existsSync(path.join(dir, 'media')), false)

  // Already reduced to video + manifest: not a candidate ever again.
  const secondPreview = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes: [],
  })
  assert.equal(secondPreview.ok, true)
  assert.equal(secondPreview.candidates.length, 0)
  assert.equal(secondPreview.kept.videoOnly, 1)
  assert.equal(secondPreview.totals.bytes, 0)
  assert.equal(secondPreview.totals.retainedVideoBytes, 0)
  const secondConfirm = pruneSnapshots(paths, {
    now: '2026-12-16T06:00:00.000Z',
    retentionDays: 30,
    notes: [],
    dryRun: false,
  })
  assert.equal(secondConfirm.candidates.length, 0)
  assert.equal(secondConfirm.deleted.length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'video', 'backup-720p.mp4')), true)
  assert.equal(fs.existsSync(path.join(dir, 'manifest.json')), true)
})

test('G1 get_snapshot video still serves bytes after prune; html and meta fail without 500', async (t) => {
  const host = makeHost(t)
  const capturedAt = '2026-10-01T00:00:00.000Z'
  const sourceVideo = path.join(host.workspacePath, 'source-480.mp4')
  fs.writeFileSync(sourceVideo, Buffer.alloc(4096, 7))
  const written = writeCapture(host.paths, BVID_ORPHAN_OLD, capturedAt, {
    videoBackup: { sourcePath: sourceVideo, width: 854, height: 480 },
  })
  assert.equal(written.manifest.videoBackup.path, 'video/backup-480p.mp4')

  const preview = await invokeAction(host.handler, 'prune_snapshots', {})
  assert.equal(preview.status, 200)
  assert.equal(preview.body.ok, true, JSON.stringify(preview.body))
  assert.equal(preview.body.data.candidates.length, 1)
  const candidate = preview.body.data.candidates[0]
  assert.equal(candidate.bytes.video, 0)
  assert.equal(candidate.retainedVideoBytes, 4096)
  assert.ok(candidate.bytes.total > 0)
  assert.equal(preview.body.data.totals.bytes, candidate.bytes.total)
  assert.equal(preview.body.data.totals.retainedVideoBytes, 4096)

  const confirmed = await invokeAction(host.handler, 'prune_snapshots', { confirm: true })
  assert.equal(confirmed.body.ok, true, JSON.stringify(confirmed.body))
  assert.equal(confirmed.body.data.deleted.length, 1)
  assert.equal(fs.existsSync(path.join(written.dir, 'page.html')), false)
  assert.equal(fs.existsSync(path.join(written.dir, 'manifest.json')), true)
  assert.equal(fs.existsSync(path.join(written.dir, 'video', 'backup-480p.mp4')), true)

  const video = await invokeAction(host.handler, 'get_snapshot', {
    bvid: BVID_ORPHAN_OLD,
    p: 1,
    capturedAt,
    section: 'video',
  })
  assert.equal(video.status, 200)
  assert.equal(video.body.ok, true, JSON.stringify(video.body))
  assert.equal(video.body.data.bytes, 4096)
  assert.deepEqual(Buffer.from(video.body.data.base64, 'base64'), Buffer.alloc(4096, 7))

  const html = await invokeAction(host.handler, 'get_snapshot', {
    bvid: BVID_ORPHAN_OLD,
    p: 1,
    capturedAt,
    section: 'html',
  })
  assert.equal(html.status, 200)
  assert.equal(html.body.ok, false)
  assert.equal(html.body.error.code, 'SNAPSHOT_NOT_FOUND')
  const meta = await invokeAction(host.handler, 'get_snapshot', {
    bvid: BVID_ORPHAN_OLD,
    p: 1,
    capturedAt,
    section: 'meta',
  })
  assert.equal(meta.status, 200)
  assert.equal(meta.body.ok, false)
  assert.equal(meta.body.error.code, 'SNAPSHOT_PARTIAL')

  const again = await invokeAction(host.handler, 'prune_snapshots', {})
  assert.equal(again.body.ok, true)
  assert.equal(again.body.data.candidates.length, 0)
  assert.equal(again.body.data.kept.videoOnly, 1)
})

test('G1 prune_snapshots HTTP: preview, confirm, invalid confirm and configured retentionDays', async (t) => {
  const host = makeHost(t, { config: { snapshot: { retentionDays: 5 } } })
  const oldCapture = writeCapture(host.paths, BVID_ORPHAN_OLD, '2026-12-01T00:00:00.000Z')
  const freshCapture = writeCapture(host.paths, BVID_ORPHAN_NEW, '2026-12-14T00:00:00.000Z')

  const preview = await invokeAction(host.handler, 'prune_snapshots', {})
  assert.equal(preview.status, 200)
  assert.equal(preview.body.ok, true, JSON.stringify(preview.body))
  const data = preview.body.data
  assert.equal(data.ok, true)
  assert.equal(data.dryRun, true)
  assert.equal(data.retentionDays, 5)
  assert.deepEqual(data.candidates.map((row) => row.bvid), [BVID_ORPHAN_OLD])
  assert.equal(data.candidates[0].reason, 'orphan')
  assert.equal(fs.existsSync(oldCapture.dir), true)
  assert.equal(fs.existsSync(freshCapture.dir), true)

  const badConfirm = await invokeAction(host.handler, 'prune_snapshots', { confirm: 'yes' })
  assert.equal(badConfirm.status, 400)
  assert.equal(badConfirm.body.error.code, 'INVALID_CONFIRM')
  const badObjectConfirm = await invokeAction(host.handler, 'prune_snapshots', {
    confirm: { confirmed: false },
  })
  assert.equal(badObjectConfirm.status, 400)
  assert.equal(badObjectConfirm.body.error.code, 'INVALID_CONFIRM')

  const executed = await invokeAction(host.handler, 'prune_snapshots', { confirm: true })
  assert.equal(executed.body.ok, true, JSON.stringify(executed.body))
  assert.equal(executed.body.data.dryRun, false)
  assert.equal(executed.body.data.deleted.length, 1)
  assert.equal(executed.body.data.deleted[0].bvid, BVID_ORPHAN_OLD)
  assert.equal(fs.existsSync(oldCapture.dir), false)
  assert.equal(fs.existsSync(freshCapture.dir), true)

  // The nested confirm object is accepted as confirmation too.
  const freshDir = freshCapture.dir
  const secondOld = writeCapture(host.paths, BVID_PENDING_OLD, '2026-12-01T00:00:00.000Z')
  const executed2 = await invokeAction(host.handler, 'prune_snapshots', {
    confirm: { confirmed: true },
  })
  assert.equal(executed2.body.data.dryRun, false)
  assert.equal(executed2.body.data.candidates.length, 1)
  assert.equal(executed2.body.data.candidates[0].bvid, BVID_PENDING_OLD)
  assert.equal(fs.existsSync(secondOld.dir), false)
  assert.equal(fs.existsSync(freshDir), true)
})

// ---------------------------------------------------------------------------
// G4 settings (snapshot.retentionDays + collections.*)
// ---------------------------------------------------------------------------

test('G4/G1 describeSettings defaults and set_settings validate snapshot.retentionDays and collections.*', async (t) => {
  const defaults = describeSettings({})
  assert.equal(defaults.snapshot.retentionDays, 30)
  assert.deepEqual(defaults.collections, {
    autoSyncMinutes: 30,
    reconcileOnCycle: true,
    syncMaxAgeMinutes: 30,
  })
  // Canonical autoSyncMinutes wins; legacy TTL fields migrate into it.
  assert.equal(migrateCollectionsConfig({}).autoSyncMinutes, 30)
  assert.equal(migrateCollectionsConfig({ collections: { autoSyncMinutes: 0 } }).autoSyncMinutes, 0)
  assert.equal(migrateCollectionsConfig({ collections: { autoSyncMinutes: 4320 } }).autoSyncMinutes, 4320)
  assert.equal(
    migrateCollectionsConfig({ collections: { reconcileOnCycle: false, syncMaxAgeMinutes: 60 } }).autoSyncMinutes,
    0,
  )
  assert.equal(
    migrateCollectionsConfig({ collections: { reconcileOnCycle: true, syncMaxAgeMinutes: 60 } }).autoSyncMinutes,
    60,
  )
  assert.equal(
    migrateCollectionsConfig({ collections: { autoSyncMinutes: 4321, syncMaxAgeMinutes: 60 } }).autoSyncMinutes,
    30,
  )

  const patches = []
  let liveConfig = {}
  const host = makeHost(t, {
    saveSettings: async (patch) => {
      patches.push(patch)
      liveConfig = {
        ...liveConfig,
        snapshot: { ...(liveConfig.snapshot ?? {}), ...(patch.snapshot ?? {}) },
        collections: { ...(liveConfig.collections ?? {}), ...(patch.collections ?? {}) },
      }
      return { ok: true, persisted: true, settings: liveConfig }
    },
  })

  const saved = await invokeAction(host.handler, 'set_settings', {
    snapshot: { retentionDays: 7 },
    collections: { autoSyncMinutes: 15 },
  })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  assert.deepEqual(patches, [
    { snapshot: { retentionDays: 7 }, collections: { autoSyncMinutes: 15 } },
  ])
  assert.equal(saved.body.data.settings.snapshot.retentionDays, 7)
  assert.equal(saved.body.data.settings.collections.autoSyncMinutes, 15)
  assert.equal(saved.body.data.settings.collections.reconcileOnCycle, true)

  // A canonical 0 is the off switch and is mirrored by the derived flag.
  const savedOff = await invokeAction(host.handler, 'set_settings', {
    collections: { autoSyncMinutes: 0 },
  })
  assert.equal(savedOff.body.ok, true, JSON.stringify(savedOff.body))
  assert.deepEqual(patches.at(-1), { collections: { autoSyncMinutes: 0 } })
  assert.equal(savedOff.body.data.settings.collections.autoSyncMinutes, 0)
  assert.equal(savedOff.body.data.settings.collections.reconcileOnCycle, false)

  // Legacy fields are accepted and migrated into the one canonical field.
  const legacyAge = await invokeAction(host.handler, 'set_settings', {
    collections: { reconcileOnCycle: true, syncMaxAgeMinutes: 45 },
  })
  assert.equal(legacyAge.body.ok, true, JSON.stringify(legacyAge.body))
  assert.deepEqual(patches.at(-1), { collections: { autoSyncMinutes: 45 } })
  assert.equal(legacyAge.body.data.settings.collections.autoSyncMinutes, 45)
  assert.equal(legacyAge.body.data.settings.collections.reconcileOnCycle, true)
  const legacyOff = await invokeAction(host.handler, 'set_settings', {
    collections: { reconcileOnCycle: false, syncMaxAgeMinutes: 15 },
  })
  assert.equal(legacyOff.body.ok, true, JSON.stringify(legacyOff.body))
  assert.deepEqual(patches.at(-1), { collections: { autoSyncMinutes: 0 } })
  assert.equal(legacyOff.body.data.settings.collections.autoSyncMinutes, 0)
  assert.equal(legacyOff.body.data.settings.collections.reconcileOnCycle, false)

  for (const bad of [0, 366, 1.5, '30']) {
    const res = await invokeAction(host.handler, 'set_settings', {
      snapshot: { retentionDays: bad },
    })
    assert.equal(res.status, 400, String(bad))
    assert.equal(res.body.error.code, 'INVALID_RETENTION_DAYS')
  }
  const badBool = await invokeAction(host.handler, 'set_settings', {
    collections: { reconcileOnCycle: 'yes' },
  })
  assert.equal(badBool.status, 400)
  assert.equal(badBool.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
  for (const bad of [0, 1441, 2.5, '30']) {
    const res = await invokeAction(host.handler, 'set_settings', {
      collections: { syncMaxAgeMinutes: bad },
    })
    assert.equal(res.status, 400, String(bad))
    assert.equal(res.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
  }
  for (const bad of [-1, 4321, 1.5, '30']) {
    const res = await invokeAction(host.handler, 'set_settings', {
      collections: { autoSyncMinutes: bad },
    })
    assert.equal(res.status, 400, String(bad))
    assert.equal(res.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
  }
  for (const mixed of [
    { autoSyncMinutes: 15, reconcileOnCycle: true },
    { autoSyncMinutes: 15, syncMaxAgeMinutes: 15 },
  ]) {
    const res = await invokeAction(host.handler, 'set_settings', { collections: mixed })
    assert.equal(res.status, 400, JSON.stringify(mixed))
    assert.equal(res.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
  }
  const unknown = await invokeAction(host.handler, 'set_settings', {
    collections: { nope: true },
  })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
  const emptyCollections = await invokeAction(host.handler, 'set_settings', {
    collections: {},
  })
  assert.equal(emptyCollections.status, 400)
  assert.equal(emptyCollections.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
})

// ---------------------------------------------------------------------------
// G2 refresh_snapshot mode:'video'
// ---------------------------------------------------------------------------

async function createDemoNote(host) {
  const run = await host.orchestrator.run({ request: '关于辣子鸡的教程' })
  assert.equal(run.ok, true, JSON.stringify(run))
  return host.store.getNote(run.noteId)
}

function fakeManifest(videoStatus) {
  return {
    schemaVersion: 2,
    bvid: DEMO_BVID,
    p: 1,
    capturedAt: '2026-12-16T04:00:00.000Z',
    contentHash: 'sha256:' + 'a'.repeat(64),
    updatedAt: '2026-12-16T04:00:00.000Z',
    files: {},
    counts: {
      hotCommentsLimit: 100,
      hotCommentsCaptured: 0,
      repliesCaptured: 0,
      repliesNotCounted: true,
    },
    complete: { meta: true, html: false, subtitles: false, danmaku: false, hotComments: false },
    videoBackup: { status: videoStatus, ...(videoStatus === 'failed' ? { code: 'VIDEO_BACKUP_FAILED' } : {}) },
  }
}

test('G2 refresh_snapshot mode:video retries only video, updates note and reports failures honestly', async (t) => {
  const calls = []
  let nextRetry
  const collector = {
    collectForNote: async () => {
      throw new Error('mode video must not collect the page')
    },
    retryVideoBackup: async (input) => {
      calls.push(input)
      return nextRetry
    },
  }
  const host = makeHost(t, { collector })
  const note = await createDemoNote(host)
  assert.equal(host.store.getNote(note.id).snapshot, undefined)

  nextRetry = {
    ok: true,
    status: 'ok',
    dir: path.join(host.paths.snapshotsDir, DEMO_BVID, 'p1', '20261216-040000'),
    capturedAt: '2026-12-16T04:00:00.000Z',
    manifest: fakeManifest('ok'),
    counts: { hotCommentsCaptured: 0 },
    videoBackup: { status: 'ok' },
    warnings: [],
  }
  const ok = await invokeAction(host.handler, 'refresh_snapshot', {
    noteId: note.id,
    mode: 'video',
  })
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body))
  assert.equal(ok.body.data.mode, 'video')
  assert.equal(ok.body.data.status, 'ok')
  assert.equal(ok.body.data.videoBackup.status, 'ok')
  assert.deepEqual(ok.body.data.warnings, [])
  assert.equal(ok.body.data.noteUpdated, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].note.id, note.id)
  assert.equal(host.store.getNote(note.id).snapshot.videoBackup, 'ok')

  // Failure: backup fails but response stays ok:true / partial and is honest.
  nextRetry = {
    ok: false,
    status: 'failed',
    code: 'VIDEO_BACKUP_FAILED',
    message: 'no yt-dlp',
    dir: path.join(host.paths.snapshotsDir, DEMO_BVID, 'p1', '20261216-040000'),
    capturedAt: '2026-12-16T04:00:00.000Z',
    manifest: fakeManifest('failed'),
    counts: {},
    videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED', message: 'no yt-dlp' },
    warnings: ['VIDEO_BACKUP_FAILED:VIDEO_BACKUP_FAILED'],
  }
  const failed = await invokeAction(host.handler, 'refresh_snapshot', {
    noteId: note.id,
    mode: 'video',
  })
  assert.equal(failed.body.ok, true, JSON.stringify(failed.body))
  assert.equal(failed.body.data.mode, 'video')
  assert.equal(failed.body.data.status, 'partial')
  assert.equal(failed.body.data.videoBackup.status, 'failed')
  assert.equal(failed.body.data.videoBackup.code, 'VIDEO_BACKUP_FAILED')
  assert.equal(
    failed.body.data.warnings.includes('VIDEO_BACKUP_FAILED:VIDEO_BACKUP_FAILED'),
    true,
  )
  assert.equal(failed.body.data.noteUpdated, true)
  assert.equal(host.store.getNote(note.id).snapshot.videoBackup, 'failed')

  // Missing capture: 404 SNAPSHOT_NOT_FOUND.
  nextRetry = {
    ok: false,
    status: 'not_found',
    code: 'SNAPSHOT_NOT_FOUND',
    message: 'no snapshot for this note',
  }
  const missing = await invokeAction(host.handler, 'refresh_snapshot', {
    noteId: note.id,
    mode: 'video',
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'SNAPSHOT_NOT_FOUND')

  // Illegal mode is rejected before any collector call.
  const badMode = await invokeAction(host.handler, 'refresh_snapshot', {
    noteId: note.id,
    mode: 'audio',
  })
  assert.equal(badMode.status, 400)
  assert.equal(badMode.body.error.code, 'INVALID_MODE')
})

// ---------------------------------------------------------------------------
// G3 reapply_template
// ---------------------------------------------------------------------------

test('G3 reapply_template regenerates templateData deterministically and keeps claims intact', async (t) => {
  const host = makeHost(t)
  const note = await createDemoNote(host)
  const claimsBefore = JSON.stringify(note.claims)
  assert.equal(validateNote(note).ok, true, JSON.stringify(validateNote(note).errors))

  const result = await invokeAction(host.handler, 'reapply_template', { noteId: note.id })
  assert.equal(result.body.ok, true, JSON.stringify(result.body))
  assert.equal(result.body.data.templateId, 'recipe')
  assert.ok(result.body.data.templateVersion.startsWith('sha256:'))
  assert.equal(JSON.stringify(result.body.data.note.claims), claimsBefore)
  assert.equal(validateNote(result.body.data.note).ok, true)
  const stored = host.store.getNote(note.id)
  assert.equal(stored.templateId, 'recipe')
  assert.equal(stored.templateVersion, result.body.data.templateVersion)
  assert.ok(Array.isArray(stored.templateData.steps) && stored.templateData.steps.length >= 1)
  assert.equal('outcome' in stored.templateData, false, 'no first claim may be dressed up as outcome')
  assert.equal(validateNote(stored).ok, true, JSON.stringify(validateNote(stored).errors))

  // Explicit template choice that needs model-written prose is refused honestly
  // instead of fabricating a summary.
  const cornell = await invokeAction(host.handler, 'reapply_template', {
    noteId: note.id,
    templateId: 'cornell',
  })
  assert.equal(cornell.status, 400)
  assert.equal(cornell.body.ok, false)
  assert.equal(cornell.body.error.code, 'TEMPLATE_INVALID')
  assert.equal(host.store.getNote(note.id).templateId, 'recipe')
  assert.equal(validateNote(host.store.getNote(note.id)).ok, true)

  // Legacy note without templateId/templateVersion/templateData maps note.template.
  const legacy = structuredClone(host.store.getNote(note.id))
  delete legacy.templateId
  delete legacy.templateVersion
  delete legacy.templateData
  legacy.template = 'cooking'
  host.store.saveNote(legacy)
  const legacyResult = await invokeAction(host.handler, 'reapply_template', { noteId: note.id })
  assert.equal(legacyResult.body.ok, true, JSON.stringify(legacyResult.body))
  assert.equal(legacyResult.body.data.templateId, 'recipe')
  assert.equal(host.store.getNote(note.id).templateId, 'recipe')

  // Unknown template.
  const notFound = await invokeAction(host.handler, 'reapply_template', {
    noteId: note.id,
    templateId: 'missing-template',
  })
  assert.equal(notFound.status, 404)
  assert.equal(notFound.body.error.code, 'TEMPLATE_NOT_FOUND')

  // Missing note.
  const missingNote = await invokeAction(host.handler, 'reapply_template', {
    noteId: 'note_missing_001',
  })
  assert.equal(missingNote.status, 404)
  assert.equal(missingNote.body.error.code, 'NOTE_NOT_FOUND')

  // Broken template file -> TEMPLATE_INVALID.
  fs.mkdirSync(host.paths.templatesDir, { recursive: true })
  fs.writeFileSync(
    path.join(host.paths.templatesDir, 'broken-tpl.json'),
    JSON.stringify({ id: 'broken-tpl', name: '', fields: [] }),
    'utf8',
  )
  const invalidTpl = await invokeAction(host.handler, 'reapply_template', {
    noteId: note.id,
    templateId: 'broken-tpl',
  })
  assert.equal(invalidTpl.status, 400)
  assert.equal(invalidTpl.body.error.code, 'TEMPLATE_INVALID')

  // Note with no claims -> NOTE_HAS_NO_CLAIMS (raw note file read directly).
  const noClaimsId = 'note_gaps_noclaim_1'
  fs.mkdirSync(host.paths.notesDir, { recursive: true })
  fs.writeFileSync(
    path.join(host.paths.notesDir, `${noClaimsId}.json`),
    JSON.stringify({ id: noClaimsId, title: '无 claims', template: 'cooking', claims: [] }),
    'utf8',
  )
  const noClaims = await invokeAction(host.handler, 'reapply_template', { noteId: noClaimsId })
  assert.equal(noClaims.status, 400)
  assert.equal(noClaims.body.error.code, 'NOTE_HAS_NO_CLAIMS')
})

// ---------------------------------------------------------------------------
// G4 watch periodic throttled reconcile
// ---------------------------------------------------------------------------

function makeWatchEnv(t, { config, sync, state, rules } = {}) {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  let clock = Date.parse('2026-12-16T06:00:00.000Z')
  const now = () => new Date(clock)
  const store = createStore({ workspacePath, now })
  if (rules !== undefined) {
    fs.mkdirSync(path.dirname(paths.watchRulesFile), { recursive: true })
    fs.writeFileSync(paths.watchRulesFile, JSON.stringify(rules, null, 2), 'utf8')
  }
  if (state !== undefined) {
    fs.mkdirSync(path.dirname(paths.watchStateFile), { recursive: true })
    fs.writeFileSync(paths.watchStateFile, JSON.stringify(state, null, 2), 'utf8')
  }
  const syncCalls = []
  const runCalls = []
  const account = {
    async syncFavorites(input) {
      syncCalls.push(input)
      if (typeof sync === 'function') return sync(input)
      return {
        ok: true,
        syncedAt: now().toISOString(),
        truncated: false,
        errors: [],
        reconcile: { ok: true, created: ['fav_1'], renamed: [], archived: [], incomplete: false },
      }
    },
  }
  const orchestrator = {
    async run(request) {
      runCalls.push(request)
      return { ok: false, code: 'NOT_USED' }
    },
  }
  const watch = createWatch({
    store,
    account,
    orchestrator,
    paths,
    config: config ?? { collections: { reconcileOnCycle: true, syncMaxAgeMinutes: 30 } },
    now,
    sleep: async () => {},
    random: () => 0.5,
  })
  t.after(() => watch.dispose())
  return {
    paths,
    store,
    watch,
    syncCalls,
    runCalls,
    advance(ms) {
      clock += ms
    },
    readState() {
      const result = JSON.parse(fs.readFileSync(paths.watchStateFile, 'utf8'))
      return result
    },
  }
}

function activeWatchRules(overrides = {}) {
  const rules = {
    ...defaultWatchRules(),
    ...overrides,
    folders: { ...(overrides.folders ?? {}) },
  }
  if (Object.prototype.hasOwnProperty.call(overrides, 'intervalMinutes')) {
    const active = rules.intervalMinutes > 0
    rules.enabled = active
    rules.autoRun = active
    rules.schedule = active ? { kind: 'every', minutes: rules.intervalMinutes } : null
  }
  return rules
}

function saveWatchFolder(env, sourceId = 111) {
  env.store.saveCollection({
    sourceId,
    title: `夹 ${sourceId}`,
    entries: [],
    fetchedAt: '2026-12-16T06:00:00.000Z',
    updatedAt: '2026-12-16T06:00:00.000Z',
  })
}

test('G4 automatic and default manual watch cycles never implicitly sync the account; only explicit refresh reads it', async (t) => {
  const rules = activeWatchRules({ intervalMinutes: 60, folders: { '111': { autoNote: true } } })
  const env = makeWatchEnv(t, { rules })
  saveWatchFolder(env, 111)

  const automatic = await env.watch.runCycle({ manual: false })
  assert.equal(automatic.ok, true, JSON.stringify(automatic))
  assert.equal(automatic.refreshed, false)
  assert.equal(env.syncCalls.length, 0, 'scheduled polling never implicitly syncs favourites')
  assert.equal(automatic.reconcile, undefined)
  assert.equal(env.readState().lastReconcileAt, null)

  const manual = await env.watch.runCycle({ manual: true })
  assert.equal(manual.ok, true, JSON.stringify(manual))
  assert.equal(manual.refreshed, false)
  assert.equal(env.syncCalls.length, 0, 'default manual cycles read only local indexes')

  const dry = await env.watch.runCycle({ dryRun: true, manual: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.refreshed, false)
  assert.equal(env.syncCalls.length, 0, 'dryRun without refresh never reads the account')

  const refreshed = await env.watch.runCycle({ manual: true, refresh: true, folderIds: ['111'] })
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed))
  assert.equal(refreshed.refreshed, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 111 }], 'explicit refresh reads the selected folder once')
  assert.equal(refreshed.reconcile, undefined)
  assert.equal(env.readState().lastReconcileAt, null)
})

test('G4 explicit refresh failure boundaries: rate limit holds, ordinary failure is reported, old state stays readable', async (t) => {
  // 429/412 stops the cycle and pushes the next run behind the requested wait.
  const rateLimited = makeWatchEnv(t, {
    rules: activeWatchRules({ intervalMinutes: 60, folders: { '111': { autoNote: true } } }),
    sync: async () => ({ ok: false, code: 'HTTP_429', retryAfterMs: 2 * 60 * 60 * 1000, message: '限流' }),
  })
  saveWatchFolder(rateLimited, 111)
  const held = await rateLimited.watch.runCycle({ manual: true, refresh: true })
  assert.equal(held.ok, true, JSON.stringify(held))
  assert.equal(held.refreshed, true)
  assert.equal(held.stoppedBy, 'RATE_LIMITED')
  assert.deepEqual(rateLimited.syncCalls, [{ folderId: 111 }])
  assert.equal(rateLimited.runCalls.length, 0, 'a stopped refresh never generates notes')
  assert.equal(
    held.nextRunAt,
    new Date(Date.parse('2026-12-16T06:00:00.000Z') + 2 * 60 * 60 * 1000).toISOString(),
  )
  assert.equal(rateLimited.readState().lastCycle.stoppedBy, 'RATE_LIMITED')
  assert.equal(rateLimited.readState().nextRunAt, held.nextRunAt)

  // An ordinary refresh failure is reported, never written as a fake success.
  const failed = makeWatchEnv(t, {
    rules: activeWatchRules({ intervalMinutes: 60, folders: { '111': { autoNote: true } } }),
    sync: async () => ({ ok: false, code: 'HTTP_500', message: '服务器错误' }),
  })
  saveWatchFolder(failed, 111)
  const reported = await failed.watch.runCycle({ manual: true, refresh: true })
  assert.equal(reported.ok, true)
  assert.equal(reported.refreshed, true)
  assert.equal(reported.stoppedBy, null)
  assert.equal(reported.folderErrors.length, 1)
  assert.equal(String(reported.folderErrors[0].sourceId), '111')
  assert.equal(reported.folderErrors[0].code, 'HTTP_500')
  assert.equal(reported.noted.length, 0)
  assert.equal(failed.runCalls.length, 0)
  assert.equal(failed.readState().autoGridAt, null, 'a manual run never invents an automatic grid')

  // Old state file without lastReconcileAt normalises to null (compatibility).
  const legacyState = defaultWatchState()
  delete legacyState.lastReconcileAt
  const old = makeWatchEnv(t, {
    state: legacyState,
    rules: activeWatchRules({ intervalMinutes: 60, folders: { '111': { autoNote: true } } }),
  })
  saveWatchFolder(old, 111)
  const oldCycle = await old.watch.runCycle({ manual: true })
  assert.equal(oldCycle.ok, true, JSON.stringify(oldCycle))
  assert.equal(old.syncCalls.length, 0)
  assert.equal(old.readState().lastReconcileAt, null)
})

test('G4 reconcile_collections returns RECONCILE_INCOMPLETE on truncated snapshots or errors', async (t) => {
  const makeReconcileHost = (syncResult) =>
    createApiHandler({
      store: {},
      orchestrator: {},
      account: { syncFavorites: async () => syncResult },
      paths: resolvePaths({ workspacePath: tempDir(t) }),
      config: {},
      state: {},
      webServer: { getOrigin: () => ORIGIN },
      now: fixedNow,
    })

  const truncatedHost = makeReconcileHost({
    ok: true,
    truncated: true,
    syncedAt: fixedNow().toISOString(),
    reconcile: { incomplete: true, archived: [] },
    counts: { created: 0, updated: 1, errors: 0 },
    errors: [],
  })
  const truncated = await invokeAction(truncatedHost, 'reconcile_collections', {})
  assert.equal(truncated.body.ok, true)
  assert.equal(truncated.body.data.incomplete, true)
  assert.equal(truncated.body.data.code, 'RECONCILE_INCOMPLETE')
  assert.equal(truncated.body.data.truncated, true)

  const errorsHost = makeReconcileHost({
    ok: true,
    truncated: false,
    syncedAt: fixedNow().toISOString(),
    reconcile: { incomplete: true, archived: [] },
    counts: { created: 0, updated: 0, errors: 1 },
    errors: [{ code: 'INVALID_COLLECTION' }],
  })
  const withErrors = await invokeAction(errorsHost, 'reconcile_collections', {})
  assert.equal(withErrors.body.ok, true)
  assert.equal(withErrors.body.data.incomplete, true)
  assert.equal(withErrors.body.data.code, 'RECONCILE_INCOMPLETE')
  assert.equal(withErrors.body.data.errors.length, 1)

  const completeHost = makeReconcileHost({
    ok: true,
    truncated: false,
    syncedAt: fixedNow().toISOString(),
    reconcile: { incomplete: false, archived: [] },
    counts: { created: 1, updated: 0, errors: 0 },
    errors: [],
  })
  const complete = await invokeAction(completeHost, 'reconcile_collections', {})
  assert.equal(complete.body.ok, true)
  assert.equal(complete.body.data.incomplete, false)
  assert.equal(complete.body.data.code, undefined)
})
