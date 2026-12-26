/**
 * Behavior tests for the template subsystem and the v2 note fields.
 *
 * Every test works in a temporary workspace; nothing touches real notes.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_TEMPLATES,
  DEFAULT_TEMPLATE_IDS,
  TEMPLATE_FIELD_TYPES,
  canonicalTemplateJson,
  deleteTemplate,
  listTemplates,
  readTemplate,
  saveTemplate,
  seedDefaultTemplates,
  templateBrief,
  templateVersionOf,
  validateTemplate,
  validateTemplateData,
} from '../src/templates.js'
import { TEMPLATE_ID_RE, validateNote } from '../src/contracts.js'
import { sha256 } from '../src/contracts.js'
import {
  PathError,
  assertTemplateId,
  ensureLayout,
  resolvePaths,
  templateFile,
  templateHistoryFile,
  templatePromptFile,
} from '../src/paths.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEMO_NOTE = JSON.parse(
  fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'),
)

const FIXED_NOW = '2026-12-16T06:00:00.000Z'

function tempWorkspace(t, prefix = 'bili-notes-templates-') {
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

function recipeData(overrides = {}) {
  return {
    outcome: '先让外壳定型，再复炸脱水；第二次听气泡，不看秒表。',
    ingredients: [
      { category: '主料', name: '带皮鸡腿肉', amount: '300 克', prep: '切成 2 厘米见方', claimId: 'claim_1' },
      { category: '辅料', name: '干辣椒', amount: '一小把', prep: '剪段去籽，温水泡软', claimId: 'claim_2' },
      { category: '调料', name: '生抽', amount: '一勺', prep: '炒香料后沿锅边淋入，调味', claimId: 'claim_3' },
    ],
    params: [
      { label: '油温', value: '六成热' },
    ],
    steps: [
      { n: 1, text: '第一次下锅只是定型，别急着翻动', claimId: 'claim_1' },
      { n: 2, text: '复炸要听气泡：先密后疏，声音变脆', detail: '颜色转金红就捞出', claimId: 'claim_3' },
    ],
    cautions: [
      { kind: 'conflict', title: '要不要拍粉', sides: ['原片：不拍粉', '长文：拍粉更脆'], claimId: 'claim_5' },
      { kind: 'pending', title: '复炸前静置五分钟？只有一条弹幕', claimId: 'claim_4' },
    ],
    practice: { verified: 4, todo: [{ text: '按听气泡复炸一次', done: false }], reviewDate: '2026-12-23' },
    ...overrides,
  }
}

const CLAIMS = [
  { id: 'claim_1', text: '第一次下锅别急着翻动，等外壳定型再翻面。' },
  { id: 'claim_2', text: '复炸不是给它上色，是把壳里最后那点水赶出去，脆度才立得住。' },
  { id: 'claim_3', text: '复炸要听气泡：先密后疏，声音从沙沙变成清脆。' },
  { id: 'claim_4', text: '有弹幕提到复炸前静置五分钟。' },
  { id: 'claim_5', text: '拍粉会让壳变厚，反而容易回软。' },
]

test('seedDefaultTemplates writes every built-in template + prompt and is idempotent', (t) => {
  const paths = makePaths(t)
  const first = seedDefaultTemplates(paths, { now: FIXED_NOW })
  assert.equal(first.ok, true)
  assert.equal(first.created.length, DEFAULT_TEMPLATES.length)
  assert.equal(DEFAULT_TEMPLATES.length, 7, 'recipe + tutorial + opinion + review + cornell + timeline + experience')
  for (const id of ['tutorial', 'experience']) assert.ok(DEFAULT_TEMPLATE_IDS.includes(id), `${id} is a built-in`)
  assert.deepEqual([...first.created].sort(), [...DEFAULT_TEMPLATE_IDS].sort())
  assert.deepEqual(first.skipped, [])

  for (const id of DEFAULT_TEMPLATE_IDS) {
    assert.equal(fs.existsSync(templateFile(paths, id)), true, `${id}.json exists`)
    assert.equal(fs.existsSync(templatePromptFile(paths, id)), true, `${id}.prompt.md exists`)
    const promptText = fs.readFileSync(templatePromptFile(paths, id), 'utf8')
    assert.match(promptText, /templateId/)
    assert.match(promptText, /templateData/)
    assert.match(promptText, /claimId/)
    assert.match(promptText, /cautions/)
  }

  const second = seedDefaultTemplates(paths, { now: FIXED_NOW })
  assert.equal(second.ok, true)
  assert.deepEqual(second.created, [])
  assert.deepEqual(second.updated, [])
  assert.equal(second.skipped.length, DEFAULT_TEMPLATES.length)

  // User edits survive re-seeding.
  fs.writeFileSync(templatePromptFile(paths, 'recipe'), '# 自定义提示\n', 'utf8')
  seedDefaultTemplates(paths)
  assert.equal(fs.readFileSync(templatePromptFile(paths, 'recipe'), 'utf8'), '# 自定义提示\n')

  const listed = listTemplates(paths)
  assert.equal(listed.ok, true)
  assert.equal(listed.templates.length, DEFAULT_TEMPLATES.length)
  assert.deepEqual(listed.errors, [])
  for (const row of listed.templates) {
    assert.equal(row.valid, true)
    assert.equal(row.builtin, true)
    assert.match(row.version, /^sha256:[0-9a-f]{64}$/)
    assert.ok(row.when.length > 0)
  }
  assert.equal(DEFAULT_TEMPLATE_IDS.includes('custom'), false)
})

test('recipe template keeps prototype field blueprint and a Chinese prompt', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  const read = readTemplate(paths, 'recipe')
  assert.equal(read.ok, true)
  assert.equal(read.builtin, true)
  assert.equal(read.template.id, 'recipe')
  assert.equal(read.template.name, '做法型')
  assert.equal(read.template.prompt, 'recipe.prompt.md')
  assert.deepEqual(
    read.template.fields.map((field) => field.key),
    ['outcome', 'ingredients', 'params', 'steps', 'summary', 'cautions', 'practice'],
  )
  assert.deepEqual(read.template.fields.map((field) => field.type), [
    'text',
    'ingredients',
    'kv',
    'steps',
    'text',
    'cautions',
    'checklist',
  ])
  assert.equal(read.template.fields.find((field) => field.key === 'outcome').label, '一句话要点')
  assert.equal(read.template.fields.find((field) => field.key === 'ingredients').type, 'ingredients')
  assert.equal(read.template.fields.find((field) => field.key === 'ingredients').max, undefined)
  assert.equal(read.template.fields.find((field) => field.key === 'params').max, undefined)
  assert.equal(read.template.fields.find((field) => field.key === 'steps').max, undefined)
  assert.equal(read.template.fields.find((field) => field.key === 'summary').type, 'text')
  assert.match(read.prompt, /调料/)
  assert.match(read.prompt, /同一种调料在不同阶段用途或用量不同/)
  assert.equal(read.prompt.includes('最多 24 项'), false, 'ingredient count is no longer capped at 24')
  assert.equal(read.prompt.includes('6–12 步'), false, 'step count is no longer capped at 12')
  assert.equal(read.version, templateVersionOf(read.template))
  assert.match(read.version, /^sha256:/)
  assert.equal(read.prompt.length > 80, true)
  const expectedTypes = ['text', 'list', 'kv', 'steps', 'cautions', 'checklist', 'ingredients', 'table', 'two_col', 'scores', 'notice']
  assert.deepEqual([...TEMPLATE_FIELD_TYPES], expectedTypes)
})

test('untouched legacy recipe default is upgraded, customised recipe stays untouched', (t) => {
  const paths = makePaths(t)
  const legacyDir = path.join(HERE, 'fixtures', 'legacy-recipe-v1')
  fs.copyFileSync(path.join(legacyDir, 'recipe.json'), templateFile(paths, 'recipe'))
  fs.copyFileSync(path.join(legacyDir, 'recipe.prompt.md'), templatePromptFile(paths, 'recipe'))
  const first = seedDefaultTemplates(paths)
  assert.equal(first.ok, true)
  assert.deepEqual(first.updated, ['recipe'])
  assert.equal(first.created.length, DEFAULT_TEMPLATES.length - 1, 'every other built-in template is still created fresh')
  const upgraded = readTemplate(paths, 'recipe')
  assert.equal(upgraded.ok, true)
  assert.ok(upgraded.template.fields.some((field) => field.key === 'ingredients'))
  assert.equal(upgraded.template.fields.find((field) => field.key === 'outcome').label, '一句话要点')
  assert.match(upgraded.prompt, /ingredients/)
  assert.match(upgraded.prompt, /一句话要点/)
  assert.equal(seedDefaultTemplates(paths).updated.length, 0, 'the upgraded default is idempotent')

  const v2Paths = makePaths(t)
  const v2Dir = path.join(HERE, 'fixtures', 'legacy-recipe-v2')
  fs.copyFileSync(path.join(v2Dir, 'recipe.json'), templateFile(v2Paths, 'recipe'))
  fs.copyFileSync(path.join(v2Dir, 'recipe.prompt.md'), templatePromptFile(v2Paths, 'recipe'))
  const firstV2 = seedDefaultTemplates(v2Paths)
  assert.equal(firstV2.ok, true)
  assert.deepEqual(firstV2.updated, ['recipe'], '0.9.8 untouched recipe is upgraded to 0.9.9')
  const upgradedV2 = readTemplate(v2Paths, 'recipe')
  assert.equal(upgradedV2.template.fields.find((field) => field.key === 'ingredients').max, undefined)
  assert.equal(upgradedV2.template.fields.find((field) => field.key === 'steps').max, undefined)
  assert.ok(upgradedV2.template.fields.some((field) => field.key === 'summary'))
  assert.match(upgradedV2.prompt, /调料/)
  assert.equal(seedDefaultTemplates(v2Paths).updated.length, 0)

  const customPaths = makePaths(t)
  const raw = JSON.parse(fs.readFileSync(path.join(legacyDir, 'recipe.json'), 'utf8'))
  fs.writeFileSync(templateFile(customPaths, 'recipe'), JSON.stringify(raw, null, 2) + '\n', 'utf8')
  fs.writeFileSync(templatePromptFile(customPaths, 'recipe'), '# 自定义做法提示\n保留我的版本。\n', 'utf8')
  const customSeed = seedDefaultTemplates(customPaths)
  assert.deepEqual(customSeed.updated, [], 'a custom prompt is never overwritten')
  assert.equal(fs.readFileSync(templatePromptFile(customPaths, 'recipe'), 'utf8'), '# 自定义做法提示\n保留我的版本。\n')
})

test('template ids are validated before touching the disk', (t) => {
  const paths = makePaths(t)
  assert.equal(TEMPLATE_ID_RE.test('recipe'), true)
  assert.equal(assertTemplateId('recipe'), 'recipe')
  for (const bad of ['Recipe', '../evil', 'a/b', '', '1abc', 'x'.repeat(41), '..']) {
    assert.throws(
      () => assertTemplateId(bad),
      (error) => error instanceof PathError && error.code === 'INVALID_TEMPLATE_ID',
      `bad id ${JSON.stringify(bad)} must be refused`,
    )
  }
  assert.throws(
    () => templateFile(paths, '../evil'),
    (error) => error.code === 'INVALID_TEMPLATE_ID',
  )
  assert.throws(
    () => templateHistoryFile(paths, 'recipe', '../x', 'json'),
    (error) => error.code === 'INVALID_HISTORY_STAMP',
  )
  const badRead = readTemplate(paths, '../evil')
  assert.equal(badRead.ok, false)
  assert.equal(badRead.code, 'TEMPLATE_INVALID')
  const missing = readTemplate(paths, 'nope')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'TEMPLATE_NOT_FOUND')
})

test('validateTemplate rejects missing fields, duplicate keys and unknown types', () => {
  const base = {
    id: 'demo',
    name: '演示',
    kind: '自定义',
    when: ['演示'],
    fields: [{ key: 'summary', label: '一句话', type: 'text', required: true }],
    evidence: { anchor: 'required' },
    prompt: 'demo.prompt.md',
  }
  const good = validateTemplate(base)
  assert.equal(good.ok, true)
  assert.equal(good.template.prompt, 'demo.prompt.md')

  const noFields = validateTemplate({ ...base, fields: [] })
  assert.equal(noFields.ok, false)
  assert.ok(noFields.errors.some((row) => row.code === 'TEMPLATE_FIELDS'))

  const dup = validateTemplate({
    ...base,
    fields: [
      { key: 'summary', label: '一', type: 'text' },
      { key: 'summary', label: '二', type: 'list' },
    ],
  })
  assert.equal(dup.ok, false)
  assert.ok(dup.errors.some((row) => row.code === 'TEMPLATE_FIELD_DUPLICATE_KEY'))

  const badType = validateTemplate({
    ...base,
    fields: [{ key: 'summary', label: '一', type: 'carousel' }],
  })
  assert.equal(badType.ok, false)
  assert.ok(badType.errors.some((row) => row.code === 'TEMPLATE_FIELD_TYPE'))

  const badId = validateTemplate({ ...base, id: 'Bad Id' })
  assert.equal(badId.ok, false)
  assert.ok(badId.errors.some((row) => row.code === 'INVALID_TEMPLATE_ID'))

  const badLabel = validateTemplate({
    ...base,
    fields: [{ key: 'summary', label: '', type: 'text' }],
  })
  assert.equal(badLabel.ok, false)
  assert.ok(badLabel.errors.some((row) => row.code === 'TEMPLATE_FIELD_LABEL'))
})

test('validateTemplateData checks required fields, counts, claimIds and caution kinds', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  const recipe = readTemplate(paths, 'recipe').template
  const ok = validateTemplateData(recipe, recipeData(), CLAIMS)
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.errors, [])

  const missing = validateTemplateData(recipe, recipeData({ outcome: '', ingredients: [], steps: [] }), CLAIMS)
  assert.equal(missing.ok, false)
  assert.equal(
    missing.errors.some((row) => row.code === 'TEMPLATE_FIELD_REQUIRED' && row.path === 'templateData.outcome'),
    false,
    'recipe outcome stays optional to the validator so deterministic fallback never has to invent one',
  )
  assert.equal(
    missing.errors.some((row) => row.code === 'TEMPLATE_FIELD_REQUIRED' && row.path === 'templateData.ingredients'),
    false,
    'deterministic fallback without model ingredients is still a valid recipe',
  )
  assert.ok(missing.errors.some((row) => row.code === 'TEMPLATE_FIELD_REQUIRED' && row.path === 'templateData.steps'))
  const noOutcome = validateTemplateData(recipe, recipeData({ outcome: undefined }), CLAIMS)
  assert.equal(noOutcome.ok, true, JSON.stringify(noOutcome.errors))

  const unknownClaim = validateTemplateData(
    recipe,
    recipeData({
      steps: [
        { n: 1, text: '一', claimId: 'claim_1' },
        { n: 2, text: '二', claimId: 'claim_99' },
      ],
    }),
    CLAIMS,
  )
  assert.equal(unknownClaim.ok, false)
  assert.ok(unknownClaim.errors.some((row) => row.code === 'UNKNOWN_TEMPLATE_CLAIM'))
  // String-array claims work too.
  const stringClaims = validateTemplateData(
    recipe,
    recipeData({ steps: [{ n: 1, text: '一', claimId: 'claim_missing' }] }),
    ['claim_1', 'claim_2'],
  )
  assert.ok(stringClaims.errors.some((row) => row.code === 'UNKNOWN_TEMPLATE_CLAIM'))

  const badCaution = validateTemplateData(
    recipe,
    recipeData({ cautions: [{ kind: 'verified', title: '已核结论不能放这里', claimId: 'claim_1' }] }),
    CLAIMS,
  )
  assert.equal(badCaution.ok, false)
  assert.ok(badCaution.errors.some((row) => row.code === 'TEMPLATE_CAUTION_KIND'))

  const tooManyParams = recipeData({
    params: Array.from({ length: 51 }, (_, index) => ({ label: `参数${index}`, value: 'x' })),
  })
  const manyParams = validateTemplateData(recipe, tooManyParams, CLAIMS)
  assert.equal(manyParams.ok, true, 'built-in recipes no longer cap key parameters at 50: ' + JSON.stringify(manyParams.errors))
  const manySteps = validateTemplateData(recipe, recipeData({ steps: Array.from({ length: 180 }, (_, index) => ({ n: index + 1, text: '第 ' + (index + 1) + ' 步的具体操作', claimId: 'claim_1' })) }), CLAIMS)
  assert.equal(manySteps.ok, true, 'built-in recipes no longer cap steps at 100: ' + JSON.stringify(manySteps.errors))
  const manyIngredients = validateTemplateData(recipe, recipeData({ ingredients: Array.from({ length: 210 }, (_, index) => ({ category: '调料', name: '调料' + index, amount: '一撮', prep: '调味', claimId: 'claim_1' })) }), CLAIMS)
  assert.equal(manyIngredients.ok, true, 'built-in recipes no longer cap ingredients at 200: ' + JSON.stringify(manyIngredients.errors))
  const boundedCustom = {
    id: 'bounded_custom', name: '自定义有界', kind: '自定义',
    fields: [{ key: 'items', label: '条目', type: 'list', max: 2 }],
  }
  const bounded = validateTemplateData(boundedCustom, { items: ['a', 'b', 'c'] }, CLAIMS)
  assert.equal(bounded.ok, false, 'a custom template may still choose its own cap')
  assert.ok(bounded.errors.some((row) => row.code === 'TEMPLATE_FIELD_MAX'))

  const wrongType = validateTemplateData(recipe, recipeData({ params: { 主料: '鸡腿' } }), CLAIMS)
  assert.equal(wrongType.ok, false)
  assert.ok(wrongType.errors.some((row) => row.code === 'TEMPLATE_FIELD_TYPE'))

  const badIngredients = validateTemplateData(
    recipe,
    recipeData({
      ingredients: [
        { category: '主食', name: '鸡腿肉', amount: '300克', prep: '切块' },
        { category: '辅料', name: '', amount: '', prep: '切段' },
        { category: '辅料', name: '干辣椒', amount: '一把', prep: '剪段', claimId: 'claim_99' },
      ],
    }),
    CLAIMS,
  )
  assert.equal(badIngredients.ok, false)
  assert.ok(badIngredients.errors.some((row) => row.path === 'templateData.ingredients[0].category'))
  assert.ok(badIngredients.errors.some((row) => row.path === 'templateData.ingredients[1].name'))
  assert.ok(badIngredients.errors.some((row) => row.path === 'templateData.ingredients[1].amount'))
  assert.ok(badIngredients.errors.some((row) => row.code === 'UNKNOWN_TEMPLATE_CLAIM' && row.path === 'templateData.ingredients[2].claimId'))
  const tooManyIngredients = validateTemplateData(
    recipe,
    recipeData({ ingredients: Array.from({ length: 201 }, (_, index) => ({ category: '调料', name: `料${index}`, amount: '适量', prep: '备好' })) }),
    CLAIMS,
  )
  assert.equal(tooManyIngredients.ok, true, 'the built-in recipe no longer rejects a 201st ingredient: ' + JSON.stringify(tooManyIngredients.errors))

  const dataNotObject = validateTemplateData(recipe, 'plain text', CLAIMS)
  assert.equal(dataNotObject.ok, false)
  assert.equal(dataNotObject.errors[0].code, 'TEMPLATE_DATA_TYPE')
})

test('cornell quote:false summary rejects copied claim text but allows excerpts', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  const cornell = readTemplate(paths, 'cornell').template
  const claims = [
    { id: 'claim_1', text: '复炸不是给它上色，是把壳里最后那点水赶出去，脆度才立得住。' },
    { id: 'claim_2', text: '油温不是固定秒数，食材大小和含水量都会改变所需时间。' },
  ]
  const copied = validateTemplateData(
    cornell,
    {
      summary: '复炸不是给它上色，是把壳里最后那点水赶出去，脆度才立得住。',
      excerpts: [{ text: '复炸不是给它上色，是把壳里最后那点水赶出去，脆度才立得住。', claimId: 'claim_1' }],
    },
    claims,
  )
  assert.equal(copied.ok, false)
  assert.ok(copied.errors.some((row) => row.code === 'TEMPLATE_OWN_WORDS_COPIED' && row.path === 'templateData.summary'))
  assert.equal(
    copied.errors.some((row) => row.path === 'templateData.excerpts'),
    false,
    'excerpts has quote:true and may quote verbatim',
  )

  const shortOverlap = validateTemplateData(
    cornell,
    { summary: '作者说复炸是为了脱水，不是为了上色。', notes: [{ text: '复炸的目的', detail: '第二次油炸是为了赶走外壳的水分，颜色只是附带信号。', claimId: 'claim_1' }] },
    claims,
  )
  assert.equal(shortOverlap.ok, true)

  const ownWords = validateTemplateData(
    cornell,
    {
      summary: '作者认为第二次油炸的意义在于蒸发外壳水分，颜色只是附带信号。',
      excerpts: [{ text: '复炸不是给它上色，是把壳里最后那点水赶出去，脆度才立得住。', claimId: 'claim_1' }],
      cues: [{ text: '复炸到底为了什么？', claimId: 'claim_1' }],
      notes: [{ text: '复炸的目的', detail: '第二次油炸是为了赶走外壳的水分，颜色只是附带信号。', claimId: 'claim_1' }],
      action: { todo: [{ text: '按油泡判断试一次', done: false }] },
    },
    claims,
  )
  assert.equal(ownWords.ok, true)
})

test('saveTemplate writes history, records log lines and detects stale baseVersion', (t) => {
  const paths = makePaths(t)
  const custom = {
    id: 'my-recipe',
    name: '我的做法',
    kind: '自定义',
    when: ['测试'],
    fields: [{ key: 'summary', label: '总结', type: 'text', required: true }],
    evidence: { anchor: 'required' },
  }
  const saved = saveTemplate(paths, {
    id: 'my-recipe',
    template: custom,
    prompt: '# 我的提示\n必须输出 templateId 和 templateData。\n',
    now: '2026-12-16T06:00:00.000Z',
  })
  assert.equal(saved.ok, true)
  assert.match(saved.version, /^sha256:[0-9a-f]{64}$/)
  assert.equal(saved.file, templateFile(paths, 'my-recipe'))
  assert.equal(saved.promptFile, templatePromptFile(paths, 'my-recipe'))
  assert.equal(saved.historyFile, null)
  assert.equal(fs.existsSync(saved.file), true)
  assert.match(fs.readFileSync(saved.promptFile, 'utf8'), /我的提示/)

  const read = readTemplate(paths, 'my-recipe')
  assert.equal(read.ok, true)
  assert.equal(read.builtin, false)
  assert.equal(read.version, saved.version)

  const second = saveTemplate(paths, {
    id: 'my-recipe',
    template: { ...custom, name: '我的做法 v2' },
    prompt: '# 我的提示 v2\n',
    baseVersion: saved.version,
    now: '2026-12-16T06:01:00.000Z',
  })
  assert.equal(second.ok, true)
  assert.notEqual(second.version, saved.version)
  assert.ok(second.historyFile)
  assert.equal(fs.existsSync(second.historyFile), true)
  const backup = JSON.parse(fs.readFileSync(second.historyFile, 'utf8'))
  assert.equal(backup.name, '我的做法')
  const mdBackups = fs
    .readdirSync(paths.templatesHistoryDir)
    .filter((name) => name.startsWith('my-recipe-') && name.endsWith('.md'))
  assert.equal(mdBackups.length, 1)

  const stale = saveTemplate(paths, {
    id: 'my-recipe',
    template: { ...custom, name: '过期写入' },
    baseVersion: saved.version,
    now: '2026-12-16T06:02:00.000Z',
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'TEMPLATE_STALE')
  assert.equal(stale.currentVersion, second.version)
  assert.equal(readTemplate(paths, 'my-recipe').template.name, '我的做法 v2')

  const logLines = fs
    .readFileSync(paths.templatesLogFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(logLines.length, 2)
  assert.deepEqual(Object.keys(logLines[0]).sort(), ['action', 'at', 'id', 'version'])
  assert.equal(logLines[0].action, 'save')
  assert.equal(logLines[0].id, 'my-recipe')
  assert.equal(logLines[0].version, saved.version)
  assert.equal(logLines.every((row) => row.id === 'my-recipe'), true)

  // Prompt text never lands in the log.
  assert.equal(fs.readFileSync(paths.templatesLogFile, 'utf8').includes('我的提示'), false)

  // History is pruned to the latest 10 per id and extension.
  let baseVersion = second.version
  for (let index = 3; index <= 14; index += 1) {
    const next = saveTemplate(paths, {
      id: 'my-recipe',
      template: { ...custom, name: `我的做法 v${index}` },
      prompt: `# 版本 ${index}\n`,
      baseVersion,
      now: `2026-12-16T06:${String(index).padStart(2, '0')}:00.000Z`,
    })
    assert.equal(next.ok, true, `save ${index} should succeed`)
    baseVersion = next.version
  }
  const historyFiles = fs.readdirSync(paths.templatesHistoryDir)
  const jsonBackups = historyFiles.filter((name) => /^my-recipe-.*\.json$/.test(name))
  const mdHistory = historyFiles.filter((name) => /^my-recipe-.*\.md$/.test(name))
  assert.equal(jsonBackups.length, 10)
  assert.equal(mdHistory.length, 10)
  const newest = jsonBackups.sort().at(-1)
  const newestBackup = JSON.parse(
    fs.readFileSync(path.join(paths.templatesHistoryDir, newest), 'utf8'),
  )
  assert.equal(newestBackup.name, '我的做法 v13')
})

test('deleteTemplate refuses built-ins, unconfirmed and referenced templates', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  const custom = {
    id: 'throwaway',
    name: '临时模板',
    kind: '自定义',
    when: [],
    fields: [{ key: 'summary', label: '总结', type: 'text', required: true }],
    evidence: { anchor: 'required' },
  }
  assert.equal(saveTemplate(paths, { id: 'throwaway', template: custom, prompt: '# 提示\n' }).ok, true)
  // A backup exists so history must survive deletion.
  assert.equal(
    saveTemplate(paths, { id: 'throwaway', template: { ...custom, name: '临时模板 2' }, prompt: '# 提示 2\n' }).ok,
    true,
  )

  const builtin = deleteTemplate(paths, { id: 'recipe', confirm: true })
  assert.equal(builtin.ok, false)
  assert.equal(builtin.code, 'TEMPLATE_BUILTIN')
  assert.equal(fs.existsSync(templateFile(paths, 'recipe')), true)

  const unconfirmed = deleteTemplate(paths, { id: 'throwaway', confirm: false })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.code, 'TEMPLATE_CONFIRM_REQUIRED')
  assert.equal(fs.existsSync(templateFile(paths, 'throwaway')), true)

  const inUse = deleteTemplate(paths, { id: 'throwaway', confirm: true, referenced: 2 })
  assert.equal(inUse.ok, false)
  assert.equal(inUse.code, 'TEMPLATE_IN_USE')
  assert.equal(fs.existsSync(templateFile(paths, 'throwaway')), true)

  const deleted = deleteTemplate(paths, { id: 'throwaway', confirm: true, referenced: 0 })
  assert.equal(deleted.ok, true)
  assert.equal(fs.existsSync(templateFile(paths, 'throwaway')), false)
  assert.equal(fs.existsSync(templatePromptFile(paths, 'throwaway')), false)
  const history = fs
    .readdirSync(paths.templatesHistoryDir)
    .filter((name) => name.startsWith('throwaway-'))
  assert.equal(history.length >= 2, true, 'history is retained after delete')
  const lastLog = JSON.parse(
    fs.readFileSync(paths.templatesLogFile, 'utf8').trim().split('\n').at(-1),
  )
  assert.equal(lastLog.action, 'delete')
  assert.equal(lastLog.id, 'throwaway')

  const missing = deleteTemplate(paths, { id: 'throwaway', confirm: true })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'TEMPLATE_NOT_FOUND')
})

test('broken template files are reported, not thrown', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  fs.writeFileSync(templateFile(paths, 'wrongid'), JSON.stringify({
    id: 'other',
    name: '错位',
    kind: '自定义',
    fields: [{ key: 'summary', label: '总结', type: 'text' }],
  }))
  fs.writeFileSync(templateFile(paths, 'garbled'), '{ not json')
  const wrong = readTemplate(paths, 'wrongid')
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'TEMPLATE_INVALID')
  assert.ok(wrong.errors.some((row) => row.code === 'TEMPLATE_ID_MISMATCH'))

  const garbled = readTemplate(paths, 'garbled')
  assert.equal(garbled.ok, false)
  assert.equal(garbled.code, 'TEMPLATE_INVALID')
  assert.ok(garbled.errors.some((row) => row.code === 'TEMPLATE_PARSE_ERROR'))

  const listed = listTemplates(paths)
  assert.equal(listed.ok, true)
  assert.equal(listed.errors.length, 2)
  const invalidRows = listed.templates.filter((row) => row.valid === false)
  assert.equal(invalidRows.length, 2)
  assert.equal(invalidRows.every((row) => row.builtin === false), true)
})

test('template version hashing is stable across key order and formatting', () => {
  const a = {
    id: 'x',
    name: 'X',
    kind: 'k',
    when: ['a'],
    fields: [{ key: 'summary', label: '摘要', type: 'text', required: true }],
    evidence: { anchor: 'required' },
    prompt: 'x.prompt.md',
  }
  const b = {
    prompt: 'x.prompt.md',
    evidence: { anchor: 'required' },
    fields: [{ type: 'text', required: true, label: '摘要', key: 'summary' }],
    when: ['a'],
    kind: 'k',
    name: 'X',
    id: 'x',
  }
  assert.equal(templateVersionOf(a), templateVersionOf(b))
  assert.equal(templateVersionOf(JSON.stringify(b, null, 4)), templateVersionOf(a))
  assert.notEqual(templateVersionOf({ ...a, name: 'Y' }), templateVersionOf(a))
  assert.notEqual(templateVersionOf({ ...a, fields: [{ ...a.fields[0], required: false }] }), templateVersionOf(a))
  assert.match(templateVersionOf(a), /^sha256:[0-9a-f]{64}$/)
  const canonical = canonicalTemplateJson(b)
  assert.equal(canonical, JSON.stringify(JSON.parse(canonical)))
  assert.equal(canonical.indexOf('"evidence"') < canonical.indexOf('"fields"'), true)
  assert.equal(templateVersionOf('plain prompt text'), templateVersionOf('plain prompt text'))
  assert.notEqual(templateVersionOf('plain prompt text'), templateVersionOf('plain prompt text!'))
})

test('templateBrief summarises a template for the model in one line', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  const recipe = readTemplate(paths, 'recipe').template
  const brief = templateBrief(recipe)
  assert.equal(typeof brief, 'string')
  assert.match(brief, /recipe/)
  assert.match(brief, /做法型/)
  assert.match(brief, /教程 \/ 做法/)
  assert.match(brief, /菜谱/)
  assert.match(brief, /outcome/)
  assert.match(brief, /steps/)
  assert.equal(brief.includes('\n'), false)
  const cornellBrief = templateBrief(readTemplate(paths, 'cornell').template)
  assert.match(cornellBrief, /quote:false/)
})

test('validateNote accepts v2 template/snapshot fields and rejects broken ones', () => {
  const base = structuredClone(DEMO_NOTE)
  assert.equal(validateNote(base).ok, true, 'legacy fixture still validates')

  const v2 = structuredClone(base)
  v2.templateId = 'recipe'
  v2.templateVersion = 'sha256:' + 'a'.repeat(64)
  v2.templateData = {
    outcome: '干辣椒先煮软，再舂成糍粑辣椒。',
    params: [{ label: '主料', value: '干辣椒' }],
    steps: [
      { n: 1, text: '干辣椒先煮十分钟', claimId: 'claim_1' },
      { n: 2, text: '油温六成热下锅', claimId: 'claim_3' },
    ],
    cautions: [{ kind: 'pending', title: '要不要提前炒香', claimId: 'claim_4' }],
    practice: { verified: 2, todo: [{ text: '试一次', done: false }] },
  }
  v2.snapshot = {
    bvid: 'BV1cZWu6ZENJ',
    p: 1,
    capturedAt: '2026-12-16T06:00:00.000Z',
    hash: 'sha256:' + 'b'.repeat(64),
    videoBackup: 'pending',
  }
  const okResult = validateNote(v2)
  assert.equal(okResult.ok, true, JSON.stringify(okResult.errors))

  const badTemplateId = structuredClone(v2)
  badTemplateId.templateId = 'Recipe!'
  const badIdErrors = validateNote(badTemplateId).errors
  assert.ok(badIdErrors.some((row) => row.code === 'INVALID_TEMPLATE_ID'))

  const unknownClaim = structuredClone(v2)
  unknownClaim.templateData.steps[0].claimId = 'claim_404'
  const claimErrors = validateNote(unknownClaim).errors
  assert.ok(claimErrors.some((row) => row.code === 'UNKNOWN_TEMPLATE_CLAIM'))

  const badCaution = structuredClone(v2)
  badCaution.templateData.cautions = [{ kind: 'verified', title: '已核不能放这' }]
  assert.ok(validateNote(badCaution).errors.some((row) => row.code === 'INVALID_TEMPLATE_DATA'))

  const notArray = structuredClone(v2)
  notArray.templateData.params = { 主料: '干辣椒' }
  assert.ok(validateNote(notArray).errors.some((row) => row.code === 'INVALID_TEMPLATE_DATA'))

  const notObject = structuredClone(v2)
  notObject.templateData = []
  assert.ok(validateNote(notObject).errors.some((row) => row.code === 'INVALID_TEMPLATE_DATA'))

  const badSnapshot = structuredClone(v2)
  badSnapshot.snapshot = { bvid: 'not-a-bvid', capturedAt: '', p: 0, videoBackup: 'maybe' }
  const snapshotErrors = validateNote(badSnapshot).errors.filter((row) => row.code === 'INVALID_SNAPSHOT')
  assert.equal(snapshotErrors.length >= 4, true)

  const emptyVersion = structuredClone(v2)
  emptyVersion.templateVersion = ''
  assert.ok(validateNote(emptyVersion).errors.some((row) => row.code === 'INVALID_TEMPLATE_VERSION'))

  // Seal/rehash keeps working with the added fields.
  const sealed = structuredClone(v2)
  assert.equal(validateNote(sealed).ok, true)
})

test('evidence-first rework updates every built-in prompt and removes all small count caps', (t) => {
  const paths = makePaths(t)
  seedDefaultTemplates(paths)
  const recipe = readTemplate(paths, 'recipe')
  assert.deepEqual(recipe.template.fields.map((f) => f.key), ['outcome', 'ingredients', 'params', 'steps', 'summary', 'cautions', 'practice'])
  assert.equal(recipe.template.fields.find((f) => f.key === 'summary').type, 'text')
  assert.match(recipe.prompt, /总—分—总/)
  assert.match(recipe.prompt, /收束全篇/)
  assert.equal(recipe.prompt.includes('bili_notes.run'), false, 'the recipe prompt is pure filling guidance, not legacy tool routing')
  for (const id of ['recipe', 'tutorial', 'opinion', 'review', 'cornell', 'timeline', 'experience']) {
    const read = readTemplate(paths, id)
    assert.equal(read.ok, true, id + ' reads')
    assert.equal(read.builtin, true)
    assert.equal(read.prompt.includes('## 写深写全的总则'), true, id + ' carries shared depth guidance')
    assert.equal(read.prompt.includes('不设条数、字数上限'), true, id + ' explicitly removes item/word caps')
    assert.equal(read.prompt.includes('用自己的话'), true, id + ' asks for organized own words')
    for (const field of read.template.fields) {
      assert.equal(Number.isInteger(field.max), false, id + '.' + field.key + ' has no built-in count ceiling')
    }
  }
  const tutorial = readTemplate(paths, 'tutorial')
  assert.deepEqual(tutorial.template.fields.map((f) => f.key), ['outcome', 'prerequisites', 'principles', 'params', 'steps', 'summary', 'pitfalls', 'practice', 'cautions', 'questions'])
  assert.equal(tutorial.template.fields.find((f) => f.key === 'steps').required, true)
  assert.equal(tutorial.template.fields.find((f) => f.key === 'summary').type, 'text')
  assert.match(tutorial.prompt, /严格按「总—分—总」/)
  assert.match(tutorial.prompt, /照着做成/)
  assert.match(tutorial.prompt, /一步步能照做/)
  assert.match(tutorial.prompt, /预期结果/)
  assert.equal(tutorial.prompt.includes('3–5'), false)
  const experience = readTemplate(paths, 'experience')
  assert.deepEqual(experience.template.fields.map((f) => f.key), ['outcome', 'background', 'approach', 'decisions', 'results', 'pitfalls', 'lessons', 'cautions', 'questions'])
  assert.match(experience.prompt, /可迁移的经验/)
  const opinion = readTemplate(paths, 'opinion').template
  assert.ok(opinion.fields.some((f) => f.key === 'background'))
  assert.ok(opinion.fields.some((f) => f.key === 'boundaries'))
  assert.match(readTemplate(paths, 'opinion').prompt, /论点.*细化|论证链/s)
  const review = readTemplate(paths, 'review').template
  assert.ok(review.fields.some((f) => f.key === 'alternatives'))
  assert.equal(review.fields.find((f) => f.key === 'setup').max, undefined)
  assert.equal(review.fields.find((f) => f.key === 'scores').max, undefined)
  const cornell = readTemplate(paths, 'cornell').template
  assert.ok(cornell.fields.some((f) => f.key === 'notes' && f.required === true))
  assert.equal(cornell.fields.find((f) => f.key === 'cues').max, undefined)
  assert.equal(cornell.fields.find((f) => f.key === 'summary').quote, false)
  const timeline = readTemplate(paths, 'timeline').template
  assert.equal(timeline.fields.find((f) => f.key === 'moments').max, undefined)
  assert.ok(timeline.fields.some((f) => f.key === 'takeaways'))
})

test('untouched first-rework defaults upgrade in place with history backups; customised copies stay', (t) => {
  const ids = ['recipe', 'tutorial', 'opinion', 'review', 'cornell', 'timeline', 'experience']
  const paths = makePaths(t)
  const legacyDir = path.join(HERE, 'fixtures', 'legacy-builtins-v3')
  for (const id of ids) {
    fs.copyFileSync(path.join(legacyDir, id + '.json'), templateFile(paths, id))
    fs.copyFileSync(path.join(legacyDir, id + '.prompt.md'), templatePromptFile(paths, id))
  }
  const first = seedDefaultTemplates(paths, { now: FIXED_NOW })
  assert.equal(first.ok, true, JSON.stringify(first.errors))
  assert.deepEqual([...first.updated].sort(), [...ids].sort())
  assert.deepEqual(first.created, [])
  assert.deepEqual(first.skipped, [])
  for (const id of ids) {
    const upgraded = readTemplate(paths, id)
    assert.equal(upgraded.ok, true, id + ' valid after upgrade')
    assert.equal(upgraded.version, templateVersionOf(DEFAULT_TEMPLATES.find((row) => row.id === id)))
    assert.equal(upgraded.template.fields.every((field) => field.max === undefined), true, id + ' caps stay lifted')
    assert.ok(upgraded.prompt.includes('不设条数、字数上限'), id + ' gets the rewritten prompt')
    const backups = fs.readdirSync(paths.templatesHistoryDir).filter((name) => name.startsWith(id + '-'))
    assert.equal(backups.some((name) => name.endsWith('.json')), true, id + ' old JSON backed up')
    assert.equal(backups.some((name) => name.endsWith('.md')), true, id + ' old prompt backed up')
  }
  assert.deepEqual(seedDefaultTemplates(paths, { now: FIXED_NOW }).updated, [], 'second seed is idempotent')

  const customPaths = makePaths(t)
  for (const id of ids) {
    fs.copyFileSync(path.join(legacyDir, id + '.json'), templateFile(customPaths, id))
    fs.copyFileSync(path.join(legacyDir, id + '.prompt.md'), templatePromptFile(customPaths, id))
  }
  fs.writeFileSync(templatePromptFile(customPaths, 'recipe'), '# 我改过的做法提示\n保留我的版本。\n', 'utf8')
  const edited = JSON.parse(fs.readFileSync(templateFile(customPaths, 'tutorial'), 'utf8'))
  edited.name = '我的教程型'
  fs.writeFileSync(templateFile(customPaths, 'tutorial'), JSON.stringify(edited, null, 2) + '\n', 'utf8')
  const seeded = seedDefaultTemplates(customPaths, { now: FIXED_NOW })
  assert.deepEqual(seeded.updated.sort(), ['cornell', 'experience', 'opinion', 'review', 'timeline'])
  assert.equal(fs.readFileSync(templatePromptFile(customPaths, 'recipe'), 'utf8'), '# 我改过的做法提示\n保留我的版本。\n')
  assert.equal(readTemplate(customPaths, 'tutorial').template.name, '我的教程型')
})

test('untouched pre-rework built-ins upgrade in place with a history backup; customised copies stay', (t) => {
  const paths = makePaths(t)
  const legacyDir = path.join(HERE, 'fixtures', 'legacy-builtins-v1')
  for (const id of ['opinion', 'review', 'cornell', 'timeline']) {
    fs.copyFileSync(path.join(legacyDir, `${id}.json`), templateFile(paths, id))
    fs.copyFileSync(path.join(legacyDir, `${id}.prompt.md`), templatePromptFile(paths, id))
  }
  const first = seedDefaultTemplates(paths, { now: FIXED_NOW })
  assert.equal(first.ok, true, JSON.stringify(first.errors))
  assert.deepEqual([...first.updated].sort(), ['cornell', 'opinion', 'review', 'timeline'])
  assert.deepEqual([...first.created].sort(), ['experience', 'recipe', 'tutorial'])
  assert.deepEqual(first.skipped, [])
  for (const id of ['opinion', 'review', 'cornell', 'timeline']) {
    const upgraded = readTemplate(paths, id)
    assert.equal(upgraded.ok, true, `${id} still valid after upgrade`)
    assert.equal(upgraded.template.id, id)
    const backups = fs.readdirSync(paths.templatesHistoryDir).filter((name) => name.startsWith(`${id}-`))
    assert.equal(backups.some((name) => name.endsWith('.json')), true, `${id} old JSON backed up`)
    assert.equal(backups.some((name) => name.endsWith('.md')), true, `${id} old prompt backed up`)
  }
  assert.ok(readTemplate(paths, 'opinion').template.fields.some((f) => f.key === 'background'))
  assert.ok(readTemplate(paths, 'review').template.fields.some((f) => f.key === 'alternatives'))
  assert.ok(readTemplate(paths, 'cornell').template.fields.some((f) => f.key === 'notes'))
  assert.ok(readTemplate(paths, 'timeline').template.fields.some((f) => f.key === 'takeaways'))
  const second = seedDefaultTemplates(paths, { now: FIXED_NOW })
  assert.deepEqual(second.updated, [])
  assert.equal(second.skipped.length, DEFAULT_TEMPLATES.length)

  // A customised pair is never overwritten automatically.
  const customPaths = makePaths(t)
  for (const id of ['opinion', 'review', 'cornell', 'timeline']) {
    fs.copyFileSync(path.join(legacyDir, `${id}.json`), templateFile(customPaths, id))
    fs.copyFileSync(path.join(legacyDir, `${id}.prompt.md`), templatePromptFile(customPaths, id))
  }
  fs.writeFileSync(templatePromptFile(customPaths, 'opinion'), '# 我改过的拆解提示\n保留我的版本。\n', 'utf8')
  const editedJson = JSON.parse(fs.readFileSync(templateFile(customPaths, 'review'), 'utf8'))
  editedJson.name = '我的评测型'
  fs.writeFileSync(templateFile(customPaths, 'review'), JSON.stringify(editedJson, null, 2) + '\n', 'utf8')
  const customSeed = seedDefaultTemplates(customPaths, { now: FIXED_NOW })
  assert.deepEqual([...customSeed.updated].sort(), ['cornell', 'timeline'], 'only untouched pairs are upgraded')
  assert.equal(fs.readFileSync(templatePromptFile(customPaths, 'opinion'), 'utf8'), '# 我改过的拆解提示\n保留我的版本。\n')
  assert.equal(readTemplate(customPaths, 'review').template.name, '我的评测型')
})
