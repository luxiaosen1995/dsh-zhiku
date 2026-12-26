/**
 * P2 integration tests: template generation bridge, snapshot collection with
 * low-res single-copy backup (D8), snapshot/template HTTP actions, tools and
 * settings. Offline only: fake fetchers and fake yt-dlp, no network, no real
 * account writes.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'

import {
  API_PATH,
  HTTP_ACTIONS,
  createApiHandler,
} from '../src/http.js'
import { createAccount } from '../src/account.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { registerTools } from '../src/tools.js'
import {
  DEFAULT_TEMPLATE_IDS,
  listTemplates,
  readTemplate,
  saveTemplate,
  seedDefaultTemplates,
  validateTemplateData,
} from '../src/templates.js'
import {
  readSnapshotManifest,
  readSnapshotSection,
  resolveSnapshotFile,
  summarizeSnapshots,
} from '../src/snapshots.js'
import {
  VIDEO_QUALITY_PROFILES,
  createSnapshotCollector,
  snapshotReferenceOf,
  snapshotSettingsOf,
} from '../src/snapshot-collect.js'
import { checkBodyPurity, validateNote } from '../src/contracts.js'

const ORIGIN = 'http://127.0.0.1:17100'
const BVID = 'BV1cZWu6ZENJ'
const BVID2 = 'BV1xx411c7mD'
const fixedNow = () => new Date('2026-12-16T04:00:00.000Z')
const LEGACY_EDITORIAL = { assessment: { enabled: false }, synthesis: { enabled: false, tier: 'basic' } }

function tempDir(t, prefix = 'bili-notes-p2-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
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

function invokeAction(host, action, payload = {}) {
  return invoke(host.handler, {
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ action, payload }),
  })
}

function makeHost(t, options = {}) {
  const workspacePath = options.workspacePath ?? tempDir(t)
  const config = {
    mode: 'demo',
    demoFallback: true,
    accountWrites: false,
    editorial: LEGACY_EDITORIAL,
    workspacePath,
    ...options.config,
  }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, dataDirName: config.dataDirName, now: fixedNow })
  const collector =
    options.collector ??
    createSnapshotCollector({
      paths,
      config,
      now: fixedNow,
      fetchers: options.fetchers ?? {
        html: async () => ({ ok: false, code: 'HTML_FETCH_FAILED' }),
        videoBackup: false,
      },
      cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    })
  const orchestrator =
    options.orchestrator ??
    createOrchestrator({ store, config, now: fixedNow, snapshotCollector: collector })
  const account = createAccount({
    paths,
    config,
    now: fixedNow,
    sleep: async () => {},
    random: () => 0,
  })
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
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    state,
    webServer: { getOrigin: () => ORIGIN },
    depsProbe: async () => ({
      ok: true,
      checkedAt: fixedNow().toISOString(),
      deps: { web: { available: false }, asr: { available: false } },
      missing: ['web', 'asr'],
    }),
    collector,
    now: fixedNow,
    ...(options.saveSettings ? { saveSettings: options.saveSettings } : {}),
    ...(options.cookieProvider ? { cookieProvider: options.cookieProvider } : {}),
  })
  return { workspacePath, config, paths, store, orchestrator, account, state, handler, collector }
}

function makeNote(overrides = {}) {
  return {
    id: 'note_p2_tpl_001',
    title: 'P2 模板示例',
    template: 'cooking',
    templateId: 'recipe',
    templateVersion: 'sha256:test',
    templateData: {
      outcome: '复炸要听气泡',
      steps: [{ n: 1, text: '第一次下锅定型', claimId: 'claim_1' }],
    },
    createdAt: '2026-12-16T03:00:00.000Z',
    updatedAt: '2026-12-16T03:00:00.000Z',
    body: '第一次下锅定型。',
    claims: [{ id: 'claim_1', text: '第一次下锅定型。', citations: [] }],
    anchors: [],
    divergence: [],
    pending: [],
    sources: [],
    ...overrides,
  }
}

async function demoNoteId(host) {
  const run = await host.orchestrator.run({ request: '关于辣子鸡的教程' })
  assert.equal(run.ok, true, JSON.stringify(run))
  return run.noteId
}

// ---------------------------------------------------------------------------
// HTTP: templates + settings + bootstrap
// ---------------------------------------------------------------------------

test('P2 template HTTP actions seed defaults, save with history, detect stale and guard delete', async (t) => {
  const host = makeHost(t)

  const listed = await invokeAction(host, 'list_templates')
  assert.equal(listed.body.ok, true)
  const ids = listed.body.data.templates.map((row) => row.id).sort()
  assert.deepEqual(ids, [...DEFAULT_TEMPLATE_IDS].sort())
  assert.equal(listed.body.data.templates.every((row) => row.version.startsWith('sha256:')), true)
  for (const id of DEFAULT_TEMPLATE_IDS) {
    assert.equal(fs.existsSync(path.join(host.paths.templatesDir, `${id}.json`)), true)
    assert.equal(fs.existsSync(path.join(host.paths.templatesDir, `${id}.prompt.md`)), true)
  }

  const got = await invokeAction(host, 'get_template', { id: 'recipe' })
  assert.equal(got.body.ok, true)
  assert.equal(got.body.data.template.id, 'recipe')
  assert.equal(typeof got.body.data.prompt, 'string')
  assert.ok(got.body.data.prompt.length > 20)
  assert.equal(got.body.data.version, listed.body.data.templates.find((row) => row.id === 'recipe').version)

  const base = got.body.data.template
  const changed = { ...base, name: '做法型 · 改' }
  const saved = await invokeAction(host, 'save_template', {
    id: 'recipe',
    template: changed,
    prompt: '改过的提示词',
    baseVersion: got.body.data.version,
  })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  assert.notEqual(saved.body.data.version, got.body.data.version)
  assert.equal(saved.body.data.historyFile.includes('.history'), true)
  assert.equal(fs.existsSync(saved.body.data.historyFile), true)
  assert.equal(readTemplate(host.paths, 'recipe').template.name, '做法型 · 改')
  assert.equal(readTemplate(host.paths, 'recipe').prompt.trim(), '改过的提示词')

  const stale = await invokeAction(host, 'save_template', {
    id: 'recipe',
    template: base,
    prompt: '旧版本',
    baseVersion: got.body.data.version,
  })
  assert.equal(stale.body.ok, false)
  assert.equal(stale.body.error.code, 'TEMPLATE_STALE')

  const invalid = await invokeAction(host, 'save_template', {
    id: 'recipe',
    template: { id: 'recipe', name: '', kind: '', when: [], fields: [], evidence: {} },
    prompt: '',
  })
  assert.equal(invalid.body.ok, false)
  assert.equal(invalid.body.error.code, 'TEMPLATE_INVALID')

  const builtinDelete = await invokeAction(host, 'delete_template', {
    id: 'recipe',
    confirm: true,
  })
  assert.equal(builtinDelete.body.ok, false)
  assert.equal(builtinDelete.body.error.code, 'TEMPLATE_BUILTIN')

  const custom = await invokeAction(host, 'save_template', {
    id: 'study-card',
    template: {
      id: 'study-card',
      name: '学习卡',
      kind: '学习',
      when: ['学习'],
      fields: [
        { key: 'summary', label: '一句话', type: 'text', required: true },
        { key: 'points', label: '要点', type: 'list', max: 4, anchor: 'timecode' },
      ],
      evidence: { anchor: 'required' },
      prompt: 'study-card.prompt.md',
    },
    prompt: '请按学习卡填写',
  })
  assert.equal(custom.body.ok, true, JSON.stringify(custom.body))

  const unconfirmed = await invokeAction(host, 'delete_template', { id: 'study-card' })
  assert.equal(unconfirmed.body.ok, false)
  assert.equal(unconfirmed.body.error.code, 'TEMPLATE_CONFIRM_REQUIRED')

  // A note that references a template blocks its deletion.
  const noteId = await demoNoteId(host)
  const demoNote = host.store.getNote(noteId)
  const patched = { ...demoNote, templateId: 'study-card', templateVersion: custom.body.data.version }
  assert.equal(validateNote(patched).ok, true, JSON.stringify(validateNote(patched).errors))
  host.store.saveNote(patched)
  const referenced = await invokeAction(host, 'delete_template', { id: 'study-card', confirm: true })
  assert.equal(referenced.body.ok, false)
  assert.equal(referenced.body.error.code, 'TEMPLATE_IN_USE')

  const cleared = { ...patched, templateId: 'recipe', templateVersion: saved.body.data.version }
  host.store.saveNote(cleared)
  const deleted = await invokeAction(host, 'delete_template', { id: 'study-card', confirm: true })
  assert.equal(deleted.body.ok, true, JSON.stringify(deleted.body))
  assert.equal(fs.existsSync(path.join(host.paths.templatesDir, 'study-card.json')), false)
  assert.equal(readTemplate(host.paths, 'study-card').ok, false)
})

test('P2 bootstrap exposes templates, snapshots and settings; set_settings validates and persists', async (t) => {
  const savedPatches = []
  const host = makeHost(t, {
    saveSettings: async (patch) => {
      savedPatches.push(patch)
      return { ok: true, persisted: true, settings: mergeSettingsFor(host, patch) }
    },
  })
  const boot = await invokeAction(host, 'bootstrap')
  assert.equal(boot.body.ok, true)
  const data = boot.body.data
  assert.equal(Array.isArray(data.templates), true)
  assert.equal(data.templates.length, DEFAULT_TEMPLATE_IDS.length)
  assert.equal(typeof data.settings, 'object')
  assert.equal(data.settings.receiptDefaultOpen, true)
  assert.equal(data.settings.chatDefaultOpen, true)
  assert.equal(data.settings.snapshot.enabled, true)
  assert.equal(data.settings.snapshot.videoBackup, true)
  assert.equal(data.settings.snapshot.hotCommentsLimit, 100)
  assert.equal(typeof data.snapshots, 'object')
  assert.equal(data.snapshots.totals.count, 0)

  const saved = await invokeAction(host, 'set_settings', {
    receiptDefaultOpen: false,
    snapshot: { videoBackup: false, enabled: true },
  })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  assert.equal(saved.body.data.settings.receiptDefaultOpen, false)
  assert.equal(saved.body.data.settings.snapshot.videoBackup, false)
  assert.deepEqual(savedPatches, [
    { reading: { receiptDefaultOpen: false }, snapshot: { videoBackup: false, enabled: true } },
  ])

  const chatSaved = await invokeAction(host, 'set_settings', { chatDefaultOpen: false })
  assert.equal(chatSaved.body.ok, true, JSON.stringify(chatSaved.body))
  assert.equal(chatSaved.body.data.settings.chatDefaultOpen, false)
  assert.deepEqual(savedPatches[savedPatches.length - 1], { reading: { chatDefaultOpen: false } })
  const bothSaved = await invokeAction(host, 'set_settings', {
    reading: { receiptDefaultOpen: true, chatDefaultOpen: true },
  })
  assert.equal(bothSaved.body.ok, true, JSON.stringify(bothSaved.body))
  assert.deepEqual(savedPatches[savedPatches.length - 1], {
    reading: { receiptDefaultOpen: true, chatDefaultOpen: true },
  })
  const badChat = await invokeAction(host, 'set_settings', { chatDefaultOpen: 'no' })
  assert.equal(badChat.status, 400)
  assert.equal(badChat.body.error.code, 'INVALID_CHAT_DEFAULT_OPEN')
  const chatMismatch = await invokeAction(host, 'set_settings', {
    reading: { chatDefaultOpen: true },
    chatDefaultOpen: false,
  })
  assert.equal(chatMismatch.status, 400)
  assert.equal(chatMismatch.body.error.code, 'INVALID_SETTINGS')

  const badBool = await invokeAction(host, 'set_settings', { receiptDefaultOpen: 'no' })
  assert.equal(badBool.status, 400)
  assert.equal(badBool.body.error.code, 'INVALID_RECEIPT_DEFAULT_OPEN')
  const badLimit = await invokeAction(host, 'set_settings', {
    snapshot: { hotCommentsLimit: 200 },
  })
  assert.equal(badLimit.status, 400)
  assert.equal(badLimit.body.error.code, 'INVALID_HOT_COMMENTS_LIMIT')
  const unknown = await invokeAction(host, 'set_settings', { snapshot: { nope: 1 } })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error.code, 'INVALID_SNAPSHOT_SETTINGS')

  const noWriter = makeHost(t)
  const unavailable = await invokeAction(noWriter, 'set_settings', { receiptDefaultOpen: false })
  assert.equal(unavailable.status, 409)
  assert.equal(unavailable.body.error.code, 'SETTINGS_UNAVAILABLE')
})

test('P2 videoQuality profiles drive settings, describeSettings and set_settings', async (t) => {
  const patches = []
  const host = makeHost(t, {
    saveSettings: async (patch) => {
      patches.push(patch)
      return { ok: true, persisted: true, settings: mergeSettingsFor(host, patch) }
    },
  })
  const boot = await invokeAction(host, 'bootstrap')
  assert.equal(boot.body.ok, true)
  assert.equal(boot.body.data.settings.snapshot.videoQuality, 'space')
  assert.equal(boot.body.data.settings.snapshot.videoMaxHeight, 480)
  assert.equal(boot.body.data.settings.snapshot.videoBitrateKbps, 700)
  assert.deepEqual(VIDEO_QUALITY_PROFILES, {
    space: { videoMaxHeight: 480, videoBitrateKbps: 700 },
    balanced: { videoMaxHeight: 720, videoBitrateKbps: 1500 },
    hd: { videoMaxHeight: 1080, videoBitrateKbps: 3000 },
    ultra: { videoMaxHeight: 2160, videoBitrateKbps: 5000 },
  })

  const saved = await invokeAction(host, 'set_settings', { snapshot: { videoQuality: 'hd' } })
  assert.equal(saved.body.ok, true, JSON.stringify(saved.body))
  assert.deepEqual(patches, [{ snapshot: { videoQuality: 'hd' } }])
  assert.equal(saved.body.data.settings.snapshot.videoQuality, 'hd')
  assert.equal(saved.body.data.settings.snapshot.videoMaxHeight, 1080)
  assert.equal(saved.body.data.settings.snapshot.videoBitrateKbps, 3000)
  for (const bad of ['4k', '', null, 720, 'HD']) {
    const res = await invokeAction(host, 'set_settings', { snapshot: { videoQuality: bad } })
    assert.equal(res.status, 400, String(bad))
    assert.equal(res.body.error.code, 'INVALID_VIDEO_QUALITY')
  }
  for (const [quality, height, bitrate] of [
    ['space', 480, 700],
    ['balanced', 720, 1500],
    ['hd', 1080, 3000],
    ['ultra', 2160, 5000],
  ]) {
    const settings = snapshotSettingsOf({ snapshot: { videoQuality: quality } })
    assert.equal(settings.videoQuality, quality)
    assert.equal(settings.videoMaxHeight, height)
    assert.equal(settings.videoBitrateKbps, bitrate)
  }
  const legacyExact = snapshotSettingsOf({
    snapshot: { videoMaxHeight: 1080, videoBitrateKbps: 3000 },
  })
  assert.equal(legacyExact.videoQuality, 'hd')
  assert.equal(legacyExact.videoMaxHeight, 1080)
  assert.equal(legacyExact.videoBitrateKbps, 3000)
  const legacyHeight = snapshotSettingsOf({ snapshot: { videoMaxHeight: 720 } })
  assert.equal(legacyHeight.videoQuality, 'balanced')
  assert.equal(legacyHeight.videoMaxHeight, 720)
  assert.equal(legacyHeight.videoBitrateKbps, 700)
  const defaults = snapshotSettingsOf({})
  assert.equal(defaults.videoQuality, 'space')
  assert.equal(defaults.videoMaxHeight, 480)
  assert.equal(defaults.videoBitrateKbps, 700)
  const invalidQuality = snapshotSettingsOf({
    snapshot: { videoQuality: '4k', videoMaxHeight: 900, videoBitrateKbps: 1200 },
  })
  assert.equal(invalidQuality.videoQuality, 'space')
  assert.equal(invalidQuality.videoMaxHeight, 900)
  assert.equal(invalidQuality.videoBitrateKbps, 1200)
})

function mergeSettingsFor(host, patch) {
  const reading = { receiptDefaultOpen: true, chatDefaultOpen: true, ...(host.config.reading ?? {}), ...(patch.reading ?? {}) }
  const snapshot = {
    enabled: true,
    videoBackup: true,
    hotCommentsLimit: 100,
    ...(host.config.snapshot ?? {}),
    ...(patch.snapshot ?? {}),
  }
  return { reading, snapshot }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

test('P2 bili_notes.templates tool lists, reads, writes and refuses invalid input', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo', accountWrites: false, editorial: LEGACY_EDITORIAL }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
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
    account: { status: () => ({ gates: {}, state: 'off' }) },
    store,
    paths,
    config,
    state: { scopeUnverified: false, http: 'registered' },
    workspaceRoot: paths.dataRoot,
    now: fixedNow,
  })
  assert.equal(tools.names.includes('bili_notes.templates'), true)
  const tool = registered.find((row) => row.name === 'bili_notes.templates')

  const listed = await tool.execute({ action: 'list' })
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.equal(listed.templates.length, DEFAULT_TEMPLATE_IDS.length)

  const read = await tool.execute({ action: 'read', id: 'cornell' })
  assert.equal(read.ok, true)
  assert.equal(read.template.id, 'cornell')
  assert.ok(read.prompt.length > 20)

  const missing = await tool.execute({ action: 'read', id: 'does-not-exist' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'TEMPLATE_NOT_FOUND')

  const wrote = await tool.execute({
    action: 'write',
    id: 'weekly-review',
    template: {
      id: 'weekly-review',
      name: '周复盘',
      kind: '复盘',
      when: ['复盘'],
      fields: [{ key: 'summary', label: '本周结论', type: 'text', required: true }],
      evidence: { anchor: 'optional' },
      prompt: 'weekly-review.prompt.md',
    },
    prompt: '用三句话总结本周',
  })
  assert.equal(wrote.ok, true, JSON.stringify(wrote))
  assert.ok(wrote.version.startsWith('sha256:'))
  assert.equal(readTemplate(paths, 'weekly-review').template.name, '周复盘')

  const bad = await tool.execute({
    action: 'write',
    id: 'bad-template',
    template: { id: 'bad-template', name: '坏模板', kind: '', when: [], fields: [] },
    prompt: '',
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'TEMPLATE_INVALID')

  const badAction = await tool.execute({ action: 'explode' })
  assert.equal(badAction.ok, false)
  assert.equal(badAction.code, 'INVALID_ACTION')
})

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

function fakeFetchers(overrides = {}) {
  return {
    // Demo notes intentionally have aid/cid 0; supply deterministic metadata
    // so the refresh tests stay offline instead of falling back to the live API.
    meta: async () => ({
      ok: true,
      aid: 117591288843426,
      cid: 333444555,
      title: '快照示例视频',
      owner: '演示 UP',
      durationSec: 120,
    }),
    html: async () => ({
      ok: true,
      text:
        '<html><head><script>alert(1)</script><link rel="stylesheet" href="https://cdn.example/x.css"></head>' +
        '<body onload="evil()"><h1>标题</h1><a href="javascript:alert(2)">x</a>' +
        '<img src="https://img.example/cover.jpg" alt="封面"><p>正文</p></body></html>',
    }),
    subtitles: async () => ({
      ok: true,
      provenance: 'official',
      lines: [
        { start: 0, end: 2, text: '第一句字幕' },
        { start: 2, end: 4, text: '第二句字幕' },
      ],
    }),
    danmaku: async () => ({
      ok: true,
      rows: [
        { t: 0.5, text: '弹幕一' },
        { t: 1.5, text: '弹幕二' },
      ],
    }),
    hotComments: async () => ({
      ok: true,
      items: Array.from({ length: 105 }, (_, index) => ({
        rpid: 1000 + index,
        user: '用户' + index,
        message: '热评内容 ' + index,
        like: 200 - index,
        replies:
          index < 3
            ? [
                { rpid: 9000 + index, user: '楼中楼' + index, message: '回复 ' + index },
                { rpid: 9500 + index, user: '楼中楼B' + index, message: '回复B ' + index },
              ]
            : [],
        repliesCount: index < 3 ? 2 : 0,
      })),
    }),
    videoBackup: false,
    ...overrides,
  }
}

function makeSourceNote(bvid = BVID) {
  return {
    id: 'note_p2_snapshot_001',
    title: '快照示例',
    template: 'cooking',
    source: {
      bvid,
      aid: 778899,
      cid: 445566,
      title: '快照示例视频',
      owner: '演示 UP',
      durationSec: 120,
      url: `https://www.bilibili.com/video/${bvid}`,
    },
  }
}

test('P2 collector writes a complete snapshot with sanitized HTML, 100 hot comments plus sub-replies and a single low-res backup', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo' }
  const paths = resolvePaths(config)
  const collector = createSnapshotCollector({
    paths,
    config,
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({
      videoBackup: async ({ tempDir }) => {
        const target = path.join(tempDir, 'lowres.mp4')
        fs.mkdirSync(tempDir, { recursive: true })
        fs.writeFileSync(target, Buffer.alloc(4096, 7))
        return { ok: true, path: target, width: 854, height: 480, durationSec: 120 }
      },
    }),
  })
  assert.equal(collector.isAvailable(), true)

  const result = await collector.collectForNote({
    note: makeSourceNote(),
    bvid: BVID,
    p: 1,
    capturedAt: '2026-12-16T04:05:00.000Z',
    reason: 'test',
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'ok', JSON.stringify(result.warnings))
  assert.equal(result.counts.hotCommentsLimit, 100)
  assert.equal(result.counts.hotCommentsCaptured, 100)
  assert.equal(result.counts.repliesCaptured, 6)
  assert.equal(result.counts.repliesNotCounted, true)
  assert.equal(result.counts.subtitles, 2)
  assert.equal(result.counts.danmaku, 2)
  assert.equal(result.videoBackup.status, 'ok')
  assert.equal(result.videoBackup.height, 480)
  assert.equal(result.videoBackup.bytes, 4096)

  const dir = result.dir
  assert.equal(fs.existsSync(path.join(dir, 'page.html')), true)
  const html = fs.readFileSync(path.join(dir, 'page.html'), 'utf8')
  assert.equal(/<script/i.test(html), false)
  assert.equal(/onload\s*=/i.test(html), false)
  assert.equal(/javascript:/i.test(html), false)
  assert.equal(/cdn\.example/.test(html), false)
  assert.equal(html.includes('正文'), true)

  const subtitles = JSON.parse(fs.readFileSync(path.join(dir, 'subtitles.json'), 'utf8'))
  assert.equal(subtitles.lines.length, 2)
  assert.equal(subtitles.provenance, 'official')

  const hot = JSON.parse(fs.readFileSync(path.join(dir, 'hot-comments.json'), 'utf8'))
  assert.equal(hot.items.length, 100)
  assert.equal(hot.items[0].replies.length, 2)
  assert.equal(hot.items[99].replies.length, 0)

  const videoPath = path.join(dir, 'video', 'backup-480p.mp4')
  assert.equal(fs.existsSync(videoPath), true)
  assert.equal(fs.statSync(videoPath).size, 4096)
  // The reading UI plays the local backup through the authenticated JSON
  // bridge: section=video returns the exact bytes (never a file:// path).
  const videoHost = makeHost(t, { workspacePath, collector })
  const videoResponse = await invokeAction(videoHost, 'get_snapshot', {
    bvid: BVID,
    p: 1,
    capturedAt: '2026-12-16T04:05:00.000Z',
    section: 'video',
  })
  assert.equal(videoResponse.status, 200)
  assert.equal(videoResponse.body.ok, true, JSON.stringify(videoResponse.body))
  assert.equal(videoResponse.body.data.section, 'video')
  assert.equal(videoResponse.body.data.mime, 'video/mp4')
  assert.equal(videoResponse.body.data.bytes, 4096)
  assert.deepEqual(Buffer.from(videoResponse.body.data.base64, 'base64'), Buffer.alloc(4096, 7))
  const missingVideo = await invokeAction(videoHost, 'get_snapshot', {
    bvid: BVID,
    p: 2,
    section: 'video',
  })
  assert.equal(missingVideo.body.ok, false)
  assert.equal(missingVideo.body.error.code, 'SNAPSHOT_VIDEO_NOT_FOUND')

  // D8: single copy only — nothing duplicated under 收藏夹 or elsewhere.
  const copies = []
  for (const root of [workspacePath]) {
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.mp4')) copies.push(path.relative(workspacePath, full))
      }
    }
    walk(root)
  }
  assert.deepEqual(copies.length, 1)
  assert.ok(copies[0].endsWith(path.join('video', 'backup-480p.mp4')))

  const resolved = resolveSnapshotFile(paths, {
    bvid: BVID,
    p: 1,
    capturedAt: '2026-12-16T04:05:00.000Z',
    file: 'video/backup-480p.mp4',
  })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(path.resolve(resolved.path), path.resolve(videoPath))

  const manifestRead = readSnapshotManifest(paths, { bvid: BVID, p: 1 })
  assert.equal(manifestRead.ok, true)
  assert.equal(manifestRead.manifest.counts.hotCommentsCaptured, 100)
  assert.equal(manifestRead.manifest.videoBackup.status, 'ok')
  assert.equal(manifestRead.manifest.complete.hotComments, true)

  const hotPage = readSnapshotSection(paths, { bvid: BVID, p: 1 }, 'hot', { offset: 0, limit: 5 })
  assert.equal(hotPage.ok, true)
  assert.equal(hotPage.total, 100)
  assert.equal(hotPage.repliesNotCounted, true)
  assert.equal(hotPage.items.length, 5)

  const subsPage = readSnapshotSection(paths, { bvid: BVID, p: 1 }, 'subtitles', { offset: 1, limit: 1 })
  assert.equal(subsPage.ok, true)
  assert.equal(subsPage.items.length, 1)

  const summary = summarizeSnapshots(paths)
  assert.equal(summary.totals.count, 1)
  assert.ok(summary.totals.videoBytes >= 4096)
  assert.equal(summary.items[0].status, 'ok')

  const ref = snapshotReferenceOf(result.manifest)
  assert.equal(ref.bvid, BVID)
  assert.equal(ref.videoBackup, 'ok')
  assert.equal(typeof ref.hash, 'string')
})

test('P2 collector records video backup failures and skip states honestly', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo' }
  const paths = resolvePaths(config)

  // No yt-dlp service: snapshot still succeeds; backup is failed with a code.
  const noYtdlp = createSnapshotCollector({
    paths,
    config,
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({ videoBackup: false }),
  })
  const partial = await noYtdlp.collectForNote({
    note: makeSourceNote(BVID),
    bvid: BVID,
    capturedAt: '2026-12-16T04:10:00.000Z',
  })
  assert.equal(partial.ok, true, JSON.stringify(partial))
  assert.equal(partial.videoBackup.status, 'failed')
  assert.equal(partial.videoBackup.code, 'DEPENDENCY_MISSING:yt-dlp')
  assert.equal(fs.existsSync(path.join(partial.dir, 'video', 'backup-480p.mp4')), false)
  assert.equal(fs.existsSync(path.join(partial.dir, 'hot-comments.json')), true)
  assert.equal(partial.warnings.some((row) => row.startsWith('VIDEO_BACKUP_FAILED')), true)

  // Video backup disabled: status off, no file, no warning.
  const offCollector = createSnapshotCollector({
    paths,
    config: { workspacePath, mode: 'demo', snapshot: { videoBackup: false } },
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({ videoBackup: false }),
  })
  const off = await offCollector.collectForNote({
    note: makeSourceNote(BVID2),
    bvid: BVID2,
    capturedAt: '2026-12-16T04:11:00.000Z',
  })
  assert.equal(off.ok, true)
  assert.equal(off.videoBackup.status, 'off')
  assert.equal(fs.existsSync(path.join(off.dir, 'video', 'backup-480p.mp4')), false)
  assert.equal(off.warnings.some((row) => row.startsWith('VIDEO_BACKUP_FAILED')), false)

  // No cookie and no fake fetchers: honest skipped result.
  const noCookie = createSnapshotCollector({
    paths,
    config,
    now: fixedNow,
    cookieProvider: async () => ({ ok: false, reason: 'NO_COOKIE' }),
  })
  const skipped = await noCookie.collectForNote({ note: makeSourceNote(BVID), bvid: BVID })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.code, 'SNAPSHOT_SKIPPED')
  assert.equal(skipped.reason, 'NO_COOKIE')
})

test('P2 videoQuality picks the backup filename and get_snapshot serves the actual file', async (t) => {
  const workspacePath = tempDir(t)
  const config = { workspacePath, mode: 'demo', snapshot: { videoQuality: 'hd' } }
  const paths = resolvePaths(config)
  const formats = []
  const collector = createSnapshotCollector({
    paths,
    config,
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({
      videoBackup: async ({ tempDir, format }) => {
        formats.push(format)
        const target = path.join(tempDir, 'hd.mp4')
        fs.mkdirSync(tempDir, { recursive: true })
        fs.writeFileSync(target, Buffer.alloc(6000, 11))
        return { ok: true, path: target, width: 1920, height: 1080, durationSec: 120 }
      },
    }),
  })
  const capturedAt = '2026-12-16T04:20:00.000Z'
  const result = await collector.collectForNote({
    note: makeSourceNote(),
    bvid: BVID,
    p: 1,
    capturedAt,
    reason: 'test',
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'ok', JSON.stringify(result.warnings))
  assert.deepEqual(formats, [{ maxHeight: 1080, maxBitrateKbps: 3000 }])
  assert.equal(result.videoBackup.status, 'ok')
  assert.equal(result.videoBackup.path, 'video/backup-1080p.mp4')
  const dir = result.dir
  assert.equal(fs.existsSync(path.join(dir, 'video', 'backup-1080p.mp4')), true)
  assert.equal(fs.existsSync(path.join(dir, 'video', 'backup-480p.mp4')), false)
  assert.equal(result.manifest.videoBackup.path, 'video/backup-1080p.mp4')
  assert.equal(result.bytes.video, 6000)
  assert.equal(summarizeSnapshots(paths).totals.videoBytes, 6000)
  const resolved = resolveSnapshotFile(paths, {
    bvid: BVID,
    p: 1,
    capturedAt,
    file: 'video/backup-1080p.mp4',
  })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))

  const host = makeHost(t, { workspacePath, config, collector })
  const video = await invokeAction(host, 'get_snapshot', {
    bvid: BVID,
    p: 1,
    capturedAt,
    section: 'video',
  })
  assert.equal(video.status, 200)
  assert.equal(video.body.ok, true, JSON.stringify(video.body))
  assert.equal(video.body.data.bytes, 6000)
  assert.deepEqual(Buffer.from(video.body.data.base64, 'base64'), Buffer.alloc(6000, 11))

  // Without a manifest the scan fallback still finds the actual backup file.
  fs.rmSync(path.join(dir, 'manifest.json'))
  const scanned = await invokeAction(host, 'get_snapshot', {
    bvid: BVID,
    p: 1,
    capturedAt,
    section: 'video',
  })
  assert.equal(scanned.body.ok, true, JSON.stringify(scanned.body))
  assert.equal(scanned.body.data.bytes, 6000)
})

test('P2 retryVideoBackup writes the current quality and replaces a legacy 480p backup', async (t) => {
  const workspacePath = tempDir(t)
  const spaceConfig = { workspacePath, mode: 'demo' }
  const paths = resolvePaths(spaceConfig)
  const spaceCollector = createSnapshotCollector({
    paths,
    config: spaceConfig,
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({
      videoBackup: async ({ tempDir }) => {
        const target = path.join(tempDir, 'low.mp4')
        fs.mkdirSync(tempDir, { recursive: true })
        fs.writeFileSync(target, Buffer.alloc(4096, 7))
        return { ok: true, path: target, width: 854, height: 480, durationSec: 120 }
      },
    }),
  })
  const capturedAt = '2026-12-16T04:30:00.000Z'
  const first = await spaceCollector.collectForNote({
    note: makeSourceNote(),
    bvid: BVID,
    p: 1,
    capturedAt,
  })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.manifest.videoBackup.path, 'video/backup-480p.mp4')
  const dir = first.dir
  const oldRead = readSnapshotManifest(paths, { bvid: BVID, p: 1, capturedAt })
  assert.equal(oldRead.ok, true)
  assert.equal(oldRead.manifest.videoBackup.path, 'video/backup-480p.mp4')

  const balancedConfig = {
    workspacePath,
    mode: 'demo',
    snapshot: { videoQuality: 'balanced' },
  }
  const retryFormats = []
  const retryCollector = createSnapshotCollector({
    paths,
    config: balancedConfig,
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({
      videoBackup: async ({ tempDir, format }) => {
        retryFormats.push(format)
        const target = path.join(tempDir, 'mid.mp4')
        fs.mkdirSync(tempDir, { recursive: true })
        fs.writeFileSync(target, Buffer.alloc(5000, 13))
        return { ok: true, path: target, width: 1280, height: 720, durationSec: 120 }
      },
    }),
  })
  const retried = await retryCollector.retryVideoBackup({
    bvid: BVID,
    p: 1,
    capturedAt,
    note: { snapshot: { bvid: BVID, p: 1, capturedAt } },
  })
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(retried.status, 'ok')
  assert.deepEqual(retryFormats, [{ maxHeight: 720, maxBitrateKbps: 1500 }])
  assert.equal(retried.manifest.videoBackup.path, 'video/backup-720p.mp4')
  assert.equal(fs.existsSync(path.join(dir, 'video', 'backup-720p.mp4')), true)
  assert.equal(fs.existsSync(path.join(dir, 'video', 'backup-480p.mp4')), false)
  assert.equal(retried.manifest.files['video/backup-480p.mp4'], undefined)
  assert.equal(retried.manifest.files['video/backup-720p.mp4'].bytes, 5000)
  const fresh = readSnapshotManifest(paths, { bvid: BVID, p: 1, capturedAt })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.manifest.videoBackup.path, 'video/backup-720p.mp4')
  const host = makeHost(t, { workspacePath, config: balancedConfig, collector: retryCollector })
  const video = await invokeAction(host, 'get_snapshot', {
    bvid: BVID,
    p: 1,
    capturedAt,
    section: 'video',
  })
  assert.equal(video.body.ok, true, JSON.stringify(video.body))
  assert.deepEqual(Buffer.from(video.body.data.base64, 'base64'), Buffer.alloc(5000, 13))
})

// ---------------------------------------------------------------------------
// HTTP: get_snapshot / refresh_snapshot + orchestrator auto snapshot
// ---------------------------------------------------------------------------

test('P2 snapshot HTTP actions page sections and refresh_snapshot attaches a snapshot reference to the note', async (t) => {
  const host = makeHost(t, {
    fetchers: fakeFetchers({
      videoBackup: async ({ tempDir }) => {
        const target = path.join(tempDir, 'lowres.mp4')
        fs.mkdirSync(tempDir, { recursive: true })
        fs.writeFileSync(target, Buffer.alloc(2048, 3))
        return { ok: true, path: target, width: 854, height: 480, durationSec: 120 }
      },
    }),
  })
  // makeHost's default collector uses the provided fetchers, but it was built
  // with a demo cookie provider; rebuild with a configured cookie so HTML and
  // sections are fetchable.
  host.collector = createSnapshotCollector({
    paths: host.paths,
    config: host.config,
    now: fixedNow,
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=test' }),
    fetchers: fakeFetchers({
      videoBackup: async ({ tempDir }) => {
        const target = path.join(tempDir, 'lowres.mp4')
        fs.mkdirSync(tempDir, { recursive: true })
        fs.writeFileSync(target, Buffer.alloc(2048, 3))
        return { ok: true, path: target, width: 854, height: 480, durationSec: 120 }
      },
    }),
  })
  // Wire the rebuilt collector into the handler through a second host.
  const handlerHost = makeHost(t, {
    workspacePath: host.workspacePath,
    collector: host.collector,
  })
  const noteId = await demoNoteId(handlerHost)

  const emptyBoot = await invokeAction(handlerHost, 'bootstrap')
  assert.equal(emptyBoot.body.data.snapshots.totals.count, 0)

  const refreshed = await invokeAction(handlerHost, 'refresh_snapshot', { noteId })
  assert.equal(refreshed.body.ok, true, JSON.stringify(refreshed.body))
  assert.equal(refreshed.body.data.manifest.counts.hotCommentsCaptured, 100)
  assert.equal(refreshed.body.data.noteUpdated, true)

  const noteAfter = handlerHost.store.getNote(noteId)
  assert.equal(noteAfter.snapshot.bvid, noteAfter.source.bvid)
  assert.equal(noteAfter.snapshot.videoBackup, 'ok')
  assert.equal(typeof noteAfter.snapshot.capturedAt, 'string')
  assert.equal(validateNote(noteAfter).ok, true, JSON.stringify(validateNote(noteAfter).errors))

  const boot = await invokeAction(handlerHost, 'bootstrap')
  assert.equal(boot.body.data.snapshots.totals.count, 1)
  const ref = noteAfter.snapshot

  const meta = await invokeAction(handlerHost, 'get_snapshot', {
    noteId,
    section: 'meta',
  })
  assert.equal(meta.body.ok, true, JSON.stringify(meta.body))
  assert.equal(meta.body.data.section, 'meta')
  assert.equal(meta.body.data.bvid, ref.bvid)
  assert.equal(meta.body.data.meta.bvid, ref.bvid)
  assert.equal(typeof meta.body.data.meta.htmlSecurity, 'object')

  const hot = await invokeAction(handlerHost, 'get_snapshot', {
    noteId,
    section: 'hot',
    offset: 10,
    limit: 5,
  })
  assert.equal(hot.body.ok, true, JSON.stringify(hot.body))
  assert.equal(hot.body.data.total, 100)
  assert.equal(hot.body.data.repliesNotCounted, true)
  assert.equal(hot.body.data.items.length, 5)
  assert.equal(hot.body.data.offset, 10)

  const subs = await invokeAction(handlerHost, 'get_snapshot', {
    bvid: ref.bvid,
    p: 1,
    capturedAt: ref.capturedAt,
    section: 'subtitles',
  })
  assert.equal(subs.body.ok, true)
  assert.equal(subs.body.data.items.length, 2)

  const dan = await invokeAction(handlerHost, 'get_snapshot', {
    bvid: ref.bvid,
    p: 1,
    section: 'danmaku',
  })
  assert.equal(dan.body.ok, true)
  assert.equal(dan.body.data.items.length, 2)

  const missing = await invokeAction(handlerHost, 'get_snapshot', {
    bvid: 'BV1zz411c7zz',
    section: 'meta',
  })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'SNAPSHOT_NOT_FOUND')

  const badSection = await invokeAction(handlerHost, 'get_snapshot', {
    noteId,
    section: 'nope',
  })
  assert.equal(badSection.status, 400)
  assert.equal(badSection.body.error.code, 'INVALID_INPUT')

  for (const action of [
    'list_templates',
    'get_template',
    'save_template',
    'delete_template',
    'get_snapshot',
    'refresh_snapshot',
    'set_settings',
  ]) {
    assert.equal(HTTP_ACTIONS.includes(action), true, action)
  }
})

test('P2 orchestrator auto-snapshot respects skip/disabled and reports template fallback', async (t) => {
  const workspacePath = tempDir(t)
  const config = { mode: 'demo', demoFallback: true, workspacePath, editorial: LEGACY_EDITORIAL, snapshot: { enabled: false } }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: fixedNow })
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const run = await orchestrator.run({ request: '关于辣子鸡的教程' })
  assert.equal(run.ok, true)
  const note = store.getNote(run.noteId)
  assert.equal(validateNote(note).ok, true, JSON.stringify(validateNote(note).errors))
  assert.equal(bootStyleCheck(run), true)
  assert.equal(run.snapshot.status, 'skipped')
  assert.equal(run.snapshot.code, 'SNAPSHOT_DEMO')
  assert.equal(snapshotSettingsOf({ snapshot: { enabled: false } }).enabled, false)
  assert.equal(snapshotSettingsOf({ snapshot: { videoBackup: false } }).videoBackup, false)
  assert.equal(orchestrator.status().settings.snapshot.videoQuality, 'space')
  assert.equal(orchestrator.status().settings.snapshot.videoMaxHeight, 480)
  assert.equal(run.templateId === null || typeof run.templateId === 'string', true)
  assert.ok(Array.isArray(run.warnings))
  assert.equal(Array.isArray(run.snapshotErrors), true)

  // Live template bridge fallback: a demo note never hits the network, but a
  // live run with an injected collector is covered by the collector tests; here
  // we assert the offline default carries the template fields and purity.
  seedDefaultTemplates(paths)
  const tpl = readTemplate(paths, 'recipe')
  assert.equal(tpl.ok, true)
  if (note.templateId) {
    const def = tpl.template
    assert.equal(tpl.template.id, 'recipe')
    assert.equal(validateTemplateData(def, note.templateData ?? {}, note.claims).ok, true)
  }
  assert.equal(checkBodyPurity(note.body).ok, true)
})

function bootStyleCheck(run) {
  return ['templateId', 'warnings', 'snapshot', 'snapshotErrors'].every((key) => key in run)
}
