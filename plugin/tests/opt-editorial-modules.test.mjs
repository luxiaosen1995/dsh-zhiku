import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  MAX_ASSESSMENT_RECORDS,
  assessmentsFileOf,
  assessmentKeyOf,
  findAssessment,
  listAssessments,
  migrateAssessmentFingerprint,
  recordAssessment,
} from '../src/editorial-store.js'
import {
  assessmentTemplateVariables,
  buildAssessmentPrompt,
  buildSynthesisPrompt,
  dedupeExactCommunityRows,
  synthesisTemplateVariables,
} from '../src/editorial-prompts.js'
import { renderEditorialPrompt } from '../src/model-profiles.js'
import {
  CORNELL_PROMPT,
  EXPERIENCE_PROMPT,
  NOTE_BASICS,
  NOTE_DEPTH_RULES,
  OPINION_PROMPT,
  RECIPE_PROMPT,
  REVIEW_PROMPT,
  TIMELINE_PROMPT,
  TUTORIAL_PROMPT,
  dedupeTemplateGuidePrompt,
} from '../src/template-prompts.js'
import {
  applyClaimPatch,
  buildClaimPatchRetryContext,
  classifyModelFailure,
  extractFailingClaimIndices,
  repairDraftEvidence,
  retryDelayMsForFailure,
} from '../src/editorial-selfheal.js'
import {
  DEFAULT_CHUNK_MAX_BYTES,
  DEFAULT_CHUNK_THRESHOLD_BYTES,
  chunkCheckpointFileName,
  clearSynthesisCheckpoints,
  dedupeMapClaims,
  planMaterialChunks,
  readChunkCheckpoint,
  synthesisCheckpointDirOf,
  writeChunkCheckpoint,
} from '../src/material-chunker.js'

const STRIP_RE = /[\s\u00a0\u3000，。！？；：、,.!?;:'"“”‘’（）()【】\[\]《》<>—…·|]/g
const stripChars = (s) => String(s ?? '').replace(STRIP_RE, '')

function tempPaths(t, prefix = 'zhiku-opt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, paths: { localDir: path.join(dir, 'local') } }
}

function sampleRecord(overrides = {}) {
  return {
    bvid: 'BV1opt000001',
    part: 1,
    status: 'included',
    score: 82,
    reasons: ['依据充分'],
    threshold: 60,
    fingerprint: 'fp-default',
    noteId: 'note-1',
    ...overrides,
  }
}

// Mirrors orchestrator.js matchSubtitleQuote: normalized unique substring over
// concatenated subtitle rows, verbatim slice joined with '\n' across rows.
function makeTranscriptMatcher(rows) {
  const normalizedRows = []
  let joined = ''
  for (const row of rows) {
    const text = String(row.text ?? '')
    let norm = ''
    const map = []
    for (let i = 0; i < text.length; i += 1) {
      if (STRIP_RE.test(text[i])) continue
      norm += text[i]
      map.push(i)
    }
    normalizedRows.push({ start: joined.length, end: joined.length + norm.length, map })
    joined += norm
  }
  function matchSubtitle(quote) {
    if (typeof quote !== 'string' || !quote.trim()) return { ok: false, reason: 'QUOTE_EMPTY' }
    const wanted = stripChars(quote)
    if (!wanted) return { ok: false, reason: 'QUOTE_EMPTY' }
    const hits = []
    let from = 0
    while (from <= joined.length - wanted.length) {
      const at = joined.indexOf(wanted, from)
      if (at < 0) break
      hits.push(at)
      if (hits.length > 1) break
      from = at + 1
    }
    if (!hits.length) return { ok: false, reason: 'QUOTE_NOT_FOUND' }
    if (hits.length > 1) return { ok: false, reason: 'QUOTE_AMBIGUOUS' }
    const startAt = hits[0]
    const endAt = startAt + wanted.length - 1
    const sr = normalizedRows.findIndex((r) => startAt >= r.start && startAt < r.end)
    const er = normalizedRows.findIndex((r) => endAt >= r.start && endAt < r.end)
    if (sr < 0 || er < 0) return { ok: false, reason: 'QUOTE_NOT_FOUND' }
    const startRaw = normalizedRows[sr].map[startAt - normalizedRows[sr].start]
    const endRaw = normalizedRows[er].map[endAt - normalizedRows[er].start]
    let quoteText
    if (sr === er) quoteText = rows[sr].text.slice(startRaw, endRaw + 1)
    else {
      const parts = [rows[sr].text.slice(startRaw)]
      for (let k = sr + 1; k < er; k += 1) parts.push(rows[k].text)
      parts.push(rows[er].text.slice(0, endRaw + 1))
      quoteText = parts.join('\n')
    }
    return { ok: true, quoteText, start: rows[sr].start, end: rows[er].end, rowStart: sr, rowEnd: er }
  }
  const checkEvidence = (item) => {
    if (!item || item.channel !== 'transcript') return { ok: false, error: '非字幕证据' }
    const matched = matchSubtitle(item.quote)
    return matched.ok ? { ok: true } : { ok: false, error: `字幕引文未匹配（${matched.reason}）` }
  }
  return { matchSubtitle, checkEvidence }
}

// ---------------------------------------------------------------------------
// C3: capacity, index, cache invalidation, corruption protection and LRU
// ---------------------------------------------------------------------------

test('C3: MAX_ASSESSMENT_RECORDS is 5000, >300 records persist, and indexed lookups stay correct', (t) => {
  const { paths } = tempPaths(t)
  assert.equal(MAX_ASSESSMENT_RECORDS, 5000)
  const base = Date.UTC(2026, 11, 27, 0, 0, 0)
  for (let i = 0; i < 330; i += 1) {
    const result = recordAssessment(paths, sampleRecord({
      bvid: i % 7 === 0 ? 'BV1partBvid' : `BV1opt${String(i).padStart(5, '0')}`,
      part: i % 3 === 0 ? 2 : 1,
      fingerprint: `fp-${i}`,
    }), { now: new Date(base + i * 1000) })
    assert.equal(result.ok, true)
  }
  const raw = JSON.parse(fs.readFileSync(assessmentsFileOf(paths), 'utf8'))
  assert.equal(raw.records.length, 330, 'ledger is no longer capped at 300')
  assert.ok(!Object.prototype.hasOwnProperty.call(raw.records[0], 'fingerprintVersion'))
  assert.equal(listAssessments(paths, { limit: 200 }).total, 330)
  assert.ok(findAssessment(paths, { bvid: 'BV1opt00129', part: 2, fingerprint: 'fp-129' }))
  assert.equal(findAssessment(paths, { bvid: 'BV1opt00129', part: 1, fingerprint: 'fp-129' }), null)

  // External valid rewrite with a new size invalidates the memory cache.
  const externallyAdded = { ...raw.records[0], bvid: 'BV1external01', fingerprint: 'fp-external' }
  fs.writeFileSync(assessmentsFileOf(paths), JSON.stringify({ schemaVersion: 1, records: [externallyAdded, ...raw.records] }), 'utf8')
  assert.ok(findAssessment(paths, { bvid: 'BV1external01', fingerprint: 'fp-external' }))
})

test('C3: findAssessment touches LRU in memory only and next write applies max(updatedAt, lastUsedAt)', (t) => {
  const { paths } = tempPaths(t)
  const t0 = Date.now() - 60000
  recordAssessment(paths, sampleRecord({ fingerprint: 'fp-old', bvid: 'BV1old' }), { now: new Date(t0) })
  recordAssessment(paths, sampleRecord({ fingerprint: 'fp-mid', bvid: 'BV1mid' }), { now: new Date(t0 + 10000) })
  recordAssessment(paths, sampleRecord({ fingerprint: 'fp-new', bvid: 'BV1new' }), { now: new Date(t0 + 20000) })
  const beforeStat = fs.statSync(assessmentsFileOf(paths))
  assert.ok(findAssessment(paths, { bvid: 'BV1old', fingerprint: 'fp-old' }))
  assert.equal(fs.statSync(assessmentsFileOf(paths)).mtimeMs, beforeStat.mtimeMs, 'cache hit never rewrites the ledger file')

  recordAssessment(paths, sampleRecord({ fingerprint: 'fp-next', bvid: 'BV1next' }), { now: new Date(t0 + 30000) })
  const after = JSON.parse(fs.readFileSync(assessmentsFileOf(paths), 'utf8'))
  // 'fp-next' was just written at t0+30s, 'fp-old' was touched after that in wall
  // time so its effective LRU activity outranks the untouched t0+20s row.
  assert.ok(after.records.findIndex((r) => r.fingerprint === 'fp-old') < after.records.findIndex((r) => r.fingerprint === 'fp-mid'))
})

test('C3: externally corrupted file evicts cached entry; find misses and record refuses to overwrite', (t) => {
  const { paths } = tempPaths(t)
  assert.equal(recordAssessment(paths, sampleRecord()).ok, true)
  assert.ok(findAssessment(paths, { bvid: 'BV1opt000001', fingerprint: 'fp-default' }), 'warms cache')
  const file = assessmentsFileOf(paths)
  const corrupted = '{broken-cache-test'
  fs.writeFileSync(file, corrupted, 'utf8')
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(file, future, future)

  assert.equal(findAssessment(paths, { bvid: 'BV1opt000001', fingerprint: 'fp-default' }), null)
  const refused = recordAssessment(paths, sampleRecord({ score: 99 }))
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'ASSESSMENT_STORE_CORRUPT')
  assert.equal(fs.readFileSync(file, 'utf8'), corrupted, 'corrupted bytes untouched')
})

// ---------------------------------------------------------------------------
// C1 storage side: fingerprintVersion + migrateAssessmentFingerprint
// ---------------------------------------------------------------------------

test('C1 migration: re-keys record preserving id/createdAt/noteId/score/updatedAt and handles target conflicts', (t) => {
  const { paths } = tempPaths(t)
  const now = new Date('2026-12-27T01:00:00.000Z')
  const first = recordAssessment(paths, sampleRecord({ fingerprint: 'fp-v1', noteId: undefined }), { now })
  assert.equal(first.ok, true)
  const target = recordAssessment(paths, sampleRecord({ fingerprint: 'fp-v2', noteId: 'note-from-target', score: 41 }), {
    now: new Date('2026-12-27T01:05:00.000Z'),
  })
  assert.equal(target.ok, true)

  const migrated = migrateAssessmentFingerprint(paths, {
    bvid: 'BV1opt000001',
    fromFingerprint: 'fp-v1',
    toFingerprint: 'fp-v2',
    fingerprintVersion: 2,
  })
  assert.equal(migrated.ok, true)
  assert.equal(migrated.migrated, true)
  assert.equal(migrated.record.id, first.record.id)
  assert.equal(migrated.record.createdAt, first.record.createdAt)
  assert.equal(migrated.record.updatedAt, first.record.updatedAt, 'migration must not churn updatedAt LRU')
  assert.equal(migrated.record.score, first.record.score)
  assert.equal(migrated.record.fingerprintVersion, 2)
  assert.equal(migrated.record.noteId, 'note-from-target', 'inherits noteId when source had none')

  assert.equal(findAssessment(paths, { bvid: 'BV1opt000001', fingerprint: 'fp-v1' }), null)
  assert.equal(findAssessment(paths, { bvid: 'BV1opt000001', fingerprint: 'fp-v2' }).id, first.record.id)
  const raw = JSON.parse(fs.readFileSync(assessmentsFileOf(paths), 'utf8'))
  assert.equal(raw.records.length, 1, 'old and conflicting target keys removed without duplicates')

  const sameKey = migrateAssessmentFingerprint(paths, {
    bvid: 'BV1opt000001', fromFingerprint: 'fp-v2', toFingerprint: 'fp-v2', fingerprintVersion: 3,
  })
  assert.equal(sameKey.ok, true)
  assert.equal(sameKey.record.fingerprintVersion, 3)
  assert.equal(JSON.parse(fs.readFileSync(assessmentsFileOf(paths), 'utf8')).records.length, 1)

  const missing = migrateAssessmentFingerprint(paths, {
    bvid: 'BV1opt000001', fromFingerprint: 'fp-missing', toFingerprint: 'fp-v3',
  })
  assert.deepEqual(missing, { ok: false, migrated: false, code: 'ASSESSMENT_NOT_FOUND' })
  assert.equal(assessmentKeyOf({ bvid: 'B', part: 1, fingerprint: 'x' }), 'B:1:x')
})

// ---------------------------------------------------------------------------
// E1: lossless community dedupe, mapClaims evidence field, shared guide dedupe
// ---------------------------------------------------------------------------

test('E1: dedupeExactCommunity is opt-in and preserves first row id/time/text/likes verbatim', () => {
  const pack = {
    video: { title: '测试', durationSec: 100 },
    transcriptRows: [{ start: 0, end: 2, text: '字幕原文' }],
    danmaku: [
      { id: 'd_1', time: 1.5, text: '泡血水  一小时' },
      { id: 'd_2', time: 9.2, text: '泡血水 一小时' },
      { id: 'd_3', time: 20, text: '另一条弹幕' },
    ],
    comments: [
      { id: 'c_1', text: '焯水  冷水下锅', likes: 10 },
      { id: 'c_2', text: '焯水 冷水下锅', likes: 99 },
      { id: 'c_3', text: '有用', likes: 3 },
    ],
  }
  const legacy = synthesisTemplateVariables(pack)
  const defaultAgain = synthesisTemplateVariables(pack, { dedupeExactCommunity: false })
  assert.equal(defaultAgain.evidenceJson, legacy.evidenceJson, 'off mode byte-identical to legacy')
  assert.deepEqual(JSON.parse(legacy.evidenceJson).comments.map((r) => r.id), ['c_1', 'c_2', 'c_3'])

  const dedupedVars = synthesisTemplateVariables(pack, { dedupeExactCommunity: true })
  const deduped = JSON.parse(dedupedVars.evidenceJson)
  assert.deepEqual(deduped.danmaku, [
    { id: 'd_1', time: 1.5, text: '泡血水  一小时' },
    { id: 'd_3', time: 20, text: '另一条弹幕' },
  ])
  assert.deepEqual(deduped.comments, [
    { id: 'c_1', text: '焯水  冷水下锅', likes: 10 },
    { id: 'c_3', text: '有用', likes: 3 },
  ])
  const assessVars = assessmentTemplateVariables(pack, { dedupeExactCommunity: true })
  assert.equal(JSON.parse(assessVars.evidenceJson).danmaku.length, 2)
  assert.deepEqual(dedupeExactCommunityRows([{ id: 1, text: ' a ' }, { id: 2, text: 'a' }]).map((r) => r.id), [1])
})

test('E1: mapClaims appears only for array values and renders through prompt templates', () => {
  const pack = { video: { title: '分块测试' }, transcriptRows: [], mapClaims: [{ text: '候选要点一', evidence: [] }] }
  const withMap = JSON.parse(synthesisTemplateVariables(pack).evidenceJson)
  assert.deepEqual(withMap.mapClaims, pack.mapClaims)
  const withoutMap = JSON.parse(synthesisTemplateVariables({ video: { title: '分块测试' } }).evidenceJson)
  assert.ok(!Object.prototype.hasOwnProperty.call(withoutMap, 'mapClaims'))

  const rendered = renderEditorialPrompt('synthesis', {}, pack, { tier: 'basic' })
  assert.equal(rendered.ok, true)
  assert.ok(rendered.prompt.includes('候选要点一'))
  assert.equal(buildSynthesisPrompt({ video: {} }).prompt.includes('<evidence>'), true)
  assert.equal(buildAssessmentPrompt({ video: {} }).prompt.includes('<evidence>'), true)
})

test('E1: dedupeTemplateGuidePrompt hoists shared blocks once, keeps unique sections and is idempotent', () => {
  const prompts = {
    recipe: RECIPE_PROMPT,
    tutorial: TUTORIAL_PROMPT,
    opinion: OPINION_PROMPT,
    review: REVIEW_PROMPT,
    cornell: CORNELL_PROMPT,
    timeline: TIMELINE_PROMPT,
    experience: EXPERIENCE_PROMPT,
  }
  const labels = { recipe: '做法型', tutorial: '教程型', opinion: '拆解型', review: '评测型', cornell: '康奈尔式', timeline: '时间轴型', experience: '复盘型' }
  const blocks = Object.entries(prompts).map(([id, prompt]) => `===== 模板 id：${id} · ${labels[id]} =====\n${prompt.trim()}`)
  const joined = blocks.join('\n\n')
  const out = dedupeTemplateGuidePrompt(joined)
  assert.equal(out.split(NOTE_BASICS).length - 1, 1, 'exact NOTE_BASICS occurs once')
  assert.equal(out.split(NOTE_DEPTH_RULES).length - 1, 1, 'exact NOTE_DEPTH_RULES occurs once')
  assert.ok(out.startsWith(NOTE_BASICS), 'shared guide hoisted to front')
  for (const [id, prompt] of Object.entries(prompts)) {
    assert.ok(out.includes(`===== 模板 id：${id} · ${labels[id]} =====`), `header for ${id} retained`)
    const uniqueMarker = prompt.split('\n').find((line) => line.startsWith('把这一期') || line.startsWith('把这一份'))
    assert.ok(uniqueMarker && out.includes(uniqueMarker), `unique intro of ${id} retained`)
    const fieldMarker = prompt.split('\n').find((line) => line.startsWith('- ') && line.includes('（') && line.includes('claimId'))
    assert.ok(fieldMarker && out.includes(fieldMarker), `field section of ${id} retained`)
  }
  assert.equal(dedupeTemplateGuidePrompt(out), out, 'idempotent on already-deduped output')
  assert.equal(dedupeTemplateGuidePrompt(RECIPE_PROMPT), RECIPE_PROMPT, 'single template unchanged')
  assert.equal(dedupeTemplateGuidePrompt('普通提示词文本'), '普通提示词文本')
  assert.ok(dedupeTemplateGuidePrompt(joined + '\n\n' + RECIPE_PROMPT).length < joined.length)
})

// ---------------------------------------------------------------------------
// E3: transcript exact/fuzzy repair, diff retry helpers and F2 backoff
// ---------------------------------------------------------------------------

test('E3: transcript exact alignment fixes punctuation/newline differences via local index and callback', () => {
  const rows = [
    { start: 1, end: 2, text: '鸡腿肉带皮切成两厘米。' },
    { start: 2, end: 3, text: '小块备用腌制十分钟！' },
  ]
  const rawJoined = rows.map((r) => r.text).join('\n')
  // Strict verbatim checkEvidence: only exact raw substrings pass, so removing
  // the row-boundary newline fails initially and must be repaired to raw slice.
  const strictCheck = (item) => (item?.channel === 'transcript' && item.quote && rawJoined.includes(item.quote))
    ? { ok: true }
    : { ok: false, error: 'QUOTE_NOT_FOUND' }
  const draft = {
    title: 't', overview: 'o',
    claims: [{ text: '切块腌制', evidence: [{ channel: 'transcript', quote: '鸡腿肉带皮切成两厘米小块备用' }] }],
  }
  const local = repairDraftEvidence(draft, { pack: { transcriptRows: rows }, checkEvidence: strictCheck, normalize: stripChars })
  assert.equal(local.repairedCount, 1)
  assert.equal(local.transcriptRepairedCount, 1)
  assert.equal(local.draft.claims[0].evidence[0].quote, '鸡腿肉带皮切成两厘米。\n小块备用')
  assert.ok(strictCheck(local.draft.claims[0].evidence[0]).ok)
  assert.ok(local.warnings.some((w) => w.startsWith('QUOTE_EXACT_ALIGNED_TRANSCRIPT')))
  assert.equal(draft.claims[0].evidence[0].quote, '鸡腿肉带皮切成两厘米小块备用', 'input draft not mutated')

  const callback = repairDraftEvidence(draft, {
    pack: { transcriptRows: rows },
    checkEvidence: strictCheck,
    normalize: stripChars,
    matchTranscriptQuote: (q) => {
      // Simulate an external matcher returning matchSubtitleQuote shape.
      const compact = rawJoined.replace(/\n/g, '')
      const at = compact.indexOf(q)
      return at >= 0 ? { ok: true, quoteText: '鸡腿肉带皮切成两厘米。\n小块备用' } : { ok: false, reason: 'QUOTE_NOT_FOUND' }
    },
  })
  assert.equal(callback.repairedCount, 1)
  assert.equal(callback.draft.claims[0].evidence[0].quote, '鸡腿肉带皮切成两厘米。\n小块备用')
})

test('E3: fuzzy transcript alignment returns verbatim original slice and records warnings', () => {
  const rows = [
    { start: 0, end: 3, text: '首先把五花肉切成两厘米左右的小块备用。' },
    { start: 3, end: 6, text: '锅里放少许油把冰糖炒到枣红色冒泡。' },
    { start: 6, end: 9, text: '下入肉块翻炒上色再加热水没过。' },
  ]
  const matcher = makeTranscriptMatcher(rows)
  const badQuote = '首先把五花肉切成两厘米左右的小丁备用' // 1-char typo, not a verbatim substring
  assert.equal(matcher.checkEvidence({ channel: 'transcript', quote: badQuote }).ok, false)
  const draft = { claims: [{ text: '切肉', evidence: [{ channel: 'transcript', quote: badQuote }] }] }
  const result = repairDraftEvidence(draft, {
    pack: { transcriptRows: rows },
    checkEvidence: matcher.checkEvidence,
    normalize: stripChars,
    matchTranscriptQuote: (q) => matcher.matchSubtitle(q),
  })
  assert.equal(result.repairedCount, 1)
  assert.equal(result.droppedCount, 0)
  const fixedQuote = result.draft.claims[0].evidence[0].quote
  assert.ok(rows.map((r) => r.text).join('\n').includes(fixedQuote), 'fuzzy quote is verbatim source slice')
  assert.ok(matcher.checkEvidence({ channel: 'transcript', quote: fixedQuote }).ok)
  assert.ok(result.warnings.some((w) => w === 'QUOTE_FUZZY_ALIGNED_TRANSCRIPT:0'))
})

test('E3: fuzzy transcript alignment refuses to guess between two similar separated passages', () => {
  const rowA = '把牛肉顺着纹理切成薄薄的片再冲洗干净备用'
  const rowB = '把牛肉顺着纹理切成薄薄的片再冲洗干净冷藏'
  const rows = [
    { start: 0, end: 2, text: '第一段开场白介绍今天要做的菜名。' },
    { start: 2, end: 4, text: rowA },
    { start: 4, end: 6, text: '中间完全不相关的讲解段落关于火候控制。' },
    { start: 60, end: 62, text: '后半段总结另一个步骤和保存方式。' },
    { start: 62, end: 64, text: rowB },
    { start: 64, end: 66, text: '最后收尾提醒口味按个人喜好调整。' },
  ]
  const matcher = makeTranscriptMatcher(rows)
  const badQuote = '把牛肉顺着纹理切成薄薄的片再冲洗干净冰鲜' // close match at BOTH passages, verbatim substring nowhere
  const draft = { claims: [{ text: '处理牛肉', evidence: [{ channel: 'transcript', quote: badQuote }] }] }
  const baseOpts = {
    pack: { transcriptRows: rows },
    checkEvidence: matcher.checkEvidence,
    normalize: stripChars,
    matchTranscriptQuote: (q) => matcher.matchSubtitle(q),
  }
  const result = repairDraftEvidence(draft, baseOpts)
  assert.equal(result.repairedCount, 0)
  assert.equal(result.droppedCount, 0)
  assert.equal(result.draft.claims[0].evidence[0].quote, badQuote, 'ambiguous quote kept verbatim for retry, never guessed')
  assert.equal(result.transcriptRepairedCount, undefined)
  const zeroMargin = repairDraftEvidence(draft, { ...baseOpts, transcriptFuzzyMargin: 0 })
  assert.equal(zeroMargin.repairedCount, 1, 'control check: similarity itself clears threshold, margin caused refusal')
})

test('E3: unrepairable transcript evidence is never silently dropped even with surviving danmaku', () => {
  const pack = {
    transcriptRows: [{ start: 0, end: 2, text: '真实字幕只有这一句话。' }],
    danmaku: [{ id: 'd_1', time: 1, text: '这句弹幕是真的' }],
  }
  const checkEvidence = (item) => {
    if (item?.channel === 'transcript') return stripChars('真实字幕只有这一句话。').includes(stripChars(item.quote)) && item.quote ? { ok: true } : { ok: false }
    if (item?.channel === 'danmaku') return item.id === 'd_1' && item.quote === '这句弹幕是真的' ? { ok: true } : { ok: false }
    return { ok: false }
  }
  const badTranscript = { channel: 'transcript', quote: '字幕中完全没有的幻觉句子内容一二三四五' }
  const draft = {
    claims: [{
      text: '混合证据',
      evidence: [{ channel: 'danmaku', id: 'd_1', quote: '这句弹幕是真的' }, badTranscript],
    }],
  }
  const result = repairDraftEvidence(draft, { pack, checkEvidence, dropUnrepairable: true })
  assert.ok(result.draft.claims[0].evidence.some((ev) => ev === badTranscript || ev.quote === badTranscript.quote))
  assert.equal(result.droppedCount, 0)
})

test('E3: extractFailingClaimIndices parses real orchestrator formats and guards bounds', () => {
  const draft = { claims: [{}, {}, {}, {}, {}] }
  const errors = [
    'claims[3].evidence[1]: 字幕引文未匹配（QUOTE_NOT_FOUND）',
    'claims[1].evidence[0]: 弹幕引文不在 d_1 原文中',
    'claims[3].evidence[0]: 重复错误不重复计下标',
  ]
  assert.deepEqual(extractFailingClaimIndices(errors, draft), [1, 3])
  assert.deepEqual(extractFailingClaimIndices(['模板字段 claimId 指向 claim_2 不存在'], draft), [1])
  assert.deepEqual(extractFailingClaimIndices([{ path: 'claims[0].evidence[0]', message: 'QUOTE_NOT_FOUND' }], draft), [0])
  assert.equal(extractFailingClaimIndices(['title: 标题不符合要求'], draft), null)
  assert.equal(extractFailingClaimIndices(['claims[99].evidence[0]: 越界'], draft), null)
  assert.equal(extractFailingClaimIndices([], draft), null)
})

test('E3: buildClaimPatchRetryContext narrows pack and applyClaimPatch only touches authorized indices', () => {
  const transcriptRows = Array.from({ length: 120 }, (_, i) => ({
    start: i * 2, end: i * 2 + 2, text: i === 60 ? '这里是第六十行的独特字幕内容' : `普通字幕行第${i}号内容记录`,
  }))
  const comments = Array.from({ length: 50 }, (_, i) => ({ id: `c_${i + 1}`, text: `评论${i + 1}` }))
  const danmaku = Array.from({ length: 200 }, (_, i) => ({ id: `d_${i + 1}`, time: i, text: `弹幕${i + 1}` }))
  const pack = { video: { title: '长视频' }, transcriptRows, comments, danmaku, external: [{ url: 'https://example.com/a', text: '长网页'.repeat(1000) }] }
  const draft = {
    title: '原标题', overview: '原导语',
    claims: [0, 1, 2, 3].map((i) => ({
      text: `要点${i}`,
      evidence: i === 1
        ? [{ channel: 'transcript', quote: '这里是第六十行的独特字幕内容' }, { channel: 'comment', id: 'c_7', quote: '评论7' }, { channel: 'danmaku', id: 'd_5', quote: '弹幕5' }]
        : [{ channel: 'transcript', quote: `普通字幕行第${i}号内容记录` }],
    })),
  }
  const context = buildClaimPatchRetryContext(pack, draft, [1], { contextRows: 2, maxChars: 60000 })
  assert.deepEqual(context.failingIndices, [1])
  assert.deepEqual(context.pack.targetClaims, [{ index: 1, claim: draft.claims[1] }])
  assert.ok(context.pack.transcriptRows.some((r) => r.text.includes('第六十行')))
  assert.ok(context.pack.transcriptRows.length <= 5)
  assert.deepEqual(context.pack.comments.map((r) => r.id), ['c_7'])
  assert.deepEqual(context.pack.danmaku.map((r) => r.id), ['d_5'])
  assert.deepEqual(context.pack.external, [])

  const fallback = buildClaimPatchRetryContext(pack, draft, [1].map(() => 1), { maxChars: 60000 })
  assert.ok(fallback.pack.transcriptRows.length > 0)
  // Unlocatable quote falls back to full transcript (budget is ample here).
  const unlocatableDraft = structuredClone(draft)
  unlocatableDraft.claims[1].evidence = [{ channel: 'transcript', quote: '完全找不到的字幕片段XYZABC' }]
  const fullFallback = buildClaimPatchRetryContext(pack, unlocatableDraft, [1], { maxChars: 60000 })
  assert.equal(fullFallback.pack.transcriptRows.length, transcriptRows.length)

  const before = structuredClone(draft)
  const patched = applyClaimPatch(draft, {
    claims: [{ text: '修改后要点' }, { text: '试图改越权下标' }, { text: '越界' }],
    targetIndices: [2, 0, 99],
    title: '修改标题',
    templateData: { outcome: '新要点' },
  }, { allowedIndices: [2, 0] })
  assert.equal(patched.appliedCount, 2)
  assert.equal(patched.ignoredCount, 1)
  assert.equal(patched.draft.claims[2].text, '修改后要点')
  assert.equal(patched.draft.claims[2].evidence[0].quote, draft.claims[2].evidence[0].quote, 'shallow merge keeps omitted evidence')
  assert.equal(patched.draft.claims[0].text, '试图改越权下标')
  assert.equal(patched.draft.claims[1].text, draft.claims[1].text)
  assert.equal(patched.draft.title, '修改标题')
  assert.deepEqual(patched.draft.templateData, { outcome: '新要点' })
  assert.deepEqual(draft, before, 'originalDraft untouched')

  const positional = applyClaimPatch(draft, { claims: [{ text: '只改1号' }, { text: '拒绝第二项' }] }, { allowedIndices: [1] })
  assert.equal(positional.appliedCount, 1)
  assert.equal(positional.ignoredCount, 1)
  assert.equal(positional.draft.claims[1].text, '只改1号')
})

test('F2: retryDelayMsForFailure respects providerRetryAfterMs, local max and classifyModelFailure', () => {
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 3000, result: { providerRetryAfterMs: 60000 } }), 60000)
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 90000, result: { providerRetryAfterMs: 60000 } }), 90000)
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 3000, result: { failure: { providerRetryAfterMs: 45000 } } }), 45000)
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 1000, result: { headers: { 'retry-after': '5' } } }), 5000)
  assert.equal(retryDelayMsForFailure({ failureClass: classifyModelFailure({ code: 'HTTP_429', retryAfterMs: 12000 }) }), 12000)
  // F2 S5 (0.16.0): realistic Retry-After up to 300s is honored unclamped; pathological multi-hour values cap at 300s.
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 1000, result: { providerRetryAfterMs: 300000 } }), 300000)
  assert.equal(retryDelayMsForFailure({ localBackoffMs: 1000, result: { providerRetryAfterMs: 99999999 } }), 300000)
  assert.equal(classifyModelFailure({ code: 'HTTP_429', providerRetryAfterMs: 60000 }).retryAfterMs, 60000)
  assert.equal(classifyModelFailure({ code: 'HTTP_429', failure: { providerRetryAfterMs: 41000 } }).retryAfterMs, 41000)
  assert.equal(classifyModelFailure({ code: 'HTTP_429', providerRetryAfterMs: 60000, retryAfterMs: 12000 }).retryAfterMs, 60000)
})

// ---------------------------------------------------------------------------
// E2: planMaterialChunks, atomic checkpoints and deterministic merge
// ---------------------------------------------------------------------------

test('E2: planMaterialChunks splits large packs by UTF-8 budget without losing/duplicating transcript rows', () => {
  const transcriptRows = Array.from({ length: 500 }, (_, i) => ({
    start: i * 2,
    end: i * 2 + 1.8,
    text: `第${i}行字幕讲解关键步骤参数与注意事项，包含具体数值和判断标准。`,
  }))
  const danmaku = Array.from({ length: 1000 }, (_, i) => ({ id: `d${i}`, time: (i * 1.3) % 1000, text: `弹幕内容${i}` }))
  const comments = Array.from({ length: 80 }, (_, i) => ({ id: `c${i}`, text: `热评内容${i}`.repeat(8), likes: 100 - i }))
  const pack = { video: { title: '长视频分块', durationSec: 1000 }, transcriptRows, danmaku, comments }

  const below = planMaterialChunks({ ...pack, transcriptRows: transcriptRows.slice(0, 5) })
  assert.equal(below.needed, false)
  assert.deepEqual(below.chunks, [])
  assert.equal(planMaterialChunks({ transcriptRows: [] }).needed, false)
  assert.equal(DEFAULT_CHUNK_MAX_BYTES, 65536)
  assert.equal(DEFAULT_CHUNK_THRESHOLD_BYTES, 98304)

  const maxChunkBytes = 12000
  const planned = planMaterialChunks(pack, { maxChunkBytes, thresholdBytes: 30000, overlapRows: 2 })
  assert.equal(planned.needed, true)
  assert.ok(planned.chunks.length >= 4)
  const rebuilt = []
  let expectedStart = 0
  for (const chunk of planned.chunks) {
    assert.equal(chunk.startRow, expectedStart)
    assert.equal(chunk.endRow, expectedStart + chunk.pack.transcriptRows.length - 1)
    expectedStart = chunk.endRow + 1
    rebuilt.push(...pack.transcriptRows.slice(chunk.startRow, chunk.endRow + 1))
    assert.ok(Buffer.byteLength(JSON.stringify(chunk.pack), 'utf8') <= maxChunkBytes, `normal chunk within ${maxChunkBytes}B`)
    assert.ok(Buffer.byteLength(JSON.stringify(chunk.pack), 'utf8') <= planned.effectiveChunkBytes)
    assert.deepEqual(chunk.pack.contextBefore, transcriptRows.slice(Math.max(0, chunk.startRow - 2), chunk.startRow))
    const windowDanmaku = chunk.pack.danmaku
    for (const d of windowDanmaku) assert.ok(d.time >= chunk.startSec - 60 && d.time <= chunk.endSec + 60)
    for (let k = 1; k < chunk.pack.comments.length; k += 1) {
      assert.ok((chunk.pack.comments[k - 1].likes ?? 0) >= (chunk.pack.comments[k].likes ?? 0), 'comments kept in likes-desc order')
    }
  }
  assert.equal(expectedStart, transcriptRows.length)
  assert.deepEqual(rebuilt, transcriptRows, 'main transcript rows concatenate without gap or overlap')

  const oversized = { ...transcriptRows[0], text: '超'.repeat(20000) }
  const overPlan = planMaterialChunks(
    { video: { title: '单行超长' }, transcriptRows: [oversized, ...transcriptRows.slice(1, 20)] },
    { maxChunkBytes: 4000, thresholdBytes: 2000 },
  )
  assert.equal(overPlan.needed, true)
  const overChunk = overPlan.chunks.find((c) => c.pack.transcriptRows.includes(oversized))
  assert.ok(overChunk)
  assert.equal(overChunk.pack.transcriptRows.length, 1, 'oversized single row occupies its own chunk')
  assert.ok(Buffer.byteLength(JSON.stringify(overChunk.pack), 'utf8') <= overPlan.effectiveChunkBytes)
  assert.deepEqual(overPlan.chunks.flatMap((c) => c.pack.transcriptRows), [oversized, ...transcriptRows.slice(1, 20)])
})

test('E2: checkpoint write/read is atomic and meta-checked; corrupt and mismatch states explicit; clear works', (t) => {
  const { dir: root, paths } = tempPaths(t)
  const bvid = '../../evil BV1abc'
  const dir = synthesisCheckpointDirOf(paths, bvid)
  assert.ok(path.resolve(dir).startsWith(path.resolve(paths.localDir) + path.sep), 'checkpoint dir stays inside localDir')
  assert.ok(path.resolve(dir).startsWith(path.resolve(root)))

  const meta = { bvid: 'BV1abc', part: 1, provider: 'magpie', model: 'm1', tier: 'basic', templateHash: 'th1', chunkIndex: 0, chunkContentHash: 'cc1' }
  const fileName = chunkCheckpointFileName(meta)
  assert.equal(fileName, chunkCheckpointFileName(meta), 'fileName deterministic')
  assert.notEqual(fileName, chunkCheckpointFileName({ ...meta, chunkContentHash: 'cc2' }))

  const miss = readChunkCheckpoint(dir, fileName, meta)
  assert.deepEqual(miss, { ok: false, reason: 'MISS' })

  const value = { claims: [{ text: '分块要点', evidence: [] }] }
  const written = writeChunkCheckpoint(dir, fileName, { meta, value })
  assert.equal(written.ok, true)
  assert.ok(fs.existsSync(written.file))
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no leftover temp files')
  const readBack = readChunkCheckpoint(dir, fileName, meta)
  assert.deepEqual(readBack, { ok: true, value })
  assert.deepEqual(readChunkCheckpoint(dir, fileName, { ...meta, templateHash: 'OTHER' }), {
    ok: false, reason: 'MISMATCH', mismatchedKeys: ['templateHash'],
  })

  const badMeta = writeChunkCheckpoint(dir, 'c-1-invalidmeta', { meta: ['not', 'plain'], value })
  assert.equal(badMeta.ok, false)
  const circular = {}
  circular.self = circular
  const badValue = writeChunkCheckpoint(dir, 'c-1-circular', { meta, value: circular })
  assert.equal(badValue.ok, false)
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'failed writes clean temp files')

  fs.writeFileSync(written.file, '{"meta":broken', 'utf8')
  assert.deepEqual(readChunkCheckpoint(dir, fileName, meta), { ok: false, reason: 'CORRUPT' })
  assert.equal(clearSynthesisCheckpoints(paths, bvid), true)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(clearSynthesisCheckpoints(paths, bvid), true, 'clearing missing dir is still successful')
})

test('E2: dedupeMapClaims merges duplicate claims deterministically without losing first evidence objects', () => {
  const ev1 = { channel: 'transcript', quote: '字幕原文一' }
  const ev1Duplicate = { channel: 'transcript', quote: '字幕原文一', extra: 'later fields not kept' }
  const ev2 = { channel: 'comment', id: 'c_1', quote: '评论补充' }
  const ev3 = { channel: 'transcript', quote: '第三项证据' }
  const input = [
    [
      { text: '  要点 A  ', evidence: [ev1] },
      { text: '空文本忽略'.replace('空文本忽略', '   '), evidence: [ev3] },
    ],
    { claims: [
      { text: '要点 A', evidence: [ev1Duplicate, ev2, ev3] },
      { text: '要点 B', evidence: [ev3] },
    ] },
  ]
  const merged = dedupeMapClaims(input, { maxEvidencePerClaim: 2 })
  assert.equal(merged.length, 2)
  assert.equal(merged[0].text, '  要点 A  ', 'first claim text bytes preserved')
  assert.deepEqual(merged[0].evidence, [ev1, ev2], 'evidence deduped and capped, first objects kept')
  assert.equal(merged[0].evidence[0], ev1)
  assert.equal(merged[1].text, '要点 B')
  assert.deepEqual(dedupeMapClaims(input, { maxEvidencePerClaim: 2 }), merged, 'deterministic across runs')
})
