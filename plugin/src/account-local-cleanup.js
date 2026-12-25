import fs from 'node:fs'
import path from 'node:path'

import { assertSafeWritePath, collectionDirFor } from './paths.js'

const MAX_BATCH_IDS = 5000

function isPositiveMid(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function maskMid(mid) {
  const s = String(mid)
  if (s.length <= 4) return s
  return s.slice(0, 3) + '***' + s.slice(-2)
}

function relDataPath(paths, absolute) {
  return path.relative(path.resolve(paths.dataRoot), path.resolve(absolute)).split(path.sep).join('/')
}

function favoritesBase(paths) {
  return path.resolve(paths.favoritesDir || path.join(paths.sourceRoot || paths.dataRoot, '收藏夹'))
}

function countDirFiles(dir) {
  let fileCount = 0
  let bytes = 0
  function walk(current, depth) {
    if (depth > 8) return
    let entries = []
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry || entry.name === '.git' || entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      try {
        if (entry.isDirectory()) walk(full, depth + 1)
        else if (entry.isFile()) {
          fileCount += 1
          try { bytes += fs.statSync(full).size } catch { /* stat best effort */ }
        }
      } catch { /* concurrent change */ }
    }
  }
  walk(dir, 0)
  return { fileCount, bytes }
}

function listNoteJsonFilesInFolder(dir) {
  try {
    return fs.readdirSync(path.join(dir, 'notes'))
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(dir, 'notes', name))
  } catch {
    return []
  }
}

function fail(code, message) {
  const err = new Error(message)
  err.code = code
  throw err
}

function validateIdArray(value, label) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail('INVALID_IDS', label + ' must be an array of string ids')
  if (value.length > MAX_BATCH_IDS) fail('INVALID_IDS', label + ' exceeds maximum batch size')
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) fail('INVALID_IDS', label + ' must only contain non-empty strings')
    const clean = item.trim()
    if (!seen.has(clean)) { seen.add(clean); out.push(clean) }
  }
  return out
}

function activeNotes(store, noteLifecycle) {
  const out = []
  const summaries = typeof store.listNotes === 'function' ? store.listNotes() : []
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    let note = null
    try { note = store.getNote(summary.id) } catch { note = null }
    if (!note || typeof note.id !== 'string') continue
    if (noteLifecycle && typeof noteLifecycle.isHidden === 'function' && noteLifecycle.isHidden(note.id)) continue
    out.push(note)
  }
  return out
}

export function createAccountLocalCleanup(options = {}) {
  const store = options.store
  const paths = options.paths || store?.paths
  const noteLifecycle = options.noteLifecycle || null
  if (!store || typeof store.getCollection !== 'function' || typeof store.listCollections !== 'function') {
    throw new Error('account-local-cleanup requires a store with collection APIs')
  }
  if (!paths || !paths.dataRoot) throw new Error('account-local-cleanup requires paths')

  function fullCollections() {
    const summaries = store.listCollections()
    const rows = []
    for (const summary of Array.isArray(summaries) ? summaries : []) {
      try {
        const full = store.getCollection(summary.id)
        if (full) rows.push(full)
      } catch { /* corrupted row stays untouched */ }
    }
    return rows
  }

  function ownerMidOf(collection) {
    return isPositiveMid(collection?.local?.ownerMid)
  }

  function resolveFolderSafe(collection) {
    const base = favoritesBase(paths)
    const dir = path.resolve(collectionDirFor(paths, collection))
    if (path.dirname(dir) !== base || dir === base) {
      return { ok: false, code: 'FOLDER_OUTSIDE_FAVORITES', dir, message: '收藏夹目录不在收藏夹根目录下，已拒绝操作' }
    }
    try { assertSafeWritePath(paths, dir, { label: 'accountCleanupFolder' }) } catch {
      return { ok: false, code: 'FOLDER_UNSAFE_PATH', dir, message: '收藏夹目录未通过安全路径校验' }
    }
    let exists = false
    try {
      const stat = fs.lstatSync(dir)
      if (stat.isSymbolicLink()) return { ok: false, code: 'FOLDER_SYMLINK_REFUSED', dir, message: '收藏夹目录是符号链接，已拒绝删除' }
      if (!stat.isDirectory()) return { ok: false, code: 'FOLDER_NOT_DIRECTORY', dir, message: '收藏夹路径不是文件夹' }
      exists = true
    } catch (cause) {
      if (cause && cause.code !== 'ENOENT') return { ok: false, code: 'FOLDER_STAT_FAILED', dir, message: '无法读取收藏夹目录状态' }
    }
    return { ok: true, dir, exists }
  }

  function savedAccountInfo() {
    const sessions = options.accountSessions
    if (!sessions) return { list: [], activeMid: null }
    let state = null
    try { state = typeof sessions.status === 'function' ? sessions.status() : null } catch { state = null }
    const list = Array.isArray(state?.accounts) ? state.accounts : []
    let rawActive = state?.activeMid
    if (!rawActive && typeof sessions.activeMid === 'function') rawActive = sessions.activeMid()
    return { list, activeMid: isPositiveMid(rawActive) }
  }

  function buildScope() {
    const collections = fullCollections()
    const notes = activeNotes(store, noteLifecycle)
    const saved = savedAccountInfo()
    const savedByMid = new Map(saved.list.map((row) => [Number(row.mid), row]).filter(([m]) => isPositiveMid(m)))
    const midSet = new Set(savedByMid.keys())
    for (const c of collections) { const om = ownerMidOf(c); if (om) midSet.add(om) }
    const owners = []
    for (const mid of Array.from(midSet).sort((a, b) => a - b)) {
      const ownCols = collections.filter((c) => ownerMidOf(c) === mid)
      const ownIds = new Set(ownCols.map((c) => c.id))
      let bytes = 0
      for (const col of ownCols) {
        const safe = resolveFolderSafe(col)
        if (safe.ok && safe.exists) bytes += countDirFiles(safe.dir).bytes
      }
      const ownerNoteCount = notes.filter((note) => (Array.isArray(note.collectionIds) ? note.collectionIds : []).some((id) => ownIds.has(id))).length
      const savedRow = savedByMid.get(mid) || null
      owners.push({
        mid,
        uname: savedRow && typeof savedRow.uname === 'string' && savedRow.uname ? savedRow.uname : null,
        maskedMid: maskMid(mid),
        folderCount: ownCols.length,
        noteCount: ownerNoteCount,
        bytes,
        saved: Boolean(savedRow),
        active: Boolean(saved.activeMid && saved.activeMid === mid),
      })
    }
    return { collections, notes, owners, saved }
  }

  function scopeForMid(scope, targetMid) {
    const ownerFolders = scope.collections.filter((row) => ownerMidOf(row) === targetMid)
    const ownerIds = new Set(ownerFolders.map((row) => row.id))
    const ownerDirs = ownerFolders.map((row) => ({ row, safe: resolveFolderSafe(row) }))
    const notes = []
    for (const note of scope.notes) {
      const collectionIds = Array.isArray(note.collectionIds) ? note.collectionIds.filter((v) => typeof v === 'string') : []
      let location = null
      try { location = typeof store.noteLocation === 'function' ? store.noteLocation(note.id) : null } catch { location = null }
      const noteJsonPath = location && location.json ? path.resolve(location.json) : ''
      const noteDirPath = noteJsonPath ? path.dirname(noteJsonPath) : ''
      const physicalFolderId = ownerDirs.find((item) => item.safe.ok && noteDirPath === path.join(item.safe.dir, 'notes'))?.row.id || null
      const member = collectionIds.some((id) => ownerIds.has(id))
      if (!member && !physicalFolderId) continue
      const relatedIds = collectionIds.filter((id) => ownerIds.has(id))
      let bytes = 0
      try { if (noteJsonPath) bytes = fs.statSync(noteJsonPath).size } catch { /* ignore */ }
      notes.push({
        noteId: note.id,
        title: typeof note.title === 'string' && note.title ? note.title : (note.source?.title || note.id),
        bvid: note.source?.bvid || note.bvid || '',
        collectionIds: relatedIds,
        folderTitles: relatedIds.map((id) => ownerFolders.find((r) => r.id === id)?.title || id),
        physicalFolderId,
        insideFolder: Boolean(physicalFolderId),
        relPath: noteJsonPath ? relDataPath(paths, noteJsonPath) : '',
        bytes,
      })
    }
    const folders = ownerDirs.map(({ row, safe }) => {
      const counts = safe.ok && safe.exists ? countDirFiles(safe.dir) : { fileCount: 0, bytes: 0 }
      const noteFileCount = safe.ok && safe.exists ? listNoteJsonFilesInFolder(safe.dir).length : 0
      return {
        collectionId: row.id,
        title: row.title || row.id,
        dirName: path.basename(safe.dir),
        relPath: relDataPath(paths, safe.dir),
        exists: safe.exists,
        safeError: safe.ok ? null : safe.code,
        fileCount: counts.fileCount,
        noteFileCount,
        bytes: counts.bytes,
      }
    })
    return { targetMid, folders, notes }
  }

  function listAccountLocalAssets(payload = {}) {
    const hasMid = payload && payload.mid !== undefined && payload.mid !== null && payload.mid !== ''
    const explicitMid = hasMid ? isPositiveMid(payload.mid) : null
    if (hasMid && !explicitMid) fail('INVALID_ACCOUNT_MID', 'mid 必须是正整数账号 ID')
    const scope = buildScope()
    const activeMid = scope.saved.activeMid
    const chosen = explicitMid || (activeMid && scope.owners.some((o) => o.mid === activeMid) ? activeMid : scope.owners.find((o) => o.folderCount > 0 || o.noteCount > 0)?.mid || activeMid || null)
    const scoped = chosen ? scopeForMid(scope, chosen) : { targetMid: null, folders: [], notes: [] }
    return { ok: true, activeMid: activeMid || null, owners: scope.owners, ...scoped }
  }

  function removeSelectedLocalAssets(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('INVALID_PAYLOAD', 'invalid payload')
    if (payload.confirm !== true) fail('CONFIRM_REQUIRED', '移除本地文件需要显式确认（confirm:true）')
    const targetMid = isPositiveMid(payload.mid)
    if (!targetMid) fail('INVALID_ACCOUNT_MID', 'mid 必须是正整数账号 ID')
    const requestedNoteIds = validateIdArray(payload.noteIds, 'noteIds')
    const requestedCollectionIds = validateIdArray(payload.collectionIds, 'collectionIds')

    const scope = buildScope()
    const scoped = scopeForMid(scope, targetMid)
    const skippedNotes = []
    const skippedFolders = []
    const folderTargets = new Map()
    const noteSet = new Set()
    const ownedNoteIds = new Set(scoped.notes.map((row) => row.noteId))

    for (const id of requestedCollectionIds) {
      const col = scope.collections.find((row) => row.id === id) || null
      if (!col) { skippedFolders.push({ collectionId: id, code: 'COLLECTION_NOT_FOUND', message: '该收藏夹本地索引不存在' }); continue }
      if (ownerMidOf(col) !== targetMid) {
        skippedFolders.push({ collectionId: id, code: 'NOT_ACCOUNT_OWNER', message: '该收藏夹不属于所选账号，已拒绝移除' })
        continue
      }
      folderTargets.set(id, col)
    }

    for (const noteId of requestedNoteIds) {
      if (!ownedNoteIds.has(noteId)) {
        skippedNotes.push({ noteId, code: 'NOTE_NOT_IN_ACCOUNT', message: '笔记不属于所选账号或不在可移除列表中，已拒绝移除' })
        continue
      }
      noteSet.add(noteId)
    }

    // Any note physically inside a selected folder or referencing it is moved to recycle bin first.
    for (const [folderId] of folderTargets.entries()) {
      for (const row of scoped.notes) {
        if (row.physicalFolderId === folderId || row.collectionIds.includes(folderId)) noteSet.add(row.noteId)
      }
    }

    const trashedNotes = []
    const failedNotes = []
    for (const noteId of noteSet) {
      // Re-check visibility/ownership immediately before mutating (TOCTOU guard).
      if (noteLifecycle && typeof noteLifecycle.isHidden === 'function' && noteLifecycle.isHidden(noteId)) {
        trashedNotes.push({ noteId, trashId: null, alreadyTrashed: true })
        continue
      }
      let current = null
      try { current = store.getNote(noteId) } catch { current = null }
      if (!current) {
        failedNotes.push({ noteId, code: 'NOTE_NOT_FOUND', message: '笔记已不存在' })
        continue
      }
      if (!noteLifecycle || typeof noteLifecycle.trashNote !== 'function') {
        failedNotes.push({ noteId, code: 'NOTE_LIFECYCLE_UNAVAILABLE', message: '回收站服务不可用，未移除该笔记' })
        continue
      }
      try {
        const rev = typeof store.noteContentHash === 'function' ? store.noteContentHash(current) : undefined
        const result = noteLifecycle.trashNote({ noteId, baseRevision: rev, confirm: true })
        if (result && result.ok !== false) trashedNotes.push({ noteId, trashId: result.trashId || null, alreadyTrashed: Boolean(result.alreadyTrashed) })
        else failedNotes.push({ noteId, code: result?.code || 'TRASH_FAILED', message: result?.message || '笔记移入回收站失败' })
      } catch (cause) {
        const code = cause?.code || 'TRASH_FAILED'
        if (code === 'NOTE_IN_TRASH') trashedNotes.push({ noteId, trashId: null, alreadyTrashed: true })
        else failedNotes.push({ noteId, code, message: String(cause?.message || cause || '笔记移入回收站失败') })
      }
    }

    const removedFolders = []
    const failedFolders = []
    const deletedPaths = []
    const allSelectedFolderIds = new Set(Array.from(folderTargets.keys()))

    for (const [collectionId] of folderTargets.entries()) {
      let col = null
      try { col = store.getCollection(collectionId) } catch { col = null }
      if (!col || ownerMidOf(col) !== targetMid) {
        failedFolders.push({ collectionId, code: 'NOT_ACCOUNT_OWNER', message: '删除前复核发现收藏夹不属于该账号，已跳过' })
        continue
      }
      const safe = resolveFolderSafe(col)
      if (!safe.ok) {
        failedFolders.push({ collectionId, code: safe.code, message: safe.message })
        continue
      }
      const sharedWith = scope.collections.find((other) => {
        if (other.id === collectionId || allSelectedFolderIds.has(other.id)) return false
        try { return path.resolve(collectionDirFor(paths, other)) === safe.dir } catch { return false }
      })
      if (sharedWith) {
        failedFolders.push({ collectionId, code: 'FOLDER_SHARED_CONFLICT', message: '该目录仍被其他本地收藏夹记录引用，已保留目录' })
        continue
      }
      const remainingJsons = safe.exists ? listNoteJsonFilesInFolder(safe.dir) : []
      if (remainingJsons.length > 0) {
        failedFolders.push({
          collectionId,
          code: 'FOLDER_NOTES_REMAIN',
          remainingNotes: remainingJsons.length,
          message: '文件夹内仍有 ' + remainingJsons.length + ' 个未移入回收站的笔记文件，已保留整个文件夹目录以防误删'
        })
        continue
      }
      try {
        if (safe.exists) fs.rmSync(safe.dir, { recursive: true, force: true })
        deletedPaths.push(safe.dir)
      } catch (cause) {
        failedFolders.push({ collectionId, code: 'FOLDER_REMOVE_FAILED', message: '删除文件夹目录失败：' + String(cause?.message || cause) })
        continue
      }
      let indexRemoved = true
      try { store.deleteCollection(collectionId) } catch { indexRemoved = false }
      removedFolders.push({ collectionId, dirName: path.basename(safe.dir), dirRemoved: true, indexRemoved })
    }

    return {
      ok: failedNotes.length === 0 && failedFolders.length === 0,
      trashedNotes,
      removedFolders,
      skippedNotes,
      failedNotes,
      skippedFolders,
      failedFolders,
      deletedPaths,
      summary: {
        trashedNotes: trashedNotes.length,
        removedFolders: removedFolders.length,
        failedOrSkipped: failedNotes.length + failedFolders.length + skippedNotes.length,
      },
    }
  }

  return { listAccountLocalAssets, removeSelectedLocalAssets }
}
