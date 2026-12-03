import { isRegisteredReadScope, registeredPage, activeHealthRegistryId } from './vaultReader'
import { notifyHealthCommit } from './notifications'
import { readQuery } from '../../db/readQuery'
import { compareHealthIssues, sourceIssuesIn } from './issueRead'
import { v7 as uuidv7 } from 'uuid'
import type { HealthIssue, SourceRef } from '@shared/knowledgeHealth'
import { healthInputs, type HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthContext, healthOperation, rootKey, visibleRoot } from './healthContext'
import { currentScope, pageHealth } from './summary'
import { selectedHealthRowsIn, readHealthMetadataSnapshot } from './readModels'

export function sourceIssues(ref: SourceRef, conversationId?: string): HealthIssue[] {
  return sourceIssuesIn(healthContext(), ref, conversationId)
}
export function listIssues(raw: HealthInput<'listIssues'>) {
  return healthOperation('listIssues', raw, () => {
    const input = healthInputs.listIssues.parse(raw)
    if (isRegisteredReadScope(input.scope)) return registeredPage('issues', input)
    return readHealthMetadataSnapshot(currentScope(input.scope), (context) => {
      const rows = selectedHealthRowsIn(context, input.filters)
      const owners = readQuery(
        context.connection,
        'SELECT DISTINCT root_type,root_id FROM health_issues WHERE deleted_at IS NULL'
      ).all() as { root_type: SourceRef['entityType']; root_id: string }[]
      const rootsWithIssues = new Set(
        owners.map(({ root_type, root_id }) => rootKey({ vaultId: context.vaultId, entityType: root_type, entityId: root_id }))
      )
      const issues = rows
        .filter((row) => rootsWithIssues.has(rootKey(row.ref)))
        .flatMap((row) => sourceIssuesIn(context, row.ref))
        .filter((issue) => !input.filters.unresolvedOnly || issue.resolution !== 'resolved')
        .sort(compareHealthIssues)
      return pageHealth(
        'issues',
        input,
        issues,
        rows.map((row) => row.ref),
        context
      )
    })
  })
}
export function reviewIssue(raw: HealthInput<'reviewIssue'>) {
  return healthOperation('reviewIssue', raw, () => {
    const { scope, ref, issueId, decision, expectedVersion } = healthInputs.reviewIssue.parse(raw)
    if (isRegisteredReadScope(scope)) throw new Error('READ_ONLY_SCOPE')
    if (ref.vaultId !== activeHealthRegistryId()) throw new Error('WRONG_VAULT')
    const { connection, vaultId } = healthContext()
    if (ref.vaultId !== vaultId) throw new Error('WRONG_VAULT')
    const result = connection
      .transaction(() => {
        const row = connection
          .prepare('SELECT root_type,root_id,version,review_status FROM health_issues WHERE id=? AND deleted_at IS NULL')
          .get(issueId) as { root_type: 'note' | 'source'; root_id: string; version: number; review_status: string } | undefined
        if (!row) throw new Error('NOT_FOUND')
        if (row.root_type !== ref.entityType || row.root_id !== ref.entityId) throw new Error('STALE_INPUT')
        visibleRoot({ vaultId, entityType: row.root_type, entityId: row.root_id })
        if (row.version !== expectedVersion) throw new Error('DRAFT_CONFLICT')
        const version = row.version + (row.review_status === decision ? 0 : 1)
        const changed = connection
          .prepare('UPDATE health_issues SET review_status=?,version=?,updated_at=? WHERE id=? AND version=?')
          .run(decision, version, Date.now(), issueId, expectedVersion)
        if (changed.changes !== 1) throw new Error('DRAFT_CONFLICT')
        const auditId = uuidv7()
        connection
          .prepare('INSERT INTO safe_audit_payloads(id,schema_version,action,result,count,safe_ref,created_at) VALUES(?,?,?,?,?,?,?)')
          .run(auditId, 'health-review-v1', 'review_issue', decision, version, JSON.stringify({ issueId, ref, scope }), Date.now())
        return { issueId, decision, version, auditId }
      })
      .immediate()
    notifyHealthCommit('issue', vaultId)
    return result
  })
}
