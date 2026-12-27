/**
 * Editorial model profiles: settings validation/merge, host catalog discovery,
 * stage route resolution, templates, hashes and runtime info. Offline only.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_EDITORIAL_SETTINGS, EDITORIAL_POLICY_VERSION, MAX_MODEL_ID_LENGTH,
  discoverEditorialModels, editorialProfileCacheFingerprint, editorialPromptTemplateHash,
  editorialRuntimeInfo, editorialStageProfileFingerprint, editorialTemplateDefaults,
  editorialTemplatesOf, hostDefaultSelection, mergeEditorialConfig, normaliseThreshold,
  normalizeEditorialSettings, renderEditorialPrompt, resolveEditorialRoute,
  validateEditorialPatch, validateEditorialProfilePatch,
} from '../src/model-profiles.js'
import { DEFAULT_EDITORIAL_TEMPLATES, TEMPLATE_MAX_LENGTH } from '../src/editorial-prompts.js'

const HOST_SELECTION = { provider: 'host', model: 'host-m', reasoningEffort: 'medium' }

function makeCtx({
  selection = HOST_SELECTION,
  catalog = {
    host: [{ id: 'host-m', name: 'Host Model', description: 'Host default model' }, { id: 'host-second' }],
    alt: [{ id: 'alt-m', name: 'Alt Model' }],
    synth: [{ id: 'synth-m', name: 'Synth Model' }],
  },
  efforts = {
    'host/host-m': ['low', 'medium', 'high'],
    'host/host-second': ['low'],
    'alt/alt-m': ['medium', 'high'],
    'synth/synth-m': ['low', 'high'],
  },
  fail = {},
} = {}) {
  const holder = { selection }
  const calls = { providers: 0, models: [], infos: [], stream: [] }
  const entry = (provider, model) => (Array.isArray(catalog[provider]) ? catalog[provider] : []).find((row) => String(typeof row === 'string' ? row : row?.id ?? '') === model)
  const llm = {
    listProviders() {
      calls.providers += 1
      if (fail.providers) throw fail.providers
      return Object.keys(catalog).map((id) => ({ id, name: id.toUpperCase() + ' Provider' }))
    },
    async listModels(provider, options) {
      calls.models.push({ provider, options })
      if (fail.models?.[provider]) throw fail.models[provider]
      return (Array.isArray(catalog[provider]) ? catalog[provider] : []).map((row) => {
        if (typeof row === 'string') return { provider, id: row, name: row }
        return row
      })
    },
    async resolveModelInfo(provider, model, signal) {
      calls.infos.push({ provider, model, signal })
      if (fail.infos?.[provider + '/' + model]) throw fail.infos[provider + '/' + model]
      if (!entry(provider, model)) throw new Error('unknown model info')
      const ids = efforts[provider + '/' + model] ?? []
      return {
        provider, id: model, name: model,
        reasoning: { efforts: ids.map((id) => ({ id, name: id.toUpperCase() })), defaultEffort: ids[0] ?? null },
      }
    },
    stream() {
      calls.stream.push(Array.from(arguments))
      throw new Error('profile planning code must never call the model')
    },
  }
  return { ctx: { agentDefaultModel: { currentSelection: () => holder.selection }, llm }, holder, calls }
}

// ---------------------------------------------------------------------------
// Settings and structural validation
// ---------------------------------------------------------------------------

test('default settings expose independent stage model, team and prompt fields; normalization repairs damaged values', () => {
  assert.deepEqual(DEFAULT_EDITORIAL_SETTINGS, {
    assessment: {
      enabled: true, threshold: 60,
      model: { provider: null, model: null, reasoningEffort: null },
      teamCollaboration: false, prompt: { system: null, user: null },
    },
    synthesis: {
      enabled: true, tier: 'basic',
      model: { provider: null, model: null, reasoningEffort: null },
      teamCollaboration: false, prompt: { system: null, user: null },
    },
    runtime: {
      concurrency: 3, modelTimeoutRetries: 2, validationRetries: 1, retryBackoffMs: 3000,
      circuitBreakerThreshold: 3, circuitBreakerCooldownMs: 180000, fallbackEnabled: false, fallbackModels: [],
      maxModelCallsPerRun: 8, maxModelCallsPerBatch: 200,
    },
  })
  assert.equal(Object.isFrozen(DEFAULT_EDITORIAL_SETTINGS.assessment.model), true)
  assert.deepEqual(normalizeEditorialSettings({}), DEFAULT_EDITORIAL_SETTINGS)
  assert.deepEqual(normalizeEditorialSettings({ editorial: { unknown: true } }), DEFAULT_EDITORIAL_SETTINGS)
  const direct = normalizeEditorialSettings({ synthesis: { tier: 'web', enabled: false } })
  assert.equal(direct.synthesis.tier, 'web')
  assert.equal(direct.synthesis.enabled, false)
  assert.equal(direct.assessment.enabled, true)

  const custom = normalizeEditorialSettings({
    editorial: {
      assessment: {
        enabled: false, threshold: 0, teamCollaboration: true,
        model: { provider: '  alt  ', model: '  alt-m  ', reasoningEffort: '  high  ' },
        prompt: { system: ' 自定义系统提示 ', user: ' 材料 {{evidenceJson}} ' },
      },
      synthesis: {
        enabled: true, tier: 'community', teamCollaboration: 'yes',
        model: { provider: 'synth', model: 'synth-m', reasoningEffort: null },
        prompt: { system: null, user: '坏模板 {{unknown}}' },
      },
    },
  })
  assert.equal(custom.assessment.enabled, false)
  assert.equal(custom.assessment.threshold, 0)
  assert.equal(custom.assessment.teamCollaboration, true)
  assert.deepEqual(custom.assessment.model, { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' })
  assert.deepEqual(custom.assessment.prompt, { system: ' 自定义系统提示 ', user: ' 材料 {{evidenceJson}} ' })
  assert.equal(custom.synthesis.teamCollaboration, false)
  assert.deepEqual(custom.synthesis.model, { provider: 'synth', model: 'synth-m', reasoningEffort: null })
  assert.deepEqual(custom.synthesis.prompt, { system: null, user: null }, 'an invalid raw override falls back to the code default')

  for (const badModel of [
    { provider: null, model: 'only' }, { provider: 'only', model: null }, { provider: '', model: 'x' },
    { provider: 'x', model: '' }, { provider: 1, model: 'x' }, 'alt/alt-m',
  ]) {
    const normalized = normalizeEditorialSettings({ assessment: { model: badModel } }).assessment.model
    assert.equal(normalized.provider, null, JSON.stringify(badModel))
    assert.equal(normalized.model, null, JSON.stringify(badModel))
  }
  assert.equal(normalizeEditorialSettings({ assessment: { threshold: 100 } }).assessment.threshold, 100)
  assert.equal(normalizeEditorialSettings({ assessment: { threshold: 101 } }).assessment.threshold, 60)
  assert.equal(normaliseThreshold('70', 66), 66)
  assert.equal(normaliseThreshold(0), 0)
})

test('validateEditorialPatch accepts valid route, effort, team and prompt patches', () => {
  const cases = [
    [{ assessment: { model: { provider: 'magpie', model: 'qwenwork/deepseek-flash', reasoningEffort: 'low' } } },
      { assessment: { model: { provider: 'magpie', model: 'qwenwork/deepseek-flash', reasoningEffort: 'low' } } }],
    [{ assessment: { model: { provider: null, model: null } } }, { assessment: { model: { provider: null, model: null } } }],
    [{ assessment: { model: { provider: null, model: null, reasoningEffort: 'high' } } }, { assessment: { model: { provider: null, model: null, reasoningEffort: 'high' } } }],
    [{ synthesis: { model: { reasoningEffort: 'high' } } }, { synthesis: { model: { reasoningEffort: 'high' } } }],
    [{ synthesis: { model: { reasoningEffort: null } } }, { synthesis: { model: { reasoningEffort: null } } }],
    [{ assessment: { teamCollaboration: true } }, { assessment: { teamCollaboration: true } }],
    [{ synthesis: { prompt: { system: '只输出 JSON' } } }, { synthesis: { prompt: { system: '只输出 JSON' } } }],
    [{ assessment: { prompt: { user: '材料如下：{{ evidenceJson }}' } } }, { assessment: { prompt: { user: '材料如下：{{ evidenceJson }}' } } }],
    [{ assessment: { prompt: { system: null } } }, { assessment: { prompt: { system: null } } }],
    [{ synthesis: { prompt: { user: null } } }, { synthesis: { prompt: { user: null } } }],
    [{ synthesis: { enabled: true, tier: 'web' } }, { synthesis: { enabled: true, tier: 'web' } }],
  ]
  for (const [input, expected] of cases) {
    const checked = validateEditorialPatch(input)
    assert.equal(checked.ok, true, JSON.stringify(checked))
    assert.deepEqual(checked.patch, expected)
  }
  const both = validateEditorialPatch({
    assessment: { threshold: 70, model: { reasoningEffort: 'high' } },
    synthesis: { tier: 'community', prompt: { system: 's' } },
  })
  assert.equal(both.ok, true, JSON.stringify(both))
  assert.deepEqual(both.patch.assessment, { threshold: 70, model: { reasoningEffort: 'high' } })
  assert.deepEqual(both.patch.synthesis, { tier: 'community', prompt: { system: 's' } })
})

test('validateEditorialPatch rejects malformed profiles, prompts and unknown peers with explicit codes', () => {
  const cases = [
    [null, 'INVALID_EDITORIAL_SETTINGS'], [[], 'INVALID_EDITORIAL_SETTINGS'], ['x', 'INVALID_EDITORIAL_SETTINGS'], [{}, 'INVALID_EDITORIAL_SETTINGS'],
    [{ unknown: {} }, 'INVALID_EDITORIAL_SETTINGS'], [{ assessment: null }, 'INVALID_EDITORIAL_SETTINGS'], [{ assessment: {} }, 'INVALID_EDITORIAL_SETTINGS'],
    [{ assessment: { tier: 'basic' } }, 'INVALID_EDITORIAL_SETTINGS'], [{ synthesis: { threshold: 60 } }, 'INVALID_EDITORIAL_SETTINGS'],
    [{ synthesis: { enabled: true, temperature: 1 } }, 'INVALID_EDITORIAL_SETTINGS'],
    [{ assessment: { enabled: 1 } }, 'INVALID_EDITORIAL_ASSESSMENT'], [{ synthesis: { enabled: 'false' } }, 'INVALID_EDITORIAL_SYNTHESIS'],
    [{ assessment: { threshold: 60.5 } }, 'INVALID_EDITORIAL_THRESHOLD'], [{ synthesis: { tier: 'all' } }, 'INVALID_EDITORIAL_TIER'],
    [{ assessment: { model: null } }, 'INVALID_EDITORIAL_MODEL'], [{ assessment: { model: 'alt/alt-m' } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: {} } }, 'INVALID_EDITORIAL_SETTINGS'], [{ assessment: { model: { provider: 'alt' } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: { model: 'alt-m' } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: { provider: 'alt', model: null, reasoningEffort: 'high' } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: { provider: '', model: 'alt-m' } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: { provider: 'alt', model: '   ' } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: { provider: 'p'.repeat(MAX_MODEL_ID_LENGTH + 1), model: 'm' } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { model: { provider: 'alt', model: 'alt-m', temperature: 1 } } }, 'INVALID_EDITORIAL_MODEL'],
    [{ assessment: { teamCollaboration: 'true' } }, 'INVALID_EDITORIAL_TEAM_COLLABORATION'],
    [{ synthesis: { prompt: 'plain' } }, 'INVALID_EDITORIAL_PROMPT'], [{ synthesis: { prompt: {} } }, 'INVALID_EDITORIAL_SETTINGS'],
    [{ synthesis: { prompt: { extra: 'x' } } }, 'INVALID_EDITORIAL_PROMPT'], [{ synthesis: { prompt: { system: 1 } } }, 'INVALID_EDITORIAL_PROMPT'],
    [{ synthesis: { prompt: { system: '' } } }, 'INVALID_EDITORIAL_TEMPLATE'], [{ synthesis: { prompt: { system: '   ' } } }, 'INVALID_EDITORIAL_TEMPLATE'],
    [{ synthesis: { prompt: { user: '没有证据占位符的模板' } } }, 'EDITORIAL_TEMPLATE_EVIDENCE_REQUIRED'],
    [{ synthesis: { prompt: { system: '未知 {{nope}}' } } }, 'EDITORIAL_TEMPLATE_UNKNOWN_VARIABLE'],
    [{ assessment: { prompt: { user: '错阶段变量 {{templateId}} {{evidenceJson}}' } } }, 'EDITORIAL_TEMPLATE_UNKNOWN_VARIABLE'],
    [{ synthesis: { prompt: { system: '坏语法 {{tier' } } }, 'EDITORIAL_TEMPLATE_SYNTAX'],
    [{ synthesis: { prompt: { system: '三重 {{{tier}}}' } } }, 'EDITORIAL_TEMPLATE_SYNTAX'],
    [{ synthesis: { prompt: { system: 'x'.repeat(TEMPLATE_MAX_LENGTH + 1) } } }, 'EDITORIAL_TEMPLATE_TOO_LONG'],
  ]
  for (const [input, code] of cases) {
    const checked = validateEditorialPatch(input)
    assert.equal(checked.ok, false, JSON.stringify(input))
    assert.equal(checked.code, code, JSON.stringify(input) + ' -> ' + checked.code + ': ' + checked.message)
  }
  for (const bad of ['', ' ', 1, {}, [], 'x'.repeat(65)]) {
    const checked = validateEditorialPatch({ synthesis: { model: { reasoningEffort: bad } } })
    assert.equal(checked.code, 'INVALID_EDITORIAL_EFFORT', JSON.stringify(bad))
  }
})

test('mergeEditorialConfig deep-merges model and prompt one level, keeps sibling fields, and never mutates inputs', () => {
  const base = {
    assessment: {
      enabled: false, threshold: 85, teamCollaboration: false, untouched: 'keep',
      model: { provider: 'host', model: 'host-m', reasoningEffort: 'high' },
      prompt: { system: 'S1', user: 'U1 {{evidenceJson}}' },
    },
    synthesis: {
      enabled: true, tier: 'web', teamCollaboration: true,
      model: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' },
      prompt: { system: null, user: 'U2 {{evidenceJson}}' },
    },
  }
  const frozenCopy = JSON.parse(JSON.stringify(base))
  const merged = mergeEditorialConfig(base, {
    assessment: { threshold: 70, model: { reasoningEffort: 'medium' }, prompt: { system: null } },
    synthesis: { tier: 'basic', model: { provider: 'alt', model: 'alt-m' } },
  })
  assert.deepEqual(merged.assessment, {
    enabled: false, threshold: 70, teamCollaboration: false, untouched: 'keep',
    model: { provider: 'host', model: 'host-m', reasoningEffort: 'medium' },
    prompt: { system: null, user: 'U1 {{evidenceJson}}' },
  })
  assert.deepEqual(merged.synthesis, {
    enabled: true, tier: 'basic', teamCollaboration: true,
    model: { provider: 'alt', model: 'alt-m', reasoningEffort: 'low' },
    prompt: { system: null, user: 'U2 {{evidenceJson}}' },
  })
  assert.deepEqual(base, frozenCopy, 'base and nested objects must stay untouched')
  assert.deepEqual(mergeEditorialConfig({ assessment: { enabled: true } }, { assessment: { threshold: 0 } }), { assessment: { enabled: true, threshold: 0 } })
  assert.deepEqual(mergeEditorialConfig(null, null), {})
})

// ---------------------------------------------------------------------------
// Discovery and routes
// ---------------------------------------------------------------------------

test('hostDefaultSelection trims a valid selection and treats malformed or throwing selectors as missing', () => {
  assert.deepEqual(hostDefaultSelection({ agentDefaultModel: { currentSelection: () => ({ provider: ' host ', model: ' host-m ', reasoningEffort: ' medium ' }) } }), { provider: 'host', model: 'host-m', reasoningEffort: 'medium' })
  assert.deepEqual(hostDefaultSelection({ agentDefaultModel: { currentSelection: () => ({ provider: 'host', model: 'host-m' }) } }), { provider: 'host', model: 'host-m' })
  assert.equal(hostDefaultSelection({ agentDefaultModel: { currentSelection: () => ({ provider: 'host', model: '' }) } }), null)
  assert.equal(hostDefaultSelection({ agentDefaultModel: { currentSelection: () => { throw new Error('gone') } } }), null)
  assert.equal(hostDefaultSelection(null), null)
  assert.equal(hostDefaultSelection({}), null)
})

test('discoverEditorialModels lists all advertised providers, models and reasoning efforts', async () => {
  const { ctx, calls } = makeCtx()
  const found = await discoverEditorialModels(ctx)
  assert.equal(found.ok, true, JSON.stringify(found))
  assert.deepEqual(found.default, HOST_SELECTION)
  assert.deepEqual(found.errors, [])
  assert.deepEqual(found.providers.map((row) => row.id), ['host', 'alt', 'synth'])
  assert.equal(found.providers[0].name, 'HOST Provider')
  assert.deepEqual(found.providers[0].models.map((row) => row.id), ['host-m', 'host-second'])
  assert.equal(found.providers[0].models[0].name, 'Host Model')
  assert.equal(found.providers[0].models[0].description, 'Host default model')
  assert.equal(found.providers[0].models[1].name, 'host-second')
  assert.deepEqual(found.providers[1].models[0].reasoning, {
    efforts: [{ id: 'medium', name: 'MEDIUM' }, { id: 'high', name: 'HIGH' }], defaultEffort: 'medium',
  })
  assert.equal(found.providers[2].models[0].reasoning.efforts.some((row) => row.id === 'low'), true)
  assert.equal(calls.providers, 1)
  assert.equal(calls.models.length, 3)
  assert.equal(calls.infos.length, 4)
  assert.equal(calls.stream.length, 0)
})

test('discoverEditorialModels forwards the abort signal and degrades partial failures with redacted diagnostics', async () => {
  const controller = new AbortController()
  const { ctx, calls } = makeCtx({
    fail: {
      models: { alt: new Error('Bearer top-secret-token api_key=sk-secret-value') },
      infos: { 'host/host-m': new Error('https://user:pass@host.example/v1 failed') },
    },
  })
  const found = await discoverEditorialModels(ctx, { signal: controller.signal })
  assert.equal(found.ok, true, JSON.stringify(found))
  assert.equal(calls.models.every((row) => row.options === undefined || row.options.signal === controller.signal), true)
  assert.equal(calls.infos.every((row) => row.signal === controller.signal), true)
  assert.deepEqual(found.providers.map((row) => row.id), ['host', 'alt', 'synth'])
  assert.deepEqual(found.providers[1].models, [], 'a provider whose model list failed stays selectable only as an empty provider')
  assert.equal(found.providers[0].models[0].reasoning.efforts.length, 0)
  assert.equal(found.providers[2].models.length, 1, 'other providers still load after a partial failure')
  assert.equal(found.errors.length, 2)
  assert.equal(found.errors[0].provider, 'host')
  assert.equal(found.errors[0].code, 'EDITORIAL_MODEL_INFO_FAILED')
  assert.equal(found.errors[1].provider, 'alt')
  assert.equal(found.errors[1].code, 'EDITORIAL_CATALOG_MODELS_FAILED')
  const serialized = JSON.stringify(found)
  for (const secret of ['top-secret-token', 'sk-secret-value', 'user:pass']) assert.equal(serialized.includes(secret), false, 'diagnostics leaked ' + secret)
  assert.equal(serialized.includes('[redacted]'), true)
  assert.equal(calls.stream.length, 0)
})

test('discoverEditorialModels fails honestly when catalog services are absent or unusable', async () => {
  for (const ctx of [undefined, {}, { llm: {} }, { llm: { listProviders() { return [] } } }]) {
    const found = await discoverEditorialModels(ctx)
    assert.equal(found.ok, false)
    assert.equal(found.code, 'EDITORIAL_CATALOG_UNAVAILABLE')
    assert.deepEqual(found.providers, [])
    assert.deepEqual(found.errors, [])
  }
  const thrown = makeCtx({ fail: { providers: new Error('Authorization: Bearer hidden-token') } })
  const failed = await discoverEditorialModels(thrown.ctx)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'EDITORIAL_CATALOG_UNAVAILABLE')
  assert.equal(failed.message.includes('hidden-token'), false)
  assert.equal(failed.message.includes('[redacted]'), true)
  const nonArray = { agentDefaultModel: { currentSelection: () => null }, llm: { listProviders: () => ({ nope: true }), listModels: async () => [] } }
  assert.equal((await discoverEditorialModels(nonArray)).code, 'EDITORIAL_CATALOG_UNAVAILABLE')
  const empty = makeCtx({ catalog: {}, efforts: {} })
  const emptyFound = await discoverEditorialModels(empty.ctx)
  assert.deepEqual({ ok: emptyFound.ok, providers: emptyFound.providers, errors: emptyFound.errors, default: emptyFound.default }, { ok: true, providers: [], errors: [], default: HOST_SELECTION })
})

test('host routes: both stages follow host selection and inherit its effort; a saved low is ignored', async () => {
  const first = makeCtx()
  const assessed = await resolveEditorialRoute(first.ctx, DEFAULT_EDITORIAL_SETTINGS.assessment.model, { stage: 'assessment' })
  assert.equal(assessed.ok, true, JSON.stringify(assessed))
  assert.equal(assessed.source, 'host')
  assert.equal(assessed.followsHost, true)
  assert.equal(assessed.provider, 'host')
  assert.equal(assessed.model, 'host-m')
  assert.equal(assessed.reasoningEffort, 'medium')
  assert.equal(assessed.effortSource, 'host')
  assert.equal(assessed.inheritedFromHost, true)
  assert.deepEqual(assessed.route, { provider: 'host', model: 'host-m', reasoningEffort: 'medium' })
  assert.equal(first.calls.providers, 0, 'a host-following route is already host-validated and does not query custom catalog membership')
  assert.equal(first.calls.models.length, 0)
  assert.equal(first.calls.infos.length, 0)

  const second = makeCtx()
  const written = await resolveEditorialRoute(second.ctx, { provider: null, model: null, reasoningEffort: 'low' }, { stage: 'synthesis' })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.source, 'host')
  assert.equal(written.reasoningEffort, 'medium', 'host-follow synthesis inherits the host current effort, not the saved legacy low')
  assert.equal(written.effortSource, 'host')
  assert.equal(written.inheritedFromHost, true)
  assert.deepEqual(written.route, { provider: 'host', model: 'host-m', reasoningEffort: 'medium' })
  assert.deepEqual(second.calls.infos, [], 'an inherited host effort needs no explicit model-catalog validation')
  assert.equal(second.calls.providers, 0)
  assert.equal(second.calls.stream.length, 0)

  const noHostEffort = makeCtx({ selection: { provider: 'host', model: 'host-m' } })
  const plain = await resolveEditorialRoute(noHostEffort.ctx, DEFAULT_EDITORIAL_SETTINGS.assessment.model, { stage: 'assessment' })
  assert.equal(plain.ok, true)
  assert.equal(plain.reasoningEffort, null)
  assert.equal(plain.effortSource, 'model-default')
  assert.equal(plain.inheritedFromHost, false)
  assert.equal(Object.hasOwn(plain.route, 'reasoningEffort'), false)
})

test('host-follow ignores saved effort including explicit null; only a custom null effort becomes model-default', async () => {
  const { ctx, calls } = makeCtx()
  const hostStoredNull = await resolveEditorialRoute(ctx, { provider: null, model: null, reasoningEffort: null }, { stage: 'synthesis' })
  assert.equal(hostStoredNull.ok, true, JSON.stringify(hostStoredNull))
  assert.equal(hostStoredNull.source, 'host')
  assert.equal(hostStoredNull.reasoningEffort, 'medium')
  assert.equal(hostStoredNull.effortSource, 'host')
  assert.deepEqual(hostStoredNull.route, { provider: 'host', model: 'host-m', reasoningEffort: 'medium' })

  const custom = await resolveEditorialRoute(ctx, { provider: 'alt', model: 'alt-m' }, { stage: 'assessment' })
  assert.equal(custom.ok, true, JSON.stringify(custom))
  assert.equal(custom.source, 'custom')
  assert.equal(custom.followsHost, false)
  assert.equal(custom.provider, 'alt')
  assert.equal(custom.model, 'alt-m')
  assert.equal(custom.reasoningEffort, null)
  assert.equal(custom.effortSource, 'model-default')
  assert.equal(custom.inheritedFromHost, false)
  assert.deepEqual(custom.route, { provider: 'alt', model: 'alt-m' }, 'host effort medium must not leak onto another model')
  assert.equal(calls.infos.length, 0, 'null effort is the model default and needs no effort metadata')
  assert.equal(calls.stream.length, 0)
})

test('custom routes must be advertised and explicit efforts must exist on the resolved model', async () => {
  const { ctx, calls } = makeCtx()
  const customSynthesis = await resolveEditorialRoute(ctx, { provider: 'synth', model: 'synth-m' }, { stage: 'synthesis' })
  assert.equal(customSynthesis.ok, true, JSON.stringify(customSynthesis))
  assert.deepEqual(customSynthesis.route, { provider: 'synth', model: 'synth-m' }, 'a custom route without an explicit effort uses the model default')
  assert.equal(customSynthesis.effortSource, 'model-default')
  assert.equal(customSynthesis.source, 'custom')

  const customLow = await resolveEditorialRoute(ctx, { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' }, { stage: 'synthesis' })
  assert.equal(customLow.ok, true, JSON.stringify(customLow))
  assert.deepEqual(customLow.route, { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' }, 'an explicit custom effort is still honored when advertised')
  assert.equal(customLow.effortSource, 'explicit')
  assert.equal(customLow.source, 'custom')

  const high = await resolveEditorialRoute(ctx, { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }, { stage: 'assessment' })
  assert.equal(high.ok, true, JSON.stringify(high))
  assert.deepEqual(high.route, { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' })
  assert.equal(high.effortSource, 'explicit')

  const unsupported = await resolveEditorialRoute(ctx, { provider: 'alt', model: 'alt-m', reasoningEffort: 'low' }, { stage: 'assessment' })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.code, 'EDITORIAL_EFFORT_UNSUPPORTED')
  assert.equal(unsupported.stage, 'assessment')
  assert.equal(unsupported.provider, 'alt')
  assert.equal(unsupported.model, 'alt-m')
  assert.equal(unsupported.effort, 'low')
  assert.deepEqual(unsupported.availableEfforts, ['medium', 'high'])
  assert.equal(unsupported.message.includes('medium、high'), true)

  const syntax = await resolveEditorialRoute(ctx, { provider: ' alt ', model: ' alt-m ', reasoningEffort: ' medium ' }, { stage: 'assessment' })
  assert.equal(syntax.ok, true, 'outer whitespace is trimmed')
  assert.deepEqual(syntax.route, { provider: 'alt', model: 'alt-m', reasoningEffort: 'medium' })
  assert.equal(calls.stream.length, 0)
})

test('route resolution rejects missing providers/models, malformed profiles and catalog failures without touching stream', async () => {
  const { ctx, calls } = makeCtx()
  const notProvider = await resolveEditorialRoute(ctx, { provider: 'nope', model: 'm' }, { stage: 'assessment' })
  assert.equal(notProvider.code, 'EDITORIAL_MODEL_NOT_FOUND')
  assert.equal(notProvider.provider, 'nope')
  const notModel = await resolveEditorialRoute(ctx, { provider: 'alt', model: 'ghost' }, { stage: 'synthesis' })
  assert.equal(notModel.code, 'EDITORIAL_MODEL_NOT_FOUND')
  assert.equal(notModel.model, 'ghost')

  const noInfo = makeCtx()
  noInfo.ctx.llm.resolveModelInfo = undefined
  const noMetadata = await resolveEditorialRoute(noInfo.ctx, { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }, { stage: 'assessment' })
  assert.equal(noMetadata.code, 'EDITORIAL_EFFORT_UNSUPPORTED')
  const noMetadataNull = await resolveEditorialRoute(noInfo.ctx, { provider: 'alt', model: 'alt-m' }, { stage: 'assessment' })
  assert.equal(noMetadataNull.ok, true, 'null effort needs no metadata service')

  const badProviders = makeCtx({ fail: { providers: new Error('service offline') } })
  assert.equal((await resolveEditorialRoute(badProviders.ctx, { provider: 'alt', model: 'alt-m' }, { stage: 'assessment' })).code, 'EDITORIAL_CATALOG_UNAVAILABLE')
  const badModels = makeCtx({ fail: { models: { alt: new Error('models endpoint down') } } })
  assert.equal((await resolveEditorialRoute(badModels.ctx, { provider: 'alt', model: 'alt-m' }, { stage: 'assessment' })).code, 'EDITORIAL_CATALOG_UNAVAILABLE')
  const badInfo = makeCtx({ fail: { infos: { 'alt/alt-m': new Error('metadata down') } } })
  assert.equal((await resolveEditorialRoute(badInfo.ctx, { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }, { stage: 'assessment' })).code, 'EDITORIAL_CATALOG_UNAVAILABLE')

  for (const [profile, code] of [
    [{ provider: 'alt', model: 'alt-m', reasoningEffort: '' }, 'INVALID_EDITORIAL_EFFORT'],
    [{ provider: 'alt', model: 'alt-m', reasoningEffort: '  ' }, 'INVALID_EDITORIAL_EFFORT'],
    [{ provider: 'alt' }, 'INVALID_EDITORIAL_MODEL'],
    [{ model: 'alt-m' }, 'INVALID_EDITORIAL_MODEL'],
    [{ provider: '', model: 'alt-m' }, 'INVALID_EDITORIAL_MODEL'],
  ]) {
    const bad = await resolveEditorialRoute(ctx, profile, { stage: 'assessment' })
    assert.equal(bad.code, code, JSON.stringify(profile))
  }
  assert.equal((await resolveEditorialRoute(ctx, {}, { stage: 'other' })).code, 'INVALID_EDITORIAL_STAGE')

  const missingHost = makeCtx({ selection: null })
  const noHost = await resolveEditorialRoute(missingHost.ctx, { provider: null, model: null }, { stage: 'assessment' })
  assert.equal(noHost.code, 'EDITORIAL_MODEL_UNAVAILABLE')
  const missingAll = await resolveEditorialRoute({}, { provider: null, model: null }, { stage: 'assessment' })
  assert.equal(missingAll.code, 'EDITORIAL_MODEL_UNAVAILABLE')
  assert.equal(calls.stream.length, 0)
})

// ---------------------------------------------------------------------------
// Profile-patch host validation
// ---------------------------------------------------------------------------

test('validateEditorialProfilePatch checks model/effort patches after merging with base, without saving or streaming', async () => {
  const { ctx, calls } = makeCtx()
  const base = {
    assessment: { model: { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' } },
    synthesis: { model: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' } },
  }
  const effortOnly = await validateEditorialProfilePatch({ synthesis: { model: { reasoningEffort: 'high' } } }, ctx, { base })
  assert.equal(effortOnly.ok, true, JSON.stringify(effortOnly))
  assert.deepEqual(effortOnly.patch, { synthesis: { model: { reasoningEffort: 'high' } } })
  assert.deepEqual(effortOnly.profiles, { synthesis: { provider: 'synth', model: 'synth-m', reasoningEffort: 'high', source: 'custom' } })
  assert.equal(calls.infos.some((row) => row.provider === 'synth' && row.model === 'synth-m'), true)
  assert.equal(calls.stream.length, 0)

  const full = await validateEditorialProfilePatch({ editorial: { assessment: { model: { provider: 'host', model: 'host-m', reasoningEffort: 'low' } } } }, ctx, { base })
  assert.equal(full.ok, true, JSON.stringify(full))
  assert.deepEqual(full.profiles.assessment, { provider: 'host', model: 'host-m', reasoningEffort: 'low', source: 'custom' })

  const follow = await validateEditorialProfilePatch({ assessment: { model: { provider: null, model: null } } }, ctx, { base })
  assert.equal(follow.ok, true, JSON.stringify(follow))
  assert.deepEqual(follow.profiles.assessment, { provider: 'host', model: 'host-m', reasoningEffort: 'medium', source: 'host' }, 'switching to host follows the host-selected effort; a stored custom effort is ignored while provider/model are null')
})

test('validateEditorialProfilePatch returns the resolver reason and never requires host services for prompt-only patches', async () => {
  const { ctx } = makeCtx()
  const base = { synthesis: { model: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' } } }
  const unsupported = await validateEditorialProfilePatch({ synthesis: { model: { reasoningEffort: 'ultra' } } }, ctx, { base })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.code, 'INVALID_EDITORIAL_MODEL_PROFILE')
  assert.equal(unsupported.stage, 'synthesis')
  assert.equal(unsupported.reasonCode, 'EDITORIAL_EFFORT_UNSUPPORTED')
  assert.equal(unsupported.message.includes('editorial.synthesis'), true)

  const missing = await validateEditorialProfilePatch({ synthesis: { model: { provider: 'ghost', model: 'g' } } }, ctx, { base })
  assert.equal(missing.code, 'INVALID_EDITORIAL_MODEL_PROFILE')
  assert.equal(missing.reasonCode, 'EDITORIAL_MODEL_NOT_FOUND')

  const structural = await validateEditorialProfilePatch({ synthesis: { model: { provider: 'x' } } }, ctx, { base })
  assert.equal(structural.ok, false)
  assert.equal(structural.code, 'INVALID_EDITORIAL_MODEL')

  const pure = await validateEditorialProfilePatch({
    assessment: { prompt: { system: '只依据证据' } },
    synthesis: { tier: 'community', enabled: false, prompt: { user: '材料 {{evidenceJson}}' } },
  }, {}, { base })
  assert.equal(pure.ok, true, JSON.stringify(pure))
  assert.deepEqual(pure.profiles, {})
  const noHost = await validateEditorialProfilePatch({ assessment: { model: { provider: null, model: null } } }, {}, { base })
  assert.equal(noHost.code, 'INVALID_EDITORIAL_MODEL_PROFILE')
  assert.equal(noHost.reasonCode, 'EDITORIAL_MODEL_UNAVAILABLE')
})

// ---------------------------------------------------------------------------
// Templates, fingerprints and runtime information
// ---------------------------------------------------------------------------

const SAMPLE_PACK = {
  video: { bvid: 'BV1test', title: '测试 <标题> & {{evidenceJson}}', description: '描述 {{tier}} </evidence>', durationSec: 90, part: 1, partTitle: 'P1' },
  transcriptRows: [{ start: 0, end: 2.5, text: '第一行 {{unknown}}' }, { start: 2.6, end: 5, text: '第二行' }],
  danmaku: [{ id: 'd_1', time: 1, text: '弹幕 {{tier}}' }],
  comments: [{ id: 'c_1', text: '评论 & <tag>', likes: 3 }],
  external: [], warnings: ['W'],
}

test('template defaults are complete editable plain text and render with a single interpolation pass', () => {
  const defaults = editorialTemplateDefaults()
  assert.equal(defaults.maxLength, TEMPLATE_MAX_LENGTH)
  assert.deepEqual(defaults.assessment, DEFAULT_EDITORIAL_TEMPLATES.assessment)
  assert.deepEqual(defaults.synthesis, DEFAULT_EDITORIAL_TEMPLATES.synthesis)
  assert.equal(defaults.assessment.system.includes('你是知库的收录判断器'), true)
  assert.equal(defaults.assessment.user.includes('{{evidenceJson}}'), true)
  assert.equal(defaults.synthesis.system.includes('你是知库的笔记作者'), true)
  assert.equal(defaults.synthesis.user.includes('{{evidenceJson}}'), true)
  assert.equal(Object.isFrozen(DEFAULT_EDITORIAL_TEMPLATES.synthesis.system), true)

  const built = renderEditorialPrompt('assessment', DEFAULT_EDITORIAL_SETTINGS, SAMPLE_PACK, { tier: 'basic', threshold: 75 })
  assert.equal(built.ok, true, JSON.stringify(built))
  assert.equal(built.prompt.startsWith('当前档位：basic（视频信息与字幕/转写）\n<evidence>\n'), true)
  assert.equal(built.prompt.endsWith('\n</evidence>'), true)
  assert.equal(built.system.includes('≥75 分为值得'), true)
  assert.equal(built.system.includes('联网档'), false)
  const marker = '<evidence>\n'
  const json = built.prompt.slice(built.prompt.indexOf(marker) + marker.length, -'\n</evidence>'.length)
  const evidence = JSON.parse(json)
  assert.equal(evidence.video.title, '测试 <标题> & {{evidenceJson}}')
  assert.equal(evidence.transcript[0].text, '第一行 {{unknown}}')
  assert.equal(evidence.comments[0].likes, 3)
  for (const raw of ['<标题>', '<tag>', '</evidence>']) assert.equal(json.includes(raw), false, 'untrusted JSON must escape angle brackets: ' + raw)
  assert.equal(json.includes('\\u003c标题\\u003e'), true)
  assert.equal(evidence.video.description, '描述 {{tier}} </evidence>', 'literal placeholders in untrusted evidence are never re-rendered')
  assert.equal(built.prompt.includes('第一行 {{unknown}}'), true)
})

test('custom templates interpolate allowed variables once and keep literal user placeholders untouched', () => {
  const settings = {
    assessment: { prompt: { system: '系统 {{threshold}} / {{tier}} / {{webRubricRule}} / {{dims}} / {{dataRule}}', user: '重试={{retryLine}} 原始={{retryErrors}} 档={{tierLabel}} 证据={{evidenceJson}}' } },
    synthesis: { prompt: { system: '标题={{templateId}} 说明={{templatePrompt}} 行={{templatePromptLine}} 外={{webExternalRule}}', user: '证据开始\n{{evidenceJson}}\n证据结束' } },
  }
  const a = renderEditorialPrompt('assessment', settings, SAMPLE_PACK, { tier: 'web', threshold: 0, retryErrors: ['score: 超范围', 'reasons: 空'] })
  assert.equal(a.ok, true, JSON.stringify(a))
  assert.equal(a.system.startsWith('系统 0 / web / '), true)
  assert.equal(a.system.includes('联网档评分时，把本次实际搜到并读过的外部资料作为事实核查参考'), true)
  assert.equal(a.prompt.includes('重试=上次输出未通过校验，请修正：score: 超范围；reasons: 空'), true)
  assert.equal(a.prompt.includes('证据={"video":'), true, 'the outer evidence placeholder is replaced by raw JSON')
  assert.equal(a.prompt.split('{{evidenceJson}}').length - 1, 1, 'the only remaining literal comes from the quoted video title, proving single-pass interpolation')
  assert.equal(a.prompt.includes('&lt;'), false)

  const s = renderEditorialPrompt('synthesis', settings, SAMPLE_PACK, { tier: 'basic', templateId: 'recipe', templatePrompt: '步骤：{{tier}}', retryErrors: [] })
  assert.equal(s.ok, true, JSON.stringify(s))
  assert.equal(s.system, '标题=recipe 说明=步骤：{{tier}} 行=模板说明：\n步骤：{{tier}} 外=')
  assert.equal(s.prompt.startsWith('证据开始\n{'), true)
  assert.equal(s.prompt.endsWith('\n证据结束'), true)
  assert.equal(s.prompt.includes('{{tier}}'), true, 'templatePrompt is inserted literally and never interpolated recursively')
  assert.equal(JSON.parse(s.prompt.slice('证据开始\n'.length, -'\n证据结束'.length)).video.title, '测试 <标题> & {{evidenceJson}}')
})

test('template inspection rejects unknown variables, malformed braces, missing evidence, empty or oversized text', () => {
  const check = (prompt) => validateEditorialPatch({ synthesis: { prompt } })
  assert.equal(check({ system: 'ok {{tier}} {{evidenceOutputRule}}' }).ok, true)
  assert.equal(check({ system: '{{tier}} {{ tier }}' }).ok, true)
  assert.equal(check({ user: '{{evidenceJson}} 与 {{evidenceJson}}' }).ok, true)
  assert.equal(check({ system: '{{unknownVar}}' }).code, 'EDITORIAL_TEMPLATE_UNKNOWN_VARIABLE')
  assert.equal(check({ user: '{{evidenceJson}} {{templatePromptLine}}' }).ok, true)
  for (const bad of ['{{{tier}}}', '{{tier}}}', '{{{{tier}}}}', 'x {{ tier + 1 }}', 'x {{tier', 'x tier}}', '{{1tier}}']) {
    assert.equal(check({ system: bad }).code, 'EDITORIAL_TEMPLATE_SYNTAX', bad)
  }
  assert.equal(check({ user: '材料' }).code, 'EDITORIAL_TEMPLATE_EVIDENCE_REQUIRED')
  assert.equal(check({ user: '{{evidenceJson}}' }).ok, true)
  assert.equal(check({ system: 'x'.repeat(TEMPLATE_MAX_LENGTH) }).ok, true)
  assert.equal(check({ system: 'x'.repeat(TEMPLATE_MAX_LENGTH + 1) }).code, 'EDITORIAL_TEMPLATE_TOO_LONG')
  assert.equal(check({ system: '   ' }).code, 'INVALID_EDITORIAL_TEMPLATE')
  const raw = renderEditorialPrompt('assessment', {}, SAMPLE_PACK, {})
  assert.equal(raw.ok, true)
  assert.equal(raw.templateHash, editorialPromptTemplateHash(DEFAULT_EDITORIAL_SETTINGS, 'assessment'))
})

test('template hashes and stage fingerprints change for every execution dimension and stay stable otherwise', () => {
  const defaults = editorialTemplateDefaults()
  assert.equal(editorialTemplatesOf(DEFAULT_EDITORIAL_SETTINGS, 'assessment').usesDefault.system, true)
  assert.equal(editorialTemplatesOf(DEFAULT_EDITORIAL_SETTINGS, 'assessment').usesDefault.user, true)
  assert.equal(editorialTemplatesOf({ assessment: { prompt: { system: '自定义' } } }, 'assessment').usesDefault.system, false)
  assert.equal(editorialTemplatesOf({ assessment: { prompt: { system: '自定义' } } }, 'assessment').usesDefault.user, true)
  assert.equal(editorialTemplatesOf({ synthesis: { prompt: { user: '证据 {{evidenceJson}}' } } }, 'synthesis').user, '证据 {{evidenceJson}}')
  assert.throws(() => editorialTemplatesOf({}, 'other'), /unknown editorial stage/)

  const baseHash = editorialPromptTemplateHash(DEFAULT_EDITORIAL_SETTINGS, 'synthesis')
  assert.equal(baseHash, editorialPromptTemplateHash(DEFAULT_EDITORIAL_SETTINGS, 'synthesis'))
  assert.notEqual(baseHash, editorialPromptTemplateHash({ synthesis: { prompt: { system: '改过的系统提示' } } }, 'synthesis'))
  assert.notEqual(baseHash, editorialPromptTemplateHash({ synthesis: { prompt: { user: '{{evidenceJson}} 改过' } } }, 'synthesis'))
  assert.notEqual(baseHash, editorialPromptTemplateHash(DEFAULT_EDITORIAL_SETTINGS, 'assessment'))
  assert.equal(baseHash.length, 64)

  const resolved = { route: { provider: 'host', model: 'host-m', reasoningEffort: 'low' }, provider: 'host', model: 'host-m', reasoningEffort: 'low' }
  const base = editorialStageProfileFingerprint('synthesis', DEFAULT_EDITORIAL_SETTINGS, resolved)
  assert.equal(base, editorialStageProfileFingerprint('synthesis', DEFAULT_EDITORIAL_SETTINGS, resolved))
  assert.equal(base.length, 64)
  const variants = [
    editorialStageProfileFingerprint('synthesis', DEFAULT_EDITORIAL_SETTINGS, { ...resolved, route: { provider: 'alt', model: 'host-m', reasoningEffort: 'low' } }),
    editorialStageProfileFingerprint('synthesis', DEFAULT_EDITORIAL_SETTINGS, { ...resolved, route: { provider: 'host', model: 'host-second', reasoningEffort: 'low' } }),
    editorialStageProfileFingerprint('synthesis', DEFAULT_EDITORIAL_SETTINGS, { ...resolved, route: { provider: 'host', model: 'host-m', reasoningEffort: 'high' } }),
    editorialStageProfileFingerprint('synthesis', { synthesis: { teamCollaboration: true } }, resolved),
    editorialStageProfileFingerprint('synthesis', { synthesis: { prompt: { system: '改过的系统提示' } } }, resolved),
    editorialStageProfileFingerprint('synthesis', DEFAULT_EDITORIAL_SETTINGS, { ...resolved, reasoningEffort: null, route: { provider: 'host', model: 'host-m' } }),
    editorialStageProfileFingerprint('assessment', DEFAULT_EDITORIAL_SETTINGS, resolved),
  ]
  for (const variant of variants) assert.notEqual(variant, base)
  assert.equal(new Set([base, ...variants]).size, 1 + variants.length)

  const legacy = 'legacy-fingerprint'
  const cacheBase = editorialProfileCacheFingerprint(legacy, { assessment: base })
  assert.equal(cacheBase.length, 64)
  assert.equal(cacheBase, editorialProfileCacheFingerprint(legacy, { assessment: base }))
  assert.equal(editorialProfileCacheFingerprint(legacy, { assessment: base, synthesis: resolved }), editorialProfileCacheFingerprint(legacy, { assessment: base, synthesis: resolved }))
  assert.notEqual(cacheBase, editorialProfileCacheFingerprint(legacy + 'x', { assessment: base }))
  assert.notEqual(cacheBase, editorialProfileCacheFingerprint(legacy, { assessment: base + 'x' }))
  assert.equal(cacheBase, editorialProfileCacheFingerprint(legacy, { assessment: base, synthesis: null }))
  assert.notEqual(cacheBase, editorialProfileCacheFingerprint(legacy, { assessment: base, synthesis: 'synthesis-profile-fingerprint' }))
})

test('editorialRuntimeInfo returns normalized settings, catalog, full defaults, effective templates and truthful stage availability', async () => {
  const config = {
    editorial: {
      assessment: { model: { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }, prompt: { system: '只判断 {{threshold}}' } },
      synthesis: { tier: 'web', model: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' } },
    },
  }
  const { ctx, calls } = makeCtx()
  const info = await editorialRuntimeInfo(ctx, config)
  assert.equal(info.settings.assessment.model.provider, 'alt')
  assert.deepEqual(info.settings.synthesis.model, { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' })
  assert.equal(info.settings.synthesis.tier, 'web')
  assert.equal(info.catalog.ok, true)
  assert.equal(info.catalog.providers.length, 3)
  assert.equal(info.templates.defaults.assessment.system.includes('{{evidenceJson}}') === false, true)
  assert.equal(info.templates.defaults.assessment.user.includes('{{evidenceJson}}'), true)
  assert.equal(info.templates.defaults.synthesis.user.includes('{{evidenceJson}}'), true)
  assert.equal(info.templates.defaults.assessment.system.startsWith('你是知库的收录判断器'), true)
  assert.equal(info.templates.defaults.maxLength, TEMPLATE_MAX_LENGTH)
  assert.equal(info.templates.effective.assessment.system, '只判断 {{threshold}}')
  assert.equal(info.templates.effective.assessment.hash, info.capabilities.stages.assessment.templateHash)
  assert.equal(info.templates.effective.synthesis.system, DEFAULT_EDITORIAL_TEMPLATES.synthesis.system)

  const assessment = info.capabilities.stages.assessment
  assert.equal(assessment.available, true)
  assert.equal(assessment.stage, 'assessment')
  assert.equal(assessment.source, 'custom')
  assert.equal(assessment.provider, 'alt')
  assert.equal(assessment.model, 'alt-m')
  assert.equal(assessment.reasoningEffort, 'high')
  assert.equal(assessment.effortSource, 'explicit')
  assert.equal(assessment.teamCollaboration, false)
  assert.equal(assessment.templateUsesDefault.system, false)
  assert.equal(assessment.templateUsesDefault.user, true)
  assert.equal(assessment.profileFingerprint, editorialStageProfileFingerprint('assessment', info.settings, { route: { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' } }))
  assert.equal(assessment.config.model.provider, 'alt')
  const synthesis = info.capabilities.stages.synthesis
  assert.equal(synthesis.available, true)
  assert.equal(synthesis.provider, 'synth')
  assert.equal(synthesis.reasoningEffort, 'low')
  assert.equal(synthesis.templateUsesDefault.system, true)
  assert.equal(info.capabilities.model.available, true)
  assert.deepEqual(info.capabilities.model, { available: true, provider: 'host', model: 'host-m' })
  assert.deepEqual(info.capabilities.web, { available: true, mode: 'model-builtin' })
  assert.equal(info.capabilities.team.available, false)
  assert.equal(info.capabilities.team.code, 'EDITORIAL_TEAM_UNAVAILABLE')
  assert.equal(info.capabilities.policyVersion, EDITORIAL_POLICY_VERSION)
  assert.equal(typeof info.capabilities.team.reason, 'string')
  assert.equal(info.capabilities.team.reason.length > 10, true)
  assert.equal(calls.stream.length, 0)

  // Returned settings are a copy: mutating them must not affect the source config.
  info.settings.assessment.prompt.system = 'changed'
  assert.equal(config.editorial.assessment.prompt.system, '只判断 {{threshold}}')
})

test('editorialRuntimeInfo reports unavailable stages and team mode without falling back or pretending availability', async () => {
  const { ctx, calls } = makeCtx()
  const missing = await editorialRuntimeInfo(ctx, {
    editorial: {
      assessment: { model: { provider: 'ghost', model: 'g', reasoningEffort: null } },
      synthesis: { model: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' } },
    },
  })
  assert.equal(missing.capabilities.stages.assessment.available, false)
  assert.equal(missing.capabilities.stages.assessment.code, 'EDITORIAL_MODEL_NOT_FOUND')
  assert.equal(missing.capabilities.stages.assessment.stage, 'assessment')
  assert.equal(typeof missing.capabilities.stages.assessment.profileFingerprint, 'string')
  assert.equal(missing.capabilities.stages.synthesis.available, true, 'one bad stage must not hide the other stage availability')

  const teamCtx = {
    ...ctx,
    agents: { create() {}, get() {} },
    permissionPresets: { catalog() {}, set() {} },
    agentTeams: { isEnabled() {}, listTasks() {} },
  }
  const teamInfo = await editorialRuntimeInfo(teamCtx, { editorial: { synthesis: { teamCollaboration: true } } })
  assert.equal(teamInfo.settings.synthesis.teamCollaboration, true)
  assert.equal(teamInfo.capabilities.stages.synthesis.available, false)
  assert.equal(teamInfo.capabilities.stages.synthesis.code, 'EDITORIAL_TEAM_UNAVAILABLE')
  assert.equal(teamInfo.capabilities.stages.synthesis.teamCollaboration, true)
  assert.equal(teamInfo.capabilities.stages.synthesis.provider, 'host')
  assert.equal(teamInfo.capabilities.stages.synthesis.model, 'host-m', 'effective route stays visible while execution is refused')
  assert.equal(teamInfo.capabilities.stages.synthesis.message.includes('团队协作模式当前不可用'), true)
  assert.equal(teamInfo.capabilities.team.available, false)
  assert.equal(teamInfo.capabilities.team.hostServicesPresent, true)
  assert.equal(teamInfo.capabilities.stages.assessment.available, true, 'team mode is per stage')
  assert.equal(calls.stream.length, 0)

  const customNoHost = makeCtx({ selection: null })
  const custom = await editorialRuntimeInfo(customNoHost.ctx, { editorial: { assessment: { model: { provider: 'alt', model: 'alt-m' } } } })
  assert.equal(custom.capabilities.model.available, false)
  assert.equal(custom.capabilities.stages.assessment.available, true)
  assert.equal(custom.capabilities.stages.assessment.source, 'custom')
  assert.equal(custom.capabilities.stages.assessment.provider, 'alt')
  assert.equal(custom.capabilities.stages.synthesis.available, false)
  assert.equal(custom.capabilities.stages.synthesis.code, 'EDITORIAL_MODEL_UNAVAILABLE')
  assert.equal(custom.capabilities.web.available, false)
})

test('host-follow synthesis inherits the host effort even when the host model does not advertise low; explicit custom low still fails', async () => {
  const changed = makeCtx({ selection: { provider: 'host', model: 'host-m', reasoningEffort: 'high' }, efforts: { 'host/host-m': ['high', 'xhigh', 'max'] } })
  const resolved = await resolveEditorialRoute(changed.ctx, { provider: null, model: null, reasoningEffort: 'low' }, { stage: 'synthesis' })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.reasoningEffort, 'high')
  assert.equal(resolved.effortSource, 'host')
  assert.equal(resolved.inheritedFromHost, true)
  assert.equal(resolved.fallbackFrom, undefined)
  assert.deepEqual(resolved.route, { provider: 'host', model: 'host-m', reasoningEffort: 'high' }, 'the saved legacy low is never sent; the host current effort is used')
  assert.equal(changed.calls.stream.length, 0)

  const info = await editorialRuntimeInfo(changed.ctx, { editorial: { synthesis: { tier: 'web', model: { provider: null, model: null, reasoningEffort: 'low' } } } })
  const stage = info.capabilities.stages.synthesis
  assert.equal(stage.available, true)
  assert.equal(stage.reasoningEffort, 'high')
  assert.equal(stage.effortSource, 'host')
  assert.equal(stage.inheritedFromHost, true)
  assert.equal(stage.fallbackFrom, undefined)
  assert.equal(stage.fallbackNote, undefined)
  assert.deepEqual(info.settings.synthesis.model, { provider: null, model: null, reasoningEffort: 'low' }, 'the saved legacy value is reported but ignored while following host')

  const noEffort = makeCtx({ selection: { provider: 'host', model: 'host-m' }, efforts: { 'host/host-m': ['high'] } })
  const omitted = await resolveEditorialRoute(noEffort.ctx, { provider: null, model: null, reasoningEffort: 'low' }, { stage: 'synthesis' })
  assert.equal(omitted.ok, true, JSON.stringify(omitted))
  assert.equal(omitted.reasoningEffort, null)
  assert.equal(omitted.effortSource, 'model-default')
  assert.equal(Object.hasOwn(omitted.route, 'reasoningEffort'), false, 'without a host-selected effort the field is omitted so the model default applies')

  const custom = await resolveEditorialRoute(changed.ctx, { provider: 'alt', model: 'alt-m', reasoningEffort: 'low' }, { stage: 'synthesis' })
  assert.equal(custom.ok, false)
  assert.equal(custom.code, 'EDITORIAL_EFFORT_UNSUPPORTED')
  const customAssessment = await resolveEditorialRoute(changed.ctx, { provider: 'alt', model: 'alt-m', reasoningEffort: 'low' }, { stage: 'assessment' })
  assert.equal(customAssessment.ok, false)
  assert.equal(customAssessment.code, 'EDITORIAL_EFFORT_UNSUPPORTED')
})
