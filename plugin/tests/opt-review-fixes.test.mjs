/**
 * Regression tests pinned from the independent Stage 1 code review findings.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { incrementAttemptGate } from '../src/editorial-cache-policy.js'
import { migrateAssessmentFingerprint, recordAssessment } from '../src/editorial-store.js'
import { transcribeViaHostSpeech } from '../src/speech.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createStore } from '../src/store.js'
import { buildManifest } from '../src/snapshots.js'

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('review #4: corrupt attempt-gate file is never overwritten by a partial state', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-gate-corrupt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = { localDir: dir }
  const file = path.join(dir, 'bvid-attempt-gate.json')
  fs.writeFileSync(file, '{broken json sentinel', 'utf8')
  const r = incrementAttemptGate(paths, 'BV1Gx411c7hQ')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'ATTEMPT_GATE_CORRUPT')
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken json sentinel', 'corrupt file left byte-identical')
})

test('review #2: migrateAssessmentFingerprint preserves source identity and deduplicates target key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-mig-dedup-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = { localDir: path.join(dir, 'local') }
  recordAssessment(paths, { bvid: 'BV1Gx411c7hQ', part: 1, status: 'included', fingerprint: 'legacy-fp' })
  recordAssessment(paths, { bvid: 'BV1Gx411c7hQ', part: 1, status: 'included', fingerprint: 'v2-fp', noteId: 'note_target', score: 88 })
  const r = migrateAssessmentFingerprint(paths, {
    bvid: 'BV1Gx411c7hQ', part: 1, fromFingerprint: 'legacy-fp', toFingerprint: 'v2-fp', fingerprintVersion: 2,
  })
  assert.equal(r.ok, true)
  assert.equal(r.record.fingerprint, 'v2-fp')
  assert.equal(r.record.fingerprintVersion, 2)
  assert.equal(r.record.noteId, 'note_target', 'inherits target noteId when source lacks one')
  const onDisk = JSON.parse(fs.readFileSync(path.join(paths.localDir, 'assessments.json'), 'utf8'))
  assert.equal(onDisk.records.length, 1)
  assert.equal(onDisk.records[0].fingerprint, 'v2-fp')
})

function speechProvider(id, extra = {}) {
  return {
    id,
    name: id,
    location: 'host-local',
    languages: ['auto', 'zh', 'zh-CN', 'en'],
    preparation: { phase: 'ready' },
    ...extra,
  }
}

function fakeSpeechService(providers, transcribeImpl) {
  const calls = []
  return {
    calls,
    snapshot: () => ({ providers, selection: null }),
    resolve: (req) => ({ ...req }),
    transcribe: async (spec, signal) => {
      calls.push(spec)
      return transcribeImpl(spec, signal, calls.length)
    },
  }
}

const fakeAsrDeps = () => ({
  downloadAudio: async () => ({ ok: true, path: 'fake-audio.m4a' }),
  decodePcm: async () => ({ ok: true, pcm: Buffer.alloc(32000 * 3, 0x22) }),
})

test('review #3: ASR cache mode allows silent chunks returning empty string and caches them identically', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-silent-'))
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }))
  const texts = ['', '有声部分的字幕文字。', '']
  const service1 = fakeSpeechService([speechProvider('p1', { chunkSeconds: 1 })], async (_s, _sig, n) => ({ text: texts[n - 1] ?? '' }))
  const r1 = await transcribeViaHostSpeech({
    service: service1, providerKind: 'local', providerId: 'p1', language: 'zh-CN', url: 'u',
    cacheDir, deps: fakeAsrDeps(),
  })
  assert.equal(r1.ok, true, 'silent chunk returning "" must not fail whole run: ' + JSON.stringify(r1))
  assert.equal(service1.calls.length, 3)
  assert.equal(JSON.parse(fs.readFileSync(path.join(cacheDir, r1.cacheKey, 'chunk-0.json'), 'utf8')).text, '')

  const service2 = fakeSpeechService([speechProvider('p1', { chunkSeconds: 1 })], async () => ({ text: '不该调用' }))
  const r2 = await transcribeViaHostSpeech({
    service: service2, providerKind: 'local', providerId: 'p1', language: 'zh-CN', url: 'u',
    cacheDir, deps: fakeAsrDeps(),
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.cacheHit, true)
  assert.equal(service2.calls.length, 0)
  assert.deepEqual(r2.subtitles, r1.subtitles)

  // Counterfactual: all chunks empty -> still ASR_EMPTY like legacy (rows.length === 0).
  const emptyService = fakeSpeechService([speechProvider('p1', { chunkSeconds: 1 })], async () => ({ text: '' }))
  const rEmpty = await transcribeViaHostSpeech({
    service: emptyService, providerKind: 'local', providerId: 'p1', language: 'zh-CN', url: 'u',
    cacheDir: cacheDir + '-empty', deps: fakeAsrDeps(),
  })
  assert.equal(rEmpty.ok, false)
  assert.equal(rEmpty.code, 'ASR_EMPTY')
  fs.rmSync(cacheDir + '-empty', { recursive: true, force: true })
})

const UNSORTED_DM_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>', '<i>',
  '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">泡软真的不容易糊</d>',
  '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香</d>',
  '</i>',
].join('')

function mockHttpFetch(url) {
  const target = String(url)
  const json = (body, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, headers: { 'content-type': type } })
  if (/comment\.bilibili\.com\/\d+\.xml/.test(target)) return Promise.resolve(new Response(UNSORTED_DM_XML, { status: 200, headers: { 'content-type': 'text/xml' } }))
  if (/\/x\/v2\/reply/.test(target)) return Promise.resolve(json({ code: 0, data: { replies: [], page: { count: 0 } } }))
  if (/subtitle\/mock-1\.json/.test(target)) return Promise.resolve(json({ body: [{ from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' }, { from: 35.0, to: 37.5, content: '第二次高温复炸让外皮更酥脆。' }] }))
  if (/\/x\/web-interface\/nav/.test(target)) return Promise.resolve(json({ code: -101, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } }))
  if (/\/x\/player\/(?:wbi\/)?v2/.test(target)) return Promise.resolve(json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//i0.hdslb.com/bfs/subtitle/mock-1.json' }] } } }))
  if (/\/x\/web-interface\/view/.test(target)) return Promise.resolve(json({ code: 0, data: { bvid: 'BV1Gx411c7hQ', aid: 778899001, cid: 1122334455, title: '辣子鸡', owner: { name: 'up', mid: 99 }, duration: 52, desc: '', pages: [{ cid: 1122334455, page: 1, part: 'P1', duration: 52 }] } }))
  return Promise.resolve(new Response('no route', { status: 500 }))
}

function makeLlmCtx(responses) {
  const calls = []
  return {
    calls,
    ctx: {
      agentDefaultModel: { currentSelection: () => ({ provider: 'magpie', model: 'qwenwork/flash' }) },
      llm: {
        listProviders() { return [{ id: 'magpie', name: 'M' }] },
        async listModels() { return [{ provider: 'magpie', id: 'qwenwork/flash', name: 'F' }] },
        async resolveModelInfo(provider, model) { return { provider, id: model, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }] } } },
        stream() {
          const item = responses[calls.length]
          calls.push(item)
          return (async function* () {
            yield { type: 'text-delta', text: JSON.stringify(item) }
            yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
    },
  }
}

test('review #2: legacy not_worthy record is migrated and negative-cached even when wantsRerun is true', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-neg-mig-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore({ workspacePath: dir, now: () => new Date('2026-12-10T04:00:00.000Z') })
  const low = { scores: { substance: 8, reuse: 6, evidence: 8, novelty: 5, fit: 4 }, reasons: ['内容水'] }
  const m1 = makeLlmCtx([low, low])
  const cfg = { mode: 'live', snapshot: { enabled: false }, editorial: { assessment: { enabled: true, threshold: 60 }, synthesis: { enabled: true, tier: 'community' } } }
  const o1 = createOrchestrator({ store, now: () => new Date('2026-12-10T04:00:00.000Z'), fetchImpl: mockHttpFetch, config: cfg, ctx: m1.ctx })
  const r1 = await o1.run({ request: 'BV1Gx411c7hQ', explicitRunRerun: true })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.mode, 'skipped')
  assert.equal(typeof r1.legacyFingerprint, 'string')
  assert.equal(m1.calls.length, 1)

  const file = path.join(store.paths.localDir, 'assessments.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const v2Fp = raw.records[0].fingerprint
  assert.notEqual(r1.legacyFingerprint, v2Fp, 'unsorted danmaku must produce distinct legacy fingerprint')
  raw.records[0].fingerprint = r1.legacyFingerprint
  delete raw.records[0].fingerprintVersion
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8')

  // Explicit run has wantsRerun=true: must still read-migrate legacy row and hit negative cache without model call.
  const m2 = makeLlmCtx([low])
  const o2 = createOrchestrator({ store, now: () => new Date('2026-12-10T04:00:00.000Z'), fetchImpl: mockHttpFetch, config: cfg, ctx: m2.ctx })
  const r2 = await o2.run({ request: 'BV1Gx411c7hQ', explicitRunRerun: true })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.mode, 'skipped')
  assert.equal(m2.calls.length, 0, 'legacy negative cache migrated and hit without model call')
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(after.records.some((row) => row.fingerprint === v2Fp && row.fingerprintVersion === 2), true)
})

test('review #1: scheduler disk throttle reads safeJsonRead.data and skips 24h window, runs when absent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const runOnce = async (preState) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-prune-sched-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const store = createStore({ workspacePath: dir, now: () => new Date('2026-12-10T04:00:00.000Z') })
    fs.mkdirSync(store.paths.localDir, { recursive: true })
    const stateFile = path.join(store.paths.localDir, 'snapshot-dup-prune.json')
    if (preState) fs.writeFileSync(stateFile, JSON.stringify(preState), 'utf8')
    const manifest = buildManifest({
      bvid: 'BV1Gx411c7hQ', p: 1, capturedAt: new Date(Date.now() - 3600_000).toISOString(),
      files: { 'meta.json': { bytes: 10, sha256: 'sha256:' + 'a'.repeat(64) } },
      counts: { hotCommentsCaptured: 0, repliesCaptured: 0, subtitles: 2, danmaku: 0 },
      complete: { meta: true, html: false, subtitles: false, danmaku: false, hotComments: false },
      videoBackup: { status: 'off' },
    })
    const collector = { collectForNoteWithReuse: async () => ({ ok: true, status: 'ok', dir: path.join(dir, 'cap'), manifest, warnings: [] }) }
    const m = makeLlmCtx([{
      title: '辣子鸡',
      overview: '字幕要点整理。',
      claims: [{ text: '鸡腿肉切块', evidence: [{ channel: 'transcript', quote: '鸡腿肉带皮切成两厘米见方。' }] }],
    }])
    // Disable assessment so one model call does synthesis; use minimal valid draft via forced tutorial? Keep explicitRunRerun and assessment off.
    const cfg = { mode: 'live', snapshot: { enabled: true, autoPruneDuplicates: true }, editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'basic' } } }
    // Provide full tutorial draft to pass template validation reliably.
    const draft = {
      title: '辣子鸡的做法', overview: '按字幕整理。',
      claims: [
        { text: '鸡腿肉切块', evidence: [{ channel: 'transcript', quote: '鸡腿肉带皮切成两厘米见方。' }] },
        { text: '复炸更酥', evidence: [{ channel: 'transcript', quote: '第二次高温复炸让外皮更酥脆。' }] },
      ],
    }
    m.ctx.llm.stream = () => (async function* () { yield { type: 'text-delta', text: JSON.stringify(draft) }; yield { type: 'finish', reason: { kind: 'stop' } } })()
    const orch = createOrchestrator({ store, now: () => new Date('2026-12-10T04:00:00.000Z'), fetchImpl: mockHttpFetch, config: cfg, ctx: { ...m.ctx, snapshotCollector: collector } })
    const r = await orch.run({ request: 'BV1Gx411c7hQ', explicitRunRerun: true })
    assert.equal(r.ok, true, 'run succeeds to schedule prune: ' + JSON.stringify(r))
    t.mock.timers.tick(3000)
    await flushMicrotasks()
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  }

  const recent = new Date().toISOString()
  const throttled = await runOnce({ lastRunAt: recent, status: 'ok', sentinel: 'keep-me' })
  assert.equal(throttled.sentinel, 'keep-me', 'disk state with fresh lastRunAt must throttle scheduler (prev.data.lastRunAt)')

  const fresh = await runOnce(null)
  assert.equal(fresh.status, 'ok', JSON.stringify(fresh))
  assert.equal(typeof fresh.lastRunAt, 'string')
  assert.equal(typeof fresh.lastAttemptAt, 'string')
})
