/**
 * Local assessment ledger recovery contract.
 * Missing file = empty ledger; a damaged or unreadable file is never silently
 * replaced with an empty one, and a later repair keeps the old history.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { assessmentsFileOf, findAssessment, listAssessments, recordAssessment } from '../src/editorial-store.js'

const CORRUPT = 'ASSESSMENT_STORE_CORRUPT'
const UNREADABLE = 'ASSESSMENT_STORE_UNREADABLE'
const CORRUPT_MESSAGE = '评估记录文件内容损坏或结构不符，已保留原文件'
const UNREADABLE_MESSAGE = '评估记录文件无法读取，已保留原文件'
const EMPTY_COUNTS = { included: 0, not_worthy: 0, insufficient: 0 }
const temps = []

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop(), { recursive: true, force: true })
})

function makePaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zhiku-editorial-'))
  temps.push(root)
  return { localDir: path.join(root, 'local') }
}

function record(overrides = {}) {
  return {
    bvid: 'BV1store00001',
    part: 1,
    title: '样本视频',
    status: 'not_worthy',
    score: 31,
    scores: { substance: 10, reuse: 8, evidence: 7, novelty: 3, fit: 3 },
    reasons: ['低于阈值'],
    missing: [],
    threshold: 70,
    rubricVersion: 1,
    policyVersion: 1,
    tier: 'basic',
    provider: 'stub',
    model: 'stub-model',
    fingerprint: 'fp-a',
    reasonCode: 'BELOW_THRESHOLD',
    ...overrides,
  }
}

const timeA = new Date('2026-12-10T04:00:00.000Z')
const timeB = new Date('2026-12-10T04:01:00.000Z')
const timeC = new Date('2026-12-10T04:02:00.000Z')

test('missing ledger behaves as an empty ledger and first record still writes normally', () => {
  const paths = makePaths()
  const file = assessmentsFileOf(paths)
  assert.equal(fs.existsSync(file), false)
  assert.equal(findAssessment(paths, { bvid: 'BV1store00001', fingerprint: 'fp-a' }), null)
  assert.deepEqual(listAssessments(paths), { ok: true, assessments: [], total: 0, counts: { ...EMPTY_COUNTS } })

  const written = recordAssessment(paths, record(), { now: timeA })
  assert.equal(written.ok, true)
  assert.equal(written.record.id.startsWith('assess_'), true)
  assert.equal(written.record.createdAt, timeA.toISOString())
  assert.equal(written.record.updatedAt, timeA.toISOString())
  assert.equal(fs.existsSync(file), true)
  const found = findAssessment(paths, { bvid: 'BV1store00001', part: 1, fingerprint: 'fp-a' })
  assert.equal(found.id, written.record.id)
  assert.equal(found.score, 31)

  // Same key updates in place; another key is added, counts and ordering stay intact.
  const updated = recordAssessment(paths, record({ score: 44, reasons: ['更新后的理由'] }), { now: timeB })
  assert.equal(updated.ok, true)
  assert.equal(updated.record.id, written.record.id, 'same key keeps its id')
  assert.equal(updated.record.createdAt, timeA.toISOString(), 'same key keeps its createdAt')
  const included = recordAssessment(paths, record({ bvid: 'BV1included01', status: 'included', score: 88, fingerprint: 'fp-b', reasonCode: 'WORTH' }), { now: timeC })
  assert.equal(included.ok, true)
  const listed = listAssessments(paths)
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 2)
  assert.deepEqual(listed.assessments.map((row) => row.bvid), ['BV1included01', 'BV1store00001'], 'newest updatedAt first')
  assert.equal(listed.assessments[1].score, 44)
  assert.equal(listed.assessments[0].id, included.record.id)
  assert.deepEqual(listed.counts, { included: 1, not_worthy: 1, insufficient: 0 })
  const filtered = listAssessments(paths, { status: 'not_worthy' })
  assert.equal(filtered.total, 1)
  assert.equal(filtered.assessments[0].bvid, 'BV1store00001')
  assert.deepEqual(filtered.counts, { included: 1, not_worthy: 1, insufficient: 0 }, 'counts cover the whole ledger')
})

test('a truncated assessments.json is reported as corrupt and is never overwritten by list, find or record', () => {
  const paths = makePaths()
  assert.equal(recordAssessment(paths, record(), { now: timeA }).ok, true)
  assert.equal(recordAssessment(paths, record({ bvid: 'BV1second0001', fingerprint: 'fp-b' }), { now: timeB }).ok, true)
  const file = assessmentsFileOf(paths)
  const damaged = Buffer.from('{"schemaVersion":1,"records":[{"bvid":"BV1partial","status":"includ', 'utf8')
  fs.writeFileSync(file, damaged)

  assert.deepEqual(listAssessments(paths), {
    ok: false, code: CORRUPT, message: CORRUPT_MESSAGE, assessments: [], total: 0, counts: { ...EMPTY_COUNTS },
  })
  assert.deepEqual(listAssessments(paths, { limit: 5, status: 'included' }), {
    ok: false, code: CORRUPT, message: CORRUPT_MESSAGE, assessments: [], total: 0, counts: { ...EMPTY_COUNTS },
  }, 'filters never turn a corrupt ledger into an empty successful list')
  assert.equal(findAssessment(paths, { bvid: 'BV1store00001', fingerprint: 'fp-a' }), null, 'cache lookup degrades to a miss without throwing')
  assert.equal(findAssessment(paths, { bvid: 'BV1second0001', part: 1, fingerprint: 'fp-b' }), null)

  const refused = recordAssessment(paths, record({ bvid: 'BV1third00001', fingerprint: 'fp-c' }), { now: timeC })
  assert.deepEqual(refused, { ok: false, code: CORRUPT, message: CORRUPT_MESSAGE })
  assert.equal(recordAssessment(paths, record({ score: 50 }), { now: timeC }).ok, false, 'even an existing key is not rewritten onto a corrupt file')
  assert.ok(fs.readFileSync(file).equals(damaged), 'the corrupt file stays byte-for-byte untouched')
  assert.deepEqual(fs.readdirSync(paths.localDir), ['assessments.json'], 'a refused record must not leave a temp file behind')

  // Input validation still comes first and still reports the existing code.
  assert.deepEqual(recordAssessment(paths, { bvid: '', status: 'bogus' }), { ok: false, code: 'ASSESSMENT_INVALID' })
  assert.ok(fs.readFileSync(file).equals(damaged))
})

test('valid JSON with a broken ledger shape is corrupt rather than an empty ledger', () => {
  const paths = makePaths()
  const file = assessmentsFileOf(paths)
  fs.mkdirSync(paths.localDir, { recursive: true })
  const damagedShapes = ['', '   ', '[]', 'null', '42', '"text"', 'true', '{"schemaVersion":1}', '{"schemaVersion":1,"records":{}}', '{"schemaVersion":1,"records":null}']
  for (const raw of damagedShapes) {
    fs.writeFileSync(file, raw, 'utf8')
    assert.deepEqual(listAssessments(paths), {
      ok: false, code: CORRUPT, message: CORRUPT_MESSAGE, assessments: [], total: 0, counts: { ...EMPTY_COUNTS },
    }, `list must reject shape ${JSON.stringify(raw)}`)
    assert.equal(findAssessment(paths, { bvid: 'BV1store00001', fingerprint: 'fp-a' }), null, `find must miss on shape ${JSON.stringify(raw)}`)
    assert.deepEqual(recordAssessment(paths, record(), { now: timeA }), { ok: false, code: CORRUPT, message: CORRUPT_MESSAGE }, `record must refuse shape ${JSON.stringify(raw)}`)
    assert.equal(fs.readFileSync(file, 'utf8'), raw, `shape ${JSON.stringify(raw)} must remain untouched`)
  }
})

test('an unreadable ledger path fails with UNREADABLE and is not replaced', () => {
  const paths = makePaths()
  const file = assessmentsFileOf(paths)
  fs.mkdirSync(file, { recursive: true }) // a directory where the ledger file should be

  assert.deepEqual(listAssessments(paths), {
    ok: false, code: UNREADABLE, message: UNREADABLE_MESSAGE, assessments: [], total: 0, counts: { ...EMPTY_COUNTS },
  })
  assert.equal(findAssessment(paths, { bvid: 'BV1store00001', fingerprint: 'fp-a' }), null)
  assert.deepEqual(recordAssessment(paths, record(), { now: timeA }), { ok: false, code: UNREADABLE, message: UNREADABLE_MESSAGE })
  assert.equal(fs.statSync(file).isDirectory(), true, 'the unreadable path is not deleted or overwritten')
  assert.deepEqual(fs.readdirSync(paths.localDir), ['assessments.json'])
})

test('after the file is repaired, old history returns and new records append without losing it', () => {
  const paths = makePaths()
  const first = recordAssessment(paths, record(), { now: timeA })
  const second = recordAssessment(paths, record({ bvid: 'BV1second0001', status: 'insufficient', score: null, fingerprint: 'fp-b', reasonCode: 'NO_SUBTITLE' }), { now: timeB })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  const file = assessmentsFileOf(paths)
  const goodBytes = fs.readFileSync(file)
  const goodHistory = JSON.parse(goodBytes.toString('utf8'))
  assert.equal(goodHistory.records.length, 2)

  fs.writeFileSync(file, '{broken')
  assert.equal(recordAssessment(paths, record({ bvid: 'BV1third00001', fingerprint: 'fp-c' }), { now: timeC }).ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken')

  // The user (or a backup restore) puts the original ledger back.
  fs.writeFileSync(file, goodBytes)
  const restored = listAssessments(paths)
  assert.equal(restored.ok, true)
  assert.equal(restored.total, 2)
  assert.deepEqual(restored.assessments.map((row) => row.id).sort(), [first.record.id, second.record.id].sort())
  assert.deepEqual(restored.counts, { included: 0, not_worthy: 1, insufficient: 1 })
  const foundFirst = findAssessment(paths, { bvid: 'BV1store00001', fingerprint: 'fp-a' })
  assert.equal(foundFirst.id, first.record.id)
  const foundSecond = findAssessment(paths, { bvid: 'BV1second0001', fingerprint: 'fp-b' })
  assert.equal(foundSecond.id, second.record.id)
  assert.equal(foundSecond.score, null, 'an unscored record stays unscored after recovery')

  // A new record after repair appends and keeps both restored rows.
  const third = recordAssessment(paths, record({ bvid: 'BV1third00001', fingerprint: 'fp-c', status: 'included', score: 90 }), { now: timeC })
  assert.equal(third.ok, true)
  const after = listAssessments(paths)
  assert.equal(after.ok, true)
  assert.equal(after.total, 3)
  assert.deepEqual(after.assessments.map((row) => row.id).sort(), [first.record.id, second.record.id, third.record.id].sort())
})

test('legacy ledgers still tolerate non-object rows in records without hiding valid history', () => {
  const paths = makePaths()
  fs.mkdirSync(paths.localDir, { recursive: true })
  const file = assessmentsFileOf(paths)
  const first = recordAssessment(paths, record(), { now: timeA })
  const second = recordAssessment(paths, record({ bvid: 'BV1second0001', fingerprint: 'fp-b', status: 'not_worthy' }), { now: timeB })
  const valid = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, records: [valid.records[0], null, 'junk', 7, valid.records[1]] }, null, 2))
  const listed = listAssessments(paths)
  assert.equal(listed.ok, true)
  assert.equal(listed.total, 2)
  assert.deepEqual(listed.assessments.map((row) => row.id).sort(), [first.record.id, second.record.id].sort())
  const third = recordAssessment(paths, record({ bvid: 'BV1third00001', fingerprint: 'fp-c' }), { now: timeC })
  assert.equal(third.ok, true)
  const rewrites = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(rewrites.records.length, 3, 'non-object rows are dropped but objects survive')
  assert.deepEqual(rewrites.records.map((row) => row.id).sort(), [first.record.id, second.record.id, third.record.id].sort())
})
