/**
 * E2 · Complete, deterministic note export.
 *
 * `renderNoteMarkdown` used to emit only the generic body + claims. Recipe and
 * other structured templates keep their real content in `templateData`, so the
 * sidecar `.md` (also used as the file anchor in quotes) was missing steps and
 * ingredients. This module renders the full note for:
 *   - notes/<id>.md (the on-disk companion every note gets),
 *   - the reading-page "复制 / 下载 .md / 导出 HTML" actions.
 *
 * Pure functions, Node built-ins only; no Markdown parser dependency.
 */

import { PROVENANCE_PHRASE } from './contracts.js'
import { DEFAULT_TEMPLATES } from './templates.js'

const PENDING_LABEL = '待核'
const BUILTIN_TEMPLATE_BY_ID = new Map(DEFAULT_TEMPLATES.map((template) => [template.id, template]))

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const oneLine = (value) => textOf(String(value ?? '')).replace(/\s+/g, ' ')

function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return ''
  const whole = Math.round(seconds)
  const minutes = Math.floor(whole / 60)
  const rest = whole % 60
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

function templateFor(note, template) {
  if (isPlainObject(template) && Array.isArray(template.fields)) return template
  const id = typeof note?.templateId === 'string' && note.templateId ? note.templateId : null
  return id ? BUILTIN_TEMPLATE_BY_ID.get(id) || null : null
}

const TRACE_RANK = Object.freeze({ original: 4, official: 3, third_party: 2, community: 1 })
const TRACE_LEVEL = Object.freeze({ original: '原片', official: '一手官方', third_party: '第三方长文', community: '社区讨论', unknown: '来源未分层' })

/**
 * Resolve the same source priority the reading page uses: the original human
 * video/subtitles first, then official and third-party pages, then comments,
 * danmaku and other community material. Returned order is the primary source
 * first. Everything here is derived from the stored evidence, never invented.
 */
function sourceTraceOf(note, claimId) {
  const claims = Array.isArray(note?.claims) ? note.claims : []
  const claim = claims.find((row) => isPlainObject(row) && row.id === claimId)
  if (!claim) return []
  const anchorIds = new Set(Array.isArray(claim.anchors) ? claim.anchors : [])
  const refIds = new Set(Array.isArray(claim.references) ? claim.references : [])
  const items = []
  for (const anchor of (Array.isArray(note?.anchors) ? note.anchors : [])) {
    if (!isPlainObject(anchor) || !anchorIds.has(anchor.id)) continue
    const level = typeof anchor.sourceLevel === 'string' && TRACE_LEVEL[anchor.sourceLevel] ? anchor.sourceLevel : 'unknown'
    const provenance = typeof anchor.provenance === 'string' ? anchor.provenance : ''
    const isDanmaku = anchor.kind === 'danmaku'
    const label = isDanmaku
      ? '弹幕'
      : provenance && provenance !== 'human' && provenance !== 'demo' && PROVENANCE_PHRASE[provenance]
        ? PROVENANCE_PHRASE[provenance]
        : TRACE_LEVEL[level]
    const time = Number.isFinite(Number(anchor.start)) ? formatDuration(Number(anchor.start)) : ''
    items.push({ label: isDanmaku ? label : TRACE_LEVEL[level] === '原片' ? '原片' : label, time, url: typeof anchor.sourceUrl === 'string' ? anchor.sourceUrl : '', rank: TRACE_RANK[level] || 1 })
  }
  for (const ref of (Array.isArray(note?.references) ? note.references : [])) {
    if (!isPlainObject(ref) || !refIds.has(ref.id)) continue
    const level = typeof ref.sourceLevel === 'string' && TRACE_RANK[ref.sourceLevel] ? ref.sourceLevel : 'community'
    let label = '其他引用'
    if (ref.kind === 'comment') label = '评论'
    else if (ref.kind === 'external') label = oneLine(ref.title || '外部网页').slice(0, 60) || '外部网页'
    else if (ref.kind === 'description') label = '视频简介'
    items.push({ label, time: '', url: typeof ref.sourceUrl === 'string' ? ref.sourceUrl : '', rank: TRACE_RANK[level] || 1 })
  }
  items.sort((left, right) => right.rank - left.rank)
  return items
}

/** Inline attribution after a step/item: primary source name, time and raw link. */
function claimTrace(note, claimId) {
  const items = sourceTraceOf(note, claimId)
  if (!items.length) return ''
  const parts = items.map((item, index) => {
    const lead = index === 0 ? '主来源：' : '另：'
    const time = item.time ? ' ' + item.time : ''
    const url = item.url ? ' ' + item.url : ''
    return lead + item.label + time + url
  })
  return '（' + parts.join('；') + '）'
}

/** Citation marker for a template item that names its claim: ` [3]`. */
function claimMarker(note, claimId, { trace = false } = {}) {
  if (typeof claimId !== 'string' || !claimId) return ''
  const claims = Array.isArray(note?.claims) ? note.claims : []
  const index = claims.findIndex((claim) => isPlainObject(claim) && claim.id === claimId)
  if (index < 0) return ''
  const claim = claims[index]
  const cited = Array.isArray(claim.cite) && claim.cite.length > 0 && Number.isFinite(Number(claim.cite[0]))
    ? Number(claim.cite[0])
    : null
  // Pending claims have no inline citation number; do not invent a bracket
  // number that later looks like a resolved reference.
  const base = cited !== null ? ` [${cited}]` : `（见结论 ${String(index + 1).padStart(2, '0')}）`
  return trace ? base + claimTrace(note, claimId) : base
}

function cell(value) {
  return oneLine(value).replace(/\|/g, '\\|') || '—'
}

function renderText(value, note, field) {
  const text = oneLine(value)
  if (!text) return []
  if (field?.quote === true) return [`> ${text}`]
  return [text]
}

function renderKv(value) {
  const rows = Array.isArray(value)
    ? value
    : isPlainObject(value)
      ? Object.entries(value).map(([label, item]) => ({ label, value: item }))
      : []
  return rows
    .filter((row) => isPlainObject(row) && (textOf(row.label) || textOf(row.value)))
    .map((row) => `- **${oneLine(row.label || '项')}**：${oneLine(row.value)}`)
}

function renderList(value, note, field) {
  const items = Array.isArray(value) ? value : []
  return items
    .map((item) => {
      if (typeof item === 'string') return oneLine(item)
      if (!isPlainObject(item)) return ''
      const body = oneLine(item.text ?? item.title ?? item.name ?? '')
      if (!body) return ''
      const marker = claimMarker(note, item.claimId, { trace: true })
      // Explanations (reasoning, examples, why / how) are the point of the
      // reworked templates: never drop them in the Markdown export.
      const detail = oneLine(item.detail ?? item.why ?? item.note ?? item.example ?? '')
      const lead = field?.quote === true ? '> ' : '- '
      if (!detail) return `${lead}${body}${marker}`
      const sep = field?.quote === true ? ' — ' : /[。！？!?；;]$/.test(body) ? ' ' : '：'
      return `${lead}${body}${sep}${detail}${marker}`
    })
    .filter(Boolean)
}

function renderSteps(value, note) {
  const items = Array.isArray(value) ? value : []
  const lines = []
  let n = 0
  for (const item of items) {
    if (!isPlainObject(item)) continue
    const title = oneLine(item.title ?? '')
    const body = oneLine(item.text ?? item.detail ?? '')
    if (!title && !body) continue
    n += 1
    const number = Number.isFinite(Number(item.n)) ? Number(item.n) : n
    lines.push(`${number}. **${title || '步骤 ' + number}**${body ? ' — ' + body : ''}${claimMarker(note, item.claimId, { trace: true })}`)
    if (title && oneLine(item.detail)) lines.push(`   - 提醒：${oneLine(item.detail)}`)
  }
  return lines
}

function renderCautions(value, note) {
  const items = Array.isArray(value) ? value : []
  return items
    .filter(isPlainObject)
    .map((item) => {
      const kind = item.kind === 'conflict' ? '冲突' : item.kind === 'pending' ? '待核' : '注意'
      const sign = item.kind === 'conflict' ? '≠' : item.kind === 'pending' ? '?' : '·'
      const title = oneLine(item.title || '')
      const sides = Array.isArray(item.sides)
        ? item.sides.map((side) => oneLine(isPlainObject(side) ? side.text ?? side.label ?? '' : side)).filter(Boolean).join(' ／ ')
        : oneLine(item.text ?? '')
      const why = oneLine(item.reason ?? '')
      const detail = [sides, why].filter(Boolean).join(' — ')
      return `- ${sign} **${kind}${title ? ' · ' + title : ''}**${detail ? '：' + detail : ''}${claimMarker(note, item.claimId, { trace: true })}`
    })
}

function renderChecklist(value) {
  if (!isPlainObject(value)) return []
  const lines = []
  if (Number.isFinite(Number(value.verified)) && Number(value.verified) > 0) {
    lines.push(`- 已核验：${Number(value.verified)} 项`)
  }
  for (const item of Array.isArray(value.todo) ? value.todo : []) {
    const text = oneLine(isPlainObject(item) ? item.text : item)
    if (!text) continue
    const done = isPlainObject(item) && (item.done === true || item.done === 'true')
    lines.push(`- [${done ? 'x' : ' '}] ${text}`)
  }
  if (textOf(value.reviewDate)) lines.push(`- 复习日：${oneLine(value.reviewDate)}`)
  return lines
}

function renderIngredients(value, note) {
  const items = Array.isArray(value) ? value : []
  const rows = items.filter((item) => {
    if (!isPlainObject(item)) return false
    return oneLine(item.name || item.amount || item.prep || item.category)
  })
  if (!rows.length) return []
  const lines = ['| 类别 | 食材 | 分量 | 处理 |', '|---|---|---|---|']
  for (const item of rows) {
    lines.push(`| ${cell(item.category)} | ${cell(item.name)}${claimMarker(note, item.claimId)} | ${cell(item.amount)} | ${cell(item.prep)} |`)
  }
  return lines
}

function renderTable(value, note) {
  const rows = (Array.isArray(value) ? value : []).filter(isPlainObject)
  if (!rows.length) return []
  const lines = ['| 维度 | 表现 | 备注 |', '|---|---|---|']
  for (const row of rows) {
    lines.push(`| ${cell(row.dimension ?? row.label ?? '')} | ${cell(row.value ?? row.score ?? '')} | ${cell(row.note ?? '')}${claimMarker(note, row.claimId)} |`)
  }
  return lines
}

function renderTwoCol(value, note) {
  if (!isPlainObject(value)) return []
  const left = value.pros ?? value.left ?? value[Object.keys(value)[0]] ?? []
  const right = value.cons ?? value.right ?? value[Object.keys(value)[1]] ?? []
  const toText = (item) => {
    if (!isPlainObject(item)) return oneLine(item)
    const body = oneLine(item.text ?? item.label ?? '')
    const detail = oneLine(item.detail ?? item.why ?? item.note ?? '')
    return detail ? `${body}${/[。！？!?；;]$/.test(body) ? ' ' : '：'}${detail}` : body
  }
  const lines = []
  if (Array.isArray(left) && left.length) {
    lines.push('**优点 / 正方**', '')
    for (const item of left) {
      const text = toText(item)
      if (text) lines.push(`- ${text}${isPlainObject(item) ? claimMarker(note, item.claimId, { trace: true }) : ''}`)
    }
    lines.push('')
  }
  if (Array.isArray(right) && right.length) {
    lines.push('**缺点 / 反方**', '')
    for (const item of right) {
      const text = toText(item)
      if (text) lines.push(`- ${text}${isPlainObject(item) ? claimMarker(note, item.claimId, { trace: true }) : ''}`)
    }
  }
  return lines
}

function renderScores(value, note) {
  return (Array.isArray(value) ? value : [])
    .filter(isPlainObject)
    .map((item) => {
      const label = oneLine(item.label ?? item.dimension ?? '')
      const rawScore = item.score !== undefined && item.score !== null ? item.score : item.value
      const score = rawScore !== undefined && rawScore !== null ? String(rawScore) : ''
      return `- ${label || '评分'}：${score}${item.max !== undefined ? '/' + item.max : ''}${claimMarker(note, item.claimId, { trace: true })}`
    })
}

function renderField(field, value, note) {
  if (value === undefined || value === null) return []
  const type = field?.type
  let body = []
  if (type === 'ingredients') body = renderIngredients(value, note)
  else if (type === 'steps') body = renderSteps(value, note)
  else if (type === 'cautions') body = renderCautions(value, note)
  else if (type === 'checklist') body = renderChecklist(value)
  else if (type === 'kv') body = renderKv(value)
  else if (type === 'list') body = renderList(value, note, field)
  else if (type === 'table') body = renderTable(value, note)
  else if (type === 'two_col') body = renderTwoCol(value, note)
  else if (type === 'scores') body = renderScores(value, note)
  else if (type === 'notice') body = renderText(value, note, field)
  else if (Array.isArray(value) || isPlainObject(value)) {
    // Custom template fields of an unknown type: never drop their content.
    body = ['```json', JSON.stringify(value, null, 2), '```']
  } else body = renderText(value, note, field)
  if (!body.length) return []
  return [`## ${field.label || field.key}`, '', ...body, '']
}

/** Full templateData portion; empty for generic/legacy notes without one. */
export function renderTemplateDataMarkdown(note, template) {
  const data = isPlainObject(note?.templateData) ? note.templateData : null
  if (!data) return []
  const def = templateFor(note, template)
  const lines = []
  if (def) {
    for (const field of def.fields) {
      if (!field || typeof field.key !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(data, field.key)) continue
      lines.push(...renderField(field, data[field.key], note))
    }
    // Unknown keys on a known template are still content: keep them.
    const known = new Set(def.fields.map((field) => field?.key))
    for (const [key, value] of Object.entries(data)) {
      if (known.has(key) || value === undefined || value === null) continue
      lines.push(...renderField({ key, label: key, type: Array.isArray(value) ? 'list' : isPlainObject(value) ? 'kv' : 'text' }, value, note))
    }
  } else {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined || value === null) continue
      lines.push(...renderField({ key, label: key, type: Array.isArray(value) ? 'list' : isPlainObject(value) ? 'kv' : 'text' }, value, note))
    }
  }
  return lines
}

/**
 * Deterministic human-readable Markdown for one note. Existing generic notes
 * keep their previous shape; structured notes append their template sections.
 */
export function renderNoteMarkdown(note, { template } = {}) {
  const lines = []
  const title = typeof note?.title === 'string' && note.title.trim() ? note.title.trim() : '未命名笔记'
  lines.push(`# ${note?.titleSource === 'manual' ? escapeMarkdownPlain(title) : title}`, '')
  const source = isPlainObject(note?.source) ? note.source : {}
  const meta = []
  if (source.title) meta.push(String(source.title))
  if (source.owner) meta.push(`UP 主 ${source.owner}`)
  if (source.durationSec) meta.push(formatDuration(source.durationSec))
  if (
    typeof source.provenance === 'string' &&
    source.provenance !== 'human' &&
    source.provenance !== 'demo' &&
    PROVENANCE_PHRASE[source.provenance]
  ) {
    meta.push(`字幕来源：${PROVENANCE_PHRASE[source.provenance]}`)
  }
  if (note?.demo === true) meta.push('演示数据，非真实原片证据')
  if (meta.length > 0) lines.push(`> ${meta.join(' · ')}`, '')
  if (typeof note?.overview === 'string' && note.overview.trim() && !String(note?.body ?? '').includes(note.overview.trim())) {
    lines.push(note.overview.trim(), '')
  }
  if (typeof note?.body === 'string' && note.body.trim()) lines.push(note.body.trim(), '')

  const templateLines = renderTemplateDataMarkdown(note, template)
  if (templateLines.length > 0) lines.push(...templateLines)

  const personalNote = typeof note?.personalNote === 'string' ? note.personalNote.trim() : ''
  if (personalNote) {
    lines.push('## 个人补充（本人填写，非生成内容）', '')
    for (const line of personalNote.split('\n')) lines.push('> ' + escapeMarkdownPlain(line))
    lines.push('')
  }

  const claims = Array.isArray(note?.claims) ? note.claims : []
  if (claims.length > 0) {
    lines.push('## 结论', '')
    claims.forEach((claim, index) => {
      if (!isPlainObject(claim)) return
      const suffix = claim.unresolved === true ? `（${PENDING_LABEL}）` : ''
      lines.push(`${index + 1}. ${claim.text ?? ''}${suffix}`)
      const linkedRefs = Array.isArray(claim.references)
        ? claim.references.filter((row) => typeof row === 'string' && row)
        : []
      if (linkedRefs.length > 0) {
        lines.push(`   - 引用证据：${linkedRefs.join('、')}（详见“引用与证据”）`)
      }
    })
    lines.push('')
  }

  const divergence = Array.isArray(note?.divergence) ? note.divergence : []
  if (divergence.length > 0) {
    lines.push('## 分歧', '')
    for (const row of divergence) {
      if (!isPlainObject(row)) continue
      lines.push(`### ${row.question ?? ''}`, '')
      const sides = Array.isArray(row.sides) ? row.sides : []
      for (const side of sides) {
        if (!isPlainObject(side)) continue
        const evidence = typeof side.evidence === 'string' && side.evidence ? ` — ${side.evidence}` : ''
        lines.push(`- **${side.label ?? ''}**（${side.sourceLevel ?? ''}）：${side.text ?? ''}${evidence}`)
      }
      lines.push('')
    }
  }

  const pending = Array.isArray(note?.pending) ? note.pending : []
  if (pending.length > 0) {
    lines.push(`## ${PENDING_LABEL}`, '')
    for (const entry of pending) {
      if (!isPlainObject(entry)) continue
      lines.push(`- ${entry.text ?? ''}（${entry.reason ?? 'UNKNOWN'}）`)
    }
    lines.push('')
  }

  // v2 non-time evidence (comments, external pages, description). These are
  // references, never time anchors: no timecode is invented for them.
  const references = Array.isArray(note?.references) ? note.references : []
  if (references.length > 0) {
    const kindLabel = { comment: '评论区讨论', external: '外部网页', description: '视频简介' }
    lines.push('## 引用与证据', '')
    for (const row of references) {
      if (!isPlainObject(row)) continue
      const label = kindLabel[row.kind] ?? row.kind ?? '引用'
      const quote = oneLine(row.quote)
      lines.push(
        `- [${row.id ?? 'ref'}] ${label} · ${oneLine(row.title) || '未命名来源'} · 来源层级 ${row.sourceLevel ?? 'unknown'}`,
      )
      if (quote) lines.push(`  - 原文：${quote}`)
      if (typeof row.sourceUrl === 'string' && row.sourceUrl) lines.push(`  - 出处：${row.sourceUrl}`)
    }
    lines.push('')
  }

  const sources = Array.isArray(note?.sources) ? note.sources : []
  if (sources.length > 0) {
    lines.push('## 来源', '')
    for (const row of sources) {
      if (!isPlainObject(row)) continue
      lines.push(`- ${row.level ?? 'unknown'} · ${row.title ?? ''} — ${row.url ?? ''}`)
    }
    lines.push('')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

function inlineMarkdown(text) {
  const held = []
  const protectedText = String(text ?? '').replace(/\\([\\`*_{}\[\]()#+\-.!|>~<])/g, (_match, char) => {
    held.push(char)
    return '\uE000' + String(held.length - 1) + '\uE001'
  })
  const formatted = escapeHtml(protectedText)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // Source traces and the reference/source lists carry raw http(s) links.
    // They were escaped above, so wrapping them here cannot inject markup.
    .replace(/https?:\/\/[^\s<）】，。；、]+/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
  return formatted.replace(/\uE000(\d+)\uE001/g, (_match, index) => escapeHtml(held[Number(index)] ?? ''))
}

/** Escape user-written prose so a Markdown viewer shows literal characters, not markup. */
function escapeMarkdownPlain(text) {
  return String(text ?? '').replace(/\\/g, '\\\\').replace(/([`*_{}\[\]()#+\-.!|>~<])/g, '\\$1')
}

function splitTableRow(line) {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) body = body.slice(0, -1)
  return body.split(/(?<!\\)\|/).map((cellValue) => cellValue.replace(/\\\|/g, '|').trim())
}

/**
 * Tiny, dependency-free Markdown subset renderer for our own export format:
 * headings, paragraphs, lists, blockquotes, tables, fenced JSON, inline bold/code.
 * All text is escaped first; nothing from a note can inject markup.
 */
export function markdownToSafeHtml(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let i = 0
  let listType = null
  let inCode = false
  const closeList = () => {
    if (listType) { out.push(`</${listType}>`); listType = null }
  }
  const openList = (type) => {
    if (listType === type) return
    closeList()
    listType = type
    out.push(`<${type}>`)
  }
  while (i < lines.length) {
    const line = lines[i]
    if (/^```/.test(line.trim())) {
      closeList()
      if (!inCode) { inCode = true; out.push('<pre><code>') } else { inCode = false; out.push('</code></pre>') }
      i += 1
      continue
    }
    if (inCode) { out.push(escapeHtml(line) + '\n'); i += 1; continue }
    if (!line.trim()) { closeList(); i += 1; continue }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    if (heading) {
      closeList()
      const level = heading[1].length
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
      i += 1
      continue
    }
    // Table: header row followed by |---| separator.
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      closeList()
      const header = splitTableRow(line)
      out.push('<table><thead><tr>' + header.map((c) => `<th>${inlineMarkdown(c)}</th>`).join('') + '</tr></thead><tbody>')
      i += 2
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        out.push('<tr>' + splitTableRow(lines[i]).map((c) => `<td>${inlineMarkdown(c)}</td>`).join('') + '</tr>')
        i += 1
      }
      out.push('</tbody></table>')
      continue
    }
    const quote = /^>\s?(.*)$/.exec(line)
    if (quote) {
      closeList()
      out.push(`<blockquote><p>${inlineMarkdown(quote[1])}</p></blockquote>`)
      i += 1
      continue
    }
    const ordered = /^\d+\.\s+(.*)$/.exec(line)
    if (ordered) { openList('ol'); out.push(`<li>${inlineMarkdown(ordered[1])}</li>`); i += 1; continue }
    const bullet = /^-\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line)
    if (bullet) {
      openList('ul')
      const mark = bullet[1] !== undefined ? (bullet[1].trim() ? '☑ ' : '☐ ') : ''
      out.push(`<li>${mark}${inlineMarkdown(bullet[2])}</li>`)
      i += 1
      continue
    }
    if (/^\s{2,}-\s+/.test(line)) {
      // Nested reminder under a numbered step: append as a compact paragraph.
      out.push(`<p class="sub">${inlineMarkdown(line.trim().replace(/^-\s+/, ''))}</p>`)
      i += 1
      continue
    }
    closeList()
    out.push(`<p>${inlineMarkdown(line)}</p>`)
    i += 1
  }
  closeList()
  if (inCode) out.push('</code></pre>')
  return out.join('\n')
}

const EXPORT_CSS = [
  ':root{color-scheme:light}',
  'body{max-width:860px;margin:40px auto;padding:0 24px;font-family:"Noto Serif SC","Songti SC","SimSun",Georgia,serif;font-size:17px;line-height:1.8;color:#1f1c19;background:#fbf8f2}',
  'h1{font-size:32px;line-height:1.25;margin:0 0 12px}h2{font-size:22px;margin:34px 0 10px;border-bottom:1px solid #ded5c8;padding-bottom:6px}h3{font-size:18px;margin:24px 0 8px}',
  'blockquote{margin:14px 0;padding:8px 16px;border-left:3px solid #9c3d2f;background:#f4eee4;color:#4a433c}',
  'table{border-collapse:collapse;width:100%;margin:12px 0;font-size:15px}th,td{border-bottom:1px solid #d8cfc1;padding:7px 8px;text-align:left;vertical-align:top}th{font-weight:700;background:#f3ece1}',
  'code{font-family:Consolas,"Courier New",monospace;font-size:14px;background:#f0e9dd;padding:1px 4px;border-radius:3px}pre{background:#f0e9dd;padding:12px;overflow:auto}pre code{padding:0}',
  'ol,ul{padding-left:26px}li{margin:5px 0}.sub{margin:2px 0 8px 26px;color:#62594f;font-size:15px}',
  'a{color:#9c3d2f}',
  '@media print{body{background:#fff;margin:0 auto;max-width:none}}',
].join('\n')

/** Standalone, offline HTML document for one note (no scripts, no CDN). */
export function renderNoteHtml(note, { template } = {}) {
  const title = typeof note?.title === 'string' && note.title.trim() ? note.title.trim() : '未命名笔记'
  const markdown = renderNoteMarkdown(note, { template })
  const bodyHtml = markdownToSafeHtml(markdown)
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${EXPORT_CSS}</style>`,
    '</head>',
    '<body>',
    `<article>${bodyHtml}</article>`,
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

/** Filesystem/attachment-safe filename derived from the note title. */
export function exportFileName(note, ext = 'md') {
  const suffix = ext === 'html' ? '.html' : '.md'
  const title = String(note?.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  const safe = title
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80)
  return `${safe || 'zhiku-note'}${suffix}`
}
