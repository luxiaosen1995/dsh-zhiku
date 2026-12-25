/**
 * Security and host-boundary regressions for dsh-bili-notes.
 *
 * Covers the T1 fixes:
 *   HOST-01 queue re-checks the live gate/breaker before a write is sent
 *   HOST-02 credentials resolve per operation; clear tells the truth
 *   HOST-03 transport refusals keep their code/message/requestSent
 *   HOST-04 gate persistence and account auth state stay honest
 *   HOST-05 favourite sync/organize are mutually exclusive
 *   SEC-02 heavy tools fail closed when the host cannot verify a directory
 *   ACCT-01 organize apply is bound to a plan id and HTTP never trusts a snapshot
 *   DATA-02 bootstrap reports an incomplete collection list
 *
 * Run from the workspace root:
 *   node --test plugin/tests/host-security.test.mjs
 *
 * No network and no real credentials: every account path uses a synthetic
 * transport/fetch and every credential is a fake string.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import { apply } from '../index.js'
import { createAccount, favoriteOrganizePlanId } from '../src/account.js'
import { createGatekeeper } from '../src/gates.js'
import { API_PATH, createApiHandler } from '../src/http.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { resolvePaths } from '../src/paths.js'
import {
  SCOPED_TOOL_NAMES,
  isWithinWorkspace,
  registerTools,
} from '../src/tools.js'
import { BILI_ACCOUNT_ENDPOINTS } from '../src/bili-account.js'

const ORIGIN = 'http://127.0.0.1:17310'
const fixedNow = () => new Date('2026-12-10T05:00:00.000Z')
const SECRET = 'sessdata-host-security-4a1'
const COOKIE = `SESSDATA=${SECRET}; bili_jct=csrf-host-security-9b2`
const BVID = 'BV1cZWu6ZENJ'
const PATHS = Object.freeze({
  nav: new URL(BILI_ACCOUNT_ENDPOINTS.nav).pathname,
  resourceList: new URL(BILI_ACCOUNT_ENDPOINTS.resourceList).pathname,
  deal: new URL(BILI_ACCOUNT_ENDPOINTS.resourceDeal).pathname,
})

const SNAPSHOT = Object.freeze({
  ok: true,
  mid: 9007199,
  truncated: false,
  collections: [
    {
      sourceId: 111,
      title: '辣子鸡收藏夹',
      mediaCount: 2,
      entries: [
        { bvid: BVID, aid: 123456, title: '辣子鸡教程' },
        { bvid: 'BV1Gx411c7hQ', aid: 8047632, title: '另一条' },
      ],
    },
    {
      sourceId: 222,
      title: '教程收藏夹',
      mediaCount: 1,
      entries: [{ bvid: BVID, aid: 123456, title: '辣子鸡教程' }],
    },
  ],
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-security-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function createMockResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value
    },
    getHeader(name) {
      return this.headers[String(name).toLowerCase()]
    },
    end(value) {
      if (value !== undefined && value !== null) {
        chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)))
      }
      this.bodyText = Buffer.concat(chunks).toString('utf8')
      this.writableEnded = true
    },
  }
}

async function invoke(handler, { method = 'POST', headers = {}, body = '' } = {}) {
  const request = new Readable({ read() {} })
  request.method = method
  request.url = API_PATH
  request.headers = {
    'content-type': 'application/json',
    origin: ORIGIN,
    ...headers,
  }
  request.push(Buffer.from(body, 'utf8'))
  request.push(null)
  const response = createMockResponse()
  try {
    await handler(request, response)
  } finally {
    request.destroy()
  }
  let parsed = null
  try {
    parsed = response.bodyText ? JSON.parse(response.bodyText) : null
  } catch {
    parsed = null
  }
  return { status: response.statusCode, headers: response.headers, body: parsed }
}

function invokeAction(handler, action, payload = {}) {
  return invoke(handler, { body: JSON.stringify({ action, payload }) })
}

function jsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
  }
}

function createFakeFetch(routes) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url))
    const call = {
      url: String(url),
      pathname: target.pathname,
      method: options.method ?? 'GET',
      headers: { ...(options.headers ?? {}) },
      body: typeof options.body === 'string' ? options.body : null,
    }
    calls.push(call)
    for (const route of routes) {
      if (route.pathname !== target.pathname) continue
      if (typeof route.match === 'function' && !route.match(target, options)) continue
      const response =
        typeof route.respond === 'function' ? route.respond(target, options, calls) : route.respond
      if (response instanceof Error) throw response
      return response
    }
    return jsonResponse(404, { code: -404, message: 'no fake route' })
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function assertNoSecrets(value, label = 'result') {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.equal(text.includes(SECRET), false, `${label} leaked the cookie value`)
  assert.equal(text.includes('SESSDATA='), false, `${label} echoed a cookie`)
  assert.equal(text.includes('csrf-host-security-9b2'), false, `${label} leaked csrf`)
}

function makeAccount(t, options = {}) {
  const workspacePath = options.workspacePath ?? tempDir(t)
  const config = {
    workspacePath,
    accountWrites: options.accountWrites !== false,
    ...(options.config ?? {}),
  }
  const paths = resolvePaths(config)
  const store = options.store ?? null
  const account = createAccount({
    paths,
    config,
    ...(store ? { store } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.biliTransport
      ? { bilibiliTransport: options.biliTransport }
      : options.bilibiliTransport
        ? { bilibiliTransport: options.bilibiliTransport }
        : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.getCookie ? { getCookie: options.getCookie } : {}),
    ...(options.resolveCookie ? { resolveCookie: options.resolveCookie } : {}),
    ...(options.auth ? { auth: options.auth } : {}),
    now: fixedNow,
    sleep: options.sleep ?? (async () => {}),
    random: () => 0,
  })
  return { workspacePath, config, paths, account }
}

function authOk(mid = 42, uname = '测试账号') {
  return { ok: true, authenticated: true, mid, uname, requestSent: true }
}

function authProvider(mid = 42) {
  return () => ({ authenticated: true, mid })
}

/** Complete the persisted two-step backend write grant. */
async function activateWriteGrant(account, mid = 42) {
  const begun = await account.beginWriteGrant({ mid })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const confirmed = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(account.getGates().accountWrites, true)
  return confirmed
}

/** Fail any real fetch attempted while an index-level test is running. */
function blockNetwork(t) {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    throw new Error('network is blocked in host-security tests')
  }
  t.after(() => {
    globalThis.fetch = original
  })
  return () => calls
}

function makeHandlerFor(t, account, { config = {}, credentials, store, depsProbe, workspacePath } = {}) {
  const actualWorkspace = workspacePath ?? tempDir(t)
  const settings = { workspacePath: actualWorkspace, mode: 'demo', accountWrites: false, ...config }
  const paths = resolvePaths(settings)
  const actualStore = store ?? createStore({ workspacePath: actualWorkspace, now: fixedNow })
  const orchestrator = createOrchestrator({ store: actualStore, config: settings, now: fixedNow })
  const handler = createApiHandler({
    store: actualStore,
    orchestrator,
    account,
    paths,
    config: settings,
    state: {
      scopeUnverified: false,
      http: 'registered',
      workspace: { path: paths.dataRoot, title: 'B站笔记', registered: true },
    },
    webServer: { getOrigin: () => ORIGIN },
    depsProbe:
      depsProbe ??
      (async () => ({ ok: true, checkedAt: '2026-12-10T05:00:00.000Z', deps: {}, missing: [] })),
    ...(credentials ? { credentials } : {}),
    now: fixedNow,
  })
  return { handler, paths, store: actualStore, config: settings }
}

function makeScopeContext({ services = new Map(), enableInject = true } = {}) {
  const registrations = []
  const listeners = new Map()
  let lateBinding = null
  const ctx = {
    get(name) {
      return services.get(name)
    },
    on(event, listener) {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => {
        const current = listeners.get(event) ?? []
        listeners.set(event, current.filter((row) => row !== listener))
      }
    },
    tools: {
      register(definition) {
        const row = { definition, disposed: false }
        registrations.push(row)
        return () => {
          row.disposed = true
        }
      },
    },
    logger: { info() {}, warn() {} },
  }
  if (enableInject) {
    ctx.inject = (_names, callback) => {
      lateBinding = callback
      return () => {
        lateBinding = null
      }
    }
  }
  function emit(event, payload) {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
  }
  return {
    ctx,
    registrations,
    listeners,
    emit,
    lateBind() {
      if (lateBinding) lateBinding()
    },
    activeNames() {
      return registrations
        .filter((row) => !row.disposed)
        .map((row) => row.definition.name)
        .sort()
    },
  }
}

function scopeTools(scope, workspaceRoot) {
  return registerTools(scope.ctx, {
    orchestrator: {
      mode: 'demo',
      run: async () => ({ ok: true }),
      kbSearch: () => ({ ok: true, hits: [] }),
      status: () => ({ ok: true, mode: 'demo', dataFallback: false, lastTask: null }),
    },
    account: { status: () => ({ gates: {}, actions: [] }) },
    store: {},
    config: {},
    state: {},
    workspaceRoot,
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
  })
}

function fakeAgentAt(cwd, { restrictable = true } = {}) {
  const restrictions = []
  const released = []
  const agent = {
    session: { id: `agent_${Math.random().toString(36).slice(2, 8)}`, cwd },
  }
  if (restrictable) {
    agent.ctx = {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          return () => {
            released.push(filter)
          }
        },
      },
    }
  }
  return { agent, restrictions, released }
}

// ---------------------------------------------------------------------------
// HOST-01: the queue re-reads the live gate and breaker
// ---------------------------------------------------------------------------

test('HOST-01: a queued write cannot pass a 429 opened by the previous item', async (t) => {
  let calls = 0
  const { account, paths } = makeAccount(t, {
    transport: async () => {
      calls += 1
      return calls === 1 ? { status: 429 } : { status: 200, data: { code: 0 } }
    },
  })
  await activateWriteGrant(account, 42)

  const [first, second] = await Promise.all([
    account.writeAction({ action: 'fav-add', object: { bvid: BVID, aid: 123456, folderId: 222 } }),
    account.writeAction({ action: 'fav-add', object: { bvid: BVID, aid: 123456, folderId: 222 } }),
  ])
  assert.equal(first.code, 'HTTP_429')
  assert.equal(first.requestSent, true)
  assert.equal(second.ok, false)
  assert.equal(second.code, 'CIRCUIT_OPEN')
  assert.equal(second.requestSent, false)
  assert.equal(calls, 1, 'the second item must not reach the transport')

  const journal = JSON.parse(
    fs.readFileSync(path.join(paths.localDir, 'write-journal.json'), 'utf8'),
  )
  assert.equal(journal.entries.length, 2)
  const sent = journal.entries.find((entry) => entry.requestSent === true)
  const cancelled = journal.entries.find((entry) => entry.requestSent === false)
  assert.equal(sent.outcome, 'HTTP_429')
  assert.equal(cancelled.outcome, 'CIRCUIT_OPEN')
})

test('HOST-01: closing the gate during the jitter cancels the queued write', async (t) => {
  let releaseSleep = null
  let transportCalls = 0
  const { account, paths } = makeAccount(t, {
    transport: async () => {
      transportCalls += 1
      return { status: 200 }
    },
    sleep: () =>
      new Promise((resolve) => {
        releaseSleep = resolve
    }),
  })
  await activateWriteGrant(account, 42)

  const pending = account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID, aid: 123456, folderId: 222 },
    confirm: [true, true],
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(typeof releaseSleep, 'function', 'the write must be sleeping in the jitter')
  account.setGate('accountWrites', false)
  releaseSleep()

  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTHORIZATION_REVOKED')
  assert.equal(result.requestSent, false)
  assert.equal(transportCalls, 0)
  const gateJournal = JSON.parse(
    fs.readFileSync(path.join(paths.localDir, 'write-journal.json'), 'utf8'),
  )
  assert.equal(gateJournal.entries.length, 1)
  assert.equal(gateJournal.entries[0].outcome, 'AUTHORIZATION_REVOKED')
  assert.equal(gateJournal.entries[0].requestSent, false)
  const accountJournal = fs
    .readFileSync(paths.accountJournalFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(accountJournal.some((entry) => entry.phase === 'intent'), false)
  assert.ok(accountJournal.length > 0)
  assert.ok(accountJournal.every((entry) => entry.requestSent === false))
})

test('HOST-01: an unsupported action is refused before the jitter', async (t) => {
  const sleeps = []
  const fetchImpl = createFakeFetch([])
  const { account } = makeAccount(t, {
    fetchImpl,
    getCookie: () => COOKIE,
    auth: authProvider(42),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds)
    },
  })
  await activateWriteGrant(account, 42)
  const result = await account.writeAction({
    action: 'follow-all',
    object: { mid: '12345' },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ACTION_NOT_ALLOWED')
  assert.equal(result.requestSent, false)
  assert.deepEqual(result.allowedActions, [
    'fav-add',
    'fav-remove',
    'folder-create',
    'folder-rename',
    'folder-delete',
    'follow',
    'unfollow',
    'group-create',
    'group-rename',
    'group-delete',
    'group-move',
    'toview-add',
    'toview-remove',
  ])
  assert.deepEqual(sleeps, [])
  assert.equal(fetchImpl.calls.length, 0)
})

// ---------------------------------------------------------------------------
// HOST-02: credentials resolve per operation
// ---------------------------------------------------------------------------

test('HOST-02: account operations await a deferred credential resolve', async (t) => {
  let release = null
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const fetchImpl = createFakeFetch([
    {
      pathname: PATHS.nav,
      respond: () => jsonResponse(200, { code: 0, data: { isLogin: true, mid: 42, uname: '测试' } }),
    },
  ])
  let resolves = 0
  const { account } = makeAccount(t, {
    fetchImpl,
    resolveCookie: () => {
      resolves += 1
      return gate
    },
  })

  let settled = false
  const pending = account.authStatus().then((value) => {
    settled = true
    return value
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(settled, false, 'auth_status must wait for the credential resolve')
  assert.equal(fetchImpl.calls.length, 0)

  release({ state: 'configured', value: COOKIE, source: 'credentials' })
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.authenticated, true)
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].headers.Cookie, COOKIE)
  assert.equal(resolves, 1, 'one resolve per operation')
})

test('HOST-02: a rotated credential is used by the next operation', async (t) => {
  const seen = []
  let current = `SESSDATA=first-secret; bili_jct=first-csrf`
  const fetchImpl = createFakeFetch([
    {
      pathname: PATHS.nav,
      respond: () => jsonResponse(200, { code: 0, data: { isLogin: true, mid: 42, uname: '测试' } }),
    },
  ])
  const { account } = makeAccount(t, {
    fetchImpl,
    resolveCookie: async () => {
      seen.push(current)
      return { state: 'configured', value: current, source: 'credentials' }
    },
  })
  await account.authStatus()
  current = `SESSDATA=second-secret; bili_jct=second-csrf`
  await account.authStatus()

  assert.deepEqual(seen, [
    'SESSDATA=first-secret; bili_jct=first-csrf',
    'SESSDATA=second-secret; bili_jct=second-csrf',
  ])
  assert.equal(fetchImpl.calls[0].headers.Cookie, 'SESSDATA=first-secret; bili_jct=first-csrf')
  assert.equal(fetchImpl.calls[1].headers.Cookie, 'SESSDATA=second-secret; bili_jct=second-csrf')
})

test('HOST-02: an empty resolved credential never falls back to the environment', async (t) => {
  const networkCalls = blockNetwork(t)
  const previous = process.env.BILI_NOTES_BILI_COOKIE
  process.env.BILI_NOTES_BILI_COOKIE = `SESSDATA=${SECRET}; bili_jct=env-csrf`
  t.after(() => {
    if (previous === undefined) delete process.env.BILI_NOTES_BILI_COOKIE
    else process.env.BILI_NOTES_BILI_COOKIE = previous
  })

  const fetchImpl = createFakeFetch([
    {
      pathname: PATHS.nav,
      respond: () => jsonResponse(200, { code: 0, data: { isLogin: true, mid: 42, uname: '测试' } }),
    },
  ])
  const { account } = makeAccount(t, {
    fetchImpl,
    resolveCookie: async () => ({ state: 'empty', value: '', source: 'credentials' }),
  })
  const status = await account.authStatus()
  assert.equal(status.ok, false)
  assert.equal(status.code, 'AUTH_REQUIRED')
  assert.equal(status.requestSent, false)
  assert.equal(
    fetchImpl.calls.length,
    0,
    'the environment cookie must not be used while the host service is mounted',
  )
  assertNoSecrets(status)
  assert.equal(networkCalls(), 0)
})

test('HOST-02: env-only clear refuses while the variable still holds a cookie', async (t) => {
  const networkCalls = blockNetwork(t)
  const previous = process.env.BILI_NOTES_BILI_COOKIE
  process.env.BILI_NOTES_BILI_COOKIE = `SESSDATA=${SECRET}; bili_jct=env-csrf`
  t.after(() => {
    if (previous === undefined) delete process.env.BILI_NOTES_BILI_COOKIE
    else process.env.BILI_NOTES_BILI_COOKIE = previous
  })

  const workspacePath = tempDir(t)
  const routes = []
  const services = new Map()
  services.set('workingDirectory', { get: () => workspacePath })
  services.set('agents', { list: () => [] })
  services.set('webServer', { getOrigin: () => ORIGIN, register: (route) => routes.push(route) })
  services.set('workspaceRegistry', {
    list: () => [],
    delete: async () => {},
    create: async (target, title) => ({ id: 'ws_test', path: target, title }),
  })
  const ctx = {
    get: (name) => services.get(name),
    inject: (names, callback) => {
      callback(ctx)
      return () => {}
    },
    on: () => () => {},
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    effect: () => () => {},
  }
  await apply(ctx, { workspacePath, demoFallback: true })
  const handler = routes[0].handler

  const still = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(still.body.ok, false)
  assert.equal(still.body.error.code, 'COOKIE_STILL_CONFIGURED')
  assertNoSecrets(still.body, 'env clear response')

  delete process.env.BILI_NOTES_BILI_COOKIE
  const cleared = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.data.cleared, true)
  assertNoSecrets(cleared.body, 'env clear response')
  assert.equal(networkCalls(), 0)
})

test('HOST-02: clearing waits for unset and refuses while a source still holds a cookie', async (t) => {
  const networkCalls = blockNetwork(t)
  const previous = process.env.BILI_NOTES_BILI_COOKIE
  delete process.env.BILI_NOTES_BILI_COOKIE
  t.after(() => {
    if (previous === undefined) delete process.env.BILI_NOTES_BILI_COOKIE
    else process.env.BILI_NOTES_BILI_COOKIE = previous
  })
  const workspacePath = tempDir(t)
  const routes = []
  let hostValue = COOKIE
  let unsetCalls = 0
  const services = new Map()
  services.set('workingDirectory', { get: () => workspacePath })
  services.set('agents', { list: () => [] })
  services.set('webServer', { getOrigin: () => ORIGIN, register: (route) => routes.push(route) })
  services.set('workspaceRegistry', {
    list: () => [],
    delete: async () => {},
    create: async (target, title) => ({ id: 'ws_test', path: target, title }),
  })
  services.set('credentials', {
    resolve: async () => (hostValue ? { value: hostValue } : null),
    set: async (_ref, value) => {
      hostValue = value
    },
    unset: async () => {
      unsetCalls += 1
    },
  })
  const ctx = {
    get: (name) => services.get(name),
    inject: (names, callback) => {
      callback(ctx)
      return () => {}
    },
    on: () => () => {},
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    effect: () => () => {},
  }
  await apply(ctx, { workspacePath, demoFallback: true })
  const handler = routes[0].handler

  // unset succeeded but the source still returns a value: do not claim cleared.
  const still = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(unsetCalls, 1)
  assert.equal(still.body.ok, false)
  assert.equal(still.body.error.code, 'COOKIE_STILL_CONFIGURED')
  assertNoSecrets(still.body, 'clear response')

  hostValue = ''
  const ok = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(unsetCalls, 2)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.data.cleared, true)
  assertNoSecrets(ok.body, 'clear response')
  assert.equal(networkCalls(), 0)
})

test('HOST-02: a failing unset is reported, never reported as cleared', async (t) => {
  const networkCalls = blockNetwork(t)
  const workspacePath = tempDir(t)
  const routes = []
  const services = new Map()
  services.set('workingDirectory', { get: () => workspacePath })
  services.set('agents', { list: () => [] })
  services.set('webServer', { getOrigin: () => ORIGIN, register: (route) => routes.push(route) })
  services.set('workspaceRegistry', {
    list: () => [],
    delete: async () => {},
    create: async (target, title) => ({ id: 'ws_test', path: target, title }),
  })
  services.set('credentials', {
    resolve: async () => ({ value: COOKIE }),
    set: async () => {},
    unset: async () => {
      const failure = new Error('host unset failed')
      failure.code = 'HOST_UNSET_FAILED'
      throw failure
    },
  })
  const ctx = {
    get: (name) => services.get(name),
    inject: (names, callback) => {
      callback(ctx)
      return () => {}
    },
    on: () => () => {},
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    effect: () => () => {},
  }
  await apply(ctx, { workspacePath, demoFallback: true })
  const handler = routes[0].handler

  const cleared = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(cleared.body.ok, false)
  assert.equal(cleared.body.error.code, 'HOST_UNSET_FAILED')
  assertNoSecrets(cleared.body, 'clear response')
  assert.equal(networkCalls(), 0)
})

test('HOST-02: credentialAvailable follows host methods even without a reader', async (t) => {
  const networkCalls = blockNetwork(t)
  const workspacePath = tempDir(t)
  const routes = []
  const services = new Map()
  services.set('workingDirectory', { get: () => workspacePath })
  services.set('agents', { list: () => [] })
  services.set('webServer', { getOrigin: () => ORIGIN, register: (route) => routes.push(route) })
  services.set('workspaceRegistry', {
    list: () => [],
    delete: async () => {},
    create: async (target, title) => ({ id: 'ws_test', path: target, title }),
  })
  // Write methods exist but reading does not: availability is true, state is not
  // reported as authenticated or as a clean logout.
  services.set('credentials', { set: async () => {}, unset: async () => {} })
  const ctx = {
    get: (name) => services.get(name),
    inject: (names, callback) => {
      callback(ctx)
      return () => {}
    },
    on: () => () => {},
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    effect: () => () => {},
  }
  await apply(ctx, { workspacePath, demoFallback: true })
  const handler = routes[0].handler

  const status = await invokeAction(handler, 'account_status')
  assert.equal(status.body.data.credentialAvailable, true)
  assert.equal(status.body.data.state, 'unavailable')
  assert.equal(status.body.data.authenticated, false)

  const cleared = await invokeAction(handler, 'clear_bili_cookie')
  assert.equal(cleared.body.ok, false)
  assert.equal(cleared.body.error.code, 'CREDENTIAL_RESOLVE_UNAVAILABLE')
  assert.equal(networkCalls(), 0)
})

// ---------------------------------------------------------------------------
// HOST-03: transport refusals keep their real semantics
// ---------------------------------------------------------------------------

test('HOST-03: a missing cookie is AUTH_REQUIRED with requestSent:false and no fetch', async (t) => {
  const fetchImpl = createFakeFetch([
    { pathname: PATHS.deal, respond: () => jsonResponse(200, { code: 0 }) },
  ])
  const { account, paths } = makeAccount(t, {
    fetchImpl,
    getCookie: () => '',
    auth: authProvider(42),
  })
  await activateWriteGrant(account, 42)
  const result = await account.writeAction({
    action: 'fav-add',
    object: { aid: 123456, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTH_REQUIRED')
  assert.equal(result.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(result.journal.requestSent, false)
  const journal = JSON.parse(
    fs.readFileSync(path.join(paths.localDir, 'write-journal.json'), 'utf8'),
  )
  assert.equal(journal.entries[0].requestSent, false)
})

test('HOST-03: a missing aid is INVALID_AID without inventing a sent request', async (t) => {
  const fetchImpl = createFakeFetch([
    { pathname: PATHS.deal, respond: () => jsonResponse(200, { code: 0 }) },
  ])
  const { account } = makeAccount(t, {
    fetchImpl,
    getCookie: () => COOKIE,
    auth: authProvider(42),
  })
  await activateWriteGrant(account, 42)
  const result = await account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'INVALID_AID')
  assert.equal(result.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
})

test('HOST-03: API -101 and -111 keep their code, apiCode and message', async (t) => {
  for (const [code, expected] of [
    [-101, 'AUTH_REQUIRED'],
    [-111, 'CSRF_INVALID'],
  ]) {
    const fetchImpl = createFakeFetch([
      {
        pathname: PATHS.deal,
        respond: () => jsonResponse(200, { code, message: '业务拒绝' }),
      },
    ])
    const { account } = makeAccount(t, {
      fetchImpl,
      getCookie: () => COOKIE,
      auth: authProvider(42),
    })
    await activateWriteGrant(account, 42)
    const result = await account.writeAction({
      action: 'fav-remove',
      object: { aid: 123456, folderId: 222 },
      confirm: [true, true],
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, expected)
    assert.equal(result.apiCode, code)
    assert.equal(result.requestSent, true)
    assert.equal(typeof result.message, 'string')
    assertNoSecrets(result, `${code} result`)
  }
})

test('HOST-03: a thrown transport reports requestSent unknown, not true', async (t) => {
  const { account, paths } = makeAccount(t, {
    transport: async () => {
      throw new Error('socket closed')
    },
  })
  await activateWriteGrant(account, 42)
  const result = await account.writeAction({
    action: 'follow',
    object: { mid: '12345' },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TRANSPORT_ERROR')
  assert.equal(result.requestSent, 'unknown')
  assert.equal(result.status, 'unknown')
  assert.equal(result.outcome, 'unknown')
  assert.equal(result.journal.requestSent, 'unknown')
  const journal = JSON.parse(
    fs.readFileSync(path.join(paths.localDir, 'write-journal.json'), 'utf8'),
  )
  assert.equal(journal.entries[0].requestSent, 'unknown')
})

test('HOST-03: gatekeeper passthrough keeps a structured refusal verbatim', async () => {
  const calls = []
  const gatekeeper = createGatekeeper({
    transport: async (call) => {
      calls.push(call)
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        message: '未配置 cookie',
        requestSent: false,
        retried: false,
      }
    },
    sleep: async () => {},
    random: () => 0,
    now: () => Date.parse('2026-12-10T00:00:00.000Z'),
  })
  const begun = await gatekeeper.beginGrant({ mid: 42 })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const confirmed = await gatekeeper.confirmGrant({ challengeId: begun.challengeId, mid: 42 })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  const result = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: { bvid: BVID },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTH_REQUIRED')
  assert.equal(result.message, '未配置 cookie')
  assert.equal(result.requestSent, false)
  assert.equal(result.outcomeUnknown, undefined)
  assert.equal(calls.length, 1)
})

// ---------------------------------------------------------------------------
// HOST-04: persistence and auth-state honesty
// ---------------------------------------------------------------------------

test('HOST-04: a failed gates write is GATE_PERSIST_FAILED and memory stays unchanged', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  fs.mkdirSync(paths.localDir, { recursive: true })
  // A directory at the target path makes the atomic rename fail on every OS.
  fs.mkdirSync(paths.gatesFile)
  const account = createAccount({ paths, config, now: fixedNow })

  assert.throws(
    () => account.setGate('noteMaking', false),
    (error) => error?.code === 'GATE_PERSIST_FAILED',
  )
  assert.equal(account.getGates().noteMaking, true)
  // Account writes cannot be switched on directly at all.
  assert.throws(
    () => account.setGate('accountWrites', true),
    (error) => error?.code === 'TWO_STEP_REQUIRED',
  )
  assert.equal(account.getGates().accountWrites, false)
  // The authoritative grant ledger cannot be written (a directory sits at its
  // path): the single-confirm enable fails closed, memory stays off and the
  // status explains the persistence failure instead of claiming it is open.
  const workspace2 = tempDir(t)
  const config2 = { workspacePath: workspace2, accountWrites: false }
  const paths2 = resolvePaths(config2)
  fs.mkdirSync(paths2.localDir, { recursive: true })
  fs.mkdirSync(paths2.writeGrantsFile)
  const account2 = createAccount({
    paths: paths2,
    config: config2,
    bilibiliTransport: { authStatus: async () => authOk() },
    now: fixedNow,
  })
  const failedGrant = await account2.enableWriteGrant({ requestId: 'persist-fail-1' })
  assert.equal(failedGrant.ok, false)
  assert.equal(failedGrant.code, 'GRANT_PERSIST_FAILED')
  assert.equal(account2.getGates().accountWrites, false)
  const afterFailure = await account2.getWriteGrantStatus()
  assert.equal(afterFailure.active, false)
  assert.equal(afterFailure.reason, 'persist_failed')
  assert.equal(afterFailure.persistence.ok, false)
  assert.equal(fs.statSync(paths2.writeGrantsFile).isDirectory(), true)
  assert.equal(fs.statSync(paths.gatesFile).isDirectory(), true)
})

test('HOST-04: account_status reports authenticated/expired/unknown honestly', async (t) => {
  let mode = 'ok'
  const bilibiliTransport = {
    authStatus: async () => {
      if (mode === 'ok') return authOk()
      if (mode === 'rate') {
        return { ok: false, code: 'HTTP_429', status: 429, requestSent: true, message: '限流' }
      }
      if (mode === 'expired') {
        return { ok: false, code: 'AUTH_REQUIRED', authenticated: false, requestSent: true }
      }
      if (mode === 'timeout') {
        return { ok: false, code: 'TIMEOUT', requestSent: 'unknown' }
      }
      if (mode === 'throw') throw new Error('network down')
      return { ok: false, code: 'AUTH_REQUIRED', authenticated: false, requestSent: false }
    },
  }
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const account = createAccount({ paths, config, bilibiliTransport, now: fixedNow })
  const { handler } = makeHandlerFor(t, account, { config: { accountWrites: false } })

  let response = await invokeAction(handler, 'account_status')
  assert.equal(response.body.data.state, 'authenticated')
  assert.equal(response.body.data.authenticated, true)
  assert.equal(response.body.data.auth.mid, 42)
  assert.equal(response.body.data.lastKnown.authenticated, true)

  mode = 'rate'
  response = await invokeAction(handler, 'account_status')
  assert.equal(response.body.data.state, 'unknown')
  assert.equal(response.body.data.authenticated, null)
  assert.equal(response.body.data.authError.code, 'HTTP_429')
  assert.equal(response.body.data.error.code, 'HTTP_429')
  assert.equal(response.body.data.lastKnown.authenticated, true)
  assert.equal(response.body.data.lastAuthenticated, true)
  assert.equal(response.body.data.lastSignedIn, true)
  assert.equal(response.body.data.auth.previous.authenticated, true)

  mode = 'expired'
  response = await invokeAction(handler, 'account_status')
  assert.equal(response.body.data.state, 'expired')
  assert.equal(response.body.data.authenticated, false)
  assert.equal(response.body.data.lastKnown.authenticated, false)

  mode = 'throw'
  response = await invokeAction(handler, 'account_status')
  assert.equal(response.body.data.state, 'unknown')
  assert.equal(response.body.data.authenticated, null)
  assert.equal(response.body.data.error.code, 'TRANSPORT_ERROR')

  mode = 'timeout'
  response = await invokeAction(handler, 'account_status')
  assert.equal(response.body.data.state, 'unknown')
  assert.equal(response.body.data.authenticated, null)
  assert.equal(response.body.data.authError.code, 'TIMEOUT')

  mode = 'no-cookie'
  response = await invokeAction(handler, 'account_status')
  assert.equal(response.body.data.state, 'unauthenticated')
  assert.equal(response.body.data.authenticated, false)
  assertNoSecrets(response.body, 'account_status response')
})

// ---------------------------------------------------------------------------
// HOST-05: one local writer for sync + organize
// ---------------------------------------------------------------------------

test('HOST-05: concurrent sync callers share one in-flight result and one transport read', async (t) => {
  let releaseRead = null
  let reads = 0
  let writes = 0
  const snapshot = { ok: true, mid: 9007199, truncated: false, collections: [], requestSent: true }
  const bilibiliTransport = {
    favRead: () => {
      reads += 1
      if (reads > 1) return Promise.resolve(snapshot)
      return new Promise((resolve) => {
        releaseRead = () => resolve(snapshot)
      })
    },
    write: async () => {
      writes += 1
      return { ok: true, code: 'OK', requestSent: true }
    },
  }
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: true }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const account = createAccount({ paths, config, store, bilibiliTransport, now: fixedNow })

  const syncing = account.syncFavorites()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(account.status().syncing, true)
  const secondSync = account.syncFavorites()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(reads, 1, 'joining callers must not issue another transport read')

  releaseRead()
  const [first, second] = await Promise.all([syncing, secondSync])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.shared, true)
  assert.equal(second.joined, true)
  assert.equal(reads, 1, 'two concurrent syncs read the transport once')
  assert.equal(writes, 0, 'sync itself never writes the account')
  assert.equal(account.status().syncing, false)
  const fresh = await account.syncFavorites()
  assert.equal(fresh.ok, true)
  assert.equal(reads, 2, 'the completed flight releases the slot for a later sync')
  // The lock is released after the operation, so the next dry run works.
  const preview = await account.organizeFavorites({ dryRun: true })
  assert.equal(preview.ok, true)
})

test('HOST-05: two concurrent applies cannot both plan a write', async (t) => {
  let releaseRead = null
  let reads = 0
  const bilibiliTransport = {
    favRead: () => {
      reads += 1
      return new Promise((resolve) => {
        releaseRead = () =>
          resolve({ ok: true, mid: 9007199, truncated: false, collections: [], requestSent: true })
      })
    },
    write: async () => ({ ok: true, code: 'OK', requestSent: true }),
  }
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: true }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const account = createAccount({ paths, config, store, bilibiliTransport, now: fixedNow })

  const first = account.organizeFavorites({ keep: 222 })
  await new Promise((resolve) => setImmediate(resolve))
  const syncWhileOrganizing = await account.syncFavorites()
  assert.equal(syncWhileOrganizing.ok, false)
  assert.equal(syncWhileOrganizing.code, 'ACCOUNT_BUSY')
  assert.equal(syncWhileOrganizing.requestSent, false)
  const second = await account.organizeFavorites({ keep: 222, planId: 'plan_x', dryRun: false, confirm: [true, true] })
  assert.equal(second.code, 'ACCOUNT_BUSY')
  assert.equal(reads, 1)
  releaseRead()
  assert.equal((await first).ok, true)
})

// ---------------------------------------------------------------------------
// SEC-02: tool scope fails closed
// ---------------------------------------------------------------------------

test('SEC-02: a failing directory lookup keeps an existing deny', (t) => {
  const dataRoot = path.join(tempDir(t), 'B站笔记')
  const outside = fakeAgentAt(path.join(path.dirname(dataRoot), 'outside'))
  let failGet = false
  const services = new Map()
  services.set('agents', { list: () => [outside.agent] })
  services.set('workingDirectory', {
    get: (session) => {
      if (failGet) throw new Error('session directory unavailable')
      return session.cwd
    },
  })
  const scope = makeScopeContext({ services, enableInject: false })
  const tools = scopeTools(scope, dataRoot)
  assert.equal(outside.restrictions.length, 1)

  failGet = true
  tools.applyAgentToolScope(outside.agent)
  assert.equal(outside.released.length, 0, 'a failed lookup must not lift the deny')
  assert.equal(outside.restrictions.length, 1)
  assert.equal(scope.ctx.get('agents') !== undefined, true)
})

test('SEC-02: a not-yet-bound host suspends scoped tools until services appear', (t) => {
  const dataRoot = path.join(tempDir(t), 'B站笔记')
  const services = new Map()
  const scope = makeScopeContext({ services })
  const tools = scopeTools(scope, dataRoot)
  assert.deepEqual(scope.activeNames(), [])

  const inside = fakeAgentAt(dataRoot)
  const outside = fakeAgentAt(path.join(path.dirname(dataRoot), 'outside'))
  services.set('agents', { list: () => [inside.agent, outside.agent] })
  services.set('workingDirectory', { get: (session) => session.cwd })
  scope.lateBind()

  assert.deepEqual(scope.activeNames(), [
    'bili_notes.account',
    'bili_notes.catalog',
    'bili_notes.conventions',
    'bili_notes.folders',
    'bili_notes.kb_search',
    'bili_notes.library',
    'bili_notes.poll',
    'bili_notes.rule',
    'bili_notes.run',
    'bili_notes.settings',
    'bili_notes.skills',
    'bili_notes.status',
    'bili_notes.templates',
    'bili_notes.transcript_lookup',
    'knowledge.sources',
  ])
  assert.equal(inside.restrictions.length, 0)
  assert.equal(outside.restrictions.length, 1)
  assert.deepEqual(outside.restrictions[0], { deny: [...SCOPED_TOOL_NAMES] })
  assert.equal(typeof tools.applyAgentToolScope, 'function')
})

test('SEC-02: an Agent scope without restrict() removes every plugin tool', (t) => {
  const dataRoot = path.join(tempDir(t), 'B站笔记')
  const unRestrictable = fakeAgentAt(path.join(path.dirname(dataRoot), 'outside'), {
    restrictable: false,
  })
  const services = new Map()
  services.set('agents', { list: () => [unRestrictable.agent] })
  services.set('workingDirectory', { get: (session) => session.cwd })
  const scope = makeScopeContext({ services, enableInject: false })
  scopeTools(scope, dataRoot)
  assert.deepEqual(scope.activeNames(), [])
})

test('SEC-02: disposing an Agent releases its deny; disposal lifts everything', (t) => {
  const dataRoot = path.join(tempDir(t), 'B站笔记')
  const outside = fakeAgentAt(path.join(path.dirname(dataRoot), 'outside'))
  const services = new Map()
  services.set('agents', { list: () => [outside.agent] })
  services.set('workingDirectory', { get: (session) => session.cwd })
  const scope = makeScopeContext({ services, enableInject: false })
  const tools = scopeTools(scope, dataRoot)
  assert.equal(outside.restrictions.length, 1)

  scope.emit('agent/disposed', { agent: outside.agent })
  assert.equal(outside.released.length, 1)

  const other = fakeAgentAt(path.join(path.dirname(dataRoot), 'other'))
  tools.applyAgentToolScope(other.agent)
  assert.equal(other.restrictions.length, 1)
  tools.dispose()
  assert.equal(other.released.length, 1)
})

test('SEC-02: POSIX paths keep case semantics while Windows folds case', () => {
  assert.equal(isWithinWorkspace('/data/B站笔记', '/data/B站笔记/notes', 'linux'), true)
  assert.equal(isWithinWorkspace('/data/B站笔记', '/data/b站笔记/notes', 'linux'), false)
  assert.equal(isWithinWorkspace('/data/B站笔记', '/data/b站笔记/notes', 'win32'), true)
  assert.equal(isWithinWorkspace('C:\\Data\\B站笔记', 'c:\\data\\b站笔记\\notes', 'win32'), true)
  assert.equal(isWithinWorkspace('', '/data/notes', 'linux'), false)
  assert.equal(isWithinWorkspace('/data/notes', '', 'linux'), false)
})

// ---------------------------------------------------------------------------
// ACCT-01: HTTP whitelist and plan-id binding
// ---------------------------------------------------------------------------

test('ACCT-01: HTTP organize_favorites rejects snapshots and strips unknown fields', async (t) => {
  const calls = []
  const fakeAccount = {
    getGates: () => ({ accountWrites: false }),
    status: () => ({
      authenticated: false,
      mode: 'live',
      gate: { accountWrites: false },
      gates: { accountWrites: false },
      actions: ['fav-add', 'fav-remove'],
      transportConfigured: true,
    }),
    authStatus: async () => ({ ok: false, code: 'AUTH_REQUIRED', authenticated: false, requestSent: false }),
    organizeFavorites: async (payload) => {
      calls.push(payload)
      return {
        ok: true,
        dryRun: payload.dryRun !== false,
        planId: 'plan_test',
        plan: { items: [], unresolved: [] },
        steps: [],
      }
    },
  }
  const { handler } = makeHandlerFor(t, fakeAccount)

  const snapshot = await invokeAction(handler, 'organize_favorites', {
    dryRun: false,
    keep: '222',
    confirm: [true, true],
    snapshot: { collections: [] },
  })
  assert.equal(snapshot.status, 400)
  assert.equal(snapshot.body.ok, false)
  assert.equal(snapshot.body.error.code, 'SNAPSHOT_NOT_ACCEPTED')
  assert.equal(calls.length, 0)

  const accepted = await invokeAction(handler, 'organize_favorites', {
    dryRun: true,
    policy: 'keep-one',
    keep: '222',
    targetByBvid: { [BVID]: '222' },
    confirm: [true, true],
    planId: 'plan_test',
    folderId: 111,
    mid: 9,
    extra: 'drop me',
  })
  assert.equal(accepted.body.ok, true)
  assert.deepEqual(calls[0], {
    dryRun: true,
    policy: 'keep-one',
    keep: '222',
    targetByBvid: { [BVID]: '222' },
    confirm: [true, true],
    planId: 'plan_test',
  })
})

test('ACCT-01: a stale plan surfaces PLAN_STALE through HTTP without a write', async (t) => {
  const fakeAccount = {
    getGates: () => ({ accountWrites: true }),
    status: () => ({
      authenticated: true,
      mode: 'live',
      gate: { accountWrites: true },
      gates: { accountWrites: true },
      actions: ['fav-add', 'fav-remove'],
      transportConfigured: true,
    }),
    authStatus: async () => authOk(),
    organizeFavorites: async () => ({
      ok: false,
      code: 'PLAN_STALE',
      message: '账户收藏夹在预览后发生了变化',
      requestSent: false,
      steps: [],
    }),
  }
  const { handler } = makeHandlerFor(t, fakeAccount)
  const response = await invokeAction(handler, 'organize_favorites', {
    dryRun: false,
    keep: '222',
    planId: 'plan_old',
    confirm: [true, true],
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, false)
  assert.equal(response.body.error.code, 'PLAN_STALE')
})

test('ACCT-01: plan ids are deterministic and account-bound', () => {
  const plan = {
    keepFolderId: 222,
    items: [
      {
        bvid: BVID,
        title: '辣子鸡教程',
        aid: 123456,
        keepFolderId: 222,
        folderIds: [111, 222],
        folderTitles: ['A', 'B'],
        addTo: null,
        removeFrom: [111],
      },
    ],
    unresolved: [],
    scanned: { folders: 2, entries: 3, duplicates: 1 },
  }
  const a = favoriteOrganizePlanId(plan, 9007199)
  const b = favoriteOrganizePlanId(plan, 9007199)
  const otherAccount = favoriteOrganizePlanId(plan, 42)
  assert.match(a, /^plan_[0-9a-f]{40}$/)
  assert.equal(a, b)
  assert.notEqual(a, otherAccount)
})

// ---------------------------------------------------------------------------
// DATA-02: partial favourite reads are visible
// ---------------------------------------------------------------------------

test('DATA-02: a corrupt collection file makes bootstrap incomplete without pretending empty', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  store.saveCollection({
    sourceId: 111,
    title: '正常收藏夹',
    entries: [{ bvid: BVID, aid: 123456 }],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:00:00.000Z',
  })
  fs.writeFileSync(path.join(paths.collectionsDir, 'fav_222.json'), '{broken json', 'utf8')

  const realAccount = createAccount({ paths, config, now: fixedNow })
  const { handler } = makeHandlerFor(t, realAccount, { store, config, workspacePath })
  const boot = await invokeAction(handler, 'bootstrap')
  assert.equal(boot.body.ok, true)
  assert.deepEqual(boot.body.data.collections, [])
  assert.equal(boot.body.data.collectionsComplete, false)
  assert.ok(
    boot.body.data.warnings.some((warning) => warning.includes('COLLECTION')),
    JSON.stringify(boot.body.data.warnings),
  )
  assertNoSecrets(boot.body, 'bootstrap response')
})

test('DATA-02: a complete read reports collectionsComplete:true', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  store.saveCollection({
    sourceId: 111,
    title: '正常收藏夹',
    entries: [{ bvid: BVID, aid: 123456 }],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:00:00.000Z',
  })
  const account = createAccount({ paths, config, now: fixedNow })
  const { handler } = makeHandlerFor(t, account, { store, config, workspacePath })
  const boot = await invokeAction(handler, 'bootstrap')
  assert.equal(boot.body.ok, true)
  assert.equal(boot.body.data.collectionsComplete, true)
  assert.equal(boot.body.data.collections.length, 1)
})

test('DATA-02: a failed favourite mirror marks the list incomplete', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  store.saveCollection({
    sourceId: 111,
    title: '镜像失败收藏夹',
    entries: [{ bvid: BVID, aid: 123456 }],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:00:00.000Z',
  })
  // A file where the favourite folder should be makes mirrorCollectionIndex fail.
  fs.writeFileSync(paths.favoritesDir, 'not a directory', 'utf8')
  const account = createAccount({ paths, config, now: fixedNow })
  const { handler } = makeHandlerFor(t, account, { store, config, workspacePath })
  const boot = await invokeAction(handler, 'bootstrap')
  assert.equal(boot.body.ok, true)
  assert.equal(boot.body.data.collectionsComplete, false)
  assert.equal(boot.body.data.collections.length, 1)
})
