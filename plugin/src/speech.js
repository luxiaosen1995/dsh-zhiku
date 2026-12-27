/**
 * E6 · Configurable transcript acquisition.
 *
 * dsh-zhiku never bundled its own model runtime. DSH already exposes optional
 * speech-to-text providers (`ctx.speechToText`, e.g. the bundled local
 * SenseVoice provider and the signed-in DeepSeek ASR). This module:
 *   - reads/normalizes those providers and their preparation state;
 *   - builds the configurable "B站字幕 → 本地语音 → 云端语音" order;
 *   - downloads audio with yt-dlp, decodes to 16 kHz mono PCM, splits 60 s
 *     canonical WAV chunks and asks one explicit host provider to transcribe;
 *   - turns the text into timed rows with an explicit approximate-timing
 *     caveat. No timestamps are invented as if they came from human captions.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  decodeToPcm16kMono,
  downloadAudioWithYtdlp,
} from './media-cli.js'

export const TRANSCRIPT_SOURCE_IDS = Object.freeze(['bilibili', 'local', 'cloud'])
export const DEFAULT_TRANSCRIPT_ORDER = Object.freeze(['bilibili', 'local', 'cloud'])
export const ASR_CHUNK_SECONDS = 60
export const ASR_SAMPLE_RATE = 16000
export const ASR_BYTES_PER_SECOND = 32000
export const ASR_LANGUAGE_VALUES = Object.freeze(['auto', 'zh', 'en', 'yue', 'ja', 'ko'])
export const ASR_PROVIDER_ID_MAX = 80

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

function uniqueValidOrder(value) {
  if (!Array.isArray(value)) return null
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || !TRANSCRIPT_SOURCE_IDS.includes(item) || out.includes(item)) return null
    out.push(item)
  }
  return out.length > 0 ? out : null
}

/** Read config.transcript with safe defaults; invalid values fall back, never throw. */
export function transcriptSettingsOf(config = {}) {
  const raw = isPlainObject(config?.transcript) ? config.transcript : {}
  const order = uniqueValidOrder(raw.order) || [...DEFAULT_TRANSCRIPT_ORDER]
  const language = typeof raw.language === 'string' && ASR_LANGUAGE_VALUES.includes(raw.language) ? raw.language : 'auto'
  return {
    order,
    localProviderId: typeof raw.localProviderId === 'string' && raw.localProviderId.trim() ? raw.localProviderId.trim().slice(0, ASR_PROVIDER_ID_MAX) : '',
    cloudProviderId: typeof raw.cloudProviderId === 'string' && raw.cloudProviderId.trim() ? raw.cloudProviderId.trim().slice(0, ASR_PROVIDER_ID_MAX) : '',
    language,
  }
}

/** Validation for set_settings: null means "no error", otherwise {code,message}. */
export function validateTranscriptPatch(patch, current = {}) {
  if (!isPlainObject(patch)) return { code: 'INVALID_TRANSCRIPT_SETTINGS', message: 'transcript 必须是对象' }
  const allowed = new Set(['order', 'localProviderId', 'cloudProviderId', 'language'])
  const unknown = Object.keys(patch).filter((key) => !allowed.has(key))
  if (unknown.length) return { code: 'INVALID_TRANSCRIPT_SETTINGS', message: `不支持的语音设置：${unknown.join(', ')}` }
  const out = {}
  if (patch.order !== undefined) {
    const order = uniqueValidOrder(patch.order)
    if (!order) return { code: 'INVALID_TRANSCRIPT_ORDER', message: 'transcript.order 必须是 bilibili / local / cloud 的非空无重复顺序' }
    out.order = order
  }
  for (const key of ['localProviderId', 'cloudProviderId']) {
    if (patch[key] === undefined) continue
    if (patch[key] !== null && typeof patch[key] !== 'string') return { code: 'INVALID_ASR_PROVIDER', message: `transcript.${key} 必须是非空字符串或 null` }
    const value = typeof patch[key] === 'string' ? patch[key].trim() : ''
    if (value.length > ASR_PROVIDER_ID_MAX) return { code: 'INVALID_ASR_PROVIDER', message: `transcript.${key} 过长` }
    out[key] = value
  }
  if (patch.language !== undefined) {
    if (typeof patch.language !== 'string' || !ASR_LANGUAGE_VALUES.includes(patch.language)) {
      return { code: 'INVALID_ASR_LANGUAGE', message: `transcript.language 只接受 ${ASR_LANGUAGE_VALUES.join(' / ')}` }
    }
    out.language = patch.language
  }
  if (Object.keys(out).length === 0) return { code: 'INVALID_TRANSCRIPT_SETTINGS', message: 'transcript 里没有可保存的设置' }
  return { ok: true, patch: out, current }
}

function normalizePreparation(raw) {
  if (!isPlainObject(raw)) return null
  const out = {}
  for (const key of ['phase', 'reason', 'message', 'resource', 'step']) {
    if (typeof raw[key] === 'string' && raw[key]) out[key] = raw[key]
  }
  for (const key of ['completedBytes', 'totalBytes', 'startedAt']) {
    if (Number.isFinite(Number(raw[key]))) out[key] = Number(raw[key])
  }
  if (Array.isArray(raw.steps)) {
    out.steps = raw.steps.filter(isPlainObject).map((step) => ({
      kind: typeof step.kind === 'string' ? step.kind : 'check',
      status: typeof step.status === 'string' ? step.status : 'pending',
    }))
  }
  if (isPlainObject(raw.download)) {
    out.download = {
      ...(typeof raw.download.reason === 'string' ? { reason: raw.download.reason } : {}),
      ...(Number.isFinite(Number(raw.download.status)) ? { status: Number(raw.download.status) } : {}),
      ...(typeof raw.download.code === 'string' ? { code: raw.download.code } : {}),
    }
  }
  return out
}

function normalizeProvider(raw) {
  const info = isPlainObject(raw) ? (isPlainObject(raw.info) ? { ...raw, ...raw.info } : raw) : null
  if (!info || typeof info.id !== 'string' || !info.id) return null
  const out = {
    id: info.id,
    name: typeof info.name === 'string' && info.name ? info.name : info.id,
    location: info.location === 'cloud' ? 'cloud' : 'host-local',
    languages: Array.isArray(info.languages) ? info.languages.filter((row) => typeof row === 'string') : [],
    ...(isPlainObject(info.setupEstimate) ? {
      setupEstimate: {
        recommendedDiskBytes: Number(info.setupEstimate.recommendedDiskBytes) || 0,
        expectedMemoryBytes: Number(info.setupEstimate.expectedMemoryBytes) || 0,
        minimumMinutes: Number(info.setupEstimate.minimumMinutes) || 0,
        maximumMinutes: Number(info.setupEstimate.maximumMinutes) || 0,
      },
    } : {}),
    downloadSources: Array.isArray(info.downloadSources) ? info.downloadSources.filter((row) => typeof row === 'string') : [],
    preparation: normalizePreparation(info.preparation),
  }
  // Additive display metadata from the Speech Hub (host providers simply lack it).
  for (const key of ['source', 'family', 'protocol', 'vendor', 'model', 'note', 'displaySize']) {
    if (typeof info[key] === 'string' && info[key]) out[key] = info[key].slice(0, 400)
  }
  if (typeof info.requiresApiKey === 'boolean') out.requiresApiKey = info.requiresApiKey
  if (Number.isFinite(Number(info.sizeBytes)) && Number(info.sizeBytes) >= 0) out.sizeBytes = Number(info.sizeBytes)
  if (Number.isFinite(Number(info.chunkSeconds)) && Number(info.chunkSeconds) >= 1) out.chunkSeconds = Math.min(120, Number(info.chunkSeconds))
  if (isPlainObject(info.credential)) {
    out.credential = {
      configured: info.credential.configured === true,
      source: typeof info.credential.source === 'string' && info.credential.source ? info.credential.source : null,
      writable: info.credential.writable === true,
    }
  }
  return out
}

/** Read the host speech service snapshot without preparing anything. */
export function readSpeechSnapshot(service) {
  if (!service || typeof service !== 'object') return { available: false, providers: [], selection: null }
  let raw = null
  try {
    if (typeof service.snapshot === 'function') raw = service.snapshot()
    else if (typeof service.listProviders === 'function') raw = { providers: service.listProviders() }
  } catch {
    return { available: false, providers: [], selection: null }
  }
  const list = Array.isArray(raw?.providers) ? raw.providers : []
  return {
    available: true,
    providers: list.map(normalizeProvider).filter(Boolean),
    selection: isPlainObject(raw?.selection) ? raw.selection : null,
  }
}

export function providerPhase(provider) {
  return typeof provider?.preparation?.phase === 'string' ? provider.preparation.phase : 'unknown'
}
export function isProviderReady(provider) {
  return ['ready', 'standby', 'waking'].includes(providerPhase(provider))
}
export function isProviderBusy(provider) {
  return ['downloading', 'checking', 'loading', 'waking', 'cancelling'].includes(providerPhase(provider))
}

/** Pick the configured provider for one kind, else the first of that location. */
export function selectSpeechProvider(providers, kind, preferredId) {
  const wanted = kind === 'cloud' ? 'cloud' : 'host-local'
  const list = (Array.isArray(providers) ? providers : []).filter((provider) => provider && provider.location === wanted)
  if (preferredId) {
    const exact = list.find((provider) => provider.id === preferredId)
    if (exact) return exact
  }
  return list[0] || null
}

/** Public HTTP status object for the settings page; never includes secrets. */
export function speechStatus(service, config = {}) {
  const snapshot = readSpeechSnapshot(service)
  const transcript = transcriptSettingsOf(config)
  const local = selectSpeechProvider(snapshot.providers, 'local', transcript.localProviderId)
  const cloud = selectSpeechProvider(snapshot.providers, 'cloud', transcript.cloudProviderId)
  return {
    ok: true,
    available: snapshot.available,
    service: snapshot.available,
    providers: snapshot.providers,
    selection: snapshot.selection,
    transcript,
    effective: { localProviderId: local?.id || null, cloudProviderId: cloud?.id || null },
  }
}

/** Start a host-owned preparation; caller polls speechStatus for progress. */
export function prepareSpeechProvider(service, providerId, options = {}) {
  if (!service || typeof service.prepare !== 'function') {
    return { ok: false, code: 'SPEECH_UNAVAILABLE', message: '当前宿主未提供语音识别服务' }
  }
  const id = textOf(providerId)
  const snapshot = readSpeechSnapshot(service)
  const provider = snapshot.providers.find((row) => row.id === id)
  if (!provider) return { ok: false, code: 'ASR_PROVIDER_NOT_FOUND', message: '没有这个语音识别模型' }
  const input = {}
  if (typeof options.downloadSource === 'string' && options.downloadSource.trim()) {
    if (!provider.downloadSources.includes(options.downloadSource.trim())) {
      return { ok: false, code: 'INVALID_DOWNLOAD_SOURCE', message: '下载源不在该模型公布的来源内' }
    }
    input.downloadSource = options.downloadSource.trim()
  }
  try {
    service.prepare(id, Object.keys(input).length ? input : undefined)
  } catch (cause) {
    return {
      ok: false,
      code: typeof cause?.code === 'string' ? cause.code : 'SPEECH_PREPARE_FAILED',
      message: String(cause?.message ?? cause),
    }
  }
  return { ok: true, providerId: id }
}

export function cancelSpeechProvider(service, providerId) {
  if (!service || typeof service.cancelPreparation !== 'function') {
    return { ok: false, code: 'SPEECH_UNAVAILABLE', message: '当前宿主不支持取消语音模型准备' }
  }
  const id = textOf(providerId)
  if (!id) return { ok: false, code: 'INVALID_ASR_PROVIDER', message: '缺少模型 id' }
  try {
    const result = service.cancelPreparation(id)
    return { ok: true, providerId: id, pending: Boolean(result && typeof result.then === 'function') }
  } catch (cause) {
    return { ok: false, code: 'SPEECH_CANCEL_FAILED', message: String(cause?.message ?? cause) }
  }
}

// ---------------------------------------------------------------------------
// Audio chunks → timed rows
// ---------------------------------------------------------------------------

function wrapCanonicalWav(pcm, { sampleRate = ASR_SAMPLE_RATE, channels = 1, bits = 16 } = {}) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * (bits / 8), 28)
  header.writeUInt16LE(channels * (bits / 8), 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

export { wrapCanonicalWav }

/**
 * Split raw 16 kHz mono PCM16 into canonical ≤chunkSeconds WAV chunks.
 * Pure; every chunk keeps an exact global start for approximate row timing.
 */
export function splitPcmToWavChunks(pcm, { chunkSeconds = ASR_CHUNK_SECONDS } = {}) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || [])
  const usableLength = data.length - (data.length % 2)
  if (usableLength <= 0) return { ok: false, code: 'ASR_AUDIO_EMPTY', message: '音频为空' }
  const totalDuration = usableLength / ASR_BYTES_PER_SECOND
  const maxBytes = Math.max(2, Math.floor(Number(chunkSeconds) * ASR_BYTES_PER_SECOND))
  const chunks = []
  for (let offset = 0, index = 0; offset < usableLength; offset += maxBytes, index += 1) {
    const end = Math.min(usableLength, offset + maxBytes)
    const slice = data.subarray(offset, end)
    chunks.push({
      index,
      startSec: offset / ASR_BYTES_PER_SECOND,
      durationSec: (end - offset) / ASR_BYTES_PER_SECOND,
      wav: wrapCanonicalWav(slice),
    })
  }
  return { ok: true, chunks, totalDuration, sampleRate: ASR_SAMPLE_RATE }
}

/** Split one chunk's text into sentence-like pieces, keeping punctuation. */
function splitSentences(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return []
  const raw = text.match(/[^。！？!?；;…\n]+[。！？!?；;…]*/g) || [text]
  const parts = []
  for (const piece of raw) {
    const clean = piece.trim()
    if (!clean) continue
    const chars = Array.from(clean)
    const max = 70
    if (chars.length <= max) parts.push(clean)
    else {
      for (let i = 0; i < chars.length; i += max) parts.push(chars.slice(i, i + max).join(''))
    }
  }
  return parts.length ? parts : [text]
}

/**
 * Turn per-chunk ASR text into `{start,end,text}` rows. Start times are chunk
 * boundaries; within a chunk, time is allocated by character count. These are
 * approximate ("机器听写") timestamps, never claimed as human caption timing.
 */
export function asrTextToRows(chunkResults, totalDuration) {
  const rows = []
  const total = Number.isFinite(Number(totalDuration)) ? Math.max(0, Number(totalDuration)) : 0
  for (const chunk of Array.isArray(chunkResults) ? chunkResults : []) {
    if (!isPlainObject(chunk)) continue
    const start = Math.max(0, Number(chunk.startSec) || 0)
    const duration = Math.max(0, Number(chunk.durationSec) || 0)
    const parts = splitSentences(chunk.text)
    if (!parts.length || duration <= 0) continue
    const weights = parts.map((part) => Math.max(1, Array.from(part).length))
    const sum = weights.reduce((a, b) => a + b, 0)
    let cursor = start
    parts.forEach((part, i) => {
      const next = i === parts.length - 1 ? start + duration : cursor + (duration * weights[i]) / sum
      const end = Math.min(total > 0 ? total : start + duration, Math.max(next, cursor + 0.01))
      rows.push({ start: Math.round(cursor * 1000) / 1000, end: Math.round(end * 1000) / 1000, text: part })
      cursor = end
    })
  }
  return rows.sort((a, b) => a.start - b.start || a.end - b.end)
}

function speechFailure(code, message, extra = {}) {
  return { ok: false, code, message: String(message || code), ...extra }
}

/** Pure cache key for one ASR job (provider/language/chunking/fingerprint bound). */
export function asrCacheKeyOf({
  providerId,
  providerKind = 'local',
  language = 'auto',
  chunkSeconds,
  audioFingerprint,
} = {}) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        providerId,
        providerKind,
        language,
        chunkSeconds,
        audioFingerprint,
      }),
    )
    .digest('hex')
}

function writeJsonAtomicSync(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, filePath)
  } catch (cause) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // best-effort temp cleanup
    }
    throw cause
  }
}

/**
 * Transcribe one Bilibili video through an explicit host speech provider.
 * deps let tests replace yt-dlp/ffmpeg and even the host service object.
 * Optional `cacheDir` enables per-chunk checkpoints and a full transcript cache.
 */
export async function transcribeViaHostSpeech(options = {}) {
  const {
    service,
    providerKind = 'local',
    providerId,
    language = 'auto',
    url,
    deps = {},
    cacheDir,
    audioFingerprint,
  } = options
  const snapshot = readSpeechSnapshot(service)
  if (!snapshot.available) {
    return speechFailure('SPEECH_UNAVAILABLE', '当前宿主未提供语音识别服务')
  }
  const provider = selectSpeechProvider(snapshot.providers, providerKind, providerId)
  if (!provider) {
    return speechFailure(providerKind === 'cloud' ? 'ASR_CLOUD_UNAVAILABLE' : 'ASR_LOCAL_UNAVAILABLE',
      providerKind === 'cloud' ? '没有可用的云端语音识别模型' : '没有可用的本地语音模型')
  }
  if (!isProviderReady(provider)) {
    const phase = providerPhase(provider)
    const reason = isPlainObject(provider.preparation) ? provider.preparation.reason : ''
    const why = phase === 'unavailable' && reason === 'api-key-required'
      ? '尚未填写 API Key'
      : phase === 'unavailable' && reason === 'runtime-unavailable'
        ? '当前环境没有可用的本地推理运行时'
        : phase === 'unavailable' && reason === 'credentials-unavailable'
          ? '宿主凭据服务不可用'
          : phase
    return speechFailure(
      phase === 'unprepared' ? 'ASR_PROVIDER_NOT_READY' : phase === 'unavailable' ? 'ASR_PROVIDER_UNAVAILABLE' : 'ASR_PROVIDER_NOT_READY',
      `语音模型「${provider.name}」还没准备好（${why}），请先在设置页完成配置`,
      { providerId: provider.id, phase },
    )
  }
  if (typeof service.resolve !== 'function' || typeof service.transcribe !== 'function') {
    return speechFailure('SPEECH_UNAVAILABLE', '宿主语音服务接口不可用')
  }
  const download = typeof deps.downloadAudio === 'function' ? deps.downloadAudio : downloadAudioWithYtdlp
  const decode = typeof deps.decodePcm === 'function' ? deps.decodePcm : decodeToPcm16kMono
  const timeoutMs = Number.isFinite(Number(deps.chunkTimeoutMs)) ? Number(deps.chunkTimeoutMs) : 180_000
  let workDir = null
  const ownsDir = !deps.workDir
  try {
    workDir = deps.workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zhiku-asr-'))
    const downloaded = await download({ url, outDir: workDir })
    if (!downloaded || downloaded.ok !== true || !downloaded.path) {
      return speechFailure(downloaded?.code || 'ASR_AUDIO_DOWNLOAD_FAILED', downloaded?.message || '下载音频失败', { providerId: provider.id })
    }
    const decoded = await decode({ filePath: downloaded.path })
    if (!decoded || decoded.ok !== true || !decoded.pcm || decoded.pcm.length === 0) {
      return speechFailure(decoded?.code || 'ASR_AUDIO_DECODE_FAILED', decoded?.message || '音频解码失败', { providerId: provider.id })
    }
    const providerChunkSeconds = Number(provider.chunkSeconds)
    const chunkSeconds = Number.isFinite(providerChunkSeconds) && providerChunkSeconds >= 1
      ? Math.min(120, providerChunkSeconds)
      : ASR_CHUNK_SECONDS
    const split = splitPcmToWavChunks(decoded.pcm, { chunkSeconds })
    if (!split.ok) return speechFailure(split.code, split.message, { providerId: provider.id })

    const successPayload = (rows, totalDuration) => ({
      ok: true,
      subtitles: rows,
      count: rows.length,
      provenance: 'ai',
      transcriptSource: providerKind === 'cloud' ? 'cloud_asr' : 'local_asr',
      source: 'speech',
      providerId: provider.id,
      providerName: provider.name,
      providerLocation: provider.location,
      language,
      durationSec: totalDuration,
      audioSeconds: totalDuration,
      chunks: split.chunks.length,
      timing: 'estimated-by-chunk',
      attempts: [],
    })

    const hasCache = typeof cacheDir === 'string' && cacheDir.trim().length > 0
    let jobCacheDir = null
    let cacheKey = null
    let fp = null
    const cacheWarnings = []
    const pushCacheWarning = (code) => {
      if (!cacheWarnings.includes(code)) cacheWarnings.push(code)
    }
    const failureCacheExtra = (completed) =>
      hasCache
        ? {
            cacheKey,
            cacheDir: jobCacheDir,
            completedChunks: completed,
            totalChunks: split.chunks.length,
            resumable: true,
            ...(cacheWarnings.length ? { warnings: [...cacheWarnings] } : {}),
          }
        : {}

    if (hasCache) {
      fp =
        typeof audioFingerprint === 'string' && audioFingerprint.trim()
          ? audioFingerprint.trim()
          : createHash('sha256')
              .update(
                Buffer.isBuffer(decoded.pcm)
                  ? decoded.pcm
                  : Buffer.from(decoded.pcm.buffer, decoded.pcm.byteOffset, decoded.pcm.byteLength),
              )
              .digest('hex')
      cacheKey = asrCacheKeyOf({
        providerId: provider.id,
        providerKind,
        language,
        chunkSeconds,
        audioFingerprint: fp,
      })
      jobCacheDir = path.join(cacheDir, cacheKey)
      try {
        fs.mkdirSync(jobCacheDir, { recursive: true })
      } catch {
        pushCacheWarning('ASR_CACHE_WRITE_FAILED')
      }

      try {
        const fullFile = path.join(jobCacheDir, 'transcript.json')
        if (fs.existsSync(fullFile)) {
          const parsed = JSON.parse(fs.readFileSync(fullFile, 'utf8'))
          const meta = parsed?.meta
          if (
            parsed &&
            Array.isArray(parsed.rows) &&
            parsed.rows.length > 0 &&
            isPlainObject(meta) &&
            meta.providerId === provider.id &&
            meta.language === language &&
            meta.chunkSeconds === chunkSeconds &&
            meta.chunkCount === split.chunks.length &&
            meta.audioFingerprint === fp
          ) {
            return { ...successPayload(parsed.rows, split.totalDuration), cacheHit: true, cacheKey }
          }
        }
      } catch {
        // Corrupt transcript cache is treated as a miss.
      }
    }

    const results = []
    const fromCacheFlags = []
    for (const chunk of split.chunks) {
      if (jobCacheDir) {
        try {
          const chunkFile = path.join(jobCacheDir, `chunk-${chunk.index}.json`)
          if (fs.existsSync(chunkFile)) {
            const data = JSON.parse(fs.readFileSync(chunkFile, 'utf8'))
            if (
              data &&
              data.index === chunk.index &&
              data.providerId === provider.id &&
              data.language === language &&
              data.chunkSeconds === chunkSeconds &&
              typeof data.text === 'string'
            ) {
              results.push({ startSec: chunk.startSec, durationSec: chunk.durationSec, text: data.text })
              fromCacheFlags.push(true)
              continue
            }
          }
        } catch {
          // Unreadable chunk checkpoint is recomputed below.
        }
      }

      let transcript
      try {
        const spec = service.resolve({ audio: chunk.wav, language, providerId: provider.id })
        const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
        transcript = await service.transcribe(spec, signal)
      } catch (cause) {
        return speechFailure('ASR_TRANSCRIBE_FAILED', String(cause?.message ?? cause), {
          providerId: provider.id,
          chunk: chunk.index,
          ...failureCacheExtra(results.length),
        })
      }
      if (!transcript || typeof transcript.text !== 'string') {
        return speechFailure('ASR_EMPTY', '语音识别没有返回文字', {
          providerId: provider.id,
          chunk: chunk.index,
          ...failureCacheExtra(results.length),
        })
      }
      results.push({ startSec: chunk.startSec, durationSec: chunk.durationSec, text: transcript.text })
      fromCacheFlags.push(false)
      if (jobCacheDir) {
        try {
          writeJsonAtomicSync(path.join(jobCacheDir, `chunk-${chunk.index}.json`), {
            index: chunk.index,
            providerId: provider.id,
            language,
            chunkSeconds,
            text: transcript.text,
          })
        } catch {
          pushCacheWarning('ASR_CACHE_WRITE_FAILED')
        }
      }
    }
    const rows = asrTextToRows(results, split.totalDuration)
    if (rows.length === 0) {
      return speechFailure('ASR_EMPTY', '语音识别结果为空', {
        providerId: provider.id,
        ...failureCacheExtra(results.length),
      })
    }
    const success = successPayload(rows, split.totalDuration)
    if (!hasCache) return success

    const allFromCache = split.chunks.length > 0 && fromCacheFlags.every(Boolean)
    try {
      writeJsonAtomicSync(path.join(jobCacheDir, 'transcript.json'), {
        meta: {
          providerId: provider.id,
          language,
          chunkSeconds,
          chunkCount: split.chunks.length,
          audioFingerprint: fp,
        },
        rows,
      })
    } catch {
      pushCacheWarning('ASR_CACHE_WRITE_FAILED')
    }
    return {
      ...success,
      cacheHit: allFromCache,
      cacheKey,
      ...(cacheWarnings.length ? { warnings: cacheWarnings } : {}),
    }
  } finally {
    if (ownsDir && workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* best-effort temp cleanup */ }
    }
  }
}
