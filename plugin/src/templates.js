/**
 * dsh-zhiku template subsystem (P1 data layer).
 *
 * A template = `templates/<id>.json` (id/name/kind/when/fields/evidence/prompt)
 * plus `templates/<id>.prompt.md` (the Chinese filling instructions handed to
 * the model). Seven built-in templates are seeded on first boot; DeepSeek or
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
import {
  CORNELL_PROMPT,
  EXPERIENCE_PROMPT,
  OPINION_PROMPT,
  RECIPE_PROMPT,
  REVIEW_PROMPT,
  TIMELINE_PROMPT,
  TUTORIAL_PROMPT,
} from './template-prompts.js'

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
      { key: 'ingredients', label: '用料', type: 'ingredients' },
      { key: 'params', label: '关键参数', type: 'kv' },
      { key: 'steps', label: '步骤', type: 'steps', ordered: true, anchor: 'timecode', required: true },
      { key: 'summary', label: '总结', type: 'text' },
      { key: 'cautions', label: '注意事项', type: 'cautions', status: ['conflict', 'pending'] },
      { key: 'practice', label: '已核验 · 待实践', type: 'checklist', extra: 'reviewDate' },
    ],
    evidence: { anchor: 'required', status: ['verified', 'pending', 'conflict'], noAnchor: 'warn' },
    prompt: 'recipe.prompt.md',
    promptText: RECIPE_PROMPT,
  },
  {
    id: 'tutorial',
    name: '教程型',
    kind: '教程 / 实操',
    when: ['教程', '教你', '入门', '保姆级', '实操', '手把手', '步骤', '指南', '攻略', '怎么', '如何', '安装', '部署', '配置', '搭建'],
    fields: [
      { key: 'outcome', label: '一句话要点', type: 'text', required: true },
      { key: 'prerequisites', label: '开始前的准备', type: 'list' },
      { key: 'principles', label: '原理与关键判断', type: 'list' },
      { key: 'params', label: '关键参数与规格', type: 'kv' },
      { key: 'steps', label: '操作步骤', type: 'steps', ordered: true, anchor: 'timecode', required: true },
      { key: 'summary', label: '总结', type: 'text' },
      { key: 'pitfalls', label: '避坑与提醒', type: 'list' },
      { key: 'practice', label: '学完自检 · 动手清单', type: 'checklist', extra: 'reviewDate' },
      { key: 'cautions', label: '冲突与待核', type: 'cautions', status: ['conflict', 'pending'] },
      { key: 'questions', label: '延伸问题', type: 'list' },
    ],
    evidence: { anchor: 'required', status: ['verified', 'pending', 'conflict'], noAnchor: 'warn' },
    prompt: 'tutorial.prompt.md',
    promptText: TUTORIAL_PROMPT,
  },
  {
    id: 'opinion',
    name: '拆解型',
    kind: '观点 / 拆解',
    when: ['观点', '分析', '科普', '为什么', '揭秘', '原理', '解读', '论文', '白皮书'],
    fields: [
      { key: 'thesis', label: '核心观点', type: 'text', required: true },
      { key: 'background', label: '背景与问题', type: 'text' },
      { key: 'arguments', label: '论证链', type: 'list', anchor: 'timecode' },
      { key: 'boundaries', label: '前提与边界', type: 'list' },
      { key: 'counter', label: '反方与冲突', type: 'cautions', status: ['conflict'] },
      { key: 'pending', label: '待核疑点', type: 'cautions', status: ['pending'] },
      { key: 'questions', label: '延伸问题', type: 'list' },
    ],
    evidence: { anchor: 'required' },
    prompt: 'opinion.prompt.md',
    promptText: OPINION_PROMPT,
  },
  {
    id: 'review',
    name: '评测型',
    kind: '评测 / 选型',
    when: ['评测', '测评', '开箱', '对比', '横评', '选购', '值不值', '推荐', '值得买'],
    fields: [
      { key: 'verdict', label: '结论 · 适合谁 / 跳过谁', type: 'text', required: true },
      { key: 'setup', label: '测试背景与方法', type: 'kv' },
      { key: 'results', label: '分项表现', type: 'table', dimensions: true },
      { key: 'proscons', label: '优点 · 缺点', type: 'two_col' },
      { key: 'scores', label: '分维度评分', type: 'scores' },
      { key: 'alternatives', label: '备选与替代', type: 'list' },
      { key: 'cautions', label: '冲突与待核', type: 'cautions', status: ['conflict', 'pending'] },
      { key: 'disclosure', label: '来源披露', type: 'notice', required: true },
    ],
    evidence: { anchor: 'required', disclosure: 'mandatory' },
    prompt: 'review.prompt.md',
    promptText: REVIEW_PROMPT,
  },
  {
    id: 'cornell',
    name: '康奈尔式',
    kind: '课程 / 学习',
    when: ['读书', '课程', '讲座', '学习', '书评', '公开课', '精读'],
    fields: [
      { key: 'cues', label: '线索问题', type: 'list' },
      { key: 'notes', label: '学习笔记', type: 'list', required: true, anchor: 'timecode' },
      { key: 'summary', label: '摘要（自己的话）', type: 'text', required: true, quote: false },
      { key: 'excerpts', label: '原文摘录', type: 'list', anchor: 'timecode', quote: true },
      { key: 'terms', label: '关键术语', type: 'kv' },
      { key: 'doubts', label: '我的疑问', type: 'list' },
      { key: 'cautions', label: '冲突与待核', type: 'cautions', status: ['conflict', 'pending'] },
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
    when: ['访谈', '播客', '圆桌', '对话', '对谈', '连麦'],
    fields: [
      { key: 'guest', label: '对谈人与主题', type: 'kv' },
      { key: 'summary', label: '整场主线', type: 'text' },
      { key: 'moments', label: '话题脉络', type: 'list', anchor: 'timecode', required: true },
      { key: 'quotes', label: '值得记的原话', type: 'list', anchor: 'timecode', quote: true },
      { key: 'takeaways', label: '听完记住这几点', type: 'list' },
      { key: 'links', label: '提到的资源', type: 'list' },
      { key: 'action', label: '听完后的行动点', type: 'checklist' },
      { key: 'cautions', label: '冲突与待核', type: 'cautions', status: ['conflict', 'pending'] },
    ],
    evidence: { anchor: 'required' },
    prompt: 'timeline.prompt.md',
    promptText: TIMELINE_PROMPT,
  },
  {
    id: 'experience',
    name: '复盘型',
    kind: '经验 / 复盘',
    when: ['复盘', '经验', '踩坑', '创业', '经营', '副业', '摆摊', '开店', '案例', '赚钱'],
    fields: [
      { key: 'outcome', label: '一句话要点', type: 'text', required: true },
      { key: 'background', label: '背景与目标', type: 'text' },
      { key: 'approach', label: '做法与经过', type: 'list', required: true },
      { key: 'decisions', label: '关键决策与理由', type: 'list' },
      { key: 'results', label: '结果与数据', type: 'list' },
      { key: 'pitfalls', label: '踩过的坑', type: 'list' },
      { key: 'lessons', label: '可迁移的经验', type: 'list' },
      { key: 'cautions', label: '冲突与待核', type: 'cautions', status: ['conflict', 'pending'] },
      { key: 'questions', label: '延伸问题', type: 'list' },
    ],
    evidence: { anchor: 'required', status: ['verified', 'pending', 'conflict'], noAnchor: 'warn' },
    prompt: 'experience.prompt.md',
    promptText: EXPERIENCE_PROMPT,
  },
]
/** The seven built-in templates. `prompt` points at `<id>.prompt.md`;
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

// Untouched defaults shipped before the 2026-12 template rework. An installed
// copy that still matches both the local version hash and prompt digest is
// upgraded by seedDefaultTemplates, while any customised copy is kept.
const LEGACY_REWORKED_BUILTINS = Object.freeze({
  opinion: Object.freeze({
    versions: Object.freeze(['sha256:d5a86545c9251d475da7736d29bcfced88d2b1100aa1f87c4f6928bac9c21fc8']),
    promptDigests: Object.freeze(['sha256:d12be5cc1c56ed0c9391e256cbb1c586c95087a301ca15530615b2c036a3b688']),
  }),
  review: Object.freeze({
    versions: Object.freeze(['sha256:01d1a6416710ca79506174eaf5bb0d9432224317439287d57579ddb3358b7d6e']),
    promptDigests: Object.freeze(['sha256:9f5cacccfa23553592ab49b61cf6a29d89acb65ba5b59afb979128a990fd0707']),
  }),
  cornell: Object.freeze({
    versions: Object.freeze(['sha256:c70f6d26f147ced4c0eecaa82304e80850f9d83c0ec8d761b24a38b1902aed40']),
    promptDigests: Object.freeze(['sha256:0c436b035787d1981d8a896c78af00fae0eedb968997652e195d427fca196cfd']),
  }),
  timeline: Object.freeze({
    versions: Object.freeze(['sha256:c59561b5627c087d352836fe7d6144f9ab37b3332cc9b1bec8bc788a2fda2336']),
    promptDigests: Object.freeze(['sha256:3a24b64b0a0ee1d8c8b7300c8be9821defe4de7e2ca44c410e65d249353cbae0']),
  }),
})

// Untouched defaults from the first rework round (2026-12-26, before the
// evidence-first prompt rewrite and the recipe/tutorial closing summary).
// Every built-in was revised in place, including recipe; again, only a pair
// whose version and prompt digest both match is refreshed automatically.
const LEGACY_V3_BUILTINS = Object.freeze({
  recipe: Object.freeze({
    versions: Object.freeze(['sha256:61888f3d8dd00846c126605e5f327beab3da625fff59ecbe2a934ce12729ecee']),
    promptDigests: Object.freeze(['sha256:133261e0f4a6a0d56122897778e5e72893f4d99a9262f54263967d65e4ec7406']),
  }),
  tutorial: Object.freeze({
    versions: Object.freeze(['sha256:1f84bf6239e780b556a22e216e0103d645bc2d083c3eeb15e60cd0c5268c2e9f']),
    promptDigests: Object.freeze(['sha256:68fe642822ef9f014f21a77660490d193760621bf284083115fabb345caaf543']),
  }),
  opinion: Object.freeze({
    versions: Object.freeze(['sha256:82f1c234ab0cdab8c63a80eddaafe8a38e7e9c2855a8342343ee9e6e5bdcb1fe']),
    promptDigests: Object.freeze(['sha256:39735da8b820c5409ef36bf09c88c2392222178ece2065ff53521b89492a9c79']),
  }),
  review: Object.freeze({
    versions: Object.freeze(['sha256:e6ba1d55b99cfc6a8723f60d4e4bce9c599fb2c248ca70b084c9e9188cc96656']),
    promptDigests: Object.freeze(['sha256:603cbe6cc782779758bdd41d64193fd44ae3fdcb5064d3ca770375ec30945b37']),
  }),
  cornell: Object.freeze({
    versions: Object.freeze(['sha256:ab6eefdad79ae76403d28e5f24c72a47b8553d5ed6c8e35cce079a291723c15f']),
    promptDigests: Object.freeze(['sha256:292833224dcfc2a936fe4de15175d65a8875187dabcdbca74d11e45b624f985c']),
  }),
  timeline: Object.freeze({
    versions: Object.freeze(['sha256:a6d1331e592600a30fd18dbfe64f927c4dbaaf96c226f7d6b9529050acf438cd']),
    promptDigests: Object.freeze(['sha256:abfb38dcf9701e5f873e66ad0a2871fa77f17b83b35c0cda12066dac7f35d054']),
  }),
  experience: Object.freeze({
    versions: Object.freeze(['sha256:0d293a660c331fa805d4e58c9cc27d9c8880a6ca2853dc7b21b39cec3f25fe51']),
    promptDigests: Object.freeze(['sha256:645cf91d07da7f5fbaabf72afb08c1de1dc7817be6752261f058371dc9b57491']),
  }),
})

function promptDigest(text) {
  return sha256(`${String(text ?? '').replace(/\r\n/g, '\n').trimEnd()}\n`)
}

function isLegacyReworkedBuiltin(id, template, promptText) {
  if (!isPlainObject(template) || template.id !== id) return false
  const rows = [LEGACY_REWORKED_BUILTINS, LEGACY_V3_BUILTINS]
    .map((table) => (Object.prototype.hasOwnProperty.call(table, id) ? table[id] : null))
    .filter(Boolean)
  if (rows.length === 0) return false
  try {
    const version = templateVersionOf(template)
    const digest = promptDigest(promptText)
    return rows.some((legacy) => legacy.versions.includes(version) && legacy.promptDigests.includes(digest))
  } catch {
    return false
  }
}

/** Keep the replaced pair under templates/.history before an auto-upgrade. */
function backupBeforeUpgrade(paths, id, file, promptFile, now) {
  try {
    const stamp = uniqueHistoryStamp(paths, id, new Date(resolveNowIso(now)))
    fs.copyFileSync(file, templateHistoryFile(paths, id, stamp, 'json'))
    fs.copyFileSync(promptFile, templateHistoryFile(paths, id, stamp, 'md'))
  } catch {
    // Best effort: a backup failure must not block shipping a new default.
  }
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
 * Seed the built-in templates. Existing files are not overwritten, unless the
 * pair is still an untouched legacy default known to this build: older recipe
 * blueprints, the pre-rework opinion/review/cornell/timeline defaults, and the
 * first-rework defaults (all seven, including recipe/tutorial) are refreshed
 * with a backup of the old pair under .history. Customised copies stay put.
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
      if (!wrote && fs.existsSync(file) && fs.existsSync(promptFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
          const promptText = fs.readFileSync(promptFile, 'utf8')
          const upgrade =
            isLegacyReworkedBuiltin(def.id, parsed, promptText)
            || (def.id === 'recipe' && isLegacyBuiltinRecipe(parsed, promptText))
          if (upgrade) {
            backupBeforeUpgrade(paths, def.id, file, promptFile, now)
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
