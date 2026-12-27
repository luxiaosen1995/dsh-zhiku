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
import { Readable } from 'node:stream'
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
  const routes = new Map()
  services.set('webServer', {
    getOrigin: () => ORIGIN,
    register(route) { routes.set(route.path, route.handler); return () => {} },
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
  return { ctx, registered, routes }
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
  assert.equal(updated.settings, undefined, 'compact update receipt does not echo the whole settings tree')
  assert.ok(updated.changed.includes('reading.receiptDefaultOpen'))
  assert.ok(updated.changed.includes('reading.chatDefaultOpen'))
  // The same live state sees the update immediately (no reload needed).
  const sameProcess = await settingsTool(getLastState()).execute({ action: 'get' })
  assert.equal(sameProcess.ok, true)
  assert.equal(sameProcess.settings.reading.receiptDefaultOpen, false)
  assert.equal(sameProcess.settings.reading.chatDefaultOpen, false)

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

async function postApi(routes, pathName, action, payload) {
  const body = Buffer.from(JSON.stringify({ action, payload }))
  const req = Readable.from([body])
  req.method = 'POST'
  req.url = pathName
  req.headers = { 'content-type': 'application/json', 'content-length': String(body.length), origin: ORIGIN }
  const res = { statusCode: 0, body: '', headers: {}, setHeader(k, v) { this.headers[k] = v }, end(chunk) { this.body += String(chunk ?? '') } }
  await routes.get(pathName)(req, res)
  return { status: res.statusCode, json: JSON.parse(res.body) }
}

test('model policy is user-only: Agent runtime update denied; explicit user HTTP opt-in survives cold activation with audit and budgets', async (t) => {
  const workspacePath = tempDir(t)
  let editCalls = 0
  const configEditor = { entries: () => [{ options: { id: 'zhiku', name: 'dsh-zhiku' } }], edit: () => { editCalls += 1; throw new Error('runtime settings must not reload host config') } }
  const first = makeFakeContext(workspacePath, { configEditor })
  await apply(first.ctx, { workspacePath, workspaceTitle: '知库' })
  let state = getLastState()
  const runtimePatch = {
    concurrency: 4, modelTimeoutRetries: 1, fallbackEnabled: true,
    fallbackModels: [{ provider: 'magpie', model: 'qwenwork/deepseek-flash', reasoningEffort: 'low' }],
    maxModelCallsPerRun: 12, maxModelCallsPerBatch: 321,
  }
  const denied = await settingsTool(state).execute({ action: 'update', patch: { editorial: { runtime: runtimePatch } } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'MODEL_POLICY_USER_ONLY')
  assert.equal(fs.existsSync(path.join(state.paths.localDir, 'settings.json')), false, 'denied Agent call wrote nothing')
  assert.equal(denied.settings, undefined)

  // A real POST to the plugin's registered user-settings endpoint, with same-origin browser headers.
  const apiPath = state.route
  assert.equal(typeof first.routes.get(apiPath), 'function')
  const saved = await postApi(first.routes, apiPath, 'set_settings', { editorial: { runtime: runtimePatch } })
  assert.equal(saved.status, 200, JSON.stringify(saved))
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.data.persisted, true)
  assert.equal(editCalls, 0, 'saving runtime never touches host configEditor')
  const stored = JSON.parse(fs.readFileSync(path.join(state.paths.localDir, 'settings.json'), 'utf8'))
  assert.equal(stored.sections.editorial.runtime.concurrency, 4)
  assert.equal(stored.sections.editorial.runtime.fallbackEnabled, true)
  assert.equal(stored.sections.editorial.runtime.fallbackModels[0].model, 'qwenwork/deepseek-flash')
  assert.equal(stored.sections.editorial.runtime.modelTimeoutRetries, 1)
  assert.equal(stored.sections.editorial.runtime.maxModelCallsPerRun, 12)
  assert.equal(stored.sections.editorial.runtime.maxModelCallsPerBatch, 321)
  const auditFile = path.join(state.paths.localDir, 'model-policy-audit.ndjson')
  let auditRows = fs.readFileSync(auditFile, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  const changes = auditRows.filter((row) => row.kind === 'model-policy-change')
  assert.equal(changes.length, 1)
  assert.equal(changes[0].actor, 'user-settings-ui')
  assert.notEqual(changes[0].beforeDigest, changes[0].afterDigest)
  assert.equal(changes[0].policy.runtime.fallbackEnabled, true)
  assert.equal(changes[0].policy.runtime.maxModelCallsPerRun, 12)
  assert.equal(changes[0].policy.runtime.maxModelCallsPerBatch, 321)
  assert.equal(auditRows.some((row) => row.kind === 'model-policy-denied' && row.actor === 'agent-tool'), true)

  const rejected = await postApi(first.routes, apiPath, 'set_settings', { editorial: { runtime: { concurrency: 99 } } })
  assert.ok(rejected.status >= 400 || rejected.json.ok === false, 'out-of-range concurrency rejected by shared validator')

  // Cold re-activation restores the user's explicit opt-in and budgets from disk.
  const second = makeFakeContext(workspacePath)
  await apply(second.ctx, { workspacePath, workspaceTitle: '知库' })
  state = getLastState()
  const after = await settingsTool(state).execute({ action: 'get' })
  assert.equal(after.ok, true)
  assert.equal(after.settings.editorial.runtime.concurrency, 4)
  assert.equal(after.editorial.settings.runtime.concurrency, 4)
  assert.equal(after.settings.editorial.runtime.fallbackEnabled, true)
  assert.equal(after.settings.editorial.runtime.fallbackModels[0].model, 'qwenwork/deepseek-flash')
  assert.equal(after.settings.editorial.runtime.maxModelCallsPerRun, 12)
  assert.equal(after.settings.editorial.runtime.maxModelCallsPerBatch, 321)
  assert.equal(editCalls, 0)

  // Only the user can switch it off again; an Agent attempt cannot change the live config.
  const deniedOff = await settingsTool(state).execute({ action: 'update', patch: { editorial: { runtime: { fallbackEnabled: false, fallbackModels: [] } } } })
  assert.equal(deniedOff.error.code, 'MODEL_POLICY_USER_ONLY')
  const still = await settingsTool(state).execute({ action: 'get' })
  assert.equal(still.settings.editorial.runtime.fallbackEnabled, true)
  assert.equal(still.settings.editorial.runtime.fallbackModels.length, 1)
  const disabled = await postApi(second.routes, apiPath, 'set_settings', { editorial: { runtime: { fallbackEnabled: false, fallbackModels: [] } } })
  assert.equal(disabled.status, 200, JSON.stringify(disabled))
  auditRows = fs.readFileSync(auditFile, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  assert.equal(auditRows.filter((row) => row.kind === 'model-policy-change').length, 2, 'user disable is audited too')
  assert.equal(auditRows.filter((row) => row.kind === 'model-policy-change').at(-1).policy.runtime.fallbackEnabled, false)

  const third = makeFakeContext(workspacePath)
  await apply(third.ctx, { workspacePath, workspaceTitle: '知库' })
  state = getLastState()
  const off = await settingsTool(state).execute({ action: 'get' })
  assert.equal(off.settings.editorial.runtime.fallbackEnabled, false, 'explicit off persists cold')
  assert.deepEqual(off.settings.editorial.runtime.fallbackModels, [])

  // Poll concurrency argument validation still works; dry-run performs no writes.
  const pollDef = state.tools.definitions.find((row) => row.name === 'bili_notes.poll')
  assert.equal((await pollDef.execute({ concurrency: 0 })).ok, false)
  assert.equal((await pollDef.execute({ forceRetry: 'yes' })).ok, false)
  const dryOk = await pollDef.execute({ dryRun: true, concurrency: 3, forceRetry: true })
  assert.equal(dryOk.ok, true, JSON.stringify(dryOk).slice(0, 300))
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

