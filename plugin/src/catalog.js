/**
 * Intent-grouped catalog (N-03).
 *
 * A static, curated index of where things live, when to read them, which entry
 * action to use, how big they are, whether they page and whether they can be
 * written. `describeCatalog()` returns candidates only (no bodies);
 * `getCatalogEntry()` returns one body. `createCatalogProvider()` exposes the
 * same two-level loader as the user-skill provider.
 */

import {
  PROVIDER_NAME,
  USER_RANK,
  createTwoLevelProvider,
  locatorOf,
  makeCandidate,
  makeDefinition,
} from './two-level-loader.js'

export const CATALOG_VERSION = 1

/** Groups are task intents, not file types. */
export const CATALOG_GROUPS = Object.freeze([
  '读笔记',
  '核对证据',
  '配置轮询',
  '账号写入与回滚',
  '排障',
  '归档清理',
])

const G = Object.freeze({
  read: '读笔记',
  evidence: '核对证据',
  poll: '配置轮询',
  account: '账号写入与回滚',
  diagnose: '排障',
  cleanup: '归档清理',
})

/**
 * Fixed entry schema:
 * {id, kind, path, description, whenToUse, entryAction, sizeHint,
 *  pagination, mutability, tags, group}
 * `entryAction` always points at a real HTTP action or model tool.
 */
export const CATALOG_ENTRIES = Object.freeze([
  {
    id: 'notes-index', kind: 'index', path: 'kb.json', group: G.read,
    description: '笔记摘要索引：id、标题、模板、时间。',
    whenToUse: '先知道有哪些笔记、再决定要不要读全文。',
    entryAction: 'list_notes', sizeHint: 'small', pagination: false,
    mutability: 'plugin-managed', tags: ['笔记', '索引', '只读'],
  },
  {
    id: 'note-body', kind: 'document', path: 'notes/<id>.json | 收藏夹/<名>/notes/<id>.json', group: G.read,
    description: '笔记全文、结论、templateData 与 pending。',
    whenToUse: '已经从候选里选中一篇，需要正文与结论号。',
    entryAction: 'get_note', sizeHint: 'medium', pagination: false,
    mutability: 'plugin-managed', tags: ['笔记', '全文', '只读'],
  },
  {
    id: 'note-search', kind: 'action', path: 'bili_notes.kb_search', group: G.read,
    description: '按检索词在已落盘笔记里找命中，返回 id/标题/摘要/分数。',
    whenToUse: '用户只给了关键词，没有给笔记 id。',
    entryAction: 'kb_search', sizeHint: 'small', pagination: 'limit 1-50',
    mutability: 'read-only', tags: ['检索', '只读'],
  },
  {
    id: 'transcript-lookup', kind: 'action', path: 'bili_notes.transcript_lookup', group: G.evidence,
    description: '按关键词或起止秒回查一条笔记/视频的字幕原文，带 start/end；优先读 notes/<id>.transcript.json，其次快照 subtitles.json。',
    whenToUse: '用户问“第几分钟原话怎么说/那句在哪儿”，或要核对一条结论的字幕上下文。',
    entryAction: 'bili_notes.transcript_lookup', sizeHint: 'small', pagination: 'limit 1-50 / context 0-3',
    mutability: 'read-only', tags: ['字幕', '原文', '只读', '时间码'],
  },
  {
    id: 'templates', kind: 'collection', path: 'templates/<id>.json | <id>.prompt.md', group: G.read,
    description: '五套内置模板与用户模板，含填写说明。',
    whenToUse: '做笔记前选模板、或需要填写说明。',
    entryAction: 'bili_notes.templates', sizeHint: 'small', pagination: false,
    mutability: 'user-writable', tags: ['模板', '两级加载'],
  },
  {
    id: 'snapshot-manifest', kind: 'index', path: 'snapshots/<bvid>/p<n>/<stamp>/manifest.json', group: G.evidence,
    description: '一次抓取的文件清单与内容 hash。',
    whenToUse: '核对某条证据所属抓取批次是否完整。',
    entryAction: 'get_snapshot', sizeHint: 'small', pagination: false,
    mutability: 'plugin-managed', tags: ['快照', '证据', 'hash'],
  },
  {
    id: 'snapshot-sections', kind: 'document', path: 'snapshots/<bvid>/p<n>/<stamp>/*', group: G.evidence,
    description: '网页存档、字幕、弹幕、热评、480p 低清原片，按 section 读取（原样查看已移除，不再向前端渲染原始 HTML）。',
    whenToUse: '要复核某条结论的字幕、弹幕、热评或网页存档信息。',
    entryAction: 'get_snapshot', sizeHint: 'large', pagination: 'offset/limit',
    mutability: 'read-only', tags: ['快照', '分页', '沙箱'],
  },
  {
    id: 'sources', kind: 'collection', path: 'sources/anchor_<n>.json', group: G.evidence,
    description: '锚点级来源记录与 provenance。',
    whenToUse: '要判断一条旁证是一手原片还是 AI 转写/未知来源。',
    entryAction: 'get_note', sizeHint: 'small', pagination: false,
    mutability: 'plugin-managed', tags: ['来源', '证据'],
  },
  {
    id: 'poll-rules', kind: 'config', path: 'local/watch-rules.json', group: G.poll,
    description: '收藏夹轮询规则：开关、计划、上限与每夹 autoNote。',
    whenToUse: '要查看或调整自动做笔记的收藏夹与节奏。',
    entryAction: 'bili_notes.rule', sizeHint: 'small', pagination: false,
    mutability: 'user-writable', tags: ['轮询', '配置'],
  },
  {
    id: 'poll-state', kind: 'state', path: 'local/watch-state.json', group: G.poll,
    description: '每夹基线、已做、退避与下次运行时间。',
    whenToUse: '解释为什么某条视频被跳过或下一轮何时跑。',
    entryAction: 'get_watch_rules', sizeHint: 'small', pagination: false,
    mutability: 'plugin-managed', tags: ['轮询', '状态'],
  },
  {
    id: 'poll-preview', kind: 'action', path: 'bili_notes.rule({action:"preview"})', group: G.poll,
    description: '只算本轮候选，不生成笔记、不改基线。',
    whenToUse: '改规则或正式跑一轮之前，先给用户看清单。',
    entryAction: 'preview_watch', sizeHint: 'small', pagination: 'limit 1-20',
    mutability: 'read-only', tags: ['轮询', '预览'],
  },
  {
    id: 'account-journal', kind: 'log', path: 'local/account-journal.ndjson', group: G.account,
    description: '账号写 WAL（intent/done）与批次索引。',
    whenToUse: '用户问「刚才写过什么」或要定位一个批次。',
    entryAction: 'get_account_journal', sizeHint: 'medium', pagination: 'limit',
    mutability: 'plugin-managed', tags: ['账号', '日志'],
  },
  {
    id: 'account-rollback', kind: 'action', path: 'bili_notes 设置页 → 回滚', group: G.account,
    description: '按批次最终态校验后回滚；未知结果需二次确认。',
    whenToUse: '用户明确要求撤销某批账号写入。',
    entryAction: 'rollback_account_batch', sizeHint: 'small', pagination: false,
    mutability: 'confirm-required', tags: ['账号', '回滚', '确认'],
  },
  {
    id: 'settings', kind: 'config', path: 'cordis.patch.yml（宿主配置）', group: G.account,
    description: '阅读/快照/对账可写子集与工作区位置。',
    whenToUse: '用户要改默认视图、快照开关或数据目录。',
    entryAction: 'set_settings', sizeHint: 'small', pagination: false,
    mutability: 'user-writable', tags: ['设置', '配置'],
  },
  {
    id: 'status', kind: 'action', path: 'bili_notes.status', group: G.diagnose,
    description: '依赖、写闸、工作区、工具作用域与上次任务。',
    whenToUse: '工具不可用、依赖缺失或需要确认作用域是否 fail-closed。',
    entryAction: 'bili_notes.status', sizeHint: 'small', pagination: false,
    mutability: 'read-only', tags: ['排障', '只读'],
  },
  {
    id: 'runtime-conventions', kind: 'document', path: 'local/conventions.md', group: G.diagnose,
    description: '数据根里的运行时约定，拼进运行时 skill 正文。',
    whenToUse: '要查看或调整绑定会话里的运行时约定。',
    entryAction: 'bili_notes.conventions', sizeHint: 'small', pagination: false,
    mutability: 'user-writable', tags: ['约定', '两级加载'],
  },
  {
    id: 'user-skills', kind: 'collection', path: 'skills/<id>/SKILL.md', group: G.diagnose,
    description: '用户生成的工作流程技能，候选常驻、正文按需。',
    whenToUse: '要复用某个固定工作流程或查看已有技能。',
    entryAction: 'bili_notes.skills', sizeHint: 'small', pagination: false,
    mutability: 'user-writable', tags: ['技能', '两级加载'],
  },
  {
    id: 'snapshot-prune', kind: 'action', path: 'prune_snapshots（先 dry-run 再 confirm）', group: G.cleanup,
    description: '清理孤儿快照；笔记读不到时 fail-closed 拒绝清理。',
    whenToUse: '磁盘占用过高，且已确认笔记索引完整。',
    entryAction: 'prune_snapshots', sizeHint: 'small', pagination: false,
    mutability: 'confirm-required', tags: ['清理', '确认'],
  },
  {
    id: 'collections-reconcile', kind: 'action', path: 'collections/fav_<sourceId>.json', group: G.cleanup,
    description: '收藏夹对账：新增/改名/归档只在快照完整时进行。',
    whenToUse: '收藏夹改名或归档后要核对本地目录映射。',
    entryAction: 'reconcile_collections', sizeHint: 'small', pagination: false,
    mutability: 'plugin-managed', tags: ['对账', '归档'],
  },
])

function groupCounts() {
  const counts = {}
  for (const group of CATALOG_GROUPS) counts[group] = 0
  for (const entry of CATALOG_ENTRIES) {
    if (entry.group in counts) counts[entry.group] += 1
  }
  return counts
}

/** Candidate list only: no bodies, no filesystem reads. */
export function describeCatalog() {
  const groups = CATALOG_GROUPS.map((group, index) => ({
    id: `g${index + 1}`,
    title: group,
    count: groupCounts()[group],
  }))
  const entries = CATALOG_ENTRIES.map((entry, index) =>
    makeCandidate({
      name: entry.id,
      description: entry.description,
      whenToUse: entry.whenToUse,
      locator: entry.id,
      id: entry.id,
      source: 'catalog',
      rank: USER_RANK + index,
      group: entry.group,
      kind: entry.kind,
      path: entry.path,
      entryAction: entry.entryAction,
      sizeHint: entry.sizeHint,
      pagination: entry.pagination,
      mutability: entry.mutability,
      tags: [...entry.tags],
    }),
  )
  return { ok: true, version: CATALOG_VERSION, groups, entries }
}

/** Body of exactly one entry (`文件：…#anchor` friendly). */
export function catalogEntryBody(entry) {
  return [
    `## ${entry.id}`,
    '',
    `- 类别：${entry.group}`,
    `- 位置：${entry.path}`,
    `- 说明：${entry.description}`,
    `- 何时读：${entry.whenToUse}`,
    `- 入口动作：${entry.entryAction}`,
    `- 体积：${entry.sizeHint}；分页：${String(entry.pagination)}；可写性：${entry.mutability}`,
    `- 标签：${entry.tags.join('、')}`,
    '',
  ].join('\n')
}

export function getCatalogEntry(id) {
  const entry = CATALOG_ENTRIES.find((row) => row.id === id)
  if (!entry) return { ok: false, code: 'CATALOG_ENTRY_NOT_FOUND', message: `目录里没有 ${String(id)}` }
  return { ok: true, entry: { ...entry, tags: [...entry.tags] }, content: catalogEntryBody(entry) }
}

/** Bootstrap-only summary: version + group counts + total, no entries. */
export function catalogSummary() {
  return { version: CATALOG_VERSION, groups: groupCounts(), entryCount: CATALOG_ENTRIES.length }
}

/** Two-level loader shared with N-02. */
export function createCatalogProvider({ name = PROVIDER_NAME } = {}) {
  return createTwoLevelProvider({
    name,
    list: () => describeCatalog().entries,
    get: (candidate) => {
      const result = getCatalogEntry(locatorOf(candidate))
      if (!result.ok) return null
      return makeDefinition(candidate, result.content, {
        metadata: {
          catalogId: result.entry.id,
          group: result.entry.group,
          entryAction: result.entry.entryAction,
        },
      })
    },
  })
}
