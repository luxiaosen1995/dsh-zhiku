/**
 * Shared editorial constants. Kept free of imports so prompts, the config
 * resolver and the runner can depend on them without a module cycle.
 */
// v2 (2026-12-26): calibrated, lenient assessment rubric (jokes and community
// nitpicks are not factual defects; original human subtitles are a strong
// primary source) and evidence-first synthesis. Bumping the version invalidates
// cached negative verdicts produced under the old, stricter rubric.
export const EDITORIAL_POLICY_VERSION = 2
export const ASSESSMENT_THRESHOLD = 60
export const ASSESSMENT_THRESHOLD_MIN = 0
export const ASSESSMENT_THRESHOLD_MAX = 100
export const EDITORIAL_TIERS = Object.freeze(['basic', 'community', 'web'])
export const EDITORIAL_DIMENSIONS = Object.freeze([
  { key: 'substance', label: '可用信息量与讲解深度', weight: 30 },
  { key: 'reuse', label: '可复用与参考价值', weight: 25 },
  { key: 'evidence', label: '事实一致性与依据', weight: 20 },
  { key: 'novelty', label: '信息增量与表达清晰度', weight: 15 },
  { key: 'fit', label: '与当前请求的匹配度', weight: 10 },
])
