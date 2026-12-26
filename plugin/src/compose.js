/**
 * dsh-zhiku composition layer.
 *
 * Turns aligned evidence into a NoteDocument: claim extraction from subtitles,
 * anchor construction, neutral divergence cards, unresolved marks and the five
 * templates. Everything here is pure except `composeNote`, which validates the
 * document and returns a structured `{ ok, note }`; it never writes to disk.
 *
 * Integrity rules enforced here:
 *   - a claim without evidence becomes `unresolved` with a real reason instead
 *     of a fabricated anchor;
 *   - timestamps come only from a successful subtitle alignment;
 *   - every unresolved claim is projected into body/index/card/export;
 *   - source-level wording is attached when the level is not `original`.
 */

import {
  ANCHOR_KINDS,
  ANCHOR_HASH_ALGORITHM,
  NOTE_TEMPLATES,
  PENDING_REASONS,
  PROVENANCE_PHRASE,
  PROVENANCE_VALUES,
  REFERENCE_KINDS,
  REFERENCE_HASH_ALGORITHM,
  SOURCE_LEVELS,
  SOURCE_LEVEL_PHRASE,
  SOURCE_HASH_ALGORITHM,
  anchorContentHash,
  alignCitation as contractAlignCitation,
  checkBodyPurity,
  createNoteId,
  effectiveSourceLevel,
  evidenceRelation,
  rankSources as contractRankSources,
  referenceContentHash,
  sealNoteIntegrity,
  sha256,
  sourceContentHash,
  toNoteCard,
  validateNote,
} from './contracts.js'
import { canonicalVideoUrl } from './bili.js'

export const MIN_CLAIM_LENGTH = 6
export const MAX_CLAIM_LENGTH = 90
// Same-second danmaku/comments are context, not corroboration: only an
// exact/near alignment counts, and a locally similar phrase is not enough.
export const EVIDENCE_MATCH_MIN_SCORE = 0.6

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function textOf(value) {
  return String(value ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    .trim()
}

function citeToMarkers(text) {
  return textOf(text).replace(/\{\{\s*cite:\s*(\d+)\s*\}\}/gi, '[$1]')
}

function stripMarkers(text) {
  return citeToMarkers(text).replace(/\[\d+\]/g, '').trim()
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

/**
 * Five templates. Each profile changes the lead and closing paragraph only;
 * claims stay verbatim evidence so the body cannot drift into boilerplate.
 */
export const TEMPLATE_PROFILES = Object.freeze({
  tutorial: Object.freeze({
    lead: '这份笔记按方法与步骤整理；要点保留原片中的说法，方便回到现场核对。',
    closing: '实际使用前，先核对工具、条件与适用范围，再照着示范尝试。',
  }),
  review: Object.freeze({
    lead: '这份笔记把原片里的取舍和理由拆开；结论只代表原片观点，不替你做购买决定。',
    closing: '下单之前，先核对自己的需求、预算和原片没有覆盖的条件。',
  }),
  knowledge: Object.freeze({
    lead: '这份笔记把原片的解释按因果顺序排好；涉及判断的地方，都标了可回查的出处。',
    closing: '把结论用到别处之前，先回到原片确认前提和语境是否一致。',
  }),
  cooking: Object.freeze({
    lead: '这份笔记按选料、处理和下锅的顺序整理；关键判断都留在原片里，方便边做边核对。',
    closing: '火候和调味按自家灶台微调，原片做法只作参照。',
  }),
  generic: Object.freeze({
    lead: '这份笔记整理原片里可以回查的结论，并按证据强弱标注来源。',
    closing: '需要更强依据时，再补一条第二来源，或把不同说法并排保留。',
  }),
})

const TEMPLATE_RULES = Object.freeze([
  [
    'cooking',
    /(辣子鸡|红烧肉|做菜|菜谱|美食|烹饪|炒菜|鸡肉|牛肉|猪肉|面条|煲汤|油炸|焖|炖|食材|下厨|调味)/,
  ],
  ['review', /(评测|测评|开箱|对比|值不值|购买|选购|上手|体验|翻车|避坑|推荐)/],
  ['knowledge', /(原理|为什么|科普|知识|讲解|历史|是什么|怎么理解|分析|解读|冷知识)/],
  ['tutorial', /(教程|教你|如何|怎么|步骤|入门|方法|技巧|保姆级|实操)/],
])

/** Pick one of the five templates from the title and the user request. */
export function detectTemplate({ title = '', request = '' } = {}) {
  const text = `${title} ${request}`
  for (const [template, pattern] of TEMPLATE_RULES) {
    if (pattern.test(text)) return template
  }
  return 'generic'
}

/** Profile for a template; unknown values fall back to `generic`. */
export function templateProfile(template) {
  return NOTE_TEMPLATES.includes(template) ? TEMPLATE_PROFILES[template] : TEMPLATE_PROFILES.generic
}

// ---------------------------------------------------------------------------
// v2 template bridge (P2)
// ---------------------------------------------------------------------------

/**
 * Legacy `NoteDocument.template` enum written next to the new `templateId`.
 * recipe→cooking, review→review, opinion/cornell→knowledge,
 * tutorial/timeline→tutorial, experience→generic; anything unknown falls
 * back to `generic`. `templateId` stays authoritative for every new note.
 */
export const LEGACY_TEMPLATE_BY_ID = Object.freeze({
  recipe: 'cooking',
  review: 'review',
  cornell: 'knowledge',
  opinion: 'knowledge',
  timeline: 'tutorial',
  tutorial: 'tutorial',
  experience: 'generic',
  knowledge: 'knowledge',
})

/** Deterministic fallback: old enum → new built-in template id. */
export const TEMPLATE_ID_BY_LEGACY = Object.freeze({
  cooking: 'recipe',
  review: 'review',
  knowledge: 'opinion',
  tutorial: 'tutorial',
})

/**
 * Video-type rules that pick a concrete built-in template id. Order matters:
 * food recipes stay on the frozen recipe template, reviews before explainers,
 * and tutorial keywords only win when no explainer keyword matched.
 */
export const TEMPLATE_ID_RULES = Object.freeze([
  ['recipe', /(菜谱|家常做法|做法大全|美食|烹饪|做菜|下厨|厨房|厨师|大厨|火候|香料|调味|酱料|辣椒油|红油|卤味|卤|凉拌|烘焙|甜点|甜品|奶茶|饮品|咖啡|炒菜|小炒|爆炒|红烧|清蒸|油炸|焖|炖|煲汤|面条|面包|面食|米饭|炒饭|饺子|包子|馄饨|汤圆|食材|肥牛|五花|排骨|鸡腿|鸡翅|鸡爪|鸡肉|牛肉|猪肉|羊肉|羊排|鱼肉|鱼汤|鲜虾|大虾|虾仁|小龙虾|蟹|花甲|田螺|鱿鱼|腰花|牛蛙|大肠|肥肠|猪脚|猪蹄|牛腩|豆腐|鸡蛋|鸭蛋|皮蛋|凉皮|酸辣粉|煲仔饭|粥|辣子鸡|红烧肉)/],
  ['review', /(评测|测评|开箱|横评|对比|选购|值不值|值得买|推荐|排行|榜单|哪个好|选哪个|平替|避雷|红黑榜)/],
  ['experience', /(复盘|踩过的坑|踩坑|亲历|经验分享|创业|开店|摆摊|做生意|月亏|月赚|月入|收入公开|赚了|赚到|经营|连麦|案例|项目拆解|失败教训)/],
  ['opinion', /(为什么|原理|科普|揭秘|真相|解读|分析|白皮书|论文|精读|观点|评论|区别|本质|逻辑|底层|冷知识|是什么|叫什么|怎么理解|历史|趋势|行业|格局|现象)/],
  ['tutorial', /(教程|教你|手把手|保姆级|入门|从零|零基础|实战|实操|步骤|攻略|指南|搭建|部署|安装|配置|设置|上手|精通|全流程|学会|怎么|如何|手搓|维修|修理|改造|迁移|训练|养狗|训狗|饲养|种植|修)/],
])

/** Pick a built-in template id from the title and the user request. */
export function detectTemplateId({ title = '', request = '' } = {}) {
  const text = `${title} ${request}`
  for (const [templateId, pattern] of TEMPLATE_ID_RULES) {
    if (pattern.test(text)) return templateId
  }
  return null
}

/** New template id chosen for a legacy template when the model gave none. */
export function templateIdForLegacyTemplate(legacyTemplate) {
  return TEMPLATE_ID_BY_LEGACY[legacyTemplate] ?? null
}

/** Legacy enum value for one template id; unknown ids fall back safely. */
export function legacyTemplateForId(templateId, fallback = 'generic') {
  if (
    typeof templateId === 'string' &&
    Object.prototype.hasOwnProperty.call(LEGACY_TEMPLATE_BY_ID, templateId)
  ) {
    return LEGACY_TEMPLATE_BY_ID[templateId]
  }
  return NOTE_TEMPLATES.includes(fallback) ? fallback : 'generic'
}

/** Minimal generic template used only when no specific fallback validates. */
export function genericTemplate() {
  return {
    id: 'generic',
    name: '通用',
    kind: '通用',
    when: [],
    fields: [{ key: 'summary', label: '摘要', type: 'text', required: true }],
    evidence: {},
    prompt: 'generic.prompt.md',
  }
}

/** Remove citation markers from a claim text for use in templateData. */
export function stripClaimMarkers(text) {
  return textOf(text)
    .replace(/\[\d+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function templateClaimRows(claims) {
  const rows = []
  for (const raw of Array.isArray(claims) ? claims : []) {
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || !raw.id) continue
    const text = stripClaimMarkers(raw.text)
    if (!text) continue
    rows.push({ id: raw.id, text, unresolved: raw.unresolved === true })
  }
  return rows
}

function templateConflictItems(divergence) {
  const items = []
  for (const card of Array.isArray(divergence) ? divergence : []) {
    if (!isPlainObject(card)) continue
    const question = textOf(card.question)
    if (!question) continue
    const sides = (Array.isArray(card.sides) ? card.sides : [])
      .map((side) => textOf(side?.text))
      .filter(Boolean)
    items.push({
      kind: 'conflict',
      title: question.slice(0, 120),
      ...(sides.length ? { sides } : {}),
    })
  }
  return items
}

/**
 * Deterministically build `templateData` for one template from claims,
 * divergence cards and pending claims that already exist on the note. It only
 * moves real content; nothing is invented and nothing is written without a
 * later `validateTemplateData` pass by the caller.
 *
 * @returns {object|null}
 */
export function buildFallbackTemplateData(template, context = {}) {
  if (!isPlainObject(template)) return null
  const options = isPlainObject(context) ? context : {}
  const rows = templateClaimRows(options.claims)
  const resolved = rows.filter((row) => !row.unresolved)
  const unresolved = rows.filter((row) => row.unresolved)
  const id = typeof template.id === 'string' ? template.id : ''
  // Without model-authored writing, only the recipe template has honest
  // deterministic fields (real steps/cautions from claims). Every other
  // template must fall back to the neutral claims/pending list instead of
  // inventing a thesis/verdict/summary.
  if (id !== 'recipe') return null
  const steps = resolved.slice(0, 9).map((row, index) => ({
    n: index + 1,
    text: row.text,
    claimId: row.id,
  }))
  if (steps.length === 0) return null
  const conflicts = templateConflictItems(options.divergence)
  const pendings = unresolved.map((row) => ({
    kind: 'pending',
    title: row.text,
    claimId: row.id,
  }))
  const cautions = [...conflicts, ...pendings]
  const overview = textOf(options.overview)
  return {
    ...(overview ? { outcome: overview.slice(0, 120) } : {}),
    steps,
    ...(cautions.length ? { cautions } : {}),
    practice: { verified: resolved.length, todo: [] },
  }
}

// ---------------------------------------------------------------------------
// Claims from subtitles
// ---------------------------------------------------------------------------

function normaliseSubtitleRow(row) {
  if (!isPlainObject(row)) return null
  const rawText =
    typeof row.text === 'string'
      ? row.text
      : typeof row.content === 'string'
        ? row.content
        : ''
  const text = textOf(rawText)
  const start = Number(row.start ?? row.from)
  const end = Number(row.end ?? row.to)
  if (!text || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
    return null
  }
  return { start, end, text }
}

function normaliseSubtitleRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(normaliseSubtitleRow).filter(Boolean)
}

export const MERGE_SUBTITLE_DEFAULTS = Object.freeze({
  maxChars: 76,
  maxRows: 3,
  maxGap: 0.5,
})

const SENTENCE_END_RE = /[。！？!?；;…]["'”’」』）)\]]*\s*$/
const JOIN_DIRECT_RE = /[，,、：:；;。！？!?…]$/

function joinSubtitleText(left, right) {
  if (!left) return right
  if (!right) return left
  // Keep every original character and order; only a Chinese comma may be
  // inserted between adjacent fragments that did not already end in punctuation.
  if (JOIN_DIRECT_RE.test(left)) return left + right
  return `${left}，${right}`
}

/**
 * Merge adjacent subtitle rows into fuller points. Rows merge only when the
 * time gap is small, the merged length stays under `maxChars`, at most
 * `maxRows` rows form one block and the previous text does not end with
 * sentence-final punctuation. Original characters and their order are kept.
 */
export function mergeSubtitleRows(subtitles, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const maxChars =
    Number.isInteger(opts.maxChars) && opts.maxChars > 0
      ? opts.maxChars
      : MERGE_SUBTITLE_DEFAULTS.maxChars
  const maxRows =
    Number.isInteger(opts.maxRows) && opts.maxRows > 0
      ? opts.maxRows
      : MERGE_SUBTITLE_DEFAULTS.maxRows
  const maxGap =
    Number.isFinite(opts.maxGap) && opts.maxGap >= 0
      ? Number(opts.maxGap)
      : MERGE_SUBTITLE_DEFAULTS.maxGap
  const rows = normaliseSubtitleRows(subtitles)
  const blocks = []
  let current = null
  const flush = () => {
    if (!current) return
    blocks.push({
      start: current.start,
      end: current.end,
      text: current.text,
      quote: current.text,
    })
    current = null
  }
  for (const row of rows) {
    if (!current) {
      current = { start: row.start, end: row.end, text: row.text, rows: 1 }
      continue
    }
    const gap = row.start - current.end
    const joined = joinSubtitleText(current.text, row.text)
    const canMerge =
      current.rows < maxRows &&
      gap <= maxGap &&
      !SENTENCE_END_RE.test(current.text) &&
      joined.length <= maxChars
    if (canMerge) {
      current.end = row.end
      current.text = joined
      current.rows += 1
    } else {
      flush()
      current = { start: row.start, end: row.end, text: row.text, rows: 1 }
    }
  }
  flush()
  return blocks
}

/**
 * Pick verbatim subtitle rows that can stand alone as claims. Rows that would
 * break body purity (timecodes, URLs, BV ids) are dropped, never rewritten.
 */
export function buildClaimsFromSubtitles(input = {}) {
  const options = Array.isArray(input) ? { subtitles: input } : isPlainObject(input) ? input : {}
  const {
    subtitles = [],
    maxClaims = 5,
    minLength = MIN_CLAIM_LENGTH,
    maxLength = MAX_CLAIM_LENGTH,
    sourceLevel = 'original',
    provenance,
    merge = true,
    maxChars,
    maxRows,
    maxGap,
  } = options
  const rows = Array.isArray(subtitles) ? subtitles : []
  const level = effectiveSourceLevel(sourceLevel, provenance)
  const blocks =
    merge === false
      ? normaliseSubtitleRows(rows).map((row) => ({
          start: row.start,
          end: row.end,
          text: row.text,
          quote: row.text,
        }))
      : mergeSubtitleRows(rows, {
          ...(maxChars !== undefined ? { maxChars } : {}),
          ...(maxRows !== undefined ? { maxRows } : {}),
          ...(maxGap !== undefined ? { maxGap } : {}),
        })
  const candidates = []
  const seen = new Set()
  blocks.forEach((block, index) => {
    const subtitleText = textOf(block.text ?? block.quote)
    if (!subtitleText || subtitleText.length < minLength || subtitleText.length > maxLength) return
    const start = Number(block.start)
    const end = Number(block.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return
    if (!checkBodyPurity(subtitleText, 'subtitle').ok) return
    // Evidence provenance is declared once at the note/source level; claims
    // stay verbatim subtitle text without a mechanical per-claim prefix.
    const text = stripMarkers(subtitleText)
    if (!text) return
    const key = text.replace(/\s+/g, '')
    if (seen.has(key)) return
    seen.add(key)
    let score = text.length
    if (/[。！？!?]$/.test(subtitleText)) score += 6
    else if (/[，,；;：:]/.test(subtitleText)) score += 3
    candidates.push({ index, text, subtitleText, start, end, score })
  })
  const limit = Number.isInteger(maxClaims) && maxClaims > 0 ? maxClaims : 5
  const picked = candidates
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, limit)
    .sort((left, right) => left.start - right.start || left.index - right.index)
  return picked.map((row, index) => ({
    id: `claim_${index + 1}`,
    text: row.text,
    subtitleText: row.subtitleText,
    start: row.start,
    end: row.end,
    sourceLevel: level,
    provenance: PROVENANCE_VALUES.includes(provenance) ? provenance : undefined,
  }))
}

// ---------------------------------------------------------------------------
// Alignment
// ---------------------------------------------------------------------------

/** Single-quote alignment, re-exported for verification hooks. */
export const alignCitation = contractAlignCitation

/** Source-tier ranking, re-exported for the pipeline service map. */
export const rankSources = contractRankSources

/** Collect `{{cite:n}}` and `[n]` markers in first-appearance order. */
export function extractCitationMarkerNumbers(text) {
  const markers = []
  const seen = new Set()
  const pattern = /\{\{\s*cite:\s*(\d+)\s*\}\}|\[(\d+)\]/g
  let match
  while ((match = pattern.exec(String(text ?? ''))) !== null) {
    const number = Number(match[1] ?? match[2])
    if (!Number.isInteger(number) || number < 1 || seen.has(number)) continue
    seen.add(number)
    markers.push(number)
  }
  return markers
}

function citationMap(citations) {
  if (Array.isArray(citations)) {
    const map = {}
    citations.forEach((value, index) => {
      map[String(index + 1)] = value
    })
    return map
  }
  return isPlainObject(citations) ? citations : {}
}

function citationFailureReason(result, rows) {
  if (rows.length === 0) return 'NO_SUBTITLE'
  if (result?.reason === 'CONFLICT') return 'CONFLICT_UNRESOLVED'
  if (result?.reason === 'EVIDENCE_TOO_SHORT') return 'LOW_CONFIDENCE'
  return 'AMBIGUOUS_QUOTE'
}

/**
 * Resolve `{{cite:n}}` / `[n]` markers against a citation table and a subtitle
 * track. Only exact/partial alignment returns a timestamp; anything else is
 * `unresolved` with `start: null`.
 *
 * @param {{
 *   text?: string,
 *   citations?: object|Array,
 *   subtitles?: object[],
 *   minScore?: number,
 * }} input
 */
export function alignCitationMarkers({
  text = '',
  citations = {},
  subtitles = [],
  minScore = 0.5,
} = {}) {
  const table = citationMap(citations)
  const rows = Array.isArray(subtitles) ? subtitles : []
  const markers = extractCitationMarkerNumbers(text)
  const resolved = []
  const unresolved = []
  for (const marker of markers) {
    const raw = table[String(marker)]
    const item = typeof raw === 'string' ? { quote: raw } : isPlainObject(raw) ? raw : null
    const quote = textOf(item?.quote ?? item?.text ?? '')
    if (!quote) {
      unresolved.push({
        marker,
        quote: '',
        start: null,
        end: null,
        reason: 'SOURCE_MISSING',
      })
      continue
    }
    const result = contractAlignCitation({ quote, subtitles: rows, minScore })
    if (result.ok) {
      resolved.push({
        marker,
        quote,
        start: result.start,
        end: result.end,
        match: result.match,
        score: result.score,
        subtitle: result.subtitle,
      })
    } else {
      unresolved.push({
        marker,
        quote,
        start: null,
        end: null,
        reason: citationFailureReason(result, rows),
        score: result.score,
      })
    }
  }
  const used = new Set(markers)
  return {
    ok: unresolved.length === 0,
    markers,
    resolved,
    unresolved,
    unusedCitations: Object.keys(table)
      .map((key) => Number(key))
      .filter((number) => Number.isInteger(number) && !used.has(number)),
  }
}

/**
 * Align a list of quotes against a subtitle track. A quote that does not align
 * is returned with `start: null`; no timestamp is ever guessed.
 *
 * @param {{items?: Array<string|{id?: string|number, quote?: string, text?: string}>, subtitles?: object[], minScore?: number}} input
 */
export function alignCitations(input = {}) {
  const options = Array.isArray(input) ? { items: input } : isPlainObject(input) ? input : {}
  const { items = [], quotes = [], subtitles = [], minScore = 0.5 } = options
  const source = Array.isArray(items) && items.length > 0 ? items : quotes
  const list = (Array.isArray(source) ? source : []).map((item, index) => {
    if (typeof item === 'string') return { id: index + 1, quote: item }
    return {
      id: isPlainObject(item) && item.id !== undefined ? item.id : index + 1,
      quote: textOf(item?.quote ?? item?.text ?? ''),
    }
  })
  const resolved = []
  const unresolved = []
  const rows = Array.isArray(subtitles) ? subtitles : []
  for (const item of list) {
    const result = contractAlignCitation({ quote: item.quote, subtitles: rows, minScore })
    if (result.ok) {
      resolved.push({
        id: item.id,
        quote: item.quote,
        start: result.start,
        end: result.end,
        match: result.match,
        score: result.score,
        subtitle: result.subtitle,
      })
    } else {
      unresolved.push({
        id: item.id,
        quote: item.quote,
        start: null,
        end: null,
        reason: citationFailureReason(result, rows),
        score: result.score,
      })
    }
  }
  return { ok: unresolved.length === 0, resolved, unresolved }
}

// ---------------------------------------------------------------------------
// Anchors
// ---------------------------------------------------------------------------

function textRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => (typeof row === 'string' ? row : textOf(row?.text ?? '')))
    .filter(Boolean)
}

function matchEvidence(rows, quote, cap = 3) {
  const scored = []
  for (const text of textRows(rows)) {
    if (text === quote) continue
    const result = contractAlignCitation({
      quote,
      subtitles: [{ start: 0, end: 0, text }],
      minScore: EVIDENCE_MATCH_MIN_SCORE,
    })
    if (result.ok) scored.push({ text, score: result.score })
  }
  scored.sort((left, right) => right.score - left.score || left.text.localeCompare(right.text))
  const output = []
  for (const row of scored) {
    if (output.includes(row.text)) continue
    output.push(row.text)
    if (output.length >= cap) break
  }
  return output
}

/**
 * Build anchors from successful alignments. Each anchor quotes the subtitle row
 * verbatim and attaches matching danmaku/comments as same-second context.
 */
export function buildAnchors(input = {}) {
  const options = Array.isArray(input) ? { items: input } : isPlainObject(input) ? input : {}
  const {
    items = [],
    claims = [],
    bvid,
    danmaku = [],
    comments = [],
    sourceLevel = 'original',
    provenance,
    kind = 'subtitle',
    sourceUrlFor,
    idPrefix = '',
  } = options
  const anchors = []
  const byClaim = {}
  const list = Array.isArray(items) && items.length > 0 ? items : Array.isArray(claims) ? claims : []
  const prefix =
    typeof idPrefix === 'string'
      ? idPrefix.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)
      : ''
  for (const item of list) {
    if (!isPlainObject(item)) continue
    const quote = textOf(item.quote)
    const start = Number(item.start)
    const end = Number(item.end)
    if (!quote || !Number.isFinite(start) || !Number.isFinite(end)) continue
    if (start < 0 || end < start) continue
    const id = prefix ? `anchor_${prefix}_${anchors.length + 1}` : `anchor_${anchors.length + 1}`
    const itemProvenance = PROVENANCE_VALUES.includes(item.provenance)
      ? item.provenance
      : PROVENANCE_VALUES.includes(provenance)
        ? provenance
        : undefined
    const requestedLevel = SOURCE_LEVELS.includes(item.sourceLevel)
      ? item.sourceLevel
      : SOURCE_LEVELS.includes(sourceLevel)
        ? sourceLevel
        : 'original'
    const level = effectiveSourceLevel(requestedLevel, itemProvenance)
    const anchorKind = ANCHOR_KINDS.includes(item.kind) ? item.kind : kind
    const sourceUrl =
      typeof sourceUrlFor === 'function'
        ? sourceUrlFor(item, id)
        : item.sourceUrl ??
          (typeof bvid === 'string' && bvid ? `${canonicalVideoUrl(bvid)}?t=${Math.round(start)}` : null)
    if (!sourceUrl) continue
    const anchor = {
      id,
      start,
      end,
      quote,
      sourceLevel: level,
      kind: ANCHOR_KINDS.includes(anchorKind) ? anchorKind : 'subtitle',
      evidence: {
        subtitle: typeof item.subtitle === 'string' ? textOf(item.subtitle) : quote,
        danmaku: matchEvidence(danmaku, quote),
        comments: matchEvidence(comments, quote),
      },
      sourceUrl,
      ...(itemProvenance ? { provenance: itemProvenance } : {}),
    }
    anchor.hash = anchorContentHash(anchor)
    anchor.hashAlgorithm = ANCHOR_HASH_ALGORITHM
    anchors.push(anchor)
    if (item.id !== undefined) byClaim[String(item.id)] = id
  }
  return { anchors, byClaim }
}

// ---------------------------------------------------------------------------
// Divergence
// ---------------------------------------------------------------------------

/**
 * Shape neutral divergence cards. A card needs a question and at least two
 * valid sides; a winner is never attached. Invalid input is dropped.
 */
export function buildDivergenceCards(input = {}) {
  const items = Array.isArray(input)
    ? input
    : isPlainObject(input) && Array.isArray(input.items)
      ? input.items
      : []
  const cards = []
  for (const item of items) {
    if (!isPlainObject(item)) continue
    const question = textOf(item.question)
    if (!question) continue
    const sides = (Array.isArray(item.sides) ? item.sides : [])
      .filter(
        (side) =>
          isPlainObject(side) &&
          textOf(side.text) &&
          SOURCE_LEVELS.includes(side.sourceLevel),
      )
      .map((side, index) => ({
        label: textOf(side.label) || String.fromCharCode(65 + index),
        text: textOf(side.text),
        sourceLevel: side.sourceLevel,
        evidence: textOf(side.evidence),
      }))
    if (sides.length < 2) continue
    cards.push({
      id: `divergence_${cards.length + 1}`,
      question,
      sides,
      neutral: true,
    })
  }
  return cards
}

// ---------------------------------------------------------------------------
// Unresolved claims
// ---------------------------------------------------------------------------

function pendingEntry(claim) {
  return {
    claimId: claim.id,
    text: claim.text,
    reason: claim.pendingReason,
    projections: { body: true, index: true, card: true, export: true },
  }
}

/**
 * Mark claims as unresolved with a real reason and derive the four-projection
 * pending list at the same time. Never invents an anchor for a marked claim.
 *
 * @param {{claims?: object[], reasons?: Record<string, string>}} input
 */
export function markUnresolved(input = {}) {
  const options = Array.isArray(input) ? { claims: input } : isPlainObject(input) ? input : {}
  const { claims = [], reasons = {} } = options
  const next = []
  const pending = []
  for (const claim of Array.isArray(claims) ? claims : []) {
    if (!isPlainObject(claim) || typeof claim.id !== 'string') continue
    const copy = {
      ...claim,
      text: citeToMarkers(claim.text),
      cite: Array.isArray(claim.cite) ? [...claim.cite] : [],
      anchors: Array.isArray(claim.anchors) ? [...claim.anchors] : [],
      references: Array.isArray(claim.references) ? [...claim.references] : [],
      unresolved: claim.unresolved === true,
      pendingReason: claim.pendingReason ?? null,
    }
    const requested = Object.prototype.hasOwnProperty.call(reasons, claim.id)
      ? reasons[claim.id]
      : claim.pendingReason
    if (requested || copy.unresolved) {
      copy.unresolved = true
      copy.pendingReason = PENDING_REASONS.includes(requested)
        ? requested
        : PENDING_REASONS.includes(copy.pendingReason)
          ? copy.pendingReason
          : 'OTHER'
      copy.cite = []
      copy.anchors = copy.anchors.filter((anchorId) => typeof anchorId === 'string')
      copy.text = stripMarkers(copy.text)
      pending.push(pendingEntry(copy))
    }
    next.push(copy)
  }
  return { claims: next, pending }
}

// ---------------------------------------------------------------------------
// Source-level wording
// ---------------------------------------------------------------------------

/**
 * Attach the wording each source level requires. `original` is stated directly;
 * `community` keeps 待核实 unless a higher level corroborates it.
 */
export function applySourceLevelWording(
  text,
  sourceLevel,
  { corroborated = false, provenance } = {},
) {
  const clean = textOf(text)
  if (!clean) return clean
  if (PROVENANCE_VALUES.includes(provenance)) {
    const phrase = PROVENANCE_PHRASE[provenance]
    if (phrase) return phrase + '：' + clean
  }
  if (sourceLevel === 'official') return `${SOURCE_LEVEL_PHRASE.official}：${clean}`
  if (sourceLevel === 'third_party') return `${SOURCE_LEVEL_PHRASE.third_party}：${clean}`
  if (sourceLevel === 'community' && corroborated !== true) {
    return `${SOURCE_LEVEL_PHRASE.community}：${clean}`
  }
  return clean
}

// ---------------------------------------------------------------------------
// Note assembly
// ---------------------------------------------------------------------------

const CLAIM_RISK_RULES = Object.freeze([
  [
    'NUMBER',
    /(?:\d|[零〇一二两三四五六七八九十百千万])\s*(?:千克|公斤|毫升|厘米|公分|毫米|摄氏度|分钟|小时|克|斤|两|升|度|秒|米|个|次|倍|成|分|天|年|周|月|片|勺|碗|根|颗|条|张|只|段|把|撮|%)/,
  ],
  ['NEGATION', /(?:不|没|未|别|无|非|莫|勿)/],
  [
    'QUALIFIER',
    /(?:必须|一定|只能|只需|至少|最多|全部|所有|唯一|从不|总是|务必|不超过|不少于|大于|小于|超过)/,
  ],
  ['CAUSAL', /(?:因为|所以|导致|引起|造成|因此|就会|才能|否则)/],
])

/** Risk signals that make a claim worth an external second-source check. */
export function claimRiskSignals(text) {
  const value = textOf(text)
  if (!value) return []
  return CLAIM_RISK_RULES.filter(([, pattern]) => pattern.test(value)).map(([code]) => code)
}

/** True when a claim carries a number, negation, qualifier or causal claim. */
export function isHighRiskClaim(text) {
  return claimRiskSignals(text).length > 0
}

function normaliseClaim(raw, index) {
  if (!isPlainObject(raw) || typeof raw.text !== 'string' || !raw.text.trim()) return null
  const resolved = raw.unresolved !== true
  const stringAnchors = Array.isArray(raw.anchors)
    ? raw.anchors.filter((anchorId) => typeof anchorId === 'string')
    : []
  const references = Array.isArray(raw.references)
    ? raw.references.filter((referenceId) => typeof referenceId === 'string')
    : []
  const claim = {
    id: typeof raw.id === 'string' ? raw.id : `claim_${index + 1}`,
    text: citeToMarkers(raw.text).trim(),
    cite: Array.isArray(raw.cite) ? [...raw.cite] : [],
    anchors: Array.isArray(raw.anchors) ? [...raw.anchors] : [],
    references,
    unresolved: !resolved,
    pendingReason: null,
  }
  if (!resolved) {
    claim.cite = []
    claim.anchors = stringAnchors
    claim.text = stripMarkers(claim.text)
    claim.pendingReason = PENDING_REASONS.includes(raw.pendingReason)
      ? raw.pendingReason
      : 'OTHER'
    return claim
  }
  const hasTimeEvidence = claim.cite.length > 0 && claim.anchors.length > 0
  if (!hasTimeEvidence) {
    claim.cite = []
    claim.anchors = []
  }
  if (!hasTimeEvidence && references.length === 0) {
    // No evidence means an honest pending entry, never a fabricated anchor.
    claim.unresolved = true
    claim.cite = []
    claim.anchors = []
    claim.text = stripMarkers(claim.text)
    claim.pendingReason = 'SOURCE_MISSING'
  }
  return claim
}

function defaultCitationIndex(claims) {
  const index = {}
  for (const claim of claims) {
    if (claim.unresolved) continue
    claim.cite.forEach((cite, position) => {
      const anchor = claim.anchors[position]
      if (!Number.isInteger(cite) || typeof anchor !== 'string') return
      if (!Object.prototype.hasOwnProperty.call(index, String(cite))) {
        index[String(cite)] = anchor
      }
    })
  }
  return index
}

/**
 * Assemble and validate one NoteDocument.
 *
 * @param {{
 *   noteId?: string, title?: string, template?: string, source?: object,
 *   claims?: object[], anchors?: object[], divergence?: object[], sources?: object[],
 *   citationIndex?: Record<string, string>, demo?: boolean,
 *   overview?: string, titleSource?: 'model'|'source',
 *   createdAt?: string, updatedAt?: string, demoWarning?: string|null,
 * }} input
 */
export function composeNote({
  noteId,
  title = '视频证据笔记',
  template,
  templateId,
  templateVersion,
  templateData,
  overview,
  titleSource,
  source,
  claims = [],
  anchors = [],
  references = [],
  divergence = [],
  sources = [],
  citationIndex,
  demo = false,
  createdAt,
  updatedAt,
  demoWarning = null,
  now,
} = {}) {
  const resolvedTemplate = NOTE_TEMPLATES.includes(template)
    ? template
    : detectTemplate({ title })
  const profile = templateProfile(resolvedTemplate)
  const cleanClaims = []
  const pending = []
  ;(Array.isArray(claims) ? claims : []).forEach((raw, index) => {
    const claim = normaliseClaim(raw, index)
    if (!claim) return
    cleanClaims.push(claim)
    if (claim.unresolved) pending.push(pendingEntry(claim))
  })
  if (cleanClaims.length === 0) {
    return {
      ok: false,
      code: 'NOTE_EMPTY',
      errors: [{ code: 'NOTE_EMPTY', path: 'claims', message: 'a note needs at least one claim' }],
    }
  }
  const overviewText = typeof overview === 'string' ? textOf(overview) : ''
  const claimParagraphs = cleanClaims.map((claim) => claim.text)
  const body = overviewText
    ? [overviewText, ...claimParagraphs].join('\n\n')
    : [profile.lead, ...claimParagraphs, profile.closing].join('\n\n')
  const clock = typeof now === 'function' ? now() : now
  const stamp = clock instanceof Date
    ? clock.toISOString()
    : typeof clock === 'string' && clock
      ? clock
      : new Date().toISOString()
  const draft = {
    schemaVersion: Array.isArray(references) && references.length > 0 ? 2 : 1,
    id: typeof noteId === 'string' && noteId ? noteId : createNoteId(),
    title: textOf(title) || '视频证据笔记',
    template: resolvedTemplate,
    ...(typeof templateId === 'string' && templateId ? { templateId } : {}),
    ...(typeof templateVersion === 'string' && templateVersion ? { templateVersion } : {}),
    ...(isPlainObject(templateData) ? { templateData } : {}),
    ...(overviewText ? { overview: overviewText } : {}),
    ...(titleSource === 'model' || titleSource === 'source' ? { titleSource } : {}),
    createdAt: createdAt ?? stamp,
    updatedAt: updatedAt ?? stamp,
    demo: demo === true,
    source,
    body,
    claims: cleanClaims,
    anchors: Array.isArray(anchors) ? anchors : [],
    ...(Array.isArray(references) && references.length > 0
      ? {
          references: references.map((reference) => {
            const row = isPlainObject(reference) ? reference : {}
            return {
              ...row,
              hash: referenceContentHash(row),
              hashAlgorithm: REFERENCE_HASH_ALGORITHM,
            }
          }),
        }
      : {}),
    divergence: Array.isArray(divergence) ? divergence : [],
    pending,
    sources: contractRankSources(Array.isArray(sources) ? sources : []).map(
      ({ rank: _rank, ...rest }) => rest,
    ),
    citationIndex: isPlainObject(citationIndex) && Object.keys(citationIndex).length > 0
      ? citationIndex
      : defaultCitationIndex(cleanClaims),
  }
  if (demoWarning) draft.demoWarning = String(demoWarning)
  const note = sealNoteIntegrity(draft)
  const validation = validateNote(note)
  if (!validation.ok) {
    return { ok: false, code: 'NOTE_INVALID', errors: validation.errors, note }
  }
  note.quality = validation.derived
  return { ok: true, note, quality: validation.derived, card: toNoteCard(note) }
}

export {
  ANCHOR_HASH_ALGORITHM,
  PROVENANCE_PHRASE,
  PROVENANCE_VALUES,
  SOURCE_HASH_ALGORITHM,
  anchorContentHash,
  effectiveSourceLevel,
  evidenceRelation,
  REFERENCE_HASH_ALGORITHM,
  REFERENCE_KINDS,
  referenceContentHash,
  sealNoteIntegrity,
  sourceContentHash,
}

export const COMPOSE_OPERATIONS = Object.freeze({
  align_citation: alignCitation,
  align_citation_markers: alignCitationMarkers,
  align_citations: alignCitations,
  build_claims_from_subtitles: buildClaimsFromSubtitles,
  merge_subtitle_rows: mergeSubtitleRows,
  build_anchors: buildAnchors,
  build_divergence_cards: buildDivergenceCards,
  mark_unresolved: markUnresolved,
  rank_sources: contractRankSources,
  apply_source_level_wording: applySourceLevelWording,
  detect_template: detectTemplate,
  compose_note: composeNote,
  seal_note_integrity: sealNoteIntegrity,
  claim_risk_signals: claimRiskSignals,
})
