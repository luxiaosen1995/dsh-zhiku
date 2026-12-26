/**
 * Editorial self-healing tests: failure classification, bounded transport retry,
 * effort step-down, queue-406 vs content-safety-406, fallback route chains,
 * deterministic quote repair, draft persistence and concurrent commit safety.
 * Offline only: fake fetch and fake llm.stream.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  classifyModelFailure,
  lowerEffortRoute,
  repairDraftEvidence,
  createModelCircuitBreaker,
} from '../src/editorial-selfheal.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { validateEditorialPatch } from '../src/editorial.js'

const fixedNow = () => new Date('2026-12-26T08:00:00.000Z')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-selfheal-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('classifyModelFailure separates queue 406, content-safety 406, timeouts and client errors', () => {
  const queue = classifyModelFailure({ ok: false, code: 'EDITORIAL_MODEL_FAILED', message: '成文模型调用失败：406: WaitingInLine high demand position 3 of the queue' })
  assert.equal(queue.kind, 'queue_busy')
  assert.equal(queue.retrySameRoute, true)
  assert.equal(queue.breakerWorthy, true)

  const safety = classifyModelFailure({ ok: false, code: 'EDITORIAL_MODEL_FAILED', message: "成文模型调用失败：Session blocked, Please clear context try again — Qoder's content safety check refused this conversation (406)" })
  assert.equal(safety.kind, 'content_safety')
  assert.equal(safety.retrySameRoute, false, 'content-safety 406 must never resend the identical prompt to the same route')
  assert.equal(safety.switchRoute, true)
  assert.equal(safety.breakerWorthy, false, 'one flagged video must not trip a model-wide breaker')

  const timeout = classifyModelFailure({ ok: false, code: 'EDITORIAL_MODEL_TIMEOUT' })
  assert.equal(timeout.kind, 'timeout')
  assert.equal(timeout.lowerEffort, true)

  const auth = classifyModelFailure({ ok: false, code: 'EDITORIAL_MODEL_FAILED', message: '401 unauthorized token invalid' })
  assert.equal(auth.kind, 'client_error')
  assert.equal(auth.retrySameRoute, false)

  const aborted = classifyModelFailure({ ok: false, code: 'EDITORIAL_MODEL_ABORTED' })
  assert.equal(aborted.kind, 'aborted')
})

test('lowerEffortRoute steps down through supported efforts only and circuit breaker opens after threshold', async () => {
  const ctx = {
    llm: {
      async resolveModelInfo() {
        return { reasoning: { efforts: ['low', 'medium', 'high', 'max'].map((id) => ({ id })) } }
      },
    },
  }
  const fromMax = await lowerEffortRoute(ctx, { provider: 'p', model: 'm', reasoningEffort: 'max' })
  assert.deepEqual(fromMax, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  const fromMedium = await lowerEffortRoute(ctx, { provider: 'p', model: 'm', reasoningEffort: 'medium' })
  assert.equal(fromMedium.reasoningEffort, 'low')
  const fromLow = await lowerEffortRoute(ctx, { provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.equal(fromLow, null, 'already lowest supported effort stays put')

  let t = 1000
  const breaker = createModelCircuitBreaker({ threshold: 3, cooldownMs: 5000, now: () => t })
  const route = { provider: 'p', model: 'm' }
  breaker.recordFailure(route, true)
  breaker.recordFailure(route, true)
  assert.equal(breaker.canUse(route), true)
  breaker.recordFailure(route, true)
  assert.equal(breaker.canUse(route), false)
  breaker.recordFailure(route, false, 'non-breaker failure does not extend')
  t += 5001
  assert.equal(breaker.canUse(route), true, 'half-open allowed after cooldown')
  breaker.recordFailure(route, true)
  assert.equal(breaker.canUse(route), false, 'failed half-open reopens immediately')
  breaker.recordSuccess(route)
  assert.equal(breaker.canUse(route), true)
})

test('repairDraftEvidence snaps quotes to row.text, fixes wrong ids, and only drops redundant bad community evidence', () => {
  const pack = {
    danmaku: [
      { id: 'd_1', text: '高压锅上汽后小火压十分钟就够了' },
      { id: 'd_2', text: '泡血水至少一个小时去腥' },
    ],
    comments: [{ id: 'c_1', text: '这样压出来确实软烂' }],
  }
  const checkEvidence = (item) => {
    const rows = item.channel === 'danmaku' ? pack.danmaku : pack.comments
    const row = rows.find((r) => r.id === item.id)
    if (!row) return { ok: false, error: 'bad id' }
    return row.text.includes(item.quote) ? { ok: true } : { ok: false, error: 'quote mismatch' }
  }
  const raw = {
    title: '测试标题', overview: '导语',
    claims: [
      { text: 'a', evidence: [{ channel: 'danmaku', id: 'd_1', quote: '高压锅上汽后压十分钟' }] },
      { text: 'b', evidence: [{ channel: 'danmaku', id: 'd_99', quote: '泡血水至少一个小时去腥' }] },
      { text: 'c', evidence: [{ channel: 'danmaku', id: 'd_2', quote: '泡血水' }, { channel: 'danmaku', id: 'd_1', quote: '完全无关的胡说八道内容' }] },
      { text: 'd', evidence: [{ channel: 'danmaku', id: 'd_1', quote: '完全无关的另一句幻觉引文' }] },
      { text: 'e', evidence: [{ channel: 'external', url: 'https://bad-url', quote: '外部引文校验不过不能悄悄删' }] },
    ],
  }
  const result = repairDraftEvidence(raw, { pack, checkEvidence, normalize: (s) => s.replace(/\s+/g, ''), dropUnrepairable: true })
  assert.equal(result.draft.claims[0].evidence[0].quote, pack.danmaku[0].text, 'misphrased quote becomes exact row.text')
  assert.equal(result.draft.claims[1].evidence[0].id, 'd_2', 'correct quote with wrong id finds real danmaku id')
  assert.equal(result.draft.claims[2].evidence.length, 1, 'unrepairable extra community evidence dropped when one valid remains')
  assert.equal(result.draft.claims[3].evidence.length, 1, 'claim with zero surviving evidence keeps its error for model retry')
  assert.equal(result.draft.claims[4].evidence.length, 1, 'external evidence is never silently dropped')
  assert.ok(result.repairedCount >= 2)
  assert.equal(result.droppedCount, 1)
})

test('validateEditorialPatch accepts valid runtime settings and rejects invalid ranges/keys', () => {
  const ok = validateEditorialPatch({ runtime: { concurrency: 4, modelTimeoutRetries: 1, fallbackModels: [{ provider: 'p2', model: 'm2', reasoningEffort: 'low' }] } })
  assert.equal(ok.ok, true)
  assert.equal(ok.patch.runtime.concurrency, 4)
  assert.equal(ok.patch.runtime.fallbackModels.length, 1)
  assert.equal(validateEditorialPatch({ runtime: { concurrency: 0 } }).ok, false)
  assert.equal(validateEditorialPatch({ runtime: { concurrency: 99 } }).ok, false)
  assert.equal(validateEditorialPatch({ runtime: { unknown: 1 } }).ok, false)
  assert.equal(validateEditorialPatch({ runtime: { fallbackModels: [{ provider: 'only-provider' }] } }).ok, false)
})

// ---------------------------------------------------------------------------
// Orchestrator integration with fake fetch + fake model streams
// ---------------------------------------------------------------------------

const SUB_ROWS = [
  { from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' },
  { from: 14.1, to: 16.0, content: '辣椒先用温水泡软再下锅。' },
  { from: 35.0, to: 37.5, content: '第一次炸定型，第二次高温复炸。' },
]
const DANMAKU_XML = [
  '<?xml version="1.0" encoding="UTF-8"?><i>',
  '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮切更香更嫩</d>',
  '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">泡软真的不容易糊</d>',
  '</i>',
].join('')

function makeFetch(bvids = ['BV1Gx411c7hQ']) {
  return async (url) => {
    const target = String(url)
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    if (/\/x\/web-interface\/view/.test(target)) {
      const q = new URL(target).searchParams.get('bvid') || bvids[0]
      return json({ code: 0, data: { bvid: q, aid: 1000 + bvids.indexOf(q), cid: 5000 + bvids.indexOf(q), title: '辣子鸡做法 ' + q, owner: { name: 'up', mid: 1 }, duration: 300, desc: '', pages: [{ cid: 5000 + bvids.indexOf(q), page: 1, part: 'P1', duration: 300 }] } })
    }
    if (/\/x\/web-interface\/nav/.test(target)) {
      return json({ code: -101, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/a.jpg', sub_url: 'https://i0.hdslb.com/bfs/wbi/b.jpg' } } })
    }
    if (/player\/(?:wbi\/)?v2/.test(target)) {
      return json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文（人工字幕）', subtitle_url: '//i0.hdslb.com/bfs/subtitle/s.json' }] } } })
    }
    if (/subtitle\/s\.json/.test(target)) return json({ body: SUB_ROWS })
    if (/comment\.bilibili\.com/.test(target)) return new Response(DANMAKU_XML, { status: 200, headers: { 'content-type': 'text/xml' } })
    if (/\/x\/v2\/reply/.test(target)) return json({ code: 0, data: { replies: [], page: { count: 0 } } })
    return new Response('{}', { status: 200 })
  }
}

function fakeLlm({ script, efforts = ['low', 'medium', 'high', 'max'], extraProviders = ['altB'], delayMs = 0 }) {
  const calls = []
  const providers = ['magpie', ...extraProviders]
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'magpie', model: 'main-m', reasoningEffort: 'high' }) },
    llm: {
      listProviders() { return providers.map((id) => ({ id, name: id })) },
      async listModels(provider) { return [{ id: provider === 'magpie' ? 'main-m' : 'alt-m', provider }] },
      async resolveModelInfo(provider, model) {
        return { provider, id: model, reasoning: { efforts: efforts.map((id) => ({ id })) } }
      },
      stream(options) {
        const index = calls.length
        calls.push(options)
        return (async function* () {
          if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
          const item = script(options, index)
          if (item instanceof Error) throw item
          if (item && item.__finish) {
            if (item.text) yield { type: 'text-delta', text: item.text }
            yield { type: 'finish', reason: item.__finish }
            return
          }
          const text = typeof item === 'string' ? item : JSON.stringify(item)
          yield { type: 'text-delta', text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  return { ctx, calls }
}

const WORTH = { scores: { substance: 26, reuse: 20, evidence: 18, novelty: 11, fit: 9 }, reasons: ['可复现'] }
const DRAFT = {
  title: '辣子鸡的切配与油温要点',
  overview: '依据视频字幕整理切配与复炸要点。',
  claims: [
    { text: '鸡腿肉带皮切块更容易保持口感', evidence: [{ channel: 'transcript', quote: SUB_ROWS[0].content }] },
    { text: '辣椒泡软以后再下锅会更顺手', evidence: [{ channel: 'transcript', quote: SUB_ROWS[1].content }] },
    { text: '复炸能让外皮更加酥脆', evidence: [{ channel: 'transcript', quote: SUB_ROWS[2].content }] },
  ],
}

function makeOrchestrator(t, { script, modelList = ['BV1Gx411c7hQ'], runtime = {}, model = {}, efforts, tier = 'basic' } = {}) {
  const directory = tempDir(t)
  const store = createStore({ workspacePath: directory, now: fixedNow })
  const llm = fakeLlm({ script, efforts, ...model })
  const config = {
    mode: 'live',
    snapshot: { enabled: false },
    editorial: {
      assessment: { enabled: true, model: model.assessModel },
      synthesis: { enabled: true, tier, model: model.synthModel },
      runtime: { retryBackoffMs: 0, circuitBreakerThreshold: 0, ...runtime },
    },
  }
  if (!model.assessModel) delete config.editorial.assessment.model
  if (!model.synthModel) delete config.editorial.synthesis.model
  const orchestrator = createOrchestrator({
    store, now: fixedNow, fetchImpl: makeFetch(modelList), config, ctx: llm.ctx,
  })
  return { directory, store, orchestrator, calls: llm.calls, config }
}

test('transient transport failure is retried and recovers within the same run', async (t) => {
  let synthesisCalls = 0
  const { orchestrator, calls, store } = makeOrchestrator(t, {
    script: (opts, index) => {
      if (index === 0) return WORTH
      synthesisCalls += 1
      if (synthesisCalls === 1) return new Error('ECONNRESET socket hang up')
      return DRAFT
    },
  })
  const result = await orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(result.ok, true)
  assert.equal(result.selfHeal.retries, 1)
  assert.equal(calls.length, 3, 'assessment 1 call + synthesis initial failed + 1 retry = 3 calls')
  assert.equal(store.listNotes().length, 1)
})

test('max-tokens truncation steps reasoningEffort down from max to high on retry', async (t) => {
  let synthAttempts = 0
  const { orchestrator, calls } = makeOrchestrator(t, {
    model: { synthModel: { provider: 'magpie', model: 'main-m', reasoningEffort: 'max' } },
    script: (opts, index) => {
      if (index === 0) return WORTH
      synthAttempts += 1
      if (synthAttempts === 1) return { text: '{"title":', __finish: { kind: 'max-tokens' } }
      return DRAFT
    },
  })
  const result = await orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(result.ok, true)
  assert.equal(calls[1].reasoningEffort, 'max')
  assert.equal(calls[2].reasoningEffort, 'high', 'retry after max-tokens must lower reasoning effort')
})

test('content-safety 406 never resends same prompt on blocked route and switches to runtime fallbackModels without touching settings', async (t) => {
  let callNo = 0
  const seenProviders = []
  const made = makeOrchestrator(t, {
    runtime: { fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }] },
    script: (opts) => {
      callNo += 1
      seenProviders.push(opts.provider + '/' + opts.model)
      if (callNo === 1) return WORTH
      return opts.provider === 'magpie'
        ? new Error("406: Session blocked, Please clear context try again — Qoder's content safety check refused this conversation (HTTP 406)")
        : DRAFT
    },
  })
  const r1 = await made.orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.provider, 'altB')
  assert.equal(r1.model, 'alt-m')
  assert.ok(r1.selfHeal.routeSwitches >= 1)
  assert.ok(seenProviders.includes('altB/alt-m'))
  assert.ok(!seenProviders.slice(1).some((p, i) => i > 0 && p === 'magpie/main-m'), 'blocked magpie synthesis prompt is never resent after content-safety refusal')
  assert.equal(made.config.editorial.synthesis.model, undefined)
  assert.equal(made.config.editorial.runtime.fallbackModels.length, 1)
})

test('misquoted danmaku evidence is repaired to exact original quote and note is saved with EVIDENCE_QUOTE_REPAIRED', async (t) => {
  const dirtyDraft = structuredClone(DRAFT)
  dirtyDraft.claims[0] = {
    text: '观众认为带皮切的鸡腿肉更香',
    evidence: [{ channel: 'danmaku', id: 'd_1', quote: '带皮切的更香更嫩啊' }],
  }
  const { orchestrator, store } = makeOrchestrator(t, {
    tier: 'community',
    script: (opts, index) => (index === 0 ? WORTH : dirtyDraft),
  })
  const result = await orchestrator.run({ request: 'BV1Gx411c7hQ', templateId: 'cornell' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(result.warnings.includes('EVIDENCE_QUOTE_REPAIRED'))
  const note = store.getNote(result.noteId)
  assert.ok(JSON.stringify(note).includes('带皮切更香更嫩'), 'saved evidence uses exact row.text from danmaku')
  assert.ok(!JSON.stringify(note).includes('带皮切的更香更嫩啊'), 'hallucinated paraphrase is never persisted')
})

test('persistent validation failure writes a draft to local/drafts, and a later success clears it', async (t) => {
  let good = false
  const bvid = 'BV1Gx411c7hQ'
  const made = makeOrchestrator(t, {
    runtime: { validationRetries: 0 },
    script: (opts, index) => (index === 0 ? WORTH : good ? DRAFT : { bad: true }),
  })
  let calls = 0
  const dir = made.directory
  const store2 = createStore({ workspacePath: tempDir(t), now: fixedNow })
  const llm2 = fakeLlm({
    script: () => {
      calls += 1
      if (calls % 2 === 1) return WORTH
      return good ? DRAFT : { title: 'x' }
    },
  })
  const o = createOrchestrator({
    store: store2, now: fixedNow, fetchImpl: makeFetch([bvid]),
    config: { mode: 'live', snapshot: { enabled: false }, editorial: { assessment: { enabled: true }, synthesis: { enabled: true, tier: 'basic' }, runtime: { validationRetries: 0, retryBackoffMs: 0 } } },
    ctx: llm2.ctx,
  })
  const failed = await o.run({ request: bvid })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'EDITORIAL_OUTPUT_INVALID')
  const draftFile = path.join(store2.paths.localDir, 'drafts', bvid + '.json')
  assert.equal(fs.existsSync(draftFile), true, 'failed draft is persisted for rescue')
  const savedDraft = JSON.parse(fs.readFileSync(draftFile, 'utf8'))
  assert.ok(Array.isArray(savedDraft.errors) && savedDraft.errors.length > 0)

  good = true
  const ok = await o.run({ request: bvid })
  assert.equal(ok.ok, true)
  assert.equal(fs.existsSync(draftFile), false, 'successful generation clears old failure draft')
})

test('concurrent run calls for the same BVID share one pipeline, different BVIDs overlap and commit safely', async (t) => {
  const bvids = ['BV1Gx411c7hQ', 'BV1Gx411c7hR', 'BV1Gx411c7hS', 'BV1Gx411c7hT']
  const { store, orchestrator, calls } = makeOrchestrator(t, {
    modelList: bvids,
    script: (opts) => (JSON.stringify(opts).includes('overview') ? DRAFT : WORTH),
    model: { delayMs: 25 },
  })
  const same = await Promise.all([
    orchestrator.run({ request: bvids[0] }),
    orchestrator.run({ request: bvids[0] }),
    orchestrator.run({ request: bvids[0] }),
  ])
  assert.ok(same.every((r) => r.ok === true))
  assert.equal(store.listNotes().filter((n) => n.source?.bvid === bvids[0]).length, 1, 'same BVID never duplicates notes')

  const parallel = await Promise.all(bvids.map((b) => orchestrator.run({ request: b })))
  assert.ok(parallel.every((r) => r.ok === true), JSON.stringify(parallel.map((r) => r.code)))
  assert.equal(store.listNotes().length, 4, 'kb.json merge commit has no lost writes under concurrency')
  const kb = JSON.parse(fs.readFileSync(store.paths.kbFile, 'utf8'))
  assert.equal(kb.notes.length, 4)
})

test('synthesis circuit breaker opens after 3 consecutive upstream failures without assessment successes resetting it', async (t) => {
  const bvids = ['BV1Gx411c7hQ', 'BV1Gx411c7hR', 'BV1Gx411c7hS', 'BV1Gx411c7hT']
  let assessCount = 0
  let synthCount = 0
  const store2 = createStore({ workspacePath: tempDir(t), now: fixedNow })
  const llm2 = fakeLlm({
    script: (opts) => {
      if (opts.maxTokens === 8192) { assessCount += 1; return WORTH }
      synthCount += 1
      return new Error('upstream 503 service unavailable')
    },
  })
  const o = createOrchestrator({
    store: store2, now: fixedNow, fetchImpl: makeFetch(bvids),
    config: { mode: 'live', snapshot: { enabled: false }, editorial: { assessment: { enabled: true }, synthesis: { enabled: true, tier: 'basic' }, runtime: { modelTimeoutRetries: 0, retryBackoffMs: 0, circuitBreakerThreshold: 3, circuitBreakerCooldownMs: 60000 } } },
    ctx: llm2.ctx,
  })
  const results = []
  for (const bvid of bvids) results.push(await o.run({ request: bvid }))
  assert.equal(results[0].code, 'EDITORIAL_MODEL_FAILED')
  assert.equal(results[3].code, 'EDITORIAL_MODEL_CIRCUIT_OPEN', '4th video fails fast on breaker without calling synthesis model')
  assert.equal(synthCount, 3, 'only 3 synthesis model calls were made before breaker tripped')
  assert.equal(assessCount, 4, 'assessment stage is not tripped by synthesis breaker')
})

test('circuit breaker with fallbackModels keeps batch producing via fallback route without altering saved settings', async (t) => {
  const bvids = ['BV1Gx411c7hQ', 'BV1Gx411c7hR', 'BV1Gx411c7hS']
  const config = {
    mode: 'live',
    snapshot: { enabled: false },
    editorial: {
      assessment: { enabled: true },
      synthesis: { enabled: true, tier: 'basic', model: { provider: 'magpie', model: 'main-m', reasoningEffort: 'high' } },
      runtime: {
        modelTimeoutRetries: 0, retryBackoffMs: 0, circuitBreakerThreshold: 2, circuitBreakerCooldownMs: 300000,
        fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }],
      },
    },
  }
  const used = []
  const llm = fakeLlm({
    script: (opts) => {
      used.push(opts.provider + '/' + opts.model + ':' + opts.maxTokens)
      if (opts.provider === 'magpie') {
        if (opts.maxTokens === 8192) return WORTH
        return new Error('503 overloaded')
      }
      return opts.maxTokens === 8192 ? WORTH : DRAFT
    },
  })
  const store2 = createStore({ workspacePath: tempDir(t), now: fixedNow })
  const o = createOrchestrator({ store: store2, now: fixedNow, fetchImpl: makeFetch(bvids), config, ctx: llm.ctx })
  const results = []
  for (const b of bvids) results.push(await o.run({ request: b }))
  assert.ok(results.every((r) => r.ok === true), JSON.stringify(results.map((r) => [r.code, r.message])))
  assert.equal(results[0].provider, 'altB')
  // Once breaker opens on magpie synthesis after 2 failures, later videos go straight to fallback without re-probing magpie synthesis.
  const magpieSynthCalls = used.filter((u) => u === 'magpie/main-m:65536').length
  assert.equal(magpieSynthCalls, 2, 'breaker stops further main synthesis dispatches once opened')
  assert.equal(config.editorial.synthesis.model.provider, 'magpie', 'configured primary model stays untouched')
  assert.equal(config.editorial.synthesis.model.reasoningEffort, 'high')
  assert.equal(store2.listNotes().length, 3)
})

test('material cache avoids re-fetching subtitles, danmaku and comments on a retry of the same BVID', async (t) => {
  const bvid = 'BV1Gx411c7hQ'
  let synthAttempts = 0
  const fetchUrls = []
  const baseFetch = makeFetch([bvid])
  const countingFetch = async (url, init) => {
    fetchUrls.push(String(url))
    return baseFetch(url, init)
  }
  const dir = tempDir(t)
  const store2 = createStore({ workspacePath: dir, now: fixedNow })
  const llm = fakeLlm({
    script: (opts) => {
      if (opts.maxTokens === 8192) return WORTH
      synthAttempts += 1
      return synthAttempts === 1 ? new Error('boom') : DRAFT
    },
  })
  const o = createOrchestrator({
    store: store2, now: fixedNow, fetchImpl: countingFetch,
    config: { mode: 'live', snapshot: { enabled: false }, editorial: { assessment: { enabled: true }, synthesis: { enabled: true, tier: 'community' }, runtime: { modelTimeoutRetries: 1, retryBackoffMs: 0 } } },
    ctx: llm.ctx,
  })
  const r = await o.run({ request: bvid })
  assert.equal(r.ok, true)
  const subtitleFetches = fetchUrls.filter((u) => u.includes('subtitle/s.json')).length
  const danmakuFetches = fetchUrls.filter((u) => u.includes('comment.bilibili.com')).length
  assert.equal(subtitleFetches, 1, 'subtitles fetched once despite synthesis retry')
  assert.equal(danmakuFetches, 1, 'danmaku fetched once despite synthesis retry')
})

