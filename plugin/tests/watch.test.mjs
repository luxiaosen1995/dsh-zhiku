/**
 * Favourite-folder polling tests.
 *
 * Every test uses a temporary workspace and a fake account/orchestrator: no
 * network, no credentials, no demo fixture written by the poller. The store is
 * the real one so note/collection reads exercise the same code as production.
 *
 * Run from `plugin/`:
 *   node --test --test-isolation=none "tests/watch.test.mjs"
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { safeJsonRead } from '../src/contracts.js'
import { resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { isAuthStop, isRateLimit, stopCodeOf, stopDelayMs } from '../src/error-codes.js'
import {
  advanceFixedGrid,
  applyWatchRulesPatch,
  createWatch,
  defaultWatchRules,
  defaultWatchState,
  nextRunAtFor,
  normalizeWatchRules,
} from '../src/watch.js'

const BVID = 'BV1cZWu6ZENJ'
const NEW = 'BV1xx411c7mD'
const OTHER = 'BV1ab411c7mE'
const THIRD = 'BV1cd411c7mF'
const FOURTH = 'BV1ef411c7mG'
const FIXED_NOW = '2026-12-13T03:00:00.000Z'
const FIXTURE = new URL('../fixtures/demo-lajizi.json', import.meta.url)

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-watch-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function watchRules(overrides = {}) {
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

function watchState(folders = {}) {
  return {
    ...defaultWatchState(),
    folders,
  }
}

function folderState(knownBvids = [], overrides = {}) {
  return {
    initialized: true,
    knownBvids: [...knownBvids],
    lastSyncAt: null,
    lastRunAt: null,
    lastResult: null,
    failures: {},
    ...overrides,
  }
}

function liveNote(bvid) {
  return {
    ok: true,
    mode: 'live',
    demo: false,
    noteId: `note_${bvid.slice(2, 12)}`,
    notePath: '',
    card: { title: `笔记 ${bvid}` },
    pending: [],
    quality: {},
  }
}

function makeEnv(t, options = {}) {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  let clock = Date.parse(options.now ?? FIXED_NOW)
  const now = () => new Date(clock)
  const store = createStore({ workspacePath, now })

  if (options.rules !== undefined) {
    fs.mkdirSync(path.dirname(paths.watchRulesFile), { recursive: true })
    fs.writeFileSync(paths.watchRulesFile, JSON.stringify(options.rules, null, 2), 'utf8')
  }
  if (options.state !== undefined) {
    fs.mkdirSync(path.dirname(paths.watchStateFile), { recursive: true })
    fs.writeFileSync(paths.watchStateFile, JSON.stringify(options.state, null, 2), 'utf8')
  }

  const syncCalls = []
  const account = {
    async syncFavorites(input = {}) {
      syncCalls.push(input)
      if (typeof options.sync === 'function') return options.sync(input)
      if (options.syncResult) return options.syncResult
      return { ok: true }
    },
  }
  const runCalls = []
  const orchestrator = {
    async run(request) {
      runCalls.push(request)
      if (typeof options.run === 'function') {
        return options.run(request, runCalls.length)
      }
      return liveNote(request.request)
    },
  }
  const warnings = []
  const timerJobs = []
  let nextTimerId = 0
  const fakeSetTimeout = options.setTimeout ?? ((fn, delay) => {
    nextTimerId += 1
    const job = { id: nextTimerId, fn, at: clock + Math.max(0, Number(delay) || 0), cleared: false, fired: false }
    timerJobs.push(job)
    return job.id
  })
  const fakeClearTimeout = options.clearTimeout ?? ((id) => {
    const job = timerJobs.find((entry) => entry.id === id)
    if (job) job.cleared = true
  })
  const watch = createWatch({
    store,
    account,
    orchestrator,
    paths,
    now,
    sleep: async () => {},
    random: () => 0.5,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    logger: { warn: (message) => warnings.push(String(message)) },
  })
  t.after(() => watch.dispose())

  function saveFolder(sourceId, bvids, title = `夹 ${sourceId}`) {
    return store.saveCollection({
      sourceId: Number(sourceId),
      title,
      entries: bvids.map((bvid) => ({ bvid, aid: 1, title: `视频 ${bvid}` })),
      fetchedAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
    })
  }

  function readState() {
    const result = safeJsonRead(paths.watchStateFile)
    return result.ok ? result.data : null
  }

  function readRulesFile() {
    const result = safeJsonRead(paths.watchRulesFile)
    return result.ok ? result.data : null
  }

  return {
    workspacePath,
    paths,
    store,
    watch,
    warnings,
    syncCalls,
    runCalls,
    timerJobs,
    now,
    advance(milliseconds) {
      clock += milliseconds
    },
    saveFolder,
    readState,
    readRulesFile,
    async settle() {
      for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve))
    },
    // Advance the fake clock, then fire every timer that became due. Timers
    // created by those callbacks for a future grid slot remain pending.
    async tick(milliseconds) {
      clock += milliseconds
      for (let guard = 0; guard < 30; guard += 1) {
        await this.settle()
        const job = timerJobs.find((entry) => !entry.cleared && !entry.fired && entry.at <= clock)
        if (!job) break
        job.fired = true
        job.fn()
      }
      await this.settle()
    },
  }
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

test('rules default, invalid patches are rejected and folders deep-merge', (t) => {
  const env = makeEnv(t)
  const watch = env.watch
  const rules = watch.getRules()
  assert.equal(rules.enabled, false)
  assert.equal(rules.autoRun, false)
  assert.equal(rules.intervalMinutes, 0)
  assert.equal(rules.mode, 'all', 'deprecated alias no longer decides selection')
  assert.deepEqual(rules.folders, {})
  assert.equal(rules.newFolderDefault, 'on')
  assert.equal(rules.onboard, 'mark-seen')
  assert.equal(rules.maxPerRun, 2)
  assert.equal(rules.schedule, null)
  assert.equal(rules.migrationNotice, null)

  const invalidPatches = [
    [],
    { enabled: 'yes' },
    { mode: 'everything' },
    { newFolderDefault: 'maybe' },
    { onboard: 'backfill' },
    { maxPerRun: 0 },
    { maxPerRun: 100 },
    { maxPerRun: 2.5 },
    { intervalMinutes: -1 },
    { intervalMinutes: 0.5 },
    { intervalMinutes: 4321 },
    { intervalMinutes: '30' },
    { intervalMinutes: 0, autoRun: true },
    { autoRun: true },
    { folders: { 'fav_1': { autoNote: true } } },
    { folders: { 'abc': { autoNote: true } } },
    { folders: { '3670210175': { autoNote: 'yes' } } },
    { folders: { '3670210175': { autoNote: true, maxPerRun: 100 } } },
    { schedule: { kind: 'daily', time: '25:00' } },
    { schedule: { kind: 'daily', time: '09:00', timeZone: 'Mars/Olympus' } },
    { schedule: { kind: 'every', hours: 0 } },
    { schedule: { kind: 'every', hours: 169 } },
    { schedule: { kind: 'weekly' } },
    { nope: true },
  ]
  for (const patch of invalidPatches) {
    const result = watch.setRules(patch)
    assert.equal(result.ok, false, `patch should be rejected: ${JSON.stringify(patch)}`)
    assert.equal(typeof result.code, 'string')
    assert.equal(typeof result.message, 'string')
  }

  const first = watch.setRules({
    folders: { '3670210175': { autoNote: true, maxPerRun: 1 } },
  })
  assert.equal(first.ok, true)
  const second = watch.setRules({
    folders: { '3357625975': { autoNote: true } },
    maxPerRun: 3,
  })
  assert.equal(second.ok, true)
  assert.deepEqual(Object.keys(second.rules.folders).sort(), [
    '3357625975',
    '3670210175',
  ])
  assert.deepEqual(second.rules.folders['3670210175'], { autoNote: true, maxPerRun: 1 })
  assert.equal(second.rules.maxPerRun, 3)
  // The patch is also persisted.
  const persisted = env.readRulesFile()
  assert.equal(persisted.maxPerRun, 3)
})

test('rules are persisted atomically next to the local state', (t) => {
  const env = makeEnv(t)
  const result = env.watch.setRules({ maxPerRun: 3 })
  assert.equal(result.ok, true)
  const persisted = env.readRulesFile()
  assert.equal(persisted.maxPerRun, 3)
  assert.equal(persisted.schemaVersion, 2)
  assert.equal(typeof persisted.updatedAt, 'string')
  const raw = fs.readFileSync(env.paths.watchRulesFile, 'utf8')
  assert.equal(raw.includes('\n'), true)
  assert.equal(fs.existsSync(`${env.paths.watchRulesFile}.tmp`), false)
})

// ---------------------------------------------------------------------------
// Selection and cycling
// ---------------------------------------------------------------------------

test('automatic polling defaults on per folder; an explicit opt-out is untouched', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      intervalMinutes: 60,
      folders: {
        '3357625975': { autoNote: false },
      },
    }),
  })
  env.saveFolder('3670210175', [BVID])
  env.saveFolder('3357625975', [OTHER])

  const result = await env.watch.runCycle({ manual: false })
  assert.equal(result.ok, true)
  assert.deepEqual(env.syncCalls, [], 'scheduled polling never implicitly syncs favourites')
  assert.equal(env.runCalls.length, 0, 'first run only records a baseline')
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.initialized, true)
  assert.equal(state.folders.fav_3357625975, undefined)
})

test('first run marks the existing folder as seen without generating notes', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ intervalMinutes: 60 }),
  })
  env.saveFolder('3670210175', [BVID, OTHER])

  // WATCH-02: the first preview must describe the baseline the run will
  // perform, not a batch of notes it would never generate.
  const preview = await env.watch.preview({})
  assert.equal(preview.ok, true)
  assert.equal(preview.totalNew, 0)
  assert.equal(preview.totalBaseline, 2)
  assert.equal(preview.folders[0].newCount, 0)
  assert.equal(preview.folders[0].baselineCount, 2)
  assert.equal(preview.folders[0].initializing, true)
  assert.equal(preview.folders[0].backlog, 2)

  const result = await env.watch.runCycle({ manual: false })
  assert.equal(result.ok, true)
  assert.deepEqual(result.noted, [])
  assert.deepEqual(result.planned, [])
  assert.equal(result.baselineCount, 2)
  assert.deepEqual(result.baselineSkipped.map((row) => row.bvid).sort(), [BVID, OTHER].sort())
  assert.equal(env.runCalls.length, 0)
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.initialized, true)
  assert.deepEqual(state.folders.fav_3670210175.knownBvids.sort(), [BVID, OTHER].sort())
  assert.equal(state.folders.fav_3670210175.lastResult.skipped, 2)

  // The second preview sees the baseline is done, so nothing is left waiting.
  const after = await env.watch.preview({})
  assert.equal(after.totalNew, 0)
  assert.equal(after.totalBaseline, 0)
  assert.equal(after.folders[0].initializing, false)
  assert.equal(after.folders[0].baselineCount, 0)
  assert.equal(after.folders[0].backlog, 0)
})

test('a new entry after the baseline runs once with allowDemo:false', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ intervalMinutes: 60 }),
  })
  env.saveFolder('3670210175', [BVID])
  await env.watch.runCycle({ manual: false })
  assert.equal(env.runCalls.length, 0)

  env.saveFolder('3670210175', [NEW, BVID])
  env.advance(1000)
  const result = await env.watch.runCycle({ manual: false })
  assert.equal(result.ok, true)
  assert.equal(env.runCalls.length, 1)
  assert.deepEqual(env.runCalls[0], { request: NEW, allowDemo: false, explicitRunRerun: false, trigger: 'watch' })
  assert.equal(result.noted.length, 1)
  assert.equal(result.noted[0].bvid, NEW)
  assert.equal(result.noted[0].noteId, `note_${NEW.slice(2, 12)}`)
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.knownBvids.includes(NEW), true)
  assert.equal(state.folders.fav_3670210175.lastResult.noted, 1)

  const again = await env.watch.runCycle({ manual: false })
  assert.equal(env.runCalls.length, 1, 'known BVIDs are never processed twice')
  assert.deepEqual(again.noted, [])
})

test('a BVID that already has a note is skipped without calling the orchestrator', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({
      fav_3670210175: folderState([]),
    }),
  })
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
  fixture.id = 'note_fixture_watch_1'
  fixture.title = '已有笔记'
  env.store.saveNote(fixture)
  env.saveFolder('3670210175', [BVID, NEW])

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(
    env.runCalls.map((call) => call.request),
    [NEW],
  )
  assert.deepEqual(result.skipped, [
    { bvid: BVID, reason: 'NOTE_EXISTS', sourceId: '3670210175' },
  ])
  assert.equal(result.noted.length, 1)

  // The panel reads the "已有笔记" count from `noted`; it is the number of
  // notes linked to this collection, not only the BVIDs still present.
  const listing = await env.watch.listFolders({})
  assert.equal(listing.folders[0].noted, 1)
  const preview = await env.watch.preview({})
  assert.equal(preview.folders[0].noted, 1)
})

test('a duplicate BVID across folders is generated only once per cycle', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      folders: {
        '111': { autoNote: true },
        '222': { autoNote: true },
      },
    }),
    state: watchState({
      fav_111: folderState([]),
      fav_222: folderState([]),
    }),
  })
  env.saveFolder('111', [NEW, OTHER])
  env.saveFolder('222', [NEW])

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(
    env.runCalls.map((call) => call.request),
    [NEW, OTHER],
  )
  assert.deepEqual(result.skipped, [
    { bvid: NEW, reason: 'DUPLICATE_IN_CYCLE', sourceId: '222' },
  ])
})

test('per-run and per-folder caps limit notes and leave a visible backlog', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      maxPerRun: 2,
      folders: {
        '111': { autoNote: true, maxPerRun: 1 },
        '222': { autoNote: true },
      },
    }),
    state: watchState({
      fav_111: folderState([]),
      fav_222: folderState([]),
    }),
  })
  env.saveFolder('111', [NEW, OTHER, THIRD])
  env.saveFolder('222', [FOURTH, BVID])

  const preview = await env.watch.preview({})
  assert.equal(preview.ok, true)
  assert.equal(preview.totalNew, 2)
  const first = preview.folders.find((row) => row.sourceId === '111')
  const second = preview.folders.find((row) => row.sourceId === '222')
  assert.equal(first.newCount, 1)
  assert.equal(first.backlog, 3)
  assert.equal(second.newCount, 1)
  assert.equal(second.backlog, 2)

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(
    env.runCalls.map((call) => call.request),
    [NEW, FOURTH],
  )
  assert.equal(result.noted.length, 2)
  const limitRows = result.skipped.filter((row) => row.reason === 'LIMIT')
  assert.equal(limitRows.length > 0, true)

  // An explicit limit can only tighten the rule cap, never widen it.
  env.advance(1000)
  const tighter = await env.watch.runCycle({ manual: true, limit: 1 })
  assert.equal(tighter.ok, true)
  assert.equal(tighter.noted.length, 1)
})

test('failures back off and are not retried before nextRetryAt', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
    run: (_request, attempt) =>
      attempt === 1
        ? { ok: false, code: 'NO_SUBTITLE', message: '没有字幕' }
        : liveNote(NEW),
  })
  env.saveFolder('3670210175', [NEW])

  const first = await env.watch.runCycle({ manual: true })
  assert.equal(first.ok, true)
  assert.deepEqual(first.failed, [
    { bvid: NEW, code: 'NO_SUBTITLE', message: '没有字幕' },
  ])
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.failures[NEW].attempts, 1)
  assert.equal(
    Date.parse(state.folders.fav_3670210175.failures[NEW].nextRetryAt) >
      Date.parse(FIXED_NOW),
    true,
  )
  assert.equal(state.folders.fav_3670210175.knownBvids.includes(NEW), false)

  const second = await env.watch.runCycle({ manual: true })
  assert.equal(env.runCalls.length, 1, 'the retry is not due yet')
  assert.deepEqual(second.skipped, [
    { bvid: NEW, reason: 'RETRY_PENDING', sourceId: '3670210175' },
  ])

  env.advance(2 * 60 * 60 * 1000)
  const third = await env.watch.runCycle({ manual: true })
  assert.equal(env.runCalls.length, 2)
  assert.equal(third.noted.length, 1)
  const after = env.readState()
  assert.equal(after.folders.fav_3670210175.failures[NEW], undefined)
  assert.equal(after.folders.fav_3670210175.knownBvids.includes(NEW), true)
})

test('dryRun only plans: no note, no known BVID, no state write', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])
  const before = fs.readFileSync(env.paths.watchStateFile, 'utf8')

  const result = await env.watch.runCycle({ dryRun: true, manual: true })
  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.deepEqual(
    result.planned.map((row) => row.bvid),
    [NEW, OTHER],
  )
  assert.deepEqual(result.noted, [])
  assert.equal(env.runCalls.length, 0)
  assert.equal(fs.readFileSync(env.paths.watchStateFile, 'utf8'), before)
  assert.deepEqual(env.readState().folders.fav_3670210175.knownBvids, [])
})

test('a demo result from the orchestrator is rejected', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
    run: () => ({
      ok: true,
      demo: true,
      mode: 'demo',
      noteId: 'note_demo_watch_1',
      card: { title: '演示' },
    }),
  })
  env.saveFolder('3670210175', [NEW])

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.noted, [])
  assert.equal(result.failed[0].bvid, NEW)
  assert.equal(result.failed[0].code, 'DEMO_RESULT_REJECTED')
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.knownBvids.includes(NEW), false)
  assert.equal(state.folders.fav_3670210175.failures[NEW].code, 'DEMO_RESULT_REJECTED')
})

test('only one cycle can run at a time', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
  })
  env.saveFolder('3670210175', [NEW])
  const first = env.watch.runCycle({ manual: true })
  const second = await env.watch.runCycle({ manual: true })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'CYCLE_RUNNING')
  const finished = await first
  assert.equal(finished.ok, true)
  assert.equal(finished.noted.length, 1)
})

test('a scheduled cycle honours enabled:false and manual ignores it', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
  })
  env.saveFolder('3670210175', [NEW])

  const scheduled = await env.watch.runCycle({ manual: false })
  assert.equal(scheduled.ok, true)
  assert.equal(scheduled.skippedRun, true)
  assert.equal(scheduled.reason, 'DISABLED')
  assert.equal(env.runCalls.length, 0)

  const manual = await env.watch.runCycle({ manual: true })
  assert.equal(manual.ok, true)
  assert.equal(manual.noted.length, 1)
})

test('manual backfill processes an uninitialised folder without consuming the automatic baseline', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])

  const result = await env.watch.runCycle({ manual: true, mode: 'backfill' })
  assert.equal(result.ok, true)
  assert.deepEqual(
    env.runCalls.map((call) => call.request),
    [NEW, OTHER],
  )
  assert.equal(result.noted.length, 2)
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.initialized, false)
  assert.deepEqual(state.folders.fav_3670210175.knownBvids, [NEW, OTHER])
})

test('deprecated mode/newFolderDefault do not decide selection; explicit false still excludes', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      intervalMinutes: 60,
      mode: 'all',
      newFolderDefault: 'off',
      folders: { '111': { autoNote: false } },
    }),
    state: {
      ...watchState(),
      folders: {
        fav_111: folderState([]),
        fav_222: folderState([]),
        fav_333: folderState([]),
      },
    },
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])
  env.saveFolder('333', [THIRD])

  const first = await env.watch.runCycle({ manual: false })
  assert.equal(first.ok, true)
  assert.deepEqual(
    env.runCalls.map((call) => call.request).sort(),
    [OTHER, THIRD].sort(),
    'missing folder rules default to selected even under the legacy off/allowlist globals',
  )

  env.watch.setRules({ newFolderDefault: 'on' })
  env.advance(1000)
  env.watch.setRules({ mode: 'allowlist' })
  env.saveFolder('222', [OTHER, NEW])
  env.saveFolder('111', [NEW])
  const second = await env.watch.runCycle({ manual: false })
  assert.equal(second.ok, true)
  assert.deepEqual(env.runCalls.map((call) => call.request).slice(2), [NEW])
})

test('folderRows reports default-true autoNote and ignores legacy global defaults', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      mode: 'all',
      newFolderDefault: 'off',
      folders: { '111': { autoNote: false } },
    }),
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])

  async function rows() {
    const listing = await env.watch.listFolders({})
    return Object.fromEntries(listing.folders.map((row) => [row.sourceId, row]))
  }

  let current = await rows()
  assert.equal(current['111'].autoNote, false)
  assert.equal(current['111'].selected, false)
  assert.equal(current['222'].autoNote, true)
  assert.equal(current['222'].selected, true)

  env.watch.setRules({ newFolderDefault: 'on' })
  current = await rows()
  assert.equal(current['222'].autoNote, true)
  assert.equal(current['222'].selected, true)
  assert.equal(current['111'].autoNote, false)
  assert.equal(current['111'].selected, false)

  env.watch.setRules({ mode: 'allowlist' })
  current = await rows()
  assert.equal(current['222'].autoNote, true)
  assert.equal(current['222'].selected, true)
})

test('preview with folderIds + refresh syncs only those folders', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      folders: { '111': { autoNote: true }, '222': { autoNote: true } },
    }),
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])

  const preview = await env.watch.preview({ refresh: true, folderIds: ['111'] })
  assert.equal(preview.ok, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 111 }])
  assert.equal(preview.refreshed, true)
  assert.equal(preview.folders.length, 1)
  assert.equal(preview.folders[0].sourceId, '111')

  // Without folderIds the full refresh still covers every favourite.
  env.syncCalls.length = 0
  await env.watch.preview({ refresh: true })
  assert.deepEqual(env.syncCalls, [{}])
})

test('a targeted preview stops on AUTH_REQUIRED and records it', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      folders: { '111': { autoNote: true }, '222': { autoNote: true } },
    }),
    sync: (input) =>
      input.folderId === 111
        ? { ok: false, code: 'AUTH_REQUIRED', message: '登录失效' }
        : { ok: true },
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])

  const preview = await env.watch.preview({
    refresh: true,
    folderIds: ['111', '222'],
  })
  assert.equal(preview.ok, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 111 }])
  assert.equal(preview.syncErrors.length, 1)
  assert.equal(preview.syncErrors[0].sourceId, '111')
  assert.equal(preview.syncErrors[0].code, 'AUTH_REQUIRED')
})

// ---------------------------------------------------------------------------
// Time plans
// ---------------------------------------------------------------------------

test('nextRunAtFor uses minute intervals; legacy daily plans are paused with a notice', () => {
  const now = new Date('2026-12-13T03:00:00.000Z')
  assert.equal(nextRunAtFor({ enabled: false, schedule: { kind: 'every', hours: 2 } }, now), null)
  assert.equal(nextRunAtFor({ enabled: true, schedule: null }, now), null)
  assert.equal(
    nextRunAtFor({ enabled: true, schedule: { kind: 'every', hours: 2 } }, now),
    '2026-12-13T05:00:00.000Z',
    'a compatible legacy every-hours value converts to minutes',
  )
  assert.equal(
    nextRunAtFor({ intervalMinutes: 30 }, now),
    '2026-12-13T03:30:00.000Z',
  )
  assert.equal(
    nextRunAtFor({ intervalMinutes: 4320 }, now),
    '2026-12-16T03:00:00.000Z',
  )
  const daily = {
    schemaVersion: 1,
    enabled: true,
    schedule: { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' },
  }
  assert.equal(nextRunAtFor(daily, now), null)
  const migrated = normalizeWatchRules(daily, () => now)
  assert.equal(migrated.intervalMinutes, 0)
  assert.equal(migrated.enabled, false)
  assert.equal(migrated.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  assert.deepEqual(migrated.migrationNotice.previousSchedule, {
    kind: 'daily',
    time: '09:00',
    timeZone: 'Asia/Shanghai',
  })
})

test('the fixed grid advances from its previous slot and coalesces missed slots', () => {
  assert.equal(
    advanceFixedGrid('2026-12-13T03:00:00.000Z', 60, new Date('2026-12-13T03:00:00.000Z')),
    '2026-12-13T04:00:00.000Z',
  )
  assert.equal(
    advanceFixedGrid('2026-12-13T03:00:00.000Z', 60, new Date('2026-12-13T03:00:20.000Z')),
    '2026-12-13T04:00:00.000Z',
    'a late callback keeps the original grid',
  )
  assert.equal(
    advanceFixedGrid('2026-12-13T03:00:00.000Z', 60, new Date('2026-12-13T07:10:00.000Z')),
    '2026-12-13T08:00:00.000Z',
    'several missed hours collapse into the first future slot',
  )
  assert.equal(advanceFixedGrid('bad', 60, new Date()), null)
  assert.equal(advanceFixedGrid('2026-12-13T03:00:00.000Z', 0, new Date()), null)
})

test('setRules re-anchors only when the interval changes and start is idempotent', (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ intervalMinutes: 120 }),
  })
  const status = env.watch.start()
  assert.equal(status.enabled, true)
  assert.equal(status.autoRun, true)
  assert.equal(status.intervalMinutes, 120)
  assert.equal(status.running, false)
  assert.equal(status.manualRunning, false)
  assert.equal(status.nextRunAt, '2026-12-13T05:00:00.000Z')
  assert.equal(env.watch.start().nextRunAt, status.nextRunAt)

  const updated = env.watch.setRules({ intervalMinutes: 240 })
  assert.equal(updated.ok, true)
  assert.equal(updated.intervalChanged, true)
  assert.equal(updated.nextRunAt, '2026-12-13T07:00:00.000Z')
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T07:00:00.000Z')

  env.advance(10 * 60 * 1000)
  // Saving selection or caps is not a cadence edit: the 07:00 grid stays.
  const selectionOnly = env.watch.setRules({ maxPerRun: 7, folders: { '111': { autoNote: false } } })
  assert.equal(selectionOnly.ok, true)
  assert.equal(selectionOnly.intervalChanged, false)
  assert.equal(selectionOnly.nextRunAt, '2026-12-13T07:00:00.000Z')
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T07:00:00.000Z')

  // Explicitly resubmitting the same interval also leaves the plan alone.
  const sameInterval = env.watch.setRules({ intervalMinutes: 240 })
  assert.equal(sameInterval.intervalChanged, false)
  assert.equal(sameInterval.nextRunAt, '2026-12-13T07:00:00.000Z')

  env.watch.dispose()
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T07:00:00.000Z')
})

test('start catches up a missed grid once, five seconds later, then resumes the grid', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ intervalMinutes: 60 }),
    state: {
      ...watchState({ fav_3670210175: folderState([]) }),
      nextRunAt: '2026-12-13T02:00:00.000Z',
    },
  })
  env.saveFolder('3670210175', [NEW])
  env.watch.start()
  assert.equal(
    env.watch.catchUpScheduledAt,
    new Date(Date.parse(FIXED_NOW) + 5000).toISOString(),
  )
  await env.tick(5000)
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW])
  const state = env.readState()
  assert.equal(state.autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(state.nextRunAt, '2026-12-13T04:00:00.000Z')

  await env.tick(60 * 60 * 1000 - 5000)
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW], 'nothing new to note yet')
  assert.equal(env.readState().autoGridAt, '2026-12-13T05:00:00.000Z')
})



// ---------------------------------------------------------------------------
// Folder listing
// ---------------------------------------------------------------------------

test('listFolders and preview expose rule selection and refresh only on demand', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      mode: 'all',
      newFolderDefault: 'on',
      folders: { '111': { autoNote: true }, '222': { autoNote: false } },
    }),
    // Initialised on purpose: an uninitialised folder only plans a baseline, and
    // this test is about selection and counts (see the baseline tests above).
    state: watchState({
      fav_111: folderState([]),
      fav_222: folderState([]),
      fav_333: folderState([]),
    }),
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])
  env.saveFolder('333', [THIRD])

  const listing = await env.watch.listFolders({ refresh: false })
  assert.equal(listing.ok, true)
  assert.equal(env.syncCalls.length, 0)
  const byId = Object.fromEntries(listing.folders.map((row) => [row.sourceId, row]))
  assert.equal(byId['111'].selected, true)
  assert.equal(byId['222'].selected, false)
  assert.equal(byId['333'].selected, true)
  assert.equal(byId['111'].newCount, 1)

  const refreshed = await env.watch.listFolders({ refresh: true })
  assert.equal(refreshed.ok, true)
  assert.equal(env.syncCalls.length, 1)
  assert.equal(refreshed.refreshed, true)

  const preview = await env.watch.preview({ folderIds: ['111'] })
  assert.equal(preview.ok, true)
  assert.equal(preview.folders.length, 1)
  assert.equal(preview.folders[0].sourceId, '111')
  assert.equal(preview.totalNew, 1)
})

// ---------------------------------------------------------------------------
// Rules helpers
// ---------------------------------------------------------------------------

test('defaultWatchRules/defaultWatchState are fresh objects', () => {
  const first = defaultWatchRules()
  first.folders['111'] = { autoNote: true }
  assert.deepEqual(defaultWatchRules().folders, {})
  assert.deepEqual(defaultWatchState(), {
    schemaVersion: 2,
    folders: {},
    lastCycleAt: null,
    lastCycle: null,
    nextRunAt: null,
    lastReconcileAt: null,
    autoGridAt: null,
    autoScheduleMinutes: null,
    holdUntilAt: null,
  })
  const merged = applyWatchRulesPatch(
    defaultWatchRules(),
    { folders: { '111': { autoNote: true } } },
    () => new Date(FIXED_NOW),
  )
  assert.equal(merged.ok, true)
  assert.equal(merged.rules.updatedAt, FIXED_NOW)
})
// ---------------------------------------------------------------------------
// Stop codes (WATCH-01)
// ---------------------------------------------------------------------------

test('stop codes are recognised in every failure shape', () => {
  assert.equal(isRateLimit('HTTP_412'), true)
  assert.equal(isRateLimit('http_429'), true)
  assert.equal(isRateLimit('BILI_RATE_LIMITED'), true)
  assert.equal(isRateLimit('COOLDOWN'), true)
  assert.equal(isRateLimit('RATE_LIMITED'), true)
  assert.equal(isRateLimit('NO_SUBTITLE'), false)
  assert.equal(isAuthStop('AUTH_REQUIRED'), true)
  assert.equal(isAuthStop('BILI_AUTH_REQUIRED'), true)
  assert.equal(isAuthStop('HTTP_412'), false)

  // The raw code can sit at the top level, behind reason.code, or in the
  // per-node attempt summary (liveAttempt for demo results, attempts for the
  // fallback failures).
  assert.equal(stopCodeOf({ ok: false, code: 'HTTP_412' }), 'RATE_LIMITED')
  assert.equal(
    stopCodeOf({ ok: false, code: 'LIVE_EVIDENCE_UNAVAILABLE', reason: { code: 'RATE_LIMITED' } }),
    'RATE_LIMITED',
  )
  assert.equal(
    stopCodeOf({
      ok: false,
      code: 'LIVE_EVIDENCE_UNAVAILABLE',
      attempts: { nodes: { meta: { code: 'BILI_RATE_LIMITED' } } },
    }),
    'RATE_LIMITED',
  )
  assert.equal(
    stopCodeOf({
      ok: false,
      code: 'NO_SUBTITLE',
      liveAttempt: { nodes: { subtitles: { code: 'AUTH_REQUIRED' } } },
    }),
    'AUTH_REQUIRED',
  )
  assert.equal(stopCodeOf({ ok: false, code: 'NO_SUBTITLE' }), null)
  assert.equal(stopCodeOf({ ok: true }), null)
  assert.equal(stopCodeOf(null), null)

  // The wait hint may be milliseconds, an epoch stamp or plain seconds.
  const now = Date.parse('2026-12-13T03:00:00.000Z')
  assert.equal(stopDelayMs({ retryAfterMs: 90_000 }, now), 90_000)
  assert.equal(stopDelayMs({ cooldownUntil: now + 120_000 }, now), 120_000)
  assert.equal(stopDelayMs({ retryAfter: 30 }, now), 30_000)
  assert.equal(stopDelayMs({ cooldownUntil: now - 5_000 }, now), 0)
  assert.equal(stopDelayMs({}, now), 0)
})

test('a 412 from the sync stops the cycle before the next folder and defers it', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      intervalMinutes: 60,
      folders: { '111': { autoNote: true }, '222': { autoNote: true } },
    }),
    sync: (input) =>
      input.folderId === 111
        ? { ok: false, code: 'HTTP_412', retryAfterMs: 2 * 60 * 60 * 1000, message: 'B站限流' }
        : { ok: true },
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])

  const result = await env.watch.runCycle({ manual: true, refresh: true })
  assert.equal(result.ok, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 111 }])
  assert.equal(result.stoppedBy, 'RATE_LIMITED')
  assert.equal(result.refreshed, true)
  assert.equal(env.runCalls.length, 0)
  // Two hours of requested wait beat the one-hour schedule.
  assert.equal(
    result.nextRunAt,
    new Date(Date.parse(FIXED_NOW) + 2 * 60 * 60 * 1000).toISOString(),
  )
  const state = env.readState()
  assert.equal(state.lastCycle.stoppedBy, 'RATE_LIMITED')
  assert.equal(state.nextRunAt, result.nextRunAt)
})

test('a configuration-wide editorial failure stops a poll cycle after the first video', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
    run: () => ({
      ok: false,
      code: 'EDITORIAL_MODEL_UNAVAILABLE',
      stage: 'synthesis',
      routeErrorCode: 'EDITORIAL_EFFORT_UNSUPPORTED',
      retryable: false,
      message: '成文写作模型当前不可用：模型不支持推理等级',
    }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])

  const result = await env.watch.runCycle({ manual: true, limit: 1 })
  assert.equal(result.ok, true)
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW], 'the same config error is not repeated for every remaining video')
  assert.equal(result.stoppedBy, 'EDITORIAL_MODEL_UNAVAILABLE')
  assert.equal(result.failed.length, 1)
  assert.equal(result.noted.length, 0)
  assert.equal(result.assessed.length, 0)
  assert.equal(result.failed[0].code, 'EDITORIAL_MODEL_UNAVAILABLE')
  const state = env.readState()
  assert.equal(state.folders.fav_3670210175.failures[NEW].code, 'EDITORIAL_MODEL_UNAVAILABLE')
  assert.equal(state.folders.fav_3670210175.failures[NEW].attempts, 1)
})

test('a stop without a schedule reports the hold without inventing a plan', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    sync: () => ({ ok: false, code: 'HTTP_429', retryAfterMs: 30 * 60 * 1000 }),
  })
  env.saveFolder('3670210175', [NEW])

  const result = await env.watch.runCycle({ manual: true, refresh: true })
  assert.equal(result.ok, true)
  assert.equal(result.stoppedBy, 'RATE_LIMITED')
  assert.equal(env.runCalls.length, 0)
  assert.equal(result.nextRunAt, new Date(Date.parse(FIXED_NOW) + 30 * 60 * 1000).toISOString())
})

test('a rate limit behind reason.code stops the cycle after the first BVID', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
    run: () => ({
      ok: false,
      code: 'LIVE_EVIDENCE_UNAVAILABLE',
      reason: { code: 'RATE_LIMITED', stage: 'meta' },
      message: 'live evidence was insufficient',
    }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])

  const result = await env.watch.runCycle({ manual: true, concurrency: 1 })
  assert.equal(result.ok, true)
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW])
  assert.equal(result.stoppedBy, 'RATE_LIMITED')
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].code, 'LIVE_EVIDENCE_UNAVAILABLE')
})

test('a rate limit behind liveAttempt.nodes stops the cycle too', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
    run: () => ({
      ok: false,
      code: 'LIVE_EVIDENCE_UNAVAILABLE',
      liveAttempt: { nodes: { meta: { ok: false, code: 'BILI_RATE_LIMITED' } } },
      message: 'live evidence was insufficient',
    }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])

  const result = await env.watch.runCycle({ manual: true, concurrency: 1 })
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW])
  assert.equal(result.stoppedBy, 'RATE_LIMITED')
})

test('a thrown 429 from the orchestrator stops the cycle', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
    run: () => {
      const error = new Error('too many requests')
      error.code = 'HTTP_429'
      throw error
    },
  })
  env.saveFolder('3670210175', [NEW, OTHER])

  const result = await env.watch.runCycle({ manual: true, concurrency: 1 })
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW])
  assert.equal(result.stoppedBy, 'RATE_LIMITED')
  assert.equal(result.failed[0].code, 'HTTP_429')
})

test('a targeted preview refresh stops on a 429 and reports stoppedBy', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '111': { autoNote: true }, '222': { autoNote: true } } }),
    sync: (input) =>
      input.folderId === 111 ? { ok: false, code: 'HTTP_429', message: '限流' } : { ok: true },
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])

  const preview = await env.watch.preview({ refresh: true, folderIds: ['111', '222'] })
  assert.equal(preview.ok, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 111 }])
  assert.equal(preview.stoppedBy, 'RATE_LIMITED')
  assert.equal(preview.syncErrors.length, 1)
  assert.equal(preview.syncErrors[0].code, 'HTTP_429')
})

// ---------------------------------------------------------------------------
// dryRun and the shared plan (WATCH-02)
// ---------------------------------------------------------------------------

test('dryRun never syncs unless refresh is explicit, and writes nothing either way', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({ fav_3670210175: folderState([]) }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])
  const stateBefore = fs.readFileSync(env.paths.watchStateFile, 'utf8')
  const rulesBefore = fs.readFileSync(env.paths.watchRulesFile, 'utf8')

  const quiet = await env.watch.runCycle({ dryRun: true, manual: true })
  assert.equal(quiet.ok, true)
  assert.equal(quiet.refreshed, false)
  assert.deepEqual(env.syncCalls, [], 'dryRun must not read the account')
  assert.deepEqual(quiet.planned.map((row) => row.bvid), [NEW, OTHER])
  assert.equal(quiet.warnings, undefined)
  assert.equal(fs.readFileSync(env.paths.watchStateFile, 'utf8'), stateBefore)
  assert.equal(fs.readFileSync(env.paths.watchRulesFile, 'utf8'), rulesBefore)
  assert.equal(env.runCalls.length, 0)

  const refreshed = await env.watch.runCycle({ dryRun: true, manual: true, refresh: true })
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.refreshed, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 3670210175 }])
  assert.equal(refreshed.warnings.length, 1)
  assert.equal(typeof refreshed.warnings[0], 'string')
  assert.equal(fs.readFileSync(env.paths.watchStateFile, 'utf8'), stateBefore)
})

test('the first preview and the run agree: a baseline is not a plan', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ intervalMinutes: 60, folders: { '3670210175': { autoNote: true } } }),
  })
  env.saveFolder('3670210175', [BVID, OTHER, THIRD])

  const preview = await env.watch.preview({})
  assert.equal(preview.ok, true)
  assert.equal(preview.totalNew, 0)
  assert.equal(preview.totalBaseline, 3)
  const row = preview.folders[0]
  assert.equal(row.newCount, 0)
  assert.equal(row.baselineCount, 3)
  assert.equal(row.backlog, 3)
  assert.equal(row.initializing, true)

  const result = await env.watch.runCycle({ manual: false })
  assert.equal(result.ok, true)
  assert.deepEqual(result.planned, [])
  assert.deepEqual(result.noted, [])
  assert.equal(result.baselineCount, 3)
  assert.deepEqual(
    result.baselineSkipped.map((entry) => entry.bvid).sort(),
    [BVID, OTHER, THIRD].sort(),
  )
  assert.equal(env.runCalls.length, 0)

  const after = await env.watch.preview({})
  assert.equal(after.totalNew, 0)
  assert.equal(after.totalBaseline, 0)
  assert.equal(after.folders[0].initializing, false)
  assert.equal(after.folders[0].baselineCount, 0)
  assert.equal(after.folders[0].backlog, 0)
})

test('a backfill preview plans real work and honours both caps', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      maxPerRun: 3,
      folders: { '111': { autoNote: true, maxPerRun: 2 }, '222': { autoNote: true } },
    }),
  })
  env.saveFolder('111', [NEW, OTHER, THIRD])
  env.saveFolder('222', [FOURTH])

  const auto = await env.watch.preview({})
  assert.equal(auto.totalNew, 0, 'both folders only need a baseline')
  assert.equal(auto.totalBaseline, 4)

  const backfill = await env.watch.preview({ mode: 'backfill' })
  assert.equal(backfill.mode, 'backfill')
  assert.equal(backfill.totalNew, 3)
  const first = backfill.folders.find((folder) => folder.sourceId === '111')
  const second = backfill.folders.find((folder) => folder.sourceId === '222')
  assert.equal(first.newCount, 2)
  assert.equal(first.backlog, 3)
  assert.equal(second.newCount, 1)

  const tight = await env.watch.preview({ mode: 'backfill', limit: 1 })
  assert.equal(tight.totalNew, 1)
  assert.equal(tight.folders.find((folder) => folder.sourceId === '111').newCount, 1)
  assert.equal(tight.folders.find((folder) => folder.sourceId === '222').newCount, 0)
})

// ---------------------------------------------------------------------------
// Dedupe and retry (WATCH-03)
// ---------------------------------------------------------------------------

test('a BVID that failed in one folder is retried in the next one', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '111': { autoNote: true }, '222': { autoNote: true } } }),
    state: watchState({ fav_111: folderState([]), fav_222: folderState([]) }),
    run: (_request, attempt) =>
      attempt === 1 ? { ok: false, code: 'NO_SUBTITLE', message: '没有字幕' } : liveNote(NEW),
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [NEW])

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW, NEW])
  assert.equal(result.failed.length, 1)
  assert.equal(result.noted.length, 1)
  assert.deepEqual(result.skipped, [])

  const state = env.readState()
  assert.equal(state.folders.fav_111.knownBvids.includes(NEW), false)
  assert.equal(state.folders.fav_111.failures[NEW].code, 'NO_SUBTITLE')
  assert.equal(state.folders.fav_222.knownBvids.includes(NEW), true)
  assert.equal(state.folders.fav_222.failures[NEW], undefined)
})

test('a BVID that keeps failing is recorded per folder, never marked seen', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '111': { autoNote: true }, '222': { autoNote: true } } }),
    state: watchState({ fav_111: folderState([]), fav_222: folderState([]) }),
    run: () => ({ ok: false, code: 'NO_SUBTITLE', message: '没有字幕' }),
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [NEW])

  const result = await env.watch.runCycle({ manual: true })
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW, NEW])
  assert.equal(result.failed.length, 2)
  assert.deepEqual(result.noted, [])
  const state = env.readState()
  assert.equal(state.folders.fav_111.knownBvids.includes(NEW), false)
  assert.equal(state.folders.fav_222.knownBvids.includes(NEW), false)
  assert.equal(state.folders.fav_111.failures[NEW].attempts, 1)
  assert.equal(state.folders.fav_222.failures[NEW].attempts, 1)
})

test('a failure without a usable nextRetryAt is retried instead of parked', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({
      fav_3670210175: folderState([], {
        failures: {
          [NEW]: { code: 'NO_SUBTITLE', attempts: 1, nextRetryAt: null },
          [OTHER]: { code: 'NO_SUBTITLE', attempts: 2, nextRetryAt: 'not-a-date' },
        },
      }),
    }),
  })
  env.saveFolder('3670210175', [NEW, OTHER])

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(result.ok, true)
  assert.deepEqual(env.runCalls.map((call) => call.request), [NEW, OTHER])
  assert.deepEqual(
    result.skipped.filter((row) => row.reason === 'RETRY_PENDING'),
    [],
  )
  assert.equal(result.noted.length, 2)
})

test('a valid future nextRetryAt still holds the retry back', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({ folders: { '3670210175': { autoNote: true } } }),
    state: watchState({
      fav_3670210175: folderState([], {
        failures: {
          [NEW]: {
            code: 'NO_SUBTITLE',
            attempts: 1,
            nextRetryAt: new Date(Date.parse(FIXED_NOW) + 60 * 60 * 1000).toISOString(),
          },
        },
      }),
    }),
  })
  env.saveFolder('3670210175', [NEW])

  const result = await env.watch.runCycle({ manual: true })
  assert.equal(env.runCalls.length, 0)
  assert.deepEqual(result.skipped, [
    { bvid: NEW, reason: 'RETRY_PENDING', sourceId: '3670210175' },
  ])
})

// ---------------------------------------------------------------------------
// Daily plan across DST and odd offsets (PIPE-03)
// ---------------------------------------------------------------------------

test('legacy daily plans are paused with a reset notice instead of becoming rolling intervals', () => {
  const now = new Date('2027-03-13T14:00:00.000Z')
  for (const schedule of [
    { kind: 'daily', time: '09:00', timeZone: 'America/New_York' },
    { kind: 'daily', time: '09:00', timeZone: 'Asia/Kathmandu' },
    { kind: 'daily', time: '02:15', timeZone: 'Australia/Lord_Howe' },
  ]) {
    assert.equal(nextRunAtFor({ enabled: true, schedule }, now), null)
    const rules = normalizeWatchRules({ schemaVersion: 1, enabled: true, schedule }, () => now)
    assert.equal(rules.intervalMinutes, 0)
    assert.deepEqual(rules.migrationNotice.previousSchedule, schedule)
    assert.equal(rules.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  }
})

test('preview, dryRun and the real automatic run agree on one plan', async (t) => {
  const env = makeEnv(t, {
    rules: watchRules({
      intervalMinutes: 60,
      maxPerRun: 3,
      folders: { '111': { autoNote: true, maxPerRun: 2 }, '222': { autoNote: true } },
    }),
    state: watchState({ fav_111: folderState([BVID]), fav_222: folderState([]) }),
  })
  env.saveFolder('111', [NEW, OTHER, THIRD])
  env.saveFolder('222', [NEW, FOURTH])

  const preview = await env.watch.preview({})
  const dry = await env.watch.runCycle({ dryRun: true, manual: true })
  const real = await env.watch.runCycle({ manual: false })

  assert.equal(preview.totalNew, 3)
  assert.equal(dry.planned.length, preview.totalNew)
  assert.equal(real.noted.length, preview.totalNew)
  assert.deepEqual(
    dry.planned.map((row) => row.bvid),
    real.noted.map((row) => row.bvid),
  )
  assert.equal(dry.refreshed, false)
  assert.equal(real.refreshed, false, 'ordinary runs only read the local index')
  // The same BVID in the second folder is skipped after it succeeded in the
  // first one, and that skip is visible in the real cycle only.
  assert.deepEqual(
    real.skipped.filter((row) => row.reason === 'DUPLICATE_IN_CYCLE'),
    [{ bvid: NEW, reason: 'DUPLICATE_IN_CYCLE', sourceId: '222' }],
  )
})
