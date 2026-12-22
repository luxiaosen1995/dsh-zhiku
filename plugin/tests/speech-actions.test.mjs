import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { createApiHandler, API_PATH } from '../src/http.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createAccount } from '../src/account.js'
import { resolvePaths } from '../src/paths.js'
import { versionsSettingsOf } from '../src/versions.js'

const ORIGIN = 'http://127.0.0.1:17300'
const fixedNow = () => new Date('2026-12-19T04:00:00.000Z')

function createMockResponse() {
  const chunks = []
  return {
    statusCode: 200, headers: {}, writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    getHeader(name) { return this.headers[String(name).toLowerCase()] },
    end(value) {
      if (value !== undefined && value !== null) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)))
      this.bodyText = Buffer.concat(chunks).toString('utf8')
      this.writableEnded = true
    },
  }
}

async function invokeAction(host, action, payload = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'; request.url = API_PATH
  request.headers = { 'content-type': 'application/json', origin: ORIGIN }
  request.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8')); request.push(null)
  const response = createMockResponse()
  try { await host.handler(request, response) } finally { request.destroy() }
  let body = null
  try { body = response.bodyText ? JSON.parse(response.bodyText) : null } catch { body = null }
  return { status: response.statusCode, body }
}

function makeHost(t, speechService) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-speech-actions-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const config = { workspacePath: directory, demoFallback: true, mode: 'demo', accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath: directory, now: fixedNow, getVersionKeep: () => versionsSettingsOf(config).keep })
  store.ensure()
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const account = createAccount({ paths, config, now: fixedNow, sleep: async () => {}, random: () => 0 })
  const handler = createApiHandler({
    store, orchestrator, account, paths, config, state: { scopeUnverified: false, http: 'registered' },
    webServer: { getOrigin: () => ORIGIN }, now: fixedNow,
    ...(speechService ? { speechService } : {}),
  })
  return { handler }
}

function makeSpeechFake() {
  const calls = []
  const state = { groqConfigured: false, storedKey: '' }
  const cloud = (id, name, ready) => ({
    id, name, location: 'cloud', source: 'zhiku', languages: ['auto', 'zh'], requiresApiKey: true,
    chunkSeconds: 60, protocol: 'openai-transcriptions', vendor: '测试', note: '测试',
    credential: { configured: ready, source: ready ? 'credentials' : null, writable: true },
    preparation: ready ? { phase: 'ready' } : { phase: 'unavailable', reason: 'api-key-required' },
  })
  const service = {
    snapshot() {
      return {
        available: true,
        selection: {},
        providers: [
          { id: 'sensevoice-local', name: 'SenseVoiceSmall (INT8)', location: 'host-local', source: 'host', languages: ['auto'], chunkSeconds: 60, requiresApiKey: false, preparation: { phase: 'standby' } },
          { id: 'zhiku-whisper-base', name: 'Whisper Base（多语言，INT8）', location: 'host-local', source: 'zhiku', languages: ['auto', 'zh'], chunkSeconds: 30, sizeBytes: 160609290, displaySize: '约 161 MB', requiresApiKey: false, preparation: { phase: 'checking' } },
          cloud('zhiku-groq-whisper-turbo', 'Groq Whisper Large v3 Turbo', state.groqConfigured),
          cloud('zhiku-siliconflow-sensevoice', '硅基流动 SenseVoiceSmall', false),
        ],
      }
    },
    async refreshCredentials() { calls.push(['refresh']) },
    prepare(id, options) {
      calls.push(['prepare', id, options])
      if (id === 'zhiku-whisper-base') throw Object.assign(new Error('另一个本地模型正在下载，请先取消或等待完成'), { code: 'SPEECH_PREPARE_BUSY', activeProviderId: 'zhiku-whisper-tiny' })
      if (id === 'zhiku-siliconflow-sensevoice') throw Object.assign(new Error('「硅基流动 SenseVoiceSmall」尚未配置 API Key'), { code: 'ASR_API_KEY_REQUIRED' })
      if (id === 'zhiku-groq-whisper-turbo' && !state.groqConfigured) throw Object.assign(new Error('请先为该云端服务填写 API Key'), { code: 'ASR_API_KEY_REQUIRED' })
    },
    cancelPreparation(id) { calls.push(['cancel', id]); return true },
    async setApiKey(id, raw) {
      calls.push(['setApiKey', id])
      if (id !== 'zhiku-groq-whisper-turbo') throw Object.assign(new Error(id === 'sensevoice-local' ? '这个语音模型不使用插件管理的 API Key' : '没有这个云端语音服务'), { code: id === 'sensevoice-local' ? 'ASR_KEY_NOT_SUPPORTED' : 'ASR_PROVIDER_UNKNOWN' })
      const value = typeof raw === 'string' ? raw.trim() : ''
      if (value.length < 4 || /[\u0000-\u001f\u007f]/.test(value)) throw Object.assign(new Error('API Key 格式不正确'), { code: 'INVALID_API_KEY' })
      state.storedKey = value
      state.groqConfigured = true
    },
    async clearApiKey(id) {
      calls.push(['clearApiKey', id])
      if (id === 'sensevoice-local') throw Object.assign(new Error('这个语音模型不使用插件管理的 API Key'), { code: 'ASR_KEY_NOT_SUPPORTED' })
      state.storedKey = ''
      state.groqConfigured = false
    },
    async removeModel(id) {
      calls.push(['removeModel', id])
      if (id !== 'zhiku-whisper-base') throw Object.assign(new Error('只能移除插件下载的本地模型，宿主模型与云端服务不能在这里删除'), { code: 'ASR_PROVIDER_NOT_REMOVABLE' })
    },
  }
  return { service, calls, state }
}

test('speech status and prepare refresh credentials first; key actions return status without echoing the key', async (t) => {
  const fake = makeSpeechFake()
  const host = makeHost(t, fake.service)
  const status = await invokeAction(host, 'speech_status', {})
  assert.equal(status.body.ok, true)
  assert.deepEqual(fake.calls[0], ['refresh'])
  assert.equal(status.body.data.providers.length, 4)
  assert.equal(status.body.data.providers[2].preparation.reason, 'api-key-required')
  const before = await invokeAction(host, 'speech_prepare', { providerId: 'zhiku-groq-whisper-turbo' })
  assert.equal(before.body.ok, false)
  assert.equal(before.body.error.code, 'ASR_API_KEY_REQUIRED')
  assert.deepEqual(fake.calls.at(-2), ['refresh'])

  const missingId = await invokeAction(host, 'speech_set_api_key', { apiKey: 'sk-test-secret-123' })
  assert.equal(missingId.body.ok, false)
  assert.equal(missingId.body.error.code, 'ASR_PROVIDER_REQUIRED')
  const missingKey = await invokeAction(host, 'speech_set_api_key', { providerId: 'zhiku-groq-whisper-turbo' })
  assert.equal(missingKey.body.ok, false)
  assert.equal(missingKey.body.error.code, 'INVALID_API_KEY')
  const emptyKey = await invokeAction(host, 'speech_set_api_key', { providerId: 'zhiku-groq-whisper-turbo', apiKey: '  ' })
  assert.equal(emptyKey.body.ok, false)
  assert.equal(emptyKey.body.error.code, 'INVALID_API_KEY')
  const newlineKey = await invokeAction(host, 'speech_set_api_key', { providerId: 'zhiku-groq-whisper-turbo', apiKey: 'sk-valid\nforged' })
  assert.equal(newlineKey.body.ok, false)
  assert.equal(newlineKey.body.error.code, 'INVALID_API_KEY')

  const secret = 'sk-test-secret-123'
  const saved = await invokeAction(host, 'speech_set_api_key', { providerId: 'zhiku-groq-whisper-turbo', apiKey: secret })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  assert.equal(saved.body.data.updatedProviderId, 'zhiku-groq-whisper-turbo')
  const savedRow = saved.body.data.providers.find((row) => row.id === 'zhiku-groq-whisper-turbo')
  assert.equal(savedRow.preparation.phase, 'ready')
  assert.equal(savedRow.credential.configured, true)
  assert.equal(JSON.stringify(saved).includes(secret), false)
  assert.equal(fake.state.storedKey, secret)

  const afterStatus = await invokeAction(host, 'speech_status', {})
  assert.equal(JSON.stringify(afterStatus.body).includes(secret), false)
  const prepared = await invokeAction(host, 'speech_prepare', { providerId: 'zhiku-groq-whisper-turbo' })
  assert.equal(prepared.body.ok, true, JSON.stringify(prepared.body))
  assert.equal(prepared.body.data.preparedProviderId, 'zhiku-groq-whisper-turbo')
  assert.deepEqual(fake.calls.at(-1), ['prepare', 'zhiku-groq-whisper-turbo', undefined])

  const clearMissing = await invokeAction(host, 'speech_clear_api_key', {})
  assert.equal(clearMissing.body.ok, false)
  assert.equal(clearMissing.body.error.code, 'ASR_PROVIDER_REQUIRED')
  const cleared = await invokeAction(host, 'speech_clear_api_key', { providerId: 'zhiku-groq-whisper-turbo' })
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.data.clearedProviderId, 'zhiku-groq-whisper-turbo')
  const clearedRow = cleared.body.data.providers.find((row) => row.id === 'zhiku-groq-whisper-turbo')
  assert.equal(clearedRow.credential.configured, false)
  assert.equal(clearedRow.preparation.reason, 'api-key-required')
  assert.equal(JSON.stringify(cleared.body).includes(secret), false)
  assert.equal(fake.state.storedKey, '')
})

test('speech action errors preserve hub codes instead of turning into INTERNAL', async (t) => {
  const fake = makeSpeechFake()
  const host = makeHost(t, fake.service)
  const busy = await invokeAction(host, 'speech_prepare', { providerId: 'zhiku-whisper-base' })
  assert.equal(busy.body.ok, false)
  assert.equal(busy.body.error.code, 'SPEECH_PREPARE_BUSY')
  assert.match(busy.body.error.message, /另一个本地模型正在下载/)
  const cloud = await invokeAction(host, 'speech_prepare', { providerId: 'zhiku-siliconflow-sensevoice' })
  assert.equal(cloud.body.ok, false)
  assert.equal(cloud.body.error.code, 'ASR_API_KEY_REQUIRED')
  const wrongHost = await invokeAction(host, 'speech_set_api_key', { providerId: 'sensevoice-local', apiKey: 'sk-test-123' })
  assert.equal(wrongHost.body.ok, false)
  assert.equal(wrongHost.body.error.code, 'ASR_KEY_NOT_SUPPORTED')
  const wrongHostClear = await invokeAction(host, 'speech_clear_api_key', { providerId: 'sensevoice-local' })
  assert.equal(wrongHostClear.body.ok, false)
  assert.equal(wrongHostClear.body.error.code, 'ASR_KEY_NOT_SUPPORTED')
  const unknown = await invokeAction(host, 'speech_set_api_key', { providerId: 'nope', apiKey: 'sk-test-123' })
  assert.equal(unknown.body.ok, false)
  assert.equal(unknown.body.error.code, 'ASR_PROVIDER_UNKNOWN')

  const removeMissing = await invokeAction(host, 'speech_remove_model', {})
  assert.equal(removeMissing.body.ok, false)
  assert.equal(removeMissing.body.error.code, 'ASR_PROVIDER_REQUIRED')
  const notRemovable = await invokeAction(host, 'speech_remove_model', { providerId: 'sensevoice-local' })
  assert.equal(notRemovable.body.ok, false)
  assert.equal(notRemovable.body.error.code, 'ASR_PROVIDER_NOT_REMOVABLE')
  const removed = await invokeAction(host, 'speech_remove_model', { providerId: 'zhiku-whisper-base' })
  assert.equal(removed.body.ok, true, JSON.stringify(removed.body))
  assert.equal(removed.body.data.removedProviderId, 'zhiku-whisper-base')
  assert.deepEqual(fake.calls.at(-1), ['removeModel', 'zhiku-whisper-base'])
})

test('new speech actions fail with SPEECH_UNAVAILABLE when the service lacks them or is absent', async (t) => {
  const bare = makeHost(t)
  for (const [action, payload] of [
    ['speech_set_api_key', { providerId: 'zhiku-groq-whisper-turbo', apiKey: 'sk-valid-123' }],
    ['speech_clear_api_key', { providerId: 'zhiku-groq-whisper-turbo' }],
    ['speech_remove_model', { providerId: 'zhiku-whisper-base' }],
  ]) {
    const result = await invokeAction(bare, action, payload)
    assert.equal(result.body.ok, false, action)
    assert.equal(result.body.error.code, 'SPEECH_UNAVAILABLE', action)
  }
  // Host-only service: status still works, new capabilities report unavailable.
  const hostOnly = makeHost(t, { snapshot: () => ({ available: true, providers: [], selection: {} }) })
  const set = await invokeAction(hostOnly, 'speech_set_api_key', { providerId: 'zhiku-groq-whisper-turbo', apiKey: 'sk-valid-123' })
  assert.equal(set.body.ok, false)
  assert.equal(set.body.error.code, 'SPEECH_UNAVAILABLE')
  const remove = await invokeAction(hostOnly, 'speech_remove_model', { providerId: 'zhiku-whisper-base' })
  assert.equal(remove.body.ok, false)
  assert.equal(remove.body.error.code, 'SPEECH_UNAVAILABLE')
})
