/*
 * Real client lifecycle interaction tests.
 *
 * Uses the existing fake-React runtime and real hooks from plugin/client.js,
 * with an isolated in-memory lifecycle backend. No disk, network or real
 * knowledge-base data is touched.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fresh, textOf } from './browser-smoke/interaction-harness.mjs'

const probe = await fresh()
const BASE_BOOT = structuredClone(probe.fixtures.bootData)
const BASE_NOTE = structuredClone(probe.fixtures.note)
const NOTE_ID = BASE_NOTE.id
const REV0 = 'sha256:fixture0'
const clone = (value) => structuredClone(value)
const plain = (value) => JSON.parse(JSON.stringify(value))
const apiError = (code, detail = {}) => Object.assign(new Error(code), { code, detail })

function createBackend(options = {}) {
  let note = clone(BASE_NOTE)
  if (options.title) note.title = options.title
  if (options.manual) {
    note.titleSource = 'manual'
    note.manualEdit = {
      originalTitle: options.originalTitle || BASE_NOTE.title || '生成原标题',
      titleEditedAt: '2026-12-22T01:00:00.000Z',
      supplementEditedAt: '2026-12-22T01:00:00.000Z',
    }
  }
  if (options.personal) note.personalNote = options.personal
  note.updatedAt = '2026-12-22T01:00:00.000Z'
  const keep = clone(BASE_NOTE)
  let active = options.seedTrash ? false : true
  let revision = REV0
  let revisionSeq = 0
  let getCalls = 0
  let trashCalls = 0
  let trashAttempts = 0
  let updateCalls = 0
  let restoreCalls = 0
  let purgeCalls = 0
  let trashSeq = 0
  const trash = []
  const fail = { list: options.listTrashFailTimes || 0, restore: options.restoreFailTimes || 0, purge: options.purgeFailTimes || 0, trash: options.trashFailTimes || 0 }
  let listTrashFailAlways = options.listTrashFailAlways === true

  function meta(entry) {
    return {
      trashId: entry.trashId,
      noteId: entry.noteId,
      title: entry.note.title || '',
      sourceTitle: entry.note.source && entry.note.source.title || '',
      owner: entry.note.source && entry.note.source.owner || '',
      deletedAt: entry.deletedAt,
      versionCount: entry.versionCount,
      hasTranscript: entry.hasTranscript,
    }
  }
  function seedTrash(count) {
    for (let index = 1; index <= count; index += 1) {
      const copy = clone(note)
      copy.title = index === 1 ? '回收站辣子鸡 FIXTURETRASH1' : '第二篇回收笔记 FIXTURETRASH2'
      copy.personalNote = '回收站里的个人补充'
      trash.push({
        trashId: 'trash_fixture_00000' + index,
        noteId: index === 1 ? NOTE_ID : 'note_fixture_second',
        note: copy,
        revision: index === 1 ? REV0 : 'sha256:second0',
        deletedAt: '2026-12-22T01:30:00.000Z',
        versionCount: index === 1 ? 3 : 0,
        hasTranscript: index === 1,
      })
    }
  }
  if (options.seedTrash) seedTrash(options.seedTrash)

  function summary() {
    const first = BASE_BOOT.notes.find((row) => row.id === NOTE_ID) || BASE_BOOT.notes[0]
    return Object.assign({}, first, {
      id: note.id,
      title: note.title,
      updatedAt: note.updatedAt,
      manualTitle: note.titleSource === 'manual' && Boolean(note.manualEdit && note.manualEdit.titleEditedAt),
      hasPersonalNote: typeof note.personalNote === 'string' && note.personalNote.trim().length > 0,
      personalNote: note.personalNote || '',
    })
  }

  function commitTrash(payload) {
    trashCalls += 1
    if (fail.trash > 0) { fail.trash -= 1; throw apiError('NOTE_WRITE_FAILED') }
    if (!active) throw apiError('NOTE_NOT_FOUND')
    if (!payload || payload.confirm !== true) throw apiError('CONFIRM_REQUIRED')
    if (payload.baseRevision !== revision) throw apiError('NOTE_CHANGED', { currentRevision: revision })
    trashSeq += 1
    const entry = {
      trashId: 'trash_fixture_restored' + trashSeq,
      noteId: note.id,
      note: clone(note),
      revision,
      deletedAt: '2026-12-22T02:00:00.000Z',
      versionCount: 2,
      hasTranscript: true,
    }
    trash.push(entry)
    active = false
    return { ok: true, trashId: entry.trashId, noteId: note.id, title: note.title, deletedAt: entry.deletedAt }
  }

  async function api(action, payload) {
    payload = payload || {}
    if (action === 'bootstrap') {
      return { __handled: true, value: Object.assign({}, clone(BASE_BOOT), { notes: active ? [summary()] : [], collections: [] }) }
    }
    if (action === 'get_note') {
      getCalls += 1
      if (!active || payload.id !== note.id) throw apiError('NOT_FOUND')
      // A process still running the previous backend returns the pre-0.13
      // envelope: note exists, but no revision/editable fields. The modal must
      // fail closed with one understandable sentence, never a doubled label.
      if (options.legacyGet) return { __handled: true, value: { note: clone(note), noteFile: 'notes/' + note.id + '.json' } }
      return { __handled: true, value: { note: clone(note), revision, editable: { title: note.title, personalNote: note.personalNote || '' } } }
    }
    if (action === 'update_note_details') {
      updateCalls += 1
      if (options.updateFailCode) throw apiError(options.updateFailCode, { currentRevision: 'sha256:newer' })
      if (!active) throw apiError('NOTE_IN_TRASH')
      if (payload.baseRevision !== revision) throw apiError('NOTE_CHANGED', { currentRevision: revision })
      const title = String(payload.title).replace(/\s+/g, ' ').trim()
      const personal = String(payload.personalNote == null ? '' : payload.personalNote).replace(/\r\n?/g, '\n').trim()
      if (!title) throw apiError('TITLE_REQUIRED')
      if (title === note.title && personal === (note.personalNote || '')) {
        return { __handled: true, value: { ok: true, noteId: note.id, note: clone(note), revision, noChange: true } }
      }
      const old = clone(note)
      const manual = Object.assign({}, note.manualEdit || {})
      if (title !== note.title) {
        if (!(old.titleSource === 'manual' && old.manualEdit && old.manualEdit.titleEditedAt)) manual.originalTitle = old.title
        manual.titleEditedAt = '2026-12-22T02:10:00.000Z'
        note.title = title
        note.titleSource = 'manual'
      }
      if (personal !== (old.personalNote || '')) {
        manual.supplementEditedAt = '2026-12-22T02:10:00.000Z'
        if (personal) note.personalNote = personal
        else delete note.personalNote
      }
      note.manualEdit = manual
      note.updatedAt = '2026-12-22T02:10:00.000Z'
      revisionSeq += 1
      revision = 'sha256:fixture' + revisionSeq
      return { __handled: true, value: { ok: true, noteId: note.id, note: clone(note), revision } }
    }
    if (action === 'trash_note') {
      trashAttempts += 1
      if (options.deferTrash) {
        return { __handled: true, value: new Promise((resolve, reject) => {
          let released = false
          backend.releaseTrash = () => {
            if (released) return
            released = true
            try { resolve(commitTrash(payload)) } catch (error) { reject(error) }
          }
        }) }
      }
      try { return { __handled: true, value: commitTrash(payload) } } catch (error) { throw error }
    }
    if (action === 'list_note_trash') {
      if (listTrashFailAlways) throw apiError('NOTE_LIFECYCLE_CORRUPT')
      if (fail.list > 0) { fail.list -= 1; throw apiError('TRASH_READ_FAILED') }
      const items = trash.map(meta)
      return { __handled: true, value: { ok: true, items, total: items.length } }
    }
    if (action === 'restore_note_from_trash') {
      restoreCalls += 1
      if (fail.restore > 0) { fail.restore -= 1; throw apiError('TRASH_RESTORE_CONFLICT') }
      const index = trash.findIndex((entry) => entry.trashId === payload.trashId)
      if (index < 0) throw apiError('TRASH_NOT_FOUND')
      if (active) throw apiError('TRASH_RESTORE_CONFLICT')
      const entry = trash.splice(index, 1)[0]
      note = clone(entry.note)
      revision = entry.revision
      active = true
      return { __handled: true, value: { ok: true, trashId: entry.trashId, noteId: entry.noteId, note: clone(note), revision } }
    }
    if (action === 'purge_note_from_trash') {
      purgeCalls += 1
      if (fail.purge > 0) { fail.purge -= 1; throw apiError('NOTE_PURGE_FAILED') }
      if (payload.confirm !== true) throw apiError('CONFIRM_REQUIRED')
      const index = trash.findIndex((entry) => entry.trashId === payload.trashId)
      if (index < 0) throw apiError('TRASH_NOT_FOUND')
      const entry = trash.splice(index, 1)[0]
      return { __handled: true, value: { ok: true, trashId: entry.trashId, noteId: entry.noteId } }
    }
    return undefined
  }

  const backend = {
    api,
    trash,
    fail,
    get note() { return note },
    get revision() { return revision },
    get trashCalls() { return trashCalls },
    get trashAttempts() { return trashAttempts },
    get updateCalls() { return updateCalls },
    get restoreCalls() { return restoreCalls },
    get purgeCalls() { return purgeCalls },
    get getCalls() { return getCalls },
    setListTrashFail(value) { listTrashFailAlways = Boolean(value) },
    releaseTrash: null,
  }
  return backend
}

async function mount(backend, options = {}) {
  return fresh({ width: options.width || 1440, height: options.height || 900, ui: Object.assign({ page: 'library' }, options.ui || {}), api: backend.api })
}
const has = (key, value) => (el) => el.props[key] === value
const present = (key) => (el) => el.props[key] !== undefined && el.props[key] !== false && el.props[key] !== null
const button = (predicate) => (el) => el.tag === 'button' && predicate(el)
const editTitle = (el) => el.tag === 'input' && el.props['data-note-edit-title'] === 'true'
const editPersonal = (el) => el.tag === 'textarea' && el.props['data-note-edit-personal'] === 'true'
function elements(x) { return x.runtime.elements() }
function find(x, predicate, label) {
  const el = elements(x).find(predicate)
  assert.ok(el, 'missing rendered element: ' + (label || 'unnamed'))
  return el
}
function allText(x) { return elements(x).map((el) => textOf(el.children)).join('\n') }
function toastText(x) {
  const toast = elements(x).find((el) => el.tag === 'div' && el.props.className === 'bn-toast')
  return toast ? textOf(toast.children) : ''
}
async function click(x, predicate, label) {
  const el = x.runtime.findClickable(predicate)
  assert.ok(el, 'missing clickable: ' + (label || 'unnamed'))
  assert.ok(!el.props.disabled, 'button disabled: ' + (label || 'unnamed'))
  assert.equal(x.runtime.click(predicate), true)
  return x.runtime.settle(x.root)
}
async function change(x, predicate, value) {
  const handled = x.runtime.callHandler(predicate, 'onChange', { target: { value } })
  assert.equal(handled, true, 'input onChange not handled')
  return x.runtime.settle(x.root)
}
async function openMenuFor(x, noteId) {
  await click(x, button(has('data-lib-row-menu', noteId)), 'row menu ' + noteId)
  return find(x, present('data-lib-menu'), 'library menu')
}
async function openEdit(x) {
  await openMenuFor(x, NOTE_ID)
  await click(x, button(has('data-note-action', 'edit')), 'edit menu item')
  return find(x, present('data-note-edit-modal'), 'edit dialog')
}
async function openTrash(x) {
  // The recycle bin is a permanent tool row in the left rail, below settings.
  // It is intentionally absent from the library filter bar.
  const nav = elements(x).filter((el) => el.tag === 'button' && el.props['data-rail'] === 'tool' && el.props['data-nav'] === 'trash')
  assert.equal(nav.length, 1, 'one sidebar recycle-bin entry')
  assert.equal(nav[0].props.title, '回收站')
  await click(x, button(has('data-nav', 'trash')), 'sidebar recycle bin')
  return find(x, present('data-note-trash-view'), 'trash view')
}
async function openTrashMenu(x, trashId) {
  await click(x, button(has('data-trash-row-menu', trashId)), 'trash row menu ' + trashId)
  return find(x, present('data-lib-menu'), 'trash menu')
}
const callsOf = (x, action) => x.api.calls.filter((call) => call.action === action)

test('library rows keep warm-paper UI and expose per-row edit/trash actions only in a menu', async () => {
  const backend = createBackend({ title: '列表里的生成标题' })
  const x = await mount(backend)
  const root = find(x, (el) => typeof el.props.className === 'string' && el.props.className.includes('bn-root--paper'), 'paper root')
  assert.ok(root.props.className.includes('bn-root'))
  assert.equal(find(x, present('data-page'), 'page root').props['data-page'], 'library')
  assert.equal(elements(x).some((el) => el.props['data-note-action'] === 'edit'), false, 'edit action is hidden until menu opens')
  await openMenuFor(x, NOTE_ID)
  const edit = find(x, button(has('data-note-action', 'edit')), 'edit action')
  const trash = find(x, button(has('data-note-action', 'trash')), 'trash action')
  assert.ok(textOf(edit.children).includes('编辑标题与补充'))
  assert.ok(textOf(trash.children).includes('移入回收站'))
  assert.equal(edit.props.role, 'menuitem')
  assert.equal(trash.props.role, 'menuitem')
  assert.ok(edit.props['data-lib-menu-action'] === 'edit')
  assert.ok(trash.props['data-lib-menu-action'] === 'trash')
  assert.ok(elements(x).some((el) => el.props['data-lib-row-menu'] === NOTE_ID))
})

test('edit modal loads revision/editable, cancel sends nothing, save sends exactly normalized manual fields and refreshes', async () => {
  const backend = createBackend({ title: '生成标题 BEFOREEDIT' })
  const x = await mount(backend)
  await openEdit(x)
  assert.equal(backend.getCalls > 0, true)
  assert.equal(find(x, button(present('data-note-edit-cancel'))).props.disabled, false)
  await click(x, button(has('data-note-edit-cancel', 'true')), 'edit cancel')
  assert.equal(elements(x).some((el) => present('data-note-edit-modal')(el)), false, 'cancel closes dialog')
  assert.equal(callsOf(x, 'update_note_details').length, 0, 'cancel must not save')

  await openEdit(x)
  assert.equal(find(x, editTitle).props.value, '生成标题 BEFOREEDIT')
  assert.equal(find(x, editPersonal).props.value, '')
  await change(x, editTitle, '  人工   编辑后的标题  ')
  await change(x, editPersonal, '  第一行个人补充\n第二行保留  ')
  const save = find(x, button(has('data-note-edit-save', 'true')), 'save button')
  assert.equal(save.props.disabled, false)
  await click(x, button(has('data-note-edit-save', 'true')), 'save button')
  const updates = callsOf(x, 'update_note_details')
  assert.equal(updates.length, 1)
  assert.deepEqual(plain(updates[0].payload), {
    noteId: NOTE_ID,
    baseRevision: REV0,
    title: '人工 编辑后的标题',
    personalNote: '第一行个人补充\n第二行保留',
  })
  assert.deepEqual(Object.keys(updates[0].payload).sort(), ['baseRevision', 'noteId', 'personalNote', 'title'])
  assert.equal(elements(x).some((el) => present('data-note-edit-modal')(el)), false, 'dialog closes on save')
  assert.equal(backend.note.title, '人工 编辑后的标题')
  assert.equal(backend.note.personalNote, '第一行个人补充\n第二行保留')
  assert.equal(backend.note.body, BASE_NOTE.body, 'generated body untouched')
  assert.deepEqual(backend.note.claims, BASE_NOTE.claims, 'generated claims untouched')
  assert.deepEqual(backend.note.anchors, BASE_NOTE.anchors, 'generated anchors untouched')
  assert.ok(allText(x).includes('人工 编辑后的标题'), 'list refreshed with saved title')
  assert.ok(toastText(x).includes('已保存标题与个人补充'))
})

test('edit validation disables save at empty/overlong values, reports inline, and allows 120/10000 code-point boundaries', async () => {
  const backend = createBackend({ title: '校验基线' })
  const x = await mount(backend)
  await openEdit(x)
  await change(x, editTitle, '   ')
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, true)
  assert.ok(allText(x).includes('标题不能为空'))
  await change(x, editTitle, '字'.repeat(121))
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, true)
  assert.ok(allText(x).includes('标题不能超过 120 个字符'))
  await change(x, editTitle, '😀'.repeat(120))
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, false, '120 emoji title accepted')
  await change(x, editPersonal, '😀'.repeat(10000))
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, false, '10000 emoji personal accepted')
  await change(x, editPersonal, '😀'.repeat(10001))
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, true)
  assert.ok(allText(x).includes('个人补充不能超过 10000 个字符'))
  assert.equal(backend.updateCalls, 0, 'invalid drafts never reach the write API')
  await click(x, button(has('data-note-edit-cancel', 'true')), 'cancel invalid')
})

test('stale edit keeps draft, explains conflict, disables blind retry, and reopening reloads latest data', async () => {
  const backend = createBackend({ title: '后台最新标题', updateFailCode: 'NOTE_CHANGED' })
  const x = await mount(backend)
  await openEdit(x)
  const initialGets = backend.getCalls
  await change(x, editTitle, '我的未保存草稿 STALEKEEP')
  await click(x, button(has('data-note-edit-save', 'true')), 'stale save')
  assert.equal(backend.updateCalls, 1)
  assert.ok(find(x, present('data-note-edit-error'), 'stale error').props['data-error-code'] === 'NOTE_CHANGED')
  assert.ok(allText(x).includes('已在别处或后台变化'))
  assert.ok(allText(x).includes('未自动覆盖或重试'))
  assert.equal(find(x, editTitle).props.value, '我的未保存草稿 STALEKEEP', 'draft remains')
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, true, 'stale draft cannot blind retry')
  x.runtime.click(button(has('data-note-edit-save', 'true')))
  await x.runtime.settle(x.root)
  assert.equal(backend.updateCalls, 1, 'clicking disabled save sends no second request')
  await click(x, button(has('data-note-edit-cancel', 'true')), 'close stale draft')
  // A real unmount clears state, but this fake runtime keeps hook slots. Mount
  // a fresh real NoteEditModal against the same backend to verify clean reopen.
  const freshRoot = x.runtime.React.createElement(x.T.components.NoteEditModal, {
    t: x.t, api: x.api, noteId: NOTE_ID, opener: null,
    onClose: () => {}, notify: () => {},
  })
  await x.runtime.settle(freshRoot)
  assert.equal(backend.getCalls > initialGets, true, 'reopen fetches latest')
  const reloaded = x.runtime.elements().find(editTitle)
  assert.ok(reloaded, 'reopened real edit modal rendered')
  assert.equal(reloaded.props.value, '后台最新标题', 'draft is not silently reused')
})

test('soft delete confirms with freshly loaded baseRevision, sends only once when double-clicked, refreshes and shows toast', async () => {
  const backend = createBackend({ title: '待回收标题 TRASHME' })
  let x = await mount(backend)
  await openMenuFor(x, NOTE_ID)
  await click(x, button(has('data-note-action', 'trash')), 'trash menu item')
  assert.ok(find(x, present('data-note-trash-confirm'), 'trash confirm dialog'))
  assert.ok(allText(x).includes('之后可恢复'))
  assert.equal(backend.trashCalls, 0, 'opening confirmation does not delete')
  await click(x, button(has('data-note-trash-cancel', 'true')), 'cancel trash')
  assert.equal(backend.trashCalls, 0)
  assert.equal(elements(x).some((el) => present('data-note-trash-confirm')(el)), false)

  await openMenuFor(x, NOTE_ID)
  await click(x, button(has('data-note-action', 'trash')), 'trash menu item again')
  await click(x, button(has('data-note-trash-submit', 'true')), 'confirm trash')
  const deletes = callsOf(x, 'trash_note')
  assert.equal(deletes.length, 1)
  assert.deepEqual(plain(deletes[0].payload), { noteId: NOTE_ID, baseRevision: REV0, confirm: true })
  assert.equal(elements(x).some((el) => present('data-note-trash-confirm')(el)), false)
  assert.equal(elements(x).some((el) => el.props['data-lib-row-menu'] === NOTE_ID), false, 'deleted row leaves active library')
  assert.ok(toastText(x).includes('已将'), 'soft-delete toast was: ' + JSON.stringify(toastText(x)))
  assert.ok(toastText(x).includes('待回收标题 TRASHME'))
  assert.ok(toastText(x).includes('移入回收站'))

  const deferred = createBackend({ title: '双击测试标题', deferTrash: true })
  x = await mount(deferred)
  await openMenuFor(x, NOTE_ID)
  await click(x, button(has('data-note-action', 'trash')), 'trash menu for double click')
  const submit = button(has('data-note-trash-submit', 'true'))
  assert.ok(x.runtime.findClickable(submit))
  assert.equal(x.runtime.click(submit), true)
  await x.runtime.settle(x.root)
  assert.equal(x.runtime.click(submit), true, 'second click during pending request')
  assert.equal(deferred.trashAttempts, 1, 'busy guard blocks duplicate delete')
  assert.equal(deferred.trashCalls, 0, 'first request is still pending')
  deferred.releaseTrash()
  await x.runtime.settle(x.root)
  await x.runtime.settle(x.root)
  assert.equal(deferred.trashCalls, 1)
  assert.equal(deferred.trash.length, 1)
  assert.ok(toastText(x).includes('已将'))
  assert.ok(toastText(x).includes('移入回收站'))
})

test('soft delete failure keeps the dialog with an inline error and retry succeeds', async () => {
  const backend = createBackend({ title: '失败可重试', trashFailTimes: 1 })
  const x = await mount(backend)
  await openMenuFor(x, NOTE_ID)
  await click(x, button(has('data-note-action', 'trash')), 'trash menu')
  await click(x, button(has('data-note-trash-submit', 'true')), 'failing trash submit')
  assert.equal(backend.trashCalls, 1)
  assert.ok(find(x, present('data-note-trash-confirm'), 'dialog remains after failure'))
  assert.ok(find(x, present('data-note-trash-error'), 'inline failure').children.length > 0)
  const retry = find(x, button(has('data-note-trash-submit', 'true')), 'retry trash')
  assert.equal(retry.props.disabled, false)
  await click(x, button(has('data-note-trash-submit', 'true')), 'retry trash')
  assert.equal(backend.trashCalls, 2)
  assert.equal(backend.trash.length, 1)
  assert.equal(elements(x).some((el) => present('data-note-trash-confirm')(el)), false)
})

test('trash lists metadata, restore refreshes and now shows the restored toast, and failure stays retryable inline', async () => {
  const backend = createBackend({ seedTrash: 2, restoreFailTimes: 1 })
  const x = await mount(backend)
  const before = callsOf(x, 'restore_note_from_trash').length
  await openTrash(x)
  const rows = elements(x).filter((el) => present('data-trash-row')(el))
  assert.equal(rows.length, 2)
  assert.ok(allText(x).includes('回收站辣子鸡 FIXTURETRASH1'))
  assert.ok(allText(x).includes('含逐字稿'))
  assert.ok(allText(x).includes('无逐字稿'))
  assert.ok(allText(x).includes('3 个历史版本'))
  const id1 = 'trash_fixture_000001'
  await openTrashMenu(x, id1)
  await click(x, button(has('data-trash-action', 'restore')), 'restore menu item')
  const restores = callsOf(x, 'restore_note_from_trash')
  assert.equal(restores.length - before, 1)
  assert.deepEqual(plain(restores[restores.length - 1].payload), { trashId: id1 })
  assert.ok(find(x, present('data-trash-error'), 'restore failure row'), 'failed restore keeps inline row error')
  assert.ok(textOf(find(x, present('data-trash-error')).children).length > 0)
  assert.equal(elements(x).some((el) => el.props['data-trash-id'] === id1 && present('data-trash-row')(el)), true, 'failed item remains listed')
  assert.equal(backend.note.id, NOTE_ID, 'failed restore did not replace backend state')
  assert.equal(backend.trash.length, 2, 'failed restore leaves both trashed entries available')

  await openTrashMenu(x, id1)
  await click(x, button(has('data-trash-action', 'restore')), 'retry restore')
  assert.equal(callsOf(x, 'restore_note_from_trash').length, 2)
  assert.equal(elements(x).some((el) => present('data-trash-row')(el) && el.props['data-trash-id'] === id1), false, 'restored row left trash')
  assert.ok(toastText(x).includes('已恢复'), 'successful restore must show a toast')
  assert.ok(toastText(x).includes('回收站辣子鸡 FIXTURETRASH1'))
  await click(x, button(has('data-source-library', 'bilibili')), 'leave trash view via library')
  assert.ok(elements(x).some((el) => el.props['data-lib-row-menu'] === backend.note.id), 'restored note returns to active library')
})

test('trash list failure shows a retryable error state and recovers when the backend works again', async () => {
  const backend = createBackend({ seedTrash: 1, listTrashFailAlways: true })
  const x = await mount(backend)
  await openTrash(x)
  assert.ok(find(x, present('data-note-trash-error'), 'trash load error'))
  assert.ok(allText(x).includes('回收站读取失败'))
  const retry = find(x, button(has('data-note-trash-retry', 'true')), 'trash retry')
  assert.notEqual(retry.props.disabled, true)
  backend.setListTrashFail(false)
  await click(x, button(has('data-note-trash-retry', 'true')), 'retry list trash')
  assert.equal(elements(x).filter((el) => present('data-trash-row')(el)).length, 1)
  assert.ok(allText(x).includes('回收站辣子鸡 FIXTURETRASH1'))
})

test('permanent purge requires a second explicit confirmation; cancel writes nothing and failed cleanup can retry', async () => {
  const backend = createBackend({ seedTrash: 1, purgeFailTimes: 1 })
  const x = await mount(backend)
  await openTrash(x)
  const id = 'trash_fixture_000001'
  await openTrashMenu(x, id)
  await click(x, button(has('data-trash-action', 'purge')), 'purge menu item')
  assert.ok(find(x, present('data-note-purge-confirm'), 'purge confirmation dialog'))
  assert.ok(allText(x).includes('永久清除'))
  assert.ok(allText(x).includes('之后无法恢复'))
  assert.equal(callsOf(x, 'purge_note_from_trash').length, 0, 'opening purge dialog sends nothing')
  await click(x, button(has('data-note-purge-cancel', 'true')), 'cancel purge')
  assert.equal(callsOf(x, 'purge_note_from_trash').length, 0)
  assert.equal(backend.trash.length, 1)
  assert.equal(elements(x).some((el) => present('data-note-purge-confirm')(el)), false)

  await openTrashMenu(x, id)
  await click(x, button(has('data-trash-action', 'purge')), 'purge menu again')
  await click(x, button(has('data-note-purge-submit', 'true')), 'confirm failing purge')
  const attempts = callsOf(x, 'purge_note_from_trash')
  assert.equal(attempts.length, 1)
  assert.deepEqual(plain(attempts[0].payload), { trashId: id, confirm: true })
  assert.ok(find(x, present('data-note-purge-confirm'), 'purge dialog remains after failure'))
  assert.ok(find(x, present('data-note-purge-error'), 'inline purge failure'))
  assert.equal(find(x, button(has('data-note-purge-submit', 'true'))).props.disabled, false)
  await click(x, button(has('data-note-purge-submit', 'true')), 'retry purge')
  assert.equal(callsOf(x, 'purge_note_from_trash').length, 2)
  assert.equal(backend.trash.length, 0)
  assert.equal(elements(x).some((el) => present('data-note-purge-confirm')(el)), false)
  assert.ok(elements(x).some((el) => present('data-trash-empty')(el)), 'trash becomes empty after purge')
  assert.ok(toastText(x).includes('已永久清除'))
})

test('manual/personal flags show in library; reading view exposes one title-adjacent edit button and labels personal note as non-evidence', async () => {
  const personal = '这是我自己记的补充。\n第二行：不是视频证据。'
  const backend = createBackend({ manual: true, title: '人工改过的标题 READTAG', personal })
  let x = await mount(backend)
  assert.ok(elements(x).some((el) => el.props['data-note-flag'] === 'manual-title'))
  assert.ok(elements(x).some((el) => el.props['data-note-flag'] === 'personal-note'))
  assert.ok(allText(x).includes('已人工修改'))
  assert.ok(allText(x).includes('含个人补充'))

  x = await mount(backend, { ui: { page: 'read', activeNoteId: NOTE_ID } })
  const section = find(x, present('data-read-personal-note'), 'personal note section')
  assert.ok(textOf(section.children).includes(personal))
  assert.ok(textOf(section.children).includes('个人补充'))
  assert.ok(textOf(section.children).includes('本人填写，不是视频证据'))
  assert.ok(elements(x).some((el) => el.props['data-read-manual-title'] === 'true'))
  const titleRow = find(x, (el) => el.props.className === 'bn-rd-title-row', 'reader title row')
  const title = find(x, (el) => el.tag === 'h1' && el.props.className === 'bn-rd-title', 'reader title')
  assert.equal(textOf(title.children), '人工改过的标题 READTAG')
  const readerEdits = elements(x).filter((el) => el.tag === 'button' && el.props['data-read-title-edit'] === 'true')
  assert.equal(readerEdits.length, 1, 'exactly one explicit title-adjacent edit entry')
  const readerEdit = readerEdits[0]
  const titleRowButtons = titleRow.children.filter((child) => child && typeof child === 'object' && child.type === 'button')
  assert.equal(titleRowButtons.length, 1, 'button is a direct title-row sibling')
  const rawEdit = titleRowButtons[0]
  assert.equal(rawEdit.props['data-read-title-edit'], 'true')
  const rawPen = rawEdit.children.find((child) => child && typeof child === 'object' && typeof child.type === 'function')
  assert.equal(rawPen.type.name, 'Icon')
  assert.equal(rawPen.props.name, 'pen')
  assert.equal(rawPen.props.size, 16)
  assert.equal(readerEdit.props.type, 'button')
  assert.equal(readerEdit.props.title, '编辑标题与补充')
  assert.equal(readerEdit.props['aria-label'], '编辑标题与补充')
  assert.equal(textOf(readerEdit.children).trim(), '修改')
  const pen = elements(x).find((el) => el.tag === 'svg' && el.children.some((child) => child && child.props && String(child.props.d || '').startsWith('M3 17')))
  assert.ok(pen, 'rendered pen icon')
  assert.equal(pen.props.width, 16)
  assert.equal(pen.props.stroke, 'currentColor')
  assert.equal(pen.props['aria-hidden'], true)
  const tools = find(x, (el) => el.props.className === 'bn-rd-tools', 'reader toolbar')
  assert.equal(tools.children.some((child) => child && typeof child === 'object' && child.type === 'button' && child.props['data-read-title-edit'] === 'true'), false, 'no duplicate edit action in the toolbar')
  assert.equal(textOf(tools.children).includes('修改'), false)
  const buttons = elements(x).filter((el) => el.tag === 'button')
  const forbidden = ['编辑标题与补充', '移入回收站', '编辑标题', '回收站']
  // The adaptive left rail owns the recycle-bin entry and the title row owns
  // the explicit edit action. No other reader control may duplicate either.
  const trashNav = buttons.find((el) => el.props['data-nav'] === 'trash')
  assert.ok(trashNav, 'sidebar keeps the recycle-bin entry while reading')
  assert.equal(trashNav.props['data-rail'], 'tool')
  for (const el of buttons) {
    if (el.props['data-nav'] === 'trash' || el.props['data-read-title-edit'] === 'true') continue
    const label = textOf(el.children).trim()
    for (const word of forbidden) assert.equal(label.includes(word), false, 'reader toolbar must not add: ' + label)
  }
  assert.equal(elements(x).some((el) => el.props['data-note-action'] === 'edit' || el.props['data-note-action'] === 'trash'), false)
  assert.equal(callsOf(x, 'update_note_details').length, 0)
})

test('reader title edit opens the prefilled existing dialog without writing and cancel closes it unchanged', async () => {
  const personal = '原有个人补充：另一行\n保留原文'
  const backend = createBackend({ manual: true, title: '正文里的手改标题 ORIGINALDRAFT', personal })
  const x = await mount(backend, { ui: { page: 'read', activeNoteId: NOTE_ID } })
  const beforeGets = backend.getCalls
  await click(x, button(has('data-read-title-edit', 'true')), 'title-adjacent edit button')
  find(x, present('data-note-edit-modal'), 'edit dialog opened from reader')
  assert.ok(backend.getCalls > beforeGets, 'opening reads the latest note through the existing dialog')
  assert.equal(find(x, editTitle).props.value, '正文里的手改标题 ORIGINALDRAFT')
  assert.equal(find(x, editPersonal).props.value, personal)
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, true, 'pristine prefilled fields have nothing to save yet')
  assert.equal(callsOf(x, 'update_note_details').length, 0, 'opening never writes')
  await click(x, button(has('data-note-edit-cancel', 'true')), 'cancel reader edit')
  assert.equal(elements(x).some((el) => present('data-note-edit-modal')(el)), false, 'cancel closes the dialog')
  assert.equal(callsOf(x, 'update_note_details').length, 0, 'cancel sends no write')
  assert.equal(backend.note.title, '正文里的手改标题 ORIGINALDRAFT')
  assert.equal(backend.note.personalNote, personal)
})

test('reader title edit adds a missing personal supplement and refreshes title, manual badge and paper section', async () => {
  const backend = createBackend({ title: '尚未手改的生成标题 READEMPTY' })
  const x = await mount(backend, { ui: { page: 'read', activeNoteId: NOTE_ID } })
  assert.equal(elements(x).some((el) => present('data-read-personal-note')(el)), false, 'no personal section before first edit')
  assert.equal(elements(x).some((el) => el.props['data-read-manual-title'] === 'true'), false)
  await click(x, button(has('data-read-title-edit', 'true')), 'reader title edit with no supplement')
  assert.equal(find(x, editTitle).props.value, '尚未手改的生成标题 READEMPTY')
  assert.equal(find(x, editPersonal).props.value, '')
  await change(x, editTitle, '  从正文写下的标题   READADDED  ')
  await change(x, editPersonal, '  第一行自己的补充\n第二行：凉了更香  ')
  await click(x, button(has('data-note-edit-save', 'true')), 'save new title and supplement')
  const updates = callsOf(x, 'update_note_details')
  assert.equal(updates.length, 1)
  assert.deepEqual(plain(updates[0].payload), {
    noteId: NOTE_ID,
    baseRevision: REV0,
    title: '从正文写下的标题 READADDED',
    personalNote: '第一行自己的补充\n第二行：凉了更香',
  })
  assert.deepEqual(Object.keys(updates[0].payload).sort(), ['baseRevision', 'noteId', 'personalNote', 'title'])
  assert.equal(elements(x).some((el) => present('data-note-edit-modal')(el)), false, 'dialog closes after save')
  assert.equal(backend.note.title, '从正文写下的标题 READADDED')
  assert.equal(backend.note.personalNote, '第一行自己的补充\n第二行：凉了更香')
  assert.equal(backend.note.body, BASE_NOTE.body, 'generated body stays untouched')
  assert.deepEqual(backend.note.claims, BASE_NOTE.claims, 'generated claims stay untouched')
  assert.deepEqual(backend.note.anchors, BASE_NOTE.anchors, 'generated anchors stay untouched')
  const title = find(x, (el) => el.tag === 'h1' && el.props.className === 'bn-rd-title', 'updated reader title')
  assert.equal(textOf(title.children), '从正文写下的标题 READADDED')
  assert.ok(elements(x).some((el) => el.props['data-read-manual-title'] === 'true'), 'manual badge appears after title edit')
  const section = find(x, present('data-read-personal-note'), 'new personal section')
  assert.ok(textOf(section.children).includes('第一行自己的补充\n第二行：凉了更香'))
  assert.ok(textOf(section.children).includes('个人补充'))
  assert.ok(textOf(section.children).includes('本人填写，不是视频证据'))
  assert.ok(toastText(x).includes('已保存标题与个人补充'))
})

test('reader title edit modifies existing manual title and supplement in one save without changing quoted evidence', async () => {
  const backend = createBackend({ manual: true, title: '手改旧标题 READORIG', personal: '旧补充，会被本人修改' })
  const x = await mount(backend, { ui: { page: 'read', activeNoteId: NOTE_ID } })
  await click(x, button(has('data-read-title-edit', 'true')), 'reader title edit on manual note')
  assert.equal(find(x, editTitle).props.value, '手改旧标题 READORIG')
  assert.equal(find(x, editPersonal).props.value, '旧补充，会被本人修改')
  await change(x, editTitle, '手改新标题 READNEW')
  await change(x, editPersonal, '新补充：先炸后炒\n第二行保留本人口吻')
  await click(x, button(has('data-note-edit-save', 'true')), 'save manual reader edit')
  const updates = callsOf(x, 'update_note_details')
  assert.equal(updates.length, 1, 'both fields save in one request')
  assert.deepEqual(plain(updates[0].payload), {
    noteId: NOTE_ID,
    baseRevision: REV0,
    title: '手改新标题 READNEW',
    personalNote: '新补充：先炸后炒\n第二行保留本人口吻',
  })
  assert.equal(backend.note.title, '手改新标题 READNEW')
  assert.equal(backend.note.personalNote, '新补充：先炸后炒\n第二行保留本人口吻')
  assert.equal(backend.note.body, BASE_NOTE.body, 'generated body stays read-only')
  assert.deepEqual(backend.note.claims, BASE_NOTE.claims, 'generated claims stay read-only')
  assert.deepEqual(backend.note.anchors, BASE_NOTE.anchors, 'generated anchors stay read-only')
  const title = find(x, (el) => el.tag === 'h1' && el.props.className === 'bn-rd-title', 'updated manual reader title')
  assert.equal(textOf(title.children), '手改新标题 READNEW')
  assert.ok(elements(x).some((el) => el.props['data-read-manual-title'] === 'true'))
  const section = find(x, present('data-read-personal-note'), 'updated personal section')
  assert.ok(textOf(section.children).includes('新补充：先炸后炒\n第二行保留本人口吻'))
  assert.equal(textOf(section.children).includes('旧补充，会被本人修改'), false)
  assert.ok(textOf(section.children).includes('本人填写，不是视频证据'))
  assert.equal(find(x, button(has('data-read-title-edit', 'true'))).props.disabled, undefined, 'edit remains available after save')
  assert.ok(toastText(x).includes('已保存标题与个人补充'))
})

test('selected favourite uses one name for top crumb and page heading; recycle bin lives only in the adaptive sidebar tools', async () => {
  const backend = createBackend()
  const x = await mount(backend, { ui: { page: 'library', libraryCollectionId: 'fav_1' } })
  const crumb = find(x, (el) => el.props.className === 'bn-top-crumb-title', 'top crumb current title')
  assert.equal(textOf(crumb.children), '餐饮')
  const crumbLinks = elements(x).filter((el) => el.tag === 'button' && String(el.props.className || '').includes('bn-top-crumb-link'))
  assert.deepEqual(crumbLinks.map((el) => textOf(el.children)), ['知库', 'B站笔记', '餐饮'], 'visible breadcrumb ends with the selected favourite')
  assert.equal(crumbLinks[2].props['data-crumb-collection'], 'fav_1')
  const heading = find(x, (el) => el.tag === 'h1', 'library heading')
  const headingText = textOf(heading.children)
  assert.ok(headingText.includes('餐饮'), 'heading names the selected favourite: ' + headingText)
  assert.equal(headingText.includes('笔记库'), false, 'heading must not contradict the selected favourite')
  const tools = elements(x).filter((el) => el.tag === 'button' && el.props['data-rail'] === 'tool')
  assert.deepEqual(tools.map((el) => el.props['data-nav']), ['templates', 'settings', 'trash'])
  assert.equal(tools[2].props.title, '回收站')
  assert.equal(tools[2].props['aria-current'], undefined, 'normal library view is not the trash destination')
  assert.equal(elements(x).some((el) => el.props['data-note-trash-toggle'] !== undefined), false, 'old filter-bar trash toggle is gone')
  assert.equal(elements(x).some((el) => String(el.props.className || '').includes('bn-lib-trash-toggle')), false)
  const row = find(x, present('data-lib-row-menu'), 'note row from the favourite')
  assert.ok(row, 'the favourite still lists its note')
})

test('switching account clears stale favourite filter, while ordinary refresh never does', async () => {
  let activeMid = 10001
  let transientEmptyCollections = false
  const colA = { id: 'fav_1', title: '餐饮', source: 'bilibili', sourceId: '1001', count: 3, noteCount: 1, noteCountKnown: true }
  const colB = { id: 'fav_2', title: '笔记软件', source: 'bilibili', sourceId: '1002', count: 2, noteCount: 1, noteCountKnown: true }
  const baseApi = (await createBackend()).api
  const api = async (action, payload) => {
    if (action === 'bootstrap') {
      const res = await baseApi(action, payload)
      const cols = transientEmptyCollections ? [] : (activeMid === 10001 ? [colA] : [colB])
      return { __handled: true, value: Object.assign({}, res.value, {
        activeAccountMid: activeMid,
        collections: cols,
        sources: [{ id: 'bilibili', title: 'B站笔记', available: true, collections: cols }],
      }) }
    }
    return baseApi(action, payload)
  }
  const x = await mount({ api }, { ui: { page: 'library', libraryCollectionId: 'fav_1' } })
  await x.runtime.settle(x.root)
  const crumbText = () => textOf(find(x, (el) => el.props.className === 'bn-top-crumb-title', 'top crumb').children)
  assert.equal(crumbText(), '餐饮', 'initial account favourite filter kept on mount')

  transientEmptyCollections = true
  x.runtime.fireWindow('bili-notes:data-changed')
  await x.runtime.settle(x.root)
  assert.equal(crumbText(), '餐饮', 'ordinary refresh with transiently empty collections does not clear selected favourite')

  transientEmptyCollections = false
  activeMid = 20002
  x.runtime.fireWindow('bili-notes:account-changed')
  await x.runtime.settle(x.root)
  assert.equal(crumbText(), '笔记库', 'account switch resets favourite filter so old account folder is not kept open')
  assert.ok(allText(x).includes('笔记软件'), 'new account collection visible in sidebar after switch')
})


test('sidebar recycle bin opens the global trash view from another page, marks itself current and leaves on normal navigation', async () => {
  const backend = createBackend({ seedTrash: 1 })
  const x = await mount(backend, { ui: { page: 'templates', libraryCollectionId: 'fav_1' } })
  const view = await openTrash(x)
  assert.equal(view.props['data-note-trash-view'], 'true')
  assert.equal(find(x, (el) => el.props.className === 'bn-page bn-pg-lib').props['data-page'], 'library')
  const trashNav = find(x, button(has('data-nav', 'trash')), 'trash tool row')
  assert.equal(trashNav.props['data-rail'], 'tool')
  assert.equal(trashNav.props['aria-current'], 'page')
  assert.ok(String(trashNav.props.className).includes('is-on'))
  assert.ok(elements(x).some((el) => present('data-trash-row')(el)), 'trash items listed')
  await click(x, button(has('data-source-library', 'bilibili')), 'normal library destination')
  assert.equal(elements(x).some((el) => el.props['data-note-trash-view'] === 'true'), false, 'normal library leaves trash')
  const after = find(x, button(has('data-nav', 'trash')), 'trash tool row after leaving')
  assert.equal(after.props['aria-current'], undefined)
})

test('stale backend get_note without revision fails closed with one sentence in both edit and trash dialogs', async () => {
  const backend = createBackend({ legacyGet: true })
  const x = await mount(backend)
  await openEdit(x)
  const editErr = find(x, (el) => el.props.className === 'bn-inline-error', 'edit load error')
  assert.equal(textOf(editErr.children), '读取最新内容失败')
  assert.equal(find(x, button(has('data-note-edit-save', 'true'))).props.disabled, true, 'cannot save without a revision')
  assert.equal(callsOf(x, 'update_note_details').length, 0)
  assert.equal(callsOf(x, 'trash_note').length, 0)
  await click(x, button(has('data-note-edit-cancel', 'true')), 'close edit load error')
  const read = await mount(backend, { ui: { page: 'read', activeNoteId: NOTE_ID } })
  await click(read, button(has('data-read-title-edit', 'true')), 'reader edit button against stale backend')
  const readErr = find(read, (el) => el.props.className === 'bn-inline-error', 'reader edit load error')
  assert.equal(textOf(readErr.children), '读取最新内容失败', 'reader entry shows the same single sentence')
  assert.equal(find(read, button(has('data-note-edit-save', 'true'))).props.disabled, true, 'reader entry cannot save without a revision')
  assert.equal(callsOf(read, 'update_note_details').length, 0)
  await click(read, button(has('data-note-edit-cancel', 'true')), 'close reader load error')
  find(read, (el) => el.tag === 'h1' && el.props.className === 'bn-rd-title', 'reader keeps the existing title')
  await openMenuFor(x, NOTE_ID)
  await click(x, button(has('data-note-action', 'trash')), 'open trash confirmation')
  find(x, present('data-note-trash-confirm'), 'trash confirm modal')
  const trashErr = find(x, (el) => el.props.className === 'bn-inline-error', 'trash load error')
  assert.equal(textOf(trashErr.children), '无法确认这篇笔记的最新版本')
  assert.equal(find(x, button(has('data-note-trash-submit', 'true'))).props.disabled, true, 'cannot move without a revision')
  assert.equal(callsOf(x, 'trash_note').length, 0)
  assert.equal(backend.trash.length, 0)
})
