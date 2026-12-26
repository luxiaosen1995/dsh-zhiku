#!/usr/bin/env node
/*
 * 逐按钮交互回归（真实 client.js + 真实事件处理器 + 内存 transport）。
 *
 * 与 browser-smoke 的分工：
 *   - browser-smoke 把真实 bundle 渲染成 HTML，在 Chrome 里量几何/对比/命中区；
 *   - 这里在 hooks 可重渲染的测试运行时里点下每一个按钮，核对状态、ARIA、
 *     toast/行内反馈、API 入参、错误回退与跨组件刷新。
 *
 * 不联网、不读用户数据、不写真实工作区；所有数据来自 fixtures。
 */
import path from 'node:path'
import { fresh, by, buttonByText, textOf } from './browser-smoke/interaction-harness.mjs'

const results = { pass: 0, fail: 0 }
const failures = []

function assert(condition, message) {
  if (!condition) throw new Error(message || 'assertion failed')
}

function eq(actual, expected, message) {
  if (actual !== expected) throw new Error((message || 'not equal') + ': ' + JSON.stringify(actual) + ' !== ' + JSON.stringify(expected))
}

function includes(haystack, needle, message) {
  if (String(haystack).indexOf(needle) < 0) throw new Error((message || 'missing text') + ': ' + needle)
}

function excludes(haystack, needle, message) {
  if (String(haystack).indexOf(needle) >= 0) throw new Error((message || 'unexpected text') + ': ' + needle)
}

function attr(key, value) {
  return function (el) {
    return el.tag === 'button' && el.props[key] === value
  }
}

function classHas(token) {
  return function (el) {
    return el.tag === 'button' && typeof el.props.className === 'string' && el.props.className.split(/\s+/).indexOf(token) >= 0
  }
}

function textButton(text) {
  return function (el) {
    return el.tag === 'button' && textOf(el.children).replace(/\s+/g, ' ').trim() === text
  }
}

function find(x, pred, label) {
  const el = x.runtime.findClickable(pred)
  if (!el) throw new Error('button not rendered: ' + (label || 'unknown'))
  return el
}

async function click(x, pred, label) {
  const el = find(x, pred, label)
  if (el.props.disabled) throw new Error('button is disabled: ' + (label || textOf(el.children)))
  const ok = x.runtime.click(pred)
  if (!ok) throw new Error('click was not handled: ' + (label || 'unknown'))
  return x.runtime.settle(x.root)
}

async function change(x, pred, value, label) {
  const el = x.runtime.elements().find(pred)
  if (!el) throw new Error('input not rendered: ' + (label || 'unknown'))
  const target = value && value.__target ? value.__target : { value }
  const handled = x.runtime.callHandler(pred, 'onChange', { target })
  if (!handled) throw new Error('input has no onChange: ' + (label || 'unknown'))
  return x.runtime.settle(x.root)
}

async function openSettings(x) {
  await click(x, by('data-nav', 'settings'), 'sidebar settings')
}

function callsOf(x, action) {
  return x.api.calls.filter((call) => call.action === action)
}

function toast(x) {
  return x.runtime.elements().find((el) => el.tag === 'div' && el.props.className === 'bn-toast')
}

function toastText(x) {
  const node = toast(x)
  return node ? textOf(node.children) : ''
}

async function test(name, fn) {
  try {
    await fn()
    results.pass += 1
    console.log('PASS  ' + name)
  } catch (error) {
    results.fail += 1
    failures.push({ name, message: error && error.message || String(error) })
    console.log('FAIL  ' + name + ' :: ' + (error && error.message || error))
  }
}

// ---------------------------------------------------------------------------
// A · 左栏、顶栏、命令面板
// ---------------------------------------------------------------------------

await test('nav: 知库/来源/收藏夹/模板/设置五个入口都落到正确页面', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  let html = await x.runtime.settle(x.root)
  assert(html.includes('data-page="kb"') && html.includes('bn-pg-kb'), 'starts on kb')
  html = await click(x, by('data-nav', 'library'), 'source B站笔记')
  assert(html.includes('data-page="library"') && html.includes('bn-pg-lib'), 'source -> library')
  html = await click(x, by('data-collection', 'fav_1'), 'collection fav_1')
  assert(html.includes('data-page="library"'), 'collection opens library')
  includes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'collection scope named')
  assert(x.api.calls.some((c) => c.action === 'get_collection' && c.payload.id === 'fav_1'), 'get_collection called')
  html = await click(x, by('data-nav', 'templates'), 'templates')
  assert(html.includes('data-page="templates"') && html.includes('bn-pg-tpl'), 'templates page')
  html = await click(x, by('data-nav', 'settings'), 'settings')
  assert(html.includes('data-page="settings"') && html.includes('bn-pg-settings'), 'settings page')
  html = await click(x, by('data-nav', 'kb'), 'root kb')
  assert(html.includes('data-page="kb"'), 'root -> kb')
})

await test('nav: 收藏夹折叠按钮翻转 aria-expanded 与子树；进入来源清掉收藏夹过滤', async () => {
  const x = await fresh({ ui: { page: 'library', libraryCollectionId: 'fav_1', libraryFilter: 'wait' } })
  let html = await x.runtime.settle(x.root)
  let toggle = find(x, by('data-rail-toggle', 'bilibili'), 'rail toggle')
  eq(toggle.props['aria-expanded'], 'true', 'starts expanded')
  html = await click(x, by('data-rail-toggle', 'bilibili'), 'rail toggle')
  toggle = find(x, by('data-rail-toggle', 'bilibili'))
  eq(toggle.props['aria-expanded'], 'false', 'collapsed')
  excludes(html, 'data-rail-tree="bilibili"', 'tree children hidden')
  html = await click(x, by('data-rail-toggle', 'bilibili'), 'rail toggle')
  includes(html, 'data-rail-tree="bilibili"', 'tree reappears')
  // 子项「笔记库」是来源范围的 all；必须回到全部笔记并清空收藏夹。
  html = await click(x, (el) => el.tag === 'button' && el.props['data-source-library'] === 'bilibili', 'library subitem')
  includes(html, 'data-page="library"', 'stays on library')
  assert(html.includes('全部') && html.includes('辣子鸡') && html.includes('红油'), 'all notes listed')
  assert(!html.includes(x.D.pbiLibCollectionOn.replace('{name}', '餐饮')), 'collection scope cleared')
})

await test('nav: 侧栏折叠成 64px 轨道、标签变展开侧栏，再展开恢复', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  let html = await x.runtime.settle(x.root)
  html = await click(x, by('data-fold', 'true'), 'fold sidebar')
  includes(html, 'bn-side is-collapsed', 'rail class')
  excludes(html, 'data-rail-tree="bilibili"', 'tree hidden in rail')
  const fold = find(x, by('data-fold', 'true'))
  eq(fold.props.title, x.D.pbiOpenNav, 'fold label offers open')
  html = await click(x, by('data-fold', 'true'), 'reopen sidebar')
  excludes(html, 'bn-side is-collapsed', 'expanded again')
  includes(html, 'data-rail-tree="bilibili"', 'tree restored')
})

await test('nav: 搜索入口、底栏账号入口都打开对应界面', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-search', 'true'), 'sidebar search')
  includes(html, 'bn-palette', 'search opens palette')
  // 点遮罩关闭：派发 onPointerDown，目标等于当前遮罩。
  const backdrop = x.runtime.elements().find((el) => el.tag === 'div' && el.props.className === 'bn-palette-backdrop')
  assert(backdrop, 'palette backdrop exists')
  const stub = backdrop.props
  // runtime.callHandler only targets elements with handlers; attach event target === currentTarget.
  const fake = {}
  fake.target = fake.currentTarget = fake
  const handled = x.runtime.callHandler((el) => el.tag === 'div' && el.props.className === 'bn-palette-backdrop', 'onPointerDown', fake)
  assert(handled, 'backdrop pointer handler registered')
  html = await x.runtime.settle(x.root)
  excludes(html, 'class="bn-palette"', 'backdrop closes palette')
  html = await click(x, (el) => el.tag === 'button' && el.props['data-account'] === 'in', 'account shortcut')
  includes(html, 'data-page="settings"', 'account shortcut opens settings')
})

await test('顶栏: 浮层内的收起对话、在对话里追问、关闭知库分别触发各自回调', async () => {
  const x = await fresh({ ui: { page: 'read', activeView: 'note', activeClaimId: 'claim_1', activeAnchorId: 'anchor_1', receiptOpen: true } })
  await x.runtime.settle(x.root)
  await click(x, by('data-top', 'toggle-chat'), 'collapse chat')
  eq(x.events.collapse, 1, 'collapse callback')
  eq(x.events.close, 0, 'collapse must not exit')
  let html = await click(x, by('data-top', 'ask-native'), 'ask native')
  eq(x.events.focusNative.length, 1, 'focusNative called once')
  assert(x.events.focusNative[0] && x.events.focusNative[0].length > 8, 'draft text prepared for native composer')
  includes(html, x.D.contextAskFilled, 'filled toast shown')
  html = await click(x, by('data-exit', 'true'), 'exit')
  eq(x.events.close, 1, 'exit callback')
  eq(x.events.collapse, 1, 'exit must not be counted as collapse')
})

await test('顶栏: 更多按钮打开命令面板；知识库/模板页的顶部动作打开对应管理界面', async () => {
  let x = await fresh({ ui: { page: 'kb' } })
  let html = await click(x, by('data-more', 'true'), 'more')
  includes(html, 'bn-palette', 'more opens palette')
  html = await click(x, by('data-top', 'manage-projects'), 'manage projects')
  includes(html, 'bn-project-manager', 'manager opens')
  html = await click(x, classHas('bn-project-open'), 'create project')
  includes(html, x.D.projectNewName, 'new row rendered')
  // close via ×
  html = await click(x, (el) => el.tag === 'button' && el.props['aria-label'] === x.D.close && (el.props.className || '').indexOf('bn-pane-act') >= 0, 'manager close')
  excludes(html, 'bn-project-manager', 'manager closed')
  x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  html = await click(x, by('data-top', 'new-template'), 'new template top')
  includes(html, x.D.pbiTplEditorTitle, 'new template editor')
})

await test('面包屑: 阅读来源返回笔记库；收藏夹路径可返回收藏夹，再返回来源', async () => {
  let x = await fresh({ ui: { page: 'library' } })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-open-note', 'note_demo_lajizi'), 'open first note')
  includes(html, 'data-page="read"', 'read opened')
  html = await click(x, by('data-crumb', 'kb'), 'crumb kb')
  includes(html, 'data-page="kb"', 'kb crumb')
  html = await click(x, by('data-collection', 'fav_1'), 'collection fav_1')
  includes(html, 'data-page="library"', 'collection page')
  html = await click(x, by('data-open-note', 'note_demo_lajizi'), 'open first note in collection')
  includes(html, 'data-page="read"', 'read collection note')
  assert(html.includes('data-crumb-collection="fav_1"'), 'collection crumb present')
  html = await click(x, by('data-crumb-collection', 'fav_1'), 'collection crumb')
  includes(html, 'data-page="library"', 'back to collection')
  includes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'collection still scoped')
  html = await click(x, (el) => el.tag === 'button' && el.props['data-crumb-node'] === 'source', 'source crumb')
  includes(html, 'data-page="library"', 'source -> library')
  excludes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'collection cleared')
  includes(html, '红油', 'other notes visible again')
})

await test('命令面板: 命令项可导航并关闭；笔记项直接打开笔记', async () => {
  let x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-more', 'true'), 'open palette')
  let option = find(x, (el) => el.tag === 'button' && el.props.role === 'option' && textOf(el.children).includes(x.D.pbiNavSettings), 'settings command')
  let html = await click(x, (el) => el.props.role === 'option' && textOf(el.children).includes(x.D.pbiNavSettings), 'settings command')
  includes(html, 'data-page="settings"', 'navigated to settings')
  excludes(html, 'class="bn-palette"', 'palette closed')
  await click(x, by('data-more', 'true'), 'reopen palette')
  html = await click(x, (el) => el.tag === 'button' && el.props.role === 'option' && textOf(el.children).includes('红油：香料下锅顺序的四种说法'), 'note option')
  includes(html, 'data-page="read"', 'note opened')
  includes(html, '红油：香料下锅顺序的四种说法', 'requested note title displayed')
})

await test('命令面板: 输入查询后显示 kb_search 命中并可点击打开；键盘上下与 Enter/Esc 可用', async () => {
  const x = await fresh({
    ui: { page: 'kb' },
    api: async (action, payload) => {
      if (action === 'kb_search') return { __handled: true, value: { hits: [{ id: 'note_redo_oil', title: '专项命中红油', snippet: '来自知识库检索' }] } }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, by('data-more', 'true'), 'open palette')
  let html = await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-palette-input'), '专项检索词', 'palette input')
  await new Promise((resolve) => setTimeout(resolve, 320))
  html = await x.runtime.settle(x.root)
  includes(html, '专项命中红油', 'search hit listed')
  includes(html, '来自知识库检索', 'hit snippet listed')
  const hit = x.runtime.elements().find((el) => el.tag === 'button' && el.props.role === 'option' && textOf(el.children).includes('专项命中红油'))
  assert(hit, 'hit is clickable option')
  html = await click(x, (el) => el.props.role === 'option' && textOf(el.children).includes('专项命中红油'), 'search hit')
  includes(html, 'data-page="read"', 'opened note from kb hit')
  // 键盘：在新挂载的面板里 ArrowDown 选择第二项（笔记库），Enter 执行。
  const k = await fresh({ ui: { page: 'kb' } })
  await k.runtime.settle(k.root)
  await click(k, by('data-more', 'true'), 'open palette for keyboard')
  let input = k.runtime.elements().find((el) => el.tag === 'input' && (el.props.className || '').includes('bn-palette-input'))
  assert(input, 'palette input rendered')
  k.runtime.callHandler((el) => el.tag === 'input' && (el.props.className || '').includes('bn-palette-input'), 'onKeyDown', { key: 'ArrowDown', preventDefault: function () {} })
  let khtml = await k.runtime.settle(k.root)
  let selected = k.runtime.elements().filter((el) => el.tag === 'button' && el.props.role === 'option' && el.props['aria-selected'] === 'true')
  eq(selected.length, 1, 'exactly one option selected')
  includes(textOf(selected[0].children), k.D.pbiNavLibrary, 'ArrowDown moved to second command')
  k.runtime.callHandler((el) => el.tag === 'input' && (el.props.className || '').includes('bn-palette-input'), 'onKeyDown', { key: 'Enter', preventDefault: function () {} })
  khtml = await k.runtime.settle(k.root)
  includes(khtml, 'data-page="library"', 'Enter ran library command')
  const k2 = await fresh({ ui: { page: 'kb' } })
  await k2.runtime.settle(k2.root)
  await click(k2, by('data-more', 'true'), 'open palette for Esc')
  k2.runtime.callHandler((el) => el.tag === 'input' && (el.props.className || '').includes('bn-palette-input'), 'onKeyDown', { key: 'Escape', stopPropagation: function () {}, preventDefault: function () {} })
  khtml = await k2.runtime.settle(k2.root)
  excludes(khtml, 'class="bn-palette"', 'Esc closes palette')
})

await test('命令面板: kb_search 失败有明确错误与重试提示', async () => {
  const x = await fresh({
    ui: { page: 'kb' },
    api: async (action) => {
      if (action === 'kb_search') {
        const error = new Error('检索服务暂时不可用')
        error.code = 'NETWORK'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, by('data-more', 'true'), 'open palette')
  await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-palette-input'), '检索词', 'palette input')
  await new Promise((resolve) => setTimeout(resolve, 320))
  const html = await x.runtime.settle(x.root)
  includes(html, x.D.searchError, 'search error title')
  includes(html, x.D.errorNetwork, 'network failure guidance shown')
})

// ---------------------------------------------------------------------------
// B · 阅读四视图、证据卡、视频、证据清单、网页存档
// ---------------------------------------------------------------------------

const READ_VERIFIED = { page: 'read', activeView: 'note', activeClaimId: 'claim_1', activeAnchorId: 'anchor_1', receiptOpen: true, marginOpen: true }

await test('阅读: 正文/视频/证据/网页存档四个视图按钮切换并显示对应纸面', async () => {
  const x = await fresh({ ui: READ_VERIFIED, webFails: 1 })
  let html = await x.runtime.settle(x.root)
  includes(html, 'bn-rd-paper', 'starts on note')
  html = await click(x, by('data-set-view', 'video'), 'video tab')
  includes(html, 'bn-vd-paper', 'video view rendered')
  eq(find(x, by('data-set-view', 'video')).props['aria-selected'], 'true', 'video tab selected')
  html = await click(x, by('data-set-view', 'evidence'), 'evidence tab')
  includes(html, 'bn-ev-paper', 'evidence view rendered')
  html = await click(x, by('data-set-view', 'web'), 'web tab')
  includes(html, 'bn-web-paper', 'web view rendered')
  html = await click(x, by('data-set-view', 'note'), 'note tab')
  includes(html, 'bn-rd-paper', 'back to note')
})

await test('证据卡: 收起后回到页边标记，再点句末时间码重新打开', async () => {
  const x = await fresh({ ui: READ_VERIFIED })
  let html = await x.runtime.settle(x.root)
  includes(html, 'data-proof-action="close"', 'receipt initially open')
  html = await click(x, by('data-proof-action', 'close'), 'close receipt')
  excludes(html, 'data-proof-action="close"', 'receipt closed')
  includes(html, 'bn-rd-mark', 'margin marks shown')
  html = await click(x, by('data-claim-pick', 'claim_1'), 'timecode claim 1')
  includes(html, 'data-proof-action="quote"', 'receipt reopened from timecode')
})

await test('证据卡: 引用按钮回传 claim 引用并提示成功', async () => {
  const x = await fresh({ ui: READ_VERIFIED })
  await x.runtime.settle(x.root)
  const html = await click(x, by('data-proof-action', 'quote'), 'quote')
  eq(x.quotes.length, 1, 'one quote handed to host')
  eq(x.quotes[0].kind, 'claim', 'claim quote kind')
  includes(x.quotes[0].file, '#claim-01', 'claim anchor in file')
  includes(html, x.D.pbiQuoteDone, 'success toast')
})

await test('证据卡: 视频按钮切到视频视图；追问按钮填入本结论草稿并提示', async () => {
  const x = await fresh({ ui: READ_VERIFIED })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-proof-action', 'ask'), 'ask from receipt')
  eq(x.events.focusNative.length, 1, 'native composer used')
  includes(x.events.focusNative[0], '辣子鸡', 'draft names the note')
  includes(html, x.D.contextAskFilled, 'filled feedback')
  html = await click(x, by('data-set-view', 'note'), 'back to note tab')
  html = await click(x, by('data-proof-action', 'video'), 'video from receipt')
  includes(html, 'bn-vd-paper', 'video view shown')
  eq(find(x, by('data-set-view', 'video')).props['aria-selected'], 'true', 'video selected')
})

await test('阅读工具: 编辑模板打开编辑器、切换模板到模板页、证据栏可收合恢复', async () => {
  let x = await fresh({ ui: READ_VERIFIED })
  let html = await x.runtime.settle(x.root)
  html = await click(x, by('data-tool', 'margin'), 'collapse margin')
  eq(find(x, by('data-tool', 'margin')).props['aria-expanded'], 'false', 'aria-expanded false')
  excludes(html, 'data-proof-action="quote"', 'receipt hidden with margin')
  html = await click(x, by('data-tool', 'margin'), 'expand margin')
  eq(find(x, by('data-tool', 'margin')).props['aria-expanded'], 'true', 'aria-expanded true')
  includes(html, 'data-proof-action="quote"', 'receipt restored')
  html = await click(x, by('data-tool', 'edit-template'), 'edit template')
  includes(html, 'aria-modal="true"', 'template modal opened')
  includes(html, x.D.pbiTplEditorTitle, 'template editor title')
  await click(x, classHas('bn-pg-close'), 'close template modal')
  html = await click(x, by('data-tool', 'switch-template'), 'switch template')
  includes(html, 'data-page="templates"', 'navigated to templates page')
})

await test('阅读: 点击页边标记择定结论并展开其证据卡', async () => {
  const x = await fresh({ ui: { ...READ_VERIFIED, receiptOpen: false } })
  let html = await x.runtime.settle(x.root)
  const mark = find(x, classHas('bn-rd-mark'), 'margin mark')
  html = await click(x, classHas('bn-rd-mark'), 'margin mark')
  includes(html, 'data-proof-action="quote"', 'mark opens receipt')
  eq(find(x, by('data-set-view', 'note')).props['aria-selected'], 'true', 'still note view')
})

await test('阅读: 划词出现引用工具条，确认引用回传 selection，关闭则收起', async () => {
  const x = await fresh({ ui: READ_VERIFIED })
  await x.runtime.settle(x.root)
  x.runtime.sandbox.window.getSelection = function () {
    return {
      toString: function () { return '先炸后复炸' },
      rangeCount: 1,
      getRangeAt: function () { return { getBoundingClientRect: function () { return { left: 200, top: 300, width: 80, height: 20 } } } },
      removeAllRanges: function () {}
    }
  }
  let handled = x.runtime.callHandler((el) => el.tag === 'article' && (el.props.className || '').includes('bn-rd-paper'), 'onMouseUp', {})
  assert(handled, 'paper mouseup handler')
  let html = await x.runtime.settle(x.root)
  includes(html, 'bn-selpop', 'selection toolbar visible')
  includes(html, x.D.pbiSelQuote, 'selection quote action shown')
  html = await click(x, by('data-sel-quote', 'true'), 'quote selection')
  eq(x.quotes.length, 1, 'selection quote sent')
  eq(x.quotes[0].kind, 'selection', 'selection kind')
  eq(x.quotes[0].excerpt, '先炸后复炸', 'excerpt')
  includes(html, x.D.pbiQuoteDone, 'quote success toast')
  excludes(html, 'bn-selpop', 'toolbar closes after quote')
  handled = x.runtime.callHandler((el) => el.tag === 'article' && (el.props.className || '').includes('bn-rd-paper'), 'onMouseUp', {})
  await x.runtime.settle(x.root)
  html = await click(x, (el) => el.tag === 'button' && (el.props.className || '').includes('bn-selpop-btn') && el.props['data-sel-quote'] !== 'true', 'close selection toolbar')
  excludes(html, 'bn-selpop', 'toolbar closes with dismiss')
})

await test('视频视图: 上一段/下一段循环切换锚点与对应结论，返回正文可用', async () => {
  const x = await fresh({ ui: { ...READ_VERIFIED, activeView: 'video', receiptOpen: false } })
  let html = await x.runtime.settle(x.root)
  includes(html, 'bn-vd-idx', 'anchor index shown')
  includes(html, '>1 / 3<', 'starts at first anchor')
  html = await click(x, textButton(x.D.pbiVideoNext), 'next anchor')
  includes(html, '>2 / 3<', 'advanced to second anchor')
  includes(html, x.D.pbiVideoNext, 'controls remain')
  // 当前活动结论应跟随到 claim_2。
  assert(x.runtime.storage.get(x.T.storageKey).includes('"activeClaimId":"claim_2"'), 'claim follows anchor')
  html = await click(x, textButton(x.D.pbiVideoPrev), 'previous anchor')
  includes(html, '>1 / 3<', 'back to first anchor')
  html = await click(x, textButton(x.D.pbiVideoPrev), 'wrap previous')
  includes(html, '>3 / 3<', 'previous wraps to last')
  html = await click(x, textButton(x.D.pbiVideoToNote), 'back to note')
  includes(html, 'bn-rd-paper', 'back to note view')
})

await test('视频视图: 追问按钮把当前结论交给原生对话', async () => {
  const x = await fresh({ ui: { ...READ_VERIFIED, activeView: 'video', receiptOpen: false } })
  await x.runtime.settle(x.root)
  const html = await click(x, textButton(x.D.pbiVideoAsk), 'video ask')
  eq(x.events.focusNative.length, 1, 'focusNative called')
  includes(x.events.focusNative[0], '辣子鸡', 'draft contains note context')
  includes(html, x.D.contextAskFilled, 'filled feedback')
})

await test('视频视图: 本地备份存在时真实 video 直连同源流式路由，不再取 get_snapshot video', async () => {
  const x = await fresh({
    ui: { ...READ_VERIFIED, activeView: 'video', receiptOpen: false },
    noteMutator: function (note) {
      const copy = JSON.parse(JSON.stringify(note))
      copy.snapshot = {
        bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T08:00:00.000Z',
        hash: 'sha256:' + 'a'.repeat(64), videoBackup: 'ok'
      }
      return copy
    },
    api: async (action, payload) => {
      if (action === 'get_snapshot' && payload && payload.section === 'video') {
        throw new Error('video playback must not request base64 through get_snapshot')
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  let html = await x.runtime.settle(x.root)
  const videoCalls = callsOf(x, 'get_snapshot').filter((call) => call.payload && call.payload.section === 'video')
  eq(videoCalls.length, 0, 'video bytes never travel through the JSON API')
  const video = x.runtime.elements().find((el) => el.tag === 'video')
  assert(video, 'real video element rendered')
  eq(video.props.controls, true, 'native controls on')
  eq(video.props.playsInline, true, 'inline playback')
  eq(video.props.preload, 'auto', 'lets the browser build a seekable buffer before the anchor seek')
  eq(video.props['data-local-backup'], 'true', 'marked as local backup')
  eq(
    String(video.props.src),
    '/zhiku/video?noteId=' + encodeURIComponent(x.fixtures.note.id) + '&v=' + encodeURIComponent('2026-10-01T08:00:00.000Z'),
    'same-origin Range URL pinned to the snapshot version'
  )
  includes(html, 'data-video-player="loading"', 'loading state shown until metadata arrives')
  assert(!String(video.props.src).startsWith('blob:'), 'no Blob URL is created')
  // The real browser fires loadedmetadata once headers/metadata are ready.
  video.props.onLoadedMetadata({ currentTarget: { duration: 400, currentTime: 0 } })
  html = await x.runtime.settle(x.root)
  includes(html, 'data-video-player="ready"', 'ready player state shown')
  excludes(html, x.D.pbiVideoNoPlayer, 'placeholder is not shown when a real backup player is ready')
  const readyVideo = x.runtime.elements().find((el) => el.tag === 'video')
  assert(readyVideo, 'video stays mounted after metadata')
  eq(Number(readyVideo.props.ref.current.currentTime), x.fixtures.note.anchors[0].start, 'the anchor start is applied once metadata is ready')
  // A media failure produces a clear reason instead of a permanent spinner.
  x.runtime.callHandler((el) => el.tag === 'video', 'onError', { currentTarget: { error: { code: 4 } } })
  html = await x.runtime.settle(x.root)
  includes(html, 'data-video-player="failed"', 'failed state shown')
  includes(html, 'data-video-error="MEDIA_ERR_4"', 'media error code recorded')
  includes(html, x.D.pbiVideoErrUnavailable, 'unavailable-file reason shown')
  includes(html, x.D.pbiVideoNoPlayer, 'fallback explanation still offered after failure')
})

await test('视频视图: 桌面 dsh-app 不走 base64，缓存/取流不可用时诚实失败', async () => {
  const x = await fresh({
    location: { protocol: 'dsh-app:', origin: 'dsh-app://app' },
    ui: { ...READ_VERIFIED, activeView: 'video', receiptOpen: false },
    noteMutator: function (note) {
      const copy = JSON.parse(JSON.stringify(note))
      copy.snapshot = { bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T08:00:00.000Z', videoBackup: 'ok' }
      return copy
    },
    api: async (action, payload) => {
      if (action === 'get_snapshot' && payload && payload.section === 'video') {
        throw new Error('desktop video playback must not use the JSON bridge')
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'get_snapshot').filter((c) => c.payload && c.payload.section === 'video').length, 0, 'no base64 video fetch')
  assert(!x.runtime.elements().some((el) => el.tag === 'video'), 'no direct custom-protocol video is mounted on desktop')
  includes(html, 'data-video-player="failed"', 'missing OPFS/fetch in this fake runtime ends in an explicit failure')
  includes(html, x.D.pbiVideoErrCache, 'cache failure reason is shown instead of a permanent spinner')
  includes(html, x.D.pbiVideoNoPlayer, 'fallback placeholder is still offered by the parent view')
})

await test('视频视图: 桌面 dsh-app 取到签名票后使用回环 Range 直连地址', async () => {
  const base = 'http://127.0.0.1:43188'
  const x = await fresh({
    location: { protocol: 'dsh-app:', origin: 'dsh-app://app' },
    transport: { streamBaseUrl: base },
    ui: { ...READ_VERIFIED, activeView: 'video', receiptOpen: false },
    noteMutator: function (note) {
      const copy = JSON.parse(JSON.stringify(note))
      copy.snapshot = { bvid: 'BV1cZWu6ZENJ', p: 1, capturedAt: '2026-10-01T08:00:00.000Z', videoBackup: 'ok' }
      return copy
    },
    api: async (action, payload) => {
      if (action === 'get_snapshot' && payload && payload.section === 'video') {
        throw new Error('desktop video playback must not use the JSON bridge')
      }
      if (action === 'video_ticket') {
        const query = 'noteId=' + encodeURIComponent(payload.noteId) +
          '&v=' + encodeURIComponent(payload.v) + '&e=123&s=' + 'a'.repeat(64)
        return { __handled: true, value: { path: '/zhiku/video-direct?' + query, origin: base, expiresAt: 123000 } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const html = await x.runtime.settle(x.root)
  const ticketCalls = callsOf(x, 'video_ticket')
  eq(ticketCalls.length, 1, 'desktop asks the same-origin API for one signed direct ticket')
  eq(callsOf(x, 'get_snapshot').filter((c) => c.payload && c.payload.section === 'video').length, 0, 'no base64 video fetch')
  const video = x.runtime.elements().find((el) => el.tag === 'video')
  assert(video, 'desktop video element rendered')
  const query = 'noteId=' + encodeURIComponent(x.fixtures.note.id) +
    '&v=' + encodeURIComponent('2026-10-01T08:00:00.000Z') + '&e=123&s=' + 'a'.repeat(64)
  eq(String(video.props.src), base + '/zhiku/video-direct?' + query, 'media src is the absolute loopback URL, not the dsh-app forwarder')
  includes(html, 'data-video-player="loading"', 'loading state before metadata')
  excludes(html, x.D.pbiVideoCaching, 'direct playback does not show the OPFS copy progress')
  video.props.onLoadedMetadata({ currentTarget: { duration: 400, currentTime: 0 } })
  const ready = await x.runtime.settle(x.root)
  includes(ready, 'data-video-player="ready"', 'ready after metadata')
})

await test('视频视图: 下一条会真正停在未绑定结论的原片锚点，且不会串用上一条结论', async () => {
  const x = await fresh({
    ui: { ...READ_VERIFIED, activeView: 'video', receiptOpen: false },
    noteMutator: function (note) {
      const copy = JSON.parse(JSON.stringify(note))
      copy.anchors.push({
        id: 'anchor_extra', start: 300, end: 304, quote: '额外原片摘录：出锅前再补一勺热油。',
        sourceLevel: 'original', kind: 'subtitle',
        evidence: { subtitle: '额外原片摘录：出锅前再补一勺热油。', danmaku: [], comments: [] }
      })
      return copy
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, '>1 / 4<', 'four anchors listed')
  await click(x, textButton(x.D.pbiVideoNext), 'next to 2')
  await click(x, textButton(x.D.pbiVideoNext), 'next to 3')
  html = await click(x, textButton(x.D.pbiVideoNext), 'next to standalone')
  includes(html, '>4 / 4<', 'standalone anchor is current')
  includes(html, '05:00', 'standalone anchor timecode shown')
  includes(html, '额外原片摘录', 'standalone anchor subtitle shown')
  const state = JSON.parse(x.runtime.storage.get(x.T.storageKey))
  assert(!state.activeClaimId, 'standalone anchor clears active claim')
  // 再下一条回到第一条并恢复对应结论。
  html = await click(x, textButton(x.D.pbiVideoNext), 'wrap to first')
  includes(html, '>1 / 4<', 'wrapped to first anchor')
  includes(html, '鸡腿肉比鸡胸更适合', 'claim 1 context restored')
})

await test('证据清单: 未选择时默认展示首条待核结论，切换结论后展示证据；时间码跳视频可用', async () => {
  const x = await fresh({ scenario: { receiptDefaultOpen: false }, ui: { ...READ_VERIFIED, activeView: 'evidence', activeClaimId: null, receiptOpen: false, receiptDefaultOpen: false } })
  let html = await x.runtime.settle(x.root)
  includes(html, 'bn-ev-picks', 'claim switch strip shown')
  includes(html, 'bn-ev-title', 'a default claim detail is rendered without an explicit selection')
  const picks = x.runtime.elements().filter((el) => el.tag === 'button' && (el.props.className || '').includes('bn-ev-pick'))
  eq(picks.length, 5, 'all five claims offered')
  html = await click(x, by('data-claim-pick', 'claim_2'), 'pick claim 2')
  includes(html, 'bn-ev-title', 'detail title rendered')
  includes(html, x.D.pbiQuoteClaim.replace('{no}', '02'), 'claim 2 selected')
  // 点证据行的时间码 -> 视频。
  const times = x.runtime.elements().filter((el) => el.tag === 'button' && (el.props.className || '').includes('bn-ev-gt'))
  assert(times.length > 0, 'timestamp buttons present')
  html = await click(x, classHas('bn-ev-gt'), 'evidence timestamp')
  includes(html, 'bn-vd-paper', 'opens video for anchor')
})

await test('网页存档: 数据就绪时三标签/引用/载入视频/回正文均可用', async () => {
  const x = await fresh({ webFails: 0, ui: { ...READ_VERIFIED, activeView: 'web', webTab: 'hot', receiptOpen: false } })
  let html = await x.runtime.settle(x.root)
  includes(html, '油炸的科学', 'snapshot title')
  includes(html, '复炸一次会更脆', 'hot comment listed')
  excludes(html, 'data-web-action="raw-view"', 'removed raw HTML view leaves no toggle')
  html = await click(x, by('data-wtab', 'dan'), 'danmaku tab')
  includes(html, '先复炸', 'danmaku items loaded')
  eq(find(x, by('data-wtab', 'dan')).props['aria-selected'], 'true', 'danmaku tab selected')
  // 引用弹幕
  html = await click(x, by('data-wq', '0'), 'quote danmaku')
  eq(x.quotes.length, 1, 'quote sent')
  eq(x.quotes[0].kind, 'danmaku', 'danmaku kind')
  includes(html, x.D.pbiQuoteDone, 'quote toast')
  // 从弹幕载入视频视图（±2s 窗口）
  html = await click(x, by('data-web-action', 'load-dan'), 'load snapshot into video')
  includes(html, 'bn-vd-paper', 'switched to video view')
  includes(html, 'bn-vd-snapcol', 'snapshot window column shown')
  eq(find(x, by('data-set-view', 'video')).props['aria-selected'], 'true', 'video tab selected')
  // 回到网页存档并回正文
  html = await click(x, by('data-set-view', 'web'), 'back to web')
  includes(html, 'bn-web-body', 'web paper again')
  eq(callsOf(x, 'get_snapshot').filter((c) => c.payload.section === 'html').length, 0, 'the removed raw view never requests snapshot HTML')
  html = await click(x, by('data-set-view', 'note'), 'web back to note')
  includes(html, 'bn-rd-paper', 'back to note')
})

await test('网页存档: 热评标签加载失败后点重试会重新请求并展示结果（包含真实错误）', async () => {
  const x = await fresh({ webFails: 1, ui: { ...READ_VERIFIED, activeView: 'web', webTab: 'hot', receiptOpen: false } })
  let html = await x.runtime.settle(x.root)
  includes(html, 'data-wtab-error="hot"', 'error block shown')
  includes(html, 'temporary failure', 'underlying error message visible')
  const before = callsOf(x, 'get_snapshot').length
  html = await click(x, by('data-web-action', 'retry-hot'), 'retry hot tab')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const after = callsOf(x, 'get_snapshot').length
  assert(after > before, 'retry issued a new get_snapshot request')
  includes(html, '复炸一次会更脆', 'recovered items rendered')
  excludes(html, 'data-wtab-error="hot"', 'error block cleared')
})

await test('网页存档: 重新抓取按钮调用 refresh_snapshot 并给出已发起提示；失败给错误 toast', async () => {
  let mode = 'ok'
  const x = await fresh({
    webFails: 0,
    ui: { ...READ_VERIFIED, activeView: 'web', webTab: 'hot', receiptOpen: false },
    api: async (action) => {
      if (action === 'refresh_snapshot') {
        if (mode === 'fail') return { __handled: true, value: { ok: false, code: 'CAPTURE_FAILED', message: '抓取服务不可用' } }
        return { __handled: true, value: { ok: true, status: 'ok' } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-web-action', 'refresh'), 'refresh snapshot')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiWebRefreshSent, 'refresh started toast')
  const refresh = callsOf(x, 'refresh_snapshot')
  eq(refresh.length, 1, 'one refresh call')
  assert(refresh[0].payload.noteId, 'note id passed')
  mode = 'fail'
  html = await click(x, by('data-web-action', 'refresh'), 'refresh snapshot failing')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const toastNode = toast(x)
  assert(toastNode && toastNode.props['data-kind'] === 'error', 'error toast shown')
  includes(html, '抓取服务不可用', 'failure message shown')
})

// ---------------------------------------------------------------------------
// C · 知识库、笔记库、模板、模板/日志/清理模态
// ---------------------------------------------------------------------------

await test('知识库: 收藏夹名可进入；接入新来源按钮展开三步说明；已归档行可展开并进入', async () => {
  const collections = [
    { id: 'fav_1', title: '餐饮', sourceId: 1001, count: 447, noteCount: 1, updatedAt: '2026-12-10T13:05:00.000Z' },
    { id: 'fav_2', title: '笔记软件', sourceId: 1002, count: 50, noteCount: 1, updatedAt: '2026-12-08T09:00:00.000Z' },
    { id: 'fav_arch', title: '旧藏', sourceId: 1009, archived: true, count: 2, noteCount: 1, updatedAt: '2026-10-01T09:00:00.000Z' }
  ]
  const x = await fresh({ ui: { page: 'kb' }, collections })
  let html = await x.runtime.settle(x.root)
  excludes(html, '旧藏', 'archived collection hidden until expanded')
  const reg = find(x, by('data-register', 'true'), 'add source')
  eq(reg.props['aria-expanded'], 'false', 'register starts closed')
  html = await click(x, by('data-register', 'true'), 'toggle register')
  eq(find(x, by('data-register', 'true')).props['aria-expanded'], 'true', 'register expanded')
  includes(html, x.D.kbStep1, 'step 1 shown')
  includes(html, x.D.kbStep3, 'step 3 shown')
  html = await click(x, by('data-kb-archived', 'bilibili'), 'expand archived')
  eq(find(x, by('data-kb-archived', 'bilibili')).props['aria-expanded'], 'true', 'archived expanded')
  includes(html, '旧藏', 'archived collection listed after expand')
  html = await click(x, (el) => el.tag === 'button' && el.props['data-collection'] === 'fav_arch', 'archived collection')
  includes(html, 'data-page="library"', 'archived collection opens library')
  includes(html, x.D.pbiLibCollectionOn.replace('{name}', '旧藏'), 'archived collection scoped')
  html = await click(x, by('data-crumb', 'kb'), 'kb via crumb')
  includes(html, 'data-page="kb"', 'back to kb')
})

await test('知识库: 可用来源行整行可点并进入未筛范围的笔记库；未接入占位不渲染', async () => {
  let x = await fresh({ ui: { page: 'kb' } })
  let html = await x.runtime.settle(x.root)
  const fallback = find(x, by('data-open-source', 'bilibili'), 'fallback source row')
  eq(fallback.tag, 'button', 'legacy single-source row is a native button')
  eq(fallback.props.type, 'button', 'source row does not submit')
  eq(fallback.props['aria-label'], '打开「B站笔记」的笔记库', 'fallback announces its destination')
  eq(fallback.props.title, fallback.props['aria-label'], 'fallback hover hint matches the announced action')
  const callsBefore = x.api.calls.length
  html = await click(x, by('data-open-source', 'bilibili'), 'open Bilibili library from fallback row')
  includes(html, 'data-page="library"', 'source row lands on the library page')
  includes(html, 'data-page="library"', 'library page replaces the source overview')
  includes(html, '辣子鸡：复炸', 'unfiltered library lists the first note')
  includes(html, '红油：香料下锅顺序的四种说法', 'unfiltered library lists the second note')
  excludes(html, 'data-lib-clear="true"', 'source navigation never keeps a favourite filter')
  excludes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'no favourite scope label after opening a source')
  const navigationCalls = x.api.calls.slice(callsBefore).map((call) => call.action)
  assert(navigationCalls.every((action) => /^(bootstrap|account_status|get_collection|get_watch_rules|get_template|list_templates|list_note_trash)$/.test(action)), 'opening the source only issues read calls, got: ' + navigationCalls.join(', '))

  const sources = [
    { id: 'bilibili', title: 'B站笔记', available: true, collections: [] },
    { id: 'xhs', title: '小红书笔记', available: false, collections: [] }
  ]
  x = await fresh({ ui: { page: 'kb', libraryCollectionId: 'fav_1' }, sources })
  html = await x.runtime.settle(x.root)
  includes(html, 'data-page="kb"', 'injected real source registry shows the knowledge-base overview')
  const links = x.runtime.elements().filter((el) => el.tag === 'button' && el.props['data-open-source'] !== undefined)
  eq(links.length, 1, 'only the available source renders a navigation button')
  eq(links[0].props['data-open-source'], 'bilibili', 'the live Bilibili source is the link')
  eq(links[0].props['aria-label'], '打开「B站笔记」的笔记库', 'grouped live source uses its visible registry title')
  excludes(html, 'data-source="xhs"', 'unavailable placeholder is not rendered as a row')
  excludes(html, '小红书笔记', 'unavailable placeholder title is not shown')
  html = await click(x, by('data-open-source', 'bilibili'), 'open Bilibili library from grouped row')
  includes(html, 'data-page="library"', 'grouped source row lands on the library page')
  excludes(html, 'data-lib-clear="true"', 'an earlier favourite scope is cleared by source navigation')
  excludes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'source navigation drops the restricted favourite label')
  includes(html, '红油：香料下锅顺序的四种说法', 'notes outside the old favourite are visible again')
})

await test('知识库: 待核/最近区域的标题和「打开」按钮都进入同一篇笔记', async () => {
  let x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-open-note-title', 'note_demo_lajizi'), 'pending title')
  includes(html, 'data-page="read"', 'title opens reader')
  x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  html = await click(x, by('data-open-note', 'note_demo_lajizi'), 'open button')
  includes(html, 'data-page="read"', 'open button opens reader')
})

await test('笔记库: 全部/待核/冲突筛选即时更新行与 aria-pressed；搜索入口打开命令面板', async () => {
  const x = await fresh({ ui: { page: 'library', libraryFilter: 'all' } })
  let html = await x.runtime.settle(x.root)
  includes(html, '辣子鸡：复炸', 'first note listed')
  includes(html, '红油：香料下锅顺序的四种说法', 'second note listed')
  eq(find(x, by('data-lib-filter', 'all')).props['aria-pressed'], 'true', 'all pressed')
  html = await click(x, by('data-lib-filter', 'wait'), 'filter pending')
  includes(html, '辣子鸡：复炸', 'pending note remains')
  excludes(html, '红油：香料下锅顺序的四种说法', 'note without pending hidden')
  eq(find(x, by('data-lib-filter', 'wait')).props['aria-pressed'], 'true', 'pending pressed')
  html = await click(x, by('data-lib-filter', 'conf'), 'filter conflict')
  includes(html, '辣子鸡：复炸', 'conflict note 1 listed')
  includes(html, '红油：香料下锅顺序的四种说法', 'conflict note 2 listed')
  eq(find(x, by('data-lib-filter', 'conf')).props['aria-pressed'], 'true', 'conflict pressed')
  html = await click(x, by('data-lib-filter', 'all'), 'filter all')
  assert(html.includes('辣子鸡：复炸') && html.includes('红油：香料下锅顺序的四种说法'), 'both restored')
  await click(x, by('data-lib-search', 'true'), 'library search')
  includes(await x.runtime.settle(x.root), 'bn-palette', 'library search opens palette')
})

await test('笔记库: 收藏夹范围可一键清除；缺失的收藏夹给出清除按钮并恢复全部', async () => {
  let x = await fresh({ ui: { page: 'library', libraryCollectionId: 'fav_1' } })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'scoped')
  html = await click(x, by('data-lib-clear', 'true'), 'clear collection')
  excludes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'scope cleared')
  includes(html, '红油：香料下锅顺序的四种说法', 'all notes visible')
  x = await fresh({
    ui: { page: 'library', libraryCollectionId: 'fav_1' },
    api: async (action, payload) => {
      if (action === 'get_collection' && payload.id === 'fav_1') return { __handled: true, value: null }
      return null
    }
  })
  html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiLibCollectionMissing, 'missing state shown')
  const buttons = x.runtime.elements().filter((el) => el.tag === 'button' && textOf(el.children).trim() === x.D.pbiLibClearCollection)
  assert(buttons.length >= 1, 'clear recovery button exists')
  html = await click(x, textButton(x.D.pbiLibClearCollection), 'clear missing collection')
  excludes(html, x.D.pbiLibCollectionMissing, 'missing state cleared')
  includes(html, '辣子鸡：复炸', 'library recovered')
})

await test('模板页: 套用按钮提交 noteId/templateId 并刷新笔记、提示名称；失败给出行内与 toast', async () => {
  let x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-tpl-apply', 'recipe'), 'apply recipe')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const call = callsOf(x, 'reapply_template').pop()
  assert(call, 'reapply_template called')
  eq(call.payload.templateId, 'recipe', 'template id')
  includes(html, x.D.pbiTplApplyDone.replace('{name}', x.D.tplRecipeName || '做法型'), 'success names template')
  const noteCalls = callsOf(x, 'get_note').length
  assert(noteCalls >= 2, 'active note reloaded after apply')
  eq(toast(x).props['data-kind'], 'ok', 'toast success')
  x = await fresh({
    ui: { page: 'templates' },
    api: async (action) => {
      if (action === 'reapply_template') {
        const error = new Error('NOTE_HAS_NO_CLAIMS')
        error.code = 'NOTE_HAS_NO_CLAIMS'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  html = await click(x, by('data-tpl-apply', 'recipe'), 'apply failing')
  includes(html, x.D.pbiTplApplyNoClaims, 'claim-specific inline error')
  eq(find(x, by('data-tpl-apply', 'recipe')).props.disabled, false, 'button re-enabled')
  eq(toast(x).props['data-kind'], 'error', 'error toast')
})

await test('模板页: 编辑打开当前模板；在正文中查看进入阅读；新建卡片打开空模板编辑器', async () => {
  let x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-tpl-edit', 'review'), 'edit review')
  includes(html, 'aria-modal="true"', 'editor modal')
  includes(html, x.D.pbiTplEditorTitle, 'editor')
  await click(x, classHas('bn-pg-close'), 'close editor')
  let x2 = await fresh({ ui: { page: 'templates' } })
  await x2.runtime.settle(x2.root)
  html = await click(x2, by('data-tpl-open', 'recipe'), 'view template in note')
  includes(html, 'data-page="read"', 'opened reader')
  let x3 = await fresh({ ui: { page: 'templates' } })
  await x3.runtime.settle(x3.root)
  html = await click(x3, by('data-tpl-new', 'true'), 'new template card')
  includes(html, 'bn-tpl-idinput', 'new id field')
})

await test('模板编辑器: 保存有效 JSON 调 save_template，带当前版本并更新后续 baseVersion', async () => {
  const x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-tpl-edit', 'recipe'), 'edit recipe')
  let html = await x.runtime.settle(x.root)
  let first = x.runtime.elements().find((el) => el.tag === 'textarea' && (el.props.className || '').includes('bn-tpl-editor'))
  assert(first, 'template textarea rendered')
  const parsed = JSON.parse(first.props.value)
  parsed.name = '做法型（修订）'
  html = await change(x, (el) => el.tag === 'textarea' && (el.props.className || '').includes('bn-tpl-editor'), JSON.stringify(parsed, null, 2), 'template json')
  html = await click(x, by('data-action', 'save-template'), 'save template')
  const calls = callsOf(x, 'save_template')
  eq(calls.length, 1, 'save called once')
  eq(calls[0].payload.id, 'recipe', 'id from editor')
  eq(calls[0].payload.template.name, '做法型（修订）', 'edited content sent')
  eq(calls[0].payload.baseVersion, 'sha256:one', 'first save carries loaded version')
  includes(html, x.D.pbiTplEditorSaved, 'inline saved status')
  includes(toastText(x), x.D.pbiTplEditorSaved, 'toast feedback')
  html = await click(x, by('data-action', 'save-template'), 'save again')
  eq(callsOf(x, 'save_template')[1].payload.baseVersion, 'sha256:new', 'second save uses returned version')
})

await test('模板编辑器: 非法 JSON/非法新 ID 不调用接口并给出明确行内错误', async () => {
  let x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-tpl-edit', 'recipe'), 'edit recipe')
  await x.runtime.settle(x.root)
  let html = await change(x, (el) => el.tag === 'textarea' && (el.props.className || '').includes('bn-tpl-editor'), '{', 'broken json')
  html = await click(x, by('data-action', 'save-template'), 'save broken')
  includes(html, x.D.pbiTplEditorInvalidJson, 'invalid JSON message')
  eq(callsOf(x, 'save_template').length, 0, 'no request sent')
  x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-top', 'new-template'), 'new template')
  await x.runtime.settle(x.root)
  await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-tpl-idinput'), '', 'empty id')
  html = await click(x, by('data-action', 'save-template'), 'save empty id')
  includes(html, x.D.pbiTplEditorIdInvalid, 'invalid id message')
  eq(callsOf(x, 'save_template').length, 0, 'no request for invalid id')
})

await test('模板编辑器: 新建 ID 会规范化并写入 template.id；保存成功展示 saved；冲突显示过期提示', async () => {
  let x = await fresh({ ui: { page: 'templates' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-top', 'new-template'), 'new template')
  await x.runtime.settle(x.root)
  let html = await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-tpl-idinput'), 'My-Recipe 01', 'new id')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && (el.props.className || '').includes('bn-tpl-idinput')).props.value, 'my-recipe01', 'id sanitised')
  html = await click(x, by('data-action', 'save-template'), 'save new')
  let call = callsOf(x, 'save_template').pop()
  assert(call, 'save called')
  eq(call.payload.id, 'my-recipe01', 'normalised id')
  eq(call.payload.template.id, 'my-recipe01', 'body id mirrors')
  eq(call.payload.baseVersion, undefined, 'new template has no baseVersion')
  includes(html, x.D.pbiTplEditorSaved, 'saved state')
  x = await fresh({
    ui: { page: 'templates' },
    api: async (action) => {
      if (action === 'save_template') {
        const error = new Error('stale')
        error.code = 'TEMPLATE_STALE'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, by('data-tpl-edit', 'recipe'), 'edit recipe')
  await x.runtime.settle(x.root)
  html = await click(x, by('data-action', 'save-template'), 'save stale')
  includes(html, x.D.pbiTplEditorStale, 'stale conflict message')
})

await test('模板页: 已落盘的自定义模板进入列表；保存新模板后自动重读并出现可编辑卡片', async () => {
  const saved = []
  const x = await fresh({
    ui: { page: 'templates' },
    api: async (action, payload) => {
      if (action === 'list_templates') return { __handled: true, value: { templates: saved.slice() } }
      if (action === 'save_template') {
        saved.push({ id: payload.id, name: payload.template.name || '自定义测试型', kind: payload.template.kind || '测试', when: payload.template.when || [], valid: true, builtin: false })
        return { __handled: true, value: { ok: true, id: payload.id, version: 'sha256:custom', file: 'templates/' + payload.id + '.json' } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 10))
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiTplCount.replace('{n}', '7'), 'only built-ins before any custom file')
  await click(x, by('data-top', 'new-template'), 'new template')
  await x.runtime.settle(x.root)
  await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-tpl-idinput'), 'live-check-test', 'custom id')
  await click(x, by('data-action', 'save-template'), 'save custom')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiTplCount.replace('{n}', '8'), 'header count includes the saved custom template')
  includes(html, 'data-custom-template="true"', 'custom card rendered')
  includes(html, 'data-template="live-check-test"', 'custom id used')
  includes(html, x.D.pbiTplCustomDesc, 'custom description shown')
  assert(x.runtime.elements().some((el) => el.tag === 'button' && el.props['data-tpl-edit'] === 'live-check-test'), 'saved custom template is editable')
  assert(x.runtime.elements().some((el) => el.tag === 'button' && el.props['data-tpl-apply'] === 'live-check-test'), 'saved custom template can be applied to current note')
})

await test('模板编辑器: 模板读取失败时只读并禁用保存，关闭按钮退出', async () => {
  const x = await fresh({
    ui: { page: 'templates' },
    api: async (action) => {
      if (action === 'get_template') {
        const error = new Error('读取失败')
        error.code = 'TEMPLATE_CORRUPT'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-tpl-edit', 'recipe'), 'edit failing')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiTplEditorUnavailable, 'unavailable note')
  eq(find(x, by('data-action', 'save-template')).props.disabled, true, 'save disabled')
  const area = x.runtime.elements().find((el) => el.tag === 'textarea' && (el.props.className || '').includes('bn-tpl-editor'))
  eq(area.props.readOnly, true, 'textarea readOnly')
  html = await click(x, classHas('bn-pg-close'), 'close unavailable editor')
  excludes(html, 'aria-modal="true"', 'modal gone')
})

await test('快照清理: 关闭按钮、取消按钮、遮罩与 Esc 都能退出而不删除', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await openSettings(x)
  let html = await click(x, by('data-setting', 'cleanup'), 'open cleanup')
  includes(html, 'bn-prune-modal', 'modal open')
  html = await click(x, classHas('bn-pg-close'), 'cleanup ×')
  excludes(html, 'bn-prune-modal', '× closes')
  await click(x, by('data-setting', 'cleanup'), 'reopen cleanup')
  html = await click(x, textButton(x.D.pbiJournalClose), 'cleanup cancel')
  excludes(html, 'bn-prune-modal', 'cancel closes')
  assert(!callsOf(x, 'prune_snapshots').some((c) => c.payload && c.payload.confirm === true), 'no deletion requested')
  await click(x, by('data-setting', 'cleanup'), 'reopen for Esc')
  const modal = x.runtime.elements().find((el) => el.tag === 'div' && (el.props.className || '').includes('bn-prune-modal'))
  assert(modal, 'prune modal node')
  const state = { prevented: false }
  x.runtime.callHandler((el) => el.tag === 'div' && (el.props.className || '').includes('bn-prune-modal'), 'onKeyDown', { key: 'Escape', stopPropagation: function () {}, preventDefault: function () { state.prevented = true }, __bnEscHandled: false })
  html = await x.runtime.settle(x.root)
  excludes(html, 'bn-prune-modal', 'Esc closes cleanup modal')
  assert(state.prevented, 'Esc was consumed')
})

await test('快照清理: 预览失败可用重试按钮恢复；确认成功提示删除数量并关闭、刷新数据', async () => {
  let attempts = 0
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'prune_snapshots' && !(payload && payload.confirm)) {
        attempts += 1
        if (attempts === 1) {
          const error = new Error('预览暂时失败')
          error.code = 'PRUNE_FAILED'
          throw error
        }
      }
      return null
    }
  })
  await openSettings(x)
  let html = await click(x, by('data-setting', 'cleanup'), 'open cleanup')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiSetSnapCleanupLoadFailed, 'load failure shown')
  includes(html, '预览暂时失败', 'underlying preview failure')
  includes(html, 'data-action="prune-retry"', 'retry button offered')
  html = await click(x, by('data-action', 'prune-retry'), 'retry preview')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(attempts, 2, 'retry requested preview again')
  includes(html, 'BV1cZWu6ZENJ', 'candidate listed')
  includes(html, '16 MB', 'candidate bytes shown')
  const bootBefore = callsOf(x, 'bootstrap').length
  const pruneDanger = find(x, by('data-action', 'prune-confirm'), 'prune confirm')
  includes(pruneDanger.props.className || '', 'bn-pg-btn--danger-solid', 'the final snapshot deletion uses the solid cinnabar danger button')
  html = await click(x, by('data-action', 'prune-confirm'), 'confirm prune')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  excludes(html, 'bn-prune-modal', 'success closes modal')
  includes(toastText(x), x.D.pbiSetSnapCleanupDone.replace('{n}', '1').replace('{size}', '16 MB'), 'success toast includes count and size')
  assert(callsOf(x, 'prune_snapshots').some((c) => c.payload && c.payload.confirm === true), 'confirm request sent')
  assert(callsOf(x, 'bootstrap').length > bootBefore, 'workbench reloads data after cleanup')
})

await test('快照清理: 确认失败时保留弹层并显示错误，按钮恢复可用', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'prune_snapshots' && payload && payload.confirm === true) {
        return { __handled: true, value: { ok: false, code: 'PRUNE_FAILED', message: '删除被拒绝' } }
      }
      return null
    }
  })
  await openSettings(x)
  await click(x, by('data-setting', 'cleanup'), 'open cleanup')
  await new Promise((resolve) => setTimeout(resolve, 10))
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-action', 'prune-confirm'), 'confirm prune failing')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, 'bn-prune-modal', 'modal stays open')
  includes(html, '删除被拒绝', 'failure detail')
  eq(find(x, by('data-action', 'prune-confirm')).props.disabled, false, 'confirm re-enabled')
  excludes(html, 'class="bn-toast"', 'no false success toast')
})

await test('写入日志: 授权有效时回滚直接提交，不带逐笔确认字段，成功提示并重新拉取日志', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    journal: {
      ok: true, total: 1,
      entries: [{ seq: 1, at: '2026-12-18T01:00:00.000Z', action: 'fav-add', object: { bvid: 'BV1x', folderId: '1001' }, outcome: 'OK', requestSent: true }],
      rollbackableBatches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }],
      batches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }]
    }
  })
  await openSettings(x)
  let html = await click(x, by('data-action', 'open-write-journal'), 'open journal')
  includes(html, 'BV1x', 'entry listed')
  const before = callsOf(x, 'get_account_journal').length
  html = await click(x, by('data-action', 'rollback-batch'), 'rollback batch')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const req = callsOf(x, 'rollback_account_batch').pop()
  assert(req, 'rollback request sent directly under the active write grant')
  eq(req.payload.batchId, 'batch_1', 'batch id')
  eq(req.payload.confirm, undefined, 'legacy per-batch confirmation literals are gone')
  eq(callsOf(x, 'rollback_account_batch').length, 1, 'one click sends exactly one rollback request')
  includes(html, x.D.pbiJournalRolledBack.replace('{id}', 'batch_1'), 'success message')
  includes(toastText(x), x.D.pbiJournalRolledBack.replace('{id}', 'batch_1'), 'success toast')
  assert(callsOf(x, 'get_account_journal').length > before, 'journal reloaded')
})

await test('写入日志: 账号工具就近入口可打开日志，默认写入门控关闭时仍可查看', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    journal: {
      ok: true, total: 1,
      entries: [{ seq: 1, at: '2026-12-18T01:00:00.000Z', action: 'favorite-add', object: { bvid: 'BV1entry', folderId: 'fav_1' }, outcome: 'OK', requestSent: true }],
      rollbackableBatches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }]
    }
  })
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  excludes(html, 'bn-j-modal', 'journal starts closed')
  includes(html, 'data-action="open-write-journal"', 'journal entry is rendered beside the write tools')
  html = await click(x, by('data-settings-toggle', 'account.write'), 'expand account write group')
  const entry = find(x, by('data-action', 'open-write-journal'), 'nearby journal entry')
  eq(textOf(entry.children).replace(/\s+/g, ' ').trim(), x.t('accountWriteJournal'), 'entry uses a plain-language label')
  assert(!entry.props.disabled, 'journal entry stays available while writes are gated off')
  includes(html, x.D.accountGateOff, 'write gate is still off by default')
  const before = callsOf(x, 'get_account_journal').length
  html = await click(x, by('data-action', 'open-write-journal'), 'open journal from account tools')
  includes(html, 'bn-j-modal', 'clicking the nearby entry opens the journal')
  assert(callsOf(x, 'get_account_journal').length > before, 'opening the journal requests its entries')
  includes(html, 'BV1entry', 'journal entry is listed')
})

await test('写入日志: 动作、结果、发送状态与批次摘要中文化，原始枚举只保留在数据属性', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    journal: {
      ok: true, total: 7,
      entries: [
        { seq: 7, at: '2026-12-21T09:18:00.000Z', action: 'favorite-add', object: { bvid: 'BV1zh' }, outcome: 'OK', requestSent: true, phase: 'done' },
        { seq: 6, at: '2026-12-21T09:17:00.000Z', action: 'favorite-move', object: { bvid: 'BV1zh' }, outcome: 'FAILED', requestSent: false, phase: 'done' },
        { seq: 5, at: '2026-12-21T09:16:00.000Z', action: 'folder-create', object: { folderId: 'folder_2' }, outcome: 'UNKNOWN', requestSent: 'unknown', phase: 'done' },
        { seq: 4, at: '2026-12-21T09:15:00.000Z', action: 'fav-remove', object: { bvid: 'BV1zh' }, outcome: 'PENDING', requestSent: false, phase: 'done' },
        { seq: 3, at: '2026-12-21T09:14:00.000Z', action: 'folder-rename', object: { folderId: 'folder_2' }, outcome: 'REFUSED', requestSent: true, phase: 'done' },
        { seq: 2, at: '2026-12-21T09:13:00.000Z', action: 'folder-delete', object: { folderId: 'folder_2' }, outcome: 'OK', requestSent: true, phase: 'done' },
        { seq: 1, at: '2026-12-21T09:12:00.000Z', action: 'batch-unknown', object: { folderId: 'folder_2' }, outcome: 'OK', requestSent: false, phase: 'intent' }
      ],
      rollbackableBatches: [
        { batchId: 'batch_a', kind: 'single', itemCount: 1, status: 'done' },
        { batchId: 'batch_b', kind: 'move', itemCount: 3, status: 'partial' },
        { batchId: 'batch_c', kind: 'organize', itemCount: 4, status: 'pending' },
        { batchId: 'batch_d', kind: 'rollback', itemCount: 2, status: 'failed' },
        { batchId: 'batch_x', kind: 'mystery', itemCount: 0, status: 'mystery' }
      ]
    }
  })
  await openSettings(x)
  let html = await click(x, by('data-action', 'open-write-journal'), 'open journal')
  const elements = x.runtime.elements()
  const modal = elements.find((el) => el.tag === 'div' && typeof el.props.className === 'string' && el.props.className.includes('bn-j-modal'))
  assert(modal, 'journal modal rendered')
  const visible = textOf(modal.children)
  const actions = [
    ['favorite-add', 'accountWriteFavorite'], ['favorite-move', 'pbiJournalActionMove'], ['fav-remove', 'pbiJournalActionRemove'],
    ['folder-create', 'accountWriteCreate'], ['folder-rename', 'accountWriteRenameTitle'], ['folder-delete', 'accountWriteDelete'], ['batch-unknown', 'pbiJournalActionOther']
  ]
  for (const [raw, key] of actions) {
    const marks = elements.filter((el) => el.props && el.props['data-j-action'] === raw)
    assert(marks.length > 0, 'action marker kept for diagnostics: ' + raw)
    for (const mark of marks) eq(textOf(mark.children).trim(), x.t(key), 'localized action ' + raw)
  }
  const outcomes = [['OK', 'accountWriteStatusOk'], ['FAILED', 'accountWriteStatusFailed'], ['UNKNOWN', 'pbiJournalUnknown'], ['PENDING', 'pbiJournalPending'], ['REFUSED', 'pbiJournalOutcomeOther']]
  for (const [raw, key] of outcomes) {
    const marks = elements.filter((el) => el.props && el.props['data-j-outcome'] === raw)
    assert(marks.length > 0, 'outcome marker kept for diagnostics: ' + raw)
    for (const mark of marks) eq(textOf(mark.children).trim(), x.t(key), 'localized outcome ' + raw)
  }
  const batchNodes = elements.filter((el) => el.props && el.props['data-j-kind'] !== undefined)
  eq(batchNodes.length, 5, 'all rollbackable batches rendered')
  const batchLabels = ['single', 'move', 'organize', 'rollback', 'mystery'].map((raw) => {
    const mark = batchNodes.find((el) => el.props['data-j-kind'] === raw)
    assert(mark, 'batch kind marker ' + raw)
    return textOf(mark.children).replace(/\s+/g, ' ').trim()
  })
  eq(batchLabels[0], x.t('pbiJournalKindSingle') + ' · 1 · ' + x.t('accountWriteStatusOk'), 'single done batch')
  eq(batchLabels[1], x.t('pbiJournalActionMove') + ' · 3 · ' + x.t('pbiJournalPartial'), 'partial move batch')
  eq(batchLabels[2], x.t('pbiJournalKindOrganize') + ' · 4 · ' + x.t('pbiJournalPending'), 'pending organize batch')
  eq(batchLabels[3], x.t('pbiJournalKindUndo') + ' · 2 · ' + x.t('accountWriteStatusFailed'), 'failed undo batch')
  eq(batchLabels[4], x.t('pbiJournalActionOther') + ' · 0 · ' + x.t('pbiJournalOutcomeOther'), 'unknown batch falls back honestly')
  for (const raw of ['favorite-add', 'favorite-move', 'fav-remove', 'folder-create', 'folder-rename', 'folder-delete', 'batch-unknown', 'OK', 'FAILED', 'UNKNOWN', 'PENDING', 'REFUSED', 'intent', 'done', 'single', 'organize', 'rollback', 'partial', 'pending']) excludes(visible, raw, 'raw protocol value not shown in copy')
  includes(visible, x.t('pbiJournalLead'), 'journal lead shown in plain language')
  includes(html, 'data-j-action="favorite-add"', 'raw action retained as data')
  eq(x.runtime.errors.length, 0, 'no runtime errors while localizing journal rows')
})


await test('写入日志: 结果未知时需要再次明确确认，取消与确认各有正确反馈', async () => {
  let mode = 'cancel'
  const x = await fresh({
    ui: { page: 'settings' },
    journal: {
      ok: true, total: 1,
      entries: [{ seq: 1, at: '2026-12-18T01:00:00.000Z', action: 'fav-add', object: { bvid: 'BV1x' }, outcome: 'OK', requestSent: 'unknown' }],
      rollbackableBatches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }],
      batches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }]
    },
    api: async (action, payload) => {
      if (action === 'rollback_account_batch') {
        if (!payload.confirmUnknown) {
          const error = new Error('结果未知')
          error.code = 'ROLLBACK_UNKNOWN_CONFIRM_REQUIRED'
          error.detail = { unknown: [{ action: 'fav-remove', bvid: 'BV1x' }] }
          throw error
        }
        return { __handled: true, value: { ok: true, batchId: payload.batchId, rolledBack: [] } }
      }
      return null
    }
  })
  await openSettings(x)
  await click(x, by('data-action', 'open-write-journal'), 'open journal')
  await click(x, by('data-action', 'rollback-batch'), 'arm')
  let html = await click(x, by('data-action', 'rollback-batch'), 'rollback unknown')
  includes(html, 'data-j-unknown-confirm="batch_1"', 'unknown confirm panel shown')
  includes(html, 'BV1x', 'unknown entry listed')
  const guard = x.runtime.elements().find((el) => el.props && el.props['data-j-unknown-confirm'] === 'batch_1')
  assert(guard, 'unknown confirmation carries its batch reference')
  const guardText = textOf(guard.children)
  includes(guardText, x.t('pbiJournalActionRemove'), 'high-risk action is named in Chinese in the confirmation')
  includes(guardText, 'BV1x', 'identifier remains available for the operator to check')
  excludes(guardText, 'fav-remove', 'raw action is not shown in the confirmation copy')
  html = await click(x, by('data-action', 'rollback-unknown-cancel'), 'cancel unknown')
  excludes(html, 'data-j-unknown-confirm', 'panel dismissed')
  // 再走一遍并确认。
  await click(x, by('data-action', 'rollback-batch'), 'arm again')
  await click(x, by('data-action', 'rollback-batch'), 'unknown again')
  const unknownDanger = find(x, by('data-action', 'rollback-unknown-confirm'), 'unknown confirm')
  includes(unknownDanger.props.className || '', 'bn-pg-btn--danger-solid', 'the final unknown-result rollback uses the solid cinnabar danger button')
  html = await click(x, by('data-action', 'rollback-unknown-confirm'), 'confirm unknown')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const last = callsOf(x, 'rollback_account_batch').pop()
  eq(last.payload.confirmUnknown, true, 'confirmUnknown sent')
  excludes(html, 'data-j-unknown-confirm', 'panel closed after success')
  includes(html, x.D.pbiJournalRolledBack.replace('{id}', 'batch_1'), 'success after explicit unknown confirm')
})

await test('写入日志: 回滚被拒时在弹层内显示含错误码的失败信息；关闭按钮生效', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    journal: {
      ok: true, total: 1,
      entries: [{ seq: 1, at: '2026-12-18T01:00:00.000Z', action: 'fav-add', object: { bvid: 'BV1x' }, outcome: 'OK', requestSent: true }],
      rollbackableBatches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }],
      batches: [{ batchId: 'batch_1', kind: 'single', itemCount: 1, status: 'done' }]
    },
    api: async (action) => {
      if (action === 'rollback_account_batch') {
        const error = new Error('已过期')
        error.code = 'ROLLBACK_STALE'
        throw error
      }
      return null
    }
  })
  await openSettings(x)
  let html = await click(x, by('data-action', 'open-write-journal'), 'open journal')
  await click(x, by('data-action', 'rollback-batch'), 'arm')
  html = await click(x, by('data-action', 'rollback-batch'), 'stale rollback')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiJournalRollbackFailed.replace('{code}', 'ROLLBACK_STALE'), 'failure with code')
  eq(find(x, by('data-action', 'rollback-batch')).props.disabled, false, 'retry available')
  html = await click(x, classHas('bn-pg-close'), 'close journal')
  excludes(html, 'bn-j-modal', 'journal closed')
})

// ---------------------------------------------------------------------------
// D · 管理来源与收藏夹（真实 project store）
// ---------------------------------------------------------------------------

async function openManager(x) {
  await click(x, by('data-top', 'manage-projects'), 'open project manager')
  return x.runtime.settle(x.root)
}

await test('管理面板: 顶部「新建」创建自定义来源、行立即出现并成为当前项目；× 可关闭', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  let html = await openManager(x)
  includes(html, 'bn-project-manager', 'manager visible')
  const before = x.projectStore.snapshot().projects.length
  html = await click(x, classHas('bn-project-open'), 'create project')
  const snap = x.projectStore.snapshot()
  eq(snap.projects.length, before + 1, 'one project created')
  includes(html, x.D.projectNewName, 'new row rendered')
  eq(snap.activeProject.kind, 'custom', 'new project activated')
  includes(html, 'data-project-group="collections"', 'collections grouped separately')
  html = await click(x, (el) => el.tag === 'button' && el.props['aria-label'] === x.D.close && (el.props.className || '').includes('bn-pane-act'), 'manager ×')
  excludes(html, 'bn-project-manager', 'manager closed')
})

await test('管理面板: 名称改名在 Enter/失焦提交并提示已保存；空名回退不写脏值', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  await openManager(x)
  await click(x, classHas('bn-project-open'), 'create custom project')
  const chooseLast = (el) => el.tag === 'input' && (el.props.className || '').includes('bn-project-name-input')
  const inputs = x.runtime.elements().filter(chooseLast)
  const target = inputs.find((el) => el.props.value === x.D.projectNewName)
  assert(target, 'custom project row input found')
  const exact = (el) => el.path === target.path
  x.runtime.callHandler(exact, 'onChange', { target: { value: '投放素材' } })
  let html = await x.runtime.settle(x.root)
  x.runtime.callHandler(exact, 'onKeyDown', { key: 'Enter', preventDefault: function () {} })
  html = await x.runtime.settle(x.root)
  const renamed = x.projectStore.snapshot().projects.find((p) => p.kind === 'custom')
  eq(renamed.name, '投放素材', 'store updated')
  includes(html, '投放素材', 'row reflects new name')
  includes(html, x.D.projectSaved, 'inline saved feedback')
  // 空名失焦：恢复到已保存值，不把空名写进 store。
  x.runtime.callHandler(exact, 'onChange', { target: { value: '   ' } })
  await x.runtime.settle(x.root)
  x.runtime.callHandler(exact, 'onBlur', {})
  html = await x.runtime.settle(x.root)
  const inputAfter = x.runtime.elements().find(exact)
  eq(inputAfter.props.value, '投放素材', 'empty draft reverted')
  eq(x.projectStore.snapshot().projects.find((p) => p.kind === 'custom').name, '投放素材', 'store still old name')
})

await test('管理面板: 改名按 Esc 撤销草稿且不让 Esc 关闭面板；脏值失焦不提交', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  await openManager(x)
  const pick = (el) => el.tag === 'input' && (el.props.className || '').includes('bn-project-name-input')
  // 选「B站笔记」来源那一行（首个非禁用名称输入）。
  const inputs = x.runtime.elements().filter((el) => pick(el) && !el.props.disabled)
  const target = inputs[0]
  const exact = (el) => el.path === target.path
  const original = target.props.value
  x.runtime.callHandler(exact, 'onChange', { target: { value: original + '改' } })
  await x.runtime.settle(x.root)
  let stopped = 0
  x.runtime.callHandler(exact, 'onKeyDown', { key: 'Escape', preventDefault: function () {}, stopPropagation: function () { stopped += 1 } })
  let html = await x.runtime.settle(x.root)
  eq(stopped, 1, 'dirty Escape stops propagation so dialog stays')
  eq(x.runtime.elements().find(exact).props.value, original, 'draft reverted')
  includes(html, 'bn-project-manager', 'manager stays open')
  eq(x.projectStore.snapshot().projects.find((p) => p.id === 'all').name, original, 'store unchanged')
  // 面板自身的 Escape 关闭
  const dialog = x.runtime.elements().find((el) => el.tag === 'div' && (el.props.className || '').includes('bn-project-manager'))
  x.runtime.callHandler((el) => el.tag === 'div' && (el.props.className || '').includes('bn-project-manager'), 'onKeyDown', { key: 'Escape', preventDefault: function () {}, stopPropagation: function () {} })
  html = await x.runtime.settle(x.root)
  excludes(html, 'bn-project-manager', 'Escape closes manager')
})

await test('管理面板: 上移/下移改变顺序并遵守首尾禁用；隐藏后按钮变为显示且可恢复', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  await openManager(x)
  const order0 = x.projectStore.snapshot().projects.map((p) => p.id)
  // 首个可下移的行
  const downs = x.runtime.elements().filter((el) => el.tag === 'button' && el.props.title === x.D.projectMoveDown && !el.props.disabled)
  assert(downs.length > 0, 'enabled move-down controls exist')
  await click(x, (el) => el.path === downs[0].path, 'move down')
  const order1 = x.projectStore.snapshot().projects.map((p) => p.id)
  assert(JSON.stringify(order0) !== JSON.stringify(order1), 'down changed order')
  const shifted = order0.filter((id) => order0.indexOf(id) !== order1.indexOf(id))
  eq(shifted.length, 2, 'adjacent swap changes two positions')
  const downId = shifted.find((id) => order1.indexOf(id) === order0.indexOf(id) + 1)
  const upId = shifted.find((id) => order1.indexOf(id) === order0.indexOf(id) - 1)
  assert(downId && upId, 'one moved later and its neighbour moved earlier')
  eq(order1.indexOf(downId), order0.indexOf(upId), 'swapped neighbours')
  const ups = x.runtime.elements().filter((el) => el.tag === 'button' && el.props.title === x.D.projectMoveUp && !el.props.disabled)
  assert(ups.length > 0, 'enabled move-up exists after move')
  await click(x, (el) => el.path === ups[ups.length - 1].path, 'move up')
  const order2 = x.projectStore.snapshot().projects.map((p) => p.id)
  assert(JSON.stringify(order2) !== JSON.stringify(order1), 'up changed order')
  const hides = x.runtime.elements().filter((el) => el.tag === 'button' && el.props.title === x.D.projectHide && !el.props.disabled)
  assert(hides.length > 0, 'visible project hide controls')
  // 找到第一行可隐藏项目并隐藏它
  await click(x, (el) => el.path === hides[0].path, 'hide project')
  assert(x.projectStore.snapshot().projects.some((p) => p.hidden === true), 'a project became hidden')
  const shows = x.runtime.elements().filter((el) => el.tag === 'button' && el.props.title === x.D.projectShow)
  assert(shows.length > 0, 'show action appears for hidden project')
  await click(x, (el) => el.path === shows[0].path, 'show project again')
  assert(x.projectStore.snapshot().projects.every((p) => !p.hidden), 'project visible again')
})

await test('管理面板: 项目超过 8 个显示筛选输入，实时计数/空态并保留列表', async () => {
  const x = await fresh({ ui: { page: 'kb' } })
  await x.runtime.settle(x.root)
  for (let i = 0; i < 4; i += 1) x.projectStore.createProject()
  await x.runtime.settle(x.root)
  let html = await openManager(x)
  const total = x.projectStore.snapshot().projects.length
  assert(total > 8, 'fixture now exceeds filter threshold: ' + total)
  includes(html, 'bn-project-filter-input', 'filter shown')
  html = await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-project-filter-input'), x.D.projectNewName, 'project filter')
  includes(html, x.D.projectFilterCount + ' 4/' + total, 'match count for four custom projects')
  const visibleInputs = x.runtime.elements().filter((el) => el.tag === 'input' && (el.props.className || '').includes('bn-project-name-input') && !el.props.disabled)
  eq(visibleInputs.length, 4, 'four matching rows rendered')
  html = await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-project-filter-input'), '不存在项目', 'project filter no match')
  includes(html, x.D.projectFilterEmpty, 'empty filter state')
  excludes(html, 'bn-project-manager-row', 'no rows while filter excludes all')
  html = await change(x, (el) => el.tag === 'input' && (el.props.className || '').includes('bn-project-filter-input'), '', 'project filter clear')
  includes(html, 'data-project-group="sources"', 'sources restored')
  includes(html, 'data-project-group="collections"', 'collections restored')
})

// ---------------------------------------------------------------------------
// E · 设置：阅读/快照开关、数据位置、写入许可
// ---------------------------------------------------------------------------

await test('设置: 默认展开证据卡开关先写后端再翻转、toast 与本地 UI 同步；失败不假保存', async () => {
  let x = await fresh({ ui: { page: 'settings' } })
  let html = await x.runtime.settle(x.root)
  eq(find(x, by('data-setting', 'receiptDefaultOpen')).props['aria-checked'], 'true', 'default on')
  html = await click(x, by('data-setting', 'receiptDefaultOpen'), 'toggle receipt')
  const call = callsOf(x, 'set_settings').pop()
  eq(call.payload.receiptDefaultOpen, false, 'request payload')
  eq(find(x, by('data-setting', 'receiptDefaultOpen')).props['aria-checked'], 'false', 'switch off')
  includes(toastText(x), x.D.pbiSetSaved, 'toast saved')
  includes(x.runtime.storage.get(x.T.storageKey), '"receiptDefaultOpen":false', 'preference persisted')
  eq(find(x, by('data-setting', 'chatDefaultOpen')).props['aria-checked'], 'true', 'chat toggle untouched')
  html = await click(x, by('data-setting', 'chatDefaultOpen'), 'toggle chat')
  eq(callsOf(x, 'set_settings').pop().payload.chatDefaultOpen, false, 'chat payload')
  eq(find(x, by('data-setting', 'chatDefaultOpen')).props['aria-checked'], 'false', 'chat switch off')
  x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'set_settings') return { __handled: true, value: { ok: false, error: { code: 'SETTINGS_FAILED', message: '写入被拒绝' } } }
      return null
    }
  })
  await x.runtime.settle(x.root)
  html = await click(x, by('data-setting', 'receiptDefaultOpen'), 'toggle receipt rejected')
  eq(find(x, by('data-setting', 'receiptDefaultOpen')).props['aria-checked'], 'true', 'stays on')
  eq(toast(x).props['data-kind'], 'error', 'error toast')
  includes(toastText(x), '写入被拒绝', 'failure message')
})

await test('设置: 快照 HTML/低清备份开关调用 set_settings，成功同步状态，失败保留原值', async () => {
  let x = await fresh({ ui: { page: 'settings' } })
  let html = await x.runtime.settle(x.root)
  eq(find(x, by('data-setting', 'enabled')).props['aria-checked'], 'true', 'snapshot html default on')
  html = await click(x, by('data-setting', 'enabled'), 'toggle snapshot html')
  let call = callsOf(x, 'set_settings').pop()
  eq(call.payload.snapshot.enabled, false, 'snapshot.enabled payload')
  eq(find(x, by('data-setting', 'enabled')).props['aria-checked'], 'false', 'state flipped from response')
  includes(toastText(x), x.D.pbiSetSaved, 'saved toast')
  html = await click(x, by('data-setting', 'videoBackup'), 'toggle video backup')
  call = callsOf(x, 'set_settings').pop()
  eq(call.payload.snapshot.videoBackup, false, 'videoBackup payload')
  eq(find(x, by('data-setting', 'videoBackup')).props['aria-checked'], 'false', 'video switch off')
  x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'set_settings') return { __handled: true, value: { ok: false, error: { code: 'SETTINGS_FAILED', message: '快照设置写入被拒绝' } } }
      return null
    }
  })
  await x.runtime.settle(x.root)
  html = await click(x, by('data-setting', 'enabled'), 'snapshot rejected')
  eq(find(x, by('data-setting', 'enabled')).props['aria-checked'], 'true', 'stays on after rejection')
  eq(toast(x).props['data-kind'], 'error', 'error toast')
  includes(toastText(x), '快照设置写入被拒绝', 'failure message')
})

await test('设置: 管理模板进入模板页；查看日志/清理按钮打开各自弹层', async () => {
  let x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  let html = await click(x, by('data-setting', 'templates'), 'manage templates')
  includes(html, 'data-page="templates"', 'templates page')
  x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  let html2 = await click(x, by('data-settings-toggle', 'account.write'), 'expand account write')
  html2 = await click(x, by('data-action', 'open-write-journal'), 'journal button')
  includes(html2, 'bn-j-modal', 'journal modal')
  await click(x, classHas('bn-pg-close'), 'close journal')
  await click(x, by('data-settings-toggle', 'snapshot'), 'expand snapshot')
  html2 = await click(x, by('data-setting', 'cleanup'), 'cleanup button')
  includes(html2, 'bn-prune-modal', 'cleanup modal')
})

await test('数据位置: 修改父路径与名称并保存，成功提示且发送正确 payload', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  const texts = () => x.runtime.elements().filter((el) => el.tag === 'input' && el.props.type === 'text' && el.path.includes('/WorkspaceLocationSettings/'))
  eq(texts().length, 2, 'two workspace inputs')
  eq(texts()[1].props.value, 'B站笔记', 'name prefilled from workspace title')
  await change(x, (el) => el.path === texts()[0].path, 'D:\\zhiku-data', 'workspace parent')
  await change(x, (el) => el.path === texts()[1].path, '我的知库', 'workspace name')
  const html = await click(x, textButton(x.D.settingsWorkspaceSave), 'save workspace')
  const call = callsOf(x, 'update_workspace_location').pop()
  assert(call, 'update action sent')
  eq(call.payload.path, 'D:\\zhiku-data', 'path payload')
  eq(call.payload.name, '我的知库', 'name payload')
  includes(html, x.D.settingsWorkspaceSaved, 'success notice')
})

await test('数据位置: 空父路径/空名称在前端拒绝并显示对应必填提示，不发请求', async () => {
  let x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  let texts = () => x.runtime.elements().filter((el) => el.tag === 'input' && el.props.type === 'text' && el.path.includes('/WorkspaceLocationSettings/'))
  await change(x, (el) => el.path === texts()[0].path, '   ', 'empty parent')
  let html = await click(x, textButton(x.D.settingsWorkspaceSave), 'save empty parent')
  includes(html, x.D.settingsWorkspacePathRequired, 'path required')
  eq(callsOf(x, 'update_workspace_location').length, 0, 'no request for empty path')
  await change(x, (el) => el.path === texts()[0].path, 'D:\\zhiku-data', 'parent again')
  await change(x, (el) => el.path === texts()[1].path, '', 'empty name')
  html = await click(x, textButton(x.D.settingsWorkspaceSave), 'save empty name')
  includes(html, x.D.settingsWorkspaceNameRequired, 'name required')
  eq(callsOf(x, 'update_workspace_location').length, 0, 'no request for empty name')
})

await test('数据位置: 保存被后端拒绝时显示原因，不显示已保存', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'update_workspace_location') {
        const error = new Error('目标目录已存在，迁移被拒绝')
        error.code = 'WORKSPACE_EXISTS'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  const html = await click(x, textButton(x.D.settingsWorkspaceSave), 'save workspace rejected')
  includes(html, '目标目录已存在，迁移被拒绝', 'backend reason')
  excludes(html, x.D.settingsWorkspaceSaved, 'no saved claim')
})

await test('写入许可: 切换普通开关调用 set_gate、更新 aria-checked 与状态提示；失败不改开关', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-settings-toggle', 'snapshot'), 'expand snapshot for downloads gate')
  const label = x.D.settingsDownloads
  eq(find(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label).props['aria-checked'], 'true', 'downloads initially on')
  let html = await click(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label, 'toggle downloads')
  eq(callsOf(x, 'set_gate').pop().payload.gate, 'allowDownloads', 'gate name')
  eq(callsOf(x, 'set_gate').pop().payload.value, false, 'new value')
  eq(find(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label).props['aria-checked'], 'false', 'switch updated')
  includes(html, x.D.settingsSaved, 'saved status')
  const y = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'set_gate') {
        const error = new Error('写入许可保存失败')
        error.code = 'GATE_PERSIST_FAILED'
        throw error
      }
      return null
    }
  })
  await y.runtime.settle(y.root)
  await click(y, by('data-settings-toggle', 'snapshot'), 'expand snapshot in failing instance')
  html = await click(y, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label, 'toggle downloads failing')
  eq(find(y, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label).props['aria-checked'], 'true', 'unchanged after failure')
  includes(html, '写入许可保存失败', 'failure reason')
  excludes(html, y.D.settingsSaved, 'no success status')
})

await test('写入许可: 点一次开启只弹一次确认；确认前不发任何写请求，确认一次立即生效并显示已开启', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  const sw = (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsAccountWrites
  let html = await click(x, sw, 'open account gate confirmation')
  includes(html, x.D.grantConfirmTitle, 'single confirmation panel shown')
  includes(html, x.D.grantConfirmRisk, 'confirmation explains the risks')
  includes(html, x.D.grantScopeSummary, 'confirmation lists the full authoritative scope')
  includes(html, '13 个动作', 'scope names the thirteen authoritative actions')
  const confirmEl = x.runtime.elements().find((el) => el.props && el.props['data-write-grant'] === 'confirm')
  assert(confirmEl, 'confirmation panel element exists')
  const confirmText = textOf(confirmEl.children).replace(/\s+/g, ' ')
  includes(confirmText, '演***（mid 100***01）', 'confirmation names the bound account in masked form')
  assert(!confirmText.includes('演示用户'), 'the confirmation itself does not expose the full account name')
  includes(confirmText, x.D.grantConfirmLifecycle, 'confirmation explains persistence and revocation')
  eq(callsOf(x, 'enable_write_grant').length, 0, 'opening the confirmation sends nothing')
  eq(callsOf(x, 'begin_write_grant').length, 0, 'no internal first-step call is exposed')
  eq(callsOf(x, 'confirm_write_grant').length, 0, 'no second confirmation exists')
  eq(callsOf(x, 'set_gate').length, 0, 'account-write authorization never uses the old set_gate switch')
  html = await click(x, textButton(x.D.cancel), 'cancel gate confirmation')
  excludes(html, x.D.grantConfirmTitle, 'confirmation panel closed')
  eq(callsOf(x, 'enable_write_grant').length, 0, 'cancel sends nothing')
  eq(find(x, sw).props['aria-checked'], 'false', 'switch unchanged')
  await click(x, sw, 'reopen the only confirmation')
  html = await click(x, by('data-action', 'enable-write-grant'), 'confirm once to enable')
  const calls = callsOf(x, 'enable_write_grant')
  eq(calls.length, 1, 'exactly one backend call enables the grant')
  eq(typeof calls[0].payload.requestId, 'string', 'the single call carries a request id for idempotency')
  eq(callsOf(x, 'begin_write_grant').length, 0, 'the UI never calls the legacy first step')
  eq(callsOf(x, 'confirm_write_grant').length, 0, 'the UI never asks for a second confirmation')
  eq(callsOf(x, 'set_gate').length, 0, 'no legacy set_gate call was made')
  eq(find(x, sw).props['aria-checked'], 'true', 'the switch is on immediately after the one confirmation')
  includes(html, x.D.grantActiveTitle, 'active grant status rendered as On')
  includes(html, x.D.grantActiveMessage, 'success feedback names the activated grant')
  excludes(html, x.D.grantConfirmTitle, 'the confirmation panel closes after activation')
  excludes(html, x.D.grantConfirmAction, 'no second confirmation control is rendered')
  eq(callsOf(x, 'enable_write_grant').length, 1, 'showing the active state sends no extra request')
  const revoke = await click(x, by('data-action', 'revoke-write-grant'), 'revoke grant')
  eq(callsOf(x, 'revoke_write_grant').length, 1, 'revoke calls the backend first')
  eq(find(x, sw).props['aria-checked'], 'false', 'revoke turns the switch off')
  includes(revoke, x.D.grantRevokedMessage, 'revocation is confirmed')
  includes(revoke, x.D.grantReasonUserRevoked, 'the off state names the concrete reason')
})

await test('写入许可: 切换其他 gate 不清空数据位置表单与当前路径，保存不被打断', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  const texts = () => x.runtime.elements().filter((el) => el.tag === 'input' && el.props.type === 'text' && el.path.includes('/WorkspaceLocationSettings/'))
  await change(x, (el) => el.path === texts()[0].path, 'E:\\我的库里', 'edited parent before gate')
  await change(x, (el) => el.path === texts()[1].path, '新名字', 'edited name before gate')
  const html = await click(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsDownloads, 'toggle gate while editing workspace')
  eq(texts()[0].props.value, 'E:\\我的库里', 'unsaved parent preserved')
  eq(texts()[1].props.value, '新名字', 'unsaved name preserved')
  const code = /<code>([^<]+)<\/code>/.exec(html)
  assert(code && code[1].includes('plugin-data'), 'current workspace path still shown')
})

await test('写入许可: 单次确认授权后，同一页账号区的「授权未开启」提示立即消失；撤销后恢复并说明原因', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  let html = await x.runtime.settle(x.root)
  await click(x, by('data-settings-toggle', 'account.write'), 'expand account write group')
  includes(html, x.D.accountGateOff, 'initially warns authorization is off')
  const sw = (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsAccountWrites
  await click(x, sw, 'open the single confirmation')
  includes(html, x.D.accountGateOff, 'still blocked before the user confirms')
  html = await click(x, by('data-action', 'enable-write-grant'), 'confirm once and activate')
  excludes(html, x.D.accountGateOff, 'account tools no longer warn after the active grant is published')
  includes(html, x.D.grantActiveTitle, 'active state shown on the same page')
  html = await click(x, by('data-action', 'revoke-write-grant'), 'revoke account write grant')
  includes(html, x.D.accountGateOff, 'warning returns after revoking the grant')
  includes(html, x.D.grantReasonUserRevoked, 'the reason for being off is explicit')
})

await test('写入许可: 账号区的「去开启」直达真实开关并展开账号写入组，不代替确认或启用', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  const section = (id) => x.runtime.elements().find((el) => el.tag === 'section' && el.props['data-settings-section'] === id)
  const go = find(x, by('data-action', 'open-write-gate'), 'go to write permission')
  eq(textOf(go.children).replace(/\s+/g, ' ').trim(), x.D.accountGateGo, 'shortcut uses the plain-language action label')
  eq(section('account').props['data-open'], 'true', 'Account block starts open')
  eq(section('account.write').props['data-open'], 'false', 'Account write group starts folded')
  eq(callsOf(x, 'set_gate').length, 0, 'no gate request before following the shortcut')
  let html = await click(x, by('data-action', 'open-write-gate'), 'follow shortcut to write permission')
  eq(section('account').props['data-open'], 'true', 'shortcut keeps Account block open')
  eq(section('account.write').props['data-open'], 'true', 'shortcut opens the Account write group')
  eq(find(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsAccountWrites).props['aria-checked'], 'false', 'destination switch is real and still off')
  eq(callsOf(x, 'set_gate').length, 0, 'navigation alone never flips the gate')
  excludes(html, x.D.grantConfirmTitle, 'shortcut does not skip the confirmation step')
  includes(html, x.D.accountGateOff, 'account tools still explain that writes are off')
  html = await click(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsAccountWrites, 'open confirmation at the destination')
  includes(html, x.D.grantConfirmTitle, 'operator still has to read the single real confirmation')
  eq(callsOf(x, 'enable_write_grant').length, 0, 'opening the confirmation alone still sends nothing')
  await click(x, textButton(x.D.cancel), 'cancel confirmation at destination')
  eq(find(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsAccountWrites).props['aria-checked'], 'false', 'cancel leaves writes off')
  eq(callsOf(x, 'set_gate').length, 0, 'cancel sends no gate change')
  eq(x.runtime.errors.length, 0, 'no runtime errors while following the shortcut')
})

// ---------------------------------------------------------------------------
// F · 收藏夹定时轮询
// ---------------------------------------------------------------------------

function watchFixture(overrides = {}) {
  return {
    rules: {
      enabled: true,
      intervalMinutes: 30,
      maxPerRun: 2,
      folders: { '1001': { autoNote: true }, '1002': { autoNote: false }, '1003': { autoNote: true } },
      ...(overrides.rules || {})
    },
    status: {
      nextRunAt: '2026-12-19T01:00:00.000Z',
      lastRunAt: '2026-12-18T01:00:00.000Z',
      lastCycle: { noted: 1, skipped: 0, failed: 0 },
      running: false,
      folders: {},
      ...(overrides.status || {})
    },
    folders: [
      { sourceId: '1001', title: '餐饮', entries: 447, noted: 1 },
      { sourceId: '1002', title: '笔记软件', entries: 50, noted: 0 },
      { sourceId: '1003', title: 'NAS 相关', entries: 1, noted: 0 }
    ],
    ...(overrides.top || {})
  }
}

const watchCheckbox = (x, title) => (el) => el.tag === 'input' && el.props.type === 'checkbox' && el.props['aria-label'] === x.D.watchColFolder + ' · ' + title

await test('轮询设置: 读取后回填间隔分钟/收藏夹勾选/上限；无旧模式或时段字段，未预览时运行禁用', async () => {
  const x = await fresh({ ui: { page: 'settings' }, watch: watchFixture() })
  let html = await x.runtime.settle(x.root)
  includes(html, 'data-state="ready"', 'watch ready')
  eq(x.runtime.elements().filter((el) => el.tag === 'input' && el.props.type === 'checkbox' && (el.props['aria-label'] || '').startsWith(x.D.watchColFolder)).length, 3, 'three folder checkboxes')
  eq(x.runtime.elements().find(watchCheckbox(x, '餐饮')).props.checked, true, '餐饮 autoNote on')
  eq(x.runtime.elements().find(watchCheckbox(x, '笔记软件')).props.checked, false, '笔记软件 autoNote off')
  eq(x.runtime.elements().filter((el) => el.tag === 'select' && el.path.indexOf('/WatchSettings/') >= 0).length, 0, 'old scope and cadence selects are gone')
  eq(x.runtime.elements().filter((el) => el.tag === 'input' && el.path.indexOf('/WatchSettings/') >= 0 && ['checkbox', 'number'].indexOf(el.props.type) < 0).length, 0, 'old daily time and hourly fields are gone')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel).props.value, '30', 'interval prefilled in minutes')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchMaxPerRun).props.value, '2', 'cap prefilled')
  eq(find(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.watchEnabled).props['aria-checked'], 'true', 'positive interval shows enabled')
  eq(x.runtime.elements().filter(textButton(x.D.watchPreview)).length, 0, 'the separate preview button is merged into save')
  eq(find(x, textButton(x.D.watchSave)).props.disabled, false, 'saving rules is available on clean state')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, true, 'run waits for preview')
})

await test('轮询设置: 勾选立即自动保存；数值修改标脏并禁用运行；保存发送仅 intervalMinutes,maxPerRun,folders 并手动预览', async () => {
  const x = await fresh({ ui: { page: 'settings' }, watch: watchFixture() })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.watchPreviewEmpty, 'pre-preview hint')
  x.runtime.callHandler(watchCheckbox(x, '餐饮'), 'onChange', { target: { checked: false } })
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_watch_rules').length, 1, 'unticking a folder auto-saves immediately')
  eq(callsOf(x, 'set_watch_rules')[0].payload.patch.folders['1001'].autoNote, false, 'the auto-save patch carries the unticked folder')
  eq(callsOf(x, 'set_watch_rules')[0].payload.patch.folders['1002'].autoNote, false, 'the existing opt-out is kept in the saved map')
  eq(callsOf(x, 'set_watch_rules')[0].payload.patch.folders['1003'].autoNote, true, 'the ticked folder stays ticked')
  excludes(html, x.D.watchDirty, 'an auto-saved tick map is not an unsaved draft')
  includes(html, x.D.watchSelectionSaved, 'the auto-save acknowledgement is visible')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, true, 'run still waits for a preview')
  const watchSwitch = (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.watchEnabled
  await click(x, watchSwitch, 'toggle interval draft off')
  eq(find(x, watchSwitch).props['aria-checked'], 'false', 'draft switch off when interval becomes zero')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel).props.value, '0', 'switch off writes zero minutes')
  await click(x, watchSwitch, 'toggle interval draft on')
  eq(find(x, watchSwitch).props['aria-checked'], 'true', 'draft switch on restores a positive interval')
  eq(callsOf(x, 'set_watch_rules').length, 1, 'numeric draft edits do not auto-save; only the tick change did')
  await change(x, (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel, '6', 'interval minutes')
  await change(x, (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel, '5000', 'over-limit interval')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel).props.value, '4320', 'interval clamps at the upper bound')
  await change(x, (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel, '45', 'interval minutes again')
  await change(x, (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchMaxPerRun, '120', 'over-limit cap')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchMaxPerRun).props.value, '99', 'cap clamps at 99 notes')
  await change(x, (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchMaxPerRun, '4', 'max per run')
  html = await x.runtime.settle(x.root)
  includes(html, x.D.watchDirty, 'still dirty')
  html = await click(x, textButton(x.D.watchSave), 'save watch rules')
  eq(callsOf(x, 'set_watch_rules').length, 2, 'saving the numeric draft posts one additional full patch')
  const call = callsOf(x, 'set_watch_rules').pop()
  assert(call, 'set_watch_rules sent')
  assert(call.payload.patch.mode === undefined && call.payload.patch.schedule === undefined && call.payload.patch.enabled === undefined, 'legacy mode/schedule/enabled fields are not sent')
  eq(call.payload.patch.intervalMinutes, 45, 'interval minutes sent')
  eq(call.payload.patch.maxPerRun, 4, 'cap sent')
  eq(call.payload.patch.folders['1001'].autoNote, false, 'folder unselected')
  eq(call.payload.patch.folders['1002'].autoNote, false, 'folder not selected')
  eq(call.payload.patch.folders['1003'].autoNote, true, 'folder selected')
  includes(html, x.D.watchSaved, 'saved notice')
  excludes(html, x.D.watchDirty, 'dirty cleared after save')
  eq(callsOf(x, 'preview_watch').length, 1, 'saving rules refreshed the preview once')
  eq(callsOf(x, 'preview_watch')[0].payload.manual, true, 'manual preview explicitly bypasses scheduled folder ticks')
  includes(html, x.D.watchPreviewTotal, 'the refreshed preview is visible')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, false, 'the refreshed preview unlocks run')
})

await test('轮询设置: 勾选立即保存并同步插件侧边栏；未勾选文件夹隐藏，切页回来仍保持', async () => {
  const base = watchFixture()
  const rows = [
    { id: 'fav_1', sourceId: '1', title: '餐饮', selected: true },
    { id: 'fav_2', sourceId: '2', title: '笔记软件', selected: false },
    { id: 'fav_3', sourceId: '3', title: 'NAS 相关', selected: true }
  ]
  const watch = Object.assign({}, base, {
    rules: Object.assign({}, base.rules, { folders: { '1': { autoNote: true }, '2': { autoNote: false }, '3': { autoNote: true } } }),
    folders: [
      { sourceId: '1', title: '餐饮', entries: 447, noted: 1 },
      { sourceId: '2', title: '笔记软件', entries: 50, noted: 0 },
      { sourceId: '3', title: 'NAS 相关', entries: 1, noted: 0 }
    ],
    selection: {
      complete: true, saved: true,
      folders: rows,
      selected: rows.filter((row) => row.selected),
      unselected: rows.filter((row) => !row.selected),
      selectedCount: 2, unselectedCount: 1
    }
  })
  const x = await fresh({ ui: { page: 'settings' }, watch, injectWatch: true })
  await x.runtime.settle(x.root)
  const sideText = () => {
    const aside = x.runtime.elements().find((el) => el.path.includes('/SidebarNav') && el.tag === 'aside' && String(el.props.className).indexOf('bn-side') === 0)
    return aside ? textOf(aside.children).replace(/\s+/g, ' ') : ''
  }
  includes(sideText(), '餐饮', 'ticked folder appears in the plugin sidebar')
  includes(sideText(), 'NAS 相关', 'other ticked folder appears in the plugin sidebar')
  excludes(sideText(), '笔记软件', 'unticked folder is hidden from the plugin sidebar')
  x.runtime.callHandler(watchCheckbox(x, '餐饮'), 'onChange', { target: { checked: false } })
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 10))
  let html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_watch_rules').length, 1, 'unticking immediately sends one save')
  eq(callsOf(x, 'set_watch_rules')[0].payload.patch.folders['1'].autoNote, false, 'the tick save carries the unticked sourceId')
  includes(html, x.D.watchSelectionSaved, 'the save acknowledgement is visible')
  includes(sideText(), 'NAS 相关', 'still-selected folder remains in the sidebar')
  excludes(sideText(), '餐饮', 'newly unticked folder is immediately removed from the plugin sidebar')
  excludes(sideText(), '笔记软件', 'already unticked folder stays hidden')
  eq(x.state.watch.rules.folders['1'].autoNote, false, 'the backend-backed watch state now holds the unticked folder')
  eq(x.state.watch.selection.folders.find((row) => row.sourceId === '1').selected, false, 'the backend selection snapshot is updated for Agents')
  // Leave settings for another page and come back: the persisted ticks survive.
  await click(x, by('data-nav', 'kb'), 'leave settings')
  html = await click(x, by('data-nav', 'settings'), 'return to settings')
  await new Promise((resolve) => setTimeout(resolve, 10))
  await x.runtime.settle(x.root)
  eq(x.runtime.elements().find(watchCheckbox(x, '餐饮')).props.checked, false, 'unticked folder is still unticked after returning')
  eq(x.runtime.elements().find(watchCheckbox(x, '笔记软件')).props.checked, false, 'existing opt-out is still unticked')
  eq(x.runtime.elements().find(watchCheckbox(x, 'NAS 相关')).props.checked, true, 'ticked folder stays ticked after returning')
  includes(sideText(), 'NAS 相关', 'sidebar still shows the only remaining selected folder')
  excludes(sideText(), '餐饮', 'sidebar stays filtered after returning')
})


await test('轮询设置: 间隔 0 保存为关闭自动轮询，仍可手动立即运行；重开默认 30 分钟', async () => {
  const x = await fresh({ ui: { page: 'settings' }, watch: watchFixture() })
  let html = await x.runtime.settle(x.root)
  const intervalInput = (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchIntervalLabel
  const watchSwitch = (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.watchEnabled
  html = await change(x, intervalInput, '0', 'interval zero')
  eq(find(x, watchSwitch, 'watch switch after zero').props['aria-checked'], 'false', 'zero minutes turns automatic scheduling off')
  excludes(html, x.D.watchSavedOff, 'saved-off notice only appears after a confirmed save')
  html = await click(x, textButton(x.D.watchSave), 'save interval zero')
  eq(callsOf(x, 'set_watch_rules').pop().payload.patch.intervalMinutes, 0, 'zero is sent as intervalMinutes 0')
  includes(html, x.D.watchSavedOff, 'saved notice says automatic scheduling is off')
  includes(html, x.D.watchPreviewTotal, 'manual preview still runs when scheduled polling is off')
  eq(find(x, textButton(x.D.watchRun), 'watch run after zero save').props.disabled, false, 'manual immediate run remains available and preview-unlocked')
  html = await click(x, watchSwitch, 'turn scheduled polling back on')
  eq(x.runtime.elements().find(intervalInput).props.value, '30', 'turning it back on defaults to 30 minutes')
  eq(find(x, watchSwitch, 'watch switch after re-enable').props['aria-checked'], 'true', 'positive restored interval reflects on the switch')
})

await test('轮询设置: 预览成功后显示统计并解锁运行；未保存修改后失效', async () => {
  const x = await fresh({ ui: { page: 'settings' }, watch: watchFixture() })
  let html = await x.runtime.settle(x.root)
  eq(find(x, textButton(x.D.watchRun)).props.disabled, true, 'run locked before preview')
  html = await click(x, textButton(x.D.watchSave), 'save rules and preview')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'preview_watch').length, 1, 'preview called')
  includes(html, x.D.watchPreviewDone, 'preview notice')
  excludes(html, x.D.watchPreviewEmpty, 'preview result replaces placeholder')
  includes(html, '餐饮', 'per-folder preview line')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, false, 'run unlocked')
  // 修改任意字段后预览失效
  html = await change(x, (el) => el.tag === 'input' && el.props['aria-label'] === x.D.watchMaxPerRun, '3', 'edit after preview')
  includes(html, x.D.watchDirty, 'dirty again')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, true, 'stale preview locks run again')
})

await test('轮询设置: 预览失败显示错误原因并保持运行禁用', async () => {
  let previewAttempts = 0
  const x = await fresh({
    ui: { page: 'settings' },
    watch: watchFixture(),
    api: async (action) => {
      if (action === 'preview_watch') {
        previewAttempts += 1
        const error = new Error('预览请求失败，请稍后重试')
        error.code = 'NETWORK'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  const html = await click(x, textButton(x.D.watchSave), 'save rules then preview failing')
  await new Promise((resolve) => setTimeout(resolve, 10))
  await x.runtime.settle(x.root)
  eq(previewAttempts, 1, 'one attempt')
  includes(html || await x.runtime.settle(x.root), x.D.errorNetwork, 'network guidance in inline notice')
  includes(html || await x.runtime.settle(x.root), x.D.watchSavedPreviewFailed.split('{text}')[0], 'the rules are reported saved while the preview failure is named')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, true, 'a failed preview keeps run disabled')
})

await test('轮询设置: 运行需二次确认；取消不发请求；确认后调用 run_watch_now、显示结果并消耗预览', async () => {
  const x = await fresh({ ui: { page: 'settings' }, watch: watchFixture() })
  let html = await x.runtime.settle(x.root)
  await click(x, textButton(x.D.watchSave), 'save rules and preview')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await click(x, textButton(x.D.watchRun), 'arm run')
  includes(html, x.D.watchRunConfirmTitle, 'confirmation shown')
  eq(callsOf(x, 'run_watch_now').length, 0, 'first click arms only')
  html = await click(x, textButton(x.D.cancel), 'cancel run confirm')
  excludes(html, x.D.watchRunConfirmTitle, 'confirm dismissed')
  eq(callsOf(x, 'run_watch_now').length, 0, 'cancel sends nothing')
  await click(x, textButton(x.D.watchRun), 'arm run again')
  html = await click(x, textButton(x.D.watchRunConfirmAction), 'confirm run')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const call = callsOf(x, 'run_watch_now').pop()
  assert(call, 'run_watch_now sent')
  eq(call.payload.dryRun, false, 'explicit real run')
  includes(html, x.D.watchRunDone, 'done notice')
  includes(html, 'bn-watch-result', 'result block rendered')
  includes(html, 'data-outcome="ok"', 'ok outcome attribute')
  includes(html, '演示笔记', 'noted title listed')
  excludes(html, x.D.watchRunConfirmTitle, 'confirm eaten')
  eq(find(x, textButton(x.D.watchRun)).props.disabled, true, 'preview consumed')
})

await test('轮询设置: 停止/部分完成的结果绝不显示绿色本轮已完成', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    watch: watchFixture(),
    runResult: { ok: true, status: 'stopped', stoppedBy: 'RATE_LIMITED', noted: [], skipped: [], failed: [], warnings: [] }
  })
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.watchSave), 'save rules and preview')
  await new Promise((resolve) => setTimeout(resolve, 10))
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.watchRun), 'arm')
  let html = await click(x, textButton(x.D.watchRunConfirmAction), 'confirm stopped run')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.watchRunStopped, 'stopped notice')
  excludes(html, x.D.watchRunDone, 'no success claim')
  includes(html, 'data-outcome="stopped"', 'stopped attribute')
  includes(html, x.D.watchStoppedRate, 'rate-limit explanation')
})

await test('轮询设置: 保存失败保留脏状态并显示原因；成功提示不出现', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    watch: watchFixture(),
    api: async (action) => {
      if (action === 'set_watch_rules') {
        const error = new Error('规则写入失败')
        error.code = 'WATCH_SAVE_FAILED'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.watchEnabled, 'edit watch')
  let html = await click(x, textButton(x.D.watchSave), 'save failing')
  includes(html, '规则写入失败', 'failure shown inline')
  includes(html, x.D.watchDirty, 'dirty remains')
  excludes(html, x.D.watchSaved, 'no saved claim')
  eq(toast(x), undefined, 'watch settings uses inline status, not unrelated toast')
})

await test('轮询设置: 不可用时展示说明与重试；重试成功后恢复完整表单', async () => {
  let attempts = 0
  const x = await fresh({
    ui: { page: 'settings' },
    watch: watchFixture(),
    api: async (action) => {
      if (action === 'get_watch_rules') {
        attempts += 1
        if (attempts === 1) {
          const error = new Error('unavailable')
          error.code = 'WATCH_UNAVAILABLE'
          throw error
        }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.watchUnavailable, 'unavailable explanation')
  const retry = find(x, textButton(x.D.watchReload), 'watch reload')
  assert(!retry.props.disabled, 'reload enabled')
  html = await click(x, textButton(x.D.watchReload), 'watch reload')
  eq(attempts, 2, 'reload retried request')
  includes(html, 'data-state="ready"', 'ready after retry')
  excludes(html, x.D.watchUnavailable, 'unavailable gone')
})

// ---------------------------------------------------------------------------
// G · B站账号：登录、Cookie、同步、重复检查、整理写入与实时反馈
// ---------------------------------------------------------------------------

const accountSwitch = (x, label) => (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === label
const loginTab = (x, label) => (el) => el.tag === 'button' && el.props.role === 'tab' && textOf(el.children).replace(/\s+/g, ' ').trim() === label

async function enableAccountWrites(x) {
  const before = callsOf(x, 'enable_write_grant').length
  const sw = (el) => el.tag === 'button' && el.props.role === 'switch' && el.props['aria-label'] === x.D.settingsAccountWrites
  await click(x, sw, 'turn on account writes (opens the single confirmation)')
  await click(x, by('data-action', 'enable-write-grant'), 'confirm once and activate grant')
  eq(callsOf(x, 'enable_write_grant').length, before + 1, 'one enable_write_grant call activates the grant')
  eq(callsOf(x, 'begin_write_grant').length, 0, 'no legacy begin_write_grant call')
  eq(callsOf(x, 'confirm_write_grant').length, 0, 'no legacy confirm_write_grant call')
  return x.runtime.settle(x.root)
}

async function prepareOrganizePlan(x) {
  await click(x, textButton(x.D.accountAudit), 'audit duplicates')
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.accountPreview), 'preview organize')
  return x.runtime.settle(x.root)
}

await test('账号: 已登录时显示账号名与检查/切换按钮；检查登录状态会重新请求并给出完成提示', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.accountSignedInAs, 'signed in label')
  includes(html, '演示用户', 'account name')
  const before = callsOf(x, 'account_status').length
  html = await click(x, textButton(x.D.accountCheckStatus), 'check status')
  assert(callsOf(x, 'account_status').length > before, 'status refreshed from backend')
  includes(html, x.D.accountStatusAuthenticated.replace('{account}', '演***（mid 100***01）'), 'completion feedback names the masked signed-in identity')
  const notice = x.runtime.elements().find((el) => el.tag === 'p' && (el.props.className || '').includes('bn-account-notice'))
  assert(notice && notice.props['data-kind'] === 'ok', 'success notice kind')
  assert(!textOf(notice.children).includes('演示用户'), 'the completion notice does not echo the full account name')
})

await test('账号: 检查登录状态失败时不冒充已退出、不显示成功，保留登录态并提示网络原因', async () => {
  let calls = 0
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'account_status') {
        calls += 1
        if (calls > 2) {
          const error = new Error('offline')
          error.code = 'NETWORK'
          throw error
        }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.accountSignedInAs, 'starts signed in')
  html = await click(x, textButton(x.D.accountCheckStatus), 'check status offline')
  includes(html, x.D.accountSignedInAs, 'still shown as previous signed-in session')
  includes(html, x.D.errorNetwork, 'network reason shown')
  excludes(html, x.D.accountStatusAuthenticated.replace('{account}', '演***（mid 100***01）'), 'no success feedback')
  includes(html, '无法确认登录状态：', 'explicitly cannot confirm the login state')
  includes(html, x.D.errorNetwork, 'the notice carries the concrete network reason')
})

await test('账号: 切换账号打开二维码登录，展示二维码与等待态；刷新二维码重新请求；取消关闭并停止轮询', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  let html = await click(x, textButton(x.D.accountSwitch), 'switch account')
  includes(html, x.D.accountLoginQrAlt, 'qr image labelled')
  includes(html, x.D.accountLoginQrWaiting, 'waiting copy')
  eq(callsOf(x, 'login_qr').length, 1, 'qr requested')
  const before = callsOf(x, 'login_qr').length
  html = await click(x, textButton(x.D.accountLoginQrRefresh), 'refresh qr')
  eq(callsOf(x, 'login_qr').length, before + 1, 'refresh requested new qr')
  includes(html, x.D.accountLoginQrWaiting, 'still waiting')
  html = await click(x, textButton(x.D.cancel), 'cancel login')
  excludes(html, x.D.accountLoginQrWaiting, 'login panel closed')
  includes(html, x.D.accountSwitch, 'signed-in entry restored')
})

await test('账号: 登录标签可切到 Cookie 导入，也允许点账号密码看到不支持说明并返回扫码/Cookie', async () => {
  const x = await fresh({ ui: { page: 'settings' }, account: { authenticated: false, auth: { authenticated: false } } })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.accountLoginHint, 'signed-out hint')
  html = await click(x, textButton(x.D.accountLogin), 'open login')
  includes(html, x.D.accountLoginQrWaiting, 'qr panel default')
  html = await click(x, loginTab(x, x.D.accountLoginPassword), 'password tab')
  includes(html, x.D.accountLoginUnsupported, 'unsupported explanation')
  eq(find(x, loginTab(x, x.D.accountLoginPassword)).props['aria-selected'], 'true', 'password tab selected')
  html = await click(x, textButton(x.D.accountLoginUseCookie), 'use cookie from unsupported')
  assert(x.runtime.elements().some((el) => el.tag === 'input' && el.props.type === 'password'), 'cookie input shown')
  html = await click(x, loginTab(x, x.D.accountLoginQr), 'back to qr tab')
  includes(html, x.D.accountLoginQrWaiting, 'qr shown again')
  html = await click(x, textButton(x.D.cancel), 'cancel signed-out login')
  includes(html, x.D.accountLoginHint, 'back to signed-out entry')
})

await test('账号: Cookie 密码框输入后保存按钮启用，保存去空白、清空输入并提示已保存到凭据服务', async () => {
  const x = await fresh({ ui: { page: 'settings' }, account: { authenticated: false, auth: { authenticated: false } } })
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.accountLogin), 'open login')
  await click(x, textButton(x.D.accountLoginUseCookie), 'cookie tab')
  let html = await x.runtime.settle(x.root)
  const save = find(x, textButton(x.D.accountCookieSave), 'save cookie')
  eq(save.props.disabled, true, 'save initially disabled')
  html = await change(x, (el) => el.tag === 'input' && el.props.type === 'password', '  SESSDATA=abc; bili_jct=xyz  ', 'cookie value')
  eq(find(x, textButton(x.D.accountCookieSave)).props.disabled, false, 'enabled with value')
  html = await click(x, textButton(x.D.accountCookieSave), 'save cookie')
  const call = callsOf(x, 'set_bili_cookie').pop()
  assert(call, 'set_bili_cookie sent')
  eq(call.payload.cookie, 'SESSDATA=abc; bili_jct=xyz', 'trimmed cookie')
  includes(html, x.D.accountCookieSaved, 'saved notice')
  includes(html, x.D.accountSignedInAs, 'login panel closed and the refreshed signed-in identity shown')
  eq(x.runtime.elements().filter((el) => el.tag === 'input' && el.props.type === 'password').length, 0, 'secret input unmounted after successful save')
  excludes(html, 'bili_jct=xyz', 'secret never echoed into markup')
  excludes(html, 'SESSDATA=abc', 'cookie never echoed into markup')
})

await test('账号: Cookie 保存被拒时保留输入并显示后端原因，不显示已保存', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    account: { authenticated: false, auth: { authenticated: false } },
    api: async (action) => {
      if (action === 'set_bili_cookie') {
        const error = new Error('宿主凭据服务不可用')
        error.code = 'CREDENTIAL_STORE_UNAVAILABLE'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.accountLogin), 'open login')
  await click(x, textButton(x.D.accountLoginUseCookie), 'cookie tab')
  await change(x, (el) => el.tag === 'input' && el.props.type === 'password', 'SESSDATA=abc', 'cookie')
  const html = await click(x, textButton(x.D.accountCookieSave), 'save cookie rejected')
  includes(html, '宿主凭据服务不可用', 'failure reason')
  excludes(html, x.D.accountCookieSaved, 'no saved claim')
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props.type === 'password').props.value, 'SESSDATA=abc', 'draft retained')
})

await test('账号: 清除 Cookie 需二次确认；取消不请求，确认后调用 clear_bili_cookie 并提示已清除', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.accountSwitch), 'switch account')
  await click(x, textButton(x.D.accountLoginUseCookie), 'cookie tab')
  let html = await click(x, textButton(x.D.accountCookieClear), 'arm clear cookie')
  includes(html, x.D.accountCookieClearConfirm, 'clear confirmation shown')
  eq(callsOf(x, 'clear_bili_cookie').length, 0, 'not cleared before confirm')
  html = await click(x, textButton(x.D.cancel), 'cancel clear cookie')
  excludes(html, x.D.accountCookieClearConfirm, 'confirmation dismissed')
  eq(callsOf(x, 'clear_bili_cookie').length, 0, 'cancel sends nothing')
  await click(x, textButton(x.D.accountCookieClear), 'arm clear cookie again')
  html = await click(x, textButton(x.D.accountCookieClearAction), 'confirm clear cookie')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'clear_bili_cookie').length, 1, 'clear requested once')
  includes(html, x.D.accountCookieCleared, 'cleared notice')
  excludes(html, x.D.accountCookieClearAction, 'confirm panel gone')
})

await test('账号: 清除 Cookie 被宿主拒绝时明确提示未确认清除，不宣称已清除', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'clear_bili_cookie') {
        const error = new Error('still configured')
        error.code = 'COOKIE_STILL_CONFIGURED'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.accountSwitch), 'switch')
  await click(x, textButton(x.D.accountLoginUseCookie), 'cookie')
  await click(x, textButton(x.D.accountCookieClear), 'arm')
  let html = await click(x, textButton(x.D.accountCookieClearAction), 'confirm clear rejected')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.accountCookieNotCleared, 'not-cleared message')
  excludes(html, x.D.accountCookieCleared, 'no cleared claim')
})

await test('账号: 同步收藏夹显示同步中/完成反馈，刷新账号区并让整个知库来源立即看到新收藏夹', async () => {
  let added = false
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload, state) => {
      if (action === 'sync_favorites' && !added) {
        added = true
        state.collections = state.collections.concat([{ id: 'fav_new', title: '新同步收藏', sourceId: 1010, count: 9, noteCount: 0, updatedAt: '2026-12-18T02:00:00.000Z' }])
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  const bootBefore = callsOf(x, 'bootstrap').length
  let html = await click(x, textButton(x.D.accountSync), 'sync favorites')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'sync_favorites').length, 1, 'sync requested')
  includes(html, x.D.accountSyncDone, 'success notice')
  includes(html, x.D.accountFolders + ' 4', 'account collections refreshed')
  includes(html, '新同步收藏', 'new collection visible in sidebar without reload')
  assert(callsOf(x, 'bootstrap').length > bootBefore, 'workbench data reloaded after sync')
  await click(x, by('data-nav', 'kb'), 'navigate kb')
  html = await x.runtime.settle(x.root)
  includes(html, '新同步收藏', 'new collection present on knowledge base page')
})

await test('账号: 重复检查成功列出重复视频并提示未改账号；无重复时给出明确空态', async () => {
  let x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  excludes(x.runtime.elements().map((el) => el.props.className || '').join(' '), 'bn-account-target', 'organize controls hidden before the audit')
  let html = await click(x, textButton(x.D.accountAudit), 'audit')
  eq(callsOf(x, 'favorite_duplicates').length, 1, 'audit called')
  includes(html, '重复的视频', 'duplicate video title shown')
  includes(html, '重复收藏 1', 'count shown')
  includes(html, x.D.accountAuditDone, 'done notice')
  x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'favorite_duplicates') return { __handled: true, value: { duplicates: [] } }
      return null
    }
  })
  await x.runtime.settle(x.root)
  html = await click(x, textButton(x.D.accountAudit), 'audit empty')
  includes(html, x.D.accountNoDuplicatesChecked, 'no duplicate state after a completed audit')
  includes(html, x.D.accountAuditDone, 'done notice still shown')
  excludes(html, x.D.accountStepTargetTitle, 'no keep target step when there are no duplicates')
  excludes(html, x.D.accountStepApplyTitle, 'no preview step when there are no duplicates')
})

await test('账号整理: 两步授权后同页解锁；检查→预览→直接执行全链路，核对无逐笔确认的 payload、成功提示与清理旧计划', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.accountGateOff, 'starts gate-off hint')
  html = await enableAccountWrites(x)
  excludes(html, x.D.accountGateOff, 'gate hint removed after active grant')
  html = await prepareOrganizePlan(x)
  const preview = callsOf(x, 'organize_favorites').filter((c) => c.payload && c.payload.dryRun === true).pop()
  assert(preview, 'preview called')
  eq(preview.payload.keep, '1001', 'default keep target')
  eq(preview.payload.policy, 'keep-one', 'policy')
  includes(html, 'plan_abcdef1', 'plan id shown (12-char display prefix)')
  includes(html, x.D.accountPlanReady, 'plan ready copy')
  const applyBtn = find(x, textButton(x.D.accountApply), 'apply organize')
  eq(applyBtn.props.disabled, false, 'apply unlocked with grant+plan')
  eq(callsOf(x, 'organize_favorites').filter((c) => c.payload && c.payload.dryRun === false).length, 0, 'preview alone sends no write')
  const bootBefore = callsOf(x, 'bootstrap').length
  html = await click(x, textButton(x.D.accountApply), 'apply organize under grant')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  const apply = callsOf(x, 'organize_favorites').filter((c) => c.payload && c.payload.dryRun === false).pop()
  assert(apply, 'one apply click sends the write directly under the active grant')
  eq(callsOf(x, 'organize_favorites').filter((c) => c.payload && c.payload.dryRun === false).length, 1, 'exactly one write request')
  eq(apply.payload.planId, 'plan_abcdef1234567890', 'preview plan id used')
  eq(apply.payload.keep, '1001', 'keep target')
  eq(apply.payload.confirm, undefined, 'no legacy per-write confirm flags are sent')
  includes(html, x.D.accountOrganizeDone, 'done notice')
  excludes(html, x.D.accountOrganizeFailed, 'no failure copy')
  excludes(html, x.D.accountPlanMissing, 'successful apply does not leave stale missing-plan warning')
  excludes(html, 'bn-account-plan', 'consumed plan summary removed')
  eq(find(x, textButton(x.D.accountApply)).props.disabled, true, 'apply needs a fresh preview')
  assert(callsOf(x, 'bootstrap').length > bootBefore, 'data refreshed in parent after apply')
})

await test('账号整理: 计划过期时清空旧计划并提示重新预览；传输失败保留计划可重试', async () => {
  let mode = 'stale'
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'organize_favorites' && payload && payload.dryRun === false) {
        if (mode === 'stale') {
          const error = new Error('plan stale')
          error.code = 'PLAN_STALE'
          error.detail = { code: 'PLAN_STALE', requestSent: false }
          throw error
        }
        const error = new Error('offline')
        error.code = 'NETWORK'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await enableAccountWrites(x)
  let html = await prepareOrganizePlan(x)
  html = await click(x, textButton(x.D.accountApply), 'stale apply')
  includes(html, x.D.accountPlanStale, 'stale specific message')
  excludes(html, 'bn-account-plan', 'stale plan removed')
  eq(find(x, textButton(x.D.accountApply)).props.disabled, true, 'apply disabled after stale')
  html = await prepareOrganizePlan(x)
  mode = 'network'
  html = await click(x, textButton(x.D.accountApply), 'network fail apply')
  includes(html, x.D.errorNetwork, 'network reason')
  includes(html, 'bn-account-plan', 'plan kept after transport failure')
  includes(html, 'plan_abcdef1', 'plan id kept')
  eq(find(x, textButton(x.D.accountApply)).props.disabled, false, 'apply can be retried with same plan')
})

await test('账号整理: 预览接口拒绝时给出原因并保持执行禁用', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'organize_favorites' && payload && payload.dryRun === true) {
        const error = new Error('读取账号收藏夹失败')
        error.code = 'BILI_UNAVAILABLE'
        throw error
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await enableAccountWrites(x)
  await click(x, textButton(x.D.accountAudit), 'audit')
  await x.runtime.settle(x.root)
  const html = await click(x, textButton(x.D.accountPreview), 'preview failing')
  includes(html, '读取账号收藏夹失败', 'failure reason')
  excludes(html, 'bn-account-plan', 'no plan shown')
  eq(find(x, textButton(x.D.accountApply)).props.disabled, true, 'apply disabled')
})

await test('账号: 扫码轮询返回 done 后提示登录成功、关闭登录面板并刷新状态，轮询自动停止', async () => {
  let polls = 0
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'login_qr_poll') {
        polls += 1
        return { __handled: true, value: { state: 'done' } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, textButton(x.D.accountSwitch), 'switch account')
  await new Promise((resolve) => setTimeout(resolve, 2150))
  const html = await x.runtime.settle(x.root)
  assert(polls >= 1, 'polled at least once')
  includes(html, x.D.accountLoginDone, 'login success notice')
  excludes(html, x.D.accountLoginQrWaiting, 'login panel closed')
  const settledPolls = polls
  await new Promise((resolve) => setTimeout(resolve, 2100))
  eq(polls, settledPolls, 'polling stops after done')
})

await test('账号: Cookie 登录成功后账号区变为已登录，侧栏底部账号按钮同步更新', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    account: { authenticated: false, auth: { authenticated: false }, collections: [] },
    api: async (action, payload, state) => {
      if (action === 'set_bili_cookie') {
        state.account.authenticated = true
  state.account.auth = { authenticated: true, uname: '演示小号', mid: 10002 }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  eq(find(x, (el) => el.tag === 'button' && el.props['data-account'] !== undefined).props['data-account'], 'out', 'starts signed out')
  await click(x, textButton(x.D.accountLogin), 'open sign in')
  await click(x, textButton(x.D.accountLoginUseCookie), 'cookie tab')
  await change(x, (el) => el.tag === 'input' && el.props.type === 'password', 'SESSDATA=new', 'new cookie')
  html = await click(x, textButton(x.D.accountCookieSave), 'save new cookie')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(find(x, (el) => el.tag === 'button' && el.props['data-account'] !== undefined).props['data-account'], 'in', 'sidebar account updated to signed in')
  includes(html, '演示小号', 'sidebar shows the new account name')
  includes(html, x.D.accountCookieSaved, 'success notice')
})

await test('账号: 清除 Cookie 后账号区回到登录入口，侧栏账号按钮同步变为未登录', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload, state) => {
      if (action === 'clear_bili_cookie') {
        state.account.authenticated = false
        state.account.auth = { authenticated: false }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  eq(find(x, (el) => el.tag === 'button' && el.props['data-account'] !== undefined).props['data-account'], 'in', 'starts signed in')
  await click(x, textButton(x.D.accountSwitch), 'switch account')
  await click(x, textButton(x.D.accountLoginUseCookie), 'cookie tab')
  await click(x, textButton(x.D.accountCookieClear), 'arm clear')
  html = await click(x, textButton(x.D.accountCookieClearAction), 'confirm clear')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(find(x, (el) => el.tag === 'button' && el.props['data-account'] !== undefined).props['data-account'], 'out', 'sidebar account updated to signed out')
  includes(html, x.D.accountCookieCleared, 'cleared notice')
  // 退出登录后登录面板随授权一起关闭，账号区回到未登录入口；需要重新登录时再打开。
  includes(html, x.D.accountLoginHint, 'signed-out entry shown after logout')
  excludes(html, 'bn-account-login', 'login panel closes after the cookie is cleared')
  excludes(html, x.D.accountCookieSave, 'the closed login panel no longer renders its cookie form')
  html = await click(x, textButton(x.D.accountLogin), 'reopen login from the signed-out entry')
  includes(html, 'bn-account-login', 'login panel can be opened again for re-sign-in')
  includes(html, x.D.accountLoginQrWaiting, 'defaults to QR login again')
})

await test('账号: 检查登录状态拉到新账号名后，侧栏账号也同步刷新', async () => {
  let calls = 0
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload, state) => {
      if (action === 'account_status') {
        calls += 1
        if (calls > 2) state.account.auth = { authenticated: true, uname: '复核后的账号', mid: 78223 }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  let html = await click(x, textButton(x.D.accountCheckStatus), 'check status changed name')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.accountStatusAuthenticated.replace('{account}', '复***（mid 782***23）'), 'completion feedback names the refreshed masked identity')
  includes(html, '复核后的账号', 'sidebar and account section both refreshed')
})

await test('错误态: 阅读加载失败显示原因和重试；重试成功后恢复正文', async () => {
  let noteCalls = 0
  const x = await fresh({
    ui: READ_VERIFIED,
    api: async (action) => {
      if (action === 'get_note') {
        noteCalls += 1
        if (noteCalls === 1) {
          const error = new Error('笔记磁盘读取失败')
          error.code = 'INTERNAL'
          throw error
        }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiReadFailed, 'read failure title')
  includes(html, '笔记磁盘读取失败', 'read failure reason')
  const retry = find(x, textButton(x.D.retry), 'read retry')
  assert(!retry.props.disabled, 'retry enabled')
  html = await click(x, textButton(x.D.retry), 'retry note load')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(noteCalls, 2, 'retry re-requested note')
  includes(html, 'bn-rd-paper', 'note recovered')
  excludes(html, x.D.pbiReadFailed, 'failure title gone')
})

await test('错误态: 笔记缺失显示去笔记库按钮并可恢复导航', async () => {
  const x = await fresh({
    ui: READ_VERIFIED,
    api: async (action) => {
      if (action === 'get_note') {
        const error = new Error('not found')
        error.code = 'NOT_FOUND'
        throw error
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiReadMissing, 'missing note title')
  html = await click(x, textButton(x.D.pbiOpenLibrary), 'go library')
  includes(html, 'data-page="library"', 'library opened')
  includes(html, '辣子鸡：复炸', 'other notes available')
})

await test('错误态: 启动数据加载失败显示错误与重试，重试后完整恢复', async () => {
  let bootCalls = 0
  const x = await fresh({
    ui: READ_VERIFIED,
    api: async (action) => {
      if (action === 'bootstrap') {
        bootCalls += 1
        if (bootCalls === 1) {
          const error = new Error('本地服务暂时无响应')
          error.code = 'INTERNAL'
          throw error
        }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiBootLoadFailed, 'boot failure title')
  includes(html, '本地服务暂时无响应', 'boot failure detail')
  const retry = find(x, textButton(x.D.retry), 'boot retry')
  assert(!retry.props.disabled, 'boot retry enabled')
  html = await click(x, textButton(x.D.retry), 'retry boot')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(bootCalls, 2, 'bootstrap retried')
  includes(html, 'bn-rd-paper', 'reader restored')
})

await test('笔记库: 收藏夹读取失败提供原地重试按钮，重试成功后保留收藏夹范围', async () => {
  let collectionCalls = 0
  const x = await fresh({
    ui: { page: 'library', libraryCollectionId: 'fav_1' },
    api: async (action) => {
      if (action === 'get_collection') {
        collectionCalls += 1
        if (collectionCalls === 1) {
          const error = new Error('收藏夹索引不可读')
          error.code = 'STORE_READ_FAILED'
          throw error
        }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiLibLoadFailed, 'failure message')
  includes(html, 'data-lib-retry="true"', 'in-place retry button offered')
  includes(html, x.D.pbiLibMetaOne.replace('{name}', '餐饮'), 'top meta uses the collection display title even before detail loads')
  includes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'scope chip uses the display title instead of the internal id')
  excludes(html, x.D.pbiLibCollectionOn.replace('{name}', 'fav_1'), 'no raw collection id leaked in scope chip')
  excludes(html, x.D.pbiFootLib.replace('{n}', '0'), 'failure does not show a confident zero count')
  excludes(html, x.D.pbiFootLib.replace('{n}', x.D.emptyDash), 'failure hides the heading count instead of mixing a dash with the page title')
  includes(html, x.D.pbiLibLoadHint, 'failure explains that data is safe and can be retried')
  includes(html, 'bn-state bn-pg-state', 'failure uses the same state block hierarchy as other pages')
  includes(html, '<em>—</em>', 'filter counts are unknown rather than confident zeros')
  const retry = find(x, by('data-lib-retry', 'true'), 'library retry')
  assert(!retry.props.disabled, 'retry enabled')
  html = await click(x, by('data-lib-retry', 'true'), 'retry collection load')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(collectionCalls, 2, 'collection retried')
  includes(html, x.D.pbiLibCollectionOn.replace('{name}', '餐饮'), 'same collection scope restored')
  includes(html, '辣子鸡：复炸', 'collection note shown after recovery')
  includes(html, x.D.pbiFootLib.replace('{n}', '2'), 'heading count recovers')
  excludes(html, x.D.pbiLibLoadFailed, 'failure state cleared')
})

await test('账号: 初始状态读取失败显示不可用与具体原因，并可用检查登录状态重试恢复', async () => {
  let statusCalls = 0
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action) => {
      if (action === 'account_status') {
        statusCalls += 1
        if (statusCalls <= 2) {
          const error = new Error('offline')
          error.code = 'NETWORK'
          throw error
        }
      }
      return null
    }
  })
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.accountStateUnavailable, 'header says unavailable')
  includes(html, x.D.errorNetwork, 'network reason shown')
  const check = find(x, textButton(x.D.accountCheckStatus), 'check status retry')
  assert(!check.props.disabled, 'retry enabled')
  excludes(html, x.D.accountUnauthenticated, 'does not misreport failed check as logged out')
  html = await click(x, textButton(x.D.accountCheckStatus), 'retry account status')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  includes(html, x.D.accountAuthenticated, 'recovered authenticated header')
  includes(html, x.D.accountSignedInAs, 'signed-in entry restored')
  includes(html, x.D.accountStatusAuthenticated.replace('{account}', '演***（mid 100***01）'), 'completion notice confirms the masked identity')
})

// ---------------------------------------------------------------------------
// R · real account writes: folder and video forms
// ---------------------------------------------------------------------------

const WRITE_SUPPORTED = ['fav-add', 'fav-remove', 'folder-create', 'folder-rename', 'folder-delete', 'fav-move']
const WRITE_BV_A = 'BV1cZWu6ZENJ'
const WRITE_BV_B = 'BV1Gx411c7hQ'
const WRITE_BV_C = 'BV1Batch0001'
const WRITE_BV_D = 'BV1Batch0002'

function writeUiCollections() {
  const summaries = [
    { id: 'fav_1001', title: '源夹', sourceId: 1001, counts: { entries: 3, notes: 0 } },
    { id: 'fav_1002', title: '目标夹', sourceId: 1002, counts: { entries: 1, notes: 0 } }
  ]
  const full = {
    fav_1001: { id: 'fav_1001', sourceId: 1001, title: '源夹', entries: [
      { bvid: WRITE_BV_A, aid: 117591288843426, title: '辣子鸡教程' },
      { bvid: WRITE_BV_C, aid: 117591288843427, title: '批量视频二' },
      { bvid: WRITE_BV_D, aid: 117591288843428, title: '批量视频三' }
    ] },
    fav_1002: { id: 'fav_1002', sourceId: 1002, title: '目标夹', entries: [{ bvid: WRITE_BV_B, aid: 8047632, title: '另一条视频' }] }
  }
  return { summaries, full }
}

async function settleWriteUi(x) {
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 25))
  return x.runtime.settle(x.root)
}

function selectByAria(label) {
  return (el) => el.tag === 'select' && el.props['aria-label'] === label
}

function inputByAria(label) {
  return (el) => el.tag === 'input' && el.props['aria-label'] === label
}

await test('账号写入界面: 开关关闭时禁用；两步授权后新建收藏夹直接提交，payload 真实且成功后刷新并提示', async () => {
  const fixture = writeUiCollections()
  const x = await fresh({
    ui: { page: 'settings' },
    collections: fixture.summaries,
    account: { supportedActions: WRITE_SUPPORTED },
    api: async (action, payload, state) => {
      if (action === 'get_collection') {
        const col = fixture.full[payload.id]
        return col ? { __handled: true, value: { collection: col } } : { __handled: true, value: {} }
      }
      if (action === 'write_action' && payload.action === 'folder-create') {
        const title = payload.object.title
        fixture.summaries.push({ id: 'fav_500', title, sourceId: 500, counts: { entries: 0, notes: 0 } })
        fixture.full.fav_500 = { id: 'fav_500', sourceId: 500, title, entries: [] }
        state.collections = fixture.summaries
        return { __handled: true, value: { ok: true, code: 'OK', action: 'folder-create', folderId: 500, title, requestSent: true } }
      }
      if (action === 'sync_favorites') {
        return { __handled: true, value: { ok: true, collections: fixture.summaries, syncedAt: '2026-12-18T03:30:00.000Z', truncated: false } }
      }
      return null
    }
  })
  let html = await settleWriteUi(x)
  includes(html, x.D.accountWriteTitle, 'write section rendered')
  includes(html, x.D.accountWriteCreateTitle, 'create row rendered')
  eq(find(x, textButton(x.D.accountWriteCreate), 'create').props.disabled, true, 'gate off disables create')
  html = await enableAccountWrites(x)
  await settleWriteUi(x)
  await change(x, inputByAria(x.D.accountWriteName), '实测收藏夹', 'folder name')
  eq(find(x, textButton(x.D.accountWriteCreate), 'create').props.disabled, false, 'valid name unlocks create')
  html = await click(x, textButton(x.D.accountWriteCreate), 'create folder under active grant')
  html = await settleWriteUi(x)
  const writes = callsOf(x, 'write_action').filter((c) => c.payload && c.payload.action === 'folder-create')
  eq(writes.length, 1, 'one create write')
  eq(writes[0].payload.object.title, '实测收藏夹', 'title sent')
  eq(writes[0].payload.confirm, undefined, 'no legacy per-write confirmation flags')
  includes(html, x.D.accountWriteCreateDone.replace('{name}', '实测收藏夹'), 'success copy after resolved ok')
  assert(callsOf(x, 'get_collection').some((c) => c.payload.id === 'fav_500'), 'new folder re-read into the picker')
  html = await click(x, textButton(x.D.accountWriteRefresh), 'refresh results')
  html = await settleWriteUi(x)
  eq(callsOf(x, 'sync_favorites').length, 1, 'refresh reads Bilibili')
  includes(html, x.D.accountWriteRefreshDone, 'refresh success copy')
})

await test('账号写入界面: 本地视频收藏到目标夹只发 fav-add，授权后直接提交并显示成功与数字 aid', async () => {
  const fixture = writeUiCollections()
  const x = await fresh({
    ui: { page: 'settings' },
    collections: fixture.summaries,
    account: { supportedActions: WRITE_SUPPORTED },
    api: async (action, payload, state) => {
      if (action === 'get_collection') {
        const col = fixture.full[payload.id]
        return { __handled: true, value: col ? { collection: col } : {} }
      }
      if (action === 'write_action' && payload.action === 'fav-add') return { __handled: true, value: { ok: true, code: 'OK', action: 'fav-add', requestSent: true } }
      return null
    }
  })
  await settleWriteUi(x)
  await enableAccountWrites(x)
  await settleWriteUi(x)
  await change(x, selectByAria(x.D.accountWritePickVideo), WRITE_BV_A, 'choose local video')
  await change(x, selectByAria(x.D.accountWriteFavoriteTitle + ' · ' + x.D.accountWriteTarget), 'fav_1002', 'choose favourite target')
  eq(find(x, textButton(x.D.accountWriteFavorite), 'favorite').props.disabled, false, 'favourite ready')
  let html = await click(x, textButton(x.D.accountWriteFavorite), 'favourite under active grant')
  html = await settleWriteUi(x)
  const writes = callsOf(x, 'write_action').filter((c) => c.payload && c.payload.action === 'fav-add')
  eq(writes.length, 1, 'one favourite write')
  eq(writes[0].payload.confirm, undefined, 'no legacy per-write confirmation flags')
  eq(writes[0].payload.object.bvid, WRITE_BV_A, 'bvid sent')
  eq(writes[0].payload.object.aid, 117591288843426, 'numeric aid sent')
  eq(writes[0].payload.object.folderId, 1002, 'target folder numeric')
  includes(html, x.D.accountWriteFavoriteDone.replace('{video}', '辣子鸡教程').replace('{folder}', '目标夹'), 'favourite success copy')
})

await test('账号写入界面: 移动视频单次发 fav-move，带源/目标夹和 aid；仅成功后显示已移动', async () => {
  const fixture = writeUiCollections()
  const x = await fresh({
    ui: { page: 'settings' },
    collections: fixture.summaries,
    account: { supportedActions: WRITE_SUPPORTED },
    api: async (action, payload) => {
      if (action === 'get_collection') {
        const col = fixture.full[payload.id]
        return { __handled: true, value: col ? { collection: col } : {} }
      }
      if (action === 'write_action' && payload.action === 'fav-move') return { __handled: true, value: { ok: true, code: 'OK', action: 'fav-move', stage: 'done', partial: false, requestSent: true, steps: [{ action: 'fav-add', folderId: 1002, ok: true, requestSent: true }, { action: 'fav-remove', folderId: 1001, ok: true, requestSent: true }] } }
      return null
    }
  })
  await settleWriteUi(x)
  await enableAccountWrites(x)
  await settleWriteUi(x)
  await change(x, selectByAria(x.D.accountWriteSource), 'fav_1001', 'move source')
  await change(x, selectByAria(x.D.accountWritePickMoveVideo), WRITE_BV_A, 'move video')
  await change(x, selectByAria(x.D.accountWriteMoveTitle + ' · ' + x.D.accountWriteTarget), 'fav_1002', 'move target')
  eq(find(x, textButton(x.D.accountWriteMove), 'move').props.disabled, false, 'move ready')
  let html = await click(x, textButton(x.D.accountWriteMove), 'move under active grant')
  html = await settleWriteUi(x)
  const writes = callsOf(x, 'write_action').filter((c) => c.payload && c.payload.action === 'fav-move')
  eq(writes.length, 1, 'one orchestrated move call')
  eq(writes[0].payload.confirm, undefined, 'no legacy per-write confirmation flags')
  eq(writes[0].payload.object.fromFolderId, 1001, 'source numeric')
  eq(writes[0].payload.object.toFolderId, 1002, 'target numeric')
  eq(writes[0].payload.object.aid, 117591288843426, 'numeric aid')
  includes(html, x.D.accountWriteMoveDone.replace('{video}', '辣子鸡教程').replace('{from}', '源夹').replace('{to}', '目标夹'), 'move success copy')
})

await test('账号写入界面: 移动读回未确认时绝不显示已移动，并展示步骤状态', async () => {
  const fixture = writeUiCollections()
  const x = await fresh({
    ui: { page: 'settings' },
    collections: fixture.summaries,
    account: { supportedActions: WRITE_SUPPORTED },
    api: async (action, payload) => {
      if (action === 'get_collection') {
        const col = fixture.full[payload.id]
        return { __handled: true, value: col ? { collection: col } : {} }
      }
      if (action === 'write_action' && payload.action === 'fav-move') return { __handled: true, value: { ok: false, code: 'MOVE_VERIFY_UNAVAILABLE', action: 'fav-move', stage: 'verify-final', partial: true, outcomeUnknown: true, requestSent: true, steps: [{ action: 'fav-add', folderId: 1002, ok: true, requestSent: true }, { action: 'fav-remove', folderId: 1001, ok: true, requestSent: true }] } }
      return null
    }
  })
  await settleWriteUi(x)
  await enableAccountWrites(x)
  await settleWriteUi(x)
  await change(x, selectByAria(x.D.accountWriteSource), 'fav_1001', 'move source')
  await change(x, selectByAria(x.D.accountWritePickMoveVideo), WRITE_BV_A, 'move video')
  await change(x, selectByAria(x.D.accountWriteMoveTitle + ' · ' + x.D.accountWriteTarget), 'fav_1002', 'move target')
  let html = await click(x, textButton(x.D.accountWriteMove), 'move under active grant with unverified read-back')
  html = await settleWriteUi(x)
  includes(html, x.D.accountWriteMoveUnverified, 'unverified copy shown')
  excludes(html, x.D.accountWriteMoveDone.replace('{video}', '辣子鸡教程').replace('{from}', '源夹').replace('{to}', '目标夹'), 'must not claim moved')
  includes(html, x.D.accountWriteStatusOk, 'step status rendered')
  includes(html, x.D.accountWriteMoveStepAdd.replace('{folder}', '目标夹'), 'add step named')
})

async function mountWriteUi(options = {}) {
  const fixture = writeUiCollections()
  const x = await fresh({
    ui: { page: 'settings' },
    collections: fixture.summaries,
    account: Object.assign({ supportedActions: options.supportedActions || WRITE_SUPPORTED }, options.account || {}),
    gates: options.gates || {},
    api: async (action, payload, state) => {
      if (action === 'get_collection') {
        const col = fixture.full[payload.id]
        return { __handled: true, value: col ? { collection: col } : {} }
      }
      if (options.api) {
        const handled = await options.api(action, payload, state, fixture)
        if (handled) return handled
      }
      return null
    }
  })
  await settleWriteUi(x)
  if (options.enableWrites !== false) {
    await enableAccountWrites(x)
    await settleWriteUi(x)
  }
  return { x, fixture }
}

await test('账号写入界面: 名称首尾空白会被修剪后直接提交，清空则禁用创建，不再逐笔确认', async () => {
  const { x } = await mountWriteUi({
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'folder-create') return { __handled: true, value: { ok: true, code: 'OK', action: 'folder-create', folderId: 501, title: payload.object.title, requestSent: true } }
      return null
    }
  })
  await change(x, inputByAria(x.D.accountWriteName), '   ', 'whitespace name')
  eq(find(x, textButton(x.D.accountWriteCreate), 'create').props.disabled, true, 'whitespace-only disables create')
  await change(x, inputByAria(x.D.accountWriteName), '  待确认的夹  ', 'padded name')
  let html = await click(x, textButton(x.D.accountWriteCreate), 'create with padded name')
  html = await settleWriteUi(x)
  const writes = callsOf(x, 'write_action').filter((call) => call.payload && call.payload.action === 'folder-create')
  eq(writes.length, 1, 'one click sends one create')
  eq(writes[0].payload.object.title, '待确认的夹', 'name trimmed before sending')
  eq(writes[0].payload.confirm, undefined, 'no legacy per-write confirmation flags')
  eq(x.runtime.findClickable(textButton(x.D.accountWriteConfirm)), null, 'no per-write confirmation button rendered')
  includes(html, x.D.accountWriteCreateDone.replace('{name}', '待确认的夹'), 'success is reported after the write')
})

await test('账号写入界面: 重命名先回填原名、同名禁用提示；新名称直接提交 folder-rename 并清空', async () => {
  const { x } = await mountWriteUi({
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'folder-rename') {
        return { __handled: true, value: { ok: true, code: 'OK', action: 'folder-rename', requestSent: true } }
      }
      return null
    }
  })
  await change(x, selectByAria(x.D.accountWriteRenameTarget), 'fav_1001', 'rename target')
  let html = await settleWriteUi(x)
  eq(x.runtime.elements().find(inputByAria(x.D.accountWriteNewName)).props.value, '源夹', 'current title prefilled')
  includes(html, x.D.accountWriteRenameSame, 'same-name hint')
  eq(find(x, textButton(x.D.accountWriteRename), 'rename').props.disabled, true, 'same name disabled')
  await change(x, inputByAria(x.D.accountWriteNewName), '新源夹', 'new folder name')
  html = await settleWriteUi(x)
  eq(find(x, textButton(x.D.accountWriteRename), 'rename').props.disabled, false, 'changed name enables rename')
  html = await click(x, textButton(x.D.accountWriteRename), 'rename under active grant')
  html = await settleWriteUi(x)
  const call = callsOf(x, 'write_action').pop()
  eq(call.payload.action, 'folder-rename', 'rename action')
  eq(call.payload.object.folderId, 1001, 'numeric folder id')
  eq(call.payload.object.title, '新源夹', 'new title')
  eq(call.payload.confirm, undefined, 'no legacy per-write confirmation flags')
  includes(html, x.D.accountWriteRenameDone.replace('{name}', '新源夹'), 'success notice')
  eq(x.runtime.elements().find(inputByAria(x.D.accountWriteNewName)).props.value, '', 'form cleared after success')
})

await test('账号写入界面: 删除收藏夹保留不可逆风险说明；授权后一次点击直接发 folder-delete，无逐笔确认', async () => {
  const { x } = await mountWriteUi({
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'folder-delete') {
        return { __handled: true, value: { ok: true, code: 'OK', action: 'folder-delete', requestSent: true } }
      }
      return null
    }
  })
  await click(x, by('data-write-toggle-button', 'folder-delete'), 'expand the delete card like a user would')
  await change(x, selectByAria(x.D.accountWritePickFolder), 'fav_1001', 'delete folder')
  let html = await settleWriteUi(x)
  const deleteSubmit = (el) => el.tag === 'button' && el.props['data-write-toggle-button'] === undefined && textOf(el.children).replace(/\s+/g, ' ').trim() === x.D.accountWriteDelete
  const deleteBtn = find(x, deleteSubmit, 'delete folder submit')
  eq(deleteBtn.props.disabled, false, 'delete ready after choosing folder')
  eq(find(x, by('data-write-toggle-button', 'folder-delete'), 'delete folder card toggle').props['aria-expanded'], 'true', 'delete card expanded before acting')
  includes(html, x.D.accountWriteDeleteIrreversible, 'irreversibility warning stays visible before writing')
  eq(x.runtime.findClickable(textButton(x.D.accountWriteDeleteConfirmAction)), null, 'no per-object permanent-delete confirmation block')
  eq(callsOf(x, 'write_action').length, 0, 'selecting a folder sends nothing')
  html = await click(x, deleteSubmit, 'delete under active grant')
  html = await settleWriteUi(x)
  const writes = callsOf(x, 'write_action').filter((c) => c.payload && c.payload.action === 'folder-delete')
  eq(writes.length, 1, 'one delete request')
  const call = writes[0]
  eq(call.payload.action, 'folder-delete', 'delete action')
  eq(call.payload.object.folderId, 1001, 'numeric folder id')
  eq(call.payload.object.folderTitle, '源夹', 'folder title carried')
  eq(call.payload.confirm, undefined, 'no legacy per-write confirmation flags')
  includes(html, x.D.accountWriteDeleteDone.replace('{name}', '源夹'), 'delete success notice')
})

await test('账号写入界面: 收藏已在目标夹时禁用并说明；直接写入被拒保留原选择并显示限流原因', async () => {
  const { x } = await mountWriteUi({
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'fav-add') {
        return { __handled: true, value: { ok: false, code: 'CIRCUIT_OPEN', action: 'fav-add', requestSent: false } }
      }
      return null
    }
  })
  await change(x, selectByAria(x.D.accountWritePickVideo), WRITE_BV_A, 'pick favourite video')
  await change(x, selectByAria(x.D.accountWriteFavoriteTitle + ' · ' + x.D.accountWriteTarget), 'fav_1001', 'same folder target')
  let html = await settleWriteUi(x)
  includes(html, x.D.accountWriteAlreadyIn, 'already-in hint')
  eq(find(x, textButton(x.D.accountWriteFavorite), 'favorite').props.disabled, true, 'already-in disables favorite')
  await change(x, selectByAria(x.D.accountWriteFavoriteTitle + ' · ' + x.D.accountWriteTarget), 'fav_1002', 'other folder target')
  html = await settleWriteUi(x)
  eq(find(x, textButton(x.D.accountWriteFavorite), 'favorite').props.disabled, false, 'new target enables favorite')
  html = await click(x, textButton(x.D.accountWriteFavorite), 'favourite rejected under active grant')
  html = await settleWriteUi(x)
  const call = callsOf(x, 'write_action').pop()
  eq(call.payload.object.bvid, WRITE_BV_A, 'bvid sent')
  eq(call.payload.object.aid, 117591288843426, 'numeric aid sent')
  eq(call.payload.object.folderId, 1002, 'numeric target sent')
  eq(call.payload.confirm, undefined, 'no legacy per-write confirmation flags')
  includes(html, x.D.accountWriteErrBreaker, 'rate-limit explanation')
  includes(html, x.D.accountWriteWriteFailed, 'failure heading')
  excludes(html, x.D.accountWriteFavoriteDone.replace('{video}', '辣子鸡教程').replace('{folder}', '目标夹'), 'no success claim')
  eq(x.runtime.elements().find(selectByAria(x.D.accountWritePickVideo)).props.value, WRITE_BV_A, 'selection retained for retry')
  eq(find(x, textButton(x.D.accountWriteFavorite), 'favorite').props.disabled, false, 'retry available')
})

await test('批量写入: 可选择多个本地视频并一次发 objects[]；逐项成功、汇总正确并只移除成功对象', async () => {
  const batchRequests = []
  const { x } = await mountWriteUi({
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'fav-add' && Array.isArray(payload.objects)) {
        batchRequests.push(payload)
        return { __handled: true, value: { ok: true, status: 'ok', batchId: 'batch_ui_001', grantId: 'grant_fixture_0001', counts: { total: payload.objects.length, succeeded: payload.objects.length }, results: payload.objects.map((object, index) => ({ ok: true, action: 'fav-add', object, requestSent: true, accountJournal: { batchId: 'batch_ui_001', intentSeq: index + 1, doneSeq: index + 2, operationId: 'op_fav_' + index, reversible: true } })) } }
      }
      return null
    }
  })
  const targetPred = (el) => el.tag === 'select' && el.props['data-batch-field'] === 'fav-target'
  const submitPred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'submit'
  const videoBoxes = () => x.runtime.elements().filter((el) => el.tag === 'input' && el.props['data-batch-field'] === 'fav-video')
  async function toggleVideo(bvid, checked) {
    const handled = x.runtime.callHandler((el) => el.tag === 'input' && el.props['data-batch-field'] === 'fav-video' && el.props['data-bvid'] === bvid, 'onChange', { target: { checked } })
    assert(handled, 'video checkbox handler exists for ' + bvid)
    await x.runtime.settle(x.root)
  }
  await settleWriteUi(x)
  includes(await x.runtime.settle(x.root), 'data-write-batch="true"', 'batch composer rendered')
  eq(find(x, submitPred, 'batch submit').props.disabled, true, 'empty batch cannot be sent')
  await change(x, targetPred, 'fav_1002', 'choose batch favourite target')
  let html = await settleWriteUi(x)
  eq(videoBoxes().map((el) => el.props['data-bvid']).join(','), [WRITE_BV_A, WRITE_BV_C, WRITE_BV_D].join(','), 'only videos not already in the target are offered')
  assert(!videoBoxes().some((el) => el.props['data-bvid'] === WRITE_BV_B), 'video already in target is not selectable')
  assert(videoBoxes().every((el) => el.props.disabled === false), 'eligible videos are selectable with active grant and target')
  await toggleVideo(WRITE_BV_A, true)
  await toggleVideo(WRITE_BV_C, true)
  html = await x.runtime.settle(x.root)
  eq(find(x, submitPred, 'batch submit').props.disabled, false, 'two selected videos unlock submit')
  eq(textOf(find(x, submitPred, 'batch submit').children).trim(), x.D.accountBatchSubmitCount.replace('{count}', '2'), 'submit button counts selected objects')
  includes(html, '已选 2 项', 'selection summary reflects two videos')
  html = await click(x, submitPred, 'submit batch favourite')
  html = await settleWriteUi(x)
  eq(callsOf(x, 'write_action').length, 1, 'one request for the whole batch')
  eq(batchRequests.length, 1, 'one objects[] request')
  eq(JSON.stringify(batchRequests[0]), JSON.stringify({ action: 'fav-add', objects: [
    { bvid: WRITE_BV_A, aid: 117591288843426, folderId: 1002, title: '辣子鸡教程' },
    { bvid: WRITE_BV_C, aid: 117591288843427, folderId: 1002, title: '批量视频二' }
  ] }), 'batch payload carries action and ordered objects with numeric ids')
  eq(batchRequests[0].object, undefined, 'batch does not send a legacy single object field')
  includes(html, x.D.accountWriteBatchDone.replace('{ok}', '2').replace('{total}', '2'), 'batch success summary uses item totals')
  includes(html, 'data-write-status="batch-ok"', 'success status is batch-ok')
  const rows = x.runtime.elements().filter((el) => el.tag === 'div' && el.props['data-batch-result'] !== undefined)
  eq(rows.length, 2, 'two itemised results rendered')
  eq(rows.map((el) => el.props['data-batch-tone']).join(','), 'ok,ok', 'both rows are green')
  includes(textOf(rows[0].children), '辣子鸡教程', 'first row names first video')
  includes(textOf(rows[1].children), '批量视频二', 'second row names second video')
  excludes(html, 'data-batch-stopped', 'fully successful batch has no stop warning')
  assert(videoBoxes().every((el) => el.props.checked === false), 'successfully written objects are removed from selection')
  eq(find(x, submitPred, 'batch submit').props.disabled, true, 'empty pending list cannot submit again')
})

await test('批量写入: 队列可添加/去重/移除；unknown 停发后续、显示未发送计数并锁住提交；只读核对确认后移除该项并解锁', async () => {
  const reconcileCalls = []
  const { x } = await mountWriteUi({
    supportedActions: WRITE_SUPPORTED.concat(['follow', 'unfollow', 'toview-add', 'toview-remove']),
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'follow' && Array.isArray(payload.objects)) {
        const [first, second, third] = payload.objects
        return { __handled: true, value: { ok: false, status: 'partial', batchId: 'batch_follow_1', results: [
          { ok: true, action: 'follow', object: first, requestSent: true, accountJournal: { batchId: 'batch_follow_1', intentSeq: 10, doneSeq: 11, operationId: 'op_follow_1', reversible: true } },
          { ok: false, status: 'unknown', code: 'OUTCOME_UNKNOWN', action: 'follow', object: second, requestSent: 'unknown', accountJournal: { batchId: 'batch_follow_1', intentSeq: 10, doneSeq: 12, operationId: 'op_follow_2', reversible: true } },
          { ok: false, status: 'cancelled', code: 'BATCH_STOPPED', action: 'follow', object: third, requestSent: false }
        ] } }
      }
      if (action === 'reconcile_account_write') {
        reconcileCalls.push(payload)
        return { __handled: true, value: { ok: true, classification: 'confirmed', reconciled: true, seq: payload.seq, action: 'follow', object: { mid: 1003 }, operationId: 'op_follow_2' } }
      }
      return null
    }
  })
  await settleWriteUi(x)
  const actionPred = (el) => el.tag === 'select' && el.props['data-batch-field'] === 'action'
  const relationPred = (el) => el.tag === 'input' && el.props['data-batch-field'] === 'relation-input'
  const addMidPred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'add-mid'
  const submitPred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'submit'
  const chips = () => x.runtime.elements().filter((el) => el.tag === 'span' && el.props['data-batch-item'] !== undefined).map((el) => el.props['data-batch-item'])
  await change(x, actionPred, 'follow', 'choose batch follow')
  await settleWriteUi(x)
  await change(x, relationPred, '0', 'invalid mid zero')
  eq(find(x, addMidPred, 'add mid zero').props.disabled, true, 'invalid mid cannot be queued')
  await change(x, relationPred, '1001', 'first mid')
  eq(find(x, addMidPred, 'add first mid').props.disabled, false, 'valid mid unlocks add')
  await click(x, addMidPred, 'add mid 1001')
  eq(x.runtime.elements().find(relationPred).props.value, '', 'input clears after adding one object')
  eq(chips().join(','), '1001', 'first mid queued')
  await change(x, relationPred, '1001', 'duplicate mid')
  let html = await x.runtime.settle(x.root)
  eq(find(x, addMidPred, 'add duplicate mid').props.disabled, true, 'duplicate mid cannot be added again')
  includes(html, x.D.accountBatchDuplicate, 'duplicate explanation shown')
  eq(chips().join(','), '1001', 'duplicate did not create a second row')
  await change(x, relationPred, '1002', 'second mid')
  await click(x, addMidPred, 'add mid 1002')
  await change(x, relationPred, '1003', 'third mid')
  await click(x, addMidPred, 'add mid 1003')
  eq(chips().join(','), '1001,1002,1003', 'three mids queued in order')
  await click(x, (el) => el.tag === 'button' && el.props['data-batch-action'] === 'remove-mid' && el.props['data-batch-id'] === '1002', 'remove mid 1002')
  eq(chips().join(','), '1001,1003', 'removed item leaves the pending list')
  eq(textOf(find(x, submitPred, 'batch submit').children).trim(), x.D.accountBatchSubmitCount.replace('{count}', '2'), 'submit count follows removals')
  await change(x, relationPred, '1002', 're-add removed mid')
  eq(find(x, addMidPred, 'add removed mid again').props.disabled, false, 'removed mid can be added again')
  await click(x, addMidPred, 're-add mid 1002')
  eq(chips().join(','), '1001,1003,1002', 're-added object goes to the end')
  html = await click(x, submitPred, 'submit batch follow')
  html = await settleWriteUi(x)
  const writes = callsOf(x, 'write_action').filter((call) => call.payload && call.payload.action === 'follow')
  eq(writes.length, 1, 'one batch request carries all three objects')
  eq(JSON.stringify(writes[0].payload), JSON.stringify({ action: 'follow', objects: [{ mid: 1001 }, { mid: 1003 }, { mid: 1002 }] }), 'ordered mid objects sent')
  includes(html, x.D.accountWriteBatchPartial.replace('{ok}', '1').replace('{failed}', '2').replace('{total}', '3'), 'partial summary names success and unsuccessful totals')
  includes(html, 'data-write-status="batch-partial"', 'batch status is partial')
  includes(html, 'data-kind="error"', 'unknown item keeps the batch alert tone out of green')
  includes(html, x.D.accountWriteBatchStoppedCount.replace('{count}', '1'), 'not-sent count is explicit')
  includes(html, 'data-batch-stopped="true"', 'stop reason rendered')
  let rows = x.runtime.elements().filter((el) => el.tag === 'div' && el.props['data-batch-result'] !== undefined)
  eq(rows.length, 3, 'every submitted object has its own receipt row')
  eq(rows.map((el) => el.props['data-batch-tone']).join(','), 'ok,error,warn', 'ok, unknown and not-sent rows are visually distinct')
  eq(rows.map((el) => el.props['data-batch-status']).join(','), 'succeeded,unknown,cancelled', 'per-item statuses are honest')
  includes(textOf(rows[1].children), x.D.accountWriteStatusUnknown, 'unknown row labelled outcome unknown')
  includes(textOf(rows[2].children), x.D.accountWriteStatusNotSent, 'skipped row labelled not sent')
  eq(chips().join(','), '1003,1002', 'confirmed success leaves queue; unresolved and not-sent stay visible')
  eq(find(x, submitPred, 'blocked batch submit').props.disabled, true, 'unresolved unknown blocks any resubmission')
  includes(html, x.D.accountBatchBlockedUnresolved, 'blocked reason tells user to verify read-only first')
  includes(html, 'data-batch-blocked="true"', 'blocked marker rendered')
  const reconcilePred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'reconcile' && String(el.props['data-batch-reconcile']) === '1'
  eq(x.runtime.elements().filter((el) => el.tag === 'button' && el.props['data-batch-action'] === 'reconcile').length, 1, 'only the uncertain row offers read-only verification')
  eq(find(x, reconcilePred, 'reconcile unknown follow').props.disabled, false, 'reconcile button is available')
  html = await click(x, reconcilePred, 'reconcile unknown follow read-only')
  html = await settleWriteUi(x)
  eq(reconcileCalls.length, 1, 'one read-only reconcile call')
  eq(JSON.stringify(reconcileCalls[0]), JSON.stringify({ seq: 12 }), 'reconcile uses doneSeq from accountJournal (preferred over intentSeq)')
  eq(callsOf(x, 'write_action').filter((call) => call.payload && call.payload.action === 'follow').length, 1, 'reconcile never resends the write')
  rows = x.runtime.elements().filter((el) => el.tag === 'div' && el.props['data-batch-result'] !== undefined)
  eq(rows[1].props['data-batch-tone'], 'ok', 'verified row turns green')
  eq(rows[1].props['data-batch-status'], 'reconciled-confirmed', 'row shows reconciled-confirmed')
  includes(textOf(rows[1].children), x.D.accountWriteReconcileConfirmedShort, 'verified short label shown')
  includes(html, x.D.accountWriteBatchChecked.replace('{ok}', '2').replace('{other}', '1').replace('{total}', '3'), 'summary updates after verification')
  excludes(html, 'data-batch-stopped', 'stop reason clears once uncertain items are resolved')
  includes(html, 'data-write-status="batch-partial"', 'still partial because one item was not sent')
  eq(chips().join(','), '1002', 'reconciled confirmed object is removed from the composer')
  eq(find(x, submitPred, 'unblocked submit').props.disabled, false, 'resolved uncertainty no longer blocks remaining objects')
  eq(textOf(find(x, submitPred, 'unblocked submit').children).trim(), x.D.accountBatchSubmitCount.replace('{count}', '1'), 'only the not-sent item remains after the confirmed object is removed')
})

await test('批量写入: 回执遗漏后续项时按未发送展示；unresolved 保持锁定、not-applied 未生效保留对象并允许有意重提', async () => {
  const reconcileCalls = []
  let reconcileMode = 'unresolved'
  let batchPayload = null
  const { x } = await mountWriteUi({
    supportedActions: WRITE_SUPPORTED.concat(['follow', 'unfollow', 'toview-add', 'toview-remove']),
    api: async (action, payload) => {
      if (action === 'write_action' && payload.action === 'toview-add' && Array.isArray(payload.objects)) {
        batchPayload = payload
        // Deliberately return only the attempted first object; the second was
        // stopped and is absent from the receipt.
        return { __handled: true, value: { ok: false, status: 'partial', batchId: 'batch_watch_1', results: [
          { ok: false, status: 'unconfirmed', code: 'WRITE_UNCONFIRMED', action: 'toview-add', object: payload.objects[0], requestSent: true, accountJournal: { batchId: 'batch_watch_1', operationId: 'op_watch_1', reversible: true } }
        ] } }
      }
      if (action === 'reconcile_account_write') {
        reconcileCalls.push(payload)
        if (reconcileMode === 'unresolved') return { __handled: true, value: { ok: true, classification: 'unresolved', reconciled: false, seq: 21, operationId: 'op_watch_1', action: 'toview-add', object: { bvid: WRITE_BV_C } } }
        return { __handled: true, value: { ok: true, classification: 'not-applied', reconciled: true, seq: 21, operationId: 'op_watch_1', action: 'toview-add', object: { bvid: WRITE_BV_C } } }
      }
      return null
    }
  })
  await settleWriteUi(x)
  const actionPred = (el) => el.tag === 'select' && el.props['data-batch-field'] === 'action'
  const bvPred = (el) => el.tag === 'input' && el.props['data-batch-field'] === 'bvid-input'
  const addBvPred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'add-bv'
  const submitPred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'submit'
  const reconcilePred = (el) => el.tag === 'button' && el.props['data-batch-action'] === 'reconcile' && String(el.props['data-batch-reconcile']) === '0'
  const chips = () => x.runtime.elements().filter((el) => el.tag === 'span' && el.props['data-batch-item'] !== undefined).map((el) => el.props['data-batch-item'])
  await change(x, actionPred, 'toview-add', 'choose batch watch-later add')
  await settleWriteUi(x)
  await change(x, bvPred, 'BVbad', 'invalid bvid')
  eq(find(x, addBvPred, 'add invalid bvid').props.disabled, true, 'incomplete BV id cannot be queued')
  await change(x, bvPred, WRITE_BV_C, 'first bvid')
  eq(find(x, addBvPred, 'add first bvid').props.disabled, false, 'full BV id unlocks add')
  await click(x, addBvPred, 'add first bvid')
  await change(x, bvPred, WRITE_BV_C, 'duplicate bvid')
  let html = await x.runtime.settle(x.root)
  eq(find(x, addBvPred, 'add duplicate bvid').props.disabled, true, 'duplicate BV id rejected')
  includes(html, x.D.accountBatchDuplicate, 'duplicate message for BV queue')
  await change(x, bvPred, WRITE_BV_D, 'second bvid')
  await click(x, addBvPred, 'add second bvid')
  eq(chips().join(','), [WRITE_BV_C, WRITE_BV_D].join(','), 'two bvids queued')
  html = await click(x, submitPred, 'submit batch watch-later add')
  html = await settleWriteUi(x)
  eq(JSON.stringify(batchPayload), JSON.stringify({ action: 'toview-add', objects: [{ bvid: WRITE_BV_C }, { bvid: WRITE_BV_D }] }), 'toview-add batch sends bvid objects')
  includes(html, x.D.accountWriteBatchUnknown.replace('{total}', '2'), 'no-success batch reports outcome unknown for both objects')
  includes(html, 'data-write-status="batch-unknown"', 'top status is batch-unknown')
  includes(html, x.D.accountWriteBatchStoppedCount.replace('{count}', '1'), 'omitted second object is counted as not sent')
  let rows = x.runtime.elements().filter((el) => el.tag === 'div' && el.props['data-batch-result'] !== undefined)
  eq(rows.length, 2, 'missing backend row is still rendered')
  eq(rows.map((el) => el.props['data-batch-tone']).join(','), 'error,warn', 'unconfirmed row red, omitted row amber')
  eq(rows.map((el) => el.props['data-batch-status']).join(','), 'unconfirmed,cancelled', 'omitted row is explicitly cancelled/not sent')
  includes(textOf(rows[1].children), WRITE_BV_D, 'synthesized row names the object that was not sent')
  includes(textOf(rows[1].children), x.D.accountWriteStatusNotSent, 'synthesized row says not sent')
  eq(find(x, submitPred, 'blocked submit').props.disabled, true, 'unconfirmed item blocks resubmission')
  eq(callsOf(x, 'write_action').length, 1, 'client sent exactly one batch request')
  html = await click(x, reconcilePred, 'reconcile via operationId')
  html = await settleWriteUi(x)
  eq(reconcileCalls.length, 1, 'first reconcile call made')
  eq(JSON.stringify(reconcileCalls[0]), JSON.stringify({ operationId: 'op_watch_1' }), 'when no seq exists, reconcile uses operationId')
  rows = x.runtime.elements().filter((el) => el.tag === 'div' && el.props['data-batch-result'] !== undefined)
  eq(rows[0].props['data-batch-status'], 'reconciled-unresolved', 'unresolved classification keeps row unresolved')
  includes(textOf(rows[0].children), x.D.accountWriteReconcileUnresolvedShort, 'unresolved short label shown')
  includes(html, x.D.accountWriteReconcileUnresolved, 'unresolved guidance tells user not to retry writes')
  eq(find(x, submitPred, 'still blocked submit').props.disabled, true, 'unresolved result still blocks resubmission')
  eq(chips().join(','), [WRITE_BV_C, WRITE_BV_D].join(','), 'unresolved object and unsent object stay in composer')
  includes(html, 'data-batch-blocked="true"', 'blocked marker persists')
  includes(html, 'data-batch-stopped="true"', 'stop reason persists while outcome unresolved')
  reconcileMode = 'not-applied'
  html = await click(x, reconcilePred, 'reconcile again not-applied')
  html = await settleWriteUi(x)
  eq(reconcileCalls.length, 2, 'second reconcile call made')
  eq(JSON.stringify(reconcileCalls[1]), JSON.stringify({ seq: 21 }), 'second reconcile uses the seq returned by the first check')
  eq(callsOf(x, 'write_action').length, 1, 'neither reconcile click resends any write')
  rows = x.runtime.elements().filter((el) => el.tag === 'div' && el.props['data-batch-result'] !== undefined)
  eq(rows[0].props['data-batch-status'], 'reconciled-not-applied', 'not-applied classification shown')
  includes(textOf(rows[0].children), x.D.accountWriteReconcileNotAppliedShort, 'not-applied short label shown')
  includes(html, x.D.accountWriteBatchChecked.replace('{ok}', '0').replace('{other}', '2').replace('{total}', '2'), 'summary reflects no applied item after check')
  excludes(html, 'data-batch-blocked', 'blocked marker clears after deterministic not-applied')
  excludes(html, 'data-batch-stopped', 'stop reason clears once uncertainty is resolved')
  eq(chips().join(','), [WRITE_BV_C, WRITE_BV_D].join(','), 'not-applied objects remain available for a deliberate retry')
  eq(find(x, submitPred, 'submit after not-applied').props.disabled, false, 'not-applied unblocks a new intentional submission')
  eq(textOf(find(x, submitPred, 'submit after not-applied').children).trim(), x.D.accountBatchSubmitCount.replace('{count}', '2'), 'both objects remain ready for intentional retry')
  eq(x.runtime.elements().filter((el) => el.tag === 'button' && el.props['data-batch-action'] === 'reconcile').length, 0, 'resolved row no longer offers reconcile')
})

await test('自动同步设置: 回显自动状态与时间/阻塞原因；非法间隔不发请求，保存写 collections.autoSyncMinutes，手动同步不改自动状态', async () => {
  const x = await fresh({
    ui: { page: 'settings' },
    autoSync: { enabled: true, intervalMinutes: 30, nextDueAt: '2026-12-18T03:30:00.000Z', lastAttemptAt: '2026-12-18T03:00:00.000Z', lastSuccessAt: '2026-12-18T02:30:00.000Z', lastOutcome: 'ok', blockedReason: 'rate_limited', backoffUntil: '2026-12-18T04:00:00.000Z' }
  })
  const inputPred = (el) => el.tag === 'input' && el.props['data-auto-sync-input'] === 'minutes'
  const root = () => x.runtime.elements().find((el) => el.props && el.props['data-auto-sync'] === 'true')
  const byAttr = (key) => x.runtime.elements().find((el) => el.props && el.props[key] === 'true')
  let html = await settleWriteUi(x)
  assert(root(), 'auto-sync block rendered')
  eq(root().props['data-enabled'], 'true', 'status comes from bootstrap.autoSync enabled')
  includes(textOf(root().children), x.D.accountAutoSyncOn.replace('{minutes}', '30'), 'on-state names interval')
  eq(x.runtime.elements().find(inputPred).props.value, '30', 'input reflects bootstrap interval')
  includes(html, 'data-auto-sync-details="true"', 'details block rendered')
  includes(textOf(byAttr('data-auto-sync-next').children), x.D.accountAutoSyncNext, 'next due labelled')
  includes(textOf(byAttr('data-auto-sync-last-success').children), x.D.accountAutoSyncLastSuccess, 'last success labelled')
  includes(textOf(byAttr('data-auto-sync-last-attempt').children), x.D.accountAutoSyncLastAttempt, 'last attempt labelled')
  includes(textOf(byAttr('data-auto-sync-outcome').children), x.D.accountAutoSyncOutcomeOk, 'ok outcome localised')
  includes(textOf(byAttr('data-auto-sync-blocked').children), 'rate_limited', 'blocked reason shown verbatim')
  includes(textOf(byAttr('data-auto-sync-backoff').children), x.D.accountAutoSyncBackoff, 'backoff labelled')
  await change(x, inputPred, '4321', 'invalid auto interval')
  html = await click(x, by('data-auto-sync-action', 'save'), 'save invalid auto interval')
  html = await settleWriteUi(x)
  eq(callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.collections).length, 0, 'invalid interval sends no settings write')
  eq(x.state.autoSync.intervalMinutes, 30, 'server interval unchanged after invalid input')
  includes(textOf(byAttr('data-auto-sync-notice').children), x.D.accountAutoSyncInvalid, 'invalid interval explained inline')
  eq(root().props['data-enabled'], 'true', 'state stays on after rejected local validation')
  await change(x, inputPred, '15', 'valid auto interval')
  await click(x, by('data-auto-sync-action', 'save'), 'save valid auto interval')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  const autoSaves = () => callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.collections && typeof call.payload.collections.autoSyncMinutes === 'number')
  eq(autoSaves().length, 1, 'one auto-sync settings write')
  eq(JSON.stringify(autoSaves()[0].payload), JSON.stringify({ collections: { autoSyncMinutes: 15 } }), 'save payload uses collections.autoSyncMinutes only')
  eq(x.state.autoSync.enabled, true, 'server enabled after save')
  eq(x.state.autoSync.intervalMinutes, 15, 'server interval updated after save')
  eq(root().props['data-enabled'], 'true', 'read-back keeps block on')
  includes(textOf(root().children), x.D.accountAutoSyncOn.replace('{minutes}', '15'), 'read-back shows new interval')
  eq(x.runtime.elements().find(inputPred).props.value, '15', 'input shows saved interval')
  includes(textOf(byAttr('data-auto-sync-notice').children), x.D.accountAutoSyncSaved, 'save success notice shown')
  eq(callsOf(x, 'sync_favorites').length, 0, 'saving settings does not trigger a manual sync')
  const nextBeforeManual = textOf(byAttr('data-auto-sync-next').children)
  await click(x, textButton(x.D.accountSync), 'manual favourites sync')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'sync_favorites').length, 1, 'manual sync calls sync_favorites')
  eq(autoSaves().length, 1, 'manual sync does not write auto-sync settings')
  eq(root().props['data-enabled'], 'true', 'manual sync keeps automatic sync on')
  includes(textOf(root().children), x.D.accountAutoSyncOn.replace('{minutes}', '15'), 'manual sync leaves automatic interval text unchanged')
  eq(x.runtime.elements().find(inputPred).props.value, '15', 'manual sync leaves interval draft unchanged')
  eq(textOf(byAttr('data-auto-sync-next').children), nextBeforeManual, 'manual sync does not move the next automatic due time')
  await change(x, inputPred, '0', 'disable automatic sync')
  await click(x, by('data-auto-sync-action', 'save'), 'save zero interval')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(autoSaves().length, 2, 'zero save sends another settings write')
  eq(autoSaves()[1].payload.collections.autoSyncMinutes, 0, 'zero disables automatic sync')
  eq(x.state.autoSync.enabled, false, 'server disabled after zero save')
  eq(root().props['data-enabled'], 'false', 'block reflects disabled state')
  includes(textOf(root().children), x.D.accountAutoSyncOff, 'off state copy shown')
  eq(x.runtime.elements().find((el) => el.props && el.props['data-auto-sync-next'] === 'true'), undefined, 'no next due time when disabled')
  eq(find(x, textButton(x.D.accountSync), 'manual sync after disabling automatic').props.disabled, false, 'manual sync remains available when auto is off')
})

await test('自动同步设置: 关闭状态手动同步不开启自动；保存失败保留草稿且不改状态，重试成功后回读新状态', async () => {
  let reject = true
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (reject && action === 'set_settings' && payload && payload.collections && payload.collections.autoSyncMinutes === 45) {
        const error = new Error('offline')
        error.code = 'NETWORK'
        throw error
      }
      return null
    }
  })
  const inputPred = (el) => el.tag === 'input' && el.props['data-auto-sync-input'] === 'minutes'
  const root = () => x.runtime.elements().find((el) => el.props && el.props['data-auto-sync'] === 'true')
  const notice = () => x.runtime.elements().find((el) => el.props && el.props['data-auto-sync-notice'] === 'true')
  const autoSaves = () => callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.collections && typeof call.payload.collections.autoSyncMinutes === 'number')
  let html = await settleWriteUi(x)
  eq(root().props['data-enabled'], 'false', 'starts disabled from bootstrap')
  includes(textOf(root().children), x.D.accountAutoSyncOff, 'off copy shown initially')
  eq(x.runtime.elements().find(inputPred).props.value, '0', 'zero interval reflected in input')
  await click(x, textButton(x.D.accountSync), 'manual sync while auto is off')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'sync_favorites').length, 1, 'manual sync still works while automatic is off')
  eq(autoSaves().length, 0, 'manual sync never enables automatic sync via settings')
  eq(x.state.autoSync.enabled, false, 'automatic sync stays off after manual sync')
  eq(root().props['data-enabled'], 'false', 'block remains off after manual sync')
  await change(x, inputPred, '45', 'draft new interval')
  await click(x, by('data-auto-sync-action', 'save'), 'save interval rejected')
  await new Promise((resolve) => setTimeout(resolve, 10))
  html = await settleWriteUi(x)
  eq(autoSaves().length, 1, 'one failed save attempted')
  eq(autoSaves()[0].payload.collections.autoSyncMinutes, 45, 'attempt used typed interval')
  eq(x.state.autoSync.enabled, false, 'failed save leaves backend automatic sync off')
  eq(x.state.autoSync.intervalMinutes, 0, 'failed save leaves backend interval unchanged')
  eq(root().props['data-enabled'], 'false', 'UI does not falsely switch on after failure')
  includes(textOf(root().children), x.D.accountAutoSyncOff, 'off state copy remains after failure')
  eq(x.runtime.elements().find(inputPred).props.value, '45', 'typed draft retained for retry')
  assert(notice(), 'failure notice shown')
  includes(textOf(notice().children), x.D.errorNetwork, 'network failure reason shown')
  excludes(textOf(notice().children), x.D.accountAutoSyncSaved, 'failure never claims saved')
  reject = false
  await click(x, by('data-auto-sync-action', 'save'), 'retry save interval')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(autoSaves().length, 2, 'retry sends settings write again')
  eq(x.state.autoSync.enabled, true, 'retry enables backend automatic sync')
  eq(x.state.autoSync.intervalMinutes, 45, 'retry saves typed interval')
  eq(root().props['data-enabled'], 'true', 'UI reads back enabled after retry')
  includes(textOf(root().children), x.D.accountAutoSyncOn.replace('{minutes}', '45'), 'on-state shows saved interval after retry')
  eq(x.runtime.elements().find(inputPred).props.value, '45', 'input stays at saved value')
  includes(textOf(notice().children), x.D.accountAutoSyncSaved, 'success notice shown after retry')
})

async function openAiProfile(x, feature) {
  const pred = (el) => el.tag === 'details' && el.props['data-ai-profile'] === feature
  const handled = x.runtime.callHandler(pred, 'onToggle', { currentTarget: { open: true }, target: { open: true } })
  assert(handled, 'AI details toggle handler exists for ' + feature)
  await x.runtime.settle(x.root)
  await new Promise((resolve) => setTimeout(resolve, 12))
  return x.runtime.settle(x.root)
}

async function closeAiProfile(x, feature) {
  const pred = (el) => el.tag === 'details' && el.props['data-ai-profile'] === feature
  const handled = x.runtime.callHandler(pred, 'onToggle', { currentTarget: { open: false }, target: { open: false } })
  assert(handled, 'AI details close handler exists for ' + feature)
  await x.runtime.settle(x.root)
  return x.runtime.settle(x.root)
}

await test('AI 设置: 展开才加载；默认提示词全文只读；编辑校验/保存/取消/恢复默认，失败保留草稿', async () => {
  let reject = false
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (reject && action === 'set_settings' && payload && payload.editorial) return { __handled: true, value: { ok: false, error: { code: 'AI_REJECTED', message: '模拟拒绝' } } }
      return null
    }
  })
  await settleWriteUi(x)
  eq(x.state.aiCalls, 0, 'AI settings are not fetched before the profile is expanded')
  let html = await openAiProfile(x, 'assessment')
  eq(x.state.aiCalls, 1, 'first expand fetches AI settings once')
  const textarea = (field) => (el) => el.tag === 'textarea' && el.props['data-ai-field'] === 'prompt-' + field
  const promptBtn = (action, field) => (el) => el.tag === 'button' && el.props['data-ai-action'] === action && el.props['data-ai-prompt'] === field
  const promptBadge = (field) => x.runtime.elements().find((el) => el.props && el.props['data-ai-prompt-badge'] === field)
  const promptNotice = (field) => x.runtime.elements().find((el) => el.props && el.props['data-ai-prompt-notice'] === field)
  const promptError = (field) => x.runtime.elements().find((el) => el.props && el.props['data-ai-prompt-error'] === field)
  const editorialSaves = () => callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.editorial)
  let sys = x.runtime.elements().find(textarea('system'))
  let usr = x.runtime.elements().find(textarea('user'))
  assert(sys && usr, 'both prompt textareas rendered')
  eq(sys.props.value, 'ASSESS_SYSTEM_DEFAULT 全文', 'system prompt shows the full server default')
  eq(usr.props.value, 'ASSESS_USER_DEFAULT {{evidenceJson}}', 'user prompt shows the full server default with placeholder')
  eq(sys.props.readOnly, true, 'system default is read-only before choosing edit')
  eq(usr.props.readOnly, true, 'user default is read-only before choosing edit')
  eq(usr.props['aria-readonly'], 'true', 'user prompt exposes readonly semantics')
  eq(usr.props['data-ai-prompt-mode'], 'default', 'prompt mode is default')
  eq(promptBadge('user').props['data-custom'], 'false', 'default prompt badge is not custom')
  includes(textOf(promptBadge('user').children), x.D.aiPromptDefault, 'badge names default prompt')
  eq(x.runtime.elements().filter((el) => el.tag === 'button' && el.props['data-ai-action'] === 'reset-prompt').length, 0, 'default prompts do not offer reset')
  await click(x, promptBtn('edit-prompt', 'user'), 'edit user prompt')
  usr = x.runtime.elements().find(textarea('user'))
  eq(usr.props.readOnly, false, 'editing makes the prompt editable')
  eq(usr.props['aria-readonly'], 'false', 'editing clears readonly semantics')
  eq(usr.props['data-ai-prompt-mode'], 'editing', 'mode becomes editing')
  await change(x, textarea('user'), '   ', 'blank prompt')
  await click(x, promptBtn('save-prompt', 'user'), 'save blank prompt')
  html = await settleWriteUi(x)
  eq(editorialSaves().length, 0, 'blank prompt never calls set_settings')
  assert(promptError('user'), 'blank prompt error shown')
  includes(textOf(promptError('user').children), x.D.aiPromptEmpty, 'blank prompt error explains requirement')
  eq(x.runtime.elements().find(textarea('user')).props['data-ai-prompt-mode'], 'editing', 'blank prompt stays in editing mode')
  const customText = '自定义用户提示：{{evidenceJson}} 必须保留引用'
  await change(x, textarea('user'), customText, 'custom prompt text')
  await click(x, promptBtn('save-prompt', 'user'), 'save custom prompt')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(editorialSaves().length, 1, 'valid prompt save calls set_settings once')
  eq(JSON.stringify(editorialSaves()[0].payload), JSON.stringify({ editorial: { assessment: { prompt: { user: customText } } } }), 'prompt save carries only the edited assessment user field')
  usr = x.runtime.elements().find(textarea('user'))
  eq(usr.props.value, customText, 'saved custom prompt shown')
  eq(usr.props.readOnly, true, 'saved prompt returns to read-only')
  eq(usr.props['data-ai-prompt-mode'], 'custom', 'mode becomes custom')
  eq(promptBadge('user').props['data-custom'], 'true', 'custom badge shown')
  includes(textOf(promptBadge('user').children), x.D.aiPromptCustom, 'badge names custom prompt')
  assert(promptNotice('user'), 'prompt saved notice shown')
  includes(textOf(promptNotice('user').children), x.D.aiPromptSaved, 'save confirmation shown')
  eq(find(x, promptBtn('reset-prompt', 'user'), 'reset custom prompt').props.disabled, false, 'custom prompt offers reset')
  await click(x, promptBtn('edit-prompt', 'system'), 'edit system prompt')
  await change(x, textarea('system'), '应被取消丢弃的系统草稿', 'dirty system draft')
  html = await click(x, promptBtn('cancel-prompt', 'system'), 'cancel system edit')
  sys = x.runtime.elements().find(textarea('system'))
  eq(sys.props.value, 'ASSESS_SYSTEM_DEFAULT 全文', 'cancel restores the displayed prompt')
  eq(sys.props.readOnly, true, 'cancel returns to read-only')
  eq(sys.props['data-ai-prompt-mode'], 'default', 'cancel returns to default mode')
  eq(editorialSaves().length, 1, 'cancel sends no settings request')
  await click(x, promptBtn('reset-prompt', 'user'), 'reset user prompt to default')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(editorialSaves().length, 2, 'reset sends one settings request')
  eq(JSON.stringify(editorialSaves()[1].payload), JSON.stringify({ editorial: { assessment: { prompt: { user: null } } } }), 'reset sends explicit null for the one field')
  usr = x.runtime.elements().find(textarea('user'))
  eq(usr.props.value, 'ASSESS_USER_DEFAULT {{evidenceJson}}', 'reset displays full default again')
  eq(usr.props.readOnly, true, 'reset prompt is read-only')
  eq(usr.props['data-ai-prompt-mode'], 'default', 'reset returns to default mode')
  eq(promptBadge('user').props['data-custom'], 'false', 'reset clears custom badge')
  eq(x.runtime.elements().filter((el) => el.tag === 'button' && el.props['data-ai-action'] === 'reset-prompt').length, 0, 'reset action hidden again for default prompt')
  includes(textOf(promptNotice('user').children), x.D.aiPromptResetDone, 'reset confirmation shown')
  reject = true
  await click(x, promptBtn('edit-prompt', 'user'), 'edit for failing save')
  await change(x, textarea('user'), '失败后仍要保留的草稿', 'failing prompt draft')
  await click(x, promptBtn('save-prompt', 'user'), 'save prompt rejected')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(editorialSaves().length, 3, 'failed save attempted once')
  assert(promptError('user'), 'prompt save failure shown inline')
  includes(textOf(promptError('user').children), x.D.aiPromptSaveFailed, 'failure uses prompt-save copy')
  usr = x.runtime.elements().find(textarea('user'))
  eq(usr.props['data-ai-prompt-mode'], 'editing', 'failed save stays in editing mode')
  eq(usr.props.value, '失败后仍要保留的草稿', 'failed save retains typed draft')
  eq(usr.props.readOnly, false, 'failed prompt remains editable for retry')
  eq(usr.props.disabled, false, 'failed prompt is no longer busy')
  eq(promptBadge('user').props['data-custom'], 'false', 'failed save leaves saved mode unchanged')
  reject = false
  await click(x, promptBtn('save-prompt', 'user'), 'retry save prompt')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(editorialSaves().length, 4, 'retry attempts save again')
  eq(JSON.stringify(editorialSaves()[3].payload), JSON.stringify({ editorial: { assessment: { prompt: { user: '失败后仍要保留的草稿' } } } }), 'retry sends retained draft')
  usr = x.runtime.elements().find(textarea('user'))
  eq(usr.props.value, '失败后仍要保留的草稿', 'retried prompt shown as saved')
  eq(usr.props.readOnly, true, 'retried prompt returns to read-only')
  eq(promptBadge('user').props['data-custom'], 'true', 'retried prompt becomes custom')
  eq(promptError('user'), undefined, 'error cleared after success')
  includes(textOf(promptNotice('user').children), x.D.aiPromptSaved, 'success confirmation after retry')
})

await test('AI 设置: 模型/思考强度下拉跟随与自定义；保存带正确模型补丁，失败保留草稿，团队不可用时禁选且不误改', async () => {
  let reject = false
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (reject && action === 'set_settings' && payload && payload.editorial) return { __handled: true, value: { ok: false, error: { code: 'AI_REJECTED', message: '模拟拒绝' } } }
      return null
    }
  })
  await settleWriteUi(x)
  let html = await openAiProfile(x, 'assessment')
  const select = (field) => (el) => el.tag === 'select' && el.props['data-ai-field'] === field
  const modelStatus = () => x.runtime.elements().find((el) => el.props && el.props['data-ai-model-status'] === 'true')
  const summaryBadge = () => x.runtime.elements().find((el) => el.props && el.props['data-ai-summary'] === 'assessment')
  const modelSaves = () => callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.editorial && call.payload.editorial.assessment && call.payload.editorial.assessment.model)
  eq(x.runtime.elements().find(select('provider')).props.value, '__host_default__', 'provider starts on host default')
  eq(x.runtime.elements().find(select('model')).props.value, '__host_model__', 'model shows host-follow sentinel')
  eq(x.runtime.elements().find(select('model')).props.disabled, true, 'model select disabled while following host')
  eq(x.runtime.elements().find(select('reasoning')).props.disabled, true, 'reasoning select disabled while following host')
  includes(textOf(modelStatus().children), x.D.aiFollowHostBadge, 'host-default badge shown initially')
  includes(textOf(summaryBadge().children), x.D.aiSummaryHost, 'summary says host default')
  const teamPred = (el) => el.tag === 'input' && el.props['data-ai-field'] === 'team-collaboration'
  let team = x.runtime.elements().find(teamPred)
  assert(team, 'team checkbox rendered')
  eq(team.props.disabled, true, 'team checkbox disabled when host reports unavailable')
  eq(team.props.checked, false, 'unavailable team is not shown checked')
  let teamReason = x.runtime.elements().find((el) => el.props && el.props['data-ai-team-reason'] === 'true')
  includes(textOf(teamReason.children), x.D.aiTeamUnavailable.replace('{reason}', x.state.ai.capabilities.teamCollaboration.reason), 'unavailable reason uses server reason')
  const perm = x.runtime.elements().find((el) => el.props && el.props['data-ai-permission'] === 'workspace-write')
  assert(perm, 'fixed workspace permission shown')
  includes(textOf(perm.children), 'workspace-write', 'workspace-write permission named')
  includes(textOf(perm.children), x.D.aiWorkspacePermission, 'fixed-permission explanation shown')
  includes(textOf(perm.children), x.state.ai.capabilities.workspaceWrite.reason, 'workspace unavailable reason shown')
  includes(textOf(x.runtime.elements().find((el) => el.props && el.props['data-ai-team-cost'] === 'true').children), x.D.aiTeamCostNote, 'team cost note shown')
  await change(x, select('provider'), 'magpie', 'choose custom provider')
  await settleWriteUi(x)
  eq(x.runtime.elements().find(select('model')).props.value, 'model-a', 'custom provider selects its first model')
  eq(x.runtime.elements().find(select('model')).props.disabled, false, 'custom provider enables model select')
  eq(x.runtime.elements().find(select('reasoning')).props.disabled, false, 'custom model enables reasoning select')
  eq(x.runtime.elements().find(select('reasoning')).props.value, '', 'custom reasoning starts at model-default sentinel')
  await change(x, select('model'), 'model-b', 'choose second model')
  await settleWriteUi(x)
  eq(x.runtime.elements().find(select('model')).props.value, 'model-b', 'model choice updated')
  eq(x.runtime.elements().find(select('reasoning')).props.value, '', 'changing model resets effort to model default')
  await change(x, select('reasoning'), 'high', 'choose high reasoning')
  await settleWriteUi(x)
  eq(x.runtime.elements().find(select('reasoning')).props.value, 'high', 'effort choice updated')
  reject = true
  await click(x, by('data-ai-action', 'save-model'), 'save custom model rejected')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(modelSaves().length, 1, 'failed model save attempted once')
  const err = x.runtime.elements().find((el) => el.props && el.props['data-ai-error'] === 'model')
  assert(err, 'model error shown inline')
  includes(textOf(err.children), x.D.aiModelSaveFailed, 'failure uses model-save copy')
  includes(textOf(modelStatus().children), x.D.aiFollowHostBadge, 'failed save does not falsely mark custom model saved')
  includes(textOf(summaryBadge().children), x.D.aiSummaryHost, 'summary remains host default after failure')
  eq(x.runtime.elements().find(select('provider')).props.value, 'magpie', 'provider draft retained after failure')
  eq(x.runtime.elements().find(select('model')).props.value, 'model-b', 'model draft retained after failure')
  eq(x.runtime.elements().find(select('reasoning')).props.value, 'high', 'effort draft retained after failure')
  reject = false
  await click(x, by('data-ai-action', 'save-model'), 'retry save custom model')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(modelSaves().length, 2, 'retry sends model save again')
  let patch = modelSaves()[1].payload.editorial.assessment
  eq(JSON.stringify(patch), JSON.stringify({ model: { provider: 'magpie', model: 'model-b', reasoningEffort: 'high' } }), 'custom model patch contains provider/model/effort and no unavailable team flag')
  eq(x.state.ai.settings.assessment.model.provider, 'magpie', 'backend mock stored custom provider')
  eq(x.state.ai.settings.assessment.model.model, 'model-b', 'backend mock stored custom model')
  eq(x.state.ai.settings.assessment.model.reasoningEffort, 'high', 'backend mock stored custom effort')
  includes(textOf(modelStatus().children), x.D.aiCustomBadge, 'custom badge shown after save')
  includes(textOf(summaryBadge().children), x.D.aiSummaryCustom.replace('{model}', 'model-b'), 'summary shows saved custom model')
  includes(html, 'data-ai-saved="model"', 'saved marker shown')
  assert(x.runtime.elements().find((el) => el.props && el.props['data-ai-error'] === 'model') === undefined, 'model error cleared after success')
  await change(x, select('provider'), '__host_default__', 'return to host default')
  await settleWriteUi(x)
  eq(x.runtime.elements().find(select('model')).props.disabled, true, 'host-follow disables model select again')
  eq(x.runtime.elements().find(select('reasoning')).props.disabled, true, 'host-follow disables reasoning select again')
  await click(x, by('data-ai-action', 'save-model'), 'save host-default assessment')
  await new Promise((resolve) => setTimeout(resolve, 15))
  html = await settleWriteUi(x)
  eq(modelSaves().length, 3, 'host-default save sent')
  patch = modelSaves()[2].payload.editorial.assessment
  eq(JSON.stringify(patch), JSON.stringify({ model: { provider: null, model: null, reasoningEffort: null } }), 'follow-host assessment sends explicit nulls without team override')
  includes(textOf(modelStatus().children), x.D.aiFollowHostBadge, 'badge returns to host default')
  includes(textOf(summaryBadge().children), x.D.aiSummaryHost, 'summary returns to host default')
})

await test('AI 设置: 宿主可用时团队协作可显式勾选并随模型保存；synthesis 跟随宿主时继承宿主思考等级并保存 null 等级', async () => {
  const ai = {
    settings: {
      assessment: { model: { provider: null, model: null, reasoningEffort: null }, teamCollaboration: false, prompt: { system: null, user: null } },
      synthesis: { model: { provider: null, model: null, reasoningEffort: null }, teamCollaboration: false, prompt: { system: null, user: null } }
    },
    providers: [{ id: 'magpie', name: 'Magpie', models: [{ id: 'model-a', name: 'Model A', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } }] }],
    hostDefault: { provider: 'magpie', model: 'model-a', reasoningEffort: 'high' },
    catalog: { ok: true, code: null, message: null, errors: [] },
    defaults: { assessment: { system: 'ASSESS_SYSTEM_DEFAULT 全文', user: 'ASSESS_USER_DEFAULT {{evidenceJson}}' }, synthesis: { system: 'SYNTH_SYSTEM_DEFAULT 全文', user: 'SYNTH_USER_DEFAULT {{evidenceJson}}' } },
    stages: ['assessment', 'synthesis'],
    capabilities: { teamCollaboration: { available: true, reason: '宿主团队运行可用' }, workspaceWrite: { available: true, permission: 'workspace-write', reason: '工作区可写' }, model: { available: true }, web: { available: true } }
  }
  const x = await fresh({ ui: { page: 'settings' }, ai })
  await settleWriteUi(x)
  await openAiProfile(x, 'assessment')
  const teamPred = (el) => el.tag === 'input' && el.props['data-ai-field'] === 'team-collaboration'
  let team = x.runtime.elements().find(teamPred)
  eq(team.props.disabled, false, 'team checkbox enabled when host reports available')
  eq(team.props.checked, false, 'team checkbox not prechecked')
  let teamReason = x.runtime.elements().find((el) => el.props && el.props['data-ai-team-reason'] === 'true')
  includes(textOf(teamReason.children), x.D.aiTeamAvailableNote, 'available note shown')
  const toggled = x.runtime.callHandler(teamPred, 'onChange', { target: { checked: true } })
  assert(toggled, 'team checkbox change handled')
  await settleWriteUi(x)
  eq(x.runtime.elements().find(teamPred).props.checked, true, 'team checkbox can be checked')
  await click(x, by('data-ai-action', 'save-model'), 'save assessment with team collaboration')
  await new Promise((resolve) => setTimeout(resolve, 15))
  await settleWriteUi(x)
  const assessmentSaves = callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.editorial && call.payload.editorial.assessment && call.payload.editorial.assessment.model)
  eq(assessmentSaves.length, 1, 'assessment model save sent')
  let patch = assessmentSaves[0].payload.editorial.assessment
  eq(JSON.stringify(patch.model), JSON.stringify({ provider: null, model: null, reasoningEffort: null }), 'host-follow assessment model uses nulls')
  eq(patch.teamCollaboration, true, 'team collaboration explicitly saved true')
  eq(Object.keys(patch).sort().join(','), 'model,teamCollaboration', 'assessment patch contains only model and team flag')
  eq(x.state.ai.settings.assessment.teamCollaboration, true, 'backend mock stored enabled team collaboration')
  await closeAiProfile(x, 'assessment')
  let html = await openAiProfile(x, 'synthesis')
  eq(x.state.aiCalls, 2, 'each profile loads AI settings once when first expanded')
  const select = (field) => (el) => el.tag === 'select' && el.props['data-ai-field'] === field
  eq(x.runtime.elements().find(select('provider')).props.value, '__host_default__', 'synthesis starts following host')
  eq(x.runtime.elements().find(select('reasoning')).props.value, '__follow_effort__', 'synthesis effort select follows host/default')
  eq(x.runtime.elements().find(select('reasoning')).props.disabled, true, 'synthesis effort not editable while following host')
  includes(html, x.D.aiEffortFollowHostNamed.replace('{effort}', 'high'), 'synthesis copy names the host current high effort instead of forcing low')
  includes(html, 'SYNTH_SYSTEM_DEFAULT 全文', 'synthesis shows its own default prompt full text')
  team = x.runtime.elements().find(teamPred)
  eq(team.props.disabled, false, 'synthesis team checkbox also available')
  eq(team.props.checked, false, 'assessment team selection does not leak into synthesis')
  await click(x, by('data-ai-action', 'save-model'), 'save synthesis host-default model')
  await new Promise((resolve) => setTimeout(resolve, 15))
  await settleWriteUi(x)
  const synthesisSaves = callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.editorial && call.payload.editorial.synthesis && call.payload.editorial.synthesis.model)
  eq(synthesisSaves.length, 1, 'synthesis model save sent')
  patch = synthesisSaves[0].payload.editorial.synthesis
  eq(JSON.stringify(patch.model), JSON.stringify({ provider: null, model: null, reasoningEffort: null }), 'follow-host synthesis saves null effort like assessment, so the host selection is inherited')
  eq(patch.teamCollaboration, false, 'synthesis team flag saved independently as false')
  eq(x.state.ai.settings.synthesis.model.reasoningEffort, null, 'backend synthesis effort stays unspecified while following host')
  eq(x.state.ai.settings.synthesis.teamCollaboration, false, 'synthesis team flag remains false')
  eq(x.state.ai.settings.assessment.teamCollaboration, true, 'assessment team flag remains true')
})


await test('账号写入界面: 刷新结果截断与失败分别给出诚实提示，失败不冒充刷新成功', async () => {
  let mode = 'truncated'
  const { x } = await mountWriteUi({
    api: async (action) => {
      if (action === 'sync_favorites') {
        if (mode === 'truncated') return { __handled: true, value: { ok: true, collections: [], truncated: true, syncedAt: '2026-12-18T03:30:00.000Z' } }
        const error = new Error('offline')
        error.code = 'NETWORK'
        throw error
      }
      return null
    }
  })
  let html = await click(x, textButton(x.D.accountWriteRefresh), 'refresh truncated')
  html = await settleWriteUi(x)
  includes(html, x.D.accountWritePartialList, 'truncated refresh warns about partial list')
  excludes(html, x.D.accountWriteRefreshDone, 'truncated refresh is not reported as fully done')
  mode = 'error'
  html = await click(x, textButton(x.D.accountWriteRefresh), 'refresh failing')
  html = await settleWriteUi(x)
  includes(html, x.D.accountWriteRefreshFailed, 'refresh failure heading')
  includes(html, x.D.accountWriteRefreshStale, 'stale list warning')
  includes(html, x.D.errorNetwork, 'network reason')
  excludes(html, x.D.accountWriteRefreshDone, 'failure does not claim refreshed')
})

await test('账号写入界面: 未登录或通道不支持时所有写按钮禁用并解释原因；刷新结果仍可用于只读刷新', async () => {
  let mount = await mountWriteUi({ supportedActions: [], enableWrites: true })
  let { x } = mount
  let html = await settleWriteUi(x)
  includes(html, x.D.accountWriteUnsupported, 'unsupported explanation')
  for (const label of [x.D.accountWriteCreate, x.D.accountWriteFavorite, x.D.accountWriteMove, x.D.accountWriteRename, x.D.accountWriteDelete]) {
    // 写操作卡的标题按钮与提交按钮可能同名（如「删除收藏夹」）；这里只检查提交按钮。
    const btn = x.runtime.findClickable((el) => el.tag === 'button' && el.props['data-write-toggle-button'] === undefined && textOf(el.children).replace(/\s+/g, ' ').trim() === label)
    assert(btn, label + ' submit button rendered')
    eq(btn.props.disabled, true, label + ' disabled when unsupported')
  }
  eq(find(x, textButton(x.D.accountWriteRefresh), 'refresh').props.disabled, false, 'read refresh stays available')
  mount = await mountWriteUi({
    supportedActions: [],
    enableWrites: false,
    account: { authenticated: false, auth: { authenticated: false }, collections: [] }
  })
  x = mount.x
  html = await settleWriteUi(x)
  includes(html, x.D.accountWriteAuthRequired, 'signed-out explanation')
  eq(find(x, textButton(x.D.accountWriteRefresh), 'refresh signed out').props.disabled, false, 'read refresh available signed out')
  eq(x.runtime.elements().find(selectByAria(x.D.accountWritePickVideo)).props.disabled, true, 'video select disabled signed out')
})

// ---------------------------------------------------------------------------
// G · 收录判断、多信源与未收录（0.10.0）
// ---------------------------------------------------------------------------

const editorialSwitch = (key) => (el) => el.tag === 'button' && el.props['data-setting'] === key
const editorialRadio = (id) => (el) => el.tag === 'input' && el.props['data-setting'] === 'editorialTier' && el.props.value === id
const editorialNode = (x, id) => x.runtime.elements().find((el) => el.tag === 'button' && el.props['data-setting'] === id)
const editorialThresholdPred = (el) => el.tag === 'input' && el.props['data-setting'] === 'editorialThreshold'
const editorialThresholdInput = (x) => x.runtime.elements().find(editorialThresholdPred)
const editorialSaves = (x) => callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.editorial)

await test('收录设置: 默认两开/basic/阈值60，模型自带搜索使三档可选；逐项保存且不清兄弟字段', async () => {
  const x = await fresh({})
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  includes(html, 'data-group="editorial"', 'editorial group rendered')
  includes(html, x.D.pbiEditorialModelOn.replace('{provider}', 'magpie').replace('{model}', 'qwenwork/deepseek-flash'), 'shows the real default route instead of a credential')
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'true', 'assessment is on by default')
  eq(editorialNode(x, 'editorialSynthesis').props['aria-checked'], 'true', 'synthesis is on by default')
  eq(x.runtime.elements().find(editorialRadio('basic')).props.checked, true, 'basic is the default tier')
  eq(x.runtime.elements().find(editorialRadio('basic')).props.disabled, false, 'basic selectable')
  eq(x.runtime.elements().find(editorialRadio('community')).props.disabled, false, 'community selectable')
  eq(x.runtime.elements().find(editorialRadio('web')).props.disabled, false, 'web is selectable through the default model built-in search')
  includes(html, 'data-editorial-web-note="true"', 'new web semantics are explained')
  includes(html, x.D.pbiEditorialWebNote, 'model-reported unverified external sources copy present')
  excludes(html, 'data-editorial-web-warning="true"', 'no retired host-web-missing warning')
  includes(html, x.D.pbiEditorialThreshold.replace('{threshold}', '60'), 'current threshold 60 shown')
  includes(html, x.D.pbiEditorialAssessDesc.replace('{threshold}', '60'), 'assessment description uses the live threshold')
  const threshold = editorialThresholdInput(x)
  eq(threshold.props.type, 'number', 'threshold uses a numeric input')
  eq(threshold.props.min, 0)
  eq(threshold.props.max, 100)
  eq(threshold.props.step, 1)
  eq(threshold.props.value, '60', 'default threshold shown in the input')
  eq(threshold.props.disabled, false, 'threshold editable with an available model')
  eq(editorialNode(x, 'editorialThresholdSave').props.disabled, false, 'threshold save available')
  includes(html, 'data-nc-empty="true"', 'an empty read-only not-collected list is honest')
  const reads = callsOf(x, 'list_assessments')
  eq(reads.length, 1, 'not-collected list read once on mount')
  eq(reads[0].payload.limit, 200, 'read-only list asks for the bounded page')

  html = await click(x, editorialSwitch('editorialAssessment'), 'turn assessment off')
  let saves = editorialSaves(x)
  eq(saves.length, 1, 'one editorial save')
  eq(saves[0].payload.editorial.assessment.enabled, false, 'assessment patch only names its enabled field')
  eq(saves[0].payload.editorial.synthesis, undefined, 'saving one switch does not overwrite the other section')
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'false', 'switch flips only after the save resolves')
  eq(x.state.editorial.assessment.enabled, false, 'mock backend persisted assessment off')
  eq(x.state.editorial.synthesis.enabled, true, 'synthesis stayed on')
  eq(x.state.editorial.assessment.threshold, 60, 'threshold stayed 60')

  html = await click(x, editorialSwitch('editorialAssessment'), 'turn assessment back on')
  saves = editorialSaves(x)
  eq(saves.length, 2)
  eq(saves[1].payload.editorial.assessment.enabled, true)
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'true')

  html = await click(x, editorialSwitch('editorialSynthesis'), 'turn synthesis off')
  saves = editorialSaves(x)
  eq(saves.length, 3)
  eq(saves[2].payload.editorial.synthesis.enabled, false)
  eq(x.state.editorial.synthesis.enabled, false)
  eq(x.state.editorial.assessment.enabled, true, 'assessment stayed on')
  for (const id of ['basic', 'community', 'web']) {
    eq(x.runtime.elements().find(editorialRadio(id)).props.disabled, true, 'tier ' + id + ' inert while synthesis is off')
  }

  html = await click(x, editorialSwitch('editorialSynthesis'), 'turn synthesis back on')
  saves = editorialSaves(x)
  eq(saves.length, 4)
  eq(saves[3].payload.editorial.synthesis.enabled, true)
  for (const id of ['basic', 'community', 'web']) {
    eq(x.runtime.elements().find(editorialRadio(id)).props.disabled, false, 'tier ' + id + ' enabled with a capable default model')
  }
  eq(x.runtime.elements().find(editorialRadio('basic')).props.checked, true, 'basic remained selected')

  html = await change(x, editorialRadio('community'), 'community', 'community tier')
  saves = editorialSaves(x)
  eq(saves[4].payload.editorial.synthesis.tier, 'community', 'tier patch only names the chosen tier')
  eq(x.runtime.elements().find(editorialRadio('community')).props.checked, true, 'community radio checked')
  eq(x.state.editorial.synthesis.tier, 'community', 'backend persisted tier')
  eq(x.state.editorial.assessment.enabled, true, 'tier save kept assessment on')
  eq(x.state.editorial.assessment.threshold, 60, 'tier save kept threshold')

  html = await change(x, editorialRadio('web'), 'web', 'web tier')
  saves = editorialSaves(x)
  eq(saves.length, 6, 'web tier saved')
  eq(saves[5].payload.editorial.synthesis.tier, 'web')
  eq(x.runtime.elements().find(editorialRadio('web')).props.checked, true)
  eq(x.state.editorial.synthesis.tier, 'web')
  eq(x.state.editorial.assessment.enabled, true)
})

await test('收录设置: 阈值非法输入内联阻止不发请求；合法值仅在返回确认后同步并保留同组开关/档位', async () => {
  const x = await fresh({})
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  for (const raw of ['101', '-1', '0.5', 'abc', '']) {
    await change(x, editorialThresholdPred, raw, 'invalid threshold ' + JSON.stringify(raw))
    html = await click(x, editorialSwitch('editorialThresholdSave'), 'reject invalid threshold ' + JSON.stringify(raw))
    includes(html, 'data-editorial-threshold-error="true"', 'inline threshold error for ' + JSON.stringify(raw))
    includes(html, x.D.pbiEditorialThresholdInvalid, 'invalid threshold explanation')
    eq(editorialThresholdInput(x).props.value, raw, 'invalid draft is kept for correction')
    eq(editorialSaves(x).length, 0, 'invalid threshold never sends set_settings')
  }
  html = await change(x, editorialThresholdPred, '85', 'valid threshold draft')
  excludes(html, 'data-editorial-threshold-error="true"', 'editing clears the previous inline error')
  eq(editorialSaves(x).length, 0, 'draft alone does not save')
  eq(editorialNode(x, 'editorialThresholdSave').props.disabled, false)

  html = await click(x, editorialSwitch('editorialThresholdSave'), 'save threshold')
  let saves = editorialSaves(x)
  eq(saves.length, 1, 'one threshold save')
  eq(JSON.stringify(saves[0].payload.editorial), JSON.stringify({ assessment: { threshold: 85 } }), 'payload only patches assessment.threshold')
  eq(x.state.editorial.assessment.threshold, 85, 'backend persisted the threshold')
  eq(x.state.editorial.assessment.enabled, true, 'threshold save kept assessment enabled')
  eq(x.state.editorial.synthesis.enabled, true, 'threshold save kept synthesis enabled')
  eq(x.state.editorial.synthesis.tier, 'basic', 'threshold save kept basic tier')
  eq(editorialThresholdInput(x).props.value, '85', 'input reflects the confirmed server value')
  includes(html, x.D.pbiEditorialThreshold.replace('{threshold}', '85'), 'headline shows the new threshold')
  includes(html, x.D.pbiEditorialAssessDesc.replace('{threshold}', '85'), 'assessment copy uses the new threshold')
  eq(x.runtime.elements().find(editorialRadio('basic')).props.checked, true)
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'true')
  eq(editorialNode(x, 'editorialSynthesis').props['aria-checked'], 'true')
})

await test('收录设置: 阈值保存失败保留草稿与原服务端值并显示错误，重试成功后同步', async () => {
  let failOnce = true
  const x = await fresh({
    api: async (action, payload) => {
      if (action === 'set_settings' && payload && payload.editorial && payload.editorial.assessment && payload.editorial.assessment.threshold === 33 && failOnce) {
        failOnce = false
        return { __handled: true, value: { ok: false, error: { code: 'SETTINGS_REJECTED', message: '模拟阈值保存失败' } } }
      }
      return null
    },
  })
  await openSettings(x)
  await x.runtime.settle(x.root)
  await change(x, editorialThresholdPred, '33', 'threshold draft 33')
  let html = await click(x, editorialSwitch('editorialThresholdSave'), 'attempt to save threshold')
  eq(editorialSaves(x).length, 1, 'save was attempted')
  eq(editorialSaves(x)[0].payload.editorial.assessment.threshold, 33)
  eq(x.state.editorial.assessment.threshold, 60, 'backend threshold stays 60 after failure')
  eq(editorialThresholdInput(x).props.value, '33', 'failed save keeps the user draft for retry')
  includes(html, 'data-editorial-error="true"', 'threshold save error uses the alert slot')
  includes(html, x.D.pbiEditorialSaveFailed, 'generic save failure wording shown')
  excludes(html, 'data-editorial-saving="true"', 'busy indicator is cleared after failure')
  excludes(html, x.D.pbiEditorialThreshold.replace('{threshold}', '33'), 'headline does not claim the unsaved threshold')
  includes(html, x.D.pbiEditorialThreshold.replace('{threshold}', '60'), 'headline stays on the confirmed server threshold')
  eq(editorialNode(x, 'editorialThresholdSave').props.disabled, false, 'save can be retried')
  for (const id of ['basic', 'community', 'web']) {
    eq(x.runtime.elements().find(editorialRadio(id)).props.disabled, false, 'tier ' + id + ' still usable after failed threshold save')
  }

  html = await click(x, editorialSwitch('editorialThresholdSave'), 'retry saving threshold')
  eq(editorialSaves(x).length, 2, 'retry sends one more save')
  eq(x.state.editorial.assessment.threshold, 33, 'only the successful retry persists 33')
  eq(editorialThresholdInput(x).props.value, '33', 'confirmed value shown')
  excludes(html, 'data-editorial-error="true"', 'successful retry clears the error')
  includes(html, x.D.pbiEditorialThreshold.replace('{threshold}', '33'), 'headline follows the confirmed value')
})

await test('未收录: 读取失败可见可重试；低分与材料不足带分数/当时阈值/差值/缺项，刷新后出现新记录', async () => {
  const records = [
    { id: 'assess_ok', bvid: 'BV1done00001', part: 1, title: '已成文的视频', status: 'included', score: 86, threshold: 70, reasons: ['已收录'], missing: [], provider: 'magpie', model: 'qwenwork/deepseek-flash', tier: 'web', updatedAt: '2026-12-10T04:01:00.000Z' },
    { id: 'assess_low', bvid: 'BV1low000001', part: 1, title: '内容较浅的视频', status: 'not_worthy', score: 42, threshold: 70, reasons: ['步骤空泛', '缺少可复用的操作'], missing: [], provider: 'magpie', model: 'qwenwork/deepseek-flash', tier: 'web', updatedAt: '2026-12-10T04:02:00.000Z' },
    { id: 'assess_short', bvid: 'BV1short0001', part: 2, title: '材料不足的视频', status: 'insufficient', score: null, threshold: 70, reasons: ['现有材料不足以判断'], missing: ['可靠的实验数据', '完整步骤'], provider: 'magpie', model: 'qwenwork/deepseek-flash', tier: 'community', updatedAt: '2026-12-10T04:03:00.000Z' },
  ]
  let failOnce = true
  const x = await fresh({
    assessments: records,
    api: async (action) => {
      if (action === 'list_assessments' && failOnce) {
        failOnce = false
        return { __handled: true, value: { ok: false, error: { code: 'LIST_ASSESSMENTS_FAILED', message: '模拟读取失败' } } }
      }
      return null
    },
  })
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  includes(html, 'data-setting="notCollected"', 'not-collected panel present')
  includes(html, x.D.pbiNotCollectedFailed, 'failure has its own message')
  includes(html, '模拟读取失败', 'real error reason shown')
  excludes(html, 'data-nc-item="true"', 'failure does not show stale or invented rows')
  eq(callsOf(x, 'list_assessments').length, 1)
  includes(html, x.D.pbiNotCollectedLead, 'lead explains historical thresholds and that they can be adjusted')

  html = await click(x, (el) => el.tag === 'button' && el.props['data-nc-refresh'] === 'true', 'retry list assessments')
  eq(callsOf(x, 'list_assessments').length, 2)
  excludes(html, '模拟读取失败', 'retry clears the previous error')
  includes(html, 'data-assessment-id="assess_low"', 'the successful retry shows the stored low-score row')
  includes(html, 'data-assessment-id="assess_short"', 'the successful retry shows the stored insufficient row')
  excludes(html, 'data-assessment-id="assess_ok"', 'included records are not presented as not collected')
  includes(html, x.D.pbiNotCollectedScore.replace('{score}', '42').replace('{threshold}', '70').replace('{gap}', '28'), 'score, threshold in force at the time and gap are displayed')
  includes(html, x.D.pbiNotCollectedNoScore, 'an unscored insufficient record never claims zero')
  includes(html, '步骤空泛', 'reasons preserved')
  includes(html, '可靠的实验数据', 'missing material preserved')
  includes(html, 'BV1short0001 · P2', 'part is named for multi-part videos')

  // A later run adds a record; the panel only changes after an explicit refresh.
  x.state.assessments.push({ id: 'assess_new', bvid: 'BV1new000001', part: 1, title: '刚被判断不值得的视频', status: 'not_worthy', score: 38, threshold: 60, reasons: ['标题大于内容'], missing: [], provider: 'magpie', model: 'qwenwork/deepseek-flash', tier: 'basic', updatedAt: '2026-12-10T04:04:00.000Z' })
  html = await click(x, (el) => el.tag === 'button' && el.props['data-nc-refresh'] === 'true', 'refresh after a new run')
  eq(callsOf(x, 'list_assessments').length, 3)
  includes(html, 'data-assessment-id="assess_new"', 'new row appears on refresh')
  includes(html, x.D.pbiNotCollectedScore.replace('{score}', '38').replace('{threshold}', '60').replace('{gap}', '22'), 'new row uses its own threshold 60 and shows the 22-point gap')
})

await test('收录设置: 模型不可用默认禁用、已开启可关；旧宿主 web 标记不再禁用联网档，模型不可用时联网档不可选', async () => {
  const x = await fresh({
    editorial: { assessment: { enabled: true, threshold: 60 }, synthesis: { enabled: false, tier: 'basic' } },
    editorialCapabilities: { model: { available: false, provider: null, model: null }, web: { available: false, mode: 'model-builtin' }, threshold: 60 },
  })
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  includes(html, x.D.pbiEditorialModelOff, 'unavailable model is explained')
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'true')
  eq(editorialNode(x, 'editorialAssessment').props.disabled, false, 'an already-enabled switch may be turned off')
  eq(editorialNode(x, 'editorialSynthesis').props.disabled, true, 'a disabled switch cannot be turned on without a model')
  eq(editorialThresholdInput(x).props.disabled, true, 'threshold input is disabled when the model is unavailable')
  eq(editorialNode(x, 'editorialThresholdSave').props.disabled, true, 'threshold save is disabled when the model is unavailable')
  await click(x, editorialSwitch('editorialAssessment'), 'turn off assessment')
  eq(x.state.editorial.assessment.enabled, false)
  eq(editorialNode(x, 'editorialAssessment').props.disabled, true, 'now off and unavailable, it is locked')

  const y = await fresh({
    editorial: { assessment: { enabled: false, threshold: 60 }, synthesis: { enabled: true, tier: 'community' } },
    editorialCapabilities: { model: { available: true, provider: 'magpie', model: 'qwenwork/deepseek-flash' }, web: { available: false, mode: 'model-builtin' }, threshold: 60 },
  })
  await openSettings(y)
  html = await y.runtime.settle(y.root)
  excludes(html, 'data-editorial-web-warning="true"', 'retired host web capability warning is gone')
  includes(html, 'data-editorial-web-note="true"', 'new web explanation is present')
  includes(html, y.D.pbiEditorialWebNote, 'model built-in search wording present')
  eq(y.runtime.elements().find(editorialRadio('basic')).props.disabled, false)
  eq(y.runtime.elements().find(editorialRadio('community')).props.disabled, false)
  eq(y.runtime.elements().find(editorialRadio('web')).props.disabled, false, 'web no longer depends on host web capability')
  eq(y.runtime.elements().find(editorialRadio('community')).props.checked, true, 'existing community setting remains honest')
  await change(y, editorialRadio('web'), 'web', 'select web with model available')
  eq(y.state.editorial.synthesis.tier, 'web', 'web tier can be saved through the default model built-in search')
  eq(y.runtime.elements().find(editorialRadio('web')).props.checked, true, 'web radio becomes checked after save')

  const z = await fresh({
    editorial: { assessment: { enabled: false, threshold: 60 }, synthesis: { enabled: true, tier: 'community' } },
    editorialCapabilities: { model: { available: false, provider: null, model: null }, web: { available: false, mode: 'model-builtin' }, threshold: 60 },
  })
  await openSettings(z)
  await z.runtime.settle(z.root)
  eq(z.runtime.elements().find(editorialRadio('community')).props.checked, true)
  eq(z.runtime.elements().find(editorialRadio('web')).props.disabled, true, 'web is unavailable when the default model itself is unavailable')
  eq(z.runtime.elements().find(editorialRadio('basic')).props.disabled, false, 'current tier state remains visible')
})

await test('收录设置: 保存失败保留原值并显示错误，重试成功后才翻转', async () => {
  let failOnce = true
  const x = await fresh({
    editorial: { assessment: { enabled: false, threshold: 60 }, synthesis: { enabled: true, tier: 'basic' } },
    api: async (action, payload) => {
      if (action === 'set_settings' && payload && payload.editorial && failOnce) {
        failOnce = false
        return { __handled: true, value: { ok: false, error: { code: 'EDITORIAL_SETTINGS_REJECTED', message: '模拟保存失败' } } }
      }
      return null
    },
  })
  await openSettings(x)
  await x.runtime.settle(x.root)
  let html = await click(x, editorialSwitch('editorialAssessment'), 'attempt to enable assessment')
  eq(editorialSaves(x).length, 1, 'save was attempted')
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'false', 'failed save does not flip the controlled switch')
  eq(x.state.editorial.assessment.enabled, false, 'backend state stays off')
  includes(html, 'data-editorial-error="true"', 'save error has its own alert slot')
  includes(html, x.D.pbiEditorialSaveFailed, 'generic failure wording shown')
  excludes(html, 'data-editorial-saving="true"', 'busy indicator is cleared')
  eq(editorialNode(x, 'editorialAssessment').props.disabled, false, 'switch can be retried')

  html = await click(x, editorialSwitch('editorialAssessment'), 'retry enabling assessment')
  eq(editorialSaves(x).length, 2, 'retry sends one more save')
  eq(editorialNode(x, 'editorialAssessment').props['aria-checked'], 'true', 'only the successful retry flips it')
  eq(x.state.editorial.assessment.enabled, true)
  excludes(html, 'data-editorial-error="true"', 'successful retry clears the error')
})

await test('阅读引用: 评论与外部页作为无时间码证据展示，外链安全，只有引用的结论不出现播放入口', async () => {
  const reference = (id, kind, title, quote, url, level) => ({ id, kind, title, quote, sourceUrl: url, sourceLevel: level, provenance: 'unknown', fetchedAt: '2026-12-10T04:00:00.000Z', hash: 'sha256:' + id.padEnd(64, '0'), hashAlgorithm: 'reference-content-v1' })
  const x = await fresh({
    ui: { ...READ_VERIFIED, activeClaimId: 'claim_6', activeAnchorId: null, receiptOpen: true, marginOpen: true },
    noteMutator: (note) => {
      const next = JSON.parse(JSON.stringify(note))
      next.schemaVersion = 2
      next.references = [
        reference('ref_1', 'comment', '评论区讨论', '按这个大小切，受热比较均匀。', 'https://www.bilibili.com/video/BV1cZWu6ZENJ#reply-1', 'community'),
        reference('ref_2', 'external', '辣椒油温指南', '辣椒泡软以后下锅，油温更易控制。', 'https://example.org/pepper-guide', 'third_party'),
        reference('ref_3', 'external', '危险链接样本', '这条来源地址不是网页。', 'javascript:alert(1)', 'unknown'),
      ]
      next.claims.push({
        id: 'claim_6',
        text: '按这个大小切更容易受热均匀，油温合适时下锅更容易掌握火候。',
        cite: [],
        anchors: [],
        references: ['ref_1', 'ref_2', 'ref_3'],
        unresolved: false,
        pendingReason: null,
      })
      return next
    },
  })
  const html = await x.runtime.settle(x.root)
  const lists = x.runtime.elements().filter((el) => el.props && el.props['data-references'] === 'true')
  assert(lists.length >= 1, 'reference list rendered for the refs-only claim')
  const receipt = lists[lists.length - 1]
  const text = textOf(receipt.children)
  includes(text, x.D.pbiRefTitle, 'reference section heading')
  includes(text, x.D.pbiRefComment, 'comment kind label')
  includes(text, x.D.pbiRefExternal, 'external kind label')
  includes(text, '按这个大小切，受热比较均匀。', 'comment quote is preserved verbatim')
  includes(text, '辣椒泡软以后下锅，油温更易控制。', 'external quote is preserved verbatim')
  assert(!/\d{2}:\d{2}/.test(text), 'non-time references never display a timecode')
  const refEls = x.runtime.elements().filter((el) => el.props && el.props['data-ref-id'])
  const comment = refEls.find((el) => el.props['data-ref-id'] === 'ref_1')
  const external = refEls.find((el) => el.props['data-ref-id'] === 'ref_2')
  const unsafe = refEls.find((el) => el.props['data-ref-id'] === 'ref_3')
  assert(comment && external && unsafe, 'all three references rendered')
  eq(comment.props['data-ref-kind'], 'comment')
  eq(external.props['data-ref-kind'], 'external')
  const refLinks = x.runtime.elements().filter((el) => el.tag === 'a' && el.props && el.props['data-ref-url'] === 'true')
  eq(refLinks.length, 2, 'only http(s) references get an external link')
  assert(refLinks.some((el) => el.props.href === 'https://example.org/pepper-guide' && el.props.target === '_blank' && String(el.props.rel).includes('noopener')), 'safe external link opens in a new tab without opener')
  assert(!refLinks.some((el) => String(el.props.href).startsWith('javascript:')), 'javascript URL is never emitted as a link')
  const videoButtons = x.runtime.elements().filter((el) => el.tag === 'button' && el.props && el.props['data-proof-action'] === 'video')
  assert(videoButtons.every((el) => el.props.disabled === true), 'a refs-only claim never enables video playback')
  includes(html, 'data-state="verified"', 'a refs-only claim with evidence is not mislabeled pending')
})

// ---------------------------------------------------------------------------
// R · 语音转写设置（真实 hooks、真实定时器轮询、真实 effect 清理）
// ---------------------------------------------------------------------------

function speechHarness(initialTranscript) {
  const model = {
    transcript: Object.assign({ order: ['bilibili', 'local', 'cloud'], localProviderId: '', cloudProviderId: '', language: 'auto' }, initialTranscript || {}),
    statusCalls: 0,
    providers: [
      { id: 'sensevoice-local', name: 'SenseVoice 本地', location: 'host-local', source: 'host', requiresApiKey: false, languages: ['auto'], preparation: { phase: 'standby' } },
      { id: 'zhiku-whisper-tiny', name: 'Whisper Tiny（多语言，INT8）', location: 'host-local', source: 'zhiku', requiresApiKey: false, displaySize: '约 104 MB', sizeBytes: 103609903, languages: ['auto', 'zh', 'en', 'ja', 'ko'], note: '多语言短音频转写；CPU 推理，音频不出本机。', preparation: { phase: 'downloading', resource: 'tiny-decoder.int8.onnx', completedBytes: 42000000, totalBytes: 100000000 } },
      { id: 'zhiku-paraformer-zh-small', name: 'Paraformer 中文（小模型）', location: 'host-local', source: 'zhiku', requiresApiKey: false, displaySize: '约 82 MB', sizeBytes: 81904027, languages: ['auto'], note: '中文短音频转写，体积更小。', preparation: { phase: 'standby' } },
      { id: 'deepseek-asr', name: 'DeepSeek 云端语音', location: 'cloud', source: 'host', requiresApiKey: false, languages: ['auto'], preparation: { phase: 'unavailable', reason: 'sign-in-required' } },
      { id: 'zhiku-groq-whisper-turbo', name: 'Groq Whisper Large v3 Turbo', location: 'cloud', source: 'zhiku', requiresApiKey: true, displaySize: '', languages: ['auto', 'zh', 'en'], note: '云端语音转写，音频会发送到 Groq。', credential: { configured: false, source: null, writable: true }, preparation: { phase: 'unavailable', reason: 'api-key-required' } }
    ]
  }
  const provider = (id) => model.providers.find((item) => item.id === id)
  const snapshot = () => JSON.parse(JSON.stringify({ ok: true, available: true, providers: model.providers, selection: null, transcript: null }))
  const handled = (value) => ({ __handled: true, value })
  async function api(action, payload, state) {
    if (action === 'bootstrap') {
      state.settings.transcript = JSON.parse(JSON.stringify(model.transcript))
      state.speechControl = control
      return null
    }
    if (action === 'set_settings' && payload && payload.transcript) {
      Object.assign(model.transcript, payload.transcript)
      state.settings.transcript = JSON.parse(JSON.stringify(model.transcript))
      return handled({ ok: true, persisted: true, settings: { transcript: JSON.parse(JSON.stringify(model.transcript)) } })
    }
    if (action === 'speech_status') {
      model.statusCalls += 1
      return handled(snapshot())
    }
    if (action === 'speech_prepare') {
      const target = provider(payload.providerId)
      if (target) {
        target.preparation = target.preparation.phase === 'standby'
          ? { phase: 'waking' }
          : { phase: 'downloading', resource: 'tiny-decoder.int8.onnx', completedBytes: 0, totalBytes: 100000000 }
      }
      return handled(snapshot())
    }
    if (action === 'speech_cancel') {
      const target = provider(payload.providerId)
      if (target) target.preparation = { phase: 'cancelled' }
      return handled(snapshot())
    }
    if (action === 'speech_remove_model') {
      const target = provider(payload.providerId)
      if (target) target.preparation = { phase: 'unprepared' }
      return handled(snapshot())
    }
    if (action === 'speech_set_api_key') {
      const target = provider(payload.providerId)
      if (target) {
        target.credential = { configured: true, source: 'plugin', writable: true }
        target.preparation = { phase: 'ready' }
      }
      return handled(Object.assign(snapshot(), { updatedProviderId: payload.providerId }))
    }
    if (action === 'speech_clear_api_key') {
      const target = provider(payload.providerId)
      if (target) {
        target.credential = { configured: false, source: null, writable: true }
        target.preparation = { phase: 'unavailable', reason: 'api-key-required' }
      }
      return handled(Object.assign(snapshot(), { clearedProviderId: payload.providerId }))
    }
    return null
  }
  const control = {
    model,
    provider,
    setPhase(id, preparation) { provider(id).preparation = preparation }
  }
  return { api, model, control, provider, setPhase: control.setPhase }
}

function selectOf(x, setting) {
  return x.runtime.elements().find((el) => el.tag === 'select' && el.props['data-setting'] === setting)
}

function optionValues(x, setting) {
  const select = selectOf(x, setting)
  // runtime.elements() keeps host nodes; a select's vnode children carry the option values.
  return select ? (select.children || []).filter((child) => child && child.props && child.props.value !== undefined).map((child) => String(child.props.value)) : []
}

function hasElement(x, tag, pred) {
  return x.runtime.elements().some((el) => el.tag === tag && pred(el))
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

await test('语音设置·真实轮询: 进度/取消/重试/预热/移除确认全程走真实状态', async () => {
  const scenario = speechHarness({ localProviderId: 'zhiku-whisper-tiny', cloudProviderId: 'zhiku-groq-whisper-turbo' })
  const x = await fresh({ ui: { page: 'settings' }, api: scenario.api })
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  assert(scenario.model.statusCalls >= 1, 'speech_status requested on mount')
  eq(callsOf(x, 'speech_status').length, scenario.model.statusCalls, 'custom status calls are visible in calls')
  const localOptions = optionValues(x, 'localProviderId')
  eq(localOptions.length, 3, 'local select lists host and zhiku providers')
  eq(localOptions[0], 'sensevoice-local', 'host provider stays listed')
  eq(localOptions[1], 'zhiku-whisper-tiny', 'zhiku whisper listed')
  eq(selectOf(x, 'localProviderId').props.value, 'zhiku-whisper-tiny', 'saved local provider selected')
  includes(html, 'Whisper Tiny（多语言，INT8）', 'selected provider name')
  includes(html, '约 104 MB', 'display size from backend')
  includes(html, '103.6 MB', 'exact MB computed from bytes')
  includes(html, '103,609,903', 'exact byte count')
  includes(html, '多语言短音频转写；CPU 推理，音频不出本机。', 'provider note')
  includes(html, '自动检测 / zh / en / ja / ko', 'provider languages')
  includes(html, x.D.pbiAsrStatusDownloading.replace('{pct}', '42'), 'live 42% progress from backend bytes')
  assert(find(x, by('data-setting', 'asrCancel'), 'cancel downloading'), 'cancel offered while downloading')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrWarmup'), 'warmup not offered while downloading')
  assert(html.indexOf('data-setting="localProviderId"') >= 0, 'local row rendered')

  // 取消：真实请求 + 状态回到已取消，按钮变成重新配置。
  html = await click(x, by('data-setting', 'asrCancel'), 'cancel')
  await pause(10)
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'speech_cancel').length, 1, 'cancel requested once')
  eq(callsOf(x, 'speech_cancel')[0].payload.providerId, 'zhiku-whisper-tiny', 'cancel targets selected provider')
  eq(scenario.provider('zhiku-whisper-tiny').preparation.phase, 'cancelled', 'backend cancellation reflected')
  includes(html, x.D.pbiAsrStatusCancelled, 'cancelled status shown')
  const retry = find(x, by('data-setting', 'asrPrepare'), 'retry prepare')
  eq(textOf(retry.children), x.D.pbiAsrRetry, 'cancelled uses retry label')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrCancel'), 'cancel disappears after cancellation')

  // 重新配置：请求发出，状态回到下载中。
  html = await click(x, by('data-setting', 'asrPrepare'), 'retry prepare click')
  await pause(10)
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'speech_prepare').length, 1, 'prepare requested once')
  eq(callsOf(x, 'speech_prepare')[0].payload.providerId, 'zhiku-whisper-tiny', 'prepare targets selected provider')
  includes(html, x.D.pbiAsrStatusDownloading.replace('{pct}', '0'), 'download restarted at 0%')

  // 下载完成后没有点击任何东西：真实 1500ms 轮询把状态刷成待预热。
  const before = scenario.model.statusCalls
  scenario.setPhase('zhiku-whisper-tiny', { phase: 'standby' })
  await pause(1700)
  html = await x.runtime.settle(x.root)
  assert(scenario.model.statusCalls > before, 'polling requested speech_status again while busy')
  includes(html, x.D.pbiAsrStatusStandbyDownloaded, 'standby copy updated by polling')
  const warmup = find(x, by('data-setting', 'asrWarmup'), 'warmup button')
  eq(textOf(warmup.children), x.D.pbiAsrWarmup, 'warmup label')
  assert(hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrRemove'), 'remove offered for downloaded zhiku model')

  // 预热：waking 文案 → 下一次真实轮询刷成 ready。
  await click(x, by('data-setting', 'asrWarmup'), 'warmup click')
  await pause(10)
  html = await x.runtime.settle(x.root)
  const warmCalls = callsOf(x, 'speech_prepare')
  eq(warmCalls.length, 2, 'warmup uses speech_prepare')
  eq(scenario.provider('zhiku-whisper-tiny').preparation.phase, 'waking', 'backend entered waking')
  includes(html, x.D.pbiAsrStatusWaking, 'waking status shown')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrWarmup'), 'warmup hidden while waking')
  assert(hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrCancel'), 'waking can be cancelled')
  const beforeReady = scenario.model.statusCalls
  scenario.setPhase('zhiku-whisper-tiny', { phase: 'ready' })
  await pause(1700)
  html = await x.runtime.settle(x.root)
  assert(scenario.model.statusCalls > beforeReady, 'polling continued during waking')
  includes(html, x.D.pbiAsrStatusReady, 'ready status after polling')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrWarmup'), 'warmup hidden when ready')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrCancel'), 'cancel hidden when ready')

  // 移除：先内联确认，取消不删；再次确认才真正请求。
  html = await click(x, by('data-setting', 'asrRemove'), 'arm remove')
  assert(html.indexOf('data-asr-remove-confirm="zhiku-whisper-tiny"') >= 0, 'inline remove confirmation rendered in markup')
  includes(html, x.D.pbiAsrRemoveConfirm.replace('{name}', 'Whisper Tiny（多语言，INT8）'), 'confirmation names the model')
  eq(callsOf(x, 'speech_remove_model').length, 0, 'no delete before confirmation')
  html = await click(x, by('data-setting', 'asrRemoveCancel'), 'cancel remove')
  assert(html.indexOf('data-asr-remove-confirm="zhiku-whisper-tiny"') < 0, 'cancel closes inline confirmation')
  eq(callsOf(x, 'speech_remove_model').length, 0, 'cancel does not delete')
  html = await click(x, by('data-setting', 'asrRemove'), 'arm remove again')
  assert(html.indexOf('data-asr-remove-confirm="zhiku-whisper-tiny"') >= 0, 'confirmation reopened')
  html = await click(x, by('data-setting', 'asrRemoveConfirm'), 'confirm remove')
  await pause(10)
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'speech_remove_model').length, 1, 'confirmed removal requested once')
  eq(callsOf(x, 'speech_remove_model')[0].payload.providerId, 'zhiku-whisper-tiny', 'removal targets selected model')
  includes(html, x.D.pbiAsrStatusNotDownloaded, 'removed model back to not downloaded')
  assert(hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrPrepare' && textOf(el.children) === x.D.pbiAsrPrepare), 'download & set up offered again')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrWarmup'), 'warmup hidden after removal')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrRemove'), 'remove hidden after removal')
  eq(x.runtime.errors.length, 0, 'no runtime errors: ' + JSON.stringify(x.runtime.errors.slice(0, 3)))
})

await test('语音设置·真实 hooks: 云端 Key 密码输入、保存不回显、清除与宿主登录提示', async () => {
  const scenario = speechHarness({ localProviderId: 'zhiku-whisper-tiny', cloudProviderId: 'zhiku-groq-whisper-turbo' })
  const x = await fresh({ ui: { page: 'settings' }, api: scenario.api })
  await openSettings(x)
  let html = await x.runtime.settle(x.root)
  const cloudOptions = optionValues(x, 'cloudProviderId')
  eq(cloudOptions.length, 2, 'cloud select lists host and zhiku cloud providers')
  eq(cloudOptions[0], 'deepseek-asr', 'host DeepSeek stays listed')
  eq(cloudOptions[1], 'zhiku-groq-whisper-turbo', 'zhiku groq listed')
  eq(selectOf(x, 'cloudProviderId').props.value, 'zhiku-groq-whisper-turbo', 'saved cloud provider selected')
  includes(html, 'Groq Whisper Large v3 Turbo', 'cloud provider name')
  includes(html, x.D.pbiAsrApiKeyRequired, 'missing key state shown')
  includes(html, x.D.pbiAsrKeyPrivacy, 'key privacy note shown')
  let keyInput = x.runtime.elements().find((el) => el.tag === 'input' && el.props['data-setting'] === 'asrApiKey')
  assert(keyInput, 'api key input shown')
  eq(keyInput.props.type, 'password', 'api key input is type=password')
  eq(keyInput.props.autoComplete, 'off', 'api key input disables autocomplete')
  eq(keyInput.props.name, 'asrApiKey', 'api key input name')
  assert(hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrKeySave'), 'save button offered')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrKeyClear'), 'clear hidden before a key exists')
  assert(!x.runtime.elements().some((el) => el.props && el.props['data-asr-key-saved']), 'saved badge absent initially')

  // 空 Key 不调用后端。
  await click(x, by('data-setting', 'asrKeySave'), 'save empty key')
  await pause(10)
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'speech_set_api_key').length, 0, 'empty key never sent')
  includes(toastText(x), x.D.pbiAsrKeyRequired, 'empty key toast')
  eq(scenario.provider('zhiku-groq-whisper-turbo').credential.configured, false, 'credential untouched after empty save')

  const secret = 'sk-zhiku-smoke-secret-7f3a9c'
  const statusBefore = scenario.model.statusCalls
  await change(x, (el) => el.tag === 'input' && el.props['data-setting'] === 'asrApiKey', secret, 'type api key')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(x.runtime.elements().find((el) => el.tag === 'input' && el.props['data-setting'] === 'asrApiKey').props.value, secret, 'draft is typed into the password input')
  html = await click(x, by('data-setting', 'asrKeySave'), 'save key')
  await pause(10)
  html = await x.runtime.settle(x.root)
  const keyCalls = callsOf(x, 'speech_set_api_key')
  eq(keyCalls.length, 1, 'key submitted once')
  eq(keyCalls[0].payload.providerId, 'zhiku-groq-whisper-turbo', 'key saved to selected cloud provider')
  eq(keyCalls[0].payload.apiKey, secret, 'draft forwarded exactly once to the credentialed action')
  eq(scenario.provider('zhiku-groq-whisper-turbo').credential.configured, true, 'backend credential now configured')
  excludes(html, secret, 'saved key is not rendered back into markup')
  assert(!hasElement(x, 'input', (el) => el.props['data-setting'] === 'asrApiKey'), 'password input removed after save')
  assert(x.runtime.elements().some((el) => el.props && el.props['data-asr-key-saved'] === 'true'), 'saved badge rendered')
  includes(html, x.D.pbiAsrKeySaved, 'saved label')
  includes(html, x.D.pbiAsrStatusReady, 'credential state refreshed to ready')
  assert(hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrKeyChange'), 'change key offered')
  assert(hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrKeyClear'), 'clear key offered')
  assert(scenario.model.statusCalls > statusBefore, 'status re-read after saving key')
  assert(x.runtime.errors.length === 0, 'no runtime errors after saving key')

  // 清除 Key：回到未填写状态，输入框重新出现且为空。
  const callsBeforeClear = scenario.model.statusCalls
  await click(x, by('data-setting', 'asrKeyClear'), 'clear key')
  await pause(10)
  html = await x.runtime.settle(x.root)
  eq(callsOf(x, 'speech_clear_api_key').length, 1, 'clear requested once')
  eq(callsOf(x, 'speech_clear_api_key')[0].payload.providerId, 'zhiku-groq-whisper-turbo', 'clear targets selected cloud provider')
  eq(scenario.provider('zhiku-groq-whisper-turbo').credential.configured, false, 'backend credential cleared')
  includes(html, x.D.pbiAsrApiKeyRequired, 'missing key state after clear')
  keyInput = x.runtime.elements().find((el) => el.tag === 'input' && el.props['data-setting'] === 'asrApiKey')
  assert(keyInput, 'password input returns after clear')
  eq(keyInput.props.value, '', 'cleared draft is empty')
  assert(!x.runtime.elements().some((el) => el.props && el.props['data-asr-key-saved']), 'saved badge gone after clear')
  excludes(html, secret, 'cleared key never rendered')
  assert(scenario.model.statusCalls > callsBeforeClear, 'status re-read after clearing key')

  // 切到宿主 DeepSeek：显示宿主登录提示，绝不出现插件 Key 表单。
  await change(x, (el) => el.tag === 'select' && el.props['data-setting'] === 'cloudProviderId', 'deepseek-asr', 'choose host cloud')
  await pause(10)
  html = await x.runtime.settle(x.root)
  const settingsCalls = callsOf(x, 'set_settings').filter((call) => call.payload && call.payload.transcript && call.payload.transcript.cloudProviderId === 'deepseek-asr')
  eq(settingsCalls.length, 1, 'cloud provider choice persisted through set_settings')
  eq(scenario.model.transcript.cloudProviderId, 'deepseek-asr', 'saved cloudProviderId updated')
  eq(selectOf(x, 'cloudProviderId').props.value, 'deepseek-asr', 'select reflects newly saved host provider')
  includes(html, x.D.pbiAsrHostCloudSignIn, 'host sign-in guidance shown')
  includes(html, 'DeepSeek 云端语音', 'host provider name shown')
  assert(!hasElement(x, 'input', (el) => el.props['data-setting'] === 'asrApiKey'), 'no plugin key input for host DeepSeek')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrKeySave'), 'no plugin key save for host DeepSeek')
  assert(!hasElement(x, 'button', (el) => el.props['data-setting'] === 'asrKeyClear'), 'no plugin key clear for host DeepSeek')
  eq(x.runtime.errors.length, 0, 'no runtime errors after switching providers')
})


// ---------------------------------------------------------------------------
// J · 本次 UI 优化：分组折叠与记忆、显式保存草稿、Toast 关闭、宽度偏好
// ---------------------------------------------------------------------------

function settingsSection(x, key) {
  return x.runtime.elements().find((el) => el.tag === 'section' && el.props['data-settings-section'] === key)
}
function settingsBody(x, key) {
  return x.runtime.elements().find((el) => el.tag === 'div' && el.props.id === 'bn-set-body-' + key.replace(/\./g, '-'))
}
function topSettingsOpen(x) {
  const out = {}
  for (const el of x.runtime.elements()) {
    if (el.tag !== 'section') continue
    const key = el.props['data-settings-section']
    if (typeof key === 'string' && key && String(el.props.className || '').indexOf('is-nested') < 0) out[key] = el.props['data-open']
  }
  return out
}
function savedUi(x) {
  return JSON.parse(x.runtime.storage.get(x.T.storageKey))
}

await test('设置 · 分组折叠: 两大块默认展开、内层默认收起；单组/全部展开收起写回本地，重新载入后保持', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  const topKeys = ['account', 'notes']
  const allKeys = ['account', 'account.write', 'account.watch', 'notes', 'editorial', 'reading', 'transcript', 'evidence', 'snapshot', 'notes.workspace']
  let open = topSettingsOpen(x)
  eq(Object.keys(open).length, 2, 'two top-level blocks rendered')
  for (const key of topKeys) eq(open[key], 'true', key + ' outer block default open')
  const accountBtn = find(x, by('data-settings-toggle', 'account'), 'account block toggle')
  eq(accountBtn.props['aria-expanded'], 'true', 'open group reports expanded')
  eq(accountBtn.props['aria-controls'], 'bn-set-body-account', 'toggle controls its body')
  eq(accountBtn.props.id, 'bn-set-title-account-btn', 'toggle owns the title id used by the region')
  eq(find(x, by('data-settings-toggle', 'reading')).props['aria-expanded'], 'false', 'reading nested group starts collapsed')
  eq(find(x, by('data-settings-toggle', 'snapshot')).props['aria-expanded'], 'false', 'snapshot nested group starts collapsed')
  eq(settingsBody(x, 'snapshot').props.hidden, true, 'closed body carries hidden')
  assert(settingsBody(x, 'account').props.hidden !== true, 'open outer body is not hidden')
  eq(settingsBody(x, 'snapshot').props.role, 'region', 'settings body is a labelled region')
  eq(settingsBody(x, 'snapshot').props['aria-labelledby'], 'bn-set-title-snapshot', 'region points back at its title')

  await click(x, by('data-settings-toggle', 'snapshot'), 'expand snapshot')
  open = topSettingsOpen(x)
  eq(find(x, by('data-settings-toggle', 'snapshot')).props['aria-expanded'], 'true', 'snapshot aria-expanded true')
  assert(settingsBody(x, 'snapshot').props.hidden !== true, 'snapshot body visible')
  eq(open.notes, 'true', 'opening a nested group leaves outer notes block open')
  let ui = savedUi(x)
  eq(ui.settingsOpen.snapshot, true, 'single toggle persisted')
  eq(ui.settingsOpen.reading, false, 'other nested groups keep their closed state')

  await click(x, by('data-settings-expand-all', 'true'), 'expand all')
  for (const key of allKeys) {
    eq(find(x, by('data-settings-toggle', key)).props['aria-expanded'], 'true', 'expand-all opens ' + key)
    assert(settingsBody(x, key).props.hidden !== true, 'expand-all reveals ' + key + ' body')
  }
  ui = savedUi(x)
  assert(Object.keys(ui.settingsOpen).every((key) => ui.settingsOpen[key] === true), 'every remembered group is true after expand-all')

  await click(x, by('data-settings-collapse-all', 'true'), 'collapse all')
  for (const key of allKeys) {
    eq(find(x, by('data-settings-toggle', key)).props['aria-expanded'], 'false', 'collapse-all closes ' + key)
    eq(settingsBody(x, key).props.hidden, true, 'collapse-all hides ' + key + ' body')
  }
  ui = savedUi(x)
  assert(Object.keys(ui.settingsOpen).every((key) => ui.settingsOpen[key] === false), 'every remembered group is false after collapse-all')
  eq(x.runtime.errors.length, 0, 'no runtime errors while folding groups')

  const reloaded = await fresh({ ui: { page: 'settings', settingsOpen: ui.settingsOpen } })
  await reloaded.runtime.settle(reloaded.root)
  eq(Object.keys(topSettingsOpen(reloaded)).length, 2, 'both outer blocks rendered after reload')
  for (const key of allKeys) eq(find(reloaded, by('data-settings-toggle', key)).props['aria-expanded'], 'false', 'persisted closed state survives remount: ' + key)
  await click(reloaded, by('data-settings-toggle', 'account'), 'reopen account after reload')
  await click(reloaded, by('data-settings-toggle', 'reading'), 'reopen reading after reload')
  eq(find(reloaded, by('data-settings-toggle', 'reading')).props['aria-expanded'], 'true', 'reopened nested group works after reload')
  eq(savedUi(reloaded).settingsOpen.reading, true, 'reopened state persisted again')
})

await test('设置 · 两大块置顶与归属: 账号登录与操作第一、笔记操作第二；同步直接可见，写入与轮询为内层子组', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  const sections = x.runtime.elements().filter((el) => el.tag === 'section' && typeof el.props['data-settings-section'] === 'string')
  const top = sections.filter((el) => String(el.props.className || '').indexOf('is-nested') < 0).map((el) => el.props['data-settings-section'])
  eq(top.join(','), 'account,notes', 'two top-level blocks: account first, notes second')
  const account = sections.find((el) => el.props['data-settings-section'] === 'account')
  assert(account && account.props.className.split(' ').includes('is-featured') && !account.props.className.split(' ').includes('is-nested'), 'account block is a featured top-level section')
  eq(account.props['data-open'], 'true', 'account block is open on entry')
  eq(x.t('pbiSetAccountOps'), '账号登录与操作', 'top block is labelled 账号登录与操作')
  eq(x.t('pbiSetNoteOps'), '笔记操作', 'second block is labelled 笔记操作')
  assert(find(x, textButton(x.t('accountSync')), 'sync button'), 'sync favorites button is directly available without expanding a disclosure')
  assert(find(x, textButton(x.t('accountAudit')), 'audit button'), 'duplicate-check button is directly available')
  const tools = x.runtime.elements().find((el) => el.props['data-account-tools'] === 'true')
  assert(tools && tools.tag !== 'details', 'tools strip is a direct container, not a folded details element')
  const writeSec = () => x.runtime.elements().find((el) => el.tag === 'section' && el.props['data-settings-section'] === 'account.write')
  eq(writeSec().props['data-open'], 'false', 'account write sub-group starts folded')
  assert(writeSec().props.className.indexOf('is-nested') >= 0, 'account write group is nested')
  await click(x, by('data-settings-toggle', 'account.write'), 'expand account write sub-group')
  eq(writeSec().props['data-open'], 'true', 'account write sub-group expands')
  assert(x.runtime.elements().some((el) => el.props['data-write-action'] === 'folder-create'), 'five account write forms mount inside account.write')
  assert(x.runtime.elements().some((el) => el.props['data-setting'] === 'gate-accountWrites'), 'accountWrites switch is inside account.write')
  eq(x.runtime.elements().find((el) => el.tag === 'section' && el.props['data-settings-section'] === 'account').props['data-open'], 'true', 'outer account block stays open while write sub-group expands')
  await click(x, by('data-settings-toggle', 'account.write'), 'fold account write sub-group')
  eq(writeSec().props['data-open'], 'false', 'account write sub-group folds back')
  eq(x.runtime.errors.length, 0, 'no runtime errors while toggling account sub-groups')
})

await test('设置 · 草稿: 折叠不丢、失焦不提交；非法值原位拦截，Enter 保存成功并显示已保存', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-settings-toggle', 'snapshot'), 'expand snapshot')
  const hotInput = () => x.runtime.elements().find((el) => el.tag === 'input' && el.props['data-setting'] === 'hotCommentsLimit')
  const hotSave = by('data-setting', 'hotCommentsLimitSave')
  const hotPredicate = (el) => el.tag === 'input' && el.props['data-setting'] === 'hotCommentsLimit'
  assert(hotInput(), 'hot-limit input mounted once snapshot opens')
  eq(String(hotInput().props.value), '100', 'hot limit starts from the server value')
  await change(x, hotPredicate, '77', 'hot draft')
  eq(String(hotInput().props.value), '77', 'draft shown while typing')
  eq(callsOf(x, 'set_settings').length, 0, 'typing never auto-saves')

  await click(x, by('data-settings-toggle', 'snapshot'), 'fold snapshot with unsaved draft')
  eq(settingsBody(x, 'snapshot').props.hidden, true, 'snapshot body hidden while folded')
  assert(hotInput(), 'folded group keeps its children mounted')
  eq(String(hotInput().props.value), '77', 'unsaved draft survives folding')
  eq(callsOf(x, 'set_settings').length, 0, 'folding never submits the draft')
  await click(x, by('data-settings-toggle', 'snapshot'), 'unfold snapshot')
  eq(String(hotInput().props.value), '77', 'draft still there after unfolding')
  eq(typeof hotInput().props.onBlur, 'undefined', 'the numeric draft has no blur commit handler')
  eq(x.runtime.callHandler(hotPredicate, 'onBlur', {}), false, 'blur is not handled as a commit')
  await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_settings').length, 0, 'blur did not call the backend')

  await change(x, hotPredicate, '0', 'out of range draft')
  await click(x, hotSave, 'save invalid hot limit')
  await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_settings').length, 0, 'invalid value is rejected before any request')
  eq(String(hotInput().props.value), '0', 'invalid draft stays in place for correction')
  eq(find(x, by('data-setting', 'hotCommentsLimitSave')).props.disabled, false, 'save stays available for correction')
  const alert = x.runtime.elements().find((el) => el.props && String(el.props.className || '').indexOf('bn-set-inline-error') >= 0)
  assert(alert && textOf(alert.children).indexOf(x.D.pbiSetSnapHotInvalid) >= 0, 'inline error explains the allowed range')
  eq(toast(x) && toast(x).props['data-kind'], 'error', 'invalid value also raises an error toast')

  await change(x, hotPredicate, '77', 'valid draft again')
  assert(x.runtime.callHandler(hotPredicate, 'onKeyDown', { key: 'Enter', preventDefault() {}, stopPropagation() {} }), 'Enter is handled by the numeric field')
  await pause(10)
  await x.runtime.settle(x.root)
  const call = callsOf(x, 'set_settings').pop()
  assert(call && call.payload && call.payload.snapshot && call.payload.snapshot.hotCommentsLimit === 77, 'Enter submits the explicit save exactly once with the new limit')
  eq(x.state.settings.snapshot.hotCommentsLimit, 77, 'backend value updated')
  eq(String(hotInput().props.value), '77', 'field shows the saved value')
  const chip = x.runtime.elements().find((el) => el.props && el.props['data-saved'] === 'hotCommentsLimit')
  assert(chip, 'a saved chip appears only after the backend accepted the value')
  includes(textOf(chip.children), x.D.pbiSetSavedShort, 'saved chip uses the short saved label')
  eq(x.runtime.errors.length, 0, 'no runtime errors during explicit save')
})

await test('设置 · 保存失败: 热门上限保留草稿与服务端原值，错误就地可见，重试成功后同步', async () => {
  let failOnce = true
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'set_settings' && payload && payload.snapshot && payload.snapshot.hotCommentsLimit === 88 && failOnce) {
        failOnce = false
        return { __handled: true, value: { ok: false, error: { code: 'SETTINGS_FAILED', message: '热评上限写入被拒绝' } } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, by('data-settings-toggle', 'snapshot'), 'expand snapshot')
  const hotPredicate = (el) => el.tag === 'input' && el.props['data-setting'] === 'hotCommentsLimit'
  const hotInput = () => x.runtime.elements().find(hotPredicate)
  await change(x, hotPredicate, '88', 'hot draft')
  await click(x, by('data-setting', 'hotCommentsLimitSave'), 'save failing')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_settings').filter((c) => c.payload && c.payload.snapshot && c.payload.snapshot.hotCommentsLimit === 88).length, 1, 'one save request was sent')
  eq(String(hotInput().props.value), '88', 'the typed draft is preserved after failure')
  eq(x.state.settings.snapshot.hotCommentsLimit, 100, 'the server value did not change')
  assert(!x.runtime.elements().some((el) => el.props && el.props['data-saved'] === 'hotCommentsLimit'), 'no saved chip after failure')
  const alert = x.runtime.elements().find((el) => el.props && String(el.props.className || '').indexOf('bn-set-inline-error') >= 0)
  assert(alert && textOf(alert.children).indexOf(x.D.pbiSetSaveFailedKeep) >= 0, 'inline save failure message shown')
  eq(toast(x) && toast(x).props['data-kind'], 'error', 'failure toast')
  includes(toastText(x), '热评上限写入被拒绝', 'underlying rejection reason shown')
  eq(find(x, by('data-setting', 'hotCommentsLimitSave')).props.disabled, false, 'save is re-enabled for retry')
  await click(x, by('data-setting', 'hotCommentsLimitSave'), 'retry save')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(x.state.settings.snapshot.hotCommentsLimit, 88, 'retry succeeded using the preserved draft')
  const chip = x.runtime.elements().find((el) => el.props && el.props['data-saved'] === 'hotCommentsLimit')
  assert(chip, 'saved chip appears after successful retry')
  assert(!x.runtime.elements().some((el) => el.props && String(el.props.className || '').indexOf('bn-set-inline-error') >= 0), 'inline error clears on success')
})

await test('设置 · 判断与信源: 阈值失焦不提交，非法值拦截；失败保留草稿与原值，重试成功后同步并标记已保存', async () => {
  let failOnce = true
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'set_settings' && payload && payload.editorial && payload.editorial.assessment && payload.editorial.assessment.threshold === 70 && failOnce) {
        failOnce = false
        return { __handled: true, value: { ok: false, error: { code: 'SETTINGS_FAILED', message: '阈值写入被拒绝' } } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, by('data-settings-toggle', 'editorial'), 'expand editorial')
  const thresholdPredicate = (el) => el.tag === 'input' && el.props['data-setting'] === 'editorialThreshold'
  const thresholdInput = () => x.runtime.elements().find(thresholdPredicate)
  assert(thresholdInput(), 'threshold input mounted')
  eq(thresholdInput().props.disabled, false, 'threshold editable while the model is available')
  eq(String(thresholdInput().props.value), '60', 'threshold starts at the saved server value')
  await change(x, thresholdPredicate, '101', 'invalid threshold')
  await click(x, by('data-setting', 'editorialThresholdSave'), 'save invalid threshold')
  await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_settings').length, 0, 'out-of-range threshold sends no request')
  eq(String(thresholdInput().props.value), '101', 'invalid draft remains visible')
  eq(thresholdInput().props['aria-invalid'], 'true', 'invalid draft reports aria-invalid')
  const inline = x.runtime.elements().find((el) => el.props && el.props['data-editorial-threshold-error'] === 'true')
  assert(inline && textOf(inline.children).indexOf(x.D.pbiEditorialThresholdInvalid) >= 0, 'inline threshold validation message')

  await change(x, thresholdPredicate, '70', 'valid threshold')
  assert(!x.runtime.callHandler(thresholdPredicate, 'onBlur', {}), 'threshold has no blur commit handler')
  await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_settings').length, 0, 'blur does not save the threshold')
  await click(x, by('data-setting', 'editorialThresholdSave'), 'save threshold failing')
  await pause(10)
  await x.runtime.settle(x.root)
  const failCall = callsOf(x, 'set_settings').pop()
  assert(failCall && failCall.payload && failCall.payload.editorial && failCall.payload.editorial.assessment && failCall.payload.editorial.assessment.threshold === 70, 'save sends the explicit threshold')
  eq(String(thresholdInput().props.value), '70', 'typed threshold draft preserved after failure')
  eq(x.state.editorial.assessment.threshold, 60, 'server threshold remains unchanged after failure')
  const err = x.runtime.elements().find((el) => el.props && el.props['data-editorial-error'] === 'true')
  assert(err && textOf(err.children).indexOf(x.D.pbiEditorialSaveFailed) >= 0, 'inline threshold save failure shown')
  assert(!x.runtime.elements().some((el) => el.props && el.props['data-saved'] === 'threshold'), 'no saved chip after threshold failure')
  eq(toast(x) && toast(x).props['data-kind'], 'error', 'threshold failure toast')
  includes(toastText(x), '阈值写入被拒绝', 'underlying threshold rejection reason shown')

  await click(x, by('data-setting', 'editorialThresholdSave'), 'retry threshold save')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(x.state.editorial.assessment.threshold, 70, 'retry saved the preserved threshold')
  assert(x.runtime.elements().some((el) => el.props && el.props['data-saved'] === 'threshold'), 'saved chip appears after retry success')
  assert(!x.runtime.elements().some((el) => el.props && el.props['data-editorial-error'] === 'true'), 'inline error cleared after retry success')
  eq(thresholdInput().props.disabled, false, 'field stays editable after retry')
  eq(x.runtime.errors.length, 0, 'no runtime errors during threshold save sequence')
})

await test('设置 · 批处理并发与备用模型: 懒加载目录、并发校验保存、备用模型增删改、失败保留草稿与错误就地显示', async () => {
  let serverRt = { concurrency: 3, modelTimeoutRetries: 2, validationRetries: 2, retryBackoffMs: 3000, circuitBreakerThreshold: 3, circuitBreakerCooldownMs: 180000, fallbackEnabled: false, fallbackModels: [], maxModelCallsPerRun: 8, maxModelCallsPerBatch: 200 }
  let rejectNextFallback = false
  let aiCalls = 0
  const providers = [
    { id: 'magpie', name: 'magpie', models: [{ id: 'qwenwork/deepseek-flash', name: 'DS Flash', reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } }] },
    { id: 'qwen-token-plan-cn', name: 'Qwen Plan', models: [{ id: 'deepseek-v4.1-flash-1214', name: 'Flash 1214', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }
  ]
  const x = await fresh({
    ui: { page: 'settings' },
    api: async (action, payload) => {
      if (action === 'get_ai_settings') {
        aiCalls += 1
        return { __handled: true, value: { ok: true, settings: { runtime: serverRt }, providers, hostDefault: { provider: 'magpie', model: 'qwenwork/deepseek-flash' } } }
      }
      if (action === 'set_settings' && payload && payload.editorial && payload.editorial.runtime) {
        const rp = payload.editorial.runtime
        if (rejectNextFallback && Array.isArray(rp.fallbackModels)) {
          rejectNextFallback = false
          return { __handled: true, value: { ok: false, error: { code: 'INVALID_EFFORT', message: '备用模型思考等级不被支持' } } }
        }
        serverRt = Object.assign({}, serverRt, rp)
        return { __handled: true, value: { ok: true, persisted: true, settings: { editorial: { runtime: serverRt } } } }
      }
      return null
    }
  })
  await x.runtime.settle(x.root)
  await click(x, by('data-settings-toggle', 'editorial'), 'expand editorial')
  await x.runtime.settle(x.root)
  eq(aiCalls, 0, 'runtime card does not fetch catalog before expanding')
  const cardPred = (el) => el.tag === 'details' && el.props['data-editorial-runtime'] === 'true'
  const handledToggle = x.runtime.callHandler(cardPred, 'onToggle', { currentTarget: { open: true }, target: { open: true } })
  assert(handledToggle, 'runtime card toggle handler exists')
  await x.runtime.settle(x.root)
  await pause(15)
  await x.runtime.settle(x.root)
  eq(aiCalls, 1, 'expanding runtime card loads catalog once')

  const concPred = (el) => el.tag === 'input' && el.props['data-setting'] === 'runtimeConcurrency'
  await change(x, concPred, '99', 'invalid concurrency')
  await click(x, by('data-setting', 'runtimeConcurrencySave'), 'save invalid concurrency')
  await x.runtime.settle(x.root)
  eq(callsOf(x, 'set_settings').filter((c) => c.payload.editorial && c.payload.editorial.runtime).length, 0, 'invalid concurrency sends no request')
  assert(x.runtime.elements().some((el) => el.props && el.props['data-runtime-concurrency-error'] === 'true'), 'concurrency error shown inline')

  await change(x, concPred, '5', 'valid concurrency')
  await click(x, by('data-setting', 'runtimeConcurrencySave'), 'save concurrency 5')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(serverRt.concurrency, 5, 'server runtime concurrency persisted as 5')
  assert(x.runtime.elements().some((el) => el.props && el.props['data-saved'] === 'runtimeConcurrency'), 'concurrency saved indicator shown')

  // Human-only opt-in: default is unchecked even though the list may have been saved earlier.
  const fbEnabledPred = (el) => el.tag === 'input' && el.props['data-setting'] === 'runtimeFallbackEnabled'
  const fbEnabledEl = x.runtime.elements().find(fbEnabledPred)
  assert(fbEnabledEl, 'fallback opt-in checkbox rendered')
  eq(fbEnabledEl.props.checked, false, 'fallback switch defaults unchecked')
  eq(fbEnabledEl.props.type, 'checkbox', 'fallback opt-in is an explicit checkbox')

  await click(x, by('data-setting', 'runtimeFallbackAdd'), 'add fallback row')
  await x.runtime.settle(x.root)
  assert(x.runtime.elements().some((el) => el.props && el.props['data-fallback-row'] === '0'), 'fallback row 0 rendered')
  const selAttr = (name, val) => (el) => el.tag === 'select' && el.props[name] === val
  await change(x, selAttr('data-fallback-provider', '0'), 'qwen-token-plan-cn', 'choose fallback provider')
  await change(x, selAttr('data-fallback-effort', '0'), 'low', 'choose fallback effort')
  await x.runtime.settle(x.root)

  // Trigger server rejection once and verify draft preserved + error visible.
  rejectNextFallback = true
  await click(x, by('data-setting', 'runtimeFallbackSave'), 'save fallback rejected')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(serverRt.fallbackModels.length, 0, 'rejected fallback did not overwrite server value')
  const fbErr = x.runtime.elements().find((el) => el.props && el.props['data-runtime-fallback-error'] === 'true')
  assert(fbErr && textOf(fbErr.children).indexOf('备用模型思考等级不被支持') >= 0, 'server rejection reason shown inline')
  const effortSel = x.runtime.elements().find(selAttr('data-fallback-effort', '0'))
  eq(effortSel.props.value, 'low', 'draft fallback effort preserved after failure')

  await click(x, by('data-setting', 'runtimeFallbackSave'), 'retry save fallback')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(JSON.stringify(serverRt.fallbackModels), JSON.stringify([{ provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'low' }]), 'fallback route persisted exactly')
  eq(serverRt.fallbackEnabled, false, 'saving a dormant list without ticking the checkbox never arms fallback')
  assert(x.runtime.elements().some((el) => el.props && el.props['data-saved'] === 'runtimeFallback'), 'fallback saved indicator shown')
  eq(x.runtime.elements().find(fbEnabledPred).props.checked, false, 'checkbox remains unchecked after dormant save')
  const dormantSave = callsOf(x, 'set_settings').filter((c) => c.payload.editorial && c.payload.editorial.runtime && Array.isArray(c.payload.editorial.runtime.fallbackModels)).at(-1)
  eq(dormantSave.payload.editorial.runtime.fallbackEnabled, false, 'dormant save explicitly sends fallbackEnabled:false')

  // Explicitly opt in as the user and save again: only this arms the same list.
  await change(x, fbEnabledPred, { __target: { checked: true } }, 'tick fallback opt-in')
  await click(x, by('data-setting', 'runtimeFallbackSave'), 'save opt-in with existing list')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(serverRt.fallbackEnabled, true, 'ticking the checkbox persists explicit opt-in')
  eq(JSON.stringify(serverRt.fallbackModels), JSON.stringify([{ provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'low' }]), 'opt-in save preserves the route')
  eq(x.runtime.elements().find(fbEnabledPred).props.checked, true, 'checkbox reflects user opt-in')
  const armedSave = callsOf(x, 'set_settings').filter((c) => c.payload.editorial && c.payload.editorial.runtime && Array.isArray(c.payload.editorial.runtime.fallbackModels)).at(-1)
  eq(armedSave.payload.editorial.runtime.fallbackEnabled, true, 'armed save sends explicit fallbackEnabled:true')

  // Remove row, explicitly turn fallback off and save: both list and switch return to dormant defaults.
  await click(x, by('data-fallback-remove', '0'), 'remove fallback row')
  await x.runtime.settle(x.root)
  await change(x, fbEnabledPred, { __target: { checked: false } }, 'turn fallback opt-in off')
  await click(x, by('data-setting', 'runtimeFallbackSave'), 'save empty fallback list and opt-in off')
  await pause(10)
  await x.runtime.settle(x.root)
  eq(JSON.stringify(serverRt.fallbackModels), JSON.stringify([]), 'empty fallback list saved')
  eq(serverRt.fallbackEnabled, false, 'explicitly disabled fallback persisted')
  eq(x.runtime.elements().find(fbEnabledPred).props.checked, false, 'checkbox reflects persisted opt-out')
  eq(serverRt.concurrency, 5, 'saving fallback list preserves concurrency setting')
  eq(x.runtime.errors.length, 0, 'no runtime errors in concurrency/fallback flow')
})

await test('Toast · 关闭: 新提示带可点关闭按钮与无障碍名称；关闭后消失，下一次提示仍正常工作', async () => {
  const x = await fresh({ ui: { page: 'settings' } })
  await x.runtime.settle(x.root)
  await click(x, by('data-setting', 'receiptDefaultOpen'), 'toggle receipt to raise a toast')
  await pause(10)
  await x.runtime.settle(x.root)
  let node = toast(x)
  assert(node, 'toast visible after saving')
  includes(textOf(node.children), x.D.pbiSetSaved, 'toast carries the saved copy')
  const closeBtn = find(x, by('data-toast-close', 'true'), 'toast close')
  includes(closeBtn.props.className || '', 'bn-toast-x', 'close button uses the toast close class')
  eq(closeBtn.props['aria-label'], x.D.pbiToastClose, 'close button has an accessible name')
  eq(closeBtn.props.title, x.D.pbiToastClose, 'close button tooltip matches')
  eq(closeBtn.props.type, 'button', 'close is a real type=button control')
  await click(x, by('data-toast-close', 'true'), 'dismiss toast')
  assert(!toast(x), 'clicking close dismisses the toast')
  await pause(10)
  await x.runtime.settle(x.root)
  assert(!toast(x), 'dismissed toast does not return')
  await click(x, by('data-setting', 'receiptDefaultOpen'), 'raise another toast after dismiss')
  await pause(10)
  await x.runtime.settle(x.root)
  node = toast(x)
  assert(node, 'a subsequent action can still raise a fresh toast')
  includes(textOf(node.children), x.D.pbiSetSaved, 'fresh toast shows its own copy')
  await click(x, by('data-toast-close', 'true'), 'dismiss fresh toast')
  assert(!toast(x), 'fresh toast also dismissible')
  eq(x.runtime.errors.length, 0, 'no runtime errors around toast dismissal')
})

await test('宽度偏好: 侧栏可越过旧 300px 上限并写回；超大偏好按临窗可用空间渲染但原值保留', async () => {
  const x = await fresh({ ui: { page: 'kb', sideWidth: 340 } })
  await x.runtime.settle(x.root)
  const app = () => x.runtime.elements().find((el) => el.tag === 'div' && el.props.className === 'bn-app')
  const handlePredicate = (el) => el.tag === 'div' && el.props['data-rz'] === 'side'
  eq(app().props.style['--bn-side-w'], '340px', 'initial stored width above the old cap is honoured')
  for (let i = 0; i < 6; i += 1) {
    assert(x.runtime.callHandler(handlePredicate, 'onKeyDown', { key: 'ArrowRight', preventDefault() {}, stopPropagation() {} }), 'side handle handles ArrowRight')
    await x.runtime.settle(x.root)
  }
  eq(app().props.style['--bn-side-w'], '412px', 'keyboard growth crosses the removed 300px ceiling')
  const ui = savedUi(x)
  eq(ui.sideWidth, 412, 'new width above the old cap is persisted as the preference')
  const handle = x.runtime.elements().find(handlePredicate)
  eq(handle.props['aria-valuenow'], 412, 'handle reports the new rendered width')
  eq(handle.props['aria-valuemin'], 64, 'handle still reports the real lower bound')
  assert(handle.props['aria-valuemax'] >= 412, 'handle maximum follows the live room instead of a fixed cap')
  eq(x.runtime.errors.length, 0, 'no runtime errors while widening the sidebar')

  const big = await fresh({ ui: { page: 'kb', sideWidth: 9000 } })
  await big.runtime.settle(big.root)
  const bigApp = big.runtime.elements().find((el) => el.tag === 'div' && el.props.className === 'bn-app')
  const room = String(big.H.sideWidthMax(1440)) + 'px'
  eq(bigApp.props.style['--bn-side-w'], room, 'an oversized preference renders against the current container room')
  eq(savedUi(big).sideWidth, 9000, 'the oversized preference itself is preserved verbatim at mount')
  eq(savedUi(big).sideWidth, 9000, 'mounting does not silently rewrite the preference to the temporary room')
  eq(big.runtime.errors.length, 0, 'no runtime errors with an oversized preference')
})


console.log('\ninteraction-smoke: ' + results.pass + ' pass / ' + results.fail + ' fail')
if (results.fail) {
  console.log('failures:')
  for (const item of failures) console.log('  - ' + item.name + ' :: ' + item.message)
  process.exitCode = 1
}
