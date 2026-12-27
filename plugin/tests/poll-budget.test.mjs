/**
 * Agent poll robustness: a wall-clock budget stops between videos and resumes;
 * an aborted caller signal releases the run lock as finished partial work; the
 * tool always forwards a budget and the caller signal to the watch cycle.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { safeJsonRead } from '../src/contracts.js'
import { resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { createWatch } from '../src/watch.js'
import { registerTools } from '../src/tools.js'

const T0 = '2026-12-26T04:00:00.000Z'
const B1 = 'BV1cZWu6ZENJ'
const B2 = 'BV1xx411c7mD'
const B3 = 'BV1ab411c7mE'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-poll-budget-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function liveNote(bvid) {
  return { ok: true, mode: 'live', demo: false, noteId: 'note_' + bvid.slice(2, 12), card: { title: '笔记 ' + bvid }, pending: [], quality: {} }
}

function makeEnv(t, { advanceOnRun = 0, onRun = null } = {}) {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  let clock = Date.parse(T0)
  const now = () => new Date(clock)
  const store = createStore({ workspacePath, now })
  for (const [sourceId, bvid] of [[1001, B1], [1002, B2], [1003, B3]]) {
    store.saveCollection({
      sourceId,
      title: '夹 ' + sourceId,
      entries: [{ bvid, aid: 1, title: '视频 ' + bvid }],
      fetchedAt: T0,
      updatedAt: T0,
    })
  }
  const calls = []
  const orchestrator = {
    run: async (request) => {
      calls.push(request.request)
      clock += advanceOnRun
      if (typeof onRun === 'function') onRun(request.request)
      return liveNote(request.request)
    },
  }
  const watch = createWatch({
    store,
    account: { syncFavorites: async () => ({ ok: true }) },
    orchestrator,
    paths,
    now,
    sleep: async (ms) => { clock += ms },
    random: () => 0.5,
    setTimeout: () => 0,
    clearTimeout: () => {},
    logger: { warn() {} },
  })
  t.after(() => watch.dispose())
  const readState = () => safeJsonRead(paths.watchStateFile).data
  return { workspacePath, paths, store, watch, calls, readState, getClock: () => clock }
}

test('a poll with maxDurationMs stops between videos and the next call resumes the rest', async (t) => {
  const env = makeEnv(t, { advanceOnRun: 4000 })
  const first = await env.watch.runCycle({ manual: true, limit: 99, maxDurationMs: 5000, concurrency: 1 })
  assert.equal(first.ok, true)
  assert.equal(first.stoppedBy, 'TIME_BUDGET')
  assert.equal(first.noted.length, 1)
  assert.equal(first.noted[0].bvid, B1)
  assert.deepEqual(env.calls, [B1])
  assert.equal(env.watch.getStatus().running, false)
  const stateAfterFirst = env.readState()
  assert.equal(stateAfterFirst.lastCycle.stoppedBy, 'TIME_BUDGET')
  assert.deepEqual(Object.keys(stateAfterFirst.folders), ['fav_1001'], 'stopped before the second folder was even planned')
  assert.equal(stateAfterFirst.folders.fav_1001.knownBvids.includes(B1), true)

  const second = await env.watch.runCycle({ manual: true, limit: 99, maxDurationMs: 600000 })
  assert.equal(second.ok, true)
  assert.equal(second.stoppedBy, null)
  assert.equal(second.noted.length, 2)
  assert.deepEqual(env.calls, [B1, B2, B3], 'already processed video is skipped on resume, no duplicate run')
})

test('an aborted caller signal stops after the in-flight video, releases the run lock and resumes later', async (t) => {
  const controller = new AbortController()
  // Abort while the first video is in flight; the cycle must stop before the next one.
  let runs = 0
  const env = makeEnv(t, { advanceOnRun: 1000, onRun: () => { runs += 1; if (runs === 1) controller.abort() } })
  const first = await env.watch.runCycle({ manual: true, limit: 99, maxDurationMs: 600000, signal: controller.signal })
  assert.equal(first.ok, true)
  assert.equal(first.stoppedBy, 'ABORTED')
  assert.equal(first.noted.length, 1, 'the already finished video stays recorded')
  assert.deepEqual(env.calls, [B1], 'no further video starts after the abort')
  assert.equal(env.watch.getStatus().running, false, 'the run lock is released')
  assert.equal(env.readState().lastCycle.stoppedBy, 'ABORTED')

  const resumed = await env.watch.runCycle({ manual: true, limit: 99, maxDurationMs: 600000 })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.stoppedBy, null)
  assert.equal(resumed.noted.length, 2, 'only the remaining videos run')
  assert.deepEqual(env.calls, [B1, B2, B3])
})

test('a pre-aborted signal performs no work and still finishes cleanly', async (t) => {
  const env = makeEnv(t)
  const pre = new AbortController()
  pre.abort()
  const aborted = await env.watch.runCycle({ manual: true, limit: 99, signal: pre.signal })
  assert.equal(aborted.ok, true)
  assert.equal(aborted.stoppedBy, 'ABORTED')
  assert.equal(aborted.noted.length, 0)
  assert.deepEqual(env.calls, [])
  assert.equal(env.watch.getStatus().running, false)
})

test('bili_notes.poll forwards the caller signal and a 3-minute default budget below cache TTL', async (t) => {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  const store = createStore({ workspacePath })
  const calls = []
  const watch = {
    runCycle: async (options) => {
      calls.push(options)
      return { ok: true, dryRun: options.dryRun === true, manual: true, noted: [], planned: [], skipped: [], failed: [], stoppedBy: null }
    },
    getStatus: () => ({ enabled: false, running: false }),
    getRules: () => ({ enabled: false, folders: {} }),
    preview: async () => ({ ok: true, planned: [] }),
    setRules: () => ({ ok: true, rules: { enabled: false, folders: {} } }),
  }
  const registered = []
  const ctx = {
    get(serviceName) {
      if (serviceName === 'workingDirectory') return { get: () => paths.dataRoot }
      if (serviceName === 'agents') return { list: () => [] }
      return undefined
    },
    on: () => () => {},
    tools: { register(definition) { registered.push(definition); return () => {} } },
    logger: { info() {}, warn() {} },
  }
  registerTools(ctx, {
    orchestrator: { run: async () => ({}), status: () => ({}) },
    account: { status: () => ({ gates: {}, actions: [] }) },
    store, paths, config: {}, state: {}, watch,
    workspaceRoot: paths.dataRoot,
    now: () => new Date(T0),
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
  })
  const poll = registered.find((row) => row.name === 'bili_notes.poll')
  assert.ok(poll)
  const controller = new AbortController()
  const first = await poll.execute({ dryRun: true }, { signal: controller.signal })
  assert.equal(first.ok, true)
  assert.equal(calls[0].maxDurationMs, 180000)
  assert.equal(calls[0].signal, controller.signal)
  await poll.execute({ dryRun: true, maxDurationMs: 5000 })
  assert.equal(calls[1].maxDurationMs, 5000)
  const invalid = await poll.execute({ dryRun: true, maxDurationMs: 10 })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'INVALID_MAX_DURATION')
  assert.equal(calls.length, 2, 'invalid budget never reaches the watch cycle')
  assert.equal(poll.parameters.properties.maxDurationMs.type, 'integer')
})
