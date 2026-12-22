/**
 * Dedicated CPU speech worker for plugin-managed local models.
 *
 * Spawned by asr-models.js with one JSON config argument. Speaks newline JSON
 * on stdin/stdout: {type:'ready'} then one result per {type:'transcribe',id,
 * wavPath,language}. Native sherpa-onnx-node is required lazily in this child
 * process only, so a missing runtime never prevents the plugin itself loading.
 */

import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export function buildOfflineRecognizerConfig(options = {}) {
  const { family, files = {}, threads = 2 } = options
  const numThreads = Number.isFinite(Number(threads)) && Number(threads) >= 1 ? Math.min(8, Math.floor(Number(threads))) : 2
  if (family === 'whisper') {
    const language = normalizeWhisperLanguage(options.language)
    return {
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        whisper: { encoder: files.encoder, decoder: files.decoder, language: language === 'auto' ? '' : language, task: 'transcribe' },
        tokens: files.tokens,
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
    }
  }
  if (family === 'paraformer') {
    return {
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        paraformer: { model: files.model },
        tokens: files.tokens,
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
    }
  }
  if (family === 'senseVoice' || family === 'sensevoice') {
    return {
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        senseVoice: { model: files.model, language: languageOf(options.language, ['auto', 'zh', 'en', 'yue', 'ja', 'ko']), useInverseTextNormalization: 1 },
        tokens: files.tokens,
        numThreads,
        provider: 'cpu',
        debug: 0,
      },
    }
  }
  throw new Error('Unsupported local speech model family')
}

const WHISPER_LANGUAGES = new Set(['auto', 'zh', 'en', 'ja', 'ko'])
function normalizeWhisperLanguage(value) {
  return typeof value === 'string' && WHISPER_LANGUAGES.has(value) ? value : 'auto'
}
function languageOf(value, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : 'auto'
}

/** Read canonical 16 kHz mono PCM16 WAV into Float32 samples in [-1, 1]. */
export function readWavSamples(wavPath) {
  const buffer = fs.readFileSync(wavPath)
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('INVALID_WAV')
  }
  let offset = 12
  let fmt = null
  let data = null
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = Math.min(buffer.length, start + size)
    if (id === 'fmt ') {
      fmt = {
        format: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        bits: buffer.readUInt16LE(start + 14),
      }
    } else if (id === 'data') {
      data = buffer.subarray(start, end)
    }
    offset = start + size + (size % 2)
  }
  if (!fmt || !data) throw new Error('INVALID_WAV')
  if (fmt.format !== 1 || fmt.channels !== 1 || fmt.sampleRate !== 16000 || fmt.bits !== 16) {
    throw new Error('UNSUPPORTED_WAV_FORMAT')
  }
  const count = Math.floor(data.length / 2)
  const samples = new Float32Array(count)
  for (let i = 0; i < count; i += 1) samples[i] = data.readInt16LE(i * 2) / 32768
  return samples
}

function respond(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function createRecognizer(family) {
  const req = createRequire(import.meta.url)
  const sherpa = req('sherpa-onnx-node')
  return { sherpa, family }
}

async function main() {
  const raw = JSON.parse(String(process.argv[2] || '{}'))
  const family = raw.family
  const files = raw.files || {}
  for (const [role, file] of Object.entries(files)) {
    if (typeof file !== 'string' || !file) throw new Error(`Missing model file path: ${role}`)
  }
  const { sherpa } = createRecognizer(family)
  const config = buildOfflineRecognizerConfig({ family, files, threads: raw.threads, language: 'auto' })
  const recognizer = new sherpa.OfflineRecognizer(config)
  let queue = Promise.resolve()
  const handleJob = async (job) => {
    const started = Date.now()
    try {
      if (!job || job.type !== 'transcribe' || !job.wavPath) throw new Error('Invalid transcribe job')
      if (family === 'whisper') {
        const language = normalizeWhisperLanguage(job.language)
        const nextConfig = buildOfflineRecognizerConfig({ family, files, threads: raw.threads, language })
        if (typeof recognizer.setConfig === 'function') recognizer.setConfig(nextConfig)
      }
      const samples = readWavSamples(job.wavPath)
      const stream = recognizer.createStream()
      stream.acceptWaveform({ sampleRate: 16000, samples })
      recognizer.decode(stream)
      const result = recognizer.getResult(stream)
      respond({ type: 'result', id: job.id, ok: true, text: String(result?.text ?? '').trim(), inferenceSeconds: (Date.now() - started) / 1000 })
    } catch (cause) {
      respond({ type: 'result', id: job?.id, ok: false, message: cause instanceof Error ? cause.message : String(cause) })
    }
  }
  const readline = await import('node:readline')
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const text = String(line || '').trim()
    if (!text) return
    let job
    try { job = JSON.parse(text) } catch { respond({ type: 'result', id: null, ok: false, message: 'Invalid worker command' }); return }
    queue = queue.then(() => handleJob(job)).catch(() => {})
  })
  rl.on('close', () => {
    queue.finally(() => { try { recognizer.free?.() } catch {} ; process.exit(0) })
  })
  respond({ type: 'ready' })
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
if (invokedDirectly) {
  main().catch((cause) => {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`, () => process.exit(1))
  })
}
