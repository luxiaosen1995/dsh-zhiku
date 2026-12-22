import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  evidenceFrameForNote,
  resolveNoteVideo,
  validateVisualPatch,
  visualSettingsOf,
} from '../src/frames.js'
import { resolvePaths } from '../src/paths.js'
import { writeSnapshotFiles } from '../src/snapshots.js'

const BVID = 'BV1cZWu6ZENJ'
const CAPTURED = '2026-12-19T04:00:00.000Z'
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0xff, 0xd9])

function makeWorkspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-frames-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const paths = resolvePaths({ workspacePath: directory })
  const sourceVideo = path.join(directory, 'source-video.mp4')
  fs.writeFileSync(sourceVideo, Buffer.alloc(4096, 7))
  const written = writeSnapshotFiles(paths, {
    bvid: BVID,
    p: 1,
    capturedAt: CAPTURED,
    meta: {
      bvid: BVID,
      title: '画面测试视频',
      owner: '测试UP',
      url: `https://www.bilibili.com/video/${BVID}`,
      fetchedAt: CAPTURED,
    },
    html: '<html><body>test</body></html>',
    subtitles: [{ start: 0, end: 2, text: '第一句' }],
    danmaku: [{ t: 1, text: '弹幕' }],
    hotComments: [{ user: '@u', text: '热评', like: 1 }],
    videoBackup: { sourcePath: sourceVideo, width: 854, height: 480, durationSec: 12.5, capturedAt: CAPTURED },
    now: CAPTURED,
  })
  assert.equal(written.ok, true)
  const note = {
    id: 'note_visual_demo',
    title: '画面测试',
    source: { bvid: BVID, durationSec: 12.5 },
    snapshot: { bvid: BVID, p: 1, capturedAt: CAPTURED },
    claims: [
      { id: 'claim_1', anchors: ['anchor_1'], text: '第一条' },
      { id: 'claim_2', anchors: [], text: '第二条' },
    ],
    anchors: [{ id: 'anchor_1', start: 2.5, end: 4, quote: '第一句' }],
  }
  return { directory, paths, note }
}

function fakeExtractor(calls) {
  return async ({ videoPath, second, outPath, maxWidth }) => {
    calls.push({ videoPath, second, outPath, maxWidth })
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JPEG)
    return { ok: true, path: outPath }
  }
}

test('visual settings default on at 640 px and validate only known values', () => {
  assert.deepEqual(visualSettingsOf(), { enabled: true, maxWidth: 640 })
  assert.deepEqual(visualSettingsOf({ visual: { enabled: false, maxWidth: 960 } }), { enabled: false, maxWidth: 960 })
  assert.deepEqual(visualSettingsOf({ visual: { enabled: 'no', maxWidth: 9999 } }), { enabled: true, maxWidth: 640 })
  assert.equal(validateVisualPatch({ enabled: false }).ok, true)
  assert.equal(validateVisualPatch({ maxWidth: 480 }).ok, true)
  assert.equal(validateVisualPatch({ maxWidth: 500 }).code, 'INVALID_VISUAL_WIDTH')
  assert.equal(validateVisualPatch({ enabled: 'yes' }).code, 'INVALID_VISUAL_ENABLED')
  assert.equal(validateVisualPatch({ other: 1 }).code, 'INVALID_VISUAL_SETTINGS')
})

test('resolveNoteVideo finds the capture and backup; missing backup is a structured error', (t) => {
  const { paths, note } = makeWorkspace(t)
  const resolved = resolveNoteVideo(paths, note)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.bvid, BVID)
  assert.equal(resolved.videoRelative, 'video/backup-480p.mp4')
  assert.equal(fs.existsSync(resolved.videoPath), true)
  const missing = resolveNoteVideo(paths, { ...note, snapshot: { bvid: 'BV1cZWu6ZENX', p: 1 } })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'EVIDENCE_FRAME_NO_VIDEO')
})

test('evidenceFrameForNote extracts once, caches, returns base64 and metadata', async (t) => {
  const { paths, note } = makeWorkspace(t)
  const calls = []
  const first = await evidenceFrameForNote({
    paths, note, claimId: 'claim_1', config: { visual: { enabled: true, maxWidth: 960 } }, extractFrame: fakeExtractor(calls),
  })
  assert.equal(first.ok, true)
  assert.equal(first.sec, 2.5)
  assert.equal(first.width, 960)
  assert.equal(first.mime, 'image/jpeg')
  assert.equal(first.cached, false)
  assert.equal(first.base64, JPEG.toString('base64'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].second, 2.5)
  assert.equal(calls[0].maxWidth, 960)
  assert.equal(calls[0].videoPath.endsWith('backup-480p.mp4'), true)
  assert.equal(calls[0].outPath.includes(path.join('frames', 'f-2500-w960.jpg')), true)
  const second = await evidenceFrameForNote({
    paths, note, claimId: 'claim_1', config: { visual: { enabled: true, maxWidth: 960 } }, extractFrame: fakeExtractor(calls),
  })
  assert.equal(second.ok, true)
  assert.equal(second.cached, true)
  assert.equal(calls.length, 1, 'cached frame is reused')
  const explicit = await evidenceFrameForNote({
    paths, note, sec: 3.25, config: { visual: { enabled: true, maxWidth: 480 } }, extractFrame: fakeExtractor(calls),
  })
  assert.equal(explicit.ok, true)
  assert.equal(explicit.sec, 3.25)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].maxWidth, 480)
})

test('evidenceFrameForNote returns structured errors when disabled, unanchored, out of range or missing video', async (t) => {
  const { paths, note } = makeWorkspace(t)
  const calls = []
  const disabled = await evidenceFrameForNote({ paths, note, claimId: 'claim_1', config: { visual: { enabled: false } }, extractFrame: fakeExtractor(calls) })
  assert.equal(disabled.code, 'VISUAL_DISABLED')
  assert.equal(calls.length, 0)
  const noAnchor = await evidenceFrameForNote({ paths, note, claimId: 'claim_2', config: {}, extractFrame: fakeExtractor(calls) })
  assert.equal(noAnchor.code, 'CLAIM_NO_ANCHOR')
  const outOfRange = await evidenceFrameForNote({ paths, note, sec: 30, config: {}, extractFrame: fakeExtractor(calls) })
  assert.equal(outOfRange.code, 'SECOND_OUT_OF_RANGE')
  const invalid = await evidenceFrameForNote({ paths, note, sec: -1, config: {}, extractFrame: fakeExtractor(calls) })
  assert.equal(invalid.code, 'INVALID_SECOND')
  const noInput = await evidenceFrameForNote({ paths, note, config: {}, extractFrame: fakeExtractor(calls) })
  assert.equal(noInput.code, 'CLAIM_ID_OR_SEC_REQUIRED')
  const missing = await evidenceFrameForNote({
    paths,
    note: { ...note, snapshot: undefined, source: { ...note.source, bvid: 'BV1cZWu6ZENX' } },
    claimId: 'claim_1', config: {}, extractFrame: fakeExtractor(calls),
  })
  assert.equal(missing.code, 'EVIDENCE_FRAME_NO_VIDEO')
  assert.equal(calls.length, 0)
  const failed = await evidenceFrameForNote({ paths, note, claimId: 'claim_1', config: {}, extractFrame: async () => ({ ok: false, code: 'FRAME_FAILED', message: '坏帧' }) })
  assert.equal(failed.code, 'FRAME_FAILED')
})
