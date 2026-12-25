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
  assert.equal(TOOL_NAMES.length, 15)
  assert.equal(SCOPED_TOOL_NAMES.length, 15)
  for (const name of ['bili_notes.settings', 'bili_notes.account', 'bili_notes.library']) {
    assert.equal(TOOL_NAMES.includes(name), true)
    assert.equal(SCOPED_TOOL_NAMES.includes(name), true)
  }
})

test('HTTP actions are a unique allowlist including all public editorial read/write names', () => {
  assert.equal(new Set(HTTP_ACTIONS).size, HTTP_ACTIONS.length)
  for (const name of [
    'bootstrap',
    'run_watch_now',
    'list_assessments',
    'speech_status',
    'video_ticket',
    'set_settings',
    'update_note_details',
    'trash_note',
    'list_note_trash',
    'restore_note_from_trash',
    'purge_note_from_trash',
    'get_write_grant',
    'enable_write_grant',
    'begin_write_grant',
    'confirm_write_grant',
    'revoke_write_grant',
    'list_account_groups',
    'get_account_journal',
    'rollback_account_batch',
    'reconcile_account_write',
    'reconcile_collections',
    'get_ai_settings',
    'list_accounts',
    'switch_account',
    'logout_account',
    'remove_account',
    'list_account_local_assets',
    'remove_account_local_assets',
  ]) assert.ok(HTTP_ACTIONS.includes(name), name)
  assert.equal(HTTP_ACTIONS.length, 69)
})

test('settings defaults and editorial threshold boundaries are executable', () => {
  const editorial = describeSettings({}).editorial
  assert.equal(editorial.assessment.enabled, true)
  assert.equal(editorial.assessment.threshold, 60)
  assert.equal(editorial.synthesis.enabled, true)
  assert.equal(editorial.synthesis.tier, 'basic')
  // New per-stage defaults: follow the host model by default, no team run,
  // no custom prompt override.
  assert.deepEqual(editorial.assessment.model, { provider: null, model: null, reasoningEffort: null })
  assert.deepEqual(editorial.synthesis.model, { provider: null, model: null, reasoningEffort: null })
  assert.equal(editorial.assessment.teamCollaboration, false)
  assert.equal(editorial.synthesis.teamCollaboration, false)
  assert.deepEqual(editorial.assessment.prompt, { system: null, user: null })
  assert.deepEqual(editorial.synthesis.prompt, { system: null, user: null })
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
