/**
 * S5-A F1 tool-level contract tests (bili_notes.poll batch actions) + watch bridge
 * + real orchestrator.run end-to-end loop, fully offline.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createWatch } from '../src/watch.js'
import { resolvePaths } from '../src/paths.js'
import { safeJsonRead } from '../src/contracts.js'
import { registerTools, AGENT_POLL_BUDGET_DEFAULT_MS } from '../src/tools.js'

const B1 = 'BV1Gx411c7hQ'
const B2 = 'BV1xx411c7mD'
const B3 = 'BV1ab411c7mE'
const B4 = 'BV1cZWu6ZENJ'
const ALL_BVIDS = [B1, B2, B3, B4]
const T0 = '2026-12-28T02:00:00.000Z'

// Minimal JSON Schema validator for the subset used by pollOutputSchema, to
// verify every successful return value passes host output schema validation.
function matchesSchema(value, schema) {
  if (!schema || typeof schema !== 'object') return true
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(item, value))) return false
  if (Array.isArray(schema.oneOf)) {
    const hits = schema.oneOf.filter((sub) => matchesSchema(value, sub)).length
    if (hits !== 1) return false
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const okType = types.some((type) => {
      if (type === 'null') return value === null
      if (type === 'array') return Array.isArray(value)
      if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
      if (type === 'integer') return Number.isInteger(value)
      if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
      if (type === 'string') return typeof value === 'string'
      if (type === 'boolean') return typeof value === 'boolean'
      return true
    })
    if (!okType) return false
  }
  if (typeof value === 'string' && Number.isInteger(schema.maxLength) && value.length > schema.maxLength) return false
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return false
    if (typeof schema.maximum === 'number' && value > schema.maximum) return false
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.prototype.hasOwnProperty.call(value, req)) return false
    }
    const props = schema.properties ?? {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) return false
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && !matchesSchema(value[key], propSchema)) return false
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (const item of value) if (!matchesSchema(item, schema.items)) return false
  }
  return true
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-opt-s5-tools-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

async function waitUntil(predicate, timeoutMs = 5000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timeout')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

function makeLiveEnv(t, { entriesBySource = { 1001: [B1, B2] }, runImpl = null, configExtra = {} } = {}) {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  const store = createStore({ workspacePath })
  for (const [sourceId, bvids] of Object.entries(entriesBySource)) {
    store.saveCollection({
      sourceId: Number(sourceId),
      title: '测试夹 ' + sourceId,
      entries: bvids.map((bvid, index) => ({ bvid, aid: 7000 + index, title: '辣子鸡家常做法 ' + bvid })),
      fetchedAt: T0,
      updatedAt: T0,
    })
  }

  const SUB_ROWS = [
    { from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' },
    { from: 14.1, to: 16.0, content: '辣椒先用温水泡软再下锅。' },
    { from: 35.0, to: 37.5, content: '第一次炸定型，第二次高温复炸。' },
  ]
  const DRAFT = {
    title: '辣子鸡的切配与复炸要点',
    overview: '按字幕整理切块、泡辣椒与复炸顺序。',
    claims: SUB_ROWS.map((row, i) => ({ text: '要点' + (i + 1) + row.content, evidence: [{ channel: 'transcript', quote: row.content }] })),
    templateId: 'tutorial',
    templateData: null,
  }
  const modelCalls = []
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake-route', model: 'fake-model' }) },
    llm: {
      listProviders() { return [{ id: 'fake-route', name: 'Fake' }] },
      async listModels() { return [{ provider: 'fake-route', id: 'fake-model', name: 'Fake' }] },
      async resolveModelInfo() { return { provider: 'fake-route', id: 'fake-model', reasoning: { efforts: [{ id: 'low' }] } } },
      stream(options) {
        modelCalls.push(options)
        return (async function* () {
          yield { type: 'text-delta', text: JSON.stringify(DRAFT) }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  const fetchImpl = async (url) => {
    const target = String(url)
    let body = { code: 0, data: {} }
    let contentType = 'application/json'
    if (/comment\.bilibili\.com\/\d+\.xml/.test(target)) {
      body = '<?xml version="1.0"?><i><d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香</d></i>'
      contentType = 'text/xml'
    } else if (/\/subtitle\/mock\.json/.test(target)) {
      body = { body: SUB_ROWS }
    } else if (/\/x\/web-interface\/nav/.test(target)) {
      body = { code: -101, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } }
    } else if (/\/x\/player\/(?:wbi\/)?v2/.test(target)) {
      body = { code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//i0.hdslb.com/bfs/subtitle/mock.json' }] } } }
    } else if (/\/x\/v2\/reply/.test(target)) {
      body = { code: 0, data: { replies: [], page: { count: 0 } } }
    } else if (/\/x\/web-interface\/view/.test(target)) {
      const parsed = new URL(target)
      const bvid = parsed.searchParams.get('bvid') || B1
      const idx = Math.max(0, ALL_BVIDS.indexOf(bvid))
      body = {
        code: 0,
        data: {
          bvid,
          aid: 880000 + idx,
          cid: 990000 + idx,
          title: '辣子鸡教程 ' + bvid,
          owner: { name: '测试UP', mid: 42 },
          duration: 120,
          desc: '',
          pic: '//i0.hdslb.com/bfs/archive/cover.jpg',
          pages: [{ cid: 990000 + idx, page: 1, part: 'P1', duration: 120 }],
        },
      }
    }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, headers: { 'content-type': contentType } })
  }

  const config = {
    mode: 'live',
    snapshot: { enabled: false },
    ...configExtra,
    editorial: {
      assessment: { enabled: false },
      synthesis: { enabled: true, tier: 'basic' },
      ...(configExtra.editorial || {}),
    },
  }
  const orchestrator = createOrchestrator({ store, now: () => new Date(), fetchImpl, config, ctx })
  if (typeof runImpl === 'function') orchestrator.run = runImpl

  const account = { syncFavorites: async () => ({ ok: true }) }
  const watch = createWatch({
    store,
    account,
    orchestrator,
    paths,
    sleep: async () => {},
    random: () => 0.5,
    logger: { warn() {} },
  })
  const registered = []
  const toolCtx = {
    get(name) {
      if (name === 'workingDirectory') return { get: () => paths.dataRoot }
      if (name === 'agents') return { list: () => [] }
      return undefined
    },
    on: () => () => {},
    tools: { register(def) { registered.push(def); return () => {} } },
    logger: { info() {}, warn() {} },
  }
  registerTools(toolCtx, {
    orchestrator,
    account: { status: () => ({ gates: {}, actions: [] }) },
    store,
    paths,
    config,
    state: {},
    watch,
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
  })
  const poll = registered.find((row) => row.name === 'bili_notes.poll')
  t.after(async () => {
    try { await orchestrator.disposeBatchQueue?.({ cancel: true }) } catch { /* best effort */ }
    try { watch.dispose() } catch { /* best effort */ }
  })

  const call = async (args, exec = {}) => {
    const result = await poll.execute(args, exec)
    assert.equal(matchesSchema(result, poll.output.schema), true, 'output.schema mismatch for ' + (args?.action ?? 'cycle') + ': ' + JSON.stringify(result).slice(0, 500))
    assert.ok(JSON.stringify(result).length < 24500, 'poll result must stay well below spill line')
    return result
  }

  return { workspacePath, paths, store, orchestrator, watch, poll, call, modelCalls, config, account }
}

test('F1-0 poll schema exposes all 7 actions and default cycle budget is 180s (below 300s cache TTL)', async (t) => {
  assert.equal(AGENT_POLL_BUDGET_DEFAULT_MS, 180000)
  const env = makeLiveEnv(t)
  assert.deepEqual(env.poll.parameters.properties.action.enum, [
    'cycle', 'plan_batch', 'start_batch', 'get_progress', 'get_result', 'cancel_batch', 'advance_batch',
  ])
  assert.equal(env.poll.parameters.additionalProperties, false)
  assert.equal(env.poll.parameters.properties.maxDurationMs.minimum, 1000)
  // cycle with limit 150 must be rejected (1-99 only in cycle), while get_result allows 150.
  assert.equal((await env.call({ action: 'cycle', dryRun: true, limit: 150 })).error.code, 'INVALID_LIMIT')
})

test('F1-1 plan_batch is deterministic, pure read, dedupes cross-folder/note/dead-letter and slices preview cleanly', async (t) => {
  const env = makeLiveEnv(t, { entriesBySource: { 1001: [B1, B2, B3], 1002: [B1, B4] } })
  // Seed watch-state failures (B2 dead letter, B3 retry backoff) via real watch recordBatchOutcome + manual file fixture for dead.
  await env.watch.recordBatchOutcome({ bvid: B3, sourceId: '1001', status: 'failed', code: 'RUN_FAILED', retryable: true })
  const stateData = safeJsonRead(env.paths.watchStateFile).data
  stateData.folders['fav_1001'].failures[B2] = { code: 'RUN_FAILED', attempts: 4, nextRetryAt: null, dead: true }
  fs.writeFileSync(env.paths.watchStateFile, JSON.stringify(stateData, null, 2), 'utf8')
  // Put B4 in knownBvids of folder 1002 (already handled in another folder watch-state) plus a real note-like known entry.
  const stateBefore = fs.readFileSync(env.paths.watchStateFile, 'utf8')

  const p1 = await env.call({ action: 'plan_batch', itemsLimit: 1 })
  const p2 = await env.call({ action: 'plan_batch', itemsLimit: 1 })
  assert.equal(p1.ok, true)
  assert.equal(p1.planHash, p2.planHash, 'planHash deterministic across calls')
  assert.deepEqual(p1.items.map((i) => i.bvid), p2.items.map((i) => i.bvid))
  assert.equal(fs.readFileSync(env.paths.watchStateFile, 'utf8'), stateBefore, 'plan_batch never writes watch-state.json')

  // Full preview: items exclude B2 (DEAD_LETTER) and B3 (RETRY_PENDING); cross-folder dedupe leaves [B1, B4].
  const fullPreview = await env.call({ action: 'plan_batch', itemsLimit: 10 })
  assert.deepEqual(fullPreview.items.map((i) => i.bvid), [B1, B4])
  assert.equal(fullPreview.plannedCount, 2)
  assert.equal(fullPreview.skipsByReason.DEAD_LETTER, 1)
  assert.equal(fullPreview.skipsByReason.RETRY_PENDING, 1)
  assert.equal(fullPreview.deadLettersTotal, 1)
  assert.equal(p1.itemsPreviewHasMore, true)
  assert.equal(p1.itemsReturned, 1)
  assert.ok(fullPreview.items.every((i) => typeof i.templateId === 'string' && i.templateId.length > 0), 'templateId mapped')
  assert.equal((await env.call({ action: 'plan_batch', batchLimit: 1 })).truncatedByLimit, true)
  // 0.16.1: shared limit acts as preview size when itemsLimit is omitted.
  const byLimit = await env.call({ action: 'plan_batch', limit: 1 })
  assert.equal(byLimit.ok, true)
  assert.equal(byLimit.itemsLimit, 1)
  assert.equal(byLimit.itemsReturned, 1)
  assert.equal(byLimit.items.length, 1)
  assert.equal(byLimit.plannedCount, 2, 'limit only slices preview; plannedCount unaffected')
  assert.equal(byLimit.batchModelCallBudget, 200)

  // Pure computeBatchPlan with existing notes excludes noted bvids via NOTE_EXISTS.
  const { computeBatchPlan } = await import('../src/job-queue.js')
  const withNotes = computeBatchPlan({
    folders: fullPreview && [{ sourceId: '1001', rule: null, folderState: { knownBvids: [], failures: {} }, entries: [{ bvid: B1, title: 't1' }, { bvid: B4, title: 't4' }] }],
    notes: [{ bvid: B4 }],
    manual: true,
  })
  assert.deepEqual(withNotes.items.map((i) => i.bvid), [B1])
  assert.equal(withNotes.skipsByReason.NOTE_EXISTS, 1)
})

test('F1-2 start_batch explicit items: immediate return, in-item bvid dedupe, idempotencyKey dedupe and forceNew', async (t) => {
  const runCalls = []
  const env = makeLiveEnv(t, {
    runImpl: async ({ request }) => {
      runCalls.push(request)
      await new Promise((r) => setTimeout(r, 40))
      return { ok: true, noteId: 'note_' + request, card: { title: 'T' } }
    },
  })
  const explicit = [
    { bvid: B1, title: '一' },
    { bvid: B1, title: '一（重复）' },
    { bvid: B2, title: '二' },
  ]
  const s1 = await env.call({ action: 'start_batch', items: explicit, idempotencyKey: 'batch-k1' })
  assert.equal(s1.ok, true)
  assert.equal(s1.total, 2, 'duplicate bvid in explicit items is deduplicated')
  assert.equal(s1.deduplicated, false)

  const s2 = await env.call({ action: 'start_batch', items: explicit, idempotencyKey: 'batch-k1' })
  assert.equal(s2.deduplicated, true)
  assert.equal(s2.jobId, s1.jobId)

  // Empty plan on manual default folders? (folders 1001/1002 not created here → explicit path only)
  const progress = await env.call({ action: 'get_progress', jobId: s1.jobId, waitMs: 0 })
  assert.equal(progress.jobId, s1.jobId)
  assert.equal('items' in progress, false, 'get_progress must never carry full items array')

  await waitUntil(() => runCalls.length === 2, 5000)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(runCalls.length, 2, 'deduplicated start_batch never re-dispatches runner items')
  assert.deepEqual([...runCalls].sort(), [B1, B2].sort())

  const s3 = await env.call({ action: 'start_batch', items: [{ bvid: B3 }], idempotencyKey: 'batch-k1', forceNew: true })
  assert.equal(s3.ok, true)
  assert.notEqual(s3.jobId, s1.jobId, 'forceNew:true creates a fresh job under same idempotencyKey')
})

test('F1-3 get_progress 200 items stays <8KB, waitMs validation & early wake on progress', async (t) => {
  const many = Array.from({ length: 200 }, (_, i) => ({ bvid: 'BV' + String(i).padStart(10, '0'), title: 'T' + i }))
  const slowGate = deferred()
  let firstDone = false
  const env = makeLiveEnv(t, {
    runImpl: async ({ request }) => {
      if (request === many[0].bvid) {
        await slowGate.promise
      } else if (request === many[1].bvid) {
        await new Promise((r) => setTimeout(r, 60))
      }
      return { ok: true, noteId: 'n_' + request }
    },
  })
  const started = await env.call({ action: 'start_batch', items: many, concurrency: 2, idempotencyKey: 'big-200' })
  assert.equal(started.ok, true)

  const invalidWaits = [await env.call({ action: 'get_progress', jobId: started.jobId, waitMs: -1 }), await env.call({ action: 'get_progress', jobId: started.jobId, waitMs: 30001 }), await env.call({ action: 'get_progress', jobId: started.jobId, waitMs: 1.5 })]
  assert.ok(invalidWaits.every((r) => r.ok === false && r.error.code === 'INVALID_WAIT_MS'))

  // Start long poll, then finish slow items and verify it wakes BEFORE the 30s timeout.
  const startedAtMs = Date.now()
  const pendingProgress = env.poll.execute({ action: 'get_progress', jobId: started.jobId, waitMs: 30000 }, {})
  firstDone = true
  slowGate.resolve()
  const woken = await pendingProgress
  const elapsed = Date.now() - startedAtMs
  assert.equal(woken.ok, true)
  assert.equal(woken.waitChanged, true, 'long poll wakes on item revision change')
  assert.ok(elapsed < 5000, 'long poll woke early in ' + elapsed + 'ms instead of 30s timeout')

  // Drive job to completion via advance_batch with bounded duration.
  const advanced = await env.call({ action: 'advance_batch', jobId: started.jobId, maxDurationMs: 15000 })
  assert.equal(advanced.status, 'succeeded', JSON.stringify(advanced.counts))
  assert.equal(advanced.counts.done, 200)
  const jsonBytes = Buffer.byteLength(JSON.stringify(advanced), 'utf8')
  assert.ok(jsonBytes < 8192, '200-item finished progress JSON must be <8KB, got ' + jsonBytes)
  assert.equal('items' in advanced, false)
})

test('F1-4 get_result paginates with cursor/nextCursor and itemStatus filter without errors', async (t) => {
  const env = makeLiveEnv(t, {
    runImpl: async ({ request }) => {
      if (request === B2) return { ok: false, code: 'EDITORIAL_MODEL_TIMEOUT', message: 'timeout', retryable: true }
      return { ok: true, noteId: 'n_' + request }
    },
  })
  const s = await env.call({ action: 'start_batch', items: [B1, B2, B3].map((bvid) => ({ bvid })) })
  assert.equal(s.ok, true)
  const finalProgress = await env.call({ action: 'advance_batch', jobId: s.jobId, maxDurationMs: 10000 })
  assert.equal(finalProgress.status, 'succeeded')
  assert.equal(finalProgress.counts.failed, 1)

  const p1 = await env.call({ action: 'get_result', jobId: s.jobId, limit: 2 })
  assert.equal(p1.items.length, 2)
  assert.equal(p1.total, 3)
  assert.equal(p1.hasMore, true)
  const p2 = await env.call({ action: 'get_result', jobId: s.jobId, limit: 2, cursor: p1.nextCursor })
  assert.equal(p2.items.length, 1)
  assert.equal(p2.hasMore, false)
  assert.equal(p2.nextCursor, null)
  const allIds = [...p1.items, ...p2.items].map((i) => i.bvid)
  assert.deepEqual(new Set(allIds), new Set([B1, B2, B3]))

  const onlyFailed = await env.call({ action: 'get_result', jobId: s.jobId, itemStatus: 'failed' })
  assert.equal(onlyFailed.total, 1)
  assert.equal(onlyFailed.items[0].bvid, B2)
  assert.equal(onlyFailed.items[0].retryable, true)
  assert.equal((await env.call({ action: 'get_result', jobId: s.jobId, itemStatus: 'bogus' })).error.code, 'INVALID_ITEM_STATUS')
  assert.equal((await env.call({ action: 'get_result', jobId: s.jobId, limit: 0 })).error.code, 'INVALID_LIMIT')
  assert.equal((await env.call({ action: 'get_result', jobId: s.jobId, limit: 201 })).error.code, 'INVALID_LIMIT')
  assert.equal((await env.call({ action: 'get_progress', jobId: 'job_missing000000' })).error.code, 'JOB_NOT_FOUND')
})

test('F1-5 cancel_batch preserves done items, releases reservations, is idempotent; advance_batch clamps duration', async (t) => {
  const b1Gate = deferred()
  const b2Gate = deferred()
  const pumpArgs = []
  const env = makeLiveEnv(t, {
    runImpl: async ({ request }) => {
      if (request === B1) {
        await b1Gate.promise
        return { ok: true, noteId: 'n_b1' }
      }
      await b2Gate.promise
      return { ok: true, noteId: 'n_other' }
    },
  })
  const queue = env.orchestrator.getBatchQueue()
  const realPump = queue.pumpJob.bind(queue)
  queue.pumpJob = (opts) => { pumpArgs.push(opts); return realPump(opts) }

  const s = await env.call({ action: 'start_batch', items: [{ bvid: B1 }, { bvid: B2 }, { bvid: B3 }], concurrency: 1 })
  b1Gate.resolve()
  await new Promise((r) => setTimeout(r, 80))
  const mid = await env.call({ action: 'get_progress', jobId: s.jobId, waitMs: 0 })
  assert.equal(mid.counts.done, 1, JSON.stringify(mid.counts))

  const badAdvance = await env.call({ action: 'advance_batch', jobId: s.jobId, maxDurationMs: 200000 })
  assert.equal(badAdvance.ok, false)
  assert.equal(badAdvance.error.code, 'INVALID_MAX_DURATION')
  assert.equal(pumpArgs.length, 0, 'invalid advance duration never reaches pumpJob')

  const defAdvancePromise = env.call({ action: 'advance_batch', jobId: s.jobId })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(pumpArgs.length, 1)
  assert.equal(pumpArgs[0].maxDurationMs, 30000, 'advance_batch default budget is 30000ms')
  // Cancel while advance is waiting so it settles quickly.
  const c1 = await env.call({ action: 'cancel_batch', jobId: s.jobId })
  assert.equal(c1.ok, true)
  assert.equal(c1.status, 'cancelled')
  b2Gate.resolve()
  const defAdvance = await defAdvancePromise
  assert.equal(defAdvance.status, 'cancelled')

  const afterCancel = await env.call({ action: 'get_result', jobId: s.jobId })
  const doneRows = afterCancel.items.filter((i) => i.status === 'done')
  assert.equal(doneRows.length, 1)
  assert.equal(doneRows[0].bvid, B1, 'done item is never reset by cancel')
  assert.ok(afterCancel.items.filter((i) => i.bvid !== B1).every((i) => i.status === 'cancelled'))

  const c2 = await env.call({ action: 'cancel_batch', jobId: s.jobId })
  assert.equal(c2.ok, true)
  assert.equal(c2.alreadyFinished, true)
})

test('F1-6 watch bridge: active batch BVs reserved against runCycle (BATCH_RESERVED), CYCLE_RUNNING mutual exclusion, outcome written to watch-state', async (t) => {
  const cycleGate = deferred()
  const cycleBvid = B4
  let useCycleGate = false
  const runCalls = []
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2, B3], 1002: [B4] },
    runImpl: async ({ request }) => {
      runCalls.push(request)
      if (useCycleGate && request === cycleBvid) {
        await cycleGate.promise
      }
      if (request === B3) return { ok: false, code: 'EDITORIAL_MODEL_TIMEOUT', message: 'network timeout', retryable: true }
      if (request === B2) return { ok: true, mode: 'skipped', created: false, assessment: { status: 'not_worthy' } }
      return { ok: true, noteId: 'note_' + request, card: { title: 'T' } }
    },
  })

  // 1) CYCLE_RUNNING rejection: start a real watch cycle holding watch.running with a deferred run.
  useCycleGate = true
  const cyclePromise = env.watch.runCycle({ manual: true, folderIds: ['1002'], limit: 5 })
  await waitUntil(() => env.watch.running === true, 2000)
  const rejected = await env.call({ action: 'start_batch', items: [{ bvid: B1 }] })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'CYCLE_RUNNING')
  cycleGate.resolve()
  await cyclePromise
  useCycleGate = false
  assert.equal(env.watch.running, false)

  // Clear any failure recorded by cycle (none expected since B4 succeeded).
  // 2) Batch reservation blocks concurrent runCycle from picking reserved BVs.
  const slowBatchGate = deferred()
  const origRun = env.orchestrator.run
  env.orchestrator.run = async (input) => {
    if ([B1, B2, B3].includes(input.request)) await slowBatchGate.promise
    return origRun(input)
  }
  const s = await env.call({ action: 'start_batch', items: [{ bvid: B1 }, { bvid: B2 }, { bvid: B3 }] })
  assert.equal(s.ok, true)
  await new Promise((r) => setTimeout(r, 30))

  const overlappingCycle = await env.watch.runCycle({ manual: true, folderIds: ['1001'], limit: 10 })
  assert.equal(overlappingCycle.ok, true)
  const reservedSkips = overlappingCycle.skipped.filter((row) => row.reason === 'BATCH_RESERVED')
  assert.deepEqual(new Set(reservedSkips.map((row) => row.bvid)), new Set([B1, B2, B3]), JSON.stringify(overlappingCycle.skipped))

  slowBatchGate.resolve()
  const doneProgress = await env.call({ action: 'advance_batch', jobId: s.jobId, maxDurationMs: 10000 })
  assert.equal(doneProgress.status, 'succeeded')

  // 3) Outcomes recorded into watch-state: B1 done -> knownBvids, B2 skippedByEditorial -> knownBvids, B3 failed -> failures backoff.
  const persisted = safeJsonRead(env.paths.watchStateFile).data
  const fstate = persisted.folders['fav_1001']
  assert.ok(fstate.knownBvids.includes(B1))
  assert.ok(fstate.knownBvids.includes(B2))
  assert.ok(!fstate.knownBvids.includes(B3))
  assert.equal(fstate.failures[B3]?.code, 'EDITORIAL_MODEL_TIMEOUT')
  assert.equal(fstate.failures[B3]?.attempts >= 1, true)

  // Reservations fully released once settled: subsequent runCycle plans B3 (after backoff cleared) not blocked by BATCH_RESERVED.
  const afterState = safeJsonRead(env.paths.watchStateFile).data
  delete afterState.folders['fav_1001'].failures[B3]
  fs.writeFileSync(env.paths.watchStateFile, JSON.stringify(afterState, null, 2), 'utf8')
  env.watch.getStatus() // force reload only when !started && !running
  const laterCycle = await env.watch.runCycle({ manual: true, folderIds: ['1001'], limit: 10 })
  assert.ok(!laterCycle.skipped.some((row) => row.reason === 'BATCH_RESERVED'), 'reservations released after job settles')
})

test('F1-7 empty deterministic plan returns status:"empty" without creating a job; missing args rejected cleanly', async (t) => {
  const env = makeLiveEnv(t, { entriesBySource: {} })
  const empty = await env.call({ action: 'start_batch' })
  assert.equal(empty.ok, true)
  assert.equal(empty.status, 'empty')
  assert.equal(empty.jobId, null)

  assert.equal((await env.call({ action: 'get_progress' })).error.code, 'INVALID_JOB_ID')
  assert.equal((await env.call({ action: 'get_result' })).error.code, 'INVALID_JOB_ID')
  assert.equal((await env.call({ action: 'cancel_batch' })).error.code, 'INVALID_JOB_ID')
  assert.equal((await env.call({ action: 'advance_batch' })).error.code, 'INVALID_JOB_ID')
  assert.equal((await env.call({ action: 'bogus_action' })).error.code, 'INVALID_POLL_ACTION')
  assert.equal((await env.call({ action: 'start_batch', concurrency: 5, items: [{ bvid: B1 }] })).error.code, 'INVALID_CONCURRENCY')
  assert.equal((await env.call({ action: 'start_batch', items: [{ bvid: '   ' }] })).error.code, 'INVALID_BATCH_ITEMS')
})

test('F1-8 end-to-end real orchestrator.run through queue: real notes, 0-call cache reuse & watch knownBvids sync', async (t) => {
  const env = makeLiveEnv(t, { entriesBySource: { 1001: [B1, B2] } })
  const plan = await env.call({ action: 'plan_batch' })
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.items.map((i) => i.bvid), [B1, B2])
  assert.ok(plan.items.every((i) => i.templateId !== null), 'templateId mapped deterministically')

  const s = await env.call({ action: 'start_batch', idempotencyKey: 'e2e-real-1' })
  assert.equal(s.ok, true)
  assert.equal(s.total, 2)
  let progress = await env.call({ action: 'advance_batch', jobId: s.jobId, maxDurationMs: 20000 })
  if (progress.status !== 'succeeded') {
    progress = await env.call({ action: 'advance_batch', jobId: s.jobId, maxDurationMs: 20000 })
  }
  assert.equal(progress.status, 'succeeded', JSON.stringify(progress))
  assert.equal(progress.counts.done, 2)

  const results = await env.call({ action: 'get_result', jobId: s.jobId })
  assert.equal(results.total, 2)
  assert.ok(results.items.every((row) => row.status === 'done' && typeof row.noteId === 'string' && row.noteId.length > 0), JSON.stringify(results.items))

  const notes = env.store.listNotes()
  assert.equal(notes.length, 2, 'two real notes persisted via real orchestrator.run')
  assert.equal(env.modelCalls.length, 2, 'exactly 1 synthesis model call per video')

  const state = safeJsonRead(env.paths.watchStateFile).data
  assert.ok(state.folders['fav_1001'].knownBvids.includes(B1))
  assert.ok(state.folders['fav_1001'].knownBvids.includes(B2))

  // Re-plan after completion: NOTE_EXISTS filters both, start_batch creates no job and calls 0 model calls.
  const plan2 = await env.call({ action: 'plan_batch' })
  assert.equal(plan2.plannedCount, 0)
  assert.equal(plan2.items.length, 0)
  const s2 = await env.call({ action: 'start_batch' })
  assert.equal(s2.status, 'empty')
  assert.equal(env.modelCalls.length, 2)

  // Cycle default maxDurationMs is 180000 and forwards cleanly.
  const cycleDry = await env.call({ action: 'cycle', dryRun: true })
  assert.equal(cycleDry.ok, true)
})

test('F1-9 review B1: fast-settling & fatal-drained jobs release ALL watch reservations without manual get_progress/cancel', async (t) => {
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2, B3, B4] },
    runImpl: async ({ request }) => {
      if (request === B1) {
        // Instant fast-settling fatal route error: settles in 1-2 microtasks,
        // fatal branch marks B2/B3/B4 failed without ever entering runner.
        return { ok: false, code: 'AUTHORIZED_ROUTE_CHANGED', message: 'route changed', retryable: false }
      }
      throw new Error('runner must not execute remaining items after fatal error')
    },
  })
  const s = await env.call({ action: 'start_batch', items: [{ bvid: B1 }, { bvid: B2 }, { bvid: B3 }, { bvid: B4 }] })
  assert.equal(s.ok, true)
  // Deliberately do NOT call get_progress/advance/cancel to "clean up" for us.
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)
  const q = env.orchestrator.getBatchQueue()
  const listed = q.listJobs({ limit: 5 })
  const jobRow = listed.jobs.find((j) => j.jobId === s.jobId)
  assert.equal(jobRow.status, 'failed')
  assert.equal(jobRow.counts.pending, 0)

  const dry = await env.watch.runCycle({ manual: true, folderIds: ['1001'], dryRun: true })
  assert.equal(dry.ok, true)
  assert.ok(!dry.skipped.some((row) => row.reason === 'BATCH_RESERVED'), 'no leaked BATCH_RESERVED after fatal drain + fast settle')
  assert.deepEqual(env.orchestrator.getActiveBatchBvids(), [])
})

test('F1-10 review B1: crash-recovery resumed job reserves pending/running BVIDs so watch.runCycle never double-runs them', async (t) => {
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2] },
    runImpl: async () => ({ ok: true, noteId: 'unused' }),
  })
  await env.orchestrator.disposeBatchQueue({ cancel: false })
  // Write a simulated crashed on-disk job: B1 was running, B2 already done.
  const jobDir = path.join(env.paths.localDir, 'jobs')
  fs.mkdirSync(jobDir, { recursive: true })
  const stamp = new Date().toISOString()
  const makeItem = (id, bvid, status, noteId = null) => ({
    id, bvid, title: bvid, sourceId: '1001', templateId: 'tutorial', status,
    attempts: 1, noteId, code: null, message: '', retryable: false, durationMs: 10, updatedAt: stamp,
  })
  fs.writeFileSync(path.join(jobDir, 'job_1111111111111111.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'job_1111111111111111',
    idempotencyKey: 'recovered-job',
    status: 'running',
    concurrency: 1,
    options: {},
    items: [makeItem('it_1', B1, 'running'), makeItem('it_2', B2, 'done', 'note_done_b2')],
    createdAt: stamp,
    updatedAt: stamp,
    startedAt: stamp,
    finishedAt: null,
    error: null,
    revision: 3,
  }), 'utf8')
  // Mirror real completed-item bookkeeping: B2's completion had already recorded
  // it in watch-state knownBvids before the simulated crash.
  const priorState = fs.existsSync(env.paths.watchStateFile)
    ? safeJsonRead(env.paths.watchStateFile).data
    : { schemaVersion: 2, folders: {} }
  priorState.folders = priorState.folders || {}
  priorState.folders['fav_1001'] = { knownBvids: [B2], failures: {}, initialized: true }
  fs.writeFileSync(env.paths.watchStateFile, JSON.stringify(priorState, null, 2), 'utf8')

  // Fresh orchestrator instance B sharing the same store + watch (simulating restart).
  const resumeGate = deferred()
  const bCalls = []
  const orchestratorB = createOrchestrator({
    store: env.store,
    config: env.config,
    fetchImpl: async () => new Response('{}', { status: 500 }),
  })
  orchestratorB.run = async ({ request }) => {
    bCalls.push(request)
    if (request === B1) await resumeGate.promise
    return { ok: true, noteId: 'note_' + request, card: { title: 'T' } }
  }
  // Bind watch to B's queue AND make watch.runCycle dispatch through orchestratorB.run.
  env.watch.dispose()
  const watchB = createWatch({
    store: env.store,
    account: { syncFavorites: async () => ({ ok: true }) },
    orchestrator: orchestratorB,
    paths: env.paths,
    sleep: async () => {},
    logger: { warn() {} },
  })
  t.after(async () => {
    resumeGate.resolve()
    try { await orchestratorB.disposeBatchQueue({ cancel: true }) } catch { /* ignore */ }
    watchB.dispose()
  })

  // Trigger lazy init on B's queue via listJobs (binds watch via getBatchQueue({watch:watchB})).
  const queueB = orchestratorB.getBatchQueue({ watch: watchB })
  queueB.listJobs({ limit: 10 })
  // Reservation must be established synchronously before any worker settles.
  assert.ok(orchestratorB.getActiveBatchBvids().includes(B1), 'resumed running item B1 is reserved immediately')
  assert.ok(!orchestratorB.getActiveBatchBvids().includes(B2), 'already done B2 is not reserved by batch')

  await waitUntil(() => bCalls.includes(B1), 2000)
  const cycleWhileResumed = await watchB.runCycle({ manual: true, folderIds: ['1001'], limit: 10 })
  assert.ok(cycleWhileResumed.skipped.some((row) => row.bvid === B1 && row.reason === 'BATCH_RESERVED'), JSON.stringify(cycleWhileResumed.skipped))
  assert.equal(bCalls.filter((b) => b === B1).length, 1, 'runCycle must NOT run B1 concurrently with resumed job')
  assert.equal(bCalls.filter((b) => b === B2).length, 0, 'done item B2 must never be re-run after crash recovery')

  resumeGate.resolve()
  await waitUntil(() => orchestratorB.getActiveBatchBvids().length === 0, 3000)
  assert.deepEqual(orchestratorB.getActiveBatchBvids(), [])
})

test('F1-11 review B2: failure without retryable field is SOFT backoff in watch-state (not dead), explicit retryable:false is dead', async (t) => {
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2] },
    runImpl: async ({ request }) => {
      if (request === B1) return { ok: false, code: 'PIPELINE_FAILED', message: 'network fail without retryable field' }
      return { ok: false, code: 'INVALID_TEMPLATE_DATA', message: 'hard shape error', retryable: false }
    },
  })
  const s = await env.call({ action: 'start_batch', items: [{ bvid: B1, sourceId: '1001' }, { bvid: B2, sourceId: '1001' }] })
  assert.equal(s.ok, true)
  const adv = await env.call({ action: 'advance_batch', jobId: s.jobId, maxDurationMs: 10000 })
  assert.equal(adv.status, 'succeeded')
  assert.equal(adv.counts.failed, 2)

  const state = safeJsonRead(env.paths.watchStateFile).data
  const failures = state.folders['fav_1001'].failures
  assert.ok(failures[B1], 'B1 failure recorded')
  assert.equal(failures[B1].dead, undefined, 'missing retryable must NOT be coerced into hard failure dead-letter')
  assert.equal(typeof failures[B1].nextRetryAt, 'string', 'soft failure gets 1h nextRetryAt backoff')
  assert.ok(!Number.isNaN(Date.parse(failures[B1].nextRetryAt)))
  assert.equal(failures[B2].dead, true, 'explicit retryable:false still marks dead-letter like watch applyOutcome')
})

test('F1-12 review S1: batch outcome (incl. 412/429 hold) finishing during dryRun is queued & replayed, never dropped or written mid-dryRun', async (t) => {
  const itemGate = deferred()
  const itemEntered = deferred()
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B2] },
    runImpl: async () => {
      itemEntered.resolve()
      await itemGate.promise
      return {
        ok: false,
        code: 'RATE_LIMITED',
        httpStatus: 429,
        retryAfterMs: 120000,
        retryable: true,
        message: 'B站 429 限流',
      }
    },
  })
  // Batch is ALREADY running before dryRun starts.
  const s = await env.call({ action: 'start_batch', items: [{ bvid: B2, sourceId: '1001' }] })
  assert.equal(s.ok, true, JSON.stringify(s))
  await itemEntered.promise

  const drySyncGate = deferred()
  const syncEntered = deferred()
  env.account.syncFavorites = async () => {
    syncEntered.resolve()
    await drySyncGate.promise
    return { ok: true }
  }
  const dryPromise = env.watch.runCycle({ dryRun: true, refresh: true, manual: true, folderIds: ['1001'] })
  await syncEntered.promise
  assert.equal(env.watch.running, true)
  const rawStateNow = () => (fs.existsSync(env.paths.watchStateFile) ? fs.readFileSync(env.paths.watchStateFile, 'utf8') : null)
  const stateBeforeDry = rawStateNow()

  // Batch item now finishes with 429 stop WHILE dryRun is blocked in syncFavorites.
  itemGate.resolve()
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)
  // Mid-dryRun: dryRun's own cycle state must NOT have been written to watch-state.
  assert.equal(rawStateNow(), stateBeforeDry, 'watch-state unchanged on disk during blocked dryRun')

  drySyncGate.resolve()
  const dryResult = await dryPromise
  assert.equal(dryResult.ok, true, JSON.stringify(dryResult))

  const persisted = safeJsonRead(env.paths.watchStateFile).data
  assert.ok(persisted.holdUntilAt, 'rate-limit holdUntilAt persisted after dryRun finishes')
  assert.ok(Date.parse(persisted.holdUntilAt) > Date.now() + 60_000, 'hold is ~120s out')
  const failure = persisted.folders['fav_1001']?.failures?.[B2]
  assert.ok(failure, 'batch failure backoff replayed into watch-state after dryRun')
  assert.equal(failure.code, 'RATE_LIMITED')
})

test('F1-13 review S2: cancel_batch keeps reservations for still-aborting in-flight runners until they actually settle', async (t) => {
  const entered = deferred()
  const runnerFinishGate = deferred()
  let concurrentRuns = 0
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1] },
    runImpl: async ({ request }) => {
      concurrentRuns += 1
      entered.resolve()
      // Simulate slow cooperative cleanup ignoring abort until gate opens.
      await runnerFinishGate.promise
      return { ok: false, code: 'EDITORIAL_MODEL_ABORTED', message: 'aborted after cleanup' }
    },
  })
  const s = await env.call({ action: 'start_batch', items: [{ bvid: B1, sourceId: '1001' }] })
  await entered.promise
  const c = await env.call({ action: 'cancel_batch', jobId: s.jobId })
  assert.equal(c.status, 'cancelled')

  // Immediately after cancel returns, runner is still running -> B1 must stay reserved.
  assert.ok(env.orchestrator.getActiveBatchBvids().includes(B1), 'in-flight BVID stays reserved while runner is still aborting')
  const cycleDuringAbort = await env.watch.runCycle({ manual: true, folderIds: ['1001'] })
  assert.ok(cycleDuringAbort.skipped.some((row) => row.bvid === B1 && row.reason === 'BATCH_RESERVED'), 'poll does not re-dispatch still-aborting BVID')
  assert.equal(concurrentRuns, 1)

  runnerFinishGate.resolve()
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)
  assert.deepEqual(env.orchestrator.getActiveBatchBvids(), [])
})

test('F1-14 review S3/S4: start_batch rejects non-BV bvid & bad templateId before run; skips other in-flight BVs; auto-key re-runs after cancel', async (t) => {
  const runRequests = []
  const gate = deferred()
  let currentGate = gate
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2] },
    runImpl: async ({ request, signal }) => {
      runRequests.push(request)
      await Promise.race([
        currentGate.promise,
        new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true })),
      ])
      if (signal?.aborted) return { ok: false, code: 'EDITORIAL_MODEL_ABORTED', message: 'aborted' }
      return { ok: true, noteId: 'n_' + request }
    },
  })
  const badBvid = await env.call({ action: 'start_batch', items: [{ bvid: '辣子鸡' }, { bvid: 'abc' }] })
  assert.equal(badBvid.ok, false)
  assert.equal(badBvid.error.code, 'INVALID_BATCH_ITEMS')
  const badTemplate = await env.call({ action: 'start_batch', items: [{ bvid: B1, templateId: 'Bad Id<script>' }] })
  assert.equal(badTemplate.ok, false)
  assert.equal(badTemplate.error.code, 'INVALID_TEMPLATE_ID')
  assert.equal(runRequests.length, 0, 'invalid explicit items never reach orchestrator.run')

  // Batch 1 starts [B1] (held in-flight by gate).
  const first = await env.call({ action: 'start_batch', items: [{ bvid: B1, sourceId: '1001' }] })
  await waitUntil(() => runRequests.includes(B1), 2000)
  // Batch 2 explicit items overlap [B1 (in-flight), B2 (free)] -> only B2 dispatched.
  const second = await env.call({ action: 'start_batch', items: [{ bvid: B1 }, { bvid: B2 }] })
  assert.equal(second.ok, true)
  assert.equal(second.total, 1, 'overlapping in-flight B1 excluded from second explicit batch')
  assert.equal(second.skippedInFlightCount, 1)
  assert.ok(Array.isArray(second.inFlightJobIds) && second.inFlightJobIds.includes(first.jobId), 'inFlightJobIds points caller to running job')
  const allOverlap = await env.call({ action: 'start_batch', items: [{ bvid: B1 }] })
  assert.equal(allOverlap.status, 'empty')
  assert.equal(allOverlap.jobId, null)
  assert.ok(allOverlap.inFlightJobIds.includes(first.jobId), 'all-overlap empty response still provides inFlightJobIds for tracking')
  // Cancel both jobs while runners abort via signal so nothing completes as noted.
  await env.call({ action: 'cancel_batch', jobId: first.jobId })
  await env.call({ action: 'cancel_batch', jobId: second.jobId })
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)

  // Auto-key re-plan & start_batch after cancellation must NOT return the old cancelled job.
  // Use a fresh gate so r1 stays in-flight until we cancel it mid-flight too.
  const gatePhase2 = deferred()
  currentGate = gatePhase2
  const plan = await env.call({ action: 'plan_batch' })
  assert.equal(plan.plannedCount, 2)
  const r1 = await env.call({ action: 'start_batch' }) // auto key, starts in background
  assert.ok(r1.jobId && r1.jobId !== first.jobId && r1.jobId !== second.jobId)
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length > 0, 2000)
  await env.call({ action: 'cancel_batch', jobId: r1.jobId })
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)
  // Re-run same plan with auto key (no idempotencyKey passed): must create a fresh job, not deduplicate r1!
  const r2 = await env.call({ action: 'start_batch' })
  assert.equal(r2.ok, true)
  assert.equal(r2.deduplicated, false, 'auto-derived key after cancelled terminal job starts a fresh batch')
  assert.notEqual(r2.jobId, r1.jobId)
  await env.call({ action: 'cancel_batch', jobId: r2.jobId })
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)

  // C2: explicit idempotencyKey matching an already-terminal job returns consistent nextAction (not "后台推进中").
  const doneJob = await env.call({ action: 'start_batch', items: [{ bvid: B4 }], idempotencyKey: 'explicit-done-key' })
  // Give doneJob a runner that resolves immediately (B4 not gated by currentGate? currentGate is gatePhase2 unresolved -> cancel after settle or use fresh env call below).
  await env.call({ action: 'cancel_batch', jobId: doneJob.jobId })
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)
  const hitTerminal = await env.call({ action: 'start_batch', items: [{ bvid: B4 }], idempotencyKey: 'explicit-done-key' })
  assert.equal(hitTerminal.deduplicated, true)
  assert.equal(hitTerminal.status, 'cancelled')
  assert.ok(hitTerminal.nextAction.includes('终态') && hitTerminal.nextAction.includes('get_result'), 'terminal hit nextAction tells caller to get_result')
  assert.ok(!hitTerminal.nextAction.includes('已在后台异步推进'), 'terminal hit never claims it is advancing in background')
})

test('F1-15 review N1: dryRun(refresh) hitting 412/429 itself must NOT persist its own holdUntilAt even when deferred batch outcomes flush', async (t) => {
  const env = makeLiveEnv(t, { entriesBySource: { 1001: [B1], 1002: [B3] } })
  env.watch.start() // match production index.js started===true
  const drySyncGate = deferred()
  const syncEntered = deferred()
  env.account.syncFavorites = async () => {
    syncEntered.resolve()
    await drySyncGate.promise
    return { ok: false, code: 'RATE_LIMITED', httpStatus: 429, retryAfterMs: 60000, message: 'dryRun sync hit 412/429' }
  }

  const dryPromise = env.watch.runCycle({ dryRun: true, refresh: true, manual: true, folderIds: ['1001'] })
  await syncEntered.promise

  // Real batch outcome for an item in ANOTHER folder finishes during dryRun -> deferred & replayed in finally.
  const replayRet = env.watch.recordBatchOutcome({ bvid: B3, sourceId: '1002', status: 'done' })
  assert.equal(replayRet.deferred, true)

  drySyncGate.resolve()
  const dryRes = await dryPromise
  assert.equal(dryRes.stoppedBy, 'RATE_LIMITED')
  assert.ok(
    Array.isArray(dryRes.warnings) && dryRes.warnings.some((w) => w.includes('syncFavorites') && w.includes('镜像') && !w.includes('不会写任何本地文件')),
    '0.16.1: dryRun+refresh warning no longer claims zero local writes',
  )

  const persisted = safeJsonRead(env.paths.watchStateFile).data
  assert.ok(persisted.folders['fav_1002']?.knownBvids?.includes(B3), 'genuine deferred batch outcome IS persisted')
  assert.equal(persisted.holdUntilAt ?? null, null, 'dryRun own 412/429 hold must NEVER be persisted to disk')
  assert.ok(persisted.folders['fav_1001']?.knownBvids?.includes(B1) !== true, 'dryRun did not mark B1 known')
  assert.equal(fs.existsSync(env.paths.watchStateFile), true)
})

test('F1-16 review N2: terminal job files on disk with residual running items normalize to settled; dispose({cancel:true}) persists running:0', async (t) => {
  const env = makeLiveEnv(t, {})
  const jobDir = path.join(env.paths.localDir, 'jobs')
  fs.mkdirSync(jobDir, { recursive: true })
  const stamp = new Date().toISOString()
  const makeItem = (id, bvid, status, noteId = null) => ({
    id, bvid, title: bvid, sourceId: '1001', templateId: null, status,
    attempts: 1, noteId, code: null, message: '', retryable: false, durationMs: 5, updatedAt: stamp,
  })
  fs.writeFileSync(path.join(jobDir, 'job_2222222222222222.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'job_2222222222222222',
    idempotencyKey: 'zombie-cancelled',
    status: 'cancelled',
    concurrency: 1,
    options: {},
    items: [makeItem('it_1', B1, 'done', 'n_b1'), makeItem('it_2', B2, 'running')],
    createdAt: stamp,
    updatedAt: stamp,
    startedAt: stamp,
    finishedAt: stamp,
    error: null,
    revision: 2,
  }), 'utf8')

  const queue = env.orchestrator.getBatchQueue()
  const p = await queue.getProgress({ jobId: 'job_2222222222222222', waitMs: 0 })
  assert.equal(p.status, 'cancelled')
  assert.equal(p.counts.running, 0, 'residual running item normalized to cancelled on load')
  assert.equal(p.counts.cancelled, 1)
  assert.equal(p.counts.done, 1, 'done item preserved on zombie normalization')
  // Terminal get_progress with default 20s wait must NOT hang for 20s on zombie state.
  const t0 = Date.now()
  const viaTool = await env.call({ action: 'get_progress', jobId: 'job_2222222222222222' })
  assert.ok(Date.now() - t0 < 3000, 'tool get_progress default waitMs must return fast on settled terminal job')
  assert.equal(viaTool.counts.running, 0)
  const cAgain = await env.call({ action: 'cancel_batch', jobId: 'job_2222222222222222' })
  assert.equal(cAgain.alreadyFinished, true)
  assert.equal(cAgain.counts.running, 0)

  // dispose({cancel:true}) with in-flight runner must persist running:0 so a fresh instance never sees zombie.
  const gate = deferred()
  env.orchestrator.run = async () => { await gate.promise; return { ok: true } }
  const live = await queue.startBatch({ items: [{ bvid: B3, title: 'B3' }] })
  await new Promise((r) => setTimeout(r, 30))
  await queue.dispose({ cancel: true })
  gate.resolve()
  const rawDisk = JSON.parse(fs.readFileSync(path.join(jobDir, live.jobId + '.json'), 'utf8'))
  const diskProgressCounts = rawDisk.items.reduce((acc, it) => { acc[it.status] = (acc[it.status] || 0) + 1; return acc }, {})
  assert.equal(diskProgressCounts.running ?? 0, 0, 'dispose({cancel:true}) persists 0 running items on disk')
  assert.equal(diskProgressCounts.pending ?? 0, 0)
  assert.equal(diskProgressCounts.cancelled, 1)
})

test('F1-17 0.16.1: crash-resumed job on disk is initialized before plan_batch / first start_batch exclude in-flight BVs', async (t) => {
  const gateB1 = deferred()
  const gateB2 = deferred()
  const calls = []
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2] },
    runImpl: async ({ request }) => {
      calls.push(request)
      if (request === B1) await gateB1.promise
      if (request === B2) await gateB2.promise
      return { ok: true, noteId: 'note_' + request, card: { title: 'T' } }
    },
  })
  // Simulated crash-left job written BEFORE any queue method / tool action ran
  // (so the queue instance in env is still uninitialized).
  const jobDir = path.join(env.paths.localDir, 'jobs')
  fs.mkdirSync(jobDir, { recursive: true })
  const stamp = new Date().toISOString()
  fs.writeFileSync(path.join(jobDir, 'job_3333333333333333.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'job_3333333333333333',
    idempotencyKey: 'crash-left-inflight',
    status: 'running',
    concurrency: 1,
    options: {},
    items: [{
      id: 'it_1', bvid: B1, title: B1, sourceId: '1001', templateId: 'tutorial', status: 'running',
      attempts: 1, noteId: null, code: null, message: '', retryable: false, durationMs: 0, updatedAt: stamp,
    }],
    createdAt: stamp,
    updatedAt: stamp,
    startedAt: stamp,
    finishedAt: null,
    error: null,
    revision: 2,
  }), 'utf8')

  // First action after restart is plan_batch: must initialize the queue, resume
  // the crash-left job and exclude its B1 as BATCH_IN_FLIGHT (B2 remains planned).
  const plan = await env.call({ action: 'plan_batch', itemsLimit: 10 })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.equal(plan.skipsByReason.BATCH_IN_FLIGHT, 1, 'crash-resumed B1 counted as BATCH_IN_FLIGHT')
  assert.ok(!plan.items.some((i) => i.bvid === B1), 'crash-resumed B1 is not planned again')
  assert.ok(plan.items.some((i) => i.bvid === B2), 'free B2 still planned')
  await waitUntil(() => calls.includes(B1), 2000)

  // Explicit items without an explicit idempotencyKey: B1 (in-flight from the
  // recovered job) must be skipped; only free B2 enters the new batch.
  const started = await env.call({ action: 'start_batch', items: [{ bvid: B1 }, { bvid: B2 }] })
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(started.total, 1, 'overlap with crash-resumed job excluded; only B2 dispatched')
  assert.equal(started.skippedInFlightCount, 1)
  assert.ok(started.inFlightJobIds.includes('job_3333333333333333'), 'inFlightJobIds exposes the recovered job')
  await waitUntil(() => calls.includes(B2), 2000)

  // All remaining plan items are now in-flight: plan-mode empty result still
  // carries inFlightJobIds so the caller can track the original jobs.
  const allBusy = await env.call({ action: 'plan_batch', itemsLimit: 10 })
  assert.equal(allBusy.ok, true, JSON.stringify(allBusy))
  assert.equal(allBusy.plannedCount, 0)
  assert.equal(allBusy.skipsByReason.BATCH_IN_FLIGHT, 2)
  assert.ok(Array.isArray(allBusy.inFlightJobIds) && allBusy.inFlightJobIds.includes('job_3333333333333333'))
  assert.ok(allBusy.inFlightJobIds.includes(started.jobId))
  assert.ok(typeof allBusy.nextAction === 'string' && allBusy.nextAction.includes('get_progress'))

  gateB1.resolve()
  gateB2.resolve()
  await waitUntil(() => env.orchestrator.getActiveBatchBvids().length === 0, 3000)
  assert.equal(calls.filter((b) => b === B1).length, 1, 'B1 ran exactly once (recovered job only)')
  assert.equal(calls.filter((b) => b === B2).length, 1, 'B2 ran exactly once (new job only)')
})

test('F1-18 0.16.1: budget exhaustion stops at boundary, unrun items stay resumable (not dead-lettered)', async (t) => {
  const calls = []
  let firstJob = true
  const env = makeLiveEnv(t, {
    entriesBySource: { 1001: [B1, B2, B3] },
    configExtra: { editorial: { runtime: { maxModelCallsPerBatch: 1 } } },
    runImpl: async ({ request }) => {
      calls.push(request)
      if (firstJob && request === B1) {
        return { ok: false, code: 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED', message: '批次模型调用预算已用完', retryable: false }
      }
      return { ok: true, noteId: 'n_' + request, card: { title: 'T' } }
    },
  })
  const started = await env.call({
    action: 'start_batch',
    items: [{ bvid: B1, sourceId: '1001' }, { bvid: B2, sourceId: '1001' }, { bvid: B3, sourceId: '1001' }],
    concurrency: 1,
  })
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(started.batchModelCallBudget, 1)
  assert.ok(typeof started.budgetHint === 'string' && started.budgetHint.includes('BATCH_BUDGET_PAUSED'), 'budget hint explains graceful stop')
  const adv = await env.call({ action: 'advance_batch', jobId: started.jobId, maxDurationMs: 5000 })
  assert.equal(adv.status, 'failed')
  assert.equal(adv.error.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(adv.counts.failed, 1)
  assert.equal(adv.counts.cancelled, 2, '未执行条目为 cancelled 而非 failed')
  assert.equal(adv.counts.pending, 0)
  assert.equal(calls.length, 1, 'budget stop halts dispatch of remaining items')
  const rows = Object.fromEntries((await env.call({ action: 'get_result', jobId: started.jobId, limit: 10 })).items.map((r) => [r.bvid, r]))
  assert.equal(rows[B1].status, 'failed')
  assert.equal(rows[B1].code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(rows[B2].status, 'cancelled')
  assert.equal(rows[B2].code, 'BATCH_BUDGET_PAUSED')
  assert.equal(rows[B3].status, 'cancelled')
  assert.equal(rows[B3].code, 'BATCH_BUDGET_PAUSED')

  // Budget-exhausted / unrun items are NOT poisoned into watch failures/dead letters.
  const statePath = env.paths.watchStateFile
  const failures = fs.existsSync(statePath) ? (safeJsonRead(statePath).data?.folders?.fav_1001?.failures ?? {}) : {}
  assert.equal(failures[B1], undefined, 'budget-exhausted item must not be dead-lettered in watch-state')
  assert.equal(failures[B2], undefined)
  assert.equal(failures[B3], undefined)

  // A fresh start_batch (auto key; old job is terminal) can continue the remaining work.
  firstJob = false
  const again = await env.call({ action: 'start_batch' })
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.deduplicated, false, 'terminal budget-stopped job does not swallow the next start_batch')
  assert.equal(again.total, 3)
  const adv2 = await env.call({ action: 'advance_batch', jobId: again.jobId, maxDurationMs: 5000 })
  assert.equal(adv2.status, 'succeeded')
  assert.equal(adv2.counts.done, 3)
})
