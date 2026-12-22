#!/usr/bin/env node
/**
 * Zero-dependency, deterministic micro-benchmarks for dsh-zhiku.
 *
 *   node plugin/scripts/bench.mjs
 *   node plugin/scripts/bench.mjs --plugin-dir=C:/path/to/plugin --json=C:/tmp/result.json
 *
 * The fixture is synthetic, temporary and clock-free; no real knowledge base,
 * account or network is touched. Run the same script against the frozen
 * baseline and the candidate on one machine before claiming a speedup.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const here = path.dirname(fileURLToPath(import.meta.url))
const ownPluginDir = path.resolve(here, '..')

function parseArgs(argv) {
  const args = { pluginDir: ownPluginDir, json: '', rounds: 9, notes: 1200 }
  for (const raw of argv) {
    if (raw === '--help' || raw === '-h') args.help = true
    else if (raw.startsWith('--plugin-dir=')) args.pluginDir = path.resolve(raw.slice(13))
    else if (raw.startsWith('--json=')) args.json = path.resolve(raw.slice(7))
    else if (raw.startsWith('--rounds=')) args.rounds = Math.max(3, Math.min(30, Number(raw.slice(9)) || 9))
    else if (raw.startsWith('--notes=')) args.notes = Math.max(2, Math.min(10000, Math.floor(Number(raw.slice(8)) || 1200)))
    else throw new Error('bench: unknown argument ' + raw)
  }
  return args
}

function round(value, digits = 3) {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function summarize(samples) {
  const sorted = samples.slice().sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
  return {
    medianMs: round(sorted[Math.floor(sorted.length / 2)]),
    p95Ms: round(at(0.95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
  }
}

async function measure(name, fn, { rounds, targetMs = 60, minIterations = 5, maxIterations = 500 }) {
  const calibrationStart = performance.now()
  fn(0)
  const single = Math.max(0.0005, performance.now() - calibrationStart)
  const iterations = Math.max(minIterations, Math.min(maxIterations, Math.round(targetMs / Math.max(single, 0.0005))))
  for (let i = 0; i < Math.min(iterations, 12); i++) fn(i)
  const samples = []
  for (let r = 0; r < rounds; r++) {
    const started = performance.now()
    for (let i = 0; i < iterations; i++) fn(r * iterations + i)
    samples.push((performance.now() - started) / iterations)
  }
  return { name, iterationsPerRound: iterations, ...summarize(samples) }
}

function syntheticSummary(index, withDerivedFields) {
  const words = '红烧肉 炒糖色 焯水 火候 调味 收汁 家常菜 视频笔记 证据来源 原文核对 步骤拆解 '.repeat(3)
  const row = {
    id: 'note_bench' + String(index).padStart(5, '0'),
    title: '红烧肉教程 ' + index + ' 家常做法',
    template: 'recipe',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    demo: false,
    source: { bvid: 'BV1xx411c7mD', title: '红烧肉原视频 ' + index, owner: '测试作者', durationSec: 300 },
    claimCount: 8,
    anchorCount: 10,
    pendingCount: 1,
    pending: [{ claimId: 'claim_1', text: '火候是否合适待核', reason: 'NO_SECOND_SOURCE' }],
    searchText: ('红烧肉 家常做法 ' + index + ' ' + words).toLowerCase(),
  }
  if (withDerivedFields) {
    row.divergenceCount = 1
    row.referenceCount = 0
    row.referenceKinds = []
  }
  return row
}

function writeLegacyIndex(store, count) {
  // Existing on-disk indexes predate derived summary fields. Write this shape
  // directly so both the old and the new implementation see the same input.
  const rows = Array.from({ length: count }, (_, index) => syntheticSummary(index, false))
  fs.writeFileSync(store.paths.kbFile, JSON.stringify({ schemaVersion: 1, notes: rows, updatedAt: '2026-12-21T00:00:00.000Z' }, null, 2), 'utf8')
  return fs.statSync(store.paths.kbFile).size
}

async function storeBench(args) {
  const storeModule = await import(pathToFileURL(path.join(args.pluginDir, 'src', 'store.js')).href)
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-bench-'))
  try {
    const store = storeModule.createStore({ workspacePath: directory, now: () => new Date('2026-12-21T00:00:00.000Z') })
    const kbBytes = writeLegacyIndex(store, args.notes)
    // First read performs the one-time legacy enrichment; measured rounds are
    // steady-state reads/search after that, matching normal repeated use.
    const firstRead = store.readKb()
    if (firstRead.notes.length !== args.notes) throw new Error('fixture read returned ' + firstRead.notes.length + ' notes')
    const bench = { notes: args.notes, kbBytes }
    bench.readKb = await measure('readKb', () => store.readKb(), { rounds: args.rounds })
    bench.searchHit = await measure('kbSearch-hit', (i) => {
      const result = store.kbSearch('红烧肉 ' + ((i || 0) % args.notes))
      if (!result.hits.length) throw new Error('hit fixture must return at least one hit')
    }, { rounds: args.rounds })
    bench.searchMiss = await measure('kbSearch-miss', () => {
      const result = store.kbSearch('不存在的检索词')
      if (result.hits.length) throw new Error('miss fixture must not return hits')
    }, { rounds: args.rounds })
    return bench
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

async function clientBench(args) {
  const runtimeModule = await import(pathToFileURL(path.join(ownPluginDir, 'tests', 'browser-smoke', 'runtime.mjs')).href)
  const runtime = runtimeModule.createRuntime({ width: 1440, height: 900 })
  const loaded = await runtime.load(path.join(args.pluginDir, 'client.js'))
  const H = loaded.__test.helpers
  const note = {
    id: 'note_bench', title: '大笔记', template: 'recipe', templateId: 'recipe',
    templateData: {
      outcome: '一句话要点',
      params: Array.from({ length: 20 }, (_, i) => ({ label: '参数' + i, value: '值' + i })),
      steps: Array.from({ length: 16 }, (_, i) => ({ title: '步骤' + i, text: '详细步骤说明 '.repeat(12), claimId: 'claim_' + (i + 1) })),
      cautions: Array.from({ length: 6 }, (_, i) => ({ kind: 'pending', title: '待核' + i, text: '待核说明'.repeat(6) })),
    },
    claims: Array.from({ length: 200 }, (_, i) => ({ id: 'claim_' + (i + 1), text: '结论文本 '.repeat(12) + '[1]', cite: [1], anchors: ['anchor_1'], unresolved: false })),
    anchors: [{ id: 'anchor_1', start: 10, end: 20, quote: '引用'.repeat(15), subtitle: '字幕' }],
    divergence: [], pending: [],
  }
  return {
    buildTemplateModel: await measure('buildTemplateModel-200claims', () => { if (!H.buildTemplateModel(note)) throw new Error('model missing') }, { rounds: args.rounds, targetMs: 100, minIterations: 20, maxIterations: 2000 }),
  }
}

function largeRenderNote(base, count) {
  const note = structuredClone(base)
  const firstClaim = note.claims[0]
  const firstAnchor = note.anchors[0]
  note.claims = Array.from({ length: count }, (_, index) => ({
    ...firstClaim,
    id: 'claim_' + (index + 1),
    text: '第 ' + (index + 1) + ' 条结论：火候与调味的核对说明。[1]',
    cite: [1],
    anchors: ['anchor_' + (index + 1)],
    unresolved: index % 5 === 0,
    pendingReason: index % 5 === 0 ? 'NO_SECOND_SOURCE' : null,
  }))
  note.anchors = Array.from({ length: count }, (_, index) => ({
    ...firstAnchor,
    id: 'anchor_' + (index + 1),
    start: index * 10,
    end: index * 10 + 8,
    quote: '第 ' + (index + 1) + ' 条原文引用内容',
    evidence: { subtitle: '第 ' + (index + 1) + ' 条原文引用内容', danmaku: ['弹幕一', '弹幕二'], comments: ['评论一'] },
  }))
  note.pending = note.claims.filter((_, index) => index % 5 === 0).slice(0, 36).map((claim) => ({ claimId: claim.id, text: claim.text, reason: 'NO_SECOND_SOURCE' }))
  note.templateData = null
  note.sources = []
  return note
}

async function renderBench(args) {
  // The interaction harness resolves pluginDir from cwd when it is imported,
  // so enter the measured checkout first, then import the shared harness.
  const previousCwd = process.cwd()
  process.chdir(path.dirname(args.pluginDir))
  try {
    const harnessModule = await import(pathToFileURL(path.join(ownPluginDir, 'tests', 'browser-smoke', 'interaction-harness.mjs')).href)
    const bench = {}
    for (const count of [240, 600, 1000]) {
      const app = await harnessModule.fresh({ noteMutator: (base) => largeRenderNote(base, count) })
      await app.runtime.settle(app.root)
      await app.runtime.settle(app.root)
      const html = app.runtime.snapshot(app.root)
      if (!html.includes('第 ' + count + ' 条结论') || app.runtime.errors.length) {
        throw new Error('render fixture ' + count + ' failed: ' + JSON.stringify(app.runtime.errors))
      }
      // Warm the renderer, then measure repeated full Workbench HTML passes.
      for (let i = 0; i < 8; i++) app.runtime.snapshot(app.root)
      const samples = []
      for (let r = 0; r < args.rounds; r++) {
        const started = performance.now()
        for (let i = 0; i < 8; i++) app.runtime.snapshot(app.root)
        samples.push((performance.now() - started) / 8)
      }
      bench['workbenchRender-' + count + 'claims'] = {
        name: 'workbench-render-' + count + 'claims',
        htmlBytes: html.length,
        renderErrors: app.runtime.errors.length,
        warnings: app.runtime.warnings.length,
        ...summarize(samples),
      }
    }
    return bench
  } finally {
    process.chdir(previousCwd)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: node plugin/scripts/bench.mjs [--plugin-dir=DIR] [--json=FILE] [--rounds=9] [--notes=1200]')
    return 0
  }
  const result = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    pluginDir: args.pluginDir,
    store: await storeBench(args),
    client: await clientBench(args),
    render: await renderBench(args),
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  }
  if (args.json) {
    fs.mkdirSync(path.dirname(args.json), { recursive: true })
    fs.writeFileSync(args.json, JSON.stringify(result, null, 2) + '\n', 'utf8')
  }
  console.log(JSON.stringify(result, null, 2))
  return 0
}

main().then((code) => { process.exitCode = code }).catch((error) => { console.error('bench: FAIL ' + (error && error.stack ? error.stack : error)); process.exitCode = 1 })
