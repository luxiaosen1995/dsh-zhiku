/**
 * Two-level skill/catalog loader shared by N-02 and N-03.
 *
 * Shapes follow the verified dsh 0.3.0-rc.2 `@deepseek-ai/dsh-skill` API
 * (docs/probe-2026-12-16-skills-api.md, C-2/C-4/C-5/C-6/C-11):
 *   - `registerProvider((control) => provider)` with `control.invalidate()`;
 *   - `list(options)` → `SkillCandidate[]` (or `{candidates, complete}`);
 *   - `get(candidate, options)` → `SkillDefinition | undefined`;
 *   - candidates require kebab-case `name`, non-empty `description`,
 *     `invocation`, string `source`, `provider` equal to the registration name,
 *     finite `rank`, opaque `locator`;
 *   - definitions add `content` only (no `rank`, no `locator`).
 *
 * `list` and `get` failures close down to `[]` / `null` instead of throwing
 * into the host, and aborted lookups never return stale candidates.
 */

export const PROVIDER_NAME = 'dsh-zhiku'
/** Mirrors the host's own discovery ranks (lower wins within one scope layer). */
export const BUNDLED_RANK = 600
export const RUNTIME_RANK = 250
/** User-generated items sit just above bundled so they never mask built-ins. */
export const USER_RANK = 650

const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const INVOCATION = Object.freeze({ modelInvocable: true, userInvocable: true })

/** Host-valid candidate name; underscores are folded to hyphens. */
export function toKebabCase(value) {
  const text = String(value ?? '').trim().toLowerCase()
  const safe = text
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return KEBAB_RE.test(safe) ? safe.slice(0, 64) : 'skill'
}

function throwIfAborted(options) {
  if (options?.signal?.aborted === true) {
    const error = new Error('skill lookup aborted')
    error.name = 'AbortError'
    throw error
  }
}

/**
 * Candidate shape from `SkillProvider.list()`: no `content`, ever.
 * `description` is what the model uses to decide whether to load the body.
 */
export function makeCandidate({
  name,
  description,
  whenToUse,
  locator,
  source = 'custom',
  rank = USER_RANK,
  provider = PROVIDER_NAME,
  ...extra
} = {}) {
  const candidateName = toKebabCase(name ?? locator ?? 'skill')
  return {
    name: candidateName,
    description: typeof description === 'string' && description ? description : 'B站笔记技能',
    ...(typeof whenToUse === 'string' && whenToUse ? { whenToUse } : {}),
    invocation: { ...INVOCATION },
    provider,
    source: typeof source === 'string' && source ? source : 'custom',
    rank: Number.isFinite(rank) ? rank : USER_RANK,
    locator: locator !== undefined ? locator : candidateName,
    ...extra,
  }
}

/** `SkillDefinition` returned by `get()`: body only, no rank/locator. */
export function makeDefinition(candidate, content, extra = {}) {
  return {
    name: candidate?.name ?? 'skill',
    description: candidate?.description ?? '',
    ...(typeof candidate?.whenToUse === 'string' && candidate.whenToUse
      ? { whenToUse: candidate.whenToUse }
      : {}),
    invocation: candidate?.invocation ?? { ...INVOCATION },
    provider: candidate?.provider ?? PROVIDER_NAME,
    source: candidate?.source ?? 'custom',
    content: typeof content === 'string' ? content : '',
    ...extra,
  }
}

export function locatorOf(candidate) {
  if (typeof candidate === 'string') return candidate
  if (candidate && typeof candidate === 'object') {
    return typeof candidate.locator === 'string'
      ? candidate.locator
      : typeof candidate.name === 'string'
        ? candidate.name
        : ''
  }
  return ''
}

/**
 * Wrap a `{list, get}` pair into a defensive SkillProvider. `list` may be
 * sync or async; a failure yields `[]`. `get` failures yield `null`.
 * `attachControl` and `invalidate` are plugin-side conveniences used by the
 * host entry; they are not part of the provider contract.
 */
export function createTwoLevelProvider({ name = PROVIDER_NAME, list, get } = {}) {
  let control = null
  const provider = {
    name,
    async list(options) {
      try {
        throwIfAborted(options)
        const rows = await list(options)
        return Array.isArray(rows) ? rows : []
      } catch {
        return []
      }
    },
    async get(candidate, options) {
      try {
        throwIfAborted(options)
        const value = await get(candidate, options)
        return value && typeof value === 'object' ? value : null
      } catch {
        return null
      }
    },
    /** Save the exact registration's control (0.3.0-rc.2 C-2/C-8). */
    attachControl(value) {
      control = value && typeof value.invalidate === 'function' ? value : null
      return Boolean(control)
    },
    /** Only a live, un-aborted registration can invalidate the cached catalog. */
    invalidate() {
      if (!control || control.signal?.aborted === true) return 'unsupported'
      try {
        control.invalidate()
        return 'notified'
      } catch {
        return 'unsupported'
      }
    },
    get hasControl() {
      return Boolean(control)
    },
  }
  return provider
}
