/**
 * S3 (0.15.0) storage / HTTP / watch / index contract tests (D2, D3, D5, D6, D7).
 *
 * All filesystem work happens in os.tmpdir() workspaces removed via t.after.
 * No network, no production profile, no tools.js execution paths.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { noteContentHash, toNoteSummary } from '../src/contracts.js'
import { createApiHandler } from '../src/http.js'
import { resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import {
  createWatch,
  defaultWatchRules,
  defaultWatchState,
  summarizeWatchSkips,
} from '../src/watch.js'

const DEMO = JSON.parse(
  fs.readFileSync(new URL('../fixtures/demo-lajizi.json', import.meta.url), 'utf8'),
)
const FIXED_NOW = '2026-12-27T04:00:00.000Z'
const BV_A = 'BV1xx411c7mD'
const BV_B = 'BV1ab411c7mE'
const BV_C = 'BV1cd411c7mF'

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-opt-s3-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function fixedNow() {
  return new Date(FIXED_NOW)
}

function noteInput(id, bvid, overrides = {}) {
  const { source: sourcePatch, ...rest } = overrides
  return {
    ...structuredClone(DEMO),
    ...rest,
    id,
    demo: false,
    title: rest.title ?? `笔记标题 ${id}`,
    templateId: rest.templateId,
    source: { ...DEMO.source, ...sourcePatch, bvid },
  }
}

function makeStoreEnv(t) {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo', editorial: { assessment: { enabled: false }, synthesis: { enabled: false } } }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  store.ensure()
  return { workspacePath, config, paths, store }
}

function seedThreeNotes(store) {
  const rows = [
    [noteInput('note_s3_0001', BV_A, { title: '红烧肉做法', templateId: 'recipe' }), '红烧肉做法'],
    [noteInput('note_s3_0002', BV_B, { title: '红烧肉进阶技巧', templateId: 'tutorial' }), '红烧肉进阶技巧'],
    [noteInput('note_s3_0003', BV_C, { title: '机械维修指南' }), '机械维修指南'],
  ]
  for (const [input] of rows) {
    const saved = store.saveNote(input)
    assert.equal(saved.ok, true)
  }
}

function makeWatchEnv(t, { bvids = [], rules: ruleOverrides = {}, state: stateOverrides = {}, run } = {}) {
  const workspacePath = tempDir(t)
  const paths = resolvePaths({ workspacePath })
  let clock = Date.parse(FIXED_NOW)
  const now = () => new Date(clock)
  const store = createStore({ workspacePath, now })
  store.ensure()

  const rules = {
    ...defaultWatchRules(),
    intervalMinutes: 30,
    enabled: true,
    autoRun: true,
    schedule: { kind: 'every', minutes: 30 },
    maxPerRun: 50,
    ...ruleOverrides,
    folders: { '111': { autoNote: true }, ...(ruleOverrides.folders ?? {}) },
  }
  fs.mkdirSync(path.dirname(paths.watchRulesFile), { recursive: true })
  fs.writeFileSync(paths.watchRulesFile, JSON.stringify(rules, null, 2), 'utf8')

  const initialState = {
    ...defaultWatchState(),
    folders: {
      fav_111: {
        initialized: true,
        knownBvids: [],
        lastSyncAt: null,
        lastRunAt: null,
        lastResult: null,
        failures: {},
      },
      ...(stateOverrides.folders ?? {}),
    },
    ...stateOverrides,
  }
  fs.writeFileSync(paths.watchStateFile, JSON.stringify(initialState, null, 2), 'utf8')

  const account = {
    async syncFavorites() {
      return { ok: true }
    },
  }
  const runCalls = []
  const orchestrator = {
    async run(input) {
      runCalls.push(input)
      if (typeof run === 'function') return run(input, runCalls.length)
      return {
        ok: true,
        mode: 'live',
        demo: false,
        noteId: `note_${input.request.slice(2, 10)}`,
        card: { title: `笔记 ${input.request}` },
      }
    },
  }
  const warnings = []
  const timerJobs = new Map()
  let nextTimerId = 0
  const watch = createWatch({
    store,
    account,
    orchestrator,
    paths,
    now,
    sleep: async () => {},
    random: () => 0.5,
    setTimeout: (fn, delay) => {
      nextTimerId += 1
      timerJobs.set(nextTimerId, { fn, delay })
      return nextTimerId
    },
    clearTimeout: (id) => timerJobs.delete(id),
    logger: { warn: (message) => warnings.push(String(message)) },
  })
  t.after(() => watch.dispose())

  store.saveCollection({
    sourceId: 111,
    title: '测试收藏夹',
    entries: bvids.map((bvid) => ({ bvid, aid: 1, title: `视频 ${bvid}` })),
    fetchedAt: new Date(clock).toISOString(),
    updatedAt: new Date(clock).toISOString(),
  })

  const readStateFile = () => JSON.parse(fs.readFileSync(paths.watchStateFile, 'utf8'))
  return { workspacePath, paths, store, watch, runCalls, warnings, readStateFile }
}

test('toNoteSummary exposes templateId and store.listNotes filters bvid/bvids/templateId and combines with query/collectionId/limit/lifecycle', (t) => {
  const { store } = makeStoreEnv(t)
  seedThreeNotes(store)
  store.saveCollection({
    sourceId: 111,
    title: '合集一',
    entries: [{ bvid: BV_A, aid: 1, title: 'A' }],
    fetchedAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  })

  assert.equal(toNoteSummary({ id: 'x' }).templateId, null)
  const summaries = store.listNotes()
  assert.equal(summaries.length, 3)
  assert.equal(summaries.find((row) => row.id === 'note_s3_0001').templateId, 'recipe')
  assert.equal(summaries.find((row) => row.id === 'note_s3_0003').templateId, null)

  // bvid: case-insensitive, trimmed, matches source.bvid
  const byBvid = store.listNotes({ bvid: `  ${BV_A.toLowerCase()}  ` })
  assert.deepEqual(byBvid.map((row) => row.id), ['note_s3_0001'])
  assert.deepEqual(store.listNotes({ bvid: 'BV1zz411c7zz' }), [])

  // bvids: set membership, trimmed + uppercased
  const byBvids = store.listNotes({ bvids: [BV_B.toLowerCase(), ` ${BV_C} `] })
  assert.deepEqual(new Set(byBvids.map((row) => row.id)), new Set(['note_s3_0002', 'note_s3_0003']))
  assert.deepEqual(store.listNotes({ bvids: [] }), [])

  // templateId: exact match, null rows never match a string
  assert.deepEqual(store.listNotes({ templateId: 'recipe' }).map((row) => row.id), ['note_s3_0001'])
  assert.deepEqual(store.listNotes({ templateId: 'missing_template' }), [])

  // combinations with query / collectionId / limit
  assert.deepEqual(
    store.listNotes({ query: '红烧肉', bvid: BV_A }).map((row) => row.id),
    ['note_s3_0001'],
  )
  assert.deepEqual(
    store.listNotes({ query: '红烧肉', templateId: 'recipe' }).map((row) => row.id),
    ['note_s3_0001'],
  )
  assert.deepEqual(
    store.listNotes({ bvid: BV_A, collectionId: 'fav_111' }).map((row) => row.id),
    ['note_s3_0001'],
  )
  assert.deepEqual(store.listNotes({ bvid: BV_B, collectionId: 'fav_111' }), [])
  assert.deepEqual(store.listNotes({ template: 'cooking', limit: 2 }).length, 2)

  // recycle-bin / hidden notes excluded
  const resetGuard = store.setNoteLifecycleGuard({ isHidden: (id) => id === 'note_s3_0001' })
  assert.deepEqual(store.listNotes({ bvid: BV_A }), [])
  resetGuard()
  assert.equal(store.listNotes({ bvid: BV_A }).length, 1)
})

function makeHttpHarness(t, { store, paths, config, orchestrator: orchOverrides = {}, watch = null, noteLifecycle = undefined } = {}) {
  const orchestrator = {
    mode: 'demo',
    status: () => ({ mode: 'demo' }),
    getNote: (id) => {
      const note = store.getNote(id)
      return note ? { ok: true, note } : { ok: false, code: 'NOTE_NOT_FOUND' }
    },
    ...orchOverrides,
  }
  const account = {
    getGates: () => ({ ok: true, gates: [] }),
    syncFavorites: async () => ({ ok: true }),
  }
  return createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    watch,
    ...(noteLifecycle !== undefined ? { noteLifecycle } : {}),
  })
}

test('http list_notes D2: string bvid/keyword filter, bvid object, panel compatibility and no filter mutation', async (t) => {
  const { store, paths, config } = makeStoreEnv(t)
  seedThreeNotes(store)
  store.saveCollection({
    sourceId: 111,
    title: '合集一',
    entries: [{ bvid: BV_A, aid: 1, title: 'A' }],
    fetchedAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  })
  const api = makeHttpHarness(t, { store, paths, config })

  // Panel path unchanged: { notes: [...] } only, string filter still narrows rows
  const panelBv = await api.dispatchAction('list_notes', { filter: BV_A })
  assert.deepEqual(Object.keys(panelBv), ['notes'])
  assert.equal(panelBv.notes.length, 1)
  assert.equal(panelBv.notes[0].source.bvid, BV_A)
  const panelDefault = await api.dispatchAction('list_notes', {})
  assert.deepEqual(Object.keys(panelDefault), ['notes'])
  assert.equal(panelDefault.notes.length, 3)

  // Agent path: exact BV string matches 1; absent valid BV returns empty, NOT whole library
  const hit = await api.dispatchAction('list_notes', { agentView: true, filter: BV_A })
  assert.equal(hit.ok, true)
  assert.equal(hit.total, 1)
  assert.equal(hit.notes.length, 1)
  assert.equal(hit.cursor, '0')
  assert.equal(hit.nextCursor, null)
  assert.equal(hit.hasMore, false)
  assert.equal(hit.limit, 50)
  const miss = await api.dispatchAction('list_notes', { agentView: true, filter: 'BV1000000000' })
  assert.deepEqual(miss.notes, [])
  assert.equal(miss.total, 0)
  assert.equal(miss.hasMore, false)

  // Non-BV string becomes query
  const queryRes = await api.dispatchAction('list_notes', { agentView: true, filter: '红烧肉' })
  assert.equal(queryRes.total, 2)

  // Object filter bvid, payload.bvid merge and collectionId merge without mutating caller filter
  const objRes = await api.dispatchAction('list_notes', { agentView: true, filter: { bvid: BV_B } })
  assert.equal(objRes.total, 1)
  assert.equal(objRes.notes[0].source.bvid, BV_B)
  const mergedBv = await api.dispatchAction('list_notes', { agentView: true, bvid: BV_C })
  assert.equal(mergedBv.total, 1)

  const frozenFilter = Object.freeze({ bvid: BV_A })
  const merged = await api.dispatchAction('list_notes', {
    agentView: true,
    filter: frozenFilter,
    collectionId: 'fav_111',
  })
  assert.equal(merged.total, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(frozenFilter, 'collectionId'), false)
})

test('http list_notes agentView pagination: default 50, cursor continuity, clamping and validation', async (t) => {
  const all = Array.from({ length: 125 }, (_, index) => ({
    id: `note_page_${String(index).padStart(4, '0')}`,
    title: `第 ${index} 条`,
  }))
  let lastStoreFilter = null
  const stubStore = {
    ensure: () => {},
    listNotes: (filter = {}) => {
      lastStoreFilter = filter
      return all.slice()
    },
  }
  const api = makeHttpHarness(t, { store: stubStore, paths: resolvePaths({ workspacePath: tempDir(t) }), config: {} })

  const p1 = await api.dispatchAction('list_notes', { agentView: true })
  assert.equal(p1.limit, 50)
  assert.equal(p1.total, 125)
  assert.equal(p1.notes.length, 50)
  assert.equal(p1.cursor, '0')
  assert.equal(p1.nextCursor, '50')
  assert.equal(p1.hasMore, true)
  assert.equal(lastStoreFilter.limit, undefined)

  const p2 = await api.dispatchAction('list_notes', { agentView: true, cursor: p1.nextCursor })
  const p3 = await api.dispatchAction('list_notes', { agentView: true, cursor: p2.nextCursor })
  assert.equal(p2.notes.length, 50)
  assert.equal(p2.nextCursor, '100')
  assert.equal(p3.notes.length, 25)
  assert.equal(p3.nextCursor, null)
  assert.equal(p3.hasMore, false)
  const concatenated = [...p1.notes, ...p2.notes, ...p3.notes]
  assert.equal(new Set(concatenated.map((row) => row.id)).size, 125)
  assert.deepEqual(concatenated.map((row) => row.id), all.map((row) => row.id))

  // Cursor beyond total clamps to total
  const overflow = await api.dispatchAction('list_notes', { agentView: true, cursor: '999' })
  assert.equal(overflow.cursor, '125')
  assert.equal(overflow.notes.length, 0)
  assert.equal(overflow.hasMore, false)

  // limit clamping 1-200; filter.limit honoured when payload.limit undefined
  assert.equal((await api.dispatchAction('list_notes', { agentView: true, limit: 500 })).limit, 200)
  assert.equal((await api.dispatchAction('list_notes', { agentView: true, limit: 0 })).limit, 1)
  const filterLimit = await api.dispatchAction('list_notes', { agentView: true, filter: { limit: 7 } })
  assert.equal(filterLimit.limit, 7)
  assert.equal(filterLimit.total, 125)
  assert.equal(filterLimit.notes.length, 7)

  for (const limit of [1.5, '20', NaN, null]) {
    await assert.rejects(
      api.dispatchAction('list_notes', { agentView: true, limit }),
      (err) => err.code === 'INVALID_LIMIT' && err.status === 400,
    )
  }
  for (const cursor of ['-1', 'abc', '1.5', 10, '1e2']) {
    await assert.rejects(
      api.dispatchAction('list_notes', { agentView: true, cursor }),
      (err) => err.code === 'INVALID_CURSOR' && err.status === 400,
    )
  }
})

test('http get_note D3: fields projection groups preserve revision/id, omit unrequested payloads and validate', async (t) => {
  const { store, paths, config } = makeStoreEnv(t)
  const input = noteInput('note_s3_full1', BV_A, {
    title: '投影测试笔记',
    templateId: 'recipe',
    templateVersion: '1.0.0',
    overview: '这是概览文本',
    templateData: { outcome: '红烧肉', steps: ['切块', '炖煮'] },
    collectionIds: [],
  })
  const saved = store.saveNote(input)
  assert.equal(saved.ok, true)
  const fullNote = store.getNote('note_s3_full1')
  const expectedRevision = noteContentHash(fullNote)
  const lifecycleStub = { editableView: (note) => ({ noteId: note.id, editable: true }) }
  const api = makeHttpHarness(t, { store, paths, config, noteLifecycle: lifecycleStub })

  // No fields: exact legacy shape and full note
  const legacy = await api.dispatchAction('get_note', { id: 'note_s3_full1' })
  assert.deepEqual(Object.keys(legacy).sort(), ['editable', 'note', 'noteFile', 'revision'])
  assert.deepEqual(legacy.note, fullNote)

  // meta
  const meta = await api.dispatchAction('get_note', { id: 'note_s3_full1', fields: 'meta' })
  assert.deepEqual(meta.fields, ['meta'])
  assert.equal(meta.revision, expectedRevision)
  assert.deepEqual(meta.editable, { noteId: 'note_s3_full1', editable: true })
  assert.equal(typeof meta.noteFile, 'string')
  assert.equal(meta.note.id, 'note_s3_full1')
  assert.equal(meta.note.title, '投影测试笔记')
  assert.equal(meta.note.overview, '这是概览文本')
  assert.equal(meta.note.templateId, 'recipe')
  assert.equal(meta.note.claimCount, fullNote.claims.length)
  for (const key of ['claims', 'anchors', 'references', 'templateData', 'body']) {
    assert.equal(key in meta.note, false, `meta must not include ${key}`)
  }

  // outline: templateData + slim claim skeleton, no anchors/references/full claims
  const outline = await api.dispatchAction('get_note', { id: 'note_s3_full1', fields: ['outline'] })
  assert.deepEqual(outline.fields, ['outline'])
  assert.deepEqual(outline.note.templateData, fullNote.templateData)
  assert.equal(outline.note.overview, '这是概览文本')
  assert.equal(outline.note.claims.length, fullNote.claims.length)
  assert.deepEqual(outline.note.claims[0], {
    id: fullNote.claims[0].id,
    text: fullNote.claims[0].text,
    unresolved: Boolean(fullNote.claims[0].unresolved),
  })
  assert.equal('anchors' in outline.note, false)
  assert.equal('references' in outline.note, false)
  assert.equal('body' in outline.note, false)

  // claims: full claims with evidence + divergence + title, no templateData/anchors
  const claimsRes = await api.dispatchAction('get_note', { id: 'note_s3_full1', fields: 'claims' })
  assert.deepEqual(claimsRes.note.claims, fullNote.claims)
  assert.equal(claimsRes.note.title, '投影测试笔记')
  assert.deepEqual(claimsRes.note.divergence, fullNote.divergence)
  assert.equal('templateData' in claimsRes.note, false)
  assert.equal('anchors' in claimsRes.note, false)

  // body: templateData/anchors/references/body/citationIndex/sources etc.
  const body = await api.dispatchAction('get_note', { id: 'note_s3_full1', fields: 'body' })
  assert.equal(body.note.id, 'note_s3_full1')
  assert.deepEqual(body.note.templateData, fullNote.templateData)
  assert.deepEqual(body.note.anchors, fullNote.anchors)
  assert.deepEqual(body.note.sources, fullNote.sources)
  assert.equal(body.note.body, fullNote.body)
  assert.equal('claims' in body.note, false)

  // Dedupe preserves request order; combination covers union of requested fields
  const combined = await api.dispatchAction('get_note', {
    id: 'note_s3_full1',
    fields: ['claims', 'meta', 'claims'],
  })
  assert.deepEqual(combined.fields, ['claims', 'meta'])
  assert.deepEqual(combined.note.claims, fullNote.claims)
  assert.equal(combined.note.overview, '这是概览文本')

  for (const bad of ['unknown', ['meta', 'bad'], [], 123, ['meta', null]]) {
    await assert.rejects(
      api.dispatchAction('get_note', { id: 'note_s3_full1', fields: bad }),
      (err) => err.code === 'INVALID_NOTE_FIELDS' && err.status === 400,
    )
  }
})

test('watch.getStatus selectionOnly D5 returns light view with full selection and default stays unchanged', (t) => {
  const bvids = ['BV1xx411c7m1', 'BV1xx411c7m2']
  const { watch } = makeWatchEnv(t, { bvids })
  const full = watch.getStatus()
  assert.ok(full.rules && typeof full.rules === 'object' && !Array.isArray(full.rules))
  assert.ok(Array.isArray(full.folders))
  assert.ok('autoGridAt' in full && 'migrationNotice' in full)

  const light = watch.getStatus({ selectionOnly: true })
  assert.deepEqual(Object.keys(light).sort(), [
    'autoRun', 'autoRunning', 'enabled', 'intervalMinutes', 'lastCycle', 'lastCycleAt',
    'lastRunAt', 'manualRunning', 'nextRunAt', 'ok', 'pendingAuto', 'running', 'selection',
  ])
  assert.deepEqual(light.selection, full.selection)
  assert.equal(typeof light.selection.complete, 'boolean')
  assert.equal('folders' in light, false)
  assert.equal('rules' in light, false)

  // Calling getStatus() again with no args still returns full shape
  const again = watch.getStatus()
  assert.ok(Array.isArray(again.folders) && again.rules && typeof again.rules === 'object')
})

test('D6 agentView bootstrap is minimal, omits heavy payloads, writes nothing and leaves panel bootstrap intact', async (t) => {
  const { store, paths, config } = makeStoreEnv(t)
  for (let i = 0; i < 36; i += 1) {
    const bvid = `BV1zz4${String(i).padStart(6, '0')}`
    const saved = store.saveNote(noteInput(`note_s3_b_${String(i).padStart(3, '0')}`, bvid, { title: `列表笔记 ${i}` }))
    assert.equal(saved.ok, true)
  }
  store.saveCollection({
    sourceId: 222,
    title: '测试夹',
    entries: [{ bvid: BV_A, aid: 1, title: 'A' }],
    fetchedAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  })
  const { watch } = makeWatchEnv(t, { bvids: [] })
  const api = makeHttpHarness(t, { store, paths, config, watch })

  const panelBoot = await api.dispatchAction('bootstrap', {})
  assert.equal(panelBoot.minimal, undefined)
  assert.equal(panelBoot.notes.length, 36)
  assert.ok(panelBoot.watch.rules && typeof panelBoot.watch.rules === 'object')
  assert.ok(Array.isArray(panelBoot.watch.folders))

  // Spy on disk writes during agent bootstrap: mirrorCollectionIndex must not run
  const originalWriteFileSync = fs.writeFileSync
  const originalRenameSync = fs.renameSync
  let writeCount = 0
  fs.writeFileSync = function (...args) {
    writeCount += 1
    return originalWriteFileSync.apply(this, args)
  }
  fs.renameSync = function (...args) {
    writeCount += 1
    return originalRenameSync.apply(this, args)
  }
  let agentBoot
  try {
    agentBoot = await api.dispatchAction('bootstrap', { agentView: true })
  } finally {
    fs.writeFileSync = originalWriteFileSync
    fs.renameSync = originalRenameSync
  }

  assert.equal(writeCount, 0, 'agent bootstrap must not write collection mirrors or state files')
  assert.equal(agentBoot.ok, true)
  assert.equal(agentBoot.minimal, true)
  assert.equal(agentBoot.notes.length, 30)
  assert.equal(agentBoot.notesTruncated, true)
  assert.equal(agentBoot.counts.notes, 36)
  assert.equal(agentBoot.counts.collections, 1)
  assert.equal(agentBoot.counts.templates, agentBoot.templates.length)
  assert.deepEqual(Object.keys(agentBoot.notes[0]).sort(), ['bvid', 'id', 'template', 'templateId', 'title', 'updatedAt'])
  assert.equal('entries' in agentBoot.collections[0], false)
  assert.equal('fields' in agentBoot.templates[0], false)
  assert.equal('prompt' in agentBoot.templates[0], false)
  assert.ok(agentBoot.watch.selection)
  assert.deepEqual(agentBoot.watch.selection, watch.getStatus().selection)
  assert.equal('items' in agentBoot.snapshotTotals, false)
  assert.ok(typeof agentBoot.hint === 'string' && agentBoot.hint.length > 0)

  const agentBytes = Buffer.byteLength(JSON.stringify(agentBoot), 'utf8')
  const panelBytes = Buffer.byteLength(JSON.stringify(panelBoot), 'utf8')
  assert.ok(agentBytes < 20_000, `agent bootstrap should be <20KB, got ${agentBytes}`)
  assert.ok(agentBytes < panelBytes, `agent (${agentBytes}) < panel (${panelBytes})`)

  // refresh action also honours agentView
  const refreshed = await api.dispatchAction('refresh', { agentView: true })
  assert.equal(refreshed.minimal, true)
})

test('summarizeWatchSkips aggregates counts with UNKNOWN fallback and stable order', () => {
  assert.deepEqual(summarizeWatchSkips(null), { total: 0, byReason: {} })
  assert.deepEqual(summarizeWatchSkips('not-array'), { total: 0, byReason: {} })
  const rows = [
    { reason: 'NOTE_EXISTS' },
    { reason: 'LIMIT' },
    { reason: 'NOTE_EXISTS' },
    { reason: '' },
    {},
    { reason: 'LIMIT' },
    { reason: 'NOTE_EXISTS' },
    { reason: 'LIMIT' },
    { reason: 'DUPLICATE_IN_CYCLE' },
    { reason: 'DUPLICATE_IN_CYCLE' },
  ]
  const summary = summarizeWatchSkips(rows)
  assert.equal(summary.total, 10)
  assert.deepEqual(summary.byReason, {
    LIMIT: 3,
    NOTE_EXISTS: 3,
    DUPLICATE_IN_CYCLE: 2,
    UNKNOWN: 2,
  })
  assert.deepEqual(Object.keys(summary.byReason), ['LIMIT', 'NOTE_EXISTS', 'DUPLICATE_IN_CYCLE', 'UNKNOWN'])
})

test('watch-state batching D7: fewer intermediate writes, final state on disk, second cycle stable, dryRun and setRules safe', async (t) => {
  const validBvids = Array.from({ length: 12 }, (_, i) => `BV1xx${String(i).padStart(7, '0')}`)
  const { paths, watch, readStateFile } = makeWatchEnv(t, { bvids: validBvids })

  const originalRename = fs.renameSync
  let stateRenames = 0
  fs.renameSync = function (from, to, ...rest) {
    if (path.resolve(String(to)) === path.resolve(paths.watchStateFile)) stateRenames += 1
    return originalRename.call(this, from, to, ...rest)
  }
  let first
  try {
    first = await watch.runCycle({ manual: true, concurrency: 2 })
  } finally {
    fs.renameSync = originalRename
  }
  assert.equal(first.noted.length, 12)
  assert.equal(stateRenames < 12, true, `expected batched writes (<12), got ${stateRenames}`)
  const afterFirst = readStateFile()
  assert.equal(afterFirst.folders.fav_111.knownBvids.length, 12)
  assert.equal(afterFirst.lastCycle.noted, 12)
  assert.equal(afterFirst.lastCycleAt, first.finishedAt)
  for (const bvid of validBvids) assert.ok(afterFirst.folders.fav_111.knownBvids.includes(bvid))

  // Second cycle: already-known items are skipped, state does not double
  const second = await watch.runCycle({ manual: true, concurrency: 2 })
  assert.equal(second.noted.length, 0)
  const afterSecond = readStateFile()
  assert.equal(afterSecond.folders.fav_111.knownBvids.length, 12)
  assert.equal(new Set(afterSecond.folders.fav_111.knownBvids).size, 12)
  assert.equal(afterSecond.folders.fav_111.lastResult.noted, 0)

  // dryRun never writes watch-state.json
  const beforeDry = fs.readFileSync(paths.watchStateFile, 'utf8')
  const dry = await watch.runCycle({ manual: true, dryRun: true, limit: 5 })
  assert.equal(dry.dryRun, true)
  assert.equal(fs.readFileSync(paths.watchStateFile, 'utf8'), beforeDry)

  // Non-runCycle setRules persists immediately to disk (synchronous readback)
  watch.setRules({ maxPerRun: 7, folders: { '111': { autoNote: false } } })
  const rulesOnDisk = JSON.parse(fs.readFileSync(paths.watchRulesFile, 'utf8'))
  assert.equal(rulesOnDisk.maxPerRun, 7)
  assert.equal(watch.getStatus().selection.selectedCount, 0)
})

test('watch-state batching flushes partial progress in finally on ABORTED stop', async (t) => {
  const validBvids = ['BV1aa0000001', 'BV1aa0000002', 'BV1aa0000003']
  const controller = new AbortController()
  const { paths, watch, readStateFile } = makeWatchEnv(t, {
    bvids: validBvids,
    run: async (input, count) => {
      if (count === 1) {
        return {
          ok: true,
          mode: 'live',
          demo: false,
          noteId: 'note_aborted_first',
          card: { title: '第一条成功' },
        }
      }
      controller.abort()
      return { ok: false, code: 'EDITORIAL_MODEL_ABORTED', message: '模型调用已取消', retryable: false }
    },
  })
  const result = await watch.runCycle({ manual: true, concurrency: 1, signal: controller.signal })
  assert.equal(result.stoppedBy, 'ABORTED')
  assert.equal(result.noted.length, 1)
  const onDisk = readStateFile()
  assert.ok(onDisk.folders.fav_111.knownBvids.includes(validBvids[0]), 'completed progress persisted after abort')
  assert.equal(onDisk.folders.fav_111.failures[validBvids[1]], undefined)
  assert.equal(fs.existsSync(path.join(path.dirname(paths.watchStateFile), '.lock')), false)
})
