#!/usr/bin/env node
/**
 * Move the knowledge data root into the 知库 (dsh-zhiku) layout.
 *
 *   node plugin/scripts/migrate-to-zhiku.mjs                  # dry run, prints the plan
 *   node plugin/scripts/migrate-to-zhiku.mjs --apply           # copy the tree, write markers
 *   node plugin/scripts/migrate-to-zhiku.mjs --apply --move    # rename instead of copy
 *
 * Old root:  <DSH_HOME>/plugin-data/dsh-bili-notes/B站笔记   (0.6 layout, read only)
 * New root:  <DSH_HOME>/plugin-data/dsh-zhiku/知库           (single workspace)
 *
 * After the move the new root holds `kb.json` (with the v3 layout markers), the
 * whole old tree under `B站笔记/` (+ its `source.json`), and a placeholder
 * `小红书笔记/` with `source.json` and empty `notes/ 收藏夹/ media/ sources/`.
 *
 * `--apply` COPIES by default, so the old root stays byte-identical: the 0.6.1
 * install and the zip backup keep working as a rollback path, and the handover
 * acceptance "旧根未变" holds. `--move` follows the literal M1 wording instead
 * (fs.renameSync on the same volume, degraded to copy + verify + remove source
 * on EXDEV/EPERM and friends); it is opt-in because it empties the old root.
 *
 * Never deletes the old root. Refuses to run when the new root already exists
 * (that is the idempotency guard, not a silent skip).
 *
 * ZHIKU_OLD_ROOT / ZHIKU_NEW_ROOT override the two paths (used by the drill in
 * `docs/m1-migration-dry-run-2026-12-17.md`). Node builtins only.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const KD = '知库'
const KB_MARKER_LAYOUT = 'v3'
const BILI_FOLDER = 'B站笔记'
const XHS_FOLDER = '小红书笔记'
// The placeholder source gets only these four folders: creating templates/,
// snapshots/ or local/ for a source that cannot be used would read as "ready".
const XHS_ONLY_DIRS = ['notes', '收藏夹', 'media', 'sources']

const DSH_HOME =
  typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh')

const OLD_ROOT = path.resolve(
  process.env.ZHIKU_OLD_ROOT
    || path.join(DSH_HOME, 'plugin-data', 'dsh-bili-notes', BILI_FOLDER),
)
const NEW_ROOT = path.resolve(
  process.env.ZHIKU_NEW_ROOT || path.join(DSH_HOME, 'plugin-data', 'dsh-zhiku', KD),
)

const KNOWN_FLAGS = new Set(['--dry-run', '--apply', '--move', '--help', '-h'])
const apply = process.argv.includes('--apply')
const move = process.argv.includes('--move')

// One source.json per source, mirroring the fields SOURCE_REGISTRY already
// carries (id/title/available/idPrefix/kind) plus the folder name, the client
// entry id and the tool-parameter aliases. Canonical ids stay `bilibili` /`xhs`
// because `collections/fav_*.json` already stores `source: "bilibili"` and the
// backend tests pin those two ids; `bili` is a tool-argument alias only.
const SOURCE_FILES = [
  {
    dir: BILI_FOLDER,
    body: {
      schemaVersion: 1,
      id: 'bilibili',
      sourceId: 'bilibili',
      name: BILI_FOLDER,
      title: BILI_FOLDER,
      dir: BILI_FOLDER,
      entry: 'bili-notes',
      aliases: ['bili', 'bilibili'],
      kind: 'favorite',
      idPrefix: 'fav_',
      available: true,
    },
  },
  {
    dir: XHS_FOLDER,
    body: {
      schemaVersion: 1,
      id: 'xhs',
      sourceId: 'xhs',
      name: XHS_FOLDER,
      title: XHS_FOLDER,
      dir: XHS_FOLDER,
      entry: 'xhs-notes',
      aliases: ['xiaohongshu'],
      kind: 'favorite',
      idPrefix: 'xhs_',
      available: false,
    },
  },
]

function bytes(value) {
  return `${value.toLocaleString('en-US')} B`
}

function megabytes(value) {
  return `${(value / (1024 * 1024)).toFixed(2)} MB`
}

function jsonBytes(value) {
  return Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Terminal columns a string occupies (CJK is double width, so padEnd lies). */
function displayWidth(text) {
  let width = 0
  for (const char of String(text)) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(char)
      ? 2
      : 1
  }
  return width
}

function pad(text, width) {
  const value = String(text)
  return value + ' '.repeat(Math.max(0, width - displayWidth(value)))
}

/** Report paths always read with forward slashes. */
function slash(value) {
  return String(value).split(path.sep).join('/')
}

function usage() {
  process.stdout.write(
    [
      '知库数据根迁移（默认只试运行，不落盘）',
      '',
      '  node plugin/scripts/migrate-to-zhiku.mjs           试运行，打印计划',
      '  node plugin/scripts/migrate-to-zhiku.mjs --apply   执行（默认复制，旧根不动）',
      '  node plugin/scripts/migrate-to-zhiku.mjs --apply --move  执行（rename，旧根会被搬空）',
      '',
      `旧根：${OLD_ROOT}`,
      `新根：${NEW_ROOT}`,
      '',
    ].join('\n'),
  )
}

/** Sorted recursive inventory: every directory and file below one root. */
function walk(root) {
  const dirs = []
  const files = []
  const links = []
  const stack = ['']
  while (stack.length > 0) {
    const relative = stack.pop()
    const absolute = relative ? path.join(root, relative) : root
    for (const name of fs.readdirSync(absolute).sort()) {
      const childRelative = relative ? path.join(relative, name) : name
      const childAbsolute = path.join(root, childRelative)
      const stat = fs.lstatSync(childAbsolute)
      if (stat.isSymbolicLink()) {
        links.push({ rel: childRelative, target: fs.readlinkSync(childAbsolute) })
      } else if (stat.isDirectory()) {
        dirs.push(childRelative)
        stack.push(childRelative)
      } else if (stat.isFile()) {
        files.push({ rel: childRelative, size: stat.size })
      }
    }
  }
  dirs.sort((a, b) => a.localeCompare(b))
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return { dirs, files, links }
}

function totalBytes(files) {
  return files.reduce((sum, file) => sum + file.size, 0)
}

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

/** Copy one entry (file or directory) recursively, then prove it arrived. */
function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true })
}

/**
 * Compare a source entry with its copy: same relative path set, same sizes,
 * same sha256 per file. Returns the list of differences (empty means verified).
 */
function verifyTree(from, to) {
  const problems = []
  if (!fs.existsSync(to)) return [`缺失：${to}`]
  const before = walk(from)
  const after = walk(to)
  if (before.dirs.length !== after.dirs.length) {
    problems.push(`目录数 ${before.dirs.length} → ${after.dirs.length}`)
  }
  const afterDirs = new Set(after.dirs)
  for (const dir of before.dirs) {
    if (!afterDirs.has(dir)) problems.push(`缺目录：${dir}`)
  }
  const afterFiles = new Map(after.files.map((file) => [file.rel, file.size]))
  for (const file of before.files) {
    if (!afterFiles.has(file.rel)) {
      problems.push(`缺文件：${file.rel}`)
      continue
    }
    if (afterFiles.get(file.rel) !== file.size) {
      problems.push(`字节数不符：${file.rel} ${file.size} → ${afterFiles.get(file.rel)}`)
      continue
    }
    if (sha256(path.join(from, file.rel)) !== sha256(path.join(to, file.rel))) {
      problems.push(`内容 hash 不符：${file.rel}`)
    }
  }
  for (const extra of after.files) {
    if (!before.files.some((file) => file.rel === extra.rel)) problems.push(`多余文件：${extra.rel}`)
  }
  return problems
}

const CROSS_DEVICE_CODES = new Set(['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'ENOSYS'])

/** rename when possible; otherwise copy + verify + remove the source entry. */
function transferEntry(from, to) {
  if (!move) {
    copyTree(from, to)
    const problems = verifyTree(from, to)
    if (problems.length > 0) throw new Error(`复制校验失败：${problems.join('；')}`)
    return 'copied'
  }
  try {
    fs.renameSync(from, to)
    return 'renamed'
  } catch (cause) {
    if (!CROSS_DEVICE_CODES.has(cause?.code)) throw cause
    copyTree(from, to)
    const problems = verifyTree(from, to)
    if (problems.length > 0) throw new Error(`复制校验失败：${problems.join('；')}`)
    fs.rmSync(from, { recursive: true, force: true })
    return `copied+removed-source (${cause.code})`
  }
}

function readOldKb() {
  const file = path.join(OLD_ROOT, 'kb.json')
  if (!fs.existsSync(file)) throw new Error(`旧根缺少 kb.json：${file}`)
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('旧 kb.json 不是 JSON 对象')
  }
  if (!Array.isArray(parsed.notes)) throw new Error('旧 kb.json 缺少 notes 数组')
  return parsed
}

/**
 * Keep every existing key and its position; append the three v3 markers.
 *
 * `schemaVersion` is deliberately NOT raised: it is the note-summary document
 * version (contracts.js SCHEMA_VERSION = 1), and store.readKb() throws
 * KB_SCHEMA_ERROR on any other value, so writing 3 here would break the whole
 * plugin on the new root until the store learns the new shape.
 */
function mergeKbMarkers(kb) {
  const next = { ...kb }
  next.layout = KB_MARKER_LAYOUT
  next.dataRootName = path.basename(NEW_ROOT)
  next.sources = SOURCE_FILES.map((source) => source.body.id)
  return next
}

function refuse(reason) {
  process.stderr.write(`拒绝：${reason}\n`)
  process.exit(1)
}

// --- pre-flight ------------------------------------------------------------

for (const flag of process.argv.slice(2)) {
  if (!KNOWN_FLAGS.has(flag)) refuse(`不认识的参数 ${flag}（可用：--dry-run / --apply / --move）`)
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  usage()
  process.exit(0)
}

if (!fs.existsSync(OLD_ROOT) || !fs.statSync(OLD_ROOT).isDirectory()) {
  refuse(`旧根不存在或不是目录：${OLD_ROOT}`)
}
if (fs.existsSync(NEW_ROOT)) {
  refuse(
    `目标根已存在：${NEW_ROOT}\n`
      + '  本脚本不做静默覆盖或合并。确认已迁完就到新根里继续；'
      + '要重跑请先把该目录改名或移走（旧根一个文件都不会被删）。',
  )
}
if (OLD_ROOT === NEW_ROOT) refuse('旧根与目标根是同一个目录')

const oldInventory = walk(OLD_ROOT)
if (oldInventory.links.length > 0) {
  refuse(
    `旧根里有符号链接，需要人工确认：${oldInventory.links.map((l) => l.rel).join('、')}`,
  )
}

const topLevel = fs
  .readdirSync(OLD_ROOT, { withFileTypes: true })
  .sort((a, b) => a.name.localeCompare(b.name))
const topDirs = topLevel.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
const strayFiles = topLevel.filter((entry) => entry.isFile()).map((entry) => entry.name)
if (!topDirs.includes('notes') || !topDirs.includes('收藏夹')) {
  refuse(`不认识的目录：${OLD_ROOT}（需要 notes/ 与 收藏夹/）`)
}

const oldKb = readOldKb()
const newKb = mergeKbMarkers(oldKb)
const sourceFilePlans = SOURCE_FILES.map((source) => ({
  dir: source.dir,
  file: path.join(NEW_ROOT, source.dir, 'source.json'),
  body: source.body,
}))

// --- report: 将创建 ---------------------------------------------------------

const plannedDirs = [
  NEW_ROOT,
  path.join(NEW_ROOT, BILI_FOLDER),
  ...topDirs.map((name) => path.join(NEW_ROOT, BILI_FOLDER, name)),
  path.join(NEW_ROOT, XHS_FOLDER),
  ...XHS_ONLY_DIRS.map((name) => path.join(NEW_ROOT, XHS_FOLDER, name)),
]
const plannedFiles = [
  { file: path.join(NEW_ROOT, 'kb.json'), size: jsonBytes(newKb), note: `由旧 kb.json ${bytes(jsonBytes(oldKb))} 加三个标记` },
  ...sourceFilePlans.map((plan) => ({
    file: plan.file,
    size: jsonBytes(plan.body),
    note: `schemaVersion 1 · id ${plan.body.id}`,
  })),
]

const lines = []
lines.push(`知库数据根迁移 · ${apply ? `执行（${move ? '移动 rename' : '复制保留旧根'}）` : '试运行（不落盘任何字节）'}`)
lines.push(`旧根：${OLD_ROOT}`)
lines.push(`新根：${NEW_ROOT}`)
lines.push('')

lines.push(`## 将创建（${plannedDirs.length} 个目录，${plannedFiles.length} 个文件）`)
for (const dir of plannedDirs) lines.push(`  ${dir}`)
for (const item of plannedFiles) {
  lines.push(`  ${item.file}  ${bytes(item.size)}  ${item.note}`)
}
lines.push('')

// --- report: 将移动 ---------------------------------------------------------

lines.push(`## 将移动（${topDirs.length} 个顶层条目 → ${path.join(NEW_ROOT, BILI_FOLDER)}）`)
let movedFiles = 0
let movedBytes = 0
for (const name of topDirs) {
  const files = oldInventory.files.filter((file) => path.dirname(file.rel).split(path.sep)[0] === name)
  const subdirs = oldInventory.dirs.filter((dir) => dir.startsWith(`${name}${path.sep}`))
  const size = totalBytes(files)
  movedFiles += files.length
  movedBytes += size
  lines.push(
    `  ${pad(`${name}/`, 14)}${pad(`${files.length} 文件`, 8)}${pad(`${subdirs.length} 子目录`, 10)}${pad(bytes(size), 12)}→  ${path.join(NEW_ROOT, BILI_FOLDER, name)}`,
  )
  for (const file of files) {
    const inner = slash(file.rel).slice(name.length + 1)
    lines.push(`      ${pad(inner, 52)}${bytes(file.size)}`)
  }
}
if (strayFiles.length > 0) {
  lines.push(`  根级散落文件（不搬，迁移后由新根 kb.json 取代）：${strayFiles.join('、')}`)
}
lines.push(
  `  合计：${movedFiles} 个文件 / ${bytes(movedBytes)}（${megabytes(movedBytes)}）`
    + `；加上重写的 kb.json ${bytes(jsonBytes(newKb))}，全库 ${oldInventory.files.length} 文件 / ${bytes(totalBytes(oldInventory.files))}`,
)
lines.push('')

// --- report: 对账表 ---------------------------------------------------------

const groupOf = (prefix) => oldInventory.files.filter((file) => file.rel.split(path.sep)[0] === prefix)
const noteJsons = groupOf('notes').filter((file) => file.rel.endsWith('.json'))
const favoriteDirs = oldInventory.dirs.filter((dir) => dir.startsWith(`收藏夹${path.sep}`) && !dir.slice(`收藏夹${path.sep}`.length).includes(path.sep))
const snapshotFiles = groupOf('snapshots')
const templateFiles = groupOf('templates')
const collectionFiles = groupOf('collections')
const sourceFiles = groupOf('sources')
const localFiles = groupOf('local')
const predicted = apply ? '迁移后（实测）' : '迁移后（预计）'

lines.push('## 对账表')
lines.push(`  ${pad('项目', 28)}${pad('旧根', 22)}${predicted}`)
const reconcileRow = (label, oldText, newText = oldText) =>
  `  ${pad(label, 28)}${pad(oldText, 22)}${newText}`
const countOf = (files) => `${files.length} 个 · ${bytes(totalBytes(files))}`
lines.push(reconcileRow('笔记（notes/*.json）', countOf(noteJsons)))
lines.push(reconcileRow('笔记目录文件（json+md）', countOf(groupOf('notes'))))
lines.push(reconcileRow('收藏夹目录', `${favoriteDirs.length} 个`))
lines.push(reconcileRow('快照文件（snapshots/）', countOf(snapshotFiles)))
lines.push(reconcileRow('模板文件（templates/）', countOf(templateFiles)))
lines.push(reconcileRow('收藏夹索引（collections/）', countOf(collectionFiles)))
lines.push(reconcileRow('来源证据（sources/）', countOf(sourceFiles)))
lines.push(reconcileRow('本地状态（local/）', countOf(localFiles)))
lines.push(reconcileRow('除 kb.json 外合计', countOf(oldInventory.files.filter((file) => file.rel !== 'kb.json'))))
lines.push(reconcileRow('全部文件（含 kb.json）', countOf(oldInventory.files)))
lines.push(
  reconcileRow(
    '全库索引 kb.json',
    bytes(jsonBytes(oldKb)),
    `${bytes(jsonBytes(newKb))}（+layout/dataRootName/sources）`,
  ),
)
lines.push(
  `  目录：${oldInventory.dirs.length} 个；字节合计 ${bytes(totalBytes(oldInventory.files))}（${megabytes(totalBytes(oldInventory.files))}）`,
)
lines.push('')

// --- report: 警告 -----------------------------------------------------------

const warnings = []
warnings.push(
  `施工单 §3.1 的目录示意没有列出 collections/，但实际数据里有 ${collectionFiles.length} 个 fav_*.json，`
    + '且与 收藏夹/<名称>/index.json 互为镜像副本；本脚本整树搬运，一个子目录都不丢。',
)
const mirrorPairs = favoriteDirs
  .map((dir) => {
    const indexFile = oldInventory.files.find((file) => file.rel === path.join(dir, 'index.json'))
    return indexFile ? { dir, size: indexFile.size } : null
  })
  .filter(Boolean)
for (const pair of mirrorPairs) {
  const twin = collectionFiles.filter((file) => file.size === pair.size)
  if (twin.length > 0) {
    warnings.push(
      `${slash(pair.dir)}/index.json ${bytes(pair.size)} 与 collections/${twin.map((file) => path.basename(file.rel)).join('、')} 字节数相同（镜像，不是重复数据，不要手工删任一份）。`,
    )
  }
}
warnings.push(
  `kb.json 的 schemaVersion 保持 ${String(oldKb.schemaVersion)}：它等于 contracts.js 的 note 文档版本（SCHEMA_VERSION = 1），`
    + 'store.readKb() 对任何别的值抛 KB_SCHEMA_ERROR，写成 3 会让插件在新根上直接读不出索引。'
    + '施工单 §4 M1 只要求 layout:"v3" 与 sources，本次只加 layout/dataRootName/sources 三个字段。',
)
warnings.push(
  'store.writeKb() 在 HEAD d2717b9 上只回写 {schemaVersion, notes, updatedAt}，会抹掉上面三个标记；工作区里已有未提交的 readKbMarkers() 改动负责保留它们，M2 合并时要确认那条改动确实进主干，否则标记在第一次写笔记后就消失。',
)
warnings.push(
  '目标布局与工作区里未提交的 paths.js v3 改动已核对一致（2026-12-17）：detectDataLayout 认 <root>/<source.dir> 为 v3、sourceManifestFile = <sourceRoot>/source.json、sourcesRegistry 行字段与这里的 source.json 同名。',
)
warnings.push(
  apply && !move
    ? '旧根按复制保留：字节不变，0.6.1 装机与 backup-bili-notes-20261217.zip 都仍是可用回滚路径。'
    : apply
      ? '--move 已把旧根搬空（旧根目录本身仍在）。回滚只能靠 backup-bili-notes-20261217.zip。'
      : '按默认复制执行：旧根字节不变，可直接回滚（把 profile 指回 0.6.1 即可）；要按施工单 §4 M1 字面用 rename，加 --move。',
)
warnings.push(
  '当前装机 0.6.1 仍指向旧根；--apply 之后不要把 profile 立刻指到新根——新根的 B站笔记/ 子目录层级要等 M2 改 paths.js 才能被读到。',
)
warnings.push(
  '旧工作区注册本轮未动（代码属 M2）：工作区「B站笔记」注册的是旧根路径，迁移后它会显示成目录缺失；退役做法见 docs/m1-migration-dry-run-2026-12-17.md 第 10 节。',
)
warnings.push('小红书笔记/ 只建 notes、收藏夹、media、sources 四个空目录，不建 templates/snapshots/local，避免看起来像已可用。')

lines.push('## 警告')
for (const warning of warnings) lines.push(`  - ${warning}`)
lines.push('')

// --- dry run stops here -----------------------------------------------------

if (!apply) {
  lines.push('本次未落盘任何字节。确认无误后加 --apply 执行（默认复制，旧根不动）。')
  process.stdout.write(`${lines.join('\n')}\n`)
  process.exit(0)
}

// --- apply ------------------------------------------------------------------

const createdDirs = []
const transferLog = []
try {
  fs.mkdirSync(NEW_ROOT, { recursive: true })
  createdDirs.push(NEW_ROOT)
  const biliRoot = path.join(NEW_ROOT, BILI_FOLDER)
  fs.mkdirSync(biliRoot, { recursive: true })
  createdDirs.push(biliRoot)

  for (const name of topDirs) {
    const from = path.join(OLD_ROOT, name)
    const to = path.join(biliRoot, name)
    const mode = transferEntry(from, to)
    transferLog.push(`${name}  ${mode}`)
  }

  // kb.json arrives last so a half-finished transfer never looks migrated.
  const kbFile = path.join(NEW_ROOT, 'kb.json')
  fs.writeFileSync(kbFile, `${JSON.stringify(newKb, null, 2)}\n`, 'utf8')
  const writtenKb = JSON.parse(fs.readFileSync(kbFile, 'utf8'))
  if (writtenKb.layout !== KB_MARKER_LAYOUT || !Array.isArray(writtenKb.sources)) {
    throw new Error('kb.json 标记写入后校验失败')
  }

  const xhsRoot = path.join(NEW_ROOT, XHS_FOLDER)
  fs.mkdirSync(xhsRoot, { recursive: true })
  createdDirs.push(xhsRoot)
  for (const name of XHS_ONLY_DIRS) {
    fs.mkdirSync(path.join(xhsRoot, name), { recursive: true })
  }
  for (const plan of sourceFilePlans) {
    fs.mkdirSync(path.join(NEW_ROOT, plan.dir), { recursive: true })
    fs.writeFileSync(plan.file, `${JSON.stringify(plan.body, null, 2)}\n`, 'utf8')
    const readBack = JSON.parse(fs.readFileSync(plan.file, 'utf8'))
    if (readBack.id !== plan.body.id || readBack.dir !== plan.dir) {
      throw new Error(`source.json 写入后校验失败：${plan.file}`)
    }
  }
} catch (cause) {
  process.stderr.write(`\n执行中断：${cause instanceof Error ? cause.message : String(cause)}\n`)
  process.stderr.write(`旧根未改动：${OLD_ROOT}\n`)
  process.stderr.write(`新根可能已部分写入，请人工检查后整目录删除再重跑：${NEW_ROOT}\n`)
  process.exit(1)
}

// --- post-flight reconciliation --------------------------------------------

const newInventory = walk(path.join(NEW_ROOT, BILI_FOLDER))
// `source.json` is written by this script, not transferred: keep it out of the
// byte-for-byte comparison so a correct run never reports a phantom extra file.
const transferred = newInventory.files.filter((file) => file.rel !== 'source.json')
const transferredBytes = totalBytes(transferred)
const problems = []
if (transferred.length !== movedFiles) {
  problems.push(`文件数 ${movedFiles} → ${transferred.length}`)
}
if (transferredBytes !== movedBytes) {
  problems.push(`总字节 ${movedBytes} → ${transferredBytes}`)
}
for (const name of topDirs) {
  const before = oldInventory.files.filter((file) => file.rel.split(path.sep)[0] === name)
  const after = transferred.filter((file) => file.rel.split(path.sep)[0] === name)
  if (before.length !== after.length || totalBytes(before) !== totalBytes(after)) {
    problems.push(`${name}/ ${before.length} 文件 ${totalBytes(before)} B → ${after.length} 文件 ${totalBytes(after)} B`)
  }
}

// The old root must still be there, and byte-identical in copy mode.
const oldAfter = walk(OLD_ROOT)
const oldIntact =
  oldAfter.files.length === oldInventory.files.length
  && totalBytes(oldAfter.files) === totalBytes(oldInventory.files)

lines.push('## 执行结果')
lines.push(`  迁移方式：${move ? 'rename（跨盘时退化为复制+校验+删源）' : '复制（保留旧根）'}`)
for (const row of transferLog) lines.push(`  ${row}`)
lines.push(`  kb.json：${bytes(jsonBytes(newKb))}，layout=${newKb.layout}，sources=[${newKb.sources.join(', ')}]`)
lines.push(`  source.json：${sourceFilePlans.map((plan) => `${plan.dir}/${path.basename(plan.file)}`).join('、')}`)
lines.push(
  `  新根核对：${problems.length === 0 ? '全部一致' : `不一致 → ${problems.join('；')}`}`,
)
lines.push(
  `  旧根核对：${oldIntact ? `未改动，${oldAfter.files.length} 文件 ${bytes(totalBytes(oldAfter.files))} 仍在` : `字节数已变（${oldAfter.files.length} 文件 ${bytes(totalBytes(oldAfter.files))}），--move 模式下属预期`}`,
)
lines.push('')

process.stdout.write(`${lines.join('\n')}\n`)

if (problems.length > 0) {
  process.stderr.write(`\n新根与新根计划不一致，请勿切到新根：${problems.join('；')}\n`)
  process.exit(1)
}
if (!move && !oldIntact) {
  process.stderr.write('\n旧根被动过，请立刻检查（复制模式本不该改旧根）。\n')
  process.exit(1)
}

process.stdout.write('\n迁移完成。下一步：M2 改 paths.js 指向新根，再退役旧工作区注册。\n')