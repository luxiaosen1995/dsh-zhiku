/**
 * Lead integration checks for per-function model settings and auto-sync wiring.
 * These call the real HTTP action handler with offline host stubs.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { createApiHandler, API_PATH } from '../src/http.js'
import { createStore } from '../src/store.js'
import { mergeEditorialConfig } from '../src/editorial.js'

const ORIGIN = 'http://127.0.0.1:17200'
const NOW = () => new Date('2026-12-20T04:00:00.000Z')

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-lead-wiring-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function createMockResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    getHeader(name) { return this.headers[String(name).toLowerCase()] },
    end(value) {
      if (value !== undefined && value !== null) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)))
      this.bodyText = Buffer.concat(chunks).toString('utf8')
      this.writableEnded = true
    },
  }
}

async function invokeAction(handler, action, payload = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'
  request.url = API_PATH
  request.headers = { 'content-type': 'application/json', origin: ORIGIN }
  request.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8'))
  request.push(null)
  const response = createMockResponse()
  try { await handler(request, response) } finally { request.destroy() }
  let body = null
  try { body = response.bodyText ? JSON.parse(response.bodyText) : null } catch { body = null }
  return { status: response.statusCode, body }
}

function fixture(t) {
  const directory = tempDir(t)
  const config = { mode: 'live', workspacePath: directory }
  const store = createStore({ workspacePath: directory, now: NOW })
  const selection = { provider: 'p1', model: 'm1', reasoningEffort: 'low' }
  const llm = {
    stream: async function* () {},
    listProviders: async () => [{ id: 'p1', name: '提供方一' }, { id: 'p2', name: '提供方二' }],
    listModels: async (provider) => provider === 'p1'
      ? [{ id: 'm1', name: '模型一' }, { id: 'm2', name: '模型二' }]
      : [{ id: 'x1', name: '模型 X' }],
    resolveModelInfo: async (provider, model) => {
      if (provider === 'p1' && model === 'm1') return { reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'medium', name: '中' }], defaultEffort: 'low' } }
      if (provider === 'p1' && model === 'm2') return { reasoning: { efforts: [{ id: 'high', name: '高' }], defaultEffort: 'high' } }
      return { reasoning: { efforts: [{ id: 'max', name: '最大' }], defaultEffort: 'max' } }
    },
  }
  const logs = []
  const ctx = { llm, agentDefaultModel: { currentSelection: () => selection }, web: {}, logger: { warn: (line) => logs.push(String(line)), error: (line) => logs.push(String(line)) } }
  const orchestrator = { status: () => ({ mode: 'live', lastTask: null, snapshots: null, templates: [], settings: null }) }
  let cookieString = ''
  let authResult = { ok: true, authenticated: false, mid: null }
  const account = {
    status: () => ({ authenticated: authResult.authenticated === true, session: { mid: authResult.mid, authenticated: authResult.authenticated === true }, gates: {}, actions: [], supportedActions: [] }),
    authStatus: async () => authResult,
    accountJournal: async () => ({ ok: true, total: 0, entries: [], batches: [], rollbackableBatches: [] }),
    getGates: () => ({ accountWrites: false }),
    getWriteGrantStatus: async () => ({ ok: true, active: false, authorization: { active: false, pending: null } }),
  }
  const credentials = {
    async setCookie(raw) { cookieString = raw; return { ok: true, stored: true } },
    async clearCookie() { cookieString = ''; return { ok: true, cleared: true } },
  }
  const saved = []
  const autoCalls = []
  const autoStatus = { ok: true, started: true, enabled: true, intervalMinutes: 30, mid: null, authenticated: false, nextDueAt: null, timerArmed: false, lastOutcome: null }
  const autoSync = {
    getStatus: () => ({ ...autoStatus }),
    reconfigure(patch) {
      autoCalls.push(patch)
      if (patch.collections) autoStatus.intervalMinutes = patch.collections.autoSyncMinutes
      if (patch.account) { autoStatus.mid = patch.account.mid; autoStatus.authenticated = patch.account.authenticated === true }
      return { ...autoStatus }
    },
  }
  const handler = createApiHandler({
    store, orchestrator, account, paths: store.paths, config, ctx, now: NOW, credentials, autoSync,
    webServer: { getOrigin: () => ORIGIN },
    depsProbe: async () => ({ ok: true, checkedAt: '2026-12-20T04:00:00.000Z', deps: { web: { available: false }, asr: { available: false } }, missing: [] }),
    state: { scopeUnverified: false, http: 'registered' },
    saveSettings: async (patch) => {
      saved.push(patch)
      if (patch.editorial) config.editorial = mergeEditorialConfig(config.editorial, patch.editorial)
      if (patch.collections) config.collections = { ...(config.collections || {}), ...patch.collections }
      return { ok: true, persisted: true, settings: config }
    },
  })
  return { handler, config, autoCalls, saved, logs, setAuth: (value) => { authResult = value }, getCookie: () => cookieString }
}

test('get_ai_settings exposes full read-only defaults, host catalog and per-stage effort capabilities', async (t) => {
  const { handler } = fixture(t)
  const response = await invokeAction(handler, 'get_ai_settings')
  assert.equal(response.status, 200, JSON.stringify(response.body))
  const data = response.body.data
  assert.equal(data.ok, true)
  assert.equal(data.hostDefault.provider, 'p1')
  assert.equal(data.hostDefault.model, 'm1')
  assert.equal(data.hostDefault.reasoningEffort, 'low')
  assert.equal(data.providers.length, 2)
  assert.deepEqual(data.providers[0].models[1].reasoning.efforts.map((row) => row.id), ['high'])
  for (const stage of ['assessment', 'synthesis']) {
    assert.equal(typeof data.defaults[stage].system, 'string')
    assert.equal(typeof data.defaults[stage].user, 'string')
    assert.ok(data.defaults[stage].system.length > 50)
    assert.ok(data.defaults[stage].user.includes('{{evidenceJson}}'))
    assert.equal(data.settings[stage].prompt.system, null, 'null means use the complete default template')
    assert.equal(data.settings[stage].prompt.user, null)
  }
  assert.equal(data.settings.synthesis.model.reasoningEffort, null, 'default synthesis effort is unspecified so host-follow inherits the host effort')
  assert.equal(data.stages.synthesis.reasoningEffort, 'low', 'the fixture host selection is low, inherited as effortSource host')
  assert.equal(data.stages.synthesis.effortSource, 'host')
  assert.equal(data.settings.assessment.model.reasoningEffort, null)
  assert.equal(data.capabilities.teamCollaboration.available, false)
  assert.equal(data.capabilities.teamCollaboration.permission, undefined)
  assert.equal(data.capabilities.workspaceWrite.permission, 'workspace-write')
  assert.match(data.capabilities.teamCollaboration.reason, /团队|Agent|宿主/)
})

test('set_settings validates each function model/effort/prompt and the next runtime read reflects it', async (t) => {
  const { handler, saved, config } = fixture(t)
  const baseline = (await invokeAction(handler, 'get_ai_settings')).body.data
  const defaults = baseline.defaults
  const custom = {
    assessment: { model: { provider: 'p1', model: 'm2', reasoningEffort: 'high' }, prompt: { system: '你是严格的收录判断助手。' } },
    synthesis: { model: { provider: 'p1', model: 'm1', reasoningEffort: 'low' }, prompt: { user: defaults.synthesis.user + '\n请保持简洁。' } },
  }
  const set = await invokeAction(handler, 'set_settings', { editorial: custom })
  assert.equal(set.status, 200, JSON.stringify(set.body))
  assert.equal(set.body.data.ok, true)
  assert.deepEqual(saved.at(-1).editorial, {
    assessment: { model: { provider: 'p1', model: 'm2', reasoningEffort: 'high' }, prompt: { system: '你是严格的收录判断助手。' } },
    synthesis: { model: { provider: 'p1', model: 'm1', reasoningEffort: 'low' }, prompt: { user: defaults.synthesis.user + '\n请保持简洁。' } },
  })
  assert.equal(config.editorial.assessment.prompt.user, undefined, 'partial prompt patch keeps the sibling default')
  const runtime = (await invokeAction(handler, 'get_ai_settings')).body.data
  assert.equal(runtime.settings.assessment.model.provider, 'p1')
  assert.equal(runtime.settings.assessment.model.model, 'm2')
  assert.equal(runtime.settings.assessment.model.reasoningEffort, 'high')
  assert.equal(runtime.settings.assessment.prompt.system, '你是严格的收录判断助手。')
  assert.equal(runtime.settings.assessment.prompt.user, null)
  assert.equal(runtime.settings.synthesis.model.model, 'm1')
  assert.equal(runtime.settings.synthesis.prompt.user, defaults.synthesis.user + '\n请保持简洁。')
  const stages = runtime.stages
  assert.equal(stages.assessment.model, 'm2')
  assert.equal(stages.assessment.reasoningEffort, 'high')
  assert.equal(stages.synthesis.model, 'm1')
  assert.equal(stages.synthesis.reasoningEffort, 'low')
  assert.notEqual(stages.assessment.templateHash, baseline.stages.assessment.templateHash)

  const before = saved.length
  const invalidEffort = await invokeAction(handler, 'set_settings', { editorial: { assessment: { model: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } } } })
  assert.equal(invalidEffort.status, 400, JSON.stringify(invalidEffort.body))
  assert.equal(invalidEffort.body.error.code, 'INVALID_EDITORIAL_MODEL_PROFILE')
  assert.match(invalidEffort.body.error.message, /不支持推理等级 high/)
  const invalidProvider = await invokeAction(handler, 'set_settings', { editorial: { synthesis: { model: { provider: 'missing', model: 'm1', reasoningEffort: 'low' } } } })
  assert.equal(invalidProvider.status, 400, JSON.stringify(invalidProvider.body))
  assert.equal(invalidProvider.body.error.code, 'INVALID_EDITORIAL_MODEL_PROFILE')
  const invalidPrompt = await invokeAction(handler, 'set_settings', { editorial: { synthesis: { prompt: { system: '   ' } } } })
  assert.equal(invalidPrompt.status, 400, JSON.stringify(invalidPrompt.body))
  assert.equal(saved.length, before, 'invalid settings never reach saveSettings')

  const restore = await invokeAction(handler, 'set_settings', { editorial: { assessment: { prompt: { system: null } } } })
  assert.equal(restore.status, 200, JSON.stringify(restore.body))
  assert.equal(restore.body.data.settings.editorial.assessment.prompt.system, null)
  assert.equal(restore.body.data.settings.editorial.assessment.prompt.user, null)
})

test('save_settings collections drives the canonical auto-sync interval and rejects invalid or mixed old fields', async (t) => {
  const { handler, autoCalls, saved, config } = fixture(t)
  const response = await invokeAction(handler, 'set_settings', { collections: { autoSyncMinutes: 15 } })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.data.settings.collections.autoSyncMinutes, 15)
  assert.equal(response.body.data.settings.collections.reconcileOnCycle, true)
  assert.deepEqual(autoCalls.at(-1), { collections: { autoSyncMinutes: 15 } })
  assert.equal(saved.at(-1).collections.autoSyncMinutes, 15)
  assert.equal(saved.at(-1).collections.reconcileOnCycle, undefined)
  const off = await invokeAction(handler, 'set_settings', { collections: { autoSyncMinutes: 0 } })
  assert.equal(off.status, 200, JSON.stringify(off.body))
  assert.equal(off.body.data.settings.collections.autoSyncMinutes, 0)
  assert.equal(off.body.data.settings.collections.reconcileOnCycle, false)
  assert.deepEqual(autoCalls.at(-1), { collections: { autoSyncMinutes: 0 } })
  const legacy = await invokeAction(handler, 'set_settings', { collections: { reconcileOnCycle: true, syncMaxAgeMinutes: 45 } })
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body))
  assert.equal(legacy.body.data.settings.collections.autoSyncMinutes, 45)
  assert.deepEqual(autoCalls.at(-1), { collections: { autoSyncMinutes: 45 } })
  const count = saved.length
  for (const bad of [
    { autoSyncMinutes: -1 }, { autoSyncMinutes: 4321 }, { autoSyncMinutes: 1.5 }, { autoSyncMinutes: '30' },
    { autoSyncMinutes: 15, reconcileOnCycle: true }, { autoSyncMinutes: 15, syncMaxAgeMinutes: 15 },
  ]) {
    const res = await invokeAction(handler, 'set_settings', { collections: bad })
    assert.equal(res.status, 400, JSON.stringify(bad) + ' ' + JSON.stringify(res.body))
    assert.equal(res.body.error.code, 'INVALID_COLLECTIONS_SETTINGS')
  }
  assert.equal(saved.length, count, 'invalid auto-sync intervals are never persisted')
  assert.equal(config.collections.autoSyncMinutes, 45)
})

test('bootstrap exposes scheduler status and login/logout notifications update its account state', async (t) => {
  const { handler, autoCalls, setAuth, logs } = fixture(t)
  const boot = await invokeAction(handler, 'bootstrap')
  assert.equal(boot.status, 200, JSON.stringify(boot.body).slice(0, 800) + ' :: ' + logs.join(' | '))
  assert.equal(boot.body.data.autoSync.started, true)
  assert.equal(boot.body.data.autoSync.intervalMinutes, 30)
  assert.equal(autoCalls.length, 0)
  setAuth({ ok: false, code: 'HTTP_412', message: 'temporary read limit', status: 412 })
  const transient = await invokeAction(handler, 'account_status')
  assert.equal(transient.status, 200, JSON.stringify(transient.body))
  assert.equal(autoCalls.length, 0, 'a transient account probe failure must not pause or reset auto-sync')
  setAuth({ ok: true, authenticated: true, mid: 424242 })
  const cookie = await invokeAction(handler, 'set_bili_cookie', { cookie: 'SESSDATA=offline-fixture' })
  assert.equal(cookie.status, 200, JSON.stringify(cookie.body))
  assert.deepEqual(autoCalls.at(-1), { account: { mid: 424242, authenticated: true } })
  const count = autoCalls.length
  const cleared = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.deepEqual(autoCalls.at(-1), { account: { mid: null, authenticated: false } })
  assert.equal(autoCalls.length, count + 1)
})
