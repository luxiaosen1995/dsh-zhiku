import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { createStore } from '../src/store.js'
import { createNoteLifecycle } from '../src/note-lifecycle.js'
import { createAccountLocalCleanup } from '../src/account-local-cleanup.js'
import { collectionDirFor } from '../src/paths.js'
import { createApiHandler, API_PATH } from '../src/http.js'

const ORIGIN = 'http://127.0.0.1:8888'
const STAMP = '2026-12-25T08:00:00.000Z'
const DEMO = JSON.parse(fs.readFileSync(new URL('../fixtures/demo-lajizi.json', import.meta.url), 'utf8'))

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiku-acct-clean-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

function makeFixture(t, opts = {}) {
  const workspacePath = tempDir(t)
  const store = createStore({ workspacePath, now: () => new Date(STAMP) })
  store.ensure()
  const noteLifecycle = createNoteLifecycle({ store, now: () => new Date(STAMP) })
  const paths = store.paths
  const savedAccounts = opts.savedAccounts || [
    { mid: 1001, uname: '森哥甲', active: true, hasCookie: true },
  ]
  const accountSessions = {
    activeMid: () => (savedAccounts.find((a) => a.active)?.mid) || null,
    status: () => ({ accounts: savedAccounts, activeMid: savedAccounts.find((a) => a.active)?.mid || null }),
  }
  function addCollection(id, sourceId, ownerMid, title, dirName) {
    store.saveCollection({
      schemaVersion: 1, id, source: 'bilibili', sourceId, title, kind: 'favorite',
      entries: [],
      fetchedAt: STAMP, updatedAt: STAMP,
      local: { dirName: dirName || id, ...(ownerMid ? { ownerMid } : {}) },
    })
    const full = store.getCollection(id)
    const dir = collectionDirFor(paths, full)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ id }), 'utf8')
    return { col: store.getCollection(id), dir }
  }
  let seq = 0
  function addNote(id, title, collectionIds = []) {
    seq += 1
    const bvid = 'BV1c' + seq.toString(36).padStart(4, '0') + 'ZENJ'
    store.saveNote({
      ...structuredClone(DEMO),
      id, title, demo: false, collectionIds,
      source: { ...DEMO.source, bvid, url: 'https://www.bilibili.com/video/' + bvid, aid: 900000 + seq, title },
      updatedAt: STAMP,
    })
    return store.getNote(id)
  }
  const module = createAccountLocalCleanup({ store, paths, noteLifecycle, accountSessions })
  return { workspacePath, store, paths, noteLifecycle, accountSessions, addCollection, addNote, module, ...module }
}

function makeApi(fixture, extra = {}) {
  const credentialCalls = []
  const retired = []
  const handler = createApiHandler({
    store: fixture.store,
    orchestrator: { mode: 'live', status: () => ({}) },
    account: { status: () => ({ authenticated: false, session: { authenticated: false } }) },
    paths: fixture.paths,
    noteLifecycle: fixture.noteLifecycle,
    config: {},
    state: { workspace: { path: fixture.paths.dataRoot, title: '知库' } },
    webServer: { getOrigin: () => ORIGIN },
    accountSessions: fixture.accountSessions,
    accountLocalCleanup: fixture.module,
    cleanupFolderWorkspaces: async (paths) => { retired.push(...paths); if (extra.failWorkspace) throw new Error('registry down') },
    credentials: {
      ref: 'BILI_NOTES_BILI_COOKIE', available: true, methods: { resolve: true, set: true, unset: true },
      setCookie: async (v) => { credentialCalls.push(['set', v]); return { ok: true } },
      clearCookie: async () => { credentialCalls.push(['clear']); return { ok: true } },
      resolveCookie: async () => ({ state: 'unconfigured' }),
    },
    depsProbe: async () => ({ ok: true, deps: {}, missing: [] }),
    ...extra,
  })
  async function invoke(action, payload = {}) {
    const req = new Readable({ read() {} })
    req.method = 'POST'
    req.url = API_PATH
    req.headers = { 'content-type': 'application/json', origin: ORIGIN }
    req.push(Buffer.from(JSON.stringify({ action, payload }), 'utf8'))
    req.push(null)
    const chunks = []
    const res = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[String(k).toLowerCase()] = v },
      getHeader(k) { return this.headers[String(k).toLowerCase()] },
      end(v) { if (v != null) chunks.push(Buffer.from(String(v))); this.bodyText = Buffer.concat(chunks).toString('utf8') },
    }
    try { await handler(req, res) } finally { req.destroy() }
    return { status: res.statusCode, body: JSON.parse(res.bodyText) }
  }
  return { handler, invoke, credentialCalls, retired }
}

test('listAccountLocalAssets groups folders and notes by ownerMid including accounts already removed from saved list', (t) => {
  const f = makeFixture(t, { savedAccounts: [{ mid: 1001, uname: '森哥甲', active: true }] })
  f.addCollection('fav_11', 11, 1001, '甲的学习夹')
  f.addCollection('fav_21', 21, 2002, '乙已清除的夹一')
  f.addCollection('fav_22', 22, 2002, '乙已清除的夹二')
  f.addCollection('fav_99', 99, null, '无主遗留夹')
  f.addNote('note_lctest_n1a1', '甲笔记', ['fav_11'])
  f.addNote('note_lctest_n2b1', '乙笔记一', ['fav_21'])
  f.addNote('note_lctest_n2b2', '乙笔记二', ['fav_22'])
  f.addNote('note_lctest_n9leg', '无主笔记', ['fav_99'])

  const listB = f.listAccountLocalAssets({ mid: 2002 })
  assert.equal(listB.ok, true)
  const ownerB = listB.owners.find((o) => o.mid === 2002)
  assert.ok(ownerB, 'removed account still appears as local asset owner')
  assert.equal(ownerB.saved, false)
  assert.equal(ownerB.uname, null)
  assert.equal(ownerB.folderCount, 2)
  assert.equal(listB.folders.length, 2)
  assert.deepEqual(listB.notes.map((n) => n.noteId).sort(), ['note_lctest_n2b1', 'note_lctest_n2b2'])
  assert.ok(listB.notes.every((n) => n.relPath.indexOf('收藏夹/') === 0))
  assert.ok(!JSON.stringify(listB.folders).includes('甲') && !JSON.stringify(listB.notes).includes('甲'))

  const listA = f.listAccountLocalAssets({ mid: 1001 })
  assert.deepEqual(listA.folders.map((x) => x.collectionId), ['fav_11'])
  assert.deepEqual(listA.notes.map((n) => n.noteId), ['note_lctest_n1a1'])

  assert.throws(() => f.listAccountLocalAssets({ mid: 0 }), (e) => e.code === 'INVALID_ACCOUNT_MID')
})

test('removeSelectedLocalAssets refuses cross-account ids, requires confirm, protects junctions and shared dirs', async (t) => {
  const f = makeFixture(t)
  const a = f.addCollection('fav_11', 11, 1001, '甲夹')
  const b = f.addCollection('fav_22', 22, 2002, '乙夹')
  f.addNote('note_lctest_own1', '甲笔记', ['fav_11'])
  f.addNote('note_lctest_own2', '乙笔记', ['fav_22'])
  const api = makeApi(f)

  const noConfirm = await api.invoke('remove_account_local_assets', { mid: 1001, collectionIds: ['fav_11'] })
  assert.equal(noConfirm.status, 400)
  assert.equal(noConfirm.body.error.code, 'CONFIRM_REQUIRED')
  assert.ok(fs.existsSync(a.dir))

  const badMid = await api.invoke('remove_account_local_assets', { mid: 'abc', confirm: true, noteIds: ['note_lctest_own1'] })
  assert.equal(badMid.status, 400)
  assert.equal(badMid.body.error.code, 'INVALID_ACCOUNT_MID')

  // Attempt to remove B's folder and note while specifying mid A -> must refuse/skips without touching them.
  const cross = await api.invoke('remove_account_local_assets', {
    mid: 1001, confirm: true,
    noteIds: ['note_lctest_own2'], collectionIds: ['fav_22'],
  })
  assert.equal(cross.body.ok, true, 'envelope ok; inner result reports skips')
  assert.equal(cross.body.data.summary.trashedNotes, 0)
  assert.equal(cross.body.data.summary.removedFolders, 0)
  assert.ok(fs.existsSync(path.join(b.dir, 'notes')))
  assert.ok(fs.existsSync(f.noteLifecycle && f.store.getNote('note_lctest_own2') ? b.dir : ''), 'B folder still intact')
  assert.ok(f.store.getCollection('fav_22'), 'B index still present')
  assert.ok(!f.noteLifecycle.isHidden('note_lctest_own2'), 'B note not trashed')
  assert.equal(cross.body.data.failedNotes.length + cross.body.data.skippedNotes.length, 1)
  assert.equal(cross.body.data.skippedFolders.length, 1)

  // Junction/symlink folder pointing outside dataRoot is refused.
  const outside = tempDir(t)
  fs.writeFileSync(path.join(outside, 'keep-me.txt'), 'external data', 'utf8')
  const linkPath = path.join(f.paths.favoritesDir, 'fav_77')
  fs.symlinkSync(outside, linkPath, 'junction')
  f.store.saveCollection({
    schemaVersion: 1, id: 'fav_77', source: 'bilibili', sourceId: 77, title: '链接夹', kind: 'favorite',
    entries: [], fetchedAt: STAMP, updatedAt: STAMP, local: { dirName: 'fav_77', ownerMid: 1001 },
  })
  const symRes = await api.invoke('remove_account_local_assets', { mid: 1001, confirm: true, collectionIds: ['fav_77'] })
  assert.equal(symRes.body.data.summary.removedFolders, 0)
  assert.equal(fs.readFileSync(path.join(outside, 'keep-me.txt'), 'utf8'), 'external data', 'external target never deleted')
  assert.ok(f.store.getCollection('fav_77'), 'symlink folder index not removed on refusal')

  // Shared directory referenced by another collection record is preserved.
  const sharedDir = path.join(f.paths.favoritesDir, 'shared_dup')
  fs.mkdirSync(sharedDir, { recursive: true })
  fs.writeFileSync(path.join(sharedDir, 'sentinel.txt'), 'keep', 'utf8')
  for (const [id, srcId, om] of [['fav_51', 51, 1001], ['fav_52', 52, 2002]]) {
    f.store.saveCollection({ schemaVersion: 1, id, source: 'bilibili', sourceId: srcId, title: id, kind: 'favorite', entries: [], fetchedAt: STAMP, updatedAt: STAMP, local: { dirName: 'shared_dup', ownerMid: om } })
  }
  const shRes = await api.invoke('remove_account_local_assets', { mid: 1001, confirm: true, collectionIds: ['fav_51'] })
  assert.equal(shRes.body.data.summary.removedFolders, 0)
  assert.ok(fs.existsSync(path.join(sharedDir, 'sentinel.txt')))
  assert.ok(f.store.getCollection('fav_52'))
  assert.deepEqual(api.credentialCalls, [], 'never touches cookies or credentials')
})

test('single note removal moves to recycle bin and is restorable; folder removal cleans directory, index and workspaces without touching other accounts', async (t) => {
  const f = makeFixture(t, { savedAccounts: [{ mid: 1001, uname: '森哥甲', active: true }] })
  const fa = f.addCollection('fav_11', 11, 1001, '甲夹')
  const fb1 = f.addCollection('fav_21', 21, 2002, '乙夹一')
  const fb2 = f.addCollection('fav_22', 22, 2002, '乙夹二')
  f.addNote('note_lctest_aonly', '甲的笔记', ['fav_11'])
  f.addNote('note_lctest_bnote1', '乙笔记1', ['fav_21'])
  f.addNote('note_lctest_bnote2', '乙笔记2', ['fav_21'])
  f.addNote('note_lctest_bnote3', '乙笔记3', ['fav_22'])
  fs.writeFileSync(path.join(fb2.dir, '封面缓存说明.txt'), 'cache info', 'utf8')
  const api = makeApi(f)

  const one = await api.invoke('remove_account_local_assets', { mid: 2002, confirm: true, noteIds: ['note_lctest_bnote1'] })
  assert.equal(one.body.data.ok, true)
  assert.equal(one.body.data.summary.trashedNotes, 1)
  const loc1 = f.store.noteLocation('note_lctest_bnote1')
  assert.equal(loc1, null, 'canonical json moved out of active notes dir')
  const trashItems = f.noteLifecycle.listTrash().items
  const entry = trashItems.find((x) => x.noteId === 'note_lctest_bnote1')
  assert.ok(entry, 'note is in recycle bin and can be restored')
  const restored = f.noteLifecycle.restoreFromTrash({ trashId: entry.trashId })
  assert.equal(restored.ok, true)
  assert.ok(f.store.getNote('note_lctest_bnote1'), 'restored back to disk')

  // Now select both of B's folders (no explicit noteIds) -> all notes inside them go to recycle bin first.
  const foldersRes = await api.invoke('remove_account_local_assets', {
    mid: 2002, confirm: true, collectionIds: ['fav_21', 'fav_22'], noteIds: [],
  })
  assert.equal(foldersRes.body.data.ok, true, JSON.stringify(foldersRes.body))
  assert.equal(foldersRes.body.data.summary.removedFolders, 2)
  assert.equal(foldersRes.body.data.summary.trashedNotes, 3)
  assert.equal(fs.existsSync(fb1.dir), false)
  assert.equal(fs.existsSync(fb2.dir), false)
  assert.equal(f.store.getCollection('fav_21'), null)
  assert.equal(f.store.getCollection('fav_22'), null)
  assert.ok(!f.store.listNotes().some((n) => n.id.startsWith('note_lctest_bnote')), 'kb index cleaned')
  assert.equal(api.retired.length, 2, 'host workspace retirement callback ran with deleted folders')
  assert.equal(foldersRes.body.data.deletedPaths, undefined, 'absolute internal paths stripped from API response')

  // Other account and unowned things untouched.
  assert.ok(fs.existsSync(fa.dir))
  assert.ok(f.store.getNote('note_lctest_aonly'))
  assert.ok(f.store.getCollection('fav_11'))

  const after = await api.invoke('list_account_local_assets', { mid: 2002 })
  assert.equal(after.body.data.folders.length, 0)
  assert.equal(after.body.data.notes.length, 0)
  assert.deepEqual(api.credentialCalls, [])
})

test('folder is NOT deleted if one of its notes fails to move to recycle bin', (t) => {
  const base = makeFixture(t)
  const fdir = base.addCollection('fav_31', 31, 2002, '乙文件夹')
  base.addNote('note_lctest_ok01', '好笔记', ['fav_31'])
  base.addNote('note_lctest_bad1', '卡住的笔记', ['fav_31'])
  const realLifecycle = base.noteLifecycle
  const flakyLifecycle = {
    ...realLifecycle,
    isHidden: (id) => realLifecycle.isHidden(id),
    trashNote: (p) => {
      if (p.noteId === 'note_lctest_bad1') { const e = new Error('simulated locked file'); e.code = 'NOTE_BUSY'; throw e }
      return realLifecycle.trashNote(p)
    },
  }
  const strictCleanup = createAccountLocalCleanup({ store: base.store, paths: base.paths, noteLifecycle: flakyLifecycle })
  const res = strictCleanup.removeSelectedLocalAssets({ mid: 2002, confirm: true, collectionIds: ['fav_31'] })
  assert.equal(res.ok, false)
  assert.equal(res.summary.trashedNotes, 1)
  assert.equal(res.summary.removedFolders, 0)
  assert.equal(res.failedNotes.length, 1)
  assert.ok(res.failedFolders.some((x) => x.code === 'FOLDER_NOTES_REMAIN'))
  assert.ok(fs.existsSync(fdir.dir), 'folder directory preserved when a note could not move')
  assert.ok(base.store.getCollection('fav_31'), 'folder index preserved')
  assert.ok(base.store.getNote('note_lctest_bad1'), 'unmoved note preserved')
})
test('malicious path-like strings or non-array id payloads never reach filesystem paths', async (t2) => {
  const f = makeFixture(t2)
  const a = f.addCollection('fav_41', 41, 1001, '甲安全夹')
  f.addNote('note_safe_001', '安全笔记', ['fav_41'])
  const api = makeApi(f)
  const badType = await api.invoke('remove_account_local_assets', { mid: 1001, confirm: true, noteIds: 'all' })
  assert.equal(badType.status, 400)
  assert.equal(badType.body.error.code, 'INVALID_IDS')
  const evil = await api.invoke('remove_account_local_assets', {
    mid: 1001, confirm: true,
    noteIds: ['../kb.json', 'notes/evil', 'note_doesnotexist'],
    collectionIds: ['..', 'fav_41/../../outside', 'fav_9999']
  })
  assert.equal(evil.status, 200)
  assert.equal(evil.body.data.summary.removedFolders, 0)
  assert.equal(evil.body.data.summary.trashedNotes, 0)
  assert.ok(fs.existsSync(a.dir))
  assert.ok(f.store.getNote('note_safe_001'))
})
