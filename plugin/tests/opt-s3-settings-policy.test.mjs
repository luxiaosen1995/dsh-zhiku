/**
 * S3 D4 model catalog TTL cache + editorialRuntimeInfo sections and
 * S3 E5 semantic settings confirmation gate. Offline only.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  clearEditorialModelCatalogCache, discoverEditorialModels, editorialRuntimeInfo,
} from '../src/model-profiles.js'
import {
  MODEL_POLICY_USER_ONLY, SEMANTIC_SETTINGS_CONFIRM_REQUIRED, protectedModelPolicyFields,
  protectedSemanticFields, recordModelPolicyEvent, semanticConfirmationVerdict,
} from '../src/model-policy.js'

function makeFakeCtx({ failProvidersOnce = false } = {}) {
  let failProviders = failProvidersOnce
  const calls = { providers: 0, models: 0, infos: 0 }
  const llm = {
    listProviders() {
      calls.providers += 1
      if (failProviders) {
        failProviders = false
        throw new Error('temporary host catalog outage')
      }
      return [{ id: 'host', name: 'Host' }, { id: 'alt', name: 'Alt' }]
    },
    async listModels(provider) {
      calls.models += 1
      return provider === 'host' ? [{ id: 'host-m', name: 'Host M' }] : [{ id: 'alt-m', name: 'Alt M' }]
    },
    async resolveModelInfo(provider, model) {
      calls.infos += 1
      return { provider, id: model, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } }
    },
    stream() { throw new Error('never called') },
  }
  const ctx = { llm, agentDefaultModel: { currentSelection: () => ({ provider: 'host', model: 'host-m' }) } }
  return { ctx, calls }
}

test('D4 discoverEditorialModels: cache opt-in (default false), merges concurrent calls, forceRefresh and WeakMap isolation', async () => {
  clearEditorialModelCatalogCache()
  const { ctx, calls } = makeFakeCtx()

  for (let i = 0; i < 3; i += 1) {
    const plain = await discoverEditorialModels(ctx, {})
    assert.equal(plain.ok, true)
  }
  assert.equal(calls.providers, 3, 'default cache:false reloads every direct call')
  assert.equal(calls.models, 6)

  const [a, b, c] = await Promise.all([
    discoverEditorialModels(ctx, { cache: true }),
    discoverEditorialModels(ctx, { cache: true }),
    discoverEditorialModels(ctx, { cache: true }),
  ])
  assert.equal(calls.providers, 4, 'concurrent cached calls share one in-flight load')
  assert.equal(a, b)
  assert.equal(b, c)
  await discoverEditorialModels(ctx, { cache: true })
  assert.equal(calls.providers, 4, 'fresh cache hit does not reload')

  const forced = await discoverEditorialModels(ctx, { cache: true, forceRefresh: true })
  assert.equal(calls.providers, 5, 'forceRefresh bypasses fresh cache')
  assert.notEqual(forced, a)
  assert.equal((await discoverEditorialModels(ctx, { cache: true })).providers.length, 2)

  const other = makeFakeCtx()
  await discoverEditorialModels(other.ctx, { cache: true })
  assert.equal(other.calls.providers, 1, 'different ctx.llm reference never shares cache')

  clearEditorialModelCatalogCache()
  await discoverEditorialModels(ctx, { cache: true })
  assert.equal(calls.providers, 6, 'clearEditorialModelCatalogCache empties cached entries')
})

test('D4 discoverEditorialModels: TTL expiry (with clamping) via injected clock, and failed catalogs are never cached', async () => {
  clearEditorialModelCatalogCache()
  const { ctx, calls } = makeFakeCtx()
  let clock = 10000
  const now = () => clock

  await discoverEditorialModels(ctx, { cache: true, cacheTtlMs: 10, now })
  clock += 50 // below clamped minimum 1000ms even though requested 10ms
  await discoverEditorialModels(ctx, { cache: true, cacheTtlMs: 10, now })
  assert.equal(calls.providers, 1, 'TTL is clamped to minimum 1000ms')
  clock += 1000
  await discoverEditorialModels(ctx, { cache: true, cacheTtlMs: 10, now })
  assert.equal(calls.providers, 2, 'expired entry reloads')

  for (const badTtl of [0, -5, 'abc', null, Infinity]) {
    clearEditorialModelCatalogCache()
    const fresh = makeFakeCtx()
    await discoverEditorialModels(fresh.ctx, { cache: true, cacheTtlMs: badTtl, now })
    await discoverEditorialModels(fresh.ctx, { cache: true, cacheTtlMs: badTtl, now })
    assert.equal(fresh.calls.providers, 1)
  }

  clearEditorialModelCatalogCache()
  const flaky = makeFakeCtx({ failProvidersOnce: true })
  const failed = await discoverEditorialModels(flaky.ctx, { cache: true })
  assert.equal(failed.ok, false)
  assert.equal(flaky.calls.providers, 1)
  const recovered = await discoverEditorialModels(flaky.ctx, { cache: true })
  assert.equal(recovered.ok, true, 'ok:false result was not cached, so next call retried')
  assert.equal(flaky.calls.providers, 2)
  await discoverEditorialModels(flaky.ctx, { cache: true })
  assert.equal(flaky.calls.providers, 2, 'successful catalog is now cached')

  clearEditorialModelCatalogCache()
  const noLlm = await discoverEditorialModels({}, { cache: true })
  assert.equal(noLlm.ok, false)
  const primitiveLlm = await discoverEditorialModels({ llm: 'nope' }, { cache: true })
  assert.equal(primitiveLlm.ok, false)
})

test('D4 editorialRuntimeInfo: default shape unchanged; sections omission skips catalog load and long templates; cacheCatalog works', async () => {
  clearEditorialModelCatalogCache()
  const { ctx, calls } = makeFakeCtx()
  const full = await editorialRuntimeInfo(ctx, {}, { signal: undefined })
  assert.equal(full.catalog.ok, true)
  assert.equal(full.catalog.providers.length, 2)
  assert.equal(typeof full.templates.defaults.assessment.system, 'string')
  assert.equal(full.templates.defaults.assessment.system.length > 50, true)
  assert.equal(typeof full.templates.effective.synthesis.user, 'string')

  // Default cacheCatalog:true reuses the 30s catalog cache on repeated calls.
  const beforeDefaultRepeat = calls.providers
  const full2 = await editorialRuntimeInfo(ctx, {})
  assert.equal(calls.providers, beforeDefaultRepeat, 'default cacheCatalog:true hits catalog cache')
  assert.deepEqual(full2.catalog, full.catalog)

  const afterCatalogBaseline = calls.providers
  const liteCatalog = await editorialRuntimeInfo(ctx, {}, { includeCatalog: false })
  assert.equal(calls.providers, afterCatalogBaseline, 'includeCatalog:false never calls discoverEditorialModels')
  assert.deepEqual(liteCatalog.catalog, {
    ok: true,
    omitted: true,
    providers: [],
    note: '模型目录已省略（sections 未包含 catalog）；传 sections:["catalog"] 按需读取。',
  })
  assert.deepEqual(liteCatalog.settings, full.settings)
  assert.deepEqual(liteCatalog.capabilities, full.capabilities)

  const beforeLiteTpl = calls.providers
  const liteTemplates = await editorialRuntimeInfo(ctx, {}, { includeTemplates: false, cacheCatalog: false })
  assert.equal(calls.providers, beforeLiteTpl + 1, 'cacheCatalog:false bypasses TTL cache')
  assert.deepEqual(liteTemplates.settings, full.settings)
  assert.deepEqual(liteTemplates.capabilities, full.capabilities)
  assert.equal(liteTemplates.templates.omitted, true)
  assert.equal(liteTemplates.templates.defaults, null)
  for (const stage of ['assessment', 'synthesis']) {
    const entry = liteTemplates.templates.effective[stage]
    assert.deepEqual(Object.keys(entry), ['system', 'user', 'hash', 'usesDefault'])
    assert.equal(entry.system, null)
    assert.equal(entry.user, null)
    assert.equal(entry.hash, full.templates.effective[stage].hash)
    assert.equal(entry.hash, liteTemplates.capabilities.stages[stage].templateHash)
    assert.deepEqual(entry.usesDefault, full.templates.effective[stage].usesDefault)
  }
  assert.equal(JSON.stringify(liteTemplates.templates).includes(full.templates.defaults.assessment.user.slice(0, 30)), false)

  const beforeBothOmitted = calls.providers
  const minimal = await editorialRuntimeInfo(ctx, {}, { includeCatalog: false, includeTemplates: false })
  assert.equal(calls.providers, beforeBothOmitted)
  assert.ok(minimal.catalog.omitted)
  assert.ok(minimal.templates.omitted)
  assert.equal(minimal.capabilities.stages.assessment.templateHash, full.capabilities.stages.assessment.templateHash)
})

test('E5 protectedSemanticFields identifies only tier/prompt in fixed order and leaves threshold/model/runtime to other rules', () => {
  assert.deepEqual(protectedSemanticFields(null), [])
  assert.deepEqual(protectedSemanticFields({ editorial: [] }), [])
  assert.deepEqual(protectedSemanticFields({ editorial: { synthesis: { tier: 'web' }, assessment: { prompt: { user: 'x' } } } }), [
    'editorial.synthesis.tier', 'editorial.assessment.prompt',
  ])
  assert.deepEqual(protectedSemanticFields({
    editorial: {
      synthesis: { prompt: null, tier: 'community' },
      assessment: { prompt: { system: null }, threshold: 70, model: { model: 'x' } },
      runtime: { concurrency: 2 },
    },
  }), ['editorial.synthesis.tier', 'editorial.assessment.prompt', 'editorial.synthesis.prompt'])

  const nonSemantic = { editorial: { assessment: { threshold: 75, model: { model: 'm' } }, runtime: { concurrency: 3 } } }
  assert.deepEqual(protectedSemanticFields(nonSemantic), [])
  assert.deepEqual(protectedModelPolicyFields(nonSemantic), ['editorial.assessment.model', 'editorial.runtime'])
  assert.equal(MODEL_POLICY_USER_ONLY, 'MODEL_POLICY_USER_ONLY')
})

test('E5 semanticConfirmationVerdict requires top-level confirmSemanticChange:true and userIntent >= 6 trimmed chars', () => {
  assert.deepEqual(semanticConfirmationVerdict({ editorial: { assessment: { threshold: 80 } } }), {
    ok: true, required: false, fields: [], code: 'OK',
  })

  const patch = { editorial: { synthesis: { tier: 'web' } } }
  const denied = semanticConfirmationVerdict(patch)
  assert.equal(denied.ok, false)
  assert.equal(denied.required, true)
  assert.equal(denied.confirmed, false)
  assert.equal(denied.code, SEMANTIC_SETTINGS_CONFIRM_REQUIRED)
  assert.deepEqual(denied.fields, ['editorial.synthesis.tier'])
  assert.equal(typeof denied.message, 'string')
  assert.ok(denied.message.includes('confirmSemanticChange'))

  for (const options of [
    { confirmSemanticChange: true },
    { confirmSemanticChange: true, userIntent: '' },
    { confirmSemanticChange: true, userIntent: '好' },
    { confirmSemanticChange: true, userIntent: '  abc  ' },
    { confirmSemanticChange: true, userIntent: 123456 },
    { confirmSemanticChange: false, userIntent: '用户明确要求改成网页档' },
    { confirmSemanticChange: 'true', userIntent: '用户明确要求改成网页档' },
  ]) {
    assert.equal(semanticConfirmationVerdict(patch, options).ok, false, JSON.stringify(options))
  }

  // Credentials smuggled inside the patch itself never count.
  assert.equal(semanticConfirmationVerdict({ ...patch, confirmSemanticChange: true, userIntent: '用户明确要求改成网页档' }).ok, false)

  const ok = semanticConfirmationVerdict(patch, { confirmSemanticChange: true, userIntent: '  用户明确要求改成网页档  ' })
  assert.deepEqual(ok, {
    ok: true, required: true, confirmed: true, code: 'SEMANTIC_SETTINGS_CONFIRMED',
    fields: ['editorial.synthesis.tier'], userIntent: '用户明确要求改成网页档',
  })

  const longIntent = '甲'.repeat(600)
  const truncated = semanticConfirmationVerdict(patch, { confirmSemanticChange: true, userIntent: longIntent })
  assert.equal(truncated.ok, true)
  assert.equal(truncated.userIntent.length, 500)
})

test('E5 semantic policy audit events persist to temp dir without touching real user data', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-sem-policy-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = { localDir: path.join(dir, 'local') }
  assert.equal(recordModelPolicyEvent(paths, { kind: 'semantic-policy-denied', fields: ['editorial.synthesis.tier'] }), true)
  assert.equal(recordModelPolicyEvent(paths, { kind: 'semantic-policy-confirmed', fields: ['editorial.synthesis.tier'], userIntent: '用户明确要求改成网页档' }), true)
  const lines = fs.readFileSync(path.join(paths.localDir, 'model-policy-audit.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines.map((l) => l.kind), ['semantic-policy-denied', 'semantic-policy-confirmed'])
  assert.equal(typeof lines[0].at, 'string')
})
