/**
 * User-only model policy: authorization snapshot, lease verification and audit.
 *
 * The agent-facing settings tool may read model capabilities, but only the
 * human settings UI can change routes, effort, team runners or cost budgets.
 * Runtime code verifies the same normalized policy before every model call.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { normalizeEditorialSettings, hostDefaultSelection } from './model-profiles.js'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex')

export const MODEL_POLICY_USER_ONLY = 'MODEL_POLICY_USER_ONLY'
export const AUTHORIZED_ROUTE_CHANGED = 'AUTHORIZED_ROUTE_CHANGED'
export const EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED = 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED'

/** Fields an Agent may never write through bili_notes.settings.update. */
export function protectedModelPolicyFields(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.editorial)) return []
  const out = []
  for (const stage of ['assessment', 'synthesis']) {
    if (isPlainObject(payload.editorial[stage])) {
      // enabled controls whether a stage may spend at all, so it is part of the policy too.
      for (const key of ['enabled', 'model', 'teamCollaboration']) {
        if (Object.hasOwn(payload.editorial[stage], key)) out.push('editorial.' + stage + '.' + key)
      }
    }
  }
  if (Object.hasOwn(payload.editorial, 'runtime')) out.push('editorial.runtime')
  return out
}

function routeOf(settings, stage, ctx) {
  const explicit = settings[stage].model
  if (explicit.provider && explicit.model) {
    return {
      source: 'custom',
      provider: explicit.provider,
      model: explicit.model,
      reasoningEffort: explicit.reasoningEffort ?? null,
    }
  }
  const host = hostDefaultSelection(ctx) ?? {}
  return {
    source: 'host',
    provider: host.provider ?? null,
    model: host.model ?? null,
    reasoningEffort: host.effort ?? host.reasoningEffort ?? null,
  }
}

/** Stable, credential-free description of everything that authorizes model spend. */
export function editorialModelPolicy(config = {}, ctx = {}) {
  const settings = normalizeEditorialSettings(config)
  const runtime = settings.runtime
  return {
    version: 1,
    stages: {
      assessment: {
        route: routeOf(settings, 'assessment', ctx),
        enabled: settings.assessment.enabled === true,
        teamCollaboration: settings.assessment.teamCollaboration === true,
      },
      synthesis: {
        route: routeOf(settings, 'synthesis', ctx),
        enabled: settings.synthesis.enabled === true,
        teamCollaboration: settings.synthesis.teamCollaboration === true,
      },
    },
    runtime: {
      concurrency: runtime.concurrency,
      modelTimeoutRetries: runtime.modelTimeoutRetries,
      validationRetries: runtime.validationRetries,
      retryBackoffMs: runtime.retryBackoffMs,
      circuitBreakerThreshold: runtime.circuitBreakerThreshold,
      circuitBreakerCooldownMs: runtime.circuitBreakerCooldownMs,
      fallbackEnabled: runtime.fallbackEnabled === true,
      fallbackModels: runtime.fallbackModels,
      maxModelCallsPerRun: runtime.maxModelCallsPerRun,
      maxModelCallsPerBatch: runtime.maxModelCallsPerBatch,
    },
  }
}

export function editorialModelPolicyDigest(config = {}, ctx = {}) {
  return sha256(JSON.stringify(editorialModelPolicy(config, ctx)))
}

/** Create one policy lease for a single run or a whole poll batch. */
export function createModelPolicyLease(config = {}, ctx = {}) {
  const policy = editorialModelPolicy(config, ctx)
  return {
    version: 1,
    digest: sha256(JSON.stringify(policy)),
    policy,
    budget: { used: 0, maxCalls: policy.runtime.maxModelCallsPerBatch },
  }
}

export function verifyModelPolicyLease(lease, config = {}, ctx = {}) {
  if (!isPlainObject(lease) || typeof lease.digest !== 'string' || !isPlainObject(lease.policy)) {
    return { ok: false, code: AUTHORIZED_ROUTE_CHANGED, message: '缺少本次运行锁定的模型授权策略，已停止调用模型。' }
  }
  const current = editorialModelPolicyDigest(config, ctx)
  if (current !== lease.digest) {
    return {
      ok: false,
      code: AUTHORIZED_ROUTE_CHANGED,
      digest: current,
      message: '本次运行锁定的模型授权策略发生变化（模型、备用策略、团队模式或调用预算被修改）。已暂停，本次不会继续调用模型；请用户核对设置后重新发起。',
    }
  }
  return { ok: true, code: 'OK', message: '', digest: current }
}

function localDirOf(paths) {
  if (typeof paths?.localDir === 'string' && paths.localDir) return paths.localDir
  if (typeof paths?.dataRoot === 'string' && paths.dataRoot) return path.join(paths.dataRoot, 'local')
  if (typeof paths?.sourceRoot === 'string' && paths.sourceRoot) return path.join(paths.sourceRoot, 'local')
  return null
}

function appendAudit(paths, file, entry) {
  try {
    const dir = localDirOf(paths)
    // Never fall back to the process working directory: audit is optional, not a repo write.
    if (!dir) return false
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, file)
    fs.appendFileSync(target, JSON.stringify(entry) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

/** Append one model-policy audit event (change, denial, lease mismatch). Never throws. */
export function recordModelPolicyEvent(paths, entry = {}) {
  if (!isPlainObject(entry)) return false
  return appendAudit(paths, 'model-policy-audit.ndjson', { at: new Date().toISOString(), ...entry })
}

export function recordModelCall(paths, entry = {}) {
  if (!isPlainObject(entry)) return false
  return appendAudit(paths, 'model-calls.ndjson', { at: new Date().toISOString(), ...entry })
}

/** Redacted numeric-only usage projection. */
export function sanitizeModelUsage(usage) {
  if (!isPlainObject(usage)) return null
  const out = {}
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens', 'cost']) {
    const n = Number(usage[key])
    if (Number.isFinite(n) && n >= 0) out[key] = n
  }
  return Object.keys(out).length ? out : null
}

export function readModelCallAudit(paths, { limit = 200 } = {}) {
  try {
    const dir = localDirOf(paths)
    if (!dir) return []
    const file = path.join(dir, 'model-calls.ndjson')
    if (!fs.existsSync(file)) return []
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    return lines.slice(-Math.max(1, Math.min(5000, Number(limit) || 200))).map((line) => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
  } catch { return [] }
}
