import { z } from 'zod'
import type { HealthIssue, SourceRef } from '@shared/knowledgeHealth'
import { visibleReadRoot, type HealthReadContext } from './readContext'
const issueRow = z.object({
  id: z.string(),
  location_payload_id: z.string().nullable(),
  root_type: z.enum(['source', 'note']),
  root_id: z.string(),
  category: z.enum(['processing', 'coverage', 'location', 'structure', 'truncation', 'short_chunk', 'machine_description']),
  severity: z.enum(['info', 'warning', 'error']),
  reason_code: z.string(),
  detector_version: z.string(),
  detector_origin: z.enum(['detector', 'model', 'human']),
  checked_at: z.number(),
  review_status: z.enum(['unreviewed', 'confirmed', 'dismissed', 'deferred']),
  resolution: z.enum(['open', 'candidate', 'resolved']),
  version: z.number().int().nonnegative()
})
export function sourceIssuesIn(context: HealthReadContext, ref: SourceRef, conversationId?: string): HealthIssue[] {
  const { connection, visible } = visibleReadRoot(context, ref, conversationId)
  return connection
    .prepare(
      `SELECT i.*,c.detector_version,c.checked_at FROM health_issues i JOIN health_checks c ON c.id=i.check_id WHERE i.root_type=? AND i.root_id=? AND i.deleted_at IS NULL ORDER BY i.id`
    )
    .all(ref.entityType, ref.entityId)
    .map((raw) => {
      const row = issueRow.parse(raw)
      const location = row.location_payload_id ? (context.issueLocation?.(ref, row.location_payload_id, conversationId) ?? null) : null
      return {
        id: row.id,
        ref,
        sourceTitle: visible.title,
        location,
        ...(!context.issueLocation && row.location_payload_id
          ? { locationAvailability: { state: 'unavailable' as const, value: null, reasonCode: 'READ_ONLY_EVIDENCE_UNAVAILABLE' } }
          : {}),
        category: row.category,
        severity: row.severity,
        reasonCode: row.reason_code,
        detectorVersion: row.detector_version,
        basis: row.detector_origin,
        checkedAt: row.checked_at,
        reviewStatus: row.review_status,
        resolution: row.resolution,
        version: row.version
      }
    })
}

/** Global triage order, applied before pagination in both active and registered scopes.
 * A review decision never resolves an issue; pending human work precedes reviewed work. */
export function compareHealthIssues(a: HealthIssue, b: HealthIssue): number {
  const reviews = { unreviewed: 0, confirmed: 1, deferred: 2, dismissed: 3 }
  const severity = { error: 0, warning: 1, info: 2 }
  return (
    Number(a.resolution === 'resolved') - Number(b.resolution === 'resolved') ||
    reviews[a.reviewStatus] - reviews[b.reviewStatus] ||
    severity[a.severity] - severity[b.severity] ||
    a.checkedAt - b.checkedAt ||
    JSON.stringify([a.ref.vaultId, a.ref.entityType, a.ref.entityId, a.id]).localeCompare(
      JSON.stringify([b.ref.vaultId, b.ref.entityType, b.ref.entityId, b.id])
    )
  )
}
