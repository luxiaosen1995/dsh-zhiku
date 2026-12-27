/**
 * Shared validation + persistence for `set_settings` and bili_notes.settings.
 * The HTTP bridge and the model-facing settings tool must accept exactly the
 * same whitelist and ranges; keeping one implementation prevents a saved value
 * that only one entry can write or validate.
 */

import { migrateCollectionsConfig } from './collection-autosync.js'
import { VIDEO_QUALITY_PROFILES } from './snapshot-collect.js'
import { validateTranscriptPatch } from './speech.js'
import { validateVersionsPatch } from './versions.js'
import { validateVisualPatch } from './frames.js'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const messageOf = (cause) => cause instanceof Error ? cause.message : String(cause ?? 'unknown error')
import {
  editorialCapabilities,
  editorialSettingsOf,
  mergeEditorialConfig,
  validateEditorialPatch,
  validateEditorialProfilePatch,
} from './editorial.js'
import {
  editorialModelPolicy,
  editorialModelPolicyDigest,
  recordModelPolicyEvent,
} from './model-policy.js'

export async function applySettingsPatch(payload, options = {}) {
  const {
    config = {},
    fail = defaultFail,
    saveSettings,
    editorialCtx = {},
    store = null,
    autoSync = null,
    describeSettings = (value) => value,
    mergeSettingsView = defaultMerge,
    auditActor = 'user-settings',
  } = options || {}
  if (!isPlainObject(payload)) fail('INVALID_SETTINGS', 'settings update 需要对象', 400)

        const allowedTop = new Set([
          'receiptDefaultOpen', 'chatDefaultOpen', 'snapshot', 'reading', 'collections',
          'transcript', 'versions', 'visual', 'editorial',
        ])
        const unknownTop = Object.keys(payload).filter((key) => !allowedTop.has(key))
        if (unknownTop.length > 0) {
          fail('INVALID_SETTINGS', `未知设置项：${unknownTop.join(', ')}`, 400)
        }
        const patch = {}
        const readingPatch = {}
        let receiptProvided = false
        let receiptValue
        let chatProvided = false
        let chatValue
        if (payload.reading !== undefined) {
          if (!isPlainObject(payload.reading)) {
            fail('INVALID_SETTINGS', 'reading 必须是对象', 400)
          }
          const unknownReading = Object.keys(payload.reading).filter(
            (key) => key !== 'receiptDefaultOpen' && key !== 'chatDefaultOpen',
          )
          if (unknownReading.length > 0) {
            fail('INVALID_SETTINGS', `不支持的阅读设置：${unknownReading.join(', ')}`, 400)
          }
          if (payload.reading.receiptDefaultOpen !== undefined) {
            receiptProvided = true
            receiptValue = payload.reading.receiptDefaultOpen
          }
          if (payload.reading.chatDefaultOpen !== undefined) {
            chatProvided = true
            chatValue = payload.reading.chatDefaultOpen
          }
        }
        if (payload.receiptDefaultOpen !== undefined) {
          if (
            receiptProvided &&
            payload.receiptDefaultOpen !== receiptValue
          ) {
            fail('INVALID_SETTINGS', 'receiptDefaultOpen 前后不一致', 400)
          }
          receiptProvided = true
          receiptValue = payload.receiptDefaultOpen
        }
        if (payload.chatDefaultOpen !== undefined) {
          if (
            chatProvided &&
            payload.chatDefaultOpen !== chatValue
          ) {
            fail('INVALID_SETTINGS', 'chatDefaultOpen 前后不一致', 400)
          }
          chatProvided = true
          chatValue = payload.chatDefaultOpen
        }
        if (receiptProvided) {
          if (typeof receiptValue !== 'boolean') {
            fail('INVALID_RECEIPT_DEFAULT_OPEN', 'receiptDefaultOpen 必须是布尔值', 400)
          }
          readingPatch.receiptDefaultOpen = receiptValue
        }
        if (chatProvided) {
          if (typeof chatValue !== 'boolean') {
            fail('INVALID_CHAT_DEFAULT_OPEN', 'chatDefaultOpen 必须是布尔值', 400)
          }
          readingPatch.chatDefaultOpen = chatValue
        }
        if (Object.keys(readingPatch).length > 0) {
          patch.reading = readingPatch
        }
        if (payload.snapshot !== undefined) {
          if (!isPlainObject(payload.snapshot)) {
            fail('INVALID_SNAPSHOT_SETTINGS', 'snapshot 必须是对象', 400)
          }
          const allowedSnapshot = [
            'enabled',
            'videoBackup',
            'videoBackupMode',
            'reuseEnabled',
            'reuseTtlMs',
            'autoPruneDuplicates',
            'hotCommentsLimit',
            'videoQuality',
            'retentionDays',
          ]
          const unknownSnapshot = Object.keys(payload.snapshot).filter(
            (key) => !allowedSnapshot.includes(key),
          )
          if (unknownSnapshot.length > 0) {
            fail('INVALID_SNAPSHOT_SETTINGS', `不支持的快照设置：${unknownSnapshot.join(', ')}`, 400)
          }
          const snap = {}
          if (payload.snapshot.enabled !== undefined) {
            if (typeof payload.snapshot.enabled !== 'boolean') {
              fail('INVALID_SNAPSHOT_ENABLED', 'snapshot.enabled 必须是布尔值', 400)
            }
            snap.enabled = payload.snapshot.enabled
          }
          if (payload.snapshot.videoBackup !== undefined) {
            if (typeof payload.snapshot.videoBackup !== 'boolean') {
              fail('INVALID_VIDEO_BACKUP', 'snapshot.videoBackup 必须是布尔值', 400)
            }
            snap.videoBackup = payload.snapshot.videoBackup
          }
          if (payload.snapshot.videoBackupMode !== undefined) {
            if (payload.snapshot.videoBackupMode !== 'always' && payload.snapshot.videoBackupMode !== 'on-demand') {
              fail('INVALID_VIDEO_BACKUP_MODE', "snapshot.videoBackupMode 只接受 'always' 或 'on-demand'", 400)
            }
            snap.videoBackupMode = payload.snapshot.videoBackupMode
          }
          if (payload.snapshot.reuseEnabled !== undefined) {
            if (typeof payload.snapshot.reuseEnabled !== 'boolean') {
              fail('INVALID_SNAPSHOT_REUSE_ENABLED', 'snapshot.reuseEnabled 必须是布尔值', 400)
            }
            snap.reuseEnabled = payload.snapshot.reuseEnabled
          }
          if (payload.snapshot.reuseTtlMs !== undefined) {
            const ttl = payload.snapshot.reuseTtlMs
            if (!Number.isInteger(ttl) || ttl < 60000 || ttl > 30 * 24 * 3600 * 1000) {
              fail('INVALID_SNAPSHOT_REUSE_TTL', 'snapshot.reuseTtlMs 必须是 60000 到 2592000000 毫秒之间的整数', 400)
            }
            snap.reuseTtlMs = ttl
          }
          if (payload.snapshot.autoPruneDuplicates !== undefined) {
            if (typeof payload.snapshot.autoPruneDuplicates !== 'boolean') {
              fail('INVALID_SNAPSHOT_AUTO_PRUNE', 'snapshot.autoPruneDuplicates 必须是布尔值', 400)
            }
            snap.autoPruneDuplicates = payload.snapshot.autoPruneDuplicates
          }
          if (payload.snapshot.hotCommentsLimit !== undefined) {
            if (
              !Number.isInteger(payload.snapshot.hotCommentsLimit) ||
              payload.snapshot.hotCommentsLimit < 1 ||
              payload.snapshot.hotCommentsLimit > 100
            ) {
              fail(
                'INVALID_HOT_COMMENTS_LIMIT',
                'snapshot.hotCommentsLimit 必须是 1 到 100 之间的整数',
                400,
              )
            }
            snap.hotCommentsLimit = payload.snapshot.hotCommentsLimit
          }
          if (payload.snapshot.videoQuality !== undefined) {
            if (
              typeof payload.snapshot.videoQuality !== 'string' ||
              !Object.prototype.hasOwnProperty.call(
                VIDEO_QUALITY_PROFILES,
                payload.snapshot.videoQuality,
              )
            ) {
              fail(
                'INVALID_VIDEO_QUALITY',
                `snapshot.videoQuality 只接受 ${Object.keys(VIDEO_QUALITY_PROFILES).join(' / ')}`,
                400,
              )
            }
            snap.videoQuality = payload.snapshot.videoQuality
          }
          if (payload.snapshot.retentionDays !== undefined) {
            if (
              !Number.isInteger(payload.snapshot.retentionDays) ||
              payload.snapshot.retentionDays < 1 ||
              payload.snapshot.retentionDays > 365
            ) {
              fail(
                'INVALID_RETENTION_DAYS',
                'snapshot.retentionDays 必须是 1 到 365 之间的整数',
                400,
              )
            }
            snap.retentionDays = payload.snapshot.retentionDays
          }
          if (Object.keys(snap).length === 0) {
            fail('INVALID_SNAPSHOT_SETTINGS', 'snapshot 里没有可保存的设置', 400)
          }
          patch.snapshot = snap
        }
        if (payload.collections !== undefined) {
          if (!isPlainObject(payload.collections)) {
            fail('INVALID_COLLECTIONS_SETTINGS', 'collections 必须是对象', 400)
          }
          const allowedCollections = ['autoSyncMinutes', 'reconcileOnCycle', 'syncMaxAgeMinutes']
          const unknownCollections = Object.keys(payload.collections).filter(
            (key) => !allowedCollections.includes(key),
          )
          if (unknownCollections.length > 0) {
            fail(
              'INVALID_COLLECTIONS_SETTINGS',
              `不支持的收藏夹设置：${unknownCollections.join(', ')}`,
              400,
            )
          }
          const coll = {}
          const legacyCollectionKeys = ['reconcileOnCycle', 'syncMaxAgeMinutes'].filter(
            (key) => payload.collections[key] !== undefined,
          )
          if (payload.collections.autoSyncMinutes !== undefined) {
            if (legacyCollectionKeys.length > 0) {
              fail(
                'INVALID_COLLECTIONS_SETTINGS',
                'collections.autoSyncMinutes 不能和旧的周期字段同时提交',
                400,
              )
            }
            if (
              !Number.isInteger(payload.collections.autoSyncMinutes) ||
              payload.collections.autoSyncMinutes < 0 ||
              payload.collections.autoSyncMinutes > 4320
            ) {
              fail(
                'INVALID_COLLECTIONS_SETTINGS',
                'collections.autoSyncMinutes 必须是 0（关闭）或 1 到 4320 之间的整数',
                400,
              )
            }
            coll.autoSyncMinutes = payload.collections.autoSyncMinutes
          }
          if (payload.collections.reconcileOnCycle !== undefined) {
            if (typeof payload.collections.reconcileOnCycle !== 'boolean') {
              fail('INVALID_COLLECTIONS_SETTINGS', 'collections.reconcileOnCycle 必须是布尔值', 400)
            }
            // Legacy inputs are translated below into one canonical field.
          }
          if (payload.collections.syncMaxAgeMinutes !== undefined) {
            if (
              !Number.isInteger(payload.collections.syncMaxAgeMinutes) ||
              payload.collections.syncMaxAgeMinutes < 1 ||
              payload.collections.syncMaxAgeMinutes > 1440
            ) {
              fail(
                'INVALID_COLLECTIONS_SETTINGS',
                'collections.syncMaxAgeMinutes 必须是 1 到 1440 之间的整数',
                400,
              )
            }
          }
          if (payload.collections.autoSyncMinutes === undefined && legacyCollectionKeys.length > 0) {
            const legacyBase = isPlainObject(config?.collections) ? { ...config.collections } : {}
            // A legacy payload must be interpreted on its own terms. Keeping a
            // newer canonical value from the stored config in the merge would
            // let that stale value override the caller's explicit old fields.
            delete legacyBase.autoSyncMinutes
            coll.autoSyncMinutes = migrateCollectionsConfig({
              collections: {
                ...legacyBase,
                ...payload.collections,
              },
            }).autoSyncMinutes
          }
          if (Object.keys(coll).length === 0) {
            fail('INVALID_COLLECTIONS_SETTINGS', 'collections 里没有可保存的设置', 400)
          }
          patch.collections = coll
        }
        if (payload.transcript !== undefined) {
          const checked = validateTranscriptPatch(payload.transcript, config?.transcript)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.transcript = checked.patch
        }
        if (payload.versions !== undefined) {
          const checked = validateVersionsPatch(payload.versions)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.versions = checked.patch
        }
        if (payload.visual !== undefined) {
          const checked = validateVisualPatch(payload.visual)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.visual = checked.patch
        }
        if (payload.editorial !== undefined) {
          const checked = typeof validateEditorialProfilePatch === 'function'
            ? await validateEditorialProfilePatch(payload.editorial, editorialCtx ?? {}, {
                base: { editorial: config?.editorial },
              })
            : validateEditorialPatch(payload.editorial)
          if (checked.ok !== true) fail(checked.code, checked.message, 400)
          patch.editorial = checked.patch
        }
        if (!patch.reading && !patch.snapshot && !patch.collections && !patch.transcript && !patch.versions && !patch.visual && !patch.editorial) {
          fail('INVALID_SETTINGS', '没有可保存的设置', 400)
        }
        if (typeof saveSettings !== 'function') {
          fail('SETTINGS_UNAVAILABLE', '当前宿主没有提供配置写入能力', 409)
        }
        const policyBefore = patch.editorial ? editorialModelPolicyDigest(config, editorialCtx ?? {}) : null
        let saved
        try {
          saved = await saveSettings(patch)
        } catch (cause) {
          fail(
            typeof cause?.code === 'string' ? cause.code : 'SETTINGS_WRITE_FAILED',
            messageOf(cause),
            409,
          )
        }
        if (isPlainObject(saved) && saved.ok === false) {
          fail(saved.code ?? 'SETTINGS_WRITE_FAILED', saved.message ?? '设置保存失败', 409)
        }
        if (patch.versions && typeof store.pruneAllVersions === 'function') {
          try { store.pruneAllVersions() } catch { /* retention is best-effort; the setting itself is saved */ }
        }
        if (patch.collections && autoSync && typeof autoSync.reconfigure === 'function') {
          try {
            autoSync.reconfigure({ collections: { autoSyncMinutes: patch.collections.autoSyncMinutes } })
          } catch {
            // The setting is already saved; the scheduler will read it again on reconfigure/restart.
          }
        }
        const merged = isPlainObject(saved?.settings)
          ? saved.settings
          : mergeSettingsView(config, patch)
        if (patch.editorial && policyBefore) {
          const policyAfter = editorialModelPolicyDigest(merged, editorialCtx ?? {})
          if (policyAfter !== policyBefore) {
            recordModelPolicyEvent(store?.paths, {
              kind: 'model-policy-change', actor: auditActor, operation: 'settings.update',
              beforeDigest: policyBefore, afterDigest: policyAfter,
              policy: editorialModelPolicy(merged, editorialCtx ?? {}),
            })
          }
        }
        return {
          ok: true,
          persisted: saved?.persisted !== false,
          settings: describeSettings(merged),
          ...(autoSync && typeof autoSync.getStatus === 'function' ? { autoSync: autoSync.getStatus() } : {}),
          editorialCapabilities: editorialCapabilities(editorialCtx ?? {}, {
            threshold: editorialSettingsOf(merged).assessment.threshold,
          }),
        }
}

function defaultFail(code, message, status = 400, extra = null) {
  const error = new Error(message)
  error.code = code
  error.status = status
  if (extra && typeof extra === 'object') Object.assign(error, extra)
  throw error
}

function defaultMerge(config, patch) {
  const merged = isPlainObject(config) ? { ...config } : {}
  for (const [key, value] of Object.entries(isPlainObject(patch) ? patch : {})) {
    merged[key] = isPlainObject(value) && isPlainObject(merged[key]) ? { ...merged[key], ...value } : value
  }
  return merged
}
