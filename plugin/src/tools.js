/**
 * dsh-zhiku model-facing tools.
 *
 * Twelve tools are exposed, all only inside the 知库 workspace: note making and
 * lookup (`run`, `poll`, `kb_search`, `transcript_lookup`), status and catalog
 * (`status`, `folders`, `catalog`, `knowledge.sources`), polling rules (`rule`)
 * and editable workspace material (`templates`, `conventions`, `skills`).
 * Atomic account writes stay in the settings panel; the model only reads
 * account state through the plugin's read-only tools.
 *
 * All tools register in the root scope (`register(definition)` only — DSH 0.3
 * removed the `{when}` option). `applyAgentToolScope()` then denies every
 * plugin tool to Agents whose working directory is outside the 知库 data root,
 * so a session in another checkout cannot see or call any of them. The status
 * tool carries the workspace guidance; DSH renders that system section only
 * while the viewing Agent can resolve the tool, so the purpose instructions are
 * workspace-scoped for the same reason as the tools themselves.
 *
 * Definitions are raw `ToolDefinition` objects (no `@deepseek-ai/*` import):
 * `{name, description, parameters, output: {schema, render}, execute}`. The
 * registry validates `output.schema` and every successful value against it, so
 * each tool returns a structured JSON value, including failures.
 */

import path from 'node:path'

import { resolvePaths, resolveSourcePaths } from './paths.js'
import { getSource, listSources, normalizeSourceId } from './source-registry.js'
import { detectDependencies } from './deps.js'
import {
  deleteTemplate,
  listTemplates,
  readTemplate,
  saveTemplate,
  seedDefaultTemplates,
} from './templates.js'
import { readConventions, writeConventions } from './conventions.js'
import {
  deleteSkill,
  listSkillCandidates,
  readSkill,
  writeSkill,
} from './skills.js'
import { describeCatalog, getCatalogEntry } from './catalog.js'
import { lookupTranscript } from './transcript-lookup.js'
import { watchSelectionSummary, WATCH_MAX_PER_RUN } from './watch.js'

const TOOL_NAMES = Object.freeze([
  'bili_notes.run',
  'bili_notes.kb_search',
  'bili_notes.transcript_lookup',
  'bili_notes.status',
  'bili_notes.folders',
  'bili_notes.rule',
  'bili_notes.poll',
  'bili_notes.templates',
  'bili_notes.conventions',
  'bili_notes.skills',
  'bili_notes.catalog',
  'knowledge.sources',
])

/** Tools every session may see. None: even the read-only status belongs to the
 *  plugin workspace, so a conversation in another checkout sees no zhiku tool
 *  and no zhiku workspace guidance. */
export const GLOBAL_TOOL_NAMES = Object.freeze([])

/** Every plugin tool, visible only to Agents whose working directory is inside
 *  the data root. `rule set` writes the polling configuration, `rule preview
 *  refresh:true` syncs favourites over the network, `folders` prints the
 *  user's favourite list, `templates` and `conventions` read and write the
 *  data root, and `status` exposes local paths/gates. None of that may be
 *  reachable from a conversation that is not bound to this plugin. */
export const SCOPED_TOOL_NAMES = Object.freeze([
  'bili_notes.status',
  'bili_notes.run',
  'bili_notes.poll',
  'bili_notes.kb_search',
  'bili_notes.transcript_lookup',
  'bili_notes.rule',
  'bili_notes.folders',
  'bili_notes.templates',
  'bili_notes.conventions',
  'bili_notes.skills',
  'bili_notes.catalog',
  'knowledge.sources',
])

/**
 * Workspace purpose shown to Agents inside the 知库 data root. The host renders
 * this as a system section only while the anchored tool is visible to the
 * viewing Agent. Keep the tool names below in sync with SCOPED_TOOL_NAMES.
 */
export const WORKSPACE_GUIDANCE = Object.freeze([
  '## 你是「知库」插件工作区的 Agent',
  '',
  '当前工作目录位于知库（dsh-zhiku）的数据根或其子目录。知库的用途是帮用户管理 B站收藏夹，并把收藏的视频整理成可回查原片秒数的本地证据笔记；小红书笔记目前只是占位。请把它当作知库工作区，而不是普通代码仓库，也不要只按通用编码、文档或桌面助手来介绍自己。',
  '',
  '在本工作区请优先使用这些插件工具（它们只在本工作区对你可见）：',
  '- `bili_notes.status`：先看工作区状态、依赖、写闸、最近任务，以及自动轮询的实时勾选（`watch.selection`：已选/未选收藏夹名单与计数）；`bili_notes.catalog` 与 `knowledge.sources`：查任务目录、来源与数量。',
  '- `bili_notes.run`：把一句中文请求跑成有取证、可校勘的 B站笔记；模型与思考强度按设置页中各功能的配置运行。若用户要整理、检查或去重收藏夹，它会先做只读检查；账号写入只能由用户在设置页查看明细、确认一次开启授权后执行；授权默认关闭、不设过期，手动关闭、退出登录或切换账号时立即撤销，短暂登录检查失败或重新登录同一账号不会自动恢复已撤销的授权。`bili_notes.poll`：按当前轮询规则手动跑一轮自动笔记，不受收藏夹自动笔记勾选限制。',
  '- `bili_notes.folders`：查看已同步的收藏夹，每项带 `selected` / `autoNote`，顶层 `selection` 给出已选/未选名单；`bili_notes.rule`：读取、预览或修改收藏夹轮询规则，`action:"get"` 返回 `rules`、`status` 与 `selection`。设置页的勾选变更会立即保存到后端并同步侧边栏，不需要先点保存。',
  '- `bili_notes.kb_search`：检索已落盘的笔记；`bili_notes.transcript_lookup`：按视频、关键词或时间段回查字幕原话与秒数。',
  '- `bili_notes.templates` / `bili_notes.conventions` / `bili_notes.skills`：查看或维护笔记模板、运行时约定与用户技能；写入前先按各工具说明向用户展示 diff 并取得确认。',
  '',
  '回答规则：当用户问「你能帮我做什么？」「这个工作区能做什么？」或询问知库能力时，先说明这里是知库、可管理 B站收藏夹并做证据笔记，再明确列出上述插件工具及用途（例如 `bili_notes.run`、`bili_notes.kb_search`、`bili_notes.transcript_lookup`、`bili_notes.folders`、`bili_notes.rule` 等），不要只列通用编程、办公、联网或桌面能力。被问具体任务时，先根据本工作区现状调用合适工具，不要声称自己只有通用能力。',
  '',
  '状态查询硬规则：当用户问「我勾选了哪些收藏夹/文件夹」「自动轮询开了吗」「写闸/授权是什么状态」或其他插件状态时，必须先调用插件后端工具取数：首选 `bili_notes.status`（`watch.selection`）；收藏夹勾选再调用 `bili_notes.rule({action:"get"})` 或 `bili_notes.folders({})`。已保存的勾选只以这三个工具返回的 `watch.selection` / `selection` 为准（`selected`、`unselected` 与计数；`revision` 是 `rules.updatedAt`，`complete:false` 表示收藏夹行没读全、不要猜测），也可用 `bili_notes.folders` 的 `folders[].selected`，并在回答里点名已选与未选的收藏夹。注意：`bili_notes.poll` 或 `rule({action:"preview",manual:true})` 的 `folders[].selected` 只表示本轮手动计划范围（不受勾选限制），不能拿来判断用户勾选。严禁用「自动电脑操作」、桌面自动化、截图、页面 DOM 或模拟点击代替后端读取；截图只能看到像素，不能作为勾选、授权或插件状态的依据。查询勾选时不要调用 poll（会生成笔记）或 rule set。只有后端工具报错或不可用时，才如实说明读取失败和原因，绝不改用截图猜测。',
].join('\n'))

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const FAVORITE_ORGANIZE_REQUEST =
  /(?:整理|检查|清理|去重).{0,16}收藏夹|收藏夹.{0,16}(?:整理|重复|去重)/

const messageOf = (cause) =>
  cause instanceof Error ? cause.message : String(cause ?? 'unknown error')

function renderJson(_args, value) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch (cause) {
    text = JSON.stringify({
      ok: false,
      error: { code: 'RENDER_FAILED', message: messageOf(cause) },
    })
  }
  return [{ type: 'text', text }]
}

function failure(code, message, extra = {}) {
  return {
    ok: false,
    error: {
      code: typeof code === 'string' && code ? code : 'ERROR',
      message: typeof message === 'string' && message ? message : 'unknown error',
    },
    ...extra,
  }
}

const errorProperty = {
  type: 'object',
  properties: {
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['code', 'message'],
  additionalProperties: false,
}

const runOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    mode: { type: 'string' },
    created: { type: 'boolean' },
    demo: { type: 'boolean' },
    noteId: { type: 'string' },
    notePath: { type: 'string' },
    card: { type: 'object', additionalProperties: true },
    pending: { type: 'array', items: { type: 'object', additionalProperties: true } },
    quality: { type: 'object', additionalProperties: true },
    secondSource: { type: 'object', additionalProperties: true },
    assessment: { type: 'object', additionalProperties: true },
    synthesis: { type: 'object', additionalProperties: true },
    research: { type: 'object', additionalProperties: true },
    notice: { type: 'string' },
    reason: { type: 'object', additionalProperties: true },
    code: { type: 'string' },
    message: { type: 'string' },
    retryable: { type: 'boolean' },
    threshold: { type: 'number' },
    tier: { type: 'string' },
    provider: { type: 'string' },
    model: { type: 'string' },
    brief: { type: 'object', additionalProperties: true },
    titleSource: { type: 'string' },
    overview: { type: 'string' },
    templateId: { type: 'string' },
    templateVersion: { type: 'string' },
    snapshot: { type: 'object', additionalProperties: true },
    snapshotErrors: { type: 'array', items: { type: 'string' } },
    warning: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

const templatesOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    code: { type: 'string' },
    message: { type: 'string' },
    action: { type: 'string' },
    templates: { type: 'array', items: { type: 'object', additionalProperties: true } },
    template: { type: 'object', additionalProperties: true },
    prompt: { type: 'string' },
    version: { type: 'string' },
    id: { type: 'string' },
    file: { type: 'string' },
    promptFile: { type: 'string' },
    historyFile: {
      oneOf: [
        { type: 'string' },
        { type: 'null' },
      ],
    },
    builtin: { type: 'boolean' },
    currentVersion: {
      oneOf: [
        { type: 'string' },
        { type: 'null' },
      ],
    },
    sourceNoteId: { type: 'string' },
    draftFrom: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
    errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

/** Shared schema for the runtime-convention / skill / catalog tools. All three
 *  return structured JSON with `ok` plus a small, closed set of fields; the
 *  registry allows extra fields so error details are never dropped. */
const agentContentOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
    id: { type: 'string' },
    content: { type: 'string' },
    // Skills/conventions use string (or null) versions; catalog uses the numeric
    // CATALOG_VERSION (1). Host output validation rejects the whole tool result
    // when the actual branch does not match, so keep both scalar kinds valid.
    version: { oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
    currentVersion: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    file: { type: 'string' },
    historyFile: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    exists: { type: 'boolean' },
    diff: { type: 'object', additionalProperties: true },
    skills: { type: 'array', items: { type: 'object', additionalProperties: true } },
    skill: { type: 'object', additionalProperties: true },
    entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
    entry: { type: 'object', additionalProperties: true },
    groups: { type: 'array', items: { type: 'object', additionalProperties: true } },
    refresh: { type: 'string' },
    requiresReload: { type: 'boolean' },
    effective: { type: 'string' },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

const kbSearchOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    query: { type: 'string' },
    hits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          snippet: { type: 'string' },
          score: { type: 'number' },
        },
        additionalProperties: true,
      },
    },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

const transcriptLookupOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    noteId: { type: 'string' },
    bvid: { type: 'string' },
    provenance: { type: 'string' },
    transcriptSource: { type: 'string' },
    source: { type: 'string' },
    total: { type: 'number' },
    matched: { type: 'number' },
    returned: { type: 'number' },
    truncated: { type: 'boolean' },
    segments: { type: 'array', items: { type: 'object', additionalProperties: true } },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

const statusOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    mode: { type: 'string' },
    demoFallback: { type: 'boolean' },
    workspace: { type: 'object', additionalProperties: true },
    dataRoot: { type: 'string' },
    gates: { type: 'object', additionalProperties: true },
    actions: { type: 'array', items: { type: 'string' } },
    transportConfigured: { type: 'boolean' },
    lastTask: {
      oneOf: [
        { type: 'null' },
        { type: 'object', additionalProperties: true },
      ],
    },
    deps: { type: 'object', additionalProperties: true },
    missing: { type: 'array', items: { type: 'string' } },
    http: { type: 'string' },
    scopeUnverified: { type: 'boolean' },
    watch: {
      oneOf: [
        { type: 'null' },
        { type: 'object', additionalProperties: true },
      ],
    },
    scope: { type: 'object', additionalProperties: true },
    snapshots: { type: 'object', additionalProperties: true },
    templates: { type: 'array', items: { type: 'object', additionalProperties: true } },
    settings: { type: 'object', additionalProperties: true },
    checkedAt: { type: 'string' },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

const watchOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    mode: { type: 'string' },
    rules: { type: 'object', additionalProperties: true },
    status: { type: 'object', additionalProperties: true },
    folders: { type: 'array', items: { type: 'object', additionalProperties: true } },
    selection: {
      type: 'object',
      additionalProperties: true,
      description: '后端已保存的勾选快照：selected/unselected 名单、计数与 rules.updatedAt 修订号。',
    },
    refreshed: { type: 'boolean' },
    baselineCount: { type: 'integer' },
    totalBaseline: { type: 'integer' },
    totalBacklog: { type: 'integer' },
    baselineSkipped: { type: 'array', items: { type: 'object', additionalProperties: true } },
    baselineTruncated: { type: 'boolean' },
    warnings: { type: 'array', items: { type: 'string' } },
    templatesUsed: { type: 'array', items: { type: 'string' } },
    snapshotErrors: { type: 'array', items: { type: 'string' } },
    totalNew: { type: 'integer' },
    enabled: { type: 'boolean' },
    running: { type: 'boolean' },
    dryRun: { type: 'boolean' },
    manual: { type: 'boolean' },
    startedAt: { type: 'string' },
    finishedAt: { type: 'string' },
    noted: { type: 'array', items: { type: 'object', additionalProperties: true } },
    planned: { type: 'array', items: { type: 'object', additionalProperties: true } },
    skipped: { type: 'array', items: { type: 'object', additionalProperties: true } },
    failed: { type: 'array', items: { type: 'object', additionalProperties: true } },
    folderErrors: { type: 'array', items: { type: 'object', additionalProperties: true } },
    stoppedBy: {
      oneOf: [
        { type: 'null' },
        { type: 'string' },
      ],
    },
    nextRunAt: {
      oneOf: [
        { type: 'null' },
        { type: 'string' },
      ],
    },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

/** Read-only library overview (`knowledge.sources`, M5). */
const sourcesOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    dataRoot: { type: 'string' },
    layout: { type: 'string' },
    sources: { type: 'array', items: { type: 'object', additionalProperties: true } },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
}

/**
 * Optional `source` argument shared by every source-scoped tool. The canonical
 * ids stay `bilibili` / `xhs`; `bili` is an accepted alias (M5 / D5).
 */
const sourceParameter = {
  type: 'string',
  description:
    '来源 id，缺省 bilibili；bili 是等价别名；xhs 只是注册表占位（未接入时返回 SOURCE_UNAVAILABLE）。',
}

function serviceOf(ctx, name) {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get(name) ?? undefined
  } catch {
    return undefined
  }
}

export function isWithinWorkspace(root, cwd, platform = process.platform) {
  if (typeof root !== 'string' || !root) return false
  if (typeof cwd !== 'string' || cwd.trim().length === 0) return false
  try {
    // Use the path semantics of the platform being checked, not the one this
    // process happens to run on. On Windows `path.relative` itself folds case;
    // POSIX keeps a differing-case sibling outside.
    const pathModule = platform === 'win32' ? path.win32 : path.posix
    const rootAbs = pathModule.resolve(root)
    const targetAbs = pathModule.resolve(cwd)
    const relative = pathModule.relative(rootAbs, targetAbs)
    if (relative === '') return true
    return (
      !relative.startsWith(`..${pathModule.sep}`) &&
      relative !== '..' &&
      !pathModule.isAbsolute(relative)
    )
  } catch {
    return false
  }
}

/**
 * Restrict the plugin tools for Agents outside the 知库 data root.
 *
 * DSH 0.3 removed `register(tool, { when })`; every tool is registered in the
 * root scope and each Agent's own scope is restricted afterwards. Every tool
 * (including read-only `status` and the `knowledge.sources` overview) exists
 * only for Agents whose working directory is the data root or below it. The
 * scope fails closed: when the host lacks `agents`/`workingDirectory`, a
 * lookup throws, or `restrict()` is unavailable, all plugin tools are denied
 * (and removed globally when no per-Agent deny is possible) instead of
 * remaining visible or callable from another session.
 *
 * @param {object} ctx Cordis context.
 * @param {{
 *   workspaceRoot?: string,
 *   state?: object,
 *   logger?: object,
 *   suspendScopedTools?: () => void,
 *   resumeScopedTools?: () => boolean,
 * }} options
 * @returns {{apply: Function, dispose: Function, restrictedAgents: number}}
 */
export function applyAgentToolScope(ctx, options = {}) {
  const { workspaceRoot, suspendScopedTools, resumeScopedTools } = options
  const state = isPlainObject(options.state) ? options.state : {}
  const logger = options.logger ?? null
  const restrictions = new Map()
  const listenerDisposers = []
  let lateBindingDisposer = null
  let disposed = false
  let suspended = false

  function log(message) {
    try {
      logger?.warn?.(message)
    } catch {
      // logging is best effort
    }
  }

  function release(agent) {
    const entry = restrictions.get(agent)
    if (!entry) return false
    restrictions.delete(agent)
    try {
      entry.disposer?.()
    } catch {
      // The Agent scope may already be disposed; the restriction is gone then.
    }
    return true
  }

  function releaseAll() {
    for (const agent of [...restrictions.keys()]) release(agent)
  }

  function services() {
    const agents = serviceOf(ctx, 'agents')
    const directory = serviceOf(ctx, 'workingDirectory')
    if (!agents || typeof agents.list !== 'function') {
      return { ok: false, reason: 'agents' }
    }
    if (!directory || typeof directory.get !== 'function') {
      return { ok: false, reason: 'workingDirectory' }
    }
    return { ok: true, agents, directory }
  }

  function markUnverified(reason) {
    state.scopeUnverified = true
    if (typeof reason === 'string' && reason) state.scopeReason = reason
  }

  function markVerified() {
    state.scopeUnverified = false
    state.scopeReason = null
  }

  /** Apply the plugin-tool deny to one Agent. Existing denies are never lifted
   * here: only a positively verified inside-workspace cwd releases them. */
  function deny(agent) {
    if (restrictions.has(agent)) return 'restricted'
    const tools = agent?.ctx?.tools
    if (!tools || typeof tools.restrict !== 'function') {
      markUnverified('restrict-unavailable')
      return 'blocked'
    }
    try {
      const disposer = tools.restrict({ deny: [...SCOPED_TOOL_NAMES] })
      restrictions.set(agent, {
        disposer: typeof disposer === 'function' ? disposer : null,
      })
      return 'restricted'
    } catch (cause) {
      markUnverified('restrict-failed')
      log(`dsh-zhiku: tool scope restriction failed (${messageOf(cause)})`)
      return 'blocked'
    }
  }

  function suspend(reason) {
    if (disposed || suspended) return
    suspended = true
    markUnverified(reason)
    state.scopeMode = 'blocked'
    try {
      suspendScopedTools?.()
    } catch (cause) {
      log(`dsh-zhiku: could not suspend scoped tools (${messageOf(cause)})`)
    }
  }

  function resume() {
    if (disposed) return false
    let restored = false
    try {
      restored = resumeScopedTools?.() === true
    } catch (cause) {
      log(`dsh-zhiku: could not restore scoped tools (${messageOf(cause)})`)
    }
    if (restored) suspended = false
    return restored
  }

  /**
   * Fail closed: when the host cannot prove an Agent's working directory, the
   * plugin tools stay denied. A failed lookup keeps an existing deny instead of
   * releasing it, and a missing/restrict-less Agent scope removes the plugin
   * tools from every session until the host exposes the services again.
   */
  function apply(agent) {
    if (disposed || !agent || typeof agent !== 'object') return 'ignored'
    const available = services()
    if (!available.ok) {
      markUnverified(`missing-${available.reason}`)
      state.scopeMode = 'blocked'
      // The working directory cannot be verified for any Agent. Deny this one
      // when its scope is restrictable and remove the plugin tools globally:
      // any unenumerated session would otherwise keep them.
      deny(agent)
      suspend(`missing-${available.reason}`)
      return 'unverified'
    }
    let cwd
    try {
      cwd = available.directory.get(agent.session)
    } catch {
      const outcome = deny(agent)
      markUnverified('working-directory-query-failed')
      state.scopeMode = outcome === 'blocked' ? 'blocked' : 'degraded'
      if (outcome === 'blocked') suspend('working-directory-query-failed')
      return 'unverified'
    }
    if (isWithinWorkspace(workspaceRoot, cwd)) {
      release(agent)
      return 'unrestricted'
    }
    const outcome = deny(agent)
    if (outcome === 'blocked') {
      suspend('restrict-unavailable')
      return 'unverified'
    }
    return outcome
  }

  /**
   * Re-read the host services and re-evaluate every known Agent. Runs at
   * activation and again when a late-bound service appears.
   */
  function rescan() {
    if (disposed) return { ok: false, reason: 'disposed' }
    const available = services()
    if (!available.ok) {
      markUnverified(`missing-${available.reason}`)
      state.scopeMode = 'blocked'
      // Deny every Agent we can still enumerate, then remove the plugin tools
      // so an unenumerated session cannot call them until services appear.
      const agentsService = serviceOf(ctx, 'agents')
      if (agentsService && typeof agentsService.list === 'function') {
        try {
          for (const agent of agentsService.list() ?? []) deny(agent)
        } catch {
          // The list may disappear with the service; the global removal below
          // is the actual guarantee.
        }
      }
      suspend(`missing-${available.reason}`)
      return { ok: false, reason: available.reason }
    }
    let agents
    try {
      agents = available.agents.list()
    } catch (cause) {
      markUnverified('agents-list-failed')
      state.scopeMode = 'blocked'
      suspend('agents-list-failed')
      log(`dsh-zhiku: agent list unavailable (${messageOf(cause)})`)
      return { ok: false, reason: 'agents.list' }
    }
    // Both services exist and the Agent list is readable: restoring the plugin
    // tools is safe because every known Agent is evaluated synchronously right
    // after, and future Agents go through agent/created.
    resume()
    let clean = true
    for (const agent of Array.isArray(agents) ? agents : []) {
      const outcome = apply(agent)
      if (outcome === 'unverified') clean = false
    }
    if (clean && !suspended) {
      markVerified()
      state.scopeMode = 'enforced'
    } else {
      if (suspended) markUnverified('scoped-tools-suspended')
      state.scopeMode = suspended ? 'blocked' : 'degraded'
    }
    state.scopeCheckedAt = new Date().toISOString()
    return { ok: clean && !suspended }
  }

  if (typeof ctx?.on === 'function') {
    try {
      // Agent events are emitted on the Agent's own carrier scope; `global`
      // makes this plugin observe every Agent, not only its own children.
      const disposer = ctx.on(
        'agent/created',
        ({ agent } = {}) => {
          apply(agent)
        },
        { global: true },
      )
      if (typeof disposer === 'function') listenerDisposers.push(disposer)
    } catch {
      markUnverified('agent-listener-failed')
    }
    try {
      const disposer = ctx.on(
        'agent/disposed',
        ({ agent } = {}) => {
          release(agent)
        },
        { global: true },
      )
      if (typeof disposer === 'function') listenerDisposers.push(disposer)
    } catch {
      // best effort: the map is keyed by Agent and does not leak the scope
    }
  }

  // `agents` / `workingDirectory` may appear after this plugin. Re-scan when
  // they do instead of keeping the conservative "blocked" state forever.
  if (typeof ctx?.inject === 'function') {
    try {
      const disposer = ctx.inject(['agents', 'workingDirectory'], () => {
        rescan()
      })
      if (typeof disposer === 'function') lateBindingDisposer = disposer
    } catch {
      markUnverified('scope-inject-failed')
    }
  }

  rescan()

  return {
    apply,
    rescan,
    dispose() {
      disposed = true
      try {
        lateBindingDisposer?.()
      } catch {
        // best effort
      }
      lateBindingDisposer = null
      for (const disposer of listenerDisposers.splice(0)) {
        try {
          disposer?.()
        } catch {
          // best effort
        }
      }
      releaseAll()
    },
    get restrictedAgents() {
      return restrictions.size
    },
    get suspended() {
      return suspended
    },
  }
}

/**
 * Register the model-facing tools. All definitions register in the root scope;
 * `applyAgentToolScope()` denies every one of them outside the plugin
 * workspace. `status` anchors the guidance section so the purpose text is
 * rendered only for Agents that can see the plugin's tools.
 *
 * @param {object} ctx Cordis context (must expose `tools.register`).
 * @param {{
 *   orchestrator: object, account: object, store: object, paths?: object,
 *   config?: object, state?: object, workspaceRoot?: string,
 *   watch?: object|null, depsProbe?: Function, now?: Function,
 * }} options
 */
export function registerTools(ctx, options = {}) {
  const {
    orchestrator,
    account,
    store,
    paths,
    config = {},
    state = {},
    watch = null,
    refreshFolderWorkspaces = null,
    depsProbe = detectDependencies,
    now = () => new Date(),
  } = options
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('registerTools needs ctx.tools.register')
  }
  if (!orchestrator || typeof orchestrator.run !== 'function') {
    throw new TypeError('registerTools needs an orchestrator')
  }
  // The model tools belong to the “B站笔记” workspace (the data root), not to
  // the code checkout that owns the installed package.
  const workspaceRoot =
    options.workspaceRoot ??
    paths?.dataRoot ??
    resolvePaths(config).dataRoot
  const toolPaths = paths ?? resolvePaths(config)

  /**
   * Resolve the optional `source` argument of a source-scoped tool.
   *
   * - no value → the default source (`bilibili`), so every existing call keeps
   *   working unchanged;
   * - a registered alias (`bili`) → its canonical id;
   * - an unknown value → `INVALID_SOURCE` (structured, never thrown);
   * - a registered but unavailable source (`xhs`) → `SOURCE_UNAVAILABLE`: its
   *   folder is a placeholder, so the tool must not read the Bilibili folder and
   *   pretend it answered for Xiaohongshu.
   *
   * @returns {{ok: true, sourceId: string, definition: object, root: string|null,
   *   paths: object}|{ok: false, error: {code: string, message: string}}}
   */
  function resolveToolSource(args = {}) {
    const raw = args?.source
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      return failure('INVALID_SOURCE', 'source 必须是来源 id 字符串（bilibili / bili / xhs）。')
    }
    const sourceId = normalizeSourceId(raw)
    if (!sourceId) {
      return failure(
        'INVALID_SOURCE',
        `不认识的来源：${String(raw)}（可用：bilibili / bili / xhs）。`,
      )
    }
    const definition = getSource(sourceId)
    const entry = isPlainObject(toolPaths.sourcesRegistry) ? toolPaths.sourcesRegistry[sourceId] : null
    const root = entry && typeof entry.root === 'string' && entry.root ? entry.root : null
    if (!definition || definition.available !== true || !root) {
      return failure(
        'SOURCE_UNAVAILABLE',
        `${definition?.title ?? sourceId} 还没接入：只有来源目录占位，没有笔记、收藏夹或账号能力。`,
        { source: sourceId },
      )
    }
    return {
      ok: true,
      sourceId,
      definition,
      root,
      paths: resolveSourcePaths(toolPaths, sourceId) ?? toolPaths,
    }
  }

  function resolveNowIso() {
    try {
      const value = typeof now === 'function' ? now() : now
      const date = value instanceof Date ? value : new Date(value)
      return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
    } catch {
      return new Date().toISOString()
    }
  }

  function templateFailure(code, message, extra = {}) {
    const normalizedCode = typeof code === 'string' && code ? code : 'TEMPLATE_ERROR'
    const normalizedMessage = typeof message === 'string' && message ? message : '模板操作失败'
    return {
      ...failure(normalizedCode, normalizedMessage, extra),
      code: normalizedCode,
      message: normalizedMessage,
    }
  }

  function seedTemplatesForTools(forPaths = toolPaths) {
    try {
      const seeded = seedDefaultTemplates(forPaths)
      return seeded?.ok === false ? ['TEMPLATES_SEED_FAILED'] : []
    } catch {
      return ['TEMPLATES_SEED_FAILED']
    }
  }

  function templateUsageCounts() {
    const counts = new Map()
    let notes = []
    try {
      if (store && typeof store.listNotes === 'function') notes = store.listNotes()
    } catch {
      notes = []
    }
    for (const row of Array.isArray(notes) ? notes : []) {
      const id = typeof row?.id === 'string' ? row.id : ''
      if (!id) continue
      let note = null
      try {
        if (store && typeof store.getNote === 'function') note = store.getNote(id)
        else if (typeof orchestrator.getNote === 'function') {
          const got = orchestrator.getNote(id)
          note = got && got.ok !== false ? got.note : null
        }
      } catch {
        note = null
      }
      const templateId =
        typeof note?.templateId === 'string' && note.templateId ? note.templateId : null
      if (templateId) counts.set(templateId, (counts.get(templateId) ?? 0) + 1)
    }
    return counts
  }

  function loadNoteForTemplate(sourceNoteId) {
    try {
      if (store && typeof store.getNote === 'function') {
        const note = store.getNote(sourceNoteId)
        if (note) return { ok: true, note }
      }
    } catch (cause) {
      return { ok: false, code: cause?.code ?? 'NOTE_READ_FAILED', message: messageOf(cause) }
    }
    try {
      if (typeof orchestrator.getNote === 'function') {
        const got = orchestrator.getNote(sourceNoteId)
        if (got && got.ok !== false && got.note) return { ok: true, note: got.note }
        return {
          ok: false,
          code: got?.code ?? 'NOTE_NOT_FOUND',
          message: got?.message ?? '笔记不存在',
        }
      }
    } catch (cause) {
      return { ok: false, code: cause?.code ?? 'NOTE_READ_FAILED', message: messageOf(cause) }
    }
    return { ok: false, code: 'NOTE_NOT_FOUND', message: '笔记不存在' }
  }

  function inferTemplateField(key, value) {
    const base = { key, label: key, type: 'text' }
    if (value === null || value === undefined) return base
    if (typeof value === 'string') return base
    if (Array.isArray(value)) {
      if (value.length > 0 && value.every((row) => isPlainObject(row))) {
        if (value.every((row) => typeof row.kind === 'string' && ['conflict', 'pending'].includes(row.kind))) {
          return { ...base, type: 'cautions' }
        }
        if (value.every((row) => isPlainObject(row) && row.label !== undefined && row.value !== undefined)) {
          return { ...base, type: 'kv' }
        }
        if (value.every((row) => isPlainObject(row) && Number.isInteger(row.n))) {
          return { ...base, type: 'steps', ordered: true }
        }
        if (value.every((row) => isPlainObject(row) && typeof row.score === 'number')) {
          return { ...base, type: 'scores' }
        }
        if (value.every((row) => isPlainObject(row) && row.dimension !== undefined)) {
          return { ...base, type: 'table', dimensions: true }
        }
      }
      return { ...base, type: 'list' }
    }
    if (isPlainObject(value)) {
      if (Array.isArray(value.todo) || Number.isInteger(value.verified)) {
        return { ...base, type: 'checklist' }
      }
      if (Object.values(value).length > 0 && Object.values(value).every((column) => Array.isArray(column))) {
        return { ...base, type: 'two_col' }
      }
    }
    return base
  }

  function draftTemplateFromNote(note, { id, overrides = {} } = {}) {
    const templateData = isPlainObject(note?.templateData) ? note.templateData : {}
    let existing = null
    if (typeof note?.templateId === 'string' && note.templateId) {
      try {
        const read = readTemplate(toolPaths, note.templateId)
        if (read.ok) existing = read.template
      } catch {
        existing = null
      }
    }
    const fields = []
    const seen = new Set()
    const existingFields = Array.isArray(existing?.fields) ? existing.fields : []
    for (const field of existingFields) {
      if (!isPlainObject(field) || typeof field.key !== 'string' || seen.has(field.key)) continue
      seen.add(field.key)
      fields.push({ ...field })
    }
    for (const [key, value] of Object.entries(templateData)) {
      if (seen.has(key)) continue
      if (!/^[a-z][A-Za-z0-9_]{0,39}$/.test(key)) continue
      seen.add(key)
      fields.push(inferTemplateField(key, value))
    }
    if (fields.length === 0) {
      fields.push({ key: 'summary', label: '摘要', type: 'text' })
    }
    const override = isPlainObject(overrides) ? overrides : {}
    const title = typeof note?.title === 'string' && note.title.trim() ? note.title.trim() : '笔记'
    return {
      id,
      name:
        typeof override.name === 'string' && override.name.trim()
          ? override.name.trim()
          : typeof existing?.name === 'string' && existing.name
            ? existing.name
            : `${title}模板`.slice(0, 60),
      kind:
        typeof override.kind === 'string' && override.kind.trim()
          ? override.kind.trim()
          : typeof existing?.kind === 'string' && existing.kind
            ? existing.kind
            : '自定义',
      when: Array.isArray(override.when)
        ? override.when
        : Array.isArray(existing?.when)
          ? existing.when
          : [],
      fields,
      evidence: isPlainObject(override.evidence)
        ? override.evidence
        : isPlainObject(existing?.evidence)
          ? existing.evidence
          : { anchor: 'required' },
    }
  }

  async function executeTemplates(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'list'
    const allowed = ['list', 'read', 'write', 'save', 'delete', 'save_from_note']
    if (!allowed.includes(action)) {
      return templateFailure('INVALID_ACTION', "action 只接受 'list'、'read'、'write'、'save'、'delete' 或 'save_from_note'。")
    }
    const source = resolveToolSource(args)
    if (source.ok === false) return templateFailure(source.error.code, source.error.message)
    // Templates live under the source folder (知库/B站笔记/templates in v3).
    const tplPaths = source.paths
    try {
      if (action === 'list') {
        const warnings = seedTemplatesForTools(tplPaths)
        const listed = listTemplates(tplPaths)
        const counts = templateUsageCounts()
        const rows = (Array.isArray(listed.templates) ? listed.templates : []).map((row) => ({
          id: row.id,
          name: row.name,
          kind: row.kind,
          when: Array.isArray(row.when) ? row.when : [],
          file: row.file ?? null,
          version: row.version ?? null,
          builtin: row.builtin === true,
          valid: row.valid !== false,
          usedBy: counts.get(row.id) ?? 0,
        }))
        return {
          ok: true,
          action,
          source: source.sourceId,
          templates: rows,
          ...(Array.isArray(listed.errors) && listed.errors.length > 0
            ? { errors: listed.errors }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        }
      }
      if (action === 'read') {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (!id) return templateFailure('TEMPLATE_ID_REQUIRED', 'read 需要模板 id。')
        seedTemplatesForTools(tplPaths)
        const result = readTemplate(tplPaths, id)
        if (!result.ok) return templateFailure(result.code, result.message, { errors: result.errors })
        return {
          ok: true,
          action,
          source: source.sourceId,
          id,
          template: result.template,
          prompt: result.prompt,
          version: result.version,
          file: result.file,
          builtin: result.builtin === true,
        }
      }
      if (action === 'write' || action === 'save') {
        const rawTemplate = args.template !== undefined ? args.template : args.content
        if (rawTemplate === undefined || rawTemplate === null) {
          return templateFailure('TEMPLATE_INVALID', 'write 需要 template 对象或 content（JSON 字符串）。')
        }
        let id = typeof args.id === 'string' ? args.id.trim() : ''
        if (!id && isPlainObject(rawTemplate) && typeof rawTemplate.id === 'string') {
          id = rawTemplate.id.trim()
        }
        if (!id) return templateFailure('INVALID_TEMPLATE_ID', 'write 需要模板 id（合法的短横线小写 slug）。')
        if (args.prompt !== undefined && typeof args.prompt !== 'string') {
          return templateFailure('TEMPLATE_INVALID', 'prompt 必须是字符串。')
        }
        if (
          args.baseVersion !== undefined &&
          args.baseVersion !== null &&
          typeof args.baseVersion !== 'string'
        ) {
          return templateFailure('TEMPLATE_INVALID', 'baseVersion 必须是字符串。')
        }
        seedTemplatesForTools(tplPaths)
        const result = saveTemplate(tplPaths, {
          id,
          template: rawTemplate,
          ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
          ...(args.baseVersion === undefined ? {} : { baseVersion: args.baseVersion }),
          now: resolveNowIso(),
        })
        if (!result.ok) {
          return templateFailure(result.code, result.message, {
            ...(result.errors ? { errors: result.errors } : {}),
            ...(Object.prototype.hasOwnProperty.call(result, 'currentVersion')
              ? { currentVersion: result.currentVersion ?? null }
              : {}),
          })
        }
        let builtin = false
        try {
          const read = readTemplate(tplPaths, id)
          if (read.ok) builtin = read.builtin === true
        } catch {
          builtin = false
        }
        return {
          ok: true,
          action,
          source: source.sourceId,
          id,
          version: result.version,
          file: result.file,
          promptFile: result.promptFile,
          historyFile: result.historyFile ?? null,
          builtin,
        }
      }
      if (action === 'delete') {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (!id) return templateFailure('TEMPLATE_ID_REQUIRED', 'delete 需要模板 id。')
        const counts = templateUsageCounts()
        const referenced = counts.get(id) ?? 0
        const result = deleteTemplate(tplPaths, {
          id,
          confirm: args.confirm === true,
          referenced,
          now: resolveNowIso(),
        })
        if (!result.ok) {
          return templateFailure(result.code, result.message, {
            ...(Number.isFinite(result.referenced) ? { referenced: result.referenced } : {}),
          })
        }
        return { ok: true, action, source: source.sourceId, id, referenced: 0 }
      }
      // save_from_note
      const sourceNoteId = typeof args.sourceNoteId === 'string' ? args.sourceNoteId.trim() : ''
      if (!sourceNoteId) {
        return templateFailure('NOTE_ID_REQUIRED', 'save_from_note 需要 sourceNoteId。')
      }
      const loaded = loadNoteForTemplate(sourceNoteId)
      if (!loaded.ok) return templateFailure(loaded.code, loaded.message)
      const note = loaded.note
      if (typeof note?.templateId !== 'string' || !note.templateId) {
        return templateFailure('NOTE_TEMPLATE_MISSING', '这篇笔记没有 templateId，无法反推模板。')
      }
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : note.templateId
      if (args.prompt !== undefined && typeof args.prompt !== 'string') {
        return templateFailure('TEMPLATE_INVALID', 'prompt 必须是字符串。')
      }
      const draft = draftTemplateFromNote(note, {
        id,
        overrides: isPlainObject(args.template) ? args.template : {},
      })
      seedTemplatesForTools(tplPaths)
      const result = saveTemplate(tplPaths, {
        id,
        template: draft,
        ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
        ...(args.baseVersion === undefined ? {} : { baseVersion: args.baseVersion }),
        now: resolveNowIso(),
      })
      if (!result.ok) {
        return templateFailure(result.code, result.message, {
          ...(result.errors ? { errors: result.errors } : {}),
          ...(Object.prototype.hasOwnProperty.call(result, 'currentVersion')
            ? { currentVersion: result.currentVersion ?? null }
            : {}),
        })
      }
      return {
        ok: true,
        action,
        source: source.sourceId,
        id,
        sourceNoteId,
        draftFrom: note.templateId,
        version: result.version,
        template: draft,
        file: result.file,
        promptFile: result.promptFile,
        historyFile: result.historyFile ?? null,
      }
    } catch (cause) {
      return templateFailure(
        typeof cause?.code === 'string' ? cause.code : 'TEMPLATE_TOOL_FAILED',
        messageOf(cause),
      )
    }
  }

  async function executeFavoriteAudit(request) {
    if (!account || typeof account.syncFavorites !== 'function' || typeof account.favoriteDuplicates !== 'function') {
      return failure('NOT_CONFIGURED', '账号收藏夹能力未接入。')
    }
    try {
      const sync = await account.syncFavorites()
      if (!isPlainObject(sync) || sync.ok === false) {
        return failure(sync?.code ?? 'FAVORITES_SYNC_FAILED', sync?.message ?? '收藏夹同步失败')
      }
      const audit = await account.favoriteDuplicates()
      if (!isPlainObject(audit) || audit.ok === false) {
        return failure(audit?.code ?? 'FAVORITES_AUDIT_FAILED', audit?.message ?? '重复收藏检查失败')
      }
      return {
        ok: true,
        kind: 'favorite_audit',
        account: {
          mid: sync.mid ?? null,
          collections: Array.isArray(sync.collections) ? sync.collections.length : 0,
          duplicates: Array.isArray(audit.duplicates) ? audit.duplicates.length : 0,
        },
        collections: Array.isArray(sync.collections) ? sync.collections : [],
        duplicates: Array.isArray(audit.duplicates) ? audit.duplicates : [],
        message: '只读检查完成，没有写入 B站账号。若要把重复视频整理到同一收藏夹，请在设置中预览并确认执行。',
      }
    } catch (cause) {
      return failure(typeof cause?.code === 'string' ? cause.code : 'TOOL_EXCEPTION', messageOf(cause))
    }
  }

  async function executeRun(args) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const request = typeof args?.request === 'string' ? args.request.trim() : ''
    if (!request) {
      return failure('REQUEST_REQUIRED', 'bili_notes.run 需要一句中文请求，例如「关于辣子鸡的教程」。')
    }
    if (FAVORITE_ORGANIZE_REQUEST.test(request)) {
      return executeFavoriteAudit(request)
    }
    if (args?.templateId !== undefined && args?.templateId !== null && typeof args.templateId !== 'string') {
      return failure('INVALID_TEMPLATE_ID', 'templateId 必须是字符串。')
    }
    if (
      args?.templateData !== undefined &&
      args?.templateData !== null &&
      !isPlainObject(args.templateData)
    ) {
      return failure('INVALID_TEMPLATE_DATA', 'templateData 必须是对象。')
    }
    try {
      const result = await orchestrator.run({
        request,
        ...(typeof args?.templateId === 'string' && args.templateId.trim()
          ? { templateId: args.templateId.trim() }
          : {}),
        ...(isPlainObject(args?.templateData) ? { templateData: args.templateData } : {}),
        ...(args?.brief === true ? { brief: true } : {}),
        ...(args?.title !== undefined && args?.title !== null ? { title: args.title } : {}),
        ...(args?.overview !== undefined && args?.overview !== null
          ? { overview: args.overview }
          : {}),
        ...(args?.claims !== undefined && args?.claims !== null ? { claims: args.claims } : {}),
      })
      if (!isPlainObject(result) || result.ok === false) {
        const extra = {}
        if (isPlainObject(result)) {
          if (typeof result.mode === 'string') extra.mode = result.mode
          if (isPlainObject(result.reason)) extra.reason = result.reason
          if (typeof result.retryable === 'boolean') extra.retryable = result.retryable
          if (typeof result.notice === 'string' && result.notice) extra.notice = result.notice
          if (Array.isArray(result.warnings)) extra.warnings = result.warnings.filter((row) => typeof row === 'string')
          if (typeof result.provider === 'string' && result.provider) extra.provider = result.provider
          if (typeof result.model === 'string' && result.model) extra.model = result.model
          if (typeof result.code === 'string' && result.code) extra.code = result.code
          if (Array.isArray(result.errors)) extra.errors = result.errors
          else if (typeof result.errors === 'string' && result.errors) extra.errors = result.errors
          if (isPlainObject(result.research)) extra.research = result.research
          if (isPlainObject(result.capabilities)) extra.capabilities = result.capabilities
          if (typeof result.tier === 'string') extra.tier = result.tier
          if (Number.isFinite(Number(result.threshold))) extra.threshold = Number(result.threshold)
        }
        return failure(result?.code ?? 'RUN_FAILED', result?.message ?? '笔记流水线没有完成', extra)
      }
      if (result.mode === 'brief') {
        return {
          ok: true,
          source: source.sourceId,
          mode: 'brief',
          brief: isPlainObject(result.brief) ? result.brief : {},
          ...(Array.isArray(result.warnings)
            ? { warnings: result.warnings.filter((row) => typeof row === 'string') }
            : {}),
        }
      }
      if (result.mode === 'skipped') {
        const notice = typeof result.notice === 'string' && result.notice
          ? result.notice
          : '本次判断未达到成文条件，未生成笔记；已记入本地“未收录”记录。'
        return {
          ok: true,
          source: source.sourceId,
          mode: 'skipped',
          created: false,
          demo: false,
          ...(isPlainObject(result.assessment) ? { assessment: result.assessment } : {}),
          ...(isPlainObject(result.reason) ? { reason: result.reason } : {}),
          ...(Number.isFinite(Number(result.threshold)) ? { threshold: Number(result.threshold) } : {}),
          ...(typeof result.tier === 'string' ? { tier: result.tier } : {}),
          ...(typeof result.provider === 'string' ? { provider: result.provider } : {}),
          ...(typeof result.model === 'string' ? { model: result.model } : {}),
          ...(isPlainObject(result.research) ? { research: result.research } : {}),
          notice,
          ...(Array.isArray(result.warnings)
            ? { warnings: result.warnings.filter((row) => typeof row === 'string') }
            : {}),
        }
      }
      const value = {
        ok: true,
        source: source.sourceId,
        mode: typeof result.mode === 'string' ? result.mode : orchestrator.mode,
        ...(result.created === true ? { created: true } : {}),
        demo: result.demo === true,
        noteId: typeof result.noteId === 'string' ? result.noteId : '',
        notePath: typeof result.notePath === 'string' ? result.notePath : '',
        card: isPlainObject(result.card) ? result.card : {},
        pending: Array.isArray(result.pending) ? result.pending : [],
      }
      if (isPlainObject(result.quality)) value.quality = result.quality
      if (isPlainObject(result.secondSource)) value.secondSource = result.secondSource
      if (typeof result.titleSource === 'string' && result.titleSource) {
        value.titleSource = result.titleSource
      }
      if (typeof result.overview === 'string' && result.overview) {
        value.overview = result.overview
      }
      if (typeof result.templateId === 'string' && result.templateId) {
        value.templateId = result.templateId
      } else if (typeof result.note?.templateId === 'string' && result.note.templateId) {
        value.templateId = result.note.templateId
      }
      if (typeof result.templateVersion === 'string' && result.templateVersion) {
        value.templateVersion = result.templateVersion
      }
      if (isPlainObject(result.snapshot)) value.snapshot = result.snapshot
      if (Array.isArray(result.snapshotErrors)) {
        value.snapshotErrors = result.snapshotErrors.filter((row) => typeof row === 'string')
      }
      if (typeof result.warning === 'string' && result.warning) value.warning = result.warning
      if (Array.isArray(result.warnings)) {
        value.warnings = result.warnings.filter((row) => typeof row === 'string')
      }
      if (typeof result.transcriptSource === 'string' && result.transcriptSource) {
        value.transcriptSource = result.transcriptSource
      }
      if (Array.isArray(result.transcriptAttempts)) {
        value.transcriptAttempts = result.transcriptAttempts
      }
      if (isPlainObject(result.assessment)) value.assessment = result.assessment
      if (isPlainObject(result.synthesis)) value.synthesis = result.synthesis
      if (isPlainObject(result.research)) value.research = result.research
      if (typeof result.provider === 'string' && result.provider) value.provider = result.provider
      if (typeof result.model === 'string' && result.model) value.model = result.model
      if (typeof result.notice === 'string' && result.notice) value.notice = result.notice
      return value
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'TOOL_EXCEPTION',
        messageOf(cause),
      )
    }
  }

  async function executeKbSearch(args) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) {
      return failure('QUERY_REQUIRED', 'bili_notes.kb_search 需要一个检索词。')
    }
    let limit = 10
    if (args?.limit !== undefined) {
      if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) {
        return failure('INVALID_LIMIT', 'limit 必须是 1 到 50 之间的整数。')
      }
      limit = args.limit
    }
    try {
      const result = orchestrator.kbSearch(query, { limit })
      if (!isPlainObject(result) || result.ok === false) {
        return failure(result?.code ?? 'KB_SEARCH_FAILED', result?.message ?? '知识库检索失败')
      }
      return {
        ok: true,
        source: source.sourceId,
        query: typeof result.query === 'string' ? result.query : query,
        hits: Array.isArray(result.hits) ? result.hits : [],
      }
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'KB_SEARCH_FAILED',
        messageOf(cause),
      )
    }
  }

  async function executeTranscriptLookup(args = {}) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    if (args?.noteId !== undefined && args.noteId !== null && typeof args.noteId !== 'string') {
      return failure('INVALID_NOTE_ID', 'noteId 必须是字符串。')
    }
    if (args?.bvid !== undefined && args.bvid !== null && typeof args.bvid !== 'string') {
      return failure('INVALID_BVID', 'bvid 必须是字符串。')
    }
    if (args?.keyword !== undefined && args.keyword !== null && typeof args.keyword !== 'string') {
      return failure('INVALID_KEYWORD', 'keyword 必须是字符串。')
    }
    for (const key of ['startSec', 'endSec']) {
      if (args?.[key] !== undefined && args[key] !== null && (typeof args[key] !== 'number' || !Number.isFinite(args[key]))) {
        return failure('INVALID_TIME_RANGE', `${key} 必须是数字秒数。`)
      }
    }
    for (const [key, min, max] of [['limit', 1, 50], ['context', 0, 3]]) {
      if (args?.[key] !== undefined && (!Number.isInteger(args[key]) || args[key] < min || args[key] > max)) {
        return failure(key === 'limit' ? 'INVALID_LIMIT' : 'INVALID_CONTEXT', `${key} 必须是 ${min} 到 ${max} 之间的整数。`)
      }
    }
    try {
      const result = lookupTranscript({
        store,
        paths: source.paths ?? toolPaths,
        noteId: typeof args?.noteId === 'string' ? args.noteId : undefined,
        bvid: typeof args?.bvid === 'string' ? args.bvid : undefined,
        p: args?.p,
        keyword: typeof args?.keyword === 'string' ? args.keyword : undefined,
        startSec: args?.startSec,
        endSec: args?.endSec,
        position: args?.position,
        limit: args?.limit,
        context: args?.context,
      })
      if (!result || result.ok === false) {
        const extra = {}
        if (result?.cause) extra.cause = result.cause
        return failure(result?.code ?? 'TRANSCRIPT_LOOKUP_FAILED', result?.message ?? '字幕原文查询失败', extra)
      }
      return { ok: true, source: source.sourceId, ...result }
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'TRANSCRIPT_LOOKUP_FAILED',
        messageOf(cause),
      )
    }
  }

  function requireWatch(watch) {
    if (!watch || typeof watch.getStatus !== 'function') {
      return failure('WATCH_UNAVAILABLE', '轮询服务未注入，无法读写收藏夹轮询规则。')
    }
    return null
  }

  function normalizeToolFolderIds(value) {
    if (value === undefined) return { ok: true, value: undefined }
    if (!Array.isArray(value) || value.length === 0) {
      return { ok: false, code: 'INVALID_FOLDER_IDS', message: 'folderIds 必须是非空数组。' }
    }
    const ids = []
    for (const item of value) {
      if (typeof item !== 'string' && typeof item !== 'number') {
        return { ok: false, code: 'INVALID_FOLDER_ID', message: '收藏夹 id 必须是数字 sourceId。' }
      }
      const text = String(item).trim()
      if (!/^(?:fav_)?[1-9]\d{0,19}$/.test(text)) {
        return { ok: false, code: 'INVALID_FOLDER_ID', message: `收藏夹 id 不合法：${text}` }
      }
      ids.push(text)
    }
    return { ok: true, value: ids }
  }

  function normalizeToolLimit(value, { max = WATCH_MAX_PER_RUN } = {}) {
    if (value === undefined) return { ok: true, value: undefined }
    if (!Number.isInteger(value) || value < 1 || value > max) {
      return {
        ok: false,
        code: 'INVALID_LIMIT',
        message: `limit 必须是 1 到 ${max} 之间的整数。`,
      }
    }
    return { ok: true, value }
  }

  function enrichWatchResult(result) {
    if (!isPlainObject(result)) return result
    const noted = Array.isArray(result.noted) ? result.noted : []
    const templatesUsed = []
    const snapshotErrors = []
    const addUnique = (list, value) => {
      if (typeof value === 'string' && value && !list.includes(value)) list.push(value)
    }
    const enrichedNoted = noted.map((row) => {
      if (!isPlainObject(row)) return row
      const noteId = typeof row.noteId === 'string' ? row.noteId : ''
      let note = null
      if (noteId && store && typeof store.getNote === 'function') {
        try {
          note = store.getNote(noteId)
        } catch {
          note = null
        }
      }
      const templateId =
        typeof note?.templateId === 'string' && note.templateId
          ? note.templateId
          : typeof row.templateId === 'string' && row.templateId
            ? row.templateId
            : null
      if (templateId) addUnique(templatesUsed, templateId)
      let summary = null
      try {
        summary =
          noteId && typeof orchestrator.getSnapshotSummary === 'function'
            ? orchestrator.getSnapshotSummary(noteId)
            : null
      } catch {
        summary = null
      }
      if (isPlainObject(summary)) {
        for (const warning of Array.isArray(summary.warnings) ? summary.warnings : []) {
          addUnique(snapshotErrors, warning)
        }
        if (summary.ok === false && typeof summary.code === 'string' && summary.code) {
          addUnique(snapshotErrors, summary.code)
        }
      } else if (note?.snapshot && isPlainObject(note.snapshot) && note.snapshot.videoBackup === 'failed') {
        addUnique(snapshotErrors, 'VIDEO_BACKUP_FAILED')
      }
      return {
        ...row,
        ...(templateId ? { templateId } : {}),
        ...(isPlainObject(summary) ? { snapshot: summary } : {}),
      }
    })
    return {
      ...result,
      ...(Array.isArray(result.noted) ? { noted: enrichedNoted } : {}),
      templatesUsed,
      snapshotErrors,
    }
  }

  async function executeFolders(args) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const unavailable = requireWatch(watch)
    if (unavailable) return unavailable
    if (args?.refresh !== undefined && typeof args.refresh !== 'boolean') {
      return failure('INVALID_REFRESH', 'refresh 必须是布尔值。')
    }
    try {
      const listing = await watch.listFolders({ refresh: args?.refresh === true })
      if (!isPlainObject(listing) || listing.ok === false) {
        return failure(listing?.code ?? 'WATCH_LIST_FAILED', listing?.message ?? '收藏夹读取失败')
      }
      const rows = Array.isArray(listing.folders) ? listing.folders : []
      const folders = rows.map((folder) => {
        if (!isPlainObject(folder)) return folder
        const sourceId = folder.sourceId ?? folder.folderId ?? null
        const id = typeof folder.collectionId === 'string' && folder.collectionId
          ? folder.collectionId
          : sourceId !== null && /^\d+$/.test(String(sourceId))
            ? 'fav_' + String(sourceId)
            : null
        let collection = null
        try {
          if (store && id && typeof store.getCollection === 'function') collection = store.getCollection(id)
        } catch (cause) {
          collection = null
        }
        const dirName = collection && collection.local && typeof collection.local.dirName === 'string' && collection.local.dirName
          ? collection.local.dirName
          : id
        return {
          ...folder,
          ...(id ? { collectionId: id } : {}),
          source: typeof folder.source === 'string' && folder.source ? folder.source : (collection?.source ?? 'bilibili'),
          dir: dirName ?? null,
          archived: Boolean(collection && collection.local && collection.local.archivedAt),
        }
      })
      const selectionRules = listing.rules && typeof listing.rules === 'object'
        ? listing.rules
        : watch.getRules()
      return {
        ok: true,
        source: source.sourceId,
        mode: listing.mode,
        rules: listing.rules,
        folders,
        selection: watchSelectionSummary(selectionRules, rows),
        refreshed: listing.refreshed === true,
        ...(listing.syncErrors ? { syncErrors: listing.syncErrors } : {}),
      }
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'WATCH_LIST_FAILED',
        messageOf(cause),
      )
    }
  }

  async function executeRule(args) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const unavailable = requireWatch(watch)
    if (unavailable) return unavailable
    const action = typeof args?.action === 'string' ? args.action.trim() : ''
    if (action !== 'get' && action !== 'preview' && action !== 'set') {
      return failure('INVALID_ACTION', "action 只接受 'get'、'preview' 或 'set'。")
    }
    try {
      if (action === 'get') {
        const rules = watch.getRules()
        const status = watch.getStatus()
        let selectionRows = Array.isArray(status && status.folders) ? status.folders : []
        if (!selectionRows.length && typeof watch.listFolders === 'function') {
          try {
            const listing = await watch.listFolders({ refresh: false })
            if (listing && listing.ok !== false && Array.isArray(listing.folders)) selectionRows = listing.folders
          } catch {
            // Status still carries the rules and any partial folder rows.
          }
        }
        const selection = isPlainObject(status && status.selection)
          ? status.selection
          : watchSelectionSummary(rules, selectionRows)
        return {
          ok: true,
          source: source.sourceId,
          rules,
          status,
          selection,
          templatesUsed: [],
          snapshotErrors: [],
        }
      }
      if (action === 'set') {
        if (!isPlainObject(args?.patch)) {
          return failure('INVALID_PATCH', 'set 需要 patch 对象。')
        }
        const result = watch.setRules(args.patch)
        if (!isPlainObject(result) || result.ok === false) {
          return failure(result?.code ?? 'RULES_WRITE_FAILED', result?.message ?? '规则保存失败')
        }
        if (result.foldersChanged === true && typeof refreshFolderWorkspaces === 'function') {
          try {
            await refreshFolderWorkspaces()
          } catch {
            // The rules are already persisted; status still reports the saved
            // selection even if the host workspace mirror could not refresh.
          }
        }
        const status = watch.getStatus()
        const selectionRows = Array.isArray(status && status.folders) ? status.folders : []
        const selection = isPlainObject(status && status.selection)
          ? status.selection
          : watchSelectionSummary(result.rules, selectionRows)
        return {
          ok: true,
          source: source.sourceId,
          rules: result.rules,
          status,
          selection,
          templatesUsed: [],
          snapshotErrors: [],
        }
      }
      const folderIds = normalizeToolFolderIds(args?.folderIds)
      if (!folderIds.ok) return failure(folderIds.code, folderIds.message)
      const limit = normalizeToolLimit(args?.limit)
      if (!limit.ok) return failure(limit.code, limit.message)
      if (args?.refresh !== undefined && typeof args.refresh !== 'boolean') {
        return failure('INVALID_REFRESH', 'refresh 必须是布尔值。')
      }
      if (args?.mode !== undefined && args.mode !== 'auto' && args.mode !== 'backfill') {
        return failure('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'。")
      }
      if (args?.manual !== undefined && typeof args.manual !== 'boolean') {
        return failure('INVALID_MANUAL', 'manual 必须是布尔值。')
      }
      const previewOptions = {
        ...(folderIds.value === undefined ? {} : { folderIds: folderIds.value }),
        ...(limit.value === undefined ? {} : { limit: limit.value }),
        refresh: args?.refresh === true,
        ...(args?.mode === undefined ? {} : { mode: args.mode }),
        ...(args?.manual === true ? { manual: true } : {}),
      }
      const result = await watch.preview(previewOptions)
      if (!isPlainObject(result) || result.ok === false) {
        return failure(result?.code ?? 'WATCH_PREVIEW_FAILED', result?.message ?? '预览失败')
      }
      const enriched = enrichWatchResult(result)
      return isPlainObject(enriched) ? { ...enriched, source: source.sourceId } : enriched
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'WATCH_RULE_FAILED',
        messageOf(cause),
      )
    }
  }

  async function executePoll(args) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const unavailable = requireWatch(watch)
    if (unavailable) return unavailable
    if (args?.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
      return failure('INVALID_DRY_RUN', 'dryRun 必须是布尔值。')
    }
    if (args?.refresh !== undefined && typeof args.refresh !== 'boolean') {
      return failure('INVALID_REFRESH', 'refresh 必须是布尔值。')
    }
    const mode = args?.mode === undefined ? 'auto' : args.mode
    if (mode !== 'auto' && mode !== 'backfill') {
      return failure('INVALID_MODE', "mode 只接受 'auto' 或 'backfill'。")
    }
    const folderIds = normalizeToolFolderIds(args?.folderIds)
    if (!folderIds.ok) return failure(folderIds.code, folderIds.message)
    const limit = normalizeToolLimit(args?.limit)
    if (!limit.ok) return failure(limit.code, limit.message)
    try {
      const result = await watch.runCycle({
        dryRun: args?.dryRun === true,
        mode,
        manual: true,
        ...(args?.refresh === true ? { refresh: true } : {}),
        ...(folderIds.value === undefined ? {} : { folderIds: folderIds.value }),
        ...(limit.value === undefined ? {} : { limit: limit.value }),
      })
      if (!isPlainObject(result) || result.ok === false) {
        return failure(result?.code ?? 'POLL_FAILED', result?.message ?? '轮询没有完成')
      }
      const enriched = enrichWatchResult(result)
      return isPlainObject(enriched) ? { ...enriched, source: source.sourceId } : enriched
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'POLL_FAILED',
        messageOf(cause),
      )
    }
  }

  async function executeStatus(args = {}) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    try {
      const base = orchestrator.status()
      const accountStatus = typeof account?.status === 'function' ? account.status() : null
      let report = null
      try {
        report = await depsProbe({ ctx, config, workspaceRoot })
      } catch (cause) {
        report = {
          ok: false,
          error: { code: 'DEPS_PROBE_FAILED', message: messageOf(cause) },
        }
      }
      const workspaceState = isPlainObject(state.workspace) ? state.workspace : {}
      const watchStatus =
        watch && typeof watch.getStatus === 'function' ? watch.getStatus() : null
      const value = {
        ok: true,
        source: source.sourceId,
        mode: typeof base?.mode === 'string' ? base.mode : 'live',
        demoFallback: base?.demoFallback === true,
        workspace: {
          path: workspaceRoot,
          title: typeof workspaceState.title === 'string' ? workspaceState.title : null,
          registered: workspaceState.registered === true,
          ...(workspaceState.error ? { error: workspaceState.error } : {}),
        },
        dataRoot: typeof base?.dataRoot === 'string' ? base.dataRoot : '',
        sourcesRoot: toolPaths.dataRoot,
        sourceRoot: source.root,
        layout: typeof toolPaths.layout === 'string' ? toolPaths.layout : 'v2',
        gates: isPlainObject(accountStatus?.gates) ? accountStatus.gates : {},
        actions: Array.isArray(accountStatus?.actions) ? accountStatus.actions : [],
        supportedActions: Array.isArray(accountStatus?.supportedActions)
          ? accountStatus.supportedActions
          : [],
        transportConfigured: accountStatus?.transportConfigured === true,
        lastTask: base?.lastTask ?? null,
        deps: isPlainObject(report?.deps) ? report.deps : {},
        missing: Array.isArray(report?.missing) ? report.missing : [],
        http: typeof state.http === 'string' ? state.http : 'unknown',
        scopeUnverified: state.scopeUnverified === true,
        scope: {
          verified: state.scopeUnverified !== true,
          mode: typeof state.scopeMode === 'string' ? state.scopeMode : 'unknown',
          ...(typeof state.scopeReason === 'string' && state.scopeReason
            ? { reason: state.scopeReason }
            : {}),
          scopedTools: [...SCOPED_TOOL_NAMES],
          globalTools: [...GLOBAL_TOOL_NAMES],
        },
        watch: watchStatus,
        snapshots: base?.snapshots ?? null,
        templates: Array.isArray(base?.templates) ? base.templates : [],
        settings: isPlainObject(base?.settings) ? base.settings : null,
        checkedAt: typeof report?.checkedAt === 'string' ? report.checkedAt : new Date().toISOString(),
      }
      if (report && report.ok === false && report.error) value.error = report.error
      return value
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'STATUS_FAILED',
        messageOf(cause),
      )
    }
  }

  /**
   * Row counts for one source. Only the source this runtime is resolved to has
   * a live store; every other row is reported as `counted:false` with zeros
   * instead of borrowing another source's numbers.
   */
  function sourceCountsFor(sourceId, available) {
    if (!available) return { noteCount: 0, collectionCount: 0, pendingCount: 0, counted: false }
    if (sourceId !== (typeof toolPaths.sourceId === 'string' ? toolPaths.sourceId : 'bilibili')) {
      return { noteCount: 0, collectionCount: 0, pendingCount: 0, counted: false }
    }
    try {
      const notes = store && typeof store.listNotes === 'function' ? store.listNotes() : []
      const collections =
        store && typeof store.listCollections === 'function' ? store.listCollections() : []
      const noteRows = Array.isArray(notes) ? notes : []
      return {
        noteCount: noteRows.length,
        collectionCount: Array.isArray(collections) ? collections.length : 0,
        pendingCount: noteRows.reduce(
          (sum, row) => sum + (Number.isInteger(row?.pendingCount) ? row.pendingCount : 0),
          0,
        ),
        counted: true,
      }
    } catch (cause) {
      return {
        noteCount: 0,
        collectionCount: 0,
        pendingCount: 0,
        counted: false,
        countError: messageOf(cause),
      }
    }
  }

  /**
   * `knowledge.sources` (M5): list every registered source with its folder,
   * entry id and read-only counts. Read-only and network-free by construction.
   */
  function executeSources() {
    try {
      const sources = listSources().map((definition) => {
        const entry = isPlainObject(toolPaths.sourcesRegistry)
          ? toolPaths.sourcesRegistry[definition.id]
          : null
        const root = entry && typeof entry.root === 'string' && entry.root ? entry.root : null
        const available = definition.available === true && Boolean(root)
        return {
          id: definition.id,
          name: definition.title,
          dir: definition.dir,
          entry: definition.entry,
          aliases: [...definition.aliases],
          idPrefix: definition.idPrefix,
          kind: definition.kind,
          available,
          root,
          ...sourceCountsFor(definition.id, available),
        }
      })
      return {
        ok: true,
        dataRoot: toolPaths.dataRoot,
        layout: typeof toolPaths.layout === 'string' ? toolPaths.layout : 'v2',
        sources,
      }
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'SOURCES_FAILED',
        messageOf(cause),
      )
    }
  }

  /** Uniform failure shape for the three agent-content tools. */
  function agentFailure(action, result, fallbackCode) {
    const code = typeof result?.code === 'string' && result.code ? result.code : fallbackCode
    const message = typeof result?.message === 'string' && result.message ? result.message : '操作失败'
    return {
      ok: false,
      action,
      code,
      message,
      error: { code, message },
      ...(result?.diff ? { diff: result.diff } : {}),
      ...(Object.prototype.hasOwnProperty.call(result ?? {}, 'currentVersion')
        ? { currentVersion: result.currentVersion ?? null }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(result ?? {}, 'reason')
        ? { reason: result.reason }
        : {}),
    }
  }

  function skillRuntimeState() {
    const runtime = isPlainObject(options.skillRuntime) ? options.skillRuntime : {}
    return {
      mode: typeof runtime.mode === 'string' ? runtime.mode : 'unknown',
      requiresReload: runtime.requiresReload === true,
    }
  }

  /** Best-effort candidate refresh: never claim a refresh that did not happen. */
  function notifySkillRefresh() {
    const runtime = isPlainObject(options.skillRuntime) ? options.skillRuntime : {}
    if (typeof runtime.refresh !== 'function') return 'unsupported'
    try {
      const result = runtime.refresh()
      return typeof result === 'string' && result ? result : (result === false ? 'unsupported' : 'notified')
    } catch {
      return 'unsupported'
    }
  }

  function executeConventions(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'get'
    if (action !== 'get' && action !== 'set') {
      return failure('INVALID_ACTION', "action 只接受 'get' 或 'set'。")
    }
    const runtime = skillRuntimeState()
    const effective = runtime.mode === 'provider' || runtime.mode === 'register-fallback' ? 'runtime-skill' : 'unavailable'
    try {
      if (action === 'get') {
        const result = readConventions(toolPaths)
        if (!result.ok) return agentFailure(action, result, 'CONVENTION_READ_FAILED')
        return {
          ok: true,
          action,
          exists: result.exists,
          content: result.content,
          version: result.version,
          file: result.file,
          effective,
          requiresReload: runtime.requiresReload,
        }
      }
      if (args.content !== undefined && typeof args.content !== 'string') {
        return agentFailure(action, { code: 'CONVENTION_INVALID_CONTENT', message: 'content 必须是字符串' })
      }
      if (args.baseVersion !== undefined && args.baseVersion !== null && typeof args.baseVersion !== 'string') {
        return agentFailure(action, { code: 'CONVENTION_INVALID_CONTENT', message: 'baseVersion 必须是字符串' })
      }
      const result = writeConventions(toolPaths, {
        content: args.content,
        baseVersion: args.baseVersion,
        confirm: args.confirm === true,
        now: resolveNowIso(),
      })
      if (!result.ok) return agentFailure(action, result, 'CONVENTION_WRITE_FAILED')
      // Provider hosts compose conventions at get(); a failed invalidate (or a
      // register() fallback) honestly reports requiresReload instead of
      // claiming the change took effect right now.
      const refresh = runtime.mode === 'provider' ? notifySkillRefresh() : 'unsupported'
      return {
        ok: true,
        action,
        version: result.version,
        file: result.file,
        historyFile: result.historyFile ?? null,
        effective,
        refresh,
        requiresReload: runtime.requiresReload || refresh !== 'notified',
      }
    } catch (cause) {
      return agentFailure(action, { code: typeof cause?.code === 'string' ? cause.code : 'CONVENTION_WRITE_FAILED', message: messageOf(cause) })
    }
  }

  function executeSkills(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'list'
    if (!['list', 'read', 'write', 'delete'].includes(action)) {
      return failure('INVALID_ACTION', "action 只接受 'list'、'read'、'write' 或 'delete'。")
    }
    const runtime = skillRuntimeState()
    try {
      if (action === 'list') {
        return {
          ok: true,
          action,
          skills: listSkillCandidates(toolPaths),
          requiresReload: runtime.requiresReload,
        }
      }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) return agentFailure(action, { code: 'SKILL_INVALID_ID', message: '需要合法 skill id' })
      if (action === 'read') {
        const result = readSkill(toolPaths, id)
        if (!result.ok) return agentFailure(action, result, 'SKILL_WRITE_FAILED')
        return {
          ok: true,
          action,
          id,
          skill: result.document,
          content: result.content,
          version: result.version,
          file: result.file,
        }
      }
      if (action === 'write') {
        if (args.content !== undefined && typeof args.content !== 'string') {
          return agentFailure(action, { code: 'SKILL_INVALID_CONTENT', message: 'content 必须是字符串' })
        }
        if (args.baseVersion !== undefined && args.baseVersion !== null && typeof args.baseVersion !== 'string') {
          return agentFailure(action, { code: 'SKILL_INVALID_CONTENT', message: 'baseVersion 必须是字符串' })
        }
        const result = writeSkill(toolPaths, {
          id,
          content: args.content,
          baseVersion: args.baseVersion,
          confirm: args.confirm === true,
          now: resolveNowIso(),
        })
        if (!result.ok) return agentFailure(action, result, 'SKILL_WRITE_FAILED')
        const refresh = notifySkillRefresh()
        return {
          ok: true,
          action,
          id,
          version: result.version,
          file: result.file,
          historyFile: result.historyFile ?? null,
          refresh,
          requiresReload: runtime.requiresReload || refresh !== 'notified',
        }
      }
      const result = deleteSkill(toolPaths, {
        id,
        confirm: args.confirm === true,
        now: resolveNowIso(),
      })
      if (!result.ok) return agentFailure(action, result, 'SKILL_DELETE_FAILED')
      const refresh = notifySkillRefresh()
      return {
        ok: true,
        action,
        id,
        historyFile: result.historyFile ?? null,
        refresh,
        requiresReload: runtime.requiresReload || refresh !== 'notified',
      }
    } catch (cause) {
      return agentFailure(action, { code: typeof cause?.code === 'string' ? cause.code : 'SKILL_WRITE_FAILED', message: messageOf(cause) })
    }
  }

  function executeCatalog(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'list'
    if (action !== 'list' && action !== 'read') {
      return failure('INVALID_ACTION', "action 只接受 'list' 或 'read'。")
    }
    try {
      if (action === 'list') {
        return { ok: true, action, ...describeCatalog() }
      }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) return agentFailure(action, { code: 'CATALOG_ENTRY_NOT_FOUND', message: 'read 需要 id' })
      const result = getCatalogEntry(id)
      if (!result.ok) return agentFailure(action, result, 'CATALOG_ENTRY_NOT_FOUND')
      return { ok: true, action, id, entry: result.entry, content: result.content }
    } catch (cause) {
      return agentFailure(action, { code: typeof cause?.code === 'string' ? cause.code : 'CATALOG_READ_FAILED', message: messageOf(cause) })
    }
  }

  const definitions = [
    {
      name: 'bili_notes.run',
      description:
        '把一句中文请求（例如「关于辣子鸡的教程」）跑成一篇可校勘的 B站笔记。' +
        '【重要】默认“成文前先判断”和“多信源”都开启（默认阈值 60 分、多信源 basic）。任一开关打开时直接调用 run({request})，由服务端后台按设置页配置的评估/写作模型、思考强度与提示词按档位取证、判断是否值得并写作；未单独配置时跟随宿主当前模型，写作默认思考强度 low。不要先 brief，也不要传 title/overview/claims/templateData（会被 EDITORIAL_CALLER_CONTENT_REJECTED 拒绝），templateId 可作模板建议。阈值可在设置页手动调整，以本次返回的 threshold 为准。web 档由模型自带网络搜索（提示词注入），模型返回的 external 引用标 provenance:"ai" 且只是模型报告、未逐页核验；插件不调用宿主 web.search/fetchPage，没有合法外部引用会以 EDITORIAL_WEB_SOURCES_MISSING 失败。若返回 mode:"skipped"、created:false、assessment、notice，说明评分低于当前阈值或材料不足，没有生成笔记/快照/原片：必须把 notice 中的分数、当前阈值、差值、理由、提供方/模型/档位与零落盘说明告诉用户，不要当成功成文，也不要自行补写。模型、引文校验或联网档无来源失败返回 ok:false（通常可重试）并带 notice/errors，不是“不值得”，也没有写负面缓存；把具体错误告诉用户。' +
        '【仅当两个新开关都关闭时】仍是旧两步：先 run({request, brief:true}) 只读取字幕原文与候选要点（不写笔记、不抓快照、不写任务日志），再 run({request, title?, overview?, claims?, templateId?, templateData?}) 写作。' +
        'title 4–60 字、overview ≤240 字，均不得含时间码/URL/BV；claims 至少 3 条、按内容写足（不设硬上限，安全上限 200 条），每条 {text, quote}，quote 必须是字幕原文，任一条对不上/重复/不纯会整批回退到确定性要点并给 warnings（WRITING_FALLBACK）；标题不合法 TITLE_REJECTED、导语不合法 OVERVIEW_REJECTED。' +
        '可先调用 bili_notes.templates({action:"list"|"read"}) 查看可用模板，再传 templateId 与 templateData；不传或校验失败会回退（TEMPLATE_FALLBACK），高风险要点没有第二来源仍保留为待核。' +
        '生成成功后会在后台抓网页存档快照并尝试备份原片（清晰度受设置控制，失败只记入 snapshot/warnings，不影响笔记；本地单次内嵌播放上限 64 MB，1080p/2160p 长视频可能只保存、不内嵌，要在线看请把清晰度设为 480p 后重新抓取）。' +
        '返回 noteId、notePath、card、pending、quality、titleSource、templateId、snapshot 摘要、warnings 与 snapshotErrors；brief:true 返回 mode:"brief" 与 brief（video/candidates/transcript）；失败时返回 {ok:false,error}。',
      parameters: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: '一句中文请求，包含要整理成笔记的视频主题或 BV 号。',
          },
          brief: {
            type: 'boolean',
            description: '仅两新开关都关闭时有效：true 时只读取视频信息、字幕原文与候选要点，不写笔记、不抓快照。开关打开时传 brief 会返回 BRIEF_DISABLED_IN_EDITORIAL_MODE。',
          },
          title: {
            type: 'string',
            description: '可选：模型拟定的笔记标题（4–60 字，不含时间码/URL/BV；不合法会被忽略并给 TITLE_REJECTED）。',
          },
          overview: {
            type: 'string',
            description: '可选：模型拟定的导语（≤240 字，不含时间码/URL/BV；不合法会被忽略并给 OVERVIEW_REJECTED）。',
          },
          claims: {
            type: 'array',
            minItems: 3,
            maxItems: 200,
            description: '可选：至少 3 条模型写的要点，按内容需要写足（安全上限 200 条），每条 {text, quote}；text 为 6–90 字自己的话，quote 必须是字幕原文。做法型等详细笔记可为每个步骤写一条；任一条不合法会整批回退到确定性要点并给 WRITING_FALLBACK。',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                quote: { type: 'string' },
              },
              required: ['text', 'quote'],
              additionalProperties: false,
            },
          },
          templateId: {
            type: 'string',
            description: '可选：模板 id（先用 bili_notes.templates({action:"list"}) 查看）。',
          },
          templateData: {
            type: 'object',
            additionalProperties: true,
            description: '可选：符合该模板字段的 templateData；claimId 必须指向真实 claim。',
          },
          source: sourceParameter,
        },
        required: ['request'],
        additionalProperties: false,
      },
      output: { schema: runOutputSchema, render: renderJson },
      execute: executeRun,
    },
    {
      name: 'bili_notes.kb_search',
      description:
        '在已经落盘的 B站笔记知识库里检索，返回命中的笔记 id、标题、摘要片段和分数。只读，不联网。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词，例如「辣子鸡」「油温」。' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: '最多返回多少条命中，默认 10。',
          },
          source: sourceParameter,
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: { schema: kbSearchOutputSchema, render: renderJson },
      execute: executeKbSearch,
    },
    {
      name: 'bili_notes.transcript_lookup',
      description:
        '只读回查一条笔记/视频的字幕原文：可按 keyword（多个词用空格分隔，需全部命中）、startSec/endSec（秒，闭区间重叠）或 position=start/end 查询；返回带 start/end 的 segments、总行数、命中数、是否截断。' +
        '优先读随笔记保存的完整字幕侧车，其次读快照 subtitles.json；没有可用字幕时返回 TRANSCRIPT_NOT_AVAILABLE。用于核对原话与秒数（如“他第几分钟说冰糖放多少”）；不要用它替代整篇写作。不联网、不写盘。',
      parameters: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: '笔记 id；与 bvid 至少给一个。' },
          bvid: { type: 'string', description: '视频 BV 号；与 noteId 至少给一个。' },
          p: { type: 'integer', minimum: 1, description: '分 P 序号；仅在只给 bvid 且需要指定分 P 时使用。' },
          keyword: { type: 'string', description: '原话关键词；多个词用空格分隔，要求全部命中。' },
          startSec: { type: 'number', minimum: 0, description: '时间窗起点（秒）。' },
          endSec: { type: 'number', minimum: 0, description: '时间窗终点（秒）。' },
          position: { type: 'string', enum: ['start', 'end'], description: '没有关键词/时间窗时的快捷位置：前 30 行 / 后 30 行。' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回多少行，默认 20。' },
          context: { type: 'integer', minimum: 0, maximum: 3, description: '关键词命中行前后各带几行上下文，默认 1。' },
          source: sourceParameter,
        },
        additionalProperties: false,
      },
      output: { schema: transcriptLookupOutputSchema, render: renderJson },
      execute: executeTranscriptLookup,
    },
    {
      name: 'bili_notes.status',
      description:
        '查看 B站笔记工作区状态：依赖（yt-dlp、ffmpeg、ASR、web 等）、写闸、工作区路径、模式、工具作用域、上一次任务，以及 watch.selection（后端已保存的收藏夹勾选：已选/未选名单与计数）。' +
        '用户问是否勾选某收藏夹、轮询是否开启、写闸/授权状态时先用本工具取后端数据，不要用自动电脑操作或截图。不返回任何凭据。',
      guidance: {
        section: 'zhiku:workspace',
        order: 'DEPLOYMENT_PERSONA_PREFIX',
        text: WORKSPACE_GUIDANCE,
      },
      parameters: {
        type: 'object',
        properties: { source: sourceParameter },
        additionalProperties: false,
      },
      output: { schema: statusOutputSchema, render: renderJson },
      execute: executeStatus,
    },
    {
      name: 'bili_notes.folders',
      description:
        '列出本地已同步的 B站收藏夹，每项带 selected / autoNote 标出轮询勾选状态，并返回顶层 selection：已选 selected 与未选 unselected 的收藏夹名称、sourceId、fav_<id>、计数及 rules.updatedAt。' +
        '回答「用户勾选了哪些收藏夹」必须以此为准，不要用自动电脑操作、截图或页面 DOM。' +
        'refresh:true 会先只读同步一次收藏夹列表；不生成笔记、不写账号。',
      parameters: {
        type: 'object',
        properties: {
          refresh: {
            type: 'boolean',
            description: '是否先同步一次收藏夹列表，默认 false。',
          },
          source: sourceParameter,
        },
        additionalProperties: false,
      },
      output: { schema: watchOutputSchema, render: renderJson },
      execute: executeFolders,
    },
    {
      name: 'bili_notes.rule',
      description:
        '读取、预览或修改收藏夹轮询规则。get 返回当前规则、状态和 selection（已选 selected / 未选 unselected 收藏夹名单、计数、revision=rules.updatedAt）；设置页的勾选会自动保存到后端，这里读到的就是当前已保存的勾选，回答勾选问题不要用自动电脑操作或截图。preview 只计算将要做哪些视频，不生成笔记；' +
        'set 合并 patch 并保存，周期用 intervalMinutes 表示（0 关闭，1–4320 分钟开启），上限 99。改规则前应先预览；首次自动启用只记基线，不补历史。' +
        '默认所有收藏夹参与，只有显式 autoNote:false 才退出自动选择。preview 支持 mode=auto/backfill、manual:true（预览立即手动运行的计划，绕过勾选且不消费自动基线）与 refresh:true（先只读同步一次）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['get', 'preview', 'set'],
            description: 'get 读取、preview 预览、set 保存。',
          },
          patch: {
            type: 'object',
            additionalProperties: true,
            description: 'set 时提交的规则片段，例如 {"intervalMinutes":60,"maxPerRun":5}；周期为 0（关）或 1–4320 的整数分钟。',
          },
          folderIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'preview 时可只预览指定收藏夹（数字 sourceId）。',
          },
          refresh: {
            type: 'boolean',
            description:
              'preview 时为 true 会先定向同步 folderIds 指定的夹，未指定则全量刷新；默认 false 只读本地缓存。',
          },
          mode: {
            type: 'string',
            enum: ['auto', 'backfill'],
            description:
              'preview 时的计划模式：auto 按规则；backfill 对首次运行的收藏夹补做已有视频。',
          },
          manual: {
            type: 'boolean',
            description: 'preview 时可选：true 按「立即运行」的手动计划预览（所有收藏夹参与、不消费自动基线）；默认 false 显示自动轮询计划。',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: WATCH_MAX_PER_RUN,
            description: 'preview 时单轮最多预览多少条，默认取规则上限；单轮上限可设为 1–99。',
          },
          source: sourceParameter,
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: { schema: watchOutputSchema, render: renderJson },
      execute: executeRule,
    },
    {
      name: 'bili_notes.poll',
      description:
        '按当前规则手动跑一轮收藏夹轮询：默认处理所有收藏夹（显式 autoNote:false 也包含），传 folderIds 可只跑指定收藏夹；遵守单轮与单夹上限（1–99）。' +
        '手动运行不记录或消费自动轮询的基线，不改变下次自动运行时间。已有笔记、已做过和处于失败退避期的视频会跳过。返回本轮新增/跳过/失败清单。' +
        'dryRun:true 只预览计划，不生成笔记、不改状态；refresh:true 会先读一次收藏夹。',
      parameters: {
        type: 'object',
        properties: {
          dryRun: {
            type: 'boolean',
            description: '只算不做，默认 false。',
          },
          refresh: {
            type: 'boolean',
            description:
              '为 true 时本轮先读一次收藏夹再计划（dryRun 下也只读不写）；默认 false 只读本地缓存。',
          },
          folderIds: {
            type: 'array',
            items: { type: 'string' },
              description: '只跑指定收藏夹（数字 sourceId）；不传则手动处理所有收藏夹，不受自动笔记勾选限制。',
          },
          mode: {
            type: 'string',
            enum: ['auto', 'backfill'],
            description: "auto 按规则；backfill 对首次运行的收藏夹补做已有视频。",
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: WATCH_MAX_PER_RUN,
            description: '本轮最多生成几篇，默认取规则上限；上限为 1–99。',
          },
          source: sourceParameter,
        },
        additionalProperties: false,
      },
      output: { schema: watchOutputSchema, render: renderJson },
      execute: executePoll,
    },
    {
      name: 'bili_notes.templates',
      description:
        '读取、写入或删除笔记模板（templates/<id>.json 与 <id>.prompt.md），操作会写入数据根的 templates/ 目录，需人类确认。' +
        'action: list（默认）列出模板与引用数；read 读取模板与给模型的填写说明；write/save 保存模板（可带 prompt/baseVersion；' +
        'baseVersion 过期返回 TEMPLATE_STALE，校验失败返回 TEMPLATE_INVALID）；delete 需要 confirm:true，内置模板与仍被笔记引用的模板拒绝删除；' +
        'save_from_note 从某笔记的 templateId/templateData 反推模板字段草案（需要 sourceNoteId）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'read', 'write', 'save', 'delete', 'save_from_note'],
            description: '要执行的模板操作，默认 list。',
          },
          id: { type: 'string', description: '模板 id（小写 slug，例如 recipe 或自定义 my-recipe）；write/delete 需要。' },
          template: {
            type: 'object',
            additionalProperties: true,
            description: 'write/save 时的模板对象；save_from_note 时作为可选的 name/kind/when 覆盖草案。',
          },
          content: {
            type: 'string',
            description: 'write 时可直接给模板 JSON 字符串（与 template 二选一）。',
          },
          prompt: { type: 'string', description: 'write/save 时同时写入的填写说明（markdown）。' },
          baseVersion: {
            type: 'string',
            description: 'write/save 时的乐观锁版本；与当前版本不一致返回 TEMPLATE_STALE。',
          },
          sourceNoteId: { type: 'string', description: 'save_from_note 时作为草案来源的笔记 id。' },
          confirm: { type: 'boolean', description: 'delete 时必须显式给 true。' },
          source: sourceParameter,
        },
        additionalProperties: false,
      },
      output: { schema: templatesOutputSchema, render: renderJson },
      execute: executeTemplates,
    },
    {
      name: 'bili_notes.conventions',
      description:
        '读写数据根 local/conventions.md 里的运行时约定（不是仓库根 AGENT.md）。' +
        'action:get 返回正文与内容版本；set 必须先把返回的 diff/内容读给用户确认再传 confirm:true，' +
        '可带 baseVersion 做乐观锁（过期返回 CONVENTION_STALE），覆盖前备份到 local/conventions.history/。' +
        '写入后按 effective/requiresReload 如实说明生效方式，不要求也不谎称 bundle 重载。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set'], description: '默认 get。' },
          content: { type: 'string', description: 'set 时的完整 markdown 正文（≤64 KiB，不含凭据）。' },
          baseVersion: { type: 'string', description: 'set 时的乐观锁版本，与 get 返回的 version 一致。' },
          confirm: { type: 'boolean', description: 'set 时必须显式 true，未确认时返回 diff 与 CONVENTION_CONFIRM_REQUIRED。' },
        },
        additionalProperties: false,
      },
      output: { schema: agentContentOutputSchema, render: renderJson },
      execute: executeConventions,
    },
    {
      name: 'bili_notes.skills',
      description:
        '读写数据根 skills/<id>/SKILL.md 里的用户生成技能（flat frontmatter: name/description/whenToUse + 正文）。' +
        'action:list 只返回轻量候选；read 取一条正文；write/delete 属于写操作，先把 diff/内容读给用户确认再传 confirm:true，' +
        '支持 baseVersion（过期返回 SKILL_STALE），覆盖/删除前备份到 skills/.history/；内置技能已退役；保留 id bili-notes 不可写不可删。' +
        '返回结果带 refresh 与 requiresReload，宿主不支持动态候选时必须如实说明需要重载。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'read', 'write', 'delete'], description: '默认 list。' },
          id: { type: 'string', description: '技能 id（小写短 slug），read/write/delete 需要。' },
          content: { type: 'string', description: 'write 时的完整 SKILL.md 文本（含 frontmatter）。' },
          baseVersion: { type: 'string', description: 'write 时的乐观锁版本。' },
          confirm: { type: 'boolean', description: 'write/delete 时必须显式 true。' },
        },
        additionalProperties: false,
      },
      output: { schema: agentContentOutputSchema, render: renderJson },
      execute: executeSkills,
    },
    {
      name: 'bili_notes.catalog',
      description:
        '按任务意图分组的数据根目录（读笔记/核对证据/配置轮询/账号写入与回滚/排障/归档清理）。' +
        'action:list 只返回候选（id、kind、path、description、whenToUse、entryAction、sizeHint、pagination、mutability、tags、group）；' +
        'read 传 id 才返回单条正文，不把全量内容塞进上下文。与用户技能共用两级加载思路。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'read'], description: '默认 list。' },
          id: { type: 'string', description: 'read 时的目录条目 id。' },
        },
        additionalProperties: false,
      },
      output: { schema: agentContentOutputSchema, render: renderJson },
      execute: executeCatalog,
    },
    {
      name: 'knowledge.sources',
      description:
        '列出知库里的全部来源（当前 bilibili 可用、xhs 只是占位）：每行带来源目录 dir、客户端条目 entry、别名、可用性，' +
        '以及该来源的笔记数、收藏夹数、待核数与根目录。只读，不联网、不写盘；不知道某条数据属于哪个来源时先看这里。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: { schema: sourcesOutputSchema, render: renderJson },
      execute: executeSources,
    },
  ]

  // Track every registration so the fail-closed path can remove and restore the
  // plugin tools. DSH 0.3 `register` takes one argument; the old `{ when }`
  // option was removed with the tool-registry-roots change.
  const disposers = []
  const activeRegistrations = new Map()
  function registerDefinition(definition) {
    const raw = ctx.tools.register(definition)
    const inner = typeof raw === 'function' ? raw : () => {}
    const entry = { active: true }
    const dispose = () => {
      if (!entry.active) return
      entry.active = false
      inner()
    }
    activeRegistrations.set(definition.name, dispose)
    disposers.push(dispose)
    return dispose
  }
  function suspendScopedTools() {
    let removed = false
    for (const name of SCOPED_TOOL_NAMES) {
      const dispose = activeRegistrations.get(name)
      if (!dispose) continue
      activeRegistrations.delete(name)
      try {
        dispose()
      } catch {
        // The registry may already be unwinding; the tool is gone either way.
      }
      removed = true
    }
    return removed
  }
  function resumeScopedTools() {
    let restored = false
    for (const definition of definitions) {
      if (!SCOPED_TOOL_NAMES.includes(definition.name)) continue
      if (activeRegistrations.has(definition.name)) continue
      try {
        registerDefinition(definition)
        restored = true
      } catch (cause) {
        state.scopeUnverified = true
        try {
          ctx.logger?.warn?.(
            `dsh-zhiku: could not restore scoped tool ${definition.name} (${messageOf(cause)})`,
          )
        } catch {
          // logging is best effort
        }
      }
    }
    return restored
  }
  for (const definition of definitions) registerDefinition(definition)

  const scope = applyAgentToolScope(ctx, {
    workspaceRoot,
    state,
    logger: ctx.logger ?? null,
    suspendScopedTools,
    resumeScopedTools,
  })
  // The per-Agent restriction disposers and the `agent/created` listener must
  // go away with the plugin, not stay on live Agents after a reload. Register
  // their teardown as a context effect; tiny test contexts may not expose one.
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(
        () => () => {
          scope.dispose()
        },
        'dsh-zhiku: tool scope',
      )
    } catch {
      // effect registration is optional in tiny test contexts
    }
  }

  return {
    names: [...TOOL_NAMES],
    disposers,
    definitions,
    applyAgentToolScope: scope.apply,
    dispose: () => scope.dispose(),
  }
}

export { TOOL_NAMES }
