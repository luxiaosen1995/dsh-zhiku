/**
 * Agent-facing control tools: settings (model/effort + full validated settings)
 * and account operations (permission-gated writes + journal/rollback/reconcile).
 * Offline: temp data roots, fake host catalog and fake account transport only.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { ensureLayout, resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { registerTools, WORKSPACE_GUIDANCE, TOOL_NAMES } from '../src/tools.js'
import { mergeEditorialConfig } from '../src/editorial.js'

function makePaths(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-control-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = resolvePaths({ workspacePath: dir })
  ensureLayout(paths)
  return paths
}

function makeEditorialCtx() {
  const efforts = ['high', 'xhigh', 'max']
  return {
    agentDefaultModel: { currentSelection: () => ({ provider: 'host', model: 'host-m', reasoningEffort: 'high' }) },
    llm: {
      listProviders: async () => [{ id: 'host', name: 'Host' }],
      listModels: async () => [{ id: 'host-m', name: 'Host Model' }],
      resolveModelInfo: async () => ({
        provider: 'host', id: 'host-m',
        reasoning: { efforts: efforts.map((id) => ({ id, name: id.toUpperCase() })), defaultEffort: 'high' },
      }),
      stream: async function* () { throw new Error('settings tools must not stream') },
    },
  }
}

function makeTools(t, options = {}) {
  const registered = []
  const ctx = {
    tools: { register(definition) { registered.push(definition); return () => {} } },
    logger: { warn() {}, info() {} },
  }
  const paths = makePaths(t)
  const store = createStore({ workspacePath: paths.workspaceRoot, dataDirName: paths.dataDirName })
  const config = options.config ?? {}
  const orchestrator = options.orchestrator ?? createOrchestrator({ store, config })
  registerTools(ctx, {
    orchestrator, account: options.account ?? { status: () => ({}) }, store, paths, config,
    workspaceRoot: paths.dataRoot,
    ...(options.extra ?? {}),
  })
  return {
    run: async (name, args = {}) => {
      const definition = registered.find((row) => row.name === name)
      assert.ok(definition, 'missing tool ' + name)
      const value = await definition.execute(args)
      return JSON.parse(JSON.stringify(value))
    },
    paths,
  }
}

test('bili_notes.settings get proves host-follow inherits host effort (ignoring a saved legacy low), exposes real catalog/efforts; update is validated and persisted', async (t) => {
  const config = { editorial: { synthesis: { tier: 'web', model: { provider: null, model: null, reasoningEffort: 'low' } } } }
  const editorialCtx = makeEditorialCtx()
  let saves = 0
  const saveSettings = async (patch) => {
    saves += 1
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'editorial') config.editorial = mergeEditorialConfig(config.editorial, value)
      else if (value !== null && typeof value === 'object') config[key] = { ...(config[key] ?? {}), ...value }
      else config[key] = value
    }
    return { ok: true, persisted: true, settings: JSON.parse(JSON.stringify(config)) }
  }
  const h = makeTools(t, { config, extra: { editorialCtx, saveSettings } })
  const runtimeBefore = JSON.stringify(config.editorial.runtime ?? null)
  const assessmentModelBefore = JSON.stringify(config.editorial.assessment?.model ?? null)
  const got = await h.run('bili_notes.settings', { action: 'get' })
  assert.equal(got.ok, true, JSON.stringify(got))
  const stage = got.editorial.capabilities.stages.synthesis
  assert.equal(stage.available, true, JSON.stringify(stage))
  assert.equal(stage.reasoningEffort, 'high', 'host-follow synthesis inherits the host current effort')
  assert.equal(stage.effortSource, 'host')
  assert.equal(stage.inheritedFromHost, true)
  assert.equal(stage.fallbackFrom, undefined)
  assert.equal(stage.fallbackCode, undefined)
  assert.equal(got.editorial.settings.synthesis.model.reasoningEffort, 'low', 'the legacy saved low is still reported as config, but it is not sent while following the host')
  assert.equal(got.editorial.catalog, undefined, 'settings.get defaults to compact view without model catalog')
  const withCatalog = await h.run('bili_notes.settings', { action: 'get', sections: ['catalog'] })
  assert.equal(withCatalog.ok, true)
  const model = withCatalog.editorial.catalog.providers[0].models[0]
  assert.deepEqual(model.reasoning.efforts.map((row) => row.id), ['high', 'xhigh', 'max'])
  assert.equal(model.reasoning.defaultEffort, 'high')

  // Model policy is user-only: even a schema-valid model/effort/team/runtime change is denied.
  const deniedAttempts = [
    ['stage model', { editorial: { assessment: { model: { provider: 'host', model: 'host-m', reasoningEffort: 'low' } } } }],
    ['synthesis effort', { editorial: { synthesis: { model: { provider: 'host', model: 'host-m', reasoningEffort: 'low' } } } }],
    ['reset model to host', { editorial: { synthesis: { model: { provider: null, model: null, reasoningEffort: null } } } }],
    ['team collaboration', { editorial: { assessment: { teamCollaboration: true } } }],
    ['disabling assessment changes spend authorization', { editorial: { assessment: { enabled: false } } }],
    ['enabling synthesis changes spend authorization', { editorial: { synthesis: { enabled: true } } }],
    ['fallback opt-in/list', { editorial: { runtime: { fallbackEnabled: true, fallbackModels: [{ provider: 'host', model: 'host-m', reasoningEffort: 'low' }] } } }],
    ['call budgets', { editorial: { runtime: { maxModelCallsPerRun: 16, maxModelCallsPerBatch: 300 } } }],
    ['retry policy', { editorial: { runtime: { modelTimeoutRetries: 0, circuitBreakerThreshold: 0 } } }],
    ['concurrency', { editorial: { runtime: { concurrency: 5 } } }],
    ['mixed allowed+protected', { reading: { receiptDefaultOpen: false }, editorial: { assessment: { threshold: 70 }, synthesis: { model: { provider: 'host', model: 'host-m', reasoningEffort: 'high' } } } }],
  ]
  for (const [label, payload] of deniedAttempts) {
    const denied = await h.run('bili_notes.settings', { action: 'update', patch: payload })
    assert.equal(denied.ok, false, label + ' must be denied')
    assert.equal(denied.error.code, 'MODEL_POLICY_USER_ONLY', label + ': ' + JSON.stringify(denied))
    assert.equal(denied.requiresUser, true, label)
    assert.ok(denied.fields.length > 0, label + ' identifies the protected fields')
  }
  assert.equal(saves, 0, 'no denied model-policy attempt is persisted, including mixed patches')
  assert.equal(config.editorial.synthesis.model.reasoningEffort, 'low', 'legacy saved config is unchanged')
  assert.equal(JSON.stringify(config.editorial.assessment?.model ?? null), assessmentModelBefore, 'assessment model stays as normalized/original')
  assert.equal(JSON.stringify(config.editorial.runtime ?? null), runtimeBefore, 'runtime policy (including orchestrator defaults) is unchanged')
  assert.equal(config.reading, undefined, 'mixed patch is rejected atomically')
  const auditFile = path.join(h.paths.localDir, 'model-policy-audit.ndjson')
  assert.equal(fs.existsSync(auditFile), true, 'denials are recorded in the plugin audit log')
  const auditRows = fs.readFileSync(auditFile, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  assert.equal(auditRows.length, deniedAttempts.length)
  assert.equal(auditRows.every((row) => row.kind === 'model-policy-denied' && row.actor === 'agent-tool' && row.persisted === false), true)
  assert.ok(auditRows.at(-1).fields.includes('editorial.synthesis.model'), 'mixed denial records the protected field')
  const invalidRange = await h.run('bili_notes.settings', { action: 'update', patch: { snapshot: { hotCommentsLimit: 0 } } })
  assert.equal(invalidRange.ok, false)
  assert.equal(invalidRange.error.code, 'INVALID_HOT_COMMENTS_LIMIT')
  assert.equal(saves, 0)

  const promptPatch = {
    reading: { receiptDefaultOpen: false },
    editorial: { assessment: { threshold: 70 }, synthesis: { prompt: { user: '非模型提示词 {{evidenceJson}}' } } },
  }
  const unconfirmed = await h.run('bili_notes.settings', { action: 'update', patch: promptPatch })
  assert.equal(unconfirmed.ok, false, 'E5: prompt change without user confirmation must be rejected')
  assert.equal(unconfirmed.error.code, 'SEMANTIC_SETTINGS_CONFIRM_REQUIRED')
  assert.equal(saves, 0, 'rejected semantic prompt patch saves nothing')
  const updated = await h.run('bili_notes.settings', {
    action: 'update',
    patch: promptPatch,
    confirmSemanticChange: true,
    userIntent: '用户明确同意更新成文提示词模板',
  })
 assert.equal(updated.ok, true, JSON.stringify(updated))
 assert.equal(saves, 1)
 assert.equal(updated.persisted, true)
  assert.equal(updated.settings, undefined, 'update returns a compact receipt, not the entire settings object')
  assert.ok(updated.changed.includes('reading.receiptDefaultOpen'))
  assert.ok(updated.changed.includes('editorial.assessment.threshold'))
  assert.ok(updated.changed.includes('editorial.synthesis.prompt.user'))
  const after = await h.run('bili_notes.settings', { action: 'get' })
  assert.equal(after.ok, true)
  assert.equal(after.settings.reading.receiptDefaultOpen, false)
  assert.equal(after.settings.editorial.assessment.threshold, 70)
  assert.equal(after.settings.editorial.synthesis.model.reasoningEffort, 'low', 'model config remains the original host-follow entry')
  const fixed = after.editorial.capabilities.stages.synthesis
 assert.equal(fixed.available, true)
 assert.equal(fixed.reasoningEffort, 'high', 'still inherits host effort; Agent did not change it')
 assert.equal(fixed.effortSource, 'host')
 assert.equal(fixed.fallbackFrom, undefined)
  const assessed = after.editorial.capabilities.stages.assessment
 assert.equal(assessed.config.threshold, 70)
  assert.equal(after.editorial.settings.synthesis.tier, 'web', 'siblings survive a partial editorial update')
  // The legacy opt-in still returns the full echo for callers that really need it.
  const full = await h.run('bili_notes.settings', { action: 'update', patch: { reading: { chatDefaultOpen: false } }, includeSettings: true })
  assert.equal(full.ok, true, JSON.stringify(full))
  assert.equal(full.settings.reading.chatDefaultOpen, false)
  assert.equal(full.editorial.capabilities.stages.synthesis.available, true)
})

test('bili_notes.settings reports unavailable when the host has no config editor or no save capability', async (t) => {
  const h = makeTools(t, { config: {}, extra: { editorialCtx: makeEditorialCtx() } })
  const got = await h.run('bili_notes.settings', { action: 'get' })
  assert.equal(got.ok, true)
  const update = await h.run('bili_notes.settings', { action: 'update', patch: { reading: { receiptDefaultOpen: false } } })
  assert.equal(update.ok, false)
  assert.equal(update.error.code, 'SETTINGS_UNAVAILABLE')
})

test('bili_notes.account writes only through account.writeAction and surfaces gate refusal without trying UI or bypasses', async (t) => {
  let allowed = false
  const calls = []
  const account = {
    actions: ['fav-add', 'fav-remove', 'folder-create', 'folder-rename', 'folder-delete'],
    status: async () => ({ ok: true, mid: 123, name: 'tester' }),
    getWriteGrantStatus: async () => ({ ok: true, gates: { accountWrites: allowed }, authorization: { active: allowed } }),
    writeAction: async (request) => {
      calls.push(request)
      if (!allowed) return { ok: false, code: 'TOTAL_GATE_OFF', message: '账号写入未授权', action: request.action, requestSent: false }
      return { ok: true, code: 'OK', outcome: 'succeeded', action: request.action, batchId: 'batch_test', requestSent: true, items: request.objects ?? [request.object] }
    },
    accountJournal: async (input) => ({ ok: true, entries: [], folded: [], total: 0, nextCursor: null, rollbackableBatches: [{ batchId: 'batch_test', kind: 'single', itemCount: 1, status: 'done' }], echo: input }),
    reconcileAccountWrite: async (input) => ({ ok: true, seq: input.seq ?? null, operationId: input.operationId ?? null, classification: 'not-applied' }),
    rollbackAccountBatch: async ({ batchId }) => ({ ok: true, status: 'done', batchId, rolledBack: [1], items: [1] }),
    listRelationGroups: async () => ({ ok: true, groups: [{ tagId: 7, name: '默认分组' }] }),
  }
  const sessionCalls = []
  const manageDispatch = async (action, payload) => {
    sessionCalls.push({ action, payload })
    if (action === 'list_accounts') return { ok: true, activeMid: 123, accounts: [{ mid: 123, uname: 'tester' }, { mid: 456, uname: 'other' }] }
    if (action === 'switch_account') return { ok: true, activeMid: payload.mid }
    if (action === 'logout_account') return { ok: true, loggedOut: payload.mid ?? 123 }
    if (action === 'remove_account') return { ok: true, removed: payload.mid }
    return { ok: true }
  }
  const h = makeTools(t, { account, extra: { manageDispatch } })
  const status = await h.run('bili_notes.account', { action: 'status' })
  assert.equal(status.ok, true)
  assert.equal(status.gates ?? status.grant.gates.accountWrites, false)
  assert.equal(status.actions.includes('folder-create'), true)

  const denied = await h.run('bili_notes.account', { action: 'write', write: { action: 'folder-create', object: { title: '学习' } } })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'TOTAL_GATE_OFF')
  assert.equal(denied.requestSent, false)
  assert.deepEqual(calls, [{ action: 'folder-create', object: { title: '学习' } }])

  const unknownShape = await h.run('bili_notes.account', { action: 'write', write: { action: 'folder-create', object: { title: 'x' }, cookie: 'SESSDATA=secret' } })
  assert.equal(unknownShape.ok, false)
  assert.equal(unknownShape.error.code, 'INVALID_WRITE_REQUEST')
  assert.equal(calls.length, 1, 'extra credential-shaped fields never reach account.writeAction')

  allowed = true
  const created = await h.run('bili_notes.account', { action: 'write', write: { action: 'folder-create', object: { title: '学习' }, idempotencyKey: 'k1' } })
  assert.equal(created.ok, true)
  assert.equal(created.operation, 'account.write')
  assert.equal(created.action, 'folder-create')
  assert.equal(created.requestSent, true)
  assert.deepEqual(calls.at(-1), { action: 'folder-create', object: { title: '学习' }, idempotencyKey: 'k1' })

  const journal = await h.run('bili_notes.account', { action: 'journal', limit: 5, cursor: 'next' })
  assert.equal(journal.ok, true)
  assert.equal(journal.operation, 'account.journal')
  assert.deepEqual(journal.echo, { limit: 5, cursor: 'next' })
  assert.equal(journal.rollbackableBatches[0].batchId, 'batch_test')
  const reconcile = await h.run('bili_notes.account', { action: 'reconcile', seq: 42 })
  assert.equal(reconcile.classification, 'not-applied')
  assert.equal(reconcile.seq, 42)
  const missingBatch = await h.run('bili_notes.account', { action: 'rollback' })
  assert.equal(missingBatch.ok, false)
  assert.equal(missingBatch.error.code, 'BATCH_ID_REQUIRED')
  const rollback = await h.run('bili_notes.account', { action: 'rollback', batchId: 'batch_test' })
  assert.equal(rollback.ok, true)
  assert.equal(rollback.batchId, 'batch_test')
  const groups = await h.run('bili_notes.account', { action: 'relation_groups' })
  assert.equal(groups.groups[0].tagId, 7)

  const accounts = await h.run('bili_notes.account', { action: 'accounts' })
  assert.equal(accounts.ok, true)
  assert.equal(accounts.operation, 'account.accounts')
  assert.deepEqual(accounts.accounts.map((row) => row.mid), [123, 456])
  assert.deepEqual(sessionCalls.at(-1), { action: 'list_accounts', payload: {} })

  const switchNoConfirm = await h.run('bili_notes.account', { action: 'switch', mid: 456 })
  assert.equal(switchNoConfirm.ok, false)
  assert.equal(switchNoConfirm.error.code, 'CONFIRM_REQUIRED')
  assert.equal(sessionCalls.length, 1, 'an unconfirmed switch never reaches the backend dispatcher')
  const switchNoMid = await h.run('bili_notes.account', { action: 'switch', confirm: true })
  assert.equal(switchNoMid.ok, false)
  assert.equal(switchNoMid.error.code, 'ACCOUNT_MID_REQUIRED')
  const switched = await h.run('bili_notes.account', { action: 'switch', mid: 456, confirm: true })
  assert.equal(switched.ok, true)
  assert.equal(switched.operation, 'account.switch')
  assert.equal(switched.activeMid, 456)
  assert.deepEqual(sessionCalls.at(-1), { action: 'switch_account', payload: { mid: 456 } })

  const logoutNoConfirm = await h.run('bili_notes.account', { action: 'logout' })
  assert.equal(logoutNoConfirm.ok, false)
  assert.equal(logoutNoConfirm.error.code, 'CONFIRM_REQUIRED')
  const loggedOut = await h.run('bili_notes.account', { action: 'logout', confirm: true })
  assert.equal(loggedOut.ok, true)
  assert.equal(loggedOut.operation, 'account.logout')
  assert.deepEqual(sessionCalls.at(-1), { action: 'logout_account', payload: {} })

  const removeNoMid = await h.run('bili_notes.account', { action: 'remove', confirm: true })
  assert.equal(removeNoMid.ok, false)
  assert.equal(removeNoMid.error.code, 'ACCOUNT_MID_REQUIRED')
  const removed = await h.run('bili_notes.account', { action: 'remove', mid: 456, confirm: true })
  assert.equal(removed.ok, true)
  assert.equal(removed.operation, 'account.remove')
  assert.deepEqual(sessionCalls.at(-1), { action: 'remove_account', payload: { mid: 456 } })
  assert.equal(sessionCalls.some((row) => ['set_gate', 'set_bili_cookie', 'clear_bili_cookie', 'login_qr', 'login_qr_poll', 'enable_write_grant', 'revoke_write_grant'].includes(row.action)), false, 'account sessions never expose permission or credential switches')
})


test('bili_notes.library dispatches only whitelisted actions, enforces confirm rules, exports frame paths and never reaches security/credential actions', async (t) => {
  const dispatched = []
  const jpeg = Buffer.from('fake-jpeg-frame-bytes')
  const manageDispatch = async (action, payload) => {
    dispatched.push({ action, payload })
    if (action === 'get_note') return { note: { id: 'note_abcd', title: '测试笔记' }, revision: 'rev1', editable: { title: '测试笔记', personalNote: '' } }
    if (action === 'import_bundle') return { imported: ['note_abcd'], conflicts: [] }
    if (action === 'evidence_frame') return { ok: true, noteId: 'note_abcd', claimId: 'claim_x', sec: 12.5, mime: 'image/jpeg', bytes: jpeg.length, base64: jpeg.toString('base64') }
    if (action === 'organize_favorites') return { ok: true, planId: 'plan_1', dryRun: payload.dryRun !== false, requestSent: payload.dryRun === false }
    if (action === 'sync_favorites') {
      const error = new Error('收藏夹同步被限流')
      error.code = 'RATE_LIMITED'
      error.details = { retryAfterMs: 1000, notes: ['未发送写入'] }
      throw error
    }
    return { ok: true, echoed: action }
  }
  const h = makeTools(t, { extra: { manageDispatch } })
  const read = await h.run('bili_notes.library', { action: 'get_note', payload: { id: 'note_abcd' } })
  assert.equal(read.ok, true)
  assert.equal(read.operation, 'library.manage')
  assert.equal(read.action, 'get_note')
  assert.equal(read.note.title, '测试笔记')
  assert.equal(read.revision, 'rev1')
  assert.deepEqual(dispatched.at(-1), { action: 'get_note', payload: { id: 'note_abcd' } })

  for (const forbidden of ['set_gate', 'enable_write_grant', 'revoke_write_grant', 'begin_write_grant', 'confirm_write_grant', 'set_bili_cookie', 'clear_bili_cookie', 'login_qr', 'login_qr_poll', 'speech_set_api_key', 'speech_clear_api_key', 'switch_account', 'write_action', 'set_settings', 'run_watch_now']) {
    const denied = await h.run('bili_notes.library', { action: forbidden, payload: { value: true } })
    assert.equal(denied.ok, false, forbidden)
    assert.equal(denied.error.code, 'UNSUPPORTED_LIBRARY_ACTION', forbidden)
  }
  assert.equal(dispatched.length, 1, 'forbidden and credential/settings actions never reach the backend dispatcher')

  const countBeforeImport = dispatched.length
  const noConfirm = await h.run('bili_notes.library', { action: 'import_bundle', payload: { path: 'bundle.zip' } })
  assert.equal(noConfirm.ok, false)
  assert.equal(noConfirm.error.code, 'CONFIRM_REQUIRED')
  assert.equal(dispatched.length, countBeforeImport)
  const imported = await h.run('bili_notes.library', { action: 'import_bundle', payload: { path: 'bundle.zip' }, confirm: true })
  assert.equal(imported.ok, true)
  assert.deepEqual(dispatched.at(-1), { action: 'import_bundle', payload: { path: 'bundle.zip', confirm: true } })

  await h.run('bili_notes.library', { action: 'prune_snapshots' })
  assert.deepEqual(dispatched.at(-1), { action: 'prune_snapshots', payload: {} })
  await h.run('bili_notes.library', { action: 'prune_snapshots', confirm: true })
  assert.deepEqual(dispatched.at(-1), { action: 'prune_snapshots', payload: { confirm: true } })

  const preview = await h.run('bili_notes.library', {
    action: 'organize_favorites', payload: { dryRun: true, policy: 'keep-one', keep: [123] },
  })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.deepEqual(dispatched.at(-1), { action: 'organize_favorites', payload: { dryRun: true, policy: 'keep-one', keep: [123] } })
  const beforeOrganizeApply = dispatched.length
  const organizeNoConfirm = await h.run('bili_notes.library', {
    action: 'organize_favorites', payload: { dryRun: false, planId: 'plan_1', policy: 'keep-one' },
  })
  assert.equal(organizeNoConfirm.ok, false)
  assert.equal(organizeNoConfirm.error.code, 'CONFIRM_REQUIRED')
  assert.equal(dispatched.length, beforeOrganizeApply, 'organize apply without confirmation never writes')
  const organized = await h.run('bili_notes.library', {
    action: 'organize_favorites', payload: { dryRun: false, planId: 'plan_1', policy: 'keep-one' }, confirm: true,
  })
  assert.equal(organized.ok, true)
  assert.deepEqual(dispatched.at(-1), { action: 'organize_favorites', payload: { dryRun: false, planId: 'plan_1', policy: 'keep-one', confirm: true } })

  const cleanupPayload = { mid: 123, noteIds: ['note_abcd'], collectionIds: ['fav_1'] }
  const cleanupNoConfirm = await h.run('bili_notes.library', { action: 'remove_account_local_assets', payload: cleanupPayload })
  assert.equal(cleanupNoConfirm.ok, false)
  assert.equal(cleanupNoConfirm.error.code, 'CONFIRM_REQUIRED')
  const cleaned = await h.run('bili_notes.library', { action: 'remove_account_local_assets', payload: cleanupPayload, confirm: true })
  assert.equal(cleaned.ok, true)
  assert.deepEqual(dispatched.at(-1), { action: 'remove_account_local_assets', payload: { ...cleanupPayload, confirm: true } })

  const workspacePayload = { path: 'D:/知识库', name: '知库' }
  const moveNoConfirm = await h.run('bili_notes.library', { action: 'update_workspace_location', payload: workspacePayload })
  assert.equal(moveNoConfirm.ok, false)
  assert.equal(moveNoConfirm.error.code, 'CONFIRM_REQUIRED')
  const moved = await h.run('bili_notes.library', { action: 'update_workspace_location', payload: workspacePayload, confirm: true })
  assert.equal(moved.ok, true)
  assert.deepEqual(dispatched.at(-1), { action: 'update_workspace_location', payload: { ...workspacePayload, confirm: true } })

  const frame = await h.run('bili_notes.library', { action: 'evidence_frame', payload: { noteId: 'note_abcd', claimId: 'claim_x' } })
  assert.equal(frame.ok, true, JSON.stringify(frame))
  assert.equal(frame.action, 'evidence_frame')
  assert.equal(frame.operation, 'library.manage')
  assert.equal(frame.base64, undefined, 'base64 never floods the text tool result')
  assert.equal(frame.mime, 'image/jpeg')
  assert.equal(frame.bytes, jpeg.length)
  assert.equal(frame.framePath.startsWith(path.join(h.paths.dataRoot, 'local', 'agent-evidence-frames')), true)
  assert.deepEqual(fs.readFileSync(frame.framePath), jpeg, 'the exported frame is the exact image returned by the backend')
  assert.match(frame.viewerHint, /read_image/)
  assert.deepEqual(dispatched.at(-1), { action: 'evidence_frame', payload: { noteId: 'note_abcd', claimId: 'claim_x' } })

  const ticket = await h.run('bili_notes.library', { action: 'video_ticket', payload: { noteId: 'note_abcd', v: 1 } })
  assert.equal(ticket.ok, true)
  assert.equal(ticket.echoed, 'video_ticket')
  const boot = await h.run('bili_notes.library', { action: 'bootstrap' })
  assert.equal(boot.ok, true)
  assert.equal(boot.echoed, 'bootstrap')

  const failed = await h.run('bili_notes.library', { action: 'sync_favorites', payload: { folderId: 123 } })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'RATE_LIMITED')
  assert.deepEqual(failed.detail, { retryAfterMs: 1000, notes: ['未发送写入'] })
  assert.equal(JSON.stringify(failed).includes('Cookie'), false)

  const unavailable = makeTools(t, { extra: {} })
  const missing = await unavailable.run('bili_notes.library', { action: 'list_notes' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'CAPABILITY_UNAVAILABLE')
})
test('workspace guidance makes in-dialog plugin tools mandatory and forbids CUA, settings-page automation, credentials and direct API bypasses', () => {
  for (const needle of [
    '全功能工具化硬规则',
    'bili_notes.settings',
    'bili_notes.account',
    '严禁以「自动电脑操作」「CUA」「computer-use」「桌面自动化」「截图」「页面 DOM」「模拟点击」',
    '不得用 shell/Node/Python 直读 `.credentials.yaml`、Cookie、Token 或 B站私有写接口',
    '授权开关（写授权/写闸与授权流程）、Cookie 导入/清除、二维码登录/轮询、语音 API key 写入/清除、模型路由/思考强度/阶段启用/团队协作/备用模型及调用预算策略是仅限本人操作的安全边界',
    'MODEL_POLICY_USER_ONLY',
    'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED',
    '不改用别的模型、不提高并发或预算、不改写模型策略',
    '不存在“修复兼容错误”的自行改模型例外',
    '两阶段都继承宿主当前选择的思考等级',
    '保存的 reasoningEffort 在该路径被忽略（不会再强制 low）',
    'organize_favorites',
    'remove_account_local_assets',
    'update_workspace_location',
    'evidence_frame',
    'accounts',
    '不要自动关闭授权',
    'EDITORIAL_MODEL_UNAVAILABLE',
    '绝不改用 CUA/截图/键鼠、直连 API 或自行修改本地状态文件',
  ]) assert.equal(WORKSPACE_GUIDANCE.includes(needle), true, 'guidance missing: ' + needle)
  assert.equal(TOOL_NAMES.includes('bili_notes.settings'), true)
  assert.equal(TOOL_NAMES.includes('bili_notes.account'), true)
  assert.equal(TOOL_NAMES.includes('bili_notes.library'), true)
})

test('bili_notes.run surfaces modelPolicy and complete modelAudit on success, skipped and budget/authorization failures', async (t) => {
  const audit = { runId: 'sha256:test', policyDigest: 'digest-a', budget: { runUsed: 1, runLimit: 8, batchUsed: 1, batchLimit: 200 }, calls: [{ stage: 'assessment', provider: 'magpie', model: 'actual-m', reasoningEffort: 'high', ok: true, usage: { inputTokens: 11, outputTokens: 7 } }] }
  const policy = { digest: 'digest-a', fallbackEnabled: false, assessment: { provider: 'magpie', model: 'planned-m' }, synthesis: { provider: 'magpie', model: 'planned-m' } }
  const heal = { retries: 0, routeSwitches: 0, effortSteps: 0, modelCalls: 1, routeHistory: [] }
  const responses = [
    { ok: true, mode: 'live', created: true, noteId: 'note_1', provider: 'magpie', model: 'actual-m', synthesis: { provider: 'magpie', model: 'actual-m', configuredProvider: 'magpie', configuredModel: 'planned-m' }, modelPolicy: policy, modelAudit: audit, selfHeal: heal },
    { ok: true, mode: 'skipped', created: false, provider: 'magpie', model: 'actual-m', reason: { code: 'BELOW_THRESHOLD' }, threshold: 60, notice: '未达阈值', modelPolicy: policy, modelAudit: audit },
    { ok: false, code: 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED', message: '本条笔记的模型调用预算已用完', retryable: false, provider: 'magpie', model: 'planned-m', modelPolicy: policy, modelAudit: audit, selfHeal: heal },
    { ok: false, code: 'AUTHORIZED_ROUTE_CHANGED', message: '模型授权策略发生变化', retryable: false, provider: 'magpie', model: 'planned-m', modelAudit: audit, selfHeal: heal },
  ]
  const seen = []
  const h = makeTools(t, { orchestrator: { mode: 'live', async run(input) { seen.push(input); return responses.shift() } } })
  const created = await h.run('bili_notes.run', { request: '关于辣子鸡的教程' })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.deepEqual(created.modelAudit, audit)
  assert.deepEqual(created.modelPolicy, policy)
  assert.deepEqual(created.selfHeal, heal)
  assert.equal(created.model, 'actual-m', 'actual fallback/route model is reported')
  assert.equal(created.synthesis.configuredModel, 'planned-m')
  const skipped = await h.run('bili_notes.run', { request: '再看一个视频' })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.mode, 'skipped')
  assert.deepEqual(skipped.modelAudit, audit, 'skipped result still accounts for the assessment call')
  assert.deepEqual(skipped.modelPolicy, policy)
  const budget = await h.run('bili_notes.run', { request: '第三个视频' })
  assert.equal(budget.ok, false)
  assert.equal(budget.error.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(budget.retryable, false)
  assert.deepEqual(budget.modelAudit, audit)
  assert.deepEqual(budget.modelPolicy, policy)
  assert.deepEqual(budget.selfHeal, heal)
  const drift = await h.run('bili_notes.run', { request: '第四个视频' })
  assert.equal(drift.ok, false)
  assert.equal(drift.error.code, 'AUTHORIZED_ROUTE_CHANGED')
  assert.equal(drift.retryable, false)
  assert.deepEqual(drift.modelAudit, audit)
  assert.equal(drift.modelPolicy, undefined, 'old lease has no refreshed authorization for a rejected run')
  assert.equal(seen.length, 4)
})


test('bili_notes.library list_notes returns a compact inventory by default and keeps full notes behind get_note/includeBody', async (t) => {
  const bigBody = '正文'.repeat(5000)
  const fullNote = {
    id: 'note_demo', title: '示例笔记', bvid: 'BV1demo11111', template: 'cooking', templateId: 'recipe', templateVersion: 'v1',
    createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T01:00:00.000Z', collectionIds: ['fav_1'],
    overview: '导语'.repeat(200), body: bigBody, claims: [{ text: 'claim', evidence: [{ channel: 'transcript', quote: 'quote' }] }],
    templateData: { steps: ['x'.repeat(1000)] }, source: { bvid: 'BV1demo11111', url: 'https://www.bilibili.com/video/BV1demo11111' },
  }
  const seen = []
  const h = makeTools(t, { extra: { manageDispatch: async (action, payload) => { seen.push({ action, payload }); return { ok: true, notes: [structuredClone(fullNote)] } } } })
  const brief = await h.run('bili_notes.library', { action: 'list_notes' })
  assert.equal(brief.ok, true, JSON.stringify(brief).slice(0, 400))
  assert.equal(brief.compact, true)
  assert.equal(brief.noteCount, 1)
  assert.deepEqual(brief.notes[0], {
    id: 'note_demo', title: '示例笔记', template: 'cooking', templateId: 'recipe', templateVersion: 'v1',
    createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T01:00:00.000Z', collectionIds: ['fav_1'],
    overview: brief.notes[0].overview.slice(0, 200), bvid: 'BV1demo11111',
  })
  assert.equal(brief.notes[0].overview.length, 200)
  assert.equal(brief.notes[0].body, undefined, 'list_notes must not carry the full note body')
  assert.equal(brief.notes[0].claims, undefined)
  assert.equal(brief.notes[0].templateData, undefined)
  assert.ok(JSON.stringify(brief).length < 1200, 'compact receipt is a small fraction of the full note')
  const full = await h.run('bili_notes.library', { action: 'list_notes', payload: { includeBody: true, collectionId: 'fav_1' } })
  assert.equal(full.compact, undefined)
  assert.equal(full.notes[0].body, bigBody)
  assert.equal(seen.at(-1).payload.includeBody, true)
  assert.equal(seen.at(-1).payload.collectionId, 'fav_1')
})
