/**
 * Local yt-dlp CLI fallback for snapshot video backups.
 *
 * The host profile does not always inject a `ctx.ytdlp` service even when
 * yt-dlp is installed and visible on PATH. The snapshot collector previously
 * reported DEPENDENCY_MISSING for every backup in that case. This adapter
 * invokes the real binary directly, without a shell and without any credential
 * (public video URLs only). Output stays under the caller's temp directory and
 * is validated by the existing collector code.
 */

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const IS_WINDOWS = process.platform === 'win32'
const FINDER = IS_WINDOWS ? 'where.exe' : 'which'

let cachedBinary

/** Resolve yt-dlp on PATH once; returns null when no executable can be found. */
export function resolveYtdlpCli() {
  if (cachedBinary !== undefined) return cachedBinary
  try {
    const out = execFileSync(FINDER, ['yt-dlp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const found = String(out || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && fs.existsSync(line))
    cachedBinary = found || null
  } catch {
    cachedBinary = null
  }
  return cachedBinary
}

function tail(text, max = 500) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(-max) : value
}

function classifyFailure(stderr, code) {
  const text = String(stderr || '')
  if (/HTTP Error (?:412|429)|Too Many Requests|rate.?limit/i.test(text)) {
    return { code: 'RATE_LIMITED', message: 'B站限流，yt-dlp 未能下载原片' }
  }
  if (/Video unavailable|video is unavailable|not available|Private video|has been removed|稿件不可见|啥都木有/i.test(text)) {
    return { code: 'VIDEO_UNAVAILABLE', message: '原视频不可用，yt-dlp 未能下载原片' }
  }
  if (/ffmpeg|ffprobe/i.test(text) && /not found|No such file|is not recognized/i.test(text)) {
    return { code: 'VIDEO_BACKUP_FAILED', message: 'yt-dlp 需要 ffmpeg 但本机未找到' }
  }
  return {
    code: 'VIDEO_BACKUP_FAILED',
    message: tail(text) || `yt-dlp exited with code ${code}`,
  }
}

function runCli(binary, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    let child
    const finish = (outcome) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(outcome)
    }
    try {
      child = spawn(binary, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (cause) {
      const missing = cause?.code === 'ENOENT'
      finish({
        ok: false,
        code: missing ? 'DEPENDENCY_MISSING:yt-dlp' : 'VIDEO_BACKUP_FAILED',
        message: String(cause?.message || cause),
      })
      return
    }
    const cap = (current, chunk) => {
      const next = current + String(chunk || '')
      return next.length > 12000 ? next.slice(-12000) : next
    }
    child.stdout?.on('data', (chunk) => { stdout = cap(stdout, chunk) })
    child.stderr?.on('data', (chunk) => { stderr = cap(stderr, chunk) })
    child.on('error', (cause) => {
      const missing = cause?.code === 'ENOENT'
      finish({
        ok: false,
        code: missing ? 'DEPENDENCY_MISSING:yt-dlp' : 'VIDEO_BACKUP_FAILED',
        message: String(cause?.message || cause),
      })
    })
    child.on('close', (code) => {
      if (settled) return
      if (code === 0) finish({ ok: true })
      else finish({ ok: false, ...classifyFailure(stderr || stdout, code) })
    })
    timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish({
        ok: false,
        code: 'VIDEO_BACKUP_FAILED',
        message: 'yt-dlp 下载超时',
        timedOut: true,
      })
    }, Math.max(1000, Number(timeoutMs) || 120000))
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

/**
 * Return a downloader shaped like the collector's injected service:
 * `(params) => Promise<{ok:boolean,code?,message?}>`. The collector finds the
 * produced file in `outDir` and records its real bytes/dimensions.
 */
export function createYtdlpCliDownloader(options = {}) {
  const binaryOverride = typeof options.binary === 'string' && options.binary.trim() ? options.binary.trim() : null
  return async function ytdlpCliDownload(params = {}) {
    const binary = binaryOverride || resolveYtdlpCli()
    if (!binary) {
      return {
        ok: false,
        code: 'DEPENDENCY_MISSING:yt-dlp',
        message: 'PATH 中未找到 yt-dlp，未备份低清原片',
      }
    }
    const url = typeof params.url === 'string' ? params.url.trim() : ''
    const outDir = typeof params.outDir === 'string' ? params.outDir : ''
    if (!url || !outDir) {
      return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: 'yt-dlp 下载参数缺少 url 或 outDir' }
    }
    try {
      fs.mkdirSync(outDir, { recursive: true })
    } catch (cause) {
      return { ok: false, code: 'VIDEO_BACKUP_FAILED', message: String(cause?.message || cause) }
    }
    const format = params.format && typeof params.format === 'object' ? params.format : {}
    const maxHeight = Math.min(2160, Math.max(144, Number(format.maxHeight) || 480))
    const bitrate = Math.min(5000, Math.max(200, Number(format.maxBitrateKbps) || 700))
    const selector = [
      `bv*[height<=${maxHeight}][vcodec^=avc1]+ba[ext=m4a]`,
      `b[ext=mp4][height<=${maxHeight}]`,
      `b[height<=${maxHeight}]`,
      `bv*[height<=${maxHeight}]+ba`,
      `best[height<=${maxHeight}]`,
      'best',
    ].join('/')
    const args = [
      '--no-playlist',
      '--no-progress',
      '--newline',
      '--no-part',
      '--restrict-filenames',
      '--merge-output-format',
      'mp4',
      '-f',
      selector,
      '-S',
      `res:${maxHeight},br:${bitrate}k,ext:mp4:m4a`,
      '-o',
      path.join(outDir, 'backup-%(id)s.%(ext)s'),
      '--',
      url,
    ]
    return runCli(binary, args, params.timeoutMs)
  }
}
