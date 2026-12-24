/**
 * Shared editorial constants. Kept free of imports so prompts, the config
 * resolver and the runner can depend on them without a module cycle.
 */
export const EDITORIAL_POLICY_VERSION = 1
export const ASSESSMENT_THRESHOLD = 60
export const ASSESSMENT_THRESHOLD_MIN = 0
export const ASSESSMENT_THRESHOLD_MAX = 100
export const EDITORIAL_TIERS = Object.freeze(['basic', 'community', 'web'])
export const EDITORIAL_DIMENSIONS = Object.freeze([
  { key: 'substance', label: '内容实质与深度', weight: 30 },
  { key: 'reuse', label: '可复用价值', weight: 25 },
  { key: 'evidence', label: '论据质量', weight: 20 },
  { key: 'novelty', label: '稀缺、时效与非重复', weight: 15 },
  { key: 'fit', label: '与当前请求的匹配度', weight: 10 },
])

