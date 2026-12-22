/**
 * Public, compile-time vocabulary for dsh-zhiku's machine-facing contracts.
 * Runtime constants, validators and tests remain the source of truth; this
 * file gives editors/agents named types instead of prose copies of shapes.
 */

export type ToolName =
  | 'bili_notes.run'
  | 'bili_notes.kb_search'
  | 'bili_notes.transcript_lookup'
  | 'bili_notes.status'
  | 'bili_notes.folders'
  | 'bili_notes.rule'
  | 'bili_notes.poll'
  | 'bili_notes.templates'
  | 'bili_notes.conventions'
  | 'bili_notes.skills'
  | 'bili_notes.catalog'
  | 'knowledge.sources'

export type GlobalToolName = Extract<ToolName, 'bili_notes.status'>
export type ScopedToolName = Exclude<ToolName, GlobalToolName>

export type SourceId = 'bilibili' | 'xhs'
export type AvailableSourceId = Extract<SourceId, 'bilibili'>

export type EditorialTier = 'basic' | 'community' | 'web'
export type AssessmentStatus = 'included' | 'not_worthy' | 'insufficient'
export type EditorialDimensionKey = 'substance' | 'reuse' | 'evidence' | 'novelty' | 'fit'

export interface EditorialSettings {
  assessment: { enabled: boolean; threshold: number }
  synthesis: { enabled: boolean; tier: EditorialTier }
}

export interface SettingsView {
  receiptDefaultOpen: boolean
  chatDefaultOpen: boolean
  defaultView: string
  snapshot: Record<string, string | number | boolean>
  collections: Record<string, string | number | boolean>
  transcript: Record<string, unknown>
  versions: Record<string, unknown>
  visual: Record<string, unknown>
  editorial: EditorialSettings
}

export interface StructuredFailure<Code extends string = string> {
  ok: false
  code: Code
  message?: string
  retryable?: boolean
}

export type LedgerReadFailureCode = 'ASSESSMENT_STORE_CORRUPT' | 'ASSESSMENT_STORE_UNREADABLE'

export interface AssessmentRecord {
  schemaVersion: 1
  id: string
  bvid: string
  part: number
  title: string
  status: AssessmentStatus
  verdict: 'worth' | 'not_worthy' | 'insufficient'
  score: number | null
  scores: Partial<Record<EditorialDimensionKey, number>> | null
  reasons: string[]
  missing: string[]
  threshold: number | null
  rubricVersion: number | null
  policyVersion: number
  tier: EditorialTier
  provider: string
  model: string
  fingerprint: string
  reasonCode: string
  noteId?: string
  createdAt: string
  updatedAt: string
}

export interface AssessmentListSuccess {
  ok: true
  assessments: AssessmentRecord[]
  total: number
  counts: Record<AssessmentStatus, number>
}

export type AssessmentListResult =
  | AssessmentListSuccess
  | (StructuredFailure<LedgerReadFailureCode> & { assessments: []; total: 0; counts: Record<AssessmentStatus, number> })

export interface DeletedSnapshotRow { bvid: string; p?: number; [key: string]: unknown }

/** What a destructive cleanup actually did, as opposed to its dry-run preview. */
export interface CleanupReceipt {
  ok: true
  dryRun: false
  deleted: DeletedSnapshotRow[]
  errors: Array<{ code: string; message?: string; [key: string]: unknown }>
  totals?: { count?: number; bytes?: number; [key: string]: unknown }
}
