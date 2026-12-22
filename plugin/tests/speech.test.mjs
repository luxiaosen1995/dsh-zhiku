import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  asrTextToRows,
  cancelSpeechProvider,
  isProviderReady,
  prepareSpeechProvider,
  readSpeechSnapshot,
  selectSpeechProvider,
  speechStatus,
  splitPcmToWavChunks,
  transcribeViaHostSpeech,
  transcriptSettingsOf,
  validateTranscriptPatch,
} from '../src/speech.js'

function provider(id, location, phase = 'standby', extra = {}) {
  return {
    id, name: id === 'sensevoice-local' ? 'SenseVoice Small' : id,
    location, languages: ['auto', 'zh'], preparation: phase ? { phase } : undefined,
    ...extra,
  }
}

function fakeService(providers, overrides = {}) {
  const calls = { prepare: [], cancel: [], resolve: [], transcribe: [] }
  const service = {
    calls,
    snapshot: () => ({ providers: providers.map((row) => ({ ...row, preparation: row.preparation ? { ...row.preparation } : undefined })), selection: { mode: 'auto', providerId: 'auto', language: 'auto' } }),
    prepare: (id, options) => { calls.prepare.push([id, options]) },
    cancelPreparation: async (id) => { calls.cancel.push(id) },
    resolve: (request) => { calls.resolve.push(request); return { ...request, provider: providers.find((row) => row.id === request.providerId) } },
    transcribe: async (spec, signal) => {
      calls.transcribe.push({ spec, signal })
      return overrides.transcribe ? overrides.transcribe(spec, signal, calls.transcribe.length) : { text: '第一句。第二句！', audioSeconds: 60, inferenceSeconds: 1 }
    },
    ...overrides.service,
  }
  return service
}

test('transcriptSettingsOf defaults, tolerates invalid settings and never throws', () => {
  assert.deepEqual(transcriptSettingsOf(), {
    order: ['bilibili', 'local', 'cloud'], localProviderId: '', cloudProviderId: '', language: 'auto',
  })
  const invalid = transcriptSettingsOf({ transcript: { order: ['local', 'local'], localProviderId: 42, language: 'xx' } })
  assert.deepEqual(invalid.order, ['bilibili', 'local', 'cloud'])
  assert.equal(invalid.localProviderId, '')
  assert.equal(invalid.language, 'auto')
  const custom = transcriptSettingsOf({ transcript: { order: ['local', 'bilibili'], localProviderId: ' sensevoice-local ', language: 'zh' } })
  assert.deepEqual(custom.order, ['local', 'bilibili'])
  assert.equal(custom.localProviderId, 'sensevoice-local')
  assert.equal(custom.language, 'zh')
})

test('validateTranscriptPatch accepts valid order/provider/language and rejects bad shapes', () => {
  assert.equal(validateTranscriptPatch({ order: ['local', 'bilibili', 'cloud'] }).ok, true)
  assert.equal(validateTranscriptPatch({ order: [] }).code, 'INVALID_TRANSCRIPT_ORDER')
  assert.equal(validateTranscriptPatch({ order: ['bilibili', 'youtube'] }).code, 'INVALID_TRANSCRIPT_ORDER')
  assert.equal(validateTranscriptPatch({ order: ['bilibili', 'bilibili'] }).code, 'INVALID_TRANSCRIPT_ORDER')
  assert.equal(validateTranscriptPatch({ localProviderId: 5 }).code, 'INVALID_ASR_PROVIDER')
  assert.equal(validateTranscriptPatch({ localProviderId: null }).ok, true)
  assert.equal(validateTranscriptPatch({ language: 'fr' }).code, 'INVALID_ASR_LANGUAGE')
  assert.equal(validateTranscriptPatch({ unknown: true }).code, 'INVALID_TRANSCRIPT_SETTINGS')
})

test('snapshot normalizes providers and selection picks by location with fallback', () => {
  const local = provider('sensevoice-local', 'host-local', 'unprepared', { downloadSources: ['https://huggingface.co', 'https://hf-mirror.com'] })
  const cloud = provider('deepseek-asr', 'cloud', 'unavailable')
  const service = fakeService([local, cloud])
  const snapshot = readSpeechSnapshot(service)
  assert.equal(snapshot.available, true)
  assert.equal(snapshot.providers.length, 2)
  assert.equal(snapshot.providers[0].preparation.phase, 'unprepared')
  assert.equal(isProviderReady(snapshot.providers[0]), false)
  assert.equal(selectSpeechProvider(snapshot.providers, 'local', 'missing-id').id, 'sensevoice-local')
  assert.equal(selectSpeechProvider(snapshot.providers, 'cloud', 'deepseek-asr').id, 'deepseek-asr')
  assert.equal(selectSpeechProvider(snapshot.providers, 'cloud', 'missing-id').id, 'deepseek-asr')
  assert.equal(selectSpeechProvider([], 'local', ''), null)
  assert.equal(readSpeechSnapshot(null).available, false)
})

test('speechStatus reports settings and effective providers without exposing secrets', () => {
  const service = fakeService([provider('sensevoice-local', 'host-local', 'ready'), provider('deepseek-asr', 'cloud', 'unavailable')])
  const status = speechStatus(service, { transcript: { order: ['bilibili', 'local'], localProviderId: 'sensevoice-local' } })
  assert.equal(status.ok, true)
  assert.equal(status.available, true)
  assert.equal(status.transcript.order.join(','), 'bilibili,local')
  assert.equal(status.effective.localProviderId, 'sensevoice-local')
  assert.equal(status.effective.cloudProviderId, 'deepseek-asr')
})

test('prepareSpeechProvider forwards allowed source and cancel; rejects bad input', () => {
  const service = fakeService([provider('sensevoice-local', 'host-local', 'unprepared', { downloadSources: ['https://huggingface.co'] })])
  assert.equal(prepareSpeechProvider(service, 'sensevoice-local').ok, true)
  assert.deepEqual(service.calls.prepare[0], ['sensevoice-local', undefined])
  assert.equal(prepareSpeechProvider(service, 'sensevoice-local', { downloadSource: 'https://huggingface.co' }).ok, true)
  assert.deepEqual(service.calls.prepare[1], ['sensevoice-local', { downloadSource: 'https://huggingface.co' }])
  assert.equal(prepareSpeechProvider(service, 'sensevoice-local', { downloadSource: 'https://evil.example' }).code, 'INVALID_DOWNLOAD_SOURCE')
  assert.equal(prepareSpeechProvider(service, 'unknown').code, 'ASR_PROVIDER_NOT_FOUND')
  assert.equal(prepareSpeechProvider(null, 'x').code, 'SPEECH_UNAVAILABLE')
  assert.equal(cancelSpeechProvider(service, 'sensevoice-local').ok, true)
  assert.deepEqual(service.calls.cancel, ['sensevoice-local'])
  assert.equal(cancelSpeechProvider({}, 'x').code, 'SPEECH_UNAVAILABLE')
})

test('splitPcmToWavChunks produces canonical 16k mono PCM16 WAV chunks with exact starts', () => {
  const pcm = Buffer.alloc(32000 * 125, 0x11)
  const split = splitPcmToWavChunks(pcm)
  assert.equal(split.ok, true)
  assert.equal(split.chunks.length, 3)
  assert.deepEqual(split.chunks.map((chunk) => chunk.startSec), [0, 60, 120])
  assert.deepEqual(split.chunks.map((chunk) => chunk.durationSec), [60, 60, 5])
  assert.equal(split.totalDuration, 125)
  for (const chunk of split.chunks) {
    const wav = chunk.wav
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
    assert.equal(wav.readUInt32LE(4), wav.length - 8)
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
    assert.equal(wav.readUInt32LE(16), 16)
    assert.equal(wav.readUInt16LE(20), 1)
    assert.equal(wav.readUInt16LE(22), 1)
    assert.equal(wav.readUInt32LE(24), 16000)
    assert.equal(wav.readUInt32LE(28), 32000)
    assert.equal(wav.readUInt16LE(32), 2)
    assert.equal(wav.readUInt16LE(34), 16)
    assert.equal(wav.toString('ascii', 36, 40), 'data')
    assert.equal(wav.readUInt32LE(40), wav.length - 44)
    assert.equal((wav.length - 44) % 2, 0)
  }
  assert.equal(splitPcmToWavChunks(Buffer.alloc(0)).code, 'ASR_AUDIO_EMPTY')
})

test('asrTextToRows splits sentences and allocates monotonic approximate timing', () => {
  const rows = asrTextToRows([
    { startSec: 0, durationSec: 10, text: '第一句。第二句！' },
    { startSec: 10, durationSec: 5, text: '第三句；第四句？' },
  ], 15)
  assert.deepEqual(rows.map((row) => row.text), ['第一句。', '第二句！', '第三句；', '第四句？'])
  assert.equal(rows[0].start, 0)
  assert.equal(rows[rows.length - 1].end, 15)
  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(rows[i].start >= rows[i - 1].start)
    assert.ok(rows[i].start <= rows[i].end)
  }
  const long = asrTextToRows([{ startSec: 0, durationSec: 3, text: '字'.repeat(150) }], 3)
  assert.ok(long.length >= 3)
  assert.equal(long.map((row) => row.text).join('').length, 150)
})

test('transcribeViaHostSpeech uses explicit provider, 60 s chunks, and returns ai provenance', async () => {
  const service = fakeService([provider('sensevoice-local', 'host-local', 'standby')])
  const calls = []
  const result = await transcribeViaHostSpeech({
    service, providerKind: 'local', providerId: 'sensevoice-local', language: 'zh', url: 'https://www.bilibili.com/video/BV1cZWu6ZENJ',
    deps: {
      downloadAudio: async (input) => { calls.push(['download', input]); return { ok: true, path: 'audio.m4a' } },
      decodePcm: async () => ({ ok: true, pcm: Buffer.alloc(32000 * 65, 0x22) }),
      chunkTimeoutMs: 5000,
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.provenance, 'ai')
  assert.equal(result.transcriptSource, 'local_asr')
  assert.equal(result.providerId, 'sensevoice-local')
  assert.equal(result.providerName, 'SenseVoice Small')
  assert.equal(result.chunks, 2)
  assert.equal(service.calls.transcribe.length, 2)
  assert.equal(service.calls.resolve.length, 2)
  assert.equal(service.calls.resolve[0].providerId, 'sensevoice-local')
  assert.equal(service.calls.resolve[0].language, 'zh')
  assert.equal(service.calls.resolve[0].audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(service.calls.resolve[0].audio.length, 44 + 32000 * 60)
  assert.equal(service.calls.resolve[1].audio.length, 44 + 32000 * 5)
  assert.equal(result.subtitles.length, 4)
  assert.equal(result.timing, 'estimated-by-chunk')
  assert.equal(calls[0][1].url, 'https://www.bilibili.com/video/BV1cZWu6ZENJ')
})

test('transcribeViaHostSpeech refuses an unprepared provider and never downloads', async () => {
  const service = fakeService([provider('sensevoice-local', 'host-local', 'unprepared')])
  let downloaded = false
  const result = await transcribeViaHostSpeech({
    service, providerKind: 'local', providerId: 'sensevoice-local', url: 'https://example.test/v',
    deps: { downloadAudio: async () => { downloaded = true; return { ok: true, path: 'x' } } },
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ASR_PROVIDER_NOT_READY')
  assert.equal(downloaded, false)
  assert.equal(service.calls.transcribe.length, 0)
  assert.equal((await transcribeViaHostSpeech({ service: null })).code, 'SPEECH_UNAVAILABLE')
  const noProvider = await transcribeViaHostSpeech({ service: fakeService([provider('deepseek-asr', 'cloud', 'unavailable')]), providerKind: 'local', url: 'https://example.test/v' })
  assert.equal(noProvider.ok, false)
  assert.equal(noProvider.code, 'ASR_LOCAL_UNAVAILABLE')
})

test('transcribeViaHostSpeech surfaces download/decode/transcribe errors honestly', async () => {
  const service = fakeService([provider('sensevoice-local', 'host-local', 'ready')])
  const downloadFail = await transcribeViaHostSpeech({ service, providerKind: 'local', url: 'https://example.test/v', deps: { downloadAudio: async () => ({ ok: false, code: 'RATE_LIMITED', message: '限流' }) } })
  assert.equal(downloadFail.code, 'RATE_LIMITED')
  const decodeFail = await transcribeViaHostSpeech({ service, providerKind: 'local', url: 'https://example.test/v', deps: { downloadAudio: async () => ({ ok: true, path: 'a' }), decodePcm: async () => ({ ok: false, code: 'ASR_AUDIO_DECODE_FAILED' }) } })
  assert.equal(decodeFail.code, 'ASR_AUDIO_DECODE_FAILED')
  const bad = fakeService([provider('sensevoice-local', 'host-local', 'ready')], { transcribe: async () => { throw new Error('boom') } })
  const fail = await transcribeViaHostSpeech({ service: bad, providerKind: 'local', url: 'https://example.test/v', deps: { downloadAudio: async () => ({ ok: true, path: 'a' }), decodePcm: async () => ({ ok: true, pcm: Buffer.alloc(32000 * 2) }) } })
  assert.equal(fail.ok, false)
  assert.equal(fail.code, 'ASR_TRANSCRIBE_FAILED')
  assert.equal(fail.message.includes('boom'), true)
})
