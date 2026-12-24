/**
 * dsh-zhiku real Bilibili writes beyond favourite folders.
 *
 * This module owns input validation, read helpers and the write orchestration
 * for follow/unfollow, relation groups and watch-later. It performs no network
 * I/O by itself: createBilibiliTransport injects its cookie-aware request/read
 * functions. No cookie, CSRF value or request header is ever returned or put in
 * a snapshot.
 *
 * The upstream API has no idempotency key. Every write is attempted at most
 * once. Definite business rejections are reported as rejected; transport
 * failures after sending are unknown; a code-0 write whose authoritative
 * read-back fails or disagrees is unconfirmed. Already-satisfied targets are
 * reported as already-applied without sending a write.
 */

import { assertCredentialFree } from './contracts.js'

export const BILI_API_BASE = 'https://api.bilibili.com'

export const BILI_WRITE_ENDPOINTS = Object.freeze({
  relation: `${BILI_API_BASE}/x/relation`,
  relationModify: `${BILI_API_BASE}/x/relation/modify`,
  relationTags: `${BILI_API_BASE}/x/relation/tags`,
  relationTag: `${BILI_API_BASE}/x/relation/tag`,
  relationTagUser: `${BILI_API_BASE}/x/relation/tag/user`,
  relationTagCreate: `${BILI_API_BASE}/x/relation/tag/create`,
  relationTagUpdate: `${BILI_API_BASE}/x/relation/tag/update`,
  relationTagDelete: `${BILI_API_BASE}/x/relation/tag/del`,
  relationMoveUsers: `${BILI_API_BASE}/x/relation/tags/moveUsers`,
  videoView: `${BILI_API_BASE}/x/web-interface/view`,
  toviewList: `${BILI_API_BASE}/x/v2/history/toview/web`,
  toviewAdd: `${BILI_API_BASE}/x/v2/history/toview/add`,
  toviewDelete: `${BILI_API_BASE}/x/v2/history/toview/del`,
})

/** The eight non-favourite actions carried by the account transport. */
export const BILI_RELATION_WRITE_ACTIONS = Object.freeze([
  'follow',
  'unfollow',
  'group-create',
  'group-rename',
  'group-delete',
  'group-move',
  'toview-add',
  'toview-remove',
])

const RELATION_ACTIONS = new Set(['follow', 'unfollow'])
const POSITIVE_DIGITS_RE = /^[1-9]\d{0,15}$/
const BVID_RE = /^BV[0-9A-Za-z]{10}$/
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/

const TOVIEW_PAGE_SIZE = 20
const MAX_TOVIEW_PAGES = 100
const MEMBER_PAGE_SIZE = 20
const MAX_MEMBER_PAGES = 100
const MAX_MESSAGE_LENGTH = 300

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const SECRET_KEY_RE = /(csrf|sessdata|bili_jct|buvid|cookie|authorization|password|passwd|secret|token|credential|api[_-]?key|access[_-]?key)/i

/** The shared guard covers most credential names; CSRF is an additional key
 *  that must never be accepted in a write object. */
function hasCredentialKey(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some((entry) => hasCredentialKey(entry, seen))
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) return true
    if (hasCredentialKey(child, seen)) return true
  }
  return false
}

const numberOrNull = (value) => {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * Strict positive account id: a safe positive integer number, or a canonical
 * decimal string of at most 16 digits that converts to a safe positive integer.
 * Booleans, floats, zero, negatives, signs, spaces and junk return null.
 * @param {unknown} value
 * @returns {number|null}
 */
export function normalizePositiveId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (!POSITIVE_DIGITS_RE.test(text)) return null
    const number = Number(text)
    return Number.isSafeInteger(number) && number > 0 ? number : null
  }
  return null
}

/**
 * Relation-group name: trim outer whitespace, then 1-16 Unicode code points,
 * no C0/C1 control characters. The trimmed value is what is sent; nothing is
 * silently shortened or rewritten.
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeGroupName(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || CONTROL_RE.test(text)) return null
  const length = [...text].length
  if (length < 1 || length > 16) return null
  return text
}

/** Canonical BVID (trim outer whitespace only), or null. */
export function normalizeBvid(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return BVID_RE.test(text) ? text : null
}

const validationError = (code, message, field) => ({
  ok: false,
  code,
  message,
  ...(field ? { field } : {}),
  requestSent: false,
  outcome: 'rejected',
})

/**
 * Validate and normalise the object for one of the eight new write actions.
 * Unknown non-credential properties are ignored; credential-shaped keys or
 * values anywhere in the input are refused before any processing.
 *
 * @param {string} action
 * @param {unknown} object
 * @returns {{ok: true, object: object} | {ok: false, code: string, message: string, field?: string, requestSent: false, outcome: 'rejected'}}
 */
export function validateBiliWriteObject(action, object) {
  if (!BILI_RELATION_WRITE_ACTIONS.includes(action)) {
    return validationError('ACTION_NOT_ALLOWED', '不支持的账号写动作')
  }
  if (!isPlainObject(object)) {
    return validationError('OBJECT_REQUIRED', '需要提供写动作对象')
  }
  const clean = assertCredentialFree(object, 'object')
  if (!clean.ok || hasCredentialKey(object)) {
    return validationError('CREDENTIAL_IN_PAYLOAD', '写对象不得包含凭据或凭据字段')
  }

  if (RELATION_ACTIONS.has(action)) {
    const mid = normalizePositiveId(object.mid)
    if (mid === null) return validationError('INVALID_MID', 'mid 必须是正整数', 'mid')
    return { ok: true, object: { mid } }
  }

  if (action === 'group-create') {
    const name = normalizeGroupName(object.name)
    if (name === null) {
      return validationError('INVALID_GROUP_NAME', '分组名称去首尾空白后须为 1–16 个 Unicode 字符，且不能含控制字符', 'name')
    }
    return { ok: true, object: { name } }
  }

  if (action === 'group-rename') {
    const tagId = normalizePositiveId(object.tagId)
    if (tagId === null) return validationError('INVALID_TAG_ID', 'tagId 必须是正整数', 'tagId')
    const newName = normalizeGroupName(object.newName)
    if (newName === null) {
      return validationError('INVALID_GROUP_NAME', '新名称去首尾空白后须为 1–16 个 Unicode 字符，且不能含控制字符', 'newName')
    }
    return { ok: true, object: { tagId, newName } }
  }

  if (action === 'group-delete') {
    const tagId = normalizePositiveId(object.tagId)
    if (tagId === null) return validationError('INVALID_TAG_ID', 'tagId 必须是正整数', 'tagId')
    return { ok: true, object: { tagId } }
  }

  if (action === 'group-move') {
    const fid = normalizePositiveId(object.fid)
    if (fid === null) return validationError('INVALID_FID', 'fid 必须是正整数', 'fid')
    const fromTagId = normalizePositiveId(object.fromTagId)
    if (fromTagId === null) return validationError('INVALID_TAG_ID', 'fromTagId 必须是正整数', 'fromTagId')
    const toTagId = normalizePositiveId(object.toTagId)
    if (toTagId === null) return validationError('INVALID_TAG_ID', 'toTagId 必须是正整数', 'toTagId')
    if (fromTagId === toTagId) {
      return validationError('INVALID_GROUP_MOVE', '移出分组和移入分组不能相同', 'toTagId')
    }
    return { ok: true, object: { fid, fromTagId, toTagId } }
  }

  if (action === 'toview-add') {
    const bvid = normalizeBvid(object.bvid)
    if (bvid === null) return validationError('INVALID_BVID', 'bvid 格式不正确', 'bvid')
    return { ok: true, object: { bvid } }
  }

  if (action === 'toview-remove') {
    const hasBvid = object.bvid !== undefined && object.bvid !== null
    const hasAid = object.aid !== undefined && object.aid !== null
    if (!hasBvid && !hasAid) return validationError('INVALID_BVID', '需要提供 bvid 或数字 aid', 'bvid')
    const normalized = {}
    if (hasBvid) {
      const bvid = normalizeBvid(object.bvid)
      if (bvid === null) return validationError('INVALID_BVID', 'bvid 格式不正确', 'bvid')
      normalized.bvid = bvid
    }
    if (hasAid) {
      const aid = normalizePositiveId(object.aid)
      if (aid === null) return validationError('INVALID_AID', 'aid 必须是正整数', 'aid')
      normalized.aid = aid
    }
    return { ok: true, object: normalized }
  }

  return validationError('ACTION_NOT_ALLOWED', '不支持的账号写动作')
}

const textOfTitle = (value) => {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.slice(0, 120)
}

/**
 * Build validators and handlers around the transport's private cookie-aware
 * primitives. Exported mainly for tests and for bili-account.js integration.
 */
export function createBiliWriteActions(io = {}) {
  const call = io.request
  const readJson = io.readJson
  const loadCookie = io.loadCookie
  const redact = (text, secrets) => {
    let out = String(text ?? '')
    if (typeof io.redactSecrets === 'function') out = String(io.redactSecrets(out, secrets))
    return out.slice(0, MAX_MESSAGE_LENGTH)
  }
  const upstreamOf = (raw) => {
    const value = raw?.apiCode ?? raw?.upstreamCode
    return Number.isFinite(Number(value)) ? Number(value) : null
  }

  function sessionFor(action) {
    let cookie
    try {
      cookie = loadCookie()
    } catch {
      cookie = { ok: false, code: 'AUTH_REQUIRED', message: '读取 cookie 失败' }
    }
    if (!cookie?.ok) {
      return {
        failure: {
          ok: false,
          action,
          code: 'AUTH_REQUIRED',
          outcome: 'rejected',
          requestSent: false,
          stage: 'auth',
          message: '未登录或缺少 SESSDATA，未发起请求',
        },
      }
    }
    if (!cookie.csrf) {
      return {
        failure: {
          ok: false,
          action,
          code: 'CSRF_MISSING',
          outcome: 'rejected',
          requestSent: false,
          stage: 'auth',
          message: 'cookie 缺少 bili_jct，已拒绝账号写入',
        },
      }
    }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(
      (value) => typeof value === 'string' && value.length > 0,
    )
    return { cookie, secrets }
  }

  /** Read failure before any write was sent. requestSent describes the write. */
  function readFailure(action, raw, extra = {}) {
    const code = typeof raw?.code === 'string' && raw.code ? raw.code : 'PREFLIGHT_FAILED'
    const httpStatus = numberOrNull(raw?.httpStatus ?? raw?.status)
    const rateLimited =
      code === 'HTTP_412' || code === 'HTTP_429' || httpStatus === 412 || httpStatus === 429
    return {
      ok: false,
      action,
      code,
      ...(rateLimited ? { rateLimited: true } : {}),
      upstreamCode: upstreamOf(raw),
      outcome: 'rejected',
      requestSent: false,
      stage: extra.stage ?? 'preflight',
      message: redact(raw?.message || '读取 B 站状态失败，未发起写入', extra.secrets),
      ...(extra.before !== undefined ? { before: extra.before } : {}),
      ...(extra.afterExpected !== undefined ? { afterExpected: extra.afterExpected } : {}),
      ...(extra.extra ?? {}),
    }
  }

  function readOnlyFailure(raw) {
    const code = typeof raw?.code === 'string' && raw.code ? raw.code : 'READ_FAILED'
    const httpStatus = numberOrNull(raw?.httpStatus ?? raw?.status)
    const rateLimited =
      code === 'HTTP_412' || code === 'HTTP_429' || httpStatus === 412 || httpStatus === 429
    return {
      ok: false,
      code,
      ...(rateLimited ? { rateLimited: true } : {}),
      upstreamCode: upstreamOf(raw),
      requestSent: false,
      message: redact(raw?.message || '读取 B 站数据失败', []),
    }
  }

  function parseFailure(action, code, message, extra = {}) {
    return {
      ok: false,
      action,
      code,
      outcome: extra.outcome ?? 'rejected',
      requestSent: extra.requestSent === true,
      stage: extra.stage ?? 'preflight',
      message,
      ...(extra.rateLimited ? { rateLimited: true } : {}),
      ...(extra.upstreamCode !== undefined ? { upstreamCode: extra.upstreamCode } : {}),
      ...(extra.before !== undefined ? { before: extra.before } : {}),
      ...(extra.afterExpected !== undefined ? { afterExpected: extra.afterExpected } : {}),
      ...(extra.afterActual !== undefined ? { afterActual: extra.afterActual } : {}),
      ...(extra.fields ?? {}),
    }
  }

  async function read(url, cookie, query, secrets) {
    try {
      return await readJson(url, cookie, query, secrets)
    } catch {
      return { ok: false, code: 'NETWORK_ERROR', message: '读取请求失败' }
    }
  }

  function relationSnapshot(mid, data) {
    const attribute = Number(data?.attribute)
    if (!Number.isFinite(attribute)) return null
    return {
      mid,
      attribute,
      following: (attribute & 2) === 2,
      followedByTarget: (attribute & 4) === 4,
      mutual: (attribute & 6) === 6,
      special: (attribute & 1) === 1,
      blocked: (attribute & 128) === 128,
    }
  }

  async function getRelationState(action, cookie, secrets, mid) {
    const res = await read(BILI_WRITE_ENDPOINTS.relation, cookie, { fid: mid }, secrets)
    if (!res.ok) return { ok: false, failure: readFailure(action, res, { secrets }) }
    const data = res.data?.data
    const snapshot = isPlainObject(data) ? relationSnapshot(mid, data) : null
    if (!snapshot) {
      return {
        ok: false,
        failure: parseFailure(action, 'RELATION_PARSE_ERROR', 'B 站关系状态无法识别，未发起写入', { stage: 'preflight' }),
      }
    }
    return { ok: true, snapshot }
  }

  function parseGroupRows(payload) {
    const data = payload?.data
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.tags)
        ? data.tags
        : Array.isArray(data?.list)
          ? data.list
          : null
    if (!rows) return null
    const groups = []
    const seen = new Set()
    for (const row of rows) {
      if (!isPlainObject(row)) continue
      const tagId = normalizePositiveId(row.tagid ?? row.tagId ?? row.id)
      if (tagId === null || seen.has(tagId)) continue
      seen.add(tagId)
      const rawName = row.name ?? row.tag ?? ''
      const name = typeof rawName === 'string' ? rawName.trim().slice(0, 60) : ''
      const rawCount = row.count ?? row.member_count
      const memberCount = Number.isFinite(Number(rawCount)) && Number(rawCount) >= 0 ? Number(rawCount) : 0
      groups.push({ tagId, name, memberCount })
    }
    return groups
  }

  async function getGroups(action, cookie, secrets) {
    const res = await read(BILI_WRITE_ENDPOINTS.relationTags, cookie, undefined, secrets)
    if (!res.ok) return { ok: false, failure: readFailure(action, res, { secrets }) }
    const groups = parseGroupRows(res.data)
    if (groups === null) {
      return {
        ok: false,
        failure: parseFailure(action, 'GROUP_LIST_PARSE_ERROR', 'B 站分组列表无法识别，未发起写入', { stage: 'preflight' }),
      }
    }
    return { ok: true, groups }
  }

  async function listRelationGroups(input) {
    const cookie = loadCookie()
    if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }) }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
    const result = await getGroups('listRelationGroups', cookie, secrets)
    if (!result.ok) return readOnlyFailure(result.failure)
    return { ok: true, action: 'relation_groups', groups: result.groups, requestSent: true, retried: false }
  }

  function parseUserGroups(payload) {
    const data = payload?.data
    const groups = []
    const seen = new Set()
    const push = (rawId, rawName) => {
      const raw = typeof rawId === 'string' ? rawId.trim() : rawId
      const tagId = normalizePositiveId(raw)
      if (tagId === null || seen.has(tagId)) return
      seen.add(tagId)
      const name = typeof rawName === 'string' ? rawName.trim().slice(0, 60) : ''
      groups.push({ tagId, name })
    }
    if (data === null || data === undefined) return { groups, specialFollow: false }
    if (Array.isArray(data)) {
      for (const row of data) {
        if (isPlainObject(row)) push(row.tagid ?? row.tagId ?? row.id, row.name ?? row.tag)
      }
      return { groups, specialFollow: false }
    }
    if (!isPlainObject(data)) return null
    let specialFollow = false
    for (const [key, value] of Object.entries(data)) {
      if (key === '-10') {
        specialFollow = true
        continue
      }
      const name = isPlainObject(value) ? value.name ?? value.tag : value
      push(key, name)
    }
    return { groups, specialFollow }
  }

  async function getUserGroups(action, cookie, secrets, fid) {
    const res = await read(BILI_WRITE_ENDPOINTS.relationTagUser, cookie, { fid }, secrets)
    if (!res.ok) return { ok: false, failure: readFailure(action, res, { secrets }) }
    const parsed = parseUserGroups(res.data)
    if (parsed === null) {
      return {
        ok: false,
        failure: parseFailure(action, 'GROUP_MEMBERSHIP_PARSE_ERROR', 'B 站用户分组归属无法识别，未发起写入', { stage: 'preflight' }),
      }
    }
    parsed.groups.sort((a, b) => a.tagId - b.tagId)
    return { ok: true, ...parsed }
  }

  async function getUserRelationGroups(input) {
    const fid = normalizePositiveId(
      typeof input === 'number' || typeof input === 'string' ? input : input?.fid ?? input?.mid,
    )
    if (fid === null) return { ...validationError('INVALID_FID', 'fid 必须是正整数', 'fid'), action: 'getUserRelationGroups' }
    const cookie = loadCookie()
    if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }), action: 'getUserRelationGroups', fid }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
    const result = await getUserGroups('getUserRelationGroups', cookie, secrets, fid)
    if (!result.ok) return { ...readOnlyFailure(result.failure), fid }
    return {
      ok: true,
      action: 'relation_user_groups',
      fid,
      groups: result.groups,
      memberships: result.groups.map((row) => row.tagId),
      specialFollow: result.specialFollow,
      requestSent: true,
      retried: false,
    }
  }

  async function fetchMembers(action, cookie, secrets, tagId) {
    const members = []
    const seen = new Set()
    let page = 1
    let complete = false
    let truncated = true
    while (page <= MAX_MEMBER_PAGES) {
      const res = await read(
        BILI_WRITE_ENDPOINTS.relationTag,
        cookie,
        { tagid: tagId, pn: page, ps: MEMBER_PAGE_SIZE, ...(cookie.mid ? { mid: cookie.mid } : {}) },
        secrets,
      )
      if (!res.ok) return { ok: false, failure: readFailure(action, res, { secrets }), members }
      const data = res.data?.data
      const rows = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : null
      if (rows === null) {
        return {
          ok: false,
          failure: parseFailure(action, 'GROUP_MEMBERS_PARSE_ERROR', 'B 站分组成员列表无法识别，未发起写入', { stage: 'preflight' }),
          members,
        }
      }
      for (const row of rows) {
        if (!isPlainObject(row)) continue
        const mid = normalizePositiveId(row.mid ?? row.fid ?? row.id)
        if (mid === null || seen.has(mid)) continue
        seen.add(mid)
        members.push({ mid, uname: typeof row.uname === 'string' ? row.uname.trim().slice(0, 80) : '' })
      }
      if (rows.length === 0) {
        complete = true
        truncated = false
        break
      }
      if (rows.length < MEMBER_PAGE_SIZE) {
        complete = true
        truncated = false
        break
      }
      if (members.length >= 5000) break
      page += 1
    }
    return { ok: true, members, complete, truncated: !complete }
  }

  async function getRelationTagMembers(input) {
    const tagId = normalizePositiveId(
      typeof input === 'number' || typeof input === 'string' ? input : input?.tagId,
    )
    if (tagId === null) return { ...validationError('INVALID_TAG_ID', 'tagId 必须是正整数', 'tagId'), action: 'getRelationTagMembers' }
    const cookie = loadCookie()
    if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }), action: 'getRelationTagMembers', tagId }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
    const result = await fetchMembers('getRelationTagMembers', cookie, secrets, tagId)
    if (!result.ok) return { ...readOnlyFailure(result.failure), tagId }
    return {
      ok: true,
      action: 'relation_tag_members',
      tagId,
      members: result.members,
      memberIds: result.members.map((row) => row.mid),
      complete: result.complete,
      truncated: result.truncated,
      requestSent: true,
      retried: false,
    }
  }

  function toviewItem(row) {
    if (!isPlainObject(row)) return null
    const aid = normalizePositiveId(row.aid ?? row.id)
    if (aid === null) return null
    const bvid = normalizeBvid(row.bvid)
    const rawProgress = Number(row.progress)
    const rawAddAt = Number(row.add_at ?? row.addAt)
    return {
      aid,
      ...(bvid ? { bvid } : {}),
      progress: Number.isFinite(rawProgress) && rawProgress >= 0 ? Math.floor(rawProgress) : 0,
      addAt: Number.isFinite(rawAddAt) && rawAddAt >= 0 ? Math.floor(rawAddAt) : null,
    }
  }

  async function scanWatchLater(action, cookie, secrets) {
    const items = []
    const seen = new Set()
    let page = 1
    let total = null
    let truncated = true
    let complete = false
    while (page <= MAX_TOVIEW_PAGES) {
      const res = await read(
        BILI_WRITE_ENDPOINTS.toviewList,
        cookie,
        { pn: page, ps: TOVIEW_PAGE_SIZE },
        secrets,
      )
      if (!res.ok) return { ok: false, failure: readFailure(action, res, { secrets }), items, complete: false }
      const data = res.data?.data
      if (!isPlainObject(data) || !Array.isArray(data.list)) {
          return {
          ok: false,
          failure: parseFailure(action, 'TOVIEW_LIST_PARSE_ERROR', 'B 站稍后再看列表无法识别，未发起写入', { stage: 'preflight' }),
          items,
          complete: false,
        }
      }
      if (total === null && Number.isFinite(Number(data.count))) total = Math.max(0, Math.floor(Number(data.count)))
      const rows = data.list
      let added = 0
      for (const row of rows) {
        const item = toviewItem(row)
        if (!item) continue
        const key = String(item.aid)
        if (seen.has(key)) continue
        seen.add(key)
        items.push(item)
        added += 1
      }
      // Only an exhausted API enumeration proves absence. A count that is
      // stale-low must not stop pagination early; a count that is stale-high
      // must leave the scan incomplete rather than certify "not present".
      if (rows.length === 0 || data.has_more === false || data.has_more === 0) {
        complete = total === null || items.length >= total
        truncated = !complete
        break
      }
      if (rows.length < TOVIEW_PAGE_SIZE) {
        if (total !== null && items.length < total && added > 0) {
          page += 1
          continue
        }
        complete = total === null || items.length >= total
        truncated = !complete
        break
      }
      if (added === 0) {
        // A page we already saw: the sequence cannot reach an authoritative end.
        break
      }
      page += 1
    }
    return {
      ok: true,
      items,
      total: total === null ? items.length : total,
      complete,
      truncated: !complete,
    }
  }

  async function listWatchLater(input) {
    const cookie = loadCookie()
    if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }), action: 'toview_list' }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
    const result = await scanWatchLater('listWatchLater', cookie, secrets)
    if (!result.ok) return { ...readOnlyFailure(result.failure), action: 'toview_list' }
    return {
      ok: true,
      action: 'toview_list',
      items: result.items,
      count: result.items.length,
      total: result.total,
      complete: result.complete,
      truncated: result.truncated,
      requestSent: true,
      retried: false,
    }
  }

  function matchesWatchItem(item, bvid, aid) {
    if (aid !== null && item.aid !== aid) return false
    if (bvid !== null && item.bvid !== bvid) return false
    return true
  }

  async function lookupWatchLater(input = {}) {
    const bvid = input?.bvid !== undefined && input?.bvid !== null ? normalizeBvid(input.bvid) : null
    const aid = input?.aid !== undefined && input?.aid !== null ? normalizePositiveId(input.aid) : null
    if (bvid === null && aid === null) {
      return { ...validationError('INVALID_BVID', '需要提供 bvid 或数字 aid', 'bvid'), action: 'lookupWatchLater' }
    }
    if (input?.bvid !== undefined && input?.bvid !== null && bvid === null) {
      return { ...validationError('INVALID_BVID', 'bvid 格式不正确', 'bvid'), action: 'lookupWatchLater' }
    }
    if (input?.aid !== undefined && input?.aid !== null && aid === null) {
      return { ...validationError('INVALID_AID', 'aid 必须是正整数', 'aid'), action: 'lookupWatchLater' }
    }
    const cookie = loadCookie()
    if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }), action: 'lookupWatchLater' }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
    const scan = await scanWatchLater('lookupWatchLater', cookie, secrets)
    if (!scan.ok) return readOnlyFailure(scan.failure)
    const item = scan.items.find((row) => matchesWatchItem(row, bvid, aid)) || null
    if (!item && !scan.complete) {
      return {
        ok: false,
        code: 'TOVIEW_LIST_INCOMPLETE',
        message: '稍后再看列表未能完整读取，无法确认该视频是否在列表中',
        requestSent: false,
      }
    }
    return {
      ok: true,
      action: 'lookupWatchLater',
      present: item !== null,
      item,
      complete: scan.complete,
      requestSent: true,
      retried: false,
    }
  }

  async function resolveVideo(input = {}) {
    const hasBvid = input?.bvid !== undefined && input?.bvid !== null
    const hasAid = input?.aid !== undefined && input?.aid !== null
    const bvid = hasBvid ? normalizeBvid(input.bvid) : null
    const aid = hasAid ? normalizePositiveId(input.aid) : null
    if (hasBvid && bvid === null) {
      return { ...validationError('INVALID_BVID', 'bvid 格式不正确', 'bvid'), action: 'resolveVideo' }
    }
    if (hasAid && aid === null) {
      return { ...validationError('INVALID_AID', 'aid 必须是正整数', 'aid'), action: 'resolveVideo' }
    }
    if (!hasBvid && !hasAid) {
      return { ...validationError('INVALID_BVID', '需要提供 bvid 或数字 aid', 'bvid'), action: 'resolveVideo' }
    }
    if (!hasBvid) return { ok: true, action: 'resolveVideo', aid, requestSent: false }
    const cookie = loadCookie()
    if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }), action: 'resolveVideo' }
    const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
    const res = await read(BILI_WRITE_ENDPOINTS.videoView, cookie, { bvid }, secrets)
    if (!res.ok) return readOnlyFailure(res)
    const data = res.data?.data
    const resolvedAid = normalizePositiveId(data?.aid)
    const resolvedBvid = normalizeBvid(data?.bvid ?? bvid)
    if (resolvedAid === null || resolvedBvid !== bvid) {
      return {
        ok: false,
        code: 'VIDEO_META_INVALID',
        message: 'B 站没有返回可核对的视频标识',
        requestSent: true,
      }
    }
    if (aid !== null && aid !== resolvedAid) {
      return {
        ok: false,
        code: 'VIDEO_ID_MISMATCH',
        message: 'bvid 与 aid 指向的视频不一致',
        requestSent: true,
      }
    }
    return {
      ok: true,
      action: 'resolveVideo',
      bvid: resolvedBvid,
      aid: resolvedAid,
      requestSent: true,
      retried: false,
    }
  }

  /** Classify a raw transport write response before read-back. */
  function classifyWrite(action, raw, cookie, secrets, extra) {
    const base = {
      action,
      ...(extra.before !== undefined ? { before: extra.before } : {}),
      ...(extra.afterExpected !== undefined ? { afterExpected: extra.afterExpected } : {}),
      ...(extra.fields ?? {}),
    }
    if (!raw?.ok) {
      const code = typeof raw?.code === 'string' && raw.code ? raw.code : 'WRITE_FAILED'
      const httpStatus = numberOrNull(raw?.httpStatus ?? raw?.status)
      const rateLimited =
        code === 'HTTP_412' || code === 'HTTP_429' || httpStatus === 412 || httpStatus === 429
      const sent = raw?.requestSent === true
      let outcome = 'rejected'
      if (sent && (code === 'TIMEOUT' || code === 'NETWORK_ERROR' || code === 'BILI_PARSE_ERROR')) outcome = 'unknown'
      if (sent && code === 'HTTP_ERROR' && httpStatus !== null && httpStatus >= 500) outcome = 'unknown'
      if (sent && code === 'WRITE_ERROR') outcome = 'unknown'
      return {
        ...base,
        ok: false,
        code,
        outcome,
        requestSent: sent,
        stage: 'write',
        ...(rateLimited ? { rateLimited: true } : {}),
        ...(httpStatus !== null ? { status: httpStatus, httpStatus } : {}),
        upstreamCode: upstreamOf(raw),
        message: redact(raw?.message || (outcome === 'unknown' ? '写入结果未知；请先核对，不要盲重试' : 'B 站拒绝了写入'), secrets),
      }
    }
    const body = raw.data
    if (!isPlainObject(body)) {
      return {
        ...base,
        ok: false,
        code: 'BILI_PARSE_ERROR',
        outcome: 'unknown',
        requestSent: true,
        stage: 'write',
        message: '写入响应结构无法识别，结果未知；请先核对',
      }
    }
    const rate = typeof io.rateLimitOf === 'function' ? io.rateLimitOf(body) : null
    if (rate !== null && rate !== undefined) {
      const httpStatus = Number(rate) === 429 ? 429 : 412
      return {
        ...base,
        ok: false,
        code: httpStatus === 429 ? 'HTTP_429' : 'HTTP_412',
        rateLimited: true,
        upstreamCode: numberOrNull(body.code),
        outcome: 'rejected',
        requestSent: true,
        stage: 'write',
        httpStatus,
        status: httpStatus,
        message: 'B 站风控或限流，写入未被接受；请进入冷却后再试',
      }
    }
    const code = Number(body.code)
    if (!Number.isFinite(code)) {
      return {
        ...base,
        ok: false,
        code: 'BILI_PARSE_ERROR',
        outcome: 'unknown',
        requestSent: true,
        stage: 'write',
        upstreamCode: null,
        message: 'B 站写入响应缺少有效业务码，结果未知；请先核对',
      }
    }
    if (code !== 0) {
      let failure
      try {
        failure = typeof io.apiFailure === 'function' ? io.apiFailure(body, secrets) : null
      } catch {
        failure = null
      }
      return {
        ...base,
        ok: false,
        code: failure?.code || 'BILI_API_ERROR',
        upstreamCode: numberOrNull(body.code),
        outcome: 'rejected',
        requestSent: true,
        stage: 'write',
        ...(raw?.status !== undefined ? { status: raw.status } : {}),
        message: redact(failure?.message || body?.message || body?.msg || 'B 站业务拒绝', secrets),
      }
    }
    return { ok: true, body, status: raw?.status ?? null }
  }

  function verifyFailure(action, raw, secrets, extra) {
    const httpStatus = numberOrNull(raw?.httpStatus ?? raw?.status)
    const rateLimited =
      raw?.code === 'HTTP_412' || raw?.code === 'HTTP_429' || httpStatus === 412 || httpStatus === 429
    return {
      ok: false,
      action,
      code: 'VERIFY_FAILED',
      causeCode: typeof raw?.code === 'string' ? raw.code : 'READ_FAILED',
      outcome: 'unconfirmed',
      requestSent: true,
      stage: 'verify',
      ...(rateLimited ? { rateLimited: true } : {}),
      upstreamCode: upstreamOf(raw),
      message: redact('写入响应成功，但未能读取回执确认；结果未确认，请先核对再决定是否补偿', secrets),
      ...extra,
    }
  }

  function mismatch(action, secrets, extra) {
    return {
      ok: false,
      action,
      code: 'VERIFY_MISMATCH',
      outcome: 'unconfirmed',
      requestSent: true,
      stage: 'verify',
      message: redact('写入响应成功，但读回状态与预期不一致；结果未确认，请勿盲重试', secrets),
      ...extra,
    }
  }

  function success(action, extra) {
    return { ok: true, action, code: 'OK', outcome: 'succeeded', requestSent: true, ...extra }
  }

  function alreadyApplied(action, extra) {
    return {
      ok: true,
      action,
      code: 'ALREADY_APPLIED',
      outcome: 'already-applied',
      requestSent: false,
      ...extra,
    }
  }

  async function sendPost(url, cookie, form) {
    try {
      return await call({ url, method: 'POST', cookie, form: { ...form, csrf: cookie.csrf } })
    } catch {
      return { ok: false, code: 'NETWORK_ERROR', message: '写入请求异常，结果未知', requestSent: true }
    }
  }

  async function followOrUnfollow(action, object, cookie, secrets) {
    const mid = object.mid
    const found = await getRelationState(action, cookie, secrets, mid)
    if (!found.ok) return found.failure
    const before = found.snapshot
    if (action === 'follow') {
      if (before.following) {
        return alreadyApplied(action, {
          mid,
          before,
          afterExpected: { mid, following: true },
          afterActual: before,
          message: '已经关注该 UP 主，未发送请求',
        })
      }
      if (before.blocked) {
        return parseFailure(action, 'RELATION_BLOCKED', '当前关系包含拉黑状态，未发起关注', { before })
      }
      if (before.attribute !== 0) {
        return parseFailure(action, 'RELATION_STATE_UNSUPPORTED', '当前关系属性不是普通未关注状态，未发起关注', { before })
      }
    } else {
      if (!before.following) {
        return alreadyApplied(action, {
          mid,
          before,
          afterExpected: { mid, following: false },
          afterActual: before,
          message: '当前未关注该 UP 主，未发送取关请求',
        })
      }
      if (before.attribute !== 2 && before.attribute !== 6) {
        return parseFailure(action, 'RELATION_STATE_UNSUPPORTED', '当前关系属性不是普通关注或互粉状态，未发起取关', { before })
      }
    }
    const afterExpected = { mid, following: action === 'follow' }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.relationModify, cookie, {
      fid: String(mid),
      act: action === 'follow' ? '1' : '2',
      re_src: '11',
    })
    const classified = classifyWrite(action, raw, cookie, secrets, { before, afterExpected, fields: { mid } })
    if (!classified.ok) return classified
    const checked = await getRelationState(action, cookie, secrets, mid)
    if (!checked.ok) return verifyFailure(action, checked.failure, secrets, { mid, before, afterExpected })
    const afterActual = checked.snapshot
    if (afterActual.following !== afterExpected.following) {
      return mismatch(action, secrets, { mid, before, afterExpected, afterActual, status: classified.status })
    }
    return success(action, { mid, status: classified.status, before, afterExpected, afterActual })
  }

  async function groupCreate(action, object, cookie, secrets) {
    const name = object.name
    const listed = await getGroups(action, cookie, secrets)
    if (!listed.ok) return listed.failure
    const beforeGroups = listed.groups
    const before = { name, groups: beforeGroups }
    if (beforeGroups.some((group) => group.name === name)) {
      return parseFailure(action, 'GROUP_NAME_EXISTS', '已有同名分组，未创建', { before, fields: { name } })
    }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.relationTagCreate, cookie, { tag: name })
    const classified = classifyWrite(action, raw, cookie, secrets, { before, fields: { name } })
    if (!classified.ok) return classified
    const responseId = normalizePositiveId(classified.body?.data?.tagid)
    const checked = await getGroups(action, cookie, secrets)
    if (!checked.ok) {
      return verifyFailure(action, checked.failure, secrets, {
        name,
        ...(responseId !== null ? { tagId: responseId } : {}),
        before,
        afterExpected: { name },
      })
    }
    const beforeIds = new Set(beforeGroups.map((group) => group.tagId))
    let actual = null
    if (responseId !== null) {
      actual = checked.groups.find((group) => group.tagId === responseId) || null
      if (actual && beforeIds.has(actual.tagId)) actual = null
      if (actual && actual.name !== name) actual = null
    } else {
      const candidates = checked.groups.filter((group) => !beforeIds.has(group.tagId) && group.name === name)
      if (candidates.length === 1) actual = candidates[0]
      else if (candidates.length > 1) {
        return mismatch(action, secrets, { name, before, afterExpected: { name }, afterActual: { candidates } })
      }
    }
    if (!actual) {
      return mismatch(action, secrets, {
        name,
        ...(responseId !== null ? { tagId: responseId } : {}),
        before,
        afterExpected: { name },
        afterActual: { groups: checked.groups.filter((group) => !beforeIds.has(group.tagId)) },
        status: classified.status,
      })
    }
    const afterExpected = { tagId: actual.tagId, name }
    const afterActual = { tagId: actual.tagId, name: actual.name, memberCount: actual.memberCount }
    return success(action, {
      tagId: actual.tagId,
      groupId: actual.tagId,
      name,
      status: classified.status,
      before,
      afterExpected,
      afterActual,
    })
  }

  async function groupRename(action, object, cookie, secrets) {
    const { tagId, newName } = object
    const listed = await getGroups(action, cookie, secrets)
    if (!listed.ok) return listed.failure
    const target = listed.groups.find((group) => group.tagId === tagId)
    if (!target) {
      return parseFailure(action, 'GROUP_NOT_FOUND', '要改名的分组不存在或不是可操作的自建分组，未发起请求', { fields: { tagId } })
    }
    const before = { tagId, name: target.name }
    if (target.name === newName) {
      return alreadyApplied(action, {
        tagId,
        oldName: target.name,
        previousName: target.name,
        newName,
        before,
        afterExpected: { tagId, name: newName },
        afterActual: { tagId, name: target.name, memberCount: target.memberCount },
        message: '分组已经使用该名称，未发送请求',
      })
    }
    if (listed.groups.some((group) => group.tagId !== tagId && group.name === newName)) {
      return parseFailure(action, 'GROUP_NAME_EXISTS', '已有其他同名分组，未发起重命名', {
        before,
        fields: { tagId, oldName: target.name, newName },
      })
    }
    const afterExpected = { tagId, name: newName }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.relationTagUpdate, cookie, {
      tagid: String(tagId),
      name: newName,
    })
    const classified = classifyWrite(action, raw, cookie, secrets, {
      before,
      afterExpected,
      fields: { tagId, oldName: target.name, newName },
    })
    if (!classified.ok) return classified
    const checked = await getGroups(action, cookie, secrets)
    if (!checked.ok) {
      return verifyFailure(action, checked.failure, secrets, { tagId, before, afterExpected })
    }
    const actual = checked.groups.find((group) => group.tagId === tagId) || null
    const afterActual = actual ? { tagId: actual.tagId, name: actual.name, memberCount: actual.memberCount } : null
    if (!actual || actual.name !== newName) {
      return mismatch(action, secrets, { tagId, before, afterExpected, afterActual, status: classified.status })
    }
    return success(action, {
      tagId,
      oldName: target.name,
      previousName: target.name,
      newName,
      status: classified.status,
      before,
      afterExpected,
      afterActual,
    })
  }

  async function groupDelete(action, object, cookie, secrets) {
    const tagId = object.tagId
    const listed = await getGroups(action, cookie, secrets)
    if (!listed.ok) return listed.failure
    const target = listed.groups.find((group) => group.tagId === tagId)
    if (!target) {
      return alreadyApplied(action, {
        tagId,
        before: { tagId, group: null, members: [], memberIds: [] },
        afterExpected: { tagId, absent: true },
        afterActual: { tagId, exists: false },
        message: '分组已经不存在，未发送删除请求',
      })
    }
    let members = []
    if (target.memberCount > 0) {
      const fetched = await fetchMembers(action, cookie, secrets, tagId)
      if (!fetched.ok) return { ...fetched.failure, before: { tagId, group: target, members } }
      if (!fetched.complete) {
        return parseFailure(action, 'GROUP_MEMBERS_INCOMPLETE', '分组成员快照未能完整读取，为避免不可逆删除未发起请求', {
          before: { tagId, group: target, members: fetched.members },
        })
      }
      members = fetched.members
    }
    const before = {
      tagId,
      name: target.name,
      group: { tagId, name: target.name, memberCount: target.memberCount },
      memberCount: members.length > 0 ? members.length : target.memberCount,
      members,
      memberIds: members.map((row) => row.mid),
    }
    const afterExpected = { tagId, absent: true }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.relationTagDelete, cookie, { tagid: String(tagId) })
    const classified = classifyWrite(action, raw, cookie, secrets, { before, afterExpected, fields: { tagId, name: target.name } })
    if (!classified.ok) return classified
    const checked = await getGroups(action, cookie, secrets)
    if (!checked.ok) {
      return verifyFailure(action, checked.failure, secrets, { tagId, before, afterExpected })
    }
    if (checked.groups.some((group) => group.tagId === tagId)) {
      return mismatch(action, secrets, {
        tagId,
        before,
        afterExpected,
        afterActual: { tagId, exists: true },
        status: classified.status,
      })
    }
    return success(action, {
      tagId,
      name: target.name,
      status: classified.status,
      before,
      afterExpected,
      afterActual: { tagId, exists: false },
    })
  }

  async function groupMove(action, object, cookie, secrets) {
    const { fid, fromTagId, toTagId } = object
    const relation = await getRelationState(action, cookie, secrets, fid)
    if (!relation.ok) return relation.failure
    if (!relation.snapshot.following) {
      return parseFailure(action, 'NOT_FOLLOWING', '只能移动已关注的 UP 主；当前未关注，未发起请求', {
        before: { fid, relation: relation.snapshot },
        fields: { fid, fromTagId, toTagId },
      })
    }
    const member = await getUserGroups(action, cookie, secrets, fid)
    if (!member.ok) return member.failure
    const beforeTagIds = member.groups.map((group) => group.tagId).sort((a, b) => a - b)
    const afterTagIds = [...new Set([...beforeTagIds.filter((id) => id !== fromTagId), toTagId])].sort((a, b) => a - b)
    const before = { fid, tagIds: beforeTagIds, specialFollow: member.specialFollow }
    const afterExpected = { fid, tagIds: afterTagIds, specialFollow: member.specialFollow }
    if (beforeTagIds.length === afterTagIds.length && beforeTagIds.every((id, index) => id === afterTagIds[index])) {
      return alreadyApplied(action, {
        fid,
        fromTagId,
        toTagId,
        beforeTagIds,
        afterTagIds,
        before,
        afterExpected,
        afterActual: { fid, tagIds: beforeTagIds },
        message: '该 UP 主已仅在目标分组且不在移出分组，未发送请求',
      })
    }
    if (!beforeTagIds.includes(fromTagId)) {
      return parseFailure(action, 'NOT_IN_SOURCE_GROUP', '该 UP 主不在要移出的分组中，未发起请求', {
        before,
        afterExpected,
        fields: { fid, fromTagId, toTagId, beforeTagIds, afterTagIds },
      })
    }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.relationMoveUsers, cookie, {
      fids: String(fid),
      beforeTagids: beforeTagIds.join(','),
      afterTagids: afterTagIds.join(','),
    })
    const classified = classifyWrite(action, raw, cookie, secrets, {
      before,
      afterExpected,
      fields: { fid, fromTagId, toTagId, beforeTagIds, afterTagIds },
    })
    if (!classified.ok) return classified
    const checked = await getUserGroups(action, cookie, secrets, fid)
    if (!checked.ok) {
      return verifyFailure(action, checked.failure, secrets, { fid, fromTagId, toTagId, before, afterExpected })
    }
    const actualTagIds = checked.groups.map((group) => group.tagId).sort((a, b) => a - b)
    const afterActual = { fid, tagIds: actualTagIds }
    if (actualTagIds.length !== afterTagIds.length || actualTagIds.some((id, index) => id !== afterTagIds[index])) {
      return mismatch(action, secrets, {
        fid,
        fromTagId,
        toTagId,
        beforeTagIds,
        afterTagIds,
        before,
        afterExpected,
        afterActual,
        status: classified.status,
      })
    }
    return success(action, {
      fid,
      fromTagId,
      toTagId,
      beforeTagIds,
      afterTagIds,
      status: classified.status,
      before,
      afterExpected,
      afterActual,
    })
  }

  async function toviewAdd(action, object, cookie, secrets) {
    const bvid = object.bvid
    const resolved = await resolveVideo({ bvid })
    if (!resolved.ok) {
      return readFailure(action, { ...resolved, code: resolved.requestSent ? 'VIDEO_META_FAILED' : resolved.code }, { secrets })
    }
    const aid = resolved.aid
    const scanned = await scanWatchLater(action, cookie, secrets)
    if (!scanned.ok) return scanned.failure
    const before = { bvid, aid, present: false }
    if (!scanned.complete) {
      return parseFailure(action, 'TOVIEW_LIST_INCOMPLETE', '稍后再看列表未能完整读取，无法确认目标状态，未发起添加', { before })
    }
    const existing = scanned.items.find((item) => item.aid === aid)
    if (existing) {
      return alreadyApplied(action, {
        bvid,
        aid,
        before: { bvid, aid, present: true, item: existing },
        afterExpected: { bvid, aid, present: true },
        afterActual: { present: true, item: existing },
        message: '视频已在稍后再看中，未发送请求',
      })
    }
    const afterExpected = { bvid, aid, present: true }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.toviewAdd, cookie, { bvid })
    const classified = classifyWrite(action, raw, cookie, secrets, { before, afterExpected, fields: { bvid, aid } })
    if (!classified.ok) return classified
    const checked = await scanWatchLater(action, cookie, secrets)
    if (!checked.ok) return verifyFailure(action, checked.failure, secrets, { bvid, aid, before, afterExpected })
    const actual = checked.items.find((item) => item.aid === aid) || null
    if (!actual) {
      return mismatch(action, secrets, {
        bvid,
        aid,
        before,
        afterExpected,
        afterActual: { present: false },
        status: classified.status,
      })
    }
    return success(action, {
      bvid,
      aid,
      status: classified.status,
      before,
      afterExpected,
      afterActual: { present: true, item: actual },
    })
  }

  async function toviewRemove(action, object, cookie, secrets) {
    let bvid = object.bvid ?? null
    let aid = object.aid ?? null
    if (bvid !== null) {
      const resolved = await resolveVideo({ bvid, ...(aid !== null ? { aid } : {}) })
      if (!resolved.ok) {
        if (resolved.code === 'VIDEO_ID_MISMATCH') {
          return parseFailure(action, 'VIDEO_ID_MISMATCH', 'bvid 与 aid 指向的视频不一致，未发起删除', {
            fields: { bvid, aid },
          })
        }
        return readFailure(action, { ...resolved, code: resolved.requestSent ? 'VIDEO_META_FAILED' : resolved.code }, { secrets })
      }
      aid = resolved.aid
    }
    if (aid === null) {
      return parseFailure(action, 'INVALID_AID', '无法确定要删除的视频 aid，未发起请求')
    }
    const scanned = await scanWatchLater(action, cookie, secrets)
    if (!scanned.ok) return scanned.failure
    const found = scanned.items.find((item) => item.aid === aid) || null
    if (!found && !scanned.complete) {
      return parseFailure(action, 'TOVIEW_LIST_INCOMPLETE', '稍后再看列表未能完整读取，无法确认目标状态，未发起删除', {
        fields: { ...(bvid ? { bvid } : {}), aid },
      })
    }
    if (bvid === null && found?.bvid) bvid = found.bvid
    const before = found
      ? { bvid: found.bvid ?? bvid, aid, present: true, item: found }
      : { bvid, aid, present: false }
    const afterExpected = { aid, ...(bvid ? { bvid } : {}), present: false }
    if (!found) {
      return alreadyApplied(action, {
        ...(bvid ? { bvid } : {}),
        aid,
        before,
        afterExpected,
        afterActual: { present: false },
        message: '视频不在稍后再看中，未发送删除请求',
      })
    }
    const raw = await sendPost(BILI_WRITE_ENDPOINTS.toviewDelete, cookie, {
      aid: String(aid),
      viewed: 'false',
    })
    const classified = classifyWrite(action, raw, cookie, secrets, {
      before,
      afterExpected,
      fields: { ...(found.bvid ? { bvid: found.bvid } : {}), aid },
    })
    if (!classified.ok) return classified
    const checked = await scanWatchLater(action, cookie, secrets)
    if (!checked.ok) {
      return verifyFailure(action, checked.failure, secrets, { ...(found.bvid ? { bvid: found.bvid } : {}), aid, before, afterExpected })
    }
    const actual = checked.items.find((item) => item.aid === aid) || null
    if (!checked.complete) {
      return {
        ...mismatch(action, secrets, {
          ...(found.bvid ? { bvid: found.bvid } : {}),
          aid,
          before,
          afterExpected,
          afterActual: { present: actual !== null, complete: false },
          status: classified.status,
        }),
        code: 'VERIFY_INCOMPLETE',
        message: '删除响应成功，但稍后再看列表未完整读回，无法确认已删除；请先核对',
      }
    }
    if (actual) {
      return mismatch(action, secrets, {
        ...(found.bvid ? { bvid: found.bvid } : {}),
        aid,
        before,
        afterExpected,
        afterActual: { present: true, item: actual },
        status: classified.status,
      })
    }
    return success(action, {
      ...(found.bvid ? { bvid: found.bvid } : {}),
      aid,
      status: classified.status,
      before,
      afterExpected,
      afterActual: { present: false },
    })
  }

  async function executeWrite(callInput = {}) {
    const callObject = isPlainObject(callInput) ? callInput : {}
    const action = callObject.action
    if (!BILI_RELATION_WRITE_ACTIONS.includes(action)) {
      return {
        ok: false,
        action: typeof action === 'string' ? action : null,
        code: 'ACTION_NOT_ALLOWED',
        outcome: 'rejected',
        requestSent: false,
        retried: false,
        stage: 'validation',
        message: '账号 transport 不支持该写动作',
      }
    }
    const validated = validateBiliWriteObject(action, callObject.object)
    if (!validated.ok) return { ...validated, action, stage: 'validation' }
    const object = validated.object
    const session = sessionFor(action)
    if (session.failure) return session.failure
    const { cookie, secrets } = session
    let result
    try {
      if (action === 'follow' || action === 'unfollow') result = await followOrUnfollow(action, object, cookie, secrets)
      else if (action === 'group-create') result = await groupCreate(action, object, cookie, secrets)
      else if (action === 'group-rename') result = await groupRename(action, object, cookie, secrets)
      else if (action === 'group-delete') result = await groupDelete(action, object, cookie, secrets)
      else if (action === 'group-move') result = await groupMove(action, object, cookie, secrets)
      else if (action === 'toview-add') result = await toviewAdd(action, object, cookie, secrets)
      else if (action === 'toview-remove') result = await toviewRemove(action, object, cookie, secrets)
    } catch {
      return {
        ok: false,
        action,
        code: 'INTERNAL_TRANSPORT_ERROR',
        outcome: 'unknown',
        requestSent: true,
        stage: 'write',
        retried: false,
        message: '账号 transport 内部异常；写入是否发生未知，请先核对',
      }
    }
    return { ...result, retried: false }
  }

  return {
    write: executeWrite,
    relationStatus: async (input) => {
      const mid = normalizePositiveId(
        typeof input === 'number' || typeof input === 'string' ? input : input?.mid ?? input?.fid,
      )
      if (mid === null) return { ...validationError('INVALID_MID', 'mid 必须是正整数', 'mid'), action: 'relationStatus' }
      const cookie = loadCookie()
      if (!cookie?.ok) return { ...readOnlyFailure({ code: 'AUTH_REQUIRED' }), action: 'relationStatus', mid }
      const secrets = [cookie.sessdata, cookie.csrf, cookie.raw].filter(Boolean)
      const state = await getRelationState('relationStatus', cookie, secrets, mid)
      if (!state.ok) return { ...readOnlyFailure(state.failure), mid }
      return { ok: true, action: 'relation_status', ...state.snapshot, requestSent: true, retried: false }
    },
    listRelationGroups,
    getUserRelationGroups,
    getRelationTagMembers,
    listWatchLater,
    lookupWatchLater,
    resolveVideo,
  }
}
