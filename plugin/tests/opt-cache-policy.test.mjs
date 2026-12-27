import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  BVID_ATTEMPT_GATE_LIMIT,
  FINGERPRINT_HASH_VERSION,
  attemptGateFileOf,
  checkAttemptGate,
  computeEditorialCacheFingerprints,
  incrementAttemptGate,
  wantsRerunForEditorial,
} from '../src/editorial-cache-policy.js'

test('materialHash v2 is order-insensitive and deduplicated, without Top-N truncation', () => {
  const base = { bvid: 'BV1Gx411c7hQ', part: 1, title: 't', description: 'd', provenance: 'ai', transcriptRows: [{ start: 1, end: 2, text: '字幕' }] }
  const a = computeEditorialCacheFingerprints({
    ...base,
    danmaku: [{ text: '甲' }, { text: '乙' }, { text: '甲' }],
    comments: [{ text: 'c2' }, { text: 'c1' }],
  })
  const b = computeEditorialCacheFingerprints({
    ...base,
    danmaku: [{ text: '乙' }, { text: '甲' }],
    comments: [{ text: 'c1' }, { text: 'c2' }],
  })
  assert.equal(a.materialHash, b.materialHash)
  assert.equal(a.fingerprint, b.fingerprint)
  assert.equal(FINGERPRINT_HASH_VERSION, 2)

  // Order still matters in legacy hash -> v1 fingerprints differ on reorder, enabling read-time fallback matching.
  assert.notEqual(a.legacyMaterialHash, b.legacyMaterialHash)

  // Adding even one new comment changes v2 hash (no Top-N truncation blind spot).
  const moreComments = computeEditorialCacheFingerprints({
    ...base, danmaku: [], comments: Array.from({ length: 1500 }, (_, i) => ({ text: 'c' + i })).concat([{ text: 'brand-new-comment' }]),
  })
  const withoutNew = computeEditorialCacheFingerprints({
    ...base, danmaku: [], comments: Array.from({ length: 1500 }, (_, i) => ({ text: 'c' + i })),
  })
  assert.notEqual(moreComments.materialHash, withoutNew.materialHash)

  // Changing provider/model/tier/threshold changes fingerprint (never cross-model reuse).
  const baseOk = computeEditorialCacheFingerprints({ ...base, danmaku: [], comments: [] })
  for (const override of [{ provider: 'other' }, { model: 'other' }, { tier: 'web' }, { threshold: 99 }]) {
    assert.notEqual(computeEditorialCacheFingerprints({ ...base, ...override }).fingerprint, baseOk.fingerprint)
  }
})

test('wantsRerunForEditorial penetrates every explicit redo signal', () => {
  assert.equal(wantsRerunForEditorial({}), false)
  assert.equal(wantsRerunForEditorial({ trigger: 'watch' }), false)
  for (const key of ['forceRetry', 'forceRefresh', 'refresh', 'explicitRunRerun']) {
    assert.equal(wantsRerunForEditorial({ [key]: true }), true, key)
    assert.equal(wantsRerunForEditorial({ [key]: false }), false, key + ' false')
  }
  assert.equal(wantsRerunForEditorial({ intent: { actions: ['note', 'refresh'] } }), true)
  assert.equal(wantsRerunForEditorial({ intent: { actions: ['note'] } }), false)
})

test('per-bvid attempt gate persists, bounds and isolates bvids, atomic write and corrupt tolerance', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-gate-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const paths = { localDir: path.join(dir, 'local') }
  assert.equal(attemptGateFileOf(paths), path.join(paths.localDir, 'bvid-attempt-gate.json'))
  assert.equal(checkAttemptGate(paths, 'BV1a').allowed, true)

  for (let i = 1; i <= BVID_ATTEMPT_GATE_LIMIT; i += 1) {
    const r = incrementAttemptGate(paths, 'BV1a', { now: new Date(Date.UTC(2026, 11, 27, 0, 0, i)) })
    assert.equal(r.ok, true)
    assert.equal(r.attempts, i)
  }
  assert.equal(checkAttemptGate(paths, 'BV1a').allowed, false)
  assert.equal(checkAttemptGate(paths, 'BV1a').attempts, BVID_ATTEMPT_GATE_LIMIT)
  assert.equal(checkAttemptGate(paths, 'BV2other').allowed, true, 'gate is per bvid, not global')

  // Corrupt gate file returns warning rather than throwing or blocking forever.
  fs.writeFileSync(attemptGateFileOf(paths), '{not json', 'utf8')
  const afterCorrupt = checkAttemptGate(paths, 'BV1a')
  assert.equal(afterCorrupt.ok, false)
  assert.equal(afterCorrupt.allowed, true)
  assert.equal(afterCorrupt.warning, 'ATTEMPT_GATE_CORRUPT')
})
