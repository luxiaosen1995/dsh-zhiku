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
  // N3 (0.16.1): only finite positive numbers or non-blank numeric strings are
  // valid retry hints. Booleans, arrays ([600000] -> Number() 600000), objects
  // and whitespace strings must never coerce into a delay.
  const retryAfterMs = firstPositiveRetryAfter([
    result?.providerRetryAfterMs,
    result?.retryAfterMs,
    result?.failure?.providerRetryAfterMs,
    result?.failure?.retryAfterMs,
  ])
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

// F2: honor upstream Retry-After up to 5 minutes (no 30s truncation and no 120s
// cut of common 3–5 min cooldown hints); only pathological multi-hour values are
// bounded so one worker cannot be parked indefinitely. sleepWithSignal stays abortable.
const MAX_UPSTREAM_RETRY_DELAY_MS = 300000

function numericOrNull(value) {
  // Strict numeric parsing: never coerce booleans, arrays, objects or blank
  // strings through Number(). Accept finite non-negative numbers or non-blank
  // numeric strings only (mirrors model-runner numericHint).
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function firstPositiveRetryAfter(values) {
  for (const value of values) {
    const n = numericOrNull(value)
    if (n !== null && n > 0) return Math.round(n)
  }
  return 0
}

function retryAfterHeaderValue(headers) {
  if (!headers || typeof headers !== 'object') return undefined
  if (typeof headers.get === 'function') {
    try { return headers.get('retry-after') } catch { return undefined }
  }
  return headers['retry-after'] ?? headers['Retry-After']
}

function upstreamDelayCandidates(source, nowMs, depth = 0) {
  if (!source || typeof source !== 'object' || depth > 3) return []
  const delays = []
  for (const key of ['providerRetryAfterMs', 'retryAfterMs']) {
    const ms = numericOrNull(source[key])
    if (ms !== null) delays.push(ms)
  }
  const seconds = numericOrNull(source.retryAfter)
  if (seconds !== null) delays.push(seconds * 1000)
  else if (typeof source.retryAfter === 'string' && source.retryAfter.trim()) {
    const at = Date.parse(source.retryAfter)
    if (Number.isFinite(at)) delays.push(Math.max(0, at - nowMs))
  }
  const header = retryAfterHeaderValue(source.headers)
  const headerSeconds = numericOrNull(header)
  if (headerSeconds !== null) {
    delays.push(headerSeconds * 1000)
  } else if (typeof header === 'string' && header.trim()) {
    const at = Date.parse(header)
    if (Number.isFinite(at)) delays.push(Math.max(0, at - nowMs))
  }
  delays.push(...upstreamDelayCandidates(source.failure, nowMs, depth + 1))
  return delays
}

/**
 * Pure retry-delay policy: max(local backoff, upstream Retry-After hints).
 * Millisecond fields (`providerRetryAfterMs`, `retryAfterMs`) and second fields
 * (`retryAfter`, `headers['retry-after']`, numeric or HTTP-date) are read from
 * result, result.failure, failureClass and failureClass.failure. Upstream hints
 * are clamped to [0, 300000] ms (5 min) so realistic Retry-After values (30–300s)
 * are honored in full without truncation, while a pathological multi-hour hint
 * cannot hang a worker indefinitely.
 */
export function retryDelayMsForFailure({ localBackoffMs = 0, result = null, failureClass = null } = {}) {
  const local = numericOrNull(localBackoffMs) ?? 0
  const nowMs = Date.now()
  const upstreams = [
    ...upstreamDelayCandidates(result, nowMs),
    ...upstreamDelayCandidates(failureClass, nowMs),
  ].map((ms) => Math.min(MAX_UPSTREAM_RETRY_DELAY_MS, Math.max(0, ms)))
  return Math.round(Math.max(local, ...upstreams, 0))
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

const DEFAULT_TRANSCRIPT_STRIP_RE = /[\s\u00a0\u3000，。！？；：、,.!?;:'"“”‘’（）()【】\[\]《》<>—…·|]/g
const TRANSCRIPT_MAX_WINDOWS_PER_ITEM = 150
const TRANSCRIPT_MAX_TOTAL_WINDOWS = 1500
const TRANSCRIPT_MAX_WINDOW_CHARS = 600
const TRANSCRIPT_MAX_WARNINGS = 50

function defaultTranscriptNormalize(value) {
  return String(value ?? '').replace(DEFAULT_TRANSCRIPT_STRIP_RE, '')
}

function levenshteinDistance(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = new Int32Array(b.length + 1)
  let curr = new Int32Array(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) prev[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      curr[j] = v
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[b.length]
}

function lcsSubsequenceLength(a, b) {
  if (!a.length || !b.length) return 0
  let prev = new Int32Array(b.length + 1)
  let curr = new Int32Array(b.length + 1)
  for (let i = 1; i <= a.length; i += 1) {
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j += 1) {
      curr[j] = ca === b.charCodeAt(j - 1) ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1])
    }
    const tmp = prev
    prev = curr
    curr = tmp
    curr.fill(0)
  }
  return prev[b.length]
}

function bigramSet(text) {
  const out = new Set()
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2))
  return out
}

function buildTranscriptIndex(rows, normFn) {
  let joined = ''
  const positions = []
  for (let r = 0; r < rows.length; r += 1) {
    const text = String(rows[r]?.text ?? '')
    for (let c = 0; c < text.length; c += 1) {
      const piece = normFn(text[c])
      if (!piece) continue
      joined += piece
      for (let k = 0; k < piece.length; k += 1) positions.push({ row: r, char: c })
    }
  }
  return { joined, positions }
}

function sliceTranscriptExact(rows, startRow, startChar, endRow, endChar, normFn) {
  const endText = String(rows[endRow]?.text ?? '')
  let end = endChar
  while (end + 1 < endText.length && normFn(endText[end + 1]) === '') end += 1
  if (startRow === endRow) return String(rows[startRow]?.text ?? '').slice(startChar, end + 1)
  const parts = [String(rows[startRow]?.text ?? '').slice(startChar)]
  for (let r = startRow + 1; r < endRow; r += 1) parts.push(String(rows[r]?.text ?? ''))
  parts.push(endText.slice(0, end + 1))
  return parts.join('\n')
}

function findUniqueExactTranscriptQuote(quote, rows, index, normFn) {
  const wanted = normFn(quote)
  if (!wanted || !index) return null
  const first = index.joined.indexOf(wanted)
  if (first < 0) return null
  if (index.joined.indexOf(wanted, first + 1) >= 0) return null
  const startPos = index.positions[first]
  const endPos = index.positions[first + wanted.length - 1]
  if (!startPos || !endPos) return null
  return sliceTranscriptExact(rows, startPos.row, startPos.char, endPos.row, endPos.char, normFn)
}

// Callback convention: matchTranscriptQuote(quote, rows) -> matchSubtitleQuote
// result ({ ok, quoteText, ... }), or a verbatim string, or an object carrying
// quoteText / quote / text. Any throw or ok:false simply falls through to local
// matching; a candidate is NEVER accepted unless checkEvidence(candidate).ok.
function matchTranscriptViaCallback(fn, quote, rows) {
  if (typeof fn !== 'function') return null
  try {
    const result = fn(quote, rows)
    if (!result) return null
    if (typeof result === 'string') return result.trim() ? result : null
    if (isPlainObject(result) || typeof result === 'object') {
      if (result.ok === false) return null
      const text = result.quoteText ?? result.quote ?? result.text
      return typeof text === 'string' && text.trim() ? text : null
    }
  } catch { /* optional callback failure falls through to local alignment */ }
  return null
}

function fuzzyMatchTranscript(quoteNorm, rows, rowNorms, threshold, margin, budget) {
  if (quoteNorm.length < 6 || !rows.length || budget.remaining <= 0) return null
  const queryBigrams = bigramSet(quoteNorm)
  const qSlice = quoteNorm.slice(0, 300)
  const seedScores = []
  for (let i = 0; i < rows.length; i += 1) {
    const rowNorm = rowNorms[i]
    let overlap = 0
    if (rowNorm) {
      for (const gram of queryBigrams) if (rowNorm.includes(gram)) overlap += 1
    }
    if (overlap > 0) seedScores.push({ index: i, overlap })
  }
  if (!seedScores.length) return null
  seedScores.sort((a, b) => b.overlap - a.overlap || a.index - b.index)
  const seeds = seedScores.slice(0, 12).map((s) => s.index)

  const windows = new Map()
  for (const seed of seeds) {
    for (let span = 1; span <= 6; span += 1) {
      const minStart = Math.max(0, seed - span + 1)
      const maxStart = Math.min(seed, rows.length - span)
      for (let start = minStart; start <= maxStart; start += 1) {
        const end = start + span - 1
        const key = `${start}:${end}`
        if (windows.has(key)) continue
        const text = rows.slice(start, end + 1).map((row) => String(row?.text ?? '')).join('\n')
        if (text.length > TRANSCRIPT_MAX_WINDOW_CHARS) continue
        const normText = rowNorms.slice(start, end + 1).join('')
        let overlap = 0
        for (const gram of queryBigrams) if (normText.includes(gram)) overlap += 1
        const cheapScore = queryBigrams.size ? overlap / queryBigrams.size : 0
        windows.set(key, { start, end, text, normText, cheapScore })
      }
    }
  }
  const candidates = [...windows.values()]
    .sort((a, b) => b.cheapScore - a.cheapScore || (a.end - a.start) - (b.end - b.start) || a.start - b.start)
    .slice(0, Math.min(TRANSCRIPT_MAX_WINDOWS_PER_ITEM, budget.remaining))

  const scored = []
  for (const win of candidates) {
    budget.remaining -= 1
    const wSlice = win.normText.slice(0, TRANSCRIPT_MAX_WINDOW_CHARS)
    if (!wSlice) continue
    const levSim = 1 - levenshteinDistance(qSlice, wSlice) / Math.max(qSlice.length, wSlice.length, 1)
    const lcsCover = lcsSubsequenceLength(qSlice, wSlice) / qSlice.length
    const score = 0.5 * levSim + 0.5 * lcsCover
    scored.push({ ...win, score })
  }
  if (!scored.length) return null
  scored.sort((a, b) => b.score - a.score || (a.end - a.start) - (b.end - b.start) || a.start - b.start)
  const best = scored[0]
  if (!(best.score >= threshold)) return null
  const bestSpan = best.end - best.start + 1
  const second = scored.slice(1).find((other) => {
    const overlapRows = Math.max(0, Math.min(best.end, other.end) - Math.max(best.start, other.start) + 1)
    const otherSpan = other.end - other.start + 1
    return overlapRows * 2 <= Math.min(bestSpan, otherSpan)
  })
  const secondScore = second ? second.score : 0
  if (best.score - secondScore < margin) return null
  return { quote: best.text, score: best.score }
}

/**
 * Deterministic repair of evidence quotes against source rows. Community
 * quotes snap to row.text; transcript quotes align to verbatim subtitle slices
 * via callback/local exact match first, then conservative fuzzy window match
 * (threshold >= 0.8 and non-overlapping margin). Unrepairable transcript and
 * external evidence are NEVER silently dropped. Every accepted candidate must
 * pass checkEvidence(candidate).ok.
 */
export function repairDraftEvidence(rawDraft, {
  pack,
  checkEvidence,
  normalize,
  dropUnrepairable = true,
  transcriptRows,
  matchTranscriptQuote,
  transcriptFuzzyThreshold = 0.85,
  transcriptFuzzyMargin = 0.03,
} = {}) {
  if (!isPlainObject(rawDraft) || !Array.isArray(rawDraft.claims) || !pack) return { draft: rawDraft, repairedCount: 0, droppedCount: 0 }
  const norm = typeof normalize === 'function' ? normalize : (s) => String(s ?? '').replace(/\s+/g, '')
  const normTranscript = typeof normalize === 'function'
    ? (s) => String(normalize(s) ?? '')
    : defaultTranscriptNormalize
  const check = typeof checkEvidence === 'function' ? checkEvidence : () => ({ ok: false })
  const tRows = Array.isArray(transcriptRows)
    ? transcriptRows
    : (Array.isArray(pack.transcriptRows) ? pack.transcriptRows : [])
  const threshold = Math.min(1, Math.max(0.8, Number.isFinite(Number(transcriptFuzzyThreshold)) ? Number(transcriptFuzzyThreshold) : 0.85))
  const margin = Number.isFinite(Number(transcriptFuzzyMargin)) && Number(transcriptFuzzyMargin) >= 0 ? Number(transcriptFuzzyMargin) : 0.03

  let transcriptIndex = null
  let rowNorms = null
  const fuzzyBudget = { remaining: TRANSCRIPT_MAX_TOTAL_WINDOWS }
  const lists = { danmaku: Array.isArray(pack.danmaku) ? pack.danmaku : [], comment: Array.isArray(pack.comments) ? pack.comments : [] }
  let repairedCount = 0
  let droppedCount = 0
  let transcriptRepairedCount = 0
  const warnings = []

  const claims = rawDraft.claims.map((claim, claimIndex) => {
    if (!isPlainObject(claim) || !Array.isArray(claim.evidence)) return claim
    const kept = []
    const deferred = []
    for (const item of claim.evidence) {
      if (check(item).ok) {
        kept.push(item)
        continue
      }
      const channel = isPlainObject(item) ? item.channel : null
      if (channel === 'transcript') {
        let candidate = null
        let warningCode = null
        const rawQuote = typeof item.quote === 'string' ? item.quote : ''
        if (rawQuote.trim() && tRows.length) {
          const callbackText = matchTranscriptViaCallback(matchTranscriptQuote, rawQuote, tRows)
          if (callbackText) {
            const cand = { ...item, quote: callbackText }
            if (check(cand).ok) { candidate = cand; warningCode = 'QUOTE_EXACT_ALIGNED_TRANSCRIPT' }
          }
          if (!candidate) {
            if (!transcriptIndex) transcriptIndex = buildTranscriptIndex(tRows, normTranscript)
            const localText = findUniqueExactTranscriptQuote(rawQuote, tRows, transcriptIndex, normTranscript)
            if (localText) {
              const cand = { ...item, quote: localText }
              if (check(cand).ok) { candidate = cand; warningCode = 'QUOTE_EXACT_ALIGNED_TRANSCRIPT' }
            }
          }
          if (!candidate) {
            if (!rowNorms) rowNorms = tRows.map((row) => normTranscript(String(row?.text ?? '')))
            const fuzzy = fuzzyMatchTranscript(normTranscript(rawQuote), tRows, rowNorms, threshold, margin, fuzzyBudget)
            if (fuzzy) {
              const cand = { ...item, quote: fuzzy.quote }
              if (check(cand).ok) { candidate = cand; warningCode = 'QUOTE_FUZZY_ALIGNED_TRANSCRIPT' }
            }
          }
        }
        if (candidate) {
          kept.push(candidate)
          repairedCount += 1
          transcriptRepairedCount += 1
          if (warningCode && warnings.length < TRANSCRIPT_MAX_WARNINGS) warnings.push(`${warningCode}:${claimIndex}`)
        } else {
          deferred.push({ item, repairable: false })
        }
        continue
      }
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
        if (ratio >= 0.4 && check(cand).ok) candidate = cand
      }
      if (!candidate && quoteNorm) {
        // Model often gets the right quote but a wrong d_xxx / c_xxx index.
        const matchRow = rows.find((r) => r && norm(r.text).includes(quoteNorm))
        if (matchRow) {
          const cand = { ...item, id: matchRow.id, quote: matchRow.text }
          if (check(cand).ok) candidate = cand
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
  return {
    draft: { ...rawDraft, claims },
    repairedCount,
    droppedCount,
    ...(transcriptRepairedCount > 0 ? { transcriptRepairedCount } : {}),
    ...(warnings.length ? { warnings } : {}),
  }
}

/**
 * Extract 0-based draft.claims indices from validation error strings/objects.
 * Real orchestrator paths use `claims[<0-based index>]` (mapped in askJson to
 * `claims[3].evidence[1]: ...`); `claim_<N>` ids are 1-based so N is decremented.
 * Returns null when nothing safe can be located or any referenced index is out
 * of range, so the caller falls back to a full retry rather than patching blind.
 */
export function extractFailingClaimIndices(errors, draft) {
  const claims = Array.isArray(draft?.claims) ? draft.claims : null
  if (!Array.isArray(errors) || !errors.length || !claims) return null
  const found = new Set()
  let sawAnyToken = false
  for (const error of errors) {
    const text = typeof error === 'string'
      ? error
      : `${String(error?.path ?? '')}: ${String(error?.message ?? '')}`
    for (const match of text.matchAll(/\bclaims\[(\d+)\]/g)) {
      sawAnyToken = true
      const index = Number(match[1])
      if (index < 0 || index >= claims.length) return null
      found.add(index)
    }
    for (const match of text.matchAll(/\bclaim_(\d+)\b/g)) {
      sawAnyToken = true
      const index = Number(match[1]) - 1
      if (index < 0 || index >= claims.length) return null
      found.add(index)
    }
  }
  if (!sawAnyToken || !found.size) return null
  return [...found].sort((a, b) => a - b)
}

/**
 * Build a compact retry pack containing only failing claims and the evidence
 * rows they need. `targetClaims` lives on subsetPack as
 * `[{ index, claim }]` so the model can return a patch with `targetIndices`.
 */
export function buildClaimPatchRetryContext(pack, draft, failingIndices, { contextRows = 3, maxChars = 60000 } = {}) {
  const sourcePack = isPlainObject(pack) ? pack : {}
  const allTranscript = Array.isArray(sourcePack.transcriptRows) ? sourcePack.transcriptRows : []
  const allDanmaku = Array.isArray(sourcePack.danmaku) ? sourcePack.danmaku : []
  const allComments = Array.isArray(sourcePack.comments) ? sourcePack.comments : []
  const allExternal = Array.isArray(sourcePack.external) ? sourcePack.external : []
  const claims = Array.isArray(draft?.claims) ? draft.claims : []
  const safeFailing = [...new Set((Array.isArray(failingIndices) ? failingIndices : []).filter(
    (i) => Number.isInteger(i) && i >= 0 && i < claims.length,
  ))].sort((a, b) => a - b)
  const context = Number.isInteger(contextRows) && contextRows >= 0 ? contextRows : 3
  const budgetChars = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : 60000
  const targetClaims = safeFailing.map((index) => ({ index, claim: claims[index] }))

  const evidenceIds = { danmaku: new Set(), comment: new Set(), externalUrls: new Set() }
  const transcriptQuotes = []
  for (const { claim } of targetClaims) {
    for (const ev of (Array.isArray(claim?.evidence) ? claim.evidence : [])) {
      if (!isPlainObject(ev)) continue
      if (ev.channel === 'danmaku' && ev.id !== undefined) evidenceIds.danmaku.add(ev.id)
      if (ev.channel === 'comment' && ev.id !== undefined) evidenceIds.comment.add(ev.id)
      if (ev.channel === 'external' && typeof ev.url === 'string' && ev.url) evidenceIds.externalUrls.add(ev.url)
      if (ev.channel === 'transcript' && typeof ev.quote === 'string' && ev.quote.trim()) transcriptQuotes.push(ev.quote)
    }
  }

  const danmaku = allDanmaku.filter((row) => evidenceIds.danmaku.has(row?.id))
  const comments = allComments.filter((row) => evidenceIds.comment.has(row?.id))
  const external = allExternal.filter((row) => evidenceIds.externalUrls.has(row?.url))

  const hasTranscriptNeed = transcriptQuotes.length > 0
  let selectedIndices = []
  let fellBackToFullTranscript = false
  if (hasTranscriptNeed && allTranscript.length) {
    const included = new Set()
    let unmatchedQuote = false
    for (const quote of transcriptQuotes) {
      const qNorm = defaultTranscriptNormalize(quote)
      const matched = []
      for (let i = 0; i < allTranscript.length; i += 1) {
        const rowNorm = defaultTranscriptNormalize(allTranscript[i]?.text)
        if (qNorm && rowNorm && (rowNorm.includes(qNorm) || quoteOverlapRatio(qNorm, rowNorm) >= 0.5)) matched.push(i)
      }
      if (!matched.length) { unmatchedQuote = true; continue }
      for (const idx of matched) {
        for (let k = Math.max(0, idx - context); k <= Math.min(allTranscript.length - 1, idx + context); k += 1) included.add(k)
      }
    }
    if (unmatchedQuote) {
      // Any unlocatable transcript quote needs the full transcript available;
      // maxChars budget enforcement below still protects pathological lengths.
      fellBackToFullTranscript = true
      selectedIndices = allTranscript.map((_, i) => i)
    } else {
      selectedIndices = [...included].sort((a, b) => a - b)
    }
  }

  const warnings = Array.isArray(sourcePack.warnings) ? [...sourcePack.warnings] : []
  const buildSubset = (rowIndices, communitySubset = null) => ({
    video: sourcePack.video ?? {},
    transcriptRows: rowIndices.map((i) => allTranscript[i]),
    danmaku: communitySubset?.danmaku ?? danmaku,
    comments: communitySubset?.comments ?? comments,
    external: communitySubset?.external ?? external,
    ...(sourcePack.provenance !== undefined ? { provenance: sourcePack.provenance } : {}),
    ...(sourcePack.fetchedAt !== undefined ? { fetchedAt: sourcePack.fetchedAt } : {}),
    warnings: [...warnings],
    targetClaims,
  })

  let rowIndices = selectedIndices
  let communitySubset = { danmaku, comments, external }
  let subsetPack = buildSubset(rowIndices, communitySubset)
  let truncated = false
  // Enforce maxChars without mutating inputs: drop tail/head transcript chunks
  // evenly from the end (recording a warning), then trim community/external rows
  // only if tiny budgets demand it.
  const sizeOf = (packValue) => JSON.stringify(packValue).length
  const shrinkToBudget = () => {
    while (sizeOf(subsetPack) > budgetChars && rowIndices.length > 0) {
      truncated = true
      const dropCount = Math.max(1, Math.ceil(rowIndices.length / 10))
      rowIndices = rowIndices.slice(0, Math.max(0, rowIndices.length - dropCount))
      subsetPack = buildSubset(rowIndices, communitySubset)
    }
    for (const key of ['external', 'danmaku', 'comments']) {
      while (sizeOf(subsetPack) > budgetChars && communitySubset[key].length > 0) {
        truncated = true
        const nextRows = communitySubset[key].slice(0, Math.max(0, communitySubset[key].length - Math.max(1, Math.ceil(communitySubset[key].length / 4))))
        communitySubset = { ...communitySubset, [key]: nextRows }
        subsetPack = buildSubset(rowIndices, communitySubset)
      }
    }
  }
  shrinkToBudget()
  if (fellBackToFullTranscript && !warnings.includes('RETRY_CONTEXT_FULL_TRANSCRIPT')) warnings.push('RETRY_CONTEXT_FULL_TRANSCRIPT')
  if (truncated && !warnings.includes('RETRY_CONTEXT_TRUNCATED')) warnings.push('RETRY_CONTEXT_TRUNCATED')
  if (fellBackToFullTranscript || truncated) {
    subsetPack = { ...subsetPack, warnings: [...warnings] }
    shrinkToBudget()
  }
  return { pack: subsetPack, failingIndices: safeFailing }
}

/**
 * Apply a partial claim patch without mutating inputs. Target index for
 * patch.claims[j] is patch.targetIndices[j] when targetIndices is an array,
 * else allowedIndices[j] when allowedIndices is an array, else positional j.
 * Missing/surplus slots are ignored (never wrap onto earlier indices). Only indices inside
 * allowedIndices (when non-null) and within originalDraft.claims bounds are
 * replaced; everything else is counted in ignoredCount. Top-level fields are
 * adopted only when present with valid types.
 */
export function applyClaimPatch(originalDraft, patch, { allowedIndices = null } = {}) {
  const originalClaims = Array.isArray(originalDraft?.claims) ? originalDraft.claims : []
  if (!isPlainObject(originalDraft) || !isPlainObject(patch) || !Array.isArray(patch.claims)) {
    return { draft: originalDraft, appliedCount: 0, ignoredCount: Array.isArray(patch?.claims) ? patch.claims.length : 0 }
  }
  const allowedSet = Array.isArray(allowedIndices) ? new Set(allowedIndices) : null
  const nextClaims = [...originalClaims]
  let appliedCount = 0
  let ignoredCount = 0
  patch.claims.forEach((item, position) => {
    // Once targetIndices or an allowedIndices array is supplied, each patch
    // entry consumes exactly its corresponding slot; surplus entries never
    // wrap around into earlier allowed indices.
    const targetIndex = Array.isArray(patch.targetIndices)
      ? patch.targetIndices[position]
      : Array.isArray(allowedIndices)
        ? allowedIndices[position]
        : position
    const permitted = Number.isInteger(targetIndex)
      && targetIndex >= 0
      && targetIndex < originalClaims.length
      && (allowedSet === null || allowedSet.has(targetIndex))
    if (!permitted || !isPlainObject(item)) {
      ignoredCount += 1
      return
    }
    nextClaims[targetIndex] = { ...originalClaims[targetIndex], ...item }
    appliedCount += 1
  })
  const draft = { ...originalDraft, claims: nextClaims }
  if (typeof patch.title === 'string') draft.title = patch.title
  if (typeof patch.overview === 'string') draft.overview = patch.overview
  if (isPlainObject(patch.templateData)) draft.templateData = patch.templateData
  if (Array.isArray(patch.conflicts)) draft.conflicts = patch.conflicts
  return { draft, appliedCount, ignoredCount }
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
