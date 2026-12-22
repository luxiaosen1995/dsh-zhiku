/**
 * dsh-zhiku dependency detection.
 *
 * Read-only: this module checks whether the optional local media tools, the
 * host web provider, an ASR/OCR service and a credentials service exist. It
 * never installs, downloads or mutates anything, and it never reports the value
 * of a credential-shaped environment variable.
 */

import fs from 'node:fs'
import { execFile } from 'node:child_process'

export const BINARY_NAMES = Object.freeze(['yt-dlp', 'ffmpeg'])

/** Environment names a cloud/local ASR deployment may use. Presence only. */
export const ASR_ENV_NAMES = Object.freeze([
  'BILI_NOTES_ASR_API_KEY',
  'BILI_NOTES_ASR_ENDPOINT',
  'BILI_NOTES_ASR_MODEL',
  'BILI_NOTES_ASR_PROVIDER',
  'OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
])

export const LOCAL_SERVICE_NAMES = Object.freeze(['asr', 'ocr', 'ytdlp', 'ffmpeg'])

const DEFAULT_PROBE_TIMEOUT_MS = 1500

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function serviceOf(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) ?? undefined
  } catch {
    return undefined
  }
}

function timeoutOf(value, fallback = DEFAULT_PROBE_TIMEOUT_MS) {
  return Number.isInteger(value) && value > 0 && value <= 30000 ? value : fallback
}

function withTimeout(task, milliseconds) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), milliseconds)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([
    Promise.resolve()
      .then(task)
      .then((value) => ({ timedOut: false, value }))
      .catch((cause) => ({ timedOut: false, error: cause })),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function probeWithWhere(command, timeoutMs) {
  const locator = process.platform === 'win32' ? 'where' : 'which'
  return new Promise((resolve) => {
    execFile(
      locator,
      [command],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error) {
          const code =
            error.killed || error.signal
              ? 'TIMEOUT'
              : typeof error.code === 'string'
                ? error.code
                : 'PROBE_FAILED'
          resolve({ available: false, command, source: locator, code })
          return
        }
        const first = String(stdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean)
        resolve(
          first
            ? { available: true, command, source: locator, path: first }
            : { available: false, command, source: locator, code: 'NOT_FOUND' },
        )
      },
    )
  })
}

/**
 * Detect one executable without mutating the host. A subprocess service, when
 * present, is the preferred lookup; otherwise a bounded `where`/`which` spawn is
 * a read-only fallback.
 */
export async function detectExecutable(command, { ctx, timeoutMs } = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    return { available: false, command: '', code: 'INVALID_COMMAND' }
  }
  const budget = timeoutOf(timeoutMs)
  const subprocess = serviceOf(ctx, 'subprocess')
  if (subprocess && typeof subprocess.resolveExecutable === 'function') {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const outcome = await withTimeout(async () => {
      const timer = controller ? setTimeout(() => controller.abort(), budget) : null
      try {
        return await subprocess.resolveExecutable(
          command,
          undefined,
          controller ? controller.signal : undefined,
        )
      } finally {
        if (timer) clearTimeout(timer)
      }
    }, budget + 250)
    if (outcome.timedOut) {
      return { available: false, command, source: 'subprocess', code: 'TIMEOUT' }
    }
    if (outcome.error) {
      return {
        available: false,
        command,
        source: 'subprocess',
        code: typeof outcome.error?.code === 'string' ? outcome.error.code : 'NOT_FOUND',
      }
    }
    if (typeof outcome.value === 'string' && outcome.value.trim()) {
      return { available: true, command, source: 'subprocess', path: outcome.value.trim() }
    }
    return { available: false, command, source: 'subprocess', code: 'NOT_FOUND' }
  }
  return probeWithWhere(command, budget)
}

function probeEnvironment(env, names) {
  const source = isPlainObject(env) ? env : {}
  const present = {}
  for (const name of names) {
    present[name] = typeof source[name] === 'string' && source[name].trim().length > 0
  }
  return present
}

function probeAsr(ctx, config, env) {
  const service = serviceOf(ctx, 'asr')
  const speech = serviceOf(ctx, 'speechToText')
  let speechProviders = []
  if (speech && typeof speech === 'object' && typeof speech.snapshot === 'function') {
    try {
      const snapshot = speech.snapshot()
      speechProviders = Array.isArray(snapshot?.providers)
        ? snapshot.providers.map((row) => ({
            id: typeof row?.id === 'string' ? row.id : '',
            location: row?.location === 'cloud' ? 'cloud' : 'host-local',
            phase: typeof row?.preparation?.phase === 'string' ? row.preparation.phase : 'unknown',
          })).filter((row) => row.id)
        : []
    } catch {
      speechProviders = []
    }
  }
  const speechAvailable = Boolean(speech && typeof speech.transcribe === 'function' && speechProviders.length > 0)
  const available = Boolean((service && typeof service.transcribe === 'function') || speechAvailable)
  const envPresent = probeEnvironment(env, ASR_ENV_NAMES)
  const envConfigured = Object.values(envPresent).some(Boolean)
  const configConfigured =
    Boolean(config?.asrModel) || Boolean(config?.asrLanguage)
  return {
    // An API key/environment variable is configuration evidence, not proof
    // that a callable transcription service exists.
    available,
    service: available
      ? (service && typeof service.transcribe === 'function' ? String(service.name ?? 'asr') : 'speechToText')
      : null,
    ...(speechProviders.length ? { hostSpeechProviders: speechProviders } : {}),
    env: { names: [...ASR_ENV_NAMES], present: envPresent },
    config: {
      asrModel: typeof config?.asrModel === 'string' && config.asrModel ? true : false,
      asrLanguage: typeof config?.asrLanguage === 'string' && config.asrLanguage ? true : false,
    },
    configured: available || envConfigured || configConfigured || speechProviders.length > 0,
  }
}

function probeOcr(ctx) {
  const service = serviceOf(ctx, 'ocr')
  const available = Boolean(service && typeof service.recognize === 'function')
  return { available, service: available ? String(service.name ?? 'ocr') : null }
}

async function probeWeb(ctx, timeoutMs) {
  const service = serviceOf(ctx, 'web')
  if (!service) return { available: false, searchReady: null, fetchReady: null }
  const probe = async (method) => {
    if (typeof service[method] !== 'function') return null
    const outcome = await withTimeout(() => service[method](), timeoutMs)
    if (outcome.timedOut || outcome.error) return false
    return outcome.value === true
  }
  const [searchReady, fetchReady] = await Promise.all([
    probe('searchReady'),
    probe('fetchReady'),
  ])
  return { available: true, searchReady, fetchReady }
}

/**
 * Detect every optional dependency the pipeline can use.
 *
 * @param {{ctx?: object, config?: object, env?: Record<string, string|undefined>, timeoutMs?: number}} [options]
 * @returns {Promise<{ok: true, checkedAt: string, deps: object, missing: string[]}>}
 */
export async function detectDependencies(options = {}) {
  const { ctx, config = {}, env = process.env } = options
  const budget = timeoutOf(options.timeoutMs)

  const [ytdlp, ffmpeg, web] = await Promise.all([
    detectExecutable('yt-dlp', { ctx, timeoutMs: budget }),
    detectExecutable('ffmpeg', { ctx, timeoutMs: budget }),
    probeWeb(ctx, budget),
  ])

  const ytdlpService = serviceOf(ctx, 'ytdlp')
  const ffmpegService = serviceOf(ctx, 'ffmpeg')
  if (ytdlpService && ytdlp.available === false) {
    ytdlp.available = true
    ytdlp.source = 'service'
  }
  if (ffmpegService && ffmpeg.available === false) {
    ffmpeg.available = true
    ffmpeg.source = 'service'
  }

  const deps = {
    ytdlp: { ...ytdlp, service: Boolean(ytdlpService) },
    ffmpeg: { ...ffmpeg, service: Boolean(ffmpegService) },
    asr: probeAsr(ctx, config, env),
    ocr: probeOcr(ctx),
    web,
    credentials: { available: Boolean(serviceOf(ctx, 'credentials')) },
    webServer: { available: Boolean(serviceOf(ctx, 'webServer')) },
    schedule: { available: Boolean(serviceOf(ctx, 'schedule')) },
    workspaceRegistry: { available: Boolean(serviceOf(ctx, 'workspaceRegistry')) },
  }

  const missing = []
  if (!deps.ytdlp.available) missing.push('yt-dlp')
  if (!deps.ffmpeg.available) missing.push('ffmpeg')
  if (!deps.asr.available) missing.push('asr')
  if (!deps.ocr.available) missing.push('ocr')
  if (!deps.web.available) missing.push('web')
  if (!deps.credentials.available) missing.push('credentials')

  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    deps,
    missing,
  }
}

/** True when a dependency report says a named capability is usable. */
export function isDependencyAvailable(report, name) {
  return report?.deps?.[name]?.available === true || report?.deps?.[name]?.configured === true
}

/** Exposed for tests that only need the read-only filesystem probe. */
export function pathExists(target) {
  return typeof target === 'string' && target.length > 0 && fs.existsSync(target)
}
