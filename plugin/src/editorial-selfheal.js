/**
 * Editorial self-healing helpers: model failure classification, reasoning-effort
 * step-down, per-route circuit breaker and evidence quote repair.
 * Pure/deterministic helpers (apart from optional llm.resolveModelInfo lookup and
 * atomic draft files); never touches host config or triggers plugin reloads.
 */

import fs from 'node:fs'
import path from 'node:path'

import { safeJsonWrite } from './contracts.js'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const bounded = (n, min, max, fallback) => (Number.isInteger(n) && n >= min && n <= max ? n : fallback)

export const DEFAULT_EDITORIAL_RUNTIME = Object.freeze({
  concurrency: 3,
  modelTimeoutRetries: 2,
  // One bounded repair rewrite is enough; repeated full-prompt resends after
  // schema/quote errors are the second-largest avoidable token sink.
  validationRetries: 1,
  retryBackoffMs: 3000,
  circuitBreakerThreshold: 3,
  circuitBreakerCooldownMs: 180000,
  // Explicit user opt-in only. A populated list is dormant unless enabled.
  fallbackEnabled: false,
  fallbackModels: Object.freeze([]),
  maxModelCallsPerRun: 8,
  maxModelCallsPerBatch: 200,
})

export function normalizeEditorialRuntime(raw) {
  const input = isPlainObject(raw) ? raw : {}
  const fallbackModels = Array.isArray(input.fallbackModels)
    ? input.fallbackModels
        .filter((row) => isPlainObject(row) && typeof row.provider === 'string' && row.provider.trim() && typeof row.model === 'string' && row.model.trim())
        .slice(0, 4)
        .map((row) => {
          const out = { provider: row.provider.trim().slice(0, 256), model: row.model.trim().slice(0, 256) }
          if (typeof row.reasoningEffort === 'string' && row.reasoningEffort.trim()) out.reasoningEffort = row.reasoningEffort.trim().slice(0, 64)
          else if (row.reasoningEffort === null) out.reasoningEffort = null
          return out
        })
    : []
  return {
    concurrency: bounded(input.concurrency, 1, 8, DEFAULT_EDITORIAL_RUNTIME.concurrency),
    modelTimeoutRetries: bounded(input.modelTimeoutRetries, 0, 4, DEFAULT_EDITORIAL_RUNTIME.modelTimeoutRetries),
    validationRetries: bounded(input.validationRetries, 0, 3, DEFAULT_EDITORIAL_RUNTIME.validationRetries),
    retryBackoffMs: bounded(input.retryBackoffMs, 0, 60000, DEFAULT_EDITORIAL_RUNTIME.retryBackoffMs),
    circuitBreakerThreshold: bounded(input.circuitBreakerThreshold, 0, 10, DEFAULT_EDITORIAL_RUNTIME.circuitBreakerThreshold),
    circuitBreakerCooldownMs: bounded(input.circuitBreakerCooldownMs, 1000, 600000, DEFAULT_EDITORIAL_RUNTIME.circuitBreakerCooldownMs),
    fallbackEnabled: input.fallbackEnabled === true,
    fallbackModels,
    maxModelCallsPerRun: bounded(input.maxModelCallsPerRun, 1, 32, DEFAULT_EDITORIAL_RUNTIME.maxModelCallsPerRun),
    maxModelCallsPerBatch: bounded(input.maxModelCallsPerBatch, 1, 5000, DEFAULT_EDITORIAL_RUNTIME.maxModelCallsPerBatch),
  }
}

function extractHttpStatus(result) {
  const direct = Number(result?.httpStatus ?? result?.status ?? result?.failure?.status ?? result?.failure?.statusCode)
  if (Number.isInteger(direct) && direct >= 100 && direct < 600) return direct
  const text = String(result?.message ?? '') + ' ' + JSON.stringify(result?.failure ?? {})
  const m = /(?:HTTP\s*|status\s*[:=]\s*|^|\s)(\d{3})(?::|\s|$)/i.exec(text)
  if (m) {
    const n = Number(m[1])
    if (n >= 400 && n < 600) return n
  }
  return null
}

/**
 * Classify one failed model call into a precise recovery action.
 * Distinguishes queue 406 (retryable backoff) from content-safety 406
 * (never resend the same prompt; switch route instead).
 */
export function classifyModelFailure(result) {
  const code = String(result?.code ?? 'EDITORIAL_MODEL_FAILED')
  const httpStatus = extractHttpStatus(result)
  const retryAfterRaw = Number(result?.retryAfterMs ?? result?.failure?.retryAfterMs)
  const retryAfterMs = Number.isFinite(retryAfterRaw) && retryAfterRaw > 0 ? Math.round(retryAfterRaw) : 0
  const haystack = String(result?.message ?? '') + ' ' + JSON.stringify(result?.failure ?? {})
  const base = { httpStatus, retryAfterMs, code }
  if (code === 'EDITORIAL_MODEL_ABORTED') {
    return { kind: 'aborted', retrySameRoute: false, switchRoute: false, lowerEffort: false, breakerWorthy: false, ...base }
  }
  if (code === 'EDITORIAL_MODEL_TIMEOUT') {
    // A timed-out attempt already spent its full wall-clock budget. Resending
    // the same prompt to the same route only burns another full timeout window
    // (and the tokens generated before the abort). Keep the route only as a
    // breaker signal; a switch is permitted solely via the user-enabled
    // fallback path in the orchestrator.
    return { kind: 'timeout', retrySameRoute: false, switchRoute: true, lowerEffort: false, breakerWorthy: true, ...base }
  }
  if (code === 'EDITORIAL_MODEL_EMPTY') {
    return { kind: 'empty', retrySameRoute: true, switchRoute: false, lowerEffort: true, breakerWorthy: false, ...base }
  }
  if (code === 'EDITORIAL_MODEL_TRUNCATED') {
    return { kind: 'truncated', retrySameRoute: true, switchRoute: false, lowerEffort: true, breakerWorthy: false, ...base }
  }
  if (code === 'EDITORIAL_MODEL_UNAVAILABLE' || code === 'EDITORIAL_CATALOG_UNAVAILABLE' || code === 'EDITORIAL_MODEL_NOT_FOUND' || code === 'EDITORIAL_EFFORT_UNSUPPORTED') {
    return {
      kind: code === 'EDITORIAL_EFFORT_UNSUPPORTED' ? 'effort_unsupported' : 'route_unavailable',
      retrySameRoute: code === 'EDITORIAL_EFFORT_UNSUPPORTED', switchRoute: true, lowerEffort: code === 'EDITORIAL_EFFORT_UNSUPPORTED', breakerWorthy: false, ...base,
    }
  }
  const isQueue = /WaitingInLine|position\s+\d+\s+of\s+the\s+queue|under\s+high\s+demand|排队中/i.test(haystack)
  if (!isQueue && /content\s*safety|content_security|content_filter|safety\s*check|session\s+blocked|please\s+clear\s+context|moderation|内容安全|内容审核|安全审核/i.test(haystack)) {
    return { kind: 'content_safety', retrySameRoute: false, switchRoute: true, lowerEffort: false, breakerWorthy: false, ...base }
  }
  if (httpStatus === 429 || isQueue || retryAfterMs > 0 || /rate.?limit|too\s+many\s+requests|429/i.test(haystack)) {
    return { kind: 'queue_busy', retrySameRoute: true, switchRoute: true, lowerEffort: false, breakerWorthy: true, ...base }
  }
  if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) {
    return { kind: 'client_error', retrySameRoute: false, switchRoute: true, lowerEffort: false, breakerWorthy: false, ...base }
  }
  return { kind: 'transport', retrySameRoute: true, switchRoute: true, lowerEffort: false, breakerWorthy: true, ...base }
}

const EFFORT_RANK = Object.freeze({ none: 0, off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 4, max: 5 })
const FALLBACK_LOWER = Object.freeze({ max: 'high', high: 'medium', medium: 'low' })
const effortRank = (effort) => EFFORT_RANK[String(effort ?? '').toLowerCase()] ?? null

/**
 * Pick the next lower supported reasoning effort for one route (runtime only).
 * Returns a new route object, or null when already at the lowest usable effort.
 */
export async function lowerEffortRoute(ctx, route, { signal, cache } = {}) {
  if (!isPlainObject(route) || !route.provider || !route.model) return null
  const current = typeof route.reasoningEffort === 'string' ? route.reasoningEffort : null
  if (!current) return null
  const key = route.provider + '/' + route.model
  let efforts = cache instanceof Map ? cache.get(key) : null
  if (!efforts && typeof ctx?.llm?.resolveModelInfo === 'function') {
    try {
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
      const list = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts.map((e) => e?.id).filter(Boolean) : []
      if (list.length) {
        efforts = list
        if (cache instanceof Map) cache.set(key, list)
      }
    } catch { /* fall back to built-in rank table */ }
  }
  let nextEffort = null
  if (Array.isArray(efforts) && efforts.length) {
    const curRank = effortRank(current) ?? 3
    const lower = efforts
      .map((id) => ({ id, rank: effortRank(id) }))
      .filter((row) => row.rank !== null && row.rank < curRank)
      .sort((a, b) => b.rank - a.rank)
    nextEffort = lower[0]?.id ?? null
    if (!nextEffort) return null
  } else {
    nextEffort = FALLBACK_LOWER[current] ?? null
    if (!nextEffort) return null
  }
  return { provider: route.provider, model: route.model, reasoningEffort: nextEffort }
}

function longestCommonSubstringLength(a, b) {
  if (!a.length || !b.length) return 0
  let prev = new Int32Array(b.length + 1)
  let curr = new Int32Array(b.length + 1)
  let best = 0
  for (let i = 1; i <= a.length; i += 1) {
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j += 1) {
      if (ca === b.charCodeAt(j - 1)) {
        const v = prev[j - 1] + 1
        curr[j] = v
        if (v > best) best = v
      } else {
        curr[j] = 0
      }
    }
    const tmp = prev
    prev = curr
    curr = tmp
    if (curr.fill) curr.fill(0)
  }
  return best
}

export function quoteOverlapRatio(normalizedQuote, normalizedText) {
  const q = String(normalizedQuote ?? '')
  const t = String(normalizedText ?? '')
  if (!q || !t) return 0
  return longestCommonSubstringLength(q.slice(0, 400), t.slice(0, 1200)) / q.length
}

/**
 * Deterministic repair of community evidence quotes against source rows.
 * Never invents text: every returned quote is the exact row.text from pack.
 * Optionally drops an unrepairable community evidence item only when the claim
 * still keeps at least one evidence item that passes checkEvidence.
 */
export function repairDraftEvidence(rawDraft, { pack, checkEvidence, normalize, dropUnrepairable = true }) {
  if (!isPlainObject(rawDraft) || !Array.isArray(rawDraft.claims) || !pack) return { draft: rawDraft, repairedCount: 0, droppedCount: 0 }
  const norm = typeof normalize === 'function' ? normalize : (s) => String(s ?? '').replace(/\s+/g, '')
  const lists = { danmaku: Array.isArray(pack.danmaku) ? pack.danmaku : [], comment: Array.isArray(pack.comments) ? pack.comments : [] }
  let repairedCount = 0
  let droppedCount = 0
  const claims = rawDraft.claims.map((claim) => {
    if (!isPlainObject(claim) || !Array.isArray(claim.evidence)) return claim
    const kept = []
    const deferred = []
    for (const item of claim.evidence) {
      if (checkEvidence(item).ok) {
        kept.push(item)
        continue
      }
      const channel = isPlainObject(item) ? item.channel : null
      if (channel !== 'danmaku' && channel !== 'comment') {
        deferred.push({ item, repairable: false })
        continue
      }
      const rows = lists[channel] ?? []
      const quoteNorm = norm(typeof item.quote === 'string' ? item.quote : '')
      let candidate = null
      const byId = rows.find((r) => r && r.id === item.id)
      if (byId && quoteNorm) {
        const ratio = quoteOverlapRatio(quoteNorm, norm(byId.text))
        const cand = { ...item, quote: byId.text }
        if (ratio >= 0.4 && checkEvidence(cand).ok) candidate = cand
      }
      if (!candidate && quoteNorm) {
        // Model often gets the right quote but a wrong d_xxx / c_xxx index.
        const matchRow = rows.find((r) => r && norm(r.text).includes(quoteNorm))
        if (matchRow) {
          const cand = { ...item, id: matchRow.id, quote: matchRow.text }
          if (checkEvidence(cand).ok) candidate = cand
        }
      }
      if (candidate) {
        kept.push(candidate)
        repairedCount += 1
      } else {
        deferred.push({ item, repairable: false })
      }
    }
    // Non-community failures are never silently dropped; community failures are
    // only dropped if at least one valid evidence item survives on the claim.
    const nonCommunityFailed = deferred.filter((d) => d.item?.channel !== 'danmaku' && d.item?.channel !== 'comment')
    const communityFailed = deferred.filter((d) => d.item?.channel === 'danmaku' || d.item?.channel === 'comment')
    const finalEvidence = [...kept]
    for (const d of nonCommunityFailed) finalEvidence.push(d.item)
    if (dropUnrepairable && kept.length >= 1) {
      droppedCount += communityFailed.length
    } else {
      for (const d of communityFailed) finalEvidence.push(d.item)
    }
    return { ...claim, evidence: finalEvidence }
  })
  return { draft: { ...rawDraft, claims }, repairedCount, droppedCount }
}

/**
 * Per-route circuit breaker for upstream saturation (timeouts, 5xx, queue 406).
 * Content-safety 406 and caller aborts never trip the breaker.
 */
export function createModelCircuitBreaker({ threshold = 3, cooldownMs = 180000, now = () => Date.now() } = {}) {
  const routes = new Map()
  const keyOf = (route, scope = '') => String(scope ? scope + ':' : '') + String(route?.provider ?? '') + '/' + String(route?.model ?? '')
  function view(route, scope) {
    const key = keyOf(route, scope)
    let s = routes.get(key)
    if (!s) { s = { failures: 0, openedUntil: 0, halfOpenBusy: false }; routes.set(key, s) }
    return s
  }
  return {
    canUse(route, scope) {
      if (!(threshold > 0)) return true
      return view(route, scope).openedUntil <= now()
    },
    recordSuccess(route, scope) {
      const s = view(route, scope)
      s.failures = 0
      s.openedUntil = 0
      s.halfOpenBusy = false
    },
    recordFailure(route, breakerWorthy, scope) {
      const s = view(route, scope)
      s.halfOpenBusy = false
      if (!breakerWorthy || !(threshold > 0)) return false
      s.failures += 1
      if (s.failures >= threshold) {
        s.openedUntil = now() + cooldownMs
        return true
      }
      return false
    },
    snapshot() {
      const out = {}
      for (const [key, s] of routes) out[key] = { failures: s.failures, openedUntil: s.openedUntil || null }
      return out
    },
  }
}

function safeDraftKey(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'unknown'
}

export function draftsDirOf(paths) {
  const localDir = paths?.localDir ?? path.join(paths?.sourceRoot ?? paths?.dataRoot ?? '.', 'local')
  return path.join(localDir, 'drafts')
}

export function saveEditorialDraft(paths, payload) {
  try {
    const dir = draftsDirOf(paths)
    fs.mkdirSync(dir, { recursive: true })
    const bvid = safeDraftKey(payload?.bvid)
    const file = path.join(dir, bvid + '.json')
    safeJsonWrite(file, { ...payload, bvid, savedAt: new Date().toISOString() })
    return { ok: true, file }
  } catch (cause) {
    return { ok: false, message: String(cause?.message ?? cause) }
  }
}

export function clearEditorialDraft(paths, bvid) {
  try {
    const file = path.join(draftsDirOf(paths), safeDraftKey(bvid) + '.json')
    if (fs.existsSync(file)) fs.unlinkSync(file)
    return true
  } catch { return false }
}
