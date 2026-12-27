/**
 * Per-folder automatic polling, conservative legacy migration, the fixed grid
 * scheduler, and manual immediate-run isolation. Fake timers and fake account/
 * orchestrator keep every case deterministic; the real store is used for note
 * and collection indexes.
 *
 * Run from plugin/:
 *   node --test --test-isolation=none "tests/watch-rules.test.mjs"
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import {
  advanceFixedGrid,
  applyWatchRulesPatch,
  createWatch,
  defaultWatchRules,
  defaultWatchState,
  normalizeWatchRules,
} from '../src/watch.js'

const BVID = 'BV1cZWu6ZENJ'
const NEW = 'BV1xx411c7mD'
const OTHER = 'BV1ab411c7mE'
const THIRD = 'BV1cd411c7mF'
const FOURTH = 'BV1ef411c7mG'
const FIXED_NOW = '2026-12-13T03:00:00.000Z'
const MINUTE = 60 * 1000

function rulesWith(overrides = {}) {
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

function stateWith(folders = {}, overrides = {}) {
  return { ...defaultWatchState(), ...overrides, folders }
}

function noteResult(request) {
  return {
    ok: true,
    mode: 'live',
    demo: false,
    noteId: 'note_' + request.slice(2, 12),
    notePath: '',
    card: { title: '笔记 ' + request },
    pending: [],
    quality: {},
  }
}

function makeEnv(t, options = {}) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-watch-rules-'))
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }))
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
  const runCalls = []
  const warnings = []
  const timerJobs = []
  let timerId = 0
  let inTimer = false
  const env = {
    paths,
    store,
    syncCalls,
    runCalls,
    warnings,
    timerJobs,
    clock: () => clock,
    async settle(rounds = 24) {
      for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
    },
    saveFolder(sourceId, bvids, title = '夹 ' + sourceId) {
      return store.saveCollection({
        sourceId: Number(sourceId),
        title,
        entries: bvids.map((bvid) => ({ bvid, aid: 1, title: '视频 ' + bvid })),
        fetchedAt: new Date(clock).toISOString(),
        updatedAt: new Date(clock).toISOString(),
      })
    },
    readState() {
      return JSON.parse(fs.readFileSync(paths.watchStateFile, 'utf8'))
    },
    readRulesFile() {
      return JSON.parse(fs.readFileSync(paths.watchRulesFile, 'utf8'))
    },
    // Move the clock by milliseconds and fire due timers in chronological order
    // until none remain due. Resolves after queued microtasks had a chance to
    // start (or finish) an automatic cycle.
    async tick(milliseconds) {
      if (inTimer) throw new Error('tick must not be called from a timer callback')
      inTimer = true
      try {
        clock += milliseconds
        for (let guard = 0; guard < 40; guard += 1) {
          await env.settle()
          const due = timerJobs.filter((job) => !job.cleared && !job.fired && job.at <= clock).sort((a, b) => a.at - b.at || a.id - b.id)[0]
          if (!due) break
          due.fired = true
          due.fn()
        }
        await env.settle()
      } finally {
        inTimer = false
      }
    },
    async advance(milliseconds) {
      clock += milliseconds
      await env.settle()
    },
    activeTimers() {
      return timerJobs.filter((job) => !job.cleared && !job.fired)
    },
    dispose() {
      watch.dispose()
    },
  }
  const account = {
    async syncFavorites(input = {}) {
      syncCalls.push(input)
      return { ok: true }
    },
  }
  const orchestrator = {
    async run(request) {
      runCalls.push(request)
      const bvid = request?.request ?? request
      if (typeof options.run === 'function') return options.run(bvid, runCalls.length, env)
      return noteResult(bvid)
    },
  }
  const watch = createWatch({
    concurrency: options.concurrency,
    store,
    account,
    orchestrator,
    paths,
    config: options.config,
    now,
    sleep: async () => {},
    random: () => 0.5,
    setTimeout: (fn, delay) => {
      timerId += 1
      const job = { id: timerId, fn, at: clock + Math.max(0, Number(delay) || 0), cleared: false, fired: false }
      timerJobs.push(job)
      return job.id
    },
    clearTimeout: (id) => {
      const job = timerJobs.find((entry) => entry.id === id)
      if (job) job.cleared = true
    },
    logger: { warn: (message) => warnings.push(String(message)) },
  })
  t.after(() => watch.dispose())
  env.watch = watch
  return env
}

// ---------------------------------------------------------------------------
// Canonical rules
// ---------------------------------------------------------------------------

test('canonical intervals and caps validate, mirror, and deep-merge per folder', () => {
  const base = defaultWatchRules()
  const one = applyWatchRulesPatch(base, { intervalMinutes: 1 })
  assert.equal(one.ok, true)
  assert.equal(one.rules.intervalMinutes, 1)
  assert.equal(one.rules.enabled, true)
  assert.equal(one.rules.autoRun, true)
  assert.deepEqual(one.rules.schedule, { kind: 'every', minutes: 1 })
  assert.equal(one.rules.migrationNotice, null)

  const max = applyWatchRulesPatch(one.rules, { intervalMinutes: 4320 })
  assert.equal(max.ok, true)
  assert.equal(max.rules.intervalMinutes, 4320)
  assert.deepEqual(max.rules.schedule, { kind: 'every', minutes: 4320 })

  const off = applyWatchRulesPatch(max.rules, { intervalMinutes: 0 })
  assert.equal(off.ok, true)
  assert.equal(off.rules.intervalMinutes, 0)
  assert.equal(off.rules.enabled, false)
  assert.equal(off.rules.autoRun, false)
  assert.equal(off.rules.schedule, null)

  for (const value of [-1, 4321, 1.5, '30', true, null]) {
    if (value === null) continue
    const result = applyWatchRulesPatch(off.rules, { intervalMinutes: value })
    assert.equal(result.ok, false, 'rejects ' + String(value))
    assert.equal(result.code, 'INVALID_INTERVAL')
  }
  assert.equal(applyWatchRulesPatch(off.rules, { intervalMinutes: 30, autoRun: false }).ok, false)
  assert.equal(applyWatchRulesPatch(off.rules, { intervalMinutes: 0, enabled: true }).ok, false)
  assert.equal(applyWatchRulesPatch(off.rules, { autoRun: true }).code, 'INTERVAL_REQUIRED')
  assert.equal(
    applyWatchRulesPatch(off.rules, { intervalMinutes: 30, schedule: { kind: 'daily', time: '09:00' } }).ok,
    false,
  )
  assert.equal(applyWatchRulesPatch(off.rules, { autoRun: 'yes' }).ok, false)

  const on = applyWatchRulesPatch(off.rules, { intervalMinutes: 45 })
  const viaAutoRun = applyWatchRulesPatch(on.rules, { autoRun: false })
  assert.equal(viaAutoRun.ok, true)
  assert.equal(viaAutoRun.rules.intervalMinutes, 0)
  assert.equal(viaAutoRun.rules.schedule, null)

  assert.equal(defaultWatchRules().maxPerRun, 2)
  assert.equal(applyWatchRulesPatch(base, { maxPerRun: 1 }).ok, true)
  assert.equal(applyWatchRulesPatch(base, { maxPerRun: 99 }).ok, true)
  for (const bad of [0, 100, 2.5, '3']) {
    assert.equal(applyWatchRulesPatch(base, { maxPerRun: bad }).ok, false)
  }

  const partial = applyWatchRulesPatch(base, { folders: { '111': { maxPerRun: 99 } } })
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.rules.folders['111'], { autoNote: true, maxPerRun: 99 })
  const excluded = applyWatchRulesPatch(partial.rules, { folders: { '111': { autoNote: false } } })
  assert.deepEqual(excluded.rules.folders['111'], { autoNote: false, maxPerRun: 99 })
  const capOnly = applyWatchRulesPatch(excluded.rules, { folders: { '111': { maxPerRun: 7 } } })
  assert.deepEqual(capOnly.rules.folders['111'], { autoNote: false, maxPerRun: 7 })
  assert.equal(applyWatchRulesPatch(base, { folders: { '111': {} } }).ok, false)
  assert.equal(applyWatchRulesPatch(base, { folders: { '111': { maxPerRun: 100 } } }).ok, false)
  assert.equal(applyWatchRulesPatch(base, { folders: { '111': { autoNote: 'no' } } }).ok, false)
  assert.equal(applyWatchRulesPatch(base, { folders: { 'fav_111': { autoNote: true } } }).ok, false)
  assert.equal(applyWatchRulesPatch(base, { migrationNotice: {} }).ok, false)
})

test('legacy plans migrate conservatively and the reset notice survives restart', async (t) => {
  const converted = normalizeWatchRules(
    { schemaVersion: 1, enabled: true, schedule: { kind: 'every', hours: 2 } },
    () => new Date(FIXED_NOW),
  )
  assert.equal(converted.schemaVersion, 2)
  assert.equal(converted.intervalMinutes, 120)
  assert.equal(converted.enabled, true)
  assert.equal(converted.autoRun, true)
  assert.deepEqual(converted.schedule, { kind: 'every', minutes: 120 })
  assert.equal(converted.migrationNotice, null)

  assert.equal(
    normalizeWatchRules({ schemaVersion: 1, enabled: true, schedule: { kind: 'every', hours: 72 } }, () => new Date(FIXED_NOW)).intervalMinutes,
    4320,
  )
  assert.equal(
    normalizeWatchRules({ schemaVersion: 1, enabled: true, schedule: { kind: 'every', minutes: 30 } }, () => new Date(FIXED_NOW)).intervalMinutes,
    30,
  )

  const tooLong = normalizeWatchRules(
    { schemaVersion: 1, enabled: true, schedule: { kind: 'every', hours: 73 } },
    () => new Date(FIXED_NOW),
  )
  assert.equal(tooLong.enabled, false)
  assert.equal(tooLong.autoRun, false)
  assert.equal(tooLong.intervalMinutes, 0)
  assert.equal(tooLong.schedule, null)
  assert.equal(tooLong.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  assert.deepEqual(tooLong.migrationNotice.previousSchedule, { kind: 'every', hours: 73 })
  assert.equal(tooLong.migrationNotice.detectedAt, FIXED_NOW)
  assert.ok(tooLong.migrationNotice.message.length > 0)

  const dailySchedule = { kind: 'daily', time: '09:00', timeZone: 'Asia/Shanghai' }
  const daily = normalizeWatchRules(
    { schemaVersion: 1, enabled: true, schedule: dailySchedule },
    () => new Date(FIXED_NOW),
  )
  assert.equal(daily.intervalMinutes, 0)
  assert.equal(daily.enabled, false)
  assert.equal(daily.schedule, null)
  assert.deepEqual(daily.migrationNotice.previousSchedule, dailySchedule)

  const manualOff = normalizeWatchRules(
    { schemaVersion: 1, enabled: true, schedule: { kind: 'manual' } },
    () => new Date(FIXED_NOW),
  )
  assert.equal(manualOff.enabled, false)
  assert.equal(manualOff.intervalMinutes, 0)
  assert.equal(manualOff.migrationNotice, null)
  const disabledDaily = normalizeWatchRules(
    { schemaVersion: 1, enabled: false, schedule: dailySchedule },
    () => new Date(FIXED_NOW),
  )
  assert.equal(disabledDaily.intervalMinutes, 0)
  assert.equal(disabledDaily.migrationNotice, null)
  // Unsupported stored legacy plans are paused and preserved in the notice,
  // rather than silently discarded. Invalid patches are still rejected by the
  // setter before they can reach a file.
  for (const schedule of [
    { kind: 'weekly' },
    { kind: 'every', hours: 0 },
    { kind: 'every', hours: 169 },
    { kind: 'every', minutes: 4321 },
    { kind: 'daily', time: '25:00' },
  ]) {
    const unsupported = normalizeWatchRules({ schemaVersion: 1, enabled: true, schedule }, () => new Date(FIXED_NOW))
    assert.equal(unsupported.enabled, false)
    assert.equal(unsupported.intervalMinutes, 0)
    assert.deepEqual(unsupported.migrationNotice.previousSchedule, schedule)
    assert.equal(unsupported.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
    const disabled = normalizeWatchRules({ schemaVersion: 1, enabled: false, schedule }, () => new Date(FIXED_NOW))
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.migrationNotice, null)
  }
  assert.equal(normalizeWatchRules({ schemaVersion: 3, intervalMinutes: 0 }), null)
  assert.equal(applyWatchRulesPatch(defaultWatchRules(), { schedule: { kind: 'weekly' } }).ok, false)
  assert.equal(applyWatchRulesPatch(defaultWatchRules(), { schedule: { kind: 'every', hours: 169 } }).ok, false)

  // Reading a legacy v1 file migrates the one compatible entry and persists v2.
  const compatible = makeEnv(t, {
    rules: { schemaVersion: 1, enabled: true, schedule: { kind: 'every', hours: 2 }, folders: {} },
  })
  const rules = compatible.watch.getRules()
  assert.equal(rules.intervalMinutes, 120)
  assert.equal(rules.migrationNotice, null)
  const persisted = compatible.readRulesFile()
  assert.equal(persisted.schemaVersion, 2)
  assert.equal(persisted.intervalMinutes, 120)
  assert.equal(persisted.autoRun, true)
  const status = compatible.watch.start()
  assert.equal(status.nextRunAt, '2026-12-13T05:00:00.000Z')
  assert.equal(compatible.activeTimers().length, 1)
  assert.equal(compatible.syncCalls.length, 0)

  // An incompatible fixed-time plan is paused, noticed, and stays paused across
  // restarts until the user explicitly sets a new interval.
  const paused = makeEnv(t, {
    rules: { schemaVersion: 1, enabled: true, schedule: dailySchedule, folders: {} },
  })
  const first = paused.watch.getRules()
  assert.equal(first.enabled, false)
  assert.equal(first.intervalMinutes, 0)
  assert.equal(first.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  assert.equal(first.migrationNotice.detectedAt, FIXED_NOW)
  assert.deepEqual(first.migrationNotice.previousSchedule, dailySchedule)
  const persistedPaused = paused.readRulesFile()
  assert.equal(persistedPaused.schemaVersion, 2)
  assert.equal(persistedPaused.enabled, false)
  assert.equal(persistedPaused.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  const pausedStatus = paused.watch.start()
  assert.equal(pausedStatus.enabled, false)
  assert.equal(pausedStatus.autoRun, false)
  assert.equal(pausedStatus.intervalMinutes, 0)
  assert.equal(pausedStatus.nextRunAt, null)
  assert.deepEqual(pausedStatus.migrationNotice.previousSchedule, dailySchedule)
  assert.equal(pausedStatus.rules.migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  assert.equal(paused.readState().autoGridAt, null)
  assert.equal(paused.activeTimers().length, 0)
  assert.equal(paused.watch.setRules({ folders: { '111': { autoNote: true } } }).rules.enabled, false)
  assert.equal(paused.watch.getStatus().migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')

  paused.watch.dispose()
  const reopened = createWatch({
    store: paused.store,
    account: { async syncFavorites() { return { ok: true } } },
    orchestrator: { async run() { return noteResult(BVID) } },
    paths: paused.paths,
    now: () => new Date(FIXED_NOW),
  })
  t.after(() => reopened.dispose())
  assert.equal(reopened.getRules().migrationNotice.code, 'WATCH_OLD_SCHEDULE_REQUIRES_RESET')
  assert.equal(reopened.start().nextRunAt, null)
  const reset = reopened.setRules({ intervalMinutes: 30 })
  assert.equal(reset.ok, true)
  assert.equal(reset.intervalChanged, true)
  assert.equal(reset.rules.enabled, true)
  assert.equal(reset.rules.intervalMinutes, 30)
  assert.equal(reset.rules.migrationNotice, null)
  assert.equal(reset.nextRunAt, '2026-12-13T03:30:00.000Z')
  assert.equal(reopened.getStatus().migrationNotice, null)
  assert.equal(paused.readRulesFile().migrationNotice, null)
})

// ---------------------------------------------------------------------------
// Selection, baseline, and immediate manual runs
// ---------------------------------------------------------------------------

test('manual preview and manual run ignore opt-out, caps, retry gates, and baseline', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 60, maxPerRun: 1, folders: { '111': { autoNote: false } } }),
  })
  env.saveFolder('111', [NEW])

  const autoPreview = await env.watch.preview({})
  assert.equal(autoPreview.manual, false)
  assert.equal(autoPreview.totalNew, 0)
  assert.equal(autoPreview.totalBaseline, 0)
  assert.equal(autoPreview.folders[0].selected, false)
  assert.equal(autoPreview.folders[0].newCount, 0)
  assert.deepEqual(env.syncCalls, [])

  const manualPreview = await env.watch.preview({ manual: true })
  assert.equal(manualPreview.ok, true)
  assert.equal(manualPreview.manual, true)
  assert.equal(manualPreview.enabled, true)
  assert.equal(manualPreview.intervalMinutes, 60)
  assert.deepEqual(manualPreview.rules, env.watch.getRules())
  assert.equal(manualPreview.totalNew, 1)
  assert.equal(manualPreview.totalBaseline, 0)
  assert.equal(manualPreview.folders[0].selected, true)
  assert.equal(manualPreview.folders[0].initializing, true)
  assert.equal(manualPreview.folders[0].baselineCount, 0)
  assert.equal(manualPreview.folders[0].newCount, 1)

  const dry = await env.watch.runCycle({ manual: true, dryRun: true })
  assert.equal(dry.manual, true)
  assert.equal(dry.totalNew, undefined)
  assert.deepEqual(dry.planned.map((row) => row.bvid), [NEW])
  assert.equal(env.runCalls.length, 0)
  assert.equal(fs.existsSync(env.paths.watchStateFile), false, 'manual dryRun writes no state file at all')

  const manual = await env.watch.runCycle({ manual: true })
  assert.equal(manual.ok, true)
  assert.equal(manual.manual, true)
  assert.equal(manual.intervalMinutes, 60)
  assert.equal(manual.migrationNotice, null)
  assert.equal(manual.enabled, true)
  assert.equal(manual.rules.maxPerRun, 1)
  assert.deepEqual(manual.noted.map((row) => row.bvid), [NEW])
  assert.deepEqual(env.syncCalls, [], 'ordinary manual run reads only local indexes')
  const state = env.readState()
  assert.equal(state.folders.fav_111.initialized, false, 'manual does not initialize the automatic baseline')
  assert.ok(state.folders.fav_111.knownBvids.includes(NEW))
  assert.equal(state.autoGridAt, null)

  const auto = await env.watch.runCycle({ manual: false })
  assert.equal(auto.ok, true)
  assert.deepEqual(auto.noted, [])
  assert.equal(env.runCalls.length, 1)
  assert.equal(env.readState().folders.fav_111.initialized, false, 'opt-out folder stays untouched by automatic cycles')

  const invalidLimit = await env.watch.preview({ manual: true, limit: 100 })
  assert.equal(invalidLimit.ok, false)
  assert.equal(invalidLimit.code, 'INVALID_LIMIT')
  assert.equal((await env.watch.preview({ manual: true, limit: 99 })).ok, true)
  const deniedLimit = await env.watch.runCycle({ manual: true, limit: 101 })
  assert.equal(deniedLimit.ok, false)
  assert.equal(deniedLimit.code, 'INVALID_LIMIT')
})

test('a first manual run leaves the first automatic contact as a baseline-only snapshot', async (t) => {
  const env = makeEnv(t, { rules: rulesWith({ intervalMinutes: 30 }) })
  env.saveFolder('111', [NEW])

  const before = await env.watch.preview({})
  assert.equal(before.totalBaseline, 1)
  assert.equal(before.totalNew, 0)
  const manualPreview = await env.watch.preview({ manual: true })
  assert.equal(manualPreview.totalBaseline, 0)
  assert.equal(manualPreview.totalNew, 1)
  assert.equal(manualPreview.folders[0].initializing, true)

  const manual = await env.watch.runCycle({ manual: true })
  assert.deepEqual(manual.noted.map((row) => row.bvid), [NEW])
  assert.equal(env.runCalls.length, 1)
  assert.equal(env.readState().folders.fav_111.initialized, false)
  assert.equal(env.readState().folders.fav_111.lastResult.noted, 1)

  // Another entry arrives before the first automatic tick. That tick still only
  // records the snapshot, even though one entry already has a manual note.
  env.saveFolder('111', [NEW, OTHER])
  const automaticPreview = await env.watch.preview({})
  assert.equal(automaticPreview.totalNew, 0)
  assert.equal(automaticPreview.totalBaseline, 2)
  assert.equal(automaticPreview.folders[0].newCount, 0)
  assert.equal(automaticPreview.folders[0].baselineCount, 2)
  const automatic = await env.watch.runCycle({ manual: false })
  assert.equal(automatic.ok, true)
  assert.equal(automatic.baselineCount, 2)
  assert.deepEqual(automatic.noted, [])
  assert.equal(env.runCalls.length, 1, 'baseline never generates notes')
  const state = env.readState()
  assert.equal(state.folders.fav_111.initialized, true)
  assert.deepEqual(state.folders.fav_111.knownBvids.slice().sort(), [NEW, OTHER].sort())

  env.saveFolder('111', [NEW, OTHER, THIRD])
  const after = await env.watch.runCycle({ manual: false })
  assert.deepEqual(after.noted.map((row) => row.bvid), [THIRD])
  assert.deepEqual(env.runCalls.map((request) => request.request), [NEW, THIRD])
})

test('manual execution keeps per-run caps, dedupe, and retry backoff', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({
      intervalMinutes: 60,
      maxPerRun: 10,
      folders: { '111': { autoNote: false, maxPerRun: 2 }, '222': { autoNote: false, maxPerRun: 2 } },
    }),
    state: stateWith({ fav_111: folderState([], { initialized: false }), fav_222: folderState([], { initialized: false }) }, { autoGridAt: null }),
    run: (request) => request === OTHER
      ? { ok: false, code: 'NO_SUBTITLE', message: 'no subtitle' }
      : noteResult(request),
  })
  env.saveFolder('111', [NEW, OTHER, THIRD])
  env.saveFolder('222', [NEW, FOURTH])

  const first = await env.watch.runCycle({ manual: true, limit: 2, folderIds: ['111', '222'], mode: 'backfill', concurrency: 1 })
  assert.equal(first.ok, true)
  assert.deepEqual(first.noted.map((row) => row.bvid), [NEW, THIRD], 'the failed attempt does not count as a generated note against the cap')
  assert.deepEqual(first.failed.map((row) => row.bvid), [OTHER])
  assert.equal(first.skipped.filter((row) => row.reason === 'LIMIT').length, 1, 'the global/folder budget stops FOURTH')
  assert.equal(first.skipped.filter((row) => row.reason === 'DUPLICATE_IN_CYCLE').length, 1, 'the duplicate NEW in folder 222 never runs twice')
  assert.equal(env.readState().folders.fav_111.initialized, false)
  assert.equal(env.readState().folders.fav_222.initialized, false)

  env.saveFolder('111', [NEW, OTHER, THIRD])
  const second = await env.watch.runCycle({ manual: true, folderIds: ['111', '222'], concurrency: 1 })
  assert.deepEqual(second.noted.map((row) => row.bvid), [FOURTH])
  assert.deepEqual(second.failed, [], 'OTHER is still inside retry backoff')
  assert.deepEqual(second.skipped, [{ bvid: OTHER, reason: 'RETRY_PENDING', sourceId: '111' }])
})

// ---------------------------------------------------------------------------
// Automatic fixed grid, coalescing, holds
// ---------------------------------------------------------------------------

test('automatic ticks baseline once, generate only new entries, and keep a fixed grid', async (t) => {
  const env = makeEnv(t, { rules: rulesWith({ intervalMinutes: 30 }) })
  env.saveFolder('111', [BVID])
  const started = env.watch.start()
  assert.equal(started.nextRunAt, '2026-12-13T03:30:00.000Z')
  assert.equal(started.autoGridAt, '2026-12-13T03:30:00.000Z')
  assert.equal(started.intervalMinutes, 30)
  assert.equal(started.pendingAuto, false)
  assert.equal(env.activeTimers().length, 1)
  assert.equal(env.activeTimers()[0].at, Date.parse('2026-12-13T03:30:00.000Z'))

  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 0, 'first automatic contact is baseline only')
  assert.equal(env.syncCalls.length, 0)
  let state = env.readState()
  assert.equal(state.folders.fav_111.initialized, true)
  assert.deepEqual(state.folders.fav_111.knownBvids, [BVID])
  assert.equal(state.autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(state.nextRunAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T04:00:00.000Z')

  env.saveFolder('111', [BVID, NEW])
  await env.tick(29 * MINUTE)
  assert.equal(env.runCalls.length, 0, 'grid ticks are exact, not early')
  await env.tick(1 * MINUTE)
  assert.deepEqual(env.runCalls, [{ request: NEW, allowDemo: false, explicitRunRerun: false, trigger: 'watch' }])
  state = env.readState()
  assert.equal(state.folders.fav_111.lastResult.noted, 1)
  assert.equal(state.autoGridAt, '2026-12-13T04:30:00.000Z')
  assert.equal(state.nextRunAt, '2026-12-13T04:30:00.000Z')
  assert.equal(env.syncCalls.length, 0)

  // A clean manual run does not move the grid or the next automatic attempt.
  await env.advance(5 * MINUTE)
  const manual = await env.watch.runCycle({ manual: true })
  assert.equal(manual.ok, true)
  assert.equal(manual.nextRunAt, '2026-12-13T04:30:00.000Z')
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T04:30:00.000Z')
  assert.equal(env.readState().autoGridAt, '2026-12-13T04:30:00.000Z')
  assert.equal(env.activeTimers().length, 1)
  assert.equal(env.activeTimers()[0].at, Date.parse('2026-12-13T04:30:00.000Z'))
})

test('turning automatic polling off clears timers and pending work; manual still runs', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 30, maxPerRun: 1 }),
    state: stateWith({ fav_111: folderState() }),
  })
  env.saveFolder('111', [NEW, OTHER])
  env.watch.start()
  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 1)
  assert.equal(env.readState().autoGridAt, '2026-12-13T04:00:00.000Z')

  const off = env.watch.setRules({ intervalMinutes: 0 })
  assert.equal(off.ok, true)
  assert.equal(off.intervalChanged, true)
  assert.equal(off.nextRunAt, null)
  let state = env.readState()
  assert.equal(state.autoGridAt, null)
  assert.equal(state.autoScheduleMinutes, 0)
  assert.equal(state.nextRunAt, null)
  assert.equal(env.activeTimers().length, 0)
  let status = env.watch.getStatus()
  assert.equal(status.enabled, false)
  assert.equal(status.autoRun, false)
  assert.equal(status.nextRunAt, null)
  assert.equal(status.pendingAuto, false)
  assert.equal(status.rules.schedule, null)

  // A manual immediate action is still available and never re-arms the timer.
  const manual = await env.watch.runCycle({ manual: true })
  assert.deepEqual(manual.noted.map((row) => row.bvid), [OTHER])
  assert.equal(manual.enabled, false)
  assert.equal(manual.intervalMinutes, 0)
  assert.equal(manual.nextRunAt, null)
  assert.equal(env.activeTimers().length, 0)
  assert.equal(env.readState().autoGridAt, null)

  env.saveFolder('111', [NEW, OTHER, THIRD])
  await env.tick(180 * MINUTE)
  assert.equal(env.runCalls.length, 2, 'no automatic cycle while off')

  const onAgain = env.watch.setRules({ intervalMinutes: 1 })
  assert.equal(onAgain.ok, true)
  assert.equal(onAgain.intervalChanged, true)
  assert.equal(onAgain.nextRunAt, new Date(env.clock() + MINUTE).toISOString())
  status = env.watch.getStatus()
  assert.equal(status.enabled, true)
  assert.equal(status.pendingAuto, false)
  await env.tick(MINUTE)
  assert.deepEqual(env.runCalls.map((entry) => entry.request), [NEW, OTHER, THIRD])
  assert.equal(env.readState().autoGridAt, new Date(env.clock() + MINUTE).toISOString())
})

test('a tick during a manual run queues one automatic cycle and status names both kinds', async (t) => {
  let releaseManual
  let releaseQueued
  const gate = new Promise((resolve) => { releaseManual = resolve })
  const queuedGate = new Promise((resolve) => { releaseQueued = resolve })
  const long = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 30, maxPerRun: 1 }),
    state: stateWith({ fav_111: folderState() }),
    run: async (request) => {
      if (request === NEW) {
        await gate
      } else if (request === OTHER) {
        await queuedGate
      }
      return noteResult(request)
    },
  })
  long.saveFolder('111', [NEW, OTHER])
  const started = long.watch.start()
  assert.equal(started.autoRun, true)
  await long.advance(30 * MINUTE)
  assert.equal(long.watch.getStatus().pendingAuto, false)

  const manualPromise = long.watch.runCycle({ manual: true, limit: 1 })
  await long.settle()
  assert.equal(long.runCalls.length, 1)
  let status = long.watch.getStatus()
  assert.equal(status.running, true)
  assert.equal(status.manualRunning, true)
  assert.equal(status.autoRunning, false)
  assert.equal(status.pendingAuto, false)

  // The automatic grid is due while the manual run is still waiting.
  await long.tick(0)
  status = long.watch.getStatus()
  assert.equal(status.running, true)
  assert.equal(status.manualRunning, true)
  assert.equal(status.autoRunning, false)
  assert.equal(status.pendingAuto, true)
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z', 'the grid advances at tick time')
  assert.equal(long.readState().autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(long.runCalls.length, 1, 'never a concurrent manual + automatic run')

  releaseManual()
  await manualPromise
  await long.settle()
  assert.equal(long.runCalls.length, 2, 'exactly one coalesced automatic cycle starts')
  status = long.watch.getStatus()
  assert.equal(status.running, true)
  assert.equal(status.autoRunning, true)
  assert.equal(status.manualRunning, false)
  assert.equal(status.pendingAuto, false)
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z')

  releaseQueued()
  await long.settle()
  status = long.watch.getStatus()
  assert.equal(status.running, false)
  assert.equal(status.autoRunning, false)
  assert.equal(status.manualRunning, false)
  assert.equal(status.pendingAuto, false)
  assert.deepEqual(long.runCalls.map((entry) => entry.request), [NEW, OTHER])
  assert.equal(long.readState().autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(long.readState().nextRunAt, '2026-12-13T04:00:00.000Z')
  assert.equal(long.syncCalls.length, 0)
})

test('several ticks during one long automatic cycle coalesce at most one pending cycle and never shift the grid', async (t) => {
  const env = makeEnv(t, {
    concurrency: 1,
    rules: rulesWith({ intervalMinutes: 15, maxPerRun: 2 }),
    state: stateWith({ fav_111: folderState() }),
    run: async (request, count) => {
      if (count === 1) await firstGate
      return noteResult(request)
    },
  })
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  env.saveFolder('111', [NEW, OTHER, THIRD, FOURTH])
  const started = env.watch.start()
  assert.equal(started.nextRunAt, '2026-12-13T03:15:00.000Z')

  await env.tick(15 * MINUTE)
  assert.deepEqual(env.runCalls.map((entry) => entry.request), [NEW])
  let status = env.watch.getStatus()
  assert.equal(status.running, true)
  assert.equal(status.autoRunning, true)
  assert.equal(status.manualRunning, false)
  assert.equal(status.pendingAuto, false)
  assert.equal(status.nextRunAt, '2026-12-13T03:30:00.000Z')

  // Two missed ticks while NEW is still being generated. The first marks one
  // pending cycle; the second only advances the regular grid again.
  await env.tick(15 * MINUTE)
  status = env.watch.getStatus()
  assert.equal(status.running, true)
  assert.equal(status.autoRunning, true)
  assert.equal(status.pendingAuto, true)
  assert.equal(status.nextRunAt, '2026-12-13T03:45:00.000Z')
  await env.tick(15 * MINUTE)
  status = env.watch.getStatus()
  assert.equal(status.running, true)
  assert.equal(status.pendingAuto, true)
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.readState().autoGridAt, '2026-12-13T04:00:00.000Z')

  releaseFirst()
  await env.settle(60)
  // One coalesced extra cycle ran after the long one, spending the remaining
  // two entries. It did not start a second queued cycle or shift 04:00.
  assert.deepEqual(env.runCalls.map((entry) => entry.request), [NEW, OTHER, THIRD, FOURTH])
  status = env.watch.getStatus()
  assert.equal(status.running, false)
  assert.equal(status.autoRunning, false)
  assert.equal(status.pendingAuto, false)
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.readState().autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.readState().nextRunAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.syncCalls.length, 0)

  // The regular 04:00 tick still fires on time and moves to 04:15.
  await env.tick(15 * MINUTE)
  assert.equal(env.runCalls.length, 4, 'nothing new to process at the regular tick')
  status = env.watch.getStatus()
  assert.equal(status.running, false)
  assert.equal(status.pendingAuto, false)
  assert.equal(status.nextRunAt, '2026-12-13T04:15:00.000Z')
  assert.equal(env.readState().autoGridAt, '2026-12-13T04:15:00.000Z')
})

test('a queued automatic attempt delayed by a manual stop wakes at the hold deadline, before the next grid slot', async (t) => {
  let releaseManual
  const manualGate = new Promise((resolve) => { releaseManual = resolve })
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 30, maxPerRun: 1 }),
    state: stateWith({ fav_111: folderState() }),
    run: async (request, count) => {
      if (count === 1) {
        await manualGate
        return { ok: false, code: 'RATE_LIMITED', retryAfterMs: 10 * MINUTE }
      }
      return noteResult(request)
    },
  })
  env.saveFolder('111', [NEW, OTHER])
  env.watch.start()
  const manualPromise = env.watch.runCycle({ manual: true })
  await env.settle()
  assert.equal(env.runCalls.length, 1)

  // 03:30 ticks while the manual request is waiting: one pending automatic
  // attempt, grid moves to the next slot 04:00.
  await env.tick(30 * MINUTE)
  let status = env.watch.getStatus()
  assert.equal(status.manualRunning, true)
  assert.equal(status.pendingAuto, true)
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z')

  // The manual request then reports a 10-minute hold. The queued attempt is
  // already due, so it is scheduled for 03:40, while the grid remains 04:00.
  releaseManual()
  await manualPromise
  await env.settle()
  status = env.watch.getStatus()
  assert.equal(status.running, false)
  assert.equal(status.manualRunning, false)
  assert.equal(status.pendingAuto, true)
  assert.equal(status.nextRunAt, '2026-12-13T03:40:00.000Z')
  assert.equal(status.autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.activeTimers().length, 1)
  assert.equal(env.activeTimers()[0].at, Date.parse('2026-12-13T03:40:00.000Z'))
  assert.equal(env.runCalls.length, 1)

  await env.tick(10 * MINUTE)
  assert.deepEqual(env.runCalls.map((entry) => entry.request), [NEW, OTHER], 'queued attempt runs at the hold deadline; the rate-limited NEW stays in retry backoff')
  status = env.watch.getStatus()
  assert.equal(status.running, false)
  assert.equal(status.pendingAuto, false)
  assert.equal(status.autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z')
  assert.equal(env.readState().holdUntilAt, null)
  assert.equal(env.readState().folders.fav_111.lastResult.noted, 1)
})

test('a rate-limit hold delays the attempt without shifting the grid; only an interval edit resets it', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 30, maxPerRun: 1 }),
    state: stateWith({ fav_111: folderState() }),
    run: (request, count) => count === 1
      ? { ok: false, code: 'RATE_LIMITED', retryAfterMs: 90 * MINUTE }
      : noteResult(request),
  })
  env.saveFolder('111', [NEW, OTHER])
  env.watch.start()

  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 1)
  let state = env.readState()
  assert.equal(state.lastCycle.stoppedBy, 'RATE_LIMITED')
  assert.equal(state.autoGridAt, '2026-12-13T04:00:00.000Z', 'grid stays on its fixed 30-minute slots')
  assert.equal(state.holdUntilAt, '2026-12-13T05:00:00.000Z')
  assert.equal(state.nextRunAt, '2026-12-13T05:00:00.000Z', 'hold later than grid delays next attempt')
  assert.equal(env.activeTimers().length, 1)
  assert.equal(env.activeTimers()[0].at, Date.parse('2026-12-13T05:00:00.000Z'))
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T05:00:00.000Z')

  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 1, 'no attempt on the 04:00 grid inside the hold')
  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 1, 'no attempt on the 04:30 grid inside the hold')
  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 2, 'the hold deadline allows the next attempt')
  assert.deepEqual(env.runCalls.map((entry) => entry.request), [NEW, NEW], 'the failed entry is retried, not marked seen')
  state = env.readState()
  assert.equal(state.autoGridAt, '2026-12-13T05:30:00.000Z')
  assert.equal(state.nextRunAt, '2026-12-13T05:30:00.000Z')
  assert.equal(state.holdUntilAt, null)
})

test('manual success, selection saves, and the same interval keep an active cooldown', async (t) => {
  // A folder generation stop supplies the hold. A later manual success must
  // neither clear it nor move the grid; saving folders/caps or resubmitting the
  // same interval is not a cadence change either.
  let calls = 0
  const env = makeEnv(t, {
    concurrency: 1,
    rules: rulesWith({ intervalMinutes: 30 }),
    state: stateWith({ fav_111: folderState() }),
    run: (request) => {
      calls += 1
      return calls === 1
        ? { ok: false, code: 'RATE_LIMITED', retryAfterMs: 90 * MINUTE }
        : noteResult(request)
    },
  })
  env.saveFolder('111', [NEW, OTHER])
  env.watch.start()
  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 1)
  assert.equal(env.readState().holdUntilAt, '2026-12-13T05:00:00.000Z')

  const manual = await env.watch.runCycle({ manual: true, concurrency: 1 })
  assert.equal(manual.ok, true)
  assert.equal(manual.stoppedBy, null)
  assert.deepEqual(manual.noted.map((row) => row.bvid), [OTHER], 'NEW is still inside its recorded retry backoff')
  assert.equal(manual.nextRunAt, '2026-12-13T05:00:00.000Z')
  let state = env.readState()
  assert.equal(state.holdUntilAt, '2026-12-13T05:00:00.000Z')
  assert.equal(state.autoGridAt, '2026-12-13T04:00:00.000Z')

  const saved = env.watch.setRules({ maxPerRun: 5, folders: { '111': { autoNote: true } } })
  assert.equal(saved.ok, true)
  assert.equal(saved.intervalChanged, false)
  assert.equal(saved.nextRunAt, '2026-12-13T05:00:00.000Z')
  const same = env.watch.setRules({ intervalMinutes: 30 })
  assert.equal(same.ok, true)
  assert.equal(same.intervalChanged, false)
  assert.equal(same.nextRunAt, '2026-12-13T05:00:00.000Z')
  assert.equal(env.watch.getStatus().nextRunAt, '2026-12-13T05:00:00.000Z')

  await env.tick(MINUTE)
  assert.equal(env.activeTimers()[0].at, Date.parse('2026-12-13T05:00:00.000Z'), 'hold timer was not cleared by manual success or saves')

  // A real cadence change anchors now + new interval and drops the old cooldown.
  await env.advance(4 * MINUTE)
  const rebased = env.watch.setRules({ intervalMinutes: 60 })
  assert.equal(rebased.ok, true)
  assert.equal(rebased.intervalChanged, true)
  const expected = new Date(env.clock() + 60 * MINUTE).toISOString()
  assert.equal(rebased.nextRunAt, expected)
  state = env.readState()
  assert.equal(state.autoGridAt, expected)
  assert.equal(state.autoScheduleMinutes, 60)
  assert.equal(state.holdUntilAt, null)
  assert.equal(env.activeTimers().length, 1)
  assert.equal(env.activeTimers()[0].at, Date.parse(expected))
})

test('offline interval changes re-anchor on start while legacy future slots keep continuity', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 60 }),
    state: stateWith({ fav_111: folderState(), fav_222: folderState() }, {
      autoGridAt: '2026-12-13T03:20:00.000Z',
      autoScheduleMinutes: 30,
      nextRunAt: '2026-12-13T03:20:00.000Z',
    }),
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])
  const status = env.watch.start()
  assert.equal(status.intervalMinutes, 60)
  assert.equal(status.autoGridAt, '2026-12-13T04:00:00.000Z')
  assert.equal(status.nextRunAt, '2026-12-13T04:00:00.000Z')
  const state = env.readState()
  assert.equal(state.autoScheduleMinutes, 60)
  assert.equal(state.autoGridAt, '2026-12-13T04:00:00.000Z')
  await env.tick(20 * MINUTE)
  assert.equal(env.runCalls.length, 0, 'old 03:20 grid is discarded after offline cadence edit')
  await env.tick(40 * MINUTE)
  assert.deepEqual(env.runCalls.map((entry) => entry.request).sort(), [NEW, OTHER].sort())

  // A pre-v2 state only has nextRunAt. One future slot stays usable with the
  // now-compatible interval; nothing is run early and no catch-up is invented.
  const legacy = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 60 }),
    state: stateWith({ fav_111: folderState() }, {
      nextRunAt: '2026-12-13T03:20:00.000Z',
      autoGridAt: null,
      autoScheduleMinutes: null,
    }),
  })
  legacy.saveFolder('111', [NEW])
  const legacyStatus = legacy.watch.start()
  assert.equal(legacyStatus.nextRunAt, '2026-12-13T03:20:00.000Z')
  assert.equal(legacyStatus.autoGridAt, '2026-12-13T03:20:00.000Z')
  assert.equal(legacy.readState().autoScheduleMinutes, 60)
  await legacy.tick(20 * MINUTE)
  assert.deepEqual(legacy.runCalls.map((entry) => entry.request), [NEW])
  assert.equal(legacy.readState().autoGridAt, '2026-12-13T04:20:00.000Z', 'the preserved 03:20 slot advances by one 60-minute step')
})

// ---------------------------------------------------------------------------
// Account sync boundary
// ---------------------------------------------------------------------------

test('old reconcile config triggers no implicit sync; only explicit refresh reads the account', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 30, maxPerRun: 2 }),
    state: stateWith({ fav_111: folderState(), fav_222: folderState([]) }),
    config: { collections: { reconcileOnCycle: true, syncTtlMinutes: 1 } },
  })
  env.saveFolder('111', [NEW])
  env.saveFolder('222', [OTHER])
  env.watch.start()

  assert.equal((await env.watch.listFolders({})).ok, true)
  assert.equal((await env.watch.preview({})).ok, true)
  assert.equal((await env.watch.preview({ manual: true })).ok, true)
  assert.deepEqual(env.syncCalls, [])

  const manual = await env.watch.runCycle({ manual: true, limit: 1 })
  assert.equal(manual.refreshed, false)
  assert.equal(manual.noted.length, 1)
  assert.deepEqual(env.syncCalls, [], 'manual immediate run does not sync implicitly')

  await env.tick(30 * MINUTE)
  assert.equal(env.runCalls.length, 2, 'automatic tick generated the remaining local entry')
  assert.deepEqual(env.syncCalls, [], 'automatic polling reads only local indexes and never calls syncFavorites')

  env.saveFolder('111', [NEW, THIRD])
  env.saveFolder('222', [OTHER])
  const explicit = await env.watch.runCycle({ manual: true, refresh: true })
  assert.equal(explicit.refreshed, true)
  assert.deepEqual(env.syncCalls, [{ folderId: 111 }, { folderId: 222 }])
  assert.deepEqual(explicit.noted.map((row) => row.bvid), [THIRD])
})

test('per-folder rules follow sourceId across renames and new folders default on', async (t) => {
  const env = makeEnv(t, {
    rules: rulesWith({ intervalMinutes: 60, folders: { '111': { autoNote: false, maxPerRun: 3 } } }),
  })
  env.saveFolder('111', [NEW], '旧名字')
  env.saveFolder('222', [OTHER], '待改名')
  let listing = await env.watch.listFolders({})
  assert.equal(listing.enabled, true)
  assert.equal(listing.autoRun, true)
  assert.equal(listing.intervalMinutes, 60)
  assert.equal(listing.migrationNotice, null)
  let bySource = Object.fromEntries(listing.folders.map((row) => [row.sourceId, row]))
  assert.equal(bySource['111'].title, '旧名字')
  assert.equal(bySource['111'].autoNote, false)
  assert.equal(bySource['111'].selected, false)
  assert.equal(bySource['111'].maxPerRun, 3)
  assert.equal(bySource['222'].autoNote, true)
  assert.equal(bySource['222'].selected, true)

  env.saveFolder('111', [NEW], '新名字')
  env.saveFolder('222', [OTHER], '已改名')
  env.saveFolder('333', [THIRD], '刚发现')
  listing = await env.watch.listFolders({})
  bySource = Object.fromEntries(listing.folders.map((row) => [row.sourceId, row]))
  assert.equal(bySource['111'].title, '新名字')
  assert.equal(bySource['111'].autoNote, false)
  assert.equal(bySource['222'].title, '已改名')
  assert.equal(bySource['333'].title, '刚发现')
  assert.equal(bySource['333'].autoNote, true)
  assert.equal(bySource['333'].selected, true)
  assert.deepEqual(env.watch.getRules().folders, { '111': { autoNote: false, maxPerRun: 3 } })

  // 222 already had a baseline; the newly discovered 333 only records one.
  env.watch.setRules({ folders: { '222': { autoNote: true } } })
  const stateBefore = {
    ...defaultWatchState(),
    folders: {
      fav_111: folderState([NEW]),
      fav_222: { ...folderState([OTHER]), initialized: true, lastSyncAt: null, lastRunAt: null, lastResult: null, failures: {} },
    },
  }
  env.dispose()
  const second = makeEnv(t, {
    rules: env.readRulesFile(),
    state: stateBefore,
  })
  second.saveFolder('111', [NEW], '新名字')
  second.saveFolder('222', [OTHER, FOURTH], '已改名')
  second.saveFolder('333', [THIRD], '刚发现')
  const auto = await second.watch.runCycle({ manual: false })
  assert.equal(auto.ok, true)
  assert.equal(auto.baselineCount, 1, 'only the new folder snapshots its existing entries')
  assert.deepEqual(auto.noted.map((row) => row.bvid), [FOURTH], 'renamed 222 keeps its index and picks up new content')
  assert.deepEqual(second.runCalls.map((entry) => entry.request), [FOURTH], 'baseline folder produces no note')
  const after = await second.watch.preview({})
  assert.equal(after.totalNew, 0)
  assert.equal(after.folders.find((row) => row.sourceId === '333').baselineCount, 0)
  assert.equal(second.readState().folders.fav_333.initialized, true)
})

test('automatic backfill still initialises, unlike a manual backfill request', async (t) => {
  const env = makeEnv(t, { rules: rulesWith({ intervalMinutes: 30 }) })
  env.saveFolder('111', [NEW, OTHER])

  const manual = await env.watch.runCycle({ manual: true, mode: 'backfill', limit: 1 })
  assert.deepEqual(manual.noted.map((row) => row.bvid), [NEW])
  assert.equal(env.readState().folders.fav_111.initialized, false)
  env.saveFolder('111', [NEW, OTHER, THIRD])
  const preview = await env.watch.preview({ mode: 'backfill' })
  assert.equal(preview.folders[0].initializing, true)
  assert.equal(preview.totalNew, 2, 'OTHER and THIRD are both planned by automatic backfill')
  const auto = await env.watch.runCycle({ manual: false, mode: 'backfill' })
  assert.deepEqual(auto.noted.map((row) => row.bvid), [OTHER, THIRD])
  assert.equal(env.readState().folders.fav_111.initialized, true)
})

test('fixed-grid arithmetic is pure and rejects invalid intervals', () => {
  assert.equal(
    advanceFixedGrid('2026-12-13T03:00:00.000Z', 15, new Date('2026-12-13T03:00:00.000Z')),
    '2026-12-13T03:15:00.000Z',
  )
  assert.equal(
    advanceFixedGrid('2026-12-13T03:00:00.000Z', 15, new Date('2026-12-13T03:44:59.000Z')),
    '2026-12-13T03:45:00.000Z',
  )
  assert.equal(
    advanceFixedGrid('2026-12-13T03:00:00.000Z', 15, new Date('2026-12-13T03:45:00.000Z')),
    '2026-12-13T04:00:00.000Z',
  )
  assert.equal(advanceFixedGrid('2026-12-13T03:00:00.000Z', 0, new Date()), null)
  assert.equal(advanceFixedGrid('2026-12-13T03:00:00.000Z', 4321, new Date()), null)
  assert.equal(advanceFixedGrid('not-a-date', 15, new Date()), null)
})
