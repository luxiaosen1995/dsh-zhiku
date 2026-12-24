import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRuntime } from './runtime.mjs'
import { createApi, createFixtures, createProjectStore, createRuntimeStore } from './fixtures.mjs'

// Resolve the plugin from this module, not the caller's cwd: verify runs the
// *.test.mjs suite from plugin/ while standalone smokes run from the repo root.
const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function mount(runtime, T, H, fixtures, api, extra) {
  const D = T.dictionaries.zh
  const missingKeys = new Set()
  const t = (key) => {
    const value = D[key]
    if (typeof value !== 'string') {
      missingKeys.add(key)
      return key
    }
    return value
  }
  const seed = Object.assign({}, H.defaultUiState(), { activeNoteId: fixtures.note.id }, (extra && extra.ui) || {})
  runtime.storage.set(T.storageKey, JSON.stringify(H.storedUiPayload(H.normalizeUiState(seed))))
  const projectStore = extra && extra.projectStore ? extra.projectStore : T.createProjectStore(api, t)
  const quotes = []
  const events = { close: 0, collapse: 0, focusNative: [] }
  const common = {
    t,
    api,
    focusNative: function (text) { events.focusNative.push(text); return { ok: true, inserted: true } },
    projectStore,
    runtime: createRuntimeStore(),
    overlay: true,
    onClose: function () { events.close += 1 },
    onCollapseChat: function () { events.collapse += 1 },
    quoteToChat: function (payload) { quotes.push(payload); return { ok: true, mode: 'quote', inserted: true } },
    canQuote: function () { return true },
    canAskNative: function () { return true },
    chat: {
      prepare: function () { return Promise.resolve({ ok: true }) },
      canOpen: function () { return true },
      consumeSuppressed: function () { return false },
      open: function () { return Promise.resolve({ ok: true, id: 'stub' }) },
      syncScope: function () { return Promise.resolve({ ok: true }) }
    }
  }
  const root = runtime.React.createElement(T.components.Workbench, common)
  return { root, t, D, missingKeys, quotes, events, projectStore, api }
}

export async function fresh(options = {}) {
  const width = options.width || 1440
  const height = options.height || 900
  const runtime = createRuntime({ width, height, location: options.location, transport: options.transport })
  const module2 = await runtime.load(path.join(pluginDir, 'client.js'))
  const T = module2.__test
  const H = T.helpers
  const fixtures = createFixtures(T, H, pluginDir)
  const base = createApi(fixtures, options.scenario || {})
  const calls = base.calls
  // Mutable richer backend for interactive sequences.
  const state = {
    gates: Object.assign({ accountWrites: false, allowDownloads: true, noteMaking: true }, (options.gates || {})),
    collections: fixtures.collections.slice(),
    bootCalls: 0,
    watch: JSON.parse(JSON.stringify(fixtures.watch)),
    account: JSON.parse(JSON.stringify(fixtures.account)),
    settings: { snapshot: { enabled: true, videoBackup: true, hotCommentsLimit: 100 } },
    editorial: JSON.parse(JSON.stringify(options.editorial || { assessment: { enabled: true, threshold: 60 }, synthesis: { enabled: true, tier: 'basic' } })),
    editorialCapabilities: JSON.parse(JSON.stringify(options.editorialCapabilities || { model: { available: true, provider: 'magpie', model: 'qwenwork/deepseek-flash' }, web: { available: true, mode: 'model-builtin' }, policyVersion: 1, threshold: 60 })),
    assessments: JSON.parse(JSON.stringify(options.assessments || [])),
    journal: { ok: true, entries: [], total: 0, batches: [], rollbackableBatches: [], ...(options.journal || {}) },
    webFails: options.webFails !== undefined ? options.webFails : 1,
    qrPolls: 0,
    qrState: options.qrState || 'waiting',
    previews: 0
  }
  state.grant = options.grant || { state: state.gates.accountWrites ? 'active' : 'inactive', grantId: state.gates.accountWrites ? 'grant_fixture_0001' : null, accountMid: 10001, actions: ['fav-add', 'fav-move', 'folder-create', 'folder-rename', 'folder-delete', 'follow', 'unfollow', 'group-create', 'group-rename', 'group-delete', 'group-move', 'toview-add', 'toview-remove'], firstConfirmedAt: state.gates.accountWrites ? '2026-12-18T02:00:00.000Z' : null, secondConfirmedAt: state.gates.accountWrites ? '2026-12-18T02:00:05.000Z' : null, pending: null }
  state.autoSync = JSON.parse(JSON.stringify(options.autoSync || { enabled: false, intervalMinutes: 0, nextDueAt: null, lastAttemptAt: null, lastSuccessAt: null, lastOutcome: null, blockedReason: null, backoffUntil: null }))
  state.ai = JSON.parse(JSON.stringify(options.ai || {
    settings: {
      assessment: { model: { provider: null, model: null, reasoningEffort: null }, teamCollaboration: false, prompt: { system: null, user: null } },
      synthesis: { model: { provider: null, model: null, reasoningEffort: 'low' }, teamCollaboration: false, prompt: { system: null, user: null } }
    },
    providers: [
      { id: 'magpie', name: 'Magpie', models: [
        { id: 'model-a', name: 'Model A', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
        { id: 'model-b', name: 'Model B', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } }
      ] },
      { id: 'local', name: 'Local', models: [{ id: 'plain', name: 'Plain', reasoning: { efforts: [], defaultEffort: null } }] }
    ],
    hostDefault: { provider: 'magpie', model: 'model-a', reasoningEffort: 'medium' },
    catalog: { ok: true, code: null, message: null, errors: [] },
    defaults: { assessment: { system: 'ASSESS_SYSTEM_DEFAULT 全文', user: 'ASSESS_USER_DEFAULT {{evidenceJson}}' }, synthesis: { system: 'SYNTH_SYSTEM_DEFAULT 全文', user: 'SYNTH_USER_DEFAULT {{evidenceJson}}' } },
    stages: ['assessment', 'synthesis'],
    capabilities: { teamCollaboration: { available: false, code: 'TEAM_RUNNER_UNAVAILABLE', reason: '宿主没有安全隔离的团队运行入口' }, workspaceWrite: { available: false, permission: 'workspace-write', reason: '团队运行不可用，因此工作区写入不可用' }, model: { available: true }, web: { available: true } }
  }))
  state.aiCalls = 0
  state.account.gate = state.gates
  if (!Array.isArray(state.account.supportedActions)) {
    state.account.supportedActions = options.supportedActions || ['fav-add', 'fav-remove', 'fav-move', 'folder-create', 'folder-rename', 'folder-delete']
  }
  if (options.collections) state.collections = options.collections
  if (options.watch) state.watch = options.watch
  if (options.account) Object.assign(state.account, options.account)
  async function api(action, payload) {
    calls.push({ action, payload })
    if (options.api && typeof options.api === 'function') {
      const custom = await options.api(action, payload, state, api)
      if (custom && custom.__handled) return custom.value
    }
    if (action === 'bootstrap') {
      state.bootCalls += 1
      return Object.assign({}, fixtures.bootData, {
        gates: state.gates,
        collections: state.collections,
        sources: options.sources,
        settings: Object.assign({}, state.settings, { editorial: JSON.parse(JSON.stringify(state.editorial)) }),
        editorialCapabilities: state.editorialCapabilities,
        autoSync: JSON.parse(JSON.stringify(state.autoSync)),
        journal: state.journal
      })
    }
    if (action === 'refresh') return Object.assign({}, fixtures.bootData, { gates: state.gates, collections: state.collections, settings: state.settings, autoSync: JSON.parse(JSON.stringify(state.autoSync)), journal: state.journal })
    if (action === 'get_write_grant') {
      return { ok: true, authorization: JSON.parse(JSON.stringify(state.grant)), gates: Object.assign({}, state.gates) }
    }
    if (action === 'begin_write_grant') {
      state.grant = { state: 'pending', grantId: state.grant.grantId || null, accountMid: 10001, actions: state.grant.actions || [], pending: { id: 'challenge_fixture_1', expiresAt: '2099-01-01T00:00:00.000Z', firstConfirmedAt: '2026-12-18T02:10:00.000Z' }, challengeId: 'challenge_fixture_1', expiresAt: '2099-01-01T00:00:00.000Z', firstConfirmedAt: '2026-12-18T02:10:00.000Z' }
      return { ok: true, challengeId: 'challenge_fixture_1', expiresAt: '2099-01-01T00:00:00.000Z', firstConfirmedAt: '2026-12-18T02:10:00.000Z', gates: Object.assign({}, state.gates) }
    }
    if (action === 'confirm_write_grant') {
      if (!state.grant.pending || payload.challengeId !== state.grant.pending.id) {
        const error = new Error('challenge expired'); error.code = 'GRANT_CHALLENGE_EXPIRED'; throw error
      }
      state.grant = { state: 'active', grantId: 'grant_fixture_0001', accountMid: 10001, actions: state.grant.actions || [], firstConfirmedAt: state.grant.pending.firstConfirmedAt, secondConfirmedAt: '2026-12-18T02:10:05.000Z', pending: null }
      state.gates.accountWrites = true
      state.account.gate = state.gates
      return { ok: true, authorization: JSON.parse(JSON.stringify(state.grant)), gates: Object.assign({}, state.gates) }
    }
    if (action === 'revoke_write_grant') {
      state.grant = { state: 'revoked', grantId: state.grant.grantId || null, accountMid: 10001, actions: [], firstConfirmedAt: null, secondConfirmedAt: null, pending: null }
      state.gates.accountWrites = false
      state.account.gate = state.gates
      return { ok: true, authorization: JSON.parse(JSON.stringify(state.grant)), gates: Object.assign({}, state.gates) }
    }
    if (action === 'get_ai_settings') {
      state.aiCalls += 1
      return JSON.parse(JSON.stringify(Object.assign({ ok: true }, state.ai)))
    }
    if (action === 'reconcile_account_write') {
      return { ok: true, classification: 'confirmed', reconciled: true, seq: payload && payload.seq, action: 'fav-add', entry: {} }
    }
    if (action === 'set_gate') {
      state.gates[payload.gate] = payload.value
      state.account.gate = state.gates
      return { gates: Object.assign({}, state.gates) }
    }
    if (action === 'set_settings') {
      if (payload && payload.snapshot) Object.assign(state.settings.snapshot, payload.snapshot)
      if (payload && payload.collections && typeof payload.collections.autoSyncMinutes === 'number') {
        const minutes = payload.collections.autoSyncMinutes
        state.autoSync = Object.assign({}, state.autoSync, { enabled: minutes > 0, intervalMinutes: minutes, nextDueAt: minutes > 0 ? '2026-12-18T03:30:00.000Z' : null })
      }
      if (payload && payload.editorial) {
        if (payload.editorial.assessment) {
          if (typeof payload.editorial.assessment.enabled === 'boolean') {
            state.editorial.assessment.enabled = payload.editorial.assessment.enabled
          }
          if (Number.isInteger(payload.editorial.assessment.threshold)) {
            state.editorial.assessment.threshold = payload.editorial.assessment.threshold
            state.editorialCapabilities.threshold = payload.editorial.assessment.threshold
          }
        }
        if (payload.editorial.synthesis) {
          if (typeof payload.editorial.synthesis.enabled === 'boolean') state.editorial.synthesis.enabled = payload.editorial.synthesis.enabled
          if (typeof payload.editorial.synthesis.tier === 'string') state.editorial.synthesis.tier = payload.editorial.synthesis.tier
        }
        for (const feature of ['assessment', 'synthesis']) {
          const patch = payload.editorial[feature]
          if (!patch || typeof patch !== 'object') continue
          const target = state.ai.settings[feature]
          if (patch.model && typeof patch.model === 'object') target.model = Object.assign({}, target.model, patch.model)
          if (typeof patch.teamCollaboration === 'boolean') target.teamCollaboration = patch.teamCollaboration
          if (patch.prompt && typeof patch.prompt === 'object') target.prompt = Object.assign({}, target.prompt, patch.prompt)
        }
      }
      return { ok: true, persisted: true, settings: { reading: { receiptDefaultOpen: true }, snapshot: Object.assign({}, state.settings.snapshot), editorial: JSON.parse(JSON.stringify(state.editorial)) }, editorialCapabilities: JSON.parse(JSON.stringify(state.editorialCapabilities)) }
    }
    if (action === 'list_assessments') {
      const limit = Math.max(0, Math.min(200, Number(payload && payload.limit) || 50))
      const counts = { included: 0, not_worthy: 0, insufficient: 0 }
      for (const row of state.assessments) counts[row.status] = (counts[row.status] || 0) + 1
      return { ok: true, assessments: state.assessments.slice(0, limit), total: state.assessments.filter((row) => !payload || !payload.status || row.status === payload.status).length, counts }
    }
    if (action === 'get_watch_rules') return JSON.parse(JSON.stringify(state.watch))
    if (action === 'set_watch_rules') {
      state.watch.rules = Object.assign({}, state.watch.rules, payload.patch)
      return JSON.parse(JSON.stringify(state.watch))
    }
    if (action === 'preview_watch') return { totalNew: 2, refreshed: true, folders: [{ sourceId: '1001', title: '餐饮', selected: true, entries: 447, known: 445, newCount: 2, alreadyNoted: 1, backlog: 0 }] }
    if (action === 'run_watch_now') return options.runResult || { ok: true, status: 'ok', noted: [{ bvid: 'BV1demo', title: '演示笔记', noteId: 'note_demo' }], skipped: [], failed: [], warnings: [] }
    if (action === 'account_status') return JSON.parse(JSON.stringify(Object.assign({}, state.account, { gate: state.gates, collections: state.collections })))
    if (action === 'sync_favorites') return { collections: state.collections, syncedAt: '2026-12-18T02:00:00.000Z', mid: '10001' }
    if (action === 'favorite_duplicates') return { duplicates: [{ bvid: 'BV1dupe', title: '重复的视频', folderIds: ['1001', '1002'], folderTitles: ['餐饮', '笔记软件'] }] }
    if (action === 'organize_favorites') {
      if (payload && payload.dryRun === true) {
        state.previews += 1
        return { ok: true, dryRun: true, planId: 'plan_abcdef1234567890', plan: { items: [{ bvid: 'BV1dupe', addTo: 1001, removeFrom: [1002] }], unresolved: [] } }
      }
      return { ok: true, dryRun: false, batchId: 'batch_1', steps: [{ action: 'fav-add', ok: true }], completed: [{ action: 'fav-add', ok: true }], completedCount: 1, failed: null, requestSent: true }
    }
    if (action === 'get_snapshot') {
      if (payload.section === 'meta') {
        return { ok: true, bvid: 'BV1cZWu6ZENJ', p: 1, title: '油炸的科学', owner: '厨师', desc: '旁证快照', counts: { hotCommentsCaptured: 1, danmaku: 1, subtitles: 1 }, complete: { html: true, subtitles: true, danmaku: true, hotComments: true }, manifest: { capturedAt: '2026-10-01T08:00:00.000Z' }, relativeDir: 'snapshots/BV1cZWu6ZENJ/p1/2026-10-01T08:00:00.000Z' }
      }
      if (payload.section === 'hot') {
        if (state.webFails > 0) {
          state.webFails -= 1
          const error = new Error('temporary failure')
          error.code = 'SNAPSHOT_READ_FAILED'
          throw error
        }
        return { items: [{ user: '观众A', text: '复炸一次会更脆', likes: 12 }], total: 1 }
      }
      if (payload.section === 'danmaku' || payload.section === 'subtitles') return { items: [{ time: '00:43', text: '先复炸' }], total: 1 }
      if (payload.section === 'html') return { html: '<html><body><h1>原网页</h1></body></html>', sanitized: true }
    }
    if (action === 'login_qr') return { url: 'https://example.invalid/qr', qrcodeKey: 'key123' }
    if (action === 'login_qr_poll') return { state: 'waiting' }
    if (action === 'get_account_journal') return JSON.parse(JSON.stringify(state.journal))
    if (action === 'rollback_account_batch') return { ok: true, batchId: payload.batchId, rolledBack: [{ action: 'fav-remove' }] }
    if (action === 'update_workspace_location') return { ok: true }
    if (action === 'save_template') return { ok: true, id: payload.id, version: 'sha256:new', file: 'templates/' + payload.id + '.json' }
    if (action === 'reapply_template') return { ok: true, noteId: payload.noteId, templateId: payload.templateId }
    if (action === 'prune_snapshots') {
      const cand = { bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T08:00:00.000Z', bytes: { total: 16777216 }, reason: 'verified' }
      return payload && payload.confirm === true
        ? { ok: true, dryRun: false, retentionDays: 30, candidates: [cand], totals: { count: 1, bytes: 16777216 }, deleted: [cand], errors: [] }
        : { ok: true, dryRun: true, retentionDays: 30, candidates: [cand], totals: { count: 1, bytes: 16777216 }, deleted: [], errors: [] }
    }
    if (action === 'get_template') return { template: { id: payload.id, name: '做法型', kind: '教程', when: ['教程'], fields: [], evidence: { anchor: 'required' }, prompt: 'x' }, prompt: '提示词', version: 'sha256:one' }
    if (action === 'refresh_snapshot') return options.refreshSnapshot || { ok: true, status: 'ok' }
    if (action === 'get_collection') {
      const id = payload.id
      const meta = state.collections.find((x) => x.id === id) || {}
      const entriesByCollection = {
        fav_1: [
          { bvid: 'BV1cZWu6ZENJ', aid: 1000001, title: '辣子鸡：复炸、糍粑辣椒与一撮糖', noteIds: [fixtures.note.id] },
          { bvid: 'BV1dupe0001', aid: 1000002, title: '重复的视频' }
        ],
        fav_2: [
          { bvid: 'BV1dupe0001', aid: 1000002, title: '重复的视频' },
          { bvid: 'BV1only0002', aid: 1000003, title: '红油：香料下锅顺序的四种说法', noteIds: ['note_redo_oil'] }
        ],
        fav_3: []
      }
      return { id, title: meta.title || '餐饮', entries: entriesByCollection[id] || [{ noteIds: [fixtures.note.id] }] }
    }
    if (action === 'get_note') {
      const id = payload && payload.id
      const baseNote = id === 'note_redo_oil'
        ? Object.assign({}, fixtures.note, {
            id: 'note_redo_oil',
            title: '红油：香料下锅顺序的四种说法',
            updatedAt: '2026-12-08T10:00:00.000Z'
          })
        : fixtures.note
      return { note: options.noteMutator ? options.noteMutator(baseNote) : baseNote }
    }
    if (action === 'set_bili_cookie' || action === 'clear_bili_cookie') return { ok: true }
    const baseResult = await base(action, payload)
    return baseResult
  }
  api.calls = calls
  const app = mount(runtime, T, H, fixtures, api, options)
  await runtime.settle(app.root)
  return { runtime, T, H, fixtures, api, state, ...app }
}

const by = (key, value) => (el) => el.tag === 'button' && el.props[key] === value
function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && node.children) return textOf(node.children)
  return ''
}
const buttonByText = (text) => (el) => el.tag === 'button' && textOf(el.children).trim() === text
function disabled(html, needle) {
  const re = new RegExp('<button[^>]*aria-label="[^"]*' + needle + '[^"]*"[^>]*>')
  const m = re.exec(html)
  return m ? /\sdisabled(?:\s|>|=)/.test(m[0]) : null
}

export { by, buttonByText, textOf, disabled }
