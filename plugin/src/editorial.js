/**
 * Editorial policy, scoring rules, configuration facade and model access.
 * Provider/model profiles live in model-profiles.js; the direct stream runner
 * lives in model-runner.js. Nothing here owns an API key.
 */
import {
  ASSESSMENT_THRESHOLD, ASSESSMENT_THRESHOLD_MAX, ASSESSMENT_THRESHOLD_MIN,
  EDITORIAL_DIMENSIONS, EDITORIAL_POLICY_VERSION, EDITORIAL_TIERS,
} from './editorial-schema.js'
import {
  DEFAULT_EDITORIAL_SETTINGS, normalizeEditorialSettings, mergeEditorialConfig, validateEditorialPatch,
  normaliseThreshold, discoverEditorialModels, resolveEditorialRoute, validateEditorialProfilePatch,
  editorialTemplateDefaults, editorialTemplatesOf, editorialPromptTemplateHash,
  editorialStageProfileFingerprint, editorialProfileCacheFingerprint, editorialRuntimeInfo,
  renderEditorialPrompt, hostDefaultSelection,
} from './model-profiles.js'
import { runEditorialModel } from './model-runner.js'
import { editorialTeamCapability, TEAM_UNAVAILABLE_CODE } from './team-runner.js'

export {
  ASSESSMENT_THRESHOLD, ASSESSMENT_THRESHOLD_MAX, ASSESSMENT_THRESHOLD_MIN,
  EDITORIAL_DIMENSIONS, EDITORIAL_POLICY_VERSION, EDITORIAL_TIERS,
  DEFAULT_EDITORIAL_SETTINGS, mergeEditorialConfig, validateEditorialPatch, normaliseThreshold,
  discoverEditorialModels, resolveEditorialRoute, validateEditorialProfilePatch,
  editorialTemplateDefaults, editorialTemplatesOf, editorialPromptTemplateHash,
  editorialStageProfileFingerprint, editorialProfileCacheFingerprint, editorialRuntimeInfo,
  renderEditorialPrompt, editorialTeamCapability, TEAM_UNAVAILABLE_CODE,
}

/** Normalised settings (including model profiles, collaboration flags and prompt overrides). */
export function editorialSettingsOf(config = {}) {
  return normalizeEditorialSettings(config)
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Any new-pipeline switch on means the old caller-writes-two-step path is bypassed. */
export function editorialSettingsActive(settings) {
  return settings?.assessment?.enabled === true || settings?.synthesis?.enabled === true
}

/** Which inputs may feed assessment and writing. Disabled synthesis means basic only. */
export function editorialTierOf(settings) {
  return settings?.synthesis?.enabled === true && EDITORIAL_TIERS.includes(settings?.synthesis?.tier)
    ? settings.synthesis.tier : 'basic'
}

/**
 * Capability question for the settings UI, not just "an object exists". The
 * model/web fields describe the host default route; explicit profiles are
 * resolved asynchronously by editorialRuntimeInfo. Contains no credentials.
 */
export function editorialCapabilities(ctx = {}, options = {}) {
  const llm = ctx?.llm
  const selection = hostDefaultSelection(ctx)
  const modelAvailable = Boolean(llm && typeof llm.stream === 'function' && selection)
  const team = editorialTeamCapability(ctx)
  return {
    model: { available: modelAvailable, provider: selection?.provider ?? null, model: selection?.model ?? null },
    web: { available: modelAvailable, mode: 'model-builtin' },
    team: { available: team.available, code: team.code, reason: team.reason, missing: team.missing, hostServicesPresent: team.hostServicesPresent },
    policyVersion: EDITORIAL_POLICY_VERSION,
    threshold: normaliseThreshold(options?.threshold),
  }
}

/**
 * Call a configured stage model. Orchestration passes a resolved route; direct
 * callers may pass { profile, stage } and get strict host validation. Legacy
 * { reasoningEffort } still works as an explicit override on the host default.
 * Team collaboration never falls back to a direct stream call.
 */
export async function callEditorialModel(ctx, {
  system, prompt, maxTokens = 4096, timeoutMs = 180000, reasoningEffort, stage = 'assessment',
  profile, route, teamCollaboration = false, signal,
} = {}) {
  let effectiveRoute = null
  const team = teamCollaboration === true
  let routeMeta = null
  if (team) {
    // Capability refusal takes precedence over route validation. Team mode must
    // never turn into a direct stream call, even when the profile or host route
    // would otherwise be usable (or would fail effort validation).
    let knownRoute = null
    if (isPlainObject(route) && typeof route.provider === 'string' && route.provider && typeof route.model === 'string' && route.model) {
      knownRoute = { provider: route.provider, model: route.model }
      if (typeof route.reasoningEffort === 'string' && route.reasoningEffort) knownRoute.reasoningEffort = route.reasoningEffort
      else if (typeof reasoningEffort === 'string' && reasoningEffort) knownRoute.reasoningEffort = reasoningEffort
    } else if (route === undefined || route === null) {
      const source = profile !== undefined && isPlainObject(profile) ? profile : hostDefaultSelection(ctx)
      if (isPlainObject(source) && typeof source.provider === 'string' && source.provider && typeof source.model === 'string' && source.model) {
        knownRoute = { provider: source.provider, model: source.model }
        if (typeof source.reasoningEffort === 'string' && source.reasoningEffort) knownRoute.reasoningEffort = source.reasoningEffort
      }
    }
    return runEditorialModel(ctx, { stage, route: knownRoute, teamCollaboration: true, system, prompt, maxTokens, timeoutMs, signal })
  }
  if (isPlainObject(route) && typeof route.provider === 'string' && typeof route.model === 'string') {
    effectiveRoute = { provider: route.provider, model: route.model }
    if (typeof route.reasoningEffort === 'string' && route.reasoningEffort) effectiveRoute.reasoningEffort = route.reasoningEffort
    else if (typeof reasoningEffort === 'string' && reasoningEffort) effectiveRoute.reasoningEffort = reasoningEffort
  } else if (profile !== undefined) {
    const resolved = await resolveEditorialRoute(ctx, profile, { stage, signal })
    if (!resolved.ok) return { ok: false, code: resolved.code, routeErrorCode: resolved.code, message: resolved.message }
    effectiveRoute = resolved.route
    routeMeta = resolved
  } else {
    const selection = hostDefaultSelection(ctx)
    const llm = ctx?.llm
    if (!llm || typeof llm.stream !== 'function' || !selection) {
      return { ok: false, code: 'EDITORIAL_MODEL_UNAVAILABLE', message: '当前宿主没有可用的模型调用服务，无法执行这一步。' }
    }
    effectiveRoute = { provider: selection.provider, model: selection.model }
    if (typeof reasoningEffort === 'string' && reasoningEffort) effectiveRoute.reasoningEffort = reasoningEffort
    else if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) effectiveRoute.reasoningEffort = selection.reasoningEffort
  }
  const result = await runEditorialModel(ctx, {
    stage, route: effectiveRoute, teamCollaboration: team, system, prompt, maxTokens, timeoutMs, signal,
  })
  if (result.ok === true) {
    return {
      ok: true, text: result.text, provider: effectiveRoute.provider, model: effectiveRoute.model,
      reasoningEffort: effectiveRoute.reasoningEffort ?? null, usage: result.usage ?? null,
      teamCollaboration: false, stage, requestSent: true,
    }
  }
  return {
    ...result, provider: effectiveRoute?.provider ?? null, model: effectiveRoute?.model ?? null,
    reasoningEffort: effectiveRoute?.reasoningEffort ?? null,
    ...(routeMeta ? { routeSource: routeMeta.source } : {}),
  }
}

/** Extract exactly one JSON object from a model reply. */
export function parseEditorialJson(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, code: 'EDITORIAL_JSON_EMPTY', message: '模型输出为空。' }
  const raw = text.trim()
  const candidates = []
  const fence = raw.match(/^```(?:json)?\s*([\s\S]*?)```$/i)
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
    } catch { /* try next bounded extraction */ }
  }
  return { ok: false, code: 'EDITORIAL_JSON_INVALID', message: '模型输出不是合法的单个 JSON 对象。' }
}

/** Validate/normalise a model assessment and compute the score server-side. */
export function normaliseAssessment(raw, threshold = ASSESSMENT_THRESHOLD) {
  if (!isPlainObject(raw)) return { ok: false, code: 'ASSESSMENT_SHAPE', message: '判断结果必须是 JSON 对象。' }
  const rawScores = isPlainObject(raw.scores) ? raw.scores : null
  if (!rawScores) return { ok: false, code: 'ASSESSMENT_SCORES', message: '判断结果缺少 scores。' }
  const scores = {}
  let total = 0
  for (const dim of EDITORIAL_DIMENSIONS) {
    const value = rawScores[dim.key]
    // Only an explicit finite JSON number is a score. null/''/true must not coerce.
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > dim.weight) {
      return { ok: false, code: 'ASSESSMENT_SCORE_RANGE', message: 'scores.' + dim.key + ' 必须是 0–' + dim.weight + ' 的数字。' }
    }
    const rounded = Math.round(Number(value) * 10) / 10
    scores[dim.key] = rounded
    total += rounded
  }
  total = Math.round(total * 10) / 10
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter((row) => typeof row === 'string' && row.trim()).map((row) => row.replace(/\s+/g, ' ').trim()).slice(0, 24)
    : []
  if (reasons.length === 0) return { ok: false, code: 'ASSESSMENT_REASONS', message: '判断结果至少需要一条理由。' }
  const effectiveThreshold = normaliseThreshold(threshold)
  const verdict = total >= effectiveThreshold ? 'worth' : 'not_worthy'
  return { ok: true, assessment: { score: total, threshold: effectiveThreshold, verdict, scores, reasons, rubricVersion: EDITORIAL_POLICY_VERSION } }
}
