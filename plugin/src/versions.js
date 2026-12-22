/** E7 · Note version settings and id helpers. */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export const VERSIONS_KEEP_MIN = 0
export const VERSIONS_KEEP_MAX = 50
export const VERSIONS_KEEP_DEFAULT = 10
export const NOTE_VERSION_SCHEMA_VERSION = 1
export const NOTE_VERSION_ID_RE = /^v\d{8}T\d{6}\d{3}Z-[a-z0-9]{4,10}$/

export function versionsSettingsOf(config = {}) {
  const raw = isPlainObject(config?.versions) ? config.versions : {}
  const keep = Number.isInteger(raw.keep) && raw.keep >= VERSIONS_KEEP_MIN && raw.keep <= VERSIONS_KEEP_MAX
    ? raw.keep
    : VERSIONS_KEEP_DEFAULT
  return { keep }
}

export function validateVersionsPatch(patch) {
  if (!isPlainObject(patch)) return { code: 'INVALID_VERSIONS_SETTINGS', message: 'versions 必须是对象' }
  const unknown = Object.keys(patch).filter((key) => key !== 'keep')
  if (unknown.length) return { code: 'INVALID_VERSIONS_SETTINGS', message: `不支持的版本设置：${unknown.join(', ')}` }
  if (patch.keep === undefined) return { code: 'INVALID_VERSIONS_SETTINGS', message: 'versions 里没有可保存的设置' }
  if (!Number.isInteger(patch.keep) || patch.keep < VERSIONS_KEEP_MIN || patch.keep > VERSIONS_KEEP_MAX) {
    return { code: 'INVALID_VERSIONS_KEEP', message: `versions.keep 必须是 ${VERSIONS_KEEP_MIN} 到 ${VERSIONS_KEEP_MAX} 之间的整数（0 表示不保留历史版本）` }
  }
  return { ok: true, patch: { keep: patch.keep } }
}

/** Sortable, filename-safe id: UTC timestamp + short nonce. */
export function makeVersionId(date = new Date(), random = Math.random) {
  const d = date instanceof Date ? date : new Date(date)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}${pad(d.getUTCMilliseconds(), 3)}Z`
  let nonce = ''
  for (let i = 0; i < 6; i += 1) nonce += Math.floor(random() * 36).toString(36)
  return `v${stamp}-${nonce}`
}
