/**
 * E8 · Configurable evidence frames.
 *
 * A human proofreads a claim and asks "does the picture at that second really
 * show this?". This extracts one JPEG from the note's existing local video
 * backup with ffmpeg; it does not call any model and never invents a frame.
 * Frames are cached next to the snapshot (`<capture>/frames/`) and are pruned
 * together with that capture.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  findSnapshotVideoBackup,
  readSnapshotManifest,
} from './snapshots.js'
import { extractJpegFrame } from './media-cli.js'

export const VISUAL_WIDTH_VALUES = Object.freeze([480, 640, 960, 1280])
export const VISUAL_DEFAULTS = Object.freeze({ enabled: true, maxWidth: 640 })
export const EVIDENCE_FRAME_MAX_BYTES = 8 * 1024 * 1024
const BVID_RE = /^BV[0-9A-Za-z]{10}$/

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function visualSettingsOf(config = {}) {
  const raw = isPlainObject(config?.visual) ? config.visual : {}
  return {
    enabled: raw.enabled !== false,
    maxWidth: VISUAL_WIDTH_VALUES.includes(Number(raw.maxWidth)) ? Number(raw.maxWidth) : VISUAL_DEFAULTS.maxWidth,
  }
}

export function validateVisualPatch(patch) {
  if (!isPlainObject(patch)) return { code: 'INVALID_VISUAL_SETTINGS', message: 'visual 必须是对象' }
  const allowed = new Set(['enabled', 'maxWidth'])
  const unknown = Object.keys(patch).filter((key) => !allowed.has(key))
  if (unknown.length) return { code: 'INVALID_VISUAL_SETTINGS', message: `不支持的画面设置：${unknown.join(', ')}` }
  const out = {}
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') return { code: 'INVALID_VISUAL_ENABLED', message: 'visual.enabled 必须是布尔值' }
    out.enabled = patch.enabled
  }
  if (patch.maxWidth !== undefined) {
    if (!VISUAL_WIDTH_VALUES.includes(Number(patch.maxWidth))) {
      return { code: 'INVALID_VISUAL_WIDTH', message: `visual.maxWidth 只接受 ${VISUAL_WIDTH_VALUES.join(' / ')}` }
    }
    out.maxWidth = Number(patch.maxWidth)
  }
  if (Object.keys(out).length === 0) return { code: 'INVALID_VISUAL_SETTINGS', message: 'visual 里没有可保存的设置' }
  return { ok: true, patch: out }
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message: String(message || code), ...extra }
}

/** Find the snapshot capture and its local video for a note. */
export function resolveNoteVideo(paths, note) {
  const bvid = typeof note?.snapshot?.bvid === 'string' && BVID_RE.test(note.snapshot.bvid)
    ? note.snapshot.bvid
    : typeof note?.source?.bvid === 'string' && BVID_RE.test(note.source.bvid) ? note.source.bvid : null
  if (!bvid) return fail('EVIDENCE_FRAME_NO_VIDEO', '这篇笔记没有关联的视频快照')
  const p = note?.snapshot?.p ?? 1
  const ref = { bvid, p }
  if (typeof note?.snapshot?.capturedAt === 'string' && note.snapshot.capturedAt) ref.capturedAt = note.snapshot.capturedAt
  const read = readSnapshotManifest(paths, ref)
  if (!read || read.ok !== true) {
    return fail('EVIDENCE_FRAME_NO_VIDEO', read?.message || '还没有可用的视频快照', { cause: read?.code })
  }
  const relative = findSnapshotVideoBackup(read.dir, read.manifest)
  if (!relative) return fail('EVIDENCE_FRAME_NO_VIDEO', '这次快照没有本地原片备份（可能在设置里关闭了原片备份，或下载失败）')
  const videoPath = path.join(read.dir, ...relative.split('/'))
  let stat
  try { stat = fs.statSync(videoPath) } catch { stat = null }
  if (!stat || !stat.isFile() || stat.size <= 0) return fail('EVIDENCE_FRAME_NO_VIDEO', '本地原片备份文件不存在或为空')
  return { ok: true, bvid, p, capturedAt: read.manifest.capturedAt ?? note?.snapshot?.capturedAt ?? null, captureDir: read.dir, manifest: read.manifest, videoPath, videoRelative: relative }
}

function findAnchor(note, claimId) {
  const claims = Array.isArray(note?.claims) ? note.claims : []
  const anchors = Array.isArray(note?.anchors) ? note.anchors : []
  const claim = claims.find((row) => isPlainObject(row) && row.id === claimId)
  if (!claim) return null
  const ids = Array.isArray(claim.anchors) ? claim.anchors : []
  for (const id of ids) {
    const anchor = anchors.find((row) => isPlainObject(row) && row.id === id)
    if (anchor) return anchor
  }
  return null
}

/**
 * Extract (or reuse) the evidence frame for one claim's first anchor or an
 * explicit second. Returns base64 + safe metadata; never an absolute path.
 */
export async function evidenceFrameForNote({ paths, note, claimId, sec, config, extractFrame = extractJpegFrame } = {}) {
  const visual = visualSettingsOf(config)
  if (!visual.enabled) return fail('VISUAL_DISABLED', '画面证据已在设置中关闭')
  const video = resolveNoteVideo(paths, note)
  if (!video.ok) return video
  let second = null
  if (sec !== undefined && sec !== null) {
    second = Number(sec)
    if (!Number.isFinite(second) || second < 0) return fail('INVALID_SECOND', 'sec 必须是非负数')
  } else if (typeof claimId === 'string' && claimId) {
    const anchor = findAnchor(note, claimId)
    if (!anchor) return fail('CLAIM_NO_ANCHOR', '这条结论没有可用的原片时间锚点')
    second = Number(anchor.start)
    if (!Number.isFinite(second) || second < 0) return fail('CLAIM_NO_ANCHOR', '这条结论的时间锚点无效')
  } else return fail('CLAIM_ID_OR_SEC_REQUIRED', '请给 claimId 或 sec')
  const anchor = typeof claimId === 'string' && claimId ? findAnchor(note, claimId) : null
  const duration = Number(note?.source?.durationSec) || 0
  if (duration > 0 && second > duration + 0.5) return fail('SECOND_OUT_OF_RANGE', '该秒数超出视频时长')
  const safeSecond = Math.max(0, Math.min(second, duration > 0 ? duration : second))
  const width = visual.maxWidth
  const cacheDir = path.join(video.captureDir, 'frames')
  const cacheName = `f-${Math.round(safeSecond * 1000)}-w${width}.jpg`
  const outPath = path.join(cacheDir, cacheName)
  let cached = false
  try {
    const stat = fs.statSync(outPath)
    if (stat.isFile() && stat.size > 0 && stat.size <= EVIDENCE_FRAME_MAX_BYTES) cached = true
  } catch { cached = false }
  if (!cached) {
    const result = await extractFrame({ videoPath: video.videoPath, second: safeSecond, outPath, maxWidth: width })
    if (!result || result.ok !== true) {
      return fail(result?.code || 'FRAME_FAILED', result?.message || '没有取到该秒画面', { provider: 'ffmpeg' })
    }
  }
  let stat
  try { stat = fs.statSync(outPath) } catch { stat = null }
  if (!stat || !stat.isFile() || stat.size <= 0) return fail('FRAME_FAILED', '没有取到该秒画面')
  if (stat.size > EVIDENCE_FRAME_MAX_BYTES) return fail('FRAME_TOO_LARGE', '该秒画面超过本地返回上限')
  let base64
  try { base64 = fs.readFileSync(outPath).toString('base64') } catch { return fail('FRAME_FAILED', '画面文件读取失败') }
  return {
    ok: true,
    noteId: typeof note?.id === 'string' ? note.id : null,
    claimId: typeof claimId === 'string' ? claimId : null,
    sec: Math.round(safeSecond * 1000) / 1000,
    rangeStart: anchor ? anchor.start : null,
    rangeEnd: anchor ? anchor.end : null,
    width,
    mime: 'image/jpeg',
    bytes: stat.size,
    cached,
    base64,
  }
}
