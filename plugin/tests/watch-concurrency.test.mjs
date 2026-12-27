/**
 * Favourite polling concurrency and self-healing retry tests.
 * Real store + real watch state files; fake orchestrator with controllable timing.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { createWatch, defaultWatchRules, defaultWatchState } from '../src/watch.js'

const FIXED_NOW = '2026-12-26T10:00:00.000Z'
const bvids = (n) => Array.from({ length: n }, (_, i) => 'BV1c7m' + i.toString(36).padStart(6, '0'))

function makeEnv(t, { list = bvids(6, 'BV1cZWu6ZEN'), run, config } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-watch-conc-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = resolvePaths({ workspacePath: dir })
  let clock = Date.parse(FIXED_NOW)
  const now = () => new Date(clock)
  const store = createStore({ workspacePath: dir, now })
  const rules = { ...defaultWatchRules(), maxPerRun: 99, folders: { '111': { autoNote: true } } }
  const state = { ...defaultWatchState(), folders: { fav_111: { initialized: true, knownBvids: [], lastSyncAt: null, lastRunAt: null, lastResult: null, failures: {} } } }
  fs.mkdirSync(path.dirname(paths.watchRulesFile), { recursive: true })
  fs.writeFileSync(paths.watchRulesFile, JSON.stringify(rules), 'utf8')
  fs.writeFileSync(paths.watchStateFile, JSON.stringify(state), 'utf8')
  store.saveCollection({ sourceId: 111, title: '测试夹', entries: list.map((b) => ({ bvid: b, aid: 1, title: '视频 ' + b })), fetchedAt: now().toISOString(), updatedAt: now().toISOString() })
  const calls = []
  let active = 0
  let maxActive = 0
  const orchestrator = {
    async run(input) {
      calls.push(input)
      active += 1
      if (active > maxActive) maxActive = active
      try {
        return run ? await run(input, calls.length) : okNote(input.request)
      } finally {
        active -= 1
      }
    },
  }
  const watch = createWatch({
    store,
    account: { async syncFavorites() { return { ok: true } } },
    orchestrator, paths,
    ...(config ? { config } : {}),
    now, sleep: async () => {}, random: () => 0.5, setTimeout: () => 1, clearTimeout: () => {},
  })
  t.after(() => watch.dispose())
  return {
    watch, store, calls,
    maxActive: () => maxActive,
    readState: () => JSON.parse(fs.readFileSync(paths.watchStateFile, 'utf8')),
  }
}

function okNote(bvid) {
  return { ok: true, mode: 'live', demo: false, noteId: 'note_' + bvid.slice(-4), card: { title: '笔记 ' + bvid } }
}

const deferred = () => {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('same-folder pool runs concurrently at default concurrency 3 and records all knownBvids without lost writes', async (t) => {
  const gates = []
  const env = makeEnv(t, {
    run: async () => {
      const g = deferred()
      gates.push(g)
      await g.promise
      return okNote('x')
    },
  })
  const pending = env.watch.runCycle({ manual: true })
  // Let all 3 initial workers start and wait on their gates.
  for (let i = 0; i < 40 && gates.length < 3; i += 1) await new Promise((r) => setImmediate(r))
  assert.equal(gates.length, 3, 'default concurrency dispatches 3 videos at once')
  // Release gates progressively so the pool refills up to 6 completions.
  for (let round = 0; round < 60 && env.watch.getStatus().running; round += 1) {
    const cur = gates.splice(0)
    for (const g of cur) g.resolve()
    await new Promise((r) => setTimeout(r, 5))
  }
  const res = await pending
  assert.equal(res.ok, true)
  assert.equal(res.noted.length, 6)
  assert.equal(env.calls.length, 6)
  const state = env.readState()
  assert.equal(state.folders.fav_111.knownBvids.length, 6, 'state=' + JSON.stringify(state).slice(0, 700) + ' resultKnown=' + JSON.stringify(env.watch.getStatus().folders?.[0]))
  assert.equal(Object.keys(state.folders.fav_111.failures).length, 0)
})

test('explicit concurrency 4 and config.editorial.runtime.concurrency are respected', async (t) => {
  const list = bvids(8, 'BV1cd411c7')
  const env = makeEnv(t, {
    list,
    config: { editorial: { runtime: { concurrency: 2 } } },
    run: async (input) => {
      await new Promise((r) => setTimeout(r, 15))
      return okNote(input.request)
    },
  })
  const r1 = await env.watch.runCycle({ manual: true })
  assert.equal(r1.noted.length, 8)
  assert.equal(env.maxActive(), 2, 'config default concurrency 2 used')

  const r2 = await env.watch.runCycle({ manual: true, concurrency: 4 })
  assert.equal(r2.noted.length, 0, 'all 8 already known from first run')
  // Fresh env to test explicit concurrency 4 peak.
  const env2 = makeEnv(t, {
    run: async (input) => {
      await new Promise((r) => setTimeout(r, 15))
      return okNote(input.request)
    },
  })
  const r3 = await env2.watch.runCycle({ manual: true, concurrency: 4 })
  assert.equal(r3.noted.length, 6)
  assert.equal(env2.maxActive(), 4)
  assert.deepEqual(r3.noted.map((n) => n.bvid), list.slice(0, 6), 'synchronous dispatch order is deterministic')
})

test('limit is strictly honoured under concurrency even when some attempts fail and free budget', async (t) => {
  const list = bvids(6, 'BV1ef411c7')
  const env = makeEnv(t, {
    list,
    run: async (input, callNo) => {
      await new Promise((r) => setTimeout(r, 5))
      if (input.request === list[0] || input.request === list[1]) return { ok: false, code: 'NO_SUBTITLE', message: 'no subtitle' }
      return okNote(input.request)
    },
  })
  const res = await env.watch.runCycle({ manual: true, limit: 2, concurrency: 4 })
  assert.equal(res.noted.length, 2, 'exactly limit=2 successes despite earlier failures freeing budget')
  assert.equal(res.failed.length, 2)
  assert.equal(res.noted.length + 0 <= 2, true)
})

test('hard failures (retryable:false) enter dead letter immediately, are skipped by default and retried via forceRetry', async (t) => {
  const list = bvids(1, 'BV1ab411c7')
  let failHard = true
  const env = makeEnv(t, {
    list,
    run: async (input) => failHard
      ? { ok: false, code: 'COMPOSE_FAILED', message: 'fatal compose error', retryable: false }
      : okNote(input.request),
  })
  const r1 = await env.watch.runCycle({ manual: true })
  assert.equal(r1.failed.length, 1)
  const st1 = env.readState()
  assert.equal(st1.folders.fav_111.failures[list[0]].dead, true)
  assert.equal(st1.folders.fav_111.failures[list[0]].nextRetryAt, null)

  const r2 = await env.watch.runCycle({ manual: true })
  assert.equal(env.calls.length, 1, 'dead-letter entry is not retried in budget')
  assert.deepEqual(r2.skipped.filter((s) => s.reason === 'DEAD_LETTER'), [{ bvid: list[0], reason: 'DEAD_LETTER', sourceId: '111' }])

  // dryRun with forceRetry previews it without running.
  const dry = await env.watch.runCycle({ manual: true, dryRun: true, forceRetry: true })
  assert.equal(dry.planned.some((p) => p.bvid === list[0]), true, 'dryRun previews forceRetry items consistently')
  assert.equal(env.calls.length, 1)

  failHard = false
  const r3 = await env.watch.runCycle({ manual: true, forceRetry: true })
  assert.equal(r3.noted.length, 1)
  assert.equal(env.calls.length, 2)
  assert.equal(env.readState().folders.fav_111.failures[list[0]], undefined)
})

test('soft failures enter dead letter after 4 attempts and forceRetry bypasses RETRY_PENDING backoff', async (t) => {
  const list = bvids(1, 'BV1ab411c7m')
  let ok = false
  const env = makeEnv(t, {
    list,
    run: async (input) => ok ? okNote(input.request) : { ok: false, code: 'EDITORIAL_MODEL_FAILED', message: 'transient upstream failure', retryable: true },
  })
  const r1 = await env.watch.runCycle({ manual: true })
  assert.equal(r1.failed.length, 1)
  assert.equal(env.readState().folders.fav_111.failures[list[0]].attempts, 1)

  const blocked = await env.watch.runCycle({ manual: true })
  assert.equal(env.calls.length, 1)
  assert.deepEqual(blocked.skipped.filter((s) => s.reason === 'RETRY_PENDING').length, 1)

  for (let i = 0; i < 3; i += 1) {
    await env.watch.runCycle({ manual: true, forceRetry: true })
  }
  const st4 = env.readState()
  assert.equal(st4.folders.fav_111.failures[list[0]].attempts, 4)
  assert.equal(st4.folders.fav_111.failures[list[0]].dead, true, '4th consecutive soft failure enters dead letter')

  const afterDead = await env.watch.runCycle({ manual: true })
  assert.deepEqual(afterDead.skipped.filter((s) => s.reason === 'DEAD_LETTER').length, 1)

  ok = true
  const rescued = await env.watch.runCycle({ manual: true, forceRetry: true })
  assert.equal(rescued.noted.length, 1)
  assert.equal(env.readState().folders.fav_111.failures[list[0]], undefined)
})

test('EDITORIAL_MODEL_ABORTED is not recorded as a failure and releases run state; signal is forwarded to orchestrator.run', async (t) => {
  const list = bvids(3, 'BV1ab411c7m')
  const controller = new AbortController()
  const seenSignals = []
  const env = makeEnv(t, {
    list,
    run: async (input) => {
      seenSignals.push(input.signal)
      return { ok: false, code: 'EDITORIAL_MODEL_ABORTED', message: '模型调用已取消', retryable: false }
    },
  })
  const res = await env.watch.runCycle({ manual: true, concurrency: 1, signal: controller.signal })
  assert.equal(res.stoppedBy, 'ABORTED')
  assert.equal(res.failed.length, 0, 'aborted model call is not counted as a failed note')
  assert.equal(env.calls.length, 1, 'aborted stops further dispatch')
  const st = env.readState()
  assert.deepEqual(st.folders.fav_111.failures, {})
  assert.ok(seenSignals.length >= 1)
  assert.equal(typeof env.calls[0].signal, 'object')
})

test('rate limit stop halts further dispatch immediately in concurrent pool (at most in-flight requests already started)', async (t) => {
  const list = bvids(10, 'BV1ab411c7m')
  const env = makeEnv(t, {
    list,
    run: async (input, callNo) => {
      await new Promise((r) => setTimeout(r, 5))
      if (callNo === 1) return { ok: false, code: 'HTTP_412', retryAfterMs: 60000, message: 'bilibili 412' }
      return okNote(input.request)
    },
  })
  const res = await env.watch.runCycle({ manual: true, concurrency: 3 })
  assert.equal(res.stoppedBy, 'RATE_LIMITED')
  assert.ok(env.calls.length <= 3, 'no new tasks dispatched after 412 stop signal; total run calls=' + env.calls.length)
})

test('getStatus during an unstarted active run never clobbers in-memory progress', async (t) => {
  const firstDone = deferred()
  const releaseSecond = deferred()
  const list = bvids(2)
  const env = makeEnv(t, {
    list,
    run: async (input) => {
      if (input.request === list[0]) { firstDone.resolve(); return okNote(input.request) }
      await releaseSecond.promise
      return okNote(input.request)
    },
  })
  const pending = env.watch.runCycle({ manual: true, concurrency: 1 })
  await firstDone.promise
  // Give the coordinator a tick to apply item 0, then poll getStatus() repeatedly
  // (started === false, running === true) — must not reload stale disk state.
  await new Promise((r) => setTimeout(r, 10))
  for (let i = 0; i < 5; i += 1) assert.equal(env.watch.getStatus().running, true)
  releaseSecond.resolve()
  const res = await pending
  assert.equal(res.noted.length, 2)
  const st = env.readState()
  assert.equal(st.folders.fav_111.knownBvids.length, 2, 'getStatus mid-run must not wipe in-flight knownBvids state')
})

test('saving runtime.concurrency takes effect on the next runCycle immediately without restarting watch', async (t) => {
  const list = bvids(8)
  let nowActive = 0
  let peakThisRound = 0
  const config = { editorial: { runtime: { concurrency: 2 } } }
  const env = makeEnv(t, {
    list,
    config,
    run: async () => {
      nowActive += 1
      if (nowActive > peakThisRound) peakThisRound = nowActive
      await new Promise((r) => setTimeout(r, 15))
      nowActive -= 1
      return okNote('ok')
    }
  })
  const r1 = await env.watch.runCycle({ manual: true, limit: 3 })
  assert.equal(r1.noted.length, 3)
  assert.equal(peakThisRound, 2, 'first cycle uses initial concurrency 2')

  // Simulate saveSettings merging into the live settings root in place:
  config.editorial.runtime = { concurrency: 4 }
  peakThisRound = 0
  const r2 = await env.watch.runCycle({ manual: true, limit: 5 })
  assert.equal(r2.noted.length, 5)
  assert.equal(peakThisRound, 4, 'next cycle immediately picks up saved concurrency 4 without restarting')
})
