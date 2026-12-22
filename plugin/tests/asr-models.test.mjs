import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import tls from 'node:tls'

import { createLocalSpeechEngine, ensureSystemCertificateTrust } from '../src/asr-models.js'
import { SPEECH_MODEL_ORIGINS } from '../src/speech-catalog.js'

function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex') }

function makePreset(id, entries, overrides = {}) {
  const files = entries.map(([name, data, role]) => ({ name, role: role || 'model', bytes: data.length, sha256: sha256(data) }))
  return {
    id,
    name: `测试模型 ${id}`,
    location: 'host-local',
    source: 'zhiku',
    family: 'whisper',
    protocol: 'sherpa-onnx',
    languages: ['auto', 'zh'],
    chunkSeconds: 30,
    sizeBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    displaySize: '约 1 MB',
    note: '测试用',
    repo: 'test/repo',
    revision: 'a'.repeat(40),
    files,
    requiresApiKey: false,
    ...overrides,
  }
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-models-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

async function waitFor(check, label = 'condition', timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function normalFetch(payloads, calls) {
  return async (url) => {
    calls.push(url)
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop())
    if (!(name in payloads)) return new Response('missing', { status: 404 })
    return new Response(payloads[name], { status: 200 })
  }
}

test('local engine downloads verified files, persists a stamp, and reuses them across restarts', async (t) => {
  const root = tempRoot(t)
  const a = Buffer.from('alpha model bytes '.repeat(100))
  const b = Buffer.from('beta tokens '.repeat(50))
  const preset = makePreset('m-basic', [['a.onnx', a, 'encoder'], ['b.txt', b, 'tokens']])
  const modelsRoot = path.join(root, 'models')
  const calls = []
  const engine = createLocalSpeechEngine({
    modelsRoot, presets: [preset], runtimeAvailable: true, origins: [SPEECH_MODEL_ORIGINS[0]],
    fetchImpl: normalFetch({ 'a.onnx': a, 'b.txt': b }, calls),
  })
  assert.equal(engine.runtimeAvailable, true)
  assert.equal(engine.providerState(preset.id).phase, 'unprepared')
  const row = engine.listProviders()[0]
  assert.equal(row.id, preset.id)
  assert.equal(row.source, 'zhiku')
  assert.equal(row.requiresApiKey, false)
  assert.equal(row.preparation.phase, 'unprepared')
  engine.prepare(preset.id)
  await waitFor(() => engine.providerState(preset.id).phase === 'standby', 'standby')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].includes('/resolve/' + preset.revision + '/a.onnx'))
  const dir = path.join(modelsRoot, preset.id)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'a.onnx')), a)
  assert.deepEqual(fs.readFileSync(path.join(dir, 'b.txt')), b)
  assert.equal(fs.existsSync(path.join(dir, 'a.onnx.part')), false)
  const stamp = JSON.parse(fs.readFileSync(path.join(dir, '.verified.json'), 'utf8'))
  assert.equal(stamp.version, 1)
  assert.ok(stamp.files['a.onnx'].bytes === a.length)
  const snapshot = engine.providerState(preset.id)
  assert.equal(snapshot.completedBytes, preset.sizeBytes)
  assert.equal(snapshot.totalBytes, preset.sizeBytes)

  // Restart with same files: inspect trusts the matching stamp without hashing or downloading.
  const calls2 = []
  const engine2 = createLocalSpeechEngine({
    modelsRoot, presets: [preset], runtimeAvailable: true, origins: [SPEECH_MODEL_ORIGINS[0]],
    fetchImpl: normalFetch({ 'a.onnx': a, 'b.txt': b }, calls2),
  })
  assert.equal(engine2.providerState(preset.id).phase, 'standby')
  assert.equal(calls2.length, 0)

  // Same-size corruption is detected by hashing and only that file is re-downloaded.
  fs.writeFileSync(path.join(dir, 'a.onnx'), Buffer.alloc(a.length, 0x41))
  fs.rmSync(path.join(dir, '.verified.json'))
  const calls3 = []
  const engine3 = createLocalSpeechEngine({
    modelsRoot, presets: [preset], runtimeAvailable: true, origins: [SPEECH_MODEL_ORIGINS[0]],
    fetchImpl: normalFetch({ 'a.onnx': a, 'b.txt': b }, calls3),
  })
  assert.equal(engine3.providerState(preset.id).phase, 'unprepared')
  engine3.prepare(preset.id)
  await waitFor(() => engine3.providerState(preset.id).phase === 'standby', 'standby after repair')
  assert.equal(calls3.length, 1)
  assert.ok(calls3[0].endsWith('/a.onnx'))
  assert.deepEqual(fs.readFileSync(path.join(dir, 'a.onnx')), a)

  await engine.removeModel(preset.id)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(engine.providerState(preset.id).phase, 'unprepared')
  await engine.dispose()
  await engine2.dispose()
  await engine3.dispose()
})

test('local engine falls back to the mirror and reports hash failures without leaving partial files', async (t) => {
  const root = tempRoot(t)
  const a = Buffer.from('mirror payload '.repeat(80))
  const preset = makePreset('m-mirror', [['w.onnx', a, 'encoder']])
  const mirror = SPEECH_MODEL_ORIGINS[1]
  const calls = []
  const engine = createLocalSpeechEngine({
    modelsRoot: path.join(root, 'models'), presets: [preset], runtimeAvailable: true,
    origins: [...SPEECH_MODEL_ORIGINS],
    fetchImpl: async (url) => {
      calls.push(url)
      if (url.startsWith(mirror)) return new Response(a, { status: 200 })
      return new Response('upstream down', { status: 503 })
    },
  })
  engine.prepare(preset.id)
  await waitFor(() => engine.providerState(preset.id).phase === 'standby', 'standby via mirror')
  assert.equal(calls.length, 2)
  assert.ok(calls[0].startsWith('https://huggingface.co'))
  assert.ok(calls[1].startsWith(mirror))
  await engine.dispose()

  const corrupt = makePreset('m-corrupt', [['x.onnx', Buffer.from('expected bytes'), 'encoder']])
  const badCalls = []
  const badEngine = createLocalSpeechEngine({
    modelsRoot: path.join(root, 'models2'), presets: [corrupt], runtimeAvailable: true,
    origins: [...SPEECH_MODEL_ORIGINS],
    fetchImpl: async (url) => {
      badCalls.push(url)
      return new Response(Buffer.alloc(corrupt.files[0].bytes, 7), { status: 200 })
    },
  })
  badEngine.prepare(corrupt.id)
  await waitFor(() => badEngine.providerState(corrupt.id).phase === 'failed', 'failed hash')
  const failed = badEngine.providerState(corrupt.id)
  assert.match(failed.message, /SHA-256/)
  assert.equal(badCalls.length, 2)
  const dir = path.join(root, 'models2', corrupt.id)
  assert.equal(fs.existsSync(path.join(dir, 'x.onnx')), false)
  assert.equal(fs.existsSync(path.join(dir, 'x.onnx.part')), false)
  await badEngine.dispose()
})

test('local engine supports cancellation, one active download, disk check, and runtime absence', async (t) => {
  const root = tempRoot(t)
  const big = Buffer.alloc(4096, 9)
  const presetA = makePreset('m-slow', [['slow.onnx', big, 'encoder']])
  const presetB = makePreset('m-next', [['next.onnx', Buffer.from('next model'), 'encoder']])
  let controllerRef = null
  let calls = 0
  const slowFetch = async (url, init) => {
    calls += 1
    const body = new ReadableStream({
      start(controller) {
        controllerRef = controller
        controller.enqueue(new Uint8Array(big.subarray(0, 8)))
      },
    })
    init?.signal?.addEventListener('abort', () => {
      try { controllerRef?.error(new DOMException('aborted', 'AbortError')) } catch {}
    })
    return new Response(body, { status: 200 })
  }
  const modelsRoot = path.join(root, 'models')
  const engine = createLocalSpeechEngine({
    modelsRoot, presets: [presetA, presetB], runtimeAvailable: true,
    origins: [SPEECH_MODEL_ORIGINS[0]], fetchImpl: slowFetch,
  })
  engine.prepare(presetA.id)
  await waitFor(() => engine.providerState(presetA.id).phase === 'downloading' && engine.providerState(presetA.id).completedBytes >= 8, 'downloading progress')
  const progress = engine.providerState(presetA.id)
  assert.equal(progress.totalBytes, big.length)
  assert.equal(progress.resource, 'slow.onnx')
  assert.throws(() => engine.prepare(presetB.id), (cause) => cause.code === 'SPEECH_PREPARE_BUSY' && cause.activeProviderId === presetA.id)
  assert.equal(calls, 1)
  await engine.cancel(presetA.id)
  assert.equal(engine.providerState(presetA.id).phase, 'cancelled')
  const dirA = path.join(modelsRoot, presetA.id)
  assert.equal(fs.existsSync(path.join(dirA, 'slow.onnx.part')), false)
  assert.equal(fs.existsSync(path.join(dirA, 'slow.onnx')), false)

  const noSpace = createLocalSpeechEngine({
    modelsRoot: path.join(root, 'nospace'), presets: [presetB], runtimeAvailable: true,
    origins: [SPEECH_MODEL_ORIGINS[0]], fetchImpl: async () => { throw new Error('must not fetch') },
    statfs: async () => ({ bavail: 1, bsize: 1 }),
  })
  noSpace.prepare(presetB.id)
  await waitFor(() => noSpace.providerState(presetB.id).phase === 'failed', 'disk failure')
  assert.match(noSpace.providerState(presetB.id).message, /磁盘空间不足/)
  await noSpace.dispose()

  const noRuntime = createLocalSpeechEngine({ modelsRoot: path.join(root, 'none'), presets: [presetB], runtimeAvailable: false })
  assert.equal(noRuntime.runtimeAvailable, false)
  assert.equal(noRuntime.providerState(presetB.id).phase, 'unavailable')
  assert.equal(noRuntime.providerState(presetB.id).reason, 'runtime-unavailable')
  assert.equal(noRuntime.listProviders()[0].preparation.phase, 'unavailable')
  assert.throws(() => noRuntime.prepare(presetB.id), (cause) => cause.code === 'ASR_RUNTIME_UNAVAILABLE')
  await engine.dispose()
  await noRuntime.dispose()
})

test('local engine runs a worker process for transcription and returns to standby when idle', async (t) => {
  const root = tempRoot(t)
  const payload = Buffer.from('worker model payload')
  const preset = makePreset('m-worker', [['tok.bin', payload, 'tokens']])
  const modelsRoot = path.join(root, 'models')
  const calls = []
  const engine = createLocalSpeechEngine({
    modelsRoot, presets: [preset], runtimeAvailable: true, origins: [SPEECH_MODEL_ORIGINS[0]],
    fetchImpl: normalFetch({ 'tok.bin': payload }, calls),
    workerPath: path.join(root, 'fake-worker.mjs'), idleTimeoutMs: 120, startTimeoutMs: 4000, jobTimeoutMs: 4000,
  })
  const workerSource = [
    "import readline from 'node:readline'",
    "process.stdout.write(JSON.stringify({ type: 'ready' }) + '\\n')",
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })',
    "rl.on('line', (line) => {",
    '  let job = {}',
    '  try { job = JSON.parse(line) } catch {}',
    "  setTimeout(() => { process.stdout.write(JSON.stringify({ type: 'result', id: job.id, ok: true, text: '本地识别:' + job.language, inferenceSeconds: 0.1 }) + '\\n') }, 5)",
    '})',
  ].join('\n')
  fs.writeFileSync(path.join(root, 'fake-worker.mjs'), workerSource)
  engine.prepare(preset.id)
  await waitFor(() => engine.providerState(preset.id).phase === 'standby', 'standby before transcribe')
  assert.equal(engine.providerState(preset.id).phase, 'standby')
  const first = await engine.transcribe({ providerId: preset.id, audio: Buffer.alloc(44), language: 'zh' })
  assert.equal(first.text, '本地识别:zh')
  assert.equal(engine.providerState(preset.id).phase, 'ready')
  const second = await engine.transcribe({ providerId: preset.id, audio: Buffer.alloc(44), language: 'auto' })
  assert.equal(second.text, '本地识别:auto')
  await waitFor(() => engine.providerState(preset.id).phase === 'standby', 'idle standby', 3000)
  await engine.dispose()
  await assert.rejects(
    engine.transcribe({ providerId: 'missing', audio: Buffer.alloc(44), language: 'auto' }),
    (cause) => cause.code === 'ASR_PROVIDER_NOT_FOUND',
  )
})

test('system certificate trust helper is idempotent and never shrinks the default CA list', () => {
  const canRead = typeof tls.getCACertificates === 'function'
  const before = canRead ? tls.getCACertificates('default').length : 0
  const first = ensureSystemCertificateTrust()
  const second = ensureSystemCertificateTrust()
  assert.equal(typeof first, 'boolean')
  assert.equal(second, first)
  if (first) assert.ok(before === 0 || tls.getCACertificates('default').length >= before)
})
