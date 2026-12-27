/**
 * Editorial model profiles, prompt configuration, host discovery, route
 * resolution and stable fingerprints. Pure planning code: this module calls
 * host discovery only, never a model or a network endpoint.
 */
import crypto from 'node:crypto'
import {
  ASSESSMENT_THRESHOLD, ASSESSMENT_THRESHOLD_MAX, ASSESSMENT_THRESHOLD_MIN,
  EDITORIAL_DIMENSIONS, EDITORIAL_POLICY_VERSION, EDITORIAL_TIERS,
} from './editorial-schema.js'
import {
  DEFAULT_EDITORIAL_TEMPLATES, STAGE_TEMPLATE_VARIABLES, TEMPLATE_MAX_LENGTH,
  buildEditorialPrompt, inspectEditorialTemplate,
} from './editorial-prompts.js'
import { editorialTeamCapability, TEAM_UNAVAILABLE_CODE } from './team-runner.js'
import { DEFAULT_EDITORIAL_RUNTIME, normalizeEditorialRuntime } from './editorial-selfheal.js'

export const EDITORIAL_STAGES = Object.freeze(['assessment', 'synthesis'])
export const STAGE_DEFAULTS = Object.freeze({
  assessment: Object.freeze({ reasoningEffort: null }),
  synthesis: Object.freeze({ reasoningEffort: null }),
})
export const MAX_MODEL_ID_LENGTH = 256
export const MAX_EFFORT_ID_LENGTH = 64

export const DEFAULT_EDITORIAL_SETTINGS = Object.freeze({
  assessment: Object.freeze({
    enabled: true,
    threshold: ASSESSMENT_THRESHOLD,
    model: Object.freeze({ provider: null, model: null, reasoningEffort: null }),
    teamCollaboration: false,
    prompt: Object.freeze({ system: null, user: null }),
  }),
  synthesis: Object.freeze({
    enabled: true,
    tier: 'basic',
    model: Object.freeze({ provider: null, model: null, reasoningEffort: null }),
    teamCollaboration: false,
    prompt: Object.freeze({ system: null, user: null }),
  }),
  runtime: DEFAULT_EDITORIAL_RUNTIME,
})

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => JSON.parse(JSON.stringify(value))
const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex')

export function normaliseThreshold(value, fallback = ASSESSMENT_THRESHOLD) {
  return Number.isInteger(value) && value >= ASSESSMENT_THRESHOLD_MIN && value <= ASSESSMENT_THRESHOLD_MAX
    ? value : fallback
}

function idOrNull(value, max = MAX_MODEL_ID_LENGTH) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text && text.length <= max ? text : null
}

function effortOr(value, fallback) {
  if (value === null) return null
  return idOrNull(value, MAX_EFFORT_ID_LENGTH) ?? fallback
}

function promptOr(value, stage, key) {
  if (typeof value !== 'string' || !value.trim() || value.length > TEMPLATE_MAX_LENGTH) return null
  const inspected = inspectEditorialTemplate(value, { stage, required: key === 'user' ? ['evidenceJson'] : [] })
  return inspected.ok ? value : null
}

function rawStagesOf(input) {
  if (!isPlainObject(input)) return {}
  if (isPlainObject(input.editorial)) return input.editorial
  if (isPlainObject(input.assessment) || isPlainObject(input.synthesis) || isPlainObject(input.runtime)) return input
  return {}
}

/** Normalised settings, accepting a config wrapper or an editorial settings object. */
export function normalizeEditorialSettings(config = {}) {
  const raw = rawStagesOf(config)
  const assessment = isPlainObject(raw.assessment) ? raw.assessment : {}
  const synthesis = isPlainObject(raw.synthesis) ? raw.synthesis : {}
  const aModel = isPlainObject(assessment.model) ? assessment.model : {}
  const sModel = isPlainObject(synthesis.model) ? synthesis.model : {}
  const aProvider = idOrNull(aModel.provider)
  const aModelId = idOrNull(aModel.model)
  const sProvider = idOrNull(sModel.provider)
  const sModelId = idOrNull(sModel.model)
  const aPrompt = isPlainObject(assessment.prompt) ? assessment.prompt : {}
  const sPrompt = isPlainObject(synthesis.prompt) ? synthesis.prompt : {}
  return {
    assessment: {
      enabled: assessment.enabled !== false,
      threshold: normaliseThreshold(assessment.threshold),
      model: {
        provider: aProvider && aModelId ? aProvider : null,
        model: aProvider && aModelId ? aModelId : null,
        reasoningEffort: effortOr(aModel.reasoningEffort, STAGE_DEFAULTS.assessment.reasoningEffort),
      },
      teamCollaboration: assessment.teamCollaboration === true,
      prompt: { system: promptOr(aPrompt.system, 'assessment', 'system'), user: promptOr(aPrompt.user, 'assessment', 'user') },
    },
    synthesis: {
      enabled: synthesis.enabled !== false,
      tier: EDITORIAL_TIERS.includes(synthesis.tier) ? synthesis.tier : 'basic',
      model: {
        provider: sProvider && sModelId ? sProvider : null,
        model: sProvider && sModelId ? sModelId : null,
        reasoningEffort: effortOr(sModel.reasoningEffort, STAGE_DEFAULTS.synthesis.reasoningEffort),
      },
      teamCollaboration: synthesis.teamCollaboration === true,
      prompt: { system: promptOr(sPrompt.system, 'synthesis', 'system'), user: promptOr(sPrompt.user, 'synthesis', 'user') },
    },
    runtime: normalizeEditorialRuntime(raw.runtime),
  }
}

/** Deep-merge only the known stage/model/prompt objects; never mutate the inputs. */
export function mergeEditorialConfig(base, patch) {
  const source = isPlainObject(base) ? base : {}
  const next = isPlainObject(patch) ? patch : {}
  const merged = { ...source }
  for (const stage of EDITORIAL_STAGES) {
    if (!isPlainObject(next[stage])) continue
    const before = isPlainObject(source[stage]) ? source[stage] : {}
    const stageNext = { ...before, ...next[stage] }
    if (isPlainObject(next[stage].model)) {
      stageNext.model = { ...(isPlainObject(before.model) ? before.model : {}), ...next[stage].model }
    }
    if (isPlainObject(next[stage].prompt)) {
      stageNext.prompt = { ...(isPlainObject(before.prompt) ? before.prompt : {}), ...next[stage].prompt }
    }
    merged[stage] = stageNext
  }
  if (isPlainObject(next.runtime)) {
    const beforeRuntime = isPlainObject(source.runtime) ? source.runtime : {}
    merged.runtime = { ...beforeRuntime, ...next.runtime }
    if (!Array.isArray(next.runtime.fallbackModels) && Array.isArray(beforeRuntime.fallbackModels)) {
      merged.runtime.fallbackModels = beforeRuntime.fallbackModels
    }
  }
  return merged
}

function invalid(code, message, details = {}) {
  return { ok: false, code, message, ...details }
}

const STAGE_ALLOWED_KEYS = Object.freeze({
  assessment: new Set(['enabled', 'threshold', 'model', 'teamCollaboration', 'prompt']),
  synthesis: new Set(['enabled', 'tier', 'model', 'teamCollaboration', 'prompt']),
})
const MODEL_KEYS = new Set(['provider', 'model', 'reasoningEffort'])
const PROMPT_KEYS = new Set(['system', 'user'])

function validatePrompt(value, stage) {
  if (!isPlainObject(value)) return invalid('INVALID_EDITORIAL_PROMPT', `editorial.${stage}.prompt 必须是对象`)
  const bad = Object.keys(value).filter((key) => !PROMPT_KEYS.has(key))
  if (bad.length) return invalid('INVALID_EDITORIAL_PROMPT', `不支持的提示词字段：${bad.join(', ')}`)
  const keys = Object.keys(value)
  if (!keys.length) return invalid('INVALID_EDITORIAL_SETTINGS', `editorial.${stage}.prompt 没有可保存的设置`)
  const out = {}
  for (const key of keys) {
    const text = value[key]
    if (text === null) { out[key] = null; continue }
    if (typeof text !== 'string') return invalid('INVALID_EDITORIAL_PROMPT', `editorial.${stage}.prompt.${key} 必须是字符串或 null`)
    const inspected = inspectEditorialTemplate(text, { stage, required: key === 'user' ? ['evidenceJson'] : [] })
    if (!inspected.ok) return { ...inspected, message: `editorial.${stage}.prompt.${key}：${inspected.message}` }
    out[key] = text
  }
  return { ok: true, value: out }
}

function validateModel(value, stage) {
  if (!isPlainObject(value)) return invalid('INVALID_EDITORIAL_MODEL', `editorial.${stage}.model 必须是对象`)
  const bad = Object.keys(value).filter((key) => !MODEL_KEYS.has(key))
  if (bad.length) return invalid('INVALID_EDITORIAL_MODEL', `不支持的模型字段：${bad.join(', ')}`)
  if (!Object.keys(value).length) return invalid('INVALID_EDITORIAL_SETTINGS', `editorial.${stage}.model 没有可保存的设置`)
  const out = {}
  const hasProvider = Object.hasOwn(value, 'provider')
  const hasModel = Object.hasOwn(value, 'model')
  if (hasProvider !== hasModel) {
    return invalid('INVALID_EDITORIAL_MODEL', `editorial.${stage}.model.provider 与 model 必须同时提供；跟随宿主时两者都传 null`)
  }
  if (hasProvider) {
    if (value.provider !== null && value.model !== null) {
      const provider = idOrNull(value.provider)
      const model = idOrNull(value.model)
      if (!provider || !model) {
        return invalid('INVALID_EDITORIAL_MODEL', `editorial.${stage}.model 的 provider/model 必须同时为非空字符串，或同时为 null`)
      }
      out.provider = provider
      out.model = model
    } else if (value.provider === null && value.model === null) {
      out.provider = null
      out.model = null
    } else {
      return invalid('INVALID_EDITORIAL_MODEL', `editorial.${stage}.model 的 provider/model 必须同为 null 或同为非空字符串`)
    }
  }
  if (Object.hasOwn(value, 'reasoningEffort')) {
    const effort = value.reasoningEffort
    if (effort !== null) {
      const id = idOrNull(effort, MAX_EFFORT_ID_LENGTH)
      if (!id) return invalid('INVALID_EDITORIAL_EFFORT', `editorial.${stage}.model.reasoningEffort 必须是 null 或非空字符串`)
      out.reasoningEffort = id
    } else out.reasoningEffort = null
  }
  if (!Object.keys(out).length) return invalid('INVALID_EDITORIAL_SETTINGS', `editorial.${stage}.model 没有可保存的设置`)
  return { ok: true, value: out }
}

/** Strict structural validation (no host/network access). */
function validateRuntimePatch(value) {
  if (!isPlainObject(value)) return invalid('INVALID_EDITORIAL_RUNTIME', 'editorial.runtime 必须是对象')
  const allowed = new Set(['concurrency', 'modelTimeoutRetries', 'validationRetries', 'retryBackoffMs', 'circuitBreakerThreshold', 'circuitBreakerCooldownMs', 'fallbackEnabled', 'fallbackModels', 'maxModelCallsPerRun', 'maxModelCallsPerBatch'])
  const bad = Object.keys(value).filter((key) => !allowed.has(key))
  if (bad.length) return invalid('INVALID_EDITORIAL_RUNTIME', '不支持的 editorial.runtime 设置：' + bad.join(', '))
  if (!Object.keys(value).length) return invalid('INVALID_EDITORIAL_RUNTIME', 'editorial.runtime 没有可保存的设置')
  const out = {}
  const intRange = (key, min, max, label) => {
    if (!Object.hasOwn(value, key)) return true
    if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) {
      out.__error = `editorial.runtime.${key} ${label}`
      return false
    }
    out[key] = value[key]
    return true
  }
  if (!intRange('concurrency', 1, 8, '必须是 1–8 的整数（轮询并发数）') ||
      !intRange('modelTimeoutRetries', 0, 4, '必须是 0–4 的整数（网络/5xx/限流/截断等瞬时失败的额外重试次数；超时不再自动重发）') ||
      !intRange('validationRetries', 0, 3, '必须是 0–3 的整数（输出校验失败后的额外重写次数，默认 1）') ||
      !intRange('retryBackoffMs', 0, 60000, '必须是 0–60000 的整数（重试基础退避毫秒）') ||
      !intRange('circuitBreakerThreshold', 0, 10, '必须是 0–10 的整数（0 关闭熔断，否则连续失败多少次熔断）') ||
      !intRange('circuitBreakerCooldownMs', 1000, 600000, '必须是 1000–600000 的整数（熔断冷却毫秒）') ||
      !intRange('maxModelCallsPerRun', 1, 32, '必须是 1–32 的整数（单条笔记成文/判断的模型调用预算）') ||
      !intRange('maxModelCallsPerBatch', 1, 5000, '必须是 1–5000 的整数（单轮轮询批次的模型调用预算）')) {
    const msg = out.__error
    delete out.__error
    return invalid('INVALID_EDITORIAL_RUNTIME', msg)
  }
  if (Object.hasOwn(value, 'fallbackEnabled')) {
    if (typeof value.fallbackEnabled !== 'boolean') {
      return invalid('INVALID_EDITORIAL_RUNTIME', 'editorial.runtime.fallbackEnabled 必须是布尔值（仅用户显式开启后才允许按备用列表切换模型）')
    }
    out.fallbackEnabled = value.fallbackEnabled
  }
  if (Object.hasOwn(value, 'fallbackModels')) {
    if (!Array.isArray(value.fallbackModels) || value.fallbackModels.length > 4) {
      return invalid('INVALID_EDITORIAL_RUNTIME', 'editorial.runtime.fallbackModels 必须是 0–4 项的数组')
    }
    const list = []
    for (const row of value.fallbackModels) {
      if (!isPlainObject(row)) return invalid('INVALID_EDITORIAL_RUNTIME', 'fallbackModels 每一项必须是 {provider, model, reasoningEffort?} 对象')
      const badKeys = Object.keys(row).filter((k) => !['provider', 'model', 'reasoningEffort'].includes(k))
      if (badKeys.length) return invalid('INVALID_EDITORIAL_RUNTIME', 'fallbackModels 不支持字段：' + badKeys.join(', '))
      const provider = idOrNull(row.provider)
      const model = idOrNull(row.model)
      if (!provider || !model) return invalid('INVALID_EDITORIAL_RUNTIME', 'fallbackModels 的 provider 与 model 必须为非空字符串')
      const item = { provider, model }
      if (Object.hasOwn(row, 'reasoningEffort')) {
        if (row.reasoningEffort === null) item.reasoningEffort = null
        else {
          const eff = idOrNull(row.reasoningEffort, MAX_EFFORT_ID_LENGTH)
          if (!eff) return invalid('INVALID_EDITORIAL_EFFORT', 'fallbackModels.reasoningEffort 必须是 null 或非空字符串')
          item.reasoningEffort = eff
        }
      }
      list.push(item)
    }
    out.fallbackModels = list
  }
  return { ok: true, value: out }
}

export function validateEditorialPatch(value) {
  if (!isPlainObject(value)) return invalid('INVALID_EDITORIAL_SETTINGS', 'editorial 必须是对象')
  const unknown = Object.keys(value).filter((key) => !EDITORIAL_STAGES.includes(key) && key !== 'runtime')
  if (unknown.length) return invalid('INVALID_EDITORIAL_SETTINGS', '不支持的判断与信源设置：' + unknown.join(', '))
  const patch = {}
  if (Object.hasOwn(value, 'runtime')) {
    const checkedRuntime = validateRuntimePatch(value.runtime)
    if (!checkedRuntime.ok) return checkedRuntime
    patch.runtime = checkedRuntime.value
  }
  for (const stage of EDITORIAL_STAGES) {
    if (value[stage] === undefined) continue
    const input = value[stage]
    if (!isPlainObject(input)) return invalid('INVALID_EDITORIAL_SETTINGS', `editorial.${stage} 必须是对象`)
    const bad = Object.keys(input).filter((key) => !STAGE_ALLOWED_KEYS[stage].has(key))
    if (bad.length) {
      return invalid('INVALID_EDITORIAL_SETTINGS', `不支持的${stage === 'assessment' ? '判断' : '多信源'}设置：` + bad.join(', '))
    }
    if (!Object.keys(input).length) return invalid('INVALID_EDITORIAL_SETTINGS', `editorial.${stage} 没有可保存的设置`)
    const checked = {}
    if (Object.hasOwn(input, 'enabled')) {
      if (typeof input.enabled !== 'boolean') {
        return invalid(`INVALID_EDITORIAL_${stage.toUpperCase()}`, `editorial.${stage}.enabled 必须是布尔值`)
      }
      checked.enabled = input.enabled
    }
    if (stage === 'assessment' && Object.hasOwn(input, 'threshold')) {
      if (!Number.isInteger(input.threshold) || input.threshold < ASSESSMENT_THRESHOLD_MIN || input.threshold > ASSESSMENT_THRESHOLD_MAX) {
        return invalid('INVALID_EDITORIAL_THRESHOLD', 'editorial.assessment.threshold 必须是 0–100 的整数')
      }
      checked.threshold = input.threshold
    }
    if (stage === 'synthesis' && Object.hasOwn(input, 'tier')) {
      if (!EDITORIAL_TIERS.includes(input.tier)) {
        return invalid('INVALID_EDITORIAL_TIER', 'editorial.synthesis.tier 只接受 basic / community / web')
      }
      checked.tier = input.tier
    }
    if (Object.hasOwn(input, 'teamCollaboration')) {
      if (typeof input.teamCollaboration !== 'boolean') {
        return invalid('INVALID_EDITORIAL_TEAM_COLLABORATION', `editorial.${stage}.teamCollaboration 必须是布尔值`)
      }
      checked.teamCollaboration = input.teamCollaboration
    }
    if (Object.hasOwn(input, 'model')) {
      const model = validateModel(input.model, stage)
      if (!model.ok) return model
      checked.model = model.value
    }
    if (Object.hasOwn(input, 'prompt')) {
      const prompt = validatePrompt(input.prompt, stage)
      if (!prompt.ok) return prompt
      checked.prompt = prompt.value
    }
    if (!Object.keys(checked).length) return invalid('INVALID_EDITORIAL_SETTINGS', `editorial.${stage} 没有可保存的设置`)
    patch[stage] = checked
  }
  if (!patch.assessment && !patch.synthesis && !patch.runtime) return invalid('INVALID_EDITORIAL_SETTINGS', 'editorial 没有可保存的设置')
  return { ok: true, patch }
}

// ---------------------------------------------------------------------------
// Host discovery and route resolution
// ---------------------------------------------------------------------------

export function hostDefaultSelection(ctx) {
  try {
    const selector = ctx?.agentDefaultModel
    const selected = typeof selector?.currentSelection === 'function' ? selector.currentSelection() : null
    if (!isPlainObject(selected)) return null
    const provider = idOrNull(selected.provider)
    const model = idOrNull(selected.model)
    if (!provider || !model) return null
    const effort = idOrNull(selected.reasoningEffort, MAX_EFFORT_ID_LENGTH)
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  } catch {
    return null
  }
}

function failure(code, message, extra = {}) { return { ok: false, code, message, ...extra } }
function redactSecrets(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
}
function causeText(cause) {
  const code = typeof cause?.code === 'string' ? cause.code : ''
  const raw = String(cause?.message ?? cause ?? 'unknown')
  return (code ? code + ': ' : '') + redactSecrets(raw.replace(/\s+/g, ' ')).slice(0, 240)
}

let modelCatalogCache = new WeakMap()

function catalogCacheTtlMs(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 30000
  return Math.min(120000, Math.max(1000, Math.floor(n)))
}

/** Clear all cached host model catalogs (test isolation / forced invalidation). */
export function clearEditorialModelCatalogCache() {
  modelCatalogCache = new WeakMap()
}

/**
 * Read the host's registered providers, advertised models and effort lists.
 * Options: { signal, cache = false, cacheTtlMs = 30000 (clamped 1000–120000), forceRefresh = false, now? }.
 * Caching is opt-in and keyed by the exact `ctx.llm` object reference (WeakMap),
 * so different host contexts never share catalogs. Concurrent callers share the
 * same in-flight promise; only `ok !== false` results stay cached.
 */
export async function discoverEditorialModels(ctx, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const { signal, cache = false, forceRefresh = false } = opts
  const llm = ctx?.llm
  const canCache = cache === true && llm !== null && (typeof llm === 'object' || typeof llm === 'function')
  if (!canCache) return loadEditorialModelsCatalog(ctx, signal)

  const nowMs = typeof opts.now === 'function'
    ? (() => { const t = Number(opts.now()); return Number.isFinite(t) ? t : Date.now() })()
    : Date.now()
  const cached = modelCatalogCache.get(llm)
  if (forceRefresh !== true && cached && nowMs - cached.atMs < cached.ttlMs) return cached.promise

  const promise = loadEditorialModelsCatalog(ctx, signal)
  const entry = { atMs: nowMs, ttlMs: catalogCacheTtlMs(opts.cacheTtlMs), promise }
  modelCatalogCache.set(llm, entry)
  promise.then((value) => {
    // Never cache failed catalogs (`ok: false`): retry immediately next time.
    if (!value || value.ok === false) {
      if (modelCatalogCache.get(llm) === entry) modelCatalogCache.delete(llm)
    }
  }, () => {
    if (modelCatalogCache.get(llm) === entry) modelCatalogCache.delete(llm)
  })
  return promise
}

async function loadEditorialModelsCatalog(ctx, signal) {
  const llm = ctx?.llm
  const defaultSelection = hostDefaultSelection(ctx)
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return failure('EDITORIAL_CATALOG_UNAVAILABLE', '当前宿主没有公开可用的模型目录服务，无法列出可选提供方和模型。', {
      default: defaultSelection, providers: [], errors: [],
    })
  }
  let providersRaw
  try { providersRaw = await llm.listProviders() } catch (cause) {
    return failure('EDITORIAL_CATALOG_UNAVAILABLE', '读取宿主模型提供方目录失败：' + causeText(cause), { default: defaultSelection, providers: [], errors: [] })
  }
  if (!Array.isArray(providersRaw)) {
    return failure('EDITORIAL_CATALOG_UNAVAILABLE', '宿主返回的提供方目录格式不可识别。', { default: defaultSelection, providers: [], errors: [] })
  }
  const providers = []
  const errors = []
  for (const providerRow of providersRaw) {
    const id = idOrNull(providerRow?.id)
    if (!id) continue
    let modelsRaw
    try { modelsRaw = await llm.listModels(id, signal ? { signal } : undefined) } catch (cause) {
      errors.push({ provider: id, code: 'EDITORIAL_CATALOG_MODELS_FAILED', message: '读取该提供方的模型目录失败：' + causeText(cause) })
      modelsRaw = []
    }
    const models = []
    for (const row of Array.isArray(modelsRaw) ? modelsRaw : []) {
      const modelId = idOrNull(row?.id)
      if (!modelId) continue
      let reasoning = { efforts: [], defaultEffort: null }
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(id, modelId, signal)
          const rawEfforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
          const efforts = rawEfforts
            .map((effort) => ({
              id: idOrNull(effort?.id, MAX_EFFORT_ID_LENGTH),
              name: typeof effort?.name === 'string' && effort.name ? effort.name : String(effort?.id ?? ''),
              ...(typeof effort?.description === 'string' && effort.description ? { description: effort.description.slice(0, 300) } : {}),
            }))
            .filter((effort) => effort.id)
          const defaultEffort = idOrNull(info?.reasoning?.defaultEffort, MAX_EFFORT_ID_LENGTH)
          reasoning = { efforts, defaultEffort }
        } catch (cause) {
          errors.push({ provider: id, model: modelId, code: 'EDITORIAL_MODEL_INFO_FAILED', message: '读取模型能力失败：' + causeText(cause) })
        }
      }
      models.push({
        provider: id, id: modelId,
        name: typeof row?.name === 'string' && row.name ? row.name : modelId,
        ...(typeof row?.description === 'string' && row.description ? { description: row.description.slice(0, 500) } : {}),
        reasoning,
      })
    }
    providers.push({ id, name: typeof providerRow?.name === 'string' && providerRow.name ? providerRow.name : id, models })
  }
  return { ok: true, default: defaultSelection, providers, errors }
}

function routeProfile(raw, stage) {
  const profile = isPlainObject(raw) ? raw : {}
  const explicitProvider = idOrNull(profile.provider)
  const explicitModel = idOrNull(profile.model)
  const effortProvided = Object.hasOwn(profile, 'reasoningEffort')
  const rawEffort = effortProvided ? profile.reasoningEffort : STAGE_DEFAULTS[stage].reasoningEffort
  const explicitEffort = rawEffort === null ? null : idOrNull(rawEffort, MAX_EFFORT_ID_LENGTH)
  if (rawEffort !== null && !explicitEffort) return { ok: false, code: 'INVALID_EDITORIAL_EFFORT', message: 'reasoningEffort 必须是 null 或非空字符串' }
  if (explicitProvider || explicitModel) {
    if (!explicitProvider || !explicitModel) return { ok: false, code: 'INVALID_EDITORIAL_MODEL', message: '自定义模型必须同时提供 provider 和 model' }
  }
  return { ok: true, explicitProvider, explicitModel, explicitEffort }
}

/**
 * Resolve one stage's effective route. A null provider/model follows the host's
 * selected model AND effort: both stages inherit the host current effort (or
 * omit the field when the host selection has none, letting the model use its
 * default). Saved reasoningEffort under a host-following profile is ignored so
 * an old/global default (for example the historical synthesis low) can never
 * be sent to a host model that does not support it. Only a custom route's
 * explicit effort is validated against the advertised model metadata.
 */
export async function resolveEditorialRoute(ctx, rawProfile, { stage = 'assessment', signal } = {}) {
  if (!EDITORIAL_STAGES.includes(stage)) return failure('INVALID_EDITORIAL_STAGE', '未知的编辑阶段：' + String(stage))
  const profile = routeProfile(rawProfile, stage)
  if (!profile.ok) return profile
  const llm = ctx?.llm
  if (!llm || typeof llm.stream !== 'function') {
    return failure('EDITORIAL_MODEL_UNAVAILABLE', '当前宿主没有可用的模型调用服务。')
  }
  let provider, model, source
  if (profile.explicitProvider) {
    provider = profile.explicitProvider
    model = profile.explicitModel
    source = 'custom'
  } else {
    const selected = hostDefaultSelection(ctx)
    if (!selected) return failure('EDITORIAL_MODEL_UNAVAILABLE', '当前宿主没有可用的默认模型选择。')
    provider = selected.provider
    model = selected.model
    source = 'host'
  }

  // Custom routes are only accepted when the host currently advertises them.
  if (source === 'custom') {
    if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      return failure('EDITORIAL_CATALOG_UNAVAILABLE', '宿主没有模型目录，无法校验自定义提供方和模型。', { stage, provider, model })
    }
    let providers, models
    try {
      providers = await llm.listProviders()
      if (!Array.isArray(providers) || !providers.some((row) => row?.id === provider)) {
        return failure('EDITORIAL_MODEL_NOT_FOUND', `提供方 ${provider} 不在当前宿主目录中。`, { stage, provider, model })
      }
      models = await llm.listModels(provider, signal ? { signal } : undefined)
      if (!Array.isArray(models) || !models.some((row) => row?.id === model)) {
        return failure('EDITORIAL_MODEL_NOT_FOUND', `模型 ${provider} / ${model} 不在当前宿主目录中。`, { stage, provider, model })
      }
    } catch (cause) {
      return failure('EDITORIAL_CATALOG_UNAVAILABLE', '读取宿主模型目录失败：' + causeText(cause), { stage, provider, model })
    }
  }

  // Host-following is all-or-nothing: both stages use the host's selected
  // effort, never a stored stage default. The host already validated its own
  // selection, so only a custom route's explicit effort is checked here.
  let effort = null
  let effortSource = 'model-default'
  if (source === 'host') {
    const selected = hostDefaultSelection(ctx)
    const hostEffort = selected?.reasoningEffort ?? null
    if (hostEffort) { effort = hostEffort; effortSource = 'host' }
  } else if (profile.explicitEffort !== null) {
    effort = profile.explicitEffort
    effortSource = 'explicit'
  }

  if (effort && effortSource === 'explicit') {
    if (typeof llm.resolveModelInfo !== 'function') {
      return failure('EDITORIAL_EFFORT_UNSUPPORTED', `宿主不公开 ${provider} / ${model} 的推理等级信息，无法验证 reasoningEffort=${effort}。`, { stage, provider, model })
    }
    let info
    try { info = await llm.resolveModelInfo(provider, model, signal) } catch (cause) {
      return failure('EDITORIAL_CATALOG_UNAVAILABLE', '读取模型推理等级能力失败：' + causeText(cause), { stage, provider, model })
    }
    const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts.map((row) => row?.id) : []
    if (!efforts.includes(effort)) {
      return failure('EDITORIAL_EFFORT_UNSUPPORTED', `模型 ${provider} / ${model} 不支持推理等级 ${effort}；可用等级：${efforts.length ? efforts.join('、') : '未声明'}。`, { stage, provider, model, effort, availableEfforts: efforts })
    }
  }
  const route = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
  return {
    ok: true, stage, source, route, provider, model,
    reasoningEffort: effort, effortSource, inheritedFromHost: source === 'host' && effort !== null,
    followsHost: source === 'host',
  }
}

/** Host-check a model patch (or a full editorial object) without saving it. */
export async function validateEditorialProfilePatch(value, ctx, { base = null, signal } = {}) {
  const raw = isPlainObject(value) && isPlainObject(value.editorial) ? value.editorial : value
  const checked = validateEditorialPatch(raw)
  if (!checked.ok) return checked
  const baseSettings = normalizeEditorialSettings(base ?? {})
  const merged = normalizeEditorialSettings(mergeEditorialConfig(baseSettings, checked.patch))
  const profiles = {}
  for (const stage of EDITORIAL_STAGES) {
    const stagePatch = checked.patch[stage]
    if (!stagePatch || !stagePatch.model) continue
    const resolved = await resolveEditorialRoute(ctx, merged[stage].model, { stage, signal })
    if (!resolved.ok) {
      return {
        ok: false, code: 'INVALID_EDITORIAL_MODEL_PROFILE', stage, reasonCode: resolved.code,
        message: `editorial.${stage}：${resolved.message}`,
      }
    }
    profiles[stage] = { provider: resolved.provider, model: resolved.model, reasoningEffort: resolved.reasoningEffort, source: resolved.source }
  }
  if (Array.isArray(checked.patch.runtime?.fallbackModels) && ctx?.llm && typeof ctx.llm.listProviders === 'function') {
    for (const fb of checked.patch.runtime.fallbackModels) {
      const resolved = await resolveEditorialRoute(ctx, fb, { stage: 'synthesis', signal })
      if (!resolved.ok) {
        return {
          ok: false, code: 'INVALID_EDITORIAL_MODEL_PROFILE', stage: 'runtime',
          reasonCode: resolved.code,
          message: `editorial.runtime.fallbackModels（${fb.provider}/${fb.model}）：${resolved.message}`,
        }
      }
    }
  }
  return { ok: true, patch: checked.patch, profiles }
}

// ---------------------------------------------------------------------------
// Effective prompts and fingerprints
// ---------------------------------------------------------------------------

export function editorialTemplateDefaults() {
  return {
    assessment: { ...DEFAULT_EDITORIAL_TEMPLATES.assessment },
    synthesis: { ...DEFAULT_EDITORIAL_TEMPLATES.synthesis },
    variables: { assessment: [...STAGE_TEMPLATE_VARIABLES.assessment], synthesis: [...STAGE_TEMPLATE_VARIABLES.synthesis] },
    maxLength: TEMPLATE_MAX_LENGTH,
  }
}

/** The raw selected templates (overrides or defaults), plus their stable hash. */
export function editorialTemplatesOf(settings, stage) {
  if (!EDITORIAL_STAGES.includes(stage)) throw new Error('unknown editorial stage ' + String(stage))
  const norm = normalizeEditorialSettings(settings)
  const defaults = { ...DEFAULT_EDITORIAL_TEMPLATES[stage] }
  const override = norm[stage].prompt
  const system = override.system ?? defaults.system
  const user = override.user ?? defaults.user
  const hash = sha256(JSON.stringify({ kind: 'zhiku-editorial-template-v2', stage, system, user }))
  return {
    system, user, hash,
    usesDefault: { system: override.system === null, user: override.user === null },
    defaults,
  }
}

export function editorialPromptTemplateHash(settings, stage) {
  return editorialTemplatesOf(settings, stage).hash
}

/** Render one stage using the effective (possibly overridden) templates. */
export function renderEditorialPrompt(stage, settings, pack, options = {}) {
  const templates = editorialTemplatesOf(settings, stage)
  const built = buildEditorialPrompt(stage, pack, options, { [stage]: { system: templates.system, user: templates.user } })
  return built.ok ? { ...built, templateHash: templates.hash } : built
}

/** Fingerprint one stage execution profile: route, effort, collaboration and prompt hash. */
export function editorialStageProfileFingerprint(stage, settings, resolved = {}) {
  const norm = normalizeEditorialSettings(settings)
  const route = isPlainObject(resolved.route) ? resolved.route : resolved
  const provider = typeof route.provider === 'string' && route.provider ? route.provider : null
  const model = typeof route.model === 'string' && route.model ? route.model : null
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort ? route.reasoningEffort : null
  const templateHash = editorialPromptTemplateHash(norm, stage)
  return sha256(JSON.stringify({
    kind: 'zhiku-editorial-stage-v2',
    stage, provider, model, reasoningEffort: effort,
    teamCollaboration: norm[stage].teamCollaboration === true,
    templateHash,
  }))
}

/** Wrap a legacy cache fingerprint with the selected stage execution profiles. */
export function editorialProfileCacheFingerprint(legacyFingerprint, profiles = {}) {
  return sha256(JSON.stringify({
    kind: 'zhiku-editorial-cache-v2',
    base: String(legacyFingerprint ?? ''),
    assessment: profiles.assessment ?? null,
    synthesis: profiles.synthesis ?? null,
  }))
}

/**
 * One async view for the settings UI: normalised config, catalog, stages, templates.
 * Options: { signal, includeCatalog = true, includeTemplates = true, cacheCatalog = true }.
 * Defaults return the exact full structure; omitting catalog/templates replaces
 * only the bulky payloads with compact placeholders while keeping settings and
 * capabilities (including stage templateHash / templateUsesDefault) complete.
 */
export async function editorialRuntimeInfo(ctx, config = {}, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const { signal, includeCatalog = true, includeTemplates = true, cacheCatalog = true } = opts
  const settings = normalizeEditorialSettings(config)
  const wantCatalog = includeCatalog !== false
  const wantTemplates = includeTemplates !== false
  const catalog = wantCatalog
    ? await discoverEditorialModels(ctx, { signal, cache: cacheCatalog === true })
    : { ok: true, omitted: true, providers: [], note: '模型目录已省略（sections 未包含 catalog）；传 sections:["catalog"] 按需读取。' }
  const templateView = (stage) => {
    const t = editorialTemplatesOf(settings, stage)
    return wantTemplates ? t : { system: null, user: null, hash: t.hash, usesDefault: t.usesDefault }
  }
  const stages = {}
  const team = editorialTeamCapability(ctx)
  for (const stage of EDITORIAL_STAGES) {
    const resolved = await resolveEditorialRoute(ctx, settings[stage].model, { stage, signal })
    const templates = editorialTemplatesOf(settings, stage)
    const teamRequested = settings[stage].teamCollaboration === true
    const base = {
      stage, config: clone(settings[stage]), templateHash: templates.hash,
      templateUsesDefault: templates.usesDefault, teamCollaboration: teamRequested,
    }
    if (teamRequested) {
      // A model route being resolvable does not make team execution available.
      stages[stage] = {
        ...base,
        ...(resolved.ok ? {
          source: resolved.source, provider: resolved.provider, model: resolved.model,
          reasoningEffort: resolved.reasoningEffort, effortSource: resolved.effortSource,
        } : {}),
        available: false, code: TEAM_UNAVAILABLE_CODE, message: team.message,
        profileFingerprint: editorialStageProfileFingerprint(stage, settings, resolved.ok ? resolved : {}),
      }
    } else if (resolved.ok) {
      stages[stage] = {
        ...base, available: true, source: resolved.source,
        provider: resolved.provider, model: resolved.model,
        reasoningEffort: resolved.reasoningEffort, effortSource: resolved.effortSource,
        ...(resolved.inheritedFromHost ? { inheritedFromHost: true } : {}),
        profileFingerprint: editorialStageProfileFingerprint(stage, settings, resolved),
      }
    } else {
      stages[stage] = {
        ...base, available: false, code: resolved.code, message: resolved.message,
        profileFingerprint: editorialStageProfileFingerprint(stage, settings, {}),
      }
    }
  }
  const hostDefault = hostDefaultSelection(ctx)
  const defaultAvailable = Boolean(ctx?.llm && typeof ctx.llm.stream === 'function' && hostDefault)
  return {
    settings,
    catalog,
    templates: wantTemplates
      ? { defaults: editorialTemplateDefaults(), effective: { assessment: templateView('assessment'), synthesis: templateView('synthesis') } }
      : { omitted: true, defaults: null, effective: { assessment: templateView('assessment'), synthesis: templateView('synthesis') } },
    capabilities: {
      model: { available: defaultAvailable, provider: hostDefault?.provider ?? null, model: hostDefault?.model ?? null },
      web: { available: defaultAvailable, mode: 'model-builtin' },
      team: { available: team.available, code: team.code, reason: team.reason, missing: team.missing, hostServicesPresent: team.hostServicesPresent },
      policyVersion: EDITORIAL_POLICY_VERSION,
      stages,
    },
  }
}

export { ASSESSMENT_THRESHOLD, EDITORIAL_DIMENSIONS, EDITORIAL_TIERS, EDITORIAL_POLICY_VERSION }
