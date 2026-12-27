/**
 * dsh-zhiku model-facing tools.
 *
 * Fifteen tools are exposed, all only inside the 知库 workspace: note making and
 * lookup (`run`, `poll`, `kb_search`, `transcript_lookup`), status and catalog
 * (`status`, `folders`, `catalog`, `knowledge.sources`), polling rules (`rule`)
 * editable workspace material (`templates`, `conventions`, `skills`), settings
 * (`settings`), permission-gated account operations (`account`), and library
 * maintenance (`library`). Account
 * writes still require the human-enabled grant and pass the same gates,
 * throttling, journal and read-back as the settings panel.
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

import fs from 'node:fs'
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
import { summarizeWatchSkips, watchSelectionSummary, WATCH_MAX_PER_RUN } from './watch.js'
import { computeBatchPlan } from './job-queue.js'
import { WRITE_ACTIONS } from './gates.js'
import { editorialRuntimeInfo } from './editorial.js'
import { applySettingsPatch } from './settings-patch.js'
import {
  MODEL_POLICY_USER_ONLY,
  editorialModelPolicyDigest,
  protectedModelPolicyFields,
  recordModelPolicyEvent,
  semanticConfirmationVerdict,
} from './model-policy.js'

// A single agent poll call is bounded so it returns before the caller's PTC
// deadline AND stays below the host's ~5-minute (300s) prompt-cache TTL lower
// bound (F1): default 180s (3 min) instead of 8 min so cacheRead hits survive
// between poll steps. Large batches use start_batch + short get_progress.
export const AGENT_POLL_BUDGET_DEFAULT_MS = 3 * 60 * 1000
const AGENT_POLL_BUDGET_MIN_MS = 1000
const AGENT_POLL_BUDGET_MAX_MS = 24 * 60 * 60 * 1000

const TOOL_NAMES = Object.freeze([
  'bili_notes.run',
  'bili_notes.kb_search',
  'bili_notes.transcript_lookup',
  'bili_notes.status',
  'bili_notes.folders',
  'bili_notes.rule',
  'bili_notes.poll',
  'bili_notes.settings',
  'bili_notes.account',
  'bili_notes.library',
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
  'bili_notes.settings',
  'bili_notes.account',
  'bili_notes.library',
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
  '在本工作区，插件的一切功能都通过下列插件工具在对话内完成（它们只在本工作区对你可见）。不论查询、任务、设置还是排障，都不得使用自动电脑操作/CUA、桌面自动化、截图、页面 DOM 或模拟键鼠去打开知库设置页或插件界面：',
  '- `bili_notes.status`：先看工作区状态（默认轻量心跳：依赖概要、写闸、`watch.selection` 已选/未选收藏夹名单与计数、快照 totals 汇总；传 `diagnostic:true` 才展开快照明细与完整 watch folders/rules）；`bili_notes.catalog` 与 `knowledge.sources`：查任务目录、来源与数量。',
  '- `bili_notes.run`：把一句中文请求跑成有取证、可校勘的 B站笔记；默认是显式运行会穿透 included 缓存重做，`watch`/`poll` 自动轮询命中同指纹有效笔记才短路复用。实际使用的模型、思考强度、阈值和提示词以 `bili_notes.settings({action:"get",sections:["settings","editorial"]})` 返回的规范化配置与 `editorial.capabilities.stages` 为准，查宿主模型目录与各模型支持的推理等级用 `sections:["catalog"]`。若用户要整理、检查或去重收藏夹，`run` 只做只读检查并返回 `kind:"favorite_audit"` 的现状，不改线上；要真正整理，用 `bili_notes.library` 的 `organize_favorites` 先预览、再按用户确认执行。`bili_notes.poll`：默认 `action:"cycle"` 按当前规则手动跑一轮轮询（单次默认预算 3 分钟，低于缓存 TTL）；大批量用 `plan_batch` → `start_batch` 后台作业队列 + 短 `get_progress`/`advance_batch` 推进，不受收藏夹自动笔记勾选限制。',
  '- `bili_notes.folders`：查看已同步的收藏夹，每项带 `selected` / `autoNote`，顶层 `selection` 给出已选/未选名单；`bili_notes.rule`：读取、预览或修改收藏夹轮询规则，`action:"get"` 返回 `rules`、`status` 与 `selection`。设置页的勾选变更会立即保存到后端并同步侧边栏，不需要先点保存。',
  '- `bili_notes.settings`：`action:"get"` 默认回精简配置（`settings` 与 `editorial.settings`/`editorial.capabilities.stages` 可用状态与实际路由）；传 `sections:["catalog"]` 才在 `editorial.catalog.providers[].models[].reasoning.efforts` 给出宿主真实支持的提供方、模型、思考等级，传 `sections:["templates"]` 才回完整提示词模板文本。`action:"update"` 只可修改非模型策略白名单字段（reading、snapshot、collections、transcript、versions、visual、assessment.threshold 等）；`editorial.synthesis.tier` 与 `editorial.*.prompt` 属于改变成文语义的约束（R6 事故教训），修改前必须向用户说明影响并取得明确同意，再传顶层 `confirmSemanticChange:true` 与 `userIntent`（用户原话或摘要，≥6 字），否则返回 SEMANTIC_SETTINGS_CONFIRM_REQUIRED 不保存。模型路由、reasoningEffort、阶段启用开关（assessment/synthesis.enabled）、团队协作、备用开关/列表、重试/并发/调用预算（editorial.runtime）仅由用户在设置页管理；Agent 的 update 写入这些字段会被 MODEL_POLICY_USER_ONLY 拒绝。模型不可用、超时、额度不足时如实报告并等用户决定，不得改模型或改用其他模型；不存在“修复兼容错误”的自行改模型例外，备用模型默认关闭，也不会自动降低思考等级或切换。模型跟随宿主（provider/model 为 null）时两阶段都继承宿主当前选择的思考等级，保存的 reasoningEffort 在该路径被忽略（不会再强制 low）；只有自定义模型的显式推理等级才按目录校验，不支持会报错不降级。',
  '- `bili_notes.account`：账号运行时能力。`action:"status"` 看当前账号、写闸、授权状态与可用写动作；`accounts` 列出已保存账号（不含 Cookie）；`switch`/`logout`/`remove` 用于已保存账号的切换/退出/移除（`switch`/`remove` 需 mid，三者都必须 `confirm:true`，只在用户明确要求时调用，会改变登录状态并撤销写授权，绝不自行调用）；`action:"write"` 带 `write:{action:"fav-add"|"fav-remove"|"fav-move"|"folder-create"|"folder-rename"|"folder-delete"|"follow"|"unfollow"|"group-create"|"group-rename"|"group-delete"|"group-move"|"toview-add"|"toview-remove", object?|objects?, idempotencyKey?}`，在用户已开启授权时执行真实收藏夹/关注/稍后再看写入；`journal` 读写入日志与可回滚批次（可带 limit/cursor），`reconcile` 用 seq 或 operationId 只读核对未知结果，`rollback` 用 batchId 安全回滚，`relation_groups` 读关注分组。授权默认关闭、不设过期；一个账号的授权只在用户手动确认后开启，手动关闭、退出登录或切换账号立即撤销，短暂登录检查失败或重新登录同一账号不会自动恢复已撤销的授权。未授权时工具会按写闸拒绝：把真实状态告诉用户并请其本人在设置页开启一次，绝不可代点。完成任务后也不要自动关闭授权。',
  '- `bili_notes.library`：在对话内管理笔记与资料库运行：`list_notes`/`get_note`/`list_assessments`/`list_note_versions`/`list_note_trash`/`export_note`/`export_bundle`/`get_snapshot` 读取；`update_note_details`（带 baseRevision，先 get_note 取 revision）、`trash_note`/`restore_note_from_trash`/`purge_note_from_trash`、`restore_note_version`/`reapply_template`、`import_bundle`、`refresh_snapshot`/`prune_snapshots` 维护；`sync_favorites`/`favorite_duplicates`/`reconcile_collections`、`list_collections`/`get_collection`、`account_status`/`list_account_groups`/`list_account_local_assets`、`speech_status`/`speech_prepare`/`speech_cancel`/`speech_remove_model`、`organize_favorites`（先 `payload:{dryRun:true,...}` 预览；真正执行须 `payload.dryRun:false` + `planId` 且顶层 `confirm:true`）、`remove_account_local_assets`（永久删指定本地笔记/收藏夹，须 `confirm:true`）、`update_workspace_location`（移动整个数据根并改宿主插件配置，只按用户明确要求并 `confirm:true`）、`bootstrap`（Agent 侧默认返回精简只读状态 minimal:true，完整面板首屏由界面自行加载）。读取类传精简参数：`list_notes` 的 `payload.filter` 支持字符串 bvid（或关键词）或对象 `{bvid,query,collectionId,templateId}`，配 `payload.limit`（默认 50，上限 200）与 `payload.cursor`（上次返回的 `nextCursor` 原样回传）分页，`total`/`hasMore` 看全量规模；`get_note` 可带 `payload.fields`（`"meta"|"outline"|"claims"|"body"` 数组或单字符串）做轻量投影，`payload.fields` 未传时返回全文与 `revision`、`evidence_frame`（返回本地 `framePath`，用 `read_image` 查看；不要把图当 CUA 截图）、`video_ticket`（本地原片只读播放票据）等。它调用面板同一后端动作分发；`confirm:true` 只在用户明确同意破坏/恢复/导入/清理/移动后传；不要用它绕过权限或凭据。',
  '- `bili_notes.kb_search`：检索已落盘的笔记；`bili_notes.transcript_lookup`：按视频、关键词或时间段回查字幕原话与秒数。',
  '- `bili_notes.templates` / `bili_notes.conventions` / `bili_notes.skills`：查看或维护笔记模板、运行时约定与用户技能；写入前先按各工具说明向用户展示 diff 并取得确认。',
  '',
  '回答规则：当用户问「你能帮我做什么？」「这个工作区能做什么？」或询问知库能力时，先说明这里是知库、可管理 B站收藏夹并做证据笔记，再明确列出上述插件工具及用途（例如 `bili_notes.run`、`bili_notes.kb_search`、`bili_notes.transcript_lookup`、`bili_notes.folders`、`bili_notes.rule`、`bili_notes.settings`、`bili_notes.account`、`bili_notes.library` 等），不要只列通用编程、办公、联网或桌面能力。被问具体任务时，先根据本工作区现状调用合适工具，不要声称自己只有通用能力。',
  '',
  '全功能工具化硬规则（最高优先级）：本插件任何可在界面或后端执行的功能，都必须调用对应插件工具完成；包括查看设置与通过工具修改获准的非模型设置（阈值、快照、阅读、版本、视觉、同步间隔等；tier/提示词语义约束修改须先取得用户同意并带 confirmSemanticChange:true+userIntent，模型策略仅用户设置页可改）、轮询、收藏夹与关注写入、日志核对/回滚、重复收藏计划预览/应用、账号列表与会话管理、笔记的读取/编辑/回收站/版本/导出导入/快照清理/画面证据、工作区调位、语音模型准备与模板。严禁以「自动电脑操作」「CUA」「computer-use」「桌面自动化」「截图」「页面 DOM」「模拟点击」去进入、操作或排查知库设置页/插件页面，也不得用 shell/Node/Python 直读 `.credentials.yaml`、Cookie、Token 或 B站私有写接口，或直接改动插件数据根中的 local 状态/授权/闸门文件来绕过工具。授权开关（写授权/写闸与授权流程）、Cookie 导入/清除、二维码登录/轮询、语音 API key 写入/清除、模型路由/思考强度/阶段启用/团队协作/备用模型及调用预算策略是仅限本人操作的安全边界：需要时说明原因并请用户在设置页操作，不能伪人工代点。账号切换/退出/移除和移动整个工作区数据根只可按用户明确要求、先说明影响再带 confirm:true 调用，绝不能自行执行；除此之外不得把本可由工具完成的事推给用户。',
  '',
 '工具报错时的处理：先按错误码与返回内容调用 `bili_notes.status` / `bili_notes.settings` 等只读工具定位。若报 EDITORIAL_MODEL_UNAVAILABLE、模型不支持当前推理等级、EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED、超时、限流或额度不足：如实说明实际提供方/模型与原因，停止，不改用别的模型、不提高并发或预算、不改写模型策略。模型、思考强度、阶段启用开关、团队协作、备用模型和调用/重试预算只有用户能在设置页调整；等用户明确授权并修改后，再按新配置重试原任务。仅非模型策略的可安全修复配置可用 bili_notes.settings.update 做最小修改，并向用户说明改了什么。若是工具缺失、宿主未提供能力或权限未开，如实报告具体错误与缺少的能力，绝不改用 CUA/截图/键鼠、直连 API 或自行修改本地状态文件来“绕过”。',
  '省时省 token 的批量与上下文用法：每一步都会让宿主重读整段上下文，所以请在**同一次 run_code 程序内**集中调度，而不是每完成一条就结束一步。大批量（>20 条或跨夹）首选后台作业队列：先 `bili_notes.poll({action:"plan_batch"})` 看确定性计划，再 `start_batch`（立即返回 jobId 并后台推进，配幂等 idempotencyKey），随后在同一程序内循环 `get_progress`（默认 waitMs:20000 有进展即提前返回）或 `advance_batch`（单次 ≤120s）直到 status 进入 succeeded/failed/cancelled，最后用 `get_result` 分页取 failed 或必要条目——**单次阻塞务必远低于 5 分钟缓存 TTL**（不要再给 poll 设 30–60 分钟 maxDurationMs，否则缓存过期一步产生数百万未缓存 input）。小批量同步轮询用 `bili_notes.poll` 默认预算（3 分钟，低于缓存 TTL）推进并只读 skipped 按 reason 聚合汇总；逐条 `bili_notes.run` 也在同一个程序里循环并只汇总精简字段（bvid、ok、created、code、score）。**不要整片 `inspect` 大返回对象或对大 JSON 字符串 `slice` 拼接**（整片 inspect 会成为下一步上下文里的文本被反复重读）；工具已默认给分页、摘要或聚合结构，优先读 `total`/`hasMore`/`byReason` 等汇总字段，必须看明细时用 `filter`/`fields`/`sections`/`cursor` 精确取。失败按工具返回如实汇总，超时/熔断/不可用不要立刻换模型或 forceRetry，把失败清单交给用户决定。',
  '模型与会话锁定（A3）及 worker 纪律（A4）：长任务开始第一步先确认并锁定当前 model 与 reasoningEffort，运行中不切换模型或思考等级；模型不可用/限流/超时优先等待或如实报告用户，必须切换模型时由用户决定并尽量在上下文最小处切换。预计 <10 步就能完成的短任务**不要拆子代理 worker**（实测 2–5 步短 worker 的系统提示静态开销占比 84%–97%，纯属重复重读静态上下文）；确需多 worker 并行时把并发控制在宿主账号限流上限内，出现 429 先降并发并尊重退避，不要 1 秒后立即重试。',
 '状态查询硬规则：当用户问「我勾选了哪些收藏夹/文件夹」「自动轮询开了吗」「写闸/授权是什么状态」或其他插件状态时，必须先调用插件后端工具取数：首选 `bili_notes.status`（`watch.selection`）；收藏夹勾选再调用 `bili_notes.rule({action:"get"})` 或 `bili_notes.folders({})`。已保存的勾选只以这三个工具返回的 `watch.selection` / `selection` 为准（`selected`、`unselected` 与计数；`revision` 是 `rules.updatedAt`，`complete:false` 表示收藏夹行没读全、不要猜测），也可用 `bili_notes.folders` 的 `folders[].selected`，并在回答里点名已选与未选的收藏夹。注意：`bili_notes.poll` 或 `rule({action:"preview",manual:true})` 的 `folders[].selected` 只表示本轮手动计划范围（不受勾选限制），不能拿来判断用户勾选。严禁用「自动电脑操作」、桌面自动化、截图、页面 DOM 或模拟点击代替后端读取；截图只能看到像素，不能作为勾选、授权或插件状态的依据。查询勾选时不要调用 poll（会生成笔记）或 rule set。只有后端工具报错或不可用时，才如实说明读取失败和原因，绝不改用截图猜测。',
  '',
].join('\n'))

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const FAVORITE_ORGANIZE_REQUEST =
  /(?:整理|检查|清理|去重).{0,16}收藏夹|收藏夹.{0,16}(?:整理|重复|去重)/

const messageOf = (cause) =>
  cause instanceof Error ? cause.message : String(cause ?? 'unknown error')

// Render-layer parseable fallback budget (kept below the host's ~24,847-char
// spill threshold so tool/result never becomes head+tail non-JSON text). This is
// NOT an execute-side limit: list endpoints paginate with limit/cursor first and
// never throw an error code for being large.
const RENDER_PARSEABLE_BUDGET_CHARS = 20_000

const RENDER_HINT = '结果较大，已返回可解析摘要对象（truncated:true，计数见 summary.counts/nestedCounts，少量样例在 summary.previews）。请用 list_notes 的 payload.filter/limit/cursor、get_note 的 payload.fields 或 settings.get 的 sections 按需分页/投影，不要整片 inspect 或用 slice 拼接半截 JSON。'

function clipRenderKey(key, maxLen = 60) {
  const s = String(key)
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + '…'
}

function boundedCountEntries(pairs, maxEntries, keyLen) {
  const out = {}
  for (const [index, [k, v]] of pairs.slice(0, maxEntries).entries()) {
    let key = clipRenderKey(k, keyLen)
    if (Object.prototype.hasOwnProperty.call(out, key)) key = `${key}#${index}`
    out[key] = v
  }
  return out
}

function minimalRenderSummary(value, originalChars) {
  // Fixed keys ONLY (no dynamic input keys): mathematically < 2,000 chars for any input.
  const arrayLengths = isPlainObject(value)
    ? Object.entries(value).filter(([, v]) => Array.isArray(v)).slice(0, 15).map(([k, v], i) => `${clipRenderKey(k, 30)}#${i}=${v.length}`)
    : []
  return {
    ok: isPlainObject(value) ? value.ok !== false : true,
    truncated: true,
    originalChars: Number(originalChars) || 0,
    ...(Array.isArray(value) ? { arrayTotal: value.length } : {}),
    ...(arrayLengths.length ? { arraySummary: arrayLengths } : {}),
    hint: '返回体量过大，已收敛为最小可解析摘要。请使用分页（limit/cursor）、filter、fields 或 sections 参数分批读取。'.slice(0, 160),
  }
}

function buildNonObjectRenderSummary(value, originalChars) {
  return {
    ok: true,
    truncated: true,
    originalChars,
    kind: Array.isArray(value) ? 'array' : typeof value,
    ...(Array.isArray(value) ? { total: value.length } : {}),
    hint: '非对象大返回已摘要为可解析 JSON（total 为数组总条数）。请分批或缩小范围读取，避免整片输出。',
  }
}

function buildRenderSummaryObject(value, originalChars) {
  const scalars = {}
  const previews = {}
  const nestedCounts = {}
  const scalarKeys = Object.keys(value).slice(0, 15)
  for (const key of scalarKeys) {
    const v = value[key]
    if (v === null || typeof v === 'number' || typeof v === 'boolean') scalars[clipRenderKey(key, 30)] = v
    else if (typeof v === 'string') scalars[clipRenderKey(key, 30)] = v.length <= 100 ? v : v.slice(0, 100) + '…'
  }
  const arrayPairs = []
  for (const [key, v] of Object.entries(value).slice(0, 40)) {
    if (Array.isArray(v)) {
      arrayPairs.push([key, v])
      if (v.length > 0 && Object.keys(previews).length < 12) previews[clipRenderKey(key, 60)] = v.slice(0, 3)
    } else if (isPlainObject(v) && Object.keys(nestedCounts).length < 12) {
      const innerPairs = Object.entries(v).filter(([, iv]) => Array.isArray(iv)).slice(0, 8).map(([ik, iv]) => [ik, iv.length])
      if (innerPairs.length) nestedCounts[clipRenderKey(key, 40)] = boundedCountEntries(innerPairs, 8, 40)
    }
  }
  const counts = boundedCountEntries(arrayPairs.map(([k, arr]) => [k, arr.length]), 25, 60)
  const actionStr = typeof value.action === 'string' && value.action ? value.action.slice(0, 120) : null
  const make = (p, s, nc, c) => ({
    ok: value.ok !== false,
    ...(actionStr ? { action: actionStr } : {}),
    truncated: true,
    originalChars,
    summary: { scalars: s, counts: c, ...(Object.keys(nc).length ? { nestedCounts: nc } : {}), previews: p },
    hint: RENDER_HINT,
  })
  // Tier 1: previews + scalars + counts + nestedCounts (all key names clipped)
  let out = make(previews, scalars, nestedCounts, counts)
  if (JSON.stringify(out).length > RENDER_PARSEABLE_BUDGET_CHARS) {
    // Tier 2: drop nestedCounts and most previews
    out = make({}, Object.fromEntries(Object.entries(scalars).slice(0, 8)), {}, counts)
  }
  if (JSON.stringify(out).length > RENDER_PARSEABLE_BUDGET_CHARS) {
    // Tier 3: minimal bounded object
    return minimalRenderSummary(value, originalChars)
  }
  return out
}

function renderJson(_args, value) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
    if (text.length > RENDER_PARSEABLE_BUDGET_CHARS) {
      const summary = isPlainObject(value) ? buildRenderSummaryObject(value, text.length) : buildNonObjectRenderSummary(value, text.length)
      text = JSON.stringify(summary, null, 2)
      if (text.length > RENDER_PARSEABLE_BUDGET_CHARS) {
        text = JSON.stringify(minimalRenderSummary(value, text.length), null, 2)
      }
    }
  } catch (cause) {
    text = JSON.stringify({
      ok: false,
      error: { code: 'RENDER_FAILED', message: messageOf(cause) },
    })
  }
  return [{ type: 'text', text }]
}

function pageArraySlice(arr, offset, limit) {
  const list = Array.isArray(arr) ? arr : []
  const total = list.length
  const cursor = Math.min(Math.max(0, offset), total)
  const end = Math.min(cursor + limit, total)
  return {
    items: list.slice(cursor, end),
    total,
    limit,
    cursor: String(cursor),
    nextCursor: end < total ? String(end) : null,
    hasMore: end < total,
  }
}

function parseOffsetCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return { ok: true, offset: 0 }
  if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0) return { ok: true, offset: cursor }
  if (typeof cursor === 'string' && /^\d+$/.test(cursor.trim())) {
    const n = Number(cursor.trim())
    if (Number.isSafeInteger(n) && n >= 0) return { ok: true, offset: n }
  }
  return { ok: false, message: 'cursor 必须是非负整数偏移量字符串（或省略/空串表示第一页）。' }
}

function normalizeListNotesFilter(rawFilter) {
  if (rawFilter === undefined || rawFilter === null || rawFilter === '') return { ok: true, filter: {} }
  if (typeof rawFilter === 'string') {
    const str = rawFilter.trim()
    if (!str) return { ok: true, filter: {} }
    return { ok: true, filter: /^BV[0-9A-Za-z]{10}$/.test(str) ? { bvid: str } : { query: str } }
  }
  if (isPlainObject(rawFilter)) {
    const filter = { ...rawFilter }
    if (filter.bvid !== undefined && (typeof filter.bvid !== 'string' || !filter.bvid.trim())) {
      return { ok: false, message: 'filter.bvid 必须是非空字符串。' }
    }
    return { ok: true, filter }
  }
  return { ok: false, message: 'filter 必须是对象（如 {bvid:"BV..."} 或 {query:"关键词"}）或字符串 bvid/关键词。' }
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

const operationOutputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    operation: { type: 'string' },
    error: errorProperty,
  },
  required: ['ok'],
  additionalProperties: true,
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

// `bili_notes.poll` also serves F1 batch job actions whose `status` is a job
// status string ('running' | 'succeeded' | ...) and whose timestamps / `error`
// are nullable. Keep every legacy watchOutputSchema field for action:'cycle'.
const pollOutputSchema = {
  ...watchOutputSchema,
  properties: {
    ...watchOutputSchema.properties,
    action: { type: 'string' },
    status: {
      oneOf: [
        { type: 'object', additionalProperties: true },
        { type: 'string' },
      ],
    },
    jobStatus: { type: 'string' },
    startedAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    finishedAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
    error: {
      oneOf: [
        errorProperty,
        { type: 'null' },
      ],
    },
  },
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
    saveSettings = null,
    autoSync = null,
    editorialCtx = null,
    manageDispatch = null,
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
      let templateId = null
      if (Object.prototype.hasOwnProperty.call(row, 'templateId')) {
        // O(1) from the kb.json summary index once templateId is indexed there.
        templateId = typeof row.templateId === 'string' && row.templateId ? row.templateId : null
      } else {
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
        templateId = typeof note?.templateId === 'string' && note.templateId ? note.templateId : null
      }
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
        message: '只读检查完成，没有写入 B站账号。需要真正整理时，先用 bili_notes.library({action:"organize_favorites",payload:{dryRun:true,policy:"ask"|"keep-one"}}) 预览重复收藏与目标文件夹计划，向用户说明影响并取得明确同意后，用返回的 planId 传 payload:{dryRun:false,planId,...} 且顶层 confirm:true 执行；它复用账号写授权/写闸/串行队列/日志/读回/回滚。也可按计划用 bili_notes.account({action:"write",...}) 单项执行，并用 journal/rollback 核对与回退。未授权就如实告知，请用户本人开启，不要用 CUA 或直连 API。',
      }
    } catch (cause) {
      return failure(typeof cause?.code === 'string' ? cause.code : 'TOOL_EXCEPTION', messageOf(cause))
    }
  }

  async function executeRun(args, exec) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const request = typeof args?.request === 'string' ? args.request.trim() : ''
    if (!request) {
      return failure('REQUEST_REQUIRED', 'bili_notes.run 需要一句中文请求，例如「关于辣子鸡的教程」。')
    }
    if (FAVORITE_ORGANIZE_REQUEST.test(request)) {
      return executeFavoriteAudit(request)
    }
    for (const flag of ['forceRetry', 'forceRefresh', 'refresh', 'explicitRunRerun']) {
      if (args?.[flag] !== undefined && typeof args[flag] !== 'boolean') {
        return failure('INVALID_' + flag.replace(/([A-Z])/g, '_$1').toUpperCase(), flag + ' 必须是布尔值。')
      }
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
        ...(args?.forceRetry === true ? { forceRetry: true } : {}),
        ...(args?.forceRefresh === true ? { forceRefresh: true } : {}),
        ...(args?.refresh === true ? { refresh: true } : {}),
        explicitRunRerun: args?.explicitRunRerun !== false,
        ...(exec && exec.signal && typeof exec.signal === 'object' ? { signal: exec.signal } : {}),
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
          if (isPlainObject(result.modelAudit)) extra.modelAudit = result.modelAudit
          if (isPlainObject(result.modelPolicy)) extra.modelPolicy = result.modelPolicy
          if (isPlainObject(result.selfHeal)) extra.selfHeal = result.selfHeal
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
          ...(isPlainObject(result.modelAudit) ? { modelAudit: result.modelAudit } : {}),
          ...(isPlainObject(result.modelPolicy) ? { modelPolicy: result.modelPolicy } : {}),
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
        ...(result.cached === true ? { cached: true } : {}),
        ...(result.reusedExistingNote === true ? { reusedExistingNote: true } : {}),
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
      if (isPlainObject(result.modelAudit)) value.modelAudit = result.modelAudit
      if (isPlainObject(result.modelPolicy)) value.modelPolicy = result.modelPolicy
      if (isPlainObject(result.selfHeal)) value.selfHeal = result.selfHeal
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

  function normalizeToolDuration(value) {
    if (value === undefined) return { ok: true, value: undefined }
    if (!Number.isInteger(value) || value < AGENT_POLL_BUDGET_MIN_MS || value > AGENT_POLL_BUDGET_MAX_MS) {
      return {
        ok: false,
        code: 'INVALID_MAX_DURATION',
        message: `maxDurationMs 必须是 ${AGENT_POLL_BUDGET_MIN_MS} 到 ${AGENT_POLL_BUDGET_MAX_MS} 之间的整数。`,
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
    const kbSummaryById = new Map()
    if (noted.length && store && typeof store.listNotes === 'function') {
      try {
        for (const summary of store.listNotes()) {
          if (summary && typeof summary.id === 'string' && summary.id) kbSummaryById.set(summary.id, summary)
        }
      } catch { /* fall back to per-note reads for rows missing from kb */ }
    }
    const enrichedNoted = noted.map((row) => {
      if (!isPlainObject(row)) return row
      const noteId = typeof row.noteId === 'string' ? row.noteId : ''
      const kbSummary = noteId ? kbSummaryById.get(noteId) : null
      // Prefer kb summary templateId; only open the full note JSON when kb
      // predates templateId indexing or lacks this note.
      let note = null
      if (noteId && (!kbSummary || !Object.prototype.hasOwnProperty.call(kbSummary, 'templateId')) && store && typeof store.getNote === 'function') {
        try {
          note = store.getNote(noteId)
        } catch {
          note = null
        }
      }
      const templateId =
        typeof kbSummary?.templateId === 'string' && kbSummary.templateId
          ? kbSummary.templateId
          : typeof note?.templateId === 'string' && note.templateId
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

  // D7 cache for read-only paging of the LAST poll's skips. Paging must NEVER
  // re-run watch.runCycle (poll has real model-call side effects).
  let lastPollSkipsCache = null
  const POLL_SKIPS_CACHE_TTL_MS = 10 * 60 * 1000
  const MAX_POLL_CACHE_ITEMS = 10_000

  const POLL_BATCH_ACTIONS = Object.freeze([
    'plan_batch',
    'start_batch',
    'get_progress',
    'get_result',
    'cancel_batch',
    'advance_batch',
  ])
  const POLL_ACTIONS = Object.freeze(['cycle', ...POLL_BATCH_ACTIONS])
  const BATCH_TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled'])
  const BATCH_ITEM_STATUSES = new Set(['pending', 'running', 'done', 'failed', 'skipped', 'cancelled'])
  // Match project canonical rules (bili.js BVID_FULL_RE / contracts.js TEMPLATE_ID_RE).
  const ITEM_BVID_RE = /^BV[0-9A-Za-z]{10}$/
  const ITEM_TEMPLATE_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/

  async function executePollBatchAction(action, args, exec, source) {
    const queue = typeof orchestrator?.getBatchQueue === 'function'
      ? orchestrator.getBatchQueue({ watch })
      : null
    if (!queue) return failure('BATCH_QUEUE_UNAVAILABLE', '当前编排器不支持异步批量作业队列。')

    if (args?.forceRetry !== undefined && typeof args.forceRetry !== 'boolean') {
      return failure('INVALID_FORCE_RETRY', 'forceRetry 必须是布尔值')
    }
    if (args?.forceNew !== undefined && typeof args.forceNew !== 'boolean') {
      return failure('INVALID_FORCE_NEW', 'forceNew 必须是布尔值')
    }
    if (args?.manual !== undefined && typeof args.manual !== 'boolean') {
      return failure('INVALID_MANUAL', 'manual 必须是布尔值')
    }
    if (args?.idempotencyKey !== undefined && (typeof args.idempotencyKey !== 'string' || args.idempotencyKey.length > 200)) {
      return failure('INVALID_IDEMPOTENCY_KEY', 'idempotencyKey 必须是长度不超过 200 的字符串')
    }
    if (args?.batchLimit !== undefined && (!Number.isInteger(args.batchLimit) || args.batchLimit < 1 || args.batchLimit > 1000)) {
      return failure('INVALID_BATCH_LIMIT', 'batchLimit 必须是 1 到 1000 之间的整数')
    }
    if (args?.itemsLimit !== undefined && (!Number.isInteger(args.itemsLimit) || args.itemsLimit < 1 || args.itemsLimit > 200)) {
      return failure('INVALID_ITEMS_LIMIT', 'itemsLimit 必须是 1 到 200 之间的整数')
    }
    if (args?.concurrency !== undefined && (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > 4)) {
      return failure('INVALID_CONCURRENCY', '批量作业 concurrency 必须是 1 到 4 的整数')
    }

    // Crash-resumed jobs live on disk until the queue is initialized. Initialize
    // BEFORE any active-BV computation or item filtering so plan_batch and the
    // first start_batch after a restart see persisted in-flight jobs and their
    // BVID reservations (otherwise the same BV could be dispatched twice).
    if (typeof queue.init === 'function') await queue.init()

    const modelCallBudget = (() => {
      const raw = typeof orchestrator.getBatchModelCallBudget === 'function'
        ? orchestrator.getBatchModelCallBudget()
        : config?.editorial?.runtime?.maxModelCallsPerBatch
      return Number.isInteger(raw) ? Math.min(5000, Math.max(1, raw)) : 200
    })()

    const requireJobId = () => {
      if (typeof args?.jobId !== 'string' || !args.jobId.trim()) {
        return failure('INVALID_JOB_ID', `action:"${action}" 需要非空字符串 jobId。`)
      }
      return null
    }

    const computePlanNow = () => {
      if (typeof watch.getBatchPlanInputs !== 'function') {
        return { error: failure('BATCH_PLAN_INPUT_UNAVAILABLE', '当前 watch 服务不支持只读批量规划输入。') }
      }
      const folderIds = normalizeToolFolderIds(args?.folderIds)
      if (!folderIds.ok) return { error: failure(folderIds.code, folderIds.message) }
      const snapshot = watch.getBatchPlanInputs({ folderIds: folderIds.value ?? null })
      if (!snapshot?.ok) {
        return { error: failure(snapshot?.code ?? 'COLLECTIONS_READ_FAILED', snapshot?.message ?? '收藏夹读取失败') }
      }
      let notes = []
      try {
        notes = typeof store?.listNotes === 'function' ? store.listNotes() : []
      } catch {
        notes = []
      }
      const excludeBvids = typeof orchestrator.getActiveBatchBvids === 'function'
        ? orchestrator.getActiveBatchBvids()
        : []
      const plan = computeBatchPlan({
        folders: snapshot.folders,
        rules: snapshot.rules,
        notes,
        excludeBvids,
        forceRetry: args.forceRetry === true,
        manual: args.manual !== false,
        limit: Number.isInteger(args.batchLimit) ? args.batchLimit : null,
        now: now(),
      })
      let assessmentTotals = null
      try {
        const summary = orchestrator.listAssessments?.({ limit: 1 })
        if (isPlainObject(summary?.counts)) assessmentTotals = summary.counts
      } catch {
        assessmentTotals = null
      }
      return { plan, assessmentTotals }
    }

    if (action === 'plan_batch') {
      const planned = computePlanNow()
      if (planned.error) return planned.error
      const { plan, assessmentTotals } = planned
      // 0.16.1: callers routinely pass the shared "limit" for a batch preview;
      // honour it as itemsLimit when itemsLimit itself is omitted (itemsLimit
      // stays the explicit, higher-priority knob; plannedCount/batchLimit are
      // unaffected).
      const itemsLimit = Number.isInteger(args.itemsLimit)
        ? args.itemsLimit
        : (Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 50)
      const inFlightCount = Number(plan.skipsByReason?.BATCH_IN_FLIGHT) || 0
      const inFlightJobIds = plan.items.length === 0 && inFlightCount > 0
        ? (queue.listJobs({ limit: 20 })?.jobs ?? [])
          .filter((row) => row.status === 'queued' || row.status === 'running')
          .map((row) => row.jobId)
        : []
      return {
        ok: true,
        action,
        ...plan,
        items: plan.items.slice(0, itemsLimit),
        itemsLimit,
        itemsReturned: Math.min(plan.items.length, itemsLimit),
        itemsPreviewHasMore: plan.items.length > itemsLimit,
        deadLetters: plan.deadLetters.slice(0, itemsLimit),
        deadLettersTotal: plan.deadLetters.length,
        assessmentTotals,
        source: source.sourceId,
        batchModelCallBudget: modelCallBudget,
        ...(plan.items.length > modelCallBudget
          ? {
              budgetHint: `本批计划 ${plan.items.length} 条，大于当前每作业模型调用预算 ${modelCallBudget} 次（评估未收录或笔记/评估缓存命中会少消耗调用）。预算耗尽时作业会在边界停止：已执行的条目保留结果，尚未执行的条目不会被标为失败，可用新的 start_batch 继续下一段。`,
            }
          : {}),
        ...(inFlightJobIds.length > 0
          ? {
              inFlightJobIds,
              nextAction: `计划内视频均已在其它未完成的批量作业中处理（预留中）；可用 inFlightJobIds 里的 jobId 直接调 get_progress 跟踪原作业。`,
            }
          : {}),
        hint: '只读确定性计划（不写状态、不调模型），已排除已有笔记/失败退避/死信/其它在跑批次 BV（BATCH_IN_FLIGHT）并跨夹去重、映射 templateId。执行 start_batch 时不传 items 即按同一计划启动；未变化的评估/笔记指纹在执行时由 C1/C2 缓存 0 模型调用短路。',
      }
    }

    if (action === 'start_batch') {
      let items
      let planMeta = null
      let maxItemsTruncated = false
      let skippedInFlightCount = 0
      if (args.items !== undefined) {
        if (!Array.isArray(args.items) || args.items.length === 0 || args.items.length > 1000 ||
          args.items.some((item) => !isPlainObject(item) || typeof item.bvid !== 'string' || !ITEM_BVID_RE.test(item.bvid.trim()))) {
          const badSample = Array.isArray(args.items)
            ? args.items.map((item) => (typeof item?.bvid === 'string' ? item.bvid : String(item?.bvid))).filter((b) => !ITEM_BVID_RE.test(b.trim())).slice(0, 3).join('、')
            : ''
          return failure('INVALID_BATCH_ITEMS', `items 必须是非空数组（最多 1000 项），每项 bvid 必须是合法 BV 号（BV 开头共 12 位，如 BV1xx411c7mD）${badSample ? '，非法示例：' + badSample : ''}。`)
        }
        for (const raw of args.items) {
          if (raw.templateId !== undefined && raw.templateId !== null && raw.templateId !== '') {
            if (typeof raw.templateId !== 'string' || !ITEM_TEMPLATE_ID_RE.test(raw.templateId)) {
              return failure('INVALID_TEMPLATE_ID', `items[].templateId 必须是合法模板 id（小写字母开头、字母/数字/_/- 共 1–40 字符），非法值：${String(raw.templateId)}`)
            }
          }
        }
        // Explicit idempotencyKey goes straight to queue idempotency dedupe
        // (an idempotent retry of an already-running batch returns its jobId).
        const explicitIdem = typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim() !== ''
        const activeBatchBvids = new Set(!explicitIdem && typeof orchestrator.getActiveBatchBvids === 'function' ? orchestrator.getActiveBatchBvids() : [])
        const seen = new Set()
        items = []
        for (const raw of args.items) {
          const bvid = raw.bvid.trim()
          if (seen.has(bvid)) continue
          seen.add(bvid)
          if (activeBatchBvids.has(bvid)) {
            skippedInFlightCount += 1
            continue
          }
          items.push({
            bvid,
            title: typeof raw.title === 'string' && raw.title ? raw.title : bvid,
            sourceId: raw.sourceId !== undefined && raw.sourceId !== null ? String(raw.sourceId) : null,
            templateId: typeof raw.templateId === 'string' && raw.templateId ? raw.templateId : null,
          })
        }
        if (items.length === 0) {
          const inFlightJobIds = (queue.listJobs({ limit: 20 })?.jobs ?? [])
            .filter((row) => row.status === 'queued' || row.status === 'running')
            .map((row) => row.jobId)
          return {
            ok: true,
            action,
            jobId: null,
            status: 'empty',
            total: 0,
            skippedInFlightCount,
            inFlightJobIds,
            source: source.sourceId,
            message: '指定条目全部已在其它未完成的批量作业中处理（预留中），本次未重复创建作业。可用 inFlightJobIds 里的 jobId 直接调 get_progress 跟踪原作业。',
            nextAction: inFlightJobIds.length > 0
              ? `用 action:"get_progress" + jobId:"${inFlightJobIds[0]}" 跟踪正在处理这些条目的已有作业。`
              : undefined,
          }
        }
      } else {
        const planned = computePlanNow()
        if (planned.error) return planned.error
        planMeta = planned.plan
        items = planMeta.items
        if (items.length > 1000) {
          items = items.slice(0, 1000)
          maxItemsTruncated = true
        }
        if (items.length === 0) {
          const inFlightCount = Number(planMeta.skipsByReason?.BATCH_IN_FLIGHT) || 0
          const inFlightJobIds = inFlightCount > 0
            ? (queue.listJobs({ limit: 20 })?.jobs ?? [])
              .filter((row) => row.status === 'queued' || row.status === 'running')
              .map((row) => row.jobId)
            : []
          return {
            ok: true,
            action,
            jobId: null,
            status: 'empty',
            total: 0,
            plannedCount: 0,
            skippedCount: planMeta.skippedCount,
            skipsByReason: planMeta.skipsByReason,
            planHash: planMeta.planHash,
            deadLettersTotal: planMeta.deadLetters.length,
            source: source.sourceId,
            ...(inFlightJobIds.length > 0
              ? {
                  inFlightJobIds,
                  nextAction: `计划内视频均已在其它未完成的批量作业中处理（预留中），本次未创建作业。可用 inFlightJobIds 里的 jobId 直接调 get_progress 跟踪原作业。`,
                }
              : {}),
            message: '当前确定性计划没有待处理视频（已有笔记、失败退避或死信已排除），未创建作业。',
          }
        }
      }
      const jobOptions = {
        planHash: planMeta?.planHash ?? (typeof args.planHash === 'string' ? args.planHash : ''),
        forceRetry: args.forceRetry === true,
        explicitRunRerun: false,
        trigger: 'batch',
      }
      const budgetHint = items.length > modelCallBudget
        ? `本批 ${items.length} 项，大于当前每作业模型调用预算 ${modelCallBudget} 次（评估未收录或笔记/评估缓存命中会少消耗调用）。预算耗尽时作业会在边界停止：已执行的条目保留结果，尚未执行的条目标记为 cancelled（BATCH_BUDGET_PAUSED），可用新的 start_batch 继续剩余条目。`
        : null
      const started = typeof orchestrator.startBatchJob === 'function'
        ? await orchestrator.startBatchJob({
            items,
            idempotencyKey: typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '',
            ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
            options: jobOptions,
            forceNew: args.forceNew === true,
            watch,
          })
        : await queue.startBatch({
            items,
            idempotencyKey: typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '',
            ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
            options: jobOptions,
            forceNew: args.forceNew === true,
          })
      if (!started?.ok) return failure(started?.code ?? 'BATCH_START_FAILED', started?.message ?? '批量作业启动失败')
      const inFlightJobIds = skippedInFlightCount > 0
        ? (queue.listJobs({ limit: 20 })?.jobs ?? []).filter((row) => row.status === 'queued' || row.status === 'running').map((row) => row.jobId)
        : []
      return {
        ok: true,
        ...started,
        action,
        source: source.sourceId,
        planHash: jobOptions.planHash || null,
        batchModelCallBudget: modelCallBudget,
        ...(budgetHint ? { budgetHint } : {}),
        ...(skippedInFlightCount > 0 ? { skippedInFlightCount, inFlightJobIds } : {}),
        ...(planMeta ? { plannedCount: planMeta.plannedCount, skippedCount: planMeta.skippedCount, skipsByReason: planMeta.skipsByReason } : {}),
        ...(maxItemsTruncated ? { maxItemsTruncated: true } : {}),
        nextAction: BATCH_TERMINAL_STATUSES.has(started.status)
          ? `该作业当前已是终态（status=${started.status}，未重复推进）；请用 action:"get_result" + jobId:"${started.jobId}" 查看条目结果，如需另起重跑可传 forceNew:true。`
          : started.deduplicated
            ? `命中正在进行的已有作业（未重复派发），本调用立即返回。用 action:"get_progress" + jobId:"${started.jobId}" 跟踪该作业，完成后用 action:"get_result" 分页取结果。`
            : `作业已在后台异步推进，本调用立即返回。用 action:"get_progress" + jobId:"${started.jobId}"（默认 waitMs:20000 长轮询，有进展即提前返回）跟踪，完成后用 action:"get_result" 分页取结果；不要反复 inspect 大数组。`,
      }
    }

    const invalidJobId = requireJobId()
    if (invalidJobId) return invalidJobId
    const jobId = args.jobId.trim()

    if (action === 'get_progress') {
      if (args.waitMs !== undefined && (!Number.isInteger(args.waitMs) || args.waitMs < 0 || args.waitMs > 30000)) {
        return failure('INVALID_WAIT_MS', 'waitMs 必须是 0 到 30000 之间的整数（毫秒）。')
      }
      const waitMs = args.waitMs === undefined ? 20000 : args.waitMs
      const signal = exec?.signal && typeof exec.signal === 'object' ? exec.signal : undefined
      const progress = await queue.getProgress({ jobId, waitMs, ...(signal ? { signal } : {}) })
      if (!progress?.ok) return failure(progress?.code ?? 'JOB_PROGRESS_FAILED', progress?.message ?? '读取作业进度失败')
      return { ...progress, action }
    }

    if (action === 'get_result') {
      const limit = args.limit === undefined ? 50 : args.limit
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return failure('INVALID_LIMIT', 'get_result 的 limit 必须是 1 到 200 之间的整数。')
      }
      if (args.itemStatus !== undefined && !BATCH_ITEM_STATUSES.has(args.itemStatus)) {
        return failure('INVALID_ITEM_STATUS', 'itemStatus 只接受 pending/running/done/failed/skipped/cancelled 或省略。')
      }
      const cursorParsed = parseOffsetCursor(args.cursor)
      if (!cursorParsed.ok) return failure('INVALID_CURSOR', cursorParsed.message)
      const page = await queue.getResult({
        jobId,
        status: args.itemStatus ?? null,
        limit,
        cursor: cursorParsed.offset,
      })
      if (!page?.ok) return failure(page?.code ?? 'JOB_RESULT_FAILED', page?.message ?? '读取作业结果失败')
      return {
        ...page,
        action,
        ...(BATCH_TERMINAL_STATUSES.has(page.jobStatus) ? {} : { hint: '作业仍在推进中，条目状态变化可能影响分页偏移；建议作业进入终态后再分页读取完整结果。' }),
      }
    }

    if (action === 'cancel_batch') {
      // Reservation release is driven by job-queue once in-flight runners have
      // actually settled (counts.running===0), never prematurely on cancel.
      const cancelled = await queue.cancelJob({ jobId })
      if (!cancelled?.ok) return failure(cancelled?.code ?? 'BATCH_CANCEL_FAILED', cancelled?.message ?? '取消批量作业失败')
      return { ...cancelled, action }
    }

    // advance_batch: bounded time-slice pump (≤120s, far below the 300s cache TTL).
    if (args.maxDurationMs !== undefined && (!Number.isInteger(args.maxDurationMs) || args.maxDurationMs < 1000 || args.maxDurationMs > 120000)) {
      return failure('INVALID_MAX_DURATION', 'advance_batch 的 maxDurationMs 必须是 1000 到 120000 之间的整数（保持单次推进低于缓存 TTL）。')
    }
    const maxDurationMs = args.maxDurationMs === undefined ? 30000 : args.maxDurationMs
    const advanced = await queue.pumpJob({ jobId, maxDurationMs })
    if (!advanced?.ok) return failure(advanced?.code ?? 'BATCH_ADVANCE_FAILED', advanced?.message ?? '推进批量作业失败')
    return { ...advanced, action }
  }

  async function executePoll(args, exec) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    const unavailable = requireWatch(watch)
    if (unavailable) return unavailable
    const action = args?.action === undefined ? 'cycle' : args.action
    if (typeof action !== 'string' || !POLL_ACTIONS.includes(action)) {
      return failure('INVALID_POLL_ACTION', `action 只接受 ${POLL_ACTIONS.join(' / ')}。`)
    }
    if (action !== 'cycle') {
      try {
        return await executePollBatchAction(action, args, exec, source)
      } catch (cause) {
        return failure(typeof cause?.code === 'string' ? cause.code : 'BATCH_ACTION_FAILED', messageOf(cause))
      }
    }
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
    const duration = normalizeToolDuration(args?.maxDurationMs)
    if (!duration.ok) return failure(duration.code, duration.message)
    if (args?.concurrency !== undefined && (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > 8)) {
      return failure('INVALID_CONCURRENCY', 'concurrency 必须是 1 到 8 的整数')
    }
    if (args?.forceRetry !== undefined && typeof args.forceRetry !== 'boolean') {
      return failure('INVALID_FORCE_RETRY', 'forceRetry 必须是布尔值')
    }
    if (args?.skipsLimit !== undefined && (!Number.isInteger(args.skipsLimit) || args.skipsLimit < 1 || args.skipsLimit > 500)) {
      return failure('INVALID_SKIPS_LIMIT', 'skipsLimit 必须是 1 到 500 之间的整数')
    }
    if (args?.baselineLimit !== undefined && (!Number.isInteger(args.baselineLimit) || args.baselineLimit < 1 || args.baselineLimit > 500)) {
      return failure('INVALID_BASELINE_LIMIT', 'baselineLimit 必须是 1 到 500 之间的整数')
    }
    const skipsCursorParsed = parseOffsetCursor(args?.skipsCursor)
    if (!skipsCursorParsed.ok) return failure('INVALID_CURSOR', skipsCursorParsed.message)
    const baselineCursorParsed = parseOffsetCursor(args?.baselineCursor)
    if (!baselineCursorParsed.ok) return failure('INVALID_CURSOR', baselineCursorParsed.message)

    const wantsPageOnly = (args?.skipsCursor !== undefined && args.skipsCursor !== null && args.skipsCursor !== '')
      || (args?.baselineCursor !== undefined && args.baselineCursor !== null && args.baselineCursor !== '')
    if (wantsPageOnly) {
      const cacheFresh = lastPollSkipsCache
        && lastPollSkipsCache.sourceId === source.sourceId
        && Date.now() - lastPollSkipsCache.atMs < POLL_SKIPS_CACHE_TTL_MS
      if (!cacheFresh) {
        return failure(
          'POLL_CURSOR_CACHE_MISS',
          '翻页游标对应的最近一次 poll 跳过明细不在内存缓存中（或已超过 10 分钟有效期）。翻页只读缓存，绝不会为此重新执行 poll；请不带 skipsCursor/baselineCursor 重新调用 poll 取新一轮摘要。',
          { retryable: false, fromPollCache: false },
        )
      }
      const sPage = pageArraySlice(lastPollSkipsCache.skipped, skipsCursorParsed.offset, Number.isInteger(args?.skipsLimit) ? args.skipsLimit : 50)
      const bPage = pageArraySlice(lastPollSkipsCache.baselineSkipped, baselineCursorParsed.offset, Number.isInteger(args?.baselineLimit) ? args.baselineLimit : 50)
      return {
        ok: true,
        fromPollCache: true,
        cachedAt: new Date(lastPollSkipsCache.atMs).toISOString(),
        skipped: sPage.items,
        skipsTotal: lastPollSkipsCache.skippedTotal,
        skipsByReason: lastPollSkipsCache.skipsByReason,
        skipsLimit: sPage.limit,
        skipsCursor: sPage.cursor,
        skipsNextCursor: sPage.nextCursor,
        skipsHasMore: sPage.hasMore,
        baselineSkipped: bPage.items,
        baselineTotal: lastPollSkipsCache.baselineTotal,
        baselineLimit: bPage.limit,
        baselineCursor: bPage.cursor,
        baselineNextCursor: bPage.nextCursor,
        baselineHasMore: bPage.hasMore,
        source: source.sourceId,
      }
    }

    const maxDurationMs = duration.value === undefined ? AGENT_POLL_BUDGET_DEFAULT_MS : duration.value
    const signal = exec && exec.signal && typeof exec.signal === 'object' ? exec.signal : undefined
    try {
      const result = await watch.runCycle({
        dryRun: args?.dryRun === true,
        mode,
        manual: true,
        ...(args?.refresh === true ? { refresh: true } : {}),
        ...(folderIds.value === undefined ? {} : { folderIds: folderIds.value }),
        ...(limit.value === undefined ? {} : { limit: limit.value }),
        maxDurationMs,
        ...(args?.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
        ...(args?.forceRetry === true ? { forceRetry: true } : {}),
        ...(signal === undefined ? {} : { signal }),
      })
      if (!isPlainObject(result) || result.ok === false) {
        return failure(result?.code ?? 'POLL_FAILED', result?.message ?? '轮询没有完成')
      }
      const enriched = enrichWatchResult(result)
      if (!isPlainObject(enriched)) return enriched
      // D7: aggregate skips by reason over the full result and cache it so
      // skipped / baselineSkipped page independently without re-running poll.
      const rawSkipped = Array.isArray(enriched.skipped) ? enriched.skipped : []
      const rawBaselineSkipped = Array.isArray(enriched.baselineSkipped) ? enriched.baselineSkipped : []
      const skipAgg = summarizeWatchSkips(rawSkipped)
      const skipsLimit = Number.isInteger(args?.skipsLimit) ? args.skipsLimit : 50
      const baselineLimit = Number.isInteger(args?.baselineLimit) ? args.baselineLimit : 50
      lastPollSkipsCache = {
        atMs: Date.now(),
        sourceId: source.sourceId,
        skipped: rawSkipped.slice(0, MAX_POLL_CACHE_ITEMS),
        baselineSkipped: rawBaselineSkipped.slice(0, MAX_POLL_CACHE_ITEMS),
        skipsByReason: skipAgg.byReason,
        skippedTotal: skipAgg.total,
        baselineTotal: rawBaselineSkipped.length,
      }
      const sPage = pageArraySlice(lastPollSkipsCache.skipped, 0, skipsLimit)
      const bPage = pageArraySlice(lastPollSkipsCache.baselineSkipped, 0, baselineLimit)
      return {
        ...enriched,
        skipped: sPage.items,
        baselineSkipped: bPage.items,
        skipsTotal: skipAgg.total,
        skipsByReason: skipAgg.byReason,
        skipsLimit,
        skipsCursor: sPage.cursor,
        skipsNextCursor: sPage.nextCursor,
        skipsHasMore: sPage.hasMore,
        baselineTotal: bPage.total,
        baselineLimit,
        baselineCursor: bPage.cursor,
        baselineNextCursor: bPage.nextCursor,
        baselineHasMore: bPage.hasMore,
        fromPollCache: false,
        source: source.sourceId,
        action: 'cycle',
      }
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' ? cause.code : 'POLL_FAILED',
        messageOf(cause),
      )
    }
  }

  let statusDepsCache = null
  async function probeStatusDeps(force = false) {
    const nowMs = Date.now()
    if (!force && statusDepsCache && nowMs - statusDepsCache.at < 10_000) return statusDepsCache.report
    let report = null
    try {
      report = await depsProbe({ ctx, config, workspaceRoot })
    } catch (cause) {
      report = {
        ok: false,
        error: { code: 'DEPS_PROBE_FAILED', message: messageOf(cause) },
      }
    }
    statusDepsCache = { at: nowMs, report }
    return report
  }

  async function executeStatus(args = {}) {
    const source = resolveToolSource(args)
    if (source.ok === false) return source
    if (args?.diagnostic !== undefined && typeof args.diagnostic !== 'boolean') {
      return failure('INVALID_DIAGNOSTIC', 'diagnostic 必须是布尔值。')
    }
    if (args?.refreshDeps !== undefined && typeof args.refreshDeps !== 'boolean') {
      return failure('INVALID_REFRESH_DEPS', 'refreshDeps 必须是布尔值。')
    }
    const diagnostic = args.diagnostic === true
    try {
      const base = orchestrator.status()
      const accountStatus = typeof account?.status === 'function' ? account.status() : null
      const report = await probeStatusDeps(diagnostic && args.refreshDeps === true)
      const workspaceState = isPlainObject(state.workspace) ? state.workspace : {}
      const rawWatch =
        watch && typeof watch.getStatus === 'function' ? watch.getStatus(diagnostic ? undefined : { selectionOnly: true }) : null
      const watchStatus = rawWatch === null || diagnostic || !isPlainObject(rawWatch)
        ? (rawWatch ?? null)
        : {
            ok: rawWatch.ok !== false,
            enabled: rawWatch.enabled === true,
            autoRun: rawWatch.autoRun === true,
            intervalMinutes: rawWatch.intervalMinutes ?? null,
            running: rawWatch.running === true,
            nextRunAt: rawWatch.nextRunAt ?? null,
            lastCycleAt: rawWatch.lastCycleAt ?? null,
            lastRunAt: rawWatch.lastRunAt ?? null,
            ...(rawWatch.lastCycle !== undefined ? { lastCycle: rawWatch.lastCycle } : {}),
            ...(isPlainObject(rawWatch.selection) ? { selection: rawWatch.selection } : {}),
            ...(typeof rawWatch.warning === 'string' ? { warning: rawWatch.warning } : {}),
          }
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
        snapshots: diagnostic
          ? (base?.snapshots ?? null)
          : (isPlainObject(base?.snapshots)
              ? {
                  ok: base.snapshots.ok !== false,
                  totals: isPlainObject(base.snapshots.totals) ? base.snapshots.totals : {},
                  count: Number(base.snapshots.totals?.count ?? (Array.isArray(base.snapshots.items) ? base.snapshots.items.length : 0)) || 0,
                }
              : (base?.snapshots ?? null)),
        diagnostic,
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

  const WRITE_ACTION_LIST = Object.freeze([...WRITE_ACTIONS, 'fav-move'])
  const WRITE_OBJECT_EXAMPLES = Object.freeze({
    'fav-add': '{ aid: 数字视频aid, folderId: 目标收藏夹id }（先解析 bvid→aid；object 或 objects 二选一）',
    'fav-remove': '{ aid, folderId } 或 { bvid, folderId }',
    'fav-move': '{ bvid? , aid?, fromFolderId, toFolderId }：一条移动 = 加入目标并移出源，失败时按返回 steps 读回',
    'folder-create': '{ title }',
    'folder-rename': '{ folderId, title }',
    'folder-delete': '{ folderId }',
    'follow': '{ mid }',
    'unfollow': '{ mid }',
    'group-create': '{ name }（1–16 字符）',
    'group-rename': '{ tagId, newName }',
    'group-delete': '{ tagId }',
    'group-move': '{ fid, fromTagId, toTagId }（fid 是用户 mid）',
    'toview-add': '{ bvid }',
    'toview-remove': '{ bvid } 或 { aid }',
  })

  const LIBRARY_ACTIONS = Object.freeze([
    'bootstrap', 'refresh', 'list_notes', 'get_note', 'export_note', 'list_note_versions', 'restore_note_version',
    'update_note_details', 'trash_note', 'list_note_trash', 'restore_note_from_trash', 'purge_note_from_trash',
    'list_assessments', 'reapply_template', 'refresh_snapshot', 'prune_snapshots', 'get_snapshot', 'evidence_frame', 'video_ticket',
    'export_bundle', 'import_bundle', 'sync_favorites', 'favorite_duplicates', 'organize_favorites', 'reconcile_collections',
    'list_collections', 'get_collection', 'account_status', 'list_account_groups', 'list_account_local_assets',
    'remove_account_local_assets', 'speech_status', 'speech_prepare', 'speech_cancel', 'speech_remove_model',
    'update_workspace_location',
  ])
  const LIBRARY_CONFIRM_REQUIRED = Object.freeze(new Set([
    'import_bundle', 'remove_account_local_assets', 'update_workspace_location',
  ]))

  async function executeLibrary(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : ''
    if (!action) return failure('LIBRARY_ACTION_REQUIRED', 'bili_notes.library 需要 action；读取笔记用 list_notes/get_note，其余动作见工具说明。')
    if (!LIBRARY_ACTIONS.includes(action)) {
      return failure('UNSUPPORTED_LIBRARY_ACTION', `不支持的资料库动作：${action}。仅开放资料库运行维护、画面证据、工作区调位等白名单动作；权限/凭据开关请由用户在设置页操作，写入与会话切换用 bili_notes.account，设置用 bili_notes.settings。`)
    }
    if (args?.payload !== undefined && !isPlainObject(args.payload)) return failure('INVALID_PAYLOAD', 'payload 必须是对象。')
    const payload = isPlainObject(args?.payload) ? { ...args.payload } : {}
    const needsConfirm = LIBRARY_CONFIRM_REQUIRED.has(action)
      || (action === 'organize_favorites' && payload.dryRun === false)
    if (needsConfirm && args?.confirm !== true) {
      return failure('CONFIRM_REQUIRED', `${action} 会写入/移动真实数据或账号配置，请先向用户说明影响并取得明确同意，再传 confirm:true。organize_favorites 的 dryRun:true 只读预览不需要确认。`)
    }
    if (typeof manageDispatch !== 'function') {
      return failure('CAPABILITY_UNAVAILABLE', '插件后端动作分发不可用（HTTP 路由未注册或宿主未提供），不能用工具执行这个资料库动作。')
    }
    if (args?.confirm === true && payload.confirm === undefined) payload.confirm = true

    // D2/D3/D6: Agent-side read projections and pagination, isolated from the
    // panel HTTP path via agentView (backend ignores or honors per action).
    let listLimit = 50
    let listOffset = 0
    if (action === 'list_notes') {
      const normalized = normalizeListNotesFilter(payload.filter)
      if (!normalized.ok) return failure('INVALID_FILTER', normalized.message)
      const filter = normalized.filter
      if (typeof payload.collectionId === 'string' && payload.collectionId) filter.collectionId = payload.collectionId
      if (payload.limit !== undefined && (!Number.isInteger(payload.limit) || payload.limit < 1 || payload.limit > 200)) {
        return failure('INVALID_LIMIT', 'payload.limit 必须是 1 到 200 之间的整数（默认 50）。')
      }
      if (filter.limit !== undefined && payload.limit === undefined) {
        if (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 200) {
          return failure('INVALID_LIMIT', 'filter.limit 必须是 1 到 200 之间的整数。')
        }
      }
      const cursorParsed = parseOffsetCursor(payload.cursor)
      if (!cursorParsed.ok) return failure('INVALID_CURSOR', cursorParsed.message)
      listLimit = Number.isInteger(payload.limit) ? payload.limit : (Number.isInteger(filter.limit) ? filter.limit : 50)
      listOffset = cursorParsed.offset
      payload.filter = filter
      payload.limit = listLimit
      payload.cursor = String(listOffset)
      payload.agentView = true
    } else if (action === 'get_note' && payload.fields !== undefined) {
      const allowed = ['meta', 'outline', 'claims', 'body']
      const rawFields = typeof payload.fields === 'string' ? [payload.fields] : payload.fields
      if (!Array.isArray(rawFields) || rawFields.length === 0 || rawFields.some((f) => typeof f !== 'string' || !allowed.includes(f))) {
        return failure('INVALID_NOTE_FIELDS', 'payload.fields 必须是 meta、outline、claims、body 组成的非空数组或其中一个字符串。', { allowedFields: allowed })
      }
      payload.fields = [...new Set(rawFields)]
    }
    if (action === 'bootstrap' || action === 'refresh') {
      payload.agentView = true
    }

    try {
      let result = await manageDispatch(action, payload)
      if (result === null || typeof result !== 'object') return { ok: true, action, operation: 'library.manage', result }
      if (action === 'evidence_frame' && result.ok !== false && typeof result.base64 === 'string') {
        // Frame images are megabytes of base64. Return a local file the host's
        // read_image tool can inspect instead of flooding the text context.
        try {
          const bytes = Buffer.from(result.base64, 'base64')
          if (bytes.length === 0) throw new Error('empty frame bytes')
          const safePart = (value, fallback) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || fallback
          const suffix = result.claimId ? safePart(result.claimId, 'claim') : 'sec-' + String(result.sec ?? 0).replace(/[^0-9]/g, '_')
          const dir = path.join(toolPaths.dataRoot, 'local', 'agent-evidence-frames')
          fs.mkdirSync(dir, { recursive: true })
          const framePath = path.join(dir, `frame-${safePart(result.noteId, 'note')}-${suffix}.jpg`)
          fs.writeFileSync(framePath, bytes)
          const meta = { ...result }
          delete meta.base64
          result = { ...meta, framePath, viewerHint: '用宿主 read_image 读取 framePath 查看真实原片画面；不要用 CUA、截图或模拟键鼠。' }
        } catch (cause) {
          return failure('FRAME_EXPORT_FAILED', '画面已从后端返回，但写入供 Agent 查看的本地文件失败：' + messageOf(cause))
        }
      }
      if (action === 'list_notes' && Array.isArray(result.notes)) {
        const includeBody = payload.includeBody === true
        let pageItems = result.notes
        let total = Number(result.total)
        let hasMore = typeof result.hasMore === 'boolean' ? result.hasMore : undefined
        let nextCursor = result.nextCursor
        let offset = listOffset
        const backendPaged = Number.isFinite(total) && hasMore !== undefined
        if (!backendPaged) {
          // Fallback / non-paginating backend: enforce exact bvid filter and
          // cursor slice locally so string bvid can never return the whole library.
          let filtered = result.notes
          const bvidFilter = typeof payload.filter?.bvid === 'string' ? payload.filter.bvid.trim() : ''
          if (bvidFilter) {
            filtered = filtered.filter((n) => {
              const rowBvid = isPlainObject(n) ? (n.bvid ?? n.source?.bvid ?? '') : ''
              return String(rowBvid).toUpperCase() === bvidFilter.toUpperCase()
            })
          }
          total = filtered.length
          offset = Math.min(listOffset, total)
          const end = Math.min(offset + listLimit, total)
          pageItems = filtered.slice(offset, end)
          hasMore = end < total
          nextCursor = hasMore ? String(end) : null
        }
        if (!includeBody) {
          pageItems = pageItems.map((note) => {
            if (!isPlainObject(note)) return note
            const row = {}
            for (const key of ['id', 'title', 'template', 'templateId', 'templateVersion', 'createdAt', 'updatedAt', 'collectionIds', 'titleSource', 'demo']) {
              if (note[key] !== undefined) row[key] = note[key]
            }
            const bvid = note.bvid ?? note.source?.bvid
            if (typeof bvid === 'string' && bvid) row.bvid = bvid
            if (typeof note.overview === 'string' && note.overview) row.overview = note.overview.slice(0, 200)
            return row
          })
          result = {
            ...result,
            notes: pageItems,
            total,
            returned: pageItems.length,
            limit: listLimit,
            cursor: String(offset),
            nextCursor,
            hasMore,
            compact: true,
            noteCount: pageItems.length,
            hint: '摘要列表：total 是匹配总数，下一页把 nextCursor 传给 payload.cursor；payload.filter 支持字符串 bvid/关键词或 {bvid,query}。全文用 get_note（可加 payload.fields）。',
          }
        } else {
          result = {
            ...result,
            notes: pageItems,
            total,
            returned: pageItems.length,
            limit: listLimit,
            cursor: String(offset),
            nextCursor,
            hasMore,
          }
        }
      }
      return { ...result, ok: result.ok === false ? false : true, action, operation: 'library.manage' }
    } catch (cause) {
      return failure(
        typeof cause?.code === 'string' && cause.code ? cause.code : 'LIBRARY_ACTION_FAILED',
        messageOf(cause),
        isPlainObject(cause?.details) ? { detail: cause.details } : {},
      )
    }
  }

  async function executeSettings(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'get'
    if (action !== 'get' && action !== 'update') {
      return failure('INVALID_ACTION', "bili_notes.settings 的 action 只接受 'get' 或 'update'。")
    }
    const runtimeCtx = editorialCtx || {}
    if (action === 'get') {
      const ALLOWED_SECTIONS = Object.freeze(['settings', 'editorial', 'catalog', 'templates', 'all'])
      let sectionList = ['settings', 'editorial']
      if (args.sections !== undefined) {
        if (!Array.isArray(args.sections) || args.sections.length === 0) {
          return failure('INVALID_SETTINGS_SECTIONS', 'sections 必须是非空字符串数组，可选值：settings、editorial、catalog、templates、all。', { allowedSections: ALLOWED_SECTIONS })
        }
        const invalid = args.sections.filter((s) => typeof s !== 'string' || !ALLOWED_SECTIONS.includes(s))
        if (invalid.length > 0) {
          return failure('INVALID_SETTINGS_SECTIONS', `不支持的 sections：${invalid.join(', ')}；可选值：settings、editorial、catalog、templates、all。`, { allowedSections: ALLOWED_SECTIONS })
        }
        sectionList = args.sections.includes('all')
          ? ['settings', 'editorial', 'catalog', 'templates']
          : [...new Set(args.sections)]
      }
      const wantSettings = sectionList.includes('settings')
      const wantEditorialCore = sectionList.includes('editorial')
      const wantCatalog = sectionList.includes('catalog')
      const wantTemplates = sectionList.includes('templates')
      try {
        const info = await editorialRuntimeInfo(runtimeCtx, { editorial: config?.editorial }, {
          includeCatalog: wantCatalog,
          includeTemplates: wantTemplates,
          cacheCatalog: true,
        })
        const editorialOut = {}
        if (wantEditorialCore) {
          editorialOut.settings = info.settings
          editorialOut.capabilities = info.capabilities
        }
        if (wantCatalog) editorialOut.catalog = info.catalog
        if (wantTemplates) editorialOut.templates = info.templates
        return {
          ok: true, action: 'get', operation: 'settings.get',
          sections: wantSettings || wantEditorialCore || wantCatalog || wantTemplates
            ? sectionList
            : ['settings', 'editorial'],
          ...(wantSettings ? { settings: isPlainObject(config) ? config : {} } : {}),
          editorial: editorialOut,
          hint: wantCatalog || wantTemplates
            ? '模型路由、思考强度、阶段启用开关、备用策略、团队模式及调用/重试预算仅由用户在设置页管理；tier 与提示词修改需用户确认。可用 sections 组合按需读取 settings/editorial/catalog/templates。'
            : '默认精简返回 settings 与 editorial（规范化设置与 capabilities.stages 可用状态/templateHash）。查模型目录与各模型支持的推理等级传 sections:["catalog"]；查提示词全文传 sections:["templates"]；全量旧形状传 sections:["all"]。模型策略仅用户在设置页可改；tier 与提示词修改需用户确认。',
        }
      } catch (cause) {
        return failure(typeof cause?.code === 'string' ? cause.code : 'SETTINGS_READ_FAILED', messageOf(cause))
      }
    }
    if (!isPlainObject(args?.patch)) {
      return failure('SETTINGS_PATCH_REQUIRED', 'action:"update" 需要 patch 对象；只提交要改的字段，结构与 bili_notes.settings action:"get" 返回的 settings 一致。')
    }
    const protectedFields = protectedModelPolicyFields(args.patch)
    if (protectedFields.length > 0) {
      recordModelPolicyEvent(store?.paths, {
        kind: 'model-policy-denied', actor: 'agent-tool', operation: 'settings.update', fields: protectedFields,
        currentDigest: editorialModelPolicyDigest(config, runtimeCtx), persisted: false,
      })
      return failure(MODEL_POLICY_USER_ONLY, '模型路由、思考强度、阶段启用开关、团队协作、备用模型及调用/重试预算只能由你在设置页修改，Agent 不能通过 bili_notes.settings.update 改写（涉及字段：' + protectedFields.join('、') + '）。请如实报告当前不可用或额度不足，等待你决定。', { fields: protectedFields, requiresUser: true })
    }
    // E5 semantic constraint gate (tier / prompt overrides): require explicit
    // top-level user confirmation; panel HTTP set_settings path is unaffected.
    const semanticVerdict = semanticConfirmationVerdict(args.patch, {
      confirmSemanticChange: args.confirmSemanticChange,
      userIntent: args.userIntent,
    })
    if (!semanticVerdict.ok) {
      recordModelPolicyEvent(store?.paths, {
        kind: 'semantic-policy-denied', actor: 'agent-tool', operation: 'settings.update',
        code: semanticVerdict.code, fields: semanticVerdict.fields,
        currentDigest: editorialModelPolicyDigest(config, runtimeCtx), persisted: false,
      })
      return failure(semanticVerdict.code, semanticVerdict.message, {
        fields: semanticVerdict.fields,
        requiresUserConfirmation: true,
        requiresUser: true,
      })
    }
    if (typeof saveSettings !== 'function') {
      return failure('SETTINGS_UNAVAILABLE', '当前宿主没有提供配置写入能力，无法通过工具保存设置。')
    }
    try {
      const result = await applySettingsPatch(args.patch, {
        config, saveSettings, editorialCtx: runtimeCtx, autoSync, store, auditActor: 'agent-tool',
        fail(code, message, status = 400, extra = null) {
          const error = new Error(message)
          error.code = code
          error.status = status
          if (extra && typeof extra === 'object') Object.assign(error, extra)
          throw error
        },
      })
      if (!isPlainObject(result) || result.ok !== true) {
        return failure(result?.code ?? 'SETTINGS_UPDATE_FAILED', result?.message ?? '设置保存失败')
      }
      if (semanticVerdict.required && semanticVerdict.confirmed) {
        recordModelPolicyEvent(store?.paths, {
          kind: 'semantic-policy-confirmed', actor: 'agent-tool', operation: 'settings.update',
          code: semanticVerdict.code, fields: semanticVerdict.fields, userIntent: semanticVerdict.userIntent,
          currentDigest: editorialModelPolicyDigest(config, runtimeCtx), persisted: result.persisted !== false,
        })
      }
      const merged = isPlainObject(result.settings) ? result.settings : null
      // A successful update used to echo the entire settings object plus the
      // complete model catalog and prompt templates (tens of KB per call).
      // Agents only need to know what persisted; full reads stay opt-in.
      const changed = []
      const collectPaths = (value, prefix) => {
        if (!isPlainObject(value)) { changed.push(prefix); return }
        const keys = Object.keys(value)
        if (keys.length === 0) { changed.push(prefix); return }
        for (const key of keys) collectPaths(value[key], prefix ? prefix + '.' + key : key)
      }
      for (const key of Object.keys(args.patch)) collectPaths(args.patch[key], key)
      const payload = {
        ok: true, action: 'update', operation: 'settings.update', persisted: result.persisted !== false,
        changed,
        ...(typeof merged?.updatedAt === 'string' ? { updatedAt: merged.updatedAt } : {}),
        ...(result.autoSync ? { autoSync: result.autoSync } : {}),
        ...(result.editorialCapabilities ? { editorialCapabilities: result.editorialCapabilities } : {}),
        ...(args.includeSettings === true && merged ? { settings: merged } : {}),
      }
      if (args.includeSettings === true && merged) {
        try {
          const editorial = await editorialRuntimeInfo(runtimeCtx, { editorial: merged.editorial }, { includeCatalog: false, includeTemplates: false, cacheCatalog: true })
          if (editorial) payload.editorial = editorial
        } catch { /* the saved result is still valid without the derived capability view */ }
      }
      return payload
    } catch (cause) {
      return failure(typeof cause?.code === 'string' ? cause.code : 'SETTINGS_UPDATE_FAILED', messageOf(cause))
    }
  }

  async function executeAccount(args = {}) {
    const action = typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'status'
    if (!account) return failure('ACCOUNT_UNAVAILABLE', '账号服务未接入，无法读取或操作账号。')
    try {
      if (action === 'status') {
        const status = typeof account.status === 'function' ? await account.status() : null
        const grant = typeof account.getWriteGrantStatus === 'function' ? await account.getWriteGrantStatus() : null
        return {
          ok: true, action: 'status', operation: 'account.status',
          status, grant, actions: Array.isArray(account.actions) ? [...account.actions] : [...WRITE_ACTION_LIST],
          hint: '真正写入用 action:"write"，write 形状与 account.writeAction 一致：{action, object|objects, idempotencyKey?}。accounts 读取已保存账号；switch/logout/remove 需顶层 confirm:true 且只在用户明确要求时执行。授权未开时写闸会拒绝；授权开关只由用户在设置页操作。',
        }
      }
      if (action === 'write') {
        if (typeof account.writeAction !== 'function') return failure('ACCOUNT_WRITE_UNAVAILABLE', '当前账号服务没有写入能力。')
        const write = args?.write
        if (!isPlainObject(write)) return failure('WRITE_REQUEST_REQUIRED', 'action:"write" 需要 write 对象，例如 {action:"folder-create",object:{title:"学习"}}。')
        const allowedKeys = new Set(['action', 'object', 'objects', 'idempotencyKey'])
        const unknownKeys = Object.keys(write).filter((key) => !allowedKeys.has(key))
        if (unknownKeys.length > 0) return failure('INVALID_WRITE_REQUEST', `write 不支持字段：${unknownKeys.join(', ')}；只接受 action/object/objects/idempotencyKey。`)
        const result = await account.writeAction(write)
        if (!isPlainObject(result)) return failure('WRITE_RESULT_INVALID', '账号写入没有返回可识别的结果；不要假设成功，先读 journal 或 action:"status"。')
        return { ...result, operation: 'account.write' }
      }
      if (action === 'journal') {
        if (typeof account.accountJournal !== 'function') return failure('JOURNAL_UNAVAILABLE', '当前账号服务没有写入日志读取能力。')
        const input = {}
        if (args?.limit !== undefined) input.limit = args.limit
        if (args?.cursor !== undefined) input.cursor = args.cursor
        return { ...(await account.accountJournal(input)), operation: 'account.journal' }
      }
      if (action === 'reconcile') {
        if (typeof account.reconcileAccountWrite !== 'function') return failure('RECONCILE_UNAVAILABLE', '当前账号服务没有核对能力。')
        const input = {}
        if (args?.seq !== undefined) input.seq = args.seq
        if (args?.operationId !== undefined) input.operationId = args.operationId
        return { ...(await account.reconcileAccountWrite(input)), operation: 'account.reconcile' }
      }
      if (action === 'rollback') {
        if (typeof account.rollbackAccountBatch !== 'function') return failure('ROLLBACK_UNAVAILABLE', '当前账号服务没有回滚能力。')
        if (typeof args?.batchId !== 'string' || !args.batchId.trim()) return failure('BATCH_ID_REQUIRED', 'action:"rollback" 需要 batchId；先从 action:"journal" 的 rollbackableBatches 取。')
        return { ...(await account.rollbackAccountBatch({ batchId: args.batchId.trim() })), operation: 'account.rollback' }
      }
      if (action === 'relation_groups') {
        if (typeof account.listRelationGroups !== 'function') return failure('GROUPS_UNAVAILABLE', '当前账号服务没有关注分组读取能力。')
        return { ...(await account.listRelationGroups({})), operation: 'account.relation_groups' }
      }
      if (action === 'accounts') {
        if (typeof manageDispatch !== 'function') return failure('CAPABILITY_UNAVAILABLE', '插件后端动作分发不可用，无法列出已保存账号。')
        const result = await manageDispatch('list_accounts', {})
        if (!isPlainObject(result)) return failure('ACCOUNT_LIST_INVALID', '账号列表没有返回可识别的结果。')
        return { ...result, ok: result.ok === false ? false : true, operation: 'account.accounts' }
      }
      if (action === 'switch' || action === 'logout' || action === 'remove') {
        if (typeof manageDispatch !== 'function') return failure('CAPABILITY_UNAVAILABLE', '插件后端动作分发不可用，无法变更账号会话。')
        if (args?.confirm !== true) return failure('CONFIRM_REQUIRED', `action:"${action}" 会改变登录状态或清除已保存账号，只在用户明确要求时执行并需先说明影响，再传 confirm:true。`)
        const httpAction = action === 'switch' ? 'switch_account' : action === 'logout' ? 'logout_account' : 'remove_account'
        const payload = {}
        if (action !== 'logout' || args?.mid !== undefined) {
          if (!Number.isSafeInteger(args?.mid) || args.mid <= 0) return failure('ACCOUNT_MID_REQUIRED', `action:"${action}" 需要正整数 mid；先用 action:"accounts" 查已保存账号。`)
          payload.mid = args.mid
        }
        const result = await manageDispatch(httpAction, payload)
        if (!isPlainObject(result)) return failure('ACCOUNT_SESSION_RESULT_INVALID', '账号会话操作没有返回可识别的结果；不要假设已切换、退出或移除，先用 action:"accounts" 与 status 核对。')
        return { ...result, ok: result.ok === false ? false : true, operation: 'account.' + action, attempt: action }
      }
      return failure('INVALID_ACTION', 'bili_notes.account 的 action 接受 status / accounts / switch / logout / remove / write / journal / reconcile / rollback / relation_groups。')
    } catch (cause) {
      return failure(typeof cause?.code === 'string' ? cause.code : 'ACCOUNT_OPERATION_FAILED', messageOf(cause))
    }
  }

  const definitions = [
    {
      name: 'bili_notes.run',
      description:
        '把一句中文请求（例如「关于辣子鸡的教程」）跑成一篇可校勘的 B站笔记。' +
        '【重要】默认“成文前先判断”和“多信源”都开启（默认阈值 60 分、多信源 basic）。任一开关打开时直接调用 run({request})，由服务端后台按当前插件配置的评估/写作模型、思考强度与提示词按档位取证、判断是否值得并写作（用 bili_notes.settings action:"get" 查实际配置（查支持的推理等级加 sections:["catalog"]），不要打开设置页）；未单独配置模型时两阶段都跟随宿主当前模型和当前思考等级（保存的旧默认 low 不会发送；宿主选择未带等级时不传该字段，让模型使用自己的默认等级）。不要先 brief，也不要传 title/overview/claims/templateData（会被 EDITORIAL_CALLER_CONTENT_REJECTED 拒绝），templateId 可作模板建议。阈值可用 bili_notes.settings action:"update" 调整，以本次返回的 threshold 为准。web 档由模型自带网络搜索（提示词注入），模型返回的 external 引用标 provenance:"ai" 且只是模型报告、未逐页核验；插件不调用宿主 web.search/fetchPage，没有合法外部引用会以 EDITORIAL_WEB_SOURCES_MISSING 失败。若返回 mode:"skipped"、created:false、assessment、notice，说明评分低于当前阈值或材料不足，没有生成笔记/快照/原片：必须把 notice 中的分数、当前阈值、差值、理由、提供方/模型/档位与零落盘说明告诉用户，不要当成功成文，也不要自行补写。模型、引文校验或联网档无来源失败返回 ok:false（通常可重试）并带 notice/errors，不是“不值得”，也没有写负面缓存；把具体错误告诉用户。' +
        '【仅当两个新开关都关闭时】仍是旧两步：先 run({request, brief:true}) 只读取字幕原文与候选要点（不写笔记、不抓快照、不写任务日志），再 run({request, title?, overview?, claims?, templateId?, templateData?}) 写作。' +
        'title 与 overview 均由内容决定长短（只保留超大输入安全护栏），均不得含时间码/URL/BV；claims 按整理出的关键信息写足，不设字数、步数、条数上限，每条 {text, quote}，quote 必须是字幕原文，任一条对不上/重复/不纯会整批回退到确定性要点并给 warnings（WRITING_FALLBACK）；标题不合法 TITLE_REJECTED、导语不合法 OVERVIEW_REJECTED。' +
        '可先调用 bili_notes.templates({action:"list"|"read"}) 查看可用模板，再传 templateId 与 templateData；不传或校验失败会回退（TEMPLATE_FALLBACK）。原片人工字幕是主来源，原片直接给出的数字与步骤不一概标成待核；只有依据薄弱、有意夸大/混淆或来源冲突时才降级为待核。' +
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
            description: '可选：模型拟定的笔记标题（短而准，长短由内容决定；不含时间码/URL/BV；不合法会被忽略并给 TITLE_REJECTED）。',
          },
          overview: {
            type: 'string',
            description: '可选：模型拟定的导语（按内容需要写清价值，不设小字数上限；不含时间码/URL/BV；不合法会被忽略并给 OVERVIEW_REJECTED）。',
          },
          claims: {
            type: 'array',
            minItems: 1,
            maxItems: 500,
            description: '可选：整理后的关键信息要点，按内容需要写足，不设字数、步骤、条数上限（仅保留防超大输入的安全护栏），每条 {text, quote}；text 用自己的话写清理解，quote 必须是字幕原文。做法型等详细笔记可为每个步骤写一条；任一条不合法会整批回退到确定性要点并给 WRITING_FALLBACK。',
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
          forceRetry: {
            type: 'boolean',
            description: '显式重做：忽略同指纹 included 缓存与单 bvid 终身尝试闸门重新生成（默认 false，但显式 run 本身默认穿透 included 缓存）。',
          },
          forceRefresh: {
            type: 'boolean',
            description: '强制刷新证据快照（穿透快照 TTL 与轻量探测复用）并重新生成。默认 false。',
          },
          refresh: {
            type: 'boolean',
            description: '穿透 included 缓存与快照复用并重新生成（等价于用户要求刷新/重做）。默认 false。',
          },
          explicitRunRerun: {
            type: 'boolean',
            description: '默认 true（显式 bili_notes.run 穿透同指纹 included 缓存）；传 false 时若同指纹已有存活且不在回收站的笔记则直接复用返回、不调用模型。watch/poll 自动轮询固定传 false。',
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
        '查看 B站笔记工作区状态（默认轻量心跳）：依赖（yt-dlp、ffmpeg、ASR、web 等）、写闸、工作区路径、模式、工具作用域、上一次任务、快照 totals 汇总，以及 watch.selection（后端已保存的收藏夹勾选：已选/未选名单与计数，契约不变）。' +
        '传 diagnostic:true 才展开完整 watch folders/rules 与全部快照 manifest 明细；refreshDeps:true（配合 diagnostic:true）强制绕过 10s 依赖探测缓存。' +
        '用户问是否勾选某收藏夹、轮询是否开启、写闸/授权状态时先用本工具取后端数据，不要用自动电脑操作或截图。不返回任何凭据。',
      guidance: {
        section: 'zhiku:workspace',
        order: 'DEPLOYMENT_PERSONA_PREFIX',
        text: WORKSPACE_GUIDANCE,
      },
      parameters: {
        type: 'object',
        properties: {
          diagnostic: { type: 'boolean', description: '默认 false 只回轻量心跳（watch.selection、快照 totals、依赖概要）；true 展开完整 watch folders/rules 与全部快照 manifest 条目。' },
          refreshDeps: { type: 'boolean', description: '仅 diagnostic:true 时有效：跳过 10s 依赖探测缓存强制重探一次。默认 false。' },
          source: sourceParameter,
        },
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
        '读取、预览或修改收藏夹轮询规则。get 返回当前规则、状态和 selection（已选 selected / 未选 unselected 收藏夹名单、计数、revision=rules.updatedAt）；设置页的勾选会自动保存到后端，这里读到的就是当前已保存的勾选；回答勾选问题只用这些后端数据，不要用自动电脑操作、截图、DOM 或模拟点击。preview 只计算将要做哪些视频，不生成笔记；' +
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
        '收藏夹轮询与异步批量作业入口。默认 action:"cycle" 按当前规则手动跑一轮轮询：处理所有收藏夹（显式 autoNote:false 也包含），传 folderIds 只跑指定收藏夹，单轮/单夹上限 1–99；不消费自动基线、不改下次自动运行时间，跳过已有笔记/已做过/退避期视频。skipped 与 baselineSkipped 默认各回前 50 条带独立游标（skipsCursor/skipsNextCursor、baselineCursor/baselineNextCursor），传非空游标只读最近一次 poll 缓存切片绝不重跑，skipsByReason/skipsTotal 始终给全量聚合。' +
        'dryRun:true 只预览不生成笔记不改状态；refresh:true 先读一次收藏夹。单次 cycle 默认 maxDurationMs=180000（3 分钟，刻意低于宿主提示词缓存 ~5 分钟 TTL，防止 30–60 分钟长阻塞造成缓存全失效产生巨额未缓存 input），到点做完当前这条返回 stoppedBy:"TIME_BUDGET" 再调即可续跑。' +
        '【F1 大批量推荐用法：后台异步作业队列】大批量（>20 条或跨多个收藏夹）优先用 action:"plan_batch"（只读确定性计划：排除已有笔记/退避/死信、跨夹去重、templateId 映射，返回 plannedCount/skipsByReason/planHash）→ action:"start_batch"（可不带 items 按计划直接启动，或传显式 items[{bvid,title?,sourceId?,templateId?}]；幂等键 idempotencyKey 防重复派发；立即落盘返回 jobId 并后台推进，共享模型策略租约与预算、与自动 poll 通过 BV 预留互不重复）→ 用 action:"get_progress"（jobId 必填，默认 waitMs:20000 长轮询、有进展提前返回，waitMs:0 立即读；只回 counts/progress/activeBvids/recentDone/recentFailed/failedByCode 轻量摘要，不含全量 items）或 action:"advance_batch"（有界推进，maxDurationMs 默认 30000、上限 120000ms）短步推进 → 完成后用 action:"get_result"（jobId、itemStatus 可选过滤、limit 1–200、cursor 传上次 nextCursor）分页取条目结果，或用 action:"cancel_batch" 取消（保留已完成项）。已 done 的项绝不重跑；路由变更/批次预算耗尽会终止批次并如实报 job.status:"failed"。' +
        'limit 在 cycle 中只计成功写笔记或评估后不收条目（1–99），在 get_result 中是分页条数（1–200）。cycle 中 concurrency 1–8（默认读 editorial.runtime.concurrency=3），批量作业 concurrency 1–4。失败退避 1h/6h/24h，硬失败或连续 4 次软失败进死信（forceRetry:true 穿透重跑）。模型路由/预算等策略只由用户在设置页修改，失败如实汇报不自行换模型。' +
        '【并发与自愈】concurrency（1–8，默认读 editorial.runtime.concurrency=3）在同一收藏夹内并发跑多个视频：抓取、模型调用、快照并行，只有写笔记/kb.json/评估记录/状态文件进短提交锁串行，watch-state 由主循环统一落盘，绝不超 limit。模型瞬时超时/网络错误只在同一路由有限重试，不降思考等级；连续失败按阈值熔断并如实失败。备用模型默认关闭，只有用户在设置页显式开启 fallbackEnabled 后才按列表切换；单条与批次有模型调用预算，触线暂停（EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED），不会静默换模型或提高预算；弹幕/评论引文写歪自动按原片 id 对齐真实原文并记 EVIDENCE_QUOTE_REPAIRED。失败退避 1h/6h/24h，硬失败或连续 4 次软失败进死信（skips reason DEAD_LETTER）不再自动空耗预算；传 forceRetry:true 可立即忽略退避期与死信重跑。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['cycle', 'plan_batch', 'start_batch', 'get_progress', 'get_result', 'cancel_batch', 'advance_batch'],
            description: '默认 cycle（原轮询）。plan_batch 只读批量计划；start_batch 启动后台批量作业；get_progress 轻量进度/长轮询；get_result 分页结果；cancel_batch 取消；advance_batch 有界时间片推进。',
          },
          jobId: {
            type: 'string',
            description: '批量作业 id（start_batch 返回）。get_progress/get_result/cancel_batch/advance_batch 必填。',
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                bvid: { type: 'string' },
                title: { type: 'string' },
                sourceId: { type: 'string' },
                templateId: { type: 'string' },
              },
              required: ['bvid'],
              additionalProperties: false,
            },
            description: '仅 start_batch 可选：显式指定要跑的条目（结构上限 1000 项，每项 bvid 必须是合法 BV 号 BV+10 位字符；内部按 bvid 去重并自动跳过其它未完结批次已在处理的 BV，跳过数见 skippedInFlightCount）。每个作业共享模型调用预算 editorial.runtime.maxModelCallsPerBatch（默认 200 次调用，可在设置调整）；预算耗尽时作业在边界停止并返回 EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED，尚未执行的条目标为 cancelled（BATCH_BUDGET_PAUSED）且不会进死信，可用新的 start_batch 继续剩余条目；预计调用多的批次仍建议拆小。省略 items 时按当前收藏夹与规则走确定性计划。',
          },
          idempotencyKey: {
            type: 'string',
            description: '仅 start_batch 可选：显式幂等键（≤200 字符）。传显式键时相同键（含已终态旧作业）返回已有 jobId 并标 deduplicated:true（终态作业提示需 forceNew:true 才另起），且优先走幂等命中不做在跑过滤；省略该键时自动键只对「未完成在跑」的同计划作业去重并跳过其它在跑批次的 BV，取消或跑完后再次 start_batch 会正常新建作业。注意：不同显式幂等键代表两个独立批次（同一 BV 跨批进度各自记录，orchestrator 层仍有同 BV 在飞合并与指纹缓存保护，watch 预留也始终防止与 poll 重叠）。',
          },
          forceNew: {
            type: 'boolean',
            description: '仅 start_batch：为 true 时即使有相同幂等键的已有作业也另起新作业（默认 false）。',
          },
          manual: {
            type: 'boolean',
            description: '仅 plan_batch/start_batch 计划模式：默认 true（包含未勾选自动笔记的收藏夹、不消费自动基线）；false 时按 autoNote 勾选与基线规则。',
          },
          batchLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 1000,
            description: '仅 plan_batch/start_batch 计划模式可选：最多计划多少条待处理视频（精确条数，不受单轮 99 上限影响；超出部分计入 skipsByReason.LIMIT）。不传则不设条数上限（单批结构上限 1000 条）。每作业共享模型调用预算 editorial.runtime.maxModelCallsPerBatch（默认 200 次调用）；预算耗尽时作业在边界停止并返回 EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED，未执行条目为 cancelled（BATCH_BUDGET_PAUSED）可用新的 start_batch 继续；可先看返回的 batchModelCallBudget/budgetHint 拆批。',
          },
          itemsLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: '仅 plan_batch：返回 items 预览的最大条数（默认 50，上限 200；未传时可用共享参数 limit 指定），完整规模看 plannedCount/planHash。',
          },
          planHash: {
            type: 'string',
            description: '仅 start_batch 传显式 items 时可选：把 plan_batch 的 planHash 带入幂等哈希，避免不同批次顺序碰撞。',
          },
          itemStatus: {
            type: 'string',
            enum: ['pending', 'running', 'done', 'failed', 'skipped', 'cancelled'],
            description: '仅 get_result 可选：按条目状态过滤后分页（不传则不过滤；建议作业终态后分页读取完整结果）。',
          },
          cursor: {
            oneOf: [{ type: 'integer', minimum: 0 }, { type: 'string' }],
            description: '仅 get_result 可选：翻页偏移（上次返回的 nextCursor 原样回传即可）。',
          },
          waitMs: {
            type: 'integer',
            minimum: 0,
            maximum: 30000,
            description: '仅 get_progress 可选：长轮询等待毫秒数（0–30000，默认 20000）。有任何条目状态推进立即提前返回；0 表示立即读取当前快照。',
          },
          dryRun: {
            type: 'boolean',
            description: '只算不做，默认 false（仅 action:"cycle"）。',
          },
          refresh: {
            type: 'boolean',
            description:
              '为 true 时本轮先读一次收藏夹再计划（dryRun 下也只读不写）；默认 false 只读本地缓存（仅 action:"cycle"）。',
          },
          folderIds: {
            type: 'array',
            items: { type: 'string' },
              description: '只跑指定收藏夹（数字 sourceId）；cycle 不传处理所有收藏夹，plan_batch/start_batch 不传规划全部本地收藏夹。',
          },
          mode: {
            type: 'string',
            enum: ['auto', 'backfill'],
            description: "仅 action:\"cycle\"：auto 按规则；backfill 对首次运行的收藏夹补做已有视频。",
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'cycle：本轮最多成功写成笔记或评估后不收的条数（1–99，默认取规则上限）；get_result：分页条数（1–200，默认 50）；plan_batch：未传 itemsLimit 时作为 items 预览条数（1–200，默认 50；itemsLimit 优先，plannedCount/batchLimit 不受影响）。',
          },
          maxDurationMs: {
            type: 'integer',
            minimum: AGENT_POLL_BUDGET_MIN_MS,
            maximum: AGENT_POLL_BUDGET_MAX_MS,
            description: 'cycle：单次最多运行毫秒数，默认 180000（3 分钟，低于缓存 TTL）。advance_batch：本次有界推进毫秒数，默认 30000、范围 1000–120000。',
          },
          concurrency: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            description: 'cycle：同一收藏夹内并发处理视频数（1–8，默认读 editorial.runtime.concurrency=3）。批量作业：并发 1–4（默认取运行并发并夹逼到 1–4）。',
          },
          forceRetry: {
            type: 'boolean',
            description: '为 true 时忽略失败退避（RETRY_PENDING）与死信（DEAD_LETTER）立即重跑这些视频；dryRun:true 下同样预览这些条目。默认 false。',
          },
          skipsLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: '本次返回的 skipped 明细最大条数（默认 50）。返回的 skipsByReason 始终是整轮跳过原因的完整计数，不受分页影响。',
          },
          skipsCursor: {
            type: 'string',
            description: 'skipped 翻页游标（上次返回的 skipsNextCursor 原样回传）。传非空游标时只读最近一次 poll 的内存缓存切片，绝不重新执行轮询；无缓存/超时返回 POLL_CURSOR_CACHE_MISS。',
          },
          baselineLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 500,
            description: 'baselineSkipped 明细独立分页的最大条数（默认 50）。',
          },
          baselineCursor: {
            type: 'string',
            description: 'baselineSkipped 独立翻页游标（上次返回的 baselineNextCursor 原样回传）。传非空游标同样只读最近一次 poll 缓存，不重跑轮询。',
          },
          source: sourceParameter,
        },
        additionalProperties: false,
      },
      output: { schema: pollOutputSchema, render: renderJson },
      execute: executePoll,
    },
    {
      name: 'bili_notes.library',
      description:
        '在对话内管理已生成的知库笔记、快照与资料库维护；它调用面板 HTTP 相同的后端 dispatchAction（同一校验/存储/生命周期），不打开设置页、不用 CUA/截图/键鼠，也不用直连文件或 API。action 与 payload 要点：' +
        '读取：bootstrap{}（Agent 侧返回精简只读状态 minimal:true，refresh 是同一动作的别名；面板界面自行读完整首屏）；list_notes{filter?,collectionId?,limit?,cursor?,includeBody?}（payload.filter 支持字符串 bvid（如 "BV1xx411c7mD"）或关键词，或对象 {bvid,query,templateId,collectionId}；默认只回摘要：id/title/bvid/模板/templateId/时间/归属/导语前 200 字并带 total/returned/limit/cursor/nextCursor/hasMore，limit 默认 50 上限 200，翻页把 nextCursor 原样传给 cursor；不含正文/claims/证据，全文用 get_note）；get_note{id,fields?}（payload.fields 支持 "meta"|"outline"|"claims"|"body" 的数组或单字符串做轻量投影，未传 fields 返回完整 note、revision、editable；投影也保留 revision 与 id）；list_assessments{status?,limit?}；list_note_versions{noteId}；list_note_trash{}；export_note{noteId,format?markdown|html,versionId?}；export_bundle{noteId,bundleId?}；get_snapshot{noteId?或bvid?,p?,capturedAt?,section?}；evidence_frame{noteId,claimId?或sec?}（只返回 framePath 等元数据，用宿主 read_image 查看 framePath）；video_ticket{noteId,v?}（本地原片只读临时播放票据）；list_collections{}；get_collection{id}；account_status{}；list_account_groups{}；list_account_local_assets{}。' +
        '编辑/生命周期：update_note_details{noteId,baseRevision,title?,personalNote?}（先用 get_note 取当前 revision 作 baseRevision）；trash_note{noteId,baseRevision}；restore_note_from_trash{trashId}；purge_note_from_trash{trashId}（永久删除）；restore_note_version{noteId,versionId}；reapply_template{noteId,templateId?}；import_bundle{path}；prune_snapshots{}（默认只预览，confirm:true 才真删）。后端要求确认的动作必须在顶层传 confirm:true（会注入 payload.confirm），并先向用户说明影响取得明确同意。' +
        '快照/同步/语音：refresh_snapshot{noteId,mode?full|video,includeVideo?}；sync_favorites{folderId?}；favorite_duplicates{}；reconcile_collections{}；speech_status{}；speech_prepare{providerId,downloadSource?}；speech_cancel{providerId}；speech_remove_model{providerId}。' +
        '整理/清理/调位：organize_favorites 先用 payload:{dryRun:true,policy:"ask"|"keep-one",keep?,targetByBvid?} 只读预览；真正执行须 payload:{dryRun:false,planId,policy,keep?,targetByBvid?} 且顶层 confirm:true，后端重新读账号、校验计划、走写授权/写闸/日志/回滚；remove_account_local_assets{mid,noteIds,collectionIds} 永久删除指定本地笔记与收藏夹，须顶层 confirm:true；update_workspace_location{path,name} 会移动整个数据根并编辑宿主插件配置，只在用户明确要求时传顶层 confirm:true，返回 reloading:true 后由宿主重载。' +
        '安全白名单只含上述运行维护动作；set_gate、enable_write_grant/revoke_write_grant/begin_write_grant/confirm_write_grant、set_bili_cookie/clear_bili_cookie、login_qr/login_qr_poll、speech_set_api_key/speech_clear_api_key、set_settings、write_action、轮询 set 等不在本工具内：设置用 bili_notes.settings，账号列表/会话/写入/授权状态用 bili_notes.account，轮询用 bili_notes.rule/poll，模板/约定/技能用各自工具。权限开关与凭据录入/清除始终只由用户在设置页操作，工具会拒绝不能绕过。结果按真实 ok/code/冲突与部分成功如实汇报；失败时不要重试无法确定是否已生效的删除/导入/移动。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...LIBRARY_ACTIONS], description: '要执行的资料库动作，见工具说明。' },
          payload: { type: 'object', additionalProperties: true, description: '该动作的输入对象。list_notes 用 {filter?:字符串或{bvid,query}, limit?:1..200, cursor?:字符串, includeBody?}；get_note 用 {id, fields?:["meta"|"outline"|"claims"|"body"]}。其余字段见工具说明或后端返回的 id/revision/trashId/versionId。' },
          confirm: { type: 'boolean', description: '破坏/恢复/导入/永久清理/移动工作区动作必须显式 true；organize_favorites 真正执行（payload.dryRun:false）也需 true，只读预览不用。只应在用户明确同意后使用，会注入 payload.confirm。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: { schema: operationOutputSchema, render: renderJson },
      execute: executeLibrary,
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
      name: 'bili_notes.settings',
      description:
        '在对话内读取插件设置并修改获准的非模型配置；模型路由、思考强度、阶段启用开关、团队协作、备用策略及调用/重试预算只读，只有用户能在设置页修改；tier（editorial.synthesis.tier）与提示词（editorial.assessment.prompt / editorial.synthesis.prompt）属语义约束，Agent 修改前必须向用户说明影响并取得同意、传顶层 confirmSemanticChange:true 与 userIntent（≥6 字）。不要用 CUA、截图或键鼠操作设置页，也不要直接改配置文件。' +
        'action:"get"（默认）精简返回 settings（当前插件配置）与 editorial.settings/editorial.capabilities（stages 含各阶段 available、实际 provider/model/reasoningEffort/effortSource、失败 code/message 与 templateHash/templateUsesDefault）；sections 可选 settings/editorial/catalog/templates/all 数组——传 ["catalog"] 时在 editorial.catalog.providers[].models[].reasoning.efforts 给出各模型真实支持的推理等级与 defaultEffort（只回 catalog 块），传 ["templates"] 回完整提示词模板文本，传 ["all"] 回旧版全量形状。跟随宿主时 effortSource:"host" 并继承宿主当前等级（宿主未选等级时 effortSource:"model-default" 且不传 reasoningEffort），自定义模型的显式等级 effortSource:"explicit"。' +
        'action:"update" 需要 patch，只提交要改的字段，结构同 settings。Agent 可直接改的非模型策略白名单：reading、snapshot（hotCommentsLimit 1–100、videoBackupMode 等）、collections、transcript、versions、visual、assessment.threshold。语义约束字段 editorial.synthesis.tier、editorial.assessment.prompt、editorial.synthesis.prompt 需先向用户说明改动影响并取得明确同意，再传顶层 confirmSemanticChange:true 与 userIntent（用户原话或摘要 ≥6 字）才会保存（否则返回 SEMANTIC_SETTINGS_CONFIRM_REQUIRED 不保存并记审计）；放在 patch 内的确认字段无效。仅用户设置页可改：assessment/synthesis 的 enabled、model、reasoningEffort、teamCollaboration，以及 editorial.runtime 的 concurrency 1–8、modelTimeoutRetries 0–4、validationRetries 0–3、retryBackoffMs、circuitBreakerThreshold/CooldownMs、fallbackEnabled（默认 false）、fallbackModels（最多 4 个，仅显式开启后生效）、maxModelCallsPerRun 1–32（默认 8）、maxModelCallsPerBatch 1–5000（默认 200）。Agent 传入这些字段会得到 MODEL_POLICY_USER_ONLY 且不保存；不得绕过。' +
        '模型解析规则：provider/model 为 null 即“跟随宿主”，评估与成文都直接沿用宿主当前模型与思考等级；此时保存的 reasoningEffort 会被忽略，历史默认 low 不会发送到宿主模型，也不会造成等级不兼容。选择自定义模型后 reasoningEffort 才作为显式等级按宿主目录校验，不支持会返回 INVALID_EDITORIAL_MODEL_PROFILE 及可用等级，不会悄悄降级。action:"update" 成功默认只返回 persisted、changed（本次改动的字段路径）与 updatedAt，不再回显整份设置；需要完整配置或模型能力请另调 action:"get"，确需本次同时回显才传 includeSettings:true。仅非模型策略字段可在用户要求时最小修改并如实告知；模型策略只读，不存在“修复兼容错误”的自行改模型例外。模型不可用、额度不足或宿主不能保存时如实返回错误，等用户在设置页决定，不要假装成功。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'update'], description: 'get 读取设置与模型能力（默认精简）；update 校验并保存 patch。' },
          patch: { type: 'object', additionalProperties: true, description: 'update 时要改的设置；只含目标字段，例如 {"editorial":{"assessment":{"threshold":65}}}。不要把 confirmSemanticChange/userIntent 放进 patch。' },
          includeSettings: { type: 'boolean', description: '仅 update 用：默认 false，只回 changed 摘要；true 才在回执中附带 settings 与不含目录/提示词全文的精简 editorial。' },
          sections: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', enum: ['settings', 'editorial', 'catalog', 'templates', 'all'] },
            description: '仅 get 用：要返回的设置块数组。默认 ["settings","editorial"]（精简，不含模型目录与提示词全文）；传 ["catalog"] 只回模型目录（含推理等级 efforts），["templates"] 只回提示词全文，["all"] 回全量。',
          },
          confirmSemanticChange: {
            type: 'boolean',
            description: '仅 update 用：仅在用户明确同意修改 tier 或提示词时传 true，且必须同时传顶层 userIntent。放在 patch 内无效。',
          },
          userIntent: {
            type: 'string',
            description: '仅 update 用：用户要求改 tier/提示词的原话或意图摘要（至少 6 个字，最多记录前 500 字到审计日志）。',
          },
        },
        additionalProperties: false,
      },
      output: { schema: operationOutputSchema, render: renderJson },
      execute: executeSettings,
    },
    {
      name: 'bili_notes.account',
      description:
        '账号运行时工具：状态、已保存账号列表、按用户明确要求并确认的账号切换/退出/移除、真实账号写入、写入日志、只读核对、安全回滚与关注分组读取；这是账号会话与写入的唯一 Agent 入口，不要用 CUA、不要直连 B 站 API、不要读凭证或改 local 授权文件。' +
        'action:"status" 返回账号 status、写闸/授权 grant 与 actions（可用写动作）。action:"accounts" 列出已保存账号（不含 Cookie，等价于面板的账号列表）；action:"switch"/"logout"/"remove" 用于已保存账号的切换/退出/移除，switch/remove 需正整数 mid（先 accounts 取），三者都必须顶层 confirm:true 且只在用户明确要求时调用；它们是真实会话变更，会撤销当前写授权（logout 不带 mid 即退出当前账号）。action:"write" 需要 write 对象：{action, object 或 objects（最多 100，二选一）, idempotencyKey?}；会经过与设置页相同的写授权、账号写闸、串行队列、2–5 秒抖动、密钥不入日志、写后读回与审计日志。写动作对象：' +
        'fav-add{aid, folderId}；fav-remove{aid 或 bvid, folderId}；fav-move{bvid 或 aid, fromFolderId, toFolderId}；folder-create{title}；folder-rename{folderId,title}；folder-delete{folderId}；follow/unfollow{mid}；group-create{name}；group-rename{tagId,newName}；group-delete{tagId}；group-move{fid,fromTagId,toTagId}；toview-add{bvid}；toview-remove{bvid或aid}。' +
        '写授权默认关闭、只能由用户在设置页确认开启；未开启时 write 会返回授权/写闸错误，把 status 的真实结果告诉用户并请其本人开启，绝不代点开关、不改授权文件；完成后也不要自动关闭。账号切换/退出/移除只在用户明确要求时按上述确认规则执行，完成后用 accounts/status 读回并如实告知；若用户要求重新开启授权或录入凭据，请其本人到设置页操作。批量可用 objects 顺序提交或逐条确认；遇到 ok:false、未知结果或部分成功不要盲目重试，先 action:"journal"（可带 limit/cursor；返回 entries/folded/rollbackableBatches）看日志，用 action:"reconcile" 带 seq 或 operationId 只读核对，action:"rollback" 带 batchId 回滚可逆批次，或 action:"relation_groups" 读关注分组。' +
        '写入完成要报告真实 ok/code/outcome、成功/失败/未定数量与可读回结果；不要在未确认结果时声称任务成功或完整完成。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'accounts', 'switch', 'logout', 'remove', 'write', 'journal', 'reconcile', 'rollback', 'relation_groups'], description: '默认 status；accounts 读取已保存账号；switch/logout/remove 需 confirm:true 且只在用户明确要求时用；write 执行账号写入；其余为审计/核对/回滚/分组读取。' },
          write: {
            type: 'object',
            additionalProperties: false,
            description: 'action:write 的写入请求。action 必填；object 与 objects 二选一。fav-add/fav-remove 需要数字 aid（fav-remove 可给 bvid）与 folderId。',
            properties: {
              action: { type: 'string', enum: [...WRITE_ACTION_LIST] },
              object: { type: 'object', additionalProperties: true },
              objects: { type: 'array', items: { type: 'object', additionalProperties: true }, maxItems: 100 },
              idempotencyKey: { type: 'string', minLength: 1, maxLength: 256, description: '可选幂等键；同一 key 在未知结果未核清前不能在插件内重用。' },
            },
            required: ['action'],
          },
          seq: { type: 'integer', minimum: 1, description: 'reconcile 要核对的写入日志 seq。' },
          operationId: { type: 'string', description: 'reconcile 要核对的 operationId（与 seq 二选一）。' },
          batchId: { type: 'string', description: 'rollback 要撤销的 batchId，从 journal 的 rollbackableBatches 取。' },
          limit: { type: 'integer', minimum: 1, maximum: 500, description: 'journal 返回条数，默认 100。' },
          cursor: { type: 'string', description: 'journal 翻页游标。' },
          mid: { type: 'integer', minimum: 1, description: '已保存账号的 mid；switch/remove 必填，logout 可选（省略退出当前账号）。' },
          confirm: { type: 'boolean', description: 'switch/logout/remove 必须显式 true，且只在用户明确要求后传。' },
        },
        additionalProperties: false,
      },
      output: { schema: operationOutputSchema, render: renderJson },
      execute: executeAccount,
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
