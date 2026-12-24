// Executable vocabulary for contracts that used to be copied into prose.
import test from 'node:test'
import assert from 'node:assert/strict'
import { GLOBAL_TOOL_NAMES, SCOPED_TOOL_NAMES, TOOL_NAMES } from '../src/tools.js'
import { HTTP_ACTIONS, describeSettings } from '../src/http.js'
import { ASSESSMENT_THRESHOLD, ASSESSMENT_THRESHOLD_MAX, ASSESSMENT_THRESHOLD_MIN, EDITORIAL_TIERS, editorialSettingsOf, normaliseThreshold, validateEditorialPatch } from '../src/editorial.js'

test('agent tool vocabulary: no global tool; every plugin tool including status is workspace-scoped', () => {
  assert.deepEqual([...GLOBAL_TOOL_NAMES], [])
  assert.equal(SCOPED_TOOL_NAMES.includes('bili_notes.status'), true)
  assert.equal(new Set(TOOL_NAMES).size, TOOL_NAMES.length)
  assert.deepEqual([...TOOL_NAMES].sort(), [...GLOBAL_TOOL_NAMES, ...SCOPED_TOOL_NAMES].sort())
  assert.equal(TOOL_NAMES.length, 12)
  assert.equal(SCOPED_TOOL_NAMES.length, 12)
})

test('HTTP actions are a unique allowlist including all public editorial read/write names', () => {
  assert.equal(new Set(HTTP_ACTIONS).size, HTTP_ACTIONS.length)
  for (const name of ['bootstrap', 'run_watch_now', 'list_assessments', 'speech_status', 'video_ticket', 'set_settings', 'update_note_details', 'trash_note', 'list_note_trash', 'restore_note_from_trash', 'purge_note_from_trash']) assert.ok(HTTP_ACTIONS.includes(name), name)
  assert.equal(HTTP_ACTIONS.length, 55)
})

test('settings defaults and editorial threshold boundaries are executable', () => {
  assert.deepEqual(describeSettings({}).editorial, { assessment: { enabled: true, threshold: 60 }, synthesis: { enabled: true, tier: 'basic' } })
  assert.equal(ASSESSMENT_THRESHOLD, 60)
  assert.equal(ASSESSMENT_THRESHOLD_MIN, 0)
  assert.equal(ASSESSMENT_THRESHOLD_MAX, 100)
  assert.deepEqual([...EDITORIAL_TIERS], ['basic', 'community', 'web'])
  assert.equal(normaliseThreshold(0), 0)
  assert.equal(normaliseThreshold(100), 100)
  assert.equal(normaliseThreshold(101), 60)
  assert.equal(normaliseThreshold(-1), 60)
  assert.equal(normaliseThreshold('60'), 60)
  for (const threshold of [-1, 101, 1.5, '60', null, true]) {
    const result = validateEditorialPatch({ assessment: { threshold } })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'INVALID_EDITORIAL_THRESHOLD')
  }
  assert.deepEqual(editorialSettingsOf({ editorial: { assessment: false, synthesis: { tier: 'web' } } }).assessment.enabled, true)
})
