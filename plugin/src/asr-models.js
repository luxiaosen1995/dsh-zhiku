/**
 * Plugin-managed local speech models: verified downloads, on-disk inspection
 * and a dedicated CPU inference worker process (sherpa-onnx-node).
 *
 * The host's own speech providers stay untouched; this module only serves the
 * curated presets in speech-catalog.js. States use the host's preparation
 * vocabulary so the existing settings UI can render them uniformly.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawn as nodeSpawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import tls from 'node:tls'

import { LOCAL_SPEECH_PRESETS, SPEECH_MODEL_ORIGINS, speechModelFileUrl } from './speech-catalog.js'

const SUPPORTED_RUNTIMES = new Set(['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'])
const PACKAGE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const STAMP_FILE = '.verified.json'
const DOWNLOAD_PROGRESS_INTERVAL_MS = 150
let systemTrustApplied = false

/**
 * Host processes on Windows may run Node without --use-system-ca, so fetch
 * rejects certificates anchored in the OS store (corporate/local roots) with
 * UNABLE_TO_VERIFY_LEAF_SIGNATURE. Node 24 can extend its default trust list
 * at runtime; do that once with the OS roots, keeping bundled roots intact.
 * Returns true when system roots were applied (or already are in effect).
 * Never throws: platforms without the API or older Node keep their defaults.
 */
export function ensureSystemCertificateTrust() {
  if (systemTrustApplied) return true
  try {
    if (typeof tls.setDefaultCACertificates !== 'function' || typeof tls.getCACertificates !== 'function') return false
    const system = tls.getCACertificates('system')
    if (!Array.isArray(system) || system.length === 0) return false
    const current = tls.getCACertificates('default')
    const merged = [...new Set([...(Array.isArray(current) ? current : []), ...system])]
    tls.setDefaultCACertificates(merged)
    systemTrustApplied = true
    return true
  } catch {
    return false
  }
}

export class SpeechModelError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'SpeechModelError'
    this.code = code
    Object.assign(this, extra)
  }
}

function runtimePackageName(platform, arch) {
  return `sherpa-onnx-${platform === 'win32' ? 'win' : platform}-${arch}`
}

/** True only on supported platforms where both JS wrapper and native package resolve. */
export function probeLocalRuntime(options = {}) {
  const platform = options.platform || process.platform
  const arch = options.arch || process.arch
  const key = `${platform}-${arch}`
  if (!SUPPORTED_RUNTIMES.has(key)) return false
  if (typeof options.runtimeAvailable === 'boolean') return options.runtimeAvailable
  try {
    const req = createRequire(options.from || import.meta.url)
    req.resolve('sherpa-onnx-node')
    req.resolve(runtimePackageName(platform, arch))
    return true
  } catch {
    return false
  }
}

function nowOf(now) {
  return typeof now === 'function' ? Number(now()) || Date.now() : Date.now()
}

function sanitizeMessage(value, roots = []) {
  let text = value instanceof Error ? value.message : String(value ?? '未知错误')
  for (const root of roots) {
    if (typeof root === 'string' && root) {
      text = text.split(root).join('<模型目录>')
      text = text.split(root.split(path.sep).join('/')).join('<模型目录>')
    }
  }
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text.slice(0, 240) || '未知错误'
}

function catalogFingerprint(preset) {
  return JSON.stringify({
    id: preset.id,
    revision: preset.revision,
    files: preset.files.map((file) => ({ name: file.name, bytes: file.bytes, sha256: file.sha256 })),
  })
}

function safeStat(file) {
  try { return fs.statSync(file) } catch { return null }
}

async function sha256File(file, signal) {
  const hash = createHash('sha256')
  const stream = fs.createReadStream(file)
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new SpeechModelError('ASR_PREPARE_CANCELLED', '已取消')
      hash.update(chunk)
    }
  } finally {
    stream.destroy()
  }
  return hash.digest('hex')
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

/**
 * Local model engine. Exposes provider snapshots, prepare/cancel/remove and
 * transcribe; the Speech Hub treats each curated local preset as a provider.
 */
export function createLocalSpeechEngine(options = {}) {
  const presets = Array.isArray(options.presets) ? options.presets : LOCAL_SPEECH_PRESETS
  const presetById = new Map(presets.map((preset) => [preset.id, preset]))
  if (!options.modelsRoot || typeof options.modelsRoot !== 'string') {
    throw new TypeError('createLocalSpeechEngine needs modelsRoot')
  }
  ensureSystemCertificateTrust()
  const modelsRoot = path.resolve(options.modelsRoot)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const statfsImpl = typeof options.statfs === 'function' ? options.statfs : fsp.statfs
  const now = options.now || (() => Date.now())
  const logger = options.logger || null
  const origins = Array.isArray(options.origins) && options.origins.length ? options.origins : [...SPEECH_MODEL_ORIGINS]
  const runtimeAvailable = probeLocalRuntime({
    runtimeAvailable: options.runtimeAvailable,
    from: options.runtimeFrom || import.meta.url,
    platform: options.platform,
    arch: options.arch,
  })
  const workerPath = options.workerPath || path.join(PACKAGE_DIR, 'src', 'asr-worker.js')
  const spawnFn = options.spawn || nodeSpawn
  const threads = Number.isFinite(Number(options.threads)) ? Math.max(1, Math.min(8, Number(options.threads))) : 2
  const startTimeoutMs = Number.isFinite(Number(options.startTimeoutMs)) ? Number(options.startTimeoutMs) : 180_000
  const jobTimeoutMs = Number.isFinite(Number(options.jobTimeoutMs)) ? Number(options.jobTimeoutMs) : 180_000
  const idleTimeoutMs = Number.isFinite(Number(options.idleTimeoutMs)) ? Number(options.idleTimeoutMs) : 300_000
  const envBase = options.env && typeof options.env === 'object' ? options.env : process.env
  const cleanRoots = [modelsRoot, os.tmpdir()]

  const states = new Map()
  const active = new Map() // id -> { abort, promise } for model download/verify tasks
  let worker = null
  let idleTimer = null
  let jobTail = Promise.resolve()
  let disposed = false

  function modelDir(preset) { return path.join(modelsRoot, preset.id) }
  function filePath(preset, file) { return path.join(modelDir(preset), file.name) }

  function publish(id, state) {
    states.set(id, state)
  }

  function inspectPreset(preset) {
    if (!runtimeAvailable) {
      return { phase: 'unavailable', reason: 'runtime-unavailable', ...(states.get(preset.id)?.message ? {} : {}) }
    }
    const dir = modelDir(preset)
    let allSized = true
    const statRows = {}
    for (const file of preset.files) {
      const st = safeStat(path.join(dir, file.name))
      if (!st || !st.isFile() || st.size !== file.bytes) { allSized = false; continue }
      statRows[file.name] = { bytes: st.size, mtimeMs: Math.round(st.mtimeMs) }
    }
    if (!allSized) return { phase: 'unprepared' }
    try {
      const stamp = JSON.parse(fs.readFileSync(path.join(dir, STAMP_FILE), 'utf8'))
      if (stamp && stamp.version === 1 && stamp.fingerprint === catalogFingerprint(preset)) {
        const matches = preset.files.every((file) => {
          const saved = stamp.files && stamp.files[file.name]
          const current = statRows[file.name]
          return saved && current && saved.bytes === current.bytes && saved.mtimeMs === current.mtimeMs
        })
        if (matches) return { phase: 'standby' }
      }
    } catch { /* missing/invalid stamp: files still need hash verification in prepare */ }
    return { phase: 'unprepared' }
  }

  function resetAll() {
    for (const preset of presets) {
      if (states.get(preset.id)?.phase === 'ready' || states.get(preset.id)?.phase === 'waking' || states.get(preset.id)?.phase === 'loading') continue
      publish(preset.id, inspectPreset(preset))
    }
  }
  resetAll()

  function providerSnapshot(preset) {
    const st = states.get(preset.id) || { phase: 'unprepared' }
    return {
      id: preset.id,
      name: preset.name,
      location: preset.location,
      languages: [...preset.languages],
      chunkSeconds: preset.chunkSeconds,
      sizeBytes: preset.sizeBytes,
      displaySize: preset.displaySize,
      family: preset.family,
      protocol: preset.protocol,
      source: 'zhiku',
      requiresApiKey: false,
      note: preset.note,
      preparation: { ...st },
    }
  }

  function listProviders() {
    return presets.map(providerSnapshot)
  }

  async function writeStamp(preset) {
    const files = {}
    for (const file of preset.files) {
      const st = safeStat(filePath(preset, file))
      if (!st) throw new SpeechModelError('ASR_MODEL_FILES_MISSING', '模型文件不完整')
      files[file.name] = { bytes: st.size, mtimeMs: Math.round(st.mtimeMs) }
    }
    const stampPath = path.join(modelDir(preset), STAMP_FILE)
    const tmp = `${stampPath}.${process.pid}.tmp`
    const text = JSON.stringify({ version: 1, fingerprint: catalogFingerprint(preset), files })
    try {
      await fsp.writeFile(tmp, text, 'utf8')
      await fsp.rename(tmp, stampPath)
    } catch {
      try { await fsp.unlink(tmp) } catch {}
      // Stamp is an optimization only; verified files remain usable in this run.
    }
  }

  function throwIfAborted(signal) {
    if (signal?.aborted) throw new SpeechModelError('ASR_PREPARE_CANCELLED', '已取消')
  }

  async function checkFreeSpace(preset, missingBytes, signal) {
    if (missingBytes <= 0) return
    try {
      await fsp.mkdir(modelsRoot, { recursive: true })
      const stats = await statfsImpl(modelsRoot)
      const free = Number(stats.bavail) * Number(stats.bsize)
      if (Number.isFinite(free) && free > 0 && free < missingBytes) {
        throw new SpeechModelError('ASR_INSUFFICIENT_DISK', `磁盘空间不足：需要约 ${Math.ceil(missingBytes / 1048576)} MB，可用约 ${Math.floor(free / 1048576)} MB`)
      }
    } catch (cause) {
      if (cause instanceof SpeechModelError) throw cause
      // statfs unavailable (old OS / exotic filesystem): proceed, never claim checked.
    }
    throwIfAborted(signal)
  }

  async function downloadOne(preset, file, state, verifiedBytes, signal, touchProgress) {
    const dir = modelDir(preset)
    const target = filePath(preset, file)
    const partPath = `${target}.part`
    let lastError = null
    for (const origin of origins) {
      throwIfAborted(signal)
      const url = speechModelFileUrl(preset, file, origin)
      let handle = null
      try {
        if (typeof fetchImpl !== 'function') throw new Error('下载组件不可用')
        const response = await fetchImpl(url, { signal, redirect: 'error' })
        if (!response || !response.ok) {
          const status = response && Number.isFinite(Number(response.status)) ? Number(response.status) : 0
          throw new Error(status ? `HTTP ${status}` : '下载请求失败')
        }
        try { await fsp.unlink(partPath) } catch {}
        handle = await fsp.open(partPath, 'w')
        const hash = createHash('sha256')
        let got = 0
        try {
          if (!response.body) throw new Error('响应没有正文')
          for await (const raw of response.body) {
            throwIfAborted(signal)
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
            got += chunk.length
            if (got > file.bytes) throw new Error('下载内容超过声明大小')
            hash.update(chunk)
            await handle.write(chunk)
            touchProgress(verifiedBytes + got)
          }
        } finally {
          try { await handle.close() } catch {}
          handle = null
        }
        throwIfAborted(signal)
        if (got !== file.bytes) throw new Error(`大小不符（期望 ${file.bytes} B，实际 ${got} B）`)
        const digest = hash.digest('hex')
        if (digest !== file.sha256) throw new Error('SHA-256 校验不符')
        await fsp.rename(partPath, target)
        return
      } catch (cause) {
        lastError = cause
        try { await handle?.close() } catch {}
        try { await fsp.unlink(partPath) } catch {}
        if (signal?.aborted || cause?.code === 'ASR_PREPARE_CANCELLED') throw cause
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`dsh-zhiku: speech download failed (${preset.id}/${file.name}) from ${origin}: ${sanitizeMessage(cause)}`)
        }
      }
    }
    throw new SpeechModelError(
      'ASR_MODEL_DOWNLOAD_FAILED',
      `下载「${preset.name}」的 ${file.name} 失败：${sanitizeMessage(lastError || '未知错误')}`,
      { resource: file.name },
    )
  }

  async function prepareFiles(preset, signal) {
    const dir = modelDir(preset)
    await fsp.mkdir(dir, { recursive: true })
    const startedAt = now()
    publish(preset.id, { phase: 'checking', step: 'verify', startedAt, totalBytes: preset.sizeBytes, completedBytes: 0 })
    throwIfAborted(signal)
    const missing = []
    let verifiedBytes = 0
    for (const file of preset.files) {
      throwIfAborted(signal)
      const target = filePath(preset, file)
      const st = safeStat(target)
      if (st && st.isFile() && st.size === file.bytes) {
        let hash = ''
        try { hash = await sha256File(target, signal) } catch (cause) { if (cause?.code === 'ASR_PREPARE_CANCELLED') throw cause; hash = '' }
        if (hash === file.sha256) { verifiedBytes += file.bytes; continue }
      }
      try { await fsp.unlink(target) } catch {}
      missing.push(file)
    }
    if (missing.length === 0) {
      publish(preset.id, { phase: 'standby', totalBytes: preset.sizeBytes, completedBytes: preset.sizeBytes })
      await writeStamp(preset)
      return
    }
    const missingBytes = missing.reduce((sum, file) => sum + file.bytes, 0)
    await checkFreeSpace(preset, missingBytes, signal)
    let lastPublishAt = 0
    let currentCompleted = verifiedBytes
    let currentResource = missing[0].name
    const publishProgress = (force = false) => {
      const t = now()
      if (!force && t - lastPublishAt < DOWNLOAD_PROGRESS_INTERVAL_MS) return
      lastPublishAt = t
      publish(preset.id, {
        phase: 'downloading', startedAt, resource: currentResource,
        completedBytes: Math.min(preset.sizeBytes, Math.max(0, currentCompleted)),
        totalBytes: preset.sizeBytes,
      })
    }
    const touchProgress = (bytes) => {
      currentCompleted = bytes
      publishProgress(false)
    }
    for (const file of missing) {
      throwIfAborted(signal)
      currentResource = file.name
      const finalizeProgress = (bytes) => { currentCompleted = bytes; publishProgress(false) }
      // Publish the current file name immediately; touchProgress only updates bytes.
      publish(preset.id, {
        phase: 'downloading', startedAt, resource: file.name,
        completedBytes: Math.min(preset.sizeBytes, Math.max(0, currentCompleted)), totalBytes: preset.sizeBytes,
      })
      await downloadOne(preset, file, states.get(preset.id), verifiedBytes, signal, finalizeProgress)
      verifiedBytes += file.bytes
      currentCompleted = verifiedBytes
      publish(preset.id, {
        phase: 'downloading', startedAt,
        resource: nextMissingName(preset, missing, file) || file.name,
        completedBytes: Math.min(preset.sizeBytes, verifiedBytes), totalBytes: preset.sizeBytes,
      })
    }
    await writeStamp(preset)
    publish(preset.id, { phase: 'standby', totalBytes: preset.sizeBytes, completedBytes: preset.sizeBytes, finishedAt: now() })
  }

  function nextMissingName(preset, missing, doneFile) {
    const index = missing.indexOf(doneFile)
    return index >= 0 && index + 1 < missing.length ? missing[index + 1].name : null
  }

  function warm(id) {
    const preset = presetById.get(id)
    if (!preset) throw new SpeechModelError('ASR_PROVIDER_UNKNOWN', '未知的本地模型')
    const st = states.get(id)
    if (!st || st.phase === 'unavailable') {
      throw new SpeechModelError('ASR_RUNTIME_UNAVAILABLE', '当前环境没有可用的本地推理运行时')
    }
    return startWorkerFor(preset).then(() => {
      publish(id, { phase: 'ready', totalBytes: preset.sizeBytes, completedBytes: preset.sizeBytes })
      return true
    }).catch((cause) => {
      if (worker?.providerId === id) stopWorker('intentional')
      publish(id, { phase: 'failed', message: sanitizeMessage(cause, cleanRoots), totalBytes: preset.sizeBytes })
      throw cause
    })
  }

  function prepare(id, prepareOptions) {
    const preset = presetById.get(id)
    if (!preset) throw new SpeechModelError('ASR_PROVIDER_NOT_FOUND', '没有这个本地语音模型')
    if (!runtimeAvailable) throw new SpeechModelError('ASR_RUNTIME_UNAVAILABLE', '当前环境没有可用的本地推理运行时')
    if (disposed) throw new SpeechModelError('SPEECH_DISPOSED', '语音模块已停止')
    const st = states.get(id)
    if (st && ['downloading', 'checking', 'waking', 'loading', 'cancelling'].includes(st.phase)) return
    // A stamped/standby or ready model just needs a worker warm-up.
    const inspected = inspectPreset(preset)
    if (st && st.phase === 'ready' && worker?.providerId === id && worker.ready) return
    if (inspected.phase === 'standby' || (st && st.phase === 'ready')) {
      const current = states.get(id)
      if (current && current.phase === 'ready') return
      if (current && current.phase === 'standby' && worker?.providerId === id && worker.ready) return
      // Mark waking synchronously so a second click does not spawn another worker.
      publish(id, { phase: 'waking', startedAt: now() })
      void warm(id).catch(() => {})
      return
    }
    for (const [otherId, task] of active) {
      if (otherId !== id && task && !task.settled) {
        throw new SpeechModelError('SPEECH_PREPARE_BUSY', '另一个本地模型正在下载，请先取消或等待完成', { activeProviderId: otherId })
      }
    }
    const abort = new AbortController()
    active.set(id, { abort, settled: false })
    publish(id, { phase: 'checking', step: 'check', startedAt: now(), totalBytes: preset.sizeBytes, completedBytes: 0 })
    const task = (async () => {
      try {
        await prepareFiles(preset, abort.signal)
        active.get(id).settled = true
      } catch (cause) {
        active.get(id).settled = true
        if (abort.signal.aborted || cause?.code === 'ASR_PREPARE_CANCELLED') {
          publish(id, { phase: 'cancelled' })
        } else {
          publish(id, {
            phase: 'failed', resource: cause?.resource,
            message: sanitizeMessage(cause, cleanRoots),
            totalBytes: preset.sizeBytes,
          })
          if (logger && typeof logger.warn === 'function') {
            logger.warn(`dsh-zhiku: speech model prepare failed (${id}): ${sanitizeMessage(cause, cleanRoots)}`)
          }
        }
      } finally {
        const entry = active.get(id)
        if (entry && entry.abort === abort) active.delete(id)
      }
    })()
    active.get(id).promise = task
  }

  async function cancel(id) {
    const preset = presetById.get(id)
    if (!preset) throw new SpeechModelError('ASR_PROVIDER_NOT_FOUND', '没有这个本地语音模型')
    const task = active.get(id)
    if (task) {
      task.abort.abort(new Error('cancelled'))
      try { await task.promise } catch {}
      return true
    }
    if (worker && worker.providerId === id) {
      const phase = states.get(id)?.phase
      if (phase === 'waking' || phase === 'loading') {
        stopWorker('intentional')
        publish(id, { phase: 'standby' })
        return true
      }
    }
    return false
  }

  async function removeModel(id) {
    const preset = presetById.get(id)
    if (!preset) throw new SpeechModelError('ASR_PROVIDER_UNKNOWN', '未知的本地模型')
    await cancel(id)
    if (worker && worker.providerId === id) stopWorker('intentional')
    try { await fsp.rm(modelDir(preset), { recursive: true, force: true }) } catch (cause) {
      throw new SpeechModelError('ASR_MODEL_REMOVE_FAILED', `移除模型失败：${sanitizeMessage(cause)}`)
    }
    publish(id, inspectPreset(preset))
    return true
  }

  // ---------------------------------------------------------------------
  // Worker process management
  // ---------------------------------------------------------------------
  function clearIdleTimer() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
  }

  function scheduleIdle() {
    clearIdleTimer()
    if (!worker || idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (!worker) return
      if (worker.pending.size > 0) return
      const id = worker.providerId
      stopWorker('intentional')
      if (states.get(id)?.phase === 'ready') publish(id, { phase: 'standby' })
    }, idleTimeoutMs)
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  function stopWorker() {
    clearIdleTimer()
    const current = worker
    worker = null
    if (!current) return
    current.intentional = true
    try { current.child.kill() } catch {}
    for (const [, pending] of current.pending) {
      pending.reject(new SpeechModelError('ASR_WORKER_STOPPED', '本地推理进程已停止'))
    }
    current.pending.clear()
    if (current.readyReject) {
      try { current.readyReject(new SpeechModelError('ASR_WORKER_STOPPED', '本地推理进程已停止')) } catch {}
    }
  }

  function startWorkerFor(preset) {
    if (worker && worker.providerId === preset.id && worker.ready) return Promise.resolve(worker)
    if (worker && worker.providerId === preset.id && worker.readyPromise) return worker.readyPromise
    if (worker) {
      const prevId = worker.providerId
      stopWorker('intentional')
      if (states.get(prevId)?.phase === 'ready' || states.get(prevId)?.phase === 'waking') publish(prevId, { phase: 'standby' })
    }
    const config = {
      presetId: preset.id,
      family: preset.family,
      threads,
      files: Object.fromEntries(preset.files.map((file) => [file.role, filePath(preset, file)])),
    }
    let child
    try {
      child = spawnFn(process.execPath, [workerPath, JSON.stringify(config)], {
        env: { ...envBase, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (cause) {
      return Promise.reject(new SpeechModelError('ASR_WORKER_START_FAILED', `启动本地推理进程失败：${sanitizeMessage(cause, cleanRoots)}`))
    }
    const w = {
      child, providerId: preset.id, ready: false, intentional: false,
      pending: new Map(), nextId: 1, buffer: '', stderr: '',
      readyPromise: null, readyResolve: null, readyReject: null,
    }
    worker = w
    const cleanup = () => {
      if (worker === w) worker = null
      clearIdleTimer()
      for (const [, pending] of w.pending) pending.reject(new SpeechModelError('ASR_WORKER_EXITED', '本地推理进程已退出'))
      w.pending.clear()
    }
    w.readyPromise = new Promise((resolve, reject) => {
      w.readyResolve = resolve
      w.readyReject = reject
      const timer = setTimeout(() => {
        try { reject(new SpeechModelError('ASR_WORKER_START_TIMEOUT', '本地推理进程启动超时')) } catch {}
        if (worker === w) stopWorker('intentional')
      }, startTimeoutMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
      w.readyTimer = timer
    })
    // Consume rejections that happen after callers stopped awaiting.
    w.readyPromise.catch(() => {})
    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8')
    if (child.stderr && typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      w.buffer += String(chunk)
      let newline = w.buffer.indexOf('\n')
      while (newline >= 0) {
        const line = w.buffer.slice(0, newline).trim()
        w.buffer = w.buffer.slice(newline + 1)
        newline = w.buffer.indexOf('\n')
        if (!line || line[0] !== '{') continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.type === 'ready') {
          w.ready = true
          if (w.readyTimer) { clearTimeout(w.readyTimer); w.readyTimer = null }
          try { w.readyResolve?.(w) } catch {}
        } else if (message.type === 'result') {
          const pending = w.pending.get(message.id)
          if (!pending) continue
          w.pending.delete(message.id)
          if (message.ok === true && typeof message.text === 'string') pending.resolve(message)
          else pending.reject(new SpeechModelError('ASR_TRANSCRIBE_FAILED', sanitizeMessage(message.message || '本地语音识别失败', cleanRoots)))
        }
      }
    })
    child.stderr?.on('data', (chunk) => {
      w.stderr = (w.stderr + String(chunk)).slice(-4000)
    })
    child.on?.('error', (cause) => {
      if (w.readyTimer) { clearTimeout(w.readyTimer); w.readyTimer = null }
      try { w.readyReject?.(new SpeechModelError('ASR_WORKER_START_FAILED', sanitizeMessage(cause, cleanRoots))) } catch {}
      cleanup()
    })
    child.on?.('exit', (code, signal) => {
      if (w.readyTimer) { clearTimeout(w.readyTimer); w.readyTimer = null }
      if (!w.ready) {
        const detail = sanitizeMessage(w.stderr || `退出码 ${code ?? signal ?? '未知'}`, cleanRoots)
        try { w.readyReject?.(new SpeechModelError('ASR_WORKER_START_FAILED', `本地推理进程启动失败：${detail}`)) } catch {}
      }
      if (worker === w) {
        const state = states.get(w.providerId)
        if (!w.intentional && state && (state.phase === 'ready' || state.phase === 'waking')) {
          publish(w.providerId, { phase: 'failed', message: sanitizeMessage(w.stderr || '本地推理进程意外退出', cleanRoots) })
        }
        cleanup()
      }
    })
    return w.readyPromise
  }

  async function runJob(preset, audio, language, signal) {
    if (disposed) throw new SpeechModelError('SPEECH_DISPOSED', '语音模块已停止')
    if (signal?.aborted) throw new SpeechModelError('ASR_ABORTED', '转写已取消')
    const st = states.get(preset.id)
    if (!st || !['standby', 'ready', 'waking'].includes(st.phase)) {
      throw new SpeechModelError('ASR_PROVIDER_NOT_READY', '本地模型尚未准备好')
    }
    clearIdleTimer()
    if (st.phase !== 'ready' || !worker || worker.providerId !== preset.id || !worker.ready) {
      publish(preset.id, { phase: 'waking', startedAt: now(), totalBytes: preset.sizeBytes, completedBytes: preset.sizeBytes })
    }
    let w
    try {
      w = await startWorkerFor(preset)
    } catch (cause) {
      if (states.get(preset.id)?.phase === 'waking') {
        publish(preset.id, { phase: 'failed', message: sanitizeMessage(cause, cleanRoots), totalBytes: preset.sizeBytes })
      }
      throw cause
    }
    if (signal?.aborted) {
      stopWorker('intentional')
      publish(preset.id, { phase: 'standby' })
      throw new SpeechModelError('ASR_ABORTED', '转写已取消')
    }
    publish(preset.id, { phase: 'ready', totalBytes: preset.sizeBytes, completedBytes: preset.sizeBytes })
    let tmpDir = null
    try {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-zhiku-asr-chunk-'))
      const wavPath = path.join(tmpDir, 'chunk.wav')
      await fsp.writeFile(wavPath, Buffer.from(audio))
      const id = w.nextId++
      const result = await new Promise((resolve, reject) => {
        let settled = false
        const finish = (fn, value) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          fn(value)
        }
        const timer = setTimeout(() => {
          finish(reject, new SpeechModelError('ASR_TRANSCRIBE_TIMEOUT', '本地语音识别超时'))
          if (worker === w) { stopWorker('intentional'); publish(preset.id, { phase: 'standby' }) }
        }, jobTimeoutMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
        const onAbort = () => {
          finish(reject, new SpeechModelError('ASR_ABORTED', '转写已取消'))
          if (worker === w) { stopWorker('intentional'); publish(preset.id, { phase: 'standby' }) }
        }
        signal?.addEventListener?.('abort', onAbort, { once: true })
        w.pending.set(id, {
          resolve: (message) => finish(resolve, message),
          reject: (cause) => finish(reject, cause),
        })
        try {
          w.child.stdin.write(`${JSON.stringify({ type: 'transcribe', id, wavPath, language: language || 'auto' })}\n`)
        } catch (cause) {
          w.pending.delete(id)
          finish(reject, new SpeechModelError('ASR_WORKER_WRITE_FAILED', sanitizeMessage(cause, cleanRoots)))
        }
      })
      const started = now()
      return {
        text: typeof result.text === 'string' ? result.text : '',
        audioSeconds: undefined,
        inferenceSeconds: Number.isFinite(Number(result.inferenceSeconds)) ? Number(result.inferenceSeconds) : 0,
        finishedAt: started,
      }
    } finally {
      if (tmpDir) { try { await fsp.rm(tmpDir, { recursive: true, force: true }) } catch {} }
      scheduleIdle()
    }
  }

  function transcribe(options = {}) {
    const { providerId, audio, language, signal } = options
    const preset = presetById.get(providerId)
    if (!preset) return Promise.reject(new SpeechModelError('ASR_PROVIDER_NOT_FOUND', '没有这个本地语音模型'))
    if (disposed) return Promise.reject(new SpeechModelError('SPEECH_DISPOSED', '语音模块已停止'))
    const job = jobTail.then(async () => {
      if (signal?.aborted) throw new SpeechModelError('ASR_ABORTED', '转写已取消')
      return await runJob(preset, audio, language, signal)
    })
    jobTail = job.then(() => undefined, () => undefined)
    return job
  }

  function providerState(id) {
    return states.get(id) || null
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    const tasks = []
    for (const [, task] of active) {
      try { task.abort.abort(new Error('disposed')) } catch {}
      tasks.push(task.promise)
    }
    stopWorker('intentional')
    try { await Promise.allSettled(tasks) } catch {}
    try { await jobTail } catch {}
  }

  return {
    runtimeAvailable,
    listProviders,
    providerSnapshot,
    providerState,
    prepare,
    cancel,
    removeModel,
    transcribe,
    dispose,
    recheck() { resetAll(); return listProviders() },
    _paths: { modelsRoot, modelDir },
  }
}
