/**
 * Agent-runtime capabilities: conventions (N-01), user skills (N-02),
 * intent catalog (N-03), shared write contract (N-05) and 500 redaction (D-09).
 *
 * Every test uses a temporary data root; nothing touches real notes, credentials
 * or the installed bundle. Run from the plugin directory:
 *   node --test tests/agent-runtime.test.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  WRITE_ERROR_SUFFIXES,
  checkVersion,
  contentDiff,
  contractFailure,
  requireConfirm,
  validateWriteContent,
  validateWriteId,
  writeErrorCode,
} from '../src/write-contract.js'
import {
  composeRuntimeSkillContent,
  readConventions,
  writeConventions,
} from '../src/conventions.js'
import {
  BUILTIN_SKILL_ID,
  SKILL_ID_RE,
  createSkillProvider,
  deleteSkill,
  listSkillCandidates,
  parseSkillDocument,
  readSkill,
  writeSkill,
} from '../src/skills.js'
import {
  CATALOG_GROUPS,
  CATALOG_VERSION,
  catalogSummary,
  createCatalogProvider,
  describeCatalog,
  getCatalogEntry,
} from '../src/catalog.js'
import {
  API_PATH,
  HTTP_ACTIONS,
  createApiHandler,
} from '../src/http.js'
import {
  GLOBAL_TOOL_NAMES,
  SCOPED_TOOL_NAMES,
  TOOL_NAMES,
  registerTools,
} from '../src/tools.js'
import { assertSafeWritePath, ensureLayout, resolvePaths } from '../src/paths.js'
import { createStore } from '../src/store.js'
import { createOrchestrator } from '../src/orchestrator.js'
import { createAccount } from '../src/account.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.join(HERE, '..')
const ORIGIN = 'http://127.0.0.1:17100'
const FIXED_NOW = '2026-12-16T06:00:00.000Z'

function tempWorkspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-runtime-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function makePaths(t) {
  const paths = resolvePaths({ workspacePath: tempWorkspace(t) })
  ensureLayout(paths)
  return paths
}

function skillText(name = 'my-flow') {
  return [
    '---',
    `name: ${name}`,
    'description: 用户自定义的工作流程，需要整理证据时使用。',
    'whenToUse: 需要按固定流程核对证据并汇报时使用。',
    '---',
    '',
    '# 自定义流程',
    '',
    '先读候选，再按需取正文，最后如实汇报失败。',
    '',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// N-05 · shared write contract
// ---------------------------------------------------------------------------

test('N-05: the three surfaces share one error-code vocabulary', () => {
  for (const suffix of ['CONFIRM_REQUIRED', 'STALE', 'INVALID_ID', 'INVALID_CONTENT', 'CONTENT_TOO_LARGE', 'BUILTIN', 'IN_USE', 'NOT_FOUND', 'WRITE_FAILED', 'HISTORY_FAILED', 'DELETE_FAILED']) {
    assert.ok(WRITE_ERROR_SUFFIXES.includes(suffix), suffix)
  }
  const prefixes = ['TEMPLATE', 'SKILL', 'CONVENTION']
  const sets = prefixes.map((prefix) => WRITE_ERROR_SUFFIXES.map((suffix) => writeErrorCode(prefix, suffix)))
  assert.equal(new Set(sets.flat()).size, prefixes.length * WRITE_ERROR_SUFFIXES.length)
  assert.equal(writeErrorCode('SKILL', 'STALE'), 'SKILL_STALE')
  assert.equal(contractFailure('SKILL', 'STALE', '内容已变', { currentVersion: 'sha256:abc' }).ok, false)
  assert.equal(contractFailure('SKILL', 'STALE', '内容已变').code, 'SKILL_STALE')
  assert.equal(requireConfirm(undefined, 'SKILL').code, 'SKILL_CONFIRM_REQUIRED')
  assert.equal(requireConfirm(true, 'SKILL'), null)
  assert.equal(checkVersion(undefined, 'sha256:abc', 'CONVENTION'), null)
  assert.equal(checkVersion('sha256:abc', 'sha256:abc', 'CONVENTION'), null)
  const stale = checkVersion('sha256:old', 'sha256:new', 'CONVENTION')
  assert.equal(stale.code, 'CONVENTION_STALE')
  assert.equal(stale.currentVersion, 'sha256:new')
  assert.equal(validateWriteId('good-id', SKILL_ID_RE, 'SKILL'), null)
  assert.equal(validateWriteId('../evil', SKILL_ID_RE, 'SKILL').code, 'SKILL_INVALID_ID')
  assert.equal(validateWriteContent('正文', { prefix: 'SKILL' }), null)
  assert.equal(validateWriteContent('x'.repeat(65 * 1024), { prefix: 'SKILL' }).code, 'SKILL_CONTENT_TOO_LARGE')
  assert.equal(validateWriteContent('SESSDATA=abcdefghijklmnopqrstuvwxyz0123456789', { prefix: 'SKILL' }).code, 'SKILL_INVALID_CONTENT')
})

test('N-05: contentDiff is bounded, pure and gives the user a reviewable diff', () => {
  const diff = contentDiff('第一行\n第二行\n', '第一行\n第三行\n')
  assert.equal(diff.changed, true)
  assert.ok(diff.added >= 1)
  assert.ok(diff.removed >= 1)
  assert.ok(diff.preview.length <= 120)
  assert.ok(diff.preview.some((line) => line.startsWith('+')))
  assert.ok(diff.preview.some((line) => line.startsWith('-')))
  assert.equal(contentDiff('同', '同').changed, false)
  const huge = contentDiff('a\n', `${'b\n'.repeat(500)}`)
  assert.ok(huge.preview.length <= 120)
})

// ---------------------------------------------------------------------------
// N-01 · runtime conventions
// ---------------------------------------------------------------------------

test('N-01: conventions get/set confirm → version → history, with stale and size guards', (t) => {
  const paths = makePaths(t)
  assert.equal(readConventions(paths).exists, false)
  assert.equal(readConventions(paths).content, '')

  const file = assertSafeWritePath(paths, path.join(paths.localDir, 'conventions.md'))
  const proposal = '## 运行时约定\n\n先读候选清单，再取正文。\n'
  const pending = writeConventions(paths, { content: proposal, now: FIXED_NOW })
  assert.equal(pending.ok, false)
  assert.equal(pending.code, 'CONVENTION_CONFIRM_REQUIRED')
  assert.ok(pending.diff && pending.diff.preview.length > 0)
  assert.equal(fs.existsSync(file), false, 'no write before confirmation')

  const written = writeConventions(paths, { content: proposal, confirm: true, now: FIXED_NOW })
  assert.equal(written.ok, true)
  assert.match(written.version, /^sha256:/)
  assert.equal(fs.readFileSync(file, 'utf8'), proposal)
  assert.ok(written.historyFile === null || written.historyFile === undefined, 'first write has no previous copy')

  const stale = writeConventions(paths, { content: '别的约定', baseVersion: 'sha256:old', confirm: true, now: FIXED_NOW })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'CONVENTION_STALE')
  assert.equal(fs.readFileSync(file, 'utf8'), proposal)

  const second = writeConventions(paths, {
    content: '## 新约定\n',
    baseVersion: written.version,
    confirm: true,
    now: '2026-12-16T07:00:00.000Z',
  })
  assert.equal(second.ok, true)
  assert.ok(second.historyFile && fs.existsSync(second.historyFile), 'overwrite is backed up')
  assert.equal(fs.readFileSync(second.historyFile, 'utf8'), proposal)

  const oversize = writeConventions(paths, { content: 'x'.repeat(70 * 1024), confirm: true })
  assert.equal(oversize.ok, false)
  assert.equal(oversize.code, 'CONVENTION_CONTENT_TOO_LARGE')
  const notConfirmedAgain = writeConventions(paths, { content: 'x'.repeat(70 * 1024) })
  assert.equal(notConfirmedAgain.code, 'CONVENTION_CONFIRM_REQUIRED', 'confirm gate comes first')
})

test('N-01: conventions never store credential-shaped text', (t) => {
  const paths = makePaths(t)
  const result = writeConventions(paths, {
    content: 'SESSDATA=abcdefghijklmnopqrstuvwxyz0123456789',
    confirm: true,
    now: FIXED_NOW,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CONVENTION_INVALID_CONTENT')
  assert.equal(result.reason, 'CREDENTIAL_IN_PAYLOAD')
  assert.equal(readConventions(paths).exists, false)
})

test('N-01: runtime skill content composes conventions dynamically', () => {
  const composed = composeRuntimeSkillContent('# B站笔记\n\n正文', '## 约定\n\n先预览。\n')
  assert.ok(composed.includes('# B站笔记'))
  assert.ok(composed.includes('运行时约定'))
  assert.ok(composed.includes('先预览。'))
  assert.equal(composeRuntimeSkillContent('# B站笔记', ''), '# B站笔记')
  assert.equal(composeRuntimeSkillContent('# B站笔记', null), '# B站笔记')
})

// ---------------------------------------------------------------------------
// N-02 · user generated skills and the two-level provider
// ---------------------------------------------------------------------------

test('N-02: skills write/delete use confirm, id, history and builtin guards', (t) => {
  const paths = makePaths(t)
  const invalid = writeSkill(paths, { id: '../evil', content: skillText(), confirm: true })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'SKILL_INVALID_ID')
  assert.equal(assertSafeWritePath(paths, path.join(paths.dataRoot, 'evil'), { label: 'x' }).includes('evil'), true)

  const pending = writeSkill(paths, { id: 'my-flow', content: skillText(), now: FIXED_NOW })
  assert.equal(pending.ok, false)
  assert.equal(pending.code, 'SKILL_CONFIRM_REQUIRED')
  assert.ok(pending.diff.preview.length > 0)
  assert.equal(listSkillCandidates(paths).length, 0)

  const written = writeSkill(paths, { id: 'my-flow', content: skillText(), confirm: true, now: FIXED_NOW })
  assert.equal(written.ok, true)
  const file = path.join(paths.skillsDir, 'my-flow', 'SKILL.md')
  assert.equal(fs.readFileSync(file, 'utf8'), skillText())
  assert.ok(written.historyFile === null || written.historyFile === undefined)

  const parsed = parseSkillDocument(fs.readFileSync(file, 'utf8'))
  assert.equal(parsed.name, 'my-flow')
  assert.ok(parsed.description.includes('自定义'))
  assert.ok(parsed.whenToUse.includes('核对证据'))
  assert.ok(parsed.content.startsWith('# 自定义流程'))
  assert.equal(parsed.content.startsWith('---'), false)

  const stale = writeSkill(paths, {
    id: 'my-flow',
    content: skillText('my-flow-2'),
    baseVersion: 'sha256:stale',
    confirm: true,
  })
  assert.equal(stale.code, 'SKILL_STALE')
  const updated = writeSkill(paths, {
    id: 'my-flow',
    content: skillText('my-flow-2'),
    baseVersion: written.version,
    confirm: true,
    now: '2026-12-16T07:00:00.000Z',
  })
  assert.equal(updated.ok, true)
  assert.ok(fs.existsSync(updated.historyFile))
  assert.equal(fs.readFileSync(updated.historyFile, 'utf8'), skillText())

  const missingFrontmatter = writeSkill(paths, { id: 'bad-skill', content: '# 无 frontmatter', confirm: true })
  assert.equal(missingFrontmatter.ok, false)
  assert.equal(missingFrontmatter.code, 'SKILL_INVALID_CONTENT')

  const read = readSkill(paths, 'my-flow')
  assert.equal(read.ok, true)
  assert.equal(read.version, updated.version)
  assert.equal(read.document.name, 'my-flow-2')
  assert.equal(deleteSkill(paths, { id: 'my-flow' }).code, 'SKILL_CONFIRM_REQUIRED')
  assert.equal(deleteSkill(paths, { id: BUILTIN_SKILL_ID, confirm: true }).code, 'SKILL_BUILTIN')
  assert.equal(deleteSkill(paths, { id: 'my-flow', confirm: true, referenced: 2 }).code, 'SKILL_IN_USE')
  assert.equal(deleteSkill(paths, { id: 'my-flow', confirm: true }).ok, true)
  assert.equal(listSkillCandidates(paths).length, 0)
})

test('N-02: SkillProvider list() is dynamic and get() loads only one body', async (t) => {
  const paths = makePaths(t)
  const bundled = { name: 'bili-notes', description: '内置', whenToUse: '内置', content: '# B站笔记\n' }
  const provider = createSkillProvider(paths, bundled, { conventions: readConventions })
  assert.equal(provider.name, 'dsh-zhiku')
  const initial = await provider.list()
  assert.equal(initial.length, 1)
  assert.equal(initial[0].name, 'bili-notes')
  assert.equal(initial[0].source, 'bundled')
  assert.equal(initial[0].rank, 600, 'BUNDLED_RANK from the 0.3.0-rc.2 probe')
  assert.equal('content' in initial[0], false, 'candidates never carry bodies')
  const bundledDefinition = await provider.get(initial[0])
  assert.ok(bundledDefinition.content.includes('# B站笔记'))
  assert.equal('rank' in bundledDefinition, false, 'SkillDefinition has no rank (probe C-6)')
  assert.equal('locator' in bundledDefinition, false, 'SkillDefinition has no locator')

  writeSkill(paths, { id: 'my-flow', content: skillText(), confirm: true, now: FIXED_NOW })
  writeConventions(paths, { content: '## 约定\n\n动态生效\n', confirm: true, now: FIXED_NOW })
  const refreshed = await provider.list()
  assert.equal(refreshed.length, 2, 'new skill is discovered without a bundle reload')
  const candidate = refreshed.find((row) => row.locator === 'my-flow')
  assert.equal(candidate.source, 'custom')
  assert.equal(candidate.rank, 650, 'user skills rank just above bundled')
  assert.equal(Number.isFinite(candidate.rank), true)
  assert.equal('content' in candidate, false)
  const definition = await provider.get(candidate)
  assert.ok(definition.content.includes('# 自定义流程'))
  assert.equal('rank' in definition, false)
  assert.equal('locator' in definition, false)
  assert.ok(definition.content.startsWith('---') === false)
  const dynamicBundled = await provider.get(refreshed.find((row) => row.source === 'bundled'))
  assert.ok(dynamicBundled.content.includes('动态生效'), 'conventions are composed at get() time')
  assert.equal(await provider.get({ locator: 'missing' }), null, 'unknown locator fails closed')
})

test('N-02: a symlinked skill directory cannot escape the data root', (t) => {
  const paths = makePaths(t)
  const outside = tempWorkspace(t)
  const outsideFile = path.join(outside, 'SKILL.md')
  fs.writeFileSync(outsideFile, skillText('escaped'))
  fs.mkdirSync(paths.skillsDir, { recursive: true })
  try {
    fs.symlinkSync(outside, path.join(paths.skillsDir, 'escaped'), 'dir')
  } catch {
    return // symlinks unavailable on this host; nothing to assert
  }
  assert.equal(listSkillCandidates(paths).some((row) => row.id === 'escaped'), false)
  assert.equal(readSkill(paths, 'escaped').ok, false)
  assert.equal(writeSkill(paths, { id: 'escaped', content: skillText(), confirm: true }).ok, false)
})

// ---------------------------------------------------------------------------
// N-03 · intent catalog
// ---------------------------------------------------------------------------

test('N-03: catalog is grouped by intent, candidates are light and bodies are per-entry', async () => {
  const described = describeCatalog()
  assert.equal(described.ok, true)
  assert.equal(described.version, CATALOG_VERSION)
  assert.equal(described.groups.length, CATALOG_GROUPS.length)
  assert.equal(CATALOG_GROUPS.length, 6)
  assert.ok(described.entries.length >= 10)
  for (const entry of described.entries) {
    for (const field of ['id', 'kind', 'path', 'description', 'whenToUse', 'entryAction', 'sizeHint', 'pagination', 'mutability', 'tags', 'group']) {
      assert.ok(entry[field] !== undefined, `${entry.id}.${field}`)
    }
    assert.equal('content' in entry, false, 'candidate has no body')
    assert.ok(CATALOG_GROUPS.includes(entry.group))
  }
  const one = getCatalogEntry(described.entries[0].id)
  assert.equal(one.ok, true)
  assert.ok(one.content.length > 0)
  assert.equal(getCatalogEntry('not-there').code, 'CATALOG_ENTRY_NOT_FOUND')
  const summary = catalogSummary()
  assert.equal(summary.version, CATALOG_VERSION)
  assert.equal(Object.keys(summary.groups).length, 6)
  assert.equal(summary.entryCount, described.entries.length)
  assert.equal('entries' in summary, false, 'bootstrap stays light')

  const provider = createCatalogProvider()
  const listed = await provider.list()
  assert.equal(listed.length, described.entries.length)
  assert.equal('content' in listed[0], false)
  const definition = await provider.get(listed[0])
  assert.ok(definition.content.length > 0)
  assert.equal(await provider.get({ locator: 'missing' }), null)
})

test('N-03: HTTP exposes describe_catalog / get_catalog_entry and bootstrap stays light', async (t) => {
  const host = makeHttpHost(t)
  assert.equal(HTTP_ACTIONS.includes('describe_catalog'), true)
  assert.equal(HTTP_ACTIONS.includes('get_catalog_entry'), true)
  const listed = await invoke(host.handler, { action: 'describe_catalog' })
  assert.equal(listed.status, 200)
  assert.equal(listed.body.ok, true)
  assert.equal(listed.body.data.version, CATALOG_VERSION)
  assert.equal(listed.body.data.entries.every((row) => !('content' in row)), true)
  const id = listed.body.data.entries[0].id
  const one = await invoke(host.handler, { action: 'get_catalog_entry', payload: { id } })
  assert.equal(one.body.ok, true)
  assert.equal(typeof one.body.data.content, 'string')
  const missing = await invoke(host.handler, { action: 'get_catalog_entry', payload: { id: '../evil' } })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.error.code, 'CATALOG_ENTRY_NOT_FOUND')
  const boot = await invoke(host.handler, { action: 'bootstrap' })
  assert.equal(boot.body.ok, true)
  assert.equal(boot.body.data.catalog.version, CATALOG_VERSION)
  assert.equal('entries' in boot.body.data.catalog, false)
})

// ---------------------------------------------------------------------------
// D-09 · INTERNAL 500 redaction
// ---------------------------------------------------------------------------

test('D-09: INTERNAL 500 hides the raw cause but logs it; ApiError detail is unchanged', async (t) => {
  const host = makeHttpHost(t, { explode: true })
  const logged = []
  host.ctx.logger.error = (message) => logged.push(String(message))
  host.ctx.logger.warn = (message) => logged.push(String(message))
  const secret = 'C:\\private\\absolute\\path\\to\\internal\\module.js'
  host.secret = secret
  const internal = await invoke(host.handler, { action: 'list_notes' })
  assert.equal(internal.status, 500)
  assert.equal(internal.body.error.code, 'INTERNAL')
  assert.equal(internal.body.error.message.includes(secret), false)
  assert.equal(JSON.stringify(internal.body).includes(secret), false)
  assert.equal(logged.some((line) => line.includes(secret)), true, 'detail goes to the logger')

  const apiError = await invoke(host.handler, { action: 'get_note', payload: {} })
  assert.equal(apiError.status, 400)
  assert.equal(apiError.body.error.code, 'ID_REQUIRED')
})

test('D-09: structured ApiError detail still reaches the caller', async (t) => {
  const host = makeHttpHost(t)
  const result = await invoke(host.handler, { action: 'get_template', payload: { id: 'nope' } })
  assert.equal(result.body.ok, false)
  assert.equal(typeof result.body.error.code, 'string')
})

// ---------------------------------------------------------------------------
// Tool surface (N-01 / N-02 / N-03)
// ---------------------------------------------------------------------------

test('new model tools are registered and scoped fail-closed like the other heavy tools', (t) => {
  for (const name of ['bili_notes.conventions', 'bili_notes.skills', 'bili_notes.catalog', 'bili_notes.transcript_lookup']) {
    assert.equal(TOOL_NAMES.includes(name), true)
    assert.equal(SCOPED_TOOL_NAMES.includes(name), true)
    assert.equal(GLOBAL_TOOL_NAMES.includes(name), false)
  }
  const registered = []
  const ctx = {
    tools: { register(definition) { registered.push(definition); return () => {} } },
    logger: { warn() {} },
  }
  const paths = makePaths(t)
  const store = createStore({ workspacePath: paths.workspaceRoot, dataDirName: paths.dataDirName })
  const orchestrator = createOrchestrator({ store, config: {} })
  const tools = registerTools(ctx, {
    orchestrator,
    account: { status: () => ({}) },
    store,
    paths,
    workspaceRoot: paths.dataRoot,
  })
  assert.equal(registered.length, 15)
  assert.equal(tools.names.length, 15)
  for (const definition of registered) {
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.output.schema.type, 'object')
    assert.equal(typeof definition.execute, 'function')
  }
})

test('conventions / skills / catalog tools return structured results and never fail open', async (t) => {
  const registered = []
  const ctx = { tools: { register(def) { registered.push(def); return () => {} } }, logger: { warn() {} } }
  const paths = makePaths(t)
  const store = createStore({ workspacePath: paths.workspaceRoot, dataDirName: paths.dataDirName })
  const orchestrator = createOrchestrator({ store, config: {} })
  registerTools(ctx, {
    orchestrator,
    account: { status: () => ({}) },
    store,
    paths,
    workspaceRoot: paths.dataRoot,
    skillRuntime: { mode: 'provider', requiresReload: false, refresh: () => 'notified' },
  })
  const run = async (name, args) => {
    const definition = registered.find((row) => row.name === name)
    return definition.execute(args ?? {})
  }
  assert.equal((await run('bili_notes.conventions', { action: 'get' })).ok, true)
  const pending = await run('bili_notes.conventions', { action: 'set', content: '约定：先预览再写' })
  assert.equal(pending.ok, false)
  assert.equal(pending.error.code, 'CONVENTION_CONFIRM_REQUIRED')
  assert.equal((await run('bili_notes.conventions', { action: 'set', content: '约定：先预览再写', confirm: true })).ok, true)
  assert.equal((await run('bili_notes.skills', { action: 'list' })).ok, true)
  const skillPending = await run('bili_notes.skills', { action: 'write', id: 'my-flow', content: skillText() })
  assert.equal(skillPending.error.code, 'SKILL_CONFIRM_REQUIRED')
  const written = await run('bili_notes.skills', { action: 'write', id: 'my-flow', content: skillText(), confirm: true })
  assert.equal(written.ok, true)
  assert.equal(written.refresh, 'notified')
  assert.equal((await run('bili_notes.skills', { action: 'read', id: 'my-flow' })).ok, true)
  assert.equal((await run('bili_notes.skills', { action: 'delete', id: BUILTIN_SKILL_ID, confirm: true })).error.code, 'SKILL_BUILTIN')
  const catalog = await run('bili_notes.catalog', { action: 'list' })
  assert.equal(catalog.ok, true)
  assert.equal(catalog.version, CATALOG_VERSION)
  assert.equal(Number.isInteger(catalog.version), true)
  // Regression: DSH validates the output before returning it to PTC. The shared
  // schema used to allow only string/null versions, which rejected catalog/list.
  const catalogSchema = registered.find((row) => row.name === 'bili_notes.catalog').output.schema
  assert.equal(catalogSchema.properties.version.oneOf.some((branch) => branch.type === 'integer'), true)
  assert.equal(catalogSchema.properties.version.oneOf.filter((branch) => branch.type === 'integer').length, 1)
  assert.equal(catalog.entries.every((row) => !('content' in row)), true)
  const entry = await run('bili_notes.catalog', { action: 'read', id: catalog.entries[0].id })
  assert.equal(entry.ok, true)
  assert.ok(entry.content.length > 0)
  assert.equal((await run('bili_notes.catalog', { action: 'nope' })).ok, false)
})

/** Minimal watch service: enough for folders/rule/poll to answer `ok:true`. */
function makeWatchStub() {
  const rules = {
    schemaVersion: 1,
    enabled: false,
    mode: 'allowlist',
    folders: {},
    maxPerRun: 2,
    schedule: null,
  }
  return {
    getStatus: () => ({ enabled: false, running: false, mode: 'allowlist' }),
    getRules: () => rules,
    setRules: () => ({ ok: true, rules }),
    listFolders: async () => ({ ok: true, mode: 'local', rules, folders: [], refreshed: false }),
    preview: async () => ({ ok: true, planned: [], mode: 'auto' }),
    runCycle: async () => ({ ok: true, noted: [], planned: [], skipped: [], failed: [] }),
  }
}

test('M5: source defaults to bilibili, accepts bili, and rejects unknown ids without throwing', async (t) => {
  const registered = []
  const ctx = { tools: { register(def) { registered.push(def); return () => {} } }, logger: { warn() {} } }
  const paths = makePaths(t)
  const store = createStore({ workspacePath: paths.workspaceRoot, dataDirName: paths.dataDirName })
  const orchestrator = createOrchestrator({ store, config: {} })
  const tools = registerTools(ctx, {
    orchestrator,
    account: { status: () => ({}) },
    store,
    paths,
    watch: makeWatchStub(),
    workspaceRoot: paths.dataRoot,
  })
  const run = async (name, args) => {
    const definition = registered.find((row) => row.name === name)
    return definition.execute(args ?? {})
  }

  // knowledge.sources is a registered, read-only, scoped tool.
  assert.equal(TOOL_NAMES.includes('knowledge.sources'), true)
  assert.equal(SCOPED_TOOL_NAMES.includes('knowledge.sources'), true)
  assert.equal(GLOBAL_TOOL_NAMES.includes('knowledge.sources'), false)
  assert.equal(tools.names.includes('knowledge.sources'), true)

  // Omitted source == explicit bilibili == alias bili.
  const foldersDefault = await run('bili_notes.folders', {})
  const foldersExplicit = await run('bili_notes.folders', { source: 'bilibili' })
  const foldersAlias = await run('bili_notes.folders', { source: 'bili' })
  assert.equal(foldersDefault.ok, true)
  assert.equal(foldersDefault.source, 'bilibili')
  assert.equal(foldersExplicit.source, 'bilibili')
  assert.equal(foldersAlias.source, 'bilibili')

  const ruleDefault = await run('bili_notes.rule', { action: 'get' })
  const ruleExplicit = await run('bili_notes.rule', { action: 'get', source: 'BiLi ' })
  assert.equal(ruleDefault.source, 'bilibili')
  assert.equal(ruleExplicit.source, 'bilibili')

  const pollDefault = await run('bili_notes.poll', { dryRun: true })
  assert.equal(pollDefault.ok, true)
  assert.equal(pollDefault.source, 'bilibili')

  const searchDefault = await run('bili_notes.kb_search', { query: '辣子鸡' })
  const searchExplicit = await run('bili_notes.kb_search', { query: '辣子鸡', source: 'bilibili' })
  assert.equal(searchDefault.ok, true)
  assert.equal(searchDefault.source, 'bilibili')
  assert.deepEqual(searchDefault.hits, searchExplicit.hits)

  const statusDefault = await run('bili_notes.status', {})
  assert.equal(statusDefault.source, 'bilibili')
  assert.equal(typeof statusDefault.sourceRoot, 'string')
  assert.equal(statusDefault.layout, paths.layout)

  // Unknown / wrong-typed ids are structured failures, never exceptions.
  const unknown = await run('bili_notes.kb_search', { query: 'x', source: 'youtube' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'INVALID_SOURCE')
  assert.equal((await run('bili_notes.folders', { source: 42 })).error.code, 'INVALID_SOURCE')
  assert.equal((await run('bili_notes.templates', { action: 'list', source: 'nope' })).code, 'INVALID_SOURCE')
  // A registered placeholder source must not answer with another source's data.
  const xhs = await run('bili_notes.kb_search', { query: 'x', source: 'xhs' })
  assert.equal(xhs.ok, false)
  assert.equal(xhs.error.code, 'SOURCE_UNAVAILABLE')
  assert.equal((await run('bili_notes.run', { request: '小红书笔记', source: 'xhs' })).error.code, 'SOURCE_UNAVAILABLE')

  // knowledge.sources: structure + honest counts.
  const sources = await run('knowledge.sources', {})
  assert.equal(sources.ok, true)
  assert.equal(sources.dataRoot, paths.dataRoot)
  assert.equal(sources.layout, paths.layout)
  assert.equal(sources.sources.length, 2)
  const [bili, xhsRow] = sources.sources
  assert.equal(bili.id, 'bilibili')
  assert.equal(bili.name, 'B站笔记')
  assert.equal(bili.dir, 'B站笔记')
  assert.equal(bili.entry, 'bili-notes')
  assert.deepEqual(bili.aliases, ['bili', 'bilibili'])
  assert.equal(bili.available, true)
  assert.equal(bili.root, paths.sourceRoot)
  assert.equal(bili.counted, true)
  assert.equal(Number.isInteger(bili.noteCount), true)
  assert.equal(Number.isInteger(bili.collectionCount), true)
  assert.equal(Number.isInteger(bili.pendingCount), true)
  assert.equal(xhsRow.id, 'xhs')
  assert.equal(xhsRow.name, '小红书笔记')
  assert.equal(xhsRow.available, false)
  assert.equal(xhsRow.root, null)
  assert.equal(xhsRow.counted, false)
  assert.equal(xhsRow.noteCount, 0)
})

test('M5: a v3 root keeps per-source data under 知库/B站笔记 and reports it', async (t) => {
  const workspacePath = tempWorkspace(t)
  const dataRoot = path.join(workspacePath, '知库')
  fs.mkdirSync(path.join(dataRoot, 'B站笔记', 'notes'), { recursive: true })
  const paths = resolvePaths({ workspacePath })
  assert.equal(paths.layout, 'v3')

  const registered = []
  const ctx = { tools: { register(def) { registered.push(def); return () => {} } }, logger: { warn() {} } }
  const store = createStore({ workspacePath })
  const orchestrator = createOrchestrator({ store, config: {} })
  registerTools(ctx, {
    orchestrator,
    account: { status: () => ({}) },
    store,
    paths,
    watch: makeWatchStub(),
    workspaceRoot: paths.dataRoot,
  })
  const run = async (name, args) => {
    const definition = registered.find((row) => row.name === name)
    return definition.execute(args ?? {})
  }

  // Templates follow the source folder, not the library root.
  const listed = await run('bili_notes.templates', { action: 'list' })
  assert.equal(listed.ok, true)
  assert.equal(listed.source, 'bilibili')
  assert.equal(listed.templates.length > 0, true)
  const templateFile = listed.templates[0].file
  assert.equal(
    path.relative(paths.sourceRoot, templateFile).startsWith('..'),
    false,
    `template file stays under the source folder: ${templateFile}`,
  )
  assert.equal(fs.existsSync(path.join(paths.sourceRoot, 'templates', 'recipe.json')), true)
  assert.equal(fs.existsSync(path.join(paths.dataRoot, 'templates')), false)

  const sources = await run('knowledge.sources', {})
  assert.equal(sources.layout, 'v3')
  assert.equal(sources.sources[0].root, path.join(dataRoot, 'B站笔记'))
  assert.equal(sources.sources[1].root, null)
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeHttpHost(t, { explode = false } = {}) {
  const workspacePath = tempWorkspace(t)
  const config = { workspacePath }
  const paths = resolvePaths(config)
  ensureLayout(paths)
  const store = createStore({ workspacePath, now: () => new Date(FIXED_NOW) })
  let secret = 'internal detail'
  if (explode) {
    store.listNotes = () => {
      const error = new Error(secret)
      error.code = 'PRIVATE_CAUSE'
      throw error
    }
  }
  const orchestrator = createOrchestrator({ store, config, now: () => new Date(FIXED_NOW) })
  const account = createAccount({ paths, config, now: () => new Date(FIXED_NOW) })
  const ctx = { logger: { info() {}, warn() {}, error() {} } }
  const handler = createApiHandler({
    store,
    orchestrator,
    account,
    paths,
    config,
    state: {},
    webServer: { getOrigin: () => ORIGIN },
    now: () => new Date(FIXED_NOW),
    ctx,
  })
  return {
    handler,
    ctx,
    paths,
    set secret(value) { secret = value },
  }
}

async function invoke(handler, { action, payload = {}, headers = {} } = {}) {
  const request = new Readable({ read() {} })
  request.method = 'POST'
  request.url = API_PATH
  request.headers = { 'content-type': 'application/json', origin: ORIGIN, ...headers }
  request.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8'))
  request.push(null)
  const chunks = []
  const response = {
    statusCode: 200,
    headers: {},
    writableEnded: false,
    setHeader(name, value) { this.headers[name] = value },
    end(value) { chunks.push(Buffer.from(String(value))); this.writableEnded = true },
  }
  try {
    await handler(request, response)
  } finally {
    request.destroy()
  }
  return { status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }
}
