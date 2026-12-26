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
    supportedActions: ['fav-add', 'fav-move', 'folder-create', 'folder-rename', 'folder-delete', 'follow', 'unfollow', 'group-create', 'group-rename', 'group-delete', 'group-move', 'toview-add', 'toview-remove'],
    collections: collections.map(function (item) {
      return { id: item.id, title: item.title, sourceId: item.sourceId, count: item.count }
    }),
    status: { checkedAt: '2026-12-14T12:00:00.000Z' }
  }
  const watch = {
    rules: {
      mode: 'allowlist',
      intervalMinutes: 90,
      maxPerRun: 2,
      folders: { '1001': { autoNote: true }, '1002': { autoNote: true }, '1003': { autoNote: true } }
    },
    status: {
      nextRunAt: '2026-12-15T01:00:00.000Z',
      lastCycleAt: '2026-12-14T01:00:00.000Z',
      lastCycle: { folders: 3, noted: 1, skipped: 0, failed: 0, status: 'ok' },
      running: false,
      folders: {}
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
  // Durable reading defaults live in the backend. Scenarios that render a
  // stored UI preference (receipt/chat off) must pair it with the same server
  // value, exactly as the real Settings switches save both.
  const readingDefaults = {
    receiptDefaultOpen: mode.receiptDefaultOpen !== false,
    chatDefaultOpen: mode.chatDefaultOpen !== false
  }
  const videoRetryState = { ok: false }
  function clone(value) { return JSON.parse(JSON.stringify(value)) }
  const grantActions = ['fav-add', 'fav-move', 'folder-create', 'folder-rename', 'folder-delete', 'follow', 'unfollow', 'group-create', 'group-rename', 'group-delete', 'group-move', 'toview-add', 'toview-remove']
  let gates = Object.assign({}, fixtures.bootData.gates, mode.gates || {})
  if (mode.accountWritesOn === true) gates.accountWrites = true
  let grant
  if (mode.grant && typeof mode.grant === 'object') {
    grant = clone(mode.grant)
  } else if (gates.accountWrites === true) {
    grant = {
      state: 'active', grantId: 'grant_fixture_0001', accountMid: 10001, actions: grantActions.slice(),
      firstConfirmedAt: '2026-12-18T02:00:00.000Z', secondConfirmedAt: '2026-12-18T02:00:05.000Z', pending: null
    }
  } else {
    grant = { state: 'inactive', grantId: null, accountMid: 10001, actions: [], firstConfirmedAt: null, secondConfirmedAt: null, pending: null }
  }
  if (grant.state === 'active') gates.accountWrites = true
  function grantView() {
    const src = grant || {}
    const active = src.state === 'active' || src.active === true
    const signedOut = mode.accountSignedOut === true
    const login = signedOut
      ? { state: 'unauthenticated', authenticated: false, mid: null, uname: '' }
      : { state: 'authenticated', authenticated: true, mid: 10001, uname: '演示用户' }
    return Object.assign({}, src, {
      state: active ? 'active' : (src.state === 'revoked' ? 'revoked' : 'inactive'),
      active,
      enabled: active,
      grantId: active ? (src.grantId || 'grant_fixture_0001') : (src.grantId || null),
      accountMid: src.accountMid === undefined ? 10001 : src.accountMid,
      actions: Array.isArray(src.actions) ? src.actions.slice() : [],
      confirmedAt: src.confirmedAt || src.secondConfirmedAt || src.firstConfirmedAt || null,
      firstConfirmedAt: src.firstConfirmedAt || src.confirmedAt || src.secondConfirmedAt || null,
      secondConfirmedAt: src.secondConfirmedAt || null,
      pending: null,
      legacy: false,
      legacyNeedsReauthorization: false,
      reason: active ? 'active' : (src.reason || (src.state === 'revoked' ? 'user_revoked' : 'not_enabled')),
      writable: active && !signedOut,
      login,
      revokedBy: src.revokedBy || null
    })
  }
  let autoSync = clone(mode.autoSync || { enabled: false, intervalMinutes: 0, nextDueAt: null, lastAttemptAt: null, lastSuccessAt: null, lastOutcome: null, blockedReason: null, backoffUntil: null })
  let groups = clone(mode.groups || [
    { tagId: '201', name: '常用', memberCount: 12 },
    { tagId: '202', name: '课程', memberCount: 3 }
  ])
  let editorial = { assessment: { enabled: true, threshold: 60 }, synthesis: { enabled: true, tier: 'basic' } }
  const ai = clone(mode.ai || {
    settings: {
      assessment: { model: { provider: null, model: null, reasoningEffort: null }, teamCollaboration: false, prompt: { system: null, user: null } },
      synthesis: { model: { provider: null, model: null, reasoningEffort: null }, teamCollaboration: false, prompt: { system: null, user: null } }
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
  })
  const editorialCapabilities = { model: { available: true, provider: 'magpie', model: 'model-a' }, web: { available: true, mode: 'model-builtin' }, threshold: 60 }
  let watch = clone(fixtures.watch)
  let writeSeq = 0
  const multiMode = mode.multiAccount === true
  let multiAccounts = [
    { mid: 10001, uname: '演示用户', hasCookie: true },
    { mid: 20002, uname: '森哥二号', hasCookie: true },
    { mid: 30003, uname: '旧工作号', hasCookie: false }
  ]
  let activeMultiMid = 10001
  let multiLoggedOut = false
  let cleanFolders = [
    { collectionId: 'fav_1', title: '餐饮', dirName: 'fav_1', relPath: '收藏夹/fav_1', exists: true, fileCount: 3, noteFileCount: 1, bytes: 24576, ownerMid: 10001 },
    { collectionId: 'fav_201', title: '二号工作夹', dirName: 'fav_201', relPath: '收藏夹/fav_201', exists: true, fileCount: 5, noteFileCount: 2, bytes: 53248, ownerMid: 20002 },
    { collectionId: 'fav_202', title: '二号素材夹', dirName: 'fav_202', relPath: '收藏夹/fav_202', exists: true, fileCount: 4, noteFileCount: 1, bytes: 31744, ownerMid: 20002 }
  ]
  let cleanNotes = [
    { noteId: 'note_main_clean', title: '辣子鸡主夹笔记', bvid: 'BV1demo00001', collectionIds: ['fav_1'], folderTitles: ['餐饮'], physicalFolderId: 'fav_1', insideFolder: true, relPath: '收藏夹/fav_1/notes/note_main_clean.json', bytes: 4096, ownerMid: 10001 },
    { noteId: 'note_second_a', title: '二号夹工作笔记一', bvid: 'BV1work00001', collectionIds: ['fav_201'], folderTitles: ['二号工作夹'], physicalFolderId: 'fav_201', insideFolder: true, relPath: '收藏夹/fav_201/notes/note_second_a.json', bytes: 8192, ownerMid: 20002 },
    { noteId: 'note_second_b', title: '二号夹工作笔记二', bvid: 'BV1work00002', collectionIds: ['fav_201'], folderTitles: ['二号工作夹'], physicalFolderId: 'fav_201', insideFolder: true, relPath: '收藏夹/fav_201/notes/note_second_b.json', bytes: 8192, ownerMid: 20002 },
    { noteId: 'note_second_c', title: '二号素材笔记', bvid: 'BV1matl00001', collectionIds: ['fav_202'], folderTitles: ['二号素材夹'], physicalFolderId: 'fav_202', insideFolder: true, relPath: '收藏夹/fav_202/notes/note_second_c.json', bytes: 6144, ownerMid: 20002 }
  ]
  function multiAccountRows() {
    return multiAccounts.map(function (row) {
      return {
        mid: row.mid, uname: row.uname,
        active: !multiLoggedOut && row.mid === activeMultiMid,
        hasCookie: row.hasCookie,
        lastActiveAt: '2026-12-25T08:00:00.000Z', addedAt: '2026-12-20T08:00:00.000Z'
      }
    })
  }
  // In multi-account fixtures, folder 1001 (餐饮) belongs to account 10001 and
  // folder 1002 (笔记软件) belongs to account 20002.
  function multiVisibleSourceIds() {
    if (multiLoggedOut) return ['1001', '1002', '1003']
    if (activeMultiMid === 20002) return ['1002']
    if (activeMultiMid === 10001) return ['1001']
    return []
  }
  function multiScopedCollections(list) {
    const ids = multiVisibleSourceIds()
    return (Array.isArray(list) ? list : []).filter(function (row) {
      return row && ids.indexOf(String(row.sourceId)) >= 0
    })
  }
  function revokeMultiGrant(reason) {
    gates.accountWrites = false
    grant = Object.assign({}, grant, { state: 'revoked', active: false, grantId: null, reason: reason || 'user_revoked', actions: [], pending: null })
  }
  function bootView() {
    const base = mode.empty === true
      ? Object.assign({}, fixtures.bootData, { notes: [], collections: [], tasks: [], subscriptions: [] })
      : fixtures.bootData
    const data = clone(base)
    data.gates = clone(gates)
    data.autoSync = clone(autoSync)
    data.settings = Object.assign({}, data.settings || {}, {
      receiptDefaultOpen: readingDefaults.receiptDefaultOpen,
      chatDefaultOpen: readingDefaults.chatDefaultOpen,
      // Older hosts/fixtures used a nested reading object; keep it in sync.
      reading: { receiptDefaultOpen: readingDefaults.receiptDefaultOpen, chatDefaultOpen: readingDefaults.chatDefaultOpen },
      snapshot: { enabled: true, videoBackup: true, hotCommentsLimit: 100 },
      editorial: clone(editorial)
    })
    data.editorialCapabilities = clone(editorialCapabilities)
    if (mode.sources) data.sources = mode.sources
    if (mode.collections) data.collections = mode.collections
    if (mode.notes) data.notes = mode.notes
    if (multiMode) {
      data.collections = multiScopedCollections(data.collections)
      const visibleIds = data.collections.map(function (c) { return String(c.id) })
      data.sources = (Array.isArray(data.sources) ? data.sources : []).map(function (src) {
        return Object.assign({}, src, {
          collections: (Array.isArray(src && src.collections) ? src.collections : []).filter(function (row) {
            return row && visibleIds.indexOf(String(row.id)) >= 0
          })
        })
      })
      data.activeAccountMid = multiLoggedOut ? null : activeMultiMid
    }
    return data
  }
  function accountView() {
    const data = clone(fixtures.account)
    data.gate = Object.assign({}, fixtures.account.gate, gates)
    data.gates = clone(gates)
    data.supportedActions = clone(fixtures.account.supportedActions)
    data.authorization = grantView()
    data.autoSync = clone(autoSync)
    data.collections = multiMode ? multiScopedCollections(clone(fixtures.collections)) : clone(fixtures.collections)
    if (multiMode) {
      data.accounts = multiAccountRows()
      data.multiAccountAvailable = true
      data.activeAccountMid = multiLoggedOut ? null : activeMultiMid
      const current = multiAccounts.find(function (row) { return row.mid === activeMultiMid })
      if (multiLoggedOut || !current) {
        data.state = 'unauthenticated'
        data.authenticated = false
        data.auth = { ok: true, authenticated: false, mid: null, uname: '', requestSent: false }
      } else {
        data.state = 'authenticated'
        data.authenticated = true
        data.auth = { ok: true, authenticated: true, mid: current.mid, uname: current.uname, requestSent: true }
      }
    } else if (mode.accountSignedOut === true) {
      data.state = 'unauthenticated'
      data.authenticated = false
      data.auth = { ok: true, authenticated: false, mid: null, uname: '', requestSent: false }
    } else {
      data.state = 'authenticated'
      data.authenticated = true
      data.auth = { ok: true, authenticated: true, mid: 10001, uname: '演示用户', requestSent: true }
    }
    return data
  }
  async function api(action, payload) {
    calls.push({ action: action, payload: payload })
    if (mode.error === true) {
      const error = new Error('browser-smoke: host API offline')
      error.code = 'NETWORK'
      throw error
    }
    if (action === 'bootstrap') {
      return bootView()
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
    if (action === 'account_status') return accountView()
    if (action === 'switch_account') {
      const targetMid = Number(payload && payload.mid)
      const target = multiAccounts.find(function (row) { return row.mid === targetMid })
      if (!target || !target.hasCookie) {
        const err = new Error('该账号没有已保存的登录凭据，请重新扫码或导入 Cookie')
        err.code = 'ACCOUNT_COOKIE_MISSING'
        throw err
      }
      activeMultiMid = targetMid
      multiLoggedOut = false
      revokeMultiGrant('account_switch')
      return { ok: true, mid: targetMid, uname: target.uname, switched: true, accounts: multiAccountRows(), gates: clone(gates) }
    }
    if (action === 'logout_account') {
      const prevMid = multiLoggedOut ? null : activeMultiMid
      multiLoggedOut = true
      const row = multiAccounts.find(function (r) { return r.mid === prevMid })
      if (row) row.hasCookie = false
      revokeMultiGrant('logout_revoked')
      return { ok: true, cleared: true, loggedOut: true, mid: prevMid, accounts: multiAccountRows(), gates: clone(gates) }
    }
    if (action === 'remove_account') {
      const targetMid = Number(payload && payload.mid)
      const idx = multiAccounts.findIndex(function (r) { return r.mid === targetMid })
      if (idx >= 0) multiAccounts.splice(idx, 1)
      const wasActive = !multiLoggedOut && activeMultiMid === targetMid
      if (wasActive) {
        multiLoggedOut = true
        revokeMultiGrant('logout_revoked')
      }
      return { ok: true, removed: true, mid: targetMid, activeMid: multiLoggedOut ? null : activeMultiMid, activeCookieCleared: true, accounts: multiAccountRows(), gates: clone(gates) }
    }
    if (action === 'list_account_local_assets') {
      const want = Number(payload && payload.mid ? payload.mid : activeMultiMid)
      const mask = function (m) { const s = String(m); return s.slice(0, 3) + '***' + s.slice(-2) }
      const ownersMap = new Map()
      multiAccounts.forEach(function (r) { ownersMap.set(r.mid, { mid: r.mid, uname: r.uname, maskedMid: mask(r.mid), saved: true, active: !multiLoggedOut && r.mid === activeMultiMid }) })
      cleanFolders.forEach(function (f) { if (!ownersMap.has(f.ownerMid)) ownersMap.set(f.ownerMid, { mid: f.ownerMid, uname: null, maskedMid: mask(f.ownerMid), saved: false, active: false }) })
      const owners = Array.from(ownersMap.values()).sort(function (a, b) { return a.mid - b.mid }).map(function (o) {
        return Object.assign({}, o, { folderCount: cleanFolders.filter(function (f) { return f.ownerMid === o.mid }).length, noteCount: cleanNotes.filter(function (n) { return n.ownerMid === o.mid }).length, bytes: 0 })
      })
      const strip = function (row) { const out = Object.assign({}, row); delete out.ownerMid; return out }
      return {
        ok: true, activeMid: multiLoggedOut ? null : activeMultiMid, targetMid: want, owners: owners,
        folders: cleanFolders.filter(function (f) { return f.ownerMid === want }).map(strip),
        notes: cleanNotes.filter(function (n) { return n.ownerMid === want }).map(strip)
      }
    }
    if (action === 'remove_account_local_assets') {
      if (!payload || payload.confirm !== true) { const err = new Error('需要确认'); err.code = 'CONFIRM_REQUIRED'; throw err }
      const targetMid = Number(payload.mid)
      const fIds = payload.collectionIds || []
      const nIds = payload.noteIds || []
      const beforeF = cleanFolders.length
      const selectedF = cleanFolders.filter(function (f) { return f.ownerMid === targetMid && fIds.indexOf(f.collectionId) >= 0 })
      const selectedFIds = selectedF.map(function (f) { return f.collectionId })
      const hitNotes = cleanNotes.filter(function (n) {
        return n.ownerMid === targetMid && (nIds.indexOf(n.noteId) >= 0 || n.collectionIds.some(function (id) { return selectedFIds.indexOf(id) >= 0 }))
      })
      const hitNoteIds = hitNotes.map(function (n) { return n.noteId })
      cleanNotes = cleanNotes.filter(function (n) { return hitNoteIds.indexOf(n.noteId) < 0 })
      cleanFolders = cleanFolders.filter(function (f) { return !(f.ownerMid === targetMid && selectedFIds.indexOf(f.collectionId) >= 0) })
      return {
        ok: true,
        trashedNotes: hitNoteIds.map(function (id) { return { noteId: id } }),
        removedFolders: selectedF.map(function (f) { return { collectionId: f.collectionId } }),
        skippedNotes: [], failedNotes: [], skippedFolders: [], failedFolders: [],
        summary: { trashedNotes: hitNotes.length, removedFolders: beforeF - cleanFolders.length, failedOrSkipped: 0 }
      }
    }
    if (action === 'get_write_grant') return { ok: true, authorization: grantView(), gates: clone(gates) }
    if (action === 'enable_write_grant') {
      if (mode.accountSignedOut === true) {
        const error = new Error('请先登录 B 站账号，再确认开启账号写入授权')
        error.code = 'AUTH_REQUIRED'
        throw error
      }
      const already = grant.state === 'active' || grant.active === true
      const at = '2026-12-18T02:10:05.000Z'
      grant = {
        state: 'active', grantId: 'grant_fixture_0001', accountMid: 10001, actions: grantActions.slice(),
        confirmedAt: at, firstConfirmedAt: at, secondConfirmedAt: null, confirmationMode: 'single',
        confirmations: [{ stage: 'confirm', at: at, requestId: (payload && payload.requestId) || 'req_fixture' }], pending: null
      }
      gates.accountWrites = true
      const view = grantView()
      return Object.assign({ ok: true, status: 'active', gate: 'accountWrites', created: !already, alreadyActive: already, authorization: view, gates: clone(gates) }, view)
    }
    if (action === 'begin_write_grant') {
      if (grant.state === 'active') return { ok: true, authorization: clone(grant), gates: clone(gates) }
      grant = {
        state: 'pending', grantId: null, accountMid: 10001, actions: grantActions.slice(),
        firstConfirmedAt: '2026-12-18T02:00:00.000Z', secondConfirmedAt: null,
        pending: { id: 'challenge_fixture_0001', expiresAt: '2099-12-31T00:00:00.000Z', firstConfirmedAt: '2026-12-18T02:00:00.000Z' }
      }
      return { ok: true, challengeId: 'challenge_fixture_0001', expiresAt: '2099-12-31T00:00:00.000Z', firstConfirmedAt: '2026-12-18T02:00:00.000Z', authorization: clone(grant), gates: clone(gates) }
    }
    if (action === 'confirm_write_grant') {
      if (!grant.pending || !payload || payload.challengeId !== grant.pending.id) {
        const error = new Error('browser-smoke: grant challenge expired')
        error.code = 'GRANT_CHALLENGE_EXPIRED'
        throw error
      }
      grant = {
        state: 'active', grantId: 'grant_fixture_0001', accountMid: 10001, actions: grantActions.slice(),
        firstConfirmedAt: grant.pending.firstConfirmedAt, secondConfirmedAt: '2026-12-18T02:00:05.000Z', pending: null
      }
      gates.accountWrites = true
      return { ok: true, authorization: clone(grant), gates: clone(gates) }
    }
    if (action === 'revoke_write_grant') {
      grant = { state: 'revoked', grantId: grant.grantId, accountMid: 10001, actions: [], confirmedAt: grant.confirmedAt || grant.secondConfirmedAt || grant.firstConfirmedAt || null, firstConfirmedAt: grant.firstConfirmedAt || null, secondConfirmedAt: grant.secondConfirmedAt || null, pending: null, reason: 'user_revoked', revokedBy: 'user' }
      gates.accountWrites = false
      return { ok: true, revoked: true, authorization: grantView(), gates: clone(gates) }
    }
    if (action === 'list_account_groups') return { ok: true, groups: clone(groups) }
    if (action === 'write_action') {
      if (typeof mode.writeAction === 'function') return mode.writeAction(payload)
      const action = payload && payload.action
      const batch = Boolean(payload && Array.isArray(payload.objects))
      const objects = batch ? payload.objects : [payload && payload.object]
      const results = objects.map(function (object) {
        writeSeq += 1
        return { ok: true, status: 'ok', object: object, accountJournal: { seq: writeSeq } }
      })
      if (batch) return { ok: true, action: action, status: 'ok', requestSent: true, batchId: 'batch_fixture_0001', results: results }
      return Object.assign({ ok: true, action: action, status: 'ok', requestSent: true }, results[0])
    }
    if (action === 'get_watch_rules') return clone(watch)
    if (action === 'set_watch_rules') {
      const patch = payload && payload.patch && typeof payload.patch === 'object' ? payload.patch : {}
      watch.rules = Object.assign({}, watch.rules, clone(patch))
      const interval = Number(watch.rules.intervalMinutes) || 0
      watch.status = Object.assign({}, watch.status, {
        enabled: interval > 0,
        nextRunAt: interval > 0 ? new Date(Date.now() + interval * 60000).toISOString() : ''
      })
      return clone(watch)
    }
    if (action === 'preview_watch') {
      if (mode.previewWatchError) {
        const error = new Error('browser-smoke: watch preview failed')
        error.code = mode.previewWatchError
        throw error
      }
      return {
        totalNew: 2,
        refreshed: true,
        folders: [
          { sourceId: '1001', title: '餐饮', parentTitle: '', selected: true, initializing: false, entries: 447, known: 446, newCount: 2, alreadyNoted: 1, backlog: 2 },
          { sourceId: '1002', title: '笔记软件', parentTitle: '', selected: true, initializing: false, entries: 50, known: 50, newCount: 0, alreadyNoted: 1, backlog: 0 }
        ]
      }
    }
    if (action === 'get_ai_settings') return Object.assign({ ok: true }, clone(ai))
    if (action === 'set_settings') {
      const snapPatch = payload && payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : {}
      const snapshot = Object.assign({ enabled: true, videoBackup: true, hotCommentsLimit: 100 }, snapPatch)
      if (payload && typeof payload.receiptDefaultOpen === 'boolean') readingDefaults.receiptDefaultOpen = payload.receiptDefaultOpen
      if (payload && typeof payload.chatDefaultOpen === 'boolean') readingDefaults.chatDefaultOpen = payload.chatDefaultOpen
      if (payload && payload.collections && typeof payload.collections === 'object') {
        const minutes = Number(payload.collections.autoSyncMinutes)
        if (Number.isInteger(minutes) && minutes >= 0 && minutes <= 4320) {
          autoSync = {
            enabled: minutes > 0, intervalMinutes: minutes,
            nextDueAt: minutes > 0 ? '2026-12-18T03:30:00.000Z' : null,
            lastAttemptAt: null, lastSuccessAt: null, lastOutcome: null, blockedReason: null, backoffUntil: null
          }
        }
      }
      if (payload && payload.editorial && typeof payload.editorial === 'object') {
        const edPatch = payload.editorial
        if (edPatch.assessment && typeof edPatch.assessment === 'object') {
          if (typeof edPatch.assessment.enabled === 'boolean') editorial.assessment.enabled = edPatch.assessment.enabled
          if (typeof edPatch.assessment.threshold === 'number') editorial.assessment.threshold = edPatch.assessment.threshold
        }
        if (edPatch.synthesis && typeof edPatch.synthesis === 'object') {
          if (typeof edPatch.synthesis.enabled === 'boolean') editorial.synthesis.enabled = edPatch.synthesis.enabled
          if (typeof edPatch.synthesis.tier === 'string') editorial.synthesis.tier = edPatch.synthesis.tier
        }
        for (const feature of ['assessment', 'synthesis']) {
          const featurePatch = edPatch[feature]
          if (!featurePatch || typeof featurePatch !== 'object') continue
          const target = ai.settings[feature]
          if (featurePatch.model && typeof featurePatch.model === 'object') target.model = Object.assign({}, target.model, featurePatch.model)
          if (typeof featurePatch.teamCollaboration === 'boolean') target.teamCollaboration = featurePatch.teamCollaboration
          if (featurePatch.prompt && typeof featurePatch.prompt === 'object') target.prompt = Object.assign({}, target.prompt, featurePatch.prompt)
        }
      }
      return {
        ok: true,
        persisted: true,
        settings: {
          receiptDefaultOpen: readingDefaults.receiptDefaultOpen,
          chatDefaultOpen: readingDefaults.chatDefaultOpen,
          reading: { receiptDefaultOpen: readingDefaults.receiptDefaultOpen, chatDefaultOpen: readingDefaults.chatDefaultOpen },
          snapshot: snapshot,
          editorial: clone(editorial)
        },
        autoSync: clone(autoSync),
        editorialCapabilities: clone(editorialCapabilities)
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
    if (action === 'set_gate') {
      if (payload && typeof payload.gate === 'string') gates[payload.gate] = Boolean(payload.value)
      if (payload && payload.gate === 'accountWrites' && payload.value === false) {
        grant = Object.assign({}, grant, { state: 'revoked', actions: [], pending: null })
      }
      return { ok: true, gates: clone(gates) }
    }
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
