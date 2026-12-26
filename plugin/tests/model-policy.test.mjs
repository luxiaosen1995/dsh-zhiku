/** User-only model policy: protected fields, stable digests, lease verification and audit safety. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { normalizeEditorialSettings, validateEditorialPatch } from '../src/model-profiles.js'
import {
  MODEL_POLICY_USER_ONLY, AUTHORIZED_ROUTE_CHANGED, protectedModelPolicyFields,
  editorialModelPolicy, editorialModelPolicyDigest, createModelPolicyLease, verifyModelPolicyLease,
  sanitizeModelUsage, recordModelCall, recordModelPolicyEvent, readModelCallAudit,
} from '../src/model-policy.js'

const clone = (value) => JSON.parse(JSON.stringify(value))
const host = (provider, model, reasoningEffort) => ({ agentDefaultModel: { currentSelection: () => ({ provider, model, reasoningEffort }) } })
const baseConfig = () => ({
  editorial: {
    assessment: { enabled: true, threshold: 60, model: { provider: null, model: null, reasoningEffort: 'low' }, teamCollaboration: false },
    synthesis: { enabled: true, tier: 'basic', model: { provider: 'magpie', model: 'writer-m', reasoningEffort: 'max' }, teamCollaboration: false },
    runtime: { fallbackModels: [{ provider: 'alt', model: 'backup-m', reasoningEffort: 'low' }] },
  },
})

test('protectedModelPolicyFields covers every stage spend switch, routes, team and whole runtime even when malformed', () => {
  assert.equal(MODEL_POLICY_USER_ONLY, 'MODEL_POLICY_USER_ONLY')
  for (const value of [null, undefined, [], 'x', {}, { editorial: null }, { editorial: [] }, { editorial: { assessment: { threshold: 70 }, synthesis: { prompt: { user: 'hi' } } } }, { reading: { receiptDefaultOpen: false } }]) {
    assert.deepEqual(protectedModelPolicyFields(value), [])
  }
  assert.deepEqual(protectedModelPolicyFields({ editorial: { assessment: { model: { provider: null, model: null }, threshold: 80 }, synthesis: { enabled: false, teamCollaboration: false }, runtime: { concurrency: 1 } } }), [
    'editorial.assessment.model', 'editorial.synthesis.enabled', 'editorial.synthesis.teamCollaboration', 'editorial.runtime',
  ])
  // Presence matters: even null/undefined values cannot be smuggled as a reset attempt.
  assert.deepEqual(protectedModelPolicyFields({ editorial: { runtime: null } }), ['editorial.runtime'])
  assert.deepEqual(protectedModelPolicyFields({ editorial: { synthesis: { model: null } } }), ['editorial.synthesis.model'])
  assert.deepEqual(protectedModelPolicyFields({ editorial: { assessment: { teamCollaboration: 'no' } } }), ['editorial.assessment.teamCollaboration'])
})

test('runtime normalization defaults fallback off even with a saved list; malformed values repair conservatively', () => {
  const defaults = normalizeEditorialSettings({}).runtime
  assert.equal(defaults.fallbackEnabled, false)
  assert.deepEqual(defaults.fallbackModels, [])
  assert.equal(defaults.maxModelCallsPerRun, 8)
  assert.equal(defaults.maxModelCallsPerBatch, 200)
  const savedOld = normalizeEditorialSettings({ runtime: { fallbackEnabled: undefined, fallbackModels: [{ provider: 'p', model: 'm' }] } }).runtime
  assert.equal(savedOld.fallbackEnabled, false, 'missing legacy switch is off')
  assert.equal(savedOld.fallbackModels.length, 1, 'dormant list is preserved but not armed')
  assert.equal(normalizeEditorialSettings({ runtime: { fallbackEnabled: 'true' } }).runtime.fallbackEnabled, false, 'only boolean true opts in')
  assert.equal(normalizeEditorialSettings({ runtime: { fallbackEnabled: 1 } }).runtime.fallbackEnabled, false)
  assert.equal(normalizeEditorialSettings({ runtime: { fallbackEnabled: true } }).runtime.fallbackEnabled, true)
  assert.equal(normalizeEditorialSettings({ runtime: { maxModelCallsPerRun: 0, maxModelCallsPerBatch: 999999 } }).runtime.maxModelCallsPerRun, 8)
  assert.equal(normalizeEditorialSettings({ runtime: { maxModelCallsPerRun: 0, maxModelCallsPerBatch: 999999 } }).runtime.maxModelCallsPerBatch, 200)
  assert.equal(normalizeEditorialSettings({ runtime: { maxModelCallsPerRun: 32, maxModelCallsPerBatch: 5000 } }).runtime.maxModelCallsPerRun, 32)
  assert.equal(normalizeEditorialSettings({ runtime: { maxModelCallsPerBatch: 5000 } }).runtime.maxModelCallsPerBatch, 5000)
})

test('saved runtime validation accepts explicit opt-in and budgets, rejects wrong types/out-of-range', () => {
  const ok = validateEditorialPatch({ runtime: { fallbackEnabled: true, maxModelCallsPerRun: 1, maxModelCallsPerBatch: 5000, fallbackModels: [{ provider: 'p', model: 'm' }] } })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.patch.runtime.fallbackEnabled, true)
  assert.equal(ok.patch.runtime.maxModelCallsPerRun, 1)
  assert.equal(ok.patch.runtime.maxModelCallsPerBatch, 5000)
  for (const bad of [
    { fallbackEnabled: 'true' }, { fallbackEnabled: 1 }, { fallbackEnabled: null },
    { maxModelCallsPerRun: 0 }, { maxModelCallsPerRun: 33 }, { maxModelCallsPerRun: 1.5 }, { maxModelCallsPerRun: '8' },
    { maxModelCallsPerBatch: 0 }, { maxModelCallsPerBatch: 5001 }, { maxModelCallsPerBatch: 2.5 },
    { fallbackModels: Array.from({ length: 5 }, (_, i) => ({ provider: 'p', model: 'm' + i })) },
  ]) {
    const checked = validateEditorialPatch({ runtime: bad })
    assert.equal(checked.ok, false, JSON.stringify(bad))
    assert.equal(checked.code, 'INVALID_EDITORIAL_RUNTIME')
  }
})

test('policy is stable and credential-free; digest changes when any spend authorization changes, not for prompt/threshold tweaks', () => {
  const ctx = host('magpie', 'host-m', 'high')
  const config = baseConfig()
  const policy = editorialModelPolicy(config, ctx)
  assert.equal(policy.version, 1)
  assert.deepEqual(policy.stages.assessment.route, { source: 'host', provider: 'magpie', model: 'host-m', reasoningEffort: 'high' })
  assert.equal(policy.stages.assessment.route.reasoningEffort, 'high', 'legacy low under host-follow never becomes the authorized effort')
  assert.deepEqual(policy.stages.synthesis.route, { source: 'custom', provider: 'magpie', model: 'writer-m', reasoningEffort: 'max' })
  assert.equal(policy.runtime.fallbackEnabled, false)
  assert.equal(policy.runtime.fallbackModels.length, 1)
  assert.equal(policy.runtime.maxModelCallsPerBatch, 200)
  const baseline = editorialModelPolicyDigest(config, ctx)
  assert.equal(baseline, editorialModelPolicyDigest(clone(config), host('magpie', 'host-m', 'high')))
  assert.equal(baseline.length, 64)
  const changed = [
    (c) => { c.editorial.assessment.model = { provider: 'other', model: 'assess-m', reasoningEffort: 'low' } },
    (c) => { c.editorial.assessment.model = { provider: 'magpie', model: 'host-m', reasoningEffort: 'low' } },
    (c) => { c.editorial.synthesis.model.reasoningEffort = 'high' },
    (c) => { c.editorial.synthesis.model.model = 'writer-2' },
    (c) => { c.editorial.assessment.enabled = false },
    (c) => { c.editorial.synthesis.enabled = false },
    (c) => { c.editorial.assessment.teamCollaboration = true },
    (c) => { c.editorial.synthesis.teamCollaboration = true },
    (c) => { c.editorial.runtime.fallbackEnabled = true },
    (c) => { c.editorial.runtime.fallbackModels.push({ provider: 'alt', model: 'third-m' }) },
    (c) => { c.editorial.runtime.maxModelCallsPerRun = 9 },
    (c) => { c.editorial.runtime.maxModelCallsPerBatch = 201 },
    (c) => { c.editorial.runtime.concurrency = 4 },
    (c) => { c.editorial.runtime.modelTimeoutRetries = 3 },
    (c) => { c.editorial.runtime.validationRetries = 3 },
    (c) => { c.editorial.runtime.retryBackoffMs = 3001 },
    (c) => { c.editorial.runtime.circuitBreakerThreshold = 4 },
    (c) => { c.editorial.runtime.circuitBreakerCooldownMs = 180001 },
  ]
  for (const mutate of changed) {
    const next = clone(config)
    mutate(next)
    assert.notEqual(editorialModelPolicyDigest(next, ctx), baseline, mutate.toString())
  }
  assert.notEqual(editorialModelPolicyDigest(config, host('magpie', 'host-m', 'max')), baseline, 'host selection effort is frozen in the digest')
  assert.notEqual(editorialModelPolicyDigest(config, host('alt', 'host-m', 'high')), baseline, 'host selection provider is frozen')
  for (const mutate of [
    (c) => { c.editorial.assessment.threshold = 80 },
    (c) => { c.editorial.synthesis.tier = 'web' },
    (c) => { c.editorial.assessment.prompt = { system: 'custom prompt', user: 'custom user' } },
    (c) => { c.secretApiKey = 'not-part-of-policy' },
  ]) {
    const next = clone(config)
    mutate(next)
    assert.equal(editorialModelPolicyDigest(next, ctx), baseline, 'non-policy fields do not invalidate the lease')
  }
  assert.equal(JSON.stringify(policy).includes('secretApiKey'), false)
})

test('lease freezes policy digest and batch budget; verification rejects missing leases and any policy drift', () => {
  const ctx = host('magpie', 'host-m', 'high')
  const config = baseConfig()
  const a = createModelPolicyLease(config, ctx)
  const b = createModelPolicyLease(clone(config), host('magpie', 'host-m', 'high'))
  assert.equal(a.version, 1)
  assert.equal(a.digest, b.digest)
  assert.deepEqual(a.budget, { used: 0, maxCalls: 200 })
  assert.equal(a.budget.used, 0, 'leases are independent')
  assert.equal(verifyModelPolicyLease(a, config, ctx).ok, true)
  assert.equal(verifyModelPolicyLease(a, clone(config), ctx).digest, a.digest)
  const next = clone(config)
  next.editorial.runtime.maxModelCallsPerBatch = 30
  const drift = verifyModelPolicyLease(a, next, ctx)
  assert.equal(drift.ok, false)
  assert.equal(drift.code, AUTHORIZED_ROUTE_CHANGED)
  assert.equal(drift.digest, editorialModelPolicyDigest(next, ctx))
  assert.notEqual(drift.digest, a.digest)
  for (const missing of [null, undefined, {}, { digest: a.digest }, { policy: a.policy }]) {
    const checked = verifyModelPolicyLease(missing, config, ctx)
    assert.equal(checked.ok, false)
    assert.equal(checked.code, AUTHORIZED_ROUTE_CHANGED)
  }
})

test('sanitizeModelUsage keeps only finite non-negative numeric usage fields', () => {
  assert.equal(sanitizeModelUsage(null), null)
  assert.equal(sanitizeModelUsage([]), null)
  assert.equal(sanitizeModelUsage({}), null)
  assert.equal(sanitizeModelUsage({ prompt_tokens: 5, raw: 'x' }), null)
  assert.deepEqual(sanitizeModelUsage({ inputTokens: '12', outputTokens: -1, cacheReadTokens: 0, cost: Infinity, totalTokens: 'abc', raw: 'secret', nested: { a: 1 } }), { inputTokens: 12, cacheReadTokens: 0 })
  assert.deepEqual(sanitizeModelUsage({ inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3, reasoningTokens: 4, totalTokens: 10, cost: 0.5 }), { inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3, reasoningTokens: 4, totalTokens: 10, cost: 0.5 })
})

test('NDJSON call/policy audit appends, reads bounded tail, and write failures never throw into model execution', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-policy-audit-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = { localDir: path.join(dir, 'local') }
  assert.equal(recordModelCall(paths, { kind: 'model-call', runId: 'r1', stage: 'assessment', usage: sanitizeModelUsage({ inputTokens: 3 }) }), true)
  assert.equal(recordModelCall(paths, { kind: 'model-call', runId: 'r1', stage: 'synthesis', ok: false }), true)
  assert.equal(recordModelPolicyEvent(paths, { kind: 'model-policy-denied', actor: 'agent-tool', fields: ['editorial.runtime'] }), true)
  const calls = readModelCallAudit(paths, { limit: 1 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].stage, 'synthesis')
  assert.ok(typeof calls[0].at === 'string')
  const policyRows = fs.readFileSync(path.join(paths.localDir, 'model-policy-audit.ndjson'), 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  assert.equal(policyRows.length, 1)
  assert.equal(policyRows[0].kind, 'model-policy-denied')
  const blocker = path.join(dir, 'plain-file')
  fs.writeFileSync(blocker, 'x', 'utf8')
  assert.equal(recordModelCall({ localDir: path.join(blocker, 'cannot-mkdir') }, { kind: 'model-call' }), false)
  assert.equal(recordModelPolicyEvent({ localDir: path.join(blocker, 'cannot-mkdir') }, { kind: 'model-policy-change' }), false)
  assert.equal(recordModelCall(paths, null), false)
  assert.equal(recordModelCall({}, { kind: 'no-path-must-not-write-cwd' }), false, 'missing paths never falls back to process cwd')
  assert.equal(recordModelPolicyEvent(undefined, { kind: 'no-path' }), false)
  assert.deepEqual(readModelCallAudit({}), [])
  assert.equal(fs.existsSync(path.join(process.cwd(), 'local')), false, 'tests never create a local audit directory inside the plugin checkout')
  assert.deepEqual(readModelCallAudit({ localDir: path.join(blocker, 'missing') }), [])
})
