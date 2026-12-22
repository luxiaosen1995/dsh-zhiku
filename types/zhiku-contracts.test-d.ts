import type { AssessmentListResult, CleanupReceipt, EditorialSettings, GlobalToolName, ScopedToolName, SourceId, ToolName } from './zhiku-contracts.d.ts'

const globalTool: GlobalToolName = 'bili_notes.status'
const scopedTool: ScopedToolName = 'knowledge.sources'
const allTools: ToolName[] = [globalTool, scopedTool]
const availableSource: SourceId = 'bilibili'
// @ts-expect-error xhs is a registered placeholder but not an available source yet
const unavailable: Exclude<SourceId, 'bilibili'> = 'bilibili'
// @ts-expect-error status is the only global tool and is excluded from scoped tools
const wrongScope: ScopedToolName = 'bili_notes.status'
const defaults = { assessment: { enabled: true, threshold: 60 }, synthesis: { enabled: true, tier: 'basic' } } satisfies EditorialSettings
const total: number = allTools.length + availableSource.length + defaults.assessment.threshold + unavailable.length + wrongScope.length
declare const list: AssessmentListResult
const count: number = list.ok ? list.total : list.total
declare const receipt: CleanupReceipt
const deletedCount: number = receipt.deleted.length
void total
void count
void deletedCount
