/**
 * Speech Hub: one service-shaped facade over the host's ctx.speechToText
 * providers and dsh-zhiku's curated local/cloud presets.
 *
 * Host providers are read-only pass-throughs (SenseVoice cache, DeepSeek cloud
 * auth stay host-owned). Plugin presets are managed here: local downloads /
 * CPU worker via the local engine, cloud calls via API-key presets. The hub
 * never registers anything into the host registry and never writes host config.
 */

import { readSpeechSnapshot } from './speech.js'
import { CLOUD_SPEECH_PRESETS, getSpeechPreset, LOCAL_SPEECH_PRESETS } from './speech-catalog.js'
import { SpeechCloudError, transcribeCloudChunk } from './asr-cloud.js'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeCredential(info) {
  return {
    configured: Boolean(info && info.configured === true),
    source: info && typeof info.source === 'string' && info.source ? info.source : null,
    writable: Boolean(info && info.writable === true),
  }
}

function credentialRefOf(preset) {
  return preset && typeof preset.credentialRef === 'string' ? preset.credentialRef : ''
}

function normalizeApiKey(raw) {
  if (typeof raw !== 'string') throw new SpeechCloudError('INVALID_API_KEY', '请输入 API Key')
  const value = raw.trim()
  if (!value) throw new SpeechCloudError('INVALID_API_KEY', '请输入 API Key')
  if (value.length > 8192) throw new SpeechCloudError('INVALID_API_KEY', 'API Key 过长')
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new SpeechCloudError('INVALID_API_KEY', 'API Key 含有不允许的字符')
  if (value.length < 4) throw new SpeechCloudError('INVALID_API_KEY', 'API Key 格式不正确')
  return value
}

export function createSpeechHub(options = {}) {
  const getHostService = typeof options.hostService === 'function'
    ? options.hostService
    : () => options.hostService
  const localPresets = Array.isArray(options.localPresets) ? options.localPresets : LOCAL_SPEECH_PRESETS
  const cloudPresets = Array.isArray(options.cloudPresets) ? options.cloudPresets : CLOUD_SPEECH_PRESETS
  const localById = new Map(localPresets.map((preset) => [preset.id, preset]))
  const cloudById = new Map(cloudPresets.map((preset) => [preset.id, preset]))
  const localEngine = options.localEngine || null
  const credentials = options.credentials || null
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const logger = options.logger || null

  const cloudStates = new Map()
  const cloudCredentials = new Map()
  for (const preset of cloudPresets) {
    cloudStates.set(preset.id, {
      phase: 'unavailable',
      reason: credentials ? 'api-key-required' : 'credentials-unavailable',
    })
    cloudCredentials.set(preset.id, { configured: false, source: null, writable: Boolean(credentials && typeof credentials.set === 'function') })
  }

  function hostSnapshot() {
    let host = null
    try { host = getHostService() } catch { host = null }
    if (!host) return { available: false, providers: [], selection: null, service: null }
    return { ...readSpeechSnapshot(host), service: host }
  }

  function hostProvidersOf(snapshot) {
    return snapshot.providers.map((provider) => ({
      ...provider,
      source: 'host',
      requiresApiKey: false,
      chunkSeconds: 60,
    }))
  }

  function cloudProviderSnapshot(preset) {
    return {
      id: preset.id,
      name: preset.name,
      location: 'cloud',
      languages: [...preset.languages],
      chunkSeconds: preset.chunkSeconds,
      family: preset.family,
      protocol: preset.protocol,
      vendor: preset.vendor,
      source: 'zhiku',
      requiresApiKey: true,
      note: preset.note,
      credential: { ...(cloudCredentials.get(preset.id) || { configured: false, source: null, writable: false }) },
      preparation: { ...(cloudStates.get(preset.id) || { phase: 'unavailable', reason: 'api-key-required' }) },
    }
  }

  function snapshot() {
    const host = hostSnapshot()
    const providers = [...hostProvidersOf(host)]
    if (localEngine && typeof localEngine.listProviders === 'function') {
      for (const row of localEngine.listProviders() || []) {
        providers.push({
          ...row,
          source: 'zhiku',
          requiresApiKey: false,
          chunkSeconds: row.chunkSeconds || 30,
          preparation: isPlainObject(row.preparation) ? { ...row.preparation } : row.preparation,
        })
      }
    }
    for (const preset of cloudPresets) providers.push(cloudProviderSnapshot(preset))
    return { available: true, providers, selection: host.selection || null }
  }

  function findHostProvider(id) {
    const host = hostSnapshot()
    const row = host.providers.find((provider) => provider.id === id)
    return row ? { host, row } : null
  }

  async function refreshCredential(preset) {
    if (!credentials) {
      cloudCredentials.set(preset.id, { configured: false, source: null, writable: false })
      cloudStates.set(preset.id, { phase: 'unavailable', reason: 'credentials-unavailable' })
      return
    }
    try {
      let info
      if (typeof credentials.describe === 'function') {
        info = await credentials.describe(credentialRefOf(preset))
      } else if (typeof credentials.resolve === 'function') {
        const hit = await credentials.resolve(credentialRefOf(preset))
        const value = typeof hit === 'string' ? hit : (hit && typeof hit.value === 'string' ? hit.value : '')
        info = { configured: Boolean(value && value.trim()), source: value ? 'credentials' : null, writable: typeof credentials.set === 'function' }
      } else {
        info = { configured: false, source: null, writable: false }
      }
      const clean = sanitizeCredential({ ...(isPlainObject(info) ? info : {}), writable: isPlainObject(info) && 'writable' in info ? info.writable : typeof credentials.set === 'function' })
      cloudCredentials.set(preset.id, clean)
      cloudStates.set(preset.id, clean.configured ? { phase: 'ready' } : { phase: 'unavailable', reason: 'api-key-required' })
    } catch (cause) {
      cloudCredentials.set(preset.id, { configured: false, source: null, writable: Boolean(typeof credentials.set === 'function') })
      cloudStates.set(preset.id, { phase: 'failed', message: '无法读取 API Key 状态' })
      if (logger && typeof logger.warn === 'function') logger.warn(`dsh-zhiku: speech credential check failed (${preset.id})`)
    }
  }

  async function refreshCredentials() {
    await Promise.all(cloudPresets.map((preset) => refreshCredential(preset)))
  }

  async function resolveApiKey(preset) {
    if (!credentials || typeof credentials.resolve !== 'function') {
      throw new SpeechCloudError('ASR_API_KEY_REQUIRED', `「${preset.name}」尚未配置 API Key（宿主凭据服务不可用）`)
    }
    let hit
    try {
      hit = await credentials.resolve(credentialRefOf(preset))
    } catch {
      throw new SpeechCloudError('CREDENTIALS_UNAVAILABLE', `无法读取「${preset.name}」的 API Key`)
    }
    const value = typeof hit === 'string' ? hit : (hit && typeof hit.value === 'string' ? hit.value : '')
    if (!value || !value.trim()) throw new SpeechCloudError('ASR_API_KEY_REQUIRED', `「${preset.name}」尚未配置 API Key，请先在设置页填写`)
    return value.trim()
  }

  async function setApiKey(providerId, rawKey) {
    const preset = cloudById.get(providerId)
    if (!preset) {
      if (localById.has(providerId) || findHostProvider(providerId)) throw new SpeechCloudError('ASR_KEY_NOT_SUPPORTED', '这个语音模型不使用插件管理的 API Key')
      throw new SpeechCloudError('ASR_PROVIDER_UNKNOWN', '没有这个云端语音服务')
    }
    if (!credentials || typeof credentials.set !== 'function') {
      throw new SpeechCloudError('CREDENTIALS_UNAVAILABLE', '宿主凭据服务不可用，无法保存 API Key')
    }
    const key = normalizeApiKey(rawKey)
    try {
      await credentials.set(credentialRefOf(preset), key)
    } catch (cause) {
      throw new SpeechCloudError('CREDENTIALS_UNAVAILABLE', '保存 API Key 失败，请检查宿主凭据服务')
    }
    await refreshCredential(preset)
  }

  async function clearApiKey(providerId) {
    const preset = cloudById.get(providerId)
    if (!preset) {
      if (localById.has(providerId) || findHostProvider(providerId)) throw new SpeechCloudError('ASR_KEY_NOT_SUPPORTED', '这个语音模型不使用插件管理的 API Key')
      throw new SpeechCloudError('ASR_PROVIDER_UNKNOWN', '没有这个云端语音服务')
    }
    if (!credentials || typeof credentials.unset !== 'function') {
      throw new SpeechCloudError('CREDENTIALS_UNAVAILABLE', '宿主凭据服务不支持清除 API Key')
    }
    try {
      await credentials.unset(credentialRefOf(preset))
    } catch {
      throw new SpeechCloudError('CREDENTIALS_UNAVAILABLE', '清除 API Key 失败，请检查宿主凭据服务')
    }
    await refreshCredential(preset)
    const after = cloudCredentials.get(preset.id)
    if (after && after.configured) {
      throw new SpeechCloudError('ASR_KEY_STILL_CONFIGURED', '仍检测到该服务的 API Key（可能来自环境变量），未能确认清除')
    }
  }

  function prepare(id, prepareOptions) {
    const hostHit = findHostProvider(id)
    if (hostHit) {
      if (!hostHit.host.service || typeof hostHit.host.service.prepare !== 'function') {
        throw new SpeechCloudError('SPEECH_UNAVAILABLE', '当前宿主未提供语音识别服务')
      }
      return hostHit.host.service.prepare(id, prepareOptions)
    }
    if (localById.has(id)) {
      if (!localEngine) throw new SpeechCloudError('ASR_RUNTIME_UNAVAILABLE', '当前环境没有可用的本地推理运行时')
      return localEngine.prepare(id, prepareOptions)
    }
    if (cloudById.has(id)) {
      // API-key readiness is refreshed by the HTTP action before prepare is called;
      // a synchronous empty check here avoids preparing an unconfigured cloud item.
      const st = cloudStates.get(id)
      if (!st || st.phase !== 'ready') {
        throw new SpeechCloudError('ASR_API_KEY_REQUIRED', '请先为该云端服务填写 API Key')
      }
      return
    }
    throw new SpeechCloudError('ASR_PROVIDER_NOT_FOUND', '没有这个语音识别模型')
  }

  function cancelPreparation(id) {
    const hostHit = findHostProvider(id)
    if (hostHit) {
      if (!hostHit.host.service || typeof hostHit.host.service.cancelPreparation !== 'function') return Promise.resolve()
      return hostHit.host.service.cancelPreparation(id)
    }
    if (localById.has(id)) {
      if (!localEngine) return Promise.resolve(false)
      return localEngine.cancel(id)
    }
    if (cloudById.has(id)) return Promise.resolve(false)
    throw new SpeechCloudError('ASR_PROVIDER_NOT_FOUND', '没有这个语音识别模型')
  }

  function resolve(request) {
    const providerId = request?.providerId
    if (localById.has(providerId)) {
      const preset = localById.get(providerId)
      if (!localEngine) throw new SpeechCloudError('ASR_RUNTIME_UNAVAILABLE', '当前环境没有可用的本地推理运行时')
      const language = preset.languages.includes(request.language) ? request.language : 'auto'
      return { audio: request.audio, language, providerId, __zhiku: { kind: 'local' } }
    }
    if (cloudById.has(providerId)) {
      const preset = cloudById.get(providerId)
      const language = preset.languages.includes(request.language) ? request.language : 'auto'
      return { audio: request.audio, language, providerId, __zhiku: { kind: 'cloud' } }
    }
    const host = hostSnapshot()
    if (host.service && typeof host.service.resolve === 'function') return host.service.resolve(request)
    throw new SpeechCloudError('ASR_PROVIDER_NOT_FOUND', '没有这个语音识别模型')
  }

  async function transcribe(spec, signal) {
    const marker = spec && isPlainObject(spec.__zhiku) ? spec.__zhiku : null
    if (marker && marker.kind === 'local') {
      if (!localEngine) throw new SpeechCloudError('ASR_RUNTIME_UNAVAILABLE', '当前环境没有可用的本地推理运行时')
      return localEngine.transcribe({ providerId: spec.providerId, audio: spec.audio, language: spec.language, signal })
    }
    if (marker && marker.kind === 'cloud') {
      const preset = cloudById.get(spec.providerId)
      if (!preset) throw new SpeechCloudError('ASR_PROVIDER_UNKNOWN', '未知的云端语音服务')
      const apiKey = await resolveApiKey(preset)
      return transcribeCloudChunk({ preset, wav: spec.audio, language: spec.language, apiKey, signal, fetchImpl })
    }
    const host = hostSnapshot()
    if (host.service && typeof host.service.transcribe === 'function') return host.service.transcribe(spec, signal)
    throw new SpeechCloudError('SPEECH_UNAVAILABLE', '宿主语音服务接口不可用')
  }

  async function removeModel(providerId) {
    if (!localById.has(providerId)) {
      if (cloudById.has(providerId) || findHostProvider(providerId)) {
        throw new SpeechCloudError('ASR_PROVIDER_NOT_REMOVABLE', '只能移除插件下载的本地模型，宿主模型与云端服务不能在这里删除')
      }
      throw new SpeechCloudError('ASR_PROVIDER_UNKNOWN', '未知的本地模型')
    }
    if (!localEngine || typeof localEngine.removeModel !== 'function') {
      throw new SpeechCloudError('ASR_RUNTIME_UNAVAILABLE', '当前环境没有可用的本地模型管理')
    }
    await localEngine.removeModel(providerId)
  }

  return {
    snapshot,
    prepare,
    cancelPreparation,
    resolve,
    transcribe,
    refreshCredentials,
    setApiKey,
    clearApiKey,
    removeModel,
    dispose() {
      try { return localEngine && typeof localEngine.dispose === 'function' ? localEngine.dispose() : undefined } catch { return undefined }
    },
    localPresetIds() { return [...localById.keys()] },
    cloudPresetIds() { return [...cloudById.keys()] },
    getPreset: getSpeechPreset,
  }
}
