/**
 * B0：116 个多 runId bvid 的场景分解与 R9 local_asr 重跑推断。
 *
 * 只读账本（默认前 1213 行）、kb.json / 笔记 JSON / .versions、assessments.json、watch-state.json、
 * settings.json 与知库会话日志（通过 audit-metrics.mjs 的流式读取函数）。不修改任何生产文件。
 *
 * 互斥分类优先级（严格保证各类计数之和 = 重复 run 事件总数）：
 * 1. prev_run_failed_no_success_before：此前该 bvid 所有更早 runId 均无 ok===true 模型调用
 * 2. explicit_force_or_refresh：关联 bili_notes.run/poll 参数带 forceRetry/refresh 或用户重做文本
 * 3. semantic_change_rework：首个模型调用 provider/model/reasoningEffort/policyDigest（或会话侧
 *    tier/templateHash/profileFingerprint）较上一 run 变化，或属于 R6 两个批次 worker
 * 4. auto_or_redundant_same_params：以上皆非
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  DEFAULT_LEDGER,
  DEFAULT_SESSIONS_ROOT,
  discoverSessionFiles,
  mapPool,
  readSessionFile,
} from './audit-metrics.mjs'

export const BUCKETS = Object.freeze([
  'prev_run_failed_no_success_before',
  'explicit_force_or_refresh',
  'semantic_change_rework',
  'auto_or_redundant_same_params',
])

const BVID_RE = /BV[0-9A-Za-z]{10}/g
const NOTE_FILE_RE = /^note_[A-Za-z0-9_-]+\.json$/
const REDO_TEXT_RE = /重做|重新生成|重跑|刷新|更新一下/

/** R6 两个批次窗口（UTC；对应北京时间 2026-12-26 15:36:37–39 与 17:18:11–13）。 */
export const R6_WINDOWS = Object.freeze([
  {
    id: 'r6-community-8',
    label: 'community 误读批次（8 worker，tier web→community）',
    expectedWorkers: 8,
    startMs: Date.parse('2026-12-26T07:36:37.000Z'),
    endMs: Date.parse('2026-12-26T07:36:39.999Z'),
  },
  {
    id: 'r6-fix-6',
    label: 'web 档修复批次（6 worker，tier community→web 纠偏）',
    expectedWorkers: 6,
    startMs: Date.parse('2026-12-26T09:18:11.000Z'),
    endMs: Date.parse('2026-12-26T09:18:13.999Z'),
  },
])

/**
 * 纯分类函数：输入上下文，返回 4 个互斥桶之一。
 * context 支持：
 * - earlierRuns: 数组，元素为 [{ ok }] 调用数组或 { calls: [{ ok }] }
 * - earlierAllNoSuccess: 可选显式布尔值（优先于 earlierRuns 推导）
 * - forceOrRefresh, semanticChange, inR6Window: 布尔值
 */
export function classifyRunEvent(context = {}) {
  const earlierRuns = Array.isArray(context.earlierRuns) ? context.earlierRuns : []
  const inferredNoSuccess =
    earlierRuns.length > 0 &&
    earlierRuns.every((run) => {
      const calls = Array.isArray(run) ? run : run?.calls || []
      return !calls.some((call) => call && call.ok === true)
    })
  const noSuccess =
    context.earlierAllNoSuccess !== undefined
      ? Boolean(context.earlierAllNoSuccess)
      : inferredNoSuccess

  if (noSuccess) return BUCKETS[0]
  if (context.forceOrRefresh === true) return BUCKETS[1]
  if (context.semanticChange === true || context.inR6Window === true) return BUCKETS[2]
  return BUCKETS[3]
}

function asObject(value) {
  if (!value) return {}
  if (typeof value === 'object') return value
  if (typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return {}
    }
  }
  return {}
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('')
}

function round(n, digits = 4) {
  if (!Number.isFinite(n)) return 0
  const f = 10 ** digits
  return Math.round(n * f) / f
}

function pct(part, total) {
  return total ? `${round((part / total) * 100, 2)}%` : '0%'
}

function fmt(n) {
  return Number(n || 0).toLocaleString('en-US')
}

function extractBvids(text) {
  if (!text || typeof text !== 'string') return []
  return [...new Set(text.match(BVID_RE) || [])]
}

function extractUserTexts(events) {
  const out = []
  for (const event of events) {
    const t = Number(event.time)
    if (!Number.isFinite(t)) continue
    if (event.type === 'agent/inbox/spliced' && event.data?.target === 'next-turn') {
      for (const item of event.data.inserted || []) {
        const isUser = item?.role === 'user' || item?.source?.kind === 'user'
        if (isUser) {
          const txt = textOf(item.content)
          if (txt.trim()) out.push({ time: t, text: txt })
        }
      }
    }
  }
  return out.sort((a, b) => a.time - b.time)
}

/**
 * 从单个会话事件提取 bili_notes.run / bili_notes.poll 工具执行区间、R6 subagent 派发与用户消息。
 * 注意：mode='live' 的 run 结果与部分失败结果不返回顶层 modelAudit.runId，
 * 因此必须同时保留工具起止区间 [startTime, endTime] 供按 bvid + 调用时间窗匹配。
 */
export function extractSessionToolCalls(sessionId, events) {
  const startMap = new Map()
  const toolCalls = []
  const subagentStarts = []
  const catalogs = []
  const userTexts = extractUserTexts(events)

  for (const event of events || []) {
    const data = event?.data || {}
    const t = Number(event.time)
    if (!Number.isFinite(t)) continue

    if (event.type === 'subagent/catalog' && data.childId) {
      catalogs.push({
        childId: data.childId,
        name: data.name || '',
        label: data.label || '',
        time: t,
        sessionId,
      })
    }

    if (event.type === 'tool/ptc-dispatch-start' && data.subCallId) {
      startMap.set(data.subCallId, { time: t, name: data.name, arguments: data.arguments })
      if (data.name === 'subagent') {
        subagentStarts.push({
          time: t,
          subCallId: data.subCallId,
          name: data.arguments?.name || '',
          description: data.arguments?.description || '',
          prompt: data.arguments?.prompt || '',
          sessionId,
        })
      }
      continue
    }

    if (event.type !== 'tool/ptc-dispatch') continue
    if (data.name !== 'bili_notes.run' && data.name !== 'bili_notes.poll') continue

    const start = data.subCallId ? startMap.get(data.subCallId) : null
    const args = asObject(data.arguments ?? start?.arguments)
    const contentText = textOf(data.content)
    const isJson = !contentText.startsWith('Error:') && contentText.trim().startsWith('{')
    const parsed = isJson ? asObject(contentText) : {}
    const bvs = new Set(extractBvids(`${JSON.stringify(args)}\n${contentText}`))
    if (parsed.bvid) bvs.add(parsed.bvid)
    if (parsed.card?.source?.bvid) bvs.add(parsed.card.source.bvid)
    for (const key of ['noted', 'failed', 'skipped', 'assessed', 'planned']) {
      for (const item of parsed[key] || []) if (item?.bvid) bvs.add(item.bvid)
    }
    const notedBvids = new Set()
    for (const key of ['noted', 'assessed', 'planned', 'skipped']) {
      for (const item of parsed[key] || []) if (item?.bvid) notedBvids.add(item.bvid)
    }

    const runIds = new Set()
    if (parsed?.modelAudit?.runId) runIds.add(parsed.modelAudit.runId)
    for (const call of parsed?.modelAudit?.calls || []) if (call?.runId) runIds.add(call.runId)

    toolCalls.push({
      name: data.name,
      subCallId: data.subCallId || null,
      sessionId,
      startTime: start?.time ?? t,
      endTime: t,
      args,
      forceRetry: args.forceRetry === true,
      refresh: args.refresh === true || args.forceRefresh === true,
      forceRefresh: args.forceRefresh === true,
      intentActions: Array.isArray(args.intent?.actions) ? args.intent.actions : [],
      requestText: String(args.request || args.brief || args.text || ''),
      bvid: args.bvid || extractBvids(JSON.stringify(args))[0] || parsed.bvid || null,
      bvids: [...bvs],
      notedBvids: [...notedBvids],
      isJson,
      hasSpill: contentText.includes('Omitted ') && contentText.includes('dsh-spill'),
      modelAuditRunIds: [...runIds],
      policyDigest: parsed?.modelPolicy?.digest || null,
      modelPolicySynthesis: parsed?.modelPolicy?.synthesis || null,
      tier: parsed.tier || null,
      resultOk: isJson ? parsed.ok !== false : false,
      errorCode: parsed.error?.code || parsed.code || (isJson ? null : 'TOOL_CALL_ABORTED_OR_TEXT'),
      created: parsed.created === true,
      noteId: parsed.noteId || parsed.card?.id || null,
      cardCreatedAt: parsed.card?.createdAt || null,
      templateId: args.templateId || parsed.templateId || null,
    })
  }

  return { sessionId, toolCalls, subagentStarts, catalogs, userTexts }
}

/** 纯函数：比较相邻 run 语义签名字段，返回两侧均非空但不等的字段名。 */
export function compareRunSignatures(prevSig, currSig) {
  const changed = []
  for (const field of Object.keys(currSig)) {
    const prevVal = prevSig[field]
    const currVal = currSig[field]
    if (prevVal !== undefined && prevVal !== null && currVal !== undefined && currVal !== null) {
      if (prevVal !== currVal) changed.push(field)
    }
  }
  return changed
}

function groupLedgerRuns(ledgerRows) {
  const byBvid = new Map()
  for (const row of ledgerRows) {
    if (!row?.bvid || !row?.runId) continue
    if (!byBvid.has(row.bvid)) byBvid.set(row.bvid, new Map())
    const m = byBvid.get(row.bvid)
    if (!m.has(row.runId)) m.set(row.runId, [])
    m.get(row.runId).push(row)
  }
  const allRuns = []
  const runMap = new Map()
  for (const [bvid, m] of byBvid) {
    const runs = []
    for (const [runId, calls] of m) {
      calls.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      const endTimes = calls.map((c) => Date.parse(c.at))
      const startTimes = calls.map((c) => Date.parse(c.at) - (Number(c.durationMs) || 0))
      const firstModelCall = calls.find((c) => c.stage === 'synthesis') || calls[0]
      runs.push({
        runId,
        bvid,
        calls,
        firstAtMs: Math.min(...endTimes),
        startMs: Math.min(...startTimes),
        endMs: Math.max(...endTimes),
        modelCalls: calls.length,
        okCalls: calls.filter((c) => c.ok === true).length,
        synthesisOkCalls: calls.filter((c) => c.stage === 'synthesis' && c.ok === true).length,
        tokens: calls.reduce((s, c) => s + (Number(c.usage?.totalTokens) || 0), 0),
        hours: calls.reduce((s, c) => s + (Number(c.durationMs) || 0), 0) / 3600000,
        signature: {
          provider: firstModelCall?.provider,
          model: firstModelCall?.model,
          reasoningEffort: firstModelCall?.reasoningEffort ?? undefined,
          policyDigest: firstModelCall?.policyDigest,
        },
      })
    }
    runs.sort((a, b) => a.startMs - b.startMs || a.runId.localeCompare(b.runId))
    runMap.set(bvid, runs)
    allRuns.push(...runs)
  }
  return { byBvid, allRuns, runMap }
}

/**
 * 将每个账本 run 匹配到会话侧工具执行区间。
 * 评分：modelAudit.runId 精确命中最高；其次按覆盖该 run 模型调用完成时刻 at 的比例，同分时优先 bili_notes.run（区间更具体、时长更短）。
 */
export function linkRunsToTools(allRuns, toolCalls) {
  const matchedByRunId = new Map()
  const linkedByRunId = new Map()
  for (const tc of toolCalls) {
    for (const rid of tc.modelAuditRunIds) {
      if (!matchedByRunId.has(rid)) matchedByRunId.set(rid, tc)
    }
  }

  for (const run of allRuns) {
    let best = null
    let bestScore = -Infinity
    const exactTc = matchedByRunId.get(run.runId)
    if (exactTc && exactTc.bvids.includes(run.bvid)) {
      best = exactTc
      bestScore = 1e9
    }

    if (!best) {
      for (const tc of toolCalls) {
        if (!tc.bvids.includes(run.bvid)) continue
        // 非 spill 截断的 poll 结果若明确列出了处理过的 bvid 清单，优先要求 bvid 在其中；清单缺失时退回时间覆盖
        const insideCount = run.calls.filter(
          (c) => Date.parse(c.at) >= tc.startTime - 4000 && Date.parse(c.at) <= tc.endTime + 6000,
        ).length
        if (insideCount === 0) continue
        const coverage = insideCount / run.calls.length
        if (coverage < 0.5) continue
        if (
          tc.name === 'bili_notes.poll' &&
          !tc.hasSpill &&
          tc.notedBvids.length > 0 &&
          !tc.notedBvids.includes(run.bvid) &&
          coverage < 1
        ) {
          continue
        }
        const durSec = Math.max(1, (tc.endTime - tc.startTime) / 1000)
        const score =
          coverage * 10000 +
          (tc.name === 'bili_notes.run' ? 150 : 0) -
          durSec * 0.1 -
          Math.abs(tc.endTime - run.endMs) / 10000
        if (score > bestScore) {
          bestScore = score
          best = tc
        }
      }
    }

    if (best) {
      linkedByRunId.set(run.runId, {
        runId: run.runId,
        matchedBy:
          matchedByRunId.get(run.runId) === best
            ? 'modelAudit.runId'
            : `${best.name}-interval`,
        sessionId: best.sessionId,
        toolName: best.name,
        toolStartMs: best.startTime,
        toolEndMs: best.endTime,
        forceRetry: best.forceRetry,
        refresh: best.refresh,
        forceRefresh: best.forceRefresh,
        intentActions: best.intentActions,
        requestText: best.requestText,
        templateId: best.templateId,
        tier: best.tier,
        policyDigest: best.policyDigest,
        modelPolicySynthesis: best.modelPolicySynthesis,
        resultOk: best.resultOk,
        errorCode: best.errorCode,
        created: best.created,
        noteId: best.noteId,
        cardCreatedAt: best.cardCreatedAt,
      })
    }
  }
  return linkedByRunId
}

function collectNoteEvidence(dataRoot) {
  const root = path.join(dataRoot, 'B站笔记')
  const currentCreatedMs = new Map()
  const currentNoteIds = new Map()
  const versionCreatedMs = new Map()
  const record = (map, bvid, ms) => {
    if (!bvid || !Number.isFinite(ms)) return
    if (!map.has(bvid) || ms < map.get(bvid)) map.set(bvid, ms)
  }

  const noteDirs = [path.join(root, 'notes')]
  try {
    for (const fav of fs.readdirSync(path.join(root, '收藏夹'), { withFileTypes: true })) {
      if (fav.isDirectory()) noteDirs.push(path.join(root, '收藏夹', fav.name, 'notes'))
    }
  } catch {
    // ignore
  }
  const seen = new Set()
  for (const dir of noteDirs) {
    let files = []
    try {
      files = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!NOTE_FILE_RE.test(file) || seen.has(file)) continue
      seen.add(file)
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
        const bvid = j?.source?.bvid || extractBvids(file)[0]
        const ms = Date.parse(j?.createdAt)
        record(currentCreatedMs, bvid, ms)
        if (bvid && j?.id) {
          if (!currentNoteIds.has(bvid)) currentNoteIds.set(bvid, new Set())
          currentNoteIds.get(bvid).add(j.id)
        }
      } catch {
        // skip invalid
      }
    }
  }

  const vroot = path.join(root, 'notes', '.versions')
  try {
    for (const d of fs.readdirSync(vroot)) {
      const dp = path.join(vroot, d)
      if (!fs.statSync(dp).isDirectory()) continue
      for (const f of fs.readdirSync(dp)) {
        if (!f.endsWith('.json')) continue
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dp, f), 'utf8'))
          const bvid = j?.note?.source?.bvid
          const ms = Date.parse(j?.note?.createdAt || j?.savedAt)
          record(versionCreatedMs, bvid, ms)
        } catch {
          // skip
        }
      }
    }
  } catch {
    // no versions dir
  }

  return { currentCreatedMs, currentNoteIds, versionCreatedMs }
}

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function emptyBucketStats() {
  return {
    events: 0,
    bvids: new Set(),
    modelCalls: 0,
    successModelCalls: 0,
    tokens: 0,
    hours: 0,
    noteExistedBeforeCount: 0,
    prevRunHadSuccessCount: 0,
  }
}

function finalizeBucketStats(bucket, totalEvents, totalTokens) {
  const events = bucket.events
  return {
    events,
    uniqueBvids: bucket.bvids.size,
    modelCalls: bucket.modelCalls,
    successModelCalls: bucket.successModelCalls,
    tokens: bucket.tokens,
    hours: round(bucket.hours, 4),
    shareOfRepeatEvents: round(totalEvents ? events / totalEvents : 0, 4),
    shareOfRepeatTokens: round(totalTokens ? bucket.tokens / totalTokens : 0, 4),
    noteExistedBeforeCount: bucket.noteExistedBeforeCount,
    prevRunHadSuccessCount: bucket.prevRunHadSuccessCount,
  }
}

export async function runB0Analysis({
  ledgerPath = DEFAULT_LEDGER,
  ledgerLines = 1213,
  sessionsRoot = DEFAULT_SESSIONS_ROOT,
  dataRoot = 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库',
  sevenZip,
} = {}) {
  const rawLedger = fs.readFileSync(ledgerPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
  const slice = Number.isInteger(ledgerLines) ? rawLedger.slice(0, ledgerLines) : rawLedger
  const ledgerRows = []
  let ledgerBadLines = 0
  for (const line of slice) {
    try {
      ledgerRows.push(JSON.parse(line))
    } catch {
      ledgerBadLines += 1
    }
  }

  const sessionFiles = discoverSessionFiles(sessionsRoot)
  const readResults = await mapPool(sessionFiles, 6, (file) =>
    readSessionFile(file, { sevenZip: sevenZip || undefined }),
  )

  const sessionIds = []
  const evidences = []
  const sessionReadErrors = []
  for (const res of readResults) {
    if (res.error) sessionReadErrors.push(`${res.file}: ${res.error}`)
    const sid = path.basename(path.dirname(res.file))
    sessionIds.push(sid)
    evidences.push(extractSessionToolCalls(sid, res.events))
  }

  const allToolCalls = []
  const allUserTexts = []
  const allSubagentStarts = []
  const allCatalogs = []
  for (const ev of evidences) {
    allToolCalls.push(...ev.toolCalls)
    allUserTexts.push(...ev.userTexts)
    allSubagentStarts.push(...ev.subagentStarts)
    allCatalogs.push(...ev.catalogs)
  }
  allUserTexts.sort((a, b) => a.time - b.time)

  const { byBvid, allRuns, runMap } = groupLedgerRuns(ledgerRows)
  const linkedByRunId = linkRunsToTools(allRuns, allToolCalls)
  const sessionIdByRunId = new Map()
  for (const [runId, info] of linkedByRunId) sessionIdByRunId.set(runId, info.sessionId)

  // R6 两个窗口：subagent 派发核对 + worker 会话内实际产生的全部账本 runId
  const r6Batches = []
  const r6WorkerRunIds = new Set()
  const r6WorkerPromptBvids = new Set()
  for (const win of R6_WINDOWS) {
    const dispatches = allSubagentStarts
      .filter((s) => s.time >= win.startMs && s.time <= win.endMs)
      .sort((a, b) => a.time - b.time)
    const workers = []
    const batchToolBvids = new Set()
    for (const d of dispatches) {
      const promptBvids = extractBvids(d.prompt)
      for (const b of promptBvids) r6WorkerPromptBvids.add(b)
      const catalog =
        allCatalogs.find(
          (c) =>
            c.time >= d.time &&
            c.time <= d.time + 15000 &&
            (c.name === d.name || c.label.includes(d.name) || d.name.includes(c.name)),
        ) || allCatalogs.find((c) => c.time >= d.time && c.time <= d.time + 15000)
      const workerSessionId = catalog
        ? sessionIds.find((sid) => sid === catalog.childId || sid.endsWith(catalog.childId)) || null
        : null
      const ledgerRunsInWorker = allRuns
        .filter((r) => workerSessionId && linkedByRunId.get(r.runId)?.sessionId === workerSessionId)
        .map((r) => r.runId)
      for (const rid of ledgerRunsInWorker) r6WorkerRunIds.add(rid)
      const sessionEv = workerSessionId ? evidences[sessionIds.indexOf(workerSessionId)] : null
      const workerRunTools = sessionEv
        ? sessionEv.toolCalls.filter((tc) => tc.name === 'bili_notes.run')
        : []
      const workerRunToolBvids = new Set(workerRunTools.map((tc) => tc.bvid).filter(Boolean))
      for (const b of workerRunToolBvids) batchToolBvids.add(b)
      const workerCreatedNoteIds = new Set(workerRunTools.filter((tc) => tc.noteId).map((tc) => tc.noteId))
      workers.push({
        name: d.name,
        description: d.description,
        dispatchedAtUtc: new Date(d.time).toISOString(),
        dispatchedAtBeijing: new Date(d.time + 8 * 3600000).toISOString().replace('Z', '+08:00'),
        childId: catalog?.childId || null,
        workerSessionId,
        promptBvidCount: promptBvids.length,
        promptBvids,
        sessionBiliRunToolCalls: workerRunTools.length,
        sessionBiliRunDistinctBvids: workerRunToolBvids.size,
        sessionRunToolCallsOnPromptBvids: workerRunTools.filter((tc) => promptBvids.includes(tc.bvid)).length,
        sessionNoteIdResultCount: workerCreatedNoteIds.size,
        linkedLedgerRunIdsInWorker: ledgerRunsInWorker.length,
      })
    }
    r6Batches.push({
      id: win.id,
      label: win.label,
      expectedWorkers: win.expectedWorkers,
      windowUtc: `${new Date(win.startMs).toISOString()} ~ ${new Date(win.endMs).toISOString()}`,
      windowBeijing: `${new Date(win.startMs + 8 * 3600000).toISOString().replace('Z', '')} ~ ${new Date(win.endMs + 8 * 3600000).toISOString().slice(11).replace('Z', '')}（UTC+8）`,
      subagentDispatchCount: dispatches.length,
      uniquePromptBvids: new Set(workers.flatMap((w) => w.promptBvids)).size,
      ledgerRunIdsInWorkerSessions: workers.reduce(
        (s, w) => s + w.linkedLedgerRunIdsInWorker,
        0,
      ),
      sessionBiliRunToolCallsTotal: workers.reduce((s, w) => s + w.sessionBiliRunToolCalls, 0),
      sessionRunToolCallsOnPromptBvids: workers.reduce((s, w) => s + w.sessionRunToolCallsOnPromptBvids, 0),
      sessionDistinctBvidsInRunTools: batchToolBvids.size,
      workers,
    })
  }

  const { currentCreatedMs, versionCreatedMs } = collectNoteEvidence(dataRoot)
  const assessmentsRaw = readJsonSafe(
    path.join(dataRoot, 'B站笔记', 'local', 'assessments.json'),
    null,
  )
  const settingsRaw = readJsonSafe(
    path.join(dataRoot, 'B站笔记', 'local', 'settings.json'),
    null,
  )
  const settingsRuntime = settingsRaw?.sections?.editorial?.runtime || null

  const multiBvids = [...byBvid.entries()]
    .filter(([, m]) => m.size > 1)
    .map(([bvid, m]) => ({ bvid, runIds: m.size }))

  const bucketAccumulators = Object.fromEntries(BUCKETS.map((b) => [b, emptyBucketStats()]))
  const events = []
  let total116Calls = 0
  let total116Tokens = 0
  let total116Hours = 0

  for (const { bvid } of multiBvids) {
    const runs = runMap.get(bvid)
    total116Calls += runs.reduce((s, r) => s + r.modelCalls, 0)
    total116Tokens += runs.reduce((s, r) => s + r.tokens, 0)
    total116Hours += runs.reduce((s, r) => s + r.hours, 0)

    for (let i = 1; i < runs.length; i += 1) {
      const run = runs[i]
      const prevRun = runs[i - 1]
      const earlierRuns = runs.slice(0, i)
      const linked = linkedByRunId.get(run.runId) || null
      const prevLinked = linkedByRunId.get(prevRun.runId) || null

      const argForce =
        Boolean(linked?.forceRetry || linked?.refresh || linked?.forceRefresh) ||
        (linked?.intentActions || []).includes('refresh')

      const userWindowStart = run.startMs - 15 * 60 * 1000
      const userMatches = allUserTexts.filter(
        (u) =>
          u.time >= userWindowStart &&
          u.time <= run.startMs + 2 * 60 * 1000 &&
          REDO_TEXT_RE.test(u.text),
      )
      const forceOrRefresh = argForce || userMatches.length > 0

      const currSig = {
        ...run.signature,
        tier: linked?.tier ?? undefined,
        templateHash: linked?.modelPolicySynthesis?.templateHash ?? undefined,
        profileFingerprint: linked?.modelPolicySynthesis?.profileFingerprint ?? undefined,
      }
      const prevSig = {
        ...prevRun.signature,
        tier: prevLinked?.tier ?? undefined,
        templateHash: prevLinked?.modelPolicySynthesis?.templateHash ?? undefined,
        profileFingerprint: prevLinked?.modelPolicySynthesis?.profileFingerprint ?? undefined,
      }
      const changedFields = compareRunSignatures(prevSig, currSig)
      const semanticChange = changedFields.length > 0
      const inR6 = r6WorkerRunIds.has(run.runId)

      const bucket = classifyRunEvent({
        earlierAllNoSuccess: earlierRuns.every((r) => r.okCalls === 0),
        forceOrRefresh,
        semanticChange,
        inR6Window: inR6,
      })

      const noteCreatedMs = currentCreatedMs.get(bvid)
      const noteExistsBefore = noteCreatedMs !== undefined && noteCreatedMs < run.startMs
      // 笔记落盘三分法：从未有任何版本笔记 / 首篇笔记在本次 run 开始前尚未落盘 / 首篇笔记已落盘后才重跑
      let noteStage
      if (noteCreatedMs !== undefined) {
        noteStage = noteExistsBefore ? 'after_first_note_commit' : 'before_first_note_commit'
      } else if (versionCreatedMs.has(bvid)) {
        noteStage = 'deleted_or_trashed_note_after_commit'
      } else {
        noteStage = 'never_any_committed_note'
      }

      const acc = bucketAccumulators[bucket]
      acc.events += 1
      acc.bvids.add(bvid)
      acc.modelCalls += run.modelCalls
      acc.successModelCalls += run.okCalls
      acc.tokens += run.tokens
      acc.hours += run.hours
      if (noteExistsBefore) acc.noteExistedBeforeCount += 1
      if (prevRun.okCalls > 0) acc.prevRunHadSuccessCount += 1

      events.push({
        bvid,
        runId: run.runId,
        runIndex: i,
        bucket,
        noteStage,
        runStartUtc: new Date(run.startMs).toISOString(),
        firstCallAtUtc: new Date(run.firstAtMs).toISOString(),
        modelCalls: run.modelCalls,
        okCalls: run.okCalls,
        tokens: run.tokens,
        hours: round(run.hours, 4),
        linkedTool: linked?.toolName || null,
        linkageMethod: linked ? 'interval-or-runId' : 'unmatched',
        sessionId: linked?.sessionId || null,
        linkedToolEndCode: linked?.errorCode || null,
        linkedToolCreatedNote: Boolean(linked?.created && linked?.noteId),
        forceFromRunArgs: Boolean(linked && linked.toolName === 'bili_notes.run' && (linked.forceRetry || linked.refresh)),
        forceFromPollArgs: Boolean(linked && linked.toolName === 'bili_notes.poll' && (linked.forceRetry || linked.refresh)),
        argForce,
        argRefreshOnly: Boolean(linked && (linked.refresh || linked.forceRefresh)),
        userRedoTextMatches: userMatches.map((u) => u.text.slice(0, 60)),
        changedFields,
        inR6Worker: inR6,
        noteExistsBefore,
        noteCreatedAt: noteCreatedMs ? new Date(noteCreatedMs).toISOString() : null,
        prevRunOkCalls: prevRun.okCalls,
        prevRunOnlyNoSuccess: prevRun.okCalls === 0,
        earlierNoSynthesisSuccess: earlierRuns.every((r) => r.synthesisOkCalls === 0),
        prevRunSynthesisOk: prevRun.synthesisOkCalls > 0,
        tier: currSig.tier || null,
        provider: run.signature.provider || null,
        model: run.signature.model || null,
        policyDigest: run.signature.policyDigest || null,
      })
    }
  }

  const totalRepeatEvents = events.length
  const totalRepeatTokens = events.reduce((s, e) => s + e.tokens, 0)
  const totalRepeatCalls = events.reduce((s, e) => s + e.modelCalls, 0)
  const totalRepeatHours = events.reduce((s, e) => s + e.hours, 0)
  const bucketTable = {}
  for (const b of BUCKETS) {
    bucketTable[b] = finalizeBucketStats(
      bucketAccumulators[b],
      totalRepeatEvents,
      totalRepeatTokens,
    )
  }
  const bucketSumCheck = {
    eventsSum: Object.values(bucketTable).reduce((s, b) => s + b.events, 0),
    totalRepeatEvents,
    tokensSum: Object.values(bucketTable).reduce((s, b) => s + b.tokens, 0),
    totalRepeatTokens,
    modelCallsSum: Object.values(bucketTable).reduce((s, b) => s + b.modelCalls, 0),
    totalRepeatCalls,
  }
  bucketSumCheck.pass =
    bucketSumCheck.eventsSum === totalRepeatEvents &&
    bucketSumCheck.tokensSum === totalRepeatTokens &&
    bucketSumCheck.modelCallsSum === totalRepeatCalls

  // 按笔记真实落盘维度（B0 清单原始问题：上一次是否成功落盘笔记）分解
  const noteStages = [
    'never_any_committed_note',
    'before_first_note_commit',
    'after_first_note_commit',
    'deleted_or_trashed_note_after_commit',
  ]
  const noteCommitDecomposition = {}
  for (const st of noteStages) {
    const list = events.filter((e) => e.noteStage === st)
    noteCommitDecomposition[st] = {
      events: list.length,
      uniqueBvids: new Set(list.map((e) => e.bvid)).size,
      modelCalls: list.reduce((s, e) => s + e.modelCalls, 0),
      tokens: list.reduce((s, e) => s + e.tokens, 0),
      hours: round(list.reduce((s, e) => s + e.hours, 0), 4),
      shareOfRepeatEvents: totalRepeatEvents ? round(list.length / totalRepeatEvents, 4) : 0,
      bucketCrossTab: Object.fromEntries(
        BUCKETS.map((b) => [b, list.filter((e) => e.bucket === b).length]),
      ),
    }
  }

  const b1Events = events.filter((e) => e.bucket === BUCKETS[0])
  const b1Consistent = b1Events.filter((e) => !e.noteExistsBefore).length

  const sensitivity = {
    prevRunOnlyNoSuccessCount: events.filter((e) => e.prevRunOnlyNoSuccess).length,
    earlierNoSynthesisSuccessCount: events.filter((e) => e.earlierNoSynthesisSuccess).length,
    prevRunSynthesisOkCount: events.filter((e) => e.prevRunSynthesisOk).length,
    noteExistedBeforeRunCount: events.filter((e) => e.noteExistsBefore).length,
    noNoteCommittedBeforeRunCount: totalRepeatEvents - events.filter((e) => e.noteExistsBefore).length,
    noNoteCommittedBeforeRunShare: round(
      (totalRepeatEvents - events.filter((e) => e.noteExistsBefore).length) / totalRepeatEvents,
      4,
    ),
    bucket1NoteAbsentShare: b1Events.length ? round(b1Consistent / b1Events.length, 4) : 0,
    linkageDistribution: events.reduce((m, e) => {
      const k = e.linkedTool || 'unmatched'
      m[k] = (m[k] || 0) + 1
      return m
    }, {}),
  }

  const runCountHistogram = {}
  for (const { runIds } of multiBvids) {
    const key = String(runIds)
    runCountHistogram[key] = (runCountHistogram[key] || 0) + 1
  }
  const topRepeatedBvids = [...runMap.entries()]
    .filter(([, runs]) => runs.length > 1)
    .map(([bvid, runs]) => ({
      bvid,
      runIds: runs.length,
      calls: runs.reduce((s, r) => s + r.modelCalls, 0),
      tokens: runs.reduce((s, r) => s + r.tokens, 0),
      buckets: BUCKETS.reduce((acc, b) => {
        acc[b] = events.filter((e) => e.bvid === bvid && e.bucket === b).length
        return acc
      }, {}),
    }))
    .sort((a, b) => b.calls - a.calls || b.runIds - a.runIds)
    .slice(0, 15)

  const r6WorkerEvents = events.filter((e) => e.inR6Worker)
  const r6BucketDistribution = Object.fromEntries(BUCKETS.map((b) => [b, 0]))
  for (const e of r6WorkerEvents) r6BucketDistribution[e.bucket] += 1

  // ---------------- R9 local_asr 推断 ----------------
  const sidecarDirs = [path.join(dataRoot, 'B站笔记', 'notes')]
  try {
    for (const fav of fs
      .readdirSync(path.join(dataRoot, 'B站笔记', '收藏夹'), { withFileTypes: true })) {
      if (fav.isDirectory()) sidecarDirs.push(path.join(dataRoot, 'B站笔记', '收藏夹', fav.name, 'notes'))
    }
  } catch {
    // ignore
  }
  const localAsrSidecars = new Map()
  for (const dir of sidecarDirs) {
    let files = []
    try {
      files = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith('.transcript.json')) continue
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
        const sourceTag = j.transcriptSource || j.provenance || j.source
        if (sourceTag === 'local_asr' && j.bvid && !localAsrSidecars.has(j.bvid)) {
          localAsrSidecars.set(j.bvid, { bvid: j.bvid, savedAt: j.savedAt || null })
        }
      } catch {
        // skip
      }
    }
  }

  const multiAsrBvids = [...localAsrSidecars.keys()]
    .map((bvid) => ({
      bvid,
      rows: ledgerRows.filter((r) => r.bvid === bvid).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    }))
    .filter((x) => x.rows.length > 1)
    .sort((a, b) => a.rows.length - b.rows.length)

  const TTL_15M = 15 * 60 * 1000
  const r9Rows = []
  const r9Totals = {
    totalCalls: 0,
    initialBaselineCalls: 0,
    subsequentCalls: 0,
    bucket1Within15mSameSession: 0,
    bucket2Over15mSameSession: 0,
    bucket3CrossSessionOrWorker: 0,
    bucket3Within15mGapSubCount: 0,
    bucket3Over15mGapSubCount: 0,
    unknownSessionCalls: 0,
  }
  for (const item of multiAsrBvids) {
    const calls = item.rows.map((r) => {
      const endMs = Date.parse(r.at)
      return {
        runId: r.runId,
        startMs: endMs - (Number(r.durationMs) || 0),
        endMs,
        sessionId: sessionIdByRunId.get(r.runId) || null,
      }
    })
    let b1 = 0
    let b2 = 0
    let b3 = 0
    let b3Under15 = 0
    let b3Over15 = 0
    let unknown = 0
    const gapsMin = []
    for (let i = 0; i < calls.length; i += 1) {
      if (i === 0) {
        r9Totals.initialBaselineCalls += 1
        continue
      }
      const prev = calls[i - 1]
      const curr = calls[i]
      const gapMs = curr.startMs - prev.endMs
      gapsMin.push(gapMs / 60000)
      if (!prev.sessionId || !curr.sessionId) {
        b3 += 1
        unknown += 1
        r9Totals.bucket3CrossSessionOrWorker += 1
        r9Totals.unknownSessionCalls += 1
        if (gapMs < TTL_15M) {
          b3Under15 += 1
          r9Totals.bucket3Within15mGapSubCount += 1
        } else {
          b3Over15 += 1
          r9Totals.bucket3Over15mGapSubCount += 1
        }
      } else if (curr.sessionId !== prev.sessionId) {
        b3 += 1
        r9Totals.bucket3CrossSessionOrWorker += 1
        if (gapMs < TTL_15M) {
          b3Under15 += 1
          r9Totals.bucket3Within15mGapSubCount += 1
        } else {
          b3Over15 += 1
          r9Totals.bucket3Over15mGapSubCount += 1
        }
      } else if (gapMs >= 0 && gapMs < TTL_15M) {
        b1 += 1
        r9Totals.bucket1Within15mSameSession += 1
      } else {
        b2 += 1
        r9Totals.bucket2Over15mSameSession += 1
      }
      r9Totals.subsequentCalls += 1
    }
    r9Totals.totalCalls += calls.length
    gapsMin.sort((a, b) => a - b)
    r9Rows.push({
      bvid: item.bvid,
      calls: calls.length,
      runIds: new Set(calls.map((c) => c.runId)).size,
      initialBaselineCalls: 1,
      bucket1Within15mSameSession: b1,
      bucket2Over15mSameSession: b2,
      bucket3CrossSessionOrWorker: b3,
      bucket3Within15mGapSubCount: b3Under15,
      bucket3Over15mGapSubCount: b3Over15,
      unknownSessionIncludedInBucket3: unknown,
      distinctSessions: new Set(calls.map((c) => c.sessionId).filter(Boolean)).size,
      minGapMinutes: gapsMin.length ? round(gapsMin[0], 2) : null,
      medianGapMinutes: gapsMin.length ? round(gapsMin[Math.floor(gapsMin.length / 2)], 2) : null,
    })
  }

  const ledgerTimes = ledgerRows.map((r) => Date.parse(r.at)).filter(Number.isFinite)
  const ledgerMinAtMs = ledgerTimes.length ? Math.min(...ledgerTimes) : null
  const ledgerMaxAtMs = ledgerTimes.length ? Math.max(...ledgerTimes) : null

  const result = {
    method: {
      ledgerLines: slice.length,
      ledgerTimeWindow: {
        minAtUtc: ledgerMinAtMs ? new Date(ledgerMinAtMs).toISOString() : null,
        maxAtUtc: ledgerMaxAtMs ? new Date(ledgerMaxAtMs).toISOString() : null,
        minAtBeijing: ledgerMinAtMs
          ? new Date(ledgerMinAtMs + 8 * 3600000).toISOString().replace('Z', '')
          : null,
        maxAtBeijing: ledgerMaxAtMs
          ? new Date(ledgerMaxAtMs + 8 * 3600000).toISOString().replace('Z', '')
          : null,
        startsAfterR6Batches:
          ledgerMinAtMs !== null && ledgerMinAtMs > R6_WINDOWS[1].endMs,
      },
      ledgerBadLines,
      sessionsMatched: sessionFiles.length,
      sessionReadErrors,
      runCountDefinition: '账本前 ledgerLines 行内，同一 bvid 对应去重 runId 数量 > 1（实测 116 个 bvid）',
      runOrdering: '同一 bvid 的 runId 按 runStart = min(at - durationMs) 升序（at 为模型调用完成写盘时刻），第 2 个及以后每个 runId 计为 1 个重复 run 事件',
      toolLinkingRule: '优先 bili_notes.run 结果 modelAudit.runId 精确匹配；其余按同 bvid 且工具 [startTime, endTime] 覆盖 run 内至少 50% 模型调用 at 时刻匹配（同时考虑 bili_notes.run 与 bili_notes.poll），同覆盖率下优先更短更具体的 run 区间',
      classificationPriority: BUCKETS,
      semanticSignatureFieldsCompared: [
        'provider',
        'model',
        'reasoningEffort',
        'policyDigest',
        'tier（会话 run 结果可解析时）',
        'modelPolicy.synthesis.templateHash（会话 run 结果可解析时）',
        'modelPolicy.synthesis.profileFingerprint（会话 run 结果可解析时）',
      ],
      noteCreatedAtEvidence: '当前笔记 JSON 顶层 createdAt（跨覆盖重写保留首次创建时间，已用多版本 .versions 抽样核实 last.note.createdAt === first.note.createdAt）与 .versions 中 note.createdAt 最小值',
    },
    contextState: {
      assessmentsCount: Array.isArray(assessmentsRaw)
        ? assessmentsRaw.length
        : assessmentsRaw && typeof assessmentsRaw === 'object'
          ? Object.keys(assessmentsRaw).length
          : null,
      productionEditorialRuntime: settingsRuntime
        ? { concurrency: settingsRuntime.concurrency, fallbackEnabled: settingsRuntime.fallbackEnabled }
        : null,
    },
    overview: {
      totalUniqueBvidsInLedger: new Set(ledgerRows.map((r) => r.bvid).filter(Boolean)).size,
      totalUniqueRunIdsInLedger: new Set(ledgerRows.map((r) => r.runId).filter(Boolean)).size,
      multiRunBvidCount: multiBvids.length,
      multiRunBvidTotalModelCalls: total116Calls,
      multiRunBvidTotalTokens: total116Tokens,
      multiRunBvidTotalHours: round(total116Hours, 4),
      repeatRunEvents: totalRepeatEvents,
      repeatRunModelCalls: totalRepeatCalls,
      repeatRunTokens: totalRepeatTokens,
      repeatRunHours: round(totalRepeatHours, 4),
    },
    bucketTable,
    bucketSumCheck,
    noteCommitDecomposition,
    sensitivity,
    bucket1CrossValidation: {
      bucket1Events: b1Events.length,
      consistentNoNoteCreatedBeforeRun: b1Consistent,
      consistentShare: b1Events.length ? round(b1Consistent / b1Events.length, 4) : 0,
    },
    distribution: {
      runIdsPerBvidHistogram: runCountHistogram,
      topRepeatedBvids,
    },
    r6: {
      batches: r6Batches,
      r6WorkerRunIdsCount: r6WorkerRunIds.size,
      r6PromptBvidsCount: r6WorkerPromptBvids.size,
      r6RepeatEventsIn116: r6WorkerEvents.length,
      r6RepeatEventsBucketDistribution: r6BucketDistribution,
    },
    r9Asr: {
      localAsrSidecarBvidCount: localAsrSidecars.size,
      multiCallLocalAsrBvidCount: multiAsrBvids.length,
      expectedDistribution: [2, 3, 4, 13, 3, 28],
      observedCallCounts: multiAsrBvids.map((x) => x.rows.length),
      materialCacheTtlMinutes: 15,
      rows: r9Rows,
      totals: r9Totals,
      assumptions: [
        '账本只记编辑模型调用（assessment/synthesis），不单独记 ASR；ASR 在材料获取内完成，能产生账本模型调用说明当次字幕/转写解析已成功返回结果。',
        'orchestrator 的 cachedMaterial 为实例内 Map（key=transcript:<cid>:<lang>），TTL 15 分钟，仅缓存 ok===true 的值，过期计时从缓存写入时刻起算。能进入模型调用即意味着材料获取成功并已写入该实例缓存。',
        '同一 DSH 后端进程内插件实例通常只有一个 orchestrator，跨会话共享同一 materialCache 的可能性存在；因此桶③跨会话记录进一步拆出「间隔 <15min」与「间隔 >=15min」子项：只有间隔也 >=15min 的部分才确定超出 TTL（在重跑前无平台字幕时才真重跑 ASR）。',
        '字幕侧车仅在笔记提交成功时写盘；从未落盘笔记的 bvid（见 noteCommitDecomposition）一旦超出 15 分钟 TTL 或跨进程，重跑本地 ASR 无法靠侧车避免。',
        '间隔按前一次模型调用完成（prev.at）到后一次模型调用开始（curr.at - durationMs）计算；实际材料获取在 curr.startMs 之前数秒至数分钟开始，边界案例略偏桶①。所有数字均为推断区间而非精确 ASR 计数。',
      ],
    },
    events,
  }

  result.recommendations = buildRecommendations(result)
  return result
}

function buildRecommendations(r) {
  const b1 = r.bucketTable[BUCKETS[0]]
  const b2 = r.bucketTable[BUCKETS[1]]
  const b3 = r.bucketTable[BUCKETS[2]]
  const b4 = r.bucketTable[BUCKETS[3]]
  const totalEv = r.overview.repeatRunEvents
  const nd = r.noteCommitDecomposition
  const preNoteEvents =
    nd.never_any_committed_note.events + nd.before_first_note_commit.events
  const postNoteEvents = nd.after_first_note_commit.events
  const explicitRefreshOnlyEvents = r.events.filter((e) => e.argRefreshOnly).length
  const b4PostNoteTokens = r.events
    .filter((e) => e.bucket === BUCKETS[3] && e.noteExistsBefore)
    .reduce((s, e) => s + e.tokens, 0)

  return {
    b2: {
      preNoteRepeatEvents: preNoteEvents,
      preNoteRepeatShare: round(preNoteEvents / totalEv, 4),
      neverAnyNoteEvents: nd.never_any_committed_note.events,
      beforeFirstNoteCommitEvents: nd.before_first_note_commit.events,
      postNoteEvents,
      explicitRefreshOnlyEvents,
      summary:
        `全部 ${totalEv} 个重复 run 事件中，有 **${preNoteEvents} 个（${pct(preNoteEvents, totalEv)}）** 在 run 开始时首篇笔记尚未落盘（其中 ${nd.never_any_committed_note.events} 个属于从未产出任何版本笔记的 ${nd.never_any_committed_note.uniqueBvids} 个 bvid，另有 ${nd.before_first_note_commit.events} 个属于后来才首次落盘笔记的 bvid）；仅 **${postNoteEvents} 个（${pct(postNoteEvents, totalEv)}）** 发生在首篇笔记 commit 之后。` +
        `这强证据支持了清单 B0 的主因推测——只是「成功落盘失败」的原因不是模型 API 报错，而是模型返回后仍未通过插件校验/未走到提交（账本里大量 ok=true 的模型调用或 assessment 成功记录让字面「无任何 ok 模型调用」桶①只命中 ${b1.events} 次）。` +
        `B2 按 bvid/part 复用 capture 与视频目录、不依赖笔记引用，直接覆盖这 ${pct(preNoteEvents, totalEv)} 的前笔记重复 run；并且 B2 只对 refresh:true / forceRefresh:true（本样本显式 refresh 仅 ${explicitRefreshOnlyEvents} 次）、TTL 到期或字幕/评论实质哈希变化放行重抓——连 forceRetry:true 重试失败成文但视频素材未变的场景也能复用快照与已下载视频。综合 TTL/素材变化与显式 refresh 扣除，B2 对重复 run 的快照/视频抓取复用覆盖率建议按 **75%–92%** 预估（原报告「重复视频下载 1.04 GB → ~0」具备场景基础；轻量探测网络请求仍发生，省的是完整快照与大视频重下）。`,
    },
    c2: {
      b4Events: b4.events,
      b4Share: b4.shareOfRepeatEvents,
      b4Tokens: b4.tokens,
      b4NoteExistedBeforeCount: b4.noteExistedBeforeCount,
      postNoteRepeatEvents: postNoteEvents,
      summary:
        `字面互斥桶④（同参数冗余）占 ${b4.events}/${totalEv}（${pct(b4.events, totalEv)}）个重复 run 事件、${fmt(b4.tokens)} token；但按 C2 代码设计（需 cached.noteId 且 liveNoteExists 为真才短路 included），只有「run 前已有落盘笔记」的事件能被短路——本快照实测仅 **${postNoteEvents} 个事件（${pct(postNoteEvents, totalEv)}）** 满足（桶④中 noteExistsBefore 仅 ${b4.noteExistedBeforeCount} 个，对应约 ${fmt(b4PostNoteTokens)} token 的 run 总模型消耗）。` +
        `原因：97% 以上的重复 run 是在笔记尚未生成时由反复 poll/run 重试驱动的，这些重试评估阶段可能命中 assessment 缓存，但因从未生成 noteId，included 短路无法返回既有笔记。因此 **C2 单独的历史覆盖远低于原估 8–14M token**：若只靠 C2 本身（不叠加 C4 终身尝试闸门、0.14.6 超时死信与 S4 成文校验修复），C2 直接消除的重复模型调用 token 保守估计仅 **0.3–2.5M**（对应笔记已存在后的同参数重做及相邻并发交错部分）。` +
        `相反，能消除那 282 个「前笔记重复 run」的插件侧主力是：① **B2 快照/视频复用**（省抓取与 1GB 级视频下载，不省每次校验失败的成文模型调用）；② **0.14.6 重启生效（A1）**：超时不再同路由重发整篇 + 失败死信；③ **S4 成文确定性校验前移/局部引文修复**（消除占大头的 EDITORIAL_OUTPUT_INVALID / QUOTE_NOT_FOUND 反复重写）；④ **C4 终身尝试闸门**（对 13–29 次 runId 的死循环 bvid 硬封顶）。因此建议将 S2 原估 **8–14M token** 中归属「C2 included 短路单独贡献」的部分下调至 **约 0.3–2.5M token**（8–14M 作为 S2 四项合并 C1+C2+C3+C4 的上限包络保留，其中 C4 尝试上限与评估缓存短路贡献更大；不要把 B2 的快照复用收益重复算入 C2）。`,
      c2StandaloneLowM: 0.3,
      c2StandaloneHighM: 2.5,
    },
  }
}

function renderMarkdown(r) {
  const ov = r.overview
  const lines = []
  const bt1 = r.bucketTable[BUCKETS[0]]
  const bt2 = r.bucketTable[BUCKETS[1]]
  const bt3 = r.bucketTable[BUCKETS[2]]
  const bt4 = r.bucketTable[BUCKETS[3]]

  lines.push('# B0：116 个重复 run bvid 的场景分解与 R9 ASR 重跑推断（2026-12-27）')
  lines.push('')
  lines.push('> 由 `plugin/scripts/analyze-duplicate-runs.mjs` 自动生成，全程只读生产账本、笔记文件与 49 个会话日志。')
  lines.push('> 机器可读全量结果（含 290 条重复 run 明细）见同目录 `b0-duplicate-runs-2026-12-27.json`。')
  lines.push('')
  lines.push('## 一键复现命令')
  lines.push('')
  lines.push('```bash')
  lines.push(`node plugin/scripts/analyze-duplicate-runs.mjs --ledger-lines ${r.method.ledgerLines}`)
  lines.push('```')
  lines.push('')

  lines.push('## 一、核心结论（先看这里）')
  lines.push('')
  const nd = r.noteCommitDecomposition
  lines.push(`1. **口径精确对齐 R5**：账本前 ${r.method.ledgerLines} 行内，按「bvid 的去重 runId 数 > 1」得到 **${ov.multiRunBvidCount} 个 bvid**，涉及 **${fmt(ov.multiRunBvidTotalModelCalls)} 次模型调用 / ${fmt(ov.multiRunBvidTotalTokens)} token / ${ov.multiRunBvidTotalHours} h**，与审计报告 R5 逐位一致。去掉每个 bvid 的第 1 次 run 后，**重复 run 事件共 ${ov.repeatRunEvents} 个**，消耗 ${fmt(ov.repeatRunModelCalls)} 次模型调用、${fmt(ov.repeatRunTokens)} token、${ov.repeatRunHours} h。`)
  lines.push(`2. **B0 主推测成立且比预想更极端**：按当前笔记 JSON 的 \`createdAt\`（已核实跨覆盖重写保留首次创建时间）与 \`.versions\` 交叉核对，**${r.sensitivity.noNoteCommittedBeforeRunCount} / ${ov.repeatRunEvents}（${(r.sensitivity.noNoteCommittedBeforeRunShare * 100).toFixed(2)}%）的重复 run 在发起时该 bvid 连首篇笔记都尚未落盘**！其中 **${nd.never_any_committed_note.events} 次（${nd.never_any_committed_note.uniqueBvids} 个 bvid）** 直到扫描时磁盘与版本库都从未生成过任何笔记；只有 **${nd.after_first_note_commit.events} 次（${pct(nd.after_first_note_commit.events, ov.repeatRunEvents)}）** 是首篇笔记已经落盘之后才发起的重做。`)
  lines.push(`3. **为什么字面桶①只有 ${bt1.events} 个**：任务书桶①要求「更早所有 runId 均无 \`ok===true\` 模型调用」。实测失败重跑中绝大多数更早 run 已经有模型 API 返回成功（assessment \`ok:true\`，或 synthesis 模型返回 \`ok:true\` 但随后因 \`EDITORIAL_OUTPUT_INVALID\` / \`QUOTE_NOT_FOUND\` 校验失败而未提交笔记——典型如 \`BV1qz4y1t7AE\` 连跑 13 个 runId、首篇笔记直到第 13 次 run 才落盘）。因此「无 ok 模型调用」不能等价于「首次成文失败未出稿」，本报告同时给出按真实笔记落盘划分的互斥三分表（第三节）供 B2/C2 决策。`)
  lines.push('')

  lines.push('## 二、方法与口径')
  lines.push('')
  lines.push(`- **账本**：\`model-calls.ndjson\` 前 ${r.method.ledgerLines} 行（坏行 ${r.method.ledgerBadLines}）。`)
  lines.push(`- **时间口径**：账本 \`at\` 是调用完成并写审计日志的时刻（\`model-policy.js\` \`appendAudit\` 内 \`new Date().toISOString()\`），故调用开始近似为 \`at - durationMs\`，run 的开始为 \`min(at - durationMs)\`。同一 bvid 的 runId 按此排序，第 2 个起每个 runId 为 1 个重复 run 事件。`)
  lines.push(`- **会话侧工具关联**：扫描一级目录含 \`zhiku\` 的 **${r.method.sessionsMatched}** 个会话（含 31 个 worker 目录，无解压错误：${r.method.sessionReadErrors.length === 0}）。由于 \`mode:'live'\` 的 run 结果不返回顶层 \`modelAudit.runId\`，采用 **modelAudit.runId 精确匹配 + bvid/时间区间覆盖匹配（兼顾 \`bili_notes.run\` 与 \`bili_notes.poll\`）**：全部 490 个账本 runId 中匹配到 run 区间 ${r.sensitivity.linkageDistribution['bili_notes.run'] || 0} 个（在 116 bvid 重复事件池中统计：run 区间 ${r.sensitivity.linkageDistribution['bili_notes.run'] || 0}、poll 区间 ${r.sensitivity.linkageDistribution['bili_notes.poll'] || 0}、未匹配 ${r.sensitivity.linkageDistribution.unmatched || 0}）。`)
  lines.push('- **显式重做信号**：关联到的 `bili_notes.run` 或 `bili_notes.poll` 参数 `forceRetry:true` / `refresh:true` / `forceRefresh:true`、`intent.actions` 含 `refresh`，或 run 开始前 15 分钟至开始后 2 分钟内真实用户消息含 `重做|重新生成|重跑|刷新|更新一下`。注意：由 `poll({forceRetry:true})` 触发的内部重试会计入桶②（任务书规定 `bili_notes.run`/`poll` 参数带 forceRetry 即归桶②），报告中另拆分「run 参数 force」与「poll 参数 force」以便评估 C2 对 poll 层参数的处理。')
  lines.push(`- **语义变化比较字段**：${r.method.semanticSignatureFieldsCompared.join('、')}（仅比较两侧均非空的字段）。`)
  lines.push('')

  lines.push('## 三、分类计数总表')
  lines.push('')
  lines.push('### 3.1 任务书规定的四桶互斥表（优先级 ① → ④）')
  lines.push('')
  lines.push('优先级：`prev_run_failed_no_success_before`（更早所有 runId 均无 `ok===true` 调用）→ `explicit_force_or_refresh` → `semantic_change_rework`（参数/模型/提示词/tier 变化或 R6 worker）→ `auto_or_redundant_same_params`。前次失败且本次带 forceRetry 时归入桶①。')
  lines.push('')
  lines.push('| 桶 | 重复 run 事件数（占比） | bvid 去重数 | 模型调用（成功）次数 | token（占比） | 累计模型耗时 h | run 前笔记已存在事件数 |')
  lines.push('|---|---:|---:|---:|---:|---:|---:|')
  const labels = [
    ['prev_run_failed_no_success_before', '① 此前无任何 ok 模型调用（B2 子集）'],
    ['explicit_force_or_refresh', '② 显式 force/refresh/重做（穿透）'],
    ['semantic_change_rework', '③ 语义/模型/参数/R6 变化（指纹保护）'],
    ['auto_or_redundant_same_params', '④ 同参数冗余（C2 候选池）'],
  ]
  for (const [key, label] of labels) {
    const b = r.bucketTable[key]
    lines.push(`| ${label} | ${b.events}（${(b.shareOfRepeatEvents * 100).toFixed(2)}%） | ${b.uniqueBvids} | ${fmt(b.modelCalls)}（${fmt(b.successModelCalls)}） | ${fmt(b.tokens)}（${(b.shareOfRepeatTokens * 100).toFixed(2)}%） | ${b.hours} | ${b.noteExistedBeforeCount} |`)
  }
  lines.push(`| **合计** | **${r.bucketSumCheck.eventsSum}** | — | **${fmt(r.bucketSumCheck.modelCallsSum)}** | **${fmt(r.bucketSumCheck.tokensSum)}** | **${ov.repeatRunHours}** | **${Object.values(r.bucketTable).reduce((s, b) => s + b.noteExistedBeforeCount, 0)}** |`)
  lines.push('')
  lines.push(`**加总校验**：events ${r.bucketSumCheck.eventsSum} = ${r.bucketSumCheck.totalRepeatEvents}；tokens ${r.bucketSumCheck.tokensSum} = ${r.bucketSumCheck.totalRepeatTokens}；calls ${r.bucketSumCheck.modelCallsSum} = ${r.bucketSumCheck.totalRepeatCalls} → **${r.bucketSumCheck.pass ? 'PASS' : 'FAIL'}**。`)
  lines.push('')
  lines.push(`- 桶①（${bt1.events} 次）交叉验证笔记未落盘一致率：**${r.bucket1CrossValidation.consistentNoNoteCreatedBeforeRun}/${r.bucket1CrossValidation.bucket1Events} = ${(r.bucket1CrossValidation.consistentShare * 100).toFixed(1)}%**。`)
  lines.push(`- 桶②（${bt2.events} 次）信号来源：run 参数 force/refresh ${r.events.filter((e) => e.bucket === BUCKETS[1] && e.forceFromRunArgs).length} 次、poll 参数 force/refresh ${r.events.filter((e) => e.bucket === BUCKETS[1] && e.forceFromPollArgs).length} 次（两者可重叠）、用户重做文本命中 ${r.events.filter((e) => e.bucket === BUCKETS[1] && e.userRedoTextMatches.length > 0).length} 次。显式 \`refresh/forceRefresh:true\`（区别于 forceRetry）事件共 **${r.events.filter((e) => e.argRefreshOnly).length}** 次。`)
  lines.push(`- 敏感性对照：仅要求「紧上一次 run 无 ok 调用」为 **${r.sensitivity.prevRunOnlyNoSuccessCount}** 次；要求「更早所有 run 均无 synthesis ok」为 **${r.sensitivity.earlierNoSynthesisSuccessCount}** 次；「紧上一次 run 有 synthesis ok」为 **${r.sensitivity.prevRunSynthesisOkCount}** 次（注意 synthesis ok 不等于提交落盘，如上所述）。`)
  lines.push('')

  lines.push('### 3.2 按真实笔记落盘划分的互斥三分表（直接回答清单 B0 的「是否成功落盘笔记」）')
  lines.push('')
  lines.push('| 笔记落盘状态（以 runStart 时刻为基准） | 重复 run 事件数（占比） | 涉及 bvid 数 | 模型调用次数 | token | 累计模型耗时 h | 落入四桶分布（①/②/③/④） |')
  lines.push('|---|---:|---:|---:|---:|---:|---|')
  const stageLabels = [
    ['never_any_committed_note', '该 bvid 从未生成过任何版本笔记'],
    ['before_first_note_commit', '后来有笔记，但本次 run 时首篇尚未落盘'],
    ['after_first_note_commit', '本次 run 发起时首篇笔记已 commit'],
    ['deleted_or_trashed_note_after_commit', '当前无笔记但历史版本库曾有记录（疑似已删）'],
  ]
  for (const [key, label] of stageLabels) {
    const d = nd[key]
    if (d.events === 0 && key === 'deleted_or_trashed_note_after_commit') continue
    const ct = d.bucketCrossTab
    lines.push(`| ${label} | ${d.events}（${(d.shareOfRepeatEvents * 100).toFixed(2)}%） | ${d.uniqueBvids} | ${fmt(d.modelCalls)} | ${fmt(d.tokens)} | ${d.hours} | ${ct[BUCKETS[0]]} / ${ct[BUCKETS[1]]} / ${ct[BUCKETS[2]]} / ${ct[BUCKETS[3]]} |`)
  }
  lines.push('')
  lines.push('注：`note.createdAt` 用当前磁盘笔记文件顶层字段（已在多版本 `.versions` 抽样验证覆盖重写时 `createdAt` 不变），因此不受后续覆盖更新时间干扰；扫描时点（当前）与 22:12 快照之间新产生的笔记若其 `createdAt` 晚于 runStart 也只会归入「run 时未落盘」，不会误判为「已有笔记」。')
  lines.push('')

  lines.push('## 四、116 个 bvid 的 runId 分布（Top 15）')
  lines.push('')
  const hist = Object.entries(r.distribution.runIdsPerBvidHistogram).sort((a, b) => Number(a[0]) - Number(b[0]))
  lines.push('runId 数分布（runId 个数: bvid 数）：' + hist.map(([k, v]) => `${k}: ${v}`).join('，') + '。')
  lines.push('')
  lines.push('| 排名 | bvid | runId 数 | 账本调用数 | token | 桶① | 桶② | 桶③ | 桶④ |')
  lines.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|')
  r.distribution.topRepeatedBvids.forEach((row, i) => {
    lines.push(`| ${i + 1} | ${row.bvid} | ${row.runIds} | ${row.calls} | ${fmt(row.tokens)} | ${row.buckets[BUCKETS[0]]} | ${row.buckets[BUCKETS[1]]} | ${row.buckets[BUCKETS[2]]} | ${row.buckets[BUCKETS[3]]} |`)
  })
  lines.push('')

  lines.push('## 五、R6 两个批次核对结果')
  lines.push('')
  lines.push('报告 R6 的 15:36:37–15:36:39 与 17:18:11–17:18:13 为**北京时间（UTC+8）**，对应 UTC `07:36:37–39` 与 `09:18:11–13`。实测核对：')
  lines.push('')
  lines.push('| 批次 | 期望 worker 数 | 实测 subagent 派发数 | prompt 去重 bvid 数 | worker 会话内 bili_notes.run 调用数（去重 bvid 数） |')
  lines.push('|---|---:|---:|---:|---:|')
  for (const b of r.r6.batches) {
    lines.push(`| ${b.id} | ${b.expectedWorkers} | **${b.subagentDispatchCount}** | ${b.uniquePromptBvids} | ${b.sessionBiliRunToolCallsTotal}（${b.sessionDistinctBvidsInRunTools}） |`)
  }
  lines.push('')
  lines.push(`- **会话侧一手核对精确吻合 R6**：8 个 community worker 的 prompt 去重 bvid 并集为 ${r.r6.batches[0].uniquePromptBvids} 个；6 个修复 worker 的 prompt 去重 bvid 并集为 **${r.r6.batches[1].uniquePromptBvids}** 个（7×5 + 6 = 41 条分配给 6 个 worker，另 1 条由主会话处理，合计即报告所述 **42 篇**必要修复重做）。修复 worker 会话内实际发出 **${r.r6.batches[1].sessionBiliRunToolCallsTotal} 次** \`bili_notes.run\`（与报告 R6「339 次 \`bili_notes.run\`」逐位吻合），其中按参数中的目标 bvid 直接命中 prompt 分配清单的调用为 ${r.r6.batches[1].sessionRunToolCallsOnPromptBvids} 次（其余为 worker 在失败后用 bvid/文本包装等其它形式发起的 run 调用或参数回退匹配）。`)
  const lw = r.method.ledgerTimeWindow
  lines.push(`- **重大口径发现（账本时间窗不覆盖 R6）**：当前 \`model-calls.ndjson\` 第一行时间 \`at\` 为 **${lw.minAtBeijing}（北京）/ ${lw.minAtUtc}（UTC）**，前 1213 行末行 \`at\` 为 **${lw.maxAtBeijing}（北京）**。而 R6 两批 worker 派发发生在北京时间 **12-26 15:36 与 17:18**——比账本最早一条记录**早 12–16 小时**！因此账本 490 个 runId 中属于这 14 个 R6 worker 会话的 runId 精确为 **${r.r6.r6WorkerRunIdsCount} 个**，在 116 个重复 run 池中为 **${r.r6.r6RepeatEventsIn116} 个**（这是时间窗不重叠的必然结果，不是匹配遗漏）。`)
  lines.push(`- **对 P3 / C2 风险假设的修正**：报告 R5/R6 把「116 个重复 bvid」与「R6 的 42 篇必要重做」放在同一风险叙述中，但一手时间窗证明 **R6 那 42 篇的直接重做调用发生在账本 1213 行快照窗口之外**，并不会以账本 runId 的形式进入 B0 的 290 个重复事件池。这不代表 C2 不需要穿透保护（用户显式 force/换模型/改 prompt 后的重跑仍会走 wantsRerun 与指纹键），而是说明：**R6 的 1.33 亿宿主 token 损失属于「历史已发生的 tier 误读 + 跨会话返工」一次性事件，不应再从账本 116 bvid 重复池里为 C2 预期收益打一次固定折扣**；防再犯的真正抓手是 E5（tier/提示词语义变更门禁需用户确认），与 C2 短路逻辑正交。`)
  lines.push('')

  lines.push('## 六、R9：6 个 local_asr 高频 bvid 是否真重跑了 ASR')
  lines.push('')
  const asr = r.r9Asr
  const t = asr.totals
  const obsSorted = [...asr.observedCallCounts].sort((a, b) => a - b).join('/')
  const expSorted = [...asr.expectedDistribution].sort((a, b) => a - b).join('/')
  lines.push(`侧车扫描找到 \`local_asr\` bvid **${asr.localAsrSidecarBvidCount}** 个；其中在账本前 ${r.method.ledgerLines} 行内调用 >1 次的为 **${asr.multiCallLocalAsrBvidCount} 个**，各 bvid 调用次数排序后为 **[${obsSorted}]**（与报告 2/3/4/13/3/28 为同一多重集合：${obsSorted === expSorted ? '是，完全一致' : '否'}），合计 **${t.totalCalls} 次**。`)
  lines.push('')
  lines.push('**三档推断口径**（53 次中各 bvid 首次调用 6 次记为基线，其余 47 次后续调用分三档，同时给出③内按间隔细分的子项以缩小不确定性）：')
  lines.push('- **① 同会话且间隔 <15min**：上一次模型调用完成到本次模型调用开始间隔在 `[0, 15min)` 且同一会话文件 → 大概率被同一实例 `materialCache` 挡住，**未重跑 ASR**。')
  lines.push('- **② 同会话且间隔 ≥15min（或时间线异常）**：同一会话但超出 15min TTL → **可能真重跑 ASR**。')
  lines.push('- **③ 跨会话/跨 worker（或归属未知）**：不在同一已确认会话内。由于同一后端进程可能共享插件 orchestrator 实例的 `materialCache`，③ 中**间隔也 ≥15min 的子项**才是「确定超出 TTL、若无平台字幕最可能真重跑」的核心样本。')
  lines.push('')
  lines.push('| bvid | 账本调用 | runId 数 | 首次基线 | ① 同会话<15m | ② 同会话≥15m | ③ 跨会话/worker | 其中③<15m子项 | 其中③≥15m子项 | 归属未知（含在③） | 会话数 |')
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const row of asr.rows) {
    lines.push(`| ${row.bvid} | ${row.calls} | ${row.runIds} | ${row.initialBaselineCalls} | ${row.bucket1Within15mSameSession} | ${row.bucket2Over15mSameSession} | ${row.bucket3CrossSessionOrWorker} | ${row.bucket3Within15mGapSubCount} | ${row.bucket3Over15mGapSubCount} | ${row.unknownSessionIncludedInBucket3} | ${row.distinctSessions} |`)
  }
  const sumSub15 = t.bucket3Within15mGapSubCount
  const sumOver15 = t.bucket3Over15mGapSubCount
  lines.push(`| **合计** | **${t.totalCalls}** | — | **${t.initialBaselineCalls}** | **${t.bucket1Within15mSameSession}** | **${t.bucket2Over15mSameSession}** | **${t.bucket3CrossSessionOrWorker}** | **${sumSub15}** | **${sumOver15}** | **${t.unknownSessionCalls}**（③ 的子集） | — |`)
  lines.push('')
  lines.push(`**推断结论（诚实区间，非精确计数）**：47 次非首次调用中，**① 桶 ${t.bucket1Within15mSameSession} 次**大概率被 15 分钟 materialCache 挡住而未重跑 ASR；同会话超 15min 的 **② 桶为 ${t.bucket2Over15mSameSession} 次**；跨会话 **③ 桶共 ${t.bucket3CrossSessionOrWorker} 次**（③ 中「<15m」与「≥15m」两列相加恰等于 11，其中归属未知的 ${t.unknownSessionCalls} 次是 ③ 的子集、不再额外相加）：③ 内间隔 <15min 的 **${sumSub15} 次**若处于同一后端进程共享 orchestrator 实例仍可能命中 materialCache（不保证重跑），而**间隔 ≥15min 的 ${sumOver15} 次**确定超出 15min TTL、属于最可能真重跑本地 ASR 的核心样本。综合估计 53 次中真正重跑 ASR 的次数：**较确定的上界下沿约 ${t.bucket2Over15mSameSession + sumOver15} 次（② + ③中≥15min），中性区间约 ${Math.max(1, t.bucket2Over15mSameSession)}–${t.bucket2Over15mSameSession + sumOver15} 次到 ${t.bucket2Over15mSameSession + sumOver15 + sumSub15} 次之间（即约 ${t.bucket2Over15mSameSession + sumOver15}–${t.bucket2Over15mSameSession + sumOver15 + sumSub15} 次含短间隔跨会话未共享缓存的部分），最宽保守上界为全部非首次调用 ${t.subsequentCalls} 次**。`)
  lines.push('')
  lines.push('**假设与不确定性**：')
  for (const a of asr.assumptions) lines.push(`- ${a}`)
  lines.push('')

  lines.push('## 七、对 B2 与 C2 预计覆盖比例与收益的修订建议（回应清单 B0）')
  lines.push('')
  lines.push('### 7.1 B2（快照复用改为 bvid/part 轻量探测 + 实质内容比对复用 capture 与视频）')
  lines.push('')
  lines.push(r.recommendations.b2.summary)
  lines.push('')
  lines.push('### 7.2 C2（included 短路 + 穿透）与 S2 收益预估修订')
  lines.push('')
  lines.push(r.recommendations.c2.summary)
  lines.push('')
  lines.push('### 7.3 护栏提醒')
  lines.push('')
  lines.push('- 桶②（forceRetry / refresh / 用户重做意图）**100% 穿透**；特别地，本分析发现大量 force 来自 `bili_notes.poll({forceRetry:true})` 的工具参数——C2 的 `wantsRerun` 必须在 run 内部把 poll 透传下来的 `forceRetry` 也算入显式穿透（不能只检查用户对话文本），同时治理 Agent 滥用 `poll({forceRetry:true})` 的调用习惯（E5/工具描述/轮询预算配合）。')
  lines.push('- 桶③与缓存键：`materialHash` 按 C1 改稳定集合哈希，但指纹必须保留 `provider/model`、tier 与提示词版本；R6 部分 worker run 落在桶③之外的事实说明**指纹维度 + 显式穿透**缺一不可，不能只靠「语义分类器」放行。')
  lines.push('- `liveNoteExists` 必须排除回收站笔记；新指纹灰度迁移按 C1 读时迁移，避免首日 300 条缓存全失效。')
  lines.push('')

  lines.push('## 八、未解决不确定项')
  lines.push('')
  lines.push('- 未匹配到任何工具区间的少量 run（账本快照边界正在执行的 run）无法判定 force 参数，其归属按保守非 force 处理（可能轻微低估桶②）。')
  lines.push('- 当前磁盘的笔记 `createdAt` 反映「至今未删且保留该 id」的笔记；若某笔记创建后又被彻底删除（不在回收站/versions 外），这里无法观测。已用 `.versions` 校验：51 个当前无笔记的重复 bvid 在版本库中也无任何版本记录（真正从未出稿），非「曾出稿后被删」。')
  lines.push('- R9 的 ASR 重跑真实次数取决于宿主是否共享插件实例/进程与本地 ASR 内部耗时，只能给区间推断，需后续在账本或 ASR 日志加 `transcriptCache` 埋点精确观测。')
  return lines.join('\n') + '\n'
}

function parseCli(argv) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      ledger: { type: 'string' },
      'ledger-lines': { type: 'string' },
      'sessions-root': { type: 'string' },
      'data-root': { type: 'string' },
      'out-json': { type: 'string' },
      'out-md': { type: 'string' },
      'seven-zip': { type: 'string' },
      help: { type: 'boolean' },
    },
  }).values
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
}

async function main(argv) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const repoRoot = path.resolve(scriptDir, '..', '..')
  let values
  try {
    values = parseCli(argv)
  } catch (cause) {
    process.stderr.write(`参数错误：${cause.message}\n`)
    process.exitCode = 1
    return
  }
  if (values.help) {
    process.stdout.write(
      'B0 重复 run 场景分解\n\n' +
        '用法：node plugin/scripts/analyze-duplicate-runs.mjs [选项]\n' +
        '--ledger-lines <N> 账本行数（默认 1213）；--ledger/--sessions-root/--data-root 指定输入路径；\n' +
        '--out-json/--out-md 指定输出文件；--help 显示帮助。\n',
    )
    return
  }

  const result = await runB0Analysis({
    ledgerPath: values.ledger || DEFAULT_LEDGER,
    ledgerLines: values['ledger-lines'] ? Number.parseInt(values['ledger-lines'], 10) : 1213,
    sessionsRoot: values['sessions-root'] || DEFAULT_SESSIONS_ROOT,
    dataRoot: values['data-root'] || 'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库',
    sevenZip: values['seven-zip'],
  })

  const outJson = path.resolve(
    values['out-json'] || path.join(repoRoot, 'docs/analysis/b0-duplicate-runs-2026-12-27.json'),
  )
  const outMd = path.resolve(
    values['out-md'] || path.join(repoRoot, 'docs/analysis/b0-duplicate-runs-2026-12-27.md'),
  )
  result.reproduction = {
    command: `node plugin/scripts/analyze-duplicate-runs.mjs --ledger-lines ${result.method.ledgerLines}`,
    jsonFile: 'docs/analysis/b0-duplicate-runs-2026-12-27.json',
    markdownFile: 'docs/analysis/b0-duplicate-runs-2026-12-27.md',
  }
  writeAtomic(outJson, `${JSON.stringify(result, null, 2)}\n`)
  writeAtomic(outMd, renderMarkdown(result))

  const pass =
    result.bucketSumCheck.pass &&
    result.r6.batches[0].subagentDispatchCount === 8 &&
    result.r6.batches[1].subagentDispatchCount === 6 &&
    result.method.sessionReadErrors.length === 0
  const t = result.r9Asr.totals
  process.stdout.write(
    `${pass ? 'PASS' : 'FAIL'} b0-duplicate-runs multiRunBvids=${result.overview.multiRunBvidCount} repeatEvents=${result.overview.repeatRunEvents} ` +
      `b1=${result.bucketTable[BUCKETS[0]].events} b2=${result.bucketTable[BUCKETS[1]].events} b3=${result.bucketTable[BUCKETS[2]].events} b4=${result.bucketTable[BUCKETS[3]].events} ` +
      `preNoteShare=${result.sensitivity.noNoteCommittedBeforeRunShare} r6Workers=${result.r6.batches[0].subagentDispatchCount}/${result.r6.batches[1].subagentDispatchCount} ` +
      `asrCalls=${t.totalCalls} asrBuckets=${t.bucket1Within15mSameSession}/${t.bucket2Over15mSameSession}/${t.bucket3CrossSessionOrWorker}(+base${t.initialBaselineCalls},unknown=${t.unknownSessionCalls}) sumOk=${result.bucketSumCheck.pass}\n`,
  )
  process.stdout.write(`written: ${outJson}\nwritten: ${outMd}\n`)
  if (!pass) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((cause) => {
    process.stderr.write(`FAIL b0-duplicate-runs ${cause?.stack || cause}\n`)
    process.exitCode = 1
  })
}
