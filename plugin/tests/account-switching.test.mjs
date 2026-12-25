import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { createAccountSessions, accountCookieRef } from '../src/account-sessions.js'
import { createStore } from '../src/store.js'
import { createAccount } from '../src/account.js'
import { createWatch } from '../src/watch.js'
import { createApiHandler, API_PATH } from '../src/http.js'
import { reconcileFolderWorkspaces } from '../index.js'

const ORIGIN = 'http://127.0.0.1:8888'

function tempDir(t, prefix = 'zhiku-acct-sw-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return dir
}

function cookieFor(mid, tag = 'tok') {
  return 'SESSDATA=' + tag + mid + '; bili_jct=csrf' + mid + '; DedeUserID=' + mid
}

function makeSessionsFixture(t, overrides = {}) {
  const dir = tempDir(t)
  const localDir = path.join(dir, 'local')
  const secrets = new Map()
  let activeCookie = cookieFor(1001, 'a')
  const grantRevocations = []
  const notifyCalls = []
  const workspaceCalls = []
  const mock = {
    activeCookie: () => activeCookie,
    secrets,
    grantRevocations,
    notifyCalls,
    workspaceCalls,
    failClear: false,
    currentMid: 1001,
    currentUname: '森哥A',
  }
  const syncMockFromCookie = () => {
    const m = Number(/DedeUserID=(\d+)/.exec(activeCookie)?.[1])
    mock.authenticated = Boolean(m) && m > 0
    mock.currentMid = mock.authenticated ? m : null
  }
  const account = {
    status: () => {
      syncMockFromCookie()
      return {
        session: mock.authenticated
          ? { authenticated: true, mid: mock.currentMid, uname: mock.currentUname }
          : { authenticated: false, mid: null, uname: '' },
      }
    },
    authStatus: async () => {
      syncMockFromCookie()
      return mock.authenticated
        ? { ok: true, authenticated: true, mid: mock.currentMid, uname: mock.currentUname }
        : { ok: false, authenticated: false, mid: null, uname: '', code: 'AUTH_REQUIRED' }
    },
    revokeWriteGrant: async ({ reason }) => {
      grantRevocations.push(reason)
      return {
        ok: true,
        gates: { accountWrites: false },
        authorization: { active: false, reason: reason === 'logout' ? 'logout_revoked' : 'account_switch' },
      }
    },
    getGates: () => ({ accountWrites: false }),
    getWriteGrantStatus: async () => ({ authorization: { active: false } }),
  }
  const sessions = createAccountSessions({
    file: path.join(localDir, 'account-profiles.json'),
    activeRef: 'BILI_NOTES_BILI_COOKIE',
    account,
    store: overrides.store || null,
    setActiveCookie: async (raw) => { activeCookie = raw; return { ok: true } },
    clearActiveCookie: async () => {
      if (mock.failClear) return { ok: false, code: 'COOKIE_STILL_CONFIGURED', cleared: false, message: '环境变量仍配置 cookie' }
      activeCookie = ''
      return { ok: true, cleared: true }
    },
    getSecret: async (ref) => secrets.get(ref) || '',
    setSecret: async (ref, value) => { secrets.set(ref, value) },
    deleteSecret: async (ref) => { secrets.delete(ref) },
    describeSecret: async (ref) => ({ configured: secrets.has(ref) && secrets.get(ref).length > 0 }),
    resolveActiveCookie: async () => activeCookie
      ? { state: 'configured', value: activeCookie, source: 'credentials' }
      : { state: 'empty', value: '', source: 'credentials' },
    notifyAccount: (info) => notifyCalls.push(info),
    refreshWorkspaces: async (mid) => { workspaceCalls.push(mid); return { ok: true } },
    now: () => new Date('2026-12-25T12:00:00.000Z'),
    ...overrides.sessionsOptions,
  })
  return { mock, account, sessions, setActiveCookieRaw: (v) => { activeCookie = v }, activeCookieRefValue: () => activeCookie }
}

test('multi-account switch saves per-mid cookies, revokes account_switch, claims prior unowned folders and never returns cookies', async (t) => {
  const saved = []
  const fakeStore = {
    listCollections: () => [
      { id: 'fav_11', local: { dirName: 'fav_11' } },
      { id: 'fav_12', local: { dirName: 'fav_12' } },
      { id: 'fav_21', local: { dirName: 'fav_21', ownerMid: 2002 } },
    ],
    getCollection: (id) => ({ id, title: id, local: id === 'fav_21' ? { dirName: id, ownerMid: 2002 } : {} }),
    saveCollection: (c) => { saved.push(c) },
  }
  const fixture1 = makeSessionsFixture(t, { store: fakeStore })
  const { mock, sessions } = fixture1
  const setActiveCookieRawForMock = fixture1.setActiveCookieRaw

  // Seed A (1001) and B (2002) cookies.
  await sessions.afterCookieSaved(cookieFor(1001, 'a'), null)
  assert.equal(sessions.activeMid(), 1001)
  assert.equal(mock.secrets.get(accountCookieRef(1001)), cookieFor(1001, 'a'))
  mock.grantRevocations.length = 0

  // B switches via afterCookieSaved (e.g. QR login to B while A active).
  mock.currentUname = '森哥B'
  setActiveCookieRawForMock(cookieFor(2002, 'b'))
  await sessions.afterCookieSaved(cookieFor(2002, 'b'), 1001)
  assert.equal(sessions.activeMid(), 2002)
  assert.equal(mock.secrets.get(accountCookieRef(2002)), cookieFor(2002, 'b'))
  assert.ok(mock.grantRevocations.includes('account_switch'))

  // Switch back to A through switchAccount: no prior unowned rows left, explicit switch revokes when prevMid != target.
  const res = await sessions.switchAccount({ mid: 1001 })
  assert.equal(res.ok, true)
  assert.equal(res.mid, 1001)
  assert.equal(res.previousMid, 2002)
  assert.equal(sessions.activeMid(), 1001)
  assert.ok(mock.grantRevocations.filter((r) => r === 'account_switch').length >= 2)

  const listed = await sessions.listAccounts()
  assert.equal(listed.accounts.length, 2)
  assert.ok(listed.accounts.some((row) => row.mid === 1001 && row.active === true && row.hasCookie === true))
  assert.ok(!JSON.stringify(listed).includes('SESSDATA'), 'listAccounts must never expose cookie strings')
  assert.ok(!JSON.stringify(res).includes('SESSDATA'), 'switchAccount must never expose cookie strings')

  // Missing per-account cookie refuses without touching active cookie.
  const beforeCookie = mock.activeCookie()
  const missing = await sessions.switchAccount({ mid: 9999 })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'ACCOUNT_COOKIE_MISSING')
  assert.equal(mock.activeCookie(), beforeCookie)
})

test('unowned legacy folders claimed to outgoing account stay hidden for new account and reappear on switch back', async (t) => {
  const rows = [
    { id: 'fav_11', title: 'A夹', sourceId: 11, schemaVersion: 1, source: 'bilibili', kind: 'favorite', entries: [], fetchedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', local: { dirName: 'fav_11' } },
    { id: 'fav_22', title: 'B夹', sourceId: 22, schemaVersion: 1, source: 'bilibili', kind: 'favorite', entries: [], fetchedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z', local: { dirName: 'fav_22' } },
  ]
  const store = {
    listCollections: () => rows.map((r) => ({ ...r, local: { ...r.local } })),
    getCollection: (id) => rows.find((r) => r.id === id) || null,
    saveCollection: (c) => {
      const idx = rows.findIndex((r) => r.id === c.id)
      if (idx >= 0) rows[idx] = { ...c, local: { ...c.local } }
      return { ok: true }
    },
  }
  const fixture2 = makeSessionsFixture(t, { store })
  const { sessions } = fixture2
  await sessions.afterCookieSaved(cookieFor(1001, 'a'), null)
  assert.equal(sessions.activeMid(), 1001)
  assert.equal(sessions.visibleCollections(rows).length, 2, 'unowned legacy rows visible to A')

  // Simulate B having a saved cookie from an earlier login, then switch A -> B.
  fixture2.mock.secrets.set(accountCookieRef(2002), cookieFor(2002, 'b'))
  await sessions.switchAccount({ mid: 2002 })
  assert.equal(sessions.activeMid(), 2002)
  assert.equal(rows.find((r) => r.id === 'fav_11').local.ownerMid, 1001)
  assert.equal(rows.find((r) => r.id === 'fav_22').local.ownerMid, 1001)
  // B now syncs its own folder 22 -> fav_22 becomes B's.
  rows[1].local.ownerMid = 2002
  assert.deepEqual(sessions.visibleCollections(rows).map((r) => r.id), ['fav_22'])

  // Switch back to A restores fav_11 and hides fav_22. All local index objects remain intact.
  await sessions.switchAccount({ mid: 1001 })
  assert.deepEqual(sessions.visibleCollections(rows).map((r) => r.id), ['fav_11'])
  assert.equal(rows.length, 2)
})

test('logoutAccount clears active and per-mid cookie, revokes logout, keeps metadata entry, and env-still-configured failure is honest', async (t) => {
  const fixture3 = makeSessionsFixture(t)
  const { mock, sessions } = fixture3
  const setActiveRaw = fixture3.setActiveCookieRaw
  await sessions.afterCookieSaved(cookieFor(1001, 'a'), null)
  mock.grantRevocations.length = 0

  const out = await sessions.logoutAccount({})
  assert.equal(out.ok, true)
  assert.equal(out.cleared, true)
  assert.equal(out.authorization?.reason, 'logout_revoked')
  assert.ok(mock.grantRevocations.includes('logout'))
  assert.equal(mock.secrets.has(accountCookieRef(1001)), false)
  assert.equal(sessions.activeMid(), null)
  const listed = await sessions.listAccounts()
  assert.equal(listed.accounts.length, 1)
  assert.equal(listed.accounts[0].mid, 1001)
  assert.equal(listed.accounts[0].hasCookie, false)

  // Failed clear (env var still configured) refuses before revoking or deleting profile.
  setActiveRaw(cookieFor(1001, 'a2'))
  await sessions.afterCookieSaved(cookieFor(1001, 'a2'), null)
  mock.failClear = true
  mock.grantRevocations.length = 0
  const failed = await sessions.logoutAccount({})
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'COOKIE_STILL_CONFIGURED')
  assert.equal(mock.grantRevocations.length, 0)
  assert.equal(sessions.activeMid(), 1001)
  assert.ok(mock.secrets.has(accountCookieRef(1001)))
})

test('removeAccount removes non-active without touching active session, and removes active with full logout side effects', async (t) => {
  const fixture4 = makeSessionsFixture(t)
  const { mock, sessions } = fixture4
  await sessions.afterCookieSaved(cookieFor(1001, 'a'), null)
  mock.currentUname = 'B号'
  fixture4.setActiveCookieRaw(cookieFor(2002, 'b'))
  await sessions.afterCookieSaved(cookieFor(2002, 'b'), 1001) // now active 2002
  assert.equal(sessions.activeMid(), 2002)

  // Remove inactive A: active cookie and B stay.
  const r1 = await sessions.removeAccount({ mid: 1001 })
  assert.equal(r1.ok, true)
  assert.equal(r1.activeCookieCleared, true)
  assert.equal(sessions.activeMid(), 2002)
  assert.equal(mock.secrets.has(accountCookieRef(1001)), false)
  assert.equal(mock.secrets.has(accountCookieRef(2002)), true)
  assert.equal((await sessions.listAccounts()).accounts.length, 1)
  assert.equal(sessions.activeMid(), 2002)
  assert.equal(mock.activeCookie(), cookieFor(2002, 'b'))

  const noMid = await sessions.removeAccount({})
  assert.equal(noMid.ok, false)
  assert.equal(noMid.code, 'INVALID_ACCOUNT_MID')

  // Remove active B: active cookie cleared and logged out.
  const r2 = await sessions.removeAccount({ mid: 2002 })
  assert.equal(r2.ok, true)
  assert.equal(r2.activeMid, null)
  assert.equal(sessions.activeMid(), null)
  assert.equal(mock.activeCookie(), '')
  assert.equal(mock.secrets.size, 0)
  assert.equal((await sessions.listAccounts()).accounts.length, 0)
})

test('syncFavorites tags ownerMid and never archives another account folders on a complete sync; watch follows visible filter', async (t) => {
  const workspacePath = tempDir(t)
  const store = createStore({ workspacePath })
  const state = { mid: 1001, uname: 'A' }
  const foldersByMid = {
    1001: [{ sourceId: 11, title: 'A的夹', entries: [] }],
    2002: [{ sourceId: 22, title: 'B的夹', entries: [] }],
  }
  const transport = {
    kind: 'bilibili',
    authStatus: async () => ({ ok: true, authenticated: true, mid: state.mid, uname: state.uname }),
    favRead: async () => ({ ok: true, mid: state.mid, collections: foldersByMid[state.mid], truncated: false }),
  }
  const config = { workspacePath, mode: 'live' }
  const account = createAccount({ config, store, bilibiliTransport: transport, now: () => new Date('2026-12-25T12:00:00.000Z') })

  const r1 = await account.syncFavorites({})
  assert.equal(r1.ok, true, JSON.stringify(r1.errors))
  assert.equal(store.getCollection('fav_11').local.ownerMid, 1001)

  state.mid = 2002
  state.uname = 'B'
  const r2 = await account.syncFavorites({})
  assert.equal(r2.ok, true, JSON.stringify(r2.errors))
  const aAfter = store.getCollection('fav_11')
  const bAfter = store.getCollection('fav_22')
  assert.ok(aAfter, 'A collection index still on disk after B sync')
  assert.equal(aAfter.local.ownerMid, 1001)
  assert.ok(!aAfter.local.archivedAt, 'A collection must NOT be archived by B complete sync')
  assert.equal(bAfter.local.ownerMid, 2002)

  // Watch collectionFilter hides the other account's folder from listFolders and preview.
  const sessions = { activeMid: () => 2002, isCollectionVisible: (row) => row.local?.ownerMid !== 1001 }
  const orchestrator = { run: async () => ({ ok: true, written: [] }) }
  const watch = createWatch({ store, account, orchestrator, paths: store.paths, collectionFilter: (row) => sessions.isCollectionVisible(row), setTimeout: () => null, clearTimeout: () => {} })
  const listing = await watch.listFolders({ refresh: false })
  assert.equal(listing.ok, true)
  assert.deepEqual(listing.folders.map((f) => f.sourceId), ['22'])
  const preview = await watch.preview({ manual: false })
  assert.equal(preview.ok, true)
  assert.ok(preview.folders.every((f) => String(f.sourceId) !== '11'))
})

test('reconcileFolderWorkspaces unregisters non-active folder rows, keeps directories on disk, and reattaches sessions on switch back', async (t) => {
  const workspacePath = tempDir(t)
  const dataRoot = path.join(workspacePath, '知库')
  const favoritesDir = path.join(dataRoot, '收藏夹')
  const favA = path.join(favoritesDir, 'fav_11')
  const favB = path.join(favoritesDir, 'fav_22')
  fs.mkdirSync(favA, { recursive: true })
  fs.mkdirSync(favB, { recursive: true })

  let seq = 0
  const rows = new Map()
  const byPath = new Map()
  const registry = {
    list: () => [...rows.values()],
    async create(p, title) {
      const resolved = path.resolve(p)
      if (byPath.has(resolved)) return byPath.get(resolved)
      const id = 'ws_' + ++seq
      const record = { id, path: resolved, title, sessionIds: [], attached: [] }
      const entity = {
        ...record,
        async attachSession(sid) { if (!entity.sessionIds.includes(sid)) entity.sessionIds.push(sid); entity.attached.push(sid) },
      }
      rows.set(id, entity)
      byPath.set(resolved, entity)
      return entity
    },
    async delete(id) { const r = rows.get(id); if (r) byPath.delete(path.resolve(r.path)); rows.delete(id) },
  }
  const paths = { dataRoot, sourceRoot: path.join(dataRoot, 'B站笔记'), favoritesDir }
  const sessionCache = new Map()

  const init = await reconcileFolderWorkspaces(registry, paths, null, null, sessionCache)
  assert.ok(init.some((r) => r.path === favA) && init.some((r) => r.path === favB))
  const entityA = byPath.get(path.resolve(favA))
  entityA.sessionIds.push('sess_a1')
  entityA.sessionIds.push('sess_a2')

  // Switch to B: only B's collection dir allowed. A workspace row unregistered, A folder kept on disk.
  const switchB = await reconcileFolderWorkspaces(registry, paths, new Set([path.resolve(favB)]), null, sessionCache)
  assert.equal(switchB.filter((r) => r.kind === 'collection').length, 1)
  assert.equal(switchB.find((r) => r.kind === 'collection').path, favB)
  assert.equal(byPath.has(path.resolve(favA)), false)
  assert.equal(fs.existsSync(favA), true, 'folder A on disk is never deleted')

  // Switch back to A: A recreated and prior sessions re-attached via attachSession.
  await reconcileFolderWorkspaces(registry, paths, new Set([path.resolve(favA)]), null, sessionCache)
  const recreatedA = byPath.get(path.resolve(favA))
  assert.deepEqual(recreatedA.sessionIds.sort(), ['sess_a1', 'sess_a2'])
  assert.equal(byPath.has(path.resolve(favB)), false)
})

function mockResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v },
    getHeader(k) { return this.headers[String(k).toLowerCase()] },
    end(v) { if (v !== undefined && v !== null) chunks.push(Buffer.isBuffer(v) ? v : Buffer.from(String(v))); this.bodyText = Buffer.concat(chunks).toString('utf8'); this.writableEnded = true },
  }
}

async function invokeHttp(handler, action, payload = {}) {
  const req = new Readable({ read() {} })
  req.method = 'POST'
  req.url = API_PATH
  req.headers = { 'content-type': 'application/json', origin: ORIGIN }
  req.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8'))
  req.push(null)
  const res = mockResponse()
  try { await handler(req, res) } finally { req.destroy() }
  return { status: res.statusCode, body: res.bodyText ? JSON.parse(res.bodyText) : null }
}

test('HTTP account routes dispatch list/switch/logout/remove with allowlist, validation and scoped bootstrap collections', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, workspaceTitle: '知库' }
  const paths = { ...resolvePathsFor(config), accountProfilesFile: path.join(workspacePath, 'account-profiles.json') }
  fs.mkdirSync(paths.collectionsDir, { recursive: true })
  const mk = (id, sourceId, ownerMid, title) => ({
    schemaVersion: 1, id, source: 'bilibili', sourceId, title, kind: 'favorite',
    entries: [], fetchedAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z',
    local: { dirName: id, ...(ownerMid ? { ownerMid } : {}) },
  })
  fs.writeFileSync(path.join(paths.collectionsDir, 'fav_11.json'), JSON.stringify(mk('fav_11', 11, 1001, 'A夹')))
  fs.writeFileSync(path.join(paths.collectionsDir, 'fav_22.json'), JSON.stringify(mk('fav_22', 22, 2002, 'B夹')))

  const store = {
    paths,
    listCollections: () => [mk('fav_11', 11, 1001, 'A夹'), mk('fav_22', 22, 2002, 'B夹')],
    getCollection: (id) => (id === 'fav_11' ? mk('fav_11', 11, 1001, 'A夹') : id === 'fav_22' ? mk('fav_22', 22, 2002, 'B夹') : null),
    saveCollection: () => ({ ok: true }),
    listNotes: () => [],
  }
  let activeCookie = cookieFor(1001, 'a')
  const secrets = new Map([[accountCookieRef(1001), activeCookie], [accountCookieRef(2002), cookieFor(2002, 'b')]])
  const mockAccount = {
    authenticated: true,
    mid: 1001,
    getGates: () => ({ accountWrites: false }),
    status() { return { session: { authenticated: this.authenticated, mid: this.authenticated ? this.mid : null, uname: this.authenticated ? '用户' + this.mid : '' }, authorization: { active: false } } },
    async authStatus() {
      if (!activeCookie) { this.authenticated = false; this.mid = null }
      else { const m = Number(/DedeUserID=(\d+)/.exec(activeCookie)?.[1]); this.authenticated = true; this.mid = m }
      return { ok: this.authenticated, authenticated: this.authenticated, mid: this.mid, uname: this.mid ? '用户' + this.mid : '' }
    },
    async revokeWriteGrant() { return { ok: true, authorization: { active: false } } },
  }
  const accountSessions = createAccountSessions({
    file: paths.accountProfilesFile,
    activeRef: 'BILI_NOTES_BILI_COOKIE',
    account: mockAccount,
    setActiveCookie: async (raw) => { activeCookie = raw; return { ok: true } },
    clearActiveCookie: async () => { activeCookie = ''; return { ok: true, cleared: true } },
    getSecret: async (ref) => secrets.get(ref) || '',
    setSecret: async (ref, v) => { secrets.set(ref, v) },
    deleteSecret: async (ref) => { secrets.delete(ref) },
    describeSecret: async (ref) => ({ configured: secrets.has(ref) }),
  })
  accountSessions.adoptCurrentLogin({ mid: 1001, uname: '用户1001' })
  // Seed profile B metadata via switch to B and back to A.
  await accountSessions.switchAccount({ mid: 2002 })
  await accountSessions.switchAccount({ mid: 1001 })

  const orchestrator = { mode: 'live', status: () => ({}) }
  const handler = createApiHandler({
    store,
    orchestrator,
    account: mockAccount,
    paths,
    config,
    state: { workspace: { path: paths.dataRoot, title: '知库' } },
    webServer: { getOrigin: () => ORIGIN },
    credentials: {
      ref: 'BILI_NOTES_BILI_COOKIE',
      available: true,
      methods: { resolve: true, set: true, unset: true },
      setCookie: async (v) => { activeCookie = v; return { ok: true } },
      clearCookie: async () => { activeCookie = ''; return { ok: true, cleared: true } },
      resolveCookie: async () => ({ state: 'configured', value: activeCookie, source: 'credentials' }),
    },
    accountSessions,
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
  })

  const listed = await invokeHttp(handler, 'list_accounts', {})
  assert.equal(listed.body.ok, true, JSON.stringify(listed.body))
  assert.equal(listed.body.data.accounts.length, 2)
  assert.ok(!JSON.stringify(listed.body).includes('SESSDATA'))

  const switched = await invokeHttp(handler, 'switch_account', { mid: 2002 })
  assert.equal(switched.body.ok, true, JSON.stringify(switched.body))
  assert.equal(switched.body.data.mid, 2002)
  assert.equal(activeCookie, cookieFor(2002, 'b'))
  const boot = await invokeHttp(handler, 'bootstrap', {})
  assert.equal(boot.body.ok, true, JSON.stringify(boot.body))
  assert.deepEqual(boot.body.data.collections.map((c) => c.id), ['fav_22'])
  assert.equal(boot.body.data.activeAccountMid, 2002)
  assert.deepEqual(boot.body.data.sources[0].collections.map((c) => c.id), ['fav_22'])

  const badRemove = await invokeHttp(handler, 'remove_account', {})
  assert.equal(badRemove.body.ok, false)
  assert.equal(badRemove.body.error?.code, 'INVALID_ACCOUNT_MID')

  const removed = await invokeHttp(handler, 'remove_account', { mid: 2002 })
  assert.equal(removed.body.ok, true, JSON.stringify(removed.body))
  assert.equal(activeCookie, '')
  assert.equal(removed.body.data.accounts.length, 1)
  assert.equal(removed.body.data.accounts[0].mid, 1001)
  assert.equal(removed.body.data.accounts[0].hasCookie, true)
})

function resolvePathsFor(config) {
  const sourceRoot = config.workspacePath
  return {
    dataRoot: sourceRoot,
    sourceRoot,
    localDir: path.join(sourceRoot, 'local'),
    collectionsDir: path.join(sourceRoot, 'collections'),
    favoritesDir: path.join(sourceRoot, '收藏夹'),
    notesDir: path.join(sourceRoot, 'notes'),
    tasksFile: path.join(sourceRoot, 'local', 'tasks.json'),
    accountFile: path.join(sourceRoot, 'local', 'account.json'),
    kbFile: path.join(sourceRoot, 'kb.json'),
  }
}
