/**
 * HTTP Range streaming contract for local video backups.
 *
 * Drives the real handler over a real loopback HTTP server, with a temporary
 * workspace and a real capture manifest written by writeSnapshotFiles. No
 * network, no real user data, no credentials.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import {
  API_PATH,
  SNAPSHOT_VIDEO_RESPONSE_MAX_BYTES,
  VIDEO_DIRECT_PATH,
  VIDEO_DIRECT_TTL_SECONDS,
  VIDEO_PATH,
  VIDEO_STREAM_HIGH_WATER_MARK,
  createApiHandler,
  createVideoDirectHandler,
  createVideoDirectTicket,
  createVideoHandler,
  parseVideoRange,
  registerHttpRoute,
  startVideoDirectServer,
  verifyVideoDirectTicket,
} from '../src/http.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'
import { snapshotReferenceOf } from '../src/snapshot-collect.js'
import { writeSnapshotFiles } from '../src/snapshots.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const BVID = 'BV1cZWu6ZENJ'
const CAPTURED_AT = '2026-10-01T08:00:00.000Z'
const NOTE_ID = 'note_streamtest_01'
const SMALL_SIZE = 4096
const SMALL_BYTES = Buffer.from(Array.from({ length: SMALL_SIZE }, (_, i) => i % 251))

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-video-stream-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function makeFixture(t, { bytes = SMALL_BYTES } = {}) {
  const workspacePath = tempDir(t)
  const config = { workspacePath }
  const paths = resolvePaths(config)
  const store = createStore({ workspacePath, now: () => new Date(CAPTURED_AT) })
  const sourceVideo = path.join(workspacePath, 'source-480p.mp4')
  fs.writeFileSync(sourceVideo, bytes)
  const written = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 1,
    capturedAt: CAPTURED_AT,
    meta: { schemaVersion: 2, bvid: BVID, p: 1, capturedAt: CAPTURED_AT, title: 'Range 视频测试' },
    html: '<html><body><p>正文</p></body></html>',
    videoBackup: { sourcePath: sourceVideo, width: 854, height: 480 },
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  const demo = JSON.parse(
    fs.readFileSync(path.join(pluginDir, 'fixtures', 'demo-lajizi.json'), 'utf8'),
  )
  demo.id = NOTE_ID
  demo.title = 'Range 流式视频验收样本'
  demo.snapshot = snapshotReferenceOf(written.manifest)
  store.saveNote(demo, { markdown: false, index: false, version: false })
  const note = store.getNote(NOTE_ID)
  assert.equal(note.snapshot.videoBackup, 'ok')
  return {
    workspacePath,
    config,
    paths,
    store,
    note,
    written,
    videoPath: path.join(written.dir, 'video', 'backup-480p.mp4'),
    manifestPath: path.join(written.dir, 'manifest.json'),
    captureDir: path.dirname(path.dirname(path.dirname(written.dir))),
  }
}

function query(fixture, extra = {}) {
  const params = new URLSearchParams({
    noteId: NOTE_ID,
    v: fixture.note.snapshot.capturedAt,
    ...extra,
  })
  return `${VIDEO_PATH}?${params.toString()}`
}

async function withServer(t, fixture, handlerOptions = {}) {
  const warnings = []
  const handler = createVideoHandler({
    store: fixture.store,
    paths: fixture.paths,
    ctx: { logger: { warn: (line) => warnings.push(String(line)), error: (line) => warnings.push(String(line)) } },
    ...handlerOptions,
  })
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      warnings.push('UNHANDLED ' + (error && error.message))
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    warnings,
    server,
  }
}

async function request(base, urlPath, options = {}) {
  const response = await fetch(base + urlPath, options)
  const body = options.method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer())
  return { status: response.status, headers: response.headers, body }
}

async function withRawServer(t, handler) {
  const warnings = []
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      warnings.push('UNHANDLED ' + (error && error.message))
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { base: `http://127.0.0.1:${server.address().port}`, warnings, server }
}

async function postApi(base, action, payload, headers = {}) {
  const response = await fetch(base + API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ action, payload }),
  })
  let body = null
  try { body = await response.json() } catch (error) {}
  return { status: response.status, body }
}

async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return 'sha256:' + hash.digest('hex')
}

/** Grow a valid small fixture to well over the legacy 64 MiB ceiling. */
async function inflateFixture(t, fixture, size) {
  const fd = fs.openSync(fixture.videoPath, 'w')
  try {
    fs.ftruncateSync(fd, size)
    fs.writeSync(fd, Buffer.from('ZHI KU RANGE STREAM E2E\n'), 0, 24, 0)
    fs.writeSync(fd, Buffer.from('END-OF-LARGE-VIDEO'), 0, 18, size - 18)
  } finally {
    fs.closeSync(fd)
  }
  const digest = await sha256File(fixture.videoPath)
  const manifest = JSON.parse(fs.readFileSync(fixture.manifestPath, 'utf8'))
  const fileKey = 'video/backup-480p.mp4'
  manifest.videoBackup.bytes = size
  manifest.videoBackup.sha256 = digest
  manifest.files[fileKey] = { bytes: size, sha256: digest }
  fs.writeFileSync(fixture.manifestPath, JSON.stringify(manifest, null, 2))
  return digest
}

// ---------------------------------------------------------------------------
// Pure Range parser
// ---------------------------------------------------------------------------

test('parseVideoRange handles single ranges, suffixes, clamping and refusals', () => {
  assert.deepEqual(parseVideoRange(undefined, 1000), { kind: 'none' })
  assert.deepEqual(parseVideoRange('bytes=0-99', 1000), { kind: 'range', start: 0, end: 99, length: 100 })
  assert.deepEqual(parseVideoRange('bytes=100-', 1000), { kind: 'range', start: 100, end: 999, length: 900 })
  assert.deepEqual(parseVideoRange('bytes=-100', 1000), { kind: 'range', start: 900, end: 999, length: 100 })
  assert.deepEqual(parseVideoRange('bytes=-5000', 1000), { kind: 'range', start: 0, end: 999, length: 1000 })
  assert.deepEqual(parseVideoRange('bytes=990-5000', 1000), { kind: 'range', start: 990, end: 999, length: 10 })
  assert.deepEqual(parseVideoRange('bytes=0-999999999999999999999999', 1000), { kind: 'range', start: 0, end: 999, length: 1000 })
  assert.deepEqual(parseVideoRange(' BYTES = 5 - 9 ', 1000), { kind: 'range', start: 5, end: 9, length: 5 })
  assert.equal(parseVideoRange('bytes=1000-', 1000).kind, 'unsatisfiable')
  assert.equal(parseVideoRange('bytes=5-4', 1000).kind, 'unsatisfiable')
  assert.equal(parseVideoRange('bytes=-0', 1000).kind, 'unsatisfiable')
  assert.equal(parseVideoRange('bytes=9223372036854775807-', 1000).kind, 'unsatisfiable')
  for (const bad of ['', 'bytes=', 'bytes=-', 'bytes=abc-def', 'bytes=1-2-3', 'items=0-5', 'bytes=0-1,3-4', 'bytes=--1', 'bytes=-1-2']) {
    assert.equal(parseVideoRange(bad, 1000).kind, 'invalid', bad)
  }
  assert.equal(parseVideoRange('bytes=0-9', 0).kind, 'invalid')
  assert.equal(parseVideoRange('bytes=0-9', -1).kind, 'invalid')
  assert.equal(VIDEO_STREAM_HIGH_WATER_MARK, 256 * 1024)
  assert.equal(SNAPSHOT_VIDEO_RESPONSE_MAX_BYTES, 64 * 1024 * 1024, 'legacy JSON cap stays only on the deprecated endpoint')
})

// ---------------------------------------------------------------------------
// HTTP contract over a real loopback server
// ---------------------------------------------------------------------------

test('video route: 200 GET, 206 ranges, HEAD and 416/405 semantics', async (t) => {
  const fixture = makeFixture(t)
  const { base } = await withServer(t, fixture)
  const urlPath = query(fixture)

  const full = await request(base, urlPath)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'video/mp4')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('content-length'), String(SMALL_SIZE))
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(full.headers.get('cache-control'), 'private, max-age=0, must-revalidate')
  assert.ok(full.headers.get('etag').startsWith('"sha256:'), 'strong validator from manifest hash')
  assert.ok(full.headers.get('last-modified'))
  assert.equal(full.headers.has('content-range'), false)
  assert.deepEqual(full.body, SMALL_BYTES)
  assert.equal(JSON.stringify([...full.headers]).includes(fixture.workspacePath), false, 'headers never expose a local path')

  // The retired 0.9.14 `compat=dsh-app` flag is inert now: DSH Desktop uses
  // the standard Range endpoint to fill its OPFS cache, and a Range-less GET
  // must stay an ordinary full 200 response.
  const legacyCompat = await request(base, `${urlPath}&compat=dsh-app`)
  assert.equal(legacyCompat.status, 200)
  assert.equal(legacyCompat.headers.has('content-range'), false)
  assert.deepEqual(legacyCompat.body, SMALL_BYTES)

  const first = await request(base, urlPath, { headers: { range: 'bytes=0-99' } })
  assert.equal(first.status, 206)
  assert.equal(first.headers.get('content-range'), `bytes 0-99/${SMALL_SIZE}`)
  assert.equal(first.headers.get('content-length'), '100')
  assert.deepEqual(first.body, SMALL_BYTES.subarray(0, 100))

  const open = await request(base, urlPath, { headers: { range: 'bytes=100-' } })
  assert.equal(open.status, 206)
  assert.equal(open.headers.get('content-range'), `bytes 100-${SMALL_SIZE - 1}/${SMALL_SIZE}`)
  assert.deepEqual(open.body, SMALL_BYTES.subarray(100))

  const suffix = await request(base, urlPath, { headers: { range: 'bytes=-100' } })
  assert.equal(suffix.status, 206)
  assert.equal(suffix.headers.get('content-range'), `bytes ${SMALL_SIZE - 100}-${SMALL_SIZE - 1}/${SMALL_SIZE}`)
  assert.deepEqual(suffix.body, SMALL_BYTES.subarray(SMALL_SIZE - 100))

  const clamped = await request(base, urlPath, { headers: { range: 'bytes=4000-999999' } })
  assert.equal(clamped.status, 206)
  assert.equal(clamped.headers.get('content-range'), `bytes 4000-${SMALL_SIZE - 1}/${SMALL_SIZE}`)
  assert.equal(clamped.headers.get('content-length'), '96')
  assert.deepEqual(clamped.body, SMALL_BYTES.subarray(4000))

  const head = await request(base, urlPath, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(SMALL_SIZE))
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(head.body.length, 0)

  const headRange = await request(base, urlPath, { method: 'HEAD', headers: { range: 'bytes=10-19' } })
  assert.equal(headRange.status, 206)
  assert.equal(headRange.headers.get('content-range'), `bytes 10-19/${SMALL_SIZE}`)
  assert.equal(headRange.headers.get('content-length'), '10')
  assert.equal(headRange.body.length, 0)

  for (const range of ['bytes=4096-', 'bytes=5-4', 'bytes=-0', 'bytes=0-1,3-4', 'items=0-5', 'garbage']) {
    const refused = await request(base, urlPath, { headers: { range } })
    assert.equal(refused.status, 416, range)
    assert.equal(refused.headers.get('content-range'), `bytes */${SMALL_SIZE}`, range)
    assert.equal(refused.headers.get('accept-ranges'), 'bytes', range)
    assert.equal(refused.body.length, 0, range)
  }

  const post = await request(base, urlPath, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')
  assert.equal(JSON.parse(post.body.toString()).error.code, 'METHOD_NOT_ALLOWED')
})

test('video route: If-Range validators, snapshot version pinning and 404s', async (t) => {
  const fixture = makeFixture(t)
  const { base } = await withServer(t, fixture)
  const urlPath = query(fixture)
  const full = await request(base, urlPath)
  const etag = full.headers.get('etag')
  const lastModified = full.headers.get('last-modified')

  const matching = await request(base, urlPath, { headers: { range: 'bytes=0-9', 'if-range': etag } })
  assert.equal(matching.status, 206)
  assert.equal(matching.body.length, 10)
  const staleTag = await request(base, urlPath, { headers: { range: 'bytes=0-9', 'if-range': '"sha256:' + '0'.repeat(64) + '"' } })
  assert.equal(staleTag.status, 200, 'stale entity-tag falls back to a full response')
  assert.equal(staleTag.body.length, SMALL_SIZE)
  assert.equal(staleTag.headers.has('content-range'), false)
  const weakTag = await request(base, urlPath, { headers: { range: 'bytes=0-9', 'if-range': 'W/' + etag } })
  assert.equal(weakTag.status, 200, 'weak If-Range entity-tag never matches for a range')
  const dateMatch = await request(base, urlPath, { headers: { range: 'bytes=0-9', 'if-range': lastModified } })
  assert.equal(dateMatch.status, 206)
  const staleDate = await request(base, urlPath, { headers: { range: 'bytes=0-9', 'if-range': 'Thu, 01 Jan 1970 00:00:00 GMT' } })
  assert.equal(staleDate.status, 200)
  const invalidWithStale = await request(base, urlPath, { headers: { range: 'bytes=nope', 'if-range': '"wrong"' } })
  assert.equal(invalidWithStale.status, 200, 'a non-matching If-Range ignores Range entirely')

  const byHash = query(fixture, { v: fixture.note.snapshot.hash })
  const hashResponse = await request(base, byHash, { headers: { range: 'bytes=0-3' } })
  assert.equal(hashResponse.status, 206)
  assert.deepEqual(hashResponse.body, SMALL_BYTES.subarray(0, 4))

  const stale = await request(base, query(fixture, { v: '2026-09-30T00:00:00.000Z' }), { headers: { range: 'bytes=0-3' } })
  assert.equal(stale.status, 409)
  assert.equal(JSON.parse(stale.body.toString()).error.code, 'SNAPSHOT_VERSION_MISMATCH')
  assert.equal(stale.headers.has('content-range'), false)

  const missingVersion = await request(base, `${VIDEO_PATH}?noteId=${NOTE_ID}`)
  assert.equal(missingVersion.status, 400)
  assert.equal(JSON.parse(missingVersion.body.toString()).error.code, 'VIDEO_VERSION_REQUIRED')

  for (const badId of ['', '..%2F..%2Fetc', 'note_', 'other_12345']) {
    const bad = await request(base, `${VIDEO_PATH}?noteId=${badId}&v=${encodeURIComponent(CAPTURED_AT)}`)
    assert.equal(bad.status, 400, badId)
  }

  const unknown = await request(base, query(fixture, { noteId: 'note_streamunknown_02' }))
  assert.equal(unknown.status, 404)
  assert.equal(JSON.parse(unknown.body.toString()).error.code, 'VIDEO_NOT_FOUND')
  assert.equal(unknown.body.toString().includes(fixture.workspacePath), false, 'errors never expose a local path')

  const headMissing = await request(base, query(fixture, { noteId: 'note_streamunknown_02' }), { method: 'HEAD' })
  assert.equal(headMissing.status, 404)
  assert.equal(headMissing.body.length, 0)

  // A note pointing at a missing capture is a clean 404, not a crash.
  const other = JSON.parse(fs.readFileSync(path.join(fixture.workspacePath, '知库', 'notes', `${NOTE_ID}.json`), 'utf8'))
  other.id = 'note_streammissing_03'
  other.snapshot = { ...other.snapshot, bvid: 'BV1xx411c7mD' }
  fixture.store.saveNote(other, { markdown: false, index: false, version: false })
  const missingCapture = await request(base, query(fixture, { noteId: other.id }))
  assert.equal(missingCapture.status, 404)
})

test('video route: only the manifest allowlist is served; missing/tampered files are refused', async (t) => {
  const fixture = makeFixture(t)
  const { base } = await withServer(t, fixture)
  const urlPath = query(fixture)

  // Unknown query parameters are ignored: there is no client-supplied path.
  const withExtra = await request(base, `${urlPath}&file=..%2F..%2Fnotes%2F${NOTE_ID}.json`)
  assert.equal(withExtra.status, 200)
  assert.deepEqual(withExtra.body, SMALL_BYTES)

  // An unlisted extra file in the video directory is never selected, even when
  // the caller tries to name it in the query string.
  fs.writeFileSync(path.join(fixture.written.dir, 'video', 'backup-720p.mp4'), Buffer.alloc(32, 1))
  const extraFile = await request(base, urlPath)
  assert.equal(extraFile.status, 200, 'the manifest-recorded backup is still the one served')
  assert.deepEqual(extraFile.body, SMALL_BYTES)
  const namedExtra = await request(base, `${urlPath}&file=${encodeURIComponent('video/backup-720p.mp4')}`)
  assert.equal(namedExtra.status, 200)
  assert.deepEqual(namedExtra.body, SMALL_BYTES, 'a client-supplied file parameter cannot select the extra file')

  fs.rmSync(path.join(fixture.written.dir, 'video', 'backup-720p.mp4'))
  const manifest = JSON.parse(fs.readFileSync(fixture.manifestPath, 'utf8'))
  manifest.videoBackup.status = 'failed'
  fs.writeFileSync(fixture.manifestPath, JSON.stringify(manifest, null, 2))
  const failedManifest = await request(base, urlPath)
  assert.equal(failedManifest.status, 404)
  assert.equal(JSON.parse(failedManifest.body.toString()).error.code, 'VIDEO_NOT_FOUND')

  // Restore a valid manifest, then alter the file size: refuse to stream a file
  // that no longer matches the capture record.
  delete manifest.videoBackup.path
  manifest.videoBackup = { status: 'ok', path: 'video/backup-480p.mp4', bytes: SMALL_SIZE, sha256: fixture.written.manifest.videoBackup.sha256 }
  fs.writeFileSync(fixture.manifestPath, JSON.stringify(manifest, null, 2))
  fs.appendFileSync(fixture.videoPath, Buffer.from([1]))
  const changed = await request(base, urlPath)
  assert.equal(changed.status, 409)
  assert.equal(JSON.parse(changed.body.toString()).error.code, 'VIDEO_STATE_CHANGED')
  assert.equal(changed.headers.has('content-range'), false)

  fs.rmSync(fixture.videoPath)
  const missingFile = await request(base, urlPath)
  assert.equal(missingFile.status, 404)
})

test('video route: browser disconnect cancels quietly and the server stays healthy', async (t) => {
  const fixture = makeFixture(t, { bytes: Buffer.alloc(4 * 1024 * 1024, 9) })
  const { base, warnings } = await withServer(t, fixture)
  const urlPath = query(fixture)
  await new Promise((resolve, reject) => {
    const req = http.get(base + urlPath, { headers: { range: 'bytes=0-' } }, (res) => {
      assert.equal(res.statusCode, 206)
      let received = 0
      res.on('data', (chunk) => {
        received += chunk.length
        if (received >= VIDEO_STREAM_HIGH_WATER_MARK) req.destroy()
      })
      res.on('close', resolve)
      res.on('error', () => resolve())
    })
    req.on('error', (error) => {
      if (error && error.code === 'ECONNRESET') return
      reject(error)
    })
  })
  await new Promise((resolve) => setTimeout(resolve, 120))
  const after = await request(base, urlPath, { method: 'HEAD' })
  assert.equal(after.status, 200)
  assert.deepEqual(warnings, [], 'premature close from a client is normal, never logged as a stream failure')
})

test('video route still plays a pruned capture that keeps only video + manifest', async (t) => {
  const fixture = makeFixture(t)
  const { base } = await withServer(t, fixture)
  fs.rmSync(path.join(fixture.written.dir, 'page.html'))
  fs.rmSync(path.join(fixture.written.dir, 'meta.json'))
  const urlPath = query(fixture)
  const head = await request(base, urlPath, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(SMALL_SIZE))
  const ranged = await request(base, urlPath, { headers: { range: 'bytes=1000-1099' } })
  assert.equal(ranged.status, 206)
  assert.equal(ranged.headers.get('content-range'), `bytes 1000-1099/${SMALL_SIZE}`)
  assert.deepEqual(ranged.body, SMALL_BYTES.subarray(1000, 1100))
})

test('video route streams a >64 MiB file and answers ranges beyond the old ceiling', async (t) => {
  const fixture = makeFixture(t)
  const size = 72 * 1024 * 1024 + 123
  const digest = await inflateFixture(t, fixture, size)
  const { base, warnings } = await withServer(t, fixture)
  const urlPath = query(fixture)

  const head = await request(base, urlPath, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(size))
  assert.equal(head.headers.get('etag'), `"${digest}"`)

  const beyond64 = await request(base, urlPath, { headers: { range: 'bytes=67108864-67108895' } })
  assert.equal(beyond64.status, 206)
  assert.equal(beyond64.headers.get('content-range'), `bytes 67108864-67108895/${size}`)
  assert.equal(beyond64.headers.get('content-length'), '32')
  assert.equal(beyond64.body.length, 32)

  const tail = await request(base, urlPath, { headers: { range: 'bytes=-18' } })
  assert.equal(tail.status, 206)
  assert.equal(tail.body.toString(), 'END-OF-LARGE-VIDEO')

  // Stream the whole file to a discarding socket consumer while sampling heap
  // and external buffer usage. The route must not accumulate the 72 MiB body.
  if (typeof global.gc === 'function') global.gc()
  await new Promise((resolve) => setTimeout(resolve, 40))
  const before = process.memoryUsage()
  let peakHeap = before.heapUsed
  let peakExternal = before.external
  let peakBuffers = before.arrayBuffers
  let received = 0
  await new Promise((resolve, reject) => {
    const req = http.get(base + urlPath, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error('unexpected status ' + res.statusCode))
        res.resume()
        return
      }
      res.on('data', (chunk) => {
        received += chunk.length
        const usage = process.memoryUsage()
        peakHeap = Math.max(peakHeap, usage.heapUsed)
        peakExternal = Math.max(peakExternal, usage.external)
        peakBuffers = Math.max(peakBuffers, usage.arrayBuffers)
      })
      res.on('end', resolve)
      res.on('error', reject)
    })
    req.on('error', reject)
  })
  assert.equal(received, size, 'the entire large file streams intact')
  assert.ok(peakHeap - before.heapUsed < 32 * 1024 * 1024, `heap grew by ${peakHeap - before.heapUsed} bytes`)
  assert.ok(peakExternal - before.external < 32 * 1024 * 1024, `external memory grew by ${peakExternal - before.external} bytes`)
  assert.ok(peakBuffers - before.arrayBuffers < 32 * 1024 * 1024, `ArrayBuffers grew by ${peakBuffers - before.arrayBuffers} bytes`)
  assert.deepEqual(warnings, [])
})

// ---------------------------------------------------------------------------
// Desktop loopback direct tickets
// ---------------------------------------------------------------------------

test('video direct tickets bind one note snapshot and expiry', () => {
  const secret = Buffer.alloc(32, 7)
  const now = Date.UTC(2026, 11, 20, 0, 0, 0)
  const ticket = createVideoDirectTicket(secret, NOTE_ID, CAPTURED_AT, { now: () => now })
  assert.ok(ticket, 'ticket is minted with a valid secret')
  assert.ok(ticket.path.startsWith(`${VIDEO_DIRECT_PATH}?`))
  assert.equal(ticket.expiresAt, (Math.floor(now / 1000) + VIDEO_DIRECT_TTL_SECONDS) * 1000)
  const parsed = new URL(ticket.path, 'http://localhost')
  assert.equal(parsed.searchParams.get('noteId'), NOTE_ID)
  assert.equal(parsed.searchParams.get('v'), CAPTURED_AT)
  assert.match(parsed.searchParams.get('s') || '', /^[0-9a-f]{64}$/)
  assert.equal(ticket.path.includes('source-480p'), false, 'ticket never carries a filesystem path')

  const ok = verifyVideoDirectTicket(secret, ticket.path, now + 1000)
  assert.equal(ok.ok, true)
  assert.equal(ok.noteId, NOTE_ID)
  assert.equal(ok.version, CAPTURED_AT)

  const otherNote = ticket.path.replace('noteId=' + NOTE_ID, 'noteId=note_streamtest_02')
  assert.equal(verifyVideoDirectTicket(secret, otherNote, now).code, 'VIDEO_DIRECT_TICKET_INVALID')
  const otherVersion = ticket.path.replace(encodeURIComponent(CAPTURED_AT), encodeURIComponent('2026-10-02T08:00:00.000Z'))
  assert.equal(verifyVideoDirectTicket(secret, otherVersion, now).code, 'VIDEO_DIRECT_TICKET_INVALID')
  const tampered = ticket.path.replace(/s=[0-9a-f]{64}/, 's=' + '0'.repeat(64))
  assert.equal(verifyVideoDirectTicket(secret, tampered, now).code, 'VIDEO_DIRECT_TICKET_INVALID')
  assert.equal(
    verifyVideoDirectTicket(Buffer.alloc(32, 8), ticket.path, now).code,
    'VIDEO_DIRECT_TICKET_INVALID',
    'a different host key cannot verify the ticket',
  )
  assert.equal(
    verifyVideoDirectTicket(secret, ticket.path, ticket.expiresAt + 1000).code,
    'VIDEO_DIRECT_TICKET_EXPIRED',
  )
  assert.equal(verifyVideoDirectTicket(null, ticket.path, now).code, 'VIDEO_DIRECT_UNAVAILABLE')
  assert.equal(verifyVideoDirectTicket(secret, `${VIDEO_DIRECT_PATH}?noteId=${NOTE_ID}`, now).code, 'VIDEO_DIRECT_TICKET_INVALID')
})

test('video-direct route requires a valid ticket, then serves Range with cross-origin headers', async (t) => {
  const fixture = makeFixture(t)
  const secret = Buffer.alloc(32, 9)
  const now = Date.UTC(2026, 11, 20, 0, 0, 0)
  const handler = createVideoDirectHandler({
    store: fixture.store,
    paths: fixture.paths,
    videoDirectSecret: secret,
    now: () => now,
  })
  const { base, warnings } = await withRawServer(t, handler)
  const ticket = createVideoDirectTicket(secret, NOTE_ID, fixture.note.snapshot.capturedAt, { now: () => now })
  const baseQuery = `${VIDEO_DIRECT_PATH}?noteId=${encodeURIComponent(NOTE_ID)}&v=${encodeURIComponent(fixture.note.snapshot.capturedAt)}`

  const missing = await request(base, baseQuery)
  assert.equal(missing.status, 403)
  assert.equal(missing.headers.has('content-range'), false)
  const missingBody = missing.body.toString('utf8')
  assert.equal(missingBody.includes(SMALL_BYTES.toString('utf8')), false)

  const full = await request(base, ticket.path)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'video/mp4')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(full.headers.get('content-length'), String(SMALL_SIZE))
  assert.deepEqual(full.body, SMALL_BYTES)

  const ranged = await request(base, ticket.path, {
    headers: { range: 'bytes=100-199', origin: 'dsh-app://app' },
  })
  assert.equal(ranged.status, 206)
  assert.equal(ranged.headers.get('content-range'), `bytes 100-199/${SMALL_SIZE}`)
  assert.equal(ranged.headers.get('content-length'), '100')
  assert.equal(ranged.headers.get('access-control-allow-origin'), 'dsh-app://app')
  assert.equal(ranged.headers.get('vary'), 'origin')
  assert.deepEqual(ranged.body, SMALL_BYTES.subarray(100, 200))

  const head = await request(base, ticket.path, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(SMALL_SIZE))
  assert.equal(head.body.length, 0)

  const bad = await request(base, ticket.path.replace(/s=[0-9a-f]{64}/, 's=' + 'f'.repeat(64)))
  assert.equal(bad.status, 403)
  const expiredTicket = createVideoDirectTicket(secret, NOTE_ID, fixture.note.snapshot.capturedAt, {
    now: () => now - (VIDEO_DIRECT_TTL_SECONDS + 10) * 1000,
  })
  const expired = await request(base, expiredTicket.path)
  assert.equal(expired.status, 403)
  assert.deepEqual(warnings, [])
})

test('startVideoDirectServer binds a random loopback port, checks Host, and closes', async (t) => {
  const fixture = makeFixture(t)
  const secret = Buffer.alloc(32, 13)
  const now = Date.UTC(2026, 11, 20, 0, 0, 0)
  const server = await startVideoDirectServer({
    store: fixture.store,
    paths: fixture.paths,
    videoDirectSecret: secret,
    now: () => now,
  })
  t.after(() => server.close())
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(Number.isSafeInteger(server.port) && server.port > 0)
  const ticket = createVideoDirectTicket(secret, NOTE_ID, fixture.note.snapshot.capturedAt, { now: () => now })
  const full = await request(server.origin, ticket.path, { headers: { range: 'bytes=0-99', origin: 'dsh-app://app' } })
  assert.equal(full.status, 206)
  assert.equal(full.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(full.headers.get('access-control-allow-origin'), 'dsh-app://app')
  assert.deepEqual(full.body, SMALL_BYTES.subarray(0, 100))

  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: ticket.path,
      method: 'GET',
      headers: { host: 'evil.example' },
    }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(badHostStatus, 403)
  const base = server.origin
  await server.close()
  await assert.rejects(fetch(base + ticket.path))
})

test('video_ticket API mints a signed path only for the current readable snapshot video', async (t) => {
  const fixture = makeFixture(t)
  const secret = Buffer.alloc(32, 11)
  const now = new Date('2026-12-20T00:00:00.000Z')
  const handler = createApiHandler({
    store: fixture.store,
    orchestrator: {},
    account: {},
    paths: fixture.paths,
    config: { workspacePath: fixture.workspacePath },
    state: {},
    webServer: { getOrigin: () => '' },
    videoDirectSecret: secret,
    videoDirectOrigin: Promise.resolve('http://127.0.0.1:45678'),
    now: () => now,
  })
  const { base, warnings } = await withRawServer(t, handler)
  const minted = await postApi(base, 'video_ticket', {
    noteId: NOTE_ID,
    v: fixture.note.snapshot.capturedAt,
  })
  assert.equal(minted.status, 200)
  assert.equal(minted.body.ok, true)
  const ticket = minted.body.data
  assert.ok(ticket && ticket.path.startsWith(`${VIDEO_DIRECT_PATH}?`))
  assert.equal(ticket.origin, 'http://127.0.0.1:45678')
  const verified = verifyVideoDirectTicket(secret, ticket.path, now.getTime())
  assert.equal(verified.ok, true)
  assert.equal(verified.noteId, NOTE_ID)
  assert.equal(verified.version, fixture.note.snapshot.capturedAt)

  const stale = await postApi(base, 'video_ticket', {
    noteId: NOTE_ID,
    v: '2026-10-02T08:00:00.000Z',
  })
  assert.equal(stale.body.ok, false)
  assert.equal(stale.body.error.code, 'SNAPSHOT_VERSION_MISMATCH')
  const absent = await postApi(base, 'video_ticket', { noteId: 'note_missing_9999', v: 'x' })
  assert.equal(absent.body.ok, false)
  assert.equal(absent.body.error.code, 'VIDEO_NOT_FOUND')
  assert.deepEqual(warnings, [])
})

test('registerHttpRoute wires ticket API to the dedicated loopback server origin', async (t) => {
  const fixture = makeFixture(t)
  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
  }
  const dispose = registerHttpRoute({
    webServer,
    store: fixture.store,
    orchestrator: {},
    account: {},
    paths: fixture.paths,
    config: { workspacePath: fixture.workspacePath },
    state: {},
    now: () => new Date('2026-12-20T00:00:00.000Z'),
  })
  t.after(() => dispose())
  assert.deepEqual([...routes.keys()], [API_PATH, VIDEO_PATH])
  const apiServer = await withRawServer(t, routes.get(API_PATH).handler)
  const minted = await postApi(apiServer.base, 'video_ticket', {
    noteId: NOTE_ID,
    v: fixture.note.snapshot.capturedAt,
  })
  assert.equal(minted.status, 200)
  assert.equal(minted.body.ok, true)
  const ticket = minted.body.data
  assert.match(ticket.origin, /^http:\/\/127\.0\.0\.1:\d+$/, 'production registration resolves a real loopback origin string')
  assert.ok(ticket.path.startsWith(`${VIDEO_DIRECT_PATH}?`))
  const direct = await request(ticket.origin, ticket.path, {
    headers: { range: 'bytes=0-99', origin: 'dsh-app://app' },
  })
  assert.equal(direct.status, 206)
  assert.equal(direct.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(direct.headers.get('access-control-allow-origin'), 'dsh-app://app')
  assert.deepEqual(direct.body, SMALL_BYTES.subarray(0, 100))
  assert.deepEqual(apiServer.warnings, [])
})

// ---------------------------------------------------------------------------
// Registration lifecycle
// ---------------------------------------------------------------------------

test('registerHttpRoute owns both exact routes, starts the direct server, and rolls back on failure', () => {
  const build = () => ({
    webServer: null,
    store: { getNote: () => null },
    orchestrator: {},
    account: {},
    paths: {},
  })
  const active = new Map()
  const removed = []
  const webServer = {
    register(route) {
      if (active.has(route.path)) throw new Error('duplicate ' + route.path)
      active.set(route.path, route)
      return () => {
        removed.push(route.path)
        active.delete(route.path)
      }
    },
  }
  const options = { ...build(), webServer }
  assert.doesNotThrow(() => createApiHandler(options))
  const dispose = registerHttpRoute(options)
  assert.deepEqual([...active.keys()], [API_PATH, VIDEO_PATH])
  assert.equal(active.get(API_PATH).kind, 'exact')
  assert.equal(active.get(VIDEO_PATH).kind, 'exact')
  assert.equal(active.get(API_PATH).auth, undefined)
  assert.equal(active.get(VIDEO_PATH).auth, undefined)
  assert.equal(typeof active.get(API_PATH).handler, 'function')
  assert.equal(typeof active.get(VIDEO_PATH).handler, 'function')
  dispose()
  assert.equal(active.size, 0)
  assert.deepEqual(removed.slice().sort(), [API_PATH, VIDEO_PATH].sort())
  dispose()
  assert.equal(removed.length, 2, 'the merged disposer is idempotent')

  const rolledBack = []
  let calls = 0
  const failingServer = {
    register(route) {
      calls += 1
      if (calls === 2) throw new Error('video route collision')
      active.set(route.path, route)
      return () => {
        rolledBack.push(route.path)
        active.delete(route.path)
      }
    },
  }
  assert.throws(
    () => registerHttpRoute({ ...build(), webServer: failingServer }),
    /video route collision/,
  )
  assert.deepEqual(
    rolledBack.slice().sort(),
    [API_PATH].sort(),
    'a failed second registration removes the API route',
  )
  assert.equal(active.size, 0)
})
