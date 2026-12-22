/**
 * Behavior tests for the snapshot store (layout, sanitizer, manifest,
 * hot comments 100 + replies, sections, summary, file resolution).
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import zlib from 'node:zlib'

import {
  HOT_COMMENTS_LIMIT,
  SNAPSHOT_ALLOWED_FILES,
  SNAPSHOT_SCHEMA_VERSION,
  SnapshotError,
  buildManifest,
  findSnapshotVideoBackup,
  htmlSecurityReport,
  isAllowedSnapshotFile,
  isVideoBackupFile,
  readSnapshotManifest,
  readSnapshotSection,
  resolveSnapshotFile,
  sanitizeHtml,
  summarizeSnapshots,
  validateManifest,
  videoBackupPath,
  writeSnapshotFiles,
} from '../src/snapshots.js'
import {
  PathError,
  ensureLayout,
  resolvePaths,
  snapshotCaptureDir,
  snapshotCaptureFiles,
  snapshotCaptureStamp,
} from '../src/paths.js'

const BVID = 'BV1cZWu6ZENJ'
const CAPTURED = '2026-12-16T06:00:00.000Z'
const CAPTURED_LATER = '2026-12-16T06:05:00.000Z'

function tempWorkspace(t, prefix = 'bili-notes-snapshots-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function makePaths(t) {
  const workspacePath = tempWorkspace(t)
  const paths = resolvePaths({ workspacePath })
  ensureLayout(paths)
  return { paths, workspacePath }
}

function makeHotComments(count = 105) {
  return Array.from({ length: count }, (_, index) => {
    const row = { user: `@u${index}`, text: `热评 ${index}`, like: count - index }
    if (index === 0) {
      row.replies = [
        { user: '@r0', text: '楼中楼 A' },
        { user: '@r1', text: '楼中楼 B' },
      ]
    } else if (index === 1) {
      row.replies = [{ user: '@r2', text: '楼中楼 C' }]
    } else if (index === 100) {
      row.replies = [{ user: '@r-late', text: '第 101 条的楼中楼不应计入' }]
    }
    return row
  })
}

function fullCaptureInput(workspacePath, overrides = {}) {
  const videoSource = path.join(workspacePath, 'source-video.mp4')
  fs.writeFileSync(videoSource, Buffer.alloc(4096, 7))
  return {
    bvid: BVID,
    p: 2,
    capturedAt: CAPTURED,
    meta: {
      bvid: BVID,
      title: '辣子鸡：油温与辣椒',
      owner: '川味灶台',
      url: `https://www.bilibili.com/video/${BVID}`,
      fetchedAt: CAPTURED,
    },
    html:
      '<html><head><style>body{color:red}</style>' +
      '<script>alert("x")</script><link rel="stylesheet" href="https://track.example/a.css"></head>' +
      '<body><h1>标题</h1><a href="/local">站内</a>' +
      '<img src="https://track.example/p.gif" onerror="alert(2)">' +
      '<a href="javascript:alert(3)">坏链接</a></body></html>',
    subtitles: [
      { start: 0, end: 2, text: '第一句' },
      { start: 2, end: 4, text: '第二句' },
      { start: 4, end: 6, text: '第三句' },
    ],
    danmaku: [
      { t: 1, text: '弹幕一' },
      { t: 2, text: '弹幕二' },
      { t: 3, text: '弹幕三' },
    ],
    hotComments: makeHotComments(105),
    cover: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
    videoBackup: {
      sourcePath: videoSource,
      width: 854,
      height: 480,
      durationSec: 12.5,
      capturedAt: CAPTURED,
    },
    now: CAPTURED,
    ...overrides,
  }
}

test('sanitizeHtml strips scripts, handlers, dangerous URLs and external resources', () => {
  const dirty =
    '<article onclick="evil()">' +
    '<script>alert(1)</script>' +
    '<style>@import url(https://evil/x.css);</style>' +
    '<iframe src="https://evil/frame"></iframe>' +
    '<object data="https://evil/o"><p>fallback</p></object>' +
    '<noscript><img src="https://track/p.gif"></noscript>' +
    '<base href="https://evil/">' +
    '<link rel="stylesheet" href="https://evil/a.css">' +
    '<meta http-equiv="refresh" content="0;url=https://evil/">' +
    '<img src="https://track/p.gif" onerror="alert(2)">' +
    '<img src="//cdn.evil/p.gif">' +
    '<a href="javascript:alert(3)">坏链接</a>' +
    '<a href="java&#x73;cript:alert(4)">实体绕过</a>' +
    '<a href="https://evil.example/track">外部链接</a>' +
    '<a href="/local/page">站内</a>' +
    '<a href="#anchor">锚点</a>' +
    '<img src="data:image/png;base64,AAAA" alt="封面">' +
    '<p>正文保留</p>' +
    '</article>'
  const clean = sanitizeHtml(dirty)
  for (const forbidden of [
    '<script',
    'alert(1)',
    '<style',
    '<iframe',
    '<object',
    'fallback',
    '<noscript',
    '<base',
    '<link',
    'http-equiv',
    'onclick',
    'onerror',
    'javascript:',
    'https://',
    '//cdn.evil',
    'track.example',
    'evil.example',
    'evil/frame',
  ]) {
    assert.equal(clean.includes(forbidden), false, `must remove ${forbidden}`)
  }
  for (const kept of ['站内', '/local/page', '#anchor', '正文保留', 'data:image/png;base64,AAAA', '锚点']) {
    assert.equal(clean.includes(kept), true, `must keep ${kept}`)
  }

  const report = htmlSecurityReport(dirty)
  assert.ok(report.removedScripts >= 4, `removed scripts: ${report.removedScripts}`)
  assert.ok(report.removedHandlers >= 4, `removed handlers: ${report.removedHandlers}`)
  assert.ok(report.removedExternal >= 5, `removed external: ${report.removedExternal}`)
  assert.equal(report.clean, false)

  const safeMarkup = '<p>hello <a href="#a">x</a></p>'
  assert.equal(sanitizeHtml(safeMarkup), safeMarkup)
  const cleanReport = htmlSecurityReport(safeMarkup)
  assert.deepEqual(cleanReport, {
    removedScripts: 0,
    removedHandlers: 0,
    removedExternal: 0,
    clean: true,
  })
  assert.equal(typeof report, 'object')
})

test('sanitizeHtml is non-throwing and drops unclosed scripts to the end', () => {
  assert.equal(sanitizeHtml(undefined), '')
  assert.equal(sanitizeHtml(null), '')
  assert.equal(sanitizeHtml(12345), '')
  assert.equal(sanitizeHtml('<p>a</p><script>alert(1)'), '<p>a</p>')
  assert.equal(sanitizeHtml('<div>ok</div><img src="x" onload=alert(1)>').includes('onload'), false)
  assert.equal(sanitizeHtml('<a href="vbscript:msgbox(1)">x</a>'), '<a>x</a>')
  assert.equal(sanitizeHtml('<a href="data:text/html,<script>1</script>">x</a>'), '<a>x</a>')
})

test('capture path helpers validate bvid, page and capturedAt', (t) => {
  const { paths } = makePaths(t)
  const stamp = snapshotCaptureStamp('2026-12-16T06:00:00.000Z')
  assert.equal(stamp, '20261216-060000')
  assert.equal(snapshotCaptureStamp('20261216-060000'), '20261216-060000')
  // +08:00 is converted to UTC.
  assert.equal(snapshotCaptureStamp('2026-12-16T14:00:00+08:00'), '20261216-060000')
  assert.throws(() => snapshotCaptureStamp('not-a-date'), (error) => error instanceof PathError && error.code === 'INVALID_CAPTURED_AT')

  const dir = snapshotCaptureDir(paths, BVID, 2, CAPTURED)
  assert.equal(dir, path.join(paths.snapshotsDir, BVID, 'p2', '20261216-060000'))
  const files = snapshotCaptureFiles(paths, BVID, 2, CAPTURED)
  assert.equal(files.dir, dir)
  assert.equal(files.videoBackup, path.join(dir, 'video', 'backup-480p.mp4'))
  assert.equal(files.cover, path.join(dir, 'media', 'cover.jpg'))
  for (const key of Object.keys(files)) {
    if (typeof files[key] === 'string') {
      assert.equal(files[key].startsWith(paths.snapshotsDir), true, `${key} stays in snapshotsDir`)
    }
  }
  assert.throws(
    () => snapshotCaptureDir(paths, '../evil', 1, CAPTURED),
    (error) => error.code === 'INVALID_BVID',
  )
  assert.throws(
    () => snapshotCaptureDir(paths, BVID, 0, CAPTURED),
    (error) => error.code === 'INVALID_SNAPSHOT_PAGE',
  )
  assert.throws(
    () => snapshotCaptureDir(paths, BVID, 1, '../20261216-060000'),
    (error) => error.code === 'INVALID_CAPTURED_AT',
  )
})

test('writeSnapshotFiles writes the full capture layout and manifest', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const input = fullCaptureInput(workspacePath)
  const result = writeSnapshotFiles(paths, input)
  assert.equal(result.ok, true, result.message)
  const expectedDir = path.join(paths.snapshotsDir, BVID, 'p2', '20261216-060000')
  assert.equal(result.dir, expectedDir)

  for (const name of [
    'page.html',
    'meta.json',
    'subtitles.json',
    'danmaku.ndjson.gz',
    'hot-comments.json',
    'manifest.json',
    'media/cover.jpg',
    'video/backup-480p.mp4',
  ]) {
    assert.equal(fs.existsSync(path.join(expectedDir, ...name.split('/'))), true, `${name} written`)
  }

  // page.html is sanitized before hitting disk.
  const savedHtml = fs.readFileSync(path.join(expectedDir, 'page.html'), 'utf8')
  assert.equal(savedHtml.includes('<script'), false)
  assert.equal(savedHtml.includes('onerror'), false)
  assert.equal(savedHtml.includes('https://'), false)
  assert.equal(savedHtml.includes('标题'), true)

  // manifest.json structure.
  const manifest = JSON.parse(fs.readFileSync(path.join(expectedDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.schemaVersion, SNAPSHOT_SCHEMA_VERSION)
  assert.equal(manifest.bvid, BVID)
  assert.equal(manifest.p, 2)
  assert.equal(manifest.capturedAt, CAPTURED)
  assert.match(manifest.contentHash, /^sha256:[0-9a-f]{64}$/)
  assert.match(manifest.updatedAt, /^2026-12-16T06:00:00/)
  assert.deepEqual(manifest.counts, {
    hotCommentsLimit: 100,
    hotCommentsCaptured: 100,
    repliesCaptured: 3,
    repliesNotCounted: true,
    subtitles: 3,
    danmaku: 3,
  })
  assert.deepEqual(manifest.complete, {
    meta: true,
    html: true,
    subtitles: true,
    danmaku: true,
    hotComments: true,
  })
  assert.equal(manifest.videoBackup.status, 'ok')
  assert.equal(manifest.videoBackup.path, 'video/backup-480p.mp4')
  assert.equal(manifest.videoBackup.width, 854)
  assert.equal(manifest.videoBackup.height, 480)
  assert.equal(manifest.videoBackup.durationSec, 12.5)
  assert.equal(manifest.videoBackup.bytes, 4096)
  assert.match(manifest.videoBackup.sha256, /^sha256:[0-9a-f]{64}$/)
  assert.equal(
    manifest.videoBackup.sha256,
    manifest.files['video/backup-480p.mp4'].sha256,
  )
  assert.equal(Object.prototype.hasOwnProperty.call(manifest.files, 'manifest.json'), false)
  for (const name of Object.keys(manifest.files)) {
    assert.equal(SNAPSHOT_ALLOWED_FILES.includes(name), true, `${name} allowed`)
    const entry = manifest.files[name]
    const actual = fs.readFileSync(path.join(expectedDir, ...name.split('/')))
    assert.equal(entry.bytes, actual.length)
  }
  assert.equal(manifest.files['video/backup-480p.mp4'].bytes, 4096)
  assert.equal(manifest.htmlSanitized.removedScripts >= 1, true)
  assert.equal(manifest.htmlSanitized.removedHandlers >= 1, true)
  assert.equal(manifest.htmlSanitized.removedExternal >= 1, true)

  // Byte accounting.
  assert.equal(result.bytes.html, manifest.files['page.html'].bytes)
  assert.equal(result.bytes.video, 4096)
  assert.equal(result.bytes.total > result.bytes.html + result.bytes.video, true)
  assert.equal(result.bytes.total, Object.values(manifest.files).reduce((sum, row) => sum + row.bytes, 0))

  // gzip decompresses and round-trips every danmaku line.
  const gz = fs.readFileSync(path.join(expectedDir, 'danmaku.ndjson.gz'))
  const lines = zlib
    .gunzipSync(gz)
    .toString('utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(lines.length, 3)
  assert.deepEqual(lines[1], { t: 2, text: '弹幕二' })

  // hot comments: 100 stored, replies nested and not counted toward the limit.
  const hot = JSON.parse(fs.readFileSync(path.join(expectedDir, 'hot-comments.json'), 'utf8'))
  assert.equal(hot.limit, 100)
  assert.equal(hot.repliesNotCounted, true)
  assert.equal(hot.items.length, 100)
  assert.equal(hot.total, 100)
  assert.equal(hot.repliesCaptured, 3)
  assert.equal(hot.items[0].repliesCount, 2)
  assert.equal(hot.items[0].replies.length, 2)
  assert.equal(hot.items[1].repliesCount, 1)
  assert.equal(hot.items[99].text, '热评 99')
  assert.equal(hot.items.some((item) => item.text === '热评 100'), false)
  assert.equal(hot.repliesNotCounted, true)

  // video backup is one exact copy of the source.
  assert.equal(
    Buffer.compare(
      fs.readFileSync(path.join(expectedDir, 'video', 'backup-480p.mp4')),
      fs.readFileSync(input.videoBackup.sourcePath),
    ),
    0,
  )
  assert.equal(fs.existsSync(path.join(paths.mediaDir, BVID)), false, 'no second media copy')
  assert.equal(fs.existsSync(path.join(paths.favoritesDir, BVID)), false)
})

test('readSnapshotManifest picks the latest capture and reports missing/corrupt captures', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const first = writeSnapshotFiles(paths, fullCaptureInput(workspacePath))
  assert.equal(first.ok, true)
  const laterInput = fullCaptureInput(workspacePath, { capturedAt: CAPTURED_LATER, p: 2 })
  laterInput.meta = { ...laterInput.meta, title: '第二次抓取' }
  const second = writeSnapshotFiles(paths, laterInput)
  assert.equal(second.ok, true)

  const latest = readSnapshotManifest(paths, { bvid: BVID, p: 2 })
  assert.equal(latest.ok, true)
  assert.equal(latest.manifest.capturedAt, CAPTURED_LATER)
  assert.equal(latest.dir, second.dir)
  assert.equal(latest.stamp, '20261216-060500')

  const explicitIso = readSnapshotManifest(paths, { bvid: BVID, p: 2, capturedAt: CAPTURED })
  assert.equal(explicitIso.ok, true)
  assert.equal(explicitIso.manifest.capturedAt, CAPTURED)
  const explicitStamp = readSnapshotManifest(paths, { bvid: BVID, p: 2, capturedAt: '20261216-060000' })
  assert.equal(explicitStamp.ok, true)
  assert.equal(explicitStamp.dir, first.dir)

  const missingBvid = readSnapshotManifest(paths, { bvid: 'BV1Gx411c7hQ', p: 1 })
  assert.equal(missingBvid.ok, false)
  assert.equal(missingBvid.code, 'SNAPSHOT_NOT_FOUND')
  const missingPage = readSnapshotManifest(paths, { bvid: BVID, p: 9 })
  assert.equal(missingPage.code, 'SNAPSHOT_NOT_FOUND')
  const badBvid = readSnapshotManifest(paths, { bvid: '../evil', p: 1 })
  assert.equal(badBvid.ok, false)
  assert.equal(badBvid.code, 'INVALID_BVID')

  // Capture dir without manifest.json → partial.
  const noManifestDir = snapshotCaptureDir(paths, BVID, 3, '2026-12-16T07:00:00.000Z')
  fs.mkdirSync(noManifestDir, { recursive: true })
  const partial = readSnapshotManifest(paths, { bvid: BVID, p: 3 })
  assert.equal(partial.ok, false)
  assert.equal(partial.code, 'SNAPSHOT_PARTIAL')
  assert.deepEqual(partial.missing, ['manifest.json'])

  // Corrupt manifest JSON → invalid.
  const corruptDir = snapshotCaptureDir(paths, BVID, 4, '2026-12-16T07:00:00.000Z')
  fs.mkdirSync(corruptDir, { recursive: true })
  fs.writeFileSync(path.join(corruptDir, 'manifest.json'), '{ broken json')
  const corrupt = readSnapshotManifest(paths, { bvid: BVID, p: 4 })
  assert.equal(corrupt.ok, false)
  assert.equal(corrupt.code, 'SNAPSHOT_INVALID')
  assert.ok(corrupt.errors.some((row) => row.code === 'MANIFEST_PARSE_ERROR'))

  // A listed file deleted after the manifest → partial with the missing list.
  fs.rmSync(path.join(first.dir, 'subtitles.json'))
  const vanished = readSnapshotManifest(paths, { bvid: BVID, p: 2, capturedAt: CAPTURED })
  assert.equal(vanished.ok, false)
  assert.equal(vanished.code, 'SNAPSHOT_PARTIAL')
  assert.deepEqual(vanished.missing, ['subtitles.json'])

  // Tampered manifest values → invalid.
  const tamperedDir = second.dir
  const tampered = JSON.parse(fs.readFileSync(path.join(tamperedDir, 'manifest.json'), 'utf8'))
  tampered.counts.hotCommentsLimit = 50
  tampered.counts.repliesNotCounted = false
  fs.writeFileSync(path.join(tamperedDir, 'manifest.json'), JSON.stringify(tampered))
  const invalid = readSnapshotManifest(paths, { bvid: BVID, p: 2, capturedAt: CAPTURED_LATER })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'SNAPSHOT_INVALID')
  const codes = invalid.errors.map((row) => row.code)
  assert.ok(codes.includes('MANIFEST_HOT_LIMIT'))
  assert.ok(codes.includes('MANIFEST_REPLIES_NOT_COUNTED'))
})

test('readSnapshotSection paginates hot, subtitles, danmaku and meta', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const input = fullCaptureInput(workspacePath, {
    subtitles: {
      provenance: 'ai',
      lines: [
        { start: 0, end: 2, text: '第一句' },
        { start: 2, end: 4, text: '第二句' },
        { start: 4, end: 6, text: '第三句' },
      ],
    },
  })
  assert.equal(writeSnapshotFiles(paths, input).ok, true)
  const ref = { bvid: BVID, p: 2, capturedAt: CAPTURED }

  const hotPage = readSnapshotSection(paths, ref, 'hot', { offset: 0, limit: 5 })
  assert.equal(hotPage.ok, true)
  assert.equal(hotPage.section, 'hot')
  assert.equal(hotPage.total, 100)
  assert.equal(HOT_COMMENTS_LIMIT, 100)
  assert.equal(hotPage.limit, 100)
  assert.equal(hotPage.repliesNotCounted, true)
  assert.equal(hotPage.pageSize, 5)
  assert.equal(hotPage.offset, 0)
  assert.equal(hotPage.nextOffset, 5)
  assert.equal(hotPage.items.length, 5)
  assert.equal(hotPage.items[0].replies.length, 2)
  assert.equal(hotPage.items[0].repliesCount, 2)

  const hotTail = readSnapshotSection(paths, ref, 'hot', { offset: 95, limit: 10 })
  assert.equal(hotTail.ok, true)
  assert.equal(hotTail.items.length, 5)
  assert.equal(hotTail.items[4].text, '热评 99')
  assert.equal(Object.prototype.hasOwnProperty.call(hotTail, 'nextOffset'), false)

  const hotBeyond = readSnapshotSection(paths, ref, 'hot', { offset: 200, limit: 10 })
  assert.equal(hotBeyond.ok, true)
  assert.deepEqual(hotBeyond.items, [])
  assert.equal(hotBeyond.total, 100)

  const subtitles = readSnapshotSection(paths, ref, 'subtitles', { offset: 1, limit: 2 })
  assert.equal(subtitles.ok, true)
  assert.equal(subtitles.section, 'subtitles')
  assert.equal(subtitles.total, 3)
  assert.equal(subtitles.offset, 1)
  assert.equal(subtitles.limit, 2)
  assert.equal(subtitles.provenance, 'ai')
  assert.deepEqual(subtitles.items.map((item) => item.text), ['第二句', '第三句'])

  const subtitlesFirst = readSnapshotSection(paths, ref, 'subtitles', { offset: 0, limit: 1 })
  assert.equal(subtitlesFirst.items.length, 1)
  assert.equal(subtitlesFirst.nextOffset, 1)

  const danmaku = readSnapshotSection(paths, ref, 'danmaku', { offset: 1, limit: 1 })
  assert.equal(danmaku.ok, true)
  assert.equal(danmaku.section, 'danmaku')
  assert.equal(danmaku.total, 3)
  assert.deepEqual(danmaku.items, [{ t: 2, text: '弹幕二' }])
  assert.equal(danmaku.nextOffset, 2)

  const meta = readSnapshotSection(paths, ref, 'meta')
  assert.equal(meta.ok, true)
  assert.equal(meta.section, 'meta')
  assert.equal(meta.meta.title, '辣子鸡：油温与辣椒')
  assert.equal(meta.bvid, BVID)
  assert.equal(meta.p, 2)

  const badSection = readSnapshotSection(paths, ref, 'secrets')
  assert.equal(badSection.ok, false)
  assert.equal(badSection.code, 'INVALID_SECTION')

  // A capture with meta only: missing sections report SNAPSHOT_PARTIAL.
  const partialWrite = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 5,
    capturedAt: CAPTURED,
    meta: { title: '只有元数据' },
    now: CAPTURED,
  })
  assert.equal(partialWrite.ok, true, partialWrite.message)
  assert.deepEqual(partialWrite.manifest.complete, {
    meta: true,
    html: false,
    subtitles: false,
    danmaku: false,
    hotComments: false,
  })
  const partialRef = { bvid: BVID, p: 5, capturedAt: CAPTURED }
  for (const section of ['hot', 'subtitles', 'danmaku']) {
    const missing = readSnapshotSection(paths, partialRef, section)
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'SNAPSHOT_PARTIAL', `${section} should be partial`)
    assert.equal(missing.section, section)
  }
  const metaOnly = readSnapshotSection(paths, partialRef, 'meta')
  assert.equal(metaOnly.ok, true)
  assert.equal(metaOnly.meta.title, '只有元数据')

  const noRef = readSnapshotSection(paths, { bvid: BVID, p: 42 }, 'meta')
  assert.equal(noRef.ok, false)
  assert.equal(noRef.code, 'SNAPSHOT_NOT_FOUND')
})

test('summarizeSnapshots totals valid captures and ignores legacy dirs', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const full = writeSnapshotFiles(paths, fullCaptureInput(workspacePath))
  assert.equal(full.ok, true)
  // A later meta-only capture of the same video counts as a second item.
  const metaOnly = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 2,
    capturedAt: CAPTURED_LATER,
    meta: { title: '补抓元数据' },
    now: CAPTURED_LATER,
  })
  assert.equal(metaOnly.ok, true)

  // A corrupt capture directory (manifest.json unparsable).
  const brokenDir = snapshotCaptureDir(paths, BVID, 3, CAPTURED)
  fs.mkdirSync(brokenDir, { recursive: true })
  fs.writeFileSync(path.join(brokenDir, 'manifest.json'), 'not json at all')

  // Legacy layout snapshots/<bvid>/ with loose files is ignored.
  const legacyDir = path.join(paths.snapshotsDir, 'BV1000000001')
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'cover.jpg'), Buffer.alloc(10))
  fs.mkdirSync(path.join(paths.snapshotsDir, BVID), { recursive: true })
  fs.writeFileSync(path.join(paths.snapshotsDir, BVID, 'legacy.jpg'), Buffer.alloc(5))

  const summary = summarizeSnapshots(paths)
  assert.equal(summary.ok, true)
  assert.equal(summary.items.length, 3)
  const valid = summary.items.filter((item) => item.status === 'ok')
  assert.equal(valid.length, 2)
  assert.equal(valid[0].capturedAt, CAPTURED)
  assert.equal(valid[0].status, 'ok')
  assert.equal(valid[0].complete.hotComments, true)
  assert.equal(valid[0].videoBackup.status, 'ok')
  assert.equal(valid[0].bytes.video, 4096)
  assert.equal(valid[0].bytes.html, full.bytes.html)
  assert.equal(valid[0].bytes.total, full.bytes.total)
  assert.equal(valid[1].capturedAt, CAPTURED_LATER)
  assert.equal(valid[1].videoBackup.status, 'off')
  assert.equal(valid[1].bytes.video, 0)
  assert.equal(valid[1].bytes.total, metaOnly.bytes.total)
  assert.equal(valid[1].complete.meta, true)

  const broken = summary.items.find((item) => item.status === 'invalid')
  assert.ok(broken)
  assert.equal(broken.p, 3)
  assert.equal(broken.code, 'SNAPSHOT_INVALID')
  assert.deepEqual(broken.bytes, { html: 0, video: 0, total: 0 })
  assert.equal(summary.items.some((item) => item.bvid === 'BV1000000001'), false)

  assert.deepEqual(summary.totals, {
    count: 2,
    htmlBytes: valid[0].bytes.html,
    videoBytes: 4096,
    totalBytes: valid[0].bytes.total + valid[1].bytes.total,
  })
})

test('resolveSnapshotFile is the allowlisted single-copy resolver', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const written = writeSnapshotFiles(paths, fullCaptureInput(workspacePath))
  assert.equal(written.ok, true)
  const ref = { bvid: BVID, p: 2, capturedAt: CAPTURED }

  for (const file of ['page.html', 'meta.json', 'hot-comments.json', 'subtitles.json', 'manifest.json', 'media/cover.jpg', 'video/backup-480p.mp4']) {
    const resolved = resolveSnapshotFile(paths, { ...ref, file })
    assert.equal(resolved.ok, true, `${file} should resolve`)
    assert.equal(fs.existsSync(resolved.path), true)
    assert.equal(resolved.path.startsWith(written.dir + path.sep), true)
    assert.equal(resolved.path.startsWith(paths.snapshotsDir), true)
    assert.equal(resolved.bvid, BVID)
    assert.equal(resolved.p, 2)
    assert.equal(resolved.file, file)
  }

  const backupPath = videoBackupPath(paths, BVID, 2, CAPTURED)
  assert.equal(backupPath, path.join(written.dir, 'video', 'backup-480p.mp4'))
  assert.equal(fs.statSync(backupPath).size, 4096)

  // Latest capture resolution (no capturedAt).
  const latestFile = resolveSnapshotFile(paths, { bvid: BVID, p: 2, file: 'hot-comments.json' })
  assert.equal(latestFile.ok, true)
  assert.equal(latestFile.path.startsWith(written.dir), true)

  for (const bad of [
    '../meta.json',
    'meta.json/../../secret',
    'cookies.json',
    'credentials.json',
    '/etc/passwd',
    'evil.mp4',
    '',
    null,
    42,
  ]) {
    const refused = resolveSnapshotFile(paths, { ...ref, file: bad })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'SNAPSHOT_FILE_NOT_ALLOWED', `file ${JSON.stringify(bad)}`)
  }
  const absolute = resolveSnapshotFile(paths, { ...ref, file: path.join(written.dir, 'meta.json') })
  assert.equal(absolute.ok, false)
  assert.equal(absolute.code, 'SNAPSHOT_FILE_NOT_ALLOWED')

  const missingVideo = resolveSnapshotFile(paths, { bvid: BVID, p: 9, file: 'meta.json' })
  assert.equal(missingVideo.ok, false)
  assert.equal(missingVideo.code, 'SNAPSHOT_NOT_FOUND')

  // Meta-only capture: meta resolves, hot-comments does not exist.
  const partial = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 7,
    capturedAt: CAPTURED,
    meta: { title: 'only meta' },
    now: CAPTURED,
  })
  assert.equal(partial.ok, true)
  assert.equal(resolveSnapshotFile(paths, { bvid: BVID, p: 7, capturedAt: CAPTURED, file: 'meta.json' }).ok, true)
  const missingFile = resolveSnapshotFile(paths, { bvid: BVID, p: 7, capturedAt: CAPTURED, file: 'hot-comments.json' })
  assert.equal(missingFile.ok, false)
  assert.equal(missingFile.code, 'SNAPSHOT_FILE_NOT_FOUND')
  const escaped = resolveSnapshotFile(paths, { bvid: BVID, p: 7, capturedAt: '../p7', file: 'meta.json' })
  assert.equal(escaped.ok, false)
  assert.equal(escaped.code, 'INVALID_CAPTURED_AT')
})

test('quality video backups use backup-<height>p.mp4 and the dynamic allowlist', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const source720 = path.join(workspacePath, 'source-720.mp4')
  fs.writeFileSync(source720, Buffer.alloc(5000, 9))
  const written = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 3,
    capturedAt: CAPTURED,
    meta: { title: '720p 备份' },
    html: '<p>正文</p>',
    videoBackup: {
      sourcePath: source720,
      path: 'video/backup-720p.mp4',
      width: 1280,
      height: 720,
      durationSec: 12.5,
      capturedAt: CAPTURED,
    },
    now: CAPTURED,
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.manifest.videoBackup.status, 'ok')
  assert.equal(written.manifest.videoBackup.path, 'video/backup-720p.mp4')
  assert.equal(written.manifest.files['video/backup-720p.mp4'].bytes, 5000)
  assert.equal(written.manifest.files['video/backup-480p.mp4'], undefined)
  assert.equal(fs.existsSync(path.join(written.dir, 'video', 'backup-720p.mp4')), true)
  assert.equal(fs.existsSync(path.join(written.dir, 'video', 'backup-480p.mp4')), false)
  assert.equal(written.bytes.video, 5000)
  assert.equal(validateManifest(written.manifest).ok, true)
  const reread = readSnapshotManifest(paths, { bvid: BVID, p: 3, capturedAt: CAPTURED })
  assert.equal(reread.ok, true)
  assert.equal(reread.manifest.videoBackup.path, 'video/backup-720p.mp4')
  assert.equal(summarizeSnapshots(paths).totals.videoBytes, 5000)
  assert.equal(findSnapshotVideoBackup(written.dir, written.manifest), 'video/backup-720p.mp4')
  const resolved720 = resolveSnapshotFile(paths, {
    bvid: BVID,
    p: 3,
    capturedAt: CAPTURED,
    file: 'video/backup-720p.mp4',
  })
  assert.equal(resolved720.ok, true, JSON.stringify(resolved720))

  // A maxHeight option names the 1080p file without an explicit path.
  const source1080 = path.join(workspacePath, 'source-1080.mp4')
  fs.writeFileSync(source1080, Buffer.alloc(6000, 5))
  const hd = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 4,
    capturedAt: CAPTURED,
    meta: { title: '1080p 备份' },
    videoMaxHeight: 1080,
    videoBackup: { sourcePath: source1080, width: 1920, height: 1080 },
    now: CAPTURED,
  })
  assert.equal(hd.ok, true, JSON.stringify(hd))
  assert.equal(hd.manifest.videoBackup.path, 'video/backup-1080p.mp4')
  assert.equal(fs.existsSync(path.join(hd.dir, 'video', 'backup-1080p.mp4')), true)
  assert.equal(isAllowedSnapshotFile('video/backup-2160p.mp4'), true)

  for (const good of [
    'video/backup-480p.mp4',
    'video/backup-720p.mp4',
    'video/backup-1080p.mp4',
    'video/backup-2160p.mp4',
  ]) {
    assert.equal(isAllowedSnapshotFile(good), true, good)
    assert.equal(isVideoBackupFile(good), true, good)
  }
  for (const bad of [
    'video/backup-48p.mp4',
    'video/backup-12345p.mp4',
    'video/backup-720p.mp4/../x',
    '../video/backup-720p.mp4',
    'video/backup-evil.mp4',
  ]) {
    assert.equal(isAllowedSnapshotFile(bad), false, bad)
    assert.equal(isVideoBackupFile(bad), false, bad)
  }
  for (const bad of ['video/backup-48p.mp4', 'video/backup-12345p.mp4', '../video/backup-720p.mp4']) {
    const refused = resolveSnapshotFile(paths, {
      bvid: BVID,
      p: 3,
      capturedAt: CAPTURED,
      file: bad,
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'SNAPSHOT_FILE_NOT_ALLOWED')
  }

  const badPath = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 5,
    capturedAt: CAPTURED,
    meta: { title: '坏路径' },
    videoBackup: { sourcePath: source720, path: '../evil.mp4' },
    now: CAPTURED,
  })
  assert.equal(badPath.ok, false)
  assert.equal(badPath.code, 'INVALID_VIDEO_BACKUP')
})

test('buildManifest and validateManifest enforce exactly one quality video backup', () => {
  const digest = 'sha256:' + 'b'.repeat(64)
  const files = {
    'meta.json': { bytes: 12, sha256: digest },
    'video/backup-720p.mp4': { bytes: 5000, sha256: digest },
  }
  const base = {
    bvid: BVID,
    p: 1,
    capturedAt: CAPTURED,
    files,
    counts: { hotCommentsCaptured: 0, repliesCaptured: 0, subtitles: 0, danmaku: 0 },
    complete: { meta: true, html: false, subtitles: false, danmaku: false, hotComments: false },
    now: CAPTURED,
  }
  const manifest = buildManifest({
    ...base,
    videoBackup: { status: 'ok', path: 'video/backup-720p.mp4' },
  })
  assert.equal(manifest.videoBackup.path, 'video/backup-720p.mp4')
  assert.equal(manifest.videoBackup.bytes, 5000)
  assert.equal(validateManifest(manifest).ok, true, JSON.stringify(validateManifest(manifest).errors))
  assert.throws(
    () =>
      buildManifest({
        ...base,
        videoBackup: { status: 'ok', path: 'video/backup-1080p.mp4' },
      }),
    (error) => error instanceof SnapshotError && error.code === 'INVALID_VIDEO_BACKUP',
  )
  assert.throws(
    () =>
      buildManifest({
        ...base,
        files: { ...files, 'video/backup-1080p.mp4': { bytes: 6000, sha256: digest } },
        videoBackup: { status: 'ok' },
      }),
    (error) => error instanceof SnapshotError && error.code === 'INVALID_VIDEO_BACKUP',
  )
  const twoVideos = structuredClone(manifest)
  twoVideos.files['video/backup-1080p.mp4'] = { bytes: 6000, sha256: digest }
  assert.equal(
    validateManifest(twoVideos).errors.some((row) => row.code === 'MANIFEST_VIDEO_BACKUP'),
    true,
  )
  const mismatched = structuredClone(manifest)
  mismatched.videoBackup.path = 'video/backup-1080p.mp4'
  assert.equal(
    validateManifest(mismatched).errors.some((row) => row.code === 'MANIFEST_VIDEO_BACKUP'),
    true,
  )
  const extraVideoOff = structuredClone(manifest)
  extraVideoOff.videoBackup = { status: 'off' }
  assert.equal(
    validateManifest(extraVideoOff).errors.some((row) => row.code === 'MANIFEST_VIDEO_BACKUP'),
    true,
  )
})

test('buildManifest / validateManifest round-trip and reject tampering', () => {
  const digest = 'sha256:' + 'a'.repeat(64)
  const input = {
    bvid: BVID,
    p: 1,
    capturedAt: CAPTURED,
    files: {
      'meta.json': { bytes: 12, sha256: digest },
      'page.html': { bytes: 34, sha256: digest },
    },
    counts: { hotCommentsCaptured: 0, repliesCaptured: 0, subtitles: 0, danmaku: 0 },
    complete: { meta: true, html: true, subtitles: false, danmaku: false, hotComments: false },
    videoBackup: { status: 'off' },
    now: CAPTURED,
  }
  const manifest = buildManifest(input)
  assert.equal(manifest.schemaVersion, 2)
  assert.equal(manifest.counts.hotCommentsLimit, 100)
  assert.equal(manifest.counts.repliesNotCounted, true)
  assert.match(manifest.contentHash, /^sha256:/)
  assert.equal(validateManifest(manifest).ok, true)
  assert.equal(buildManifest(input).contentHash, manifest.contentHash)
  assert.notEqual(buildManifest({ ...input, hashSeed: 'x' }).contentHash, manifest.contentHash)

  const noHashSeed = buildManifest({ ...input, files: { 'meta.json': { bytes: 12, sha256: 'a'.repeat(64) } }, complete: { meta: true, html: false, subtitles: false, danmaku: false, hotComments: false } })
  assert.equal(validateManifest(noHashSeed).ok, true, 'bare hex digest is normalized')

  for (const [label, badInput] of [
    ['bvid', { ...input, bvid: 'bad' }],
    ['capturedAt', { ...input, capturedAt: '' }],
    ['p', { ...input, p: 0 }],
    ['file name', { ...input, files: { 'evil.exe': { bytes: 1, sha256: digest } }, complete: { meta: false, html: false, subtitles: false, danmaku: false, hotComments: false } }],
    ['hot count', { ...input, counts: { ...input.counts, hotCommentsCaptured: 101 } }],
    ['complete mismatch', { ...input, complete: { meta: true, html: false, subtitles: false, danmaku: false, hotComments: false } }],
    ['backup ok no file', { ...input, videoBackup: { status: 'ok' } }],
    ['backup status', { ...input, videoBackup: { status: 'maybe' } }],
  ]) {
    assert.throws(() => buildManifest(badInput), (error) => error instanceof SnapshotError, `buildManifest should reject ${label}`)
  }

  const badCount = structuredClone(manifest)
  badCount.counts.hotCommentsCaptured = 101
  assert.ok(validateManifest(badCount).errors.some((row) => row.code === 'MANIFEST_HOT_COUNT'))
  const badNotCounted = structuredClone(manifest)
  badNotCounted.counts.repliesNotCounted = false
  assert.ok(validateManifest(badNotCounted).errors.some((row) => row.code === 'MANIFEST_REPLIES_NOT_COUNTED'))
  const tooHigh = structuredClone(manifest)
  tooHigh.schemaVersion = 1
  assert.ok(validateManifest(tooHigh).errors.some((row) => row.code === 'MANIFEST_SCHEMA_VERSION'))
  const extraFile = structuredClone(manifest)
  extraFile.files['evil.exe'] = { bytes: 1, sha256: digest }
  assert.ok(validateManifest(extraFile).errors.some((row) => row.code === 'MANIFEST_FILE_NOT_ALLOWED'))
  const inconsistent = structuredClone(manifest)
  inconsistent.complete.hotComments = true
  assert.ok(validateManifest(inconsistent).errors.some((row) => row.code === 'MANIFEST_COMPLETE_MISMATCH'))
  const credentials = structuredClone(manifest)
  credentials.cookie = 'x'
  assert.ok(validateManifest(credentials).errors.some((row) => row.code === 'MANIFEST_CREDENTIAL'))
  const missingBackupFile = structuredClone(manifest)
  missingBackupFile.videoBackup = {
    status: 'ok',
    path: 'video/backup-480p.mp4',
    bytes: 10,
    sha256: digest,
  }
  assert.ok(validateManifest(missingBackupFile).errors.some((row) => row.code === 'MANIFEST_VIDEO_BACKUP'))
  assert.equal(validateManifest(null).ok, false)
})

test('writeSnapshotFiles returns structured errors and records failed video backups honestly', (t) => {
  const { paths, workspacePath } = makePaths(t)
  const badBvid = writeSnapshotFiles(paths, { bvid: 'nope', capturedAt: CAPTURED, meta: {} })
  assert.equal(badBvid.ok, false)
  assert.equal(badBvid.code, 'INVALID_BVID')

  const noCapturedAt = writeSnapshotFiles(paths, { bvid: BVID, meta: {} })
  assert.equal(noCapturedAt.ok, false)
  assert.equal(noCapturedAt.code, 'INVALID_CAPTURED_AT')

  const badCapturedAt = writeSnapshotFiles(paths, { bvid: BVID, capturedAt: 'not-a-date', meta: {} })
  assert.equal(badCapturedAt.ok, false)
  assert.equal(badCapturedAt.code, 'INVALID_CAPTURED_AT')

  const noMeta = writeSnapshotFiles(paths, { bvid: BVID, capturedAt: CAPTURED })
  assert.equal(noMeta.ok, false)
  assert.equal(noMeta.code, 'INVALID_SNAPSHOT_PARAM')

  const badHtml = writeSnapshotFiles(paths, { bvid: BVID, capturedAt: CAPTURED, meta: {}, html: 42 })
  assert.equal(badHtml.ok, false)
  assert.equal(badHtml.code, 'INVALID_SNAPSHOT_PARAM')

  const secret = writeSnapshotFiles(paths, {
    bvid: BVID,
    capturedAt: CAPTURED,
    meta: { title: 'bad', SESSDATA: 'value' },
    now: CAPTURED,
  })
  assert.equal(secret.ok, false)
  assert.equal(secret.code, 'CREDENTIAL_IN_PAYLOAD')
  assert.equal(fs.existsSync(snapshotCaptureDir(paths, BVID, 1, CAPTURED)), false, 'nothing written on credential refusal')

  const failedBackup = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 1,
    capturedAt: CAPTURED,
    meta: { title: '备份失败不阻塞' },
    html: '<p>ok</p>',
    videoBackup: { sourcePath: path.join(workspacePath, 'missing.mp4'), code: 'VIDEO_UNAVAILABLE' },
    now: CAPTURED,
  })
  assert.equal(failedBackup.ok, true, failedBackup.message)
  assert.equal(failedBackup.manifest.videoBackup.status, 'failed')
  assert.equal(failedBackup.manifest.videoBackup.code, 'VIDEO_UNAVAILABLE')
  assert.equal(failedBackup.manifest.files['video/backup-480p.mp4'], undefined)
  assert.equal(failedBackup.bytes.video, 0)
  assert.equal(validateManifest(failedBackup.manifest).ok, true)
  const reread = readSnapshotManifest(paths, { bvid: BVID, p: 1, capturedAt: CAPTURED })
  assert.equal(reread.ok, true)
  assert.equal(reread.manifest.videoBackup.status, 'failed')

  const badCover = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 2,
    capturedAt: CAPTURED,
    meta: { title: '坏封面忽略' },
    cover: { sourcePath: path.join(workspacePath, 'missing-cover.jpg') },
    now: CAPTURED,
  })
  assert.equal(badCover.ok, true)
  assert.equal(badCover.manifest.files['media/cover.jpg'], undefined)
})

test('validateNote validates the optional snapshot reference shape', async () => {
  const { validateNote } = await import('../src/contracts.js')
  const note = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'),
  )
  const okNote = structuredClone(note)
  okNote.snapshot = { bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: CAPTURED, hash: 'sha256:' + 'c'.repeat(64), videoBackup: 'ok' }
  assert.equal(validateNote(okNote).ok, true)

  const minNote = structuredClone(note)
  minNote.snapshot = { bvid: 'BV1cZWu6ZENJ', capturedAt: CAPTURED }
  assert.equal(validateNote(minNote).ok, true)

  const badBvid = structuredClone(note)
  badBvid.snapshot = { bvid: 'BVshort', capturedAt: CAPTURED }
  assert.ok(validateNote(badBvid).errors.some((row) => row.code === 'INVALID_SNAPSHOT' && row.path === 'note.snapshot.bvid'))

  const noCaptured = structuredClone(note)
  noCaptured.snapshot = { bvid: 'BV1cZWu6ZENJ', capturedAt: '' }
  assert.ok(validateNote(noCaptured).errors.some((row) => row.code === 'INVALID_SNAPSHOT'))

  const badPage = structuredClone(note)
  badPage.snapshot = { bvid: 'BV1cZWu6ZENJ', capturedAt: CAPTURED, p: 0 }
  assert.ok(validateNote(badPage).errors.some((row) => row.code === 'INVALID_SNAPSHOT' && row.path === 'note.snapshot.p'))

  const badBackup = structuredClone(note)
  badBackup.snapshot = { bvid: 'BV1cZWu6ZENJ', capturedAt: CAPTURED, videoBackup: 'maybe' }
  assert.ok(validateNote(badBackup).errors.some((row) => row.code === 'INVALID_SNAPSHOT' && row.path === 'note.snapshot.videoBackup'))

  const badHash = structuredClone(note)
  badHash.snapshot = { bvid: 'BV1cZWu6ZENJ', capturedAt: CAPTURED, hash: 'md5:123' }
  assert.ok(validateNote(badHash).errors.some((row) => row.code === 'INVALID_SNAPSHOT' && row.path === 'note.snapshot.hash'))

  const notObject = structuredClone(note)
  notObject.snapshot = 'BV1cZWu6ZENJ'
  assert.ok(validateNote(notObject).errors.some((row) => row.code === 'INVALID_SNAPSHOT'))
})
