/**
 * Multi-account profile index and active-cookie switching for 知库.
 *
 * Cookie values are never written to the JSON profile file and never returned
 * from any method here. Only non-secret metadata (mid, uname, timestamps and
 * activeMid) lives on disk; cookies stay in host credentials under per-mid refs
 * (BILI_NOTES_BILI_COOKIE_<mid>) and the existing active ref (BILI_NOTES_BILI_COOKIE).
 *
 * Local collection indexes are never deleted on switch/logout/remove. Folders
 * are tagged with local.ownerMid on sync; isCollectionVisible() only filters
 * which owner's folders are surfaced to the UI, watch and host workspaces.
 */

import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_ACTIVE_COOKIE_REF = 'BILI_NOTES_BILI_COOKIE'
export const PROFILE_SCHEMA_VERSION = 1

export function positiveMid(value) {
  const num = Number(value)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

export function accountCookieRef(mid, activeRef = DEFAULT_ACTIVE_COOKIE_REF) {
  const id = positiveMid(mid)
  return id ? activeRef + '_' + id : ''
}

export function midFromCookie(cookie) {
  const text = typeof cookie === 'string' ? cookie : ''
  const match = /(?:^|;\s*)DedeUserID=(\d{1,20})(?=;|$)/.exec(text)
  return match ? positiveMid(match[1]) : null
}

function safeUname(value) {
  return typeof value === 'string' ? value.trim().slice(0, 80) : ''
}

function cleanProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const mid = positiveMid(raw.mid)
  if (!mid) return null
  return {
    mid,
    uname: safeUname(raw.uname),
    addedAt: typeof raw.addedAt === 'string' ? raw.addedAt : null,
    lastActiveAt: typeof raw.lastActiveAt === 'string' ? raw.lastActiveAt : null,
  }
}

export function createAccountSessions(options = {}) {
  const paths = options.paths || {}
  const file =
    typeof options.file === 'string' && options.file
      ? options.file
      : typeof paths.accountProfilesFile === 'string' && paths.accountProfilesFile
        ? paths.accountProfilesFile
        : typeof paths.localDir === 'string'
          ? path.join(paths.localDir, 'account-profiles.json')
          : ''
  const activeRef = options.activeRef || DEFAULT_ACTIVE_COOKIE_REF
  const account = options.account || null
  const store = options.store || null
  const setActiveCookie = options.setActiveCookie
  const clearActiveCookie = options.clearActiveCookie
  const getSecret = typeof options.getSecret === 'function' ? options.getSecret : null
  const setSecret = typeof options.setSecret === 'function' ? options.setSecret : null
  const deleteSecret = typeof options.deleteSecret === 'function' ? options.deleteSecret : null
  const describeSecret = typeof options.describeSecret === 'function' ? options.describeSecret : null
  const notifyAccount = typeof options.notifyAccount === 'function' ? options.notifyAccount : null
  const refreshWorkspaces = typeof options.refreshWorkspaces === 'function' ? options.refreshWorkspaces : null
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const now = typeof options.now === 'function' ? options.now : () => new Date()

  const canStoreSecrets = Boolean(getSecret && setSecret)
  let cachedState = null
  let queue = Promise.resolve()

  function isoNow() {
    const value = now()
    return (value instanceof Date ? value : new Date(value)).toISOString()
  }

  function enqueue(work) {
    const run = queue.then(work, work)
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function emptyState() {
    return { v: PROFILE_SCHEMA_VERSION, activeMid: null, accounts: [] }
  }

  function normalizeState(raw) {
    const next = emptyState()
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return next
    next.activeMid = positiveMid(raw.activeMid)
    const seen = new Set()
    for (const item of Array.isArray(raw.accounts) ? raw.accounts : []) {
      const profile = cleanProfile(item)
      if (!profile || seen.has(profile.mid)) continue
      seen.add(profile.mid)
      next.accounts.push(profile)
    }
    next.accounts.sort((a, b) => {
      const left = a.lastActiveAt || a.addedAt || ''
      const right = b.lastActiveAt || b.addedAt || ''
      return right.localeCompare(left) || a.mid - b.mid
    })
    return next
  }

  function readDisk() {
    if (!file) return emptyState()
    try {
      if (!fs.existsSync(file)) return emptyState()
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      return normalizeState(parsed)
    } catch (cause) {
      // Corrupt profile index must never block sign-in or log secrets.
      try {
        if (file && fs.existsSync(file)) {
          const backup = file + '.corrupt-' + Date.now() + '.bak'
          fs.copyFileSync(file, backup)
        }
      } catch {}
      warn('account-profiles: unreadable file ignored (' + String(cause?.message || cause) + ')')
      return emptyState()
    }
  }

  function state() {
    if (!cachedState) {
      cachedState = readDisk()
    }
    return cachedState
  }

  function persist(next) {
    cachedState = next
    if (!file) return { ok: false, persisted: false }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, file)
    return { ok: true, persisted: true }
  }

  function activeMid() {
    return state().activeMid
  }

  function isCollectionVisible(collection) {
    const current = activeMid()
    if (!current) return true
    if (!collection || typeof collection !== 'object') return true
    const owner = positiveMid(collection.local?.ownerMid ?? collection.ownerMid)
    if (!owner) return true
    return owner === current
  }

  function visibleCollections(list) {
    return (Array.isArray(list) ? list : []).filter((row) => isCollectionVisible(row))
  }

  function claimUnownedCollections(ownerMid) {
    const target = positiveMid(ownerMid)
    if (!target || !store || typeof store.listCollections !== 'function' || typeof store.getCollection !== 'function' || typeof store.saveCollection !== 'function') return 0
    let claimed = 0
    let summaries = []
    try {
      summaries = store.listCollections()
    } catch {
      return 0
    }
    for (const summary of Array.isArray(summaries) ? summaries : []) {
      const owner = positiveMid(summary?.local?.ownerMid ?? summary?.ownerMid)
      if (owner) continue
      try {
        const full = store.getCollection(summary.id)
        if (!full) continue
        const fullOwner = positiveMid(full.local?.ownerMid)
        if (fullOwner) continue
        store.saveCollection({
          ...full,
          local: { ...(full.local && typeof full.local === 'object' ? full.local : {}), ownerMid: target },
        })
        claimed += 1
      } catch (cause) {
        warn('account-profiles: claim failed for ' + String(summary?.id || '') + ' (' + String(cause?.message || cause) + ')')
      }
    }
    return claimed
  }

  async function safeAuthProbe() {
    if (!account || typeof account.authStatus !== 'function') return null
    try {
      return await account.authStatus()
    } catch {
      return null
    }
  }

  async function revokeSafe(reason) {
    if (!account || typeof account.revokeWriteGrant !== 'function') return null
    try {
      return await account.revokeWriteGrant({ reason })
    } catch {
      return null
    }
  }

  async function refreshWorkspacesSafe(mid) {
    if (!refreshWorkspaces) return { ok: true, skipped: true }
    try {
      const result = await refreshWorkspaces(mid || null)
      return result && typeof result === 'object' ? result : { ok: true }
    } catch (cause) {
      warn('account-profiles: workspace sync failed (' + String(cause?.message || cause) + ')')
      return { ok: false, code: String(cause?.code || 'WORKSPACE_SYNC_FAILED'), message: String(cause?.message || cause) }
    }
  }

  function safeNotify(info) {
    if (!notifyAccount) return
    try {
      notifyAccount(info)
    } catch {}
  }

  function upsertInList(list, profile) {
    const others = (Array.isArray(list) ? list : []).filter((row) => row && row.mid !== profile.mid)
    others.unshift(profile)
    return others
  }

  async function hasSavedCookie(mid) {
    const ref = accountCookieRef(mid, activeRef)
    if (!ref || !canStoreSecrets) return false
    try {
      if (describeSecret) {
        const info = await describeSecret(ref)
        if (info && typeof info === 'object' && typeof info.configured === 'boolean') return info.configured
      }
      const raw = await getSecret(ref)
      return typeof raw === 'string' && raw.trim().length > 0
    } catch {
      return false
    }
  }

  async function listAccounts(query = {}) {
    const current = state()
    const overrideMid = positiveMid(query.currentMid)
    const effectiveActive = overrideMid || current.activeMid
    const accounts = []
    for (const profile of current.accounts) {
      accounts.push({
        mid: profile.mid,
        uname: profile.uname,
        active: profile.mid === effectiveActive,
        hasCookie: await hasSavedCookie(profile.mid),
        lastActiveAt: profile.lastActiveAt,
        addedAt: profile.addedAt,
      })
    }
    // Keep a live authenticated account in the dropdown even before its first
    // login is recorded in the index (e.g. legacy cookie after upgrade).
    if (overrideMid && query.currentAuthenticated === true && !accounts.some((row) => row.mid === overrideMid)) {
      accounts.unshift({
        mid: overrideMid,
        uname: safeUname(query.currentUname),
        active: true,
        hasCookie: true,
        lastActiveAt: null,
        addedAt: null,
      })
    }
    return {
      ok: true,
      multiAccountAvailable: canStoreSecrets,
      activeMid: current.activeMid,
      currentMid: overrideMid,
      accounts,
    }
  }

  /**
   * Adopt an already-logged-in session into the profile index (legacy single
   * cookie migration on read paths, idempotent and rate-limited by caller).
   */
  function adoptCurrentLogin({ mid, uname = '' }) {
    const id = positiveMid(mid)
    if (!id) return false
    const current = state()
    const existing = current.accounts.find((row) => row.mid === id) || null
    const alreadyRecorded = Boolean(existing) && current.activeMid === id
    if (alreadyRecorded) {
      if (uname && existing.uname !== safeUname(uname)) {
        existing.uname = safeUname(uname)
        try { persist(current) } catch {}
      }
      return false
    }
    const stamp = isoNow()
    const profile = {
      mid: id,
      uname: safeUname(uname) || existing?.uname || '',
      addedAt: existing?.addedAt || stamp,
      lastActiveAt: existing?.lastActiveAt || stamp,
    }
    current.accounts = upsertInList(current.accounts, profile)
    if (current.activeMid === null) current.activeMid = id
    try {
      persist(current)
      return true
    } catch (cause) {
      warn('account-profiles: adopt persist failed (' + String(cause?.message || cause) + ')')
      return false
    }
  }

  /** Copy current active cookie into its per-mid slot (best-effort migration). */
  async function ensureProfileCookieStored(mid) {
    const id = positiveMid(mid)
    if (!id || !canStoreSecrets || !options.resolveActiveCookie) return false
    try {
      if (await hasSavedCookie(id)) return true
      const active = await options.resolveActiveCookie()
      if (!active || typeof active.value !== 'string' || !active.value.trim()) return false
      if (midFromCookie(active.value) && midFromCookie(active.value) !== id) return false
      await setSecret(accountCookieRef(id, activeRef), active.value)
      return true
    } catch (cause) {
      warn('account-profiles: cookie mirror failed (' + String(cause?.message || cause) + ')')
      return false
    }
  }

  /** After active cookie has been written by set_bili_cookie / login_qr_poll. */
  function afterCookieSaved(cookie, previousMid = null) {
    return enqueue(async () => {
      const raw = typeof cookie === 'string' ? cookie : ''
      const prevState = state()
      const prevMid = positiveMid(previousMid) || prevState.activeMid
      const probe = await safeAuthProbe()
      const probedMid = positiveMid(probe?.mid ?? probe?.user?.mid)
      const newMid = probedMid || midFromCookie(raw)
      const uname = safeUname(probe?.uname ?? probe?.user?.uname)
      const authenticated = probe ? probe.authenticated === true : null
      let librarySaved = Boolean(newMid)
      let warning = ''

      if (prevMid && newMid && prevMid !== newMid) {
        claimUnownedCollections(prevMid)
        // Explicit cross-account credential change always revokes. Repeating
        // an already-done revoke with the same reason is idempotent.
        await revokeSafe('account_switch')
      }

      const stamp = isoNow()
      let nextAccounts = prevState.accounts.slice()
      if (newMid) {
        const existing = nextAccounts.find((row) => row.mid === newMid) || null
        const profile = {
          mid: newMid,
          uname: uname || existing?.uname || '',
          addedAt: existing?.addedAt || stamp,
          lastActiveAt: stamp,
        }
        nextAccounts = upsertInList(nextAccounts, profile)
        if (canStoreSecrets) {
          try {
            await setSecret(accountCookieRef(newMid, activeRef), raw)
          } catch (cause) {
            librarySaved = false
            warning = '登录已生效，但保存到多账号列表失败：' + String(cause?.message || cause)
          }
        }
      }

      const nextActiveMid = newMid || prevState.activeMid
      let persistFailed = false
      try {
        persist({ v: PROFILE_SCHEMA_VERSION, activeMid: nextActiveMid, accounts: nextAccounts })
      } catch (cause) {
        persistFailed = true
        warning = '登录已生效，但账号列表保存失败：' + String(cause?.message || cause)
      }
      const ws = await refreshWorkspacesSafe(nextActiveMid)
      if (ws.ok === false && !warning) warning = '登录已生效，但工作区文件夹刷新失败：' + (ws.message || ws.code || '')
      return {
        ok: true,
        mid: nextActiveMid,
        authenticated,
        previousMid: prevMid || null,
        savedToLibrary: librarySaved && canStoreSecrets,
        persistFailed,
        workspace: ws,
        ...(warning ? { warning } : {}),
      }
    })
  }

  function switchAccount(input = {}) {
    return enqueue(async () => {
      const targetMid = positiveMid(input.mid)
      if (!targetMid) return { ok: false, code: 'INVALID_ACCOUNT_MID', message: '请选择要切换的账号' }
      if (!canStoreSecrets) return { ok: false, code: 'NOT_CONFIGURED', message: '宿主凭据服务不可用，无法读取已保存账号' }
      let cookie = ''
      try {
        cookie = String((await getSecret(accountCookieRef(targetMid, activeRef))) || '').trim()
      } catch (cause) {
        return { ok: false, code: 'COOKIE_READ_FAILED', message: '读取该账号已保存 Cookie 失败：' + String(cause?.message || cause) }
      }
      if (!cookie) {
        return { ok: false, code: 'ACCOUNT_COOKIE_MISSING', message: '该账号没有已保存的登录凭据，请重新扫码或导入 Cookie' }
      }

      const prevState = state()
      const prevMid = prevState.activeMid || positiveMid(account?.status?.()?.session?.mid)
      if (prevMid && prevMid !== targetMid) claimUnownedCollections(prevMid)

      if (typeof setActiveCookie !== 'function') {
        return { ok: false, code: 'NOT_CONFIGURED', message: '宿主凭据服务不支持写入 Cookie' }
      }
      let saved = null
      try {
        saved = await setActiveCookie(cookie)
      } catch (cause) {
        return { ok: false, code: String(cause?.code || 'COOKIE_WRITE_FAILED'), message: String(cause?.message || cause) }
      }
      if (!saved || saved.ok !== true) {
        return { ok: false, code: saved?.code || 'COOKIE_WRITE_FAILED', message: saved?.message || '切换账号时写入 Cookie 失败' }
      }

      if (prevMid && prevMid !== targetMid) await revokeSafe('account_switch')
      const probe = await safeAuthProbe()
      const authenticated = probe ? probe.authenticated === true : null
      const probeUname = safeUname(probe?.uname ?? probe?.user?.uname)
      const stamp = isoNow()
      const existing = prevState.accounts.find((row) => row.mid === targetMid) || null
      const profile = {
        mid: targetMid,
        uname: probeUname || existing?.uname || '',
        addedAt: existing?.addedAt || stamp,
        lastActiveAt: stamp,
      }
      const nextState = {
        v: PROFILE_SCHEMA_VERSION,
        activeMid: targetMid,
        accounts: upsertInList(prevState.accounts, profile),
      }
      let persistWarning = ''
      try {
        persist(nextState)
      } catch (cause) {
        persistWarning = '账号列表保存失败：' + String(cause?.message || cause)
      }
      safeNotify({ mid: authenticated === false ? null : targetMid, authenticated: authenticated === true })
      const ws = await refreshWorkspacesSafe(targetMid)
      return {
        ok: true,
        mid: targetMid,
        uname: profile.uname,
        authenticated,
        previousMid: prevMid || null,
        switched: prevMid !== targetMid,
        workspace: ws,
        authorization: account?.getWriteGrantStatus ? (await account.getWriteGrantStatus().then((r) => r?.authorization ?? null, () => null)) : null,
        gates: typeof account?.getGates === 'function' ? account.getGates() : undefined,
        ...(persistWarning || ws.ok === false
          ? { warning: [persistWarning, ws.ok === false ? '工作区文件夹刷新失败：' + (ws.message || ws.code || '') : ''].filter(Boolean).join('；') }
          : {}),
      }
    })
  }

  /** Log out of the active account; keep metadata entry in dropdown for re-login. */
  function logoutAccount(input = {}) {
    return enqueue(async () => {
      if (typeof clearActiveCookie !== 'function') {
        return { ok: false, code: 'NOT_CONFIGURED', message: '宿主凭据服务不可用，无法清除当前登录 Cookie' }
      }
      const prevState = state()
      const targetMid = positiveMid(input.mid) || prevState.activeMid || positiveMid(account?.status?.()?.session?.mid)
      let cleared = null
      try {
        cleared = await clearActiveCookie()
      } catch (cause) {
        return { ok: false, code: String(cause?.code || 'COOKIE_CLEAR_FAILED'), message: String(cause?.message || cause) }
      }
      if (!cleared || cleared.ok !== true || cleared.cleared !== true) {
        return {
          ok: false,
          code: cleared?.code || 'COOKIE_STILL_CONFIGURED',
          message: cleared?.message || 'Cookie 仍处于配置状态，未能确认退出',
        }
      }
      const rev = await revokeSafe('logout')
      // Reset account.session memory immediately (empty cookie probe is local,
      // no network call, and flips session.authenticated to false).
      await safeAuthProbe()
      if (targetMid && deleteSecret) {
        try {
          await deleteSecret(accountCookieRef(targetMid, activeRef))
        } catch (cause) {
          warn('account-profiles: per-account cookie unset failed (' + String(cause?.message || cause) + ')')
        }
      }
      try {
        persist({ v: PROFILE_SCHEMA_VERSION, activeMid: null, accounts: prevState.accounts.slice() })
      } catch (cause) {
        warn('account-profiles: persist after logout failed (' + String(cause?.message || cause) + ')')
      }
      safeNotify({ mid: null, authenticated: false })
      const ws = await refreshWorkspacesSafe(null)
      return {
        ok: true,
        cleared: true,
        loggedOut: true,
        mid: targetMid,
        authorization: rev?.authorization ?? null,
        gates: rev?.gates ?? (typeof account?.getGates === 'function' ? account.getGates() : undefined),
        ...(ws.ok === false ? { warning: '工作区文件夹刷新失败：' + (ws.message || ws.code || '') } : {}),
      }
    })
  }

  /** Remove one saved account from the list (and its stored cookie). Never deletes local notes/folders. */
  function removeAccount(input = {}) {
    return enqueue(async () => {
      const targetMid = positiveMid(input.mid)
      if (!targetMid) return { ok: false, code: 'INVALID_ACCOUNT_MID', message: '请先选择要清除的账号' }
      const prevState = state()
      const sessionMid = positiveMid(account?.status?.()?.session?.mid)
      const wasActive = prevState.activeMid === targetMid || sessionMid === targetMid

      if (wasActive && typeof clearActiveCookie !== 'function') {
        return { ok: false, code: 'NOT_CONFIGURED', message: '宿主凭据服务不可用，无法清除当前账号 Cookie' }
      }
      if (deleteSecret && accountCookieRef(targetMid, activeRef)) {
        try {
          await deleteSecret(accountCookieRef(targetMid, activeRef))
        } catch (cause) {
          return { ok: false, code: String(cause?.code || 'CREDENTIAL_UNSET_FAILED'), message: '清除已保存 Cookie 失败：' + String(cause?.message || cause) }
        }
      }

      let activeCookieCleared = true
      let warning = ''
      let rev = null
      if (wasActive) {
        try {
          const cleared = await clearActiveCookie()
          activeCookieCleared = Boolean(cleared && cleared.ok === true && cleared.cleared === true)
          if (!activeCookieCleared) warning = cleared?.message || '当前 Cookie 仍被其他来源配置，未能清除当前会话凭据'
        } catch (cause) {
          activeCookieCleared = false
          warning = String(cause?.message || cause)
        }
        rev = await revokeSafe('logout')
        await safeAuthProbe()
        safeNotify({ mid: null, authenticated: false })
      }

      const nextActiveMid = wasActive ? null : prevState.activeMid
      try {
        persist({
          v: PROFILE_SCHEMA_VERSION,
          activeMid: nextActiveMid,
          accounts: prevState.accounts.filter((row) => row.mid !== targetMid),
        })
      } catch (cause) {
        return { ok: false, code: 'PROFILE_WRITE_FAILED', message: '账号列表保存失败：' + String(cause?.message || cause) }
      }
      const ws = await refreshWorkspacesSafe(nextActiveMid)
      if (ws.ok === false) warning = [warning, '工作区文件夹刷新失败：' + (ws.message || ws.code || '')].filter(Boolean).join('；')
      return {
        ok: true,
        removed: true,
        mid: targetMid,
        activeMid: nextActiveMid,
        activeCookieCleared,
        authorization: rev?.authorization ?? null,
        gates: rev?.gates ?? (typeof account?.getGates === 'function' ? account.getGates() : undefined),
        ...(warning ? { warning } : {}),
      }
    })
  }

  /** Keep profile index aligned when legacy clear_bili_cookie is used directly. */
  function noteActiveCookieCleared() {
    return enqueue(async () => {
      const prevState = state()
      const targetMid = prevState.activeMid || positiveMid(account?.status?.()?.session?.mid)
      if (targetMid && deleteSecret) {
        try { await deleteSecret(accountCookieRef(targetMid, activeRef)) } catch {}
      }
      try {
        persist({ v: PROFILE_SCHEMA_VERSION, activeMid: null, accounts: prevState.accounts.slice() })
      } catch {}
      await refreshWorkspacesSafe(null)
      return { ok: true }
    })
  }

  return {
    activeMid,
    isCollectionVisible,
    visibleCollections,
    listAccounts,
    adoptCurrentLogin,
    ensureProfileCookieStored,
    afterCookieSaved,
    switchAccount,
    logoutAccount,
    removeAccount,
    noteActiveCookieCleared,
  }
}
