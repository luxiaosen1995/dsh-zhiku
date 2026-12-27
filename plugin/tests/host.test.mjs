/**
 * Host integration tests for dsh-bili-notes.
 *
 * Run from the workspace root:
 *   node --test plugin/tests/host.test.mjs
 *
 * Every test uses a temporary workspace. No network, no credentials, no
 * installation. The HTTP tests drive the real handler with mock req/res.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { apply, inject, getLastState } from '../index.js'
import { API_PATH, VIDEO_PATH, HTTP_ACTIONS, MAX_BODY_BYTES, createApiHandler } from '../src/http.js'
import { ACCOUNT_ACTIONS, createAccount } from '../src/account.js'
import { WRITE_ACTIONS } from '../src/gates.js'
import { checkBodyPurity, projectPending, validateNote } from '../src/contracts.js'
import { createStore } from '../src/store.js'
import { createOrchestrator, DEMO_BODY_PREFIX } from '../src/orchestrator.js'
import { DEFAULT_DATA_DIR_NAME, legacyRootHasContent, resolvePaths } from '../src/paths.js'
import {
  GLOBAL_TOOL_NAMES,
  SCOPED_TOOL_NAMES,
  TOOL_NAMES,
  WORKSPACE_GUIDANCE,
  registerTools,
} from '../src/tools.js'
import { detectDependencies, detectExecutable } from '../src/deps.js'

const ORIGIN = 'http://127.0.0.1:17100'
const BVID = 'BV1cZWu6ZENJ'
const fixedNow = () => new Date('2026-12-10T05:00:00.000Z')
const LEGACY_EDITORIAL = { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-host-'))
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
  request.headers = { ...headers }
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

function jsonHeaders(extra = {}) {
  return { 'content-type': 'application/json', origin: ORIGIN, ...extra }
}

function invokeAction(host, action, payload = {}, extraHeaders = {}) {
  return invoke(host.handler, {
    headers: jsonHeaders(extraHeaders),
    body: JSON.stringify({ action, payload }),
  })
}

// Node 22.23 on Windows can abort (0xC0000409) inside fs.cpSync for these
// bundle directories; a small recursive copy is deterministic and portable.
function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true })
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name)
    const to = path.join(target, entry.name)
    if (entry.isDirectory()) copyTree(from, to)
    else fs.copyFileSync(from, to)
  }
}

function makeHost(t, options = {}) {
  const workspacePath = options.workspacePath ?? tempDir(t)
  const config = {
    demoFallback: true,
    mode: 'demo',
    accountWrites: false,
    allowDownloads: true,
    editorial: LEGACY_EDITORIAL,
    ...options.config,
    workspacePath,
  }
  const paths = resolvePaths(config)
  const store = createStore({
    workspacePath,
    dataDirName: config.dataDirName,
    now: fixedNow,
  })
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const account =
    options.account ??
    createAccount({ paths, config, now: fixedNow, sleep: async () => {}, random: () => 0 })
  const state = {
    scopeUnverified: false,
    http: 'registered',
    workspace: {
      path: paths.dataRoot,
      projectRoot: paths.projectRoot,
      title: 'B站笔记',
      registered: true,
    },
  }
  const depsProbe =
    options.depsProbe ??
    (async () => ({
      ok: true,
      checkedAt: '2026-12-10T05:00:00.000Z',
      deps: { web: { available: false }, asr: { available: false } },
      missing: ['web', 'asr'],
    }))
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    state,
    webServer: { getOrigin: () => ORIGIN },
    depsProbe,
    ...(options.relocateWorkspace ? { relocateWorkspace: options.relocateWorkspace } : {}),
    ...(options.watch ? { watch: options.watch } : {}),
    now: fixedNow,
    ...(options.credentials ? { credentials: options.credentials } : {}),
  })
  return { workspacePath, config, paths, store, orchestrator, account, state, handler }
}

function makeFakeContext(t, { workspacePath, workingDirectory, registry, agents, skills } = {}) {
  const registered = []
  const routes = []
  const created = []
  const deleted = []
  const listeners = new Map()
  const services = new Map()
  const effects = []
  if (workingDirectory !== null) {
    services.set(
      'workingDirectory',
      workingDirectory ?? {
        get(session) {
          if (session?.throwOnGet) throw new Error('no working directory')
          return session?.cwd ?? workspacePath
        },
      },
    )
  }
  if (agents !== null) {
    services.set('agents', {
      list: () => (agents && typeof agents.list === 'function' ? agents.list() : []),
      get: (id) =>
        (agents && typeof agents.list === 'function' ? agents.list() : []).find(
          (agent) => agent.id === id,
        ),
    })
  }
  if (skills) services.set('skills', skills)
  services.set('webServer', {
    getOrigin: () => ORIGIN,
    register(route) {
      routes.push(route)
      return () => {}
    },
  })
  services.set('workspaceRegistry', {
    list: registry?.list ?? (() => []),
    delete:
      registry?.delete ??
      (async (id) => {
        deleted.push(id)
      }),
    create:
      registry?.create ??
      (async (target, title) => {
        created.push({ path: target, title })
        return { id: 'ws_test', path: target, title }
      }),
  })
  const ctx = {
    get(serviceName) {
      return services.get(serviceName)
    },
    inject(names, callback) {
      callback(ctx)
      return () => {}
    },
    on(event, listener) {
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
      return () => {
        const current = listeners.get(event) ?? []
        listeners.set(
          event,
          current.filter((row) => row !== listener),
        )
      }
    },
    tools: {
      register(definition, optionsArg) {
        const row = { definition, options: optionsArg, disposed: false }
        registered.push(row)
        return () => {
          row.disposed = true
        }
      },
    },
    logger: { info() {}, warn() {} },
    effect(factory) {
      const dispose = factory()
      effects.push(dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  function emit(event, payload) {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
  }
  return { ctx, registered, routes, created, deleted, services, listeners, emit, effects }
}

function makeFakeAgent({ id = 'agent_1', cwd, session } = {}) {
  const restrictions = []
  const released = []
  const agent = {
    id,
    session: session ?? { id, cwd },
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          return () => {
            released.push(filter)
          }
        },
      },
    },
  }
  return { agent, restrictions, released }
}

function activeToolNames(rows) {
  return rows
    .filter((row) => !row.disposed)
    .map((row) => row.definition.name)
    .sort()
}

// ---------------------------------------------------------------------------
// Registration and visibility
// ---------------------------------------------------------------------------

test('apply registers exactly the fifteen tools, the exact route and the workspace', async (t) => {
  const workspacePath = tempDir(t)
  const notesRoot = path.join(workspacePath, DEFAULT_DATA_DIR_NAME)
  const repoAgent = makeFakeAgent({
    id: 'agent_repo',
    cwd: path.join(workspacePath, 'src'),
  })
  const fake = makeFakeContext(t, {
    workspacePath,
    agents: { list: () => [repoAgent.agent] },
  })
  const returned = await apply(fake.ctx, {
    workspacePath,
    workspaceTitle: '测试工作区',
    demoFallback: true,
    accountWrites: false,
  })
  assert.equal(returned, undefined)
  const plugin = getLastState()

  assert.deepEqual(inject, ['tools', 'workspaceRegistry'])
  // The folder tree under 知库 is registered bottom-up so the data root lands
  // first in the host's newest-first workspace order.
  assert.deepEqual(fake.created, [
    { path: path.join(notesRoot, 'B站笔记'), title: 'B站笔记' },
    { path: notesRoot, title: '测试工作区' },
  ])
  assert.equal(plugin.state.workspace.registered, true)
  assert.equal(plugin.state.workspace.id, 'ws_test')
  assert.equal(plugin.state.workspace.folders.length, 1)
  assert.equal(plugin.state.workspace.folders[0].title, 'B站笔记')

  const definitions = fake.registered.map((row) => row.definition)
  assert.deepEqual(
    definitions.map((definition) => definition.name).sort(),
    [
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
    ],
  )
  for (const definition of definitions) {
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(typeof definition.execute, 'function')
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(Array.isArray(rendered), true)
    assert.equal(rendered[0].type, 'text')
    assert.equal(typeof rendered[0].text, 'string')
  }
  assert.equal(fake.registered.length, 15)
  assert.equal(
    fake.registered.some((row) => row.definition.name.includes('fetch_video_meta')),
    false,
  )
  // DSH 0.3 `register` takes one argument; the removed `{when}` option must
  // not be passed again.
  for (const row of fake.registered) assert.equal(row.options, undefined)
  assert.deepEqual([...GLOBAL_TOOL_NAMES], [])
  assert.deepEqual(
    [...SCOPED_TOOL_NAMES].sort(),
    [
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
    ],
  )

  // The purpose text is attached to one tool the plugin workspace can see.
  // DSH renders a tool's guidance only while the viewing Agent resolves that
  // tool, so outside Agents get neither the tools nor this instruction block.
  const anchored = definitions.filter((definition) => definition.guidance !== undefined)
  assert.equal(anchored.length, 1)
  assert.equal(anchored[0].name, 'bili_notes.status')
  assert.equal(anchored[0].guidance.section, 'zhiku:workspace')
  assert.equal(anchored[0].guidance.order, 'DEPLOYMENT_PERSONA_PREFIX')
  assert.equal(anchored[0].guidance.text, WORKSPACE_GUIDANCE)
  for (const name of TOOL_NAMES) {
    assert.equal(WORKSPACE_GUIDANCE.includes('`' + name + '`'), true, name + ' must be named in workspace guidance')
  }
  assert.match(WORKSPACE_GUIDANCE, /知库/)
  assert.match(WORKSPACE_GUIDANCE, /B站收藏夹/)
  assert.match(WORKSPACE_GUIDANCE, /证据笔记/)
  assert.match(WORKSPACE_GUIDANCE, /只在本工作区对你可见/)
  assert.match(WORKSPACE_GUIDANCE, /你能帮我做什么/)

  // An existing Agent whose cwd is the code checkout is restricted; one in
  // the data root keeps every tool.
  assert.equal(repoAgent.restrictions.length, 1)
  assert.deepEqual(repoAgent.restrictions[0], { deny: [...SCOPED_TOOL_NAMES] })
  const dataAgent = makeFakeAgent({
    id: 'agent_data',
    cwd: path.join(notesRoot, 'notes'),
  })
  fake.emit('agent/created', { agent: dataAgent.agent })
  assert.equal(dataAgent.restrictions.length, 0)
  const outsideAgent = makeFakeAgent({
    id: 'agent_outside',
    cwd: path.join(path.dirname(workspacePath), 'outside'),
  })
  fake.emit('agent/created', { agent: outsideAgent.agent })
  assert.equal(outsideAgent.restrictions.length, 1)

  // Moving the same Agent back into the data root lifts the restriction.
  repoAgent.agent.session.cwd = notesRoot
  fake.emit('agent/created', { agent: repoAgent.agent })
  assert.equal(repoAgent.released.length, 1)
  assert.equal(plugin.state.scopeUnverified, false)

  assert.equal(fake.routes.length, 2)
  assert.equal(fake.routes[0].kind, 'exact')
  assert.equal(fake.routes[0].path, API_PATH)
  assert.equal(typeof fake.routes[0].handler, 'function')
  assert.equal(fake.routes[1].kind, 'exact')
  assert.equal(fake.routes[1].path, VIDEO_PATH)
  assert.equal(typeof fake.routes[1].handler, 'function')
  assert.equal(typeof fake.routes[0].handler.dispatchAction, 'function')
  const libraryTool = definitions.find((row) => row.name === 'bili_notes.library')
  const listed = await libraryTool.execute({ action: 'list_notes' })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.equal(listed.action, 'list_notes')
  assert.equal(listed.operation, 'library.manage')
  assert.equal(Array.isArray(listed.notes), true, 'the library tool uses the live HTTP dispatcher wired by apply')

  // The scope restriction is owned by a context effect: unloading the plugin
  // must lift it instead of leaving it on a live Agent.
  for (const dispose of fake.effects) {
    if (typeof dispose === 'function') dispose()
  }
  assert.equal(outsideAgent.released.length, 1)
})

test('a stale node_modules “B站笔记” registration is retired before registering the data root', async (t) => {
  const workspacePath = tempDir(t)
  const legacyPath = path.join(workspacePath, 'node_modules')
  const fake = makeFakeContext(t, {
    workspacePath,
    registry: {
      list: () => [{ id: 'ws_legacy', path: legacyPath, title: 'B站笔记' }],
    },
  })
  await apply(fake.ctx, {
    workspacePath,
    workspaceTitle: 'B站笔记',
    demoFallback: true,
    accountWrites: false,
  })
  const plugin = getLastState()

  assert.deepEqual(fake.deleted, ['ws_legacy'])
  assert.deepEqual(fake.created, [
    { path: path.join(workspacePath, DEFAULT_DATA_DIR_NAME, 'B站笔记'), title: 'B站笔记' },
    { path: path.join(workspacePath, DEFAULT_DATA_DIR_NAME), title: 'B站笔记' },
  ])
  assert.deepEqual(plugin.state.workspace.retired, { id: 'ws_legacy', path: legacyPath })
  assert.equal(plugin.state.workspace.path, path.join(workspacePath, DEFAULT_DATA_DIR_NAME))
})

test('a missing workingDirectory service fails closed: every tool is removed, including status', async (t) => {
  const workspacePath = tempDir(t)
  const agent = makeFakeAgent({ id: 'agent_nodir', cwd: workspacePath })
  const fake = makeFakeContext(t, {
    workspacePath,
    workingDirectory: null,
    agents: { list: () => [agent.agent] },
  })
  await apply(fake.ctx, { workspacePath, demoFallback: true })
  const plugin = getLastState()

  // Every tool is unreachable from every session instead of staying in the
  // root scope; the Agent still gets a best-effort deny (which names status
  // too). The anchored guidance disappears with the registration.
  assert.deepEqual(activeToolNames(fake.registered), [])
  assert.equal(agent.restrictions.length, 1)
  assert.equal(plugin.state.scopeUnverified, true)
  assert.equal(plugin.state.scopeMode, 'blocked')

  const response = await invoke(fake.routes[0].handler, {
    headers: jsonHeaders(),
    body: JSON.stringify({ action: 'bootstrap', payload: {} }),
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.data.status.scopeUnverified, true)
  assert.equal(response.body.data.status.scope.verified, false)
  assert.equal(response.body.data.status.scope.mode, 'blocked')
  assert.equal(response.body.data.workspace.path, path.join(workspacePath, DEFAULT_DATA_DIR_NAME))
  assert.deepEqual(response.body.data.notes, [])
})

test('a missing agents service fails closed and keeps no tool registered', async (t) => {
  const workspacePath = tempDir(t)
  const fake = makeFakeContext(t, { workspacePath, agents: null })
  await apply(fake.ctx, { workspacePath })
  const plugin = getLastState()

  assert.equal(fake.registered.length, 15, 'every definition is attempted once')
  assert.deepEqual(activeToolNames(fake.registered), [])
  assert.equal(plugin.state.scopeUnverified, true)
  assert.equal(plugin.state.scopeMode, 'blocked')
  assert.equal(fake.listeners.get('agent/created')?.length ?? 0, 1)
  assert.equal(fake.listeners.get('agent/disposed')?.length ?? 0, 1)
})

test('an empty workspacePath uses the plugin data directory', () => {
  const pluginDir = fileURLToPath(new URL('..', import.meta.url))
  const projectRoot = path.dirname(pluginDir)
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const paths = resolvePaths({}, { packageDir: pluginDir })
  assert.equal(paths.projectRoot, projectRoot)
  assert.equal(paths.workspaceRoot, path.join(dshHome, 'plugin-data', 'dsh-zhiku'))
  assert.equal(paths.dataRoot, path.join(paths.workspaceRoot, DEFAULT_DATA_DIR_NAME))
  assert.ok(paths.legacyDataRoots.includes(path.join(projectRoot, 'bili-notes')))
  assert.ok(paths.legacyDataRoots.includes(path.join(path.dirname(projectRoot), 'bili-notes')))
})

test('an empty legacy skeleton never counts as pending library data', (t) => {
  const home = tempDir(t)
  const legacy = path.join(home, 'bili-notes')
  for (const name of ['notes', 'sources', 'snapshots', 'bundles', 'local/conflicts']) {
    fs.mkdirSync(path.join(legacy, name), { recursive: true })
  }
  assert.equal(legacyRootHasContent(legacy), false, 'empty marker directories are not library data')
  assert.equal(legacyRootHasContent(home), false, 'a directory without library markers is ignored')
  assert.equal(legacyRootHasContent(path.join(home, 'missing')), false)

  // One real file is enough to keep the conservative migration-pending path.
  fs.mkdirSync(path.join(legacy, 'sources', 'B站笔记'), { recursive: true })
  fs.writeFileSync(path.join(legacy, 'sources', 'B站笔记', 'source.json'), '{}')
  assert.equal(legacyRootHasContent(legacy), true)

  const v3 = path.join(home, 'v3-legacy')
  fs.mkdirSync(path.join(v3, 'B站笔记', 'notes'), { recursive: true })
  assert.equal(legacyRootHasContent(v3), false, 'empty v3 source folders are still empty')
  fs.writeFileSync(path.join(v3, 'B站笔记', 'notes', 'note_keep1.json'), '{}')
  assert.equal(legacyRootHasContent(v3), true)
})

test('a fresh install builds the 知库 v3 skeleton before the workspace is registered', async (t) => {
  const workspacePath = tempDir(t)
  const fake = makeFakeContext(t, { workspacePath })
  await apply(fake.ctx, { workspacePath, demoFallback: true })
  const plugin = getLastState()
  const dataRoot = path.join(workspacePath, DEFAULT_DATA_DIR_NAME)
  const biliRoot = path.join(dataRoot, 'B站笔记')
  const xhsRoot = path.join(dataRoot, '小红书笔记')

  assert.equal(plugin.paths.layout, 'v3')
  assert.equal(plugin.paths.sourceRoot, biliRoot)
  assert.equal(plugin.state.workspace.layoutSetup.created, true)
  assert.equal(plugin.state.workspace.layoutSetup.reason, 'fresh-install')
  assert.equal(plugin.state.workspace.layout, 'v3')
  for (const name of [
    'notes',
    '收藏夹',
    'collections',
    'media',
    'sources',
    'snapshots',
    'templates',
    'local',
    'bundles',
    'skills',
  ]) {
    assert.equal(fs.existsSync(path.join(biliRoot, name)), true, `${name} should exist`)
  }
  // The placeholder source only gets the four folders its data could live in.
  for (const name of ['notes', '收藏夹', 'media', 'sources']) {
    assert.equal(fs.existsSync(path.join(xhsRoot, name)), true, `xhs ${name}`)
  }
  assert.equal(fs.existsSync(path.join(xhsRoot, 'templates')), false, 'xhs must not look ready')

  const manifest = JSON.parse(fs.readFileSync(path.join(biliRoot, 'source.json'), 'utf8'))
  assert.equal(manifest.id, 'bilibili')
  assert.equal(manifest.dir, 'B站笔记')
  assert.equal(manifest.entry, 'bili-notes')
  assert.deepEqual(manifest.aliases, ['bili', 'bilibili'])
  assert.equal(manifest.available, true)
  const placeholder = JSON.parse(fs.readFileSync(path.join(xhsRoot, 'source.json'), 'utf8'))
  assert.equal(placeholder.available, false)
  assert.equal(placeholder.dir, '小红书笔记')

  assert.deepEqual(fake.created, [
    { path: biliRoot, title: 'B站笔记' },
    { path: dataRoot, title: '知库' },
  ])
  assert.deepEqual(plugin.state.workspace.folders.map((row) => row.title), ['B站笔记'])
})

test('every favourite folder is registered as a folder workspace under its source', async (t) => {
  const workspacePath = tempDir(t)
  const fake = makeFakeContext(t, { workspacePath })
  await apply(fake.ctx, { workspacePath, demoFallback: true })
  const dataRoot = path.join(workspacePath, DEFAULT_DATA_DIR_NAME)
  const biliRoot = path.join(dataRoot, 'B站笔记')
  const favourites = [
    ['默认收藏夹', 'fav_default'],
    ['NAS相关', 'fav_nas'],
    ['笔记软件', 'fav_notes'],
    ['餐饮', 'fav_food'],
  ]
  // Create one folder per favourite plus its mirror-like index; the helper
  // sorts folder names for a stable order before registering.
  for (const [name] of favourites) {
    fs.mkdirSync(path.join(biliRoot, '收藏夹', name), { recursive: true })
    fs.writeFileSync(path.join(biliRoot, '收藏夹', name, 'index.json'), '{"entries":[]}')
  }
  // Re-apply so registration sees the populated favourite folders.
  const second = makeFakeContext(t, { workspacePath })
  await apply(second.ctx, { workspacePath, demoFallback: true })
  const plugin = getLastState()
  const titles = plugin.state.workspace.folders.map((row) => row.title)
  assert.equal(titles[0], 'B站笔记')
  for (const [name] of favourites) {
    assert.ok(titles.includes(name), 'missing favourite workspace: ' + name)
    assert.ok(
      second.created.some((row) => row.title === name && row.path.endsWith(path.join('收藏夹', name))),
      'favourite workspace was not registered at its folder: ' + name,
    )
  }
  assert.ok(second.created.some((row) => row.title === '知库' && row.path === dataRoot), 'the data root is still registered')
  assert.ok(
    second.created.findIndex((row) => row.path === dataRoot) === second.created.length - 1,
    'the data root is created last so it heads the newest-first host order',
  )
})

test('a workspace with existing flat (v2) data is kept, never reorganised', async (t) => {
  const workspacePath = tempDir(t)
  const dataRoot = path.join(workspacePath, DEFAULT_DATA_DIR_NAME)
  const notesDir = path.join(dataRoot, 'notes')
  fs.mkdirSync(notesDir, { recursive: true })
  fs.writeFileSync(path.join(notesDir, 'note_keep1_abc.json'), '{"v":1}')
  const fake = makeFakeContext(t, { workspacePath })
  await apply(fake.ctx, { workspacePath, demoFallback: true })
  const plugin = getLastState()

  assert.equal(plugin.paths.layout, 'v2')
  assert.equal(plugin.paths.notesDir, notesDir)
  assert.equal(plugin.state.workspace.layoutSetup.created, false)
  assert.equal(plugin.state.workspace.layoutSetup.warning, 'LEGACY_FLAT_LAYOUT_KEPT')
  assert.equal(fs.existsSync(path.join(dataRoot, 'B站笔记')), false, 'existing data is never moved')
  assert.equal(fs.existsSync(path.join(notesDir, 'note_keep1_abc.json')), true)
})

test('a workspace registration failure is recorded without blocking tools or HTTP', async (t) => {
  const workspacePath = tempDir(t)
  const fake = makeFakeContext(t, {
    workspacePath,
    registry: {
      create: async () => {
        const failure = new Error('workspace registry unavailable')
        failure.code = 'WORKSPACE_FAILED'
        throw failure
      },
    },
  })
  await apply(fake.ctx, { workspacePath })
  const plugin = getLastState()
  assert.equal(plugin.state.workspace.registered, false)
  assert.equal(plugin.state.workspace.error.code, 'WORKSPACE_FAILED')
  assert.equal(fake.registered.length, 15)
  assert.equal(fake.routes.length, 2, 'a workspace registration failure must not block either route')
})

test('the retired bundled skill is not registered; activation still succeeds', async (t) => {
  const workspacePath = tempDir(t)
  const registrations = []
  const providers = []
  const skills = {
    register(definition) {
      registrations.push(definition)
      return () => {}
    },
    registerProvider(factory) {
      providers.push(factory)
      return () => {}
    },
  }
  const fake = makeFakeContext(t, { workspacePath, skills })
  await apply(fake.ctx, { workspacePath })
  const plugin = getLastState()

  assert.equal(registrations.length, 0, 'the retired bundled skill is never registered')
  assert.equal(providers.length, 0, 'no provider is installed for a removed skill')
  assert.equal(plugin.state.skill.status, 'retired')
  assert.equal(plugin.state.skill.mode, 'unavailable')
  assert.equal(plugin.state.skill.requiresReload, false)
  assert.equal(plugin.state.skill.refresh(), 'unsupported')
  assert.equal(Array.isArray(plugin.state.tools), true)
})

test('a missing skills service does not block activation or revive the retired skill', async (t) => {
  const workspacePath = tempDir(t)
  const fake = makeFakeContext(t, { workspacePath })
  await apply(fake.ctx, { workspacePath })
  const plugin = getLastState()
  assert.equal(fake.registered.length, 15)
  assert.equal(plugin.state.skill.status, 'retired')
  assert.equal(plugin.state.skill.mode, 'unavailable')
})

// ---------------------------------------------------------------------------
// Account and gates
// ---------------------------------------------------------------------------

test('gate off returns TOTAL_GATE_OFF without a transport or journal write', async (t) => {
  const directory = tempDir(t)
  const config = { workspacePath: directory, accountWrites: false }
  const paths = resolvePaths(config)
  let transportCalls = 0
  const account = createAccount({
    paths,
    config,
    transport: async () => {
      transportCalls += 1
      return { ok: true }
    },
    sleep: async () => {},
    random: () => 0,
  })

  assert.equal(account.actions.length, 13)
  assert.deepEqual([...account.actions].sort(), [...WRITE_ACTIONS].sort())
  assert.deepEqual([...ACCOUNT_ACTIONS].sort(), [...WRITE_ACTIONS].sort())
  assert.equal(account.status().authenticated, false)
  assert.equal(account.status().gate.accountWrites, false)

  const result = await account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TOTAL_GATE_OFF')
  assert.equal(result.requestSent, false)
  assert.equal(transportCalls, 0)
  assert.equal(fs.existsSync(path.join(paths.localDir, 'write-journal.json')), false)

  const noTransport = createAccount({ paths, config })
  for (const call of [
    () => noTransport.authStatus(),
    () => noTransport.loginQr({}),
    () => noTransport.logout({}),
    () => noTransport.favRead({}),
    () => noTransport.followRead({}),
    () => noTransport.toviewRead({}),
  ]) {
    const response = await call()
    assert.equal(response.ok, false)
    assert.equal(response.code, 'NOT_CONFIGURED')
    assert.equal(response.requestSent, false)
  }

  const noTransportWrite = await noTransport.favWrite({
    object: { bvid: BVID },
    confirm: [true, true],
  })
  assert.equal(noTransportWrite.code, 'TOTAL_GATE_OFF')
  assert.equal(noTransportWrite.requestSent, false)
})

test('gate on with no transport refuses with NOT_CONFIGURED, never a fake success', async (t) => {
  const directory = tempDir(t)
  const config = { workspacePath: directory, accountWrites: false }
  const paths = resolvePaths(config)
  const account = createAccount({ paths, config })
  const begun = await account.beginWriteGrant({ mid: 42 })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const confirmed = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid: 42 })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(account.getGates().accountWrites, true)

  const result = await account.writeAction({
    action: 'follow',
    object: { mid: '12345' },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'NOT_CONFIGURED')
  assert.equal(result.requestSent, false)
})

test('an explicitly injected transport receives one gated write and stores only a target hash', async (t) => {
  const directory = tempDir(t)
  const config = { workspacePath: directory, accountWrites: true }
  const paths = resolvePaths(config)
  const calls = []
  const account = createAccount({
    paths,
    config,
    transport: async (call) => {
      calls.push(call)
      return { ok: true, data: { accepted: true } }
    },
    random: () => 0,
    sleep: async () => {},
  })
  const begun = await account.beginWriteGrant({ mid: 42 })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const confirmed = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid: 42 })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))

  const result = await account.writeAction({
    action: 'fav-add',
    object: { bvid: BVID, aid: 123456, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, true)
  assert.equal(result.requestSent, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'fav-add')
  assert.equal(result.journal.targetHash.length > 0, true)
  assert.equal(JSON.stringify(result.journal).includes(BVID), false)

  const journal = JSON.parse(
    fs.readFileSync(path.join(paths.localDir, 'write-journal.json'), 'utf8'),
  )
  assert.equal(Array.isArray(journal.entries), true)
  assert.equal(JSON.stringify(journal).includes(BVID), false)
})

// ---------------------------------------------------------------------------
// HTTP bootstrap, errors, gates and account status
// ---------------------------------------------------------------------------

test('bootstrap returns an empty but complete workspace view', async (t) => {
  const host = makeHost(t)
  const response = await invokeAction(host, 'bootstrap')
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  const data = response.body.data
  assert.equal(data.workspace.path, host.paths.dataRoot)
  assert.equal(data.workspace.title, 'B站笔记')
  assert.equal(data.gates.accountWrites, false)
  assert.equal(data.mode, 'demo')
  assert.deepEqual(data.notes, [])
  assert.deepEqual(data.tasks, [])
  assert.deepEqual(data.subscriptions, [])
  assert.equal(data.status.scopeUnverified, false)
  assert.equal(data.status.http, 'registered')

  const missing = await invokeAction(host, 'get_note', { id: 'note_missing_0001' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'NOT_FOUND')

  const list = await invokeAction(host, 'list_notes')
  assert.deepEqual(list.body.data.notes, [])

  const search = await invokeAction(host, 'kb_search', { query: '辣子鸡' })
  assert.deepEqual(search.body.data.hits, [])

  const accounts = await invokeAction(host, 'account_status')
  assert.equal(accounts.body.data.authenticated, false)
  assert.equal(accounts.body.data.gate.accountWrites, false)
  assert.equal(accounts.body.data.deps.web.available, false)

  const gate = await invokeAction(host, 'set_gate', { gate: 'allowDownloads', value: false })
  assert.equal(gate.body.ok, true)
  assert.equal(gate.body.data.gates.allowDownloads, false)
  const after = await invokeAction(host, 'bootstrap')
  assert.equal(after.body.data.gates.allowDownloads, false)

  const invalidGate = await invokeAction(host, 'set_gate', { gate: 'nope', value: true })
  assert.equal(invalidGate.body.ok, false)
  assert.equal(invalidGate.body.error.code, 'INVALID_GATE')

  const invalidValue = await invokeAction(host, 'set_gate', { gate: 'noteMaking', value: 'yes' })
  assert.equal(invalidValue.body.ok, false)
  assert.equal(invalidValue.body.error.code, 'GATE_VALUE_REQUIRED')

  const refresh = await invokeAction(host, 'refresh')
  assert.equal(refresh.body.ok, true)
  assert.equal(refresh.body.data.notes.length, 0)
})

test('bootstrap gives every favourite its own folder and mirrors its index', async (t) => {
  const host = makeHost(t)
  fs.mkdirSync(host.paths.collectionsDir, { recursive: true })
  const source = path.join(host.paths.collectionsDir, 'fav_9.json')
  fs.writeFileSync(source, JSON.stringify({
    schemaVersion: 1,
    id: 'fav_9',
    source: 'bilibili',
    sourceId: 9,
    title: '餐饮: 辣子鸡/测试',
    kind: 'favorite',
    entries: [{ bvid: 'BV1xx411c7mD', aid: 1, title: '一条视频' }],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:05:00.000Z'
  }))
  const response = await invokeAction(host, 'bootstrap')
  assert.equal(response.body.ok, true)
  const rows = response.body.data.collections
  assert.equal(rows.length, 1)
  const dir = path.join(host.paths.dataRoot, '收藏夹', '餐饮 辣子鸡 测试')
  assert.equal(rows[0].dir, dir, 'the favourite reports the folder a conversation works in')
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'))
  assert.equal(index.id, 'fav_9', 'the folder mirrors the canonical collection index')
  assert.equal(index.entries.length, 1)
  assert.equal(index.title, '餐饮: 辣子鸡/测试')
})

test('update_workspace_location delegates to the host relocation callback', async (t) => {
  const calls = []
  const host = makeHost(t, {
    relocateWorkspace: async (request) => {
      calls.push(request)
      return { ok: true, path: path.join(request.path, request.name), name: request.name, moved: true, reloading: true }
    },
  })
  const response = await invokeAction(host, 'update_workspace_location', {
    path: 'C:\\notes',
    name: 'B站笔记',
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.deepEqual(calls, [{ path: 'C:\\notes', name: 'B站笔记' }])
  assert.equal(response.body.data.path, path.join('C:\\notes', 'B站笔记'))

  const missing = makeHost(t)
  const refused = await invokeAction(missing, 'update_workspace_location', {
    path: 'C:\\notes',
    name: 'B站笔记',
  })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error.code, 'SETTINGS_UNAVAILABLE')
})

test('HTTP rejects non-POST, cross-origin, non-JSON, bad bodies and unknown actions', async (t) => {
  const host = makeHost(t)
  const payload = JSON.stringify({ action: 'bootstrap', payload: {} })

  const get = await invoke(host.handler, { method: 'GET', headers: jsonHeaders() })
  assert.equal(get.status, 405)
  assert.equal(get.body.error.code, 'METHOD_NOT_ALLOWED')

  const crossOrigin = await invoke(host.handler, {
    headers: jsonHeaders({ origin: 'http://evil.example' }),
    body: payload,
  })
  assert.equal(crossOrigin.status, 403)
  assert.equal(crossOrigin.body.error.code, 'FORBIDDEN_ORIGIN')

  const noOrigin = await invoke(host.handler, {
    headers: { 'content-type': 'application/json' },
    body: payload,
  })
  assert.equal(noOrigin.status, 200)
  assert.equal(noOrigin.body.ok, true)

  const wrongType = await invoke(host.handler, {
    headers: { 'content-type': 'text/plain', origin: ORIGIN },
    body: payload,
  })
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.body.error.code, 'UNSUPPORTED_MEDIA_TYPE')

  const badJson = await invoke(host.handler, {
    headers: jsonHeaders(),
    body: '{bad json',
  })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.error.code, 'BAD_JSON')

  const unknown = await invokeAction(host, 'run', { request: '辣子鸡' })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.code, 'UNKNOWN_ACTION')

  const badPayload = await invoke(host.handler, {
    headers: jsonHeaders(),
    body: JSON.stringify({ action: 'bootstrap', payload: [] }),
  })
  assert.equal(badPayload.status, 400)
  assert.equal(badPayload.body.error.code, 'INVALID_PAYLOAD')

  const oversized = await invoke(host.handler, {
    headers: jsonHeaders(),
    body: JSON.stringify({
      action: 'bootstrap',
      payload: { pad: 'x'.repeat(MAX_BODY_BYTES + 32) },
    }),
  })
  assert.equal(oversized.status, 413)
  assert.equal(oversized.body.error.code, 'BODY_TOO_LARGE')
})

test('HTTP write_action is a local refusal when the gate is off', async (t) => {
  const host = makeHost(t)
  const response = await invokeAction(host, 'write_action', {
    action: 'fav-add',
    object: { bvid: BVID },
    confirm: [true, true],
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.data.ok, false)
  assert.equal(response.body.data.code, 'TOTAL_GATE_OFF')
  assert.equal(response.body.data.requestSent, false)
  assert.equal(JSON.stringify(response.body).includes('SESSDATA'), false)
})

test('bootstrap reads a broken task journal and account subscriptions safely', async (t) => {
  const host = makeHost(t)
  host.store.ensure()
  fs.writeFileSync(host.paths.tasksFile, '{broken json', 'utf8')
  fs.writeFileSync(
    host.paths.accountFile,
    JSON.stringify({
      schemaVersion: 1,
      subscriptions: [{ id: 'sub_1', title: '示例订阅', enabled: true }],
    }),
    'utf8',
  )

  const broken = await invokeAction(host, 'bootstrap')
  assert.equal(broken.body.ok, true)
  assert.deepEqual(broken.body.data.tasks, [])
  assert.equal(broken.body.data.subscriptions.length, 1)
  assert.equal(broken.body.data.subscriptions[0].id, 'sub_1')
  assert.equal(broken.body.data.warnings.includes('TASK_JOURNAL_PARSE_ERROR'), true)

  fs.writeFileSync(
    host.paths.tasksFile,
    JSON.stringify({
      schemaVersion: 1,
      taskId: 'task_test',
      request: '关于辣子鸡的教程',
      intent: { objects: ['辣子鸡'], actions: ['note'] },
      nodes: [{ id: 'resolve', op: 'resolve_input', status: 'done', outputHash: 'sha256:abc' }],
      updatedAt: '2026-12-10T05:00:00.000Z',
    }),
    'utf8',
  )
  const repaired = await invokeAction(host, 'bootstrap')
  assert.equal(repaired.body.data.tasks.length, 1)
  assert.equal(repaired.body.data.tasks[0].taskId, 'task_test')
  assert.equal(repaired.body.data.tasks[0].nodes[0].status, 'done')
})

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

test('bili_notes.run schema and handler forward brief and model-writing fields', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'live', accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const registered = []
  const calls = []
  const orchestrator = {
    mode: 'live',
    paths: store.paths,
    store,
    async run(args) {
      calls.push(args)
      if (args.brief === true) {
        return {
          ok: true,
          mode: 'brief',
          brief: {
            video: { bvid: 'BV1Gx411c7hQ', title: '示例' },
            candidates: [
              { claimId: 'claim_1', text: '字幕要点', start: 1, end: 2, highRisk: false },
            ],
            transcript: [{ start: 1, end: 2, text: '字幕要点' }],
          },
        }
      }
      return {
        ok: true,
        mode: 'live',
        demo: false,
        noteId: 'note_tool_001',
        notePath: path.join(paths.notesDir, 'note_tool_001.json'),
        card: {},
        pending: [],
        quality: {},
        titleSource: 'source',
        warnings: ['TITLE_REJECTED'],
      }
    },
  }
  const ctx = {
    get() {
      return undefined
    },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
  }
  registerTools(ctx, {
    orchestrator,
    account: { status: () => ({ gates: {}, state: 'off' }) },
    store,
    paths,
    config,
    state: { scopeUnverified: false, http: 'registered' },
    workspaceRoot: paths.dataRoot,
    now: fixedNow,
  })
  const definition = registered.find((row) => row.name === 'bili_notes.run')
  assert.ok(definition)
  const props = definition.parameters.properties
  assert.equal(definition.parameters.additionalProperties, false)
  assert.equal(props.brief.type, 'boolean')
  assert.equal(props.title.type, 'string')
  assert.equal(props.overview.type, 'string')
  assert.equal(props.claims.type, 'array')
  assert.equal(props.claims.minItems, 1)
  assert.equal(props.claims.maxItems, 500)
  assert.deepEqual(props.claims.items.required, ['text', 'quote'])
  assert.equal(definition.output.schema.properties.brief.type, 'object')
  assert.equal(definition.output.schema.properties.titleSource.type, 'string')

  const brief = await definition.execute({
    request: 'BV1Gx411c7hQ 做成证据笔记',
    brief: true,
  })
  assert.equal(brief.ok, true, JSON.stringify(brief))
  assert.equal(brief.mode, 'brief')
  assert.equal(brief.brief.transcript.length, 1)
  assert.equal(calls[0].brief, true)
  assert.equal('templateId' in calls[0], false)

  const written = await definition.execute({
    request: 'BV1Gx411c7hQ 做成证据笔记',
    title: '示例标题足够长',
    overview: '示例导语足够长。',
    claims: [{ text: '模型写的要点内容', quote: '字幕原文' }],
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.titleSource, 'source')
  assert.equal(written.warnings.includes('TITLE_REJECTED'), true)
  assert.equal(calls[1].title, '示例标题足够长')
  assert.equal(calls[1].overview, '示例导语足够长。')
  assert.equal(Array.isArray(calls[1].claims), true)
})

test('bili_notes.run writes the offline demo note with 3 anchors and 2 pending claims', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo', demoFallback: true, accountWrites: false, editorial: LEGACY_EDITORIAL }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const account = createAccount({ paths, config })
  const state = {
    scopeUnverified: false,
    http: 'registered',
    workspace: { path: paths.dataRoot, projectRoot: paths.workspaceRoot, title: 'B站笔记', registered: true },
  }
  const registered = []
  const ctx = {
    get(serviceName) {
      return serviceName === 'workingDirectory' ? { get: () => paths.dataRoot } : undefined
    },
    tools: {
      register(definition, optionsArg) {
        registered.push({ definition, options: optionsArg })
        return () => {}
      },
    },
  }
  const tools = registerTools(ctx, {
    orchestrator,
    account,
    store,
    paths,
    config,
    state,
    workspaceRoot: paths.dataRoot,
    now: fixedNow,
    depsProbe: async () => ({
      ok: true,
      checkedAt: '2026-12-10T05:00:00.000Z',
      deps: { web: { available: false }, asr: { available: false } },
      missing: ['web', 'asr'],
    }),
  })
  assert.deepEqual(tools.names, [
    'bili_notes.run',
    'bili_notes.kb_search',
    'bili_notes.transcript_lookup',
    'bili_notes.status',
    'bili_notes.folders',
    'bili_notes.rule',
    'bili_notes.poll',
    'bili_notes.settings',
    'bili_notes.account',
    'bili_notes.library',
    'bili_notes.templates',
    'bili_notes.conventions',
    'bili_notes.skills',
    'bili_notes.catalog',
    'knowledge.sources',
  ])

  const run = registered.find((row) => row.definition.name === 'bili_notes.run').definition
  const result = await run.execute({ request: '关于辣子鸡的教程' })
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'demo')
  assert.equal(result.demo, true)
  assert.equal(typeof result.noteId, 'string')
  assert.equal(fs.existsSync(result.notePath), true)
  assert.equal(result.card.anchorCount, 3)
  assert.equal(result.card.pendingCount, 2)
  assert.equal(result.pending.length, 2)
  assert.equal(result.quality.bodyPure, true)
  assert.equal(result.quality.pendingFourPlaces, true)

  const note = JSON.parse(fs.readFileSync(result.notePath, 'utf8'))
  assert.equal(note.demo, true)
  assert.equal(note.body.startsWith(DEMO_BODY_PREFIX), true)
  assert.equal(checkBodyPurity(note.body).ok, true)
  assert.equal(note.anchors.length, 3)
  assert.equal(note.pending.length, 2)
  assert.equal(projectPending(note).allFour, true)
  assert.equal(validateNote(note).ok, true)

  const search = registered.find(
    (row) => row.definition.name === 'bili_notes.kb_search',
  ).definition
  const hits = await search.execute({ query: '辣子鸡' })
  assert.equal(hits.ok, true)
  assert.equal(hits.hits.length, 1)
  assert.equal(hits.hits[0].id, result.noteId)

  const status = registered.find(
    (row) => row.definition.name === 'bili_notes.status',
  ).definition
  const statusValue = await status.execute({})
  assert.equal(statusValue.ok, true)
  assert.equal(statusValue.workspace.path, paths.dataRoot)
  assert.equal(statusValue.gates.accountWrites, false)
  assert.equal(statusValue.mode, 'demo')
  assert.deepEqual(statusValue.missing, ['web', 'asr'])
  assert.equal(statusValue.watch, null)
  assert.equal(statusValue.scope.verified, false)
  assert.deepEqual(statusValue.scope.scopedTools, [...SCOPED_TOOL_NAMES])
  assert.deepEqual(statusValue.scope.globalTools, [...GLOBAL_TOOL_NAMES])

  // Without an injected watch the polling tools refuse honestly instead of
  // pretending a cycle ran.
  for (const name of ['bili_notes.folders', 'bili_notes.rule', 'bili_notes.poll']) {
    const definition = registered.find((row) => row.definition.name === name).definition
    const value = await definition.execute(
      name === 'bili_notes.rule' ? { action: 'get' } : {},
    )
    assert.equal(value.ok, false)
    assert.equal(value.error.code, 'WATCH_UNAVAILABLE')
  }
})

// ---------------------------------------------------------------------------
// Bundle export/import through HTTP
// ---------------------------------------------------------------------------

test('export_bundle and import_bundle round-trip through the HTTP route', async (t) => {
  const source = makeHost(t)
  const demo = await (async () => {
    const result = await source.orchestrator.run({ request: '关于辣子鸡的教程' })
    assert.equal(result.ok, true)
    return result
  })()

  const exported = await invokeAction(source, 'export_bundle', { noteId: demo.noteId })
  assert.equal(exported.body.ok, true)
  assert.equal(typeof exported.body.data.bundleId, 'string')
  assert.equal(fs.existsSync(exported.body.data.path), true)
  assert.equal(exported.body.data.missingSources.length, 0)

  const target = makeHost(t)
  const importsDir = path.join(target.workspacePath, 'imports', exported.body.data.bundleId)
  fs.mkdirSync(path.dirname(importsDir), { recursive: true })
  copyTree(exported.body.data.path, importsDir)

  const imported = await invokeAction(target, 'import_bundle', {
    path: `imports/${exported.body.data.bundleId}`,
  })
  assert.equal(imported.body.ok, true, JSON.stringify(imported.body))
  assert.equal(imported.body.data.imported.length, 1)
  assert.equal(imported.body.data.conflicts.length, 0)
  assert.equal(imported.body.data.imported[0].noteId, demo.noteId)

  const note = await invokeAction(target, 'get_note', { id: demo.noteId })
  assert.equal(note.body.ok, true)
  assert.equal(note.body.data.note.anchors.length, 3)
  assert.equal(note.body.data.note.pending.length, 2)

  const again = await invokeAction(target, 'import_bundle', {
    path: `imports/${exported.body.data.bundleId}`,
  })
  assert.equal(again.body.ok, true)
  assert.equal(again.body.data.skipped.length, 1)
  assert.equal(again.body.data.skipped[0].code, 'DUPLICATE_IDENTICAL')

  const outside = await invokeAction(target, 'import_bundle', {
    path: exported.body.data.path,
  })
  assert.equal(outside.body.ok, false)
  assert.equal(outside.body.error.code, 'PATH_TRAVERSAL')

  const missing = await invokeAction(source, 'export_bundle', { noteId: 'note_missing_0001' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'NOTE_NOT_FOUND')
})

// ---------------------------------------------------------------------------
// Dependency detection
// ---------------------------------------------------------------------------

test('detectDependencies reports missing tools and web without leaking env values', async () => {
  const ctx = {
    get(serviceName) {
      if (serviceName !== 'subprocess') return undefined
      return {
        async resolveExecutable() {
          const failure = new Error('not found')
          failure.code = 'ENOENT'
          throw failure
        },
      }
    },
  }
  const report = await detectDependencies({ ctx, config: {}, env: {} })
  assert.equal(report.ok, true)
  assert.equal(report.deps.ytdlp.available, false)
  assert.equal(report.deps.ffmpeg.available, false)
  assert.equal(report.deps.asr.available, false)
  assert.equal(report.deps.web.available, false)
  assert.equal(report.missing.includes('yt-dlp'), true)
  assert.equal(report.missing.includes('ffmpeg'), true)
  assert.equal(report.missing.includes('asr'), true)

  const withEnv = await detectDependencies({
    ctx,
    config: {},
    env: { BILI_NOTES_ASR_API_KEY: 'super-secret-value' },
  })
  assert.equal(withEnv.deps.asr.available, false)
  assert.equal(withEnv.deps.asr.configured, true)
  assert.equal(withEnv.deps.asr.env.present.BILI_NOTES_ASR_API_KEY, true)
  assert.equal(withEnv.missing.includes('asr'), true)
  assert.equal(JSON.stringify(withEnv).includes('super-secret-value'), false)
  assert.equal(withEnv.deps.asr.env.names.includes('BILI_NOTES_ASR_ENDPOINT'), true)

  const found = await detectExecutable('yt-dlp', {
    ctx: {
      get: (serviceName) =>
        serviceName === 'subprocess'
          ? { resolveExecutable: async () => 'C:\\tools\\yt-dlp.exe' }
          : undefined,
    },
  })
  assert.equal(found.available, true)
  assert.equal(found.source, 'subprocess')
})

// ---------------------------------------------------------------------------
// collections + account HTTP integration
// ---------------------------------------------------------------------------

test('collections are listed and read through the HTTP API', async (t) => {
  const host = makeHost(t, { config: { mode: 'demo' } })
  host.store.saveCollection({
    sourceId: 3538925,
    title: '测试收藏夹',
    entries: [{ bvid: BVID, aid: 123456 }],
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:00:00.000Z'
  })

  const boot = await invokeAction(host, 'bootstrap')
  assert.equal(boot.status, 200)
  assert.equal(boot.body.data.collections.length, 1)
  assert.equal(boot.body.data.collections[0].id, 'fav_3538925')
  assert.equal(boot.body.data.collections[0].counts.entries, 1)

  const list = await invokeAction(host, 'list_collections')
  assert.equal(list.body.data.collections.length, 1)

  const full = await invokeAction(host, 'get_collection', { id: 'fav_3538925' })
  assert.equal(full.body.data.collection.entries[0].bvid, BVID)

  const missing = await invokeAction(host, 'get_collection', { id: 'fav_999' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'COLLECTION_NOT_FOUND')
})

test('account HTTP actions pass through the injected transport and never echo a cookie', async (t) => {
  let cookieValue = ''
  const fakeAccount = {
    getGates: () => ({ accountWrites: false, allowDownloads: false, noteMaking: false }),
    status: () => ({
      authenticated: false,
      mode: 'live',
      gate: { accountWrites: false },
      gates: { accountWrites: false },
      actions: ['fav-add', 'fav-remove'],
      transportConfigured: true
    }),
    authStatus: async () => ({ ok: true, authenticated: false, code: 'AUTH_REQUIRED' }),
    syncFavorites: async () => ({
      ok: true,
      mid: 1,
      collections: [{ id: 'fav_1', sourceId: 1, title: 'a', entries: 1 }],
      requestSent: false
    }),
    favoriteDuplicates: async () => ({ ok: true, duplicates: [], scanned: 1 }),
    organizeFavorites: async (payload) => ({
      ok: true,
      dryRun: payload.dryRun !== false,
      plan: { items: [], unresolved: [] },
      steps: []
    }),
    writeAction: async () => ({ ok: false, code: 'TOTAL_GATE_OFF', requestSent: false })
  }
  const credentials = {
    available: true,
    async setCookie(value) { cookieValue = value; return { ok: true } },
    async clearCookie() { cookieValue = ''; return { ok: true, cleared: true } }
  }
  const host = makeHost(t, { account: fakeAccount, credentials })

  const sync = await invokeAction(host, 'sync_favorites')
  assert.equal(sync.body.data.collections[0].id, 'fav_1')
  const audit = await invokeAction(host, 'favorite_duplicates')
  assert.equal(audit.body.data.duplicates.length, 0)
  const plan = await invokeAction(host, 'organize_favorites', { dryRun: true })
  assert.equal(plan.body.data.dryRun, true)

  const save = await invokeAction(host, 'set_bili_cookie', { cookie: 'SESSDATA=x; bili_jct=y' })
  assert.equal(save.body.data.stored, true)
  assert.equal(cookieValue.includes('SESSDATA'), true)
  assert.equal(JSON.stringify(save.body).includes('SESSDATA'), false)
  const clear = await invokeAction(host, 'clear_bili_cookie')
  assert.equal(clear.body.data.cleared, true)
  assert.equal(cookieValue, '')
})

// ---------------------------------------------------------------------------
// Watch service (HTTP + tools + demo refusal)
// ---------------------------------------------------------------------------

test('watch HTTP actions delegate and bootstrap exposes the watch status', async (t) => {
  const rules = {
    enabled: true,
    mode: 'allowlist',
    folders: {},
    maxPerRun: 2,
    schedule: { kind: 'every', hours: 2 },
  }
  const status = {
    ok: true,
    enabled: true,
    running: false,
    nextRunAt: '2026-12-13T05:00:00.000Z',
    lastCycleAt: null,
    lastCycle: null,
    rules,
    folders: [],
  }
  const calls = []
  const watch = {
    getRules: () => rules,
    getStatus: () => status,
    listFolders: async ({ refresh }) => {
      calls.push(['folders', refresh])
      return { ok: true, mode: 'allowlist', rules, folders: [{ sourceId: '1', title: 'a' }] }
    },
    setRules: (patch) => {
      calls.push(['set', patch])
      return { ok: true, rules: { ...rules, ...patch }, nextRunAt: null }
    },
    preview: async (options) => {
      calls.push(['preview', options])
      return {
        ok: true,
        refreshed: options.refresh === true,
        mode: options.mode ?? 'auto',
        totalNew: 1,
        totalBaseline: 2,
        totalBacklog: 3,
        stoppedBy: null,
        folders: [],
      }
    },
    runCycle: async (options) => {
      calls.push(['run', options])
      return {
        ok: true,
        dryRun: options.dryRun === true,
        manual: options.manual !== false,
        refreshed: options.refresh === true,
        baselineCount: 1,
        baselineSkipped: [],
        warnings: ['dryRun 带了 refresh：会读一次收藏夹，syncFavorites 仍会更新本地收藏夹索引/镜像（collections 与 mirror）；本轮不创建笔记/评估、不写 watch 计划状态（其它在跑批量作业回传的真实结果仍会落盘）'],
        noted: [],
        planned: [],
        skipped: [],
        failed: [],
        folderErrors: [],
        stoppedBy: null,
        nextRunAt: null,
      }
    },
  }
  const host = makeHost(t, { watch })

  const boot = await invokeAction(host, 'bootstrap')
  assert.equal(boot.body.data.watch.enabled, true)

  const get = await invokeAction(host, 'get_watch_rules')
  assert.equal(get.body.ok, true)
  assert.deepEqual(get.body.data.rules, rules)
  assert.equal(get.body.data.folders.length, 1)
  assert.deepEqual(calls[0], ['folders', false])

  const set = await invokeAction(host, 'set_watch_rules', { patch: { maxPerRun: 3 } })
  assert.equal(set.body.ok, true)
  assert.equal(set.body.data.rules.maxPerRun, 3)

  const preview = await invokeAction(host, 'preview_watch', {
    folderIds: ['3670210175'],
    limit: 1,
    mode: 'backfill',
    refresh: true,
  })
  assert.equal(preview.body.ok, true)
  assert.equal(preview.body.data.totalNew, 1)
  assert.equal(preview.body.data.totalBaseline, 2)
  assert.equal(preview.body.data.totalBacklog, 3)
  assert.equal(preview.body.data.refreshed, true)
  assert.equal(preview.body.data.mode, 'backfill')
  const previewCall = calls.find((call) => call[0] === 'preview')[1]
  assert.deepEqual(previewCall.folderIds, ['3670210175'])
  assert.equal(previewCall.limit, 1)
  assert.equal(previewCall.mode, 'backfill')
  assert.equal(previewCall.refresh, true)

  const run = await invokeAction(host, 'run_watch_now', {
    dryRun: true,
    limit: 1,
    refresh: true,
  })
  assert.equal(run.body.ok, true)
  assert.equal(run.body.data.dryRun, true)
  assert.equal(run.body.data.refreshed, true)
  assert.equal(run.body.data.baselineCount, 1)
  assert.deepEqual(run.body.data.warnings, [
    'dryRun 带了 refresh：会读一次收藏夹，syncFavorites 仍会更新本地收藏夹索引/镜像（collections 与 mirror）；本轮不创建笔记/评估、不写 watch 计划状态（其它在跑批量作业回传的真实结果仍会落盘）',
  ])
  const runCall = calls.find((call) => call[0] === 'run')[1]
  assert.equal(runCall.manual, true)
  assert.equal(runCall.dryRun, true)
  assert.equal(runCall.limit, 1)
  assert.equal(runCall.refresh, true)

  const badPatch = await invokeAction(host, 'set_watch_rules', { patch: [] })
  assert.equal(badPatch.body.ok, false)
  assert.equal(badPatch.body.error.code, 'INVALID_PATCH')
  const badMode = await invokeAction(host, 'run_watch_now', { mode: 'allowlist' })
  assert.equal(badMode.body.ok, false)
  assert.equal(badMode.body.error.code, 'INVALID_MODE')
  const badPreviewMode = await invokeAction(host, 'preview_watch', { mode: 'allowlist' })
  assert.equal(badPreviewMode.body.ok, false)
  assert.equal(badPreviewMode.body.error.code, 'INVALID_MODE')
  const badRefresh = await invokeAction(host, 'preview_watch', { refresh: 'yes' })
  assert.equal(badRefresh.body.ok, false)
  assert.equal(badRefresh.body.error.code, 'INVALID_REFRESH')
  const badRunRefresh = await invokeAction(host, 'run_watch_now', { refresh: 'yes' })
  assert.equal(badRunRefresh.body.ok, false)
  assert.equal(badRunRefresh.body.error.code, 'INVALID_REFRESH')

  for (const action of [
    'get_watch_rules',
    'set_watch_rules',
    'preview_watch',
    'run_watch_now',
  ]) {
    assert.equal(HTTP_ACTIONS.includes(action), true)
  }
})

test('watch HTTP actions return WATCH_UNAVAILABLE without a watch service', async (t) => {
  const host = makeHost(t)
  const boot = await invokeAction(host, 'bootstrap')
  assert.equal(boot.body.data.watch, null)

  for (const action of ['get_watch_rules', 'set_watch_rules', 'preview_watch', 'run_watch_now']) {
    const response = await invokeAction(host, action, { patch: {} })
    assert.equal(response.status, 409)
    assert.equal(response.body.ok, false)
    assert.equal(response.body.error.code, 'WATCH_UNAVAILABLE')
  }
})

test('bili_notes.folders/rule/poll delegate to the injected watch service', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo', accountWrites: false, editorial: LEGACY_EDITORIAL }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const state = { scopeUnverified: false, http: 'registered' }
  const calls = []
  const watch = {
    getRules: () => ({ enabled: false, mode: 'allowlist', folders: {}, maxPerRun: 2 }),
    getStatus: () => ({ ok: true, enabled: false, running: false, folders: [] }),
    listFolders: async ({ refresh }) => {
      calls.push(['listFolders', refresh])
      return { ok: true, mode: 'allowlist', rules: {}, folders: [{ sourceId: '1' }] }
    },
    setRules: (patch) => {
      calls.push(['setRules', patch])
      return { ok: true, rules: { enabled: true, ...patch }, nextRunAt: null }
    },
    preview: async (options) => {
      calls.push(['preview', options])
      return {
        ok: true,
        refreshed: options.refresh === true,
        mode: options.mode ?? 'auto',
        totalNew: 2,
        totalBaseline: 4,
        totalBacklog: 5,
        stoppedBy: null,
        folders: [],
      }
    },
    runCycle: async (options) => {
      calls.push(['runCycle', options])
      return {
        ok: true,
        dryRun: options.dryRun === true,
        manual: options.manual,
        refreshed: options.refresh === true,
        baselineCount: 2,
        baselineSkipped: [],
        warnings: ['w'],
        noted: [],
        planned: [],
        skipped: [],
        failed: [],
        folderErrors: [],
        stoppedBy: null,
        nextRunAt: null,
      }
    },
  }
  const registered = []
  const ctx = {
    get(serviceName) {
      if (serviceName === 'workingDirectory') return { get: () => paths.dataRoot }
      if (serviceName === 'agents') return { list: () => [] }
      return undefined
    },
    on() {
      return () => {}
    },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    logger: { info() {}, warn() {} },
  }
  const tools = registerTools(ctx, {
    orchestrator,
    account: { status: () => ({ gates: {}, actions: [] }) },
    store,
    paths,
    config,
    state,
    watch,
    workspaceRoot: paths.dataRoot,
    now: fixedNow,
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
  })
  assert.equal(tools.names.length, 15)

  const folders = registered.find((row) => row.name === 'bili_notes.folders')
  const foldersValue = await folders.execute({ refresh: true })
  assert.equal(foldersValue.ok, true)
  assert.equal(foldersValue.folders.length, 1)
  assert.deepEqual(calls[0], ['listFolders', true])

  const rule = registered.find((row) => row.name === 'bili_notes.rule')
  const getValue = await rule.execute({ action: 'get' })
  assert.equal(getValue.ok, true)
  assert.equal(getValue.status.enabled, false)
  const previewValue = await rule.execute({
    action: 'preview',
    folderIds: ['1'],
    limit: 1,
    refresh: true,
    mode: 'backfill',
  })
  assert.equal(previewValue.totalNew, 2)
  assert.equal(previewValue.totalBaseline, 4)
  assert.equal(previewValue.totalBacklog, 5)
  assert.equal(previewValue.refreshed, true)
  assert.equal(previewValue.mode, 'backfill')
  const previewCall = calls.find((call) => call[0] === 'preview')[1]
  assert.deepEqual(previewCall, {
    folderIds: ['1'],
    limit: 1,
    refresh: true,
    mode: 'backfill',
  })
  // The schema declares the passthrough so the model can request a refresh.
  assert.equal(rule.parameters.properties.refresh.type, 'boolean')
  assert.deepEqual(rule.parameters.properties.mode.enum, ['auto', 'backfill'])
  const invalidRefresh = await rule.execute({ action: 'preview', refresh: 'yes' })
  assert.equal(invalidRefresh.ok, false)
  assert.equal(invalidRefresh.error.code, 'INVALID_REFRESH')
  const invalidMode = await rule.execute({ action: 'preview', mode: 'allowlist' })
  assert.equal(invalidMode.ok, false)
  assert.equal(invalidMode.error.code, 'INVALID_MODE')
  const setValue = await rule.execute({ action: 'set', patch: { enabled: true } })
  assert.equal(setValue.ok, true)
  const invalidAction = await rule.execute({ action: 'drop' })
  assert.equal(invalidAction.ok, false)
  assert.equal(invalidAction.error.code, 'INVALID_ACTION')

  const poll = registered.find((row) => row.name === 'bili_notes.poll')
  const pollValue = await poll.execute({
    dryRun: true,
    mode: 'backfill',
    folderIds: ['1'],
    refresh: true,
  })
  assert.equal(pollValue.ok, true)
  assert.equal(pollValue.dryRun, true)
  assert.equal(pollValue.refreshed, true)
  assert.equal(pollValue.baselineCount, 2)
  assert.deepEqual(pollValue.warnings, ['w'])
  const pollCall = calls.find((call) => call[0] === 'runCycle')[1]
  assert.equal(pollCall.manual, true)
  assert.equal(pollCall.mode, 'backfill')
  assert.equal(pollCall.refresh, true)
  assert.deepEqual(pollCall.folderIds, ['1'])
  assert.equal(poll.parameters.properties.refresh.type, 'boolean')
  const invalidPoll = await poll.execute({ mode: 'allowlist' })
  assert.equal(invalidPoll.ok, false)
  assert.equal(invalidPoll.error.code, 'INVALID_MODE')
  const invalidPollRefresh = await poll.execute({ refresh: 'yes' })
  assert.equal(invalidPollRefresh.ok, false)
  assert.equal(invalidPollRefresh.error.code, 'INVALID_REFRESH')
})

test('轮询勾选通过 HTTP 和 Agent 写规则都会同步宿主工作区注册，取消只注销不删数据', async (t) => {
  const workspacePath = tempDir(t)
  const seedStore = createStore({ workspacePath, now: fixedNow })
  const stamp = '2026-12-10T05:00:00.000Z'
  const favoritesDir = path.resolve(seedStore.paths.favoritesDir)
  for (const [sourceId, title] of [[1001, '餐饮'], [1002, '笔记软件'], [1003, 'NAS 相关']]) {
    const id = 'fav_' + sourceId
    seedStore.saveCollection({
      schemaVersion: 1, id, source: 'bilibili', sourceId, title, kind: 'favorite', entries: [],
      fetchedAt: stamp, updatedAt: stamp, local: { dirName: id },
    })
    const dir = path.join(favoritesDir, id)
    fs.mkdirSync(dir, { recursive: true })
    if (sourceId === 1002) fs.writeFileSync(path.join(dir, 'keep-me.txt'), '不随取消勾选删除', 'utf8')
  }
  // The active account is required for the workspace mirror to apply the
  // per-folder tick filter; without it the mirror deliberately fails open.
  const profilesFile = path.join(seedStore.paths.localDir, 'account-profiles.json')
  fs.mkdirSync(path.dirname(profilesFile), { recursive: true })
  fs.writeFileSync(profilesFile, JSON.stringify({ v: 1, activeMid: 1001, accounts: [{ mid: 1001, uname: '演示用户', addedAt: stamp, lastActiveAt: stamp }] }), 'utf8')

  const registryRows = []
  const attached = []
  let seq = 0
  const registry = {
    list: () => registryRows.map((row) => ({ ...row })),
    create: async (target, title) => {
      const canonical = path.resolve(String(target))
      let row = registryRows.find((item) => path.resolve(item.path) === canonical)
      if (!row) {
        seq += 1
        row = { id: 'ws_auto_' + seq, path: canonical, title }
        registryRows.push(row)
      }
      return { ...row, attachSession: async (sid) => { attached.push({ path: canonical, sid }) } }
    },
    delete: async (id) => {
      const index = registryRows.findIndex((row) => row.id === id)
      if (index >= 0) registryRows.splice(index, 1)
    },
  }
  const fake = makeFakeContext(t, { workspacePath, registry })
  t.after(() => {
    for (const dispose of fake.effects) if (typeof dispose === 'function') dispose()
  })
  await apply(fake.ctx, {
    workspacePath,
    workspaceTitle: '知库测试',
    demoFallback: true,
    accountWrites: false,
  })
  const plugin = getLastState()
  const folderNames = () => registryRows
    .filter((row) => path.dirname(path.resolve(row.path)) === favoritesDir && path.basename(path.resolve(row.path)).startsWith('fav_'))
    .map((row) => path.basename(path.resolve(row.path)))
    .sort()
  const initialVisible = plugin.state.workspace.folders.length
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1002', 'fav_1003'], 'initially every favourite is registered (default selected)')
  assert.ok(registryRows.some((row) => path.resolve(row.path) === path.resolve(plugin.paths.dataRoot)), 'the knowledge root workspace is registered')
  const row1002 = registryRows.find((row) => path.resolve(row.path) === path.join(favoritesDir, 'fav_1002'))
  row1002.sessionIds = ['sid_keep_1002']

  const callHttp = (action, payload = {}) => invoke(fake.routes[0].handler, {
    headers: jsonHeaders(),
    body: JSON.stringify({ action, payload }),
  })
  const tool = (name) => plugin.tools.definitions.find((row) => row.name === name)
  const statusTool = tool('bili_notes.status')
  const foldersTool = tool('bili_notes.folders')
  const ruleTool = tool('bili_notes.rule')
  assert.equal(statusTool.guidance.text.includes('状态查询硬规则'), true)
  assert.equal(statusTool.guidance.text.includes('严禁用「自动电脑操作」、桌面自动化、截图、页面 DOM 或模拟点击'), true)
  assert.equal(statusTool.guidance.text.includes('bili_notes.rule({action:"get"})'), true)
  assert.equal(statusTool.guidance.text.includes('不能拿来判断用户勾选'), true)
  assert.equal(statusTool.description.includes('不要用自动电脑操作或截图'), true)
  assert.equal(foldersTool.description.includes('不要用自动电脑操作、截图或页面 DOM'), true)
  assert.equal(ruleTool.description.includes('不要用自动电脑操作、截图、DOM 或模拟点击'), true)

  const before = await callHttp('get_watch_rules')
  assert.equal(before.body.ok, true)
  assert.equal(before.body.data.selection.saved, true)
  assert.equal(before.body.data.selection.complete, true)
  assert.equal(before.body.data.selection.totalCount, 3)
  assert.equal(before.body.data.selection.selectedCount, 3)
  assert.equal(before.body.data.selection.unselectedCount, 0)
  assert.equal(before.body.data.selection.allSelected, true)
  assert.deepEqual(before.body.data.selection.selected.map((row) => row.sourceId).sort(), ['1001', '1002', '1003'])
  const statusBefore = await statusTool.execute({})
  assert.equal(statusBefore.ok, true)
  assert.equal(statusBefore.watch.selection.selectedCount, 3, 'the Agent status tool reads the same saved selection')

  // 1) The settings page saves only the tick map through HTTP.
  const off = await callHttp('set_watch_rules', { patch: { folders: { '1002': { autoNote: false } } } })
  assert.equal(off.body.ok, true, JSON.stringify(off.body))
  const offData = off.body.data
  assert.equal(offData.rules.folders['1002'].autoNote, false)
  assert.equal(offData.selection.saved, true)
  assert.equal(offData.selection.selectedCount, 2)
  assert.equal(offData.selection.unselectedCount, 1)
  assert.equal(offData.selection.allSelected, false)
  assert.deepEqual(offData.selection.unselected.map((row) => ({ id: row.id, sourceId: row.sourceId, title: row.title })), [{ id: 'fav_1002', sourceId: '1002', title: '笔记软件' }])
  assert.equal(offData.workspaceSync.ok, true)
  assert.equal(offData.workspaceSync.skipped, false)
  assert.equal(offData.workspaceSync.visibleFolders, initialVisible - 1)
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1003'], 'unticking immediately unregisters only that folder workspace')
  assert.equal(plugin.state.workspace.folders.length, initialVisible - 1)
  assert.equal(fs.readFileSync(path.join(favoritesDir, 'fav_1002', 'keep-me.txt'), 'utf8'), '不随取消勾选删除')
  assert.ok(plugin.store.getCollection('fav_1002'), 'the local collection and its files are kept')

  const afterOff = await callHttp('get_watch_rules')
  assert.equal(afterOff.body.data.selection.unselectedCount, 1, 'reopening settings reads the saved opt-out')
  assert.deepEqual(afterOff.body.data.selection.unselected.map((row) => row.sourceId), ['1002'])
  const statusAfterOff = await statusTool.execute({})
  assert.deepEqual(statusAfterOff.watch.selection.unselected.map((row) => row.sourceId), ['1002'])
  const ruleAfterOff = await ruleTool.execute({ action: 'get' })
  assert.equal(ruleAfterOff.ok, true)
  assert.deepEqual(ruleAfterOff.selection.unselected.map((row) => row.sourceId), ['1002'])
  const foldersAfterOff = await foldersTool.execute({})
  assert.equal(foldersAfterOff.ok, true)
  assert.deepEqual(foldersAfterOff.selection.unselected.map((row) => row.sourceId), ['1002'])
  assert.equal(foldersAfterOff.folders.find((row) => row.sourceId === '1002').selected, false)

  // 2) Ticking it again through HTTP restores the workspace and re-attaches its remembered session.
  const on = await callHttp('set_watch_rules', { patch: { folders: { '1002': { autoNote: true } } } })
  assert.equal(on.body.ok, true, JSON.stringify(on.body))
  assert.equal(on.body.data.selection.selectedCount, 3)
  assert.equal(on.body.data.selection.allSelected, true)
  assert.equal(on.body.data.workspaceSync.ok, true)
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1002', 'fav_1003'])
  assert.deepEqual(attached.filter((row) => row.path === path.join(favoritesDir, 'fav_1002')).map((row) => row.sid), ['sid_keep_1002'])
  assert.equal(fs.readFileSync(path.join(favoritesDir, 'fav_1002', 'keep-me.txt'), 'utf8'), '不随取消勾选删除')

  // 3) An Agent saving the same rule through the tool refreshes the host mirror too.
  const ruleSet = await ruleTool.execute({ action: 'set', patch: { folders: { '1003': { autoNote: false } } } })
  assert.equal(ruleSet.ok, true, JSON.stringify(ruleSet))
  assert.deepEqual(ruleSet.selection.unselected.map((row) => row.sourceId), ['1003'])
  assert.equal(ruleSet.selection.selectedCount, 2)
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1002'], 'the Agent rule tool keeps the host sidebar in step')
  const statusAfterRuleSet = await statusTool.execute({})
  assert.deepEqual(statusAfterRuleSet.watch.selection.unselected.map((row) => row.sourceId), ['1003'])
})


test('orchestrator.run({allowDemo:false}) refuses the demo fixture and writes nothing', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo', demoFallback: true, editorial: LEGACY_EDITORIAL }
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })

  const refused = await orchestrator.run({
    request: '关于辣子鸡的教程',
    allowDemo: false,
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'LIVE_EVIDENCE_UNAVAILABLE')
  assert.deepEqual(store.listNotes(), [])
  assert.equal(fs.existsSync(path.join(store.paths.dataRoot, 'notes')), true)

  // The old default is unchanged: an explicit demo run still works.
  const demo = await orchestrator.run({ request: '关于辣子鸡的教程' })
  assert.equal(demo.ok, true)
  assert.equal(demo.demo, true)
  assert.equal(store.listNotes().length, 1)
})

// ---------------------------------------------------------------------------
// createApiHandler guard
// ---------------------------------------------------------------------------

test('createApiHandler refuses to build without its dependencies', () => {
  assert.throws(() => createApiHandler({}), /store, orchestrator, account and paths/)
})

// Cold start: the saved per-folder tick selection must still drive the host
// sidebar mirror when a fresh plugin instance starts from disk.
test('cold start keeps unticked favourite folders out of the host workspace mirror', async (t) => {
  const workspacePath = tempDir(t)
  const seedStore = createStore({ workspacePath, now: fixedNow })
  const stamp = '2026-12-10T05:00:00.000Z'
  const favoritesDir = path.resolve(seedStore.paths.favoritesDir)
  for (const [sourceId, title] of [[1001, '餐饮'], [1002, '笔记软件'], [1003, 'NAS 相关']]) {
    const id = 'fav_' + sourceId
    seedStore.saveCollection({ schemaVersion: 1, id, source: 'bilibili', sourceId, title, kind: 'favorite', entries: [], fetchedAt: stamp, updatedAt: stamp, local: { dirName: id, ownerMid: 1001 } })
    fs.mkdirSync(path.join(favoritesDir, id), { recursive: true })
  }
  const profilesFile = path.join(seedStore.paths.localDir, 'account-profiles.json')
  fs.mkdirSync(path.dirname(profilesFile), { recursive: true })
  fs.writeFileSync(profilesFile, JSON.stringify({ v: 1, activeMid: 1001, accounts: [{ mid: 1001, uname: '演示用户', addedAt: stamp, lastActiveAt: stamp }] }), 'utf8')
  const registryRows = []
  let seq = 0
  const registry = {
    list: () => registryRows.map((row) => ({ ...row })),
    create: async (target, title) => {
      const canonical = path.resolve(String(target))
      let row = registryRows.find((item) => path.resolve(item.path) === canonical)
      if (!row) { seq += 1; row = { id: 'ws_auto_' + seq, path: canonical, title }; registryRows.push(row) }
      return { ...row, attachSession: async () => {} }
    },
    delete: async (id) => { const index = registryRows.findIndex((row) => row.id === id); if (index >= 0) registryRows.splice(index, 1) },
  }
  const folderNames = () => registryRows.filter((row) => path.dirname(path.resolve(row.path)) === favoritesDir && path.basename(path.resolve(row.path)).startsWith('fav_')).map((row) => path.basename(path.resolve(row.path))).sort()
  const fake1 = makeFakeContext(t, { workspacePath, registry })
  await apply(fake1.ctx, { workspacePath, workspaceTitle: '知库测试', demoFallback: true, accountWrites: false })
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1002', 'fav_1003'])
  const call1 = (action, payload = {}) => invoke(fake1.routes[0].handler, { headers: jsonHeaders(), body: JSON.stringify({ action, payload }) })
  const saved = await call1('set_watch_rules', { patch: { folders: { '1002': { autoNote: false } } } })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1003'])
  for (const dispose of fake1.effects) if (typeof dispose === 'function') dispose()
  const fake2 = makeFakeContext(t, { workspacePath, registry })
  await apply(fake2.ctx, { workspacePath, workspaceTitle: '知库测试', demoFallback: true, accountWrites: false })
  const plugin2 = getLastState()
  const rulesAfter = plugin2.watch.getRules()
  assert.equal(rulesAfter.folders['1002'].autoNote, false, 'the fresh instance reads the saved rule from disk')
  assert.notEqual(rulesAfter.folders['1001']?.autoNote, false, 'an unconfigured folder keeps the default selected state after restart')
  assert.deepEqual(folderNames(), ['fav_1001', 'fav_1003'], 'cold start must not re-register folders the user unticked')
  assert.equal(plugin2.state.workspace.folders.some((row) => row.title === '笔记软件'), false)
})
