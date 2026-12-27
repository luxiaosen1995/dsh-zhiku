#!/usr/bin/env node
/**
 * End-to-end offline verification of S3 tool contracts through the REAL
 * tools.js -> manageDispatch -> http.js dispatchAction -> store.js path
 * (identical wiring to plugin/index.js). Seeds 60 synthetic-but-valid notes
 * cloned from plugin/fixtures/demo-lajizi.json into an isolated temp root,
 * checks panel HTTP path compatibility alongside Agent tool contracts, writes
 * optional --out JSON metrics, cleans up its temp dir, and exits non-zero on
 * any assertion failure.
 *
 *   node plugin/scripts/verify-s3-contract-e2e.mjs [--out <path.json>]
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createApiHandler } from '../src/http.js'
import { registerTools } from '../src/tools.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const BYTES = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8')

export async function runS3ContractE2e({ noteCount = 60 } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-s3-e2e-'))
  try {
    const store = createStore({ workspacePath: tmpRoot, now: () => new Date('2026-12-28T00:00:00.000Z') })
    store.ensure()
    const fixture = JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))
    const targetBvid = 'BV1Gx411c7hQ'
    const otherBvid = 'BV1xx411c7mD'
    for (let i = 0; i < noteCount; i += 1) {
      const note = structuredClone(fixture)
      note.id = `note_s3seed_${String(i).padStart(4, '0')}`
      note.title = `S3 契约种子笔记 ${i}`
      note.source = { ...note.source, bvid: i < 20 ? targetBvid : otherBvid }
      note.collectionIds = []
      note.createdAt = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString()
      note.updatedAt = note.createdAt
      store.saveNote(note, { version: false })
    }

    const config = { mode: 'live', snapshot: { enabled: false } }
    const orchestrator = createOrchestrator({ store, config, ctx: {} })
    const account = {
      status: () => ({ ok: true, gates: {}, actions: [], transportConfigured: false }),
      getGates: () => ({}),
      getWriteGrantStatus: () => ({ granted: false }),
    }
    const watch = {
      getStatus(options) {
        const base = { ok: true, enabled: true, autoRun: true, intervalMinutes: 60, running: false, nextRunAt: null, lastCycleAt: null, selection: { selected: [], unselected: [], complete: true } }
        return options?.selectionOnly ? base : { ...base, rules: {}, folders: [] }
      },
    }
    const depsProbe = async () => ({ ok: true, deps: { ffmpeg: { ok: true } }, missing: [], checkedAt: new Date().toISOString() })
    const handler = createApiHandler({
      store, orchestrator, account, paths: store.paths, config, state: {}, watch, depsProbe,
    })
    assert.equal(typeof handler.dispatchAction, 'function', 'createApiHandler exposes dispatchAction like production')

    const registered = []
    registerTools(
      { tools: { register(d) { registered.push(d); return () => {} } }, logger: { warn() {}, info() {} } },
      {
        orchestrator, account, store, paths: store.paths, config, workspaceRoot: store.paths.dataRoot,
        watch, depsProbe, manageDispatch: (action, payload) => handler.dispatchAction(action, payload),
        editorialCtx: {},
      },
    )
    const call = async (name, args = {}) => {
      const def = registered.find((d) => d.name === name)
      assert.ok(def, 'tool registered: ' + name)
      const raw = await def.execute(args)
      const rendered = def.output.render(args, raw)
      assert.ok(Array.isArray(rendered) && rendered[0]?.type === 'text' && typeof rendered[0].text === 'string')
      const parsedText = JSON.parse(rendered[0].text)
      return { raw: JSON.parse(JSON.stringify(raw)), renderTextLength: rendered[0].text.length, renderParsed: parsedText }
    }

    // 1. list_notes default cursor pagination + compact summaries + renderable JSON
    const list1 = await call('bili_notes.library', { action: 'list_notes' })
    assert.equal(list1.raw.total, noteCount)
    assert.equal(list1.raw.notes.length, Math.min(50, noteCount))
    assert.equal(list1.raw.compact, true)
    assert.equal(list1.renderParsed.total, noteCount, 'renderJson output is parseable JSON with total intact')
    assert.ok(list1.raw.notes.every((n) => n.body === undefined && n.claims === undefined && n.templateData === undefined))

    // 2. String bvid filter returns matching notes, nonexistent BV returns empty (not full library)
    const byBvid = await call('bili_notes.library', { action: 'list_notes', payload: { filter: targetBvid, limit: 100 } })
    assert.equal(byBvid.raw.total, Math.min(20, noteCount), 'string bvid filter total matches seeded count')
    assert.ok(byBvid.raw.notes.every((n) => n.bvid === targetBvid))
    const missingBvid = await call('bili_notes.library', { action: 'list_notes', payload: { filter: 'BV0000000000' } })
    assert.equal(missingBvid.raw.total, 0)
    assert.equal(missingBvid.raw.notes.length, 0, 'nonexistent string bvid must NOT return full library')

    // 3. Page 2 continuity + panel path without agentView keeps legacy { notes } shape
    const list2 = await call('bili_notes.library', { action: 'list_notes', payload: { cursor: list1.raw.nextCursor, limit: 50 } })
    const allIds = new Set([...list1.raw.notes, ...list2.raw.notes].map((n) => n.id))
    assert.equal(allIds.size, noteCount, 'two pages cover all notes with no duplicates')
    const panelList = await handler.dispatchAction('list_notes', { filter: { bvid: targetBvid } })
    assert.ok(Array.isArray(panelList.notes) && panelList.total === undefined, 'panel list_notes without agentView keeps { notes } legacy shape')

    // 4. get_note fields projection and default full note, both retaining revision
    const firstId = list1.raw.notes[0].id
    const metaOnly = await call('bili_notes.library', { action: 'get_note', payload: { id: firstId, fields: ['meta'] } })
    assert.equal(metaOnly.raw.note.id, firstId)
    assert.equal(metaOnly.raw.note.claims, undefined)
    assert.equal(metaOnly.raw.note.templateData, undefined)
    assert.equal(typeof metaOnly.raw.revision === 'string' ? metaOnly.raw.revision.length > 0 : Boolean(metaOnly.raw.noteFile), true)
    const fullNote = await call('bili_notes.library', { action: 'get_note', payload: { id: firstId } })
    assert.ok(Array.isArray(fullNote.raw.note.claims), 'get_note without fields still returns full note claims')
    assert.ok(BYTES(metaOnly.raw) < BYTES(fullNote.raw), 'meta projection smaller than full note')

    // 5. Agent minimal bootstrap vs panel full bootstrap
    const agentBoot = await call('bili_notes.library', { action: 'bootstrap' })
    assert.equal(agentBoot.raw.minimal, true)
    assert.ok(agentBoot.raw.notes.length <= 30)
    const panelBoot = await handler.dispatchAction('bootstrap', {})
    assert.equal(panelBoot.minimal, undefined, 'panel bootstrap keeps full buildBootstrap result')

    // 6. status lightweight vs diagnostic and settings.get sections
    const stLight = await call('bili_notes.status', {})
    const stDiag = await call('bili_notes.status', { diagnostic: true })
    assert.equal(stLight.raw.ok, true)
    assert.equal(stDiag.raw.ok, true)
    const setDefault = await call('bili_notes.settings', { action: 'get' })
    const setCatalog = await call('bili_notes.settings', { action: 'get', sections: ['catalog'] })
    assert.equal(setDefault.raw.ok, true)
    assert.ok(setDefault.raw.editorial.settings && setDefault.raw.editorial.capabilities)
    assert.equal(setDefault.raw.editorial.catalog, undefined)
    assert.ok(Array.isArray(setCatalog.raw.editorial.catalog.providers))

    return {
      noteCount,
      metrics: {
        listDefaultBytes: BYTES(list1.raw),
        listDefaultRenderChars: list1.renderTextLength,
        listByBvidTotal: byBvid.raw.total,
        listByBvidBytes: BYTES(byBvid.raw),
        missingBvidTotal: missingBvid.raw.total,
        getNoteMetaBytes: BYTES(metaOnly.raw),
        getNoteFullBytes: BYTES(fullNote.raw),
        agentBootstrapBytes: BYTES(agentBoot.raw),
        panelBootstrapBytes: BYTES(panelBoot),
        statusLightBytes: BYTES(stLight.raw),
        statusDiagnosticBytes: BYTES(stDiag.raw),
        settingsDefaultBytes: BYTES(setDefault.raw),
        settingsCatalogBytes: BYTES(setCatalog.raw),
        panelListShapeLegacy: panelList.total === undefined,
        panelBootstrapUnchanged: panelBoot.minimal === undefined,
      },
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

async function main() {
  const idx = process.argv.indexOf('--out')
  const outFile = idx >= 0 ? process.argv[idx + 1] : null
  const result = await runS3ContractE2e()
  const out = { ok: true, checkedAt: new Date().toISOString(), ...result }
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
    fs.writeFileSync(path.resolve(outFile), JSON.stringify(out, null, 2) + '\n', 'utf8')
  }
  console.log('PASS s3-contract-e2e ' + JSON.stringify(out.metrics))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('FAIL s3-contract-e2e: ' + (error?.stack ?? error?.message ?? error))
    process.exit(1)
  })
}
