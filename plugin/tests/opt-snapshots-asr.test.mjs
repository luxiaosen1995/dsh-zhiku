import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  SNAPSHOT_HASH_VERSION,
  SnapshotError,
  buildManifest,
  computeCaptureProbeHash,
  computeNormalizedContentHashV2,
  computeStoredContentHashV2,
  findLatestCaptureManifest,
  invalidateSummarizeSnapshotsCache,
  manifestComparableContentHash,
  planDuplicateCaptureCleanup,
  pruneDuplicateCaptures,
  pruneSnapshots,
  readCaptureProbeHash,
  summarizeSnapshots,
  validateManifest,
  writeSnapshotFiles,
} from '../src/snapshots.js'
import {
  DEFAULT_SNAPSHOT_REUSE_TTL_MS,
  SNAPSHOT_SETTINGS_DEFAULTS,
  createSnapshotCollector,
  snapshotSettingsOf,
} from '../src/snapshot-collect.js'
import { ensureLayout, resolvePaths } from '../src/paths.js'
import {
  asrCacheKeyOf,
  transcribeViaHostSpeech,
} from '../src/speech.js'

const BVID = 'BV1cZWu6ZENJ'

function makePaths(t) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-opt-snap-'))
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }))
  const paths = resolvePaths({ workspacePath })
  ensureLayout(paths)
  return { paths, workspacePath }
}

const baseInput = () => ({
  bvid: BVID,
  p: 1,
  capturedAt: '2026-12-26T10:00:00.000Z',
  files: {
    'meta.json': { bytes: 100, sha256: 'a'.repeat(64) },
    'page.html': { bytes: 200, sha256: 'b'.repeat(64) },
  },
  counts: { hotCommentsCaptured: 0, repliesCaptured: 0, subtitles: 0, danmaku: 0 },
  complete: { meta: true, html: true, subtitles: false, danmaku: false, hotComments: false },
  videoBackup: { status: 'off' },
  now: '2026-12-26T10:00:00.000Z',
})

test('B1: buildManifest hashVersion default 2, v1 rollback formula, probeHash validation', () => {
  assert.equal(SNAPSHOT_HASH_VERSION, 2)
  const v2 = buildManifest(baseInput())
  const v2Later = buildManifest({ ...baseInput(), capturedAt: '2026-12-26T11:00:00.000Z' })
  assert.equal(v2.hashVersion, 2)
  assert.equal(v2.contentHash, v2Later.contentHash, 'v2 fallback contentHash ignores capturedAt')
  assert.equal(buildManifest({ ...baseInput(), hashSeed: 'seed-a' }).contentHash === buildManifest({ ...baseInput(), hashSeed: 'seed-b' }).contentHash, false)
  assert.equal(validateManifest(v2).ok, true)

  const v1 = buildManifest({ ...baseInput(), hashVersion: 1 })
  const v1Later = buildManifest({ ...baseInput(), hashVersion: 1, capturedAt: '2026-12-26T11:00:00.000Z' })
  assert.equal(v1.hashVersion, 1)
  assert.notEqual(v1.contentHash, v1Later.contentHash, 'v1 legacy formula still includes capturedAt')
  assert.notEqual(v1.contentHash, v2.contentHash)
  assert.equal(validateManifest(v1).ok, true)

  const probeHash = computeCaptureProbeHash({ bvid: BVID, p: 1, subtitlesLines: [], hotCommentItems: [] })
  const withProbe = buildManifest({ ...baseInput(), probeHash })
  assert.equal(withProbe.probeHash, probeHash)
  assert.equal(validateManifest(withProbe).ok, true)
  assert.throws(() => buildManifest({ ...baseInput(), probeHash: 'bad' }), (err) => err instanceof SnapshotError && err.code === 'INVALID_PROBE_HASH')
  assert.throws(() => buildManifest({ ...baseInput(), hashVersion: 3 }), (err) => err instanceof SnapshotError)

  const noHashVersion = { ...v2 }
  delete noHashVersion.hashVersion
  assert.equal(validateManifest(noHashVersion).ok, true)
  assert.equal(validateManifest({ ...v2, hashVersion: 9 }).ok, false)
  assert.equal(validateManifest({ ...v2, probeHash: 'bad' }).ok, false)
})

test('B1: v1 legacy capture vs v2 capture recompute identical semantic hash; volatile fields ignored', (t) => {
  const { paths } = makePaths(t)
  const videoFile = path.join(paths.dataRoot, 'src-video.mp4')
  fs.mkdirSync(path.dirname(videoFile), { recursive: true })
  const videoBytes = Buffer.from('fake-video-bytes-123')
  fs.writeFileSync(videoFile, videoBytes)

  const common = {
    bvid: BVID,
    p: 1,
    subtitles: { provenance: 'ai', lines: [{ from: 0, to: 2, text: '字幕一' }] },
    danmaku: ['{"text":"弹幕"}'],
    hotComments: [{ rpid: '1', text: '评论一', like: 10, replies: [{ text: '回复一' }] }],
    videoBackup: { status: 'ok', sourcePath: videoFile },
  }

  const v1 = writeSnapshotFiles(paths, {
    ...common,
    capturedAt: '2026-12-20T08:00:00.000Z',
    html: '<html><body>page version A</body></html>',
    hashVersion: 1,
    meta: { bvid: BVID, title: '标题', owner: 'UP主', durationSec: 100, url: 'https://www.bilibili.com/video/' + BVID, fetchedAt: '2026-12-20T08:00:00.000Z', htmlSecurity: { a: 1 } },
    now: '2026-12-20T08:00:00.000Z',
  })
  assert.equal(v1.ok, true, JSON.stringify(v1))
  assert.equal(v1.manifest.hashVersion, 1)
  assert.equal(typeof v1.manifest.probeHash, 'string')

  const v2 = writeSnapshotFiles(paths, {
    ...common,
    capturedAt: '2026-12-21T09:00:00.000Z',
    html: '<html><body>page version B totally different html bytes</body></html>',
    meta: { bvid: BVID, title: '标题', owner: 'UP主', durationSec: 100, url: 'https://www.bilibili.com/video/' + BVID, fetchedAt: '2026-12-21T09:00:00.000Z', htmlSecurity: { a: 2 }, reason: 'refresh' },
    now: '2026-12-21T09:00:00.000Z',
  })
  assert.equal(v2.ok, true, JSON.stringify(v2))
  assert.equal(v2.manifest.hashVersion, 2)
  assert.notEqual(v1.manifest.contentHash, v2.manifest.contentHash)

  const v1Recomputed = computeStoredContentHashV2(paths, { ...v1.manifest, dir: v1.dir })
  assert.equal(v1Recomputed, v2.manifest.contentHash)
  assert.equal(manifestComparableContentHash(paths, { ...v1.manifest, dir: v1.dir }), v2.manifest.contentHash)
  assert.equal(manifestComparableContentHash(paths, { ...v2.manifest, dir: v2.dir }), v2.manifest.contentHash)

  // Subtitle text change must change v2 contentHash.
  const v3 = writeSnapshotFiles(paths, {
    ...common,
    subtitles: { provenance: 'ai', lines: [{ from: 0, to: 2, text: '字幕二（变了）' }] },
    capturedAt: '2026-12-22T09:00:00.000Z',
    meta: { bvid: BVID, title: '标题', owner: 'UP主', durationSec: 100, url: 'https://www.bilibili.com/video/' + BVID },
  })
  assert.equal(v3.ok, true)
  assert.notEqual(v3.manifest.contentHash, v2.manifest.contentHash)

  // Missing subtitles file when complete.subtitles is true -> null recompute, fallback in comparable hash.
  fs.rmSync(path.join(v3.dir, 'subtitles.json'))
  assert.equal(computeStoredContentHashV2(paths, { ...v3.manifest, dir: v3.dir }), null)
  assert.equal(manifestComparableContentHash(paths, { ...v3.manifest, dir: v3.dir }), v3.manifest.contentHash)
})

test('B1/B2: probeHash ignores like jitter but changes on comment/reply/subtitle text', () => {
  const base = {
    bvid: BVID,
    subtitlesLines: [{ from: 0, to: 1, text: 'a' }],
    hotCommentItems: [{ rpid: 123, text: '赞', like: 3, repliesTotal: 5, replies: [{ text: '顶' }] }],
  }
  const h1 = computeCaptureProbeHash(base)
  const hLike = computeCaptureProbeHash({
    ...base,
    hotCommentItems: [{ rpid: '123', text: '赞', like: 999, repliesTotal: 50, replies: [{ text: '顶', like: 12 }] }],
  })
  assert.equal(h1, hLike)
  assert.notEqual(h1, computeCaptureProbeHash({ ...base, hotCommentItems: [{ rpid: 123, text: '踩', replies: [{ text: '顶' }] }] }))
  assert.notEqual(h1, computeCaptureProbeHash({ ...base, hotCommentItems: [{ rpid: 123, text: '赞', replies: [{ text: '踩' }] }] }))
  assert.notEqual(h1, computeCaptureProbeHash({ ...base, subtitlesLines: [{ from: 0, to: 1, text: 'b' }] }))
  assert.equal(computeNormalizedContentHashV2({ bvid: BVID, hashSeed: null }).length, 71)
})

test('B2: collectForNoteWithReuse probe_match / mismatch / refresh / ttl / fallback & never touches video', async (t) => {
  const { paths, workspacePath } = makePaths(t)
  const videoSource = path.join(workspacePath, 'video.mp4')
  fs.writeFileSync(videoSource, Buffer.from('video-payload'))

  let clockMs = Date.now() - 60 * 60 * 1000
  const calls = { video: 0, html: 0, subtitles: 0, hot: 0 }
  const state = {
    lines: [{ from: 0, to: 1, text: '你好' }],
    comments: [{ rpid: '1', text: '好活', like: 10, replies: [{ text: '确实' }] }],
    failSubtitles: false,
  }

  const collector = createSnapshotCollector({
    paths,
    config: { snapshot: { videoBackup: true } },
    now: () => new Date(clockMs),
    cookieProvider: async () => ({ ok: true, value: 'SESSDATA=x' }),
    fetchers: {
      meta: async () => ({ ok: true, video: { aid: 111, cid: 222, title: '标题', owner: 'UP', durationSec: 60 } }),
      html: async () => {
        calls.html += 1
        return { ok: true, text: '<html><body>dynamic ' + calls.html + '</body></html>' }
      },
      subtitles: async () => {
        calls.subtitles += 1
        if (state.failSubtitles) return { ok: false, code: 'BILI_HTTP_ERROR' }
        return { ok: true, lines: state.lines, provenance: 'ai' }
      },
      hotComments: async () => {
        calls.hot += 1
        return { ok: true, items: state.comments }
      },
      danmaku: async () => ({ ok: true, rows: [{ text: 'dm' }] }),
      videoBackup: async () => {
        calls.video += 1
        return { ok: true, path: videoSource }
      },
    },
  })

  const note = { id: 'note-1', source: { bvid: BVID, aid: 111, cid: 222, title: '标题', part: 1 } }

  // First call: no existing capture -> full capture.
  const first = await collector.collectForNoteWithReuse({ note })
  assert.equal(first.ok, true)
  assert.equal(first.reusedCapture, false)
  assert.equal(first.reuseReason, 'no_existing_capture')
  assert.equal(calls.video, 1)
  const manifestPath = path.join(first.dir, 'manifest.json')
  const manifestBefore = fs.readFileSync(manifestPath, 'utf8')

  clockMs += 2 * 60 * 1000
  // Like count jitter only -> probe still matches.
  state.comments = [{ rpid: '1', text: '好活', like: 555, replies: [{ text: '确实' }] }]
  const second = await collector.collectForNoteWithReuse({ note })
  assert.equal(second.ok, true)
  assert.equal(second.reusedCapture, true)
  assert.equal(second.reuseReason, 'probe_match')
  assert.equal(second.status, 'reused')
  assert.equal(second.dir, first.dir)
  assert.equal(second.manifest.capturedAt, first.manifest.capturedAt)
  assert.equal(second.hash, first.manifest.contentHash)
  assert.equal(second.reuseReason, 'probe_match')
  assert.deepEqual(second.warnings, [])
  assert.equal(calls.video, 1, 'reuse never downloads video')
  assert.equal(calls.html, 1, 'reuse never fetches full html')
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestBefore, 'reuse never rewrites manifest.json')
  // summarizeSnapshotResult compatibility keys
  assert.ok(second.bvid && Number.isInteger(second.p) && second.counts && second.videoBackup && typeof second.dir === 'string')

  // Subtitle text change -> mismatch -> full collect.
  clockMs += 2 * 60 * 1000
  state.lines = [{ from: 0, to: 1, text: '你好呀（改了）' }]
  const third = await collector.collectForNoteWithReuse({ note })
  assert.equal(third.ok, true)
  assert.equal(third.reusedCapture, false)
  assert.equal(third.reuseReason, 'probe_mismatch')
  assert.equal(calls.video, 2)

  // Comment text change -> mismatch.
  clockMs += 2 * 60 * 1000
  state.comments = [{ rpid: '1', text: '改过的评论', like: 10, replies: [{ text: '确实' }] }]
  const fourth = await collector.collectForNoteWithReuse({ note })
  assert.equal(fourth.reusedCapture, false)
  assert.equal(fourth.reuseReason, 'probe_mismatch')

  // refresh: true penetrates.
  clockMs += 2 * 60 * 1000
  const refreshed = await collector.collectForNoteWithReuse({ note, refresh: true })
  assert.equal(refreshed.reusedCapture, false)
  assert.equal(refreshed.reuseReason, 'refresh')

  // reuseEnabled: false.
  clockMs += 2 * 60 * 1000
  const disabled = await collector.collectForNoteWithReuse({ note, reuseEnabled: false })
  assert.equal(disabled.reusedCapture, false)
  assert.equal(disabled.reuseReason, 'reuse_disabled')

  // Probe network failure inside TTL -> bounded fallback with warning and no video fetch.
  clockMs += 2 * 60 * 1000
  state.failSubtitles = true
  const beforeFallbackVideo = calls.video
  const fallback = await collector.collectForNoteWithReuse({ note, ttlMs: DEFAULT_SNAPSHOT_REUSE_TTL_MS })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.reusedCapture, true)
  assert.equal(fallback.reuseReason, 'probe_unavailable_fallback')
  assert.ok(fallback.warnings.includes('SNAPSHOT_PROBE_UNAVAILABLE_REUSED'))
  assert.equal(calls.video, beforeFallbackVideo)

  // Probe failure with refresh: true -> penetrates fallback (full collect runs; subtitles skipped, capture still written).
  const fallbackRefresh = await collector.collectForNoteWithReuse({ note, refresh: true })
  assert.equal(fallbackRefresh.reusedCapture, false)
  assert.equal(fallbackRefresh.reuseReason, 'refresh')

  // TTL expired -> re-collect (state.failSubtitles still true so probe is never even attempted).
  clockMs += 10 * 60 * 1000
  const expired = await collector.collectForNoteWithReuse({ note, ttlMs: 1000 })
  assert.equal(expired.reusedCapture, false)
  assert.equal(expired.reuseReason, 'ttl_expired')

  // findLatestCaptureManifest
  const latest = findLatestCaptureManifest(paths, BVID, 1)
  assert.equal(latest.ok, true)
  assert.equal(Number.isFinite(latest.ageMs), true)
  assert.equal(findLatestCaptureManifest(paths, BVID, 2).code, 'SNAPSHOT_NOT_FOUND')
  assert.equal(findLatestCaptureManifest(paths, 'bad', 1).code, 'INVALID_BVID')

  // Corrupt newer stamp dir ignored by findLatestCaptureManifest.
  const corruptDir = path.join(paths.snapshotsDir, BVID, 'p1', '20990101-000000')
  fs.mkdirSync(corruptDir, { recursive: true })
  fs.writeFileSync(path.join(corruptDir, 'manifest.json'), '{broken')
  assert.equal(findLatestCaptureManifest(paths, BVID, 1).dir !== corruptDir, true)

  // Legacy manifest without probeHash recomputes probeHash from disk files.
  const legacyManifest = { ...first.manifest }
  delete legacyManifest.probeHash
  assert.equal(readCaptureProbeHash(paths, { ...legacyManifest, dir: first.dir }), first.manifest.probeHash)
})

test('B2: probeForReuse distinguishes empty subtitles (ok:true) from network failure (ok:false)', async (t) => {
  const { paths } = makePaths(t)
  let subtitleResult = { ok: true, lines: [] }
  const collector = createSnapshotCollector({
    paths,
    config: {},
    cookieProvider: async () => ({ ok: true, value: '' }),
    fetchers: {
      subtitles: async () => subtitleResult,
      hotComments: async () => ({ ok: true, items: [] }),
      videoBackup: async () => { throw new Error('must never be called') },
      html: async () => { throw new Error('must never be called') },
    },
  })
  const emptyProbe = await collector.probeForReuse({ bvid: BVID, p: 1, aid: 11, cid: 22 })
  assert.equal(emptyProbe.ok, true)
  assert.deepEqual(emptyProbe.subtitlesLines, [])
  assert.equal(emptyProbe.subtitleCount, 0)
  assert.match(emptyProbe.probeHash, /^sha256:/)

  // Capture without subtitles stores probeHash computed with [] -> matches probe.
  const written = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 1,
    capturedAt: new Date().toISOString(),
    meta: { bvid: BVID, title: 'T' },
    hotComments: [],
  })
  assert.equal(written.ok, true)
  assert.equal(readCaptureProbeHash(paths, written.manifest), emptyProbe.probeHash)

  subtitleResult = { ok: false, code: 'BILI_TIMEOUT' }
  const failedProbe = await collector.probeForReuse({ bvid: BVID, p: 1, aid: 11, cid: 22 })
  assert.equal(failedProbe.ok, false)
  assert.equal(failedProbe.code, 'BILI_TIMEOUT')
})

test('B3: videoBackupMode settings normalization and on-demand skip / includeVideo override', async (t) => {
  const { paths } = makePaths(t)
  assert.equal(DEFAULT_SNAPSHOT_REUSE_TTL_MS, 24 * 60 * 60 * 1000)
  assert.equal(SNAPSHOT_SETTINGS_DEFAULTS.videoBackupMode, 'always')
  const defaults = snapshotSettingsOf({})
  assert.equal(defaults.videoBackupMode, 'always')
  assert.equal(defaults.reuseEnabled, true)
  assert.equal(defaults.reuseTtlMs, DEFAULT_SNAPSHOT_REUSE_TTL_MS)
  assert.equal(defaults.autoPruneDuplicates, true)
  const custom = snapshotSettingsOf({ snapshot: { videoBackupMode: 'on-demand', reuseTtlMs: 10, reuseEnabled: false, autoPruneDuplicates: false } })
  assert.equal(custom.videoBackupMode, 'on-demand')
  assert.equal(custom.reuseTtlMs, 60_000)
  assert.equal(custom.reuseEnabled, false)
  assert.equal(custom.autoPruneDuplicates, false)

  const videoSource = path.join(paths.dataRoot, 'od.mp4')
  fs.writeFileSync(videoSource, Buffer.from('od-video'))
  let videoCalls = 0
  let stampMinute = 0
  const makeCollector = (videoBackupMode) =>
    createSnapshotCollector({
      paths,
      config: { snapshot: { videoBackup: true, videoBackupMode } },
      now: () => new Date(Date.UTC(2026, 11, 20, 12, stampMinute, 0)),
      cookieProvider: async () => ({ ok: true, value: 'x' }),
      fetchers: {
        html: async () => ({ ok: true, text: '<html>ok</html>' }),
        subtitles: async () => ({ ok: true, lines: [{ text: 's' }] }),
        hotComments: async () => ({ ok: true, items: [] }),
        danmaku: async () => ({ ok: true, rows: [] }),
        videoBackup: async () => {
          videoCalls += 1
          return { ok: true, path: videoSource }
        },
      },
    })
  const note = { id: 'n', source: { bvid: BVID, aid: 1, cid: 2, title: 't', cid2: 2 } }
  const od = makeCollector('on-demand')
  const r1 = await od.collectForNote({ note, cid: 2 })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.manifest.videoBackup.status, 'off')
  assert.equal(r1.manifest.videoBackup.code, 'VIDEO_BACKUP_ON_DEMAND')
  assert.equal(validateManifest(r1.manifest).ok, true)
  assert.equal(videoCalls, 0)

  stampMinute += 2
  const r2 = await od.collectForNote({ note, cid: 2, includeVideo: true })
  assert.equal(r2.ok, true)
  assert.equal(r2.manifest.videoBackup.status, 'ok')
  assert.equal(videoCalls, 1)

  stampMinute += 2
  const always = makeCollector('always')
  const r3 = await always.collectForNote({ note, cid: 2 })
  assert.equal(r3.manifest.videoBackup.status, 'ok')
  assert.equal(videoCalls, 2)
})

test('B4: plan/pruneDuplicateCaptures protect latest, referenced, protected, non-duplicate, too_recent', async (t) => {
  const { paths } = makePaths(t)
  const baseMs = Date.UTC(2026, 11, 20, 8, 0, 0)
  const meta = { bvid: BVID, title: '标题', owner: 'UP', durationSec: 10, url: 'https://www.bilibili.com/video/' + BVID }
  const writeAt = (offsetMin, subtitlesText, extra = {}) => {
    const d = new Date(baseMs + offsetMin * 60_000)
    return writeSnapshotFiles(paths, {
      bvid: BVID,
      p: 1,
      capturedAt: d.toISOString(),
      meta,
      html: `<html>${offsetMin} volatile html</html>`,
      subtitles: { lines: [{ text: subtitlesText }] },
      hotComments: [{ text: 'c' }],
      videoBackup: { status: 'off' },
      now: d.toISOString(),
      ...extra,
    })
  }

  const c1 = writeAt(0, 'same') // duplicate, older
  const c2 = writeAt(5, 'same') // duplicate, referenced
  const cDiff = writeAt(8, 'different subtitle') // non-duplicate -> kept
  const cProtected = writeAt(10, 'same') // duplicate, protected -> kept
  const cLatest = writeAt(15, 'same') // latest -> always kept
  for (const item of [c1, c2, cDiff, cProtected, cLatest]) assert.equal(item.ok, true)

  const protectedDirs = [cProtected.dir]
  const notes = [{ id: 'note-ref', snapshot: { bvid: BVID, p: 1, capturedAt: c2.manifest.capturedAt } }]

  // dry-run default
  const plan = planDuplicateCaptureCleanup(paths, { notes, protectedDirs, now: baseMs + 20 * 60_000 })
  assert.equal(plan.ok, true)
  assert.equal(plan.dryRun, true)
  const candidateDirs = plan.candidates.map((row) => row.dir)
  assert.deepEqual(candidateDirs, [c1.dir])
  assert.ok(plan.bytesReclaimable > 0)
  const skippedReasons = Object.fromEntries(plan.skipped.map((row) => [row.dir, row.reason]))
  assert.equal(skippedReasons[c2.dir], 'note_referenced')
  assert.equal(skippedReasons[cProtected.dir], 'protected_dir')
  assert.equal(skippedReasons[cDiff.dir], 'hash_differs')

  const defaultPrune = pruneDuplicateCaptures(paths, { notes, protectedDirs, now: baseMs + 20 * 60_000 })
  assert.equal(defaultPrune.dryRun, true)
  assert.equal(defaultPrune.removed.length, 0)
  assert.equal(fs.existsSync(c1.dir), true)

  // too_recent: now is only 30s after latest non-latest capture time
  const tooRecentPlan = planDuplicateCaptureCleanup(paths, {
    notes,
    protectedDirs,
    now: new Date(c2.manifest.capturedAt).getTime() + 30_000,
  })
  assert.ok(!tooRecentPlan.candidates.some((row) => row.dir === c2.dir))
  assert.equal(tooRecentPlan.skipped.find((row) => row.dir === c2.dir)?.reason, 'too_recent')

  // Actual prune (unreferenced c1 only, since c2 is referenced and cProtected protected).
  const pruned = pruneDuplicateCaptures(paths, { dryRun: false, notes, protectedDirs, now: baseMs + 20 * 60_000 })
  assert.equal(pruned.ok, true)
  assert.equal(pruned.dryRun, false)
  assert.equal(pruned.removed.length, 1)
  assert.equal(pruned.bytesFreed, pruned.removed[0].bytes)
  assert.deepEqual(pruned.errors, [])
  assert.equal(fs.existsSync(c1.dir), false)
  for (const dir of [c2.dir, cLatest.dir, cDiff.dir, cProtected.dir]) assert.equal(fs.existsSync(dir), true)

  // maxRemovals caps deletion count; unreferenced c2 becomes candidate once note removed.
  const capped = pruneDuplicateCaptures(paths, { dryRun: false, maxRemovals: 1, notes: [], protectedDirs: [cProtected.dir], now: baseMs + 30 * 60_000 })
  assert.equal(capped.removed.length, 1)
  assert.equal(fs.existsSync(cLatest.dir), true, 'latest capture never deleted even unreferenced')

  // Legacy v1 duplicate directory compares equal to v2 latest via disk recompute.
  const { paths: paths2 } = makePaths(t)
  const meta2 = { bvid: BVID, title: 'T' }
  const oldV1 = writeSnapshotFiles(paths2, {
    bvid: BVID,
    capturedAt: '2026-12-20T01:00:00.000Z',
    meta: meta2,
    html: '<html>a</html>',
    subtitles: { lines: [{ text: '同一句' }] },
    hashVersion: 1,
    now: '2026-12-20T01:00:00.000Z',
  })
  const newV2 = writeSnapshotFiles(paths2, {
    bvid: BVID,
    capturedAt: '2026-12-20T02:00:00.000Z',
    meta: { ...meta2, fetchedAt: 'later' },
    html: '<html>b different</html>',
    subtitles: { lines: [{ text: '同一句' }] },
    now: '2026-12-20T02:00:00.000Z',
  })
  const crossPlan = planDuplicateCaptureCleanup(paths2, { now: Date.parse('2026-12-20T03:00:00.000Z') })
  assert.deepEqual(crossPlan.candidates.map((row) => row.dir), [oldV1.dir])
  assert.ok(manifestComparableContentHash(paths2, newV2.manifest))
})

test('D5: summarizeSnapshots TTL cache, write invalidation and force refresh', (t) => {
  const { paths } = makePaths(t)
  invalidateSummarizeSnapshotsCache()
  const s1 = summarizeSnapshots(paths)
  const s2 = summarizeSnapshots(paths)
  assert.equal(s1, s2, 'within TTL returns identical cached object')

  writeSnapshotFiles(paths, {
    bvid: BVID,
    capturedAt: new Date().toISOString(),
    meta: { bvid: BVID, title: 'a' },
  })
  const s3 = summarizeSnapshots(paths)
  assert.equal(s3.totals.count, 1, 'writeSnapshotFiles invalidates cache')
  assert.notEqual(s3, s1)

  // Bypass cache write by writing a raw stamp dir directly: cached summary stays until force/invalidate.
  invalidateSummarizeSnapshotsCache(paths)
  const base = summarizeSnapshots(paths)
  assert.equal(base.totals.count, 1)
  const m = buildManifest({
    ...baseInput(),
    capturedAt: '2026-12-25T00:00:00.000Z',
  })
  const manualDir = path.join(paths.snapshotsDir, BVID, 'p2', '20261225-000000')
  fs.mkdirSync(manualDir, { recursive: true })
  fs.writeFileSync(path.join(manualDir, 'meta.json'), '{}')
  fs.writeFileSync(path.join(manualDir, 'page.html'), '<p></p>')
  fs.writeFileSync(path.join(manualDir, 'manifest.json'), JSON.stringify({ ...m, p: 2 }))
  assert.equal(summarizeSnapshots(paths).totals.count, 1, 'still cached without invalidation')
  assert.equal(summarizeSnapshots(paths, { force: true }).totals.count, 2, 'force bypasses cache')
  invalidateSummarizeSnapshotsCache()
  assert.equal(summarizeSnapshots(paths).totals.count, 2)

  // pruneSnapshots invalidates on deletion
  invalidateSummarizeSnapshotsCache(paths)
  summarizeSnapshots(paths)
  pruneSnapshots(paths, { dryRun: false, retentionDays: 1, now: Date.now() + 40 * 24 * 3600 * 1000 })
  assert.equal(summarizeSnapshots(paths).totals.count, 0)
})

function speechProvider(id, extra = {}) {
  return {
    id,
    name: id,
    location: 'host-local',
    languages: ['auto', 'zh', 'en'],
    preparation: { phase: 'ready' },
    ...extra,
  }
}

function fakeSpeechService(providers, transcribeImpl) {
  const calls = []
  return {
    calls,
    snapshot: () => ({ providers, selection: null }),
    resolve: (req) => ({ ...req }),
    transcribe: async (spec, signal) => {
      calls.push(spec)
      return transcribeImpl(spec, signal, calls.length)
    },
  }
}

const okDeps = (pcmByte = 0x33, pcmLen = 32000 * 130) => ({
  downloadAudio: async () => ({ ok: true, path: 'fake-audio.m4a' }),
  decodePcm: async () => ({ ok: true, pcm: Buffer.alloc(pcmLen, pcmByte) }),
})

test('E4: speech transcribe without cacheDir unchanged; with cacheDir caches full & chunks and resumes checkpoints', async (t) => {
  const plainService = fakeSpeechService([speechProvider('p1')], async () => ({ text: '第一句。第二句。' }))
  const plain = await transcribeViaHostSpeech({
    service: plainService,
    providerKind: 'local',
    providerId: 'p1',
    language: 'zh',
    url: 'https://example.test/v',
    deps: okDeps(),
  })
  assert.equal(plain.ok, true)
  assert.equal('cacheHit' in plain, false)
  assert.equal('cacheKey' in plain, false)
  assert.equal('warnings' in plain, false)

  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-cache-'))
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }))

  const service1 = fakeSpeechService([speechProvider('p1')], async () => ({ text: '你好世界。' }))
  const r1 = await transcribeViaHostSpeech({
    service: service1,
    providerId: 'p1',
    language: 'zh',
    url: 'u',
    cacheDir,
    deps: okDeps(),
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.cacheHit, false)
  assert.match(r1.cacheKey, /^[0-9a-f]{64}$/)
  assert.equal('warnings' in r1, false)
  assert.equal(service1.calls.length, 3, '130s PCM split into 3 chunks')
  assert.equal(fs.existsSync(path.join(cacheDir, r1.cacheKey, 'transcript.json')), true)
  assert.equal(fs.existsSync(path.join(cacheDir, r1.cacheKey, 'chunk-2.json')), true)

  // Full transcript cache hit -> zero transcribe calls, identical subtitles & fields.
  const service2 = fakeSpeechService([speechProvider('p1')], async () => ({ text: '不该被调用' }))
  const r2 = await transcribeViaHostSpeech({
    service: service2,
    providerId: 'p1',
    language: 'zh',
    url: 'u',
    cacheDir,
    deps: okDeps(),
  })
  assert.equal(r2.ok, true)
  assert.equal(r2.cacheHit, true)
  assert.equal(r2.cacheKey, r1.cacheKey)
  assert.deepEqual(r2.subtitles, r1.subtitles)
  assert.equal(r2.count, r1.count)
  assert.equal(service2.calls.length, 0)

  // Reverse: provider / language / chunkSeconds / audio bytes change -> cache miss.
  const missRuns = await Promise.all([
    transcribeViaHostSpeech({ service: fakeSpeechService([speechProvider('p2')], async () => ({ text: 'x。' })), providerId: 'p2', language: 'zh', url: 'u', cacheDir, deps: okDeps() }),
    transcribeViaHostSpeech({ service: fakeSpeechService([speechProvider('p1')], async () => ({ text: 'x。' })), providerId: 'p1', language: 'en', url: 'u', cacheDir, deps: okDeps() }),
    transcribeViaHostSpeech({ service: fakeSpeechService([speechProvider('p1', { chunkSeconds: 30 })], async () => ({ text: 'x。' })), providerId: 'p1', language: 'zh', url: 'u', cacheDir, deps: okDeps() }),
    transcribeViaHostSpeech({ service: fakeSpeechService([speechProvider('p1')], async () => ({ text: 'x。' })), providerId: 'p1', language: 'zh', url: 'u', cacheDir, deps: okDeps(0x44) }),
  ])
  for (const miss of missRuns) {
    assert.equal(miss.ok, true)
    assert.equal(miss.cacheHit, false)
    assert.notEqual(miss.cacheKey, r1.cacheKey)
  }

  // Partial checkpoint resume: chunk 1 fails on first pass, resumes from chunk 1 without re-running chunk 0.
  const resumeCache = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-resume-'))
  t.after(() => fs.rmSync(resumeCache, { recursive: true, force: true }))
  const tempBefore = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-zhiku-asr-')).sort()
  const failService = fakeSpeechService([speechProvider('p1')], async (spec, signal, n) => {
    if (n === 2) throw new Error('boom-chunk-1')
    return { text: `块${n}完成。` }
  })
  const failRun = await transcribeViaHostSpeech({
    service: failService,
    providerId: 'p1',
    language: 'zh',
    url: 'u',
    cacheDir: resumeCache,
    deps: okDeps(),
  })
  assert.equal(failRun.ok, false)
  assert.equal(failRun.code, 'ASR_TRANSCRIBE_FAILED')
  assert.equal(failRun.completedChunks, 1)
  assert.equal(failRun.totalChunks, 3)
  assert.equal(failRun.resumable, true)
  assert.equal(typeof failRun.cacheKey, 'string')
  assert.equal(fs.existsSync(path.join(failRun.cacheDir, 'chunk-0.json')), true)
  assert.equal(fs.existsSync(path.join(failRun.cacheDir, 'chunk-1.json')), false)
  assert.equal(fs.existsSync(path.join(failRun.cacheDir, 'transcript.json')), false)
  const tempAfter = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-zhiku-asr-')).sort()
  assert.deepEqual(tempAfter, tempBefore, 'temporary audio workDir cleaned up on failure')

  const resumeService = fakeSpeechService([speechProvider('p1')], async (spec, signal, n) => ({ text: `重算块-${n}。` }))
  const resumed = await transcribeViaHostSpeech({
    service: resumeService,
    providerId: 'p1',
    language: 'zh',
    url: 'u',
    cacheDir: resumeCache,
    deps: okDeps(),
  })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.cacheHit, false, 'not all chunks came from cache')
  assert.equal(resumeService.calls.length, 2, 'chunk 0 came from checkpoint, only chunks 1..2 transcribed')

  // Non-string text failure keeps checkpoint and marks resumable (empty string itself is allowed like legacy).
  const emptyCache = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-empty-'))
  t.after(() => fs.rmSync(emptyCache, { recursive: true, force: true }))
  const emptyService = fakeSpeechService([speechProvider('p1')], async (spec, sig, n) => (n === 1 ? { text: '第一句。' } : { text: null }))
  const emptyRun = await transcribeViaHostSpeech({
    service: emptyService,
    providerId: 'p1',
    language: 'zh',
    url: 'u',
    cacheDir: emptyCache,
    deps: okDeps(),
  })
  assert.equal(emptyRun.ok, false)
  assert.equal(emptyRun.code, 'ASR_EMPTY')
  assert.equal(emptyRun.completedChunks, 1)
  assert.equal(emptyRun.resumable, true)
  assert.equal(fs.existsSync(path.join(emptyRun.cacheDir, 'chunk-0.json')), true)

  // Cache write failure does not block transcription and reports observable warnings.
  const writeFailCache = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-asr-wfail-'))
  t.after(() => fs.rmSync(writeFailCache, { recursive: true, force: true }))
  const wfKey = asrCacheKeyOf({
    providerId: 'p1',
    providerKind: 'local',
    language: 'zh',
    chunkSeconds: 60,
    audioFingerprint: 'wf-fp',
  })
  fs.mkdirSync(path.join(writeFailCache, wfKey, 'transcript.json'), { recursive: true })
  const wfService = fakeSpeechService([speechProvider('p1')], async () => ({ text: '缓存写失败也能转写。' }))
  const wfRun = await transcribeViaHostSpeech({
    service: wfService,
    providerId: 'p1',
    language: 'zh',
    url: 'u',
    cacheDir: writeFailCache,
    audioFingerprint: 'wf-fp',
    deps: okDeps(0x55, 32000 * 65),
  })
  assert.equal(wfRun.ok, true)
  assert.ok(wfRun.warnings.includes('ASR_CACHE_WRITE_FAILED'))

  // Pure key function sensitivity.
  const kArgs = { providerId: 'p1', providerKind: 'local', language: 'zh', chunkSeconds: 60, audioFingerprint: 'fp' }
  const k0 = asrCacheKeyOf(kArgs)
  assert.equal(asrCacheKeyOf({ ...kArgs }), k0)
  for (const key of Object.keys(kArgs)) {
    const patch = { ...kArgs, [key]: typeof kArgs[key] === 'number' ? 30 : 'other' }
    assert.notEqual(asrCacheKeyOf(patch), k0, `asrCacheKeyOf sensitive to ${key}`)
  }
  assert.notEqual(asrCacheKeyOf({ ...kArgs, providerKind: 'cloud' }), k0)
})
