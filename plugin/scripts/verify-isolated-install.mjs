/**
 * A6 独立隔离安装验证（零生产接触）。
 *
 * 全程在 os.tmpdir() 下新建临时根：
 * 1. 在 plugin 目录执行 `npm pack --ignore-scripts --json --pack-destination <tmpRoot>`；
 * 2. 纯 JS 解包 tgz（gunzip + 512B ustar 头解析，拒绝绝对路径与 `..` 段），落盘到临时 profile 的
 *    node_modules/dsh-zhiku，并写临时 profile/package.json；
 * 3. 建立 <tmpRoot>/data 临时数据根（复制生产 kb.json 与 settings.json 到临时目录作为只读样本），
 *    用 mock ctx 调用安装包导出的 apply(ctx, config)，在任何工具执行前断言所有解析出的数据路径
 *    都是 tmpRoot 的子路径；
 * 4. 调用 bili_notes.status、library list_notes、settings get，核对生产文件 SHA-256 与 mtime 未变；
 * 5. finally 中调用插件 disposer 并递归删除 tmpRoot，不残留临时目录或后台定时器。
 *
 * 纯函数 parseTarEntries / untarToDir 可独立用于单测，不触发 npm pack。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

function readString(buf, start, length) {
  const slice = buf.subarray(start, start + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

function parseOctal(buf, start, length) {
  if (buf[start] & 0x80) {
    // base-256 大数编码（前导 0x80 标志位）
    let value = 0
    for (let i = start + 1; i < start + length; i += 1) value = value * 256 + buf[i]
    return value
  }
  const text = readString(buf, start, length).trim().replace(/[^0-7]/g, '')
  return text ? Number.parseInt(text, 8) : 0
}

function parsePaxPath(data) {
  const text = data.toString('utf8')
  let index = 0
  while (index < text.length) {
    const space = text.indexOf(' ', index)
    if (space === -1) break
    const recordLength = Number.parseInt(text.slice(index, space), 10)
    if (!Number.isInteger(recordLength) || recordLength <= 0) break
    const record = text.slice(space + 1, index + recordLength - 1)
    if (record.startsWith('path=')) return record.slice(5)
    index += recordLength
  }
  return null
}

/**
 * 校验 tar 条目路径并返回安全的相对 POSIX 路径（剥离首段 package/）。
 * 拒绝绝对路径、盘符路径、NUL 字节与任何 `..` 段。
 */
export function safeTarEntryPath(rawName) {
  if (typeof rawName !== 'string' || !rawName || rawName.includes('\0')) {
    throw new Error(`非法 tar 路径：${JSON.stringify(rawName)}`)
  }
  const normalized = rawName.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`拒绝绝对 tar 路径：${rawName}`)
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`拒绝路径穿越 tar 条目：${rawName}`)
  }
  const relative = segments[0] === 'package' ? segments.slice(1) : segments
  if (relative.length === 0) return ''
  return relative.join('/')
}

/**
 * 纯函数：解析未压缩的 ustar/tar Buffer，返回普通文件条目 [{ name, size, data }]，name 已剥离 package/。
 * 发现任何不安全路径立即抛错（fail closed）。
 */
export function parseTarEntries(tarBuffer) {
  if (!Buffer.isBuffer(tarBuffer)) throw new TypeError('tarBuffer 必须是 Buffer')
  const files = []
  let offset = 0
  let pendingName = null
  let paxPath = null

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const rawName = readString(header, 0, 100)
    const prefix = readString(header, 345, 155)
    const size = parseOctal(header, 124, 12)
    const typeflag = String.fromCharCode(header[156] || 0)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tarBuffer.length || size < 0) {
      throw new Error(`tar 条目超出文件边界：${rawName} (size=${size})`)
    }
    const data = tarBuffer.subarray(dataStart, dataEnd)
    offset = dataStart + Math.ceil(size / 512) * 512

    if (typeflag === 'L') {
      pendingName = data.toString('utf8').replace(/\0+$/g, '').replace(/\r?\n$/, '')
      continue
    }
    if (typeflag === 'x') {
      paxPath = parsePaxPath(data) || paxPath
      continue
    }
    if (typeflag === 'g') {
      continue
    }

    const fullName = paxPath || pendingName || (prefix ? `${prefix}/${rawName}` : rawName)
    pendingName = null
    paxPath = null

    if (typeflag === '0' || typeflag === '\0' || header[156] === 0) {
      const name = safeTarEntryPath(fullName)
      if (name) files.push({ name, size, typeflag: '0', data: Buffer.from(data) })
    }
    // 目录 '5'、符号链接 '2'、硬链接 '1' 等一律不写出（防链接逃逸）
  }
  return files
}

/** 纯函数包装（写目标目录由调用方指定）：先完整解析校验全部条目，再写盘。 */
export function untarToDir(tarBuffer, destDir) {
  const entries = parseTarEntries(tarBuffer)
  const root = path.resolve(destDir)
  const written = []
  for (const entry of entries) {
    const target = path.resolve(root, entry.name)
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new Error(`tar 解包目标越界：${entry.name}`)
    }
  }
  for (const entry of entries) {
    const target = path.resolve(root, entry.name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, entry.data)
    written.push(entry.name)
  }
  return { count: written.length, files: written }
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function isInsideRoot(root, candidate) {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(candidate)
  return resolved.startsWith(`${resolvedRoot}${path.sep}`)
}

function assertPathsInsideTmp(paths, tmpRoot) {
  const checked = []
  for (const [key, value] of Object.entries(paths || {})) {
    if (typeof value !== 'string' || !value) continue
    if (!path.isAbsolute(value)) continue
    if (key === 'packageDir') {
      if (!isInsideRoot(tmpRoot, value)) {
        throw new Error(`packageDir 不在临时根内：${value}`)
      }
      continue
    }
    if (!isInsideRoot(tmpRoot, value)) {
      throw new Error(`拒绝在非临时路径上执行工具：paths.${key}=${value}（tmpRoot=${tmpRoot}）`)
    }
    checked.push(key)
  }
  if (!checked.includes('dataRoot') || !checked.includes('localDir')) {
    throw new Error(`paths 缺少关键目录字段（dataRoot/localDir），实际检查字段：${checked.join(',')}`)
  }
  return checked
}

function createMockContext(getWorkingDirectory) {
  const registered = []
  const effects = []
  const routes = []
  const listeners = new Map()
  const services = new Map()

  services.set('webServer', {
    getOrigin: () => 'http://127.0.0.1:17199',
    register(route) {
      routes.push(route)
      return () => {}
    },
  })
  services.set('workspaceRegistry', {
    list: () => [],
    create: async (target, title) => ({ id: 'ws_a6_test', path: target, title }),
    delete: async () => {},
  })
  services.set('agents', { list: () => [], get: () => undefined })
  services.set('workingDirectory', { get: (session) => session?.cwd || getWorkingDirectory() })

  const ctx = {
    get(name) {
      return services.get(name)
    },
    inject(names, callback) {
      return callback(ctx)
    },
    on(event, listener) {
      const list = listeners.get(event) || []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        listeners.set(
          event,
          (listeners.get(event) || []).filter((fn) => fn !== listener),
        )
      }
    },
    tools: {
      register(definition, optionsArg) {
        const row = { definition, optionsArg, disposed: false }
        registered.push(row)
        return () => {
          row.disposed = true
        }
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    effect(factory) {
      const disposer = factory()
      effects.push(disposer)
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
  }
  return { ctx, registered, effects, routes }
}

function renderedBytes(definition, result) {
  const jsonBytes = Buffer.byteLength(JSON.stringify(result ?? null), 'utf8')
  let renderTextBytes = null
  try {
    if (typeof definition.output?.render === 'function') {
      const rendered = definition.output.render({}, result)
      if (Array.isArray(rendered)) {
        renderTextBytes = rendered.reduce(
          (sum, part) => sum + Buffer.byteLength(String(part?.text ?? ''), 'utf8'),
          0,
        )
      }
    }
  } catch {
    renderTextBytes = null
  }
  return { jsonBytes, renderTextBytes }
}

export async function runIsolatedInstallCheck({ log = () => {} } = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const pluginDir = path.resolve(scriptDir, '..')
  const sourcePkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))

  const prodPaths = {
    settings: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/settings.json',
    kb: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/kb.json',
    assessments: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/assessments.json',
    watchState: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/watch-state.json',
  }
  const sha256IfExists = (file) => (fs.existsSync(file) ? sha256File(file) : null)
  const mtimeIfExists = (file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : null)

  const before = {
    settingsHash: sha256IfExists(prodPaths.settings),
    kbHash: sha256IfExists(prodPaths.kb),
    assessmentsMtime: mtimeIfExists(prodPaths.assessments),
    watchStateMtime: mtimeIfExists(prodPaths.watchState),
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-a6-'))
  let cleanupReport = { tmpRootRemoved: false, disposersRun: 0 }
  const disposers = []

  try {
    const npmCli =
      process.env.npm_execpath && process.env.npm_execpath.endsWith('npm-cli.js')
        ? process.env.npm_execpath
        : path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const packArgs = [
      npmCli,
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      tmpRoot,
    ]
    const pack = spawnSync(process.execPath, packArgs, {
      cwd: pluginDir,
      encoding: 'utf8',
      shell: false,
      timeout: 90000,
      maxBuffer: 32 * 1024 * 1024,
    })
    if (pack.status !== 0) {
      throw new Error(`npm pack 失败（exit=${pack.status}）：${pack.stderr || pack.stdout}`)
    }
    let packInfo
    try {
      const parsed = JSON.parse(pack.stdout.trim())
      packInfo = Array.isArray(parsed) ? parsed[0] : parsed
    } catch (cause) {
      throw new Error(`npm pack JSON 解析失败：${cause.message}；stdout=${pack.stdout.slice(0, 400)}`)
    }
    const tgzName = packInfo.filename
    const tgzPath = path.isAbsolute(tgzName) ? tgzName : path.join(tmpRoot, tgzName)
    if (!fs.existsSync(tgzPath)) throw new Error(`找不到打出的 tgz：${tgzPath}`)

    const tarBuffer = gunzipSync(fs.readFileSync(tgzPath))
    const installDir = path.join(tmpRoot, 'profile', 'node_modules', 'dsh-zhiku')
    const unpackResult = untarToDir(tarBuffer, installDir)

    const installedPkg = JSON.parse(
      fs.readFileSync(path.join(installDir, 'package.json'), 'utf8'),
    )
    if (installedPkg.version !== sourcePkg.version) {
      throw new Error(`解包版本不一致：${installedPkg.version} != ${sourcePkg.version}`)
    }

    const profileDir = path.join(tmpRoot, 'profile')
    fs.writeFileSync(
      path.join(profileDir, 'package.json'),
      `${JSON.stringify(
        {
          name: 'zhiku-a6-isolated-profile',
          private: true,
          version: '1.0.0',
          dependencies: { 'dsh-zhiku': `file:${path.basename(tgzPath)}` },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )

    // 建立临时数据根：预建 B站笔记 子目录使 detectDataLayout 判定为 v3
    const workspacePath = path.join(tmpRoot, 'data')
    const tempSourceRoot = path.join(workspacePath, '知库', 'B站笔记')
    const tempLocalDir = path.join(tempSourceRoot, 'local')
    fs.mkdirSync(tempLocalDir, { recursive: true })
    if (fs.existsSync(prodPaths.kb)) {
      fs.copyFileSync(prodPaths.kb, path.join(workspacePath, '知库', 'kb.json'))
    }
    if (fs.existsSync(prodPaths.settings)) {
      fs.copyFileSync(prodPaths.settings, path.join(tempLocalDir, 'settings.json'))
    }

    const mod = await import(pathToFileURL(path.join(installDir, 'index.js')).href)
    if (mod.name !== 'zhiku' || typeof mod.apply !== 'function') {
      throw new Error(`安装包导出不符合预期：name=${mod.name} apply=${typeof mod.apply}`)
    }

    const mock = createMockContext(() => path.join(workspacePath, '知库'))
    disposers.push(
      ...mock.registered.map((row) => () => {
        row.disposed = true
      }),
      ...mock.effects.map((effectDispose) => effectDispose),
    )

    const config = {
      workspacePath,
      dataDirName: '知库',
      workspaceTitle: '知库 A6 隔离测试',
      demoFallback: true,
      accountWrites: false,
      allowDownloads: false,
      editorial: {
        assessment: { enabled: false },
        synthesis: { enabled: false, tier: 'basic' },
      },
    }

    await mod.apply(mock.ctx, config)
    const state = mod.getLastState()
    const checkedPathKeys = assertPathsInsideTmp(state?.paths, tmpRoot)

    const findTool = (name) => {
      const row = mock.registered.find((r) => !r.disposed && r.definition?.name === name)
      if (!row) throw new Error(`工具未注册：${name}`)
      return row.definition
    }

    const statusDef = findTool('bili_notes.status')
    const statusResult = await statusDef.execute({})
    const statusBytes = renderedBytes(statusDef, statusResult)
    const statusTextSize = statusBytes.renderTextBytes ?? statusBytes.jsonBytes

    const libraryDef = findTool('bili_notes.library')
    const listResult = await libraryDef.execute({ action: 'list_notes' })
    if (listResult?.ok === false) {
      throw new Error(`list_notes 返回失败：${JSON.stringify(listResult).slice(0, 300)}`)
    }

    let settingsGet = null
    try {
      const settingsDef = findTool('bili_notes.settings')
      const getResult = await settingsDef.execute({ action: 'get' })
      settingsGet = {
        ok: getResult?.ok !== false,
        bytes: renderedBytes(settingsDef, getResult),
      }
    } catch (cause) {
      settingsGet = { ok: false, error: cause.message }
    }

    // 主动调用插件内部停止钩子（兜底 ctx.effect 未覆盖的定时器）
    for (const stopper of [
      () => state?.watch?.stop?.(),
      () => state?.autoSync?.stop?.(),
      () => state?.orchestrator?.stop?.(),
    ]) {
      try {
        stopper()
      } catch {
        // best effort
      }
    }

    return {
      version: installedPkg.version,
      files: unpackResult.count,
      statusBytes: statusTextSize,
      statusJsonBytes: statusBytes.jsonBytes,
      statusRenderBytes: statusBytes.renderTextBytes,
      statusUnderSpillThreshold: statusTextSize < 24847,
      statusOk: statusResult?.ok === true,
      listNotesOk: listResult?.ok !== false,
      listNotesCount: Array.isArray(listResult?.notes) ? listResult.notes.length : null,
      settingsGet,
      checkedPathsCount: checkedPathKeys.length,
      dataRoot: state.paths.dataRoot,
      localDir: state.paths.localDir,
      before,
    }
  } finally {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
        cleanupReport.disposersRun += 1
      } catch {
        // best effort
      }
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    } catch (cause) {
      cleanupReport.rmError = cause.message
    }
    cleanupReport.tmpRootRemoved = !fs.existsSync(tmpRoot)
  }

  // finally 之后由外层检查生产完整性（见下方 runAndReport）
}

export async function runAndReport() {
  const prodPaths = {
    settings: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/settings.json',
    kb: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/kb.json',
    assessments: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/assessments.json',
    watchState: 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/watch-state.json',
  }
  const sha256IfExists = (file) => (fs.existsSync(file) ? sha256File(file) : null)
  const mtimeIfExists = (file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : null)
  const pre = {
    settingsHash: sha256IfExists(prodPaths.settings),
    kbHash: sha256IfExists(prodPaths.kb),
    assessmentsMtime: mtimeIfExists(prodPaths.assessments),
    watchStateMtime: mtimeIfExists(prodPaths.watchState),
  }

  const result = await runIsolatedInstallCheck()
  const post = {
    settingsHash: sha256IfExists(prodPaths.settings),
    kbHash: sha256IfExists(prodPaths.kb),
    assessmentsMtime: mtimeIfExists(prodPaths.assessments),
    watchStateMtime: mtimeIfExists(prodPaths.watchState),
  }
  const prodSettingsUnchanged = pre.settingsHash === post.settingsHash
  const prodKbUnchanged = pre.kbHash === post.kbHash
  const prodLocalMtimeUnchanged =
    pre.assessmentsMtime === post.assessmentsMtime &&
    pre.watchStateMtime === post.watchStateMtime

  const ok =
    result.statusOk === true &&
    result.listNotesOk === true &&
    prodSettingsUnchanged &&
    prodKbUnchanged &&
    prodLocalMtimeUnchanged

  const summary =
    `${ok ? 'PASS' : 'FAIL'} isolated-install version=${result.version} files=${result.files} ` +
    `statusBytes=${result.statusBytes} statusUnderSpill=${result.statusUnderSpillThreshold} ` +
    `prodSettingsUnchanged=${prodSettingsUnchanged} prodKbUnchanged=${prodKbUnchanged} ` +
    `prodLocalMtimeUnchanged=${prodLocalMtimeUnchanged}`

  process.stdout.write(
    `${summary}\n` +
      `details: statusOk=${result.statusOk} statusJsonBytes=${result.statusJsonBytes} ` +
      `listNotesOk=${result.listNotesOk} listNotesCount=${result.listNotesCount} ` +
      `settingsGetOk=${result.settingsGet?.ok} settingsGetBytes=${result.settingsGet?.bytes?.renderTextBytes ?? result.settingsGet?.bytes?.jsonBytes} ` +
      `checkedPaths=${result.checkedPathsCount}\n`,
  )
  if (!ok) process.exitCode = 1
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAndReport().catch((cause) => {
    process.stderr.write(`FAIL isolated-install ${cause?.stack || cause}\n`)
    process.exitCode = 1
  })
}
