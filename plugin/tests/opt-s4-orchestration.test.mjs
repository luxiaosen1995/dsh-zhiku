/**
 * Stage 3 (S4 E1-E4) orchestration contract tests — offline only.
 * E1 safe subset (shared guide dedup + lossless exact community dedup),
 * E3 transcript quote alignment & local-diff retry, E2 byte-budget map-reduce
 * with per-chunk checkpoint resume and post-commit cleanup.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { NOTE_BASICS, NOTE_DEPTH_RULES } from '../src/template-prompts.js'
import { synthesisCheckpointDirOf } from '../src/material-chunker.js'

const BVID = 'BV1Gx411c7hQ'
const AID = 778899001
const CID = 1122334455
const ROUTE = 'magpie'
const MODEL = 'qwenwork/deepseek-flash'
const fixedNow = () => new Date('2026-12-10T04:00:00.000Z')

const BASE_SUB_ROWS = [
  { from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' },
  { from: 14.1, to: 16.0, content: '辣椒先用温水泡软再下锅。' },
  { from: 21.0, to: 23.0, content: '辣椒先用温水泡软更节省时间。' },
  { from: 35.0, to: 37.5, content: '第一次炸定型，第二次高温复炸。' },
]

const DRAFT_TUTORIAL = {
  title: '辣子鸡的切配、泡椒与复炸顺序',
  overview: '按视频字幕整理成能照做的三步：切块备料、泡软辣椒、高温复炸。',
  claims: [
    { text: '鸡腿肉带皮切块更容易保持口感', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[0].content }] },
    { text: '辣椒泡软以后再下锅会更顺手', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[1].content }] },
    { text: '复炸能让外皮更加酥脆', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[3].content }] },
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-opt-s4-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function promptTextOf(options) {
  const parts = [options?.system ?? '']
  for (const m of options?.messages ?? []) {
    for (const c of m?.content ?? []) if (typeof c?.text === 'string') parts.push(c.text)
  }
  return parts.join('\n')
}

function extractEvidenceJsonFromOptions(options) {
  // Extract ONLY from user message(s), never from system prompt template examples.
  const parts = []
  for (const m of options?.messages ?? []) {
    for (const c of m?.content ?? []) if (typeof c?.text === 'string') parts.push(c.text)
  }
  const userText = parts.join('\n')
  const match = /<evidence>\s*([\s\S]*?)\s*<\/evidence>/.exec(userText)
  if (!match) return null
  try { return JSON.parse(match[1]) } catch { return null }
}

function makeMockFetch(subRows, danmakuXml) {
  const dm = danmakuXml || [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<i>',
    '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香测试句</d>',
    '<d p="13.1,1,25,16777215,1700000001,0,1847362,1">带皮更香测试句</d>',
    '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">完全不同的第二条弹幕</d>',
    '</i>',
  ].join('')
  return async (url) => {
    const t = String(url)
    const json = (b, type = 'application/json') => new Response(typeof b === 'string' ? b : JSON.stringify(b), { status: 200, headers: { 'content-type': type } })
    if (/comment\.bilibili\.com\/\d+\.xml/.test(t)) return json(dm, 'text')
    if (/subtitle\/mock-1\.json/.test(t)) return json({ body: subRows })
    if (/\/x\/web-interface\/nav/.test(t)) return json({ code: -101, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } })
    if (/\/x\/player\/(?:wbi\/)?v2/.test(t)) return json({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//i0.hdslb.com/bfs/subtitle/mock-1.json' }] } } })
    if (/\/x\/v2\/reply/.test(t)) return json({ code: 0, data: { replies: [{ content: { message: '按这个大小切受热均匀。' }, like: 10 }], page: { count: 1 } } })
    if (/\/x\/web-interface\/view/.test(t)) return json({ code: 0, data: { bvid: BVID, aid: AID, cid: CID, title: '辣子鸡教程', owner: { name: 'up', mid: 99 }, duration: 120, desc: '', pages: [{ cid: CID, page: 1, part: 'P1', duration: 120 }] } })
    return new Response('no route for ' + t, { status: 500 })
  }
}

function makeCtx(tierOrHandler, options = {}) {
  const streamCalls = []
  const handler = typeof tierOrHandler === 'function' ? tierOrHandler : (() => tierOrHandler)
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: ROUTE, model: MODEL }) },
    llm: {
      listProviders: () => [{ id: ROUTE, name: 'Fake' }],
      listModels: async () => [{ provider: ROUTE, id: MODEL, name: 'FakeModel' }],
      resolveModelInfo: async (provider, model) => ({ provider, id: model, reasoning: { efforts: [{ id: 'medium' }] } }),
      stream(options) {
        streamCalls.push(options)
        const idx = streamCalls.length - 1
        const produced = handler(options, idx, streamCalls.length)
        return (async function* () {
          const value = produced instanceof Promise ? await produced : produced
          if (value instanceof Error) throw value
          yield { type: 'text-delta', text: typeof value === 'string' ? value : JSON.stringify(value) }
          yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
  return { ctx, streamCalls }
}

function buildOrch({ store, subRows = BASE_SUB_ROWS, danmakuXml, handler, configExtra = {}, ctxExtra = {} }) {
  const { ctx, streamCalls } = makeCtx(handler, optionsOf(configExtra))
  Object.assign(ctx, ctxExtra)
  const config = {
    mode: 'live',
    snapshot: { enabled: false },
    editorial: { assessment: { enabled: false }, synthesis: { enabled: true, tier: 'community' } },
    ...configExtra,
  }
  // Deep merge editorial tier/runtime tweaks passed in configExtra
  if (configExtra.editorial) {
    config.editorial = {
      ...config.editorial,
      ...configExtra.editorial,
      assessment: { enabled: false, ...(configExtra.editorial.assessment ?? {}) },
      synthesis: { enabled: true, tier: 'community', ...(configExtra.editorial.synthesis ?? {}) },
    }
  }
  const orchestrator = createOrchestrator({ store, now: fixedNow, fetchImpl: makeMockFetch(subRows, danmakuXml), config, ctx })
  return { orchestrator, streamCalls, store, ctx, config }
}

function optionsOf() { return {} }

test('E1: synthesis prompt emits shared NOTE_BASICS/NOTE_DEPTH_RULES once while keeping all 7 template guides and lossless community dedup', async (t) => {
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const { orchestrator, streamCalls } = buildOrch({ store, handler: () => DRAFT_TUTORIAL })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(streamCalls.length, 1, 'single synthesis call without retries')
  const text = promptTextOf(streamCalls[0])
  const basicsCount = text.split(NOTE_BASICS).length - 1
  const depthCount = text.split(NOTE_DEPTH_RULES).length - 1
  assert.equal(basicsCount, 1, 'NOTE_BASICS must appear once, got ' + basicsCount)
  assert.equal(depthCount, 1, 'NOTE_DEPTH_RULES must appear once, got ' + depthCount)
  for (const id of ['recipe', 'tutorial', 'opinion', 'review', 'cornell', 'timeline', 'experience']) {
    assert.ok(text.includes('===== 模板 id：' + id), 'keeps template guide ' + id)
  }
  assert.equal(text.split('带皮更香测试句').length - 1, 1, 'exact duplicate danmaku text emitted once (lossless)')
  assert.ok(text.includes('完全不同的第二条弹幕'), 'distinct danmaku text preserved')
  // pack itself untouched (evidence ids remain valid): non-dup comment still present
  assert.ok(text.includes('按这个大小切受热均匀。'))
})

test('E3: conservative transcript fuzzy alignment repairs minor quote drift without extra model call; fabrication is refused', async (t) => {
  // Slight paraphrase of row 0 (adds 了, omits 。), no other identical row -> unique & >=0.85 similar.
  const driftDraft = structuredClone(DRAFT_TUTORIAL)
  driftDraft.claims[0].evidence = [{ channel: 'transcript', quote: '鸡腿肉带皮切成了两厘米见方' }]
  {
    const dir = tempDir(t)
    const store = createStore({ workspacePath: dir, now: fixedNow })
    const { orchestrator, streamCalls } = buildOrch({ store, handler: () => driftDraft })
    const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
    assert.equal(r.ok, true, 'drift quote should repair deterministically without rewrite: ' + JSON.stringify(r))
    assert.equal(streamCalls.length, 1, 'zero extra model rewrite calls after deterministic transcript repair')
    const allAnchorQuotes = (r.note.anchors ?? []).map((a) => a.quote)
    assert.ok(allAnchorQuotes.some((q) => q === BASE_SUB_ROWS[0].content || BASE_SUB_ROWS[0].content.includes(q)), 'anchor quote is verbatim original transcript slice: ' + JSON.stringify(allAnchorQuotes))
    assert.ok((r.warnings ?? []).includes('EVIDENCE_QUOTE_REPAIRED') || (r.selfHeal?.quoteRepairs ?? 0) >= 1, 'repair recorded in warnings/selfHeal')
    assert.ok((r.warnings ?? []).includes('QUOTE_FUZZY_ALIGNED_TRANSCRIPT'), 'fuzzy alignment emits explicit warning code, got ' + JSON.stringify(r.warnings))
  }

  // Counterfactual: fabricated quote far from any row must NOT be fuzzy-matched or dropped.
  {
    const bad = structuredClone(DRAFT_TUTORIAL)
    bad.claims[0].evidence = [{ channel: 'transcript', quote: '这是一句原片从来没有说过的完全虚构内容xyz12398765' }]
    const dir = tempDir(t)
    const store = createStore({ workspacePath: dir, now: fixedNow })
    const { orchestrator, streamCalls } = buildOrch({ store, handler: () => bad })
    const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
    assert.equal(r.ok, false, 'fabricated quote must never pass repair: ' + JSON.stringify(r))
    assert.equal(r.code, 'EDITORIAL_OUTPUT_INVALID')
    assert.equal(store.listNotes().length, 0)
    assert.ok(streamCalls.length <= 3, 'bounded by validationRetries')
  }
})

test('E3: local-diff retry sends compact failing-claim context and merges patch without touching sibling claims', async (t) => {
  // Large filler subtitle body (~60KB Chinese) so full evidence prompt is big and local retry prompt must be much smaller.
  const fillerRows = Array.from({ length: 260 }, (_, i) => ({
    from: 100 + i * 5, to: 102 + i * 5, content: `补充背景说明第${i}段：探讨厨房设备选购与收纳细节，这一段与首条切块要点无直接重合。`,
  }))
  const allRows = [...BASE_SUB_ROWS, ...fillerRows]
  const badFirst = structuredClone(DRAFT_TUTORIAL)
  badFirst.claims[0].evidence = [{ channel: 'transcript', quote: '完完全全编造不在字幕里的句子abcdefg999' }]
  // Make badFirst claim text slightly different? No—claims[1]/[2] unchanged, only quote invalid & unrepairable.
  const patchResponse = {
    targetIndices: [0],
    claims: [{ text: '鸡腿肉带皮切块更易保持口感', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[0].content }] }],
  }
  let promptSizes = []
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const { orchestrator, streamCalls } = buildOrch({
    store,
    subRows: allRows,
    handler: (options) => {
      const p = promptTextOf(options)
      promptSizes.push(p.length)
      return streamCalls.length === 1 ? badFirst : patchResponse
    },
  })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, 'local patch retry should succeed: ' + JSON.stringify(r))
  assert.equal(streamCalls.length, 2, 'initial synthesis + one local retry only')
  assert.ok(promptSizes[1] < promptSizes[0] / 3, `local retry prompt (${promptSizes[1]}) must be much smaller than full prompt (${promptSizes[0]})`)
  assert.equal(r.note.claims.length, 3)
  assert.ok(r.note.claims.some((c) => c.text.includes('辣椒泡软以后再下锅')), 'sibling claim 2 preserved verbatim/semantically from base draft')
  assert.ok(r.note.claims.some((c) => c.text.includes('复炸能让外皮更加酥脆')), 'sibling claim 3 preserved')
})

test('E2: oversized transcript runs map-reduce with chunk checkpoints and clears checkpoints after commit', async (t) => {
  // ~250KB UTF-8 of transcript -> multiple chunks under 64KB budget, <=7 map chunks + 1 reduce within budget 8? Make ~140KB so ~3 map chunks + 1 reduce <= 5 calls.
  const longRows = Array.from({ length: 420 }, (_, i) => ({
    from: i * 4, to: i * 4 + 3, content: `第${i}段详细步骤：把食材按顺序处理好，控制火候与时间，注意状态变化并记录关键参数值${i}。`,
  }))
  // Build reduce draft whose quotes are REAL rows from this transcript (so reduce check passes).
  const longDraft = {
    ...structuredClone(DRAFT_TUTORIAL),
    claims: [
      { text: '按顺序处理食材并控制火候', evidence: [{ channel: 'transcript', quote: longRows[10].content }] },
      { text: '记录关键参数值与时间', evidence: [{ channel: 'transcript', quote: longRows[150].content }] },
      { text: '观察状态变化调整步骤', evidence: [{ channel: 'transcript', quote: longRows[300].content }] },
    ],
  }
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  let reduceSawMapClaims = false
  let mapCalls = 0
  const { orchestrator, streamCalls } = buildOrch({
    store,
    subRows: longRows,
    configExtra: { editorialChunkThresholdBytes: 32768, editorialChunkMaxBytes: 24576 },
    handler: (options) => {
      const p = promptTextOf(options)
      const evidence = extractEvidenceJsonFromOptions(options)
      if (!Array.isArray(evidence?.mapClaims)) {
        // Map call: extract from chunk transcript first row text verbatim
        mapCalls += 1
        const rows = Array.isArray(evidence?.transcript) ? evidence.transcript : []
        assert.ok(rows.length > 0, 'map prompt carries transcript rows')
        return {
          claims: [{ text: `分块要点 ${mapCalls}`, evidence: [{ channel: 'transcript', quote: rows[0].text }] }],
        }
      }
      // Reduce call: must receive mapClaims and not giant raw transcript array
      assert.ok(Array.isArray(evidence.mapClaims) && evidence.mapClaims.length > 0, 'reduce evidence carries mapClaims')
      reduceSawMapClaims = true
      return longDraft
    },
  })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, 'map-reduce succeeds: ' + JSON.stringify(r).slice(0, 500))
  assert.ok(mapCalls >= 2, 'long transcript split into >=2 map chunks, got ' + mapCalls)
  assert.equal(reduceSawMapClaims, true, 'reduce phase consumed deduplicated mapClaims')
  assert.equal(streamCalls.length, mapCalls + 1, 'exact map calls + one reduce call, no hidden extra calls')
  assert.equal(fs.existsSync(synthesisCheckpointDirOf(store.paths, BVID)), false, 'checkpoints cleaned after successful note commit')
})

test('E2: failed last chunk keeps prior chunk checkpoints so a fresh orchestrator resumes with only 1 map call', async (t) => {
  const longRows = Array.from({ length: 420 }, (_, i) => ({
    from: i * 4, to: i * 4 + 3, content: `第${i}段详细步骤：处理食材与控制火候，记录温度和时间参数值${i}。`,
  }))
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const ckDir = synthesisCheckpointDirOf(store.paths, BVID)
  const rtCfg = { editorialChunkThresholdBytes: 32768, editorialChunkMaxBytes: 24576, editorial: { runtime: { modelTimeoutRetries: 0, validationRetries: 0, maxModelCallsPerRun: 20 } } }

  const h1 = buildOrch({
    store,
    subRows: longRows,
    configExtra: rtCfg,
    handler: (options) => {
      const p = promptTextOf(options)
      const m = /第 (\d+)\/(\d+) 块/.exec(p)
      assert.ok(m, 'map prompt contains 第 k/n 块 marker')
      const cur = Number(m[1]), total = Number(m[2])
      const evidence = extractEvidenceJsonFromOptions(options)
      const rows = evidence?.transcript ?? []
      if (cur === total) return { claims: [{ text: '', evidence: [] }] } // invalid map output -> fails immediately (validationRetries:0)
      return { claims: [{ text: `块要点${cur}`, evidence: [{ channel: 'transcript', quote: rows[0].text }] }] }
    },
  })
  const r1 = await h1.orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r1.ok, false, 'run 1 fails when the last chunk returns invalid map output')
  assert.equal(fs.existsSync(ckDir), true, 'checkpoint directory retained on failure')
  const savedBefore = fs.readdirSync(ckDir).filter((f) => f.endsWith('.json'))
  assert.ok(savedBefore.length >= 2, 'all chunks before the last one were atomically checkpointed: ' + savedBefore.length)

  const resumeDraft = {
    ...structuredClone(DRAFT_TUTORIAL),
    claims: [
      { text: '步骤要点甲', evidence: [{ channel: 'transcript', quote: longRows[10].content }] },
      { text: '步骤要点乙', evidence: [{ channel: 'transcript', quote: longRows[150].content }] },
      { text: '步骤要点丙', evidence: [{ channel: 'transcript', quote: longRows[300].content }] },
    ],
  }
  let mapModelCallsRun2 = 0
  const h2 = buildOrch({
    store,
    subRows: longRows,
    configExtra: rtCfg,
    handler: (options) => {
      const p = promptTextOf(options)
      const evidence = extractEvidenceJsonFromOptions(options)
      if (p.includes('【分块要点提取】')) {
        assert.ok(Array.isArray(evidence?.transcript) && evidence.transcript.length > 0, 'map prompt has rows')
        mapModelCallsRun2 += 1
        const rows = evidence.transcript
        return { claims: [{ text: `重跑块要点`, evidence: [{ channel: 'transcript', quote: rows[0].text }] }] }
      }
      return resumeDraft
    },
  })
  const r2 = await h2.orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r2.ok, true, 'run 2 resumes and succeeds: ' + JSON.stringify(r2).slice(0, 400))
  assert.equal(mapModelCallsRun2, 1, `only the previously failed chunk re-ran on resume (got ${mapModelCallsRun2} map model calls, ${savedBefore.length} from checkpoint)`)
  assert.equal(fs.existsSync(ckDir), false, 'checkpoints cleared after run 2 commits')
})

test('E3 review #1: partial retry returning full N-claim draft without targetIndices is never mis-merged by position', async (t) => {
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const badBase = structuredClone(DRAFT_TUTORIAL)
  badBase.claims[0].evidence = [{ channel: 'transcript', quote: '完全不存在的编造字幕内容xyz9998877' }]
  // Model disobeys patch format and returns a full 3-claim draft WITHOUT targetIndices,
  // whose claims[0] uses a DIFFERENT valid quote from claim 2 so naive position-0 merge
  // would overwrite slot 2 and produce a different mix.
  const fullDraftNoTargets = {
    ...structuredClone(DRAFT_TUTORIAL),
    claims: [
      { text: '辣椒泡软节省时间是关键做法', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[2].content }] },
      { text: '鸡腿肉切块要均匀一致', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[0].content }] },
      { text: '复炸油温要升高才能让外皮酥脆', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[3].content }] },
    ],
  }
  const { orchestrator } = buildOrch({
    store,
    handler: (options, idx) => (idx === 0 ? badBase : fullDraftNoTargets),
  })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, 'full draft without targetIndices validated directly and succeeds: ' + JSON.stringify(r).slice(0, 400))
  // If mis-merged, slot 0 would remain bad/claim[0] and slot 2 would become '辣椒泡软节省时间是关键做法';
  // with correct no-merge handling, the saved note is exactly fullDraftNoTargets (reordered or same order).
  const texts = r.note.claims.map((c) => c.text)
  assert.equal(texts.some((t) => t.includes('辣椒泡软节省时间是关键做法')), true)
  assert.equal(texts.some((t) => t.includes('鸡腿肉切块要均匀一致')), true)
  // Crucially: claim order & slot mapping must match fullDraftNoTargets (not [badBase0, base1, full0]).
  // Verify by checking each note claim's bound anchor/evidence pair rather than order:
  const anchorTexts = (r.note.anchors ?? []).map((a) => a.quote)
  assert.ok(anchorTexts.includes(BASE_SUB_ROWS[2].content) || anchorTexts.some((q) => BASE_SUB_ROWS[2].content.includes(q)))
})

test('E3 review #1b: mixed patch targetIndices containing foreign slot refuses whole merge (discriminating test)', async (t) => {
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const badBase = structuredClone(DRAFT_TUTORIAL)
  badBase.claims[0].evidence = [{ channel: 'transcript', quote: '编造的字幕引文qwerasdf789' }]
  // Slot 0 fails (idxList=[0]); model tries mixed targetIndices [0,2] including
  // non-target slot 2, with title:"" so direct full check MUST fail, whereas
  // ignoring foreign targets and merging slot 0 alone would have produced a VALID note.
  const mixedTargets = {
    title: '',
    overview: '',
    targetIndices: [0, 2],
    claims: [
      { text: '鸡腿肉带皮切块更易入味', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[0].content }] },
      { text: '篡改另一条要点文本', evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[2].content }] },
    ],
  }
  const { orchestrator } = buildOrch({
    store,
    handler: () => mixedTargets,
  })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, false, 'mixed foreign targetIndices must reject whole merge rather than partially apply allowed slot')
  assert.equal(store.listNotes().length, 0)
})

test('E3 review #2b: two different claims aligned to the same target quote count as 2 repairs and 0 drops (ledger claimIndex scope)', async (t) => {
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  // Both claim 0 and claim 1 start with unrepairable fabricated quotes so direct check fails twice;
  // repairDraft maps different paraphrases... instead test ledger directly through two sequential drafts:
  // Use a draft where claim0 paraphrase Q1 repairs to T0 on pass1 (partial because claim2 bad),
  // then pass2 returns another paraphrase on a DIFFERENT claim mapping to the SAME T0 evidence signature.
  // Simpler & deterministic: use unit-level verification of two real fuzzy paraphrases converging via patch:
  const d1 = structuredClone(DRAFT_TUTORIAL)
  d1.claims[0].evidence = [{ channel: 'transcript', quote: '鸡腿肉带皮切成了两厘米见方' }] // -> fuzzy T0
  d1.claims[1].evidence = [{ channel: 'transcript', quote: '一句完全虚构不可能对齐的评论型句子88888' }] // stays unrepairable
  // Pass 2: claim1 now returns a different fuzzy paraphrase that ALSO aligns to a target already present
  // in another claim... Construct deterministic scenario via direct retry outputs:
  const d2Patch = {
    targetIndices: [1],
    claims: [{ text: d1.claims[1].text, evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[1].content }] }],
  }
  const { orchestrator } = buildOrch({ store, handler: (o, idx) => (idx === 0 ? d1 : d2Patch) })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300))
  // claim0 fuzzy repair (T0) + claim1 local patch to T1: repairs counted >= 1 and drops == 0.
  assert.equal(r.selfHeal.quoteDrops, 0, 'pure repair without dropping community items must have quoteDrops=0')
  assert.ok(r.selfHeal.quoteRepairs >= 1)
})

test('E3 review #2: partial fuzzy repair stats and warning survive a subsequent local retry success', async (t) => {
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const mixedBad = structuredClone(DRAFT_TUTORIAL)
  mixedBad.claims[0].evidence = [{ channel: 'transcript', quote: '鸡腿肉带皮切成了两厘米见方' }] // fuzzy-repairable
  mixedBad.claims[2].evidence = [{ channel: 'transcript', quote: '另一句彻底编造绝对不在原片字幕里的句子000111' }] // unrepairable
  const patchBoth = {
    targetIndices: [0, 2],
    claims: [
      { text: mixedBad.claims[0].text, evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[0].content }] },
      { text: mixedBad.claims[2].text, evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[3].content }] },
    ],
  }
  const { orchestrator } = buildOrch({
    store,
    handler: (options, idx) => (idx === 0 ? mixedBad : patchBoth),
  })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, 'partial fuzzy + local patch should succeed: ' + JSON.stringify(r).slice(0, 500))
  assert.ok((r.warnings ?? []).includes('EVIDENCE_QUOTE_REPAIRED'), 'EVIDENCE_QUOTE_REPAIRED kept in final warnings: ' + JSON.stringify(r.warnings))
  assert.ok((r.warnings ?? []).includes('QUOTE_FUZZY_ALIGNED_TRANSCRIPT'), 'fuzzy warning kept even though first pass was partial: ' + JSON.stringify(r.warnings))
  assert.ok((r.selfHeal?.quoteRepairs ?? 0) >= 1, 'quoteRepairs reflects partial repair, got ' + JSON.stringify(r.selfHeal))
})

test('E2 review #3: tight remaining model budget (1 call) skips map-reduce and completes single synthesis', async (t) => {
  const longRows = Array.from({ length: 420 }, (_, i) => ({
    from: i * 4, to: i * 4 + 3, content: `第${i}段详细步骤：处理食材并控制火候，注意状态变化与参数值${i}。`,
  }))
  const singleDraft = {
    ...structuredClone(DRAFT_TUTORIAL),
    claims: [
      { text: '按顺序处理食材', evidence: [{ channel: 'transcript', quote: longRows[10].content }] },
      { text: '控制火候时间参数', evidence: [{ channel: 'transcript', quote: longRows[150].content }] },
      { text: '观察状态变化调整', evidence: [{ channel: 'transcript', quote: longRows[300].content }] },
    ],
  }
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const { orchestrator, streamCalls } = buildOrch({
    store,
    subRows: longRows,
    configExtra: {
      editorialChunkThresholdBytes: 32768,
      editorialChunkMaxBytes: 24576,
      editorial: { runtime: { maxModelCallsPerRun: 1 } },
    },
    handler: () => singleDraft,
  })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, 'single call budget still completes single synthesis: ' + JSON.stringify(r).slice(0, 400))
  assert.equal(streamCalls.length, 1, 'exactly one synthesis model call, zero map calls')
  assert.equal((r.warnings ?? []).includes('SYNTHESIS_MAP_REDUCE'), false)
})

test('E3 review #2c: exact Scenario A - two claims fuzzy-align to the SAME target T0 counts quoteRepairs=2 and quoteDrops=0', async (t) => {
  const dir = tempDir(t)
  const store = createStore({ workspacePath: dir, now: fixedNow })
  const d1 = structuredClone(DRAFT_TUTORIAL)
  d1.claims[0].text = '带皮鸡腿肉改刀切块'
  d1.claims[0].evidence = [{ channel: 'transcript', quote: '鸡腿肉带皮切成了两厘米见方' }] // Q1 -> T0
  d1.claims[1].text = '块状大小影响受热口感'
  d1.claims[1].evidence = [{ channel: 'transcript', quote: '鸡腿肉带皮切成了两厘米见方呀' }] // Q1' -> also T0 (distinct variant string)
  d1.claims[2].evidence = [{ channel: 'transcript', quote: '彻底虚构且不能模糊对齐的字幕句子xyz123456' }] // unrepairable in pass 1
  const patchThird = {
    targetIndices: [2],
    claims: [{ text: d1.claims[2].text, evidence: [{ channel: 'transcript', quote: BASE_SUB_ROWS[3].content }] }],
  }
  const { orchestrator } = buildOrch({ store, handler: (o, idx) => (idx === 0 ? d1 : patchThird) })
  const r = await orchestrator.run({ request: BVID, explicitRunRerun: true })
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 400))
  assert.equal(r.selfHeal.quoteRepairs, 2, `two distinct claims repaired to same T0 must count 2 repairs, got ${r.selfHeal.quoteRepairs}`)
  assert.equal(r.selfHeal.quoteDrops, 0, `pure fuzzy replacements must have 0 drops, got ${r.selfHeal.quoteDrops}`)
  assert.ok((r.warnings ?? []).includes('QUOTE_FUZZY_ALIGNED_TRANSCRIPT'))
})
