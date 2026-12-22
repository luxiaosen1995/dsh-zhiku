import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSpeechHub } from '../src/speech-hub.js'
import { LOCAL_SPEECH_PRESETS } from '../src/speech-catalog.js'

const GROQ_KEY_REF = 'ZHIKU_ASR_GROQ_API_KEY'
const QWEN_KEY_REF = 'ZHIKU_ASR_DASHSCOPE_API_KEY'

function makeHost() {
  const calls = []
  const service = {
    snapshot() {
      return {
        available: true,
        selection: { local: 'sensevoice-local' },
        providers: [
          { info: { id: 'sensevoice-local', name: 'SenseVoiceSmall (INT8)', location: 'host-local', languages: ['auto', 'zh', 'en'] }, preparation: { phase: 'standby' } },
          { info: { id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', languages: ['auto'] }, preparation: { phase: 'unavailable', reason: 'sign-in-required' } },
        ],
      }
    },
    prepare(id, options) { calls.push(['prepare', id, options]) },
    cancelPreparation(id) { calls.push(['cancel', id]); return Promise.resolve(true) },
    resolve(request) { calls.push(['resolve', request]); return { ...request, hostResolved: true } },
    async transcribe(spec, signal) { calls.push(['transcribe', spec, Boolean(signal)]); return { text: '宿主:' + spec.providerId } },
  }
  return { service, calls }
}

function makeLocalEngine() {
  const calls = []
  const engine = {
    listProviders() {
      return LOCAL_SPEECH_PRESETS.map((preset) => ({
        id: preset.id, name: preset.name, location: 'host-local', languages: [...preset.languages],
        chunkSeconds: preset.chunkSeconds, sizeBytes: preset.sizeBytes, displaySize: preset.displaySize,
        family: preset.family, protocol: preset.protocol, requiresApiKey: false, note: preset.note,
        preparation: { phase: 'standby' },
      }))
    },
    prepare(id, options) {
      calls.push(['prepare', id, options])
      if (id === 'zhiku-whisper-base') {
        throw Object.assign(new Error('另一个本地模型正在下载'), { code: 'SPEECH_PREPARE_BUSY', activeProviderId: 'zhiku-whisper-tiny' })
      }
    },
    cancel(id) { calls.push(['cancel', id]); return Promise.resolve(true) },
    async transcribe({ providerId, audio, language, signal }) {
      calls.push(['transcribe', providerId, language, audio?.length, Boolean(signal)])
      return { text: '本地:' + language, inferenceSeconds: 0.2 }
    },
    async removeModel(id) { calls.push(['remove', id]) },
    async dispose() { calls.push(['dispose']) },
  }
  return { engine, calls }
}

function makeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    describe: async (ref) => ({ configured: store.has(ref), source: store.has(ref) ? 'credentials' : null, writable: true }),
    resolve: async (ref) => (store.has(ref) ? { value: store.get(ref) } : null),
    set: async (ref, value) => { store.set(ref, value) },
    unset: async (ref) => { store.delete(ref) },
  }
}

test('hub merges host, local, and cloud providers and refreshes cloud key state from credentials', async () => {
  const host = makeHost()
  const local = makeLocalEngine()
  const creds = makeCredentials({ [QWEN_KEY_REF]: 'sk-hub-secret-key-999' })
  const hub = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: creds, fetchImpl: async () => { throw new Error('not used') } })
  let snap = hub.snapshot()
  assert.equal(snap.available, true)
  assert.deepEqual(snap.providers.slice(0, 2).map((row) => row.id), ['sensevoice-local', 'deepseek-asr'])
  assert.equal(snap.providers[0].source, 'host')
  assert.equal(snap.providers[0].requiresApiKey, false)
  assert.equal(snap.providers[0].chunkSeconds, 60)
  assert.equal(snap.providers[0].preparation.phase, 'standby')
  assert.deepEqual(snap.providers[1].preparation, { phase: 'unavailable', reason: 'sign-in-required' })
  assert.equal(snap.providers.length, 11)
  assert.deepEqual(snap.providers.slice(2, 7).map((row) => row.id), LOCAL_SPEECH_PRESETS.map((preset) => preset.id))
  for (const row of snap.providers.slice(2, 7)) {
    assert.equal(row.source, 'zhiku')
    assert.equal(row.requiresApiKey, false)
    assert.equal(row.chunkSeconds, 30)
    assert.ok(row.sizeBytes > 0 && row.displaySize)
    assert.equal(row.preparation.phase, 'standby')
  }
  const clouds = snap.providers.slice(7)
  assert.equal(clouds.length, 4)
  for (const row of clouds) {
    assert.equal(row.location, 'cloud')
    assert.equal(row.source, 'zhiku')
    assert.equal(row.requiresApiKey, true)
    assert.equal(row.credential.writable, true)
    assert.equal(row.credential.configured, false)
    assert.deepEqual(row.preparation, { phase: 'unavailable', reason: 'api-key-required' })
    assert.equal(JSON.stringify(row).includes('sk-hub'), false)
  }
  await hub.refreshCredentials()
  snap = hub.snapshot()
  const qwen = snap.providers.find((row) => row.id === 'zhiku-qwen3-asr-flash')
  assert.equal(qwen.preparation.phase, 'ready')
  assert.equal(qwen.credential.configured, true)
  assert.equal(qwen.credential.source, 'credentials')
  assert.equal(snap.providers.find((row) => row.id === 'zhiku-groq-whisper-turbo').preparation.phase, 'unavailable')
  assert.equal(JSON.stringify(snap).includes('sk-hub-secret-key-999'), false)

  // Host service availability is read dynamically on every snapshot.
  const saved = host.service
  let current = saved
  const dynamic = createSpeechHub({ hostService: () => current, localEngine: local.engine, credentials: creds })
  assert.equal(dynamic.snapshot().providers.filter((row) => row.source === 'host').length, 2)
  current = undefined
  assert.equal(dynamic.snapshot().providers.filter((row) => row.source === 'host').length, 0)
  assert.equal(dynamic.snapshot().providers.length, 9)
})

test('hub routes resolve and transcribe by provider origin, clamps languages, and reads cloud keys per request', async () => {
  const host = makeHost()
  const local = makeLocalEngine()
  const creds = makeCredentials({ [GROQ_KEY_REF]: 'sk-groq-secret-123456' })
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, init })
    return new Response(JSON.stringify({ text: '云端:ok' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const hub = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: creds, fetchImpl })
  await hub.refreshCredentials()

  const audio = new Uint8Array([1, 2, 3, 4])
  const hostSpec = hub.resolve({ providerId: 'sensevoice-local', audio, language: 'zh' })
  assert.equal(hostSpec.hostResolved, true)
  assert.equal('__zhiku' in hostSpec, false)
  assert.deepEqual(host.calls.at(-1), ['resolve', { providerId: 'sensevoice-local', audio, language: 'zh' }])
  assert.equal((await hub.transcribe(hostSpec)).text, '宿主:sensevoice-local')

  const whisper = hub.resolve({ providerId: 'zhiku-whisper-tiny', audio, language: 'en' })
  assert.deepEqual(whisper.__zhiku, { kind: 'local' })
  assert.equal(whisper.language, 'en')
  assert.equal((await hub.transcribe(whisper)).text, '本地:en')
  assert.equal(local.calls.at(-1)[1], 'zhiku-whisper-tiny')
  const para = hub.resolve({ providerId: 'zhiku-paraformer-zh-small', audio, language: 'zh' })
  assert.equal(para.language, 'auto', 'unsupported language falls back to auto')
  assert.equal((await hub.transcribe(para)).text, '本地:auto')

  const qwen = hub.resolve({ providerId: 'zhiku-qwen3-asr-flash', audio, language: 'en' })
  assert.equal(qwen.language, 'auto')
  await assert.rejects(hub.transcribe(qwen), (cause) => cause.code === 'ASR_API_KEY_REQUIRED')
  assert.equal(requests.length, 0, 'unconfigured cloud provider must not be called')

  const groq = hub.resolve({ providerId: 'zhiku-groq-whisper-turbo', audio, language: 'zh' })
  assert.equal(groq.language, 'zh')
  const answer = await hub.transcribe(groq)
  assert.equal(answer.text, '云端:ok')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://api.groq.com/openai/v1/audio/transcriptions')
  assert.equal(requests[0].init.headers.authorization, 'Bearer sk-groq-secret-123456')
  assert.equal(requests[0].init.body.get('language'), 'zh')
  assert.equal(requests[0].init.body.get('model'), 'whisper-large-v3-turbo')

  // Rotating the stored key is picked up on the next transcribe call.
  creds.store.set(GROQ_KEY_REF, 'sk-groq-rotated-999')
  await hub.transcribe(groq)
  assert.equal(requests.at(-1).init.headers.authorization, 'Bearer sk-groq-rotated-999')
})

test('hub validates and never echoes API keys; clearing hides the key from snapshots', async () => {
  const host = makeHost()
  const local = makeLocalEngine()
  const creds = makeCredentials()
  const hub = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: creds })
  await hub.refreshCredentials()
  const secret = 'sk-brand-new-secret-789'
  await hub.setApiKey('zhiku-groq-whisper-turbo', '  ' + secret + '  ')
  assert.equal(creds.store.get(GROQ_KEY_REF), secret)
  let snap = hub.snapshot()
  assert.equal(JSON.stringify(snap).includes(secret), false)
  assert.equal(snap.providers.find((row) => row.id === 'zhiku-groq-whisper-turbo').credential.configured, true)
  assert.equal(snap.providers.find((row) => row.id === 'zhiku-groq-whisper-turbo').preparation.phase, 'ready')

  for (const bad of ['', '   ', 'abc', 'sk-bad\nkey', 'sk-bad\u0000key', 'x'.repeat(8193), null, 42, ['sk']]) {
    await assert.rejects(hub.setApiKey('zhiku-groq-whisper-turbo', bad), (cause) => cause.code === 'INVALID_API_KEY')
  }
  assert.equal(creds.store.get(GROQ_KEY_REF), secret, 'invalid input must not overwrite the saved key')
  await assert.rejects(hub.setApiKey('sensevoice-local', 'sk-valid-123'), (cause) => cause.code === 'ASR_KEY_NOT_SUPPORTED')
  await assert.rejects(hub.setApiKey('zhiku-no-such', 'sk-valid-123'), (cause) => cause.code === 'ASR_PROVIDER_UNKNOWN')
  await assert.rejects(hub.clearApiKey('deepseek-asr'), (cause) => cause.code === 'ASR_KEY_NOT_SUPPORTED')
  await assert.rejects(hub.clearApiKey('zhiku-no-such'), (cause) => cause.code === 'ASR_PROVIDER_UNKNOWN')

  await hub.clearApiKey('zhiku-groq-whisper-turbo')
  assert.equal(creds.store.has(GROQ_KEY_REF), false)
  snap = hub.snapshot()
  const row = snap.providers.find((item) => item.id === 'zhiku-groq-whisper-turbo')
  assert.equal(row.credential.configured, false)
  assert.deepEqual(row.preparation, { phase: 'unavailable', reason: 'api-key-required' })
  assert.equal(JSON.stringify(snap).includes(secret), false)

  // Credentials that only expose resolve (no describe) still report configured state.
  const resolveOnly = {
    resolve: async (ref) => (ref === GROQ_KEY_REF ? secret : ''),
    set: async () => {},
    unset: async () => { throw new Error('cannot clear') },
  }
  const hub2 = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: resolveOnly })
  await hub2.refreshCredentials()
  const row2 = hub2.snapshot().providers.find((item) => item.id === 'zhiku-groq-whisper-turbo')
  assert.equal(row2.credential.configured, true)
  assert.equal(row2.preparation.phase, 'ready')
  await assert.rejects(hub2.clearApiKey('zhiku-groq-whisper-turbo'), (cause) => cause.code === 'CREDENTIALS_UNAVAILABLE')
})

test('hub routes prepare/cancel/remove; rejects busy local engine, unconfigured cloud, and host removal', async () => {
  const host = makeHost()
  const local = makeLocalEngine()
  const creds = makeCredentials()
  const hub = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: creds })
  await hub.refreshCredentials()

  hub.prepare('sensevoice-local', { downloadSource: 'host' })
  assert.deepEqual(host.calls.at(-1), ['prepare', 'sensevoice-local', { downloadSource: 'host' }])
  hub.prepare('zhiku-whisper-tiny', { downloadSource: undefined })
  assert.equal(local.calls.at(-1)[1], 'zhiku-whisper-tiny')
  assert.throws(() => hub.prepare('zhiku-whisper-base'), (cause) => cause.code === 'SPEECH_PREPARE_BUSY' && cause.activeProviderId === 'zhiku-whisper-tiny')
  assert.throws(() => hub.prepare('zhiku-groq-whisper-turbo'), (cause) => cause.code === 'ASR_API_KEY_REQUIRED')
  assert.throws(() => hub.prepare('no-such-provider'), (cause) => cause.code === 'ASR_PROVIDER_NOT_FOUND')
  await hub.setApiKey('zhiku-groq-whisper-turbo', 'sk-groq-valid-123')
  assert.equal(hub.prepare('zhiku-groq-whisper-turbo'), undefined)

  await hub.cancelPreparation('sensevoice-local')
  assert.deepEqual(host.calls.at(-1), ['cancel', 'sensevoice-local'])
  await hub.cancelPreparation('zhiku-whisper-tiny')
  assert.deepEqual(local.calls.at(-1), ['cancel', 'zhiku-whisper-tiny'])
  assert.equal(await hub.cancelPreparation('zhiku-groq-whisper-turbo'), false)
  assert.throws(() => hub.cancelPreparation('no-such-provider'), (cause) => cause.code === 'ASR_PROVIDER_NOT_FOUND')

  await assert.rejects(hub.removeModel('sensevoice-local'), (cause) => cause.code === 'ASR_PROVIDER_NOT_REMOVABLE')
  await assert.rejects(hub.removeModel('deepseek-asr'), (cause) => cause.code === 'ASR_PROVIDER_NOT_REMOVABLE')
  await assert.rejects(hub.removeModel('zhiku-groq-whisper-turbo'), (cause) => cause.code === 'ASR_PROVIDER_NOT_REMOVABLE')
  await assert.rejects(hub.removeModel('no-such-provider'), (cause) => cause.code === 'ASR_PROVIDER_UNKNOWN')
  await hub.removeModel('zhiku-paraformer-zh-small')
  assert.deepEqual(local.calls.at(-1), ['remove', 'zhiku-paraformer-zh-small'])
  await hub.dispose()
  assert.deepEqual(local.calls.at(-1), ['dispose'])
})

test('hub works without a host service or without credentials, and reports credential read failures', async () => {
  const creds = makeCredentials({ [GROQ_KEY_REF]: 'sk-groq-secret-123456' })
  const host = makeHost()
  const noHost = createSpeechHub({ hostService: () => undefined, localEngine: null, credentials: creds, fetchImpl: async () => new Response(JSON.stringify({ text: 'ok' }), { status: 200 }) })
  await noHost.refreshCredentials()
  const snap = noHost.snapshot()
  assert.equal(snap.available, true)
  assert.equal(snap.providers.length, 4)
  assert.ok(snap.providers.every((row) => row.location === 'cloud'))
  assert.throws(() => noHost.resolve({ providerId: 'sensevoice-local', audio: new Uint8Array(1), language: 'auto' }), (cause) => cause.code === 'ASR_PROVIDER_NOT_FOUND')
  assert.throws(() => noHost.prepare('sensevoice-local'), (cause) => cause.code === 'ASR_PROVIDER_NOT_FOUND')

  const local = makeLocalEngine()
  const noCreds = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: null })
  await noCreds.refreshCredentials()
  const row = noCreds.snapshot().providers.find((item) => item.id === 'zhiku-qwen3-asr-flash')
  assert.deepEqual(row.preparation, { phase: 'unavailable', reason: 'credentials-unavailable' })
  assert.equal(row.credential.writable, false)
  await assert.rejects(noCreds.setApiKey('zhiku-groq-whisper-turbo', 'sk-valid-123'), (cause) => cause.code === 'CREDENTIALS_UNAVAILABLE')
  assert.throws(() => noCreds.prepare('zhiku-groq-whisper-turbo'), (cause) => cause.code === 'ASR_API_KEY_REQUIRED')
  await assert.rejects(noCreds.transcribe(noCreds.resolve({ providerId: 'zhiku-groq-whisper-turbo', audio: new Uint8Array(1), language: 'auto' })), (cause) => cause.code === 'ASR_API_KEY_REQUIRED')

  const failing = {
    describe: async () => { throw new Error('credential backend offline') },
    resolve: async () => { throw new Error('credential backend offline') },
    set: async () => { throw new Error('credential backend offline') },
    unset: async () => {},
  }
  const broken = createSpeechHub({ hostService: () => host.service, localEngine: local.engine, credentials: failing })
  await broken.refreshCredentials()
  const failedRow = broken.snapshot().providers.find((item) => item.id === 'zhiku-qwen3-asr-flash')
  assert.equal(failedRow.preparation.phase, 'failed')
  assert.equal(failedRow.preparation.message, '无法读取 API Key 状态')
  assert.equal(failedRow.credential.configured, false)
  await assert.rejects(broken.setApiKey('zhiku-qwen3-asr-flash', 'sk-valid-123'), (cause) => cause.code === 'CREDENTIALS_UNAVAILABLE')
})
