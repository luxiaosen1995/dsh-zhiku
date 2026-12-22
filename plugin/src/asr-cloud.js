/**
 * Cloud speech adapters for plugin-managed presets. Keys are resolved by the
 * Speech Hub per request and never stored/logged/returned here.
 *
 * Two protocols are supported:
 *  - openai-transcriptions: multipart POST with file + model (+ optional language)
 *  - qwen-chat-audio: OpenAI-compatible chat/completions with Base64 audio
 */

export class SpeechCloudError extends Error {
  constructor(code, message, extra = {}) {
    super(String(message || code))
    this.name = 'SpeechCloudError'
    this.code = code
    Object.assign(this, extra)
  }
}

function scrub(value, apiKey) {
  let text = value instanceof Error ? value.message : String(value ?? '')
  if (apiKey) text = text.split(apiKey).join('***')
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
}

async function readLimitedText(response, limit = 1_000_000) {
  if (typeof response.text === 'function') {
    const text = await response.text()
    return String(text || '').slice(0, limit)
  }
  if (response.body) {
    const chunks = []
    let total = 0
    for await (const raw of response.body) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      total += chunk.length
      if (total > limit) throw new SpeechCloudError('ASR_RESPONSE_TOO_LARGE', '云端语音识别返回内容过大')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  return ''
}

function mapHttpFailure(preset, status, body, apiKey) {
  let code = 'ASR_CLOUD_FAILED'
  if (status === 401 || status === 403) code = 'ASR_API_KEY_INVALID'
  else if (status === 429) code = 'ASR_RATE_LIMITED'
  else if (status === 408 || status === 504) code = 'ASR_TIMEOUT'
  else if (status === 400 || status === 413 || status === 415) code = 'ASR_INVALID_AUDIO'
  else if (status >= 500) code = 'ASR_SERVICE_ERROR'
  let detail = ''
  try {
    const parsed = JSON.parse(body)
    detail = parsed?.error?.message || parsed?.message || parsed?.error?.code || ''
  } catch {
    detail = String(body || '').slice(0, 160)
  }
  detail = scrub(detail, apiKey)
  const label = status === 401 || status === 403
    ? `「${preset.name}」拒绝了 API Key 或当前 Key 无权使用（HTTP ${status}）`
    : `「${preset.name}」转写失败（HTTP ${status}）${detail ? `：${detail}` : ''}`
  return new SpeechCloudError(code, label, { status })
}

async function requestOpenAiTranscriptions({ preset, wav, language, apiKey, signal, fetchImpl }) {
  const form = new FormData()
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav')
  form.append('model', preset.model)
  if (language && language !== 'auto' && Array.isArray(preset.languages) && preset.languages.includes(language)) {
    form.append('language', language)
  }
  const response = await fetchImpl(preset.endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
    signal,
    redirect: 'error',
  })
  const body = await readLimitedText(response)
  if (!response.ok) throw mapHttpFailure(preset, response.status, body, apiKey)
  let parsed
  try { parsed = JSON.parse(body) } catch { throw new SpeechCloudError('ASR_INVALID_RESPONSE', `「${preset.name}」返回的识别结果无法解析`) }
  if (!parsed || typeof parsed.text !== 'string') throw new SpeechCloudError('ASR_INVALID_RESPONSE', `「${preset.name}」返回的识别结果缺少 text`)
  return { text: parsed.text }
}

async function requestQwenChatAudio({ preset, wav, apiKey, signal, fetchImpl }) {
  const dataUrl = `data:audio/wav;base64,${Buffer.from(wav).toString('base64')}`
  if (dataUrl.length > 10 * 1024 * 1024) throw new SpeechCloudError('ASR_AUDIO_TOO_LARGE', `「${preset.name}」单段音频超过服务限制`)
  const requestBody = {
    model: preset.model,
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUrl } }] }],
    stream: false,
    asr_options: { enable_itn: true },
  }
  const response = await fetchImpl(preset.endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(requestBody),
    signal,
    redirect: 'error',
  })
  const body = await readLimitedText(response)
  if (!response.ok) throw mapHttpFailure(preset, response.status, body, apiKey)
  let parsed
  try { parsed = JSON.parse(body) } catch { throw new SpeechCloudError('ASR_INVALID_RESPONSE', `「${preset.name}」返回的识别结果无法解析`) }
  let content = parsed?.choices?.[0]?.message?.content
  if (Array.isArray(content)) content = content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('')
  if (typeof content !== 'string') throw new SpeechCloudError('ASR_INVALID_RESPONSE', `「${preset.name}」返回的识别结果缺少文本`)
  return { text: content.trim() }
}

/**
 * Transcribe one canonical WAV chunk with a plugin cloud preset.
 * Throws SpeechCloudError for HTTP, protocol and response problems.
 */
export async function transcribeCloudChunk(options = {}) {
  const { preset, wav, language = 'auto', apiKey, signal, fetchImpl = globalThis.fetch } = options
  if (!preset || preset.location !== 'cloud' || !preset.protocol) {
    throw new SpeechCloudError('ASR_PROVIDER_UNKNOWN', '未知的云端语音服务')
  }
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new SpeechCloudError('ASR_API_KEY_REQUIRED', `「${preset.name}」尚未配置 API Key`)
  }
  if (typeof fetchImpl !== 'function') throw new SpeechCloudError('ASR_NETWORK_ERROR', '当前环境没有可用的 HTTP 请求组件')
  try {
    if (preset.protocol === 'qwen-chat-audio') return await requestQwenChatAudio({ preset, wav, apiKey, signal, fetchImpl })
    if (preset.protocol === 'openai-transcriptions') return await requestOpenAiTranscriptions({ preset, wav, language, apiKey, signal, fetchImpl })
    throw new SpeechCloudError('ASR_PROTOCOL_UNSUPPORTED', `「${preset.name}」的协议不受支持`)
  } catch (cause) {
    if (cause instanceof SpeechCloudError) throw cause
    if (signal?.aborted || cause?.name === 'AbortError' || cause?.name === 'TimeoutError') {
      throw new SpeechCloudError('ASR_TIMEOUT', `「${preset.name}」请求超时或已取消`)
    }
    throw new SpeechCloudError('ASR_NETWORK_ERROR', `「${preset.name}」网络请求失败：${scrub(cause, apiKey)}`)
  }
}
