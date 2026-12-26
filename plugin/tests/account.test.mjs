/**
 * Behavior tests for the real Bilibili account transport (shared task-7).
 *
 * Run from the workspace root:
 *   node --test plugin/tests/account.test.mjs
 *
 * No network and no credentials: every request goes through an injected fake
 * `fetchImpl`, and the cookie is a fake string used only to assert that it is
 * sent as a header and never returned, journaled or written to disk.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { createAccount, planFavoriteOrganize } from '../src/account.js'
import {
  BILI_ACCOUNT_ENDPOINTS,
  FAV_LIMITS,
  createBilibiliTransport,
  findFavoriteDuplicates,
  normalizeFolderId,
} from '../src/bili-account.js'
import { COLLECTION_SCHEMA_VERSION } from '../src/collections.js'
import { createStore } from '../src/store.js'
import { collectionDirFor, resolvePaths } from '../src/paths.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXED_NOW = () => new Date('2026-12-10T06:00:00.000Z')

const SESSDATA = 'sessdata-test-9f3a-secret'
const CSRF = 'csrf-test-7c1d-secret'
const BUVID = 'buvid3-test-5e-secret'
const COOKIE = `SESSDATA=${SESSDATA}; bili_jct=${CSRF}; buvid3=${BUVID}`

const VIDEO_A = { bvid: 'BV1cZWu6ZENJ', aid: 117591288843426, title: '辣子鸡教程' }
const VIDEO_B = { bvid: 'BV1Gx411c7hQ', aid: 8047632, title: '另一条视频' }
const VIDEO_C = { bvid: 'BV1Q541167Qg', aid: 7654321, title: '第三条视频' }
const MID = 9007199

const PATHS = Object.freeze({
  nav: new URL(BILI_ACCOUNT_ENDPOINTS.nav).pathname,
  folderList: new URL(BILI_ACCOUNT_ENDPOINTS.folderListAll).pathname,
  resourceList: new URL(BILI_ACCOUNT_ENDPOINTS.resourceList).pathname,
  deal: new URL(BILI_ACCOUNT_ENDPOINTS.resourceDeal).pathname,
  resourceIds: new URL(BILI_ACCOUNT_ENDPOINTS.resourceIds).pathname,
  folderAdd: new URL(BILI_ACCOUNT_ENDPOINTS.folderAdd).pathname,
  folderInfo: new URL(BILI_ACCOUNT_ENDPOINTS.folderInfo).pathname,
  folderEdit: new URL(BILI_ACCOUNT_ENDPOINTS.folderEdit).pathname,
  folderDelete: new URL(BILI_ACCOUNT_ENDPOINTS.folderDelete).pathname,
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempWorkspace(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-notes-account-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

function jsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
  }
}

function createFakeFetch(routes) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url))
    const call = {
      url: String(url),
      pathname: target.pathname,
      query: Object.fromEntries(target.searchParams.entries()),
      method: options.method ?? 'GET',
      headers: { ...(options.headers ?? {}) },
      body: typeof options.body === 'string' ? options.body : null,
    }
    calls.push(call)
    for (const route of routes) {
      if (route.pathname !== target.pathname) continue
      if (typeof route.match === 'function' && !route.match(target, options)) continue
      const response =
        typeof route.respond === 'function' ? route.respond(target, options, calls) : route.respond
      if (response instanceof Error) throw response
      return response
    }
    return jsonResponse(404, { code: -404, message: 'no fake route' })
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function assertNoSecrets(value, label = 'result') {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const secret of [SESSDATA, CSRF, BUVID, 'SESSDATA=', 'bili_jct=', 'buvid3=']) {
    assert.equal(text.includes(secret), false, `${label} leaked ${secret}`)
  }
}

function navOk() {
  return jsonResponse(200, {
    code: 0,
    data: { isLogin: true, mid: MID, uname: '测试账号' },
  })
}

function navNotLoggedIn() {
  return jsonResponse(200, { code: -101, message: '账号未登录', data: { isLogin: false } })
}

function folderListResponse(folders) {
  return jsonResponse(200, { code: 0, data: { count: folders.length, list: folders } })
}

function resourcePage({ info, medias, hasMore = false }) {
  return jsonResponse(200, {
    code: 0,
    data: { info, medias, has_more: hasMore },
  })
}

function dealOk() {
  return jsonResponse(200, { code: 0, data: {} })
}

const FOLDER_111 = { id: 111, title: '辣子鸡收藏夹', media_count: 2 }
const FOLDER_222 = { id: 222, title: '教程收藏夹', media_count: 1 }

/** Two folders where VIDEO_A lives in both, so it is one duplicate group. */
function snapshotRoutes({ dealRespond } = {}) {
  return [
    { pathname: PATHS.nav, respond: () => navOk() },
    {
      pathname: PATHS.folderList,
      respond: () => folderListResponse([FOLDER_111, FOLDER_222]),
    },
    {
      pathname: PATHS.resourceList,
      match: (target) => target.searchParams.get('media_id') === '111',
      respond: () =>
        resourcePage({
          info: { id: 111, title: '辣子鸡收藏夹', media_count: 2 },
          medias: [
            { id: VIDEO_A.aid, bvid: VIDEO_A.bvid, title: VIDEO_A.title },
            { id: VIDEO_B.aid, bvid: VIDEO_B.bvid, title: VIDEO_B.title },
          ],
        }),
    },
    {
      pathname: PATHS.resourceList,
      match: (target) => target.searchParams.get('media_id') === '222',
      respond: () =>
        resourcePage({
          info: { id: 222, title: '教程收藏夹', media_count: 1 },
          medias: [{ id: VIDEO_A.aid, bvid: VIDEO_A.bvid, title: VIDEO_A.title }],
        }),
    },
    { pathname: PATHS.deal, respond: dealRespond ?? (() => dealOk()) },
  ]
}

function makeTransport(routes, options = {}) {
  const fetchImpl = createFakeFetch(routes)
  const transport = createBilibiliTransport({
    fetchImpl,
    getCookie: () => COOKIE,
    ...options,
  })
  return { transport, fetchImpl }
}

function createHarness(t, options = {}) {
  const workspacePath = options.workspacePath ?? tempWorkspace(t)
  const config = { workspacePath, accountWrites: options.accountWrites === true }
  const paths = resolvePaths(config)
  const store =
    options.store === null
      ? null
      : options.store ?? createStore({ workspacePath, now: FIXED_NOW })
  const fetchImpl =
    options.fetchImpl ?? createFakeFetch(options.routes ?? snapshotRoutes())
  const bilibiliTransport =
    options.bilibiliTransport ??
    createBilibiliTransport({
      fetchImpl,
      getCookie: options.getCookie ?? (() => COOKIE),
    })
  const account = createAccount({
    paths,
    config,
    store,
    bilibiliTransport,
    now: FIXED_NOW,
    sleep: async () => {},
    random: () => 0,
    ...(options.accountOptions ?? {}),
  })
  return { workspacePath, config, paths, store, fetchImpl, bilibiliTransport, account }
}

function makeSnapshot() {
  return {
    ok: true,
    mid: MID,
    truncated: false,
    collections: [
      {
        sourceId: 111,
        title: '辣子鸡收藏夹',
        mediaCount: 2,
        entries: [
          { bvid: VIDEO_A.bvid, aid: VIDEO_A.aid, title: VIDEO_A.title },
          { bvid: VIDEO_B.bvid, aid: VIDEO_B.aid, title: VIDEO_B.title },
        ],
      },
      {
        sourceId: 222,
        title: '教程收藏夹',
        mediaCount: 1,
        entries: [{ bvid: VIDEO_A.bvid, aid: VIDEO_A.aid, title: VIDEO_A.title }],
      },
    ],
  }
}

/** Complete the persistent two-step grant before a test that performs writes. */
async function activateGrant(account, mid = MID) {
  const begun = await account.beginWriteGrant({ mid })
  assert.equal(begun.ok, true, JSON.stringify(begun))
  const active = await account.confirmWriteGrant({ challengeId: begun.challengeId, mid })
  assert.equal(active.ok, true, JSON.stringify(active))
  return active
}

// ---------------------------------------------------------------------------
// Cookie parsing and ids (pure)
// ---------------------------------------------------------------------------

test('normalizeFolderId accepts positive ids and rejects everything else', () => {
  assert.equal(normalizeFolderId(111), 111)
  assert.equal(normalizeFolderId('111'), 111)
  assert.equal(normalizeFolderId(' 222 '), 222)
  assert.equal(normalizeFolderId({ folderId: '333' }), 333)
  assert.equal(normalizeFolderId({ id: 444 }), 444)
  for (const invalid of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '',
    '0',
    '0111',
    'abc',
    '1/2',
    null,
    undefined,
    {},
    true,
  ]) {
    assert.equal(normalizeFolderId(invalid), null, `should reject ${JSON.stringify(invalid)}`)
  }
})

test('findFavoriteDuplicates only reports videos kept in two or more folders', () => {
  const found = findFavoriteDuplicates({
    collections: [
      { sourceId: 111, title: 'A', entries: [{ bvid: VIDEO_A.bvid }] },
      {
        sourceId: 222,
        title: 'B',
        entries: [{ bvid: VIDEO_A.bvid, title: 'A 标题' }],
      },
      {
        sourceId: 333,
        title: 'C',
        entries: [{ bvid: 'not-a-bvid' }, {}, null],
      },
    ],
  })
  assert.deepEqual(found.duplicates, [
    {
      bvid: VIDEO_A.bvid,
      title: 'A 标题',
      folderIds: [111, 222],
      folderTitles: ['A', 'B'],
    },
  ])
  assert.deepEqual(found.scanned, { folders: 3, entries: 2, duplicates: 1 })
  assert.deepEqual(findFavoriteDuplicates(null).duplicates, [])
})

// ---------------------------------------------------------------------------
// auth_status
// ---------------------------------------------------------------------------

test('auth_status sends the cookie only as a request header and never returns it', async () => {
  const { transport, fetchImpl } = makeTransport([{ pathname: PATHS.nav, respond: () => navOk() }])
  const result = await transport.authStatus()

  assert.equal(result.ok, true)
  assert.equal(result.authenticated, true)
  assert.equal(result.mid, MID)
  assert.equal(result.uname, '测试账号')
  assert.equal(result.requestSent, true)
  assert.equal(result.retried, false)
  assertNoSecrets(result)

  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.pathname, PATHS.nav)
  assert.equal(call.method, 'GET')
  assert.equal(call.headers.Cookie, COOKIE)
  assert.match(call.headers['User-Agent'], /Mozilla/)
  assert.equal(call.headers.Referer, 'https://www.bilibili.com/')
  assert.equal(call.headers.Authorization, undefined)
  assert.equal(call.url.includes('SESSDATA'), false)
})

test('auth_status maps API code -101 to AUTH_REQUIRED', async () => {
  const { transport } = makeTransport([
    { pathname: PATHS.nav, respond: () => navNotLoggedIn() },
  ])
  const result = await transport.authStatus()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTH_REQUIRED')
  assert.equal(result.authenticated, false)
  assert.equal(result.requestSent, true)
  assertNoSecrets(result)
})

test('auth_status without a cookie is AUTH_REQUIRED and sends nothing', async () => {
  const fetchImpl = createFakeFetch([])
  const transport = createBilibiliTransport({ fetchImpl, getCookie: () => null })
  const result = await transport.authStatus()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTH_REQUIRED')
  assert.equal(result.authenticated, false)
  assert.equal(result.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
})

for (const status of [412, 429]) {
  test(`HTTP ${status} maps to httpStatus ${status} without retrying`, async () => {
    const { transport, fetchImpl } = makeTransport([
      { pathname: PATHS.nav, respond: () => jsonResponse(status, 'blocked') },
    ])
    const result = await transport.authStatus()
    assert.equal(result.ok, false)
    assert.equal(result.code, `HTTP_${status}`)
    assert.equal(result.httpStatus, status)
    assert.equal(result.status, status)
    assert.equal(result.requestSent, true)
    assert.equal(result.retried, false)
    assert.equal(fetchImpl.calls.length, 1)
    assertNoSecrets(result)
  })
}

// ---------------------------------------------------------------------------
// fav_read
// ---------------------------------------------------------------------------

test('fav_read lists every folder and paginates its resources', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.nav, respond: () => navOk() },
    {
      pathname: PATHS.folderList,
      respond: () => folderListResponse([FOLDER_111, { ...FOLDER_222, media_count: 3 }]),
    },
    {
      pathname: PATHS.resourceList,
      match: (target) =>
        target.searchParams.get('media_id') === '111' && target.searchParams.get('pn') === '1',
      respond: () =>
        resourcePage({
          info: { id: 111, title: '辣子鸡收藏夹', media_count: 3 },
          medias: [
            { id: VIDEO_A.aid, bvid: VIDEO_A.bvid, title: VIDEO_A.title },
            { id: VIDEO_B.aid, bvid: VIDEO_B.bvid, title: VIDEO_B.title },
          ],
          hasMore: true,
        }),
    },
    {
      pathname: PATHS.resourceList,
      match: (target) =>
        target.searchParams.get('media_id') === '111' && target.searchParams.get('pn') === '2',
      respond: () =>
        resourcePage({
          info: { id: 111, title: '辣子鸡收藏夹', media_count: 3 },
          medias: [{ id: VIDEO_C.aid, bvid: VIDEO_C.bvid, title: VIDEO_C.title }],
        }),
    },
    {
      pathname: PATHS.resourceList,
      match: (target) => target.searchParams.get('media_id') === '222',
      respond: () =>
        resourcePage({
          info: { id: 222, title: '教程收藏夹', media_count: 1 },
          medias: [{ id: VIDEO_A.aid, bvid: VIDEO_A.bvid, title: VIDEO_A.title }],
        }),
    },
  ])

  const result = await transport.favRead()
  assert.equal(result.ok, true)
  assert.equal(result.mid, MID)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.collections.map((entry) => entry.sourceId), [111, 222])
  assert.deepEqual(
    result.collections[0].entries.map((entry) => entry.bvid),
    [VIDEO_A.bvid, VIDEO_B.bvid, VIDEO_C.bvid],
  )
  assert.equal(result.collections[0].title, '辣子鸡收藏夹')
  assert.equal(result.collections[0].mediaCount, 3)
  assertNoSecrets(result)

  const listCall = fetchImpl.calls.find((call) => call.pathname === PATHS.folderList)
  assert.equal(listCall.query.up_mid, String(MID))

  const pages = fetchImpl.calls
    .filter((call) => call.pathname === PATHS.resourceList && call.query.media_id === '111')
    .map((call) => call.query.pn)
  assert.deepEqual(pages, ['1', '2'])
  for (const call of fetchImpl.calls.filter(
    (entry) => entry.pathname === PATHS.resourceList,
  )) {
    assert.equal(call.query.ps, '20')
    assert.equal(call.headers.Cookie, COOKIE)
  }
})

test('fav_read with folderId reads only that folder', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.nav, respond: () => navOk() },
    {
      pathname: PATHS.resourceList,
      respond: () =>
        resourcePage({
          info: { id: 111, title: '辣子鸡收藏夹', media_count: 1 },
          medias: [{ id: VIDEO_A.aid, bvid: VIDEO_A.bvid, title: VIDEO_A.title }],
        }),
    },
  ])
  const result = await transport.favRead({ folderId: 111 })
  assert.equal(result.ok, true)
  assert.equal(result.collections.length, 1)
  assert.equal(result.collections[0].title, '辣子鸡收藏夹')
  assert.deepEqual(result.collections[0].entries.map((entry) => entry.bvid), [VIDEO_A.bvid])
  assert.equal(
    fetchImpl.calls.some((call) => call.pathname === PATHS.folderList),
    false,
  )
  assertNoSecrets(result)
})

test('fav_read caps the folder count and reports truncation', async () => {
  const { transport, fetchImpl } = makeTransport(
    [
      { pathname: PATHS.nav, respond: () => navOk() },
      {
        pathname: PATHS.folderList,
        respond: () => folderListResponse([FOLDER_111, FOLDER_222]),
      },
      {
        pathname: PATHS.resourceList,
        respond: () =>
          resourcePage({
            info: { id: 111, title: '辣子鸡收藏夹', media_count: 1 },
            medias: [{ id: VIDEO_A.aid, bvid: VIDEO_A.bvid, title: VIDEO_A.title }],
          }),
      },
    ],
    { maxFolders: 1 },
  )
  const result = await transport.favRead()
  assert.equal(result.ok, true)
  assert.equal(result.truncated, true)
  assert.equal(result.collections.length, 1)
  assert.equal(
    fetchImpl.calls.some(
      (call) => call.pathname === PATHS.resourceList && call.query.media_id === '222',
    ),
    false,
  )
})

test('fav_read maps a resource-list 412 to httpStatus without retrying', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.nav, respond: () => navOk() },
    {
      pathname: PATHS.folderList,
      respond: () => folderListResponse([FOLDER_111]),
    },
    {
      pathname: PATHS.resourceList,
      respond: () => jsonResponse(412, 'blocked'),
    },
  ])
  const result = await transport.favRead()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'HTTP_412')
  assert.equal(result.httpStatus, 412)
  assert.equal(result.folderId, 111)
  assert.equal(
    fetchImpl.calls.filter((call) => call.pathname === PATHS.resourceList).length,
    1,
  )
  assertNoSecrets(result)
})

// ---------------------------------------------------------------------------
// favorite_duplicates
// ---------------------------------------------------------------------------

test('favoriteDuplicates reports shared BVIDs read-only and never writes', async () => {
  const { transport, fetchImpl } = makeTransport(snapshotRoutes())
  const result = await transport.favoriteDuplicates()
  assert.equal(result.ok, true)
  assert.equal(result.duplicates.length, 1)
  assert.deepEqual(result.duplicates[0], {
    bvid: VIDEO_A.bvid,
    title: VIDEO_A.title,
    folderIds: [111, 222],
    folderTitles: ['辣子鸡收藏夹', '教程收藏夹'],
  })
  assert.deepEqual(result.scanned, { folders: 2, entries: 3, duplicates: 1 })
  assert.equal(result.requestSent, true)
  assert.equal(
    fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
  assertNoSecrets(result)
})

// ---------------------------------------------------------------------------
// fav-add / fav-remove write transport
// ---------------------------------------------------------------------------

test('fav-add posts rid, type, add_media_ids and csrf and never returns the cookie', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.deal, respond: () => dealOk() },
  ])
  const result = await transport.favAdd({
    aid: VIDEO_A.aid,
    bvid: VIDEO_A.bvid,
    folderId: 222,
  })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'OK')
  assert.equal(result.action, 'fav-add')
  assert.equal(result.requestSent, true)
  assertNoSecrets(result)

  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.method, 'POST')
  assert.match(call.headers['Content-Type'], /application\/x-www-form-urlencoded/)
  assert.equal(call.headers.Cookie, COOKIE)
  const form = new URLSearchParams(call.body)
  assert.equal(form.get('rid'), String(VIDEO_A.aid))
  assert.equal(form.get('type'), '2')
  assert.equal(form.get('add_media_ids'), '222')
  assert.equal(form.get('del_media_ids'), null)
  assert.equal(form.get('csrf'), CSRF)
})

test('fav-remove posts del_media_ids instead of add_media_ids', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.deal, respond: () => dealOk() },
  ])
  const result = await transport.favRemove({ aid: VIDEO_A.aid, folderId: 111 })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'fav-remove')
  const form = new URLSearchParams(fetchImpl.calls[0].body)
  assert.equal(form.get('del_media_ids'), '111')
  assert.equal(form.get('add_media_ids'), null)
  assert.equal(form.get('rid'), String(VIDEO_A.aid))
  assert.equal(form.get('csrf'), CSRF)
})

test('a cookie without bili_jct is CSRF_MISSING and sends no write request', async () => {
  const fetchImpl = createFakeFetch([{ pathname: PATHS.deal, respond: () => dealOk() }])
  const transport = createBilibiliTransport({
    fetchImpl,
    getCookie: () => `SESSDATA=${SESSDATA}; buvid3=${BUVID}`,
  })
  const result = await transport.favAdd({ aid: VIDEO_A.aid, folderId: 222 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CSRF_MISSING')
  assert.equal(result.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
  assertNoSecrets(result)
})

test('a deal write without aid or folderId is refused before any request', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.deal, respond: () => dealOk() },
  ])
  const noAid = await transport.favAdd({ folderId: 222 })
  assert.equal(noAid.code, 'AID_REQUIRED')
  assert.equal(noAid.requestSent, false)
  const noFolder = await transport.favRemove({ aid: VIDEO_A.aid })
  assert.equal(noFolder.code, 'INVALID_FOLDER_ID')
  assert.equal(noFolder.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
})

test('folder-create posts title/privacy/csrf and returns the real new folder id', async () => {
  const { transport, fetchImpl } = makeTransport([
    {
      pathname: PATHS.folderAdd,
      respond: () => jsonResponse(200, {
        code: 0,
        data: { id: 222, fid: 22, title: '知库实测收藏夹', privacy: 1 },
      }),
    },
  ])
  const result = await transport.write({
    action: 'folder-create',
    object: { title: '  知库实测收藏夹  ', privacy: 1, intro: '真机实测后删除' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'OK')
  assert.equal(result.folderId, 222)
  assert.equal(result.title, '知库实测收藏夹')
  assert.equal(result.requestSent, true)
  assertNoSecrets(result)
  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.pathname, PATHS.folderAdd)
  assert.equal(call.method, 'POST')
  assert.equal(call.headers.Cookie, COOKIE)
  const form = new URLSearchParams(call.body)
  assert.equal(form.get('title'), '知库实测收藏夹')
  assert.equal(form.get('privacy'), '1')
  assert.equal(form.get('intro'), '真机实测后删除')
  assert.equal(form.get('csrf'), CSRF)
})

test('folder-create without a title is refused before any request', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.folderAdd, respond: () => jsonResponse(200, { code: 0, data: { id: 222 } }) },
  ])
  const result = await transport.write({ action: 'folder-create', object: { title: '  ' } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'FOLDER_TITLE_REQUIRED')
  assert.equal(result.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
})

test('folder-create success without an id is an unknown outcome, never a made-up id', async () => {
  const { transport } = makeTransport([
    { pathname: PATHS.folderAdd, respond: () => jsonResponse(200, { code: 0, data: {} }) },
  ])
  const result = await transport.write({ action: 'folder-create', object: { title: '新收藏夹' } })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'BILI_FOLDER_ID_MISSING')
  assert.equal(result.requestSent, true)
  assert.equal(result.outcomeUnknown, true)
})

test('folder-rename posts media_id/title/csrf and optional fields only when given', async () => {
  const { transport, fetchImpl } = makeTransport([
    {
      pathname: PATHS.folderInfo,
      respond: () => jsonResponse(200, {
        code: 0,
        data: { id: 222, mid: MID, title: '原名', intro: '原说明', cover: 'https://i0.hdslb.com/cover.jpg', attr: 1 },
      }),
    },
    { pathname: PATHS.folderEdit, respond: () => jsonResponse(200, { code: 0, data: {} }) },
  ])
  const result = await transport.write({
    action: 'folder-rename',
    object: { folderId: 222, title: '改过的名字' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'folder-rename')
  assert.equal(result.folderId, 222)
  assert.equal(fetchImpl.calls[0].pathname, PATHS.folderInfo)
  assert.equal(fetchImpl.calls[0].method, 'GET')
  assert.equal(fetchImpl.calls[1].pathname, PATHS.folderEdit)
  const form = new URLSearchParams(fetchImpl.calls[1].body)
  assert.equal(form.get('media_id'), '222')
  assert.equal(form.get('title'), '改过的名字')
  assert.equal(form.get('privacy'), '1', 'private flag is preserved from attr')
  assert.equal(form.get('intro'), '原说明', 'existing intro is preserved')
  assert.equal(form.get('cover'), 'https://i0.hdslb.com/cover.jpg')
  assert.equal(form.get('csrf'), CSRF)
})

test('folder-delete posts media_ids with csrf and refuses a bad folder id locally', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.folderDelete, respond: () => jsonResponse(200, { code: 0, data: 0 }) },
  ])
  const bad = await transport.write({ action: 'folder-delete', object: { folderId: 0 } })
  assert.equal(bad.code, 'INVALID_FOLDER_ID')
  assert.equal(bad.requestSent, false)
  assert.equal(fetchImpl.calls.length, 0)
  const result = await transport.write({ action: 'folder-delete', object: { folderId: 222 } })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'folder-delete')
  assert.equal(fetchImpl.calls.length, 1)
  const form = new URLSearchParams(fetchImpl.calls[0].body)
  assert.equal(form.get('media_ids'), '222')
  assert.equal(form.get('csrf'), CSRF)
})

test('membershipsForVideo reads the lightweight ids endpoint per folder', async () => {
  const { transport, fetchImpl } = makeTransport([
    { pathname: PATHS.nav, respond: () => navOk() },
    { pathname: PATHS.folderList, respond: () => folderListResponse([FOLDER_111, FOLDER_222, { id: 333, title: '空收藏夹', media_count: 0 }]) },
    {
      pathname: PATHS.resourceIds,
      match: (target) => target.searchParams.get('media_id') === '111',
      respond: () => jsonResponse(200, { code: 0, data: [{ id: VIDEO_B.aid, bvid: VIDEO_B.bvid, type: 2 }, { id: VIDEO_A.aid, bvid: VIDEO_A.bvid, type: 2 }] }),
    },
    {
      pathname: PATHS.resourceIds,
      match: (target) => target.searchParams.get('media_id') === '222',
      respond: () => jsonResponse(200, { code: 0, data: [{ id: VIDEO_A.aid, type: 2 }] }),
    },
    { pathname: PATHS.resourceIds, match: (target) => target.searchParams.get('media_id') === '333', respond: () => jsonResponse(200, { code: 0, data: [] }) },
  ])
  const result = await transport.membershipsForVideo({ bvid: VIDEO_A.bvid, aid: VIDEO_A.aid })
  assert.equal(result.ok, true)
  assert.deepEqual(result.memberships, [111, 222])
  assert.equal(fetchImpl.calls.filter((call) => call.pathname === PATHS.resourceList).length, 0, 'does not page resource titles')
  assert.equal(fetchImpl.calls.filter((call) => call.pathname === PATHS.resourceIds).length, 3)
  assert.equal(fetchImpl.calls.some((call) => call.pathname === PATHS.deal), false)
  assertNoSecrets(result)
})

for (const status of [412, 429]) {
  test(`a ${status} deal response surfaces httpStatus and is not retried`, async () => {
    const { transport, fetchImpl } = makeTransport([
      { pathname: PATHS.deal, respond: () => jsonResponse(status, 'blocked') },
    ])
    const result = await transport.favAdd({ aid: VIDEO_A.aid, folderId: 222 })
    assert.equal(result.ok, false)
    assert.equal(result.code, `HTTP_${status}`)
    assert.equal(result.httpStatus, status)
    assert.equal(result.requestSent, true)
    assert.equal(result.retried, false)
    assert.equal(fetchImpl.calls.length, 1)
    assertNoSecrets(result)
  })
}

test('read retry uses jittered backoff, then opens a cooldown instead of self-renewing', async () => {
  let resourceCalls = 0
  const delays = []
  const okBody = {
    code: 0,
    data: {
      info: { media_count: 1, title: '测试收藏夹' },
      medias: [{ bvid: VIDEO_A.bvid, title: '视频', id: VIDEO_A.aid }],
      has_more: false,
    },
  }
  const fetchImpl = createFakeFetch([
    {
      pathname: PATHS.resourceList,
      respond: () => {
        resourceCalls += 1
        return resourceCalls < 3 ? jsonResponse(412, 'blocked') : jsonResponse(200, okBody)
      },
    },
  ])
  const transport = createBilibiliTransport({
    fetchImpl,
    getCookie: () => COOKIE,
    maxReadRetries: 2,
    minRequestIntervalMs: 0,
    maxJitterMs: 0,
    rateLimitCooldownMs: 30_000,
    sleep: async (milliseconds) => delays.push(milliseconds),
  })
  const result = await transport.favoriteDuplicates({ folderId: 110, mid: 2947975 })
  assert.equal(result.ok, true)
  assert.equal(resourceCalls, 3)
  assert.equal(delays.length, 2)
  assert.equal(delays.every((milliseconds) => milliseconds >= 2_000), true)

  const blockedImpl = createFakeFetch([
    { pathname: PATHS.resourceList, respond: () => jsonResponse(412, 'blocked') },
  ])
  const blocked = createBilibiliTransport({
    fetchImpl: blockedImpl,
    getCookie: () => COOKIE,
    maxReadRetries: 1,
    minRequestIntervalMs: 0,
    maxJitterMs: 0,
    rateLimitCooldownMs: 30_000,
    sleep: async () => {},
  })
  const first = await blocked.favoriteDuplicates({ folderId: 110, mid: 2947975 })
  assert.equal(first.code, 'HTTP_412')
  assert.equal(first.retryAfterMs, 30_000)
  const callsAfterFirst = blockedImpl.calls.length
  const second = await blocked.favoriteDuplicates({ folderId: 110, mid: 2947975 })
  assert.equal(second.code, 'HTTP_412')
  assert.equal(blockedImpl.calls.length, callsAfterFirst)
})

test('logout stays a structured UNSUPPORTED and makes no network call', async () => {
  const { transport, fetchImpl } = makeTransport([])
  const result = transport.logout()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'UNSUPPORTED')
  assert.equal(result.requestSent, false)
  assert.equal(typeof result.message, 'string')
  assert.equal(fetchImpl.calls.length, 0)
})

test('scan login requests a QR, reports poll states and returns the cookie once', async () => {
  const generatePath = '/x/passport-login/web/qrcode/generate'
  const pollPath = '/x/passport-login/web/qrcode/poll'
  let polls = 0
  const fetchImpl = createFakeFetch([
    {
      pathname: generatePath,
      respond: () => jsonResponse(200, {
        code: 0,
        data: { url: 'https://example.test/qr?qrcode_key=KEY1', qrcode_key: 'KEY1' },
      }),
    },
    {
      pathname: pollPath,
      respond: () => {
        polls += 1
        if (polls === 1) return jsonResponse(200, { code: 0, data: { code: 86101, message: '未扫码' } })
        if (polls === 2) return jsonResponse(200, { code: 0, data: { code: 86090, message: '已扫码' } })
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({
            code: 0,
            data: { code: 0, url: 'https://passport.test/cross?SESSDATA=abc%2C123&bili_jct=csrf1&DedeUserID=42' },
          }),
          headers: {
            getSetCookie: () => [
              'SESSDATA=abc%2C123; Path=/',
              'bili_jct=csrf1; Path=/',
              'DedeUserID=42; Path=/',
            ],
          },
        }
      },
    },
  ])
  const transport = createBilibiliTransport({
    fetchImpl,
    getCookie: () => '',
    minRequestIntervalMs: 0,
    maxJitterMs: 0,
    sleep: async () => {},
  })
  const start = await transport.loginQr()
  assert.equal(start.ok, true)
  assert.equal(start.qrcodeKey, 'KEY1')
  assert.equal(start.url, 'https://example.test/qr?qrcode_key=KEY1')
  assert.equal(fetchImpl.calls[0].pathname, generatePath)
  assert.equal((await transport.loginQrPoll({ qrcodeKey: 'KEY1' })).state, 'waiting')
  assert.equal((await transport.loginQrPoll({ qrcodeKey: 'KEY1' })).state, 'scanned')
  const done = await transport.loginQrPoll({ qrcodeKey: 'KEY1' })
  assert.equal(done.state, 'done')
  assert.match(done.cookie, /SESSDATA=abc%2C123/)
  assert.match(done.cookie, /bili_jct=csrf1/)
  assert.equal(fetchImpl.calls[3].query.qrcode_key, 'KEY1')
  const missing = await transport.loginQrPoll({})
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'QR_KEY_REQUIRED')
})

test('an expired scan code is a normal state, not an error', async () => {
  const fetchImpl = createFakeFetch([
    {
      pathname: '/x/passport-login/web/qrcode/generate',
      respond: () => jsonResponse(200, { code: 0, data: { url: 'https://example.test/qr', qrcode_key: 'K2' } }),
    },
    {
      pathname: '/x/passport-login/web/qrcode/poll',
      respond: () => jsonResponse(200, { code: 0, data: { code: 86038, message: '二维码已失效' } }),
    },
  ])
  const transport = createBilibiliTransport({
    fetchImpl,
    getCookie: () => '',
    minRequestIntervalMs: 0,
    maxJitterMs: 0,
    sleep: async () => {},
  })
  await transport.loginQr()
  const expired = await transport.loginQrPoll({ qrcodeKey: 'K2' })
  assert.equal(expired.ok, true)
  assert.equal(expired.state, 'expired')
})

// ---------------------------------------------------------------------------
// account.js gate integration
// ---------------------------------------------------------------------------

test('account gate off returns TOTAL_GATE_OFF without reading the cookie or calling fetch', async (t) => {
  const workspacePath = tempWorkspace(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)
  let cookieReads = 0
  const fetchImpl = createFakeFetch([{ pathname: PATHS.deal, respond: () => dealOk() }])
  const account = createAccount({
    paths,
    config,
    fetchImpl,
    getCookie: () => {
      cookieReads += 1
      return COOKIE
    },
    now: FIXED_NOW,
    sleep: async () => {},
    random: () => 0,
  })

  const result = await account.writeAction({
    action: 'fav-add',
    object: { aid: VIDEO_A.aid, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'TOTAL_GATE_OFF')
  assert.equal(result.requestSent, false)
  assert.equal(cookieReads, 0)
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(fs.existsSync(path.join(paths.localDir, 'write-journal.json')), false)
})

test('a gated fav-add reaches the deal endpoint and journals only a target hash', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  await activateGrant(h.account)
  const result = await h.account.writeAction({
    action: 'fav-add',
    object: { aid: VIDEO_A.aid, bvid: VIDEO_A.bvid, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, true)
  assert.equal(result.requestSent, true)
  assert.equal(result.journal.targetHash.length > 0, true)
  assert.equal(JSON.stringify(result.journal).includes(VIDEO_A.bvid), false)
  assert.equal(
    h.fetchImpl.calls.filter((call) => call.pathname === PATHS.deal).length,
    1,
  )

  const journalFile = path.join(h.paths.localDir, 'write-journal.json')
  assert.equal(fs.existsSync(journalFile), true)
  const journalText = fs.readFileSync(journalFile, 'utf8')
  assert.equal(journalText.includes(VIDEO_A.bvid), false)
  assertNoSecrets(journalText, 'write journal')
})

test('folder-create is a real gated transport action: grant covers it without per-write confirm', async (t) => {
  const h = createHarness(t, {
    accountWrites: true,
    routes: [
      { pathname: PATHS.nav, respond: () => navOk() },
      {
      pathname: PATHS.folderAdd,
      respond: () => jsonResponse(200, { code: 0, data: { id: 555, title: '真机实测收藏夹', privacy: 1 } }),
    }],
  })
  assert.ok(h.account.status().supportedActions.includes('folder-create'))
  await activateGrant(h.account)
  const result = await h.account.writeAction({
    action: 'folder-create',
    object: { title: '真机实测收藏夹', privacy: 1 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.folderId, 555)
  assert.equal(result.requestSent, true)
  assert.equal(result.accountJournal.reversible, false)
  const calls = h.fetchImpl.calls.filter((call) => call.pathname === PATHS.folderAdd)
  assert.equal(calls.length, 1)
  assert.equal(new URLSearchParams(calls[0].body).get('title'), '真机实测收藏夹')
  const journal = fs.readFileSync(path.join(h.paths.localDir, 'account-journal.ndjson'), 'utf8')
  assert.equal(journal.includes('"action":"folder-create"'), true)
  assertNoSecrets(journal, 'journal v2')
})

function statefulDealRoutes(state, { failRemove = false } = {}) {
  const has = (folderId, video) => state.folders[folderId].some((row) => row.bvid === video.bvid)
  return [
    { pathname: PATHS.nav, respond: () => navOk() },
    {
      pathname: PATHS.folderList,
      respond: () => folderListResponse([
        { id: 111, title: '原收藏夹', media_count: state.folders[111].length },
        { id: 222, title: '目标收藏夹', media_count: state.folders[222].length },
      ]),
    },
    {
      pathname: PATHS.resourceIds,
      respond: (target) => {
        const id = Number(target.searchParams.get('media_id'))
        return jsonResponse(200, { code: 0, data: (state.folders[id] || []).map((row) => ({ id: row.aid, bvid: row.bvid, type: 2 })) })
      },
    },
    {
      pathname: PATHS.deal,
      respond: (_target, options) => {
        const form = new URLSearchParams(options.body)
        const aid = Number(form.get('rid'))
        const video = Object.values(state.folders).flat().find((row) => row.aid === aid)
        const add = Number(form.get('add_media_ids'))
        const del = Number(form.get('del_media_ids'))
        if (add) {
          if (!has(add, video)) state.folders[add].push(video)
          return dealOk()
        }
        if (del) {
          if (failRemove) return jsonResponse(200, { code: -400, message: '模拟移除失败' })
          if (has(del, video)) state.folders[del] = state.folders[del].filter((row) => row.bvid !== video.bvid)
          return dealOk()
        }
        return jsonResponse(200, { code: -400, message: '缺少收藏夹参数' })
      },
    },
  ]
}

test('fav-move adds to the target before removing the source, uses fast membership reads, and rolls back both steps', async (t) => {
  const state = { folders: { 111: [VIDEO_A, VIDEO_B], 222: [VIDEO_C] } }
  const h = createHarness(t, { accountWrites: true, routes: statefulDealRoutes(state) })
  await activateGrant(h.account)
  const result = await h.account.writeAction({
    action: 'fav-move',
    object: { bvid: VIDEO_A.bvid, aid: VIDEO_A.aid, fromFolderId: 111, toFolderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'OK')
  assert.deepEqual(result.steps.map((step) => step.action), ['fav-add', 'fav-remove'])
  assert.equal(result.steps.every((step) => step.ok && step.requestSent === true), true)
  assert.deepEqual(state.folders[111].map((row) => row.bvid), [VIDEO_B.bvid])
  assert.deepEqual(state.folders[222].map((row) => row.bvid).sort(), [VIDEO_A.bvid, VIDEO_C.bvid].sort())
  const deals = h.fetchImpl.calls.filter((call) => call.pathname === PATHS.deal)
  assert.equal(deals.length, 2)
  assert.equal(new URLSearchParams(deals[0].body).get('add_media_ids'), '222')
  assert.equal(new URLSearchParams(deals[0].body).get('del_media_ids'), null)
  assert.equal(new URLSearchParams(deals[1].body).get('del_media_ids'), '111')
  assert.equal(new URLSearchParams(deals[1].body).get('add_media_ids'), null)
  // Membership checks use the lightweight ids endpoint, never the full title scan.
  assert.equal(h.fetchImpl.calls.filter((call) => call.pathname === PATHS.resourceList).length, 0)
  assert.ok(h.fetchImpl.calls.filter((call) => call.pathname === PATHS.resourceIds).length >= 2)
  const batches = JSON.parse(fs.readFileSync(path.join(h.paths.localDir, 'account-batches.json'), 'utf8'))
  const batch = batches.batches.find((row) => row.batchId === result.batchId)
  assert.equal(batch.kind, 'move')
  assert.equal(batch.status, 'done')
  assert.equal(batch.reversible, true)
  assert.equal(batch.items.length, 2)

  const rollback = await h.account.rollbackAccountBatch({
    batchId: result.batchId,
    confirm: [true, true],
  })
  assert.equal(rollback.ok, true)
  assert.deepEqual(state.folders[111].map((row) => row.bvid).sort(), [VIDEO_A.bvid, VIDEO_B.bvid].sort())
  assert.deepEqual(state.folders[222].map((row) => row.bvid), [VIDEO_C.bvid])
})

test('fav-move reports partial and keeps both memberships when the source removal fails', async (t) => {
  const state = { folders: { 111: [VIDEO_A], 222: [] } }
  const h = createHarness(t, { accountWrites: true, routes: statefulDealRoutes(state, { failRemove: true }) })
  await activateGrant(h.account)
  const result = await h.account.writeAction({
    action: 'fav-move',
    object: { bvid: VIDEO_A.bvid, aid: VIDEO_A.aid, fromFolderId: 111, toFolderId: 222 },
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.partial, true)
  assert.equal(result.stage, 'remove')
  assert.equal(result.requestSent, true)
  assert.equal(result.steps[0].ok, true)
  assert.equal(result.steps[1].ok, false)
  assert.deepEqual(state.folders[111].map((row) => row.bvid), [VIDEO_A.bvid])
  assert.deepEqual(state.folders[222].map((row) => row.bvid), [VIDEO_A.bvid])
})

test('a 412 through the gatekeeper opens the breaker and blocks the next write', async (t) => {
  const h = createHarness(t, {
    accountWrites: true,
    routes: [
      { pathname: PATHS.nav, respond: () => navOk() },
      { pathname: PATHS.deal, respond: () => jsonResponse(412, 'blocked') },
    ],
  })
  await activateGrant(h.account)
  const first = await h.account.writeAction({
    action: 'fav-add',
    object: { aid: VIDEO_A.aid, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(first.ok, false)
  assert.equal(first.code, 'HTTP_412')
  assert.equal(first.status, 412)
  assert.equal(first.breakerOpen, true)

  const second = await h.account.writeAction({
    action: 'fav-add',
    object: { aid: VIDEO_A.aid, folderId: 222 },
    confirm: [true, true],
  })
  assert.equal(second.ok, false)
  assert.equal(second.code, 'CIRCUIT_OPEN')
  assert.equal(second.requestSent, false)
  assert.equal(
    h.fetchImpl.calls.filter((call) => call.pathname === PATHS.deal).length,
    1,
  )
})

// ---------------------------------------------------------------------------
// account.js favourite reads (no accountWrites gate)
// ---------------------------------------------------------------------------

test('favRead and favoriteDuplicates work while accountWrites is off', async (t) => {
  const h = createHarness(t, { accountWrites: false })
  assert.equal(h.account.getGates().accountWrites, false)

  const read = await h.account.favRead()
  assert.equal(read.ok, true)
  assert.equal(read.collections.length, 2)
  assertNoSecrets(read)

  const duplicates = await h.account.favoriteDuplicates()
  assert.equal(duplicates.ok, true)
  assert.equal(duplicates.duplicates.length, 1)
  assert.equal(duplicates.duplicates[0].bvid, VIDEO_A.bvid)
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
  assertNoSecrets(duplicates)
})

test('account authStatus records the session and status stays honest without a cookie', async (t) => {
  const h = createHarness(t, {})
  assert.equal(h.account.status().authenticated, false)

  const result = await h.account.authStatus()
  assert.equal(result.ok, true)
  assert.equal(result.authenticated, true)
  assert.equal(h.account.status().authenticated, true)
  assert.equal(h.account.status().session.mid, MID)
  assertNoSecrets(result)

  const anonymous = createBilibiliTransport({
    fetchImpl: createFakeFetch([]),
    getCookie: () => null,
  })
  const bare = createHarness(t, { bilibiliTransport: anonymous })
  const missing = await bare.account.authStatus()
  assert.equal(missing.code, 'AUTH_REQUIRED')
  assert.equal(missing.requestSent, false)
  assert.equal(bare.account.status().authenticated, false)
})

// ---------------------------------------------------------------------------
// organizeFavorites
// ---------------------------------------------------------------------------

test('organizeFavorites dry-run returns a plan, writes nothing and needs no gate', async (t) => {
  const h = createHarness(t, { accountWrites: false })
  const result = await h.account.organizeFavorites({ keep: 222 })

  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.readRequestSent, true)
  assert.equal(result.requestSent, false)
  assert.equal(result.plan.items.length, 1)
  const [item] = result.plan.items
  assert.equal(item.bvid, VIDEO_A.bvid)
  assert.equal(item.aid, VIDEO_A.aid)
  assert.equal(item.keepFolderId, 222)
  assert.equal(item.addTo, null)
  assert.deepEqual(item.removeFrom, [111])
  assert.deepEqual(result.plan.unresolved, [])
  assert.equal(result.steps.length, 0)
  assert.equal(result.completed.length, 0)
  assert.equal(result.failed, null)
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
  assert.equal(
    fs.existsSync(path.join(h.paths.localDir, 'favorite-organize.json')),
    false,
  )
  assertNoSecrets(result)
})

test('organizeFavorites dry-run without a keep target stays unresolved and plans no removal', async (t) => {
  const h = createHarness(t, {})
  const result = await h.account.organizeFavorites()
  assert.equal(result.dryRun, true)
  assert.equal(result.needsTarget, true)
  assert.deepEqual(result.plan.unresolved, [VIDEO_A.bvid])
  const [item] = result.plan.items
  assert.equal(item.keepFolderId, null)
  assert.equal(item.addTo, null)
  assert.deepEqual(item.removeFrom, [])
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
})

test('organizeFavorites rejects an unknown policy before reading the account', async (t) => {
  const h = createHarness(t, {})
  const result = await h.account.organizeFavorites({ policy: 'delete-all' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PLAN_NEEDS_TARGET')
  assert.equal(result.requestSent, false)
  assert.equal(h.fetchImpl.calls.length, 0)
})

test('organizeFavorites apply without a keep target refuses PLAN_NEEDS_TARGET with no write', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  const preview = await h.account.organizeFavorites({})
  assert.equal(preview.ok, true)
  assert.match(preview.planId, /^plan_[0-9a-f]{40}$/)
  const result = await h.account.organizeFavorites({
    dryRun: false,
    planId: preview.planId,
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PLAN_NEEDS_TARGET')
  assert.equal(result.requestSent, false)
  assert.equal(result.steps.length, 0)
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
})

test('organizeFavorites apply adds the keep target before removing any other folder', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  await activateGrant(h.account)
  const preview = await h.account.organizeFavorites({ keep: 333 })
  assert.equal(preview.ok, true)
  const result = await h.account.organizeFavorites({
    dryRun: false,
    keep: 333,
    planId: preview.planId,
    confirm: [true, true],
  })

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.dryRun, false)
  assert.equal(result.requestSent, true)
  assert.equal(result.failed, null)
  assert.equal(result.completedCount, 3)
  assert.deepEqual(
    result.steps.map((step) => step.action),
    ['fav-add', 'fav-remove', 'fav-remove'],
  )
  assert.deepEqual(
    result.steps.map((step) => step.folderId),
    [333, 111, 222],
  )
  assert.equal(result.steps[0].ok, true)
  assert.equal(result.journalPersisted, true)

  const dealCalls = h.fetchImpl.calls.filter((call) => call.pathname === PATHS.deal)
  assert.equal(dealCalls.length, 3)
  const forms = dealCalls.map((call) => new URLSearchParams(call.body))
  assert.equal(forms[0].get('add_media_ids'), '333')
  assert.deepEqual(
    forms.slice(1).map((form) => form.get('del_media_ids')),
    ['111', '222'],
  )
  assert.equal(
    forms.every((form) => form.get('csrf') === CSRF),
    true,
  )

  const journalText = fs.readFileSync(result.journalPath, 'utf8')
  const journal = JSON.parse(journalText)
  assert.equal(journal.entries.length, 1)
  assert.equal(journal.entries[0].failedCode, null)
  assertNoSecrets(journalText, 'organize journal')
})

test('organizeFavorites apply stops on the first failure and never sends later removes', async (t) => {
  let dealCount = 0
  const h = createHarness(t, {
    accountWrites: true,
    routes: snapshotRoutes({
      dealRespond: () => {
        dealCount += 1
        return dealCount === 1
          ? dealOk()
          : jsonResponse(500, { code: -500, message: 'boom' })
      },
    }),
  })
  await activateGrant(h.account)
  const preview = await h.account.organizeFavorites({ keep: 333 })
  assert.equal(preview.ok, true)
  assert.equal(dealCount, 0, 'a dry run never touches the deal endpoint')

  const result = await h.account.organizeFavorites({
    dryRun: false,
    keep: 333,
    planId: preview.planId,
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.requestSent, true)
  assert.equal(result.steps.length, 2)
  assert.deepEqual(
    result.steps.map((step) => step.action),
    ['fav-add', 'fav-remove'],
  )
  assert.equal(result.steps[0].ok, true)
  assert.equal(result.steps[1].ok, false)
  assert.equal(result.steps[1].status, 500)
  assert.equal(result.failed.action, 'fav-remove')
  assert.equal(result.failed.folderId, 111)
  assert.equal(result.completedCount, 1)
  assert.equal(dealCount, 2)

  const sentRemoves = h.fetchImpl.calls
    .filter((call) => call.pathname === PATHS.deal)
    .map((call) => new URLSearchParams(call.body).get('del_media_ids'))
  assert.deepEqual(sentRemoves, [null, '111'])
})

test('organizeFavorites apply with the gate off stops at TOTAL_GATE_OFF without any write', async (t) => {
  const h = createHarness(t, { accountWrites: false })
  const preview = await h.account.organizeFavorites({ keep: 333 })
  assert.equal(preview.ok, true)
  const result = await h.account.organizeFavorites({
    dryRun: false,
    keep: 333,
    planId: preview.planId,
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.requestSent, false)
  assert.equal(result.steps.length, 1)
  assert.equal(result.steps[0].code, 'TOTAL_GATE_OFF')
  assert.equal(result.steps[0].requestSent, false)
  assert.equal(result.failed.code, 'TOTAL_GATE_OFF')
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
})

test('organizeFavorites apply needs no per-write confirmations once the grant is active', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  await activateGrant(h.account)
  const preview = await h.account.organizeFavorites({ keep: 333 })
  assert.equal(preview.ok, true)
  const result = await h.account.organizeFavorites({
    dryRun: false,
    keep: 333,
    planId: preview.planId,
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.completedCount, 3)
  assert.equal(result.steps.every((step) => step.ok && step.requestSent === true), true)
  assert.equal(h.fetchImpl.calls.filter((call) => call.pathname === PATHS.deal).length, 3)
})

test('organizeFavorites resolves per-video targets through targetByBvid', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  await activateGrant(h.account)
  const preview = await h.account.organizeFavorites({
    targetByBvid: { [VIDEO_A.bvid]: '222' },
  })
  assert.equal(preview.ok, true)
  const result = await h.account.organizeFavorites({
    dryRun: false,
    targetByBvid: { [VIDEO_A.bvid]: '222' },
    planId: preview.planId,
    confirm: [true, true],
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(
    result.steps.map((step) => `${step.action}:${step.folderId}`),
    ['fav-remove:111'],
  )
  assert.equal(result.journalPersisted, true)
})

test('organizeFavorites apply without a planId is refused before reading the account', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  const result = await h.account.organizeFavorites({
    dryRun: false,
    keep: 333,
    confirm: [true, true],
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'PLAN_REQUIRED')
  assert.equal(result.requestSent, false)
  assert.deepEqual(result.steps, [])
  assert.equal(h.fetchImpl.calls.length, 0, 'no account read and no write')
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
})

test('a plan is bound to its keep target; changing it is PLAN_STALE with no write', async (t) => {
  const h = createHarness(t, { accountWrites: true })
  const preview = await h.account.organizeFavorites({ keep: 222 })
  assert.equal(preview.ok, true)
  assert.match(preview.planId, /^plan_[0-9a-f]{40}$/)
  const callsAfterPreview = h.fetchImpl.calls.length

  // The user changed the keep folder after previewing. The old plan id must
  // not authorize the new target, even though the request carries it.
  const stale = await h.account.organizeFavorites({
    dryRun: false,
    keep: 111,
    planId: preview.planId,
    confirm: [true, true],
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'PLAN_STALE')
  assert.equal(stale.requestSent, false)
  assert.deepEqual(stale.steps, [])
  assert.equal(stale.plan.keepFolderId, 111)
  assert.notEqual(stale.planId, preview.planId)
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
  // The stale check re-reads the real account before deciding.
  assert.equal(h.fetchImpl.calls.length > callsAfterPreview, true)
})

test('planId is deterministic for the same plan and account', async (t) => {
  const h = createHarness(t, {})
  const first = await h.account.organizeFavorites({ keep: 222 })
  const second = await h.account.organizeFavorites({
    keep: 222,
    policy: 'keep-one',
  })
  assert.equal(first.planId, second.planId)
  assert.notEqual(
    first.planId,
    (await h.account.organizeFavorites({ keep: 333 })).planId,
  )
})

test('organizeFavorites ignores a client-supplied snapshot and plans from the real account', async (t) => {
  const h = createHarness(t, {})
  const result = await h.account.organizeFavorites({
    keep: 222,
    snapshot: { mid: 1, truncated: false, collections: [] },
  })
  assert.equal(result.ok, true)
  assert.equal(result.plan.items.length, 1)
  assert.equal(result.plan.items[0].bvid, VIDEO_A.bvid)
  assert.deepEqual(result.plan.items[0].removeFrom, [111])
  assert.equal(result.plan.scanned.duplicates, 1)
  assertNoSecrets(result)
})

test('planFavoriteOrganize keeps an explicit target and never guesses', () => {
  const byVideo = planFavoriteOrganize(makeSnapshot(), {
    targetByBvid: { [VIDEO_A.bvid]: 222 },
  })
  assert.equal(byVideo.items.length, 1)
  assert.equal(byVideo.items[0].keepFolderId, 222)
  assert.deepEqual(byVideo.items[0].removeFrom, [111])

  const globalKeep = planFavoriteOrganize(makeSnapshot(), { keep: '333' })
  assert.equal(globalKeep.items[0].keepFolderId, 333)
  assert.equal(globalKeep.items[0].addTo, 333)
  assert.deepEqual(globalKeep.items[0].removeFrom, [111, 222])

  const unresolved = planFavoriteOrganize(makeSnapshot(), {})
  assert.deepEqual(unresolved.unresolved, [VIDEO_A.bvid])
  assert.equal(unresolved.items[0].addTo, null)
  assert.deepEqual(unresolved.items[0].removeFrom, [])

  // An explicit but invalid per-video target must not silently fall back to the
  // global keep: it stays unresolved so no removal is planned.
  const invalidTarget = planFavoriteOrganize(makeSnapshot(), {
    keep: 222,
    targetByBvid: { [VIDEO_A.bvid]: 'not-a-folder' },
  })
  assert.deepEqual(invalidTarget.unresolved, [VIDEO_A.bvid])
  assert.equal(invalidTarget.items[0].keepFolderId, null)
  assert.deepEqual(invalidTarget.items[0].removeFrom, [])
})

// ---------------------------------------------------------------------------
// syncFavorites
// ---------------------------------------------------------------------------

test('syncFavorites merges into the temp store and preserves noteIds and local fields', async (t) => {
  const workspacePath = tempWorkspace(t)
  const store = createStore({ workspacePath, now: FIXED_NOW })
  const note = JSON.parse(
    fs.readFileSync(path.join(HERE, '..', 'fixtures', 'demo-lajizi.json'), 'utf8'),
  )
  store.saveNote(note)
  const mediaDir = path.join(store.paths.mediaDir, VIDEO_A.bvid)
  fs.mkdirSync(mediaDir, { recursive: true })
  const mediaFile = path.join(mediaDir, 'video.mp4')
  fs.writeFileSync(mediaFile, 'cached-media-bytes', 'utf8')

  store.saveCollection({
    schemaVersion: COLLECTION_SCHEMA_VERSION,
    sourceId: 111,
    title: '旧收藏夹名',
    entries: [
      {
        bvid: VIDEO_A.bvid,
        aid: VIDEO_A.aid,
        title: '旧标题',
        noteIds: ['note_demo_lajizi'],
        lastSeen: '2026-12-09T00:00:00.000Z',
        local: { pinned: true },
      },
    ],
    local: { syncCursor: 'abc' },
    fetchedAt: '2026-12-10T05:00:00.000Z',
    updatedAt: '2026-12-10T05:00:00.000Z',
  })
  // A local-only collection that the remote snapshot does not mention must stay.
  store.saveCollection({
    sourceId: 999,
    title: '本地独有收藏夹',
    entries: [{ bvid: VIDEO_C.bvid, aid: VIDEO_C.aid, title: VIDEO_C.title }],
  })

  const h = createHarness(t, {
    workspacePath,
    store,
    accountWrites: false,
    routes: snapshotRoutes(),
  })
  const result = await h.account.syncFavorites()

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.action, 'sync_favorites')
  assert.equal(result.mid, MID)
  assert.deepEqual(result.counts, { created: 1, updated: 1, errors: 0 })
  assert.equal(result.requestSent, true)
  assertNoSecrets(result)

  const merged = store.readCollection('fav_111')
  assert.equal(merged.title, '辣子鸡收藏夹')
  assert.equal(merged.updatedAt, '2026-12-10T06:00:00.000Z')
  assert.deepEqual(
    merged.entries.map((entry) => entry.bvid),
    [VIDEO_A.bvid, VIDEO_B.bvid],
  )
  const entryA = merged.entries.find((entry) => entry.bvid === VIDEO_A.bvid)
  assert.deepEqual(entryA.noteIds, ['note_demo_lajizi'])
  assert.equal(entryA.lastSeen, '2026-12-09T00:00:00.000Z')
  assert.deepEqual(entryA.local, { pinned: true })
  assert.deepEqual(merged.local, { syncCursor: 'abc', ownerMid: MID })

  const created = store.readCollection('fav_222')
  assert.equal(created.title, '教程收藏夹')
  assert.deepEqual(created.entries.map((entry) => entry.bvid), [VIDEO_A.bvid])

  assert.equal(store.readCollection('fav_999').title, '本地独有收藏夹')

  // Reconciliation now writes the missing note membership and relocates the
  // one canonical note into its first favourite folder (fav_111); no copy is
  // left in shared notes/. Media bytes are untouched and the note still lists.
  const relocatedDir = path.join(collectionDirFor(store.paths, store.readCollection('fav_111')), 'notes')
  assert.equal(path.resolve(store.noteLocation(note.id).dir), path.resolve(relocatedDir))
  assert.equal(fs.existsSync(path.join(relocatedDir, `${note.id}.json`)), true)
  assert.equal(fs.existsSync(path.join(relocatedDir, `${note.id}.md`)), true)
  assert.equal(fs.existsSync(path.join(store.paths.notesDir, `${note.id}.json`)), false)
  assert.deepEqual(store.getNote(note.id).collectionIds, ['fav_111', 'fav_222'])
  assert.deepEqual(store.readCollection('fav_222').entries[0].noteIds, [note.id])
  assert.equal(fs.readFileSync(mediaFile, 'utf8'), 'cached-media-bytes')
  assert.deepEqual(store.listNotes().map((entry) => entry.id), [note.id])
  assert.equal(
    h.fetchImpl.calls.some((call) => call.pathname === PATHS.deal),
    false,
  )
})

test('syncFavorites refuses cleanly without a store or without a transport', async (t) => {
  const workspacePath = tempWorkspace(t)
  const config = { workspacePath, accountWrites: false }
  const paths = resolvePaths(config)

  const withoutStore = createAccount({ paths, config })
  const missingStore = await withoutStore.syncFavorites()
  assert.equal(missingStore.ok, false)
  assert.equal(missingStore.code, 'NOT_CONFIGURED')
  assert.equal(missingStore.dependency, 'store')
  assert.equal(missingStore.requestSent, false)

  const store = createStore({ workspacePath, now: FIXED_NOW })
  const withoutTransport = createAccount({ paths, config, store })
  const missingTransport = await withoutTransport.syncFavorites()
  assert.equal(missingTransport.ok, false)
  assert.equal(missingTransport.code, 'NOT_CONFIGURED')
  assert.equal(missingTransport.requestSent, false)
})

test('syncFavorites reports AUTH_REQUIRED instead of inventing collections', async (t) => {
  const workspacePath = tempWorkspace(t)
  const store = createStore({ workspacePath, now: FIXED_NOW })
  const fetchImpl = createFakeFetch([
    { pathname: PATHS.nav, respond: () => navNotLoggedIn() },
  ])
  const h = createHarness(t, {
    workspacePath,
    store,
    fetchImpl,
    getCookie: () => COOKIE,
  })
  const result = await h.account.syncFavorites()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'AUTH_REQUIRED')
  assert.deepEqual(store.listCollections(), [])
})
