/**
 * End-to-end acceptance for dsh-bili-notes.
 *
 * Run from the workspace root:
 *   node --test plugin/tests/acceptance.test.mjs
 *
 * Offline only: no socket, no credential, no live Bilibili request. Every test
 * owns a temporary workspace that is removed afterwards. The six blocks cover
 * the delivery claims that do not need a browser:
 *
 *   1. the offline demo produces 3 anchors / 2 pending / four projections / pure body;
 *   2. bundle export -> delete -> import preserves the note hash and pending;
 *   3. a disabled write gate reaches no transport and journals nothing;
 *   4. the TaskGraph reuses an unchanged evidence branch and skips refetching;
 *   5. the three tools are visible only under the workspace root;
 *   6. the real HTTP handler returns the JSON bootstrap envelope and rejects `run`.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import {
  PENDING_PROJECTIONS,
  checkBodyPurity,
  noteContentHash,
  validateNote,
} from '../src/contracts.js'
import { createStore } from '../src/store.js'
import { createAccount } from '../src/account.js'
import { DEFAULT_DATA_DIR_NAME, resolvePaths } from '../src/paths.js'
import { exportBundle, hashBundle, importBundle } from '../src/bundle.js'
import { createOrchestrator as createOrchestratorRaw, runDemo as runDemoRaw } from '../src/orchestrator.js'
import { SCOPED_TOOL_NAMES, registerTools } from '../src/tools.js'
import { API_PATH, createApiHandler } from '../src/http.js'

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const BVID = 'BV1cZWu6ZENJ'
const ORIGIN = 'http://127.0.0.1:17100'
const fixedNow = () => new Date('2026-12-10T05:00:00.000Z')

// Legacy tests in this file predate the 0.12 defaults (assessment/synthesis on).
// Opt out explicitly here so their old two-step / demo / fallback assertions keep
// their original meaning; editorial behavior is covered in editorial.test.mjs.
const LEGACY_EDITORIAL = { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } }
function legacyOptions(options = {}) {
  return { ...options, config: { editorial: LEGACY_EDITORIAL, ...(options.config ?? {}) } }
}
function createOrchestrator(options = {}) {
  return createOrchestratorRaw(legacyOptions(options))
}
function runDemo(options = {}) {
  return runDemoRaw(legacyOptions(options))
}


const SUBTITLE_ROWS = [
  { from: 12.5, to: 14.0, content: '鸡腿肉带皮切成两厘米见方。' },
  { from: 14.1, to: 16.0, content: '腌二十分钟让盐先进入肉里。' },
  { from: 21.0, to: 23.0, content: '辣椒先用温水泡软再下锅。' },
  { from: 35.0, to: 37.5, content: '第一次炸定型，第二次高温复炸。' },
]

const DANMAKU_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<i>',
  '<d p="12.5,1,25,16777215,1700000000,0,1847361,1">带皮更香</d>',
  '<d p="21.2,1,25,16777215,1700000002,0,1847363,3">泡软真的不容易糊</d>',
  '</i>',
].join('')

const REPLIES = [
  {
    content: { message: '按这个大小切，受热比较均匀。' },
    member: { uname: '小明', mid: 12345 },
    like: 37,
    floor: 1,
  },
]

function tempWorkspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-acceptance-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function seedDemo(workspacePath) {
  return runDemo({
    workspacePath,
    request: '关于辣子鸡的教程',
    now: fixedNow,
    config: { demoFallback: true },
  })
}

/** A compact Bilibili fetch mock: nav, player, subtitle body, danmaku, replies, view. */
function mockLiveFetch(calls = []) {
  return async (url) => {
    const target = String(url)
    calls.push(target)
    const respond = (body, contentType = 'application/json') =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': contentType },
      })
    if (/\/x\/web-interface\/nav/.test(target)) {
      return respond({
        code: -101,
        data: {
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      })
    }
    if (/\/x\/player\/(?:wbi\/)?v2/.test(target)) {
      return respond({
        code: 0,
        data: {
          subtitle: {
            subtitles: [
              {
                lan: 'zh-CN',
                lan_doc: '中文',
                subtitle_url: '//aisubtitle.hdslb.com/bfs/subtitle/acceptance.json',
              },
            ],
          },
        },
      })
    }
    if (/aisubtitle\.hdslb\.com/.test(target)) {
      return respond({ body: SUBTITLE_ROWS })
    }
    if (/comment\.bilibili\.com\/\d+\.xml/.test(target)) {
      return respond(DANMAKU_XML, 'text/plain')
    }
    if (/\/x\/v2\/reply/.test(target)) {
      return respond({ code: 0, data: { replies: REPLIES, page: { count: REPLIES.length } } })
    }
    if (/\/x\/web-interface\/view/.test(target)) {
      return respond({
        code: 0,
        data: {
          bvid: BVID,
          aid: 117591288843426,
          cid: 43486023081,
          title: '川味灶台：辣子鸡的油温与辣椒',
          owner: { name: '川味灶台', mid: 99 },
          duration: 522,
          desc: '验收用固定响应。',
          pic: '//i0.hdslb.com/bfs/archive/cover.jpg',
          pages: [{ cid: 43486023081, page: 1, part: 'P1', duration: 522 }],
        },
      })
    }
    return new Response(`no mock route for ${target}`, { status: 500 })
  }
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

// ---------------------------------------------------------------------------
// 1. Demo note
// ---------------------------------------------------------------------------

test('acceptance: demo run yields 3 anchors, 2 pending, four projections and a pure body', async (t) => {
  const workspacePath = tempWorkspace(t)
  const result = await seedDemo(workspacePath)

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'demo')
  assert.equal(result.demo, true)
  assert.equal(result.note.demo, true)
  assert.equal(result.note.anchors.length, 3)
  assert.equal(result.note.pending.length, 2)
  assert.equal(result.note.claims.length, 5)
  assert.equal(result.note.divergence.length, 1)
  assert.equal(result.note.divergence[0].neutral, true)
  assert.equal(result.note.divergence[0].sides.length, 2)

  const validation = validateNote(result.note)
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  assert.equal(validation.derived.pendingFourPlaces, true)
  assert.equal(validation.derived.bodyPure, true)

  assert.equal(checkBodyPurity(result.note.body).ok, true)
  for (const claim of result.note.claims) {
    assert.equal(checkBodyPurity(claim.text, claim.id).ok, true, claim.id)
  }

  assert.deepEqual([...PENDING_PROJECTIONS], ['body', 'index', 'card', 'export'])
  for (const entry of result.note.pending) {
    assert.deepEqual(Object.keys(entry.projections).sort(), [...PENDING_PROJECTIONS].sort())
    for (const projection of PENDING_PROJECTIONS) {
      assert.equal(entry.projections[projection], true, `${entry.claimId}/${projection}`)
    }
    assert.equal(typeof entry.reason, 'string')
    assert.ok(entry.reason.length > 0)
  }
  assert.equal(result.note.quality.pendingFourPlaces, true)

  // The note is on disk, both JSON and Markdown, plus one source snapshot per anchor.
  assert.equal(fs.existsSync(result.notePath), true)
  const dataRoot = path.join(workspacePath, DEFAULT_DATA_DIR_NAME)
  assert.equal(fs.existsSync(path.join(dataRoot, 'notes', `${result.noteId}.md`)), true)
  const store = createStore({ workspacePath, now: fixedNow })
  assert.equal(store.listNotes().length, 1)
  assert.equal(store.listSources().length, 3)
  assert.equal(store.readSource(result.note.anchors[0].id).quote, result.note.anchors[0].quote)
})

// ---------------------------------------------------------------------------
// 2. Bundle round-trip
// ---------------------------------------------------------------------------

test('acceptance: bundle export, delete and import preserve the note hash and pending', async (t) => {
  const workspacePath = tempWorkspace(t)
  const seeded = await seedDemo(workspacePath)
  assert.equal(seeded.ok, true)
  const store = createStore({ workspacePath, now: fixedNow })
  const originalHash = noteContentHash(store.readNote(seeded.noteId))
  const originalPending = structuredClone(store.readNote(seeded.noteId).pending)

  const exported = exportBundle(store, {
    noteId: seeded.noteId,
    bundleId: 'bundle_acceptance_001',
    now: fixedNow,
  })
  assert.equal(exported.ok, true, JSON.stringify(exported.errors ?? []))
  assert.equal(fs.existsSync(path.join(exported.path, 'manifest.json')), true)
  assert.equal(fs.existsSync(path.join(exported.path, 'checksums.sha256')), true)
  assert.equal(exported.manifest.missingSources.length, 0)
  assert.equal(hashBundle(exported.path), exported.hash)

  store.deleteNote(seeded.noteId)
  assert.equal(store.getNote(seeded.noteId), null)

  const imported = importBundle(store, { path: exported.path, now: fixedNow })
  assert.equal(imported.ok, true, JSON.stringify(imported.errors ?? []))
  assert.equal(imported.imported.length, 1)

  const restored = store.readNote(seeded.noteId)
  assert.equal(noteContentHash(restored), originalHash)
  assert.deepEqual(restored.pending, originalPending)
  assert.equal(restored.demo, true)
  assert.equal(restored.anchors.length, 3)

  const duplicate = importBundle(store, { path: exported.path, now: fixedNow })
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.imported.length, 0)
  assert.equal(duplicate.skipped.length, 1)
  assert.equal(duplicate.skipped[0].code, 'DUPLICATE_IDENTICAL')
  assert.equal(store.listNotes().length, 1)
})

// ---------------------------------------------------------------------------
// 3. Total write gate
// ---------------------------------------------------------------------------

test('acceptance: a disabled write gate sends no transport call and journals nothing', async (t) => {
  const workspacePath = tempWorkspace(t)
  const config = { workspacePath, accountWrites: false }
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
    now: fixedNow,
  })

  assert.equal(account.actions.length, 13)
  assert.equal(account.status().authenticated, false)
  assert.equal(account.status().gates.accountWrites, false)

  for (const action of ['fav-add', 'follow', 'toview-add', 'comment']) {
    const result = await account.writeAction({
      action,
      object: { bvid: BVID },
      confirm: [true, true],
    })
    assert.equal(result.ok, false, action)
    assert.equal(result.code, 'TOTAL_GATE_OFF', action)
    assert.equal(result.requestSent, false, action)
  }
  assert.equal(transportCalls, 0)
  assert.equal(fs.existsSync(path.join(paths.localDir, 'write-journal.json')), false)

  // The read-only surface is also refused, not faked, when no transport exists.
  const unconfigured = createAccount({ paths, config, now: fixedNow })
  const read = await unconfigured.authStatus()
  assert.equal(read.ok, false)
  assert.equal(read.code, 'NOT_CONFIGURED')
  assert.equal(read.requestSent, false)
})

// ---------------------------------------------------------------------------
// 4. TaskGraph reuse and branch skip
// ---------------------------------------------------------------------------

test('acceptance: TaskGraph reuses the unchanged evidence branch without refetching', async (t) => {
  const workspacePath = tempWorkspace(t)
  const calls = []
  const store = createStore({ workspacePath, now: fixedNow })
  const first = await createOrchestrator({
    store,
    now: fixedNow,
    fetchImpl: mockLiveFetch(calls),
  }).run({ request: `${BVID} 做成证据笔记` })

  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.mode, 'live')
  assert.equal(first.demo, false)
  assert.equal(first.note.anchors.length >= 3, true)
  const callsAfterFirst = calls.length
  assert.equal(callsAfterFirst >= 4, true)

  const journalBefore = JSON.parse(fs.readFileSync(store.paths.tasksFile, 'utf8'))
  assert.equal(journalBefore.nodes.every((node) => node.status === 'done'), true)

  // A rephrased request invalidates resolve/compose but not the evidence branch.
  const second = await createOrchestrator({
    store,
    now: () => new Date('2026-12-10T06:00:00.000Z'),
    fetchImpl: mockLiveFetch(calls),
  }).run({ request: `把 ${BVID} 整理成证据笔记` })

  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.graph.executed.includes('resolve'), true)
  for (const id of ['meta', 'subtitles', 'danmaku', 'comments']) {
    assert.equal(second.graph.reused.includes(id), true, `${id} should be reused`)
  }
  assert.equal(calls.length, callsAfterFirst, 'a reused branch must not hit the network')
  // Observed behavior: a reworded request starts a new journal, so it composes a
  // distinct note id for the same video while reusing the whole evidence branch.
  assert.notEqual(second.noteId, first.noteId)
  assert.equal(store.getNote(first.noteId).source.bvid, BVID)
  assert.equal(store.getNote(second.noteId).source.bvid, BVID)
  assert.equal(store.listNotes().length, 2)
  const journalAfter = JSON.parse(fs.readFileSync(store.paths.tasksFile, 'utf8'))
  assert.equal(journalAfter.nodes.some((node) => node.status === 'failed'), false)
})

// ---------------------------------------------------------------------------
// 5. Tool visibility scope
// ---------------------------------------------------------------------------

function makeToolContext({ workingDirectory, agents } = {}) {
  const registered = []
  const services = new Map()
  if (workingDirectory !== undefined) services.set('workingDirectory', workingDirectory)
  if (agents !== undefined) services.set('agents', { list: () => agents })
  const ctx = {
    get(name) {
      return services.get(name)
    },
    on() {
      return () => {}
    },
    tools: {
      register(definition, options) {
        registered.push({ definition, options })
        return () => {}
      },
    },
    logger: {},
  }
  const orchestrator = {
    mode: 'demo',
    run: async () => ({ ok: true }),
    kbSearch: () => ({ ok: true, hits: [] }),
    status: () => ({ ok: true, mode: 'demo', demoFallback: true, dataRoot: '', lastTask: null }),
  }
  const account = { status: () => ({ gates: { accountWrites: false }, actions: [] }) }
  return { ctx, registered, orchestrator, account }
}

function toolAgentAt(cwd) {
  const restrictions = []
  return {
    restrictions,
    agent: {
      session: { cwd },
      ctx: {
        tools: {
          restrict(filter) {
            restrictions.push(filter)
            return () => {}
          },
        },
      },
    },
  }
}

test('acceptance: the six tools are registered, heavy ones restricted to the B站笔记 data root', (t) => {
  const workspacePath = tempWorkspace(t)
  const notesRoot = path.join(workspacePath, DEFAULT_DATA_DIR_NAME)
  const inside = path.join(notesRoot, 'notes', 'nested')
  const outside = path.dirname(workspacePath)
  const repoAgent = toolAgentAt(workspacePath)

  const scoped = makeToolContext({
    workingDirectory: { get: (session) => session?.cwd },
    agents: [repoAgent.agent],
  })
  const tools = registerTools(scoped.ctx, {
    orchestrator: scoped.orchestrator,
    account: scoped.account,
    store: {},
    config: { workspacePath },
    state: {},
    workspaceRoot: notesRoot,
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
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
  assert.equal(scoped.registered.length, 15)
  for (const row of scoped.registered) {
    assert.equal(row.definition.parameters.type, 'object')
    assert.equal(row.definition.output.schema.type, 'object')
    assert.equal(typeof row.definition.execute, 'function')
  }
  // The 0.3 registry takes one argument; `{when}` was removed.
  for (const row of scoped.registered) assert.equal(row.options, undefined)
  // The code checkout is not the data root: heavy tools are denied there.
  assert.deepEqual(repoAgent.restrictions, [{ deny: [...SCOPED_TOOL_NAMES] }])

  const insideAgent = toolAgentAt(inside)
  tools.applyAgentToolScope(insideAgent.agent)
  assert.equal(insideAgent.restrictions.length, 0)
  const notesRootAgent = toolAgentAt(notesRoot)
  tools.applyAgentToolScope(notesRootAgent.agent)
  assert.equal(notesRootAgent.restrictions.length, 0)
  const outsideAgent = toolAgentAt(outside)
  tools.applyAgentToolScope(outsideAgent.agent)
  assert.deepEqual(outsideAgent.restrictions, [{ deny: [...SCOPED_TOOL_NAMES] }])

  // Without the workingDirectory service the tools stay visible but the weaker
  // guarantee is reported rather than silently claimed.
  const unscoped = makeToolContext({ agents: [] })
  const state = {}
  const tools2 = registerTools(unscoped.ctx, {
    orchestrator: unscoped.orchestrator,
    account: unscoped.account,
    store: {},
    config: { workspacePath },
    state,
    workspaceRoot: notesRoot,
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
  })
  assert.equal(unscoped.registered.length, 15)
  assert.equal(unscoped.registered.every((row) => row.options === undefined), true)
  assert.equal(state.scopeUnverified, true)
  assert.equal(tools2.names.length, 15)
})

// ---------------------------------------------------------------------------
// 6. HTTP bootstrap envelope
// ---------------------------------------------------------------------------

test('acceptance: the HTTP route returns the JSON bootstrap envelope and rejects run', async (t) => {
  const workspacePath = tempWorkspace(t)
  const seeded = await seedDemo(workspacePath)
  assert.equal(seeded.ok, true)

  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, config: { mode: 'demo' }, now: fixedNow })
  const account = createAccount({ paths, config, now: fixedNow })
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config: { ...config, mode: 'demo' },
    state: { scopeUnverified: false, http: 'registered', workspace: { path: paths.dataRoot, registered: true } },
    webServer: { getOrigin: () => ORIGIN },
    depsProbe: async () => ({ ok: true, checkedAt: fixedNow().toISOString(), deps: {}, missing: [] }),
    now: fixedNow,
  })

  const response = await invoke(handler, {
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ action: 'bootstrap', payload: {} }),
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.body.ok, true)
  const data = response.body.data
  assert.equal(data.workspace.path, paths.dataRoot)
  assert.equal(data.workspace.dataRoot, path.join(workspacePath, DEFAULT_DATA_DIR_NAME))
  assert.equal(data.workspace.projectRoot, workspacePath)
  assert.equal(data.gates.accountWrites, false)
  assert.equal(data.mode, 'demo')
  assert.equal(data.notes.length, 1)
  assert.equal(data.status.mode, 'demo')
  assert.equal(Array.isArray(data.tasks), true)
  assert.equal(data.tasks.length, 1)
  assert.equal(data.tasks[0].nodes.length >= 1, true)

  // `run` is an Agent tool, never an HTTP action.
  const rejected = await invoke(handler, {
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ action: 'run', payload: { request: '辣子鸡' } }),
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.ok, false)
  assert.equal(rejected.body.error.code, 'UNKNOWN_ACTION')
  assert.equal(createStore({ workspacePath, now: fixedNow }).listNotes().length, 1)

  // Protocol guards keep the envelope shape.
  const wrongMethod = await invoke(handler, { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.ok, false)

  const wrongOrigin = await invoke(handler, {
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ action: 'bootstrap', payload: {} }),
  })
  assert.equal(wrongOrigin.status, 403)
  assert.equal(wrongOrigin.body.error.code, 'FORBIDDEN_ORIGIN')
})

// ---------------------------------------------------------------------------
// Bonus: demo fallback is opt-in
// ---------------------------------------------------------------------------

test('acceptance: demoFallback stays opt-in and the refusal is structured', async (t) => {
  const workspacePath = tempWorkspace(t)
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    return new Response(JSON.stringify({ code: -404, message: 'not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, now: fixedNow, fetchImpl })
  const result = await orchestrator.run({ request: `${BVID} 做成证据笔记` })

  assert.equal(result.ok, false)
  assert.equal(result.code, 'LIVE_EVIDENCE_UNAVAILABLE')
  assert.equal(store.listNotes().length, 0)
  assert.equal(calls.length > 0, true)
  assert.equal(typeof result.reason.code, 'string')
})

// ---------------------------------------------------------------------------
// Fixture integrity
// ---------------------------------------------------------------------------

test('acceptance: the demo fixture is valid and byte-stable', () => {
  const fixturePath = path.join(import.meta.dirname, '..', 'fixtures', 'demo-lajizi.json')
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  assert.equal(validateNote(fixture).ok, true)
  assert.equal(fixture.anchors.length, 3)
  assert.equal(fixture.pending.length, 2)
  assert.equal(fixture.demo, true, 'the fixture is declared demo material, never evidence')
  assert.match(fixture.quality.hash, /^sha256:[0-9a-f]{64}$/)
})
