/*
 * Structural smoke test for plugin/client.js.
 *
 * No dependencies: the test supplies a tiny React-compatible renderer, loads
 * the real Module Loader bundle in a VM, exercises the registration contract,
 * and renders every pane with a fixture NoteDocument. It cannot verify pixels,
 * CSS layout, real hover/focus behavior, or the live host API.
 *
 * Run: node plugin/tests/client-smoke.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.resolve(here, '..', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')
const manifest = JSON.parse(fs.readFileSync(path.resolve(here, '..', 'package.json'), 'utf8'))

// ---------------------------------------------------------------------------
// a tiny React-compatible renderer (hooks are single-pass; effects do not run)
// ---------------------------------------------------------------------------
const Fragment = Symbol('Fragment')
let hookCursor = 0

function flatten(children) {
  const out = []
  for (const child of children) {
    if (Array.isArray(child)) out.push(...flatten(child))
    else out.push(child)
  }
  return out
}

const ReactFake = {
  Fragment,
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: flatten(children) }
  },
  useState(initial) {
    const value = typeof initial === 'function' ? initial() : initial
    hookCursor += 1
    return [value, () => {}]
  },
  useEffect() {
    hookCursor += 1
  },
  useRef(initial) {
    hookCursor += 1
    return { current: initial }
  },
  useMemo(factory) {
    hookCursor += 1
    return factory()
  },
  useCallback(callback) {
    hookCursor += 1
    return callback
  }
}

function renderNode(node, trail = 'root') {
  if (node === null || node === undefined || node === false || node === true) return { text: '', buttons: [] }
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node), buttons: [] }
  if (Array.isArray(node)) {
    const parts = node.map((child, index) => renderNode(child, trail + '[' + index + ']'))
    return { text: parts.map((part) => part.text).join(''), buttons: parts.flatMap((part) => part.buttons) }
  }
  if (node.type === Fragment) {
    return renderNode(node.children, trail + '>fragment')
  }
  if (typeof node.type === 'function') {
    const name = node.type.name || 'Anonymous'
    let output
    const previous = hookCursor
    hookCursor = 0
    try {
      output = node.type(Object.assign({}, node.props, { children: node.children }))
    } catch (error) {
      error.message = 'render ' + name + ' failed: ' + error.message
      throw error
    } finally {
      hookCursor = previous
    }
    return renderNode(output, trail + '>' + name)
  }
  if (typeof node.type !== 'string') return { text: '', buttons: [] }
  assert.notEqual(node.type, 'iframe', 'client must not render an iframe')
  let text = ''
  if (node.type === 'input' && node.props.placeholder) text += node.props.placeholder
  if (node.type === 'style') return { text: '', buttons: [] }
  for (const child of node.children) text += renderNode(child, trail + '>' + node.type).text
  const buttons = []
  if (node.type === 'button') {
    buttons.push({
      trail,
      onClick: node.props.onClick,
      disabled: node.props.disabled === true,
      label: text,
      className: typeof node.props.className === 'string' ? node.props.className : ''
    })
  }
  for (const child of node.children) buttons.push(...renderNode(child, trail + '>' + node.type).buttons)
  return { text, buttons }
}

function render(component, props) {
  hookCursor = 0
  return renderNode(ReactFake.createElement(component, props))
}

/** Walk the raw element tree (function components are not expanded) and
 *  collect host elements matching a predicate. Used to assert the split tree
 *  structure, which the text-only renderer above cannot see. */
function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (typeof node === 'object' && node.type !== undefined && predicate(node)) out.push(node)
  for (const child of (node.children || [])) findElements(child, predicate, out)
  return out
}

/** Expand function components so findElements can see host elements. It is a
 *  single render pass: hooks are reset per component and effects never run. */
function expand(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (node.type === Fragment) return expand(node.children)
  if (typeof node.type === 'function') {
    hookCursor = 0
    return expand(node.type(Object.assign({}, node.props, { children: node.children })))
  }
  return Object.assign({}, node, { children: node.children.map(expand) })
}

/** Flatten an already-expanded tree into its host elements in document order,
 *  so ordering assertions (a section before another one) can be expressed. */
function hostElements(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) hostElements(child, out)
    return out
  }
  out.push(node)
  for (const child of (node.children || [])) hostElements(child, out)
  return out
}

function hasClass(node, name) {
  return typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf(name) >= 0
}

function auditButtons(buttons, scope) {
  const dead = buttons.filter((button) => typeof button.onClick !== 'function' && !button.disabled)
  assert.equal(dead.length, 0, scope + ': buttons without visible action: ' + dead.map((button) => button.label + ' @ ' + button.trail).join(', '))
}

// VM objects live in another realm; compare their JSON projection.
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------
const note = {
  schemaVersion: 1,
  id: 'note_lajizi_07',
  title: '辣子鸡：复炸、糍粑辣椒与一撮糖',
  template: 'cooking',
  createdAt: '2026-12-09T01:30:00.000Z',
  updatedAt: '2026-12-09T01:42:00.000Z',
  demo: true,
  source: {
    bvid: 'BV1xx411c7mD',
    title: '辣子鸡到底要不要焯水？后厨做法拆解',
    owner: '川味灶台',
    durationSec: 522,
    fetchedAt: '2026-12-09T01:30:00.000Z'
  },
  body: '鸡肉先腌后炸。干辣椒先煮软再舂成糍粑辣椒。1 复炸让表皮变脆。2',
  claims: [
    { id: 'claim_1', text: '鸡腿肉比鸡胸更适合，带皮切成两厘米见方。[1]', cite: [1], anchors: ['anchor_1'], unresolved: false, pendingReason: null },
    { id: 'claim_2', text: '糍粑辣椒决定香气厚度：干辣椒先煮软，再舂成酱。[2]', cite: [2], anchors: ['anchor_2'], unresolved: false, pendingReason: null },
    { id: 'claim_3', text: '第一次油炸让肉定型，第二次高温复炸让表皮变脆。[3]', cite: [3], anchors: ['anchor_3'], unresolved: false, pendingReason: null },
    { id: 'claim_4', text: '原片没有加糖；两条高赞评论建议用一小撮糖提鲜，但还没有第二来源。', cite: [2], anchors: ['anchor_2'], unresolved: true, pendingReason: 'NO_SECOND_SOURCE' },
    { id: 'claim_5', text: '花椒青红各半、出锅前补花椒油，来自评论区，目前只有一条可回查表述。', cite: [], anchors: [], unresolved: true, pendingReason: 'NO_SECOND_SOURCE' }
  ],
  anchors: [
    {
      id: 'anchor_1',
      start: 42,
      end: 48,
      quote: '带皮鸡腿肉切成两厘米见方，腌二十分钟。',
      sourceLevel: 'original',
      kind: 'subtitle',
      evidence: { subtitle: '带皮鸡腿肉切成两厘米见方，腌二十分钟。', danmaku: ['这个大小好切'], comments: ['按这个尺寸做过，确实更嫩'] },
      hash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    },
    {
      id: 'anchor_2',
      start: 133,
      end: 141,
      quote: '干辣椒先煮十分钟，煮到能一捏就烂，再舂成糍粑辣椒。',
      sourceLevel: 'original',
      kind: 'subtitle',
      evidence: { subtitle: '干辣椒先煮十分钟，煮到能一捏就烂，再舂成糍粑辣椒。', danmaku: ['糍粑辣椒才是灵魂', '煮完一定要控干水'], comments: ['按这个顺序做过，糍粑辣椒确实比辣椒面香'] },
      hash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    },
    {
      id: 'anchor_3',
      start: 388,
      end: 394,
      quote: '第二次复炸油温要高，表皮一变脆就起锅。',
      sourceLevel: 'original',
      kind: 'subtitle',
      evidence: { subtitle: '第二次复炸油温要高，表皮一变脆就起锅。', danmaku: [], comments: [] },
      hash: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
    }
  ],
  divergence: [
    {
      id: 'divergence_1',
      question: '鸡肉要不要先焯水？',
      sides: [
        { label: 'A · 原片里的做法', text: '不焯。血水靠浸泡和腌制处理，焯水会让表面蛋白质提前收紧。', sourceLevel: 'original', evidence: '01:46 · 原片原声' },
        { label: 'B · 第三方长文', text: '冷水下锅焯三十秒，去腥更稳，再擦干表面后腌制。', sourceLevel: 'third_party', evidence: '第 3 节 · 第三方长文' }
      ],
      neutral: true
    }
  ],
  pending: [
    {
      claimId: 'claim_4',
      text: '一小撮糖提鲜',
      reason: 'NO_SECOND_SOURCE',
      projections: { body: true, index: true, card: true, export: true }
    },
    {
      claimId: 'claim_5',
      text: '花椒青红各半、出锅前补花椒油',
      reason: 'NO_SECOND_SOURCE',
      projections: { body: true, index: true, card: true, export: true }
    }
  ],
  sources: [
    { id: 'source_1', level: 'original', title: '辣子鸡到底要不要焯水？后厨做法拆解', url: 'https://www.bilibili.com/video/BV1xx411c7mD', fetchedAt: '2026-12-09T01:30:00.000Z', hash: 'sha256:dddd' },
    { id: 'source_2', level: 'third_party', title: '干辣椒风味的两种做法', url: 'https://example.invalid/long-read', fetchedAt: '2026-12-09T01:31:00.000Z', hash: 'sha256:eeee' },
    { id: 'source_3', level: 'community', title: '高赞评论与楼中楼', url: 'https://www.bilibili.com/video/BV1xx411c7mD', fetchedAt: '2026-12-09T01:32:00.000Z', hash: 'sha256:ffff' }
  ],
  citationIndex: { '1': 'anchor_1', '2': 'anchor_2', '3': 'anchor_3' },
  quality: {
    schemaValid: true,
    bodyPure: true,
    pendingFourPlaces: true,
    sourceLevelsApplied: true,
    hash: 'sha256:9999999999999999999999999999999999999999999999999999999999999999'
  }
}

const summaries = [
  {
    id: note.id,
    title: note.title,
    template: 'cooking',
    updatedAt: note.updatedAt,
    demo: true,
    anchorCount: 3,
    claimCount: 5,
    pendingCount: 2,
    divergenceCount: 1
  },
  {
    id: 'note_redoil',
    title: '红油：香料下锅顺序的四种说法',
    template: 'cooking',
    updatedAt: '2026-12-08T10:00:00.000Z',
    anchorCount: 8,
    claimCount: 5,
    pendingCount: 0,
    divergenceCount: 1
  }
]

const bootstrap = {
  workspace: { path: 'C:\\Users\\demo\\Desktop\\dsh-bili-notes\\bili-notes', title: 'B站笔记' },
  gates: { accountWrites: false, allowDownloads: true, noteMaking: true },
  mode: 'demo',
  status: { scopeUnverified: true },
  notes: summaries,
  tasks: [
    {
      taskId: 'task_1',
      request: '关于辣子鸡的教程',
      updatedAt: '2026-12-09T01:42:00.000Z',
      nodes: [
        { id: 'resolve', op: 'resolve_input', status: 'done' },
        { id: 'meta', op: 'fetch_video_meta', status: 'done' },
        { id: 'subs', op: 'fetch_subtitles', status: 'running' }
      ]
    }
  ],
  subscriptions: [
    { id: 'sub_1', title: '川味灶台', enabled: true, status: 'synced', updatedAt: '2026-12-09T01:00:00.000Z' }
  ]
}

const layout = {
  order: ['library', 'reading', 'context', 'native'],
  widths: { library: 19, context: 21, native: 22 },
  hidden: [],
  minimized: [],
  maximized: null,
  tab: 'notes',
  filter: 'recent',
  activeNoteId: note.id,
  selectedClaimId: 'claim_2',
  selectedAnchorId: 'anchor_2'
}

const t = (key) => {
  // Real client falls back to Chinese; the smoke test uses the module's own
  // Chinese dictionary after loading, but any missing key should surface.
  const value = clientModule.__test.dictionaries.zh[key]
  if (typeof value !== 'string') throw new Error('missing i18n key: ' + key)
  return value
}

// ---------------------------------------------------------------------------
// load the bundle in a VM with a Module Loader shim
// ---------------------------------------------------------------------------
const storage = new Map()
// The workbench subscribes to window events (gate sync) and the shell keeps a
// document-level Esc stack, so both stubs record their handlers.
const windowListeners = new Map()
const sandboxWindow = {
  __ModuleLoader__: {
    load(spec) {
      sandboxWindow.__loaded = spec
    }
  },
  addEventListener(type, handler) {
    const set = windowListeners.get(type) || new Set()
    set.add(handler)
    windowListeners.set(type, set)
  },
  removeEventListener(type, handler) {
    const set = windowListeners.get(type)
    if (set) set.delete(handler)
  },
  dispatchEvent() {
    return true
  },
  localStorage: {
    getItem(key) {
      return storage.has(key) ? storage.get(key) : null
    },
    setItem(key, value) {
      storage.set(key, String(value))
    },
    removeItem(key) {
      storage.delete(key)
    }
  }
}

// A minimal document: the bundle only adds/removes listeners, reads
// activeElement during render and queries the host shell, so one recording stub
// covers both the split measurements and the flyout outside-click contract.
const documentListeners = new Map()
const sandboxDocument = {
  activeElement: null,
  body: {},
  addEventListener(type, handler) {
    const set = documentListeners.get(type) || new Set()
    set.add(handler)
    documentListeners.set(type, set)
  },
  removeEventListener(type, handler) {
    const set = documentListeners.get(type)
    if (set) set.delete(handler)
  },
  querySelector: () => null,
  querySelectorAll: () => []
}
const sandbox = {
  window: sandboxWindow,
  document: sandboxDocument,
  localStorage: sandboxWindow.localStorage,
  navigator: { platform: 'Win32' },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  AbortController,
  URL,
  fetch: async () => {
    throw new Error('fetch was not expected during render')
  }
}
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: clientPath })

const spec = sandboxWindow.__loaded
assert.ok(spec, 'Module Loader factory was not registered')
assert.equal(spec.id, 'dsh-zhiku')

const clientModule = spec.factory((name) => {
  assert.equal(name, 'react', 'only react may be required')
  return ReactFake
})
assert.ok(clientModule && typeof clientModule.apply === 'function', 'factory must return apply')
assert.ok(Array.isArray(clientModule.inject))
for (const service of ['slots', 'locale']) assert.ok(clientModule.inject.includes(service), 'inject must include ' + service)
assert.ok(clientModule.__test, 'test hooks missing')

const H = clientModule.__test.helpers
const C = clientModule.__test.components
const KBH = clientModule.__test

// dictionary parity
const zhKeys = Object.keys(clientModule.__test.dictionaries.zh).sort()
const enKeys = Object.keys(clientModule.__test.dictionaries.en).sort()
assert.deepEqual(enKeys, zhKeys, 'zh/en dictionaries must have identical keys')
assert.ok(zhKeys.length > 250, 'dictionary is unexpectedly small')

// The favourite-polling settings add their own copy block; a half-translated
// block would leave a key that only exists on one side, so name the ones the
// panel actually renders and require both languages.
const WATCH_COPY_KEYS = [
  'watchTitle', 'watchDesc', 'watchUnavailable', 'watchUnavailableHint', 'watchLoadFailed', 'watchReload',
  'watchFoldersEmpty', 'watchColFolder', 'watchColEntries', 'watchColNoted', 'watchColLastRun', 'watchNever',
  'watchPlanTitle', 'watchEnabled', 'watchEnabledDesc', 'watchMaxPerRun', 'watchMaxPerRunDesc', 'watchSave',
  'watchSaved', 'watchSavedOff', 'watchDirty', 'watchDirtyHint', 'watchPreviewTitle', 'watchPreview',
  'watchPreviewHint', 'watchPreviewDone', 'watchPreviewEmpty', 'watchPreviewTotal', 'watchNewCount', 'watchPreviewBaseline',
  'watchRunTitle', 'watchRun', 'watchRunning', 'watchRunHint', 'watchRunNeedPreview', 'watchSavedPreviewFailed',
  'watchSaveAndPreview', 'watchRunConfirmTitle', 'watchRunConfirmBody', 'watchRunConfirmAction', 'watchRunDone', 'watchRunFailed',
  'watchRunPartial', 'watchRunStopped', 'watchFolderErrors', 'watchCycleStatus', 'watchWarnings', 'watchRunEmpty',
  'watchNoted', 'watchSkipped', 'watchFailed', 'watchStoppedTitle', 'watchStoppedAuth', 'watchStoppedCooldown',
  'watchStoppedRate', 'watchStatusTitle', 'watchLastCycle', 'watchLastCycleNone', 'watchNextRun', 'watchNextRunNone',
  'watchBacklog', 'watchRunningNow', 'watchCycleRunning', 'watchIntervalLabel', 'watchIntervalHint', 'watchFolderScopeHint',
  'watchManualBypass', 'watchMigrationNotice', 'watchSelectAllLabel', 'watchSelectedCount', 'watchPreviewManualScope', 'watchBulkScopeTag',
  'watchRefresh', 'watchRefreshing', 'watchRefreshHint', 'watchLoading',
  'watchSelectionSaving', 'watchSelectionSaved', 'watchSelectionSaveFailed', 'watchSelectionSavedWorkspaceFailed', 'watchSelectionSavedNoHost',
]
for (const key of WATCH_COPY_KEYS) {
  assert.equal(typeof clientModule.__test.dictionaries.zh[key], 'string', 'watch copy missing (zh): ' + key)
  assert.equal(typeof clientModule.__test.dictionaries.en[key], 'string', 'watch copy missing (en): ' + key)
}
assert.equal(zhKeys.filter((key) => key.indexOf('watch') === 0).length, WATCH_COPY_KEYS.length, 'no stray watch* key is left untranslated')
assert.equal(typeof clientModule.__test.components.WatchSettings, 'function', 'the settings page must export WatchSettings')

// ---------------------------------------------------------------------------
// escape stack: only the topmost open layer consumes Escape
// ---------------------------------------------------------------------------
assert.equal(typeof H.escapeLayerTarget, 'function', 'escapeLayerTarget must be exported for regression tests')
// The visible stack is one order: settings → palette → journal → cleanup →
// template → layout → library → evidence → replay → selection → side drawer →
// maximized. Binding and project-manager layers were removed in 0.7.0, so the
// stack is twelve deep and still peels exactly one layer per Escape.
const ESC_STACK = [
  ['settings', 'settingsOpen'],
  ['palette', 'paletteOpen'],
  ['journal', 'journalOpen'],
  ['cleanup', 'pruneOpen'],
  ['template', 'tplEditorOpen'],
  ['layout', 'layoutOpen'],
  ['library', 'libraryDrawer'],
  ['evidence', 'evidenceOpen'],
  ['replay', 'replayOpen'],
  ['selection', 'selectionOpen'],
  ['sideDrawer', 'sideDrawer'],
  ['maximized', 'maximized']
]
const escState = { maximized: 'reading' }
for (const [, key] of ESC_STACK) escState[key] = true
for (const [layer, key] of ESC_STACK) {
  assert.equal(H.escapeLayerTarget(escState), layer, 'Esc must peel ' + layer + ' first')
  delete escState[key]
}
assert.equal(H.escapeLayerTarget(escState), null, 'with every layer closed the shell may close')
assert.equal(H.escapeLayerTarget({ projectManageOpen: true }), null, 'the manager dialog owns its own Escape, not the shell stack')
assert.equal(H.escapeLayerTarget(), null, 'a missing state object must not throw')
assert.equal(H.escapeLayerTarget({ maximized: null, paletteOpen: false, replayOpen: false }), null, 'closed layers are ignored')

// ---------------------------------------------------------------------------
// registration contract
// ---------------------------------------------------------------------------
const registrations = []
const injected = []
const disposers = []
// Host composer fake: one current session, one scoped input with a draft.
const hostInserts = []
let hostFocusCount = 0
const hostConversation = {
  input: {
    for() {
      return {
        state: { getSnapshot: () => ({ draft: '现有草稿', draftRev: 7, phase: 'plain', occurrences: [] }) },
        actions: {
          insertText(text, span) {
            hostInserts.push({ text, span })
            return true
          }
        },
        focus() { hostFocusCount += 1 }
      }
    }
  }
}
const sessionMutations = []
const hostSessions = {
  list: { getSnapshot: () => ({ current: 'session_1', byId: {} }) },
  scope(id) { return { id } }
}
for (const name of ['create', 'switch', 'open', 'select', 'activate', 'setCurrent', 'retain', 'release']) {
  hostSessions[name] = () => { sessionMutations.push(name); return {} }
}
const ctx = {
  locale: {
    register(namespace, dicts) {
      assert.equal(namespace, 'biliNotes')
      assert.ok(dicts.zh && dicts.en)
      return () => {}
    },
    bind(namespace) {
      assert.equal(namespace, 'biliNotes')
      return (key) => dictsLookup(key)
    }
  },
  slots: {
    inject(slotName, callback) {
      injected.push(slotName)
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(specification, component) {
      registrations.push({ specification, component })
      return () => {}
    }
  },
  effect(callback) {
    const dispose = callback()
    disposers.push(typeof dispose === 'function' ? dispose : () => {})
    return () => {}
  },
  get(name) {
    if (name === 'layout') {
      return { selectPanel(value) { ctx.__selectedPanel = value } }
    }
    return undefined
  },
  logger: { info() {} }
}
function dictsLookup(key) {
  return clientModule.__test.dictionaries.zh[key]
}

clientModule.apply(ctx)

assert.deepEqual(injected.sort(), [
  'main',
  'plugins.bundle.config',
  'plugins.detail.actions',
  'settings.section',
  'shell.overlay',
  'sidebar.panellist'
])
const settingsReg = registrations.find((entry) => entry.specification.name === 'settings.section')
const overlayReg = registrations.find((entry) => entry.specification.name === 'shell.overlay')
const bundleConfigReg = registrations.find((entry) => entry.specification.name === 'plugins.bundle.config')
const detailActionReg = registrations.find((entry) => entry.specification.name === 'plugins.detail.actions')
const panelReg = registrations.find((entry) => entry.specification.name === 'sidebar.panellist')
const mainReg = registrations.find((entry) => entry.specification.name === 'main')
assert.ok(panelReg && panelReg.specification.id === 'zhiku', 'sidebar.panellist id must match the main panel id')
assert.ok(mainReg && mainReg.specification.key === 'zhiku', 'main panel key must be zhiku')
assert.ok(settingsReg && settingsReg.specification.id === 'bili-notes-settings', 'settings id must be bili-notes-settings')
assert.ok(overlayReg && overlayReg.specification.id === 'bili-notes-workbench', 'overlay id must be bili-notes-workbench')
assert.equal(typeof overlayReg.component, 'function')
// The plugin page finds its config cell by the bundle's package name, so the
// key is not a free label: it must match package.json exactly.
assert.ok(bundleConfigReg, 'the bundle detail page needs a config cell')
assert.equal(bundleConfigReg.specification.key, 'dsh-zhiku', 'the bundle config key is the package name')
assert.equal(bundleConfigReg.specification.key, manifest.name, 'the config key and the manifest name must not drift')
assert.equal(typeof bundleConfigReg.component, 'function')
assert.ok(detailActionReg, 'the bundle detail page needs a settings action')
assert.equal(detailActionReg.specification.id, 'bili-notes-settings-action', 'the detail action uses its own id')
assert.equal(detailActionReg.specification.order, 10)
assert.equal(typeof detailActionReg.component, 'function')
assert.equal(registrations.filter((entry) => entry.specification.name === 'main' && entry.specification.key === 'zhiku').length, 1, 'exactly one zhiku main panel is registered')
assert.equal(registrations.some((entry) => entry.specification.name === 'main' && entry.specification.key !== 'zhiku'), false, 'the conversation main panel is never replaced')
assert.equal(registrations.filter((entry) => entry.specification.name === 'sidebar.panellist').length, 1, 'exactly one sidebar panellist entry is registered')
assert.equal(registrations.some((entry) => entry.specification.name === 'sidebar.footer.action'), false, 'D8: one entry only, no footer shortcut next to the panellist')

const injectedPackages = (manifest.dsh && manifest.dsh.client && manifest.dsh.client.inject) || []
assert.ok(injectedPackages.includes('@deepseek-ai/dsh-client-ui-workspace'), 'the profile still declares the workspace service the plugin waits for')
assert.deepEqual([...clientModule.inject].sort(), ['locale', 'sessions', 'slots', 'uiWorkspace', 'workspaces'], 'the Cordis context still declares the host services it reads')

// layout service boundary
assert.equal(typeof clientModule.__test.components.Workbench, 'function')
{
  // The main slot must render the same Workbench as the overlay and forward
  // every host hand-off the quote loop needs.
  const mainElement = mainReg.component({})
  assert.equal(mainElement.type, clientModule.__test.components.Workbench, 'main renders the Workbench page shell')
  assert.equal(mainElement.props.surface, 'main', 'main marks the Workbench as the main surface')
  assert.equal(mainElement.props.overlay, false, 'the main surface is not an overlay')
  assert.equal(typeof mainElement.props.focusNative, 'function', 'main forwards focusNative')
  assert.equal(typeof mainElement.props.insertHostText, 'function', 'main forwards insertHostText')
  assert.equal(typeof mainElement.props.quoteToChat, 'function', 'main forwards quoteToChat')
  assert.equal(typeof mainElement.props.canQuote, 'function', 'main forwards the canQuote probe')
  assert.equal(typeof mainElement.props.canAskNative, 'function', 'main forwards the canAskNative probe')
  assert.equal(typeof mainElement.props.selectHostPanel, 'function', 'main forwards the host panel switch')
  assert.equal(typeof mainElement.props.split.open, 'function', 'main gets the native split controller')
  assert.equal(typeof mainElement.props.entry.open, 'function', 'main receives the shared cold/warm entry controller')
  assert.equal(typeof mainElement.props.entry.remember, 'function', 'main updates the warm location through that controller')
  assert.equal(typeof clientModule.__test.components.PanelHome, 'undefined', 'the separate landing page is gone')
}

// native split: measure the conversation root, carve out space with margins,
// and restore it on close. No iframe and no DOM copy.
function fakeRect(left, top, width, height) {
  return { left, top, right: left + width, bottom: top + height, width, height }
}
function fakeStyle(initial) {
  const values = new Map(Object.entries(initial || {}))
  return {
    getPropertyValue(name) { return values.get(name) || '' },
    setProperty(name, value) { values.set(name, String(value)) },
    removeProperty(name) { values.delete(name) },
    get marginLeft() { return values.get('margin-left') || '' },
    set marginLeft(value) { values.set('margin-left', String(value)) },
    get marginRight() { return values.get('margin-right') || '' },
    set marginRight(value) { values.set('margin-right', String(value)) },
    get marginTop() { return values.get('margin-top') || '' },
    set marginTop(value) { values.set('margin-top', String(value)) },
    get width() { return values.get('width') || '' },
    set width(value) { values.set('width', String(value)) },
    get minWidth() { return values.get('min-width') || '' },
    set minWidth(value) { values.set('min-width', String(value)) },
    get maxWidth() { return values.get('max-width') || '' },
    set maxWidth(value) { values.set('max-width', String(value)) }
  }
}
const fakeView = { style: fakeStyle({ 'margin-left': '2px', 'margin-right': '4px', 'margin-top': '0px' }) }
const fakeHeader = { getBoundingClientRect: () => fakeRect(100, 100, 1400, 30) }
const fakeParent = { getBoundingClientRect: () => fakeRect(100, 100, 1400, 800) }
// DSH 0.3 can wrap the conversation in a shrink-to-fit slot; the split must
// walk past it to the full center column instead of treating 340px as the room.
const fakeNarrow = { parentElement: fakeParent, getBoundingClientRect: () => fakeRect(100, 100, 340, 800) }
const fakeRoot = {
  isConnected: true,
  dataset: { phase: 'active' },
  parentElement: fakeNarrow,
  children: [fakeHeader, fakeView],
  style: fakeStyle({
    '--dsh-chat-user-width': 'calc(100% - 2px)',
    width: '1400px',
    'min-width': '0px',
    'max-width': 'none',
    'margin-left': '0px',
    'margin-right': '0px'
  }),
  getBoundingClientRect: () => fakeRect(100, 100, 1400, 800)
}
const fakeDocument = sandboxDocument
fakeDocument.querySelectorAll = (selector) => (selector === '[data-phase]' ? [fakeRoot] : [])
sandbox.document = fakeDocument
const split = clientModule.__test.createNativeSplit(ctx)
const opened = await split.open()
assert.equal(opened.ok, true)
assert.equal(fakeRoot.style.width, '340px', 'the conversation root itself must take the chat width')
assert.equal(fakeRoot.style.marginLeft, '1060px', 'the narrow root must sit at the right edge')
assert.equal(fakeView.style.marginLeft, '', 'legacy view-area margins must be cleared')
assert.equal(fakeView.style.marginRight, '')
assert.equal(fakeView.style.marginTop, '')
assert.equal(fakeRoot.style.getPropertyValue('--dsh-chat-user-width'), '340px')
// 0.9.0: the overlay owns the whole host column from its top edge. Using the
// header bottom left a blank band above Zhiku, so the top must be the column top.
assert.deepEqual(plain(split.snapshot().geom), { left: 100, top: 100, width: 1060, height: 800 })
split.setChatW(500)
assert.equal(fakeRoot.style.width, '500px')
assert.equal(fakeRoot.style.marginLeft, '900px')
assert.equal(split.snapshot().geom.width, 900)
split.setChatW(9999)
  assert.equal(fakeRoot.style.width, '1240px')
  assert.equal(fakeRoot.style.marginLeft, '160px')
  assert.equal(split.snapshot().geom.width, 160)
split.close()
assert.equal(split.snapshot().active, false)
assert.equal(fakeRoot.style.width, '1400px')
assert.equal(fakeRoot.style.marginLeft, '0px')
assert.equal(fakeRoot.style.minWidth, '0px')
assert.equal(fakeRoot.style.maxWidth, 'none')
assert.equal(fakeView.style.marginLeft, '2px')
assert.equal(fakeView.style.marginRight, '4px')
assert.equal(fakeView.style.marginTop, '0px')
assert.equal(fakeRoot.style.getPropertyValue('--dsh-chat-user-width'), 'calc(100% - 2px)')
split.destroy()

// width budget: the chat floor (280) always wins once both floors cannot fit
assert.equal(typeof H.clampChatWidth, 'function', 'clampChatWidth must be exported for regression tests')
assert.equal(H.clampChatWidth(1400, 340), 340, 'a wide column keeps the requested chat width')
assert.equal(H.clampChatWidth(1400, 9999), 1240, 'a wide column caps the chat at width - 160 (handle + sliver)')
assert.equal(H.clampChatWidth(1000, 9999), 840)
assert.equal(H.clampChatWidth(840, 9999), 680, 'at 840 the chat keeps a 160px reading sliver instead of a hard 560px floor')
assert.equal(H.clampChatWidth(800, 9999), 640, 'below 840 the chat still follows the available room')
assert.equal(H.clampChatWidth(800, 100), 280, 'the chat never goes under its floor')
assert.equal(H.clampChatWidth(400, 9999), 280, 'a very narrow column still yields a usable chat instead of hi < 280')
assert.equal(H.clampChatWidth(0, 500), 500, 'an unknown width falls back to the wide default')

// ---------------------------------------------------------------------------
// path identity: the workspace compares like the host does
// ---------------------------------------------------------------------------
assert.equal(typeof H.sameWorkspace, 'function', 'sameWorkspace must be exported for regression tests')
assert.equal(H.sameWorkspace('C:\\ws\\bili-notes', 'c:/WS/bili-notes/'), true, 'Windows paths compare case- and separator-insensitively')
assert.equal(H.sameWorkspace('C:/ws/bili-notes/', 'C:\\ws\\bili-notes'), true)
assert.equal(H.sameWorkspace('C:\\ws\\bili-notes', 'C:\\ws\\bili-notes-v2'), false, 'a sibling folder is not the same workspace')
assert.equal(H.sameWorkspace('C:\\ws', 'C:\\ws\\bili-notes'), true, 'a nested folder belongs to the workspace')
assert.equal(H.sameWorkspace('', 'C:\\ws'), false, 'an unknown path never matches')
// ---------------------------------------------------------------------------
// read-only session runtime: pure mapping, store merge, safe degradation
// ---------------------------------------------------------------------------
const RT = clientModule.__test
assert.equal(typeof RT.createRuntimeStore, 'function')
assert.equal(typeof RT.normalizeRuntimeStatus, 'function')
assert.equal(typeof RT.runtimeStateFor, 'function')
assert.equal(typeof RT.projectRuntime, 'function')
assert.equal(typeof RT.runtimeText, 'function')

// pure status mapping: pending outranks running, stop is done but never success
assert.equal(RT.normalizeRuntimeStatus(null).state, 'idle')
assert.equal(RT.normalizeRuntimeStatus(undefined).state, 'idle')
assert.equal(RT.normalizeRuntimeStatus({}).state, 'idle')
assert.equal(RT.normalizeRuntimeStatus({ running: true }).state, 'working')
assert.equal(RT.normalizeRuntimeStatus({ running: true, pendingInteraction: { kind: 'ask' } }).state, 'need')
assert.equal(RT.normalizeRuntimeStatus({ running: false, pendingInteraction: 'ask' }).state, 'need')
assert.equal(RT.normalizeRuntimeStatus({ running: true, pendingInteraction: {} }).state, 'working', 'an empty interaction object is not pending')
assert.equal(RT.normalizeRuntimeStatus({ running: false, completed: true }).state, 'done')
assert.equal(RT.normalizeRuntimeStatus({ running: false, completionUnread: true }).state, 'done')
assert.equal(RT.normalizeRuntimeStatus({ running: false }).state, 'idle')
const mixedStatus = RT.normalizeRuntimeStatus({ running: true, pendingInteraction: true, completionUnread: true })
assert.equal(mixedStatus.state, 'need', 'pending interaction takes priority over working')
assert.equal(mixedStatus.running, true)
assert.equal(mixedStatus.completionUnread, true)
assert.equal(RT.runtimeStateFor('s1', { s1: { state: 'working' } }), 'working')
assert.equal(RT.runtimeStateFor('s1', { s1: { running: true } }), 'working')
assert.equal(RT.runtimeStateFor('s1', { s1: { pendingInteraction: { kind: 'ask' } } }), 'need')
assert.equal(RT.runtimeStateFor('s1', {}), 'idle')
assert.equal(RT.runtimeStateFor('', { s1: { state: 'done' } }), 'idle')
assert.equal(RT.runtimeText('working', t), '本轮进行中')
assert.equal(RT.runtimeText('need', t), '会话需要处理')
assert.equal(RT.runtimeText('done', t), '本轮已结束')
assert.equal(RT.runtimeText('local', t), '本地只读')
assert.equal(RT.runtimeText('unavailable', t), '宿主状态不可用')

// The store reads sessions.list only. No uiSession service must degrade to
// `unavailable` instead of throwing or inventing a state.
const runtimeSessions = {
  current: 's1',
  byId: {
    s1: { id: 's1', title: '会话一', running: true },
    s2: { id: 's2', title: '会话二', running: false }
  }
}
const runtimeListeners = new Set()
const runtimeList = {
  getSnapshot: () => runtimeSessions,
  subscribe: (listener) => {
    runtimeListeners.add(listener)
    return () => runtimeListeners.delete(listener)
  }
}
const runtimeStore = RT.createRuntimeStore()
runtimeStore.attach({ get: (name) => name === 'sessions' ? { list: runtimeList } : undefined })
assert.equal(runtimeStore.snapshot().status, 'ready')
assert.equal(runtimeStore.snapshot().available, true)
assert.equal(runtimeStore.snapshot().uiSession, 'unavailable', 'missing uiSession must degrade safely')
assert.equal(runtimeStore.snapshot().statusSource, 'unavailable')
assert.equal(RT.runtimeStateFor('s1', runtimeStore.snapshot().byId), 'working')
assert.equal(RT.runtimeStateFor('s2', runtimeStore.snapshot().byId), 'idle')
const runtimeNotified = []
const offRuntime = runtimeStore.subscribe((next) => runtimeNotified.push(RT.runtimeStateFor('s1', next.byId)))

// Watched running -> stopped becomes done; a new run clears that edge.
runtimeSessions.byId.s1 = Object.assign({}, runtimeSessions.byId.s1, { running: false })
for (const listener of runtimeListeners) listener()
assert.equal(RT.runtimeStateFor('s1', runtimeStore.snapshot().byId), 'done', 'a witnessed stop is "done", not success')
assert.ok(runtimeNotified.includes('done'), 'store subscribers must receive the stop edge')
runtimeSessions.byId.s1 = Object.assign({}, runtimeSessions.byId.s1, { running: true })
for (const listener of runtimeListeners) listener()
assert.equal(RT.runtimeStateFor('s1', runtimeStore.snapshot().byId), 'working')
offRuntime()
runtimeStore.detach()
assert.equal(runtimeStore.snapshot().available, false, 'detach drops the host snapshot')
assert.equal(runtimeStore.snapshot().uiSession, 'unavailable')
runtimeStore.destroy()

// Optional uiSession.sessionStatus supplies richer pending / completion data.
const runtimeStatuses = new Map([['s1', { running: true, pendingInteraction: { kind: 'question', key: 'q1' } }]])
const runtimeStatusListeners = new Set()
const runtimeStatusSource = {
  getSnapshot: () => runtimeStatuses,
  subscribe: (listener) => {
    runtimeStatusListeners.add(listener)
    return () => runtimeStatusListeners.delete(listener)
  }
}
const statusStore = RT.createRuntimeStore()
const injectedServices = []
statusStore.attach({
  get: (name) => name === 'sessions' ? { list: runtimeList } : undefined,
  inject: (services, callback) => {
    injectedServices.push(...services)
    callback({ uiSession: { sessionStatus: runtimeStatusSource }, effect: (fn) => fn() })
    return () => {}
  }
})
assert.deepEqual(plain(injectedServices), ['uiSession'], 'uiSession is an optional injection')
assert.equal(statusStore.snapshot().statusSource, 'host')
assert.equal(statusStore.snapshot().uiSession, 'host')
assert.equal(RT.runtimeStateFor('s1', statusStore.snapshot().byId), 'need', 'pendingInteraction outranks running')
runtimeStatuses.set('s1', { running: false, completionUnread: true })
for (const listener of runtimeStatusListeners) listener()
assert.equal(RT.runtimeStateFor('s1', statusStore.snapshot().byId), 'done')

// Per-project projection: no binding is local, a binding without host data is
// unavailable, and a bound session maps to its real state.
const runtimeBinding = { boundIdFor: (scope) => scope === 'project:fav_1' ? 's1' : '' }
const boundProject = { id: 'fav_1', kind: 'collection' }
assert.equal(RT.projectRuntime({ id: 'control' }, runtimeBinding, statusStore.snapshot()).state, 'local')
assert.equal(RT.projectRuntime(boundProject, null, statusStore.snapshot()).state, 'local')
assert.equal(RT.projectRuntime(boundProject, runtimeBinding, { available: false, byId: {}, statusSource: 'unavailable' }).state, 'unavailable')
const projected = RT.projectRuntime(boundProject, runtimeBinding, statusStore.snapshot())
assert.equal(projected.state, 'done')
assert.equal(projected.sessionId, 's1')
assert.equal(projected.source, 'host+status')
assert.equal(RT.projectRuntime({ id: 'unbound' }, { boundIdFor: () => 's1', boundIdExactFor: () => '' }, statusStore.snapshot()).state, 'local', 'the workbench-wide fallback must not leak onto other projects')
assert.equal(clientModule.__test.SESSION_RUNTIME.snapshot().uiSession, 'unavailable', 'the module store never claims uiSession when the host has none')
assert.equal(clientModule.__test.SESSION_RUNTIME.snapshot().status, 'unavailable', 'a host without sessions.list degrades to unavailable')
assert.equal(clientModule.__test.SESSION_RUNTIME.snapshot().available, false)
statusStore.destroy()

// ---------------------------------------------------------------------------
// native composer hand-off: append a draft, then leave the overlay
// ---------------------------------------------------------------------------
// A second apply() with a host that exposes conversation + sessions services;
// it runs last because it re-attaches the module-level runtime store.
const hostRegistrations = []
let hostServicesReady = true
const hostCtx = {
  locale: {
    register() { return () => {} },
    bind() { return (key) => dictsLookup(key) }
  },
  slots: {
    inject(slotName, callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(specification, component) {
      hostRegistrations.push(Object.assign({ component }, specification))
      return () => {}
    }
  },
  effect(callback) {
    const dispose = callback()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  get(name) {
    if (name === 'layout') return { selectPanel(value) { hostCtx.__selectedPanel = value } }
    if (!hostServicesReady) return undefined
    if (name === 'conversation') return hostConversation
    if (name === 'sessions') return hostSessions
    return undefined
  },
  logger: { info() {} }
}
clientModule.apply(hostCtx)
const overlayInjectedProps = hostRegistrations.find((entry) => entry.name === 'shell.overlay').inject()
assert.equal(typeof overlayInjectedProps.canAskNative, 'function', 'the capability is a probe, not an apply-time snapshot')
assert.equal(overlayInjectedProps.canAskNative(), true, 'a host composer marks the ask action available')
assert.equal(typeof overlayInjectedProps.focusNative, 'function')
assert.equal(typeof overlayInjectedProps.insertHostText, 'function', 'the raw insert helper is part of the injected props')
// The probe follows the host: services that appear later enable the action,
// and services that disappear disable it again without a remount.
hostServicesReady = false
assert.equal(overlayInjectedProps.canAskNative(), false, 'a probe reports the current host state')
hostServicesReady = true
assert.equal(overlayInjectedProps.canAskNative(), true, 'the probe recovers when the host services return')
const handOff = overlayInjectedProps.focusNative('结构化的结论草稿')
assert.equal(handOff.ok, true, 'the hand-off reports success only after the insert')
assert.equal(handOff.inserted, true)
assert.equal(handOff.focused, true, 'the host composer is focused after the insert')
assert.equal(hostInserts.length, 1, 'one hand-off inserts exactly once')
assert.equal(hostInserts[0].text, '\n\n结构化的结论草稿', 'an existing draft is kept and the hand-off is appended')
assert.deepEqual(plain(hostInserts[0].span), { start: 4, end: 4, draftRev: 7 }, 'the insertion point sits at the end of the draft')
assert.equal(hostFocusCount, 1, 'focus is requested once, not repeatedly')
assert.equal(hostCtx.__selectedPanel, null, 'the overlay is left only after the draft lands')

// A composer in an unsupported phase is refused without writing anything.
const savedHostInput = hostConversation.input
hostConversation.input = {
  for() {
    return { state: { getSnapshot: () => ({ draft: '', draftRev: 2, phase: 'sending', occurrences: [] }) } }
  }
}
const refused = overlayInjectedProps.focusNative('不应写入')
assert.equal(refused.ok, false, 'a guarded phase is never reported as filled')
assert.equal(refused.inserted, false)
assert.equal(refused.reason, 'INVALID_STATE')
assert.equal(hostInserts.length, 1, 'a refused hand-off must not insert anything')
hostConversation.input = savedHostInput

// With no text the call only focuses, which must not claim an insertion.
const focusOnly = overlayInjectedProps.focusNative()
assert.equal(focusOnly.ok, true)
assert.equal(focusOnly.inserted, false, 'a bare focus request never claims the draft was filled')

// A capability probe is not a promise: if the services vanish before the
// insert, the hand-off must still report failure instead of inventing success.
hostServicesReady = false
const vanished = overlayInjectedProps.focusNative('服务已消失')
assert.equal(vanished.ok, false, 'a vanished composer is never reported as filled')
assert.equal(vanished.inserted, false)
assert.equal(hostInserts.length, 1, 'a vanished composer receives no text')
hostServicesReady = true

// M6 · opening/closing the native split and the overlay is UI-only: it never
// creates, switches or selects a host session.
const hostOverlayEntry = hostRegistrations.find((entry) => entry.name === 'shell.overlay')
const hostOverlayEl = hostOverlayEntry.component({})
assert.equal(hostOverlayEl.type, clientModule.__test.components.OverlayShell, 'the overlay slot renders OverlayShell')
assert.equal(hostOverlayEl.props.entry, overlayInjectedProps.entry, 'the live overlay mount gets the same per-instance entry controller')
assert.equal(typeof hostOverlayEl.props.entry.open, 'function', 'overlay-only mounts never start cold')
assert.equal(typeof hostOverlayEl.props.onCollapseChat, 'function', 'collapsing the chat returns to the full-width shell')
assert.equal(typeof hostOverlayEl.props.onExit, 'function', 'closing Zhiku leaves the plugin for the host conversation')
assert.equal(sessionMutations.length, 0, 'the native split controller never mutates a host session')
hostOverlayEl.props.split.close()
assert.deepEqual(plain(sessionMutations), [], 'closing the native split leaves host sessions alone')
hostOverlayEl.props.onCollapseChat()
assert.equal(hostCtx.__selectedPanel, 'zhiku', 'collapsing the chat keeps Zhiku in the main panel')
hostOverlayEl.props.onExit()
assert.equal(hostCtx.__selectedPanel, null, 'closing Zhiku hands the main column back to the native conversation')
assert.deepEqual(plain(sessionMutations), [], 'closing Zhiku never creates, switches or selects a host session')
const fnSlice = (name) => {
  const start = source.indexOf('function ' + name + '(')
  if (start < 0) return ''
  const rest = source.slice(start + 10)
  const next = rest.search(/\n\s{2,}function /)
  return source.slice(start, next < 0 ? start + 6000 : start + 10 + next)
}
for (const name of ['createNativeSplit', 'OverlayShell', 'returnToShell']) {
  const slice = fnSlice(name)
  assert.ok(slice.length > 100, 'M6 source slice must find ' + name)
  assert.ok(!/sessions\b|openSession|previousSession|switchSession|selectSession/.test(slice), 'M6 ' + name + ' must not read or write host sessions')
}
assert.equal(sessionMutations.length, 0, 'no hand-off or close path mutated a host session')

// source hygiene
assert.ok(!source.includes('@deepseek-ai/'), 'client must not import host client packages')
assert.ok(!/appendChild\(iframe\)|<iframe/i.test(source), 'client must not embed iframes')
assert.ok(!/document\.body\.appendChild/.test(source), 'client must not append to body')
assert.ok(source.includes("require('react')"), 'react must come from the loader module table')
assert.ok(clientModule.__test.apiPath === '/zhiku/api')

// ---------------------------------------------------------------------------
// pure helper contract
// ---------------------------------------------------------------------------
assert.deepEqual(plain(H.splitCitations('甲[1]乙[12]丙').filter((part) => part.type === 'cite').map((part) => part.value)), [1, 12])
assert.equal(H.formatClock(133), '02:13')
assert.equal(H.formatClock(522), '08:42')
assert.deepEqual(plain(H.reorderList(['a', 'b', 'c'], 'c', 'a', 'before')), ['c', 'a', 'b'])
assert.deepEqual(plain(H.reorderList(['a', 'b', 'c'], 'a', 'c', 'after')), ['b', 'c', 'a'])
// A pointer delta always applies to the pointer-down basis. If this were
// cumulative, 10px then 20px would land far beyond 2 percentage points.
assert.equal(H.resizeBasis(20, 10, 1000, 200, 1), 21)
assert.equal(H.resizeBasis(20, 20, 1000, 200, 1), 22)
assert.equal(H.resizeBasis(20, 20, 1000, 100, -1), 18)
assert.equal(H.resizeBasis(20, -10, 1000, 100, 1), 19)
assert.equal(H.resizeBasis(20, 10, 1000, 200, 1), H.resizeBasis(20, 10, 1000, 200, 1))
const dirty = H.sanitizeLayout({
  order: ['native', 'nope', 'library', 'native'],
  widths: { library: 999, context: -5, native: 23 },
  hidden: ['context', 'bogus'],
  minimized: ['context', 'reading'],
  maximized: 'context',
  mainView: 'graph',
  contextMode: 'note',
  tab: 'weird',
  filter: 'weird'
})
assert.deepEqual(plain(dirty.order), ['native', 'library', 'reading', 'context'])
assert.equal(dirty.widths.library, 42)
assert.equal(dirty.widths.context, 8)
assert.equal(dirty.maximized, null)
assert.equal('mainView' in dirty, false, 'the removed graph main view must not survive sanitization')
assert.equal('contextMode' in dirty, false, 'the deleted context note mode is not part of the layout anymore')
assert.equal(dirty.tab, 'notes')
assert.equal(dirty.filter, 'recent')
assert.equal(dirty.arrangement, 'columns')
assert.equal(H.sanitizeLayout({ arrangement: 'top' }).arrangement, 'top')
assert.equal(H.sanitizeLayout({ arrangement: 'grid' }).arrangement, 'grid')
assert.equal(H.sanitizeLayout({ arrangement: 'studio' }).arrangement, 'studio')
assert.equal(H.sanitizeLayout({ arrangement: 'nonsense' }).arrangement, 'columns')

// ---------------------------------------------------------------------------
// split tree + pane view tabs (studio = left + top + main at once)
// ---------------------------------------------------------------------------
const columnsTree = H.presetTree('columns')
assert.equal(columnsTree.type, 'row')
assert.equal(H.isValidTree(columnsTree), true, 'columns preset must be a legal tree')
assert.deepEqual(plain(H.treePanes(columnsTree)), ['library', 'reading', 'context', 'native'])
assert.equal(H.treeDepth(columnsTree), 2)
assert.equal(H.normalizeTree(null), null)
assert.equal(H.normalizeTree({ type: 'row', children: [{ type: 'pane', pane: 'library' }], sizes: [100] }), null, 'single-child splits are illegal')
assert.equal(H.isValidTree({ type: 'row', children: [{ type: 'pane', pane: 'library' }, { type: 'pane', pane: 'library' }], sizes: [50, 50] }), false, 'duplicate panes are illegal')
assert.equal(H.isValidTree({ type: 'row', children: [{ type: 'pane', pane: 'library' }, { type: 'pane', pane: 'reading' }], sizes: [50, 50] }), false, 'a tree must hold every pane exactly once')

const studioTree = H.presetTree('studio')
assert.equal(H.isValidTree(studioTree), true)
assert.deepEqual(plain(H.treePanes(studioTree)), ['library', 'context', 'reading', 'native'])
assert.ok(H.treeDepth(studioTree) >= 3, 'studio nests a column inside the root row')
const structureText = H.treeText(studioTree, t)
for (const needle of ['笔记库', '上下文', '正文', '列[', '行[']) {
  assert.ok(structureText.includes(needle), 'studio structure missing: ' + needle)
}
assert.equal(structureText.indexOf('行['), 0, 'the root split is a row')

// top and grid are distinct trees: top stacks reading above the bottom row,
// grid runs reading down the left and stacks library/context on the right
const topTree = H.presetTree('top')
const gridTree = H.presetTree('grid')
assert.equal(H.isValidTree(topTree), true)
assert.equal(H.isValidTree(gridTree), true)
assert.equal(topTree.children[0].type, 'col')
assert.equal(topTree.children[1].pane, 'native')
assert.equal(gridTree.children[0].pane, 'reading')
assert.equal(gridTree.children[1].type, 'col')
assert.deepEqual(plain(H.treePanes(gridTree)), ['reading', 'library', 'context', 'native'])

// same-parent drag reorders; cross-group drag swaps positions, never corrupts
const reordered = H.movePaneInTree(columnsTree, 'library', 'context', 'after')
assert.equal(H.isValidTree(reordered), true)
assert.deepEqual(plain(H.treePanes(reordered)), ['reading', 'context', 'library', 'native'])
const swapped = H.movePaneInTree(studioTree, 'library', 'reading', 'before')
assert.equal(H.isValidTree(swapped), true)
assert.deepEqual(plain(H.treePanes(swapped)).sort(), ['context', 'library', 'native', 'reading'])
assert.equal(H.movePaneInTree(columnsTree, 'library', 'library', 'before'), columnsTree)

// splitter maths: pointer-down snapshot is the basis; the pair keeps its total
const resizedTree = H.resizeTreePair(columnsTree, columnsTree.id, 0, 1, 10, 18, 41)
assert.equal(resizedTree.sizes[0], 28)
assert.equal(resizedTree.sizes[1], 31)
assert.equal(Math.round(resizedTree.sizes[0] + resizedTree.sizes[1]), 59)
const clampedTree = H.resizeTreePair(columnsTree, columnsTree.id, 0, 1, -100, 18, 41)
assert.ok(clampedTree.sizes[0] >= 6, 'a splitter drag cannot collapse a pane')
assert.ok(clampedTree.sizes[1] >= 6)
assert.equal(H.resizeTreePair(columnsTree, 'missing', 0, 1, 10, 18, 41), columnsTree)

// pane view tabs: a view lives in exactly one pane; dragging it moves it
const baseViews = H.defaultViews()
assert.deepEqual(plain(baseViews.views), { library: ['library'], reading: ['reading'], context: ['context'], native: ['native'] })
const movedView = H.assignViewToPane(baseViews.views, baseViews.active, 'reading', 'context')
assert.deepEqual(plain(movedView.views.reading), ['reading', 'context'])
assert.deepEqual(plain(movedView.views.context), [])
assert.equal(movedView.emptiedPane, 'context')
assert.equal(movedView.active.reading, 'context')
const closedView = H.closeViewTab(movedView.views, movedView.active, 'reading', 'reading')
assert.deepEqual(plain(closedView.views.reading), ['context'])
assert.equal(closedView.active.reading, 'context')
assert.equal(closedView.empty, false)
const dedupedViews = H.sanitizeViews({ context: ['reading', 'reading', 'bogus'], reading: ['reading'] })
assert.deepEqual(plain(dedupedViews.reading), ['reading'])
assert.deepEqual(plain(dedupedViews.context), [], 'a view cannot be hosted twice')
assert.equal(dedupedViews.library[0], 'library')

// layout tree + tabs persist per project through sanitize + localStorage
const studioLayout = H.sanitizeLayout({
  arrangement: 'studio',
  tree: plain(studioTree),
  views: { library: ['library'], reading: ['reading', 'context'], context: [], native: ['native'] },
  viewActive: { reading: 'context' }
})
assert.equal(H.isValidTree(studioLayout.tree), true)
assert.equal(studioLayout.arrangement, 'studio')
assert.equal(studioLayout.viewActive.reading, 'context')
const studioPayload = H.storedLayoutPayload(studioLayout)
assert.equal(studioPayload.v, 2)
assert.equal(H.isValidTree(studioPayload.tree), true)
storage.set('bili-notes.ui.v1', JSON.stringify(plain(studioPayload)))
const restoredStudio = H.readStoredLayout()
assert.equal(restoredStudio.arrangement, 'studio')
assert.equal(H.isValidTree(restoredStudio.tree), true)
assert.equal(restoredStudio.viewActive.reading, 'context')
assert.deepEqual(plain(restoredStudio.views.context), [])
storage.delete('bili-notes.ui.v1')

storage.set('bili-notes.ui.v1', JSON.stringify({ arrangement: 'studio', tree: { type: 'row', children: [{ type: 'pane', pane: 'library' }], sizes: [100] } }))
const brokenStudio = H.readStoredLayout()
assert.equal(brokenStudio.tree, null, 'a malformed tree is dropped instead of rendered')
assert.equal(H.isValidTree(H.layoutTree(brokenStudio)), true, 'the studio preset is used as a legal fallback')
storage.delete('bili-notes.ui.v1')

const normalized = H.normalizeNote(note)
assert.equal(normalized.id, note.id)
assert.equal(normalized.claims.length, 5)
assert.equal(normalized.pending.length, 2)
assert.equal(H.claimIsPending(normalized, normalized.claims[3]), true)
assert.equal(H.claimIsPending(normalized, normalized.claims[0]), false)
assert.equal(H.claimAnchors(normalized, normalized.claims[3]).length, 1)
assert.equal(H.findClaimByAnchor(normalized, 'anchor_2').id, 'claim_2')
assert.equal(H.resolveCitation(normalized, 3).id, 'anchor_3')
assert.equal(H.noteStats(normalized).pending, 2)
assert.equal(H.noteStats(normalized).byLevel.original, 1)
assert.equal(H.nextPendingClaim(normalized, 'claim_4'), 'claim_5')
assert.equal(H.summaryStats(H.normalizeSummary(summaries[0])).pending, 2)

const tasks = H.normalizeTasks(bootstrap.tasks)
assert.equal(tasks.length, 1)
assert.deepEqual(plain(tasks[0].counts), { done: 2, failed: 0, running: 1, pending: 0 })
assert.equal(H.normalizeSubscriptions(bootstrap.subscriptions)[0].title, '川味灶台')
assert.equal(H.normalizeHits({ hits: [{ noteId: 'n1', title: '命中', snippet: '片段' }] }).length, 1)
assert.equal(H.workspaceInfo(bootstrap).title, 'B站笔记')

// ---------------------------------------------------------------------------
// collection scope: a collection only shows notes once its payload is ready
// ---------------------------------------------------------------------------
assert.equal(typeof H.filterNotesForCollection, 'function', 'filterNotesForCollection must be exported for regression tests')
const scopeNotes = [
  H.normalizeSummary({ id: 'note_a', title: '甲', source: { bvid: 'BVa' } }),
  H.normalizeSummary({ id: 'note_b', title: '乙', source: { bvid: 'BVb' } })
]
const readyDetail = { entries: [{ bvid: 'BVa', noteIds: [] }] }
assert.deepEqual(plain(H.filterNotesForCollection(scopeNotes, readyDetail, 'ready').map((entry) => entry.id)), ['note_a'], 'a ready collection filters by bvid')
assert.deepEqual(plain(H.filterNotesForCollection(scopeNotes, { entries: [{ noteIds: ['note_b'] }] }, 'ready').map((entry) => entry.id)), ['note_b'], 'a ready collection filters by noteIds')
assert.deepEqual(plain(H.filterNotesForCollection(scopeNotes, { entries: [{ bvid: 'BVother' }] }, 'ready')), [], 'a ready collection without matches is empty')
assert.deepEqual(plain(H.filterNotesForCollection(scopeNotes, { entries: [] }, 'ready')), [], 'an empty ready collection is empty, not "all notes"')
assert.deepEqual(plain(H.filterNotesForCollection(scopeNotes, null, 'ready')), [], 'ready without entries must not fall back to every note')
for (const status of ['loading', 'error', 'missing', 'idle']) {
  assert.deepEqual(plain(H.filterNotesForCollection(scopeNotes, readyDetail, status)), [], status + ' collection must not fall back to every note')
}
assert.deepEqual(plain(H.filterNotesForCollection(null, readyDetail, 'ready')), [], 'missing notes must not throw')

// a boot/refresh keeps the selection inside the active collection scope
assert.equal(typeof H.pickBootNote, 'function', 'pickBootNote must be exported for regression tests')
const bootGlobalPick = H.pickBootNote(scopeNotes, {}, null, 'idle')
assert.deepEqual(plain(bootGlobalPick), { action: 'select', noteId: 'note_a' }, 'without a collection the global first note is the fallback')
const bootKeep = H.pickBootNote(scopeNotes, { activeNoteId: 'note_b' }, readyDetail, 'ready')
assert.equal(bootKeep.action, 'keep', 'an existing selection always wins')
assert.equal(bootKeep.noteId, 'note_b')
const collectionBoot = H.pickBootNote(scopeNotes, { collectionId: 'fav_1' }, readyDetail, 'ready')
assert.deepEqual(plain(collectionBoot), { action: 'select', noteId: 'note_a' }, 'a ready collection picks its own first note')
assert.equal(H.pickBootNote(scopeNotes, { collectionId: 'fav_1' }, { entries: [{ bvid: 'BVother' }] }, 'ready').action, 'clear', 'an empty collection selects nothing, never the global first note')
assert.equal(H.pickBootNote(scopeNotes, { collectionId: 'fav_1' }, null, 'loading').action, 'clear', 'a loading collection waits instead of borrowing a global note')
assert.equal(H.pickBootNote(scopeNotes, { collectionId: 'fav_1' }, readyDetail, 'error').action, 'clear', 'a failed collection never borrows a global note')
assert.equal(H.pickBootNote([], { collectionId: 'fav_1' }, readyDetail, 'ready').action, 'clear', 'an empty library clears the selection')
assert.equal(H.pickBootNote(null, {}, null, 'idle').action, 'clear', 'a missing note list must not throw')

// a navigation intent applied after the project layout restore
assert.equal(typeof H.applyNavigationIntent, 'function', 'applyNavigationIntent must be exported for regression tests')
const navBase = {
  activeNoteId: 'note_old',
  selectedClaimId: 'claim_old',
  selectedAnchorId: 'anchor_old',
  hidden: ['reading', 'library'],
  minimized: ['reading'],
  maximized: 'reading'
}
const navApplied = H.applyNavigationIntent(navBase, { noteId: 'note_new' })
assert.equal(navApplied.activeNoteId, 'note_new', 'the intent wins over the restored note')
assert.equal(navApplied.selectedClaimId, null)
assert.equal(navApplied.selectedAnchorId, null)
assert.deepEqual(plain(navApplied.hidden), ['library'], 'the reading pane is revealed by navigation')
assert.deepEqual(plain(navApplied.minimized), [])
assert.equal(navApplied.maximized, 'reading', 'a maximized reading pane stays maximized')
assert.equal(H.applyNavigationIntent(Object.assign({}, navBase, { maximized: 'library' }), { noteId: 'note_new' }).maximized, null, 'another maximized pane yields to the note')
const navWithTargets = H.applyNavigationIntent(navBase, { noteId: 'note_new', claimId: 'claim_9', anchorId: 'anchor_9' })
assert.equal(navWithTargets.selectedClaimId, 'claim_9')
assert.equal(navWithTargets.selectedAnchorId, 'anchor_9')
assert.equal(H.applyNavigationIntent(navBase, null), navBase, 'no intent keeps the restored layout untouched')
assert.equal(H.applyNavigationIntent(navBase, {}), navBase)

// ---------------------------------------------------------------------------
// API envelope and error handling
// ---------------------------------------------------------------------------
const calls = []
sandbox.fetch = async (url, init) => {
  calls.push({ url, init })
  return {
    ok: true,
    status: 200,
    async json() {
      return { ok: true, data: { notes: summaries } }
    }
  }
}
const api = clientModule.__test.makeApi(t)
const payload = await api('bootstrap', {})
assert.equal(calls[0].url, '/zhiku/api')
assert.equal(calls[0].init.method, 'POST')
assert.equal(calls[0].init.credentials, 'same-origin')
assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'bootstrap', payload: {} })
assert.equal(payload.notes.length, 2)
// Server-side account scans and real writes outlive the short panel timeout.
// Keep ordinary calls bounded, but never abort work the server still completes.
assert.equal(clientModule.__test.apiTimeoutFor('bootstrap'), 20000)
assert.equal(clientModule.__test.apiTimeoutFor('get_snapshot', { section: 'hot' }), 60000, 'snapshot reads get a longer budget')
assert.equal(clientModule.__test.apiTimeoutFor('get_snapshot', { section: 'video' }), 60000, 'video no longer rides the JSON bridge, so it keeps the ordinary snapshot budget')
const videoHelpers = clientModule.__test.helpers
assert.equal(clientModule.__test.videoPath, '/zhiku/video')
assert.equal(clientModule.__test.videoDirectPath, '/zhiku/video-direct')
assert.equal(
  videoHelpers.videoStreamUrl('note_stream_01', '2026-10-01T08:00:00.000Z'),
  '/zhiku/video?noteId=note_stream_01&v=2026-10-01T08%3A00%3A00.000Z',
  'the player builds a same-origin stream URL with the snapshot version',
)
assert.equal(
  videoHelpers.videoStreamUrl('note_stream_01', '2026-10-01T08:00:00.000Z', 'dsh-app:'),
  '/zhiku/video?noteId=note_stream_01&v=2026-10-01T08%3A00%3A00.000Z',
  'Desktop keeps the plain same-origin URL and uses the local cache path instead of a compat query',
)
assert.equal(
  videoHelpers.videoStreamUrl('note_stream_01', '2026-10-01T08:00:00.000Z', 'https:'),
  '/zhiku/video?noteId=note_stream_01&v=2026-10-01T08%3A00%3A00.000Z',
  'Web browser uses the same plain same-origin URL for direct Range streaming',
)
assert.equal(videoHelpers.videoStreamUrl('', 'x'), '', 'no note id -> no URL')
assert.equal(videoHelpers.videoStreamUrl('note_1', ''), '', 'no snapshot version -> no URL')
assert.equal(
  videoHelpers.videoCacheName('note_stream_01', '2026-10-01T08:00:00.000Z'),
  'note_stream_01--2026-10-01T08_00_00.000Z.mp4',
  'OPFS cache name carries note and snapshot version in a filesystem-safe form',
)
assert.equal(videoHelpers.videoCacheName('note/a b', 'sha256:aa/bb'), 'note_a_b--sha256_aa_bb.mp4')
assert.notEqual(videoHelpers.videoCacheName('note_a', 'v1'), videoHelpers.videoCacheName('note_b', 'v1'))
assert.notEqual(videoHelpers.videoCacheName('note_a', 'v1'), videoHelpers.videoCacheName('note_a', 'v2'))
assert.equal(videoHelpers.videoCacheName('', 'v1'), '', 'no note id -> no cache name')
assert.equal(videoHelpers.videoCacheName('note_a', ''), '', 'no snapshot version -> no cache name')
assert.equal(videoHelpers.contentRangeTotal('bytes 0-0/56726333'), 56726333)
assert.equal(videoHelpers.contentRangeTotal('bytes 0-99/12345'), 12345)
assert.equal(videoHelpers.contentRangeTotal('bytes */56726333'), 56726333)
assert.equal(videoHelpers.contentRangeTotal('bytes 0-99/*'), 0, 'unknown total is not a byte count')
assert.equal(videoHelpers.contentRangeTotal('bytes 100-99/12345'), 0, 'backwards range is rejected')
assert.equal(videoHelpers.contentRangeTotal(''), 0)
assert.equal(videoHelpers.contentRangeTotal(null), 0)
assert.equal(
  videoHelpers.desktopLoopbackOrigin({ streamBaseUrl: 'http://127.0.0.1:43188' }),
  'http://127.0.0.1:43188',
  'Desktop loopback origin is accepted for the signed direct media URL',
)
assert.equal(videoHelpers.desktopLoopbackOrigin({ streamBaseUrl: 'http://localhost:43188' }), 'http://localhost:43188')
assert.equal(videoHelpers.desktopLoopbackOrigin({ streamBaseUrl: 'https://127.0.0.1:43188' }), 'https://127.0.0.1:43188')
assert.equal(videoHelpers.desktopLoopbackOrigin({ streamBaseUrl: 'http://192.168.1.10:43188' }), '', 'non-loopback base is rejected')
assert.equal(videoHelpers.desktopLoopbackOrigin({ streamBaseUrl: 'http://evil.example:43188' }), '', 'external host is rejected')
assert.equal(videoHelpers.desktopLoopbackOrigin({ streamBaseUrl: 'file:///C:/video' }), '', 'non-http base is rejected')
assert.equal(videoHelpers.desktopLoopbackOrigin(null), '')
const directTicketPath = '/zhiku/video-direct?noteId=note_stream_01&v=x&e=123&s=abc'
assert.equal(
  videoHelpers.videoDirectUrl(directTicketPath, 'http://127.0.0.1:43188'),
  'http://127.0.0.1:43188/zhiku/video-direct?noteId=note_stream_01&v=x&e=123&s=abc',
  'signed ticket path becomes an absolute loopback media URL',
)
assert.equal(
  videoHelpers.videoDirectUrl(directTicketPath, { streamBaseUrl: 'http://127.0.0.1:43188' }),
  'http://127.0.0.1:43188/zhiku/video-direct?noteId=note_stream_01&v=x&e=123&s=abc',
)
assert.equal(videoHelpers.videoDirectUrl('/zhiku/video?noteId=x', 'http://127.0.0.1:43188'), '', 'only the direct path is accepted')
assert.equal(videoHelpers.videoDirectUrl('https://evil.example/zhiku/video-direct?x', 'http://127.0.0.1:43188'), '')
assert.equal(videoHelpers.videoDirectUrl(directTicketPath, 'http://evil.example:43188'), '', 'base must be loopback')
assert.equal(videoHelpers.videoDirectUrl(directTicketPath, ''), '')
assert.equal(videoHelpers.videoVersionOf({ snapshot: { capturedAt: 'cap', hash: 'sha256:x' } }), 'cap', 'capturedAt pins the capture')
assert.equal(videoHelpers.videoVersionOf({ snapshot: { capturedAt: '', hash: 'sha256:x' } }), 'sha256:x', 'hash is the fallback version')
assert.equal(videoHelpers.videoVersionOf({}), '')
assert.equal(videoHelpers.videoErrorText({ code: 3 }, t), t('pbiVideoErrDecode'))
assert.equal(videoHelpers.videoErrorText({ code: 4 }, t), t('pbiVideoErrUnavailable'))
assert.equal(videoHelpers.videoErrorText(null, t), '')
for (const slow of ['sync_favorites', 'favorite_duplicates', 'organize_favorites', 'run_watch_now', 'refresh_snapshot', 'rollback_account_batch', 'write_action']) {
  assert.equal(clientModule.__test.apiTimeoutFor(slow), 600000, slow + ' must use the long-running timeout')
}

sandbox.fetch = async (url, init) => {
  calls.push({ url, init })
  return {
    ok: true,
    status: 200,
    async json() {
      return { ok: true, data: { note } }
    }
  }
}
  const beforeOrderedCalls = calls.length
  await api('get_note', { id: note.id })
  await api('refresh', {})
  await api('set_gate', { gate: 'accountWrites', value: true })
  await api('kb_search', { query: '糍粑辣椒' })
  const orderedActions = calls.slice(beforeOrderedCalls).map((c) => JSON.parse(c.init.body)).filter((body) => body.action !== 'bootstrap')
  assert.deepEqual(orderedActions, [
    { action: 'get_note', payload: { id: note.id } },
    { action: 'refresh', payload: {} },
    { action: 'set_gate', payload: { gate: 'accountWrites', value: true } },
    { action: 'kb_search', payload: { query: '糍粑辣椒' } }
  ], 'sequential api calls keep their order regardless of the background workspace title sync bootstrap')
sandbox.fetch = async () => ({
  ok: false,
  status: 404,
  async json() {
    return { ok: false, error: { code: 'NOT_FOUND', message: 'note missing' } }
  }
})
await assert.rejects(() => api('get_note', { id: 'x' }), (error) => error.code === 'NOT_FOUND')

sandbox.fetch = async () => {
  throw new TypeError('offline')
}
await assert.rejects(() => api('bootstrap', {}), (error) => error.code === 'NETWORK')

// ---------------------------------------------------------------------------
// render every pane with fixture data
// ---------------------------------------------------------------------------
const bootReady = { status: 'ready', data: bootstrap, error: null }
const noteReady = { status: 'ready', note: normalized, error: null }

const library = render(C.LibraryPane, {
  t,
  boot: bootReady,
  notes: summaries.map((summary) => H.normalizeSummary(summary)),
  layout,
  onSelectTab() {},
  onSelectFilter() {},
  onOpenNote() {},
  onRefresh() {},
  onOpenPalette() {}
})
for (const needle of ['总览', '笔记', '订阅', '任务', '辣子鸡', '待核', '账号写操作已关闭']) {
  assert.ok(library.text.includes(needle), 'library missing: ' + needle)
}
auditButtons(library.buttons, 'library')
assert.ok(!library.text.includes('LIBRARY / 01'), 'the pane tab already names the library, so the eyebrow is gone')

// narrow drawer: same library content without a second rail/navigation
const drawerLibrary = expand(ReactFake.createElement(C.LibraryPane, {
  t,
  boot: bootReady,
  notes: summaries.map((summary) => H.normalizeSummary(summary)),
  layout,
  narrow: true,
  drawer: true,
  onSelectTab() {},
  onSelectFilter() {},
  onOpenNote() {},
  onRefresh() {},
  onOpenPalette() {}
}))
assert.equal(findElements(drawerLibrary, (el) => el.props && el.props.className === 'bn-rail').length, 0, 'the drawer must not repeat the library rail')
assert.equal(findElements(drawerLibrary, (el) => el.props && el.props.className === 'bn-lib').length, 1, 'the drawer must keep the real library list')
const narrowLibrary = expand(ReactFake.createElement(C.LibraryPane, {
  t,
  boot: bootReady,
  notes: summaries.map((summary) => H.normalizeSummary(summary)),
  layout,
  narrow: true,
  onSelectTab() {},
  onSelectFilter() {},
  onOpenNote() {},
  onRefresh() {},
  onOpenPalette() {}
}))
assert.equal(
  findElements(narrowLibrary, (el) => el.type === 'nav' && el.props.className === 'bn-rail')[0].props['aria-label'],
  '打开笔记库',
  'a narrow rail must announce that it opens the library'
)

const pendingOnly = render(C.NotesTab, {
  t,
  notes: summaries.map((summary) => H.normalizeSummary(summary)),
  boot: bootReady,
  layout: Object.assign({}, layout, { filter: 'pending' }),
  stats: { pending: 2, divergence: 1, anchors: 3 },
  onOpenNote() {},
  onSelectFilter() {}
})
assert.ok(pendingOnly.text.includes('辣子鸡：复炸'))
assert.ok(!pendingOnly.text.includes('红油：香料下锅顺序'), 'pending filter must exclude notes with no pending items')
auditButtons(pendingOnly.buttons, 'library pending filter')

// collection notes tab: loading / error / missing / empty are distinct states
const collectionLayout = Object.assign({}, layout, { collectionId: 'fav_1' })
const collectionProps = {
  t,
  notes: [],
  boot: bootReady,
  layout: collectionLayout,
  stats: { pending: 0, divergence: 0, anchors: 0 },
  collectionName: '厨房',
  onOpenNote() {},
  onSelectFilter() {},
  onSelectCollection() {},
  onRetryCollection() {},
  onSyncCollection() {}
}

const collectionLoading = render(C.NotesTab, Object.assign({}, collectionProps, {
  collectionStatus: 'loading',
  collectionDetail: null
}))
assert.ok(collectionLoading.text.includes('正在读取收藏夹'), 'a loading collection shows a collection skeleton label')
assert.ok(!collectionLoading.text.includes('辣子鸡'), 'a loading collection must not list notes')
auditButtons(collectionLoading.buttons, 'collection loading')

const collectionError = render(C.NotesTab, Object.assign({}, collectionProps, {
  collectionStatus: 'error',
  collectionDetail: null
}))
assert.ok(collectionError.text.includes('收藏夹读取失败'), 'a failed collection offers a retry state')
assert.ok(collectionError.text.includes('重试'))
assert.ok(!collectionError.text.includes('辣子鸡'), 'a failed collection must not list notes')
auditButtons(collectionError.buttons, 'collection error')

const collectionMissing = render(C.NotesTab, Object.assign({}, collectionProps, {
  collectionStatus: 'missing',
  collectionDetail: null
}))
assert.ok(collectionMissing.text.includes('收藏夹不存在或尚未同步'))
assert.ok(collectionMissing.text.includes('查看全部笔记'))
auditButtons(collectionMissing.buttons, 'collection missing')

const collectionSelections = []
const collectionEmpty = render(C.NotesTab, Object.assign({}, collectionProps, {
  collectionStatus: 'ready',
  collectionDetail: { entries: [{ bvid: 'BV1' }, { bvid: 'BV2' }] },
  onSelectCollection: (id) => collectionSelections.push(id),
  onSyncCollection: () => collectionSelections.push('sync')
}))
assert.ok(collectionEmpty.text.includes('此收藏夹还没有笔记'), 'an empty ready collection is named honestly')
assert.ok(collectionEmpty.text.includes('厨房'), 'the empty state names the collection')
assert.ok(collectionEmpty.text.includes('已收录 2 条视频'), 'the empty state reports the collected entry count')
assert.ok(collectionEmpty.text.includes('查看全部笔记'))
assert.ok(collectionEmpty.text.includes('同步收藏夹'))
auditButtons(collectionEmpty.buttons, 'collection empty')
const viewAllButton = collectionEmpty.buttons.find((button) => button.label === '查看全部笔记')
assert.ok(viewAllButton, 'the empty collection offers "view all notes"')
viewAllButton.onClick()
const syncButton = collectionEmpty.buttons.find((button) => button.label === '同步收藏夹')
syncButton.onClick()
assert.deepEqual(collectionSelections, [null, 'sync'], 'empty collection actions clear the scope and start a sync')

const libraryError = render(C.LibraryPane, {
  t,
  boot: { status: 'error', data: null, error: { code: 'NETWORK', message: 'offline' } },
  notes: [],
  layout,
  onSelectTab() {},
  onSelectFilter() {},
  onOpenNote() {},
  onRefresh() {},
  onOpenPalette() {}
})
assert.ok(libraryError.text.includes('暂时读不到笔记库'))
auditButtons(libraryError.buttons, 'library error')

const readingProps = {
  t,
  note: normalized,
  noteState: noteReady,
  layout,
  activeAnchor: normalized.anchors[1],
  onSelectClaim() {},
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onReload() {},
  notify() {}
}
const reading = render(C.ReadingView, readingProps)
for (const needle of ['辣子鸡：复炸', '演示', '结论', '糍粑辣椒决定香气厚度', '待核', '分歧', '鸡肉要不要先焯水', '原片时间点']) {
  assert.ok(reading.text.includes(needle), 'reading missing: ' + needle)
}
assert.ok(reading.text.indexOf('辣子鸡：复炸') < reading.text.indexOf('演示'), 'the note title must come before the demo marker')
assert.ok(!reading.text.includes('本条笔记使用示例数据'), 'the demo note is marked once in the header, not with a second sentence')
// The quality gate sits behind a disclosure at the foot of the note; the paper
// itself stays free of implementation checks.
const readingPaper = expand(ReactFake.createElement(C.ReadingView, readingProps))
const readingQuality = findElements(readingPaper, (el) => el.type === 'details' && el.props.className === 'bn-quality-details')
assert.equal(readingQuality.length, 1, 'the note ends with one quality disclosure')
assert.ok(renderNode(readingQuality[0]).text.includes('正文纯净校验通过'), 'the disclosure still carries the four checks')
assert.equal(readingQuality[0].props.open, undefined, 'the disclosure starts closed, so the paper reads clean')
auditButtons(reading.buttons, 'reading')


// Evidence-first notes: a closing summary and compact source traces. The primary
// source (original human subtitles) is named inline and linked directly; all
// other evidence (official/third-party pages, comments) stays inside a native
// details card with its original URL and verbatim quote.
const traceRaw = plain(note)
traceRaw.id = 'note_source_trace_01'
traceRaw.demo = false
traceRaw.title = '水煮蛋：火候、时间与多信源对照'
traceRaw.templateId = 'recipe'
traceRaw.templateVersion = 'sha256:trace-test'
traceRaw.claims = [
  { id: 'claim_1', text: '先把水烧开再下鸡蛋，鸡蛋先洗净。', cite: [1], anchors: ['anchor_1'], references: ['ref_1'], unresolved: false, pendingReason: null },
  { id: 'claim_2', text: '水开后转中小火煮约七分钟，这是原片演示的做法。', cite: [2], anchors: ['anchor_2'], references: ['ref_1', 'ref_2'], unresolved: false, pendingReason: null },
  { id: 'claim_3', text: '油温足够高再下锅，表皮一变脆就起锅。', cite: [], anchors: [], references: ['ref_2'], unresolved: false, pendingReason: null }
]
traceRaw.anchors[0].provenance = 'human'
traceRaw.anchors[0].sourceUrl = 'https://www.bilibili.com/video/BV1xx411c7mD?t=42'
traceRaw.anchors[1].provenance = 'human'
traceRaw.anchors[1].quote = '水烧开后下鸡蛋，转中小火煮约七分钟。'
traceRaw.anchors[1].sourceUrl = 'https://www.bilibili.com/video/BV1xx411c7mD?t=133'
traceRaw.references = [
  { id: 'ref_1', kind: 'comment', title: '', quote: '水开后煮八分钟更好剥壳。', sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD#reply-9', sourceLevel: 'community', provenance: 'unknown' },
  { id: 'ref_2', kind: 'external', title: '鸡蛋全熟时间指南', quote: '全熟水煮蛋通常需要十至十二分钟。', sourceUrl: 'https://example.org/egg-guide', sourceLevel: 'third_party', provenance: 'ai' }
]
traceRaw.templateData = {
  outcome: '水开后再下蛋，以原片演示的时间为主，同时保留其他来源的差异。',
  ingredients: [{ category: '主料', name: '鸡蛋', amount: '两个', prep: '洗净', claimId: 'claim_1' }],
  params: [{ label: '水煮时间', value: '原片演示约七分钟；外部资料给出十至十二分钟' }],
  steps: [
    { n: 1, title: '烧开水', text: '先把水烧至沸腾，再把洗净的鸡蛋下锅。', detail: '水开后再下蛋，原片里这一步最要紧。', claimId: 'claim_1' },
    { n: 2, title: '控制时间', text: '水开后转中小火煮约七分钟。', detail: '评论区有人说八分钟更好剥壳；外部资料给出的全熟时间更久，差异保留，不取折中值。', claimId: 'claim_2' },
    { n: 3, title: '看准时机', text: '油温足够高再下锅，表皮一变脆就起锅。', detail: '这里只示范外部来源作为主来源时的显示。', claimId: 'claim_3' }
  ],
  summary: '整道做法的关键，是先等水开再下蛋，并以原片演示的七分钟为主；评论区的八分钟与外部资料的十至十二分钟属于不同来源，各自的原文与链接都收在对应步骤的来源卡里。',
  cautions: [{ kind: 'pending', title: '外部时间与原片不一致', reason: '蛋的大小和起点水温都会影响时间。', claimId: 'claim_2' }],
  practice: { todo: [] }
}
const traceNote = H.normalizeNote(traceRaw)
assert.ok(traceNote.templateData, 'normalization keeps templateData')
const traceModel = H.buildTemplateModel(traceNote)
assert.equal(traceModel.blocks.some((b) => b.id === 'summary' && b.text.includes('先等水开再下蛋')), true, 'recipe summary is rendered as a closing block')
assert.equal(typeof C.ReadPaper, 'function', 'ReadPaper is exported for reading-pane regression tests')
const traceTree = expand(ReactFake.createElement(C.ReadPaper, Object.assign({}, readingProps, { note: traceNote, model: traceModel, activeAnchor: traceNote.anchors[1], ui: { marginOpen: false, receiptOpen: false, activeClaimId: null, activeAnchorId: traceNote.anchors[1].id } })))
const traceRendered = renderNode(traceTree)
assert.ok(traceRendered.text.includes('收束总结'), 'closing summary label is visible')
assert.ok(traceRendered.text.includes('各自的原文与链接都收在对应步骤的来源卡里'), 'closing summary text is rendered')
assert.ok(traceRendered.text.includes('主来源：原片 00:42'), 'first step names the original source and time inline')
assert.ok(traceRendered.text.includes('主来源：原片 02:13'), 'second step names the original source and time inline')
assert.ok(traceRendered.text.includes('主来源：鸡蛋全熟时间指南'), 'an external-only step names that page as primary')
const traceDetails = findElements(traceTree, (el) => el.type === 'details' && hasClass(el, 'bn-rd-src-more'))
assert.equal(traceDetails.length, 4, 'each sourced step and the sourced closing caution gets one expandable source card')
const secondCardIds = findElements(traceDetails[1], (el) => el && el.props && el.props['data-source-id']).map((el) => el.props['data-source-id'])
assert.deepEqual(plain(secondCardIds), ['anchor_2', 'ref_2', 'ref_1'], 'source card orders original video first, then third-party page, then comment')
const secondCardText = renderNode(traceDetails[1]).text
assert.ok(secondCardText.includes('主来源 · 原片'), 'the card marks the primary source role')
assert.ok(secondCardText.includes('水烧开后下鸡蛋，转中小火煮约七分钟。'), 'the card keeps the original verbatim quote')
assert.ok(secondCardText.includes('鸡蛋全熟时间指南'), 'the external card names the actual webpage, not just “网络资料”')
assert.ok(secondCardText.includes('https://example.org/egg-guide'), 'the external card shows its original URL as link text')
assert.ok(secondCardText.includes('模型检索报告'), 'model-reported web evidence is labelled honestly')
assert.ok(secondCardText.includes('水开后煮八分钟更好剥壳。'), 'comment evidence is included in the card')
assert.ok(secondCardText.includes('https://www.bilibili.com/video/BV1xx411c7mD#reply-9'), 'comment evidence carries its original link')
const primaryLinks = findElements(traceTree, (el) => el.type === 'a' && el.props && el.props['data-source-primary'])
assert.equal(primaryLinks.length, 4, 'every sourced step and caution exposes a direct primary-source hyperlink')
assert.equal(primaryLinks[0].props.href, 'https://www.bilibili.com/video/BV1xx411c7mD?t=42')
assert.equal(primaryLinks[1].props.href, 'https://www.bilibili.com/video/BV1xx411c7mD?t=133')
assert.equal(primaryLinks[2].props.href, 'https://example.org/egg-guide')
assert.equal(primaryLinks[3].props.href, 'https://www.bilibili.com/video/BV1xx411c7mD?t=133', 'the closing caution keeps the same original primary-source link')
assert.equal(primaryLinks.some((el) => el.props.target === '_blank' && el.props.rel === 'noopener noreferrer'), true, 'external source links open safely in a new tab')
assert.ok(traceRendered.text.includes('待核原因：蛋的大小和起点水温都会影响时间。'), 'a human-written pending explanation is shown verbatim instead of collapsed into generic copy')
assert.ok(traceRendered.text.includes('外部时间与原片不一致'), 'the closing caution title is visible')
assert.equal(findElements(traceTree, (el) => el.type === 'details' && hasClass(el, 'bn-rd-src-more') && el.props.open === true).length, 0, 'source cards start collapsed and do not disturb reading')
assert.equal(traceNote.claims.find((claim) => claim.id === 'claim_2').references.length, 2, 'normalization keeps every linked reference id')

// ---------------------------------------------------------------------------
// the player keeps one play control and one missing-anchor statement
// ---------------------------------------------------------------------------
const miniPlayer = expand(ReactFake.createElement(C.MiniPlayer, {
  t,
  note: normalized,
  activeAnchor: normalized.anchors[1],
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onOpenPending() {}
}))
const playerButtons = findElements(miniPlayer, (el) => el.type === 'button')
assert.equal(playerButtons.length, 3, 'the player keeps prev / play / next')
assert.equal(playerButtons.filter((el) => String(el.props.className).includes('bn-mp-main')).length, 1, 'exactly one play control')
assert.equal(findElements(miniPlayer, (el) => String(el.props.className).includes('bn-mp-primary')).length, 0, 'the duplicate "play this segment" button is gone')
assert.ok(!renderNode(miniPlayer).text.includes('播放这一段'), 'the player no longer repeats the play label')

const noAnchorPlayer = expand(ReactFake.createElement(C.MiniPlayer, {
  t,
  note: normalized,
  activeAnchor: null,
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onOpenPending() {}
}))
const noAnchorButtons = findElements(noAnchorPlayer, (el) => el.type === 'button')
const stepButtons = noAnchorButtons.filter((el) => String(el.props.className).includes('bn-mp-btn') && !String(el.props.className).includes('bn-mp-main'))
assert.equal(stepButtons.length, 2)
for (const button of stepButtons) assert.equal(button.props.disabled, false, 'anchor stepping still walks the note without a current anchor')
assert.equal(noAnchorButtons.find((el) => String(el.props.className).includes('bn-mp-main')).props.disabled, true, 'the disabled play key never fires a duplicate toast')
const noAnchorText = renderNode(noAnchorPlayer).text
assert.equal(noAnchorText.split('没有可回放的原片时间点').length - 1, 1, 'the missing-anchor note is stated exactly once')
assert.ok(noAnchorText.includes('--:--'), 'the progress label shows an empty timecode instead of a second sentence')

const pendingPicks = []
const pendingPlayer = render(C.MiniPlayer, {
  t,
  note: normalized,
  activeAnchor: null,
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onOpenPending: () => pendingPicks.push('pending')
})
const pendingButton = pendingPlayer.buttons.find((button) => button.label === '查看待核原因')
assert.ok(pendingButton, 'a claim without an anchor offers the pending reason')
pendingButton.onClick()
assert.deepEqual(pendingPicks, ['pending'])
// Without a jump target the crimson rank stays decorative text, not a button.
assert.ok(!reading.buttons.some((button) => /^\d$/.test(button.label)), 'citations must not become buttons when no jump handler is wired')

// ---------------------------------------------------------------------------
// citations: real buttons that jump to the exact anchor
// ---------------------------------------------------------------------------
const plainCite = expand(ReactFake.createElement(C.RenderText, { text: '先复炸，再复炸一次。[3]', t, note: normalized }))
assert.equal(findElements(plainCite, (node) => node.type === 'button' && node.props.className === 'bn-cite').length, 0, 'a citation without onCitation stays a sup')
assert.equal(findElements(plainCite, (node) => node.type === 'sup' && node.props.className === 'bn-cite').length, 1, 'the decorative citation keeps the bn-cite sup')

const jumped = []
const liveCite = expand(ReactFake.createElement(C.RenderText, {
  text: '先复炸，再复炸一次。[1][3]',
  t,
  note: normalized,
  onCitation: (anchorId) => jumped.push(anchorId)
}))
const citeButtons = findElements(liveCite, (node) => node.type === 'button' && node.props.className === 'bn-cite')
assert.equal(citeButtons.length, 2, 'each resolved citation becomes a button')
assert.equal(citeButtons[0].props.type, 'button')
assert.equal(citeButtons[0].props['aria-label'], '跳转到引注 1', 'the citation button names its own rank')
let stopped = 0
citeButtons[0].props.onClick({ stopPropagation() { stopped += 1 } })
citeButtons[1].props.onClick({ stopPropagation() { stopped += 1 } })
assert.deepEqual(jumped, ['anchor_1', 'anchor_3'], 'each citation jumps to the anchor it cites')
assert.equal(stopped, 2, 'a citation click must not bubble into claim selection')

const unresolvedCite = expand(ReactFake.createElement(C.RenderText, {
  text: '只有备注。[9]',
  t,
  note: normalized,
  onCitation: () => jumped.push('unexpected')
}))
assert.equal(findElements(unresolvedCite, (node) => node.type === 'button').length, 0, 'a citation with no anchor must not become a dead button')

assert.equal(H.resolveCitation(normalized, 1).id, 'anchor_1', 'citationIndex resolves first')
assert.equal(H.resolveCitation({ anchors: [{ id: 'anchor_7' }], citationIndex: {} }, 7).id, 'anchor_7', 'anchor_N is the second fallback')
assert.equal(H.resolveCitation({ anchors: [{ id: 'a1' }, { id: 'a2' }], citationIndex: {} }, 2).id, 'a2', 'the ordinal fallback picks the same rank')
assert.equal(H.resolveCitation({ anchors: [], citationIndex: {} }, 4), null, 'an unknown citation resolves to nothing')
assert.equal(H.resolveCitation(null, 1), null, 'a missing note resolves to nothing')

const anchorJumps = []
const readingJump = render(C.ReadingView, Object.assign({}, readingProps, {
  onSelectAnchor: (anchorId) => anchorJumps.push(anchorId)
}))
const citeOne = readingJump.buttons.find((button) => button.label === '1')
assert.ok(citeOne, 'claim rows expose citation buttons in the reading pane')
citeOne.onClick()
assert.deepEqual(anchorJumps, ['anchor_1'], 'the claim citation jumps to its own anchor, not just the claim')
// The claim number is the keyboard entry for selecting a whole claim.
const claimNums = readingJump.buttons.filter((button) => button.label === '01')
assert.equal(claimNums.length, 1, 'each claim keeps one number button')

const readingError = render(C.ReadingView, {
  t,
  note: null,
  noteState: { status: 'error', note: null, error: { code: 'HTTP_500', message: 'boom' } },
  layout,
  activeAnchor: null,
  onSelectClaim() {},
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onReload() {},
  notify() {}
})
assert.ok(readingError.text.includes('笔记读取失败'))
auditButtons(readingError.buttons, 'reading error')

// When the library itself failed, the reading pane reports that failure
// instead of inviting the reader to pick or generate a note.
const readingNoData = render(C.ReadingView, {
  t,
  note: null,
  noteState: { status: 'idle', note: null, error: null },
  dataError: { code: 'NO_RESPONSE', message: 'offline' },
  layout,
  activeAnchor: null,
  onSelectClaim() {},
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onReload() {},
  onRetryData() {},
  notify() {}
})
assert.ok(readingNoData.text.includes('暂时读不到笔记库'), 'a data failure is not reported as an empty selection')
assert.ok(!readingNoData.text.includes('还没有选中笔记'), 'a data failure does not invite the reader to pick a note')
auditButtons(readingNoData.buttons, 'reading without data')

// a note without claims still has an honest body fallback and a disabled player
const bareNote = H.normalizeNote({
  id: 'note_bare',
  title: '只有正文的笔记',
  template: 'generic',
  body: '这是一段没有任何结构化结论的正文。',
  source: null,
  claims: [],
  anchors: [],
  divergence: [],
  pending: [],
  sources: [],
  citationIndex: {},
  quality: null
})
const bareReading = render(C.ReadingView, {
  t,
  note: bareNote,
  noteState: { status: 'ready', note: bareNote, error: null },
  layout: Object.assign({}, layout, { selectedClaimId: null, selectedAnchorId: null }),
  activeAnchor: null,
  onSelectClaim() {},
  onOpenReplay() {},
  onPrevAnchor() {},
  onNextAnchor() {},
  onReload() {},
  notify() {}
})
assert.ok(bareReading.text.includes('只有正文的笔记'))
assert.ok(bareReading.text.includes('正文'))
auditButtons(bareReading.buttons, 'bare reading')

const replay = render(C.ReplayDrawer, {
  t,
  note: normalized,
  anchor: normalized.anchors[1],
  claim: normalized.claims[1],
  onClose() {},
  onPrev() {},
  onNext() {},
  hasPrev: true,
  hasNext: true
})
for (const needle of ['原片画面未接入', '干辣椒先煮十分钟', '同一秒证据', '字幕', '弹幕', '评论', '示意回放']) {
  assert.ok(replay.text.includes(needle), 'replay missing: ' + needle)
}
assert.ok(!replay.text.includes('REPLAY'), 'the replay header no longer spends a second decorative English word')
auditButtons(replay.buttons, 'replay')

const contextProps = {
  t,
  note: normalized,
  noteState: noteReady,
  layout,
  selectedClaim: normalized.claims[1],
  activeAnchor: normalized.anchors[1],
  onSelectClaim() {},
  onSelectAnchor() {},
  onOpenReplay() {},
  onFocusNative: () => ({ ok: true }),
  onReload() {},
  notify() {}
}
const evidence = render(C.ContextPane, contextProps)
for (const needle of ['时间码', '逐字引用', '字幕', '弹幕', '评论', '来源层级', '原片', '第三方长文', '社区讨论', '追问这条结论']) {
  assert.ok(evidence.text.includes(needle), 'context evidence missing: ' + needle)
}
auditButtons(evidence.buttons, 'context evidence')

// one entry per action: the eyebrow, the second pending button, and the
// implementation note are gone, and reading is not offered while reading.
assert.ok(!evidence.text.includes('页边证据'), 'the pane tab already names the area, so the eyebrow is gone')
assert.ok(!evidence.text.includes('四处投影'), 'the projection checklist belongs in the note view, not the main flow')
assert.ok(!evidence.text.includes('查看下一处待核 · 2'), 'the duplicate pending row outside the card is gone')
const pendingContext = render(C.ContextPane, Object.assign({}, contextProps, {
  selectedClaim: normalized.claims[3],
  activeAnchor: normalized.anchors[1]
}))
assert.equal(pendingContext.text.split('查看下一处待核').length - 1, 1, 'the pending action appears once, inside the pending card')
assert.ok(!evidence.text.includes('阅读视图'), 'the read view is not offered while the reading pane is already showing')

const noAnchorContext = render(C.ContextPane, Object.assign({}, contextProps, {
  selectedClaim: normalized.claims[4],
  activeAnchor: null
}))
assert.equal(noAnchorContext.text.split('该结论没有可定位的原片时间点').length - 1, 1, 'the missing anchor is explained in one place')
assert.ok(noAnchorContext.text.includes('查看全部待核'), 'a claim without an anchor points at the pending queue')

// top bar: the global "next pending" action only fills an invisible gap
assert.equal(typeof H.topPendingVisible, 'function', 'topPendingVisible must be exported for regression tests')
const pendingState = {
  nextPending: 'claim_5',
  overlay: true,
  visible: ['library', 'reading', 'context'],
  maximized: null
}
assert.equal(H.topPendingVisible(pendingState), false, 'a visible context pane already owns the action')
assert.equal(H.topPendingVisible(Object.assign({}, pendingState, { visible: ['library', 'reading'] })), true, 'a hidden context pane restores the top action')
assert.equal(H.topPendingVisible(Object.assign({}, pendingState, { maximized: 'reading' })), true, 'a maximized reading pane restores it')
assert.equal(H.topPendingVisible(Object.assign({}, pendingState, { replayOpen: true })), true, 'replay covers the pending card, so the top action returns')
assert.equal(H.topPendingVisible(Object.assign({}, pendingState, { maximized: 'context' })), false, 'a maximized context pane still owns the action')
assert.equal(H.topPendingVisible(Object.assign({}, pendingState, { overlay: false })), true, 'the in-workbench layout keeps the global action')
assert.equal(H.topPendingVisible(Object.assign({}, pendingState, { nextPending: null })), false)
assert.equal(H.topPendingVisible(), false, 'a missing state must not render the button')

// ---------------------------------------------------------------------------
// "ask about this claim": draft hand-off, or an honest disabled state
// ---------------------------------------------------------------------------
const unsupportedAsk = findElements(
  expand(ReactFake.createElement(C.ContextPane, Object.assign({}, contextProps, { canAskNative: false }))),
  (node) => node.type === 'button' && node.props.title === '当前宿主不支持把结论填入输入框'
)
assert.equal(unsupportedAsk.length, 1, 'without a host composer the ask action says why it is unavailable')
assert.equal(unsupportedAsk[0].props.disabled, true, 'the ask action is disabled, not a failure toast')

const handedOff = []
const supportedAsk = render(C.ContextPane, Object.assign({}, contextProps, {
  canAskNative: true,
  onFocusNative: (payload) => handedOff.push(payload)
}))
const askButton = supportedAsk.buttons.find((button) => button.label.includes('追问这条结论'))
assert.ok(askButton, 'the ask action is rendered')
assert.equal(askButton.disabled, false, 'a host composer enables the ask action')
askButton.onClick()
assert.equal(handedOff.length, 1, 'one click hands one draft over')
const draft = handedOff[0] && handedOff[0].text
assert.equal(typeof draft, 'string')
for (const needle of ['辣子鸡：复炸', '糍粑辣椒决定香气厚度', '[2]', '02:13', '干辣椒先煮十分钟']) {
  assert.ok(draft.includes(needle), 'the draft must carry: ' + needle)
}

const native = render(C.NativePane, { t, onFocusNative() {} })
for (const needle of ['HOST SURFACE', 'DSH 原生对话', '插件不复制输入框', '聚焦原生对话', '宿主接入边界']) {
  assert.ok(native.text.includes(needle), 'native missing: ' + needle)
}
auditButtons(native.buttons, 'native')

const palette = render(C.CommandPalette, {
  t,
  api: async () => ({ hits: [] }),
  notes: summaries.map((summary) => H.normalizeSummary(summary)),
  onClose() {},
  onOpenNote() {},
  onFocusPane() {},
  onRefresh() {},
  onResetLayout() {}
})
for (const needle of ['命令面板', '聚焦笔记库', '辣子鸡', 'Enter 执行']) {
  assert.ok(palette.text.includes(needle), 'palette missing: ' + needle)
}
assert.ok(palette.text.includes('范围：全部笔记 · 操作与知识库'), 'the palette must state that its scope is global')
auditButtons(palette.buttons, 'palette')

const settings = render(C.GateSettings, { t, api: async () => ({ gates: bootstrap.gates }) })
assert.ok(settings.text.includes('知库设置'))
auditButtons(settings.buttons, 'settings loading')

const locationSettings = render(C.WorkspaceLocationSettings, {
  t,
  api: async () => ({}),
  workspace: { path: 'C:\\ws\\知库', dataParent: 'C:\\ws', dataDirName: '知库', title: '知库' }
})
for (const needle of ['知库文件夹', 'C:\\ws\\知库', '保存并迁移']) {
  assert.ok(locationSettings.text.includes(needle), 'workspace settings missing: ' + needle)
}
auditButtons(locationSettings.buttons, 'workspace settings')

const menuProps = {
  t,
  layout,
  structure: structureText,
  menuRef: { current: null },
  onRowAction() {},
  onShowAll() {},
  onReset() {},
  onPreset() {},
  onClose() {}
}
const menu = render(C.LayoutMenu, menuProps)
for (const needle of ['分页布局', '笔记库', '正文', '上下文', '原生对话', '全部显示', '重置为默认布局', '工作室']) {
  assert.ok(menu.text.includes(needle), 'layout menu missing: ' + needle)
}
assert.ok(!menu.text.includes('结构'), 'the layout menu no longer repeats the pane list as a structure line')
assert.ok(menu.buttons.some((button) => button.label === '工作室'), 'layout menu must expose the studio preset')
auditButtons(menu.buttons, 'layout menu')
// Every preset keeps its text label and gains a small CSS thumbnail that
// sketches the arrangement, so the seven buttons are readable at a glance.
const presetButtons = findElements(C.LayoutMenu(menuProps), (el) => el.type === 'button' && el.props.className === 'bn-layout-preset')
assert.equal(presetButtons.length, 7, 'the layout menu keeps exactly seven presets')
const presetThumbs = presetButtons.map((button) => findElements(button, (el) => el.props.className === 'bn-preset-thumb')[0])
assert.deepEqual(
  plain(presetThumbs.map((thumb) => thumb && thumb.props['data-preset'])),
  ['desk', 'read', 'evidence', 'focus', 'top', 'grid', 'studio'],
  'each preset thumbnail names its preset'
)
for (const thumb of presetThumbs) {
  assert.ok(thumb, 'every preset button starts with a thumbnail')
  assert.equal(thumb.props['aria-hidden'], 'true', 'the thumbnail is decorative')
  assert.ok(thumb.children.length > 0, 'the thumbnail is drawn from CSS blocks')
}

// pane header tabs: switchable, closable, and labelled with the hosted view
const tabsPane = render(C.Pane, {
  t,
  id: 'reading',
  title: '正文',
  view: 'context',
  tabs: [
    { id: 'reading', label: '正文', active: false, closable: true },
    { id: 'context', label: '上下文', active: true, closable: true }
  ],
  viewTabs: [],
  isMin: false,
  isMax: false,
  onHeadPointerDown() {},
  onHeadPointerMove() {},
  onHeadPointerUp() {},
  onHeadPointerCancel() {},
  onTabSelect() {},
  onTabClose() {},
  onTabPointerDown() {},
  onToggleMin() {},
  onRestoreMin() {},
  onToggleMax() {},
  onHide() {}
})
assert.ok(tabsPane.text.includes('正文') && tabsPane.text.includes('上下文'))
assert.ok(tabsPane.buttons.some((button) => button.className.includes('bn-pane-tab-x')), 'a multi-tab pane exposes a close affordance')
auditButtons(tabsPane.buttons, 'pane tabs')

// A pane with a single view names it instead of offering a dead toggle.
const singleViewPane = expand(ReactFake.createElement(C.Pane, {
  t,
  id: 'reading',
  title: '正文',
  view: 'reading',
  tabs: [{ id: 'reading', label: '正文', active: true, closable: false }],
  viewTabs: [{ id: 'note', label: '笔记', active: true }],
  isMin: false,
  isMax: false,
  onHeadPointerDown() {},
  onHeadPointerMove() {},
  onHeadPointerUp() {},
  onHeadPointerCancel() {},
  onTabSelect() {},
  onTabClose() {},
  onTabPointerDown() {},
  onToggleMin() {},
  onRestoreMin() {},
  onToggleMax() {},
  onHide() {}
}))
assert.equal(
  findElements(singleViewPane, (el) => el.type === 'button' && el.props.className === 'bn-view-btn').length,
  0,
  'a one-view pane must not render a button that switches to itself'
)
const staticViewLabel = findElements(singleViewPane, (el) => el.type === 'span' && el.props.className === 'bn-view-label')
assert.equal(staticViewLabel.length, 1, 'the single view keeps its name as a quiet label')
assert.equal(renderNode(staticViewLabel[0]).text, '笔记')

const picker = render(C.PaneViewPicker, {
  t,
  views: ['library', 'reading'],
  hosted: (viewId) => viewId === 'reading',
  onPick() {}
})
assert.ok(picker.text.includes('此窗格还没有视图'))
assert.ok(picker.text.includes('已打开'))
auditButtons(picker.buttons, 'pane picker')

const gutterProps = {
  t,
  orientation: 'col',
  nodeId: 'n1',
  leftIndex: 0,
  rightIndex: 1,
  leftPct: 50,
  rightPct: 50,
  scale: 1,
  nodeRef: { current: new Map() },
  onResize() {}
}
const gutter = C.TreeSplitter(gutterProps)
assert.equal(gutter.props['aria-orientation'], 'horizontal')
assert.ok(gutter.props.className.includes('bn-split-gutter--col'))
assert.ok(C.TreeSplitter(Object.assign({}, gutterProps, { orientation: 'row' })).props.className.includes('bn-split-gutter--row'))

const icon = C.SidebarIcon({ size: 16, active: true })
assert.equal(icon.type, 'svg')
assert.equal(icon.props['data-dsh-panel-entry'], 'zhiku')

const shell = render(C.Workbench, { t, api, focusNative: () => ({ ok: true }) })
for (const needle of ['知库', 'B站笔记', '笔记库', '模板', '设置', '正文', '视频', '证据', '网页存档', '在对话里发链接即可导入', '正在读取笔记']) {
  assert.ok(shell.text.includes(needle), 'workbench missing: ' + needle)
}
assert.ok(!shell.text.includes('上下文'), 'the old context pane label is gone from the paper shell')
assert.ok(!shell.text.includes('宿主 API 已就绪'), 'the ready host-API label is redundant in the top bar')
auditButtons(shell.buttons, 'workbench initial')

// The paper shell is one page router: sidebar + single main area + four-view
// tablist + footer, with the old split tree gone from the workbench render.
const shellTree = expand(ReactFake.createElement(C.Workbench, { t, api, focusNative: () => ({ ok: true }) }))
assert.equal(findElements(shellTree, (el) => el.type === 'aside' && hasClass(el, 'bn-side')).length, 1, 'the paper shell has one left rail')
assert.equal(findElements(shellTree, (el) => el.props.role === 'tablist' && hasClass(el, 'bn-top-seg')).length, 1, 'the top bar carries the four-view tablist')
assert.equal(findElements(shellTree, (el) => hasClass(el, 'bn-seg-btn')).length, 4, '正文 / 视频 / 证据 / 网页存档 are four peer tabs')
assert.equal(findElements(shellTree, (el) => el.type === 'nav' && hasClass(el, 'bn-s-nav')).length, 1, 'the rail nav owns the four pages')
assert.equal(findElements(shellTree, (el) => el.props['data-nav'] && el.type === 'button').length, 7, 'root, source, library, templates, settings, recycle bin and the account/settings card')
assert.equal(findElements(shellTree, (el) => typeof el.props.className === 'string' && el.props.className.indexOf('bn-split') === 0).length, 0, 'the old split tree is no longer rendered')
assert.equal(findElements(shellTree, (el) => hasClass(el, 'bn-foot')).length, 1, 'the footer stays')
assert.equal(findElements(shellTree, (el) => el.type === 'aside' && el.props['aria-label'] === t('pbiNavLabel')).length, 1, 'the left rail is a labelled landmark')
const defaultViewTab = findElements(shellTree, (el) => el.props['data-set-view'] === 'note')[0]
assert.equal(defaultViewTab.props['aria-selected'], 'true', '正文 is the default view')

// A persisted page survives reload: the workbench opens straight on 知识库.
storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb' }))
const kbShell = render(C.Workbench, { t, api, focusNative: () => ({ ok: true }) })
assert.ok(kbShell.text.includes(t('pbiKbLead')), 'a stored page renders that page instead of the note')
assert.ok(kbShell.text.includes(t('kbRegisterTitle')), 'the knowledge base keeps the registration row')
auditButtons(kbShell.buttons, 'workbench on kb page')
storage.delete('bili-notes.ui.v1')

// persisted layout round-trip
storage.set('bili-notes.ui.v1', JSON.stringify({ order: ['native', 'reading', 'context', 'library'], widths: { library: 24 }, hidden: ['context'] }))
const restored = clientModule.__test.helpers.readStoredLayout()
assert.deepEqual(plain(restored.order), ['native', 'reading', 'context', 'library'])
assert.equal(restored.widths.library, 24)
assert.deepEqual(plain(restored.hidden), ['context'])

// Favourite selection drives both sidebars. Only a complete backend snapshot
// may hide folders; an unavailable or partial read must keep the legacy tree.
const visibleIds = clientModule.__test.watchVisibleCollectionIds
assert.equal(visibleIds(null), null, 'no watch service: leave sidebars unfiltered')
assert.equal(visibleIds({}), null, 'no folder rows: leave sidebars unfiltered')
assert.equal(visibleIds({ folders: [] }), null, 'an old host\'s empty list cannot prove everything is unticked')
assert.equal(visibleIds({ selection: { complete: false, folders: [{ sourceId: '1', selected: true }] } }), null, 'partial read fails open')
assert.equal(visibleIds({ selection: { complete: false, folders: [] } }), null, 'partial empty read fails open')
assert.equal(visibleIds({ selection: { complete: true, folders: [] } }).size, 0, 'a complete empty selection hides every favourite')
assert.deepEqual([...visibleIds({ folders: [{ sourceId: '1', selected: true }, { sourceId: '2', selected: false }, { id: 'fav_3', autoNote: false }] })].sort(), ['1'], 'legacy rows filter by selected/autoNote')
assert.equal(visibleIds({ selection: { complete: true, folders: [{ sourceId: '1', selected: false }, { sourceId: '2', selected: false }] } }).size, 0, 'all unticked is a real empty answer')
assert.deepEqual([...visibleIds({ selection: { complete: true, folders: [{ sourceId: '1001', selected: true }, { sourceId: '1002', selected: false }, { id: 'fav_1003', sourceId: '1003', selected: true }] } })].sort(), ['1001', '1003'], 'complete selection keeps only ticked folders')
assert.equal(visibleIds({ selection: { complete: true, folders: [{ sourceId: '1', selected: false }] } }).has('1'), false, 'a ticked-off folder is not visible')


// overlay shell: native conversation lives outside this React tree
const overlaySplit = {
  snapshot: () => ({
    active: true,
    busy: false,
    chatW: 360,
    geom: { left: 0, top: 0, width: 1040, height: 700 }
  }),
  subscribe() { return () => {} },
  close() {},
  setChatW() {}
}
storage.delete('bili-notes.ui.v1')
const overlay = render(C.OverlayShell, { t, api, split: overlaySplit })
for (const needle of ['知库', 'B站笔记', '笔记库', '正文', '视频', '证据', '网页存档', '关闭知库']) {
  assert.ok(overlay.text.includes(needle), 'overlay missing: ' + needle)
}
assert.ok(!overlay.text.includes('宿主接入边界'), 'overlay must not render the old native placeholder')
assert.ok(overlay.text.includes('调整原生对话宽度') === false) // aria-label not text
auditButtons(overlay.buttons, 'overlay workbench')

// The overlay entry must forward the host hand-off into the workbench; without
// it "ask about this claim" could only ever show a failure toast.
const overlayElement = C.OverlayShell({
  t,
  api,
  split: overlaySplit,
  focusNative: overlayInjectedProps.focusNative,
  canAskNative: true
})
const overlayWorkbench = findElements(overlayElement, (el) => el.type === C.Workbench)[0]
assert.ok(overlayWorkbench, 'the overlay renders the workbench')
assert.equal(overlayWorkbench.props.focusNative, overlayInjectedProps.focusNative, 'the overlay forwards focusNative')
assert.equal(overlayWorkbench.props.canAskNative, true, 'the overlay forwards the ask capability')

// The workbench resolves the ask probe per render, so a late host
// registration flips the ask action without a remount; the overlay forwards
// both probes (ask + quote) into the workbench instead of caching a value.
const probeCapability = () => true
const probeOverlayEl = C.OverlayShell({ t, api, split: overlaySplit, canAskNative: probeCapability, canQuote: probeCapability, quoteToChat: () => ({ ok: true, mode: 'quote' }) })
const probeWorkbench = findElements(probeOverlayEl, (el) => el.type === C.Workbench)[0]
assert.equal(probeWorkbench.props.canAskNative, probeCapability, 'the overlay forwards the ask probe itself instead of caching a value')
assert.equal(probeWorkbench.props.canQuote, probeCapability, 'the overlay forwards the quote capability probe')
assert.equal(typeof probeWorkbench.props.quoteToChat, 'function', 'the overlay forwards the host quote writer')
const testEntry = { open() {}, remember() {} }
const entryOverlayEl = C.OverlayShell({ t, api, split: overlaySplit, entry: testEntry })
assert.equal(findElements(entryOverlayEl, (el) => el.type === C.Workbench)[0].props.entry, testEntry, 'OverlayShell forwards the entry controller to its nested Workbench')
const plainOverlayEl = C.OverlayShell({ t, api, split: overlaySplit })
const plainWorkbench = findElements(plainOverlayEl, (el) => el.type === C.Workbench)[0]
assert.equal(plainWorkbench.props.quoteToChat, undefined, 'without a host quote writer the workbench gets none and disables quoting')
assert.equal(plainWorkbench.props.canQuote, undefined, 'without a capability the overlay does not invent one')
const dividerEl = C.ChatDivider({ t, split: overlaySplit, chatW: 340, onChatW() {} })
assert.equal(dividerEl.type, 'div')
assert.equal(dividerEl.props.role, 'separator', 'the native conversation divider is a separator')
assert.equal(dividerEl.props['aria-valuemin'], 280, 'the divider exposes the 280px conversation floor')
assert.equal(dividerEl.props['aria-valuemax'], undefined, 'the divider has no fixed pixel ceiling')
assert.equal(typeof dividerEl.props.onDoubleClick, 'function', 'double-click restores the default conversation width')
assert.equal(dividerEl.props['aria-valuenow'], 340)
assert.equal(typeof dividerEl.props.onKeyDown, 'function', 'the divider is keyboard adjustable')
assert.equal(typeof dividerEl.props.onPointerDown, 'function', 'the divider is pointer draggable')
const dividerPull = []
const dividerEl2 = C.ChatDivider({ t, split: overlaySplit, chatW: 340, onChatW: (next) => dividerPull.push(next) })
dividerEl2.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
dividerEl2.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
assert.deepEqual(plain(dividerPull), [356, 324], 'ArrowLeft widens the conversation, ArrowRight narrows it')
const dividerEl3 = C.ChatDivider({ t, split: overlaySplit, chatW: 455, onChatW: (next) => dividerPull.push(next) })
dividerEl3.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
assert.equal(dividerPull[dividerPull.length - 1], 471, 'above the old 460px cap the conversation keeps widening; only the floor remains')

// old split-tree payloads (the v2 layout tree) migrate into the paper shell:
// the workbench opens one page, never crashes, and the legacy helpers still
// read the old arrangement/tree/views fields for projects that keep them.
storage.set('bili-notes.ui.v1', JSON.stringify(plain(studioPayload)))
const studioOverlay = render(C.OverlayShell, { t, api, split: overlaySplit })
for (const needle of ['笔记库', '正文', '视频', '证据', '网页存档', '关闭知库']) {
  assert.ok(studioOverlay.text.includes(needle), 'migrated old layout overlay missing: ' + needle)
}
assert.ok(!studioOverlay.text.includes('HOST SURFACE'), 'overlay must not mount the native pane')
assert.ok(!studioOverlay.text.includes('宿主接入边界'), 'the overlay still renders no fake native conversation')
auditButtons(studioOverlay.buttons, 'migrated layout overlay')
const migratedStudio = H.readStoredUi()
assert.equal(migratedStudio.page, 'read', 'an old layout payload opens on the read page')
assert.equal(migratedStudio.tree, undefined, 'the migrated ui state carries no split tree')
assert.equal(migratedStudio.marginOpen, true, 'the margin column defaults to open')
assert.equal(migratedStudio.receiptDefaultOpen, true, 'the default-expand switch defaults to on')
assert.equal(H.readStoredLayout().arrangement, 'studio', 'the legacy layout helpers still read the old payload')
storage.delete('bili-notes.ui.v1')

// project drawer model + control room
const projectStore = clientModule.__test.createProjectStore(async () => ({ collections: [] }))
// The control project used to be labelled 控制室; the stored name migrates once
// and a name the user already accepted is left alone.
const migratedControl = clientModule.__test.normalizeProjectState({
  projects: { control: { id: 'control', kind: 'control', name: '控制室' } },
  order: ['control', 'all']
})
assert.equal(migratedControl.projects.control.name, t('projectControlName'), 'the old control room label migrates to the knowledge base')
const keptControl = clientModule.__test.normalizeProjectState({
  projects: { control: { id: 'control', kind: 'control', name: '我的库' } },
  order: ['control', 'all']
})
assert.equal(keptControl.projects.control.name, '我的库', 'a stored control name is not overwritten blindly')
// The umbrella was called 全部笔记 before the knowledge-base restructure; the
// stored label migrates to the brand the drawer and breadcrumb use.
const migratedAll = clientModule.__test.normalizeProjectState({
  projects: { all: { id: 'all', kind: 'all', name: '全部笔记' } },
  order: ['control', 'all']
})
assert.equal(migratedAll.projects.all.name, '知库', 'the legacy all-notes umbrella label migrates to the brand')
const migratedOldBrand = clientModule.__test.normalizeProjectState({
  projects: { all: { id: 'all', kind: 'all', name: 'B站笔记' } },
  order: ['control', 'all']
})
assert.equal(migratedOldBrand.projects.all.name, '知库', 'the 0.6.x umbrella brand migrates to Zhiku')
const keptAll = clientModule.__test.normalizeProjectState({
  projects: { all: { id: 'all', kind: 'all', name: '我的全部' } },
  order: ['control', 'all']
})
assert.equal(keptAll.projects.all.name, '我的全部', 'a deliberate umbrella name is not overwritten')
projectStore.syncCollections([{ id: 'fav_1', title: '做饭', counts: { entries: 2, notes: 1 } }])
assert.equal(projectStore.snapshot().projects.some((project) => project.id === 'fav_1'), true)
assert.equal(projectStore.snapshot().projects.find((project) => project.id === 'fav_1').count, 2)
projectStore.updateProject('fav_1', { name: '厨房', icon: '🍳' })
assert.equal(projectStore.snapshot().projects.find((project) => project.id === 'fav_1').name, '厨房')
projectStore.setActive('fav_1')
// per-project layout keeps the split tree and pane tabs
projectStore.setLayout('all', studioLayout)
const projectLayout = projectStore.getLayout('all')
assert.equal(H.isValidTree(projectLayout.tree), true, 'project layout must keep the split tree')
assert.equal(projectLayout.viewActive.reading, 'context', 'project layout must keep the active tab')
assert.deepEqual(plain(projectLayout.views.reading), ['reading', 'context'])
assert.equal(projectStore.snapshot().activeId, 'fav_1')
const customId = projectStore.createProject()
assert.equal(projectStore.snapshot().activeId, customId)
assert.equal(projectStore.snapshot().projects.find((project) => project.id === customId).kind, 'custom')
const controlStore = {
  snapshot: () => ({
    activeId: 'control',
    activeProject: { id: 'control', kind: 'control', name: '控制室', icon: '◈' },
    projects: [
      { id: 'control', kind: 'control', name: '控制室', icon: '◈', hidden: false },
      { id: 'all', kind: 'all', name: 'B站笔记', icon: '▤', hidden: false }
    ],
    layouts: {}
  }),
  subscribe: () => () => {},
  getLayout: () => null,
  setLayout: () => {},
  syncCollections: () => {}
}
// The knowledge base is a page of the paper shell now, not a project pane:
// with a stored kb page the project store feeds its registration rows.
storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb' }))
const controlOverlay = render(C.OverlayShell, {
  t,
  api,
  split: overlaySplit,
  projectStore: controlStore
})
assert.ok(controlOverlay.text.includes(t('pbiKbLead')), 'the kb page renders its lead copy')
assert.ok(controlOverlay.text.includes(t('kbRegisterTitle')), 'the registration row stays on the kb page')
assert.ok(!controlOverlay.text.includes('CONTROL ROOM'), 'the decorative CONTROL ROOM eyebrow must be gone')
assert.ok(!controlOverlay.text.includes('HOST SESSION SNAPSHOT'), 'the snapshot legend row must be gone')
auditButtons(controlOverlay.buttons, 'kb page overlay')
storage.delete('bili-notes.ui.v1')

// A project registered by another plugin joins the shared index and is
// removed again when its provider unregisters.
const kbOpenCalls = []
const removeRegistered = KBH.knowledgeRegistry.register({
  id: 'smoke-podcast',
  name: '播客笔记',
  provider: '插件项目 · 播客转写',
  icon: 'message',
  entries: 12,
  notes: 3,
  pending: 1,
  updatedAt: '2026-12-09T00:00:00.000Z',
  onOpen: () => kbOpenCalls.push('podcast')
})
assert.equal(KBH.knowledgeRegistry.list().length, 1, 'the registry keeps one registered project')
assert.equal(KBH.knowledgeRegistry.update('smoke-podcast', { entries: 13 }), true)
assert.equal(KBH.knowledgeRegistry.list()[0].entries, 13, 'update() merges a patch into the entry')
const noopDispose = KBH.knowledgeRegistry.register({ id: '', name: '无效' })
assert.equal(typeof noopDispose, 'function', 'an invalid registration returns a harmless disposer')
noopDispose()
assert.equal(KBH.knowledgeRegistry.list().length, 1, 'an invalid registration is never stored')
removeRegistered()
assert.equal(KBH.knowledgeRegistry.list().length, 0, 'unregistering removes the row')

// The window API is what other client plugins call; it is withdrawn on unload.
const disposeKbApi = KBH.installKnowledgeBaseApi(KBH.knowledgeRegistry)
assert.equal(typeof sandboxWindow.dshKnowledgeBase.register, 'function')
assert.equal(sandboxWindow.dshKnowledgeBase.version, 1)
assert.equal(typeof sandboxWindow.dshKnowledgeBase.onOpen, 'undefined')
disposeKbApi()
assert.equal(sandboxWindow.dshKnowledgeBase, undefined, 'unloading withdraws the registry')

const runtimeOverlay = render(C.OverlayShell, {
  t,
  api,
  split: overlaySplit,
})
auditButtons(runtimeOverlay.buttons, 'overlay runtime')

// Navigation converges on the left rail. The workbench top bar keeps one
// breadcrumb (first crumb + page/note title) and no second project switcher.
const runtimeWorkbench = C.Workbench({
  t,
  api,
  overlay: true,
  projectStore: controlStore
})
assert.equal(
  findElements(runtimeWorkbench, (el) => typeof el.props.className === 'string' && el.props.className === 'bn-projectbar').length,
  0,
  'the overlay must not render a second project navigation'
)
const crumbEl = findElements(runtimeWorkbench, (el) => typeof el.props.className === 'string' && el.props.className === 'bn-top-crumb')[0]
assert.ok(crumbEl, 'the workbench keeps a breadcrumb')
assert.equal(crumbEl.children.length, 4, 'the breadcrumb is root / source / list / title')
const crumbLink = findElements(crumbEl, (el) => el.props.className === 'bn-top-crumb-link')[0]
assert.ok(crumbLink, 'the first crumb is a link back to the library')
assert.equal(renderNode(crumbLink).text, t('pbiNavKb'), 'the first crumb is the knowledge base root')
const crumbTitle = findElements(crumbEl, (el) => el.props.className === 'bn-top-crumb-title')[0]
assert.ok(crumbTitle, 'the second crumb names the current page or note')
assert.equal(crumbTitle.props.title, t('readNoNote'), 'without a note the crumb says none is selected')
const runtimeTree = expand(ReactFake.createElement(C.Workbench, { t, api, overlay: true, projectStore: controlStore }))
assert.equal(findElements(runtimeTree, (el) => el.props['data-rz'] === 'side').length, 1, 'the wide shell offers a sidebar resize handle')
assert.equal(findElements(runtimeTree, (el) => el.props['data-rz'] === 'side')[0].props.role, 'separator')
assert.equal(findElements(runtimeTree, (el) => el.props['data-rz'] === 'side')[0].props['aria-valuemin'], 64)
assert.equal(findElements(runtimeTree, (el) => el.props['data-rz'] === 'side')[0].props['aria-valuemax'], undefined, 'before the container is measured there is no invented aria ceiling; the live room sets it after measurement')
assert.equal(findElements(runtimeTree, (el) => el.props['data-fold'] === 'true').length, 1, 'the rail has one fold button')
const foldIcon = findElements(runtimeTree, (el) => el.type === 'svg' && el.props.viewBox === '0 0 16 16')
assert.ok(foldIcon.length >= 1, 'the fold button draws the double-chevron SVG, not a text glyph')

// style contract
const css = clientModule.__test.css
for (const needle of [
  '.bn-root',
  '.bn-pane--reading',
  '.bn-replay',
  '.bn-overlay',
  '.bn-project-manager',
  '[data-layout="tree"]',
  '.bn-split--row',
  '.bn-split--col',
  '.bn-split-gutter--row',
  '.bn-split-gutter--col',
  '.bn-pane-tab',
  '.bn-pane.is-tab-target',
  '.bn-pane-empty',
  '--dsw-alias-bg-base',
  '--dsw-alias-label-primary',
  '--dsw-alias-border-l1',
  '@container',
  'prefers-reduced-motion'
]) {
  assert.ok(css.includes(needle), 'stylesheet missing: ' + needle)
}
assert.ok(!css.includes('.bn-dock'), 'D8: the dock stylesheet must leave no rule behind')
assert.ok(!css.includes('.bn-bind-'), 'the binding popover stylesheet must be gone')
assert.equal(H.centeredPopoverLeft(600, 95, 328, 1600), 484, 'the popover center must match the chip center')
assert.equal(H.centeredPopoverLeft(600, 95, 328, 650), 314, 'a narrow workbench must clamp the centered popover inside its right edge')
assert.equal(H.centeredPopoverLeft(10, 41, 328, 650), 8, 'a left-edge chip must keep the popover inside the left edge')
assert.ok(css.includes('.bn-pane-count{display:inline-flex;align-items:center;height:16px'), 'the layout count must share the top-bar line box')
assert.ok(css.includes('max-height:calc(100vh - 240px)'), 'the settings page must scroll inside short windows')
assert.ok(!css.includes('.bn-graph'), 'the removed graph view must leave no styles behind')
assert.equal(C.GraphView, undefined, 'GraphView must no longer be exported')
assert.ok(!source.includes('GraphView'), 'the graph component must leave no source behind')
assert.ok(css.includes('.bn-pane-count{display:inline-flex;align-items:center;height:16px'), 'the layout count must share the top-bar line box')
assert.ok(css.includes('max-height:calc(100vh - 240px)'), 'the settings page must scroll inside short windows')
assert.ok(!css.includes('.bn-graph'), 'the removed graph view must leave no styles behind')
assert.equal(C.GraphView, undefined, 'GraphView must no longer be exported')
assert.ok(!source.includes('GraphView'), 'the graph component must leave no source behind')
assert.ok(!source.includes('bn-graph'), 'the graph class names must leave no source behind')
assert.ok(!source.includes('星图'), 'the graph copy must leave no source behind')
assert.ok(!source.includes("id: 'graph'"), 'the graph view entry must leave no source behind')
// medium and narrow containers compact the index instead of scrolling it
// sideways; the page itself stays in the paper system.
assert.ok(css.includes('@container (max-width: 1040px)'), 'medium widths must compact the index')
assert.ok(css.includes('@container (max-width: 760px)'), 'narrow widths must stack the index rows')
const kbRules = css.match(/[^{}]*\.bn-kb[^{}]*\{[^}]*\}/g) || []
assert.ok(kbRules.length > 30, 'the knowledge base stylesheet must be present')
const kbCss = kbRules.join('\n')
const kbRoot = (kbRules.find((rule) => rule.trim().indexOf('.bn-kb{') === 0) || '').trim()
assert.ok(!/--bn-(ink|paper|sheet|sheet-deep|line|line-strong|green|amber|red|muted|faint)\s*:/.test(kbCss), 'the knowledge base must not override the paper tokens')
assert.ok(kbRoot.includes('background:var(--bn-paper)'), 'the knowledge base must sit on the paper background')
assert.ok(kbRoot.includes('color:var(--bn-ink)'), 'the knowledge base must use the paper ink')
assert.ok(!kbCss.includes('backdrop-filter'), 'the knowledge base must not use glass surfaces')
for (const legacy of ['#0c100e', '#0a0e0c', '#161e19', '#1d2821', '#eafff2', 'rgba(196,226,207', 'rgba(0,0,0', 'rgba(255,255,255']) {
  assert.ok(!kbCss.includes(legacy), 'the knowledge base kept a fixed dark value: ' + legacy)
}
assert.ok(kbCss.includes('box-shadow:0 0 0 3px var(--bn-green-wash)'), 'working dots use the paper halo')
assert.ok(kbCss.includes('box-shadow:0 0 0 3px var(--bn-amber-wash)'), 'pending dots use the paper halo')
assert.ok(!kbCss.includes('translateY'), 'index rows must stay put on hover')
// narrow workspace (<900px) keeps the library as an icon strip, but only while
// it is not maximized: maximizing must bring the full list back.
assert.ok(css.includes('.bn-workspace .bn-pane--library:not(.is-max){flex:0 0 48px!important'), 'narrow window must pin the library to 48px')
assert.ok(css.includes('.bn-workspace .bn-pane--library:not(.is-max) .bn-pane-tabs{display:none!important'), 'narrow window must hide the library tab strip')
assert.ok(/@container \(max-width:\s*900px\)/.test(css), 'the 900px container query must exist')
assert.ok(css.includes('.bn-workspace.is-max .bn-pane--library.is-max .bn-lib{display:flex!important'), 'a maximized library must show its full list in a narrow workspace')
assert.ok(css.includes('.bn-workspace.is-max .bn-pane--library.is-max .bn-pane-tabs{display:flex!important'), 'a maximized library must show its tab strip in a narrow workspace')
assert.ok(css.includes('.bn-workspace .bn-pane--library:not(.is-max){flex:0 0 48px!important'), 'the 48px rule must not match a maximized pane')
// the narrow drawer is an absolute overlay above the panes, with a scrim
const narrow900 = css.slice(
  css.indexOf('@container (max-width: 900px)'),
  css.indexOf('@container (max-width: 820px)')
)
assert.ok(narrow900.includes('.bn-lib-drawer{position:absolute;top:0;bottom:0;left:0;width:280px'), 'the narrow library drawer must be a left overlay')
assert.ok(narrow900.includes('.bn-lib-scrim{position:absolute'), 'the drawer needs a clickable scrim')
assert.ok(narrow900.includes('z-index:60'), 'the drawer must sit above the panes')
// width budget containers: softer floors at 820, no hard floors at 640
const narrow820 = css.slice(
  css.indexOf('@container (max-width: 820px)'),
  css.indexOf('@container (max-width: 640px)')
)
assert.ok(narrow820.includes('bn-pane.bn-pane--reading{min-width:220px'), 'the 820px query must relax the reading floor')
assert.ok(narrow820.includes('bn-pane.bn-pane--context{min-width:180px'), 'the 820px query must relax the context floor')
assert.ok(narrow820.includes('bn-pane.bn-pane--library{min-width:160px'), 'the 820px query must relax the library floor')
const narrow640 = css.slice(
  css.indexOf('@container (max-width: 640px)'),
  css.indexOf('.bn-demo-banner', css.indexOf('@container (max-width: 640px)'))
)
assert.ok(narrow640.includes('bn-pane--reading,.bn-workspace .bn-pane.bn-pane--context,.bn-workspace .bn-pane.bn-pane--library{min-width:0'), 'below 640 the pane floors must drop to 0')
assert.ok(narrow640.includes('bn-read-scroll{padding:14px 16px 14px'), 'below 640 the reading gutters must shrink')
// The top bar owns the single command-palette entry; the library no longer
// repeats it with a second search row.
assert.ok(!css.includes('.bn-search-btn'), 'the library does not repeat the top-bar search')
assert.ok(!/@container \(max-width:\s*640px\)\{[^}]*\.bn-pane[^}]*display:none/.test(css), 'narrow panes must not be hidden with display:none')
// pane actions stay discoverable and have a 24px hit area
assert.ok(css.includes('.bn-pane-actions{margin-left:auto;display:flex;align-items:center;gap:1px;flex:0 0 auto;opacity:.35;pointer-events:auto'), 'pane actions must stay visible and clickable')
assert.ok(css.includes('.bn-project-filter input{'), 'the project manager needs the same filter field')
// preset thumbnails: one arrangement per preset, each filling its equal column
assert.ok(css.includes('.bn-layout-presets{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))'), 'the presets sit in three equal columns')
assert.ok(css.includes('.bn-preset-thumb{width:100%;height:24px'), 'the preset thumbnail fills its column')
for (const preset of ['desk', 'read', 'evidence', 'focus', 'top', 'grid', 'studio']) {
  assert.ok(css.includes('.bn-preset-thumb[data-preset="' + preset + '"]'), 'preset thumbnail layout missing: ' + preset)
}
assert.ok(css.includes('.bn-pane.is-focused .bn-pane-actions'), 'the focused pane must show its actions at full contrast')
assert.ok(css.includes('.bn-pane-act{width:28px;height:28px'), 'pane action hit area must be 28x28')
assert.ok(css.includes('.bn-pane-tab:focus-visible .bn-pane-tab-x'), 'keyboard focus must reveal the tab close button')
// drawer structure: the narrow navigation drawer is a labelled dialog over a
// labelled scrim, traps Tab, and takes focus on open.
assert.ok(source.includes("className: 'bn-side-drawer'"), 'the narrow navigation drawer markup is missing')
assert.ok(/className: 'bn-side-drawer',\s*\n\s*role: 'dialog', 'aria-modal': 'true', 'aria-label': t\('pbiNavLabel'\)/.test(source), 'the narrow drawer must be a labelled modal dialog')
assert.ok(source.includes("className: 'bn-side-scrim'") && /className: 'bn-side-scrim', 'aria-hidden': true/.test(source), 'the scrim is a presentation layer, not a tab stop')
assert.ok(source.includes('onKeyDown: (event) => trapTabKey(event, drawerRef.current)'), 'the narrow drawer must trap Tab')
assert.ok(source.includes('if (drawerOpen && drawerRef.current) focusFirstIn(drawerRef.current)'), 'the drawer moves focus to its first control')
assert.ok(source.includes('onFold: () => setDrawerOpen(true)'), 'the narrow rail must open the drawer')
assert.ok(source.includes('onFold: () => setDrawerOpen(false)'), 'the open drawer closes from its fold button')
assert.ok(source.includes("'data-focus-mode': focusMode"), 'the shell root states the measured layout mode')

// type floor: docs/ui-design.md keeps every visible label at 11px or larger, so
// hierarchy is carried by colour and spacing instead of shrinking type.
const FONT_SIZE_FLOOR_WHITELIST = []
const fontSizeValues = [...css.matchAll(/font-size:\s*([0-9.]+)px/g)].map((match) => Number(match[1]))
assert.ok(fontSizeValues.length > 150, 'the stylesheet must still declare font sizes')
const belowFloor = [...new Set(fontSizeValues.filter((size) => size > 0 && size < 11))].filter(
  (size) => !FONT_SIZE_FLOOR_WHITELIST.includes(String(size))
)
assert.deepEqual(belowFloor, [], 'visible text must stay at 11px or larger, found: ' + belowFloor.join(', '))
// reading-side prose is one step larger than the 11px floor
for (const rule of [
  '.bn-read-deck{margin:0;color:var(--bn-muted);font-size:12.5px',
  '.bn-read-meta{display:flex;gap:7px;flex-wrap:wrap;align-items:center;margin-top:7px;font-size:12.5px',
  '.bn-note-meta{margin-top:3px;font-size:12.5px'
]) {
  assert.ok(css.includes(rule), 'reading helper text must sit at 12.5px: ' + rule)
}
// view switches are one lightweight segmented control: quiet container, 2px item
// gap, shared focus ring, ink/paper fill for the pressed item.
assert.ok(
  css.includes('.bn-pane-views{display:inline-flex;align-items:center;gap:2px;margin-left:auto;padding:2px;border:1px solid var(--bn-line);border-radius:4px;background:var(--bn-sheet-deep)'),
  'the pane view switch must be a light segmented control'
)
assert.ok(css.includes('.bn-view-btn{font-size:12.5px;line-height:1;padding:4px 8px;border-radius:3px'), 'the segmented items share one item style')
assert.ok(css.includes('.bn-view-btn:focus-visible{outline:2px solid var(--bn-red);outline-offset:1px}'), 'segmented items share the 2px focus ring')
assert.ok(css.includes('.bn-view-btn[aria-pressed="true"]{background:var(--bn-ink);color:var(--bn-paper)'), 'the selected view keeps the ink/paper fill')
// pane tabs keep the "pages" language: underline selection, never a segmented pill
assert.ok(
  css.includes('.bn-pane-tab.is-active{color:var(--bn-ink);background:var(--bn-sheet);box-shadow:inset 0 -2px 0 var(--bn-red)'),
  'pane tabs must keep the red underline selection'
)
assert.ok(!/\.bn-pane-tab\[aria-pressed/.test(css), 'pane tabs must not turn into a segmented control')
assert.ok(css.includes('.bn-pane-tab:focus-visible{outline:2px solid var(--bn-ink);outline-offset:-2px}'), 'pane tabs share the 2px focus ring')
// the project filter keeps its red underline; the count is plain mono text
assert.ok(css.includes('.bn-filter em{font-family:var(--bn-mono);font-style:normal;font-size:12.5px;color:var(--bn-faint)'), 'the filter count must be a plain mono number')
assert.ok(!/\.bn-filter em\{[^}]*border/.test(css), 'the filter count must not become a bordered chip')

// ---------------------------------------------------------------------------
// stateful harness: hooks persist across renders by tree position, so a click
// handler's setState becomes visible in the next render. Effects run once per
// dependency change; async work settles through `settle()`.
// ---------------------------------------------------------------------------
function createHarness() {
  const states = new Map()
  const typeIds = new WeakMap()
  let nextTypeId = 1
  let current = null
  let occurrences = new Map()

  function stateKeyFor(type) {
    let id = typeIds.get(type)
    if (!id) {
      id = 'c' + nextTypeId++
      typeIds.set(type, id)
    }
    const occurrence = occurrences.get(id) || 0
    occurrences.set(id, occurrence + 1)
    return id + '#' + occurrence
  }

  function stateFor(key) {
    if (!states.has(key)) states.set(key, { cursor: 0, slots: [], memos: [], effects: [] })
    return states.get(key)
  }

  function sameDeps(previous, next) {
    if (!previous) return false
    if (!next) return false
    if (previous.length !== next.length) return false
    for (let index = 0; index < previous.length; index += 1) {
      if (previous[index] !== next[index]) return false
    }
    return true
  }

  const ReactStateful = {
    Fragment,
    createElement: ReactFake.createElement,
    useState(initial) {
      const state = current
      const index = state.cursor++
      if (!(index in state.slots)) state.slots[index] = typeof initial === 'function' ? initial() : initial
      return [state.slots[index], (next) => {
        state.slots[index] = typeof next === 'function' ? next(state.slots[index]) : next
      }]
    },
    useEffect(callback, deps) {
      const state = current
      const index = state.cursor++
      const record = state.effects[index] || (state.effects[index] = { ran: false, deps: null, pending: null })
      if (!record.ran || !sameDeps(record.deps, deps)) record.pending = callback
      record.deps = deps ? Array.prototype.slice.call(deps) : null
    },
    useRef(initial) {
      const state = current
      const index = state.cursor++
      if (!(index in state.slots)) state.slots[index] = { current: initial }
      return state.slots[index]
    },
    useMemo(factory, deps) {
      const state = current
      const index = state.cursor++
      const record = state.memos[index]
      if (!record || !sameDeps(record.deps, deps)) state.memos[index] = { deps: deps ? Array.prototype.slice.call(deps) : null, value: factory() }
      return state.memos[index].value
    },
    useCallback(callback, deps) {
      const state = current
      const index = state.cursor++
      const record = state.memos[index]
      if (!record || !sameDeps(record.deps, deps)) state.memos[index] = { deps: deps ? Array.prototype.slice.call(deps) : null, value: callback }
      return state.memos[index].value
    }
  }

  function walk(node) {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(walk)
    if (node.type === Fragment) return walk(node.children)
    if (typeof node.type === 'function') {
      const key = stateKeyFor(node.type)
      const previous = current
      current = stateFor(key)
      let output
      try {
        output = node.type(Object.assign({}, node.props, { children: node.children }))
      } finally {
        current = previous
      }
      return walk(output)
    }
    return Object.assign({}, node, { children: node.children.map(walk) })
  }

  const rootState = stateFor('root')
  function render(element) {
    occurrences = new Map()
    for (const state of states.values()) state.cursor = 0
    current = rootState
    const tree = walk(element)
    current = null
    for (const state of states.values()) {
      for (const record of state.effects) {
        if (!record || !record.pending) continue
        const callback = record.pending
        record.pending = null
        record.ran = true
        try { callback() } catch (error) { throw error }
      }
    }
    return tree
  }

  return { React: ReactStateful, render }
}

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

// A fake host transport for full Workbench renders: bootstrap with the real
// fixture note summary, account_status, watch rules, settings, collections and
// snapshot endpoints. Every call is recorded so tests can assert what the
// paper shell asked for (and what it did not).
function createWorkbenchApi(options = {}) {
  const calls = options.calls || []
  // Reading defaults are durable backend settings since the final baseline;
  // a fresh bootstrap must reflect the server value rather than localStorage.
  let serverReceiptDefaultOpen = options.receiptDefaultOpen !== false
  const target = options.note || normalized
  const noteList = options.notes || [{
    id: target.id,
    title: target.title,
    template: target.template,
    updatedAt: target.updatedAt,
    source: target.source,
    anchorCount: target.anchors.length,
    claimCount: target.claims.length,
    pendingCount: target.pending.length,
    divergenceCount: target.divergence.length
  }]
  const api = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'bootstrap' || action === 'refresh') {
      return {
        gates: bootstrap.gates,
        workspace: bootstrap.workspace,
        notes: noteList,
        collections: [{ id: 'fav_1', title: '餐饮', sourceId: 1001, counts: { entries: 447, notes: 1 }, count: 447, noteCount: 1, updatedAt: '2026-12-10T13:05:00.000Z' }],
        tasks: [],
        subscriptions: [],
        templates: [],
        snapshots: { items: [], totals: { count: 0, htmlBytes: 0, videoBytes: 0, totalBytes: 0 } },
        journal: { ok: true, totals: { entries: 0, batches: 0 }, recent: [], rollbackableBatches: [] },
        settings: {
          receiptDefaultOpen: serverReceiptDefaultOpen,
          snapshot: { enabled: true, videoBackup: true, hotCommentsLimit: 100, videoMaxHeight: 480, videoBitrateKbps: 700 }
        }
      }
    }
    if (action === 'account_status') return options.account || { authenticated: false, auth: { authenticated: false }, gate: { accountWrites: false } }
    if (action === 'get_note') {
      if (options.noteError) {
        const error = new Error('offline')
        error.code = 'NETWORK'
        throw error
      }
      return { note: target }
    }
    if (action === 'get_watch_rules') {
      return {
        rules: { enabled: false, mode: 'allowlist', folders: {}, maxPerRun: 2, schedule: null },
        status: { enabled: false, running: false, nextRunAt: null, lastCycle: null, folders: {} },
        folders: []
      }
    }
    if (action === 'get_collection') {
      return { id: (payload && payload.id) || 'fav_1', title: '餐饮', entries: [{ bvid: target.source.bvid, noteIds: [target.id] }] }
    }
    if (action === 'get_template') {
      return options.template || {
        template: {
          id: (payload && payload.id) || 'recipe',
          name: '做法型',
          kind: '教程 / 做法',
          when: ['教程'],
          fields: [{ key: 'steps', label: '步骤', type: 'steps', anchor: 'timecode' }],
          evidence: { anchor: 'required' },
          prompt: ((payload && payload.id) || 'recipe') + '.prompt.md'
        },
        prompt: '请按步骤整理，并给每条步骤标上时间码。',
        version: 'sha256:smoke-template'
      }
    }
    if (action === 'save_template') {
      return { ok: true, id: payload && payload.id, version: 'sha256:saved-template', file: 'templates/' + ((payload && payload.id) || 'recipe') + '.json' }
    }
    if (action === 'set_settings') {
      const snapPatch = payload && payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : {}
      if (payload && typeof payload.receiptDefaultOpen === 'boolean') serverReceiptDefaultOpen = payload.receiptDefaultOpen
      return {
        ok: true,
        persisted: true,
        settings: {
          reading: { receiptDefaultOpen: serverReceiptDefaultOpen },
          snapshot: Object.assign({ enabled: true, videoBackup: true, hotCommentsLimit: 100 }, snapPatch)
        }
      }
    }
    if (action === 'get_account_journal') {
      return options.journal || { ok: true, entries: [], total: 0, batches: [], rollbackableBatches: [] }
    }
    if (action === 'rollback_account_batch') return options.rollback || { ok: true, batchId: payload && payload.batchId, rolledBack: [] }
    if (action === 'get_snapshot') {
      if (!options.snapshot) return {}
      return typeof options.snapshot === 'function' ? options.snapshot(payload) : options.snapshot
    }
    if (action === 'refresh_snapshot') return typeof options.refreshSnapshot === 'function' ? options.refreshSnapshot(payload) : (options.refreshSnapshot || {})
    if (action === 'prune_snapshots') {
      if (options.prune) return typeof options.prune === 'function' ? options.prune(payload) : options.prune
      if (payload && payload.confirm === true) {
        return { ok: true, dryRun: false, deleted: [{ bvid: 'BV1cZWu6ZENJ', p: 1 }], totals: { count: 1, bytes: 2048, htmlBytes: 1024, videoBytes: 1024 }, errors: [] }
      }
      return {
        ok: true, dryRun: true, retentionDays: 30,
        candidates: [{ bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T01:00:00.000Z', bytes: { html: 1024, video: 1024, total: 2048 }, reason: 'verified' }],
        totals: { count: 1, bytes: 2048, htmlBytes: 1024, videoBytes: 1024 }, deleted: []
      }
    }
    if (action === 'reapply_template') {
      if (options.reapply) return typeof options.reapply === 'function' ? options.reapply(payload) : options.reapply
      return { ok: true, noteId: payload && payload.noteId, templateId: payload && payload.templateId }
    }
    if (action === 'kb_search') return { hits: [] }
    if (action === 'set_gate') return { gates: bootstrap.gates }
    return {}
  }
  api.calls = calls
  return api
}

// A second module instance whose hooks delegate to the harness currently under
// test. Each block creates a fresh harness, so hook slots never leak between
// scenarios.
let activeHarness = null
const harnessReact = {
  Fragment,
  createElement: ReactFake.createElement,
  useState: (initial) => activeHarness.React.useState(initial),
  useEffect: (callback, deps) => activeHarness.React.useEffect(callback, deps),
  useRef: (initial) => activeHarness.React.useRef(initial),
  useMemo: (factory, deps) => activeHarness.React.useMemo(factory, deps),
  useCallback: (callback, deps) => activeHarness.React.useCallback(callback, deps)
}

const statefulModule = spec.factory((name) => {
  assert.equal(name, 'react', 'only react may be required')
  return harnessReact
})

// helper: find a button by its rendered label
function buttonLabelled(tree, label) {
  return findElements(tree, (el) => el.type === 'button' && renderNode(el).text === label)[0]
}

// ---------------------------------------------------------------------------
// account settings: sync -> audit -> target -> preview -> confirm
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const accountCalls = []
  const accountApi = async (action, payload) => {
    accountCalls.push({ action, payload })
    if (action === 'account_status') {
      return {
        auth: { authenticated: true },
        gate: { accountWrites: true },
        collections: [{ sourceId: 101, title: '厨房' }, { sourceId: 102, title: '旅行' }]
      }
    }
    if (action === 'sync_favorites') {
      return { syncedAt: '2026-12-11T09:00:00.000Z', collections: [{ sourceId: 101, title: '厨房' }, { sourceId: 102, title: '旅行' }] }
    }
    if (action === 'favorite_duplicates') {
      return { duplicates: [{ bvid: 'BV1', title: '重复视频', folderTitles: ['厨房', '旅行'] }] }
    }
    if (action === 'organize_favorites') {
      return payload && payload.dryRun
        ? { ok: true, dryRun: true, planId: 'plan_42', plan: { items: [{ bvid: 'BV1' }], unresolved: [] } }
        : { ok: true, dryRun: false }
    }
    return {}
  }
  const accountElement = harness.React.createElement(statefulModule.__test.components.AccountSettings, { t, api: accountApi })
  let tree = harness.render(accountElement)
  const organizeEl = () => findElements(tree, (el) => el.props.className === 'bn-account-steps bn-account-steps--organize')[0]
  const stepText = renderNode(tree).text
  for (const title of ['同步收藏夹', '检查重复收藏', '01', '02']) {
    assert.ok(stepText.includes(title), 'account step missing: ' + title)
  }
  // Before the duplicate audit finds anything, the organize steps are hidden
  // instead of showing disabled placeholders.
  for (const title of ['选择保留目标', '预览差异并确认执行', '03', '04']) {
    assert.ok(!stepText.includes(title), 'organize step should stay hidden before duplicates exist: ' + title)
  }
  assert.equal(findElements(organizeEl(), (el) => el.type === 'select').length, 0, 'no target select before duplicates exist')
  assert.ok(!findElements(organizeEl(), (el) => el.type === 'button' && renderNode(el).text === t('accountPreview')).length, 'no preview button before duplicates exist')
  assert.equal(buttonLabelled(tree, t('accountAudit')).props.disabled, true, 'the audit step waits for the folder list')
  assert.ok(stepText.includes(t('accountStepNeedFolder')), 'the disabled audit step says why')

  await settle()
  tree = harness.render(accountElement)
  assert.equal(buttonLabelled(tree, t('accountAudit')).props.disabled, false, 'a known folder list unlocks the audit')
  assert.equal(findElements(organizeEl(), (el) => el.type === 'select').length, 0, 'still no organize steps until the audit ran')

  buttonLabelled(tree, t('accountSync')).props.onClick()
  await settle()
  tree = harness.render(accountElement)
  assert.ok(accountCalls.some((call) => call.action === 'sync_favorites'), 'step 01 syncs the favourites')
  assert.ok(renderNode(tree).text.includes('2026-12-11T09:00:00.000Z'), 'step 01 reports the last sync time')

  buttonLabelled(tree, t('accountAudit')).props.onClick()
  await settle()
  tree = harness.render(accountElement)
  assert.ok(renderNode(tree).text.includes(t('accountDuplicates') + ' 1'), 'step 02 lists the duplicate count')
  assert.ok(renderNode(tree).text.includes('选择保留目标') && renderNode(tree).text.includes('预览差异并确认执行'), 'duplicates reveal the keep target and preview steps')
  assert.ok(renderNode(tree).text.includes('03') && renderNode(tree).text.includes('04'), 'the organize steps are numbered once their row is shown')

  const targetSelect = findElements(organizeEl(), (el) => el.type === 'select')[0]
  assert.equal(targetSelect.props.disabled, false, 'duplicates unlock the target select')
  targetSelect.props.onChange({ target: { value: '102' } })
  tree = harness.render(accountElement)

  buttonLabelled(tree, t('accountPreview')).props.onClick()
  await settle()
  tree = harness.render(accountElement)
  assert.ok(renderNode(tree).text.includes(t('accountPlan') + ' 1'), 'step 04 shows the previewed plan')

  const writes = () => accountCalls.filter((call) => call.action === 'organize_favorites' && call.payload && call.payload.dryRun === false)
  const applyButton = buttonLabelled(tree, t('accountApply'))
  assert.equal(applyButton.props.disabled, false, 'a preview plus account writes unlocks apply')
  applyButton.props.onClick()
  await settle()
  tree = harness.render(accountElement)
  assert.equal(writes().length, 1, 'an active write grant lets apply write directly without a second click')
  assert.equal(writes()[0].payload.keep, '102', 'the write keeps the folder chosen in step 03')
  assert.equal(writes()[0].payload.planId, 'plan_42', 'the write carries the preview plan id')
  assert.equal(Object.prototype.hasOwnProperty.call(writes()[0].payload, 'confirm'), false, 'apply sends no legacy per-write confirmations')
  assert.ok(!renderNode(tree).text.includes('确认后立即写入 B站账号'), 'no inline write-arming confirmation is rendered')

  // The block starts signed in; switching account opens the login panel and
  // the Cookie tab still carries the manual import path.
  buttonLabelled(tree, t('accountSwitch')).props.onClick()
  tree = harness.render(accountElement)
  buttonLabelled(tree, t('accountLoginCookie')).props.onClick()
  tree = harness.render(accountElement)

  // "clear cookie" is two-step: the first click only explains the cost
  const clears = () => accountCalls.filter((call) => call.action === 'clear_bili_cookie').length
  buttonLabelled(tree, t('accountCookieClear')).props.onClick()
  tree = harness.render(accountElement)
  assert.equal(clears(), 0, 'the first clear click must not clear the cookie')
  assert.ok(renderNode(tree).text.includes(t('accountCookieClearConfirm')), 'the clear confirmation explains the re-login cost')
  buttonLabelled(tree, t('accountCookieClearAction')).props.onClick()
  await settle()
  assert.equal(clears(), 1, 'the confirmed click clears the cookie')
}

// ---------------------------------------------------------------------------
// account login surface: auto-detected state, scan login with a real QR matrix,
// and the still-unsupported password/phone tabs
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const loginApi = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'account_status') return { authenticated: false, auth: { authenticated: false } }
    if (action === 'login_qr') return { url: 'https://account.bilibili.com/h5?qrcode_key=KEY9', qrcodeKey: 'KEY9' }
    if (action === 'login_qr_poll') return { state: 'scanned' }
    return {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.AccountSettings, { t, api: loginApi })
  let tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t('accountLogin')), 'a signed-out account offers one login entry')
  assert.ok(!renderNode(tree).text.includes(t('accountCookieLabel')), 'the raw cookie form is no longer the first thing shown')
  buttonLabelled(tree, t('accountLogin')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.some((call) => call.action === 'login_qr'), 'opening the panel requests a scan code')
  const svg = findElements(tree, (node) => node.type === 'svg' && node.props['aria-label'] === t('accountLoginQrAlt'))[0]
  assert.ok(svg, 'the scan code is drawn from the returned URL')
  assert.ok(String(svg.props.viewBox).startsWith('-4 -4 '), 'the matrix keeps a quiet zone')
  buttonLabelled(tree, t('accountLoginCookie')).props.onClick()
  tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t('accountCookieLabel')), 'the cookie import stays available')
  buttonLabelled(tree, t('accountLoginPassword')).props.onClick()
  tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t('accountLoginUnsupported')), 'password login explains why it is unavailable')
}


// ---------------------------------------------------------------------------
// favourite polling settings: rules + folder table, save, preview, and a
// two-step manual run. The host is always a fake: no real favourites are read
// and no note is ever produced.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const watchCalls = []
  let savedPatch = null
  const baseRules = {
    schemaVersion: 1,
    enabled: true,
    intervalMinutes: 60,
    folders: { 201: { autoNote: true }, 202: { autoNote: false } },
    maxPerRun: 3,
    updatedAt: '2026-12-13T03:00:00.000Z'
  }
  let currentRules = Object.assign({}, baseRules)
  const baseStatus = {
    enabled: true,
    running: false,
    nextRunAt: '2026-12-14T01:00:00.000Z',
    lastCycleAt: '2026-12-13T03:00:05.000Z',
    lastCycle: { folders: 2, noted: 1, skipped: 3, failed: 0, stoppedBy: null, durationMs: 1200 },
    folders: { fav_201: { lastRunAt: '2026-12-13T03:00:05.000Z' } }
  }
  const watchApi = async (action, payload) => {
    watchCalls.push({ action, payload })
    if (action === 'get_watch_rules') {
      return {
        rules: currentRules,
        status: baseStatus,
        folders: [
          { sourceId: 201, title: 'NAS相关', entries: 12, noted: 2 },
          { sourceId: 202, title: '厨房', entries: 7, noted: 0 }
        ]
      }
    }
    if (action === 'set_watch_rules') {
      savedPatch = (payload && payload.patch) || null
      currentRules = Object.assign({}, currentRules, {
        intervalMinutes: savedPatch.intervalMinutes === undefined ? currentRules.intervalMinutes : savedPatch.intervalMinutes,
        enabled: savedPatch.intervalMinutes === undefined ? currentRules.enabled : savedPatch.intervalMinutes > 0,
        maxPerRun: savedPatch.maxPerRun === undefined ? currentRules.maxPerRun : savedPatch.maxPerRun,
        folders: Object.assign({}, currentRules.folders, savedPatch.folders || {})
      })
      return {
        rules: currentRules,
        status: Object.assign({}, baseStatus, { enabled: currentRules.intervalMinutes > 0, folders: {} })
      }
    }
    if (action === 'preview_watch') {
      return {
        ok: true,
        refreshed: false,
        totalNew: 1,
        folders: [
          { sourceId: 201, title: 'NAS相关', selected: true, initializing: true, entries: 12, known: 0, newCount: 1, alreadyNoted: 0, backlog: 0 },
          { sourceId: 202, title: '厨房', selected: true, initializing: false, entries: 7, known: 3, newCount: 0, alreadyNoted: 2, backlog: 1 }
        ]
      }
    }
    if (action === 'run_watch_now') {
      return {
        ok: true,
        dryRun: false,
        manual: true,
        startedAt: '2026-12-13T04:00:00.000Z',
        finishedAt: '2026-12-13T04:00:20.000Z',
        noted: [{ bvid: 'BV1aa', noteId: 'note_watch_1', title: '新的 NAS 视频' }],
        planned: [],
        skipped: [],
        failed: [],
        folderErrors: [],
        stoppedBy: 'COOLDOWN',
        nextRunAt: '2026-12-14T01:00:00.000Z'
      }
    }
    return {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.WatchSettings, { t, api: watchApi })
  let tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t('watchTitle')), 'the watch section names itself while loading')
  auditButtons(renderNode(tree).buttons, 'watch loading')

  await settle()
  tree = harness.render(element)
  const rulesText = renderNode(tree).text
  for (const needle of ['NAS相关', '厨房', t('watchColEntries'), t('watchColNoted'), t('watchColLastRun')]) {
    assert.ok(rulesText.includes(needle), 'watch folder table missing: ' + needle)
  }
  const foldersResponse = await watchApi('get_watch_rules')
  assert.equal(watchCalls[0].action, 'get_watch_rules', 'the section asks for its own rules on mount')
  assert.equal(renderNode(tree).text.includes('12'), true, 'the entry count is rendered')
  assert.ok(renderNode(tree).text.includes(t('watchBacklog') + ' · ' + t('notAvailable')), 'without a preview the backlog says so instead of claiming zero')
  const switchElement = () => findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.indexOf('bn-switch') === 0)[0]
  assert.equal(switchElement().props['aria-checked'], 'true', 'a positive intervalMinutes is reflected by the switch')
  const intervalInput = () => findElements(tree, (el) => el.type === 'input' && el.props['data-watch-field'] === 'intervalMinutes')[0]
  const capInput = () => findElements(tree, (el) => el.type === 'input' && el.props['data-watch-field'] === 'maxPerRun')[0]
  assert.equal(intervalInput().props.value, '60', 'intervalMinutes is read from the rules, not an hourly cadence')
  assert.equal(findElements(tree, (el) => el.type === 'select' && el.props['aria-label'] === t('watchMode')).length, 0, 'the old folder-scope select is gone')
  assert.ok(rulesText.includes(t('watchFolderScopeHint')), 'ticking a folder scopes only scheduled rounds')
  assert.ok(rulesText.includes(t('watchManualBypass')), 'manual run bypasses the scheduled folder ticks')

  // One primary action: saving the rules is what refreshes the preview.
  assert.equal(buttonLabelled(tree, t('watchSave')).props.disabled, false, 'saving rules is available on a clean draft')
  assert.equal(buttonLabelled(tree, t('watchPreview')), undefined, 'the separate preview button is merged into save')
  assert.equal(buttonLabelled(tree, t('watchRun')).props.disabled, true, 'run stays disabled until a preview exists')

  const checks = () => findElements(tree, (el) => el.type === 'input' && el.props['data-watch-folder'] !== undefined)
  assert.equal(checks().length, 2, 'one checkbox per favourite')
  assert.equal(checks()[0].props.checked, true, 'the configured favourite starts ticked')
  assert.equal(checks()[1].props.checked, false, 'the unconfigured favourite starts unticked')
  const selectAllBox = () => findElements(tree, (el) => el.props['data-watch-select-all'] === 'true')[0]
  const setCalls = () => watchCalls.filter((call) => call.action === 'set_watch_rules')
  assert.equal(selectAllBox().props.checked, false, 'select-all starts unchecked while only one favourite is on')
  selectAllBox().props.onChange({ target: { checked: false } })
  await settle()
  tree = harness.render(element)
  assert.equal(checks().every((el) => el.props.checked === false), true, 'master toggle off clears every favourite')
  assert.equal(setCalls().length, 1, 'select-none auto-saves immediately instead of waiting for the save button')
  assert.deepEqual(plain(setCalls()[0].payload.patch), { folders: { '201': { autoNote: false }, '202': { autoNote: false } } }, 'select-none sends the tick map only')
  assert.ok(!renderNode(tree).text.includes(t('watchDirty')), 'an auto-saved tick map leaves no unsaved marker')
  selectAllBox().props.onChange({ target: { checked: true } })
  await settle()
  tree = harness.render(element)
  assert.equal(checks().every((el) => el.props.checked === true), true, 'master toggle on ticks every favourite')
  assert.equal(selectAllBox().props.checked, true, 'master toggle reflects all selected')
  assert.equal(setCalls().length, 2, 'select-all auto-saves once')

  checks()[1].props.onChange({ target: { checked: false } })
  await settle()
  tree = harness.render(element)
  assert.equal(checks()[1].props.checked, false, 'one unticked favourite stays unticked after the backend confirms')
  assert.equal(setCalls().length, 3, 'one tick auto-saves once')
  assert.deepEqual(plain(setCalls()[2].payload.patch), { folders: { '201': { autoNote: true }, '202': { autoNote: false } } }, 'one tick sends the whole confirmed map')
  assert.ok(!renderNode(tree).text.includes(t('watchDirty')), 'the ticked state is already persisted, not an unsaved draft')
  checks()[1].props.onChange({ target: { checked: true } })
  await settle()
  tree = harness.render(element)

  intervalInput().props.onChange({ target: { value: '0' } })
  tree = harness.render(element)
  assert.equal(intervalInput().props.value, '0', 'zero is accepted as the off value')
  assert.equal(switchElement().props['aria-checked'], 'false', 'interval 0 turns the scheduled switch off')
  assert.ok(renderNode(tree).text.includes(t('watchDirty')), 'changing the interval marks the draft dirty')
  intervalInput().props.onChange({ target: { value: '45' } })
  tree = harness.render(element)
  assert.equal(switchElement().props['aria-checked'], 'true', 'a positive interval turns the scheduled switch on')
  intervalInput().props.onChange({ target: { value: '5000' } })
  tree = harness.render(element)
  assert.equal(intervalInput().props.value, '4320', 'the interval clamps at 4320 minutes')
  capInput().props.onChange({ target: { value: '120' } })
  tree = harness.render(element)
  assert.equal(capInput().props.value, '99', 'the per-run cap clamps at 99 notes')
  intervalInput().props.onChange({ target: { value: '45' } })
  tree = harness.render(element)

  buttonLabelled(tree, t('watchSave')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(setCalls().length, 5, 'four tick auto-saves plus one explicit numeric save')
  assert.equal(Object.prototype.hasOwnProperty.call(savedPatch, 'folders'), true, 'the numeric save still carries the current tick map')
  assert.equal(savedPatch.intervalMinutes, 45, 'the patch writes intervalMinutes in minutes')
  assert.equal(savedPatch.maxPerRun, 99, 'the patch writes the clamped per-run cap')
  assert.equal(Object.prototype.hasOwnProperty.call(savedPatch, 'mode'), false, 'the old allowlist/all mode is not sent')
  assert.equal(Object.prototype.hasOwnProperty.call(savedPatch, 'enabled'), false, 'enabled is mirrored from intervalMinutes, not sent separately')
  assert.equal(Object.prototype.hasOwnProperty.call(savedPatch, 'schedule'), false, 'no daily/hourly schedule object is sent')
  assert.deepEqual(plain(savedPatch.folders['202']), { autoNote: true }, 'the ticked favourite is written to folders[sourceId].autoNote')
  assert.deepEqual(plain(savedPatch.folders['201']), { autoNote: true }, 'the untouched default favourite stays enabled')
  assert.ok(renderNode(tree).text.includes(t('watchSaved')), 'a successful save is reported')
  assert.ok(renderNode(tree).text.includes(t('watchNextRun')), 'the save reports the next run time')
  assert.ok(!renderNode(tree).text.includes(t('watchDirty')), 'saving clears the dirty marker')
  assert.equal(intervalInput().props.value, '45', 'a saved interval is read back from rules.intervalMinutes')
  assert.equal(switchElement().props['aria-checked'], 'true', 'the switch follows the saved positive interval')
  assert.deepEqual(plain(watchCalls.filter((call) => call.action === 'preview_watch').map((call) => call.payload)), [{ manual: true }], 'saving refreshes the manual preview, bypassing scheduled folder ticks')
  assert.ok(renderNode(tree).text.includes(t('watchPreviewTotal') + ' 1'), 'preview reports the new total')
  assert.ok(renderNode(tree).text.includes(t('watchPreviewBaseline')), 'a first-run folder says it only records a baseline')
  assert.ok(renderNode(tree).text.includes(t('watchBacklog') + ' 1'), 'preview reports the per-folder backlog')
  assert.equal(buttonLabelled(tree, t('watchRun')).props.disabled, false, 'a preview unlocks the immediate run')
  assert.ok(renderNode(tree).text.includes(t('watchPreviewDone')), 'the save notice mentions the refreshed preview')

  const runCalls = () => watchCalls.filter((call) => call.action === 'run_watch_now')
  buttonLabelled(tree, t('watchRun')).props.onClick()
  tree = harness.render(element)
  assert.equal(runCalls().length, 0, 'the first run click only arms the inline confirmation')
  assert.ok(renderNode(tree).text.includes(t('watchRunConfirmTitle')), 'the confirmation explains what will happen')
  buttonLabelled(tree, t('cancel')).props.onClick()
  tree = harness.render(element)
  assert.equal(runCalls().length, 0, 'cancelling the confirmation runs nothing')
  assert.ok(!renderNode(tree).text.includes(t('watchRunConfirmTitle')), 'cancelling closes the confirmation')

  buttonLabelled(tree, t('watchRun')).props.onClick()
  tree = harness.render(element)
  buttonLabelled(tree, t('watchRunConfirmAction')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(runCalls().length, 1, 'only the confirmed click starts a round')
  assert.deepEqual(plain(runCalls()[0].payload), { dryRun: false }, 'the manual run is a real run, not a dry run')
  const runText = renderNode(tree).text
  assert.ok(runText.includes(t('watchNoted') + ' 1'), 'the run result reports the noted count')
  assert.ok(runText.includes(t('watchFailed') + ' 0'), 'the run result reports the failed count')
  assert.ok(runText.includes(t('watchStoppedCooldown')), 'a stopped round names a readable reason')
  assert.ok(runText.includes(t('watchNextRun')), 'the status block still shows the next run')
  assert.ok(runText.includes(t('watchBacklog')), 'the status block reports the backlog')
  assert.equal(buttonLabelled(tree, t('watchRun')).props.disabled, true, 'a finished round needs a fresh preview before running again')
  auditButtons(renderNode(tree).buttons, 'watch ready')

  // An older host cannot answer get_watch_rules at all: the section must read
  // as unavailable and keep the rest of the settings page usable.
  for (const code of ['UNKNOWN_ACTION', 'WATCH_UNAVAILABLE']) {
    const legacyHarness = createHarness()
    activeHarness = legacyHarness
    const legacyApi = async () => {
      const error = new Error('no watch service')
      error.code = code
      throw error
    }
    const legacyElement = legacyHarness.React.createElement(statefulModule.__test.components.WatchSettings, { t, api: legacyApi })
    let legacyTree = legacyHarness.render(legacyElement)
    await settle()
    legacyTree = legacyHarness.render(legacyElement)
    const legacyText = renderNode(legacyTree).text
    assert.ok(legacyText.includes(t('watchTitle')), code + ': the section still names itself')
    assert.ok(legacyText.includes(t('watchUnavailable')), code + ': an absent service renders as unavailable')
    assert.ok(legacyText.includes(t('watchReload')), code + ': the unavailable state offers a retry')
    assert.equal(findElements(legacyTree, (el) => el.type === 'table').length, 0, code + ': no empty table is faked')
    auditButtons(renderNode(legacyTree).buttons, 'watch unavailable ' + code)
  }
}

// ---------------------------------------------------------------------------
// settings page: the watch section sits between the folder location and the
// write-gate list, and its run action is disabled on arrival.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const pageApi = async (action) => {
    if (action === 'bootstrap') return { gates: bootstrap.gates, workspace: bootstrap.workspace, watch: null }
    if (action === 'get_watch_rules') {
      return {
        rules: { enabled: false, mode: 'allowlist', folders: {}, maxPerRun: 2, schedule: null },
        status: { enabled: false, running: false, nextRunAt: null, lastCycle: null, folders: {} },
        folders: [
          { sourceId: 301, title: 'NAS相关', entries: 4, noted: 1 },
          { sourceId: 302, title: '旅行', entries: 9 }
        ]
      }
    }
    return {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.GateSettings, { t, api: pageApi })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const flat = hostElements(tree)
  const indexOfClass = (name) => flat.findIndex((entry) => hasClass(entry, name))
  assert.ok(indexOfClass('bn-settings-watch') >= 0, 'the settings page renders the watch section')
  assert.ok(indexOfClass('bn-settings-workspace') < indexOfClass('bn-settings-watch'), 'the watch section follows the folder location')
  assert.ok(indexOfClass('bn-settings-watch') < indexOfClass('bn-settings-list'), 'the watch section sits before the write-gate list')
  const pageText = renderNode(tree).text
  assert.ok(pageText.includes(t('watchTitle')), 'the page shows the watch title')
  assert.ok(pageText.includes('NAS相关'), 'the page shows the favourite rows')
  assert.ok(pageText.includes('旅行'), 'every favourite gets a row')
  assert.ok(pageText.includes(t('notAvailable')), 'a count the host omits is reported as not provided, never as zero')
  assert.equal(buttonLabelled(tree, t('watchRun')).props.disabled, true, 'nothing on the page can start a round before a preview')
  assert.equal(buttonLabelled(tree, t('watchPreview')), undefined, 'the separate preview button is gone')
  assert.equal(buttonLabelled(tree, t('watchSave')).props.disabled, false, 'saving rules stays available without extra input')
  auditButtons(renderNode(tree).buttons, 'settings page with watch')
}

// ---------------------------------------------------------------------------
// project rename: Enter commits, Escape reverts, unchanged values are skipped
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const projectCalls = []
  let closed = 0
  const store = {
    updateProject(id, patch) { projectCalls.push({ id, patch }) },
    createProject() { return 'custom_new' },
    moveProject() {}
  }
  const snapshot = {
    activeId: 'fav_1',
    projects: [
      { id: 'control', kind: 'control', name: '控制室', icon: '◈', hidden: false },
      { id: 'fav_1', kind: 'collection', name: '厨房', icon: '🍳', hidden: false }
    ]
  }
  const managerElement = harness.React.createElement(statefulModule.__test.components.ProjectManager, {
    t,
    store,
    snapshot,
    onOpen() {},
    onClose() { closed += 1 }
  })
  let tree = harness.render(managerElement)
  const nameInputs = () => findElements(tree, (el) => el.props.className === 'bn-project-name-input')
  const iconInputs = () => findElements(tree, (el) => el.props.className === 'bn-project-icon-input')
  assert.equal(nameInputs().length, 2, 'every project row keeps a rename field')
  assert.equal(nameInputs()[1].props.value, '厨房')

  nameInputs()[1].props.onChange({ target: { value: ' 新厨房 ' } })
  tree = harness.render(managerElement)
  const enterEvent = { key: 'Enter', prevented: 0, preventDefault() { this.prevented += 1 }, stopPropagation() {} }
  nameInputs()[1].props.onKeyDown(enterEvent)
  tree = harness.render(managerElement)
  assert.equal(enterEvent.prevented, 1, 'Enter consumes the key instead of submitting a form')
  assert.deepEqual(plain(projectCalls), [{ id: 'fav_1', patch: { name: '新厨房' } }], 'Enter saves once, trimmed')
  assert.equal(nameInputs()[1].props.value, '新厨房', 'the field shows the committed value')
  assert.ok(renderNode(tree).text.includes(t('projectSaved')), 'the row reports the inline saved state')

  nameInputs()[1].props.onChange({ target: { value: '临时名字' } })
  tree = harness.render(managerElement)
  const escapeEvent = { key: 'Escape', stopped: 0, preventDefault() {}, stopPropagation() { this.stopped += 1 } }
  nameInputs()[1].props.onKeyDown(escapeEvent)
  tree = harness.render(managerElement)
  assert.equal(escapeEvent.stopped, 1, 'Escape is consumed by the field so the dialog stays open')
  assert.equal(closed, 0, 'Escape in a rename field must not close the project manager')
  assert.equal(nameInputs()[1].props.value, '新厨房', 'Escape restores the last saved value')
  assert.equal(projectCalls.length, 1, 'Escape never writes')

  nameInputs()[1].props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  tree = harness.render(managerElement)
  assert.equal(projectCalls.length, 1, 'an unchanged value is not written again')

  iconInputs()[1].props.onChange({ target: { value: '🍜' } })
  tree = harness.render(managerElement)
  iconInputs()[1].props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
  tree = harness.render(managerElement)
  assert.deepEqual(plain(projectCalls[1]), { id: 'fav_1', patch: { icon: '🍜' } }, 'the icon field commits on Enter too')
}

// ---------------------------------------------------------------------------
// plugin page: the bundle config cell hosts the real settings form and the
// detail action stays silent for every other package.
// ---------------------------------------------------------------------------
{
  const pageApi = async (action) => {
    if (action === 'bootstrap') return { gates: bootstrap.gates, workspace: bootstrap.workspace, watch: null }
    if (action === 'get_watch_rules') {
      return {
        rules: { enabled: false, mode: 'allowlist', folders: {}, maxPerRun: 2, schedule: null },
        status: { enabled: false, running: false, nextRunAt: null, lastCycle: null, folders: {} },
        folders: []
      }
    }
    return {}
  }
  assert.equal(H.pluginSubjectIsOurs({ kind: 'bundle', pkg: { name: 'dsh-zhiku' } }), true, 'our bundle is recognised')
  assert.equal(H.pluginSubjectIsOurs({ kind: 'bundle', pkg: { name: 'other-plugin' } }), false, 'another bundle is not ours')
  assert.equal(H.pluginSubjectIsOurs({ kind: 'bundle', pkg: { name: 'dsh-zhiku-extra' } }), false, 'a prefix is not the package')
  assert.equal(H.pluginSubjectIsOurs({ kind: 'skill', pkg: { name: 'dsh-zhiku' } }), false, 'only bundle subjects qualify')
  assert.equal(H.pluginSubjectIsOurs(null), false, 'a missing subject never throws')
  assert.equal(H.pluginSubjectIsOurs(), false)

  const cell = C.BundleSettingsCell({ t, api: pageApi, view: 'page' })
  assert.equal(cell.props['data-plugin-config'], 'dsh-zhiku', 'the config cell carries the scroll anchor')
  assert.equal(findElements(cell, (el) => el.type === C.GateSettings).length, 1, 'the cell reuses GateSettings instead of a second form')
  const summary = C.BundleSettingsCell({ t, api: pageApi, view: 'summary' })
  assert.equal(summary.type, 'span', 'the summary projection stays a one-liner')
  assert.equal(renderNode(summary).text, t('pluginSettingsSummary'))
  assert.equal(findElements(summary, (el) => el.type === C.GateSettings).length, 0, 'the summary never mounts the whole form')

  const action = C.PluginSettingsAction({ t, subject: { kind: 'bundle', pkg: { name: 'dsh-zhiku' } } })
  const actionButton = findElements(action, (el) => el.type === 'button')[0]
  assert.ok(actionButton, 'our bundle page gets a settings button')
  assert.equal(renderNode(actionButton).text, t('pluginSettingsOpen'))
  assert.equal(actionButton.props.title, t('pluginSettingsOpen'))
  assert.equal(actionButton.props['aria-label'], t('pluginSettingsOpen'))

  // The click scrolls the config cell into view; no panel and no second page.
  const scrolled = []
  const savedQuery = sandbox.document.querySelector
  const savedScroll = { scrollIntoView: null }
  sandbox.document.querySelector = (selector) => {
    scrolled.push(selector)
    return {
      scrollIntoView(options) {
        savedScroll.scrollIntoView = options
      }
    }
  }
  actionButton.props.onClick()
  sandbox.document.querySelector = savedQuery
  assert.deepEqual(scrolled, ['[data-plugin-config="dsh-zhiku"]'], 'the action targets its own config cell')
  assert.deepEqual(plain(savedScroll.scrollIntoView), { block: 'start', behavior: 'smooth' })

  // A missing cell is a no-op, never a crash.
  sandbox.document.querySelector = () => null
  actionButton.props.onClick()
  sandbox.document.querySelector = savedQuery
  assert.equal(C.PluginSettingsAction({ t, subject: { kind: 'bundle', pkg: { name: 'other' } } }), null, 'other bundles render no control')
  assert.equal(C.PluginSettingsAction({ t, subject: { kind: 'skill', pkg: { name: 'dsh-zhiku' } } }), null)
  assert.equal(C.PluginSettingsAction({ t, subject: null }), null)
}

// ---------------------------------------------------------------------------
// overview numbers are shortcuts: every stat is a keyboard-reachable button
// that lands on the notes tab (and applies its filter where it has one).
// ---------------------------------------------------------------------------
{
  const calls = []
  const overviewProps = {
    t,
    notes: summaries.map((entry) => H.normalizeSummary(entry)),
    boot: { status: 'ready', data: bootstrap, error: null },
    gates: bootstrap.gates,
    tasks: [],
    stats: { pending: 3, divergence: 1, anchors: 9 },
    onOpenNote() {},
    onSelectTab: (tab) => calls.push(['tab', tab]),
    onSelectFilter: (filter) => calls.push(['filter', filter])
  }
  const overviewEl = C.OverviewTab(overviewProps)
  const statButtons = findElements(overviewEl, (el) => el.type === 'button' && el.props.className === 'bn-stat bn-stat--action')
  assert.equal(statButtons.length, 4, 'all four overview numbers are buttons')
  for (const button of statButtons) {
    assert.equal(button.props.type, 'button', 'a stat button never submits a form')
    assert.ok(renderNode(button).text.length > 0, 'a stat button keeps its label, value and unit')
  }
  statButtons[0].props.onClick()
  statButtons[1].props.onClick()
  statButtons[2].props.onClick()
  statButtons[3].props.onClick()
  assert.deepEqual(plain(calls), [
    ['tab', 'notes'],
    ['tab', 'notes'], ['filter', 'pending'],
    ['tab', 'notes'], ['filter', 'divergence'],
    ['tab', 'notes']
  ], 'notes/anchors open the notes tab; pending and divergence also set their filter')
  // The callbacks are optional: a host-less render must not throw.
  const bare = C.OverviewTab(Object.assign({}, overviewProps, { onSelectTab: undefined, onSelectFilter: undefined }))
  findElements(bare, (el) => el.type === 'button' && el.props.className === 'bn-stat bn-stat--action')[1].props.onClick()
  auditButtons(renderNode(bare).buttons, 'overview stats')
}

// ---------------------------------------------------------------------------
// stat shortcuts: each number carries the button skin and a visible focus ring
// ---------------------------------------------------------------------------
{
  // The stat shortcut styling exists and is reachable by keyboard.
  assert.ok(css.includes('.bn-stat--action{display:block;width:100%;text-align:left;font:inherit;color:inherit;cursor:pointer'), 'a stat shortcut resets the button skin')
  assert.ok(css.includes('.bn-stat--action:focus-visible{outline:2px solid var(--bn-red)'), 'a stat shortcut has a visible focus ring')
  assert.ok(css.includes(".bn-stat--action .bn-stat-hint::after{content:' →'"), 'a stat shortcut hints that it navigates')
  assert.ok(css.includes('.bn-kb-row:hover .bn-kb-go{color:var(--bn-red)'), 'index rows respond to hover')
  assert.ok(css.includes('.bn-kb-row:focus-visible{outline:2px solid var(--bn-red)'), 'index rows are keyboard visible')
}

// ---------------------------------------------------------------------------
// paper shell: left rail routes pages, the settings page carries the
// default-expand switch, the template modal is a labelled dialog, and the
// single Esc stack orders palette → template → selection → drawer.
// ---------------------------------------------------------------------------
{
  assert.equal(H.escapeLayerTarget({ settingsOpen: true, paletteOpen: true, layoutOpen: true }), 'settings', 'the legacy settings sheet key stays at the top of the stack')
  assert.equal(H.escapeLayerTarget({ settingsOpen: false, paletteOpen: true }), 'palette', 'a closed sheet stays out of the stack')
  assert.equal(H.escapeLayerTarget({ paletteOpen: true, tplEditorOpen: true }), 'palette', 'the palette closes before a template modal')
  assert.equal(H.escapeLayerTarget({ tplEditorOpen: true, projectManageOpen: true }), 'template', 'the template modal closes before the manager dialog it covers')
  assert.equal(H.escapeLayerTarget({ journalOpen: true, tplEditorOpen: true }), 'journal', 'the journal modal closes before the template modal')
  assert.equal(H.escapeLayerTarget({ tplEditorOpen: true, layoutOpen: true }), 'template', 'the template editor is a modal above the old layout layer')
  assert.equal(H.escapeLayerTarget({ selectionOpen: true, sideDrawer: true }), 'selection', 'the selection toolbar closes before the navigation drawer')
  assert.equal(H.escapeLayerTarget({ sideDrawer: true }), 'sideDrawer', 'the narrow navigation drawer closes before the workbench itself')
  assert.equal(H.escapeLayerTarget({ sideDrawer: false, selectionOpen: false }), null, 'closed new layers are ignored')

  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const shellApi = createWorkbenchApi({ calls })
  const element = harness.React.createElement(statefulModule.__test.components.Workbench, {
    t,
    api: shellApi,
    focusNative: () => ({ ok: true }),
    overlay: true,
    onClose() {}
  })
  let tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  const pagesEl = () => findElements(tree, (el) => el.props.className === 'bn-pages')[0]
  const navButton = (page) => findElements(tree, (el) => el.type === 'button' && el.props['data-nav'] === page)[0]
  assert.ok(navButton('kb') && navButton('library') && navButton('templates') && navButton('settings'), 'the rail carries the four page entries')
  assert.equal(pagesEl().props['data-page'], 'read', 'the shell opens on the read page')
  assert.ok(calls.some((call) => call.action === 'bootstrap'), 'the shell loads bootstrap once')
  assert.ok(calls.some((call) => call.action === 'account_status'), 'the account card reads account_status honestly')
  assert.ok(renderNode(tree).text.includes(t('pbiAccountLoggedOut')), 'a signed-out account shows 未登录 on the card')
  assert.ok(!renderNode(tree).text.includes(t('pbiAccountNormal')), 'a signed-out account never shows the signed-in line')

  // Route to settings from the rail.
  navButton('settings').props.onClick()
  tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  assert.equal(pagesEl().props['data-page'], 'settings', 'the settings entry routes to the settings page')
  assert.ok(renderNode(tree).text.includes(t('pbiSetLead')), 'the settings page renders its lead copy')
  assert.ok(findElements(tree, (el) => el.props.className === 'bn-page bn-pg-settings').length === 1, 'settings is one page section')
  const secNodes = (key) => findElements(tree, (el) => el.props['data-settings-section'] === key)
  assert.equal(findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.split(' ').indexOf('bn-set-sec') >= 0).length, 10, 'the page owns two top-level blocks plus eight nested sub-groups')
  assert.deepEqual(findElements(tree, (el) => el.props['data-settings-section']).map((el) => el.props['data-settings-section']), ['account', 'account.write', 'account.watch', 'notes', 'editorial', 'reading', 'transcript', 'evidence', 'snapshot', 'notes.workspace'], 'account block leads with the account-write grant before scheduled watch; notes block holds editorial, reading, transcript, evidence, snapshot and workspace')
  const accountSection = secNodes('account')[0]
  assert.ok(accountSection.props.className.split(' ').includes('is-featured') && !accountSection.props.className.split(' ').includes('is-nested'), 'account block is a featured top-level section')
  assert.equal(accountSection.props['data-open'], 'true', 'account block starts open')
  assert.ok(!secNodes('notes')[0].props.className.includes('is-nested') && secNodes('notes')[0].props['data-open'] === 'true', 'notes block is a non-nested top-level section open by default')
  assert.equal(secNodes('reading')[0].props['data-open'], 'false', 'reading nested group starts folded')
  assert.ok(secNodes('reading')[0].props.className.includes('is-nested'), 'reading is nested inside notes')
  assert.equal(findElements(tree, (el) => el.props['data-account-tools'] === 'true').length, 0, 'signed-out settings hides sync CTA until signed in, showing the login card alone')
  assert.equal(findElements(secNodes('account.write')[0], (el) => el.props['data-setting'] === 'gate-accountWrites').length, 1, 'accountWrites switch lives inside account.write')
  assert.equal(findElements(secNodes('snapshot')[0], (el) => el.props['data-setting'] === 'gate-allowDownloads').length, 1, 'allowDownloads switch lives inside snapshot')
  assert.equal(findElements(secNodes('editorial')[0], (el) => el.props['data-setting'] === 'gate-noteMaking').length, 1, 'noteMaking switch lives inside editorial')
  assert.equal(findElements(tree, (el) => el.props['data-setting'] === 'gate-accountWrites').length, 1, 'accountWrites switch is not duplicated elsewhere on the page')
  assert.ok(findElements(tree, (el) => el.props.className === 'bn-settings-watch').length === 1, 'the embedded settings keep the watch section mounted while collapsed')

  // Default-expand switch: local + tolerated set_settings call.
  const receiptSwitch = () => findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'receiptDefaultOpen')[0]
  assert.ok(receiptSwitch(), 'the reading group carries the default-expand switch')
  assert.equal(receiptSwitch().props['aria-checked'], 'true', 'the default-expand switch starts on')
  receiptSwitch().props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(receiptSwitch().props['aria-checked'], 'false', 'clicking the switch turns it off')
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).receiptDefaultOpen, false, 'the switch is stored in bili-notes.ui.v1')
  assert.ok(calls.some((call) => call.action === 'set_settings' && call.payload && call.payload.receiptDefaultOpen === false), 'the switch also asks the backend set_settings (tolerated when absent)')
  receiptSwitch().props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(receiptSwitch().props['aria-checked'], 'true', 'the switch toggles back on')
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).receiptDefaultOpen, true)

  // Default-open-chat switch: same backend-first contract as the receipt switch.
  const chatSwitch = () => findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'chatDefaultOpen')[0]
  assert.ok(chatSwitch(), 'the reading group carries the default-open-chat switch')
  assert.equal(chatSwitch().props['aria-checked'], 'true', 'opening the chat on entry starts on')
  chatSwitch().props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.equal(chatSwitch().props['aria-checked'], 'false', 'clicking the chat switch turns it off')
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).chatDefaultOpen, false, 'the chat switch is stored in bili-notes.ui.v1')
  assert.ok(calls.some((call) => call.action === 'set_settings' && call.payload && call.payload.chatDefaultOpen === false), 'the chat switch also persists through set_settings')
  chatSwitch().props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.equal(chatSwitch().props['aria-checked'], 'true', 'the chat switch toggles back on')
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).chatDefaultOpen, true)

  // Snapshot switches are live: they persist through set_settings and reflect the response.
  const snapSwitch = (key) => findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === key)[0]
  assert.ok(snapSwitch('enabled') && snapSwitch('videoBackup'), 'both snapshot switches are visible')
  assert.notEqual(snapSwitch('enabled').props.disabled, true, 'snapshot switches are enabled, not pending')
  assert.equal(snapSwitch('videoBackup').props['aria-checked'], 'true', 'video backup starts on')
  const settingsCallsBefore = calls.length
  snapSwitch('videoBackup').props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.slice(settingsCallsBefore).some((call) => call.action === 'set_settings' && call.payload && call.payload.snapshot && call.payload.snapshot.videoBackup === false), 'toggling asks the backend set_settings with the snapshot patch')
  assert.equal(snapSwitch('videoBackup').props['aria-checked'], 'false', 'the switch reflects the saved value')
  snapSwitch('videoBackup').props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.equal(snapSwitch('videoBackup').props['aria-checked'], 'true', 'toggling back restores the switch')
  // The obsolete "default view when opening" row is gone.
  assert.ok(!renderNode(tree).text.includes('打开笔记时的默认视图'), 'the obsolete default-view row is removed from settings')
  // Video backup quality is a real choice that persists through set_settings.
  const qualitySelect = () => findElements(tree, (el) => el.type === 'select' && el.props['data-setting'] === 'videoQuality')[0]
  assert.ok(qualitySelect(), 'video backup quality select exists')
  assert.equal(qualitySelect().props.value, 'space', 'quality defaults to space saver')
  const qualityCallsBefore = calls.length
  qualitySelect().props.onChange({ target: { value: 'hd' } })
  await settle()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.slice(qualityCallsBefore).some((call) => call.action === 'set_settings' && call.payload && call.payload.snapshot && call.payload.snapshot.videoQuality === 'hd'), 'choosing quality sends snapshot.videoQuality')
  assert.equal(qualitySelect().props.value, 'hd', 'the quality select reflects the saved value')
  snapSwitch('videoBackup').props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.equal(qualitySelect().props.disabled, true, 'quality is disabled while video backup is off')
  snapSwitch('videoBackup').props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  // Hot-comment capture is a number input (1-100), committed only by Enter or the visible Save button.
  const hotInput = () => findElements(tree, (el) => el.type === 'input' && el.props['data-setting'] === 'hotCommentsLimit')[0]
  const hotSave = () => findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'hotCommentsLimitSave')[0]
  assert.ok(hotInput(), 'hot-comment limit is a real input')
  assert.equal(hotInput().props.value, '100', 'hot-comment input starts from the saved value')
  assert.ok(hotSave(), 'the hot-comment row exposes an explicit Save button')
  assert.equal(hotInput().props.onBlur, undefined, 'leaving the field never saves silently')
  hotInput().props.onChange({ target: { value: '37' } })
  tree = harness.render(element)
  assert.equal(calls.filter((call) => call.action === 'set_settings' && call.payload && call.payload.snapshot && call.payload.snapshot.hotCommentsLimit === 37).length, 0, 'editing alone sends nothing')
  hotInput().props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await settle()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.some((call) => call.action === 'set_settings' && call.payload && call.payload.snapshot && call.payload.snapshot.hotCommentsLimit === 37), 'Enter commits a valid hot-comment limit')
  assert.equal(hotInput().props.value, '37', 'the input shows the saved limit')
  assert.ok(renderNode(tree).text.includes(t('pbiSetSavedShort')), 'a successful save shows the inline Saved note')
  hotInput().props.onChange({ target: { value: '0' } })
  tree = harness.render(element)
  const invalidCallsBefore = calls.length
  hotSave().props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(calls.slice(invalidCallsBefore).filter((call) => call.action === 'set_settings' && call.payload && call.payload.snapshot && call.payload.snapshot.hotCommentsLimit === 0).length, 0, 'an out-of-range limit is never sent')
  assert.equal(hotInput().props.value, '0', 'the invalid draft stays in the field so it can be corrected')
  assert.ok(renderNode(tree).text.includes(t('pbiSetSnapHotInvalid')), 'the invalid draft shows the reason right in the row')
  hotInput().props.onChange({ target: { value: '37' } })
  tree = harness.render(element)
  const cleanup = findElements(tree, (el) => el.props['data-setting'] === 'cleanup')[0]
  assert.ok(cleanup, 'the cleanup entry stays reachable')
  const cleanupCallsBefore = calls.length
  cleanup.props.onClick()
  tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  const pruneModal = () => findElements(tree, (el) => el.props.className === 'bn-pg-modal bn-prune-modal')[0]
  assert.ok(pruneModal(), 'cleanup opens the prune confirm dialog')
  assert.equal(pruneModal().props.role, 'dialog', 'prune dialog is a dialog')
  assert.equal(pruneModal().props['aria-modal'], 'true', 'prune dialog is modal')
  assert.ok(calls.slice(cleanupCallsBefore).some((call) => call.action === 'prune_snapshots' && call.payload && call.payload.confirm === undefined), 'cleanup first asks prune_snapshots for a dry-run preview')
  assert.ok(!calls.slice(cleanupCallsBefore).some((call) => call.action === 'prune_snapshots' && call.payload && call.payload.confirm === true), 'opening cleanup sends no destructive request')
  const pruneText = renderNode(pruneModal()).text
  assert.ok(pruneText.includes('共 1 个候选快照'), 'preview lists the candidate count')
  assert.ok(pruneText.includes('2 KB'), 'preview formats totals.bytes readably')
  assert.ok(pruneText.includes('BV1cZWu6ZENJ') && pruneText.includes('2026-10-01'), 'preview lists a candidate summary (bvid/time)')
  const pruneConfirm = findElements(pruneModal(), (el) => el.type === 'button' && el.props['data-action'] === 'prune-confirm')[0]
  assert.ok(pruneConfirm && pruneConfirm.props.disabled === false, 'preview offers a confirm button')
  pruneConfirm.props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.some((call) => call.action === 'prune_snapshots' && call.payload && call.payload.confirm === true), 'confirm calls prune_snapshots with confirm: true')
  assert.equal(pruneModal(), undefined, 'a successful cleanup closes the dialog')
  assert.ok(renderNode(tree).text.includes(t('pbiSetSnapCleanupDone').replace('{n}', '1').replace('{size}', '2 KB')), 'cleanup toasts the deleted count and freed size')
  assert.ok(calls.slice(cleanupCallsBefore).some((call) => call.action === 'bootstrap'), 'cleanup refreshes bootstrap after deleting')

  // An already-empty preview offers no confirm button and says so.
  {
    const emptyHarness = createHarness()
    activeHarness = emptyHarness
    const emptyApi = createWorkbenchApi({ prune: { ok: true, dryRun: true, retentionDays: 30, candidates: [], totals: { count: 0, bytes: 0 }, deleted: [] } })
    const emptyEl = emptyHarness.React.createElement(statefulModule.__test.components.CleanupModal, { t, api: emptyApi, notify() {}, onClose() {}, onChanged() {} })
    let emptyTree = emptyHarness.render(emptyEl)
    await settle()
    await settle()
    emptyTree = emptyHarness.render(emptyEl)
    assert.ok(renderNode(emptyTree).text.includes(t('pbiSetSnapCleanupEmpty')), 'an empty preview says there is nothing to clean up')
    assert.equal(findElements(emptyTree, (el) => el.props['data-action'] === 'prune-confirm').length, 0, 'an empty preview renders no confirm button')
    activeHarness = harness
  }

  // 0.7 has one sidebar entry, so the settings page offers no entry switch;
  // the retired key is dropped at startup instead.
  assert.equal(findElements(tree, (el) => el.props['data-entry-mode']).length, 0, 'settings no longer offers a second entry mode')
  storage.set('bili-notes.entry.v1', 'legacy')
  assert.equal(clientModule.__test.entryModeOf, undefined, 'the entry-mode helper is gone with the dock')
  storage.delete('bili-notes.entry.v1')

  // Journal modal: opened from settings, reads get_account_journal, Esc closes it.
  const journalBtn = findElements(tree, (el) => el.props['data-action'] === 'open-write-journal')[0]
  assert.ok(journalBtn, 'settings exposes the write journal entry')
  journalBtn.props.onClick()
  tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  const journalModal = () => findElements(tree, (el) => el.props.className === 'bn-pg-modal bn-j-modal')[0]
  assert.ok(journalModal(), 'the journal entry opens the journal dialog')
  assert.ok(calls.some((call) => call.action === 'get_account_journal'), 'the journal dialog reads get_account_journal')
  assert.ok(renderNode(journalModal()).text.includes(t('pbiJournalEmpty')), 'an empty journal states it is empty')
  for (const handler of Array.from(documentListeners.get('keydown') || [])) {
    handler({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  }
  tree = harness.render(element)
  assert.equal(journalModal(), undefined, 'Escape closes the journal dialog')
  assert.equal(pagesEl().props['data-page'], 'settings', 'closing the journal dialog stays on the settings page')

  // Templates page -> template editor dialog (real get_template, editable, saves).
  navButton('templates').props.onClick()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  assert.equal(pagesEl().props['data-page'], 'templates', 'the templates entry routes to the template page')
  assert.equal(findElements(tree, (el) => el.props['data-tpl-edit'] && el.type === 'button').length, 7, 'all seven built-in templates stay editable from their cards')
  assert.ok(findElements(tree, (el) => el.props['data-tpl-new'] === 'true').length === 1, 'the new-template card stays reachable')
  findElements(tree, (el) => el.props['data-tpl-edit'] === 'recipe')[0].props.onClick()
  tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  const modal = () => findElements(tree, (el) => el.props.className === 'bn-pg-modal')[0]
  assert.ok(modal(), '编辑 opens the template editor dialog')
  assert.equal(modal().props.role, 'dialog')
  assert.equal(modal().props['aria-modal'], 'true')
  assert.ok(renderNode(modal()).text.includes(t('pbiTplEditorEditable')), 'the editor explains that saving writes the template files')
  const editor = findElements(modal(), (el) => el.type === 'textarea' && el.props.className === 'bn-tpl-editor')[0]
  assert.equal(editor.props.readOnly, false, 'a loaded template is editable')
  assert.ok(String(editor.props.value).includes('"recipe"'), 'the editor shows the template JSON')
  const promptEditor = findElements(modal(), (el) => el.type === 'textarea' && el.props.className === 'bn-tpl-prompt-edit')[0]
  assert.ok(promptEditor && String(promptEditor.props.value).includes('时间码'), 'the prompt file is editable too')
  editor.props.onChange({ target: { value: String(editor.props.value).replace('做法型', '做法型 · 改') } })
  tree = harness.render(element)
  const saveBtn = findElements(modal(), (el) => el.type === 'button' && el.props['data-action'] === 'save-template')[0]
  assert.ok(saveBtn && saveBtn.props.disabled === false, 'the save button is enabled')
  const saveCallsBefore = calls.length
  saveBtn.props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  const savedCall = calls.slice(saveCallsBefore).find((call) => call.action === 'save_template')
  assert.ok(savedCall, 'saving calls save_template')
  assert.equal(savedCall.payload.id, 'recipe')
  assert.equal(savedCall.payload.baseVersion, 'sha256:smoke-template')
  assert.equal(savedCall.payload.template.name, '做法型 · 改')
  assert.ok(String(savedCall.payload.prompt).includes('时间码'))
  assert.ok(renderNode(modal()).text.includes(t('pbiTplEditorSaved')), 'a successful save reports it honestly')
  // Escape closes the template dialog first, leaving the workbench on the page.
  for (const handler of Array.from(documentListeners.get('keydown') || [])) {
    handler({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  }
  tree = harness.render(element)
  assert.equal(modal(), undefined, 'Escape closes the template dialog')
  assert.equal(pagesEl().props['data-page'], 'templates', 'Escape in the template dialog does not close the workbench or change page')

  // Back to the read page and check the four-view tablist swiches state.
  navButton('kb').props.onClick()
  tree = harness.render(element)
  assert.equal(pagesEl().props['data-page'], 'kb', 'the kb entry routes to the knowledge base page')
  assert.ok(renderNode(tree).text.includes(t('pbiKbLead')), 'the kb page renders its own lead copy')
  auditButtons(renderNode(tree).buttons, 'paper shell with kb page')

  assert.ok(css.includes('.bn-app{') || css.includes('.bn-root--paper .bn-app{'), 'the paper app frame has styles')
  assert.ok(css.includes('.bn-side{width:var(--bn-side-w,204px)'), 'the rail is driven by --bn-side-w')
  assert.ok(css.includes('.bn-top-seg{'), 'the view seg has its own rule')
  assert.ok(css.includes('.bn-rd-proof{'), 'the margin receipt card has its own rule')
  assert.ok(css.includes('.bn-rd-paper.is-margin-off .bn-rd-row{grid-template-columns:minmax(0,1fr)}'), 'collapsing the margin makes the row a single column')
  assert.ok(css.includes('.bn-side.is-collapsed{width:64px'), 'the collapsed rail is 64px')
  assert.ok(css.includes('.bn-rz-side{left:calc(var(--bn-side-w,204px) - 5px)}'), 'the side resize handle sits on the rail edge')
  assert.ok(!/\.bn-sheet\{[^}]*#[0-9a-f]{3,8}/i.test(css), 'the sheet must not hardcode a light surface')
}


// ---------------------------------------------------------------------------
// M4 · main page shell, unified reading entry and the no-conversation fallback
// ---------------------------------------------------------------------------
{
  // Leaving a reading page for its origin is a pure UI patch.
  assert.equal(H.returnFromReadPatch({ page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' }), null, 'a list page needs no read-origin patch')
  assert.deepEqual(plain(H.returnFromReadPatch({ page: 'read', readOrigin: { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' } })), { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' }, 'a favorite origin restores its collection and filter')
  assert.deepEqual(plain(H.returnFromReadPatch({ page: 'read', readOrigin: { page: 'kb', libraryCollectionId: 'fav_1', libraryFilter: 'wait' } })), { page: 'kb' }, 'a kb origin returns to the aggregate page')
  assert.deepEqual(plain(H.returnFromReadPatch({})), null, 'a missing state never throws')
  assert.ok(css.includes('padding-top:var(--dsh-frame-top-clearance,0px)'), 'the main shell consumes the host top clearance')
  assert.ok(css.includes('padding-left:var(--dsh-frame-leading-clearance,0px)'), 'the main shell consumes the host leading clearance')

  // Wait probe: no root resolves false without hanging.
  const conversationQuery = sandboxDocument.querySelectorAll
  sandboxDocument.querySelectorAll = () => []
  try {
    assert.equal(await H.waitForConversationReady(0), false, 'without a conversation the wait resolves false immediately')
  } finally {
    sandboxDocument.querySelectorAll = conversationQuery
  }

  // 1) main surface, no conversation: reading stays in the main panel (A-2)
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb' }))
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const mainApi = createWorkbenchApi({ calls })
  const hostPanels = []
  const mainExitCalls = []
  let splitOpens = 0
  const mainSplit = {
    snapshot: () => ({ active: false, busy: false, chatW: 340, geom: null }),
    subscribe: () => () => {},
    open: async () => { splitOpens += 1; return { ok: true, active: true } },
    close: () => ({ ok: true, active: false }),
    setChatW() {}
  }
  sandboxDocument.querySelectorAll = () => []
  const mainEl = harness.React.createElement(statefulModule.__test.components.Workbench, {
    t, api: mainApi, focusNative: () => ({ ok: true }),
    surface: 'main', overlay: false, split: mainSplit,
    selectHostPanel: (id) => { hostPanels.push(id); return true },
    onClose: () => { mainExitCalls.push('exit') },
    readerWaitMs: 0,
    quoteToChat: () => ({ ok: true }),
    canQuote: () => true,
    canAskNative: () => true
  })
  let mainTree = harness.render(mainEl)
  for (let i = 0; i < 4; i += 1) { await settle(); mainTree = harness.render(mainEl) }
  const mainRoot = findElements(mainTree, (node) => typeof node.props.className === 'string' && node.props.className.includes('bn-root bn-root--paper'))[0]
  assert.ok(mainRoot, 'the workbench renders its root')
  assert.ok(mainRoot.props.className.includes('bn-shell'), 'the main surface carries the shell class')
  assert.equal(mainRoot.props['data-surface'], 'main')
  assert.equal(mainRoot.props['data-panel'], 'zhiku')
  const mainExitButton = () => findElements(mainTree, (node) => node.type === 'button' && node.props['data-exit'] === 'true')[0]
  assert.ok(mainExitButton(), 'the main surface keeps the close Zhiku button even when the chat is collapsed')
  assert.ok(renderNode(mainExitButton()).text.includes(t('overlayClose')), 'the main-surface exit names 关闭知库')
  assert.equal(findElements(mainTree, (node) => node.props['data-top'] === 'ask-native').length, 0, 'the main surface has no native ask entry')
  assert.equal(findElements(mainTree, (node) => node.type === 'aside' && hasClass(node, 'bn-side')).length, 1, 'the main surface renders the same rail')
  // go to the library and open a note
  findElements(mainTree, (node) => node.type === 'button' && node.props['data-nav'] === 'library')[0].props.onClick()
  mainTree = harness.render(mainEl)
  for (let i = 0; i < 3; i += 1) { await settle(); mainTree = harness.render(mainEl) }
  const openRow = findElements(mainTree, (node) => node.type === 'button' && node.props['data-open-note'] === normalized.id)[0]
  assert.ok(openRow, 'the library lists the note')
  openRow.props.onClick()
  mainTree = harness.render(mainEl)
  for (let i = 0; i < 6; i += 1) { await settle(); mainTree = harness.render(mainEl) }
  const storedAfterOpen = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(storedAfterOpen.page, 'read', 'clicking a note enters the reader')
  assert.deepEqual(plain(hostPanels), [], 'opening a note in the page shell does not touch the host panel')
  assert.equal(splitOpens, 0, 'the native split is never opened by reading a note')
  assert.equal(findElements(mainTree, (node) => typeof node.props.className === 'string' && node.props.className.includes('bn-rd-paper')).length, 1, 'the reader renders in place inside the main panel')
  assert.ok(mainExitButton(), 'the in-place reader still keeps the close Zhiku button')
  mainExitButton().props.onClick()
  assert.deepEqual(plain(mainExitCalls), ['exit'], 'the main-surface close button asks the host to exit Zhiku')
  const fallbackCrumbs = findElements(mainTree, (node) => node.type === 'button' && hasClass(node, 'bn-top-crumb-link'))
  assert.equal(fallbackCrumbs.length, 3, 'the fallback reader keeps the full breadcrumb')
  assert.equal(fallbackCrumbs[0].props['data-crumb'], 'kb')
  assert.equal(fallbackCrumbs[1].props['data-crumb-source'], 'bilibili')
  assert.equal(fallbackCrumbs[2].props['data-crumb-scope'], 'all')
  assert.equal(findElements(mainTree, (node) => hasClass(node, 'bn-top-crumb-title'))[0].props.title, normalized.title, 'the fallback reader keeps the note title')
  assert.equal(findElements(mainTree, (node) => node.props['data-set-view']).length, 4, 'all four read views are available in the fallback')
  assert.equal(findElements(mainTree, (node) => node.props['data-tool'] === 'margin').length, 1, 'the fallback keeps the paper reading tools')
  sandboxDocument.querySelectorAll = conversationQuery
  storage.delete('bili-notes.ui.v1')

  // 2) main surface with a ready conversation: reading still stays in place
  const okHarness = createHarness()
  activeHarness = okHarness
  const okPanels = []
  let okOpens = 0
  const okSplit = {
    snapshot: () => ({ active: false, busy: false, chatW: 340, geom: null }),
    subscribe: () => () => {},
    open: async () => { okOpens += 1; return { ok: true, active: true } },
    close: () => ({ ok: true, active: false }),
    setChatW() {}
  }
  try {
    const okEl = okHarness.React.createElement(statefulModule.__test.components.Workbench, {
      t, api: mainApi, focusNative: () => ({ ok: true }),
      surface: 'main', overlay: false, split: okSplit,
      selectHostPanel: (id) => { okPanels.push(id); return true },
      readerWaitMs: 0
    })
    let okTree = okHarness.render(okEl)
    for (let i = 0; i < 4; i += 1) { await settle(); okTree = okHarness.render(okEl) }
    findElements(okTree, (node) => node.type === 'button' && node.props['data-nav'] === 'library')[0].props.onClick()
    okTree = okHarness.render(okEl)
    for (let i = 0; i < 3; i += 1) { await settle(); okTree = okHarness.render(okEl) }
    findElements(okTree, (node) => node.type === 'button' && node.props['data-open-note'] === normalized.id)[0].props.onClick()
    for (let i = 0; i < 4; i += 1) { await settle(); okTree = okHarness.render(okEl) }
    assert.deepEqual(plain(okPanels), [], 'a ready conversation is not forced open by reading a note')
    assert.equal(okOpens, 0, 'the native split opens only from the chat toggle')
    const okStored = JSON.parse(storage.get('bili-notes.ui.v1'))
    assert.equal(okStored.page, 'read', 'the main shell lands on the reading page')
    assert.equal(okStored.activeNoteId, normalized.id, 'the main shell lands on the chosen note')
  } finally {
    storage.delete('bili-notes.ui.v1')
  }

  // 3) overlay exit vs chat collapse are distinct: both close the split, but
  //    only exit leaves Zhiku; collapse returns to the full-width page shell.
  let splitClosed = 0
  let onExitCalls = 0
  let onCollapseCalls = 0
  const closingSplit = {
    snapshot: () => ({ active: true, busy: false, chatW: 340, geom: { left: 0, top: 0, width: 900, height: 700 } }),
    subscribe: () => () => {},
    close: () => { splitClosed += 1; return { ok: true, active: false } },
    setChatW() {}
  }
  const closingEl = C.OverlayShell({
    t, api: mainApi, split: closingSplit,
    onExit: () => { onExitCalls += 1 },
    onCollapseChat: () => { onCollapseCalls += 1 }
  })
  const closingWorkbench = findElements(closingEl, (node) => node.type === C.Workbench)[0]
  assert.ok(closingWorkbench, 'the overlay renders the workbench')
  closingWorkbench.props.onClose()
  assert.equal(splitClosed, 1, 'exiting Zhiku restores the native split first')
  assert.equal(onExitCalls, 1, 'closing Zhiku calls the real exit hand-off')
  assert.equal(onCollapseCalls, 0, 'closing Zhiku is not mistaken for collapsing the chat')
  closingWorkbench.props.onCollapseChat()
  assert.equal(splitClosed, 2, 'collapsing the chat also restores the native split')
  assert.equal(onCollapseCalls, 1, 'the chat toggle collapses back to the full-width shell')
  assert.equal(onExitCalls, 1, 'collapsing the chat does not exit Zhiku')
}

// ---------------------------------------------------------------------------
// C direction: inline receipt, layout modes, focus helpers, backend contracts
// ---------------------------------------------------------------------------
{
  const openLayout = Object.assign({}, layout, {
    selectedClaimId: "claim_2",
    selectedAnchorId: "anchor_2",
    receiptOpenId: "claim_2"
  })
  const openTree = expand(ReactFake.createElement(C.ReadingView, Object.assign({}, readingProps, { layout: openLayout })))
  const receipts = findElements(openTree, (el) => el.type === "section" && hasClass(el, "bn-receipt"))
  assert.equal(receipts.length, 1, "one claim owns the only receipt")
  assert.equal(receipts[0].props.id, "bn-receipt-claim_2")
  assert.equal(receipts[0].props.role, "region", "the receipt is a labelled region")
  assert.equal(receipts[0].props["aria-label"], t("receiptTitle") + " No.02")
  assert.equal(receipts[0].props.tabIndex, -1, "the receipt can take focus when opened")
  const receiptText = renderNode(receipts[0]).text
  for (const needle of ["No. 02", "已核", "干辣椒先煮十分钟", "逐字引用", "弹幕", "评论", "原片", "收起证据卡"]) {
    assert.ok(receiptText.includes(needle), "receipt missing: " + needle)
  }
  assert.ok(!receiptText.includes("同秒没有字幕"), "a duplicated quote must not turn into an empty subtitle group")
  assert.ok(!receiptText.includes("contextSubtitleHit"), "internal field names never reach the receipt")
  const openToggle = findElements(openTree, (el) => el.type === "button" && el.props["aria-controls"] === "bn-receipt-claim_2")[0]
  assert.ok(openToggle, "the claim row owns the receipt toggle")
  assert.equal(openToggle.props["aria-expanded"], "true")
  assert.equal(openToggle.props.id, "bn-receipt-toggle-claim_2", "the toggle has a stable id for focus return")
  assert.ok(openToggle.props.onClick, "the toggle is a real control")

  const closedTree = expand(ReactFake.createElement(C.ReadingView, Object.assign({}, readingProps, {
    layout: Object.assign({}, openLayout, { receiptOpenId: null })
  })))
  assert.equal(findElements(closedTree, (el) => el.type === "section" && hasClass(el, "bn-receipt")).length, 0, "a closed receipt renders nothing")
  const closedToggle = findElements(closedTree, (el) => el.type === "button" && el.props["aria-controls"] === "bn-receipt-claim_2")[0]
  assert.equal(closedToggle.props["aria-expanded"], "false")

  // A claim with no anchor/evidence must say so instead of inventing rows.
  const emptyTree = expand(ReactFake.createElement(C.ReadingView, Object.assign({}, readingProps, {
    layout: Object.assign({}, layout, { selectedClaimId: "claim_5", selectedAnchorId: null, receiptOpenId: "claim_5" })
  })))
  const emptyReceipt = findElements(emptyTree, (el) => el.type === "section" && hasClass(el, "bn-receipt"))[0]
  assert.ok(emptyReceipt, "the empty claim still opens an honest receipt")
  assert.ok(renderNode(emptyReceipt).text.includes(t("receiptNoEvidence")), "the receipt says there is no row-by-row evidence")
  assert.equal(findElements(emptyReceipt, (el) => hasClass(el, "bn-receipt-row")).length, 0, "no evidence rows are invented")
  assert.ok(renderNode(emptyReceipt).text.includes(t("contextPending")), "the pending reason stays visible")

  // The receipt and the context pane read one projection.
  const ev = H.evidenceOf(normalized, normalized.claims[1], normalized.anchors[1])
  assert.equal(ev.anchor.id, "anchor_2")
  assert.deepEqual(plain(ev.subtitleRows.map((row) => row.text)), ["干辣椒先煮十分钟，煮到能一捏就烂，再舂成糍粑辣椒。"])
  assert.equal(ev.danmakuRows.length, 2)
  assert.equal(ev.commentRows.length, 1)
  assert.deepEqual(plain(ev.tiers.map((tier) => tier.level)), ["original", "official", "third_party", "community"])
  assert.equal(ev.tiers.find((tier) => tier.level === "official").count, 0, "a source tier the note does not have stays zero")
  assert.equal(H.claimStatusOf(normalized, normalized.claims[1]), "verified")
  assert.equal(H.claimStatusOf(normalized, normalized.claims[3]), "pending")
  assert.equal(H.claimStatusOf(normalized, normalized.claims[4]), "pending", "a claim with no evidence is never quietly verified")

  const ctx = expand(ReactFake.createElement(C.ContextPane, {
    t,
    note: normalized,
    noteState: noteReady,
    selectedClaim: normalized.claims[1],
    activeAnchor: normalized.anchors[1],
    canAskNative: false,
    onSelectClaim() {},
    onSelectAnchor() {},
    onOpenReplay() {},
    onFocusNative() {},
    onReload() {}
  }))
  assert.equal(findElements(ctx, (el) => hasClass(el, "bn-ev-row")).length, 1, "the context pane shows the same one subtitle row")
  assert.equal(findElements(ctx, (el) => hasClass(el, "bn-ev-tab")).length, 3)

  // Escape order: the library and evidence drawers are separate layers.
  assert.equal(H.escapeLayerTarget({ evidenceOpen: true }), "evidence")
  assert.equal(H.escapeLayerTarget({ libraryDrawer: true, evidenceOpen: true }), "library")
}

// keyboard helpers: hidden/inert filtering and a real Tab trap
{
  const focusable = (name, attrs) => {
    const node = {
      name,
      disabled: attrs && attrs.disabled === true,
      getAttribute: (key) => (attrs && key in attrs ? String(attrs[key]) : null),
      hasAttribute: (key) => Boolean(attrs && key in attrs),
      focus() { sandbox.document.activeElement = node }
    };
    return node;
  };
  const first = focusable("first");
  const last = focusable("last");
  const hiddenAria = focusable("hiddenAria", { "aria-hidden": "true" });
  const hiddenAttr = focusable("hiddenAttr", { hidden: "" });
  const inertNode = focusable("inert", { inert: "" });
  const disabledNode = focusable("disabled", { disabled: true });
  const box = {
    querySelectorAll: () => [first, hiddenAria, hiddenAttr, inertNode, disabledNode, last],
    contains: (node) => node === first || node === last
  };
  assert.deepEqual(plain(H.focusablesIn(box).map((node) => node.name)), ["first", "last"], "hidden, inert and disabled controls are not focusable")
  sandbox.document.activeElement = last
  let prevented = 0
  H.trapTabKey({ key: "Tab", shiftKey: false, preventDefault() { prevented += 1 } }, box)
  assert.equal(prevented, 1, "Tab on the last control is trapped")
  assert.equal(sandbox.document.activeElement, first, "Tab wraps to the first control")
  sandbox.document.activeElement = first
  H.trapTabKey({ key: "Tab", shiftKey: true, preventDefault() { prevented += 1 } }, box)
  assert.equal(sandbox.document.activeElement, last, "Shift+Tab wraps backwards")
  sandbox.document.activeElement = first
  let untouched = 0
  H.trapTabKey({ key: "Tab", shiftKey: false, preventDefault() { untouched += 1 } }, box)
  assert.equal(untouched, 0, "Tab in the middle of the dialog is left to the browser")
  sandbox.document.activeElement = null
}

// bootstrap completeness: a partial collection read never prunes local projects
{
  assert.equal(H.collectionsWereComplete({ collectionsComplete: true, warnings: [] }), true)
  assert.equal(H.collectionsWereComplete({ collectionsComplete: true }), true, "no warning list means no collection warning")
  assert.equal(H.collectionsWereComplete({ collectionsComplete: false, warnings: [] }), false)
  assert.equal(H.collectionsWereComplete({ collectionsComplete: true, warnings: [{ code: "COLLECTIONS_UNAVAILABLE" }] }), false, "a collection warning blocks pruning even when the flag is true")
  assert.equal(H.collectionsWereComplete({}), false, "an older host that omits the flag is not a complete read")
  assert.equal(H.collectionWarningsOf({ warnings: ["mirrorCollectionIndex failed: 厨房"] }).length, 1)
  assert.equal(H.collectionWarningsOf({ warnings: ["TASK_JOURNAL_TRUNCATED"] }).length, 0, "unrelated warnings do not look like collection failures")

  const pruneStore = clientModule.__test.createProjectStore(async () => ({}))
  pruneStore.syncCollections([{ id: "fav_prune_keep", title: "保留" }], { prune: true })
  assert.ok(pruneStore.snapshot().projects.some((project) => project.id === "fav_prune_keep"))
  pruneStore.syncCollections([{ id: "fav_prune_other", title: "另一个" }], { prune: false })
  assert.ok(pruneStore.snapshot().projects.some((project) => project.id === "fav_prune_keep"), "a partial read keeps the unknown folder")
  pruneStore.syncCollections([{ id: "fav_prune_other", title: "另一个" }], { prune: true })
  assert.ok(!pruneStore.snapshot().projects.some((project) => project.id === "fav_prune_keep"), "a verified complete read may prune")
}

// account_status unknown: never the green signed-in state
{
  const harness = createHarness()
  activeHarness = harness
  const api = async (action) => {
    if (action === "account_status") {
      return {
        state: "unknown",
        authenticated: null,
        lastKnown: { authenticated: true, uname: "川味灶台" },
        auth: { state: "unknown", authenticated: null, previous: { authenticated: true, uname: "川味灶台" } },
        gate: { accountWrites: false },
        collections: []
      }
    }
    return {}
  };
  const element = harness.React.createElement(statefulModule.__test.components.AccountSettings, { t, api })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const text = renderNode(tree).text
  assert.ok(text.includes(t("accountStateLastKnown")), "unknown sign-in says it was last known signed in")
  assert.ok(!text.includes(t("accountAuthenticated")), "unknown is not drawn as signed in")
  assert.ok(!text.includes(t("accountUnauthenticated")), "unknown is not drawn as signed out either")
  const state = findElements(tree, (el) => hasClass(el, "bn-account-state"))[0]
  assert.equal(state.props["data-on"], "false", "the state chip never shows the green connected fill")
}

// organize_favorites: preview plan ids gate the apply and go stale on a target change
{
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const planId = "plan_" + "a".repeat(40)
  const api = async (action, payload) => {
    calls.push({ action, payload });
    if (action === "account_status") {
      return { state: "authenticated", authenticated: true, auth: { authenticated: true }, gate: { accountWrites: true }, collections: [{ sourceId: 101, title: "厨房" }, { sourceId: 102, title: "旅行" }] };
    }
    if (action === "sync_favorites") return { syncedAt: "2026-12-11T09:00:00.000Z", collections: [{ sourceId: 101, title: "厨房" }, { sourceId: 102, title: "旅行" }] };
    if (action === "favorite_duplicates") return { duplicates: [{ bvid: "BV1", title: "重复视频", folderTitles: ["厨房", "旅行"] }] };
    if (action === "organize_favorites") {
      if (payload.dryRun) return { ok: true, dryRun: true, planId, plan: { items: [{ bvid: "BV1" }], unresolved: [] } };
      const error = new Error("plan stale");
      error.code = "PLAN_STALE";
      throw error;
    }
    return {};
  };
  const element = harness.React.createElement(statefulModule.__test.components.AccountSettings, { t, api })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  buttonLabelled(tree, t("accountSync")).props.onClick()
  await settle()
  tree = harness.render(element)
  buttonLabelled(tree, t("accountAudit")).props.onClick()
  await settle()
  tree = harness.render(element)
  buttonLabelled(tree, t("accountPreview")).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(buttonLabelled(tree, t("accountApply")).props.disabled, false, "a preview with a plan id unlocks apply")
  assert.ok(renderNode(tree).text.includes(t("accountPlanId")), "the preview names its plan id")
  // Write cards now come before the organise tools and contain their own selects; pick the organise keep-target select by its title.
  const targetSelect = findElements(tree, (el) => el.type === "select" && el.props && el.props.title === t("accountTarget") && !el.props.disabled)[0]
  assert.ok(targetSelect, "the organize keep-target select stays reachable after the write cards moved above the tools")
  targetSelect.props.onChange({ target: { value: "102" } })
  tree = harness.render(element)
  assert.equal(buttonLabelled(tree, t("accountApply")).props.disabled, true, "changing the keep target invalidates the plan")
  assert.ok(!renderNode(tree).text.includes(t("accountPlanId")), "the stale plan is no longer shown")
  buttonLabelled(tree, t("accountPreview")).props.onClick()
  await settle()
  tree = harness.render(element)
  buttonLabelled(tree, t("accountApply")).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t("accountPlanStale")), "a stale refusal asks for a fresh preview")
  assert.equal(buttonLabelled(tree, t("accountApply")).props.disabled, true, "a consumed plan cannot be replayed")
  const writes = calls.filter((call) => call.action === "organize_favorites" && call.payload && call.payload.dryRun === false)
  assert.equal(writes.length, 1, "the apply sent exactly one write request")
  assert.equal(writes[0].payload.planId, planId, "the apply carried the preview plan id")
}

// watch runs: partial / stopped / failed never read as the green finished state
{
  const outcomes = [
    ["partial", "watchRunPartial"],
    ["stopped", "watchRunStopped"],
    ["failed", "watchRunFailed"]
  ];
  for (const [status, labelKey] of outcomes) {
    const harness = createHarness()
    activeHarness = harness
    const api = async (action) => {
      if (action === "get_watch_rules") {
        return {
          rules: { enabled: true, mode: "allowlist", folders: { 201: { autoNote: true } }, maxPerRun: 2, schedule: null },
          status: { enabled: true, running: false, nextRunAt: null, lastCycle: null, folders: {} },
          folders: [{ sourceId: 201, title: "NAS相关" }]
        };
      }
      if (action === "preview_watch") return { ok: true, totalNew: 1, folders: [{ sourceId: 201, title: "NAS相关", selected: true, newCount: 1 }] };
      if (action === "run_watch_now") {
        return {
          ok: status !== "failed",
          status,
          noted: [],
          skipped: [],
          failed: status === "failed" ? [{ bvid: "BV1", code: "SNAPSHOT_FAILED" }] : [],
          folderErrors: [],
          warnings: ["W1"],
          stoppedBy: status === "stopped" ? "COOLDOWN" : ""
        };
      }
      return {};
    };
    const element = harness.React.createElement(statefulModule.__test.components.WatchSettings, { t, api })
    let tree = harness.render(element)
    await settle()
    tree = harness.render(element)
    buttonLabelled(tree, t("watchSave")).props.onClick()
    await settle()
    tree = harness.render(element)
    buttonLabelled(tree, t("watchRun")).props.onClick()
    tree = harness.render(element)
    buttonLabelled(tree, t("watchRunConfirmAction")).props.onClick()
    await settle()
    tree = harness.render(element)
    const text = renderNode(tree).text
    assert.ok(text.includes(t(labelKey)), status + ": the run states its own outcome")
    assert.ok(text.includes(t("watchWarnings") + " 1"), status + ": warnings are counted")
    const notice = findElements(tree, (el) => hasClass(el, "bn-settings-status"))[0]
    assert.ok(notice, status + ": a status line is rendered")
    assert.notEqual(notice.props["data-kind"], "ok", status + ": never the green finished state")
  }
}

// C layout contract: one reading column in focus mode, three panes in wide mode
{
  for (const needle of [
    ".bn-workspace.is-focus",
    ".bn-focus{flex:1;display:flex",
    ".bn-pane--reading{min-width:560px",
    ".bn-ev-drawer{position:absolute;top:0;right:0;bottom:0",
    ".bn-ev-sheet{position:absolute;left:0;right:0;bottom:0",
    ".bn-lib-drawer{position:absolute;top:0;bottom:0;left:0;width:300px",
    ".bn-data-warning{flex:0 0 auto;display:flex;align-items:center"
  ]) {
    assert.ok(css.includes(needle), "C layout missing: " + needle)
  }
  assert.ok(source.includes("const narrow = width > 0 && width < NARROW_WORKSPACE_WIDTH"), "the narrow rail is measured from the workspace container, not the desktop")
  assert.ok(source.includes("const stacked = contentWidth > 0 && contentWidth < STACKED_WORKSPACE_WIDTH"), "the stacked mode uses the main column's actual width, not the whole workspace")
  assert.ok(source.includes("const contentWidth = width > 0 ? Math.max(0, width - sideW) : 0"), "page adaptation follows the room left by the sidebar")
  assert.ok(source.includes("const topTight = contentWidth > 0 && contentWidth < 1200 && ui.page === 'read'"), "the reading toolbar tightens on the main column width")
  assert.ok(source.includes("data-focus-mode"), "the root states which layout mode is active")
  assert.ok(!source.includes("NARROW_LIBRARY_WIDTH"), "the removed width constant must not be referenced")
  assert.ok(source.includes("h(EvidenceView, {"), "the evidence ledger is one of the four read views")
  assert.ok(source.includes("h(WebView, {"), "the original web page is one of the four read views")
  assert.ok(source.includes("h(VideoView, {"), "the video view is one of the four read views")
  assert.ok(source.includes("h(ReadPaper, {"), "the note paper is the default read view")
  assert.ok(source.includes("prune: collectionsWereComplete(data)"), "bootstrap pruning is gated by completeness")
}

// C theme + readability contract
{
  for (const needle of [
    "--bn-warm-wash:#503705",
    "--bn-paper:color-mix(in srgb,var(--dsw-alias-bg-base,#F3F5F2) 88%,var(--bn-warm-wash) 12%)",
    "--bn-sheet:var(--dsw-alias-bg-layer-1,#FFFFFF)",
    "--bn-ink:var(--dsw-alias-label-primary,#172126)",
    "--bn-muted:var(--dsw-alias-label-secondary,#52605A)",
    "--bn-verified:#0E6A52",
    "--bn-pending:#755000",
    "--bn-conflict:#9C2F44",
    "--bn-warm-wash:#6F4E33",
    "--bn-paper:color-mix(in srgb,var(--dsw-alias-bg-base,#181C1A) 86%,var(--bn-warm-wash) 14%)",
    "--bn-verified:#5FD0AC",
    "--bn-pending:#E0B45C",
    "--bn-conflict:#F08CA0",
    "@media (prefers-color-scheme: dark)"
  ]) {
    assert.ok(css.includes(needle), "C theme token missing: " + needle)
  }
  assert.ok(!/\.bn-top-stats\{[^}]*display:none/.test(css) && !/\[data-(?:top-tight|focus-mode)[^\]]*\][^{}]*\.bn-top-stats\{display:none/.test(css), "top proof stats are never hidden by tight or narrow modes")
  assert.ok(css.includes(".bn-root[data-top-tight=\"true\"] .bn-top-crumb{gap:4px}"), "tight header keeps the breadcrumb selector after removing its stats override")
  assert.ok(!/\}bn-root[\[.-]/.test(css), "every class-scoped .bn-root rule keeps its leading selector dot after removing overrides")
  assert.ok(css.includes(".bn-root--paper .bn-rd-proof-head{display:flex;align-items:center;flex-wrap:wrap;gap:7px;padding-bottom:6px;border-bottom:1px solid var(--bn-line);min-width:0}"), "receipt header lets the long status badge move to another line")
  assert.ok(css.includes(".bn-root--paper .bn-rd-proof-stamp{margin-left:auto;flex:0 1 auto;min-width:0;max-width:100%;font-size:var(--bn-fs-meta);font-weight:700;line-height:1.5;padding:0 5px;border:1.5px solid currentColor;border-radius:999px;color:var(--bn-verified);background:var(--bn-sheet);white-space:normal;overflow-wrap:anywhere;text-align:center}"), "receipt status badge shrinks, stays within its container and wraps unusually long labels")
  assert.ok(css.includes(".bn-ver-head button{min-width:24px;min-height:24px;border:0;"), "version-history close button keeps at least a 24px hit target with narrower fallback fonts")
  for (const legacy of ["#F1EADC", "#ebe2d2", "#f8f2e6", "#f0e7d7"]) {
    assert.ok(!css.includes(legacy), "the beige paper default must be gone: " + legacy)
  }
  assert.ok(!css.includes("repeating-linear-gradient(0deg,color-mix(in srgb,var(--bn-ink) 2%,transparent)"), "the paper texture must be gone")
  assert.ok(css.includes(".bn-claim-text{font-family:var(--bn-sans);font-size:var(--bn-fs-body);line-height:1.85"), "the claim body is 17px/1.85 via --bn-fs-body")
  assert.ok(css.includes(".bn-read-title{font-family:var(--bn-sans);font-size:29px"), "the note title is 29px")
  assert.ok(css.includes(".bn-receipt{position:relative;margin:0 0 14px 38px"), "the receipt is a white ticket under the sentence")
  assert.ok(css.includes(".bn-receipt[data-state=\"pending\"]::before{background:var(--bn-pending)}"), "pending gets its own shape and colour")
  assert.ok(css.includes(".bn-cite::after{content:\"\";position:absolute;inset:-5px -6px}"), "the citation keeps a transparent hit slop")
  assert.ok(css.includes(".bn-root .bn-cite{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px"), "the citation is a 24px target")
  assert.ok(css.includes(".bn-split-gutter,.bn-pane-splitter{flex:0 0 9px}"), "the splitter has a 9px grab area")
  assert.ok(css.includes(".bn-switch,.bn-settings-root .bn-switch{width:44px;height:28px"), "the switch is a 28px target")
  assert.ok(css.includes(".bn-root button:focus-visible,.bn-settings-root button:focus-visible{outline:2px solid var(--bn-ink)"), "focus rings are 2px ink")
  assert.ok(css.includes(".bn-filter{display:inline-flex;align-items:center;min-height:24px"), "the library filter is a 24px target")
  assert.ok(css.includes(".bn-palette-item{min-height:32px}"), "palette rows are 32px targets")
  assert.ok(css.includes(".bn-watch-check{width:24px;height:24px"), "the watch checkbox row is a 24px target")
}

// evidence honesty: provenance, second source and the new pending reasons
{
  // Provenance overrides the rank label: AI / auto-translated / unknown is
  // never allowed to wear "原片"; a legacy anchor without provenance keeps it.
  assert.equal(H.evidenceLabel(t, { sourceLevel: "original" }), "原片", "legacy anchors keep their rank label")
  assert.equal(H.evidenceLabel(t, { sourceLevel: "original", provenance: "human" }), "原片")
  assert.equal(H.evidenceLabel(t, { sourceLevel: "original", provenance: "ai" }), t("provenanceAi"), "AI material is labelled as a transcript")
  assert.equal(H.evidenceLabel(t, { sourceLevel: "original", provenance: "auto_translate" }), t("provenanceAutoTranslate"))
  assert.equal(H.evidenceLabel(t, { sourceLevel: "original", provenance: "unknown" }), t("provenanceUnknown"), "unknown provenance is not 原片")
  assert.equal(H.evidenceLabel(t, { sourceLevel: "original", provenance: "demo" }), t("provenanceDemo"))
  assert.equal(H.normalizeProvenance("ai"), "ai")
  assert.equal(H.normalizeProvenance("robot"), "", "an unknown token is not guessed")
  const provAnchor = H.normalizeAnchor({ id: "a_prov", start: 1, end: 2, sourceLevel: "original", source: { provenance: "ai" } })
  assert.equal(provAnchor.provenance, "ai", "anchor.source.provenance is accepted")

  // A second-source check that did not complete makes the note single-source.
  const secondUnavailable = { status: "unavailable", checked: 0, supported: 0, contradicted: 0, missing: 2, failed: 0, sources: [], divergence: 0, warnings: ["SECOND_SOURCE_UNAVAILABLE"] }
  const singleNote = Object.assign({}, normalized, {
    quality: Object.assign({}, normalized.quality, { secondSource: secondUnavailable, integritySealed: false })
  })
  assert.equal(H.secondSourceIncomplete(H.secondSourceOf(singleNote)), true)
  assert.equal(H.claimStatusOf(singleNote, singleNote.claims[1]), "single", "anchored but not verified without the second source")
  assert.equal(H.claimStatusOf(singleNote, singleNote.claims[3]), "pending", "pending still wins over single")
  const secondText = H.secondSourceText(t, H.secondSourceOf(singleNote))
  assert.ok(secondText.includes(t("secondSourceUnavailable")))
  assert.ok(secondText.includes(t("secondSourceMissing").replace("{n}", "2")), "missing counts are stated")
  assert.equal(H.secondSourceText(t, null), "")
  const checkedNote = Object.assign({}, normalized, {
    quality: Object.assign({}, normalized.quality, { secondSource: { status: "checked", checked: 3, supported: 2, contradicted: 1, missing: 0, failed: 0, sources: [], divergence: 1, warnings: [] }, integritySealed: true })
  })
  assert.equal(H.claimStatusOf(checkedNote, checkedNote.claims[1]), "verified", "a completed check keeps the verified state")
  assert.equal(H.claimStatusOf(checkedNote, checkedNote.claims[4]), "pending")

  const singleTree = render(C.ReadingView, Object.assign({}, readingProps, { note: singleNote, noteState: { status: "ready", note: singleNote, error: null } }))
  assert.ok(singleTree.text.includes(t("secondSourceTitle")), "the page names the second-source check")
  assert.ok(singleTree.text.includes(t("receiptSingleSource")), "anchored claims read as 单源, not 已核")
  assert.ok(singleTree.text.includes(t("qualityIntegrityOpen")), "an unsealed note says so")
  const singleExpanded = expand(ReactFake.createElement(C.ReadingView, Object.assign({}, readingProps, { note: singleNote, noteState: { status: "ready", note: singleNote, error: null } })))
  const sourceNote = findElements(singleExpanded, (el) => hasClass(el, "bn-source-note"))
  assert.equal(sourceNote.length, 1, "the incomplete second source is a visible, non-blocking line")
  const qualityExpanded = findElements(singleExpanded, (el) => el.type === "details" && hasClass(el, "bn-quality-details"))[0]
  assert.ok(renderNode(qualityExpanded).text.includes(t("secondSourceTitle")), "the quality disclosure carries the second-source status")

  // Machine-made evidence is labelled as such inside the receipt.
  const aiNote = Object.assign({}, normalized, {
    anchors: normalized.anchors.map((anchor) => Object.assign({}, anchor, { provenance: "ai" }))
  })
  const aiTree = expand(ReactFake.createElement(C.ReadingView, Object.assign({}, readingProps, {
    note: aiNote,
    noteState: { status: "ready", note: aiNote, error: null },
    activeAnchor: aiNote.anchors[1],
    layout: Object.assign({}, layout, { selectedClaimId: "claim_2", selectedAnchorId: "anchor_2", receiptOpenId: "claim_2" })
  })))
  const aiReceipt = findElements(aiTree, (el) => el.type === "section" && hasClass(el, "bn-receipt"))[0]
  const aiTags = findElements(aiReceipt, (el) => hasClass(el, "bn-level-tag"))
  assert.ok(aiTags.length > 0, "the receipt carries a source tag")
  assert.ok(renderNode(aiTags[0]).text.includes(t("provenanceAi")), "the receipt names AI provenance")
  assert.ok(!renderNode(aiTags[0]).text.includes(t("levelOriginal")), "AI evidence must not claim 原片")
  const aiQuote = findElements(aiReceipt, (el) => hasClass(el, "bn-receipt-quote"))[0]
  assert.ok(renderNode(aiQuote).text.includes(t("provenanceAi")), "the quote caption repeats the honest provenance")
  const aiQuality = findElements(aiTree, (el) => el.type === "details" && hasClass(el, "bn-quality-details"))[0]
  assert.ok(renderNode(aiQuality).text.includes(t("qualityProvenance")), "the quality disclosure carries the provenance mix")

  // New pending reasons get their own copy; the generic line is not "依据待补".
  assert.equal(H.reasonKey("CONFLICT_UNRESOLVED"), "pendingReasonConflict")
  assert.equal(H.reasonKey("LOW_CONFIDENCE"), "pendingReasonLowConfidence")
  assert.notEqual(t("pendingReasonOther"), "依据待补", "the generic pending line is a concrete next step")
  const conflictTree = render(C.ReadingView, Object.assign({}, readingProps, {
    note: Object.assign({}, normalized, {
      pending: [{ claimId: "claim_4", text: "一小撮糖提鲜", reason: "CONFLICT_UNRESOLVED", projections: { body: true, index: true, card: true, export: true } }]
    }),
    layout: Object.assign({}, layout, { selectedClaimId: "claim_4", selectedAnchorId: "anchor_2", receiptOpenId: "claim_4" })
  }))
  assert.ok(conflictTree.text.includes(t("pendingReasonConflict")), "a conflict reason is stated, not hidden behind the generic line")
}
// The untouched demo fixture for the P4 blocks (earlier blocks build a modified note).
const paperNote = H.normalizeNote(JSON.parse(fs.readFileSync(path.resolve(here, '..', 'fixtures', 'demo-lajizi.json'), 'utf8')))

// ---------------------------------------------------------------------------
// P4 paper proof desk: pure helpers (width clamps, ui migration, default
// expand, margin collapse, selection, library filters, template model, quote
// formatting, account/snapshot honesty)
// ---------------------------------------------------------------------------
{
  assert.equal(H.clampSide(10), 64, 'the sidebar never collapses below the 64px rail')
  assert.equal(typeof H.sideWidthMax, 'function', 'the dynamic sidebar ceiling is testable')
  assert.equal(H.sideWidthMax(1440), 1384, 'the sidebar ceiling is the live container minus the handle reserve')
  assert.equal(H.sideWidthMax(1196), 1140, 'a 1196px overlay lets the sidebar grow to 1140px; no fixed ceiling')
  assert.equal(H.sideWidthMax(0), null, 'before measurement there is no invented ceiling')
  assert.equal(H.clampSide(999, 1440), 999, 'a stored width inside the current room is kept')
  assert.equal(H.clampSide(1300, 1440), 1300, 'the sidebar may grow past the old 300px and 1160px caps')
  assert.equal(H.clampSide(999), 999, 'without a container the preference is returned as saved')
  assert.equal(H.clampSide(99999), 99999, 'without a container there is no fixed pixel ceiling; rendering applies the live room')
  assert.equal(H.clampSide(400, 1440), 400, 'a wide sidebar width is kept when there is room')
  assert.equal(H.clampSide(1000, 1196), 1000, 'the live container is the only upper edge')
  assert.equal(H.clampSide(700, 1196), 700, 'a 700px sidebar fits a 1196px overlay with room to spare')
  assert.equal(H.clampSide(220), 220)
  assert.equal(H.clampSide('bogus'), 204, 'a non-numeric width falls back to 204px')
  assert.equal(H.clampChat(100), 280, 'the native conversation floor is 280px')
  assert.equal(H.clampChat(900), 900, 'the native conversation has no stored pixel ceiling')
  assert.equal(H.clampChat(380), 380)
  assert.equal(H.clampWebSide(10), 228, 'the snapshot column floor is 228px')
  assert.equal(H.clampWebSide(999), 999, 'the snapshot column preference is saved as-is with no container')
  assert.equal(H.clampWebSide(999, 1000), 822, 'the snapshot column uses min(preference, room) at render time')
  assert.equal(H.clampWebSide(300), 300)
  assert.deepEqual(plain(H.UI_PAGES), ['read', 'kb', 'library', 'templates', 'settings'])
  assert.deepEqual(plain(H.UI_VIEWS), ['note', 'video', 'evidence', 'web'])
  assert.deepEqual(plain(H.WEB_TABS), ['hot', 'dan', 'sub'])
  assert.deepEqual(plain(H.LIBRARY_FILTERS), ['all', 'wait', 'conf'])
  assert.equal(H.TEMPLATE_CATALOG.length, 7, 'the reworked built-in templates are indexed')
  assert.deepEqual(plain(H.TEMPLATE_CATALOG.map((item) => item.id)), ['recipe', 'tutorial', 'opinion', 'review', 'cornell', 'timeline', 'experience'])

  // ui state defaults + normalization + legacy split-tree migration
  const defaults = H.defaultUiState()
  assert.equal(defaults.page, 'read')
  assert.equal(defaults.activeView, 'note', 'the note body is the default view')
  assert.equal(defaults.receiptOpen, false)
  assert.equal(defaults.marginOpen, true, 'the margin column is open by default')
  assert.equal(defaults.receiptDefaultOpen, true, 'the default-expand switch starts on')
  assert.equal(defaults.webTab, 'hot', 'the snapshot opens on hot comments')
  assert.equal(defaults.sideCollapsed, false)
  assert.equal(defaults.sideWidth, 204)
  assert.equal(defaults.chatWidth, 340)
  assert.equal(defaults.webSide, 252)
  assert.equal(defaults.libraryFilter, 'all')
  const defaultOpen = plain(defaults.settingsOpen)
  assert.deepEqual(defaultOpen, { account: true, notes: true, 'account.write': false, 'account.watch': false, editorial: false, reading: false, transcript: false, evidence: false, snapshot: false, 'notes.workspace': false }, 'two outer blocks open by default, all nested groups closed')
  const rememberedOpen = H.normalizeUiState({ settingsOpen: { account: false, notes: true, reading: false, snapshot: true, 'more.gates': true, more: true, 'more.workspace': true, 'more.watch': false, editorial: 'yes', bogus: true } }).settingsOpen
  assert.equal(rememberedOpen.account, false, 'collapsing the promoted account section is remembered')
  assert.equal(rememberedOpen.reading, false, 'a closed group stays closed on reload')
  assert.equal(rememberedOpen.snapshot, true, 'an open group stays open on reload')
  assert.equal(rememberedOpen['account.write'], true, 'legacy more.gates folds into account.write')
  assert.equal(rememberedOpen['notes.workspace'], true, 'legacy more.workspace folds into notes.workspace')
  assert.equal(rememberedOpen['account.watch'], false, 'legacy more.watch folds into account.watch')
  assert.equal(Object.prototype.hasOwnProperty.call(rememberedOpen, 'more'), false, 'retired outer more key is dropped')
  assert.equal(Object.prototype.hasOwnProperty.call(rememberedOpen, 'more.workspace'), false, 'retired more.workspace key is not kept verbatim')
  assert.equal(rememberedOpen.editorial, false, 'a non-boolean value falls back to that group default')
  assert.equal(rememberedOpen.transcript, false, 'omitted groups still receive defaults')
  assert.equal(Object.prototype.hasOwnProperty.call(rememberedOpen, 'bogus'), false, 'unknown group keys are dropped')
  assert.deepEqual(plain(H.defaultUiState().settingsOpen), defaultOpen, 'normalization is not cumulative across calls')
  assert.deepEqual(plain(H.normalizeUiState({ settingsOpen: null }).settingsOpen), defaultOpen, 'a missing settingsOpen map falls back to defaults')
  const cleaned = H.normalizeUiState({ page: 'bogus', activeView: 'nope', webTab: 'x', sideWidth: 9000, chatWidth: 1, webSide: 5, libraryFilter: 'ok', libraryCollectionId: 42 })
  assert.equal(cleaned.page, 'read', 'an unknown page falls back to read')
  assert.equal(cleaned.activeView, 'note')
  assert.equal(cleaned.webTab, 'hot')
  assert.equal(cleaned.sideWidth, 9000, 'a large saved preference is preserved verbatim; the viewport is applied only when rendered')
  assert.equal(cleaned.chatWidth, 280)
  assert.equal(cleaned.webSide, 228)
  assert.equal(cleaned.libraryFilter, 'all', 'the library offers only the three honest chips')
  assert.equal(cleaned.libraryCollectionId, null)
  assert.equal(H.normalizeUiState(null).page, 'read', 'a missing payload never throws')
  const legacy = H.normalizeUiState({
    arrangement: 'studio', tree: { type: 'pane', pane: 'reading' }, hidden: ['library'], order: ['reading', 'context'],
    activeNoteId: 'note_x', selectedClaimId: 'claim_2', selectedAnchorId: 'anchor_2', receiptOpenId: 'claim_2',
    widths: { library: 24 }, views: { reading: ['reading', 'context'], context: ['context'] }, viewActive: { reading: 'context', context: 'context' }
  })
  assert.equal(legacy.page, 'read', 'an old split tree opens as the single read page')
  assert.equal(legacy.activeNoteId, 'note_x', 'the old selected note survives migration')
  assert.equal(legacy.activeClaimId, 'claim_2', 'the old selected claim survives migration')
  assert.equal(legacy.activeAnchorId, 'anchor_2')
  assert.equal(legacy.receiptOpen, true, 'an old open receipt id migrates to receiptOpen')
  assert.equal(legacy.activeView, 'evidence', 'an old context-pane focus lands on the evidence view')
  assert.equal(legacy.tree, undefined, 'no split tree is kept in the ui state')
  const legacyClosed = H.normalizeUiState({ selectedClaimId: 'claim_2', receiptOpenId: null })
  assert.equal(legacyClosed.receiptOpen, false, 'a collapsed receipt stays collapsed after migration')
  assert.equal(H.normalizeUiState({ receiptOpen: false, activeClaimId: 'claim_2' }).receiptOpen, false, 'explicit receiptOpen wins over receiptOpenId')

  // default expand + selection + margin closure as pure functions
  assert.equal(H.templateIdOf(paperNote), 'recipe', 'legacy cooking maps to the recipe template')
  assert.equal(H.templateIdOf({ template: 'review' }), 'review')
  assert.equal(H.templateIdOf({ template: 'knowledge' }), 'cornell')
  assert.equal(H.templateIdOf({ template: 'tutorial' }), 'tutorial', 'legacy tutorial now maps to the tutorial template, not recipe')
  assert.equal(H.templateIdOf({ template: 'cooking', templateId: 'tutorial' }), 'tutorial', 'an explicit templateId wins over legacy enum aliases')
  assert.equal(H.templateIdOf({ template: 'tutorial', templateId: 'opinion' }), 'opinion', 'the old mis-routed note keeps rendering with its stored template')
  assert.equal(H.templateIdOf({ template: 'generic' }), 'generic')
  assert.equal(H.templateIdOf({ template: 'nonsense' }), 'generic', 'an unknown legacy template falls back to generic')
  assert.equal(H.templateIdOf({ template: 'cooking', templateId: 'timeline' }), 'timeline', 'templateId wins over the legacy enum')
  assert.equal(H.templateDisplayName(t, 'recipe'), t('pbiTplRecipeName'))
  assert.equal(H.templateDisplayName(t, 'generic'), t('pbiTplGenericName'))
  assert.equal(H.templateDisplayName(t, 'custom-x'), 'custom-x')

  assert.equal(H.initialClaimId(paperNote, true), 'claim_4', 'default expand selects the first pending claim')
  assert.equal(H.initialClaimId(paperNote, false), null, 'with the switch off nothing is selected')
  assert.equal(H.initialClaimId({ claims: [{ id: 'c1', text: 'ok', anchors: ['a1'], unresolved: false }], anchors: [{ id: 'a1', start: 1, end: 2 }], pending: [], divergence: [], sources: [] }, true), 'c1', 'with no pending claim the first claim is selected')
  assert.equal(H.initialClaimId(null, true), null)

  const expandOn = H.defaultExpandPatch(paperNote, true)
  assert.deepEqual(plain(expandOn), { activeClaimId: 'claim_4', activeAnchorId: 'anchor_1', receiptOpen: true }, 'default expand opens the pending claim receipt and keeps a playable anchor')
  const expandOff = H.defaultExpandPatch(paperNote, false)
  assert.deepEqual(plain(expandOff), { activeClaimId: null, activeAnchorId: 'anchor_1', receiptOpen: false }, 'the switch off opens no receipt but keeps the first anchor for video')
  assert.deepEqual(plain(H.defaultExpandPatch({ claims: [], anchors: [], pending: [], divergence: [] }, true)), { activeClaimId: null, activeAnchorId: null, receiptOpen: false })

  const selected = H.selectClaimUi({ marginOpen: true }, paperNote, 'claim_2')
  assert.deepEqual(plain(selected), { activeClaimId: 'claim_2', activeAnchorId: 'anchor_2', receiptOpen: true }, 'selecting a claim highlights it, moves the anchor and opens the receipt')
  assert.equal(H.selectClaimUi({}, paperNote, 'claim_4').activeAnchorId, null, 'a claim without an anchor does not borrow another claim anchor')
  assert.equal(H.selectClaimUi({}, paperNote, 'nope'), null, 'an unknown claim id is ignored')
  assert.deepEqual(plain(H.closeReceiptUi({ activeClaimId: 'claim_2', receiptOpen: true })), { receiptOpen: false }, 'collapsing the receipt keeps the selection')
  assert.deepEqual(plain(H.marginToggleUi({ marginOpen: true })), { marginOpen: false }, 'collapsing the margin hides the whole column')
  assert.deepEqual(plain(H.marginToggleUi({ marginOpen: false })), { marginOpen: true })
  assert.deepEqual(plain(H.marginToggleUi(null)), { marginOpen: false }, 'a missing state counts as open')

  // library filters
  const summaries = [
    { id: 'n1', title: 'A', pendingCount: 2, divergenceCount: 0, claimCount: 4, updatedAt: '2026-12-12T00:00:00Z' },
    { id: 'n2', title: 'B', pendingCount: 0, divergenceCount: 1, claimCount: 3, updatedAt: '2026-12-11T00:00:00Z' }
  ]
  assert.deepEqual(plain(H.libraryNotesOf(summaries, { filter: 'all' }).notes.map((n) => n.id)), ['n1', 'n2'])
  assert.deepEqual(plain(H.libraryNotesOf(summaries, { filter: 'wait' }).notes.map((n) => n.id)), ['n1'])
  assert.deepEqual(plain(H.libraryNotesOf(summaries, { filter: 'conf' }).notes.map((n) => n.id)), ['n2'])
  assert.equal(H.libraryNotesOf(summaries, { filter: 'all', collectionId: 'fav_1', collectionStatus: 'loading' }).status, 'loading', 'a loading favourite never falls back to every note')
  assert.equal(H.libraryNotesOf(summaries, { filter: 'all', collectionId: 'fav_1', collectionStatus: 'loading' }).notes.length, 0)
  const scoped = H.libraryNotesOf(summaries, { filter: 'all', collectionId: 'fav_1', collectionStatus: 'ready', collectionDetail: { entries: [{ noteIds: ['n2'] }] } })
  assert.deepEqual(plain(scoped.notes.map((n) => n.id)), ['n2'], 'a ready favourite filters to its own notes')
  assert.equal(H.libraryNotesOf(summaries, { filter: 'all', collectionId: 'fav_9', collectionStatus: 'error' }).status, 'error')
  assert.deepEqual(plain(H.recentNotesOf(summaries).map((n) => n.id)), ['n1', 'n2'], 'recent notes sort newest first')

  // template model: fallback from real claims, then structured templateData
  const fallbackModel = H.buildTemplateModel(paperNote)
  assert.equal(fallbackModel.templateId, 'recipe')
  assert.equal(fallbackModel.structured, false)
  assert.deepEqual(plain(fallbackModel.steps.map((s) => s.claimId)), ['claim_1', 'claim_2', 'claim_3'], 'verified claims become the numbered steps')
  assert.deepEqual(plain(fallbackModel.steps.map((s) => s.no)), ['01', '02', '03'])
  assert.deepEqual(plain(fallbackModel.cautions.map((c) => c.kind)), ['wait', 'wait', 'conf'], 'pending claims and divergence move to cautions')
  assert.equal(fallbackModel.cautions[0].claimId, 'claim_4')
  assert.equal(fallbackModel.cautions[0].reason, 'NO_SECOND_SOURCE')
  assert.equal(fallbackModel.cautions[2].sides.length, 2, 'a divergence keeps both sides')
  assert.equal(fallbackModel.cautions[2].claimId, null, 'divergence without a claim id stays read-only')
  assert.equal(fallbackModel.outcome, '', 'nothing is invented as a one-line outcome')

  const shaped = Object.assign({}, paperNote, {
    templateId: 'recipe',
    templateData: {
      outcome: '先让外壳定型，再复炸脱水',
      params: [{ label: '主料', value: '带皮鸡腿肉' }],
      steps: [
        { n: 1, text: '第一次下锅定型', detail: '别急着翻动', claimId: 'claim_1' },
        { title: '第二次听气泡', claimId: 'missing_claim' }
      ],
      cautions: [{ kind: 'conflict', title: '要不要拍粉', sides: [{ label: '原片', text: '不拍粉' }, { label: '长文', text: '薄拍' }], claimId: 'claim_4' }],
      practice: { verified: 2, todo: [{ text: '按听气泡复炸一次', done: false }], reviewDate: '2026-12-23' }
    }
  })
  const shapedModel = H.buildTemplateModel(shaped)
  assert.equal(shapedModel.structured, true)
  assert.equal(shapedModel.outcome, '先让外壳定型，再复炸脱水')
  assert.deepEqual(plain(shapedModel.params), [{ label: '主料', value: '带皮鸡腿肉' }])
  assert.equal(shapedModel.steps.length, 2)
  assert.equal(shapedModel.steps[0].no, '01')
  assert.equal(shapedModel.steps[0].claimId, 'claim_1')
  assert.equal(shapedModel.steps[0].detail, '别急着翻动')
  assert.equal(shapedModel.steps[1].no, '02', 'a step without n keeps its order number')
  assert.equal(shapedModel.steps[1].claimId, null, 'a step pointing at a missing claim keeps no fake anchor')
  assert.equal(shapedModel.cautions.length, 2, 'an uncovered pending claim is still projected as a caution')
  assert.equal(shapedModel.cautions[0].kind, 'conf')
  assert.equal(shapedModel.cautions[0].claimId, 'claim_4')
  assert.equal(shapedModel.cautions[0].sides.length, 2)
  assert.equal(shapedModel.cautions[1].kind, 'wait')
  assert.equal(shapedModel.cautions[1].claimId, 'claim_5')
  assert.deepEqual(plain(shapedModel.practice.todo), ['按听气泡复炸一次'])
  assert.equal(shapedModel.practice.reviewDate, '2026-12-23')
  assert.ok(shapedModel.paragraphs.length > 0, 'body paragraphs stay available for notes without claims')
  assert.equal(shapedModel.outcomeLabelKey, 'pbiRecipeOutcome', 'the recipe outcome reads as a key-point summary, not a result')
  const richShaped = Object.assign({}, paperNote, {
    templateId: 'recipe',
    templateData: {
      outcome: '选好五花肉，先烫皮再焯水，煸出油脂后炒糖色、下料慢炖四十分钟，最后大火收汁',
      ingredients: [
        { category: '主料', name: '带皮五花肉', amount: '约两条', prep: '切成大小均匀的大块', claimId: 'claim_1' },
        { category: '调料', name: '冰糖', amount: '一小把', prep: '炒糖色用', claimId: 'claim_4' },
        { category: '辅料', name: '无来源料', amount: '适量', prep: '备好', claimId: 'missing_claim' }
      ],
      params: [{ label: '火候', value: '慢炖转小火四十分钟' }],
      steps: [
        { n: 1, title: '烫皮去腥', text: '铁锅烧至冒烟，肉皮朝下烫表面；再用清水浸泡约五分钟。', detail: '小心烫手。', claimId: 'claim_1' }
      ]
    }
  })
  const richModel = H.buildTemplateModel(richShaped)
  assert.equal(richModel.structured, true)
  assert.equal(richModel.outcomeLabelKey, 'pbiRecipeOutcome')
  assert.equal(richModel.steps[0].title, '烫皮去腥', 'a short step title becomes the bold row title')
  assert.equal(richModel.steps[0].detail, '铁锅烧至冒烟，肉皮朝下烫表面；再用清水浸泡约五分钟。 小心烫手。')
  assert.deepEqual(plain(richModel.ingredients.map((row) => [row.category, row.name, row.amount, row.prep])), [
    ['主料', '带皮五花肉', '约两条', '切成大小均匀的大块'],
    ['调料', '冰糖', '一小把', '炒糖色用'],
    ['辅料', '无来源料', '适量', '备好']
  ])
  assert.equal(richModel.ingredients[0].claimId, 'claim_1', 'ingredient rows keep a valid claim link')
  assert.equal(richModel.ingredients[2].claimId, null, 'a missing claim never becomes a fake link')

  // quote formats: claim / selection / snapshot all carry the file anchor
  const claimPayload = H.claimQuotePayload(paperNote, paperNote.claims[1], t)
  const claimQuote = H.formatQuote(claimPayload)
  assert.ok(claimQuote.text.startsWith('> 辣椒先剪段、去籽，再用温水泡软，这样下锅不容易糊。\n> —— 《'), 'a claim quote starts with the anchor excerpt as a blockquote')
  for (const needle of ['结论 02', '01:18–01:26', '已核', '文件：notes/note_demo_lajizi.md#claim-02']) {
    assert.ok(claimQuote.text.includes(needle), 'claim quote missing: ' + needle)
  }
  assert.equal(claimQuote.summary.body, claimPayload.excerpt, 'the insertQuote summary carries the excerpt body')
  assert.ok(claimQuote.summary.label.includes('结论 02'), 'the inline summary label names the claim')
  assert.ok(claimQuote.summary.title.includes('notes/note_demo_lajizi.md#claim-02'), 'the summary title carries the file anchor')
  assert.ok(claimQuote.summary.detail.includes('01:18–01:26'), 'the summary detail carries the time range')
  const pendingPayload = H.claimQuotePayload(paperNote, paperNote.claims[3], t)
  assert.ok(H.formatQuote(pendingPayload).text.includes('待核'), 'a pending claim quote is marked pending, not verified')
  assert.ok(H.formatQuote(pendingPayload).text.includes('#claim-04'))
  assert.equal(H.formatQuote({ excerpt: '   ' }), null, 'an empty excerpt formats nothing')
  const selQuote = H.formatQuote(H.selectionQuotePayload(paperNote, '选中的一句原文', t))
  assert.ok(selQuote.text.includes('正文摘录') && selQuote.text.includes('#摘录'), 'a selection quote says it is an excerpt')
  const snapQuote = H.formatQuote(H.snapshotQuotePayload({ kind: 'hot', excerpt: '油温和食材量有关', user: '起锅烧油', time: '03:12', file: 'snapshots/BV1/p1/hot-comments.json#起锅烧油' }, t))
  assert.ok(snapQuote.text.includes('网页存档') && snapQuote.text.includes('热评 @起锅烧油') && snapQuote.text.includes('snapshots/BV1/p1/hot-comments.json#起锅烧油'), 'a snapshot quote names the snapshot file')

  // account card + snapshot helpers stay honest
assert.deepEqual(plain(H.accountCardOf({ status: 'ready', data: { authenticated: true, auth: { authenticated: true, uname: '演示用户' } } }, t)), { state: 'in', name: '演示用户', desc: t('pbiAccountNormal') })
  assert.equal(H.accountCardOf({ status: 'ready', data: { authenticated: false, auth: { authenticated: false } } }, t).state, 'out')
  assert.equal(H.accountCardOf({ status: 'ready', data: { authenticated: false, auth: { authenticated: false } } }, t).name, t('pbiAccountLoggedOut'))
  assert.equal(H.accountCardOf({ status: 'ready', data: { state: 'unknown', authenticated: null, auth: { state: 'unknown' } } }, t).state, 'unknown', 'an unknown account state is never drawn as signed in or out')
  assert.equal(H.accountCardOf({ status: 'error', data: null, error: new Error('x') }, t).state, 'unknown', 'a failed account read is unknown, not signed out')
  assert.equal(H.snapshotBvidOf(paperNote), 'BV1cZWu6ZENJ', 'the bvid is read from note.source')
  assert.equal(H.snapshotBvidOf({ snapshot: { bvid: 'BVsnap' } }), 'BVsnap')
  assert.equal(H.snapshotBvidOf({}), '')
  assert.equal(H.originalSourceUrl({ source: { url: 'https://www.bilibili.com/video/BV1MM4y127Z3' } }), 'https://www.bilibili.com/video/BV1MM4y127Z3', 'the note header uses the real source URL')
  assert.equal(H.originalSourceUrl({ source: { url: 'javascript:alert(1)' }, sources: [{ level: 'original', url: 'https://www.bilibili.com/video/BV1safe' }] }), 'https://www.bilibili.com/video/BV1safe', 'non-http URLs are refused and the original source row is used')
  assert.equal(H.originalSourceUrl({ source: { bvid: 'BV1MM4y127Z3' } }), 'https://www.bilibili.com/video/BV1MM4y127Z3', 'a valid bvid falls back to the canonical original address')
  assert.equal(H.originalSourceUrl({ source: { url: 'javascript:alert(1)' } }), '', 'an unsafe URL never becomes a link')
  assert.ok(source.includes("'data-original-url': 'true'") && source.includes("'data-source-url': 'true'"), 'note header and evidence sources render the original/source URL links')
  assert.equal(H.normalizeSnapshotPayload({}), null, 'an empty get_snapshot answer is not a snapshot')
  assert.equal(H.normalizeSnapshotPayload(null), null)
  const snapData = H.normalizeSnapshotPayload({ meta: { title: '原始标题', owner: '厨房实验室' }, manifest: { capturedAt: '2026-12-15T23:10:00+08:00', counts: { hotComments: 100, danmaku: 12480, subtitles: 214 } }, title: '页面标题' })
  assert.ok(snapData, 'a payload with a manifest/meta is accepted as a snapshot')
  assert.equal(snapData.owner, '厨房实验室')
  assert.equal(snapData.counts.hotComments, 100)
  assert.ok(snapData.archivedAt.includes('2026-12-15'))
  const hotItems = H.normalizeSnapshotItems('hot', { items: [{ user: '铁锅炖自己', time: '03:06', text: '按气泡判断' }], total: 100 })
  assert.equal(hotItems.items.length, 1)
  assert.equal(hotItems.total, 100)
  assert.equal(hotItems.items[0].user, '铁锅炖自己')
  assert.deepEqual(plain(H.normalizeSnapshotItems('sub', { rows: ['03:05 第一句'] }).items), [{ text: '03:05 第一句', user: '', time: '', reply: '' }], 'string rows are accepted as snapshot lines')
  assert.equal(H.normalizeSnapshotItems('dan', null).items.length, 0)

  // CSS contract for the paper shell
  for (const needle of [
    '.bn-root--paper .bn-app{',
    '.bn-side{width:var(--bn-side-w,204px)',
    '.bn-side.is-collapsed{width:64px',
    '.bn-top-seg{',
    '.bn-rd-row{display:grid;grid-template-columns:minmax(0,1fr) 214px',
    '.bn-rd-paper.is-margin-off .bn-rd-row{grid-template-columns:minmax(0,1fr)}',
    '.bn-rd-proof{',
    '.bn-root--paper .bn-rd-ingredients{',
    '.bn-root--paper .bn-rd-ing-cols{display:grid;grid-template-columns:104px minmax(90px,1.15fr) minmax(72px,.62fr) minmax(140px,1.55fr)',
    '.bn-root--paper .bn-rd-ing-group{display:grid;grid-template-columns:104px minmax(0,1fr)',
    '.bn-root--paper .bn-rd-ing-row{display:grid;grid-template-columns:minmax(90px,1.15fr) minmax(72px,.62fr) minmax(140px,1.55fr)',
    '.bn-pg-backdrop{',
    '.bn-selpop{'
  ]) {
    assert.ok(css.includes(needle), 'paper shell CSS missing: ' + needle)
  }
  assert.ok(!css.includes('font-size:9px'), 'no new rule drops below the 11px floor')
  // Web snapshot tabs: returning from video/prune must not wipe loaded rows;
  // a recapture must clear them and retrigger the current tab request.
  assert.ok(source.includes("const tabData = snap && prev && prev.status === 'ready' && prev.bvid === bvid ? (prev.tabData || {}) : {}"), 'returning to the web tab keeps already loaded hot/danmaku/subtitle rows')
  const refreshBlock = source.slice(source.indexOf('const refreshSnapshot = useCallback'), source.indexOf('const retryVideoBackup = useCallback'))
  assert.ok(refreshBlock.includes('tabData: {}') && refreshBlock.includes('setWebTabRetryToken((value) => value + 1)'), 'a successful recapture clears cached tab rows and retriggers the current tab load')
}

// ---------------------------------------------------------------------------
// P4 workbench flow: note paper, default expand, margin collapse, receipt
// actions, quote to chat, four views and the honest snapshot empty state
// ---------------------------------------------------------------------------
{
  storage.delete('bili-notes.ui.v1')
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const quotes = []
  const api = createWorkbenchApi({ calls, note: paperNote })
  const element = harness.React.createElement(statefulModule.__test.components.Workbench, {
    t,
    api,
    focusNative: () => ({ ok: true }),
    quoteToChat: (payload) => { quotes.push(payload); return { ok: true, mode: 'quote', inserted: true } },
    overlay: true,
    onClose() {}
  })
  let tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)

  // default state: note loaded, first pending claim selected, receipt open
  const stored = () => JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored().activeNoteId, paperNote.id, 'bootstrap picks the first note when none is stored')
  assert.equal(stored().activeClaimId, 'claim_4', 'the default switch selects the first pending claim')
  assert.equal(stored().receiptOpen, true)
  const proof = () => findElements(tree, (el) => el.type === 'section' && hasClass(el, 'bn-rd-proof'))[0]
  assert.ok(proof(), 'the selected claim opens its receipt card in the margin')
  assert.equal(proof().props['data-state'], 'pending')
  assert.ok(renderNode(proof()).text.includes('04 / 05'), 'the receipt numbers the claim against the total')
  assert.ok(renderNode(proof()).text.includes(t('pendingReasonNoSecond')), 'the pending reason is stated next to 待核')
  assert.ok(renderNode(proof()).text.includes(t('pbiReceiptNoEvidence')), 'a pending claim with no anchor says so honestly')
  assert.equal(findElements(tree, (el) => el.type === 'button' && hasClass(el, 'bn-rd-tm') && el.props['data-claim-pick'] === 'claim_1').length, 1, 'step 01 keeps a working timecode button')
  assert.equal(findElements(tree, (el) => el.type === 'button' && hasClass(el, 'bn-rd-tm') && el.props['data-claim-pick'] === 'claim_4')[0].props.disabled, true, 'an anchorless claim disables its timecode instead of faking one')
  assert.equal(findElements(tree, (el) => el.type === 'div' && hasClass(el, 'bn-rd-row') && el.props['data-row'] === 'claim_4' && hasClass(el, 'is-on')).length, 1, 'the selected row is highlighted')
  assert.equal(findElements(tree, (el) => hasClass(el, 'bn-rd-mark')).length >= 2, true, 'other claims keep a margin marker')
  assert.ok(renderNode(tree).text.includes(t('pbiSteps')), 'the steps section renders')
  assert.ok(renderNode(tree).text.includes(t('pbiCautions')), 'the cautions section renders')
  assert.ok(renderNode(tree).text.includes(t('pbiToolCollapseMargin')), 'the margin tool offers 收起页边 while open')
  const toolClass = findElements(tree, (el) => el.props['data-tool'] === 'edit-template')[0].props.className
  assert.equal(findElements(tree, (el) => el.props['data-tool'] === 'margin')[0].props.className, toolClass, 'the three tool-row buttons share one class')
  assert.equal(findElements(tree, (el) => el.props['data-tool'] === 'switch-template')[0].props.className, toolClass)
  const titleEdit = findElements(tree, (el) => el.type === 'button' && el.props['data-read-title-edit'] === 'true')
  assert.equal(titleEdit.length, 1, 'reading exposes one title-adjacent edit button even before any manual edits')
  assert.equal(renderNode(titleEdit[0]).text, t('pbiReadEditLabel'))
  assert.equal(titleEdit[0].props.title, t('pbiNoteEditTitle'))
  assert.equal(titleEdit[0].props['aria-label'], t('pbiNoteEditTitle'))
  assert.equal(findElements(titleEdit[0], (el) => el.type === 'svg' && el.props.width === 16 && el.props.stroke === 'currentColor').length, 1, 'the edit button uses the line pen icon')
  const readTools = findElements(tree, (el) => el.props && el.props.className === 'bn-rd-tools')[0]
  assert.equal(findElements(readTools, (el) => el.props && el.props['data-read-title-edit'] === 'true').length, 0, 'the title edit button is outside the reading tools row')
  assert.deepEqual(findElements(readTools, (el) => el.props && el.props['data-tool']).map((el) => el.props['data-tool']), ['edit-template', 'margin', 'switch-template', 'export', 'versions'], 'existing reading tools keep their count and order')

  // select another claim by its timecode
  findElements(tree, (el) => el.props['data-claim-pick'] === 'claim_2')[0].props.onClick()
  tree = harness.render(element)
  assert.equal(stored().activeClaimId, 'claim_2')
  assert.equal(stored().activeAnchorId, 'anchor_2')
  assert.equal(proof().props['data-state'], 'verified')
  assert.ok(renderNode(proof()).text.includes('辣椒先剪段、去籽，再用温水泡软，这样下锅不容易糊。'), 'the receipt quotes the anchor excerpt')
  assert.ok(renderNode(proof()).text.includes('01:18–01:26'), 'the receipt states the time range')
  assert.ok(renderNode(proof()).text.includes('02 / 05'))
  assert.equal(findElements(proof(), (el) => hasClass(el, 'bn-rd-proof-rows') && renderNode(el).text.includes('1')).length, 1, 'the receipt lists real counts')

  // quote to chat: writes through the host hook, toasts, keeps the workbench
  findElements(tree, (el) => el.props['data-proof-action'] === 'quote')[0].props.onClick()
  tree = harness.render(element)
  assert.equal(quotes.length, 1, 'the quote button calls the host quote writer once')
  assert.equal(quotes[0].kind, 'claim')
  assert.ok(quotes[0].excerpt.includes('辣椒先剪段'), 'the quote payload carries the excerpt, not just a label')
  assert.ok(quotes[0].fileLabel.includes('notes/note_demo_lajizi.md#claim-02'), 'the quote payload carries the file anchor')
  assert.ok(renderNode(tree).text.includes(t('pbiQuoteDone')), 'a successful quote shows a toast')
  assert.ok(proof(), 'quoting keeps the workbench and the receipt open')
  assert.ok(calls.some((call) => call.action === 'bootstrap'), 'the workbench was not closed by quoting')

  // close the receipt (selection stays), reopen from the margin mark
  findElements(proof(), (el) => el.props['data-proof-action'] === 'close')[0].props.onClick()
  tree = harness.render(element)
  assert.equal(proof(), undefined, '收起 collapses the receipt card only')
  assert.equal(stored().activeClaimId, 'claim_2', 'collapsing the receipt keeps the selected claim')
  assert.equal(stored().receiptOpen, false)
  const activeMark = () => findElements(tree, (el) => el.type === 'button' && hasClass(el, 'bn-rd-mark') && hasClass(el, 'is-on'))[0]
  assert.ok(activeMark(), 'the selected claim still shows a margin marker')
  activeMark().props.onClick()
  tree = harness.render(element)
  assert.ok(proof(), 'clicking the margin mark reopens the receipt')

  // margin column collapse hides the whole margin, keeps selection, reopens
  findElements(tree, (el) => el.props['data-tool'] === 'margin')[0].props.onClick()
  tree = harness.render(element)
  const paper = () => findElements(tree, (el) => el.type === 'article' && hasClass(el, 'bn-rd-paper'))[0]
  assert.ok(hasClass(paper(), 'is-margin-off'), '收起页边 collapses the whole margin column')
  assert.equal(paper().props['data-margin'], 'closed')
  assert.equal(findElements(tree, (el) => hasClass(el, 'bn-rd-cell')).length, 0, 'no margin cell is rendered while collapsed')
  assert.equal(proof(), undefined, 'the receipt is hidden with the margin')
  assert.equal(findElements(tree, (el) => el.props['data-tool'] === 'margin')[0].props['aria-expanded'], 'false')
  assert.ok(renderNode(tree).text.includes(t('pbiToolExpandMargin')), 'the button offers 展开页边')
  assert.equal(stored().activeClaimId, 'claim_2', 'collapsing the margin keeps the selection')
  assert.equal(stored().receiptOpen, true, 'collapsing the margin keeps the receipt state')
  assert.equal(stored().marginOpen, false)
  findElements(tree, (el) => el.props['data-tool'] === 'margin')[0].props.onClick()
  tree = harness.render(element)
  assert.ok(!hasClass(paper(), 'is-margin-off'), '展开页边 restores the margin column')
  assert.ok(proof(), 'the receipt state survived the collapse')

  // four views share the same selection
  findElements(tree, (el) => el.props['data-set-view'] === 'video')[0].props.onClick()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  assert.ok(findElements(tree, (el) => hasClass(el, 'bn-vd-screen')).length === 1, '视频 shows the replay screen')
  assert.ok(renderNode(tree).text.includes(t('pbiVideoNoPlayer')), 'the video view says the screen is a placeholder, not a real player')
  findElements(tree, (el) => hasClass(el, 'bn-vd-nav') && el.type === 'div')[0]
  const nextBtn = findElements(tree, (el) => el.type === 'button' && renderNode(el).text === t('pbiVideoNext'))[0]
  nextBtn.props.onClick()
  tree = harness.render(element)
  assert.equal(stored().activeAnchorId, 'anchor_3', 'the video next button moves to the next anchor of the note')
  assert.equal(stored().activeClaimId, 'claim_3', 'the anchor carries its claim selection')
  findElements(tree, (el) => el.props['data-set-view'] === 'evidence')[0].props.onClick()
  tree = harness.render(element)
  assert.equal(findElements(tree, (el) => hasClass(el, 'bn-ev-paper')).length, 1, '证据 shows the evidence ledger')
  assert.ok(renderNode(tree).text.includes(t('pbiEvidenceTitle')))
  assert.ok(renderNode(tree).text.includes('第一次让肉定型'), 'the ledger shows the selected claim evidence rows')
  findElements(tree, (el) => el.props['data-set-view'] === 'web')[0].props.onClick()
  tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.some((call) => call.action === 'get_snapshot' && call.payload && call.payload.bvid === 'BV1cZWu6ZENJ'), '原网页 asks the backend for a real snapshot')
  const webEmpty = () => findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.indexOf('bn-web-empty') >= 0)[0]
  assert.ok(webEmpty(), 'without snapshot data the web view renders its honest empty state')
  assert.ok(renderNode(tree).text.includes(t('pbiWebEmptyTitle')))
  assert.ok(renderNode(tree).text.includes(t('pbiWebPending')), 'the empty state says the backend is not ready')
  assert.ok(!renderNode(tree).text.includes('油炸的科学'), 'no fake snapshot page content is drawn')
  findElements(tree, (el) => el.props['data-web-action'] === 'refresh')[0].props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.ok(calls.some((call) => call.action === 'refresh_snapshot' && call.payload && call.payload.noteId === paperNote.id), '重新抓取 calls refresh_snapshot')
  assert.ok(renderNode(tree).text.includes(t('pbiWebRefreshNoResult')), 'a refresh with no result reports the real failure instead of a placeholder')

  // back to the note
  findElements(tree, (el) => el.props['data-set-view'] === 'note')[0].props.onClick()
  tree = harness.render(element)
  assert.ok(findElements(tree, (el) => hasClass(el, 'bn-rd-paper')).length === 1)
  auditButtons(renderNode(tree).buttons, 'paper workbench flow')
}

// ---------------------------------------------------------------------------
// P4 settings honoured on open: with 默认展开 off a note opens with no
// selection and no receipt; clicking a timecode opens the receipt. Quoting is
// disabled with an explanation when the host has no composer.
// ---------------------------------------------------------------------------
{
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'read', receiptDefaultOpen: false }))
  const harness = createHarness()
  activeHarness = harness
  const api = createWorkbenchApi({ note: paperNote, receiptDefaultOpen: false })
  const element = harness.React.createElement(statefulModule.__test.components.Workbench, { t, api, focusNative: () => ({ ok: true }), onClose() {} })
  let tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const stored = () => JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored().activeNoteId, paperNote.id)
  assert.equal(stored().activeClaimId, null, 'with the switch off opening a note selects nothing')
  assert.equal(stored().receiptOpen, false)
  assert.equal(findElements(tree, (el) => hasClass(el, 'bn-rd-proof')).length, 0, 'with the switch off no receipt card opens')
  assert.equal(findElements(tree, (el) => hasClass(el, 'bn-rd-row') && hasClass(el, 'is-on')).length, 0, 'with the switch off no row is highlighted')
  assert.ok(findElements(tree, (el) => hasClass(el, 'bn-rd-paper')).length === 1, 'the note body still renders')
  const pick = findElements(tree, (el) => el.props['data-claim-pick'] === 'claim_1')[0]
  pick.props.onClick()
  tree = harness.render(element)
  assert.equal(stored().activeClaimId, 'claim_1', 'clicking a timecode selects the claim even with the switch off')
  const proof = findElements(tree, (el) => hasClass(el, 'bn-rd-proof'))[0]
  assert.ok(proof, 'clicking a timecode opens the receipt on demand')
  const quoteBtn = findElements(proof, (el) => el.props['data-proof-action'] === 'quote')[0]
  assert.equal(quoteBtn.props.disabled, true, 'without a host quote writer the quote button is disabled')
  assert.equal(quoteBtn.props.title, t('pbiQuoteDisabledTitle'), 'the disabled quote button explains why')
  const askBtn = findElements(proof, (el) => el.props['data-proof-action'] === 'ask')[0]
  assert.equal(askBtn.props.disabled, true, 'without a composer the ask button is disabled')
  const backBtn = findElements(proof, (el) => el.props['data-proof-action'] === 'video')[0]
  assert.equal(backBtn.props.disabled, false, '回到原片 is available when the claim has an anchor')
  auditButtons(renderNode(tree).buttons, 'workbench with default expand off')
}

// ---------------------------------------------------------------------------
// P4 web view with real snapshot data: tabs, pagination copy, quote payload
// and 装载 back to the video view — only from get_snapshot data.
// ---------------------------------------------------------------------------
{
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'read', activeView: 'web', activeNoteId: paperNote.id, receiptDefaultOpen: true }))
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const quotes = []
  const snapshot = {
    meta: { title: '油炸的科学：复炸到底发生了什么', owner: '厨房实验室' },
    manifest: { capturedAt: '2026-12-15T23:10:00+08:00', counts: { hotComments: 100, danmaku: 12480, subtitles: 214 } },
    title: '油炸的科学：复炸到底发生了什么',
    owner: '厨房实验室'
  }
  const api = createWorkbenchApi({
    calls,
    note: paperNote,
    snapshot: (payload) => {
      if (payload.section === 'meta') return snapshot
      if (payload.section === 'hot') return { items: [{ user: '铁锅炖自己', time: '03:06', text: '我按气泡判断，比固定四十秒稳多了。' }], total: 100 }
      if (payload.section === 'danmaku') return { items: [{ time: '00:42', text: '听声音比看秒数靠谱', raw: { t: 42 } }], total: 1 }
      return { items: [], total: 0 }
    }
  })
  const element = harness.React.createElement(statefulModule.__test.components.Workbench, {
    t, api, focusNative: () => ({ ok: true }),
    quoteToChat: (payload) => { quotes.push(payload); return { ok: true, mode: 'quote' } },
    onClose() {}
  })
  let tree = harness.render(element)
  for (let index = 0; index < 4; index += 1) { await settle(); await settle(); tree = harness.render(element) }
  assert.equal(findElements(tree, (el) => hasClass(el, 'bn-web-tabs')).length, 1, 'real snapshot data renders the three-tab right column')
  assert.equal(findElements(tree, (el) => el.props['data-wtab']).length, 3, '热评 / 弹幕 / 字幕 are three tabs')
  assert.ok(renderNode(tree).text.includes('油炸的科学：复炸到底发生了什么'), 'the snapshot title comes from get_snapshot')
  assert.ok(renderNode(tree).text.includes('@铁锅炖自己'), 'the hot comment rows come from the snapshot response')
  assert.ok(renderNode(tree).text.includes('100'), 'the hot comment count comes from the manifest counts')
  const webQuote = findElements(tree, (el) => el.props.className === 'bn-web-quote')[0]
  assert.ok(webQuote, 'snapshot rows carry a quote button')
  webQuote.props.onClick()
  assert.equal(quotes.length, 1)
  assert.equal(quotes[0].kind, 'hot')
  assert.ok(quotes[0].fileLabel.includes('snapshots/BV1cZWu6ZENJ/'), 'the snapshot quote carries the snapshot file anchor')
  findElements(tree, (el) => el.props['data-wtab'] === 'dan')[0].props.onClick()
  tree = harness.render(element)
  await settle()
  await settle()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  assert.ok(calls.some((call) => call.action === 'get_snapshot' && call.payload.section === 'danmaku'), 'switching to 弹幕 fetches that snapshot section lazily')
  const loadBtn = findElements(tree, (el) => el.props['data-web-action'] === 'load-dan')[0]
  assert.ok(loadBtn, 'the danmaku tab offers 装载回原片一起播放')
  loadBtn.props.onClick()
  tree = harness.render(element)
  tree = harness.render(element)
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).activeView, 'video', '装载 switches to the video view')
  assert.ok(renderNode(tree).text.includes(t('pbiWebLoadDone')), '装载 confirms it switched views')
  assert.ok(findElements(tree, (el) => hasClass(el, 'bn-vd-snapchip')).length >= 1, 'the video view shows the snapshot-loaded chip')
  assert.ok(renderNode(tree).text.includes(t('pbiVideoSnapChip')), 'the loaded snapshot source is labelled')
  auditButtons(renderNode(tree).buttons, 'workbench with real snapshot')
  storage.delete('bili-notes.ui.v1')
}

// ---------------------------------------------------------------------------
// G1 cleanup failure: the dialog reports the real error and never fakes success
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const failApi = async (action, payload) => {
    if (action === 'prune_snapshots' && payload && payload.confirm === true) {
      const error = new Error('磁盘只读')
      error.code = 'EACCES'
      throw error
    }
    return {
      ok: true, dryRun: true, retentionDays: 30,
      candidates: [{ bvid: 'BV1test', p: 1, capturedAt: '2026-10-01T00:00:00.000Z', bytes: { html: 512, video: 0, total: 512 }, reason: 'orphan' }],
      totals: { count: 1, bytes: 512 }, deleted: []
    }
  }
  const notices = []
  const el = harness.React.createElement(statefulModule.__test.components.CleanupModal, { t, api: failApi, notify: (message) => notices.push(message), onClose() {}, onChanged() {} })
  let tree = harness.render(el)
  await settle()
  await settle()
  tree = harness.render(el)
  assert.ok(renderNode(tree).text.includes('512 B') && renderNode(tree).text.includes(t('pbiSetSnapCleanupReasonOrphan')), 'preview formats small sizes and maps the orphan reason')
  const confirm = findElements(tree, (node) => node.type === 'button' && node.props['data-action'] === 'prune-confirm')[0]
  assert.ok(confirm, 'preview has a confirm button')
  confirm.props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  assert.ok(renderNode(tree).text.includes('磁盘只读'), 'a failed confirm shows the real human error')
  assert.ok(renderNode(tree).text.includes(t('pbiSetSnapCleanupConfirm')), 'the dialog stays open after a failure instead of pretending success')
  assert.equal(notices.length, 0, 'no success toast is fired on failure')
  auditButtons(renderNode(tree).buttons, 'cleanup failure dialog')
}

// ---------------------------------------------------------------------------
// G6 quote drafts: pure key / dedupe / 5-quote limit + injected writer paths
// ---------------------------------------------------------------------------
{
  assert.equal(clientModule.__test.QUOTE_DRAFT_MAX, 5)
  assert.equal(typeof H.quoteDraftKey, 'function')
  assert.equal(typeof H.pushQuoteDraft, 'function')
  assert.equal(typeof H.createQuoteWriter, 'function')
  assert.equal(H.quoteDraftKey({ file: 'notes\\n1.md#claim-01', excerpt: '  第一句\r\n\n第二句  ' }), 'notes/n1.md#claim-01|第一句\n第二句', 'quoteDraftKey normalizes the file and excerpt')
  assert.equal(H.quoteDraftKey({ fileLabel: '文件：notes/n1.md#claim-01', excerpt: '第一句\n第二句' }), 'notes/n1.md#claim-01|第一句\n第二句', 'fileLabel is a fallback for the key')

  let draft = { scope: 'session_1', keys: [] }
  for (let i = 0; i < 5; i += 1) {
    const pushed = H.pushQuoteDraft(draft, { file: 'notes/n.md', excerpt: '摘录 ' + i })
    assert.equal(pushed.ok, true)
    assert.equal(pushed.duplicate, false)
    assert.equal(pushed.limit, false)
    draft = pushed.draft
    assert.equal(draft.keys.length, i + 1)
  }
  const dup = H.pushQuoteDraft(draft, { file: 'notes/n.md', excerpt: '摘录 0' })
  assert.equal(dup.ok, true)
  assert.equal(dup.duplicate, true)
  assert.equal(dup.limit, false)
  assert.equal(dup.draft.keys.length, 5)
  const over = H.pushQuoteDraft(draft, { file: 'notes/n.md', excerpt: '第六条' })
  assert.equal(over.ok, false)
  assert.equal(over.duplicate, false)
  assert.equal(over.limit, true)
  assert.equal(over.draft.keys.length, 5)

  const makeStore = (initial) => {
    const map = new Map(Object.entries(initial || {}))
    return {
      getItem(key) { return map.has(key) ? map.get(key) : null },
      setItem(key, value) { map.set(key, String(value)) },
      removeItem(key) { map.delete(key) },
      get(key) { return map.has(key) ? map.get(key) : null }
    }
  }
  const payloadOf = (file, excerpt) => ({ file, excerpt, headline: '《测试》', summaryLabel: '《测试》' })
  const quoteWith = (store, payload, deps) => H.createQuoteWriter(Object.assign({ storage: store, getScope: () => 's1', legacyWrite: () => null }, deps)).quoteToChat(payload)

  // path 1: insertQuote, plus dedupe and scope reset
  {
    const store = makeStore()
    const calls = []
    const input = {
      insertQuote(text, summary) { calls.push({ kind: 'quote', text, summary }); return true },
      focus() { calls.push({ kind: 'focus' }) },
      send() { throw new Error('quote writer must never send') }
    }
    const writer = H.createQuoteWriter({
      storage: store,
      getScope: () => 's1',
      getInput: () => input,
      legacyWrite: () => { throw new Error('legacy fallback must not be used') }
    })
    const payload = payloadOf('notes/a.md#claim-01', '第一句摘录')
    const first = writer.quoteToChat(payload)
    assert.equal(first.ok, true)
    assert.equal(first.mode, 'quote')
    assert.equal(first.inserted, true)
    assert.equal(first.focused, true)
    assert.equal(calls.filter((call) => call.kind === 'quote').length, 1)
    assert.ok(calls[0].text.includes('第一句摘录') && calls[0].summary.label)
    assert.equal(JSON.parse(store.get('bili-notes.quote-draft.v1')).keys.length, 1)
    const second = writer.quoteToChat(payload)
    assert.equal(second.ok, true)
    assert.equal(second.mode, 'dedupe')
    assert.equal(second.duplicate, true)
    assert.equal(second.inserted, false)
    assert.equal(calls.filter((call) => call.kind === 'quote').length, 1, 'dedupe does not write to the host input again')
    const scoped = H.createQuoteWriter({ storage: store, getScope: () => 's2', getInput: () => input, legacyWrite: () => null })
    const other = scoped.quoteToChat(payload)
    assert.equal(other.ok, true)
    assert.equal(other.mode, 'quote')
    assert.equal(other.duplicate, undefined)
    assert.equal(JSON.parse(store.get('bili-notes.quote-draft.v1')).scope, 's2')
    assert.equal(JSON.parse(store.get('bili-notes.quote-draft.v1')).keys.length, 1)
  }
  // path 2: captureInsertion + insertText -> span
  {
    const store = makeStore()
    const calls = []
    const input = {
      actions: {
        captureInsertion() { calls.push('capture'); return { from: 3, to: 3 } },
        insertText(text, span) { calls.push({ kind: 'insertText', text, span }); return true }
      }
    }
    const result = quoteWith(store, payloadOf('notes/b.md#摘录', '选中一句'), { getInput: () => input })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'span')
    assert.equal(result.inserted, true)
    assert.equal(calls[0], 'capture')
    assert.ok(calls[1] && calls[1].kind === 'insertText' && calls[1].span.from === 3)
  }
  // path 3: legacy insertHostText only
  {
    const store = makeStore()
    let legacyCalled = 0
    const result = quoteWith(store, payloadOf('notes/c.md#claim-02', '旧路径摘录'), {
      getInput: () => null,
      legacyWrite: () => { legacyCalled += 1; return { ok: true, focused: true, reason: 'INSERTED' } }
    })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'legacy')
    assert.equal(result.inserted, true)
    assert.equal(result.focused, true)
    assert.equal(legacyCalled, 1)
    assert.equal(JSON.parse(store.get('bili-notes.quote-draft.v1')).keys.length, 1)
  }
  // path 4: nothing to write to -> honest none, nothing registered
  {
    const store = makeStore()
    const result = quoteWith(store, payloadOf('notes/d.md#摘录', '无处可写'), { getInput: () => null, legacyWrite: () => ({ ok: false, reason: 'NO_LAYOUT' }) })
    assert.equal(result.ok, false)
    assert.equal(result.mode, 'none')
    assert.equal(result.inserted, false)
    assert.equal(result.reason, 'NO_LAYOUT')
    assert.equal(store.get('bili-notes.quote-draft.v1'), null, 'a failed write never registers a draft key')
    const missing = quoteWith(store, payloadOf('notes/d.md#摘录', '无处可写'))
    assert.equal(missing.ok, false)
    assert.equal(missing.mode, 'none')
    assert.equal(missing.inserted, false)
  }
  // full draft: the sixth new quote is refused before touching the host; a new scope resets it
  {
    const keys = []
    for (let i = 0; i < 5; i += 1) keys.push(H.quoteDraftKey({ file: 'notes/pre.md', excerpt: '已引用 ' + i }))
    const store = makeStore({ 'bili-notes.quote-draft.v1': JSON.stringify({ scope: 's1', keys }) })
    let writes = 0
    const input = { insertQuote() { writes += 1; return true } }
    const result = quoteWith(store, payloadOf('notes/new.md#摘录', '第六条引用'), { getInput: () => input })
    assert.equal(result.ok, false)
    assert.equal(result.mode, 'none')
    assert.equal(result.reason, 'QUOTE_LIMIT')
    assert.equal(result.inserted, false)
    assert.equal(result.limit, true)
    assert.equal(writes, 0, 'the limit refuses before writing to the host')
    const storeOtherScope = makeStore({ 'bili-notes.quote-draft.v1': JSON.stringify({ scope: 'old_scope', keys }) })
    const fresh = quoteWith(storeOtherScope, payloadOf('notes/new.md#摘录', '第六条引用'), { getInput: () => input })
    assert.equal(fresh.ok, true, 'a scope change resets the previously full draft')
    assert.equal(writes, 1)
  }
}

// ---------------------------------------------------------------------------
// G7 localStorage migration: backup raw payload, warn visibly on corruption
// ---------------------------------------------------------------------------
{
  assert.equal(typeof H.migrateUiPayload, 'function')
  const v3 = H.migrateUiPayload(JSON.stringify({ v: 3, page: 'kb', receiptOpen: true }))
  assert.equal(v3.migrated, false)
  assert.equal(v3.backup, false)
  assert.equal(v3.warning, null)
  assert.equal(v3.ui.v, 3)
  assert.equal(v3.ui.page, 'kb')
  const legacy = H.migrateUiPayload(JSON.stringify({
    order: ['library', 'reading', 'context', 'native'],
    widths: { library: 19 },
    activeNoteId: 'n1',
    activeClaimId: 'c1',
    viewActive: { context: 'context' },
    views: { context: ['context'] }
  }))
  assert.equal(legacy.migrated, true)
  assert.equal(legacy.backup, true)
  assert.equal(legacy.warning, null)
  assert.equal(legacy.ui.v, 3)
  assert.equal(legacy.ui.activeNoteId, 'n1')
  assert.equal(legacy.ui.activeClaimId, 'c1')
  assert.equal(legacy.ui.activeView, 'evidence', 'old split-tree context view maps to the evidence view')
  const broken = H.migrateUiPayload('{ definitely not json')
  assert.equal(broken.migrated, false)
  assert.equal(broken.backup, true)
  assert.equal(broken.warning, 'UI_MIGRATE_FAILED')
  assert.deepEqual(plain(broken.ui), plain(H.defaultUiState()))
  assert.equal(H.migrateUiPayload('').warning, null)

  const prevUi = storage.get('bili-notes.ui.v1')
  const prevBackup = storage.get('bili-notes.backup')
  storage.delete('bili-notes.backup')
  const rawLegacy = JSON.stringify({ v: 2, page: 'kb', activeNoteId: 'n_old' })
  storage.set('bili-notes.ui.v1', rawLegacy)
  const report = H.readStoredUiReport()
  assert.equal(report.migrated, true)
  assert.equal(report.backup, true)
  assert.equal(report.backedUp, true)
  assert.equal(storage.get('bili-notes.backup'), rawLegacy, 'the raw legacy payload is copied to bili-notes.backup')
  assert.equal(storage.get('bili-notes.ui.v1'), rawLegacy, 'the original local payload stays readable for older helpers')
  assert.equal(report.ui.activeNoteId, 'n_old')
  storage.set('bili-notes.ui.v1', JSON.stringify({ v: 1, page: 'library' }))
  H.readStoredUiReport()
  assert.equal(storage.get('bili-notes.backup'), rawLegacy, 'an existing backup is never overwritten')
  storage.set('bili-notes.ui.v1', '{ corrupt')
  const warn = H.readStoredUiReport()
  assert.equal(warn.warning, 'UI_MIGRATE_FAILED')
  assert.deepEqual(plain(warn.ui), plain(H.defaultUiState()))

  // A corrupt payload is visible on mount instead of being silently swallowed.
  storage.set('bili-notes.ui.v1', '{ corrupt')
  storage.delete('bili-notes.backup')
  const harness = createHarness()
  activeHarness = harness
  const api = createWorkbenchApi({ note: paperNote })
  const el = harness.React.createElement(statefulModule.__test.components.Workbench, { t, api, focusNative: () => ({ ok: true }), onClose() {} })
  let tree = harness.render(el)
  await settle()
  await settle()
  tree = harness.render(el)
  assert.ok(renderNode(tree).text.includes(t('pbiUiMigrateFailed')), 'a corrupt ui payload shows a visible migration warning')
  assert.equal(storage.get('bili-notes.backup'), '{ corrupt', 'the corrupt raw payload is backed up before falling back')
  storage.delete('bili-notes.ui.v1')
  storage.delete('bili-notes.backup')
  if (prevUi !== undefined) storage.set('bili-notes.ui.v1', prevUi)
  if (prevBackup !== undefined) storage.set('bili-notes.backup', prevBackup)
}

// ---------------------------------------------------------------------------
// one entry: a stale legacy key no longer changes what gets registered, and
// the two retired stores are dropped once at startup
// ---------------------------------------------------------------------------
{
  assert.equal(typeof H.entryModeOf, 'undefined', 'the entry-mode helper is gone with the dock')
  storage.set('bili-notes.entry.v1', 'legacy')
  storage.set('bili-notes.bindings.v1', JSON.stringify({ 'project:control': 's1' }))
  const againInjected = []
  const againRegs = []
  const againCtx = {
    locale: { register() { return () => {} }, bind() { return (key) => dictsLookup(key) } },
    slots: {
      inject(name, callback) {
        againInjected.push(name)
        const dispose = callback()
        return typeof dispose === "function" ? dispose : () => {}
      },
      register(specification, component) { againRegs.push({ specification, component }); return () => {} }
    },
    effect(callback) { const dispose = callback(); return () => {} },
    get() { return undefined },
    logger: { info() {} }
  }
  clientModule.apply(againCtx)
  assert.deepEqual(againInjected.sort(), ['main', 'plugins.bundle.config', 'plugins.detail.actions', 'settings.section', 'shell.overlay', 'sidebar.panellist'], 'the retired key changes nothing; one entry registers')
  assert.equal(againRegs.some((entry) => entry.specification.name === 'sidebar.footer.action'), false, 'no second sidebar entry is registered')
  assert.equal(storage.get('bili-notes.entry.v1'), undefined, 'the retired entry key is dropped at startup')
  assert.equal(storage.get('bili-notes.bindings.v1'), undefined, 'the retired binding store is dropped at startup')
}

// ---------------------------------------------------------------------------
// G2 video backup: status + retry entry calls refresh_snapshot mode video
// ---------------------------------------------------------------------------
{
  const okText = H.videoBackupText(t, { status: 'ok', bytes: 15728640, width: 854, height: 480 })
  assert.ok(okText.includes(t('pbiWebVideoOk').replace('{detail}', '')), 'ok backup text says the low-res video is saved')
  assert.ok(okText.includes('15 MB') && okText.includes('854×480'), 'ok backup text carries size and resolution when known')
  const failText = H.videoBackupText(t, { status: 'failed', code: 'VIDEO_BACKUP_FAILED' })
  assert.ok(failText.includes(t('pbiWebVideoFailed').replace('{detail}', 'failed · VIDEO_BACKUP_FAILED')), 'failed backup text carries its code')
  assert.equal(H.formatBytesLabel(2048), '2 KB')
  assert.equal(H.formatBytesLabel(15728640), '15 MB')

  // Web view renders failed status + retry, and ok status without a retry button.
  const webRetry = []
  const webTree = render(C.WebView, {
    t, ui: { activeClaimId: null, activeAnchorId: null }, note: paperNote,
    web: {
      status: 'ready', bvid: 'BV1cZWu6ZENJ',
      data: { title: '快照标题', owner: 'UP', counts: {}, videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED' } },
      tabData: { hot: { status: 'ready', items: [], total: 0 } }
    },
    webTab: 'hot', noteTitle: '标题', bvid: 'BV1cZWu6ZENJ', canQuote: true, noteId: paperNote.id,
    videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED' }, videoRetrying: false,
    onRetryVideoBackup: () => { webRetry.push('retry') },
    onWebTab() {}, onRefreshSnapshot() {}, onLoadSnapshot() {}, onQuoteSnapshot() {}, onBackNote() {}
  })
  assert.ok(webTree.text.includes(t('pbiWebVideoFailed').replace('{detail}', 'failed · VIDEO_BACKUP_FAILED')), 'the web view states the video backup failure')
  const webRetryBtn = webTree.buttons.find((button) => button.className.includes('bn-web-video-retry'))
  assert.ok(webRetryBtn && !webRetryBtn.disabled, 'the web view offers a retry button')
  assert.equal(webRetryBtn.label, t('pbiWebVideoRetry'))
  webRetryBtn.onClick()
  assert.deepEqual(webRetry, ['retry'])
  const webOkTree = render(C.WebView, {
    t, ui: { activeClaimId: null, activeAnchorId: null }, note: paperNote,
    web: {
      status: 'ready', bvid: 'BV1cZWu6ZENJ',
      data: { title: '快照标题', owner: 'UP', counts: {}, videoBackup: { status: 'ok', bytes: 15728640, width: 854, height: 480 } },
      tabData: { hot: { status: 'ready', items: [], total: 0 } }
    },
    webTab: 'hot', noteTitle: '标题', bvid: 'BV1cZWu6ZENJ', canQuote: true, noteId: paperNote.id,
    videoBackup: { status: 'ok', bytes: 15728640, width: 854, height: 480 }, videoRetrying: false,
    onRetryVideoBackup() {}, onWebTab() {}, onRefreshSnapshot() {}, onLoadSnapshot() {}, onQuoteSnapshot() {}, onBackNote() {}
  })
  assert.ok(webOkTree.text.includes('15 MB') && webOkTree.text.includes('854×480'), 'the ok state shows the backup size and resolution')
  assert.ok(!webOkTree.text.includes('get_snapshot'), 'the web view title no longer prints the internal action name (real host, 2026-12-17)')
  assert.equal(webOkTree.buttons.some((button) => button.className.includes('bn-web-video-retry')), false, 'the ok state offers no retry button')

  // Video view + workbench retry: calls refresh_snapshot with mode video and toasts honestly.
  storage.delete('bili-notes.ui.v1')
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const videoNote = Object.assign({}, paperNote, { snapshot: { bvid: 'BV1cZWu6ZENJ', p: 1, videoBackup: 'failed' } })
  const api = createWorkbenchApi({
    calls, note: videoNote,
    refreshSnapshot: (payload) => {
      if (payload && payload.mode === 'video') return { ok: true, status: 'ok', videoBackup: { status: 'ok', bytes: 1048576, width: 854, height: 480 }, warnings: [] }
      return {}
    }
  })
  const el = harness.React.createElement(statefulModule.__test.components.Workbench, { t, api, focusNative: () => ({ ok: true }), onClose() {} })
  let tree = harness.render(el)
  for (let i = 0; i < 3; i += 1) { await settle(); tree = harness.render(el) }
  findElements(tree, (node) => node.type === 'button' && node.props['data-set-view'] === 'video')[0].props.onClick()
  tree = harness.render(el)
  const backupRow = findElements(tree, (node) => typeof node.props.className === 'string' && node.props.className.includes('bn-vd-video'))[0]
  assert.ok(backupRow, 'the video view shows the backup status row when the note has a snapshot')
  const retryBtn = findElements(tree, (node) => node.type === 'button' && node.props['data-video-retry'] === 'true')[0]
  assert.ok(retryBtn && retryBtn.props.disabled !== true, 'a failed backup shows an enabled retry button')
  assert.equal(renderNode(retryBtn).text, t('pbiWebVideoRetry'))
  retryBtn.props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  const retryCall = calls.find((call) => call.action === 'refresh_snapshot')
  assert.ok(retryCall, 'retry calls refresh_snapshot')
  assert.deepEqual(plain(retryCall.payload), { noteId: videoNote.id, mode: 'video' }, 'retry asks refresh_snapshot for mode video only')
  assert.ok(renderNode(tree).text.includes(t('pbiWebVideoRetryDone')), 'a successful retry toasts completion')

  // failure path: warnings code is shown, never faked as success
  const failHarness = createHarness()
  activeHarness = failHarness
  const failCalls = []
  const failApi = createWorkbenchApi({
    calls: failCalls, note: videoNote,
    refreshSnapshot: () => ({ ok: true, status: 'partial', videoBackup: { status: 'failed', code: 'VIDEO_BACKUP_FAILED' }, warnings: ['VIDEO_BACKUP_FAILED:timeout'] })
  })
  const failEl = failHarness.React.createElement(statefulModule.__test.components.Workbench, { t, api: failApi, focusNative: () => ({ ok: true }), onClose() {} })
  let failTree = failHarness.render(failEl)
  for (let i = 0; i < 3; i += 1) { await settle(); failTree = failHarness.render(failEl) }
  findElements(failTree, (node) => node.type === 'button' && node.props['data-set-view'] === 'video')[0].props.onClick()
  failTree = failHarness.render(failEl)
  findElements(failTree, (node) => node.type === 'button' && node.props['data-video-retry'] === 'true')[0].props.onClick()
  await settle()
  await settle()
  failTree = failHarness.render(failEl)
  assert.ok(renderNode(failTree).text.includes(t('pbiWebVideoRetryFailed').replace('{code}', 'VIDEO_BACKUP_FAILED')), 'a failed retry reports the warning code instead of success')
  assert.ok(!renderNode(failTree).text.includes(t('pbiWebVideoRetryDone')), 'a failed retry never claims completion')

  // without a snapshot the video view offers no backup row/retry
  const plainTree = render(C.VideoView, {
    t, ui: { activeClaimId: paperNote.claims[1].id, activeAnchorId: paperNote.anchors[1].id }, note: paperNote,
    canAsk: true, noteId: paperNote.id, videoBackup: null, videoRetrying: false, onRetryVideoBackup() {},
    snapshotLoaded: null, onStepAnchor() {}, onBackNote() {}, onAskClaim() {}
  })
  assert.equal(plainTree.buttons.some((button) => button.className.includes('bn-vd-video-retry')), false, 'no snapshot means no video retry entry')
  storage.delete('bili-notes.ui.v1')
}

// ---------------------------------------------------------------------------
// G3 re-apply template on the current note
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const events = []
  const api = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'reapply_template') {
      if (payload.templateId === 'opinion') {
        const error = new Error('noting to compose')
        error.code = 'NOTE_HAS_NO_CLAIMS'
        throw error
      }
      if (payload.templateId === 'review') {
        const error = new Error('missing template')
        error.code = 'TEMPLATE_NOT_FOUND'
        throw error
      }
      return { ok: true, noteId: payload.noteId, templateId: payload.templateId }
    }
    return {}
  }
  const el = harness.React.createElement(statefulModule.__test.components.TemplatesPage, {
    t, notes: [paperNote], activeNote: paperNote, api,
    notify: (message, kind) => events.push({ message, kind }),
    onReapplied: (id) => events.push({ reapplied: id }),
    onEdit() {}, onNew() {}, onOpenNote() {}
  })
  let tree = harness.render(el)
  const applyBtn = (id) => findElements(tree, (node) => node.type === 'button' && node.props['data-tpl-apply'] === id)[0]
  assert.ok(applyBtn('recipe'), 'every template card offers 套用到当前笔记 when a note is active')
  applyBtn('recipe').props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  const first = calls.find((call) => call.action === 'reapply_template')
  assert.deepEqual(plain(first.payload), { noteId: paperNote.id, templateId: 'recipe' }, 'apply sends noteId + templateId')
  assert.ok(events.some((event) => event.message && event.message.includes(t('pbiTplRecipeName'))), 'success toasts the applied template name')
  assert.ok(events.some((event) => event.reapplied === 'recipe'), 'success asks the workbench to refresh the note')
  applyBtn('opinion').props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  assert.ok(renderNode(tree).text.includes(t('pbiTplApplyNoClaims')), 'NOTE_HAS_NO_CLAIMS is shown readably inline')
  assert.ok(events.some((event) => event.kind === 'error' && event.message === t('pbiTplApplyNoClaims')), 'NOTE_HAS_NO_CLAIMS is toasted too')
  applyBtn('review').props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  assert.ok(renderNode(tree).text.includes(t('pbiTplApplyNotFound')), 'TEMPLATE_NOT_FOUND is shown readably')

  const noNoteHarness = createHarness()
  activeHarness = noNoteHarness
  const noNoteTree = noNoteHarness.render(noNoteHarness.React.createElement(statefulModule.__test.components.TemplatesPage, {
    t, notes: [paperNote], activeNote: null, api, notify() {}, onEdit() {}, onNew() {}, onOpenNote() {}
  }))
  assert.equal(findElements(noNoteTree, (node) => node.props['data-tpl-apply']).length, 0, 'without a current note the apply button is not rendered')

  // Workbench wiring: templates page calls reapply_template and refreshes the note.
  storage.delete('bili-notes.ui.v1')
  const wbHarness = createHarness()
  activeHarness = wbHarness
  const wbCalls = []
  const wbApi = createWorkbenchApi({ calls: wbCalls, note: paperNote })
  const wbEl = wbHarness.React.createElement(statefulModule.__test.components.Workbench, { t, api: wbApi, focusNative: () => ({ ok: true }), onClose() {} })
  let wbTree = wbHarness.render(wbEl)
  for (let i = 0; i < 3; i += 1) { await settle(); wbTree = wbHarness.render(wbEl) }
  findElements(wbTree, (node) => node.type === 'button' && node.props['data-nav'] === 'templates')[0].props.onClick()
  wbTree = wbHarness.render(wbEl)
  const noteCallsBefore = wbCalls.filter((call) => call.action === 'get_note').length
  findElements(wbTree, (node) => node.type === 'button' && node.props['data-tpl-apply'] === 'recipe')[0].props.onClick()
  await settle()
  await settle()
  wbTree = wbHarness.render(wbEl)
  const wbApply = wbCalls.find((call) => call.action === 'reapply_template')
  assert.ok(wbApply && wbApply.payload.noteId === paperNote.id && wbApply.payload.templateId === 'recipe', 'the workbench templates page calls reapply_template')
  assert.ok(renderNode(wbTree).text.includes(t('pbiTplApplyDone').replace('{name}', t('pbiTplRecipeName'))), 'the workbench toasts the re-applied template')
  assert.ok(wbCalls.filter((call) => call.action === 'get_note').length > noteCallsBefore, 'the workbench refreshes the current note after applying')
  storage.delete('bili-notes.ui.v1')
}

// ---------------------------------------------------------------------------
// G5 knowledge-base source groups, unavailable source and archived favourites
// ---------------------------------------------------------------------------
{
  assert.equal(H.normalizeCollections([{ id: 'fav_a', title: 'A', local: { archivedAt: '2026-01-02T00:00:00Z' } }])[0].archived, true, 'local.archivedAt marks a collection archived')
  const singleHarness = createHarness()
  activeHarness = singleHarness
  const cols = [
    { id: 'fav_1', title: '餐饮', source: 'bilibili', count: 447, noteCount: 1 },
    { id: 'fav_2', title: '笔记软件', source: 'bilibili', count: 50, noteCount: 1 },
    { id: 'fav_3', title: 'NAS 相关', source: 'bilibili', count: 1, noteCount: 0 }
  ]
  const singleProps = {
    t, notes: [paperNote], collections: cols, projects: [], sources: [],
    onOpenCollection() {}, onOpenNote() {}
  }
  const singleTree = singleHarness.render(singleHarness.React.createElement(statefulModule.__test.components.KbPage, singleProps))
  assert.equal(findElements(singleTree, (node) => hasClass(node, 'bn-kb-parent')).length, 1, 'a single source keeps the existing parent row')
  assert.equal(findElements(singleTree, (node) => hasClass(node, 'bn-kb-source')).length, 0, 'a single source shows no group heading')
  assert.equal(findElements(singleTree, (node) => node.props['data-collection']).length, 3, 'a single source keeps the existing collection rows')
  assert.equal(findElements(singleTree, (node) => hasClass(node, 'bn-kb-archrow')).length, 0, 'no archived row when nothing is archived')

  const multiHarness = createHarness()
  activeHarness = multiHarness
  const sources = [
    {
      id: 'bilibili', title: 'B站笔记', available: true,
      collections: [
        { id: 'fav_1', title: '餐饮', source: 'bilibili', archived: false },
        { id: 'fav_2', title: '笔记软件', source: 'bilibili', archived: false },
        { id: 'fav_old', title: '旧收藏夹', source: 'bilibili', archived: true }
      ]
    },
    { id: 'xhs', title: '小红书笔记', available: false, collections: [] }
  ]
  const multiCols = cols.concat([{ id: 'fav_old', title: '旧收藏夹', source: 'bilibili', count: 9, noteCount: 0, archived: true }])
  const multiEl = multiHarness.React.createElement(statefulModule.__test.components.KbPage, {
    t, notes: [paperNote], collections: multiCols, projects: [], sources,
    onOpenCollection() {}, onOpenNote() {}
  })
  let multiTree = multiHarness.render(multiEl)
  const sourceHeads = findElements(multiTree, (node) => hasClass(node, 'bn-kb-source'))
  assert.equal(sourceHeads.length, 1, 'only the available source renders a group heading')
  assert.equal(sourceHeads[0].props['data-source'], 'bilibili')
  assert.equal(sourceHeads[0].props['data-available'], 'true')
  assert.equal(findElements(multiTree, (node) => node.props['data-source'] === 'xhs').length, 0, 'the unavailable placeholder source renders no row')
  const multiText = renderNode(multiTree).text
  assert.ok(multiText.includes('B站笔记') && multiText.includes(t('kbSourcesTitle').replace('{n}', '1')), 'the page counts and names only the available source')
  assert.ok(!multiText.includes('小红书笔记') && !multiText.includes(t('pbiKbSourceUnavailable')), 'the homepage shows neither the placeholder title nor its 未接入 mark')
  assert.equal(findElements(multiTree, (node) => node.props['data-collection'] === 'fav_old').length, 0, 'archived favourites stay out of the common list')
  assert.equal(findElements(multiTree, (node) => node.props['data-collection'] === 'fav_1').length, 1, 'active favourites still render')
  const archBtn = findElements(multiTree, (node) => node.type === 'button' && node.props['data-kb-archived'] === 'bilibili')[0]
  assert.ok(archBtn, 'archived favourites expose a collapse toggle/subtotal')
  assert.equal(archBtn.props['aria-expanded'], 'false')
  assert.ok(renderNode(archBtn).text.includes(t('pbiKbArchivedCount').replace('{n}', '1')), 'the archived subtotal shows the count')
  archBtn.props.onClick()
  multiTree = multiHarness.render(multiEl)
  const openBtn = findElements(multiTree, (node) => node.type === 'button' && node.props['data-kb-archived'] === 'bilibili')[0]
  assert.equal(openBtn.props['aria-expanded'], 'true', 'expanding archived favourites flips aria-expanded')
  const archivedRow = findElements(multiTree, (node) => hasClass(node, 'bn-kb-child--archived'))[0]
  assert.ok(archivedRow, 'expanding shows the archived favourite row')
  assert.equal(findElements(archivedRow, (node) => node.props['data-collection'] === 'fav_old').length, 1, 'the archived row still opens its favourite')
  const unavailableOnly = createHarness()
  activeHarness = unavailableOnly
  const noLiveTree = unavailableOnly.render(unavailableOnly.React.createElement(statefulModule.__test.components.KbPage, {
    t, notes: [], collections: [], projects: [], sources: [{ id: 'xhs', title: '小红书笔记', available: false, collections: [] }],
    onOpenCollection() {}, onOpenNote() {}
  }))
  const noLiveText = renderNode(noLiveTree).text
  assert.equal(findElements(noLiveTree, (node) => hasClass(node, 'bn-kb-source')).length, 0, 'an unavailable-only registry renders no fake source row')
  assert.ok(!noLiveText.includes('小红书笔记') && noLiveText.includes(t('kbSourcesTitle').replace('{n}', '0')), 'zero available sources are reported honestly')
  assert.equal(findElements(noLiveTree, (node) => hasClass(node, 'bn-kb-idx'))[0].children.join(''), '01', 'the registration row keeps a valid index when no source is shown')
}

// ---------------------------------------------------------------------------
// L3 review fixes: real quote file location, honest settings save, unknown
// rollback confirmation and the sandboxed raw snapshot frame.
// ---------------------------------------------------------------------------
{
  const note = { ...paperNote, id: 'note_review', noteFile: '收藏夹/fav_99/notes/note_review.md' }
  const claim = (note.claims || [])[0]
  assert.ok(claim, 'the fixture carries a claim for the attribution test')
  const quote = H.formatQuote(H.claimQuotePayload(note, claim, t))
  assert.ok(quote.text.includes('收藏夹/fav_99/notes/note_review.md#'), 'the quote cites the real note location, not notes/<id>.md')
  assert.ok(quote.summary.title.includes('收藏夹/fav_99/notes/note_review.md#'), 'the insertQuote summary carries that location too')
  const fallback = H.formatQuote(H.claimQuotePayload({ ...note, noteFile: undefined }, claim, t))
  assert.ok(fallback.text.includes('notes/note_review.md#'), 'notes without noteFile fall back to the shared directory')
}

{
  const harness = createHarness()
  activeHarness = harness
  const notices = []
  const patches = []
  const api = async (action) => {
    if (action === 'bootstrap') return { ok: true, data: { gates: {}, workspace: null } }
    if (action === 'set_settings') throw new Error('保存失败')
    return { ok: true }
  }
  const element = harness.React.createElement(statefulModule.__test.components.SettingsPage, {
    t, api, ui: { receiptDefaultOpen: true },
    onPatchUi: (patch) => patches.push(patch),
    onSetSnapshot: () => {},
    notify: (message, kind) => notices.push({ message, kind }),
  })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const sw = () => findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'receiptDefaultOpen')[0]
  assert.equal(sw().props['aria-checked'], 'true')
  sw().props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(sw().props['aria-checked'], 'true', 'a failed set_settings never flips the switch')
  assert.equal(patches.length, 0, 'a failed set_settings never claims a local save')
  assert.ok(notices.some((entry) => entry.kind === 'error' && String(entry.message).includes('保存失败')), 'the real error is shown')
}

{
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  let attempts = 0
  const api = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'get_account_journal') {
      return {
        entries: [{ seq: 12, batchId: 'batch_unknown', outcome: 'UNKNOWN', requestSent: 'unknown', action: 'fav-add', object: { bvid: 'BV1xx411c7mA' } }],
        rollbackableBatches: [{ batchId: 'batch_unknown', kind: 'single', itemCount: 1, status: 'pending' }],
      }
    }
    if (action === 'rollback_account_batch') {
      attempts += 1
      if (attempts === 1) throw { code: 'ROLLBACK_UNKNOWN_CONFIRM_REQUIRED', detail: { unknown: [{ action: 'fav-add', bvid: 'BV1xx411c7mA' }] } }
      return { ok: true }
    }
    return { ok: true }
  }
  const element = harness.React.createElement(statefulModule.__test.components.JournalModal, {
    t, api, onClose() {}, notify() {}, onChanged() {},
  })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t('pbiJournalUnknown')), 'unknown-result entries are marked in the table')
  const rollbackButton = () => findElements(tree, (el) => el.type === 'button' && el.props['data-action'] === 'rollback-batch')[0]
  assert.ok(rollbackButton())
  rollbackButton().props.onClick()
  await settle()
  tree = harness.render(element)
  const unknownConfirm = findElements(tree, (el) => el.props['data-j-unknown-confirm'] === 'batch_unknown')[0]
  assert.ok(unknownConfirm, 'rollback runs directly under the grant; an unknown-result refusal asks to acknowledge the unknown items')
  const confirmButton = findElements(unknownConfirm, (el) => el.type === 'button' && el.props['data-action'] === 'rollback-unknown-confirm')[0]
  assert.ok(confirmButton)
  confirmButton.props.onClick()
  await settle()
  const retries = calls.filter((call) => call.action === 'rollback_account_batch')
  assert.equal(retries.length, 2)
  assert.equal(retries[0].payload.confirmUnknown, undefined)
  assert.equal(Object.prototype.hasOwnProperty.call(retries[0].payload, 'confirm'), false, 'rollback no longer sends per-batch confirmation literals')
  assert.equal(retries[1].payload.confirmUnknown, true, 'the second send explicitly confirms the unknown write')
}

assert.ok(!/sandbox:\s*''/.test(source), 'the removed raw snapshot iframe leaves no sandboxed srcDoc')
assert.ok(!/allow-scripts|allow-same-origin/.test(source), 'the raw snapshot iframe never enables scripts or same-origin')
assert.ok(!/section:\s*'html'/.test(source), 'the removed raw view no longer requests the snapshot HTML section')

// ---------------------------------------------------------------------------
// D-03 · five font-size tokens, and the structural half of the 12.5px floor
// (the geometry/computed-style half lives in browser-smoke/audit.mjs).
// ---------------------------------------------------------------------------
{
  const FS_TOKENS = {
    "--bn-fs-body": "17px",
    "--bn-fs-ui": "13px",
    "--bn-fs-meta": "12.5px",
    "--bn-fs-caption": "12.5px",
    "--bn-fs-title": "25px"
  }
  for (const [token, value] of Object.entries(FS_TOKENS)) {
    assert.ok(css.includes(token + ":" + value), "D-03 font-size token missing: " + token)
    assert.ok(css.includes("font-size:var(" + token + ")"), "D-03 font-size token unused: " + token)
  }
  assert.ok(css.includes(".bn-claim-text{font-family:var(--bn-sans);font-size:var(--bn-fs-body)"), "D-03 body copy keeps the 17px level")
  assert.ok(css.includes(".bn-kb-head h1{margin:2px 0 0;font-family:var(--bn-serif);font-size:30px"), "D-03 30px display level unchanged")
  assert.ok(!css.includes("font-size:11.5px"), "D-03 no 11.5px informational text")
  assert.ok(!css.includes("font-size:12px"), "D-03 no 12px informational text")
  const decor11 = [".bn-root--paper .bn-s-search kbd{", ".bn-root--paper .bn-rd-tm::before{"]
  const smallRules = css.split("}").filter((rule) => rule.includes("font-size:11px"))
  assert.equal(smallRules.length, decor11.length, "D-03 11px is reserved for decorative badges only")
  for (const rule of smallRules) {
    assert.ok(decor11.some((sel) => rule.includes(sel)), "D-03 non-decorative 11px rule: " + rule.slice(-90))
  }
  const infoRules = [
    ".bn-j-table{", ".bn-j-table th{", ".bn-j-table td.mono{", ".bn-prune-row{",
    ".bn-tpl-prompt-label{", ".bn-kb-src-off{", ".bn-set-switch-busy{", ".bn-set-live-note{"
  ]
  const sourceLines = css.split("\n")
  for (const sel of infoRules) {
    const line = sourceLines.find((item) => item.startsWith(sel) || item.startsWith(".bn-root--paper " + sel))
    assert.ok(line, "D-03 informational rule missing: " + sel)
    assert.ok(/font-size:var\(--bn-fs-(meta|caption)\)/.test(line), "D-03 informational rule must use a 12.5px token: " + sel)
    assert.ok(!/font-size:(11|11\.5|12)px/.test(line), "D-03 informational rule still small: " + sel)
  }
}

// ---------------------------------------------------------------------------
// D-04 · dictionary-external UI literal allowlist and the locale decision
// ---------------------------------------------------------------------------
{
  const zh = clientModule.__test.dictionaries.zh
  const en = clientModule.__test.dictionaries.en
  const UI_TEXT_KEYS = [
    "projectControlName", "projectAllName", "projectNewName",
    "collectionNameFallback", "workspaceNameFallback", "pbiUiPersistFailed"
  ]
  for (const key of UI_TEXT_KEYS) {
    assert.ok(typeof zh[key] === "string" && zh[key], "D-04 zh UI copy missing: " + key)
    assert.ok(typeof en[key] === "string" && en[key], "D-04 en UI copy missing: " + key)
    assert.ok(!/[\u4e00-\u9fff]/.test(en[key]), "D-04 English mode must not show Chinese UI copy: " + key)
  }
  const zhStart = source.indexOf("const ZH = {")
  const dictsEnd = source.indexOf("const DICTS = ")
  assert.ok(zhStart > 0 && dictsEnd > zhStart)
  const outside = source.slice(0, zhStart) + "\n" + source.slice(dictsEnd)
  // Chinese literals outside the dictionaries that are data/content, quoted
  // comment examples, or historical-name comparisons — not UI copy.
  const DATA_CONTENT_LITERALS = [
    "B站笔记", "结论 03", "#摘录", "原片", "已核验", "收藏夹 ", "已核", "项目",
    "控制室", "全部笔记", "收藏夹", "本轮已完成", "一句话结论", "要点"
  ]
  const found = [...outside.matchAll(/(['"])([^'"\n]*[\u4e00-\u9fff][^'"\n]*)\1/g)].map((m) => m[2])
  for (const literal of found) {
    assert.ok(DATA_CONTENT_LITERALS.includes(literal), "D-04 UI literal outside the dictionaries: " + literal)
  }
  const FORBIDDEN = [
    "name: '知识库'", "name: 'B站笔记'", "name: '新项目'", "|| '收藏夹'",
    "'跳转到引注'", "|| 'B站笔记')", "placeholder: 'B站笔记'"
  ]
  for (const needle of FORBIDDEN) assert.ok(!outside.includes(needle), "D-04 hard-coded UI copy remains: " + needle)
  for (const needle of [
    "tr('projectControlName')", "tr('projectAllName')", "tr('projectNewName')",
    "tr('collectionNameFallback')", "t('workspaceNameFallback')", "fallbackT)('citeJump')"
  ]) assert.ok(source.includes(needle), "D-04 UI copy must go through t(): " + needle)
  // Decision: the 0.1.0 locale/*.json dead resource is no longer exported or
  // packaged; client.js dictionaries stay the single source of truth.
  assert.ok(!JSON.stringify(manifest.exports).includes("locale"), "D-04 dead locale exports removed")
  assert.ok(!manifest.files.some((entry) => String(entry).includes("locale")), "D-04 dead locale files removed from package files")
}

// ---------------------------------------------------------------------------
// D-05 · status announcements and honest persistence failures
// ---------------------------------------------------------------------------
{
  assert.ok(/role: toast\.kind === 'error' \? 'alert' : 'status'/.test(source), "D-05 error toasts need role=alert")
  assert.ok(/'aria-live': toast\.kind === 'error' \? 'assertive' : 'polite'/.test(source), "D-05 success toasts need aria-live=polite")
  assert.ok(source.includes("notify(t('pbiUiPersistFailed'), 'error')"), "D-05 storage failure must reach a visible toast")
  assert.ok(source.includes("setUiPersistFailedHandler(() => notify("), "D-05 pure helpers must be wired to the toast")
  let reports = 0
  KBH.setUiPersistFailedHandler(() => { reports += 1 })
  const originalSetItem = sandboxWindow.localStorage.setItem
  sandboxWindow.localStorage.setItem = () => { throw new Error("quota exceeded") }
  let saved
  try {
    saved = H.writeStoredUi(H.defaultUiState())
  } finally {
    sandboxWindow.localStorage.setItem = originalSetItem
  }
  assert.equal(saved, false, "D-05 a failed localStorage write returns false")
  assert.equal(reports, 1, "D-05 a failed localStorage write is announced exactly once")
  KBH.setUiPersistFailedHandler(null)
}

// ---------------------------------------------------------------------------
// Raw HTML view removed; the archived view is now named 网页存档.
// ---------------------------------------------------------------------------
{
  for (const needle of ['rawMode', 'rawState', 'loadRawHtml', 'toggleRawMode', 'bn-web-raw', 'pbiWebRaw', 'pbiWebPaperBtn', 'snapshotReaderHtml', 'data-web-action', 'raw-retry']) {
    if (needle === 'data-web-action') continue
    assert.ok(!source.includes(needle), 'removed raw-HTML view leftover: ' + needle)
  }
  assert.ok(!source.includes('raw-view') && !source.includes('paper-view'), 'no raw/paper toggle remains')
  assert.ok(!source.includes('原网页'), 'the old 原网页 label is fully renamed')
}

// ---------------------------------------------------------------------------
// M4 · one rail tree, path breadcrumbs, read origin and Esc layering
// ---------------------------------------------------------------------------
{
  // pure state helpers
  assert.equal(H.defaultUiState().railOpen, true, 'the source tree starts expanded')
  assert.deepEqual(plain(H.defaultUiState().readOrigin), { page: 'library', libraryCollectionId: null, libraryFilter: 'all' }, 'read origin defaults to the whole library')
  assert.equal(H.normalizeUiState({ railOpen: false }).railOpen, false, 'a collapsed rail is kept')
  assert.equal(H.normalizeUiState({}).railOpen, true, 'a missing railOpen defaults to expanded')
  assert.deepEqual(plain(H.normalizeUiState({ readOrigin: { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' } }).readOrigin), { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' }, 'a library origin keeps its collection and filter')
  assert.deepEqual(plain(H.normalizeUiState({ readOrigin: { page: 'kb', libraryCollectionId: 'fav_1', libraryFilter: 'wait' } }).readOrigin), { page: 'kb', libraryCollectionId: null, libraryFilter: 'all' }, 'a non-library origin carries no collection or filter')
  assert.deepEqual(plain(H.normalizeUiState({ readOrigin: { page: 'read', libraryCollectionId: 42, libraryFilter: 'ok' } }).readOrigin), { page: 'library', libraryCollectionId: null, libraryFilter: 'all' }, 'an invalid origin falls back to the whole library')
  assert.deepEqual(plain(H.readOriginFromUi({ page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'conf' })), { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'conf' }, 'the origin is read from the current list state')
  assert.equal(H.escapeLayerTarget({ paletteOpen: true, readOpen: true }), 'palette', 'a popup layer closes before the reading layer')
  assert.equal(H.escapeLayerTarget({ readOpen: true, sideDrawer: true }), 'sideDrawer', 'the navigation drawer closes before the reading layer')
  assert.equal(H.escapeLayerTarget({ readOpen: false }), null, 'a closed reading layer is ignored')
  assert.equal(H.escapeLayerTarget({ readOpen: true }), 'read', 'reading is the last layer before closing the shell')

  // tree + breadcrumbs + read origin through the real Workbench state
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb' }))
  const harness = createHarness()
  activeHarness = harness
  const baseApi = createWorkbenchApi({ calls: [] })
  const railApi = async (action, payload) => {
    if (action === 'bootstrap') {
      const data = await baseApi(action, payload)
      return Object.assign({}, data, {
        sources: [
          {
            id: 'bilibili', title: 'B站笔记', available: true,
            collections: [
              { id: 'fav_1', title: '餐饮', source: 'bilibili', archived: false },
              { id: 'fav_2', title: '笔记软件', source: 'bilibili', archived: false },
              { id: 'fav_old', title: '旧收藏夹', source: 'bilibili', archived: true }
            ]
          },
          { id: 'xhs', title: '小红书笔记', available: false, collections: [] }
        ],
        collections: [
          { id: 'fav_1', title: '餐饮', source: 'bilibili', count: 447, noteCount: 1 },
          { id: 'fav_2', title: '笔记软件', source: 'bilibili', count: 50 },
          { id: 'fav_old', title: '旧收藏夹', source: 'bilibili', archived: true, count: 9, noteCount: 0 }
        ]
      })
    }
    return baseApi(action, payload)
  }
  const priorKeyHandlers = new Set(documentListeners.get('keydown') || [])
  let closeCalls = 0
  const el = harness.React.createElement(statefulModule.__test.components.Workbench, {
    t, api: railApi, focusNative: () => ({ ok: true }), overlay: true, onClose() { closeCalls += 1 }
  })
  let tree = harness.render(el)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = harness.render(el) }
  const q = (selector) => findElements(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf(selector) >= 0)
  const byProp = (key, value) => findElements(tree, (node) => node.props[key] === value)

  assert.equal(findElements(tree, (node) => node.type === 'aside' && hasClass(node, 'bn-side')).length, 1, 'the rail is the only tree')
  assert.equal(findElements(tree, (node) => node.type === 'nav' && hasClass(node, 'bn-s-nav')).length, 1, 'one nav holds the tree')
  assert.equal(q('bn-s-folder').length, 0, 'legacy flat favourites are gone')
  assert.equal(q('bn-s-note').length, 0, 'legacy recent notes are gone')
  assert.equal(q('bn-s-sec').length, 0, 'legacy section headings are gone')
  const rootRow = byProp('data-rail', 'root')[0]
  assert.ok(rootRow, 'the root row exists')
  assert.equal(rootRow.props['data-nav'], 'kb')
  assert.equal(rootRow.props['aria-current'], 'page', 'the root is current on kb')
  assert.ok(renderNode(rootRow).text.includes('知库'), 'the root row names 知库')
  const sourceRow = byProp('data-rail', 'source')[0]
  assert.equal(sourceRow.props['data-nav'], 'library')
  assert.equal(sourceRow.props['data-source'], 'bilibili')
  const sourceRowText = renderNode(sourceRow).text
  assert.ok(sourceRowText.includes('B站笔记') && sourceRowText.includes('1'), 'the source row names B站笔记 and shows its note count')
  assert.ok(!sourceRowText.includes('447'), 'the source row counts notes, not collected entries')
  const chevron = byProp('data-rail-toggle', 'bilibili')[0]
  assert.ok(chevron, 'the source row has its own chevron')
  assert.equal(chevron.props['aria-expanded'], 'true', 'the source starts expanded')
  assert.equal(chevron.props['aria-controls'], 'bn-rail-tree-bilibili')
  const railTree = byProp('data-rail-tree', 'bilibili')[0]
  assert.ok(railTree && railTree.props.id === 'bn-rail-tree-bilibili', 'the tree is controlled by the chevron')
  const treeItems = findElements(railTree, (node) => node.type === 'button' && hasClass(node, 'bn-s-tree-item'))
  assert.equal(treeItems.length, 3, 'library plus two active favourites; archived stays out of the tree')
  const libraryRow = findElements(railTree, (node) => node.props['data-nav'] === 'library')[0]
  assert.ok(libraryRow && renderNode(libraryRow).text.includes('笔记库'), 'the library child row is present')
  assert.equal(libraryRow.props['aria-current'], undefined, 'the library row is not current on the aggregate page')
  const diningRow = findElements(railTree, (node) => node.props['data-collection'] === 'fav_1')[0]
  assert.ok(diningRow && renderNode(diningRow).text.includes('餐饮'), 'a favourite row names its title')
  assert.ok(renderNode(diningRow).text.includes('1'), 'a favourite row shows its note count')
  assert.ok(!renderNode(diningRow).text.includes('447'), 'a favourite row counts notes, not collected entries')
  const notesAppRow = findElements(railTree, (node) => node.props['data-collection'] === 'fav_2')[0]
  assert.ok(renderNode(notesAppRow).text.includes(t('emptyDash')), 'an unknown favourite note count shows a dash instead of a fabricated 0')
  assert.equal(findElements(railTree, (node) => node.props['data-collection'] === 'fav_old').length, 0, 'archived favourites stay out of the rail')
  const sideRail = findElements(tree, (node) => node.type === 'aside' && hasClass(node, 'bn-side'))[0]
  assert.equal(findElements(sideRail, (node) => node.props['data-source'] === 'xhs').length, 0, 'the unavailable source placeholder stays out of the sidebar tree')
  assert.ok(!renderNode(sideRail).text.includes('未接入'), 'the sidebar shows no dead not-connected placeholder')
  assert.equal(byProp('data-source', 'xhs').length, 0, 'the homepage also hides the unavailable source row')
  const liveKbText = renderNode(q('bn-pg-kb')[0]).text
  assert.ok(!liveKbText.includes('小红书笔记') && !liveKbText.includes(t('pbiKbSourceUnavailable')), 'no placeholder title or 未接入 mark remains on the homepage')
  assert.ok(liveKbText.includes(t('kbSourcesTitle').replace('{n}', '1')), 'the homepage title counts only the live source')
  assert.equal(byProp('data-nav', 'templates').filter((node) => node.type === 'button').length, 1, 'templates stays a tool row')
  assert.equal(byProp('data-nav', 'settings').filter((node) => node.type === 'button').length, 2, 'settings is a tool row plus the account card')
  const toolRows = findElements(sideRail, (node) => node.type === 'button' && node.props['data-rail'] === 'tool')
  assert.deepEqual(toolRows.map((node) => node.props['data-nav']), ['templates', 'settings', 'trash'], 'recycle bin is the last sidebar tool row, directly below settings')
  assert.equal(toolRows[2].props['aria-current'], undefined, 'recycle bin is not marked current on the aggregate knowledge page')
  assert.equal(toolRows[2].props.title, t('pbiTrashToggle'))
  assert.equal(byProp('data-import', 'true').length, 0, 'the fake import button is gone')
  assert.equal(byProp('data-import-hint', 'true').length, 1, 'import is an explanation in the rail')
  assert.ok(renderNode(byProp('data-import-hint', 'true')[0]).text.includes('在对话里发链接即可导入'), 'the import hint explains where import happens')
  const sideBar = byProp('data-side-bar', 'true')[0]
  assert.ok(sideBar, 'the bottom adaptive toolbar is rendered')
  assert.ok(renderNode(sideBar).text.includes(t('pbiSearchShort')), 'the default-width bar uses the short search label so it never clips')
  assert.ok(!renderNode(sideBar).text.includes('Ctrl K') && !renderNode(sideBar).text.includes('⌘K'), 'the shortcut hint is hidden at the default 204px bar width')
  assert.ok(renderNode(sideBar).text.includes(t('pbiFoldSide')), 'the bar carries the collapse control at the bottom')
  const leftBarSearch = findElements(sideBar, (node) => node.type === 'button' && node.props['data-bar-action'] === 'search')[0]
  assert.ok(leftBarSearch && leftBarSearch.props.title.includes('Ctrl K'), 'the shortcut stays discoverable in the search tooltip')
  const wideBar = statefulModule.__test.components.SidebarNav({
    t, ui: Object.assign({}, H.defaultUiState(), { page: 'kb' }), notes: [], collections: [], account: null,
    sources: [], onNavigate() {}, onOpenNote() {}, onSelectCollection() {}, onToggleRail() {}, onOpenPalette() {}, onOpenAccount() {}, onFold() {},
    collapsed: false, narrow: false, drawer: false, open: true, barWide: true, bootReady: true
  })
  const wideBarEl = findElements(wideBar, (node) => node.props['data-side-bar'] === 'true')[0]
  assert.ok(findElements(wideBarEl, (node) => node.type === 'kbd').length === 1, 'wide sidebars bring the shortcut hint back')
  // Search and fold/expand are separate rows; they stay distinct named buttons in the same toolbar.
  const barActions = findElements(sideBar, (node) => node.type === 'button' && node.props['data-bar-action'])
  assert.deepEqual(barActions.map((node) => node.props['data-bar-action']), ['search', 'fold'], 'the toolbar keeps search then fold as two separate buttons')
  assert.ok(hasClass(barActions[0], 'bn-s-bar-search') && hasClass(barActions[1], 'bn-s-bar-fold'), 'each row keeps its own action class')
  assert.equal(findElements(wideBarEl, (node) => node.type === 'kbd').length, 1, 'the wide shortcut belongs to the single search row')
  const wideSearch = findElements(wideBarEl, (node) => node.type === 'button' && node.props['data-bar-action'] === 'search')[0]
  const wideFold = findElements(wideBarEl, (node) => node.type === 'button' && node.props['data-bar-action'] === 'fold')[0]
  assert.ok(findElements(wideSearch, (node) => node.type === 'kbd').length === 1 && findElements(wideFold, (node) => node.type === 'kbd').length === 0, 'only the search row carries the shortcut hint')
  const sidebarCss = clientModule.__test.css
  assert.ok(sidebarCss.includes('.bn-root.bn-root--paper .bn-s-bar{flex-direction:column;align-items:stretch;gap:6px;padding:0;border:0;border-radius:0;background:transparent}'), 'the toolbar drops the shared pill and stacks its rows')
  assert.ok(sidebarCss.includes('.bn-root.bn-root--paper .bn-s-bar>.bn-s-bar-btn{display:flex;align-items:center;flex:0 0 auto;align-self:stretch;width:100%;height:32px;margin:0;padding:0 10px;justify-content:flex-start;gap:8px;border:1px solid var(--bn-line);border-radius:8px;background:var(--bn-sheet-soft);box-sizing:border-box}'), 'each row is an independent full-width warm-paper control')
  assert.ok(sidebarCss.includes('.bn-root.bn-root--paper .bn-s-bar[data-bar-wide="true"]>.bn-s-bar-search{margin-right:0;padding-left:10px}') && sidebarCss.includes('.bn-root.bn-root--paper .bn-s-bar>.bn-s-bar-search kbd{margin-left:auto}'), 'the wide layout keeps the shortcut at the right edge of the search row')
  assert.ok(sidebarCss.includes('.bn-root.bn-root--paper .bn-side.is-collapsed .bn-s-bar{flex-direction:column;align-items:center;gap:4px;width:44px;margin:0 auto 8px;padding:0;border:0;border-radius:0;background:transparent}') && sidebarCss.includes('.bn-root.bn-root--paper .bn-side.is-collapsed .bn-s-bar>.bn-s-bar-btn{align-self:center;justify-content:center;width:40px;height:40px;padding:0;border-radius:8px}'), 'the collapsed rail keeps two separate 40px icon buttons on one axis')
  // Kb page: title is the source count, no project unit
  const kbItems = findElements(tree, (node) => node.type === 'section' && hasClass(node, 'bn-pg-kb'))
  assert.equal(kbItems.length, 1, 'the kb page renders')
  const kbHeading = findElements(kbItems[0], (node) => node.type === 'h1')[0]
  assert.equal(renderNode(kbHeading).text, t('kbSourcesTitle').replace('{n}', '1'), 'the kb title counts live displayed sources, not favourites or placeholders')
  const kbText = renderNode(kbItems[0]).text
  assert.ok(!kbText.includes('个项目'), 'the kb summary no longer counts projects')
  assert.ok(kbText.includes('个来源'), 'the kb summary counts sources')
  assert.ok(kbText.includes('来源'), 'the ledger column is named source')
  assert.ok(kbText.includes(t('kbUnitEntries')) && kbText.includes(t('kbUnitNotes')), 'the ledger keeps collected and note units')
  assert.ok(!kbText.includes('项目'), 'no project column remains in the ledger header')

  // chevron toggles the tree and persists railOpen
  chevron.props.onClick()
  tree = harness.render(el)
  await settle()
  tree = harness.render(el)
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).railOpen, false, 'collapsing the source persists in the ui store')
  assert.equal(byProp('data-rail-toggle', 'bilibili')[0].props['aria-expanded'], 'false', 'the chevron reports collapsed')
  assert.equal(byProp('data-rail-tree', 'bilibili').length, 0, 'collapsed children are not rendered')
  byProp('data-rail-toggle', 'bilibili')[0].props.onClick()
  tree = harness.render(el)
  await settle()
  tree = harness.render(el)
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).railOpen, true, 'expanding persists again')
  assert.ok(byProp('data-rail-tree', 'bilibili')[0], 'the tree returns')

  // selecting a favourite records the origin and the path crumb answers it
  findElements(tree, (node) => node.type === 'button' && node.props['data-collection'] === 'fav_1')[0].props.onClick()
  tree = harness.render(el)
  await settle()
  tree = harness.render(el)
  let stored = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored.page, 'library')
  assert.equal(stored.libraryCollectionId, 'fav_1')
  assert.deepEqual(plain(stored.readOrigin), { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'all' }, 'selecting a favourite records it as the read origin')
  assert.equal(findElements(tree, (node) => node.type === 'section' && hasClass(node, 'bn-pg-lib')).length, 1, 'the library page renders the favourite scope')
  let crumbLinks = findElements(tree, (node) => node.type === 'button' && hasClass(node, 'bn-top-crumb-link'))
  assert.equal(crumbLinks.length, 3, 'a favourite page has root, source and the selected favourite as visible path links')
  assert.equal(renderNode(crumbLinks[0]).text, t('pbiNavKb'))
  assert.equal(crumbLinks[1].props['data-crumb-source'], 'bilibili')
  assert.equal(renderNode(crumbLinks[1]).text, 'B站笔记')
  assert.equal(crumbLinks[2].props['data-crumb'], 'library')
  assert.equal(crumbLinks[2].props['data-crumb-collection'], 'fav_1')
  assert.equal(renderNode(crumbLinks[2]).text, '餐饮', 'the visible breadcrumb ends in the chosen favourite, not the generic library label')
  let crumbTitle = findElements(tree, (node) => hasClass(node, 'bn-top-crumb-title'))[0]
  assert.equal(renderNode(crumbTitle).text, '餐饮', 'the current segment is the favourite name')
  await settle()
  tree = harness.render(el)
  const noteRows = findElements(tree, (node) => node.type === 'button' && node.props['data-open-note'] === normalized.id)
  assert.ok(noteRows.length >= 1, 'the favourite lists its note')
  noteRows[0].props.onClick()
  tree = harness.render(el)
  await settle()
  await settle()
  tree = harness.render(el)
  stored = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored.page, 'read', 'opening a note enters the read page')
  assert.deepEqual(plain(stored.readOrigin), { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'all' }, 'the note keeps the favourite it was opened from')
  crumbLinks = findElements(tree, (node) => node.type === 'button' && hasClass(node, 'bn-top-crumb-link'))
  assert.equal(crumbLinks.length, 3, 'the reading path has root, source and favourite')
  assert.equal(crumbLinks[2].props['data-crumb'], 'library')
  assert.equal(crumbLinks[2].props['data-crumb-collection'], 'fav_1')
  assert.equal(renderNode(crumbLinks[2]).text, '餐饮')
  crumbTitle = findElements(tree, (node) => hasClass(node, 'bn-top-crumb-title'))[0]
  assert.equal(renderNode(crumbTitle).text, normalized.title, 'the last reading segment is the note title')

  // Esc on the reading page returns to the origin and is consumed by the shell
  const newKeyHandlers = () => Array.from(documentListeners.get('keydown') || []).filter((handler) => !priorKeyHandlers.has(handler))
  let escEvent = { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.stopped = true } }
  for (const handler of newKeyHandlers()) handler(escEvent)
  tree = harness.render(el)
  await settle()
  tree = harness.render(el)
  stored = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored.page, 'library', 'Esc on a note goes back to the origin list')
  assert.equal(stored.libraryCollectionId, 'fav_1', 'the origin favourite is restored')
  assert.equal(stored.libraryFilter, 'all', 'the origin filter is restored')
  assert.equal(escEvent.defaultPrevented, true, 'the reading layer consumes Esc')
  assert.equal(closeCalls, 0, 'Esc on a note never closes the shell')

  // Esc on a list page is not consumed: the overlay shell may close
  escEvent = { key: 'Escape', defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, stopPropagation() { this.stopped = true } }
  for (const handler of newKeyHandlers()) handler(escEvent)
  assert.notEqual(escEvent.defaultPrevented, true, 'Esc on a list page is left to the overlay close layer')
  assert.equal(escEvent.__bnEscHandled, undefined, 'the list page does not mark Esc handled')

  // breadcrumb links navigate back to their own layers
  findElements(tree, (node) => node.type === 'button' && hasClass(node, 'bn-top-crumb-link'))[1].props.onClick()
  tree = harness.render(el)
  stored = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored.page, 'library')
  assert.equal(stored.libraryCollectionId, null, 'the source crumb returns to the whole library')
  assert.equal(stored.readOrigin.libraryCollectionId, null, 'the source crumb also updates the read origin')
  tree = harness.render(el)
  findElements(tree, (node) => node.type === 'button' && hasClass(node, 'bn-top-crumb-link'))[0].props.onClick()
  tree = harness.render(el)
  stored = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(stored.page, 'kb', 'the root crumb returns to the aggregate page')
  assert.equal(stored.readOrigin.page, 'kb', 'the root crumb updates the read origin')
  storage.delete('bili-notes.ui.v1')
}

// ---------------------------------------------------------------------------
// M6 · topbar "ask in chat" reuses focusNative; no dead entry on the main shell
// ---------------------------------------------------------------------------
{
  assert.equal(t('overlayClose'), '关闭知库', 'the overlay close names the product, not the generic workbench')
  assert.equal(clientModule.__test.dictionaries.en.overlayClose, 'Close Zhiku')
  assert.equal(t('topAskNative'), '在对话里追问')
  assert.equal(clientModule.__test.dictionaries.en.topAskNative, 'Ask in chat')
  const focusCalls = []
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'read', activeNoteId: paperNote.id, activeClaimId: 'claim_2', activeAnchorId: 'anchor_2', receiptOpen: true }))
  const harness = createHarness()
  activeHarness = harness
  const api = createWorkbenchApi({ calls: [], note: paperNote, receiptDefaultOpen: false })
  const element = harness.React.createElement(statefulModule.__test.components.Workbench, {
    t, api, overlay: true, onClose() {},
    canAskNative: () => true,
    focusNative: (text) => { focusCalls.push(String(text || '')); return text ? { ok: true, inserted: true, focused: true } : { ok: true, inserted: false, focused: true } }
  })
  let tree = harness.render(element)
  for (let i = 0; i < 6; i += 1) { await settle(); tree = harness.render(element) }
  const askButton = () => findElements(tree, (el) => el.props && el.props['data-top'] === 'ask-native')[0]
  assert.ok(askButton(), 'the overlay topbar offers the native ask entry')
  assert.equal(askButton().props.disabled, false)
  assert.equal(renderNode(askButton()).text, '在对话里追问')
  askButton().props.onClick()
  tree = harness.render(element)
  assert.equal(focusCalls.length, 1, 'the topbar ask hands the selection to the native composer once')
  assert.ok(focusCalls[0].includes('关于这条笔记的结论'), 'a selected claim sends the structured draft')
  assert.ok(focusCalls[0].includes('辣椒先剪段'), 'the draft carries the selected claim evidence')
  assert.ok(renderNode(tree).text.includes(t('contextAskFilled')), 'success is reported with the existing honest toast')

  // no selected claim: focus only, no invented text
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'read', activeNoteId: paperNote.id, activeClaimId: null, activeAnchorId: null, receiptOpen: false, receiptDefaultOpen: false }))
  const harness2 = createHarness()
  activeHarness = harness2
  const element2 = harness2.React.createElement(statefulModule.__test.components.Workbench, {
    t, api, overlay: true, onClose() {},
    canAskNative: () => true,
    focusNative: (text) => { focusCalls.push(String(text || '')); return { ok: true, inserted: false, focused: true } }
  })
  let tree2 = harness2.render(element2)
  for (let i = 0; i < 6; i += 1) { await settle(); tree2 = harness2.render(element2) }
  const ask2 = findElements(tree2, (el) => el.props && el.props['data-top'] === 'ask-native')[0]
  ask2.props.onClick()
  tree2 = harness2.render(element2)
  assert.equal(focusCalls[focusCalls.length - 1], '', 'without a selection the entry only focuses the native conversation')
  assert.ok(renderNode(tree2).text.includes(t('nativeFocusToast')), 'focus-only reports the focus request')

  // capability missing: disabled with the existing honest explanation
  const harness3 = createHarness()
  activeHarness = harness3
  const element3 = harness3.React.createElement(statefulModule.__test.components.Workbench, {
    t, api, overlay: true, onClose() {}, canAskNative: () => false, focusNative: () => ({ ok: false })
  })
  let tree3 = harness3.render(element3)
  for (let i = 0; i < 4; i += 1) { await settle(); tree3 = harness3.render(element3) }
  const ask3 = findElements(tree3, (el) => el.props && el.props['data-top'] === 'ask-native')[0]
  assert.ok(ask3, 'the entry still shows when the host cannot ask')
  assert.equal(ask3.props.disabled, true, 'without a composer the entry is disabled rather than faking it')
  assert.equal(ask3.props.title, t('contextAskUnsupported'), 'the disabled title explains the missing capability')

  // main surface (no side-by-side native conversation) never shows the entry
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb' }))
  const harness4 = createHarness()
  activeHarness = harness4
  const element4 = harness4.React.createElement(statefulModule.__test.components.Workbench, {
    t, api, overlay: false, surface: 'main', focusNative: () => ({ ok: true }), canAskNative: () => true
  })
  let tree4 = harness4.render(element4)
  for (let i = 0; i < 4; i += 1) { await settle(); tree4 = harness4.render(element4) }
  assert.equal(findElements(tree4, (el) => el.props && el.props['data-top'] === 'ask-native').length, 0, 'the main surface does not offer an ask entry that would be a dead end')
  storage.delete('bili-notes.ui.v1')
}

// ---------------------------------------------------------------------------
// M7 · naming and counting closure: audit P0/P1 copy and live-key hygiene
// ---------------------------------------------------------------------------
{
  const zh = clientModule.__test.dictionaries.zh
  const en = clientModule.__test.dictionaries.en
  const hard = ['校样台', '证据回执', '证卡', '页边', '台账', '楼中楼', '第二来源', '单源', '基线', '待补', '批次', '回滚', '装载', '闸门', '锚点', '绑定对话', '未绑定', '切换模板', '后端未就绪']
  for (const key of Object.keys(zh)) {
    const z = zh[key]
    const e = en[key]
    assert.equal(typeof z, 'string')
    assert.equal(typeof e, 'string')
    assert.ok(!/[\u4e00-\u9fff]/.test(e.split('B站笔记').join('')), 'M7 English copy must not contain Chinese beyond the brand name: ' + key + ' = ' + e)
    assert.ok(!/P[0-9]/.test(z) && !/P[0-9]/.test(e), 'M7 no internal milestone code in visible copy: ' + key)
    for (const term of hard) assert.ok(!z.includes(term), 'M7 zh copy keeps legacy term ' + term + ' in ' + key + ': ' + z)
  }
  // workbench naming: 关闭知库 + generic workbench for the overlay, never 校样台
  assert.equal(zh.overlayClose, '关闭知库')
  assert.equal(en.overlayClose, 'Close Zhiku')
  assert.ok(zh.pbiSubtitle.startsWith('工作台'))
  assert.equal(zh.pbiToolCollapseMargin, '收起证据栏')
  assert.equal(zh.pbiToolExpandMargin, '展开证据栏')
  assert.equal(zh.pbiEvidenceTitle, '证据明细')
  assert.equal(zh.receiptTitle, '证据卡')
  assert.equal(zh.receiptOpen, '展开证据卡')
  assert.equal(zh.receiptCollapse, '收起证据卡')
  assert.equal(zh.pbiToolSwitchTemplate, '查看模板')
  assert.equal(en.pbiToolSwitchTemplate, 'View templates')
  // P0-8/9: the video tab copy is honest and aligned across the three entry points
  for (const key of ['pbiWebLoadDan', 'pbiWebLoadDone', 'pbiVideoNoPlayer']) {
    assert.ok(zh[key].includes('按时间码'), 'M7 ' + key + ' says the view works by timecode')
    assert.ok(!zh[key].includes('一起播放') && !zh[key].includes('可播放'), 'M7 ' + key + ' promises no playback')
  }
  assert.ok(zh.pbiWebLoadSub.includes('按时间码'))
  assert.ok(!zh.pbiTplNewDesc.includes('模板接口'))
  // P0-10/11: honest empty state and first-capture wording
  assert.equal(zh.pbiWebPending, '暂无快照')
  assert.equal(zh.pbiViewWeb, '网页存档')
  assert.equal(zh.pbiOriginalUrl, '原地址')
  assert.equal(zh.pbiWebCapture, '抓取网页存档')
  assert.equal(zh.pbiWebRefresh, '重新抓取')
  for (const key of ['pbiVideoInlineLimitHint', 'pbiVideoTooLargeHint', 'pbiSetSnapVideoSizeWarn']) {
    assert.equal(Object.prototype.hasOwnProperty.call(zh, key), false, 'the retired 64 MB copy is gone (zh): ' + key)
    assert.equal(Object.prototype.hasOwnProperty.call(en, key), false, 'the retired 64 MB copy is gone (en): ' + key)
  }
  assert.ok(!zh.pbiSetSnapVideoQualityDesc.includes('64 MB') && zh.pbiSetSnapVideoQualityDesc.includes('流式播放'), 'the resolution setting explains streaming instead of a 64 MB cap')
  assert.ok(zh.pbiSetSnapQualityHd.includes('1080p') && zh.pbiSetSnapQualityUltra.includes('2160p'), 'quality options describe resolution and disk cost, not a playback cap')
  assert.ok(zh.pbiVideoErrUnavailable.includes('快照已更新') && en.pbiVideoErrUnavailable.includes('snapshot may have changed'), 'playback failure explains stale/missing local video honestly')
  assert.ok(zh.pbiVideoErrVersion.includes('快照版本') && en.pbiVideoErrVersion.includes('snapshot version'), 'missing snapshot version has its own recovery hint')
  assert.equal(zh.pbiReadEditLabel, '修改')
  assert.equal(en.pbiReadEditLabel, 'Edit')
  // P1 terms
  assert.equal(zh.receiptSingleSource, '仅一处来源')
  assert.equal(zh.secondSourceTitle, '交叉来源')
  assert.equal(zh.pendingReasonNoSecond, '缺少交叉来源')
  assert.equal(zh.watchBacklog, '待处理')
  assert.ok(zh.watchDesc.includes('起始点'))
  assert.equal(zh.pbiSetJournalName, '写入日志与撤销')
  assert.equal(zh.pbiJournalRollback, '撤销这次操作')
  assert.equal(zh.settingsSaved, '写入许可已更新')
  // error title: boot failure has its own wording, the library key stays for the library
  assert.notEqual(zh.pbiBootLoadFailed, zh.libErrorTitle)
  assert.ok(source.includes("title: t('pbiBootLoadFailed')"), 'M7 the workbench boot failure uses its own title')
  // dead keys: the PanelHome / dock leftovers and every other unused key are gone
  for (const key of ['panelSubtitle', 'pbiOpenWorkbench', 'pbiPanelHint', 'pbiPanelOverlayNote', 'pbiKbStats', 'pbiJournalUnsupported', 'projectBound', 'projectUnbound', 'overlayOpen']) {
    assert.equal(Object.prototype.hasOwnProperty.call(zh, key), false, 'M7 dead key must be gone (zh): ' + key)
    assert.equal(Object.prototype.hasOwnProperty.call(en, key), false, 'M7 dead key must be gone (en): ' + key)
  }
  const zhAt = source.indexOf('const ZH = {')
  const dictsAt = source.indexOf('const DICTS = ')
  const outsideDict = source.slice(0, zhAt) + '\n' + source.slice(dictsAt)
  const unused = zhKeys.filter((key) => !outsideDict.includes(key))
  assert.deepEqual(unused, [], 'M7 no unreferenced i18n keys remain: ' + unused.join(', '))
  // counting: source rows count notes, collection totals still use 收录 only in the ledger
  assert.equal(zh.kbColSource, '来源')
  assert.equal(zh.kbUnitSources, '个来源')
  assert.equal(zh.kbUnitEntries, '条收录')
  assert.equal(zh.kbUnitNotes, '篇笔记')
  assert.equal(zh.kbUnitPending, '条待核')
  assert.equal(zh.kbUnitConflict, '条冲突')
  assert.equal(zh.pbiLibPendingTag, '待核\u00a0{n}\u00a0条')
  assert.equal(zh.pbiLibConfTag, '冲突\u00a0{n}\u00a0条')
  assert.equal(zh.pbiLibNoteUnit, '篇')
  assert.equal(Object.prototype.hasOwnProperty.call(zh, 'kbUnitProjects'), false, 'M7 the project unit key is gone')

  // ProjectManager two-level grouping keeps rename/reorder/hide
  storage.delete('bili-notes.ui.v1')
  const harness = createHarness()
  activeHarness = harness
  const store = { updateProject() {}, createProject() { return 'custom_new' }, moveProject() {} }
  const snap = {
    activeId: 'fav_1',
    projects: [
      { id: 'control', kind: 'control', name: '知识库', icon: '◈', hidden: false },
      { id: 'all', kind: 'all', name: 'B站笔记', icon: '▤', hidden: false },
      { id: 'fav_1', kind: 'collection', name: '厨房', icon: '🍳', hidden: false },
      { id: 'fav_2', kind: 'collection', name: '软件', icon: '📁', hidden: true }
    ]
  }
  const managerEl = harness.React.createElement(statefulModule.__test.components.ProjectManager, { t, store, snapshot: snap, onClose() {} })
  const tree = harness.render(managerEl)
  const groups = findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.split(/\s+/).indexOf('bn-project-group') >= 0)
  assert.equal(groups.length, 2, 'the manager shows exactly sources and collections groups')
  assert.deepEqual(plain(groups.map((el) => el.props['data-project-group'])), ['sources', 'collections'], 'sources come before collections')
  const sourceGroupText = renderNode(groups[0]).text
  const collectionGroupText = renderNode(groups[1]).text
  const namesIn = (group) => findElements(group, (el) => el.props.className === 'bn-project-name-input').map((el) => el.props.value)
  assert.ok(sourceGroupText.includes(t('projectGroupSources')), 'the first group is labelled sources')
  assert.deepEqual(plain(namesIn(groups[0])), ['知识库', 'B站笔记'], 'sources hold the pinned root and B站笔记')
  assert.ok(collectionGroupText.includes(t('projectGroupCollections')), 'the second group is labelled favourites')
  assert.deepEqual(plain(namesIn(groups[1])), ['厨房', '软件'], 'collections stay in the favourites group')
  assert.ok(!renderNode(tree).text.includes('切换位置时原生对话'), 'the stale binding promise is gone from the manager hint')
  assert.ok(renderNode(tree).text.includes('知识库固定在首位'), 'the hint keeps the pinned-first rule')
  assert.equal(findElements(tree, (el) => el.props.className === 'bn-project-name-input').length, 4, 'every row keeps its rename field')
  const visibilityButtons = findElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.split(/\s+/).indexOf('bn-project-visibility') >= 0)
  assert.equal(visibilityButtons.length, 3, 'hide/show remains on every non-pinned row')
  assert.equal(visibilityButtons[0].props.title, t('projectHide'))
  assert.equal(visibilityButtons[1].props.title, t('projectHide'))
  assert.equal(visibilityButtons[2].props.title, t('projectShow'))
  assert.equal(findElements(tree, (el) => el.type === 'button' && el.props.className === 'bn-project-open').length, 1, 'the create action stays')
}

// ---------------------------------------------------------------------------
// Real-host regressions (2026-12-17 night, M8 walkthrough on dsh-zhiku 0.7.2)
// ---------------------------------------------------------------------------
{
  // R-01: a note that no favourite owns still belongs to its source. The ledger
  // used to sum favourite membership only, so a real 1-note library showed 0.
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb' }))
  const unfiledHarness = createHarness()
  activeHarness = unfiledHarness
  const unfiledBase = createWorkbenchApi({ calls: [] })
  const unfiledApi = async (action, payload) => {
    const data = await unfiledBase(action, payload)
    if (action !== 'bootstrap' && action !== 'refresh') return data
    return Object.assign({}, data, {
      collections: [{ id: 'fav_1', title: '餐饮', source: 'bilibili', count: 447, noteCount: 0 }],
      sources: [
        { id: 'bilibili', title: 'B站笔记', available: true, collections: [{ id: 'fav_1', title: '餐饮', source: 'bilibili' }] },
        { id: 'xhs', title: '小红书笔记', available: false, collections: [] }
      ]
    })
  }
  const unfiledEl = unfiledHarness.React.createElement(statefulModule.__test.components.Workbench, {
    t, api: unfiledApi, focusNative: () => ({ ok: true }), overlay: true, onClose() {}
  })
  let unfiledTree = unfiledHarness.render(unfiledEl)
  for (let i = 0; i < 4; i += 1) { await settle(); unfiledTree = unfiledHarness.render(unfiledEl) }
  const unfiledKb = findElements(unfiledTree, (node) => node.type === 'section' && hasClass(node, 'bn-pg-kb'))[0]
  assert.ok(unfiledKb, 'the unfiled scenario renders the kb page')
  const unfiledSource = findElements(unfiledKb, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('bn-kb-source') >= 0 && node.props['data-source'] === 'bilibili')[0]
  assert.ok(unfiledSource, 'the source row renders in the unfiled scenario')
  const unfiledNums = findElements(unfiledSource, (node) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf('bn-kb-num') >= 0).map((node) => renderNode(node).text)
  assert.equal(unfiledNums[0], '447', 'collected entries stay a separate column')
  assert.equal(unfiledNums[1], '1', 'an unfiled note is counted under its source, not as 0 (R-01)')
  // R-02: a favourite scope with no notes follows the scope in its heading too.
  const scopedEl = unfiledHarness.React.createElement(C.LibraryPage, {
    t,
    notes: [{ id: 'note_unfiled', title: '没归属的笔记', pendingCount: 1, divergenceCount: 0, updatedAt: '2026-12-16T00:00:00.000Z' }],
    ui: { libraryCollectionId: 'fav_1', libraryFilter: 'all' },
    collectionDetail: { id: 'fav_1', title: '餐饮', entries: [] },
    collectionStatus: 'ready',
    onFilter() {}, onClearCollection() {}, onOpenNote() {}, onPalette() {}
  })
  let scopedTree = unfiledHarness.render(scopedEl)
  scopedTree = unfiledHarness.render(scopedEl)
  const scopedLib = findElements(scopedTree, (node) => node.type === 'section' && hasClass(node, 'bn-pg-lib'))[0]
  assert.ok(scopedLib, 'the empty favourite scope renders its library page')
  const scopedHead = findElements(scopedLib, (node) => node.type === 'h1')[0]
  assert.ok(renderNode(scopedHead).text.includes(t('pbiFootLib').replace('{n}', '0')), 'the library heading counts the scoped notes, not the whole store (R-02)')
}
// ---------------------------------------------------------------------------
// 0.7.4 · native chat companion, default-open setting and the chat toggle
// ---------------------------------------------------------------------------
{
  const C0 = statefulModule.__test
  assert.equal(C0.helpers.defaultUiState().chatDefaultOpen, true, 'the chat default-open switch starts on')
  assert.equal(C0.helpers.normalizeUiState({}).chatDefaultOpen, true, 'a missing chat switch defaults to on')
  assert.equal(C0.helpers.normalizeUiState({ chatDefaultOpen: false }).chatDefaultOpen, false, 'a stored off switch is kept')

  // Pure scope mapping: list pages own a scope, reading inherits its origin.
  assert.equal(C0.chatScopeOfUi({ page: 'kb' }), 'kb')
  assert.equal(C0.chatScopeOfUi({ page: 'library', libraryCollectionId: null }), 'source:bilibili')
  assert.equal(C0.chatScopeOfUi({ page: 'library', libraryCollectionId: 'fav_food' }), 'collection:fav_food')
  assert.equal(C0.chatScopeOfUi({ page: 'read', readOrigin: { page: 'library', libraryCollectionId: 'fav_food' } }), 'collection:fav_food')
  assert.equal(C0.chatScopeOfUi({ page: 'read', readOrigin: { page: 'kb' } }), 'kb')

  const rootPath = 'C:/data/知库'
  const biliPath = rootPath + '/B站笔记'
  const data = {
    workspace: { dataRoot: rootPath, path: rootPath, title: '知库', id: 'ws-root' },
    sources: [
      {
        id: 'bilibili', title: 'B站笔记', available: true, root: biliPath,
        collections: [
          { id: 'fav_food', title: '餐饮', dir: '餐饮' },
          { id: 'fav_notes', title: '笔记软件', dir: '笔记软件' }
        ]
      },
      { id: 'xhs', title: '小红书笔记', available: false, root: rootPath + '/小红书笔记', collections: [] }
    ]
  }
  const targets = C0.chatTargetsFromBootstrap(data)
  assert.equal(targets.kb.path, rootPath)
  assert.equal(targets['source:bilibili'].path, biliPath)
  assert.equal(targets['collection:fav_food'].path, biliPath + '/收藏夹/餐饮')
  assert.equal(targets['source:xhs'], undefined, 'the placeholder source is never a chat target')
  assert.equal(C0.chatTargetsFromBootstrap({}).kb, undefined)
  // Older collections have no local.dirName; the mirror folder uses the title.
  const legacy = C0.chatTargetsFromBootstrap({ workspace: data.workspace, sources: [{ id: 'bilibili', title: 'B站笔记', available: true, root: biliPath, collections: [{ id: 'fav_legacy', title: '餐饮' }] }] })
  assert.equal(legacy['collection:fav_legacy'].path, biliPath + '/收藏夹/餐饮', 'a collection without dir falls back to its title as folder name')

  // Fake host: one registered root workspace + a session list.
  storage.delete('bili-notes.sessions.v2')
  storage.delete('bili-notes.hostView.v2')
  const norm = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  // The backend registers the 知库 root, the B站 source and its favourite
  // folders while reconciling poll rules; the client only consumes them.
  const wsItems = [
    { workspaceId: 'ws-root', path: rootPath, title: '知库', sessionIds: [] },
    { workspaceId: 'ws-bili', path: biliPath, title: 'B站笔记', sessionIds: [] },
    { workspaceId: 'ws-food', path: biliPath + '/收藏夹/餐饮', title: '餐饮', sessionIds: [] },
    { workspaceId: 'ws-notes-folder', path: biliPath + '/收藏夹/笔记软件', title: '笔记软件', sessionIds: [] }
  ]
  const rows = {}
  let current = ''
  let sessionSeq = 0
  let wsSeq = 0
  const calls = { opened: [], connected: [], sessionsCreated: [], workspaces: [], renamed: [], failRename: false, expanded: [], groupBy: [], panels: [], splitOpens: 0 }
  const sessions = {
    list: { getSnapshot: () => ({ ids: Object.keys(rows), byId: rows, current }) },
    create: async ({ workspaceId }) => {
      const id = 's-fallback-' + (++sessionSeq)
      const ws = wsItems.find((item) => item.workspaceId === workspaceId)
      rows[id] = { id, cwd: ws ? ws.path : '', title: '', updatedAt: new Date().toISOString() }
      calls.sessionsCreated.push(id)
      return id
    }
  }
  const workspaces = {
    list: { getSnapshot: () => ({ items: wsItems, archivedSessionIds: [] }) },
    create: async ({ path }) => {
      const hit = wsItems.find((item) => norm(item.path) === norm(path))
      if (hit) return hit
      const record = { workspaceId: 'ws-' + (++wsSeq), path, title: String(path).split('/').pop(), sessionIds: [] }
      wsItems.push(record)
      calls.workspaces.push({ workspaceId: record.workspaceId, path, title: record.title })
      return record
    },
    rename: async (workspaceId, title) => {
      if (calls.failRename) throw new Error('workspace title conflict')
      const ws = wsItems.find((item) => item.workspaceId === workspaceId)
      if (!ws) throw new Error('unknown workspace ' + workspaceId)
      ws.title = title
      calls.renamed.push({ workspaceId, title })
      return ws
    }
  }
  const uiWorkspace = {
    selection: { getSnapshot: () => ({ sessionId: current }) },
    openSession: async (id) => { if (!rows[id]) throw new Error('unknown session ' + id); current = id; calls.opened.push(id) },
    connectWorkspace: async (workspaceId) => {
      const ws = wsItems.find((item) => item.workspaceId === workspaceId)
      if (!ws) throw new Error('unknown workspace ' + workspaceId)
      const id = 's-' + (++sessionSeq)
      rows[id] = { id, cwd: ws.path, title: '', updatedAt: new Date().toISOString() }
      ws.sessionIds.push(id)
      calls.connected.push({ workspaceId, id, path: ws.path })
      return id
    },
    view: {
      setGroupBy: (mode) => { calls.groupBy.push(mode) },
      setGroupExpanded: (id, on) => { calls.expanded.push([id, on]) }
    }
  }
  const fakeCtx = { get: (name) => ({ sessions, uiWorkspace, workspaces }[name]) }
  const split = { open: async () => { calls.splitOpens += 1; return { ok: true, active: true } } }
  const companion = C0.createChatCompanion(fakeCtx, {
    split,
    selectHostPanel: (id) => { calls.panels.push(id) },
    waitReady: async () => true
  })
  assert.equal(companion.canOpen(), true, 'a host with uiWorkspace can open the chat')
  const prepared = await companion.prepare(data)
  assert.equal(prepared.ok, true)
  assert.deepEqual(calls.groupBy, ['workspace-tree'], 'the host workspace list is switched to tree grouping once')
  assert.equal(calls.workspaces.length, 0, 'opening chat never creates host workspaces; the backend reconciliation owns registration')
  assert.ok(wsItems.some((row) => row.path === biliPath && row.title === 'B站笔记'), 'the backend-registered source workspace is reused')
  assert.ok(wsItems.some((row) => row.path === biliPath + '/收藏夹/餐饮' && row.title === '餐饮'), 'the backend-registered favourite folder is reused under its real folder name')
  assert.ok(calls.expanded.some(([id, on]) => id === 'ws-root' && on === true), 'the 知库 workspace is expanded on entry')

  const first = await companion.open('kb', data)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(rows[first.id].cwd, rootPath, 'the 知库 conversation lives in the data root workspace')
  assert.equal(current, first.id, 'the host conversation lands on the 知库 session')
  assert.equal(calls.splitOpens, 1, 'opening the chat squeezes it with the native split')
  assert.deepEqual(JSON.parse(storage.get('bili-notes.sessions.v2')).map, { kb: first.id })

  const food = await companion.open('collection:fav_food', data)
  assert.equal(food.ok, true, JSON.stringify(food))
  assert.notEqual(food.id, first.id, 'each favourite owns its own conversation')
  assert.equal(rows[food.id].cwd, biliPath + '/收藏夹/餐饮', 'the favourite conversation runs inside its folder workspace')
  assert.equal(calls.splitOpens, 2)
  assert.deepEqual(JSON.parse(storage.get('bili-notes.sessions.v2')).map, { kb: first.id, 'collection:fav_food': food.id })
  const openedBeforeSync = calls.opened.length
  const synced = await companion.syncScope('collection:fav_food', data)
  assert.equal(synced.ok, true)
  assert.equal(calls.opened.length, openedBeforeSync, 'syncing the scope already on screen does not navigate again')
  assert.equal(JSON.parse(storage.get('bili-notes.sessions.v2')).map['collection:fav_food'], food.id, 'the mapping is reused, no duplicate chat')
  const reopened = await companion.open('kb', data)
  assert.equal(reopened.id, first.id, 'returning to 知库 reuses its conversation')
  assert.equal(Object.keys(rows).length, 2, 'no extra sessions were created')

  // Host workspace display names sync with collection titles even when dirName is fav_<id>.
  const favDirPath = biliPath + '/收藏夹/fav_64251775'
  wsItems.push({ workspaceId: 'ws-fav-id', path: favDirPath, title: 'fav_64251775', sessionIds: [] })
  const favData = { workspace: data.workspace, sources: [{ id: 'bilibili', title: 'B站笔记', available: true, root: biliPath, collections: [{ id: 'fav_id', title: '默认收藏夹', dir: 'fav_64251775' }] }] }
  const sync1 = await companion.prepare(favData)
  assert.equal(sync1.ok, true)
  assert.equal(wsItems.find((item) => item.workspaceId === 'ws-fav-id').title, '默认收藏夹', 'existing fav_<id> workspace title is renamed to the collection title')
  assert.ok(calls.renamed.some((call) => call.workspaceId === 'ws-fav-id' && call.title === '默认收藏夹'))
  const renamedBefore = calls.renamed.length
  await companion.prepare(favData)
  assert.equal(calls.renamed.length, renamedBefore, 'cached title signature skips redundant renames')
  const favRenamedData = { workspace: data.workspace, sources: [{ id: 'bilibili', title: 'B站笔记', available: true, root: biliPath, collections: [{ id: 'fav_id', title: '默认收藏', dir: 'fav_64251775' }] }] }
  calls.failRename = true
  const tolerant = await companion.prepare(favRenamedData)
  assert.equal(tolerant.ok, true, 'host rename rejection never breaks chat preparation')
  assert.equal(wsItems.find((item) => item.workspaceId === 'ws-fav-id').title, '默认收藏夹', 'rejected rename leaves the previous title intact')
  calls.failRename = false
  const favRecoveredData = { workspace: data.workspace, sources: [{ id: 'bilibili', title: 'B站笔记', available: true, root: biliPath, collections: [{ id: 'fav_id', title: '默认收藏(新)', dir: 'fav_64251775' }] }] }
  const favSync3 = await companion.prepare(favRecoveredData)
  assert.equal(favSync3.ok, true)
  assert.equal(wsItems.find((item) => item.workspaceId === 'ws-fav-id').title, '默认收藏(新)', 'B站 collection rename propagates to host workspace title on next changed bootstrap')
  assert.equal(Object.keys(rows).length, 2, 'retitling workspaces never creates or moves sessions')
  wsItems.push({ workspaceId: 'ws-fav-bg', path: biliPath + '/收藏夹/fav_999', title: 'fav_999', sessionIds: [] })
  const wsCreateBeforeBg = calls.workspaces.length
  await companion.syncTitles({ workspace: { dataRoot: rootPath, title: '根目录改名不碰' }, sources: [{ id: 'bilibili', title: 'B站笔记', available: true, root: biliPath, collections: [{ id: 'fav_bg', title: '餐饮', dir: 'fav_999' }] }] })
  assert.equal(wsItems.find((item) => item.workspaceId === 'ws-fav-bg').title, '餐饮', 'syncTitles renames fav_<id> workspaces on bootstrap without chat prepare')
  assert.equal(wsItems[0].title, '知库', 'background title sync leaves the kb root workspace title alone')
  assert.equal(calls.workspaces.length, wsCreateBeforeBg, 'background title sync never creates new workspaces')

  companion.suppressNextEntry()
  assert.equal(companion.consumeSuppressed(), true, 'returning to the shell suppresses one auto-open')
  assert.equal(companion.consumeSuppressed(), false, 'the suppression is one-shot')
  storage.delete('bili-notes.sessions.v2')
  storage.delete('bili-notes.hostView.v2')
}

// A flat (v2) library shares its data root as the source root. The source
// target must reuse the root workspace title so it never renames 知库 to
// B站笔记; the source scope still owns its own chat session.
{
  const C1 = statefulModule.__test
  storage.delete('bili-notes.sessions.v2')
  const rootPath = 'C:/data/知库'
  const flatData = {
    workspace: { dataRoot: rootPath, path: rootPath, title: '知库', id: 'ws-flat' },
    sources: [{ id: 'bilibili', title: 'B站笔记', available: true, root: rootPath, collections: [{ id: 'fav_food', title: '餐饮', dir: '餐饮' }] }]
  }
  const flatTargets = C1.chatTargetsFromBootstrap(flatData)
  assert.equal(flatTargets.kb.title, '知库')
  assert.equal(flatTargets['source:bilibili'].path, rootPath, 'flat v2 source shares the data root path')
  assert.equal(flatTargets['source:bilibili'].title, '知库', 'flat v2 source reuses the root workspace title')
  assert.equal(flatTargets['collection:fav_food'].path, rootPath + '/收藏夹/餐饮', 'favourites still get their own folder target')

  const norm = (value) => String(value || '').toLowerCase()
  const flatItems = [{ workspaceId: 'ws-flat', path: rootPath, title: '知库', sessionIds: [] }]
  const flatRenamed = []
  const flatRows = {}
  let flatCurrent = ''
  let flatSeq = 0
  let flatWsSeq = 0
  const flatWorkspaces = {
    list: { getSnapshot: () => ({ items: flatItems, archivedSessionIds: [] }) },
    create: async ({ path }) => {
      const hit = flatItems.find((item) => norm(item.path) === norm(path))
      if (hit) return hit
      const record = { workspaceId: 'ws-fav-' + (++flatWsSeq), path, title: String(path).split('/').pop(), sessionIds: [] }
      flatItems.push(record)
      return record
    },
    rename: async (workspaceId, title) => {
      const ws = flatItems.find((item) => item.workspaceId === workspaceId)
      ws.title = title
      flatRenamed.push({ workspaceId, title })
      return ws
    }
  }
  const flatSessions = { list: { getSnapshot: () => ({ ids: Object.keys(flatRows), byId: flatRows, current: flatCurrent }) } }
  const flatUi = {
    selection: { getSnapshot: () => ({ sessionId: flatCurrent }) },
    openSession: async (id) => { flatCurrent = id; return { ok: true } },
    connectWorkspace: async (workspaceId) => {
      const ws = flatItems.find((item) => item.workspaceId === workspaceId)
      const id = 's-flat-' + (++flatSeq)
      flatRows[id] = { id, cwd: ws.path, title: '', updatedAt: new Date().toISOString() }
      ws.sessionIds.push(id)
      return id
    },
    view: { setGroupBy() {}, setGroupExpanded() {} }
  }
  const flatCtx = { get: (name) => ({ sessions: flatSessions, uiWorkspace: flatUi, workspaces: flatWorkspaces }[name]) }
  const flatCompanion = C1.createChatCompanion(flatCtx, { split: { open: async () => ({ ok: true, active: true }) }, selectHostPanel: () => {}, waitReady: async () => true })
  const preparedFlat = await flatCompanion.prepare(flatData)
  assert.equal(preparedFlat.ok, true)
  assert.equal(flatItems[0].title, '知库', 'prepare never renames the flat data root to B站笔记')
  assert.equal(flatRenamed.length, 0, 'no rename is issued for the shared root path')
  const flatOpened = await flatCompanion.open('source:bilibili', flatData)
  assert.equal(flatOpened.ok, true, JSON.stringify(flatOpened))
  assert.equal(flatRows[flatOpened.id].cwd, rootPath, 'the flat source chat stays in the root workspace')
  assert.equal(flatItems[0].title, '知库', 'opening the source chat keeps the root workspace title')
  await flatCompanion.syncTitles(flatData)
  assert.equal(flatItems[0].title, '知库', 'background title sync also leaves the root title alone')
  assert.equal(flatRenamed.some((row) => row.workspaceId === 'ws-flat'), false)
  storage.delete('bili-notes.sessions.v2')
}

// The top-right button reflects whether the chat is open, and clicking it from
// the full-width shell asks the companion to open the current scope.
{
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'kb', chatDefaultOpen: false }))
  const H2 = statefulModule.__test
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const api = createWorkbenchApi({ calls })
  const openCalls = []
  let mainExitCalls = 0
  const chat = {
    prepare: () => Promise.resolve({ ok: true }),
    canOpen: () => true,
    consumeSuppressed: () => false,
    open: (scope, data) => { openCalls.push({ scope, hasData: Boolean(data) }); return Promise.resolve({ ok: true }) }
  }
  const split = {
    snapshot: () => ({ active: false, busy: false, chatW: 340, geom: null }),
    subscribe: () => () => {},
    open: async () => ({ ok: true, active: true }),
    close: () => ({ ok: true, active: false }),
    setChatW() {}
  }
  const el = harness.React.createElement(H2.components.Workbench, {
    t, api, focusNative: () => ({ ok: true }),
    surface: 'main', overlay: false, split, chat,
    onClose: () => { mainExitCalls += 1 },
    selectHostPanel: () => true, readerWaitMs: 0
  })
  let tree = harness.render(el)
  for (let i = 0; i < 5; i += 1) { await settle(); tree = harness.render(el) }
  const button = () => findElements(tree, (node) => node.type === 'button' && node.props['data-top'] === 'toggle-chat')[0]
  assert.ok(button(), 'the top bar carries the chat toggle')
  assert.equal(button().props['aria-expanded'], 'false', 'the full-width shell says the chat is collapsed')
  assert.ok(renderNode(button()).text.includes(t('topExpandChat')), 'the button offers to open the chat')
  assert.equal(openCalls.length, 0, 'with the default off, entering does not open the chat')
  button().props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  assert.equal(openCalls.length, 1, 'clicking the button asks to open the chat')
  assert.equal(openCalls[0].scope, 'kb', 'the chat opens at the visible page scope')
  assert.equal(openCalls[0].hasData, true, 'the chat uses the loaded bootstrap payload')
  const exitButton = findElements(tree, (node) => node.type === 'button' && node.props['data-exit'] === 'true')[0]
  assert.ok(exitButton, 'the collapsed main shell still offers 关闭知库')
  exitButton.props.onClick()
  assert.equal(mainExitCalls, 1, 'clicking 关闭知库 calls the exit hand-off')
  assert.equal(openCalls.length, 1, 'closing Zhiku is separate from opening the chat')
  storage.delete('bili-notes.ui.v1')
}

// Aggregate page note titles are real buttons: clicking the title opens the note
// just like the trailing 打开 → link.
{
  const H4 = statefulModule.__test
  const harness = createHarness()
  activeHarness = harness
  const opened = []
  const sample = { id: 'note_title_link', title: '标题可点', source: { owner: '演示来源' }, pendingCount: 1, divergenceCount: 0, claimCount: 2, updatedAt: '2026-12-17T00:00:00.000Z' }
  const tree = harness.render(harness.React.createElement(H4.components.KbPage, {
    t,
    notes: [sample],
    collections: [],
    projects: [],
    sources: [{ id: 'bilibili', title: 'B站笔记', available: true, collections: [] }],
    onOpenNote: (id) => opened.push(id),
    onOpenCollection: () => {}
  }))
  const titleButtons = findElements(tree, (node) => node.type === 'button' && node.props['data-open-note-title'] === sample.id)
  assert.equal(titleButtons.length, 2, 'both 待核与冲突 and 最近笔记 link the note title')
  assert.equal(titleButtons[0].props.title, t('a11yOpenNote'), 'the title button announces that it opens the note')
  titleButtons[0].props.onClick()
  titleButtons[1].props.onClick()
  assert.deepEqual(opened, [sample.id, sample.id], 'clicking either title opens the same note')
  const arrowButtons = findElements(tree, (node) => node.type === 'button' && node.props['data-open-note'] === sample.id)
  assert.equal(arrowButtons.length, 2, 'the trailing 打开 → buttons stay as a second affordance')
  assert.ok(css.includes('.bn-root--paper .bn-kb-item-link:hover b{color:var(--bn-red);text-decoration:underline'), 'title links get a visible hover affordance')
  assert.ok(css.includes('.bn-root--paper .bn-kb-item-link:focus-visible{outline:2px solid var(--bn-red)'), 'title links keep a keyboard focus ring')
}

// Source overview rows: every available source is a real button that asks the
// workbench to open its note library; unavailable placeholders never render.
{
  const H4 = statefulModule.__test
  const harness = createHarness()
  activeHarness = harness
  const openedSources = []
  const sources = [
    { id: 'bilibili', title: 'B站笔记', available: true, collections: [] },
    { id: 'xhs', title: '小红书笔记', available: false, collections: [] }
  ]
  const grouped = harness.render(harness.React.createElement(H4.components.KbPage, {
    t, notes: [], collections: [], projects: [], sources,
    onOpenSource: (id) => openedSources.push(id), onOpenCollection: () => {}
  }))
  const groupedButtons = findElements(grouped, (node) => node.type === 'button' && node.props['data-open-source'] === 'bilibili')
  assert.equal(groupedButtons.length, 1, 'the live grouped source row is one native button')
  assert.equal(groupedButtons[0].props.type, 'button', 'source opening never submits or toggles anything')
  assert.equal(groupedButtons[0].props['aria-label'], '打开「B站笔记」的笔记库', 'the source button names its destination')
  assert.equal(groupedButtons[0].props.title, groupedButtons[0].props['aria-label'], 'pointer users get the same explanation')
  assert.ok(groupedButtons[0].props.className.includes('bn-kb-source--link'), 'the available row carries the interactive style hook')
  assert.equal(groupedButtons[0].props['data-available'], 'true', 'available state is kept for styles and probes')
  assert.ok(renderNode(groupedButtons[0]).text.includes('B站笔记'), 'the visible title is still the source name')
  groupedButtons[0].props.onClick()
  assert.deepEqual(openedSources, ['bilibili'], 'clicking the source row requests that source')
  assert.equal(findElements(grouped, (node) => node.props['data-source'] === 'xhs').length, 0, 'unavailable sources are not rendered as clickable rows')
  const fallbackOpened = []
  const fallback = harness.render(harness.React.createElement(H4.components.KbPage, {
    t, notes: [], collections: [], projects: [], sources: [],
    onOpenSource: (id) => fallbackOpened.push(id), onOpenCollection: () => {}
  }))
  const fallbackButtons = findElements(fallback, (node) => node.type === 'button' && node.props['data-open-source'] === 'bilibili')
  assert.equal(fallbackButtons.length, 1, 'the legacy ungrouped single-source fallback row is clickable too')
  assert.equal(fallbackButtons[0].props.title, '打开「B站笔记」的笔记库', 'fallback uses the same localized label')
  fallbackButtons[0].props.onClick()
  assert.deepEqual(fallbackOpened, ['bilibili'], 'fallback click requests the live source id')
  assert.deepEqual(findElements(fallback, (node) => node.props['data-open-source'] !== undefined).map((node) => node.props['data-open-source']), ['bilibili'], 'fallback keeps a single link for the one source')
  const staticTree = harness.render(harness.React.createElement(H4.components.KbPage, {
    t, notes: [], collections: [], projects: [], sources, onOpenCollection: () => {}
  }))
  assert.equal(findElements(staticTree, (node) => node.type === 'button' && node.props['data-source'] === 'bilibili').length, 0, 'a host without an onOpenSource callback gets no dead button')
  assert.equal(findElements(staticTree, (node) => node.type === 'div' && node.props['data-source'] === 'bilibili').length, 1, 'the row stays a static div when navigation is unavailable')
  assert.ok(css.includes('.bn-root.bn-root--paper button.bn-kb-source--link{width:100%;cursor:pointer;text-align:left;border-radius:6px'), 'the whole source row shows a pointer cursor')
  assert.ok(css.includes('button.bn-kb-source--link:hover .bn-kb-src-title b{color:var(--bn-red);text-decoration:underline'), 'hover tints and underlines the source title')
  assert.ok(css.includes('button.bn-kb-source--link:active{background:color-mix(in srgb,var(--bn-line) 40%,transparent)}'), 'press gives immediate feedback')
  assert.ok(css.includes('.bn-root.bn-root--paper :is(button,input,select,textarea,a,[tabindex]):focus-visible') && css.includes('outline:2px solid var(--bn-red) !important;outline-offset:2px !important'), 'the native source button inherits the visible keyboard focus ring')
  assert.ok(t('pbiKbOpenSource').includes('{name}') && t('pbiKbOpenSource').includes('笔记库'), 'the new tooltip is localized and keeps its source-name slot')
  storage.delete('bili-notes.ui.v1')
}

// ---------------------------------------------------------------------------
// 0.9.6: annotated screenshot fixes — folder picker, pending locators,
// same-second rows, snapshot reader, template projections
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const calls = []
  const picked = 'D:\\kb-parent'
  const api = async (action, payload) => {
    calls.push({ action, payload })
    return action === 'update_workspace_location' ? { ok: true } : {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.WorkspaceLocationSettings, {
    t, api,
    workspace: { path: 'C:\\ws\\知库', dataParent: 'C:\\ws', dataDirName: '知库', title: '知库' },
    pickFolder: async () => picked
  })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const pickButton = () => findElements(tree, (node) => node.type === 'button' && node.props['data-setting'] === 'pick-workspace-folder')[0]
  assert.ok(pickButton(), 'the location form offers a folder-picker button')
  assert.equal(pickButton().props.disabled, false, 'the picker is enabled when the host supports it')
  pickButton().props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  const pathInput = () => findElements(tree, (node) => node.type === 'input' && node.props['aria-label'] === t('settingsWorkspacePath'))[0]
  assert.equal(pathInput().props.value, picked, 'the picked folder fills the save location input')
  buttonLabelled(tree, t('settingsWorkspaceSave')).props.onClick()
  await settle()
  await settle()
  const saved = calls.find((call) => call.action === 'update_workspace_location')
  assert.ok(saved, 'saving after picking still posts update_workspace_location')
  assert.equal(saved.payload.path, picked, 'the picked path is what gets saved')

  const harness2 = createHarness()
  activeHarness = harness2
  const noPicker = harness2.render(harness2.React.createElement(statefulModule.__test.components.WorkspaceLocationSettings, {
    t, api, workspace: { path: 'C:\\ws\\知库', dataParent: 'C:\\ws', dataDirName: '知库', title: '知库' }
  }))
  const disabledPick = findElements(noPicker, (node) => node.type === 'button' && node.props['data-setting'] === 'pick-workspace-folder')[0]
  assert.ok(disabledPick, 'the picker button still renders without host support')
  assert.equal(disabledPick.props.disabled, true, 'the picker is disabled when the host exposes no picker')
  assert.equal(disabledPick.props.title, t('settingsWorkspacePickFolderUnavailable'), 'the disabled picker explains why')
  activeHarness = harness
}

{
  const mkAnchor = (id, start, end, quote) => ({ id, start, end, quote, sourceLevel: 'community', provenance: 'ai', kind: 'subtitle', evidence: { subtitle: quote, danmaku: [], comments: [] } })
  const pendingOf = (id, text, reason = 'NO_SECOND_SOURCE') => ({ claimId: id, text, reason })
  const baseClaims = [
    { id: 'claim_1', text: 'AI 转写，待核对：第一句待核的话', cite: [], anchors: [], unresolved: true, pendingReason: 'NO_SECOND_SOURCE' },
    { id: 'claim_2', text: 'AI 转写，待核对：你看这个字幕里面提到了BibiGPT这个关键词[2]', cite: [2], anchors: ['a2'], unresolved: false, pendingReason: null },
    { id: 'claim_3', text: 'AI 转写，待核对：你可以去搜索关键词[3]', cite: [3], anchors: ['a3'], unresolved: false, pendingReason: null },
    { id: 'claim_4', text: 'AI 转写，待核对：主题可以自动切换[4]', cite: [4], anchors: ['a4'], unresolved: false, pendingReason: null },
    { id: 'claim_5', text: 'AI 转写，待核对：我刚刚又搜了一个dify视频', cite: [], anchors: [], unresolved: true, pendingReason: 'NO_SECOND_SOURCE' }
  ]
  const anchors = [mkAnchor('a2', 30.9, 34.3, '你看这个字幕里面提到了BibiGPT这个关键词'), mkAnchor('a3', 46.1, 50.6, '你可以去搜索关键词'), mkAnchor('a4', 59.5, 62.9, '主题可以自动切换')]
  const pending = [pendingOf('claim_1', baseClaims[0].text), pendingOf('claim_5', baseClaims[4].text)]
  const genericOld = { id: 'note_cursor', title: 'Cursor', template: 'generic', templateId: 'generic', templateData: { summary: 'AI 转写，待核对：你看这个字幕里面提到了BibiGPT这个关键词' }, claims: baseClaims, anchors, pending, divergence: [], sources: [], quality: { secondSource: 'partial' }, source: { provenance: 'ai' } }
  const gm = H.buildTemplateModel(genericOld)
  assert.equal(gm.structured, false, 'a mechanical summary equal to a claim is not treated as a template outcome')
  assert.equal(gm.templateFallback, true)
  assert.equal(gm.outcome, '', 'no fake outcome remains')
  assert.equal(gm.steps.length, 3, 'resolved claims become points')
  assert.equal(gm.cautions.length, 2, 'pending claims become cautions')
  assert.equal(gm.steps[0].title, '你看这个字幕里面提到了BibiGPT这个关键词', 'display strips the provenance prefix and citation markers')
  assert.equal(gm.stepsLabelKey, 'pbiStepPoints', 'neutral fallback notes use the neutral points label')
  assert.equal(H.readableClaimText('AI 转写，待核对：主题可以自动切换[4]'), '主题可以自动切换')
  assert.equal(H.normalizeSecondSource('partial').status, 'partial', 'a string secondSource status is still understood')
  assert.equal(H.claimStatusOf(Object.assign({}, genericOld, { quality: { secondSource: { status: 'partial' } } }), baseClaims[1]), 'single', 'a partial second-source check never reads as verified')

  const opinionOld = Object.assign({}, genericOld, {
    templateId: 'opinion', templateData: {
      thesis: 'AI 转写，待核对：你看这个字幕里面提到了BibiGPT这个关键词',
      arguments: [{ text: baseClaims[1].text, claimId: 'claim_2' }, { text: baseClaims[2].text, claimId: 'claim_3' }, { text: baseClaims[3].text, claimId: 'claim_4' }],
      pending: [{ kind: 'pending', title: baseClaims[0].text, claimId: 'claim_1' }, { kind: 'pending', title: baseClaims[4].text, claimId: 'claim_5' }]
    }
  })
  const om = H.buildTemplateModel(opinionOld)
  assert.equal(om.structured, true, 'opinion arguments/pending are real template fields')
  assert.equal(om.outcome, '', 'a duplicated thesis is not shown as an invented summary')
  assert.equal(om.steps.length, 3)
  assert.equal(om.cautions.length, 2)
  assert.equal(om.steps[0].title, '你看这个字幕里面提到了BibiGPT这个关键词')
  assert.equal(om.stepsLabelKey, 'pbiStepArguments')

  const reviewOld = Object.assign({}, genericOld, {
    templateId: 'review', templateData: {
      verdict: 'AI 转写，待核对：你看这个字幕里面提到了BibiGPT这个关键词',
      results: [{ dimension: '结论 1', value: baseClaims[1].text, claimId: 'claim_2' }, { dimension: '结论 2', value: baseClaims[2].text, claimId: 'claim_3' }],
      disclosure: '原片未披露'
    }
  })
  const rm = H.buildTemplateModel(reviewOld)
  assert.equal(rm.structured, true)
  assert.equal(rm.steps.length, 2)
  assert.equal(rm.steps[0].detail, '结论 1')
  assert.equal(rm.cautions.length, 2, 'every uncovered pending claim still gets a caution row')
  assert.equal(rm.cautions[0].claimId, 'claim_1')
  assert.equal(rm.cautions[1].claimId, 'claim_5')
  assert.ok(rm.params.some((row) => row.labelKey === 'pbiDisclosure' && row.value === '原片未披露'), 'review disclosure is shown')
  assert.equal(rm.stepsLabelKey, 'pbiStepResults')

  const modelNote = Object.assign({}, genericOld, { templateData: null, templateId: 'generic', overview: '这是一个整理稿导语。', titleSource: 'model', claims: [
    { id: 'claim_2', text: '你看字幕提到了 BibiGPT 这个关键词[2]', cite: [2], anchors: ['a2'], unresolved: false, pendingReason: null },
    { id: 'claim_5', text: '后来又搜了一个 dify 视频', cite: [], anchors: [], unresolved: true, pendingReason: 'NO_SECOND_SOURCE' }
  ], pending: [pendingOf('claim_5', '后来又搜了一个 dify 视频')] })
  const mm = H.buildTemplateModel(modelNote)
  assert.equal(mm.outcome, '这是一个整理稿导语。', 'a model-written overview becomes the lead')
  assert.equal(mm.structured, false)
  assert.equal(mm.steps.length, 1)
  assert.equal(mm.cautions.length, 1)

  const located = H.attachPendingLocators({
    id: 'note_cursor', claims: [baseClaims[0]], anchors: [], pending
  }, [{ start: 0.066, end: 0.966, text: 'Hello，大家好！' }, { start: 4.133, end: 8.6, text: '第一句待核的话' }])
  assert.equal(located.anchors.length, 1, 'a pending claim without anchors finds its subtitle row in memory')
  assert.equal(located.claims[0].anchors.length, 1)
  assert.equal(located.claims[0].unresolved, true, 'locating the first-source anchor does not resolve the pending claim')
  assert.equal(H.claimAnchors(located, located.claims[0])[0].start, 4.133)
  assert.equal(H.attachPendingLocators(located, [{ start: 4.133, end: 8.6, text: '第一句待核的话' }]), located, 'locator attachment is idempotent')

  const seconds = { subs: [{ start: 0.066, end: 0.966, text: 'Hello，大家好！' }, { start: 4.133, end: 8.6, text: '第一句待核的话' }], dan: [{ time: 10.28, text: '太好用了！' }, { time: 4.7, text: '哈哈' }] }
  assert.deepEqual(plain(H.snapshotSecondRows(seconds, 0)), { subs: [{ time: 0.066, text: 'Hello，大家好！' }], dan: [] })
  assert.deepEqual(plain(H.snapshotSecondRows(seconds, 4)), { subs: [{ time: 4.133, text: '第一句待核的话' }], dan: [{ time: 4.7, text: '哈哈' }] })
  assert.deepEqual(plain(H.snapshotSecondRows(seconds, 10).dan), [{ time: 10.28, text: '太好用了！' }])
  assert.deepEqual(plain(H.snapshotSecondRows(seconds, 1)), { subs: [], dan: [] })
  assert.equal(H.snapshotAnchorRows(seconds, { start: 4.133, end: 8.6 }).subs.length, 1)

  const parsedSubs = H.normalizeSnapshotItems('sub', { items: [{ start: 4.133, end: 8.6, text: '句子' }], total: 1 })
  assert.equal(parsedSubs.items[0].time, '00:04', 'subtitle clock is formatted, not mislabelled as danmaku')
  const parsedHot = H.normalizeSnapshotItems('hot', { items: [{ rpid: '1', text: '热评', like: 12, repliesCount: 2, replies: [{ text: '回复 @甲 :同意', like: 3 }, '第二条回复'] }], total: 1 })
  assert.equal(parsedHot.items[0].replies.length, 2, 'hot-comment replies are preserved for nested rendering')
  assert.equal(parsedHot.items[0].likes, 12)
  assert.equal(parsedHot.items[0].replies[0].likes, 3)
  assert.ok(css.includes('.bn-root--paper .bn-rd-param b{display:block;font-size:12.5px;font-weight:600;color:var(--bn-ink);line-height:1.55;white-space:normal;overflow-wrap:anywhere}'), 'recipe param values wrap in full instead of being clipped with an ellipsis')
}

// ---------------------------------------------------------------------------
// 0.9.12 · E2/E6/E7/E8 UI: settings, export/version menus, evidence frame hook
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const apiCalls = []
  const saved = { transcript: {}, visual: {}, versions: {} }
  const providers = [{
    id: 'sensevoice-local', name: 'SenseVoice Small', location: 'host-local', languages: ['auto', 'zh'],
    preparation: { phase: 'unprepared' }, downloadSources: ['https://huggingface.co'],
  }]
  const api = async (action, payload) => {
    apiCalls.push({ action, payload })
    if (action === 'speech_status') return { ok: true, available: true, providers, selection: null, transcript: { order: ['bilibili', 'local', 'cloud'] }, effective: {} }
    if (action === 'speech_prepare') {
      providers[0].preparation = { phase: 'downloading', completedBytes: 40, totalBytes: 100 }
      return { ok: true, available: true, providers, preparedProviderId: payload.providerId }
    }
    if (action === 'speech_cancel') {
      providers[0].preparation = { phase: 'cancelled' }
      return { ok: true, available: true, providers, cancelledProviderId: payload.providerId }
    }
    return { ok: true }
  }
  const props = {
    t, api, ui: { receiptDefaultOpen: true, chatDefaultOpen: true },
    snapshotSettings: { enabled: true, videoBackup: true, hotCommentsLimit: 100, videoQuality: 'space' },
    transcriptSettings: { order: ['bilibili', 'local', 'cloud'], localProviderId: 'sensevoice-local', cloudProviderId: '', language: 'auto' },
    versionsSettings: { keep: 10 }, visualSettings: { enabled: true, maxWidth: 640 },
    onPatchUi: () => {}, onSetSnapshot: async () => true,
    onSetTranscript: async (patch) => { saved.transcript = { ...saved.transcript, ...patch }; return { order: ['bilibili', 'local', 'cloud'], localProviderId: 'sensevoice-local', cloudProviderId: '', language: 'auto', ...saved.transcript } },
    onSetVisual: async (patch) => { saved.visual = { ...saved.visual, ...patch }; return { enabled: true, maxWidth: 640, ...saved.visual } },
    onSetVersions: async (patch) => { saved.versions = { ...saved.versions, ...patch }; return { ...saved.versions } },
    notify: () => {},
  }
  const element = harness.React.createElement(statefulModule.__test.components.SettingsPage, props)
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  assert.equal(findElements(tree, (el) => el.props && el.props['data-group'] === 'transcript').length, 1, 'E6 settings group renders')
  assert.equal(findElements(tree, (el) => el.props && el.props['data-group'] === 'evidence').length, 1, 'E8/E7 settings group renders')
  const orderRows = findElements(tree, (el) => el.props && el.props['data-source'] && el.props['data-source'].length > 0 && String(el.props.className || '').includes('bn-set-order-row'))
  assert.deepEqual(orderRows.map((row) => row.props['data-source']), ['bilibili', 'local', 'cloud'])
  assert.ok(findElements(tree, (el) => el.props && el.props['data-setting'] === 'localProviderId').length === 1, 'local provider dropdown renders after speech_status')
  assert.ok(renderNode(tree).text.includes(t('pbiAsrStatusUnprepared')), 'unprepared model state is shown honestly')
  const moveDown = findElements(tree, (el) => el.type === 'button' && el.props['data-asr-move'] === 'down' && el.props['aria-label'].includes(t('pbiAsrSourceBilibili')))[0]
  assert.ok(moveDown, 'order move control exists')
  moveDown.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.deepEqual(saved.transcript.order, ['local', 'bilibili', 'cloud'], 'moving the first source down saves a new order')
  const prepare = findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'asrPrepare')[0]
  assert.ok(prepare, 'one-click setup button exists')
  prepare.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_prepare' && call.payload.providerId === 'sensevoice-local'), 'one-click setup calls host prepare for the selected local model')
  assert.ok(renderNode(tree).text.includes(t('pbiAsrStatusDownloading').replace('{pct}', '40')), 'download progress percentage is shown')
  const cancel = findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'asrCancel')[0]
  assert.ok(cancel, 'cancel appears while downloading')
  cancel.props.onClick()
  await settle()
  assert.ok(apiCalls.some((call) => call.action === 'speech_cancel'), 'cancel calls speech_cancel')
  const keepInput = findElements(tree, (el) => el.type === 'input' && el.props['data-setting'] === 'versionsKeep')[0]
  assert.ok(keepInput, 'version retention input exists')
  keepInput.props.onChange({ target: { value: '25' } })
  tree = harness.render(element)
  const keepInput2 = findElements(tree, (el) => el.type === 'input' && el.props['data-setting'] === 'versionsKeep')[0]
  assert.equal(keepInput2.props.value, '25', 'retention draft accepts the new count')
  assert.equal(keepInput2.props.onBlur, undefined, 'leaving the retention field never saves silently')
  const keepSave = findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'versionsKeepSave')[0]
  assert.ok(keepSave, 'the retention row exposes an explicit Save button')
  keepSave.props.onClick()
  await settle()
  await settle()
  tree = harness.render(element)
  assert.equal(saved.versions.keep, 25, 'retention count is saved as an integer by the Save button')
  const visualSwitch = findElements(tree, (el) => el.type === 'button' && el.props['data-setting'] === 'visualEnabled')[0]
  visualSwitch.props.onClick()
  await settle()
  assert.equal(saved.visual.enabled, false, 'evidence frame switch saves the new value')
  const widthSelect = findElements(tree, (el) => el.type === 'select' && el.props['data-setting'] === 'visualMaxWidth')[0]
  widthSelect.props.onChange({ target: { value: '960' } })
  await settle()
  assert.equal(saved.visual.maxWidth, 960, 'evidence frame width saves as a number')
}

{
  // E7 version menu: list on open, two-step confirm, and restore callback.
  const harness = createHarness()
  activeHarness = harness
  const restored = []
  const loaded = []
  const model = H.buildTemplateModel(paperNote)
  const props = {
    t, ui: { marginOpen: false, activeClaimId: null, receiptOpen: false },
    note: paperNote, model,
    versionsState: { status: 'ready', keep: 10, items: [
      { versionId: 'v20261219T040000000Z-aaaaaa', savedAt: '2026-12-19T04:00:00.000Z', templateId: 'recipe', claimCount: 4, pendingCount: 1, title: '旧版' },
    ] },
    onLoadVersions: () => loaded.push(1),
    onRestoreVersion: async (versionId) => { restored.push(versionId); return true },
    onExport: () => {},
  }
  const element = harness.React.createElement(statefulModule.__test.components.ReadPaper, props)
  let tree = harness.render(element)
  assert.equal(findElements(tree, (el) => el.type === 'summary' && el.props['data-tool'] === 'export').length, 1, 'export menu summary renders')
  assert.equal(findElements(tree, (el) => el.type === 'summary' && el.props['data-tool'] === 'versions').length, 1, 'versions menu summary renders')
  const exportButtons = findElements(tree, (el) => el.type === 'button' && el.props['data-export'])
  assert.deepEqual(exportButtons.map((el) => el.props['data-export']), ['copy', 'md', 'html'])
  const details = findElements(tree, (el) => el.props && String(el.props.className || '').includes('bn-ver-menu'))[0]
  details.props.onToggle({ currentTarget: { open: true } })
  assert.equal(loaded.length, 1, 'opening the version menu loads versions')
  const restore = findElements(tree, (el) => el.type === 'button' && el.props['data-version-action'] === 'restore')[0]
  assert.ok(restore, 'restore button exists for a version')
  restore.props.onClick()
  tree = harness.render(element)
  const confirm = findElements(tree, (el) => el.type === 'button' && el.props['data-version-action'] === 'confirm')[0]
  assert.ok(confirm, 'restore requires a second click')
  confirm.props.onClick()
  await settle()
  assert.deepEqual(restored, ['v20261219T040000000Z-aaaaaa'], 'confirm calls onRestoreVersion with the selected version')
}

{
  // E8 evidence frame: state hook path is exercised through the real API stub.
  const harness = createHarness()
  activeHarness = harness
  const apiCalls = []
  const api = async (action, payload) => {
    apiCalls.push({ action, payload })
    if (action === 'evidence_frame') return { ok: true, noteId: payload.noteId, claimId: payload.claimId, sec: 10, width: 640, mime: 'image/jpeg', base64: 'AQID', cached: false }
    return { ok: true }
  }
  const note = { ...paperNote, snapshot: { bvid: 'BV1cZWu6ZENJ', p: 1 } }
  const tree = harness.render(harness.React.createElement(statefulModule.__test.components.EvidenceView, {
    t, ui: { activeClaimId: (note.claims || [])[0] && note.claims[0].id }, note, api: async (action, payload) => api(action, payload),
    visualSettings: { enabled: true, maxWidth: 640 }, videoAvailable: true,
    seconds: null, onSelectClaim: () => {}, onBackNote: () => {}, onOpenVideo: () => {},
  }))
  await settle()
  const tree2 = harness.render(harness.React.createElement(statefulModule.__test.components.EvidenceView, {
    t, ui: { activeClaimId: (note.claims || [])[0] && note.claims[0].id }, note, api,
    visualSettings: { enabled: true, maxWidth: 640 }, videoAvailable: true,
    seconds: null, onSelectClaim: () => {}, onBackNote: () => {}, onOpenVideo: () => {},
  }))
  assert.equal(apiCalls.some((call) => call.action === 'evidence_frame' && call.payload.noteId === note.id), true, 'evidence view requests the frame for the selected claim')
  const frameButton = findElements(tree2, (el) => el.type === 'button' && el.props['data-ev-frame'] !== undefined)[0]
  assert.ok(frameButton, 'frame image button renders when the API returns base64')
  assert.ok(findElements(tree2, (el) => el.type === 'img' && String(el.props.src || '').startsWith('data:image/jpeg;base64,')).length === 1, 'frame is rendered as a local data image')
}

{
  // 0.11.0 speech providers: host + curated local/cloud, real sizes, stateful buttons, API-key form, removal.
  const harness = createHarness()
  activeHarness = harness
  const apiCalls = []
  const notifications = []
  const transcript = { order: ['bilibili', 'local', 'cloud'], localProviderId: 'zhiku-whisper-tiny', cloudProviderId: 'zhiku-groq-whisper-turbo', language: 'zh' }
  const providers = [
    { id: 'sensevoice-local', name: 'SenseVoiceSmall (INT8)', location: 'host-local', source: 'host', languages: ['auto', 'zh', 'en'], preparation: { phase: 'standby' } },
    { id: 'zhiku-whisper-tiny', name: 'Whisper Tiny（多语言，INT8）', location: 'host-local', source: 'zhiku', languages: ['auto', 'zh', 'en'], chunkSeconds: 30, sizeBytes: 103609903, displaySize: '约 104 MB', note: '轻量多语言模型，适合先试跑；体积最小。', requiresApiKey: false, preparation: { phase: 'unprepared' } },
    { id: 'zhiku-paraformer-zh-small', name: 'Paraformer 中文小型（INT8）', location: 'host-local', source: 'zhiku', languages: ['auto'], chunkSeconds: 30, sizeBytes: 81904027, displaySize: '约 82 MB', note: '中文为主的小体积 Paraformer，自动检测语言。', requiresApiKey: false, preparation: { phase: 'standby' } },
    { id: 'deepseek-asr', name: 'DeepSeek', location: 'cloud', source: 'host', languages: ['auto'], preparation: { phase: 'unavailable', reason: 'sign-in-required' } },
    { id: 'zhiku-groq-whisper-turbo', name: 'Groq Whisper Large v3 Turbo', location: 'cloud', source: 'zhiku', requiresApiKey: true, languages: ['auto', 'zh', 'en'], note: 'Groq 云端 Whisper；使用自己的 API Key；音频发送给 Groq。', credential: { configured: false, source: null, writable: true }, preparation: { phase: 'unavailable', reason: 'api-key-required' } },
    { id: 'zhiku-qwen3-asr-flash', name: '通义千问 Qwen3-ASR-Flash', location: 'cloud', source: 'zhiku', requiresApiKey: true, languages: ['auto'], note: '阿里云百炼；使用自己的 API Key；音频以 Base64 发送给该服务。', credential: { configured: true, source: 'credentials', writable: true }, preparation: { phase: 'ready' } },
  ]
  const providerById = (id) => providers.find((row) => row.id === id)
  let storedKey = ''
  const api = async (action, payload) => {
    apiCalls.push({ action, payload })
    if (action === 'speech_status') return { ok: true, available: true, providers, selection: null, transcript }
    if (action === 'speech_prepare') {
      const row = providerById(payload.providerId)
      if (row && (row.preparation.phase === 'unprepared' || row.preparation.phase === 'cancelled')) row.preparation = { phase: 'downloading', completedBytes: 40, totalBytes: 100 }
      else if (row && row.preparation.phase === 'standby') row.preparation = { phase: 'ready' }
      return { ok: true, available: true, providers, preparedProviderId: payload.providerId }
    }
    if (action === 'speech_cancel') {
      const row = providerById(payload.providerId)
      if (row) row.preparation = { phase: 'cancelled' }
      return { ok: true, available: true, providers, cancelledProviderId: payload.providerId }
    }
    if (action === 'speech_set_api_key') {
      const row = providerById(payload.providerId)
      storedKey = payload.apiKey
      if (row) { row.credential = { configured: true, source: 'credentials', writable: true }; row.preparation = { phase: 'ready' } }
      return { ok: true, available: true, providers, updatedProviderId: payload.providerId }
    }
    if (action === 'speech_clear_api_key') {
      const row = providerById(payload.providerId)
      storedKey = ''
      if (row) { row.credential = { configured: false, source: null, writable: true }; row.preparation = { phase: 'unavailable', reason: 'api-key-required' } }
      return { ok: true, available: true, providers, clearedProviderId: payload.providerId }
    }
    if (action === 'speech_remove_model') {
      const row = providerById(payload.providerId)
      if (row) row.preparation = { phase: 'unprepared' }
      return { ok: true, available: true, providers, removedProviderId: payload.providerId }
    }
    return { ok: true }
  }
  const props = {
    t, api, ui: { receiptDefaultOpen: true, chatDefaultOpen: true },
    snapshotSettings: { enabled: true, videoBackup: true, hotCommentsLimit: 100, videoQuality: 'space' },
    transcriptSettings: transcript,
    versionsSettings: { keep: 10 }, visualSettings: { enabled: true, maxWidth: 640 },
    onPatchUi: () => {}, onSetSnapshot: async () => true,
    onSetTranscript: async (patch) => { Object.assign(transcript, patch); return { ...transcript } },
    onSetVisual: async () => true, onSetVersions: async () => true,
    notify: (message, tone) => { notifications.push({ message, tone }) },
  }
  const element = harness.React.createElement(statefulModule.__test.components.SettingsPage, props)
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const hostEls = (pred) => findElements(tree, pred)
  let localSelect = hostEls((el) => el.type === 'select' && el.props['data-setting'] === 'localProviderId')[0]
  assert.ok(localSelect, 'local provider select renders')
  assert.equal(localSelect.props.value, 'zhiku-whisper-tiny', 'saved plugin local id is selected')
  const localOptions = localSelect.children.map((option) => renderNode(option).text)
  assert.equal(localOptions.length, 3, 'all host and plugin local providers are listed')
  assert.ok(localOptions[0].includes('SenseVoiceSmall') && localOptions[0].includes(t('pbiAsrFromHost')), 'host local provider is labelled')
  assert.ok(localOptions[1].includes('Whisper Tiny') && localOptions[1].includes(t('pbiAsrFromZhiku')), 'plugin local provider is labelled')
  let text = renderNode(tree).text
  assert.ok(text.includes('约 104 MB') && text.includes('103,609,903'), 'catalog display size and exact byte count are shown')
  assert.ok(text.includes('轻量多语言模型，适合先试跑；体积最小。'), 'selected model note is shown')
  assert.ok(text.includes(t('pbiAsrStatusNotDownloaded')), 'plugin not-downloaded state replaces generic unprepared')
  assert.equal(text.includes('239 MB'), false, 'hard-coded SenseVoice size hint is gone')
  assert.ok(text.includes(t('pbiAsrLanguages') + ' 自动检测 / zh / en'), 'selected provider languages are shown')

  // Download an unprepared plugin model with real prepare/cancel actions.
  let prepareButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrPrepare')[0]
  assert.ok(prepareButton && renderNode(prepareButton).text === t('pbiAsrPrepare'), 'unprepared model offers download-and-configure, not one-click prepare')
  prepareButton.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_prepare' && call.payload.providerId === 'zhiku-whisper-tiny'), 'prepare sends the plugin provider id')
  text = renderNode(tree).text
  assert.ok(text.includes(t('pbiAsrStatusDownloading').replace('{pct}', '40')), 'download percentage comes from polled preparation state')
  assert.equal(hostEls((el) => el.props && el.props['data-setting'] === 'asrPrepare').length, 0, 'no duplicate prepare button while busy')
  let cancelButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrCancel')[0]
  assert.ok(cancelButton, 'busy download exposes cancel')
  cancelButton.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_cancel' && call.payload.providerId === 'zhiku-whisper-tiny'), 'cancel sends the active provider id')
  text = renderNode(tree).text
  assert.ok(text.includes(t('pbiAsrStatusCancelled')), 'cancelled state is shown')
  let retryButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrPrepare')[0]
  assert.ok(retryButton && renderNode(retryButton).text === t('pbiAsrRetry'), 'cancelled model offers set-up again')

  // Another model is downloading while the user looks at a different standby model: show an active banner with cancel.
  providerById('zhiku-whisper-tiny').preparation = { phase: 'downloading', completedBytes: 10, totalBytes: 100 }
  localSelect = hostEls((el) => el.type === 'select' && el.props['data-setting'] === 'localProviderId')[0]
  localSelect.props.onChange({ target: { value: 'zhiku-paraformer-zh-small' } })
  await settle()
  tree = harness.render(element)
  assert.equal(transcript.localProviderId, 'zhiku-paraformer-zh-small', 'choosing a plugin local provider saves localProviderId')
  text = renderNode(tree).text
  assert.ok(text.includes('约 82 MB') && text.includes('81,904,027'), 'size facts update with the selected provider')
  assert.ok(text.includes(t('pbiAsrStatusStandbyDownloaded')), 'downloaded standby state explains lazy loading')
  let busyBanner = hostEls((el) => el.props && el.props['data-asr-busy'] === 'zhiku-whisper-tiny')[0]
  assert.ok(busyBanner, 'another active download is surfaced even when not selected')
  assert.ok(renderNode(busyBanner).text.includes(t('pbiAsrOtherBusy').replace('{name}', 'Whisper Tiny（多语言，INT8）')), 'busy banner names the active model')
  let cancelBusy = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrCancelBusy')[0]
  assert.ok(cancelBusy, 'busy banner allows cancelling the other active model')
  cancelBusy.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_cancel' && call.payload.providerId === 'zhiku-whisper-tiny'), 'banner cancel targets the active provider')
  assert.equal(hostEls((el) => el.props && el.props['data-asr-busy']).length, 0, 'busy banner clears after cancellation')
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrWarmup').length, 1, 'standby plugin model offers warm-up')
  assert.ok(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemove').length === 1, 'downloaded plugin model offers removal')

  // Warm-up calls prepare; ready hides warm-up; removal requires a second confirmation.
  let warmup = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrWarmup')[0]
  assert.equal(renderNode(warmup).text, t('pbiAsrWarmup'))
  warmup.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_prepare' && call.payload.providerId === 'zhiku-paraformer-zh-small'), 'warm-up calls speech_prepare for the plugin model')
  assert.ok(renderNode(tree).text.includes(t('pbiAsrStatusReady')), 'warmed model becomes ready')
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrWarmup').length, 0, 'ready model no longer shows warm-up')
  let removeButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemove')[0]
  removeButton.props.onClick()
  tree = harness.render(element)
  let confirm = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemoveConfirm')[0]
  assert.ok(confirm, 'removal asks for confirmation')
  assert.ok(renderNode(tree).text.includes(t('pbiAsrRemoveConfirm').replace('{name}', 'Paraformer 中文小型（INT8）')), 'confirmation names the model and effect')
  assert.equal(apiCalls.filter((call) => call.action === 'speech_remove_model').length, 0, 'first click does not remove anything')
  let cancelRemove = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemoveCancel')[0]
  cancelRemove.props.onClick()
  tree = harness.render(element)
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemoveConfirm').length, 0, 'cancel closes removal confirmation')
  removeButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemove')[0]
  removeButton.props.onClick()
  tree = harness.render(element)
  confirm = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemoveConfirm')[0]
  confirm.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_remove_model' && call.payload.providerId === 'zhiku-paraformer-zh-small'), 'confirmed removal calls speech_remove_model')
  assert.ok(renderNode(tree).text.includes(t('pbiAsrStatusNotDownloaded')), 'removed model returns to not-downloaded')
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemove').length, 0, 'no removal action for an unprepared model')

  // Host local provider has no removal action and uses host wording for standby.
  localSelect = hostEls((el) => el.type === 'select' && el.props['data-setting'] === 'localProviderId')[0]
  localSelect.props.onChange({ target: { value: 'sensevoice-local' } })
  await settle()
  tree = harness.render(element)
  text = renderNode(tree).text
  assert.ok(text.includes(t('pbiAsrStatusStandby')), 'host standby keeps host wording')
  assert.equal(text.includes(t('pbiAsrStatusStandbyDownloaded')), false, 'plugin wording is not reused for the host model')
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrRemove').length, 0, 'host model cannot be removed from the plugin page')
  assert.ok(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrWarmup').length === 1, 'host standby can still be warmed through its host prepare')

  // Cloud presets: API Key form only for zhiku cloud, never echoed; host DeepSeek only guides to host login.
  let cloudSelect = hostEls((el) => el.type === 'select' && el.props['data-setting'] === 'cloudProviderId')[0]
  assert.ok(cloudSelect, 'cloud provider select renders')
  assert.equal(cloudSelect.props.value, 'zhiku-groq-whisper-turbo')
  const cloudOptions = cloudSelect.children.map((option) => renderNode(option).text)
  assert.equal(cloudOptions.length, 3, 'all host and plugin cloud providers are listed')
  assert.ok(cloudOptions[0].includes('DeepSeek') && cloudOptions[0].includes(t('pbiAsrFromHost')))
  assert.ok(cloudOptions[1].includes('Groq Whisper') && cloudOptions[1].includes(t('pbiAsrFromZhiku')))
  text = renderNode(tree).text
  assert.ok(text.includes(t('pbiAsrApiKeyRequired')), 'unconfigured cloud preset shows API key missing state')
  assert.ok(text.includes(t('pbiAsrKeyPrivacy')), 'cloud form explains where the key is stored and that audio is uploaded')
  let keyInput = hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey')[0]
  assert.ok(keyInput, 'plugin cloud preset shows an API key input')
  assert.equal(keyInput.props.type, 'password', 'API key input is a password field')
  assert.equal(keyInput.props.value, '', 'API key input starts empty')
  assert.equal(keyInput.props.autoComplete, 'off')

  let saveKeyButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeySave')[0]
  saveKeyButton.props.onClick()
  await settle()
  assert.equal(apiCalls.some((call) => call.action === 'speech_set_api_key'), false, 'empty key is not sent')
  assert.ok(notifications.some((item) => item.message === t('pbiAsrKeyRequired')), 'empty key gives a clear notice')

  keyInput = hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey')[0]
  keyInput.props.onChange({ target: { value: 'sk-ui-secret-999' } })
  tree = harness.render(element)
  assert.equal(hostEls((el) => el.props && el.props['data-setting'] === 'asrApiKey')[0].props.value, 'sk-ui-secret-999', 'typed key stays only in the draft field')
  saveKeyButton = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeySave')[0]
  saveKeyButton.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_set_api_key' && call.payload.providerId === 'zhiku-groq-whisper-turbo' && call.payload.apiKey === 'sk-ui-secret-999'), 'save sends the key to the dedicated action')
  assert.equal(storedKey, 'sk-ui-secret-999')
  text = renderNode(tree).text
  assert.ok(text.includes(t('pbiAsrKeySaved')) && text.includes(t('pbiAsrStatusReady')), 'saved key and ready state are shown')
  assert.equal(text.includes('sk-ui-secret-999'), false, 'the saved key is never rendered back')
  assert.equal(hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey').length, 0, 'saved state hides the key input')
  assert.ok(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeyChange').length === 1, 'change-key action exists')
  assert.ok(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeyClear').length === 1, 'clear-key action exists')

  let changeKey = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeyChange')[0]
  changeKey.props.onClick()
  tree = harness.render(element)
  keyInput = hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey')[0]
  assert.ok(keyInput && keyInput.props.value === '', 'change key opens a fresh empty field')
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeyEditCancel').length, 1, 'changing key can be cancelled')
  let editCancel = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeyEditCancel')[0]
  editCancel.props.onClick()
  tree = harness.render(element)
  assert.equal(hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey').length, 0, 'cancel keeps the saved key and hides the input')
  let clearKey = hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeyClear')[0]
  clearKey.props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(apiCalls.some((call) => call.action === 'speech_clear_api_key' && call.payload.providerId === 'zhiku-groq-whisper-turbo'), 'clear calls speech_clear_api_key')
  assert.ok(renderNode(tree).text.includes(t('pbiAsrApiKeyRequired')), 'cleared preset returns to API key missing')
  assert.ok(hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey').length === 1, 'cleared preset asks for a key again')
  assert.equal(storedKey, '')

  cloudSelect = hostEls((el) => el.type === 'select' && el.props['data-setting'] === 'cloudProviderId')[0]
  cloudSelect.props.onChange({ target: { value: 'deepseek-asr' } })
  await settle()
  tree = harness.render(element)
  text = renderNode(tree).text
  assert.ok(text.includes(t('pbiAsrHostCloudSignIn')), 'host DeepSeek shows sign-in guidance')
  assert.equal(hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey').length, 0, 'host DeepSeek never shows the plugin key form')
  assert.equal(hostEls((el) => el.type === 'button' && el.props['data-setting'] === 'asrKeySave').length, 0, 'host DeepSeek has no plugin save-key button')
  cloudSelect = hostEls((el) => el.type === 'select' && el.props['data-setting'] === 'cloudProviderId')[0]
  cloudSelect.props.onChange({ target: { value: 'zhiku-qwen3-asr-flash' } })
  await settle()
  tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes(t('pbiAsrKeySaved')), 'preconfigured cloud preset shows the saved key state')
  assert.equal(hostEls((el) => el.type === 'input' && el.props['data-setting'] === 'asrApiKey').length, 0, 'preconfigured preset does not prompt for a key')
  assert.ok(apiCalls.every((call) => call.action !== 'speech_set_api_key' || call.payload.apiKey === 'sk-ui-secret-999'), 'no key is sent to any other provider')
}


// ---------------------------------------------------------------------------
// Cleanup must report only what the backend actually deleted; candidate
// totals are not proof of deletion and must not turn a failure into success.
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  const candidate = { bvid: 'BV1partial', p: 1, bytes: { total: 4096 }, reason: 'orphan' }
  const partialApi = async (action, payload) => {
    if (action === 'prune_snapshots' && payload && payload.confirm === true) {
      return {
        ok: true, dryRun: false, totals: { count: 2, bytes: 4096 },
        deleted: [{ ...candidate, bytes: { total: 1024 } }],
        errors: [{ bvid: 'BV1locked', p: 1, code: 'EACCES', message: '文件被占用' }],
      }
    }
    return {
      ok: true, dryRun: true, retentionDays: 30,
      candidates: [candidate, { ...candidate, bvid: 'BV1locked', bytes: { total: 3072 } }],
      totals: { count: 2, bytes: 4096 }, deleted: [], errors: [],
    }
  }
  const notices = []
  const el = harness.React.createElement(statefulModule.__test.components.CleanupModal, { t, api: partialApi, notify: (message) => notices.push(message), onClose() {}, onChanged() {} })
  let tree = harness.render(el)
  await settle()
  await settle()
  tree = harness.render(el)
  const confirm = findElements(tree, (node) => node.type === 'button' && node.props['data-action'] === 'prune-confirm')[0]
  assert.ok(confirm, 'partial cleanup fixture shows a confirm button')
  confirm.props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  const partial = t('pbiSetSnapCleanupPartial').replace('{n}', '1').replace('{size}', '1 KB').replace('{failed}', '1')
  assert.equal(notices.length, 1, 'partial cleanup reports once')
  assert.equal(notices[0], partial, 'partial cleanup counts only the one deleted row and its actual bytes, not preview totals')
  assert.ok(renderNode(tree).text.includes(partial), 'the dialog shows the truthful partial result')
  assert.equal(renderNode(tree).text.includes(t('pbiSetSnapCleanupDone').replace('{n}', '2')), false, 'preview totals are never presented as deleted items')
}
{
  const harness = createHarness()
  activeHarness = harness
  const candidate = { bvid: 'BV1failed', p: 1, bytes: { total: 4096 }, reason: 'orphan' }
  const failedApi = async (action, payload) => {
    if (action === 'prune_snapshots' && payload && payload.confirm === true) {
      return { ok: true, dryRun: false, totals: { count: 1, bytes: 4096 }, deleted: [], errors: [{ code: 'EACCES', message: '磁盘只读' }] }
    }
    return { ok: true, dryRun: true, retentionDays: 30, candidates: [candidate], totals: { count: 1, bytes: 4096 }, deleted: [], errors: [] }
  }
  const notices = []
  const el = harness.React.createElement(statefulModule.__test.components.CleanupModal, { t, api: failedApi, notify: (message) => notices.push(message), onClose() {}, onChanged() {} })
  let tree = harness.render(el)
  await settle()
  await settle()
  tree = harness.render(el)
  const confirm = findElements(tree, (node) => node.type === 'button' && node.props['data-action'] === 'prune-confirm')[0]
  assert.ok(confirm, 'failed cleanup fixture shows a confirm button')
  confirm.props.onClick()
  await settle()
  await settle()
  tree = harness.render(el)
  assert.equal(notices.length, 0, 'deleting nothing with errors must not toast success or partial success')
  const text = renderNode(tree).text
  assert.ok(text.includes('磁盘只读'), 'all-failed cleanup shows the real error')
  assert.equal(text.includes(t('pbiSetSnapCleanupPartial').replace('{n}', '1')), false, 'all-failed cleanup never claims a deleted item')
}

// ---------------------------------------------------------------------------
// Entry lifecycle: a new plugin instance lands on Zhiku home; a warm remount
// restores the last live location even when the disk write failed.
// ---------------------------------------------------------------------------
{
  const H0 = clientModule.__test.helpers
  storage.clear()
  const prior = Object.assign(H0.defaultUiState(), {
    page: 'read', activeNoteId: paperNote.id, activeView: 'evidence',
    readOrigin: { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' },
    sideCollapsed: true, sideWidth: 284, chatWidth: 333, railOpen: false
  })
  storage.set('bili-notes.ui.v1', JSON.stringify(prior))
  const entry = H0.createUiEntryController()
  assert.deepEqual(plain(entry.snapshot()), { entered: false, last: null }, 'a new instance starts cold with no warm location')
  assert.equal(entry.open('overlay').page, 'read', 'an independently mounted overlay follows disk without consuming cold entry')
  assert.equal(entry.snapshot().entered, false, 'overlay is not the sidebar main entry')
  const cold = entry.open('main')
  assert.equal(cold.page, 'kb', 'the first main entry lands on Zhiku home')
  assert.deepEqual(plain(cold.readOrigin), { page: 'kb', libraryCollectionId: null, libraryFilter: 'all' }, 'cold landing also resets the return origin to home')
  assert.ok(cold.sideCollapsed && cold.sideWidth === 284 && cold.chatWidth === 333 && cold.railOpen === false, 'cold landing keeps personal layout and expansion preferences')
  assert.equal(cold.activeNoteId, paperNote.id, 'cold landing changes the route only, not the remembered note selection')
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).page, 'kb', 'cold landing is persisted immediately')
  assert.equal(entry.snapshot().entered, true, 'the first real main entry consumes the cold flag')

  const warmState = Object.assign({}, cold, {
    page: 'read', activeNoteId: 'note_warm', activeView: 'video', marginOpen: false,
    readOrigin: { page: 'library', libraryCollectionId: 'fav_9', libraryFilter: 'conf' }
  })
  entry.remember(warmState)
  const hot = entry.open('main')
  assert.equal(hot.page, 'read', 'warm remount restores the page that was open at close')
  assert.equal(hot.activeNoteId, 'note_warm', 'warm restore keeps the selected note id')
  assert.equal(hot.activeView, 'video', 'warm restore keeps the inner reading view')
  assert.equal(hot.marginOpen, false, 'warm restore keeps live in-memory layout choices')
  assert.deepEqual(plain(hot.readOrigin), { page: 'library', libraryCollectionId: 'fav_9', libraryFilter: 'conf' }, 'warm restore keeps the note origin and filter')
  assert.equal(hot.page, JSON.parse(storage.get('bili-notes.ui.v1')).page, 'warm location is persisted again')

  const fresh = H0.createUiEntryController()
  assert.equal(fresh.open('overlay').page, 'read', 'a new instance overlay reads the old persisted page only as the shared overlay path')
  assert.equal(fresh.open('main').page, 'kb', 'a later cold instance still opens home instead of restoring a previous app run')

  // Disk failure: warm recovery comes from the instance, not a lucky setItem.
  const originalSetItem = sandboxWindow.localStorage.setItem
  sandboxWindow.localStorage.setItem = () => { throw new Error('quota exceeded') }
  try {
    const offline = H0.createUiEntryController()
    const first = offline.open('main')
    assert.equal(first.page, 'kb', 'cold entry still renders home when persistence fails')
    offline.remember(Object.assign({}, first, { page: 'settings', chatWidth: 355 }))
    const restored = offline.open('main')
    assert.equal(restored.page, 'settings', 'warm restore survives failed localStorage writes')
    assert.equal(restored.chatWidth, 355, 'warm restore keeps the latest in-memory preference after write failure')
  } finally { sandboxWindow.localStorage.setItem = originalSetItem }
}

{
  // Real Workbench hooks: cold first mount, navigate, unmount, warm remount.
  storage.clear()
  storage.set('bili-notes.ui.v1', JSON.stringify({ page: 'templates', activeView: 'note' }))
  const entry = clientModule.__test.helpers.createUiEntryController()
  const firstHarness = createHarness()
  activeHarness = firstHarness
  const firstApi = createWorkbenchApi({ calls: [] })
  let element = firstHarness.React.createElement(statefulModule.__test.components.Workbench, { t, api: firstApi, entry, surface: 'main', overlay: false, focusNative: () => ({ ok: true }) })
  let tree = firstHarness.render(element)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = firstHarness.render(element) }
  assert.ok(findElements(tree, (node) => node.props['data-page'] === 'kb')[0], 'cold Workbench renders the knowledge-base page')
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).page, 'kb', 'cold Workbench persisted home before any navigation')
  const templatesButton = findElements(tree, (node) => node.type === 'button' && node.props['data-nav'] === 'templates')[0]
  assert.ok(templatesButton, 'the cold homepage still has its normal navigation')
  templatesButton.props.onClick()
  tree = firstHarness.render(element)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = firstHarness.render(element) }
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).page, 'templates', 'user navigation writes the live page')
  // A fresh harness has empty React state: this is an actual unmount/remount of
  // the main surface with the same applied plugin instance and controller.
  const warmHarness = createHarness()
  activeHarness = warmHarness
  const warmApi = createWorkbenchApi({ calls: [] })
  element = warmHarness.React.createElement(statefulModule.__test.components.Workbench, { t, api: warmApi, entry, surface: 'main', overlay: false, focusNative: () => ({ ok: true }) })
  tree = warmHarness.render(element)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = warmHarness.render(element) }
  assert.ok(findElements(tree, (node) => node.props['data-page'] === 'templates')[0], 'warm remount renders the page that was open when Workbench unmounted')
  assert.ok(!findElements(tree, (node) => node.props['data-page'] === 'kb')[0], 'warm remount does not fall back to home')
  // The reading overlay in the same instance can resize the native conversation.
  // That real onChatW handler must update the warm snapshot as well as disk.
  const overlayHarness = createHarness()
  activeHarness = overlayHarness
  const overlayApi = createWorkbenchApi({ calls: [] })
  const overlayElement = overlayHarness.React.createElement(statefulModule.__test.components.OverlayShell, { t, api: overlayApi, split: overlaySplit, entry, canAskNative: false, canQuote: false })
  let overlayTree = overlayHarness.render(overlayElement)
  for (let i = 0; i < 4; i += 1) { await settle(); overlayTree = overlayHarness.render(overlayElement) }
  const divider = findElements(overlayTree, (node) => node.props['data-rz'] === 'chat')[0]
  assert.ok(divider, 'the warm overlay renders its resizable native conversation divider')
  divider.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
  overlayTree = overlayHarness.render(overlayElement)
  for (let i = 0; i < 4; i += 1) { await settle(); overlayTree = overlayHarness.render(overlayElement) }
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).chatWidth, 356, 'real overlay resizing saves the wider chat width')
  assert.equal(entry.snapshot().last.chatWidth, 356, 'real overlay resizing updates the warm in-memory snapshot')
  assert.equal(entry.snapshot().last.page, 'templates', 'a resize does not throw away the open page')
  const reopenHarness = createHarness()
  activeHarness = reopenHarness
  const reopenElement = reopenHarness.React.createElement(statefulModule.__test.components.Workbench, { t, api: createWorkbenchApi({ calls: [] }), entry, surface: 'main', overlay: false, focusNative: () => ({ ok: true }) })
  tree = reopenHarness.render(reopenElement)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = reopenHarness.render(reopenElement) }
  assert.ok(findElements(tree, (node) => node.props['data-page'] === 'templates')[0], 'warm main revisit restores the page after overlay resizing')
  const reopenedApp = findElements(tree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('bn-app') === 0)[0]
  assert.equal(reopenedApp && reopenedApp.props.style && reopenedApp.props.style['--bn-chat-w'], '356px', 'warm main revisit renders the overlay-resized chat width from restored state')
  assert.equal(entry.snapshot().last.chatWidth, 356, 'warm snapshot still holds the resized width after remount')
  // Now make storage stale and unwritable. The live resize must still preserve
  // the warm page; it may not be rolled back to the disk route by saveUiPatch.
  storage.set('bili-notes.ui.v1', JSON.stringify(Object.assign(JSON.parse(storage.get('bili-notes.ui.v1')), { page: 'kb' })))
  const priorSetItem = sandboxWindow.localStorage.setItem
  sandboxWindow.localStorage.setItem = () => { throw new Error('quota exceeded') }
  try {
    const blockedHarness = createHarness()
    activeHarness = blockedHarness
    const blockedOverlay = blockedHarness.React.createElement(statefulModule.__test.components.OverlayShell, { t, api: createWorkbenchApi({ calls: [] }), split: overlaySplit, entry, canAskNative: false, canQuote: false })
    let blockedTree = blockedHarness.render(blockedOverlay)
    for (let i = 0; i < 4; i += 1) { await settle(); blockedTree = blockedHarness.render(blockedOverlay) }
    const blockedDivider = findElements(blockedTree, (node) => node.props['data-rz'] === 'chat')[0]
    assert.ok(blockedDivider, 'the overlay still renders when storage is unwritable')
    blockedDivider.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
    blockedTree = blockedHarness.render(blockedOverlay)
    for (let i = 0; i < 4; i += 1) { await settle(); blockedTree = blockedHarness.render(blockedOverlay) }
    assert.equal(entry.snapshot().last.chatWidth, 372, 'a real resize updates the warm width even when saving fails')
    assert.equal(entry.snapshot().last.page, 'templates', 'a failed resize write cannot roll the warm page back to stale disk')
    assert.equal(entry.open('main').page, 'templates', 'the next warm open still returns the live page after failed persistence')
    assert.equal(entry.open('main').chatWidth, 372, 'the next warm open keeps the latest failed-to-save chat width')
    assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).page, 'kb', 'the stale disk value really stayed unchanged during that check')
    // A normal navigation inside the main surface must not re-read the stale
    // disk chat width and overwrite the live width held by the controller.
    const navHarness = createHarness()
    activeHarness = navHarness
    const navElement = navHarness.React.createElement(statefulModule.__test.components.Workbench, { t, api: createWorkbenchApi({ calls: [] }), entry, surface: 'main', overlay: false, focusNative: () => ({ ok: true }) })
    let navTree = navHarness.render(navElement)
    for (let i = 0; i < 4; i += 1) { await settle(); navTree = navHarness.render(navElement) }
    const settingsNav = findElements(navTree, (node) => node.type === 'button' && node.props['data-nav'] === 'settings')[0]
    assert.ok(settingsNav, 'the warm main surface can navigate while storage is unwritable')
    settingsNav.props.onClick()
    navTree = navHarness.render(navElement)
    for (let i = 0; i < 4; i += 1) { await settle(); navTree = navHarness.render(navElement) }
    assert.equal(entry.snapshot().last.page, 'settings', 'a real navigation updates the warm page when persistence fails')
    assert.equal(entry.snapshot().last.chatWidth, 372, 'that real navigation keeps the live resized width despite stale disk')
    assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).page, 'kb', 'failed navigation left disk untouched, so the warm result came from memory')
    // Re-open the overlay itself against the same stale, unwritable disk. Its
    // own width state must start from the warm snapshot, not split/disk defaults.
    const reopenOverlayHarness = createHarness()
    activeHarness = reopenOverlayHarness
    const reopenOverlay = reopenOverlayHarness.React.createElement(statefulModule.__test.components.OverlayShell, { t, api: createWorkbenchApi({ calls: [] }), split: overlaySplit, entry, canAskNative: false, canQuote: false })
    let reopenTree = reopenOverlayHarness.render(reopenOverlay)
    for (let i = 0; i < 4; i += 1) { await settle(); reopenTree = reopenOverlayHarness.render(reopenOverlay) }
    const reopenedOverlayApp = findElements(reopenTree, (node) => typeof node.props.className === 'string' && node.props.className.indexOf('bn-app') === 0)[0]
    assert.equal(reopenedOverlayApp && reopenedOverlayApp.props.style && reopenedOverlayApp.props.style['--bn-chat-w'], '372px', 'a warm overlay remount restores the resized width from memory despite stale unwritable disk')
    assert.equal(entry.snapshot().last.page, 'settings', 'the warm overlay remount also keeps the live page instead of the stale kb route')
    const reopenedDivider = findElements(reopenTree, (node) => node.props['data-rz'] === 'chat')[0]
    assert.equal(reopenedDivider && reopenedDivider.props['aria-valuenow'], 372, 'the warm overlay divider reports the restored live width')
  } finally { sandboxWindow.localStorage.setItem = priorSetItem }
  storage.clear()
}


{
  // Overlay-only mount before the plugin ever enters its main panel: it is not
  // cold-entered, yet resizing and then navigating must keep the width it saved.
  storage.clear()
  const entry = clientModule.__test.helpers.createUiEntryController()
  const harness = createHarness()
  activeHarness = harness
  const element = harness.React.createElement(statefulModule.__test.components.OverlayShell, { t, api: createWorkbenchApi({ calls: [] }), split: overlaySplit, entry, canAskNative: false, canQuote: false })
  let tree = harness.render(element)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = harness.render(element) }
  assert.equal(entry.snapshot().entered, false, 'an overlay opened from the conversation does not consume the first main entry')
  const divider = findElements(tree, (node) => node.props['data-rz'] === 'chat')[0]
  assert.ok(divider, 'overlay-only fixture renders the chat divider')
  divider.props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} })
  tree = harness.render(element)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = harness.render(element) }
  assert.equal(JSON.parse(storage.get('bili-notes.ui.v1')).chatWidth, 356, 'overlay-only resizing still saves its width')
  assert.equal(entry.snapshot().entered, false, 'resizing inside the overlay still does not consume cold entry')
  const templatesNav = findElements(tree, (node) => node.type === 'button' && node.props['data-nav'] === 'templates')[0]
  assert.ok(templatesNav, 'the overlay-only Workbench has normal navigation')
  templatesNav.props.onClick()
  tree = harness.render(element)
  for (let i = 0; i < 4; i += 1) { await settle(); tree = harness.render(element) }
  const disk = JSON.parse(storage.get('bili-notes.ui.v1'))
  assert.equal(disk.page, 'templates', 'overlay-only navigation still persists its page')
  assert.equal(disk.chatWidth, 356, 'overlay-only navigation keeps the width that the overlay just saved')
  assert.equal(entry.snapshot().entered, false, 'navigating the overlay alone never consumes the cold flag')
  const laterCold = entry.open('main')
  assert.equal(laterCold.page, 'kb', 'the first main entry after overlay-only use is still cold home')
  assert.equal(laterCold.chatWidth, 356, 'that cold landing preserves the overlay-adjusted chat width')
  storage.clear()
}

// ---------------------------------------------------------------------------
// account review polish: switcher stays during login, confirm hygiene & focus/Esc
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  let activeMid = 10001
  let loggedOut = false
  const accountCalls = []
  let accountRows = [
    { mid: 10001, uname: '演示用户', hasCookie: true },
    { mid: 20002, uname: '森哥二号', hasCookie: true },
    { mid: 30003, uname: '旧工作号', hasCookie: false }
  ]
  const multiApi = async (action, payload) => {
    accountCalls.push({ action, payload })
    if (action === 'account_status') {
      const current = accountRows.find((r) => r.mid === activeMid)
      return {
        ok: true, authenticated: !loggedOut && Boolean(current && current.hasCookie), state: !loggedOut ? 'authenticated' : 'unauthenticated',
        auth: { ok: true, authenticated: !loggedOut, mid: loggedOut ? null : activeMid, uname: current ? current.uname : '' },
        mid: loggedOut ? null : activeMid, uname: current ? current.uname : '',
        accounts: accountRows.map((r) => ({ mid: r.mid, uname: r.uname, hasCookie: r.hasCookie, active: !loggedOut && r.mid === activeMid })),
        activeAccountMid: loggedOut ? null : activeMid,
        collections: [], gates: { accountWrites: true }, gate: { accountWrites: true }
      }
    }
    if (action === 'login_qr') return { url: 'https://passport.bilibili.com/login?qr=review', qrcodeKey: 'QR_REVIEW' }
    if (action === 'login_qr_poll') return { state: 'waiting' }
    if (action === 'switch_account') { activeMid = Number(payload.mid); loggedOut = false; return { ok: true, mid: activeMid, uname: (accountRows.find((r) => r.mid === activeMid) || {}).uname, gates: { accountWrites: false } } }
    if (action === 'logout_account') { loggedOut = true; return { ok: true, gates: { accountWrites: false } } }
    if (action === 'remove_account') {
      const target = Number(payload.mid)
      accountRows = accountRows.filter((r) => r.mid !== target)
      if (target === activeMid) loggedOut = true
      return { ok: true, removed: true, mid: target, activeCookieCleared: target === activeMid || !loggedOut ? true : false, accounts: accountRows.slice(), gates: { accountWrites: false } }
    }
    return {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.AccountSettings, { t, api: multiApi })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const switcherSel = () => findElements(tree, (el) => el.type === 'select' && el.props['data-account-switcher-select'] === 'true')[0]
  const confirmBox = (kind) => findElements(tree, (el) => el.props && el.props['data-for'] === kind)[0]
  assert.ok(switcherSel(), 'saved account switcher initially rendered')

  // 1. Add-account login keeps the saved-account switcher on screen.
  buttonLabelled(tree, t('accountSwitch')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(buttonLabelled(tree, t('accountSwitch')) === undefined, 'login panel replaces add-account button')
  assert.ok(switcherSel(), 'saved account switcher stays visible while login panel is open')
  buttonLabelled(tree, t('cancel')).props.onClick()
  tree = harness.render(element)
  assert.ok(switcherSel(), 'switcher still visible after cancelling login')

  // 2. Logout confirmation names its target and never resurrects after opening login.
  findElements(tree, (el) => el.props && el.props['data-account-action'] === 'logout')[0].props.onClick()
  tree = harness.render(element)
  const logoutBox1 = confirmBox('logout')
  assert.ok(logoutBox1, 'logout inline confirmation opens')
  assert.ok(renderNode(logoutBox1).text.includes('演示用户'), 'logout confirmation explicitly names target account')
  buttonLabelled(tree, t('accountSwitch')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(!confirmBox('logout'), 'opening login closes armed logout confirmation')
  buttonLabelled(tree, t('cancel')).props.onClick()
  tree = harness.render(element)
  assert.ok(!confirmBox('logout'), 'cancelling login does not resurrect the old logout confirmation')
  assert.equal(accountCalls.filter((c) => c.action === 'logout_account').length, 0, 'no logout API called before explicit confirm')

  // 3. Remove confirmation defaults to a non-current account, warns on current, supports Escape.
  findElements(tree, (el) => el.props && el.props['data-account-action'] === 'remove')[0].props.onClick()
  tree = harness.render(element)
  let rmSel = findElements(tree, (el) => el.props && el.props['data-remove-target'] === 'true')[0]
  assert.ok(rmSel && String(rmSel.props.value) === '20002', 'remove target defaults to non-current account 20002, got ' + (rmSel && rmSel.props.value))
  assert.ok(renderNode(confirmBox('remove')).text.includes('当前使用'), 'remove target option marks the active account')
  assert.ok(!findElements(tree, (el) => el.props && el.props['data-remove-current-warn'] === 'true').length, 'no active-account warning for non-current target')
  assert.ok(!buttonLabelled(tree, t('accountRemoveConfirmAction')).props.disabled, 'confirm remove remains enabled per contract')
  rmSel.props.onChange({ target: { value: '10001' } })
  tree = harness.render(element)
  assert.ok(findElements(tree, (el) => el.props && el.props['data-remove-current-warn'] === 'true').length === 1, 'selecting current account shows explicit extra warning')
  confirmBox('remove').props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = harness.render(element)
  assert.ok(!confirmBox('remove'), 'Escape closes the remove confirmation')
  assert.equal(accountCalls.filter((c) => c.action === 'remove_account').length, 0, 'Escape cancel sends zero remove_account requests')

  // 4. Signed-out saved account opens relogin banner without switching.
  switcherSel().props.onChange({ target: { value: '30003' } })
  await settle()
  tree = harness.render(element)
  assert.equal(accountCalls.filter((c) => c.action === 'switch_account').length, 0, 'signed-out dropdown row does not call switch_account')
  const banner = findElements(tree, (el) => el.props && el.props['data-relogin-banner'] === 'true')[0]
  assert.ok(banner && renderNode(banner).text.includes('旧工作号'), 'relogin banner names the chosen signed-out account')
  assert.ok(switcherSel() && switcherSel().props['data-active-value'] === '10001', 'switcher still tracks actual signed-in account during relogin')
  buttonLabelled(tree, t('cancel')).props.onClick()
  tree = harness.render(element)

  // 5. Removing a non-current account reports name + masked mid and preserves session.
  findElements(tree, (el) => el.props && el.props['data-account-action'] === 'remove')[0].props.onClick()
  tree = harness.render(element)
  buttonLabelled(tree, t('accountRemoveConfirmAction')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.equal(accountCalls.filter((c) => c.action === 'remove_account').length, 1, 'confirmed remove posts once')
  assert.equal(accountCalls.filter((c) => c.action === 'logout_account').length, 0, 'removing non-current account never calls logout')
  assert.ok(renderNode(tree).text.includes('200***02'), 'remove receipt shows masked mid of removed account')
  assert.equal(loggedOut, false, 'non-current removal keeps current session signed in')
}


// ---------------------------------------------------------------------------
// account local cleanup: button entry, remove-triggered preselected panel, explicit confirm
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  let activeMid = 10001
  let removed20002 = false
  const cleanupCalls = []
  let localFolders = [{ collectionId: 'fav_201', title: '二号夹', dirName: 'fav_201', relPath: '收藏夹/fav_201', exists: true, fileCount: 3, noteFileCount: 1, bytes: 2048 }]
  let localNotes = [{ noteId: 'note_c20001', title: '二号笔记甲', bvid: 'BV1clean1', collectionIds: ['fav_201'], folderTitles: ['二号夹'], physicalFolderId: 'fav_201', insideFolder: true, relPath: '收藏夹/fav_201/notes/note_c20001.json', bytes: 200 }]
  const cleanApi = async (action, payload = {}) => {
    if (action === 'account_status') {
      return {
        ok: true, authenticated: true, state: 'authenticated',
        auth: { ok: true, authenticated: true, mid: activeMid, uname: '演示用户' }, mid: activeMid, uname: '演示用户',
        accounts: [{ mid: 10001, uname: '演示用户', hasCookie: true, active: true }].concat(removed20002 ? [] : [{ mid: 20002, uname: '森哥二号', hasCookie: true, active: false }]),
        activeAccountMid: activeMid, collections: [], gates: { accountWrites: true }, gate: { accountWrites: true }
      }
    }
    if (action === 'bootstrap') return { ok: true, collections: [], sources: [] }
    if (action === 'remove_account') { removed20002 = true; return { ok: true, removed: true, mid: Number(payload.mid), activeCookieCleared: true, accounts: [{ mid: 10001, uname: '演示用户', hasCookie: true }] } }
    if (action === 'list_account_local_assets') {
      cleanupCalls.push(['list', payload.mid || null])
      const want = Number(payload.mid || 10001)
      const owners = [{ mid: 10001, uname: '演示用户', maskedMid: '100***01', folderCount: 0, noteCount: 0, saved: true, active: true }, { mid: 20002, uname: removed20002 ? null : '森哥二号', maskedMid: '200***02', folderCount: localFolders.length, noteCount: localNotes.length, saved: !removed20002, active: false }]
      return {
        ok: true, activeMid: activeMid, targetMid: want, owners,
        folders: want === 20002 ? localFolders : [],
        notes: want === 20002 ? localNotes : []
      }
    }
    if (action === 'remove_account_local_assets') {
      cleanupCalls.push(['remove', payload])
      const nCount = (payload.noteIds || []).length
      const fCount = (payload.collectionIds || []).length
      localNotes = localNotes.filter((n) => !(payload.noteIds || []).includes(n.noteId))
      localFolders = localFolders.filter((f) => !(payload.collectionIds || []).includes(f.collectionId))
      return { ok: true, summary: { trashedNotes: nCount, removedFolders: fCount, failedOrSkipped: 0 }, trashedNotes: [], removedFolders: [] }
    }
    return {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.AccountSettings, { t, api: cleanApi })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  async function flushUi() {
    tree = harness.render(element)
    await settle()
    tree = harness.render(element)
    await settle()
    tree = harness.render(element)
  }
  const cleanupPanel = () => findElements(tree, (el) => el.props && el.props['data-cleanup-panel'] === 'true')[0]
  const cleanupReview = () => findElements(tree, (el) => el.props && el.props['data-cleanup-review'] === 'true')[0]
  assert.ok(!cleanupPanel(), 'cleanup panel closed initially')

  // Manual button opens panel.
  findElements(tree, (el) => el.props && el.props['data-account-action'] === 'clean-local')[0].props.onClick()
  await flushUi()
  assert.ok(cleanupPanel(), 'manual clean-local button opens panel')
  findElements(tree, (el) => el.props && el.props['data-cleanup-owner'] === 'true')[0].props.onChange({ target: { value: '20002' } })
  await flushUi()
  assert.equal(cleanupPanel().props['data-target-mid'], '20002', 'panel targets selected owner 20002')
  assert.equal(cleanupReview().props.disabled, true, 'review button disabled with 0 items selected')

  // Selecting folder covers its notes and enables two-step confirm; Esc backs out then closes.
  findElements(tree, (el) => el.props && el.props['data-cleanup-folder'] === 'fav_201')[0].props.onChange({ target: { checked: true } })
  tree = harness.render(element)
  assert.equal(cleanupReview().props.disabled, false, 'review enabled once folder selected')
  cleanupReview().props.onClick()
  tree = harness.render(element)
  assert.ok(findElements(tree, (el) => el.props && el.props['data-cleanup-confirm'] === 'true').length === 1, 'review opens inline final confirmation')
  assert.ok(findElements(tree, (el) => el.props && el.props['data-cleanup-current-warn'] === 'true').length === 0, 'no current-account warning for inactive account 20002')
  cleanupPanel().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = harness.render(element)
  assert.ok(cleanupPanel() && !findElements(tree, (el) => el.props && el.props['data-cleanup-confirm'] === 'true').length, 'first Escape backs out of confirm only')
  cleanupPanel().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = harness.render(element)
  assert.ok(!cleanupPanel(), 'second Escape closes cleanup panel')
  assert.equal(cleanupCalls.filter((c) => c[0] === 'remove').length, 0, 'Escape sent zero remove requests')

  // Removing an account auto-opens cleanup preselected to that removed mid, deleting nothing by itself.
  findElements(tree, (el) => el.props && el.props['data-account-action'] === 'remove')[0].props.onClick()
  tree = harness.render(element)
  buttonLabelled(tree, t('accountRemoveConfirmAction')).props.onClick()
  await flushUi()
  assert.ok(cleanupPanel(), 'after clearing an account cleanup panel auto-opens')
  assert.equal(cleanupPanel().props['data-target-mid'], '20002', 'auto-opened cleanup targets the just-removed account')
  assert.equal(cleanupCalls.filter((c) => c[0] === 'remove').length, 0, 'clearing account alone deletes zero files')
  assert.ok(cleanupReview().props.disabled, 'auto-opened cleanup still defaults to zero selected items')

  // Select folder -> notes inside counted together -> confirm calls backend once.
  findElements(tree, (el) => el.props && el.props['data-cleanup-folder'] === 'fav_201')[0].props.onChange({ target: { checked: true } })
  tree = harness.render(element)
  cleanupReview().props.onClick()
  tree = harness.render(element)
  findElements(tree, (el) => el.props && el.props['data-cleanup-confirm-btn'] === 'true')[0].props.onClick()
  await flushUi()
  const removeCalls = cleanupCalls.filter((c) => c[0] === 'remove')
  assert.equal(removeCalls.length, 1, 'confirmed cleanup calls backend exactly once')
  assert.equal(removeCalls[0][1].mid, 20002)
  assert.equal(removeCalls[0][1].confirm, true)
  assert.equal(JSON.stringify(removeCalls[0][1].collectionIds), JSON.stringify(['fav_201']))
  assert.ok(removeCalls[0][1].noteIds.includes('note_c20001'), 'notes inside selected folder are included in remove payload')
  assert.equal(findElements(tree, (el) => el.props && el.props['data-cleanup-result'] === 'ok').length, 1, 'success receipt displayed')
}

// ---------------------------------------------------------------------------
// watch review polish: account switch drops stale run results, soft refresh keeps drafts
// ---------------------------------------------------------------------------
{
  const harness = createHarness()
  activeHarness = harness
  let watchRules = { schemaVersion: 1, enabled: true, intervalMinutes: 60, folders: { 201: { autoNote: true }, 202: { autoNote: true } }, maxPerRun: 2 }
  const wApi = async (action, payload) => {
    if (action === 'get_watch_rules') return { rules: watchRules, status: { enabled: true, running: false, nextRunAt: '2026-12-14T01:00:00.000Z', folders: {} }, folders: [{ sourceId: '201', title: '餐饮', entries: 5, noted: 1 }, { sourceId: '202', title: '笔记软件', entries: 3, noted: 0 }] }
    if (action === 'preview_watch') return { totalNew: 1, refreshed: true, folders: [{ sourceId: '201', title: '餐饮', newCount: 1, backlog: 1 }] }
    if (action === 'set_watch_rules') {
      const patch = payload && payload.patch ? payload.patch : {}
      watchRules = Object.assign({}, watchRules, {
        folders: Object.assign({}, watchRules.folders, patch.folders || {})
      })
      return { rules: watchRules, status: { enabled: true, running: false, folders: {} } }
    }
    if (action === 'run_watch_now') return { ok: true, status: 'completed', noted: [{ bvid: 'BV_OLD', title: '旧账号视频' }], failed: [], skipped: [], folderErrors: [], warnings: [] }
    return {}
  }
  const element = harness.React.createElement(statefulModule.__test.components.WatchSettings, { t, api: wApi, embedded: true })
  let tree = harness.render(element)
  await settle()
  tree = harness.render(element)
  const saveBtn = () => findElements(tree, (el) => el.props && el.props['data-watch-action'] === 'save')[0]
  const runBtn = () => findElements(tree, (el) => el.props && el.props['data-watch-action'] === 'run')[0]
  saveBtn().props.onClick()
  await settle()
  tree = harness.render(element)
  runBtn().props.onClick()
  tree = harness.render(element)
  buttonLabelled(tree, t('watchRunConfirmAction')).props.onClick()
  await settle()
  tree = harness.render(element)
  assert.ok(renderNode(tree).text.includes('BV_OLD') || renderNode(tree).text.includes(t('watchNoted')), 'previous run result displayed before account switch')
  const dirtyChecks = findElements(tree, (el) => el.props && el.props['data-watch-folder'] !== undefined)
  dirtyChecks[0].props.onChange({ target: { checked: false } })
  tree = harness.render(element)
  // The tick auto-saves first; a soft data-changed refresh then reads the
  // persisted selection back instead of resetting it to the stale pre-click rule.
  for (const fn of Array.from(windowListeners.get('bili-notes:data-changed') || [])) fn({ type: 'bili-notes:data-changed' })
  await settle()
  tree = harness.render(element)
  assert.equal(findElements(tree, (el) => el.props && el.props['data-watch-folder'] !== undefined)[0].props.checked, false, 'data-changed soft refresh keeps unsaved tick edit')
  // Account switch hard-resets drafts and clears prior run result.
  watchRules = { schemaVersion: 1, enabled: false, intervalMinutes: 0, folders: { 201: { autoNote: true }, 202: { autoNote: false } }, maxPerRun: 2 }
  for (const fn of Array.from(windowListeners.get('bili-notes:account-changed') || [])) fn({ type: 'bili-notes:account-changed' })
  await settle()
  tree = harness.render(element)
  assert.ok(!renderNode(tree).text.includes('BV_OLD'), 'account switch clears previous account run result list')
  assert.equal(findElements(tree, (el) => el.props && el.props['data-watch-folder'] !== undefined)[0].props.checked, true, 'account switch reloads new account tick draft')
}
{
  const harness = createHarness()
  activeHarness = harness
  const patches = []
  const element = harness.React.createElement(statefulModule.__test.components.SettingsPage, {
    t, api: async () => ({}), ui: { page: 'settings', settingsOpen: {} },
    onPatchUi: (patch) => patches.push(patch), onSetSnapshot: () => {}, notify: () => {}
  })
  let tree = harness.render(element)
  const chip = findElements(tree, (el) => el.type === 'button' && el.props['data-settings-jump'] === 'account.watch')[0]
  assert.ok(chip && renderNode(chip).text === '收藏夹自动轮询', 'watch jump chip rendered')
  const savedQuery = sandbox.document.querySelector
  let styleSetBeforeScroll = null
  let scrollArgs = null
  const targetNode = {
    style: { set scrollMarginTop(v) { this._sm = v; styleSetBeforeScroll = true }, get scrollMarginTop() { return this._sm } },
    scrollIntoView(opts) { scrollArgs = opts },
    querySelector: () => ({ focus() {} })
  }
  sandbox.document.querySelector = (selector) => {
    if (selector.indexOf('data-settings-section="account.watch"') >= 0) return targetNode
    if (selector === '.bn-set-bar') return { getBoundingClientRect: () => ({ height: 84 }) }
    return null
  }
  chip.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 60))
  sandbox.document.querySelector = savedQuery
  tree = harness.render(element)
  assert.equal(patches[patches.length - 1].settingsOpen.account, true, 'jump chip expands parent account group')
  assert.equal(patches[patches.length - 1].settingsOpen['account.watch'], true, 'jump chip expands target watch subsection')
  assert.equal(styleSetBeforeScroll, true, 'jump sets dynamic scroll-margin-top before scrolling')
  assert.equal(targetNode.style.scrollMarginTop, '104px', 'scroll margin leaves space below measured sticky bar (84 + 20)')
  assert.deepEqual(plain(scrollArgs), { block: 'start', behavior: 'smooth' }, 'jump keeps smooth block start scroll')
  const activeChip = findElements(tree, (el) => el.type === 'button' && el.props['data-settings-jump'] === 'account.watch')[0]
  assert.equal(activeChip.props['data-active'], 'true', 'clicked jump chip gets active state')
}


// ---------------------------------------------------------------------------
// 2026-12 note template rework: structured sections, blocks and reminders
// render in the real reader, not just in the model.
// ---------------------------------------------------------------------------
{
  const cloneNote = (suffix, templateId, templateData, overview) => ({
    ...paperNote,
    id: 'note_rework_' + suffix,
    title: '模板重做测试：' + suffix,
    template: templateId,
    templateId,
    overview: overview || '',
    templateData,
  })
  const tutorialData = {
    outcome: '先在本地构建，再把 dist 目录上传 Pages，最后绑定自有域名。',
    prerequisites: [{ text: '一个 Cloudflare 账号', detail: '用来托管 Pages 项目，邮箱注册即可。', claimId: 'claim_1' }],
    principles: [{ text: '先本地跑通再构建，配置错误会提前暴露', detail: '开发服务器用于预览，构建产物才是要上传的静态文件。', claimId: 'claim_2' }],
    params: [{ label: '构建命令', value: 'npm run build' }],
    steps: [{ n: 1, title: '本地构建静态文件', text: '在项目目录运行 npm run build，等待生成 dist 目录。', detail: '应当看到 dist 目录；上传时要选它而不是源码根目录。', claimId: 'claim_3' }],
    pitfalls: [{ text: '上传时选 dist 目录，不要选源码根目录', detail: '选错会把源码传上去，网站打不开。', claimId: 'claim_1' }],
    practice: { todo: [{ text: '确认本地已经生成 dist 目录', done: false }] },
    cautions: [{ kind: 'pending', title: '审核需要多久原片没说', claimId: 'claim_4' }],
    questions: ['审核被拒以后怎么重新提交？'],
  }
  const opinionData = {
    thesis: '作者认为静态博客零成本就能挂广告，但前提是内容够多。',
    background: '很多人想用最低成本做一个能变现的个人站点。',
    arguments: [{ text: '静态博客可以零成本托管', detail: '因为 Pages 直接托管构建后的文件，不需要自己的服务器。', claimId: 'claim_1' }],
    boundaries: [{ text: '结论依赖内容量和审核规则', detail: '文章太少可能审核不过。', claimId: 'claim_2' }],
    counter: [{ kind: 'conflict', title: '到底能不能持续有收益', sides: ['作者说每天有几块钱', '评论追问流量来源'], claimId: 'claim_3' }],
    pending: [{ kind: 'pending', title: '二十篇文章是不是硬门槛', claimId: 'claim_4' }],
    questions: ['流量主要从哪里来？'],
  }
  const reviewData = {
    verdict: '预算有限、只做轻办公可以买；要长时间打游戏建议跳过。',
    setup: [{ label: '测试时长', value: '连续使用两周' }],
    results: [{ dimension: '续航', value: '约 8 小时', note: '屏幕亮度 150 尼特、文档办公场景', claimId: 'claim_1' }],
    proscons: { pros: ['续航长：实测 8 小时，出差一天不用带充电器'], cons: ['高负载下风扇噪音明显：编译项目时接近 48 分贝'] },
    scores: [{ label: '续航', score: 8, max: 10, claimId: 'claim_2' }],
    alternatives: [{ text: '上一代产品', detail: '便宜一千元，但续航少两小时；适合只插电使用的人。', claimId: 'claim_3' }],
    cautions: [{ kind: 'pending', title: '作者为主观体验，没有实测数据', claimId: 'claim_4' }],
    disclosure: '原片未披露',
  }
  const cornellData = {
    cues: [{ text: '为什么第二次油炸能更脆？', detail: '对应「复炸的目的」这一段', claimId: 'claim_1' }],
    notes: [{ text: '复炸的目的', detail: '第二次油炸是为了把外壳里的水分赶出去，颜色只是判断信号。', claimId: 'claim_1' }, { text: '油温与时间', detail: '油温不是固定秒数，食材大小和含水量都会改变所需时间。', claimId: 'claim_2' }],
    summary: '这期讲的是复炸让外壳脱水的原理，以及如何用气泡判断火候。',
    excerpts: [{ text: '第二次下锅不是上色，是脱水。', detail: '全篇最核心的一句。', claimId: 'claim_1' }],
    terms: [{ label: '复炸', value: '再次下高温油炸，让外壳水分蒸发、口感更脆。' }],
    doubts: [{ text: '不同含水量的食材，油温要差多少？' }],
    cautions: [{ kind: 'pending', title: '油温只有作者经验值', claimId: 'claim_2' }],
    action: { todo: [{ text: '按气泡变化判断复炸时机，试做一次', done: false }], reviewDate: '2026-12-30' },
  }
  const timelineData = {
    guest: [{ label: '嘉宾', value: '张三 · 十年后端工程师' }],
    summary: '这期从个人经历聊到 Agent 工具对后端工作的影响。',
    moments: [{ text: '开场：为什么从手写脚本转向 Agent', detail: '张三说自己最烦重复的发布流程。', claimId: 'claim_1' }],
    quotes: [{ text: '不是让 AI 替你思考，而是让它替你做你已经想明白的事。', detail: '聊到工作边界时说的。', claimId: 'claim_2' }],
    takeaways: [{ text: '先把流程拆到可验证的小步，再交给 Agent 执行', detail: '依据是发布脚本案例。', claimId: 'claim_1' }],
    links: [{ text: '任务编排工具', detail: '张三提到的开源项目' }],
    action: { todo: [{ text: '挑一条重复流程拆成可验证的小步', done: false }] },
    cautions: [{ kind: 'pending', title: '嘉宾的收入数据为个人自述', claimId: 'claim_3' }],
  }
  const experienceData = {
    outcome: '这家烤肉店从月亏六千到月赚十万，靠的是先改菜单结构再做人效和营销。',
    background: '大哥投 70 万开烤肉店，开业后每月亏损六千。',
    approach: [{ text: '重做菜单结构', detail: '把低毛利菜品从主推位置撤下，换成高毛利的套餐组合。', claimId: 'claim_1' }],
    decisions: [{ text: '先削减菜单而不是先裁员', detail: '因为当时缺的是转化率而不是人手。', claimId: 'claim_2' }],
    results: [{ text: '三个月后月利润约 10 万元（据作者称）', detail: '来自连麦时大哥的自述，未经独立核实。', claimId: 'claim_3' }],
    pitfalls: [{ text: '只做营销活动不改毛利结构，订单越多亏得越快', detail: '前期做过打折活动，营业额上去了但利润没改善。', claimId: 'claim_3' }],
    lessons: [{ text: '先看毛利结构，再谈营销', detail: '适用于堂食小店。', claimId: 'claim_1' }],
    cautions: [{ kind: 'pending', title: '月赚十万是连麦自述', claimId: 'claim_3' }],
    questions: ['改造前的人效数据是多少？'],
  }
  const cases = [
    ['tutorial', tutorialData], ['opinion', opinionData], ['review', reviewData],
    ['cornell', cornellData], ['timeline', timelineData], ['experience', experienceData],
  ]
  const models = {}
  for (const [id, data] of cases) models[id] = H.buildTemplateModel(cloneNote(id, id, data))

  // model shape: steps, sections, blocks, reminders
  const tm = models.tutorial
  assert.equal(tm.structured, true)
  assert.equal(tm.outcomeLabelKey, 'pbiTplTutorialOutcome')
  assert.equal(tm.stepsLabelKey, 'pbiStepTutorialSteps')
  assert.equal(tm.steps[0].title, '本地构建静态文件')
  assert.equal(tm.steps[0].detail, '在项目目录运行 npm run build，等待生成 dist 目录。')
  assert.equal(tm.steps[0].note, '应当看到 dist 目录；上传时要选它而不是源码根目录。', 'step detail is kept as a reminder, not merged into the action')
  assert.deepEqual(plain(tm.sections.map((sec) => sec.id + ':' + sec.placement)), ['prerequisites:pre', 'principles:pre', 'pitfalls:post', 'questions:post'])
  assert.equal(tm.sections[0].items[0].title, '一个 Cloudflare 账号')
  assert.equal(tm.sections[0].items[0].claimId, 'claim_1')
  assert.deepEqual(plain(tm.practice.todo), ['确认本地已经生成 dist 目录'])
  assert.ok(tm.cautions.some((c) => c.kind === 'wait' && c.title.includes('审核需要多久')), 'template caution is shown')

  const om = models.opinion
  assert.equal(om.outcomeLabelKey, 'pbiTplOpinionOutcome')
  assert.equal(om.blocks.length, 1)
  assert.equal(om.blocks[0].id, 'background')
  assert.equal(om.blocks[0].placement, 'pre')
  assert.equal(om.blocks[0].text, '很多人想用最低成本做一个能变现的个人站点。')
  assert.deepEqual(plain(om.sections.map((sec) => sec.id)), ['boundaries', 'questions'])
  assert.equal(om.sections[1].items[0].title, '流量主要从哪里来？')
  assert.ok(om.cautions.some((c) => c.kind === 'conf' && c.sides.length === 2), 'conflict caution keeps both sides')

  const rm = models.review
  assert.equal(rm.steps.length, 1, 'pros/cons are no longer mixed into the results steps')
  assert.equal(rm.steps[0].title, '约 8 小时')
  assert.equal(rm.steps[0].detail, '续航')
  assert.deepEqual(plain(rm.sections.map((sec) => sec.id)), ['pros', 'cons', 'alternatives'])
  assert.match(rm.sections[0].items[0].title, /^续航长/)
  assert.match(rm.sections[1].items[0].title, /^高负载下风扇噪音明显/)
  assert.ok(rm.params.some((row) => row.labelKey === 'pbiDisclosure' && row.value === '原片未披露'))
  assert.ok(rm.params.some((row) => row.label === '续航' && row.value === '8'))
  assert.equal(H.buildTemplateModel(cloneNote('review-legacy', 'review', { results: [], proscons: { left: ['旧左：优点'], right: ['旧右：缺点'] } })).sections.map((sec) => sec.id).join(','), 'pros,cons', 'legacy {left,right} proscons still renders')

  const cm = models.cornell
  assert.equal(cm.outcomeLabelKey, 'pbiTplCornellOutcome')
  assert.equal(cm.stepsLabelKey, 'pbiStepNotes')
  assert.deepEqual(plain(cm.steps.map((s) => s.title)), ['复炸的目的', '油温与时间'], 'the notes column becomes the main rows when present')
  assert.deepEqual(plain(cm.sections.map((sec) => sec.id + ':' + sec.placement)), ['cues:pre', 'excerpts:post', 'terms:post', 'doubts:post'])
  assert.equal(cm.sections[2].items[0].title, '复炸')
  assert.equal(cm.sections[2].items[0].detail, '再次下高温油炸，让外壳水分蒸发、口感更脆。')
  assert.equal(cm.practice.reviewDate, '2026-12-30')
  const cornellOldModel = H.buildTemplateModel(cloneNote('cornell-old', 'cornell', { summary: '旧摘要', cues: [{ text: '旧线索' }], excerpts: [{ text: '旧摘录' }] }))
  assert.deepEqual(plain(cornellOldModel.steps.map((s) => s.title)), ['旧摘录', '旧线索'], 'old cue/excerpt-only notes keep their previous rows')

  const tlm = models.timeline
  assert.equal(tlm.outcome, '这期从个人经历聊到 Agent 工具对后端工作的影响。')
  assert.equal(tlm.steps[0].title, '开场：为什么从手写脚本转向 Agent')
  assert.deepEqual(plain(tlm.sections.map((sec) => sec.id)), ['quotes', 'takeaways', 'links'])
  assert.equal(tlm.sections[2].items[0].title, '任务编排工具')
  assert.equal(tlm.sections[2].items[0].detail, '张三提到的开源项目')

  const em = models.experience
  assert.equal(em.outcomeLabelKey, 'pbiTplExperienceOutcome')
  assert.equal(em.blocks[0].id, 'background')
  assert.equal(em.steps[0].title, '重做菜单结构')
  assert.deepEqual(plain(em.sections.map((sec) => sec.id)), ['decisions', 'results', 'pitfalls', 'lessons', 'questions'])

  // real reader render: each template's headings and detail text show up in order
  const renderPaper = async (id, data) => {
    storage.delete('bili-notes.ui.v1')
    const harness = createHarness()
    activeHarness = harness
    const api = createWorkbenchApi({ note: cloneNote(id, id, data) })
    const element = harness.React.createElement(statefulModule.__test.components.Workbench, { t, api, focusNative: () => ({ ok: true }), onClose() {} })
    let tree = harness.render(element)
    await settle()
    await settle()
    tree = harness.render(element)
    await settle()
    tree = harness.render(element)
    return renderNode(tree).text
  }
  const tutorialText = await renderPaper('tutorial', tutorialData)
  for (const key of ['pbiTplTutorialOutcome', 'pbiTplTutorialPrereq', 'pbiTplTutorialPrinciples', 'pbiStepTutorialSteps', 'pbiTplTutorialPitfalls']) assert.ok(tutorialText.includes(t(key)), 'tutorial paper shows ' + key)
  assert.ok(tutorialText.includes('本地构建静态文件') && tutorialText.includes('npm run build'), 'tutorial step title and action are readable')
  assert.ok(tutorialText.includes('应当看到 dist 目录；上传时要选它而不是源码根目录。'), 'tutorial judgment/reminder is rendered')
  assert.ok(tutorialText.includes(t('pbiStepNote')), 'the reminder carries its label')
  assert.ok(tutorialText.includes(t('pbiTplQuestions')) && tutorialText.includes('审核被拒以后怎么重新提交？'))
  assert.ok(tutorialText.indexOf(t('pbiTplTutorialPrereq')) < tutorialText.indexOf(t('pbiStepTutorialSteps')), 'prerequisites come before steps')
  assert.ok(tutorialText.indexOf(t('pbiStepTutorialSteps')) < tutorialText.indexOf(t('pbiTplTutorialPitfalls')), 'pitfalls come after steps')

  const opinionText = await renderPaper('opinion', opinionData)
  for (const key of ['pbiTplOpinionOutcome', 'pbiTplOpinionBackground', 'pbiStepArguments', 'pbiTplOpinionBoundaries', 'pbiTplQuestions']) assert.ok(opinionText.includes(t(key)), 'opinion paper shows ' + key)
  assert.ok(opinionText.includes('很多人想用最低成本做一个能变现的个人站点。'), 'background block text renders')
  assert.ok(opinionText.indexOf(t('pbiTplOpinionBackground')) < opinionText.indexOf(t('pbiStepArguments')), 'background precedes the argument chain')
  assert.ok(opinionText.indexOf(t('pbiStepArguments')) < opinionText.indexOf(t('pbiTplOpinionBoundaries')))

  const reviewText = await renderPaper('review', reviewData)
  for (const key of ['pbiTplReviewOutcome', 'pbiStepResults', 'pbiTplReviewPros', 'pbiTplReviewCons', 'pbiDisclosure', 'pbiTplReviewAlternatives']) assert.ok(reviewText.includes(t(key)), 'review paper shows ' + key)
  assert.ok(reviewText.includes('续航长：实测 8 小时，出差一天不用带充电器'), 'pros from {pros,cons} render')
  assert.ok(reviewText.includes('高负载下风扇噪音明显：编译项目时接近 48 分贝'), 'cons from {pros,cons} render')
  assert.ok(reviewText.indexOf(t('pbiStepResults')) < reviewText.indexOf(t('pbiTplReviewPros')), 'pros/cons come after results')
  assert.ok(reviewText.indexOf(t('pbiTplReviewCons')) < reviewText.indexOf(t('pbiTplReviewAlternatives')))

  const cornellText = await renderPaper('cornell', cornellData)
  for (const key of ['pbiTplCornellOutcome', 'pbiTplCornellCues', 'pbiStepNotes', 'pbiTplCornellExcerpts', 'pbiTplCornellTerms', 'pbiTplCornellDoubts']) assert.ok(cornellText.includes(t(key)), 'cornell paper shows ' + key)
  assert.ok(cornellText.includes('第二次油炸是为了把外壳里的水分赶出去，颜色只是判断信号。'), 'notes content renders')
  assert.ok(cornellText.includes('复炸') && cornellText.includes('再次下高温油炸，让外壳水分蒸发、口感更脆。'), 'terms render as term + explanation')
  assert.ok(cornellText.indexOf(t('pbiTplCornellCues')) < cornellText.indexOf(t('pbiStepNotes')), 'cues precede notes')
  assert.ok(cornellText.indexOf(t('pbiStepNotes')) < cornellText.indexOf(t('pbiTplCornellExcerpts')), 'notes precede excerpts')

  const timelineText = await renderPaper('timeline', timelineData)
  for (const key of ['pbiTplTimelineOutcome', 'pbiStepMoments', 'pbiTplTimelineQuotes', 'pbiTplTimelineTakeaways', 'pbiTplTimelineLinks']) assert.ok(timelineText.includes(t(key)), 'timeline paper shows ' + key)
  assert.ok(timelineText.includes('任务编排工具') && timelineText.includes('张三提到的开源项目'), 'timeline links (title + description) render')

  const experienceText = await renderPaper('experience', experienceData)
  for (const key of ['pbiTplExperienceOutcome', 'pbiTplExperienceBackground', 'pbiStepExperience', 'pbiTplExperienceDecisions', 'pbiTplExperienceResults', 'pbiTplExperiencePitfalls', 'pbiTplExperienceLessons']) assert.ok(experienceText.includes(t(key)), 'experience paper shows ' + key)
  assert.ok(experienceText.includes('大哥投 70 万开烤肉店，开业后每月亏损六千。'), 'background block renders')
  assert.ok(experienceText.includes('三个月后月利润约 10 万元（据作者称）'), 'results render')
  assert.ok(experienceText.indexOf(t('pbiTplExperienceBackground')) < experienceText.indexOf(t('pbiStepExperience')), 'background precedes approach')
  assert.ok(experienceText.indexOf(t('pbiStepExperience')) < experienceText.indexOf(t('pbiTplExperienceDecisions')), 'decisions come after approach')
}

console.log('client-smoke: PASS')

console.log('registrations:', registrations.map((entry) => entry.specification.name + ':' + (entry.specification.key || entry.specification.id)).join(', '))
console.log('rendered panes: library, reading, bare reading, replay, context evidence, native, palette, settings, workbench, overlay, studio overlay, pane tabs, view picker')
console.log('runtime: working/need/done/local mapping, uiSession optional (unavailable without it), exact-scope project bindings')
console.log('i18n keys:', zhKeys.length)
