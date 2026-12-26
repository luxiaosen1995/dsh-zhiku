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
