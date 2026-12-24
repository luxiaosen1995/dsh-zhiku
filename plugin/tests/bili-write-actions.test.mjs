/**
 * Tests for the eight non-favourite Bilibili account writes.
 * Every request uses an injected fake fetch. No real account or network is used.
 *
 * Run: node --test plugin/tests/bili-write-actions.test.mjs
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  BILI_ACCOUNT_WRITE_ACTIONS,
  BILI_WRITE_ENDPOINTS,
  createBilibiliTransport,
  normalizeBvid,
  normalizeGroupName,
  normalizePositiveId,
  validateBiliWriteObject,
} from '../src/bili-account.js'

const SESSDATA = 'sessdata-write-test-secret'
const CSRF = 'csrf-write-test-secret'
const BUVID = 'buvid3-write-test-secret'
const COOKIE = `SESSDATA=${SESSDATA}; bili_jct=${CSRF}; buvid3=${BUVID}; DedeUserID=1000`
const BVID_A = 'BV1xx411c7mD'
const BVID_B = 'BV1yy411c7mE'

const PATH = Object.fromEntries(
  Object.entries(BILI_WRITE_ENDPOINTS).map(([key, value]) => [key, new URL(value).pathname]),
)

function jsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null, getSetCookie: () => [] },
    text: async () => text,
  }
}

function timeoutError() {
  const error = new Error('fake timeout')
  error.name = 'TimeoutError'
  return error
}

function makeState() {
  return {
    relations: {
      2000: 2,
      2001: 0,
      2002: 6,
      2003: 128,
      2004: 1,
      3001: 2,
      3002: 2,
      3003: 0,
      3004: 2,
    },
    groups: [
      { tagid: 10, name: '学习', count: 2 },
      { tagid: 20, name: '收藏', count: 1 },
      { tagid: 30, name: '稍后阅读', count: 0 },
      { tagid: -10, name: '特别关注', count: 1 },
    ],
    memberships: { 3001: [10, 20], 3002: [10, 20], 3003: [], 3004: [20] },
    specialFollow: new Set([3001]),
    members: {
      10: [
        { mid: 3001, uname: 'UP甲' },
        { mid: 3002, uname: 'UP乙' },
      ],
    },
    nextTagId: 40,
    videos: { [BVID_A]: 111, [BVID_B]: 222 },
    toview: [{ aid: 111, bvid: BVID_A, progress: 12, add_at: 1700000000 }],
    nextAddAt: 1700009999,
  }
}

function makeHarness(cookie = COOKIE) {
  const state = makeState()
  const calls = []
  const server = {
    state,
    calls,
    intercept: null,
    async serve(ctx) {
      const { method, pathname, query, form } = ctx
      if (method === 'POST' && form.csrf !== CSRF) {
        return jsonResponse(200, { code: -111, message: 'csrf 校验失败' })
      }
      if (method === 'GET' && pathname === PATH.relation) {
        const fid = Number(query.fid)
        return jsonResponse(200, { code: 0, data: { mid: fid, attribute: state.relations[fid] ?? 0 } })
      }
      if (method === 'POST' && pathname === PATH.relationModify) {
        const fid = Number(form.fid)
        const act = Number(form.act)
        const before = state.relations[fid] ?? 0
        if (form.re_src !== '11') return jsonResponse(200, { code: -400, message: 're_src missing' })
        if (act === 1) {
          if ((before & 2) !== 2) state.relations[fid] = before === 0 ? 2 : before | 2
        } else if (act === 2) {
          if ((before & 2) === 2) state.relations[fid] = before === 6 ? 4 : 0
        } else {
          return jsonResponse(200, { code: -400, message: 'bad act' })
        }
        return jsonResponse(200, { code: 0, data: {} })
      }
      if (method === 'GET' && pathname === PATH.relationTags) {
        const groups = state.groups.map((group) => ({
          ...group,
          count: group.tagid > 0
            ? Object.values(state.memberships).filter((list) => list.includes(group.tagid)).length
            : group.count,
        }))
        return jsonResponse(200, { code: 0, data: groups })
      }
      if (method === 'POST' && pathname === PATH.relationTagCreate) {
        const id = state.nextTagId
        state.nextTagId += 1
        state.groups.push({ tagid: id, name: form.tag, count: 0 })
        return jsonResponse(200, { code: 0, data: { tagid: id } })
      }
      if (method === 'POST' && pathname === PATH.relationTagUpdate) {
        const group = state.groups.find((row) => row.tagid === Number(form.tagid))
        if (!group) return jsonResponse(200, { code: 22104, message: '分组不存在' })
        group.name = form.name
        return jsonResponse(200, { code: 0, data: {} })
      }
      if (method === 'POST' && pathname === PATH.relationTagDelete) {
        const id = Number(form.tagid)
        const at = state.groups.findIndex((row) => row.tagid === id)
        if (at < 0) return jsonResponse(200, { code: 22104, message: '分组不存在' })
        state.groups.splice(at, 1)
        delete state.members[id]
        for (const fid of Object.keys(state.memberships)) {
          state.memberships[fid] = state.memberships[fid].filter((tagId) => tagId !== id)
        }
        return jsonResponse(200, { code: 0, data: {} })
      }
      if (method === 'GET' && pathname === PATH.relationTagUser) {
        const fid = Number(query.fid)
        const data = {}
        if (state.specialFollow.has(fid)) data['-10'] = '特别关注'
        for (const id of state.memberships[fid] ?? []) {
          const group = state.groups.find((row) => row.tagid === id)
          if (group) data[String(id)] = group.name
        }
        return jsonResponse(200, { code: 0, data })
      }
      if (method === 'GET' && pathname === PATH.relationTag) {
        const tagId = Number(query.tagid)
        const pn = Math.max(1, Number(query.pn) || 1)
        const ps = Math.max(1, Number(query.ps) || 20)
        const rows = state.members[tagId] ?? []
        return jsonResponse(200, { code: 0, data: rows.slice((pn - 1) * ps, pn * ps) })
      }
      if (method === 'POST' && pathname === PATH.relationMoveUsers) {
        const fid = Number(form.fids)
        const current = [...(state.memberships[fid] ?? [])].sort((a, b) => a - b)
        if (form.beforeTagids !== current.join(',')) {
          return jsonResponse(200, { code: -400, message: 'beforeTagids mismatch' })
        }
        const after = String(form.afterTagids ?? '').split(',').filter(Boolean).map(Number)
        state.memberships[fid] = after
        return jsonResponse(200, { code: 0, data: {} })
      }
      if (method === 'GET' && pathname === PATH.videoView) {
        const aid = state.videos[query.bvid]
        if (!aid) return jsonResponse(404, { code: -404, message: '视频不存在' })
        return jsonResponse(200, { code: 0, data: { aid, bvid: query.bvid, title: '测试视频' } })
      }
      if (method === 'GET' && pathname === PATH.toviewList) {
        const pn = Math.max(1, Number(query.pn) || 1)
        const ps = Math.max(1, Number(query.ps) || 20)
        return jsonResponse(200, {
          code: 0,
          data: { count: state.toview.length, list: state.toview.slice((pn - 1) * ps, pn * ps) },
        })
      }
      if (method === 'POST' && pathname === PATH.toviewAdd) {
        const aid = state.videos[form.bvid]
        if (!aid) return jsonResponse(200, { code: 72010001, message: '稿件不存在' })
        if (!state.toview.some((row) => row.aid === aid)) {
          state.toview.unshift({ aid, bvid: form.bvid, progress: 0, add_at: state.nextAddAt })
          state.nextAddAt += 1
        }
        return jsonResponse(200, { code: 0, data: null })
      }
      if (method === 'POST' && pathname === PATH.toviewDelete) {
        state.toview = state.toview.filter((row) => row.aid !== Number(form.aid))
        return jsonResponse(200, { code: 0, data: null })
      }
      return jsonResponse(404, { code: -404, message: 'no fake route' })
    },
  }
  const fetchImpl = async (url, options = {}) => {
    const target = new URL(String(url))
    const form = Object.fromEntries(new URLSearchParams(typeof options.body === 'string' ? options.body : '').entries())
    const ctx = {
      url: String(url),
      pathname: target.pathname,
      query: Object.fromEntries(target.searchParams.entries()),
      method: options.method ?? 'GET',
      headers: { ...(options.headers ?? {}) },
      form,
      state,
    }
    calls.push(ctx)
    if (server.intercept) {
      const early = await server.intercept(ctx)
      if (early !== undefined) {
        if (early instanceof Error) throw early
        return early
      }
    }
    return server.serve(ctx)
  }
  const transport = createBilibiliTransport({
    fetchImpl,
    getCookie: () => cookie,
    sleep: async () => {},
    random: () => 0,
  })
  return { state, server, calls, transport }
}

function assertNoSecrets(value, label = 'result') {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const secret of [SESSDATA, CSRF, BUVID, 'SESSDATA=', 'bili_jct=', 'buvid3=']) {
    assert.equal(text.includes(secret), false, `${label} leaked ${secret}`)
  }
}

function writeCalls(calls, key) {
  return calls.filter((call) => call.method === 'POST' && call.pathname === PATH[key])
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test('real transport advertises all 13 actions and re-exports the shared validators', () => {
  assert.deepEqual([...BILI_ACCOUNT_WRITE_ACTIONS], [
    'fav-add', 'fav-remove', 'folder-create', 'folder-rename', 'folder-delete',
    'follow', 'unfollow', 'group-create', 'group-rename', 'group-delete',
    'group-move', 'toview-add', 'toview-remove',
  ])
  assert.equal(normalizePositiveId(42), 42)
  assert.equal(normalizePositiveId(' 42001 '), 42001)
  assert.equal(normalizeGroupName('  学习组  '), '学习组')
  assert.equal(normalizeBvid(BVID_A), BVID_A)
})

test('identity validation is strict about integers, Unicode names and BVID', () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, true, null, undefined, '', '0', '-2', '1.2', '1e3', '0x10', '１２３', {}, []]) {
    assert.equal(normalizePositiveId(bad), null, `bad id ${String(bad)}`)
  }
  for (const bad of ['', '   ', 42, null, 'a'.repeat(17), 'a'.repeat(15) + '😀😀', 'ab\ncd', 'ab\u0000cd', 'ab\u007fcd']) {
    assert.equal(normalizeGroupName(bad), null, `bad name ${JSON.stringify(bad)}`)
  }
  assert.equal(normalizeGroupName('😀'.repeat(16)), '😀'.repeat(16))
  for (const bad of ['', 'BV123', 'bv1xx411c7mD', 'BV1xx411c7mDx', 'BV1xx411c7m-', ' AV1xx411c7mD', 123]) {
    assert.equal(normalizeBvid(bad), null, `bad bvid ${String(bad)}`)
  }
})

test('validateBiliWriteObject normalises the eight action shapes and refuses credentials', () => {
  assert.deepEqual(validateBiliWriteObject('follow', { mid: '2001' }), { ok: true, object: { mid: 2001 } })
  assert.deepEqual(validateBiliWriteObject('unfollow', { mid: 2001 }), { ok: true, object: { mid: 2001 } })
  assert.deepEqual(validateBiliWriteObject('group-create', { name: '  新组  ' }), { ok: true, object: { name: '新组' } })
  assert.deepEqual(validateBiliWriteObject('group-rename', { tagId: '10', newName: ' 改名 ' }), { ok: true, object: { tagId: 10, newName: '改名' } })
  assert.deepEqual(validateBiliWriteObject('group-delete', { tagId: 10 }), { ok: true, object: { tagId: 10 } })
  assert.deepEqual(validateBiliWriteObject('group-move', { fid: '3001', fromTagId: 10, toTagId: 30 }), { ok: true, object: { fid: 3001, fromTagId: 10, toTagId: 30 } })
  assert.deepEqual(validateBiliWriteObject('toview-add', { bvid: BVID_A }), { ok: true, object: { bvid: BVID_A } })
  assert.deepEqual(validateBiliWriteObject('toview-remove', { bvid: BVID_A }), { ok: true, object: { bvid: BVID_A } })
  assert.deepEqual(validateBiliWriteObject('toview-remove', { aid: '111' }), { ok: true, object: { aid: 111 } })
  assert.deepEqual(validateBiliWriteObject('toview-remove', { bvid: BVID_A, aid: 111 }), { ok: true, object: { bvid: BVID_A, aid: 111 } })

  const cases = [
    ['follow', {}, 'INVALID_MID'],
    ['follow', { mid: 1.2 }, 'INVALID_MID'],
    ['group-create', { name: 'a'.repeat(17) }, 'INVALID_GROUP_NAME'],
    ['group-create', { name: 'x\ty' }, 'INVALID_GROUP_NAME'],
    ['group-rename', { tagId: 0, newName: 'x' }, 'INVALID_TAG_ID'],
    ['group-delete', { tagId: 'abc' }, 'INVALID_TAG_ID'],
    ['group-move', { fid: 3001, fromTagId: 10, toTagId: 10 }, 'INVALID_GROUP_MOVE'],
    ['toview-add', { bvid: 'BVbad' }, 'INVALID_BVID'],
    ['toview-remove', {}, 'INVALID_BVID'],
    ['toview-remove', { aid: -1 }, 'INVALID_AID'],
  ]
  for (const [action, object, code] of cases) {
    const result = validateBiliWriteObject(action, object)
    assert.equal(result.ok, false, `${action} should fail`)
    assert.equal(result.code, code)
    assert.equal(result.requestSent, false)
    assert.equal(result.outcome, 'rejected')
  }
  for (const object of [
    { mid: 2001, csrf: 'x' },
    { mid: 2001, cookie: 'SESSDATA=abc' },
    { name: 'Bearer abcdefghijklmnop' },
    { bvid: BVID_A, token: 'x' },
  ]) {
    const result = validateBiliWriteObject(Object.keys(object).includes('bvid') ? 'toview-add' : Object.keys(object).includes('name') ? 'group-create' : 'follow', object)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'CREDENTIAL_IN_PAYLOAD')
  }
})

test('missing login or missing bili_jct refuses before any request', async () => {
  const anonymous = makeHarness(null)
  const auth = await anonymous.transport.write({ action: 'follow', object: { mid: 2001 } })
  assert.equal(auth.ok, false)
  assert.equal(auth.code, 'AUTH_REQUIRED')
  assert.equal(auth.requestSent, false)
  assert.equal(anonymous.calls.length, 0)

  const partial = makeHarness(`SESSDATA=${SESSDATA}; DedeUserID=1000`)
  const csrf = await partial.transport.write({ action: 'toview-add', object: { bvid: BVID_B } })
  assert.equal(csrf.code, 'CSRF_MISSING')
  assert.equal(csrf.requestSent, false)
  assert.equal(partial.calls.length, 0)
})

// ---------------------------------------------------------------------------
// follow / unfollow
// ---------------------------------------------------------------------------

test('follow sends fid/act=1/re_src=11/csrf and confirms by reading the relation back', async () => {
  const { transport, state, calls } = makeHarness()
  const result = await transport.write({ action: 'follow', object: { mid: 2001 } })
  assert.equal(result.ok, true)
  assert.equal(result.outcome, 'succeeded')
  assert.equal(result.code, 'OK')
  assert.equal(result.requestSent, true)
  assert.equal(result.mid, 2001)
  assert.equal(result.before.attribute, 0)
  assert.equal(result.before.following, false)
  assert.deepEqual(result.afterExpected, { mid: 2001, following: true })
  assert.equal(result.afterActual.following, true)
  assert.equal(result.afterActual.attribute, 2)
  assert.equal(state.relations[2001], 2)
  const posts = writeCalls(calls, 'relationModify')
  assert.equal(posts.length, 1)
  assert.deepEqual({ fid: posts[0].form.fid, act: posts[0].form.act, re_src: posts[0].form.re_src, csrf: posts[0].form.csrf }, { fid: '2001', act: '1', re_src: '11', csrf: CSRF })
  assert.match(posts[0].headers.Cookie, /SESSDATA=/)
  assert.equal(posts[0].headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.deepEqual(calls.map((row) => row.pathname), [PATH.relation, PATH.relationModify, PATH.relation])
  assertNoSecrets(result)
})

test('follow is already-applied for an existing follow and refuses blocked or unusual states without sending', async () => {
  const already = makeHarness()
  const a = await already.transport.write({ action: 'follow', object: { mid: 2000 } })
  assert.equal(a.ok, true)
  assert.equal(a.code, 'ALREADY_APPLIED')
  assert.equal(a.outcome, 'already-applied')
  assert.equal(a.requestSent, false)
  assert.equal(writeCalls(already.calls, 'relationModify').length, 0)

  const blocked = makeHarness()
  const b = await blocked.transport.write({ action: 'follow', object: { mid: 2003 } })
  assert.equal(b.ok, false)
  assert.equal(b.code, 'RELATION_BLOCKED')
  assert.equal(b.requestSent, false)
  assert.equal(b.outcome, 'rejected')
  assert.equal(writeCalls(blocked.calls, 'relationModify').length, 0)

  const odd = makeHarness()
  const c = await odd.transport.write({ action: 'follow', object: { mid: 2004 } })
  assert.equal(c.code, 'RELATION_STATE_UNSUPPORTED')
  assert.equal(c.requestSent, false)
  assert.equal(writeCalls(odd.calls, 'relationModify').length, 0)
})

test('unfollow sends act=2 and handles mutual and already-unfollowed targets', async () => {
  const mutual = makeHarness()
  const r = await mutual.transport.write({ action: 'unfollow', object: { mid: 2002 } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.before.attribute, 6)
  assert.equal(r.before.mutual, true)
  assert.deepEqual(r.afterExpected, { mid: 2002, following: false })
  assert.equal(r.afterActual.following, false)
  assert.equal(r.afterActual.followedByTarget, true)
  assert.equal(r.afterActual.attribute, 4)
  const post = writeCalls(mutual.calls, 'relationModify')[0]
  assert.equal(post.form.fid, '2002')
  assert.equal(post.form.act, '2')
  assert.equal(post.form.re_src, '11')
  assert.equal(post.form.csrf, CSRF)

  const absent = makeHarness()
  const noop = await absent.transport.write({ action: 'unfollow', object: { mid: 2001 } })
  assert.equal(noop.ok, true)
  assert.equal(noop.code, 'ALREADY_APPLIED')
  assert.equal(noop.requestSent, false)
  assert.equal(writeCalls(absent.calls, 'relationModify').length, 0)
})

test('follow write timeout is unknown with requestSent true and no retry', async () => {
  const h = makeHarness()
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationModify) return timeoutError()
  }
  const r = await h.transport.write({ action: 'follow', object: { mid: 2001 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'TIMEOUT')
  assert.equal(r.outcome, 'unknown')
  assert.equal(r.requestSent, true)
  assert.equal(r.before.following, false)
  assert.equal(writeCalls(h.calls, 'relationModify').length, 1)
  assert.equal(h.calls.filter((row) => row.pathname === PATH.relation).length, 1)
  assertNoSecrets(r)
})

test('HTTP 429 on a real write is rateLimited, rejected and never followed by a verify read', async () => {
  const h = makeHarness()
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationModify) return jsonResponse(429, {})
  }
  const r = await h.transport.write({ action: 'follow', object: { mid: 2001 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'HTTP_429')
  assert.equal(r.rateLimited, true)
  assert.equal(r.requestSent, true)
  assert.equal(r.outcome, 'rejected')
  assert.equal(r.httpStatus, 429)
  assert.equal(writeCalls(h.calls, 'relationModify').length, 1)
  assert.equal(h.calls.filter((row) => row.pathname === PATH.relation).length, 1)
})

test('a code-0 follow whose read-back disagrees is unconfirmed, never success', async () => {
  const h = makeHarness()
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationModify) return jsonResponse(200, { code: 0, data: {} })
  }
  const r = await h.transport.write({ action: 'follow', object: { mid: 2001 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'VERIFY_MISMATCH')
  assert.equal(r.outcome, 'unconfirmed')
  assert.equal(r.requestSent, true)
  assert.equal(r.afterExpected.following, true)
  assert.equal(r.afterActual.following, false)
  assert.equal(writeCalls(h.calls, 'relationModify').length, 1)
  assertNoSecrets(r)
})

test('a code-0 follow whose read-back fails is unconfirmed and keeps the write evidence', async () => {
  const h = makeHarness()
  let posted = false
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationModify) {
      posted = true
      return undefined
    }
    if (posted && ctx.method === 'GET' && ctx.pathname === PATH.relation) throw new Error('socket closed')
  }
  const r = await h.transport.write({ action: 'follow', object: { mid: 2001 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'VERIFY_FAILED')
  assert.equal(r.outcome, 'unconfirmed')
  assert.equal(r.requestSent, true)
  assert.equal(r.causeCode, 'NETWORK_ERROR')
  assert.equal(r.before.attribute, 0)
  assert.equal(h.state.relations[2001], 2)
  assertNoSecrets(r)
})

// ---------------------------------------------------------------------------
// groups: create / rename / delete / move
// ---------------------------------------------------------------------------

test('group-create uses the trimmed name, saves old groups and captures the returned tagid', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'group-create', object: { name: '  新分组  ' } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.name, '新分组')
  assert.equal(r.tagId, 40)
  assert.equal(r.groupId, 40)
  assert.equal(r.before.groups.every((row) => row.tagId > 0), true)
  assert.equal(r.before.groups.some((row) => row.tagId === 40), false)
  assert.deepEqual(r.afterExpected, { tagId: 40, name: '新分组' })
  assert.equal(r.afterActual.tagId, 40)
  assert.equal(r.afterActual.name, '新分组')
  assert.equal(r.afterActual.memberCount, 0)
  const posts = writeCalls(h.calls, 'relationTagCreate')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].form, { tag: '新分组', csrf: CSRF })
  assert.equal(h.calls[0].headers.Cookie.includes(SESSDATA), true)
  assertNoSecrets(r)
})

test('group-create refuses duplicates and invalid names before any write', async () => {
  const duplicate = makeHarness()
  const a = await duplicate.transport.write({ action: 'group-create', object: { name: '学习' } })
  assert.equal(a.ok, false)
  assert.equal(a.code, 'GROUP_NAME_EXISTS')
  assert.equal(a.requestSent, false)
  assert.equal(writeCalls(duplicate.calls, 'relationTagCreate').length, 0)

  const invalid = makeHarness()
  const b = await invalid.transport.write({ action: 'group-create', object: { name: ' ' } })
  assert.equal(b.code, 'INVALID_GROUP_NAME')
  assert.equal(b.stage, 'validation')
  assert.equal(invalid.calls.length, 0)
})

test('group-create recovers a missing tagid only when exactly one new matching group is read back', async () => {
  const h = makeHarness()
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTagCreate) {
      h.state.groups.push({ tagid: 77, name: ctx.form.tag, count: 0 })
      return jsonResponse(200, { code: 0, data: {} })
    }
  }
  const r = await h.transport.write({ action: 'group-create', object: { name: '可恢复组' } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.tagId, 77)
  assert.equal(r.afterActual.tagId, 77)
})

test('group-create with neither response id nor a unique read-back is unconfirmed', async () => {
  const h = makeHarness()
  let posted = false
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTagCreate) {
      posted = true
      return jsonResponse(200, { code: 0, data: {} })
    }
    if (posted && ctx.pathname === PATH.relationTags) {
      // Two new same-name groups appear: cannot decide which was ours.
      return jsonResponse(200, { code: 0, data: [...h.state.groups, { tagid: 50, name: '模糊组', count: 0 }, { tagid: 51, name: '模糊组', count: 0 }] })
    }
  }
  const r = await h.transport.write({ action: 'group-create', object: { name: '模糊组' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'VERIFY_MISMATCH')
  assert.equal(r.outcome, 'unconfirmed')
  assert.equal(r.requestSent, true)
})

test('group-rename sends tagid/name and confirms the new name read-back', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'group-rename', object: { tagId: 10, newName: '新学习' } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.tagId, 10)
  assert.equal(r.oldName, '学习')
  assert.equal(r.previousName, '学习')
  assert.equal(r.newName, '新学习')
  assert.deepEqual(r.before, { tagId: 10, name: '学习' })
  assert.deepEqual(r.afterExpected, { tagId: 10, name: '新学习' })
  assert.equal(r.afterActual.name, '新学习')
  const post = writeCalls(h.calls, 'relationTagUpdate')[0]
  assert.deepEqual(post.form, { tagid: '10', name: '新学习', csrf: CSRF })
  assert.equal(h.state.groups.find((row) => row.tagid === 10).name, '新学习')
  assertNoSecrets(r)
})

test('group-rename is already-applied for the same name and refuses absent/duplicate targets without sending', async () => {
  const already = makeHarness()
  const a = await already.transport.write({ action: 'group-rename', object: { tagId: 10, newName: '学习' } })
  assert.equal(a.ok, true)
  assert.equal(a.code, 'ALREADY_APPLIED')
  assert.equal(a.requestSent, false)
  assert.equal(a.oldName, '学习')
  assert.equal(writeCalls(already.calls, 'relationTagUpdate').length, 0)

  const absent = makeHarness()
  const b = await absent.transport.write({ action: 'group-rename', object: { tagId: 99, newName: 'x' } })
  assert.equal(b.code, 'GROUP_NOT_FOUND')
  assert.equal(b.requestSent, false)
  assert.equal(writeCalls(absent.calls, 'relationTagUpdate').length, 0)

  const duplicate = makeHarness()
  const c = await duplicate.transport.write({ action: 'group-rename', object: { tagId: 10, newName: '收藏' } })
  assert.equal(c.code, 'GROUP_NAME_EXISTS')
  assert.equal(c.requestSent, false)
  assert.equal(writeCalls(duplicate.calls, 'relationTagUpdate').length, 0)
})

test('group-rename read-back failure and mismatch stay unconfirmed', async () => {
  const failed = makeHarness()
  let posted = false
  failed.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTagUpdate) {
      posted = true
      return undefined
    }
    if (posted && ctx.pathname === PATH.relationTags) return jsonResponse(503, {})
  }
  const a = await failed.transport.write({ action: 'group-rename', object: { tagId: 10, newName: '新学习' } })
  assert.equal(a.code, 'VERIFY_FAILED')
  assert.equal(a.outcome, 'unconfirmed')
  assert.equal(a.requestSent, true)
  assert.equal(a.before.name, '学习')
  assert.equal(a.afterExpected.name, '新学习')
  assert.equal(failed.state.groups.find((row) => row.tagid === 10).name, '新学习')

  const mismatch = makeHarness()
  mismatch.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTagUpdate) return jsonResponse(200, { code: 0, data: {} })
  }
  const b = await mismatch.transport.write({ action: 'group-rename', object: { tagId: 10, newName: '新学习' } })
  assert.equal(b.code, 'VERIFY_MISMATCH')
  assert.equal(b.outcome, 'unconfirmed')
  assert.equal(b.afterActual.name, '学习')
})

test('group-delete snapshots the group and member ids before deleting, then confirms absence', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'group-delete', object: { tagId: 10 } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.tagId, 10)
  assert.equal(r.name, '学习')
  assert.equal(r.before.tagId, 10)
  assert.equal(r.before.name, '学习')
  assert.equal(r.before.memberCount, 2)
  assert.deepEqual(r.before.memberIds, [3001, 3002])
  assert.deepEqual(r.before.members.map((row) => row.mid), [3001, 3002])
  assert.deepEqual(r.before.group, { tagId: 10, name: '学习', memberCount: 2 })
  assert.deepEqual(r.afterExpected, { tagId: 10, absent: true })
  assert.deepEqual(r.afterActual, { tagId: 10, exists: false })
  const memberRead = h.calls.find((row) => row.pathname === PATH.relationTag)
  assert.equal(memberRead.query.mid, '1000')
  assert.equal(h.state.groups.some((row) => row.tagid === 10), false)
  assert.deepEqual(h.state.memberships[3001], [20])
  const post = writeCalls(h.calls, 'relationTagDelete')[0]
  assert.deepEqual(post.form, { tagid: '10', csrf: CSRF })
  assertNoSecrets(r)
})

test('group-delete already absent sends nothing; failed or incomplete member snapshot blocks deletion', async () => {
  const absent = makeHarness()
  const a = await absent.transport.write({ action: 'group-delete', object: { tagId: 999 } })
  assert.equal(a.ok, true)
  assert.equal(a.code, 'ALREADY_APPLIED')
  assert.equal(a.requestSent, false)
  assert.equal(a.before.group, null)
  assert.equal(writeCalls(absent.calls, 'relationTagDelete').length, 0)

  const failed = makeHarness()
  failed.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTag) return jsonResponse(503, {})
  }
  const b = await failed.transport.write({ action: 'group-delete', object: { tagId: 10 } })
  assert.equal(b.ok, false)
  assert.equal(b.code, 'HTTP_ERROR')
  assert.equal(b.stage, 'preflight')
  assert.equal(b.requestSent, false)
  assert.equal(b.outcome, 'rejected')
  assert.equal(writeCalls(failed.calls, 'relationTagDelete').length, 0)
  assert.equal(failed.state.groups.some((row) => row.tagid === 10), true)
})

test('group-delete API risk code -412 is rateLimited and read-back mismatch is unconfirmed', async () => {
  const limited = makeHarness()
  limited.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTagDelete) return jsonResponse(200, { code: -412, message: '风控' })
  }
  const a = await limited.transport.write({ action: 'group-delete', object: { tagId: 30 } })
  assert.equal(a.ok, false)
  assert.equal(a.rateLimited, true)
  assert.equal(a.code, 'HTTP_412')
  assert.equal(a.upstreamCode, -412)
  assert.equal(a.outcome, 'rejected')
  assert.equal(a.requestSent, true)
  assert.equal(writeCalls(limited.calls, 'relationTagDelete').length, 1)

  const mismatch = makeHarness()
  mismatch.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationTagDelete) return jsonResponse(200, { code: 0, data: {} })
  }
  const b = await mismatch.transport.write({ action: 'group-delete', object: { tagId: 30 } })
  assert.equal(b.code, 'VERIFY_MISMATCH')
  assert.equal(b.outcome, 'unconfirmed')
  assert.equal(b.afterActual.exists, true)
  assert.equal(b.before.name, '稍后阅读')
})

test('group-move sends complete before/after membership sets, preserves other groups, and verifies exact equality', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'group-move', object: { fid: 3001, fromTagId: 10, toTagId: 30 } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.fid, 3001)
  assert.equal(r.fromTagId, 10)
  assert.equal(r.toTagId, 30)
  assert.deepEqual(r.beforeTagIds, [10, 20])
  assert.deepEqual(r.afterTagIds, [20, 30])
  assert.deepEqual(r.before, { fid: 3001, tagIds: [10, 20], specialFollow: true })
  assert.deepEqual(r.afterExpected, { fid: 3001, tagIds: [20, 30], specialFollow: true })
  assert.deepEqual(r.afterActual, { fid: 3001, tagIds: [20, 30] })
  const posts = writeCalls(h.calls, 'relationMoveUsers')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].form, { fids: '3001', beforeTagids: '10,20', afterTagids: '20,30', csrf: CSRF })
  assert.deepEqual(h.state.memberships[3001], [20, 30])
  assert.equal(h.state.specialFollow.has(3001), true)
  assert.equal(r.before.specialFollow, true)
  assertNoSecrets(r)
})

test('group-move is already-applied only when the full resulting set already matches', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'group-move', object: { fid: 3004, fromTagId: 10, toTagId: 20 } })
  assert.equal(r.ok, true)
  assert.equal(r.code, 'ALREADY_APPLIED')
  assert.equal(r.requestSent, false)
  assert.deepEqual(r.beforeTagIds, [20])
  assert.deepEqual(r.afterTagIds, [20])
  assert.equal(writeCalls(h.calls, 'relationMoveUsers').length, 0)
})

test('group-move refuses an unfollowed user and a source group the user is not in', async () => {
  const notFollowing = makeHarness()
  const a = await notFollowing.transport.write({ action: 'group-move', object: { fid: 3003, fromTagId: 10, toTagId: 30 } })
  assert.equal(a.ok, false)
  assert.equal(a.code, 'NOT_FOLLOWING')
  assert.equal(a.requestSent, false)
  assert.equal(writeCalls(notFollowing.calls, 'relationMoveUsers').length, 0)

  const notMember = makeHarness()
  const b = await notMember.transport.write({ action: 'group-move', object: { fid: 3004, fromTagId: 10, toTagId: 30 } })
  assert.equal(b.code, 'NOT_IN_SOURCE_GROUP')
  assert.equal(b.requestSent, false)
  assert.deepEqual(b.beforeTagIds, [20])
  assert.deepEqual(b.afterTagIds, [20, 30])
  assert.equal(writeCalls(notMember.calls, 'relationMoveUsers').length, 0)
})

test('group-move timeout is unknown and a code-0 write without state change is unconfirmed', async () => {
  const timeout = makeHarness()
  timeout.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationMoveUsers) return timeoutError()
  }
  const a = await timeout.transport.write({ action: 'group-move', object: { fid: 3001, fromTagId: 10, toTagId: 30 } })
  assert.equal(a.code, 'TIMEOUT')
  assert.equal(a.outcome, 'unknown')
  assert.equal(a.requestSent, true)
  assert.equal(writeCalls(timeout.calls, 'relationMoveUsers').length, 1)

  const mismatch = makeHarness()
  mismatch.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.relationMoveUsers) return jsonResponse(200, { code: 0, data: {} })
  }
  const b = await mismatch.transport.write({ action: 'group-move', object: { fid: 3001, fromTagId: 10, toTagId: 30 } })
  assert.equal(b.code, 'VERIFY_MISMATCH')
  assert.equal(b.outcome, 'unconfirmed')
  assert.equal(b.requestSent, true)
  assert.deepEqual(b.afterExpected.tagIds, [20, 30])
  assert.deepEqual(b.afterActual.tagIds, [10, 20])
})

// ---------------------------------------------------------------------------
// watch later
// ---------------------------------------------------------------------------

test('toview-add resolves aid, posts bvid/csrf, and confirms presence with item fields read back', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'toview-add', object: { bvid: BVID_B } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.bvid, BVID_B)
  assert.equal(r.aid, 222)
  assert.deepEqual(r.before, { bvid: BVID_B, aid: 222, present: false })
  assert.deepEqual(r.afterExpected, { bvid: BVID_B, aid: 222, present: true })
  assert.equal(r.afterActual.present, true)
  assert.equal(r.afterActual.item.aid, 222)
  assert.equal(r.afterActual.item.bvid, BVID_B)
  assert.equal(r.afterActual.item.progress, 0)
  assert.equal(typeof r.afterActual.item.addAt, 'number')
  const post = writeCalls(h.calls, 'toviewAdd')[0]
  assert.deepEqual(post.form, { bvid: BVID_B, csrf: CSRF })
  assert.equal(h.calls[0].pathname, PATH.videoView)
  assertNoSecrets(r)
})

test('toview-add already present is already-applied with no POST', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'toview-add', object: { bvid: BVID_A } })
  assert.equal(r.ok, true)
  assert.equal(r.code, 'ALREADY_APPLIED')
  assert.equal(r.requestSent, false)
  assert.equal(r.before.present, true)
  assert.equal(r.before.item.progress, 12)
  assert.equal(r.afterActual.item.addAt, 1700000000)
  assert.equal(writeCalls(h.calls, 'toviewAdd').length, 0)
})

test('toview-add preflight failures (video lookup/auth/list) never send a write', async () => {
  const missing = makeHarness()
  const a = await missing.transport.write({ action: 'toview-add', object: { bvid: 'BV1zz411c7mF' } })
  assert.equal(a.ok, false)
  assert.equal(a.requestSent, false)
  assert.equal(a.outcome, 'rejected')
  assert.equal(writeCalls(missing.calls, 'toviewAdd').length, 0)

  const noList = makeHarness()
  noList.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.toviewList) return jsonResponse(503, {})
  }
  const b = await noList.transport.write({ action: 'toview-add', object: { bvid: BVID_B } })
  assert.equal(b.requestSent, false)
  assert.equal(b.ok, false)
  assert.equal(writeCalls(noList.calls, 'toviewAdd').length, 0)
})

test('toview-remove by BVID resolves the numeric aid for the POST and captures progress/addAt before deleting', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'toview-remove', object: { bvid: BVID_A } })
  assert.equal(r.ok, true)
  assert.equal(r.outcome, 'succeeded')
  assert.equal(r.bvid, BVID_A)
  assert.equal(r.aid, 111)
  assert.equal(r.before.present, true)
  assert.deepEqual(r.before.item, { aid: 111, bvid: BVID_A, progress: 12, addAt: 1700000000 })
  assert.deepEqual(r.afterExpected, { aid: 111, bvid: BVID_A, present: false })
  assert.deepEqual(r.afterActual, { present: false })
  const posts = writeCalls(h.calls, 'toviewDelete')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].form.aid, '111')
  assert.equal(typeof posts[0].form.aid, 'string')
  assert.equal(posts[0].form.bvid, undefined)
  assert.equal(posts[0].form.viewed, 'false')
  assert.equal(posts[0].form.csrf, CSRF)
  assert.equal(h.state.toview.length, 0)
  assertNoSecrets(r)
})

test('toview-remove by aid avoids a metadata call, takes BVID from the list, and is already-applied when absent', async () => {
  const byAid = makeHarness()
  const a = await byAid.transport.write({ action: 'toview-remove', object: { aid: 111 } })
  assert.equal(a.ok, true)
  assert.equal(a.bvid, BVID_A)
  assert.equal(a.aid, 111)
  assert.equal(byAid.calls[0].pathname, PATH.toviewList)
  assert.equal(byAid.calls.some((row) => row.pathname === PATH.videoView), false)
  assert.equal(writeCalls(byAid.calls, 'toviewDelete')[0].form.aid, '111')

  const absent = makeHarness()
  const b = await absent.transport.write({ action: 'toview-remove', object: { bvid: BVID_B } })
  assert.equal(b.ok, true)
  assert.equal(b.code, 'ALREADY_APPLIED')
  assert.equal(b.requestSent, false)
  assert.equal(b.before.present, false)
  assert.equal(writeCalls(absent.calls, 'toviewDelete').length, 0)
})

test('toview-remove refuses conflicting bvid/aid and never posts', async () => {
  const h = makeHarness()
  const r = await h.transport.write({ action: 'toview-remove', object: { bvid: BVID_A, aid: 222 } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'VIDEO_ID_MISMATCH')
  assert.equal(r.requestSent, false)
  assert.equal(r.outcome, 'rejected')
  assert.equal(writeCalls(h.calls, 'toviewDelete').length, 0)
  assert.equal(h.calls.some((row) => row.pathname === PATH.toviewList), false)
})

test('toview-remove code-0 without deletion is unconfirmed; an unreadable final list is also unconfirmed', async () => {
  const mismatch = makeHarness()
  mismatch.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.toviewDelete) return jsonResponse(200, { code: 0, data: null })
  }
  const a = await mismatch.transport.write({ action: 'toview-remove', object: { bvid: BVID_A } })
  assert.equal(a.ok, false)
  assert.equal(a.code, 'VERIFY_MISMATCH')
  assert.equal(a.outcome, 'unconfirmed')
  assert.equal(a.requestSent, true)
  assert.equal(a.afterActual.present, true)
  assert.equal(a.before.item.progress, 12)

  const unreadable = makeHarness()
  let posted = false
  unreadable.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.toviewDelete) {
      posted = true
      return undefined
    }
    if (posted && ctx.pathname === PATH.toviewList) throw new Error('connection reset')
  }
  const b = await unreadable.transport.write({ action: 'toview-remove', object: { bvid: BVID_A } })
  assert.equal(b.ok, false)
  assert.equal(b.code, 'VERIFY_FAILED')
  assert.equal(b.outcome, 'unconfirmed')
  assert.equal(b.requestSent, true)
  assert.equal(b.causeCode, 'NETWORK_ERROR')
  assert.equal(unreadable.state.toview.some((row) => row.aid === 111), false)
  assertNoSecrets(b)
})

test('business rejection after sending keeps requestSent true, exposes upstreamCode and does not verify', async () => {
  const h = makeHarness()
  h.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.toviewAdd) {
      return jsonResponse(200, { code: 72010001, message: '稿件不存在', data: null })
    }
  }
  const r = await h.transport.write({ action: 'toview-add', object: { bvid: BVID_B } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'BILI_API_ERROR')
  assert.equal(r.upstreamCode, 72010001)
  assert.equal(r.outcome, 'rejected')
  assert.equal(r.requestSent, true)
  assert.equal(r.stage, 'write')
  assert.equal(writeCalls(h.calls, 'toviewAdd').length, 1)
  assert.equal(h.calls.filter((row) => row.pathname === PATH.toviewList).length, 1)
  assertNoSecrets(r)
})

// ---------------------------------------------------------------------------
// read helpers exported for UI / account integration
// ---------------------------------------------------------------------------

test('read helpers expose relation state, manageable groups, user membership, members, toview and bvid resolution', async () => {
  const h = makeHarness()
  const state = await h.transport.relationStatus({ mid: 2002 })
  assert.equal(state.ok, true)
  assert.equal(state.following, true)
  assert.equal(state.mutual, true)
  assert.equal(state.attribute, 6)

  const groups = await h.transport.listRelationGroups()
  assert.equal(groups.ok, true)
  assert.deepEqual(groups.groups.map((row) => row.tagId), [10, 20, 30])
  assert.equal(groups.groups[0].name, '学习')
  assert.equal(groups.groups[0].memberCount, 2)

  const membership = await h.transport.getUserRelationGroups({ fid: 3001 })
  assert.equal(membership.ok, true)
  assert.deepEqual(membership.memberships, [10, 20])
  assert.equal(membership.specialFollow, true)

  const members = await h.transport.getRelationTagMembers({ tagId: 10 })
  assert.equal(members.ok, true)
  assert.deepEqual(members.memberIds, [3001, 3002])
  assert.equal(members.complete, true)

  const list = await h.transport.listWatchLater()
  assert.equal(list.ok, true)
  assert.equal(list.count, 1)
  assert.equal(list.complete, true)
  assert.deepEqual(list.items[0], { aid: 111, bvid: BVID_A, progress: 12, addAt: 1700000000 })

  const present = await h.transport.lookupWatchLater({ bvid: BVID_A })
  assert.equal(present.ok, true)
  assert.equal(present.present, true)
  const absent = await h.transport.lookupWatchLater({ aid: 222 })
  assert.equal(absent.ok, true)
  assert.equal(absent.present, false)

  const resolved = await h.transport.resolveVideo({ bvid: BVID_A })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.aid, 111)
  const mismatch = await h.transport.resolveVideo({ bvid: BVID_A, aid: 222 })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, 'VIDEO_ID_MISMATCH')
})

test('read helpers validate ids and return auth failures without touching the network', async () => {
  const h = makeHarness(null)
  for (const [name, arg] of [
    ['relationStatus', { mid: 0 }],
    ['getUserRelationGroups', { fid: 'x' }],
    ['getRelationTagMembers', { tagId: -1 }],
    ['lookupWatchLater', {}],
    ['resolveVideo', {}],
  ]) {
    const r = await h.transport[name](arg)
    assert.equal(r.ok, false, name)
    assert.equal(r.requestSent, false, name)
  }
  assert.equal(h.calls.length, 0)

  const anon = makeHarness(null)
  const authed = await anon.transport.relationStatus({ mid: 2002 })
  assert.equal(authed.ok, false)
  assert.equal(authed.code, 'AUTH_REQUIRED')
  assert.equal(anon.calls.length, 0)
})

test('group member and toview readers paginate without duplicating rows', async () => {
  const h = makeHarness()
  h.state.members[10] = Array.from({ length: 45 }, (_, index) => ({ mid: 4000 + index, uname: `成员${index}` }))
  const members = await h.transport.getRelationTagMembers(10)
  assert.equal(members.ok, true)
  assert.equal(members.complete, true)
  assert.equal(members.memberIds.length, 45)
  assert.equal(new Set(members.memberIds).size, 45)
  assert.equal(h.calls.filter((row) => row.pathname === PATH.relationTag).length, 3)

  const more = makeHarness()
  more.state.toview = Array.from({ length: 45 }, (_, index) => ({
    aid: 5000 + index,
    bvid: BVID_A,
    progress: index,
    add_at: 1700000000 + index,
  }))
  const list = await more.transport.listWatchLater()
  assert.equal(list.ok, true)
  assert.equal(list.complete, true)
  assert.equal(list.count, 45)
  assert.equal(list.items.length, 45)
  assert.equal(new Set(list.items.map((row) => row.aid)).size, 45)
  assert.equal(more.calls.filter((row) => row.pathname === PATH.toviewList).length, 3)
})

// ---------------------------------------------------------------------------
// Cross-action failure semantics
// ---------------------------------------------------------------------------

const FAILURE_CASES = [
  { action: 'follow', object: { mid: 2001 }, write: 'relationModify', reads: ['relation'] },
  { action: 'unfollow', object: { mid: 2002 }, write: 'relationModify', reads: ['relation'] },
  { action: 'group-create', object: { name: '失败演练组' }, write: 'relationTagCreate', reads: ['relationTags'] },
  { action: 'group-rename', object: { tagId: 10, newName: '失败改名' }, write: 'relationTagUpdate', reads: ['relationTags'] },
  { action: 'group-delete', object: { tagId: 30 }, write: 'relationTagDelete', reads: ['relationTags'] },
  { action: 'group-move', object: { fid: 3001, fromTagId: 10, toTagId: 30 }, write: 'relationMoveUsers', reads: ['relationTagUser'] },
  { action: 'toview-add', object: { bvid: BVID_B }, write: 'toviewAdd', reads: ['toviewList'] },
  { action: 'toview-remove', object: { bvid: BVID_A }, write: 'toviewDelete', reads: ['toviewList'] },
]

test('every action turns a write timeout into unknown with one POST and no read-back attempt', async () => {
  for (const item of FAILURE_CASES) {
    const h = makeHarness()
    h.server.intercept = (ctx) => {
      if (ctx.method === 'POST' && ctx.pathname === PATH[item.write]) return timeoutError()
    }
    const result = await h.transport.write({ action: item.action, object: item.object })
    assert.equal(result.ok, false, item.action)
    assert.equal(result.outcome, 'unknown', item.action)
    assert.equal(result.code, 'TIMEOUT', item.action)
    assert.equal(result.requestSent, true, item.action)
    assert.equal(writeCalls(h.calls, item.write).length, 1, item.action)
    const afterPost = h.calls.slice(h.calls.findIndex((row) => row.method === 'POST') + 1)
    assert.equal(afterPost.length, 0, `${item.action} must not read back after timeout`)
    assertNoSecrets(result, item.action)
  }
})

test('every action surfaces an HTTP 412 as rateLimited/rejected, sends once, and never verifies', async () => {
  for (const item of FAILURE_CASES) {
    const h = makeHarness()
    h.server.intercept = (ctx) => {
      if (ctx.method === 'POST' && ctx.pathname === PATH[item.write]) return jsonResponse(412, {})
    }
    const result = await h.transport.write({ action: item.action, object: item.object })
    assert.equal(result.ok, false, item.action)
    assert.equal(result.rateLimited, true, item.action)
    assert.equal(result.code, 'HTTP_412', item.action)
    assert.equal(result.outcome, 'rejected', item.action)
    assert.equal(result.requestSent, true, item.action)
    assert.equal(writeCalls(h.calls, item.write).length, 1, item.action)
    const afterPost = h.calls.slice(h.calls.findIndex((row) => row.method === 'POST') + 1)
    assert.equal(afterPost.length, 0, `${item.action} must not read back after 412`)
  }
})

test('every action reports an unreadable post-write read-back as unconfirmed, not success', async () => {
  for (const item of FAILURE_CASES) {
    const h = makeHarness()
    let posted = false
    h.server.intercept = (ctx) => {
      if (ctx.method === 'POST' && ctx.pathname === PATH[item.write]) {
        posted = true
        return undefined
      }
      if (posted && ctx.method === 'GET' && item.reads.some((key) => PATH[key] === ctx.pathname)) {
        throw new Error('fake verification read failure')
      }
    }
    const result = await h.transport.write({ action: item.action, object: item.object })
    assert.equal(result.ok, false, item.action)
    assert.equal(result.outcome, 'unconfirmed', item.action)
    assert.equal(result.code, 'VERIFY_FAILED', item.action)
    assert.equal(result.requestSent, true, item.action)
    assert.equal(writeCalls(h.calls, item.write).length, 1, item.action)
    assertNoSecrets(result, item.action)
  }
})

test('watch-later preflight refuses to treat an incomplete list as absence', async () => {
  for (const action of ['toview-add', 'toview-remove']) {
    const h = makeHarness()
    h.server.intercept = (ctx) => {
      if (ctx.pathname === PATH.toviewList) {
        return jsonResponse(200, { code: 0, data: { count: 25, list: [] } })
      }
    }
    const result = await h.transport.write({ action, object: { bvid: BVID_B } })
    assert.equal(result.ok, false, action)
    assert.equal(result.code, 'TOVIEW_LIST_INCOMPLETE', action)
    assert.equal(result.requestSent, false, action)
    assert.equal(result.outcome, 'rejected', action)
    assert.equal(writeCalls(h.calls, 'toviewAdd').length + writeCalls(h.calls, 'toviewDelete').length, 0)
  }

  // Count stale-low: full pages continue until API exhaustion instead of
  // stopping at the first page because items.length >= count.
  const low = makeHarness()
  low.state.toview = Array.from({ length: 25 }, (_, index) => ({
    aid: 6000 + index,
    bvid: BVID_A,
    progress: 0,
    add_at: 1700000000 + index,
  }))
  low.server.intercept = (ctx) => {
    if (ctx.pathname === PATH.toviewList) {
      const pn = Number(ctx.query.pn)
      const rows = low.state.toview.slice((pn - 1) * 20, pn * 20)
      return jsonResponse(200, { code: 0, data: { count: 1, list: rows } })
    }
  }
  const list = await low.transport.listWatchLater()
  assert.equal(list.ok, true)
  assert.equal(list.count, 25)
  assert.equal(list.complete, true)
})
