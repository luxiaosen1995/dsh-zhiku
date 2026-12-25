/**
 * Behavior tests for the dsh-bili-notes host foundation.
 *
 * Run from the workspace root:
 *   node --test plugin/tests/contracts.test.mjs
 *
 * Every test asserts behavior, not just types. All filesystem work happens in
 * a temporary directory that is removed afterwards.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  ANCHOR_HASH_ALGORITHM,
  NOTE_TEMPLATES,
  PENDING_PROJECTIONS,
  PROVENANCE_VALUES,
  SOURCE_LEVELS,
  SOURCE_HASH_ALGORITHM,
  alignCitation,
  anchorContentHash,
  checkBodyPurity,
  createNoteId,
  deriveNoteQuality,
  effectiveSourceLevel,
  evidenceRelation,
  hashFile,
  hashObject,
  noteContentHash,
  projectPending,
  rankSources,
  sealNoteIntegrity,
  sha256,
  sha256Hex,
  sourceContentHash,
  validateAnchor,
  validateNote,
} from '../src/contracts.js'
import {
  DEFAULT_DATA_DIR_NAME,
  PathError,
  assertSafeWritePath,
  detectDataLayout,
  ensureLayout,
  noteFile,
  resolveBundleInput,
  resolveDataPath,
  resolvePaths,
  resolveSourcePaths,
  validateDataDirName,
} from '../src/paths.js'
import { StoreError, createStore, renderNoteMarkdown } from '../src/store.js'
import {
  exportBundle,
  hashBundle,
  importBundle,
  verifyBundle,
} from '../src/bundle.js'
import {
  BREAKER_COOLDOWN_MS,
  DEFAULT_GATES,
  JITTER_MS,
  WRITE_ACTIONS,
  countConfirmations,
  createGatekeeper,
  normalizeGates,
  readGates,
  setGate,
  writeGates,
} from '../src/gates.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BVID = 'BV1Gx411c7hQ'
const NOTE_ID = 'note_m9x2k1_abc123'

function makeFixtureNote(overrides = {}) {
  const note = {
    schemaVersion: 1,
    id: NOTE_ID,
    title: '辣子鸡：糍粑辣椒与油温的两步判断',
    template: 'cooking',
    createdAt: '2026-12-08T09:12:00.000Z',
    updatedAt: '2026-12-08T09:30:00.000Z',
    demo: false,
    source: {
      bvid: BVID,
      aid: 778899001,
      cid: 1122334455,
      url: `https://www.bilibili.com/video/${BVID}`,
      title: '川味灶台：辣子鸡的油温与辣椒',
      owner: '川味灶台',
      durationSec: 522,
      fetchedAt: '2026-12-08T09:12:30.000Z',
    },
    body:
      '干辣椒先煮十分钟，煮到能一捏就烂[1]。再舂成糍粑辣椒，这一步省不得[2]。' +
      '油温六成热下锅，辣椒一下去就香[3]。有人说糍粑辣椒要提前炒香，香气才够厚（待核）。',
    claims: [
      {
        id: 'claim_1',
        text: '干辣椒先煮十分钟，煮到能一捏就烂[1]。',
        cite: [1],
        anchors: ['anchor_1'],
        unresolved: false,
        pendingReason: null,
      },
      {
        id: 'claim_2',
        text: '再舂成糍粑辣椒，这一步省不得[2]。',
        cite: [2],
        anchors: ['anchor_2'],
        unresolved: false,
        pendingReason: null,
      },
      {
        id: 'claim_3',
        text: '油温六成热下锅，辣椒一下去就香[3]。',
        cite: [3],
        anchors: ['anchor_3'],
        unresolved: false,
        pendingReason: null,
      },
      {
        id: 'claim_4',
        text: '糍粑辣椒要提前炒香，香气才够厚。',
        cite: [],
        anchors: [],
        unresolved: true,
        pendingReason: 'NO_SECOND_SOURCE',
      },
    ],
    anchors: [
      {
        id: 'anchor_1',
        start: 133,
        end: 141,
        quote: '干辣椒先煮十分钟，煮到能一捏就烂。',
        sourceLevel: 'original',
        kind: 'subtitle',
        evidence: {
          subtitle: '干辣椒先煮十分钟，煮到能一捏就烂。',
          danmaku: ['糍粑辣椒才是灵魂', '煮完一定要控干水'],
          comments: ['UP 主说这一步不能省'],
        },
        sourceUrl: `https://www.bilibili.com/video/${BVID}?t=133`,
        hash: sha256('干辣椒先煮十分钟，煮到能一捏就烂。'),
      },
      {
        id: 'anchor_2',
        start: 146,
        end: 152,
        quote: '再舂成糍粑辣椒，这一步省不得。',
        sourceLevel: 'original',
        kind: 'subtitle',
        evidence: {
          subtitle: '再舂成糍粑辣椒，这一步省不得。',
          danmaku: ['复读 14 次 · 已去重'],
          comments: [],
        },
        sourceUrl: `https://www.bilibili.com/video/${BVID}?t=146`,
        hash: sha256('再舂成糍粑辣椒，这一步省不得。'),
      },
      {
        id: 'anchor_3',
        start: 158,
        end: 166,
        quote: '油温六成热下锅，辣椒一下去就香。',
        sourceLevel: 'third_party',
        kind: 'external',
        evidence: {
          subtitle: '',
          danmaku: [],
          comments: ['长文作者也提到六成热'],
        },
        sourceUrl: 'https://zhuanlan.zhihu.com/p/123456789',
        hash: sha256('油温六成热下锅，辣椒一下去就香。'),
      },
    ],
    divergence: [
      {
        id: 'divergence_1',
        question: '糍粑辣椒要不要提前炒香？',
        sides: [
          {
            label: 'A',
            text: '原片里没有提前炒香，直接舂完下锅。',
            sourceLevel: 'original',
            evidence: '字幕 02:13–02:52 未出现炒香步骤',
          },
          {
            label: 'B',
            text: '外部长文建议先把糍粑辣椒炒香再加主料。',
            sourceLevel: 'third_party',
            evidence: '长文第 3 段',
          },
        ],
        neutral: true,
      },
    ],
    pending: [
      {
        claimId: 'claim_4',
        text: '糍粑辣椒要提前炒香，香气才够厚。',
        reason: 'NO_SECOND_SOURCE',
        projections: { body: true, index: true, card: true, export: true },
      },
    ],
    sources: [
      {
        id: 'source_1',
        level: 'original',
        title: '川味灶台：辣子鸡的油温与辣椒',
        url: `https://www.bilibili.com/video/${BVID}`,
        fetchedAt: '2026-12-08T09:12:30.000Z',
        hash: sha256(`original:${BVID}`),
      },
      {
        id: 'source_2',
        level: 'third_party',
        title: '一勺油温决定辣子鸡的香气',
        url: 'https://zhuanlan.zhihu.com/p/123456789',
        fetchedAt: '2026-12-08T09:13:00.000Z',
        hash: sha256('third_party:zhihu:123456789'),
      },
    ],
    citationIndex: { 1: 'anchor_1', 2: 'anchor_2', 3: 'anchor_3' },
    ...overrides,
  }
  return sealNoteIntegrity({ ...note, ...overrides })
}

function cloneFixture(overrides = {}) {
  const base = structuredClone(makeFixtureNote())
  const merged = { ...base, ...overrides }
  if (overrides.quality !== undefined) merged.quality = overrides.quality
  return merged
}

function tempWorkspace(t, prefix = 'bili-notes-test-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

function makeStore(workspacePath, options = {}) {
  return createStore({
    workspacePath,
    now: () => new Date('2026-12-09T00:00:00.000Z'),
    ...options,
  })
}

// Node 22.23 on Windows can abort (0xC0000409) inside fs.cpSync for these
// bundle directories; a small recursive copy is deterministic and portable.
function copyTree(source, target) {
  fs.mkdirSync(target, { recursive: true })
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name)
    const to = path.join(target, entry.name)
    if (entry.isDirectory()) copyTree(from, to)
    else fs.copyFileSync(from, to)
  }
}

function findError(result, code) {
  return result.errors.find((entry) => entry.code === code)
}

// ---------------------------------------------------------------------------
// contracts.js
// ---------------------------------------------------------------------------

test('checkBodyPurity rejects timecodes, URLs, BV ids and seek params', () => {
  const impure =
    '02:13 看 https://www.bilibili.com/video/BV1Gx411c7hQ?t=133 这一段。'
  const result = checkBodyPurity(impure)
  assert.equal(result.ok, false)
  const codes = new Set(result.errors.map((entry) => entry.code))
  assert.ok(codes.has('BODY_TIMECODE'))
  assert.ok(codes.has('BODY_URL'))
  assert.ok(codes.has('BODY_BVID'))
  assert.ok(codes.has('BODY_SEEK'))

  const clean = checkBodyPurity('干辣椒先煮十分钟[1]，煮到能一捏就烂[2]。')
  assert.equal(clean.ok, true)
  assert.deepEqual(clean.errors, [])

  const wrongType = checkBodyPurity(42)
  assert.equal(wrongType.ok, false)
  assert.equal(wrongType.errors[0].code, 'BODY_TYPE')
})

test('validateNote accepts the culinary fixture and derives four projections', () => {
  const note = makeFixtureNote()
  const result = validateNote(note)
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2))
  assert.deepEqual(result.errors, [])
  assert.equal(result.derived.pendingFourPlaces, true)
  assert.equal(result.derived.bodyPure, true)
  assert.equal(result.derived.sourceLevelsApplied, true)
  assert.equal(result.derived.schemaValid, true)
  assert.equal(result.derived.hash, noteContentHash(note))

  const projection = projectPending(note)
  assert.equal(projection.ok, true)
  assert.equal(projection.allFour, true)
  assert.deepEqual(projection.unresolvedClaimIds, ['claim_4'])
  assert.deepEqual(projection.missingFromPending, [])
  for (const key of PENDING_PROJECTIONS) {
    assert.deepEqual(projection.byProjection[key], ['claim_4'])
  }
  assert.deepEqual(projection.pending[0].projections, {
    body: true,
    index: true,
    card: true,
    export: true,
  })
})

test('pending claim missing from the body breaks the body projection', () => {
  const note = cloneFixture({
    body:
      '干辣椒先煮十分钟，煮到能一捏就烂[1]。再舂成糍粑辣椒，这一步省不得[2]。' +
      '油温六成热下锅，辣椒一下去就香[3]。',
  })
  const projection = projectPending(note)
  assert.equal(projection.allFour, false)
  assert.equal(projection.pending[0].projections.body, false)
  assert.deepEqual(projection.pending[0].missing, ['body'])

  const result = validateNote(note)
  assert.equal(result.ok, false)
  assert.ok(findError(result, 'PENDING_NOT_IN_BODY'))
  assert.ok(findError(result, 'PENDING_FOUR_PLACES_UNPROVEN'))
  assert.equal(result.derived.pendingFourPlaces, false)
})

test('resolved claim without an anchor and unresolved claim without pending are rejected', () => {
  const noAnchor = cloneFixture()
  noAnchor.claims[0].anchors = []
  const noAnchorResult = validateNote(noAnchor)
  assert.ok(findError(noAnchorResult, 'CLAIM_WITHOUT_EVIDENCE'))

  const noPending = cloneFixture()
  noPending.pending = []
  const noPendingResult = validateNote(noPending)
  assert.ok(findError(noPendingResult, 'PENDING_MISSING_FOR_CLAIM'))
  assert.ok(findError(noPendingResult, 'PENDING_FOUR_PLACES_UNPROVEN'))
})

test('validateNote never throws, even for a circular document', () => {
  const note = makeFixtureNote()
  note.self = note
  let result
  assert.doesNotThrow(() => {
    result = validateNote(note)
  })
  assert.equal(result.ok, false)
  assert.ok(findError(result, 'QUALITY_DERIVATION'))
})

test('a pending entry with a false projection is rejected', () => {
  const note = cloneFixture()
  note.pending[0].projections.export = false
  const result = validateNote(note)
  assert.equal(result.ok, false)
  assert.ok(findError(result, 'PENDING_PROJECTION_FALSE'))
})

test('anchor source level and sender identity are enforced', () => {
  const badLevel = cloneFixture()
  badLevel.anchors[2].sourceLevel = 'blog'
  const levelResult = validateNote(badLevel)
  assert.ok(findError(levelResult, 'SOURCE_LEVEL_INVALID'))
  assert.equal(levelResult.derived.sourceLevelsApplied, false)

  const badSender = cloneFixture()
  badSender.anchors[0].evidence.danmaku = [{ uid: 7, text: '糍粑辣椒才是灵魂' }]
  const senderResult = validateNote(badSender)
  assert.ok(findError(senderResult, 'SENDER_IDENTITY'))

  const direct = validateAnchor({ ...makeFixtureNote().anchors[0], hash: 'md5:abc' })
  assert.equal(direct.ok, false)
  assert.ok(findError(direct, 'ANCHOR_HASH'))
})

test('divergence must stay neutral with at least two sides', () => {
  const note = cloneFixture()
  note.divergence[0].neutral = false
  note.divergence[0].sides = note.divergence[0].sides.slice(0, 1)
  const result = validateNote(note)
  assert.ok(findError(result, 'DIVERGENCE_NOT_NEUTRAL'))
  assert.ok(findError(result, 'DIVERGENCE_SIDES'))
})

test('citation markers must have a citationIndex entry', () => {
  const note = cloneFixture({
    body: `${makeFixtureNote().body}[9]`,
  })
  const result = validateNote(note)
  assert.ok(findError(result, 'MISSING_CITATION_INDEX'))
})

test('ids, hashes and source ranking are deterministic and order-stable', () => {
  const first = createNoteId(1234567890, () => 0.5)
  const second = createNoteId(1234567890, () => 0.5)
  assert.equal(first, second)
  assert.match(first, /^note_[a-z0-9]+_[a-z0-9]{6}$/)

  assert.equal(hashObject({ a: 1, b: 2 }), hashObject({ b: 2, a: 1 }))
  assert.notEqual(hashObject({ a: 1 }), hashObject({ a: 2 }))
  assert.match(sha256('hello'), /^sha256:[0-9a-f]{64}$/)

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-hash-'))
  try {
    const file = path.join(directory, 'note.txt')
    fs.writeFileSync(file, 'hello', 'utf8')
    assert.equal(hashFile(file), sha256('hello'))
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }

  const anchors = [
    { id: 'anchor_b', sourceLevel: 'community', start: 10 },
    { id: 'anchor_a', sourceLevel: 'original', start: 60 },
    { id: 'anchor_c', sourceLevel: 'third_party', start: 20 },
  ]
  const ranked = rankSources(anchors)
  assert.deepEqual(
    ranked.map((entry) => entry.id),
    ['anchor_a', 'anchor_c', 'anchor_b'],
  )
  assert.deepEqual(
    ranked.map((entry) => entry.rank),
    [1, 2, 3],
  )
  assert.equal(anchors[0].id, 'anchor_b')
  assert.equal(SOURCE_LEVELS.length, 4)
  assert.equal(NOTE_TEMPLATES.includes('cooking'), true)
})

test('alignCitation matches a subtitle quote and reports misses', () => {
  const subtitles = [
    { start: 130, end: 136, text: '干辣椒先煮十分钟' },
    { start: 137, end: 142, text: '煮到能一捏就烂' },
  ]
  const exact = alignCitation({ quote: '干辣椒先煮十分钟', subtitles })
  assert.equal(exact.ok, true)
  assert.equal(exact.match, 'exact')
  assert.equal(exact.start, 130)

  const missing = alignCitation({ quote: '完全无关的一句话', subtitles })
  assert.equal(missing.ok, false)
  assert.equal(missing.match, 'none')
})

test('alignCitation rejects numeric, negation and short-generic matches', () => {
  const subtitles = [
    { start: 10, end: 12, text: '要放五百克面粉。' },
    { start: 20, end: 22, text: '鸡肉是主要原料。' },
  ]
  const numeric = alignCitation({ quote: '要放三百克面粉', subtitles })
  assert.equal(numeric.ok, false)
  assert.equal(numeric.reason, 'CONFLICT')
  assert.equal(numeric.start, null)
  assert.ok(numeric.conflicts.some((row) => row.code === 'NUMBER_CONFLICT'))

  const negation = alignCitation({ quote: '鸡肉不是主要原料', subtitles })
  assert.equal(negation.ok, false)
  assert.equal(negation.reason, 'CONFLICT')
  assert.equal(negation.start, null)
  assert.ok(negation.conflicts.some((row) => row.code === 'NEGATION_CONFLICT'))

  const generic = alignCitation({
    quote: '好的',
    subtitles: [{ start: 1, end: 2, text: '好的' }],
  })
  assert.equal(generic.ok, false)
  assert.equal(generic.reason, 'EVIDENCE_TOO_SHORT')
  assert.equal(generic.start, null)

  const exact = alignCitation({ quote: '要放五百克面粉', subtitles })
  assert.equal(exact.ok, true)
  assert.equal(exact.match, 'exact')
  assert.equal(exact.start, 10)

  const near = alignCitation({ quote: '要放五百克的面粉', subtitles })
  assert.equal(near.ok, true)
  assert.equal(near.match, 'partial')
  assert.equal(near.start, 10)
  assert.equal(evidenceRelation('要放五百克面粉', '要放三百克面粉。').relation, 'opposite')
  assert.deepEqual(evidenceRelation('要放两厘米', '要放2厘米。').conflicts, [])
  assert.deepEqual(evidenceRelation('腌二十分钟', '腌20分钟。').conflicts, [])
})

test('alignCitation marks duplicate or tied rows as ambiguous instead of picking one', () => {
  const duplicates = [
    { start: 1, end: 2, text: '辣椒先用温水泡软。' },
    { start: 9, end: 10, text: '辣椒先用温水泡软。' },
  ]
  const duplicate = alignCitation({ quote: '辣椒先用温水泡软', subtitles: duplicates })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.reason, 'AMBIGUOUS')
  assert.equal(duplicate.start, null)

  const tied = [
    { start: 1, end: 2, text: '先把辣椒剪成小段再泡软。' },
    { start: 3, end: 4, text: '先把辣椒剪成小段再下锅。' },
  ]
  const ambiguous = alignCitation({ quote: '先把辣椒剪成小段', subtitles: tied })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.reason, 'AMBIGUOUS')
  assert.equal(ambiguous.start, null)
})

test('provenance downgrades AI/unknown evidence and is enforced by the contract', () => {
  const aiAnchor = {
    ...makeFixtureNote().anchors[0],
    sourceLevel: 'community',
    provenance: 'ai',
  }
  aiAnchor.hash = anchorContentHash(aiAnchor)
  assert.equal(validateAnchor(aiAnchor).ok, true)

  const badLevel = { ...aiAnchor, sourceLevel: 'original' }
  badLevel.hash = anchorContentHash(badLevel)
  assert.ok(findError(validateAnchor(badLevel), 'SOURCE_PROVENANCE_LEVEL_CONFLICT'))

  const badValue = { ...aiAnchor, provenance: 'invented' }
  badValue.hash = anchorContentHash(badValue)
  assert.ok(findError(validateAnchor(badValue), 'SOURCE_PROVENANCE_INVALID'))

  assert.equal(effectiveSourceLevel('original', 'ai'), 'community')
  assert.equal(effectiveSourceLevel('original', 'auto_translate'), 'community')
  assert.equal(effectiveSourceLevel('original', 'unknown'), 'community')
  assert.equal(effectiveSourceLevel('original', 'human'), 'original')
  assert.equal(effectiveSourceLevel('third_party', 'ai'), 'third_party')
  assert.deepEqual(PROVENANCE_VALUES, ['human', 'ai', 'auto_translate', 'unknown', 'demo'])

  const note = cloneFixture()
  note.anchors[0].provenance = 'ai'
  note.anchors[0].sourceLevel = 'community'
  note.anchors[0].hash = anchorContentHash(note.anchors[0])
  assert.equal(validateNote(note).ok, true)

  note.anchors[0].sourceLevel = 'original'
  note.anchors[0].hash = anchorContentHash(note.anchors[0])
  assert.ok(findError(validateNote(note), 'SOURCE_PROVENANCE_LEVEL_CONFLICT'))

  const sourceNote = cloneFixture()
  sourceNote.sources[1].provenance = 'ai'
  sourceNote.sources[1].hash = sourceContentHash(sourceNote.sources[1])
  assert.equal(validateNote(sourceNote).ok, true)
  sourceNote.sources[1].level = 'original'
  sourceNote.sources[1].hash = sourceContentHash(sourceNote.sources[1])
  assert.ok(findError(validateNote(sourceNote), 'SOURCE_PROVENANCE_LEVEL_CONFLICT'))

  const invalidSource = cloneFixture()
  invalidSource.sources[1].provenance = 'invented'
  invalidSource.sources[1].hash = sourceContentHash(invalidSource.sources[1])
  assert.ok(findError(validateNote(invalidSource), 'SOURCE_PROVENANCE_INVALID'))
})

test('a claim citation must resolve to one of that claim anchors', () => {
  const note = cloneFixture()
  note.claims[0].cite = [2]
  const result = validateNote(note)
  assert.ok(findError(result, 'CITATION_ANCHOR_MISMATCH'))
})

test('body citation markers and claim citations must agree', () => {
  const unclaimed = cloneFixture({ body: makeFixtureNote().body + '[9]' })
  unclaimed.citationIndex['9'] = 'anchor_1'
  assert.ok(findError(validateNote(unclaimed), 'BODY_MARKER_UNCLAIMED'))

  const missing = cloneFixture()
  missing.body = missing.body.replace('[3]', '')
  assert.ok(findError(validateNote(missing), 'CLAIM_MARKER_NOT_IN_BODY'))

  const noInline = cloneFixture()
  noInline.claims[0].text = '干辣椒先煮十分钟，煮到能一捏就烂。'
  assert.ok(findError(validateNote(noInline), 'CLAIM_CITE_MARKER_MISSING'))
})

test('sealed anchor and source hashes reject tampered quotes, ranges and sources', () => {
  const note = makeFixtureNote()
  assert.equal(note.anchors[0].hashAlgorithm, ANCHOR_HASH_ALGORITHM)
  assert.equal(note.anchors[0].hash, anchorContentHash(note.anchors[0]))
  assert.equal(note.sources[0].hashAlgorithm, SOURCE_HASH_ALGORITHM)
  assert.equal(note.sources[0].hash, sourceContentHash(note.sources[0]))
  assert.equal(validateNote(note).derived.integritySealed, true)

  const quoteTampered = cloneFixture()
  quoteTampered.anchors[0].quote = '干辣椒先煮十二分钟，煮到能一捏就烂。'
  assert.ok(findError(validateNote(quoteTampered), 'ANCHOR_HASH_MISMATCH'))

  const rangeTampered = cloneFixture()
  rangeTampered.anchors[1].start = 147
  assert.ok(findError(validateNote(rangeTampered), 'ANCHOR_HASH_MISMATCH'))

  const sourceTampered = cloneFixture()
  sourceTampered.sources[1].title = '篡改的第三方长文'
  assert.ok(findError(validateNote(sourceTampered), 'SOURCE_HASH_MISMATCH'))
})

test('sealNoteIntegrity recomputes legacy hashes and quality instead of trusting them', () => {
  const legacy = makeFixtureNote()
  for (const anchor of legacy.anchors) {
    delete anchor.hashAlgorithm
    anchor.hash = sha256(anchor.quote)
  }
  for (const source of legacy.sources) {
    delete source.hashAlgorithm
    source.hash = sha256(source.title)
  }
  legacy.anchors[0].quote = '被篡改的句子'
  legacy.quality = {
    schemaValid: true,
    bodyPure: true,
    pendingFourPlaces: true,
    sourceLevelsApplied: true,
    hash: sha256('stale'),
    secondSource: 'partial',
  }

  const sealed = sealNoteIntegrity(legacy)
  assert.equal(sealed.anchors[0].hash, anchorContentHash(sealed.anchors[0]))
  assert.equal(sealed.sources[0].hash, sourceContentHash(sealed.sources[0]))
  assert.equal(sealed.quality.hash, noteContentHash(sealed))
  assert.notEqual(sealed.quality.hash, legacy.quality.hash)
  assert.equal(sealed.quality.secondSource, 'partial')
  assert.equal(validateNote(sealed).ok, true)
})

// ---------------------------------------------------------------------------
// paths.js
// ---------------------------------------------------------------------------

test('paths resolve from config or the plugin data directory and reject traversal', (t) => {
  const directory = tempWorkspace(t)
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const fromPackage = resolvePaths({}, { packageDir: path.join(directory, 'plugin') })
  assert.equal(fromPackage.projectRoot, directory)
  assert.equal(fromPackage.workspaceRoot, path.join(dshHome, 'plugin-data', 'dsh-zhiku'))
  assert.equal(fromPackage.dataRoot, path.join(fromPackage.workspaceRoot, DEFAULT_DATA_DIR_NAME))
  assert.equal(fromPackage.legacyDataRoots.includes(path.join(directory, 'bili-notes')), true)
  assert.equal(fromPackage.legacyDataRoots.includes(path.join(path.dirname(directory), 'bili-notes')), true)
  assert.equal(fromPackage.kbFile, path.join(fromPackage.dataRoot, 'kb.json'))

  const fromConfig = resolvePaths(
    { workspacePath: 'ws', dataDirName: 'custom-notes' },
    { cwd: directory },
  )
  assert.equal(fromConfig.workspaceRoot, path.join(directory, 'ws'))
  assert.equal(fromConfig.dataRoot, path.join(directory, 'ws', 'custom-notes'))

  assert.throws(() => validateDataDirName('../escape'), (error) => error.code === 'INVALID_DATA_DIR_NAME')
  assert.throws(
    () => resolveDataPath(fromConfig, '..', 'elsewhere'),
    (error) => error.code === 'PATH_TRAVERSAL',
  )
  assert.throws(() => noteFile(fromConfig, '../../note_evil1234'), (error) => error.code === 'INVALID_NOTE_ID')

  ensureLayout(fromConfig)
  for (const key of ['dataRoot', 'notesDir', 'sourcesDir', 'snapshotsDir', 'localDir', 'bundlesDir', 'conflictsDir']) {
    assert.equal(fs.existsSync(fromConfig[key]), true, `${key} should exist`)
  }

  assert.throws(
    () => assertSafeWritePath(fromConfig, 'local/cookies.json'),
    (error) => error.code === 'CREDENTIAL_PATH',
  )
  assert.equal(
    assertSafeWritePath(fromConfig, 'local/account.json'),
    path.join(fromConfig.localDir, 'account.json'),
  )
  assert.throws(
    () => resolveBundleInput(fromConfig, path.join(directory, 'outside.zip')),
    (error) => error.code === 'PATH_TRAVERSAL',
  )
  assert.equal(
    resolveBundleInput(fromConfig, path.join(fromConfig.workspaceRoot, 'bundle.zip')),
    path.join(fromConfig.workspaceRoot, 'bundle.zip'),
  )
})

test('path helpers use PathError with codes', (t) => {
  const directory = tempWorkspace(t)
  const paths = resolvePaths({ workspacePath: directory })
  try {
    assertSafeWritePath(paths, 'notes/../../escape.json')
    assert.fail('traversal should have thrown')
  } catch (error) {
    assert.ok(error instanceof PathError)
    assert.equal(error.code, 'PATH_TRAVERSAL')
  }
})

test('知库 v3: one library root, one folder per source, kb.json at the root', (t) => {
  const directory = tempWorkspace(t)
  const dataRoot = path.join(directory, DEFAULT_DATA_DIR_NAME)
  const biliRoot = path.join(dataRoot, 'B站笔记')
  fs.mkdirSync(path.join(biliRoot, 'notes'), { recursive: true })

  const paths = resolvePaths({ workspacePath: directory })
  assert.equal(paths.layout, 'v3')
  assert.equal(paths.dataRoot, dataRoot)
  assert.equal(paths.sourceId, 'bilibili')
  assert.equal(paths.sourceRoot, biliRoot)
  assert.equal(paths.sourcesRoot, dataRoot)
  assert.equal(paths.kbFile, path.join(dataRoot, 'kb.json'))
  assert.equal(paths.kbFile.startsWith(`${biliRoot}${path.sep}`), false, 'the index is not per source')
  for (const key of [
    'notesDir',
    'collectionsDir',
    'favoritesDir',
    'snapshotsDir',
    'templatesDir',
    'skillsDir',
    'mediaDir',
    'localDir',
    'bundlesDir',
    'sourcesDir',
  ]) {
    assert.equal(paths[key].startsWith(`${biliRoot}${path.sep}`), true, `${key} belongs to the source`)
  }
  assert.equal(paths.favoritesDir, path.join(biliRoot, '收藏夹'))
  assert.equal(paths.conventionsFile, path.join(biliRoot, 'local', 'conventions.md'))
  assert.equal(paths.watchRulesFile, path.join(biliRoot, 'local', 'watch-rules.json'))
  assert.equal(paths.sourceManifestFile, path.join(biliRoot, 'source.json'))

  const registry = paths.sourcesRegistry
  assert.equal(registry.bilibili.available, true)
  assert.equal(registry.bilibili.dir, 'B站笔记')
  assert.equal(registry.bilibili.entry, 'bili-notes')
  assert.equal(registry.bilibili.root, biliRoot)
  assert.equal(registry.xhs.available, false)
  assert.equal(registry.xhs.dir, '小红书笔记')
  assert.equal(registry.xhs.root, null, 'a placeholder source never gets a root')

  // Same source → same paths; the placeholder source → null instead of falling
  // back to the Bilibili folder.
  assert.equal(resolveSourcePaths(paths, 'bili').sourceRoot, biliRoot)
  assert.equal(resolveSourcePaths(paths, 'xhs'), null)
  assert.equal(resolveSourcePaths(paths, 'nope'), null)

  // Writing through the v3 paths still resolves inside the library root and the
  // per-source folders.
  ensureLayout(paths)
  assert.equal(fs.existsSync(paths.notesDir), true)
  assert.equal(assertSafeWritePath(paths, 'notes/x.json'), path.join(paths.notesDir, 'x.json'))
})

test('知库 v2 fallback: an empty workspace root keeps the flat layout (regression)', (t) => {
  const directory = tempWorkspace(t)
  const paths = resolvePaths({ workspacePath: directory })
  const dataRoot = path.join(directory, DEFAULT_DATA_DIR_NAME)
  assert.equal(paths.layout, 'v2')
  assert.equal(paths.sourceRoot, dataRoot)
  assert.equal(paths.notesDir, path.join(dataRoot, 'notes'))
  assert.equal(paths.kbFile, path.join(dataRoot, 'kb.json'))
  assert.equal(paths.sourcesRegistry.bilibili.root, dataRoot)
  assert.equal(detectDataLayout(path.join(directory, 'missing')).layout, 'v2')
  assert.equal(detectDataLayout(path.join(directory, 'missing')).hasData, false)
})

test('kb.json keeps the v3 layout markers across a store write', (t) => {
  const directory = tempWorkspace(t)
  const dataRoot = path.join(directory, DEFAULT_DATA_DIR_NAME)
  fs.mkdirSync(path.join(dataRoot, 'B站笔记', 'notes'), { recursive: true })
  fs.writeFileSync(
    path.join(dataRoot, 'kb.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        layout: 'v3',
        dataRootName: DEFAULT_DATA_DIR_NAME,
        sources: ['bilibili', 'xhs'],
        notes: [],
        updatedAt: null,
      },
      null,
      2,
    )}\n`,
  )
  const store = createStore({ workspacePath: directory })
  store.writeKb({ schemaVersion: 1, notes: [], updatedAt: '2026-12-17T00:00:00.000Z' })
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataRoot, 'kb.json'), 'utf8'))
  assert.equal(onDisk.layout, 'v3', 'the migration marker must not be erased by a note save')
  assert.equal(onDisk.dataRootName, DEFAULT_DATA_DIR_NAME)
  assert.deepEqual(onDisk.sources, ['bilibili', 'xhs'])
  assert.equal(onDisk.updatedAt, '2026-12-17T00:00:00.000Z')
})

// ---------------------------------------------------------------------------
// store.js
// ---------------------------------------------------------------------------

test('store saves a note atomically and indexes it deterministically', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const note = makeFixtureNote({ demo: true })
  const saved = store.saveNote(note)

  assert.equal(saved.ok, true)
  assert.equal(saved.note.quality.pendingFourPlaces, true)
  assert.equal(saved.note.quality.schemaValid, true)
  assert.equal(saved.note.quality.hash, noteContentHash(saved.note))
  assert.deepEqual(saved.note.pending, note.pending)
  assert.equal(saved.note.demo, true)

  assert.equal(fs.existsSync(saved.jsonPath), true)
  assert.equal(fs.existsSync(saved.markdownPath), true)
  const markdown = fs.readFileSync(saved.markdownPath, 'utf8')
  assert.ok(markdown.includes(note.title))
  assert.ok(markdown.includes('糍粑辣椒要提前炒香'))

  const kb = store.readKb()
  assert.equal(kb.schemaVersion, 1)
  assert.equal(kb.notes.length, 1)
  assert.equal(kb.notes[0].id, note.id)
  assert.equal(kb.notes[0].pendingCount, 1)
  assert.equal(kb.notes[0].demo, true)

  const leftovers = fs.readdirSync(store.paths.notesDir).filter((file) => file.startsWith('.'))
  assert.deepEqual(leftovers, [])

  const listed = store.listNotes({ pending: true, demo: true })
  assert.deepEqual(listed.map((entry) => entry.id), [note.id])
  assert.deepEqual(store.listNotes({ pending: false }), [])
})

test('store ordering follows updatedAt and ids, independent of insertion order', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const older = makeFixtureNote({
    id: 'note_older_000001',
    updatedAt: '2026-12-01T00:00:00.000Z',
    title: '较早的笔记',
  })
  const newer = makeFixtureNote({
    id: 'note_newer_000002',
    updatedAt: '2026-12-20T00:00:00.000Z',
    title: '较新的笔记',
  })
  store.saveNote(older)
  store.saveNote(newer)
  assert.deepEqual(
    store.listNotes().map((entry) => entry.id),
    ['note_newer_000002', 'note_older_000001'],
  )
  const rebuilt = store.rebuildKb()
  assert.equal(rebuilt.ok, true)
  assert.deepEqual(rebuilt.skipped, [])
  assert.deepEqual(
    store.listNotes().map((entry) => entry.id),
    ['note_newer_000002', 'note_older_000001'],
  )
})

test('store refuses invalid notes and surfaces parse errors', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const broken = makeFixtureNote({ body: '02:13 看这一段' })
  assert.throws(
    () => store.saveNote(broken),
    (error) => error instanceof StoreError && error.code === 'INVALID_NOTE',
  )

  const note = makeFixtureNote()
  store.saveNote(note)
  fs.writeFileSync(store.paths.notesDir + path.sep + `${note.id}.json`, '{not json', 'utf8')
  assert.throws(
    () => store.getNote(note.id),
    (error) => error instanceof StoreError && error.code === 'NOTE_PARSE_ERROR',
  )
  assert.throws(
    () => store.rebuildKb(),
    (error) => error instanceof StoreError && error.code === 'NOTE_PARSE_ERROR',
  )

  const second = tempWorkspace(t)
  const corruptStore = makeStore(second)
  fs.writeFileSync(corruptStore.paths.kbFile, '{"schemaVersion":1,', 'utf8')
  assert.throws(
    () => corruptStore.readKb(),
    (error) => error instanceof StoreError && error.code === 'KB_PARSE_ERROR',
  )
})

test('store search returns snippets and ids, and delete removes index entries', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const note = makeFixtureNote()
  store.saveNote(note)

  const hit = store.kbSearch('糍粑')
  assert.equal(hit.ok, true)
  assert.equal(hit.hits.length, 1)
  assert.equal(hit.hits[0].id, note.id)
  assert.ok(hit.hits[0].snippet.includes('糍粑'))

  assert.deepEqual(store.kbSearch('完全不存在的词').hits, [])
  assert.deepEqual(store.kbSearch('').hits, [])

  const deleted = store.deleteNote(note.id)
  assert.equal(deleted.ok, true)
  assert.deepEqual(deleted.anchorIds, ['anchor_1', 'anchor_2', 'anchor_3'])
  assert.equal(store.getNote(note.id), null)
  assert.deepEqual(store.readKb().notes, [])
  assert.deepEqual(store.listNotes(), [])
  assert.equal(store.deleteNote(note.id).code, 'NOTE_NOT_FOUND')
})

test('store sources and merge queue are atomic JSON journals', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const source = {
    id: 'anchor_1',
    quote: '干辣椒先煮十分钟，煮到能一捏就烂。',
    subtitles: [{ start: 133, end: 141, text: '干辣椒先煮十分钟，煮到能一捏就烂。' }],
    danmaku: ['糍粑辣椒才是灵魂'],
    comments: ['UP 主说这一步不能省'],
  }
  store.saveSource(source)
  assert.deepEqual(store.readSource('anchor_1'), source)
  assert.deepEqual(store.listSources(), ['anchor_1'])
  assert.equal(store.readSource('anchor_2'), null)
  assert.throws(
    () => store.saveSource({ id: 'anchor_1', danmaku: [{ uid: 1, text: 'x' }] }),
    (error) => error instanceof StoreError && error.code === 'SENDER_IDENTITY',
  )
  assert.throws(
    () => store.saveSource({ id: 'anchor_1', cookie: 'SESSDATA=abc' }),
    (error) => error instanceof StoreError && error.code === 'CREDENTIAL_IN_SOURCE',
  )

  const appended = store.appendMergeQueue(
    [{ queueId: 'merge_1', kind: 'note', noteId: NOTE_ID }],
    { now: new Date('2026-12-09T01:00:00.000Z') },
  )
  assert.equal(appended.ok, true)
  assert.equal(appended.added.length, 1)
  const queue = store.readMergeQueue()
  assert.equal(queue.entries.length, 1)
  assert.equal(queue.updatedAt, '2026-12-09T01:00:00.000Z')
  store.appendMergeQueue([{ queueId: 'merge_1', kind: 'note', noteId: NOTE_ID }])
  assert.equal(store.readMergeQueue().entries.length, 1)
})

test('renderNoteMarkdown keeps prose, pending and sources', () => {
  const note = makeFixtureNote({ demo: true })
  const markdown = renderNoteMarkdown(note)
  assert.ok(markdown.startsWith('# 辣子鸡'))
  assert.ok(markdown.includes(note.body))
  assert.ok(markdown.includes('（待核）'))
  assert.ok(markdown.includes('NO_SECOND_SOURCE'))
  assert.ok(markdown.includes('演示数据'))
  assert.ok(markdown.includes('## 来源'))
})

// ---------------------------------------------------------------------------
// bundle.js
// ---------------------------------------------------------------------------

function saveFixtureWithSources(store, note) {
  store.saveNote(note)
  for (const anchor of note.anchors) {
    store.saveSource({
      id: anchor.id,
      quote: anchor.quote,
      start: anchor.start,
      end: anchor.end,
      subtitles: [{ start: anchor.start, end: anchor.end, text: anchor.quote }],
      danmaku: anchor.evidence.danmaku ?? [],
      comments: anchor.evidence.comments ?? [],
    })
  }
}

test('bundle export, delete and import preserve bytes, pending and demo', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const note = makeFixtureNote({ demo: true })
  saveFixtureWithSources(store, note)
  const originalNoteFile = path.join(store.paths.notesDir, `${note.id}.json`)
  const originalHash = sha256Hex(fs.readFileSync(originalNoteFile))
  const originalContentHash = noteContentHash(store.getNote(note.id))

  const exported = exportBundle(store, {
    noteId: note.id,
    bundleId: 'bundle_roundtrip_001',
    now: () => new Date('2026-12-10T00:00:00.000Z'),
  })
  assert.equal(exported.ok, true)
  assert.equal(fs.existsSync(path.join(exported.path, 'manifest.json')), true)
  assert.equal(fs.existsSync(path.join(exported.path, 'checksums.sha256')), true)
  assert.equal(exported.manifest.note.id, note.id)
  assert.equal(exported.manifest.note.demo, true)
  assert.equal(exported.manifest.note.pendingCount, 1)
  assert.equal(exported.manifest.files.length, 5) // note json + md + 3 sources + nothing else
  assert.equal(exported.manifest.missingSources.length, 0)

  const verified = verifyBundle(exported.path)
  assert.equal(verified.ok, true, JSON.stringify(verified.errors))
  assert.equal(verified.hash, exported.hash)
  assert.equal(hashBundle(exported.path), exported.hash)

  store.deleteNote(note.id)
  assert.equal(store.getNote(note.id), null)

  const imported = importBundle(store, {
    path: exported.path,
    now: () => new Date('2026-12-10T00:05:00.000Z'),
  })
  assert.equal(imported.ok, true, JSON.stringify(imported.errors ?? []))
  assert.equal(imported.imported.length, 1)
  assert.equal(imported.imported[0].demo, true)
  assert.equal(imported.imported[0].pendingCount, 1)
  assert.deepEqual(imported.conflicts, [])

  const restored = store.getNote(note.id)
  assert.equal(noteContentHash(restored), originalContentHash)
  assert.deepEqual(restored.pending, note.pending)
  assert.equal(restored.demo, true)
  assert.equal(sha256Hex(fs.readFileSync(originalNoteFile)), originalHash)
  assert.equal(store.listNotes().length, 1)

  const again = importBundle(store, { path: exported.path })
  assert.equal(again.ok, true)
  assert.equal(again.imported.length, 0)
  assert.equal(again.skipped.length, 1)
  assert.equal(again.skipped[0].code, 'DUPLICATE_IDENTICAL')
})

test('bundle verification rejects tampered payloads', (t) => {
  const directory = tempWorkspace(t)
  const store = makeStore(directory)
  const note = makeFixtureNote()
  saveFixtureWithSources(store, note)
  const exported = exportBundle(store, {
    noteId: note.id,
    bundleId: 'bundle_tamper_001',
    now: () => new Date('2026-12-10T00:00:00.000Z'),
  })

  const notePayload = path.join(exported.path, 'notes', `${note.id}.json`)
  fs.appendFileSync(notePayload, '\n', 'utf8')
  const verified = verifyBundle(exported.path)
  assert.equal(verified.ok, false)
  const codes = new Set(verified.errors.map((entry) => entry.code))
  assert.ok(codes.has('HASH_MISMATCH') || codes.has('SIZE_MISMATCH'))

  const imported = importBundle(store, { path: exported.path })
  assert.equal(imported.ok, false)
  assert.equal(imported.code, 'BUNDLE_INVALID')
  assert.deepEqual(imported.imported, [])
  assert.deepEqual(imported.conflicts, [])

  const outside = tempWorkspace(t)
  const outsideStore = makeStore(outside)
  const outsideImport = importBundle(outsideStore, { path: exported.path })
  assert.equal(outsideImport.ok, false)
  assert.equal(outsideImport.code, 'PATH_TRAVERSAL')
})

test('bundle import keeps both versions in a merge queue instead of overwriting', (t) => {
  const workspaceA = tempWorkspace(t)
  const workspaceB = tempWorkspace(t)
  const storeA = makeStore(workspaceA)
  const storeB = makeStore(workspaceB)

  const original = makeFixtureNote()
  storeA.saveNote(original)

  const revised = makeFixtureNote({
    title: '辣子鸡：修订版（外部长文补注）',
    updatedAt: '2026-12-11T00:00:00.000Z',
  })
  revised.claims[0].text = '干辣椒先煮十二分钟，煮到能一捏就烂[1]。'
  revised.body = revised.body.replace('干辣椒先煮十分钟', '干辣椒先煮十二分钟')
  revised.anchors[0].quote = '干辣椒先煮十二分钟，煮到能一捏就烂。'
  revised.anchors[0].hash = anchorContentHash(revised.anchors[0])
  saveFixtureWithSources(storeB, revised)

  const exported = exportBundle(storeB, {
    noteId: revised.id,
    bundleId: 'bundle_conflict_001',
    now: () => new Date('2026-12-11T00:10:00.000Z'),
  })
  const copyPath = path.join(storeA.paths.bundlesDir, 'bundle_conflict_001')
  copyTree(exported.path, copyPath)

  const imported = importBundle(storeA, { path: copyPath })
  assert.equal(imported.ok, true)
  assert.equal(imported.imported.length, 0)
  assert.equal(imported.conflicts.length, 1)
  const conflict = imported.conflicts[0]
  assert.equal(conflict.noteId, original.id)
  assert.equal(conflict.reason, 'CONTENT_CONFLICT')
  assert.notEqual(conflict.existingHash, conflict.incomingHash)
  assert.equal(fs.existsSync(conflict.conflictPath), true)

  // The existing note is untouched and still the only indexed note.
  assert.equal(storeA.getNote(original.id).title, original.title)
  assert.equal(storeA.listNotes().length, 1)

  // Both versions are on disk.
  const conflicting = JSON.parse(fs.readFileSync(conflict.conflictPath, 'utf8'))
  assert.equal(conflicting.title, revised.title)
  assert.equal(conflicting.title !== storeA.getNote(original.id).title, true)

  const queue = storeA.readMergeQueue()
  assert.equal(queue.entries.length, 1)
  assert.equal(queue.entries[0].noteId, original.id)
  assert.equal(queue.entries[0].bundleId, 'bundle_conflict_001')
  assert.equal(queue.entries[0].incomingHash, conflict.incomingHash)
  assert.equal(imported.mergeQueuePath, storeA.paths.mergeQueueFile)
})

// ---------------------------------------------------------------------------
// gates.js
// ---------------------------------------------------------------------------

test('the write allowlist is exactly the 13 authoritative actions', () => {
  const expected = [
    'fav-add',
    'fav-remove',
    'folder-create',
    'folder-rename',
    'folder-delete',
    'follow',
    'unfollow',
    'group-create',
    'group-rename',
    'group-delete',
    'group-move',
    'toview-add',
    'toview-remove',
  ]
  assert.deepEqual([...WRITE_ACTIONS], expected)
  assert.equal(new Set(WRITE_ACTIONS).size, 13)
})

test('gates default off and the total gate blocks before transport', async () => {
  assert.deepEqual(DEFAULT_GATES, {
    accountWrites: false,
    allowDownloads: true,
    noteMaking: true,
  })
  const calls = []
  const gatekeeper = createGatekeeper({
    transport: async (call) => {
      calls.push(call)
      return { status: 200 }
    },
  })
  const result = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: 'BV1Gx411c7hQ',
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TOTAL_GATE_OFF')
  assert.equal(result.requestSent, false)
  assert.equal(calls.length, 0)

  // The total gate wins even when the payload carries a credential.
  const credentialResult = await gatekeeper.authorizeWrite({
    action: 'follow',
    object: { cookie: 'SESSDATA=abc' },
    confirm: [true, true],
  })
  assert.equal(credentialResult.code, 'TOTAL_GATE_OFF')
  assert.equal(calls.length, 0)
})

async function enabledGatekeeper(transport, overrides = {}) {
  let sequence = 0
  const gatekeeper = createGatekeeper({
    gates: { accountWrites: false, allowDownloads: true, noteMaking: true },
    accountMid: 1001,
    transport,
    sleep: async () => {},
    random: () => 0.5,
    now: () => Date.parse('2026-12-10T00:00:00.000Z'),
    idGenerator: () => `test-id-${++sequence}`,
    ...overrides,
  })
  const first = await gatekeeper.beginGrant({ mid: 1001 })
  assert.equal(first.ok, true)
  assert.equal(gatekeeper.getGates().accountWrites, false)
  const second = await gatekeeper.confirmGrant({ challengeId: first.challengeId, mid: 1001 })
  assert.equal(second.ok, true)
  assert.equal(gatekeeper.getGates().accountWrites, true)
  return gatekeeper
}

test('account writes are enabled only by a backend-recorded two-step grant; old per-object confirm is ignored', async () => {
  const calls = []
  const gatekeeper = await enabledGatekeeper(async (call) => {
    calls.push(call)
    return { status: 200 }
  })

  // Covered by the active grant: no per-object confirm and no arm boolean is needed.
  const none = await gatekeeper.authorizeWrite({ action: 'fav-add', object: 'BV1Gx411c7hQ' })
  assert.equal(none.ok, true)
  assert.equal(none.code, 'OK')
  assert.equal(none.requestSent, true)

  // A legacy confirm shape is accepted for compatibility but changes nothing.
  const one = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: 'BV1Gx411c7hQ',
    confirm: [true],
  })
  assert.equal(one.ok, true)

  const missingObject = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    confirm: [true, true],
  })
  assert.equal(missingObject.code, 'OBJECT_REQUIRED')

  const twoObjects = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: ['BV1', 'BV2'],
    confirm: [true, true],
  })
  assert.equal(twoObjects.code, 'ONE_OBJECT_ONLY')

  const unknownAction = await gatekeeper.authorizeWrite({
    action: 'like-video',
    object: 'BV1Gx411c7hQ',
    confirm: [true, true],
  })
  assert.equal(unknownAction.code, 'ACTION_NOT_ALLOWED')
  assert.equal(calls.length, 2)

  assert.equal(countConfirmations({ first: true, second: true }), 2)
  assert.equal(countConfirmations([true, true]), 2)
  assert.equal(countConfirmations(true), 1)
  assert.equal(countConfirmations([true, false, true]), 2)
  assert.equal(countConfirmations(['yes', 'no']), 0)
  assert.equal(countConfirmations({ first: 'ok', second: 'nope' }), 0)
  assert.equal(countConfirmations([{ confirmed: true }, { confirmed: true }]), 2)
})

test('an authorized write waits 2-5 seconds, calls transport once and journals', async (t) => {
  const directory = tempWorkspace(t)
  const journalPath = path.join(directory, 'local', 'account.json')
  const delays = []
  const calls = []
  const gatekeeper = await enabledGatekeeper(
    async (call) => {
      calls.push(call)
      return { status: 200, data: { code: 0 } }
    },
    {
      journalPath,
      sleep: async (milliseconds) => {
        delays.push(milliseconds)
      },
      random: () => 0.5,
    },
  )

  const result = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: 'BV1Gx411c7hQ',
    confirm: [true, true],
  })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'OK')
  assert.equal(result.requestSent, true)
  assert.equal(result.retried, false)
  assert.equal(result.status, 'succeeded')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { action: 'fav-add', object: 'BV1Gx411c7hQ' })
  assert.equal(delays.length, 1)
  assert.ok(delays[0] >= JITTER_MS.min && delays[0] <= JITTER_MS.max, `delay ${delays[0]}`)
  assert.match(result.journal.targetHash, /^[0-9a-f]{20}$/)
  assert.equal(result.journal.outcome, 'OK')

  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'))
  assert.equal(journal.entries.length, 1)
  assert.equal(journal.entries[0].requestSent, true)
  assert.equal(journal.entries[0].target, undefined)
  assert.equal(fs.readFileSync(journalPath, 'utf8').includes('SESSDATA'), false)
})

test('writes are serialized through one queue', async (t) => {
  const directory = tempWorkspace(t)
  let active = 0
  let maxActive = 0
  const order = []
  const gatekeeper = await enabledGatekeeper(
    async (call) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push(call.object)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return { status: 200 }
    },
    { journalPath: path.join(directory, 'local', 'account.json') },
  )
  const results = await Promise.all([
    gatekeeper.authorizeWrite({ action: 'follow', object: 'user-a', confirm: [true, true] }),
    gatekeeper.authorizeWrite({ action: 'follow', object: 'user-b', confirm: [true, true] }),
    gatekeeper.authorizeWrite({ action: 'follow', object: 'user-c', confirm: [true, true] }),
  ])
  assert.deepEqual(order, ['user-a', 'user-b', 'user-c'])
  assert.equal(maxActive, 1)
  assert.equal(results.every((result) => result.ok), true)
  assert.equal(results.every((result) => result.requestSent), true)
  assert.equal(results.every((result) => result.retried === false), true)
})

test('412/429 opens the breaker and is never retried', async (t) => {
  const directory = tempWorkspace(t)
  let fakeNow = Date.parse('2026-12-10T00:00:00.000Z')
  let callCount = 0
  let nextStatus = 429
  const gatekeeper = await enabledGatekeeper(
    async () => {
      callCount += 1
      return { status: nextStatus }
    },
    {
      journalPath: path.join(directory, 'local', 'account.json'),
      now: () => fakeNow,
      breakerCooldownMs: 60_000,
    },
  )

  const first = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: 'BV1Gx411c7hQ',
    confirm: [true, true],
  })
  assert.equal(first.ok, false)
  assert.equal(first.code, 'HTTP_429')
  assert.equal(first.requestSent, true)
  assert.equal(first.retried, false)
  assert.equal(first.breakerOpen, true)
  assert.equal(first.breakerResumeAt, fakeNow + 60_000)
  assert.equal(callCount, 1)

  const blocked = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: 'BV1Gx411c7hQ',
    confirm: [true, true],
  })
  assert.equal(blocked.code, 'CIRCUIT_OPEN')
  assert.equal(blocked.requestSent, false)
  assert.equal(callCount, 1)

  fakeNow += 60_001
  nextStatus = 200
  const recovered = await gatekeeper.authorizeWrite({
    action: 'fav-add',
    object: 'BV1Gx411c7hQ',
    confirm: [true, true],
  })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.code, 'OK')
  assert.equal(callCount, 2)

  let calls412 = 0
  const breaker412 = await enabledGatekeeper(
    async () => {
      calls412 += 1
      return { status: 412 }
    },
    { journalPath: path.join(directory, 'local', 'account-412.json'), grantsPath: path.join(directory, 'local', 'grants-412.json') },
  )
  const refused = await breaker412.authorizeWrite({
    action: 'follow',
    object: 'user-a',
    confirm: [true, true],
  })
  assert.equal(refused.code, 'HTTP_412')
  assert.equal(refused.retried, false)
  const refusedAgain = await breaker412.authorizeWrite({
    action: 'follow',
    object: 'user-a',
    confirm: [true, true],
  })
  assert.equal(refusedAgain.code, 'CIRCUIT_OPEN')
  assert.equal(calls412, 1)
})

test('credential-shaped write payloads are refused before transport', async () => {
  const calls = []
  const gatekeeper = await enabledGatekeeper(async (call) => {
    calls.push(call)
    return { status: 200 }
  })

  const secretPayload = await gatekeeper.authorizeWrite({
    action: 'follow',
    object: 'user-a',
    confirm: [true, true],
    payload: { SESSDATA: 'secret-value' },
  })
  assert.equal(secretPayload.code, 'CREDENTIAL_IN_PAYLOAD')
  assert.equal(secretPayload.requestSent, false)

  const secretObject = await gatekeeper.authorizeWrite({
    action: 'follow',
    object: { name: 'user-a', access_token: 'abc' },
    confirm: [true, true],
  })
  assert.equal(secretObject.code, 'CREDENTIAL_IN_PAYLOAD')

  const secretValue = await gatekeeper.authorizeWrite({
    action: 'follow',
    object: 'user-a',
    confirm: [true, true],
    payload: { note: 'Bearer abcdefghijklmnop' },
  })
  assert.equal(secretValue.code, 'CREDENTIAL_IN_PAYLOAD')
  assert.equal(calls.length, 0)
})

test('gates persist locally and unknown gates are refused', (t) => {
  const directory = tempWorkspace(t)
  const gatesFile = path.join(directory, 'local', 'gates.json')
  assert.deepEqual(readGates(gatesFile), { ...DEFAULT_GATES })

  const written = writeGates(gatesFile, { accountWrites: true }, {
    now: () => Date.parse('2026-12-10T00:00:00.000Z'),
  })
  assert.equal(written.accountWrites, true)
  assert.equal(readGates(gatesFile).accountWrites, true)

  // The default clock must work without an injected timestamp.
  writeGates(gatesFile, { accountWrites: true, noteMaking: true })
  assert.equal(readGates(gatesFile).accountWrites, true)

  const gatekeeper = createGatekeeper({
    gatesPath: gatesFile,
    transport: async () => ({ status: 200 }),
    sleep: async () => {},
  })
  // A legacy raw true without a recorded two-step grant is not effective.
  assert.equal(gatekeeper.getGates().accountWrites, false)
  assert.equal(gatekeeper.getGrantStatus().legacyNeedsReauthorization, true)
  assert.throws(
    () => gatekeeper.setGate('accountWrites', true),
    (error) => error.name === 'GateError' && error.code === 'TWO_STEP_REQUIRED',
  )
  gatekeeper.setGate('accountWrites', false)
  assert.equal(readGates(gatesFile).accountWrites, false)
  gatekeeper.setGate('noteMaking', false)
  assert.equal(readGates(gatesFile).noteMaking, false)

  assert.throws(
    () => setGate(DEFAULT_GATES, 'allowCookies', true),
    (error) => error.name === 'GateError' && error.code === 'INVALID_GATE',
  )
  assert.throws(
    () => normalizeGates({ accountWrites: 'yes' }),
    (error) => error.code === 'INVALID_GATE',
  )
  assert.equal(BREAKER_COOLDOWN_MS, 600_000)
})
