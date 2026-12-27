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
import { createWatch, defaultWatchRules, defaultWatchState } from '../src/watch.js'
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
  assert.equal(timeout.retrySameRoute, false, 'a full-budget timeout is never resent to the same route')
  assert.equal(timeout.switchRoute, true, 'only an explicitly enabled fallback may still be tried')
  assert.equal(timeout.lowerEffort, false, 'timeout never lowers the authorized effort')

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

function fakeLlm({ script, efforts = ['low', 'medium', 'high', 'max'], extraProviders = ['altB'], delayMs = 0, usageFor = null }) {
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
          if (item && item.__hang) {
            await new Promise((_, reject) => {
              if (options.signal?.aborted) { reject(new Error('aborted')); return }
              options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
            return
          }
          if (item && item.__finish) {
            if (item.text) yield { type: 'text-delta', text: item.text }
            yield { type: 'finish', reason: item.__finish }
            return
          }
          const text = typeof item === 'string' ? item : JSON.stringify(item)
          const usage = typeof usageFor === 'function' ? usageFor(options, index) : usageFor
          if (usage) yield { type: 'usage', usage }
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

function makeOrchestrator(t, { script, modelList = ['BV1Gx411c7hQ'], runtime = {}, model = {}, efforts, tier = 'basic', usageFor = null } = {}) {
  const directory = tempDir(t)
  const store = createStore({ workspacePath: directory, now: fixedNow })
  const llm = fakeLlm({ script, efforts, ...model, usageFor })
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

test('max-tokens truncation retries on the same route without lowering the authorized reasoning effort', async (t) => {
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
  assert.equal(calls[2].reasoningEffort, 'max', 'retry after max-tokens must keep the authorized effort')
  assert.equal(result.selfHeal.effortSteps, 0, 'no silent effort step-down is reported')
  assert.equal(result.selfHeal.routeSwitches, 0)
  assert.deepEqual(result.modelAudit.calls.map((row) => row.stage), ['assessment', 'synthesis', 'synthesis'])
  assert.equal(result.modelAudit.calls.every((row) => row.reasoningEffort === 'max' || row.provider === 'magpie'), true)
})

test('content-safety 406 switches to a fallback route only when the user explicitly enabled fallback', async (t) => {
  let callNo = 0
  const seenProviders = []
  const made = makeOrchestrator(t, {
    runtime: { fallbackEnabled: true, fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }] },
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
  assert.equal(r1.selfHeal.fallbackEnabled, true)
  assert.ok(seenProviders.includes('altB/alt-m'))
  assert.equal(r1.synthesis.provider, 'altB', 'synthesis audit reports the actual fallback provider')
  assert.equal(r1.synthesis.configuredProvider, 'magpie')
  assert.ok(r1.modelAudit.calls.some((row) => row.provider === 'altB' && row.fallback === true))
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
        fallbackEnabled: true, fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }],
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


test('dormant saved fallbackModels are never called when fallbackEnabled is absent; failure stays honest', async (t) => {
  let answered = 0
  const seen = []
  const made = makeOrchestrator(t, {
    runtime: { fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }] },
    script: (opts) => {
      answered += 1
      seen.push(opts.provider + '/' + opts.model + ':' + opts.reasoningEffort)
      if (answered === 1) return WORTH
      return new Error("406: Session blocked, Please clear context try again — Qoder's content safety check refused this conversation (HTTP 406)")
    },
  })
  const r = await made.orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'EDITORIAL_MODEL_FAILED')
  assert.equal(r.provider, 'magpie')
  assert.equal(r.model, 'main-m')
  assert.equal(r.selfHeal.fallbackEnabled, false)
  assert.equal(r.selfHeal.routeSwitches, 0, 'a dormant list is not a route switch authorization')
  assert.equal(r.modelAudit.calls.length, 2)
  assert.equal(r.modelAudit.calls.every((row) => row.provider === 'magpie' && row.model === 'main-m' && row.fallback === false), true)
  assert.deepEqual(seen, ['magpie/main-m:high', 'magpie/main-m:high'], 'assessment + synthesis only; blocked prompt is never resent')
  assert.equal(made.store.listNotes().length, 0, 'no note is fabricated when the only authorized model refuses')
})

test('per-run model-call budget stops before dispatch, counts real usage, and writes sanitized NDJSON audit', async (t) => {
  const usageFor = { inputTokens: 11, outputTokens: 7, totalTokens: 18, cacheReadTokens: 3, cost: 0.012, prompt_tokens: 999, rawSecret: 'must-not-be-copied', nested: { x: 1 } }
  const made = makeOrchestrator(t, {
    usageFor,
    runtime: { maxModelCallsPerRun: 1, fallbackEnabled: true, fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }] },
    script: (opts) => opts.maxTokens === 8192 ? WORTH : DRAFT,
  })
  const r = await made.orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(r.retryable, false)
  assert.equal(r.budget.scope, 'run')
  assert.equal(r.budget.limit, 1)
  assert.equal(r.budget.used, 1)
  assert.equal(r.budget.batchUsed, 1)
  assert.equal(r.requestSent, false, 'budget rejection is not itself a model request')
  assert.equal(made.calls.length, 1, 'assessment consumed the only call; synthesis was never dispatched')
  assert.equal(made.calls[0].maxTokens, 8192)
  assert.equal(r.selfHeal.routeSwitches, 0, 'enabling fallback never bypasses exhausted budget')
  assert.equal(r.modelAudit.budget.runUsed, 1)
  assert.equal(r.modelAudit.budget.runLimit, 1)
  assert.equal(r.modelAudit.budget.batchUsed, 1)
  assert.equal(r.modelAudit.budget.batchLimit, 200)
  assert.equal(r.modelAudit.calls.length, 1)
  const expectedUsage = { inputTokens: 11, outputTokens: 7, totalTokens: 18, cacheReadTokens: 3, cost: 0.012 }
  assert.deepEqual(r.modelAudit.calls[0].usage, expectedUsage)
  assert.equal(r.selfHeal.modelCalls, 0, 'synthesis stage never dispatched; complete run history is in modelAudit')
  assert.equal(r.selfHeal.routeHistory.length, 0)
  assert.equal(made.store.listNotes().length, 0)
  const auditPath = path.join(made.store.paths.localDir, 'model-calls.ndjson')
  const rows = fs.readFileSync(auditPath, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'model-call')
  assert.equal(rows[0].stage, 'assessment')
  assert.equal(rows[0].provider, 'magpie')
  assert.equal(rows[0].model, 'main-m')
  assert.equal(rows[0].reasoningEffort, 'high')
  assert.equal(rows[0].ok, true)
  assert.deepEqual(rows[0].usage, expectedUsage)
  assert.equal(JSON.stringify(rows[0]).includes('rawSecret'), false, 'unknown usage fields are dropped')
  assert.equal(JSON.stringify(rows[0]).includes('prompt_tokens'), false)
})

test('failed dispatched attempts consume per-run budget; retry cannot exceed authorized call count', async (t) => {
  const made = makeOrchestrator(t, {
    runtime: { maxModelCallsPerRun: 2, modelTimeoutRetries: 2 },
    script: (opts, index) => {
      if (index === 0) return WORTH
      if (index === 1) return new Error('ECONNRESET socket hang up')
      return DRAFT
    },
  })
  const r = await made.orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED', 'assessment + one failed synthesis used both calls')
  assert.equal(made.calls.length, 2, 'the successful third attempt is never sent')
  assert.equal(r.selfHeal.retries, 1)
  assert.deepEqual(r.modelAudit.calls.map((row) => [row.stage, row.ok]), [['assessment', true], ['synthesis', false]])
  assert.equal(r.modelAudit.budget.runUsed, 2)
  assert.equal(made.store.listNotes().length, 0, 'no partial or fabricated note on budget stop')
})

test('one lease shares maxModelCallsPerBatch across sequential runs and stops the third before request', async (t) => {
  const bvids = ['BV1Gx411c7hQ', 'BV1Gx411c7hR', 'BV1Gx411c7hS']
  const made = makeOrchestrator(t, {
    modelList: bvids,
    runtime: { maxModelCallsPerBatch: 3, maxModelCallsPerRun: 8, concurrency: 1 },
    script: (opts) => opts.maxTokens === 8192 ? WORTH : DRAFT,
  })
  const lease = made.orchestrator.modelPolicyLease()
  assert.equal(lease.budget.used, 0)
  const r1 = await made.orchestrator.run({ request: bvids[0], modelPolicyLease: lease })
  assert.equal(r1.ok, true, JSON.stringify(r1).slice(0, 500))
  assert.equal(r1.modelAudit.budget.batchUsed, 2)
  assert.equal(lease.budget.used, 2)
  const r2 = await made.orchestrator.run({ request: bvids[1], modelPolicyLease: lease })
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(r2.budget.scope, 'batch')
  assert.equal(r2.budget.limit, 3)
  assert.equal(r2.budget.used, 3)
  assert.equal(r2.budget.batchUsed, 3)
  assert.equal(r2.modelAudit.calls.length, 1, 'second run assessment was the third real call')
  assert.equal(r2.modelAudit.calls[0].stage, 'assessment')
  assert.equal(r2.modelAudit.calls[0].ok, true)
  assert.equal(lease.budget.used, 3)
  assert.equal(made.calls.length, 3, 'second synthesis not dispatched')
  const r3 = await made.orchestrator.run({ request: bvids[2], modelPolicyLease: lease })
  assert.equal(r3.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(r3.budget.scope, 'batch')
  assert.equal(r3.budget.used, 3)
  assert.equal(r3.modelAudit.calls.length, 0)
  assert.equal(made.calls.length, 3, 'third run stopped before its first call')
  assert.equal(lease.budget.used, 3, 'shared budget is never overspent')
  assert.equal(made.store.listNotes().length, 1)
  const rows = fs.readFileSync(path.join(made.store.paths.localDir, 'model-calls.ndjson'), 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  assert.equal(rows.length, 3, 'audit contains exactly the three dispatched calls, not the denied attempts')
})

test('changing authorized model policy mid-run stops before next model call and records expected/actual digests', async (t) => {
  let gaveAnswer = 0
  const made = makeOrchestrator(t, {
    script: (opts, index) => {
      if (index === 0) {
        gaveAnswer += 1
        made.config.editorial.runtime.fallbackEnabled = true
        made.config.editorial.runtime.fallbackModels = [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }]
        return WORTH
      }
      return DRAFT
    },
  })
  const lease = made.orchestrator.modelPolicyLease()
  const r = await made.orchestrator.run({ request: 'BV1Gx411c7hQ', modelPolicyLease: lease })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'AUTHORIZED_ROUTE_CHANGED')
  assert.equal(r.retryable, false)
  assert.equal(r.requestSent, false)
  assert.equal(gaveAnswer, 1)
  assert.equal(made.calls.length, 1, 'synthesis is not dispatched after the authorized route changed')
  assert.equal(r.selfHeal.routeSwitches, 0)
  assert.equal(r.modelAudit.calls.length, 1)
  assert.equal(r.modelAudit.calls[0].stage, 'assessment')
  assert.equal(made.store.listNotes().length, 0)
  const auditPath = path.join(made.store.paths.localDir, 'model-policy-audit.ndjson')
  const rows = fs.readFileSync(auditPath, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  const changed = rows.find((row) => row.kind === 'authorized-route-changed')
  assert.ok(changed)
  assert.equal(changed.expectedDigest, lease.digest)
  assert.notEqual(changed.actualDigest, lease.digest)
  assert.equal(changed.persisted, false)
})

test('poll batch shares one lease: hits batch budget, pauses whole cycle, and does not dispatch remaining videos', async (t) => {
  const bvids = ['BV1Gx411c7hQ', 'BV1Gx411c7hR', 'BV1Gx411c7hS']
  const made = makeOrchestrator(t, {
    modelList: bvids,
    runtime: { maxModelCallsPerBatch: 3, maxModelCallsPerRun: 8, concurrency: 1, modelTimeoutRetries: 0 },
    script: (opts) => opts.maxTokens === 8192 ? WORTH : DRAFT,
  })
  const { store, orchestrator, config } = made
  const paths = store.paths
  const rules = { ...defaultWatchRules(), maxPerRun: 99, folders: { '111': { autoNote: true } } }
  const state = { ...defaultWatchState(), folders: { fav_111: { initialized: true, knownBvids: [], lastSyncAt: null, lastRunAt: null, lastResult: null, failures: {} } } }
  fs.mkdirSync(path.dirname(paths.watchRulesFile), { recursive: true })
  fs.writeFileSync(paths.watchRulesFile, JSON.stringify(rules), 'utf8')
  fs.writeFileSync(paths.watchStateFile, JSON.stringify(state), 'utf8')
  store.saveCollection({ sourceId: 111, title: '测试夹', entries: bvids.map((b) => ({ bvid: b, aid: 1, title: '视频 ' + b })), fetchedAt: fixedNow().toISOString(), updatedAt: fixedNow().toISOString() })
  const watch = createWatch({ store, account: { async syncFavorites() { return { ok: true } } }, orchestrator, config, paths, now: fixedNow, sleep: async () => {}, random: () => 0.5, setTimeout: () => 1, clearTimeout: () => {} })
  t.after(() => watch.dispose())
  const res = await watch.runCycle({ manual: true })
  assert.equal(res.stoppedBy, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED', JSON.stringify({ stoppedBy: res.stoppedBy, failed: res.failed, noted: res.noted }).slice(0, 600))
  assert.equal(made.calls.length, 3, 'two calls for first note + assessment for second; third video never dispatched and second synthesis stopped')
  assert.equal(res.noted.length, 1)
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(store.listNotes().length, 1)
  const persisted = JSON.parse(fs.readFileSync(paths.watchStateFile, 'utf8'))
  assert.equal(persisted.lastCycle.stoppedBy, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
})

test('poll batch uses shared lease: mid-batch authorization change pauses and remaining videos are not called', async (t) => {
  const bvids = ['BV1Gx411c7hQ', 'BV1Gx411c7hR', 'BV1Gx411c7hS']
  let mutated = 0
  const made = makeOrchestrator(t, {
    modelList: bvids,
    runtime: { concurrency: 1, modelTimeoutRetries: 0 },
    script: (opts, index) => {
      if (index === 0) {
        mutated += 1
        made.config.editorial.synthesis.model = { provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }
        return WORTH
      }
      return DRAFT
    },
  })
  const { store, orchestrator, config } = made
  const paths = store.paths
  const rules = { ...defaultWatchRules(), maxPerRun: 99, folders: { '111': { autoNote: true } } }
  const state = { ...defaultWatchState(), folders: { fav_111: { initialized: true, knownBvids: [], lastSyncAt: null, lastRunAt: null, lastResult: null, failures: {} } } }
  fs.mkdirSync(path.dirname(paths.watchRulesFile), { recursive: true })
  fs.writeFileSync(paths.watchRulesFile, JSON.stringify(rules), 'utf8')
  fs.writeFileSync(paths.watchStateFile, JSON.stringify(state), 'utf8')
  store.saveCollection({ sourceId: 111, title: '测试夹', entries: bvids.map((b) => ({ bvid: b, aid: 1, title: '视频 ' + b })), fetchedAt: fixedNow().toISOString(), updatedAt: fixedNow().toISOString() })
  const watch = createWatch({ store, account: { async syncFavorites() { return { ok: true } } }, orchestrator, config, paths, now: fixedNow, sleep: async () => {}, random: () => 0.5, setTimeout: () => 1, clearTimeout: () => {} })
  t.after(() => watch.dispose())
  const res = await watch.runCycle({ manual: true })
  assert.equal(res.stoppedBy, 'AUTHORIZED_ROUTE_CHANGED', JSON.stringify(res.failed).slice(0, 500))
  assert.equal(mutated, 1)
  assert.equal(made.calls.length, 1, 'only the first authorized assessment was dispatched')
  assert.equal(res.noted.length, 0)
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].code, 'AUTHORIZED_ROUTE_CHANGED')
  assert.equal(store.listNotes().length, 0)
  const persisted = JSON.parse(fs.readFileSync(paths.watchStateFile, 'utf8'))
  assert.equal(persisted.lastCycle.stoppedBy, 'AUTHORIZED_ROUTE_CHANGED')
})



test('a full-budget synthesis timeout is not resent to the same route and enters dead letter as retryable:false', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const made = makeOrchestrator(t, {
    script: (opts, index) => (index === 0 ? WORTH : { __hang: true }),
  })
  let settled = false
  const pending = made.orchestrator.run({ request: 'BV1Gx411c7hQ' }).then((value) => { settled = true; return value })
  for (let i = 0; i < 500 && made.calls.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(made.calls.length, 2, 'assessment and synthesis were dispatched')
  assert.equal(settled, false)
  t.mock.timers.tick(240000)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.code, 'EDITORIAL_MODEL_TIMEOUT')
  assert.equal(result.modelStage, 'synthesis')
  assert.equal(result.retryable, false, 'timeout must not be auto-requeued by the watch soft-failure loop')
  assert.equal(result.selfHeal.retries, 0)
  assert.equal(made.calls.filter((row) => row.provider === 'magpie' && row.model === 'main-m').length, 2, 'one assessment + one synthesis; the timed-out synthesis prompt is never resent')
  assert.equal(made.calls.length, 2)
})

test('after a synthesis timeout only an explicitly enabled fallback may be tried, and only once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const made = makeOrchestrator(t, {
    model: { synthModel: { provider: 'magpie', model: 'main-m', reasoningEffort: 'max' } },
    runtime: { fallbackEnabled: true, fallbackModels: [{ provider: 'altB', model: 'alt-m', reasoningEffort: 'low' }] },
    script: (opts, index) => {
      if (index === 0) return WORTH
      if (opts.provider === 'magpie') return { __hang: true }
      return DRAFT
    },
  })
  let settled = false
  const pending = made.orchestrator.run({ request: 'BV1Gx411c7hQ' }).then((value) => { settled = true; return value })
  for (let i = 0; i < 500 && made.calls.length < 2; i += 1) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(made.calls.length, 2)
  t.mock.timers.tick(240000)
  const result = await pending
  assert.equal(settled, true)
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1000))
  assert.equal(result.provider, 'altB', 'the user-enabled fallback produced the note')
  assert.equal(result.model, 'alt-m')
  assert.equal(made.calls.length, 3, 'assessment + one main synthesis timeout + one fallback synthesis')
  assert.equal(made.calls[2].provider, 'altB')
  assert.equal(made.calls.filter((row) => row.provider === 'magpie' && row.model === 'main-m').length, 2, 'main synthesis is not retried after timing out')
  assert.equal(result.selfHeal.routeSwitches, 1)
  assert.equal(result.selfHeal.retries, 1, 'the only retry counter increment is the explicitly enabled fallback switch; no same-route resend happened')
})

test('verbatim subtitle excerpts may begin or end mid-row and across rows, preserving exact text and real video times', async (t) => {
  const partial = structuredClone(DRAFT)
  partial.claims[0].evidence = [{ channel: 'transcript', quote: '带皮切成两厘米' }]
  partial.claims[1].evidence = [{ channel: 'transcript', quote: '泡软再下锅。\n第一次炸定型' }]
  partial.claims[2].evidence = [{ channel: 'transcript', quote: '第二次高温复炸' }]
  const { orchestrator, calls, store } = makeOrchestrator(t, {
    script: (opts, index) => (index === 0 ? WORTH : partial),
  })
  const result = await orchestrator.run({ request: 'BV1Gx411c7hQ' })
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 1200))
  assert.equal(calls.length, 2, 'assessment once + synthesis once; the valid partial-row quote needs no rewrite')
  const note = store.getNote(result.noteId)
  const anchors = Array.isArray(note.anchors) ? note.anchors : []
  const first = anchors.find((row) => row.quote === '带皮切成两厘米')
  assert.ok(first, 'the mid-row quote is kept verbatim as an anchor: ' + JSON.stringify(anchors).slice(0, 800))
  assert.equal(first.start, 12.5)
  assert.equal(first.end, 14)
  const spanning = anchors.find((row) => row.quote === '泡软再下锅。\n第一次炸定型，')
  assert.ok(spanning, 'the cross-row excerpt is kept verbatim with its line break')
  assert.equal(spanning.start, 14.1)
  assert.equal(spanning.end, 37.5)
  const last = anchors.find((row) => row.quote === '第二次高温复炸。')
  assert.ok(last)
  assert.equal(last.start, 35)
  assert.equal(last.end, 37.5)
})
