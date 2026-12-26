/**
 * Settings persistence regression: an update is stored in the data root and
 * survives a fresh activation without editing the host config row (which
 * would reload the plugin and dispose the PTC tool bindings).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply, getLastState } from '../index.js'

const ORIGIN = 'http://127.0.0.1:17123'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-settings-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeFakeContext(workspacePath, { configEditor } = {}) {
  const registered = []
  const services = new Map()
  services.set('workingDirectory', { get: () => workspacePath })
  services.set('agents', { list: () => [], get: () => undefined })
  services.set('webServer', {
    getOrigin: () => ORIGIN,
    register() { return () => {} },
  })
  services.set('workspaceRegistry', {
    list: () => [],
    delete: async () => {},
    create: async (target, title) => ({ id: 'ws_test', path: target, title }),
  })
  if (configEditor) services.set('configEditor', configEditor)
  const ctx = {
    get: (name) => services.get(name),
    inject(_names, callback) { callback(ctx); return () => {} },
    on: () => () => {},
    tools: {
      register(definition) {
        const row = { definition, disposed: false }
        registered.push(row)
        return () => { row.disposed = true }
      },
    },
    logger: { info() {}, warn() {} },
    effect(factory) {
      const dispose = factory()
      return () => { if (typeof dispose === 'function') dispose() }
    },
  }
  return { ctx, registered }
}

function settingsTool(state) {
  const definition = state.tools.definitions.find((row) => row.name === 'bili_notes.settings')
  assert.ok(definition, 'bili_notes.settings is registered')
  return definition
}

test('a settings update persists locally and survives re-activation without a config editor reload', async (t) => {
  const workspacePath = tempDir(t)
  let editCalls = 0
  const configEditor = {
    entries: () => [{ options: { id: 'zhiku', name: 'dsh-zhiku' } }],
    edit: () => { editCalls += 1; throw new Error('settings save must not trigger a host config reload') },
  }
  const hostConfig = { workspacePath, workspaceTitle: '知库', demoFallback: true, reading: { receiptDefaultOpen: true, chatDefaultOpen: true } }
  const first = makeFakeContext(workspacePath, { configEditor })
  await apply(first.ctx, hostConfig)
  const state = getLastState()
  const before = await settingsTool(state).execute({ action: 'get' })
  assert.equal(before.ok, true)
  assert.equal(before.settings.reading.receiptDefaultOpen, true)

  const updated = await settingsTool(state).execute({
    action: 'update',
    patch: { reading: { receiptDefaultOpen: false, chatDefaultOpen: false } },
  })
  assert.equal(updated.ok, true, JSON.stringify(updated.error || updated))
  assert.equal(updated.persisted, true)
  assert.equal(editCalls, 0, 'the host config editor is not used for editable settings')
  assert.equal(updated.settings.reading.receiptDefaultOpen, false)
  assert.equal(updated.settings.reading.chatDefaultOpen, false)
  // The same live state sees the update immediately (no reload needed).
  const sameProcess = await settingsTool(getLastState()).execute({ action: 'get' })
  assert.equal(sameProcess.ok, true)
  assert.equal(sameProcess.settings.reading.receiptDefaultOpen, false)

  const file = path.join(getLastState().paths.localDir, 'settings.json')
  assert.equal(fs.existsSync(file), true)
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(stored.schemaVersion, 1)
  assert.equal(stored.sections.reading.receiptDefaultOpen, false)
  assert.equal(stored.sections.reading.chatDefaultOpen, false)

  // A cold activation gets the old host config values (true); the local
  // overlay must win and restore the saved values (false).
  const second = makeFakeContext(workspacePath)
  await apply(second.ctx, {
    workspacePath,
    workspaceTitle: '知库',
    demoFallback: true,
    reading: { receiptDefaultOpen: true, chatDefaultOpen: true },
  })
  const after = await settingsTool(getLastState()).execute({ action: 'get' })
  assert.equal(after.ok, true)
  assert.equal(after.settings.reading.receiptDefaultOpen, false)
  assert.equal(after.settings.reading.chatDefaultOpen, false)
})

test('editorial.runtime (concurrency + fallbackModels) persists locally across cold activation without host config reload', async (t) => {
  const workspacePath = tempDir(t)
  let editCalls = 0
  const configEditor = {
    entries: () => [{ options: { id: 'zhiku', name: 'dsh-zhiku' } }],
    edit: () => { editCalls += 1; throw new Error('runtime settings must not reload host config') },
  }
  const hostConfig = { workspacePath, workspaceTitle: '知库' }
  const first = makeFakeContext(workspacePath, { configEditor })
  await apply(first.ctx, hostConfig)
  let state = getLastState()

  const updated = await settingsTool(state).execute({
    action: 'update',
    patch: {
      editorial: {
        runtime: {
          concurrency: 4,
          modelTimeoutRetries: 1,
          fallbackModels: [{ provider: 'magpie', model: 'qwenwork/deepseek-flash', reasoningEffort: 'low' }],
        },
      },
    },
  })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(updated.persisted, true)
  assert.equal(editCalls, 0, 'saving concurrency/fallbackModels never touches host configEditor')

  const stored = JSON.parse(fs.readFileSync(path.join(state.paths.localDir, 'settings.json'), 'utf8'))
  assert.equal(stored.sections.editorial.runtime.concurrency, 4)
  assert.equal(stored.sections.editorial.runtime.fallbackModels[0].model, 'qwenwork/deepseek-flash')
  assert.equal(stored.sections.editorial.runtime.modelTimeoutRetries, 1)

  const invalid = await settingsTool(state).execute({
    action: 'update',
    patch: { editorial: { runtime: { concurrency: 99 } } },
  })
  assert.equal(invalid.ok, false, 'out-of-range concurrency rejected by shared validator')

  // Cold re-activation from the same data root restores runtime settings.
  const second = makeFakeContext(workspacePath)
  await apply(second.ctx, { workspacePath, workspaceTitle: '知库' })
  state = getLastState()
  const after = await settingsTool(state).execute({ action: 'get' })
  assert.equal(after.ok, true)
  assert.equal(after.settings.editorial.runtime.concurrency, 4)
  assert.equal(after.editorial.settings.runtime.concurrency, 4)
  assert.equal(after.editorial.settings.runtime.fallbackModels[0].model, 'qwenwork/deepseek-flash')
  assert.equal(editCalls, 0)

  // bili_notes.poll validates and forwards concurrency / forceRetry.
  const pollDef = state.tools.definitions.find((row) => row.name === 'bili_notes.poll')
  const badConc = await pollDef.execute({ concurrency: 0 })
  assert.equal(badConc.ok, false)
  assert.equal(badConc.code || badConc.error?.code, 'INVALID_CONCURRENCY')
  const badForce = await pollDef.execute({ forceRetry: 'yes' })
  assert.equal(badForce.ok, false)
  const dryOk = await pollDef.execute({ dryRun: true, concurrency: 3, forceRetry: true })
  assert.equal(dryOk.ok, true, JSON.stringify(dryOk).slice(0, 300))
  assert.equal(dryOk.dryRun, true)
})

test('HTTP set_settings patch path (applySettingsPatch) stores and returns editorial.runtime without clobbering sibling fields', async (t) => {
  const { applySettingsPatch } = await import('../src/settings-patch.js')
  const { describeSettings } = await import('../src/http.js')
  const workspacePath = tempDir(t)
  const localDir = path.join(workspacePath, 'B站笔记', 'local')
  fs.mkdirSync(localDir, { recursive: true })
  let settings = { editorial: {} }
  const saveSettings = async (patch) => {
    if (patch.editorial) settings.editorial = { ...settings.editorial, ...patch.editorial, runtime: { ...(settings.editorial.runtime || {}), ...(patch.editorial.runtime || {}) } }
    safeWrite(localDir, settings)
    return { ok: true, persisted: true, settings }
  }
  function safeWrite(dir, obj) {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ schemaVersion: 1, sections: obj }, null, 2), 'utf8')
  }
  const fails = []
  const fail = (code, message, status) => { fails.push({ code, message, status }); const e = new Error(message); e.code = code; throw e }

  // Same payload the settings panel sends.
  const r1 = await applySettingsPatch({ editorial: { runtime: { fallbackModels: [{ provider: 'p1', model: 'm1', reasoningEffort: 'low' }] } } }, { config: settings, saveSettings, fail, describeSettings })
  assert.equal(r1.ok, true)
  assert.equal(r1.settings.editorial.runtime.fallbackModels.length, 1)
  assert.equal(r1.settings.editorial.runtime.concurrency, 3, 'describeSettings returns full normalized runtime for UI rehydration')

  // Saving only concurrency afterwards must not wipe fallbackModels on disk or in response.
  const r2 = await applySettingsPatch({ editorial: { runtime: { concurrency: 5 } } }, { config: settings, saveSettings, fail, describeSettings })
  assert.equal(r2.settings.editorial.runtime.concurrency, 5)
  assert.equal(r2.settings.editorial.runtime.fallbackModels.length, 1)
  const disk = JSON.parse(fs.readFileSync(path.join(localDir, 'settings.json'), 'utf8'))
  assert.equal(disk.sections.editorial.runtime.concurrency, 5)
  assert.equal(disk.sections.editorial.runtime.fallbackModels[0].model, 'm1')
  assert.equal(fails.length, 0)
})

