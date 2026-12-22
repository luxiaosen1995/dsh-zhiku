import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  CLOUD_SPEECH_PRESETS,
  LOCAL_SPEECH_PRESETS,
  SPEECH_MODEL_ORIGINS,
  SPEECH_PRESETS,
  SPEECH_PRESET_BY_ID,
  getSpeechPreset,
  speechModelFileUrl,
  speechPresetIds,
} from '../src/speech-catalog.js'

const SHA = /^[0-9a-f]{64}$/

test('speech catalog: preset ids are unique, frozen, and fully described', () => {
  const ids = SPEECH_PRESETS.map((preset) => preset.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(speechPresetIds().sort(), [...ids].sort())
  assert.equal(SPEECH_PRESET_BY_ID.size, ids.length)
  assert.equal(LOCAL_SPEECH_PRESETS.length, 5)
  assert.equal(CLOUD_SPEECH_PRESETS.length, 4)
  for (const preset of SPEECH_PRESETS) {
    assert.equal(getSpeechPreset(preset.id), preset)
    assert.equal(Object.isFrozen(preset), true)
    assert.ok(typeof preset.name === 'string' && preset.name.length > 0)
    assert.ok(Array.isArray(preset.languages) && preset.languages.includes('auto'))
    assert.ok(Number.isInteger(preset.chunkSeconds) && preset.chunkSeconds >= 1 && preset.chunkSeconds <= 120)
    assert.ok(typeof preset.note === 'string' && preset.note.length > 0)
    assert.equal(typeof preset.requiresApiKey, 'boolean')
  }
  assert.equal(getSpeechPreset('no-such-model'), null)
})

test('local presets pin immutable revisions, exact sizes, and sha256 for every file', () => {
  for (const preset of LOCAL_SPEECH_PRESETS) {
    assert.equal(preset.location, 'host-local')
    assert.equal(preset.source, 'zhiku')
    assert.equal(preset.requiresApiKey, false)
    assert.equal(preset.protocol, 'sherpa-onnx')
    assert.ok(['whisper', 'paraformer'].includes(preset.family))
    assert.match(preset.repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    assert.match(preset.revision, /^[0-9a-f]{40}$/)
    assert.ok(Array.isArray(preset.files) && preset.files.length >= 2)
    or: for (const file of preset.files) {
      assert.ok(file.name && file.role && Number.isInteger(file.bytes) && file.bytes > 0)
      assert.match(file.sha256, SHA)
      for (const origin of SPEECH_MODEL_ORIGINS) {
        const url = new URL(speechModelFileUrl(preset, file, origin))
        assert.equal(url.origin, new URL(origin).origin)
        assert.ok(url.pathname.includes('/resolve/' + preset.revision + '/'))
        assert.ok(url.pathname.endsWith('/' + file.name))
        assert.equal(url.search, '')
      }
    }
    assert.equal(preset.files.reduce((sum, file) => sum + file.bytes, 0), preset.sizeBytes)
    assert.match(preset.displaySize, /MB/)
  }
  assert.ok(SPEECH_MODEL_ORIGINS.includes('https://huggingface.co'))
  assert.ok(SPEECH_MODEL_ORIGINS.includes('https://hf-mirror.com'))
  const preset = LOCAL_SPEECH_PRESETS[0]
  assert.throws(() => speechModelFileUrl(preset, preset.files[0], 'https://evil.example'), /origin|来源|source|allowed/i)
  assert.throws(() => speechModelFileUrl(preset, { name: '../escape' }, SPEECH_MODEL_ORIGINS[0]))
})

test('cloud presets declare https endpoints, unique credential refs, and supported protocols', () => {
  const refs = new Set()
  for (const preset of CLOUD_SPEECH_PRESETS) {
    assert.equal(preset.location, 'cloud')
    assert.equal(preset.source, 'zhiku')
    assert.equal(preset.requiresApiKey, true)
    assert.ok(['openai-transcriptions', 'qwen-chat-audio'].includes(preset.protocol))
    assert.ok(preset.endpoint.startsWith('https://'))
    assert.equal(new URL(preset.endpoint).protocol, 'https:')
    assert.ok(preset.model)
    assert.ok(preset.vendor)
    assert.match(preset.credentialRef, /^[A-Z][A-Z0-9_]+$/)
    assert.equal(refs.has(preset.credentialRef), false)
    refs.add(preset.credentialRef)
    assert.equal(preset.credentialRef.includes('KEY'), true)
  }
})
