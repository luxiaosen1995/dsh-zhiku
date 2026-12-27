/**
 * dsh-zhiku host contracts.
 *
 * Pure ESM, node: built-ins only. This module is the single source of truth for
 * the NoteDocument shape, body purity, derived pending projections and content
 * hashing. Validation never throws: every check returns
 * `{ ok, errors: [{ code, path, message, ... }] }`.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const SCHEMA_VERSION = 1
export const NOTE_SCHEMA_VERSION_V2 = 2
export const SUPPORTED_NOTE_SCHEMA_VERSIONS = Object.freeze([1, NOTE_SCHEMA_VERSION_V2])

export const NOTE_TEMPLATES = Object.freeze([
  'tutorial',
  'review',
  'knowledge',
  'cooking',
  'generic',
])

export const SOURCE_LEVELS = Object.freeze([
  'original',
  'official',
  'third_party',
  'community',
])

export const SOURCE_LEVEL_WEIGHT = Object.freeze({
  original: 4,
  official: 3,
  third_party: 2,
  community: 1,
})

/** Wording each non-original level must use when it is stated in a note. */
export const SOURCE_LEVEL_PHRASE = Object.freeze({
  official: '官方说明',
  third_party: '外部资料',
  community: '社区说法，待核实',
})

/**
 * How a piece of evidence was produced. A subtitle track, a reply scrape or an
 * ASR transcript is not automatically first-hand: `original` may only be
 * claimed when the producer is known to be human (or the note is demo data).
 */
export const PROVENANCE_VALUES = Object.freeze([
  'human',
  'ai',
  'auto_translate',
  'unknown',
  'demo',
])

/** Wording that must accompany evidence of a non-human provenance. */
export const PROVENANCE_PHRASE = Object.freeze({
  ai: 'AI 转写，待核对',
  auto_translate: '自动翻译，待核对',
  unknown: '来源方式未知，待核实',
  demo: '演示数据',
})

export const ANCHOR_HASH_ALGORITHM = 'anchor-content-v1'
export const SOURCE_HASH_ALGORITHM = 'source-content-v1'
export const REFERENCE_HASH_ALGORITHM = 'reference-content-v1'
export const REFERENCE_KINDS = Object.freeze(['comment', 'external', 'description'])
export const REFERENCE_ID_RE = /^ref_[A-Za-z0-9][A-Za-z0-9_-]*$/
export const MIN_EVIDENCE_QUOTE_LENGTH = 4
export const EVIDENCE_AMBIGUITY_EPSILON = 0.05
export const MANUAL_TITLE_MAX = 120
export const PERSONAL_NOTE_MAX = 10000
// Generous technical guard only: overview prose is content-driven and the
// prompts no longer ask the model to compress it into a short blurb.
export const NOTE_OVERVIEW_MAX = 12000

export const ANCHOR_KINDS = Object.freeze([
  'subtitle',
  'description',
  'danmaku',
  'comment',
  'external',
])

export const PENDING_PROJECTIONS = Object.freeze([
  'body',
  'index',
  'card',
  'export',
])

export const PENDING_REASONS = Object.freeze([
  'NO_SECOND_SOURCE',
  'NO_SUBTITLE',
  'NO_DANMAKU',
  'NO_COMMENTS',
  'SOURCE_MISSING',
  'SOURCE_UNREACHABLE',
  'SOURCE_BLOCKED',
  'RATE_LIMITED',
  'AMBIGUOUS_QUOTE',
  'CONFLICT_UNRESOLVED',
  'LOW_CONFIDENCE',
  'DEMO_FIXTURE',
  'OTHER',
])

const NOTE_ID_RE = /^note_[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/
const CLAIM_ID_RE = /^claim_[A-Za-z0-9][A-Za-z0-9_-]*$/

/** Template ids are lowercase slugs under templates/<id>.json. */
export const TEMPLATE_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/

/** True when `value` is a legal template id. */
export function isValidTemplateId(value) {
  return typeof value === 'string' && TEMPLATE_ID_RE.test(value)
}

/** Video backup states a note snapshot reference may record. */
export const SNAPSHOT_VIDEO_BACKUP_STATES = Object.freeze([
  'ok',
  'pending',
  'failed',
  'off',
  'unknown',
])

// templateData keys that always carry arrays when present in a template.
const TEMPLATE_DATA_ARRAY_KEYS = Object.freeze([
  'params',
  'steps',
  'points',
  'arguments',
  'moments',
  'quotes',
  'excerpts',
  'cautions',
  'cues',
  'questions',
  'links',
  'scores',
  'results',
])

const SNAPSHOT_HASH_RE = /^(?:sha256:[0-9a-f]{64}|[0-9a-f]{64})$/
const ANCHOR_ID_RE = /^anchor_[A-Za-z0-9][A-Za-z0-9_-]*$/
const DIVERGENCE_ID_RE = /^divergence_[A-Za-z0-9][A-Za-z0-9_-]*$/
const SOURCE_ID_RE = /^source_[A-Za-z0-9][A-Za-z0-9_-]*$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const SHA256_RE = /^sha256:[0-9a-f]{64}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/

const PURITY_RULES = Object.freeze([
  {
    code: 'BODY_TIMECODE',
    re: /\b\d{1,2}:\d{2}\b/g,
    message: 'timecode is not allowed in note prose; cite an anchor instead',
  },
  {
    code: 'BODY_URL',
    re: /https?:\/\//g,
    message: 'URLs are not allowed in note prose; keep them in sources',
  },
  {
    code: 'BODY_BVID',
    re: /BV[0-9A-Za-z]{10}/g,
    message: 'BV ids are not allowed in note prose; keep them in source metadata',
  },
  {
    code: 'BODY_SEEK',
    re: /\?t=/g,
    message: 'seek parameters are not allowed in note prose',
  },
])

const CREDENTIAL_KEY_RE =
  /(sessdata|bili_jct|buvid|cookie|authorization|password|passwd|secret|token|credential|api[_-]?key)/i
const CREDENTIAL_VALUE_RE =
  /(SESSDATA=|bili_jct=|buvid3=|AC_TIME_VALUE=|Bearer\s+[A-Za-z0-9._~+/=-]{8,})/

const hasOwn = (value, key) =>
  value !== null &&
  typeof value === 'object' &&
  Object.prototype.hasOwnProperty.call(value, key)

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isNonEmptyString = (value) =>
  typeof value === 'string' && value.trim().length > 0

const isFiniteNumber = (value) =>
  typeof value === 'number' && Number.isFinite(value)

const isIsoDate = (value) =>
  typeof value === 'string' && ISO_RE.test(value) && !Number.isNaN(Date.parse(value))

const isHttpUrl = (value) => {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function error(code, pathName, message, extra = {}) {
  return { code, path: pathName, message, ...extra }
}

// ---------------------------------------------------------------------------
// Body purity
// ---------------------------------------------------------------------------

/**
 * Check prose purity: no timecodes, URLs, BV ids or ?t= seek parameters.
 * Citations written as `[n]` are allowed.
 *
 * @param {unknown} text
 * @param {string} [pathName]
 * @returns {{ ok: boolean, errors: Array<{code: string, path: string, message: string, match?: string, index?: number}> }}
 */
export function checkBodyPurity(text, pathName = 'body') {
  if (typeof text !== 'string') {
    return {
      ok: false,
      errors: [
        error('BODY_TYPE', pathName, 'prose must be a string'),
      ],
    }
  }
  const errors = []
  for (const rule of PURITY_RULES) {
    rule.re.lastIndex = 0
    const match = rule.re.exec(text)
    if (!match) continue
    errors.push(
      error(rule.code, pathName, rule.message, {
        match: match[0],
        index: match.index,
      }),
    )
  }
  return { ok: errors.length === 0, errors }
}

/** Collect the `[n]` citation markers used in a piece of prose. */
export function extractCitationMarkers(text) {
  const markers = new Set()
  if (typeof text !== 'string') return markers
  const re = /\[(\d+)\]/g
  let match
  while ((match = re.exec(text)) !== null) {
    markers.add(Number(match[1]))
  }
  return markers
}

/** Strip citation markers and pending markers so prose can be compared. */
function normalizeProse(text) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/\[\d+\]/g, '')
    .replace(/[（(]\s*待核\s*[）)]/g, '')
    .replace(/【\s*待核\s*】/g, '')
    .replace(/\s+/g, '')
}

// ---------------------------------------------------------------------------
// Evidence alignment (hard constraints before similarity)
// ---------------------------------------------------------------------------

const EVIDENCE_PUNCT_RE = /[\s\u00a0\u3000，。！？；：、,.!?;:'"“”‘’（）()【】\[\]《》<>—…·|]/g
const SHORT_EVIDENCE_QUOTES = new Set([
  '好的', '好', '可以', '行', '是的', '是', '对', '没错', '真的', '确实',
  '这个', '那个', '这样', '那样', '一下', '然后', '所以', '但是', '因为',
  '可能', '应该', '需要', '就是', '其实', '这里', '那里', '什么', '怎么',
  '我们', '你们', '他们', '大家', '现在', '已经', '还是', '还有', '没有',
  '不是', '不错', '厉害', '支持', '同意',
])

function evidenceCore(text) {
  return normalizeProse(text).replace(EVIDENCE_PUNCT_RE, '')
}

function isWeakEvidenceQuote(core) {
  if (core.length < MIN_EVIDENCE_QUOTE_LENGTH) return true
  if (SHORT_EVIDENCE_QUOTES.has(core)) return true
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(core)) return true
  return false
}

const CN_DIGITS = Object.freeze({
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
})

function parseChineseNumber(value) {
  let total = 0
  let section = 0
  let digit = 0
  for (const char of String(value)) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, char)) digit = CN_DIGITS[char]
    else if (char === '十') { section += (digit || 1) * 10; digit = 0 }
    else if (char === '百') { section += (digit || 1) * 100; digit = 0 }
    else if (char === '千') { section += (digit || 1) * 1000; digit = 0 }
    else if (char === '万') { total += (section + digit) * 10000; section = 0; digit = 0 }
    else return NaN
  }
  return total + section + digit
}

const QUANTITY_UNIT_ALIASES = Object.freeze({
  千克: '公斤', 公斤: '公斤', kg: '公斤', 克: '克', g: '克', 斤: '斤', 两: '两',
  毫升: '毫升', ml: '毫升', 升: '升', 摄氏度: '度', 度: '度', '°c': '度',
  分钟: '分钟', 分: '分钟', min: '分钟', 小时: '小时', h: '小时', 秒: '秒', s: '秒',
  厘米: '厘米', 公分: '厘米', cm: '厘米', 毫米: '毫米', mm: '毫米', 米: '米', m: '米',
  个: '个', 次: '次', 倍: '倍', 成: '成', 天: '天', 年: '年', 周: '周', 月: '月',
  片: '片', 勺: '勺', 碗: '碗', 根: '根', 颗: '颗', 条: '条', 张: '张',
  只: '只', 段: '段', 把: '把', 撮: '撮', '%': '%', '％': '%',
})

const QUANTITY_UNIT_PATTERN =
  '千克|公斤|毫升|厘米|公分|毫米|摄氏度|分钟|小时|克|斤|两|升|度|秒|米|个|次|倍|成|分|天|年|周|月|片|勺|碗|根|颗|条|张|只|段|把|撮|kg|ml|min|cm|mm|h|s|m|g|%|％'
const QUANTITY_RE = new RegExp(
  '(\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百千万]+)\\s*(' +
    QUANTITY_UNIT_PATTERN +
    ')?',
  'gi',
)

function extractQuantities(text) {
  const source = String(text ?? '').replace(/\[\d+\]/g, ' ')
  const rows = []
  const seen = new Set()
  QUANTITY_RE.lastIndex = 0
  let match
  while ((match = QUANTITY_RE.exec(source)) !== null) {
    const rawNumber = match[1]
    const numeric = /^\d/.test(rawNumber)
    const value = numeric ? Number(rawNumber) : parseChineseNumber(rawNumber)
    if (!Number.isFinite(value)) continue
    const unit = match[2]
      ? QUANTITY_UNIT_ALIASES[match[2].toLowerCase()] ?? match[2]
      : null
    if (!unit) {
      if (rawNumber.length < 2) continue
      if (!numeric && !/[十百千万]/.test(rawNumber)) continue
    }
    const ordinalRegex = /^(?:次|个|天|年|周|月)$/
    if (match.index > 0 && source[match.index - 1] === '第' && (!unit || ordinalRegex.test(unit))) {
      continue
    }
    const key = String(value) + '|' + String(unit ?? '')
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ value, unit, raw: match[0].trim() })
  }
  return rows
}

const NON_NEGATING_COMPOUNDS = /(非常|不过|无论|不管|不仅|不但|不断|不同|不少|不久|不得不|是否)/g
const NEGATION_CHAR_RE = /[不没未别无非莫勿否]/

function operatorText(text) {
  return String(text ?? '').replace(NON_NEGATING_COMPOUNDS, '')
}

function negationCount(text) {
  return (String(text ?? '').match(/[不没未别无非莫勿否]/g) ?? []).length
}

function startsWithNegator(text) {
  return NEGATION_CHAR_RE.test(String(text ?? '').slice(0, 1))
}

function endsWithNegator(text) {
  return NEGATION_CHAR_RE.test(String(text ?? '').slice(-1))
}

const QUALIFIER_TOKENS = Object.freeze([
  '必须', '一定', '只能', '只需', '至少', '最多', '全部', '所有', '唯一', '仅',
  '从不', '总是', '务必', '不超过', '不少于', '大于', '小于', '超过',
  '最好', '最佳', '最低', '最高', '最大', '最小', '最重要', '绝不', '绝非', '从未',
])

function qualifierTokens(text) {
  const source = operatorText(text)
  return QUALIFIER_TOKENS.filter((token) => source.includes(token))
}

function sameStringSet(left, right) {
  if (left.length !== right.length) return false
  const pool = new Set(right)
  return left.every((value) => pool.has(value))
}

function collectEvidenceConflicts(a, b) {
  const conflicts = []
  const coreA = evidenceCore(a)
  const coreB = evidenceCore(b)
  if (!coreA || !coreB) return conflicts
  const quantityA = extractQuantities(a)
  const quantityB = extractQuantities(b)
  for (const quantity of quantityA) {
    if (quantity.unit) {
      const sameUnit = quantityB.filter((row) => row.unit === quantity.unit)
      if (sameUnit.length === 0) {
        conflicts.push({ code: 'UNIT_MISMATCH', unit: quantity.unit, value: quantity.value })
      } else if (!sameUnit.some((row) => row.value === quantity.value)) {
        conflicts.push({ code: 'NUMBER_CONFLICT', unit: quantity.unit, value: quantity.value })
      }
    } else if (!quantityB.some((row) => row.value === quantity.value)) {
      conflicts.push({ code: 'NUMBER_CONFLICT', unit: null, value: quantity.value })
    }
  }
  const operatorsA = operatorText(a)
  const operatorsB = operatorText(b)
  if (coreB.includes(coreA)) {
    const index = coreB.indexOf(coreA)
    const before = coreB.slice(Math.max(0, index - 3), index)
    const after = coreB.slice(index + coreA.length, index + coreA.length + 3)
    if (endsWithNegator(before) && !startsWithNegator(coreA)) {
      conflicts.push({ code: 'NEGATION_CONFLICT' })
    }
    if (startsWithNegator(after) && !endsWithNegator(coreA)) {
      conflicts.push({ code: 'NEGATION_CONFLICT' })
    }
    for (const token of qualifierTokens(operatorsB)) {
      if (coreA.includes(token)) continue
      if (before.endsWith(token) || after.startsWith(token)) {
        conflicts.push({ code: 'QUALIFIER_CONFLICT', token })
      }
    }
  } else if (coreA.includes(coreB)) {
    const index = coreA.indexOf(coreB)
    const rest = coreA.slice(0, index) + coreA.slice(index + coreB.length)
    if (negationCount(rest) > 0) conflicts.push({ code: 'NEGATION_CONFLICT' })
    for (const token of qualifierTokens(rest)) {
      conflicts.push({ code: 'QUALIFIER_CONFLICT', token })
    }
  } else {
    if (negationCount(coreA) !== negationCount(coreB)) {
      conflicts.push({ code: 'NEGATION_CONFLICT' })
    }
    if (!sameStringSet(qualifierTokens(coreA), qualifierTokens(coreB))) {
      conflicts.push({ code: 'QUALIFIER_CONFLICT' })
    }
  }
  const seen = new Set()
  return conflicts.filter((conflict) => {
    const key = conflict.code + '|' + String(conflict.unit ?? '') + '|' + String(conflict.token ?? '')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Compare one quote with one candidate sentence. Similarity only ranks
 * candidates: numbers, units, negation and strong qualifiers are hard
 * constraints, so a locally similar sentence can still be opposite.
 */
export function evidenceRelation(a, b) {
  const coreA = evidenceCore(a)
  const coreB = evidenceCore(b)
  if (!coreA || !coreB) return { relation: 'unrelated', score: 0, conflicts: [] }
  const score = Number(bigramScore(a, b).toFixed(3))
  if (coreA === coreB) return { relation: 'exact', score: 1, conflicts: [] }
  const conflicts = collectEvidenceConflicts(a, b)
  if (conflicts.length > 0) {
    const relation = score >= 0.3 ? 'opposite' : 'unrelated'
    return { relation, score, conflicts }
  }
  if (score >= 0.6) return { relation: 'near', score, conflicts: [] }
  if (score >= 0.3) return { relation: 'related', score, conflicts: [] }
  return { relation: 'unrelated', score, conflicts: [] }
}

/** Source level after provenance downgrades: AI/unknown can never be original. */
export function effectiveSourceLevel(sourceLevel, provenance) {
  const base = SOURCE_LEVELS.includes(sourceLevel) ? sourceLevel : 'original'
  if (!PROVENANCE_VALUES.includes(provenance)) return base
  if (provenance === 'human' || provenance === 'demo') return base
  return base === 'original' ? 'community' : base
}

// ---------------------------------------------------------------------------
// Anchor validation
// ---------------------------------------------------------------------------

/**
 * Validate one anchor. Never throws.
 *
 * @param {unknown} anchor
 * @param {string} [pathName]
 * @returns {{ ok: boolean, errors: Array<{code: string, path: string, message: string}> }}
 */
export function validateAnchor(anchor, pathName = 'anchor') {
  const errors = []
  if (!isPlainObject(anchor)) {
    return {
      ok: false,
      errors: [error('ANCHOR_TYPE', pathName, 'anchor must be an object')],
    }
  }

  if (typeof anchor.id !== 'string' || !ANCHOR_ID_RE.test(anchor.id)) {
    errors.push(error('ANCHOR_ID', `${pathName}.id`, 'anchor id must look like anchor_1'))
  }
  if (!isFiniteNumber(anchor.start) || anchor.start < 0) {
    errors.push(error('ANCHOR_RANGE', `${pathName}.start`, 'start must be a non-negative number'))
  }
  if (!isFiniteNumber(anchor.end) || anchor.end < 0) {
    errors.push(error('ANCHOR_RANGE', `${pathName}.end`, 'end must be a non-negative number'))
  }
  if (isFiniteNumber(anchor.start) && isFiniteNumber(anchor.end) && anchor.end < anchor.start) {
    errors.push(error('ANCHOR_RANGE', `${pathName}.end`, 'end must not be before start'))
  }
  if (!isNonEmptyString(anchor.quote)) {
    errors.push(error('ANCHOR_QUOTE', `${pathName}.quote`, 'quote must be the verbatim subtitle text'))
  }
  if (!SOURCE_LEVELS.includes(anchor.sourceLevel)) {
    errors.push(
      error(
        'SOURCE_LEVEL_INVALID',
        `${pathName}.sourceLevel`,
        `sourceLevel must be one of ${SOURCE_LEVELS.join(', ')}`,
      ),
    )
  }
  if (!ANCHOR_KINDS.includes(anchor.kind)) {
    errors.push(
      error(
        'ANCHOR_KIND_INVALID',
        `${pathName}.kind`,
        `kind must be one of ${ANCHOR_KINDS.join(', ')}`,
      ),
    )
  }
  if (!isPlainObject(anchor.evidence)) {
    errors.push(error('ANCHOR_EVIDENCE', `${pathName}.evidence`, 'evidence must be an object'))
  } else {
    if (hasOwn(anchor.evidence, 'subtitle') && typeof anchor.evidence.subtitle !== 'string') {
      errors.push(
        error('ANCHOR_EVIDENCE', `${pathName}.evidence.subtitle`, 'subtitle evidence must be a string'),
      )
    }
    for (const channel of ['danmaku', 'comments']) {
      if (!hasOwn(anchor.evidence, channel)) continue
      const rows = anchor.evidence[channel]
      if (!Array.isArray(rows)) {
        errors.push(
          error('ANCHOR_EVIDENCE', `${pathName}.evidence.${channel}`, `${channel} must be an array`),
        )
        continue
      }
      rows.forEach((row, index) => {
        if (!isNonEmptyString(row)) {
          errors.push(
            error(
              'SENDER_IDENTITY',
              `${pathName}.evidence.${channel}[${index}]`,
              'evidence rows must be redacted text strings, not sender objects',
            ),
          )
        }
      })
    }
  }
  if (!isHttpUrl(anchor.sourceUrl)) {
    errors.push(
      error('ANCHOR_SOURCE_URL', `${pathName}.sourceUrl`, 'sourceUrl must be an http(s) URL'),
    )
  }
  if (typeof anchor.hash !== 'string' || !SHA256_RE.test(anchor.hash)) {
    errors.push(
      error('ANCHOR_HASH', `${pathName}.hash`, 'hash must look like sha256:<64 hex chars>'),
    )
  }
  if (hasOwn(anchor, 'provenance')) {
    if (!PROVENANCE_VALUES.includes(anchor.provenance)) {
      errors.push(
        error(
          'SOURCE_PROVENANCE_INVALID',
          pathName + '.provenance',
          'provenance must be one of ' + PROVENANCE_VALUES.join(', '),
        ),
      )
    } else if (
      anchor.sourceLevel === 'original' &&
      anchor.provenance !== 'human' &&
      anchor.provenance !== 'demo'
    ) {
      errors.push(
        error(
          'SOURCE_PROVENANCE_LEVEL_CONFLICT',
          pathName + '.provenance',
          'AI, translated or unknown evidence cannot be labelled original',
        ),
      )
    }
  }
  if (hasOwn(anchor, 'hashAlgorithm')) {
    if (anchor.hashAlgorithm !== ANCHOR_HASH_ALGORITHM) {
      errors.push(
        error(
          'ANCHOR_HASH_ALGORITHM',
          pathName + '.hashAlgorithm',
          'unknown anchor hash algorithm',
        ),
      )
    } else if (
      typeof anchor.hash === 'string' &&
      SHA256_RE.test(anchor.hash) &&
      anchor.hash !== anchorContentHash(anchor)
    ) {
      errors.push(
        error(
          'ANCHOR_HASH_MISMATCH',
          pathName + '.hash',
          'anchor hash does not match its quote/range/evidence content',
        ),
      )
    }
  }
  return { ok: errors.length === 0, errors }
}

// ---------------------------------------------------------------------------
// Source helpers
// ---------------------------------------------------------------------------

/**
 * Sort anchors/sources by source tier: original > official > third_party > community.
 * Stable tie-breakers: earlier start, then id. Never mutates the input.
 *
 * @param {unknown} items
 */
export function rankSources(items) {
  const list = Array.isArray(items) ? items : []
  return list
    .map((item, index) => {
      const level = isPlainObject(item) ? item.sourceLevel ?? item.level : undefined
      return {
        item,
        index,
        weight: SOURCE_LEVEL_WEIGHT[level] ?? 0,
        start: isPlainObject(item) && isFiniteNumber(item.start) ? item.start : Number.MAX_SAFE_INTEGER,
        id: isPlainObject(item) && typeof item.id === 'string' ? item.id : '',
      }
    })
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        a.start - b.start ||
        a.id.localeCompare(b.id) ||
        a.index - b.index,
    )
    .map((row, rank) => ({ ...row.item, rank: rank + 1 }))
}

function bigramScore(a, b) {
  const left = evidenceCore(a)
  const right = evidenceCore(b)
  if (!left || !right) return 0
  if (left === right) return 1
  const shorter = Math.min(left.length, right.length)
  const longer = Math.max(left.length, right.length)
  // The substring shortcut only applies to a meaningful, comparable span. A
  // two-character generic phrase is never evidence for a whole sentence.
  if (
    (left.includes(right) || right.includes(left)) &&
    shorter >= MIN_EVIDENCE_QUOTE_LENGTH &&
    longer > 0 &&
    shorter / longer >= 0.75
  ) {
    return 0.9
  }
  const grams = (text) => {
    const out = new Map()
    for (let i = 0; i < text.length - 1; i += 1) {
      const gram = text.slice(i, i + 2)
      out.set(gram, (out.get(gram) ?? 0) + 1)
    }
    return out
  }
  const gramsA = grams(left)
  const gramsB = grams(right)
  let shared = 0
  for (const [gram, count] of gramsA) {
    shared += Math.min(count, gramsB.get(gram) ?? 0)
  }
  const total = Math.max(left.length - 1, right.length - 1)
  return total > 0 ? shared / total : 0
}

/**
 * Align a claim quote against a subtitle track. Pure helper used by the source
 * pipeline and available to tests; it never fetches anything. Similarity only
 * ranks candidates: numbers/units, negation and strong qualifiers must agree,
 * short generic quotes never align, and two near-equal candidates are
 * ambiguous instead of silently picking the first one.
 *
 * @param {{quote?: string, subtitles?: Array<{start: number, end: number, text: string}>, minScore?: number, ambiguityEpsilon?: number}} input
 * @returns {{ ok: boolean, match: 'exact'|'partial'|'none', score: number, start: number|null, end: number|null, quote: string, subtitle: string|null, reason?: string, conflicts?: object[] }}
 */
export function alignCitation({
  quote,
  subtitles,
  minScore = 0.5,
  ambiguityEpsilon = EVIDENCE_AMBIGUITY_EPSILON,
} = {}) {
  const rows = Array.isArray(subtitles) ? subtitles : []
  const wanted = typeof quote === 'string' ? quote : ''
  const core = evidenceCore(wanted)
  const failure = (score, reason, extra = {}) => ({
    ok: false,
    match: 'none',
    score: Number(Number(score || 0).toFixed(3)),
    start: null,
    end: null,
    quote: wanted,
    subtitle: null,
    reason,
    ...extra,
  })
  if (!core) return failure(0, 'SOURCE_MISSING')
  if (isWeakEvidenceQuote(core)) return failure(0, 'EVIDENCE_TOO_SHORT')
  const candidates = []
  const opposite = []
  let bestAny = 0
  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.text !== 'string') continue
    const relation = evidenceRelation(wanted, row.text)
    bestAny = Math.max(bestAny, relation.score)
    if (relation.relation === 'exact' || relation.relation === 'near') {
      candidates.push({ row, score: relation.score, exact: relation.relation === 'exact' })
    } else if (relation.relation === 'opposite') {
      opposite.push({ row, score: relation.score, conflicts: relation.conflicts })
    }
  }
  if (candidates.length === 0) {
    if (opposite.length > 0) {
      opposite.sort((left, right) => right.score - left.score)
      return failure(opposite[0].score, 'CONFLICT', {
        conflicts: opposite[0].conflicts ?? [],
        subtitle: opposite[0].row.text,
      })
    }
    return failure(bestAny, 'LOW_SCORE')
  }
  candidates.sort(
    (left, right) =>
      right.score - left.score ||
      Number(right.exact) - Number(left.exact) ||
      (Number.isFinite(left.row.start) ? Number(left.row.start) : 0) -
        (Number.isFinite(right.row.start) ? Number(right.row.start) : 0),
  )
  const exacts = candidates.filter((candidate) => candidate.exact)
  let best = candidates[0]
  if (exacts.length > 1) return failure(1, 'AMBIGUOUS')
  if (exacts.length === 1) {
    best = exacts[0]
  } else if (candidates.length > 1 && best.score - candidates[1].score < ambiguityEpsilon) {
    return failure(best.score, 'AMBIGUOUS')
  }
  if (best.score < minScore) return failure(best.score, 'LOW_SCORE')
  return {
    ok: true,
    match: best.exact ? 'exact' : 'partial',
    relation: best.exact ? 'exact' : 'near',
    score: Number(best.score.toFixed(3)),
    start: isFiniteNumber(best.row.start) ? best.row.start : null,
    end: isFiniteNumber(best.row.end) ? best.row.end : null,
    quote: wanted,
    subtitle: best.row.text,
  }
}

// ---------------------------------------------------------------------------
// Derived projections
// ---------------------------------------------------------------------------

function pendingEntries(note) {
  return isPlainObject(note) && Array.isArray(note.pending) ? note.pending : []
}

function claimRows(note) {
  return isPlainObject(note) && Array.isArray(note.claims) ? note.claims : []
}

/** Summary shape stored in kb.json. Deterministic; no timestamps injected. */
export function toNoteSummary(note) {
  const claims = claimRows(note)
  const anchors = isPlainObject(note) && Array.isArray(note.anchors) ? note.anchors : []
  const references = isPlainObject(note) && Array.isArray(note.references) ? note.references : []
  const source = isPlainObject(note) && isPlainObject(note.source) ? note.source : {}
  const pending = pendingEntries(note)
  const manualEdit = isPlainObject(note?.manualEdit) ? note.manualEdit : {}
  const personalNote = typeof note?.personalNote === 'string' ? note.personalNote : ''
  return {
    id: typeof note?.id === 'string' ? note.id : '',
    title: typeof note?.title === 'string' ? note.title : '',
    template: typeof note?.template === 'string' ? note.template : 'generic',
    templateId: typeof note?.templateId === 'string' && note.templateId ? note.templateId : null,
    createdAt: typeof note?.createdAt === 'string' ? note.createdAt : null,
    updatedAt: typeof note?.updatedAt === 'string' ? note.updatedAt : null,
    manualTitle: note?.titleSource === 'manual' && typeof manualEdit.titleEditedAt === 'string',
    hasPersonalNote: personalNote.trim().length > 0,
    demo: note?.demo === true,
    source: {
      bvid: typeof source.bvid === 'string' ? source.bvid : '',
      title: typeof source.title === 'string' ? source.title : '',
      owner: typeof source.owner === 'string' ? source.owner : '',
      durationSec: isFiniteNumber(source.durationSec) ? source.durationSec : 0,
    },
    claimCount: claims.length,
    anchorCount: anchors.length,
    referenceCount: references.length,
    referenceKinds: [...new Set(references.map((reference) => reference?.kind).filter((kind) => typeof kind === 'string'))],
    divergenceCount: isPlainObject(note) && Array.isArray(note.divergence) ? note.divergence.length : 0,
    pendingCount: pending.length,
    pending: pending.map((entry) => ({
      claimId: typeof entry?.claimId === 'string' ? entry.claimId : '',
      text: typeof entry?.text === 'string' ? entry.text : '',
      reason: typeof entry?.reason === 'string' ? entry.reason : '',
    })),
    // Searchable index text. Kept in kb.json so a search does not have to open
    // every note file; the note JSON remains the canonical document.
    searchText: [
      typeof note?.title === 'string' ? note.title : '',
      personalNote,
      typeof note?.body === 'string' ? note.body : '',
      ...claims.map((claim) => (typeof claim?.text === 'string' ? claim.text : '')),
      ...pending.map((entry) => (typeof entry?.text === 'string' ? entry.text : '')),
      ...references.flatMap((reference) => [
        typeof reference?.title === 'string' ? reference.title : '',
        typeof reference?.quote === 'string' ? reference.quote : '',
      ]),
      typeof source.title === 'string' ? source.title : '',
      typeof source.owner === 'string' ? source.owner : '',
    ].filter(Boolean).join(' ').toLowerCase(),
  }
}

/** Compact card shape used by the panel and the `bili_notes.run` tool result. */
export function toNoteCard(note) {
  const summary = toNoteSummary(note)
  const { searchText: _searchText, ...publicSummary } = summary
  const claims = claimRows(note)
  return {
    ...publicSummary,
    resolvedCount: claims.filter((claim) => claim?.unresolved !== true).length,
    unresolvedCount: claims.filter((claim) => claim?.unresolved === true).length,
    topClaims: claims
      .filter((claim) => isNonEmptyString(claim?.text))
      .slice(0, 3)
      .map((claim) => ({ id: claim.id, text: claim.text, unresolved: claim.unresolved === true })),
    demoWarning: note?.demo === true ? 'DEMO / fixture data, not live evidence' : null,
  }
}

/** Record copied into an export bundle manifest for one note. */
export function toExportEntry(note) {
  const summary = toNoteSummary(note)
  const { searchText: _searchText, ...publicSummary } = summary
  return {
    schemaVersion: SCHEMA_VERSION,
    ...publicSummary,
    pending: summary.pending,
  }
}

/**
 * Derive whether every unresolved claim is actually projected into the four
 * surfaces. `body` is checked against the note prose; `index`, `card` and
 * `export` are checked against the builders that produce those surfaces.
 * Never throws.
 *
 * @param {unknown} note
 * @returns {{
 *   ok: boolean,
 *   allFour: boolean,
 *   pending: Array<{claimId: string, projections: Record<string, boolean>, missing: string[]}>,
 *   byProjection: Record<string, string[]>,
 *   unresolvedClaimIds: string[],
 *   missingFromPending: string[],
 *   quality: { pendingFourPlaces: boolean },
 *   errors: Array<{code: string, path: string, message: string}>
 * }}
 */
export function projectPending(note) {
  const errors = []
  const claims = claimRows(note)
  const claimsById = new Map()
  claims.forEach((claim) => {
    if (isPlainObject(claim) && typeof claim.id === 'string') claimsById.set(claim.id, claim)
  })

  const summary = toNoteSummary(note)
  const card = toNoteCard(note)
  const exportEntry = toExportEntry(note)
  const bodyText = typeof note?.body === 'string' ? note.body : ''

  const unresolvedClaimIds = claims
    .filter((claim) => isPlainObject(claim) && claim.unresolved === true)
    .map((claim) => claim.id)
    .filter((id) => typeof id === 'string')

  const entries = []
  const byProjection = { body: [], index: [], card: [], export: [] }
  const seen = new Set()

  pendingEntries(note).forEach((entry, index) => {
    const claimId = typeof entry?.claimId === 'string' ? entry.claimId : ''
    if (seen.has(claimId)) {
      errors.push(
        error('PENDING_DUPLICATE', `pending[${index}].claimId`, 'a claim may appear only once in pending'),
      )
    }
    seen.add(claimId)
    const claim = claimsById.get(claimId)
    if (!claim) {
      errors.push(
        error('PENDING_UNKNOWN_CLAIM', `pending[${index}].claimId`, 'pending entry does not match a claim'),
      )
    }
    const claimText = typeof claim?.text === 'string' ? claim.text : typeof entry?.text === 'string' ? entry.text : ''
    const claimCore = normalizeProse(claimText)
    const inBody = Boolean(claim) && claimCore.length > 0 && normalizeProse(bodyText).includes(claimCore)
    const projections = {
      body: inBody,
      index: summary.pending.some((row) => row.claimId === claimId),
      card: card.pending.some((row) => row.claimId === claimId),
      export: exportEntry.pending.some((row) => row.claimId === claimId),
    }
    for (const key of PENDING_PROJECTIONS) {
      if (projections[key]) byProjection[key].push(claimId)
    }
    const missing = PENDING_PROJECTIONS.filter((key) => !projections[key])
    if (claim && !projections.body) {
      errors.push(
        error(
          'PENDING_NOT_IN_BODY',
          `pending[${index}]`,
          'the unresolved sentence must still appear in the note body',
        ),
      )
    }
    if (claim && missing.length > 0) {
      errors.push(
        error(
          'PENDING_NOT_PROJECTED',
          `pending[${index}]`,
          `pending entry is missing from: ${missing.join(', ')}`,
          { missing },
        ),
      )
    }
    entries.push({ claimId, projections, missing })
  })

  const missingFromPending = unresolvedClaimIds.filter((claimId) => !seen.has(claimId))
  missingFromPending.forEach((claimId) => {
    errors.push(
      error(
        'PENDING_MISSING_FOR_CLAIM',
        'pending',
        `unresolved claim ${claimId} must appear in pending`,
        { claimId },
      ),
    )
  })

  const allFour =
    entries.length === unresolvedClaimIds.length &&
    missingFromPending.length === 0 &&
    entries.every((entry) => PENDING_PROJECTIONS.every((key) => entry.projections[key] === true))

  return {
    ok: errors.length === 0 && allFour,
    allFour,
    pending: entries,
    byProjection,
    unresolvedClaimIds,
    missingFromPending,
    quality: { pendingFourPlaces: allFour },
    errors,
  }
}

// ---------------------------------------------------------------------------
// Derived quality
// ---------------------------------------------------------------------------

/**
 * Compute the quality block from the document itself. `schemaValid` is supplied
 * by the caller because it depends on the full validation result.
 * The returned hash covers the document with the quality block removed, so a
 * note can be re-hashed deterministically.
 *
 * @param {unknown} note
 * @param {{schemaValid?: boolean}} [options]
 */
export function deriveNoteQuality(note, { schemaValid = false } = {}) {
  const claims = claimRows(note)
  const bodyPurity = checkBodyPurity(note?.body)
  const claimPurity = claims.map((claim, index) =>
    checkBodyPurity(claim?.text, `claims[${index}].text`),
  )
  const projections = projectPending(note)

  const anchorLevels = (isPlainObject(note) && Array.isArray(note.anchors) ? note.anchors : []).every(
    (anchor) => SOURCE_LEVELS.includes(anchor?.sourceLevel),
  )
  const divergenceLevels = (
    isPlainObject(note) && Array.isArray(note.divergence) ? note.divergence : []
  ).every(
    (row) =>
      Array.isArray(row?.sides) &&
      row.sides.every((side) => SOURCE_LEVELS.includes(side?.sourceLevel)),
  )
  const sourceLevels = (isPlainObject(note) && Array.isArray(note.sources) ? note.sources : []).every(
    (source) => SOURCE_LEVELS.includes(source?.level),
  )
  const referenceRows = isPlainObject(note) && Array.isArray(note.references) ? note.references : []
  const referenceLevels = referenceRows.every((reference) =>
    SOURCE_LEVELS.includes(reference?.sourceLevel),
  )
  const anchorRows = isPlainObject(note) && Array.isArray(note.anchors) ? note.anchors : []
  const sourceRows = isPlainObject(note) && Array.isArray(note.sources) ? note.sources : []
  const integritySealed =
    (anchorRows.length > 0 || referenceRows.length > 0) &&
    anchorRows.every(
      (anchor) =>
        anchor?.hashAlgorithm === ANCHOR_HASH_ALGORITHM &&
        anchor?.hash === anchorContentHash(anchor),
    ) &&
    sourceRows.every(
      (source) =>
        source?.hashAlgorithm === SOURCE_HASH_ALGORITHM &&
        source?.hash === sourceContentHash(source),
    )
    && referenceRows.every(
      (reference) =>
        reference?.hashAlgorithm === REFERENCE_HASH_ALGORITHM &&
        reference?.hash === referenceContentHash(reference),
    )

  return {
    schemaValid: schemaValid === true,
    bodyPure: bodyPurity.ok && claimPurity.every((result) => result.ok),
    pendingFourPlaces: projections.allFour,
    sourceLevelsApplied: anchorLevels && divergenceLevels && sourceLevels && referenceLevels,
    integritySealed,
    hash: noteContentHash(note),
  }
}

// ---------------------------------------------------------------------------
// Note validation
// ---------------------------------------------------------------------------

/**
 * Shape-only checks for `note.templateData`. Template-specific rules (field
 * types, required keys, own-words checks) live in templates.js and are applied
 * by `validateTemplateData`; contracts only enforces that the block is an
 * object, that list-shaped keys really are arrays, that every `claimId` points
 * at a claim in `note.claims`, and that `cautions[].kind` is conflict/pending.
 */
function validateTemplateDataShape(data, claimsById, claimsKnown) {
  const errors = []
  const seen = new WeakSet()
  const seenErrors = new Set()
  const push = (code, pathName, message, extra = {}) => {
    const key = `${code}|${pathName}`
    if (seenErrors.has(key)) return
    seenErrors.add(key)
    errors.push(error(code, pathName, message, extra))
  }
  const visit = (value, pathName) => {
    if (value === null || typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${pathName}[${index}]`))
      return
    }
    for (const [key, child] of Object.entries(value)) {
      const childPath = `${pathName}.${key}`
      if (key === 'claimId') {
        if (!isNonEmptyString(child)) {
          push('INVALID_TEMPLATE_DATA', childPath, 'claimId must be a non-empty string')
        } else if (claimsKnown && !claimsById.has(child)) {
          push(
            'UNKNOWN_TEMPLATE_CLAIM',
            childPath,
            `claimId ${child} does not match a claim in note.claims`,
            { claimId: child },
          )
        }
        continue
      }
      if (TEMPLATE_DATA_ARRAY_KEYS.includes(key) && !Array.isArray(child)) {
        push('INVALID_TEMPLATE_DATA', childPath, `${key} must be an array`)
        visit(child, childPath)
        continue
      }
      if (key === 'cautions' && Array.isArray(child)) {
        child.forEach((item, index) => {
          const itemPath = `${childPath}[${index}]`
          if (!isPlainObject(item)) {
            push('INVALID_TEMPLATE_DATA', itemPath, 'caution entries must be objects')
            return
          }
          if (item.kind !== 'conflict' && item.kind !== 'pending') {
            push(
              'INVALID_TEMPLATE_DATA',
              `${itemPath}.kind`,
              "cautions[].kind must be 'conflict' or 'pending'",
            )
          }
        })
      }
      visit(child, childPath)
    }
  }
  visit(data, 'templateData')
  return errors
}

/** Shape checks for the optional `note.snapshot` reference (D8 single copy). */
function validateSnapshotReference(value, pathName, errors) {
  const push = (code, at, message) => errors.push(error(code, at, message))
  if (!isPlainObject(value)) {
    push('INVALID_SNAPSHOT', pathName, 'snapshot must be an object')
    return
  }
  if (typeof value.bvid !== 'string' || !BVID_RE.test(value.bvid)) {
    push('INVALID_SNAPSHOT', `${pathName}.bvid`, 'snapshot.bvid must look like BV + 10 chars')
  }
  if (hasOwn(value, 'capturedAt') && value.capturedAt !== undefined) {
    if (!isNonEmptyString(value.capturedAt)) {
      push('INVALID_SNAPSHOT', `${pathName}.capturedAt`, 'snapshot.capturedAt must be a non-empty string')
    }
  } else {
    push('INVALID_SNAPSHOT', `${pathName}.capturedAt`, 'snapshot.capturedAt is required')
  }
  if (hasOwn(value, 'p') && value.p !== undefined) {
    if (!Number.isSafeInteger(value.p) || value.p < 1) {
      push('INVALID_SNAPSHOT', `${pathName}.p`, 'snapshot.p must be a positive integer')
    }
  }
  if (hasOwn(value, 'hash') && value.hash !== undefined && value.hash !== null) {
    if (typeof value.hash !== 'string' || !SNAPSHOT_HASH_RE.test(value.hash)) {
      push('INVALID_SNAPSHOT', `${pathName}.hash`, 'snapshot.hash must be a sha256 digest')
    }
  }
  if (hasOwn(value, 'videoBackup') && value.videoBackup !== undefined) {
    if (!SNAPSHOT_VIDEO_BACKUP_STATES.includes(value.videoBackup)) {
      push(
        'INVALID_SNAPSHOT',
        `${pathName}.videoBackup`,
        'snapshot.videoBackup must be one of ' + SNAPSHOT_VIDEO_BACKUP_STATES.join(', '),
      )
    }
  }
}

/**
 * Validate a NoteDocument against the architecture contract. Never throws.
 *
 * @param {unknown} note
 * @returns {{ ok: boolean, errors: Array<{code: string, path: string, message: string}>, derived: ReturnType<typeof deriveNoteQuality> }}
 */
export function validateNote(note) {
  const errors = []

  if (!isPlainObject(note)) {
    return {
      ok: false,
      errors: [error('SCHEMA_TYPE', 'note', 'a note must be a JSON object')],
      derived: deriveNoteQuality(note, { schemaValid: false }),
    }
  }

  if (!SUPPORTED_NOTE_SCHEMA_VERSIONS.includes(note.schemaVersion)) {
    errors.push(
      error('SCHEMA_VERSION', 'note.schemaVersion', `schemaVersion must be one of ${SUPPORTED_NOTE_SCHEMA_VERSIONS.join(', ')}`),
    )
  }
  if (note.schemaVersion === NOTE_SCHEMA_VERSION_V2 && !Array.isArray(note.references)) {
    errors.push(error('REFERENCES_TYPE', 'note.references', 'schemaVersion 2 notes need a references array'))
  }
  if (typeof note.id !== 'string' || !NOTE_ID_RE.test(note.id)) {
    errors.push(error('NOTE_ID', 'note.id', 'id must look like note_<stamp>_<suffix>'))
  }
  if (!isNonEmptyString(note.title)) {
    errors.push(error('TITLE', 'note.title', 'title must be a non-empty string'))
  }
  if (hasOwn(note, 'titleSource') && note.titleSource !== undefined) {
    if (note.titleSource !== 'model' && note.titleSource !== 'source' && note.titleSource !== 'manual') {
      errors.push(
        error('TITLE_SOURCE_INVALID', 'note.titleSource', "titleSource must be 'model', 'source' or 'manual'"),
      )
    }
  }
  if (note.titleSource === 'manual') {
    if (!isNonEmptyString(note.title) || /[\r\n]/.test(note.title) || [...note.title].length > MANUAL_TITLE_MAX) {
      errors.push(error('TITLE_TOO_LONG', 'note.title', 'a manual title must be one line and at most ' + MANUAL_TITLE_MAX + ' characters'))
    }
    const manual = isPlainObject(note.manualEdit) ? note.manualEdit : null
    if (!manual || !isIsoDate(manual.titleEditedAt) || !isNonEmptyString(manual.originalTitle)) {
      errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit', 'a manual title needs titleEditedAt and originalTitle'))
    }
  }
  if (hasOwn(note, 'personalNote') && note.personalNote !== undefined) {
    const personal = note.personalNote
    if (
      typeof personal !== 'string' ||
      !personal.trim() ||
      personal.includes('\r') ||
      personal !== personal.trim() ||
      [...personal].length > PERSONAL_NOTE_MAX ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(personal)
    ) {
      errors.push(error('PERSONAL_NOTE_INVALID', 'note.personalNote', 'personalNote must be trimmed plain text with LF newlines, at most ' + PERSONAL_NOTE_MAX + ' characters'))
    }
  }
  if (hasOwn(note, 'manualEdit') && note.manualEdit !== undefined) {
    const manual = note.manualEdit
    if (!isPlainObject(manual)) {
      errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit', 'manualEdit must be an object'))
    } else {
      const allowed = ['titleEditedAt', 'originalTitle', 'supplementEditedAt']
      for (const key of Object.keys(manual)) {
        if (!allowed.includes(key)) errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit.' + key, 'unknown manualEdit field'))
      }
      if (manual.titleEditedAt !== undefined && !isIsoDate(manual.titleEditedAt)) {
        errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit.titleEditedAt', 'titleEditedAt must be an ISO timestamp'))
      }
      if (manual.supplementEditedAt !== undefined && !isIsoDate(manual.supplementEditedAt)) {
        errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit.supplementEditedAt', 'supplementEditedAt must be an ISO timestamp'))
      }
      if (manual.originalTitle !== undefined && (!isNonEmptyString(manual.originalTitle) || /[\r\n]/.test(manual.originalTitle))) {
        errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit.originalTitle', 'originalTitle must be one non-empty line'))
      }
      if (manual.titleEditedAt !== undefined && !isNonEmptyString(manual.originalTitle)) {
        errors.push(error('MANUAL_EDIT_INVALID', 'note.manualEdit.originalTitle', 'manual title provenance needs originalTitle'))
      }
      if (manual.titleEditedAt !== undefined && note.titleSource !== 'manual') {
        errors.push(error('MANUAL_EDIT_INVALID', 'note.titleSource', 'titleEditedAt requires titleSource manual'))
      }
    }
  }
  if (hasOwn(note, 'overview') && note.overview !== undefined) {
    if (!isNonEmptyString(note.overview)) {
      errors.push(error('OVERVIEW_INVALID', 'note.overview', 'overview must be a non-empty string'))
    } else {
      errors.push(...checkBodyPurity(note.overview, 'note.overview').errors)
      if ([...note.overview].length > NOTE_OVERVIEW_MAX) {
        errors.push(
          error('OVERVIEW_TOO_LONG', 'note.overview', 'overview exceeds the safety ceiling of ' + NOTE_OVERVIEW_MAX + ' characters'),
        )
      }
    }
  }
  if (!NOTE_TEMPLATES.includes(note.template)) {
    errors.push(
      error('TEMPLATE', 'note.template', `template must be one of ${NOTE_TEMPLATES.join(', ')}`),
    )
  }
  // v2 optional template / snapshot references ------------------------------
  if (hasOwn(note, 'templateId') && note.templateId !== undefined) {
    if (!isValidTemplateId(note.templateId)) {
      errors.push(
        error(
          'INVALID_TEMPLATE_ID',
          'note.templateId',
          'templateId must be a lowercase slug such as recipe (max 40 chars)',
        ),
      )
    }
  }
  if (hasOwn(note, 'templateVersion') && note.templateVersion !== undefined) {
    if (!isNonEmptyString(note.templateVersion)) {
      errors.push(
        error('INVALID_TEMPLATE_VERSION', 'note.templateVersion', 'templateVersion must be a non-empty string'),
      )
    }
  }
  if (hasOwn(note, 'templateData') && note.templateData !== undefined && !isPlainObject(note.templateData)) {
    errors.push(error('INVALID_TEMPLATE_DATA', 'note.templateData', 'templateData must be an object'))
  }
  if (hasOwn(note, 'snapshot') && note.snapshot !== undefined) {
    validateSnapshotReference(note.snapshot, 'note.snapshot', errors)
  }
  if (!isIsoDate(note.createdAt)) {
    errors.push(error('CREATED_AT', 'note.createdAt', 'createdAt must be an ISO timestamp'))
  }
  if (!isIsoDate(note.updatedAt)) {
    errors.push(error('UPDATED_AT', 'note.updatedAt', 'updatedAt must be an ISO timestamp'))
  }
  if (typeof note.demo !== 'boolean') {
    errors.push(error('DEMO_TYPE', 'note.demo', 'demo must be a boolean'))
  }

  // source metadata ---------------------------------------------------------
  const source = note.source
  if (!isPlainObject(source)) {
    errors.push(error('SOURCE_TYPE', 'note.source', 'source must be an object'))
  } else {
    if (typeof source.bvid !== 'string' || !BVID_RE.test(source.bvid)) {
      errors.push(error('SOURCE_BVID', 'note.source.bvid', 'bvid must look like BV + 10 base58 chars'))
    }
    if (!isFiniteNumber(source.aid) || source.aid < 0) {
      errors.push(error('SOURCE_AID', 'note.source.aid', 'aid must be a non-negative number'))
    }
    if (!isFiniteNumber(source.cid) || source.cid < 0) {
      errors.push(error('SOURCE_CID', 'note.source.cid', 'cid must be a non-negative number'))
    }
    if (!isHttpUrl(source.url)) {
      errors.push(error('SOURCE_URL', 'note.source.url', 'source.url must be an http(s) URL'))
    }
    if (!isNonEmptyString(source.title)) {
      errors.push(error('SOURCE_TITLE', 'note.source.title', 'source.title must be a non-empty string'))
    }
    if (typeof source.owner !== 'string' || source.owner.length === 0) {
      errors.push(error('SOURCE_OWNER', 'note.source.owner', 'source.owner must be a non-empty string'))
    }
    if (!isFiniteNumber(source.durationSec) || source.durationSec < 0) {
      errors.push(
        error('SOURCE_DURATION', 'note.source.durationSec', 'durationSec must be a non-negative number'),
      )
    }
    if (!isIsoDate(source.fetchedAt)) {
      errors.push(error('SOURCE_FETCHED_AT', 'note.source.fetchedAt', 'fetchedAt must be an ISO timestamp'))
    }
    if (hasOwn(source, 'provenance') && !PROVENANCE_VALUES.includes(source.provenance)) {
      errors.push(
        error(
          'SOURCE_PROVENANCE_INVALID',
          'note.source.provenance',
          'provenance must be one of ' + PROVENANCE_VALUES.join(', '),
        ),
      )
    }
  }

  // body purity -------------------------------------------------------------
  const bodyPurity = checkBodyPurity(note.body)
  errors.push(...bodyPurity.errors)

  // anchors -----------------------------------------------------------------
  const anchors = Array.isArray(note.anchors) ? note.anchors : null
  const anchorsById = new Map()
  if (!anchors) {
    errors.push(error('ANCHORS_TYPE', 'note.anchors', 'anchors must be an array'))
  } else {
    anchors.forEach((anchor, index) => {
      const result = validateAnchor(anchor, `anchors[${index}]`)
      errors.push(...result.errors)
      if (isPlainObject(anchor) && typeof anchor.id === 'string') {
        if (anchorsById.has(anchor.id)) {
          errors.push(error('ANCHOR_ID', `anchors[${index}].id`, 'anchor ids must be unique'))
        } else {
          anchorsById.set(anchor.id, anchor)
        }
      }
    })
  }

  // non-time references (comments, external pages, description) -------------
  const references = Array.isArray(note.references) ? note.references : []
  const referencesById = new Map()
  references.forEach((reference, index) => {
    const result = validateReference(reference, `references[${index}]`)
    errors.push(...result.errors)
    if (isPlainObject(reference) && typeof reference.id === 'string') {
      if (referencesById.has(reference.id)) {
        errors.push(error('REFERENCE_ID', `references[${index}].id`, 'reference ids must be unique'))
      } else {
        referencesById.set(reference.id, reference)
      }
    }
  })

  // claims ------------------------------------------------------------------
  const claims = Array.isArray(note.claims) ? note.claims : null
  const claimsById = new Map()
  const unresolvedClaimIds = []
  if (!claims || claims.length === 0) {
    errors.push(error('CLAIMS_TYPE', 'note.claims', 'claims must be a non-empty array'))
  } else {
    claims.forEach((claim, index) => {
      const base = `claims[${index}]`
      if (!isPlainObject(claim)) {
        errors.push(error('CLAIM_TYPE', base, 'claim must be an object'))
        return
      }
      if (typeof claim.id !== 'string' || !CLAIM_ID_RE.test(claim.id)) {
        errors.push(error('CLAIM_ID', `${base}.id`, 'claim id must look like claim_1'))
      } else if (claimsById.has(claim.id)) {
        errors.push(error('CLAIM_ID', `${base}.id`, 'claim ids must be unique'))
      } else {
        claimsById.set(claim.id, claim)
      }
      if (!isNonEmptyString(claim.text)) {
        errors.push(error('CLAIM_TEXT', `${base}.text`, 'claim text must be a non-empty string'))
      } else {
        errors.push(...checkBodyPurity(claim.text, `${base}.text`).errors)
      }
      if (!Array.isArray(claim.cite)) {
        errors.push(error('CLAIM_CITE', `${base}.cite`, 'cite must be an array of citation numbers'))
      } else {
        const seen = new Set()
        claim.cite.forEach((number, citeIndex) => {
          if (!Number.isInteger(number) || number < 1) {
            errors.push(
              error('CLAIM_CITE', `${base}.cite[${citeIndex}]`, 'citation numbers must be positive integers'),
            )
            return
          }
          if (seen.has(number)) {
            errors.push(error('CLAIM_CITE', `${base}.cite[${citeIndex}]`, 'duplicate citation number'))
          }
          seen.add(number)
        })
        if (typeof claim.text === 'string') {
          for (const marker of extractCitationMarkers(claim.text)) {
            if (!seen.has(marker)) {
              errors.push(
                error(
                  'CLAIM_CITE',
                  `${base}.text`,
                  `marker [${marker}] is not declared in claim.cite`,
                  { marker },
                ),
              )
            }
          }
        }
        if (typeof claim.text === 'string' && Array.isArray(claim.cite)) {
          const textMarkers = extractCitationMarkers(claim.text)
          for (const number of claim.cite) {
            if (!Number.isInteger(number) || number < 1) continue
            if (textMarkers.has(number)) continue
            errors.push(
              error(
                'CLAIM_CITE_MARKER_MISSING',
                base + '.cite',
                'citation [' + number + '] is not written in the claim text',
                { marker: number },
              ),
            )
          }
        }
      }
      if (!Array.isArray(claim.anchors)) {
        errors.push(error('CLAIM_ANCHORS', `${base}.anchors`, 'anchors must be an array of anchor ids'))
      } else {
        const seen = new Set()
        claim.anchors.forEach((anchorId, anchorIndex) => {
          if (typeof anchorId !== 'string') {
            errors.push(error('CLAIM_ANCHORS', `${base}.anchors[${anchorIndex}]`, 'anchor id must be a string'))
            return
          }
          if (seen.has(anchorId)) {
            errors.push(error('CLAIM_ANCHORS', `${base}.anchors[${anchorIndex}]`, 'duplicate anchor id'))
          }
          seen.add(anchorId)
          if (anchors && !anchorsById.has(anchorId)) {
            errors.push(
              error(
                'CLAIM_ANCHORS',
                `${base}.anchors[${anchorIndex}]`,
                `anchor ${anchorId} is not defined in note.anchors`,
              ),
            )
          }
        })
      }
      if (claim.references !== undefined && !Array.isArray(claim.references)) {
        errors.push(error('CLAIM_REFERENCES', `${base}.references`, 'references must be an array of reference ids'))
      } else if (Array.isArray(claim.references)) {
        const seenRefs = new Set()
        claim.references.forEach((referenceId, referenceIndex) => {
          if (typeof referenceId !== 'string') {
            errors.push(error('CLAIM_REFERENCES', `${base}.references[${referenceIndex}]`, 'reference id must be a string'))
            return
          }
          if (seenRefs.has(referenceId)) {
            errors.push(error('CLAIM_REFERENCES', `${base}.references[${referenceIndex}]`, 'duplicate reference id'))
          }
          seenRefs.add(referenceId)
          if (!referencesById.has(referenceId)) {
            errors.push(error('CLAIM_REFERENCES', `${base}.references[${referenceIndex}]`, `reference ${referenceId} is not defined in note.references`))
          }
        })
      }
      if (typeof claim.unresolved !== 'boolean') {
        errors.push(error('CLAIM_UNRESOLVED_FLAG', `${base}.unresolved`, 'unresolved must be a boolean'))
      } else if (claim.unresolved === true) {
        unresolvedClaimIds.push(claim.id)
        if (!PENDING_REASONS.includes(claim.pendingReason)) {
          errors.push(
            error(
              'CLAIM_PENDING_REASON',
              `${base}.pendingReason`,
              `unresolved claims need a pendingReason (${PENDING_REASONS.join(', ')})`,
            ),
          )
        }
      } else {
        if (claim.pendingReason !== null && claim.pendingReason !== undefined) {
          errors.push(
            error(
              'CLAIM_PENDING_REASON',
              `${base}.pendingReason`,
              'resolved claims must set pendingReason to null',
            ),
          )
        }
        const hasTimeEvidence =
          Array.isArray(claim.anchors) &&
          claim.anchors.length > 0 &&
          Array.isArray(claim.cite) &&
          claim.cite.length > 0
        const hasReferences = Array.isArray(claim.references) && claim.references.length > 0
        if (!hasTimeEvidence && !hasReferences) {
          errors.push(
            error(
              'CLAIM_WITHOUT_EVIDENCE',
              `${base}.anchors`,
              'a resolved claim needs at least one anchor citation or reference',
            ),
          )
        }
      }
    })
  }

  // templateData (shape only; field rules live in templates.js) ------------
  if (isPlainObject(note.templateData)) {
    errors.push(
      ...validateTemplateDataShape(note.templateData, claimsById, Array.isArray(note.claims)),
    )
  }

  // pending -----------------------------------------------------------------
  const pending = Array.isArray(note.pending) ? note.pending : null
  const pendingIds = new Set()
  if (!pending) {
    errors.push(error('PENDING_TYPE', 'note.pending', 'pending must be an array'))
  } else {
    pending.forEach((entry, index) => {
      const base = `pending[${index}]`
      if (!isPlainObject(entry)) {
        errors.push(error('PENDING_TYPE', base, 'pending entry must be an object'))
        return
      }
      if (typeof entry.claimId !== 'string' || !CLAIM_ID_RE.test(entry.claimId)) {
        errors.push(error('PENDING_UNKNOWN_CLAIM', `${base}.claimId`, 'claimId must look like claim_1'))
      } else {
        if (pendingIds.has(entry.claimId)) {
          errors.push(error('PENDING_DUPLICATE', `${base}.claimId`, 'a claim may appear only once in pending'))
        }
        pendingIds.add(entry.claimId)
      }
      const claim = claimsById.get(entry.claimId)
      if (!claim) {
        errors.push(
          error('PENDING_UNKNOWN_CLAIM', `${base}.claimId`, 'pending entry does not match a claim'),
        )
      } else {
        if (claim.unresolved !== true) {
          errors.push(
            error(
              'PENDING_UNKNOWN_CLAIM',
              `${base}.claimId`,
              'only unresolved claims may appear in pending',
            ),
          )
        }
        if (
          typeof entry.text === 'string' &&
          typeof claim.text === 'string' &&
          normalizeProse(entry.text) !== normalizeProse(claim.text)
        ) {
          errors.push(
            error('PENDING_TEXT_MISMATCH', `${base}.text`, 'pending text must match the claim text'),
          )
        }
        if (entry.reason !== claim.pendingReason) {
          errors.push(
            error(
              'PENDING_REASON_INVALID',
              `${base}.reason`,
              'pending reason must match claim.pendingReason',
            ),
          )
        }
      }
      if (!isNonEmptyString(entry.text)) {
        errors.push(error('PENDING_TYPE', `${base}.text`, 'pending text must be a non-empty string'))
        errors.push(...checkBodyPurity(entry.text, `${base}.text`).errors)
      }
      if (!PENDING_REASONS.includes(entry.reason)) {
        errors.push(error('PENDING_REASON_INVALID', `${base}.reason`, 'unknown pending reason'))
      }
      if (!isPlainObject(entry.projections)) {
        errors.push(
          error('PENDING_PROJECTIONS_SHAPE', `${base}.projections`, 'projections must be an object'),
        )
      } else {
        for (const key of PENDING_PROJECTIONS) {
          if (entry.projections[key] !== true) {
            errors.push(
              error(
                'PENDING_PROJECTION_FALSE',
                `${base}.projections.${key}`,
                'every pending claim must be projected into all four places',
              ),
            )
          }
        }
      }
    })
  }

  if (pending) {
    for (const claimId of unresolvedClaimIds) {
      if (typeof claimId === 'string' && !pendingIds.has(claimId)) {
        errors.push(
          error(
            'PENDING_MISSING_FOR_CLAIM',
            'pending',
            `unresolved claim ${claimId} must appear in pending`,
            { claimId },
          ),
        )
      }
    }
    const projections = projectPending(note)
    for (const projectionError of projections.errors) {
      if (!['PENDING_NOT_IN_BODY', 'PENDING_NOT_PROJECTED'].includes(projectionError.code)) continue
      if (
        errors.some(
          (existing) =>
            existing.code === projectionError.code && existing.path === projectionError.path,
        )
      ) {
        continue
      }
      errors.push(projectionError)
    }
  }

  // divergence --------------------------------------------------------------
  if (!Array.isArray(note.divergence)) {
    errors.push(error('DIVERGENCE_TYPE', 'note.divergence', 'divergence must be an array'))
  } else {
    note.divergence.forEach((row, index) => {
      const base = `divergence[${index}]`
      if (!isPlainObject(row)) {
        errors.push(error('DIVERGENCE_TYPE', base, 'divergence entry must be an object'))
        return
      }
      if (typeof row.id !== 'string' || !DIVERGENCE_ID_RE.test(row.id)) {
        errors.push(error('DIVERGENCE_ID', `${base}.id`, 'id must look like divergence_1'))
      }
      if (!isNonEmptyString(row.question)) {
        errors.push(error('DIVERGENCE_QUESTION', `${base}.question`, 'question must be a non-empty string'))
      }
      if (row.neutral !== true) {
        errors.push(error('DIVERGENCE_NOT_NEUTRAL', `${base}.neutral`, 'divergence must stay neutral'))
      }
      if (hasOwn(row, 'winner')) {
        errors.push(error('DIVERGENCE_HAS_WINNER', `${base}.winner`, 'a divergence must not choose a winner'))
      }
      if (!Array.isArray(row.sides) || row.sides.length < 2) {
        errors.push(error('DIVERGENCE_SIDES', `${base}.sides`, 'divergence needs at least two sides'))
        return
      }
      row.sides.forEach((side, sideIndex) => {
        const sideBase = `${base}.sides[${sideIndex}]`
        if (!isPlainObject(side)) {
          errors.push(error('DIVERGENCE_SIDES', sideBase, 'side must be an object'))
          return
        }
        if (!isNonEmptyString(side.label)) {
          errors.push(error('DIVERGENCE_SIDES', `${sideBase}.label`, 'label must be a non-empty string'))
        }
        if (!isNonEmptyString(side.text)) {
          errors.push(error('DIVERGENCE_SIDES', `${sideBase}.text`, 'text must be a non-empty string'))
        }
        if (!SOURCE_LEVELS.includes(side.sourceLevel)) {
          errors.push(
            error('SOURCE_LEVEL_INVALID', `${sideBase}.sourceLevel`, 'unknown source level'),
          )
        }
        if (typeof side.evidence !== 'string') {
          errors.push(error('DIVERGENCE_SIDES', `${sideBase}.evidence`, 'evidence must be a string'))
        }
      })
    })
  }

  // sources -----------------------------------------------------------------
  const sources = Array.isArray(note.sources) ? note.sources : null
  const sourceIds = new Set()
  if (!sources) {
    errors.push(error('SOURCES_TYPE', 'note.sources', 'sources must be an array'))
  } else {
    sources.forEach((sourceRow, index) => {
      const base = `sources[${index}]`
      if (!isPlainObject(sourceRow)) {
        errors.push(error('SOURCES_TYPE', base, 'source must be an object'))
        return
      }
      if (typeof sourceRow.id !== 'string' || !SOURCE_ID_RE.test(sourceRow.id)) {
        errors.push(error('SOURCE_ID', `${base}.id`, 'id must look like source_1'))
      } else if (sourceIds.has(sourceRow.id)) {
        errors.push(error('SOURCE_ID', `${base}.id`, 'source ids must be unique'))
      }
      sourceIds.add(sourceRow.id)
      if (!SOURCE_LEVELS.includes(sourceRow.level)) {
        errors.push(error('SOURCE_LEVEL_INVALID', `${base}.level`, 'unknown source level'))
      }
      if (!isNonEmptyString(sourceRow.title)) {
        errors.push(error('SOURCE_TITLE', `${base}.title`, 'title must be a non-empty string'))
      }
      if (!isHttpUrl(sourceRow.url)) {
        errors.push(error('SOURCE_URL', `${base}.url`, 'url must be an http(s) URL'))
      }
      if (!isIsoDate(sourceRow.fetchedAt)) {
        errors.push(error('SOURCE_FETCHED_AT', `${base}.fetchedAt`, 'fetchedAt must be an ISO timestamp'))
      }
      if (typeof sourceRow.hash !== 'string' || !SHA256_RE.test(sourceRow.hash)) {
        errors.push(error('SOURCE_HASH', `${base}.hash`, 'hash must look like sha256:<64 hex chars>'))
      }
    })
    sources.forEach((sourceRow, index) => {
      if (!isPlainObject(sourceRow)) return
      const base = 'sources[' + index + ']'
      if (hasOwn(sourceRow, 'provenance')) {
        if (!PROVENANCE_VALUES.includes(sourceRow.provenance)) {
          errors.push(
            error(
              'SOURCE_PROVENANCE_INVALID',
              base + '.provenance',
              'provenance must be one of ' + PROVENANCE_VALUES.join(', '),
            ),
          )
        } else if (
          sourceRow.level === 'original' &&
          sourceRow.provenance !== 'human' &&
          sourceRow.provenance !== 'demo'
        ) {
          errors.push(
            error(
              'SOURCE_PROVENANCE_LEVEL_CONFLICT',
              base + '.provenance',
              'AI, translated or unknown evidence cannot be labelled original',
            ),
          )
        }
      }
      if (hasOwn(sourceRow, 'hashAlgorithm')) {
        if (sourceRow.hashAlgorithm !== SOURCE_HASH_ALGORITHM) {
          errors.push(
            error('SOURCE_HASH_ALGORITHM', base + '.hashAlgorithm', 'unknown source hash algorithm'),
          )
        } else if (
          typeof sourceRow.hash === 'string' &&
          SHA256_RE.test(sourceRow.hash) &&
          sourceRow.hash !== sourceContentHash(sourceRow)
        ) {
          errors.push(
            error(
              'SOURCE_HASH_MISMATCH',
              base + '.hash',
              'source hash does not match its level/title/url content',
            ),
          )
        }
      }
    })
  }

  // citation index ----------------------------------------------------------
  const citationIndex = note.citationIndex
  if (!isPlainObject(citationIndex)) {
    errors.push(error('CITATION_INDEX_TYPE', 'note.citationIndex', 'citationIndex must be an object'))
  } else {
    for (const [key, anchorId] of Object.entries(citationIndex)) {
      if (!/^[1-9]\d*$/.test(key)) {
        errors.push(
          error('CITATION_INDEX_KEY', `note.citationIndex.${key}`, 'keys must be positive integers'),
        )
        continue
      }
      if (typeof anchorId !== 'string' || (anchors && !anchorsById.has(anchorId))) {
        errors.push(
          error(
            'CITATION_INDEX_ANCHOR',
            `note.citationIndex.${key}`,
            'citation must point at a defined anchor',
          ),
        )
      }
    }
    if (claims) {
      claims.forEach((claim, claimIndex) => {
        if (!isPlainObject(claim) || !Array.isArray(claim.cite)) return
        claim.cite.forEach((number) => {
          if (!hasOwn(citationIndex, String(number))) {
            errors.push(
              error(
                'MISSING_CITATION_INDEX',
                `claims[${claimIndex}].cite`,
                `citation [${number}] has no citationIndex entry`,
                { marker: number },
              ),
            )
          }
        })
      })
    }
    if (typeof note.body === 'string') {
      for (const marker of extractCitationMarkers(note.body)) {
        if (!hasOwn(citationIndex, String(marker))) {
          errors.push(
            error(
              'MISSING_CITATION_INDEX',
              'note.body',
              `marker [${marker}] has no citationIndex entry`,
              { marker },
            ),
          )
        }
      }
    }
  }

  // citation/claim cross-checks ---------------------------------------------
  if (claims && isPlainObject(citationIndex)) {
    claims.forEach((claim, claimIndex) => {
      if (!isPlainObject(claim) || !Array.isArray(claim.cite)) return
      claim.cite.forEach((number) => {
        if (!Number.isInteger(number) || number < 1) return
        const anchorId = citationIndex[String(number)]
        if (typeof anchorId !== 'string') return
        if (!Array.isArray(claim.anchors) || !claim.anchors.includes(anchorId)) {
          errors.push(
            error(
              'CITATION_ANCHOR_MISMATCH',
              'claims[' + claimIndex + '].cite',
              'citation [' + number + '] maps to an anchor outside claim.anchors',
              { marker: number, anchorId },
            ),
          )
        }
      })
    })
    const bodyMarkers = typeof note.body === 'string' ? extractCitationMarkers(note.body) : new Set()
    const citedMarkers = new Set()
    const claimMarkers = new Set()
    claims.forEach((claim) => {
      if (!isPlainObject(claim)) return
      if (Array.isArray(claim.cite)) {
        claim.cite.forEach((number) => {
          if (Number.isInteger(number) && number > 0) citedMarkers.add(number)
        })
      }
      if (typeof claim.text === 'string') {
        for (const marker of extractCitationMarkers(claim.text)) claimMarkers.add(marker)
      }
    })
    for (const marker of bodyMarkers) {
      if (citedMarkers.has(marker)) continue
      errors.push(
        error(
          'BODY_MARKER_UNCLAIMED',
          'note.body',
          'marker [' + marker + '] is not cited by any claim',
          { marker },
        ),
      )
    }
    for (const marker of claimMarkers) {
      if (bodyMarkers.has(marker)) continue
      errors.push(
        error(
          'CLAIM_MARKER_NOT_IN_BODY',
          'note.claims',
          'claim marker [' + marker + '] does not appear in note.body',
          { marker },
        ),
      )
    }
  }

  // quality -----------------------------------------------------------------
  let derived
  try {
    derived = deriveNoteQuality(note, { schemaValid: false })
  } catch (cause) {
    derived = {
      schemaValid: false,
      bodyPure: false,
      pendingFourPlaces: false,
      sourceLevelsApplied: false,
      hash: null,
    }
    errors.push(
      error(
        'QUALITY_DERIVATION',
        'note',
        `quality could not be derived: ${cause instanceof Error ? cause.message : 'unknown error'}`,
      ),
    )
  }
  if (note.quality !== undefined && !isPlainObject(note.quality)) {
    errors.push(error('QUALITY_TYPE', 'note.quality', 'quality must be an object'))
  } else if (isPlainObject(note.quality) && note.quality.pendingFourPlaces === true && !derived.pendingFourPlaces) {
    errors.push(
      error(
        'PENDING_FOUR_PLACES_UNPROVEN',
        'note.quality.pendingFourPlaces',
        'quality.pendingFourPlaces is derived; the document does not prove it',
      ),
    )
  }
  derived.schemaValid = errors.length === 0

  return { ok: errors.length === 0, errors, derived }
}

// ---------------------------------------------------------------------------
// Ids, hashing, JSON helpers
// ---------------------------------------------------------------------------

/**
 * Deterministic note id generator. Both seed inputs can be injected in tests.
 *
 * @param {number} [now]
 * @param {() => number} [random]
 */
export function createNoteId(now = Date.now(), random = Math.random) {
  const stamp = Math.floor(Number(now) || 0).toString(36)
  const raw = Math.floor(Math.abs(Number(random()) || 0) * 36 ** 6)
  const suffix = raw.toString(36).padStart(6, '0').slice(0, 6)
  return `note_${stamp}_${suffix}`
}

/** sha256 digest with the `sha256:` prefix used by anchors, sources and quality. */
export function sha256(value) {
  return `sha256:${sha256Hex(value)}`
}

/** Bare 64-char hex digest (used by checksums.sha256). */
export function sha256Hex(value) {
  const buffer = Buffer.isBuffer(value)
    ? value
    : typeof value === 'string'
      ? Buffer.from(value, 'utf8')
      : Buffer.from(value instanceof Uint8Array ? value : String(value), 'utf8')
  return createHash('sha256').update(buffer).digest('hex')
}

/** Stable JSON for hashing: object keys sorted, array order preserved. */
export function canonicalJson(value) {
  const seen = new WeakSet()
  const walk = (current) => {
    if (current === null) return null
    const type = typeof current
    if (type === 'number') {
      if (!Number.isFinite(current)) throw new TypeError('cannot canonicalize a non-finite number')
      return current
    }
    if (type === 'string' || type === 'boolean') return current
    if (type === 'undefined') return undefined
    if (type !== 'object') throw new TypeError(`cannot canonicalize ${type}`)
    if (seen.has(current)) throw new TypeError('cannot canonicalize a circular value')
    seen.add(current)
    let result
    if (Array.isArray(current)) {
      result = current.map((item) => {
        const next = walk(item)
        return next === undefined ? null : next
      })
    } else {
      result = {}
      for (const key of Object.keys(current).sort()) {
        const next = walk(current[key])
        if (next !== undefined) result[key] = next
      }
    }
    seen.delete(current)
    return result
  }
  return JSON.stringify(walk(value))
}

export function hashObject(value) {
  return sha256(canonicalJson(value))
}

/** Hash a file's bytes (sync so callers can stay deterministic). */
export function hashFile(filePath) {
  return sha256(fs.readFileSync(filePath))
}

/** Content hash of a note, excluding the derived quality block. */
export function noteContentHash(note) {
  const { quality: _quality, ...rest } = isPlainObject(note) ? note : {}
  return hashObject(rest)
}

/**
 * Canonical content hash of one anchor. The hash covers the quoted text, the
 * time range, the source tier/kind and the same-second evidence, so editing any
 * of them invalidates a sealed note.
 */
export function anchorContentHash(anchor) {
  const row = isPlainObject(anchor) ? anchor : {}
  const evidence = isPlainObject(row.evidence) ? row.evidence : {}
  return hashObject({
    algorithm: ANCHOR_HASH_ALGORITHM,
    start: isFiniteNumber(row.start) ? row.start : null,
    end: isFiniteNumber(row.end) ? row.end : null,
    quote: typeof row.quote === 'string' ? row.quote : '',
    sourceLevel: typeof row.sourceLevel === 'string' ? row.sourceLevel : '',
    kind: typeof row.kind === 'string' ? row.kind : '',
    provenance: typeof row.provenance === 'string' ? row.provenance : null,
    sourceUrl: typeof row.sourceUrl === 'string' ? row.sourceUrl : null,
    evidence: {
      subtitle: typeof evidence.subtitle === 'string' ? evidence.subtitle : '',
      danmaku: Array.isArray(evidence.danmaku)
        ? evidence.danmaku.filter((value) => typeof value === 'string')
        : [],
      comments: Array.isArray(evidence.comments)
        ? evidence.comments.filter((value) => typeof value === 'string')
        : [],
    },
  })
}

/** Canonical content hash of one non-time evidence reference (comment, page, description). */
export function referenceContentHash(reference) {
  const row = isPlainObject(reference) ? reference : {}
  return hashObject({
    algorithm: REFERENCE_HASH_ALGORITHM,
    kind: typeof row.kind === 'string' ? row.kind : '',
    quote: typeof row.quote === 'string' ? row.quote : '',
    title: typeof row.title === 'string' ? row.title : '',
    sourceUrl: typeof row.sourceUrl === 'string' ? row.sourceUrl : null,
    sourceLevel: typeof row.sourceLevel === 'string' ? row.sourceLevel : '',
    provenance: typeof row.provenance === 'string' ? row.provenance : null,
    fetchedAt: typeof row.fetchedAt === 'string' ? row.fetchedAt : null,
  })
}

/** Validate one off-video evidence reference. Never throws. */
export function validateReference(reference, pathName = 'reference') {
  const errors = []
  if (!isPlainObject(reference)) {
    return { ok: false, errors: [error('REFERENCE_TYPE', pathName, 'reference must be an object')] }
  }
  if (typeof reference.id !== 'string' || !REFERENCE_ID_RE.test(reference.id)) {
    errors.push(error('REFERENCE_ID', `${pathName}.id`, 'reference id must look like ref_1'))
  }
  if (!REFERENCE_KINDS.includes(reference.kind)) {
    errors.push(error('REFERENCE_KIND', `${pathName}.kind`, `kind must be one of ${REFERENCE_KINDS.join(', ')}`))
  }
  if (!isNonEmptyString(reference.quote)) {
    errors.push(error('REFERENCE_QUOTE', `${pathName}.quote`, 'quote must be the verbatim captured evidence text'))
  }
  if (!isHttpUrl(reference.sourceUrl)) {
    errors.push(error('REFERENCE_URL', `${pathName}.sourceUrl`, 'sourceUrl must be an http(s) URL'))
  }
  if (!SOURCE_LEVELS.includes(reference.sourceLevel)) {
    errors.push(error('SOURCE_LEVEL_INVALID', `${pathName}.sourceLevel`, `sourceLevel must be one of ${SOURCE_LEVELS.join(', ')}`))
  }
  if (hasOwn(reference, 'title') && reference.title !== undefined) {
    if (typeof reference.title !== 'string' || !reference.title.trim()) {
      errors.push(error('REFERENCE_TITLE', `${pathName}.title`, 'title must be a non-empty string when present'))
    }
  }
  if (!isIsoDate(reference.fetchedAt)) {
    errors.push(error('REFERENCE_FETCHED_AT', `${pathName}.fetchedAt`, 'fetchedAt must be an ISO timestamp'))
  }
  if (hasOwn(reference, 'provenance') && reference.provenance !== undefined) {
    if (!PROVENANCE_VALUES.includes(reference.provenance)) {
      errors.push(error('SOURCE_PROVENANCE_INVALID', `${pathName}.provenance`, 'provenance must be one of ' + PROVENANCE_VALUES.join(', ')))
    } else if (
      reference.sourceLevel === 'original' &&
      reference.provenance !== 'human' &&
      reference.provenance !== 'demo'
    ) {
      errors.push(error('SOURCE_PROVENANCE_LEVEL_CONFLICT', `${pathName}.provenance`, 'AI, translated or unknown evidence cannot be labelled original'))
    }
  }
  if (typeof reference.hash !== 'string' || !SHA256_RE.test(reference.hash)) {
    errors.push(error('REFERENCE_HASH', `${pathName}.hash`, 'hash must look like sha256:<64 hex chars>'))
  }
  if (hasOwn(reference, 'hashAlgorithm') && reference.hashAlgorithm !== REFERENCE_HASH_ALGORITHM) {
    errors.push(error('REFERENCE_HASH_ALGORITHM', `${pathName}.hashAlgorithm`, 'unknown reference hash algorithm'))
  } else if (
    typeof reference.hash === 'string' &&
    SHA256_RE.test(reference.hash) &&
    reference.hash !== referenceContentHash(reference)
  ) {
    errors.push(error('REFERENCE_HASH_MISMATCH', `${pathName}.hash`, 'reference hash does not match its captured evidence'))
  }
  return { ok: errors.length === 0, errors }
}

/** Canonical content hash of one external source row. */
export function sourceContentHash(source) {
  const row = isPlainObject(source) ? source : {}
  return hashObject({
    algorithm: SOURCE_HASH_ALGORITHM,
    level: typeof row.level === 'string' ? row.level : '',
    title: typeof row.title === 'string' ? row.title : '',
    url: typeof row.url === 'string' ? row.url : '',
    provenance: typeof row.provenance === 'string' ? row.provenance : null,
  })
}

/**
 * Recompute every content hash and the derived quality block. Call this before
 * a note is saved or exported so an externally supplied hash or quality block
 * can never be trusted. Returns a cloned note; the input is never mutated.
 */
export function sealNoteIntegrity(note) {
  if (!isPlainObject(note)) return note
  let next
  try {
    next = structuredClone(note)
  } catch {
    return note
  }
  if (Array.isArray(next.anchors)) {
    next.anchors = next.anchors.map((anchor) =>
      isPlainObject(anchor)
        ? {
            ...anchor,
            hash: anchorContentHash(anchor),
            hashAlgorithm: ANCHOR_HASH_ALGORITHM,
          }
        : anchor,
    )
  }
  if (Array.isArray(next.sources)) {
    next.sources = next.sources.map((source) =>
      isPlainObject(source)
        ? {
            ...source,
            hash: sourceContentHash(source),
            hashAlgorithm: SOURCE_HASH_ALGORITHM,
          }
        : source,
    )
  }
  if (Array.isArray(next.references)) {
    next.references = next.references.map((reference) =>
      isPlainObject(reference)
        ? {
            ...reference,
            hash: referenceContentHash(reference),
            hashAlgorithm: REFERENCE_HASH_ALGORITHM,
          }
        : reference,
    )
  }
  const previousQuality = isPlainObject(next.quality) ? next.quality : {}
  next.quality = {
    ...previousQuality,
    ...deriveNoteQuality(next, { schemaValid: false }),
  }
  return next
}

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
}

/**
 * Write text atomically: temp file in the same directory, then rename.
 * Throws only on filesystem errors.
 */
export function writeFileAtomic(filePath, contents) {
  ensureParentDir(filePath)
  const directory = path.dirname(filePath)
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
  )
  try {
    fs.writeFileSync(temporary, contents, 'utf8')
    fs.renameSync(temporary, filePath)
  } catch (cause) {
    try {
      fs.unlinkSync(temporary)
    } catch {
      // best effort cleanup
    }
    throw cause
  }
}

/**
 * Read and parse JSON without hiding failures. Returns a structured result
 * instead of throwing, so callers can decide whether a parse error is fatal.
 *
 * @param {string} filePath
 * @returns {{ok: true, data: any} | {ok: false, code: 'NOT_FOUND'|'PARSE_ERROR'|'READ_ERROR', path: string, message: string, cause?: unknown}}
 */
export function safeJsonRead(filePath) {
  let text
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (cause) {
    if (cause && cause.code === 'ENOENT') {
      return { ok: false, code: 'NOT_FOUND', path: filePath, message: 'file not found' }
    }
    return {
      ok: false,
      code: 'READ_ERROR',
      path: filePath,
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    }
  }
  try {
    return { ok: true, data: JSON.parse(text) }
  } catch (cause) {
    return {
      ok: false,
      code: 'PARSE_ERROR',
      path: filePath,
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    }
  }
}

/**
 * Atomically write pretty JSON. Throws only on serialization or filesystem
 * errors; callers validate before calling.
 */
export function safeJsonWrite(filePath, data, { pretty = true, trailingNewline = true } = {}) {
  const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)
  writeFileAtomic(filePath, trailingNewline ? `${serialized}\n` : serialized)
  return { ok: true, path: filePath }
}

// ---------------------------------------------------------------------------
// Credential guards (shared by paths/gates; never log values)
// ---------------------------------------------------------------------------

/**
 * Detect credential-shaped keys or values without returning the secret itself.
 * @param {unknown} value
 * @returns {{ok: true} | {ok: false, code: 'CREDENTIAL_IN_PAYLOAD', path: string, key?: string}}
 */
export function assertCredentialFree(value, pathName = 'payload') {
  const seen = new WeakSet()
  const walk = (current, currentPath) => {
    if (current === null || typeof current !== 'object') {
      if (typeof current === 'string' && CREDENTIAL_VALUE_RE.test(current)) {
        return { ok: false, code: 'CREDENTIAL_IN_PAYLOAD', path: currentPath }
      }
      return null
    }
    if (seen.has(current)) return null
    seen.add(current)
    for (const [key, child] of Object.entries(current)) {
      const childPath = currentPath ? `${currentPath}.${key}` : key
      if (CREDENTIAL_KEY_RE.test(key)) {
        return { ok: false, code: 'CREDENTIAL_IN_PAYLOAD', path: childPath, key }
      }
      const nested = walk(child, childPath)
      if (nested) return nested
    }
    return null
  }
  const found = walk(value, pathName)
  return found ?? { ok: true }
}
