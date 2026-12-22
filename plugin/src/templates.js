/**
 * dsh-zhiku template subsystem (P1 data layer).
 *
 * A template = `templates/<id>.json` (id/name/kind/when/fields/evidence/prompt)
 * plus `templates/<id>.prompt.md` (the Chinese filling instructions handed to
 * the model). Five built-in templates are seeded on first boot; DeepSeek or
 * the user may add/edit templates, always validated here before writing.
 *
 * Overwrites back up the previous pair into `templates/.history/` (latest 10
 * per id and extension) and append one JSON line to `local/templates.log`
 * (id, time, hash, action only — never prompt text or user prose).
 *
 * Pure ESM, node: built-ins only. Business failures return `{ ok: false, code }`.
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  TEMPLATE_ID_RE,
  assertCredentialFree,
  canonicalJson,
  safeJsonRead,
  sha256,
  writeFileAtomic,
} from './contracts.js'
import {
  PathError,
  templateFile,
  templateHistoryFile,
  templatePromptFile,
} from './paths.js'
// N-05: the optimistic-lock / confirmation / structured-error decisions come
// from the shared write contract, so templates, user skills and conventions
// expose the same code vocabulary (`TEMPLATE_STALE` ↔ `SKILL_STALE` ↔
// `CONVENTION_STALE`, …) and never report a write that did not happen.
import { checkVersion, requireConfirm } from './write-contract.js'

export { TEMPLATE_ID_RE }

/** Field types a template may declare. */
export const TEMPLATE_FIELD_TYPES = Object.freeze([
  'text',
  'list',
  'kv',
  'steps',
  'cautions',
  'checklist',
  'ingredients',
  'table',
  'two_col',
  'scores',
  'notice',
])

/** Caution kinds — conflict or pending only (never a settled conclusion). */
export const CAUTION_KINDS = Object.freeze(['conflict', 'pending'])

/** Recipe ingredient categories. Every row must carry name, amount and prep. */
export const INGREDIENT_CATEGORIES = Object.freeze(['主料', '配菜', '辅料', '调料', '食材'])

export const TEMPLATE_HISTORY_KEEP = 10

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0

const FIELD_KEY_RE = /^[a-z][A-Za-z0-9_]{0,39}$/

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

// ---------------------------------------------------------------------------
// Built-in templates (field blueprint: explore/reading-modes/app-prototype.html)
// ---------------------------------------------------------------------------

const WRITING_STEPS = `先确认知库设置里的“收录判断”和“多信源整合”开关：
- 任一开关已打开：直接调用 \`bili_notes.run({ request })\`（可选 templateId 作模板建议）。服务端会后台调用当前默认 DeepSeek 模型，先轻量收料、按设置档位取字幕/弹幕/评论/联网外部信源，再判断是否值得写并整合成文。不要先 brief，也不要由调用方传 title/overview/claims/templateData（会被拒绝）。若返回 mode:"skipped"、created:false、assessment、notice，说明未达到阈值或材料不足，没有生成笔记/快照/原片；请把 notice 和理由如实告诉用户，不要当成功，也不要另写一份补上。模型或检索失败是 ok:false（可重试），不是“不值得”。
- 两个新开关都关闭：仍按旧的两步调用 bili_notes.run：
1. 先调用 \`bili_notes.run({ request, brief: true })\` 只读取数，阅读返回的 \`brief.video\`、\`brief.transcript\`（字幕原文，过长会截断并标 truncated）与 \`brief.candidates\`（确定性候选要点，含 claimId/start/end/highRisk）。
2. 再调用 \`bili_notes.run({ request, title, overview, claims, templateId, templateData })\` 写作。

写作入参约束：
- \`title\`：4–60 字（建议 4–20 字），短而准，突出对象 + 场景，不要把一串步骤或形容堆进标题；不含时间码/URL/BV，不合法会被忽略并返回 warning \`TITLE_REJECTED\`。
- \`overview\`：≤240 字，不含时间码/URL/BV；不合法返回 \`OVERVIEW_REJECTED\`。
- \`claims\`：至少 3 条，按内容需要写足（不设硬上限，安全上限 200 条），每条 \`{ "text": "用自己的话写的要点（6–90 字，不含时间码/URL/BV）", "quote": "字幕原文，可逐行复制 brief.transcript；多行用换行分隔" }\`。quote 必须与该视频字幕原文匹配；任一条对不上、重复或不纯会整批回退到确定性要点并返回 \`WRITING_FALLBACK\`。步骤较多的做法型笔记可为每个步骤各写一条，不要为凑数重复。
- \`templateData\` 的 \`claimId\` 必须指向最终 note.claims 的 id（如 claim_1）；高风险要点即使改写了措辞，没有第二来源仍保持待核。`

const RECIPE_PROMPT = `# 做法型模板（recipe）· 给 DeepSeek 的填写说明

把这一期整理成「做法型」笔记：目标是让没看视频的人也能照着做。${WRITING_STEPS}

## 标题与导语
- \`title\`：**只写「菜名 + 场景」**，如「红烧肉家常做法」「红烧肉商用做法」「番茄炒蛋便当做法」，一般 4–16 字；不要把步骤、火候或“软烂入味”等形容堆进标题。
- \`overview\`：1–2 句写清这份做法讲什么、适合什么场景，≤120 字；不写时间码/URL/BV。

第二步要传 \`templateId: "recipe"\` 与 \`templateData\`（key 只能使用下面列出的字段）。

## 字段（templateData）
- \`outcome\`（text，必填）：**一句话要点**（不是成品结果/夸赞）。用一句话串起最关键的做法主干，不加“就能做出/成品如何”等结果句；例如「选好五花肉，先烫皮再焯水，煸出油脂后炒糖色、下料慢炖四十分钟，最后大火收汁」。
- \`ingredients\`（ingredients，必填，不设项数上限；按实际用料逐项列全）：**逐项列全所有用料**，每项 \`{ "category": "主料|配菜|辅料|调料|食材", "name": "食材或调料名", "amount": "分量", "prep": "处理", "claimId": "claim_1" }\`：
  * 必须同时写出 \`name\`（食材）、\`amount\`（分量）、\`prep\`（食材处理：切法/切配大小/去皮/焯水前处理/下锅前怎么处理等）；
  * 用 \`category\` 按「主料 / 配菜 / 辅料 / 调料 / 食材」归类（原片没有的类别就省略，不要硬凑）；主料是主要食材，配菜是搭配食材或料头，辅料是非调味的水等辅助用料，**调料是所有调味料（油、盐、糖、酒、醋、酱油、蚝油、鸡精、香辛料等）**，食材用于不属于前四类的其他用料；
  * **调料项的 \`prep\` 必须写清用途与使用时机**：腌制 / 焯水 / 煸炒 / 炒糖色 / 爆香 / 炖煮 / 收汁 / 出锅前等；同一种调料在不同阶段有不同用途时（例如一部分用来腌制、一部分用来烹饪），**分开列项**，各自写清分量与 \`prep\` 用途；
  * 同一种料在不同步骤用量或用途不同，分开列项（如冰糖炒糖色用一小把、炖煮再放几个）；不要用「焯水用料」「调味」「液体」「火候时间」这种大桶代替逐项明细；
  * 用量以原片为准：有明确数就说清（两条、两根、一勺、一罐、一小把……），原片只说适量的写「适量」，不要编造具体克数；
  * 尽量每项写 \`claimId\` 指向来源要点（至少主料与关键调料要写），不得引用不存在的 id。
- \`params\`（kv，可选，不设硬性项数上限）：只放**非食材的关键参数**（火候、时长、温度、水量判断、份量），例如 \`{ "label": "火候", "value": "煸炒、熬糖色、炒香料用小火；慢炖转小火40分钟；最后大火收汁" }\`；不要把已在 ingredients 里的食材再抄一遍。
- \`steps\`（steps，必填，不设步数上限；按实际操作顺序拆细）：**写细，写到不看视频也能照着做**。每项 \`{ "n": 1, "title": "步骤名（4–10 字，如：烫皮去腥）", "text": "详细做法：写清动作、顺序、用量、火候、时长和颜色/状态判断", "detail": "补充提醒或易错点（可选）", "claimId": "claim_1" }\`：
  * 每个关键动作尽量单独成步，不要几步压成一句；越具体越好，但要忠于原片字幕，原片没讲的细节不能编；
  * \`title\` 用短小的步骤名；\`text\` 写完整可执行的做法正文（可 40–140 字）；\`detail\` 可放判断标准/易错提醒；
  * 每一步都要有 \`claimId\`。步骤多时请相应多写 claims（不设硬上限），尽量每一步引用独立 claim，让时间码与字幕对得上。
- \`cautions\`（cautions）：只放两类内容——来源之间互相冲突（\`kind: "conflict"\`）和尚未核实的疑点（\`kind: "pending"\`）；每项 \`{ "kind": "conflict", "title": "争议点", "sides": ["原片说法", "其他来源说法"], "claimId": "claim_5" }\`。已核实的结论不得写进 cautions。
- \`practice\`（checklist）：已核验 / 待实践清单，\`{ "verified": 4, "todo": [{ "text": "待实践项", "done": false }], "reviewDate": "2026-12-23" }\`（reviewDate 可省）。

## 证据规则
- 每个带证据的要点都必须写 \`claimId\`，指向 note.claims 中已存在的结论 id（形如 \`claim_1\`）；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本、templateData 文本。
- \`outcome\` 和 \`ingredients\` 里原片没有依据的细节不要写；找不到证据的内容放进 cautions 的 \`kind: "pending"\`，来源互相矛盾的内容放进 \`kind: "conflict"\`，两边都保留、不选边。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写；需要逐字原文时交给笔记正文/claims 的引用证据。`

const OPINION_PROMPT = `# 拆解型模板（opinion）· 给 DeepSeek 的填写说明

把这一期整理成「观点拆解」笔记。${WRITING_STEPS}

第二步要传 \`templateId: "opinion"\` 与 \`templateData\`（key 只能使用下面列出的字段）。

## 字段（templateData）
- \`thesis\`（text，必填）：一句话写清作者的核心结论，用自己的话概括。
- \`arguments\`（list，3–5 条）：分论点，每项 \`{ "text": "分论点", "claimId": "claim_2" }\`，按论证顺序排列。
- \`counter\`（cautions）：反方观点或来源冲突，只允许 \`kind: "conflict"\`，每项 \`{ "kind": "conflict", "title": "争议点", "sides": ["作者说法", "反方说法"], "claimId": "claim_5" }\`。
- \`pending\`（cautions）：尚未核实的疑点，只允许 \`kind: "pending"\`，每项 \`{ "kind": "pending", "title": "疑点", "claimId": "claim_6" }\`（仅有单源时也要标待核）。
- \`questions\`（list，最多 3 条）：值得继续追问的延伸问题，不当作结论。

## 证据规则
- 每个要点都必须写 \`claimId\`，指向 note.claims 中已存在的结论 id；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- cautions 只放冲突（conflict）或待核（pending），不得写已核结论；两边冲突时都保留、不选边。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写。`

const REVIEW_PROMPT = `# 评测型模板（review）· 给 DeepSeek 的填写说明

把这一期整理成「评测 / 选型」笔记。${WRITING_STEPS}

第二步要传 \`templateId: "review"\` 与 \`templateData\`（key 只能使用下面列出的字段）。

## 字段（templateData）
- \`verdict\`（text，必填）：结论，写清适合谁、不适合谁，用自己的话概括。
- \`setup\`（kv，最多 4 项）：测试背景与条件，每项 \`{ "label": "测试时长", "value": "两周" }\`。
- \`results\`（table）：分项表现，每行 \`{ "dimension": "续航", "value": "约 8 小时", "note": "可省", "claimId": "claim_2" }\`。
- \`proscons\`（two_col）：优点与缺点，\`{ "pros": ["优点"], "cons": ["缺点"] }\`。
- \`scores\`（scores，最多 5 项）：分维度评分，每项 \`{ "label": "屏幕", "score": 8, "max": 10, "claimId": "claim_3" }\`。
- \`disclosure\`（notice，必填）：来源披露——是否含赞助、送测、自购或推广口播；按原片/简介如实写明，未提及就写「原片未披露」。

## 证据规则
- 每个带证据的要点都必须写 \`claimId\`，指向 note.claims 中已存在的结论 id；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- 来源冲突或单源未核的内容放进 cautions（\`kind: "conflict"\` 或 \`kind: "pending"\`），不写进 verdict/results 当作定论。
- 本模板没有允许照抄原文的字段：所有字段都用自己的话写。`

const CORNELL_PROMPT = `# 康奈尔式模板（cornell）· 给 DeepSeek 的填写说明

把这一期整理成「康奈尔式」学习笔记。${WRITING_STEPS}

第二步要传 \`templateId: "cornell"\` 与 \`templateData\`（key 只能使用下面列出的字段）。

## 字段（templateData）
- \`cues\`（list，最多 6 条）：线索问题，每项 \`{ "text": "这一节要回答的问题", "claimId": "claim_1" }\`。
- \`summary\`（text，必填，quote:false）：用自己的话写的摘要，**禁止连续照抄原文**（与任何 claim 文本/引用有 12 字以上连续相同片段会被校验拒绝）。
- \`excerpts\`（list，quote:true）：原文摘录，每项 \`{ "text": "逐字原文", "claimId": "claim_2" }\`，必须来自已有证据。
- \`doubts\`（list，最多 4 条）：我的疑问，尚未解决的内容放这里或 cautions。
- \`action\`（checklist）：行动项与复习日，\`{ "verified": 0, "todo": [{ "text": "行动项", "done": false }], "reviewDate": "2026-12-23" }\`。

## 证据规则
- 每个要点都必须写 \`claimId\`，指向 note.claims 中已存在的结论 id；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- 只有 \`excerpts\` 允许逐字摘录原文；\`summary\`、\`cues\`、\`doubts\`、\`action\` 必须用自己的话。
- 来源冲突或单源待核的内容放 cautions（\`kind: "conflict"\` / \`kind: "pending"\`），不要当定论。`

const TIMELINE_PROMPT = `# 时间轴型模板（timeline）· 给 DeepSeek 的填写说明

把这一期整理成「时间轴型」笔记。${WRITING_STEPS}

第二步要传 \`templateId: "timeline"\` 与 \`templateData\`（key 只能使用下面列出的字段）。

## 字段（templateData）
- \`guest\`（kv，最多 3 项）：嘉宾与话题，每项 \`{ "label": "嘉宾", "value": "姓名 · 身份" }\`。
- \`moments\`（list，必填，3–5 条）：时间轴节点，每项 \`{ "text": "这一段的要点", "claimId": "claim_1" }\`，按节目推进顺序排列（时间码由 claimId → anchors 给出，不要写进文本）。
- \`quotes\`（list，quote:true）：金句，每项 \`{ "text": "逐字金句", "claimId": "claim_2" }\`，必须逐字来自已有证据。
- \`links\`（list，最多 8 条）：节目里提到的资源/人名/书名（只写名称，不写 URL）。
- \`action\`（checklist）：听完后的行动点，\`{ "todo": [{ "text": "行动点", "done": false }] }\`。

## 证据规则
- 每个要点都必须写 \`claimId\`，指向 note.claims 中已存在的结论 id；不得编造 claimId，也不要把时间码或 URL 写进正文或 claim 文本。
- 只有 \`quotes\` 允许逐字摘录；其余字段用自己的话写。
- 来源冲突或单源待核的内容放 cautions（\`kind: "conflict"\` / \`kind: "pending"\`），不写成已核结论。`

const DEFAULT_TEMPLATE_DEFS = [
  {
    id: 'recipe',
    name: '做法型',
    kind: '教程 / 做法',
    when: ['教程', '做法', '菜谱', 'how-to', '步骤'],
    fields: [
      // outcome/ingredients are required by RECIPE_PROMPT for model-authored
      // notes, but stay optional to the validator so deterministic fallback
      // (reapply_template without model prose) never has to invent them.
      { key: 'outcome', label: '一句话要点', type: 'text' },
      { key: 'ingredients', label: '用料', type: 'ingredients', max: 200 },
      { key: 'params', label: '关键参数', type: 'kv', max: 50 },
      { key: 'steps', label: '步骤', type: 'steps', ordered: true, max: 100, anchor: 'timecode', required: true },
      { key: 'cautions', label: '注意事项', type: 'cautions', status: ['conflict', 'pending'] },
      { key: 'practice', label: '已核验 · 待实践', type: 'checklist', extra: 'reviewDate' },
    ],
    evidence: { anchor: 'required', status: ['verified', 'pending', 'conflict'], noAnchor: 'warn' },
    prompt: 'recipe.prompt.md',
    promptText: RECIPE_PROMPT,
  },
  {
    id: 'opinion',
    name: '拆解型',
    kind: '观点 / 拆解',
    when: ['观点', '分析', '科普', '为什么', '揭秘'],
    fields: [
      { key: 'thesis', label: '一句话结论', type: 'text', required: true },
      { key: 'arguments', label: '论点', type: 'list', min: 3, max: 5, anchor: 'timecode' },
      { key: 'counter', label: '反方与冲突', type: 'cautions', status: ['conflict'] },
      { key: 'pending', label: '待核疑点', type: 'cautions', status: ['pending'] },
      { key: 'questions', label: '延伸问题', type: 'list', max: 3 },
    ],
    evidence: { anchor: 'required' },
    prompt: 'opinion.prompt.md',
    promptText: OPINION_PROMPT,
  },
  {
    id: 'review',
    name: '评测型',
    kind: '评测 / 选型',
    when: ['评测', '测评', '对比', '选购', '值不值'],
    fields: [
      { key: 'verdict', label: '结论 · 适合谁 / 跳过谁', type: 'text', required: true },
      { key: 'setup', label: '测试背景', type: 'kv', max: 4 },
      { key: 'results', label: '分项表现', type: 'table', dimensions: true },
      { key: 'proscons', label: '优点 · 缺点', type: 'two_col' },
      { key: 'scores', label: '分维度评分', type: 'scores', max: 5 },
      { key: 'disclosure', label: '来源披露', type: 'notice', required: true },
    ],
    evidence: { anchor: 'required', disclosure: 'mandatory' },
    prompt: 'review.prompt.md',
    promptText: REVIEW_PROMPT,
  },
  {
    id: 'cornell',
    name: '康奈尔式',
    kind: '读书 / 学习',
    when: ['读书', '课程', '讲座', '学习', '书评'],
    fields: [
      { key: 'cues', label: '线索问题', type: 'list', max: 6 },
      { key: 'summary', label: '摘要（自己的话）', type: 'text', required: true, quote: false },
      { key: 'excerpts', label: '原文摘录', type: 'list', anchor: 'timecode', quote: true },
      { key: 'doubts', label: '我的疑问', type: 'list', max: 4 },
      { key: 'action', label: '行动项 · 复习日', type: 'checklist', extra: 'reviewDate' },
    ],
    evidence: { anchor: 'required', quote: 'verbatim' },
    prompt: 'cornell.prompt.md',
    promptText: CORNELL_PROMPT,
  },
  {
    id: 'timeline',
    name: '时间轴型',
    kind: '访谈 / 播客',
    when: ['访谈', '播客', '圆桌', '对话', '对谈'],
    fields: [
      { key: 'guest', label: '嘉宾与话题', type: 'kv', max: 3 },
      { key: 'moments', label: '时间轴节点', type: 'list', min: 3, max: 5, anchor: 'timecode', required: true },
      { key: 'quotes', label: '金句', type: 'list', anchor: 'timecode', quote: true },
      { key: 'links', label: '提到的资源', type: 'list', max: 8 },
      { key: 'action', label: '行动点', type: 'checklist' },
    ],
    evidence: { anchor: 'required' },
    prompt: 'timeline.prompt.md',
    promptText: TIMELINE_PROMPT,
  },
]

/** The five built-in templates, frozen. `prompt` points at `<id>.prompt.md`;
 *  `promptText` carries the Chinese instructions written to that file. */
export const DEFAULT_TEMPLATES = deepFreeze(
  DEFAULT_TEMPLATE_DEFS.map((def) => ({
    id: def.id,
    name: def.name,
    kind: def.kind,
    when: def.when.slice(),
    fields: def.fields.map((field) => ({ ...field, ...(Array.isArray(field.status) ? { status: field.status.slice() } : {}) })),
    evidence: { ...def.evidence },
    prompt: def.prompt,
    promptText: def.promptText,
  })),
)

export const DEFAULT_TEMPLATE_IDS = Object.freeze(DEFAULT_TEMPLATES.map((template) => template.id))

function defaultTemplateOf(id) {
  return DEFAULT_TEMPLATES.find((template) => template.id === id) ?? null
}

// ---------------------------------------------------------------------------
// Normalization / validation
// ---------------------------------------------------------------------------

function normalizeField(field) {
  if (!isPlainObject(field)) return field
  return {
    ...field,
    ...(Array.isArray(field.status) ? { status: field.status.slice() } : {}),
  }
}

/** Keep only the canonical template keys; `prompt` always points at
 *  `<id>.prompt.md` whatever the caller supplied. */
function pickTemplate(def) {
  const row = isPlainObject(def) ? def : {}
  const id = typeof row.id === 'string' ? row.id : ''
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    when: Array.isArray(row.when) ? row.when.slice() : row.when === undefined ? [] : row.when,
    fields: Array.isArray(row.fields) ? row.fields.map(normalizeField) : row.fields,
    evidence: isPlainObject(row.evidence) ? { ...row.evidence } : row.evidence === undefined ? {} : row.evidence,
    prompt: id ? `${id}.prompt.md` : row.prompt,
  }
}

/**
 * Validate one template definition. Never throws.
 *
 * @param {unknown} template
 * @returns {{ ok: boolean, errors: Array<{code: string, path: string, message: string}>, template?: object }}
 */
export function validateTemplate(template) {
  const errors = []
  const push = (code, pathName, message) => errors.push({ code, path: pathName, message })

  if (!isPlainObject(template)) {
    push('TEMPLATE_TYPE', 'template', 'template must be an object')
    return { ok: false, errors }
  }
  if (typeof template.id !== 'string' || !TEMPLATE_ID_RE.test(template.id)) {
    push('INVALID_TEMPLATE_ID', 'id', 'id must be a lowercase slug such as recipe (max 40 chars)')
  }
  if (!isNonEmptyString(template.name)) {
    push('TEMPLATE_NAME', 'name', 'name must be a non-empty string')
  }
  if (!isNonEmptyString(template.kind)) {
    push('TEMPLATE_KIND', 'kind', 'kind must be a non-empty string')
  }
  if (template.when !== undefined) {
    if (!Array.isArray(template.when)) {
      push('TEMPLATE_WHEN', 'when', 'when must be an array of keywords')
    } else {
      template.when.forEach((word, index) => {
        if (!isNonEmptyString(word)) {
          push('TEMPLATE_WHEN', `when[${index}]`, 'when entries must be non-empty strings')
        }
      })
    }
  }
  if (template.evidence !== undefined) {
    if (!isPlainObject(template.evidence)) {
      push('TEMPLATE_EVIDENCE', 'evidence', 'evidence must be an object')
    } else {
      const evidence = template.evidence
      for (const key of ['anchor', 'noAnchor', 'disclosure', 'quote']) {
        if (evidence[key] !== undefined && typeof evidence[key] !== 'string') {
          push('TEMPLATE_EVIDENCE', `evidence.${key}`, `${key} must be a string`)
        }
      }
      if (evidence.status !== undefined && !Array.isArray(evidence.status)) {
        push('TEMPLATE_EVIDENCE', 'evidence.status', 'status must be an array')
      }
    }
  }
  if (!Array.isArray(template.fields) || template.fields.length === 0) {
    push('TEMPLATE_FIELDS', 'fields', 'fields must be a non-empty array')
    return { ok: false, errors }
  }
  const seenKeys = new Set()
  template.fields.forEach((field, index) => {
    const base = `fields[${index}]`
    if (!isPlainObject(field)) {
      push('TEMPLATE_FIELD_TYPE', base, 'field must be an object')
      return
    }
    if (typeof field.key !== 'string' || !FIELD_KEY_RE.test(field.key)) {
      push('TEMPLATE_FIELD_KEY', `${base}.key`, 'field key must match /^[a-z][A-Za-z0-9_]{0,39}$/')
    } else if (seenKeys.has(field.key)) {
      push('TEMPLATE_FIELD_DUPLICATE_KEY', `${base}.key`, `field key ${field.key} is duplicated`)
    } else {
      seenKeys.add(field.key)
    }
    if (!isNonEmptyString(field.label)) {
      push('TEMPLATE_FIELD_LABEL', `${base}.label`, 'field label must be a non-empty string')
    }
    if (!TEMPLATE_FIELD_TYPES.includes(field.type)) {
      push(
        'TEMPLATE_FIELD_TYPE',
        `${base}.type`,
        `field type must be one of ${TEMPLATE_FIELD_TYPES.join(', ')}`,
      )
    }
    for (const flag of ['required', 'ordered', 'quote', 'dimensions']) {
      if (field[flag] !== undefined && typeof field[flag] !== 'boolean') {
        push('TEMPLATE_FIELD_FLAG', `${base}.${flag}`, `${flag} must be a boolean`)
      }
    }
    for (const limit of ['min', 'max']) {
      if (field[limit] !== undefined && (!Number.isInteger(field[limit]) || field[limit] < 0)) {
        push('TEMPLATE_FIELD_LIMIT', `${base}.${limit}`, `${limit} must be a non-negative integer`)
      }
    }
    if (
      Number.isInteger(field.min) &&
      Number.isInteger(field.max) &&
      field.min > field.max
    ) {
      push('TEMPLATE_FIELD_LIMIT', `${base}.min`, 'min must not exceed max')
    }
    if (field.status !== undefined) {
      if (!Array.isArray(field.status) || field.status.some((kind) => !CAUTION_KINDS.includes(kind))) {
        push('TEMPLATE_FIELD_STATUS', `${base}.status`, "status entries must be 'conflict' or 'pending'")
      }
    }
    if (field.anchor !== undefined && typeof field.anchor !== 'string') {
      push('TEMPLATE_FIELD_ANCHOR', `${base}.anchor`, 'anchor must be a string')
    }
  })
  const credentials = assertCredentialFree(template, 'template')
  if (!credentials.ok) {
    push('TEMPLATE_CREDENTIAL', credentials.path ?? 'template', 'templates must not store credentials')
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, errors, template: pickTemplate(template) }
}

// ---------------------------------------------------------------------------
// Hashing / versioning
// ---------------------------------------------------------------------------

/** Stable JSON of the template definition used for hashing. */
export function canonicalTemplateJson(template) {
  if (!isPlainObject(template)) throw new TypeError('template must be an object')
  return canonicalJson(pickTemplate(template))
}

/**
 * `sha256:<hex>` content version of a template object, JSON text or prompt
 * text. Objects are canonicalized (sorted keys) so formatting never changes
 * the version.
 */
export function templateVersionOf(contentOrText) {
  if (typeof contentOrText === 'string') {
    const trimmed = contentOrText.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (isPlainObject(parsed)) return sha256(canonicalTemplateJson(parsed))
      } catch {
        // Not JSON: hash the raw text below.
      }
    }
    return sha256(contentOrText)
  }
  return sha256(canonicalTemplateJson(contentOrText))
}

// ---------------------------------------------------------------------------
// templateData validation (against one template)
// ---------------------------------------------------------------------------

function claimIdSetOf(claims) {
  if (!Array.isArray(claims)) return null
  const set = new Set()
  for (const row of claims) {
    if (typeof row === 'string' && row) set.add(row)
    else if (isPlainObject(row) && typeof row.id === 'string' && row.id) set.add(row.id)
  }
  return set
}

function claimTextsOf(claims) {
  const texts = []
  if (!Array.isArray(claims)) return texts
  for (const row of claims) {
    if (typeof row === 'string' && row) texts.push(row)
    else if (isPlainObject(row)) {
      if (typeof row.text === 'string' && row.text) texts.push(row.text)
      if (typeof row.quote === 'string' && row.quote) texts.push(row.quote)
    }
  }
  return texts
}

function collectStrings(value, out = [], seen = new WeakSet()) {
  if (typeof value === 'string') {
    out.push(value)
    return out
  }
  if (value === null || typeof value !== 'object') return out
  if (seen.has(value)) return out
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen)
  } else {
    for (const child of Object.values(value)) collectStrings(child, out, seen)
  }
  return out
}

const COPY_GRAM = 12

/** True when `text` shares a run of COPY_GRAM+ non-whitespace characters with
 *  any claim text — the own-words guard for `quote: false` fields. */
function copiesClaimText(text, claimTexts) {
  const compact = String(text ?? '').replace(/\s+/g, '')
  if (compact.length < COPY_GRAM) return false
  const grams = new Set()
  for (const claimText of claimTexts) {
    const source = String(claimText ?? '').replace(/\s+/g, '')
    for (let index = 0; index + COPY_GRAM <= source.length; index += 1) {
      grams.add(source.slice(index, index + COPY_GRAM))
    }
  }
  if (grams.size === 0) return false
  for (let index = 0; index + COPY_GRAM <= compact.length; index += 1) {
    if (grams.has(compact.slice(index, index + COPY_GRAM))) return true
  }
  return false
}

function filled(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

/**
 * Validate `templateData` against a template definition, optionally checking
 * every `claimId` against the note's claims. Never throws.
 *
 * @param {object} template template definition (or readTemplate().template)
 * @param {unknown} data candidate templateData
 * @param {Array<string|{id: string, text?: string, quote?: string}>} [claims]
 * @returns {{ ok: boolean, errors: Array<{code: string, path: string, message: string}> }}
 */
export function validateTemplateData(template, data, claims) {
  const errors = []
  const seenErrors = new Set()
  const push = (code, pathName, message) => {
    const key = `${code}|${pathName}`
    if (seenErrors.has(key)) return
    seenErrors.add(key)
    errors.push({ code, path: pathName, message })
  }

  if (!isPlainObject(template) || !Array.isArray(template.fields) || template.fields.length === 0) {
    push('TEMPLATE_INVALID', 'template', 'template must define a non-empty fields array')
    return { ok: false, errors }
  }
  if (!isPlainObject(data)) {
    push('TEMPLATE_DATA_TYPE', 'templateData', 'templateData must be an object')
    return { ok: false, errors }
  }
  const knownClaims = claimIdSetOf(claims)

  const fields = template.fields.filter(isPlainObject)
  for (const field of fields) {
    const key = typeof field.key === 'string' ? field.key : ''
    if (!key) continue
    const base = `templateData.${key}`
    const value = data[key]
    if (!filled(value)) {
      if (field.required === true) {
        push('TEMPLATE_FIELD_REQUIRED', base, `field ${key} is required (${field.type ?? 'unknown'})`)
      }
      continue
    }
    const checkBounds = (length) => {
      if (Number.isInteger(field.min) && length < field.min) {
        push('TEMPLATE_FIELD_MIN', base, `field ${key} needs at least ${field.min} items`)
      }
      if (Number.isInteger(field.max) && length > field.max) {
        push('TEMPLATE_FIELD_MAX', base, `field ${key} allows at most ${field.max} items`)
      }
    }
    const type = field.type
    if (type === 'text' || type === 'notice') {
      if (!isNonEmptyString(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be a non-empty string`)
      }
      continue
    }
    if (type === 'list' || type === 'steps') {
      if (!Array.isArray(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be an array`)
        continue
      }
      checkBounds(value.length)
      value.forEach((item, index) => {
        const itemPath = `${base}[${index}]`
        if (typeof item === 'string') {
          if (!isNonEmptyString(item)) push('TEMPLATE_ITEM_INVALID', itemPath, 'list item must not be empty')
          return
        }
        if (!isPlainObject(item)) {
          push('TEMPLATE_ITEM_INVALID', itemPath, 'list item must be a string or object')
          return
        }
        const text = item.text ?? item.title ?? item.label
        if (!isNonEmptyString(text)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.text`, 'list item needs a non-empty text')
        }
        if (type === 'steps' && item.n !== undefined && (!Number.isInteger(item.n) || item.n < 1)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.n`, 'step number n must be a positive integer')
        }
      })
      continue
    }
    if (type === 'kv') {
      if (!Array.isArray(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be an array of {label, value}`)
        continue
      }
      checkBounds(value.length)
      value.forEach((item, index) => {
        const itemPath = `${base}[${index}]`
        if (!isPlainObject(item)) {
          push('TEMPLATE_ITEM_INVALID', itemPath, 'kv item must be an object {label, value}')
          return
        }
        const label = item.label ?? item.key
        if (!isNonEmptyString(label)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.label`, 'kv item needs a non-empty label')
        }
        const val = item.value
        if (!(isNonEmptyString(val) || (typeof val === 'number' && Number.isFinite(val)))) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.value`, 'kv item needs a string or number value')
        }
      })
      continue
    }
    if (type === 'ingredients') {
      if (!Array.isArray(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be an array of {category, name, amount, prep}`)
        continue
      }
      checkBounds(value.length)
      value.forEach((item, index) => {
        const itemPath = `${base}[${index}]`
        if (!isPlainObject(item)) {
          push('TEMPLATE_ITEM_INVALID', itemPath, 'ingredient item must be an object {category, name, amount, prep}')
          return
        }
        const category = typeof item.category === 'string' ? item.category.trim() : ''
        if (!INGREDIENT_CATEGORIES.includes(category)) {
          push(
            'TEMPLATE_ITEM_INVALID',
            `${itemPath}.category`,
            `ingredient category must be one of: ${INGREDIENT_CATEGORIES.join(' / ')}`,
          )
        }
        if (!isNonEmptyString(item.name)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.name`, 'ingredient item needs a non-empty name')
        }
        if (!isNonEmptyString(item.amount)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.amount`, 'ingredient item needs a non-empty amount')
        }
        if (!isNonEmptyString(item.prep)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.prep`, 'ingredient item needs a non-empty prep (handling)')
        }
      })
      continue
    }
    if (type === 'cautions') {
      if (!Array.isArray(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be an array`)
        continue
      }
      checkBounds(value.length)
      const allowed = Array.isArray(field.status) ? field.status : CAUTION_KINDS
      value.forEach((item, index) => {
        const itemPath = `${base}[${index}]`
        if (!isPlainObject(item)) {
          push('TEMPLATE_ITEM_INVALID', itemPath, 'caution item must be an object')
          return
        }
        if (!CAUTION_KINDS.includes(item.kind)) {
          push('TEMPLATE_CAUTION_KIND', `${itemPath}.kind`, "caution kind must be 'conflict' or 'pending'")
        } else if (!allowed.includes(item.kind)) {
          push('TEMPLATE_CAUTION_KIND', `${itemPath}.kind`, `field ${key} only allows kinds: ${allowed.join('/')}`)
        }
        if (!isNonEmptyString(item.title ?? item.text)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.title`, 'caution item needs a non-empty title')
        }
        if (item.sides !== undefined && !Array.isArray(item.sides)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.sides`, 'caution sides must be an array')
        }
      })
      continue
    }
    if (type === 'checklist') {
      const checkTodo = (todo, todoPath) => {
        if (!Array.isArray(todo)) {
          push('TEMPLATE_FIELD_TYPE', todoPath, 'checklist todo must be an array')
          return
        }
        todo.forEach((item, index) => {
          const itemPath = `${todoPath}[${index}]`
          if (typeof item === 'string') {
            if (!isNonEmptyString(item)) push('TEMPLATE_ITEM_INVALID', itemPath, 'todo item must not be empty')
            return
          }
          if (!isPlainObject(item) || !isNonEmptyString(item.text)) {
            push('TEMPLATE_ITEM_INVALID', itemPath, 'todo item needs a non-empty text')
          }
        })
      }
      if (Array.isArray(value)) {
        checkTodo(value, base)
        continue
      }
      if (!isPlainObject(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be a checklist object or array`)
        continue
      }
      if (value.todo !== undefined) checkTodo(value.todo, `${base}.todo`)
      if (value.verified !== undefined && (!Number.isInteger(value.verified) || value.verified < 0)) {
        push('TEMPLATE_ITEM_INVALID', `${base}.verified`, 'verified must be a non-negative integer')
      }
      if (value.reviewDate !== undefined && !isNonEmptyString(value.reviewDate)) {
        push('TEMPLATE_ITEM_INVALID', `${base}.reviewDate`, 'reviewDate must be a non-empty string')
      }
      continue
    }
    if (type === 'table') {
      if (!Array.isArray(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be an array of rows`)
        continue
      }
      checkBounds(value.length)
      value.forEach((row, index) => {
        if (!isPlainObject(row) && !Array.isArray(row)) {
          push('TEMPLATE_ITEM_INVALID', `${base}[${index}]`, 'table row must be an object or array')
        }
      })
      continue
    }
    if (type === 'two_col') {
      const okShape =
        (isPlainObject(value) && Object.values(value).every((column) => Array.isArray(column))) ||
        (Array.isArray(value) && value.length === 2 && value.every((column) => Array.isArray(column)))
      if (!okShape) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be { left: [], right: [] } or two arrays`)
      }
      continue
    }
    if (type === 'scores') {
      if (!Array.isArray(value)) {
        push('TEMPLATE_FIELD_TYPE', base, `field ${key} must be an array of scores`)
        continue
      }
      checkBounds(value.length)
      value.forEach((item, index) => {
        const itemPath = `${base}[${index}]`
        if (!isPlainObject(item)) {
          push('TEMPLATE_ITEM_INVALID', itemPath, 'score item must be an object')
          return
        }
        if (!isNonEmptyString(item.label ?? item.dimension)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.label`, 'score item needs a label')
        }
        const score = item.score ?? item.value
        if (typeof score !== 'number' || !Number.isFinite(score)) {
          push('TEMPLATE_ITEM_INVALID', `${itemPath}.score`, 'score item needs a finite number')
        }
      })
      continue
    }
    // Unknown types were rejected by validateTemplate; tolerate extra fields.
  }

  // Generic recursive rules: claimId must exist in claims; any nested
  // cautions[] item keeps kind conflict/pending.
  const walk = (value, pathName, seen = new WeakSet()) => {
    if (value === null || typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${pathName}[${index}]`, seen))
      return
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${pathName}.${key}`
      if (key === 'claimId') {
        if (!isNonEmptyString(child)) {
          push('TEMPLATE_ITEM_INVALID', childPath, 'claimId must be a non-empty string')
        } else if (knownClaims && !knownClaims.has(child)) {
          push('UNKNOWN_TEMPLATE_CLAIM', childPath, `claimId ${child} does not match a claim`, {
            claimId: child,
          })
        }
        continue
      }
      if (key === 'cautions' && Array.isArray(child)) {
        child.forEach((item, index) => {
          const itemPath = `${childPath}[${index}]`
          if (!isPlainObject(item)) {
            push('TEMPLATE_ITEM_INVALID', itemPath, 'caution item must be an object')
            return
          }
          if (!CAUTION_KINDS.includes(item.kind)) {
            push('TEMPLATE_CAUTION_KIND', `${itemPath}.kind`, "caution kind must be 'conflict' or 'pending'")
          }
        })
      }
      walk(child, childPath, seen)
    }
  }
  walk(data, 'templateData')

  // Own-words guard: quote:false fields must not copy claim text.
  const claimTexts = claimTextsOf(claims)
  if (claimTexts.length > 0) {
    for (const field of fields) {
      if (field.quote !== false) continue
      const key = typeof field.key === 'string' ? field.key : ''
      if (!key) continue
      const value = data[key]
      if (!filled(value)) continue
      const strings = collectStrings(value)
      if (strings.some((text) => copiesClaimText(text, claimTexts))) {
        push(
          'TEMPLATE_OWN_WORDS_COPIED',
          `templateData.${key}`,
          `field ${key} must be written in your own words; it copies a claim verbatim`,
        )
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

// ---------------------------------------------------------------------------
// Prompt helpers / brief
// ---------------------------------------------------------------------------

function ensureTrailingNewline(text) {
  const value = String(text ?? '')
  return value.endsWith('\n') ? value : `${value}\n`
}

function buildFallbackPrompt(template) {
  const row = isPlainObject(template) ? template : {}
  const fields = Array.isArray(row.fields) ? row.fields.filter(isPlainObject) : []
  const lines = [
    `# ${row.name ?? row.id ?? '模板'}（${row.id ?? 'template'}）· 给 DeepSeek 的填写说明`,
    '',
    `输出 \`templateId: "${row.id ?? ''}"\` 与 \`templateData\`，字段如下：`,
    '',
  ]
  for (const field of fields) {
    const flags = []
    if (field.required === true) flags.push('必填')
    if (field.quote === false) flags.push('必须用自己的话，禁止照抄原文')
    if (field.quote === true) flags.push('可逐字摘录')
    if (Number.isInteger(field.max)) flags.push(`最多 ${field.max}`)
    lines.push(`- \`${field.key}\`（${field.type}${flags.length ? '，' + flags.join('，') : ''}）：${field.label ?? ''}`)
  }
  lines.push(
    '',
    '## 证据规则',
    '- 每个带证据的要点写 `claimId`，指向 note.claims 里已有的结论 id，不得编造。',
    '- `cautions` 只放两类：`kind: "conflict"`（来源冲突）或 `kind: "pending"`（待核）；已核结论不写进去。',
    '- 不把时间码或 URL 写进正文/claim 文本。',
    '',
  )
  return lines.join('\n')
}

/** One-line summary for model prompts: id, name, kind, when and fields. */
export function templateBrief(template) {
  const row = isPlainObject(template) ? template : {}
  const when = Array.isArray(row.when)
    ? row.when.filter((word) => isNonEmptyString(word))
    : []
  const fields = Array.isArray(row.fields) ? row.fields.filter(isPlainObject) : []
  const fieldText = fields
    .map((field) => {
      const bits = []
      if (field.required === true) bits.push('必填')
      if (Number.isInteger(field.max)) bits.push(`max ${field.max}`)
      if (field.quote === false) bits.push('quote:false')
      if (field.quote === true) bits.push('quote:true')
      return `${field.key}(${[field.type, ...bits].filter(Boolean).join(',')})`
    })
    .join(' ')
  const parts = [
    `${row.id ?? '?'}「${row.name ?? ''}」`,
    `kind=${row.kind ?? ''}`,
  ]
  if (when.length) parts.push(`when=${when.join('/')}`)
  if (fieldText) parts.push(`fields: ${fieldText}`)
  return parts.join(' · ')
}

// ---------------------------------------------------------------------------
// Disk operations
// ---------------------------------------------------------------------------

function appendTemplateLog(paths, record) {
  const file = paths.templatesLogFile
  if (!file) return { ok: false, code: 'TEMPLATES_LOG_MISSING' }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        at: record.at,
        id: record.id,
        version: record.version ?? null,
        action: record.action,
      })}\n`,
      'utf8',
    )
    return { ok: true, path: file }
  } catch (cause) {
    return {
      ok: false,
      code: 'TEMPLATES_LOG_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

function resolveNowIso(now) {
  if (now === undefined || now === null) return new Date().toISOString()
  const value = typeof now === 'function' ? now() : now
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function utcHistoryStamp(date) {
  const iso = date.toISOString()
  return (
    iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + '-' +
    iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19)
  )
}

/** First unused history stamp for `id` (appends -2, -3 … on collision). */
function uniqueHistoryStamp(paths, id, date) {
  const base = utcHistoryStamp(date)
  for (let suffix = 1; suffix <= 99; suffix += 1) {
    const stamp = suffix === 1 ? base : `${base}-${suffix}`
    const jsonFile = templateHistoryFile(paths, id, stamp, 'json')
    const mdFile = templateHistoryFile(paths, id, stamp, 'md')
    if (!fs.existsSync(jsonFile) && !fs.existsSync(mdFile)) return stamp
  }
  return `${base}-${Date.now() % 1000}`
}

/** Keep only the newest TEMPLATE_HISTORY_KEEP backups per id and extension. */
function pruneTemplateHistory(paths, id) {
  const dir = paths.templatesHistoryDir
  for (const extension of ['json', 'md']) {
    let names = []
    try {
      const prefix = `${id}-`
      const suffix = `.${extension}`
      names = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
        .sort()
    } catch {
      continue
    }
    const excess = names.slice(0, Math.max(0, names.length - TEMPLATE_HISTORY_KEEP))
    for (const name of excess) {
      try {
        fs.rmSync(path.join(dir, name), { force: true })
      } catch {
        // Pruning is best effort; an old backup left behind is harmless.
      }
    }
  }
}

// Known untouched prompt files from earlier built-in recipe releases. Only an
// exact legacy prompt digest (plus the legacy field blueprint below) is
// refreshed automatically; customised templates and prompts stay untouched.
const LEGACY_RECIPE_PROMPT_DIGESTS = new Set([
  'sha256:87502c344855784b081098e7579b004be3e6b72d54a39f7e943e8c6efa07c634',
  'sha256:c52fcc98997c82696731233aa01e7c498886e9af9ffb4e333547c9183473b26e',
])

// 0.9.8's untouched v2 default (structured ingredients but small caps and no
// 调料 category) is also upgraded to the 0.9.9 prompt/caps.
const V2_RECIPE_PROMPT_DIGESTS = new Set([
  'sha256:9b0f791d066f6a953eaa0ac973e1f09550c13a61d31564d6874466c3717638f1',
])

function promptDigest(text) {
  return sha256(`${String(text ?? '').replace(/\r\n/g, '\n').trimEnd()}\n`)
}

function isLegacyBuiltinRecipe(template, promptText) {
  if (!isPlainObject(template) || template.id !== 'recipe' || !Array.isArray(template.fields)) {
    return false
  }
  const fields = template.fields.filter(isPlainObject)
  const keys = fields.map((field) => field.key).join('|')
  const types = fields.map((field) => field.type).join('|')
  const labels = fields.map((field) => field.label).join('|')
  const digest = promptDigest(promptText)
  if (
    keys === 'outcome|params|steps|cautions|practice' &&
    types === 'text|kv|steps|cautions|checklist' &&
    labels === '一句话结果|用料 · 关键参数|步骤|注意事项|已核验 · 待实践'
  ) {
    return LEGACY_RECIPE_PROMPT_DIGESTS.has(digest)
  }
  if (
    keys === 'outcome|ingredients|params|steps|cautions|practice' &&
    types === 'text|ingredients|kv|steps|cautions|checklist' &&
    labels === '一句话要点|用料|关键参数|步骤|注意事项|已核验 · 待实践'
  ) {
    return V2_RECIPE_PROMPT_DIGESTS.has(digest)
  }
  return false
}

/**
 * Seed the five built-in templates. Existing files are not overwritten, unless
 * the built-in recipe pair is still an untouched legacy default: 0.9.8
 * upgrades it to the structured ingredients + detailed steps blueprint.
 *
 * @returns {{ ok: boolean, created: string[], updated: string[], skipped: string[], errors?: Array<object> }}
 */
export function seedDefaultTemplates(paths, { now } = {}) {
  const created = []
  const updated = []
  const skipped = []
  const errors = []
  fs.mkdirSync(paths.templatesDir, { recursive: true })
  fs.mkdirSync(paths.templatesHistoryDir, { recursive: true })
  for (const def of DEFAULT_TEMPLATES) {
    const file = templateFile(paths, def.id)
    const promptFile = templatePromptFile(paths, def.id)
    let wrote = false
    let upgraded = false
    try {
      if (!fs.existsSync(file)) {
        writeFileAtomic(file, `${JSON.stringify(pickTemplate(def), null, 2)}\n`)
        wrote = true
      }
      if (!fs.existsSync(promptFile)) {
        writeFileAtomic(promptFile, ensureTrailingNewline(def.promptText))
        wrote = true
      }
      if (!wrote && def.id === 'recipe' && fs.existsSync(file) && fs.existsSync(promptFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
          const promptText = fs.readFileSync(promptFile, 'utf8')
          if (isLegacyBuiltinRecipe(parsed, promptText)) {
            writeFileAtomic(file, `${JSON.stringify(pickTemplate(def), null, 2)}\n`)
            writeFileAtomic(promptFile, ensureTrailingNewline(def.promptText))
            upgraded = true
          }
        } catch {
          // A malformed or custom pair is left exactly as the user has it.
        }
      }
    } catch (cause) {
      errors.push({
        id: def.id,
        code: cause instanceof PathError ? cause.code : 'TEMPLATE_SEED_FAILED',
        message: cause instanceof Error ? cause.message : String(cause),
      })
      continue
    }
    if (wrote) created.push(def.id)
    else if (upgraded) updated.push(def.id)
    else skipped.push(def.id)
  }
  return { ok: errors.length === 0, created, updated, skipped, ...(errors.length ? { errors } : {}) }
}

/**
 * Read one template and its prompt.
 *
 * @returns {{ok: true, template: object, prompt: string, version: string, file: string, promptFile: string, builtin: boolean}
 *   | {ok: false, code: 'TEMPLATE_NOT_FOUND'|'TEMPLATE_INVALID', message: string, errors: Array<object>}}
 */
export function readTemplate(paths, id) {
  if (typeof id !== 'string' || !TEMPLATE_ID_RE.test(id)) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: `invalid template id: ${typeof id === 'string' ? id : typeof id}`,
      errors: [{ code: 'INVALID_TEMPLATE_ID', path: 'id', message: 'id must be a lowercase slug' }],
    }
  }
  let file
  let promptFile
  try {
    file = templateFile(paths, id)
    promptFile = templatePromptFile(paths, id)
  } catch (cause) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: cause instanceof Error ? cause.message : String(cause),
      errors: [{ code: cause instanceof PathError ? cause.code : 'INVALID_TEMPLATE_PATH', path: 'id', message: String(cause?.message ?? cause) }],
    }
  }
  if (!fs.existsSync(file)) {
    return {
      ok: false,
      code: 'TEMPLATE_NOT_FOUND',
      message: `template ${id} does not exist`,
      errors: [{ code: 'TEMPLATE_NOT_FOUND', path: 'id', message: `template ${id} does not exist` }],
    }
  }
  const read = safeJsonRead(file)
  if (!read.ok) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: `could not read template ${id}: ${read.message}`,
      errors: [
        {
          code: read.code === 'PARSE_ERROR' ? 'TEMPLATE_PARSE_ERROR' : 'TEMPLATE_READ_ERROR',
          path: 'template',
          message: read.message,
        },
      ],
    }
  }
  const validation = validateTemplate(read.data)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: `template ${id} failed validation`,
      errors: validation.errors,
    }
  }
  if (validation.template.id !== id) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: `template file ${id}.json declares a different id`,
      errors: [
        {
          code: 'TEMPLATE_ID_MISMATCH',
          path: 'id',
          message: `file ${id}.json declares id ${String(validation.template.id)}`,
        },
      ],
    }
  }
  let prompt = ''
  try {
    if (fs.existsSync(promptFile)) prompt = fs.readFileSync(promptFile, 'utf8')
  } catch {
    prompt = ''
  }
  return {
    ok: true,
    template: validation.template,
    prompt,
    version: templateVersionOf(validation.template),
    file,
    promptFile,
    builtin: DEFAULT_TEMPLATE_IDS.includes(id),
  }
}

/**
 * List templates on disk. Invalid files are reported in `errors` and listed
 * with `valid: false` instead of failing the whole list.
 */
export function listTemplates(paths) {
  const templates = []
  const errors = []
  let names = []
  try {
    names = fs
      .readdirSync(paths.templatesDir)
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .sort()
  } catch {
    names = []
  }
  for (const name of names) {
    const id = name.slice(0, -'.json'.length)
    const builtin = DEFAULT_TEMPLATE_IDS.includes(id)
    if (!TEMPLATE_ID_RE.test(id)) {
      errors.push({ id, code: 'INVALID_TEMPLATE_ID', errors: [{ code: 'INVALID_TEMPLATE_ID', path: 'id', message: 'file name is not a valid template id' }] })
      templates.push({ id, name: '', kind: '', when: [], file: null, version: null, builtin, valid: false })
      continue
    }
    const result = readTemplate(paths, id)
    if (!result.ok) {
      errors.push({ id, code: result.code, errors: result.errors ?? [] })
      templates.push({
        id,
        name: '',
        kind: '',
        when: [],
        file: null,
        version: null,
        builtin,
        valid: false,
      })
      continue
    }
    templates.push({
      id,
      name: result.template.name,
      kind: result.template.kind,
      when: result.template.when,
      file: result.file,
      version: result.version,
      builtin: result.builtin,
      valid: true,
    })
  }
  return { ok: true, templates, errors }
}

/**
 * Create or update one template (and its prompt), keeping a history backup.
 * `baseVersion` enables optimistic concurrency (`TEMPLATE_STALE`).
 *
 * @returns {{ok: true, id: string, version: string, file: string, promptFile: string, historyFile: string|null}
 *   | {ok: false, code: string, message: string, currentVersion?: string|null, errors?: Array<object>}}
 */
export function saveTemplate(paths, { id, template, prompt, baseVersion, now } = {}) {
  if (typeof id !== 'string' || !TEMPLATE_ID_RE.test(id)) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_ID',
      message: 'template id must be a lowercase slug such as recipe (max 40 chars)',
      errors: [{ code: 'INVALID_TEMPLATE_ID', path: 'id', message: 'invalid template id' }],
    }
  }
  let raw = template
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch (cause) {
      return {
        ok: false,
        code: 'TEMPLATE_INVALID',
        message: `template is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        errors: [{ code: 'TEMPLATE_PARSE_ERROR', path: 'template', message: 'template is not valid JSON' }],
      }
    }
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: 'template must be an object',
      errors: [{ code: 'TEMPLATE_TYPE', path: 'template', message: 'template must be an object' }],
    }
  }
  const candidate = { ...raw, id, prompt: `${id}.prompt.md` }
  const validation = validateTemplate(candidate)
  if (!validation.ok) {
    return {
      ok: false,
      code: 'TEMPLATE_INVALID',
      message: `template ${id} failed validation`,
      errors: validation.errors,
    }
  }

  let file
  let promptFile
  try {
    file = templateFile(paths, id)
    promptFile = templatePromptFile(paths, id)
    fs.mkdirSync(paths.templatesDir, { recursive: true })
    fs.mkdirSync(paths.templatesHistoryDir, { recursive: true })
  } catch (cause) {
    return {
      ok: false,
      code: 'TEMPLATE_WRITE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }

  let current = null
  if (fs.existsSync(file)) {
    const existing = readTemplate(paths, id)
    if (existing.ok) current = existing
  }
  const currentVersion = current ? current.version : null
  const stale = checkVersion(baseVersion, currentVersion, 'TEMPLATE')
  if (stale) {
    return { ...stale, message: 'template changed since baseVersion; re-read before saving' }
  }

  // Back up the previous pair before overwriting.
  let historyFile = null
  try {
    const nowDate = new Date(resolveNowIso(now))
    const stamp = uniqueHistoryStamp(paths, id, nowDate)
    if (fs.existsSync(file)) {
      const target = templateHistoryFile(paths, id, stamp, 'json')
      fs.copyFileSync(file, target)
      historyFile = target
    }
    if (fs.existsSync(promptFile)) {
      fs.copyFileSync(promptFile, templateHistoryFile(paths, id, stamp, 'md'))
    }
  } catch (cause) {
    return {
      ok: false,
      code: 'TEMPLATE_HISTORY_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }

  let promptText
  if (typeof prompt === 'string' && prompt.trim().length > 0) {
    promptText = prompt
  } else if (fs.existsSync(promptFile)) {
    try {
      promptText = fs.readFileSync(promptFile, 'utf8')
    } catch {
      promptText = buildFallbackPrompt(validation.template)
    }
  } else {
    promptText = buildFallbackPrompt(validation.template)
  }

  const stored = pickTemplate(validation.template)
  const version = templateVersionOf(stored)
  const nowIso = resolveNowIso(now)
  try {
    writeFileAtomic(file, `${JSON.stringify(stored, null, 2)}\n`)
    writeFileAtomic(promptFile, ensureTrailingNewline(promptText))
  } catch (cause) {
    return {
      ok: false,
      code: 'TEMPLATE_WRITE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  pruneTemplateHistory(paths, id)
  appendTemplateLog(paths, { at: nowIso, id, version, action: 'save' })
  return { ok: true, id, version, file, promptFile, historyFile }
}

/**
 * Delete a user template. Built-in templates and referenced templates are
 * refused; the caller must pass `confirm: true`.
 */
export function deleteTemplate(paths, { id, confirm, referenced = 0, now } = {}) {
  if (typeof id !== 'string' || !TEMPLATE_ID_RE.test(id)) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_ID',
      message: 'template id must be a lowercase slug',
    }
  }
  if (DEFAULT_TEMPLATE_IDS.includes(id)) {
    return { ok: false, code: 'TEMPLATE_BUILTIN', id, message: `template ${id} is built in and cannot be deleted` }
  }
  if (confirm !== true) {
    return {
      ...requireConfirm(confirm, 'TEMPLATE', 'deleting a template requires confirm: true'),
      id,
    }
  }
  if (Number(referenced) > 0) {
    return {
      ok: false,
      code: 'TEMPLATE_IN_USE',
      id,
      referenced: Number(referenced),
      message: `template ${id} is referenced by ${Number(referenced)} note(s)`,
    }
  }
  let file
  let promptFile
  try {
    file = templateFile(paths, id)
    promptFile = templatePromptFile(paths, id)
  } catch (cause) {
    return {
      ok: false,
      code: cause instanceof PathError ? cause.code : 'TEMPLATE_WRITE_FAILED',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  const hasJson = fs.existsSync(file)
  const hasPrompt = fs.existsSync(promptFile)
  if (!hasJson && !hasPrompt) {
    return { ok: false, code: 'TEMPLATE_NOT_FOUND', id, message: `template ${id} does not exist` }
  }
  let version = null
  if (hasJson) {
    const existing = readTemplate(paths, id)
    if (existing.ok) version = existing.version
  }
  try {
    if (hasJson) fs.rmSync(file, { force: true })
    if (hasPrompt) fs.rmSync(promptFile, { force: true })
  } catch (cause) {
    return {
      ok: false,
      code: 'TEMPLATE_DELETE_FAILED',
      id,
      message: cause instanceof Error ? cause.message : String(cause),
    }
  }
  appendTemplateLog(paths, { at: resolveNowIso(now), id, version, action: 'delete' })
  return { ok: true, id }
}

export { defaultTemplateOf as defaultTemplate }
