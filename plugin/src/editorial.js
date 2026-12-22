/**
 * Editorial settings, scoring rules, host model access and structured-output
 * helpers for the optional "assess before noting" / multi-source pipeline.
 *
 * Nothing here owns an API key: model calls go through the DSH host's already
 * configured LLM service and default model selection.
 */

export const EDITORIAL_POLICY_VERSION = 1
export const ASSESSMENT_THRESHOLD = 60
export const ASSESSMENT_THRESHOLD_MIN = 0
export const ASSESSMENT_THRESHOLD_MAX = 100
export const EDITORIAL_TIERS = Object.freeze(['basic', 'community', 'web'])
export const EDITORIAL_DIMENSIONS = Object.freeze([
  { key: 'substance', label: '内容实质与深度', weight: 30 },
  { key: 'reuse', label: '可复用价值', weight: 25 },
  { key: 'evidence', label: '论据质量', weight: 20 },
  { key: 'novelty', label: '稀缺、时效与非重复', weight: 15 },
  { key: 'fit', label: '与当前请求的匹配度', weight: 10 },
])

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const OWN_ASSESSMENT_KEYS = new Set(['enabled', 'threshold'])
const OWN_SYNTHESIS_KEYS = new Set(['enabled', 'tier'])

export function normaliseThreshold(value, fallback = ASSESSMENT_THRESHOLD) {
  return Number.isInteger(value) && value >= ASSESSMENT_THRESHOLD_MIN && value <= ASSESSMENT_THRESHOLD_MAX
    ? value
    : fallback
}

/** Merge a validated editorial patch without losing the sibling settings. */
export function mergeEditorialConfig(base, patch) {
  const source = isPlainObject(base) ? base : {}
  const next = isPlainObject(patch) ? patch : {}
  const merged = { ...source }
  if (isPlainObject(next.assessment)) {
    merged.assessment = { ...(isPlainObject(source.assessment) ? source.assessment : {}), ...next.assessment }
  }
  if (isPlainObject(next.synthesis)) {
    merged.synthesis = { ...(isPlainObject(source.synthesis) ? source.synthesis : {}), ...next.synthesis }
  }
  return merged
}

/** Normalised settings. Missing or damaged config falls back to the 0.12 defaults. */
export function editorialSettingsOf(config = {}) {
  const raw = isPlainObject(config?.editorial) ? config.editorial : {}
  const assessment = isPlainObject(raw.assessment) ? raw.assessment : {}
  const synthesis = isPlainObject(raw.synthesis) ? raw.synthesis : {}
  return {
    assessment: {
      enabled: assessment.enabled !== false,
      threshold: normaliseThreshold(assessment.threshold),
    },
    synthesis: {
      enabled: synthesis.enabled !== false,
      tier: EDITORIAL_TIERS.includes(synthesis.tier) ? synthesis.tier : 'basic',
    },
  }
}

/** Validate one set_settings editorial payload. */
export function validateEditorialPatch(value) {
  if (!isPlainObject(value)) {
    return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: 'editorial 必须是对象' }
  }
  const unknown = Object.keys(value).filter((key) => key !== 'assessment' && key !== 'synthesis')
  if (unknown.length > 0) {
    return {
      ok: false,
      code: 'INVALID_EDITORIAL_SETTINGS',
      message: '不支持的判断与信源设置：' + unknown.join(', '),
    }
  }
  const patch = {}
  if (value.assessment !== undefined) {
    if (!isPlainObject(value.assessment)) {
      return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: 'editorial.assessment 必须是对象' }
    }
    const bad = Object.keys(value.assessment).filter((key) => !OWN_ASSESSMENT_KEYS.has(key))
    if (bad.length > 0) {
      return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: '不支持的判断设置：' + bad.join(', ') }
    }
    if (value.assessment.enabled === undefined && value.assessment.threshold === undefined) {
      return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: 'editorial.assessment 没有可保存的设置' }
    }
    const checkedAssessment = {}
    if (value.assessment.enabled !== undefined) {
      if (typeof value.assessment.enabled !== 'boolean') {
        return { ok: false, code: 'INVALID_EDITORIAL_ASSESSMENT', message: 'editorial.assessment.enabled 必须是布尔值' }
      }
      checkedAssessment.enabled = value.assessment.enabled
    }
    if (value.assessment.threshold !== undefined) {
      if (!Number.isInteger(value.assessment.threshold) || value.assessment.threshold < ASSESSMENT_THRESHOLD_MIN || value.assessment.threshold > ASSESSMENT_THRESHOLD_MAX) {
        return { ok: false, code: 'INVALID_EDITORIAL_THRESHOLD', message: 'editorial.assessment.threshold 必须是 0–100 的整数' }
      }
      checkedAssessment.threshold = value.assessment.threshold
    }
    patch.assessment = checkedAssessment
  }
  if (value.synthesis !== undefined) {
    if (!isPlainObject(value.synthesis)) {
      return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: 'editorial.synthesis 必须是对象' }
    }
    const bad = Object.keys(value.synthesis).filter((key) => !OWN_SYNTHESIS_KEYS.has(key))
    if (bad.length > 0) {
      return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: '不支持的多信源设置：' + bad.join(', ') }
    }
    const synth = {}
    if (value.synthesis.enabled !== undefined) {
      if (typeof value.synthesis.enabled !== 'boolean') {
        return { ok: false, code: 'INVALID_EDITORIAL_SYNTHESIS', message: 'editorial.synthesis.enabled 必须是布尔值' }
      }
      synth.enabled = value.synthesis.enabled
    }
    if (value.synthesis.tier !== undefined) {
      if (!EDITORIAL_TIERS.includes(value.synthesis.tier)) {
        return {
          ok: false,
          code: 'INVALID_EDITORIAL_TIER',
          message: 'editorial.synthesis.tier 只接受 basic / community / web',
        }
      }
      synth.tier = value.synthesis.tier
    }
    if (Object.keys(synth).length === 0) {
      return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: 'editorial.synthesis 没有可保存的设置' }
    }
    patch.synthesis = synth
  }
  if (!patch.assessment && !patch.synthesis) {
    return { ok: false, code: 'INVALID_EDITORIAL_SETTINGS', message: 'editorial 没有可保存的设置' }
  }
  return { ok: true, patch }
}

/** Any new-pipeline switch on means the old caller-writes-two-step path is bypassed. */
export function editorialSettingsActive(settings) {
  return settings?.assessment?.enabled === true || settings?.synthesis?.enabled === true
}

/** Which inputs may feed assessment and writing. Disabled synthesis means basic only. */
export function editorialTierOf(settings) {
  return settings?.synthesis?.enabled === true && EDITORIAL_TIERS.includes(settings?.synthesis?.tier)
    ? settings.synthesis.tier
    : 'basic'
}

function routeSelection(selector) {
  try {
    const selected = typeof selector?.currentSelection === 'function' ? selector.currentSelection() : null
    if (!isPlainObject(selected)) return null
    const provider = typeof selected.provider === 'string' ? selected.provider.trim() : ''
    const model = typeof selected.model === 'string' ? selected.model.trim() : ''
    if (!provider || !model) return null
    return {
      provider,
      model,
      ...(typeof selected.reasoningEffort === 'string' && selected.reasoningEffort
        ? { reasoningEffort: selected.reasoningEffort }
        : {}),
    }
  } catch {
    return null
  }
}

/**
 * Capability question, not just "an object exists". Safe to expose to the
 * settings UI; contains no credentials.
 */
export function editorialCapabilities(ctx = {}, options = {}) {
  const llm = ctx?.llm
  const selection = routeSelection(ctx?.agentDefaultModel)
  const modelAvailable = Boolean(llm && typeof llm.stream === 'function' && selection)
  return {
    model: {
      available: modelAvailable,
      provider: selection?.provider ?? null,
      model: selection?.model ?? null,
    },
    web: {
      available: modelAvailable,
      mode: 'model-builtin',
    },
    policyVersion: EDITORIAL_POLICY_VERSION,
    threshold: normaliseThreshold(options?.threshold),
  }
}

/** Text-only, tool-less call on the host's configured default model. */
export async function callEditorialModel(ctx, { system, prompt, maxTokens = 4096, timeoutMs = 180000, reasoningEffort } = {}) {
  const llm = ctx?.llm
  const selection = routeSelection(ctx?.agentDefaultModel)
  if (!llm || typeof llm.stream !== 'function' || !selection) {
    return {
      ok: false,
      code: 'EDITORIAL_MODEL_UNAVAILABLE',
      message: '当前宿主没有可用的默认模型调用服务，无法让 DeepSeek 判断或写作。',
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 180000))
  const pieces = []
  let finish = null
  let usage = null
  try {
    const stream = llm.stream({
      ...selection,
      // Assessment may use the host's selected effort, but a long synthesis
      // must not let a `max` reasoning budget consume the whole output cap.
      ...(typeof reasoningEffort === 'string' && reasoningEffort ? { reasoningEffort } : {}),
      ...(typeof system === 'string' && system ? { system } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }] }],
      maxTokens,
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') pieces.push(chunk.text)
      else if (chunk.type === 'usage' && isPlainObject(chunk.usage)) usage = chunk.usage
      else if (chunk.type === 'finish') finish = chunk.reason ?? null
    }
  } catch (cause) {
    clearTimeout(timer)
    return {
      ok: false,
      code: controller.signal.aborted ? 'EDITORIAL_MODEL_TIMEOUT' : 'EDITORIAL_MODEL_FAILED',
      message: 'DeepSeek 模型调用失败：' + String(cause?.message ?? cause),
      provider: selection.provider,
      model: selection.model,
    }
  } finally {
    clearTimeout(timer)
  }
  const base = { provider: selection.provider, model: selection.model, usage }
  if (finish?.kind === 'error') {
    const failure = finish.failure ?? null
    let detail = ''
    if (failure && typeof failure === 'object') {
      detail = String(failure.message || failure.code || failure.type || '').trim()
      if (!detail) {
        try { detail = JSON.stringify(failure).slice(0, 300) } catch { detail = '' }
      }
    } else if (typeof failure === 'string') {
      detail = failure.slice(0, 300)
    }
    return {
      ok: false,
      code: 'EDITORIAL_MODEL_FAILED',
      message: 'DeepSeek 模型调用失败' + (detail ? '：' + detail : '。'),
      failure,
      ...base,
    }
  }
  if (finish?.kind === 'aborted') {
    return {
      ok: false,
      code: controller.signal.aborted ? 'EDITORIAL_MODEL_TIMEOUT' : 'EDITORIAL_MODEL_ABORTED',
      message: controller.signal.aborted ? 'DeepSeek 模型调用超时。' : 'DeepSeek 模型调用被中止。',
      ...base,
    }
  }
  if (finish?.kind === 'max-tokens') {
    return {
      ok: false,
      code: 'EDITORIAL_MODEL_TRUNCATED',
      message: 'DeepSeek 输出达到上限，结果不完整。',
      ...base,
    }
  }
  const text = pieces.join('')
  if (!text.trim()) {
    return { ok: false, code: 'EDITORIAL_MODEL_EMPTY', message: 'DeepSeek 没有返回可用文本。', ...base }
  }
  return { ok: true, text, provider: selection.provider, model: selection.model, usage }
}

/** Extract exactly one JSON object from a model reply. */
export function parseEditorialJson(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, code: 'EDITORIAL_JSON_EMPTY', message: '模型输出为空。' }
  }
  const raw = text.trim()
  const candidates = []
  const fence = raw.match(/^\`\`\`(?:json)?\s*([\s\S]*?)\`\`\`$/i)
  if (fence) candidates.push(fence[1].trim())
  candidates.push(raw)
  const first = raw.indexOf('{')
  const last = raw.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1))
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const value = JSON.parse(candidate)
      if (isPlainObject(value)) return { ok: true, value }
    } catch {
      // try the next bounded extraction
    }
  }
  return { ok: false, code: 'EDITORIAL_JSON_INVALID', message: '模型输出不是合法的单个 JSON 对象。' }
}

/** Validate/normalise a model assessment and compute the score server-side. */
export function normaliseAssessment(raw, threshold = ASSESSMENT_THRESHOLD) {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'ASSESSMENT_SHAPE', message: '判断结果必须是 JSON 对象。' }
  }
  const rawScores = isPlainObject(raw.scores) ? raw.scores : null
  if (!rawScores) {
    return { ok: false, code: 'ASSESSMENT_SCORES', message: '判断结果缺少 scores。' }
  }
  const scores = {}
  let total = 0
  for (const dim of EDITORIAL_DIMENSIONS) {
    const value = rawScores[dim.key]
    // Only an explicit finite JSON number is a score. null/''/true would
    // otherwise coerce to 0/1 and silently invent a perfect partial credit.
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > dim.weight) {
      return {
        ok: false,
        code: 'ASSESSMENT_SCORE_RANGE',
        message: 'scores.' + dim.key + ' 必须是 0–' + dim.weight + ' 的数字。',
      }
    }
    const rounded = Math.round(Number(value) * 10) / 10
    scores[dim.key] = rounded
    total += rounded
  }
  total = Math.round(total * 10) / 10
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons
        .filter((row) => typeof row === 'string' && row.trim())
        .map((row) => row.replace(/\s+/g, ' ').trim())
        .slice(0, 6)
    : []
  if (reasons.length === 0) {
    return { ok: false, code: 'ASSESSMENT_REASONS', message: '判断结果至少需要一条理由。' }
  }
  const effectiveThreshold = normaliseThreshold(threshold)
  const verdict = total >= effectiveThreshold ? 'worth' : 'not_worthy'
  return {
    ok: true,
    assessment: {
      score: total,
      threshold: effectiveThreshold,
      verdict,
      scores,
      reasons,
      rubricVersion: EDITORIAL_POLICY_VERSION,
    },
  }
}
