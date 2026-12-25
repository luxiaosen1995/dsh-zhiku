/**
 * Direct editorial model runner, team refusal and the editorial facade's
 * routing metadata. Offline only: the host llm.stream is a deterministic stub.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  callEditorialModel, editorialCapabilities, editorialTeamCapability, TEAM_UNAVAILABLE_CODE,
} from '../src/editorial.js'
import { runEditorialModel, streamEditorialModel } from '../src/model-runner.js'

const HOST_SELECTION = { provider: 'host', model: 'host-m', reasoningEffort: 'high' }

function makeModelCtx(script, { selection = HOST_SELECTION } = {}) {
  const calls = []
  const catalog = { providers: 0, models: [], infos: [] }
  const holder = { selection }
  const catalogRows = { host: ['host-m'], alt: ['alt-m'], synth: ['synth-m'] }
  const efforts = { 'host/host-m': ['low', 'medium', 'high'], 'alt/alt-m': ['medium', 'high'], 'synth/synth-m': ['low'] }
  const fixedScripts = typeof script === 'function' ? null : (Array.isArray(script?.[0]) ? script : [script])
  const ctx = {
    agentDefaultModel: { currentSelection: () => holder.selection },
    llm: {
      listProviders() { catalog.providers += 1; return Object.keys(catalogRows).map((id) => ({ id, name: id })) },
      async listModels(provider) { catalog.models.push(provider); return (catalogRows[provider] ?? []).map((id) => ({ provider, id, name: id })) },
      async resolveModelInfo(provider, model) {
        catalog.infos.push(provider + '/' + model)
        if (!(efforts[provider + '/' + model])) throw new Error('unknown model info')
        return { provider, id: model, name: model, reasoning: { efforts: efforts[provider + '/' + model].map((id) => ({ id, name: id })), defaultEffort: null } }
      },
      stream(request) {
        calls.push(request)
        const item = fixedScripts ? fixedScripts[calls.length - 1] : script(request, calls.length - 1)
        return (async function* () {
          if (item instanceof Error) throw item
          if (item && typeof item[Symbol.asyncIterator] === 'function') {
            for await (const chunk of item) yield chunk
            return
          }
          for (const chunk of item ?? []) yield chunk
        })()
      },
    },
  }
  return { ctx, calls, catalog, holder }
}

function reply(text, { usage = { inputTokens: 11, outputTokens: 7 }, finish = { kind: 'stop' } } = {}) {
  const chunks = []
  if (text !== undefined) {
    for (let i = 0; i < text.length; i += 4) chunks.push({ type: 'text-delta', text: text.slice(i, i + 4) })
  }
  if (usage !== null) chunks.push({ type: 'usage', usage })
  if (finish !== null) chunks.push({ type: 'finish', reason: finish })
  return chunks
}

// ---------------------------------------------------------------------------
// One tool-less host stream
// ---------------------------------------------------------------------------

test('streamEditorialModel sends exactly one tool-less text request with the explicit route and effort', async () => {
  const { ctx, calls, catalog } = makeModelCtx([reply('你好，知库。')])
  const route = { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }
  const result = await streamEditorialModel(ctx, {
    route, system: '你是判断器。', prompt: '请判断 <证据>', maxTokens: 1234, timeoutMs: 5000, stage: 'synthesis',
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, '你好，知库。')
  assert.equal(result.provider, 'alt')
  assert.equal(result.model, 'alt-m')
  assert.equal(result.reasoningEffort, 'high')
  assert.equal(result.stage, 'synthesis')
  assert.equal(result.requestSent, true)
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7 })
  assert.equal(calls.length, 1)
  const request = calls[0]
  assert.deepEqual(Object.keys(request).sort(), ['maxTokens', 'messages', 'model', 'provider', 'reasoningEffort', 'signal', 'system'])
  assert.equal(request.provider, 'alt')
  assert.equal(request.model, 'alt-m')
  assert.equal(request.reasoningEffort, 'high')
  assert.equal(request.system, '你是判断器。')
  assert.equal(request.maxTokens, 1234)
  assert.equal(request.signal instanceof AbortSignal, true)
  assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text: '请判断 <证据>' }] }])
  assert.equal('tools' in request, false)
  assert.equal('toolChoice' in request, false)
  assert.equal(catalog.providers + catalog.models.length + catalog.infos.length, 0, 'runner never re-discovers; it sends the already resolved profile')
})

test('streamEditorialModel omits null effort, empty system and keeps defaults for caps and timeout', async () => {
  const first = makeModelCtx([reply('直接回复', { usage: null, finish: null })])
  const noOverrides = await streamEditorialModel(first.ctx, {
    route: { provider: 'alt', model: 'alt-m', reasoningEffort: null }, system: '', prompt: '仅文本', stage: 'assessment',
  })
  assert.equal(noOverrides.ok, true, JSON.stringify(noOverrides))
  assert.equal(noOverrides.text, '直接回复')
  assert.equal(noOverrides.stage, 'assessment')
  assert.equal(noOverrides.reasoningEffort, null)
  assert.equal(noOverrides.usage, null)
  const req = first.calls[0]
  assert.equal('reasoningEffort' in req, false, 'null means the model default, never an explicit empty level')
  assert.equal('system' in req, false)
  assert.equal(req.maxTokens, 4096)
  assert.equal(req.messages[0].content[0].text, '仅文本')

  const second = makeModelCtx([reply('x')])
  const nullSystem = await streamEditorialModel(second.ctx, { route: { provider: 'host', model: 'host-m' }, system: null, prompt: 'p', maxTokens: 2048, stage: 'synthesis' })
  assert.equal(nullSystem.ok, true)
  assert.equal(nullSystem.reasoningEffort, null)
  assert.equal('reasoningEffort' in second.calls[0], false)
  assert.equal('system' in second.calls[0], false)

  const defaults = makeModelCtx([reply('y')])
  const defaultStage = await streamEditorialModel(defaults.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p' })
  assert.equal(defaultStage.ok, true)
  assert.equal(defaultStage.stage, 'assessment')
  assert.equal(defaults.calls[0].maxTokens, 4096)
})

test('streamEditorialModel refuses incomplete routes before calling the host', async () => {
  for (const [ctx, route, stage] of [
    [undefined, { provider: 'host', model: 'host-m' }, 'assessment'],
    [{}, { provider: 'host', model: 'host-m' }, 'synthesis'],
    [{ llm: {} }, { provider: 'host', model: 'host-m' }, 'assessment'],
    [makeModelCtx([]).ctx, null, 'synthesis'],
    [makeModelCtx([]).ctx, { provider: '', model: 'm' }, 'assessment'],
    [makeModelCtx([]).ctx, { provider: 'p', model: '' }, 'synthesis'],
  ]) {
    const failed = await streamEditorialModel(ctx, { route, prompt: 'p', stage })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'EDITORIAL_MODEL_UNAVAILABLE')
    assert.equal(failed.requestSent, false)
    assert.equal(failed.stage, stage)
    assert.equal(failed.message.includes(stage === 'synthesis' ? '成文模型' : '判断模型'), true)
  }
})

test('streamEditorialModel handles truncation, finish errors, abort and empty output without returning success', async () => {
  const truncated = makeModelCtx([reply('{"partial":', { finish: { kind: 'max-tokens' }, usage: { inputTokens: 5, outputTokens: 9 } })])
  const cut = await streamEditorialModel(truncated.ctx, { route: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' }, prompt: 'p', stage: 'synthesis' })
  assert.equal(cut.ok, false)
  assert.equal(cut.code, 'EDITORIAL_MODEL_TRUNCATED')
  assert.equal(cut.requestSent, true)
  assert.equal(cut.message.includes('成文模型'), true)
  assert.deepEqual(cut.usage, { inputTokens: 5, outputTokens: 9 })
  assert.equal(cut.provider, 'synth')
  assert.equal(cut.model, 'synth-m')
  assert.equal(cut.reasoningEffort, 'low')

  const errored = makeModelCtx([[{ type: 'usage', usage: { inputTokens: 2, outputTokens: 0 } }, { type: 'finish', reason: { kind: 'error', failure: { code: 'E_RATE', message: 'upstream denied token=top-secret api_key=sk-leak', detail: { nested: 'Bearer also-hidden' } } } }]])
  const failed = await streamEditorialModel(errored.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p', stage: 'assessment' })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'EDITORIAL_MODEL_FAILED')
  assert.equal(failed.requestSent, true)
  assert.equal(failed.message.includes('判断模型调用失败'), true)
  const exposed = JSON.stringify(failed)
  for (const secret of ['top-secret', 'sk-leak', 'also-hidden']) assert.equal(exposed.includes(secret), false, 'failure leaked ' + secret)
  assert.equal(exposed.includes('[redacted]'), true)
  assert.deepEqual(failed.usage, { inputTokens: 2, outputTokens: 0 })
  assert.equal('failure' in failed, true)

  const stringError = makeModelCtx([[{ type: 'finish', reason: { kind: 'error', failure: 'quota exhausted password=hunter2' } }]])
  const stringFailed = await streamEditorialModel(stringError.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p' })
  assert.equal(stringFailed.code, 'EDITORIAL_MODEL_FAILED')
  assert.equal(JSON.stringify(stringFailed).includes('hunter2'), false)

  const bareError = makeModelCtx([[{ type: 'finish', reason: { kind: 'error' } }]])
  assert.equal((await streamEditorialModel(bareError.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p' })).code, 'EDITORIAL_MODEL_FAILED')

  const abortedFinish = makeModelCtx([[{ type: 'text-delta', text: '部分' }, { type: 'finish', reason: { kind: 'aborted' } }]])
  const stopped = await streamEditorialModel(abortedFinish.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p' })
  assert.equal(stopped.ok, false)
  assert.equal(stopped.code, 'EDITORIAL_MODEL_ABORTED')
  assert.equal(stopped.requestSent, true)
  assert.equal(stopped.message.includes('被中止'), true)

  for (const chunks of [[], [{ type: 'text-delta', text: '   ' }, { type: 'finish', reason: { kind: 'stop' } }], [{ type: 'text-delta', text: 42 }, { type: 'usage', usage: 'bad' }, null, { type: 'unknown' }, { type: 'finish', reason: { kind: 'stop' } }]]) {
    const empty = makeModelCtx([chunks])
    const blank = await streamEditorialModel(empty.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p' })
    assert.equal(blank.ok, false)
    assert.equal(blank.code, 'EDITORIAL_MODEL_EMPTY')
    assert.equal(blank.requestSent, true)
    assert.equal(blank.message.includes('没有返回可用文本'), true)
  }
})

test('streamEditorialModel redacts transport exceptions and distinguishes timeout, caller abort and pre-aborted signals', async () => {
  const transport = makeModelCtx(() => new Error('socket reset Authorization: Bearer top-secret-token api_key=sk-other'))
  const failed = await streamEditorialModel(transport.ctx, { route: { provider: 'host', model: 'host-m', reasoningEffort: 'medium' }, prompt: 'p' })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'EDITORIAL_MODEL_FAILED')
  assert.equal(failed.requestSent, true)
  assert.equal(failed.usage, null)
  assert.equal(failed.reasoningEffort, 'medium')
  for (const secret of ['top-secret-token', 'sk-other']) assert.equal(JSON.stringify(failed).includes(secret), false)
  assert.equal(failed.message.includes('[redacted]'), true)

  const pre = new AbortController()
  pre.abort()
  const preAborted = makeModelCtx([reply('never')])
  const immediate = await streamEditorialModel(preAborted.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p', signal: pre.signal })
  assert.equal(immediate.ok, false)
  assert.equal(immediate.code, 'EDITORIAL_MODEL_ABORTED')
  assert.equal(immediate.requestSent, false)
  assert.equal(preAborted.calls.length, 0)

  function hangingCtx() {
    const made = makeModelCtx([])
    made.ctx.llm.stream = (request) => {
      made.calls.push(request)
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              return new Promise((_, reject) => {
                const fail = () => reject(Object.assign(new Error('operation aborted'), { name: 'AbortError' }))
                if (request.signal.aborted) fail()
                else request.signal.addEventListener('abort', fail, { once: true })
              })
            },
            return() { return Promise.resolve({ done: true, value: undefined }) },
          }
        },
      }
    }
    return made
  }

  const timed = hangingCtx()
  const started = Date.now()
  const timeout = await streamEditorialModel(timed.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p', timeoutMs: 25 })
  const elapsed = Date.now() - started
  assert.equal(timeout.ok, false)
  assert.equal(timeout.code, 'EDITORIAL_MODEL_TIMEOUT')
  assert.equal(timeout.requestSent, true)
  assert.equal(timeout.message.includes('判断模型调用超时'), true)
  assert.equal(timed.calls[0].signal.aborted, true, 'the per-request signal is aborted on timeout')
  assert.equal(elapsed < 1500, true, 'a short timeout must not be clamped to a longer floor: ' + elapsed + 'ms')

  const externally = hangingCtx()
  const controller = new AbortController()
  const pending = streamEditorialModel(externally.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p', timeoutMs: 5000, signal: controller.signal })
  setTimeout(() => controller.abort(), 15)
  const cancelled = await pending
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.code, 'EDITORIAL_MODEL_ABORTED')
  assert.equal(cancelled.requestSent, true)
  assert.equal(cancelled.message.includes('调用已取消'), true)
  assert.equal(externally.calls[0].signal.aborted, true)

  const finishAborted = makeModelCtx([])
  finishAborted.ctx.llm.stream = (request) => {
    finishAborted.calls.push(request)
    return (async function* () {
      await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }))
      yield { type: 'finish', reason: { kind: 'aborted' } }
    })()
  }
  const timedFinish = await streamEditorialModel(finishAborted.ctx, { route: { provider: 'host', model: 'host-m' }, prompt: 'p', timeoutMs: 20 })
  assert.equal(timedFinish.ok, false)
  assert.equal(timedFinish.code, 'EDITORIAL_MODEL_TIMEOUT')
  assert.equal(timedFinish.message.includes('调用超时'), true)
})

// ---------------------------------------------------------------------------
// Team capability and dispatcher refusal
// ---------------------------------------------------------------------------

test('team capability is always unavailable and explains missing host services without pretending', () => {
  const full = { agents: { create() {}, get() {} }, permissionPresets: { catalog() {}, set() {} }, agentTeams: { isEnabled() {}, listTasks() {} } }
  const complete = editorialTeamCapability(full)
  assert.equal(complete.available, false)
  assert.equal(complete.code, TEAM_UNAVAILABLE_CODE)
  assert.equal(complete.code, 'EDITORIAL_TEAM_UNAVAILABLE')
  assert.equal(complete.hostServicesPresent, true)
  assert.deepEqual(complete.missing, [])
  assert.equal(complete.reasons.length, 3)
  assert.equal(complete.reason.includes('AgentRegistry'), true)
  assert.equal(complete.reason.includes('不是 agent 作用域'), true)
  assert.equal(complete.reason.includes('不将直连模型调用冒充团队模式'), true)
  assert.equal(complete.message.includes('团队协作模式当前不可用'), true)
  assert.equal(complete.message.includes('没有退回直连模型'), true)
  assert.equal(complete.isolation, 'unavailable')

  const viaGet = editorialTeamCapability({ get(name) { return full[name] } })
  assert.equal(viaGet.hostServicesPresent, true)
  assert.equal(viaGet.available, false)

  const missing = editorialTeamCapability({ agents: { create() {} } })
  assert.equal(missing.available, false)
  assert.equal(missing.hostServicesPresent, false)
  assert.deepEqual(missing.missing, ['agents.create/get', 'permissionPresets.catalog/set', 'agentTeams.isEnabled/listTasks'])
  assert.equal(missing.reason.includes('缺少公开的团队服务方法'), true)
  assert.equal(missing.message.includes('缺少公开的团队服务方法'), true)

  const empty = editorialTeamCapability()
  assert.equal(empty.available, false)
  assert.equal(empty.hostServicesPresent, false)
  assert.equal(editorialTeamCapability(null).available, false)
  assert.equal(editorialCapabilities(full).team.available, false)
  assert.equal(editorialCapabilities(full).team.hostServicesPresent, true)
  assert.equal(editorialCapabilities({}).model.available, false)
})

test('runEditorialModel refuses team mode even with every host service and a working direct stream, making zero model calls', async () => {
  const made = makeModelCtx([reply('should never be generated')])
  Object.assign(made.ctx, {
    agents: { create() { throw new Error('must not create an agent') }, get() { throw new Error('must not fetch an agent') } },
    permissionPresets: { catalog() { return [] }, set() { throw new Error('must not change presets') } },
    agentTeams: { isEnabled() { return true }, listTasks() { return [] } },
  })
  const route = { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }
  const refused = await runEditorialModel(made.ctx, { stage: 'synthesis', route, teamCollaboration: true, system: 's', prompt: 'p' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, TEAM_UNAVAILABLE_CODE)
  assert.equal(refused.requestSent, false)
  assert.equal(refused.team.available, false)
  assert.equal(refused.team.hostServicesPresent, true)
  assert.equal(refused.teamCollaboration, true)
  assert.equal(refused.stage, 'synthesis')
  assert.equal(refused.provider, 'alt')
  assert.equal(refused.model, 'alt-m')
  assert.equal(refused.reasoningEffort, 'high')
  assert.equal(refused.message.includes('团队协作模式当前不可用'), true)
  assert.equal(made.calls.length, 0)
  assert.equal(made.catalog.providers, 0)

  const withoutStream = await runEditorialModel({}, { stage: 'assessment', route, teamCollaboration: true, prompt: 'p' })
  assert.equal(withoutStream.code, TEAM_UNAVAILABLE_CODE)
  assert.equal(withoutStream.requestSent, false)
  assert.equal(withoutStream.message.includes('缺少公开的团队服务方法'), true)

  const direct = await runEditorialModel(made.ctx, { stage: 'assessment', route, teamCollaboration: false, system: '系统', prompt: '直连' })
  assert.equal(direct.ok, true, JSON.stringify(direct))
  assert.equal(direct.teamCollaboration, false)
  assert.equal(direct.text, 'should never be generated')
  assert.equal(made.calls.length, 1)
})

// ---------------------------------------------------------------------------
// editorial.js facade
// ---------------------------------------------------------------------------

test('callEditorialModel keeps an explicit route verbatim, returns usage, and never calls catalog discovery', async () => {
  const made = makeModelCtx([reply('显式路由回复')])
  const result = await callEditorialModel(made.ctx, {
    route: { provider: 'alt', model: 'alt-m', reasoningEffort: 'medium' }, system: '系统', prompt: '提示', maxTokens: 900, stage: 'synthesis',
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, '显式路由回复')
  assert.equal(result.provider, 'alt')
  assert.equal(result.model, 'alt-m')
  assert.equal(result.reasoningEffort, 'medium')
  assert.equal(result.usage.inputTokens, 11)
  assert.equal(result.teamCollaboration, false)
  assert.equal(result.stage, 'synthesis')
  assert.equal(result.requestSent, true)
  assert.equal(made.catalog.providers + made.catalog.models.length + made.catalog.infos.length, 0)
  assert.equal(made.calls.length, 1)
  const request = made.calls[0]
  assert.equal(request.provider, 'alt')
  assert.equal(request.model, 'alt-m')
  assert.equal(request.reasoningEffort, 'medium')
  assert.equal(request.maxTokens, 900)
  assert.equal('tools' in request, false)

  const bare = makeModelCtx([reply('no effort')])
  const routed = await callEditorialModel(bare.ctx, { route: { provider: 'alt', model: 'alt-m' }, prompt: 'p', stage: 'assessment' })
  assert.equal(routed.ok, true, JSON.stringify(routed))
  assert.equal(routed.reasoningEffort, null)
  assert.equal('reasoningEffort' in bare.calls[0], false)

  const override = makeModelCtx([reply('override')])
  const legacy = await callEditorialModel(override.ctx, { route: { provider: 'alt', model: 'alt-m' }, reasoningEffort: 'high', prompt: 'p' })
  assert.equal(legacy.ok, true)
  assert.equal(legacy.reasoningEffort, 'high')
  assert.equal(override.calls[0].reasoningEffort, 'high')
})

test('callEditorialModel with a profile resolves each stage route: custom null effort is model-default, host-follow inherits host effort', async () => {
  const custom = makeModelCtx([reply('alt custom')])
  const result = await callEditorialModel(custom.ctx, {
    profile: { provider: 'alt', model: 'alt-m', reasoningEffort: null }, stage: 'assessment', prompt: 'p', teamCollaboration: false,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.provider, 'alt')
  assert.equal(result.model, 'alt-m')
  assert.equal(result.reasoningEffort, null)
  assert.equal(result.teamCollaboration, false)
  assert.equal('reasoningEffort' in custom.calls[0], false)
  assert.equal(custom.catalog.providers, 1)
  assert.deepEqual(custom.catalog.models, ['alt'])
  assert.deepEqual(custom.catalog.infos, [], 'custom assessment null effort is model default, not host inherited high')

  const synthesis = makeModelCtx([reply('host effort')])
  const hostFollow = await callEditorialModel(synthesis.ctx, {
    profile: { provider: null, model: null, reasoningEffort: 'low' }, stage: 'synthesis', prompt: 'p',
  })
  assert.equal(hostFollow.ok, true, JSON.stringify(hostFollow))
  assert.equal(hostFollow.provider, 'host')
  assert.equal(hostFollow.model, 'host-m')
  assert.equal(hostFollow.reasoningEffort, 'high', 'host-follow synthesis inherits the host current effort and ignores the stored low')
  assert.equal(synthesis.calls[0].reasoningEffort, 'high')
  assert.deepEqual(synthesis.catalog.infos, [], 'inherited host effort is not revalidated against the explicit-effort catalog path')

  const customLow = makeModelCtx([reply('synth low')])
  const low = await callEditorialModel(customLow.ctx, {
    profile: { provider: 'synth', model: 'synth-m', reasoningEffort: 'low' }, stage: 'synthesis', prompt: 'p',
  })
  assert.equal(low.ok, true, JSON.stringify(low))
  assert.equal(low.reasoningEffort, 'low')
  assert.equal(customLow.calls[0].reasoningEffort, 'low', 'an explicit custom low is still sent when the model advertises it')

  const inherited = makeModelCtx([reply('host effort')])
  const hostProfile = await callEditorialModel(inherited.ctx, { profile: { provider: null, model: null, reasoningEffort: null }, stage: 'assessment', prompt: 'p' })
  assert.equal(hostProfile.ok, true)
  assert.equal(hostProfile.reasoningEffort, 'high', 'assessment null follows the host selection effort')
  assert.equal(inherited.calls[0].reasoningEffort, 'high')
})

test('callEditorialModel surfaces resolver failures before any model call', async () => {
  const made = makeModelCtx([reply('must not run')])
  const unsupported = await callEditorialModel(made.ctx, {
    profile: { provider: 'alt', model: 'alt-m', reasoningEffort: 'low' }, stage: 'assessment', prompt: 'p',
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.code, 'EDITORIAL_EFFORT_UNSUPPORTED')
  assert.equal(unsupported.routeErrorCode, 'EDITORIAL_EFFORT_UNSUPPORTED')
  assert.equal(made.calls.length, 0)
  const missing = await callEditorialModel(made.ctx, { profile: { provider: 'ghost', model: 'g' }, stage: 'synthesis', prompt: 'p' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'EDITORIAL_MODEL_NOT_FOUND')
  assert.equal(made.calls.length, 0)
  const noHost = makeModelCtx([reply('x')], { selection: null })
  const hostless = await callEditorialModel(noHost.ctx, { profile: { provider: null, model: null }, stage: 'assessment', prompt: 'p' })
  assert.equal(hostless.code, 'EDITORIAL_MODEL_UNAVAILABLE')
  assert.equal(noHost.calls.length, 0)
})

test('callEditorialModel team mode refuses before stream even on an explicit route or valid profile and never mutates into direct chat', async () => {
  const made = makeModelCtx([reply('must never be sent')])
  Object.assign(made.ctx, {
    agents: { create() {}, get() {} }, permissionPresets: { catalog() {}, set() {} }, agentTeams: { isEnabled() {}, listTasks() {} },
  })
  const explicit = await callEditorialModel(made.ctx, {
    route: { provider: 'alt', model: 'alt-m', reasoningEffort: 'high' }, prompt: 'p', stage: 'assessment', teamCollaboration: true,
  })
  assert.equal(explicit.ok, false)
  assert.equal(explicit.code, 'EDITORIAL_TEAM_UNAVAILABLE')
  assert.equal(explicit.requestSent, false)
  assert.equal(explicit.teamCollaboration, true)
  assert.equal(explicit.team.available, false)
  assert.equal(explicit.team.hostServicesPresent, true)
  assert.equal(explicit.provider, 'alt')
  assert.equal(explicit.model, 'alt-m')
  assert.equal(made.calls.length, 0)

  const profile = await callEditorialModel(made.ctx, {
    profile: { provider: 'alt', model: 'alt-m' }, prompt: 'p', stage: 'synthesis', teamCollaboration: true,
  })
  assert.equal(profile.ok, false)
  assert.equal(profile.code, 'EDITORIAL_TEAM_UNAVAILABLE')
  assert.equal(profile.requestSent, false)
  assert.equal(profile.provider, 'alt', 'known raw profile ids may be shown as diagnostics without being treated as a validated route')
  assert.equal(profile.model, 'alt-m')
  assert.equal(made.calls.length, 0, 'a profile that would normally resolve must still not fall back to a direct stream')

  // A profile's own teamCollaboration is a stage setting, not an implicit direct-call switch.
  const directOnly = await callEditorialModel(made.ctx, { profile: { provider: 'alt', model: 'alt-m', teamCollaboration: true }, prompt: 'p', stage: 'assessment' })
  assert.equal(directOnly.ok, true, 'orchestration must pass teamCollaboration explicitly; runEditorialModel remains the enforcing layer')
  assert.equal(directOnly.teamCollaboration, false)
  assert.equal(made.calls.length, 1)
})

test('callEditorialModel legacy no-profile calls follow the host selection and honor an explicit legacy effort override', async () => {
  const inherited = makeModelCtx([reply('legacy host')])
  const result = await callEditorialModel(inherited.ctx, { system: 's', prompt: 'p', stage: 'assessment' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.provider, 'host')
  assert.equal(result.model, 'host-m')
  assert.equal(result.reasoningEffort, 'high')
  assert.equal(inherited.calls.length, 1)
  assert.equal(inherited.calls[0].reasoningEffort, 'high')
  assert.equal(inherited.catalog.infos.length, 0)

  const overridden = makeModelCtx([reply('legacy override')])
  const low = await callEditorialModel(overridden.ctx, { prompt: 'p', reasoningEffort: 'low' })
  assert.equal(low.ok, true)
  assert.equal(low.reasoningEffort, 'low')
  assert.equal(overridden.calls[0].reasoningEffort, 'low')

  const missing = makeModelCtx([reply('never')], { selection: null })
  const unavailable = await callEditorialModel(missing.ctx, { prompt: 'p' })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'EDITORIAL_MODEL_UNAVAILABLE')
  assert.equal(missing.calls.length, 0)
})

