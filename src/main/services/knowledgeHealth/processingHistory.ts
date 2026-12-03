import type { SourceRef } from '@shared/ragCore'
import {
  PROCESSING_MILESTONES,
  PROCESSING_REASON_CODES,
  type ProcessingReasonCode,
  type ProcessingFact,
  type ProcessingStage,
  type SourceStatus
} from '@shared/knowledgeHealth'
import { visibleReadRoot, type HealthReadContext } from './readContext'
import { readQuery } from '../../db/readQuery'
const stages = new Set(PROCESSING_MILESTONES.flatMap<ProcessingStage>(({ stages }) => stages))
const statuses = new Set<SourceStatus>([
  'not_started',
  'queued',
  'running',
  'ready',
  'partial',
  'failed',
  'paused',
  'skipped',
  'unknown',
  'restricted'
])
/** Historical measured facts only. No source existence, generic done job, or legacy
 * index success establishes current source/profile/manifest readiness. */
export function readProcessingFactsIn(context: HealthReadContext, ref: SourceRef, conversationId?: string): ProcessingFact[] {
  visibleReadRoot(context, ref, conversationId)
  const rows = readQuery(context.connection, 'SELECT * FROM processing_stage_events WHERE root_type=? AND root_id=? ORDER BY rowid').all(
    ref.entityType,
    ref.entityId
  ) as {
    job_id: string
    attempt: number
    stage: ProcessingStage
    status: SourceStatus
    started_at: number | null
    ended_at: number | null
    created_at: number
    count: number | null
    reason_code: string | null
  }[]
  // This retained, immutable rowid table appends facts. Wall time (and UUID time)
  // is observation metadata, not causal order. Map insertion order retains the
  // first append of each execution even when an older execution finishes later.
  const attempts = new Map<string, ProcessingFact>()
  for (const row of rows) {
    if (!stages.has(row.stage) || !statuses.has(row.status)) continue
    const key = `${row.job_id}:${row.attempt}:${row.stage}`
    const previous = attempts.get(key)
    if (previous && previous.status !== 'running' && row.status === 'running') continue
    // Pre-fix writers clamped a backwards end to the start. Detect those rows
    // through their actual observation time without mutating historical evidence.
    const end =
      row.reason_code === 'EXECUTION_INTERRUPTED' ||
      (row.started_at !== null && (row.created_at < row.started_at || (row.ended_at !== null && row.ended_at < row.started_at)))
        ? null
        : row.ended_at
    const unit =
      row.reason_code === 'LEGACY_PARSE'
        ? 'legacy_segments'
        : row.reason_code === 'LEGACY_OCR_NEEDS'
          ? 'page_needs'
          : row.reason_code === 'LEGACY_ASR_CUES' || row.reason_code === 'NO_SPEECH'
            ? 'cues'
            : undefined
    attempts.set(key, {
      stage: row.stage,
      status: row.status,
      jobId: row.job_id || null,
      attempt: row.attempt,
      startedAt: row.started_at,
      endedAt: end,
      count:
        row.count === null || !Number.isSafeInteger(row.count) || row.count < 0 || !unit
          ? { state: 'unknown', value: null, reasonCode: 'COUNT_NOT_MEASURED' }
          : { state: 'known', value: row.count, unit },
      reasonCode: row.reason_code && PROCESSING_REASON_CODES.includes(row.reason_code as ProcessingReasonCode) ? row.reason_code : null
    })
  }
  return [...attempts.values()]
}

export function readProcessingHistoryIn(context: HealthReadContext, ref: SourceRef, conversationId?: string) {
  const facts = readProcessingFactsIn(context, ref, conversationId)
  const milestones = PROCESSING_MILESTONES.map(({ milestone, stages: members }) => {
    const latest = members.map((stage) => facts.filter((fact) => fact.stage === stage).at(-1))
    // Missing applicability evidence stays unknown, including the alternative OCR/ASR route.
    const status: SourceStatus = latest.some((fact) => fact?.status === 'failed')
      ? 'failed'
      : latest.some((fact) => fact?.status === 'restricted')
        ? 'restricted'
        : latest.some((fact) => fact?.status === 'paused')
          ? 'paused'
          : latest.some((fact) => fact?.status === 'running')
            ? 'running'
            : !latest.length || latest.some((fact) => !fact || fact.status === 'unknown')
              ? 'unknown'
              : latest.every((fact) => fact?.status === 'skipped')
                ? 'skipped'
                : latest.every((fact) => fact?.status === 'ready' || fact?.status === 'skipped')
                  ? 'ready'
                  : 'partial'
    return { milestone, status, stages: [...members] }
  })
  return { facts, milestones, currentReadiness: { state: 'unknown' as const, value: null, reasonCode: 'HISTORY_NOT_CURRENT_READINESS' } }
}
