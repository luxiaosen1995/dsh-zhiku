import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { canonicalJson, sha256Hex } from '../src/contracts.js'
import {
  BREAKER_COOLDOWN_MS,
  GRANT_CHALLENGE_TTL_MS,
  JITTER_MS,
  MAX_BATCH_OBJECTS,
  createGatekeeper,
} from '../src/gates.js'

const T0 = Date.parse('2026-12-10T00:00:00.000Z')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-gates-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function enable(gatekeeper, mid = 42) {
  const first = await gatekeeper.beginGrant({ mid })
  assert.equal(first.ok, true, JSON.stringify(first))
  const second = await gatekeeper.confirmGrant({ challengeId: first.challengeId, mid })
  assert.equal(second.ok, true, JSON.stringify(second))
  return second
}

function makeGatekeeper(transport, overrides = {}) {
  let sequence = 0
  return createGatekeeper({
    accountMid: 42,
    transport,
    sleep: async () => {},
    random: () => 0,
    now: () => T0,
    idGenerator: () => `id-${++sequence}`,
    ...overrides,
  })
}

test('two separate backend confirmations create a verifiable persistent grant; a single request cannot', async (t) => {
  const dir = tempDir(t)
  const gatesPath = path.join(dir, 'gates.json')
  const grantsPath = path.join(dir, 'grants.json')
  const journalPath = path.join(dir, 'account.json')
  const calls = []
  const transport = async (call) => {
    calls.push(call)
    return { status: 200 }
  }
  const first = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath, accountMid: undefined })

  // No caller-supplied mid and no auth provider is refused.
  const noMid = await first.beginGrant({})
  assert.equal(noMid.code, 'AUTH_REQUIRED')
  assert.equal(noMid.ok, false)
  // Flags on the first call are still only the first confirmation: they can
  // issue a challenge but the gate stays off until a separate confirm call.
  const attempted = await first.beginGrant({ mid: 42, confirm: true, secondConfirmed: true })
  assert.equal(attempted.ok, true)
  assert.equal(attempted.status, 'awaiting_second_confirmation')
  assert.equal(first.getGates().accountWrites, false)

  const begun = await first.beginGrant({ mid: '42' })
  assert.equal(begun.ok, true)
  assert.equal(begun.status, 'awaiting_second_confirmation')
  assert.equal(begun.confirmations, 1)
  assert.equal(typeof begun.challengeId, 'string')
  assert.equal(begun.firstConfirmedAt, new Date(T0).toISOString())
  assert.equal(begun.expiresAt, new Date(T0 + 5 * 60 * 1000).toISOString())
  assert.equal(GRANT_CHALLENGE_TTL_MS, 300_000)
  assert.equal(first.getGates().accountWrites, false)
  assert.equal(fs.existsSync(gatesPath), false)
  const waiting = first.getGrantStatus()
  assert.equal(waiting.active, false)
  assert.equal(waiting.pending.expired, false)
  assert.equal(waiting.pending.firstConfirmedAt, new Date(T0).toISOString())

  const booleanOnly = await first.confirmGrant({ mid: 42, confirm: true })
  assert.equal(booleanOnly.ok, false)
  assert.equal(booleanOnly.code, 'GRANT_CHALLENGE_INVALID')
  const wrong = await first.confirmGrant({ challengeId: 'wrong', mid: 42 })
  assert.equal(wrong.code, 'GRANT_CHALLENGE_INVALID')
  const wrongMid = await first.confirmGrant({ challengeId: begun.challengeId, mid: 77 })
  assert.equal(wrongMid.code, 'GRANT_ACCOUNT_MISMATCH')
  assert.equal(first.getGates().accountWrites, false)

  const confirmed = await first.confirmGrant({ challengeId: begun.challengeId, mid: 42 })
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed))
  assert.equal(confirmed.status, 'active')
  assert.equal(confirmed.accountMid, 42)
  assert.equal(confirmed.confirmations.length, 2)
  assert.deepEqual(confirmed.confirmations.map((row) => row.stage), [1, 2])
  assert.equal(first.getGates().accountWrites, true)
  assert.equal(first.getGrantStatus().active, true)
  assert.equal(readGatesFile(gatesPath).accountWrites, true)
  const rawGrant = JSON.parse(fs.readFileSync(grantsPath, 'utf8'))
  assert.equal(rawGrant.grants.length, 1)
  assert.equal(rawGrant.grants[0].status, 'active')
  assert.equal(rawGrant.grants[0].confirmations.length, 2)
  assert.equal(rawGrant.pending, null)
  assert.equal(JSON.stringify(rawGrant).includes('SESSDATA'), false)

  // The challenge was consumed: replaying confirm cannot create another grant.
  const replay = await first.confirmGrant({ challengeId: begun.challengeId, mid: 42 })
  assert.equal(replay.ok, false)
  const again = await first.beginGrant({ mid: 42 })
  assert.equal(again.code, 'GRANT_ALREADY_ACTIVE')

  // Persisted grant survives a restart and no per-write confirmation is needed.
  const second = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath })
  assert.equal(second.getGates().accountWrites, true)
  assert.equal(second.getGrantStatus().grantId, confirmed.grantId)
  const write = await second.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(write.ok, true)
  assert.equal(calls.length, 1)

  const revoked = second.revokeGrant('user')
  assert.equal(revoked.ok, true)
  assert.equal(revoked.revoked, true)
  assert.equal(revoked.authorization.active, false)
  assert.equal(second.getGates().accountWrites, false)
  assert.equal(readGatesFile(gatesPath).accountWrites, false)
  const rawAfter = JSON.parse(fs.readFileSync(grantsPath, 'utf8'))
  assert.equal(rawAfter.grants[0].status, 'revoked')
  assert.equal(rawAfter.grants[0].revokedBy, 'user')
  const third = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath })
  assert.equal(third.getGates().accountWrites, false)
  const afterRevoke = await third.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(afterRevoke.code, 'TOTAL_GATE_OFF')
  assert.equal(calls.length, 1)
})

function readGatesFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('grant challenge expires after five minutes; begin again issues a fresh one; old raw true needs reauthorisation', async (t) => {
  let now = T0
  const gatekeeper = makeGatekeeper(async () => ({ status: 200 }), { now: () => now })
  const begun = await gatekeeper.beginGrant({ mid: 42 })
  now += GRANT_CHALLENGE_TTL_MS
  const expired = await gatekeeper.confirmGrant({ challengeId: begun.challengeId, mid: 42 })
  assert.equal(expired.ok, false)
  assert.equal(expired.code, 'GRANT_CHALLENGE_EXPIRED')
  assert.equal(gatekeeper.getGates().accountWrites, false)
  assert.equal(gatekeeper.getGrantStatus().pending, null)
  const fresh = await gatekeeper.beginGrant({ mid: 42 })
  assert.equal(fresh.ok, true)
  assert.notEqual(fresh.challengeId, begun.challengeId)
  now += GRANT_CHALLENGE_TTL_MS - 1
  const ok = await gatekeeper.confirmGrant({ challengeId: fresh.challengeId, mid: 42 })
  assert.equal(ok.ok, true)

  // Legacy gates.json with true and no grant record is effective off.
  const dir = tempDir(t)
  const gatesPath = path.join(dir, 'gates.json')
  const grantsPath = path.join(dir, 'grants.json')
  fs.writeFileSync(gatesPath, JSON.stringify({ schemaVersion: 1, accountWrites: true, allowDownloads: true, noteMaking: true }))
  const legacy = makeGatekeeper(async () => ({ status: 200 }), { gatesPath, grantsPath })
  assert.equal(legacy.getGates().accountWrites, false)
  assert.equal(legacy.getGrantStatus().legacyNeedsReauthorization, true)
  const blocked = await legacy.executeBatch({ action: 'follow', objects: [{ mid: 1 }] })
  assert.equal(blocked.code, 'TOTAL_GATE_OFF')
  assert.equal(blocked.requestSent, false)
  const enabled = await enable(legacy)
  assert.equal(enabled.ok, true)
  assert.equal(legacy.getGrantStatus().legacyNeedsReauthorization, false)
})

test('auth callback binds both confirmations and every send to the logged-in mid; switching accounts revokes', async (t) => {
  let session = { authenticated: false, mid: null }
  const calls = []
  const gatekeeper = makeGatekeeper(
    async (call) => {
      calls.push(call)
      return { status: 200 }
    },
    { auth: () => session, gatesPath: path.join(tempDir(t), 'gates.json') },
  )
  assert.equal((await gatekeeper.beginGrant({ mid: 42 })).code, 'AUTH_REQUIRED')
  session = { authenticated: true, mid: 42 }
  const first = await gatekeeper.beginGrant({ mid: 42 })
  assert.equal(first.ok, true)
  session = { authenticated: true, mid: 77 }
  const mismatch = await gatekeeper.confirmGrant({ challengeId: first.challengeId, mid: 77 })
  assert.equal(mismatch.code, 'GRANT_ACCOUNT_MISMATCH')
  session = { authenticated: true, mid: 42 }
  const confirmed = await gatekeeper.confirmGrant({ challengeId: first.challengeId, mid: 42 })
  assert.equal(confirmed.ok, true)
  const ok = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 7 }] })
  assert.equal(ok.ok, true)
  assert.equal(calls.length, 1)

  // A transiently unavailable login blocks the write but keeps the grant.
  session = { authenticated: false, mid: null }
  const missing = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 8 }] })
  assert.equal(missing.code, 'AUTH_REQUIRED')
  assert.equal(calls.length, 1)
  assert.equal(gatekeeper.getGates().accountWrites, true)
  session = { authenticated: true, mid: 42 }
  assert.equal((await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 8 }] })).ok, true)
  assert.equal(calls.length, 2)

  // Another account must not inherit the old account's authorisation.
  session = { authenticated: true, mid: 99 }
  const switched = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 10 }] })
  assert.equal(switched.ok, false)
  assert.equal(switched.code, 'GRANT_ACCOUNT_MISMATCH')
  assert.equal(switched.requestSent, false)
  assert.equal(calls.length, 2)
  assert.equal(gatekeeper.getGates().accountWrites, false)
  assert.equal(gatekeeper.getGrantStatus().active, false)
  assert.equal(gatekeeper.getGrantStatus().breaker.open, false)
})

test('direct gate toggles cannot bypass the grant; revoke clears pending challenges', async () => {
  const gatekeeper = makeGatekeeper(async () => ({ status: 200 }))
  assert.throws(
    () => gatekeeper.setGate('accountWrites', true),
    (error) => error.code === 'TWO_STEP_REQUIRED',
  )
  assert.equal(gatekeeper.setGate('noteMaking', false).noteMaking, false)
  assert.equal(gatekeeper.getGates().accountWrites, false)
  await gatekeeper.beginGrant({ mid: 42 })
  assert.notEqual(gatekeeper.getGrantStatus().pending, null)
  gatekeeper.revokeGrant('logout')
  assert.equal(gatekeeper.getGrantStatus().pending, null)
  const confirm = await gatekeeper.confirmGrant({ challengeId: 'anything', mid: 42 })
  assert.equal(confirm.code, 'GRANT_CHALLENGE_INVALID')
})

test('executeBatch sends ordered objects serially with per-item 2-5s jitter and counts', async (t) => {
  const calls = []
  const delays = []
  let active = 0
  let maxActive = 0
  const vals = [0, 0.5, 1]
  let randomIndex = 0
  const gatekeeper = makeGatekeeper(
    async (call) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      calls.push(call.object)
      await new Promise((resolve) => setTimeout(resolve, 8))
      active -= 1
      return { status: 200, data: { okFor: call.object } }
    },
    {
      random: () => vals[randomIndex++],
      sleep: async (ms) => {
        delays.push(ms)
      },
      journalPath: path.join(tempDir(t), 'account.json'),
    },
  )
  await enable(gatekeeper)
  const result = await gatekeeper.executeBatch({
    action: 'follow',
    objects: [{ mid: 11 }, { mid: 12 }, { mid: 13 }],
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(result.counts, { total: 3, succeeded: 3, failed: 0, cancelled: 0, unknown: 0, unconfirmed: 0, alreadyApplied: 0 })
  assert.deepEqual(calls, [{ mid: 11 }, { mid: 12 }, { mid: 13 }])
  assert.equal(maxActive, 1)
  assert.equal(delays.length, 3)
  assert.ok(delays.every((ms) => ms >= JITTER_MS.min && ms <= JITTER_MS.max), JSON.stringify(delays))
  assert.deepEqual(delays, [2000, 3500, 5000])
  assert.deepEqual(result.results.map((item) => item.index), [0, 1, 2])
  assert.ok(result.results.every((item) => item.ok && item.status === 'succeeded' && item.requestSent === true && item.retried === false))
  assert.deepEqual(result.results[0].data, { okFor: { mid: 11 } })
  assert.match(result.results[0].targetHash, /^[0-9a-f]{20}$/)
  assert.equal(result.results[0].journal.targetHash, result.results[0].targetHash)
  assert.equal(result.requestSent, true)
})

test('ordinary business rejection continues; partial success is reported item by item', async () => {
  const calls = []
  const gatekeeper = makeGatekeeper(async (call) => {
    calls.push(call.object.mid)
    if (call.object.mid === 12) return { ok: false, requestSent: false, code: 'BILI_BUSINESS_REJECTED', message: '目标不存在' }
    return { status: 200, data: { done: call.object.mid } }
  })
  await enable(gatekeeper)
  const result = await gatekeeper.executeBatch({ action: 'follow', objects: [11, 12, 13].map((mid) => ({ mid })) })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'partial')
  assert.deepEqual(calls, [11, 12, 13])
  assert.deepEqual(result.counts, { total: 3, succeeded: 2, failed: 1, cancelled: 0, unknown: 0, unconfirmed: 0, alreadyApplied: 0 })
  assert.deepEqual(result.results.map((item) => item.status), ['succeeded', 'rejected', 'succeeded'])
  assert.equal(result.results[1].requestSent, false)
  assert.equal(result.results[1].code, 'BILI_BUSINESS_REJECTED')
  assert.equal(result.results[2].ok, true)
})

test('unknown or unconfirmed outcome stops the batch, cancels remaining without sending, and preserves snapshots', async () => {
  let calls = 0
  const gatekeeper = makeGatekeeper(async (call) => {
    calls += 1
    const before = { present: call.object.mid === 1 ? 'unknown' : 'unconfirmed' }
    if (call.object.mid === 1) {
      return { ok: false, requestSent: 'unknown', outcome: 'unknown', code: 'TIMEOUT', before, afterExpected: { present: true } }
    }
    return { ok: false, requestSent: true, outcome: 'unconfirmed', code: 'READBACK_MISMATCH', before, afterExpected: { present: false }, afterActual: { present: true }, tagId: 33, data: { internal: true } }
  })
  await enable(gatekeeper)
  const unknown = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }, { mid: 3 }] })
  assert.equal(unknown.status, 'failed')
  assert.equal(calls, 1)
  assert.equal(unknown.results[0].status, 'unknown')
  assert.equal(unknown.results[0].requestSent, 'unknown')
  assert.deepEqual(unknown.results[0].transport, { before: { present: 'unknown' }, afterExpected: { present: true } })
  assert.deepEqual(unknown.results.slice(1).map((item) => [item.status, item.code, item.requestSent]), [
    ['cancelled', 'PREVIOUS_OUTCOME_UNKNOWN', false],
    ['cancelled', 'PREVIOUS_OUTCOME_UNKNOWN', false],
  ])
  assert.equal(unknown.counts.unknown, 1)
  assert.equal(unknown.counts.cancelled, 2)
  assert.equal(calls, 1)

  const unconfirmed = await gatekeeper.executeBatch({ action: 'group-move', objects: [{ fid: 2 }, { fid: 3 }] })
  assert.equal(calls, 2)
  assert.equal(unconfirmed.status, 'failed')
  assert.equal(unconfirmed.results[0].status, 'unconfirmed')
  assert.equal(unconfirmed.counts.unconfirmed, 1)
  assert.deepEqual(unconfirmed.results[0].transport, {
    before: { present: 'unconfirmed' },
    afterExpected: { present: false },
    afterActual: { present: true },
    tagId: 33,
  })
  assert.deepEqual(unconfirmed.results[0].data, { internal: true })
  assert.equal(unconfirmed.results[1].status, 'cancelled')
  assert.equal(unconfirmed.results[1].code, 'PREVIOUS_OUTCOME_UNCONFIRMED')
  assert.equal(unconfirmed.results[1].stoppedByIndex, 0)
})

test('412/429 opens the ten-minute breaker, cancels remaining items and blocks later batches without sending', async () => {
  let now = T0
  let calls = 0
  let next = { status: 429 }
  const gatekeeper = makeGatekeeper(
    async () => {
      calls += 1
      return next
    },
    { now: () => now },
  )
  await enable(gatekeeper)
  const first = await gatekeeper.executeBatch({ action: 'fav-add', objects: ['a', 'b', 'c'] })
  assert.equal(first.ok, false)
  assert.equal(first.status, 'failed')
  assert.equal(calls, 1)
  assert.equal(first.results[0].code, 'HTTP_429')
  assert.equal(first.results[0].status, 'rejected')
  assert.equal(first.results[0].breakerOpen, true)
  assert.equal(first.results[0].breakerResumeAt, now + BREAKER_COOLDOWN_MS)
  assert.equal(BREAKER_COOLDOWN_MS, 600_000)
  assert.deepEqual(first.results.slice(1).map((item) => [item.status, item.code, item.requestSent]), [
    ['cancelled', 'CIRCUIT_OPEN', false],
    ['cancelled', 'CIRCUIT_OPEN', false],
  ])
  assert.equal(first.results[1].stoppedByIndex, 0)
  assert.equal(gatekeeper.status().breaker.open, true)

  const blocked = await gatekeeper.executeBatch({ action: 'fav-add', objects: ['d', 'e'] })
  assert.equal(blocked.status, 'cancelled')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.requestSent, false)
  assert.equal(calls, 1)
  assert.ok(blocked.results.every((item) => item.code === 'CIRCUIT_OPEN' && item.requestSent === false))

  now += BREAKER_COOLDOWN_MS - 1
  assert.equal(gatekeeper.status().breaker.open, true)
  now += 2
  assert.equal(gatekeeper.status().breaker.open, false)
  next = { status: 200 }
  const recovered = await gatekeeper.executeBatch({ action: 'fav-add', objects: ['f'] })
  assert.equal(recovered.ok, true)
  assert.equal(calls, 2)
})

test('an apiCode risk-control equivalent also opens the breaker', async () => {
  let calls = 0
  const gatekeeper = makeGatekeeper(async () => {
    calls += 1
    return { ok: false, apiCode: -412, requestSent: true, code: 'RISK_CONTROL' }
  })
  await enable(gatekeeper)
  const result = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }] })
  assert.equal(calls, 1)
  assert.equal(result.results[0].code, 'HTTP_412')
  assert.equal(result.results[1].code, 'CIRCUIT_OPEN')
})

test('revoking during jitter cancels every unsent item; revoking during an in-flight call keeps that result and cancels the rest', async () => {
  const calls = []
  let releaseSleep
  let firstSleep = true
  const sleeping = new Promise((resolve) => {
    releaseSleep = resolve
  })
  const delays = []
  const gatekeeper = makeGatekeeper(
    async (call) => {
      calls.push(call.object)
      return { status: 200 }
    },
    {
      sleep: async (ms) => {
        delays.push(ms)
        if (firstSleep) {
          firstSleep = false
          await sleeping
        }
      },
    },
  )
  await enable(gatekeeper)
  const pending = gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }, { mid: 3 }] })
  // Wait until the first item is inside its jitter sleep.
  while (delays.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
  const revoked = gatekeeper.revokeGrant('user')
  assert.equal(revoked.ok, true)
  releaseSleep()
  const cancelled = await pending
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(calls.length, 0)
  assert.equal(cancelled.requestSent, false)
  assert.deepEqual(cancelled.results.map((item) => [item.status, item.code, item.requestSent]), [
    ['cancelled', 'AUTHORIZATION_REVOKED', false],
    ['cancelled', 'AUTHORIZATION_REVOKED', false],
    ['cancelled', 'AUTHORIZATION_REVOKED', false],
  ])

  // Re-enable and use a transport that stays in flight for the first object.
  const calls2 = []
  let releaseTransport
  let firstCall = true
  const inFlight = new Promise((resolve) => {
    releaseTransport = resolve
  })
  const second = makeGatekeeper(
    async (call) => {
      calls2.push(call.object.mid)
      if (firstCall) {
        firstCall = false
        await inFlight
      }
      return { status: 200 }
    },
  )
  await enable(second)
  const running = second.executeBatch({ action: 'follow', objects: [{ mid: 21 }, { mid: 22 }] })
  while (calls2.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
  second.revokeGrant('user')
  releaseTransport()
  const mixed = await running
  assert.equal(mixed.status, 'partial')
  assert.deepEqual(calls2, [21])
  assert.deepEqual(mixed.results.map((item) => [item.status, item.code, item.requestSent]), [
    ['succeeded', 'OK', true],
    ['cancelled', 'AUTHORIZATION_REVOKED', false],
  ])
  assert.equal(mixed.counts.succeeded, 1)
  assert.equal(mixed.counts.cancelled, 1)
})

test('already-applied transport results succeed without a send and are counted separately', async () => {
  const calls = []
  const gatekeeper = makeGatekeeper(async (call) => {
    calls.push(call)
    return { ok: true, alreadyApplied: true, requestSent: false, code: 'ALREADY_APPLIED', before: { following: true }, afterExpected: { following: true } }
  })
  await enable(gatekeeper)
  const result = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 5 }, { mid: 6 }] })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 2)
  assert.ok(result.results.every((item) => item.ok && item.status === 'succeeded' && item.alreadyApplied === true && item.requestSent === false && item.code === 'ALREADY_APPLIED'))
  assert.equal(result.counts.alreadyApplied, 2)
  assert.equal(result.counts.succeeded, 2)
  assert.equal(result.requestSent, false)
})

test('batch validation rejects the whole input before transport; credential-shaped fields never send', async () => {
  const calls = []
  const gatekeeper = makeGatekeeper(async (call) => {
    calls.push(call)
    return { status: 200 }
  })
  await enable(gatekeeper)
  const nonArray = await gatekeeper.executeBatch({ action: 'follow', objects: { mid: 1 } })
  assert.equal(nonArray.code, 'OBJECTS_REQUIRED')
  const empty = await gatekeeper.executeBatch({ action: 'follow', objects: [] })
  assert.equal(empty.code, 'OBJECT_REQUIRED')
  const tooMany = await gatekeeper.executeBatch({ action: 'follow', objects: Array.from({ length: MAX_BATCH_OBJECTS + 1 }, (_, mid) => ({ mid })) })
  assert.equal(tooMany.code, 'BATCH_TOO_LARGE')
  assert.equal(tooMany.received, 101)
  const badAction = await gatekeeper.executeBatch({ action: 'like-video', objects: [{ mid: 1 }] })
  assert.equal(badAction.code, 'ACTION_NOT_ALLOWED')
  const badTarget = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { cookie: 'SESSDATA=secret' }] })
  assert.equal(badTarget.code, 'CREDENTIAL_IN_PAYLOAD')
  assert.equal(badTarget.index, 1)
  const badPayload = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }], payload: { csrf: 'abc' } })
  assert.equal(badPayload.code, 'CREDENTIAL_IN_PAYLOAD')
  const badKey = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }], idempotencyKey: '   ' })
  assert.equal(badKey.code, 'IDEMPOTENCY_KEY_INVALID')
  const notArrayTarget = await gatekeeper.executeBatch({ action: 'follow', objects: [[{ mid: 1 }]] })
  assert.equal(notArrayTarget.code, 'OBJECT_TYPE')
  assert.equal(calls.length, 0)

  const narrow = makeGatekeeper(async (call) => {
    calls.push(call)
    return { status: 200 }
  }, { supportedActions: ['fav-add'] })
  await enable(narrow)
  const unsupported = await narrow.executeBatch({ action: 'follow', objects: [{ mid: 1 }] })
  assert.equal(unsupported.code, 'UNSUPPORTED_TRANSPORT_ACTION')
  assert.equal(calls.length, 0)
})

test('local idempotency replays same payload without sending, rejects conflicts and in-progress duplicates, and persists across restart', async (t) => {
  const dir = tempDir(t)
  const gatesPath = path.join(dir, 'gates.json')
  const grantsPath = path.join(dir, 'grants.json')
  const idempotencyPath = path.join(dir, 'idem.json')
  const calls = []
  let release
  let holdFirst = true
  const held = new Promise((resolve) => {
    release = resolve
  })
  const gatekeeper = makeGatekeeper(async (call) => {
    calls.push(call.object.mid)
    if (holdFirst) {
      holdFirst = false
      await held
    }
    return { status: 200, data: { privateServerBlob: 'do-not-ledger' } }
  }, { gatesPath, grantsPath, idempotencyPath })
  await enable(gatekeeper)
  const firstPromise = gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 7 }, { mid: 8 }], idempotencyKey: 'key-one' })
  while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 0))
  const during = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 7 }, { mid: 8 }], idempotencyKey: 'key-one' })
  assert.equal(during.code, 'IDEMPOTENCY_IN_PROGRESS')
  assert.equal(calls.length, 1)
  release()
  const first = await firstPromise
  assert.equal(first.ok, true)
  assert.equal(first.batchId, 'id-5')
  assert.equal(calls.length, 2)
  const rawLedger = fs.readFileSync(idempotencyPath, 'utf8')
  assert.equal(rawLedger.includes('do-not-ledger'), false)
  assert.equal(rawLedger.includes('"mid"'), false)
  assert.equal(rawLedger.includes('SESSDATA'), false)

  const replayGatekeeper = makeGatekeeper(async (call) => {
    calls.push(call.object.mid)
    return { status: 200 }
  }, { gatesPath, grantsPath, idempotencyPath })
  assert.equal(replayGatekeeper.getGates().accountWrites, true)
  const replay = await replayGatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 7 }, { mid: 8 }], idempotencyKey: 'key-one' })
  assert.equal(replay.ok, true)
  assert.equal(replay.replayed, true)
  assert.equal(replay.requestSent, false)
  assert.equal(calls.length, 2)
  assert.equal(replay.results.length, 2)
  assert.equal(replay.results[0].data, undefined)
  const conflict = await replayGatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 8 }, { mid: 7 }], idempotencyKey: 'key-one' })
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT')
  assert.equal(calls.length, 2)
  const differentAction = await replayGatekeeper.executeBatch({ action: 'unfollow', objects: [{ mid: 7 }, { mid: 8 }], idempotencyKey: 'key-one' })
  assert.equal(differentAction.code, 'IDEMPOTENCY_CONFLICT')
  assert.equal(calls.length, 2)
  // A new key is a new explicitly requested operation.
  const next = await replayGatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 7 }, { mid: 8 }], idempotencyKey: 'key-two' })
  assert.equal(next.ok, true)
  assert.equal(calls.length, 4)
})

test('unknown idempotent outcome refuses replay until read-only reconciliation; even then the same key never resends', async (t) => {
  const dir = tempDir(t)
  const idempotencyPath = path.join(dir, 'idem.json')
  let calls = 0
  const gatekeeper = makeGatekeeper(async () => {
    calls += 1
    return { ok: false, requestSent: 'unknown', outcome: 'unknown', code: 'TIMEOUT' }
  }, { idempotencyPath })
  await enable(gatekeeper)
  const first = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }], idempotencyKey: 'uncertain' })
  assert.equal(first.status, 'failed')
  assert.equal(first.results[0].status, 'unknown')
  assert.equal(calls, 1)
  const refused = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }], idempotencyKey: 'uncertain' })
  assert.equal(refused.code, 'IDEMPOTENCY_UNRESOLVED')
  assert.equal(calls, 1)
  const bad = gatekeeper.markReconciled({ mid: 42, idempotencyKey: 'uncertain', resolution: 'resolved' })
  assert.equal(bad.ok, false)
  const stillBad = gatekeeper.markReconciled({ mid: 42, idempotencyKey: 'uncertain', resolution: 'unresolved' })
  assert.equal(stillBad.ok, true)
  assert.equal(stillBad.record.unresolved, true)
  const refusedAgain = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }], idempotencyKey: 'uncertain' })
  assert.equal(refusedAgain.code, 'IDEMPOTENCY_UNRESOLVED')
  assert.equal(calls, 1)
  const marked = gatekeeper.markReconciled({ mid: 42, idempotencyKey: 'uncertain', resolution: 'applied' })
  assert.equal(marked.ok, true)
  const after = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }], idempotencyKey: 'uncertain' })
  assert.equal(after.replayed, true)
  assert.equal(after.ok, false)
  assert.equal(calls, 1)
  const fresh = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 2 }], idempotencyKey: 'after-reconcile-new-key' })
  assert.equal(fresh.ok, false)
  assert.equal(fresh.requestSent, 'unknown')
  assert.equal(calls, 2)
})

test('interrupted ledger reservations become reconcile-only unknown outcomes, and an unresolved check keeps blocking replay', async (t) => {
  const dir = tempDir(t)
  const idempotencyPath = path.join(dir, 'idem.json')
  const fingerprint = sha256Hex(canonicalJson({ action: 'follow', objects: [{ mid: 1 }], payload: null }))
  fs.writeFileSync(idempotencyPath, JSON.stringify({
    schemaVersion: 1,
    records: [{
      key: 'crashed-key', accountMid: 42, action: 'follow', fingerprint, batchId: 'crashed-batch',
      state: 'running', startedAt: new Date(T0).toISOString(), endedAt: null, unresolved: false, result: null,
    }],
  }))
  let calls = 0
  const gatekeeper = makeGatekeeper(async () => {
    calls += 1
    return { status: 200 }
  }, { idempotencyPath })
  await enable(gatekeeper)
  const blocked = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }], idempotencyKey: 'crashed-key' })
  assert.equal(blocked.code, 'IDEMPOTENCY_UNRESOLVED')
  assert.equal(calls, 0)
  const status = gatekeeper.status()
  assert.equal(status.idempotencyRecords, 1)
  const marked = gatekeeper.markReconciled({ mid: 42, idempotencyKey: 'crashed-key', resolution: 'applied' })
  assert.equal(marked.ok, true)
  assert.equal(marked.record.unresolved, false)
  const replay = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }], idempotencyKey: 'crashed-key' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.ok, false)
  assert.equal(replay.results[0].code, 'PROCESS_INTERRUPTED')
  assert.equal(calls, 0)
})

test('finalized-item and before-send hooks receive sanitized snapshots; a veto blocks the write and remaining items', async () => {
  const seen = []
  const calls = []
  const gatekeeper = makeGatekeeper(async (call) => {
    calls.push(call.object.mid)
    if (call.object.mid === 2) return { ok: false, requestSent: 'unknown', code: 'TIMEOUT', before: { relation: 'none' }, afterExpected: { relation: 'following' }, authHeader: 'do-not-copy' }
    return { status: 200, data: [{ tagId: 5 }], before: { relation: 'none' }, afterExpected: { relation: 'following' }, mid: call.object.mid, oldName: '旧名', authHeader: 'do-not-copy' }
  }, {
    onItem: (item) => {
      seen.push({ object: item.object, status: item.status, transport: item.transport })
    },
  })
  await enable(gatekeeper)
  const result = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }, { mid: 3 }] })
  assert.equal(result.status, 'partial')
  assert.equal(calls.length, 2)
  assert.equal(seen.length, 3)
  assert.deepEqual(seen[0].object, { mid: 1 })
  assert.deepEqual(seen[0].transport, { before: { relation: 'none' }, afterExpected: { relation: 'following' }, mid: 1, oldName: '旧名' })
  assert.equal(seen[0].transport.authHeader, undefined)
  assert.equal(seen[1].status, 'unknown')
  assert.deepEqual(seen[1].transport, { before: { relation: 'none' }, afterExpected: { relation: 'following' } })
  assert.deepEqual(seen[2], { object: { mid: 3 }, status: 'cancelled', transport: undefined })
  assert.deepEqual(result.results[0].transport, { before: { relation: 'none' }, afterExpected: { relation: 'following' }, mid: 1, oldName: '旧名' })
  assert.deepEqual(result.results[0].data, [{ tagId: 5 }])

  const events = []
  const secondCalls = []
  const vetoed = makeGatekeeper(async (call) => {
    secondCalls.push(call.object.mid)
    return { status: 200 }
  })
  await enable(vetoed)
  const veto = await vetoed.executeBatch({
    action: 'follow',
    objects: [{ mid: 31 }, { mid: 32 }],
    onEvent: async (event) => {
      events.push(event.type + ':' + event.index)
      if (event.type === 'before-send' && event.index === 0) return { ok: false, code: 'JOURNAL_WRITE_FAILED', message: 'intent log unavailable' }
      return { ok: true }
    },
  })
  assert.equal(veto.ok, false)
  assert.equal(veto.status, 'cancelled')
  assert.deepEqual(events, ['before-send:0'])
  assert.equal(secondCalls.length, 0)
  assert.deepEqual(veto.results.map((item) => [item.status, item.code, item.requestSent]), [
    ['cancelled', 'JOURNAL_WRITE_FAILED', false],
    ['cancelled', 'JOURNAL_WRITE_FAILED', false],
  ])
})
