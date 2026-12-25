import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createAccount } from '../src/account.js'
import { WRITE_ACTIONS, createGatekeeper } from '../src/gates.js'
import { resolvePaths } from '../src/paths.js'

const T0 = Date.parse('2026-12-10T00:00:00.000Z')
const ISO0 = new Date(T0).toISOString()
const ALL_ACTIONS = [...WRITE_ACTIONS]

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-grant-v2-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function ledgerPaths(t, prefix = '') {
  const dir = tempDir(t)
  return {
    dir,
    gatesPath: path.join(dir, `${prefix}gates.json`),
    grantsPath: path.join(dir, `${prefix}account-write-grants.json`),
    journalPath: path.join(dir, `${prefix}journal.json`),
  }
}

let sequence = 0

function makeGatekeeper(transport, overrides = {}) {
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

function legacyGrant(overrides = {}) {
  return {
    id: 'legacy-g1',
    accountMid: 42,
    actions: ALL_ACTIONS,
    status: 'active',
    createdAt: '2026-12-09T00:00:00.000Z',
    firstConfirmedAt: '2026-12-09T00:00:00.000Z',
    secondConfirmedAt: '2026-12-09T00:00:01.000Z',
    confirmations: [
      { stage: 1, at: '2026-12-09T00:00:00.000Z', requestId: 'r1' },
      { stage: 2, at: '2026-12-09T00:00:01.000Z', requestId: 'r2' },
    ],
    ...overrides,
  }
}

function legacyLedger(extra = {}) {
  return { schemaVersion: 1, updatedAt: ISO0, grants: [legacyGrant()], pending: null, ...extra }
}

function legacyPending() {
  return {
    tokenHash: 'a'.repeat(64),
    accountMid: 42,
    actions: ALL_ACTIONS,
    createdAt: ISO0,
    firstConfirmedAt: ISO0,
    expiresAt: new Date(T0 + 5 * 60 * 1000).toISOString(),
    requestId: 'pending-request',
  }
}

function writeGatesFile(file, values = {}) {
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, accountWrites: true, allowDownloads: true, noteMaking: true, ...values }))
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function readText(file) {
  return fs.readFileSync(file, 'utf8')
}

test('one confirmation enables the grant immediately; it persists across restart without gates.json and needs no second confirmation', async (t) => {
  const { gatesPath, grantsPath, journalPath } = ledgerPaths(t)
  const calls = []
  const transport = async (call) => { calls.push(call); return { status: 200 } }
  const first = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath })
  assert.equal(first.getGates().accountWrites, false)
  assert.equal(first.getGrantStatus().reason, 'not_enabled')
  assert.equal(first.getGrantStatus().active, false)

  const enabled = await first.enableGrant({ mid: 42, requestId: 'confirm-once-1' })
  assert.equal(enabled.ok, true, JSON.stringify(enabled))
  assert.equal(enabled.status, 'active')
  assert.equal(enabled.created, true)
  assert.equal(enabled.alreadyActive, false)
  assert.equal(enabled.accountMid, 42)
  assert.equal(typeof enabled.grantId, 'string')
  assert.equal(typeof enabled.confirmedAt, 'string')
  assert.deepEqual(enabled.actions, ALL_ACTIONS)
  assert.equal(enabled.authorization.active, true)
  assert.equal(enabled.authorization.reason, 'active')
  assert.equal(enabled.authorization.confirmations.length, 1)
  assert.equal(enabled.authorization.confirmations[0].stage, 'confirm')
  assert.equal(enabled.authorization.pending, null)
  assert.equal(calls.length, 0, 'enabling the grant never sends an account write')

  assert.equal(first.getGates().accountWrites, true)
  const ledger = readJson(grantsPath)
  assert.equal(ledger.schemaVersion, 2)
  assert.equal(ledger.grants.length, 1)
  assert.equal(ledger.grants[0].status, 'active')
  assert.equal(ledger.grants[0].accountMid, 42)
  assert.equal(ledger.grants[0].confirmationMode, 'single')
  assert.equal(ledger.grants[0].confirmations.length, 1)
  assert.equal(ledger.grants[0].confirmations[0].stage, 'confirm')
  assert.equal(ledger.pending, null)
  assert.equal(readText(grantsPath).includes('SESSDATA'), false)

  // The already-open grant lets writes through immediately, one transport call per write.
  const write = await first.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(write.ok, true, JSON.stringify(write))
  assert.equal(calls.length, 1)

  // A full restart loads the open grant from disk without any button, probe or confirmation.
  const second = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath })
  assert.equal(second.getGates().accountWrites, true)
  const status = second.getGrantStatus()
  assert.equal(status.active, true)
  assert.equal(status.reason, 'active')
  assert.equal(status.grantId, enabled.grantId)
  assert.equal(status.pending, null)
  const afterRestart = await second.authorizeWrite({ action: 'follow', object: { mid: 9002 } })
  assert.equal(afterRestart.ok, true)
  assert.equal(calls.length, 2)

  // gates.json is not an authority: flipping its deprecated mirror off changes nothing.
  writeGatesFile(gatesPath, { accountWrites: false })
  const third = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath })
  assert.equal(third.getGates().accountWrites, true)
  assert.equal(third.getGrantStatus().active, true)
  const mirrorIgnored = await third.authorizeWrite({ action: 'follow', object: { mid: 9003 } })
  assert.equal(mirrorIgnored.ok, true)
  assert.equal(calls.length, 3)
})

test('before the single confirmation nothing is written or enabled; direct setGate stays closed; repeat/double submit is idempotent', async (t) => {
  const { gatesPath, grantsPath, journalPath } = ledgerPaths(t)
  const calls = []
  const transport = async (call) => { calls.push(call); return { status: 200 } }
  const gatekeeper = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath, accountMid: 42 })
  const blocked = await gatekeeper.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'TOTAL_GATE_OFF')
  assert.equal(blocked.requestSent, false)
  assert.equal(calls.length, 0)
  assert.throws(() => gatekeeper.setGate('accountWrites', true), (error) => error.code === 'TWO_STEP_REQUIRED')
  assert.equal(gatekeeper.getGates().accountWrites, false)
  assert.equal(fs.existsSync(grantsPath), false, 'a refused attempt writes no grant')
  const batchBlocked = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }] })
  assert.equal(batchBlocked.ok, false)
  assert.equal(batchBlocked.code, 'TOTAL_GATE_OFF')
  assert.equal(calls.length, 0)

  // Logged out: one confirmation cannot enable and nothing is sent.
  let session = { authenticated: false, mid: null }
  const authed = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath, accountMid: undefined, auth: () => session })
  const refused = await authed.enableGrant({ mid: 42, requestId: 'logged-out' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'AUTH_REQUIRED')
  assert.equal(authed.getGates().accountWrites, false)
  assert.equal(fs.existsSync(grantsPath), false)

  // Double click / concurrent duplicate confirmations create exactly one grant.
  session = { authenticated: true, mid: 42 }
  const [a, b] = await Promise.all([
    authed.enableGrant({ mid: 42, requestId: 'double-a' }),
    authed.enableGrant({ mid: 42, requestId: 'double-b' }),
  ])
  assert.equal(a.ok, true, JSON.stringify(a))
  assert.equal(b.ok, true, JSON.stringify(b))
  assert.equal(a.grantId, b.grantId)
  assert.deepEqual([a.created, b.created].sort(), [false, true])
  assert.equal(a.status, 'active')
  assert.equal(b.status, 'active')
  const again = await authed.enableGrant({ mid: 42, requestId: 'third' })
  assert.equal(again.ok, true)
  assert.equal(again.alreadyActive, true)
  assert.equal(again.created, false)
  assert.equal(again.grantId, a.grantId)
  const ledger = readJson(grantsPath)
  assert.equal(ledger.grants.length, 1)
  assert.equal(ledger.grants[0].confirmations.length, 1)
  assert.equal(JSON.stringify(ledger).includes('double-b'), false)
  assert.equal(calls.length, 0)
  const write = await authed.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(write.ok, true)
  assert.equal(calls.length, 1)
})

test('a transient login failure blocks the write but keeps the grant; switching account revokes immediately and persistently', async (t) => {
  const { gatesPath, grantsPath, journalPath } = ledgerPaths(t)
  const calls = []
  const transport = async (call) => { calls.push(call); return { status: 200 } }
  let session = { authenticated: true, mid: 42 }
  const gatekeeper = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath, accountMid: undefined, auth: () => session })
  const enabled = await gatekeeper.enableGrant({ mid: 42 })
  assert.equal(enabled.ok, true, JSON.stringify(enabled))

  // Transiently unverifiable login: refused before transport, grant retained.
  session = { authenticated: false, mid: null }
  const transient = await gatekeeper.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(transient.ok, false)
  assert.equal(transient.code, 'AUTH_REQUIRED')
  assert.equal(calls.length, 0)
  assert.equal(gatekeeper.getGates().accountWrites, true)
  assert.equal(gatekeeper.getGrantStatus().active, true)
  assert.equal(gatekeeper.getGrantStatus().grantId, enabled.grantId)

  // Same account back: writes work again with no second confirmation.
  session = { authenticated: true, mid: 42 }
  const resumed = await gatekeeper.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
  assert.equal(resumed.ok, true)
  assert.equal(calls.length, 1)

  // Another account logged in: the queued/write attempt is refused and the grant is revoked.
  session = { authenticated: true, mid: 77 }
  const switched = await gatekeeper.authorizeWrite({ action: 'follow', object: { mid: 9002 } })
  assert.equal(switched.ok, false)
  assert.equal(switched.code, 'GRANT_ACCOUNT_MISMATCH')
  assert.equal(switched.requestSent, false)
  assert.equal(calls.length, 1)
  assert.equal(gatekeeper.getGates().accountWrites, false)
  const revokedStatus = gatekeeper.getGrantStatus()
  assert.equal(revokedStatus.active, false)
  assert.equal(revokedStatus.reason, 'account_switch')
  assert.equal(revokedStatus.revokedBy, 'account_switch')
  assert.equal(readJson(grantsPath).grants[0].status, 'revoked')
  assert.equal(readJson(grantsPath).grants[0].revokedBy, 'account_switch')
  const afterSwitch = await gatekeeper.authorizeWrite({ action: 'follow', object: { mid: 9003 } })
  assert.equal(afterSwitch.ok, false)
  assert.equal(afterSwitch.code, 'TOTAL_GATE_OFF')
  assert.equal(calls.length, 1)

  // Restart: still revoked; returning to the old account never restores it automatically.
  session = { authenticated: true, mid: 42 }
  const restarted = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath, accountMid: undefined, auth: () => session })
  assert.equal(restarted.getGates().accountWrites, false)
  assert.equal(restarted.getGrantStatus().active, false)
  assert.equal(restarted.getGrantStatus().reason, 'account_switch')
  const oldAccount = await restarted.authorizeWrite({ action: 'follow', object: { mid: 9004 } })
  assert.equal(oldAccount.ok, false)
  assert.equal(oldAccount.code, 'TOTAL_GATE_OFF')
  assert.equal(calls.length, 1)

  // The new account must confirm once for itself; that new grant does not revive the old one.
  session = { authenticated: true, mid: 77 }
  const enabled77 = await restarted.enableGrant({ mid: 77 })
  assert.equal(enabled77.ok, true, JSON.stringify(enabled77))
  assert.equal(enabled77.accountMid, 77)
  assert.notEqual(enabled77.grantId, enabled.grantId)
  const granted77 = await restarted.authorizeWrite({ action: 'follow', object: { mid: 9005 } })
  assert.equal(granted77.ok, true)
  assert.equal(calls.length, 2)
})

test('a manual revoke during batch jitter cancels every unsent item; queued items never reach the transport', async (t) => {
  const { gatesPath, grantsPath, journalPath } = ledgerPaths(t)
  const calls = []
  const transport = async (call) => { calls.push(call); return { status: 200 } }
  let gatekeeper = null
  let revoked = false
  const sleep = async () => {
    if (!revoked && gatekeeper) {
      revoked = true
      gatekeeper.revokeGrant('user')
    }
  }
  gatekeeper = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath, sleep })
  const enabled = await gatekeeper.enableGrant({ mid: 42 })
  assert.equal(enabled.ok, true)
  const batch = await gatekeeper.executeBatch({ action: 'follow', objects: [{ mid: 1 }, { mid: 2 }, { mid: 3 }] })
  assert.equal(batch.ok, false)
  assert.equal(calls.length, 0)
  assert.equal(JSON.stringify(batch).includes('AUTHORIZATION_REVOKED'), true)
  assert.equal(gatekeeper.getGates().accountWrites, false)
  const status = gatekeeper.getGrantStatus()
  assert.equal(status.active, false)
  assert.equal(status.reason, 'user_revoked')
  assert.equal(readJson(grantsPath).grants[0].status, 'revoked')
  assert.equal(readJson(grantsPath).grants[0].revokedBy, 'user')
  const after = await gatekeeper.authorizeWrite({ action: 'follow', object: { mid: 4 } })
  assert.equal(after.code, 'TOTAL_GATE_OFF')
  assert.equal(calls.length, 0)
  const restarted = makeGatekeeper(transport, { gatesPath, grantsPath, journalPath })
  assert.equal(restarted.getGates().accountWrites, false)
  assert.equal(restarted.getGrantStatus().reason, 'user_revoked')
})

test('legacy v1 data migrates deterministically: complete grant kept, pending discarded, gate-only/inconsistent closed', async (t) => {
  // (a) complete v1 grant + legacy gate on: kept as a long-lived grant, no reconfirmation needed.
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'kept-')
    writeGatesFile(gatesPath)
    fs.writeFileSync(grantsPath, JSON.stringify(legacyLedger()))
    const calls = []
    const g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    const status = g.getGrantStatus()
    assert.equal(status.active, true)
    assert.equal(status.reason, 'active')
    assert.equal(status.grantId, 'legacy-g1')
    assert.equal(status.legacyNeedsReauthorization, false)
    assert.equal(status.confirmedAt, '2026-12-09T00:00:01.000Z')
    assert.equal(status.migration.fromSchemaVersion, 1)
    assert.equal(status.migration.persisted, true)
    assert.equal(status.migration.notes.some((note) => note.code === 'LEGACY_GRANT_KEPT'), true)
    assert.equal(g.getGates().accountWrites, true)
    const write = await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })
    assert.equal(write.ok, true)
    assert.equal(calls.length, 1)
    const migrated = readJson(grantsPath)
    assert.equal(migrated.schemaVersion, 2)
    assert.equal(migrated.grants[0].status, 'active')
    assert.equal(migrated.grants[0].confirmationMode, 'legacy-two-step')
    const restarted = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    assert.equal(restarted.getGates().accountWrites, true)
    assert.equal((await restarted.authorizeWrite({ action: 'follow', object: { mid: 9002 } })).ok, true)
  }
  // (b) only a pending first-step record: never becomes a grant; discarded and reported.
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'pending-')
    writeGatesFile(gatesPath, { accountWrites: false })
    fs.writeFileSync(grantsPath, JSON.stringify(legacyLedger({ grants: [], pending: legacyPending() })))
    const calls = []
    const g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    const status = g.getGrantStatus()
    assert.equal(status.active, false)
    assert.equal(status.pending, null)
    assert.equal(status.reason, 'legacy_pending_discarded')
    assert.equal(g.getGates().accountWrites, false)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).code, 'TOTAL_GATE_OFF')
    assert.equal(calls.length, 0)
    const migrated = readJson(grantsPath)
    assert.equal(migrated.schemaVersion, 2)
    assert.equal(migrated.pending, null)
    assert.equal(migrated.migration.notes.some((note) => note.code === 'LEGACY_PENDING_DISCARDED'), true)
    const enabled = await g.enableGrant({ mid: 42 })
    assert.equal(enabled.ok, true)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).ok, true)
  }
  // (c) legacy gate true with no grant at all: stays closed, needs one fresh confirmation.
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'gateonly-')
    writeGatesFile(gatesPath)
    const calls = []
    const g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    const status = g.getGrantStatus()
    assert.equal(status.active, false)
    assert.equal(status.legacyNeedsReauthorization, true)
    assert.equal(status.reason, 'legacy_incomplete')
    assert.equal(g.getGates().accountWrites, false)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).code, 'TOTAL_GATE_OFF')
    assert.equal(calls.length, 0)
    assert.equal(fs.existsSync(grantsPath), false, 'reading legacy gate-only data must not fabricate a grant')
    const enabled = await g.enableGrant({ mid: 42 })
    assert.equal(enabled.ok, true, JSON.stringify(enabled))
    assert.equal(g.getGrantStatus().legacyNeedsReauthorization, false)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).ok, true)
  }
  // (d) v1 active grant but gates.json off or missing: legacy effective state was off -> revoked, must re-enable.
  for (const gateState of ['off', 'missing']) {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, `inconsistent-${gateState}-`)
    if (gateState === 'off') writeGatesFile(gatesPath, { accountWrites: false })
    fs.writeFileSync(grantsPath, JSON.stringify(legacyLedger()))
    const calls = []
    const g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    const status = g.getGrantStatus()
    assert.equal(status.active, false, gateState)
    assert.equal(status.reason, 'legacy_inconsistent')
    assert.equal(status.revokedBy, 'legacy_inconsistent')
    assert.equal(g.getGates().accountWrites, false)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).code, 'TOTAL_GATE_OFF')
    assert.equal(calls.length, 0)
    const migrated = readJson(grantsPath)
    assert.equal(migrated.schemaVersion, 2)
    assert.equal(migrated.grants[0].status, 'revoked')
    assert.equal(migrated.grants[0].revokedBy, 'legacy_inconsistent')
    const enabled = await g.enableGrant({ mid: 42 })
    assert.equal(enabled.ok, true)
  }
})

test('damaged state files fail closed with a concrete reason and a kept backup; gates.json corruption never opens or crashes', async (t) => {
  // Damaged grant ledger.
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'corrupt-grants-')
    writeGatesFile(gatesPath)
    const original = '{ this is not valid JSON'
    fs.writeFileSync(grantsPath, original)
    const calls = []
    const g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    const status = g.getGrantStatus()
    assert.equal(status.active, false)
    assert.equal(status.reason, 'state_corrupted')
    assert.equal(status.stateError.code, 'GRANTS_STATE_CORRUPTED')
    assert.equal(typeof status.stateError.backupPath, 'string')
    assert.equal(fs.existsSync(status.stateError.backupPath), true)
    assert.equal(readText(status.stateError.backupPath), original)
    assert.equal(g.getGates().accountWrites, false)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).code, 'TOTAL_GATE_OFF')
    assert.equal(calls.length, 0)
    assert.equal(readText(grantsPath), original, 'loading never overwrites the damaged file')
    const enabled = await g.enableGrant({ mid: 42 })
    assert.equal(enabled.ok, true, JSON.stringify(enabled))
    assert.equal(g.getGrantStatus().active, true)
    assert.equal(readJson(grantsPath).schemaVersion, 2)
    assert.equal(readText(status.stateError.backupPath), original, 'backup survives the successful re-enable')
    assert.equal(readJson(gatesPath).accountWrites, true, 'legacy mirror is refreshed for old readers only')
  }
  // Unsupported future schema is corrupt for this build: fail closed.
  {
    const { grantsPath, gatesPath, journalPath } = ledgerPaths(t, 'future-')
    fs.writeFileSync(grantsPath, JSON.stringify({ schemaVersion: 99, grants: [] }))
    const g = makeGatekeeper(async () => ({ status: 200 }), { gatesPath, grantsPath, journalPath })
    assert.equal(g.getGrantStatus().active, false)
    assert.equal(g.getGrantStatus().reason, 'state_corrupted')
    assert.equal(g.getGrantStatus().stateError.code, 'GRANTS_SCHEMA_UNSUPPORTED')
  }
  // gates.json corrupt: v2 ledger authority still works; v1 legacy state is conservatively revoked.
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'corrupt-gates-v2-')
    const first = makeGatekeeper(async () => ({ status: 200 }), { gatesPath, grantsPath, journalPath, accountMid: 42 })
    assert.equal((await first.enableGrant({ mid: 42 })).ok, true)
    fs.writeFileSync(gatesPath, 'not-json')
    const restarted = makeGatekeeper(async () => ({ status: 200 }), { gatesPath, grantsPath, journalPath, accountMid: 42 })
    assert.equal(restarted.getGates().accountWrites, true)
    assert.equal(restarted.getGrantStatus().reason, 'active')
    assert.equal(restarted.getGrantStatus().gatesError.code, 'GATES_PARSE_ERROR')
  }
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'corrupt-gates-v1-')
    fs.writeFileSync(gatesPath, 'not-json')
    fs.writeFileSync(grantsPath, JSON.stringify(legacyLedger()))
    const g = makeGatekeeper(async () => ({ status: 200 }), { gatesPath, grantsPath, journalPath })
    assert.equal(g.getGrantStatus().active, false)
    assert.equal(g.getGrantStatus().reason, 'legacy_inconsistent')
    assert.equal(g.getGrantStatus().gatesError.code, 'GATES_PARSE_ERROR')
  }
})

test('failed disk writes: enable stays closed and reports persist_failed; a failed revoke is immediately effective and retries durability', async (t) => {
  // Enable failure: the ledger path is unwritable (a directory sits there).
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'persist-')
    fs.mkdirSync(grantsPath)
    const calls = []
    const g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    const failed = await g.enableGrant({ mid: 42, requestId: 'persist-fail' })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'GRANT_PERSIST_FAILED')
    assert.equal(g.getGates().accountWrites, false)
    const status = g.getGrantStatus()
    assert.equal(status.active, false)
    assert.equal(status.reason, 'persist_failed')
    assert.equal(status.persisted, false)
    assert.equal(status.persistence.ok, false)
    assert.equal(status.persistence.error.operation, 'enable')
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).code, 'TOTAL_GATE_OFF')
    assert.equal(calls.length, 0)
    // Disk recovers: the next confirmed attempt succeeds and clears the error.
    fs.rmdirSync(grantsPath)
    const recovered = await g.enableGrant({ mid: 42, requestId: 'persist-ok' })
    assert.equal(recovered.ok, true, JSON.stringify(recovered))
    assert.equal(g.getGates().accountWrites, true)
    assert.equal(g.getGrantStatus().persistence.ok, true)
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).ok, true)
    assert.equal(calls.length, 1)
  }
  // Revoke persistence failure: memory stays revoked immediately; status carries the warning; a later status retry persists it.
  {
    const { gatesPath, grantsPath, journalPath } = ledgerPaths(t, 'revoke-')
    const calls = []
    let g = makeGatekeeper(async (call) => { calls.push(call); return { status: 200 } }, { gatesPath, grantsPath, journalPath })
    assert.equal((await g.enableGrant({ mid: 42 })).ok, true)
    const saved = readText(grantsPath)
    fs.rmSync(grantsPath)
    fs.mkdirSync(grantsPath)
    const revoked = g.revokeGrant('user')
    assert.equal(revoked.ok, true)
    assert.equal(revoked.revoked, true)
    assert.equal(revoked.persisted, false)
    assert.equal(typeof revoked.warning, 'string')
    assert.equal(g.getGates().accountWrites, false, 'revocation is immediately effective in memory')
    assert.equal((await g.authorizeWrite({ action: 'follow', object: { mid: 9001 } })).code, 'TOTAL_GATE_OFF')
    assert.equal(calls.length, 0)
    assert.equal(g.getGrantStatus().reason, 'user_revoked')
    assert.equal(g.getGrantStatus().persistence.ok, false)
    assert.equal(g.getGrantStatus().persistence.error.operation, 'revoke')
    // Simulate process restart while the disk is still broken: the old active file is what remains, so it must not be trusted as durable? 
    // After disk recovery the next status read retries the pending write and the revoked state becomes durable.
    fs.rmdirSync(grantsPath)
    const afterRecovery = g.getGrantStatus()
    assert.equal(afterRecovery.persistence.ok, true)
    const repaired = readJson(grantsPath)
    assert.equal(repaired.grants[0].status, 'revoked')
    assert.equal(repaired.grants[0].revokedBy, 'user')
    const restarted = makeGatekeeper(async () => ({ status: 200 }), { gatesPath, grantsPath, journalPath })
    assert.equal(restarted.getGates().accountWrites, false)
    assert.equal(restarted.getGrantStatus().reason, 'user_revoked')
    assert.notEqual(saved, '')
  }
})

test('account layer: enable needs a proven login, transient and expired login never revoke, writable follows live login, switch/logout revoke', async (t) => {
  const dir = tempDir(t)
  const workspacePath = path.join(dir, 'workspace')
  fs.mkdirSync(path.join(workspacePath, 'local'), { recursive: true })
  const config = { workspacePath, accountWrites: false, mode: 'demo' }
  const paths = resolvePaths(config)
  const calls = []
  let session = { authenticated: false, mid: null }
  const account = createAccount({
    paths, config, now: () => T0, sleep: async () => {}, random: () => 0,
    auth: () => session,
    transport: async (call) => { calls.push(call); return { ok: true, status: 200 } },
  })

  const beforeLogin = await account.getWriteGrantStatus()
  assert.equal(beforeLogin.active, false)
  assert.equal(beforeLogin.writable, false)
  assert.equal(beforeLogin.reason, 'not_logged_in')
  const refused = await account.enableWriteGrant({ requestId: 'acc-1' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'AUTH_REQUIRED')
  assert.equal(account.getGates().accountWrites, false)
  assert.equal(calls.length, 0)

  session = { authenticated: true, mid: 2947975, uname: '测试账号' }
  const enabled = await account.enableWriteGrant({ requestId: 'acc-2' })
  assert.equal(enabled.ok, true, JSON.stringify(enabled))
  assert.equal(enabled.accountMid, 2947975)
  assert.equal(enabled.grantId, enabled.authorization.grantId)
  assert.equal(enabled.authorization.active, true)
  assert.equal(enabled.authorization.writable, true)
  assert.equal(enabled.authorization.reason, 'active')
  assert.equal(enabled.authorization.login.authenticated, true)
  assert.equal(account.status().gates.accountWrites, true)
  assert.equal(account.status().authorization.grantId, enabled.grantId)
  assert.equal(account.status().gate.accountWrites, true)
  assert.equal(calls.length, 0)
  const write = await account.writeAction({ action: 'follow', object: { mid: 9001 } })
  assert.equal(write.ok, true, JSON.stringify(write))
  assert.equal(calls.length, 1)

  // Expired session: grant kept, not writable, reason explicit; same account login resumes it.
  session = { authenticated: false, mid: null, code: 'AUTH_REQUIRED', requestSent: true, message: 'cookie 已失效或未登录' }
  const expired = await account.getWriteGrantStatus()
  assert.equal(expired.active, true)
  assert.equal(expired.writable, false)
  assert.equal(expired.reason, 'login_expired')
  assert.equal(account.getGates().accountWrites, true)
  const blockedExpired = await account.writeAction({ action: 'follow', object: { mid: 9002 } })
  assert.equal(blockedExpired.ok, false)
  assert.equal(calls.length, 1)
  session = { authenticated: true, mid: 2947975, uname: '测试账号' }
  const resumed = await account.writeAction({ action: 'follow', object: { mid: 9003 } })
  assert.equal(resumed.ok, true)
  assert.equal(calls.length, 2)

  // A provider that says nothing changed on a transient failure is unknown: not writable, still active.
  session = { authenticated: false, mid: null, code: 'HTTP_429', message: '限流' }
  const rateLimited = await account.getWriteGrantStatus()
  assert.equal(rateLimited.active, true)
  assert.equal(rateLimited.writable, false)
  assert.equal(rateLimited.reason, 'login_unknown')
  assert.equal(rateLimited.login.state, 'unavailable')
  assert.equal(account.getGates().accountWrites, true)
  session = { authenticated: true, mid: 2947975, uname: '测试账号' }
  assert.equal((await account.getWriteGrantStatus()).writable, true)

  // Account switch through the live probe revokes and persists immediately.
  session = { authenticated: true, mid: 777, uname: '另一个账号' }
  const switchedStatus = await account.getWriteGrantStatus()
  assert.equal(switchedStatus.active, false)
  assert.equal(switchedStatus.reason, 'account_switch')
  assert.equal(switchedStatus.writable, false)
  assert.equal(account.getGates().accountWrites, false)
  const blockedSwitch = await account.writeAction({ action: 'follow', object: { mid: 9004 } })
  assert.equal(blockedSwitch.ok, false)
  assert.equal(calls.length, 2)
  // Back to the original account: the old grant is not restored automatically.
  session = { authenticated: true, mid: 2947975, uname: '测试账号' }
  const back = await account.getWriteGrantStatus()
  assert.equal(back.active, false)
  assert.equal(back.reason, 'account_switch')
  const blockedBack = await account.writeAction({ action: 'follow', object: { mid: 9005 } })
  assert.equal(blockedBack.ok, false)
  assert.equal(calls.length, 2)

  // Re-enable for the original account, then an explicit logout revokes.
  assert.equal((await account.enableWriteGrant({ requestId: 'acc-3' })).ok, true)
  assert.equal(account.getGates().accountWrites, true)
  const loggedOut = await account.revokeWriteGrant({ reason: 'logout' })
  assert.equal(loggedOut.ok, true)
  assert.equal(loggedOut.revoked, true)
  assert.equal(account.getGates().accountWrites, false)
  const afterLogout = await account.getWriteGrantStatus()
  assert.equal(afterLogout.active, false)
  assert.equal(afterLogout.reason, 'logout_revoked')
  // Logging in again as the same account never revives the revoked grant.
  const relogin = await account.getWriteGrantStatus()
  assert.equal(relogin.active, false)
  assert.equal(relogin.writable, false)
  assert.equal(relogin.reason, 'logout_revoked')
  const blockedLogout = await account.writeAction({ action: 'follow', object: { mid: 9006 } })
  assert.equal(blockedLogout.ok, false)
  assert.equal(calls.length, 2)
})
