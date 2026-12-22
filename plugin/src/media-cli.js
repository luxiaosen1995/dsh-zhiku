/**
 * Small CLI helpers for the two local media jobs added in 0.9.12:
 *   - E6: yt-dlp downloads an audio track; ffmpeg decodes it to 16 kHz mono PCM.
 *   - E8: ffmpeg grabs one JPEG still for the selected evidence second.
 *
 * Node built-ins only. Every caller receives structured {ok, code, message}
 * failures; no raw stack or user path is sent to the renderer.
 */

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { resolveYtdlpCli } from './ytdlp-cli.js'

const IS_WINDOWS = process.platform === 'win32'
const FINDER = IS_WINDOWS ? 'where.exe' : 'which'
const binaryCache = new Map()

/** Resolve ffmpeg (or another CLI) from PATH once. */
export function resolveBinary(name) {
  if (binaryCache.has(name)) return binaryCache.get(name)
  let found = null
  const envKey = String(name).toUpperCase().replace(/-/g, '_') + '_PATH'
  const override = process.env?.[envKey]
  if (typeof override === 'string' && override.trim() && fs.existsSync(override.trim())) {
    found = override.trim()
  } else {
    try {
      const out = execFileSync(FINDER, [name], {
        encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      found = String(out || '').split(/\r?\n/).map((line) => line.trim()).find((line) => line && fs.existsSync(line)) || null
    } catch {
      found = null
    }
  }
  binaryCache.set(name, found)
  return found
}

export function resolveFfmpegCli() {
  return resolveBinary('ffmpeg')
}

/** Test helper: forget cached PATH lookups. */
export function resetBinaryCache() {
  binaryCache.clear()
}

function tail(text, max = 600) {
  const value = String(text || '').replace(/\s+/g, ' ').trim()
  return value.length > max ? value.slice(-max) : value
}

/**
 * Run a binary without a shell. Returns {ok, code, signal, stdout:Buffer, stderr}.
 * Stdout chunks are buffered and joined once when the child closes; a timed
 * out or oversized output job is killed and reported with a stable code.
 */
export function runProcess(binary, args, { timeoutMs = 120_000, maxStdoutBytes = 256 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false
    const stdoutChunks = []
    let stdoutBytes = 0
    let stderr = ''
    let timer = null
    let child
    const collectedStdout = () =>
      stdoutChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(stdoutChunks, stdoutBytes)
    const finish = (outcome) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(outcome)
    }
    try {
      child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (cause) {
      finish({ ok: false, code: cause?.code === 'ENOENT' ? 'DEPENDENCY_MISSING' : 'PROCESS_FAILED', message: String(cause?.message || cause), stdout: Buffer.alloc(0), stderr: '' })
      return
    }
    child.stdout?.on('data', (chunk) => {
      if (settled) return
      if (stdoutBytes + chunk.length > maxStdoutBytes) {
        try { child.kill() } catch { /* gone */ }
        stdoutChunks.length = 0
        stdoutBytes = 0
        finish({ ok: false, code: 'OUTPUT_TOO_LARGE', message: '命令输出超过本地处理上限', stdout: Buffer.alloc(0), stderr: tail(stderr) })
        return
      }
      stdoutChunks.push(chunk)
      stdoutBytes += chunk.length
    })
    child.stderr?.on('data', (chunk) => { stderr = String(stderr + String(chunk || '')).slice(-12000) })
    child.on('error', (cause) => {
      finish({ ok: false, code: cause?.code === 'ENOENT' ? 'DEPENDENCY_MISSING' : 'PROCESS_FAILED', message: String(cause?.message || cause), stdout: Buffer.alloc(0), stderr: '' })
    })
    child.on('close', (code, signal) => {
      finish({ ok: code === 0, code: code === 0 ? 'OK' : 'PROCESS_FAILED', exitCode: code, signal: signal || null, message: code === 0 ? '' : tail(stderr) || `退出码 ${code}`, stdout: collectedStdout(), stderr })
    })
    timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish({ ok: false, code: 'TIMEOUT', message: '本地音视频处理超时', stdout: Buffer.alloc(0), stderr: tail(stderr) })
    }, Math.max(1000, Number(timeoutMs) || 120_000))
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

function classifyYtdlpFailure(stderr) {
  const text = String(stderr || '')
  if (/HTTP Error (?:412|429)|Too Many Requests|rate.?limit/i.test(text)) return 'RATE_LIMITED'
  if (/Video unavailable|video is unavailable|Private video|has been removed|稿件不可见/i.test(text)) return 'VIDEO_UNAVAILABLE'
  return 'ASR_AUDIO_DOWNLOAD_FAILED'
}

/** Download only the best audio track of one public Bilibili video. */
export async function downloadAudioWithYtdlp({ url, outDir, timeoutMs = 300_000, binary } = {}) {
  const bin = binary || resolveYtdlpCli()
  if (!bin) return { ok: false, code: 'DEPENDENCY_MISSING:yt-dlp', message: 'PATH 中未找到 yt-dlp，无法下载音频做本地转写' }
  if (typeof url !== 'string' || !url.trim() || typeof outDir !== 'string' || !outDir) {
    return { ok: false, code: 'ASR_INVALID_INPUT', message: '下载音频需要 url 与 outDir' }
  }
  try { fs.mkdirSync(outDir, { recursive: true }) } catch (cause) {
    return { ok: false, code: 'ASR_AUDIO_DOWNLOAD_FAILED', message: String(cause?.message || cause) }
  }
  const outTemplate = path.join(outDir, 'audio.%(ext)s')
  const args = [
    '--no-playlist', '--no-progress', '--no-part', '--restrict-filenames',
    '-f', 'bestaudio/best', '-o', outTemplate, '--', url,
  ]
  const run = await runProcess(bin, args, { timeoutMs, maxStdoutBytes: 2 * 1024 * 1024 })
  if (!run.ok) {
    const code = run.code === 'DEPENDENCY_MISSING' ? 'DEPENDENCY_MISSING:yt-dlp' : run.code === 'TIMEOUT' ? 'ASR_AUDIO_DOWNLOAD_FAILED' : classifyYtdlpFailure(run.stderr || run.message)
    return { ok: false, code, message: run.message || 'yt-dlp 下载音频失败' }
  }
  let files = []
  try { files = fs.readdirSync(outDir).filter((name) => name.startsWith('audio.')).map((name) => path.join(outDir, name)) } catch { files = [] }
  const file = files.map((filePath) => { try { return { filePath, size: fs.statSync(filePath).size } } catch { return null } })
    .filter((row) => row && row.size > 0).sort((a, b) => b.size - a.size)[0]
  if (!file) return { ok: false, code: 'ASR_AUDIO_DOWNLOAD_FAILED', message: 'yt-dlp 未产出音频文件' }
  return { ok: true, path: file.filePath, bytes: file.size }
}

/** Decode any media file to raw 16 kHz, mono, signed 16-bit little-endian PCM. */
export async function decodeToPcm16kMono({ filePath, timeoutMs = 300_000, binary } = {}) {
  const bin = binary || resolveFfmpegCli()
  if (!bin) return { ok: false, code: 'DEPENDENCY_MISSING:ffmpeg', message: 'PATH 中未找到 ffmpeg，无法解码音频' }
  if (typeof filePath !== 'string' || !fs.existsSync(filePath)) return { ok: false, code: 'ASR_AUDIO_DECODE_FAILED', message: '音频文件不存在' }
  const args = ['-v', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1']
  const run = await runProcess(bin, args, { timeoutMs, maxStdoutBytes: 256 * 1024 * 1024 })
  if (!run.ok) return { ok: false, code: run.code === 'DEPENDENCY_MISSING' ? 'DEPENDENCY_MISSING:ffmpeg' : 'ASR_AUDIO_DECODE_FAILED', message: run.message || 'ffmpeg 解码失败' }
  const pcm = run.stdout
  if (!pcm || pcm.length < 2) return { ok: false, code: 'ASR_AUDIO_DECODE_FAILED', message: '音频为空或无法解码' }
  const usable = pcm.length - (pcm.length % 2)
  return { ok: true, pcm: usable === pcm.length ? pcm : pcm.subarray(0, usable), sampleRate: 16000, channels: 1, bits: 16, durationSec: usable / 32000 }
}

/** Extract one JPEG still with ffmpeg. `maxWidth` caps displayed width (no upscale beyond source). */
export async function extractJpegFrame({ videoPath, second, outPath, maxWidth = 640, timeoutMs = 25_000, binary } = {}) {
  const bin = binary || resolveFfmpegCli()
  if (!bin) return { ok: false, code: 'DEPENDENCY_MISSING:ffmpeg', message: 'PATH 中未找到 ffmpeg，无法截取画面' }
  if (typeof videoPath !== 'string' || !fs.existsSync(videoPath)) return { ok: false, code: 'FRAME_SOURCE_MISSING', message: '本地原片备份不存在' }
  if (typeof outPath !== 'string' || !outPath) return { ok: false, code: 'FRAME_FAILED', message: '缺少画面输出路径' }
  const sec = Math.max(0, Number(second) || 0)
  const width = Math.min(1280, Math.max(320, Math.round(Number(maxWidth) || 640)))
  try { fs.mkdirSync(path.dirname(outPath), { recursive: true }) } catch (cause) {
    return { ok: false, code: 'FRAME_FAILED', message: String(cause?.message || cause) }
  }
  const args = [
    '-y', '-v', 'error', '-ss', sec.toFixed(3), '-i', videoPath,
    '-frames:v', '1', '-vf', `scale='min(${width},iw)':-2`, '-q:v', '3', outPath,
  ]
  const run = await runProcess(bin, args, { timeoutMs, maxStdoutBytes: 1024 * 1024 })
  if (!run.ok) return { ok: false, code: run.code === 'DEPENDENCY_MISSING' ? 'DEPENDENCY_MISSING:ffmpeg' : 'FRAME_FAILED', message: run.message || 'ffmpeg 截帧失败' }
  try {
    const stat = fs.statSync(outPath)
    if (!stat.isFile() || stat.size <= 0) return { ok: false, code: 'FRAME_FAILED', message: 'ffmpeg 没有产出画面文件' }
    return { ok: true, path: outPath, bytes: stat.size, second: sec, width }
  } catch {
    return { ok: false, code: 'FRAME_FAILED', message: 'ffmpeg 没有产出画面文件' }
  }
}
