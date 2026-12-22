/**
 * Behavior tests for the account write journal v2, WAL folding, rollback
 * planning and batch index. No network, no real account data.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  BATCHES_SCHEMA_VERSION,
  appendJournalEntry,
  buildRollbackPlan,
  checkRollbackPrecondition,
  foldJournalStatus,
  readBatches,
  readJournal,
  upsertBatch,
  validateJournalEntry,
} from '../src/journal.js'
import { ensureLayout, resolvePaths } from '../src/paths.js'

const B1 = 'BV1Gx411c7hQ'
const B2 = 'BV1cZWu6ZENJ'
const NOW = '2026-12-16T06:00:00.000Z'

function tempWorkspace(t, prefix = 'bili-notes-journal-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function makePaths(t) {
  const workspacePath = tempWorkspace(t)
  const paths = resolvePaths({ workspacePath })
  ensureLayout(paths)
  return paths
}

function doneEntry(overrides = {}) {
  return {
    phase: 'done',
    batchId: 'batch_20261216-0600',
    at: NOW,
    action: 'fav-add',
    object: { bvid: B1, aid: 8047632, folderId: 3538925, folderTitle: '餐饮' },
    before: { memberships: [3538925] },
    afterExpected: { memberships: [3538925, 3670210175] },
    requestSent: true,
    outcome: 'OK',
    httpStatus: 200,
    apiCode: 0,
    idempotencyKey: 'idem-1',
    reversible: true,
    reversalOf: null,
    planId: 'plan_1',
    ...overrides,
  }
}

test('appendJournalEntry assigns monotonic seq and tolerates corrupt tails', (t) => {
  const paths = makePaths(t)
  const first = appendJournalEntry(paths, doneEntry({ seq: 99 }), { now: NOW })
  assert.equal(first.ok, true)
  assert.equal(first.entry.seq, 1, 'caller seq is replaced by the next monotonic seq')
  assert.equal(first.entry.at, NOW)
  const second = appendJournalEntry(paths, doneEntry({ idempotencyKey: 'idem-2', action: 'fav-remove' }), { now: NOW })
  assert.equal(second.ok, true)
  assert.equal(second.entry.seq, 2)
  const third = appendJournalEntry(paths, doneEntry({ idempotencyKey: 'idem-3', at: undefined }), { now: '2026-12-16T06:01:00.000Z' })
  assert.equal(third.entry.seq, 3)
  assert.equal(third.entry.at, '2026-12-16T06:01:00.000Z', 'missing at defaults to now')

  const raw = fs.readFileSync(paths.accountJournalFile, 'utf8')
  assert.equal(raw.endsWith('\n'), true)
  const parsed = raw.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(parsed.map((row) => row.seq), [1, 2, 3])
  assert.equal(parsed[0].batchId, 'batch_20261216-0600')
  assert.deepEqual(parsed[0].object, { bvid: B1, aid: 8047632, folderId: 3538925, folderTitle: '餐饮' })
  assert.equal(parsed[0].afterExpected.memberships.length, 2)

  // Corrupt line written in the middle of the file is skipped by append/read.
  fs.appendFileSync(paths.accountJournalFile, '{not json}\n', 'utf8')
  const fromRaw = readJournal(paths)
  assert.equal(fromRaw.ok, true)
  assert.equal(fromRaw.corruptLines, 1)
  assert.equal(fromRaw.total, 3)
  assert.deepEqual(fromRaw.entries.map((row) => row.seq), [3, 2, 1])

  const fourth = appendJournalEntry(paths, doneEntry({ idempotencyKey: 'idem-4' }), { now: NOW })
  assert.equal(fourth.ok, true)
  assert.equal(fourth.entry.seq, 4, 'seq continues after the highest valid entry')

  // Missing trailing newline: the next append starts a fresh line.
  const noNewlinePaths = makePaths(t)
  fs.writeFileSync(
    noNewlinePaths.accountJournalFile,
    JSON.stringify({ ...doneEntry(), seq: 7, at: NOW }),
    'utf8',
  )
  const afterNoNewline = appendJournalEntry(noNewlinePaths, doneEntry({ idempotencyKey: 'idem-8' }), { now: NOW })
  assert.equal(afterNoNewline.ok, true)
  assert.equal(afterNoNewline.entry.seq, 8)
  const reread = readJournal(noNewlinePaths)
  assert.equal(reread.ok, true)
  assert.equal(reread.total, 2)
  assert.deepEqual(reread.entries.map((row) => row.seq), [8, 7])
})

test('appendJournalEntry refuses credentials and invalid entry shapes', (t) => {
  const paths = makePaths(t)
  for (const secret of [
    { cookie: 'x' },
    { SESSDATA: 'abc' },
    { token: 'abc' },
    { object: { bvid: B1, csrf: 'abc' } },
    { error: { password: 'hunter2' } },
    { note: 'SESSDATA=leaked-value' },
  ]) {
    const refused = appendJournalEntry(paths, doneEntry({ ...secret, idempotencyKey: `s-${Math.random()}` }))
    assert.equal(refused.ok, false, JSON.stringify(secret))
    assert.equal(refused.code, 'CREDENTIAL_IN_PAYLOAD')
  }
  assert.equal(fs.existsSync(paths.accountJournalFile), false, 'nothing appended for refused entries')

  const noAction = appendJournalEntry(paths, { phase: 'done', at: NOW })
  assert.equal(noAction.ok, false)
  assert.equal(noAction.code, 'INVALID_JOURNAL_ENTRY')
  assert.ok(noAction.errors.some((row) => row.code === 'JOURNAL_ACTION'))

  const badPhase = appendJournalEntry(paths, doneEntry({ phase: 'middle' }))
  assert.equal(badPhase.ok, false)
  assert.ok(badPhase.errors.some((row) => row.code === 'JOURNAL_PHASE'))

  const badRequestSent = appendJournalEntry(paths, doneEntry({ requestSent: 'yes' }))
  assert.equal(badRequestSent.ok, false)
  assert.ok(badRequestSent.errors.some((row) => row.code === 'JOURNAL_REQUEST_SENT'))

  const badBvid = appendJournalEntry(paths, doneEntry({ object: { bvid: 'nope', folderId: 1 } }))
  assert.equal(badBvid.ok, false)
  assert.ok(badBvid.errors.some((row) => row.code === 'JOURNAL_OBJECT'))

  const badReversible = validateJournalEntry(doneEntry({ reversible: 'yes' }))
  assert.equal(badReversible.ok, false)
  assert.ok(badReversible.errors.some((row) => row.code === 'JOURNAL_REVERSIBLE'))

  assert.equal(fs.existsSync(paths.accountJournalFile), false)
})

test('foldJournalStatus pairs intent+done and marks dangling intents unknown', () => {
  const entries = [
    { seq: 1, phase: 'intent', batchId: 'b1', at: NOW, action: 'fav-add', object: { bvid: B1, folderId: 10 }, before: { memberships: [] }, afterExpected: { memberships: [10] }, requestSent: false, idempotencyKey: 'idem-a', reversible: true, planId: 'plan_a' },
    { seq: 2, phase: 'done', batchId: 'b1', at: NOW, action: 'fav-add', object: { bvid: B1, folderId: 10 }, afterExpected: { memberships: [10] }, requestSent: true, outcome: 'OK', httpStatus: 200, apiCode: 0, idempotencyKey: 'idem-a', reversible: true, planId: 'plan_a' },
    { seq: 3, phase: 'intent', batchId: 'b1', at: NOW, action: 'fav-remove', object: { bvid: B2, folderId: 10 }, before: { memberships: [10] }, afterExpected: { memberships: [] }, requestSent: false, idempotencyKey: 'idem-b', reversible: true, planId: 'plan_a' },
    { seq: 4, batchId: 'b2', at: NOW, action: 'folder-rename', object: { folderId: 10, folderTitle: '新名字' }, requestSent: true, outcome: 'OK', reversible: true },
  ]
  const folded = foldJournalStatus(entries)
  assert.equal(folded.length, 3)

  const settled = folded.find((row) => row.key === 'idem:idem-a')
  assert.equal(settled.settled, true)
  assert.equal(settled.outcome, 'OK')
  assert.equal(settled.requestSent, true)
  assert.equal(settled.httpStatus, 200)
  assert.equal(settled.apiCode, 0)
  assert.equal(settled.seq, 2)
  assert.equal(settled.intentSeq, 1)
  assert.equal(settled.doneSeq, 2)
  assert.equal(settled.before.memberships.length, 0)
  assert.equal(settled.planId, 'plan_a')

  const dangling = folded.find((row) => row.key === 'idem:idem-b')
  assert.equal(dangling.settled, false)
  assert.equal(dangling.requestSent, 'unknown')
  assert.equal(dangling.outcome, 'UNKNOWN')
  assert.equal(dangling.intentSeq, 3)
  assert.equal(dangling.doneSeq, null)
  assert.equal(dangling.seq, 3)
  assert.equal(dangling.httpStatus, null)

  const terminal = folded.find((row) => row.key.startsWith('batch:b2|'))
  assert.equal(terminal.settled, true, 'entries without phase are terminal')
  assert.equal(terminal.outcome, 'OK')
  assert.equal(terminal.requestSent, true)
  assert.equal(terminal.action, 'folder-rename')

  assert.deepEqual(foldJournalStatus([]), [])
  assert.deepEqual(foldJournalStatus(null), [])

  // Same batch without idempotency keys still pairs by action + object.
  const pairless = foldJournalStatus([
    { seq: 1, phase: 'intent', batchId: 'b3', action: 'fav-add', object: { bvid: B1, folderId: 10 }, afterExpected: { memberships: [10] } },
    { seq: 2, phase: 'intent', batchId: 'b3', action: 'fav-add', object: { bvid: B2, folderId: 10 }, afterExpected: { memberships: [10, 20] } },
    { seq: 3, phase: 'done', batchId: 'b3', action: 'fav-add', object: { bvid: B2, folderId: 10 }, requestSent: true, outcome: 'OK' },
  ])
  assert.equal(pairless.length, 2)
  const stillPending = pairless.find((row) => row.object.bvid === B1)
  const settledB2 = pairless.find((row) => row.object.bvid === B2)
  assert.equal(stillPending.settled, false)
  assert.equal(stillPending.requestSent, 'unknown')
  assert.equal(settledB2.settled, true)
  assert.equal(settledB2.outcome, 'OK')
})

test('buildRollbackPlan inverts fav-add/fav-remove/move and flags irreversible actions', () => {
  const entries = [
    doneEntry({ seq: 1, idempotencyKey: 'i1', action: 'fav-add', object: { bvid: B1, aid: 1, folderId: 10, folderTitle: '餐饮' }, afterExpected: { memberships: [10, 20] } }),
    doneEntry({ seq: 2, idempotencyKey: 'i2', action: 'fav-remove', object: { bvid: B2, aid: 2, folderId: 10 }, afterExpected: { memberships: [20] } }),
    doneEntry({ seq: 3, idempotencyKey: 'i3', action: 'folder-del', object: { folderId: 30, folderTitle: '旧夹' } }),
    doneEntry({ seq: 4, idempotencyKey: 'i4', action: 'move', object: { bvid: B1, from: 10, to: 20 } }),
    doneEntry({ seq: 5, idempotencyKey: 'i5', action: 'move', object: { bvid: B1 } }),
    { seq: 6, phase: 'intent', batchId: 'batch_20261216-0600', at: NOW, action: 'fav-add', object: { bvid: B1, folderId: 10 }, afterExpected: { memberships: [10, 20] }, requestSent: false, idempotencyKey: 'i6', reversible: true },
    doneEntry({ seq: 7, idempotencyKey: 'i7', action: 'fav-add', requestSent: false, outcome: 'REFUSED', object: { bvid: B1, folderId: 10 } }),
    doneEntry({ seq: 8, idempotencyKey: 'i8', action: 'follow', object: { bvid: B2 } }),
  ]
  const plan = buildRollbackPlan(entries)
  const bySeq = new Map(plan.map((item) => [item.reversalOfSeq, item]))
  assert.equal(bySeq.has(7), false, 'unsent refusal is skipped')

  const add = bySeq.get(1)
  assert.equal(add.action, 'fav-remove')
  assert.equal(add.reversible, true)
  assert.equal(add.object.folderId, 10)
  assert.equal(add.object.bvid, B1)
  assert.deepEqual(add.expectedMemberships, [10, 20])
  assert.deepEqual(add.afterExpected, { memberships: [10, 20] })

  const remove = bySeq.get(2)
  assert.equal(remove.action, 'fav-add')
  assert.equal(remove.reversible, true)
  assert.equal(remove.object.folderId, 10)

  const folderDel = bySeq.get(3)
  assert.equal(folderDel.reversible, false)
  assert.equal(folderDel.code, 'ROLLBACK_UNSUPPORTED')
  assert.equal(folderDel.action, 'folder-del')

  const move = bySeq.get(4)
  assert.equal(move.action, 'move')
  assert.equal(move.reversible, true)
  assert.equal(move.object.from, 20)
  assert.equal(move.object.to, 10)

  const badMove = bySeq.get(5)
  assert.equal(badMove.reversible, false)
  assert.equal(badMove.code, 'ROLLBACK_UNSUPPORTED')

  const unknown = bySeq.get(6)
  assert.equal(unknown.reversible, true)
  assert.equal(unknown.requestSent, 'unknown')
  assert.equal(unknown.action, 'fav-remove')

  const other = bySeq.get(8)
  assert.equal(other.reversible, false)
  assert.equal(other.code, 'ROLLBACK_UNSUPPORTED')

  assert.equal(plan.every((item) => Number.isInteger(item.reversalOfSeq) && typeof item.action === 'string' && item.object && Array.isArray(item.expectedMemberships)), true)
})

test('buildRollbackPlan skips reversals and already-reversed entries', () => {
  const entries = [
    doneEntry({ seq: 1, idempotencyKey: 'i1', action: 'fav-add', object: { bvid: B1, folderId: 10 }, afterExpected: { memberships: [10] } }),
    doneEntry({ seq: 2, idempotencyKey: 'i2', action: 'fav-add', object: { bvid: B2, folderId: 10 }, afterExpected: { memberships: [10] } }),
    doneEntry({ seq: 3, idempotencyKey: 'i3', action: 'fav-remove', reversalOf: 1, object: { bvid: B1, folderId: 10 } }),
    doneEntry({ seq: 4, idempotencyKey: 'i4', action: 'fav-remove', reversalOf: 2, outcome: 'FAILED', requestSent: true, object: { bvid: B2, folderId: 10 } }),
  ]
  const plan = buildRollbackPlan(entries)
  const seqs = plan.map((item) => item.reversalOfSeq)
  assert.equal(seqs.includes(3), false, 'reversal entries are never re-planned')
  assert.equal(seqs.includes(4), false)
  assert.equal(seqs.includes(1), false, 'entry reversed with outcome OK is skipped')
  assert.equal(seqs.includes(2), true, 'failed reversal leaves the original eligible')
  const original = plan.find((item) => item.reversalOfSeq === 2)
  assert.equal(original.action, 'fav-remove')
  assert.equal(original.reversible, true)
})

test('checkRollbackPrecondition requires current memberships to match afterExpected', () => {
  const item = { reversalOfSeq: 1, action: 'fav-remove', expectedMemberships: [10, 20] }
  assert.deepEqual(checkRollbackPrecondition(item, { memberships: [20, 10] }), { ok: true })
  assert.deepEqual(checkRollbackPrecondition(item, { memberships: ['10', 20] }), { ok: true })
  assert.deepEqual(checkRollbackPrecondition(item, [10, 20]), { ok: true })
  assert.deepEqual(checkRollbackPrecondition({ afterExpected: { memberships: [10] } }, { memberships: [10] }), { ok: true })

  const missing = checkRollbackPrecondition(item, { memberships: [10] })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'ROLLBACK_STALE')
  assert.deepEqual(missing.diffs, { missing: ['20'], extra: [] })

  const extra = checkRollbackPrecondition(item, { memberships: [10, 20, 30] })
  assert.equal(extra.ok, false)
  assert.equal(extra.code, 'ROLLBACK_STALE')
  assert.deepEqual(extra.diffs, { missing: [], extra: ['30'] })

  const both = checkRollbackPrecondition(item, { memberships: [20, 99] })
  assert.deepEqual(both.diffs, { missing: ['10'], extra: ['99'] })

  const unavailable = checkRollbackPrecondition(item, null)
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'ROLLBACK_STALE')
  assert.deepEqual(unavailable.diffs.missing, ['10', '20'])
})

test('readJournal pages newest-first with seq cursors', (t) => {
  const paths = makePaths(t)
  for (let index = 1; index <= 5; index += 1) {
    const saved = appendJournalEntry(paths, doneEntry({ idempotencyKey: `idem-${index}`, action: index % 2 ? 'fav-add' : 'fav-remove' }), { now: NOW })
    assert.equal(saved.ok, true)
  }
  const empty = readJournal(makePaths(t))
  assert.deepEqual(empty, { ok: true, entries: [], nextCursor: null, total: 0, corruptLines: 0 })

  const firstPage = readJournal(paths, { limit: 2 })
  assert.equal(firstPage.ok, true)
  assert.deepEqual(firstPage.entries.map((row) => row.seq), [5, 4])
  assert.equal(firstPage.total, 5)
  assert.equal(firstPage.nextCursor, 4)
  assert.equal(firstPage.corruptLines, 0)

  const secondPage = readJournal(paths, { limit: 2, cursor: firstPage.nextCursor })
  assert.deepEqual(secondPage.entries.map((row) => row.seq), [3, 2])
  assert.equal(secondPage.nextCursor, 2)

  const lastPage = readJournal(paths, { limit: 2, cursor: '2' })
  assert.deepEqual(lastPage.entries.map((row) => row.seq), [1])
  assert.equal(lastPage.nextCursor, null)
  assert.equal(lastPage.total, 5)

  const all = readJournal(paths, { limit: 100 })
  assert.deepEqual(all.entries.map((row) => row.seq), [5, 4, 3, 2, 1])
  assert.equal(all.nextCursor, null)
  assert.equal(all.entries[0].idempotencyKey, 'idem-5')
})

test('upsertBatch / readBatches persist and merge the batch index', (t) => {
  const paths = makePaths(t)
  assert.deepEqual(readBatches(paths), { ok: true, schemaVersion: 2, batches: [], updatedAt: null })

  const first = upsertBatch(paths, {
    batchId: 'batch_20261216-0600',
    planId: 'plan_1',
    kind: 'organize',
    items: [{ seq: 1, action: 'fav-add', ok: true }],
    reversible: true,
  }, { now: NOW })
  assert.equal(first.ok, true)
  assert.equal(first.batch.status, 'pending')
  assert.equal(first.batch.createdAt, NOW)
  assert.equal(first.batch.kind, 'organize')
  assert.equal(first.batch.reversible, true)
  assert.equal(first.batches.length, 1)

  const second = upsertBatch(paths, {
    batchId: 'batch_20261216-0600',
    status: 'done',
    items: [{ seq: 1, action: 'fav-add', ok: true }, { seq: 2, action: 'fav-remove', ok: true }],
    reversible: true,
    rolledBackAt: '2026-12-16T06:10:00.000Z',
  }, { now: '2026-12-16T06:05:00.000Z' })
  assert.equal(second.ok, true)
  assert.equal(second.batch.createdAt, NOW, 'createdAt is preserved on upsert')
  assert.equal(second.batch.status, 'done')
  assert.equal(second.batch.items.length, 2)
  assert.equal(second.batch.rolledBackAt, '2026-12-16T06:10:00.000Z')
  assert.equal(second.batches.length, 1)

  const third = upsertBatch(paths, {
    batchId: 'batch_20261216-0601',
    kind: 'rollback',
    status: 'partial',
    items: [],
    reversible: false,
  }, { now: '2026-12-16T06:01:00.000Z' })
  assert.equal(third.ok, true)
  assert.deepEqual(third.batches.map((row) => row.batchId), ['batch_20261216-0600', 'batch_20261216-0601'])

  const onDisk = JSON.parse(fs.readFileSync(paths.accountBatchesFile, 'utf8'))
  assert.equal(onDisk.schemaVersion, BATCHES_SCHEMA_VERSION)
  assert.equal(onDisk.batches.length, 2)
  const reread = readBatches(paths)
  assert.equal(reread.ok, true)
  assert.equal(reread.batches.length, 2)
  assert.equal(reread.updatedAt, '2026-12-16T06:01:00.000Z')
  assert.equal(reread.batches.find((row) => row.batchId === 'batch_20261216-0601').kind, 'rollback')

  const badStatus = upsertBatch(paths, { batchId: 'batch_bad', status: 'weird' })
  assert.equal(badStatus.ok, false)
  assert.equal(badStatus.code, 'INVALID_BATCH')
  assert.ok(badStatus.errors.some((row) => row.code === 'BATCH_STATUS'))

  const badId = upsertBatch(paths, { batchId: '../escape' })
  assert.equal(badId.ok, false)
  assert.equal(badId.code, 'INVALID_BATCH')
  assert.ok(badId.errors.some((row) => row.code === 'BATCH_ID'))

  const secret = upsertBatch(paths, { batchId: 'batch_secret', cookie: 'x' })
  assert.equal(secret.ok, false)
  assert.equal(secret.code, 'INVALID_BATCH')
  assert.ok(secret.errors.some((row) => row.code === 'CREDENTIAL_IN_PAYLOAD'))

  fs.writeFileSync(paths.accountBatchesFile, '{ broken')
  const corrupt = readBatches(paths)
  assert.equal(corrupt.ok, false)
  assert.equal(corrupt.code, 'BATCHES_CORRUPT')
})