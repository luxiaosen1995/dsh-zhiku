/**
 * Stage 2 tools-layer contract tests (D1, D2, D4, D5, D7, E5, D9 guidance) — fully offline.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { ensureLayout, resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { registerTools, WORKSPACE_GUIDANCE } from '../src/tools.js'
import { mergeEditorialConfig } from '../src/editorial.js'

function makeEditorialCtx() {
  const calls = { listModels: 0, resolveModelInfo: 0 }
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'host', model: 'host-m', reasoningEffort: 'high' }) },
    llm: {
      listProviders: async () => [{ id: 'host', name: 'Host' }],
      listModels: async () => { calls.listModels += 1; return [{ id: 'host-m', name: 'Host Model' }] },
      resolveModelInfo: async () => {
        calls.resolveModelInfo += 1
        return { provider: 'host', id: 'host-m', reasoning: { efforts: [{ id: 'high' }, { id: 'max' }], defaultEffort: 'high' } }
      },
      stream: async function* () { throw new Error('no stream expected') },
    },
  }
  return { ctx, calls }
}

function makeHarness(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-opt-s3-tools-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = resolvePaths({ workspacePath: dir })
  ensureLayout(paths)
  const store = options.store ?? createStore({ workspacePath: paths.workspaceRoot, dataDirName: paths.dataDirName })
  const registered = []
  const ctx = { tools: { register(definition) { registered.push(definition); return () => {} } }, logger: { warn() {}, info() {} } }
  const orchestrator = options.orchestrator ?? { run: async () => ({ ok: true }), status: () => ({ ok: true, mode: 'live' }), mode: 'live', getSnapshotSummary: () => null }
  const editorialModel = options.editorialModel ?? makeEditorialCtx()
  registerTools(ctx, {
    orchestrator,
    account: options.account ?? { status: () => ({ gates: {} }) },
    store,
    paths,
    config: options.config ?? {},
    workspaceRoot: paths.dataRoot,
    ...(options.watch !== undefined ? { watch: options.watch } : {}),
    ...(options.depsProbe ? { depsProbe: options.depsProbe } : {}),
    ...(options.manageDispatch ? { manageDispatch: options.manageDispatch } : {}),
    ...(options.saveSettings ? { saveSettings: options.saveSettings } : {}),
    editorialCtx: options.editorialCtx ?? editorialModel.ctx,
  })
  const def = (name) => {
    const d = registered.find((row) => row.name === name)
    assert.ok(d, 'missing tool ' + name)
    return d
  }
  return {
    def,
    run: async (name, args = {}) => {
      const v = await def(name).execute(args)
      return JSON.parse(JSON.stringify(v))
    },
    paths,
    editorialModel,
  }
}

test('D1 renderJson keeps small payloads identical and returns parseable summary (< spill limit) for huge ones', (t) => {
  const h = makeHarness(t)
  const statusDef = h.def('bili_notes.status')
  const small = { ok: true, action: 'test', count: 3, items: [{ id: 'a' }] }
  const renderedSmall = statusDef.output.render({}, small)
  assert.equal(Array.isArray(renderedSmall) && renderedSmall[0].type === 'text', true)
  assert.deepEqual(JSON.parse(renderedSmall[0].text), small)

  const huge = {
    ok: true,
    action: 'list_notes',
    notes: Array.from({ length: 1500 }, (_, i) => ({ id: 'note_' + i, body: '很长的正文'.repeat(60) })),
  }
  const rendered = statusDef.output.render({}, huge)
  const text = rendered[0].text
  assert.ok(text.length < 24847, 'rendered summary stays below host spill threshold: ' + text.length)
  const parsed = JSON.parse(text, (k, v) => v)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.summary.counts.notes, 1500, 'summary reports real total count, never partial item count')
  assert.ok(parsed.summary && typeof parsed.hint === 'string' && parsed.hint.length > 0)
})

test('D2 list_notes accepts string bvid / query or object filter, pages with cursor, and never dumps whole library', async (t) => {
  const allNotes = Array.from({ length: 120 }, (_, i) => ({
    id: 'note_' + String(i).padStart(3, '0'),
    title: '笔记 ' + i,
    bvid: i === 0 ? 'BV1Gx411c7hQ' : 'BV1xx411c7mD',
    templateId: 'tutorial',
    overview: '简介'.repeat(150),
    body: '正文'.repeat(5000),
    claims: [{ text: 'x' }],
  }))
  const seenPayloads = []
  const manageDispatch = async (action, payload) => {
    seenPayloads.push({ action, payload: structuredClone(payload) })
    if (action !== 'list_notes') return { ok: true }
    return { ok: true, notes: allNotes.map((n) => structuredClone(n)) } // unpaginated mock backend
  }
  const h = makeHarness(t, { manageDispatch })
  const bvid = await h.run('bili_notes.library', { action: 'list_notes', payload: { filter: 'BV1Gx411c7hQ' } })
  assert.equal(bvid.ok, true)
  assert.equal(bvid.notes.length, 1, 'string bvid filter returns only matching note(s)')
  assert.equal(bvid.total, 1)
  assert.equal(bvid.notes[0].bvid, 'BV1Gx411c7hQ')
  assert.equal(bvid.notes[0].body, undefined)
  assert.equal(bvid.notes[0].claims, undefined)
  assert.equal(seenPayloads.at(-1).payload.agentView, true)
  assert.deepEqual(seenPayloads.at(-1).payload.filter.bvid, 'BV1Gx411c7hQ')

  // Page 1..3 continuity across 120 items
  const p1 = await h.run('bili_notes.library', { action: 'list_notes' })
  assert.equal(p1.total, 120)
  assert.equal(p1.notes.length, 50)
  assert.equal(p1.hasMore, true)
  assert.equal(p1.nextCursor, '50')
  const p2 = await h.run('bili_notes.library', { action: 'list_notes', payload: { cursor: p1.nextCursor } })
  assert.equal(p2.notes.length, 50)
  assert.equal(p2.notes[0].id, 'note_050')
  const p3 = await h.run('bili_notes.library', { action: 'list_notes', payload: { cursor: p2.nextCursor } })
  assert.equal(p3.notes.length, 20)
  assert.equal(p3.hasMore, false)
  assert.equal(p3.nextCursor, null)
  const ids = [...p1.notes, ...p2.notes, ...p3.notes].map((n) => n.id)
  assert.equal(new Set(ids).size, 120, 'no duplicate or skipped items across cursor pages')

  // Non-BV string becomes query filter
  await h.run('bili_notes.library', { action: 'list_notes', payload: { filter: '辣子鸡' } })
  assert.deepEqual(seenPayloads.at(-1).payload.filter, { query: '辣子鸡' })

  // Structured errors for invalid filter/limit/cursor, never throws
  assert.equal((await h.run('bili_notes.library', { action: 'list_notes', payload: { filter: 42 } })).ok, false)
  const badLimit = await h.run('bili_notes.library', { action: 'list_notes', payload: { limit: 0 } })
  assert.equal(badLimit.ok, false)
  assert.equal(badLimit.error.code, 'INVALID_LIMIT')
  assert.equal((await h.run('bili_notes.library', { action: 'list_notes', payload: { cursor: 'abc' } })).ok, false)
})

test('D3 get_note fields validation and pass-through to backend (single string normalized to array)', async (t) => {
  const seen = []
  const manageDispatch = async (action, payload) => {
    seen.push({ action, payload })
    return { note: { id: 'note_abcd', title: '测试笔记' }, revision: 'rev1', fields: payload.fields }
  }
  const h = makeHarness(t, { manageDispatch })
  const r1 = await h.run('bili_notes.library', { action: 'get_note', payload: { id: 'note_abcd', fields: 'claims' } })
  assert.equal(r1.ok, true)
  assert.deepEqual(seen.at(-1).payload.fields, ['claims'])
  assert.deepEqual(r1.fields, ['claims'])
  assert.equal(r1.revision, 'rev1')

  const r2 = await h.run('bili_notes.library', { action: 'get_note', payload: { id: 'note_abcd', fields: ['meta', 'outline'] } })
  assert.equal(r2.ok, true)
  assert.deepEqual(seen.at(-1).payload.fields, ['meta', 'outline'])

  const bad = await h.run('bili_notes.library', { action: 'get_note', payload: { id: 'note_abcd', fields: ['unknown_group'] } })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'INVALID_NOTE_FIELDS')
  assert.equal(seen.length, 2, 'invalid fields rejected before calling backend')
})

test('D5 status default keeps watch.selection + lightweight snapshots and caches deps probe for 10s; diagnostic expands', async (t) => {
  let depsCalls = 0
  const depsProbe = async () => { depsCalls += 1; return { ok: true, deps: { ffmpeg: true }, missing: [], checkedAt: new Date().toISOString() } }
  const selection = { selected: ['fav_1'], unselected: ['fav_2'], selectedCount: 1, unselectedCount: 1, revision: 'rev-1', complete: true }
  const watchOptionsSeen = []
  const watch = {
    getStatus(options) {
      watchOptionsSeen.push(options)
      const base = {
        ok: true, enabled: true, autoRun: true, intervalMinutes: 30, running: false,
        nextRunAt: null, lastCycleAt: '2026-12-27T00:00:00.000Z', lastRunAt: '2026-12-27T00:00:00.000Z',
        lastCycle: null, selection,
      }
      return options?.selectionOnly ? base : { ...base, folders: Array.from({ length: 50 }, (_, i) => ({ id: 'f' + i })), rules: { folders: { fav_1: {} } } }
    },
  }
  const orchestrator = {
    run: async () => ({ ok: true }),
    status: () => ({
      ok: true, mode: 'live',
      snapshots: { ok: true, items: Array.from({ length: 445 }, (_, i) => ({ bvid: 'BV' + i })), totals: { count: 445, totalBytes: 999 } },
    }),
    mode: 'live',
    getSnapshotSummary: () => null,
  }
  const h = makeHarness(t, { orchestrator, watch, depsProbe })
  const s1 = await h.run('bili_notes.status', {})
  assert.equal(s1.ok, true)
  assert.deepEqual(s1.watch.selection, selection, 'watch.selection contract unchanged')
  assert.equal(s1.watch.folders, undefined)
  assert.equal(s1.watch.rules, undefined)
  assert.equal(s1.snapshots.items, undefined)
  assert.equal(s1.snapshots.totals.count, 445)
  assert.deepEqual(watchOptionsSeen[0], { selectionOnly: true })
  const s2 = await h.run('bili_notes.status', {})
  assert.equal(depsCalls, 1, 'depsProbe cached within 10s across repeated status calls')

  const sd = await h.run('bili_notes.status', { diagnostic: true, refreshDeps: true })
  assert.equal(depsCalls, 2)
  assert.equal(Array.isArray(sd.watch.folders), true)
  assert.ok(sd.watch.rules)
  assert.equal(sd.snapshots.items.length, 445)
  assert.equal(sd.diagnostic, true)
  assert.equal((await h.run('bili_notes.status', { diagnostic: 'yes' })).ok, false)
})

test('D7 poll aggregates skips by reason over full set and pages skipped/baselineSkipped without losing total', async (t) => {
  const skipped = Array.from({ length: 120 }, (_, i) => ({ bvid: 'BV' + i, reason: i < 90 ? 'NOTE_EXISTS' : 'RETRY_PENDING' }))
  const baselineSkipped = Array.from({ length: 60 }, (_, i) => ({ bvid: 'B' + i, reason: 'INITIAL_BASELINE' }))
  let runCalls = 0
  const watch = {
    runCycle: async () => {
      runCalls += 1
      return { ok: true, dryRun: false, skipped, baselineSkipped, noted: [], assessed: [], planned: [], failed: [], folderErrors: [] }
    },
    getStatus: () => ({ ok: true, selection: {} }),
  }
  const store = { listNotes: () => [], getNote: () => null, paths: {} }
  const h = makeHarness(t, { watch, store })
  const r1 = await h.run('bili_notes.poll', { dryRun: true })
  assert.equal(r1.ok, true)
  assert.equal(r1.skipsTotal, 120)
  assert.deepEqual(r1.skipsByReason, { NOTE_EXISTS: 90, RETRY_PENDING: 30 })
  assert.equal(r1.skipped.length, 50)
  assert.equal(r1.baselineSkipped.length, 50)
  assert.equal(r1.skipsNextCursor, '50')
  assert.equal(r1.skipsHasMore, true)

  // Pass skipsCursor to page READ-ONLY from cache: runCycle must NOT be called again.
  const r2 = await h.run('bili_notes.poll', { skipsCursor: r1.skipsNextCursor, skipsLimit: 60 })
  assert.equal(runCalls, 1, 'paging with skipsCursor must NOT re-run watch.runCycle side effects')
  assert.equal(r2.fromPollCache, true)
  assert.equal(r2.skipped.length, 60)
  assert.equal(r2.skipsHasMore, true)
  assert.equal(r2.skipsNextCursor, '110')
  const r3 = await h.run('bili_notes.poll', { skipsCursor: r2.skipsNextCursor, skipsLimit: 60 })
  assert.equal(r3.skipped.length, 10)
  assert.equal(r3.skipsHasMore, false)
  assert.equal(r3.skipsNextCursor, null)
  assert.equal(runCalls, 1, 'all cursor pages come from cache with zero extra poll cycles')
  const combinedBvid = [...r1.skipped, ...r2.skipped, ...r3.skipped].map((s) => s.bvid)
  assert.equal(new Set(combinedBvid).size, 120, 'all 120 items covered uniquely across 3 cursor pages')
  assert.equal(r2.skipsTotal, 120, 'total and byReason remain full-cycle aggregates on later pages')

  const beforeCalls = runCalls
  assert.equal((await h.run('bili_notes.poll', { skipsLimit: 0 })).ok, false)
  assert.equal((await h.run('bili_notes.poll', { skipsCursor: '-3' })).ok, false)
  assert.equal(runCalls, beforeCalls, 'invalid pagination params rejected before running watch')
})

test('D4 settings.get sections projection and catalog TTL cache behavior', async (t) => {
  const h = makeHarness(t, { config: { reading: { receiptDefaultOpen: true } } })
  const defGet = await h.run('bili_notes.settings', { action: 'get' })
  assert.equal(defGet.ok, true)
  assert.ok(defGet.settings && defGet.editorial.settings && defGet.editorial.capabilities.stages)
  assert.equal(defGet.editorial.catalog, undefined, 'default omits model catalog')
  assert.equal(defGet.editorial.templates, undefined, 'default omits full prompt templates')

  const catalogOnly = await h.run('bili_notes.settings', { action: 'get', sections: ['catalog'] })
  assert.equal(catalogOnly.ok, true)
  assert.equal(catalogOnly.settings, undefined)
  assert.ok(Array.isArray(catalogOnly.editorial.catalog.providers) && catalogOnly.editorial.catalog.providers.length > 0)
  assert.equal(catalogOnly.editorial.settings, undefined)

  const templatesOnly = await h.run('bili_notes.settings', { action: 'get', sections: ['templates'] })
  assert.equal(templatesOnly.ok, true)
  assert.ok(templatesOnly.editorial.templates && templatesOnly.editorial.templates.defaults)
  assert.equal(templatesOnly.editorial.catalog, undefined)

  const all = await h.run('bili_notes.settings', { action: 'get', sections: ['all'] })
  assert.ok(all.settings && all.editorial.catalog && all.editorial.templates)
  assert.ok(Buffer.byteLength(JSON.stringify(all), 'utf8') > Buffer.byteLength(JSON.stringify(defGet), 'utf8'))

  const bad = await h.run('bili_notes.settings', { action: 'get', sections: ['secrets'] })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'INVALID_SETTINGS_SECTIONS')
})

test('E5 semantic settings gate requires top-level user confirmation, logs audits, and never saves unconfirmed tier/prompt', async (t) => {
  const config = { editorial: { synthesis: { tier: 'basic', model: { provider: null, model: null } }, assessment: { prompt: { system: null, user: null } } } }
  let saves = 0
  const saveSettings = async (patch) => {
    saves += 1
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'editorial') config.editorial = mergeEditorialConfig(config.editorial, value)
      else config[key] = value
    }
    return { ok: true, persisted: true, settings: JSON.parse(JSON.stringify(config)) }
  }
  const h = makeHarness(t, { config, saveSettings })
  const auditFile = path.join(h.paths.localDir, 'model-policy-audit.ndjson')

  // 1. Unconfirmed tier change rejected atomically
  const denied = await h.run('bili_notes.settings', { action: 'update', patch: { editorial: { synthesis: { tier: 'community' } } } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'SEMANTIC_SETTINGS_CONFIRM_REQUIRED')
  assert.equal(denied.requiresUserConfirmation, true)
  assert.deepEqual(denied.fields, ['editorial.synthesis.tier'])
  assert.equal(saves, 0)
  assert.equal(config.editorial.synthesis.tier, 'basic')

  // 2. Confirm flags smuggled inside patch do NOT count as user confirmation
  const smuggled = await h.run('bili_notes.settings', {
    action: 'update',
    patch: { editorial: { synthesis: { tier: 'community' } }, confirmSemanticChange: true, userIntent: '塞在 patch 里的假确认字段' },
  })
  assert.equal(smuggled.ok, false)
  assert.equal(saves, 0)

  // 3. userIntent too short rejected
  const shortIntent = await h.run('bili_notes.settings', {
    action: 'update', patch: { editorial: { synthesis: { prompt: { user: '自定义提示词 {{evidenceJson}}' } } } },
    confirmSemanticChange: true, userIntent: '改',
  })
  assert.equal(shortIntent.ok, false)
  assert.equal(saves, 0)

  // 4. Valid top-level confirmation passes & persists and audits userIntent
  const intent = '用户明确要求改成社区档核对评论'
  const allowed = await h.run('bili_notes.settings', {
    action: 'update', patch: { editorial: { synthesis: { tier: 'community' } } },
    confirmSemanticChange: true, userIntent: intent,
  })
  assert.equal(allowed.ok, true, JSON.stringify(allowed))
  assert.equal(saves, 1)
  assert.equal(config.editorial.synthesis.tier, 'community')

  // 5. Non-semantic setting (threshold or reading) works without confirm
  const normal = await h.run('bili_notes.settings', { action: 'update', patch: { reading: { receiptDefaultOpen: false } } })
  assert.equal(normal.ok, true)
  assert.equal(saves, 2)

  const auditLines = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  const deniedAudits = auditLines.filter((r) => r.kind === 'semantic-policy-denied')
  const confirmedAudits = auditLines.filter((r) => r.kind === 'semantic-policy-confirmed')
  assert.equal(deniedAudits.length, 3)
  assert.ok(deniedAudits.every((r) => r.persisted === false))
  assert.equal(confirmedAudits.length, 1)
  assert.equal(confirmedAudits[0].userIntent, intent)
  assert.equal(confirmedAudits[0].persisted, true)
})

test('D9 / A3 / A4 guidance preserves all prior safety needles and adds model lock, worker, and projection rules', () => {
  for (const needle of [
    'MODEL_POLICY_USER_ONLY',
    'SEMANTIC_SETTINGS_CONFIRM_REQUIRED',
    'confirmSemanticChange:true',
    '不改用别的模型、不提高并发或预算、不改写模型策略',
    '不存在“修复兼容错误”的自行改模型例外',
    '两阶段都继承宿主当前选择的思考等级',
    '保存的 reasoningEffort 在该路径被忽略（不会再强制 low）',
    'watch.selection',
    '不要整片 `inspect` 大返回对象',
    '短任务**不要拆子代理 worker**',
    'sections:["catalog"]',
  ]) assert.equal(WORKSPACE_GUIDANCE.includes(needle), true, 'missing needle: ' + needle)
})

test('review 0.15.0 #1: poll cursor paging never re-runs poll, baselineSkipped pages independently, cache-miss refuses side effects', async (t) => {
  const skipped = [{ bvid: 'BVonly1', reason: 'NOTE_EXISTS' }]
  const baselineSkipped = Array.from({ length: 100 }, (_, i) => ({ bvid: 'B' + i, reason: 'INITIAL_BASELINE' }))
  let runCalls = 0
  const watch = {
    runCycle: async () => {
      runCalls += 1
      return { ok: true, dryRun: true, skipped, baselineSkipped, noted: [], assessed: [], planned: [], failed: [], folderErrors: [] }
    },
    getStatus: () => ({ ok: true, selection: {} }),
  }
  const store = { listNotes: () => [], getNote: () => null, paths: {} }
  const h = makeHarness(t, { watch, store })
  const first = await h.run('bili_notes.poll', { dryRun: true })
  assert.equal(first.baselineSkipped.length, 50)
  assert.equal(first.baselineHasMore, true)
  assert.equal(first.baselineNextCursor, '50')
  assert.equal(first.skipsHasMore, false)

  const baseP2 = await h.run('bili_notes.poll', { baselineCursor: first.baselineNextCursor })
  assert.equal(runCalls, 1, 'baseline paging also avoids re-running poll')
  assert.equal(baseP2.baselineSkipped.length, 50)
  assert.equal(baseP2.baselineSkipped[0].bvid, 'B50')
  assert.equal(baseP2.baselineHasMore, false)
  assert.equal(baseP2.skipped[0].bvid, 'BVonly1')

  // Fresh tool harness with no prior poll -> cache miss must not execute runCycle
  const h2 = makeHarness(t, { watch, store })
  const miss = await h2.run('bili_notes.poll', { skipsCursor: '50' })
  assert.equal(miss.ok, false)
  assert.equal(miss.error.code, 'POLL_CURSOR_CACHE_MISS')
  assert.equal(runCalls, 1, 'cache miss never triggers runCycle')
})

test('review 0.15.0 #2: renderJson summary stays parseable and below spill for extreme action keys and non-plain-object arrays', (t) => {
  const h = makeHarness(t)
  const render = (v) => h.def('bili_notes.status').output.render({}, v)[0].text

  // 1. Huge action string (30KB)
  const bigAction = JSON.parse(render({ ok: true, action: 'A'.repeat(30000), rows: Array.from({ length: 500 }, (_, i) => ({ id: i, text: 'x'.repeat(80) })) }))
  assert.equal(bigAction.truncated, true)

  // 2. Nested objects with 20 dynamic 2KB key names containing arrays (reviewer's 40KB case)
  const longKeyNested = {}
  for (let i = 0; i < 25; i += 1) {
    longKeyNested['k'.repeat(2000) + i] = [{ a: 1 }, { a: 2 }]
  }
  // Wrap inside an outer object that also has top-level arrays with 1KB keys
  const topLongKeys = { ok: true }
  for (let i = 0; i < 25; i += 1) {
    topLongKeys['t'.repeat(1000) + i] = Array.from({ length: 100 }, () => ({ payload: 'y'.repeat(200) }))
  }
  topLongKeys.nestedGroup = longKeyNested
  const text2 = render(topLongKeys)
  assert.ok(text2.length < 24847, `extreme dynamic keys summary must stay below spill (${text2.length})`)
  assert.equal(JSON.parse(text2).truncated, true)

  // 3. Non-plain-object top-level array of large strings (>50KB)
  const bigArr = Array.from({ length: 100 }, () => 'z'.repeat(1000))
  const text3 = render(bigArr)
  assert.ok(text3.length < 24847, 'top-level non-plain-object array also summarized below spill')
  const p3 = JSON.parse(text3)
  assert.equal(p3.truncated, true)
  assert.equal(p3.total, 100)
})
