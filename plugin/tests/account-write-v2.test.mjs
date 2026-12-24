/**
 * Account write v2 behavior tests: persistent two-step grant, ordered batches,
 * destructive-action journal snapshots, read-only reconciliation, conditional
 * rollback and shared single-flight favourite sync. No network: every
 * transport is an injected in-memory double.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createAccount } from '../src/account.js'
import { createStore } from '../src/store.js'
import { resolvePaths } from '../src/paths.js'

const NOW = () => new Date('2026-12-20T08:00:00.000Z')
const MID = 10086
const B1 = 'BV1cZWu6ZENJ'
const B2 = 'BV1Gx411c7hQ'

function createV2(t, options = {}) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-v2-'))
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }))
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  const state = {
    writes: [], reads: [], mid: options.mid ?? MID, authenticated: options.authenticated !== false,
    groups: [], relations: {}, watchItem: null, ...(options.state ?? {}),
  }
  const transport = {
    authStatus: async () => state.authenticated
      ? { ok: true, authenticated: true, mid: state.mid, uname: '测试账号', requestSent: true }
      : { ok: false, authenticated: false, code: 'AUTH_REQUIRED', requestSent: true, message: '未登录' },
    write: async (call) => {
      state.writes.push({ action: call.action, object: call.object })
      if (typeof options.write === 'function') return options.write(call, state)
      return { ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true }
    },
    relationStatus: async (input) => {
      state.reads.push({ action: 'relationStatus', input })
      if (typeof options.relationStatus === 'function') return options.relationStatus(input, state)
      const following = state.relations[input.mid] === true
      return { ok: true, action: 'relation_status', mid: input.mid, attribute: 0, following, followedByTarget: false, mutual: false, special: false, blocked: false, requestSent: true }
    },
    listRelationGroups: async () => {
      state.reads.push({ action: 'listRelationGroups' })
      if (typeof options.listRelationGroups === 'function') return options.listRelationGroups(state)
      return { ok: true, action: 'relation_groups', groups: state.groups.map((g) => ({ ...g })), requestSent: true }
    },
    getUserRelationGroups: async (input) => {
      state.reads.push({ action: 'getUserRelationGroups', input })
      if (typeof options.getUserRelationGroups === 'function') return options.getUserRelationGroups(input, state)
      return { ok: false, code: 'NOT_FOUND', requestSent: true }
    },
    getRelationTagMembers: async (input) => {
      state.reads.push({ action: 'getRelationTagMembers', input })
      if (typeof options.getRelationTagMembers === 'function') return options.getRelationTagMembers(input, state)
      return { ok: false, code: 'NOT_FOUND', requestSent: true }
    },
    lookupWatchLater: async (input) => {
      state.reads.push({ action: 'lookupWatchLater', input })
      if (typeof options.lookupWatchLater === 'function') return options.lookupWatchLater(input, state)
      return { ok: true, action: 'lookupWatchLater', present: state.watchItem !== null, item: state.watchItem, complete: true, requestSent: true }
    },
    listWatchLater: async (input) => {
      state.reads.push({ action: 'listWatchLater', input })
      if (typeof options.listWatchLater === 'function') return options.listWatchLater(input, state)
      return { ok: true, action: 'toview_list', items: state.watchItem ? [state.watchItem] : [], total: state.watchItem ? 1 : 0, complete: true, truncated: false, requestSent: true }
    },
    favRead: async (input) => {
      state.reads.push({ action: 'favRead', input })
      if (typeof options.favRead === 'function') return options.favRead(input, state)
      return { ok: false, code: 'NOT_CONFIGURED', requestSent: false }
    },
  }
  const store = options.store === null ? null : createStore({ workspacePath, now: NOW })
  const account = createAccount({
    paths, config, bilibiliTransport: transport, store, now: NOW, sleep: async () => {}, random: () => 0,
    ...(options.accountOptions ?? {}),
  })
  return { account, state, paths, store, workspacePath }
}

async function activate(account) {
  const begun = await account.beginWriteGrant({ mid: MID })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const active = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid: MID })
  assert.equal(active.ok, true, JSON.stringify(active))
  return active
}

function followSuccess(call, following = true) {
  const mid = call.object.mid
  return {
    ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: call.action, mid,
    before: { mid, attribute: 0, following: !following, followedByTarget: false, mutual: false, special: false, blocked: false },
    afterExpected: { mid, following },
    afterActual: { mid, attribute: 0, following, followedByTarget: false, mutual: false, special: false, blocked: false },
  }
}

const unknownFollow = (call) => ({
  ok: false, code: 'NETWORK_UNKNOWN', outcome: 'unknown', requestSent: 'unknown', message: '连接中断，结果未知', action: call.action,
  mid: call.object.mid, before: { mid: call.object.mid, following: false }, afterExpected: { mid: call.object.mid, following: true },
})

test('persistent two-step grant enables writes without per-write confirm and revoke stops the next write', async (t) => {
  const h = createV2(t, { write: async (call) => followSuccess(call) })
  const initial = await h.account.getWriteGrantStatus()
  assert.equal(initial.ok, true)
  assert.equal(initial.authorization.active, false)
  assert.equal(initial.gates.accountWrites, false)
  assert.throws(() => h.account.setGate('accountWrites', true))
  const off = await h.account.writeAction({ action: 'follow', object: { mid: 777 } })
  assert.equal(off.ok, false)
  assert.equal(off.code, 'TOTAL_GATE_OFF')
  assert.equal(off.requestSent, false)
  assert.equal(h.state.writes.length, 0)

  const begun = await h.account.beginWriteGrant({ mid: MID })
  assert.equal(begun.ok, true)
  assert.equal(begun.status, 'awaiting_second_confirmation')
  assert.equal(typeof begun.challengeId, 'string')
  assert.equal(begun.authorization.active, false)
  const pending = await h.account.getWriteGrantStatus()
  assert.equal(pending.authorization.active, false)
  assert.equal(pending.authorization.pending.accountMid, MID)
  assert.equal(pending.authorization.pending.expired, false)
  assert.equal(typeof pending.authorization.pending.expiresAt, 'string')
  const stillOff = await h.account.writeAction({ action: 'follow', object: { mid: 777 } })
  assert.equal(stillOff.code, 'TOTAL_GATE_OFF')
  assert.equal(h.state.writes.length, 0)
  const bad = await h.account.confirmWriteGrant({ challengeId: 'wrong-challenge', mid: MID })
  assert.equal(bad.ok, false)
  assert.equal((await h.account.getWriteGrantStatus()).authorization.active, false)

  const active = await h.account.confirmWriteGrant({ challengeId: begun.challengeId, mid: MID })
  assert.equal(active.ok, true)
  assert.equal(active.status, 'active')
  assert.equal(typeof active.grantId, 'string')
  assert.equal(active.authorization.active, true)
  assert.equal(active.gates.accountWrites, true)
  assert.equal(fs.existsSync(h.paths.writeGrantsFile), true)
  const status = await h.account.getWriteGrantStatus()
  assert.equal(status.authorization.active, true)
  assert.equal(status.authorization.accountMid, MID)
  assert.equal(status.authorization.confirmations.length, 2)
  assert.deepEqual(status.authorization.confirmations.map((row) => row.stage), [1, 2])

  const first = await h.account.writeAction({ action: 'follow', object: { mid: 777 } })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.requestSent, true)
  assert.equal(first.code, 'OK')
  assert.equal(first.mid, 777)
  assert.equal(first.afterActual.following, true)
  assert.equal(first.accountJournal.batchId, first.batchId)
  assert.equal(Number.isSafeInteger(first.accountJournal.intentSeq), true)
  assert.equal(first.accountJournal.doneSeq, first.accountJournal.intentSeq + 1)
  assert.equal(first.accountJournal.reversible, true)
  assert.equal(first.accountJournal.reconciled, false)
  assert.equal(h.state.writes.length, 1)
  assert.deepEqual(h.state.writes[0].object, { mid: 777 })
  assert.equal(first.confirm, undefined)

  const journal = await h.account.accountJournal({})
  const folded = journal.folded.find((row) => row.operationId === first.accountJournal.operationId)
  assert.equal(folded.outcome, 'OK')
  assert.equal(folded.requestSent, true)
  assert.deepEqual(folded.afterActual.following, true)
  assert.equal(folded.grantId, active.grantId)

  const revoked = await h.account.revokeWriteGrant({ reason: 'test-revoke' })
  assert.equal(revoked.ok, true)
  assert.equal(revoked.code, 'GRANT_REVOKED')
  assert.equal(revoked.revoked, true)
  assert.equal(revoked.authorization.active, false)
  assert.equal(revoked.gates.accountWrites, false)
  const afterRevoke = await h.account.writeAction({ action: 'follow', object: { mid: 778 } })
  assert.equal(afterRevoke.code, 'TOTAL_GATE_OFF')
  assert.equal(afterRevoke.requestSent, false)
  assert.equal(h.state.writes.length, 1)
})

test('ordered batch continues past definite rejection and journals OK, ALREADY_APPLIED and rejected items', async (t) => {
  const script = [
    (call) => followSuccess(call),
    (call) => ({ ok: true, code: 'ALREADY_APPLIED', outcome: 'already-applied', alreadyApplied: true, requestSent: false, action: 'unfollow', before: { mid: call.object.mid, following: false }, afterActual: { mid: call.object.mid, following: false } }),
    (call) => ({ ok: false, code: 'FOLLOW_BLOCKED', outcome: 'rejected', requestSent: true, action: 'follow', message: '对方设置不允许关注', mid: call.object.mid, before: { mid: call.object.mid, following: false }, afterExpected: { mid: call.object.mid, following: true } }),
    (call) => followSuccess(call),
  ]
  const h = createV2(t, { write: async (call, state) => script[state.writes.length - 1](call) })
  await activate(h.account)
  const result = await h.account.writeAction({ action: 'follow', objects: [{ mid: 21 }, { mid: 22 }, { mid: 23 }, { mid: 24 }] })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'partial', JSON.stringify(result))
  assert.equal(result.retried, false)
  assert.deepEqual(result.counts, { total: 4, succeeded: 3, failed: 1, cancelled: 0, unknown: 0, unconfirmed: 0, alreadyApplied: 1 })
  assert.equal(result.results.length, 4)
  assert.deepEqual(h.state.writes.map((row) => row.object.mid), [21, 22, 23, 24])
  assert.deepEqual(result.results.map((row) => row.index), [0, 1, 2, 3])
  assert.equal(result.results[0].accountJournal.reversible, true)
  assert.equal(result.results[1].alreadyApplied, true)
  assert.equal(result.results[1].requestSent, false)
  assert.equal(result.results[1].accountJournal.reversible, false)
  assert.equal(result.results[2].ok, false)
  assert.equal(result.results[2].code, 'FOLLOW_BLOCKED')
  assert.equal(result.results[2].accountJournal.reversible, false)
  for (const item of result.results) {
    assert.equal(item.accountJournal.batchId, result.batchId)
    assert.equal(Number.isSafeInteger(item.accountJournal.doneSeq), true)
  }
  assert.equal(new Set(result.results.map((row) => row.accountJournal.operationId)).size, 4)
  const journal = await h.account.accountJournal({})
  const rows = result.results.map((item) => journal.folded.find((row) => row.operationId === item.accountJournal.operationId))
  assert.deepEqual(rows.map((row) => row.outcome), ['OK', 'ALREADY_APPLIED', 'FOLLOW_BLOCKED', 'OK'])
  assert.deepEqual(rows.map((row) => row.requestSent), [true, false, true, true])
  assert.deepEqual(rows[2].afterExpected, { mid: 23, following: true })
  const indexed = journal.batches.find((batch) => batch.batchId === result.batchId)
  assert.equal(indexed.status, 'partial')
  assert.equal(indexed.reversible, true)
  assert.equal(indexed.items.length, 4)
  assert.equal(indexed.items.every((row) => Number.isSafeInteger(row.seq)), true)
  const rawFile = fs.readFileSync(h.paths.accountJournalFile, 'utf8')
  assert.equal(rawFile.includes('SESSDATA'), false)
  assert.equal(rawFile.includes('bili_jct'), false)
})

test('unknown batch item stops remaining sends; read-only reconcile marks not-applied and then enables confirmed-only rollback', async (t) => {
  const h = createV2(t, {
    state: { relations: { 41: false, 42: false, 43: false } },
    write: async (call, state) => {
      if (state.writes.length === 1) { state.relations[call.object.mid] = true; return followSuccess(call) }
      if (state.writes.length === 2) { state.relations[42] = false; return unknownFollow(call) }
      if (call.action === 'unfollow') { state.relations[call.object.mid] = false; return followSuccess(call, false) }
      return followSuccess(call)
    },
  })
  await activate(h.account)
  const result = await h.account.writeAction({ action: 'follow', objects: [{ mid: 41 }, { mid: 42 }, { mid: 43 }] })
  assert.equal(result.status, 'partial', JSON.stringify(result))
  assert.equal(h.state.writes.length, 2, 'third item must never be sent after an unknown outcome')
  assert.deepEqual(h.state.writes.map((row) => row.object.mid), [41, 42])
  const [first, unknown, cancelled] = result.results
  assert.equal(first.ok, true)
  assert.equal(unknown.ok, false)
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.code, 'NETWORK_UNKNOWN')
  assert.equal(unknown.requestSent, 'unknown')
  assert.equal(unknown.accountJournal.reversible, false)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.code, 'PREVIOUS_OUTCOME_UNKNOWN')
  assert.equal(cancelled.requestSent, false)
  assert.equal(cancelled.accountJournal.reversible, false)
  assert.equal(Number.isSafeInteger(cancelled.accountJournal.doneSeq), true)
  assert.equal(result.counts.cancelled, 1)

  const journal = await h.account.accountJournal({})
  assert.equal(journal.folded.find((row) => row.operationId === unknown.accountJournal.operationId).outcome, 'UNKNOWN')
  assert.equal(journal.folded.find((row) => row.operationId === cancelled.accountJournal.operationId).outcome, 'CANCELLED')
  const blocked = await h.account.rollbackAccountBatch({ batchId: result.batchId })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'ROLLBACK_NEEDS_RECONCILE')
  assert.equal(blocked.requestSent, false)
  assert.equal(blocked.unknown.length, 1)
  assert.equal(blocked.unknown[0].seq, unknown.accountJournal.doneSeq)
  assert.equal(h.state.writes.length, 2)

  const reconciled = await h.account.reconcileAccountWrite({ seq: unknown.accountJournal.doneSeq })
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
  assert.equal(reconciled.classification, 'not-applied')
  assert.equal(reconciled.reconciled, true)
  assert.equal(reconciled.requestSent, false)
  assert.equal(reconciled.action, 'follow')
  assert.equal(reconciled.object.mid, 42)
  assert.equal(Number.isSafeInteger(reconciled.doneSeq), true)
  assert.equal(h.state.writes.length, 2, 'reconcile only reads')
  const after = await h.account.accountJournal({})
  const folded = after.folded.find((row) => row.operationId === unknown.accountJournal.operationId)
  assert.equal(folded.outcome, 'NOT_APPLIED')
  assert.equal(folded.reconciled, true)
  const indexed = after.batches.find((batch) => batch.batchId === result.batchId)
  assert.equal(indexed.items.find((row) => row.index === 1).ok, false)
  assert.equal(indexed.items.find((row) => row.index === 1).outcome, 'NOT_APPLIED')
  assert.equal(indexed.reversible, true, 'the earlier confirmed follow is still rollbackable')

  const rollback = await h.account.rollbackAccountBatch({ batchId: result.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.status, 'done')
  assert.equal(rollback.rolledBack.length, 1)
  assert.equal(rollback.rolledBack[0].action, 'unfollow')
  assert.equal(rollback.rolledBack[0].object.mid, 41)
  assert.equal(h.state.writes.length, 3)
  assert.deepEqual(h.state.writes[2], { action: 'unfollow', object: { mid: 41 } })
  const finalJournal = await h.account.accountJournal({})
  assert.equal(Boolean(finalJournal.batches.find((batch) => batch.batchId === result.batchId).rolledBackAt), true)
})

test('reconcile confirms an applied unknown write and rollback is permitted only after that confirmation', async (t) => {
  const h = createV2(t, {
    state: { relations: { 51: false } },
    write: async (call, state) => {
      if (state.writes.length === 1) { state.relations[51] = true; return unknownFollow(call) }
      if (call.action === 'unfollow') { state.relations[call.object.mid] = false; return followSuccess(call, false) }
      return followSuccess(call)
    },
  })
  await activate(h.account)
  const written = await h.account.writeAction({ action: 'follow', object: { mid: 51 } })
  assert.equal(written.ok, false)
  assert.equal(written.status, 'unknown')
  assert.equal(written.accountJournal.reversible, false)
  assert.equal((await h.account.rollbackAccountBatch({ batchId: written.batchId })).code, 'ROLLBACK_NEEDS_RECONCILE')
  assert.equal(h.state.writes.length, 1)

  assert.equal(Number.isSafeInteger(written.accountJournal.intentSeq), true, JSON.stringify(written))
  assert.deepEqual((await h.account.accountJournal({})).folded.map((row) => row.intentSeq), [written.accountJournal.intentSeq])
  const reconciled = await h.account.reconcileAccountWrite({ seq: written.accountJournal.intentSeq })
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
  assert.equal(reconciled.classification, 'confirmed')
  assert.equal(reconciled.reconciled, true)
  assert.equal(reconciled.action, 'follow')
  assert.equal(reconciled.observed.following, true)
  assert.equal(reconciled.entry.outcome, 'OK')
  assert.equal(h.state.writes.length, 1)
  const again = await h.account.reconcileAccountWrite({ seq: reconciled.seq })
  assert.equal(again.classification, 'confirmed')
  assert.equal(again.alreadyReconciled, true)
  assert.equal(h.state.writes.length, 1)
  const journal = await h.account.accountJournal({})
  const folded = journal.folded.find((row) => row.operationId === written.accountJournal.operationId)
  assert.equal(folded.outcome, 'OK')
  assert.equal(folded.reconciled, true)
  assert.equal(journal.batches.find((batch) => batch.batchId === written.batchId).items[0].ok, true)
  assert.equal(journal.batches.find((batch) => batch.batchId === written.batchId).reversible, true)
  assert.equal(journal.rollbackableBatches.some((batch) => batch.batchId === written.batchId), true)

  const rollback = await h.account.rollbackAccountBatch({ batchId: written.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.rolledBack[0].action, 'unfollow')
  assert.equal(rollback.rolledBack[0].object.mid, 51)
  assert.equal(rollback.lossyWarnings.length, 0)
  assert.equal(h.state.writes.length, 2)
  assert.equal(h.state.relations[51], false)
})

test('reconcile returns unresolved on read failure and never sends a compensating write', async (t) => {
  const h = createV2(t, {
    write: async (call, state) => state.writes.length === 1 ? unknownFollow(call) : followSuccess(call),
    relationStatus: async () => ({ ok: false, code: 'UPSTREAM_TIMEOUT', requestSent: 'unknown', message: '读回超时' }),
  })
  await activate(h.account)
  const written = await h.account.writeAction({ action: 'follow', object: { mid: 52 } })
  assert.equal(written.status, 'unknown')
  const reconciled = await h.account.reconcileAccountWrite({ operationId: written.accountJournal.operationId })
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.classification, 'unresolved')
  assert.equal(reconciled.reconciled, false)
  assert.equal(reconciled.requestSent, false)
  assert.equal(reconciled.reason, 'UPSTREAM_TIMEOUT')
  assert.equal(h.state.writes.length, 1)
  const journal = await h.account.accountJournal({})
  const folded = journal.folded.find((row) => row.operationId === written.accountJournal.operationId)
  assert.equal(folded.outcome, 'UNKNOWN')
  assert.equal(folded.reconciled, false)
  assert.equal((await h.account.rollbackAccountBatch({ batchId: written.batchId })).code, 'ROLLBACK_NEEDS_RECONCILE')
  assert.equal(h.state.writes.length, 1)
})

test('group-create records snapshots and its rollback deletes only the still-empty created group', async (t) => {
  const h = createV2(t, {
    state: { groups: [{ tagId: 1, name: '旧分组', memberCount: 2 }] },
    write: async (call, state) => {
      if (call.action === 'group-create') {
        state.groups.push({ tagId: 88, name: call.object.name, memberCount: 0 })
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-create',
          tagId: 88, groupId: 88, name: call.object.name,
          before: { name: call.object.name, groups: [{ tagId: 1, name: '旧分组', memberCount: 2 }] },
          afterExpected: { tagId: 88, name: call.object.name }, afterActual: { tagId: 88, name: call.object.name, memberCount: 0 },
        }
      }
      if (call.action === 'group-delete') {
        const index = state.groups.findIndex((g) => g.tagId === call.object.tagId)
        if (index < 0) return { ok: true, code: 'ALREADY_APPLIED', outcome: 'already-applied', alreadyApplied: true, requestSent: false }
        const [removed] = state.groups.splice(index, 1)
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-delete', tagId: 88, name: removed.name,
          before: { tagId: 88, name: removed.name, memberCount: 0, members: [], memberIds: [], group: removed },
          afterExpected: { tagId: 88, absent: true }, afterActual: { tagId: 88, exists: false },
        }
      }
      throw new Error('unexpected action ' + call.action)
    },
  })
  await activate(h.account)
  const made = await h.account.writeAction({ action: 'group-create', object: { name: '新分组' } })
  assert.equal(made.ok, true, JSON.stringify(made))
  assert.equal(made.tagId, 88)
  assert.equal(made.groupId, 88)
  assert.equal(made.name, '新分组')
  assert.equal(made.accountJournal.reversible, true)
  assert.deepEqual(made.before.groups.map((g) => g.tagId), [1])
  assert.equal(made.afterActual.memberCount, 0)
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === made.accountJournal.operationId)
  assert.equal(folded.object.tagId, 88)
  assert.equal(folded.afterExpected.name, '新分组')
  assert.equal(folded.afterActual.name, '新分组')
  assert.equal(folded.before.groups.length, 1)
  assert.equal(journal.batches.find((batch) => batch.batchId === made.batchId).reversible, true)

  const rolled = await h.account.rollbackAccountBatch({ batchId: made.batchId })
  assert.equal(rolled.ok, true, JSON.stringify(rolled))
  assert.equal(rolled.rolledBack.length, 1)
  assert.equal(rolled.rolledBack[0].action, 'group-delete')
  assert.equal(rolled.rolledBack[0].originalAction, 'group-create')
  assert.equal(rolled.rolledBack[0].object.tagId, 88)
  assert.deepEqual(h.state.groups.map((g) => g.tagId), [1])
  assert.deepEqual(h.state.writes.map((row) => row.action), ['group-create', 'group-delete'])
  assert.equal(h.state.writes[1].object.tagId, 88)
  journal = await h.account.accountJournal({})
  const reversal = journal.folded.find((row) => row.reversalOf === made.accountJournal.doneSeq)
  assert.equal(reversal.outcome, 'OK')
  assert.equal(reversal.action, 'group-delete')
  assert.equal((await h.account.rollbackAccountBatch({ batchId: made.batchId })).code, 'BATCH_ALREADY_ROLLED_BACK')
})

test('toview-remove rollback warns that re-adding is lossy and does not restore progress or add time', async (t) => {
  const original = { aid: 123, bvid: B1, progress: 42, addAt: 1700 }
  const h = createV2(t, {
    state: { watchItem: { ...original } },
    write: async (call, state) => {
      if (call.action === 'toview-remove') {
        const before = { bvid: B1, aid: 123, present: true, item: { ...state.watchItem } }
        state.watchItem = null
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'toview-remove', bvid: B1, aid: 123,
          before, afterExpected: { present: false }, afterActual: { present: false },
        }
      }
      if (call.action === 'toview-add') {
        state.watchItem = { aid: 123, bvid: call.object.bvid, progress: 0, addAt: 9999 }
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'toview-add', bvid: call.object.bvid, aid: 123,
          before: { bvid: call.object.bvid, aid: 123, present: false }, afterExpected: { bvid: call.object.bvid, aid: 123, present: true },
          afterActual: { present: true, item: { ...state.watchItem } },
        }
      }
      throw new Error('unexpected action ' + call.action)
    },
  })
  await activate(h.account)
  const removed = await h.account.writeAction({ action: 'toview-remove', object: { bvid: B1, aid: 123 } })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.equal(removed.bvid, B1)
  assert.equal(removed.accountJournal.reversible, true)
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === removed.accountJournal.operationId)
  assert.equal(folded.afterActual.present, false)
  assert.equal(folded.before.item.progress, 42)
  assert.equal(folded.before.item.addAt, 1700)
  assert.equal(h.state.watchItem, null)

  const rolled = await h.account.rollbackAccountBatch({ batchId: removed.batchId })
  assert.equal(rolled.ok, true, JSON.stringify(rolled))
  assert.equal(rolled.rolledBack.length, 1)
  assert.equal(rolled.rolledBack[0].action, 'toview-add')
  assert.equal(rolled.rolledBack[0].lossy, true)
  assert.match(rolled.rolledBack[0].warning, /进度/)
  assert.equal(rolled.lossyWarnings.length, 1)
  assert.equal(rolled.lossyWarnings[0].reversalOfSeq, removed.accountJournal.doneSeq)
  assert.match(rolled.warning, /有损/)
  assert.match(rolled.warning, /进度/)
  assert.equal(h.state.writes.length, 2)
  assert.deepEqual(h.state.writes[1], { action: 'toview-add', object: { bvid: B1 } })
  assert.equal(h.state.watchItem.present, undefined)
  assert.equal(h.state.watchItem.progress, 0, 'progress is explicitly not restored')
  assert.equal(h.state.watchItem.addAt, 9999, 'add time is explicitly not restored')
  journal = await h.account.accountJournal({})
  folded = journal.folded.find((row) => row.operationId === removed.accountJournal.operationId)
  assert.equal(folded.object.bvid, B1)
  assert.equal(folded.bid, undefined)
})

test('group-delete is journaled as irreversible and rollback refuses it without sending', async (t) => {
  const h = createV2(t, {
    state: { groups: [{ tagId: 9, name: '要删的组', memberCount: 1 }] },
    write: async (call, state) => {
      state.groups = state.groups.filter((g) => g.tagId !== 9)
      return {
        ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-delete', tagId: 9, name: '要删的组',
        before: { tagId: 9, name: '要删的组', memberCount: 1, members: [{ mid: 7, uname: '某人' }], memberIds: [7], group: { tagId: 9, name: '要删的组', memberCount: 1 } },
        afterExpected: { tagId: 9, absent: true }, afterActual: { tagId: 9, exists: false },
      }
    },
  })
  await activate(h.account)
  const deleted = await h.account.writeAction({ action: 'group-delete', object: { tagId: 9 } })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.tagId, 9)
  assert.equal(deleted.name, '要删的组')
  assert.equal(deleted.accountJournal.reversible, false)
  const journal = await h.account.accountJournal({})
  const folded = journal.folded.find((row) => row.operationId === deleted.accountJournal.operationId)
  assert.equal(folded.reversible, false)
  assert.equal(folded.before.memberIds[0], 7)
  assert.equal(folded.afterActual.exists, false)
  assert.equal(journal.batches.find((batch) => batch.batchId === deleted.batchId).reversible, false)
  const blocked = await h.account.rollbackAccountBatch({ batchId: deleted.batchId })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'ROLLBACK_UNSUPPORTED')
  assert.equal(blocked.requestSent, false)
  assert.equal(blocked.items[0].reversible, false)
  assert.match(blocked.items[0].reason, /不可逆/)
  assert.equal(h.state.writes.length, 1, 'irreversible deletion never triggers a write')
})

test('rollback preconditions detect later drift and do not send stale group-rename inverse', async (t) => {
  const h = createV2(t, {
    state: { groups: [{ tagId: 5, name: '旧名', memberCount: 2 }] },
    write: async (call, state) => {
      state.groups[0].name = '新名'
      return {
        ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-rename', tagId: 5, oldName: '旧名', newName: '新名', previousName: '旧名',
        before: { tagId: 5, name: '旧名' }, afterExpected: { tagId: 5, name: '新名' }, afterActual: { tagId: 5, name: '新名', memberCount: 2 },
      }
    },
  })
  await activate(h.account)
  const renamed = await h.account.writeAction({ action: 'group-rename', object: { tagId: 5, newName: '新名' } })
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(renamed.tagId, 5)
  assert.equal(renamed.previousName, '旧名')
  assert.equal(renamed.newName, '新名')
  assert.equal(renamed.accountJournal.reversible, true)
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === renamed.accountJournal.operationId)
  assert.equal(folded.object.previousName, '旧名')
  assert.equal(folded.object.newName, '新名')
  assert.equal(folded.afterActual.name, '新名')
  // Someone else renames the group after our write.
  h.state.groups[0].name = '被外部改成别的名字'
  const rollback = await h.account.rollbackAccountBatch({ batchId: renamed.batchId })
  assert.equal(rollback.ok, false)
  assert.equal(rollback.code, 'ROLLBACK_STALE')
  assert.equal(rollback.requestSent, false)
  assert.equal(rollback.stale.length, 1)
  assert.equal(rollback.stale[0].code, 'ROLLBACK_STALE')
  assert.equal(rollback.stale[0].reason, 'GROUP_NAME_CHANGED')
  assert.equal(rollback.items[0].executed, false)
  assert.equal(h.state.writes.length, 1, 'no inverse request may be sent when current state drifted')
  journal = await h.account.accountJournal({})
  assert.equal(journal.batches.find((batch) => batch.batchId === renamed.batchId).rolledBackAt, undefined)
})

test('rollback stops remaining inverses after an unknown result and sends no blind retry', async (t) => {
  const h = createV2(t, {
    state: { relations: { 61: true, 62: true } },
    write: async (call, state) => {
      if (call.action === 'follow') return followSuccess(call)
      if (call.action === 'unfollow' && call.object.mid === 62) {
        return { ok: false, code: 'ROLLBACK_NETWORK_UNKNOWN', outcome: 'unknown', requestSent: 'unknown', message: '撤销结果未知' }
      }
      if (call.action === 'unfollow') { state.relations[call.object.mid] = false; return followSuccess(call, false) }
      throw new Error('unexpected action ' + call.action)
    },
  })
  await activate(h.account)
  const batch = await h.account.writeAction({ action: 'follow', objects: [{ mid: 61 }, { mid: 62 }] })
  assert.equal(batch.ok, true, JSON.stringify(batch))
  assert.equal(h.state.writes.length, 2)
  const rollback = await h.account.rollbackAccountBatch({ batchId: batch.batchId })
  assert.equal(rollback.ok, false)
  assert.equal(rollback.status, 'failed')
  assert.equal(rollback.rolledBack.length, 0)
  assert.equal(h.state.writes.length, 3, 'only the first inverse is attempted; the second is cancelled')
  assert.deepEqual(h.state.writes.slice(2), [{ action: 'unfollow', object: { mid: 62 } }])
  const unknown = rollback.items.find((row) => row.reversalOfSeq === batch.results[1].accountJournal.doneSeq)
  const cancelled = rollback.items.find((row) => row.reversalOfSeq === batch.results[0].accountJournal.doneSeq)
  assert.equal(unknown.action, 'unfollow')
  assert.equal(unknown.executed, true)
  assert.equal(unknown.requestSent, 'unknown')
  assert.equal(rollback.requestSent, 'unknown')
  assert.equal(cancelled.action, 'unfollow')
  assert.equal(cancelled.code, 'ROLLBACK_CANCELLED')
  assert.equal(cancelled.executed, false)
  assert.equal(cancelled.requestSent, false)
  assert.equal(cancelled.stoppedBySeq, batch.results[1].accountJournal.doneSeq)
  assert.equal(h.state.relations[61], true)
  assert.equal(h.state.relations[62], true)
  const journal = await h.account.accountJournal({})
  assert.equal(journal.batches.find((row) => row.batchId === batch.batchId).rolledBackAt, undefined)
})

test('manual and automatic favorite sync share one in-flight run and settled listeners fire once', async (t) => {
  let release
  const gatePromise = new Promise((resolve) => { release = resolve })
  let readCalls = 0
  const h = createV2(t, {
    favRead: async () => {
      readCalls += 1
      if (readCalls === 1) await gatePromise
      return { ok: true, mid: MID, truncated: false, collections: [{ sourceId: 111, title: '测试夹', entries: [{ bvid: B1, aid: 117591288843426, title: '一条视频' }] }] }
    },
  })
  const events = []
  const off = h.account.onSyncSettled((event) => { events.push(event) })
  assert.equal(h.account.syncCollectionsShared, h.account.syncFavorites)
  const manual = h.account.syncFavorites({})
  assert.equal(h.account.isSyncInFlight(), true)
  assert.equal(h.account.isSyncing(), true)
  const autoA = h.account.syncFavorites({ source: 'auto', automatic: true, mid: MID, scheduledFor: '2026-12-20T08:00:00.000Z' })
  const autoB = h.account.syncCollectionsShared({ source: 'auto', automatic: true, forced: true, mid: MID })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(readCalls, 1, 'joined callers do not start another favourite read')
  assert.equal(events.length, 0)
  release()
  const [first, second, third] = await Promise.all([manual, autoA, autoB])
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.source, 'manual')
  assert.equal(typeof first.syncRunId, 'string')
  assert.equal(first.shared, undefined)
  assert.equal(first.joined, undefined)
  assert.equal(second.shared, true)
  assert.equal(second.joined, true)
  assert.equal(third.shared, true)
  assert.equal(third.joined, true)
  assert.equal(second.syncRunId, first.syncRunId)
  assert.equal(third.syncRunId, first.syncRunId)
  assert.equal(second.startedAt, first.startedAt)
  assert.equal(readCalls, 1)
  assert.equal(h.account.isSyncInFlight(), false)
  assert.equal(events.length, 1)
  assert.equal(events[0].runId, first.syncRunId)
  assert.equal(events[0].source, 'manual')
  const stored = h.store.listCollections ? h.store.listCollections() : null
  if (Array.isArray(stored)) assert.equal(stored.some((row) => row.sourceId === 111), true)
  off()
  const later = await h.account.syncFavorites({ source: 'auto', automatic: true, mid: MID })
  assert.equal(later.ok, true, JSON.stringify(later))
  assert.equal(later.source, 'auto')
  assert.notEqual(later.syncRunId, first.syncRunId)
  assert.equal(later.shared, undefined)
  assert.equal(readCalls, 2)
  assert.equal(events.length, 1, 'unsubscribe stops settled notifications')
})

test('group-move records full before/after membership sets and rollback restores the original set', async (t) => {
  const h = createV2(t, {
    state: { fid: 700, memberships: [1, 2], specialFollow: false },
    getUserRelationGroups: async (input, state) => ({
      ok: true, fid: input.fid, specialFollow: state.specialFollow, requestSent: true,
      memberships: [...state.memberships],
      groups: state.memberships.map((tagId) => ({ tagId, name: '分组' + tagId, memberCount: 1 })),
    }),
    write: async (call, state) => {
      const from = call.object.fromTagId
      const to = call.object.toTagId
      const before = [...state.memberships].sort((a, b) => a - b)
      state.memberships = state.memberships.filter((id) => id !== from)
      if (!state.memberships.includes(to)) state.memberships.push(to)
      state.memberships.sort((a, b) => a - b)
      const after = [...state.memberships]
      return {
        ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-move',
        fid: state.fid, fromTagId: from, toTagId: to, beforeTagIds: before, afterTagIds: after,
        before: { fid: state.fid, tagIds: before, specialFollow: false },
        afterExpected: { fid: state.fid, tagIds: after, specialFollow: false },
        afterActual: { fid: state.fid, tagIds: after },
      }
    },
  })
  await activate(h.account)
  const moved = await h.account.writeAction({ action: 'group-move', object: { fid: 700, fromTagId: 1, toTagId: 3 } })
  assert.equal(moved.ok, true, JSON.stringify(moved))
  assert.equal(moved.fid, 700)
  assert.equal(moved.fromTagId, 1)
  assert.equal(moved.toTagId, 3)
  assert.deepEqual(moved.beforeTagIds, [1, 2])
  assert.deepEqual(moved.afterTagIds, [2, 3])
  assert.deepEqual(moved.afterActual.tagIds, [2, 3])
  assert.equal(moved.accountJournal.reversible, true)
  assert.deepEqual(h.state.memberships, [2, 3])
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === moved.accountJournal.operationId)
  assert.equal(folded.object.fid, 700)
  assert.equal(folded.object.fromTagId, 1)
  assert.equal(folded.object.toTagId, 3)
  assert.deepEqual(folded.object.beforeTagIds, [1, 2])
  assert.deepEqual(folded.object.afterTagIds, [2, 3])
  assert.deepEqual(folded.before.tagIds, [1, 2])
  assert.deepEqual(folded.afterExpected.tagIds, [2, 3])
  assert.deepEqual(folded.afterActual.tagIds, [2, 3])

  const rollback = await h.account.rollbackAccountBatch({ batchId: moved.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.rolledBack.length, 1)
  assert.equal(rollback.rolledBack[0].action, 'group-move')
  assert.equal(rollback.rolledBack[0].originalAction, 'group-move')
  assert.equal(rollback.rolledBack[0].object.fromTagId, 3)
  assert.equal(rollback.rolledBack[0].object.toTagId, 1)
  assert.deepEqual(rollback.rolledBack[0].object.beforeTagIds, [2, 3])
  assert.deepEqual(rollback.rolledBack[0].object.afterTagIds, [1, 2])
  assert.deepEqual(h.state.memberships, [1, 2])
  assert.equal(h.state.writes.length, 2)
  assert.deepEqual(h.state.writes[1].object, { fid: 700, fromTagId: 3, toTagId: 1 })
  journal = await h.account.accountJournal({})
  folded = journal.folded.find((row) => row.operationId === moved.accountJournal.operationId)
  assert.equal(folded.reconciled, false)
  const reversal = journal.folded.find((row) => row.reversalOf === moved.accountJournal.doneSeq)
  assert.equal(reversal.action, 'group-move')
  assert.equal(reversal.outcome, 'OK')
})

test('group-rename rollback renames back only when the group still has the written name', async (t) => {
  const h = createV2(t, {
    state: { groups: [{ tagId: 5, name: '旧名', memberCount: 1 }] },
    write: async (call, state) => {
      const group = state.groups.find((g) => g.tagId === call.object.tagId)
      const previous = group.name
      group.name = call.object.newName
      return {
        ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-rename',
        tagId: 5, oldName: previous, newName: group.name, previousName: previous,
        before: { tagId: 5, name: previous }, afterExpected: { tagId: 5, name: group.name },
        afterActual: { tagId: 5, name: group.name, memberCount: group.memberCount },
      }
    },
  })
  await activate(h.account)
  const renamed = await h.account.writeAction({ action: 'group-rename', object: { tagId: 5, newName: '新名' } })
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(renamed.tagId, 5)
  assert.equal(renamed.oldName, '旧名')
  assert.equal(renamed.previousName, '旧名')
  assert.equal(renamed.newName, '新名')
  assert.equal(renamed.accountJournal.reversible, true)
  assert.equal(h.state.groups[0].name, '新名')
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === renamed.accountJournal.operationId)
  assert.equal(folded.object.tagId, 5)
  assert.equal(folded.object.newName, '新名')
  assert.equal(folded.object.previousName, '旧名')
  assert.equal(folded.before.name, '旧名')
  assert.equal(folded.afterExpected.name, '新名')
  assert.equal(folded.afterActual.name, '新名')

  const rollback = await h.account.rollbackAccountBatch({ batchId: renamed.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.rolledBack.length, 1)
  assert.equal(rollback.rolledBack[0].action, 'group-rename')
  assert.equal(rollback.rolledBack[0].originalAction, 'group-rename')
  assert.deepEqual(rollback.rolledBack[0].object, { tagId: 5, previousName: '新名', newName: '旧名' })
  assert.equal(h.state.groups[0].name, '旧名')
  assert.equal(h.state.writes.length, 2)
  assert.deepEqual(h.state.writes[1], { action: 'group-rename', object: { tagId: 5, newName: '旧名' } })
  journal = await h.account.accountJournal({})
  folded = journal.folded.find((row) => row.operationId === renamed.accountJournal.operationId)
  assert.equal(folded.object.previousName, '旧名')
  assert.equal(folded.object.newName, '新名')
  const reversal = journal.folded.find((row) => row.reversalOf === renamed.accountJournal.doneSeq)
  assert.equal(reversal.action, 'group-rename')
  assert.equal(reversal.outcome, 'OK')
})

test('toview-add rollback removes the added item only while its progress and add time are unchanged', async (t) => {
  const h = createV2(t, {
    state: { watchItem: null },
    write: async (call, state) => {
      if (call.action === 'toview-add') {
        const item = { aid: 321, bvid: call.object.bvid, progress: 5, addAt: 1111 }
        state.watchItem = item
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'toview-add', bvid: call.object.bvid, aid: 321,
          before: { bvid: call.object.bvid, aid: 321, present: false },
          afterExpected: { bvid: call.object.bvid, aid: 321, present: true },
          afterActual: { present: true, item: { ...item } },
        }
      }
      if (call.action === 'toview-remove') {
        const item = state.watchItem
        state.watchItem = null
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'toview-remove', bvid: call.object.bvid, aid: 321,
          before: { bvid: call.object.bvid, aid: 321, present: true, item: { ...item } },
          afterExpected: { bvid: call.object.bvid, aid: 321, present: false }, afterActual: { present: false },
        }
      }
      throw new Error('unexpected action ' + call.action)
    },
  })
  await activate(h.account)
  const added = await h.account.writeAction({ action: 'toview-add', object: { bvid: B2 } })
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.equal(added.bvid, B2)
  assert.equal(added.aid, 321)
  assert.equal(added.accountJournal.reversible, true)
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === added.accountJournal.operationId)
  assert.equal(folded.object.bvid, B2)
  assert.equal(folded.object.aid, 321)
  assert.equal(folded.before.present, false)
  assert.equal(folded.afterActual.present, true)
  assert.equal(folded.afterActual.item.progress, 5)
  assert.equal(folded.afterActual.item.addAt, 1111)
  assert.equal(h.state.watchItem.progress, 5)

  const rollback = await h.account.rollbackAccountBatch({ batchId: added.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.rolledBack.length, 1)
  assert.equal(rollback.rolledBack[0].action, 'toview-remove')
  assert.equal(rollback.rolledBack[0].originalAction, 'toview-add')
  assert.deepEqual(rollback.rolledBack[0].object, { bvid: B2, aid: 321 })
  assert.equal(h.state.watchItem, null)
  assert.equal(h.state.writes.length, 2)
  assert.equal(rollback.lossyWarnings.length, 0)
  journal = await h.account.accountJournal({})
  folded = journal.folded.find((row) => row.operationId === added.accountJournal.operationId)
  assert.equal(folded.afterActual.item.progress, 5)
  const reversal = journal.folded.find((row) => row.reversalOf === added.accountJournal.doneSeq)
  assert.equal(reversal.action, 'toview-remove')
  assert.equal(reversal.outcome, 'OK')
})

test('toview-add rollback is stale when watch progress changed after the write', async (t) => {
  const h = createV2(t, {
    state: { watchItem: null },
    write: async (call, state) => {
      const item = { aid: 321, bvid: call.object.bvid, progress: 5, addAt: 1111 }
      state.watchItem = item
      return {
        ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'toview-add', bvid: call.object.bvid, aid: 321,
        before: { bvid: call.object.bvid, aid: 321, present: false },
        afterExpected: { bvid: call.object.bvid, aid: 321, present: true }, afterActual: { present: true, item: { ...item } },
      }
    },
  })
  await activate(h.account)
  const added = await h.account.writeAction({ action: 'toview-add', object: { bvid: B2 } })
  assert.equal(added.ok, true)
  h.state.watchItem.progress = 99
  const rollback = await h.account.rollbackAccountBatch({ batchId: added.batchId })
  assert.equal(rollback.ok, false)
  assert.equal(rollback.code, 'ROLLBACK_STALE')
  assert.equal(rollback.stale[0].reason, 'ITEM_CHANGED')
  assert.equal(rollback.stale[0].field, 'progress')
  assert.equal(rollback.requestSent, false)
  assert.equal(h.state.writes.length, 1, 'changed watch progress blocks the inverse remove')
  assert.equal(h.state.watchItem.present, undefined)
})

test('revoking the grant during the pre-send jitter cancels the write and records only a cancelled terminal entry', async (t) => {
  let accountRef = null
  let revoked = false
  const h = createV2(t, {
    write: async (call) => followSuccess(call),
    accountOptions: {
      sleep: async () => {
        if (!revoked && accountRef) {
          revoked = true
          await accountRef.revokeWriteGrant({ reason: 'user-revoked-during-jitter' })
        }
      },
    },
  })
  accountRef = h.account
  await activate(h.account)
  const result = await h.account.writeAction({ action: 'follow', object: { mid: 81 } })
  assert.equal(revoked, true)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTHORIZATION_REVOKED')
  assert.equal(result.requestSent, false)
  assert.equal(result.status, 'cancelled')
  assert.equal(Number.isSafeInteger(result.accountJournal.doneSeq), true)
  assert.equal(result.accountJournal.reversible, false)
  assert.equal(result.accountJournal.intentSeq, null)
  assert.equal(h.state.writes.length, 0, 'transport is never called after revocation during jitter')
  const journal = await h.account.accountJournal({})
  assert.equal(journal.folded.length, 1)
  assert.equal(journal.folded[0].outcome, 'CANCELLED')
  assert.equal(journal.folded[0].requestSent, false)
  assert.equal(journal.folded[0].intentSeq, null)
  assert.equal(journal.entries.filter((row) => row.phase === 'intent').length, 0)
  assert.equal(journal.batches.find((batch) => batch.batchId === result.accountJournal.batchId).reversible, false)
})

test('legacy single-object idempotency replay returns a journal handle without writing again', async (t) => {
  const h = createV2(t, { write: async (call) => followSuccess(call) })
  await activate(h.account)
  const input = { action: 'follow', object: { mid: 71 }, idempotencyKey: 'idem-key-1' }
  const first = await h.account.writeAction(input)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.requestSent, true)
  assert.equal(Number.isSafeInteger(first.accountJournal.doneSeq), true)
  assert.equal(h.state.writes.length, 1)
  const before = await h.account.accountJournal({})
  const second = await h.account.writeAction(input)
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.replayed, true)
  assert.equal(second.requestSent, false)
  assert.equal(second.accountJournal.batchId, first.accountJournal.batchId)
  assert.equal(second.accountJournal.doneSeq, first.accountJournal.doneSeq)
  assert.equal(second.accountJournal.operationId, first.accountJournal.operationId)
  assert.equal(h.state.writes.length, 1, 'replay sends no transport request')
  const after = await h.account.accountJournal({})
  assert.equal(after.entries.length, before.entries.length)
  assert.equal(after.folded.length, 1)
  const conflict = await h.account.writeAction({ action: 'follow', object: { mid: 72 }, idempotencyKey: 'idem-key-1' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT')
  assert.equal(conflict.requestSent, false)
  assert.equal(h.state.writes.length, 1)
})

test('an unwritable journal vetoes the send before transport and reports no success', async (t) => {
  const h = createV2(t, { write: async (call) => followSuccess(call) })
  await activate(h.account)
  fs.mkdirSync(h.paths.accountJournalFile, { recursive: true })
  const result = await h.account.writeAction({ action: 'follow', object: { mid: 91 } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'JOURNAL_WRITE_FAILED')
  assert.equal(result.requestSent, false)
  assert.equal(result.accountJournal.doneSeq, null)
  assert.equal(result.accountJournal.reversible, false)
  assert.equal(h.state.writes.length, 0, 'no account request when durable intent cannot be written')
  assert.equal(result.counts.failed, 1)
  assert.equal(result.counts.cancelled, 0)
  assert.equal(result.results[0].ok, false)
  assert.equal(result.results[0].requestSent, false)
})

test('sync in flight makes organize return ACCOUNT_BUSY while another sync still joins', async (t) => {
  let release
  const gatePromise = new Promise((resolve) => { release = resolve })
  let reads = 0
  const h = createV2(t, {
    favRead: async () => {
      reads += 1
      if (reads === 1) await gatePromise
      return { ok: true, mid: MID, truncated: false, collections: [{ sourceId: 111, title: '测试夹', entries: [] }] }
    },
  })
  const first = h.account.syncFavorites({})
  await Promise.resolve()
  assert.equal(h.account.isSyncInFlight(), true)
  const organized = await h.account.organizeFavorites({})
  assert.equal(organized.ok, false)
  assert.equal(organized.code, 'ACCOUNT_BUSY')
  assert.equal(organized.action, 'organize_favorites')
  const second = h.account.syncFavorites({ source: 'auto', automatic: true, mid: MID })
  assert.equal(reads, 1)
  release()
  const [one, two] = await Promise.all([first, second])
  assert.equal(one.ok, true, JSON.stringify(one))
  assert.equal(two.ok, true)
  assert.equal(two.shared, true)
  assert.equal(two.syncRunId, one.syncRunId)
  assert.equal(reads, 1)
  assert.equal(h.account.isSyncInFlight(), false)
  const preview = await h.account.organizeFavorites({})
  assert.equal(preview.ok, true, 'locks are released once the shared sync settles')
})

test('unknown group-create is reconciled by unique new-group name, becomes rollbackable and then deletes the empty group', async (t) => {
  const h = createV2(t, {
    state: { groups: [{ tagId: 1, name: '旧分组', memberCount: 2 }] },
    write: async (call, state) => {
      if (call.action === 'group-create') {
        const before = state.groups.map((g) => ({ ...g }))
        state.groups.push({ tagId: 88, name: call.object.name, memberCount: 0 })
        return {
          ok: false, code: 'GROUP_CREATE_UNKNOWN', outcome: 'unknown', requestSent: 'unknown', action: 'group-create', message: '响应中断',
          name: call.object.name, before: { name: call.object.name, groups: before }, afterExpected: { name: call.object.name },
        }
      }
      if (call.action === 'group-delete') {
        const index = state.groups.findIndex((g) => g.tagId === call.object.tagId)
        if (index < 0) return { ok: true, code: 'ALREADY_APPLIED', outcome: 'already-applied', alreadyApplied: true, requestSent: false, action: 'group-delete' }
        const [removed] = state.groups.splice(index, 1)
        return {
          ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-delete', tagId: 88, name: removed.name,
          before: { tagId: 88, name: removed.name, memberCount: 0, members: [], memberIds: [], group: removed },
          afterExpected: { tagId: 88, absent: true }, afterActual: { tagId: 88, exists: false },
        }
      }
      throw new Error('unexpected action ' + call.action)
    },
  })
  await activate(h.account)
  const created = await h.account.writeAction({ action: 'group-create', object: { name: '新分组' } })
  assert.equal(created.ok, false)
  assert.equal(created.status, 'unknown')
  assert.equal(created.accountJournal.doneSeq > 0, true)
  assert.equal(h.state.writes.length, 1)
  let journal = await h.account.accountJournal({})
  let row = journal.folded.find((entry) => entry.operationId === created.accountJournal.operationId)
  assert.equal(row.outcome, 'UNKNOWN')
  assert.equal(row.object.tagId, undefined)
  assert.equal(journal.batches.find((batch) => batch.batchId === created.batchId).reversible, false)
  assert.equal((await h.account.rollbackAccountBatch({ batchId: created.batchId })).code, 'ROLLBACK_NEEDS_RECONCILE')
  assert.equal(h.state.writes.length, 1)

  const reconciled = await h.account.reconcileAccountWrite({ seq: created.accountJournal.doneSeq })
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
  assert.equal(reconciled.classification, 'confirmed')
  assert.equal(reconciled.reconciled, true)
  assert.equal(reconciled.object.tagId, 88)
  assert.equal(reconciled.object.name, '新分组')
  assert.equal(reconciled.observed.tagId, 88)
  assert.equal(reconciled.observed.memberCount, 0)
  assert.equal(h.state.writes.length, 1, 'reconcile reads groups only')
  journal = await h.account.accountJournal({})
  row = journal.folded.find((entry) => entry.operationId === created.accountJournal.operationId)
  assert.equal(row.outcome, 'OK')
  assert.equal(row.reconciled, true)
  assert.equal(row.object.tagId, 88)
  assert.equal(row.afterActual.tagId, 88)
  assert.equal(row.afterActual.memberCount, 0)
  const indexed = journal.batches.find((batch) => batch.batchId === created.batchId)
  assert.equal(indexed.status, 'done')
  assert.equal(indexed.reversible, true)
  assert.equal(indexed.items[0].object.tagId, 88)
  assert.equal(journal.rollbackableBatches.some((batch) => batch.batchId === created.batchId), true)

  const rollback = await h.account.rollbackAccountBatch({ batchId: created.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.rolledBack[0].action, 'group-delete')
  assert.equal(rollback.rolledBack[0].object.tagId, 88)
  assert.deepEqual(h.state.groups.map((g) => g.tagId), [1])
  assert.equal(h.state.writes.length, 2)
})

test('unfollow inverse rollback follows again only when the account is still unfollowed', async (t) => {
  const h = createV2(t, {
    state: { relations: { 111: true } },
    write: async (call, state) => {
      state.relations[call.object.mid] = call.action === 'follow'
      return followSuccess(call, state.relations[call.object.mid])
    },
  })
  await activate(h.account)
  const unfollowed = await h.account.writeAction({ action: 'unfollow', object: { mid: 111 } })
  assert.equal(unfollowed.ok, true, JSON.stringify(unfollowed))
  assert.equal(unfollowed.afterActual.following, false)
  assert.equal(unfollowed.accountJournal.reversible, true)
  assert.equal(h.state.relations[111], false)
  let journal = await h.account.accountJournal({})
  let folded = journal.folded.find((row) => row.operationId === unfollowed.accountJournal.operationId)
  assert.equal(folded.before.following, true)
  assert.equal(folded.afterActual.following, false)
  const rollback = await h.account.rollbackAccountBatch({ batchId: unfollowed.batchId })
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(rollback.rolledBack[0].action, 'follow')
  assert.equal(rollback.rolledBack[0].originalAction, 'unfollow')
  assert.equal(h.state.relations[111], true)
  assert.deepEqual(h.state.writes.map((row) => row.action), ['unfollow', 'follow'])
  journal = await h.account.accountJournal({})
  folded = journal.folded.find((row) => row.operationId === unfollowed.accountJournal.operationId)
  assert.equal(folded.afterActual.following, false)
  const reversal = journal.folded.find((row) => row.reversalOf === unfollowed.accountJournal.doneSeq)
  assert.equal(reversal.action, 'follow')
  assert.equal(reversal.outcome, 'OK')
})

test('group-create rollback is stale and sends nothing once someone joined the new group', async (t) => {
  const h = createV2(t, {
    state: { groups: [{ tagId: 1, name: '旧分组', memberCount: 2 }] },
    write: async (call, state) => {
      state.groups.push({ tagId: 88, name: call.object.name, memberCount: 0 })
      return {
        ok: true, httpStatus: 200, code: 'OK', outcome: 'succeeded', requestSent: true, action: 'group-create',
        tagId: 88, groupId: 88, name: call.object.name,
        before: { name: call.object.name, groups: [{ tagId: 1, name: '旧分组', memberCount: 2 }] },
        afterExpected: { tagId: 88, name: call.object.name }, afterActual: { tagId: 88, name: call.object.name, memberCount: 0 },
      }
    },
  })
  await activate(h.account)
  const made = await h.account.writeAction({ action: 'group-create', object: { name: '新分组' } })
  assert.equal(made.ok, true)
  h.state.groups.find((g) => g.tagId === 88).memberCount = 1
  const rollback = await h.account.rollbackAccountBatch({ batchId: made.batchId })
  assert.equal(rollback.ok, false)
  assert.equal(rollback.code, 'ROLLBACK_STALE')
  assert.equal(rollback.stale[0].reason, 'GROUP_NOT_EMPTY')
  assert.equal(rollback.requestSent, false)
  assert.equal(h.state.writes.length, 1)
  assert.equal(h.state.groups.some((g) => g.tagId === 88), true)
})
