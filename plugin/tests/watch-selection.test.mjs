// Pure contracts for the saved favourite selection shared by the scheduler,
// the HTTP API, the sidebars and the Agent tools. Run from the plugin folder:
//   node --test tests/watch-selection.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

import { isWatchFolderSelected, watchSelectionSummary } from '../src/watch.js'
import { WORKSPACE_GUIDANCE } from '../src/tools.js'

test('isWatchFolderSelected: missing rules mean selected; only explicit autoNote:false opts out', () => {
  assert.equal(isWatchFolderSelected({}, '1001'), true)
  assert.equal(isWatchFolderSelected(null, '1001'), true)
  assert.equal(isWatchFolderSelected({ folders: {} }, '1001'), true)
  assert.equal(isWatchFolderSelected({ folders: { '1001': {} } }, '1001'), true)
  assert.equal(isWatchFolderSelected({ folders: { '1001': { autoNote: true } } }, '1001'), true)
  assert.equal(isWatchFolderSelected({ folders: { '1002': { autoNote: false } } }, '1002'), false)
  assert.equal(isWatchFolderSelected({ folders: { '1002': { autoNote: false } } }, 'fav_1002'), false, 'accepts the local collection id')
  assert.equal(isWatchFolderSelected({ folders: { '1002': { autoNote: false } } }, 1002), false, 'accepts a numeric sourceId')
  assert.equal(isWatchFolderSelected({ folders: { '1002': { autoNote: false } } }, '1001'), true)
  assert.equal(isWatchFolderSelected({}, ''), false)
  assert.equal(isWatchFolderSelected({}, 'not-a-folder'), false)
  assert.equal(isWatchFolderSelected({}, '1001', { autoNote: false }), false, 'explicit row rule wins')
  assert.equal(isWatchFolderSelected({ folders: { '1001': { autoNote: false } } }, '1001', null), true, 'null row rule falls back to default-on')
})

test('watchSelectionSummary lists selected and unselected folders with stable ids, counts and revision', () => {
  const rules = {
    updatedAt: '2026-12-25T09:00:00.000Z',
    folders: { '1002': { autoNote: false } },
  }
  const folders = [
    { id: 'fav_1001', sourceId: '1001', title: '餐饮' },
    { id: 'fav_1002', sourceId: '1002', title: '笔记软件' },
    { id: 'fav_1003', sourceId: '1003', title: 'NAS 相关' },
  ]
  const selection = watchSelectionSummary(rules, folders)
  assert.equal(selection.saved, true)
  assert.equal(selection.complete, true)
  assert.equal(selection.source, 'watch-rules')
  assert.equal(selection.revision, '2026-12-25T09:00:00.000Z')
  assert.equal(selection.totalCount, 3)
  assert.equal(selection.selectedCount, 2)
  assert.equal(selection.unselectedCount, 1)
  assert.equal(selection.allSelected, false)
  assert.deepEqual(selection.selected, [
    { id: 'fav_1001', sourceId: '1001', title: '餐饮' },
    { id: 'fav_1003', sourceId: '1003', title: 'NAS 相关' },
  ])
  assert.deepEqual(selection.unselected, [
    { id: 'fav_1002', sourceId: '1002', title: '笔记软件' },
  ])
  assert.deepEqual(selection.folders, [
    { id: 'fav_1001', sourceId: '1001', title: '餐饮', selected: true },
    { id: 'fav_1002', sourceId: '1002', title: '笔记软件', selected: false },
    { id: 'fav_1003', sourceId: '1003', title: 'NAS 相关', selected: true },
  ])
})

test('watchSelectionSummary trust effective row selection, fills missing fields and handles empty or incomplete lists', () => {
  const rules = { folders: { '2001': { autoNote: false }, '2002': { autoNote: true } } }
  const rows = [
    // Rows returned by getStatus/listFolders already carry the effective flag.
    { sourceId: '2001', title: '关掉的夹', selected: false, autoNote: false },
    { id: 'fav_2002', sourceId: '2002', title: '开着的夹', selected: true, autoNote: true },
    // No explicit boolean: fall back to autoNote, then to the saved rules.
    { sourceId: 2003, autoNote: false },
    { id: 'fav_2004', sourceId: '2004' },
    // No rule and no title: default-on and a stable display fallback.
    { sourceId: 2005 },
    { id: 'not-a-collection', title: 'ignore me' },
    null,
    'ignore me too',
  ]
  const selection = watchSelectionSummary(rules, rows)
  assert.equal(selection.totalCount, 5)
  assert.deepEqual(selection.folders, [
    { id: 'fav_2001', sourceId: '2001', title: '关掉的夹', selected: false },
    { id: 'fav_2002', sourceId: '2002', title: '开着的夹', selected: true },
    { id: 'fav_2003', sourceId: '2003', title: '2003', selected: false },
    { id: 'fav_2004', sourceId: '2004', title: '2004', selected: true },
    { id: 'fav_2005', sourceId: '2005', title: '2005', selected: true },
  ])
  assert.deepEqual(selection.unselected.map((row) => row.sourceId), ['2001', '2003'])
  assert.equal(selection.selectedCount, 3)
  assert.equal(selection.unselectedCount, 2)
  assert.equal(selection.allSelected, false)
  assert.equal(selection.revision, null)

  const allOff = watchSelectionSummary({ folders: { '1': { autoNote: false }, '2': { autoNote: false } } }, [{ id: 'fav_1', sourceId: '1', title: 'A' }, { id: 'fav_2', sourceId: '2', title: 'B' }])
  assert.equal(allOff.selectedCount, 0)
  assert.equal(allOff.unselectedCount, 2)
  assert.equal(allOff.allSelected, false, 'zero ticked folders is not all selected')

  const allOn = watchSelectionSummary({ updatedAt: '2026-12-25T10:00:00.000Z', folders: {} }, [{ id: 'fav_1', sourceId: '1', title: 'A' }])
  assert.equal(allOn.selectedCount, 1)
  assert.equal(allOn.unselectedCount, 0)
  assert.equal(allOn.allSelected, true)

  for (const empty of [undefined, null, [], [{}]]) {
    const none = watchSelectionSummary({ folders: {} }, empty)
    assert.equal(none.totalCount, 0)
    assert.equal(none.selectedCount, 0)
    assert.equal(none.unselectedCount, 0)
    assert.equal(none.allSelected, false, 'an empty list is never claimed to be all selected')
    assert.deepEqual(none.selected, [])
    assert.deepEqual(none.unselected, [])
  }
})

test('Agent guidance names the backend status tools and forbids screenshots or desktop automation as a substitute', () => {
  const guidance = WORKSPACE_GUIDANCE
  assert.equal(guidance.includes('bili_notes.status'), true)
  assert.equal(guidance.includes('bili_notes.rule({action:"get"})'), true)
  assert.equal(guidance.includes('bili_notes.folders({})'), true)
  assert.equal(guidance.includes('watch.selection'), true)
  assert.equal(guidance.includes('不需要先点保存'), true, 'ticks save immediately; there is no separate save step')
  assert.equal(guidance.includes('只表示本轮手动计划范围'), true, 'poll/preview manual selection is not the saved user choice')
  assert.equal(guidance.includes('不能拿来判断用户勾选'), true)
  assert.equal(guidance.includes('严禁用「自动电脑操作」、桌面自动化、截图、页面 DOM 或模拟点击代替后端读取'), true)
  assert.equal(guidance.includes('只有后端工具报错或不可用时，才如实说明读取失败和原因，绝不改用截图猜测'), true)
})
