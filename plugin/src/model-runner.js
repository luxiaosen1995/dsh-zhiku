/**
 * Text-only direct model runner and team-mode dispatcher.
 * It never exposes tools to a model: the host receives a single user text block
 * and optional system string, nothing else.
 */
import { editorialTeamCapability, TEAM_UNAVAILABLE_CODE } from './team-runner.js'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function stageNoun(stage) {
  return stage === 'synthesis' ? '成文模型' : '判断模型'
}

function redactSecrets(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
}
function causeMessage(cause) {
  return redactSecrets(String(cause?.message ?? cause ?? '未知错误').replace(/\s+/g, ' ').slice(0, 300))
}

function numericHint(value) {
  // Only finite positive numbers or non-blank numeric strings: reject booleans
  // (Number(true)===1), arrays ([5000]) and objects so they cannot mask hints.
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && value.trim() === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

function statusFrom(cause) {
  const direct = numericHint(cause?.httpStatus ?? cause?.status ?? cause?.statusCode ?? cause?.failure?.status)
  if (direct && direct >= 100 && direct < 600) return direct
  const m = /(?:HTTP\s*|^|\s)(\d{3})(?::|\s|$)/i.exec(String(cause?.message ?? cause ?? ''))
  const n = m ? Number(m[1]) : null
  return n && n >= 400 && n < 600 ? n : null
}

function transportHints(source) {
  const out = {}
  const status = statusFrom(source)
  if (status) out.httpStatus = status
  const code = source?.providerErrorCode ?? source?.failure?.code ?? source?.failure?.type
  if (typeof code === 'string' && code.trim()) out.providerErrorCode = code.trim().slice(0, 80)
  // F2: preserve upstream providerRetryAfterMs as well as retryAfterMs so
  // classifyModelFailure / retryDelayMsForFailure never lose the server hint.
  // Iterate candidates so a garbage value (e.g. providerRetryAfterMs:"soon") does
  // not mask a valid fallback retryAfterMs via `??`.
  const firstNumericHint = (values) => {
    for (const value of values) {
      const parsed = numericHint(value)
      if (parsed !== null) return parsed
    }
    return null
  }
  const retryAfterMs = firstNumericHint([
    source?.providerRetryAfterMs,
    source?.retryAfterMs,
    source?.failure?.providerRetryAfterMs,
    source?.failure?.retryAfterMs,
  ])
  if (retryAfterMs !== null) out.retryAfterMs = retryAfterMs
  else {
    const seconds = firstNumericHint([source?.retryAfter, source?.failure?.retryAfter])
    if (seconds !== null) out.retryAfterMs = seconds * 1000
  }
  const providerRetryAfterMs = firstNumericHint([source?.providerRetryAfterMs, source?.failure?.providerRetryAfterMs])
  if (providerRetryAfterMs !== null) out.providerRetryAfterMs = providerRetryAfterMs
  return out
}

/** A bounded, redacted copy of a structured model failure for caller diagnostics. */
function safeFailure(value, depth = 0) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return redactSecrets(value).slice(0, 300)
  if (depth >= 2) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 8).map((row) => safeFailure(row, depth + 1))
  if (isPlainObject(value)) {
    const out = {}
    // Always keep retry/backoff keys first so the 16-key cap can never drop them.
    const priority = ['providerRetryAfterMs', 'retryAfterMs', 'retryAfter', 'code', 'type', 'status']
    const keys = [...priority.filter((k) => Object.hasOwn(value, k)), ...Object.keys(value).filter((k) => !priority.includes(k))]
    for (const key of keys.slice(0, 24)) out[key] = safeFailure(value[key], depth + 1)
    return out
  }
  return '[unavailable]'
}

/** One tool-less host stream call with an explicit route. */
export async function streamEditorialModel(ctx, {
  route, system, prompt, maxTokens = 4096, timeoutMs = 180000, signal, stage = 'assessment',
} = {}) {
  const llm = ctx?.llm
  const provider = route?.provider
  const model = route?.model
  const base = {
    stage, provider: provider ?? null, model: model ?? null,
    reasoningEffort: typeof route?.reasoningEffort === 'string' ? route.reasoningEffort : null,
  }
  if (!llm || typeof llm.stream !== 'function' || !provider || !model) {
    return { ok: false, code: 'EDITORIAL_MODEL_UNAVAILABLE', message: stageNoun(stage) + '当前不可用：宿主没有返回可用的提供方与模型。', ...base, requestSent: false }
  }
  if (signal?.aborted) return { ok: false, code: 'EDITORIAL_MODEL_ABORTED', message: stageNoun(stage) + '调用已取消。', ...base, requestSent: false }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, Math.max(1, Number(timeoutMs) || 180000))
  const onAbort = () => controller.abort()
  if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  const pieces = []
  let finish = null
  let usage = null
  const request = { provider, model }
  if (typeof route.reasoningEffort === 'string' && route.reasoningEffort) request.reasoningEffort = route.reasoningEffort
  if (typeof system === 'string' && system) request.system = system
  request.messages = [{ role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }] }]
  request.maxTokens = maxTokens
  request.signal = controller.signal
  try {
    const stream = llm.stream(request)
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') pieces.push(chunk.text)
      else if (chunk.type === 'usage' && isPlainObject(chunk.usage)) usage = chunk.usage
      else if (chunk.type === 'finish') finish = chunk.reason ?? null
    }
  } catch (cause) {
    return {
      ok: false,
      code: timedOut ? 'EDITORIAL_MODEL_TIMEOUT' : signal?.aborted ? 'EDITORIAL_MODEL_ABORTED' : 'EDITORIAL_MODEL_FAILED',
      message: stageNoun(stage) + (timedOut ? '调用超时。' : signal?.aborted ? '调用已取消。' : '调用失败：' + causeMessage(cause)),
      ...base, requestSent: true, usage,
      ...transportHints(cause),
    }
  } finally {
    clearTimeout(timer)
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
  }
  const result = { ...base, usage, requestSent: true }
  if (isPlainObject(finish) && finish.kind === 'error') {
    const failure = finish.failure ?? null
    let detail = ''
    if (failure && typeof failure === 'object') {
      detail = redactSecrets(String(failure.message || failure.code || failure.type || '').trim()).slice(0, 300)
      if (!detail) { try { detail = redactSecrets(JSON.stringify(failure).slice(0, 300)) } catch { detail = '' } }
    } else if (typeof failure === 'string') detail = redactSecrets(failure.slice(0, 300))
    return { ok: false, code: 'EDITORIAL_MODEL_FAILED', message: stageNoun(stage) + '调用失败' + (detail ? '：' + detail : '。'), failure: safeFailure(failure), ...result, ...transportHints({ ...failure, failure }) }
  }
  if (isPlainObject(finish) && finish.kind === 'aborted') {
    return {
      ok: false,
      code: timedOut ? 'EDITORIAL_MODEL_TIMEOUT' : 'EDITORIAL_MODEL_ABORTED',
      message: stageNoun(stage) + (timedOut ? '调用超时。' : '调用被中止。'), ...result,
    }
  }
  if (isPlainObject(finish) && finish.kind === 'max-tokens') {
    return { ok: false, code: 'EDITORIAL_MODEL_TRUNCATED', message: stageNoun(stage) + '输出达到上限，结果不完整。', ...result }
  }
  const text = pieces.join('')
  if (!text.trim()) return { ok: false, code: 'EDITORIAL_MODEL_EMPTY', message: stageNoun(stage) + '没有返回可用文本。', ...result }
  return { ok: true, text, ...result }
}

/**
 * Execute one model turn for a stage. Team mode is a separate execution path
 * and is refused explicitly when the host cannot provide an isolated runner.
 */
export async function runEditorialModel(ctx, {
  stage = 'assessment', route, teamCollaboration = false, system, prompt, maxTokens = 4096, timeoutMs = 180000, signal,
} = {}) {
  const base = { stage, provider: route?.provider ?? null, model: route?.model ?? null, reasoningEffort: route?.reasoningEffort ?? null, teamCollaboration: teamCollaboration === true }
  if (teamCollaboration === true) {
    const capability = editorialTeamCapability(ctx)
    return { ok: false, code: TEAM_UNAVAILABLE_CODE, message: capability.message, team: capability, ...base, requestSent: false }
  }
  const result = await streamEditorialModel(ctx, { route, system, prompt, maxTokens, timeoutMs, signal, stage })
  return { ...result, teamCollaboration: false }
}
