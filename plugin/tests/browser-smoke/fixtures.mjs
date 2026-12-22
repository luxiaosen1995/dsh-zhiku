/*
 * Fixtures for the browser smoke: one note with evidence, two summaries, three
 * favourites, a watch rule, and a signed-in account. Everything is synthetic
 * and lives only in memory; no network, no credentials, no real data root.
 */
import fs from 'node:fs'
import path from 'node:path'

export function loadNoteFixture(pluginDir) {
  const file = path.join(pluginDir, 'fixtures', 'demo-lajizi.json')
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function createFixtures(T, H, pluginDir) {
  const raw = loadNoteFixture(pluginDir)
  const note = H.normalizeNote(raw)
  const summaries = [
    H.normalizeSummary(raw),
    H.normalizeSummary(Object.assign({}, raw, {
      id: 'note_redo_oil',
      title: '红油：香料下锅顺序的四种说法',
      updatedAt: '2026-12-08T10:00:00.000Z',
      anchorCount: 8,
      claimCount: 5,
      pendingCount: 0,
      divergenceCount: 1
    }))
  ]
  const collections = [
    { id: 'fav_1', title: '餐饮', sourceId: 1001, count: 447, counts: { entries: 447, notes: 1 }, noteCount: 1, updatedAt: '2026-12-10T13:05:00.000Z' },
    { id: 'fav_2', title: '笔记软件', sourceId: 1002, count: 50, counts: { entries: 50, notes: 1 }, noteCount: 1, updatedAt: '2026-12-08T09:00:00.000Z' },
    { id: 'fav_3', title: 'NAS 相关', sourceId: 1003, count: 1, counts: { entries: 1, notes: 0 }, noteCount: 0, updatedAt: '2026-12-12T11:42:00.000Z' }
  ]
  const tasks = [{
    taskId: 'task_demo_lajizi',
    request: '关于辣子鸡的教程',
    updatedAt: '2026-12-10T04:00:00.000Z',
    counts: { done: 5, total: 6, failed: 0 },
    nodes: [
      { id: 'resolve', op: 'resolve_input', status: 'done' },
      { id: 'meta', op: 'fetch_video_meta', status: 'done' },
      { id: 'subs', op: 'fetch_subtitles', status: 'done' },
      { id: 'align', op: 'align_quotes', status: 'done' },
      { id: 'compose', op: 'compose_note', status: 'done' },
      { id: 'verify', op: 'verify_provenance', status: 'running' }
    ]
  }]
  const subscriptions = [
    { id: 'sub_1', title: '川味灶台', enabled: true, status: 'synced', updatedAt: '2026-12-09T01:00:00.000Z' }
  ]
  const workspace = {
    path: 'C:\\Users\\demo\\.dsh\\plugin-data\\dsh-bili-notes\\B站笔记',
    title: 'B站笔记'
  }
  // Synthetic recycle-bin rows for the note-lifecycle browser acceptance.
  // They only appear when a page opts in with scenario.lifecycle === true.
  const trash = {
    total: 2,
    items: [
      {
        trashId: 'trash_demo_lajizi_001',
        noteId: note.id,
        title: note.title,
        sourceTitle: '老饭骨：辣子鸡的复炸与糍粑辣椒',
        owner: '川味灶台',
        deletedAt: '2026-12-20T08:00:00.000Z',
        versionCount: 3,
        hasTranscript: true
      },
      {
        trashId: 'trash_demo_oil_002',
        noteId: 'note_redo_oil',
        title: '红油：香料下锅顺序的四种说法',
        sourceTitle: '川菜红油：先下什么香料',
        owner: '餐饮',
        deletedAt: '2026-12-18T12:30:00.000Z',
        versionCount: 0,
        hasTranscript: false
      }
    ]
  }
  const bootData = {
    workspace: workspace,
    gates: { accountWrites: false, allowDownloads: true, noteMaking: true },
    mode: 'live',
    status: {},
    notes: summaries,
    collections: collections,
    tasks: tasks,
    subscriptions: subscriptions,
    updatedAt: '2026-12-11T04:00:00.000Z'
  }
  const account = {
    authenticated: true,
    auth: { uname: '演示用户', mid: 10001, authenticated: true },
    gate: { accountWrites: false, allowDownloads: true, noteMaking: true },
    supportedActions: ['fav-add', 'fav-remove', 'fav-move', 'folder-create', 'folder-rename', 'folder-delete'],
    collections: collections.map(function (item) {
      return { id: item.id, title: item.title, sourceId: item.sourceId, count: item.count }
    }),
    status: { checkedAt: '2026-12-14T12:00:00.000Z' }
  }
  const watch = {
    rules: {
      mode: 'allowlist',
      enabled: true,
      schedule: { kind: 'daily', time: '09:00' },
      maxPerRun: 2
    },
    status: {
      nextRunAt: '2026-12-15T01:00:00.000Z',
      lastRunAt: '2026-12-14T01:00:00.000Z',
      lastCycle: { noted: 1, skipped: 0, failed: 0 },
      running: false
    },
    folders: collections.map(function (item) {
      return { sourceId: String(item.sourceId), title: item.title, entries: item.count, noted: item.noteCount }
    })
  }
  return { raw: raw, note: note, summaries: summaries, collections: collections, tasks: tasks, subscriptions: subscriptions, workspace: workspace, bootData: bootData, account: account, watch: watch, trash: trash }
}

/**
 * The transport the panel talks to. Each page picks a scenario: ready (data),
 * empty (a first run), or error (the host API is offline). Actions the page
 * does not exercise still answer, so a settings section never hangs.
 */
export function createApi(fixtures, scenario) {
  const mode = scenario || {}
  const calls = []
  const videoRetryState = { ok: false }
  async function api(action, payload) {
    calls.push({ action: action, payload: payload })
    if (mode.error === true) {
      const error = new Error('browser-smoke: host API offline')
      error.code = 'NETWORK'
      throw error
    }
    if (action === 'bootstrap') {
      const base = mode.empty === true
        ? Object.assign({}, fixtures.bootData, { notes: [], collections: [], tasks: [], subscriptions: [] })
        : fixtures.bootData
      const data = Object.assign({}, base)
      if (mode.accountWritesOn === true) {
        data.gates = Object.assign({}, base.gates, { accountWrites: true })
      }
      if (mode.sources) data.sources = mode.sources
      if (mode.collections) data.collections = mode.collections
      if (mode.notes) data.notes = mode.notes
      return data
    }
    if (action === 'get_note') {
      const id = payload && payload.id
      if (mode.empty === true) {
        const error = new Error('note not found')
        error.code = 'NOT_FOUND'
        throw error
      }
      if (id && id !== fixtures.note.id && id !== 'note_redo_oil') {
        const error = new Error('note not found')
        error.code = 'NOT_FOUND'
        throw error
      }
      const base = id === 'note_redo_oil' ? (mode.altNote || fixtures.note) : fixtures.note
      let patched = base
      if (mode.notePatch) {
        patched = Object.assign({}, base, mode.notePatch)
        if (videoRetryState.ok && mode.notePatch.snapshot && typeof mode.notePatch.snapshot === 'object') {
          patched = Object.assign({}, patched, { snapshot: Object.assign({}, mode.notePatch.snapshot, { videoBackup: 'ok' }) })
        }
      }
      if (mode.lifecycle === true) {
        // NoteEditModal/NoteTrashModal require a non-empty revision and an
        // editable capability map before they leave their loading state.
        return {
          note: patched,
          revision: typeof mode.revision === 'string' && mode.revision ? mode.revision : 'rev-lifecycle-browser-1',
          editable: Object.assign({ title: true, personalNote: true }, mode.editable || {})
        }
      }
      return { note: patched }
    }
    if (action === 'list_note_trash') {
      if (mode.trashError) {
        const error = new Error('browser-smoke: trash list unreadable')
        error.code = mode.trashError
        throw error
      }
      if (mode.trash) return mode.trash
      if (mode.lifecycle === true) return fixtures.trash
      return {}
    }
    if (action === 'restore_note_from_trash') {
      return { ok: true, trashId: payload && payload.trashId, restored: true }
    }
    if (action === 'get_collection') {
      if (mode.collectionError === true) {
        const error = new Error('browser-smoke: collection index unreadable')
        error.code = 'STORE_READ_FAILED'
        throw error
      }
      const id = (payload && payload.id) || 'fav_1'
      const title = (fixtures.collections.filter(function (item) { return item.id === id })[0] || fixtures.collections[0] || {}).title || '餐饮'
      const entries = {
        fav_1: [
          { bvid: 'BV1demo00001', aid: 1000001, title: '辣子鸡：复炸、糍粑辣椒与一撮糖', noteIds: [fixtures.note.id] },
          { bvid: 'BV1demo00002', aid: 1000002, title: '重复的视频' }
        ],
        fav_2: [
          { bvid: 'BV1demo00002', aid: 1000002, title: '重复的视频' },
          { bvid: 'BV1demo00003', aid: 1000003, title: '红油：香料下锅顺序的四种说法', noteIds: ['note_redo_oil'] }
        ],
        fav_3: []
      }
      return { id: id, title: title, entries: entries[id] || [{ noteIds: [fixtures.note.id] }] }
    }
    if (action === 'kb_search') return { hits: [] }
    if (action === 'account_status') {
      if (mode.accountSignedOut === true) {
        return Object.assign({}, fixtures.account, { authenticated: false, auth: { authenticated: false } })
      }
      if (mode.accountWritesOn === true) {
        return Object.assign({}, fixtures.account, { gate: Object.assign({}, fixtures.account.gate, { accountWrites: true }) })
      }
      return fixtures.account
    }
    if (action === 'get_watch_rules') return fixtures.watch
    if (action === 'set_watch_rules') return fixtures.watch
    if (action === 'preview_watch') return { totalNew: 0, refreshed: true, folders: [] }
    if (action === 'set_settings') {
      const snapPatch = payload && payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : {}
      return {
        ok: true,
        persisted: true,
        settings: {
          reading: { receiptDefaultOpen: payload && payload.receiptDefaultOpen === false ? false : true },
          snapshot: Object.assign({ enabled: true, videoBackup: true, hotCommentsLimit: 100 }, snapPatch)
        }
      }
    }
    if (action === 'get_template') {
      if (mode.template && typeof mode.template === 'function') return mode.template(payload)
      if (mode.template) return mode.template
      const id = (payload && payload.id) || 'recipe'
      return {
        template: {
          id: id,
          name: id === 'recipe' ? '做法型' : id,
          kind: '教程 / 做法',
          when: ['教程'],
          fields: [{ key: 'steps', label: '步骤', type: 'steps', anchor: 'timecode' }],
          evidence: { anchor: 'required' },
          prompt: id + '.prompt.md'
        },
        prompt: '请按步骤整理，并给每条步骤标上时间码。',
        version: 'sha256:browser-fixture'
      }
    }
    if (action === 'save_template') return { ok: true, id: payload && payload.id, version: 'sha256:saved-fixture', file: 'templates/' + ((payload && payload.id) || 'recipe') + '.json' }
    if (action === 'get_account_journal') return mode.journal || { ok: true, entries: [], total: 0, batches: [], rollbackableBatches: [] }
    if (action === 'rollback_account_batch') return mode.rollback || { ok: true, batchId: payload && payload.batchId, rolledBack: [] }
    if (action === 'get_snapshot') {
      let result
      if (typeof mode.snapshot === 'function') result = mode.snapshot(payload)
      else result = mode.snapshot || {}
      if (videoRetryState.ok && result && result.manifest && result.manifest.videoBackup) {
        result = Object.assign({}, result, {
          manifest: Object.assign({}, result.manifest, { videoBackup: { status: 'ok', bytes: 15728640, width: 854, height: 480 } })
        })
      }
      return result
    }
    if (action === 'refresh_snapshot') {
      if (payload && payload.mode === 'video') {
        if (mode.videoRetry === 'ok') {
          videoRetryState.ok = true
          return { ok: true, status: 'ok', videoBackup: { status: 'ok', bytes: 15728640, width: 854, height: 480 }, warnings: [] }
        }
        if (mode.videoRetry === 'fail') {
          return { ok: true, status: 'partial', videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED' }, warnings: ['VIDEO_BACKUP_FAILED:fixture'] }
        }
      }
      if (typeof mode.refreshSnapshot === 'function') return mode.refreshSnapshot(payload)
      return mode.refreshSnapshot || {}
    }
    if (action === 'prune_snapshots') {
      const candidate = {
        bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T08:00:00.000Z',
        bytes: { html: 1048576, video: 15728640, total: 16777216 }, reason: 'verified'
      }
      const totals = { count: 1, bytes: 16777216, htmlBytes: 1048576, videoBytes: 15728640 }
      if (payload && payload.confirm === true) {
        return { ok: true, dryRun: false, retentionDays: 30, candidates: [candidate], totals: totals, deleted: [candidate], errors: [] }
      }
      return { ok: true, dryRun: true, retentionDays: 30, candidates: [candidate], totals: totals, deleted: [], errors: [] }
    }
    if (action === 'reapply_template') {
      if (mode.reapplyError) {
        const error = new Error('browser-smoke: reapply failed')
        error.code = mode.reapplyError
        throw error
      }
      return { ok: true, noteId: payload && payload.noteId, templateId: payload && payload.templateId, templateVersion: 2 }
    }
    if (action === 'set_gate') return { gates: fixtures.bootData.gates }
    if (action === 'sync_favorites') return { collections: fixtures.account.collections }
    if (action === 'favorite_duplicates') return { duplicates: [] }
    return {}
  }
  api.calls = calls
  return api
}

/** The workbench reads its project scope through this store. A saved layout
 *  for the active project makes the restore path behave like a returning user,
 *  instead of falling back to the default layout on every page. */
export function createProjectStore(activeProject, projects, layout) {
  const snapshot = {
    activeId: activeProject.id,
    activeProject: activeProject,
    projects: projects,
    projectsVisible: projects.filter(function (item) { return item.hidden !== true })
  }
  const store = {
    layout: layout || null,
    snapshot: function () { return snapshot },
    subscribe: function () { return function () {} },
    getLayout: function () { return store.layout },
    setLayout: function (id, next) { store.layout = next },
    updateProject: function () {},
    reorder: function () {},
    moveProject: function () {},
    createProject: function () { return 'custom_smoke' },
    removeProject: function () {},
    syncCollections: function () {},
    refresh: async function () {},
    select: function () {}
  }
  return store
}

export function createRuntimeStore() {
  return {
    snapshot: function () { return { status: 'ready', available: true, byId: {}, count: 0 } },
    subscribe: function () { return function () {} }
  }
}
