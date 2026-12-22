import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { buildOfflineRecognizerConfig, readWavSamples } from '../src/asr-worker.js'

function wavWithSamples(int16Values, { format = 1, channels = 1, sampleRate = 16000, bits = 16 } = {}) {
  const data = Buffer.alloc(int16Values.length * 2)
  int16Values.forEach((value, index) => data.writeInt16LE(value, index * 2))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8)
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(format, 20)
  header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * (bits / 8), 28); header.writeUInt16LE(channels * (bits / 8), 32); header.writeUInt16LE(bits, 34)
  header.write('data', 36); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

test('worker recognizer configs use the pinned sherpa-onnx model families', () => {
  const whisperAuto = buildOfflineRecognizerConfig({
    family: 'whisper', threads: 4, language: 'auto',
    files: { encoder: 'E.onnx', decoder: 'D.onnx', tokens: 'tokens.txt' },
  })
  assert.deepEqual(whisperAuto, {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      whisper: { encoder: 'E.onnx', decoder: 'D.onnx', language: '', task: 'transcribe' },
      tokens: 'tokens.txt', numThreads: 4, provider: 'cpu', debug: 0,
    },
  })
  const whisperZh = buildOfflineRecognizerConfig({
    family: 'whisper', threads: 99, language: 'zh', files: { encoder: 'E', decoder: 'D', tokens: 'T' },
  })
  assert.equal(whisperZh.modelConfig.whisper.language, 'zh')
  assert.equal(whisperZh.modelConfig.numThreads, 8)
  const whisperBad = buildOfflineRecognizerConfig({ family: 'whisper', language: 'fr', files: { encoder: 'E', decoder: 'D', tokens: 'T' } })
  assert.equal(whisperBad.modelConfig.whisper.language, '')
  assert.equal(whisperBad.modelConfig.numThreads, 2)

  const paraformer = buildOfflineRecognizerConfig({
    family: 'paraformer', threads: 2, language: 'zh', files: { model: 'M.onnx', tokens: 'T.txt' },
  })
  assert.deepEqual(paraformer.modelConfig.paraformer, { model: 'M.onnx' })
  assert.equal(paraformer.modelConfig.tokens, 'T.txt')
  assert.equal('whisper' in paraformer.modelConfig, false)
  assert.equal('language' in paraformer.modelConfig.paraformer, false)
  assert.throws(() => buildOfflineRecognizerConfig({ family: 'unknown', files: {} }), /Unsupported/)
})

test('worker WAV reader accepts canonical 16 kHz mono PCM16 and rejects other formats', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-worker-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const wavPath = path.join(dir, 'ok.wav')
  fs.writeFileSync(wavPath, wavWithSamples([-32768, 0, 16384, 32767]))
  const samples = readWavSamples(wavPath)
  assert.ok(samples instanceof Float32Array)
  assert.equal(samples.length, 4)
  assert.equal(samples[0], -1)
  assert.equal(samples[1], 0)
  assert.equal(samples[2], 0.5)
  assert.ok(samples[3] > 0.999 && samples[3] <= 1)

  for (const [name, options] of [
    ['stereo.wav', { channels: 2 }],
    ['float.wav', { format: 3 }],
    ['8k.wav', { sampleRate: 8000 }],
    ['8bit.wav', { bits: 8 }],
  ]) {
    const file = path.join(dir, name)
    fs.writeFileSync(file, wavWithSamples([1, 2], options))
    assert.throws(() => readWavSamples(file), /UNSUPPORTED_WAV_FORMAT/)
  }
  const bogus = path.join(dir, 'bogus.wav')
  fs.writeFileSync(bogus, Buffer.from('not a wave file'))
  assert.throws(() => readWavSamples(bogus), /INVALID_WAV/)
})
