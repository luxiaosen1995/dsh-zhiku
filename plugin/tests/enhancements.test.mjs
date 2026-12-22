import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { createApiHandler, API_PATH } from '../src/http.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createAccount } from '../src/account.js'
import { resolvePaths } from '../src/paths.js'
import { writeSnapshotFiles } from '../src/snapshots.js'
import { versionsSettingsOf } from '../src/versions.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'))
const BVID = DEMO.source.bvid
const CAPTURED = '2026-12-19T04:00:00.000Z'
const ORIGIN = 'http://127.0.0.1:17300'
const fixedNow = () => new Date('2026-12-19T04:00:00.000Z')

function createMockResponse() {
  const chunks = []
  return {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value },
    getHeader(name) { return this.headers[String(name).toLowerCase()] },
    end(value) {
      if (value !== undefined && value !== null) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(String(value)))
      this.bodyText = Buffer.concat(chunks).toString('utf8')
      this.writableEnded = true
    },
  }
}

async function invoke(handler, { headers = {}, body = '' } = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'; request.url = API_PATH; request.headers = { ...headers }
  request.push(Buffer.from(body, 'utf8')); request.push(null)
  const response = createMockResponse()
  try { await handler(request, response) } finally { request.destroy() }
  let parsed = null
  try { parsed = response.bodyText ? JSON.parse(response.bodyText) : null } catch { parsed = null }
  return { status: response.statusCode, headers: response.headers, body: parsed }
}

function invokeAction(host, action, payload = {}) {
  return invoke(host.handler, {
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ action, payload }),
  })
}

function makeHost(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-enhance-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const config = { workspacePath: directory, demoFallback: true, mode: 'demo', accountWrites: false, ...(options.config || {}) }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath: directory, now: fixedNow, getVersionKeep: () => versionsSettingsOf(config).keep })
  store.ensure()
  const orchestrator = createOrchestrator({ store, config, now: fixedNow })
  const account = createAccount({ paths, config, now: fixedNow, sleep: async () => {}, random: () => 0 })
  async function saveSettings(patch = {}) {
    for (const section of ['reading', 'snapshot', 'collections', 'transcript', 'versions', 'visual']) {
      if (patch[section] && typeof patch[section] === 'object' && !Array.isArray(patch[section])) {
        config[section] = { ...(config[section] && typeof config[section] === 'object' ? config[section] : {}), ...patch[section] }
      }
    }
    return { ok: true, persisted: true, settings: config }
  }
  const handler = createApiHandler({
    store, orchestrator, account, paths, config, state: { scopeUnverified: false, http: 'registered' },
    webServer: { getOrigin: () => ORIGIN }, saveSettings, now: fixedNow,
    ...(options.speechService ? { speechService: options.speechService } : {}),
    ...(options.extractFrame ? { extractFrame: options.extractFrame } : {}),
  })
  return { directory, config, paths, store, orchestrator, account, handler }
}

function noteWith(title, extra = {}) {
  return { ...structuredClone(DEMO), title, ...extra }
}

test('export_note returns full markdown/html, validates format and supports versionId', async (t) => {
  const host = makeHost(t)
  host.store.saveNote(noteWith('旧版标题'))
  host.store.saveNote(noteWith('新版标题'))
  const md = await invokeAction(host, 'export_note', { noteId: DEMO.id, format: 'markdown' })
  assert.equal(md.body.ok, true, JSON.stringify(md.body))
  assert.equal(md.body.data.format, 'markdown')
  assert.equal(md.body.data.mime, 'text/markdown;charset=utf-8')
  assert.equal(md.body.data.filename, '新版标题.md')
  assert.ok(md.body.data.content.includes('# 新版标题'))
  assert.ok(md.body.data.content.includes(DEMO.body.split('\n')[0]))
  assert.equal(md.body.data.bytes, Buffer.byteLength(md.body.data.content, 'utf8'))
  const html = await invokeAction(host, 'export_note', { noteId: DEMO.id, format: 'html' })
  assert.equal(html.body.ok, true)
  assert.equal(html.body.data.filename, '新版标题.html')
  assert.ok(html.body.data.content.startsWith('<!doctype html>'))
  assert.ok(html.body.data.content.includes('<h1>新版标题</h1>'))
  const version = host.store.listNoteVersions(DEMO.id)[0]
  const old = await invokeAction(host, 'export_note', { noteId: DEMO.id, format: 'markdown', versionId: version.versionId })
  assert.equal(old.body.ok, true)
  assert.ok(old.body.data.content.includes('# 旧版标题'))
  const bad = await invokeAction(host, 'export_note', { noteId: DEMO.id, format: 'pdf' })
  assert.equal(bad.body.ok, false)
  assert.equal(bad.body.error.code, 'INVALID_EXPORT_FORMAT')
  const missing = await invokeAction(host, 'export_note', { noteId: 'note_missing_1' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'NOTE_NOT_FOUND')
})

test('versions endpoints: list, confirm-required restore, old content readable; settings keep persists', async (t) => {
  const host = makeHost(t)
  host.store.saveNote(noteWith('旧版更好'))
  host.store.saveNote(noteWith('新版丢了细节'))
  const listed = await invokeAction(host, 'list_note_versions', { noteId: DEMO.id })
  assert.equal(listed.body.ok, true)
  assert.equal(listed.body.data.keep, 10)
  assert.equal(listed.body.data.versions.length, 1)
  assert.equal(listed.body.data.versions[0].title, '旧版更好')
  const noConfirm = await invokeAction(host, 'restore_note_version', { noteId: DEMO.id, versionId: listed.body.data.versions[0].versionId })
  assert.equal(noConfirm.body.ok, false)
  assert.equal(noConfirm.body.error.code, 'CONFIRM_REQUIRED')
  const restored = await invokeAction(host, 'restore_note_version', { noteId: DEMO.id, versionId: listed.body.data.versions[0].versionId, confirm: true })
  assert.equal(restored.body.ok, true)
  assert.equal(restored.body.data.note.title, '旧版更好')
  assert.equal(host.store.getNote(DEMO.id).title, '旧版更好')
  const after = await invokeAction(host, 'list_note_versions', { noteId: DEMO.id })
  assert.equal(after.body.data.versions.some((row) => row.title === '新版丢了细节'), true)
  const saved = await invokeAction(host, 'set_settings', { versions: { keep: 1 } })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.data.settings.versions.keep, 1)
  assert.equal(after.body.data.versions.length >= 2, true)
  assert.equal(host.store.listNoteVersions(DEMO.id).length, 1, 'lowering keep prunes immediately')
  const bad = await invokeAction(host, 'set_settings', { versions: { keep: 51 } })
  assert.equal(bad.body.ok, false)
  assert.equal(bad.body.error.code, 'INVALID_VERSIONS_KEEP')
})

test('settings endpoints validate and persist transcript + visual sections', async (t) => {
  const host = makeHost(t)
  const ok = await invokeAction(host, 'set_settings', {
    transcript: { order: ['local', 'bilibili'], localProviderId: 'sensevoice-local', language: 'zh' },
    visual: { enabled: false, maxWidth: 960 },
  })
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body))
  assert.deepEqual(ok.body.data.settings.transcript.order, ['local', 'bilibili'])
  assert.equal(ok.body.data.settings.transcript.localProviderId, 'sensevoice-local')
  assert.equal(ok.body.data.settings.visual.enabled, false)
  assert.equal(ok.body.data.settings.visual.maxWidth, 960)
  assert.deepEqual(host.config.transcript.order, ['local', 'bilibili'])
  assert.equal(host.config.visual.maxWidth, 960)
  const invalidOrder = await invokeAction(host, 'set_settings', { transcript: { order: ['local', 'local'] } })
  assert.equal(invalidOrder.body.ok, false)
  assert.equal(invalidOrder.body.error.code, 'INVALID_TRANSCRIPT_ORDER')
  const invalidVisual = await invokeAction(host, 'set_settings', { visual: { maxWidth: 999 } })
  assert.equal(invalidVisual.body.ok, false)
  assert.equal(invalidVisual.body.error.code, 'INVALID_VISUAL_WIDTH')
  const empty = await invokeAction(host, 'set_settings', { transcript: { unknown: 1 } })
  assert.equal(empty.body.ok, false)
})

function speechFake() {
  const provider = { id: 'sensevoice-local', name: 'SenseVoice Small', location: 'host-local', languages: ['auto', 'zh'], preparation: { phase: 'unprepared' }, downloadSources: ['https://huggingface.co'] }
  const calls = []
  return {
    provider, calls,
    service: {
      snapshot: () => ({ providers: [{ ...provider }], selection: { mode: 'auto', providerId: 'auto', language: 'auto' } }),
      prepare: (id, options) => { calls.push([id, options]); provider.preparation = { phase: 'downloading', resource: 'model.int8.onnx', completedBytes: 50, totalBytes: 100 } },
      cancelPreparation: async (id) => { calls.push(['cancel', id]); provider.preparation = { phase: 'cancelled' } },
      transcribe: async () => ({ text: 'x', audioSeconds: 1, inferenceSeconds: 1 }),
    },
  }
}

test('speech endpoints expose provider status, call prepare/cancel and never treat absence as success', async (t) => {
  const fake = speechFake()
  const host = makeHost(t, { speechService: fake.service })
  const status = await invokeAction(host, 'speech_status', {})
  assert.equal(status.body.ok, true)
  assert.equal(status.body.data.available, true)
  assert.equal(status.body.data.providers[0].id, 'sensevoice-local')
  assert.equal(status.body.data.providers[0].preparation.phase, 'unprepared')
  const prepared = await invokeAction(host, 'speech_prepare', { providerId: 'sensevoice-local' })
  assert.equal(prepared.body.ok, true, JSON.stringify(prepared.body))
  assert.deepEqual(fake.calls[0], ['sensevoice-local', undefined])
  assert.equal(prepared.body.data.providers[0].preparation.phase, 'downloading')
  assert.equal(prepared.body.data.providers[0].preparation.completedBytes, 50)
  const badSource = await invokeAction(host, 'speech_prepare', { providerId: 'sensevoice-local', downloadSource: 'https://evil.example' })
  assert.equal(badSource.body.ok, false)
  assert.equal(badSource.body.error.code, 'INVALID_DOWNLOAD_SOURCE')
  const cancelled = await invokeAction(host, 'speech_cancel', { providerId: 'sensevoice-local' })
  assert.equal(cancelled.body.ok, true)
  assert.equal(cancelled.body.data.providers[0].preparation.phase, 'cancelled')
  const missing = await invokeAction(host, 'speech_prepare', { providerId: 'nope' })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'ASR_PROVIDER_NOT_FOUND')

  const bare = makeHost(t)
  const bareStatus = await invokeAction(bare, 'speech_status', {})
  assert.equal(bareStatus.body.ok, true)
  assert.equal(bareStatus.body.data.available, false)
  const barePrepare = await invokeAction(bare, 'speech_prepare', { providerId: 'sensevoice-local' })
  assert.equal(barePrepare.body.ok, false)
  assert.equal(barePrepare.body.error.code, 'SPEECH_UNAVAILABLE')
})

test('evidence_frame endpoint extracts/caches from the note video and honors the visual switch', async (t) => {
  const host = makeHost(t)
  const sourceVideo = path.join(host.directory, 'source-video.mp4')
  fs.writeFileSync(sourceVideo, Buffer.alloc(4096, 7))
  const written = writeSnapshotFiles(host.paths, {
    bvid: BVID, p: 1, capturedAt: CAPTURED,
    meta: { bvid: BVID, title: '画面测试', owner: '测试UP', url: `https://www.bilibili.com/video/${BVID}`, fetchedAt: CAPTURED },
    html: '<html><body>x</body></html>',
    subtitles: [{ start: 0, end: 2, text: '第一句' }], danmaku: [{ t: 1, text: '弹' }], hotComments: [{ user: '@u', text: '热评', like: 1 }],
    videoBackup: { sourcePath: sourceVideo, width: 854, height: 480, durationSec: 12.5, capturedAt: CAPTURED },
    now: CAPTURED,
  })
  assert.equal(written.ok, true)
  host.store.saveNote(noteWith('画面测试笔记', { snapshot: { bvid: BVID, p: 1, capturedAt: CAPTURED } }))
  const calls = []
  // Replace handler with an injected extractor using the same store/config.
  const account = host.account
  const handler = createApiHandler({
    store: host.store, orchestrator: host.orchestrator, account, paths: host.paths, config: host.config,
    state: { scopeUnverified: false, http: 'registered' }, webServer: { getOrigin: () => ORIGIN }, now: fixedNow,
    saveSettings: async (patch = {}) => {
      for (const section of ['reading', 'snapshot', 'collections', 'transcript', 'versions', 'visual']) {
        if (patch[section] && typeof patch[section] === 'object') host.config[section] = { ...(host.config[section] || {}), ...patch[section] }
      }
      return { ok: true, persisted: true, settings: host.config }
    },
    extractFrame: async ({ videoPath, second, outPath, maxWidth }) => {
      calls.push({ videoPath, second, outPath, maxWidth })
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 0xff, 0xd9]))
      return { ok: true, path: outPath }
    },
  })
  const host2 = { ...host, handler }
  const result = await invokeAction(host2, 'evidence_frame', { noteId: DEMO.id, claimId: 'claim_1' })
  assert.equal(result.body.ok, true, JSON.stringify(result.body).slice(0, 300))
  assert.equal(result.body.data.mime, 'image/jpeg')
  assert.equal(result.body.data.cached, false)
  assert.equal(result.body.data.width, 640)
  assert.equal(result.body.data.base64, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 0xff, 0xd9]).toString('base64'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].videoPath.endsWith('backup-480p.mp4'), true)
  const second = await invokeAction(host2, 'evidence_frame', { noteId: DEMO.id, claimId: 'claim_1' })
  assert.equal(second.body.ok, true)
  assert.equal(second.body.data.cached, true)
  assert.equal(calls.length, 1)
  const off = await invokeAction(host2, 'set_settings', { visual: { enabled: false } })
  assert.equal(off.body.ok, true)
  const disabled = await invokeAction(host2, 'evidence_frame', { noteId: DEMO.id, claimId: 'claim_1' })
  assert.equal(disabled.body.ok, false)
  assert.equal(disabled.body.error.code, 'VISUAL_DISABLED')
})

test('refreshStoredMarkdown repairs legacy notes/<id>.md and is idempotent', async (t) => {
  const host = makeHost(t)
  const saved = host.store.saveNote(noteWith('旧 Markdown 回填'))
  const before = fs.readFileSync(saved.markdownPath, 'utf8')
  assert.ok(before.includes('# 旧 Markdown 回填'))
  fs.writeFileSync(saved.markdownPath, '# old incomplete companion\n', 'utf8')
  const first = host.store.refreshStoredMarkdown()
  assert.equal(first.ok, true, JSON.stringify(first.errors))
  assert.equal(first.updated, 1)
  assert.equal(first.failed, 0)
  const repaired = fs.readFileSync(saved.markdownPath, 'utf8')
  assert.ok(repaired.includes('# 旧 Markdown 回填'))
  assert.ok(repaired.includes('## 结论'))
  assert.equal(repaired, before)
  const second = host.store.refreshStoredMarkdown()
  assert.equal(second.updated, 0)
  assert.equal(second.unchanged, 1)
})
