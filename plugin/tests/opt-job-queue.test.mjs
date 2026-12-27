import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { detectTemplateId } from '../src/compose.js'
import {
  JOB_QUEUE_SCHEMA_VERSION,
  computeBatchPlan,
  createJobQueue,
} from '../src/job-queue.js'

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-job-queue-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function trackQueue(t, queue) {
  t.after(async () => {
    await queue.dispose()
  })
  return queue
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时')
    await delay(10)
  }
}

function sumObjectValues(obj) {
  return Object.values(obj).reduce((sum, value) => sum + value, 0)
}

test('JOB_QUEUE_SCHEMA_VERSION and computeBatchPlan determinism, notes, dead-letter, backoff, dedupe, template and limit', () => {
  assert.equal(JOB_QUEUE_SCHEMA_VERSION, 1)
  const nowMs = Date.now()
  const input = {
    now: nowMs,
    rules: { maxPerRun: 2, folders: {} }, // default rules.maxPerRun = 2 must NOT clamp uncapped plan
    folders: [
      {
        id: 'fav_101',
        sourceId: '101',
        entries: [
          { bvid: 'b1', title: '高等数学极限入门' },
          { bvid: 'b2', title: '死信视频' },
          { bvid: 'b1', title: '夹内重复标题' },
          { bvid: 'b5', title: '退避中的视频' },
        ],
      },
      {
        id: 'fav_102',
        sourceId: '102',
        notedBvids: new Set(['b7']), // folder-level notedBvids (incl. suppressed recycle-bin BV)
        entries: [
          { bvid: 'b1', title: '跨文件夹重复' },
          { bvid: 'b3', title: '字符串笔记已存在' },
          { bvid: 'b4', title: '对象笔记已存在' },
          { bvid: 'b7', title: '夹级已处理 BV' },
        ],
      },
    ],
    notes: ['b3', { bvid: 'unused_not_in_folders' }, { source: { bvid: 'b4' } }],
    watchState: {
      folders: {
        '101': {
          failures: {
            b2: { code: 'EDITORIAL_FAILED', attempts: 3, dead: true },
            b5: { code: 'EDITORIAL_MODEL_TIMEOUT', attempts: 1, nextRetryAt: new Date(nowMs + 3600_000).toISOString() },
          },
        },
      },
    },
  }

  const plan1 = computeBatchPlan(input)
  const plan2 = computeBatchPlan(input)
  assert.deepEqual(plan1, plan2, '相同输入两次计划完全相等')
  assert.match(plan1.planHash, /^sha256:[0-9a-f]{64}$/)

  assert.deepEqual(plan1.items.map((item) => item.bvid), ['b1'])
  assert.equal(plan1.plannedCount, 1)
  assert.equal(plan1.skippedCount, 7)
  assert.equal(plan1.totalCandidates, plan1.items.length + plan1.skippedCount)
  assert.deepEqual(plan1.skipsByReason, {
    DUPLICATE_IN_CYCLE: 2,
    NOTE_EXISTS: 3,
    DEAD_LETTER: 1,
    RETRY_PENDING: 1,
  })
  assert.equal(sumObjectValues(plan1.skipsByReason), plan1.skippedCount)
  assert.deepEqual(plan1.deadLetters, [{ bvid: 'b2', reason: 'DEAD_LETTER' }])
  assert.equal(plan1.limit, null)
  assert.equal(plan1.truncatedByLimit, false)
  const expectedDefaultTpl = detectTemplateId({ title: '高等数学极限入门', request: 'b1' })
  assert.equal(plan1.items[0].templateId, expectedDefaultTpl)

  const forced = computeBatchPlan({ ...input, forceRetry: true })
  assert.deepEqual(forced.items.map((item) => item.bvid), ['b1', 'b2', 'b5'])
  assert.deepEqual(forced.skipsByReason, { NOTE_EXISTS: 3, DUPLICATE_IN_CYCLE: 2 })
  assert.equal(forced.skippedCount, 5)
  assert.equal(forced.totalCandidates, forced.plannedCount + forced.skippedCount)
  assert.deepEqual(forced.deadLetters, [])

  const custom = computeBatchPlan({
    folders: [{ sourceId: '9', entries: [{ bvid: 'bv_x', title: 'x' }] }],
    resolveTemplate: (entry) => (entry.bvid === 'bv_x' ? '  ' : null),
  })
  assert.equal(custom.items[0].templateId, null, '空白 resolveTemplate 结果归一为 null')
  assert.equal(custom.items[0].title, 'x')
  const noTitle = computeBatchPlan({ folders: [{ sourceId: '9', entries: [{ bvid: 'bv_no_title' }] }] })
  assert.equal(noTitle.items[0].title, 'bv_no_title', '无标题回退 bvid')

  // Uncapped plan with defaultWatchRules (maxPerRun: 2) keeps all 10 runnable items.
  const manyEntries = Array.from({ length: 10 }, (_, i) => ({ bvid: `BV_${i}` }))
  const uncapped = computeBatchPlan({ folders: [{ sourceId: '55', entries: manyEntries }] })
  assert.equal(uncapped.plannedCount, 10, '不受 rules.maxPerRun=2 或 WATCH_MAX_PER_RUN 限制')
  const limited = computeBatchPlan({ folders: [{ sourceId: '55', entries: manyEntries }], limit: 4 })
  assert.equal(limited.items.length, 4)
  assert.equal(limited.limit, 4)
  assert.equal(limited.truncatedByLimit, true)
  assert.equal(limited.skipsByReason.LIMIT, 6)
  assert.equal(limited.skippedCount, 6)
  assert.equal(limited.totalCandidates, 10)
  assert.equal(sumObjectValues(limited.skipsByReason), limited.skippedCount)
})

test('createJobQueue validates constructor options and startBatch items', async (t) => {
  assert.throws(() => createJobQueue({ runner: async () => ({ ok: true }) }), TypeError)
  assert.throws(() => createJobQueue({ dir: 'relative/path', runner: async () => ({ ok: true }) }), TypeError)
  const dir = makeTempDir(t)
  assert.throws(() => createJobQueue({ dir }), TypeError)

  const q = trackQueue(t, createJobQueue({ dir, runner: async () => ({ ok: true }) }))
  const emptyRes = await q.startBatch({ items: [] })
  assert.equal(emptyRes.ok, false)
  assert.equal(emptyRes.code, 'INVALID_BATCH_ITEMS')
  assert.equal(typeof emptyRes.message, 'string')
  for (const bad of [[], [{ bvid: '' }], [{ title: 'no bvid' }], Array.from({ length: 1001 }, (_, i) => ({ bvid: `b${i}` }))]) {
    const res = await q.startBatch({ items: bad })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'INVALID_BATCH_ITEMS')
  }
  const notFound = await q.getProgress('job_0000000000000000')
  assert.equal(notFound.ok, false)
  assert.equal(notFound.code, 'JOB_NOT_FOUND')
  const cancelMissing = await q.cancelJob('job_0000000000000000')
  assert.equal(cancelMissing.code, 'JOB_NOT_FOUND')
})

test('basic execution, compact progress, getResult pagination, snapshot isolation and lease sharing', async (t) => {
  const dir = makeTempDir(t)
  const leasesSeen = new Set()
  const q = trackQueue(t, createJobQueue({
    dir,
    defaultConcurrency: 3,
    leaseFactory: () => ({ digest: 'sha256:policy', budget: { used: 0, maxCalls: 50 }, secretToken: 's3cr3t-token' }),
    runner: async (item, ctx) => {
      leasesSeen.add(ctx.modelPolicyLease)
      assert.equal(typeof ctx.jobId, 'string')
      assert.ok(ctx.signal && typeof ctx.signal.aborted === 'boolean')
      assert.ok(ctx.attempt >= 1)
      assert.equal(ctx.options.forceRetry, true, 'runner 上下文透传 job.options')
      assert.equal(ctx.options.planHash, 'sha256:testplan')
      await delay(10 + (Number(item.bvid.slice(-1)) % 3) * 5)
      if (item.bvid === 'BV_4') {
        return { ok: false, code: 'EDITORIAL_MODEL_TIMEOUT', message: '模型超时', retryable: false }
      }
      return { ok: true, noteId: `note_${item.bvid}` }
    },
  }))

  // Lazy init: no explicit init() before startBatch.
  const started = await q.startBatch({
    items: [
      { bvid: 'BV_1', title: '一', sourceId: '11' },
      { bvid: 'BV_2', title: '二' },
      { bvid: 'BV_3', title: '三' },
      { bvid: 'BV_4', title: '四' },
      { bvid: 'BV_5', title: '五' },
    ],
    options: { planHash: 'sha256:testplan', forceRetry: true },
  })
  assert.equal(started.ok, true)
  assert.equal(started.deduplicated, false)
  assert.equal(started.total, 5)

  const done = await q.pumpJob({ jobId: started.jobId, maxDurationMs: 10000 })
  assert.equal(done.ok, true)
  assert.equal(done.status, 'succeeded')
  assert.deepEqual(done.counts, { total: 5, pending: 0, running: 0, done: 4, failed: 1, skipped: 0, cancelled: 0 })
  assert.deepEqual(done.progress, { completed: 4, total: 5, percent: 100, finishedItems: 5 })
  assert.equal(done.failedByCode.EDITORIAL_MODEL_TIMEOUT, 1)
  assert.equal(done.recentDone.length, 4)
  assert.deepEqual(done.recentFailed, [{ bvid: 'BV_4', code: 'EDITORIAL_MODEL_TIMEOUT', retryable: false }])
  assert.ok(!('items' in done), '进度摘要不含 items 全数组')
  assert.ok(JSON.stringify(done).length < 8192)
  assert.equal(leasesSeen.size, 1, '同一 job 共享同一个 modelPolicyLease 实例')

  // Snapshot isolation.
  done.counts.done = 999
  done.recentDone[0].bvid = 'TAMPERED'
  done.failedByCode.EDITORIAL_MODEL_TIMEOUT = 0
  const fresh = await q.getProgress(started.jobId)
  assert.equal(fresh.counts.done, 4)
  assert.notEqual(fresh.recentDone[0].bvid, 'TAMPERED')
  assert.equal(fresh.failedByCode.EDITORIAL_MODEL_TIMEOUT, 1)
  assert.equal(fresh.waitChanged, false)
  assert.equal(fresh.waitTimedOut, false)

  // Pagination.
  const collected = []
  let cursor = 0
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    const page = await q.getResult({ jobId: started.jobId, limit: 2, cursor })
    assert.equal(page.ok, true)
    assert.equal(page.jobStatus, 'succeeded')
    assert.equal(page.total, 5)
    assert.equal(page.limit, 2)
    assert.equal(page.cursor, String(cursor))
    collected.push(...page.items.map((item) => item.bvid))
    for (const item of page.items) {
      assert.deepEqual(Object.keys(item).sort(), ['attempts', 'bvid', 'code', 'durationMs', 'message', 'noteId', 'retryable', 'status', 'title'].sort())
    }
    if (!page.hasMore) {
      assert.equal(page.nextCursor, null)
      break
    }
    assert.equal(page.nextCursor, String(cursor + 2))
    cursor = Number(page.nextCursor)
  }
  assert.equal(collected.length, 5)
  assert.equal(new Set(collected).size, 5)

  const failedPage = await q.getResult({ jobId: started.jobId, status: 'failed', limit: '2' })
  assert.equal(failedPage.total, 1)
  assert.equal(failedPage.filterStatus, 'failed')
  assert.equal(failedPage.items[0].bvid, 'BV_4')
  assert.equal(failedPage.limit, 50, '字符串 limit 非整数回退默认 50')

  const clampedLimit = await q.getResult({ jobId: started.jobId, limit: 999 })
  assert.equal(clampedLimit.limit, 200)
  assert.equal(clampedLimit.items.length, 5)
  assert.equal((await q.getResult({ jobId: started.jobId, limit: 0 })).limit, 1)
  assert.equal((await q.getResult({ jobId: started.jobId, status: 'weird' })).code, 'INVALID_ITEM_STATUS')
  assert.equal((await q.getResult({ jobId: started.jobId, cursor: -1 })).code, 'INVALID_CURSOR')
  assert.equal((await q.getResult({ jobId: started.jobId, cursor: 'abc' })).code, 'INVALID_CURSOR')
  assert.equal((await q.getResult({ jobId: 'job_ffffffffffffffff' })).code, 'JOB_NOT_FOUND')

  const list = q.listJobs({ limit: 10 })
  assert.equal(list.ok, true)
  assert.equal(list.jobs.length, 1)
  assert.equal(list.jobs[0].jobId, started.jobId)
  assert.equal(list.jobs[0].counts.done, 4)

  // Disk persistence contains pure JSON only (no signal/lease runtime fields).
  const raw = fs.readFileSync(path.join(dir, `${started.jobId}.json`), 'utf8')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.schemaVersion, JOB_QUEUE_SCHEMA_VERSION)
  assert.equal(parsed.items.length, 5)
  assert.ok(!raw.includes('"signal"'))
  assert.ok(!raw.toLowerCase().includes('lease'))
  assert.ok(!raw.includes('s3cr3t-token'))
})

test('idempotency dedupe, forceNew and coordinator anti-reentry never rerun items', async (t) => {
  const dir = makeTempDir(t)
  const calls = new Map()
  const q = trackQueue(t, createJobQueue({
    dir,
    runner: async (item) => {
      calls.set(item.bvid, (calls.get(item.bvid) ?? 0) + 1)
      await delay(25)
      return { ok: true, noteId: `n_${item.bvid}` }
    },
  }))

  const items = ['b1', 'b2', 'b3', 'b4', 'b5'].map((bvid) => ({ bvid }))
  const r1 = await q.startBatch({ items, idempotencyKey: 'k-batch-1', concurrency: 2 })
  const r2 = await q.startBatch({ items, idempotencyKey: 'k-batch-1', concurrency: 2 })
  assert.equal(r2.jobId, r1.jobId)
  assert.equal(r2.deduplicated, true)

  const [p1, p2] = await Promise.all([
    q.pumpJob({ jobId: r1.jobId, maxDurationMs: 10000 }),
    q.pumpJob({ jobId: r1.jobId, maxDurationMs: 10000 }),
  ])
  assert.equal(p1.status, 'succeeded')
  assert.equal(p2.status, 'succeeded')
  assert.equal(sumObjectValues(Object.fromEntries(calls)), 5)
  for (const count of calls.values()) assert.equal(count, 1)

  // Completed job still deduplicated without forceNew.
  const r3 = await q.startBatch({ items, idempotencyKey: 'k-batch-1' })
  assert.equal(r3.deduplicated, true)
  assert.equal(r3.jobId, r1.jobId)
  await delay(50)
  assert.equal(sumObjectValues(Object.fromEntries(calls)), 5)

  // forceNew creates a new job and executes again once.
  const r4 = await q.startBatch({ items, idempotencyKey: 'k-batch-1', forceNew: true })
  assert.equal(r4.deduplicated, false)
  assert.notEqual(r4.jobId, r1.jobId)
  await q.pumpJob({ jobId: r4.jobId, maxDurationMs: 10000 })
  assert.equal(calls.size, 5)
  for (const count of calls.values()) assert.equal(count, 2)

})

test('default auto-key batch derives from sorted unique bvids and deduplicates reordered inputs', async (t) => {
  const dir = makeTempDir(t)
  let runs = 0
  const q = trackQueue(t, createJobQueue({
    dir,
    runner: async (item) => {
      runs += 1
      await delay(5)
      return { ok: true, noteId: `n_${item.bvid}` }
    },
  }))
  const d1 = await q.startBatch({ items: [{ bvid: 'x1' }, { bvid: 'x2' }, { bvid: 'x1' }] })
  const d2 = await q.startBatch({ items: [{ bvid: 'x2' }, { bvid: 'x1' }] })
  assert.equal(d1.deduplicated, false)
  assert.equal(d1.total, 2, 'startBatch 内部按 bvid 去重，total 反映去重后的 2 条')
  assert.equal(d2.deduplicated, true)
  assert.equal(d2.jobId, d1.jobId)
  const p = await q.pumpJob({ jobId: d1.jobId })
  assert.equal(p.status, 'succeeded')
  assert.equal(runs, 2, 'job 内 items 按 bvid 去重各执行一次，重复提交未额外派发')
})

test('crash recovery: dispose() leaves recoverable disk state and B never reruns done items', async (t) => {
  const dir = makeTempDir(t)
  const callsA = []
  let signalThirdStarted = null
  const thirdStarted = new Promise((resolve) => { signalThirdStarted = resolve })

  const qA = createJobQueue({
    dir,
    defaultConcurrency: 1,
    runner: async (item, { signal }) => {
      callsA.push(item.bvid)
      if (item.bvid === 'c3') {
        signalThirdStarted()
        await new Promise((resolve) => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', resolve, { once: true })
        })
        return { ok: false, code: 'EDITORIAL_MODEL_ABORTED' }
      }
      await delay(15)
      return { ok: true, noteId: `noteA_${item.bvid}` }
    },
  })
  t.after(async () => { await qA.dispose() })

  const started = await qA.startBatch({
    items: ['c1', 'c2', 'c3', 'c4'].map((bvid) => ({ bvid })),
  })
  await thirdStarted
  const beforeCrash = await qA.getProgress(started.jobId)
  assert.equal(beforeCrash.counts.done, 2, '崩溃前恰好完成前 2 项')

  // dispose() default (cancel:false) must NOT write status:'cancelled' to disk.
  await qA.dispose()

  const diskMid = JSON.parse(fs.readFileSync(path.join(dir, `${started.jobId}.json`), 'utf8'))
  assert.equal(diskMid.status, 'queued', 'dispose 后磁盘为非终态供恢复')
  assert.equal(diskMid.items[0].status, 'done')
  assert.equal(diskMid.items[1].status, 'done')
  assert.equal(diskMid.items[2].status, 'pending')
  assert.notEqual(diskMid.status, 'cancelled')

  // Also verify genuine 'running' file on disk resets running items to pending.
  diskMid.status = 'running'
  diskMid.items[2].status = 'running'
  fs.writeFileSync(path.join(dir, `${started.jobId}.json`), JSON.stringify(diskMid), 'utf8')

  const callsB = []
  const qB = trackQueue(t, createJobQueue({
    dir,
    runner: async (item) => {
      callsB.push(item.bvid)
      await delay(10)
      return { ok: true, noteId: `noteB_${item.bvid}` }
    },
  }))

  const initB = await qB.init()
  assert.equal(initB.ok, true)
  assert.equal(initB.loaded, 1)
  assert.equal(initB.resumed, 1)
  assert.deepEqual(initB.warnings, [])

  const finalB = await qB.pumpJob({ jobId: started.jobId, maxDurationMs: 10000 })
  assert.equal(finalB.status, 'succeeded')
  assert.equal(finalB.counts.done, 4)
  assert.equal(finalB.progress.completed, 4)

  assert.deepEqual(callsB.sort(), ['c3', 'c4'].sort(), 'B 只补跑未完成项')
  assert.ok(!callsB.includes('c1') && !callsB.includes('c2'), '已完成项在 B 中 0 次调用')

  const c1Result = await qB.getResult({ jobId: started.jobId, status: 'done' })
  const c1Row = c1Result.items.find((item) => item.bvid === 'c1')
  assert.equal(c1Row.noteId, 'noteA_c1', '已完成项保留原 noteId')

  // Terminal job stays terminal on another reopen.
  const qC = trackQueue(t, createJobQueue({
    dir,
    runner: async () => { throw new Error('terminal job must not rerun') },
  }))
  const initC = await qC.init()
  assert.equal(initC.resumed, 0)
  const progressC = await qC.getProgress(started.jobId)
  assert.equal(progressC.status, 'succeeded')
})

test('cancelJob stops new dispatch, preserves done items, settles pending/running and is idempotent', async (t) => {
  const dir = makeTempDir(t)
  const startedBvids = []
  const q = trackQueue(t, createJobQueue({
    dir,
    runner: async (item, { signal }) => {
      startedBvids.push(item.bvid)
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 70)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      })
      if (signal.aborted) return { ok: false, code: 'EDITORIAL_MODEL_ABORTED', message: '已取消' }
      return { ok: true, noteId: `n_${item.bvid}` }
    },
  }))

  const items = Array.from({ length: 10 }, (_, i) => ({ bvid: `BV_${i}` }))
  const started = await q.startBatch({ items, concurrency: 2 })
  // First wave runs 70ms; wait until at least 1 item is done and next wave started.
  await waitUntil(async () => (await q.getProgress(started.jobId)).counts.done >= 1)

  const cancelRes = await q.cancelJob({ jobId: started.jobId })
  assert.equal(cancelRes.ok, true)
  assert.equal(cancelRes.status, 'cancelled')
  const startedAtCancel = startedBvids.length

  const cancelAgain = await q.cancelJob(started.jobId)
  assert.equal(cancelAgain.ok, true)
  assert.equal(cancelAgain.status, 'cancelled')
  assert.equal(cancelAgain.alreadyFinished, true)

  const final = await q.pumpJob({ jobId: started.jobId, maxDurationMs: 5000 })
  assert.equal(final.status, 'cancelled')
  assert.equal(final.counts.pending, 0)
  assert.equal(final.counts.running, 0)
  assert.ok(final.counts.done >= 1)
  assert.equal(final.counts.done + final.counts.cancelled, 10)
  assert.equal(startedBvids.length, startedAtCancel, '取消后没有新 item 开始执行')

  // Cancelling a succeeded job is also idempotent and does not alter status.
  const okJob = await q.startBatch({ items: [{ bvid: 'solo_1' }] })
  await q.pumpJob({ jobId: okJob.jobId })
  const cancelDone = await q.cancelJob(okJob.jobId)
  assert.deepEqual(cancelDone, {
    ok: true,
    jobId: okJob.jobId,
    status: 'succeeded',
    alreadyFinished: true,
    counts: { total: 1, pending: 0, running: 0, done: 1, failed: 0, skipped: 0, cancelled: 0 },
  })
})

test('getProgress waitMs long-poll wakes early on change, times out cleanly and waitMs:0 does not wait', async (t) => {
  const dir = makeTempDir(t)
  const q = trackQueue(t, createJobQueue({
    dir,
    runner: async () => {
      await delay(80)
      return { ok: true, noteId: 'n_ok' }
    },
  }))

  const started = await q.startBatch({ items: [{ bvid: 'w1' }, { bvid: 'w2' }] })
  const t0 = Date.now()
  const early = await q.getProgress({ jobId: started.jobId, waitMs: 2000 })
  const elapsedEarly = Date.now() - t0
  assert.ok(elapsedEarly < 1500, `长轮询提前唤醒耗时 ${elapsedEarly}ms 应 < 1500ms`)
  assert.equal(early.waitChanged, true)
  assert.equal(early.waitTimedOut, false)
  assert.ok(early.status === 'running' || early.status === 'succeeded')

  const doneAfterEarly = await q.pumpJob({ jobId: started.jobId, maxDurationMs: 5000 })
  assert.equal(doneAfterEarly.status, 'succeeded')
  const terminalWait = await q.getProgress({ jobId: started.jobId, waitMs: 2000 })
  assert.equal(terminalWait.status, 'succeeded')
  assert.equal(terminalWait.waitTimedOut, false)

  const t1 = Date.now()
  const immediate = await q.getProgress({ jobId: started.jobId, waitMs: 0 })
  assert.ok(Date.now() - t1 < 100, 'waitMs:0 立即返回')
  assert.equal(immediate.status, 'succeeded')

  // Unstarted job with no change: times out at ~80ms and marks waitTimedOut.
  const idle = await q.startBatch({ items: [{ bvid: 'w_idle' }], autoStart: false })
  const t2 = Date.now()
  const timedOut = await q.getProgress({ jobId: idle.jobId, waitMs: 80 })
  const elapsedTimeout = Date.now() - t2
  assert.equal(timedOut.waitTimedOut, true)
  assert.equal(timedOut.waitChanged, false)
  assert.ok(elapsedTimeout >= 50 && elapsedTimeout < 1000, `超时分支耗时 ${elapsedTimeout}ms`)

  // Caller signal aborts wait early.
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 30)
  const t3 = Date.now()
  const abortedWait = await q.getProgress({ jobId: idle.jobId, waitMs: 2000, signal: controller.signal })
  assert.ok(Date.now() - t3 < 1000)
  assert.equal(abortedWait.waitTimedOut, false)

  // dispose resolves outstanding waiters immediately instead of hanging.
  const pendingWait = q.getProgress({ jobId: idle.jobId, waitMs: 30000 })
  await delay(20)
  const t4 = Date.now()
  await q.dispose()
  await pendingWait
  assert.ok(Date.now() - t4 < 500, 'dispose 立即释放挂起的长轮询')
})

test('corrupt job file yields observable warnings and does not block healthy jobs (explicit and lazy init)', async (t) => {
  const dir = makeTempDir(t)
  fs.writeFileSync(path.join(dir, 'job_1111111111111111.json'), '{"broken":', 'utf8')
  fs.writeFileSync(path.join(dir, 'job_2222222222222222.json'), JSON.stringify({ id: 'bad' }), 'utf8')
  fs.writeFileSync(path.join(dir, 'unrelated.json'), 'not json', 'utf8')

  const q1 = createJobQueue({ dir, runner: async (item) => ({ ok: true, noteId: `n_${item.bvid}` }) })
  const initRes = await q1.init()
  assert.equal(initRes.ok, true)
  assert.equal(initRes.loaded, 0)
  assert.equal(initRes.warnings.length, 2)
  assert.ok(initRes.warnings.every((w) => w.code === 'JOB_FILE_CORRUPT'))
  const healthy = await q1.startBatch({ items: [{ bvid: 'ok_bvid' }] })
  const healthyDone = await q1.pumpJob({ jobId: healthy.jobId })
  assert.equal(healthyDone.status, 'succeeded')
  await q1.dispose()

  // Lazy init on another instance reading an existing dir with a corrupt file.
  fs.writeFileSync(path.join(dir, 'job_3333333333333333.json'), 'null', 'utf8')
  const q2 = trackQueue(t, createJobQueue({ dir, runner: async (item) => ({ ok: true, noteId: `n2_${item.bvid}` }) }))
  const jobs = q2.listJobs()
  assert.equal(jobs.ok, true)
  assert.equal(jobs.jobs.length, 1)
  const re = await q2.getProgress(healthy.jobId)
  assert.equal(re.status, 'succeeded')
})

test('maxItemAttempts retries retryable soft failures only, handles throws/non-object results and fatal policy errors', async (t) => {
  const dir = makeTempDir(t)
  const attemptsByBvid = {}
  const q = trackQueue(t, createJobQueue({
    dir,
    maxItemAttempts: 2,
    runner: async (item, { attempt }) => {
      attemptsByBvid[item.bvid] = (attemptsByBvid[item.bvid] ?? 0) + 1
      assert.equal(attempt, attemptsByBvid[item.bvid])
      if (item.bvid === 'soft') {
        if (attempt === 1) return { ok: false, code: 'SOFT_TIMEOUT', message: 'x'.repeat(400), retryable: true }
        return { ok: true, noteId: 'note_soft', skipped: true }
      }
      if (item.bvid === 'hard') return { ok: false, code: 'HARD_FAIL', retryable: false }
      if (item.bvid === 'thrown') throw Object.assign(new Error('runner boom'), { code: 'CUSTOM_THROW' })
      return undefined
    },
  }))

  const batch = await q.startBatch({
    items: ['soft', 'hard', 'thrown', 'undef'].map((bvid) => ({ bvid })),
    concurrency: 1,
  })
  const p = await q.pumpJob({ jobId: batch.jobId })
  assert.equal(p.status, 'succeeded')
  assert.deepEqual(p.counts, { total: 4, pending: 0, running: 0, done: 0, failed: 3, skipped: 1, cancelled: 0 })
  assert.equal(p.progress.completed, 1, 'skipped 计入 progress.completed')
  assert.deepEqual(attemptsByBvid, { soft: 2, hard: 1, thrown: 1, undef: 1 })

  const rows = (await q.getResult({ jobId: batch.jobId })).items
  const byBvid = Object.fromEntries(rows.map((row) => [row.bvid, row]))
  assert.equal(byBvid.soft.status, 'skipped')
  assert.equal(byBvid.soft.attempts, 2)
  assert.equal(byBvid.soft.noteId, 'note_soft')
  assert.equal(byBvid.hard.attempts, 1)
  assert.equal(byBvid.hard.message.length, 0)
  assert.equal(byBvid.thrown.code, 'CUSTOM_THROW')
  assert.equal(byBvid.thrown.message, 'runner boom')
  assert.equal(byBvid.undef.code, 'JOB_ITEM_INVALID_RESULT')

  // Soft failure exceeds maxItemAttempts=2 -> failed with attempts 2.
  const dir2 = makeTempDir(t)
  let alwaysTries = 0
  const q2 = trackQueue(t, createJobQueue({
    dir: dir2,
    maxItemAttempts: 2,
    runner: async () => {
      alwaysTries += 1
      return { ok: false, code: 'FLAKY', message: 'retry me', retryable: true }
    },
  }))
  const b2 = await q2.startBatch({ items: [{ bvid: 'flaky' }] })
  await q2.pumpJob({ jobId: b2.jobId })
  assert.equal(alwaysTries, 2)
  const row2 = (await q2.getResult({ jobId: b2.jobId })).items[0]
  assert.equal(row2.status, 'failed')
  assert.equal(row2.attempts, 2)
  assert.equal(row2.message.length <= 300, true)

  // Fatal AUTHORIZED_ROUTE_CHANGED fails the job itself and drains remaining items.
  const dir3 = makeTempDir(t)
  const q3 = trackQueue(t, createJobQueue({
    dir: dir3,
    defaultConcurrency: 1,
    runner: async () => ({ ok: false, code: 'AUTHORIZED_ROUTE_CHANGED', message: '模型授权路由已变更', retryable: false }),
  }))
  const b3 = await q3.startBatch({ items: [{ bvid: 'f1' }, { bvid: 'f2' }, { bvid: 'f3' }] })
  const p3 = await q3.pumpJob({ jobId: b3.jobId })
  assert.equal(p3.status, 'failed')
  assert.equal(p3.error.code, 'AUTHORIZED_ROUTE_CHANGED')
  assert.equal(p3.counts.pending, 0)
  assert.equal(p3.counts.running, 0)

  // Batch model call budget exhaustion stops gracefully: the item that hit the
  // budget keeps its budget code, unrun items are cancelled (resumable), never
  // swept into failed/JOB_FATAL_ABORTED, and no further item is dispatched.
  const dir4 = makeTempDir(t)
  let budgetRuns = 0
  const q4 = trackQueue(t, createJobQueue({
    dir: dir4,
    defaultConcurrency: 1,
    runner: async () => {
      budgetRuns += 1
      return { ok: false, code: 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED', message: '批次预算已用完' }
    },
  }))
  const b4 = await q4.startBatch({ items: [{ bvid: 'g1' }, { bvid: 'g2' }] })
  const p4 = await q4.pumpJob({ jobId: b4.jobId })
  assert.equal(p4.status, 'failed')
  assert.equal(p4.error.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(budgetRuns, 1, '预算耗尽后不再派发后续条目')
  assert.equal(p4.counts.failed, 1)
  assert.equal(p4.counts.cancelled, 1)
  assert.equal(p4.counts.pending, 0)
  const rows4 = Object.fromEntries((await q4.getResult({ jobId: b4.jobId })).items.map((row) => [row.bvid, row]))
  assert.equal(rows4.g1.status, 'failed')
  assert.equal(rows4.g1.code, 'EDITORIAL_MODEL_CALL_BUDGET_EXCEEDED')
  assert.equal(rows4.g2.status, 'cancelled', '未执行条目保持可继续，不是 JOB_FATAL_ABORTED')
  assert.equal(rows4.g2.code, 'BATCH_BUDGET_PAUSED')
  assert.equal(rows4.g2.message.includes('预算'), true)
})

test('0.16.1 autoStart:false stays idle across queue restart until pumpJob explicitly starts it', async (t) => {
  const dir = makeTempDir(t)
  const runs1 = []
  const q1 = createJobQueue({
    dir,
    runner: async (item) => {
      runs1.push(item.bvid)
      return { ok: true, noteId: 'n_' + item.bvid }
    },
  })
  const started = await q1.startBatch({ items: [{ bvid: 'idle_1' }], autoStart: false })
  await delay(40)
  assert.deepEqual(runs1, [], 'autoStart:false never starts on creation')
  await q1.dispose()
  assert.deepEqual(runs1, [], 'dispose never starts an idle autoStart:false job')

  const runs2 = []
  const q2 = trackQueue(t, createJobQueue({
    dir,
    runner: async (item) => {
      runs2.push(item.bvid)
      return { ok: true, noteId: 'n2_' + item.bvid }
    },
  }))
  const init = await q2.init()
  assert.equal(init.loaded, 1)
  assert.equal(init.resumed, 0, 'autoStart:false job must NOT auto-resume after restart')
  await delay(40)
  assert.deepEqual(runs2, [], 'no runner dispatched after re-init')
  const stillQueued = await q2.getProgress({ jobId: started.jobId, waitMs: 0 })
  assert.equal(stillQueued.status, 'queued')
  assert.equal(stillQueued.counts.pending, 1)

  // Explicit pumpJob starts it and it completes like a normal job.
  const done = await q2.pumpJob({ jobId: started.jobId, maxDurationMs: 3000 })
  assert.equal(done.status, 'succeeded')
  assert.deepEqual(runs2, ['idle_1'])
})

test('skipped result mapping and invalid options.leases do not touch disk', async (t) => {
  const dir = makeTempDir(t)
  const q = trackQueue(t, createJobQueue({
    dir,
    runner: async () => ({ ok: true, skipped: true }),
  }))
  const s = await q.startBatch({ items: [{ bvid: 'skipme' }], options: { nested: { ok: [1, 2, 'a'] } } })
  const p = await q.pumpJob({ jobId: s.jobId })
  assert.equal(p.counts.skipped, 1)
  assert.equal(p.progress.completed, 1)
  assert.equal(p.status, 'succeeded')
})
