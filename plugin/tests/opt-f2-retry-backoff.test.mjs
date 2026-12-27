/**
 * F2 retry-after backoff contract tests: plugin model retries wait
 * max(localBackoff, providerRetryAfterMs) instead of 1.2s or a capped 30s value.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { callEditorialModel } from '../src/editorial.js'
import { classifyModelFailure, retryDelayMsForFailure } from '../src/editorial-selfheal.js'

const BVID = 'BV1Gx411c7hQ'
const DRAFT = {
  title: '辣子鸡',
  overview: '按字幕整理。',
  claims: [{ text: '鸡腿肉切块', evidence: [{ channel: 'transcript', quote: '鸡腿肉带皮切成两厘米见方。' }] }],
  templateId: 'tutorial',
  templateData: {
    outcome: '切块',
    steps: [{ n: 1, title: '切', text: '切', detail: '切', claimId: 'claim_1' }],
  },
}

function mockFetch(url) {
  const t = String(url)
  const j = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
  if (/subtitle\/mock-1\.json/.test(t)) return Promise.resolve(j({ body: [{ from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' }] }))
  if (/\/x\/web-interface\/nav/.test(t)) return Promise.resolve(j({ code: -101, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } }))
  if (/\/x\/player\/(?:wbi\/)?v2/.test(t)) return Promise.resolve(j({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: '//i0.hdslb.com/bfs/subtitle/mock-1.json' }] } } }))
  if (/\/x\/web-interface\/view/.test(t)) return Promise.resolve(j({ code: 0, data: { bvid: BVID, aid: 778899001, cid: 1122334455, title: '辣子鸡', owner: { name: 'up' }, duration: 60, pages: [{ cid: 1122334455 }] } }))
  return Promise.resolve(new Response('nf', { status: 404 }))
}

function makeCtx(streamImpl) {
  const calls = []
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'magpie', model: 'qwenwork/flash' }) },
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: async () => [{ provider: 'magpie', id: 'qwenwork/flash' }],
      resolveModelInfo: async (provider, model) => ({ provider, id: model, reasoning: { efforts: [{ id: 'low' }] } }),
      stream(options) {
        calls.push(Date.now())
        return streamImpl(options, calls.length)
      },
    },
  }
  return { ctx, calls }
}

function okDraftStream() {
  return (async function* () {
    yield { type: 'text-delta', text: JSON.stringify(DRAFT) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

test('F2: thrown transport error carrying providerRetryAfterMs propagates and delays retry to max(local, retryAfter)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-f2-throw-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ workspacePath: dir })
  const retryAfterMs = 1200
  const { ctx, calls } = makeCtx((_options, n) => {
    if (n === 1) {
      return (async function* () {
        const err = new Error('HTTP 429 UserSessionLimitExceeded')
        err.httpStatus = 429
        err.providerRetryAfterMs = retryAfterMs
        throw err
      })()
    }
    return okDraftStream()
  })
  // Local backoff deliberately tiny (10ms) so only providerRetryAfterMs can explain >=1.15s delay.
  const config = {
    mode: 'live', snapshot: { enabled: false },
    editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'basic' }, runtime: { retryBackoffMs: 10, modelTimeoutRetries: 2 } },
  }
  const orch = createOrchestrator({ store, config, ctx, fetchImpl: mockFetch })
  const started = Date.now()
  const r = await orch.run({ request: BVID, explicitRunRerun: true })
  const elapsed = Date.now() - started
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400))
  assert.equal(calls.length, 2, 'one failed attempt + one retried attempt')
  const gapBetweenCalls = calls[1] - calls[0]
  assert.ok(gapBetweenCalls >= retryAfterMs - 60, `retry gap ${gapBetweenCalls}ms must respect providerRetryAfterMs=${retryAfterMs} (local was ~10ms)`)
  assert.ok(elapsed < 8000, 'test completed within bounded time: ' + elapsed)
})

test('F2: finish.kind=error nested failure.providerRetryAfterMs survives safeFailure and transportHints', async (t) => {
  const retryAfterMs = 1000
  const { ctx, calls } = makeCtx((_options, n) => {
    if (n === 1) {
      return (async function* () {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: 'rate limited, retry later',
              status: 429,
              // Pad with >16 extra keys AFTER providerRetryAfterMs to prove priority retention works.
              ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['extraKey' + i, 'v'])),
            },
          },
        }
      })()
    }
    return okDraftStream()
  })
  // Put providerRetryAfterMs at END of object to test priority retention in safeFailure:
  // (rebuild n===1 failure with key inserted after 20 extras)
  const wrappedCtx = {
    ...ctx,
    llm: {
      ...ctx.llm,
      stream(options) {
        calls.push(Date.now())
        if (calls.length === 1) {
          const base = { message: 'rate limited', status: 429 }
          const bigObj = { ...base }
          for (let i = 0; i < 20; i += 1) bigObj['k' + i] = i
          bigObj.providerRetryAfterMs = retryAfterMs // inserted LAST (index 21) — previously sliced off!
          return (async function* () {
            yield { type: 'finish', reason: { kind: 'error', failure: bigObj } }
          })()
        }
        return okDraftStream()
      },
    },
  }
  const direct = await callEditorialModel(wrappedCtx, { route: { provider: 'magpie', model: 'qwenwork/flash' }, system: 's', prompt: 'p', maxTokens: 100 })
  assert.equal(direct.ok, false)
  assert.equal(direct.retryAfterMs, retryAfterMs, 'transportHints extracts retryAfterMs from finish error with late key')
  assert.equal(direct.providerRetryAfterMs, retryAfterMs, 'providerRetryAfterMs also preserved on result')
  const cls = classifyModelFailure(direct)
  assert.equal(cls.kind, 'queue_busy')
  assert.equal(cls.retryAfterMs, retryAfterMs)
})

test('F2 exact R16 scenario via injected sleep: providerRetryAfterMs=60000 sleeps >=60000ms instead of 1.2s', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-f2-60s-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ workspacePath: dir })
  const slept = []
  const { ctx, calls } = makeCtx((_options, n) => {
    if (n === 1) {
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'UserSessionLimitExceeded', status: 429, providerRetryAfterMs: 60000 } } }
      })()
    }
    return okDraftStream()
  })
  const config = {
    mode: 'live', snapshot: { enabled: false },
    editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'basic' }, runtime: { retryBackoffMs: 1200, modelTimeoutRetries: 2 } },
  }
  const orch = createOrchestrator({
    store, config, ctx, fetchImpl: mockFetch,
    sleep: async (ms) => { slept.push(ms) }, // instant injected sleep — pure timing assertion
  })
  const r = await orch.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300))
  assert.equal(calls.length, 2)
  assert.equal(slept.length, 1)
  assert.ok(slept[0] >= 60000, `expected sleep >=60000ms for providerRetryAfterMs=60000, got ${slept[0]}ms`)
  assert.ok(slept[0] <= 120000)
})

test('F2 review S5: providerRetryAfterMs=300000 is not truncated to 120s (sleeps >=300000ms via injected sleep)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-f2-300s-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ workspacePath: dir })
  const slept = []
  const { ctx, calls } = makeCtx((_options, n) => {
    if (n === 1) {
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', status: 429, providerRetryAfterMs: 300000 } } }
      })()
    }
    return okDraftStream()
  })
  const config = {
    mode: 'live', snapshot: { enabled: false },
    editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'basic' }, runtime: { retryBackoffMs: 1200, modelTimeoutRetries: 2 } },
  }
  const orch = createOrchestrator({
    store, config, ctx, fetchImpl: mockFetch,
    sleep: async (ms) => { slept.push(ms) },
  })
  const r = await orch.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300))
  assert.equal(calls.length, 2)
  assert.equal(slept.length, 1)
  assert.ok(slept[0] >= 300000, `expected sleep >=300000ms (no 120s truncation), got ${slept[0]}ms`)
})

test('F2 review S5: garbage providerRetryAfterMs string ("soon") does not mask numeric fallback retryAfterMs', async (t) => {
  const { ctx } = makeCtx(() => (async function* () {
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'limit', status: 429, providerRetryAfterMs: 'soon', retryAfterMs: 45000 },
      },
    }
  })())
  const direct = await callEditorialModel(ctx, { route: { provider: 'magpie', model: 'qwenwork/flash' }, system: 's', prompt: 'p', maxTokens: 100 })
  assert.equal(direct.ok, false)
  assert.equal(direct.retryAfterMs, 45000, 'fallback numeric retryAfterMs still used when providerRetryAfterMs is garbage')
  assert.equal(direct.providerRetryAfterMs, undefined, 'garbage providerRetryAfterMs is not emitted as NaN/invalid value')
})

test('F2 review N3: boolean true / array / false providerRetryAfterMs never convert via Number() to mask numeric retryAfterMs', async (t) => {
  for (const bad of [true, false, [5000], { ms: 5000 }]) {
    const { ctx } = makeCtx(() => (async function* () {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'limit', status: 429, providerRetryAfterMs: bad, retryAfterMs: 45000 },
        },
      }
    })())
    const direct = await callEditorialModel(ctx, { route: { provider: 'magpie', model: 'qwenwork/flash' }, system: 's', prompt: 'p', maxTokens: 100 })
    assert.equal(direct.ok, false)
    assert.equal(direct.retryAfterMs, 45000, `bad=${JSON.stringify(bad)} must not mask retryAfterMs=45000`)
    assert.equal(direct.providerRetryAfterMs, undefined)
  }
})

test('F2 review C3: after a long upstream cooldown sleep, stage retry window is re-checked before firing another call', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-f2-postsleep-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ workspacePath: dir })
  let fakeNow = Date.now()
  t.mock.method(Date, 'now', () => fakeNow)
  const slept = []
  const { ctx, calls } = makeCtx((_options, n) => {
    if (n === 1) {
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'UserSessionLimitExceeded', status: 429, providerRetryAfterMs: 300000 } } }
      })()
    }
    return okDraftStream()
  })
  const config = {
    mode: 'live', snapshot: { enabled: false },
    editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'basic' }, runtime: { retryBackoffMs: 1200, modelTimeoutRetries: 3 } },
  }
  const orch = createOrchestrator({
    store, config, ctx, fetchImpl: mockFetch,
    sleep: async (ms) => { slept.push(ms); fakeNow += 600000 }, // simulate 600s wall elapsed (> 1.5x synthesis timeout 360s)
  })
  const r = await orch.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, false, 'must not dispatch another model call once upstream sleep pushed past stage retry window')
  assert.equal(calls.length, 1, `expected 1 model call (no blind resend after long sleep), got ${calls.length}`)
  assert.equal(slept.length, 1)
  assert.ok(slept[0] >= 300000)
  assert.equal(r.retryable, true, '0.16.1: window exhausted after a transient 429 stays SOFT retryable (never dead-lettered by a forced false)')
})

test('F2 0.16.1: cooldown longer than remaining stage retry window returns SOFT failure immediately without sleeping or re-calling', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-f2-window-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ workspacePath: dir })
  let fakeNow = Date.now()
  t.mock.method(Date, 'now', () => fakeNow)
  const slept = []
  const { ctx, calls } = makeCtx((_options, n) => {
    if (n === 1) {
      // First call itself already consumed 90s; synthesis window is 1.5 * 240s = 360s,
      // so the remaining retry window (270s) is shorter than the 300s Retry-After.
      fakeNow += 90000
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'UserSessionLimitExceeded', status: 429, providerRetryAfterMs: 300000 } } }
      })()
    }
    return okDraftStream()
  })
  const config = {
    mode: 'live', snapshot: { enabled: false },
    editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'basic' }, runtime: { retryBackoffMs: 1200, modelTimeoutRetries: 2 } },
  }
  const orch = createOrchestrator({
    store, config, ctx, fetchImpl: mockFetch,
    sleep: async (ms) => { slept.push(ms) },
  })
  const r = await orch.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, false)
  assert.equal(calls.length, 1, 'no blind retry past the stage window')
  assert.equal(slept.length, 0, 'does not park the worker for 300s when remaining window is shorter')
  assert.equal(r.code, 'EDITORIAL_MODEL_FAILED')
  assert.equal(r.retryable, true, 'soft failure so watch/queue apply backoff instead of dead-letter')
})

test('F2 0.16.1 N3 residual: invalid-only providerRetryAfterMs (array/boolean/blank/object) never coerces into a delay in selfheal', () => {
  for (const bad of [[600000], true, false, '   ', { ms: 600000 }]) {
    const result = {
      code: 'EDITORIAL_MODEL_FAILED',
      message: 'limit HTTP 429',
      failure: { status: 429, providerRetryAfterMs: bad },
    }
    const cls = classifyModelFailure(result)
    assert.equal(cls.retryAfterMs, 0, `bad=${JSON.stringify(bad)} must not coerce into retryAfterMs`)
    assert.equal(
      retryDelayMsForFailure({ localBackoffMs: 1500, result, failureClass: cls }),
      1500,
      `bad=${JSON.stringify(bad)} must fall back to local backoff only`,
    )
  }
  // Valid numeric strings / numbers are still honored, with first valid value winning.
  assert.equal(classifyModelFailure({ code: 'EDITORIAL_MODEL_FAILED', failure: { providerRetryAfterMs: '45000' } }).retryAfterMs, 45000)
  assert.equal(classifyModelFailure({ code: 'EDITORIAL_MODEL_FAILED', failure: { providerRetryAfterMs: [600000], retryAfterMs: 45000 } }).retryAfterMs, 45000)
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 1000, result: { failure: { providerRetryAfterMs: [600000] } } }), 1000)
})
