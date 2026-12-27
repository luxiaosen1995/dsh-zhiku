import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  summarizeEvents,
  computeAuditMetrics,
  summarizeLedger,
  parseCutoff,
  normalizeTimeMs,
} from '../scripts/audit-metrics.mjs'
import {
  BUCKETS,
  classifyRunEvent,
  compareRunSignatures,
} from '../scripts/analyze-duplicate-runs.mjs'
import {
  parseTarEntries,
  untarToDir,
} from '../scripts/verify-isolated-install.mjs'

function assistantEvent(time, usage) {
  return {
    type: 'assistant/message',
    time,
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ...(usage ? { usage } : {}),
    },
  }
}

function toolResultEvent(time, text) {
  return {
    type: 'tool/result',
    time,
    data: { message: { role: 'tool', content: [{ type: 'text', text }] } },
  }
}

function ptcStart(time, subCallId, name) {
  return {
    type: 'tool/ptc-dispatch-start',
    time,
    data: { subCallId, name, arguments: {} },
  }
}

function ptcDispatch(time, subCallId, name, text = 'x') {
  return {
    type: 'tool/ptc-dispatch',
    time,
    data: { subCallId, name, arguments: {}, content: [{ type: 'text', text }] },
  }
}

test('A7 audit-metrics 纯聚合：usage、tool/result 字节、PTC 配对阻塞、spill 与 cutoff 过滤', () => {
  const events = [
    { type: 'step/start', time: 0, data: {} },
    assistantEvent(1000, { totalTokens: 100, cacheReadTokens: 80, inputTokens: 15, outputTokens: 5 }),
    assistantEvent(new Date(2000).toISOString(), {
      totalTokens: 200,
      cacheReadTokens: 0,
      inputTokens: 190,
      outputTokens: 10,
    }),
    assistantEvent(2500, null), // 无 usage：assistantMessages 计入但非计费步
    toolResultEvent(1100, 'a'.repeat(100)),
    toolResultEvent(1200, 'b'.repeat(2000)),
    toolResultEvent(
      1300,
      'c'.repeat(30000) + '(Omitted 1234 bytes. Full formatted result stored at: C:/tmp/a.txt. Use read with offset)',
    ),
    ptcStart(1000, 's1', 'bili_notes.run'),
    ptcDispatch(61000, 's1', 'bili_notes.run', 'x'.repeat(1000)),
    ptcStart(2000, 's2', 'bili_notes.poll'),
    ptcDispatch(122000, 's2', 'bili_notes.poll', '(Omitted 500 bytes. Full formatted result stored at: C:/tmp/b.txt)'),
    ptcStart(3000, 's3', 'wait_agent'),
    ptcDispatch(33000, 's3', 'wait_agent'),
    ptcStart(500, 'unmatched', 'bili_notes.run'), // 只有 start 无配对，不计阻塞
    {
      type: 'system/message',
      time: 500,
      data: { message: { role: 'system', content: [{ type: 'text', text: 'z'.repeat(100) }] } },
    },
    {
      type: 'system/message',
      time: 600,
      data: { message: { role: 'system', content: [{ type: 'text', text: 'z'.repeat(200) }] } },
    },
    {
      type: 'request/header',
      time: 700,
      data: { header: { tools: [{ name: 'run_code', description: 'abc' }] } },
    },
    { type: 'step/end', time: 250_000, data: {} }, // 在 cutoff 内闭合，step 时长 250s
    // cutoff 之后的事件（cutoffMs = 300000 即 5 分钟，run 的 ptc-dispatch 61000ms 在 cutoff 内）
    assistantEvent(400_000, { totalTokens: 999, cacheReadTokens: 0, inputTokens: 999, outputTokens: 0 }),
    toolResultEvent(400_001, 'q'.repeat(5000)),
    ptcStart(400_002, 's4', 'bili_notes.run'),
    ptcDispatch(500_002, 's4', 'bili_notes.run'),
  ]

  const cutoffMs = 300_000
  const m = summarizeEvents(events, { cutoffMs })
  assert.equal(m.overview.billingSteps, 2)
  assert.equal(m.overview.assistantMessages, 3)
  assert.equal(m.overview.totalTokens, 300)
  assert.equal(m.overview.cacheReadTokens, 80)
  assert.equal(m.overview.inputTokens, 205)
  assert.equal(m.overview.outputTokens, 15)
  assert.equal(m.overview.cacheReadShare, round6(80 / 300))

  assert.equal(m.contextToolResults.count, 3)
  assert.equal(
    m.contextToolResults.bytes,
    100 + 2000 + 30000 + Buffer.byteLength('(Omitted 1234 bytes. Full formatted result stored at: C:/tmp/a.txt. Use read with offset)', 'utf8'),
  )
  assert.equal(m.contextToolResults.medianBytes, 2000)
  assert.equal(m.contextToolResults.over10kCount, 1)
  assert.equal(m.contextToolResults.overSpillCount, 1)
  assert.equal(m.ptcDispatch.count, 3)

  assert.equal(m.spill.inToolResult.occurrences, 1)
  assert.equal(m.spill.inToolResult.omittedBytes, 1234)
  assert.equal(m.spill.inPtcDispatch.occurrences, 1)
  assert.equal(m.spill.allMatched.occurrences, 2)
  assert.equal(m.spill.allMatched.omittedBytes, 1734)

  assert.equal(m.blocking.run.count, 1)
  assert.equal(m.blocking.run.meanSec, 60)
  assert.equal(m.blocking.poll.count, 1)
  assert.equal(m.blocking.poll.meanSec, 120)
  assert.equal(m.blocking.wait_agent.count, 1)
  assert.equal(m.blocking.wait_agent.meanSec, 30)
  assert.equal(m.blocking.other.count, 0)
  assert.equal(m.blocking.stepDurationHours, round4(250 / 3600))
  assert.ok(Math.abs(m.blocking.mainThreeShareOfStepDuration - 0.84) < 0.001)

  assert.equal(m.cache.cacheReadZeroSteps, 1)
  assert.equal(m.cache.cacheReadZeroInputTokens, 190)
  assert.equal(m.cache.cacheReadZeroIntervalSec.median, 1)
  assert.equal(m.staticContext.systemMessageCount, 2)
  assert.equal(m.staticContext.bytesMedian, 150)
  assert.equal(m.staticContext.requestHeaderCount, 1)
  assert.ok(m.staticContext.requestHeaderToolsBytesMedian > 0)

  // 反向验证：修改一条 usage.totalTokens，输出指标必须随之精确变化
  const mutated = structuredClone(events)
  mutated.find((e) => e.type === 'assistant/message').data.usage.totalTokens = 9999
  const m2 = summarizeEvents(mutated, { cutoffMs })
  assert.equal(m2.overview.totalTokens, 300 - 100 + 9999)
  assert.notEqual(m2.overview.totalTokens, m.overview.totalTokens)

  // 不设 cutoff 时 cutoff 后的事件被统计进来
  const noCutoff = summarizeEvents(events)
  assert.equal(noCutoff.overview.billingSteps, 3)
  assert.equal(noCutoff.contextToolResults.count, 4)
  assert.equal(noCutoff.blocking.run.count, 2)
})

test('A7 computeAuditMetrics：跨会话不串接 cache 间隔、cutoff 排除完全未开始会话、账本口径', () => {
  const s1 = [assistantEvent(1000, { totalTokens: 10, cacheReadTokens: 5 }), assistantEvent(2000, { totalTokens: 10, cacheReadTokens: 5 })]
  const s2 = [
    assistantEvent(50_000, { totalTokens: 10, cacheReadTokens: 5 }),
    assistantEvent(60_000, { totalTokens: 10, cacheReadTokens: 5 }),
  ]
  const s3Late = [assistantEvent(900_000, { totalTokens: 50, cacheReadTokens: 50 })]
  const m = computeAuditMetrics([s1, s2, s3Late], [], { cutoffMs: 100_000 })
  assert.equal(m.overview.sessionCount, 2)
  assert.equal(m.overview.billingSteps, 4)
  // 每个会话各自只有 1 个相邻间隔（1s / 10s），跨会话不拼出 48s 的间隔
  assert.equal(m.cache.cacheReadPositiveIntervalSec.count, 2)
  assert.equal(m.cache.cacheReadPositiveIntervalSec.max, 10)

  const ledger = [
    { bvid: 'BV1aaaaaaaaa', runId: 'r1', stage: 'synthesis', attempt: 1, ok: true, durationMs: 3600000, usage: { totalTokens: 50000 } },
    { bvid: 'BV1aaaaaaaaa', runId: 'r1', stage: 'synthesis', attempt: 2, ok: true, durationMs: 1800000, usage: { totalTokens: 60000 } },
    { bvid: 'BV1bbbbbbbbb', runId: 'r2', stage: 'synthesis', attempt: 2, ok: false, durationMs: 1800000, usage: { totalTokens: 0 } },
    { bvid: 'BV1bbbbbbbbb', runId: 'r3', stage: 'assessment', attempt: 1, ok: true, durationMs: 1800000, usage: { inputTokens: 100, outputTokens: 50 } },
  ]
  const l = summarizeLedger(ledger)
  assert.equal(l.calls, 4)
  assert.equal(l.uniqueBvids, 2)
  assert.equal(l.uniqueRunIds, 3)
  assert.equal(l.totalTokens, 50000 + 60000 + 0 + 150)
  assert.equal(l.byStage.synthesis.ok, 2)
  assert.equal(l.byStage.synthesis.fail, 1)
  assert.equal(l.synthesisAttempt2PlusSuccess.count, 1)
  assert.equal(l.synthesisAttempt2PlusSuccess.tokens, 60000)
  assert.equal(l.synthesisMedianTokens, 55000)
  assert.equal(l.synthesisMaxTokens, 60000)
  assert.equal(normalizeTimeMs(1798273710), 1798273710 * 1000)
  assert.equal(parseCutoff('2026-12-27T14:12:00.000Z'), Date.parse('2026-12-27T14:12:00.000Z'))
})

test('B0 classifyRunEvent：4 类互斥桶与优先级顺序（含前次失败+force 归桶①）', () => {
  // 1. 前次失败且无 ok 调用 -> 桶①；即便带 forceRetry 或参数变化仍归桶①（优先级 1 最高）
  assert.equal(
    classifyRunEvent({
      earlierRuns: [[{ ok: false }], [{ ok: false, stage: 'synthesis' }]],
      forceOrRefresh: true,
      semanticChange: true,
    }),
    BUCKETS[0],
  )
  // 2. 此前有 ok 模型调用，但显式 forceRetry/refresh -> 桶②（穿透）
  assert.equal(
    classifyRunEvent({
      earlierRuns: [{ calls: [{ ok: true }] }],
      forceOrRefresh: true,
      semanticChange: true,
    }),
    BUCKETS[1],
  )
  // 3. 无显式 force，但模型/tier/指纹变化或 R6 窗口 -> 桶③
  assert.equal(
    classifyRunEvent({ earlierRuns: [[{ ok: true }]], semanticChange: true }),
    BUCKETS[2],
  )
  assert.equal(
    classifyRunEvent({ earlierRuns: [[{ ok: true }]], inR6Window: true }),
    BUCKETS[2],
  )
  // 4. 前次有成功、无 force、参数未变 -> 桶④
  assert.equal(classifyRunEvent({ earlierRuns: [[{ ok: true }]] }), BUCKETS[3])
  assert.equal(classifyRunEvent({ earlierAllNoSuccess: false, semanticChange: false }), BUCKETS[3])

  const changed = compareRunSignatures(
    { model: 'm1', provider: 'p1', tier: 'web' },
    { model: 'm2', provider: 'p1', tier: null },
  )
  assert.deepEqual(changed, ['model']) // null 表示未知，不误判为变化
})

function buildTarHeader(name, size, typeflag = '0') {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, Math.min(name.length, 100), 'utf8')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8')
  header[156] = typeflag.charCodeAt(0)
  header.write('        ', 148, 8, 'utf8')
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i]
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8')
  return header
}

function makeTar(entries) {
  const blocks = []
  for (const e of entries) {
    const data = Buffer.from(e.content || '', 'utf8')
    blocks.push(buildTarHeader(e.name, data.length, e.typeflag || '0'))
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0)
    data.copy(padded)
    blocks.push(padded)
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

test('A6 ustar 纯函数：剥离 package/ 正常解包，拒绝 ../evil 与绝对路径且零越界写入', (t) => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-a6-utar-test-'))
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }))

  const goodTar = makeTar([
    { name: 'package/package.json', content: '{"name":"dsh-zhiku"}' },
    { name: 'package/src/index.js', content: 'export const ok = 1\n' },
    { name: 'package/empty-dir/', content: '', typeflag: '5' },
    { name: 'package/bad-link', content: '', typeflag: '2' },
  ])
  const parsed = parseTarEntries(goodTar)
  assert.deepEqual(
    parsed.map((e) => e.name),
    ['package.json', 'src/index.js'],
  )
  const res = untarToDir(goodTar, path.join(dest, 'ok-install'))
  assert.equal(res.count, 2)
  assert.equal(
    fs.readFileSync(path.join(dest, 'ok-install', 'src/index.js'), 'utf8'),
    'export const ok = 1\n',
  )
  assert.equal(fs.existsSync(path.join(dest, 'ok-install', 'bad-link')), false)

  // 恶意路径：../evil 与盘符路径均抛错，且因先全量校验后写盘，目标目录内一个文件都不会落盘
  const evilTar = makeTar([
    { name: 'package/legit.txt', content: 'legit' },
    { name: 'package/../../evil.txt', content: 'evil' },
  ])
  const evilDest = path.join(dest, 'evil-install')
  assert.throws(() => untarToDir(evilTar, evilDest), /路径穿越|拒绝/)
  assert.equal(fs.existsSync(path.join(dest, 'evil.txt')), false)
  assert.equal(fs.existsSync(path.join(evilDest, 'legit.txt')), false)
  assert.throws(
    () => parseTarEntries(makeTar([{ name: 'C:/abs.txt', content: 'x' }])),
    /绝对 tar 路径/,
  )
})

function round4(n) {
  return Math.round(n * 10000) / 10000
}
function round6(n) {
  return Math.round(n * 1000000) / 1000000
}
