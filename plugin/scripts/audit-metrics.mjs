/**
 * A7 度量口径固化脚本：从知库相关 DSH 会话日志与插件模型调用账本计算审计指标。
 *
 * 默认口径与 docs/analysis/token-speed-optimization-2026-12-27.md「二、成本结构与口径定义」
 * 及「九、复现口径」一致：
 * - 会话发现：sessionsRoot 下一级目录名包含 `zhiku`（不区分大小写）的工作区目录，其下所有
 *   含 session.v4.jsonl.zstd（或无压缩时 session.v4.jsonl）的子目录。实测恰好 49 个会话文件
 *   （含 18 个主会话 + 31 个 worker 会话目录名本身不含 session- 前缀也不含 zhiku，但父工作区目录含 zhiku；
 *   subagent/catalog 的 31 个 childId 与其中 31 个 worker 目录一一对应）。
 * - time 单位：真实数据为 epoch 毫秒；normalizeTimeMs 兼容 epoch 秒（>=1e9 且 <1e11）与 ISO 字符串。
 * - 计费步：带 data.usage 的 assistant/message；totalTokens 取 data.usage.totalTokens。
 * - 上下文工具返回：tool/result 的 data.message.content[].text 的 UTF-8 字节。
 * - 阻塞时长：同一 subCallId 的 tool/ptc-dispatch-start 与 tool/ptc-dispatch 的 time 差（秒）。
 * - step 时长：同一 session 内 step/end.time - 对应 step/start.time 之和（仅累计 cutoff 内闭合的 step）。
 *
 * 纯函数 summarizeEvents / computeAuditMetrics 不读写磁盘，可直接被 node --test 喂数组断言。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import readline from 'node:readline'
import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const DEFAULT_SEVEN_ZIP = 'C:/Program Files/7-Zip/7z.exe'
export const DEFAULT_SESSIONS_ROOT = 'C:/Users/78221/.dsh/sessions'
export const DEFAULT_LEDGER =
  'C:/Users/78221/.dsh/plugin-data/dsh-zhiku/知库/B站笔记/local/model-calls.ndjson'

// 宿主真实 spill 文案为「(Omitted N bytes. Full formatted result stored at: <path>. Use read with ...)」，
// 路径后紧跟「. Use read」而非右括号；因此同时兼容「紧接右括号」与「. Use read」两种收尾。
export const SPILL_PATTERN =
  /\(Omitted (\d+) bytes\. Full formatted result stored at:\s*([^\s)]+?)(?:\. Use read|\))/g

const REPORT_BASELINE = Object.freeze({
  sessionCount: 49,
  billingSteps: 2329,
  totalTokens: 394449567,
  cacheReadTokens: 387381340,
  inputTokens: 5165584,
  outputTokens: 1902643,
  toolResultCount: 2309,
  toolResultBytes: 6418985,
  ptcDispatchCount: 3857,
  ptcDispatchBytes: 76015656,
  spillOccurrences: 512,
  spillOmittedBytes: 235851337,
  runCount: 640,
  runMeanSec: 275.9,
  pollCount: 126,
  pollMeanSec: 581.5,
  waitAgentCount: 214,
  waitAgentMeanSec: 112.2,
  ledgerCalls: 1213,
  ledgerTokens: 30216126,
  ledgerHours: 41.69,
})

/** 归一化 time 为毫秒：支持 epoch ms、epoch 秒（>=1e9 且 <1e11）与 ISO 字符串。 */
export function normalizeTimeMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return normalizeTimeMs(Number(trimmed))
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 1e9 && value < 1e11) return value * 1000
    return value
  }
  if (value instanceof Date) return value.getTime()
  return null
}

export function parseCutoff(value) {
  if (value === undefined || value === null || value === '') return Infinity
  if (typeof value === 'number' && Number.isFinite(value)) return normalizeTimeMs(value) ?? Infinity
  const str = String(value).trim()
  if (/^\d+(?:\.\d+)?$/.test(str)) return normalizeTimeMs(Number(str)) ?? Infinity
  const ms = Date.parse(str)
  return Number.isFinite(ms) ? ms : Infinity
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('')
}

function contentTextList(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.map((part) => (part && typeof part.text === 'string' ? part.text : ''))
}

export function median(values) {
  return percentile(values, 0.5)
}

export function percentile(values, ratio) {
  if (!values || values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * ratio
  const lower = Math.floor(pos)
  const upper = Math.ceil(pos)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower)
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function durationSummary(seconds) {
  return {
    count: seconds.length,
    totalHours: round(seconds.reduce((sum, s) => sum + s, 0) / 3600, 4),
    meanSec: round(seconds.length ? seconds.reduce((sum, s) => sum + s, 0) / seconds.length : 0, 1),
    p95Sec: round(percentile(seconds, 0.95), 1),
    maxSec: round(seconds.length ? Math.max(...seconds) : 0, 1),
  }
}

function topFrequencies(values, limit = 5) {
  const counts = new Map()
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1)
  return [...counts.entries()]
    .map(([bytes, count]) => ({ bytes, count }))
    .sort((a, b) => b.count - a.count || b.bytes - a.bytes)
    .slice(0, limit)
}

function bucketToolName(name) {
  if (name === 'bili_notes.run') return 'run'
  if (name === 'bili_notes.poll') return 'poll'
  if (name === 'wait_agent') return 'wait_agent'
  return 'other'
}

function collectSpillFromText(text, target) {
  if (!text || !text.includes('Omitted ')) return
  target.regex.lastIndex = 0
  for (const match of text.matchAll(target.regex)) {
    target.occurrences += 1
    target.omittedBytes += Number(match[1]) || 0
    if (match[2]) target.paths.add(match[2])
  }
}

function createSessionAccumulator() {
  return {
    billingSteps: 0,
    assistantMessages: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    toolResultBytesList: [],
    toolResultCount: 0,
    toolResultBytes: 0,
    over10kCount: 0,
    over10kBytes: 0,
    overSpillCount: 0,
    overSpillBytes: 0,
    ptcDispatchCount: 0,
    ptcDispatchBytes: 0,
    spillToolResult: { occurrences: 0, omittedBytes: 0, paths: new Set(), regex: SPILL_PATTERN },
    spillPtcDispatch: { occurrences: 0, omittedBytes: 0, paths: new Set(), regex: SPILL_PATTERN },
    starts: new Map(),
    dispatchSeconds: { run: [], poll: [], wait_agent: [], other: [] },
    allDispatchSeconds: [],
    stepDurationMs: 0,
    stepCount: 0,
    openStepStart: null,
    prevAssistantTime: null,
    zeroCacheIntervals: [],
    zeroCacheInputTokens: 0,
    zeroCacheCount: 0,
    posCacheIntervals: [],
    allIntervals: [],
    intervalOver300sCount: 0,
    zeroCacheIntervalOver300sCount: 0,
    sysTextBytes: [],
    sysJoinedBytes: [],
    sysJsonBytes: [],
    sysCount: 0,
    headerToolsBytes: [],
    headerCount: 0,
    badLines: 0,
  }
}

function accumulateEvent(acc, event) {
  const type = event?.type
  const data = event?.data || {}
  const t = normalizeTimeMs(event?.time)

  if (type === 'assistant/message') {
    acc.assistantMessages += 1
    const usage = data.usage
    if (usage && typeof usage === 'object') {
      acc.billingSteps += 1
      acc.totalTokens += Number(usage.totalTokens) || 0
      acc.cacheReadTokens += Number(usage.cacheReadTokens) || 0
      acc.inputTokens += Number(usage.inputTokens) || 0
      acc.outputTokens += Number(usage.outputTokens) || 0
      if (acc.prevAssistantTime !== null && t !== null) {
        const dtSec = (t - acc.prevAssistantTime) / 1000
        acc.allIntervals.push(dtSec)
        if (dtSec > 300) acc.intervalOver300sCount += 1
        if ((Number(usage.cacheReadTokens) || 0) === 0) {
          acc.zeroCacheCount += 1
          acc.zeroCacheInputTokens += Number(usage.inputTokens) || 0
          acc.zeroCacheIntervals.push(dtSec)
          if (dtSec > 300) acc.zeroCacheIntervalOver300sCount += 1
        } else {
          acc.posCacheIntervals.push(dtSec)
        }
      } else if ((Number(usage?.cacheReadTokens) || 0) === 0) {
        acc.zeroCacheCount += 1
        acc.zeroCacheInputTokens += Number(usage.inputTokens) || 0
      }
      if (t !== null) acc.prevAssistantTime = t
    } else if ((Number(usage?.cacheReadTokens) || 0) === 0 && usage) {
      acc.zeroCacheCount += 1
    }
  }

  if (type === 'tool/result') {
    const texts = contentTextList(data.message?.content)
    const bytes = texts.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0)
    const charLength = texts.reduce((sum, s) => sum + s.length, 0)
    acc.toolResultCount += 1
    acc.toolResultBytes += bytes
    acc.toolResultBytesList.push(bytes)
    if (bytes > 10000) {
      acc.over10kCount += 1
      acc.over10kBytes += bytes
    }
    if (charLength > 24847) {
      acc.overSpillCount += 1
      acc.overSpillBytes += bytes
    }
    for (const s of texts) collectSpillFromText(s, acc.spillToolResult)
  }

  if (type === 'tool/ptc-dispatch') {
    const texts = contentTextList(data.content)
    acc.ptcDispatchCount += 1
    acc.ptcDispatchBytes += texts.reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0)
    for (const s of texts) collectSpillFromText(s, acc.spillPtcDispatch)
  }

  if (type === 'tool/ptc-dispatch-start' && data.subCallId && t !== null) {
    acc.starts.set(data.subCallId, { time: t, name: data.name || 'unknown' })
  }

  if (type === 'tool/ptc-dispatch' && data.subCallId && t !== null) {
    const start = acc.starts.get(data.subCallId)
    if (start && t >= start.time) {
      const sec = (t - start.time) / 1000
      const name = data.name || start.name
      acc.dispatchSeconds[bucketToolName(name)].push(sec)
      acc.allDispatchSeconds.push(sec)
      acc.starts.delete(data.subCallId)
    }
  }

  if (type === 'step/start' && t !== null) {
    acc.openStepStart = t
  }
  if (type === 'step/end' && t !== null && acc.openStepStart !== null) {
    if (t >= acc.openStepStart) {
      acc.stepDurationMs += t - acc.openStepStart
      acc.stepCount += 1
    }
    acc.openStepStart = null
  }

  if (type === 'system/message') {
    acc.sysCount += 1
    const content = data.message?.content
    const textBytes = contentTextList(content).reduce(
      (sum, s) => sum + Buffer.byteLength(s, 'utf8'),
      0,
    )
    const jsonBytes = data.message ? Buffer.byteLength(JSON.stringify(data.message), 'utf8') : 0
    acc.sysTextBytes.push(textBytes)
    const joined = Array.isArray(content)
      ? content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n')
      : typeof content === 'string'
        ? content
        : ''
    acc.sysJoinedBytes.push(Buffer.byteLength(joined, 'utf8'))
    acc.sysJsonBytes.push(jsonBytes)
  }

  if (type === 'request/header') {
    const tools = data.header?.tools ?? data.tools
    if (Array.isArray(tools) || (tools && typeof tools === 'object')) {
      acc.headerCount += 1
      acc.headerToolsBytes.push(Buffer.byteLength(JSON.stringify(tools), 'utf8'))
    }
  }
}

function mergeAccumulators(accs) {
  const out = createSessionAccumulator()
  out.starts = new Map()
  for (const acc of accs) {
    for (const key of [
      'billingSteps',
      'assistantMessages',
      'totalTokens',
      'cacheReadTokens',
      'inputTokens',
      'outputTokens',
      'toolResultCount',
      'toolResultBytes',
      'over10kCount',
      'over10kBytes',
      'overSpillCount',
      'overSpillBytes',
      'ptcDispatchCount',
      'ptcDispatchBytes',
      'stepDurationMs',
      'stepCount',
      'zeroCacheInputTokens',
      'zeroCacheCount',
      'intervalOver300sCount',
      'zeroCacheIntervalOver300sCount',
      'sysCount',
      'headerCount',
    ]) {
      out[key] += acc[key]
    }
    for (const key of [
      'toolResultBytesList',
      'allDispatchSeconds',
      'zeroCacheIntervals',
      'posCacheIntervals',
      'allIntervals',
      'sysTextBytes',
      'sysJoinedBytes',
      'sysJsonBytes',
      'headerToolsBytes',
    ]) {
      out[key].push(...acc[key])
    }
    for (const bucket of ['run', 'poll', 'wait_agent', 'other']) {
      out.dispatchSeconds[bucket].push(...acc.dispatchSeconds[bucket])
    }
    for (const [field, src] of [
      ['spillToolResult', acc.spillToolResult],
      ['spillPtcDispatch', acc.spillPtcDispatch],
    ]) {
      out[field].occurrences += src.occurrences
      out[field].omittedBytes += src.omittedBytes
      for (const p of src.paths) out[field].paths.add(p)
    }
  }
  return out
}

function buildSessionSections(merged, sessionCount) {
  const allDispatch = durationSummary(merged.allDispatchSeconds)
  const run = durationSummary(merged.dispatchSeconds.run)
  const poll = durationSummary(merged.dispatchSeconds.poll)
  const waitAgent = durationSummary(merged.dispatchSeconds.wait_agent)
  const other = durationSummary(merged.dispatchSeconds.other)
  const stepHours = merged.stepDurationMs / 3600000
  const blockingMainHours = run.totalHours + poll.totalHours + waitAgent.totalHours

  const inToolResult = {
    occurrences: merged.spillToolResult.occurrences,
    omittedBytes: merged.spillToolResult.omittedBytes,
  }
  const inPtcDispatch = {
    occurrences: merged.spillPtcDispatch.occurrences,
    omittedBytes: merged.spillPtcDispatch.omittedBytes,
  }
  const allPaths = new Set([
    ...merged.spillToolResult.paths,
    ...merged.spillPtcDispatch.paths,
  ])

  return {
    sessionCount,
    overview: {
      sessionCount,
      billingSteps: merged.billingSteps,
      assistantMessages: merged.assistantMessages,
      totalTokens: merged.totalTokens,
      cacheReadTokens: merged.cacheReadTokens,
      inputTokens: merged.inputTokens,
      outputTokens: merged.outputTokens,
      avgTokensPerBillingStep: round(
        merged.billingSteps ? merged.totalTokens / merged.billingSteps : 0,
        1,
      ),
      cacheReadShare: round(merged.totalTokens ? merged.cacheReadTokens / merged.totalTokens : 0, 6),
    },
    contextToolResults: {
      count: merged.toolResultCount,
      bytes: merged.toolResultBytes,
      medianBytes: median(merged.toolResultBytesList),
      p90Bytes: Math.round(percentile(merged.toolResultBytesList, 0.9)),
      p99Bytes: Math.round(percentile(merged.toolResultBytesList, 0.99)),
      over10kCount: merged.over10kCount,
      over10kBytes: merged.over10kBytes,
      overSpillCount: merged.overSpillCount,
      overSpillBytes: merged.overSpillBytes,
      spillThresholdChars: 24847,
    },
    ptcDispatch: {
      count: merged.ptcDispatchCount,
      bytes: merged.ptcDispatchBytes,
      note: '沙箱内子调用日志，非进入上下文的字节（与 tool/result 区分）',
    },
    spill: {
      inToolResult,
      inPtcDispatch,
      allMatched: {
        occurrences: inToolResult.occurrences + inPtcDispatch.occurrences,
        omittedBytes: inToolResult.omittedBytes + inPtcDispatch.omittedBytes,
      },
      uniqueReferencedPaths: allPaths.size,
      note: 'allMatched 为 tool/result 与 tool/ptc-dispatch 合计（报告 512 处 / 235,851,337 B 对应合计口径）',
    },
    blocking: {
      run,
      poll,
      wait_agent: waitAgent,
      other,
      allPtcDispatch: allDispatch,
      stepDurationHours: round(stepHours, 4),
      stepDurationDefinition: '各会话内 cutoff 之前闭合的 step/end.time - step/start.time 之和',
      mainThreeTotalHours: round(blockingMainHours, 4),
      mainThreeShareOfStepDuration: round(stepHours ? blockingMainHours / stepHours : 0, 4),
    },
    cache: {
      cacheReadZeroSteps: merged.zeroCacheCount,
      cacheReadZeroInputTokens: merged.zeroCacheInputTokens,
      cacheReadZeroIntervalsCount: merged.zeroCacheIntervals.length,
      cacheReadZeroIntervalSec: {
        median: round(median(merged.zeroCacheIntervals), 1),
        p90: round(percentile(merged.zeroCacheIntervals, 0.9), 1),
        min: round(merged.zeroCacheIntervals.length ? Math.min(...merged.zeroCacheIntervals) : 0, 1),
        max: round(merged.zeroCacheIntervals.length ? Math.max(...merged.zeroCacheIntervals) : 0, 1),
      },
      cacheReadPositiveIntervalSec: {
        count: merged.posCacheIntervals.length,
        median: round(median(merged.posCacheIntervals), 1),
        max: round(
          merged.posCacheIntervals.length ? Math.max(...merged.posCacheIntervals) : 0,
          1,
        ),
      },
      intervalOver300sCount: merged.intervalOver300sCount,
      zeroCacheIntervalOver300sCount: merged.zeroCacheIntervalOver300sCount,
      intervalDefinition: '同一会话内相邻两条带 usage 的 assistant/message 的 time 差（秒）',
    },
    staticContext: {
      systemMessageCount: merged.sysCount,
      bytesMedian: median(merged.sysTextBytes),
      bytesP90: Math.round(percentile(merged.sysTextBytes, 0.9)),
      topByteSizes: topFrequencies(merged.sysTextBytes, 5),
      joinedTextBytesMedian: median(merged.sysJoinedBytes),
      joinedTextTopByteSizes: topFrequencies(merged.sysJoinedBytes, 5),
      messageJsonBytesMedian: median(merged.sysJsonBytes),
      messageJsonTopByteSizes: topFrequencies(merged.sysJsonBytes, 5),
      requestHeaderCount: merged.headerCount,
      requestHeaderToolsBytesMedian: median(merged.headerToolsBytes),
      requestHeaderToolsBytesMin: merged.headerToolsBytes.length
        ? Math.min(...merged.headerToolsBytes)
        : 0,
      requestHeaderToolsBytesMax: merged.headerToolsBytes.length
        ? Math.max(...merged.headerToolsBytes)
        : 0,
      requestHeaderToolsTopByteSizes: topFrequencies(merged.headerToolsBytes, 3),
      bytesDefinition: 'system/message 的 content[].text UTF-8 字节合计；另附 JSON.stringify(data.message) 口径',
    },
  }
}

export function summarizeLedger(rows = []) {
  let totalTokens = 0
  let totalDurationMs = 0
  const bvids = new Set()
  const runIds = new Set()
  const byStage = {}
  const attempt2All = { count: 0, tokens: 0, hours: 0 }
  const attempt2Synthesis = { count: 0, tokens: 0, hours: 0 }
  const synthesisOkTokens = []

  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue
    const usage = row.usage || {}
    const tokens =
      Number(usage.totalTokens) ||
      Number(row.tokens) ||
      (Number(usage.inputTokens) || 0) +
        (Number(usage.outputTokens) || 0) +
        (Number(usage.cacheReadTokens) || 0)
    const durationMs = Number(row.durationMs ?? row.elapsedMs) || 0
    totalTokens += tokens
    totalDurationMs += durationMs
    if (row.bvid) bvids.add(row.bvid)
    if (row.runId) runIds.add(row.runId)

    const stage = row.stage || 'unknown'
    if (!byStage[stage]) byStage[stage] = { ok: 0, fail: 0, hours: 0, tokens: 0 }
    if (row.ok === true) byStage[stage].ok += 1
    else byStage[stage].fail += 1
    byStage[stage].hours += durationMs / 3600000
    byStage[stage].tokens += tokens

    if ((Number(row.attempt) || 1) >= 2 && row.ok === true) {
      attempt2All.count += 1
      attempt2All.tokens += tokens
      attempt2All.hours += durationMs / 3600000
      if (stage === 'synthesis') {
        attempt2Synthesis.count += 1
        attempt2Synthesis.tokens += tokens
        attempt2Synthesis.hours += durationMs / 3600000
      }
    }
    if (stage === 'synthesis' && row.ok === true) synthesisOkTokens.push(tokens)
  }

  for (const stage of Object.values(byStage)) stage.hours = round(stage.hours, 4)
  for (const obj of [attempt2All, attempt2Synthesis]) obj.hours = round(obj.hours, 4)
  synthesisOkTokens.sort((a, b) => a - b)

  return {
    calls: rows.length,
    uniqueBvids: bvids.size,
    uniqueRunIds: runIds.size,
    totalTokens,
    totalHours: round(totalDurationMs / 3600000, 4),
    byStage,
    attempt2PlusSuccess: attempt2All,
    synthesisAttempt2PlusSuccess: attempt2Synthesis,
    synthesisMedianTokens: median(synthesisOkTokens),
    synthesisMaxTokens: synthesisOkTokens.length ? synthesisOkTokens[synthesisOkTokens.length - 1] : 0,
  }
}

/**
 * 纯聚合入口：sessions 为「事件数组的数组」（或 { events: [...] } 数组），ledgerRows 为账本对象数组。
 * 不访问文件系统。options.cutoffMs 仅接受 epoch ms（Infinity 表示不过滤）。
 */
export function computeAuditMetrics(sessions, ledgerRows = [], options = {}) {
  const cutoffMs = options.cutoffMs === undefined ? Infinity : options.cutoffMs
  const accs = []
  let sessionCount = 0
  for (const entry of sessions || []) {
    const rawEvents = Array.isArray(entry) ? entry : entry?.events || []
    const filtered = []
    for (const event of rawEvents) {
      const t = normalizeTimeMs(event?.time)
      if (cutoffMs !== Infinity && (t === null || t > cutoffMs)) continue
      filtered.push({ ...event, time: t })
    }
    filtered.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    if (filtered.length === 0 && cutoffMs !== Infinity) continue
    if (rawEvents.length === 0) continue
    sessionCount += 1
    const acc = createSessionAccumulator()
    for (const event of filtered) accumulateEvent(acc, event)
    accs.push(acc)
  }

  const merged = mergeAccumulators(accs)
  const sections = buildSessionSections(merged, sessionCount)
  const ledger = summarizeLedger(ledgerRows)
  const comparisonFields = {
    sessionCount: [REPORT_BASELINE.sessionCount, sections.overview.sessionCount],
    billingSteps: [REPORT_BASELINE.billingSteps, sections.overview.billingSteps],
    totalTokens: [REPORT_BASELINE.totalTokens, sections.overview.totalTokens],
    cacheReadTokens: [REPORT_BASELINE.cacheReadTokens, sections.overview.cacheReadTokens],
    inputTokens: [REPORT_BASELINE.inputTokens, sections.overview.inputTokens],
    outputTokens: [REPORT_BASELINE.outputTokens, sections.overview.outputTokens],
    toolResultCount: [REPORT_BASELINE.toolResultCount, sections.contextToolResults.count],
    toolResultBytes: [REPORT_BASELINE.toolResultBytes, sections.contextToolResults.bytes],
    ptcDispatchCount: [REPORT_BASELINE.ptcDispatchCount, sections.ptcDispatch.count],
    ptcDispatchBytes: [REPORT_BASELINE.ptcDispatchBytes, sections.ptcDispatch.bytes],
    spillOccurrences: [REPORT_BASELINE.spillOccurrences, sections.spill.allMatched.occurrences],
    spillOmittedBytes: [REPORT_BASELINE.spillOmittedBytes, sections.spill.allMatched.omittedBytes],
    runCount: [REPORT_BASELINE.runCount, sections.blocking.run.count],
    runMeanSec: [REPORT_BASELINE.runMeanSec, sections.blocking.run.meanSec],
    pollCount: [REPORT_BASELINE.pollCount, sections.blocking.poll.count],
    pollMeanSec: [REPORT_BASELINE.pollMeanSec, sections.blocking.poll.meanSec],
    waitAgentCount: [REPORT_BASELINE.waitAgentCount, sections.blocking.wait_agent.count],
    waitAgentMeanSec: [REPORT_BASELINE.waitAgentMeanSec, sections.blocking.wait_agent.meanSec],
    ledgerCalls: [REPORT_BASELINE.ledgerCalls, ledger.calls],
    ledgerTokens: [REPORT_BASELINE.ledgerTokens, ledger.totalTokens],
  }
  const baselineComparison = {}
  for (const [key, [expected, actual]] of Object.entries(comparisonFields)) {
    baselineComparison[key] = { expected, actual, diff: round(actual - expected, 4) }
  }

  return {
    cutoff: Number.isFinite(cutoffMs) ? new Date(cutoffMs).toISOString() : null,
    cutoffMs: Number.isFinite(cutoffMs) ? cutoffMs : null,
    ...sections,
    ledger,
    baselineComparison,
  }
}

export function summarizeEvents(events, options = {}) {
  return computeAuditMetrics([events], options.ledgerRows || [], options)
}

/** 发现一级目录名含 zhiku 的工作区下的全部会话文件（有 zstd 优先 zstd，否则未压缩 jsonl）。 */
export function discoverSessionFiles(sessionsRoot = DEFAULT_SESSIONS_ROOT) {
  const found = []
  const topEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true })
  for (const top of topEntries) {
    if (!top.isDirectory() || !top.name.toLowerCase().includes('zhiku')) continue
    const workspaceDir = path.join(sessionsRoot, top.name)
    for (const child of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!child.isDirectory()) continue
      const childDir = path.join(workspaceDir, child.name)
      const zstdFile = path.join(childDir, 'session.v4.jsonl.zstd')
      const plainFile = path.join(childDir, 'session.v4.jsonl')
      if (fs.existsSync(zstdFile)) found.push(zstdFile)
      else if (fs.existsSync(plainFile)) found.push(plainFile)
    }
  }
  return found.sort((a, b) => a.localeCompare(b))
}

/** 流式读取单个会话文件（.zstd 用 7z x -so，.jsonl 直接 createReadStream），返回事件与错误信息。 */
export function readSessionFile(file, { sevenZip = DEFAULT_SEVEN_ZIP, timeoutMs = 180000 } = {}) {
  return new Promise((resolve) => {
    const events = []
    let badLines = 0
    let stderrTail = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const rlSource = file.endsWith('.zstd')
      ? spawn(sevenZip, ['x', '-so', file], { stdio: ['ignore', 'pipe', 'pipe'] })
      : null
    const input = rlSource ? rlSource.stdout : createReadStream(file, { encoding: 'utf8' })
    const child = rlSource

    const timer = setTimeout(() => {
      if (child && !child.killed) child.kill('SIGKILL')
      finish({ file, events, badLines, error: `timeout after ${timeoutMs}ms` })
    }, timeoutMs)

    if (child) {
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000)
      })
      child.on('error', (err) => {
        finish({ file, events, badLines, error: `spawn error: ${err.message}` })
      })
    }
    input.on('error', (err) => {
      finish({ file, events, badLines, error: `stream error: ${err.message}` })
    })

    const rl = readline.createInterface({ input, crlfDelay: Infinity })
    const done = new Promise((res) => {
      rl.on('line', (line) => {
        if (!line || !line.trim()) return
        try {
          events.push(JSON.parse(line))
        } catch {
          badLines += 1
        }
      })
      rl.on('close', res)
    })

    done.then(async () => {
      if (child) {
        const code = await new Promise((res) => {
          if (child.exitCode !== null || child.signalCode !== null) res(child.exitCode ?? child.signalCode)
          else child.once('close', (c) => res(c ?? child.signalCode ?? 0))
        })
        if (code !== 0 && code !== null) {
          finish({
            file,
            events,
            badLines,
            error: `7z exit code ${code}: ${stderrTail.trim().slice(-300)}`,
          })
          return
        }
      }
      finish({ file, events, badLines, error: null })
    })
  })
}

/** 简易并发池。 */
export async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

export function collectLiveTempSpill(tempDir = process.env.TEMP || os.tmpdir()) {
  const result = { liveTempSnapshot: true, tempDir, dirs: 0, files: 0, bytes: 0, error: null }
  try {
    const spillDirs = fs
      .readdirSync(tempDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('dsh-spill-'))
    for (const dir of spillDirs) {
      result.dirs += 1
      const stack = [path.join(tempDir, dir.name)]
      while (stack.length) {
        const current = stack.pop()
        let children = []
        try {
          children = fs.readdirSync(current, { withFileTypes: true })
        } catch {
          continue
        }
        for (const child of children) {
          const full = path.join(current, child.name)
          if (child.isDirectory()) stack.push(full)
          else if (child.isFile()) {
            try {
              result.files += 1
              result.bytes += fs.statSync(full).size
            } catch {
              // 临时文件可能正被宿主清理，忽略瞬时 ENOENT
            }
          }
        }
      }
    }
  } catch (cause) {
    result.error = cause instanceof Error ? cause.message : String(cause)
  }
  return result
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export function readLedgerRows(ledgerPath, { ledgerLines, cutoffMs = Infinity } = {}) {
  const raw = fs.readFileSync(ledgerPath, 'utf8')
  let lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (Number.isInteger(ledgerLines) && ledgerLines >= 0) lines = lines.slice(0, ledgerLines)
  const rows = []
  let badLines = 0
  for (const line of lines) {
    try {
      rows.push(JSON.parse(line))
    } catch {
      badLines += 1
    }
  }
  const filtered =
    Number.isInteger(ledgerLines) || cutoffMs === Infinity
      ? rows
      : rows.filter((row) => {
          const ms = row.at ? Date.parse(row.at) : NaN
          return Number.isFinite(ms) && ms <= cutoffMs
        })
  return { rows: filtered, badLines, rawLineCount: lines.length }
}

function parseCliArgs(argv) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      'sessions-root': { type: 'string' },
      ledger: { type: 'string' },
      cutoff: { type: 'string' },
      'ledger-lines': { type: 'string' },
      out: { type: 'string' },
      concurrency: { type: 'string' },
      'seven-zip': { type: 'string' },
      help: { type: 'boolean' },
    },
  }).values
}

function printHelp() {
  process.stdout.write(`A7 审计度量脚本（知库会话 + 插件模型账本）

用法：
  node plugin/scripts/audit-metrics.mjs [选项]

选项（支持 --key value 与 --key=value）：
  --sessions-root <dir>   会话根目录（默认 ${DEFAULT_SESSIONS_ROOT}）
  --ledger <path>         model-calls.ndjson 路径（默认生产账本，只读）
  --cutoff <ISO|epochMs>  只统计 cutoff 前已开始会话中 time <= cutoff 的事件；账本未指定行数时按 at <= cutoff 过滤
  --ledger-lines <N>      只取账本前 N 行（复现 22:12 账本快照用 1213）
  --out <file>            将完整指标 JSON 原子写入该文件（不在 stdout 重复打印全量 JSON）
  --concurrency <N>       会话解压并发池大小（默认 4）
  --seven-zip <path>      7z.exe 路径（默认 ${DEFAULT_SEVEN_ZIP}）
  --help                  打印本帮助

基线复现命令（2026-12-27 22:12 快照）：
  node plugin/scripts/audit-metrics.mjs --cutoff 2026-12-27T14:12:00.000Z --ledger-lines 1213 --out docs/analysis/audit-metrics-baseline-2026-12-27.json
`)
}

async function main(argv) {
  let values
  try {
    values = parseCliArgs(argv)
  } catch (cause) {
    process.stderr.write(`参数错误：${cause.message}\n`)
    printHelp()
    process.exitCode = 1
    return
  }
  if (values.help) {
    printHelp()
    return
  }

  const sessionsRoot = values['sessions-root'] || DEFAULT_SESSIONS_ROOT
  const ledgerPath = values.ledger || DEFAULT_LEDGER
  const cutoffMs = parseCutoff(values.cutoff)
  const ledgerLines =
    values['ledger-lines'] !== undefined ? Number.parseInt(values['ledger-lines'], 10) : undefined
  if (ledgerLines !== undefined && (!Number.isInteger(ledgerLines) || ledgerLines < 0)) {
    process.stderr.write(`无效的 --ledger-lines：${values['ledger-lines']}\n`)
    process.exitCode = 1
    return
  }
  const concurrency = Math.max(1, Number.parseInt(values.concurrency || '4', 10) || 4)
  const sevenZip = values['seven-zip'] || DEFAULT_SEVEN_ZIP

  const errors = []
  let files = []
  try {
    files = discoverSessionFiles(sessionsRoot)
  } catch (cause) {
    errors.push(`会话目录扫描失败：${cause.message}`)
  }

  const readResults = await mapPool(files, concurrency, (file) =>
    readSessionFile(file, { sevenZip }),
  )
  const sessions = []
  const sessionFileList = []
  for (const result of readResults) {
    if (result.error) errors.push(`${result.file}: ${result.error}`)
    sessions.push({ file: result.file, events: result.events })
    sessionFileList.push({
      file: result.file,
      sessionDir: path.basename(path.dirname(result.file)),
      bytes: fs.existsSync(result.file) ? fs.statSync(result.file).size : 0,
      sha256: fs.existsSync(result.file) ? sha256File(result.file) : null,
      rawEventCount: result.events.length,
      badLines: result.badLines,
    })
  }
  const badLinesTotal = sessionFileList.reduce((sum, s) => sum + s.badLines, 0)

  let ledgerRows = []
  let ledgerBadLines = 0
  try {
    const loaded = readLedgerRows(ledgerPath, { ledgerLines, cutoffMs })
    ledgerRows = loaded.rows
    ledgerBadLines = loaded.badLines
  } catch (cause) {
    errors.push(`账本读取失败 ${ledgerPath}：${cause.message}`)
  }

  const metrics = computeAuditMetrics(sessions, ledgerRows, { cutoffMs })
  metrics.matchedSessionFiles = sessionFileList.length
  metrics.matchedSessionFileList = sessionFileList
  metrics.ledgerBadLines = ledgerBadLines
  metrics.spill.liveTempSnapshot = collectLiveTempSpill()
  metrics.spill.referencedFilesOnDisk = (() => {
    const paths = new Set()
    for (const session of sessions) {
      for (const event of session.events || []) {
        const t = normalizeTimeMs(event?.time)
        if (cutoffMs !== Infinity && (t === null || t > cutoffMs)) continue
        const texts =
          event.type === 'tool/result'
            ? contentTextList(event.data?.message?.content)
            : event.type === 'tool/ptc-dispatch'
              ? contentTextList(event.data?.content)
              : []
        for (const text of texts) {
          SPILL_PATTERN.lastIndex = 0
          for (const match of text.matchAll(SPILL_PATTERN)) if (match[2]) paths.add(match[2])
        }
      }
    }
    let count = 0
    let bytes = 0
    for (const p of paths) {
      try {
        bytes += fs.statSync(p).size
        count += 1
      } catch {
        // 已不存在的引用文件不计入现存字节
      }
    }
    return { liveTempSnapshot: true, count, bytes }
  })()
  metrics.reproduction = {
    command: `node plugin/scripts/audit-metrics.mjs --cutoff ${Number.isFinite(cutoffMs) ? new Date(cutoffMs).toISOString() : '<none>'}${ledgerLines !== undefined ? ` --ledger-lines ${ledgerLines}` : ''} --out docs/analysis/audit-metrics-baseline-2026-12-27.json`,
    sessionsRoot,
    ledgerPath,
    ledgerLines: ledgerLines ?? null,
    sessionDiscoveryRule: 'sessionsRoot 下一级目录名包含 zhiku 的工作区目录下的全部 session.v4.jsonl.zstd（无压缩回退 .jsonl）',
    baselineNotes: [
      '计费步 2329 / totalTokens 394,449,567 / cacheRead 387,381,340 / ptc-dispatch 3,857 次 76,015,656 B / run 640@275.9s / poll 126@581.5s / wait_agent 214@112.2s 在 cutoff=2026-12-27T14:12:00.000Z 下逐位一致。',
      '上下文 tool/result 在本 cutoff 下为 2,308 条 / 6,418,478 B；报告记的 2,309 条 / 6,418,985 B 恰好多出 2026-12-27T14:31:46.656Z 的一条 507 B tool/result（其后的下一条计费步在 14:31:56.084Z），说明报告的字节扫描时刻落在 22:31:46.656–22:31:56.084 之间或混入了该条迟到 tool/result。脚本不篡改输出凑数。',
    ],
  }

  const ok = errors.length === 0
  metrics.pass = ok
  metrics.errors = errors

  if (values.out) {
    const outPath = path.resolve(values.out)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    const tmpPath = `${outPath}.tmp-${process.pid}`
    fs.writeFileSync(tmpPath, `${JSON.stringify(metrics, null, 2)}\n`, 'utf8')
    fs.renameSync(tmpPath, outPath)
  } else {
    process.stdout.write(`${JSON.stringify(metrics, null, 2)}\n`)
  }

  process.stdout.write(
    `${ok ? 'PASS' : 'FAIL'} audit-metrics sessions=${metrics.overview.sessionCount}/${metrics.matchedSessionFiles} billingSteps=${metrics.overview.billingSteps} totalTokens=${metrics.overview.totalTokens} toolResults=${metrics.contextToolResults.count}/${metrics.contextToolResults.bytes}B ptc=${metrics.ptcDispatch.count}/${metrics.ptcDispatch.bytes}B spill=${metrics.spill.allMatched.occurrences}/${metrics.spill.allMatched.omittedBytes}B runMeanSec=${metrics.blocking.run.meanSec} pollMeanSec=${metrics.blocking.poll.meanSec} waitMeanSec=${metrics.blocking.wait_agent.meanSec} ledger=${metrics.ledger.calls}/${metrics.ledger.totalTokens}/${metrics.ledger.totalHours}h badLines=${badLinesTotal + ledgerBadLines} errors=${errors.length}\n`,
  )
  if (!ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((cause) => {
    process.stderr.write(`FAIL audit-metrics 未捕获异常：${cause?.stack || cause}\n`)
    process.exitCode = 1
  })
}
