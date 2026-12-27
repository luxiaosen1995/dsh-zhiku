/**
 * Stage 1 (S1 + S2) integration contract tests, fully offline:
 * - C1 materialHash deduped-sorted set hash + legacy read-time migration + model/tier/prompt key retention
 * - C2 included short-circuit on non-explicit runs with explicit redo penetration and recycle-bin exclusion
 * - C4 per-bvid lifetime attempt gate with forceRetry penetration
 * - B2 snapshot capture reuse wiring through orchestrator run paths
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createStore } from '../src/store.js'
import { createNoteLifecycle } from '../src/note-lifecycle.js'
import { noteContentHash } from '../src/contracts.js'
import {
  createOrchestrator,
  attemptGateFileOf,
  BVID_ATTEMPT_GATE_LIMIT,
} from '../src/orchestrator.js'
import { findAssessment } from '../src/editorial-store.js'
import { buildManifest } from '../src/snapshots.js'

const BVID = 'BV1Gx411c7hQ'
const AID = 778899001
const CID = 1122334455
const fixedNow = () => new Date('2026-12-10T04:00:00.000Z')
const ROUTE = 'magpie'
const MODEL = 'qwenwork/deepseek-flash'

const SUB_ROWS = [
  { from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' },
  { from: 14.1, to: 16.0, content: '辣椒先用温水泡软再下锅。' },
  { from: 21.0, to: 23.0, content: '辣椒先用温水泡软更节省时间。' },
  { from: 35.0, to: 37.5, content: '第一次炸定型，第二次高温复炸。' },
]

const DANMAKU_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<i>',
  '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香</d>',
  '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">泡软真的不容易糊</d>',
  '</i>',
].join('')

const DRAFT_TUTORIAL = {
  title: '辣子鸡的切配、泡椒与复炸顺序',
  overview: '按视频字幕整理成能照做的三步：切块备料、泡软辣椒、高温复炸。',
  claims: [
    { text: '鸡腿肉带皮切块更容易保持口感', evidence: [{ channel: 'transcript', quote: SUB_ROWS[0].content }] },
    { text: '辣椒泡软以后再下锅会更顺手', evidence: [{ channel: 'transcript', quote: SUB_ROWS[1].content }] },
    { text: '复炸能让外皮更加酥脆', evidence: [{ channel: 'transcript', quote: SUB_ROWS[3].content }] },
  ],
  templateId: 'tutorial',
  templateData: {
    outcome: '先把带皮鸡块切好，泡软辣椒再下锅，最后用高温复炸让外皮酥脆。',
    prerequisites: [{ text: '带皮鸡腿肉，切成大小接近的块', detail: '带皮能保住口感，小块更容易受热均匀。', claimId: 'claim_1' }],
    principles: [{ text: '辣椒先泡软再下锅，味道更容易出来', detail: '泡软以后下锅更顺手，也更不容易炒糊。', claimId: 'claim_2' }],
    steps: [
      { n: 1, title: '切块备料', text: '选带皮鸡腿肉切成大小接近的块。', detail: '切好后大小应当接近，之后受热才均匀。', claimId: 'claim_1' },
      { n: 2, title: '泡软辣椒', text: '把干辣椒提前泡软，再下锅炒。', detail: '泡软后更容易出味。', claimId: 'claim_2' },
      { n: 3, title: '高温复炸', text: '第一遍炸熟后升高油温，再下锅复炸一次。', detail: '复炸后外皮应当更酥脆。', claimId: 'claim_3' },
    ],
    pitfalls: [{ text: '不要省略复炸这一步', detail: '不复炸外皮不够酥脆。', claimId: 'claim_3' }],
    practice: { todo: [{ text: '按顺序完成切块、泡椒和复炸', done: false }] },
  },
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-opt-s1s2-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function mockFetch(routes, calls = []) {
  return async (url, init = {}) => {
    const target = String(url)
    calls.push({ url: target, init })
    for (const [pattern, handler] of routes) {
      if (!pattern.test(target)) continue
      const result = typeof handler === 'function' ? handler(target, init) : handler
      const value = result && typeof result.then === 'function' ? await result : result
      if (value instanceof Response) return value
      const status = Number(value?.status ?? 200)
      const body = value?.body ?? value?.text ?? ''
      const contentType = value?.contentType === 'text' ? 'text/plain' : 'application/json'
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': contentType },
      })
    }
    return new Response('no mock route for ' + target, { status: 500 })
  }
}

function makeRoutes({ replies = null, reverseDanmaku = false } = {}) {
  const dm = reverseDanmaku
    ? [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<i>',
        '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">泡软真的不容易糊</d>',
        '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香</d>',
        '</i>',
      ].join('')
    : DANMAKU_XML
  return [
    [/comment\.bilibili\.com\/\d+\.xml/, { status: 200, body: dm, contentType: 'text' }],
    [/subtitle\/mock-1\.json/, { status: 200, body: { body: SUB_ROWS } }],
    [/\/x\/web-interface\/nav/, { status: 200, body: { code: -101, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } } }],
    [/\/x\/player\/(?:wbi\/)?v2/, { status: 200, body: { code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文（人工字幕）', subtitle_url: '//i0.hdslb.com/bfs/subtitle/mock-1.json' }] } } } }],
    [/\/x\/v2\/reply/, { status: 200, body: { code: 0, data: { replies: replies || [], page: { count: (replies || []).length } } } }],
    [/\/x\/web-interface\/view/, { status: 200, body: { code: 0, data: { bvid: BVID, aid: AID, cid: CID, title: '川味灶台：辣子鸡的油温与辣椒', owner: { name: '川味灶台', mid: 99 }, duration: 522, desc: '演示用字幕与评论。', pic: '//i0.hdslb.com/bfs/archive/cover.jpg', pages: [{ cid: CID, page: 1, part: 'P1', duration: 522 }] } } }],
  ]
}

function fakeModelCtx(responses, { model = MODEL } = {}) {
  const calls = []
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: ROUTE, model }) },
    llm: {
      listProviders() { return [{ id: ROUTE, name: 'Fake Route' }] },
      async listModels(provider) { return provider === ROUTE ? [{ provider: ROUTE, id: model, name: 'Fake Model' }] : [] },
      async resolveModelInfo(provider, m) {
        if (provider !== ROUTE || m !== model) throw new Error('unknown model')
        return { provider, id: m, name: 'Fake Model', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'medium' } }
      },
      stream(options) {
        calls.push(options)
        const index = calls.length - 1
        const item = responses[index]
        return (async function* () {
          if (item === undefined) throw new Error('unexpected model call ' + (index + 1))
          const value = typeof item === 'function' ? await item(options) : item
          const text = JSON.stringify(value)
          yield { type: 'text-delta', text }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  return { ctx, calls }
}

function baseConfig(extra = {}) {
  return {
    mode: 'live',
    snapshot: { enabled: false },
    editorial: {
      assessment: { enabled: false },
      synthesis: { enabled: true, tier: 'basic', ...(extra.tier ? { tier: extra.tier } : {}), ...(extra.prompt ? { prompt: extra.prompt } : {}) },
    },
    ...extra.config,
  }
}

function makeHarness(t, options = {}) {
  const directory = options.directory || tempDir(t)
  const store = options.store || createStore({ workspacePath: directory, now: fixedNow })
  const manyDrafts = Array.from({ length: 30 }, () => options.draft || DRAFT_TUTORIAL)
  const model = fakeModelCtx(options.responses || manyDrafts, { model: options.model || MODEL })
  const ctx = { ...model.ctx, ...(options.ctxExtra || {}) }
  if (options.collector) ctx.snapshotCollector = options.collector
  const config = options.config || baseConfig(options)
  const orchestrator = createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl: mockFetch(options.routes || makeRoutes(options), []),
    config,
    ctx,
  })
  return { directory, store, orchestrator, model, ctx, config }
}

function makeManifest(bvid = BVID, capturedAt = '2026-12-10T03:50:00.000Z') {
  return buildManifest({
    bvid,
    p: 1,
    capturedAt,
    files: { 'meta.json': { bytes: 10, sha256: 'sha256:' + 'a'.repeat(64) } },
    counts: { hotCommentsCaptured: 0, repliesCaptured: 0, subtitles: 4, danmaku: 2 },
    complete: { meta: true, html: false, subtitles: false, danmaku: false, hotComments: false },
    videoBackup: { status: 'off' },
    now: capturedAt,
  })
}

test('C2: watch auto-poll short-circuits included notes, explicit run / forceRetry / forceRefresh / refresh / redo text all penetrate', async (t) => {
  const h = makeHarness(t)
  const first = await h.orchestrator.run({ request: BVID + ' 做成教程', explicitRunRerun: true })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(h.model.calls.length, 1)
  assert.equal(h.store.listNotes().length, 1)

  // Automatic poll (watch path) reuses existing note with 0 model calls.
  const auto1 = await h.orchestrator.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(auto1.ok, true, JSON.stringify(auto1))
  assert.equal(auto1.noteId, first.noteId)
  assert.equal(auto1.created, false)
  assert.equal(auto1.reusedExistingNote === true || auto1.cached === true, true, JSON.stringify(auto1))
  assert.equal(h.model.calls.length, 1, 'auto poll cache hit must make zero model calls')
  assert.equal(h.store.listNotes().length, 1)

  // Explicit run (default explicitRunRerun) penetrates.
  const explicit = await h.orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(explicit.ok, true, JSON.stringify(explicit))
  assert.equal(h.model.calls.length, 2)

  // Explicit flags penetrate even on watch trigger.
  for (const flag of ['forceRetry', 'forceRefresh', 'refresh']) {
    const before = h.model.calls.length
    const r = await h.orchestrator.run({ request: BVID, trigger: 'watch', explicitRunRerun: false, [flag]: true })
    assert.equal(r.ok, true, flag + ': ' + JSON.stringify(r))
    assert.equal(h.model.calls.length > before, true, flag + ' must penetrate included cache')
  }

  // Natural-language redo intent ("重新生成") penetrates.
  const beforeText = h.model.calls.length
  const redoText = await h.orchestrator.run({ request: BVID + ' 重新生成这篇笔记', trigger: 'watch', explicitRunRerun: false })
  assert.equal(redoText.ok, true, JSON.stringify(redoText))
  assert.equal(h.model.calls.length > beforeText, true, 'text redo intent must penetrate')
})

test('C2: liveNoteExists excludes recycle-bin notes and deleted notes', async (t) => {
  const h = makeHarness(t)
  const first = await h.orchestrator.run({ request: BVID + ' 做成教程', explicitRunRerun: true })
  assert.equal(first.ok, true, JSON.stringify(first))

  // Recycle bin path via real note lifecycle.
  const lifecycle = createNoteLifecycle({ store: h.store })
  const trashed = lifecycle.trashNote({
    noteId: first.noteId,
    baseRevision: noteContentHash(h.store.getNote(first.noteId)),
    confirm: true,
  })
  assert.equal(trashed.ok, true, JSON.stringify(trashed))
  assert.equal(h.store.existsNote(first.noteId), false)

  const afterTrash = await h.orchestrator.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(afterTrash.reusedExistingNote === true, false, 'trashed note must never be returned as reused existing note')
  assert.notEqual(afterTrash.noteId, first.noteId)
  assert.equal(h.store.listNotes().length, 1, 'a fresh active note is produced after trash')

  // Plain deleted note path: point a valid assessment record at a missing noteId.
  const activeId = afterTrash.noteId
  const list = h.store.listNotes()
  assert.equal(list.length, 1)
  // Delete active note via store deleteNote so existsNote is false.
  h.store.deleteNote(activeId)
  assert.equal(h.store.existsNote(activeId), false)
  const afterDelete = await h.orchestrator.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(afterDelete.ok, true, JSON.stringify(afterDelete))
  assert.equal(afterDelete.reusedExistingNote === true, false, 'deleted noteId must not satisfy liveNoteExists')
})

test('C1: materialHash ignores danmaku/comment order, keeps provider/model + tier + prompt dimensions', async (t) => {
  // Use community tier so danmaku rows enter materialHash, and flip their order across two orchestrator instances (fresh materialCache).
  const directory = tempDir(t)
  const store = createStore({ workspacePath: directory, now: fixedNow })
  const cfg1 = baseConfig({ tier: 'community' })
  const m1 = fakeModelCtx([DRAFT_TUTORIAL, DRAFT_TUTORIAL, DRAFT_TUTORIAL, DRAFT_TUTORIAL])
  const o1 = createOrchestrator({
    store, now: fixedNow, fetchImpl: mockFetch(makeRoutes(), []), config: cfg1,
    ctx: { ...m1.ctx, snapshotCollector: null },
  })
  const r1 = await o1.run({ request: BVID + ' 做成笔记', explicitRunRerun: true })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(m1.calls.length, 1)

  // Fresh orchestrator, same store, reversed danmaku order -> same fingerprint -> watch short-circuit.
  const m2 = fakeModelCtx([DRAFT_TUTORIAL, DRAFT_TUTORIAL])
  const o2 = createOrchestrator({
    store, now: fixedNow, fetchImpl: mockFetch(makeRoutes({ reverseDanmaku: true }), []), config: cfg1,
    ctx: { ...m2.ctx },
  })
  const r2 = await o2.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(r2.ok, true)
  assert.equal(r2.reusedExistingNote === true || r2.cached === true, true, JSON.stringify(r2))
  assert.equal(m2.calls.length, 0, 'reordered danmaku must not break cache key')

  // Tier change -> different fingerprint, no cross-tier reuse even on watch.
  const m3 = fakeModelCtx([DRAFT_TUTORIAL, DRAFT_TUTORIAL])
  const o3 = createOrchestrator({
    store, now: fixedNow, fetchImpl: mockFetch(makeRoutes(), []), config: baseConfig({ tier: 'basic' }),
    ctx: { ...m3.ctx },
  })
  const r3 = await o3.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(r3.ok, true, JSON.stringify(r3))
  assert.equal(m3.calls.length, 1, 'tier change must bypass old included cache')
  assert.equal(m3.calls.length >= 1, true)

  // Prompt change -> templateHash in profileFingerprint -> no cross-prompt reuse on watch.
  const dir2 = tempDir(t)
  const store2 = createStore({ workspacePath: dir2, now: fixedNow })
  const m4 = fakeModelCtx([DRAFT_TUTORIAL, DRAFT_TUTORIAL])
  const o4 = createOrchestrator({ store: store2, now: fixedNow, fetchImpl: mockFetch(makeRoutes(), []), config: baseConfig(), ctx: { ...m4.ctx } })
  const r4 = await o4.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r4.ok, true)
  const m5 = fakeModelCtx([DRAFT_TUTORIAL])
  const customPrompt = '<evidence>\n{{evidenceJson}}\n</evidence>\n请按自定义提示词写作。'
  const o5 = createOrchestrator({
    store: store2, now: fixedNow, fetchImpl: mockFetch(makeRoutes(), []),
    config: baseConfig({ prompt: { user: customPrompt } }), ctx: { ...m5.ctx },
  })
  const r5 = await o5.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(r5.ok, true, JSON.stringify(r5))
  assert.equal(m5.calls.length, 1, 'prompt change must not reuse cached note')

  // Model route change -> no cross-model reuse on watch.
  const m6 = fakeModelCtx([DRAFT_TUTORIAL], { model: 'qwenwork/other-model' })
  const o6 = createOrchestrator({ store: store2, now: fixedNow, fetchImpl: mockFetch(makeRoutes(), []), config: baseConfig(), ctx: { ...m6.ctx } })
  const r6 = await o6.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(r6.ok, true, JSON.stringify(r6))
  assert.equal(m6.calls.length, 1, 'provider/model change must not reuse old note')
})

test('C1: legacy fingerprint record is read-migrated to v2 fingerprint without model call', async (t) => {
  const directory = tempDir(t)
  const store = createStore({ workspacePath: directory, now: fixedNow })
  const cfg = baseConfig({ tier: 'community' })
  const m1 = fakeModelCtx([DRAFT_TUTORIAL])
  const reverseRoutes = makeRoutes({ reverseDanmaku: true })
  const o1 = createOrchestrator({ store, now: fixedNow, fetchImpl: mockFetch(reverseRoutes, []), config: cfg, ctx: { ...m1.ctx } })
  const r1 = await o1.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r1.ok, true, JSON.stringify(r1))

  // Compute the legacy order-sensitive materialHash from the exact run-1 sidecar/pack inputs.
  const sidecar = store.readTranscript(r1.noteId)
  assert.ok(sidecar && Array.isArray(sidecar.rows), 'sidecar exists')
  // Instead of guessing pack danmaku arrays, replace the stored fingerprint with legacyFingerprint returned by run 1
  // (orchestrator exposes fingerprintV1 via assessment record or helper). We verify migration by simulating a legacy v1 record:
  // rewrite stored assessment file fingerprint to a distinct legacy value obtained from helper below.
  const assessmentsFile = path.join(store.paths.localDir, 'assessments.json')
  const raw = JSON.parse(fs.readFileSync(assessmentsFile, 'utf8'))
  assert.equal(raw.records.length, 1)
  // Grab legacy fingerprint by running the pure helper exported from orchestrator if available, else derive from record.
  assert.equal(typeof r1.assessment.legacyFingerprint === 'string' || typeof r1.legacyFingerprint === 'string', true,
    'run result or assessment record must expose legacyFingerprint for verifiable read-migration (or use computeEditorialCacheFingerprints)')
  const legacyFp = r1.legacyFingerprint || r1.assessment.legacyFingerprint
  const v2Fp = raw.records[0].fingerprint
  assert.notEqual(legacyFp, v2Fp)
  raw.records[0].fingerprint = legacyFp
  delete raw.records[0].fingerprintVersion
  fs.writeFileSync(assessmentsFile, JSON.stringify(raw, null, 2) + '\n', 'utf8')
  assert.ok(findAssessment(store.paths, { bvid: BVID, part: 1, fingerprint: legacyFp }))

  const m2 = fakeModelCtx([DRAFT_TUTORIAL])
  const o2 = createOrchestrator({ store, now: fixedNow, fetchImpl: mockFetch(makeRoutes({ reverseDanmaku: true }), []), config: cfg, ctx: { ...m2.ctx } })
  const r2 = await o2.run({ request: BVID, trigger: 'watch', explicitRunRerun: false })
  assert.equal(r2.ok, true)
  assert.equal(r2.reusedExistingNote === true || r2.cached === true, true, JSON.stringify(r2))
  assert.equal(m2.calls.length, 0, 'legacy fingerprint hit must migrate and short-circuit without model call')
  const after = JSON.parse(fs.readFileSync(assessmentsFile, 'utf8'))
  assert.equal(after.records.some((row) => row.fingerprint === legacyFp), false, 'legacy fingerprint removed after read migration')
  assert.equal(after.records.some((row) => row.fingerprint === v2Fp && row.fingerprintVersion === 2), true)
})

test('C4: per-bvid lifetime attempt gate stops non-forced attempts past limit and forceRetry bypasses it', async (t) => {
  assert.equal(Number.isInteger(BVID_ATTEMPT_GATE_LIMIT) && BVID_ATTEMPT_GATE_LIMIT >= 5, true)
  const h = makeHarness(t)
  const gateFile = attemptGateFileOf(h.store.paths)
  fs.mkdirSync(path.dirname(gateFile), { recursive: true })
  fs.writeFileSync(gateFile, JSON.stringify({
    schemaVersion: 1,
    bvids: { [BVID]: { attempts: BVID_ATTEMPT_GATE_LIMIT, lastAt: new Date().toISOString(), dead: true } },
  }, null, 2), 'utf8')

  // Use watch trigger so included short-circuit does not apply (no assessment yet anyway).
  const blocked = await h.orchestrator.run({ request: BVID, trigger: 'watch', explicitRunRerun: true })
  assert.equal(blocked.ok, false, JSON.stringify(blocked))
  assert.equal(blocked.code, 'BVID_ATTEMPT_GATE_EXCEEDED')
  assert.equal(blocked.retryable, false)
  assert.equal(h.model.calls.length, 0, 'gate-blocked run must make zero model calls')
  assert.equal(h.store.listNotes().length, 0)
  assert.equal(h.orchestrator.listAssessments().total, 0, 'gate failure must not write a negative cache record')

  // Explicit forceRetry penetrates the lifetime gate.
  const forced = await h.orchestrator.run({ request: BVID, forceRetry: true })
  assert.equal(forced.ok, true, JSON.stringify(forced))
  assert.equal(h.model.calls.length, 1)
})

test('B2: orchestrator snapshot flow uses collectForNoteWithReuse with refresh flags and attaches reused manifest', async (t) => {
  const m1 = makeManifest(BVID, '2026-12-10T03:50:00.000Z')
  const m2 = makeManifest(BVID, '2026-12-10T03:59:00.000Z')
  const reuseInputs = []
  const plainCalls = []
  const collector = {
    collectForNote: async (input) => {
      plainCalls.push(input)
      return { ok: true, status: 'ok', dir: '/tmp/fresh', manifest: m2, warnings: [] }
    },
    collectForNoteWithReuse: async (input) => {
      reuseInputs.push(input)
      if (input.refresh === true) return { ok: true, status: 'ok', dir: '/tmp/fresh', manifest: m2, warnings: [], reusedCapture: false }
      return { ok: true, status: 'reused', dir: '/tmp/reused', manifest: m1, warnings: [], reusedCapture: true }
    },
  }
  const h = makeHarness(t, {
    collector,
    config: baseConfig({ config: { snapshot: { enabled: true } } }),
  })
  const r1 = await h.orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(reuseInputs.length >= 1, true, 'editorial run uses collectForNoteWithReuse')
  assert.equal(h.store.getNote(r1.noteId).snapshot.capturedAt, m1.capturedAt)

  const r2 = await h.orchestrator.run({ request: BVID, refresh: true })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(reuseInputs[reuseInputs.length - 1].refresh, true, 'refresh:true passes refresh through to collector')
  assert.equal(h.store.getNote(r2.noteId).snapshot.capturedAt, m2.capturedAt, 'fresh capture ref attached after refresh')
})
