/**
 * Auto-sync scheduler tests: fake clock, fake timers and fake runners only.
 * No Bilibili request or real account is involved.
 *
 * Run from plugin/:
 *   node --test --test-isolation=none "tests/collection-autosync.test.mjs"
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  AUTO_SYNC_BACKOFF_CAP_MS,
  AUTO_SYNC_DEFAULT_MINUTES,
  AUTO_SYNC_MAX_MINUTES,
  COLLECTION_AUTOSYNC_STATE_FILE,
  classifyAutoSyncResult,
  createCollectionAutoSync,
  isValidAutoSyncMinutes,
  migrateCollectionsConfig,
  normalizeAutoSyncMinutes,
  parseAutoSyncMinutes,
} from '../src/collection-autosync.js'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const T0 = Date.parse('2026-12-13T03:00:00.000Z')
const iso = (milliseconds) => new Date(milliseconds).toISOString()
const at = (minutes) => T0 + minutes * MIN

async function flush(turns = 24) {
  for (let index = 0; index < turns; index += 1) await Promise.resolve()
}

/** A deterministic wall clock plus an ordered fake timer queue. */
function createClock(start = T0) {
  let current = start
  let sequence = 0
  const timers = new Map()
  return {
    now: () => current,
    setTimeout(fn, delay) {
      const id = ++sequence
      timers.set(id, { fn, due: current + Math.max(0, Number(delay) || 0) })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    pending() {
      return [...timers.values()].map((entry) => entry.due).sort((a, b) => a - b)
    },
    async advance(milliseconds) {
      const target = current + milliseconds
      for (;;) {
        let chosen = null
        for (const [id, entry] of timers) {
          if (entry.due > target) continue
          if (
            chosen === null ||
            entry.due < chosen.entry.due ||
            (entry.due === chosen.entry.due && id < chosen.id)
          ) {
            chosen = { id, entry }
          }
        }
        if (!chosen) break
        timers.delete(chosen.id)
        current = chosen.entry.due
        chosen.entry.fn()
        await flush()
      }
      if (target > current) current = target
      await flush()
    },
  }
}

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-autosync-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** A runner whose answer can be controlled, modelling a single-flight gate. */
function createGatedRunner() {
  let current = null
  let starts = 0
  const calls = []
  function runner(context = {}) {
    calls.push({ ...context })
    if (!current) {
      starts += 1
      let resolve
      let reject
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      current = { promise, resolve, reject }
    }
    return current.promise
  }
  runner.calls = calls
  runner.starts = () => starts
  runner.resolve = async (value) => {
    const done = current
    current = null
    done.resolve(value)
    await flush(40)
  }
  runner.reject = async (error) => {
    const done = current
    current = null
    done.reject(error)
    await flush(40)
  }
  return runner
}

/** A runner returning queued answers in order (the last answer repeats). */
function createQueuedRunner(results = [{ ok: true }], log = []) {
  let index = 0
  const runner = (context = {}) => {
    log.push({ ...context })
    const item = results[Math.min(index, results.length - 1)]
    index += 1
    if (item instanceof Error) return Promise.reject(item)
    return Promise.resolve(item)
  }
  runner.count = () => index
  return runner
}

function makeScheduler({ t, clock = createClock(), stateFile, interval = 30, collections, account, runner, getAccount }) {
  const file = stateFile ?? path.join(tempDir(t), COLLECTION_AUTOSYNC_STATE_FILE)
  const scheduler = createCollectionAutoSync({
    stateFile: file,
    collections: collections ?? { autoSyncMinutes: interval },
    account: account === undefined ? { mid: 1001, authenticated: true } : account,
    syncFavorites: runner ?? createQueuedRunner(),
    getAccount,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  return { scheduler, clock, stateFile: file }
}

// ---------------------------------------------------------------------------
// Migration and validation
// ---------------------------------------------------------------------------

test('minutes validation, defaults and canonical migration preserve unrelated settings', () => {
  assert.equal(AUTO_SYNC_DEFAULT_MINUTES, 30)
  assert.equal(AUTO_SYNC_MAX_MINUTES, 4320)
  assert.equal(parseAutoSyncMinutes(0), 0)
  assert.equal(parseAutoSyncMinutes(1), 1)
  assert.equal(parseAutoSyncMinutes(4320), 4320)
  assert.equal(parseAutoSyncMinutes('30'), 30)
  for (const invalid of [-1, 4321, 1.5, '1.5', '', null, undefined, true, NaN, Infinity, '30m']) {
    assert.equal(parseAutoSyncMinutes(invalid), null, String(invalid))
    assert.equal(isValidAutoSyncMinutes(invalid), false, String(invalid))
  }
  assert.equal(isValidAutoSyncMinutes(0), true)
  assert.equal(isValidAutoSyncMinutes(4320), true)
  assert.equal(normalizeAutoSyncMinutes('oops'), 30)
  assert.equal(normalizeAutoSyncMinutes(5000, 0), 0)

  const fresh = migrateCollectionsConfig({})
  assert.equal(fresh.autoSyncMinutes, 30)
  assert.deepEqual(fresh.collections, { autoSyncMinutes: 30 })
  assert.equal(fresh.source, 'default')
  assert.equal(fresh.changed, true)

  const explicit = migrateCollectionsConfig({
    collections: { autoSyncMinutes: 60, syncMaxAgeMinutes: 90, reconcileOnCycle: false, mode: 'keep' },
    other: 'untouched',
  })
  assert.equal(explicit.autoSyncMinutes, 60)
  assert.deepEqual(explicit.collections, { mode: 'keep', autoSyncMinutes: 60 })
  assert.equal(explicit.source, 'explicit')
  assert.equal(explicit.migrated, false)

  // An explicitly disabled legacy reconcile wins over its old TTL.
  const optedOut = migrateCollectionsConfig({ syncMaxAgeMinutes: 75, reconcileOnCycle: false })
  assert.equal(optedOut.autoSyncMinutes, 0)
  assert.equal(optedOut.source, 'legacy-disabled')
  assert.deepEqual(optedOut.collections, { autoSyncMinutes: 0 })

  const legacy = migrateCollectionsConfig({ syncMaxAgeMinutes: 45, reconcileOnCycle: true, keep: 1 })
  assert.equal(legacy.autoSyncMinutes, 45)
  assert.equal(legacy.source, 'legacy-age')
  assert.deepEqual(legacy.collections, { keep: 1, autoSyncMinutes: 45 })

  assert.equal(migrateCollectionsConfig({ reconcileOnCycle: true }).autoSyncMinutes, 30)
  assert.equal(migrateCollectionsConfig({ syncMaxAgeMinutes: 0 }).autoSyncMinutes, 1)
  assert.equal(migrateCollectionsConfig({ syncMaxAgeMinutes: -50 }).autoSyncMinutes, 1)
  assert.equal(migrateCollectionsConfig({ syncMaxAgeMinutes: 1.9 }).autoSyncMinutes, 1)
  assert.equal(migrateCollectionsConfig({ syncMaxAgeMinutes: 99999 }).autoSyncMinutes, 4320)
  assert.equal(migrateCollectionsConfig({ syncMaxAgeMinutes: 'oops' }).autoSyncMinutes, 30)
  assert.equal(migrateCollectionsConfig({ syncMaxAgeMinutes: undefined }).autoSyncMinutes, 30)

  // The new field wins; an invalid explicit new value must not revive old fields.
  assert.equal(migrateCollectionsConfig({ autoSyncMinutes: 0, syncMaxAgeMinutes: 90 }).autoSyncMinutes, 0)
  assert.equal(migrateCollectionsConfig({ autoSyncMinutes: 4320, syncMaxAgeMinutes: 90 }).autoSyncMinutes, 4320)
  const invalidNew = migrateCollectionsConfig({ autoSyncMinutes: 5000, syncMaxAgeMinutes: 90 })
  assert.equal(invalidNew.autoSyncMinutes, 30)
  assert.equal(invalidNew.source, 'explicit-invalid')
  assert.deepEqual(invalidNew.collections, { autoSyncMinutes: 30 })
})

test('classification uses shared auth/rate-limit codes and never error text', () => {
  assert.deepEqual(classifyAutoSyncResult({ ok: true }, null), { kind: 'success', code: null })
  assert.equal(classifyAutoSyncResult({ ok: false, code: 'HTTP_412' }, null).kind, 'rate_limited')
  assert.equal(classifyAutoSyncResult({ ok: false, code: 'BILI_RATE_LIMITED' }, null).kind, 'rate_limited')
  assert.equal(classifyAutoSyncResult({ ok: false, code: 'HTTP_429' }, null).kind, 'rate_limited')
  assert.equal(classifyAutoSyncResult({ ok: false, code: 'AUTH_REQUIRED' }, null).kind, 'auth_required')
  assert.equal(classifyAutoSyncResult({ ok: false, code: 'BILI_AUTH_REQUIRED' }, null).kind, 'auth_required')
  assert.equal(classifyAutoSyncResult({ ok: false, code: 'NETWORK' }, null).kind, 'failed')
  const thrown = Object.assign(new Error('text says nothing'), { code: 'HTTP_412' })
  assert.equal(classifyAutoSyncResult(null, thrown).kind, 'rate_limited')
  const authThrown = Object.assign(new Error('x'), { code: 'AUTH_REQUIRED' })
  assert.equal(classifyAutoSyncResult(null, authThrown).kind, 'auth_required')
})

// ---------------------------------------------------------------------------
// Basic timing and manual independence
// ---------------------------------------------------------------------------

test('default is 30 minutes: start arms a future timer but never syncs immediately', async (t) => {
  const log = []
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: true }], log)
  const { scheduler } = makeScheduler({ t, clock, runner })
  const status = scheduler.start()
  assert.equal(status.enabled, true)
  assert.equal(status.intervalMinutes, 30)
  assert.equal(status.nextDueAt, iso(at(30)))
  assert.equal(status.lastAttemptAt, null)
  assert.equal(status.timerArmed, true)
  assert.equal(runner.count(), 0)
  await flush()
  assert.equal(runner.count(), 0)

  await clock.advance(29 * MIN)
  assert.equal(runner.count(), 0)
  await clock.advance(MIN)
  assert.equal(runner.count(), 1)
  const after = scheduler.getStatus()
  assert.equal(log.length, 1)
  assert.equal(log[0].automatic, true)
  assert.equal(log[0].mid, '1001')
  assert.equal(log[0].forced, false)
  assert.equal(after.nextDueAt, iso(at(60)))
  assert.equal(after.lastAttemptAt, iso(at(30)))
  assert.equal(after.lastSuccessAt, iso(at(30)))
  assert.equal(after.lastOutcome, 'success')
  assert.equal(after.consecutiveFailures, 0)
  assert.equal(after.inFlight, false)

  await clock.advance(30 * MIN)
  assert.equal(runner.count(), 2)
  assert.equal(scheduler.getStatus().nextDueAt, iso(at(90)))
})

test('a manual in-flight sync is joined once at the due tick and the original grid is kept', async (t) => {
  const runner = createGatedRunner()
  const clock = createClock(T0)
  const { scheduler } = makeScheduler({ t, clock, runner })
  scheduler.start()
  await clock.advance(10 * MIN)
  const manualPromise = runner({ manual: true })
  await flush()
  assert.equal(runner.starts(), 1)
  assert.equal(runner.calls.length, 1)

  // The user's manual sync is still pending when the automatic due time arrives.
  await clock.advance(20 * MIN)
  assert.equal(runner.starts(), 1, 'scheduler joined the existing single-flight request')
  assert.equal(runner.calls.length, 2, 'no second underlying sync was started')
  const waiting = scheduler.getStatus()
  assert.equal(waiting.inFlight, true)
  assert.equal(waiting.nextDueAt, iso(at(60)), 'next due advances on the automatic tick, not on completion')
  assert.equal(waiting.lastOutcome, 'unknown')
  assert.equal(waiting.lastAttemptAt, iso(at(30)))

  await runner.resolve({ ok: true })
  await manualPromise
  const done = scheduler.getStatus()
  assert.equal(runner.starts(), 1)
  assert.equal(done.inFlight, false)
  assert.equal(done.lastOutcome, 'success')
  assert.equal(done.nextDueAt, iso(at(60)), 'completion did not reset the schedule to completion + interval')
  assert.equal(done.lastSuccessAt, iso(at(30)))

  await clock.advance(30 * MIN)
  assert.equal(runner.starts(), 2)
  assert.equal(runner.calls.length, 3)
})

test('manual-only success or rate-limit failure changes no scheduler state or due time', async (t) => {
  const runner = createGatedRunner()
  const clock = createClock(T0)
  const { scheduler, stateFile } = makeScheduler({ t, clock, runner })
  scheduler.start()
  const before = fs.readFileSync(stateFile, 'utf8')
  await clock.advance(10 * MIN)

  runner({ manual: true })
  await runner.resolve({ ok: true })
  let status = scheduler.getStatus()
  assert.equal(status.lastOutcome, null)
  assert.equal(status.lastAttemptAt, null)
  assert.equal(status.lastSuccessAt, null)
  assert.equal(status.consecutiveFailures, 0)
  assert.equal(status.nextDueAt, iso(at(30)))
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before, 'manual sync wrote nothing to the scheduler state file')

  await clock.advance(5 * MIN)
  runner({ manual: true })
  await runner.resolve({ ok: false, code: 'HTTP_412' })
  status = scheduler.getStatus()
  assert.equal(status.lastOutcome, null)
  assert.equal(status.blockedReason, null)
  assert.equal(status.backoffUntil, null)
  assert.equal(status.consecutiveFailures, 0)
  assert.equal(status.rateLimitFailures, 0)
  assert.equal(status.nextDueAt, iso(at(30)))
  assert.equal(fs.readFileSync(stateFile, 'utf8'), before)

  // The automatic path is still armed at the original time.
  await clock.advance(15 * MIN)
  assert.equal(runner.starts(), 3, 'two manual starts plus the still-original automatic start')
  assert.equal(runner.calls.at(-1).automatic, true)
  await runner.resolve({ ok: true })
  status = scheduler.getStatus()
  assert.equal(status.lastOutcome, 'success')
  assert.equal(status.nextDueAt, iso(at(60)))
})

test('a long sync merges missed grid ticks into one follow-up and never replays a burst', async (t) => {
  const runner = createGatedRunner()
  const clock = createClock(T0)
  const { scheduler } = makeScheduler({ t, clock, runner })
  scheduler.start()
  await clock.advance(30 * MIN)
  assert.equal(runner.starts(), 1)
  assert.equal(scheduler.getStatus().inFlight, true)
  assert.equal(scheduler.getStatus().nextDueAt, iso(at(60)))

  // Pending through two further due times (T+60 and T+90).
  await clock.advance(65 * MIN)
  assert.equal(clock.now(), at(95))
  assert.equal(runner.starts(), 1)
  const waiting = scheduler.getStatus()
  assert.equal(waiting.inFlight, true)
  assert.equal(waiting.nextDueAt, iso(at(120)))
  assert.equal(clock.pending().length, 1)
  assert.equal(clock.pending()[0], at(120))

  await runner.resolve({ ok: true })
  const done = scheduler.getStatus()
  assert.equal(runner.starts(), 1)
  assert.equal(done.inFlight, false)
  assert.equal(done.nextDueAt, iso(at(120)))
  assert.equal(done.lastSuccessAt, iso(at(95)))
  await clock.advance(24 * MIN)
  assert.equal(runner.starts(), 1)
  await clock.advance(1 * MIN)
  assert.equal(runner.starts(), 2)
  assert.equal(clock.now(), at(120))
})

test('kick only runs when due; force runs once early without moving a future grid', async (t) => {
  const log = []
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: true }], log)
  const { scheduler } = makeScheduler({ t, clock, runner })
  await scheduler.kick()
  // kick starts an unstarted scheduler itself
  assert.equal(scheduler.getStatus().started, true)
  await flush()
  let result = await scheduler.kick()
  assert.equal(result.ran, false)
  assert.equal(result.reason, 'NOT_DUE')
  assert.equal(runner.count(), 0)
  await clock.advance(10 * MIN)
  result = await scheduler.kick({ force: true })
  assert.equal(result.ran, true)
  assert.equal(result.ok, true)
  assert.equal(log[0].forced, true)
  assert.equal(runner.count(), 1)
  let status = scheduler.getStatus()
  assert.equal(status.nextDueAt, iso(at(30)), 'forced early success did not reset the plan')
  assert.equal(status.lastSuccessAt, iso(at(10)))
  await clock.advance(20 * MIN)
  assert.equal(runner.count(), 2)
  assert.equal(log[1].forced, false)
  assert.equal(scheduler.getStatus().nextDueAt, iso(at(60)))
})

// ---------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------

test('rate limits back off exponentially from max(interval, 10m), cap at 6h, then success resets', async (t) => {
  const clock = createClock(T0)
  const answers = [
    { ok: false, code: 'HTTP_412' },
    { ok: false, code: 'HTTP_429' },
    { ok: false, code: 'BILI_RATE_LIMITED' },
    { ok: false, code: 'HTTP_412' },
    { ok: false, code: 'HTTP_429' },
    { ok: false, code: 'HTTP_412' },
    { ok: false, code: 'BILI_RATE_LIMITED' },
    { ok: false, code: 'HTTP_429' },
    { ok: true },
  ]
  const runner = createQueuedRunner(answers)
  const { scheduler } = makeScheduler({ t, clock, runner, interval: 5 })
  scheduler.start()
  // 5-minute interval is below the 10-minute floor. Attempts happen at T+5,
  // T+15, T+35, T+75, ... with delays 10, 20, 40, 80, 160, 320, 360, 360.
  const delays = [10, 20, 40, 80, 160, 320, 360, 360]
  const attemptTimes = [5, 15, 35, 75, 155, 315, 635, 995]
  for (let index = 0; index < delays.length; index += 1) {
    const due = scheduler.getStatus().nextDueAt
    assert.equal(due, iso(at(attemptTimes[index])))
    await clock.advance(Date.parse(due) - clock.now())
    const status = scheduler.getStatus()
    assert.equal(runner.count(), index + 1, 'exactly one automatic attempt per backoff due')
    assert.equal(status.lastOutcome, 'rate_limited')
    assert.equal(status.lastCode, answers[index].code)
    assert.equal(status.consecutiveFailures, index + 1)
    assert.equal(status.rateLimitFailures, index + 1)
    assert.equal(status.blockedReason, 'RATE_LIMITED')
    const expectedNext = at(attemptTimes[index] + delays[index])
    assert.equal(status.nextDueAt, iso(expectedNext))
    assert.equal(status.backoffUntil, iso(expectedNext))
  }
  assert.equal(at(995) - at(635), AUTO_SYNC_BACKOFF_CAP_MS)
  // After the T+995 failure, the next attempt at T+1355 succeeds and resets the streak.
  await clock.advance(360 * MIN)
  assert.equal(runner.count(), 9)
  const status = scheduler.getStatus()
  assert.equal(status.lastOutcome, 'success')
  assert.equal(status.consecutiveFailures, 0)
  assert.equal(status.rateLimitFailures, 0)
  assert.equal(status.blockedReason, null)
  assert.equal(status.backoffUntil, null)
  assert.equal(status.nextDueAt, iso(at(1360)))
  assert.equal(status.lastSuccessAt, iso(at(1355)))
})

test('an interval longer than the floor uses the interval for the first backoff', async (t) => {
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: false, code: 'HTTP_412' }, { ok: true }])
  const { scheduler } = makeScheduler({ t, clock, runner, interval: 30 })
  scheduler.start()
  await clock.advance(30 * MIN)
  let status = scheduler.getStatus()
  assert.equal(status.nextDueAt, iso(at(60)))
  assert.equal(status.backoffUntil, iso(at(60)))
  assert.equal(status.rateLimitFailures, 1)
  await clock.advance(30 * MIN)
  status = scheduler.getStatus()
  assert.equal(runner.count(), 2)
  assert.equal(status.lastOutcome, 'success')
  assert.equal(status.nextDueAt, iso(at(90)))
})

test('ordinary failures retry at the normal interval, reset rate streak and can be thrown errors', async (t) => {
  const clock = createClock(T0)
  const network = Object.assign(new Error('offline'), { code: 'NETWORK' })
  const runner = createQueuedRunner([
    { ok: false, code: 'HTTP_412' },
    network,
    { ok: true },
  ])
  const { scheduler } = makeScheduler({ t, clock, runner, interval: 30 })
  scheduler.start()
  await clock.advance(30 * MIN)
  assert.equal(scheduler.getStatus().nextDueAt, iso(at(60)))
  assert.equal(scheduler.getStatus().rateLimitFailures, 1)

  await clock.advance(30 * MIN)
  let status = scheduler.getStatus()
  assert.equal(status.lastOutcome, 'failed')
  assert.equal(status.lastCode, 'NETWORK')
  assert.equal(status.blockedReason, null)
  assert.equal(status.backoffUntil, null)
  assert.equal(status.consecutiveFailures, 2)
  assert.equal(status.rateLimitFailures, 0)
  assert.equal(status.nextDueAt, iso(at(90)), 'ordinary failure waits one normal interval from the attempt')

  await clock.advance(30 * MIN)
  status = scheduler.getStatus()
  assert.equal(runner.count(), 3)
  assert.equal(status.lastOutcome, 'success')
  assert.equal(status.consecutiveFailures, 0)
  assert.equal(status.rateLimitFailures, 0)
  assert.equal(status.nextDueAt, iso(at(120)))
})

test('authentication failure pauses with no timer until resumeAfterLogin schedules a fresh interval', async (t) => {
  const clock = createClock(T0)
  const log = []
  const runner = createQueuedRunner([{ ok: false, code: 'AUTH_REQUIRED' }, { ok: true }], log)
  const { scheduler } = makeScheduler({ t, clock, runner, interval: 30 })
  scheduler.start()
  await clock.advance(30 * MIN)
  let status = scheduler.getStatus()
  assert.equal(runner.count(), 1)
  assert.equal(status.blockedReason, 'AUTH_REQUIRED')
  assert.equal(status.lastOutcome, 'auth_required')
  assert.equal(status.lastCode, 'AUTH_REQUIRED')
  assert.equal(status.authenticated, false)
  assert.equal(status.nextDueAt, null)
  assert.equal(status.backoffUntil, null)
  assert.equal(status.timerArmed, false)
  assert.equal(status.consecutiveFailures, 1)
  assert.equal(clock.pending().length, 0)

  await clock.advance(24 * HOUR)
  assert.equal(runner.count(), 1, 'no automatic hammering while logged out')
  status = await scheduler.kick()
  assert.equal(status.ran, false)
  assert.equal(status.reason, 'AUTH_REQUIRED')
  assert.equal(runner.count(), 1)

  const resumedAt = clock.now()
  status = scheduler.resumeAfterLogin(1001)
  assert.equal(status.authenticated, true)
  assert.equal(status.blockedReason, null)
  assert.equal(status.lastOutcome, 'auth_required', 'history remains visible until the next attempt finishes')
  assert.equal(status.consecutiveFailures, 0)
  assert.equal(status.nextDueAt, iso(resumedAt + 30 * MIN))
  assert.equal(status.timerArmed, true)
  await clock.advance(29 * MIN)
  assert.equal(runner.count(), 1)
  await clock.advance(1 * MIN)
  assert.equal(runner.count(), 2)
  status = scheduler.getStatus()
  assert.equal(status.lastOutcome, 'success')
  assert.equal(status.nextDueAt, iso(resumedAt + 60 * MIN))
})

test('starting enabled while logged out waits without a timer, then resumes explicitly', async (t) => {
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: true }])
  const { scheduler } = makeScheduler({
    t,
    clock,
    runner,
    account: { mid: 1001, authenticated: false },
  })
  let status = scheduler.start()
  assert.equal(status.enabled, true)
  assert.equal(status.blockedReason, 'AUTH_REQUIRED')
  assert.equal(status.nextDueAt, null)
  assert.equal(status.timerArmed, false)
  await clock.advance(HOUR)
  assert.equal(runner.count(), 0)

  status = scheduler.resumeAfterLogin(1001)
  assert.equal(status.authenticated, true)
  assert.equal(status.blockedReason, null)
  assert.equal(status.nextDueAt, iso(clock.now() + 30 * MIN))
  assert.equal(status.timerArmed, true)
  await clock.advance(30 * MIN)
  assert.equal(runner.count(), 1)
})

// ---------------------------------------------------------------------------
// Durable state, restart and corruption
// ---------------------------------------------------------------------------

test('restart restores the saved grid: an overdue sync runs once only and nextDue stays on the old grid', async (t) => {
  const directory = tempDir(t)
  const stateFile = path.join(directory, COLLECTION_AUTOSYNC_STATE_FILE)
  const firstClock = createClock(T0)
  const first = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: createQueuedRunner([{ ok: true }]),
    now: firstClock.now,
    setTimeout: firstClock.setTimeout,
    clearTimeout: firstClock.clearTimeout,
  })
  first.start()
  await firstClock.advance(30 * MIN)
  assert.equal(first.getStatus().nextDueAt, iso(at(60)))
  first.stop()
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(saved.schemaVersion, 1)
  assert.equal(saved.accounts['1001'].intervalMinutes, 30)
  assert.equal(saved.accounts['1001'].nextDueAt, iso(at(60)))
  assert.equal(saved.accounts['1001'].lastOutcome, 'success')

  // Restart five minutes after the saved due time, having been offline for 35 minutes.
  const secondClock = createClock(at(65))
  const secondRunner = createQueuedRunner([{ ok: true }])
  const second = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: secondRunner,
    now: secondClock.now,
    setTimeout: secondClock.setTimeout,
    clearTimeout: secondClock.clearTimeout,
  })
  const restored = second.start()
  assert.equal(restored.nextDueAt, iso(at(60)), 'overdue saved due is presented as-is before the timer fires')
  assert.equal(restored.timerArmed, true)
  assert.equal(restored.lastSuccessAt, iso(at(30)))
  assert.equal(secondRunner.count(), 0, 'start itself does not synchronously call the runner')
  assert.equal(secondClock.pending()[0], at(65), 'overdue timer is armed immediately')
  await secondClock.advance(0)
  assert.equal(secondRunner.count(), 1)
  let status = second.getStatus()
  assert.equal(status.nextDueAt, iso(at(90)), 'one coalesced run, next is the first original-grid point in the future')
  assert.equal(status.lastSuccessAt, iso(at(65)))
  await secondClock.advance(24 * MIN)
  assert.equal(secondRunner.count(), 1)
  await secondClock.advance(1 * MIN)
  assert.equal(secondRunner.count(), 2)
  assert.equal(second.getStatus().nextDueAt, iso(at(120)))
})

test('restart long after several missed periods performs exactly one catch-up run', async (t) => {
  const directory = tempDir(t)
  const stateFile = path.join(directory, COLLECTION_AUTOSYNC_STATE_FILE)
  const firstClock = createClock(T0)
  const first = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: createQueuedRunner([{ ok: true }]),
    now: firstClock.now,
    setTimeout: firstClock.setTimeout,
    clearTimeout: firstClock.clearTimeout,
  })
  first.start()
  await firstClock.advance(30 * MIN)
  first.stop()

  // Saved due is T+60. Restart at T+200, over four missed slots.
  const secondClock = createClock(at(200))
  const secondRunner = createQueuedRunner([{ ok: true }])
  const second = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: secondRunner,
    now: secondClock.now,
    setTimeout: secondClock.setTimeout,
    clearTimeout: secondClock.clearTimeout,
  })
  second.start()
  await secondClock.advance(0)
  assert.equal(secondRunner.count(), 1, 'missed periods coalesce into exactly one run')
  const status = second.getStatus()
  assert.equal(status.nextDueAt, iso(at(210)), 'next due is the first original-grid point after now')
  await secondClock.advance(9 * MIN)
  assert.equal(secondRunner.count(), 1)
  await secondClock.advance(1 * MIN)
  assert.equal(secondRunner.count(), 2)
  assert.equal(second.getStatus().nextDueAt, iso(at(240)))
})

test('a corrupt state file is backed up, never crashes start, and is replaced atomically with valid JSON', async (t) => {
  const directory = tempDir(t)
  const stateFile = path.join(directory, COLLECTION_AUTOSYNC_STATE_FILE)
  fs.writeFileSync(stateFile, '{ definitely not json', 'utf8')
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: true }])
  const scheduler = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: runner,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  const status = scheduler.start()
  assert.equal(status.started, true)
  assert.equal(status.loadError.code, 'PARSE_ERROR')
  assert.equal(status.nextDueAt, iso(at(30)))
  assert.equal(status.persistError, null)
  const backups = fs.readdirSync(directory).filter((name) => name.startsWith(`${COLLECTION_AUTOSYNC_STATE_FILE}.corrupt-`))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(path.join(directory, backups[0]), 'utf8'), '{ definitely not json')
  const repaired = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(repaired.schemaVersion, 1)
  assert.equal(repaired.accounts['1001'].nextDueAt, iso(at(30)))
  assert.deepEqual(
    fs.readdirSync(directory).filter((name) => name.includes('.tmp-')),
    [],
    'atomic write leaves no temporary file behind',
  )
  await clock.advance(30 * MIN)
  assert.equal(runner.count(), 1)
})

test('invalid records are ignored safely while valid account records still load', async (t) => {
  const directory = tempDir(t)
  const stateFile = path.join(directory, COLLECTION_AUTOSYNC_STATE_FILE)
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      schemaVersion: 1,
      accounts: {
        '1001': {
          mid: 1001,
          intervalMinutes: 30,
          nextDueAt: iso(at(60)),
          lastAttemptAt: iso(at(30)),
          lastSuccessAt: iso(at(30)),
          lastOutcome: 'success',
          lastCode: null,
          consecutiveFailures: 0,
          rateLimitFailures: 0,
          blockedReason: null,
          backoffUntilAt: null,
          updatedAt: iso(at(30)),
        },
        '2002': { mid: 2002, intervalMinutes: 'broken', nextDueAt: 'not-a-date' },
        nonsense: { mid: 'x', intervalMinutes: 30 },
      },
    }),
    'utf8',
  )
  const clock = createClock(at(35))
  const scheduler = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: createQueuedRunner([{ ok: true }]),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  const status = scheduler.start()
  assert.equal(status.loadError.code, 'STATE_INVALID')
  assert.equal(status.nextDueAt, iso(at(60)))
  assert.equal(status.lastSuccessAt, iso(at(30)))
  assert.equal(status.timerArmed, true)
  const backups = fs.readdirSync(directory).filter((name) => name.includes('.corrupt-'))
  assert.equal(backups.length, 1)
})

// ---------------------------------------------------------------------------
// Live reconfiguration and account isolation
// ---------------------------------------------------------------------------

test('changing interval clears old backoff and replans; disabling stops timers but not manual sync', async (t) => {
  const log = []
  const clock = createClock(T0)
  const runner = createQueuedRunner(
    [{ ok: false, code: 'HTTP_412' }, { ok: true }, { ok: true }],
    log,
  )
  const { scheduler } = makeScheduler({ t, clock, runner, interval: 30 })
  scheduler.start()
  await clock.advance(30 * MIN)
  let status = scheduler.getStatus()
  assert.equal(status.blockedReason, 'RATE_LIMITED')
  assert.equal(status.nextDueAt, iso(at(60)))
  assert.equal(status.rateLimitFailures, 1)

  status = scheduler.reconfigure({ collections: { autoSyncMinutes: 60, keep: 'yes' } })
  assert.equal(status.intervalMinutes, 60)
  assert.equal(status.enabled, true)
  assert.equal(status.nextDueAt, iso(at(90)), 'explicit interval change starts now + new interval')
  assert.equal(status.blockedReason, null)
  assert.equal(status.backoffUntil, null)
  assert.equal(status.consecutiveFailures, 0)
  assert.equal(status.rateLimitFailures, 0)
  await clock.advance(30 * MIN) // old T+60 due slot must stay silent
  assert.equal(runner.count(), 1)
  await clock.advance(30 * MIN) // new T+90 due
  assert.equal(runner.count(), 2)
  status = scheduler.getStatus()
  assert.equal(status.nextDueAt, iso(at(150)))
  assert.equal(status.lastOutcome, 'success')

  status = scheduler.reconfigure({ collections: { autoSyncMinutes: 0 } })
  assert.equal(status.enabled, false)
  assert.equal(status.intervalMinutes, 0)
  assert.equal(status.nextDueAt, null)
  assert.equal(status.timerArmed, false)
  assert.equal(status.lastSuccessAt, iso(at(90)), 'last successful sync remains visible while off')
  assert.equal(clock.pending().length, 0)
  await clock.advance(24 * HOUR)
  assert.equal(runner.count(), 2, 'disabled scheduler never fires')
  status = scheduler.resumeAfterLogin(1001)
  assert.equal(status.enabled, false)
  assert.equal(status.nextDueAt, null)
  assert.equal(status.timerArmed, false)

  status = scheduler.reconfigure({ intervalMinutes: 15 })
  const enabledAt = clock.now()
  assert.equal(status.enabled, true)
  assert.equal(status.nextDueAt, iso(enabledAt + 15 * MIN))
  assert.equal(status.timerArmed, true)
  assert.throws(() => scheduler.reconfigure({ intervalMinutes: 4321 }), RangeError)
  assert.throws(() => scheduler.reconfigure({ intervalMinutes: 1.5 }), RangeError)
  assert.equal(scheduler.getStatus().intervalMinutes, 15)
  await clock.advance(15 * MIN)
  assert.equal(runner.count(), 3)
  assert.equal(scheduler.getStatus().lastOutcome, 'success')
  assert.equal(scheduler.getStatus().nextDueAt, iso(enabledAt + 30 * MIN))
})

test('saved state from another interval is not resumed as if it were the new plan', async (t) => {
  const directory = tempDir(t)
  const stateFile = path.join(directory, COLLECTION_AUTOSYNC_STATE_FILE)
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      schemaVersion: 1,
      accounts: {
        '1001': {
          mid: 1001,
          intervalMinutes: 30,
          nextDueAt: iso(at(15)),
          lastOutcome: 'success',
          lastSuccessAt: iso(at(-15)),
          lastAttemptAt: iso(at(-15)),
          consecutiveFailures: 2,
          rateLimitFailures: 1,
          blockedReason: 'RATE_LIMITED',
          backoffUntilAt: iso(at(15)),
          updatedAt: iso(at(-15)),
          lastCode: null,
        },
      },
    }),
    'utf8',
  )
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: true }])
  const scheduler = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 60 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: runner,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  const status = scheduler.start()
  assert.equal(status.intervalMinutes, 60)
  assert.equal(status.nextDueAt, iso(at(60)))
  assert.equal(status.blockedReason, null)
  assert.equal(status.rateLimitFailures, 0)
  await clock.advance(15 * MIN)
  assert.equal(runner.count(), 0, 'stale T+15 due from the old interval is not reused')
  await clock.advance(45 * MIN)
  assert.equal(runner.count(), 1)
})

test('state is isolated by mid; switching accounts replans the new account without carrying the old timer', async (t) => {
  const directory = tempDir(t)
  const stateFile = path.join(directory, COLLECTION_AUTOSYNC_STATE_FILE)
  const clock = createClock(T0)
  const log = []
  const runner = (context = {}) => {
    log.push({ mid: context.mid, automatic: context.automatic, at: clock.now() })
    return Promise.resolve({ ok: true })
  }
  const scheduler = createCollectionAutoSync({
    stateFile,
    collections: { autoSyncMinutes: 30 },
    account: { mid: 1001, authenticated: true },
    syncFavorites: runner,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  scheduler.start()
  await clock.advance(30 * MIN)
  assert.equal(log[0].mid, '1001')
  assert.equal(scheduler.getStatus().nextDueAt, iso(at(60)))

  await clock.advance(5 * MIN)
  let status = scheduler.setAccount({ mid: 2002, authenticated: true })
  assert.equal(status.mid, '2002')
  assert.equal(status.lastAttemptAt, null)
  assert.equal(status.lastSuccessAt, null)
  assert.equal(status.lastOutcome, null)
  assert.equal(status.nextDueAt, iso(at(65)), 'new account starts a fresh interval from the switch')
  assert.equal(clock.pending().length, 1)

  await clock.advance(30 * MIN)
  assert.equal(log.length, 2)
  assert.equal(log[1].mid, '2002')
  status = scheduler.getStatus()
  assert.equal(status.nextDueAt, iso(at(95)))
  assert.equal(status.lastSuccessAt, iso(at(65)))

  await clock.advance(5 * MIN) // T+70, account A's saved T+60 is already overdue
  status = scheduler.setAccount({ mid: 1001, authenticated: true })
  assert.equal(status.mid, '1001')
  assert.equal(status.nextDueAt, iso(at(100)), 'switching back replans instead of immediately firing an old overdue grid')
  assert.equal(status.lastSuccessAt, iso(at(30)))
  assert.equal(status.lastOutcome, 'success')
  assert.equal(clock.pending().length, 1)
  await clock.advance(29 * MIN)
  assert.equal(log.length, 2)
  await clock.advance(1 * MIN)
  assert.equal(log.length, 3)
  assert.equal(log[2].mid, '1001')

  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.deepEqual(Object.keys(saved.accounts).sort(), ['1001', '2002'])
  assert.equal(saved.accounts['1001'].nextDueAt, iso(at(130)))
  assert.equal(saved.accounts['1001'].lastSuccessAt, iso(at(100)))
  assert.equal(saved.accounts['2002'].lastSuccessAt, iso(at(65)))
  assert.equal(saved.accounts['2002'].nextDueAt, iso(at(95)))
})

test('dynamic getAccount changes are observed on reconfigure; auth recovery resumes with fresh timing', async (t) => {
  const clock = createClock(T0)
  let observed = { mid: 3003, authenticated: false }
  const runner = createQueuedRunner([{ ok: true }])
  const scheduler = createCollectionAutoSync({
    collections: { autoSyncMinutes: 30 },
    getAccount: () => observed,
    syncFavorites: runner,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  let status = scheduler.start()
  assert.equal(status.mid, '3003')
  assert.equal(status.blockedReason, 'AUTH_REQUIRED')
  assert.equal(status.timerArmed, false)
  await clock.advance(10 * MIN)
  observed = { mid: 3003, authenticated: true }
  status = scheduler.reconfigure({ collections: { autoSyncMinutes: 30 } })
  assert.equal(status.authenticated, true)
  assert.equal(status.blockedReason, null)
  assert.equal(status.intervalMinutes, 30)
  assert.equal(status.nextDueAt, iso(at(40)))
  assert.equal(status.timerArmed, true)
  await clock.advance(30 * MIN)
  assert.equal(runner.count(), 1)
})

test('repeated identical configure calls and stop/start do not reset a running plan', async (t) => {
  const clock = createClock(T0)
  const runner = createQueuedRunner([{ ok: true }])
  const { scheduler } = makeScheduler({ t, clock, runner, interval: 30 })
  scheduler.start()
  await clock.advance(10 * MIN)
  let status = scheduler.reconfigure({ collections: { autoSyncMinutes: 30, unrelated: true } })
  assert.equal(status.nextDueAt, iso(at(30)))
  scheduler.stop()
  assert.equal(scheduler.getStatus().timerArmed, false)
  assert.equal(clock.pending().length, 0)
  status = scheduler.start()
  assert.equal(status.nextDueAt, iso(at(30)), 'restart within the saved interval preserves the saved grid')
  await clock.advance(20 * MIN)
  assert.equal(runner.count(), 1)
  assert.equal(scheduler.getStatus().nextDueAt, iso(at(60)))
})
